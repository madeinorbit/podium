/**
 * PINNED ROUND TRIPS [POD-6992, POD-6958 design 2.11].
 *
 * The statement pins (`statement-count.ts`) hold how many statements an operation runs.
 * On hosted Postgres the cost is the round trips: the driver calls that wait for the
 * server, about 2.6 ms each. Pipelining (BEGIN with the first statement, the workspace
 * lock, batches, root writes) folds some statements together; the rest is one round trip
 * each. This pins that second number next to the first, with the same harness: one
 * operation at a small and a large data size, both the same count, equal to the pin.
 *
 * The count is the statement probe's round-trip model (`RoundTripObservation` in
 * `store/executor/statement-probe.ts`): the Postgres driver's pipelining applied to the
 * session calls the operation made. On a SQLite store it is what the operation would
 * cost on Postgres; `store/executor/round-trip-probe.pg.test.ts` holds the model equal
 * to the wire.
 */

import { expect } from 'vitest'
import {
  probeRoundTrips,
  probeStatements,
  type RoundTripObservation,
  type StatementProbeHolder,
} from '../store/executor/statement-probe'
import {
  describeGrowth,
  measureAtSizes,
  type PinnedStatementCount,
  pinnedCountFor,
  type ProbeTarget,
  type StatementPin,
  type StatementTally,
  tallyOf,
} from './statement-count'
import { testStoreEngine } from './pg-test-database'

/** What one operation cost in round trips, and in statements beside them. */
export interface RoundTripTally {
  readonly roundTrips: number
  readonly statements: number
  /** Round trips per call, so a failure names what waited. */
  readonly byCall: ReadonlyMap<string, number>
}

/** A round trip's line in a breakdown: the call, where it ran, and its first statement. */
export function describeTrip(trip: RoundTripObservation): string {
  const where = trip.root ? 'root' : (trip.lane ?? 'tx')
  const carried = trip.statements > 1 ? `[${trip.statements}]` : ''
  return `${trip.call}${carried} (${where})${trip.key === undefined ? '' : `: ${trip.key}`}`
}

/**
 * A round-trip probe and statement probe pair that tallies into the given arrays: for a
 * counter of its own, on a connection the fixture cannot hand over before the run (the
 * sync worker's read session).
 */
export function roundTripRecorder(): {
  readonly onTrip: (trip: RoundTripObservation) => void
  readonly onStatement: () => void
  tally(): RoundTripTally
} {
  const trips: string[] = []
  let statements = 0
  return {
    onTrip: (trip) => {
      trips.push(describeTrip(trip))
    },
    onStatement: () => {
      statements += 1
    },
    tally: () => ({ roundTrips: trips.length, statements, byCall: tallyOf(trips).byQuery }),
  }
}

/** Count the round trips and statements `fn` costs on `target`'s store. */
export async function countRoundTrips<T>(
  target: ProbeTarget,
  fn: () => T | Promise<T>,
  /** Round trips of background work the fixture cannot stop, matched by their line. */
  ignore?: RegExp,
): Promise<{ result: T } & RoundTripTally> {
  const trips: string[] = []
  let statements = 0
  const holder = target as StatementProbeHolder
  const detachTrips = probeRoundTrips(holder, (trip) => {
    const line = describeTrip(trip)
    if (ignore?.test(line)) return
    trips.push(line)
  })
  const detachStatements = probeStatements(holder, () => {
    statements += 1
  })
  let result: T
  try {
    result = await fn()
  } finally {
    detachTrips()
    detachStatements()
  }
  return { result, roundTrips: trips.length, statements, byCall: tallyOf(trips).byQuery }
}

/** A round-trip tally in the statement harness's shape, round trips in its count. */
function asTally(tally: RoundTripTally): StatementTally {
  return { statements: tally.roundTrips, byQuery: tally.byCall }
}

/**
 * Assert the operation costs `expected` round trips at both sizes. Fails with every call
 * and its count at both sizes, the growing ones marked `!`, as the statement pins do.
 */
export async function expectConstantRoundTrips<Fixture>(
  pin: StatementPin<Fixture>,
  expected: PinnedStatementCount,
  /** For a pin that counts on a connection of its own (`StatementPin.count`). */
  countOn?: (
    fixture: Fixture,
    run: () => unknown,
  ) => Promise<{ readonly result: unknown } & RoundTripTally>,
  /**
   * Background work a timer starts inside the window, which the fixture cannot stop, by
   * its round trip's line ({@link describeTrip}). Named at the pin, in review.
   */
  ignore?: RegExp,
): Promise<{ readonly small: StatementTally; readonly large: StatementTally }> {
  if (pin.count && !countOn) {
    throw new Error(
      `${pin.name}: a pin that counts on a connection of its own needs its round-trip counter`,
    )
  }
  const counts = await measureAtSizes({
    ...pin,
    count: async (fixture, run) => {
      const counted = countOn
        ? await countOn(fixture, run)
        : await countRoundTrips(pin.target(fixture), run, ignore)
      if (process.env.PODIUM_ROUND_TRIP_REPORT === '1') {
        console.log(
          `ROUND-TRIP-SAMPLE ${JSON.stringify({ name: pin.name, roundTrips: counted.roundTrips, statements: counted.statements, byCall: Object.fromEntries(counted.byCall) })}`,
        )
      }
      return { result: counted.result, ...asTally(counted) }
    },
  })
  const [smallSize, largeSize] = pin.sizes ?? [5, 200]
  const detail = describeGrowth(counts.small, counts.large)
  const pinned = pinnedCountFor(expected, testStoreEngine())
  // For the hosted round-trip report (docs/measurements/pod-6958-hosted-round-trips.md):
  // the calls by kind, when asked for.
  if (process.env.PODIUM_ROUND_TRIP_REPORT === '1') {
    const byKind: Record<string, number> = {}
    for (const [line, n] of counts.small.byQuery) {
      const kind = line.slice(0, line.indexOf(':') > 0 ? line.indexOf(':') : line.length)
      byKind[kind] = (byKind[kind] ?? 0) + n
    }
    console.log(
      `ROUND-TRIP-REPORT ${JSON.stringify({ name: pin.name, roundTrips: counts.small.statements, byKind })}`,
    )
  }
  expect(
    counts.large.statements,
    `${pin.name}: ${counts.small.statements} round trips at ${smallSize} rows, ${counts.large.statements} at ${largeSize}\n${detail}`,
  ).toBe(counts.small.statements)
  expect(
    counts.small.statements,
    `${pin.name}: pinned at ${pinned} round trips, made ${counts.small.statements}\n${detail}`,
  ).toBe(pinned)
  return counts
}
