/**
 * The message delivery job across server processes (POD-7917, POD-8471). A waiting message has
 * a `messages.deliver` job row for its target, on lane `worker`; whichever background worker
 * takes the row runs the pass on the workspace's api services, the row's hold keeps a target to
 * one process at a time, and no machine process is needed: the pass writes the queued row, its
 * `session.deliver` and, for a parked session, the `session.run` that wakes it, and the process
 * holding the session's machine hands them over (POD-7852, POD-8062), now or when it connects.
 */
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  type ControlMessage,
  type DaemonMessage,
  type MachineCommandMessage,
} from '@podium/protocol/daemon'
import type WebSocket from 'ws'
import type { MessageRow } from './store/types'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import {
  type CoreDeliveryRun,
  PARKED_MAIL_SESSION,
  type ParkedMailState,
} from './test-support/core-test-delivery'
import { enrollCoreTestMachine } from './test-support/core-test-machine'
import { fixtureInventory } from './test-support/daemon-inventory'
import {
  reportCommandResultOverSocket,
  reportInventoryOverSocket,
} from './test-support/machine-reports'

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
 * A daemon's frames, and its end of every `session.deliver` (POD-8062): it states it received
 * it and ends it `succeeded` with an accepted receipt, as a running agent's daemon does once the
 * row is in its queue. A session's next row gets its delivery after that end. It answers the
 * connect scan too.
 */
function answering(socket: WebSocket, databaseId: string) {
  const frames: ControlMessage[] = []
  const send = (frame: DaemonMessage) => socket.send(JSON.stringify(frame))
  let ending = Promise.resolve()
  socket.on('message', (raw, binary) => {
    if (binary) return
    const frame = JSON.parse(raw.toString()) as ControlMessage
    frames.push(frame)
    // The connect scan of an online machine asks for the repositories; none is found.
    if (frame.type === 'machineQuery' && frame.kind === 'checkout.scan') {
      send({
        type: 'machineQueryAnswer',
        id: frame.id,
        ok: true,
        answer: { repositories: [], diagnostics: [] },
      } as DaemonMessage)
      return
    }
    if (frame.type !== 'machineCommand' || frame.kind !== 'session.deliver') return
    send({ type: 'machineCommandsReceived', databaseId, epoch: frame.epoch, mark: frame.seq })
    ending = ending
      .then(() =>
        reportCommandResultOverSocket(databaseId, {
          epoch: frame.epoch,
          id: frame.id,
          state: 'succeeded',
          result: {
            receipt: {
              outcome: 'accepted',
              turnEpoch: 1,
              deliveredAs: 'when-ready',
              provenBy: 'protocol-ack',
              at: new Date().toISOString(),
            },
          },
        }),
      )
      .catch((error) => console.error(error))
  })
  return { frames, send, settled: () => ending }
}

/**
 * A session's first start, played as the daemon plays it (POD-8068): it receives the session's
 * `session.run`, states it, asks for the start material, binds, and ends the command. The mark is
 * the run's own: a mark that went back would start a new epoch.
 */
async function startSession(
  daemon: ReturnType<typeof answering>,
  databaseId: string,
  sessionId: string,
) {
  let command: MachineCommandMessage | undefined
  await until(async () => {
    command = daemon.frames.find(
      (frame): frame is MachineCommandMessage =>
        frame.type === 'machineCommand' &&
        frame.kind === 'session.run' &&
        (frame.body as { sessionId?: string }).sessionId === sessionId,
    )
    return command !== undefined
  }, `the first start of ${sessionId}`)
  const run = command
  if (!run) throw new Error(`no first start of ${sessionId}`)
  daemon.send({ type: 'machineCommandsReceived', databaseId, epoch: run.epoch, mark: run.seq })
  const requestId = `start-${sessionId}`
  daemon.send({
    type: 'sessionStartMaterialRequest',
    requestId,
    commandId: run.id,
    sessionId,
    cwd: '/proj',
  } as DaemonMessage)
  await until(
    async () =>
      daemon.frames.some(
        (frame) => frame.type === 'sessionStartMaterial' && frame.requestId === requestId,
      ),
    `the start material of ${sessionId}`,
  )
  daemon.send({
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd: '/proj',
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  } as DaemonMessage)
  await reportCommandResultOverSocket(databaseId, {
    epoch: run.epoch,
    id: run.id,
    state: 'succeeded',
    result: { cwd: '/proj' },
  })
}

