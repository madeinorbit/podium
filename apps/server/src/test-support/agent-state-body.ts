/**
 * THE BODY OF A `sessionAgentState` REPORT IN A TEST (POD-9448), from the old form most tests say
 * the state in: the daemon reports both forms, the new one made from the old, with a time of
 * observation that rises with every report. A body that already is one passes unchanged.
 */
import { type AgentRuntimeState, agentStateFromRuntime, type SessionId } from '@podium/model'
import type { MachineReportBody } from '@podium/protocol/daemon'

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

export function agentStateBody(
  body: RuntimeStateReport | MachineReportBody<'sessionAgentState'>,
): MachineReportBody<'sessionAgentState'> {
  if (!('phase' in body.state)) return body as MachineReportBody<'sessionAgentState'>
  return {
    ...body,
    state: agentStateFromRuntime(body.state),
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
