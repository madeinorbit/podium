import type { SessionStore } from '../../store'
import { sessionNowOf, stateOfSession } from '../live-readings/session-now'
import type { InteractionServiceDeps } from './service'

/**
 * The session rows the interactions decide on (POD-8108), as the composition root wires them:
 * one write transaction that reads the session's row first, and the turn its runtime event
 * stream is in. Every write transaction of a workspace takes the workspace's write lock first,
 * so what they read is every earlier commit, whichever server process made it.
 */
export function storedSessionDeps(
  store: SessionStore,
): Pick<InteractionServiceDeps, 'sessionWrite' | 'turnEpochOf' | 'storedAgentState'> {
  return {
    sessionWrite: async (sessionId, write) =>
      await store.transact(async () => {
        const session = await store.sessions.getSession(sessionId)
        return await write({
          ended: session === undefined || session.status === 'exited',
          agentState:
            session && stateOfSession(session, (await sessionNowOf(store, sessionId))?.state),
        })
      }),
    storedAgentState: async (sessionId) => {
      const session = await store.sessions.getSession(sessionId)
      return session && session.status !== 'exited'
        ? stateOfSession(session, (await sessionNowOf(store, sessionId))?.state)
        : undefined
    },
    turnEpochOf: async (sessionId) =>
      (await store.events.runtimeEventCheckpoint(sessionId))?.turnEpoch,
  }
}
