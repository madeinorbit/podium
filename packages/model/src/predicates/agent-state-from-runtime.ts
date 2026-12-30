/**
 * THE OLD DETECTION'S STATE IN THE NEW FORM (POD-9447). The daemon converts at its edge what an agent
 * that does not report itself was seen doing, and a stored state from before the new form. Nothing
 * on the server or on a client holds the old form. Goes with the old detection.
 */
import { type AgentState, withTurnTimes } from '../entities/agent-state'
import type { AgentRuntimeState } from '../entities/session'
import { assertUnreachable } from '../exhaustive'

function fromPhase(runtime: AgentRuntimeState): Omit<AgentState, 'since'> {
  switch (runtime.phase) {
    case 'working':
    case 'compacting': {
      const from = runtime.phase === 'compacting' ? runtime.compactingFrom : undefined
      // The old reducer holds the parent in working after turn_completed until its children finish.
      if (runtime.awaitingSubagents || from?.awaitingSubagents) {
        return {
          state: 'idle',
          outcome: 'done',
          waitingOn: { agents: runtime.nativeSubagentCount, commands: 0, timers: 0 },
        }
      }
      if (from?.phase === 'idle') return { state: 'idle' }
      if (from?.phase === 'errored') {
        return { state: 'error', ...(from.error && { error: from.error }) }
      }
      return { state: 'working' }
    }
    case 'needs_user':
      return { state: 'blocked', ...(runtime.need && { need: runtime.need }) }
    case 'idle': {
      if (runtime.idle?.kind === 'approval') {
        return { state: 'blocked', need: { ...runtime.idle, kind: 'plan' } }
      }
      return {
        state: 'idle',
        outcome: runtime.idle?.kind === 'interrupted' ? 'interrupted' : 'done',
      }
    }
    case 'errored':
      return { state: 'error', ...(runtime.error && { error: runtime.error }) }
    case 'ended':
      return { state: 'idle' }
    case 'unknown':
      return { state: 'unknown' }
    default:
      return assertUnreachable(runtime.phase)
  }
}

/**
 * Convert the old detector's report or a stored snapshot, retaining any existing turn name. The end
 * of the process answers no request and clears no error: a session parked an hour after a usage
 * limit still stopped on it.
 */
export function agentStateFromRuntime(runtime: AgentRuntimeState, prev?: AgentState): AgentState {
  if (runtime.phase === 'ended' && (prev?.state === 'blocked' || prev?.state === 'error'))
    return prev
  const { since, turnStartedAt, workingMsTotal } = runtime
  return withTurnTimes(prev, {
    ...fromPhase(runtime),
    since,
    ...(turnStartedAt !== undefined && { turnStartedAt }),
    ...(workingMsTotal !== undefined && { workingMsTotal }),
  })
}
