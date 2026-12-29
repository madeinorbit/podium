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
import {
  asIssueId,
  isMachinePathWithinRoot,
  joinMachinePath,
  type MachineId,
  machinePathsEqual,
  type SessionId,
  type UserId,
} from '@podium/model'
import { BranchTransferFacts, SessionRunCommandBody } from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import { z } from 'zod'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import type { SessionColumnPatch } from '../../store/sessions'
import { NO_LIFECYCLE, type SessionRow } from '../../store/types'
import { applyIssueWorktreeEnd, machineNameOf } from '../issues/issue-worktree-end'
import {
  type CommandEndedContext,
  cancelMachineCommand,
  createMachineCommand,
  getMachineCommand,
  MachineCommandRefusedError,
  type MachineCommandView,
} from '../machine-commands'
import { sandboxSetupForRun } from '../machines/sandbox-setup'
import type { CloneOfStart, CloneOutcome } from '../repos/clone-follow-ups'
import type { SourceRepo } from '../repos/ensure-on-machine'
import { ensureDeliverCommands } from './deliver-command'
import { loginHoldOf, wantHeld } from './login-start'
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
  /** The repository the start's machine lacks, for a start asked for again (POD-9344). */
  sourceRepo: z
    .object({
      machineId: z.string().min(1).max(512),
      path: z.string().min(1).max(4096),
      originUrl: z.string().max(4096).nullable(),
      repoId: z.string().max(512).nullable(),
      prefix: z.string().max(256).nullable(),
      checkoutBranch: z.string().min(1).max(4096).optional(),
    })
    .optional(),
  /**
   * The start waits for the run that makes its issue's worktree (POD-9344): that run's id. The
   * session joined a task whose first agent still waits for the code.
   */
  afterRun: z.string().min(1).max(512).optional(),
  /** How often this start was asked for again (`planned-restart.ts`). */
  attempt: z.number().int().nonnegative().optional(),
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
  followUp: CloneOfStart,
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
  followUp: CloneOfStart,
  outcome: CloneOutcome,
  now: string,
): Promise<void> {
  const sessionId = followUp.sessionId
  const row = await store.sessions.getSession(sessionId)
  // Gone, or it waits on something else now (a stop or a delete ended the wait): nothing to do.
  if (!row || row.deletedAt || row.startWaitsOn !== command.id) return
  const waiting = { startWaitsOn: command.id, machineId: command.machineId }
  const fail = async (reason: string): Promise<void> => {
    const machine = await machineNameOf(store, command.machineId)
    // With its plan: Retry or the next message brings the code first, never an agent without it.
    const sentence = cloneFailureSentence(machine, reason)
    await failWaitingStart(store, scope, row, sentence, now, waiting, true)
  }
  if ('failed' in outcome) return await fail(outcome.failed)
  const read = plannedStartOf(row)
  if (!read) return await fail('the planned start does not read')
  // An issue's start: its worktree is under the cloned repository (POD-9344).
  const plan = await rehomePlan(store, read, outcome.repoPath, now)
  const folder = plan.run.wish.firstStart?.workFolder
  const cwd =
    folder !== undefined
      ? folder.path
      : plan.cwdSuffix.length > 0
        ? joinMachinePath(outcome.repoPath, ...plan.cwdSuffix)
        : outcome.repoPath
  await startPlanned(store, scope, row, { plan, machineId: command.machineId, cwd, waiting }, now)
}

export interface PlannedStep {
  readonly plan: PlannedStart
  readonly machineId: MachineId
  /** The session's folder, when the step before found it. */
  readonly cwd?: string | undefined
  /** What must still hold on the row. */
  readonly waiting: Parameters<SessionStore['sessions']['updateColumns']>[3]
  /** The harness is signed in: its login is what the start waited for. */
  readonly signedIn?: true
}

/**
 * THE ONE LAST STEP OF A PLANNED START, whatever it waited for before: its sandbox, the clone, the
 * branch, the task's worktree. In a cloud sandbox the harness must be signed in first (POD-9336),
 * so the row waits on its login with the same plan (`login-start.ts`, which comes back here);
 * else the wait ends and the run is created. Answers the reason when neither can be.
 */
