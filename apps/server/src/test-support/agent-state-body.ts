/**
 * THE BODY OF A `sessionAgentState` REPORT IN A TEST (POD-9448), from the old form most tests say
 * the state in: the daemon reports both forms, the new one made from the old, with a time of
 * observation that rises with every report. A body that already is one passes unchanged.
 */
import {
  type AgentRuntimeState,
  type AgentState,
  agentStateFromRuntime,
  type SessionId,
  type SessionMeta,
  savedOfAgentState,
} from '@podium/model'
import type { MachineReportBody } from '@podium/protocol/daemon'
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
function newForm(old: AgentRuntimeState): AgentState {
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
    runtime: body.state,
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

/** What a fixture's session does now, as `SavedReadings.sessionNow` reads its saved row. */
export function fixtureNow(
  session: Pick<SessionMeta, 'status' | 'agentState'> | undefined,
): { state: AgentState } | undefined {
  if (!session) return undefined
  const saved = session.agentState
    ? agentStateFromRuntime(session.agentState)
    : ({ state: 'unknown', since: '' } as const)
  const runs = session.status === 'live' || session.status === 'starting'
  const stays = runs || saved.state === 'blocked' || saved.state === 'error'
  return { state: stays ? saved : { state: 'idle', since: saved.since } }
}
