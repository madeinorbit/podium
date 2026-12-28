/**
 * AN ASSISTANT CONNECTION ENDED: THE SCHEDULING HALF (POD-9275).
 *
 * The transaction that ends the row schedules this job, so the platform hears of every end even
 * if the process dies right after the commit. The end itself already refuses every later call;
 * the job is the second step, in which the platform deletes the refresh tokens
 * (`ended-job.ts`). This module imports no handler.
 */
import type { AssistantConnectionId } from '@podium/model'
import { z } from 'zod'
import type { SessionStore } from '../../store'
import type { JobKindRef } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'

export const ConnectionEndedPayload = z.object({ connectionId: z.string().min(1).max(64) }).strict()
export type ConnectionEndedPayload = z.infer<typeof ConnectionEndedPayload>

/** One row per connection (key: its id), which ends once. */
export const ASSISTANT_CONNECTION_ENDED: JobKindRef<ConnectionEndedPayload> = Object.freeze({
  kind: 'assistant-connections.ended',
  lane: 'worker',
  payload: ConnectionEndedPayload,
})

/** Schedule it due now, in the caller's transaction. */
export async function scheduleConnectionEnded(
  store: SessionStore,
  id: AssistantConnectionId,
): Promise<void> {
  await scheduleJob(store.database, ASSISTANT_CONNECTION_ENDED, {
    workspaceId: store.workspaceId,
    key: id,
    payload: { connectionId: id },
  })
}
