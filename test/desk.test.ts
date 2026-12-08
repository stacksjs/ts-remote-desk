import { afterEach, describe, expect, it } from 'bun:test'
import {
  DeskRelay,
  deriveDeskId,
  formatDeskId,
  generateDeskId,
  getLogicalDisplaySize,
  hashPin,
  isValidDeskId,
  listDisplays,
  normalizeDeskId,
  parseImageDimensions,
  verifyPin,
} from '../src'

describe('desk identity & security', () => {
  it('derives deterministic 9-digit Desk IDs from any seed', () => {
    const a = deriveDeskId('public-key-alpha')
    const b = deriveDeskId('public-key-alpha')
    const c = deriveDeskId('public-key-beta')
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(isValidDeskId(a)).toBe(true)
    expect(a).toMatch(/^[1-9]\d{8}$/)
  })

  it('formats and normalizes 9-digit Desk IDs', () => {
    expect(normalizeDeskId('482-910 374')).toBe('482910374')
    expect(formatDeskId('482910374')).toBe('482 910 374')
    expect(isValidDeskId('482 910 374')).toBe(true)
    expect(isValidDeskId('12345')).toBe(false)
    expect(isValidDeskId(generateDeskId())).toBe(true)
  })

  it('hashes and verifies unattended access PINs with scrypt', () => {
    const stored = hashPin('9482')
    expect(stored).not.toContain('9482')
    expect(verifyPin('9482', stored)).toBe(true)
    expect(verifyPin('0000', stored)).toBe(false)
    expect(verifyPin('9482', 'malformed')).toBe(false)
  })
})

