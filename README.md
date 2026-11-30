# ts-remote-desk

Zero-storage Remote Desk protocol, WebSocket relay, macOS display capture, CoreGraphics input injection, and persistent session manager for Bun and TypeScript.

## Install

```sh
bun add ts-remote-desk
```

## Quick Start

### Start a Zero-Storage Relay

```ts
import { DeskRelay } from 'ts-remote-desk'

const relay = new DeskRelay({ host: '0.0.0.0', port: 4443 })
relay.start()
console.log(`Listening on ws://0.0.0.0:${relay.port}`)
```

Or via CLI:

```sh
bunx ts-remote-desk relay --port 4443
```

### Host & Connect with `DeskManager`

```ts
import { DeskManager } from 'ts-remote-desk'

const desk = new DeskManager({ dataDir: '/path/to/data' })
console.log('My Desk ID:', desk.snapshot().formattedDeskId)

await desk.startHosting()
```

## Features

- 9-digit formatted Desk IDs (`482 910 374`) with deterministic derivation or random generation
- Salted `scrypt` unattended PIN authentication and interactive per-session host approval
- Zero-storage WebSocket relay (`DeskRelay`) for frames, input events, clipboard sync, and file transfers
- Native macOS display capture (`screencapture` + CoreGraphics JXA input injection) and TCC permission checks
- Persistent address book and recent session history

## License

MIT
