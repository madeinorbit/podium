/** The job that tells people about an agent's branch, by name (POD-9345): what scheduling it
 *  needs. The handler is `agent-branches-told.ts`. */
import type { SessionId } from '@podium/model'
import type { SessionStore } from '../../store'
import { type JobKindRef, NO_PAYLOAD } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'

/** One row per agent (key: its session): a burst of steps tells once. */
export const AGENT_BRANCH_TOLD: JobKindRef<undefined> = Object.freeze({
  kind: 'cloud.agent-branch-told',
  lane: 'worker',
  payload: NO_PAYLOAD,
})

/** Tell what is new about the agent's branch, in the caller's transaction. */
export async function scheduleBranchTold(
  store: SessionStore,
  sessionId: SessionId,
  againInMs?: number,
): Promise<void> {
  await scheduleJob(store.database, AGENT_BRANCH_TOLD, {
    workspaceId: store.workspaceId,
    key: againInMs === undefined ? sessionId : `${sessionId}:again`,
    payload: undefined,
    due: { delayMs: againInMs ?? 0 },
  })
}
