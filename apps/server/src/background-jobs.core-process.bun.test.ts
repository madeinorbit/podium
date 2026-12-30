/**
 * Background jobs across Core processes (POD-7291; POD-6954 design 4.7). Every process is a
 * real server over one database (Postgres, or one SQLite file whose other writers are second
 * writers, POD-7704). API and machine roles run separately. A worker-only Core runs lane
 * `worker` itself; an API Core that asks for a `child` supervises one background worker child.
 * The test kinds (`test-support/core-test-job-kinds.ts`) record every run as a marker row `<key>|<pid>|<attempt>` in the transaction that finishes the run.
 */
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import {
  asMutationId,
  asSessionId,
  asUserId,
  mintDeviceId,
  noticeRowId,
  type SessionId,
} from '@podium/model'
import {
  CAP_SYNC_HTTP_V1,
  CLIENT_WIRE_VERSION,
  type FeedDeltaMessage,
  type ServerMessage,
} from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_SESSION_AGENT_STATE_V1,
  type ControlMessage,
  type DaemonMessage,
  type MachineCommandMessage,
} from '@podium/protocol/daemon'
import WebSocket from 'ws'
import { noticePushReaction } from './modules/notices/reactions'
import { ATTENTION_PUSH } from './modules/notify/attention-push'
import type { CoreAttentionPush } from './test-support/core-test-attention-push'
import {
  type CoreTestRoute,
  fetchCoreDiagnostics,
  startCoreTestCluster,
} from './test-support/core-test-cluster'
import {
  TEST_JOB,
  TEST_JOB_HOLD_MS,
  TEST_REACTION,
  TEST_REACTION_SESSION_PREFIX,
} from './test-support/core-test-job-kinds'
import { enrollCoreTestMachine } from './test-support/core-test-machine'
import { fixtureInventory } from './test-support/daemon-inventory'
import { liveDial } from './test-support/live-dial'
import { daemonReportHistory, inventoryValueItems } from './test-support/machine-reports'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

