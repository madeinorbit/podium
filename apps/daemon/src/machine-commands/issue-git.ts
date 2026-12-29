/**
 * AN ISSUE'S GIT ACTIONS, EACH ONE WHOLE MACHINE COMMAND (POD-8067): `issue.rebase`, `issue.pr`
 * and `issue.merge`. The server says what is wanted; this daemon runs every git step and every
 * check with its own facts and reports one result. Every step that changes the repository runs
 * holding the repository's lock (`../git/repo-lock.ts`), so it never overlaps a worktree being
 * made or removed, or another git action, in the same repository; a step that fails on a git lock
 * file is tried again up to three times (`../git/git-lock-retry.ts`). Git output in a result is
 * its last 32 KB (`../git/output.ts`). A step killed at its 120 s ends the command `timeout`.
 *
 * - `issue.rebase`: the worktree must be there and clean (`dirty` names the changes). The rebase
 *   onto the parent branch either finishes (the branch's new head) or stops on a conflict, which
 *   is LEFT IN PROGRESS for the agent to resolve (`conflict`, with git's words). After a daemon
 *   restart it is checked: a rebase in progress is `conflict`; otherwise it finished.
 * - `issue.pr`: an open (or merged) pull request of the branch is found and answered first. A
 *   GitHub CLI that is not signed in is `not-signed-in`; a branch the remote does not have is
 *   `not-pushed` (nothing is pushed here). Then it is created (`gh pr create --fill`). After a
 *   restart it runs again: the first look finds a pull request an earlier run created.
 * - `issue.merge`, with its steps: `rebasing` (when asked and the worktree is there; a conflict
 *   fails as above and nothing is merged), `checking` (the repository's own folder must be on
 *   the parent branch, never switched: else `root-not-on-parent`; a branch already in the parent
 *   succeeds `alreadyLanded`), `merging` (`git merge --ff-only` to the tip read in `checking`;
 *   refused: `not-fast-forward`). With `expectedHead` a branch at any other commit is `head-moved`,
 *   asked before the rebase and again before the merge, and nothing is merged. After a restart it
 *   is checked: the tip in the parent is succeeded; a rebase in progress is `conflict`; else
 *   `not-done`. A git lock file left behind is named in the result and NEVER deleted (POD-8176: it
 *   may belong to a git that still runs).
 */
import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { GitHubCliStatusWire } from '@podium/protocol'
import {
  type IssueGitCommandResult,
  IssueMergeCommandBody,
  IssueMergeRunIf,
  IssuePrCommandBody,
  IssueRebaseCommandBody,
} from '@podium/protocol/daemon'
import { type GitLockRetryOptions, isGitLocked, retryOnGitLock } from '../git/git-lock-retry'
import { cutGitOutput } from '../git/output'
import { RepoBusyError, type RepoLockOptions, withRepoLock } from '../git/repo-lock'
import { GIT_MAX_BUFFER_BYTES, type GitResult, type GitRunner, runGit } from '../git/run-git'
import { githubCliStatus } from '../github-cli'
import { sandboxGitActive } from '../sandbox-git/sandbox-git'
import type {
  CommandCheckOutcome,
  CommandKindDefinition,
  CommandRunContext,
  CommandRunOutcome,
} from './kinds'
import { registerCommandKind } from './kinds'

/** The GitHub CLI's time limit per step: git's. */
const GH_TIMEOUT_MS = 120_000

export interface IssueGitCommandDeps {
  readonly git?: GitRunner
  /** One `gh` step in a folder; `gh` on the PATH by default. */
  readonly gh?: GitRunner
  /** Whether the GitHub CLI is signed in. */
  readonly githubStatus?: () => Promise<GitHubCliStatusWire>
  /** The repository lock's wait (60 s). */
  readonly lock?: RepoLockOptions
  /** The lock-file retry's pause and count. */
  readonly retry?: GitLockRetryOptions
}

