/** Session pointers in workflow views obey the same owner-only reach as sessions. */
import {
  asSessionId,
  type SessionId,
  type WorkflowRunRecord,
  type WorkflowRunStepWire,
} from '@podium/model'
import type { WorkflowRunEventWire } from '@podium/protocol'

type RunPointers = Pick<WorkflowRunRecord, 'coordinatorSessionId' | 'subjectKind' | 'subjectId'>
type RunView = RunPointers & Pick<WorkflowRunRecord, 'steps'> & { history?: WorkflowRunEventWire[] }
type Reaches = (id: SessionId) => boolean

export function requiredRunSessionIds(run: RunPointers): SessionId[] {
  return [
    run.coordinatorSessionId,
    ...(run.subjectKind === 'session' ? [asSessionId(run.subjectId)] : []),
  ]
}

export function workflowRunSessionIds(run: RunView): SessionId[] {
  return [
    ...requiredRunSessionIds(run),
    ...run.steps.flatMap((step) => (step.assignedSessionId ? [step.assignedSessionId] : [])),
    ...(run.history ?? []).flatMap((event) =>
      event.actorKind === 'session' && event.actorId ? [asSessionId(event.actorId)] : [],
    ),
  ]
}

export function mayReadWorkflowRun(run: RunPointers, reaches: Reaches): boolean {
  return requiredRunSessionIds(run).every(reaches)
}

export function memberWorkflowStep(
  step: WorkflowRunStepWire,
  reaches: Reaches,
): WorkflowRunStepWire {
  return step.assignedSessionId !== null && !reaches(step.assignedSessionId)
    ? { ...step, assignedSessionId: null, observation: null }
    : step
}

/** Never mutate engine state or a stored receipt while shaping a reader's answer. */
export function memberWorkflowRun<T extends RunView>(run: T, reaches: Reaches): T | undefined {
  if (!mayReadWorkflowRun(run, reaches)) return undefined
  return {
    ...run,
    steps: run.steps.map((step) => memberWorkflowStep(step, reaches)),
    ...(run.history === undefined
      ? {}
      : {
          history: run.history.map((event) =>
            event.actorKind === 'session' &&
            event.actorId !== null &&
            !reaches(asSessionId(event.actorId))
              ? { ...event, actorId: null }
              : event,
          ),
        }),
  }
}
