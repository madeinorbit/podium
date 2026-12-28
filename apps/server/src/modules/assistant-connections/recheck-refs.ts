/**
 * AN ASSISTANT MAY REACH LESS THAN BEFORE: THE SCHEDULING HALF (POD-9278, POD-9292).
 *
 * Its replies are checked when they are handed to a machine (`reply-check.ts`). The machine then
 * holds a reply to a busy agent until the agent's next turn and asks nothing again. So the
 * transaction that takes reach away schedules this job, which takes back what the assistant may
 * no longer send (`recheck-job.ts`). This module imports no handler.
 *
 *  - The connection ended, its member was disabled, or its repositories changed: `ending.ts` and
 *    `service.ts` schedule.
 *  - Its home issue was closed, archived or deleted, a task got another parent, or a session
 *    another task: the issue and session stores call {@link recheckRepliesAfter} from the write
 *    every such change goes through, whoever makes it. Without a connection that is one indexed
 *    read. It names whom to ask again and decides nothing: a move inside the home issue's tree
 *    is one more check that finds nothing.
 */
import type { AssistantConnectionId, IssueId, SessionId } from '@podium/model'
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

/** A committed change of the tasks that may take reach away from an assistant. */
export type TaskReachChange =
  /** Closed, archived or deleted: an assistant whose home it is pauses. */
  | { readonly kind: 'paused'; readonly issue: IssueId }
  /** A task left this parent, with everything under it. */
  | { readonly kind: 'left-parent'; readonly parent: IssueId }
  /** A session is about to leave the task its row still names. */
  | { readonly kind: 'session-leaving'; readonly session: SessionId }

/** In the change's own transaction: schedule the check of every live connection it may touch. */
export async function recheckRepliesAfter(
  store: SessionStore,
  change: TaskReachChange,
): Promise<void> {
  const rows = store.assistantConnections
  const connections =
    change.kind === 'paused'
      ? await rows.liveOfHome(change.issue)
      : change.kind === 'left-parent'
        ? await rows.liveAboveIssue(change.parent)
        : await rows.liveAboveSession(change.session)
  for (const id of connections) await scheduleReplyRecheck(store, id)
}
