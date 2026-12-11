/**
 * AN ANSWER TO AN AGENT'S QUESTION, APPLIED BY THE SESSION'S DRIVER: THE MACHINE COMMAND
 * `session.answer` (POD-8064).
 *
 * The server creates the command in the transaction that claims the question row. This daemon
 * holds the session's driver, so it hands the answer to the driver (`AgentSessionHandle.answer`,
 * the ask named by the driver's own id) and reports one result: `succeeded`, or `failed` with the
 * driver's own refusal as the reason (`delivery-failed`, `not-yet-supported`, `already-answered`,
 * `expired`, `unknown-interaction`, `partial-delivery`) and its words in the result. The server's
 * end handler writes the question row from that (`apps/server/src/modules/interactions/
 * answer-command.ts`).
 *
 * - A session this daemon does not drive is `unknown-interaction`: the driver does not have the
 *   ask, as the old request answered.
 * - A driver that throws is `unknown-interaction` too, with the error in the detail: it may have
 *   typed part of the answer, so nothing is applied again.
 * - A cancel that arrives before the run is `cancelled`; once the driver was asked, the answer is
 *   not taken back (a pressed menu cannot be unpressed) and the run reports how it went.
 *
 * `onRestart: 'unknown'`. A driver remembers which asks it answered only in memory, and that
 * memory is gone after a daemon restart: running the command again could apply the answer twice.
 * So a command found running at a start ends `unknown`, and the server keeps the row claimed and
 * unverified.
 */
import type { AgentSessionHandle } from '@podium/harness/driver/host'
import { asSessionId, type SessionId } from '@podium/model'
import {
  SESSION_ANSWER_DETAIL_MAX,
  SessionAnswerCommandBody,
  type SessionAnswerCommandResult,
} from '@podium/protocol/daemon'
import type { CommandKindDefinition, CommandRunOutcome } from '../machine-commands/kinds'

export interface SessionAnswerCommandDeps {
  /** The driver handle holding the session; `undefined` when this daemon does not drive it. */
  handle(sessionId: SessionId): Pick<AgentSessionHandle, 'answer'> | undefined
}

const detailOf = (text: string): SessionAnswerCommandResult => ({
  detail: text.length > SESSION_ANSWER_DETAIL_MAX ? text.slice(-SESSION_ANSWER_DETAIL_MAX) : text,
})

const refused = (reason: string, detail: string | undefined): CommandRunOutcome =>
  detail === undefined
    ? { state: 'failed', reason }
    : { state: 'failed', reason, result: detailOf(detail) }

export function sessionAnswerCommand(
  deps: SessionAnswerCommandDeps,
): CommandKindDefinition<SessionAnswerCommandBody> {
  return {
    schema: SessionAnswerCommandBody,
    onRestart: 'unknown',
    run: async (body, context) => {
      if (context.signal.aborted) return { state: 'cancelled' }
      const handle = deps.handle(asSessionId(body.sessionId))
      if (!handle) {
        return refused('unknown-interaction', 'the session is not running on this machine')
      }
      let outcome: Awaited<ReturnType<AgentSessionHandle['answer']>>
      try {
        outcome = await handle.answer(body.interactionId, body.answer, {
          principal: body.principal,
        })
      } catch (error) {
        return refused(
          'unknown-interaction',
          error instanceof Error ? error.message : String(error),
        )
      }
      if (outcome.ok) return { state: 'succeeded' }
      return refused(outcome.reason, outcome.detail)
    },
  }
}
