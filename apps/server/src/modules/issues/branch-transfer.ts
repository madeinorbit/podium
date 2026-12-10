/**
 * BRINGING AN ISSUE'S BRANCH TO ANOTHER MACHINE IS SAVED WORK (POD-8071): three machine commands,
 * each created by the end of the one before it, by code that reads and writes rows only. No
 * server process carries the bytes or waits.
 *
 * THE SUBJECT is the source machine, a repository path there and a commit (a checkout with no
 * origin has no repository id). What arrives on the target is objects: no branch of the target is
 * created or moved, and the run that follows makes the issue's work folder from the COMMIT ID.
 *
 * THE LEGS, each id naming one run of one leg (rule 3c): `<transfer id>` is
 * `<session id>:s<lifecycle revision>` for an issue's start (the clone of POD-8115 counts its
 * starts the same way) and `<session id>:r<seq of the failed run>` for a resume, so asking twice
 * for the same run is the same command and every later run gets new ids.
 *
 * | id                                 | kind            | machine | partition                          |
 * |------------------------------------|-----------------|---------|------------------------------------|
 * | `branch:<tid>:tips:<round>`        | `branch.tips`   | target  | `branchxfer:<target>:<repo path>`  |
 * | `branch:<tid>:export:<round>`      | `branch.export` | source  | `branchxfer:<source>:<repo path>`  |
 * | `branch:<tid>:import`              | `branch.import` | target  | `branchxfer:<target>:<repo path>`  |
 *
 * One partition per machine and repository: two transfers into one repository never overlap, and
 * none of them waits behind a `repo:` command (the export only reads; rule 17).
 *
 * THE CHAIN, one end handler per kind, each in its ending transaction, each a total function of
 * the end state:
 *
 * | ended                     | succeeded                                   | otherwise                                |
 * |---------------------------|---------------------------------------------|------------------------------------------|
 * | `repo.clone` (`eff_clone-branch_…`) | `branch.tips` round 1 at the cloned path | finish(failed)                   |
 * | `branch.tips` round r     | `branch.export` round r, basis = `have`    | finish(failed)                           |
 * | `branch.export`           | `empty`: finish(done); else share the file, `branch.import` | round 1 `no-common-base`: `branch.tips` round 2 asking about the source's tips; else finish(failed) |
 * | `branch.import`           | finish(done)                                | finish(failed)                           |
 *
 * A refused next command is finish(failed, <refusal>). Each step writes the session column
 * `start_waits_on` = the id of the command it created, WHERE `start_waits_on` = the leg that ended
 * (the first step: with the row, or WHERE it is NULL). An end of a leg that is not the one the row
 * names (a stop, a delete, a transfer already finished) changes nothing but deleting the flow's
 * files. {@link finish} clears the column and deletes the pack's file rows in the same
 * transaction, with every outcome (rule 18).
 *
 * THE TWO CALLERS ({@link finish} holds both continuations, a closed switch on `for`):
 * - `start`: an issue's start on a machine that is not its branch's home (`IssueGitWorkflow`
 *   writes the session `starting` with the planned run in `start_run_json`). done: the planned
 *   run, its work folder made from the commit id. failed: the start failure on the row, and the
 *   issue's start is put back as a failed work folder puts it back (POD-8068).
 * - `resume`: a run that failed `missing-branch` on a machine that is not the issue's home
 *   (`run-end.ts`). done: ONE second run of the same start, carrying `afterTransfer` (its own
 *   `missing-branch` is final). failed: the start failure.
 *
 * TIME LIMITS (rule 16): every leg of a person's start must be handed over within
 * {@link BRANCH_START_BY_MS}; the background worker's expiry ends it, and the chain ends there
 * too. After the hand-over each daemon handler ends itself (tips 60 s, export and import 15 min,
 * `timed-out`). A machine lost after the hand-over: the session names the step and the machine it
 * waits for; a stop or delete of the session cancels the leg the row names.
 *
 * Every role loads this module (`ledger-composition.ts`): the kinds and their end handlers are
 * defined at module load wherever a command of theirs can be created or ended. Nothing here
 * throws for an expected case (rule 3b).
 */