async function until<T>(
  what: string,
  done: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await done()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms: ${what}`)
    await delay(20)
  }
}

const runsOf = async (cluster: Cluster, key: string, via = 0) =>
  (await cluster.jobRuns(via)).filter((run) => run.key === key)

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test.each([
  0, 1,
])('notice push: committed on process %s, survives ingress death and sends only on the Postgres worker', async (via) => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    roles: { 0: 'machine', 1: 'machine', 2: 'worker' },
    jobPollMs: 200,
    env: {
      0: { PODIUM_CORE_TEST_ATTENTION_PUSH: '1' },
      1: { PODIUM_CORE_TEST_ATTENTION_PUSH: '1' },
      2: { PODIUM_CORE_TEST_ATTENTION_PUSH: '1' },
    },
  })
  try {
    const owner = asUserId((await cluster.attentionPush(0, { action: 'configure' })) as string)
    await cluster.stop(2)
    const key = `notice-${randomUUID()}`
    const notice = (await cluster.attentionPush(via, { action: 'notice', key })) as { id: string }
    expect(await cluster.attentionPush(via, { action: 'notice', key })).toEqual(notice)
    const jobKey = noticeRowId(owner, notice.id)
    const jobKind = noticePushReaction.jobKind.kind
    expect(await cluster.jobRow(1 - via, jobKind, jobKey)).toMatchObject({
      lane: 'worker',
      revision: 1,
    })
    expect(await cluster.attentionPush(1 - via, { action: 'pushes' })).toEqual([])

    // The emitter is gone before a worker can take the row; a second edge observes delivery.
    await cluster.stop(via)
    await cluster.start(2)
    await until('the durable notice reached the worker', async () => {
      const sent = (await cluster.attentionPush(1 - via, {
        action: 'pushes',
      })) as CoreAttentionPush[]
      return sent.length === 1 && sent
    })
    await until(
      'the notice push job finished',
      async () => (await cluster.jobRow(1 - via, jobKind, jobKey)) == null,
    )
    const sent = (await cluster.attentionPush(1 - via, { action: 'pushes' })) as CoreAttentionPush[]
    expect(sent).toEqual([
      expect.objectContaining({
        pid: cluster.route(2).pid,
        topic: 'attention-test-topic',
        title: `notice ${key}`,
      }),
    ])
    expect(
      await cluster.attentionPush(1 - via, {
        action: 'notice',
        key: 'rolled-back',
        rollback: true,
      }),
    ).toBeNull()
    await cluster.start(via)
    expect(await cluster.attentionPush(via, { action: 'notice', key })).toEqual(notice)
    await delay(250)
    expect(await cluster.attentionPush(1 - via, { action: 'pushes' })).toHaveLength(1)
    expect(await cluster.jobRow(via, jobKind, jobKey)).toBeNull()
    for (const index of [0, 1]) {
      expect((await cluster.jobDiagnostics(index)).runners).toEqual([])
    }
  } finally {
    await cluster.close()
  }
}, 180_000)

/** A device: one `/feed` socket on a Sync process and the rows it received. */
async function openDevice(route: CoreTestRoute) {
  const socket = new WebSocket(liveDial(route.feedSocketUrl), { headers: route.clientHeaders })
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
    }),
  )
  await until('feedResume', () => frames.some((frame) => frame.type === 'feedResume'))
  return {
    socket,
    rows: (entity: string) =>
      frames
        .filter((frame): frame is FeedDeltaMessage => frame.type === 'feedDelta')
        .flatMap((frame) => frame.changes.filter((change) => change.entity === entity)),
    async close() {
      if (socket.readyState === WebSocket.CLOSED) return
      const closed = once(socket, 'close')
      socket.close()
      await closed
    },
  }
}

test.each([
  ['pg', 3],
  ['sqlite', 3],
] as const)(
  'two workers polling the same due jobs run each exactly once (%s)',
  async (engine, size) => {
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: size,
      sqliteProcesses: size,
      // Process 0 serves HTTP only; 1 and 2 are worker-only and race for every job.
      roles: { 0: 'api', 1: 'worker', 2: 'worker' },
      jobPollMs: 200,
    })
    try {
      const keys = Array.from({ length: 30 }, (_, i) => `race-${i}`)
      await Promise.all(keys.map((key) => cluster.scheduleTestJob(0, { key })))
      const runs = await until('every job ran', async () => {
        const all = (await cluster.jobRuns(0)).filter((run) => run.key.startsWith('race-'))
        return all.length >= keys.length ? all : undefined
      })
      // Settle, then count again: a second run would show up as a second marker.
      await delay(1_000)
      const settled = (await cluster.jobRuns(0)).filter((run) => run.key.startsWith('race-'))
      expect(settled).toHaveLength(keys.length)
      for (const key of keys) expect(settled.filter((run) => run.key === key)).toHaveLength(1)
      // Both workers took part, and the serving process ran none.
      const pids = new Set(runs.map((run) => run.pid))
      expect(pids.has(cluster.route(0).pid)).toBe(false)
      expect((await cluster.jobDiagnostics(0)).runners).toEqual([])
    } finally {
      await cluster.close()
    }
  },
  180_000,
)

test('a worker that dies holding a job: another runs it after the hold, with a higher attempt', async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    roles: { 0: 'api', 1: 'worker', 2: 'worker' },
    jobPollMs: 200,
  })
  try {
    // Only process 1 polls when the job is scheduled.
    await cluster.kill(2)
    await cluster.scheduleTestJob(0, { key: 'orphan', payload: { sleepMs: 60_000 } })
    const held = await until('process 1 holds the job', async () => {
      const row = await cluster.jobRow(0, TEST_JOB, 'orphan')
      return row?.holder ? row : undefined
    })
    expect(held.attempt).toBe(1)
    await cluster.kill(1)
    // The other worker comes up; it may take the row only once the hold ran out.
    await cluster.start(2)
    const row = await until('process 2 holds it', async () => {
      const current = await cluster.jobRow(0, TEST_JOB, 'orphan')
      return current?.holder && current.holder !== held.holder ? current : undefined
    })
    expect(row.attempt).toBe(2)
  } finally {
    await cluster.close()
  }
}, 180_000)

test('a job scheduled on A starts on B, the only worker, within the wake-up; lost, within the poll', async () => {
  const pollMs = 2_000
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 2,
    roles: { 0: 'api', 1: 'worker' },
    jobPollMs: pollMs,
  })
  try {
    // Past the first polls of a fresh runner.
    await delay(pollMs * 1.5)
    let at = Date.now()
    await cluster.scheduleTestJob(0, { key: 'woken' })
    await until('the woken job ran', async () => (await runsOf(cluster, 'woken')).length > 0)
    expect(Date.now() - at).toBeLessThan(1_000)

    await cluster.setWakeUpsDropped(1, true)
    at = Date.now()
    await cluster.scheduleTestJob(0, { key: 'polled' })
    await until('the polled job ran', async () => (await runsOf(cluster, 'polled')).length > 0)
    // A fifth of jitter either way, and a run.
    expect(Date.now() - at).toBeLessThan(pollMs * 1.2 + 1_000)
    expect(await cluster.setWakeUpsDropped(1, false)).toBeGreaterThan(0)
  } finally {
    await cluster.close()
  }
}, 180_000)

test.each([
  ['pg', 2],
  ['sqlite', 2],
] as const)(
  'a reaction to a write on the serving process runs in the worker-only process, within the wake-up; lost, within the poll (%s)',
  async (engine, size) => {
    const pollMs = 2_000
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: size + 1,
      sqliteProcesses: size + 1,
      roles: { 0: 'api', 1: 'worker', 2: 'machine' },
      jobPollMs: pollMs,
      reactions: true,
    })
    try {
      const daemon = await enrollCoreTestMachine(cluster, 2)
      const insert = async (sessionId: string) =>
        await cluster.sessionRow(0, {
          op: 'seed',
          row: { sessionId, machineId: daemon.machineId, status: 'exited' },
        })
      // Past the first polls of a fresh runner.
      await delay(pollMs * 1.5)
      const woken = `${TEST_REACTION_SESSION_PREFIX}woken-${engine}`
      let at = Date.now()
      await insert(woken)
      const [run] = await until('the woken reaction ran', async () => {
        const runs = await runsOf(cluster, `reaction:${woken}`)
        return runs.length > 0 ? runs : undefined
      })
      expect(Date.now() - at).toBeLessThan(1_000)
      // The serving process wrote; the worker-only process ran the reaction.
      expect(run?.pid).toBe(cluster.route(1).pid)

      await cluster.setWakeUpsDropped(1, true)
      const polled = `${TEST_REACTION_SESSION_PREFIX}polled-${engine}`
      at = Date.now()
      await insert(polled)
      await until(
        'the polled reaction ran',
        async () => (await runsOf(cluster, `reaction:${polled}`)).length > 0,
      )
      // A fifth of jitter either way, and a run.
      expect(Date.now() - at).toBeLessThan(pollMs * 1.2 + 1_000)
      expect(await cluster.setWakeUpsDropped(1, false)).toBeGreaterThan(0)
      // Each insert ran its reaction once.
      await delay(500)
      expect(await runsOf(cluster, `reaction:${woken}`)).toHaveLength(1)
      expect(await runsOf(cluster, `reaction:${polled}`)).toHaveLength(1)
      expect(
        (await cluster.jobDiagnostics(1)).runners[0]?.kinds[`reaction.${TEST_REACTION}`]?.runs,
      ).toBeGreaterThanOrEqual(2)
    } finally {
      await cluster.close()
    }
  },
  180_000,
)

test('a reaction whose writer is killed right after its commit still runs, in the worker started after', async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    roles: { 0: 'api', 1: 'worker', 2: 'machine' },
    jobPollMs: 200,
    reactions: true,
  })
  try {
    const daemon = await enrollCoreTestMachine(cluster, 2)
    // No worker runs while the write commits.
    await cluster.kill(1)
    const sessionId = `${TEST_REACTION_SESSION_PREFIX}orphan`
    await cluster.sessionRow(0, {
      op: 'seed',
      row: { sessionId, machineId: daemon.machineId, status: 'exited' },
    })
    // The writer dies at once: nothing it held in memory survives, only the committed row.
    await cluster.kill(0)
    await cluster.start(1)
    const [run] = await until('the reaction ran in the restarted worker', async () => {
      const runs = await runsOf(cluster, `reaction:${sessionId}`, 1)
      return runs.length > 0 ? runs : undefined
    })
    expect(run?.pid).toBe(cluster.route(1).pid)
  } finally {
    await cluster.close()
  }
}, 180_000)

test('a reaction to a write on the API process runs in its background worker child', async () => {
  const cluster = await startCoreTestCluster('sqlite', {
    sqliteProcesses: 2,
    roles: { 0: 'api,worker', 1: 'machine' },
    backgroundWorker: { 0: 'child' },
    jobPollMs: 200,
    reactions: true,
  })
  try {
    const child = await until('the background worker is running', async () => {
      const status = (await cluster.jobDiagnostics(0)).backgroundWorker
      return status?.state === 'running' && status.pid ? status : undefined
    })
    const daemon = await enrollCoreTestMachine(cluster, 1)
    const sessionId = `${TEST_REACTION_SESSION_PREFIX}self-hosted`
    await cluster.sessionRow(0, {
      op: 'seed',
      row: { sessionId, machineId: daemon.machineId, status: 'exited' },
    })
    const [run] = await until('the reaction ran in the child', async () => {
      const runs = await runsOf(cluster, `reaction:${sessionId}`)
      return runs.length > 0 ? runs : undefined
    })
    expect(run?.pid).toBe(child.pid)
  } finally {
    await cluster.close()
  }
}, 180_000)

// Exercise the real handlers with reasons that have already gone away. The only process
// able to finish their rows is the worker. Feature tests cover the effects when a reason is still present.
for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: jobs formerly tied to daemon links finish with only a background worker`, async () => {
    const child = engine === 'sqlite'
    const cluster = await startCoreTestCluster(engine, {
      ...(child
        ? {
            selfHosted: true,
            sqliteProcesses: 1,
            roles: { 0: 'api,worker' },
            backgroundWorker: { 0: 'child' as const },
          }
        : { roles: { 0: 'api', 1: 'worker' } }),
      jobPollMs: 100,
    })
    try {
      const pid = await until('worker started', async () => {
        if (!child) return cluster.route(1).pid
        const status = (await cluster.jobDiagnostics(0)).backgroundWorker
        return status?.state === 'running' ? status.pid : undefined
      })
      expect(pid).not.toBe(cluster.route(0).pid)
      const id = 'missing-reason'
      const jobs = [
        ...[
          'automation-fires',
          'issue-auto-archive',
          'session-auto-archive',
          'connect-scans',
          'steward-poll',
          'worktree-gc',
          'projector-lag',
        ].map((name) => ({
          kind: `housekeeping.${name}`,
          key: id,
          noPayload: true,
        })),
        { kind: 'issues.finish-landing', key: id, noPayload: true },
        { kind: 'members.access-follow-up', key: id, noPayload: true },
        { kind: 'messages.deliver', key: `session:${id}`, payload: { kind: 'session', id } },
        {
          kind: 'reaction.messages.recheck-after-move',
          key: '',
          payload: {
            recordKind: 'session',
            recordId: id,
            seq: 1,
            op: 'upsert',
            depth: 0,
          },
        },
      ]
      const cleanup = { kind: 'operations.cleanup', key: '', noPayload: true }
      if (child) jobs.push(cleanup)
      else {
        await expect(cluster.scheduleTestJob(0, cleanup)).rejects.toThrow(
          /only available on a self-hosted server/,
        )
        expect(await cluster.jobRow(0, cleanup.kind, cleanup.key)).toBeNull()
      }
      for (const job of jobs) {
        await cluster.scheduleTestJob(0, job)
        await until(`${job.kind} finished`, async () => {
          const row = await cluster.jobRow(0, job.kind, job.key)
          // The projector saves its sample and schedules the next one.
          if (job.kind === 'housekeeping.projector-lag')
            return row?.holder === null && row.dueAt !== null && row.dueAt > Date.now()
          return row === null
        })
      }
      await cluster.scheduleTestJob(0, { key: 'worker-pid' })
      const marker = await until(
        'worker PID marker',
        async () => (await runsOf(cluster, 'worker-pid'))[0],
      )
      expect(marker.pid).toBe(pid)
      expect((await cluster.jobDiagnostics(0)).runners).toEqual([])
      if (!child) {
        const { runners } = await cluster.jobDiagnostics(1)
        expect(runners.map((r) => r.lane)).toEqual(['worker'])
        for (const { kind } of jobs) {
          expect(runners[0]?.kinds[kind]?.runs ?? 0, kind).toBeGreaterThan(0)
          expect(runners[0]?.kinds[kind]?.failed, kind).toBe(0)
        }
      }
    } finally {
      await cluster.close()
    }
  }, 180_000)
}

