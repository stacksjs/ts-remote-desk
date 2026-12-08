import type { Server, ServerWebSocket } from 'bun'
import type { DeskAccessMode, DeskWireMessage } from './types'
import { randomUUID } from 'node:crypto'
import { isValidDeskId, normalizeDeskId } from './identity'

export interface DeskSocketData {
  ip: string
  role: 'unknown' | 'host' | 'viewer'
  deskId?: string
  sessionId?: string
  name?: string
  os?: string
  accessMode?: DeskAccessMode
}

interface ActiveHost {
  deskId: string
  name: string
  os: string
  accessMode: DeskAccessMode
  ws: ServerWebSocket<DeskSocketData>
  connectedAt: number
}

interface PendingRequest {
  requestId: string
  host: ActiveHost
  viewer: ServerWebSocket<DeskSocketData>
  createdAt: number
}

interface ActiveSession {
  sessionId: string
  host: ServerWebSocket<DeskSocketData>
  viewer: ServerWebSocket<DeskSocketData>
  hostDeskId: string
  createdAt: number
}

export interface DeskRelayOptions {
  port?: number
  host?: string
  /** Max concurrent WebSocket connections per client IP (default 32). */
  maxConnectionsPerIp?: number
  /** Max connect-request attempts per client IP per minute (default 30). */
  maxConnectRequestsPerMinute?: number
  /** Pending approval timeout in ms (default 60_000). */
  pendingTtlMs?: number
  /** Max WebSocket payload in bytes (default 28 MiB). */
  maxPayloadLength?: number
}

/**
 * Hardened WebSocket signaling and frame/input relay for AnyDesk-style Remote
 * Desk sessions. Can run standalone (`ts-remote-desk relay` / `lt desk:relay`)
 * or be mounted inside `TunnelServer` on `/desk/ws`.
 *
 * The relay stores no screen data or credentials: hosts register their 9-digit
 * Desk ID (protected from hijacking while online), viewers send rate-limited
 * connection requests, only the target host may approve/decline, and once
 * accepted every session message is strictly validated for socket membership
 * and direction.
 */
export class DeskRelay {
  private server: Server<DeskSocketData> | null = null
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  private readonly bindPort: number
  private readonly bindHost: string
  private readonly maxConnectionsPerIp: number
  private readonly maxConnectRequestsPerMinute: number
  private readonly pendingTtlMs: number
  private readonly maxPayloadLength: number

  private readonly hosts = new Map<string, ActiveHost>()
  private readonly pending = new Map<string, PendingRequest>()
  private readonly sessions = new Map<string, ActiveSession>()
  private readonly ipConnections = new Map<string, number>()
  private readonly connectAttempts = new Map<string, number[]>()

  constructor(options: DeskRelayOptions = {}) {
    this.bindPort = options.port ?? 0
    this.bindHost = options.host ?? '127.0.0.1'
    this.maxConnectionsPerIp = options.maxConnectionsPerIp ?? 32
    this.maxConnectRequestsPerMinute = options.maxConnectRequestsPerMinute ?? 30
    this.pendingTtlMs = options.pendingTtlMs ?? 60_000
    this.maxPayloadLength = options.maxPayloadLength ?? 28 * 1024 * 1024
  }

  get port(): number {
    return this.server?.port ?? this.bindPort
  }

  get onlineHosts(): Array<{ deskId: string, name: string, os: string, accessMode: DeskAccessMode }> {
    return [...this.hosts.values()].map(h => ({
      deskId: h.deskId,
      name: h.name,
      os: h.os,
      accessMode: h.accessMode,
    }))
  }

  get activeSessionCount(): number {
    return this.sessions.size
  }

  get pendingRequestCount(): number {
    return this.pending.size
  }

  start(): void {
    if (this.server)
      return

    this.server = Bun.serve<DeskSocketData>({
      port: this.bindPort,
      hostname: this.bindHost,
      fetch: (req, server) => {
        const url = new URL(req.url)
        if (url.pathname === '/health' || url.pathname === '/_health')
          return new Response('OK', { status: 200 })
        if (url.pathname === '/status') {
          return Response.json({
            status: 'ok',
            hostsOnline: this.hosts.size,
            activeSessions: this.sessions.size,
          })
        }
        if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
          const ip = this.resolveClientIp(req, server)
          const active = this.ipConnections.get(ip) ?? 0
          if (active >= this.maxConnectionsPerIp)
            return new Response('Too many connections', { status: 429 })
          const ok = server.upgrade(req, { data: { ip, role: 'unknown' } })
          if (ok) {
            this.ipConnections.set(ip, active + 1)
            return undefined
          }
          return new Response('WebSocket upgrade failed', { status: 400 })
        }
        return new Response('Remote Desk relay', { status: 200 })
      },
      websocket: {
        maxPayloadLength: this.maxPayloadLength,
        idleTimeout: 60,
        message: (ws, raw) => this.handleMessage(ws, String(raw)),
        close: ws => this.handleClose(ws),
      },
    })

