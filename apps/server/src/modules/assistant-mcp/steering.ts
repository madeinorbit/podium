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
 */

import type { Capability, IssueId, SessionId } from '@podium/model'
import type { ConnectionCommandPrincipal, UserCommandPrincipal } from '../../command-principal'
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
