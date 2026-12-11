/**
 * AN ISSUE ARTIFACT SNAPSHOT OF A MACHINE FOLDER, FROM AN API PROCESS (POD-8079).
 *
 * The snapshot's folder walk was the last caller of the request broker. It now asks `file.list`
 * like the file browser and pulls each file with `file.asset`, both machine queries. Process 0
 * has only the api role and no daemon link; the daemon is linked to process 1, the machine role.
 * The walk in process 0 reaches the daemon over the pipe between server processes. An offline
 * machine is answered at once, naming the machine. The daemon is played by the test on a raw socket.
 */

import { expect, test } from 'bun:test'
import { type AddressInfo, createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { CAP_MACHINE_QUERIES_V1 } from '@podium/protocol'
import {
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { fixtureInventory } from './test-support/daemon-inventory'
import { reportInventoryOverSocket } from './test-support/machine-reports'
import type { TestStoreEngine } from './test-support/pg-test-database'

const SECRET = 'core-test-internal-secret-0123456789abcdef'

/** The machine's folder: two levels, one file each. */
const FOLDERS: Record<string, { name: string; isDir: boolean }[]> = {
  '/core-test/report': [
    { name: 'index.md', isDir: false },
    { name: 'img', isDir: true },
  ],
  '/core-test/report/img': [{ name: 'shot.png', isDir: false }],
}
const FILES: Record<string, Buffer> = {
  '/core-test/report/index.md': Buffer.from('# report\n'),
  '/core-test/report/img/shot.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
}

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

/** SQLite runs the local pipe adapter; Postgres the network one, with a listener per machine. */
async function pipeEnv(engine: TestStoreEngine, roles: Readonly<Record<number, string>>) {
  if (engine === 'sqlite') return {}
  const env: Record<number, Record<string, string>> = {}
  for (const [index, role] of Object.entries(roles)) {
    const own: Record<string, string> = { PODIUM_INTERNAL_SECRET: SECRET }
    if (role.split(',').includes('machine')) {
      const port = await freePort()
      own.PODIUM_INTERNAL_LISTEN = `127.0.0.1:${port}`
      own.PODIUM_INTERNAL_URL = `http://127.0.0.1:${port}`
    }
    env[Number(index)] = own
  }
  return env
}

/** The daemon: `file.list` answers {@link FOLDERS}, `file.asset` slices of {@link FILES}. */
function answering(socket: WebSocket) {
  const asked: { kind: string; path: string; repoRoot?: string }[] = []
  socket.on('message', (raw, isBinary) => {
    if (isBinary) return
    let frame: ControlMessage
    try {
      frame = JSON.parse(raw.toString()) as ControlMessage
    } catch {
      return
    }
    if (frame.type !== 'machineQuery') return
    const request = frame.request as {
      path: string
      repoRoot?: string
      offset: number
      length: number
    }
    let answer: DaemonMessage
    if (frame.kind === 'file.list') {
      asked.push({ kind: frame.kind, path: request.path, repoRoot: request.repoRoot })
      const entries = FOLDERS[request.path]
      answer = {
        type: 'machineQueryAnswer',
        id: frame.id,
        ok: true,
        answer: entries
          ? { ok: true, path: request.path, entries }
          : { ok: false, path: request.path, entries: [], error: 'not a directory' },
      }
    } else if (frame.kind === 'file.asset') {
      asked.push({ kind: frame.kind, path: request.path, repoRoot: request.repoRoot })
      const bytes = FILES[request.path] ?? Buffer.alloc(0)
      answer = {
        type: 'machineQueryAnswer',
        id: frame.id,
        ok: true,
        answer: {
          size: bytes.length,
          contentType: 'application/octet-stream',
          dataBase64: bytes
            .subarray(request.offset, request.offset + request.length)
            .toString('base64'),
        },
      }
    } else if (frame.kind === 'checkout.scan') {
      answer = {
        type: 'machineQueryAnswer',
        id: frame.id,
        ok: true,
        answer: { repositories: [], diagnostics: [] },
      }
    } else {
      answer = { type: 'machineQueryAnswer', id: frame.id, ok: false, reason: 'unknown-kind' }
    }
    socket.send(JSON.stringify(answer))
  })
  return { asked }
}

async function until(check: () => Promise<boolean> | boolean, what: string, ms = 15_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await delay(50)
  }
  throw new Error(`never: ${what}`)
}

test.each([
  'sqlite',
  'pg',
] as const)('%s: an api process snapshots a machine folder through the link holder', async (engine) => {
  const roles = { 0: 'api', 1: 'machine' }
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 2,
    sqliteProcesses: 2,
    roles,
    env: await pipeEnv(engine, roles),
  })
  try {
    // An api process answers `machines.pairingCode` with 503 (POD-8102): process 1 mints it.
    const { code } = (await cluster.session(1, { op: 'pairingCode' })) as { code: string }
    const daemon = await cluster.pairDaemon(1, code)
    const machineId = daemon.machineId
    await until(async () => {
      const settled = (await cluster.machineQueries(1, { op: 'linkSettled', machineId })) as {
        linked: boolean
        pending: number
      }
      return !settled.linked && settled.pending === 0
    }, 'the pairing link is gone')
    const socket = await cluster.connectDaemon(1, daemon, [
      CAP_MACHINE_QUERIES_V1,
      CAP_MACHINE_REPORTS_V1,
    ])
    const machine = answering(socket)
    await reportInventoryOverSocket(socket, `database-${machineId}`, fixtureInventory())
    await until(
      async () => (await cluster.machineQueries(0, { op: 'link', machineId })) !== null,
      'the link row is written',
    )
    await cluster.session(1, { op: 'addRepo', machineId, path: '/core-test' })

    const snapshot = async () =>
      (await cluster.machineQueries(0, {
        op: 'snapshotArtifact',
        machineId,
        root: '/core-test',
        sourcePath: 'report',
      })) as { files?: string[]; entry?: string; error?: string }

    // The walk lists both folders and pulls both files, each with the registered repository.
    const snap = await snapshot()
    expect(snap.error).toBeUndefined()
    expect(snap.files).toEqual(['img/shot.png', 'index.md'])
    expect(machine.asked.filter((ask) => ask.kind === 'file.list').map((ask) => ask.path)).toEqual([
      '/core-test/report',
      '/core-test/report/img',
    ])
    expect(
      machine.asked
        .filter((ask) => ask.kind === 'file.asset')
        .map((ask) => ask.path)
        .sort(),
    ).toEqual(Object.keys(FILES).sort())
    for (const ask of machine.asked) expect(ask.repoRoot).toBe('/core-test')

    // Offline: the old words at once, from rows; nothing reaches a machine.
    socket.terminate()
    await until(
      async () => (await cluster.machineQueries(0, { op: 'link', machineId })) === null,
      'the link row is deleted',
    )
    const asked = machine.asked.length
    const started = performance.now()
    const offline = await snapshot()
    // The listing's refusal reads as a file, whose pull then names the machine.
    expect(offline.error).toMatch(/machine '.+' is offline/)
    expect(performance.now() - started).toBeLessThan(2_000)
    expect(machine.asked.length).toBe(asked)
  } finally {
    await cluster.close()
  }
}, 240_000)
