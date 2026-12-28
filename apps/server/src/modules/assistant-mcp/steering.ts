/**
 * THE STEERING PORT (POD-9278): how `reply` acts on a task once the connection reached it.
 *
 * Each operation is ONE OF THE PERSON'S OWN PATHS and nothing else:
 *
 *  - {@link AssistantSteering.sendAsPerson} is `mail.send` as the member, on the sync write entry
 *    point: what an offer click or a chat message stores. The row is the person's (`fromKind:
 *    operator`), so the agent gets it as their turn and a standing offer clears (POD-118). The
 *    message's own id makes a repeat a no-op (POD-4763).
 *  - {@link AssistantSteering.answerInteraction} and {@link AssistantSteering.answerQuestion} are
 *    `session.answer` records (`interactions/answer-effect.ts`), as the web's answer and the
 *    Tray's are: saved, then run by the process that can deliver them.
 *
 * WHY THE MEMBER. A connection may not send mail or type into a session (POD-9275), and what an
 * agent sends never consumes an offer. The words are the person's; the connection carried them.
 *
 * EACH ONE IS FIRST A WRITE BY THE CONNECTION (POD-6328). Reaching the task is a read, which the
 * repository list does not bound; steering it is not. So the connection's guard decides the
 * write on the task before the member acts: the assistant's reach, the member's rights and
 * the repository list as they are now, the decision `stop_task` gets.
 *
 * AND AGAIN WHEN IT IS DELIVERED (POD-6337, POD-6339). Everything stored here names the
 * connection: the message by its delegation ref ({@link memberVia}), the answer by its record's
 * actor. `assistant-connections/reply-check.ts` says who asks again, and when.
 *
 * NO SESSION OBJECT and nothing kept: rows are written and read, in whichever api process serves
 * the call.
 */
import type { IssueId, SessionId } from '@podium/model'
import type { InteractionAnswerOutcome } from '@podium/protocol'
import type { ApiServices } from '../../api-services'
import { type ConnectionCommandPrincipal, memberVia } from '../../command-principal'
import { guardConnectionReply } from '../assistant-connections/guard'
import {
  type AnswerSettled,
  answerThroughEffect,
  settledResult,
} from '../interactions/answer-submit'
import { commandAccess } from '../issues/command-ctx'
import { answerAsBefore, mailWriteError, submitMailWrite } from '../messages/sync-write'

/** Where a person's words go: one session (an offer's), or the task's issue. */
export type PersonSendTarget =
  | { readonly kind: 'session'; readonly sessionId: SessionId }
  | { readonly kind: 'issue'; readonly issueId: IssueId }

/** The `mail.send` answer, as far as reply reads it. */
export interface PersonSendOutcome {
  readonly id: string
  readonly disposition: string
  readonly reason?: string
}

export type AnswerOutcome =
  | { readonly ok: true; readonly ordered?: boolean }
  | { readonly ok: false; readonly reason: string; readonly detail?: string }

export interface AssistantSteering {
  /** The member's own message to a session or an issue (`mail.send`). */
  sendAsPerson(input: {
    readonly task: IssueId
    readonly to: PersonSendTarget
    readonly body: string
    /** Stop the turn that runs and read this at once; absent: its next turn. */
    readonly now?: boolean
    readonly messageId?: string
  }): Promise<PersonSendOutcome>
  /** Answer one pending interaction of a session on the task. */
  answerInteraction(input: {
    readonly task: IssueId
    readonly sessionId: SessionId
    readonly id: string
    readonly text: string
  }): Promise<AnswerOutcome>
  /** Answer the task's needs-human question: the one `askedBy` asked at `askedAt`, no other. */
  answerQuestion(input: {
    readonly task: IssueId
    readonly answer: string
    readonly askedBy: SessionId
    readonly askedAt: string
  }): Promise<AnswerOutcome>
}

/** The api services steering takes; every api process has them. */
export type SteeringServices = Pick<
  ApiServices,
  'issues' | 'syncWrite' | 'effects' | 'messageGate' | 'messages'
>

/** A record that ended without an answer of its own: refused at create, failed, or not settled. */
const withoutResult = (settled: AnswerSettled, message: string): AnswerOutcome => ({
  ok: false,
  reason:
    settled.kind === 'refused' ? settled.refusal.kind : (settled.row?.error?.code ?? 'unconfirmed'),
  detail: message,
})

export function assistantSteering(
  services: SteeringServices,
  principal: ConnectionCommandPrincipal,
): AssistantSteering {
  const writeTask = async (task: IssueId): Promise<void> =>
    await guardConnectionReply(principal, commandAccess(services.issues), task)
  return {
    async sendAsPerson({ task, to, body, now, messageId }) {
      await writeTask(task)
      const member = memberVia(principal)
      const input = {
        to: to.kind === 'session' ? to.sessionId : to.issueId,
        body,
        // A chat message's own shape: the next turn, and a parked agent is woken for it.
        urgency: now ? 'interrupt' : 'next-turn',
        lifecycle: 'wake',
        ...(messageId ? { messageId } : {}),
      }
      const submitted = await submitMailWrite(services.syncWrite, {
        principal: member,
        transport: 'mcp',
        proc: 'send',
        input,
        confirmed: false,
      })
      if (submitted.reply.outcome !== 'applied') throw mailWriteError('send', submitted)
      return (await answerAsBefore(
        services,
        async () => await services.messageGate.handlerContext(member, false),
        'send',
        input,
        submitted.reply.result,
      )) as PersonSendOutcome
    },

    async answerInteraction({ task, sessionId, id, text }) {
      await writeTask(task)
      const settled = await answerThroughEffect(
        services,
        principal,
        { kind: 'session', id: sessionId },
        { via: 'interaction', interactionId: id, text, task },
      )
      const answer = settledResult(settled)
      return 'result' in answer
        ? (answer.result as InteractionAnswerOutcome & { detail?: string })
        : withoutResult(settled, answer.message)
    },

    async answerQuestion({ task, answer: text, askedBy, askedAt }) {
      await writeTask(task)
      const settled = await answerThroughEffect(
        services,
        principal,
        { kind: 'issue', id: task },
        { via: 'issue', text, askedBy, askedAt },
      )
      const answer = settledResult(settled)
      return 'result' in answer ? { ok: true } : withoutResult(settled, answer.message)
    },
  }
}
