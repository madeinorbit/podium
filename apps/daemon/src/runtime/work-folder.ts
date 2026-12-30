/**
 * THE ONE WORK-FOLDER FUNCTION OF THIS MACHINE (POD-8176).
 *
 * An issue's work folder is made or adopted here, the same way for a first start, a resume and
 * an added session. It runs under the repository's lock and then the path's lock
 * (`../git/repo-lock.ts`), so two commands never change one repository at once and two runs for
 * one path never interleave. Decisions, in order:
 *
 *   a. `repoPath` is not a git repository on this machine: `missing-repository`;
 *   b. `path` is a worktree of the repository ON THIS BRANCH: adopt it;
 *   c. `path` is a worktree on ANOTHER branch (or a detached HEAD), a registered worktree whose
 *      folder is gone, or a folder that is not a worktree of the repository: `path-in-use`. It is
 *      never adopted and never touched. An EMPTY folder is not in use: git adds into it;
 *   d. the branch is missing and the plan may create it: `git worktree add -b <branch> <path>
 *      <startPoint>`; a start point that does not exist is `missing-parent-branch`, unless the
 *      repository has no commit at all: then it gets its first one (`./first-commit.ts`);
 *   e. the branch exists: `git worktree add <path> <branch>` (also when the plan says create:
 *      a branch an earlier attempt left is attached, not made again);
 *   f. the branch is missing and the plan may not create it (no `create`, or `mustExist:
 *      'branch'`): `missing-branch`;
 *   g. git says the path "already exists" and the worktree there is on the right branch (an
 *      agent's own git raced us): adopt it.
 *
 * Every add is tried again on a lock file (`../git/git-lock-retry.ts`): a lock that stays is
 * `git-locked` with its path, and it is never deleted. A wait for the repository longer than
 * 60 s is `repo-busy`, having changed nothing. Never throws for any of these.
 */
