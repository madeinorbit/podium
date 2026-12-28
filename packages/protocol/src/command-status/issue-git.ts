/**
 * AN ISSUE'S GIT ACTIONS AS A PERSON SEES THEM (POD-8067): `issue.rebase`, `issue.pr` and
 * `issue.merge`, each one machine command the issue's machine runs whole.
 *
 * Each waits for an offline machine for at most ten minutes and may be cancelled until the
 * machine has it. A merge reports its steps (rebasing, checking, merging). The detail of an
 * ended record is the end of git's own output.
 */

import type { IssueGitCommandResult } from '../messages/machine-commands'
import { defineCommandStatus } from './define'

type Result = Partial<IssueGitCommandResult>

/** The most lines of git's output a person is shown; the record keeps the last 32 KB. */
const OUTPUT_LINES_SHOWN = 8

const outputTail = (result: Result): readonly string[] | undefined => {
  const lines = (result.output ?? '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line !== '')
    .slice(-OUTPUT_LINES_SHOWN)
  const extra = result.lockFile ? [`Git lock file left behind: ${result.lockFile}`] : []
  return lines.length + extra.length > 0 ? [...extra, ...lines] : undefined
}

const shortSha = (sha: string): string => sha.slice(0, 12)

/** The texts the three kinds share. */
const SHARED_REASONS = {
  timeout:
    'A git step took longer than 2 minutes, so {machine} stopped it. Check the worktree, then try again.',
  'repo-busy': 'The repository was busy; try again.',
  'git-locked': 'Git is locked by another process. Wait for it to finish, then try again.',
  'git-failed': 'Git could not do it. See the detail, then try again.',
} as const

const CONFLICT =
  'The rebase stopped on a conflict. Resolve it in the worktree, then try again.' as const
const DIRTY =
  'The worktree has uncommitted changes, so it was not rebased. Commit or stash them, then try again.' as const
const WORKTREE_MISSING =
  'The worktree is not on {machine} any more. Resume a session to make it again, then try again.' as const

export const issueRebaseStatus = defineCommandStatus<
  Result,
  'conflict' | 'dirty' | 'worktree-missing' | keyof typeof SHARED_REASONS
>({
  kind: 'issue.rebase',
  title: 'Rebase',
  running: 'Rebasing the branch onto its parent',
  stages: { rebasing: 'Rebasing the branch onto its parent' },
  done: (result) =>
    result.head ? `Rebased; the branch is at ${shortSha(result.head)}` : 'Rebased',
  cancel: 'before-start',
  detail: outputTail,
  reasons: {
    conflict: CONFLICT,
    dirty: DIRTY,
    'worktree-missing': WORKTREE_MISSING,
    ...SHARED_REASONS,
  },
})

export const issuePrStatus = defineCommandStatus<
  Result,
  'not-signed-in' | 'not-pushed' | 'pr-failed' | 'worktree-missing' | keyof typeof SHARED_REASONS
>({
  kind: 'issue.pr',
  title: 'Create pull request',
  running: 'Creating the pull request',
  stages: {
    checking: 'Looking for a pull request of the branch',
    creating: 'Creating the pull request',
  },
  done: (result) =>
    result.prUrl
      ? result.prExisted
        ? `The pull request already exists: ${result.prUrl}`
        : `Pull request created: ${result.prUrl}`
      : 'Pull request created',
  cancel: 'before-start',
  detail: outputTail,
  reasons: {
    'not-signed-in':
      'The GitHub CLI on {machine} is not signed in. Run "gh auth login" there, then try again.',
    'not-pushed': 'The branch is not on the remote. Push the branch first.',
    'pr-failed': 'The GitHub CLI could not create the pull request. See the detail.',
    'worktree-missing': WORKTREE_MISSING,
    ...SHARED_REASONS,
  },
})

export const issueMergeStatus = defineCommandStatus<
  Result,
  | 'conflict'
  | 'dirty'
  | 'root-not-on-parent'
  | 'not-fast-forward'
  | 'not-done'
  | 'head-moved'
  | 'run-if-unsupported'
  | 'assistant-refused'
  | keyof typeof SHARED_REASONS
>({
  kind: 'issue.merge',
  title: 'Merge',
  running: 'Merging the branch into its parent',
  stages: {
    rebasing: 'Rebasing the branch onto its parent',
    checking: 'Checking the parent branch',
    merging: 'Merging',
  },
  done: (result) => {
    if (result.alreadyLanded) return 'The branch was already in its parent; nothing to merge'
    const at = result.landedSha ? `Merged at ${shortSha(result.landedSha)}` : 'Merged'
    return result.rebaseSkipped === 'no-worktree' || result.rebaseSkipped === 'worktree-missing'
      ? `${at}; not rebased first, the worktree is gone`
      : at
  },
  cancel: 'before-start',
  detail: outputTail,
  reasons: {
    conflict: CONFLICT,
    dirty: DIRTY,
    'root-not-on-parent':
      "The repository's own folder is not on the parent branch, so nothing was merged. Check out the parent branch there before merging.",
    'not-fast-forward':
      'The branch is not on top of its parent branch, so nothing was merged. Rebase, then merge again.',
    'not-done':
      '{machine} restarted during the merge before it finished; nothing was merged. Try again.',
    'head-moved':
      'The branch is not at the commit that was looked at any more, so nothing was merged. Look at it again, then merge.',
    // A daemon from before `expectedHead`.
    'run-if-unsupported':
      'Podium on {machine} is too old to check the commit first, so nothing was merged. Update Podium there, then try again.',
    'assistant-refused':
      'The assistant that asked for this may not use the task any more, so nothing was merged.',
    ...SHARED_REASONS,
  },
})

/** The three declarations, by git action. */
export const ISSUE_GIT_STATUSES = {
  rebase: issueRebaseStatus,
  pr: issuePrStatus,
  merge: issueMergeStatus,
} as const