/** A daemon of process `index` with `count` live sessions bound on it. */
async function liveSessions(cluster: Cluster, index: number, count: number) {
  const daemon = await enrollCoreTestMachine(cluster, index)
  const socket = await cluster.connectDaemon(index, daemon, [
    CAP_MACHINE_COMMANDS_V1,
    CAP_MACHINE_REPORTS_V1,
  ])
  const databaseId = `database-${daemon.machineId}`
  const daemonEnd = answering(socket, databaseId)
  const { frames, send } = daemonEnd
  await reportInventoryOverSocket(socket, databaseId, fixtureInventory())
  // The daemon states the commands it holds (none yet), so the server hands them over.
  send({ type: 'machineCommandsReceived', databaseId, epoch: 0, mark: 0 } as DaemonMessage)
  await until(
    async () =>
      (await cluster.client(0).machines.list.query()).some(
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
    await startSession(daemonEnd, databaseId, sessionId)
    sessionIds.push(sessionId)
  }
  for (const sessionId of sessionIds)
    await until(
      async () =>
        ((await cluster.session(index, { op: 'messages', sessionId })) as { resident: string })
          .resident === 'live',
      `session ${sessionId} to bind`,
    )
  return { daemon, socket, frames, sessionIds, settled: daemonEnd.settled }
}

/** The rows handed to a session's machine as `session.deliver` commands, by row id. */
const handedOn = (frames: readonly ControlMessage[]) =>
  frames.flatMap((frame) =>
    frame.type === 'machineCommand' && frame.kind === 'session.deliver'
      ? [(frame.body as { rowId: string }).rowId]
      : [],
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
  test(`${engine}: 50 waiting messages to 10 targets, both link-holding processes running workers: each handed on once, one process a target`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 3,
      sqliteProcesses: 3,
      roles: { 0: 'api', 1: 'machine,worker', 2: 'machine,worker' },
      backgroundWorker: { 1: 'inline', 2: 'inline' },
      jobPollMs: 50,
    })
    const holders: Awaited<ReturnType<typeof liveSessions>>[] = []
    try {
      const a = await liveSessions(cluster, 1, 5)
      const b = await liveSessions(cluster, 2, 5)
      holders.push(a, b)
      const sessionIds = [...a.sessionIds, ...b.sessionIds]
      const messages = sessionIds.flatMap((sessionId) =>
        Array.from({ length: 5 }, (_, i) => ({
          id: `deliver-${sessionId}-${i}`,
          toKind: 'session' as const,
          toId: sessionId,
        })),
      )
      const ids = messages.map((message) => message.id)
      await cluster.session(1, { op: 'delivery', input: { action: 'seed', messages } })
      const seeded = await state(cluster, 2, ids, sessionIds)
      expect(seeded.messages.every((row) => row.deliveryStatus === 'stored')).toBe(true)
      expect(seeded.jobs.map((job) => job.key).sort()).toEqual(
        sessionIds.map((id) => `session:${id}`).sort(),
      )
      // Every change is heard by both processes through the local refresh.
      await cluster.session(2, {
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
      const after = await state(cluster, 1, ids, sessionIds)
      expect(after.messages.filter((row) => row.deliveryStatus === 'stored')).toEqual([])
      for (const sessionId of sessionIds)
        expect(after.queued[sessionId]?.length ?? 0).toBeLessThanOrEqual(5)
      // No target worked on by both processes at once.
      const spans = [...(await runs(cluster, 1)), ...(await runs(cluster, 2))]
      for (const x of spans)
        for (const y of spans)
          if (x.key === y.key && x.pid !== y.pid)
            expect(x.end <= y.start || y.end <= x.start).toBe(true)
      // The rows ended with their work; a key names one row at most at any time (the key).
      await until(
        async () =>
          (await state(cluster, 1, ids, sessionIds)).jobs.every(
            (job) => !sessionIds.some((id) => job.key === `session:${id}`),
          ),
        'the finished jobs to go',
      )
    } finally {
      for (const holder of holders) {
        await holder.settled()
        holder.socket.terminate()
      }
      await cluster.close()
    }
  }, 120_000)
}

const parkedState = async (cluster: Cluster, index: number, ids: readonly string[]) =>
  (await cluster.session(index, {
    op: 'delivery',
    input: { action: 'parkedState', ids },
  })) as ParkedMailState

/** The machine and its row, enrolled through machine process `index`, which then stops. */
async function machineWithNoProcess(cluster: Cluster, index: number) {
  const daemon = await enrollCoreTestMachine(cluster, index)
  await cluster.stop(index)
  return daemon
}

