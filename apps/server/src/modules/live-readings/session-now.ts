/**
 * HOW A SESSION STANDS, for server code (POD-9448, POD-9453): {@link presentOf}, the one place where
 * the saved readings of a running session and the final values of a stopped one meet. Every reader
 * of a session's state or activity gets it from here, in any process: from its facts
 * (`SessionFactsReader`), a deck's seat, {@link withPresent} or {@link sessionNowOf}.
 */
import type { AgentState, SessionFinalState, SessionId } from '@podium/model'
import type { SessionSeatRow, SessionStore } from '../../store'
import { SavedReadings, type SessionNow, stateNowOf } from './saved-readings'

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

/** What of a session's row or record says how it stood when it last stopped. */
export interface PresentSubject {
  readonly status: string
  readonly agentKind: string
  readonly createdAt: string
  readonly finalActivityAt?: string | null | undefined
  readonly finalTurnFinishedAt?: string | null | undefined
  readonly finalState?: SessionFinalState | null | undefined
}

/** What server code reads of a session's state and activity. */
export interface SessionPresent {
  /** {@link stateOfSession}; absent for a shell, which has none. */
  readonly agentState?: AgentState
  /** Its last activity; the creation time before any. */
  readonly activityAt: string
  /** The last turn that ended by itself or failed; what makes the session unread. */
  readonly turnFinishedAt: string | null
}

const later = (a: string | null | undefined, b: string | null | undefined): string | null =>
  a && b ? (Date.parse(b) > Date.parse(a) ? b : a) : (a ?? b ?? null)

/**
 * A session's state and activity from its row and its saved readings: while it runs what its machine
 * last reported, after its stop the final values. A stop writes the final values from the same
 * readings, and a time never goes back, so the later of the two is the time in both cases: a
 * session just woken was last active before its stop.
 */
export function presentOf(
  session: PresentSubject,
  now: Pick<SessionNow, 'state' | 'activityAt'> | undefined,
): SessionPresent {
  const { agentKind, createdAt, finalActivityAt, finalTurnFinishedAt } = session
  const agentState = agentKind === 'shell' ? undefined : stateOfSession(session, now?.state)
  return {
    ...(agentState && { agentState }),
    activityAt: later(finalActivityAt, now?.activityAt) ?? createdAt,
    turnFinishedAt: later(finalTurnFinishedAt, now?.state.turnFinishedAt),
  }
}

/** How the session of a seat row stands, from the readings it was read with. */
export const presentOfSeat = (row: SessionSeatRow): SessionPresent =>
  presentOf(row, { state: stateNowOf(row.present), activityAt: row.present.activityAt })

/** How each of these sessions stands, in one statement for all of them. */
export async function presentOfAll(
  readings: Pick<SavedReadings, 'sessionNow'>,
  sessions: readonly (PresentSubject & { readonly sessionId: SessionId })[],
): Promise<Map<SessionId, SessionPresent>> {
  const now = await readings.sessionNow(sessions.map((session) => session.sessionId))
  return new Map(
    sessions.map((session) => [session.sessionId, presentOf(session, now.get(session.sessionId))]),
  )
}

/** These records or rows, each with how it stands: {@link presentOfAll}. */
export async function withPresent<T extends PresentSubject & { readonly sessionId: SessionId }>(
  readings: Pick<SavedReadings, 'sessionNow'>,
  sessions: readonly T[],
): Promise<(T & SessionPresent)[]> {
  const present = await presentOfAll(readings, sessions)
  return sessions.map((session) => ({
    ...session,
    ...(present.get(session.sessionId) ?? presentOf(session, undefined)),
  }))
}

/**
 * The readings over rows only, for code that holds a store and nothing else (a background job, a
 * write transaction). No process's own links are read, so `live` follows the `machine_links` rows.
 */
export function readingsOf(store: Pick<SessionStore, 'savedReadings'>): SavedReadings {
  return new SavedReadings({
    repository: store.savedReadings,
    links: { linkedHere: () => false, holder: undefined },
    publish: () => {},
  })
}

/** What a session does now: {@link SavedReadings.sessionNow} over rows only. */
export async function sessionNowOf(
  store: Pick<SessionStore, 'savedReadings'>,
  sessionId: SessionId,
): Promise<SessionNow | undefined> {
  return (await readingsOf(store).sessionNow([sessionId])).get(sessionId)
}