import { createLogger } from '@podium/logger'
import {
  asIssueId,
  joinMachinePath,
  type MachineId,
  machinePathsEqual,
  type SessionId,
  type UserId,
} from '@podium/model'
import {
  BRANCH_BUNDLE_FILE,
  BRANCH_BUNDLE_MAX_BYTES,
  BranchExportCommandBody,
  BranchExportCommandResult,
  BranchExportFailure,
  BranchImportCommandBody,
  BranchImportCommandResult,
  BranchTipsCommandBody,
  BranchTipsCommandResult,
  type BranchTransferFacts,
  type MachineCommandKind,
  SessionRunCommandBody,
} from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import { asSystemWrite } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import { NO_LIFECYCLE, type SessionRow } from '../../store/types'
import {
  type CommandEndedContext,
  cancelMachineCommand,
  createMachineCommand,
  defineCommandKind,
  deleteCommandFiles,
  getMachineCommand,
  MachineCommandRefusedError,
  type MachineCommandView,
  onCommandEnded,
  shareCommandFile,
} from '../machine-commands'
import type { CloneFollowUp, CloneOutcome } from '../repos/clone-follow-ups'
import { ensureRepoOnMachine, type SourceRepo } from '../repos/ensure-on-machine'
import {
  createPlannedRun,
  type PlannedStart,
  plannedStartOf,
  writeFailure,
} from '../sessions/clone-start'
import { ensureDeliverCommands } from '../sessions/deliver-command'
import { branchLegId, branchLegOf, resumeTransferId } from './branch-transfer-ids'
import { applyIssueWorktreeEnd, machineNameOf } from './issue-worktree-end'

const log = createLogger('server:branch-transfer')

export const BRANCH_TIPS_KIND = 'branch.tips' as const satisfies MachineCommandKind
export const BRANCH_EXPORT_KIND = 'branch.export' as const satisfies MachineCommandKind
export const BRANCH_IMPORT_KIND = 'branch.import' as const satisfies MachineCommandKind

/** Each leg of a person's start must reach its machine within two minutes. */
export const BRANCH_START_BY_MS = 2 * 60_000

/** The system writer of the session columns the chain writes. */
const ORIGIN = 'sessions.lifecycle'

/** The commands of a transfer that can hold a file (rule 18 deletes them all). */
const fileLegs = (transferId: string): string[] => [
  branchLegId.export(transferId, 1),
  branchLegId.export(transferId, 2),
  branchLegId.import(transferId),
]

/** Transfers on one machine into or out of one repository run one at a time. */
export const branchPartition = (machineId: MachineId | string, repoPath: string): string =>
  `branchxfer:${machineId}:${repoPath}`

/** Round 1's candidates: the commit itself when it is an id, then the transfer's ref names. */
export const tipsCandidates = (facts: BranchTransferFacts): string[] =>
  [
    ...new Set([
      ...(/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(facts.commit) ? [facts.commit] : []),
      ...facts.candidates,
    ]),
  ].slice(0, 8)

/** What a person reads when the transfer did not bring the branch. */
export const branchFailureSentence = (machine: string, reason: string): string =>
  `Couldn't start: the branch could not be sent to ${machine} (${reason})`

// ---- reading -----------------------------------------------------------------------------------

/** The transfer facts a leg's body carries, or `undefined`. */
function factsOf(command: MachineCommandView): BranchTransferFacts | undefined {
  const body = command.body as { transfer?: unknown } | null
  const parsed = (
    command.kind === BRANCH_TIPS_KIND
      ? BranchTipsCommandBody
      : command.kind === BRANCH_EXPORT_KIND
        ? BranchExportCommandBody
        : BranchImportCommandBody
  ).safeParse(body)
  return parsed.success ? parsed.data.transfer : undefined
}

/** The row, when it still waits on `commandId`. */
async function waitingRow(
  store: SessionStore,
  sessionId: string,
  commandId: string,
): Promise<SessionRow | undefined> {
  const row = await store.sessions.getSession(sessionId as SessionId)
  return row && !row.deletedAt && row.startWaitsOn === commandId ? row : undefined
}

/** Why a leg ended other than as the next step needs, as a person reads it. */
async function reasonOf(store: SessionStore, command: MachineCommandView): Promise<string> {
  const machine = await machineNameOf(store, command.machineId)
  switch (command.state) {
    case 'expired':
      return `${machine} did not connect in time`
    case 'cancelled':
      return 'cancelled'
    case 'unknown':
      return command.reason ?? `${machine} could not tell how it ended`
    default:
      return command.reason ?? 'failed'
  }
}

// ---- writing -----------------------------------------------------------------------------------