test('a worker-only process runs a whole job; the serving process runs no job code', async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    // 0 serves HTTP only; 1 is worker-only; 2 holds daemon links.
    roles: { 0: 'api', 1: 'worker', 2: 'machine' },
    jobPollMs: 200,
  })
  try {
    await cluster.scheduleTestJob(0, { key: 'whole' })
    const [run] = await until('the job ran', async () => {
      const runs = await runsOf(cluster, 'whole')
      return runs.length > 0 ? runs : undefined
    })
    expect(run?.pid).toBe(cluster.route(1).pid)
    // The serving process has no runner at all.
    expect((await cluster.jobDiagnostics(0)).runners).toEqual([])
    const worker = await cluster.jobDiagnostics(1)
    expect(worker.runners.map((runner) => runner.lane)).toEqual(['worker'])
    expect(worker.runners[0]?.kinds[TEST_JOB]?.runs).toBe(1)
    expect((await cluster.jobDiagnostics(2)).runners).toEqual([])
  } finally {
    await cluster.close()
  }
}, 180_000)

test.each([
  ['pg'],
  ['sqlite'],
] as const)('a write by a job in the worker reaches a device on the Sync process (%s)', async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 4,
    sqliteProcesses: 4,
    roles: { 0: 'api', 1: 'worker', 2: 'sync', 3: 'machine' },
    jobPollMs: 200,
  })
  try {
    const daemon = await enrollCoreTestMachine(cluster, 3)
    const device = await openDevice(cluster.route(2))
    const sessionId = `sess-job-${mintDeviceId('jb_')}`
    const at = Date.now()
    await cluster.scheduleTestJob(0, {
      key: 'device',
      payload: { session: { sessionId, machineId: daemon.machineId } },
    })
    await until('the device has the job write', () =>
      device.rows('session').some((row) => row.entityId === sessionId),
    )
    expect(Date.now() - at).toBeLessThan(2_000)
    expect((await runsOf(cluster, 'device'))[0]?.pid).toBe(cluster.route(1).pid)
    // The test reaction is opt-in: this cluster did not ask for it, so the session write ran
    // no job of it (with it, the worker counts a run even for a session it ignores).
    await delay(500)
    expect(
      (await cluster.jobDiagnostics(1)).runners[0]?.kinds[`reaction.${TEST_REACTION}`],
    ).toBeUndefined()
    await device.close()
  } finally {
    await cluster.close()
  }
}, 180_000)

