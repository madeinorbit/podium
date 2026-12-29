/**
 * AN ASSISTANT MAY REACH LESS THAN BEFORE: THE SCHEDULING HALF (POD-9278, POD-9292).
 *
 * Its replies are checked when they are handed to a machine (`reply-check.ts`). The machine then
 * holds a reply to a busy agent until the agent's next turn and asks nothing again. So the
 * transaction that takes reach away schedules this job, which takes back what the assistant may
 * no longer send (`recheck-job.ts`). This module imports no handler.
 *
 *  - The connection ended, was paused or lost projects or tasks in Settings, or its member was
 *    disabled: `ending.ts` and `service.ts` schedule.
 *
 * A task or a session that moves schedules nothing (POD-9313): what the assistant reaches is its
 * person's projects, and a reply not yet with a machine is checked where it goes now.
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
