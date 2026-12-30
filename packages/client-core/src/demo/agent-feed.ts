import {
  type AgentRuntimeState,
  type AgentState,
  agentStateOfRecord,
  SessionAgentStateLive,
  savedOfAgentState,
} from '@podium/model'
import type { ActivityFeedEntry } from '@podium/protocol'
import { rawSessionActivity, type SessionView } from '../session-values'

/** The parts of a session record a fixture's feed entry is made from. */
export interface FedSession {
  readonly sessionId: string
  readonly status?: string | null
  readonly agentKind?: string | null
  readonly activityAt?: string | null
  readonly turnFinishedAt?: string | null
  /** As the record stores it, or already in the new form. */
  readonly agentState?: AgentRuntimeState | AgentState | null
}

/** An agent's state as the feed carries it: without the text of a request or an error. */
export function feedAgent(state: AgentState): SessionAgentStateLive {
  // A fixture that names no time says the state is as old as time.
  return SessionAgentStateLive.parse(savedOfAgentState(state, state.since ?? NO_TIME))
}
const NO_TIME = new Date(0).toISOString()

/**
 * A fixture's session as the row source hands it to a pool: its record's old state in the new
 * form, for a fixture that puts its rows into a pool without one.
 */
export function joinedSession<T extends object>(session: T): T {
  const { agentState } = session as { agentState?: AgentRuntimeState | AgentState | null }
  if (!agentState || !('phase' in agentState)) return session
  let row = joinedSessions.get(session)
  if (!row) {
    row = { ...session, agentState: agentStateOfRecord(agentState) }
    joinedSessions.set(session, row)
  }
  return row as T
}
const joinedSessions = new WeakMap<object, object>()

/**
 * A fixture's session as the server stores it: one that does not run keeps what its agent still
 * asked for or failed with, and its last finished turn, as its final values (POD-9451). For a
 * fixture that feeds a replica. A running session's state reaches the
 * app through {@link fixtureFeedEntries} alone.
 */
export function storedSession<const T extends object>(
  session: T,
): T & ReturnType<typeof rawSessionActivity> {
  const cached = storedSessions.get(session)
  if (cached) return cached as T & ReturnType<typeof rawSessionActivity>
  const { status, agentState, activityAt, turnFinishedAt, createdAt } = joinedSession(session) as {
    createdAt?: string
    status?: string | null
    activityAt?: string | null
    turnFinishedAt?: string | null
    agentState?: AgentState | null
  }
  const raw = rawSessionActivity(activityAt ?? createdAt ?? NO_TIME)
  if (
    status === 'live' ||
    status === 'starting' ||
    (!agentState && !activityAt && !turnFinishedAt)
  ) {
    const row = { ...raw, ...session }
    storedSessions.set(session, row)
    return row
  }
  const { state, since = NO_TIME, need, error, outcome } = agentState ?? {}
  const finished =
    turnFinishedAt ?? agentState?.turnFinishedAt ?? (outcome === 'done' ? since : undefined)
  const {
    agentState: _agentState,
    activityAt: _activityAt,
    turnFinishedAt: _finished,
    ...own
  } = session as T & Partial<FedSession>
  const row = {
    ...raw,
    ...(activityAt && { finalActivityAt: activityAt }),
    ...((state === 'blocked' || state === 'error') && {
      finalState: { state, since, ...(need && { need }), ...(error && { error }) },
    }),
    ...(finished !== undefined && { finalTurnFinishedAt: finished }),
    ...own,
  }
  storedSessions.set(session, row)
  return row as T & ReturnType<typeof rawSessionActivity>
}
const storedSessions = new WeakMap<object, object>()

/**
 * DEMO, TESTS AND HARNESSES ONLY (POD-9450): the activity feed's entries for the sessions of a
 * fixture that run, as a server whose machines report what the fixture's records say would send
 * them. A real app never makes an entry; it has the server's.
 */
export function fixtureFeedEntries(sessions: Iterable<FedSession>): ActivityFeedEntry[] {
  const entries: ActivityFeedEntry[] = []
  for (const { sessionId, status, agentKind, activityAt, agentState, turnFinishedAt } of sessions) {
    if (status !== 'live' && status !== 'starting') continue
    const state =
      agentState && 'phase' in agentState
        ? agentStateOfRecord(agentState)
        : (agentState ?? undefined)
    entries.push({
      id: sessionId,
      activityAt: activityAt ?? null,
      busy: false,
      live: true,
      agent:
        agentKind === 'shell' || state === undefined
          ? null
          : feedAgent(turnFinishedAt ? { ...state, turnFinishedAt } : state),
    })
  }
  return entries
}

/**
 * A fixture's session: a stored record that a test also hands to a component as the view it
 * becomes. The record's `agentState` has its old form until the field goes (POD-9453).
 */
export type SessionFixture = Omit<SessionView, 'agentState'> & {
  // biome-ignore lint/suspicious/noExplicitAny: the record's form and the view's form
  readonly agentState?: any
}