test('the sweep runs as jobs: a command past start_by expires with no machine and no device', async () => {
  const pollMs = 500
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    roles: { 0: 'api', 1: 'worker', 2: 'machine' },
    jobPollMs: pollMs,
  })
  try {
    // A machine of the workspace that never connects.
    const daemon = await enrollCoreTestMachine(cluster, 2)
    await cluster.stop(2)
    const startBy = Date.now() + 1_000
    await cluster.machineCommand(0, {
      op: 'create',
      command: {
        id: 'expires-alone',
        machineId: daemon.machineId,
        partition: 'session:none',
        body: { n: 1 },
        startBy,
      },
    })
    const command = await until('the command expired', async () => {
      const view = (await cluster.machineCommand(0, { op: 'get', commandId: 'expires-alone' })) as {
        state: string
        reason: string | null
      }
      return view.state === 'expired' ? view : undefined
    })
    expect(command.reason).toBe('start-by-passed')
    // Due at start_by; the worker woke for it then, or found it at its next poll.
    expect(Date.now() - startBy).toBeLessThan(pollMs * 1.2 + 1_500)
  } finally {
    await cluster.close()
  }
}, 180_000)

test('one API worker child runs the jobs, and the server answers while it computes', async () => {
  const cluster = await startCoreTestCluster('sqlite', {
    sqliteProcesses: 2,
    roles: { 0: 'api,worker', 1: 'machine' },
    backgroundWorker: { 0: 'child' },
    jobPollMs: 200,
  })
  try {
    const child = await until('the background worker is running', async () => {
      const status = (await cluster.jobDiagnostics(0)).backgroundWorker
      return status?.state === 'running' ? status : undefined
    })
    expect(child.name).toBe('background worker')
    // No runner of lane `worker` in the serving process.
    expect(
      (await cluster.jobDiagnostics(0)).runners.filter((runner) => runner.lane === 'worker'),
    ).toEqual([])
    const version = (await (await fetchCoreDiagnostics(cluster.route(0))).json()) as {
      components: { backgroundWorker?: { name: string; state: string } }
    }
    expect(version.components.backgroundWorker).toMatchObject({
      name: 'background worker',
      state: 'running',
    })

    // The sweep runs in the child.
    const daemon = await enrollCoreTestMachine(cluster, 1)
    await cluster.machineCommand(0, {
      op: 'create',
      command: {
        id: 'expires-in-child',
        machineId: daemon.machineId,
        partition: 'session:none',
        body: { n: 1 },
        startBy: Date.now() + 300,
      },
    })
    await until('the command expired', async () => {
      const view = (await cluster.machineCommand(0, {
        op: 'get',
        commandId: 'expires-in-child',
      })) as { state: string }
      return view.state === 'expired'
    })

    // A job computes for 2 s and writes; the server answers every request meanwhile.
    await cluster.scheduleTestJob(0, { key: 'compute', payload: { computeMs: 2_000 } })
    await until('the child holds the job', async () =>
      Boolean((await cluster.jobRow(0, TEST_JOB, 'compute'))?.holder),
    )
    const slowest = await (async () => {
      let max = 0
      const end = Date.now() + 1_500
      while (Date.now() < end) {
        const at = performance.now()
        const response = await fetch(`${cluster.route(0).httpUrl}/health`)
        expect(response.status).toBe(200)
        max = Math.max(max, performance.now() - at)
        await delay(50)
      }
      return max
    })()
    expect(slowest).toBeLessThan(100)
    const [run] = await until('the compute job ran', async () => {
      const runs = await runsOf(cluster, 'compute')
      return runs.length > 0 ? runs : undefined
    })
    expect(run?.pid).toBe(child.pid)
  } finally {
    await cluster.close()
  }
}, 180_000)

