/**
 * A FIRST START THAT NEVER RAN, ASKED FOR AGAIN (POD-9344; docs/design/cloud-sandboxes.md 3.3 and
 * 4): on the same machine, when its sandbox is made again, or on another one ("Run on a machine
 * instead"). The failed start kept its plan on the row (`start_run_json`): the session, its queued
 * first prompt and the planned worktree are the same; the repository's clone or the branch's
 * transfer is asked for under a new number, and the run follows as after any clone.
 *
 * Rows only, in the caller's transaction; callable in any server process.
 */
import {
  asIssueId,
  type MachineId,
  machinePathsEqual,
  type RepoId,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { WriteScope } from '@podium/sync'
import type { SessionStore } from '../../store'
import { NO_LIFECYCLE, type SessionRow } from '../../store/types'
import { openBranchTransfer } from '../issues/branch-transfer'
import { startTransferId } from '../issues/branch-transfer-ids'
import { ensureRepoOnMachine, type SourceRepo } from '../repos/ensure-on-machine'
import { createPlannedRun, type PlannedStart, plannedStartOf, rehomePlan } from './clone-start'
import { ensureDeliverCommands } from './deliver-command'

/** The plan of a start that failed before it ran, or undefined for any other session. */
export function restartablePlan(row: SessionRow): PlannedStart | undefined {
  if (row.deletedAt || row.status !== 'exited' || row.startWaitsOn) return undefined
  const plan = plannedStartOf(row)
  return plan?.sourceRepo !== undefined || plan?.afterRun !== undefined ? plan : undefined
}

/** Start `row` again on `target`. A sentence when it cannot; then nothing must be committed. */
export async function restartPlannedStart(
  store: SessionStore,
  scope: WriteScope,
  row: SessionRow,
  target: MachineId,
  now: string = new Date().toISOString(),
): Promise<{ readonly refused: string } | undefined> {
  const read = restartablePlan(row)
  if (read === undefined) return { refused: 'This session has no start to repeat.' }
  const attempt = (read.attempt ?? 0) + 1
  const plan = await issueStartAgain(store, { ...read, attempt }, target, now)
  const placed = await store.sessions.updateColumns(
    scope,
    row.id,
    {
      status: 'starting',
      machineId: target,
      exitCode: null,
      spawnFailure: null,
      lifecycleFailure: null,
      stoppedAt: null,
      stopReason: null,
    },
    { status: 'exited', startWaitsOn: null, machineId: row.machineId },
  )
  if (placed.kind !== 'updated') return { refused: 'The session changed; try again.' }
  const wait = async (commandId: string, waiting: PlannedStart): Promise<undefined> => {
    await store.sessions.updateColumns(
      scope,
      row.id,
      { startWaitsOn: commandId, startRunJson: JSON.stringify(waiting) },
      { status: 'starting', machineId: target },
    )
    return undefined
  }
  if (plan.afterRun !== undefined) return await wait(plan.afterRun, plan)

  const sourceRepo = plan.sourceRepo as SourceRepo
  const run = (row.lifecycle ?? NO_LIFECYCLE).revision + attempt
  if (plan.transfer !== undefined && plan.transfer.sourceMachineId !== target) {
    const { targetRepoPath: _before, ...facts } = plan.transfer
    const opened = await openBranchTransfer(store, {
      facts: { ...facts, id: startTransferId(row.id, run), targetMachineId: target },
      sourceRepo,
      onBehalfOf: plan.onBehalfOf as UserId,
      run,
    })
    if ('refused' in opened) return { refused: opened.message }
    return await wait(opened.waitsOn, { ...plan, transfer: opened.facts })
  }
  const ensured = await ensureRepoOnMachine(store, {
    sourceRepo: { ...sourceRepo, repoId: sourceRepo.repoId as RepoId | null },
    machineId: target,
    onBehalfOf: plan.onBehalfOf as UserId,
    followUp: { kind: 'start', sessionId: row.id as SessionId, run },
  })
  if ('refused' in ensured) return { refused: ensured.message }
  if ('cloning' in ensured) return await wait(ensured.cloning.commandId, plan)
  const { transfer: _none, ...here } = await rehomePlan(store, plan, ensured.present.repoPath, now)
  const cwd = here.run.wish.firstStart?.workFolder?.path ?? ensured.present.repoPath
  await store.sessions.updateColumns(
    scope,
    row.id,
    { cwd, startWaitsOn: null, startRunJson: null },
    { status: 'starting', machineId: target },
  )
  const refused = await createPlannedRun(store, target, row.id, here)
  if (refused !== undefined) return { refused }
  await ensureDeliverCommands(store, row.id)
  return undefined
}

/**
 * The issue's columns as its start wrote them, on `target`: the failure had put them back. Each
 * column only while it still holds what the failure left (a person may have changed it since).
 */
async function issueStartAgain(
  store: SessionStore,
  plan: PlannedStart,
  target: MachineId,
  now: string,
): Promise<PlannedStart> {
  const written = plan.run.wish.issueWorktree
  if (written?.issueStart !== true) return plan
  const wrote = { ...written.wrote, machineId: target, pendingSince: now }
  const { before } = written
  await store.issues.applyWorktreeEnd(
    asIssueId(written.issueId),
    {
      worktreePath: { wrote: before.worktreePath, to: wrote.worktreePath },
      worktreePendingSince: { wrote: null, to: now },
      branch: { wrote: before.branch, to: wrote.branch },
      machineId: { wrote: before.machineId, to: target },
      ...(before.repoPath !== null &&
      wrote.repoPath !== null &&
      !machinePathsEqual(before.repoPath, wrote.repoPath)
        ? { repoPath: { wrote: before.repoPath, to: wrote.repoPath } }
        : {}),
      stage: { wrote: before.stage, to: wrote.stage },
    },
    now,
  )
  return {
    ...plan,
    run: {
      ...plan.run,
      wish: { ...plan.run.wish, issueWorktree: { ...written, wrote } },
    },
  }
}
