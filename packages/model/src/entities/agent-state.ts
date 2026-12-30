import { z } from 'zod'
import { toInstant } from '../clock'
import { assertUnreachable } from '../exhaustive'
import {
  AgentError,
  AgentNeed,
  AgentPhase,
  AgentRuntimeState,
  type SessionFinalState,
} from './session'

const count = z.number().int().nonnegative()

/** What the agent is doing. The session separately owns the life of its process. */
export const AgentState = z.object({
  state: z.enum(['working', 'blocked', 'idle', 'error', 'unknown']),
  since: z.string(),
  need: AgentNeed.extend({ kind: z.enum(['permission', 'question', 'plan', 'auth']) }).optional(),
  outcome: z.enum(['done', 'interrupted']).optional(),
  error: AgentError.optional(),
  /** Background work remaining after the turn ended. */
  waitingOn: z.object({ agents: count, commands: count, timers: count }).optional(),
  turnStartedAt: z.string().optional(),
  turnFinishedAt: z.string().optional(),
  workingMsTotal: AgentRuntimeState.shape.workingMsTotal,
})
export type AgentState = z.infer<typeof AgentState>

function inTurn(state: AgentState | undefined): boolean {
  return state?.state === 'working' || state?.state === 'blocked'
}

/** A gap in observation cannot tell a caller waiting on an interrupt that the turn ended. */
export function turnOpen(state: AgentState | undefined): boolean {
  return inTurn(state) || state?.state === 'unknown'
}

export function stillAtWork({ state, waitingOn }: AgentState): boolean {
  return (
    state === 'working' ||
    (waitingOn !== undefined &&
      (waitingOn.agents > 0 || waitingOn.commands > 0 || waitingOn.timers > 0))
  )
}

/** Keep the turn name through a gap. Only a result or failure advances the unread marker. */
export function withTurnTimes(prev: AgentState | undefined, next: AgentState): AgentState {
  const opens =
    inTurn(next) &&
    (!turnOpen(prev) || (prev?.state === 'unknown' && prev.turnStartedAt === undefined))
  const finishes =
    inTurn(prev) && ((next.state === 'idle' && next.outcome === 'done') || next.state === 'error')
  // A restored snapshot may already name its turn. A marker copied from the preceding
  // idle state, however, still names the previous turn.
  const newMarker = next.turnStartedAt === prev?.turnStartedAt ? undefined : next.turnStartedAt
  const turnStartedAt = opens
    ? (newMarker ?? next.since)
    : (prev?.turnStartedAt ?? next.turnStartedAt)
  const turnFinishedAt = finishes ? next.since : prev?.turnFinishedAt

  // The old detector already totals its own stretches. For a direct report,
  // close the previous working stretch only when leaving working.
  let workingMsTotal = next.workingMsTotal ?? prev?.workingMsTotal
  if (next.workingMsTotal === undefined && prev?.state === 'working' && next.state !== 'working') {
    const from = toInstant(prev.since)
    const to = toInstant(next.since)
    if (from !== null && to !== null && to > from) {
      workingMsTotal = (workingMsTotal ?? 0) + (to - from)
    }
  }
  if (
    turnStartedAt === next.turnStartedAt &&
    turnFinishedAt === next.turnFinishedAt &&
    workingMsTotal === next.workingMsTotal
  ) {
    return next
  }
  const result = { ...next }
  if (workingMsTotal !== undefined) result.workingMsTotal = workingMsTotal
  if (turnStartedAt !== undefined) result.turnStartedAt = turnStartedAt
  if (turnFinishedAt !== undefined) result.turnFinishedAt = turnFinishedAt
  else delete result.turnFinishedAt
  return result
}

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

/** The final values of a session record (POD-9451) and the status that says whether they hold. */
export interface SessionFinalFacts {
  readonly status?: string | null
  readonly finalState?: SessionFinalState | null
  readonly finalTurnFinishedAt?: string | null
}

/**
 * HOW A STOPPED SESSION'S AGENT STANDS, from its record alone: what it still asks for or failed
 * with, else idle after the last turn it finished. Undefined when the record tells neither (it
 * then reads idle by its status), and for a running session: only the activity feed knows one.
 */
export function agentStateAtStop(record: SessionFinalFacts): AgentState | undefined {
  const { status, finalState, finalTurnFinishedAt } = record
  if (status === 'live' || status === 'starting') return undefined
  const finished = finalTurnFinishedAt ? { turnFinishedAt: finalTurnFinishedAt } : undefined
  if (finalState) return { ...finalState, ...finished }
  return finished && { state: 'idle', since: finished.turnFinishedAt, outcome: 'done', ...finished }
}

const recordStates = new WeakMap<object, AgentState>()

/**
 * The record's old `agentState` in the new form, for the server's readers and for fixtures; a
 * client app reads {@link agentStateAtStop} and the activity feed. One object per stored value. A
 * stored value this build cannot read says nothing. Goes with the field (POD-9453).
 */
export function agentStateOfRecord(
  runtime: AgentRuntimeState | null | undefined,
): AgentState | undefined {
  if (!runtime || !AgentPhase.safeParse(runtime.phase).success) return undefined
  let state = recordStates.get(runtime)
  if (state === undefined) {
    state = agentStateFromRuntime(runtime)
    recordStates.set(runtime, state)
  }
  return state
}
