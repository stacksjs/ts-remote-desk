const MAGIC = [0x4E, 0x46, 0x52, 0x4D] as const // "NFRM" (Near Frame)
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export interface BinaryFrameHeader {
  sessionId?: string
  roomId?: string
  seq: number
  timestamp: number
  width: number
  height: number
  mime: string
}

/**
 * Fast sampled 64-bit-ish FNV-1a fingerprint (2x32-bit hex) over raw image bytes
 * so hosts can skip transmitting identical static screens with <0.1ms overhead.
 */
export function hashFrameBytes(bytes: Uint8Array): string {
  let h1 = 0x811C9DC5
  let h2 = 0x9E3779B9
  const len = bytes.byteLength
  const stride = Math.max(1, Math.floor(len / 2048))
  for (let i = 0; i < len; i += stride) {
    const b = bytes[i]!
    h1 ^= b
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= bytes[len - 1 - i]!
    h2 = Math.imul(h2, 0x01000193)
  }
  return `${len}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`
}

/**
 * Pack a raw JPEG/PNG frame into a zero-base64 binary WebSocket message:
 * `[4B "NFRM"][4B headerLen BE][UTF-8 JSON header][raw image bytes]`
 */
export function encodeBinaryFrame(header: BinaryFrameHeader, payload: Uint8Array): Uint8Array {
  const headerBytes = textEncoder.encode(JSON.stringify(header))
  const out = new Uint8Array(8 + headerBytes.byteLength + payload.byteLength)
  out[0] = MAGIC[0]
  out[1] = MAGIC[1]
  out[2] = MAGIC[2]
  out[3] = MAGIC[3]
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  view.setUint32(4, headerBytes.byteLength, false)
  out.set(headerBytes, 8)
  out.set(payload, 8 + headerBytes.byteLength)
  return out
}

/** Decode a binary `NFRM` WebSocket frame back into header + raw payload bytes. */
export function decodeBinaryFrame(raw: Uint8Array): { header: BinaryFrameHeader, payload: Uint8Array } | null {
  if (raw.byteLength < 10)
    return null
  if (raw[0] !== MAGIC[0] || raw[1] !== MAGIC[1] || raw[2] !== MAGIC[2] || raw[3] !== MAGIC[3])
    return null
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const headerLen = view.getUint32(4, false)
  if (headerLen === 0 || headerLen > 65_536 || 8 + headerLen > raw.byteLength)
    return null
  try {
    const headerJson = textDecoder.decode(raw.subarray(8, 8 + headerLen))
    const header = JSON.parse(headerJson) as BinaryFrameHeader
    if (!header || typeof header.seq !== 'number' || typeof header.mime !== 'string')
      return null
    const payload = raw.subarray(8 + headerLen)
    return { header, payload }
  }
  catch {
    return null
  }
}
