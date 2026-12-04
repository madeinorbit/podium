/**
 * A SIDE EFFECT HAPPENS ONCE ACROSS TWO SERVER PROCESSES (POD-7911, design POD-7834 D1): the
 * third check of `effect-once.ts`. Two Core processes over one database (`core-test-cluster.ts`)
 * get a guard's trigger at the same moment, and the effect happens once. The guard is named by
 * its scenario in `effect-once-scenarios.ts`, which runs inside each process. It runs on the
 * engine the caller names: a guard's test runs it on Postgres and on SQLite.
 *
 * No test framework is imported here: the core-process tests run under `bun:test`.
 */

import { startCoreTestCluster } from './core-test-cluster'
import type { TestStoreEngine } from './pg-test-database'

/** What the check saw, for a test's own assertions. */
export interface EffectOnceAcrossProcesses {
  /** The effect's count each process read after both triggers settled. */
  readonly counts: readonly number[]
  /** How each trigger ended: `ok`, or the error it threw. */
  readonly triggers: readonly string[]
}

/**
 * Seed `scenario` in process 0, send its trigger to processes 0 and 1 at the same moment, and
 * throw unless the effect happened exactly once (as each process reads it). A trigger that throws
 * fails the check too: the loser of a guard stops, it does not fail.
 */
export async function expectEffectOnceAcrossProcesses(
  engine: TestStoreEngine,
  scenario: string,
  verify?: (cluster: Awaited<ReturnType<typeof startCoreTestCluster>>) => Promise<void>,
): Promise<EffectOnceAcrossProcesses> {
  const cluster = await startCoreTestCluster(engine, {
    // Two writing processes, neither holding a machine link the test would have to serve.
    roles: { 0: 'api,machine,worker', 1: 'api,machine,worker' },
    wakeUpPollMs: 60_000,
  })
  try {
    const daemon = await cluster.enrollDaemon(0)
    await cluster.effectOnce(0, { op: 'seed', scenario, machineId: daemon.machineId })
    const before = Number(await cluster.effectOnce(1, { op: 'count', scenario }))
    if (before !== 0) throw new Error(`${scenario}: ${before} effects before the trigger`)
    const triggers = await Promise.all(
      [0, 1].map(async (index) => {
        try {
          await cluster.effectOnce(index, { op: 'trigger', scenario })
          return 'ok'
        } catch (error) {
          return error instanceof Error ? error.message : String(error)
        }
      }),
    )
    const counts = await Promise.all(
      [0, 1].map(async (index) =>
        Number(await cluster.effectOnce(index, { op: 'count', scenario })),
      ),
    )
    if (triggers.some((outcome) => outcome !== 'ok'))
      throw new Error(`${scenario}: a trigger failed: ${JSON.stringify(triggers)}`)
    if (counts.some((count) => count !== 1))
      throw new Error(`${scenario}: the effect happened ${JSON.stringify(counts)} times, not once`)
    await verify?.(cluster)
    return { counts, triggers }
  } finally {
    await cluster.close()
  }
}
