import type { SessionModel } from '@podium/client-graph/models'

/** A stable identity for one arrival of an error, or null outside one. */
export function agentErrorKey({ agentNow }: Pick<SessionModel, 'agentNow'>): string | null {
  const { state } = agentNow
  return state?.state === 'error' ? `${state.since}:${state.error?.class ?? 'unknown'}` : null
}

/**
 * Background agent state must not vibrate the phone without a user action.
 * Visible attention state and future notification policy own that feedback.
 */
export function AgentOutcomeHaptics() {
  return null
}