/**
 * Every row handed on once: one queued row each and one wake. A session has one open
 * `session.deliver` at a time, for its oldest row (the wake writes it with the run), so no row
 * has a second try and at least one has its first.
 */
function expectHandedOnOnce(state: ParkedMailState, ids: readonly string[], machineId: string) {
  expect(state.messages.filter((row) => row.deliveryStatus === 'stored')).toEqual([])
  expect([...state.queued].sort()).toEqual([...ids].sort())
  expect(Object.keys(state.delivers).sort()).toEqual([...ids].sort())
  expect(Object.values(state.delivers).filter((tries) => tries > 1)).toEqual([])
  expect(Object.values(state.delivers)).toContain(1)
  expect(state.runs).toEqual([{ id: expect.any(String), machineId }])
  expect(state.job).toBeNull()
}

test('Postgres: delivers with no machine process', async () => {
  // An api process and a worker-only process; the machine process that enrolled the machine is
  // stopped before any mail is saved, so no process holds a machine or a session object.
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    roles: { 0: 'api', 1: 'worker', 2: 'machine' },
    jobPollMs: 50,
  })
  try {
    const daemon = await machineWithNoProcess(cluster, 2)
    const ids = [0, 1, 2].map((i) => `parked-${i}-${randomUUID()}`)
    await cluster.session(0, {
      op: 'delivery',
      input: { action: 'parked', machineId: daemon.machineId, ids },
    })
    await until(
      async () => (await parkedState(cluster, 0, ids)).job === null,
      'the worker to finish the issue target',
      15_000,
    )
    const state = await parkedState(cluster, 0, ids)
    // The pass ran in the worker, on its api services: the rows moved, the turns are queued, and
    // the parked session's `session.run` waits for its machine.
    expectHandedOnOnce(state, ids, daemon.machineId)
    expect(state.messages.every((row) => row.deliveredTo === PARKED_MAIL_SESSION)).toBe(true)
    expect((await runs(cluster, 1)).map((run) => run.key)).toContain('issue:parked-mail-issue')
    expect(await runs(cluster, 0)).toEqual([])
  } finally {
    await cluster.close()
  }
}, 120_000)

test('Postgres: with a machine process holding the workspace, the wake reaches the daemon once', async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    roles: { 0: 'api', 1: 'worker', 2: 'machine' },
    jobPollMs: 50,
  })
  const daemon = await enrollCoreTestMachine(cluster, 2)
  const socket = await cluster.connectDaemon(2, daemon, [
    CAP_MACHINE_COMMANDS_V1,
    CAP_MACHINE_REPORTS_V1,
  ])
  const databaseId = `database-${daemon.machineId}`
  const daemonEnd = answering(socket, databaseId)
  try {
    await reportInventoryOverSocket(socket, databaseId, fixtureInventory())
    daemonEnd.send({
      type: 'machineCommandsReceived',
      databaseId,
      epoch: 0,
      mark: 0,
    } as DaemonMessage)
    const ids = [0, 1].map((i) => `parked-live-${i}-${randomUUID()}`)
    await cluster.session(0, {
      op: 'delivery',
      input: { action: 'parked', machineId: daemon.machineId, ids },
    })
    const wakes = () =>
      daemonEnd.frames.filter(
        (frame): frame is MachineCommandMessage =>
          frame.type === 'machineCommand' &&
          frame.kind === 'session.run' &&
          (frame.body as { sessionId?: string }).sessionId === PARKED_MAIL_SESSION,
      )
    await until(async () => wakes().length > 0, 'the wake to reach the daemon', 15_000)
    await until(
      async () => (await parkedState(cluster, 0, ids)).job === null,
      'the worker to finish the issue target',
      15_000,
    )
    // Nothing more comes: a second trigger finds nothing waiting.
    await cluster.session(0, {
      op: 'delivery',
      input: { action: 'touch', sessionIds: [PARKED_MAIL_SESSION] },
    })
    await delay(1_000)
    const state = await parkedState(cluster, 0, ids)
    expectHandedOnOnce(state, ids, daemon.machineId)
    expect(new Set(wakes().map((frame) => frame.id)).size).toBe(1)
    expect(wakes()[0]?.id).toBe(state.runs[0]?.id)
    // The machine process ran no delivery pass: the worker did.
    expect(await runs(cluster, 2)).toEqual([])
    expect((await runs(cluster, 1)).length).toBeGreaterThan(0)
  } finally {
    await daemonEnd.settled()
    socket.terminate()
    await cluster.close()
  }
}, 120_000)