export async function placePlanned(
  store: SessionStore,
  scope: WriteScope,
  row: SessionRow,
  step: PlannedStep,
): Promise<{ readonly refused: string; readonly row?: SessionRow } | undefined> {
  const { plan, machineId, waiting } = step
  const hold = step.signedIn
    ? undefined
    : await loginHoldOf(
        store,
        row,
        machineId,
        plan.run.wish.firstStart?.workFolder?.repoPath ?? step.cwd ?? row.cwd,
      )
  if (hold && 'refused' in hold) return { refused: hold.refused }
  const placed = await store.sessions.updateColumns(
    scope,
    row.id,
    {
      ...(step.cwd !== undefined && step.cwd !== row.cwd ? { cwd: step.cwd } : {}),
      ...(hold
        ? {
            startWaitsOn: hold.waitsOn,
            startRunJson: JSON.stringify(await repeatablePlan(store, machineId, step)),
          }
        : { startWaitsOn: null, startRunJson: null }),
    },
    waiting,
  )
  if (placed.kind !== 'updated') return undefined
  if (hold) {
    await wantHeld(store, hold, machineId)
    // Let setup travel during an existing login wait. It never holds this row:
    // the daemon checks the latest version at hand-over with its own deadline.
    if (row.ownerUserId) await sandboxSetupForRun(store, machineId, row.ownerUserId)
    return undefined
  }
  const refusal = await createPlannedRun(store, machineId, row.id, plan)
  if (refusal !== undefined) {
    const machine = await machineNameOf(store, machineId)
    return { refused: `Couldn't start on ${machine}: ${refusal}`, row: placed.row }
  }
  // The first prompt was queued while the start waited: it goes now, behind the run.
  await ensureDeliverCommands(store, row.id)
  return undefined
}

/** {@link placePlanned}, with a refusal written as the start's failure. */
export async function startPlanned(
  store: SessionStore,
  scope: WriteScope,
  row: SessionRow,
  step: PlannedStep,
  now: string,
): Promise<void> {
  const refused = await placePlanned(store, scope, row, step)
  if (refused === undefined) return
  if (refused.row) {
    return await writeFailure(store, scope, refused.row, refused.refused, now, {
      machineId: step.machineId,
      status: 'starting',
    })
  }
  const plan = await repeatablePlan(store, step.machineId, step)
  await failWaitingStart(
    store,
    scope,
    { ...row, startRunJson: JSON.stringify(plan) },
    refused.refused,
    now,
    step.waiting,
    true,
  )
}

/**
 * A plan whose code is on the machine, as a start asked for again reads it (`planned-restart.ts`):
 * it waits for no other run any more, and names the repository it starts in.
 */
