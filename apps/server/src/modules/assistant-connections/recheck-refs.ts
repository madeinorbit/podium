/**
 * AN ASSISTANT'S CONNECTION ENDED OR LOST A REPOSITORY: THE SCHEDULING HALF (POD-9278).
 *
 * Its replies are checked when they are handed to a machine (`reply-check.ts`). The machine then
 * holds a reply to a busy agent until the agent's next turn and asks nothing again. So the
 * transaction that ends the connection or changes its repositories schedules this job, which
 * takes back what it may no longer send (`recheck-job.ts`). This module imports no handler.
 */
import type { AssistantConnectionId } from '@podium/model'
import { z } from 'zod'
import type { SessionStore } from '../../store'
import type { JobKindRef } from '../jobs/kinds'
import { scheduleJob } from '../jobs/schedule'

const ConnectionRecheckPayload = z.object({ connectionId: z.string().min(1).max(64) }).strict()
export type ConnectionRecheckPayload = z.infer<typeof ConnectionRecheckPayload>

/** One row per connection (key: its id): several changes in a row are one check. */
export const ASSISTANT_CONNECTION_RECHECK: JobKindRef<ConnectionRecheckPayload> = Object.freeze({
  kind: 'assistant-connections.recheck-replies',
  lane: 'worker',
  payload: ConnectionRecheckPayload,
})

/** Schedule it due now, in the caller's transaction. */
export async function scheduleReplyRecheck(
  store: SessionStore,
  id: AssistantConnectionId,
): Promise<void> {
  await scheduleJob(store.database, ASSISTANT_CONNECTION_RECHECK, {
    workspaceId: store.workspaceId,
    key: id,
    payload: { connectionId: id },
  })
}
