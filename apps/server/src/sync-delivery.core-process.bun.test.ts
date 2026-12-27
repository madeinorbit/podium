/**
 * SYNC DELIVERY BY LOG TAIL, ACROSS REAL SERVER PROCESSES [POD-7288].
 *
 * Every Sync process that holds a workspace's `/feed` sockets follows that workspace's log in
 * the database, so a write reaches every client app whichever process made it. No process that
 * writes holds saved-data sockets (POD-7769): the writers here serve `api` and `machine`, and
 * the device is a real `/feed` WebSocket on a process with the role `sync`. These cases run
 * independent Core processes on one Postgres database (`core-test-cluster.ts`), each with
 * production wiring: the wake-up is a real `NOTIFY`, the poll a real timer.
 *
 * The in-process half (`gateway/feed-tail.test.ts`) holds the cases that need to count
 * statements or to stop a pass halfway, and the permission change.
 *
 * The last cases follow a MEMBER'S ACCESS (disabled, removed, a new role) changed through one
 * process to that member's request socket (`/client`) on another
 * (`gateway/member-access-follower.ts`).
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
import {
  type CoreTestRoute,
  fetchCoreDiagnostics,
  startCoreTestCluster,
} from './test-support/core-test-cluster'
import { enrollCoreTestMachine } from './test-support/core-test-machine'
import { liveDial } from './test-support/live-dial'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

/** Wait until `done` answers something other than false or undefined, and return that. */
async function until<T>(
  what: string,
  done: () => T | false | undefined | Promise<T | false | undefined>,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await done()
    if (value !== false && value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms: ${what}`)
    await delay(20)
  }
}

/** A device: one `/feed` socket on a Sync process, every frame it received, in order. */
async function openDevice(
  route: CoreTestRoute,
  cursor?: FeedCursorField,
  headers: Readonly<Record<string, string>> = route.clientHeaders,
) {
  const socket = new WebSocket(liveDial(route.feedSocketUrl), { headers })
  const frames: ServerMessage[] = []
  socket.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ServerMessage))
  await once(socket, 'open')
  socket.send(JSON.stringify(helloOf(cursor)))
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
    isClosed: () => socket.readyState === WebSocket.CLOSED,
    async close() {
      if (socket.readyState === WebSocket.CLOSED) return
      const closed = once(socket, 'close')
      socket.close()
      await closed
    },
  }
}

const helloOf = (cursor?: FeedCursorField) => ({
  type: 'hello',
  clientId: '',
  viewport: { cols: 80, rows: 24, dpr: 1 },
  caps: [CAP_SYNC_HTTP_V1],
  wireVersion: CLIENT_WIRE_VERSION,
  ...(cursor === undefined ? {} : { feedCursor: cursor }),
})

/** A member's request socket (`/client`): welcomed, and closed when their access ends. */
async function openRequestSocket(route: CoreTestRoute, headers: Readonly<Record<string, string>>) {
  const socket = new WebSocket(liveDial(route.clientSocketUrl), { headers })
  const frames: ServerMessage[] = []
  socket.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as ServerMessage))
  await once(socket, 'open')
  socket.send(JSON.stringify(helloOf()))
  await until('welcome', () => frames.some((frame) => frame.type === 'welcome'))
  return {
    frames,
    isClosed: () => socket.readyState === WebSocket.CLOSED,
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
  // The default poll (5 s): delivery inside a second can only be the NOTIFY.
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 2,
    roles: { 0: 'api', 1: 'sync' },
  })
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

test('a write by a worker-only process, which holds no socket, reaches a device on a Sync process', async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 4,
    roles: { 0: 'api', 1: 'worker', 2: 'sync', 3: 'machine' },
  })
  try {
    const daemon = await enrollCoreTestMachine(cluster, 3)
    const device = await openDevice(cluster.route(2))
    const sessionId = `sess-worker-${mintDeviceId('wk_')}`
    const startedAt = performance.now()
    await cluster.sessionRow(1, {
      op: 'seed',
      row: { sessionId, machineId: daemon.machineId, status: 'exited' },
    })
    await until('the worker write on process 2', () =>
      device.rows('session').some((row) => row.entityId === sessionId),
    )
    expect(performance.now() - startedAt).toBeLessThan(2_000)
    expect(device.rows('session').filter((row) => row.entityId === sessionId)).toHaveLength(1)
    device.expectInOrderOnce()
    await device.close()
  } finally {
    await cluster.close()
  }
}, 150_000)

test('a lost wake-up is healed by the poll within its interval', async () => {
  const pollMs = 500
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 2,
    roles: { 0: 'api', 1: 'sync' },
    wakeUpPollMs: pollMs,
  })
  try {
    const device = await openDevice(cluster.route(1))
    // Let the new subscription's first poll pass before the signals are dropped.
    await delay(pollMs * 2)
    const health = async () => {
      const response = await fetchCoreDiagnostics(cluster.route(1))
      expect(response.status).toBe(200)
      return (await response.json()) as {
        runtime: {
          wakeUps: { pollHealedDeliveries: number; latencyMs: { count: number; maxMs: number } }
        }
      }
    }
    const before = (await health()).runtime.wakeUps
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
    const after = await until(
      'the operator runtime sample reflects the healed delivery',
      async () => {
        const sample = (await health()).runtime.wakeUps
        return sample.pollHealedDeliveries > before.pollHealedDeliveries ? sample : undefined
      },
    )
    expect(after.pollHealedDeliveries).toBeGreaterThan(before.pollHealedDeliveries)
    expect(after.latencyMs.count).toBeGreaterThan(before.latencyMs.count)
    expect(after.latencyMs.maxMs).toBeGreaterThan(0)
    device.expectInOrderOnce()
    await device.close()
  } finally {
    await cluster.close()
  }
}, 150_000)

test('a reconnect to another Sync process resumes by cursor, with no gap and no duplicate', async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    roles: { 0: 'api', 1: 'sync', 2: 'sync' },
  })
  try {
    const first = await openDevice(cluster.route(1))
    const before = profileIds(3, 'before')
    for (const id of before) await createProfile(cluster, 0, id)
    await until('the first socket has them', () => first.rows('agentProfile').length === 3)
    const cursor = first.cursor()
    await first.close()

    // Written while the device is away; Sync process 2 holds no socket and reads nothing.
    const away = profileIds(3, 'away')
    for (const id of away) await createProfile(cluster, 0, id)
    expect((await cluster.feedTail(2)).reads).toBe(0)

    // The device comes back on the OTHER Sync process, with its cursor.
    const second = await openDevice(cluster.route(2), cursor)
    expect(second.resume.seq).toBe(cursor.seq)
    const after = profileIds(2, 'after')
    for (const id of after) await createProfile(cluster, 0, id)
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
  const inFlight = 16
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    roles: { 0: 'api', 1: 'sync', 2: 'api' },
    // A process admits 8 requests of one workspace at once by default; this load is larger.
    env: {
      0: { PODIUM_WORKSPACE_HTTP_REQUESTS: String(inFlight) },
      2: { PODIUM_WORKSPACE_HTTP_REQUESTS: String(inFlight) },
    },
  })
  try {
    const device = await openDevice(cluster.route(1))
    const writers = [0, 2].map((index) => ({ index, ids: profileIds(500, `w${index}`) }))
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
    await device.close()
  } finally {
    await cluster.close()
  }
}, 300_000)

/** A member signed in on process `index`: their request socket there, and their id. */
async function memberDevice(cluster: Cluster, index: number, name: string) {
  const member = await cluster.addMember(0, { role: 'member', name })
  const route = cluster.route(index)
  const device = await openRequestSocket(route, { ...route.clientHeaders, cookie: member.cookie })
  // The follower's admission read has recorded the member's generation for the socket.
  await until(`${name}'s socket read on process ${index}`, async () => {
    const [conn] = await cluster.memberConnections(index, member.memberId)
    return conn?.authzGeneration !== null && conn?.authzGeneration !== undefined
  })
  return { ...member, device }
}

