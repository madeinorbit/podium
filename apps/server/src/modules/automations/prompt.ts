import { actorSystem, type SessionId, type SessionMeta, type UserId } from '@podium/model'
import { automationPromptMessageId } from '../../message-ids'
import type { MessageDeliveryService } from '../messages/service'
import type { MessageSender } from '../messages/types'
import type { MessageWriter } from '../messages/writer'

/** One run's prompt, to the session the run chose: the previous run's, woken if it is parked. */
export interface AutomationPrompt {
  automationId: string
  ownerUserId: UserId
  runId: string
  sessionId: SessionId
  text: string
}

/** The owner's words, delivered by the automation (see {@link automationPromptSender}). */
function automationSender(automationId: string, ownerUserId: UserId): MessageSender {
  return {
    kind: 'operator',
    attribution: { actor: actorSystem(`automation:${automationId}`), onBehalfOf: ownerUserId },
    delegationRef: null,
  }
}

/**
 * A FRESH RUN'S PROMPT (POD-8400), stored in its session's launch commit, ALREADY handed to the
 * session the launch targets: the start queues it as the session's first turn. The same row a
 * delivered prompt is (the owner's words, the automation's frame, one id per run and session).
 */
export async function recordAutomationLaunchPrompt(
  deps: { messages: Pick<MessageDeliveryService, 'recordForLaunch'>; writer: MessageWriter },
  prompt: AutomationPrompt,
): Promise<string> {
  return await deps.messages.recordForLaunch(
    deps.writer,
    automationSender(prompt.automationId, prompt.ownerUserId),
    {
      id: automationPromptMessageId(prompt.runId, prompt.sessionId),
      sessionId: prompt.sessionId,
      text: prompt.text,
      lifecycle: 'wake',
    },
  )
}

export type DeliverAutomationPrompt = (
  prompt: AutomationPrompt,
) => Promise<{ ok: boolean; reason?: string }>

/**
 * AN AUTOMATION'S PROMPT IS A MESSAGE FROM ITS OWNER (POD-4846).
 *
 * The owner wrote the words, so the row is the operator's, attributed to the
 * automation that delivered them (`actor: system automation:<id>`, on behalf of
 * the owner). The message service treats a person's words delivered by a job
 * as such: they are typed inside the short frame that names the automation
 * (POD-4868), shown in the chat as Podium's rather than the owner's own bubble,
 * they do not count as the person acting on a standing offer, and a failure is
 * the run's to record, so no failure notice is mailed. This holds for a fresh
 * run's first prompt too: the owner is not typing it.
 *
 * One id per run and target, so a repeated run stores and types it once.
 *
 * A RESUME THAT CANNOT HAPPEN IS ANSWERED, NOT SENT. The automation's own
 * fallback for a previous session that is gone or has no resume reference is a
 * fresh automation issue and session; a wake message would instead spawn on the
 * old session's issue under the mail rule, and the run would never learn that
 * session. So those two cases are answered here, before anything is stored,
 * with the reasons the automation already falls back on.
 */
export function automationPromptSender(deps: {
  messages: Pick<MessageDeliveryService, 'send'>
  /** The scheduler's own writer (`automations.schedule`): a run's prompt is
   *  stored by the run (POD-6602). */
  writer: MessageWriter
  sessionById(sessionId: SessionId): Promise<SessionMeta | undefined>
}): DeliverAutomationPrompt {
  return async (prompt) => {
    const session = await deps.sessionById(prompt.sessionId)
    if (!session) return { ok: false, reason: 'unknown session' }
    const parked = session.status === 'hibernated' || session.status === 'exited'
    if (parked && session.agentKind !== 'shell' && !session.resumable) {
      return { ok: false, reason: 'no resume ref' }
    }
    const r = await deps.messages.send(
      deps.writer,
      automationSender(prompt.automationId, prompt.ownerUserId),
      {
        messageId: automationPromptMessageId(prompt.runId, prompt.sessionId),
        to: { kind: 'session', id: prompt.sessionId },
        kind: 'message',
        urgency: 'next-turn',
        lifecycle: 'wake',
        body: prompt.text,
      },
    )
    // Stored is accepted: a push the transport refused leaves the row for its
    // target's delivery job. Only a prompt that ended undelivered is the run's failure.
    return r.disposition === 'dead_letter'
      ? { ok: false, ...(r.reason ? { reason: r.reason } : {}) }
      : { ok: true }
  }
}