test('a killed or stalled worker child restarts and the job is retried; a killed server takes its child with it, writing nothing after', async () => {
  const stallMs = 1_500
  const cluster = await startCoreTestCluster('sqlite', {
    sqliteProcesses: 1,
    roles: { 0: 'api,worker' },
    backgroundWorker: { 0: 'child' },
    jobPollMs: 200,
    workerStallMs: stallMs,
  })
  try {
    const running = async () =>
      await until('the background worker is running', async () => {
        const status = (await cluster.jobDiagnostics(0)).backgroundWorker
        return status?.state === 'running' && status.pid ? status : undefined
      })
    const first = await running()
    // KILLED mid-job: the job is retried by the next child, after its hold.
    await cluster.scheduleTestJob(0, { key: 'killed', payload: { sleepMs: 30_000 } })
    await until('the child holds the job', async () =>
      Boolean((await cluster.jobRow(0, TEST_JOB, 'killed'))?.holder),
    )
    process.kill(first.pid as number, 'SIGKILL')
    const version = async () =>
      (
        (await (await fetchCoreDiagnostics(cluster.route(0))).json()) as {
          components: { backgroundWorker?: { state: string; restarts: number } }
        }
      ).components.backgroundWorker
    // Requests are served while the child is down.
    expect((await fetch(`${cluster.route(0).httpUrl}/health`)).status).toBe(200)
    const second = await until('a new child runs', async () => {
      const status = (await cluster.jobDiagnostics(0)).backgroundWorker
      return status?.state === 'running' && status.pid && status.pid !== first.pid
        ? status
        : undefined
    })
    expect(second.restarts).toBeGreaterThanOrEqual(1)
    expect(await version()).toMatchObject({ state: 'running' })
    await until(
      'the job is retried with attempt 2',
      async () => (await cluster.jobRow(0, TEST_JOB, 'killed'))?.attempt === 2,
      TEST_JOB_HOLD_MS + 10_000,
    )

    // STALLED: no heartbeat for stallMs, so the child is killed and started again.
    process.kill(second.pid as number, 'SIGSTOP')
    const third = await until(
      'the stalled child was replaced',
      async () => {
        const status = (await cluster.jobDiagnostics(0)).backgroundWorker
        return status?.state === 'running' && status.pid && status.pid !== second.pid
          ? status
          : undefined
      },
      stallMs + 15_000,
    )
    expect(alive(second.pid as number)).toBe(false)

    // THE SERVER KILLED: the child exits by itself, at once, writing nothing after.
    await cluster.scheduleTestJob(0, { key: 'orphaned', payload: { sleepMs: 2_000 } })
    const held = await until('the child holds it', async () => {
      const row = await cluster.jobRow(0, TEST_JOB, 'orphaned')
      return row?.holder ? row : undefined
    })
    await cluster.kill(0)
    const killedAt = Date.now()
    await until('the child exited', () => !alive(third.pid as number), 5_000)
    expect(Date.now() - killedAt).toBeLessThan(2_000)
    // Past the job's sleep: had the child lived on, it would have finished the job by now.
    await delay(3_000)
    await cluster.start(0)
    expect((await runsOf(cluster, 'orphaned')).filter((run) => run.pid === third.pid)).toEqual([])
    // Nor did it hand the job back: the row still names the dead child's hold.
    const row = await cluster.jobRow(0, TEST_JOB, 'orphaned')
    expect(row?.attempt).toBeGreaterThanOrEqual(held.attempt)
  } finally {
    await cluster.close()
  }
}, 240_000)

test('shutdown ends within its bound with a job running, and the job runs again after the restart; an explicit role list starts no child', async () => {
  const cluster = await startCoreTestCluster('sqlite', {
    sqliteProcesses: 2,
    // Both API processes name their roles; only process 1 is asked to supervise a child.
    roles: { 0: 'api,worker', 1: 'api,worker' },
    backgroundWorker: { 1: 'child' },
    jobPollMs: 200,
  })
  try {
    const named = await cluster.jobDiagnostics(0)
    expect(named.backgroundWorker).toBeUndefined()
    expect(named.runners.map((runner) => runner.lane)).not.toContain('worker')
    await until('the background worker is running', async () => {
      const status = (await cluster.jobDiagnostics(1)).backgroundWorker
      return status?.state === 'running'
    })
    await cluster.scheduleTestJob(1, { key: 'interrupted', payload: { sleepMs: 60_000 } })
    await until('the child holds the job', async () =>
      Boolean((await cluster.jobRow(0, TEST_JOB, 'interrupted'))?.holder),
    )
    // SIGTERM: the server stops its child, which hands the running job back, then itself.
    const at = Date.now()
    await cluster.stop(1)
    expect(Date.now() - at).toBeLessThan(10_000)
    expect(await cluster.jobRow(0, TEST_JOB, 'interrupted')).toMatchObject({
      holder: null,
      attempt: 1,
    })
    await cluster.start(1)
    await until('the job runs again in the new child', async () => {
      const row = await cluster.jobRow(0, TEST_JOB, 'interrupted')
      return row?.holder !== null && row?.attempt === 2
    })
  } finally {
    await cluster.close()
  }
}, 240_000)

/**
 * A live Codex session on a machine of process `via`; the machine goes offline; then Stop is
 * pressed. Returns the record once it ended, and when Stop was pressed.
 */