const roleOn = async (cluster: Cluster, index: number, memberId: string) =>
  (await cluster.memberConnections(index, memberId)).map((conn) => conn.role)

test("a member's access changed through process A reaches their socket on process B by the signal", async () => {
  // A poll of a minute: what happens within two seconds is the signal's doing. The heartbeat
  // (15 s) never rewrites a role, it only closes, so the role case cannot be its doing either.
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 2,
    roles: { 0: 'api', 1: 'machine' },
    wakeUpPollMs: 60_000,
  })
  try {
    const bob = await memberDevice(cluster, 1, 'bob')
    const carol = await memberDevice(cluster, 1, 'carol')
    const dave = await memberDevice(cluster, 1, 'dave')

    let startedAt = performance.now()
    await cluster.changeMember(0, { op: 'setRole', memberId: bob.memberId, role: 'admin' })
    await until('bob is an admin on process 1', async () =>
      (await roleOn(cluster, 1, bob.memberId)).every((role) => role === 'admin'),
    )
    expect(performance.now() - startedAt).toBeLessThan(2_000)
    expect(await roleOn(cluster, 1, bob.memberId)).toEqual(['admin'])
    expect(bob.device.isClosed()).toBe(false)

    startedAt = performance.now()
    await cluster.changeMember(0, { op: 'disable', memberId: carol.memberId })
    await until('carol is closed on process 1', () => carol.device.isClosed())
    expect(performance.now() - startedAt).toBeLessThan(2_000)
    expect(await cluster.memberConnections(1, carol.memberId)).toEqual([])

    startedAt = performance.now()
    await cluster.changeMember(0, { op: 'remove', memberId: dave.memberId })
    await until('dave is closed on process 1', () => dave.device.isClosed())
    expect(performance.now() - startedAt).toBeLessThan(2_000)

    // Nobody else was touched.
    expect(bob.device.isClosed()).toBe(false)
    await bob.device.close()
  } finally {
    await cluster.close()
  }
}, 150_000)

