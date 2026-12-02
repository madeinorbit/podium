/**
 * SYNC DELIVERY BY LOG TAIL, ACROSS REAL SERVER PROCESSES [POD-7288].
 *
 * Every process that holds a workspace's sockets follows that workspace's log in the
 * database, so a write reaches every device whichever process made it. These cases run
 * independent Core processes on one Postgres database (`core-test-cluster.ts`), each with
 * production wiring: the wake-up is a real `NOTIFY`, the poll a real timer, the device a
 * real `/client` WebSocket.
 *
 * The in-process half (`gateway/feed-tail.test.ts`) holds the cases that need to count
 * statements or to stop a pass halfway, and the permission change.
 */

import { expect, test } from 'bun:test'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { asMutationId, mintDeviceId } from '@podium/model'
import {
  CAP_SYNC_HTTP_V1,
  CLIENT_WIRE_VERSION,
  type FeedCursorField,
  type FeedDeltaMessage,
  type ServerMessage,
} from '@podium/protocol'
import WebSocket from 'ws'
import { type CoreTestRoute, startCoreTestCluster } from './test-support/core-test-cluster'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

async function until(what: string, done: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms: ${what}`)
    await delay(20)
  }
}

/** A device: one `/client` socket, every frame it received, in order. */
async function openDevice(route: CoreTestRoute, cursor?: FeedCursorField) {
  const socket = new WebSocket(route.clientSocketUrl, { headers: route.clientHeaders })
  const frames: ServerMessage[] = []
  socket.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ServerMessage))
  await once(socket, 'open')
  socket.send(
    JSON.stringify({
      type: 'hello',
      clientId: '',
      viewport: { cols: 80, rows: 24, dpr: 1 },
      caps: [CAP_SYNC_HTTP_V1],
      wireVersion: CLIENT_WIRE_VERSION,
      ...(cursor === undefined ? {} : { feedCursor: cursor }),
    }),
  )
  await until('feedResume', () => frames.some((frame) => frame.type === 'feedResume'))
  const resume = frames.find((frame) => frame.type === 'feedResume') as Extract<
    ServerMessage,
    { type: 'feedResume' }
  >
  const deltas = () =>
    frames.filter((frame): frame is FeedDeltaMessage => frame.type === 'feedDelta')
  const rows = (entity: string) =>
    deltas().flatMap((frame) => frame.changes.filter((change) => change.entity === entity))
  return {
    resume,
    frames,
    deltas,
    rows,
    /** Where this device stands: the last frame's head, or the resume's. */
    cursor: (): FeedCursorField => ({
      feedId: resume.feedId,
      epoch: resume.epoch,
      seq: deltas().at(-1)?.seq ?? resume.seq,
    }),
    /** The frames chain from the resume, and every row's seq is new and larger. */
    expectInOrderOnce() {
      let from = resume.seq
      let last = resume.seq
      for (const frame of deltas()) {
        expect(frame.fromSeq).toBe(from)
        from = frame.seq
        for (const change of frame.changes) {
          expect(change.seq).toBeGreaterThan(last)
          last = change.seq
        }
      }
    },
    async close() {
      if (socket.readyState === WebSocket.CLOSED) return
      const closed = once(socket, 'close')
      socket.close()
      await closed
    },
  }
}

/** Create one agent profile through process `index`'s tRPC, as a browser would. */
async function createProfile(cluster: Cluster, index: number, id: string): Promise<void> {
  const name = names.get(id)
  if (name === undefined) throw new Error(`no name minted for ${id}`)
  const receipt = await cluster.client(index).sync.submit.mutate({
    mutationId: asMutationId(mintDeviceId('mut_')),
    command: 'records.agentProfile.create',
    version: 1,
    input: {
      id,
      fields: { name, candidates: [{ harness: 'claude-code', model: 'auto', effort: 'high' }] },
    },
  })
  expect(receipt).toMatchObject({ outcome: 'applied' })
}

/** Each profile's name, which must be unique and lower-case (`AGENT_PROFILE_NAME_PATTERN`). */
const names = new Map<string, string>()
let minted = 0
const profileIds = (count: number, tag: string) =>
  Array.from({ length: count }, () => {
    const id = mintDeviceId('agp_')
    names.set(id, `p-${tag}-${++minted}`)
    return id
  })

test('a write through process A reaches a socket on process B, in order, once; subscriptions follow the socket', async () => {
  // The default poll (3 s): delivery inside a second can only be the NOTIFY.
  const cluster = await startCoreTestCluster('pg', { postgresProcesses: 2 })
  try {
    expect(await cluster.feedTail(1)).toMatchObject({ following: false, wakeUpSubscriptions: 0 })
    const device = await openDevice(cluster.route(1))
    expect(await cluster.feedTail(1)).toMatchObject({ following: true, wakeUpSubscriptions: 1 })

    const ids = profileIds(5, 'a')
    for (const id of ids) {
      const startedAt = performance.now()
      await createProfile(cluster, 0, id)
      await until(`${id} on process 1`, () =>
        device.rows('agentProfile').some((row) => row.entityId === id),
      )
      expect(performance.now() - startedAt).toBeLessThan(2_000)
    }
    expect(device.rows('agentProfile').map((row) => row.entityId)).toEqual(ids)
    device.expectInOrderOnce()
    // Process A holds no socket: it never read the log for the devices of process B.
    expect(await cluster.feedTail(0)).toMatchObject({
      following: false,
      reads: 0,
      wakeUpSubscriptions: 0,
    })

    await device.close()
    await until('process 1 stops following', async () => {
      const tail = await cluster.feedTail(1)
      return !tail.following && tail.wakeUpSubscriptions === 0 && tail.position === null
    })
    const reads = (await cluster.feedTail(1)).reads
    await createProfile(cluster, 0, profileIds(1, 'after')[0] as string)
    await delay(500)
    expect((await cluster.feedTail(1)).reads).toBe(reads)
  } finally {
    await cluster.close()
  }
}, 150_000)

test('a write by a worker-only process, which holds no socket, reaches a device on another process', async () => {
  const cluster = await startCoreTestCluster('pg', { postgresProcesses: 2, roles: { 1: 'worker' } })
  try {
    const daemon = await cluster.enrollDaemon(0)
    const device = await openDevice(cluster.route(0))
    const sessionId = `sess-worker-${mintDeviceId('wk_')}`
    const startedAt = performance.now()
    await cluster.sessionRow(1, {
      op: 'seed',
      row: { sessionId, machineId: daemon.machineId, status: 'exited' },
    })
    await until('the worker write on process 0', () =>
      device.rows('session').some((row) => row.entityId === sessionId),
    )
    expect(performance.now() - startedAt).toBeLessThan(2_000)
    expect(device.rows('session').filter((row) => row.entityId === sessionId)).toHaveLength(1)
    device.expectInOrderOnce()
    expect(await cluster.feedTail(1)).toMatchObject({ following: false, reads: 0 })
    await device.close()
  } finally {
    await cluster.close()
  }
}, 150_000)

test('a lost wake-up is healed by the poll within its interval', async () => {
  const pollMs = 500
  const cluster = await startCoreTestCluster('pg', { postgresProcesses: 2, wakeUpPollMs: pollMs })
  try {
    const device = await openDevice(cluster.route(1))
    // Let the new subscription's first poll pass before the signals are dropped.
    await delay(pollMs * 2)
    await cluster.setWakeUpsDropped(1, true)
    const id = profileIds(1, 'lost')[0] as string
    const startedAt = performance.now()
    await createProfile(cluster, 0, id)
    await until('the poll heals the dropped signal', () =>
      device.rows('agentProfile').some((row) => row.entityId === id),
    )
    // The poll runs every `pollMs`; its read and the frame add a little.
    expect(performance.now() - startedAt).toBeLessThan(pollMs + 1_000)
    expect(await cluster.setWakeUpsDropped(1, false)).toBeGreaterThan(0)
    device.expectInOrderOnce()
    await device.close()
  } finally {
    await cluster.close()
  }
}, 150_000)

test('a reconnect to another process resumes by cursor, with no gap and no duplicate', async () => {
  const cluster = await startCoreTestCluster('pg', { postgresProcesses: 2 })
  try {
    const first = await openDevice(cluster.route(1))
    const before = profileIds(3, 'before')
    for (const id of before) await createProfile(cluster, 0, id)
    await until('the first socket has them', () => first.rows('agentProfile').length === 3)
    const cursor = first.cursor()
    await first.close()

    // Written while the device is away; process 0 holds no socket and reads nothing.
    const away = profileIds(3, 'away')
    for (const id of away) await createProfile(cluster, 0, id)
    expect((await cluster.feedTail(0)).reads).toBe(0)

    // The device comes back on the OTHER process, with its cursor.
    const second = await openDevice(cluster.route(0), cursor)
    expect(second.resume.seq).toBe(cursor.seq)
    const after = profileIds(2, 'after')
    for (const id of after) await createProfile(cluster, 1, id)
    await until('the second socket has the gap and what followed', () =>
      [...away, ...after].every((id) =>
        second.rows('agentProfile').some((row) => row.entityId === id),
      ),
    )
    // The tail it started read from its cursor: the socket alone closed the gap.
    expect(second.deltas()[0]?.fromSeq).toBe(cursor.seq)
    second.expectInOrderOnce()
    const all = [...first.rows('agentProfile'), ...second.rows('agentProfile')]
    expect(all.map((row) => row.entityId)).toEqual([...before, ...away, ...after])
    const seqs = all.map((row) => row.seq)
    expect(new Set(seqs).size).toBe(seqs.length)
    await second.close()
  } finally {
    await cluster.close()
  }
}, 150_000)

test('1,000 concurrent writes on two processes reach a socket on a third in sequence order, no gap, no duplicate', async () => {
  const cluster = await startCoreTestCluster('pg', { postgresProcesses: 3 })
  try {
    const device = await openDevice(cluster.route(1))
    const writers = [0, 2].map((index) => ({ index, ids: profileIds(500, `w${index}`) }))
    const inFlight = 16
    await Promise.all(
      writers.map(async ({ index, ids }) => {
        const queue = [...ids]
        await Promise.all(
          Array.from({ length: inFlight }, async () => {
            for (let id = queue.shift(); id !== undefined; id = queue.shift())
              await createProfile(cluster, index, id)
          }),
        )
      }),
    )
    const expected = new Set(writers.flatMap(({ ids }) => ids))
    await until(
      'all 1,000 writes on process 1',
      () => device.rows('agentProfile').filter((row) => expected.has(row.entityId)).length >= 1_000,
      60_000,
    )
    const rows = device.rows('agentProfile').filter((row) => expected.has(row.entityId))
    expect(rows).toHaveLength(1_000)
    expect(new Set(rows.map((row) => row.entityId)).size).toBe(1_000)
    // In sequence order, no seq twice, every frame starting where the last one ended.
    device.expectInOrderOnce()
    // Both writers interleaved in the log, so the order was decided by it, not by a writer.
    const fromZero = new Set(writers[0]?.ids)
    const writerOf = rows.map((row) => (fromZero.has(row.entityId) ? 0 : 2))
    expect(writerOf.some((writer, i) => i > 0 && writer !== writerOf[i - 1])).toBe(true)
    expect(await cluster.feedTail(0)).toMatchObject({ following: false, reads: 0 })
    await device.close()
  } finally {
    await cluster.close()
  }
}, 300_000)
