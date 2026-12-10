/** Closed-issue cleanup is one repeat-safe command. No intermediate state leaves the machine. */
import {
  isMachinePathWithinRoot,
  normalizeRepoPath,
  parseGitWorktreeList,
  sameWorktreePath,
} from '@podium/model'
import {
  WorktreeRemoveCommandBody,
  type WorktreeRemoveCommandResult,
} from '@podium/protocol/daemon'
import { isGitLocked, retryOnGitLock } from '../git/git-lock-retry'
import { REPO_BUSY_TEXT, RepoBusyError, withRepoLock } from '../git/repo-lock'
import type {
  CommandKindDefinition,
  CommandRunContext,
  CommandRunOutcome,
} from '../machine-commands/kinds'
import { localRepoOp } from '../repo-op-exec'
import { changedPaths, cutChanges, type WorktreeFreeCommandDeps } from './worktree-free-command'

export interface WorktreeRemoveCommandDeps extends WorktreeFreeCommandDeps {
  /** Includes released sessions whose process has not finished being removed. */
  processInUse(sessionIds: readonly string[], worktreePath: string): Promise<boolean>
}

export function worktreeRemoveCommand(
  deps: WorktreeRemoveCommandDeps,
): CommandKindDefinition<WorktreeRemoveCommandBody> {
  const repoOp = deps.repoOp ?? localRepoOp
  const inUse = async (body: WorktreeRemoveCommandBody): Promise<boolean> => {
    if (!body.worktreePath) return false
    const root = normalizeRepoPath(body.worktreePath)
    return (
      deps
        .heldFolders()
        .some((cwd) => cwd !== '' && isMachinePathWithinRoot(root, normalizeRepoPath(cwd))) ||
      body.sessionIds.some((id) => deps.runOpen(id)) ||
      (await deps.processInUse(body.sessionIds, body.worktreePath))
    )
  }
  const clean = async (
    body: WorktreeRemoveCommandBody,
    context: CommandRunContext,
  ): Promise<CommandRunOutcome> => {
    let removed = false
    let gone = false
    let branch = body.branch
    const answer = (
      outcome: WorktreeRemoveCommandResult['outcome'],
      extra: Partial<WorktreeRemoveCommandResult> = {},
    ): Extract<CommandRunOutcome, { state: 'succeeded' }> => ({
      state: 'succeeded',
      result: {
        outcome,
        worktreeRemoved: removed,
        branchDeleted: false,
        ...(branch ? { branch } : {}),
        ...extra,
      } satisfies WorktreeRemoveCommandResult,
    })
    const refusal = (output: string): CommandRunOutcome =>
      answer('refused', {
        reason: output.slice(-4096),
        ...(output.length > 4096 ? { truncated: true } : {}),
      })
    if (context.signal.aborted) return { state: 'cancelled' }
    if (await inUse(body)) return answer('in-use')
    if (body.worktreePath) {
      const status = await repoOp('status', body.worktreePath)
      gone = !status.ok && /cannot change to .*: no such file or directory/i.test(status.output)
      if (gone) {
        // A restart after removal resumes at branch deletion, without a new ancestry gate.
        removed = true
      } else {
        if (!status.ok) return refusal(`Cannot inspect worktree: ${status.output}`)
        const listed = await repoOp('worktreeList', body.repoPath)
        if (!listed.ok) return refusal(`Cannot inspect git worktree registry: ${listed.output}`)
        const entries = parseGitWorktreeList(listed.output)
        if (entries[0] && sameWorktreePath(entries[0].path, body.worktreePath))
          return refusal("Git's primary working tree is never removed")
        const entry = entries.find((entry) => sameWorktreePath(entry.path, body.worktreePath!))
        if (!entry) return refusal('The folder is not a linked worktree of this repository')
        if (entry.detached || !entry.branch)
          return answer('detached', { ...(entry.head ? { head: entry.head } : {}) })
        branch ??= entry.branch
        // MERGED before DIRTY: a cleanup never hides an unmerged branch behind dirty files.
        const merged = await repoOp('isMergedInto', body.repoPath, {
          branch,
          parentBranch: body.parentBranch,
        })
        if (!merged.ok) return answer('not-merged')
        const changes = changedPaths(status.output)
        if (changes.length) return answer('kept-dirty', { changes: cutChanges(changes) })
        if (context.signal.aborted) return { state: 'cancelled' }
        if (await inUse(body)) return answer('in-use')
        const result = await retryOnGitLock(
          () => repoOp('worktreeRemove', body.repoPath, { path: body.worktreePath! }),
          deps.retry,
        )
        if (isGitLocked(result))
          return {
            state: 'failed',
            reason: 'git-locked',
            result: {
              ...(answer('refused').result as object),
              reason: result.output.slice(-4096),
              ...(result.lockFile ? { lockFile: result.lockFile } : {}),
              truncated: result.output.length > 4096,
            },
          }
        if (!result.ok) return refusal(result.output)
        removed = true
      }
    } else if (branch) {
      const exists = await repoOp('revParseVerify', body.repoPath, { ref: `refs/heads/${branch}` })
      if (
        !exists.ok &&
        /not a valid|unknown revision|needed a single revision|ambiguous argument|invalid reference/i.test(
          exists.output,
        )
      )
        return answer('removed', { branchDeleted: true })
      if (!exists.ok) return refusal(exists.output)
      const merged = await repoOp('isMergedInto', body.repoPath, {
        branch,
        parentBranch: body.parentBranch,
      })
      if (!merged.ok) return answer('not-merged')
    }
    if (!branch) return answer(gone ? 'gone' : 'removed')
    // Missing branch is success on a repeated run. Never force a branch deletion.
    const exists = await repoOp('revParseVerify', body.repoPath, { ref: `refs/heads/${branch}` })
    if (!exists.ok) {
      if (
        /not a valid|unknown revision|needed a single revision|ambiguous argument|invalid reference/i.test(
          exists.output,
        )
      )
        return answer(gone ? 'gone' : 'removed', { branchDeleted: true })
      return refusal(exists.output)
    }
    const deleted = await retryOnGitLock(
      () => repoOp('branchDelete', body.repoPath, { branch: branch! }),
      deps.retry,
    )
    if (isGitLocked(deleted))
      return {
        state: 'failed',
        reason: 'git-locked',
        result: {
          ...(answer('refused').result as object),
          reason: deleted.output.slice(-4096),
          ...(deleted.lockFile ? { lockFile: deleted.lockFile } : {}),
          truncated: deleted.output.length > 4096,
        },
      }
    if (!deleted.ok) {
      const hint = /not fully merged/i.test(deleted.output)
        ? ` Git -d checks the root HEAD; retry cleanup after '${body.parentBranch}' reaches the root branch.`
        : ''
      return refusal(`${deleted.output}${hint}`)
    }
    return answer(gone ? 'gone' : 'removed', { branchDeleted: true })
  }
  return {
    schema: WorktreeRemoveCommandBody,
    onRestart: 'repeat',
    run: async (body, context) => {
      try {
        const result = await withRepoLock(body.repoPath, () => clean(body, context), deps.lock)
        if (
          'result' in result &&
          (result.result as WorktreeRemoveCommandResult | undefined)?.worktreeRemoved
        )
          await deps.checkoutsChanged?.()
        return result
      } catch (error) {
        if (error instanceof RepoBusyError)
          return { state: 'failed', reason: 'repo-busy', result: { message: REPO_BUSY_TEXT } }
        throw error
      }
    },
  }
}
