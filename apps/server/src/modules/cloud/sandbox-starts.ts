/**
 * THE STARTS THAT WAIT FOR A SANDBOX (POD-9344; docs/design/cloud-sandboxes.md 3.3 and 4): what
 * happens to them when the sandbox could not be made, and when it is asked for again.
 *
 * A sandbox that failed before its daemon ever connected will run nothing: the starts in it fail
 * with the sandbox's own sentence, their tasks are put back as after any start that never ran, and
 * the commands that waited for it end. Each start keeps its plan, so `cloud.retry` (the same
 * sandbox made again) and a move to another machine start the same session with its first prompt.
 *
 * Rows only, in the caller's transaction, in whichever process learned of the failure: the control
 * plane's report (an api process) or a cloud job (the background worker).
 */
import type { MachineId, SessionId } from '@podium/model'
import { SessionRunCommandBody } from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import type { CloudMachineRow } from '../../store/cloud-machines'
import type { SessionRow } from '../../store/types'
import type { SyncCommandWriter } from '../../write-contexts'
import { applyIssueWorktreeEnd } from '../issues/issue-worktree-end'
import { announceEnded, commandEndedContext, getMachineCommand } from '../machine-commands/commands'
import { advanceQueue } from './capacity'
import { scheduleCloudMachineJob } from './jobs-refs'

/** What a session shows for a start whose sandbox could not be made. */
export const sandboxFailureSentence = (reason: string): string => `Couldn't start: ${reason}`

/** Whose write a restart is: the member's command that asked for it. */
export type StartsWriter = SyncCommandWriter

/** One commit of the sessions' system writer, in the caller's transaction. */
async function commitStarts(
  store: SessionStore,
  write: (scope: WriteScope) => Promise<void>,
): Promise<void> {
  const { ledger } = commandEndedContext(store)
  await asSystemWrite(
    async () => await ledger.writes.system('sessions.lifecycle').commit({ write }),
  )
}

const waitsForMachine = (row: SessionRow): boolean =>
  !row.deletedAt && row.status === 'starting' && Boolean(row.startWaitsOn)

/** The sandbox failed before its daemon connected: end what waits for it, with its sentence. */
export async function failSandboxStarts(
  store: SessionStore,
  machineId: MachineId,
  reason: string,
  now: number,
): Promise<void> {
  const waiting = (await store.sessions.sessionsOnMachine(machineId)).filter(waitsForMachine)
  if (waiting.length > 0) {
    // Loaded when first needed: the session start's module brings the session commands with it.
    const { failWaitingStart } = await import('../sessions/clone-start')
    await commitStarts(store, async (scope) => {
      for (const { id } of waiting) {
        // Read again: a task's first start takes the sessions that joined it along.
        const row = await store.sessions.getSession(id)
        if (!row || !waitsForMachine(row)) continue
        await failWaitingStart(
          store,
          scope,
          row,
          sandboxFailureSentence(reason),
          new Date(now).toISOString(),
          { startWaitsOn: row.startWaitsOn ?? null, machineId },
          true,
        )
      }
    })
  }
  const ended = await store.machineCommands.endUnsentOfMachine(machineId, 'failed', reason, now)
  if (ended.length > 0) await announceEnded(commandEndedContext(store), ended)
}

/** The sandbox is made again: start what failed with it. A start that cannot is left as it is. */
export async function restartSandboxStarts(
  store: SessionStore,
  machineId: MachineId,
  writer: StartsWriter,
  now: number,
): Promise<void> {
  const { restartablePlan, restartPlannedStart } = await import('../sessions/planned-restart')
  const failed = (await store.sessions.sessionsOnMachine(machineId)).filter(
    (row) => restartablePlan(row) !== undefined,
  )
  if (failed.length === 0) return
  // The start that makes a task's worktree goes before the ones that wait for its run.
  failed.sort(
    (a, b) =>
      Number(restartablePlan(a)?.afterRun !== undefined) -
      Number(restartablePlan(b)?.afterRun !== undefined),
  )
  await writer.commit({
    write: async (scope) => {
      for (const row of failed) {
        const refused = await restartPlannedStart(
          store,
          scope,
          row,
          machineId,
          new Date(now).toISOString(),
        )
        // Nothing else wrote these rows under this lock: a refusal is the machine's own (a full
        // backlog), and undoes the whole retry.
        if (refused !== undefined) throw new Error(`sandbox retry: ${refused.refused}`)
      }
    },
  })
}

/** The repository and login can already be on a sleeping sandbox. In that
 * case the plan is in its first run, which must never have left the server. */
