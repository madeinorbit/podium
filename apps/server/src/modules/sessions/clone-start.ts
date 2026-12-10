/**
 * A SESSION'S START THAT WAITS FOR A CLONE (POD-8115).
 *
 * A new session pinned to a machine that lacks its repository is written `starting` with NO
 * `session.run`: the request creates `repo.clone` in the same transaction (`ensureRepoOnMachine`)
 * and writes on the row the clone's id (`start_waits_on`) and the run it planned
 * (`start_run_json`, the body the request fixed: the binding, the model, the driver). Nothing
 * waits in a server process. When the clone ends, in its ending transaction and wherever it
 * ended (the machine's report, a cancel, the machine's removal, the background worker's expiry),
 * {@link continueStartAfterClone} goes on, database only:
 *
 *  - the clone succeeded and registered the repository: the row's `cwd` becomes the folder in the
 *    cloned repository and the waiting pair is cleared, `WHERE start_waits_on = <the clone> AND
 *    machine_id = <its machine>`; then the planned `session.run` is created. Its hand-over reads
 *    the folder from the row.
 *  - anything else: the start failure on the row ("Couldn't start: the repository could not be
 *    cloned onto <machine> (<reason>)"), under the same condition.
 *  - the row is gone, or no longer waits on this clone (a stop or a delete came first): nothing.
 *  - the planned run is refused (a full partition, a revoked machine): the start failure names it.
 *
 * A stop or a delete of a waiting session ({@link endStartWait}) ends the wait first, in its own
 * transaction: the row is `exited`, the pair is cleared, and a clone not handed over yet is
 * cancelled. A clone already running finishes: its repository is registered, and its end finds
 * nothing waiting.
 *
 * Nothing here throws for an expected case (POD-8058 rule 3b).
 */
import type { MachineId, SessionId } from '@podium/model'
import { joinMachinePath, type UserId } from '@podium/model'
import { BranchTransferFacts, SessionRunCommandBody } from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import { z } from 'zod'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import type { SessionColumnPatch } from '../../store/sessions'
import { NO_LIFECYCLE, type SessionRow } from '../../store/types'
import { machineNameOf } from '../issues/issue-worktree-end'
import {
  type CommandEndedContext,
  cancelMachineCommand,
  createMachineCommand,
  getMachineCommand,
  MachineCommandRefusedError,
  type MachineCommandView,
} from '../machine-commands'
import type { CloneFollowUp, CloneOutcome } from '../repos/clone-follow-ups'
import type { SourceRepo } from '../repos/ensure-on-machine'
import { ensureDeliverCommands } from './deliver-command'
import { SESSION_RUN_KIND, sessionPartition } from './run-command'

/**
 * A START THAT NEEDS ITS REPOSITORY CLONED ONTO ITS MACHINE, as `SessionWorkspace.prepareTarget`
 * answers it: the source repository's row and the session's folder below its root.
 */
export interface StartClone {
  readonly sourceRepo: SourceRepo
  readonly cwdSuffix: readonly string[]
}

/**
 * THE RUN A WAITING START CREATES, as the request fixed it (`sessions.start_run_json`). Never a
 * person's text: a start that waits queues its first prompt as a message.
 */
export const PlannedStart = z.object({
  /** The `session.run` command's id. */
  runId: z.string().min(1).max(512),
  /** Its body: the wish, no setup (the hand-over adds it from the row). */
  run: SessionRunCommandBody,
  /** The member it is for: the run's `onBehalfOf`. */
  onBehalfOf: z.string().min(1).max(256),
  /** The session's folder below the repository's root, as path segments. */
  cwdSuffix: z.array(z.string().min(1).max(4096)).max(256),
  /**
   * The start waits for its issue's branch (POD-8071): the transfer's facts, for the clone's end
   * that goes on to the first leg (the legs carry them in their bodies).
   */
  transfer: BranchTransferFacts.optional(),
})
export type PlannedStart = z.infer<typeof PlannedStart>

/** What a person reads when the start's clone did not end with the repository. */
export const cloneFailureSentence = (machine: string, reason: string): string =>
  `Couldn't start: the repository could not be cloned onto ${machine} (${reason})`

/** The columns of a first start that failed before any process ran (as `run-end.ts` writes). */
export function failedStartColumns(
  row: SessionRow,
  failure: string,
  now: string,
): SessionColumnPatch {
  return {
    status: 'exited',
    exitCode: -1,
    spawnFailure: failure.slice(0, 2000),
    lifecycleFailure: JSON.stringify({
      revision: (row.lifecycle ?? NO_LIFECYCLE).revision,
      reason: failure,
    }),
    selectedDriverId: null,
    boundDriverId: null,
    boundDriverCapabilities: null,
    agentStateJson: null,
    agentStateLive: false,
    stoppedAt: row.stoppedAt ?? now,
    stopReason: row.stopReason === 'oom' ? 'exited' : (row.stopReason ?? 'exited'),
    startWaitsOn: null,
    startRunJson: null,
  }
}

