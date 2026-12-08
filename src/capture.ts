import type { DeskDisplayInfo, DeskInputEvent, DeskQuality } from './types'
import { dlopen, FFIType, ptr } from 'bun:ffi'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'

export interface CapturedFrame {
  dataUrl: string
  width: number
  height: number
  mime: string
  bytes: number
}

export interface MacOSDeskPermissions {
  supported: boolean
  screenRecording: boolean
  accessibility: boolean
}

const QUALITY_SETTINGS: Record<DeskQuality, { format: 'jpg' | 'png', maxWidth: number }> = {
  low: { format: 'jpg', maxWidth: 960 },
  balanced: { format: 'jpg', maxWidth: 1280 },
  high: { format: 'jpg', maxWidth: 1680 },
  lossless: { format: 'png', maxWidth: 2560 },
}

const SPECIAL_KEY_CODES: Record<string, number> = {
  Enter: 36,
  Return: 36,
  Tab: 48,
  Space: 49,
  ' ': 49,
  Backspace: 51,
  Escape: 53,
  CapsLock: 57,
  Insert: 114,
  Home: 115,
  PageUp: 116,
  Delete: 117,
  End: 119,
  PageDown: 121,
  ArrowLeft: 123,
  ArrowRight: 124,
  ArrowDown: 125,
  ArrowUp: 126,
  F1: 122,
  F2: 120,
  F3: 99,
  F4: 118,
  F5: 96,
  F6: 97,
  F7: 98,
  F8: 100,
  F9: 101,
  F10: 109,
  F11: 103,
  F12: 111,
}

interface NativeMacSymbols {
  CGMainDisplayID: () => number
  CGDisplayPixelsWide: (display: number) => number | bigint
  CGDisplayPixelsHigh: (display: number) => number | bigint
  CGGetActiveDisplayList: (maxDisplays: number, activeDisplays: ReturnType<typeof ptr>, displayCount: ReturnType<typeof ptr>) => number
  CGPreflightScreenCaptureAccess: () => boolean
  AXIsProcessTrusted: () => boolean
}

let cachedNative: NativeMacSymbols | null | undefined

function loadNativeMacSymbols(): NativeMacSymbols | null {
  if (cachedNative !== undefined)
    return cachedNative
  if (process.platform !== 'darwin') {
    cachedNative = null
    return null
  }
  try {
    const cg = dlopen('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics', {
      CGMainDisplayID: { args: [], returns: FFIType.u32 },
      CGDisplayPixelsWide: { args: [FFIType.u32], returns: FFIType.u64 },
      CGDisplayPixelsHigh: { args: [FFIType.u32], returns: FFIType.u64 },
      CGGetActiveDisplayList: { args: [FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      CGPreflightScreenCaptureAccess: { args: [], returns: FFIType.bool },
    })
    const as = dlopen('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices', {
      AXIsProcessTrusted: { args: [], returns: FFIType.bool },
    })
    cachedNative = {
      CGMainDisplayID: () => cg.symbols.CGMainDisplayID(),
      CGDisplayPixelsWide: (id: number) => cg.symbols.CGDisplayPixelsWide(id),
      CGDisplayPixelsHigh: (id: number) => cg.symbols.CGDisplayPixelsHigh(id),
      CGGetActiveDisplayList: (max, list, count) => cg.symbols.CGGetActiveDisplayList(max, list, count),
      CGPreflightScreenCaptureAccess: () => Boolean(cg.symbols.CGPreflightScreenCaptureAccess()),
      AXIsProcessTrusted: () => Boolean(as.symbols.AXIsProcessTrusted()),
    }
    return cachedNative
  }
  catch {
    cachedNative = null
    return null
  }
}

/**
 * Parse pixel dimensions directly from PNG or JPEG headers so capture never
 * needs an extra `sips -g` subprocess on every frame.
 */
export function parseImageDimensions(bytes: Uint8Array): { width: number, height: number } | null {
  // PNG: 8-byte signature + IHDR chunk (width @ 16..19, height @ 20..23)
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const width = view.getUint32(16, false)
    const height = view.getUint32(20, false)
    if (width > 0 && height > 0)
      return { width, height }
  }

  // JPEG: SOI (FF D8) followed by SOF0/SOF1/SOF2 markers (FF C0..C3)
  if (bytes.length >= 4 && bytes[0] === 0xFF && bytes[1] === 0xD8) {
    let offset = 2
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xFF) {
        offset += 1
        continue
      }
      const marker = bytes[offset + 1]!
      if (marker === 0xD9 || marker === 0xDA)
        break
      const length = (bytes[offset + 2]! << 8) | bytes[offset + 3]!
      if (length < 2)
        break
      if (marker === 0xC0 || marker === 0xC1 || marker === 0xC2 || marker === 0xC3) {
        const height = (bytes[offset + 5]! << 8) | bytes[offset + 6]!
        const width = (bytes[offset + 7]! << 8) | bytes[offset + 8]!
        if (width > 0 && height > 0)
          return { width, height }
        break
      }
      offset += 2 + length
    }
  }

  return null
}

