/**
 * THE STEERING PORT (POD-6316, design §2.4a): how `reply` acts on a task once
 * the connection guard has admitted it.
 *
 * Every operation here is ONE OF THE PERSON'S OWN PATHS, run as the connection's
 * member, and nothing else:
 *
 *  - {@link AssistantSteering.sendAsPerson} is the `mail.send` contract under the
 *    member's capability: the dispatch `sessions.sendText` makes for an offer
 *    click or a chat message (sessions/command-plane.ts `substrateSend`, bound in
 *    sessions/command-ctx.ts `mailSend`). The row is the person's (`fromKind:
 *    operator`), so delivery stamps `inputOrigin: 'controller'`
 *    (messages/service.ts `inputOriginOf`) and the inbox clears a standing offer
 *    on it (sessions/session-meta-ops.ts `prepareInboxSend`) [spec:SP-c7f1,
 *    POD-118]. The message ledger's own id makes a repeat a no-op (POD-4763).
 *  - {@link AssistantSteering.answerInteraction} is the web's
 *    `interactions.answer` handler (interactions/registry.ts), which answers
 *    through `InteractionService.answer` and `deliverAnswerToSession`.
 *  - {@link AssistantSteering.answerQuestion} is `issues.answerQuestion`, the
 *    Tray's answer, dispatched as the member and bound to the question `reply`
 *    validated: its asker and its time. The command refuses at apply when that
 *    question has been replaced or its asker is no longer on the task
 *    (POD-6329), so a session that re-homed outside the subtree after `reply`
 *    checked its seat is never answered.
 *
 * WHY THE MEMBER AND NOT THE CONNECTION. A connection is refused on the session
 * plane (POD-6313: inbox queueing, session control, spawn binding, handoff), and
 * mail it sends is agent mail, which never consumes an offer (POD-118). Queued
 * input is also re-authorized at drain (sessions/session-authz.ts
 * `authorizeQueuedInputAtApply`), which admits only a person, a job or an agent
 * SESSION. Teaching those boundaries about connections would widen all of them;
 * instead these three operations, and only these, run as the person the
 * connection acts for, after the tool has reached the task through the guard.
 * Nothing else in the assistant MCP holds the member's authority.
 *
 * EACH ONE IS FIRST A WRITE BY THE CONNECTION (POD-6328). Reaching the task is
 * a read, and a read is allowed outside the repo allowlist; steering it is not.
 * So every operation names its task and passes the connection guard's write
 * path on it ({@link AssistantSteeringDeps.issueCommands} `guardWrite`) before
 * the member's call: the subtree, the home issue, the member's current rights
 * and the current repo allowlist, the same decision `stop_task` gets. The
 * principal is resolved live for each request, so a repo removed from the
 * connection refuses the next reply.
 *
 * AND AGAIN WHEN A QUEUED SEND IS TYPED (POD-6337). A send to a busy session
 * waits for its next turn, and the person may revoke the connection or narrow
 * its repos meanwhile. So the send names the connection on its row (the
 * message's delegation ref, `connection:<id>`; the attribution stays the
 * person's), and {@link connectionSendAtApply} re-runs the same live checks
 * at every apply of that row: the connection resolved again, then the guard's
 * write on the task the row addresses. A refusal fails the message, untyped,
 * and its sender is told, as any queued send refused at apply is.
 */

import {
  asIssueId,
  asSessionId,
  type Capability,
  type IssueId,
  parseSpawnedBy,
  type SessionId,
} from '@podium/model'
import type { ConnectionCommandPrincipal, UserCommandPrincipal } from '../../command-principal'
import type { MessageRow } from '../../store'
import type { AssistantConnectionService } from '../assistant-connections/service'
import { INTERACTION_COMMANDS_TRPC } from '../interactions/registry'
import type { InteractionService } from '../interactions/service'
import type { IssueCaller } from '../issues/command-ctx'

/** Where a person's words go: one session (an offer's), or the task's issue. */
export type PersonSendTarget =
  | { kind: 'session'; sessionId: SessionId }
  | { kind: 'issue'; issueId: IssueId }

/** The `mail.send` answer, as far as reply reads it. */
export interface PersonSendOutcome {
  id: string
  ok: boolean
  disposition: string
  reason?: string
}

export type InteractionAnswerResult = { ok: true } | { ok: false; reason: string; detail?: string }

export interface AssistantSteering {
  /** The member's own message to a session or an issue (`mail.send`). */
  sendAsPerson(
    principal: ConnectionCommandPrincipal,
    input: { task: IssueId; to: PersonSendTarget; body: string; messageId?: string },
  ): Promise<PersonSendOutcome>
  /** Answer a pending interaction exactly as the web's answer does. */
  answerInteraction(
    principal: ConnectionCommandPrincipal,
    input: { task: IssueId; id: string; text: string },
  ): Promise<InteractionAnswerResult>
  /** `issues.answerQuestion` as the member: answer the task's needs-human
   *  question, the one asked by `askedBy` at `askedAt` and no other. */
  answerQuestion(
    principal: ConnectionCommandPrincipal,
    input: { task: IssueId; answer: string; askedBy: SessionId; askedAt: string },
  ): Promise<unknown>
}

