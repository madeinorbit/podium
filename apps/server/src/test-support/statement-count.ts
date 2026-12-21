/**
 * PINNED STATEMENT COUNTS [POD-6149, server-data rule 8].
 *
 * An operation that runs a query per row is invisible in review and on small
 * test data. This harness runs ONE operation at a small and a large data size
 * and asserts both ran the same number of statements, and that the number is
 * the pinned constant. A query added inside a loop changes the large count and
 * fails at once; an added statement outside a loop changes the constant and
 * fails too, so the pin has to be moved on purpose, in review.
 *
 * It counts at the driver seam ({@link probeStatements}): every statement any
 * lane executes, after any statement cache and before the engine, including
 * batch members. That is the number a remote database would pay round trips
 * for, which is why it is the one pinned — not drizzle preparations, which the
 * prepared-once rule already pins (`prepared-loop-scaling.test.ts`).
 *
 * BOTH ENGINES [POD-6980, POD-6958 design 2.10]. A pin's count is the same on
 * SQLite and Postgres, because each query definition is one statement on each, so
 * a plain number pins both. Where a difference is the design, the pin says so with
 * {@link EngineStatementCounts} and a reason. The engine is the run's
 * (`PODIUM_TEST_STORE_ENGINE`) unless the caller names one.
 */

import { expect } from 'vitest'
import { scheduleHousekeeping } from '../modules/housekeeping/schedule'
import { type LocalRefreshStore, localRefreshOf } from '../modules/local-refresh'
import type { SessionStore } from '../store'
import {
  type OperationScope,
  observeOperations,
  withOwnOperation,
} from '../store/executor/operation-scope'
import {
  probeRoundTrips,
  probeStatements,
  type StatementObservation,
  type StatementProbeHolder,
} from '../store/executor/statement-probe'
import { type TestStoreEngine, testStoreEngine } from './pg-test-database'

/** Finish the operation's retained bus/commit work, not a fixed number of ticks. */
export async function settledOperation<T>(run: () => T | Promise<T>): Promise<T> {
  const operations = new Set<OperationScope>()
  try {
    return await observeOperations(run, (operation) => operations.add(operation))
  } finally {
    // A held reaction can start its own operation. Await those too, preserving
    // their real memo lifetimes rather than wrapping ingress in an extra scope.
    let completed = 0
    while (completed < operations.size) {
      const pending = [...operations].slice(completed)
      completed = operations.size
      await Promise.all(pending.map((operation) => operation.whenSettled()))
    }
  }
}

/** A fixture command replaces one real ingress, which owns an operation. The
 * gateway already opens its frame operation; direct fixture service calls do not. */
export async function settledCommand<T>(run: () => T | Promise<T>): Promise<T> {
  return await settledOperation(() => withOwnOperation(run))
}

/** What one operation ran. */
export interface StatementTally {
  /** Statements executed, batch members counted one by one. */
  readonly statements: number
  /** Statements per whitespace-folded SQL key, so a failure names the query. */
  readonly byQuery: ReadonlyMap<string, number>
}

/** Anything whose bun connection the probe can find: a `SessionStore`, or `{ db }`. */
export type ProbeTarget = StatementProbeHolder | object

/**
 * Count the statements `fn` runs on `target`'s connection.
 *
 * Only the operation's own statements: the probe is attached just before and
 * detached just after, and every statement observed in between is counted. A
 * test therefore must not leave background work (timers, unawaited writes)
 * running across the call.
 */
export async function countStatements<T>(
  target: ProbeTarget,
  fn: () => T | Promise<T>,
): Promise<{ result: T } & StatementTally> {
  const seen: StatementObservation[] = []
  const detach = probeStatements(target as StatementProbeHolder, (observation) => {
    seen.push(observation)
  })
  let result: T
  try {
    result = await fn()
  } finally {
    detach()
  }
  return { result, ...tallyOf(seen.map((observation) => observation.key)) }
}

/** What one operation's reads carried back from the database. */
export interface ResultBytesTally {
  /** Bytes of every value in every result row: text as UTF-8, numbers as 8. */
  readonly bytes: number
  /** Bytes per statement text (the whole text, so a test can tell tables apart). */
  readonly byQuery: ReadonlyMap<string, number>
}

