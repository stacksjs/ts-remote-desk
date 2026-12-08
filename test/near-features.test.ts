import { afterEach, describe, expect, it } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  computeInputPoint,
  decodeBinaryFrame,
  DEFAULT_PRIVACY_SHIELD_APPS,
  DeskManager,
  DeskRelay,
  encodeBinaryFrame,
  hashFrameBytes,
  resolveMacKeyCode,
} from '../src'

const tempDirs: string[] = []
const relays: DeskRelay[] = []
const managers: DeskManager[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'near-engine-test-'))
  tempDirs.push(dir)
  return dir
}

function makeRelay(): DeskRelay {
  const relay = new DeskRelay({ host: '127.0.0.1', port: 0 })
  relay.start()
  relays.push(relay)
  return relay
}

function makeManager(relayUrl: string, keySeed: string): DeskManager {
  const dir = makeTempDir()
  const mgr = new DeskManager({
    dataDir: dir,
    downloadsDir: path.join(dir, 'downloads'),
    publicKey: keySeed,
    defaultRelayUrl: relayUrl,
  })
  managers.push(mgr)
  return mgr
}

function waitForMessage<T = any>(ws: WebSocket, predicate: (msg: any) => boolean, timeoutMs = 4000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('Timed out waiting for WebSocket message'))
    }, timeoutMs)
    const onMessage = (event: MessageEvent) => {
      let data: any = event.data
      if (typeof data === 'string') {
        try {
          data = JSON.parse(data)
        }
        catch {
          return
        }
      }
      if (predicate(data)) {
        cleanup()
        resolve(data as T)
      }
    }
    const cleanup = () => {
      clearTimeout(timer)
      ws.removeEventListener('message', onMessage)
    }
    ws.addEventListener('message', onMessage)
  })
}

async function openWs(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url)
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true })
    ws.addEventListener('error', () => reject(new Error(`WS failed: ${url}`)), { once: true })
  })
  return ws
}

afterEach(() => {
  while (managers.length > 0)
    managers.pop()?.shutdown()
  while (relays.length > 0)
    relays.pop()?.stop()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir)
      fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('Near binary frame codec & hashing', () => {
  it('roundtrips binary frames and rejects invalid headers', () => {
    const payload = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4, 5, 6])
    const encoded = encodeBinaryFrame({
      sessionId: 'sess-near-01',
      seq: 42,
      timestamp: Date.now(),
      width: 1920,
      height: 1080,
      mime: 'image/jpeg',
    }, payload)
    const decoded = decodeBinaryFrame(encoded)
    expect(decoded).not.toBeNull()
    expect(decoded!.header.sessionId).toBe('sess-near-01')
    expect(decoded!.header.seq).toBe(42)
    expect(decoded!.header.width).toBe(1920)
    expect(decoded!.header.height).toBe(1080)
    expect(decoded!.header.mime).toBe('image/jpeg')
    expect(Array.from(decoded!.payload)).toEqual(Array.from(payload))

    // Reject corrupted magic bytes and truncated payloads
    const badMagic = new Uint8Array(encoded)
    badMagic[0] = 0x00
    expect(decodeBinaryFrame(badMagic)).toBeNull()
    expect(decodeBinaryFrame(new Uint8Array([0x4E, 0x46]))).toBeNull()
  })

  it('produces deterministic hashes for identical bytes and distinct hashes on change', () => {
    const a = new Uint8Array(4096)
    const b = new Uint8Array(4096)
    for (let i = 0; i < a.length; i++) {
      a[i] = i % 251
      b[i] = i % 251
    }
    expect(hashFrameBytes(a)).toBe(hashFrameBytes(b))
    b[2048] = (b[2048]! + 1) & 0xFF
    expect(hashFrameBytes(a)).not.toBe(hashFrameBytes(b))
  })
})

describe('CoreGraphics keycode & multi-monitor math', () => {
  it('resolves special, lowercase, uppercase, and shifted symbols', () => {
    expect(resolveMacKeyCode('Enter')).toEqual({ keyCode: 36, impliedShift: false })
    expect(resolveMacKeyCode('a')).toEqual({ keyCode: 0, impliedShift: false })
    expect(resolveMacKeyCode('A')).toEqual({ keyCode: 0, impliedShift: true })
    expect(resolveMacKeyCode('@')).toEqual({ keyCode: 19, impliedShift: true })
    expect(resolveMacKeyCode('ArrowRight')).toEqual({ keyCode: 124, impliedShift: false })
  })

  it('maps normalized 0..1 coordinates onto negative and positive multi-monitor origins', () => {
    expect(computeInputPoint(0.5, 0.5, { originX: -1920, originY: 0, width: 1920, height: 1080 })).toEqual({
      px: -960,
      py: 540,
    })
    expect(computeInputPoint(1.5, -0.2, { originX: 1440, originY: 100, width: 2560, height: 1440 })).toEqual({
      px: 4000,
      py: 100,
    })
  })
})

