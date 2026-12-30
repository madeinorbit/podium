/** Per-row pool projection. Collection selection/order belongs to declared
 * resident indexes; answerability uses the canonical protocol predicates. */
import {
  pendingInteractionCard as askCard,
  type PendingInteractionCard,
} from '@podium/client-core/values'
import type { PendingInteractionWire } from '@podium/protocol'

/**
 * An answer that waits for its `session.answer` command (POD-8064): the answer is saved and on
 * its way to the agent's machine, so the card shows the ask with nothing to press. Not once the
 * session is past the ask (`expiredAt`): there is nothing left to wait for.
 */
export const isAnswerSent = (
  row: Pick<PendingInteractionWire, 'status' | 'deliveredVia' | 'expiredAt'>,
): boolean => row.status === 'answered' && row.deliveredVia === 'ordered' && !row.expiredAt

/**
 * What an answer on its way says. The question row is the `session.answer` command's natural
 * status record (POD-8064): `ordered` is its pending state, and, as for every command, whether
 * it waits for its machine is the machine's online reading, never a stored word.
 */
export const answerSentNote = (waitingFor: string | undefined): string =>
  waitingFor === undefined ? 'Answer sent.' : `Answer sent, waiting for ${waitingFor}.`

export function pendingInteractionCard(row: PendingInteractionWire): PendingInteractionCard {
  const card = askCard(row)
  return isAnswerSent(row)
    ? { ...card, actions: [], note: answerSentNote(undefined), surface: 'aggregate' }
    : card
}
