import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { DeskManager } from '../src'

describe('DeskManager (desktop Remote Desk agent)', () => {
  let tmpDir: string
  let prevSupportDir: string | undefined
  let dm: DeskManager | null = null

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddyvpn-desk-test-'))
    prevSupportDir = process.env.BUDDYVPN_SUPPORT_DIR
    process.env.BUDDYVPN_SUPPORT_DIR = tmpDir
  })

  afterEach(() => {
    dm?.shutdown()
    dm = null
    if (prevSupportDir === undefined)
      delete process.env.BUDDYVPN_SUPPORT_DIR
    else
      process.env.BUDDYVPN_SUPPORT_DIR = prevSupportDir
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('generates and persists a valid 9-digit Desk ID and address book', () => {
    dm = new DeskManager()
    const snap1 = dm.snapshot()
    expect(snap1.deskId).toMatch(/^[1-9]\d{8}$/)
    expect(snap1.formattedDeskId).toMatch(/^\d{3} \d{3} \d{3}$/)

    const up = dm.upsertAddress({ id: '482 910 374', alias: 'Studio Mac', os: 'macOS', favorite: true })
    expect(up.success).toBe(true)
    expect(up.addressBook).toHaveLength(1)
    expect(up.addressBook[0].id).toBe('482910374')

    dm.shutdown()
    dm = new DeskManager()
    expect(dm.snapshot().deskId).toBe(snap1.deskId)
    expect(dm.snapshot().addressBook).toHaveLength(1)

    const afterRemove = dm.removeAddress('482910374')
    expect(afterRemove).toHaveLength(0)
  })

  it('connects over embedded loopback relay with unattended PIN', async () => {
    dm = new DeskManager()
    const hosted = await dm.startHosting()
    expect(hosted.success).toBe(true)
    expect(hosted.desk.hosting).toBe(true)

    const pinned = dm.setUnattendedPin('2468')
    expect(pinned.hasUnattendedPin).toBe(true)
    expect(pinned.accessMode).toBe('unattended')

    const conn = await dm.connect({ targetDeskId: pinned.deskId, pin: '2468', viewOnly: false })
    expect(conn.success).toBe(true)

    // Wait for relay roundtrip
    for (let i = 0; i < 30; i++) {
      if (dm.snapshot().session.state === 'connected')
        break
      await new Promise(r => setTimeout(r, 25))
    }
    expect(dm.snapshot().session.state).toBe('connected')

    const q = dm.setSessionQuality('high')
    expect(q.quality).toBe('high')

    const disc = dm.disconnectSession()
    expect(disc.session.state).toBe('idle')
  })

  it('prompts for approval when no unattended PIN is supplied and supports decline', async () => {
    dm = new DeskManager()
    await dm.startHosting()
    const id = dm.snapshot().deskId

    await dm.connect({ targetDeskId: id, viewOnly: true })
    for (let i = 0; i < 30; i++) {
      if (dm.snapshot().incomingRequest)
        break
      await new Promise(r => setTimeout(r, 25))
    }
    const req = dm.snapshot().incomingRequest
    expect(req).not.toBeNull()

    dm.respondToIncoming({ requestId: req!.requestId, accept: false })
    for (let i = 0; i < 30; i++) {
      if (dm.snapshot().session.state === 'error')
        break
      await new Promise(r => setTimeout(r, 25))
    }
    expect(dm.snapshot().session.state).toBe('error')
    expect(dm.snapshot().session.error).toContain('Declined')
  })

  it('starts local relay lazily, preserves address book relayUrl, and emits subscriber events', async () => {
    const downloadsDir = path.join(tmpDir, 'downloads')
    dm = new DeskManager({ dataDir: tmpDir, downloadsDir })
    expect(dm.isLocalRelayRunning).toBe(false)
    expect(dm.localRelayUrl).toBe('')

    const events: string[] = []
    const unsub = dm.subscribe(ev => events.push(ev.type))

    const up = dm.upsertAddress({
      id: '482 910 374',
      alias: 'Office Mac',
      relayUrl: 'wss://relay.example.com/desk/ws',
    })
    expect(up.success).toBe(true)
    expect(up.addressBook[0].relayUrl).toBe('wss://relay.example.com/desk/ws')

    const hosted = await dm.startHosting()
    expect(hosted.success).toBe(true)
    expect(dm.isLocalRelayRunning).toBe(true)
    expect(dm.localRelayUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/)

    // Updating alias should NOT tear down hosting
    const renamed = dm.updateConfig({ alias: 'Renamed Mac' })
    expect(renamed.alias).toBe('Renamed Mac')
    expect(renamed.hosting).toBe(true)

    unsub()
    expect(events.length).toBeGreaterThanOrEqual(2)
  })

  it('enforces unattended PIN lockout, saves transferred files without overwrite, and tracks duration', async () => {
    const downloadsDir = path.join(tmpDir, 'downloads')
    dm = new DeskManager({
      dataDir: tmpDir,
      downloadsDir,
      pinLockoutMaxAttempts: 2,
      pinLockoutDurationMs: 5000,
    })
    await dm.startHosting()
    const pinned = dm.setUnattendedPin('9876')

    // 1st wrong PIN -> invalid PIN
    await dm.connect({ targetDeskId: pinned.deskId, pin: '0000' })
    for (let i = 0; i < 30; i++) {
      if (dm.snapshot().session.state === 'error')
        break
      await new Promise(r => setTimeout(r, 20))
    }
    expect(dm.snapshot().session.error).toContain('Invalid')

    // 2nd wrong PIN -> lockout
    await dm.connect({ targetDeskId: pinned.deskId, pin: '1111' })
    for (let i = 0; i < 30; i++) {
      if (dm.snapshot().session.state === 'error')
        break
      await new Promise(r => setTimeout(r, 20))
    }
    expect(dm.snapshot().session.error).toContain('Too many failed PIN attempts')

    // Even valid PIN is blocked during lockout for the same peer
    await dm.connect({ targetDeskId: pinned.deskId, pin: '9876' })
    for (let i = 0; i < 30; i++) {
      if (dm.snapshot().session.state === 'error')
        break
      await new Promise(r => setTimeout(r, 20))
    }
    expect(dm.snapshot().session.error).toContain('Too many failed PIN attempts')

    // Fresh manager without lockout tests file transfer collision disambiguation & session duration
    dm.shutdown()
    dm = new DeskManager({ dataDir: tmpDir, downloadsDir, maxFileBytes: 1024 })
    await dm.startHosting()
    await dm.connect({ targetDeskId: dm.snapshot().deskId, pin: '9876' })
    for (let i = 0; i < 30; i++) {
      if (dm.snapshot().session.state === 'connected')
        break
      await new Promise(r => setTimeout(r, 20))
    }
    expect(dm.snapshot().session.state).toBe('connected')

    const payload = Buffer.from('hello remote desk').toString('base64')
    const tx1 = dm.sendFile('notes.txt', payload)
    const tx2 = dm.sendFile('notes.txt', payload)
    expect(tx1.success).toBe(true)
    expect(tx2.success).toBe(true)

    // Oversized file is rejected client-side
    const huge = Buffer.alloc(2048, 65).toString('base64')
    const txHuge = dm.sendFile('huge.bin', huge)
    expect(txHuge.success).toBe(false)

    for (let i = 0; i < 40; i++) {
      if (fs.existsSync(path.join(downloadsDir, 'notes (1).txt')))
        break
      await new Promise(r => setTimeout(r, 25))
    }
    expect(fs.existsSync(path.join(downloadsDir, 'notes.txt'))).toBe(true)
    expect(fs.existsSync(path.join(downloadsDir, 'notes (1).txt'))).toBe(true)

    dm.disconnectSession()
    expect(dm.snapshot().recentSessions[0]?.durationSeconds).toBeGreaterThanOrEqual(1)
  })
})
