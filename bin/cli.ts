#!/usr/bin/env bun
/* eslint-disable no-console */
import process from 'node:process'
import { DeskRelay, formatDeskId, generateDeskId } from '../src'

const args = process.argv.slice(2)
const command = args[0] || 'help'

function readFlag(name: string, fallback: string): string {
  const idx = args.indexOf(name)
  if (idx !== -1 && args[idx + 1])
    return args[idx + 1]
  return fallback
}

if (command === 'relay') {
  const host = readFlag('--host', '0.0.0.0')
  const rawPort = readFlag('--port', '4443')
  const port = Number(rawPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`Invalid --port value "${rawPort}": expected an integer between 1 and 65535`)
    process.exit(1)
  }
  const relay = new DeskRelay({ host, port })
  relay.start()
  console.log(`ts-remote-desk relay listening on ws://${host}:${relay.port}`)
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(sig, () => {
      relay.stop()
      process.exit(0)
    })
  }
}
else if (command === 'id') {
  console.log(formatDeskId(generateDeskId()))
}
else {
  console.log([
    'ts-remote-desk — zero-storage Remote Desk protocol, relay, and macOS host/viewer engine',
    '',
    'Commands:',
    '  ts-remote-desk relay [--host 0.0.0.0] [--port 4443]   Start the WebSocket relay server',
    '  ts-remote-desk id                                     Generate a formatted 9-digit Desk ID',
  ].join('\n'))
}
