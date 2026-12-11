/**
 * THE TRANSCRIPT READ ACROSS SERVER PROCESSES (POD-8163).
 * Two api processes and one machine process on one database. The daemon is linked to the
 * machine process and played by the test on a raw socket: every `transcript.read` an api
 * process asks reaches it through the machine query relay, and its answer is the page.
 *
 * - Two api processes asking at once are both answered.
 * - Killed while a read waits, the machine process costs the asker no more than the query's
 *   timeout: the read ends with the server's fallback page, and once the machine process is
 *   back the next read is the machine's again.
 * - A person who may not read the session is refused before any query reaches the machine.
 *
 * SQLite runs the local adapter (Unix sockets in the shared state folder); Postgres runs the
 * network adapter (an internal listener for the `machine` process and a shared secret).
 */

import { expect, test } from 'bun:test'
import { type AddressInfo, createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { mintDeviceId } from '@podium/model'
import { CAP_MACHINE_QUERIES_V1, MACHINE_QUERY_KINDS } from '@podium/protocol'
import {
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import { type CoreTestDaemon, startCoreTestCluster } from './test-support/core-test-cluster'
import { fixtureInventory } from './test-support/daemon-inventory'
import { reportInventoryOverSocket } from './test-support/machine-reports'
import type { TestStoreEngine } from './test-support/pg-test-database'

const SECRET = 'core-test-internal-secret-0123456789abcdef'
/** Process 0 and 1 are api processes; process 2 holds the machine's link. */
const ROLES = { 0: 'api', 1: 'api', 2: 'machine' } as const
const M = 2
const TRANSCRIPT_TIMEOUT_MS = MACHINE_QUERY_KINDS.transcriptRead.timeoutMs

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

async function until(check: () => Promise<boolean> | boolean, what: string, ms = 15_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await delay(50)
  }
  throw new Error(`never: ${what}`)
}

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

async function pipeEnv(engine: TestStoreEngine): Promise<Record<number, Record<string, string>>> {
  if (engine === 'sqlite') return {}
  const port = await freePort()
  return {
    0: { PODIUM_INTERNAL_SECRET: SECRET },
    1: { PODIUM_INTERNAL_SECRET: SECRET },
    [M]: {
      PODIUM_INTERNAL_SECRET: SECRET,
      PODIUM_INTERNAL_LISTEN: `127.0.0.1:${port}`,
      PODIUM_INTERNAL_URL: `http://127.0.0.1:${port}`,
    },
  }
}

/** The page the test's daemon answers for `sessionId`. */
const machinePage = (sessionId: string) => ({
  items: [
    { id: `${sessionId}-1`, role: 'user', text: `asked in ${sessionId}` },
    { id: `${sessionId}-2`, role: 'assistant', text: 'answered by the machine' },
  ],
  head: `${sessionId}-1`,
  tail: `${sessionId}-2`,
  hasMore: false,
})

/**
 * The test's daemon: it answers `transcript.read` with `machinePage`, unless `holding`, when it
 * answers nothing. Every other kind is `unknown-kind`. It records what it was asked.
 */
async function linkTo(cluster: Cluster, daemon: CoreTestDaemon) {
  const socket = await cluster.connectDaemon(M, daemon, [
    CAP_MACHINE_QUERIES_V1,
    CAP_MACHINE_REPORTS_V1,
  ])
  const machine = { asked: [] as { kind: string; request: unknown }[], holding: false }
  socket.on('message', (raw, isBinary) => {
    if (isBinary) return
    let frame: ControlMessage
    try {
      frame = JSON.parse(raw.toString()) as ControlMessage
    } catch {
      return
    }
    if (frame.type !== 'machineQuery') return
    machine.asked.push({ kind: frame.kind, request: frame.request })
    if (frame.kind === 'transcript.read' && machine.holding) return
    const reply: DaemonMessage =
      frame.kind === 'transcript.read'
        ? {
            type: 'machineQueryAnswer',
            id: frame.id,
            ok: true,
            answer: machinePage((frame.request as { sessionId: string }).sessionId),
          }
        : { type: 'machineQueryAnswer', id: frame.id, ok: false, reason: 'unknown-kind' }
    socket.send(JSON.stringify(reply))
  })
  await reportInventoryOverSocket(socket, `database-${daemon.machineId}`, fixtureInventory())
  return { socket, machine }
}

const linkRow = async (cluster: Cluster, index: number, machineId: string) =>
  await cluster.machineQueries(index, { op: 'link', machineId })

const transcriptAsks = (asked: { kind: string; request: unknown }[], sessionId: string) =>
  asked.filter(
    (query) =>
      query.kind === 'transcript.read' &&
      (query.request as { sessionId?: string }).sessionId === sessionId,
  ).length

test.each([
  'sqlite',
  'pg',
] as const)('%s: transcript reads in two api processes go through the machine process', async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles: ROLES,
    env: await pipeEnv(engine),
  })
  try {
    const { code } = (await cluster.session(M, { op: 'pairingCode' })) as { code: string }
    const daemon = await cluster.pairDaemon(M, code)
    const machineId = daemon.machineId
    // Pairing opened a link of its own and closed it: wait until M wrote it off.
    await until(async () => {
      const settled = (await cluster.machineQueries(M, { op: 'linkSettled', machineId })) as {
        linked: boolean
        pending: number
      }
      return !settled.linked && settled.pending === 0
    }, 'the pairing link is gone')
    let { machine } = await linkTo(cluster, daemon)
    await until(async () => (await linkRow(cluster, 0, machineId)) !== null, 'the link row')

    const sessionId = `sess-transcript-${mintDeviceId('tq_').slice(3, 15)}`
    await cluster.sessionRow(M, { op: 'seed', row: { sessionId, machineId, status: 'live' } })
    const read = (index: number, id = sessionId) =>
      cluster.client(index).sessions.transcriptRead.query({
        sessionId: id,
        direction: 'before',
        limit: 50,
      })

    // (2) Both api processes ask at once: both are answered, each by its own query.
    const [fromA, fromB] = await Promise.all([read(0), read(1)])
    expect(fromA).toEqual(machinePage(sessionId) as never)
    expect(fromB).toEqual(machinePage(sessionId) as never)
    expect(transcriptAsks(machine.asked, sessionId)).toBe(2)

    // (6) Another member's session: the admin who asks is refused, and no query is sent.
    const other = await cluster.addMember(M, { role: 'member', name: 'other' })
    const privateId = `sess-transcript-${mintDeviceId('tp_').slice(3, 15)}`
    await cluster.sessionRow(M, {
      op: 'seed',
      row: { sessionId: privateId, machineId, status: 'live', ownerUserId: other.memberId },
    })
    for (const index of [0, 1]) {
      await expect(read(index, privateId)).rejects.toThrow('NOT_FOUND')
    }
    await delay(100)
    expect(transcriptAsks(machine.asked, privateId)).toBe(0)

    // (4) M is killed while a read waits on the machine: the asker has its answer within the
    // query's timeout, the server's fallback page and not the machine's.
    machine.holding = true
    const asked = transcriptAsks(machine.asked, sessionId)
    const started = Date.now()
    const waiting = read(0)
    await until(() => transcriptAsks(machine.asked, sessionId) > asked, 'the read reached M')
    await cluster.kill(M)
    const ended = await waiting
    expect(Date.now() - started).toBeLessThan(TRANSCRIPT_TIMEOUT_MS + 2_000)
    expect(ended.items).not.toEqual(machinePage(sessionId).items as never)

    // M is back and the daemon linked again: the next read is the machine's.
    await cluster.start(M)
    ;({ machine } = await linkTo(cluster, daemon))
    await until(async () => (await linkRow(cluster, 0, machineId)) !== null, 'the link row again')
    let next: Awaited<ReturnType<typeof read>> | undefined
    await until(async () => {
      next = await read(0)
      return next.items.length > 0
    }, 'a read after the restart is answered by the machine')
    expect(next).toEqual(machinePage(sessionId) as never)
  } finally {
    await cluster.close()
  }
}, 240_000)
