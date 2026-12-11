import type { SessionId } from '@podium/model'
import type { SessionStore } from '../../store'

/**
 * The database half of InteractionService.onSessionExited; safe to repeat. Open asks expire; an
 * answer whose delivery is not proven is marked passed (POD-8064), so its `session.answer`
 * command's end never puts it back.
 */
export async function closeInteractionsOfSession(
  store: SessionStore,
  sessionId: SessionId,
): Promise<void> {
  const at = new Date().toISOString()
  await store.interactions.closeSession(sessionId, 'expired', at)
  await store.interactions.overtakeSession(sessionId, at)
}
