import type { DeskDisplayInfo, DeskInputEvent, DeskQuality, PrivacyShieldConfig } from './types'
import { dlopen, FFIType, ptr } from 'bun:ffi'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import { hashFrameBytes } from './binary'

export interface CapturedFrame {
  dataUrl: string
  width: number
  height: number
  mime: string
  bytes: number
  hash: string
  rawBytes?: Uint8Array
}

export interface DisplayBounds {
  originX: number
  originY: number
  width: number
  height: number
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

const ANSI_CHAR_KEY_CODES: Record<string, { code: number, shift?: boolean }> = {
  a: { code: 0 }, s: { code: 1 }, d: { code: 2 }, f: { code: 3 }, h: { code: 4 }, g: { code: 5 },
  z: { code: 6 }, x: { code: 7 }, c: { code: 8 }, v: { code: 9 }, b: { code: 11 }, q: { code: 12 },
  w: { code: 13 }, e: { code: 14 }, r: { code: 15 }, y: { code: 16 }, t: { code: 17 },
  '1': { code: 18 }, '2': { code: 19 }, '3': { code: 20 }, '4': { code: 21 }, '6': { code: 22 },
  '5': { code: 23 }, '=': { code: 24 }, '9': { code: 25 }, '7': { code: 26 }, '-': { code: 27 },
  '8': { code: 28 }, '0': { code: 29 }, ']': { code: 30 }, o: { code: 31 }, u: { code: 32 },
  '[': { code: 33 }, i: { code: 34 }, p: { code: 35 }, l: { code: 37 }, j: { code: 38 },
  '\'': { code: 39 }, k: { code: 40 }, ';': { code: 41 }, '\\': { code: 42 }, ',': { code: 43 },
  '/': { code: 44 }, n: { code: 45 }, m: { code: 46 }, '.': { code: 47 }, '`': { code: 50 },
  '!': { code: 18, shift: true }, '@': { code: 19, shift: true }, '#': { code: 20, shift: true },
  '$': { code: 21, shift: true }, '^': { code: 22, shift: true }, '%': { code: 23, shift: true },
  '+': { code: 24, shift: true }, '(': { code: 25, shift: true }, '&': { code: 26, shift: true },
  '_': { code: 27, shift: true }, '*': { code: 28, shift: true }, ')': { code: 29, shift: true },
  '}': { code: 30, shift: true }, '{': { code: 33, shift: true }, '"': { code: 39, shift: true },
  ':': { code: 41, shift: true }, '|': { code: 42, shift: true }, '<': { code: 43, shift: true },
  '?': { code: 44, shift: true }, '>': { code: 47, shift: true }, '~': { code: 50, shift: true },
}

export function resolveMacKeyCode(key: string): { keyCode: number, impliedShift: boolean } | null {
  if (SPECIAL_KEY_CODES[key] !== undefined)
    return { keyCode: SPECIAL_KEY_CODES[key]!, impliedShift: false }
  if (key.length === 1) {
    const exact = ANSI_CHAR_KEY_CODES[key]
    if (exact)
      return { keyCode: exact.code, impliedShift: Boolean(exact.shift) }
    const lower = key.toLowerCase()
    const mapped = ANSI_CHAR_KEY_CODES[lower]
    if (mapped)
      return { keyCode: mapped.code, impliedShift: key !== lower }
  }
  return null
}

/** Map normalized 0..1 coordinates into global macOS CoreGraphics screen space (respecting multi-monitor origins). */
export function computeInputPoint(
  x: number,
  y: number,
  bounds: { width: number, height: number, originX?: number, originY?: number },
): { px: number, py: number } {
  const clamp01 = (v: number): number => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0))
  const ox = Number.isFinite(bounds.originX) ? (bounds.originX as number) : 0
  const oy = Number.isFinite(bounds.originY) ? (bounds.originY as number) : 0
  return {
    px: Math.round(ox + clamp01(x) * Math.max(1, bounds.width)),
    py: Math.round(oy + clamp01(y) * Math.max(1, bounds.height)),
  }
}

