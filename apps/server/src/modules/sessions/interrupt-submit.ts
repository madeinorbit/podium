/** Submission adapter; imports no runtime executor or command composition. */
import { randomUUID } from 'node:crypto'
import { asMutationId, mintDeviceId, SESSION_INTERRUPT_KIND, type SessionId } from '@podium/model'
import type { CommandPrincipal } from '../../command-principal'
import type { RecordServices } from '../effects/record-services'

/**
 * How long the old route waits for the stop's record to end. A stop still interrupting after
 * it was asked for: the answer is that it was asked for.
 */
export const SESSION_INTERRUPT_WAIT_MS = 15_000

/**
 * What `sessions.interrupt` answers (POD-2792). `ok` is "the stop was REQUESTED", never "the turn
 * stopped": the turn's end comes later, on the stop's record. `requested` names what carried it:
 * `protocol`, the `session.interrupt` machine command (POD-7675); `retraction`, the queued send
 * was pulled back before it reached the agent. `reason` is user-facing: the chat composer prints
 * it verbatim.
 */
export type InterruptOutcome =
  | { ok: true; requested: 'protocol' | 'retraction'; reason?: undefined }
  | { ok: false; reason: string; requested?: undefined }

/** The old route's refusal when no turn was running to stop. */
export const NO_TURN_RUNNING = 'no turn is running'

/**
 * `sessions.interrupt` through the effect path, as its caller (POD-6397): create a
 * `session.interrupt` record naming whatever turn runs now, and answer the old shape once the
 * record has ended, or after {@link SESSION_INTERRUPT_WAIT_MS} while the machine still has the
 * stop (it was asked for, POD-7675). The wait reads the record, woken by any process's commit
 * (`awaitEffectSettled`): the machine process ends it, never this one (POD-8016). It never
 * interrupts directly (POD-6416): a refused create or record is answered in the route's
 * `{ ok: false, reason }` shape.
 */
export async function interruptThroughEffect(
  /** The api services: the record is created and read on rows, in any process (POD-8161). */
  modules: RecordServices,
  principal: CommandPrincipal,
  input: {
    sessionId: SessionId
    messageId?: string
    /** The turn the caller saw (`agentState.turnStartedAt`): a newer one runs on. */
    turn?: string
  },
): Promise<InterruptOutcome> {
  const effects = modules.effects
  if (principal.kind === 'system') return { ok: false, reason: 'unknown session' }
  const id = mintDeviceId('eff_')
  const { reply, cause } = await modules.syncWrite.submitDetailed(
    {
      mutationId: asMutationId(`mut_interrupt_${randomUUID()}`),
      command: 'effects.create',
      version: 1,
      input: {
        id,
        kind: SESSION_INTERRUPT_KIND,
        target: { kind: 'session', id: input.sessionId },
        input: {
          ...(input.messageId ? { messageId: input.messageId } : {}),
          ...(input.turn ? { turn: input.turn } : {}),
        },
      },
    },
    principal,
    'trpc',
  )
  if (reply.outcome !== 'applied') {
    if (cause !== undefined) throw cause
    // The route's gate passed on this full id a moment ago: an unauthorized
    // answer now is a session gone out of reach, which reads as an unknown one.
    if (reply.refusal.kind === 'unauthorized' || reply.refusal.kind === 'target-not-found') {
      return { ok: false, reason: 'unknown session' }
    }
    // The request's own words: a shell's stop, a session that is not running.
    if (reply.refusal.kind === 'conflict' && reply.refusal.message) {
      return { ok: false, reason: reply.refusal.message }
    }
    return { ok: false, reason: `the interrupt was refused (${reply.refusal.kind})` }
  }
  const row = await effects.awaitSettled(id, SESSION_INTERRUPT_WAIT_MS)
  if (row?.status === 'succeeded') {
    const result = row.result as { ended?: string; requested?: string } | null
    if (result?.ended === 'already') return { ok: false, reason: NO_TURN_RUNNING }
    const requested = result?.requested
    return { ok: true, requested: requested === 'retraction' ? requested : 'protocol' }
  }
  if (row?.status === 'failed') {
    return { ok: false, reason: row.error?.message ?? 'the interrupt failed' }
  }
  // Still with the machine, or waiting for it to take the stop: the stop was asked for.
  if (row?.status === 'running' || row?.status === 'pending')
    return { ok: true, requested: 'protocol' }
  return { ok: false, reason: `the interrupt is ${row?.status ?? 'unknown'}` }
}