export async function repeatablePlan(
  store: SessionStore,
  machineId: MachineId,
  step: Pick<PlannedStep, 'plan' | 'cwd'>,
): Promise<PlannedStart> {
  const { afterRun: _done, ...plan } = step.plan
  if (plan.sourceRepo) return plan
  const folder = plan.run.wish.firstStart?.workFolder?.repoPath ?? step.cwd
  if (folder === undefined) return plan
  const [repo] = (await store.repos.listRepos(machineId))
    .filter((candidate) => isMachinePathWithinRoot(candidate.path, folder))
    .sort((a, b) => b.path.length - a.path.length)
  if (!repo) return plan
  const { path, originUrl, repoId } = repo
  return {
    ...plan,
    sourceRepo: {
      machineId,
      path,
      originUrl: originUrl ?? null,
      repoId: repoId ?? null,
      prefix: repo.prefix ?? null,
    },
  }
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
  keepPlan = false,
): Promise<void> {
  const written = await store.sessions.updateColumns(
    scope,
    row.id,
    {
      ...failedStartColumns(row, failure, now),
      ...(keepPlan ? { startRunJson: row.startRunJson ?? null } : {}),
    },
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
 * The planned run moved to the repository's real path on the target, and the issue's columns the
 * start wrote with it (`repoPath`, `worktreePath`), each only while it still holds the start's
 * value. Unchanged when the start already planned that path.
 */
export async function rehomePlan(
  store: SessionStore,
  plan: PlannedStart,
  repoPath: string,
  now: string,
): Promise<PlannedStart> {
  const folder = plan.run.wish.firstStart?.workFolder
  const written = plan.run.wish.issueWorktree
  if (!folder || machinePathsEqual(folder.repoPath, repoPath)) return plan
  const path = worktreePathFor(repoPath, folder.branch)
  if (written) {
    await store.issues.applyWorktreeEnd(
      asIssueId(written.issueId),
      {
        repoPath: { wrote: written.wrote.repoPath, to: repoPath },
        worktreePath: { wrote: written.wrote.worktreePath, to: path },
      },
      now,
    )
  }
  const firstStart = plan.run.wish.firstStart
  return {
    ...plan,
    run: {
      ...plan.run,
      wish: {
        ...plan.run.wish,
        ...(firstStart
          ? { firstStart: { ...firstStart, workFolder: { ...folder, repoPath, path } } }
          : {}),
        ...(written
          ? {
              issueWorktree: {
                ...written,
                wrote: { ...written.wrote, repoPath, worktreePath: path },
              },
            }
          : {}),
      },
    },
  }
}

/** An issue's worktree under a repository: `<repo>/.worktrees/<branch with / as ->`. */
export function worktreePathFor(repoPath: string, branch: string): string {
  return joinMachinePath(repoPath, '.worktrees', branch.replace(/\//g, '-'))
}

/**
 * A START THAT WAITED FAILED, in the transaction that ended what it waited on: the failure on the
 * row, the issue put back as one whose work folder was never reached, and the same failure for the
 * sessions that joined the task meanwhile and waited for this start's worktree.
 */
export async function failWaitingStart(
  store: SessionStore,
  scope: WriteScope,
  row: SessionRow,
  failure: string,
  now: string,
  condition: Parameters<SessionStore['sessions']['updateColumns']>[3],
  /** Keep the plan on the row: the start can be asked for again (`planned-restart.ts`). */
  keepPlan = false,
): Promise<void> {
  const plan = plannedStartOf(row)
  await writeFailure(store, scope, row, failure, now, condition, keepPlan)
  const issueWorktree = plan?.run.wish.issueWorktree
  if (issueWorktree) {
    await applyIssueWorktreeEnd(store, {
      command: { id: plan.runId, machineId: row.machineId },
      write: issueWorktree,
      end: { kind: 'not-reached' },
      otherOpenSessions: false,
      now,
    })
  }
  if (plan)
    await continueAfterIssueRun(store, scope, row, plan.runId, { failed: failure }, now, keepPlan)
}

/**
 * THE RUN THAT MAKES AN ISSUE'S WORKTREE ENDED, or never will run: the sessions of the issue that
 * wait for it (`PlannedStart.afterRun`) start in the worktree, or fail with its sentence. In the
 * ending transaction, rows only.
 */
export async function continueAfterIssueRun(
  store: SessionStore,
  scope: WriteScope,
  of: Pick<SessionRow, 'id' | 'issueId' | 'machineId'>,
  runId: string,
  outcome:
    | { readonly worktreePath: string; readonly repoPath: string }
    | { readonly failed: string },
  now: string,
  keepPlan = false,
): Promise<void> {
  if (!of.issueId) return
  const waiting = (await store.sessions.findSessionsByIssueIds([of.issueId])).filter(
    (row) => !row.deletedAt && row.startWaitsOn === runId && row.id !== of.id,
  )
  for (const row of waiting) {
    const condition = { startWaitsOn: runId, machineId: row.machineId }
    const plan = plannedStartOf(row)
    if ('failed' in outcome || !plan) {
      const failure =
        'failed' in outcome ? outcome.failed : "Couldn't start: the plan does not read"
      await writeFailure(store, scope, row, failure, now, condition, keepPlan)
      continue
    }
    const first = plan.run.wish.firstStart
    const folder = first?.workFolder
    const run: SessionRunCommandBody =
      first && folder
        ? {
            ...plan.run,
            wish: {
              ...plan.run.wish,
              firstStart: {
                ...first,
                workFolder: { ...folder, repoPath: outcome.repoPath, path: outcome.worktreePath },
              },
            },
          }
        : plan.run
    // The columns it would write are the ones the first start's end just wrote.
    const { issueWorktree: _written, ...wish } = run.wish
    await startPlanned(
      store,
      scope,
      row,
      {
        plan: { ...plan, run: { ...run, wish } },
        machineId: row.machineId,
        cwd: outcome.worktreePath,
        waiting: condition,
      },
      now,
    )
  }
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
  keepPlan = false,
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
      startRunJson: keepPlan ? (row.startRunJson ?? null) : null,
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
    command.kind !== 'cloud.projectSetup' && // Other starts can share this one setup.
    (!command.handedOver || command.kind.startsWith('branch.'))
  ) {
    await cancelMachineCommand(store, waitsOn)
  }
  return true
}