export interface AssistantSteeringDeps {
  /** `MessageGate.dispatch`: the mail contracts under a capability. */
  messageGate: {
    dispatch(
      capability: Capability,
      overrideScope: boolean | undefined,
      proc: string,
      input: unknown,
      transport?: 'relay',
      opts?: { viaConnection?: ConnectionCommandPrincipal['connectionId'] },
    ): Promise<unknown | undefined>
  }
  interactions: Pick<InteractionService, 'answer'>
  issueCommands: {
    dispatch(caller: IssueCaller, router: string, proc: string, input: unknown): Promise<unknown>
    /** The guard's write decision on an issue, no command run (dispatcher.ts). */
    guardWrite(caller: IssueCaller, name: string, target: string): Promise<void>
  }
}

/** The person the connection acts for, with the rights resolved live for this call. */
function memberOf(principal: ConnectionCommandPrincipal): UserCommandPrincipal {
  return { kind: 'user', user: principal.onBehalfOf, capability: principal.memberCapability }
}

export function assistantSteering(deps: AssistantSteeringDeps): AssistantSteering {
  /** The connection's write on the task, decided before any member call. */
  const writeTask = async (principal: ConnectionCommandPrincipal, task: IssueId) =>
    await deps.issueCommands.guardWrite(
      { capability: principal.capability, principal },
      'reply',
      task,
    )
  return {
    async sendAsPerson(principal, input) {
      await writeTask(principal, input.task)
      const member = memberOf(principal)
      // The chat send's own shape (command-plane.ts substrateSend): next-turn,
      // and `wake` so a parked session is resumed (sendText upgrades its `wait`
      // to `wake` for a parked session; on a live one the two are the same).
      const outcome = (await deps.messageGate.dispatch(
        member.capability,
        false,
        'send',
        {
          to: input.to.kind === 'session' ? input.to.sessionId : input.to.issueId,
          body: input.body,
          urgency: 'next-turn',
          lifecycle: 'wake',
          ...(input.messageId ? { messageId: input.messageId } : {}),
        },
        'relay',
        // The row names the connection, so a queued send is re-checked at
        // delivery (connectionSendAtApply, POD-6337).
        { viaConnection: principal.connectionId },
      )) as PersonSendOutcome | undefined
      if (!outcome) throw new Error('mail sending is not available on this server')
      return outcome
    },

    async answerInteraction(principal, input) {
      await writeTask(principal, input.task)
      const outcome = (await INTERACTION_COMMANDS_TRPC.answer.handler(
        deps.interactions as InteractionService,
        { id: input.id, text: input.text },
      )) as InteractionAnswerResult
      return outcome
    },

    async answerQuestion(principal, input) {
      await writeTask(principal, input.task)
      const member = memberOf(principal)
      return await deps.issueCommands.dispatch(
        { capability: member.capability, principal: member },
        'issues',
        'answerQuestion',
        { id: input.task, answer: input.answer, askedBy: input.askedBy, askedAt: input.askedAt },
      )
    },
  }
}

export interface ConnectionSendAtApplyDeps {
  connections: Pick<AssistantConnectionService, 'resolvePrincipal'>
  issueCommands: Pick<AssistantSteeringDeps['issueCommands'], 'guardWrite'>
  /** The issue a session is on now, read at this apply. */
  sessionIssue(sessionId: SessionId): Promise<IssueId | undefined>
}

/**
 * The apply-time half of {@link AssistantSteering.sendAsPerson} (POD-6337),
 * wired as the mail policy's `delegationAtApply`: for a row sent through an
 * assistant connection, the connection's live checks again, at every apply.
 *
 * `undefined` for any other row. Otherwise the connection is resolved again
 * (revoked, member disabled, home issue closed refuse), and the guard's write
 * decides the task the row addresses NOW: the issue it names, or the issue its
 * session is on. That is the subtree, the home issue, the member's current
 * rights and the current repo allowlist, the decision `reply` got at send.
 */
export function connectionSendAtApply(
  deps: ConnectionSendAtApplyDeps,
): (
  message: Pick<MessageRow, 'delegationRef' | 'toKind' | 'toId'>,
) => Promise<{ ok: true } | { ok: false; reason: string } | undefined> {
  const refused = (why: string) =>
    ({ ok: false, reason: `refused: the assistant may no longer send this. ${why}` }) as const
  return async (message) => {
    const ref = parseSpawnedBy(message.delegationRef)
    if (ref?.kind !== 'connection') return undefined
    const resolved = await deps.connections.resolvePrincipal(ref.id)
    if (!resolved.ok) return refused(resolved.message)
    const task =
      message.toKind === 'issue' && message.toId
        ? asIssueId(message.toId)
        : message.toKind === 'session' && message.toId
          ? await deps.sessionIssue(asSessionId(message.toId))
          : undefined
    if (!task) return refused('The session it was sent to is no longer on a task.')
    try {
      await deps.issueCommands.guardWrite(
        { capability: resolved.principal.capability, principal: resolved.principal },
        'reply',
        task,
      )
    } catch (error) {
      return refused(error instanceof Error ? error.message : String(error))
    }
    return { ok: true }
  }
}