/** The weight of one result value: text as UTF-8, numbers 8, containers walked. */
export function resultBytesOf(value: unknown): number {
  if (value === null || value === undefined) return 0
  if (typeof value === 'string') return Buffer.byteLength(value)
  if (typeof value === 'number' || typeof value === 'bigint') return 8
  if (typeof value === 'boolean') return 1
  if (value instanceof Uint8Array) return value.byteLength
  if (value instanceof Date) return 8
  if (Array.isArray(value)) return value.reduce((sum: number, each) => sum + resultBytesOf(each), 0)
  if (typeof value === 'object')
    return Object.values(value).reduce((sum: number, each) => sum + resultBytesOf(each), 0)
  return 0
}

/**
 * WEIGH what `fn`'s statements read on `target`'s connection (POD-7575): the
 * bytes of the rows handed back at the driver seam, per query. A byte budget
 * catches what a statement pin cannot: a read that stays one statement but
 * carries a whole JSON document per row where the caller needs three fields.
 * Same window rules as {@link countStatements}.
 */
export async function countResultBytes<T>(
  target: ProbeTarget,
  fn: () => T | Promise<T>,
): Promise<{ result: T } & ResultBytesTally> {
  const byQuery = new Map<string, number>()
  let bytes = 0
  const detach = probeStatements(target as StatementProbeHolder, (observation) => {
    const weight = resultBytesOf(observation.resultRows ?? [])
    bytes += weight
    byQuery.set(observation.sql, (byQuery.get(observation.sql) ?? 0) + weight)
  })
  let result: T
  try {
    result = await fn()
  } finally {
    detach()
  }
  return { result, bytes, byQuery }
}

/** A tally of statements given by their keys, one entry per execution. */
export function tallyOf(keys: readonly string[]): StatementTally {
  const byQuery = new Map<string, number>()
  for (const key of keys) byQuery.set(key, (byQuery.get(key) ?? 0) + 1)
  return { statements: keys.length, byQuery }
}

/** One operation measured at a given data size. */
export interface StatementPin<Fixture> {
  /** Named in failure messages. */
  readonly name: string
  /** Data sizes to compare. Default `[5, 200]`. */
  readonly sizes?: readonly [number, number]
  /** Build data of `size` rows. Its statements are not counted. */
  setup(size: number): Promise<Fixture>
  /** The connection to count on, read from the fixture. */
  target(fixture: Fixture): ProbeTarget
  /**
   * Count `run` some other way than on {@link target}'s connection: for an
   * operation that opens a connection of its own (the sync worker's read-only
   * snapshot), which the fixture cannot hand over before it runs [POD-6227].
   */
  count?(fixture: Fixture, run: () => unknown): Promise<{ result: unknown } & StatementTally>
  /** The operation. Only its statements are counted. */
  run(fixture: Fixture, size: number): unknown
  /** Optional result check at each size, so a pin cannot pass by doing nothing. */
  check?(result: unknown, fixture: Fixture, size: number): void | Promise<void>
  /** Release the fixture. */
  teardown?(fixture: Fixture): void | Promise<void>
}

export interface PinnedCounts {
  readonly small: StatementTally
  readonly large: StatementTally
}

/** Run `pin` at both sizes and return both tallies, asserting nothing. */
export async function measureAtSizes<Fixture>(pin: StatementPin<Fixture>): Promise<PinnedCounts> {
  const [smallSize, largeSize] = pin.sizes ?? [5, 200]
  const once = async (size: number): Promise<StatementTally> => {
    const fixture = await pin.setup(size)
    try {
      const run = () => pin.run(fixture, size)
      const trips: string[] = []
      const reporting = process.env.PODIUM_ROUND_TRIP_REPORT === '1' && !pin.count
      const detach = reporting
        ? probeRoundTrips(pin.target(fixture) as StatementProbeHolder, (trip) => {
            trips.push(
              `${trip.call} (${trip.root ? 'root' : trip.lane})${trip.key ? `: ${trip.key}` : ''}`,
            )
          })
        : () => {}
      let counted: { result: unknown } & StatementTally
      try {
        counted = pin.count
          ? await pin.count(fixture, run)
          : await countStatements(pin.target(fixture), run)
      } finally {
        detach()
      }
      if (reporting && !pin.name.includes('planted per-row loop')) {
        console.log(
          `OPERATION-SAMPLE ${JSON.stringify({ name: pin.name, size, engine: testStoreEngine(), statements: counted.statements, roundTrips: trips.length, byCall: Object.fromEntries(tallyOf(trips).byQuery) })}`,
        )
      }
      await pin.check?.(counted.result, fixture, size)
      return counted
    } finally {
      await pin.teardown?.(fixture)
    }
  }
  return { small: await once(smallSize), large: await once(largeSize) }
}