async function stopOnOfflineMachine(cluster: Cluster, via: number, workerOf: number) {
  const daemon = await enrollCoreTestMachine(cluster, via)
  const socket = await cluster.connectDaemon(via, daemon, [
    CAP_MACHINE_COMMANDS_V1,
    CAP_MACHINE_SESSIONS_HELD_V1,
    CAP_MACHINE_REPORTS_V1,
  ])
  const frames: ControlMessage[] = []
  socket.on('message', (raw, isBinary) => {
    if (!isBinary) frames.push(JSON.parse(raw.toString()) as ControlMessage)
  })
  const send = (message: DaemonMessage) => socket.send(JSON.stringify(message))
  const databaseId = 'core-test-daemon-db'
  const reports = daemonReportHistory(databaseId)
  await reports.attach({
    send,
    waitFor: (matches, timeoutMs) =>
      until('a daemon control frame', () => frames.find(matches), timeoutMs),
  })
  await reports.send(inventoryValueItems(fixtureInventory()))
  send({ type: 'machineCommandsReceived', databaseId, epoch: 0, mark: 0 })
  const held = await until('the sessions-held request', () =>
    frames.find(
      (frame): frame is Extract<ControlMessage, { type: 'machineSessionsHeldRequest' }> =>
        frame.type === 'machineSessionsHeldRequest',
    ),
  )
  send({
    type: 'machineSessionsHeld',
    requestId: held.requestId,
    sessions: [],
    otherDurableLabels: [],
  })
  // A live agent session on the machine.
  const { sessionId } = await until('the session is created', async () => {
    try {
      return (await cluster.session(via, {
        op: 'create',
        machineId: daemon.machineId,
        agentKind: 'codex',
      })) as { sessionId: SessionId }
    } catch {
      return undefined
    }
  })
  // First start is a session.run command: receive it, ask for material, bind, then report it.
  const command = await until('the session.run command', () =>
    frames.find(
      (frame): frame is MachineCommandMessage =>
        frame.type === 'machineCommand' &&
        frame.kind === 'session.run' &&
        (frame.body as { sessionId?: string }).sessionId === sessionId,
    ),
  )
  send({
    type: 'machineCommandsReceived',
    databaseId,
    epoch: command.epoch,
    mark: command.seq,
  })
  const requestId = `material-${randomUUID()}`
  send({
    type: 'sessionStartMaterialRequest',
    requestId,
    commandId: command.id,
    sessionId,
    cwd: '/proj',
  })
  const material = await until('the session start material', () =>
    frames.find(
      (frame): frame is Extract<ControlMessage, { type: 'sessionStartMaterial' }> =>
        frame.type === 'sessionStartMaterial' && frame.requestId === requestId,
    ),
  )
  expect(material).toMatchObject({ ok: true })
  send({
    type: 'bind',
    sessionId,
    cmd: 'codex',
    cwd: '/proj',
    agentKind: 'codex',
    geometry: { cols: 80, rows: 24 },
  } as DaemonMessage)
  const saved = await reports.send([
    {
      kind: 'machineCommandResult',
      body: {
        epoch: command.epoch,
        id: command.id,
        state: 'succeeded',
        result: { cwd: '/proj' },
      },
    },
  ])
  expect(saved.refused).toEqual([])
  await until(
    'the session is live',
    async () =>
      ((await cluster.session(via, { op: 'read', sessionId })) as { status?: string }).status ===
      'live',
  )

  // The machine goes offline; then Stop is pressed.
  socket.terminate()
  const effectId = mintDeviceId('eff_')
  const pressedAt = Date.now()
  const reply = await cluster.client(0).sync.submit.mutate({
    mutationId: asMutationId(`mut_stop_${randomUUID()}`),
    command: 'effects.create',
    version: 1,
    input: {
      id: effectId,
      kind: 'session.interrupt',
      target: { kind: 'session', id: sessionId },
      input: { turn: '2026-12-02T10:00:00.000Z' },
    },
  })
  expect(reply.outcome).toBe('applied')
  const readRecord = async () =>
    (await cluster.session(via, { op: 'effect', effectId })) as {
      status: string
      error: { code: string } | null
    } | null
  const record = await until(
    'the stop record ends',
    async () => {
      const row = await readRecord()
      return row && row.status !== 'pending' && row.status !== 'running' ? row : undefined
    },
    30_000,
  ).catch(async (error: unknown) => {
    // Say where it stopped: the record, its command, the sweep's job and the worker's runner.
    const state = {
      record: await readRecord(),
      command: await cluster.machineCommand(via, { op: 'get', commandId: `effect:${effectId}` }),
      expireJob: await cluster.jobRow(via, 'machine-commands.expire', ''),
      worker: await cluster.jobDiagnostics(workerOf),
    }
    throw new Error(`${String(error)}\n${JSON.stringify(state, null, 1)}`)
  })
  return { record, pressedAt, effectId }
}

test("an offline machine's Stop fails 'unreachable' when the worker's sweep expires it, not at the last bound", async () => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 3,
    // API 0 saves the stop, machine 1 runs the effect, worker 2 expires the command.
    roles: { 0: 'api', 1: 'machine', 2: 'worker' },
    jobPollMs: 500,
  })
  try {
    const { record, pressedAt, effectId } = await stopOnOfflineMachine(cluster, 1, 2)
    expect(record).toMatchObject({ status: 'failed', error: { code: 'unreachable' } })
    // Start-by (5 s), the poll and a run: far inside the last bound (30 s deadline + 5 s).
    expect(Date.now() - pressedAt).toBeLessThan(15_000)
    // The worker's sweep expired it; the serving process runs no job of lane `worker`.
    const worker = (await cluster.jobDiagnostics(2)).runners.find((r) => r.lane === 'worker')
    expect(worker?.kinds['machine-commands.expire']?.runs ?? 0).toBeGreaterThanOrEqual(1)
    expect((await cluster.jobDiagnostics(0)).runners.map((r) => r.lane)).not.toContain('worker')
    expect(
      await cluster.machineCommand(0, { op: 'get', commandId: `effect:${effectId}` }),
    ).toMatchObject({ state: 'expired' })
  } finally {
    await cluster.close()
  }
}, 180_000)