import { readdir, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { parseGitWorktreeList, sameWorktreePath } from '@podium/model'
import type { WorkFolderFailureDetail, WorkFolderFailureReason } from '@podium/protocol/daemon'
import {
  type GitLocked,
  type GitLockRetryOptions,
  gitWithLockRetry,
  isGitLocked,
} from '../git/git-lock-retry'
import { cutGitOutput } from '../git/output'
import {
  REPO_BUSY_TEXT,
  RepoBusyError,
  repoLockKey,
  resolvePathLoosely,
  withRepoLockKey,
  withWorktreePathLock,
} from '../git/repo-lock'
import { type GitResult, type GitRunner, runGit } from '../git/run-git'
import { makeFirstCommit } from './first-commit'

export interface WorkFolderPlan {
  readonly issueId: string
  /** The repository's path on this machine. */
  readonly repoPath: string
  /** The worktree's path. */
  readonly path: string
  readonly branch: string
  /** The branch may be made, from `startPoint` (`HEAD` when absent). */
  readonly create?: { readonly startPoint?: string }
  /** The branch must exist already: a missing one is `missing-branch`, whatever `create` says. */
  readonly mustExist?: 'branch'
  /** The commit the branch was last known at, named in a `missing-branch` failure. */
  readonly commit?: string
}

export type WorkFolderOutcome =
  | {
      readonly ok: true
      readonly workFolder: string
      readonly branch: string
      /** A worktree was added (false: the one there was adopted). */
      readonly created: boolean
      /** The commit it is at, when git could say. */
      readonly commit?: string
    }
  | {
      readonly ok: false
      readonly reason: WorkFolderFailureReason
      /** A sentence for a person. */
      readonly message: string
      readonly detail: WorkFolderFailureDetail
    }

export interface WorkFolderDeps {
  /** One git step; the real git by default. */
  readonly git?: GitRunner
  /** The longest wait for the repository's lock (60 s). */
  readonly waitMs?: number
  /** The lock-file retry's pause and count. */
  readonly retry?: GitLockRetryOptions
}

type Failure = Extract<WorkFolderOutcome, { ok: false }>

const fail = (
  reason: WorkFolderFailureReason,
  message: string,
  detail: WorkFolderFailureDetail,
  output?: string,
): Failure => ({
  ok: false,
  reason,
  message,
  detail: { ...detail, ...(output ? cutGitOutput(output) : {}) },
})

/** What is at a path on disk: nothing, an empty folder, or something. */
async function pathState(path: string): Promise<'absent' | 'empty' | 'occupied'> {
  try {
    const info = await stat(path)
    if (!info.isDirectory()) return 'occupied'
    return (await readdir(path)).length === 0 ? 'empty' : 'occupied'
  } catch {
    return 'absent'
  }
}

export async function ensureWorkFolder(
  plan: WorkFolderPlan,
  deps: WorkFolderDeps = {},
): Promise<WorkFolderOutcome> {
  const git = deps.git ?? runGit
  const about: WorkFolderFailureDetail = {
    issueId: plan.issueId,
    repoPath: plan.repoPath,
    path: plan.path,
    branch: plan.branch,
  }
  if (!isAbsolute(plan.path) || plan.branch.startsWith('-') || plan.branch.trim() === '') {
    return fail('git-failed', 'The work folder plan names no usable path or branch', about)
  }
  // a. THE REPOSITORY
  const key = await repoLockKey(plan.repoPath, git)
  if (!key) {
    return fail(
      'missing-repository',
      `${plan.repoPath} is not a git repository on this machine`,
      about,
    )
  }
  try {
    const outcome = await withRepoLockKey(
      key,
      () => withWorktreePathLock(plan.path, () => decide(plan, git, about, deps), deps),
      deps,
    )
    if (!outcome.ok) return outcome
    const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD'], outcome.workFolder)
    const commit = head.stdout.trim()
    return head.ok && commit !== '' ? { ...outcome, commit } : outcome
  } catch (error) {
    if (error instanceof RepoBusyError) return fail('repo-busy', REPO_BUSY_TEXT, about)
    throw error
  }
}

/** The worktree of the repository at `path`, if git lists one; `undefined` when git cannot. */
async function worktreeAt(
  plan: WorkFolderPlan,
  git: GitRunner,
): Promise<{ listed: GitResult; entry?: ReturnType<typeof parseGitWorktreeList>[number] }> {
  const listed = await git(['worktree', 'list', '--porcelain', '-z'], plan.repoPath)
  if (!listed.ok) return { listed }
  const real = await resolvePathLoosely(plan.path)
  const entry = parseGitWorktreeList(listed.stdout).find(
    (worktree) =>
      sameWorktreePath(worktree.path, plan.path) || sameWorktreePath(worktree.path, real),
  )
  return entry ? { listed, entry } : { listed }
}

async function refExists(git: GitRunner, repoPath: string, ref: string): Promise<boolean> {
  if (ref.startsWith('-')) return false
  const res = await git(['rev-parse', '--verify', '--quiet', ref], repoPath)
  return res.ok
}

async function decide(
  plan: WorkFolderPlan,
  git: GitRunner,
  about: WorkFolderFailureDetail,
  deps: WorkFolderDeps,
): Promise<WorkFolderOutcome> {
  const adopted: WorkFolderOutcome = {
    ok: true,
    workFolder: plan.path,
    branch: plan.branch,
    created: false,
  }
  const { listed, entry } = await worktreeAt(plan, git)
  if (!listed.ok) {
    return fail('git-failed', 'Git could not list the worktrees', about, listed.output)
  }
  const onDisk = await pathState(plan.path)
  if (entry) {
    // b. THIS WORKTREE ON THIS BRANCH
    if (entry.branch === plan.branch && onDisk !== 'absent') return adopted
    // c. ANOTHER BRANCH, A DETACHED HEAD, OR A REGISTERED WORKTREE WHOSE FOLDER IS GONE
    const found = entry.branch ? { foundBranch: entry.branch } : {}
    return fail(
      'path-in-use',
      onDisk === 'absent'
        ? `${plan.path} is registered as a worktree whose folder is gone`
        : entry.branch
          ? `${plan.path} is a worktree on ${entry.branch}, not ${plan.branch}`
          : `${plan.path} is a worktree on a detached HEAD, not ${plan.branch}`,
      { ...about, ...found },
    )
  }
  // c. A FOLDER THAT IS NOT A WORKTREE OF THE REPOSITORY
  if (onDisk === 'occupied') {
    return fail(
      'path-in-use',
      `${plan.path} is a folder that is not a worktree of ${plan.repoPath}`,
      about,
    )
  }
  const branchExists = await refExists(git, plan.repoPath, `refs/heads/${plan.branch}`)
  const mayCreate = plan.create !== undefined && plan.mustExist !== 'branch'
  if (!branchExists && !mayCreate) {
    // f. THE BRANCH IS GONE
    return fail('missing-branch', `The branch ${plan.branch} does not exist`, {
      ...about,
      ...(plan.commit ? { commit: plan.commit } : {}),
    })
  }
  let added: GitResult
  if (!branchExists) {
    // d. A NEW BRANCH FROM ITS START POINT
    let startPoint = plan.create?.startPoint ?? 'HEAD'
    if (!(await refExists(git, plan.repoPath, `${startPoint}^{commit}`))) {
      const first = await makeFirstCommit(plan.repoPath, startPoint, git, deps.retry)
      if (first.state === 'failed') {
        return gitFailure(first.result, 'Git could not make the first commit', about)
      }
      if (first.state === 'made') startPoint = first.ref
    }
    if (!(await refExists(git, plan.repoPath, `${startPoint}^{commit}`))) {
      return fail('missing-parent-branch', `The start point ${startPoint} does not exist`, {
        ...about,
        startPoints: [startPoint],
      })
    }
    added = await gitWithLockRetry(
      ['worktree', 'add', '-b', plan.branch, '--', plan.path, startPoint],
      { ...deps.retry, cwd: plan.repoPath, git },
    )
    // The branch appeared meanwhile (an agent made it): attach it instead.
    if (
      !added.ok &&
      !isGitLocked(added) &&
      /a branch named '.*' already exists/.test(added.output)
    ) {
      added = await addExisting(plan, git, deps)
    }
  } else {
    // e. THE EXISTING BRANCH
    added = await addExisting(plan, git, deps)
  }
  if (added.ok) return { ...adopted, created: true }
  if (isGitLocked(added)) return gitFailure(added, 'Git could not add the worktree', about)
  if (/already exists/i.test(added.output)) {
    // g. A RACE WITH AN AGENT'S OWN GIT: adopt what it made when it is this branch.
    const again = await worktreeAt(plan, git)
    if (again.entry?.branch === plan.branch) return adopted
    return fail('path-in-use', `${plan.path} already exists`, about, added.output)
  }
  if (/invalid reference/i.test(added.output)) {
    return fail('missing-branch', `The branch ${plan.branch} does not exist`, about, added.output)
  }
  if (/already checked out|is already used by worktree/i.test(added.output)) {
    return fail(
      'branch-in-use',
      `The branch ${plan.branch} is checked out in another worktree`,
      about,
      added.output,
    )
  }
  return gitFailure(added, 'Git could not add the worktree', about)
}

/** A git step that failed: on a lock file that stayed, or for git's own reason. */
function gitFailure(
  res: GitResult | GitLocked<GitResult>,
  message: string,
  about: WorkFolderFailureDetail,
): Failure {
  if (!isGitLocked(res)) return fail('git-failed', message, about, res.output)
  return fail(
    'git-locked',
    `A git lock file stayed in the repository${res.lockFile ? `: ${res.lockFile}` : ''}`,
    { ...about, ...(res.lockFile ? { lockFile: res.lockFile } : {}) },
    res.output,
  )
}

async function addExisting(
  plan: WorkFolderPlan,
  git: GitRunner,
  deps: WorkFolderDeps,
): Promise<GitResult> {
  return await gitWithLockRetry(['worktree', 'add', '--', plan.path, plan.branch], {
    ...deps.retry,
    cwd: plan.repoPath,
    git,
  })
}
