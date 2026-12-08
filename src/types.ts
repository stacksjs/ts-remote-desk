export type DeskQuality = 'low' | 'balanced' | 'high' | 'lossless'

export type DeskAccessMode = 'prompt' | 'unattended' | 'off'

export type DeskSessionState =
  | 'idle'
  | 'connecting'
  | 'awaiting-approval'
  | 'connected'
  | 'view-only'
  | 'error'

export interface DeskPermissions {
  control: boolean
  clipboard: boolean
  fileTransfer: boolean
  audio: boolean
}

export const DEFAULT_DESK_PERMISSIONS: DeskPermissions = {
  control: true,
  clipboard: true,
  fileTransfer: true,
  audio: false,
}

export interface DeskDisplayInfo {
  /** 1-based display index accepted by `screencapture -D`. */
  index: number
  /** Native OS display identifier (CGDirectDisplayID on macOS). */
  id: number
  /** Logical point origin X in global display coordinates (0 for main display). */
  originX?: number
  /** Logical point origin Y in global display coordinates (0 for main display). */
  originY?: number
  /** Logical point width used by CoreGraphics input events. */
  width: number
  /** Logical point height used by CoreGraphics input events. */
  height: number
  isMain: boolean
}

export interface PrivacyShieldConfig {
  /** Exclude sensitive apps (password managers, messengers, notifications) when sharing. */
  enabled: boolean
  /** Application display names or bundle IDs excluded from screen sharing. */
  excludedApps: string[]
}

export const DEFAULT_PRIVACY_SHIELD_APPS: string[] = [
  '1Password',
  'Messages',
  'Mail',
  'Slack',
  'WhatsApp',
  'Signal',
  'Notification Center',
]

export interface DeskPeerCursor {
  peerId: string
  peerName: string
  color: string
  x: number
  y: number
  visible: boolean
  updatedAt: number
}

export interface DeskAnnotationStroke {
  id: string
  peerId: string
  peerName: string
  color: string
  tool: 'pen' | 'laser' | 'clear'
  /** Normalized 0..1 polyline coordinates. */
  points: Array<{ x: number, y: number }>
  ttlMs?: number
  createdAt: number
}

export interface DeskRoomParticipant {
  peerId: string
  name: string
  os: string
  color: string
  role: 'host' | 'driver' | 'viewer'
  audioMuted?: boolean
  joinedAt: number
}

export interface DeskRoomSnapshot {
  roomId: string
  hostPeerId: string
  driverPeerId: string
  participants: DeskRoomParticipant[]
  createdAt: number
}

export interface DeskIncomingRequest {
  requestId: string
  peerId: string
  peerName: string
  peerOs: string
  requestedPermissions: DeskPermissions
  createdAt: number
}

export interface DeskAddressEntry {
  id: string
  alias: string
  hostname?: string
  os?: string
  notes?: string
  tags?: string[]
  favorite?: boolean
  vpnIp?: string
  relayUrl?: string
  lastConnectedAt?: string
  online?: boolean
}

export interface DeskFrame {
  seq: number
  timestamp: number
  width: number
  height: number
  mime: string
  dataUrl: string
  bytes: number
}

export type DeskInputEvent =
  | { kind: 'mouse-move', x: number, y: number }
  | { kind: 'mouse-down' | 'mouse-up' | 'mouse-click' | 'mouse-dblclick', x: number, y: number, button: 'left' | 'right' | 'middle' }
  | { kind: 'scroll', x: number, y: number, dx: number, dy: number }
  | {
    kind: 'key'
    key: string
    code?: string
    action: 'down' | 'up' | 'press'
    modifiers?: { shift?: boolean, ctrl?: boolean, alt?: boolean, meta?: boolean }
  }
  | { kind: 'text', text: string }

export interface DeskFileTransferOffer {
  transferId: string
  filename: string
  size: number
  mime?: string
}

export type DeskWireMessage =
  | { type: 'register-host', deskId: string, name: string, os: string, accessMode: DeskAccessMode }
  | { type: 'host-registered', deskId: string }
  | {
    type: 'connect-request'
    requestId: string
    targetDeskId: string
    peerId: string
    peerName: string
    peerOs: string
    pin?: string
    requestedPermissions: DeskPermissions
  }
  | {
    type: 'incoming-request'
    requestId: string
    peerId: string
    peerName: string
    peerOs: string
    pin?: string
    requestedPermissions: DeskPermissions
  }
  | {
    type: 'connect-response'
    requestId: string
    accepted: boolean
    reason?: string
    grantedPermissions?: DeskPermissions
    hostName?: string
    hostOs?: string
  }
  | {
    type: 'frame'
    sessionId: string
    seq: number
    timestamp: number
    width: number
    height: number
    mime: string
    dataUrl: string
  }
  | { type: 'input', sessionId: string, event: DeskInputEvent }
  | { type: 'clipboard', sessionId: string, text: string }
  | { type: 'file-offer', sessionId: string, offer: DeskFileTransferOffer }
  | { type: 'file-data', sessionId: string, transferId: string, filename: string, base64: string }
  | { type: 'file-ack', sessionId: string, transferId: string, ok: boolean, savedPath?: string, error?: string }
  | { type: 'quality', sessionId: string, quality: DeskQuality }
  | { type: 'display', sessionId: string, display: number }
  | { type: 'displays-info', sessionId: string, displays: DeskDisplayInfo[], activeDisplay: number }
  | { type: 'presence-query', deskIds: string[] }
  | { type: 'presence-status', online: Record<string, { online: boolean, name?: string, os?: string }> }
  | { type: 'room-join', roomId: string, peerId: string, name: string, os: string, role?: 'host' | 'viewer' }
  | { type: 'room-leave', roomId: string }
  | { type: 'room-state', room: DeskRoomSnapshot }
  | { type: 'control-swap', sessionId?: string, roomId?: string, targetPeerId: string }
  | { type: 'rtc-offer', sessionId?: string, roomId?: string, fromPeerId: string, targetPeerId?: string, sdp: string }
  | { type: 'rtc-answer', sessionId?: string, roomId?: string, fromPeerId: string, targetPeerId?: string, sdp: string }
  | { type: 'rtc-ice', sessionId?: string, roomId?: string, fromPeerId: string, targetPeerId?: string, candidate: Record<string, unknown> }
  | { type: 'cursor-presence', sessionId?: string, roomId?: string, cursor: DeskPeerCursor }
  | { type: 'annotation', sessionId?: string, roomId?: string, stroke: DeskAnnotationStroke }
  | { type: 'disconnect', sessionId?: string, reason?: string }
  | { type: 'ping', ts: number }
  | { type: 'pong', ts: number }
  | { type: 'error', message: string }