/** One commit of the ledger's system writer, in the ending transaction. */
async function commit(ctx: CommandEndedContext, write: (scope: WriteScope) => Promise<void>) {
  await asSystemWrite(async () => await ctx.ledger.writes.system(ORIGIN).commit({ write }))
}

/** A leg to create: its id, machine, kind, partition and body. */
interface LegInput {
  readonly id: string
  readonly machineId: MachineId
  readonly kind: MachineCommandKind
  readonly partition: string
  readonly body: unknown
}

/** Create a leg; its id, or the reason it was refused (a broken invariant included). */
async function createLeg(
  store: SessionStore,
  facts: BranchTransferFacts,
  onBehalfOf: UserId | null,
  leg: LegInput,
): Promise<{ readonly id: string } | { readonly refused: string }> {
  try {
    const created = await createMachineCommand(store, {
      id: leg.id,
      machineId: leg.machineId,
      kind: leg.kind,
      partition: leg.partition,
      body: leg.body,
      ...(onBehalfOf === null ? {} : { onBehalfOf }),
      ...(facts.startByMs !== undefined ? { startBy: Date.now() + facts.startByMs } : {}),
    })
    if (!created.created && created.command.endedAt !== null) {
      // One id names one run of one leg (rule 3c): an ended one under it is a broken invariant.
      log.error('a branch transfer leg had already ended when its step came', { id: leg.id })
      return { refused: 'internal error, transfer already ended' }
    }
    return { id: created.command.id }
  } catch (error) {
    // The refusal as a person reads it (`16 commands already wait in …`).
    if (error instanceof MachineCommandRefusedError) return { refused: error.message }
    throw error
  }
}

const tipsLeg = (facts: BranchTransferFacts, repoPath: string, round: 1 | 2, ask?: string[]) => {
  const transfer = { ...facts, targetRepoPath: repoPath }
  return {
    id: branchLegId.tips(facts.id, round),
    machineId: facts.targetMachineId as MachineId,
    kind: BRANCH_TIPS_KIND,
    partition: branchPartition(facts.targetMachineId, repoPath),
    body: (round === 1
      ? { round: 1, repoPath, candidates: tipsCandidates(facts), transfer }
      : { round: 2, repoPath, ask: ask ?? [], transfer }) satisfies BranchTipsCommandBody,
  }
}

/**
 * THE NEXT STEP, in the ending transaction: create the leg, and move the row's `start_waits_on`
 * from the leg that ended to it. A refusal is the flow's failure.
 */
async function step(
  ctx: CommandEndedContext,
  scope: WriteScope,
  ended: MachineCommandView,
  facts: BranchTransferFacts,
  leg: LegInput,
): Promise<boolean> {
  const created = await createLeg(ctx.store, facts, ended.onBehalfOf, leg)
  if ('refused' in created) {
    await finish(ctx, scope, facts, ended.id, { failed: created.refused })
    return false
  }
  const moved = await ctx.store.sessions.updateColumns(
    scope,
    facts.sessionId as SessionId,
    { startWaitsOn: created.id },
    { startWaitsOn: ended.id },
  )
  if (moved.kind !== 'updated') {
    // The row moved on in this same transaction: the new leg serves nothing.
    await cancelMachineCommand(ctx.store, created.id)
    return false
  }
  return true
}

/** How a transfer ended, for {@link finish}. */
export type TransferOutcome = { readonly done: string } | { readonly failed: string }

/**
 * THE END OF A TRANSFER, with any outcome, in the ending transaction: the pack's file rows go,
 * then the continuation of the caller the transfer serves runs, WHERE the row still waits on
 * `endedId`. A row that moved on (stopped, deleted, another start) gets nothing more.
 */
