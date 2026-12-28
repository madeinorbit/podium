// LEGACY(remove-after: 2027-03): connections made before POD-9313 filed their tasks under a home issue; removing it needs every home retired, and a contract step for the two home columns.
/**
 * THE HOME ISSUE A CONNECTION USED TO HAVE: what it still decides until the job lifts it
 * (`legacy-home-job.ts`, POD-9313). This module imports no handler.
 */
import { isIssueClosed } from '@podium/model'
import type { SessionStore } from '../../store'
import type { AssistantConnectionRecord } from '../../store/assistant-connections'
import { type JobKindRef, NO_PAYLOAD } from '../jobs/kinds'

/** One row per workspace (key: empty). Scheduled by a migration and an import only. */
export const LIFT_HOME_TASKS: JobKindRef<undefined> = Object.freeze({
  kind: 'assistant-connections.lift-home-tasks',
  lane: 'worker',
  payload: NO_PAYLOAD,
})

/** Does the home issue of a connection not lifted yet pause it: closed, archived or gone? */
export async function legacyHomePauses(
  store: Pick<SessionStore, 'issues'>,
  connection: Pick<AssistantConnectionRecord, 'legacyHome'>,
): Promise<boolean> {
  if (connection.legacyHome === null) return false
  const home = await store.issues.getIssue(connection.legacyHome)
  return !home || home.deletedAt != null || home.archived || isIssueClosed(home)
}
