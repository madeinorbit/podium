/**
 * The mail re-check is saved with the move (POD-7848). Its reaction touches rows only and runs in
 * the background worker; it schedules the delivery job `messages.deliver` of every target with
 * waiting mail, which runs on lane `worker` too, on the workspace's api services (POD-8471).
 */
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import postgres from 'postgres'
import { type CoreMailMoveAttempt, startCoreTestCluster } from './test-support/core-test-cluster'
import { enrollCoreTestMachine } from './test-support/core-test-machine'
import {
  MAIL_MOVE_A,
  MAIL_MOVE_JOB,
  MAIL_MOVE_MESSAGE,
  MAIL_MOVE_SESSION,
} from './test-support/mail-move'

const REACTION = 'reaction.messages.recheck-after-move'
const DELIVER = 'messages.deliver'
type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>

async function until<T>(
  label: string,
  read: () => Promise<T | undefined>,
  timeoutMs = 2_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await delay(20)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const attempts = async (cluster: Cluster, index: number) =>
  (await cluster.mailMove(index, { op: 'attempts' })) as CoreMailMoveAttempt[]

/** The attempts of both processes: a competing process 1 can take a due job first. */
const bothAttempts = async (cluster: Cluster) =>
  (await attempts(cluster, 0)).length + (await attempts(cluster, 1)).length

/** The attempts a run of the delivery job made in process `index`. */
const deliveryAttempts = async (cluster: Cluster, index: number) =>
  (await attempts(cluster, index)).filter((attempt) => attempt.reaction === DELIVER)

const runsOf = (state: Awaited<ReturnType<Cluster['jobDiagnostics']>>, kind: string) =>
  state.runners.reduce((sum, runner) => sum + (runner.kinds[kind]?.runs ?? 0), 0)

/** Whether a connection other than the probe's holds a transaction open (a write lock on SQLite). */
async function transactionOpen(cluster: Cluster, engine: 'sqlite' | 'pg'): Promise<boolean> {
  if (engine === 'sqlite') {
    const db = new Database(cluster.databaseLocation)
    try {
      db.run('PRAGMA busy_timeout = 0')
      db.run('BEGIN IMMEDIATE')
      db.run('ROLLBACK')
      return false
    } catch {
      return true
    } finally {
      db.close()
    }
  }
  const sql = postgres(cluster.databaseLocation, { max: 1, onnotice: () => {} })
  try {
    const [row] = await sql<{ open: number }[]>`
      SELECT count(*)::int AS open FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND xact_start IS NOT NULL`
    return (row?.open ?? 0) > 0
  } finally {
    await sql.end()
  }
}

/**
 * SIGSTOP process `index` between its transactions. Frozen inside one, it keeps that
 * transaction's locks, and the other process's next write waits on them (the change-capture
 * drain's `sync_feed` row lock on Postgres). A crash closes the connection and releases them;
 * a stop does not, so the stop has to land where no transaction is open. Returns the pid.
 */
async function freeze(cluster: Cluster, engine: 'sqlite' | 'pg', index: number): Promise<number> {
  const pid = cluster.route(index).pid
  for (let attempt = 0; attempt < 100; attempt++) {
    process.kill(pid, 'SIGSTOP')
    // Let the database take any statement already sent before looking.
    await delay(50)
    if (!(await transactionOpen(cluster, engine))) return pid
    process.kill(pid, 'SIGCONT')
    await delay(20 + attempt * 5)
  }
  throw new Error(`process ${index} never paused outside a transaction`)
}

/** Resume a frozen process, so the cluster's close reports the test's own failure. */
function thaw(pid: number | undefined): void {
  if (pid === undefined) return
  try {
    process.kill(pid, 'SIGCONT')
  } catch {
    // Already gone.
  }
}

async function fixture(
  engine: 'sqlite' | 'pg',
  worker: boolean,
  inferred: boolean,
  competing = false,
) {
  const cluster = await startCoreTestCluster(engine, {
    roles: {
      0: 'machine,worker',
      1: worker ? 'worker' : competing ? 'machine,worker' : 'api',
    },
    // Lane `worker` runs the reaction: in the worker-only process 1 when there is one (process 0
    // runs none then), else in process 0; a competing process 1 runs one of its own too.
    backgroundWorker: worker
      ? { 0: 'off' }
      : competing
        ? { 0: 'inline', 1: 'inline' }
        : { 0: 'inline' },
    wakeUpPollMs: 60_000,
    jobPollMs: 50,
  })
  try {
    const daemon = await enrollCoreTestMachine(cluster, 0)
    const socket = await cluster.connectDaemon(0, daemon)
    await cluster.mailMove(1, { op: 'seed', machineId: daemon.machineId, inferred })
    await cluster.mailMove(0, { op: 'deliver' })
    expect(await cluster.mailMove(0, { op: 'state' })).toMatchObject({
      members: [MAIL_MOVE_SESSION],
      message: { id: MAIL_MOVE_MESSAGE, deliveryStatus: 'stored' },
    })
    expect(await bothAttempts(cluster)).toBeGreaterThan(0)
    // Quiet before the move: the seed's own triggers made the old issue's job due now, and a
    // runner may still be on it. Wait until no runner holds it and nothing is due soon: the mail
    // waits for its recipient, so its row leaves (POD-7974; an older row would be due only at
    // the 30-minute re-check). Every later attempt is the move's.
    // The daemon's connect saves its sessions too, which tries the mail again: quiet means no
    // new attempt for a second as well.
    let seen = -1
    let since = Date.now()
    await until(
      'the old issue job to be quiet',
      async () => {
        const count = await bothAttempts(cluster)
        if (count !== seen) {
          seen = count
          since = Date.now()
        }
        const row = await cluster.jobRow(0, DELIVER, `issue:${MAIL_MOVE_A}`)
        return (!row || (row.holder === null && (row.dueAt ?? 0) > Date.now() + 60_000)) &&
          Date.now() - since > 1_000
          ? true
          : undefined
      },
      15_000,
    )
    return { cluster, daemon, socket }
  } catch (error) {
    await cluster.close()
    throw error
  }
}

for (const engine of ['sqlite', 'pg'] as const) {
  for (const kind of ['session', 'cwd', 'worktree'] as const) {
    for (const worker of [false, true]) {
      test(`${engine}: ${kind} move in ${worker ? 'a worker job' : 'a process without a machine link'} rechecks the old mail within 2 s`, async () => {
        const { cluster, socket } = await fixture(engine, worker, kind !== 'session')
        try {
          // The delivery job runs on lane `worker`: the worker-only process 1 when there is one.
          const runner = worker ? 1 : 0
          const before = (await deliveryAttempts(cluster, runner)).length
          // The fixture's own seeding pass ran in process 0; every later attempt is the move's.
          const otherBefore = (await deliveryAttempts(cluster, 1 - runner)).length
          const movedAt = Date.now()
          if (worker) {
            await cluster.scheduleTestJob(1, {
              kind: MAIL_MOVE_JOB,
              key: 'move-mail',
              payload: { kind },
            })
          } else {
            await cluster.mailMove(1, { op: 'move', move: { kind } })
          }
          const retried = await until('mail retried by the delivery job', async () => {
            const rows = await deliveryAttempts(cluster, runner)
            return rows.length > before ? rows[before] : undefined
          }).catch(async (cause: unknown) => {
            throw new Error(
              JSON.stringify({
                job: await cluster.jobRow(0, DELIVER, `issue:${MAIL_MOVE_A}`),
                reaction: await cluster.jobRow(1, REACTION, ''),
                here: await cluster.jobDiagnostics(0),
                writer: await cluster.jobDiagnostics(1),
                state: await cluster
                  .mailMove(1, { op: 'state' })
                  .then((state) => (state as { members?: unknown }).members),
                attempts: await attempts(cluster, 0),
                now: Date.now(),
                movedAt,
              }),
              { cause },
            )
          })
          expect(retried.at - movedAt).toBeLessThan(2_000)
          expect(retried.pid).toBe(cluster.route(runner).pid)
          expect(await cluster.mailMove(1, { op: 'state' })).toMatchObject({
            members: [],
            message: { deliveryStatus: 'stored' },
          })
          if (worker) {
            const [mark] = await cluster.jobRuns(1)
            expect(mark).toMatchObject({ key: 'move-mail', pid: cluster.route(1).pid })
          }
          // The reaction runs in lane `worker`: in the worker-only process when there is one,
          // which has no modules, so it touched rows only. Its run is counted after it ends.
          await until(
            'the reaction run to be counted',
            async () =>
              runsOf(await cluster.jobDiagnostics(worker ? 1 : 0), REACTION) > 0 ? true : undefined,
            5_000,
          )
          const here = await cluster.jobDiagnostics(0)
          const writer = await cluster.jobDiagnostics(1)
          expect(runsOf(worker ? writer : here, REACTION)).toBeGreaterThan(0)
          if (worker) expect(runsOf(here, REACTION)).toBe(0)
          // The delivery job runs on lane `worker` too (POD-8471): never on the machine-link lane.
          expect(runsOf(worker ? writer : here, DELIVER)).toBeGreaterThan(0)
          if (worker) expect(runsOf(here, DELIVER)).toBe(0)
          for (const diagnostics of [here, writer])
            for (const each of diagnostics.runners)
              if (each.lane === 'machine-link') expect(each.kinds[DELIVER]?.runs ?? 0).toBe(0)
          // The other process made no attempt for the move: it runs no lane `worker` here.
          expect((await deliveryAttempts(cluster, 1 - runner)).slice(otherBefore)).toEqual([])
        } finally {
          socket.terminate()
          await cluster.close()
        }
      }, 120_000)
    }
  }

  test(`${engine}: a worker in a process without a link of the workspace runs the delivery job, with no wait for a link`, async () => {
    const { cluster, socket } = await fixture(engine, false, false, true)
    let frozen: number | undefined
    try {
      frozen = await freeze(cluster, engine, 0)
      const movedAt = Date.now()
      await cluster.mailMove(1, { op: 'move', move: { kind: 'session' } })
      // Design 3 of POD-7917: no "wait for a link" rule. The linkless process takes the job at
      // once and runs the pass itself (the holder forwards what it queues, POD-7852).
      const retried = await until(
        'the linkless process ran the delivery job',
        async () => (await deliveryAttempts(cluster, 1))[0],
        3_000,
      )
      expect(retried.pid).toBe(cluster.route(1).pid)
      expect(retried.at - movedAt).toBeLessThan(2_000)
      expect(await cluster.mailMove(1, { op: 'state' })).toMatchObject({
        message: { deliveryStatus: 'stored' },
      })
    } finally {
      thaw(frozen)
      socket.terminate()
      await cluster.close()
    }
  }, 120_000)

  test(`${engine}: the pending recheck survives the worker process dying after the commit`, async () => {
    const { cluster, daemon, socket } = await fixture(engine, false, false)
    let frozen: number | undefined
    try {
      // Stop process 0 (the only lane `worker`) before committing, so the saved reaction cannot
      // run before the crash.
      frozen = await freeze(cluster, engine, 0)
      await cluster.mailMove(1, { op: 'move', move: { kind: 'session' } })
      expect(await cluster.jobRow(1, REACTION, '')).not.toBeNull()
      await cluster.kill(0)
      frozen = undefined
      socket.terminate()
      await cluster.start(0)
      const resumed = await cluster.connectDaemon(0, daemon)
      try {
        await until(
          'the persisted reaction ran after restart and its delivery job tried the mail',
          async () => {
            const state = await cluster.jobDiagnostics(0)
            return runsOf(state, REACTION) > 0 &&
              (await cluster.jobRow(1, REACTION, '')) === null &&
              (await deliveryAttempts(cluster, 0)).length > 0
              ? true
              : undefined
          },
          10_000,
        )
        expect(await cluster.jobRow(1, REACTION, '')).toBeNull()
        expect(await cluster.mailMove(1, { op: 'state' })).toMatchObject({
          members: [],
          message: { deliveryStatus: 'stored' },
        })
      } finally {
        resumed.terminate()
      }
    } finally {
      thaw(frozen)
      await cluster.close()
    }
  }, 120_000)
}