async function unsentFirstStart(store: SessionStore, session: SessionRow) {
  const { runCommandId, SESSION_RUN_KIND } = await import('../sessions/run-command')
  const command = await getMachineCommand(store, runCommandId.forFirstStart(session.id))
  if (
    !command ||
    command.kind !== SESSION_RUN_KIND ||
    command.machineId !== session.machineId ||
    !command.onBehalfOf ||
    command.handedOver ||
    command.endedAt !== null
  )
    return
  const run = SessionRunCommandBody.parse(command.body)
  if (run.sessionId !== session.id || !run.wish.firstStart) return
  const { repeatablePlan } = await import('../sessions/clone-start')
  const plan = await repeatablePlan(store, session.machineId, {
    cwd: session.cwd,
    plan: {
      runId: runCommandId.fresh(session.id, crypto.randomUUID()),
      run,
      onBehalfOf: command.onBehalfOf,
      cwdSuffix: [],
    },
  })
  return plan.sourceRepo ? plan : undefined
}

/**
 * Withdraw a queued start and any helpers waiting for its worktree. Independent
 * starts sharing this sandbox keep their ticket. A move repeats the same plans
 * on the target inside this transaction. A refusal must roll it all back.
 */
export async function withdrawStart(
  store: SessionStore,
  scope: WriteScope,
  box: CloudMachineRow,
  sessionId: SessionId | undefined,
  now: number,
  target?: MachineId,
): Promise<string | undefined> {
  const { machineId, capacityWait } = box
  const stale = 'This start is no longer waiting.'
  if (!capacityWait || box.powerDesired !== 'awake') return stale
  const sessions = (await store.sessions.sessionsOnMachine(machineId)).filter(
    (row) => !row.deletedAt,
  )
  const session = sessions.find((row) => row.id === sessionId)
  if (sessionId && !session) return stale
  const { endStartWait, plannedStartOf } = await import('../sessions/clone-start')
  const { restartPlannedStart } = await import('../sessions/planned-restart')
  const at = new Date(now).toISOString()
  const starting = sessions.filter((row) => row.status === 'starting')
  const plan = session && plannedStartOf(session)
  // Moving a helper also moves the start whose worktree it needs.
  const leader =
    target && plan?.afterRun
      ? starting.find((row) => plannedStartOf(row)?.runId === plan.afterRun)
      : session
  if (target && !leader) return stale
  if (leader && waitsForMachine(leader)) {
    const start = plannedStartOf(leader)
    if (!start) return stale
    const group = [leader, ...starting.filter((row) => row.startWaitsOn === start.runId)]
    for (const row of group) {
      if (!(await endStartWait(store, scope, row.id, at, !!target))) return stale
      const member = plannedStartOf(row)
      if (member?.run.wish.issueWorktree)
        await applyIssueWorktreeEnd(store, {
          command: { id: member.runId, machineId },
          write: member.run.wish.issueWorktree,
          end: { kind: 'not-reached' },
          otherOpenSessions: false,
          now: at,
        })
    }
    // A helper waits on the first run's id. End every old wait before
    // reusing that id on the target, or the helper can cancel the new run.
    if (target) {
      for (const row of group) {
        const stopped = await store.sessions.getSession(row.id)
        if (!stopped) return stale
        const failure = await restartPlannedStart(store, scope, stopped, target, at)
        if (failure) return failure.refused
      }
    }
    if (starting.length > group.length) return
  } else if (session?.status === 'starting' && capacityWait.kind === 'wake') {
    const direct = target && (await unsentFirstStart(store, session))
    if (target && !direct) return stale
    const { cancelWaitingSessionCommands } = await import('../sessions/session-remove-command')
    await cancelWaitingSessionCommands(store, session.id)
    if (target && direct) {
      const stopped = await store.sessions.getSession(session.id)
      if (!stopped) return stale
      const failure = await restartPlannedStart(
        store,
        scope,
        {
          ...stopped,
          startRunJson: JSON.stringify(direct),
        },
        target,
        at,
      )
      if (failure) return failure.refused
    }
    if (starting.length > 1) return
  } else if (target || starting.length) {
    return stale
  }
  // An unmade sandbox has no disk. A wake always retains the existing one.
  const desired = capacityWait.kind === 'create' ? 'deleted' : 'asleep'
  const generation = await store.cloudMachines.setDesired(machineId, desired, box.generation)
  if (!generation) return stale
  if (desired === 'deleted') await scheduleCloudMachineJob(store, 'delete', machineId, generation)
  await advanceQueue(store)
}
