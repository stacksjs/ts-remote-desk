/**
 * Remote Desk manager for the desktop app (AnyDesk competitor).
 *
 * Owns this Mac's 9-digit Desk ID, unattended-access PIN (scrypt-hashed),
 * address book & recent sessions, incoming session approval, live macOS screen
 * streaming + CoreGraphics input injection on the host side, and outgoing
 * viewer sessions over the localtunnels DeskRelay WebSocket protocol.
 */
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import type {
  DeskAccessMode,
  DeskAddressEntry,
  DeskAnnotationStroke,
  DeskDisplayInfo,
  DeskFrame,
  DeskIncomingRequest,
  DeskInputEvent,
  DeskPeerCursor,
  DeskPermissions,
  DeskQuality,
  DeskRoomSnapshot,
  DeskSessionState,
  DeskWireMessage,
  PrivacyShieldConfig,
} from './types'
import type { DisplayBounds } from './capture'
import {
  captureDisplayFrame,
  checkMacOSPermissions,
  getLogicalDisplayBounds,
  injectInputEvent,
  listDisplays,
  openPermissionSettings,
  readSystemClipboard,
  resetInputState,
  writeSystemClipboard,
} from './capture'
import {
  deriveDeskId,
  formatDeskId,
  generateDeskId,
  hashPin,
  isValidDeskId,
  normalizeDeskId,
  verifyPin,
} from './identity'
import { DeskRelay } from './relay'
import { DEFAULT_DESK_PERMISSIONS, DEFAULT_PRIVACY_SHIELD_APPS } from './types'

export const DEFAULT_CLOUD_RELAY_URL = 'wss://relay.near.stacksjs.com/desk/ws'
export const LEGACY_CLOUD_RELAY_URL = 'wss://relay.desk.localtunnel.dev/desk/ws'

export interface DeskManagerOptions {
  /** Directory for desk-config.json, address-book.json, and recent sessions. */
  dataDir?: string
  /** Directory for files received via Remote Desk file transfer (defaults to ~/Downloads/RemoteDesk). */
  downloadsDir?: string
  /** Optional device public key to deterministically derive the initial 9-digit Desk ID. */
  publicKey?: string
  /** Default relay URL when no relayUrl is persisted yet (defaults to local loopback relay). */
  defaultRelayUrl?: string
  /** Max decoded file transfer size in bytes (default 20 MiB). */
  maxFileBytes?: number
  /** Max failed unattended PIN attempts per peer within the window before lockout (default 5). */
  pinLockoutMaxAttempts?: number
  /** Window for counting failed PIN attempts in ms (default 5 minutes). */
  pinLockoutWindowMs?: number
  /** Duration of unattended PIN lockout in ms (default 60 seconds). */
  pinLockoutDurationMs?: number
  /** Auto-expire unanswered incoming requests after this many ms (default 60 seconds). */
  incomingRequestTtlMs?: number
}

export type DeskManagerEvent =
  | { type: 'snapshot', snapshot: DeskStateSnapshot }
  | { type: 'frame', frame: DeskFrame, snapshot: DeskStateSnapshot }
  | { type: 'rtc-signal', signal: Extract<DeskWireMessage, { type: 'rtc-offer' | 'rtc-answer' | 'rtc-ice' }> }
  | { type: 'control-swap', targetPeerId: string, sessionId?: string, roomId?: string }

function defaultSupportDir(): string {
  const override = process.env.REMOTE_DESK_DATA_DIR || process.env.BUDDYVPN_SUPPORT_DIR
  if (override)
    return override
  if (process.platform === 'darwin')
    return path.join(os.homedir(), 'Library/Application Support/RemoteDesk')
  return path.join(os.homedir(), '.config/remote-desk')
}

export interface DeskConfig {
  deskId: string
  alias: string
  relayUrl: string
  accessMode: DeskAccessMode
  unattendedPinHash: string | null
  defaultPermissions: DeskPermissions
  quality: DeskQuality
  privacyShield: PrivacyShieldConfig
}

export interface DeskRecentSession {
  id: string
  alias: string
  os: string
  connectedAt: string
  durationSeconds: number
}

export interface DeskSessionInfo {
  sessionId: string | null
  state: DeskSessionState
  direction: 'outgoing' | 'incoming' | null
  remoteDeskId: string | null
  remoteName: string | null
  remoteOs: string | null
  permissions: DeskPermissions
  quality: DeskQuality
  startedAt: number | null
  fps: number
  latencyMs: number | null
  frameWidth: number
  frameHeight: number
  frameSeq: number
  error: string | null
}

export interface DeskStateSnapshot {
  deskId: string
  formattedDeskId: string
  alias: string
  os: string
  relayUrl: string
  localRelayUrl: string
  hosting: boolean
  accessMode: DeskAccessMode
  hasUnattendedPin: boolean
  defaultPermissions: DeskPermissions
  quality: DeskQuality
  privacyShield: PrivacyShieldConfig
  activeDisplay: number
  displays: DeskDisplayInfo[]
  remoteDisplays: DeskDisplayInfo[]
  remoteActiveDisplay: number
  peerCursors: DeskPeerCursor[]
  annotations: DeskAnnotationStroke[]
  activeRoom: DeskRoomSnapshot | null
  systemPermissions: ReturnType<typeof checkMacOSPermissions>
  incomingRequest: DeskIncomingRequest | null
  session: DeskSessionInfo
  addressBook: DeskAddressEntry[]
  recentSessions: DeskRecentSession[]
  transfers: Array<{ id: string, filename: string, direction: 'sent' | 'received', ok: boolean, path?: string, at: string }>
}

function osLabel(): string {
  if (process.platform === 'darwin')
    return `macOS ${os.release()}`
  if (process.platform === 'win32')
    return 'Windows'
  return 'Linux'
}

export class DeskManager {
  private config: DeskConfig
  private addressBook: DeskAddressEntry[] = []
  private recentSessions: DeskRecentSession[] = []
  private readonly transfers: DeskStateSnapshot['transfers'] = []

  // Embedded local relay started lazily when no external relay URL is configured.
  private readonly localRelay: DeskRelay = new DeskRelay({ host: '127.0.0.1', port: 0 })
  private localRelayStarted = false
  private hostWs: WebSocket | null = null
  private viewerWs: WebSocket | null = null
  private roomWs: WebSocket | null = null
  private hosting = false
  private wantHost = false
  private hostReconnectAttempt = 0
  private hostReconnectTimer: ReturnType<typeof setTimeout> | null = null
  private hostHeartbeatTimer: ReturnType<typeof setInterval> | null = null
  private viewerHeartbeatTimer: ReturnType<typeof setInterval> | null = null
  private incomingRequestTimer: ReturnType<typeof setTimeout> | null = null
  private captureTimer: ReturnType<typeof setInterval> | null = null
  private captureInFlight = false
  private hostSessionId: string | null = null
  private hostSessionPermissions: DeskPermissions = { ...DEFAULT_DESK_PERMISSIONS }
  private hostFrameSeq = 0
  private lastHostFrameHash = ''
  private lastHostFrameSentAt = 0
  private activeDisplay = 1
  private hostScreenSize: DisplayBounds = getLogicalDisplayBounds(1)
  private remoteDisplays: DeskDisplayInfo[] = []
  private remoteActiveDisplay = 1
  private readonly peerCursors = new Map<string, DeskPeerCursor>()
  private annotations: DeskAnnotationStroke[] = []
  private activeRoom: DeskRoomSnapshot | null = null
  private readonly presenceResolvers = new Set<(online: Record<string, { online: boolean, name?: string, os?: string }>) => void>()
  private incomingRequest: DeskIncomingRequest | null = null
  private latestFrame: DeskFrame | null = null
  private frameTimes: number[] = []
  private pingSentAt = 0
  private readonly pinFailures = new Map<string, { count: number, firstFailedAt: number, lockedUntil: number }>()
  private readonly listeners = new Set<(event: DeskManagerEvent) => void>()