export async function finish(
  ctx: CommandEndedContext,
  scope: WriteScope,
  facts: BranchTransferFacts,
  endedId: string,
  outcome: TransferOutcome,
  now: string = new Date().toISOString(),
): Promise<void> {
  const { store } = ctx
  await deleteCommandFiles(store, fileLegs(facts.id))
  const row = await waitingRow(store, facts.sessionId, endedId)
  if (!row) return
  const target = facts.targetMachineId as MachineId
  const waiting = { startWaitsOn: endedId, machineId: target }
  const failWith = async (reason: string, plan?: PlannedStart): Promise<void> => {
    const machine = await machineNameOf(store, target)
    await writeFailure(store, scope, row, branchFailureSentence(machine, reason), now, waiting)
    const issueWorktree = plan?.run.wish.issueWorktree
    if (issueWorktree) {
      // The issue's start is put back as a start whose work folder was never reached.
      await applyIssueWorktreeEnd(store, {
        command: { id: endedId, machineId: target },
        write: issueWorktree,
        end: { kind: 'not-reached' },
        otherOpenSessions: false,
        now,
      })
    }
  }
  switch (facts.for) {
    case 'start': {
      const plan = plannedStartOf(row)
      if ('failed' in outcome) return await failWith(outcome.failed, plan)
      if (!plan) return await failWith('the planned start does not read')
      const folder = plan.run.wish.firstStart?.workFolder
      const run: SessionRunCommandBody = {
        ...plan.run,
        wish: {
          ...plan.run.wish,
          afterTransfer: true,
          ...(plan.run.wish.firstStart && folder
            ? {
                firstStart: {
                  ...plan.run.wish.firstStart,
                  workFolder: { ...folder, create: { startPoint: outcome.done } },
                },
              }
            : {}),
        },
      }
      return await startRun(ctx, scope, row, waiting, { ...plan, run }, now)
    }
    case 'resume': {
      if ('failed' in outcome) return await failWith(outcome.failed)
      const failedRun = facts.retryOf ? await getMachineCommand(store, facts.retryOf) : undefined
      const parsed = SessionRunCommandBody.safeParse(failedRun?.body)
      const first = parsed.success ? parsed.data.wish.firstStart : undefined
      if (!parsed.success || !first?.workFolder || !failedRun?.onBehalfOf) {
        return await failWith('the start to repeat is gone')
      }
      // The same start again, its work folder made from the commit id. The issue's columns were
      // put back by the first run's end; this run writes none.
      const { issueWorktree: _dropped, ...wish } = parsed.data.wish
      const run: SessionRunCommandBody = {
        sessionId: parsed.data.sessionId,
        wish: {
          ...wish,
          afterTransfer: true,
          firstStart: {
            ...first,
            workFolder: { ...first.workFolder, create: { startPoint: outcome.done } },
          },
        },
      }
      const plan: PlannedStart = {
        runId: `session-run:${facts.sessionId}:transfer:${facts.id}`,
        run,
        onBehalfOf: failedRun.onBehalfOf,
        cwdSuffix: [],
      }
      return await startRun(ctx, scope, row, waiting, plan, now)
    }
  }
}

/** The run that follows a transfer: the wait is cleared, then the run is created. */
async function startRun(
  ctx: CommandEndedContext,
  scope: WriteScope,
  row: SessionRow,
  waiting: { readonly startWaitsOn: string; readonly machineId: MachineId },
  plan: PlannedStart,
  now: string,
): Promise<void> {
  const { store } = ctx
  const cwd = plan.run.wish.firstStart?.workFolder?.path
  const placed = await store.sessions.updateColumns(
    scope,
    row.id,
    { startWaitsOn: null, startRunJson: null, ...(cwd && cwd !== row.cwd ? { cwd } : {}) },
    waiting,
  )
  if (placed.kind !== 'updated') return
  const refusal = await createPlannedRun(store, waiting.machineId, row.id, plan)
  if (refusal === undefined) {
    // A prompt queued while the start waited goes now, behind the run.
    await ensureDeliverCommands(store, row.id)
    return
  }
  const machine = await machineNameOf(store, waiting.machineId)
  await writeFailure(store, scope, placed.row, `Couldn't start on ${machine}: ${refusal}`, now, {
    machineId: waiting.machineId,
    status: 'starting',
  })
}

// ---- the end handlers --------------------------------------------------------------------------

/**
 * The leg's transfer, while the row waits on it; otherwise `undefined`, and the flow's files go
 * when the row waits on no leg of this transfer any more (a late export's file included). The
 * same end applied again finds the row on a later leg of its own transfer: that leg's pack stays.
 */
async function legOf(
  ctx: CommandEndedContext,
  command: MachineCommandView,
): Promise<BranchTransferFacts | undefined> {
  const leg = branchLegOf(command.id)
  if (!leg) return undefined
  const facts = factsOf(command)
  const row = facts ? await ctx.store.sessions.getSession(facts.sessionId as SessionId) : undefined
  const live = row && !row.deletedAt ? row.startWaitsOn : null
  if (facts && live === command.id) return facts
  if (live === null || live === undefined || branchLegOf(live)?.transferId !== leg.transferId) {
    await deleteCommandFiles(ctx.store, fileLegs(leg.transferId))
  }
  return undefined
}

