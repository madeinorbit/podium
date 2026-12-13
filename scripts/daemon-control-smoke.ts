// Compile-harness fixture for apps/daemon/test/control-compiled.bun.test.ts.
// It exercises the standalone Bun-compiled daemon websocket path: after the daemon
// receives peerHelloOk, a control frame sent immediately after must be processed.
import { mkdtempSync, rmSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { shellCommand } from '@podium/harness'
import { WebSocketServer, type WebSocket as WS } from 'ws'
import { startDaemon } from '../apps/daemon/src/daemon.js'
import {
  type DaemonMessage,
  encodeDaemonMessage as encode,
  parseDaemonMessage,
} from '../packages/protocol/src/daemon.js'
import {
  DAEMON_WIRE_VERSION,
  MACHINE_QUERY_KINDS,
  type PeerHelloReply,
} from '../packages/protocol/src/index.js'

const FIXTURE = fileURLToPath(
  new URL('../packages/pty/test/fixtures/fixture-tui.mjs', import.meta.url),
)

const SMOKE_QUERY_ID = '00000000-0000-4000-8000-00000000005e'
const work = mkdtempSync(join(tmpdir(), 'podium-control-smoke-'))
const root = join(work, 'repo')
const settingsDir = join(work, 'hooks')
const received: DaemonMessage[] = []
const malformedControlWarnings: unknown[][] = []
const originalWarn = console.warn
console.warn = (...args: unknown[]) => {
  if (String(args[0]).includes('dropped malformed inbound control frame')) {
    malformedControlWarnings.push(args)
  }
  originalWarn(...args)
}

let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
const wss = new WebSocketServer({ port: 0 })
try {
  const { mkdir } = await import('node:fs/promises')
  await mkdir(root, { recursive: true })
  await writeFile(join(root, 'file.txt'), 'ok\n')
  if (wss.address() === null) {
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()))
  }
  const port = (wss.address() as { port: number }).port
  const connected = new Promise<void>((resolve) => {
    wss.once('connection', (ws: WS) => {
      let authed = false
      ws.on('message', (raw) => {
        if (!authed) {
          authed = true
          const ok: PeerHelloReply = {
            type: 'peerHelloOk',
            v: DAEMON_WIRE_VERSION,
            caps: [],
            name: 'compiled-smoke',
          }
          ws.send(JSON.stringify(ok))
          ws.send(
            encode({
              type: 'machineQuery',
              id: SMOKE_QUERY_ID,
              kind: 'file.list',
              timeoutMs: 10_000,
              // A listing names its repository, as a current server's frame does (POD-7503).
              request: { root, path: root, repoRoot: root },
            }),
          )
          resolve()
          return
        }
        const parsed = parseDaemonMessage(raw.toString())
        received.push(parsed)
      })
    })
  })
  daemon = await startDaemon({
    serverUrl: `ws://localhost:${port}`,
    machineToken: 'test',
    hooks: { port: 0, settingsDir },
    agentRelay: { port: 0 },
    backend: 'none',
    discovery: { background: false, cachePath: ':memory:' },
    metrics: { background: false },
    launch: (_kind, opts) =>
      shellCommand({ cmd: process.execPath, args: [FIXTURE], cwd: opts.cwd }),
  })
  await connected
  const started = Date.now()
  const answered = (
    m: DaemonMessage,
  ): m is Extract<DaemonMessage, { type: 'machineQueryAnswer' }> =>
    m.type === 'machineQueryAnswer' && m.id === SMOKE_QUERY_ID
  while (!received.some(answered)) {
    if (Date.now() - started > 3000) throw new Error('the file.list answer timed out')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  if (malformedControlWarnings.length > 0) throw new Error('peerHelloOk was parsed as control')
  const frame = received.find(answered)
  const result = frame?.ok ? MACHINE_QUERY_KINDS.fileList.answer.parse(frame.answer) : undefined
  if (!result?.ok)
    throw new Error(`file.list not ok: ${result?.error ?? frame?.message ?? 'missing'}`)
  if (!result.entries.some((entry) => entry.name === 'file.txt')) {
    throw new Error('file.list missing file.txt')
  }
  console.log('SMOKE_OK')
} catch (err) {
  console.log(`SMOKE_FAILED ${err instanceof Error ? err.message : String(err)}`)
  process.exitCode = 1
} finally {
  await daemon?.close().catch(() => {})
  await new Promise<void>((resolve) => wss.close(() => resolve()))
  console.warn = originalWarn
  rmSync(work, { recursive: true, force: true })
}
