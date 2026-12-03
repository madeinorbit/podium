import type { SessionId } from '@podium/model'
import type { SessionStore } from '../../store'

/** The database half of InteractionService.onSessionExited; safe to repeat. */
export async function closeInteractionsOfSession(
  store: SessionStore,
  sessionId: SessionId,
): Promise<void> {
  await store.interactions.closeSession(sessionId, 'expired', new Date().toISOString())
}