describe('DeskRelay signaling & streaming', () => {
  let relay: DeskRelay | null = null

  afterEach(() => {
    relay?.stop()
    relay = null
  })

  it('routes host registration, connect handshake, frames, input, clipboard, and disconnect', async () => {
    relay = new DeskRelay({ host: '127.0.0.1', port: 0 })
    relay.start()
    const wsUrl = `ws://127.0.0.1:${relay.port}`

    const hostWs = new WebSocket(wsUrl)
    const viewerWs = new WebSocket(wsUrl)

    const hostMsgs: any[] = []
    const viewerMsgs: any[] = []

    const waitFor = (arr: any[], predicate: (m: any) => boolean, timeoutMs = 3000): Promise<any> =>
      new Promise((resolve, reject) => {
        const start = Date.now()
        const tick = () => {
          const hit = arr.find(predicate)
          if (hit)
            return resolve(hit)
          if (Date.now() - start > timeoutMs)
            return reject(new Error('Timed out waiting for relay message'))
          setTimeout(tick, 10)
        }
        tick()
      })

    hostWs.addEventListener('message', e => hostMsgs.push(JSON.parse(String(e.data))))
    viewerWs.addEventListener('message', e => viewerMsgs.push(JSON.parse(String(e.data))))

    await Promise.all([
      new Promise<void>(r => hostWs.addEventListener('open', () => r())),
      new Promise<void>(r => viewerWs.addEventListener('open', () => r())),
    ])

    const deskId = '482910374'
    hostWs.send(JSON.stringify({
      type: 'register-host',
      deskId,
      name: 'Studio Mac',
      os: 'macOS',
      accessMode: 'prompt',
    }))

    const reg = await waitFor(hostMsgs, m => m.type === 'host-registered')
    expect(reg.deskId).toBe(deskId)
    expect(relay.onlineHosts).toHaveLength(1)

    viewerWs.send(JSON.stringify({
      type: 'connect-request',
      requestId: 'req-1',
      targetDeskId: deskId,
      peerId: '111222333',
      peerName: 'MacBook Pro',
      peerOs: 'macOS',
      requestedPermissions: { control: true, clipboard: true, fileTransfer: true, audio: false },
    }))

    const incoming = await waitFor(hostMsgs, m => m.type === 'incoming-request')
    expect(incoming.requestId).toBe('req-1')
    expect(incoming.peerName).toBe('MacBook Pro')

    hostWs.send(JSON.stringify({
      type: 'connect-response',
      requestId: 'req-1',
      accepted: true,
      grantedPermissions: { control: true, clipboard: true, fileTransfer: true, audio: false },
      hostName: 'Studio Mac',
      hostOs: 'macOS',
    }))

    const accepted = await waitFor(viewerMsgs, m => m.type === 'connect-response')
    expect(accepted.accepted).toBe(true)
    expect(relay.activeSessionCount).toBe(1)

    // Host sends frame -> viewer receives it
    hostWs.send(JSON.stringify({
      type: 'frame',
      sessionId: 'req-1',
      seq: 1,
      timestamp: Date.now(),
      width: 1280,
      height: 720,
      mime: 'image/jpeg',
      dataUrl: 'data:image/jpeg;base64,AAAA',
    }))
    const frame = await waitFor(viewerMsgs, m => m.type === 'frame')
    expect(frame.seq).toBe(1)
    expect(frame.width).toBe(1280)

    // Viewer sends input + clipboard -> host receives them
    viewerWs.send(JSON.stringify({
      type: 'input',
      sessionId: 'req-1',
      event: { kind: 'mouse-click', x: 0.5, y: 0.5, button: 'left' },
    }))
    const input = await waitFor(hostMsgs, m => m.type === 'input')
    expect(input.event.kind).toBe('mouse-click')

    viewerWs.send(JSON.stringify({
      type: 'clipboard',
      sessionId: 'req-1',
      text: 'hello remote desk',
    }))
    const clip = await waitFor(hostMsgs, m => m.type === 'clipboard')
    expect(clip.text).toBe('hello remote desk')

    // Disconnect tears down session
    viewerWs.send(JSON.stringify({ type: 'disconnect', sessionId: 'req-1', reason: 'done' }))
    await waitFor(hostMsgs, m => m.type === 'disconnect')
    expect(relay.activeSessionCount).toBe(0)

    hostWs.close()
    viewerWs.close()
  })

  it('rejects connections to offline desks cleanly', async () => {
    relay = new DeskRelay({ host: '127.0.0.1', port: 0 })
    relay.start()
    const ws = new WebSocket(`ws://127.0.0.1:${relay.port}`)
    await new Promise<void>(r => ws.addEventListener('open', () => r()))

    const reply = await new Promise<any>((resolve) => {
      ws.addEventListener('message', e => resolve(JSON.parse(String(e.data))), { once: true })
      ws.send(JSON.stringify({
        type: 'connect-request',
        requestId: 'req-offline',
        targetDeskId: '999888777',
        peerId: '111222333',
        peerName: 'Viewer',
        peerOs: 'macOS',
        requestedPermissions: { control: true, clipboard: true, fileTransfer: false, audio: false },
      }))
    })
    expect(reply.type).toBe('connect-response')
    expect(reply.accepted).toBe(false)
    expect(reply.reason).toContain('offline')
    ws.close()
  })

  it('prevents host ID hijacking and third-party session spoofing', async () => {
    relay = new DeskRelay({ host: '127.0.0.1', port: 0 })
    relay.start()
    const wsUrl = `ws://127.0.0.1:${relay.port}`

    const hostWs = new WebSocket(wsUrl)
    const attackerWs = new WebSocket(wsUrl)
    const viewerWs = new WebSocket(wsUrl)

    const hostMsgs: any[] = []
    const attackerMsgs: any[] = []
    const viewerMsgs: any[] = []

    const waitFor = (arr: any[], predicate: (m: any) => boolean, timeoutMs = 2000): Promise<any> =>
      new Promise((resolve, reject) => {
        const start = Date.now()
        const tick = () => {
          const hit = arr.find(predicate)
          if (hit)
            return resolve(hit)
          if (Date.now() - start > timeoutMs)
            return reject(new Error('Timed out waiting for message'))
          setTimeout(tick, 10)
        }
        tick()
      })

    hostWs.addEventListener('message', e => hostMsgs.push(JSON.parse(String(e.data))))
    attackerWs.addEventListener('message', e => attackerMsgs.push(JSON.parse(String(e.data))))
    viewerWs.addEventListener('message', e => viewerMsgs.push(JSON.parse(String(e.data))))

    await Promise.all([
      new Promise<void>(r => hostWs.addEventListener('open', () => r())),
      new Promise<void>(r => attackerWs.addEventListener('open', () => r())),
      new Promise<void>(r => viewerWs.addEventListener('open', () => r())),
    ])

    const deskId = '555666777'
    hostWs.send(JSON.stringify({
      type: 'register-host',
      deskId,
      name: 'Legit Host',
      os: 'macOS',
      accessMode: 'prompt',
    }))
    await waitFor(hostMsgs, m => m.type === 'host-registered')

    // Attacker tries to hijack the same Desk ID
    attackerWs.send(JSON.stringify({
      type: 'register-host',
      deskId,
      name: 'Evil Host',
      os: 'Linux',
      accessMode: 'prompt',
    }))
    const hijackErr = await waitFor(attackerMsgs, m => m.type === 'error')
    expect(hijackErr.message).toContain('already registered')

    // Viewer initiates connection -> attacker tries to spoof connect-response
    viewerWs.send(JSON.stringify({
      type: 'connect-request',
      requestId: 'req-spoof',
      targetDeskId: deskId,
      peerId: '111222333',
      peerName: 'Viewer',
      peerOs: 'macOS',
      requestedPermissions: { control: true, clipboard: true, fileTransfer: true, audio: false },
    }))
    await waitFor(hostMsgs, m => m.type === 'incoming-request')

    attackerWs.send(JSON.stringify({
      type: 'connect-response',
      requestId: 'req-spoof',
      accepted: true,
      hostName: 'Evil Host',
    }))
    await new Promise(r => setTimeout(r, 60))
    expect(viewerMsgs.some(m => m.type === 'connect-response')).toBe(false)

    // Real host accepts
    hostWs.send(JSON.stringify({
      type: 'connect-response',
      requestId: 'req-spoof',
      accepted: true,
      grantedPermissions: { control: true, clipboard: true, fileTransfer: true, audio: false },
      hostName: 'Legit Host',
      hostOs: 'macOS',
    }))
    await waitFor(viewerMsgs, m => m.type === 'connect-response' && m.accepted === true)

    // Attacker tries to inject input & disconnect into active session
    attackerWs.send(JSON.stringify({
      type: 'input',
      sessionId: 'req-spoof',
      event: { kind: 'mouse-click', x: 0.5, y: 0.5, button: 'left' },
    }))
    attackerWs.send(JSON.stringify({
      type: 'disconnect',
      sessionId: 'req-spoof',
      reason: 'hijack',
    }))
    await new Promise(r => setTimeout(r, 60))
    expect(hostMsgs.some(m => m.type === 'input')).toBe(false)
    expect(relay.activeSessionCount).toBe(1)

    // Real viewer sends display switch -> forwarded to host
    viewerWs.send(JSON.stringify({
      type: 'display',
      sessionId: 'req-spoof',
      display: 2,
    }))
    const dispMsg = await waitFor(hostMsgs, m => m.type === 'display')
    expect(dispMsg.display).toBe(2)

    hostWs.close()
    attackerWs.close()
    viewerWs.close()
  })

  it('expires stale pending requests and rate-limits connect floods', async () => {
    relay = new DeskRelay({
      host: '127.0.0.1',
      port: 0,
      pendingTtlMs: 80,
      maxConnectRequestsPerMinute: 2,
    })
    relay.start()
    const wsUrl = `ws://127.0.0.1:${relay.port}`

    const hostWs = new WebSocket(wsUrl)
    const viewerWs = new WebSocket(wsUrl)
    const viewerMsgs: any[] = []
    viewerWs.addEventListener('message', e => viewerMsgs.push(JSON.parse(String(e.data))))

    await Promise.all([
      new Promise<void>(r => hostWs.addEventListener('open', () => r())),
      new Promise<void>(r => viewerWs.addEventListener('open', () => r())),
    ])

    hostWs.send(JSON.stringify({
      type: 'register-host',
      deskId: '777888999',
      name: 'Rate Host',
      os: 'macOS',
      accessMode: 'prompt',
    }))
    await new Promise(r => setTimeout(r, 40))

    // 1st request stays unanswered and should expire
    viewerWs.send(JSON.stringify({
      type: 'connect-request',
      requestId: 'req-ttl-1',
      targetDeskId: '777888999',
      peerId: '111222333',
      peerName: 'Viewer',
      peerOs: 'macOS',
      requestedPermissions: { control: true, clipboard: true, fileTransfer: false, audio: false },
    }))
    await new Promise(r => setTimeout(r, 30))
    expect(relay.pendingRequestCount).toBe(1)

    // 2nd and 3rd requests trigger rate limit on 3rd
    viewerWs.send(JSON.stringify({
      type: 'connect-request',
      requestId: 'req-ttl-2',
      targetDeskId: '777888999',
      peerId: '111222333',
      peerName: 'Viewer',
      peerOs: 'macOS',
      requestedPermissions: { control: true, clipboard: true, fileTransfer: false, audio: false },
    }))
    viewerWs.send(JSON.stringify({
      type: 'connect-request',
      requestId: 'req-ttl-3',
      targetDeskId: '777888999',
      peerId: '111222333',
      peerName: 'Viewer',
      peerOs: 'macOS',
      requestedPermissions: { control: true, clipboard: true, fileTransfer: false, audio: false },
    }))

    await new Promise(r => setTimeout(r, 120))
    const rateLimited = viewerMsgs.find(m => m.requestId === 'req-ttl-3')
    expect(rateLimited?.accepted).toBe(false)
    expect(rateLimited?.reason).toContain('Too many connection attempts')
    expect(relay.pendingRequestCount).toBe(0)

    hostWs.close()
    viewerWs.close()
  })
})

