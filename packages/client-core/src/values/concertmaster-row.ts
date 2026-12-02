/**
 * THE CONCERTMASTER'S MURMUR AT ROW SCALE (POD-7705): what a Concertmaster is
 * doing, for its sidebar row, from its session's state alone.
 *
 * The chat's murmur (`ConcertmasterMurmur`) also reads the call in flight from
 * the transcript and the labeller's label. A row must not: a column of rows
 * would load a transcript and hold a label topic each. So the row asks only
 * what the session record already says (its status, the agent's phase, an
 * offer, helpers still running) and speaks in the same fixed phrases; while
 * the agent computes it says "Working on it" rather than the precise call.
 */
import type { SessionView } from '../session-values'
import { type Murmur, murmurOf, murmurStateOf } from './concertmaster-murmur'
import { chatActivity } from './session-status'

/** The session facts the row's murmur reads: stored fields only, never `busy`
 *  (a live reading) and never the transcript. */
export type ConcertmasterRowSession = Pick<
  SessionView,
  | 'status'
  | 'queuedMessageCount'
  | 'desired'
  | 'revision'
  | 'lifecycleFailure'
  | 'spawnFailure'
  | 'agentState'
  | 'offer'
>

/** The murmur a Concertmaster's row shows, or null when it has nothing to say (idle). */
export function concertmasterRowMurmur(session: ConcertmasterRowSession): Murmur | null {
  const state = murmurStateOf({
    // Read field by field: the session may be a model whose fields are getters.
    activity: chatActivity(
      {
        status: session.status,
        queuedMessageCount: session.queuedMessageCount,
        desired: session.desired,
        revision: session.revision,
        lifecycleFailure: session.lifecycleFailure,
        spawnFailure: session.spawnFailure,
        agentState: session.agentState,
        offer: session.offer,
        busy: undefined,
      },
      false,
    ),
    status: session.status ?? undefined,
    phase: session.agentState?.phase,
    awaitingHelpers: session.agentState?.awaitingSubagents,
  })
  return murmurOf(state)
}

/** The row's words for open asks: "1 thing needs you", "2 things need you". */
export function concertmasterAskWords(count: number): string {
  return count === 1 ? '1 thing needs you' : `${count} things need you`
}
