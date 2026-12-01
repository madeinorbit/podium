/**
 * The daemon database at daemon start-up (POD-7685): the PODIUM_DAEMON_DB switch, the open
 * before the other stores, the close at shutdown, and the fatal error when the open fails.
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DAEMON_WIRE_VERSION, type PeerHelloReply } from '@podium/protocol'
import { acquireStateRootLock } from '@podium/runtime/instance-guard'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { startDaemon } from '../daemon'
import {
  DAEMON_DATABASE_SWITCH,
  daemonDatabaseIdentity,
  daemonDatabasePath,
  openDaemonDatabase,
} from '.'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function withSwitch(value: string | undefined): void {
  const before = process.env[DAEMON_DATABASE_SWITCH]
  if (value === undefined) delete process.env[DAEMON_DATABASE_SWITCH]
  else process.env[DAEMON_DATABASE_SWITCH] = value
  cleanups.push(() => {
    if (before === undefined) delete process.env[DAEMON_DATABASE_SWITCH]
    else process.env[DAEMON_DATABASE_SWITCH] = before
  })
}

describe('startDaemon and the daemon database', () => {
  let serverUrl: string

  beforeEach(async () => {
    // A server that answers the handshake and nothing else.
    const wss = new WebSocketServer({ port: 0 })
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()))
    wss.on('connection', (ws) => {
      ws.once('message', () => {
        const ok: PeerHelloReply = {
          type: 'peerHelloOk',
          v: DAEMON_WIRE_VERSION,
          caps: [],
          name: 'test',
        }
        ws.send(JSON.stringify(ok))
      })
    })
    serverUrl = `ws://localhost:${(wss.address() as { port: number }).port}`
    cleanups.push(async () => {
      for (const client of wss.clients) client.terminate()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    })
  })

  const start = (runtimeDir: string) =>
    startDaemon({
      serverUrl,
      machineToken: 'test',
      hooks: { port: 0, settingsDir: runtimeDir },
      agentRelay: { port: 0 },
      backend: 'none',
      discovery: { background: false, cachePath: ':memory:' },
    })

  it('creates no daemon.db with the switch at 0', async () => {
    withSwitch('0')
    const runtimeDir = tempDir('daemon-db-start-')
    const daemon = await start(runtimeDir)
    await daemon.close()
    expect(existsSync(daemonDatabasePath(runtimeDir))).toBe(false)
    expect(readdirSync(runtimeDir).filter((name) => name.startsWith('daemon.db'))).toEqual([])
  })

  it('opens <runtimeDir>/daemon.db with the switch unset (on by default, POD-7690)', async () => {
    withSwitch(undefined)
    const runtimeDir = tempDir('daemon-db-start-')
    const daemon = await start(runtimeDir)
    expect(existsSync(daemonDatabasePath(runtimeDir))).toBe(true)
    await daemon.close()
    // A database being created has nothing to keep: no snapshot.
    expect(readdirSync(runtimeDir).filter((name) => name.includes('.backup-'))).toEqual([])
  })

  it('opens <runtimeDir>/daemon.db with the switch on, and closes it at shutdown', async () => {
    withSwitch('1')
    const runtimeDir = tempDir('daemon-db-start-')
    const daemon = await start(runtimeDir)
    const path = daemonDatabasePath(runtimeDir)
    expect(existsSync(path)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    // Open while the daemon runs: its write-ahead log exists.
    expect(existsSync(`${path}-wal`)).toBe(true)
    await daemon.close()
    // Closed: the log was checkpointed into the file and removed or emptied.
    expect(!existsSync(`${path}-wal`) || statSync(`${path}-wal`).size === 0).toBe(true)

    // The file the daemon made is a sound database with its identity.
    const guard = acquireStateRootLock({
      stateDir: tempDir('daemon-db-guard-'),
      instanceUuid: randomUUID(),
    })
    cleanups.push(() => guard.release())
    const db = openDaemonDatabase({ dir: runtimeDir, guard })
    cleanups.push(() => db.close())
    expect(daemonDatabaseIdentity(db).databaseId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('stops before any other store is created when the open fails', async () => {
    withSwitch('1')
    const runtimeDir = tempDir('daemon-db-start-')
    writeFileSync(daemonDatabasePath(runtimeDir), 'not a database. '.repeat(500))
    await expect(start(runtimeDir)).rejects.toThrow(
      /daemon database .*daemon\.db could not be opened/,
    )
    // Nothing but the file it could not open: no outbox, no journal, no socket.
    expect(readdirSync(runtimeDir)).toEqual(['daemon.db'])
    // And the guard was given back: a daemon can start on this state root again.
    withSwitch('0')
    const daemon = await start(tempDir('daemon-db-start-'))
    await daemon.close()
  })
})

describe('the daemon process with an unopenable database', () => {
  it('logs one error naming the file and the cause, and exits non-zero', () => {
    const home = tempDir('daemon-db-home-')
    const runtimeDir = tempDir('daemon-db-start-')
    const path = daemonDatabasePath(runtimeDir)
    writeFileSync(path, 'not a database. '.repeat(500))
    const run = spawnSync(
      process.execPath,
      [
        '--conditions=@podium/source',
        join(import.meta.dirname, 'fixtures', 'daemon-boot.ts'),
        runtimeDir,
      ],
      {
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          HOME: home,
          PODIUM_STATE_DIR: join(home, '.podium'),
          [DAEMON_DATABASE_SWITCH]: '1',
          // As under a systemd unit: one JSON record per line on stdout.
          PODIUM_LOGGING_MODE: 'systemd',
        },
      },
    )
    const output = `${run.stdout}\n${run.stderr}`
    expect(run.status, output).toBe(1)
    expect(output).not.toContain('daemon-up')
    const records = run.stdout
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    const errors = records.filter((record) => record.level === 'error')
    expect(errors, output).toHaveLength(1)
    const text = JSON.stringify(errors[0])
    expect(text).toContain(path)
    expect(text).toMatch(/could not be opened: file is not a database/)
  })
})
