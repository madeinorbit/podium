import { type SessionView, sessionActivityAt } from '@podium/client-core/session-values'
import type { SessionModel } from './models'

/**
 * WHICH SESSION A FLIGHT DECK ROW OPENS ON (desktop flight deck). Opening a
 * task from the sidebar or the phone follows `taskOpenSeat` in client-core,
 * which also honours the session last shown on that task (POD-2432).
 *
 * Contract order: coordinator → lone member → most recently active member →
 * no session. Only open sessions qualify. The pane you happen to be looking at
 * is NOT a preference: it made clicking one task open a different task's
 * session.
 *
 * Callers hand over the pool's session objects, often typed through the
 * wire-shaped `SessionView`; `open` is the model's own answer.
 */
export function defaultSeat<S extends SessionModel | SessionView>(
  sessions: readonly S[],
  coordinatorSessionId: string | null | undefined,
): S | undefined {
  const active = sessions.filter((session) => (session as SessionModel).open)
  return (
    active.find((session) => session.sessionId === coordinatorSessionId) ??
    (active.length === 1 ? active[0] : undefined) ??
    [...active].sort((a, b) => sessionActivityAt(b).localeCompare(sessionActivityAt(a)))[0]
  )
}