    const sweepInterval = Math.max(25, Math.min(15_000, Math.floor(this.pendingTtlMs / 2)))
    this.sweepTimer = setInterval(() => this.sweepExpiredPending(), sweepInterval)
    this.sweepTimer.unref?.()
  }

  stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    if (!this.server)
      return
    this.server.stop(true)
    this.server = null
    this.hosts.clear()
    this.pending.clear()
    this.sessions.clear()
    this.ipConnections.clear()
    this.connectAttempts.clear()
  }

  private resolveClientIp(req: Request, server: Server<DeskSocketData>): string {
    const forwarded = req.headers.get('x-forwarded-for')
    if (forwarded) {
      const first = forwarded.split(',')[0]?.trim()
      if (first)
        return first
    }
    const realIp = req.headers.get('x-real-ip')?.trim()
    if (realIp)
      return realIp
    return server.requestIP(req)?.address || 'unknown'
  }

  private allowConnectAttempt(ip: string): boolean {
    const now = Date.now()
    const cutoff = now - 60_000
    const recent = (this.connectAttempts.get(ip) ?? []).filter(ts => ts > cutoff)
    if (recent.length >= this.maxConnectRequestsPerMinute) {
      this.connectAttempts.set(ip, recent)
      return false
    }
    recent.push(now)
    this.connectAttempts.set(ip, recent)
    return true
  }

  private sweepExpiredPending(): void {
    const now = Date.now()
    for (const [id, req] of this.pending) {
      if (now - req.createdAt > this.pendingTtlMs) {
        this.pending.delete(id)
        this.send(req.viewer, {
          type: 'connect-response',
          requestId: id,
          accepted: false,
          reason: 'Connection request timed out waiting for host approval',
        })
      }
    }
    const cutoff = now - 60_000
    for (const [ip, timestamps] of this.connectAttempts) {
      const recent = timestamps.filter(ts => ts > cutoff)
      if (recent.length === 0)
        this.connectAttempts.delete(ip)
      else
        this.connectAttempts.set(ip, recent)
    }
  }

  /** Handle an incoming DeskWireMessage on any upgraded WebSocket (also usable by TunnelServer). */
  handleMessage(ws: ServerWebSocket<DeskSocketData>, raw: string): void {
    let msg: DeskWireMessage
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
        this.send(ws, { type: 'error', message: 'Invalid wire message' })
        return
      }
      msg = parsed as DeskWireMessage
    }
    catch {
      this.send(ws, { type: 'error', message: 'Invalid JSON frame' })
      return
    }

    switch (msg.type) {
      case 'ping':
        this.send(ws, { type: 'pong', ts: typeof msg.ts === 'number' ? msg.ts : Date.now() })
        return

      case 'register-host': {
        const deskId = normalizeDeskId(msg.deskId)
        if (!isValidDeskId(deskId)) {
          this.send(ws, { type: 'error', message: 'Invalid 9-digit Desk ID' })
          return
        }
        const existing = this.hosts.get(deskId)
        if (existing && existing.ws !== ws && existing.ws.readyState === 1) {
          this.send(ws, { type: 'error', message: 'Desk ID is already registered by another active host' })
          return
        }
        if (ws.data.deskId && ws.data.deskId !== deskId) {
          const prev = this.hosts.get(ws.data.deskId)
          if (prev?.ws === ws)
            this.hosts.delete(ws.data.deskId)
        }
        ws.data.role = 'host'
        ws.data.deskId = deskId
        ws.data.name = String(msg.name || 'Remote Mac').slice(0, 64)
        ws.data.os = String(msg.os || 'macOS').slice(0, 64)
        ws.data.accessMode = msg.accessMode === 'unattended' || msg.accessMode === 'off' ? msg.accessMode : 'prompt'
        this.hosts.set(deskId, {
          deskId,
          name: ws.data.name,
          os: ws.data.os,
          accessMode: ws.data.accessMode,
          ws,
          connectedAt: Date.now(),
        })
        this.send(ws, { type: 'host-registered', deskId })
        return
      }

      case 'connect-request': {
        if (!this.allowConnectAttempt(ws.data.ip || 'unknown')) {
          this.send(ws, {
            type: 'connect-response',
            requestId: msg.requestId,
            accepted: false,
            reason: 'Too many connection attempts. Please wait a minute and try again.',
          })
          return
        }
        const targetDeskId = normalizeDeskId(msg.targetDeskId)
        const host = this.hosts.get(targetDeskId)
        if (!host || host.ws.readyState !== 1) {
          if (host)
            this.hosts.delete(targetDeskId)
          this.send(ws, {
            type: 'connect-response',
            requestId: msg.requestId,
            accepted: false,
            reason: `Desk ${targetDeskId} is offline or not sharing`,
          })
          return
        }
        if (host.accessMode === 'off') {
          this.send(ws, {
            type: 'connect-response',
            requestId: msg.requestId,
            accepted: false,
            reason: 'Remote desk has incoming connections disabled',
          })
          return
        }
        ws.data.role = 'viewer'
        const requestId = (typeof msg.requestId === 'string' && msg.requestId.trim() && !this.pending.has(msg.requestId) && !this.sessions.has(msg.requestId))
          ? msg.requestId
          : randomUUID()
        this.pending.set(requestId, { requestId, host, viewer: ws, createdAt: Date.now() })
        this.send(host.ws, {
          type: 'incoming-request',
          requestId,
          peerId: String(msg.peerId || '').slice(0, 32),
          peerName: String(msg.peerName || 'Remote Peer').slice(0, 64),
          peerOs: String(msg.peerOs || 'Unknown').slice(0, 64),
          pin: typeof msg.pin === 'string' ? msg.pin.slice(0, 64) : undefined,
          requestedPermissions: msg.requestedPermissions,
        })
        return
      }

      case 'connect-response': {
        const req = this.pending.get(msg.requestId)
        if (!req)
          return
        if (ws !== req.host.ws) {
          this.send(ws, { type: 'error', message: 'Unauthorized connect-response' })
          return
        }
        this.pending.delete(msg.requestId)

        if (!msg.accepted) {
          this.send(req.viewer, {
            type: 'connect-response',
            requestId: msg.requestId,
            accepted: false,
            reason: msg.reason || 'Connection declined by remote host',
          })
          return
        }

        const sessionId = msg.requestId
        const session: ActiveSession = {
          sessionId,
          host: req.host.ws,
          viewer: req.viewer,
          hostDeskId: req.host.deskId,
          createdAt: Date.now(),
        }
        this.sessions.set(sessionId, session)
        req.host.ws.data.sessionId = sessionId
        req.viewer.data.sessionId = sessionId

        this.send(req.viewer, {
          type: 'connect-response',
          requestId: sessionId,
          accepted: true,
          grantedPermissions: msg.grantedPermissions,
          hostName: msg.hostName ?? req.host.name,
          hostOs: msg.hostOs ?? req.host.os,
        })
        return
      }

      case 'frame': {
        const session = this.sessions.get(msg.sessionId)
        if (!session || ws !== session.host)
          return
        this.send(session.viewer, msg)
        return
      }

      case 'input':
      case 'quality':
      case 'display': {
        const session = this.sessions.get(msg.sessionId)
        if (!session || ws !== session.viewer)
          return
        this.send(session.host, msg)
        return
      }

      case 'clipboard':
      case 'file-offer':
      case 'file-data':
      case 'file-ack': {
        const session = this.sessions.get(msg.sessionId)
        if (!session || (ws !== session.host && ws !== session.viewer))
          return
        const peer = ws === session.host ? session.viewer : session.host
        this.send(peer, msg)
        return
      }

      case 'disconnect': {
        const sessionId = msg.sessionId ?? ws.data.sessionId
        if (!sessionId)
          return
        const session = this.sessions.get(sessionId)
        if (!session || (ws !== session.host && ws !== session.viewer))
          return
        this.sessions.delete(sessionId)
        const peer = ws === session.host ? session.viewer : session.host
        this.send(peer, { type: 'disconnect', sessionId, reason: msg.reason ?? 'Peer disconnected' })
        return
      }

      default:
        return
    }
  }

  handleClose(ws: ServerWebSocket<DeskSocketData>): void {
    const ip = ws.data.ip || 'unknown'
    const count = this.ipConnections.get(ip) ?? 0
    if (count <= 1)
      this.ipConnections.delete(ip)
    else
      this.ipConnections.set(ip, count - 1)

    if (ws.data.role === 'host' && ws.data.deskId) {
      const current = this.hosts.get(ws.data.deskId)
      if (current?.ws === ws)
        this.hosts.delete(ws.data.deskId)
    }

    for (const [id, req] of this.pending) {
      if (req.host.ws === ws || req.viewer === ws) {
        this.pending.delete(id)
        if (req.host.ws === ws) {
          this.send(req.viewer, {
            type: 'connect-response',
            requestId: id,
            accepted: false,
            reason: 'Remote desk went offline',
          })
        }
      }
    }

    for (const [id, session] of this.sessions) {
      if (session.host === ws || session.viewer === ws) {
        this.sessions.delete(id)
        const peer = session.host === ws ? session.viewer : session.host
        this.send(peer, { type: 'disconnect', sessionId: id, reason: 'Peer disconnected' })
      }
    }
  }

  private send(ws: ServerWebSocket<DeskSocketData>, msg: DeskWireMessage): void {
    try {
      ws.send(JSON.stringify(msg))
    }
    catch {
      // Socket already closed.
    }
  }
}
