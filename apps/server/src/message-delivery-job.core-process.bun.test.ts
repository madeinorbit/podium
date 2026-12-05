/**
 * The message delivery job across server processes (POD-7917). A waiting message has a
 * `messages.deliver` job row for its target; whichever serving process takes the row runs the
 * pass, the row's hold keeps a target to one process at a time, and a process that holds no
 * link of the workspace hands mail on too: the process holding the session's machine forwards
 * what it queued (POD-7852).
 */
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_COMMANDS_V1,
  type ControlMessage,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import type { MessageRow } from './store/types'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import type { CoreDeliveryRun } from './test-support/core-test-delivery'
import { fixtureInventory } from './test-support/daemon-inventory'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>
type Rows = { lock: { holderSessionId: string }; mails: MessageRow[] }
interface DeliveryState {
  messages: { id: string; deliveryStatus: string; deliveredTo: string | null }[]
  jobs: { key: string; dueAt: number | null; holder: string | null }[]
  queued: Record<string, (string | null)[]>
  now: number
}

async function until(check: () => Promise<boolean>, what: string, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() >= end) throw new Error(`timed out waiting for ${what}`)
    await delay(25)
  }
}

/**
 * A daemon's frames, and its answer to every durable send: accepted, as a running agent's daemon
 * answers once the row is in its queue. A session's queue forwards its next row after an answer.
 * It answers the connect scan too.
 */
function answering(socket: WebSocket) {
  const frames: ControlMessage[] = []
  const send = (frame: DaemonMessage) => socket.send(JSON.stringify(frame))
  socket.on('message', (raw, binary) => {
    if (binary) return
    const frame = JSON.parse(raw.toString()) as ControlMessage
    frames.push(frame)
    // The connect scan of an online machine waits for its answer and does not stop with the
    // process: unanswered, it holds the stop past the cluster's 5 s. No repository is found.
    if (frame.type === 'scanReposRequest') {
      send({
        type: 'scanReposResult',
        requestId: frame.requestId,
        repositories: [],
        diagnostics: [],
      } as DaemonMessage)
      return
    }
    if (frame.type !== 'runtimeDurableSendRequest') return
    send({
      type: 'runtimeSendResult',
      requestId: frame.requestId,
      sessionId: frame.sessionId,
      receipt: {
        outcome: 'accepted',
        turnEpoch: 1,
        deliveredAs: 'when-ready',
        provenBy: 'protocol-ack',
        at: new Date().toISOString(),
      },
    } as DaemonMessage)
  })
  return { frames, send }
}