/** Enumerate active macOS displays with logical point dimensions via CoreGraphics FFI. */
export function listDisplays(): DeskDisplayInfo[] {
  const native = loadNativeMacSymbols()
  if (!native)
    return []
  try {
    const mainId = native.CGMainDisplayID()
    const ids = new Uint32Array(16)
    const countBuf = new Uint32Array(1)
    const err = native.CGGetActiveDisplayList(16, ptr(ids), ptr(countBuf))
    const count = err === 0 ? Math.min(16, countBuf[0] ?? 0) : 0
    if (count === 0) {
      return [{
        index: 1,
        id: mainId,
        width: Math.max(1, Number(native.CGDisplayPixelsWide(mainId)) || 1440),
        height: Math.max(1, Number(native.CGDisplayPixelsHigh(mainId)) || 900),
        isMain: true,
      }]
    }
    const list: DeskDisplayInfo[] = []
    for (let i = 0; i < count; i++) {
      const id = ids[i]!
      list.push({
        index: i + 1,
        id,
        width: Math.max(1, Number(native.CGDisplayPixelsWide(id)) || 1440),
        height: Math.max(1, Number(native.CGDisplayPixelsHigh(id)) || 900),
        isMain: id === mainId,
      })
    }
    return list
  }
  catch {
    return []
  }
}

/**
 * Resolve the logical point dimensions of the target display (`1`-based index)
 * so CoreGraphics mouse injection maps accurately regardless of stream quality.
 */
export function getLogicalDisplaySize(displayIndex = 1): { width: number, height: number } {
  const displays = listDisplays()
  const chosen = displays.find(d => d.index === displayIndex) ?? displays.find(d => d.isMain) ?? displays[0]
  if (chosen)
    return { width: chosen.width, height: chosen.height }
  return { width: 1440, height: 900 }
}

async function runAsync(cmd: string[], captureStdout = false): Promise<{ exitCode: number, stdout: string }> {
  const proc = Bun.spawn(cmd, {
    stdout: captureStdout ? 'pipe' : 'ignore',
    stderr: 'ignore',
  })
  const stdout = captureStdout ? await new Response(proc.stdout).text() : ''
  const exitCode = await proc.exited
  return { exitCode, stdout }
}

/**
 * Capture a display on macOS into a base64 data URL.
 *
 * Uses `screencapture -x` (silent, no shutter sound) and resizes with `sips`
 * only when the captured frame exceeds the tier's `maxWidth`. Dimensions are
 * read directly from PNG/JPEG headers to avoid spawning a second `sips` call.
 */
