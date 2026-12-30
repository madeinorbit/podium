/**
 * What a session does now, for code that holds a store and nothing else (a background job, a write
 * transaction): {@link SavedReadings.sessionNow} over rows only. No process's own links are read, so
 * `live` follows the `machine_links` rows.
 */
import type { AgentState, SessionFinalState, SessionId } from '@podium/model'
import type { SessionStore } from '../../store'
import { SavedReadings, type SessionNow } from './saved-readings'

/**
 * How a session stands: what it does `now` while it runs, and after its stop what its record says
 * (POD-9451). The saved reading can have lost that: a wake that never ran leaves it with nothing to
 * ask for, while the record keeps the request or the error the session stopped on. The turn's times
 * and its outcome come from the reading either way.
 */
export function stateOfSession(
  session: { readonly status: string; readonly finalState?: SessionFinalState | null | undefined },
  now: AgentState | undefined,
): AgentState | undefined {
  if (session.status !== 'hibernated' && session.status !== 'exited') return now
  const {
    need: _need,
    error: _error,
    waitingOn: _waitingOn,
    ...rest
  } = now ?? {
    state: 'idle' as const,
    since: '',
  }
  return session.finalState ? { ...rest, ...session.finalState } : { ...rest, state: 'idle' }
}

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
