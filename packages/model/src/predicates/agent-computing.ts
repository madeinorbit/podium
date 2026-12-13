/**
 * "Is this agent computing RIGHT NOW?" — the fleet-wide counter's predicate.
 *
 * `agentState.phase` alone does not answer it. The phase is the last thing the
 * harness *observed*, and it deliberately outlives the process: `onExit` keeps
 * the final turn diagnosis so a dead session stays inspectable, and hibernation
 * keeps the phase so a parked "needs input" still reads amber. So a session that
 * exited mid-turn, or was parked while working, keeps `phase: 'working'`
 * forever. Counting raw phase gives a number that only ever ratchets up — every
 * agent that ever died mid-turn is still "working" hours later (POD-730).
 *
 * Liveness is therefore part of the question, not a caller's afterthought.
 * Structural shape on purpose (model is the L0 zero-dep root) so the server's
 * `Session` class and the client's `SessionMeta` can both be passed straight in.
 * Whether the session is reconnecting is the reader's derived condition
 * (`isSessionReconnecting`), passed in as `reconnecting`.
 */

/** The minimal row shape the computing predicate reads. */
export interface AgentComputingFields {
  status: 'starting' | 'live' | 'hibernated' | 'exited'
  /**
   * The machine's daemon link is down right now ({@link isSessionReconnecting}).
   * A condition the reader derives, never a stored status (ADR 12 D1).
   */
  reconnecting?: boolean | undefined
  archived?: boolean
  lastActiveAt?: string | undefined
  agentState?:
    | {
        phase: string
        since?: string | undefined
      }
    | undefined
}

/** A silent working phase stops being evidence after this long. */
export const CONFIRMED_AGENT_ACTIVITY_MAX_AGE_MS = 15 * 60 * 1_000

/**
 * The time a working phase is confirmed from (POD-8052): the newest of the phase's start
 * (`agentState.since`), the session's last activity (`lastActiveAt`, which the machine moves
 * on every runtime event and while it observes the agent working) and, when the reader has one,
 * the fine activity time of the session's activity reading (`readingActivityAt`, POD-8049: the
 * last value, live or last known). `undefined` when none parses. An absent or unknown reading
 * only leaves the record's times to judge from. The one rule of {@link isAgentConfirmedComputing}
 * and of every reader that needs the moment the confirmation runs out.
 */
export function agentActivityAt(
  row: Pick<AgentComputingFields, 'agentState' | 'lastActiveAt'>,
  readingActivityAt?: string | null,
): number | undefined {
  const times = [row.agentState?.since, row.lastActiveAt, readingActivityAt]
    .map((stamp) => Date.parse(stamp ?? ''))
    .filter(Number.isFinite)
  return times.length > 0 ? Math.max(...times) : undefined
}

/**
 * True only for a session whose process is still around AND whose harness is
 * mid-computation. `compacting` counts: the harness is still burning tokens,
 * just about its own context — the same reading `sessionDotTone` takes.
 *
 * A reconnecting session counts as alive: the daemon link dropped, not the agent.
 */
export function isAgentComputing(row: AgentComputingFields): boolean {
  if (row.status === 'exited' || row.status === 'hibernated') return false
  if (row.archived) return false
  const phase = row.agentState?.phase
  return phase === 'working' || phase === 'compacting'
}

/**
 * True only when Podium can currently confirm the process and harness state.
 *
 * `isAgentComputing` deliberately treats a reconnecting session as alive for guards
 * that must not interrupt a turn during a short daemon outage. A fleet counter
 * has the opposite burden of proof: once the daemon link is gone, Podium no
 * longer knows that the preserved working phase still describes the process.
 * Counting that row until some later lifecycle event arrives turns an outage
 * into an ever-growing "agents working" headline.
 *
 * `readingActivityAt` is the last value of the session's activity reading (POD-8049), so a
 * silently working agent whose record time stands still stays confirmed while its machine keeps
 * reporting.
 */
export function isAgentConfirmedComputing(
  row: AgentComputingFields,
  nowMs: number,
  readingActivityAt?: string | null,
): boolean {
  if (row.status !== 'live' || row.reconnecting) return false
  if (!isAgentComputing(row)) return false
  const activityAt = agentActivityAt(row, readingActivityAt)
  return activityAt !== undefined && nowMs - activityAt <= CONFIRMED_AGENT_ACTIVITY_MAX_AGE_MS
}