/** `branch.tips` ended: the export of the same round follows with what the target has. */
export async function branchTipsEnded(
  command: MachineCommandView,
  ctx: CommandEndedContext,
): Promise<void> {
  const facts = await legOf(ctx, command)
  if (!facts) return
  const round = branchLegOf(command.id)?.round ?? 1
  await commit(ctx, async (scope) => {
    const have = BranchTipsCommandResult.safeParse(command.result)
    if (command.state !== 'succeeded' || !have.success) {
      return await finish(ctx, scope, facts, command.id, {
        failed: command.state === 'succeeded' ? 'tips-failed' : await reasonOf(ctx.store, command),
      })
    }
    const source = facts.sourceMachineId as MachineId
    await step(ctx, scope, command, facts, {
      id: branchLegId.export(facts.id, round),
      machineId: source,
      kind: BRANCH_EXPORT_KIND,
      partition: branchPartition(source, facts.sourceRepoPath),
      body: {
        round,
        repoPath: facts.sourceRepoPath,
        commit: facts.commit,
        basis: have.data.have,
        candidates: facts.candidates,
        transfer: facts,
      } satisfies BranchExportCommandBody,
    })
  })
}

/** `branch.export` ended: the import follows with the pack, round 2, or the end. */
export async function branchExportEnded(
  command: MachineCommandView,
  ctx: CommandEndedContext,
): Promise<void> {
  const facts = await legOf(ctx, command)
  if (!facts) return
  const round = branchLegOf(command.id)?.round ?? 1
  const targetRepoPath = facts.targetRepoPath
  await commit(ctx, async (scope) => {
    if (command.state !== 'succeeded') {
      const failure = BranchExportFailure.safeParse(command.result)
      if (
        command.state === 'failed' &&
        command.reason === 'no-common-base' &&
        round === 1 &&
        targetRepoPath !== undefined
      ) {
        const ask = failure.success ? (failure.data.tips ?? []) : []
        await step(ctx, scope, command, facts, tipsLeg(facts, targetRepoPath, 2, ask))
        return
      }
      return await finish(ctx, scope, facts, command.id, {
        failed: await reasonOf(ctx.store, command),
      })
    }
    const made = BranchExportCommandResult.safeParse(command.result)
    if (!made.success || targetRepoPath === undefined) {
      return await finish(ctx, scope, facts, command.id, { failed: 'export-failed' })
    }
    if (made.data.empty) return await finish(ctx, scope, facts, command.id, { done: made.data.tip })
    const target = facts.targetMachineId as MachineId
    const importId = branchLegId.import(facts.id)
    const waits = await step(ctx, scope, command, facts, {
      id: importId,
      machineId: target,
      kind: BRANCH_IMPORT_KIND,
      partition: branchPartition(target, targetRepoPath),
      body: {
        repoPath: targetRepoPath,
        tip: made.data.tip,
        transfer: facts,
      } satisfies BranchImportCommandBody,
    })
    if (!waits) return
    // The same end applied again finds the file shared already.
    if (await ctx.store.machineCommandFiles.get(importId, BRANCH_BUNDLE_FILE)) return
    const shared = await shareCommandFile(ctx.store, {
      from: { commandId: command.id, name: BRANCH_BUNDLE_FILE },
      to: { commandId: importId, name: BRANCH_BUNDLE_FILE },
    })
    if (!shared) {
      // The export reported a pack it did not write whole: the import could read nothing.
      await finish(ctx, scope, facts, importId, { failed: 'export-failed' })
      await cancelMachineCommand(ctx.store, importId)
    }
  })
}

/** `branch.import` ended: the transfer ends. */
export async function branchImportEnded(
  command: MachineCommandView,
  ctx: CommandEndedContext,
): Promise<void> {
  const facts = await legOf(ctx, command)
  if (!facts) return
  await commit(ctx, async (scope) => {
    const imported = BranchImportCommandResult.safeParse(command.result)
    await finish(
      ctx,
      scope,
      facts,
      command.id,
      command.state === 'succeeded' && imported.success
        ? { done: imported.data.tip }
        : { failed: await reasonOf(ctx.store, command) },
    )
  })
}

