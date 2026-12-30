/**
 * The turn rules of the OLD agent state ({@link AgentRuntimeState}), for the daemon's own detection,
 * which still folds its events into that form. Every other reader asks `turnOpen` of an
 * `AgentState`. Goes with the old detection.
 */
import { type AgentState, turnOpen } from '../entities/agent-state'
import type { AgentRuntimeState } from '../entities/session'

/**
 * IS A TURN OPEN in this state (POD-6397)? Working, waiting on the user inside
 * a turn (a permission prompt, a question), or compacting in the middle of one.
 * `unknown` is not an answer either way and reads as open, so a lost channel
 * never ends a turn nobody saw end.
 */
export function isTurnOpen(state: AgentRuntimeState | null | undefined): boolean {
  if (!state) return false
  switch (state.phase) {
    case 'working':
    case 'needs_user':
    case 'unknown':
      return true
    case 'compacting':
      return (
        state.compactingFrom === undefined ||
        state.compactingFrom.phase === 'working' ||
        state.compactingFrom.phase === 'needs_user'
      )
    case 'idle':
    case 'errored':
    case 'ended':
      return false
  }
}

/**
 * A turn starts on the edge from no open turn into working or a wait. From
 * `unknown` it starts only when no turn was ever seen (a fresh session): after
 * a lost channel nobody can say whether a new turn began, so the marker stays.
 */
function opensTurn(prev: AgentRuntimeState | undefined, next: AgentRuntimeState): boolean {
  if (next.phase === 'unknown' || !isTurnOpen(next)) return false
  if (prev === undefined || !isTurnOpen(prev)) return true
  return prev.phase === 'unknown' && prev.turnStartedAt === undefined
}

/**
 * STAMP THE TURN MARKER on a state the daemon reported (POD-6397). A state
 * that opens a turn gets its own `since`; every other state keeps the marker of
 * the turn before it, so "turn T, now idle" stays nameable. Returns `next`
 * itself when the marker is already right.
 */
export function withTurnMarker<S extends AgentRuntimeState>(prev: S | undefined, next: S): S {
  const marker = opensTurn(prev, next) ? next.since : prev?.turnStartedAt
  if (marker === next.turnStartedAt) return next
  if (marker === undefined) {
    const { turnStartedAt: _dropped, ...rest } = next
    return rest as S
  }
  return { ...next, turnStartedAt: marker }
}

/**
 * HAS THE NAMED TURN ENDED (POD-6397)? Yes when a later turn has opened since,
 * or when no turn is open now. `turn` absent names whatever turn runs now. A turn
 * is named by a moment: a client reads it from the activity feed, whose times have
 * one spelling, so the moments are compared and not the texts (POD-9450).
 */
export function hasTurnEnded(
  state: AgentState | AgentRuntimeState | null | undefined,
  turn: string | undefined,
): boolean {
  if (!state || !('state' in state ? turnOpen(state) : isTurnOpen(state))) return true
  const now = state.turnStartedAt
  return (
    turn !== undefined && now !== undefined && now !== turn && Date.parse(now) !== Date.parse(turn)
  )
}