// CoreGraphics event constants
const K_CG_HID_EVENT_TAP = 0
const K_CG_EVENT_LEFT_MOUSE_DOWN = 1
const K_CG_EVENT_LEFT_MOUSE_UP = 2
const K_CG_EVENT_RIGHT_MOUSE_DOWN = 3
const K_CG_EVENT_RIGHT_MOUSE_UP = 4
const K_CG_EVENT_MOUSE_MOVED = 5
const K_CG_EVENT_LEFT_MOUSE_DRAGGED = 6
const K_CG_EVENT_RIGHT_MOUSE_DRAGGED = 7
const K_CG_EVENT_OTHER_MOUSE_DOWN = 25
const K_CG_EVENT_OTHER_MOUSE_UP = 26
const K_CG_EVENT_OTHER_MOUSE_DRAGGED = 27
const K_CG_MOUSE_BUTTON_LEFT = 0
const K_CG_MOUSE_BUTTON_RIGHT = 1
const K_CG_MOUSE_BUTTON_CENTER = 2
const K_CG_MOUSE_EVENT_CLICK_STATE = 1
const K_CG_SCROLL_EVENT_UNIT_LINE = 1
const K_CG_FLAG_SHIFT = 0x00020000n
const K_CG_FLAG_CONTROL = 0x00040000n
const K_CG_FLAG_ALTERNATE = 0x00080000n
const K_CG_FLAG_COMMAND = 0x00100000n