/** The child's resident memory, from Linux's `/proc` (undefined elsewhere). */
async function residentMb(pid: number): Promise<number | undefined> {
  try {
    const status = await Bun.file(`/proc/${pid}/status`).text()
    const kb = Number(/^VmRSS:\s+(\d+)\s+kB/m.exec(status)?.[1])
    return Number.isFinite(kb) ? Math.round(kb / 102.4) / 10 : undefined
  } catch {
    return undefined
  }
}

// POD-8395: the production worker child loads session.interrupt's store-only status through
// its ledger composition, so expiring the command also settles the Stop record.
test.each([
  ['pg'],
  ['sqlite'],
] as const)("in the machine worker child, an offline machine's Stop fails 'unreachable' when the child's sweep expires it (%s)", async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 2,
    sqliteProcesses: 2,
    // API 0 saves the request; machine 1 runs the stop and supervises its worker child.
    roles: { 0: 'api', 1: 'machine,worker' },
    backgroundWorker: { 1: 'child' },
    jobPollMs: 500,
  })
  try {
    const child = await until('the background worker is running', async () => {
      const status = (await cluster.jobDiagnostics(1)).backgroundWorker
      return status?.state === 'running' ? status : undefined
    })
    const { record, pressedAt, effectId } = await stopOnOfflineMachine(cluster, 1, 1)
    expect(record).toMatchObject({ status: 'failed', error: { code: 'unreachable' } })
    // Start-by (5 s), the poll and a run: far inside the last bound (30 s deadline + 5 s).
    expect(Date.now() - pressedAt).toBeLessThan(15_000)
    // The child expired it: the serving process has no runner of lane `worker`.
    expect(
      (await cluster.jobDiagnostics(1)).runners.filter((runner) => runner.lane === 'worker'),
    ).toEqual([])
    expect(
      await cluster.machineCommand(0, { op: 'get', commandId: `effect:${effectId}` }),
    ).toMatchObject({ state: 'expired', reason: 'start-by-passed' })
    // Still the same child: it did not restart on the way.
    expect((await cluster.jobDiagnostics(1)).backgroundWorker?.pid).toBe(child.pid)
  } finally {
    await cluster.close()
  }
}, 180_000)

test.each([
  ['pg'],
  ['sqlite'],
] as const)('a write by a job in the API worker child reaches a device on the Sync process (%s)', async (engine) => {
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: 3,
    sqliteProcesses: 3,
    roles: { 0: 'api,worker', 1: 'machine', 2: 'sync' },
    backgroundWorker: { 0: 'child' },
    // Named hosted roles use a separate Sync process, rather than a Sync child.
    jobPollMs: 200,
  })
  try {
    const child = await until('the background worker is running', async () => {
      const status = (await cluster.jobDiagnostics(0)).backgroundWorker
      return status?.state === 'running' && status.pid !== undefined
        ? { pid: status.pid }
        : undefined
    })
    const daemon = await enrollCoreTestMachine(cluster, 1)
    const device = await openDevice(cluster.route(2))
    const sessionId = `sess-child-${mintDeviceId('jb_')}`
    const at = Date.now()
    await cluster.scheduleTestJob(0, {
      key: 'child-device',
      payload: { session: { sessionId, machineId: daemon.machineId } },
    })
    await until('the device has the job write', () =>
      device.rows('session').some((row) => row.entityId === sessionId),
    )
    // The job's wake-up, its run, the commit's wake-up and the log tail.
    expect(Date.now() - at).toBeLessThan(2_000)
    expect((await runsOf(cluster, 'child-device'))[0]?.pid).toBe(child.pid)
    await device.close()
    // The child at idle: a store, the job runner and a ledger composition; no socket, no
    // subscriber, no feed. Reported for POD-7755.
    await delay(3_000)
    console.log(
      `[POD-7755] ${engine}: background worker child idle RSS ${await residentMb(child.pid)} MB ` +
        `(server ${await residentMb(cluster.route(0).pid)} MB)`,
    )
  } finally {
    await cluster.close()
  }
}, 180_000)

/** A real daemon report enters whichever serving process owns the machine socket. */
async function openAttentionDevice(route: CoreTestRoute) {
  // Presence is on the request socket. Saved data has its separate Sync socket.
  const socket = new WebSocket(liveDial(route.clientSocketUrl), { headers: route.clientHeaders })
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
    }),
  )
  await until('the attention client welcome', () =>
    frames.some((frame) => frame.type === 'welcome'),
  )
  return {
    socket,
    async close() {
      if (socket.readyState === WebSocket.CLOSED) return
      const closed = once(socket, 'close')
      socket.close()
      await closed
    },
  }
}

