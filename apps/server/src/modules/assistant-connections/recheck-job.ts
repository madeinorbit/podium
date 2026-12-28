/**
 * WHAT A MACHINE HOLDS FROM AN ASSISTANT THAT MAY NO LONGER SEND IT: THE HANDLER (POD-9278).
 *
 * A reply to a busy agent waits on the agent's machine for its next turn. After a change that
 * may take reach away (`recheck-refs.ts`) this job asks the check of every apply
 * (`reply-check.ts`) about each reply of the connection that is with a machine and not typed
 * yet, and retracts the refused ones on the message's own retract path (`MessageDeliveryService.cancel`, POD-4776): the row is
 * withdrawn, or a `session.retract` asks the machine, which says no only once typing began.
 *
 * A reply the server still holds needs no retract: its next attempt is refused by the same check
 * and tells its sender why. A second run finds the retracted ones moved on or asked already.
 */
import { asAssistantConnectionId } from '@podium/model'
import { connectionActor } from '../../command-principal'
import { composedLedgerOf } from '../../composed-ledger'
import type { MessagePageCursor } from '../../store/messages'
import { type JobKinds, jobKinds } from '../jobs/kinds'
import { MailRefusal } from '../messages/refusal'
import { ASSISTANT_CONNECTION_RECHECK } from './recheck-refs'

/** Handed on toward a machine and not reported typed. */
const WITH_A_MACHINE = ['dispatched', 'reached-machine'] as const

export function defineReplyRecheckJob(registry: JobKinds = jobKinds) {
  return registry.define({
    ...ASSISTANT_CONNECTION_RECHECK,
    maxItems: 100,
    held: true,
    run: async (ctx) => {
      const { store } = ctx
      const services = await ctx.services?.()
      if (store === undefined || services === undefined) {
        throw new Error(`${ctx.kind} runs where a workspace's api services are`)
      }
      const ledger = composedLedgerOf(store)
      if (!ledger) throw new Error(`${ctx.kind} requires the workspace ledger`)
      const writer = ledger.writes.system('messages.delivery')
      const delegation = connectionActor(asAssistantConnectionId(ctx.payload.connectionId))
      for (const status of WITH_A_MACHINE) {
        let after: MessagePageCursor | undefined
        for (;;) {
          ctx.signal.throwIfAborted()
          const page = await store.messages.sentByDelegationPage(delegation, status, {
            ...(after ? { after } : {}),
            limit: ctx.maxItems,
          })
          for (const message of page) {
            if (message.retractRequestedAt) continue
            const allowed = await services.messages.authorizeQueuedInput(message.id)
            if (allowed.ok) continue
            try {
              await services.messages.cancel(writer, message.id)
            } catch (error) {
              // It was typed or ended since the page was read: nothing is left to take back.
              if (!(error instanceof MailRefusal)) throw error
            }
          }
          const last = page.at(-1)
          if (last === undefined || page.length < ctx.maxItems) break
          after = { createdAt: last.createdAt, id: last.id }
        }
      }
      return 'done'
    },
  })
}

export const ASSISTANT_CONNECTION_RECHECK_JOB = defineReplyRecheckJob()
