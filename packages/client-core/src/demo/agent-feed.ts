import {
  type AgentRuntimeState,
  type AgentState,
  agentStateFromRuntime,
  SessionAgentStateLive,
  savedOfAgentState,
} from '@podium/model'
import type { ActivityFeedEntry } from '@podium/protocol'
import type { SessionView } from '../session-values'

/** The parts of a session record a fixture's feed entry is made from. */
export interface FedSession {
  readonly sessionId: string
  readonly status?: string | null
  readonly agentKind?: string | null
  readonly activityAt?: string | null
  readonly turnFinishedAt?: string | null
  /** In the old detection's form, or already in the new one. */
  readonly agentState?: AgentRuntimeState | AgentState | null
}

/** An agent's state as the feed carries it: without the text of a request or an error. */
export function feedAgent(state: AgentState): SessionAgentStateLive {
  // A fixture that names no time says the state is as old as time.
  return SessionAgentStateLive.parse(savedOfAgentState(state, state.since ?? NO_TIME))
}
const NO_TIME = new Date(0).toISOString()

/**
 * A fixture's session as the row source hands it to a pool: its state in the new form, for a fixture that puts its rows into a pool without one.
 */
export function joinedSession<T extends object>(session: T): T {
  const { agentState } = session as { agentState?: AgentRuntimeState | AgentState | null }
  if (!agentState || !('phase' in agentState)) return session
  let row = joinedSessions.get(session)
  if (!row) {
    row = { ...session, agentState: agentStateFromRuntime(agentState) }
    joinedSessions.set(session, row)
  }
  return row as T
}
const joinedSessions = new WeakMap<object, object>()

/** What every stored session has. */
type StoredActivity = { finalActivityAt: string }

/**
 * A fixture's session as the server stores it: one that does not run keeps what its agent still
 * asked for or failed with, and its last finished turn, as its final values (POD-9451). For a
 * fixture that feeds a replica. A running session's state reaches the
 * app through {@link fixtureFeedEntry} alone.
 */
export function storedSession<const T extends object>(session: T): T & StoredActivity {
  const cached = storedSessions.get(session)
  if (cached) return cached as T & StoredActivity
  const { status, agentState, activityAt, turnFinishedAt, createdAt } = joinedSession(session) as {
    createdAt?: string
    status?: string | null
    activityAt?: string | null
    turnFinishedAt?: string | null
    agentState?: AgentState | null
  }
  const raw: StoredActivity = { finalActivityAt: activityAt ?? createdAt ?? NO_TIME }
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
    ...((state === 'blocked' || state === 'error') && {
      finalState: { state, since, ...(need && { need }), ...(error && { error }) },
    }),
    ...(finished !== undefined && { finalTurnFinishedAt: finished }),
    ...own,
  }
  storedSessions.set(session, row)
  return row as T & StoredActivity
}
const storedSessions = new WeakMap<object, object>()

/** A running fixture agent reports one entry. Stopped sessions use their stored values. */
export function fixtureFeedEntry(session: FedSession): ActivityFeedEntry | undefined {
  const { sessionId, status, agentKind, activityAt, turnFinishedAt } = session
  if (status !== 'live' && status !== 'starting') return undefined
  const { agentState: state } = joinedSession(session) as { agentState?: AgentState | null }
  return {
    id: sessionId,
    activityAt: activityAt ?? null,
    busy: false,
    live: true,
    agent:
      agentKind === 'shell' || !state
        ? null
        : feedAgent(turnFinishedAt ? { ...state, turnFinishedAt } : state),
  }
}

/**
 * A fixture's session: a stored record that a test also hands to a component as the view it
 * becomes. Its `agentState` may be in the old detection's form ({@link joinedSession}).
 */
export type SessionFixture = Omit<SessionView, 'agentState'> & {
  // biome-ignore lint/suspicious/noExplicitAny: either form
  readonly agentState?: any
}