test("sign-out-everywhere through process A closes the member's socket on process B at the signal", async () => {
  // A poll of a minute, and a close well inside one heartbeat (15 s); the recheck count says
  // the signal's recheck did it.
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 2,
    roles: { 0: 'api', 1: 'machine' },
    wakeUpPollMs: 60_000,
  })
  try {
    const erin = await memberDevice(cluster, 1, 'erin')
    const frank = await memberDevice(cluster, 1, 'frank')
    const rechecksBefore = await cluster.memberRechecks(1)
    const route = cluster.route(0)

    const startedAt = performance.now()
    const response = await fetch(`${route.httpUrl}/auth/members/sign-out-everywhere`, {
      method: 'POST',
      headers: { ...route.clientHeaders, cookie: erin.cookie, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(response.status).toBe(200)
    await until('erin is closed on process 1', () => erin.device.isClosed())
    expect(performance.now() - startedAt).toBeLessThan(2_000)
    expect(await cluster.memberRechecks(1)).toBeGreaterThan(rechecksBefore)

    // Nobody else was touched.
    expect(frank.device.isClosed()).toBe(false)
    await frank.device.close()
  } finally {
    await cluster.close()
  }
}, 150_000)

test("with the signal dropped, a member's access change reaches process B within the poll interval", async () => {
  const pollMs = 500
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 2,
    roles: { 0: 'api', 1: 'machine' },
    wakeUpPollMs: pollMs,
  })
  try {
    const bob = await memberDevice(cluster, 1, 'bob')
    const carol = await memberDevice(cluster, 1, 'carol')
    await cluster.setWakeUpsDropped(1, true)

    let startedAt = performance.now()
    await cluster.changeMember(0, { op: 'setRole', memberId: bob.memberId, role: 'admin' })
    await until('the poll makes bob an admin on process 1', async () =>
      (await roleOn(cluster, 1, bob.memberId)).every((role) => role === 'admin'),
    )
    expect(performance.now() - startedAt).toBeLessThan(pollMs + 1_000)
    expect(bob.device.isClosed()).toBe(false)

    startedAt = performance.now()
    await cluster.changeMember(0, { op: 'disable', memberId: carol.memberId })
    await until('the poll closes carol on process 1', () => carol.device.isClosed())
    expect(performance.now() - startedAt).toBeLessThan(pollMs + 1_000)

    // Signals were sent and dropped: the poll, not a signal, did it.
    expect(await cluster.setWakeUpsDropped(1, false)).toBeGreaterThan(0)
    await bob.device.close()
  } finally {
    await cluster.close()
  }
}, 150_000)
