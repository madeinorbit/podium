/** Session end follow-ups survive machine-process and worker-only writes, on both engines. */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { enrollCoreTestMachine } from './test-support/core-test-machine'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>
type Rows = {
  locks: unknown[]
  interaction: { status: string } | null
  activity: { payload: { phase: string } }[]
  conversation: unknown[]
}

async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeout = 2_000,
): Promise<T> {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await read()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error('follow-up did not finish in time')
    await delay(20)
  }
}
/**
 * The machine process (`machine`) runs no follow-up: its only runner is its machine-link
 * lane's housekeeping (connect scans, the steward poll), which needs the daemon links it holds,
 * and message delivery, which runs there until POD-7344 (see modules/messages/delivery-job.ts).
 * A seeded person message may give it a delivery run; that is not a follow-up.
 */
async function machineRunsNoFollowUp(cluster: Cluster): Promise<void> {
  const runners = (await cluster.jobDiagnostics(0)).runners
  expect(runners.filter((runner) => runner.lane !== 'machine-link')).toEqual([])
  const kinds = runners.flatMap((runner) => Object.keys(runner.kinds))
  expect(
    kinds.filter((kind) => !kind.startsWith('housekeeping.') && kind !== 'messages.deliver'),
  ).toEqual([])
}
const rowsOf = async (cluster: Cluster, sessionId: string, process = 0) =>
  (await cluster.sessionRow(process, { op: 'readFollowUps', sessionId })) as Rows
const closed = (rows: Rows) =>
  rows.locks.length === 0 &&
  rows.interaction?.status === 'expired' &&
  rows.activity.at(-1)?.payload.phase === 'ended'
async function seed(cluster: Cluster, sessionId: string) {
  const daemon = await enrollCoreTestMachine(cluster, 0)
  const row = { sessionId, machineId: daemon.machineId, status: 'live' as const }
  await cluster.sessionRow(0, { op: 'seed', row })
  await cluster.sessionRow(0, { op: 'seedFollowUps', sessionId })
  return row
}

for (const engine of ['pg', 'sqlite'] as const) {
  test(`session end on the machine process runs follow-ups only on the worker (${engine})`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 2,
      sqliteProcesses: 2,
      roles: { 0: 'machine', 1: 'worker' },
      jobPollMs: 100,
    })
    try {
      const row = await seed(cluster, 'session-serving-end')
      const started = Date.now()
      await cluster.sessionRow(0, { op: 'seed', row: { ...row, status: 'exited' } })
      await until(() => rowsOf(cluster, row.sessionId), closed)
      expect(Date.now() - started).toBeLessThan(2_000)
      await machineRunsNoFollowUp(cluster)
      const kinds = (await cluster.jobDiagnostics(1)).runners.flatMap((runner) =>
        Object.keys(runner.kinds),
      )
      expect(kinds).toContain('reaction.locks.release-for-ended-session')
    } finally {
      await cluster.close()
    }
  }, 180_000)

  test(`a session ended by a background job has the same follow-ups (${engine})`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 2,
      sqliteProcesses: 2,
      roles: { 0: 'machine', 1: 'worker' },
      jobPollMs: 100,
    })
    try {
      const row = await seed(cluster, 'session-worker-end')
      await cluster.scheduleTestJob(0, {
        key: 'end-session',
        payload: { session: { sessionId: row.sessionId, machineId: row.machineId } },
      })
      await until(() => rowsOf(cluster, row.sessionId), closed, 5_000)
      const runs = (await cluster.jobRuns(0)).filter((run) => run.key === 'end-session')
      expect(runs).toHaveLength(1)
      expect(runs[0]?.pid).toBe(cluster.route(1).pid)
      await machineRunsNoFollowUp(cluster)
    } finally {
      await cluster.close()
    }
  }, 180_000)

  test(`a writer killed immediately after the end commit loses no follow-ups (${engine})`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 2,
      sqliteProcesses: 2,
      roles: { 0: 'machine', 1: 'worker' },
      jobPollMs: 100,
    })
    try {
      const row = await seed(cluster, 'session-writer-crash')
      await cluster.stop(1)
      await cluster.sessionRow(0, { op: 'seed', row: { ...row, status: 'exited' } })
      // Only durable job rows can cross this gap: there is no worker and the writer is killed.
      expect((await rowsOf(cluster, row.sessionId)).locks).toHaveLength(1)
      await cluster.kill(0)
      await cluster.start(0)
      await cluster.start(1)
      await until(() => rowsOf(cluster, row.sessionId), closed, 5_000)
    } finally {
      await cluster.close()
    }
  }, 180_000)

  test(`confirmation written on another process joins Concertmaster once (${engine})`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 2,
      sqliteProcesses: 2,
      roles: { 0: 'machine', 1: 'worker' },
      jobPollMs: 100,
    })
    try {
      const row = await seed(cluster, 'session-delivered')
      const messageId = (await cluster.sessionRow(0, {
        op: 'seedPersonMessage',
        sessionId: row.sessionId,
      })) as string
      expect((await rowsOf(cluster, row.sessionId)).conversation).toEqual([])
      await cluster.sessionRow(0, {
        op: 'confirmPersonMessage',
        sessionId: row.sessionId,
        messageId,
      })
      const once = await until(
        () => rowsOf(cluster, row.sessionId),
        (rows) => rows.conversation.length === 1,
        5_000,
      ).catch(async (cause: unknown) => {
        throw new Error(
          `Concertmaster did not record ${messageId}: ${JSON.stringify(await cluster.jobDiagnostics(1))}\n${cluster.output(1)}`,
          { cause },
        )
      })
      await cluster.sessionRow(0, {
        op: 'confirmPersonMessage',
        sessionId: row.sessionId,
        messageId,
      })
      await delay(150)
      expect((await rowsOf(cluster, row.sessionId)).conversation).toEqual(once.conversation)
      await machineRunsNoFollowUp(cluster)
    } finally {
      await cluster.close()
    }
  }, 180_000)
}
