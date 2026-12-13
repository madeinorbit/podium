import type { SessionView } from '@podium/client-core/session-values'
import {
  agentActivityAt,
  CONFIRMED_AGENT_ACTIVITY_MAX_AGE_MS,
  isAgentComputing,
} from '@podium/model/browser'

/**
 * A session's execution evidence expires independently of any view or tick. `readingActivityAt`
 * is the last value of its activity reading (POD-8049); absent or unknown, the record's times.
 */
export function computingDeadlineOf(
  row: SessionView | undefined,
  readingActivityAt?: string | null,
): number | undefined {
  if (!row || row.status !== 'live' || !isAgentComputing(row)) return undefined
  const activity = agentActivityAt(row, readingActivityAt)
  return activity === undefined ? undefined : activity + CONFIRMED_AGENT_ACTIVITY_MAX_AGE_MS
}