  private session: DeskSessionInfo = {
    sessionId: null,
    state: 'idle',
    direction: null,
    remoteDeskId: null,
    remoteName: null,
    remoteOs: null,
    permissions: { ...DEFAULT_DESK_PERMISSIONS },
    quality: 'balanced',
    startedAt: null,
    fps: 0,
    latencyMs: null,
    frameWidth: 0,
    frameHeight: 0,
    frameSeq: 0,
    error: null,
  }

  private readonly dataDir: string
  private readonly downloadsDir: string
  private readonly initialPublicKey?: string
  private readonly defaultRelayUrl: string
  private readonly maxFileBytes: number
  private readonly pinLockoutMaxAttempts: number
  private readonly pinLockoutWindowMs: number
  private readonly pinLockoutDurationMs: number
  private readonly incomingRequestTtlMs: number

  constructor(options: DeskManagerOptions = {}) {
    this.dataDir = options.dataDir || defaultSupportDir()
    this.downloadsDir = options.downloadsDir || path.join(os.homedir(), 'Downloads', 'RemoteDesk')
    this.initialPublicKey = options.publicKey
    this.defaultRelayUrl = (options.defaultRelayUrl || '').trim()
    this.maxFileBytes = options.maxFileBytes ?? 20 * 1024 * 1024
    this.pinLockoutMaxAttempts = options.pinLockoutMaxAttempts ?? 5
    this.pinLockoutWindowMs = options.pinLockoutWindowMs ?? 5 * 60_000
    this.pinLockoutDurationMs = options.pinLockoutDurationMs ?? 60_000
    this.incomingRequestTtlMs = options.incomingRequestTtlMs ?? 60_000
    this.config = this.loadConfig()
    this.addressBook = this.loadAddressBook()
    this.recentSessions = this.loadRecentSessions()
  }

  private deskConfigPath(): string {
    return path.join(this.dataDir, 'desk-config.json')
  }

  private addressBookPath(): string {
    return path.join(this.dataDir, 'address-book.json')
  }

  private recentSessionsPath(): string {
    return path.join(this.dataDir, 'desk-recent.json')
  }

  get localRelayUrl(): string {
    return this.localRelayStarted ? `ws://127.0.0.1:${this.localRelay.port}` : ''
  }

  get isLocalRelayRunning(): boolean {
    return this.localRelayStarted
  }

  ensureLocalRelay(): string {
    if (!this.localRelayStarted) {
      this.localRelay.start()
      this.localRelayStarted = true
    }
    return `ws://127.0.0.1:${this.localRelay.port}`
  }

  private effectiveRelayUrl(explicit?: string): string {
    const candidate = (explicit ?? this.config.relayUrl ?? '').trim()
    return candidate || this.ensureLocalRelay()
  }