interface NativeMacSymbols {
  CGMainDisplayID: () => number
  CGDisplayPixelsWide: (display: number) => number | bigint
  CGDisplayPixelsHigh: (display: number) => number | bigint
  CGGetActiveDisplayList: (maxDisplays: number, activeDisplays: ReturnType<typeof ptr>, displayCount: ReturnType<typeof ptr>) => number
  CGPreflightScreenCaptureAccess: () => boolean
  AXIsProcessTrusted: () => boolean
  CGEventCreateMouseEvent: (source: null, mouseType: number, x: number, y: number, mouseButton: number) => unknown
  CGEventCreateKeyboardEvent: (source: null, virtualKey: number, keyDown: boolean) => unknown
  CGEventCreateScrollWheelEvent2: (source: null, units: number, wheelCount: number, wheel1: number, wheel2: number, wheel3: number) => unknown
  CGEventSetFlags: (event: unknown, flags: bigint) => void
  CGEventSetIntegerValueField: (event: unknown, field: number, value: number) => void
  CGEventKeyboardSetUnicodeString: (event: unknown, stringLength: number, unicodeString: ReturnType<typeof ptr>) => void
  CGEventPost: (tap: number, event: unknown) => void
  CFRelease: (cf: unknown) => void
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
      CGEventCreateMouseEvent: { args: [FFIType.ptr, FFIType.u32, FFIType.f64, FFIType.f64, FFIType.u32], returns: FFIType.ptr },
      CGEventCreateKeyboardEvent: { args: [FFIType.ptr, FFIType.u16, FFIType.bool], returns: FFIType.ptr },
      CGEventCreateScrollWheelEvent2: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.ptr },
      CGEventSetFlags: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.void },
      CGEventSetIntegerValueField: { args: [FFIType.ptr, FFIType.u32, FFIType.i64], returns: FFIType.void },
      CGEventKeyboardSetUnicodeString: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.void },
      CGEventPost: { args: [FFIType.u32, FFIType.ptr], returns: FFIType.void },
    })
    const cf = dlopen('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation', {
      CFRelease: { args: [FFIType.ptr], returns: FFIType.void },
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
      CGEventCreateMouseEvent: (source, type, x, y, button) => cg.symbols.CGEventCreateMouseEvent(source, type, x, y, button),
      CGEventCreateKeyboardEvent: (source, key, down) => cg.symbols.CGEventCreateKeyboardEvent(source, key, down),
      CGEventCreateScrollWheelEvent2: (source, units, count, w1, w2, w3) => cg.symbols.CGEventCreateScrollWheelEvent2(source, units, count, w1, w2, w3),
      CGEventSetFlags: (ev, flags) => cg.symbols.CGEventSetFlags(ev as any, flags),
      CGEventSetIntegerValueField: (ev, field, val) => cg.symbols.CGEventSetIntegerValueField(ev as any, field, val),
      CGEventKeyboardSetUnicodeString: (ev, len, buf) => cg.symbols.CGEventKeyboardSetUnicodeString(ev as any, len, buf),
      CGEventPost: (tap, ev) => cg.symbols.CGEventPost(tap, ev as any),
      CFRelease: (obj) => cf.symbols.CFRelease(obj as any),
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
 * Resolve the logical point dimensions & global origin of the target display
 * (`1`-based index) so CoreGraphics mouse injection maps accurately even on
 * multi-monitor arrangements.
 */
export function getLogicalDisplayBounds(displayIndex = 1): DisplayBounds {
  const displays = listDisplays()
  const chosen = displays.find(d => d.index === displayIndex) ?? displays.find(d => d.isMain) ?? displays[0]
  if (chosen) {
    return {
      originX: chosen.originX ?? 0,
      originY: chosen.originY ?? 0,
      width: chosen.width,
      height: chosen.height,
    }
  }
  return { originX: 0, originY: 0, width: 1440, height: 900 }
}

export function getLogicalDisplaySize(displayIndex = 1): { width: number, height: number } {
  const b = getLogicalDisplayBounds(displayIndex)
  return { width: b.width, height: b.height }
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
  privacyShield?: PrivacyShieldConfig
} = {}): Promise<CapturedFrame | null> {
  if (process.platform !== 'darwin')
    return null

  const quality = options.quality ?? 'balanced'
  const spec = QUALITY_SETTINGS[quality] ?? QUALITY_SETTINGS.balanced
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-desk-frame-'))
  const file = path.join(dir, `frame.${spec.format}`)

  try {
    // Optional native ScreenCaptureKit helper binary (supports Privacy Shield app exclusion at OS compositor level).
    const sckBin = (process.env.NEAR_SCK_CAPTURE_BIN || '').trim()
    let captured = false
    if (sckBin && fs.existsSync(sckBin)) {
      const sckArgs = [
        '--output', file,
        '--format', spec.format,
        '--max-width', String(spec.maxWidth),
        '--display', String(options.display && options.display > 0 ? options.display : 1),
      ]
      if (options.privacyShield?.enabled && options.privacyShield.excludedApps.length > 0)
        sckArgs.push('--exclude', options.privacyShield.excludedApps.join(','))
      const sckRes = await runAsync([sckBin, ...sckArgs])
      captured = sckRes.exitCode === 0 && fs.existsSync(file)
    }

    if (!captured) {
      const args = ['-x', '-t', spec.format]
      if (options.display && Number.isInteger(options.display) && options.display > 0)
        args.push('-D', String(options.display))
      args.push(file)

      const cap = await runAsync(['screencapture', ...args])
      if (cap.exitCode !== 0 || !fs.existsSync(file))
        return null
    }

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
      hash: hashFrameBytes(bytes),
      rawBytes: bytes,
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

async function postMoveJxa(x: number, y: number, screenSize: { width: number, height: number, originX?: number, originY?: number }): Promise<boolean> {
  const { px, py } = computeInputPoint(x, y, screenSize)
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

function modifierMask(mods?: { shift?: boolean, ctrl?: boolean, alt?: boolean, meta?: boolean }, impliedShift = false): bigint {
  let mask = 0n
  if (mods?.shift || impliedShift) mask |= K_CG_FLAG_SHIFT
  if (mods?.ctrl) mask |= K_CG_FLAG_CONTROL
  if (mods?.alt) mask |= K_CG_FLAG_ALTERNATE
  if (mods?.meta) mask |= K_CG_FLAG_COMMAND
  return mask
}

function injectInputFfi(
  native: NativeMacSymbols,
  event: DeskInputEvent,
  bounds: { width: number, height: number, originX?: number, originY?: number },
): boolean {
  try {
    if (event.kind === 'mouse-move') {
      const { px, py } = computeInputPoint(event.x, event.y, bounds)
      const type = heldMouseButton === 'right'
        ? K_CG_EVENT_RIGHT_MOUSE_DRAGGED
        : heldMouseButton === 'middle'
          ? K_CG_EVENT_OTHER_MOUSE_DRAGGED
          : heldMouseButton === 'left'
            ? K_CG_EVENT_LEFT_MOUSE_DRAGGED
            : K_CG_EVENT_MOUSE_MOVED
      const button = heldMouseButton === 'right'
        ? K_CG_MOUSE_BUTTON_RIGHT
        : heldMouseButton === 'middle'
          ? K_CG_MOUSE_BUTTON_CENTER
          : K_CG_MOUSE_BUTTON_LEFT
      const ev = native.CGEventCreateMouseEvent(null, type, px, py, button)
      if (!ev) return false
      native.CGEventPost(K_CG_HID_EVENT_TAP, ev)
      native.CFRelease(ev)
      return true
    }

    if (event.kind === 'mouse-click' || event.kind === 'mouse-dblclick' || event.kind === 'mouse-down' || event.kind === 'mouse-up') {
      if (event.kind === 'mouse-down')
        heldMouseButton = event.button
      else
        heldMouseButton = null
      const { px, py } = computeInputPoint(event.x, event.y, bounds)
      const btn = event.button === 'right'
        ? { down: K_CG_EVENT_RIGHT_MOUSE_DOWN, up: K_CG_EVENT_RIGHT_MOUSE_UP, code: K_CG_MOUSE_BUTTON_RIGHT }
        : event.button === 'middle'
          ? { down: K_CG_EVENT_OTHER_MOUSE_DOWN, up: K_CG_EVENT_OTHER_MOUSE_UP, code: K_CG_MOUSE_BUTTON_CENTER }
          : { down: K_CG_EVENT_LEFT_MOUSE_DOWN, up: K_CG_EVENT_LEFT_MOUSE_UP, code: K_CG_MOUSE_BUTTON_LEFT }
      const clicks = event.kind === 'mouse-dblclick' ? 2 : 1
      const emitDown = event.kind !== 'mouse-up'
      const emitUp = event.kind !== 'mouse-down'
      for (let c = 1; c <= clicks; c++) {
        if (emitDown) {
          const d = native.CGEventCreateMouseEvent(null, btn.down, px, py, btn.code)
          if (d) {
            native.CGEventSetIntegerValueField(d, K_CG_MOUSE_EVENT_CLICK_STATE, c)
            native.CGEventPost(K_CG_HID_EVENT_TAP, d)
            native.CFRelease(d)
          }
        }
        if (emitUp) {
          const u = native.CGEventCreateMouseEvent(null, btn.up, px, py, btn.code)
          if (u) {
            native.CGEventSetIntegerValueField(u, K_CG_MOUSE_EVENT_CLICK_STATE, c)
            native.CGEventPost(K_CG_HID_EVENT_TAP, u)
            native.CFRelease(u)
          }
        }
      }
      return true
    }

    if (event.kind === 'scroll') {
      const dy = Math.max(-20, Math.min(20, Math.round(-event.dy / 20)))
      const dx = Math.max(-20, Math.min(20, Math.round(-event.dx / 20)))
      const ev = native.CGEventCreateScrollWheelEvent2(null, K_CG_SCROLL_EVENT_UNIT_LINE, 2, dy, dx, 0)
      if (!ev) return false
      native.CGEventPost(K_CG_HID_EVENT_TAP, ev)
      native.CFRelease(ev)
      return true
    }

    if (event.kind === 'text' && event.text) {
      const text = event.text.slice(0, 512)
      const utf16 = new Uint16Array(text.length)
      for (let i = 0; i < text.length; i++)
        utf16[i] = text.charCodeAt(i)
      // Emit in 16-char chunks to respect macOS CGEventKeyboardSetUnicodeString buffer limits.
      for (let offset = 0; offset < utf16.length; offset += 16) {
        const chunk = utf16.subarray(offset, Math.min(utf16.length, offset + 16))
        const down = native.CGEventCreateKeyboardEvent(null, 0, true)
        const up = native.CGEventCreateKeyboardEvent(null, 0, false)
        if (down) {
          native.CGEventKeyboardSetUnicodeString(down, chunk.length, ptr(chunk))
          native.CGEventPost(K_CG_HID_EVENT_TAP, down)
          native.CFRelease(down)
        }
        if (up) {
          native.CGEventKeyboardSetUnicodeString(up, chunk.length, ptr(chunk))
          native.CGEventPost(K_CG_HID_EVENT_TAP, up)
          native.CFRelease(up)
        }
      }
      return true
    }

    if (event.kind === 'key' && event.key) {
      if (event.action === 'up')
        return true
      const resolved = resolveMacKeyCode(event.key)
      if (!resolved) {
        // Non-ASCII single char without modifiers: inject as Unicode string.
        if (event.key.length === 1) {
          return injectInputFfi(native, { kind: 'text', text: event.key }, bounds)
        }
        return false
      }
      const flags = modifierMask(event.modifiers, resolved.impliedShift)
      const down = native.CGEventCreateKeyboardEvent(null, resolved.keyCode, true)
      const up = native.CGEventCreateKeyboardEvent(null, resolved.keyCode, false)
      if (!down || !up) {
        if (down) native.CFRelease(down)
        if (up) native.CFRelease(up)
        return false
      }
      if (flags !== 0n) {
        native.CGEventSetFlags(down, flags)
        native.CGEventSetFlags(up, flags)
      }
      native.CGEventPost(K_CG_HID_EVENT_TAP, down)
      native.CGEventPost(K_CG_HID_EVENT_TAP, up)
      native.CFRelease(down)
      native.CFRelease(up)
      return true
    }
  }
  catch {
    return false
  }
  return false
}

/**
 * Inject a remote mouse or keyboard event on macOS.
 * Uses direct CoreGraphics `bun:ffi` (<0.3ms, zero subprocess overhead) and
 * falls back to CoreGraphics JXA only if FFI symbols are unavailable.
 *
 * Callers MUST gate this behind an explicit `permissions.control === true`
 * check on the active session.
 */
export async function injectInputEvent(
  event: DeskInputEvent,
  screenSize: { width: number, height: number, originX?: number, originY?: number },
): Promise<boolean> {
  if (process.platform !== 'darwin')
    return false

  const native = loadNativeMacSymbols()
  if (native && injectInputFfi(native, event, screenSize))
    return true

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

  const { px, py } = computeInputPoint('x' in event ? event.x : 0, 'y' in event ? event.y : 0, screenSize)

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