/**
 * THE CLONE OF A TRANSFER'S TARGET ENDED (POD-8115's switch, `clone-follow-ups.ts`): the issue and
 * the planned run are moved to the cloned repository's path, then the first leg follows; or the
 * transfer ends with the clone's reason.
 */
export async function continueTransferAfterClone(
  command: MachineCommandView,
  ctx: CommandEndedContext,
  followUp: CloneFollowUp,
  outcome: CloneOutcome,
  now: string = new Date().toISOString(),
): Promise<void> {
  const { store } = ctx
  const row = await waitingRow(store, followUp.sessionId, command.id)
  const plan = row ? plannedStartOf(row) : undefined
  const facts = plan?.transfer
  if (!row || !facts) return
  await commit(ctx, async (scope) => {
    if ('failed' in outcome) {
      return await finish(ctx, scope, facts, command.id, { failed: outcome.failed }, now)
    }
    const repoPath = outcome.repoPath
    const moved = await rehomePlan(store, plan, repoPath, now)
    const transfer: BranchTransferFacts = { ...facts, targetRepoPath: repoPath }
    const created = await createLeg(
      store,
      transfer,
      command.onBehalfOf,
      tipsLeg(transfer, repoPath, 1),
    )
    if ('refused' in created) {
      return await finish(ctx, scope, facts, command.id, { failed: created.refused }, now)
    }
    const cwd = moved.run.wish.firstStart?.workFolder?.path
    const placed = await store.sessions.updateColumns(
      scope,
      row.id,
      {
        startWaitsOn: created.id,
        startRunJson: JSON.stringify({ ...moved, transfer }),
        ...(cwd && cwd !== row.cwd ? { cwd } : {}),
      },
      { startWaitsOn: command.id, machineId: command.machineId },
    )
    if (placed.kind !== 'updated') await cancelMachineCommand(store, created.id)
  })
}

/**
 * The planned run moved to the repository's real path on the target, and the issue's columns the
 * start wrote with it (`repoPath`, `worktreePath`), each only while it still holds the start's
 * value. Unchanged when the start already planned that path.
 */