export async function captureDisplayFrame(options: {
  quality?: DeskQuality
  display?: number
} = {}): Promise<CapturedFrame | null> {
  if (process.platform !== 'darwin')
    return null

  const quality = options.quality ?? 'balanced'
  const spec = QUALITY_SETTINGS[quality] ?? QUALITY_SETTINGS.balanced
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-desk-frame-'))
  const file = path.join(dir, `frame.${spec.format}`)

  try {
    const args = ['-x', '-t', spec.format]
    if (options.display && Number.isInteger(options.display) && options.display > 0)
      args.push('-D', String(options.display))
    args.push(file)

    const cap = await runAsync(['screencapture', ...args])
    if (cap.exitCode !== 0 || !fs.existsSync(file))
      return null

    let bytes = await Bun.file(file).bytes()
    let dims = parseImageDimensions(bytes)

    // Only invoke `sips` when downscaling is actually needed.
    if (spec.maxWidth > 0 && (!dims || dims.width > spec.maxWidth)) {
      await runAsync(['sips', '--resampleWidth', String(spec.maxWidth), file])
      bytes = await Bun.file(file).bytes()
      dims = parseImageDimensions(bytes)
    }

    const width = dims?.width ?? 1280
    const height = dims?.height ?? 720
    const mime = spec.format === 'png' ? 'image/png' : 'image/jpeg'
    return {
      dataUrl: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`,
      width,
      height,
      mime,
      bytes: bytes.byteLength,
    }
  }
  catch {
    return null
  }
  finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

let cachedPerms: { at: number, value: MacOSDeskPermissions } | null = null

/**
 * Probe macOS Screen Recording and Accessibility authorization without raising
 * blocking modal dialogs or spawning `osascript` (uses CoreGraphics/ApplicationServices FFI).
 */
export function checkMacOSPermissions(forceRefresh = false): MacOSDeskPermissions {
  if (process.platform !== 'darwin')
    return { supported: false, screenRecording: false, accessibility: false }

  const now = Date.now()
  if (!forceRefresh && cachedPerms && now - cachedPerms.at < 5_000)
    return cachedPerms.value

  const native = loadNativeMacSymbols()
  if (native) {
    try {
      const value: MacOSDeskPermissions = {
        supported: true,
        screenRecording: native.CGPreflightScreenCaptureAccess(),
        accessibility: native.AXIsProcessTrusted(),
      }
      cachedPerms = { at: now, value }
      return value
    }
    catch {}
  }

  const script = `
ObjC.import('CoreGraphics');
ObjC.import('ApplicationServices');
var sr = false;
var ax = false;
try { sr = Boolean($.CGPreflightScreenCaptureAccess()); } catch (e) {}
try { ax = Boolean($.AXIsProcessTrusted()); } catch (e) {}
JSON.stringify({ screenRecording: sr, accessibility: ax });
`
  try {
    const res = Bun.spawnSync(['osascript', '-l', 'JavaScript', '-e', script], { stdout: 'pipe', stderr: 'ignore' })
    if (res.exitCode === 0) {
      const parsed = JSON.parse(res.stdout.toString().trim()) as { screenRecording?: boolean, accessibility?: boolean }
      const value: MacOSDeskPermissions = {
        supported: true,
        screenRecording: Boolean(parsed.screenRecording),
        accessibility: Boolean(parsed.accessibility),
      }
      cachedPerms = { at: now, value }
      return value
    }
  }
  catch {}

  const fallback: MacOSDeskPermissions = { supported: true, screenRecording: false, accessibility: false }
  cachedPerms = { at: now, value: fallback }
  return fallback
}

/** Open the relevant macOS Privacy & Security System Settings pane. */
export function openPermissionSettings(kind: 'screen-recording' | 'accessibility'): boolean {
  if (process.platform !== 'darwin')
    return false
  const anchor = kind === 'screen-recording'
    ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
    : 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
  const res = Bun.spawnSync(['open', anchor], { stdout: 'ignore', stderr: 'ignore' })
  return res.exitCode === 0
}

// Track held mouse button so drag operations emit kCGEvent*MouseDragged instead
// of plain kCGEventMouseMoved, and coalesce rapid mouse-move events so we never
// spawn unbounded concurrent `osascript` subprocesses.
let heldMouseButton: 'left' | 'right' | 'middle' | null = null
let moveInFlight = false
let queuedMove: { x: number, y: number, screenSize: { width: number, height: number } } | null = null

export function resetInputState(): void {
  heldMouseButton = null
  queuedMove = null
}

async function postMoveJxa(x: number, y: number, screenSize: { width: number, height: number }): Promise<boolean> {
  const clamp01 = (v: number): number => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0))
  const px = Math.round(clamp01(x) * Math.max(1, screenSize.width))
  const py = Math.round(clamp01(y) * Math.max(1, screenSize.height))
  const drag = heldMouseButton === 'right'
    ? { ev: 'kCGEventRightMouseDragged', btn: 'kCGMouseButtonRight' }
    : heldMouseButton === 'middle'
      ? { ev: 'kCGEventOtherMouseDragged', btn: 'kCGMouseButtonCenter' }
      : heldMouseButton === 'left'
        ? { ev: 'kCGEventLeftMouseDragged', btn: 'kCGMouseButtonLeft' }
        : { ev: 'kCGEventMouseMoved', btn: 'kCGMouseButtonLeft' }

  const jxa = `
ObjC.import('CoreGraphics');
var pt = $.CGPointMake(${px}, ${py});
var ev = $.CGEventCreateMouseEvent($(), $.${drag.ev}, pt, $.${drag.btn});
$.CGEventPost($.kCGHIDEventTap, ev);
`
  try {
    const res = await runAsync(['osascript', '-l', 'JavaScript', '-e', jxa])
    return res.exitCode === 0
  }
  catch {
    return false
  }
}

/**
 * Inject a remote mouse or keyboard event on macOS via CoreGraphics JXA.
 *
 * Callers MUST gate this behind an explicit `permissions.control === true`
 * check on the active session.
 */
export async function injectInputEvent(
  event: DeskInputEvent,
  screenSize: { width: number, height: number },
): Promise<boolean> {
  if (process.platform !== 'darwin')
    return false

  if (event.kind === 'mouse-move') {
    if (moveInFlight) {
      queuedMove = { x: event.x, y: event.y, screenSize }
      return true
    }
    moveInFlight = true
    try {
      let ok = await postMoveJxa(event.x, event.y, screenSize)
      while (queuedMove) {
        const next = queuedMove
        queuedMove = null
        ok = await postMoveJxa(next.x, next.y, next.screenSize)
      }
      return ok
    }
    finally {
      moveInFlight = false
    }
  }

  const clamp01 = (v: number): number => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0))
  const px = Math.round(clamp01('x' in event ? event.x : 0) * Math.max(1, screenSize.width))
  const py = Math.round(clamp01('y' in event ? event.y : 0) * Math.max(1, screenSize.height))

  let jxa = ''
  if (event.kind === 'mouse-click' || event.kind === 'mouse-dblclick' || event.kind === 'mouse-down' || event.kind === 'mouse-up') {
    if (event.kind === 'mouse-down')
      heldMouseButton = event.button
    else if (event.kind === 'mouse-up' || event.kind === 'mouse-click' || event.kind === 'mouse-dblclick')
      heldMouseButton = null

    const btn = event.button === 'right'
      ? { down: 'kCGEventRightMouseDown', up: 'kCGEventRightMouseUp', code: 'kCGMouseButtonRight' }
      : event.button === 'middle'
        ? { down: 'kCGEventOtherMouseDown', up: 'kCGEventOtherMouseUp', code: 'kCGMouseButtonCenter' }
        : { down: 'kCGEventLeftMouseDown', up: 'kCGEventLeftMouseUp', code: 'kCGMouseButtonLeft' }
    const clicks = event.kind === 'mouse-dblclick' ? 2 : 1
    const emitDown = event.kind !== 'mouse-up'
    const emitUp = event.kind !== 'mouse-down'
    jxa = `
ObjC.import('CoreGraphics');
var pt = $.CGPointMake(${px}, ${py});
for (var c = 1; c <= ${clicks}; c++) {
  ${emitDown ? `var d = $.CGEventCreateMouseEvent($(), $.${btn.down}, pt, $.${btn.code}); $.CGEventSetIntegerValueField(d, $.kCGMouseEventClickState, c); $.CGEventPost($.kCGHIDEventTap, d);` : ''}
  ${emitUp ? `var u = $.CGEventCreateMouseEvent($(), $.${btn.up}, pt, $.${btn.code}); $.CGEventSetIntegerValueField(u, $.kCGMouseEventClickState, c); $.CGEventPost($.kCGHIDEventTap, u);` : ''}
}
`
  }
  else if (event.kind === 'scroll') {
    const dy = Math.max(-20, Math.min(20, Math.round(-event.dy / 20)))
    const dx = Math.max(-20, Math.min(20, Math.round(-event.dx / 20)))
    jxa = `
ObjC.import('CoreGraphics');
var ev = $.CGEventCreateScrollWheelEvent($(), $.kCGScrollEventUnitLine, 2, ${dy}, ${dx});
$.CGEventPost($.kCGHIDEventTap, ev);
`
  }
  else if (event.kind === 'text' && event.text) {
    const safe = JSON.stringify(event.text.slice(0, 512))
    jxa = `
var se = Application('System Events');
se.keystroke(${safe});
`
  }
  else if (event.kind === 'key' && event.key) {
    // System Events `keyCode`/`keystroke` emits a full press; ignore `up` so
    // viewers that emit both `down` and `up` never double-type characters.
    if (event.action === 'up')
      return true

    const mods: string[] = []
    if (event.modifiers?.meta) mods.push('command down')
    if (event.modifiers?.ctrl) mods.push('control down')
    if (event.modifiers?.alt) mods.push('option down')
    if (event.modifiers?.shift) mods.push('shift down')
    const usingClause = mods.length > 0 ? `{ using: [${mods.map(m => JSON.stringify(m)).join(', ')}] }` : ''
    const keyCode = SPECIAL_KEY_CODES[event.key]
    if (keyCode !== undefined) {
      jxa = `var se = Application('System Events'); se.keyCode(${keyCode}${usingClause ? `, ${usingClause}` : ''});`
    }
    else if (event.key.length === 1) {
      jxa = `var se = Application('System Events'); se.keystroke(${JSON.stringify(event.key)}${usingClause ? `, ${usingClause}` : ''});`
    }
    else {
      return false
    }
  }
  else {
    return false
  }

  try {
    const res = await runAsync(['osascript', '-l', 'JavaScript', '-e', jxa])
    return res.exitCode === 0
  }
  catch {
    return false
  }
}

export function readSystemClipboard(): string {
  if (process.platform !== 'darwin')
    return ''
  try {
    const res = Bun.spawnSync(['pbpaste'], { stdout: 'pipe', stderr: 'ignore' })
    return res.exitCode === 0 ? res.stdout.toString() : ''
  }
  catch {
    return ''
  }
}

export function writeSystemClipboard(text: string): boolean {
  if (process.platform !== 'darwin')
    return false
  try {
    const res = Bun.spawnSync(['pbcopy'], { stdin: new TextEncoder().encode(text), stdout: 'ignore', stderr: 'ignore' })
    return res.exitCode === 0
  }
  catch {
    return false
  }
}
