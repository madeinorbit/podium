/** The mail re-check is saved with the move and runs where the machine link is (POD-7848). */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import { type CoreMailMoveAttempt, startCoreTestCluster } from './test-support/core-test-cluster'
import { MAIL_MOVE_JOB, MAIL_MOVE_MESSAGE, MAIL_MOVE_SESSION } from './test-support/mail-move'

const REACTION = 'reaction.messages.recheck-after-move'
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

const reactionAttempts = async (cluster: Cluster, index: number) =>
  (await attempts(cluster, index)).filter((attempt) => attempt.reaction === REACTION)

async function fixture(
  engine: 'sqlite' | 'pg',
  worker: boolean,
  inferred: boolean,
  competing = false,
) {
  const cluster = await startCoreTestCluster(engine, {
    roles: {
      0: 'api,machine,worker',
      1: worker ? 'worker' : competing ? 'api,machine,worker' : 'api',
    },
    wakeUpPollMs: 60_000,
    jobPollMs: 50,
  })
  try {
    const daemon = await cluster.enrollDaemon(0)
    const socket = await cluster.connectDaemon(0, daemon)
    await cluster.mailMove(1, { op: 'seed', machineId: daemon.machineId, inferred })
    await cluster.mailMove(0, { op: 'sweep' })
    expect(await cluster.mailMove(0, { op: 'state' })).toMatchObject({
      members: [MAIL_MOVE_SESSION],
      message: { id: MAIL_MOVE_MESSAGE, deliveryStatus: 'stored' },
    })
    expect((await attempts(cluster, 0)).length).toBeGreaterThan(0)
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
          const before = (await reactionAttempts(cluster, 0)).length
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
          const retried = await until('mail retried by the machine-link process', async () => {
            const rows = await reactionAttempts(cluster, 0)
            return rows.length > before ? rows[before] : undefined
          })
          expect(retried.at - movedAt).toBeLessThan(2_000)
          expect(retried.pid).toBe(cluster.route(0).pid)
          expect(await cluster.mailMove(1, { op: 'state' })).toMatchObject({
            members: [],
            message: { deliveryStatus: 'stored' },
          })
          if (worker) {
            const [mark] = await cluster.jobRuns(1)
            expect(mark).toMatchObject({ key: 'move-mail', pid: cluster.route(1).pid })
          }
          const here = await cluster.jobDiagnostics(0)
          expect(here.runners.some((runner) => (runner.kinds[REACTION]?.runs ?? 0) > 0)).toBe(true)
          const writer = await cluster.jobDiagnostics(1)
          if (worker)
            expect(
              writer.runners.every((runner) => (runner.kinds[REACTION]?.runs ?? 0) === 0),
            ).toBe(true)
          // The writer's ordinary eligibility refresh can inspect mail too. The saved
          // reaction itself must run on the link holder.
          expect(await reactionAttempts(cluster, 1)).toEqual([])
        } finally {
          socket.terminate()
          await cluster.close()
        }
      }, 120_000)
    }
  }

  test(`${engine}: a competing machine-link process without workspace links keeps the sweep pending`, async () => {
    const { cluster, socket } = await fixture(engine, false, false, true)
    try {
      const before = (await reactionAttempts(cluster, 0)).length
      process.kill(cluster.route(0).pid, 'SIGSTOP')
      await cluster.mailMove(1, { op: 'move', move: { kind: 'session' } })
      await until(
        'the linkless process handed the reaction back twice',
        async () => {
          const state = await cluster.jobDiagnostics(1)
          return state.runners.some((runner) => (runner.kinds[REACTION]?.runs ?? 0) >= 2)
            ? true
            : undefined
        },
        3_000,
      )
      expect(await reactionAttempts(cluster, 1)).toEqual([])
      expect((await cluster.jobRow(1, REACTION, ''))?.dueAt).toBeGreaterThan(Date.now() + 750)
      // Hand the retained row to the link holder without testing claim-race fairness here.
      await cluster.stop(1)
      process.kill(cluster.route(0).pid, 'SIGCONT')
      await until(
        'the machine-link holder retried the retained mail',
        async () => {
          return (await reactionAttempts(cluster, 0)).length > before ? true : undefined
        },
        7_000,
      )
    } finally {
      process.kill(cluster.route(0).pid, 'SIGCONT')
      socket.terminate()
      await cluster.close()
    }
  }, 120_000)

  test(`${engine}: the pending recheck survives the machine-link process dying after the commit`, async () => {
    const { cluster, daemon, socket } = await fixture(engine, false, false)
    try {
      // Stop the loop before committing, so the saved reaction cannot run before the crash.
      process.kill(cluster.route(0).pid, 'SIGSTOP')
      await cluster.mailMove(1, { op: 'move', move: { kind: 'session' } })
      expect(await cluster.jobRow(1, REACTION, '')).not.toBeNull()
      await cluster.kill(0)
      socket.terminate()
      await cluster.start(0)
      const resumed = await cluster.connectDaemon(0, daemon)
      try {
        await until(
          'the persisted reaction ran after restart',
          async () => {
            const state = await cluster.jobDiagnostics(0)
            return state.runners.some((runner) => (runner.kinds[REACTION]?.runs ?? 0) > 0) &&
              (await cluster.jobRow(1, REACTION, '')) === null
              ? true
              : undefined
          },
          10_000,
        )
        expect((await reactionAttempts(cluster, 0)).length).toBeGreaterThan(0)
        expect(await cluster.jobRow(1, REACTION, '')).toBeNull()
        expect(await cluster.mailMove(1, { op: 'state' })).toMatchObject({
          members: [],
          message: { deliveryStatus: 'stored' },
        })
      } finally {
        resumed.terminate()
      }
    } finally {
      await cluster.close()
    }
  }, 120_000)
}