/** The queries whose count differs between two tallies, for a failure message. */
export function describeGrowth(small: StatementTally, large: StatementTally): string {
  const keys = new Set([...small.byQuery.keys(), ...large.byQuery.keys()])
  const lines: string[] = []
  for (const key of keys) {
    const a = small.byQuery.get(key) ?? 0
    const b = large.byQuery.get(key) ?? 0
    lines.push(`${a === b ? ' ' : '!'} ${a} -> ${b}  ${key}`)
  }
  return lines.sort().join('\n')
}

/** A pin whose count differs by engine, by design. The reason is required. */
export interface EngineStatementCounts {
  readonly sqlite: number
  readonly pg: number
  readonly reason: string
}

/** What a pin expects: one count for both engines, or one per engine. */
export type PinnedStatementCount = number | EngineStatementCounts

/** The count `expected` pins on `engine`. */
export function pinnedCountFor(expected: PinnedStatementCount, engine: TestStoreEngine): number {
  if (typeof expected === 'number') return expected
  if (expected.reason.trim().length === 0) {
    throw new Error('a pin that differs by engine must say why')
  }
  return expected[engine]
}

/**
 * Assert the operation runs `expected` statements at both sizes, on `engine`.
 *
 * Fails with every query and its count at both sizes, the growing ones marked
 * `!`, so the failure names the loop instead of only a number.
 */
export async function expectConstantStatements<Fixture>(
  pin: StatementPin<Fixture>,
  expected: PinnedStatementCount,
  engine: TestStoreEngine = testStoreEngine(),
): Promise<PinnedCounts> {
  const pinned = pinnedCountFor(expected, engine)
  const counts = await measureAtSizes(pin)
  const [smallSize, largeSize] = pin.sizes ?? [5, 200]
  const detail = describeGrowth(counts.small, counts.large)
  // SQLite messages stay as they were; a Postgres run names its engine.
  const name = engine === 'sqlite' ? pin.name : `${pin.name} [${engine}]`
  expect(
    counts.large.statements,
    `${name}: ${counts.small.statements} statements at ${smallSize} rows, ${counts.large.statements} at ${largeSize}\n${detail}`,
  ).toBe(counts.small.statements)
  expect(
    counts.small.statements,
    `${name}: pinned at ${pinned} statements, ran ${counts.small.statements}\n${detail}`,
  ).toBe(pinned)
  return counts
}

/**
 * Prove a pin ARMED [POD-6227]: the same pin with a query per row planted on
 * the operation's own path must fail it.
 *
 * A pin passes trivially when its fixture's size never reaches the rows the
 * operation walks, or when the operation runs outside the counted window.
 * `plant` installs a spy on something the operation calls (a repository read,
 * a handler) that also runs one statement per row of the fixture, and returns
 * its restore. The pin must then fail with the growth message, which names a
 * size-dependent count, so the planted loop ran inside the window and the
 * fixture's size reached it.
 */
export async function expectArmed<Fixture>(
  pin: StatementPin<Fixture>,
  expected: PinnedStatementCount,
  plant: (fixture: Fixture, size: number) => () => void,
  engine: TestStoreEngine = testStoreEngine(),
): Promise<void> {
  const planted: StatementPin<Fixture> = {
    ...pin,
    name: `${pin.name} (planted per-row loop)`,
    run: async (fixture, size) => {
      const restore = plant(fixture, size)
      try {
        return await pin.run(fixture, size)
      } finally {
        restore()
      }
    },
    // The planted loop is the point; a result check could fail first for a
    // reason that says nothing about the pin.
    check: undefined,
  }
  const [smallSize, largeSize] = pin.sizes ?? [5, 200]
  await expect(expectConstantStatements(planted, expected, engine)).rejects.toThrow(
    new RegExp(`statements at ${smallSize} rows, \\d+ at ${largeSize}\\n`),
  )
}