async function attentionSession(cluster: Cluster, via: number) {
  const daemon = await enrollCoreTestMachine(cluster, via)
  const sessionId = asSessionId(`attention-${randomUUID()}`)
  // This task observes a running agent. Starting a new process is a separate boundary.
  await cluster.sessionRow(via, {
    op: 'seed',
    row: { sessionId, machineId: daemon.machineId, status: 'live' },
  })
  const socket = await cluster.connectDaemon(via, daemon, [
    CAP_MACHINE_COMMANDS_V1,
    CAP_SESSION_AGENT_STATE_V1,
    CAP_MACHINE_SESSIONS_HELD_V1,
    CAP_MACHINE_REPORTS_V1,
  ])
  const frames: ControlMessage[] = []
  const send = (msg: DaemonMessage) => socket.send(JSON.stringify(msg))
  const bind = {
    cmd: 'claude',
    cwd: '/core-test',
    agentKind: 'claude-code' as const,
    geometry: { cols: 80, rows: 24 },
  }
  socket.on('message', (raw, binary) => {
    if (binary) return
    const frame = JSON.parse(raw.toString()) as ControlMessage
    frames.push(frame)
    if (frame.type === 'machineSessionsHeldRequest')
      send({
        type: 'machineSessionsHeld',
        requestId: frame.requestId,
        sessions: [{ sessionId, durableLabel: `podium-${sessionId}`, state: 'running', bind }],
        otherDurableLabels: [],
      })
  })
  const reports = daemonReportHistory('core-test-daemon-db')
  await reports.attach({
    send,
    waitFor: async <T extends ControlMessage>(matches: (frame: ControlMessage) => frame is T) =>
      await until('the daemon control frame', () => frames.find(matches)),
  })
  await reports.send(inventoryValueItems(fixtureInventory()))
  send({ type: 'machineCommandsReceived', databaseId: 'core-test-daemon-db', epoch: 0, mark: 0 })
  send({ type: 'bind', sessionId, ...bind })
  let tick = 0
  const nextTime = () =>
    new Date(Date.parse('2099-01-01T10:00:00.000Z') + tick++ * 1000).toISOString()
  const state = async (state: 'working' | 'blocked' | 'error', since = nextTime()) => {
    await until('the reported agent state is stored', async () => {
      const answer = await reports.send([
        {
          kind: 'sessionAgentState',
          body: { sessionId, state: { state, since }, observedAt: nextTime() },
        },
      ])
      expect(answer.refused).toEqual([])
      const row = (await cluster.sessionRow(via, { op: 'read', sessionId })) as {
        agentState?: { since?: string }
      }
      if (row.agentState?.since === since) return true
      await delay(25)
      return false
    })
    return since
  }
  await state('working')
  return { sessionId, state }
}

test.each([
  1, 2,
])('attention push: ingress on process %s, shared visibility and separate Postgres worker', async (via) => {
  const cluster = await startCoreTestCluster('pg', {
    postgresProcesses: 4,
    roles: { 0: 'api', 1: 'machine', 2: 'machine', 3: 'worker' },
    jobPollMs: 200,
    env: {
      1: { PODIUM_CORE_TEST_ATTENTION_PUSH: '1' },
      2: { PODIUM_CORE_TEST_ATTENTION_PUSH: '1' },
      3: { PODIUM_CORE_TEST_ATTENTION_PUSH: '1' },
    },
  })
  try {
    await cluster.attentionPush(1, { action: 'configure' })
    const session = await attentionSession(cluster, via)
    const senderPid = cluster.route(3).pid
    const pushes = async () =>
      (await cluster.attentionPush(1, { action: 'pushes' })) as CoreAttentionPush[]
    const expectCount = async (count: number) => {
      await until(`${count} attention pushes`, async () => (await pushes()).length === count)
      await delay(250)
      const sent = await pushes()
      expect(sent).toHaveLength(count)
      expect(sent.every((push) => push.pid === senderPid)).toBe(true)
      expect(sent.every((push) => push.topic === 'attention-test-topic')).toBe(true)
    }
    const finished = async () =>
      await until(
        'the attention job finished',
        async () => (await cluster.jobRow(0, ATTENTION_PUSH.kind, session.sessionId)) == null,
      )

    const request = await session.state('blocked')
    await expectCount(1)
    await session.state('blocked', request) // A fresh observation of the same request.
    await expectCount(1)
    await session.state('blocked') // A second request, even without work between the two.
    await expectCount(2)

    // The device is connected to the OTHER serving process, never the state ingress.
    const other = 3 - via
    const device = await openAttentionDevice(cluster.route(other))
    device.socket.send(JSON.stringify({ type: 'presence', visible: true }))
    await until(
      'the other edge stored visible',
      async () => (await cluster.attentionPush(1, { action: 'visible' })) === true,
    )
    await session.state('error')
    await finished()
    await expectCount(2)

    const alsoVisible = await openAttentionDevice(cluster.route(via))
    alsoVisible.socket.send(JSON.stringify({ type: 'presence', visible: true }))
    // Wait for this socket's write, not just for the already visible member row.
    alsoVisible.socket.send(JSON.stringify({ type: 'ping' }))
    await delay(250)
    device.socket.send(JSON.stringify({ type: 'presence', visible: false }))
    expect(await cluster.attentionPush(1, { action: 'visible' })).toBe(true)
    await session.state('blocked')
    await finished()
    await expectCount(2)
    await alsoVisible.close()
    await until(
      'all windows hidden',
      async () => (await cluster.attentionPush(1, { action: 'visible' })) === false,
    )
    await session.state('error')
    await expectCount(3)

    device.socket.send(JSON.stringify({ type: 'presence', visible: true }))
    await until(
      'the other edge renewed visible',
      async () => (await cluster.attentionPush(1, { action: 'visible' })) === true,
    )
    await session.state('blocked')
    await finished()
    await expectCount(3)
    expect(await cluster.attentionPush(other, { action: 'expire' })).toBe(false)
    await session.state('error')
    await expectCount(4)

    // The row is committed while the worker is down, then undone before its first claim.
    await cluster.stop(3)
    await session.state('working')
    await session.state('blocked')
    expect(await cluster.jobRow(0, ATTENTION_PUSH.kind, session.sessionId)).not.toBeNull()
    await session.state('working')
    await cluster.start(3)
    await finished()
    await expectCount(4)
    for (const index of [1, 2]) {
      const { runners } = await cluster.jobDiagnostics(index)
      expect(runners).toEqual([])
    }
    await device.close()
  } finally {
    await cluster.close()
  }
}, 180_000)
