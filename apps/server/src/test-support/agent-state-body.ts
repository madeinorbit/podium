/**
 * THE BODY OF A `sessionAgentState` REPORT IN A TEST (POD-9448), from the old form most tests say
 * the state in: the daemon reports the new form, made from the old here, with a time of
 * observation that rises with every report. A body that already is one passes unchanged.
 */
import {
  type AgentRuntimeState,
  type AgentState,
  agentStateFromRuntime,
  type SessionId,
  savedOfAgentState,
  type WorkspaceId,
} from '@podium/model'
import type { MachineReportBody } from '@podium/protocol/daemon'
import { sessionNowOf } from '../modules/live-readings/session-now'
import type { SessionStore } from '../store'

/** What a test may say instead of the whole body. */
export interface RuntimeStateReport {
  readonly sessionId: SessionId
  readonly state: AgentRuntimeState
  readonly replayed?: true
}

let last = 0

/** Later than every time it gave before, like the daemon's own stamp. */
function nextTime(): string {
  last = Math.max(Date.now(), last + 1)
  return new Date(last).toISOString()
}

/** The new form of one old state. The daemon knows the state before it and so which turn ended; here
 *  a verdict or an error says that one did, at the state's own time. */
export function newForm(old: AgentRuntimeState): AgentState {
  const state = agentStateFromRuntime(old)
  const ended = state.state === 'error' || (state.outcome === 'done' && old.idle !== undefined)
  return ended ? { turnFinishedAt: state.since, ...state } : state
}

export function agentStateBody(
  body: RuntimeStateReport | MachineReportBody<'sessionAgentState'>,
): MachineReportBody<'sessionAgentState'> {
  if (!('phase' in body.state)) return body as MachineReportBody<'sessionAgentState'>
  return {
    ...body,
    state: newForm(body.state),
    observedAt: nextTime(),
  }
}

/** Any report item or body of any kind: only an agent state in the old form is filled in. */
export function reportBody(kind: string, body: unknown): unknown {
  const state = (body as { state?: unknown } | undefined)?.state
  return kind === 'sessionAgentState' && typeof state === 'object' && state !== null
    ? agentStateBody(body as RuntimeStateReport)
    : body
}

/**
 * Save what a session does, as the report of its machine does, in the new form or the old one, and
 * nothing else: no reaction runs. For a test that reads it back from rows.
 */
export async function saveAgentState(
  store: SessionStore,
  sessionId: SessionId,
  state: AgentState | AgentRuntimeState,
): Promise<void> {
  const machineId = (await store.sessions.getSession(sessionId))?.machineId
  if (!machineId) throw new Error(`no session ${sessionId}`)
  const at = nextTime()
  const agent = 'phase' in state ? newForm(state) : state
  await store.savedReadings.saveSessionAgentState(
    sessionId,
    savedOfAgentState(agent, at),
    at,
    machineId,
  )
}

/** What the session's agent does now, by its saved row. */
export const agentStateNow = async (
  store: SessionStore,
  sessionId: SessionId,
): Promise<AgentState | undefined> => (await sessionNowOf(store, sessionId))?.state

/** What a fixture's session does now, as `SavedReadings.sessionNow` reads its saved row. */
export function fixtureNow(
  session:
    | {
        readonly status: string
        readonly agentState?: AgentState | AgentRuntimeState | undefined
        readonly activityAt?: string | undefined
      }
    | undefined,
): { state: AgentState; activityAt: string | null } | undefined {
  if (!session) return undefined
  const { agentState, activityAt = null } = session
  const saved: AgentState = !agentState
    ? { state: 'unknown', since: '' }
    : 'phase' in agentState
      ? agentStateFromRuntime(agentState)
      : agentState
  const runs = session.status === 'live' || session.status === 'starting'
  const stays = runs || saved.state === 'blocked' || saved.state === 'error'
  return { state: stays ? saved : { state: 'idle', since: saved.since }, activityAt }
}

/** Read back reports from a separate server process through the saved readings repository.
 * The observer has no boot work, migrations or write access to the database under test. */
export async function savedWorkingTimes(
  location: string,
  workspaceId: WorkspaceId,
  ids: readonly SessionId[],
) {
  const { StoreDatabase } = await import('../store')
  const database = await StoreDatabase.open(location, null, {
    bootWorkspace: workspaceId,
    readOnly: true,
    migrateAtBoot: false,
    createVaultKey: false,
    poolSize: 1,
  })
  try {
    const store = await database.workspace(workspaceId)
    const rows = await store.savedReadings.sessionAgentStates(ids)
    return new Map([...rows].map(([id, row]) => [id, row.value.workingMsTotal]))
  } finally {
    await database.close()
  }
}