/**
 * POD-7955 (68933acae6): measure steady-state event appends with the steward
 * enabled and its first wake already covered. The separate first-wake budget
 * (one job insert, then none when covered or disabled) lives in store/housekeeping.test.ts.
 */
export async function seedStewardPoll(store: SessionStore): Promise<void> {
  await scheduleHousekeeping(store.database, store.workspaceId, 'steward-poll')
  await store.database.wakeUps.settled()
}

/**
 * 3074f7fd7a schedules expiry with a saved notice. Steady-state notice pins
 * start with that deadline covered; housekeeping.test.ts pins the first insert.
 */
export async function seedMessageExpiry(store: SessionStore): Promise<void> {
  await scheduleHousekeeping(store.database, store.workspaceId, 'message-expiry')
  await store.database.wakeUps.settled()
}

/**
 * Stop the registry's periodic background passes before counting.
 *
 * The machine nudge hub's healing poll [POD-7688]: every few seconds it reads
 * the connected machines' counters, and a long counted operation caught one of
 * those reads at one size and not the other. The operations these pins count
 * raise no nudge; a nudge's signal still wakes the hub.
 *
 * The member-access follower's healing poll [POD-7288], for the same reason: it reads the
 * generations of the members with a socket here every few seconds. A signal still wakes it.
 *
 * The local refresh [POD-7843]: every write's wake-up makes it read the changed names and re-check
 * waiting mail, after the commit and outside the counted operation, so it landed inside the
 * window on some runs and not others. It stops reading here; the mail re-check it starts is
 * pinned on its own (`modules/messages/delivery-flush.statement-count.test.ts`).
 */
export async function quietBackgroundWork(
  reg: {
    readonly machineNudges: { stopPolling(): void }
    readonly memberAccess: { stopPolling(): void }
    readonly sessionStore: LocalRefreshStore
  },
  // POD-7845: effect operations need the feed that starts their real dispatcher.
  options: { keepLocalRefresh?: boolean } = {},
): Promise<void> {
  reg.machineNudges.stopPolling()
  reg.memberAccess.stopPolling()
  if (!options.keepLocalRefresh) await localRefreshOf(reg.sessionStore).stopReading()
}

/**
 * Drain root-dispatched post-commit effects (the Authority's broadcast and any other retained
 * effect): `effectsSettled()` alone can see an empty map while the runner's first drain turn is
 * still queued, letting the work land in the next counted window. A few turns let every
 * dispatch start and its own effects finish.
 */
export async function settlePostCommitWork(store: SessionStore): Promise<void> {
  for (let turn = 0; turn < 4; turn++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
    await store.database.effectsSettled()
    await store.database.wakeUps.settled()
  }
}

/**
 * Keep a counted fixture free of wake-up traffic: publishing schedules a Postgres NOTIFY on a
 * later turn and its delivery can wake a feed tail or a nudge read inside the count window.
 * Returns the restore for the test's teardown.
 */
export function muteWakeUpPublishing(store: SessionStore): () => void {
  const wakeUps = store.database.wakeUps
  const saved = {
    publish: wakeUps.publish,
    publishMachineNudge: wakeUps.publishMachineNudge,
    publishJob: wakeUps.publishJob,
    publishEffects: wakeUps.publishEffects,
    publishCredentials: wakeUps.publishCredentials,
    publishMemberAccess: wakeUps.publishMemberAccess,
    publishVisibility: wakeUps.publishVisibility,
    publishWorkspaceState: wakeUps.publishWorkspaceState,
    publishSavedReadings: wakeUps.publishSavedReadings,
    publishMachineLinks: wakeUps.publishMachineLinks,
    publishClientLogLevels: wakeUps.publishClientLogLevels,
  }
  wakeUps.publish = () => {}
  wakeUps.publishMachineNudge = () => {}
  wakeUps.publishJob = () => {}
  wakeUps.publishEffects = () => {}
  wakeUps.publishCredentials = () => {}
  wakeUps.publishMemberAccess = () => {}
  wakeUps.publishVisibility = () => {}
  wakeUps.publishWorkspaceState = () => {}
  wakeUps.publishSavedReadings = () => {}
  wakeUps.publishMachineLinks = () => {}
  wakeUps.publishClientLogLevels = () => {}
  return () => Object.assign(wakeUps, saved)
}