describe('DeskRelay presence, rooms, WebRTC signaling, and binary frames', () => {
  it('answers presence queries accurately for online and offline desks', async () => {
    const relay = makeRelay()
    const url = `ws://127.0.0.1:${relay.port}`
    const host = await openWs(url)
    const client = await openWs(url)

    const regDone = waitForMessage(host, m => m.type === 'host-registered')
    host.send(JSON.stringify({
      type: 'register-host',
      deskId: '482910374',
      name: 'Studio Mac',
      os: 'macOS',
      accessMode: 'prompt',
    }))
    await regDone

    const statusPromise = waitForMessage(client, m => m.type === 'presence-status')
    client.send(JSON.stringify({
      type: 'presence-query',
      deskIds: ['482 910 374', '999 888 777'],
    }))
    const status = await statusPromise
    expect(status.online['482910374']?.online).toBe(true)
    expect(status.online['482910374']?.name).toBe('Studio Mac')
    expect(status.online['999888777']?.online).toBe(false)

    host.close()
    client.close()
  })

  it('enforces 10-participant room cap, supports control-swap, WebRTC signaling, and driver failover', async () => {
    const relay = makeRelay()
    const url = `ws://127.0.0.1:${relay.port}`
    const sockets: WebSocket[] = []

    for (let i = 0; i < 10; i++) {
      const ws = await openWs(url)
      sockets.push(ws)
      const joined = waitForMessage(ws, m => m.type === 'room-state' && m.room.participants.length === i + 1)
      ws.send(JSON.stringify({
        type: 'room-join',
        roomId: 'design-crit',
        peerId: `peer-${i + 1}`,
        name: `Member ${i + 1}`,
        os: 'macOS',
        role: i === 0 ? 'host' : 'viewer',
      }))
      await joined
    }

    expect(relay.activeRoomCount).toBe(1)

    // 11th participant is rejected
    const extra = await openWs(url)
    const rejected = waitForMessage(extra, m => m.type === 'error')
    extra.send(JSON.stringify({
      type: 'room-join',
      roomId: 'design-crit',
      peerId: 'peer-11',
      name: 'Overflow',
      os: 'macOS',
    }))
    const errMsg = await rejected
    expect(errMsg.message).toContain('full')
    extra.close()

    // Control swap to peer-2
    const swapUpdate = waitForMessage(sockets[0]!, m => m.type === 'room-state' && m.room.driverPeerId === 'peer-2')
    sockets[0]!.send(JSON.stringify({
      type: 'control-swap',
      roomId: 'design-crit',
      targetPeerId: 'peer-2',
    }))
    const swapped = await swapUpdate
    expect(swapped.room.driverPeerId).toBe('peer-2')

    // Directed WebRTC offer forwarding from peer-1 to peer-2
    const rtcReceived = waitForMessage(sockets[1]!, m => m.type === 'rtc-offer' && m.fromPeerId === 'peer-1')
    sockets[0]!.send(JSON.stringify({
      type: 'rtc-offer',
      roomId: 'design-crit',
      fromPeerId: 'peer-1',
      targetPeerId: 'peer-2',
      sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n',
    }))
    const offer = await rtcReceived
    expect(offer.sdp).toContain('v=0')

    // Driver disconnects -> automatic failover back to host (peer-1)
    const failover = waitForMessage(sockets[0]!, m => m.type === 'room-state' && m.room.driverPeerId === 'peer-1')
    sockets[1]!.close()
    const afterFailover = await failover
    expect(afterFailover.room.driverPeerId).toBe('peer-1')

    for (const ws of sockets)
      ws.close()
  })

  it('routes binary NFRM frames between paired host and viewer sockets', async () => {
    const relay = makeRelay()
    const url = `ws://127.0.0.1:${relay.port}`
    const host = await openWs(url)
    const viewer = await openWs(url)

    const reg = waitForMessage(host, m => m.type === 'host-registered')
    host.send(JSON.stringify({
      type: 'register-host',
      deskId: '123456789',
      name: 'Host',
      os: 'macOS',
      accessMode: 'prompt',
    }))
    await reg

    const incoming = waitForMessage(host, m => m.type === 'incoming-request')
    viewer.send(JSON.stringify({
      type: 'connect-request',
      requestId: 'req-bin-1',
      targetDeskId: '123456789',
      peerId: '987654321',
      peerName: 'Viewer',
      peerOs: 'iOS',
      requestedPermissions: { control: true, clipboard: true, fileTransfer: true, audio: false },
    }))
    await incoming

    const accepted = waitForMessage(viewer, m => m.type === 'connect-response' && m.accepted)
    host.send(JSON.stringify({
      type: 'connect-response',
      requestId: 'req-bin-1',
      accepted: true,
      grantedPermissions: { control: true, clipboard: true, fileTransfer: true, audio: false },
    }))
    await accepted

    const binaryReceived = new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Binary frame timeout')), 3000)
      viewer.addEventListener('message', (event) => {
        if (event.data instanceof ArrayBuffer || ArrayBuffer.isView(event.data)) {
          clearTimeout(timer)
          const bytes = event.data instanceof ArrayBuffer
            ? new Uint8Array(event.data)
            : new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength)
          resolve(bytes)
        }
      })
    })

    const frameBuf = encodeBinaryFrame({
      sessionId: 'req-bin-1',
      seq: 7,
      timestamp: Date.now(),
      width: 1280,
      height: 720,
      mime: 'image/jpeg',
    }, new Uint8Array([9, 8, 7, 6]))
    host.send(frameBuf)

    const raw = await binaryReceived
    const decoded = decodeBinaryFrame(raw)
    expect(decoded?.header.sessionId).toBe('req-bin-1')
    expect(decoded?.header.seq).toBe(7)
    expect(Array.from(decoded!.payload)).toEqual([9, 8, 7, 6])

    host.close()
    viewer.close()
  })
})

