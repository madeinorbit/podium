/**
 * THE PERF QUERY — `snapshot`.
 *
 * A table rather than a read contract: a `visibility` class describes what a
 * command WRITES and a read writes nothing. See `modules/workflows/queries.ts`.
 */

import type { TransportTag } from '@podium/commands'
import type { ClientSwitchTrace, PerfSnapshot } from '@podium/protocol'
import { z } from 'zod'
import { workspaceWriteMetrics } from '../../store/executor/workspace-write-metrics'
import type { DerivedQueryOptions, SessionReach } from '../derived-family'
import { answeredBy, type PerfState } from './commands'

const SERVED_ON: readonly TransportTag[] = ['trpc']

export interface PerfQuery<In extends z.ZodTypeAny, Out> {
  readonly input: In
  readonly exposure: readonly TransportTag[]
  readonly run: (state: PerfState, input: z.infer<In>, options: DerivedQueryOptions) => Out
}

const query = <In extends z.ZodTypeAny, Out>(
  input: In,
  run: (state: PerfState, input: z.infer<In>, options: DerivedQueryOptions) => Out,
): PerfQuery<In, Out> => ({ input, exposure: SERVED_ON, run })

/** `.passthrough()` rather than a strict empty object: the shipped procedure had
 *  no `.input(…)` and accepted anything, and newly refusing extra keys would be a
 *  wire change wearing a tidy-up's clothes. */
const noInput = z.object({}).passthrough().optional()

/**
 * The whole snapshot, before any trace is cut to the caller's sessions: rolling server-side
 * timings — every rpc via the trpc.ts middleware, plus the named internal phases and the client
 * switch-trace ring [POD-701], and what the event loops did while all of that was measured
 * (loop design §7.2).
 */
export function perfSnapshot(state: PerfState): PerfSnapshot {
  // COMPOSED HERE, not in the PerfRegistry, and that is deliberate. The
  // registry is a hot-path recorder with no dependency beyond the wire types
  // — it does not own the accounting handle and must not learn about the hosts
  // service to reach the fleet's minutes. This query is the one place that
  // already sees both halves of the answer.
  const accounting = state.loopAccounting?.snapshot()
  return {
    // Every number below is THIS process's (POD-8164): the answer names it.
    ...answeredBy(state),
    ...state.perf.snapshotForWorkspace(state.workspaceId, !state.hosted),
    workspaceWrites: workspaceWriteMetrics.snapshot(state.workspaceId),
    // ABSENT, not empty, when nothing is accounting: at level `off` no timer
    // runs and no ring exists, so there is no measurement to report and a
    // zeroed section would claim an idle loop nobody looked at.
    ...(accounting
      ? {
          loop: {
            level: accounting.level,
            ...(state.hosted
              ? {}
              : { server: { windows: accounting.windows, minutes: accounting.minutes } }),
            daemons: state.loopMinutes(),
          },
        }
      : {}),
  }
}

/**
 * A SWITCH TRACE IS ABOUT ONE SESSION, AND SESSIONS ARE PRIVATE (POD-8700). Every trace names
 * the session it switched to, with its task and counters such as its transcript's size, and
 * the rings hold every member's. So a snapshot carries only the traces of sessions the caller
 * may reach, in the workspace ring and in every principal's slice; the timings stay.
 */
export async function withReachableSwitches(
  snapshot: PerfSnapshot,
  reach: Pick<SessionReach, 'reachable'>,
): Promise<PerfSnapshot> {
  const slices = Object.entries(snapshot.byPrincipal)
  const reachable = await reach.reachable([
    ...snapshot.clientSwitches.map((trace) => trace.sessionId),
    ...slices.flatMap(([, slice]) => slice.clientSwitches.map((trace) => trace.sessionId)),
  ])
  const mine = (traces: readonly ClientSwitchTrace[]): ClientSwitchTrace[] =>
    traces.filter((trace) => reachable.has(trace.sessionId))
  return {
    ...snapshot,
    clientSwitches: mine(snapshot.clientSwitches),
    byPrincipal: Object.fromEntries(
      slices.map(([key, slice]) => [key, { ...slice, clientSwitches: mine(slice.clientSwitches) }]),
    ),
  }
}

export const PERF_QUERIES = {
  /** {@link perfSnapshot}, with only the switch traces of the caller's own sessions. */
  snapshot: query(
    noInput,
    async (state, _input, { reach }): Promise<PerfSnapshot> =>
      await withReachableSwitches(perfSnapshot(state), reach),
  ),
} as const

export type PerfQueryName = keyof typeof PERF_QUERIES

export const isPerfQuery = (proc: string): proc is PerfQueryName =>
  Object.hasOwn(PERF_QUERIES, proc)

export function isPerfQueryExposedOn(proc: string, transport: TransportTag): boolean {
  if (!isPerfQuery(proc)) return false
  return PERF_QUERIES[proc].exposure.includes(transport)
}
