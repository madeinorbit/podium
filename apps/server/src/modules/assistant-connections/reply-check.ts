/**
 * AN ASSISTANT'S REPLY, CHECKED AGAIN WHEN IT IS DELIVERED (POD-9278).
 *
 * A reply goes out on the member's own paths, as a message or as an answer to a question. Both
 * can wait: for the agent's next turn, for a machine that is offline. The member may revoke the
 * assistant or take a repository off its list meanwhile, so what a reply stored names its
 * connection, and each of these asks this check before it goes further:
 *
 *  - every apply of a message whose `delegation_ref` is `connection:<id>` (the mail policy's
 *    `connectionAtApply`): the send's own attempt, the delivery job, and the hand-over of the
 *    queued row to the machine;
 *  - the hand-over of a `session.answer` command that names a connection (`answer-command.ts`);
 *  - the job that withdraws what a machine already holds, after a revoke, a narrowed
 *    repository list, a paused home issue, a move out of its tree or the end of its member's
 *    access (`recheck-job.ts`).
 *
 * The decision is the one `reply` got when it was sent: the connection resolved now, then its
 * guard's write on the task as it stands now. For a session, that is the task it sits on. A
 * reply to a task that was handed to a session is asked about both: that session types it.
 *
 * A check that cannot read the memberships now throws (`MembershipUnavailable`), which is no
 * refusal: the message and the answer keep waiting, and the job runs again.
 */
import {
  type AssistantConnectionId,
  asIssueId,
  asSessionId,
  type IssueId,
  isMessageHandedOn,
  type SessionId,
} from '@podium/model'
import { TRPCError } from '@trpc/server'
import { connectionOfActor } from '../../command-principal'
import type { MessageRow, SessionStore } from '../../store'
import { commandAccess } from '../issues/command-ctx'
import type { IssueTrackerCapabilities } from '../issues/service'
import { guardConnectionReply } from './guard'
import type { AssistantConnectionService } from './service'

export type ReplyDecision = { readonly ok: true } | { readonly ok: false; readonly reason: string }

/** Where a reply goes: the task itself, or one session on it. */
export type ReplyTarget =
  | { readonly kind: 'issue'; readonly id: IssueId }
  | { readonly kind: 'session'; readonly id: SessionId }

/** May what this connection sent to `target` still be delivered? */
export type ConnectionReplyCheck = (
  connection: AssistantConnectionId,
  target: ReplyTarget,
) => Promise<ReplyDecision>

export interface ConnectionReplyParts {
  readonly connections: Pick<AssistantConnectionService, 'resolvePrincipal'>
  readonly issues: IssueTrackerCapabilities
  readonly store: Pick<SessionStore, 'sessions'>
}

const refused = (why: string): ReplyDecision => ({
  ok: false,
  reason: `the assistant may no longer send this. ${why}`,
})

/** The task a session sits on now, from its row. */
export async function taskOfSession(
  store: Pick<SessionStore, 'sessions'>,
  sessionId: SessionId,
): Promise<IssueId | undefined> {
  const row = await store.sessions.getSession(sessionId)
  return row === undefined || row.deletedAt ? undefined : (row.issueId ?? undefined)
}

export function connectionReplyCheck(parts: ConnectionReplyParts): ConnectionReplyCheck {
  return async (connection, target) => {
    const resolved = await parts.connections.resolvePrincipal(connection)
    if (!resolved.ok) return refused(resolved.message)
    const task = target.kind === 'issue' ? target.id : await taskOfSession(parts.store, target.id)
    if (task === undefined) return refused('The session it was sent to is no longer on a task.')
    try {
      await guardConnectionReply(resolved.principal, commandAccess(parts.issues), task)
    } catch (error) {
      // Only the guard's own refusal is an answer; a failed read is tried again.
      if (error instanceof TRPCError) return refused(error.message)
      throw error
    }
    return { ok: true }
  }
}

/** The check of a stored message; `undefined` when no connection sent it. */
export async function replyMessageDecision(
  check: ConnectionReplyCheck,
  message: Pick<MessageRow, 'delegationRef' | 'toKind' | 'toId' | 'deliveryStatus' | 'deliveredTo'>,
): Promise<ReplyDecision | undefined> {
  const connection = connectionOfActor(message.delegationRef)
  if (connection === undefined) return undefined
  if (message.toKind === 'issue' && message.toId) {
    const task = await check(connection, { kind: 'issue', id: asIssueId(message.toId) })
    if (!task.ok || !message.deliveredTo || !isMessageHandedOn(message.deliveryStatus)) return task
    // The session it was handed to may have moved to another task since (POD-9292).
    return await check(connection, { kind: 'session', id: asSessionId(message.deliveredTo) })
  }
  if (message.toKind === 'session' && message.toId) {
    return await check(connection, { kind: 'session', id: asSessionId(message.toId) })
  }
  return refused('It names no task.')
}
