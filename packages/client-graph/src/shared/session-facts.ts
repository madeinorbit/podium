import type { SessionView } from '@podium/client-core/session-values'
import {
  agentActivityAt,
  CONFIRMED_AGENT_ACTIVITY_MAX_AGE_MS,
  isAgentComputing,
} from '@podium/model/browser'

/** A session's execution evidence expires independently of any view or tick. */
export function computingDeadlineOf(row: SessionView | undefined): number | undefined {
  if (!row || row.status !== 'live' || !isAgentComputing(row)) return undefined
  const activity = agentActivityAt(row)
  return activity === undefined ? undefined : activity + CONFIRMED_AGENT_ACTIVITY_MAX_AGE_MS
}
