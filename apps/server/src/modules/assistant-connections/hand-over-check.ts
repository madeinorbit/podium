/**
 * WHAT AN ASSISTANT ASKED OF A MACHINE, CHECKED AGAIN AS THE MACHINE IS HANDED IT (POD-9278,
 * POD-9320).
 *
 * A command can wait long for a machine that is offline, and the person may revoke or pause the
 * assistant, or take the project off its list, meanwhile. A kind an assistant can cause stores the
 * connection in its body, and its `prepare` asks here before the body is sent: an answer
 * (`interactions/answer-command.ts`) and a merge (`issues/issue-git-commands.ts`). The decision is
 * `reply-check.ts`'s: the connection resolved now, then its guard's write on the task.
 */
import type { AssistantConnectionId } from '@podium/model'
import type { SessionStore } from '../../store'
import { MembershipUnavailable } from '../../store/users'
import { PrepareLater } from '../machine-commands'
import type { ConnectionReplyCheck, ReplyDecision, ReplyTarget } from './reply-check'

const replyChecks = new WeakMap<SessionStore, ConnectionReplyCheck>()

/** The check for `store`'s hand-overs in this process. */
export function bindReplyCheck(store: SessionStore, check: ConnectionReplyCheck): void {
  replyChecks.set(store, check)
}

/** May the machine still be handed this? Throws `PrepareLater` while nobody can tell. */
export async function connectionAtHandOver(
  store: SessionStore,
  connection: AssistantConnectionId,
  target: ReplyTarget,
): Promise<ReplyDecision> {
  const check = replyChecks.get(store)
  if (!check) throw new Error('this process holds no assistant check for the workspace')
  return await check(connection, target).catch((error: unknown) => {
    // No answer is no refusal (POD-9295): the command waits and is asked about again.
    if (error instanceof MembershipUnavailable) throw new PrepareLater({ cause: error })
    throw error
  })
}
