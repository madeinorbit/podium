/**
 * PRESSING STOP IN A CHAT (POD-6397, POD-9602), one rule for the web and the phone.
 *
 * The press is a `session.interrupt` effect record. It names the turn on screen (`turnStartedAt`)
 * and the message the conversation picked: the one just sent, or the newest still on its way. Right
 * after a send the turn on screen is still the one BEFORE, already over; it is named all the same,
 * because only the agent's machine knows which turn the message opened, and it judges by the
 * message. With no turn known none is named.
 *
 * The answer is the record's end, not its queueing: `true` when the turn ended or the message was
 * withdrawn, `false` when nothing was stopped (the turn was over by itself, the stop failed or was
 * cancelled) or no word came in {@link STOP_WAIT_MS}. The chat must not look stopped on `false`.
 * What the person reads meanwhile (Interrupting…, Kill) comes from the same record.
 */
import type { SessionId } from '@podium/model'
import type { SessionInterruptResult } from '@podium/protocol/command-status'
import type { EffectModel } from '../models'
import { awaitEffect, type EffectPool } from './await-effect'

/** Past the machine's own 30 s wait and the 5 s it has to take the stop. */
export const STOP_WAIT_MS = 60_000

export async function stopTurn(
  pool: EffectPool,
  interrupt: (sessionId: SessionId, args: { turn?: string; messageId?: string }) => Promise<string>,
  session: { readonly turnStartedAt?: string | undefined } | undefined,
  sessionId: SessionId,
  messageId?: string,
  options: { signal?: AbortSignal } = {},
): Promise<boolean> {
  const turn = session?.turnStartedAt
  const id = await interrupt(sessionId, {
    ...(turn !== undefined ? { turn } : {}),
    ...(messageId ? { messageId } : {}),
  })
  let stop: EffectModel
  try {
    stop = await awaitEffect(pool, id, {
      signal: options.signal ?? AbortSignal.timeout(STOP_WAIT_MS),
    })
  } catch {
    return false
  }
  if (stop.status !== 'succeeded') return false
  return (stop.result as SessionInterruptResult | null | undefined)?.ended !== 'already'
}
