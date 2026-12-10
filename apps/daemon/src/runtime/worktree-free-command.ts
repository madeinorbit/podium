/**
 * A CLOSED ISSUE'S WORKTREE IS FREED BY ONE MACHINE COMMAND (POD-7674; ADR 15 D2, D4, D5).
 *
 * When a closed issue's worktree has no session left in it, the server stores one `worktree.free`
 * command for the worktree's machine, and asks the machine nothing. The command waits for an
 * offline machine. Here the daemon makes every check itself, from the first to the removal, and
 * reports one result:
 *
 * - a `session.run` of a session in the worktree (the body names them) has not ended here: the
 *   command ends `skipped`, nothing touched. A start keeps its folder; when that session ends, the
 *   server asks again;
 * - a session this daemon holds has its folder in the worktree: `in-use`, nothing touched;
 * - the folder is gone: `gone`;
 * - git's primary working tree, not a linked worktree of the repository, a worktree git cannot
 *   read, or a detached HEAD whose commits no other ref holds: `refused`, with the reason;
 * - unsaved changes: `kept-dirty`, with the changed paths;
 * - otherwise `git worktree remove` (never forced): `freed`, with the branch or the detached HEAD.
 *
 * The checks and their texts are the server's own for a person's stop
 * (`IssueGitWorkflowModule.freeWorktreeKeepBranch`), which keeps its copy until that caller moves
 * too. A cancel (a reopen, or a session started there) stops the command before the removal.
 *
 * AFTER A DAEMON RESTART the command runs again (`onRestart: repeat`): every check reads the disk
 * again, and a removal that already happened answers `gone`.
 *
 * THE REPOSITORY'S LOCK (POD-8176): every git step, from the first read to the removal, runs
 * holding the repository's lock (`../git/repo-lock.ts`), so a free never overlaps a work-folder
 * step or another git command of the same repository. A wait over 60 s ends the command
 * `failed` `repo-busy` having changed nothing. A removal that fails on a git lock file is tried
 * again up to three times; a lock that stays ends it `failed` `git-locked`, with the file's
 * path in the result, and the file is never deleted.
 */
import {
  isMachinePathWithinRoot,
  normalizeRepoPath,
  parseGitWorktreeList,
  sameWorktreePath,
} from '@podium/model'
import type { RepoOp } from '@podium/protocol'
import {
  MACHINE_COMMAND_JSON_MAX_BYTES,
  WorktreeFreeCommandBody,
  type WorktreeFreeCommandResult,
} from '@podium/protocol/daemon'
import { type GitLockRetryOptions, isGitLocked, retryOnGitLock } from '../git/git-lock-retry'
import { cutGitOutput } from '../git/output'
import { REPO_BUSY_TEXT, RepoBusyError, type RepoLockOptions, withRepoLock } from '../git/repo-lock'
import type { GitRunner } from '../git/run-git'
import type {
  CommandKindDefinition,
  CommandRunContext,
  CommandRunOutcome,
} from '../machine-commands/kinds'
import { localRepoOp } from '../repo-op-exec'

export interface WorktreeFreeCommandDeps {
  /** The folders of the sessions this daemon holds (`HeldSessions`), whatever their state. */
  checkoutsChanged?: () => Promise<unknown>
  heldFolders(): readonly string[]
  /** Whether a `session.run` of the session has not ended here: received, or running (POD-7680). */
  runOpen(sessionId: string): boolean
  /** One allow-listed git operation on this machine; `localRepoOp` by default. */
  repoOp?(
    op: RepoOp,
    cwd: string,
    args?: Record<string, string>,
  ): Promise<{ ok: boolean; output: string }>
  /** The repository lock's wait (60 s) and the git that finds the repository's key. */
  lock?: RepoLockOptions & { readonly git?: GitRunner }
  /** The lock-file retry's pause and count. */
  retry?: GitLockRetryOptions
}

/** The most changed paths a `kept-dirty` result lists. */
const CHANGES_MAX = 200
/** The budget of the listed paths, well inside the result limit. */
const CHANGES_MAX_BYTES = MACHINE_COMMAND_JSON_MAX_BYTES / 2
const PATH_MAX = 4096

const MISSING_FOLDER = /cannot change to .*: no such file or directory/i

/** The changed paths of `git status --porcelain=v1 -b`: every line but the branch header. */
export function changedPaths(status: string): string[] {
  return status.split('\n').filter((line) => line.trim() !== '' && !line.startsWith('## '))
}

/** The changed paths cut to fit a result. */
export function cutChanges(changes: readonly string[]): string[] {
  const out: string[] = []
  let bytes = 0
  for (const change of changes) {
    if (out.length >= CHANGES_MAX) break
    const line = change.length > PATH_MAX ? change.slice(0, PATH_MAX) : change
    bytes += Buffer.byteLength(line) + 3
    if (bytes > CHANGES_MAX_BYTES) break
    out.push(line)
  }
  return out
}

const succeeded = (result: WorktreeFreeCommandResult): CommandRunOutcome => ({
  state: 'succeeded',
  result,
})
const refused = (reason: string): CommandRunOutcome =>
  succeeded({ outcome: 'refused', reason: reason.slice(0, PATH_MAX) })

