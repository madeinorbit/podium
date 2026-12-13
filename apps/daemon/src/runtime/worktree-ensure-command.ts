/**
 * AN ISSUE STARTED WHILE IT HAS SESSIONS GETS ITS WORKTREE BY ONE MACHINE COMMAND (POD-8068).
 *
 * The server stored the start and one `worktree.ensure` for the issue's machine; nobody runs.
 * Here the daemon makes or adopts the folder with its one work-folder function (POD-8176,
 * `ensureWorkFolder`, which holds the repository's lock and retries a git lock file) and reports
 * one result: the worktree's path, its branch and whether it was added, or the work-folder
 * failure's reason and detail. The server moves the issue's sessions onto the path once it
 * succeeded (`apps/server/src/modules/issues/worktree-ensure-command.ts`).
 *
 * A cancel before the git step stops it; once the step began it runs to its end (the work-folder
 * function is not cut halfway). AFTER A DAEMON RESTART the command runs again
 * (`onRestart: repeat`): a worktree the first run made is adopted.
 */
import {
  WorktreeEnsureCommandBody,
  type WorktreeEnsureCommandResult,
} from '@podium/protocol/daemon'
import type {
  CommandKindDefinition,
  CommandRunContext,
  CommandRunOutcome,
} from '../machine-commands/kinds'
import { ensureWorkFolder, type WorkFolderDeps, type WorkFolderPlan } from './work-folder'

export interface WorktreeEnsureCommandDeps {
  /** The checkouts this daemon reports changed: called after a worktree was added. */
  checkoutsChanged?: () => Promise<unknown>
  /** The work-folder function's git, lock wait and retry (tests). */
  workFolder?: WorkFolderDeps
}

/** The work-folder plan of a command's body (POD-8176's shape). */
export function workFolderPlanOf(plan: WorktreeEnsureCommandBody['plan']): WorkFolderPlan {
  return {
    issueId: plan.issueId,
    repoPath: plan.repoPath,
    path: plan.path,
    branch: plan.branch,
    ...(plan.create ? { create: plan.create } : { mustExist: 'branch' as const }),
    ...(plan.commit ? { commit: plan.commit } : {}),
  }
}

export function worktreeEnsureCommand(
  deps: WorktreeEnsureCommandDeps = {},
): CommandKindDefinition<WorktreeEnsureCommandBody> {
  const run = async (
    body: WorktreeEnsureCommandBody,
    context: CommandRunContext,
  ): Promise<CommandRunOutcome> => {
    if (context.signal.aborted) return { state: 'cancelled' }
    const outcome = await ensureWorkFolder(workFolderPlanOf(body.plan), deps.workFolder)
    if (!outcome.ok) {
      const result: WorktreeEnsureCommandResult = {
        reason: outcome.reason,
        detail: outcome.detail,
      }
      return { state: 'failed', reason: outcome.reason, result }
    }
    if (outcome.created) await deps.checkoutsChanged?.()
    const result: WorktreeEnsureCommandResult = {
      path: outcome.workFolder,
      branch: outcome.branch,
      created: outcome.created,
    }
    return { state: 'succeeded', result }
  }
  return { schema: WorktreeEnsureCommandBody, onRestart: 'repeat', run }
}