/** One `gh` step: as `runGit`, never throws. */
export const runGh: GitRunner = (argv, cwd) =>
  new Promise((resolve) => {
    execFile(
      'gh',
      [...argv],
      {
        cwd,
        timeout: GH_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        env: {
          ...process.env,
          GH_PROMPT_DISABLED: '1',
          GIT_TERMINAL_PROMPT: '0',
          LC_ALL: 'C',
          LANG: 'C',
        },
      },
      (error, stdout, stderr) => {
        const out = String(stdout)
        const err = String(stderr)
        const joined = `${out}${err ? `\n${err}` : ''}`.trim()
        if (!error) {
          resolve({ ok: true, stdout: out, stderr: err, output: joined })
          return
        }
        const failure = error as Error & { killed?: boolean; code?: unknown }
        resolve({
          ok: false,
          stdout: out,
          stderr: err,
          output: joined || failure.message,
          ...(failure.killed === true && failure.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
            ? { timedOut: true as const }
            : {}),
        })
      },
    )
  })

type Result = IssueGitCommandResult

const succeeded = (result: Result): CommandRunOutcome => ({ state: 'succeeded', result })
const failed = (reason: string, result: Result = {}): CommandRunOutcome => ({
  state: 'failed',
  reason,
  result,
})

/** git's words kept in a result: their last 32 KB. */
const kept = (text: string): Pick<Result, 'output' | 'truncated'> => {
  const cut = cutGitOutput(text.trim())
  return cut.output === ''
    ? {}
    : { output: cut.output, ...(cut.truncated ? { truncated: true } : {}) }
}

/** A name that reads as an option is no ref: git and gh are never handed one. */
const unsafeRef = (ref: string): boolean => ref.startsWith('-') || /\s/.test(ref)

const present = async (path: string): Promise<boolean> =>
  (await lstat(path).catch(() => null)) !== null

/**
 * The end of a step that did not do its work because it ran out of time or met a lock file that
 * stayed; `undefined` for any other answer.
 */
function stopped(res: GitResult | (GitResult & { locked?: true; lockFile?: string })) {
  if (res.timedOut) return failed('timeout', kept(res.output))
  if (isGitLocked(res)) {
    return failed('git-locked', {
      ...kept(res.output),
      ...(res.lockFile ? { lockFile: res.lockFile } : {}),
    })
  }
  return undefined
}