test.skipIf(process.platform === 'win32')(
  'Postgres: no duplicate hand-on after a worker kill',
  async () => {
    // Worker 1 stalls for good after two hand-ons of its walk and is killed there; worker 2,
    // started afterwards, claims the row once its hold ran out and finishes the target.
    const cluster = await startCoreTestCluster('pg', {
      postgresProcesses: 4,
      roles: { 0: 'api', 1: 'worker', 2: 'worker', 3: 'machine' },
      jobPollMs: 50,
      env: { 1: { PODIUM_CORE_TEST_DELIVERY_STALL_AFTER: '2' } },
    })
    try {
      await cluster.stop(2)
      const daemon = await machineWithNoProcess(cluster, 3)
      const ids = [0, 1, 2, 3].map((i) => `parked-kill-${i}-${randomUUID()}`)
      await cluster.session(0, {
        op: 'delivery',
        input: { action: 'parked', machineId: daemon.machineId, ids },
      })
      await until(
        async () => {
          const state = await parkedState(cluster, 0, ids)
          return state.messages.filter((row) => row.deliveryStatus !== 'stored').length >= 2
        },
        'worker 1 to hand on two rows',
        15_000,
      )
      const midWalk = await parkedState(cluster, 0, ids)
      // In the middle of its walk: some rows handed on, the rest still waiting, the row held.
      expect(midWalk.messages.filter((row) => row.deliveryStatus === 'stored')).toHaveLength(2)
      expect(midWalk.job?.holder).not.toBeNull()
      await cluster.kill(1)
      await cluster.start(2)
      await until(
        async () => (await parkedState(cluster, 0, ids)).job === null,
        'worker 2 to finish the target after the hold ran out',
        100_000,
      )
      const state = await parkedState(cluster, 0, ids)
      expectHandedOnOnce(state, ids, daemon.machineId)
      expect((await runs(cluster, 2)).map((run) => run.key)).toContain('issue:parked-mail-issue')
    } finally {
      await cluster.close()
    }
  },
  180_000,
)

test.skipIf(process.platform === 'win32')(
  'Postgres: a committed lock mail whose process dies before its hand-on is handed on, with no walk at start',
  async () => {
    const cluster = await startCoreTestCluster('pg', {
      postgresProcesses: 4,
      roles: { 0: 'api', 1: 'machine', 2: 'machine', 3: 'worker' },
      jobPollMs: 200,
    })
    try {
      // The recipient lives on process 2; process 1 grants the lock and dies after the commit.
      // The worker-only process 3 runs the delivery job.
      const daemon = await enrollCoreTestMachine(cluster, 2)
      const issue = await cluster.client(0).issues.create.mutate({
        repoPath: '/core-test',
        title: 'Lock mail recipient',
        startNow: false,
        machineId: daemon.machineId,
      } as never)
      await cluster.client(0).issues.update.mutate({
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
      await lockMail(1, 'prepare')
      const socket = await cluster.connectDaemon(2, daemon, [
        CAP_MACHINE_COMMANDS_V1,
        CAP_MACHINE_REPORTS_V1,
      ])
      const databaseId = `database-${daemon.machineId}`
      const daemonEnd = answering(socket, databaseId)
      const { frames, send } = daemonEnd
      await reportInventoryOverSocket(socket, databaseId, fixtureInventory())
      // The daemon states the commands it holds (none yet), so the server hands them over.
      send({ type: 'machineCommandsReceived', databaseId, epoch: 0, mark: 0 } as DaemonMessage)
      await until(
        async () =>
          (await cluster.client(0).machines.list.query()).some(
            (machine) =>
              machine.id === daemon.machineId &&
              machine.inventory?.agents.some((agent) => agent.installed),
          ),
        'the daemon inventory',
      )
      const { sessionId } = (await cluster.session(2, {
        op: 'create',
        machineId: daemon.machineId,
        agentKind: 'claude-code',
        issueId: recipient.issueId,
      })) as { sessionId: string }
      await startSession(daemonEnd, databaseId, sessionId)
      await until(
        async () =>
          ((await cluster.session(2, { op: 'messages', sessionId })) as { resident: string })
            .resident === 'live',
        'the recipient to bind',
      )
      try {
        expect(await lockMail(1, 'grant', true)).toBe('committed')
        const committedAt = Date.now()
        await cluster.kill(1)
        await cluster.start(1)
        const rows = (await lockMail(2, 'rows')) as Rows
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
        await daemonEnd.settled()
        socket.terminate()
      }
    } finally {
      await cluster.close()
    }
  },
  120_000,
)