async function rehomePlan(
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

// ---- the openers -------------------------------------------------------------------------------

/**
 * AN ISSUE'S START THAT NEEDS ITS BRANCH FROM ANOTHER MACHINE, as `IssueGitWorkflow` plans it from
 * rows: the source's repository row, what to bring, and the target's repository path when it is
 * registered there. The session start fills in the session, the issue and the target machine.
 */
export interface StartTransfer {
  readonly sourceRepo: SourceRepo
  /** A ref name on the source (the issue's branch, or the parent branch for a new branch). */
  readonly commit: string
  readonly candidates: readonly string[]
  readonly targetRepoPath?: string
  readonly startByMs?: number
}

/** What opening a transfer did: the command the row waits on, or why it could not. */
export type OpenedTransfer =
  | { readonly waitsOn: string; readonly facts: BranchTransferFacts }
  | { readonly refused: string; readonly message: string }

/**
 * THE FIRST STEP, in the caller's transaction, rows only: the target's repository is known (by
 * path, which also serves a checkout with no origin) and `branch.tips` round 1 is created; or the
 * repository is cloned first (`ensureRepoOnMachine`, the clone's id names this transfer) and its
 * end creates the tips. The caller writes `start_waits_on` = `waitsOn` on the row.
 */
export async function openBranchTransfer(
  store: SessionStore,
  input: {
    readonly facts: BranchTransferFacts
    /** The source's repository row, for a clone when the target has none. */
    readonly sourceRepo?: SourceRepo
    readonly onBehalfOf: UserId | null
    /** The clone's run number (the start's revision). */
    readonly run: number
  },
): Promise<OpenedTransfer> {
  let facts = input.facts
  if (facts.targetRepoPath === undefined) {
    if (!input.sourceRepo || input.onBehalfOf === null) {
      return { refused: 'missing-repository', message: 'The repository is not on that machine' }
    }
    const ensured = await ensureRepoOnMachine(store, {
      sourceRepo: input.sourceRepo,
      machineId: facts.targetMachineId as MachineId,
      onBehalfOf: input.onBehalfOf,
      followUp: { kind: 'branch', sessionId: facts.sessionId as SessionId, run: input.run },
    })
    if ('refused' in ensured) return { refused: ensured.refused, message: ensured.message }
    if ('cloning' in ensured) return { waitsOn: ensured.cloning.commandId, facts }
    facts = { ...facts, targetRepoPath: ensured.present.repoPath }
  }
  const repoPath = facts.targetRepoPath as string
  const created = await createLeg(store, facts, input.onBehalfOf, tipsLeg(facts, repoPath, 1))
  if ('refused' in created) {
    return { refused: created.refused, message: `Couldn't ask the machine: ${created.refused}` }
  }
  return { waitsOn: created.id, facts }
}

/**
 * A RUN THAT FAILED `missing-branch` (`run-end.ts`), in its ending transaction: when the run is a
 * first start with a work folder, did not follow a transfer, and the issue's home is another
 * machine, a transfer `for: resume` starts from there and the row waits on it. `true` when it
 * did: the run's end then writes no failure.
 */
export async function startResumeTransfer(
  store: SessionStore,
  scope: WriteScope,
  input: {
    readonly command: MachineCommandView
    readonly body: SessionRunCommandBody
    readonly row: SessionRow
    /** `missing-branch`: the commit the branch was last known at. */
    readonly commit?: string
  },
): Promise<boolean> {
  const { command, body, row } = input
  const folder = body.wish.firstStart?.workFolder
  if (!folder || body.wish.afterTransfer || row.startWaitsOn) return false
  const issue = await store.issues.getIssueLive(folder.issueId)
  const home = issue?.machineId
  if (!issue || issue.deletedAt || !home || home === command.machineId || !issue.repoPath) {
    return false
  }
  const branch = folder.branch
  const facts: BranchTransferFacts = {
    id: resumeTransferId(row.id, command.seq),
    for: 'resume',
    sessionId: row.id,
    issueId: issue.id,
    sourceMachineId: home,
    sourceRepoPath: issue.repoPath,
    targetMachineId: command.machineId,
    targetRepoPath: folder.repoPath,
    commit: input.commit ?? `refs/heads/${branch}`,
    candidates: [
      ...(issue.parentBranch ? [`refs/heads/${issue.parentBranch}`] : []),
      `refs/heads/${branch}`,
    ],
    retryOf: command.id,
    // A start a person or an agent asked for answers in minutes; one a message woke waits.
    ...(body.wish.origin === 'queued-message' ? {} : { startByMs: BRANCH_START_BY_MS }),
  }
  const opened = await openBranchTransfer(store, {
    facts,
    onBehalfOf: command.onBehalfOf,
    run: command.seq,
  })
  if ('refused' in opened) return false
  const waits = await store.sessions.updateColumns(
    scope,
    row.id,
    { startWaitsOn: opened.waitsOn },
    { startWaitsOn: null, machineId: command.machineId },
  )
  if (waits.kind !== 'updated') {
    await cancelMachineCommand(store, opened.waitsOn)
    return false
  }
  return true
}

/** The revision a start's transfer is numbered by. */
export const startRevisionOf = (row: Pick<SessionRow, 'lifecycle'>): number =>
  (row.lifecycle ?? NO_LIFECYCLE).revision

// ---- the kinds ---------------------------------------------------------------------------------

// Each leg does work for the member the start is for: the hand-over checks again that they may
// use the leg's machine (rule 19).
defineCommandKind<BranchTipsCommandBody>({
  kind: BRANCH_TIPS_KIND,
  schema: BranchTipsCommandBody,
  recheck: 'use',
})
onCommandEnded(BRANCH_TIPS_KIND, branchTipsEnded)

defineCommandKind<BranchExportCommandBody>({
  kind: BRANCH_EXPORT_KIND,
  schema: BranchExportCommandBody,
  recheck: 'use',
  // The pack's rows stay until the transfer ends, which deletes them in its transaction (rule 18).
  files: {
    out: { [BRANCH_BUNDLE_FILE]: { maxBytes: BRANCH_BUNDLE_MAX_BYTES, removeAt: 'flow-end' } },
  },
})
onCommandEnded(BRANCH_EXPORT_KIND, branchExportEnded)

defineCommandKind<BranchImportCommandBody>({
  kind: BRANCH_IMPORT_KIND,
  schema: BranchImportCommandBody,
  recheck: 'use',
  files: {
    in: { [BRANCH_BUNDLE_FILE]: { maxBytes: BRANCH_BUNDLE_MAX_BYTES, removeAt: 'flow-end' } },
  },
})
onCommandEnded(BRANCH_IMPORT_KIND, branchImportEnded)