export function issueGitKinds(deps: IssueGitCommandDeps = {}): {
  readonly rebase: CommandKindDefinition<IssueRebaseCommandBody>
  readonly pr: CommandKindDefinition<IssuePrCommandBody>
  readonly merge: CommandKindDefinition<IssueMergeCommandBody>
} {
  const git = deps.git ?? runGit
  const gh = deps.gh ?? runGh
  const signedIn = deps.githubStatus ?? (() => githubCliStatus())
  const changing = (argv: readonly string[], cwd: string) =>
    retryOnGitLock(() => git(argv, cwd), deps.retry)

  /** The path git keeps `name` at for the checkout in `cwd` (`rebase-merge`, `index.lock`). */
  const gitPath = async (cwd: string, name: string): Promise<string | undefined> => {
    const res = await git(['rev-parse', '--git-path', name], cwd)
    const path = res.stdout.trim()
    if (!res.ok || path === '') return undefined
    return isAbsolute(path) ? path : join(cwd, path)
  }

  const rebaseInProgress = async (worktree: string): Promise<boolean> => {
    for (const name of ['rebase-merge', 'rebase-apply']) {
      const path = await gitPath(worktree, name)
      if (path && (await present(path))) return true
    }
    return false
  }

  const headOf = async (cwd: string): Promise<string | undefined> => {
    const res = await git(['rev-parse', '--verify', '--quiet', 'HEAD'], cwd)
    const sha = res.stdout.trim()
    return res.ok && sha !== '' ? sha : undefined
  }

  /** The commit `refs/heads/<branch>` names, or `undefined`. */
  const tipOf = async (cwd: string, branch: string): Promise<string | undefined> => {
    if (unsafeRef(branch)) return undefined
    const res = await git(
      ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`],
      cwd,
    )
    const sha = res.stdout.trim()
    return res.ok && sha !== '' ? sha : undefined
  }

  const inParent = async (cwd: string, tip: string, parentBranch: string): Promise<boolean> =>
    (await git(['merge-base', '--is-ancestor', tip, `refs/heads/${parentBranch}`], cwd)).ok

  /** A git lock file of the checkout in `cwd` that is there now, for a restart check. */
  const leftLock = async (cwd: string): Promise<Pick<Result, 'lockFile'>> => {
    const path = await gitPath(cwd, 'index.lock')
    return path && (await present(path)) ? { lockFile: path } : {}
  }

  /**
   * Rebase the worktree onto `parentBranch`, holding the repository's lock: `undefined` when it
   * finished, else how the command ends.
   */
  const rebaseIn = async (
    worktree: string,
    parentBranch: string,
  ): Promise<{ readonly done: Result } | { readonly ended: CommandRunOutcome }> => {
    if (unsafeRef(parentBranch)) {
      return { ended: failed('git-failed', { output: `not a branch name: ${parentBranch}` }) }
    }
    if (await rebaseInProgress(worktree)) {
      return {
        ended: failed('conflict', {
          output: 'A rebase is already in progress in the worktree; finish or abort it first.',
        }),
      }
    }
    const status = await git(['status', '--porcelain=v1', '--untracked-files=no'], worktree)
    const timed = stopped(status)
    if (timed) return { ended: timed }
    if (!status.ok) return { ended: failed('git-failed', kept(status.output)) }
    if (status.stdout.trim() !== '') return { ended: failed('dirty', kept(status.stdout)) }
    const res = await changing(['rebase', '--', parentBranch], worktree)
    const end = stopped(res)
    if (end) return { ended: end }
    if (!res.ok) {
      // The conflict stays in progress: the agent resolves it in the worktree.
      return {
        ended: failed(
          (await rebaseInProgress(worktree)) ? 'conflict' : 'git-failed',
          kept(res.output),
        ),
      }
    }
    const head = await headOf(worktree)
    return { done: { ...kept(res.output), ...(head ? { head } : {}) } }
  }

  /** Run `work` holding the repository's lock; a wait past 60 s is `repo-busy`. */
  const locked = async (
    path: string,
    work: () => Promise<CommandRunOutcome>,
  ): Promise<CommandRunOutcome> => {
    try {
      return await withRepoLock(path, work, deps.lock)
    } catch (error) {
      if (error instanceof RepoBusyError) return failed('repo-busy')
      throw error
    }
  }

  const rebase: CommandKindDefinition<IssueRebaseCommandBody> = {
    schema: IssueRebaseCommandBody,
    run: async (body, context) => {
      if (context.signal.aborted) return { state: 'cancelled' }
      if (!(await present(body.worktreePath))) return failed('worktree-missing')
      return await locked(body.worktreePath, async () => {
        context.progress('rebasing')
        const rebased = await rebaseIn(body.worktreePath, body.parentBranch)
        return 'ended' in rebased ? rebased.ended : succeeded(rebased.done)
      })
    },
    onRestart: {
      check: async (body): Promise<CommandCheckOutcome> => {
        if (!(await present(body.worktreePath))) return failed('worktree-missing')
        if (await rebaseInProgress(body.worktreePath)) {
          return failed('conflict', {
            output: 'The rebase stopped before the machine restarted and is still in progress.',
          })
        }
        const head = await headOf(body.worktreePath)
        return succeeded(head ? { head } : {})
      },
    },
  }

  const pr: CommandKindDefinition<IssuePrCommandBody> = {
    schema: IssuePrCommandBody,
    run: async (body, context) => {
      if (context.signal.aborted) return { state: 'cancelled' }
      const cwd = body.worktreePath
      if (!(await present(cwd))) return failed('worktree-missing')
      if (unsafeRef(body.branch) || unsafeRef(body.parentBranch)) {
        return failed('git-failed', { output: 'not a branch name' })
      }
      context.progress('checking')
      // In a cloud sandbox `gh` gets its login per call (POD-9341); a missing one is `gh`'s own word.
      const status = sandboxGitActive() ? undefined : await signedIn()
      if (status !== undefined && status.state !== 'ready') {
        return failed('not-signed-in', {
          output:
            status.state === 'missing'
              ? 'The GitHub CLI (gh) is not installed on this machine.'
              : 'The GitHub CLI (gh) is not signed in on this machine.',
        })
      }
      const view = await gh(['pr', 'view', body.branch, '--json', 'url,state'], cwd)
      if (view.ok) {
        const found = parsePr(view.stdout)
        if (found && found.state !== 'CLOSED')
          return succeeded({ prUrl: found.url, prExisted: true })
      } else if (view.timedOut) {
        return failed('timeout', kept(view.output))
      }
      const remote = (
        await git(['config', '--get', `branch.${body.branch}.remote`], cwd)
      ).stdout.trim()
      const listed = await git(
        ['ls-remote', '--heads', '--', remote || 'origin', `refs/heads/${body.branch}`],
        cwd,
      )
      if (listed.timedOut) return failed('timeout', kept(listed.output))
      if (!listed.ok) return failed('git-failed', kept(listed.output))
      if (listed.stdout.trim() === '') {
        return failed('not-pushed', { output: `The remote has no branch ${body.branch}.` })
      }
      return await locked(cwd, async () => {
        context.progress('creating')
        const created = await gh(
          ['pr', 'create', '--base', body.parentBranch, '--head', body.branch, '--fill'],
          cwd,
        )
        if (created.timedOut) return failed('timeout', kept(created.output))
        if (!created.ok) return failed('pr-failed', kept(created.output))
        const url = created.output.match(/https?:\/\/\S+/)?.[0]
        return succeeded({ ...kept(created.output), ...(url ? { prUrl: url } : {}) })
      })
    },
    // The first look finds a pull request an earlier run made, so running again is safe.
    onRestart: 'repeat',
  }

  const merge: CommandKindDefinition<IssueMergeCommandBody> = {
    schema: IssueMergeCommandBody,
    // The condition asks only for a daemon that checks `expectedHead`. The check itself is in
    // the run, holding the repository's lock.
    runIf: (condition, body) => {
      const asked = IssueMergeRunIf.safeParse(condition)
      return asked.success && asked.data.expectedHead === body.expectedHead
    },
    run: async (body, context) => {
      if (context.signal.aborted) return { state: 'cancelled' }
      if (unsafeRef(body.branch) || unsafeRef(body.parentBranch)) {
        return failed('git-failed', { output: 'not a branch name' })
      }
      return await locked(body.repoPath, async () => await mergeLocked(body, context))
    },
    onRestart: {
      check: async (body): Promise<CommandCheckOutcome> => {
        const lock = await leftLock(body.repoPath)
        const tip = await tipOf(body.repoPath, body.branch)
        if (tip && (await inParent(body.repoPath, tip, body.parentBranch))) {
          return succeeded({
            landedSha: tip,
            output: 'The merge had finished before the machine restarted.',
            ...lock,
          })
        }
        if (body.worktreePath && (await present(body.worktreePath))) {
          if (await rebaseInProgress(body.worktreePath)) {
            return failed('conflict', {
              output: 'The rebase stopped before the machine restarted and is still in progress.',
              rebased: false,
              ...lock,
            })
          }
        }
        return failed('not-done', { rebased: false, ...lock })
      },
    },
  }

  const mergeLocked = async (
    body: IssueMergeCommandBody,
    context: CommandRunContext,
  ): Promise<CommandRunOutcome> => {
    let rebased = false
    let rebaseSkipped: Result['rebaseSkipped']
    const outputs: string[] = []
    /** The commit the branch must be at: the one looked at, then what the rebase made of it. */
    let mustBe = body.expectedHead
    const moved = (tip: string | undefined, how: Result): CommandRunOutcome | undefined =>
      mustBe !== undefined && tip !== undefined && !tip.startsWith(mustBe)
        ? failed('head-moved', { ...how, head: tip })
        : undefined
    const before = moved(await tipOf(body.repoPath, body.branch), { rebased })
    if (before) return before
    if (!body.autoRebase) rebaseSkipped = 'off'
    else if (!body.worktreePath) rebaseSkipped = 'no-worktree'
    else if (!(await present(body.worktreePath))) rebaseSkipped = 'worktree-missing'
    else {
      context.progress('rebasing')
      const done = await rebaseIn(body.worktreePath, body.parentBranch)
      if ('ended' in done) {
        // Nothing is merged after a rebase that did not finish.
        const ended = done.ended as Extract<CommandRunOutcome, { state: 'failed' }>
        return { ...ended, result: { ...(ended.result as Result), rebased: false } }
      }
      rebased = true
      if (mustBe !== undefined) mustBe = done.done.head ?? mustBe
      if (done.done.output) outputs.push(done.done.output)
    }
    const how = { rebased, ...(rebaseSkipped ? { rebaseSkipped } : {}) }
    const withOutput = (text?: string) => kept([...outputs, text ?? ''].join('\n'))

    context.progress('checking')
    // The repository's own folder is never switched: it may be a live checkout.
    const on = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], body.repoPath)
    const timed = stopped(on)
    if (timed) return timed
    const current = on.ok ? on.stdout.trim() : '(detached HEAD)'
    if (current !== body.parentBranch) {
      return failed('root-not-on-parent', {
        ...how,
        currentBranch: current,
        ...withOutput(
          `repo root at ${body.repoPath} is on '${current}', not the parent branch '${body.parentBranch}'. Check out ${body.parentBranch} there before merging.`,
        ),
      })
    }
    const tip = await tipOf(body.repoPath, body.branch)
    if (!tip) {
      return failed('git-failed', { ...how, ...withOutput(`no branch ${body.branch} here`) })
    }
    const since = moved(tip, how)
    if (since) return since
    if (await inParent(body.repoPath, tip, body.parentBranch)) {
      return succeeded({ ...how, landedSha: tip, alreadyLanded: true, ...withOutput() })
    }

    context.progress('merging')
    // The tip read above, so the stamp names what was merged even if the branch moves now.
    const res = await changing(['merge', '--ff-only', '--', tip], body.repoPath)
    const end = stopped(res)
    if (end) {
      const ended = end as Extract<CommandRunOutcome, { state: 'failed' }>
      return { ...ended, result: { ...(ended.result as Result), ...how } }
    }
    if (!res.ok) {
      return failed(
        /not possible to fast-forward|not a fast-forward|cannot fast-forward/i.test(res.output)
          ? 'not-fast-forward'
          : 'git-failed',
        { ...how, ...withOutput(res.output) },
      )
    }
    return succeeded({ ...how, landedSha: tip, ...withOutput(res.output) })
  }

  return { rebase, pr, merge }
}

/** `gh pr view --json url,state`'s answer, or `undefined`. */
function parsePr(stdout: string): { readonly url: string; readonly state: string } | undefined {
  try {
    const parsed = JSON.parse(stdout) as { url?: unknown; state?: unknown }
    return typeof parsed.url === 'string' && parsed.url !== ''
      ? { url: parsed.url, state: typeof parsed.state === 'string' ? parsed.state : 'OPEN' }
      : undefined
  } catch {
    return undefined
  }
}

const kinds = issueGitKinds()
registerCommandKind('issue.rebase', kinds.rebase)
registerCommandKind('issue.pr', kinds.pr)
registerCommandKind('issue.merge', kinds.merge)
