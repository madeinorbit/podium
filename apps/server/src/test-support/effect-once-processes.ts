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
  /** The effect's count each triggered process read after both triggers settled. */
  readonly counts: readonly number[]
  /** How each trigger ended: `ok`, or the error it threw. */
  readonly triggers: readonly string[]
  /** What each trigger answered, in the order of {@link EffectOnceProcessOptions.triggerAt}. */
  readonly answers: readonly unknown[]
}

/** Who runs what in the check; every field has the two-process default. */
export interface EffectOnceProcessOptions {
  /** One local file store shared by every process, including on Postgres. */
  readonly sharedStateDirectory?: boolean
  /**
   * The server roles of each process, by index (`PODIUM_SERVER_ROLES`). Default: two
   * processes with every role. A request from a client app goes to two `api` processes
   * beside one `machine,worker` process (POD-8100): `{ 0: 'api', 1: 'api', 2: 'machine,worker' }`.
   */
  readonly roles?: Readonly<Record<number, string>>
  /** The two processes that get the trigger at the same moment. Default: 0 and 1. */
  readonly triggerAt?: readonly [number, number]
  /** The process the test daemon enrolls on, one with the `machine` role. Default: 0. */
  readonly machineAt?: number
  /**
   * Where a process runs lane `worker` (`startCoreTestCluster`'s option): a role list that is
   * not worker-only runs none unless it is asked to, e.g. `{ 2: 'inline' }` for `machine,worker`.
   */
  readonly backgroundWorker?: Readonly<Record<number, 'child' | 'inline' | 'off'>>
  /** More environment per process, passed through the cluster's existing override. */
  readonly env?: Readonly<Record<number, Readonly<Record<string, string>>>>
}

/**
 * Seed `scenario` in the first trigger process, send its trigger to both trigger processes at
 * the same moment, and throw unless the effect happened exactly once (as each of them reads it).
 * A trigger that throws fails the check too: the loser of a guard stops, it does not fail.
 */
export async function expectEffectOnceAcrossProcesses(
  engine: TestStoreEngine,
  scenario: string,
  verify?: (cluster: Awaited<ReturnType<typeof startCoreTestCluster>>) => Promise<void>,
  options: EffectOnceProcessOptions = {},
): Promise<EffectOnceAcrossProcesses> {
  // Two writing processes, neither holding a machine link the test would have to serve.
  const roles = options.roles ?? { 0: 'api,machine,worker', 1: 'api,machine,worker' }
  const size = Math.max(...Object.keys(roles).map(Number)) + 1
  const triggerAt = options.triggerAt ?? [0, 1]
  const cluster = await startCoreTestCluster(engine, {
    postgresProcesses: size,
    sqliteProcesses: size,
    roles,
    sharedStateDirectory: options.sharedStateDirectory,
    wakeUpPollMs: 60_000,
    env: options.env,
    ...(options.backgroundWorker ? { backgroundWorker: options.backgroundWorker } : {}),
  })
  try {
    const [first, second] = triggerAt
    // The pairing code minted by the `machine` process that takes the daemon's link: an api
    // process answers `machines.pairingCode` with 503 until POD-8105 (POD-8102).
    const machineAt = options.machineAt ?? 0
    const { code } = (await cluster.session(machineAt, { op: 'pairingCode' })) as { code: string }
    const daemon = await cluster.pairDaemon(machineAt, code)
    await cluster.effectOnce(first, { op: 'seed', scenario, machineId: daemon.machineId })
    const before = Number(await cluster.effectOnce(second, { op: 'count', scenario }))
    if (before !== 0) throw new Error(`${scenario}: ${before} effects before the trigger`)
    const settled = await Promise.all(
      triggerAt.map(async (index) => {
        try {
          return {
            outcome: 'ok',
            answer: await cluster.effectOnce(index, { op: 'trigger', scenario }),
          }
        } catch (error) {
          return {
            outcome: error instanceof Error ? error.message : String(error),
            answer: undefined,
          }
        }
      }),
    )
    const triggers = settled.map((one) => one.outcome)
    const counts = await Promise.all(
      triggerAt.map(async (index) =>
        Number(await cluster.effectOnce(index, { op: 'count', scenario })),
      ),
    )
    if (triggers.some((outcome) => outcome !== 'ok'))
      throw new Error(`${scenario}: a trigger failed: ${JSON.stringify(triggers)}`)
    if (counts.some((count) => count !== 1))
      throw new Error(
        `${scenario}: the effect happened ${JSON.stringify(counts)} times, not once; answers ${JSON.stringify(settled.map((one) => one.answer))}; worker log ${cluster.output(options.machineAt ?? 0).slice(-4000)}`,
      )
    await verify?.(cluster)
    return { counts, triggers, answers: settled.map((one) => one.answer) }
  } finally {
    await cluster.close()
  }
}