export function worktreeFreeCommand(
  deps: WorktreeFreeCommandDeps,
): CommandKindDefinition<WorktreeFreeCommandBody> {
  const repoOp = deps.repoOp ?? localRepoOp

  /** Whether a session this daemon holds has its folder in the worktree. */
  const inUse = (worktreePath: string): boolean => {
    const root = normalizeRepoPath(worktreePath)
    return deps
      .heldFolders()
      .some((cwd) => cwd !== '' && isMachinePathWithinRoot(root, normalizeRepoPath(cwd)))
  }

  /** A session of the worktree is being started: the free waits for its end, not for a timer. */
  const starting = (body: WorktreeFreeCommandBody): CommandRunOutcome | undefined => {
    const sessionId = body.sessionIds.find((id) => deps.runOpen(id))
    return sessionId
      ? { state: 'skipped', reason: `session ${sessionId} is being started in the worktree` }
      : undefined
  }

  const run = async (
    body: WorktreeFreeCommandBody,
    context: CommandRunContext,
  ): Promise<CommandRunOutcome> => {
    if (context.signal.aborted) return { state: 'cancelled' }
    const skipped = starting(body)
    if (skipped) return skipped
    if (inUse(body.worktreePath)) return succeeded({ outcome: 'in-use' })
    try {
      const outcome = await withRepoLock(body.repoPath, () => free(body, context), deps.lock)
      if (
        outcome.state === 'succeeded' &&
        (outcome.result as WorktreeFreeCommandResult | undefined)?.outcome === 'freed'
      ) {
        await deps.checkoutsChanged?.()
      }
      return outcome
    } catch (error) {
      if (error instanceof RepoBusyError) {
        return { state: 'failed', reason: 'repo-busy', result: { message: REPO_BUSY_TEXT } }
      }
      throw error
    }
  }

  /** The git part, holding the repository's lock. */
  const free = async (
    body: WorktreeFreeCommandBody,
    context: CommandRunContext,
  ): Promise<CommandRunOutcome> => {
    const { repoPath, worktreePath } = body
    const status = await repoOp('status', worktreePath)
    if (!status.ok && MISSING_FOLDER.test(status.output)) return succeeded({ outcome: 'gone' })
    if (!status.ok) return refused(`refusing free: cannot inspect worktree: ${status.output}`)

    const listed = await repoOp('worktreeList', repoPath)
    if (!listed.ok) {
      return refused(`refusing removal: cannot inspect git worktree registry: ${listed.output}`)
    }
    const worktrees = parseGitWorktreeList(listed.output)
    const primary = worktrees[0]
    if (primary && sameWorktreePath(primary.path, worktreePath)) {
      return refused(`refusing removal: ${worktreePath} is git's primary working tree`)
    }
    const registered = worktrees.find((entry) => sameWorktreePath(entry.path, worktreePath))
    if (!registered) {
      return refused(`refusing removal: ${worktreePath} is not registered as a linked git worktree`)
    }

    // The branch the issue records wins; with none, the one git lists. A detached HEAD is freed
    // only when every commit on it is held by another ref.
    const branch = registered.detached ? undefined : (body.branch ?? registered.branch ?? undefined)
    if (!branch) {
      if (!registered.detached || !registered.head) {
        return refused(
          'refusing removal: worktree has neither a branch nor a readable detached HEAD',
        )
      }
      const unreachable = await repoOp('revListUnreachableCount', worktreePath, {
        head: registered.head,
      })
      if (!unreachable.ok) {
        return refused(
          `refusing removal: cannot prove detached HEAD is reachable elsewhere: ${unreachable.output}`,
        )
      }
      const count = Number.parseInt(unreachable.output.trim(), 10)
      if (!Number.isSafeInteger(count) || count < 0) {
        return refused(
          `refusing removal: invalid unreachable-commit count '${unreachable.output.trim()}'`,
        )
      }
      if (count > 0) {
        return refused(
          `refusing removal: detached HEAD carries ${count} commit${count === 1 ? '' : 's'} ` +
            'reachable from no other ref; removing it would strand that work',
        )
      }
    }

    const changes = changedPaths(status.output)
    if (changes.length > 0 && !body.forced)
      return succeeded({ outcome: 'kept-dirty', changes: cutChanges(changes) })

    // Read again just before the removal: a cancel or a session started meanwhile wins.
    if (context.signal.aborted) return { state: 'cancelled' }
    const skippedLate = starting(body)
    if (skippedLate) return skippedLate
    if (inUse(worktreePath)) return succeeded({ outcome: 'in-use' })
    const removed = await retryOnGitLock(
      () =>
        repoOp('worktreeRemove', repoPath, {
          path: worktreePath,
          ...(body.forced ? { force: '1' } : {}),
        }),
      deps.retry,
    )
    if (isGitLocked(removed)) {
      return {
        state: 'failed',
        reason: 'git-locked',
        result: {
          ...(removed.lockFile ? { lockFile: removed.lockFile } : {}),
          ...cutGitOutput(removed.output),
        },
      }
    }
    if (!removed.ok) {
      return { state: 'failed', reason: 'git-failed', result: cutGitOutput(removed.output) }
    }
    return succeeded(
      branch
        ? { outcome: 'freed', branch }
        : { outcome: 'freed', ...(registered.head ? { head: registered.head } : {}) },
    )
  }

  return { schema: WorktreeFreeCommandBody, onRestart: 'repeat', run }
}