describe('DeskManager Privacy Shield, presence, rooms, cursors, and annotations', () => {
  it('persists Privacy Shield settings across manager instances', () => {
    const dir = makeTempDir()
    const m1 = new DeskManager({ dataDir: dir, publicKey: 'near-shield-key' })
    managers.push(m1)
    expect(m1.snapshot().privacyShield.enabled).toBe(true)
    expect(m1.snapshot().privacyShield.excludedApps).toEqual(DEFAULT_PRIVACY_SHIELD_APPS)

    m1.setPrivacyShield({ enabled: false, excludedApps: ['1Password', 'Messages'] })
    expect(m1.snapshot().privacyShield.enabled).toBe(false)
    expect(m1.snapshot().privacyShield.excludedApps).toEqual(['1Password', 'Messages'])

    const m2 = new DeskManager({ dataDir: dir, publicKey: 'near-shield-key' })
    managers.push(m2)
    expect(m2.snapshot().privacyShield.enabled).toBe(false)
    expect(m2.snapshot().privacyShield.excludedApps).toEqual(['1Password', 'Messages'])
  })

  it('syncs presence, rooms, live cursors, and annotations between two managers', async () => {
    const relay = makeRelay()
    const url = `ws://127.0.0.1:${relay.port}`
    const host = makeManager(url, 'near-host-seed-1')
    const peer = makeManager(url, 'near-peer-seed-2')

    const startRes = await host.startHosting()
    expect(startRes.success).toBe(true)

    peer.upsertAddress({ id: host.snapshot().deskId, alias: 'Mac Studio' })
    const presence = await peer.queryPresence()
    expect(presence[host.snapshot().deskId]?.online).toBe(true)
    expect(peer.snapshot().addressBook[0]?.online).toBe(true)

    const hostRoom = await host.joinRoom('near-pair-01', { role: 'host' })
    expect(hostRoom.success).toBe(true)
    const peerRoom = await peer.joinRoom('near-pair-01', { role: 'viewer' })
    expect(peerRoom.success).toBe(true)
    expect(peerRoom.room?.participants.length).toBe(2)

    const cursorArrived = new Promise<void>((resolve) => {
      const unsub = host.subscribe((ev) => {
        if (ev.type === 'snapshot' && ev.snapshot.peerCursors.length > 0) {
          unsub()
          resolve()
        }
      })
    })
    expect(peer.sendCursorPresence({ x: 0.42, y: 0.71, color: '#38bdf8' })).toBe(true)
    await cursorArrived
    expect(host.snapshot().peerCursors[0]?.x).toBeCloseTo(0.42, 2)

    const strokeArrived = new Promise<void>((resolve) => {
      const unsub = host.subscribe((ev) => {
        if (ev.type === 'snapshot' && ev.snapshot.annotations.length > 0) {
          unsub()
          resolve()
        }
      })
    })
    peer.sendAnnotation({
      tool: 'pen',
      color: '#2dd4bf',
      points: [{ x: 0.1, y: 0.2 }, { x: 0.3, y: 0.4 }],
    })
    await strokeArrived
    expect(host.snapshot().annotations.length).toBe(1)

    peer.leaveRoom()
    host.leaveRoom()
  })
})
