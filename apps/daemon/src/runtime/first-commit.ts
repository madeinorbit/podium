/**
 * THE FIRST COMMIT OF A REPOSITORY THAT HAS NONE (POD-9480).
 *
 * A clone of an empty GitHub repository has a checked-out branch without a commit. No worktree can
 * be cut from it, so the first task there failed: "The parent branch main is not on <machine>".
 * A repository Podium makes itself gets its first commit when it is made (`../dir-ops.ts`).
 *
 * - THE COMMIT IS EMPTY. The checkout may hold files nobody committed yet; they and the index stay
 *   as they are.
 * - IT IS THE SAME COMMIT EVERYWHERE. Author, date and message are fixed, so two machines or
 *   sandboxes that each cloned the empty repository get one history, not two unrelated ones.
 * - ONLY A REPOSITORY WITHOUT ANY COMMIT gets it. A missing parent branch anywhere else is still
 *   the person's to name.
 */
import { type GitLocked, type GitLockRetryOptions, gitWithLockRetry } from '../git/git-lock-retry'
import type { GitResult, GitRunner } from '../git/run-git'

const FIRST_COMMIT_ENV = {
  GIT_AUTHOR_NAME: 'Podium',
  GIT_AUTHOR_EMAIL: 'podium@localhost',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'Podium',
  GIT_COMMITTER_EMAIL: 'podium@localhost',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
} as const

export type FirstCommitOutcome =
  /** `ref` is the branch to start from. */
  | { readonly state: 'made'; readonly ref: string }
  /** Nothing was made: the repository has commits, or the start point names no branch. */
  | { readonly state: 'none' }
  | { readonly state: 'failed'; readonly result: GitResult | GitLocked<GitResult> }

/** Call it under the repository's lock, for a start point that does not exist. */
export async function makeFirstCommit(
  repoPath: string,
  startPoint: string,
  git: GitRunner,
  retry?: GitLockRetryOptions,
): Promise<FirstCommitOutcome> {
  const any = await git(['rev-list', '-n', '1', '--all'], repoPath)
  if (!any.ok || any.stdout.trim() !== '') return { state: 'none' }
  const head = (await git(['symbolic-ref', '--quiet', 'HEAD'], repoPath)).stdout.trim()
  const parent =
    startPoint === 'HEAD' ? head : startPoint.replace(/^refs\/remotes\/origin\//, 'refs/heads/')
  if (!parent.startsWith('refs/heads/')) return { state: 'none' }

  // Git for Windows knows `/dev/null` too. (Not `--stdin`: a step's stdin is never closed.)
  const tree = await git(['hash-object', '-t', 'tree', '-w', '/dev/null'], repoPath)
  if (!tree.ok) return { state: 'failed', result: tree }
  const commit = await git(
    ['commit-tree', tree.stdout.trim(), '-m', 'Initial commit'],
    repoPath,
    FIRST_COMMIT_ENV,
  )
  if (!commit.ok) return { state: 'failed', result: commit }
  // The checked-out branch too: with a commit elsewhere this repository is no longer empty, and a
  // task cut from that branch would fail again.
  for (const ref of new Set([parent, head].filter((name) => name.startsWith('refs/heads/')))) {
    // The empty old value: git refuses when somebody made the branch meanwhile, and that one counts.
    const made = await gitWithLockRetry(['update-ref', ref, commit.stdout.trim(), ''], {
      ...retry,
      cwd: repoPath,
      git,
    })
    if (!made.ok && !(await git(['rev-parse', '--verify', '--quiet', ref], repoPath)).ok) {
      return { state: 'failed', result: made }
    }
  }
  return { state: 'made', ref: parent }
}