/** A daemon of process `index` with `count` live sessions bound on it. */
async function liveSessions(cluster: Cluster, index: number, count: number) {
  const daemon = await cluster.enrollDaemon(index)
  const socket = await cluster.connectDaemon(index, daemon, [CAP_MACHINE_COMMANDS_V1])
  const { frames, send } = answering(socket)
  send({
    type: 'inventoryReport',
    machineId: daemon.machineId,
    inventory: fixtureInventory(),
  } as DaemonMessage)
  await until(
    async () =>
      (await cluster.client(index).machines.list.query()).some(
        (machine) =>
          machine.id === daemon.machineId &&
          machine.inventory?.agents.some(
            (agent) => agent.kind === 'claude-code' && agent.installed,
          ),
      ),
    'the daemon inventory to finish probing',
  )
  const sessionIds: string[] = []
  for (let i = 0; i < count; i++) {
    const { sessionId } = (await cluster.session(index, {
      op: 'create',
      machineId: daemon.machineId,
      agentKind: 'claude-code',
    })) as { sessionId: string }
    send({
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/proj',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    } as DaemonMessage)
    sessionIds.push(sessionId)
  }
  for (const sessionId of sessionIds)
    await until(
      async () =>
        ((await cluster.session(index, { op: 'messages', sessionId })) as { resident: string })
          .resident === 'live',
      `session ${sessionId} to bind`,
    )
  return { daemon, socket, frames, sessionIds }
}

/**
 * End both processes with a kill. These tests assert nothing of the stop, and a stop can find a
 * connect scan running: base code, not this job's, which waits up to 120 s for its machine
 * effect without watching the stop, past the cluster's 5 s for a clean exit.
 */
async function endProcesses(cluster: Cluster) {
  await cluster.kill(0)
  await cluster.kill(1)
}

/** The rows handed to a session at the transport seam, by row id. */
const handedOn = (frames: readonly ControlMessage[]) =>
  frames.flatMap((frame) =>
    frame.type === 'runtimeDurableSendRequest' ? [(frame as { rowId: string }).rowId] : [],
  )

const state = async (
  cluster: Cluster,
  index: number,
  ids: readonly string[],
  sessionIds: readonly string[],
) =>
  (await cluster.session(index, {
    op: 'delivery',
    input: { action: 'state', ids, sessionIds },
  })) as DeliveryState

const runs = async (cluster: Cluster, index: number) =>
  (await cluster.session(index, {
    op: 'delivery',
    input: { action: 'runs' },
  })) as CoreDeliveryRun[]

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: 50 waiting messages to 10 targets, both processes link-holding: each handed on once, one process a target`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      roles: { 0: 'api,machine', 1: 'api,machine' },
      jobPollMs: 50,
    })
    const sockets: { terminate(): void }[] = []
    try {
      const a = await liveSessions(cluster, 0, 5)
      const b = await liveSessions(cluster, 1, 5)
      sockets.push(a.socket, b.socket)
      const sessionIds = [...a.sessionIds, ...b.sessionIds]
      const messages = sessionIds.flatMap((sessionId) =>
        Array.from({ length: 5 }, (_, i) => ({
          id: `deliver-${sessionId}-${i}`,
          toKind: 'session' as const,
          toId: sessionId,
        })),
      )
      const ids = messages.map((message) => message.id)
      await cluster.session(0, { op: 'delivery', input: { action: 'seed', messages } })
      const seeded = await state(cluster, 1, ids, sessionIds)
      expect(seeded.messages.every((row) => row.deliveryStatus === 'stored')).toBe(true)
      expect(seeded.jobs.map((job) => job.key).sort()).toEqual(
        sessionIds.map((id) => `session:${id}`).sort(),
      )
      // Every change is heard by both processes through the local refresh.
      await cluster.session(1, {
        op: 'delivery',
        input: { action: 'touch', sessionIds },
      })
      await until(
        async () => {
          const seen = new Set([...handedOn(a.frames), ...handedOn(b.frames)])
          return ids.every((id) => seen.has(id))
        },
        'every message handed on',
        20_000,
      )
      // Each handed on once: one durable send of each row, from its own session's daemon link.
      const all = [...handedOn(a.frames), ...handedOn(b.frames)].filter((id) => ids.includes(id))
      expect(all.length).toBe(ids.length)
      expect(new Set(all).size).toBe(ids.length)
      for (const [connected, own] of [
        [a, a.sessionIds],
        [b, b.sessionIds],
      ] as const)
        for (const id of handedOn(connected.frames))
          expect(own.some((sessionId) => id.startsWith(`deliver-${sessionId}-`))).toBe(true)
      const after = await state(cluster, 0, ids, sessionIds)
      expect(after.messages.filter((row) => row.deliveryStatus === 'stored')).toEqual([])
      for (const sessionId of sessionIds)
        expect(after.queued[sessionId]?.length ?? 0).toBeLessThanOrEqual(5)
      // No target worked on by both processes at once.
      const spans = [...(await runs(cluster, 0)), ...(await runs(cluster, 1))]
      for (const x of spans)
        for (const y of spans)
          if (x.key === y.key && x.pid !== y.pid)
            expect(x.end <= y.start || y.end <= x.start).toBe(true)
      // The rows ended with their work; a key names one row at most at any time (the key).
      await until(
        async () =>
          (await state(cluster, 0, ids, sessionIds)).jobs.every(
            (job) => !sessionIds.some((id) => job.key === `session:${id}`),
          ),
        'the finished jobs to go',
      )
    } finally {
      for (const socket of sockets) socket.terminate()
      await endProcesses(cluster)
      await cluster.close()
    }
  }, 120_000)
}

test('Postgres: a delivery job run by a process with no link of the workspace hands the mail on (design 3)', async () => {
  // Process 1 holds the daemon link and the session; process 0 holds none. Both are serving
  // processes with the machine role. A long job poll keeps process 1's runner from taking the
  // row, which is due only 30 s after its insert, so process 0's own run is the one that acts.
  const cluster = await startCoreTestCluster('pg', {
    roles: { 0: 'api,machine', 1: 'api,machine' },
    jobPollMs: 60_000,
  })
  const holder = await liveSessions(cluster, 1, 1)
  try {
    const [sessionId] = holder.sessionIds as [string]
    const id = `believed-${randomUUID()}`
    await cluster.session(0, {
      op: 'delivery',
      input: { action: 'seed', messages: [{ id, toKind: 'session', toId: sessionId }] },
    })
    await cluster.mailMove(0, { op: 'deliver' })
    const ran = await runs(cluster, 0)
    expect(ran.some((run) => run.key === `session:${sessionId}`)).toBe(true)
    expect((await runs(cluster, 1)).some((run) => run.key === `session:${sessionId}`)).toBe(false)
    await until(
      async () => handedOn(holder.frames).includes(id),
      'the holder to forward the queued row to its daemon',
    )
    const [row] = (await state(cluster, 0, [id], [sessionId])).messages
    expect(row?.deliveryStatus).not.toBe('stored')
  } finally {
    holder.socket.terminate()
    await endProcesses(cluster)
    await cluster.close()
  }
}, 90_000)

test.skipIf(process.platform === 'win32')(
  'Postgres: a committed lock mail whose process dies before its hand-on is handed on, with no walk at start',
  async () => {
    const cluster = await startCoreTestCluster('pg', { jobPollMs: 200 })
    try {
      // The recipient lives on process 1; process 0 grants the lock and dies after the commit.
      const daemon = await cluster.enrollDaemon(1)
      const issue = await cluster.client(1).issues.create.mutate({
        repoPath: '/core-test',
        title: 'Lock mail recipient',
        startNow: false,
        machineId: daemon.machineId,
      } as never)
      await cluster.client(1).issues.update.mutate({
        id: issue.id,
        patch: { worktreePath: '/proj' },
      } as never)
      const recipient = { daemon, issueId: issue.id, name: `mail-${randomUUID()}` }
      const lockMail = (index: number, action: 'prepare' | 'grant' | 'rows', hold = false) =>
        cluster.session(index, {
          op: 'lockMail',
          action,
          issueId: recipient.issueId,
          name: recipient.name,
          holdAfterCommit: hold,
        })
      await lockMail(0, 'prepare')
      const socket = await cluster.connectDaemon(1, daemon, [CAP_MACHINE_COMMANDS_V1])
      const { frames, send } = answering(socket)
      send({
        type: 'inventoryReport',
        machineId: daemon.machineId,
        inventory: fixtureInventory(),
      } as DaemonMessage)
      await until(
        async () =>
          (await cluster.client(1).machines.list.query()).some(
            (machine) =>
              machine.id === daemon.machineId &&
              machine.inventory?.agents.some((agent) => agent.installed),
          ),
        'the daemon inventory',
      )
      const { sessionId } = (await cluster.session(1, {
        op: 'create',
        machineId: daemon.machineId,
        agentKind: 'claude-code',
        issueId: recipient.issueId,
      })) as { sessionId: string }
      send({
        type: 'bind',
        sessionId,
        cmd: 'claude',
        cwd: '/proj',
        agentKind: 'claude-code',
        geometry: { cols: 80, rows: 24 },
      } as DaemonMessage)
      await until(
        async () =>
          ((await cluster.session(1, { op: 'messages', sessionId })) as { resident: string })
            .resident === 'live',
        'the recipient to bind',
      )
      try {
        expect(await lockMail(0, 'grant', true)).toBe('committed')
        const committedAt = Date.now()
        await cluster.kill(0)
        await cluster.start(0)
        const rows = (await lockMail(1, 'rows')) as Rows
        const mail = rows.mails[0]
        expect(mail).toBeDefined()
        // Its target's job hands it on: the insert's, 30 s ahead, or sooner when a change of the
        // recipient's session or issue made it due (the grant changes the lock holder's records).
        await until(
          async () => handedOn(frames).includes(mail!.id),
          'the safety net to hand the mail on',
          45_000,
        )
        expect(Date.now() - committedAt).toBeLessThan(40_000)
      } finally {
        socket.terminate()
      }
    } finally {
      await cluster.close()
    }
  },
  120_000,
)