  subscribe(listener: (event: DeskManagerEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emitSnapshot(): void {
    if (this.listeners.size === 0)
      return
    const snapshot = this.snapshot()
    for (const listener of this.listeners) {
      try {
        listener({ type: 'snapshot', snapshot })
      }
      catch {}
    }
  }

  private emitFrame(frame: DeskFrame): void {
    if (this.listeners.size === 0)
      return
    const snapshot = this.snapshot()
    for (const listener of this.listeners) {
      try {
        listener({ type: 'frame', frame, snapshot })
      }
      catch {}
    }
  }

  private emitRtcSignal(signal: Extract<DeskWireMessage, { type: 'rtc-offer' | 'rtc-answer' | 'rtc-ice' }>): void {
    if (this.listeners.size === 0)
      return
    for (const listener of this.listeners) {
      try {
        listener({ type: 'rtc-signal', signal })
      }
      catch {}
    }
  }

  private emitControlSwap(targetPeerId: string, sessionId?: string, roomId?: string): void {
    if (this.listeners.size === 0)
      return
    for (const listener of this.listeners) {
      try {
        listener({ type: 'control-swap', targetPeerId, sessionId, roomId })
      }
      catch {}
    }
  }

  private pruneRealtimeOverlays(): void {
    const now = Date.now()
    for (const [peerId, cursor] of this.peerCursors.entries()) {
      if (!cursor.visible || now - cursor.updatedAt > 8000)
        this.peerCursors.delete(peerId)
    }
    this.annotations = this.annotations.filter((stroke) => {
      const ttl = stroke.ttlMs ?? (stroke.tool === 'laser' ? 3500 : 12_000)
      return now - stroke.createdAt <= ttl
    })
  }

  private applyIncomingCursor(cursor: DeskPeerCursor): void {
    if (!cursor || typeof cursor.peerId !== 'string')
      return
    if (!cursor.visible) {
      this.peerCursors.delete(cursor.peerId)
    }
    else {
      this.peerCursors.set(cursor.peerId, {
        ...cursor,
        updatedAt: Date.now(),
      })
    }
    this.emitSnapshot()
  }

  private applyIncomingAnnotation(stroke: DeskAnnotationStroke): void {
    if (!stroke || typeof stroke.tool !== 'string')
      return
    if (stroke.tool === 'clear') {
      this.annotations = stroke.peerId ? this.annotations.filter(s => s.peerId !== stroke.peerId) : []
    }
    else {
      this.annotations.push({
        ...stroke,
        id: stroke.id || randomUUID(),
        createdAt: stroke.createdAt || Date.now(),
      })
      if (this.annotations.length > 120)
        this.annotations = this.annotations.slice(-120)
    }
    this.pruneRealtimeOverlays()
    this.emitSnapshot()
  }

  private applyPresenceStatus(online: Record<string, { online: boolean, name?: string, os?: string }>): void {
    let changed = false
    for (const entry of this.addressBook) {
      const clean = normalizeDeskId(entry.id)
      if (online[clean]) {
        const nextOnline = Boolean(online[clean]!.online)
        if (entry.online !== nextOnline) {
          entry.online = nextOnline
          changed = true
        }
      }
    }
    for (const resolve of Array.from(this.presenceResolvers)) {
      this.presenceResolvers.delete(resolve)
      resolve(online)
    }
    if (changed)
      this.emitSnapshot()
  }

  snapshot(): DeskStateSnapshot {
    this.pruneRealtimeOverlays()
    return {
      deskId: this.config.deskId,
      formattedDeskId: formatDeskId(this.config.deskId),
      alias: this.config.alias,
      os: osLabel(),
      relayUrl: this.config.relayUrl,
      localRelayUrl: this.localRelayUrl,
      hosting: this.hosting,
      accessMode: this.config.accessMode,
      hasUnattendedPin: Boolean(this.config.unattendedPinHash),
      defaultPermissions: { ...this.config.defaultPermissions },
      quality: this.config.quality,
      privacyShield: {
        enabled: this.config.privacyShield.enabled,
        excludedApps: [...this.config.privacyShield.excludedApps],
      },
      activeDisplay: this.activeDisplay,
      displays: listDisplays(),
      remoteDisplays: [...this.remoteDisplays],
      remoteActiveDisplay: this.remoteActiveDisplay,
      peerCursors: Array.from(this.peerCursors.values()),
      annotations: [...this.annotations],
      activeRoom: this.activeRoom
        ? { ...this.activeRoom, participants: [...this.activeRoom.participants] }
        : null,
      systemPermissions: checkMacOSPermissions(),
      incomingRequest: this.incomingRequest,
      session: { ...this.session, permissions: { ...this.session.permissions } },
      addressBook: [...this.addressBook],
      recentSessions: [...this.recentSessions],
      transfers: [...this.transfers],
    }
  }

  getLatestFrame(): DeskFrame | null {
    return this.latestFrame
  }

  updateConfig(patch: Partial<{
    alias: string
    relayUrl: string
    accessMode: DeskAccessMode
    quality: DeskQuality
    defaultPermissions: Partial<DeskPermissions>
    privacyShield: Partial<PrivacyShieldConfig>
  }>): DeskStateSnapshot {
    const prevRelay = this.config.relayUrl
    const prevMode = this.config.accessMode
    const prevQuality = this.config.quality

    if (typeof patch.alias === 'string' && patch.alias.trim())
      this.config.alias = patch.alias.trim().slice(0, 64)
    if (typeof patch.relayUrl === 'string')
      this.config.relayUrl = patch.relayUrl.trim()
    if (patch.accessMode && ['prompt', 'unattended', 'off'].includes(patch.accessMode))
      this.config.accessMode = patch.accessMode
    if (patch.quality && ['low', 'balanced', 'high', 'lossless'].includes(patch.quality)) {
      this.config.quality = patch.quality
      this.session.quality = patch.quality
    }
    if (patch.defaultPermissions && typeof patch.defaultPermissions === 'object') {
      this.config.defaultPermissions = {
        ...this.config.defaultPermissions,
        ...(typeof patch.defaultPermissions.control === 'boolean' ? { control: patch.defaultPermissions.control } : {}),
        ...(typeof patch.defaultPermissions.clipboard === 'boolean' ? { clipboard: patch.defaultPermissions.clipboard } : {}),
        ...(typeof patch.defaultPermissions.fileTransfer === 'boolean' ? { fileTransfer: patch.defaultPermissions.fileTransfer } : {}),
        ...(typeof patch.defaultPermissions.audio === 'boolean' ? { audio: patch.defaultPermissions.audio } : {}),
      }
    }
    if (patch.privacyShield && typeof patch.privacyShield === 'object') {
      this.config.privacyShield = {
        enabled: typeof patch.privacyShield.enabled === 'boolean'
          ? patch.privacyShield.enabled
          : this.config.privacyShield.enabled,
        excludedApps: Array.isArray(patch.privacyShield.excludedApps)
          ? patch.privacyShield.excludedApps.map(a => String(a).trim()).filter(Boolean).slice(0, 64)
          : this.config.privacyShield.excludedApps,
      }
      this.lastHostFrameHash = ''
    }
    this.saveConfig()
    if (this.hosting && (this.config.relayUrl !== prevRelay || this.config.accessMode !== prevMode))
      void this.startHosting()
    else if (this.hostSessionId && this.config.quality !== prevQuality)
      this.startHostStream()
    this.emitSnapshot()
    return this.snapshot()
  }

  setPrivacyShield(patch: Partial<PrivacyShieldConfig>): DeskStateSnapshot {
    return this.updateConfig({ privacyShield: patch })
  }

  setDisplay(displayIndex: number): DeskStateSnapshot {
    const normalized = Math.max(1, Math.floor(Number.isFinite(displayIndex) ? displayIndex : 1))
    this.activeDisplay = normalized
    this.hostScreenSize = getLogicalDisplayBounds(this.activeDisplay)
    this.lastHostFrameHash = ''
    if (this.viewerWs && this.session.sessionId) {
      this.sendWs(this.viewerWs, {
        type: 'display',
        sessionId: this.session.sessionId,
        display: normalized,
      })
    }
    if (this.hostWs && this.hostSessionId) {
      this.sendWs(this.hostWs, {
        type: 'displays-info',
        sessionId: this.hostSessionId,
        displays: listDisplays(),
        activeDisplay: this.activeDisplay,
      })
    }
    this.emitSnapshot()
    return this.snapshot()
  }

  setUnattendedPin(pin: string | null): DeskStateSnapshot {
    if (!pin || !pin.trim()) {
      this.config.unattendedPinHash = null
      if (this.config.accessMode === 'unattended')
        this.config.accessMode = 'prompt'
    }
    else {
      this.config.unattendedPinHash = hashPin(pin.trim())
      if (this.config.accessMode !== 'off')
        this.config.accessMode = 'unattended'
    }
    this.saveConfig()
    this.emitSnapshot()
    return this.snapshot()
  }

  async startHosting(): Promise<{ success: boolean, error?: string, desk: DeskStateSnapshot }> {
    this.stopHosting()
    this.wantHost = true
    this.hostReconnectAttempt = 0
    return this.openHostSocket()
  }

  private openHostSocket(): Promise<{ success: boolean, error?: string, desk: DeskStateSnapshot }> {
    const url = this.effectiveRelayUrl()

    return new Promise((resolve) => {
      let settled = false
      const ws = new WebSocket(url)
      this.hostWs = ws

      const timeout = setTimeout(() => {
        if (settled) return
        settled = true
        this.closeHostSocketOnly()
        resolve({ success: false, error: `Could not reach Desk relay at ${url}`, desk: this.snapshot() })
      }, 6000)

      ws.addEventListener('open', () => {
        this.sendWs(ws, {
          type: 'register-host',
          deskId: this.config.deskId,
          name: this.config.alias,
          os: osLabel(),
          accessMode: this.config.accessMode,
        })
      })

      ws.addEventListener('message', (event) => {
        let msg: DeskWireMessage
        try {
          msg = JSON.parse(String(event.data)) as DeskWireMessage
        }
        catch {
          return
        }

        if (msg.type === 'host-registered') {
          this.hosting = true
          this.hostReconnectAttempt = 0
          this.startHostHeartbeat(ws)
          this.emitSnapshot()
          if (!settled) {
            settled = true
            clearTimeout(timeout)
            resolve({ success: true, desk: this.snapshot() })
          }
          return
        }

        if (msg.type === 'incoming-request') {
          this.handleIncomingRequest(msg)
          return
        }

        if (msg.type === 'input' && this.hostSessionId === msg.sessionId) {
          if (this.hostSessionPermissions.control)
            void injectInputEvent(msg.event, this.hostScreenSize)
          return
        }

        if (msg.type === 'clipboard' && this.hostSessionId === msg.sessionId) {
          if (this.hostSessionPermissions.clipboard && typeof msg.text === 'string')
            writeSystemClipboard(msg.text)
          return
        }

        if (msg.type === 'quality' && this.hostSessionId === msg.sessionId) {
          if (['low', 'balanced', 'high', 'lossless'].includes(msg.quality)) {
            this.config.quality = msg.quality
            if (this.session.direction === 'incoming')
              this.session.quality = msg.quality
            this.startHostStream()
            this.emitSnapshot()
          }
          return
        }

        if (msg.type === 'display' && this.hostSessionId === msg.sessionId) {
          const displays = listDisplays()
          const maxDisplay = Math.max(1, displays.length)
          const next = Math.max(1, Math.min(maxDisplay, Math.floor(Number.isFinite(msg.display) ? msg.display : 1)))
          this.activeDisplay = next
          this.hostScreenSize = getLogicalDisplayBounds(this.activeDisplay)
          this.lastHostFrameHash = ''
          this.sendWs(ws, {
            type: 'displays-info',
            sessionId: this.hostSessionId,
            displays,
            activeDisplay: this.activeDisplay,
          })
          this.emitSnapshot()
          return
        }

        if (msg.type === 'presence-status') {
          this.applyPresenceStatus(msg.online)
          return
        }

        if (msg.type === 'cursor-presence') {
          this.applyIncomingCursor(msg.cursor)
          return
        }

        if (msg.type === 'annotation') {
          this.applyIncomingAnnotation(msg.stroke)
          return
        }

        if (msg.type === 'control-swap') {
          this.emitControlSwap(msg.targetPeerId, msg.sessionId, msg.roomId)
          return
        }

        if (msg.type === 'rtc-offer' || msg.type === 'rtc-answer' || msg.type === 'rtc-ice') {
          this.emitRtcSignal(msg)
          return
        }

        if (msg.type === 'file-data' && this.hostSessionId === msg.sessionId) {
          this.receiveFile(msg)
          return
        }

        if (msg.type === 'disconnect') {
          this.stopHostStream()
        }
      })

      ws.addEventListener('error', () => {
        if (!settled) {
          settled = true
          clearTimeout(timeout)
          this.closeHostSocketOnly()
          resolve({ success: false, error: `Relay connection error (${url})`, desk: this.snapshot() })
        }
      })

      ws.addEventListener('close', () => {
        if (this.hostWs !== ws)
          return
        this.stopHostHeartbeat()
        this.hosting = false
        this.stopHostStream()
        this.hostWs = null
        this.emitSnapshot()
        if (this.wantHost && settled)
          this.scheduleHostReconnect()
      })
    })
  }

  private startHostHeartbeat(ws: WebSocket): void {
    this.stopHostHeartbeat()
    this.hostHeartbeatTimer = setInterval(() => {
      if (this.hostWs === ws && ws.readyState === WebSocket.OPEN)
        this.sendWs(ws, { type: 'ping', ts: Date.now() })
    }, 20_000)
  }

  private stopHostHeartbeat(): void {
    if (this.hostHeartbeatTimer) {
      clearInterval(this.hostHeartbeatTimer)
      this.hostHeartbeatTimer = null
    }
  }

  private scheduleHostReconnect(): void {
    if (!this.wantHost || this.hostReconnectTimer)
      return
    const delayMs = Math.min(15_000, 1000 * 2 ** this.hostReconnectAttempt)
    this.hostReconnectAttempt += 1
    this.hostReconnectTimer = setTimeout(() => {
      this.hostReconnectTimer = null
      if (!this.wantHost)
        return
      void this.openHostSocket().then((res) => {
        if (!res.success && this.wantHost)
          this.scheduleHostReconnect()
      })
    }, delayMs)
  }

  private closeHostSocketOnly(): void {
    this.stopHostHeartbeat()
    this.stopHostStream()
    this.hosting = false
    if (this.hostWs) {
      const prev = this.hostWs
      this.hostWs = null
      try { prev.close() }
      catch {}
    }
  }

  stopHosting(): DeskStateSnapshot {
    this.wantHost = false
    if (this.hostReconnectTimer) {
      clearTimeout(this.hostReconnectTimer)
      this.hostReconnectTimer = null
    }
    this.clearIncomingRequestTimer()
    this.incomingRequest = null
    this.closeHostSocketOnly()
    this.emitSnapshot()
    return this.snapshot()
  }

  private clearIncomingRequestTimer(): void {
    if (this.incomingRequestTimer) {
      clearTimeout(this.incomingRequestTimer)
      this.incomingRequestTimer = null
    }
  }

  private handleIncomingRequest(msg: Extract<DeskWireMessage, { type: 'incoming-request' }>): void {
    if (this.config.accessMode === 'off') {
      if (this.hostWs) {
        this.sendWs(this.hostWs, {
          type: 'connect-response',
          requestId: msg.requestId,
          accepted: false,
          reason: 'Incoming connections are disabled',
        })
      }
      return
    }

    const peerKey = normalizeDeskId(msg.peerId || '') || msg.peerId || 'unknown'
    const now = Date.now()
    const failure = this.pinFailures.get(peerKey)
    if (failure && failure.lockedUntil > now) {
      if (this.hostWs) {
        this.sendWs(this.hostWs, {
          type: 'connect-response',
          requestId: msg.requestId,
          accepted: false,
          reason: 'Too many failed PIN attempts. Try again shortly.',
        })
      }
      return
    }

    // Auto-accept when unattended access is enabled and PIN checks out;
    // reject and track lockout if a wrong PIN is supplied.
    if (this.config.accessMode === 'unattended' && this.config.unattendedPinHash && typeof msg.pin === 'string' && msg.pin.length > 0) {
      if (verifyPin(msg.pin, this.config.unattendedPinHash)) {
        this.pinFailures.delete(peerKey)
        this.acceptIncoming(msg.requestId, {
          control: msg.requestedPermissions.control && this.config.defaultPermissions.control,
          clipboard: msg.requestedPermissions.clipboard && this.config.defaultPermissions.clipboard,
          fileTransfer: msg.requestedPermissions.fileTransfer && this.config.defaultPermissions.fileTransfer,
          audio: false,
        }, msg.peerId, msg.peerName, msg.peerOs)
        return
      }

      const prev = failure && now - failure.firstFailedAt <= this.pinLockoutWindowMs
        ? failure
        : { count: 0, firstFailedAt: now, lockedUntil: 0 }
      prev.count += 1
      const locked = prev.count >= this.pinLockoutMaxAttempts
      if (locked)
        prev.lockedUntil = now + this.pinLockoutDurationMs
      this.pinFailures.set(peerKey, prev)

      if (this.hostWs) {
        this.sendWs(this.hostWs, {
          type: 'connect-response',
          requestId: msg.requestId,
          accepted: false,
          reason: locked
            ? 'Too many failed PIN attempts. Try again shortly.'
            : 'Invalid unattended access PIN',
        })
      }
      return
    }

    // If an older incoming request is still pending, decline it cleanly before replacing.
    if (this.incomingRequest && this.incomingRequest.requestId !== msg.requestId && this.hostWs) {
      this.sendWs(this.hostWs, {
        type: 'connect-response',
        requestId: this.incomingRequest.requestId,
        accepted: false,
        reason: 'Superseded by a newer connection request',
      })
    }

    this.clearIncomingRequestTimer()
    this.incomingRequest = {
      requestId: msg.requestId,
      peerId: msg.peerId,
      peerName: msg.peerName,
      peerOs: msg.peerOs,
      requestedPermissions: msg.requestedPermissions,
      createdAt: now,
    }
    this.incomingRequestTimer = setTimeout(() => {
      this.incomingRequestTimer = null
      if (!this.incomingRequest || this.incomingRequest.requestId !== msg.requestId)
        return
      this.incomingRequest = null
      if (this.hostWs) {
        this.sendWs(this.hostWs, {
          type: 'connect-response',
          requestId: msg.requestId,
          accepted: false,
          reason: 'Connection request timed out',
        })
      }
      this.emitSnapshot()
    }, this.incomingRequestTtlMs)
    this.emitSnapshot()
  }

  respondToIncoming(input: {
    requestId: string
    accept: boolean
    viewOnly?: boolean
    permissions?: Partial<DeskPermissions>
  }): DeskStateSnapshot {
    const req = this.incomingRequest
    if (!req || req.requestId !== input.requestId)
      return this.snapshot()
    this.clearIncomingRequestTimer()
    this.incomingRequest = null

    if (!input.accept) {
      if (this.hostWs) {
        this.sendWs(this.hostWs, {
          type: 'connect-response',
          requestId: req.requestId,
          accepted: false,
          reason: 'Declined by user',
        })
      }
      this.emitSnapshot()
      return this.snapshot()
    }

    const granted: DeskPermissions = {
      control: input.viewOnly ? false : (input.permissions?.control ?? req.requestedPermissions.control),
      clipboard: input.permissions?.clipboard ?? req.requestedPermissions.clipboard,
      fileTransfer: input.permissions?.fileTransfer ?? req.requestedPermissions.fileTransfer,
      audio: false,
    }
    this.acceptIncoming(req.requestId, granted, req.peerId, req.peerName, req.peerOs)
    return this.snapshot()
  }

  private acceptIncoming(
    requestId: string,
    granted: DeskPermissions,
    peerId: string,
    peerName: string,
    peerOs: string,
  ): void {
    if (!this.hostWs)
      return
    this.hostSessionId = requestId
    this.hostSessionPermissions = granted
    this.hostFrameSeq = 0

    this.sendWs(this.hostWs, {
      type: 'connect-response',
      requestId,
      accepted: true,
      grantedPermissions: granted,
      hostName: this.config.alias,
      hostOs: osLabel(),
    })

    // Only update top-level session info if we aren't simultaneously viewing another desk.
    if (this.session.state === 'idle') {
      this.session = {
        sessionId: requestId,
        state: granted.control ? 'connected' : 'view-only',
        direction: 'incoming',
        remoteDeskId: peerId,
        remoteName: peerName,
        remoteOs: peerOs,
        permissions: granted,
        quality: this.config.quality,
        startedAt: Date.now(),
        fps: 0,
        latencyMs: null,
        frameWidth: this.hostScreenSize.width,
        frameHeight: this.hostScreenSize.height,
        frameSeq: 0,
        error: null,
      }
    }

    this.hostScreenSize = getLogicalDisplayBounds(this.activeDisplay)
    this.lastHostFrameHash = ''
    this.lastHostFrameSentAt = 0
    this.sendWs(this.hostWs, {
      type: 'displays-info',
      sessionId: requestId,
      displays: listDisplays(),
      activeDisplay: this.activeDisplay,
    })
    this.startHostStream()
    this.emitSnapshot()
  }

  private startHostStream(): void {
    this.stopHostStreamTimerOnly()
    const intervalMs = this.config.quality === 'low' ? 400 : this.config.quality === 'high' ? 140 : this.config.quality === 'lossless' ? 220 : 200

    const captureOnce = async () => {
      if (!this.hostWs || !this.hostSessionId || this.captureInFlight)
        return
      // Congestion backpressure: skip capture tick if outbound WS queue exceeds 2 MiB
      const buffered = Number((this.hostWs as unknown as { bufferedAmount?: number }).bufferedAmount ?? 0)
      if (buffered > 2 * 1024 * 1024)
        return
      this.captureInFlight = true
      try {
        const frame = await captureDisplayFrame({
          quality: this.config.quality,
          display: this.activeDisplay,
          privacyShield: this.config.privacyShield,
        })
        if (!frame || !this.hostWs || !this.hostSessionId)
          return
        const now = Date.now()
        // Frame deduplication: skip identical screens for up to 3s to save bandwidth & CPU
        if (frame.hash && frame.hash === this.lastHostFrameHash && now - this.lastHostFrameSentAt < 3000)
          return
        this.lastHostFrameHash = frame.hash
        this.lastHostFrameSentAt = now
        this.hostFrameSeq += 1
        this.sendWs(this.hostWs, {
          type: 'frame',
          sessionId: this.hostSessionId,
          seq: this.hostFrameSeq,
          timestamp: now,
          width: frame.width,
          height: frame.height,
          mime: frame.mime,
          dataUrl: frame.dataUrl,
        })
      }
      finally {
        this.captureInFlight = false
      }
    }

    void captureOnce()
    this.captureTimer = setInterval(() => { void captureOnce() }, intervalMs)
  }

  private stopHostStreamTimerOnly(): void {
    if (this.captureTimer) {
      clearInterval(this.captureTimer)
      this.captureTimer = null
    }
  }

  private stopHostStream(): void {
    this.stopHostStreamTimerOnly()
    resetInputState()
    const hadSession = Boolean(this.hostSessionId)
    if (this.hostSessionId && this.session.direction === 'incoming') {
      this.finalizeSessionDuration()
      this.resetSession()
    }
    this.hostSessionId = null
    if (hadSession)
      this.emitSnapshot()
  }

  async connect(input: {
    targetDeskId: string
    pin?: string
    relayUrl?: string
    viewOnly?: boolean
  }): Promise<{ success: boolean, error?: string, desk: DeskStateSnapshot }> {
    const normalized = normalizeDeskId(input.targetDeskId)
    if (!isValidDeskId(normalized))
      return { success: false, error: 'Enter a valid 9-digit Desk ID (e.g. 482 910 374)', desk: this.snapshot() }

    this.disconnectSession()
    const url = this.effectiveRelayUrl(input.relayUrl)
    const requestId = randomUUID()
    const requestedPermissions: DeskPermissions = {
      control: !input.viewOnly,
      clipboard: true,
      fileTransfer: true,
      audio: false,
    }

    this.session = {
      sessionId: requestId,
      state: 'connecting',
      direction: 'outgoing',
      remoteDeskId: normalized,
      remoteName: this.addressBook.find(e => normalizeDeskId(e.id) === normalized)?.alias ?? formatDeskId(normalized),
      remoteOs: null,
      permissions: requestedPermissions,
      quality: this.config.quality,
      startedAt: null,
      fps: 0,
      latencyMs: null,
      frameWidth: 0,
      frameHeight: 0,
      frameSeq: 0,
      error: null,
    }

    return new Promise((resolve) => {
      let settled = false
      const ws = new WebSocket(url)
      this.viewerWs = ws

      const timeout = setTimeout(() => {
        if (settled) return
        settled = true
        this.session.state = 'error'
        this.session.error = 'Timed out waiting for remote desk'
        resolve({ success: false, error: this.session.error, desk: this.snapshot() })
      }, 25_000)

      ws.addEventListener('open', () => {
        this.session.state = 'awaiting-approval'
        this.pingSentAt = Date.now()
        this.sendWs(ws, { type: 'ping', ts: this.pingSentAt })
        this.startViewerHeartbeat(ws)
        this.sendWs(ws, {
          type: 'connect-request',
          requestId,
          targetDeskId: normalized,
          peerId: this.config.deskId,
          peerName: this.config.alias,
          peerOs: osLabel(),
          pin: input.pin,
          requestedPermissions,
        })
        // Resolve immediately so the UI shows "Waiting for approval…" rather than blocking HTTP!
        if (!settled) {
          settled = true
          clearTimeout(timeout)
          resolve({ success: true, desk: this.snapshot() })
        }
      })

      ws.addEventListener('message', (event) => {
        let msg: DeskWireMessage
        try {
          msg = JSON.parse(String(event.data)) as DeskWireMessage
        }
        catch {
          return
        }

        if (msg.type === 'pong') {
          this.session.latencyMs = Math.max(1, Date.now() - msg.ts)
          return
        }

        if (msg.type === 'connect-response' && msg.requestId === requestId) {
          if (!msg.accepted) {
            this.session.state = 'error'
            this.session.error = msg.reason || 'Connection declined'
            this.emitSnapshot()
            return
          }
          const perms = msg.grantedPermissions ?? requestedPermissions
          this.session.state = perms.control ? 'connected' : 'view-only'
          this.session.permissions = perms
          this.session.remoteName = msg.hostName ?? this.session.remoteName
          this.session.remoteOs = msg.hostOs ?? 'macOS'
          this.session.startedAt = Date.now()
          this.session.error = null
          this.recordRecent({
            id: normalized,
            alias: this.session.remoteName || formatDeskId(normalized),
            os: this.session.remoteOs,
            connectedAt: new Date().toISOString(),
            durationSeconds: 0,
          })
          this.emitSnapshot()
          return
        }

        if (msg.type === 'frame' && msg.sessionId === this.session.sessionId) {
          const now = Date.now()
          this.frameTimes.push(now)
          this.frameTimes = this.frameTimes.filter(t => now - t <= 3000)
          this.session.fps = Math.round((this.frameTimes.length / 3) * 10) / 10
          this.session.frameWidth = msg.width
          this.session.frameHeight = msg.height
          this.session.frameSeq = msg.seq
          this.latestFrame = {
            seq: msg.seq,
            timestamp: msg.timestamp,
            width: msg.width,
            height: msg.height,
            mime: msg.mime,
            dataUrl: msg.dataUrl,
            bytes: msg.dataUrl.length,
          }
          this.emitFrame(this.latestFrame)
          return
        }

        if (msg.type === 'clipboard' && msg.sessionId === this.session.sessionId) {
          if (this.session.permissions.clipboard && typeof msg.text === 'string')
            writeSystemClipboard(msg.text)
          return
        }

        if (msg.type === 'displays-info' && msg.sessionId === this.session.sessionId) {
          this.remoteDisplays = Array.isArray(msg.displays) ? msg.displays : []
          this.remoteActiveDisplay = msg.activeDisplay || 1
          this.emitSnapshot()
          return
        }

        if (msg.type === 'presence-status') {
          this.applyPresenceStatus(msg.online)
          return
        }

        if (msg.type === 'cursor-presence') {
          this.applyIncomingCursor(msg.cursor)
          return
        }

        if (msg.type === 'annotation') {
          this.applyIncomingAnnotation(msg.stroke)
          return
        }

        if (msg.type === 'control-swap') {
          this.emitControlSwap(msg.targetPeerId, msg.sessionId, msg.roomId)
          return
        }

        if (msg.type === 'rtc-offer' || msg.type === 'rtc-answer' || msg.type === 'rtc-ice') {
          this.emitRtcSignal(msg)
          return
        }

        if (msg.type === 'file-ack' && msg.sessionId === this.session.sessionId) {
          const item = this.transfers.find(t => t.id === msg.transferId)
          if (item) {
            item.ok = msg.ok
            item.path = msg.savedPath
            this.emitSnapshot()
          }
          return
        }

        if (msg.type === 'disconnect') {
          this.disconnectSession(msg.reason)
        }
      })

      ws.addEventListener('error', () => {
        this.session.state = 'error'
        this.session.error = `Could not reach relay at ${url}`
        this.emitSnapshot()
        if (!settled) {
          settled = true
          clearTimeout(timeout)
          resolve({ success: false, error: this.session.error, desk: this.snapshot() })
        }
      })

      ws.addEventListener('close', () => {
        if (this.viewerWs === ws) {
          this.stopViewerHeartbeat()
          this.viewerWs = null
        }
        if (this.session.direction === 'outgoing' && this.session.state !== 'error') {
          this.finalizeSessionDuration()
          this.resetSession()
          this.emitSnapshot()
        }
      })
    })
  }

  private startViewerHeartbeat(ws: WebSocket): void {
    this.stopViewerHeartbeat()
    this.viewerHeartbeatTimer = setInterval(() => {
      if (this.viewerWs === ws && ws.readyState === WebSocket.OPEN)
        this.sendWs(ws, { type: 'ping', ts: Date.now() })
    }, 20_000)
  }

  private stopViewerHeartbeat(): void {
    if (this.viewerHeartbeatTimer) {
      clearInterval(this.viewerHeartbeatTimer)
      this.viewerHeartbeatTimer = null
    }
  }

  disconnectSession(reason?: string): DeskStateSnapshot {
    const activeId = this.session.sessionId
    this.stopViewerHeartbeat()
    this.finalizeSessionDuration()
    resetInputState()
    if (this.viewerWs) {
      if (activeId)
        this.sendWs(this.viewerWs, { type: 'disconnect', sessionId: activeId, reason })
      try { this.viewerWs.close() }
      catch {}
      this.viewerWs = null
    }
    if (this.hostSessionId && this.session.direction === 'incoming' && this.hostWs) {
      this.sendWs(this.hostWs, { type: 'disconnect', sessionId: this.hostSessionId, reason })
      this.stopHostStream()
    }
    this.resetSession()
    this.emitSnapshot()
    return this.snapshot()
  }

  sendInput(event: DeskInputEvent): boolean {
    if (!this.viewerWs || !this.session.sessionId || this.session.state !== 'connected')
      return false
    if (!this.session.permissions.control)
      return false
    this.sendWs(this.viewerWs, { type: 'input', sessionId: this.session.sessionId, event })
    return true
  }

  setSessionQuality(quality: DeskQuality): DeskStateSnapshot {
    this.config.quality = quality
    this.session.quality = quality
    this.saveConfig()
    if (this.viewerWs && this.session.sessionId)
      this.sendWs(this.viewerWs, { type: 'quality', sessionId: this.session.sessionId, quality })
    this.emitSnapshot()
    return this.snapshot()
  }

  pushClipboard(text?: string): { success: boolean, text: string } {
    const content = typeof text === 'string' ? text : readSystemClipboard()
    const ws = this.session.direction === 'outgoing' ? this.viewerWs : this.hostWs
    const sessionId = this.session.sessionId
    if (!ws || !sessionId || !content)
      return { success: false, text: content }
    this.sendWs(ws, { type: 'clipboard', sessionId, text: content })
    return { success: true, text: content }
  }

  sendFile(filename: string, base64: string): { success: boolean, transferId?: string, error?: string } {
    if (!this.viewerWs || !this.session.sessionId)
      return { success: false, error: 'No active remote desk session' }
    if (!this.session.permissions.fileTransfer)
      return { success: false, error: 'File transfer is not permitted on this session' }
    const safeName = path.basename(filename).replace(/[^\w.-]+/g, '_')
    if (!safeName)
      return { success: false, error: 'Invalid filename' }
    const estimatedBytes = Math.ceil(base64.length * 0.75)
    if (estimatedBytes > this.maxFileBytes)
      return { success: false, error: `File exceeds maximum allowed size (${Math.round(this.maxFileBytes / (1024 * 1024))} MiB)` }
    const transferId = randomUUID()
    this.sendWs(this.viewerWs, {
      type: 'file-data',
      sessionId: this.session.sessionId,
      transferId,
      filename: safeName,
      base64,
    })
    this.transfers.unshift({
      id: transferId,
      filename: safeName,
      direction: 'sent',
      ok: true,
      at: new Date().toISOString(),
    })
    if (this.transfers.length > 50)
      this.transfers.length = 50
    this.emitSnapshot()
    return { success: true, transferId }
  }

  private resolveUniqueDestination(destDir: string, safeName: string): string {
    const ext = path.extname(safeName)
    const stem = ext ? safeName.slice(0, -ext.length) : safeName
    let candidate = path.join(destDir, safeName)
    let index = 1
    while (fs.existsSync(candidate)) {
      candidate = path.join(destDir, `${stem} (${index})${ext}`)
      index += 1
    }
    return candidate
  }

  private receiveFile(msg: Extract<DeskWireMessage, { type: 'file-data' }>): void {
    if (!this.hostWs || !this.hostSessionPermissions.fileTransfer) {
      if (this.hostWs) {
        this.sendWs(this.hostWs, {
          type: 'file-ack',
          sessionId: msg.sessionId,
          transferId: msg.transferId,
          ok: false,
          error: 'File transfer not permitted',
        })
      }
      return
    }
    try {
      const base64 = typeof msg.base64 === 'string' ? msg.base64 : ''
      if (Math.ceil(base64.length * 0.75) > this.maxFileBytes) {
        this.sendWs(this.hostWs, {
          type: 'file-ack',
          sessionId: msg.sessionId,
          transferId: msg.transferId,
          ok: false,
          error: `File exceeds maximum allowed size (${Math.round(this.maxFileBytes / (1024 * 1024))} MiB)`,
        })
        return
      }
      const data = Buffer.from(base64, 'base64')
      if (data.byteLength > this.maxFileBytes) {
        this.sendWs(this.hostWs, {
          type: 'file-ack',
          sessionId: msg.sessionId,
          transferId: msg.transferId,
          ok: false,
          error: `File exceeds maximum allowed size (${Math.round(this.maxFileBytes / (1024 * 1024))} MiB)`,
        })
        return
      }
      const safeName = path.basename(msg.filename).replace(/[^\w.-]+/g, '_') || `file-${Date.now()}`
      fs.mkdirSync(this.downloadsDir, { recursive: true })
      const dest = this.resolveUniqueDestination(this.downloadsDir, safeName)
      fs.writeFileSync(dest, data)
      this.transfers.unshift({
        id: msg.transferId,
        filename: path.basename(dest),
        direction: 'received',
        ok: true,
        path: dest,
        at: new Date().toISOString(),
      })
      if (this.transfers.length > 50)
        this.transfers.length = 50
      this.sendWs(this.hostWs, {
        type: 'file-ack',
        sessionId: msg.sessionId,
        transferId: msg.transferId,
        ok: true,
        savedPath: dest,
      })
      this.emitSnapshot()
    }
    catch (err: any) {
      this.sendWs(this.hostWs, {
        type: 'file-ack',
        sessionId: msg.sessionId,
        transferId: msg.transferId,
        ok: false,
        error: err?.message || 'Could not save file',
      })
    }
  }

  upsertAddress(entry: Partial<DeskAddressEntry> & { id: string }): { success: boolean, error?: string, addressBook: DeskAddressEntry[] } {
    const clean = normalizeDeskId(entry.id)
    if (!isValidDeskId(clean))
      return { success: false, error: 'Desk ID must be 9 digits', addressBook: this.addressBook }

    const existing = this.addressBook.find(e => normalizeDeskId(e.id) === clean)
    const updated: DeskAddressEntry = {
      id: clean,
      alias: (entry.alias ?? existing?.alias ?? formatDeskId(clean)).trim() || formatDeskId(clean),
      hostname: entry.hostname ?? existing?.hostname,
      os: entry.os ?? existing?.os ?? 'macOS',
      notes: entry.notes ?? existing?.notes ?? '',
      tags: entry.tags ?? existing?.tags ?? [],
      favorite: entry.favorite ?? existing?.favorite ?? false,
      vpnIp: entry.vpnIp ?? existing?.vpnIp,
      relayUrl: entry.relayUrl !== undefined ? (entry.relayUrl.trim() || undefined) : existing?.relayUrl,
      lastConnectedAt: entry.lastConnectedAt ?? existing?.lastConnectedAt,
    }
    this.addressBook = [updated, ...this.addressBook.filter(e => normalizeDeskId(e.id) !== clean)]
    this.saveAddressBook()
    this.emitSnapshot()
    return { success: true, addressBook: [...this.addressBook] }
  }

  removeAddress(id: string): DeskAddressEntry[] {
    const clean = normalizeDeskId(id)
    this.addressBook = this.addressBook.filter(e => normalizeDeskId(e.id) !== clean)
    this.saveAddressBook()
    this.emitSnapshot()
    return [...this.addressBook]
  }

  private activeRealtimeSocket(): { ws: WebSocket, sessionId?: string, roomId?: string } | null {
    if (this.roomWs && this.roomWs.readyState === WebSocket.OPEN && this.activeRoom)
      return { ws: this.roomWs, roomId: this.activeRoom.roomId }
    if (this.viewerWs && this.viewerWs.readyState === WebSocket.OPEN && this.session.sessionId)
      return { ws: this.viewerWs, sessionId: this.session.sessionId }
    if (this.hostWs && this.hostWs.readyState === WebSocket.OPEN && this.hostSessionId)
      return { ws: this.hostWs, sessionId: this.hostSessionId }
    return null
  }

  sendCursorPresence(input: { x: number, y: number, visible?: boolean, color?: string }): boolean {
    const target = this.activeRealtimeSocket()
    if (!target)
      return false
    const cursor: DeskPeerCursor = {
      peerId: this.config.deskId,
      peerName: this.config.alias,
      color: input.color || '#2dd4bf',
      x: Math.max(0, Math.min(1, Number.isFinite(input.x) ? input.x : 0)),
      y: Math.max(0, Math.min(1, Number.isFinite(input.y) ? input.y : 0)),
      visible: input.visible !== false,
      updatedAt: Date.now(),
    }
    this.sendWs(target.ws, {
      type: 'cursor-presence',
      ...(target.sessionId ? { sessionId: target.sessionId } : {}),
      ...(target.roomId ? { roomId: target.roomId } : {}),
      cursor,
    })
    return true
  }

  sendAnnotation(input: {
    tool: 'pen' | 'laser' | 'clear'
    points?: Array<{ x: number, y: number }>
    color?: string
    ttlMs?: number
  }): DeskAnnotationStroke | null {
    const target = this.activeRealtimeSocket()
    const stroke: DeskAnnotationStroke = {
      id: randomUUID(),
      peerId: this.config.deskId,
      peerName: this.config.alias,
      color: input.color || '#2dd4bf',
      tool: input.tool,
      points: Array.isArray(input.points) ? input.points.slice(0, 256) : [],
      ttlMs: input.ttlMs,
      createdAt: Date.now(),
    }
    this.applyIncomingAnnotation(stroke)
    if (!target)
      return stroke
    this.sendWs(target.ws, {
      type: 'annotation',
      ...(target.sessionId ? { sessionId: target.sessionId } : {}),
      ...(target.roomId ? { roomId: target.roomId } : {}),
      stroke,
    })
    return stroke
  }

  clearAnnotations(): boolean {
    this.sendAnnotation({ tool: 'clear' })
    return true
  }

  swapControl(targetPeerId: string): boolean {
    const target = this.activeRealtimeSocket()
    if (!target || !targetPeerId.trim())
      return false
    this.sendWs(target.ws, {
      type: 'control-swap',
      ...(target.sessionId ? { sessionId: target.sessionId } : {}),
      ...(target.roomId ? { roomId: target.roomId } : {}),
      targetPeerId: targetPeerId.trim(),
    })
    return true
  }

  sendRtcSignal(msg: Extract<DeskWireMessage, { type: 'rtc-offer' | 'rtc-answer' | 'rtc-ice' }>): boolean {
    const target = this.activeRealtimeSocket()
    if (!target)
      return false
    this.sendWs(target.ws, {
      ...msg,
      ...(target.sessionId && !msg.sessionId ? { sessionId: target.sessionId } : {}),
      ...(target.roomId && !msg.roomId ? { roomId: target.roomId } : {}),
    })
    return true
  }

  async queryPresence(deskIds?: string[]): Promise<Record<string, { online: boolean, name?: string, os?: string }>> {
    const ids = (deskIds && deskIds.length > 0 ? deskIds : this.addressBook.map(e => e.id))
      .map(id => normalizeDeskId(id))
      .filter(id => isValidDeskId(id))
      .slice(0, 64)
    if (ids.length === 0)
      return {}

    const existingWs = this.hostWs && this.hostWs.readyState === WebSocket.OPEN
      ? this.hostWs
      : this.viewerWs && this.viewerWs.readyState === WebSocket.OPEN
        ? this.viewerWs
        : null

    if (existingWs) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.presenceResolvers.delete(onResult)
          resolve({})
        }, 3000)
        const onResult = (online: Record<string, { online: boolean, name?: string, os?: string }>) => {
          clearTimeout(timer)
          resolve(online)
        }
        this.presenceResolvers.add(onResult)
        this.sendWs(existingWs, { type: 'presence-query', deskIds: ids })
      })
    }

    const url = this.effectiveRelayUrl()
    return new Promise((resolve) => {
      let done = false
      const ws = new WebSocket(url)
      const finish = (res: Record<string, { online: boolean, name?: string, os?: string }>) => {
        if (done) return
        done = true
        clearTimeout(timer)
        try { ws.close() }
        catch {}
        resolve(res)
      }
      const timer = setTimeout(() => finish({}), 4000)
      ws.addEventListener('open', () => {
        this.sendWs(ws, { type: 'presence-query', deskIds: ids })
      })
      ws.addEventListener('message', (event) => {
        try {
          const parsed = JSON.parse(String(event.data)) as DeskWireMessage
          if (parsed.type === 'presence-status') {
            this.applyPresenceStatus(parsed.online)
            finish(parsed.online)
          }
        }
        catch {}
      })
      ws.addEventListener('error', () => finish({}))
    })
  }

  async joinRoom(
    roomId: string,
    opts: { role?: 'host' | 'viewer', relayUrl?: string } = {},
  ): Promise<{ success: boolean, room?: DeskRoomSnapshot, error?: string }> {
    const cleanRoom = roomId.trim().toLowerCase().replace(/[^a-z0-9-]/g, '')
    if (cleanRoom.length < 2 || cleanRoom.length > 48)
      return { success: false, error: 'Room code must be 2–48 letters, digits, or hyphens' }
    this.leaveRoom()
    const url = this.effectiveRelayUrl(opts.relayUrl)
    return new Promise((resolve) => {
      let settled = false
      const ws = new WebSocket(url)
      this.roomWs = ws
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        this.leaveRoom()
        resolve({ success: false, error: `Could not join room at ${url}` })
      }, 6000)

      ws.addEventListener('open', () => {
        this.sendWs(ws, {
          type: 'room-join',
          roomId: cleanRoom,
          peerId: this.config.deskId,
          name: this.config.alias,
          os: osLabel(),
          role: opts.role,
        })
      })

      ws.addEventListener('message', (event) => {
        let msg: DeskWireMessage
        try {
          msg = JSON.parse(String(event.data)) as DeskWireMessage
        }
        catch {
          return
        }
        if (msg.type === 'room-state') {
          this.activeRoom = msg.room
          this.emitSnapshot()
          if (!settled) {
            settled = true
            clearTimeout(timer)
            resolve({ success: true, room: msg.room })
          }
          return
        }
        if (msg.type === 'error' && !settled) {
          settled = true
          clearTimeout(timer)
          this.leaveRoom()
          resolve({ success: false, error: msg.message })
          return
        }
        if (msg.type === 'cursor-presence') {
          this.applyIncomingCursor(msg.cursor)
          return
        }
        if (msg.type === 'annotation') {
          this.applyIncomingAnnotation(msg.stroke)
          return
        }
        if (msg.type === 'control-swap') {
          this.emitControlSwap(msg.targetPeerId, msg.sessionId, msg.roomId)
          return
        }
        if (msg.type === 'rtc-offer' || msg.type === 'rtc-answer' || msg.type === 'rtc-ice') {
          this.emitRtcSignal(msg)
        }
      })

      ws.addEventListener('error', () => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          this.leaveRoom()
          resolve({ success: false, error: `Could not reach relay at ${url}` })
        }
      })

      ws.addEventListener('close', () => {
        if (this.roomWs === ws) {
          this.roomWs = null
          this.activeRoom = null
          this.emitSnapshot()
        }
      })
    })
  }

  leaveRoom(): DeskStateSnapshot {
    if (this.roomWs) {
      if (this.activeRoom)
        this.sendWs(this.roomWs, { type: 'room-leave', roomId: this.activeRoom.roomId })
      try { this.roomWs.close() }
      catch {}
      this.roomWs = null
    }
    this.activeRoom = null
    this.peerCursors.clear()
    this.annotations = []
    this.emitSnapshot()
    return this.snapshot()
  }

  openPermission(kind: 'screen-recording' | 'accessibility'): boolean {
    return openPermissionSettings(kind)
  }

  shutdown(): void {
    this.clearIncomingRequestTimer()
    this.leaveRoom()
    this.disconnectSession('App closed')
    this.stopHosting()
    if (this.localRelayStarted) {
      this.localRelay.stop()
      this.localRelayStarted = false
    }
  }

  private resetSession(): void {
    this.latestFrame = null
    this.frameTimes = []
    this.remoteDisplays = []
    this.remoteActiveDisplay = 1
    this.peerCursors.clear()
    this.annotations = []
    this.session = {
      sessionId: null,
      state: 'idle',
      direction: null,
      remoteDeskId: null,
      remoteName: null,
      remoteOs: null,
      permissions: { ...DEFAULT_DESK_PERMISSIONS },
      quality: this.config.quality,
      startedAt: null,
      fps: 0,
      latencyMs: null,
      frameWidth: 0,
      frameHeight: 0,
      frameSeq: 0,
      error: null,
    }
  }

  private finalizeSessionDuration(): void {
    if (!this.session.startedAt || !this.session.remoteDeskId)
      return
    const durationSeconds = Math.max(1, Math.round((Date.now() - this.session.startedAt) / 1000))
    const entry = this.recentSessions.find(r => r.id === this.session.remoteDeskId)
    if (!entry)
      return
    entry.durationSeconds = durationSeconds
    this.saveRecentSessions()
  }

  private recordRecent(entry: DeskRecentSession): void {
    this.recentSessions = [entry, ...this.recentSessions.filter(r => r.id !== entry.id)].slice(0, 12)
    this.saveRecentSessions()
  }

  private saveRecentSessions(): void {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true })
      fs.writeFileSync(this.recentSessionsPath(), `${JSON.stringify(this.recentSessions, null, 2)}\n`, { mode: 0o600 })
    }
    catch {}
  }

  private loadConfig(): DeskConfig {
    const fallback: DeskConfig = {
      deskId: this.initialPublicKey ? deriveDeskId(this.initialPublicKey) : generateDeskId(),
      alias: os.hostname().replace(/\.local$/, ''),
      relayUrl: this.defaultRelayUrl,
      accessMode: 'prompt',
      unattendedPinHash: null,
      defaultPermissions: { ...DEFAULT_DESK_PERMISSIONS },
      quality: 'balanced',
      privacyShield: {
        enabled: true,
        excludedApps: [...DEFAULT_PRIVACY_SHIELD_APPS],
      },
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.deskConfigPath(), 'utf8')) as Partial<DeskConfig>
      return {
        ...fallback,
        ...parsed,
        deskId: parsed.deskId && isValidDeskId(parsed.deskId) ? normalizeDeskId(parsed.deskId) : fallback.deskId,
        defaultPermissions: { ...DEFAULT_DESK_PERMISSIONS, ...(parsed.defaultPermissions ?? {}) },
        privacyShield: {
          enabled: typeof parsed.privacyShield?.enabled === 'boolean' ? parsed.privacyShield.enabled : true,
          excludedApps: Array.isArray(parsed.privacyShield?.excludedApps)
            ? parsed.privacyShield.excludedApps.map(a => String(a).trim()).filter(Boolean)
            : [...DEFAULT_PRIVACY_SHIELD_APPS],
        },
      }
    }
    catch {
      this.config = fallback
      this.saveConfig()
      return fallback
    }
  }

  private saveConfig(): void {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true })
      fs.writeFileSync(this.deskConfigPath(), `${JSON.stringify(this.config, null, 2)}\n`, { mode: 0o600 })
    }
    catch {}
  }

  private loadAddressBook(): DeskAddressEntry[] {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.addressBookPath(), 'utf8'))
      return Array.isArray(parsed) ? parsed as DeskAddressEntry[] : []
    }
    catch {
      return []
    }
  }

  private saveAddressBook(): void {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true })
      fs.writeFileSync(this.addressBookPath(), `${JSON.stringify(this.addressBook, null, 2)}\n`, { mode: 0o600 })
    }
    catch {}
  }

  private loadRecentSessions(): DeskRecentSession[] {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.recentSessionsPath(), 'utf8'))
      return Array.isArray(parsed) ? parsed as DeskRecentSession[] : []
    }
    catch {
      return []
    }
  }

  private sendWs(ws: WebSocket, msg: DeskWireMessage): void {
    try {
      if (ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify(msg))
    }
    catch {}
  }
}
