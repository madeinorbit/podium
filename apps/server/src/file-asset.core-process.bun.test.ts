/**
 * THE FILE ASSET ROUTE ACROSS SERVER PROCESSES (POD-8194, acceptance 1, 2 and 4).
 *
 * Process 0 has only the api role: no daemon link. The daemon is linked to process 1, the machine
 * role. A picture loaded from process 0's `/files/asset` arrives as `file.asset` queries passed to
 * process 1 over the pipe between server processes (POD-8030), with the session's machine and cwd
 * read from its row. The daemon is played by the test on a raw socket and answers slices of a
 * 9 MiB file. An offline machine is answered at once with the old words, and nothing is saved.
 */

import { expect, test } from 'bun:test'
import { type AddressInfo, createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { ASSET_SLICE_BYTES, CAP_MACHINE_QUERIES_V1 } from '@podium/protocol'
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
const MiB = 1024 * 1024
const PICTURE = Buffer.alloc(9 * MiB)
for (let i = 0; i < PICTURE.length; i++) PICTURE[i] = (i * 131 + (i >> 13)) & 0xff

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

type AssetAsk = { path: string; cwd?: string; offset: number; length: number; repoRoot?: string }

/** The daemon: `file.asset` answers slices of {@link PICTURE} for any path; it records each ask. */
function answering(socket: WebSocket) {
  const asked: AssetAsk[] = []
  socket.on('message', (raw, isBinary) => {
    if (isBinary) return
    let frame: ControlMessage
    try {
      frame = JSON.parse(raw.toString()) as ControlMessage
    } catch {
      return
    }
    if (frame.type !== 'machineQuery') return
    let answer: DaemonMessage
    if (frame.kind === 'file.asset') {
      const request = frame.request as AssetAsk
      asked.push(request)
      answer = {
        type: 'machineQueryAnswer',
        id: frame.id,
        ok: true,
        answer: {
          size: PICTURE.length,
          contentType: 'image/png',
          dataBase64: PICTURE.subarray(request.offset, request.offset + request.length).toString(
            'base64',
          ),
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
] as const)('%s: an api process serves a machine file through the link holder, from rows', async (engine) => {
  const roles = { 0: 'api', 1: 'machine' }
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 2,
    sqliteProcesses: 2,
    roles,
    env: await pipeEnv(engine, roles),
  })
  try {
    // Minting a pairing code and adding a repository are the live registry's (POD-8102: they
    // answer 503 on an api process until POD-8105); the asset reads below are process 0's.
    const { code } = await cluster.client(1).machines.pairingCode.mutate({ podiumManaged: false })
    const daemon = await cluster.pairDaemon(1, code)
    const machineId = daemon.machineId
    // The pairing link closes; then the real link opens on process 1, the machine role.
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
    await cluster.client(1).repos.add.mutate({ machineId, path: '/core-test' })
    await cluster.sessionRow(0, {
      op: 'seed',
      row: { sessionId: 'asset-session', machineId, status: 'hibernated' },
    })

    const api = cluster.route(0)
    const get = async (query: string, range?: string) =>
      await fetch(`${api.httpUrl}/files/asset?${query}`, {
        headers: { ...api.clientHeaders, ...(range ? { range } : {}) },
      })
    const session = 'sessionId=asset-session&path=pic.png'

    // (1, 2) A 9 MiB picture with no range: whole, in slices, the sandbox from the session row.
    const whole = await get(session)
    expect(whole.status).toBe(200)
    expect(whole.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await whole.arrayBuffer()).equals(PICTURE)).toBe(true)
    // 9 MiB over 3,141,632-byte slices: three full ones and a fourth of the rest.
    expect(machine.asked.map((ask) => ask.offset)).toEqual(
      Array.from(
        { length: Math.ceil(PICTURE.length / ASSET_SLICE_BYTES) },
        (_, n) => n * ASSET_SLICE_BYTES,
      ),
    )
    for (const ask of machine.asked) {
      expect(ask).toMatchObject({ cwd: '/core-test', path: '/core-test/pic.png' })
      expect(ask.length).toBeLessThanOrEqual(ASSET_SLICE_BYTES)
    }

    const open = await get(session, 'bytes=0-')
    expect(open.status).toBe(206)
    expect(open.headers.get('content-range')).toBe(
      `bytes 0-${PICTURE.length - 1}/${PICTURE.length}`,
    )
    expect(Buffer.from(await open.arrayBuffer()).equals(PICTURE)).toBe(true)

    const suffix = await get(session, 'bytes=-1000')
    expect(suffix.status).toBe(206)
    expect(suffix.headers.get('content-range')).toBe(
      `bytes ${PICTURE.length - 1000}-${PICTURE.length - 1}/${PICTURE.length}`,
    )
    expect(
      Buffer.from(await suffix.arrayBuffer()).equals(PICTURE.subarray(PICTURE.length - 1000)),
    ).toBe(true)

    const start = 2 * MiB + 17
    const end = start + 4 * MiB
    const middle = await get(session, `bytes=${start}-${end}`)
    expect(middle.status).toBe(206)
    expect(middle.headers.get('content-range')).toBe(`bytes ${start}-${end}/${PICTURE.length}`)
    expect(Buffer.from(await middle.arrayBuffer()).equals(PICTURE.subarray(start, end + 1))).toBe(
      true,
    )

    const beyond = await get(session, `bytes=${PICTURE.length}-`)
    expect(beyond.status).toBe(416)
    expect(beyond.headers.get('content-range')).toBe(`bytes */${PICTURE.length}`)

    // A checkout root on the machine, by its registered repository.
    const asked = machine.asked.length
    const rooted = await get(
      `root=${encodeURIComponent('/core-test')}&machineId=${machineId}&path=${encodeURIComponent('/core-test/pic.png')}`,
      'bytes=0-99',
    )
    expect(rooted.status).toBe(206)
    expect(Buffer.from(await rooted.arrayBuffer()).equals(PICTURE.subarray(0, 100))).toBe(true)
    expect(machine.asked.at(-1)).toMatchObject({ repoRoot: '/core-test', offset: 0, length: 100 })
    expect(machine.asked.length).toBe(asked + 1)

    // (4) Offline: the old status and words at once, nothing saved anywhere.
    socket.terminate()
    await until(
      async () => (await cluster.machineQueries(0, { op: 'link', machineId })) === null,
      'the link row is deleted',
    )
    const marker = `offline-probe-${engine}-${Date.now()}.png`
    const started = performance.now()
    const offline = await get(`sessionId=asset-session&path=${marker}`)
    expect(offline.status).toBe(404)
    expect(await offline.text()).toMatch(/^machine '.+' is offline$/)
    expect(performance.now() - started).toBeLessThan(1_000)
    expect(await cluster.machineQueries(0, { op: 'search', marker })).toEqual([])
  } finally {
    await cluster.close()
  }
}, 240_000)