/** The plan on the row, or `undefined` when it does not read. */
export function plannedStartOf(row: SessionRow): PlannedStart | undefined {
  if (!row.startRunJson) return undefined
  try {
    const parsed = PlannedStart.safeParse(JSON.parse(row.startRunJson))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

/** The end of the clone a start waits on, in the clone's ending transaction. */
export async function continueStartAfterClone(
  command: MachineCommandView,
  ctx: CommandEndedContext,
  followUp: CloneFollowUp,
  outcome: CloneOutcome,
  now: string = new Date().toISOString(),
): Promise<void> {
  const writer = ctx.ledger.writes.system('sessions.lifecycle')
  await asSystemWrite(
    async () =>
      await writer.commit({
        write: async (scope) =>
          await writeAfterClone(ctx.store, scope, command, followUp, outcome, now),
      }),
  )
}

async function writeAfterClone(
  store: SessionStore,
  scope: WriteScope,
  command: MachineCommandView,
  followUp: CloneFollowUp,
  outcome: CloneOutcome,
  now: string,
): Promise<void> {
  const sessionId = followUp.sessionId
  const row = await store.sessions.getSession(sessionId)
  // Gone, or it waits on something else now (a stop or a delete ended the wait): nothing to do.
  if (!row || row.deletedAt || row.startWaitsOn !== command.id) return
  const waiting = { startWaitsOn: command.id, machineId: command.machineId }
  const plan = plannedStartOf(row)
  const fail = async (reason: string): Promise<void> => {
    const machine = await machineNameOf(store, command.machineId)
    await writeFailure(store, scope, row, cloneFailureSentence(machine, reason), now, waiting)
  }
  if ('failed' in outcome) return await fail(outcome.failed)
  if (!plan) return await fail('the planned start does not read')
  const cwd =
    plan.cwdSuffix.length > 0
      ? joinMachinePath(outcome.repoPath, ...plan.cwdSuffix)
      : outcome.repoPath
  const placed = await store.sessions.updateColumns(
    scope,
    sessionId,
    { cwd, startWaitsOn: null, startRunJson: null },
    waiting,
  )
  if (placed.kind !== 'updated') return
  const refusal = await createPlannedRun(store, command.machineId, sessionId, plan)
  if (refusal === undefined) {
    // The first prompt was queued while the start waited: it goes now, behind the run.
    await ensureDeliverCommands(store, sessionId)
    return
  }
  const machine = await machineNameOf(store, command.machineId)
  await writeFailure(store, scope, placed.row, `Couldn't start on ${machine}: ${refusal}`, now, {
    machineId: command.machineId,
    status: 'starting',
  })
}

/** Create the planned run; the reason it was not created, or `undefined`. */
export async function createPlannedRun(
  store: SessionStore,
  machineId: MachineId,
  sessionId: SessionId,
  plan: PlannedStart,
): Promise<string | undefined> {
  try {
    const created = await createMachineCommand(store, {
      id: plan.runId,
      machineId,
      kind: SESSION_RUN_KIND,
      partition: sessionPartition(sessionId),
      body: plan.run,
      onBehalfOf: plan.onBehalfOf as UserId,
    })
    // One id names one run (POD-8058 rule 3c): an ended run under it is a broken invariant, the
    // start's failure here.
    if (!created.created && created.command.endedAt !== null) {
      return `internal error, its run ${created.command.id} had already ended`
    }
    return undefined
  } catch (error) {
    if (error instanceof MachineCommandRefusedError) return error.message
    throw error
  }
}

/** A start's failure, while the row is as `condition` says. */
export async function writeFailure(
  store: SessionStore,
  scope: WriteScope,
  row: SessionRow,
  failure: string,
  now: string,
  condition: Parameters<SessionStore['sessions']['updateColumns']>[3],
): Promise<void> {
  const written = await store.sessions.updateColumns(
    scope,
    row.id,
    failedStartColumns(row, failure, now),
    condition,
  )
  if (written.kind !== 'updated') return
  // The failed start's exit, as a run's `start-failed` end records it.
  await store.events.appendEvent({
    ts: now,
    kind: 'session.exited',
    subject: row.id,
    payload: { code: -1, ...(row.spawnedBy ? { spawnedBy: row.spawnedBy } : {}) },
  })
}

/**
 * END A START'S WAIT, for a stop or a delete, in the caller's transaction (its commit's scope):
 * the row is `exited` with the pair cleared, `WHERE start_waits_on = <the command>`, and the
 * command is cancelled while it was not handed over. A clone already running finishes; its end
 * finds nothing waiting. `false` when the session waits on nothing.
 */
export async function endStartWait(
  store: SessionStore,
  scope: WriteScope,
  sessionId: SessionId,
  now: string = new Date().toISOString(),
): Promise<boolean> {
  const row = await store.sessions.getSession(sessionId)
  const waitsOn = row?.startWaitsOn
  if (!row || row.deletedAt || !waitsOn) return false
  const ended = await store.sessions.updateColumns(
    scope,
    sessionId,
    {
      status: 'exited',
      stoppedAt: now,
      stopReason: 'self',
      startWaitsOn: null,
      startRunJson: null,
    },
    { startWaitsOn: waitsOn },
  )
  if (ended.kind !== 'updated') return false
  const command = await getMachineCommand(store, waitsOn)
  // A clone already running finishes (its repository is registered). A leg of a branch transfer
  // is cancelled even when handed over: its machine is told at once, or at its next connect.
  if (
    command &&
    command.endedAt === null &&
    (!command.handedOver || command.kind.startsWith('branch.'))
  ) {
    await cancelMachineCommand(store, waitsOn)
  }
  return true
}
