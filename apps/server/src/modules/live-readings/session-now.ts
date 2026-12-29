/**
 * What a session does now, for code that holds a store and nothing else (a background job, a write
 * transaction): {@link SavedReadings.sessionNow} over rows only. No process's own links are read, so
 * `live` follows the `machine_links` rows.
 */
import type { SessionId } from '@podium/model'
import type { SessionStore } from '../../store'
import { SavedReadings, type SessionNow } from './saved-readings'

export async function sessionNowOf(
  store: Pick<SessionStore, 'savedReadings'>,
  sessionId: SessionId,
): Promise<SessionNow | undefined> {
  const readings = new SavedReadings({
    repository: store.savedReadings,
    links: { linkedHere: () => false, holder: undefined },
    publish: () => {},
  })
  return (await readings.sessionNow([sessionId])).get(sessionId)
}