describe('capture helpers & image header parsing', () => {
  it('parses PNG and JPEG dimensions from binary headers', () => {
    // Minimal PNG header (signature + IHDR length + IHDR + width=1920 + height=1080)
    const png = new Uint8Array(24)
    png.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A], 0)
    const pngView = new DataView(png.buffer)
    pngView.setUint32(16, 1920, false)
    pngView.setUint32(20, 1080, false)
    expect(parseImageDimensions(png)).toEqual({ width: 1920, height: 1080 })

    // Minimal JPEG header with SOF0 marker (height=720, width=1280)
    const jpg = new Uint8Array([
      0xFF, 0xD8,
      0xFF, 0xC0,
      0x00, 0x0B, // segment length
      0x08, // precision
      0x02, 0xD0, // height = 720
      0x05, 0x00, // width = 1280
      0x03, // components
    ])
    expect(parseImageDimensions(jpg)).toEqual({ width: 1280, height: 720 })
    expect(parseImageDimensions(new Uint8Array([1, 2, 3]))).toBeNull()
  })

  it('returns positive logical display geometry', () => {
    const displays = listDisplays()
    expect(displays.length).toBeGreaterThanOrEqual(1)
    const primary = getLogicalDisplaySize(1)
    expect(primary.width).toBeGreaterThan(0)
    expect(primary.height).toBeGreaterThan(0)
  })
})
