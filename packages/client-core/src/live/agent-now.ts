/**
 * WHAT A SESSION'S AGENT DOES NOW (POD-9385, POD-9450): the one join of the two places that say
 * it, and the only reader of the activity feed's agent state in the client apps. While the
 * session runs the feed's entry answers, live or as last heard; once it stopped its record does.
 * The status of the record decides which, so a reader never has to choose:
 *
 * - Running with no entry (the app opened before the feed answered, and kept nothing): no state.
 *   It then reads Unknown, or Needs you while a request is open, never Idle.
 * - Starting: only a live entry speaks. A kept one is about the run before.
 * - Stopped: an entry or a kept value is about a run that ended, and is not read.
 */
import { type AgentState, agentStateOfLive } from '@podium/model'
import { lastValue, type Reading, type SessionFeedActivity } from './live-store'

export interface AgentNow {
  /** Undefined: nothing is known of what it does. */
  readonly state: AgentState | undefined
  /** It is current: from a feed that is held, about a machine the server has a link to. */
  readonly live: boolean
}

/** The record's side of the join: its status, and how its agent stood at the stop
 *  (`agentStateAtStop`). */
export interface AgentNowRecord {
  readonly status?: string | null
  readonly agentState?: AgentState | null
}

export function agentNowOf(
  record: AgentNowRecord,
  reading: Reading<SessionFeedActivity> | undefined,
): AgentNow {
  const { status } = record
  if (status !== 'live' && status !== 'starting')
    return { state: record.agentState ?? undefined, live: false }
  const live = reading?.known === true
  const agent = status === 'live' || live ? lastValue(reading)?.agent : undefined
  return { state: agent ? agentStateOfLive(agent) : undefined, live }
}
