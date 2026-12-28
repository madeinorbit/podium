/**
 * SAVED WORK COMES BACK (`sandbox.restore`, POD-9333; docs/design/cloud-sandboxes.md 3.10), in a
 * fresh clone in the sandbox that takes over, before any session of the old one runs in it.
 *
 * Per entry: the objects are added, the branch is put at the commit it had, its worktree is made
 * at its path, and the files nobody had committed are laid over it, not committed, as they were.
 * Deleted files are deleted again. The stash is stored again, in its order.
 *
 * THE ORIGIN MAY HAVE MOVED. A save stands on commits of the origin's default branch; one the
 * clone lacks is asked for by its id. A branch the origin moved keeps the saved commits, and the
 * person sees both, as after any push of somebody else. A branch that was fully pushed and is
 * gone from the origin has nothing of its own: its worktree starts from the default branch.
 *
 * RUNS AGAIN after a failure or a daemon restart: what is there already is left as it is. Nothing
 * of the save is let go here; the server keeps it until a newer one is whole.
 */
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isMachinePathWithinRoot,
  joinMachinePath,
  machinePathRelativeToRoot,
  machinePathSegments,
  machinePathsEqual,
  parseGitWorktreeList,
  sameWorktreePath,
} from '@podium/model'
import {
  type RestoreWork,
  SANDBOX_RESTORE_LIMIT_MS,
  SandboxRestoreCommandBody,
  type SandboxRestoreCommandResult,
  type SandboxRestoreReason,
} from '@podium/protocol/daemon'
import { RepoBusyError, type RepoLockOptions, withRepoLock } from '../git/repo-lock'
import { gitPiped, placeBranch } from '../machine-commands/branch-transfer'
import type {
  CommandKindDefinition,
  CommandRunContext,
  CommandRunOutcome,
} from '../machine-commands/kinds'
import { bounded } from '../machine-commands/peek'
import { type ConversationHomes, unpackConversation } from './conversations'
import { commitOf, gitStep, lines, mustGit } from './git'
import { hasCommits } from './save'

class RestoreError extends Error {
  constructor(
    readonly reason: SandboxRestoreReason,
    message: string,
    readonly entry?: string,
  ) {
    super(message)
  }
}

export interface SandboxRestoreDeps {
  readonly conversations: ConversationHomes
  readonly limitMs?: number
  readonly lock?: RepoLockOptions
}

/** Get commits the clone lacks from its origin, by id. The answer is in the repository. */
const fetchCommits = async (repo: string, shas: readonly string[]): Promise<void> => {
  if (shas.length > 0) await gitStep(repo, ['fetch', '--quiet', '--no-tags', 'origin', ...shas])
}

/** `path` of the sandbox before, in this clone. */
function placeOf(path: string, repo: { readonly path: string; readonly was: string }): string {
  if (machinePathsEqual(path, repo.was)) return repo.path
  if (!isMachinePathWithinRoot(repo.was, path)) return path
  const below = machinePathRelativeToRoot(repo.was, path) ?? ''
  return joinMachinePath(repo.path, ...machinePathSegments(below, repo.was))
}

const worktreesOf = async (repo: string) =>
  parseGitWorktreeList(await mustGit(repo, ['worktree', 'list', '--porcelain', '-z']))

async function addObjects(
  repo: string,
  work: RestoreWork,
  context: CommandRunContext,
  signal: AbortSignal,
): Promise<void> {
  const wanted = work.stash ?? [work.wip ?? work.tip].filter((sha) => sha !== null)
  if (await hasCommits(repo, wanted)) return
  if (!work.file) return await fetchCommits(repo, wanted)
  if (!(await hasCommits(repo, work.basis))) {
    await fetchCommits(repo, work.basis)
    if (!(await hasCommits(repo, work.basis)))
      throw new RestoreError('missing-base', 'the origin no longer has the commit it stands on')
  }
  const scratch = await mkdtemp(join(tmpdir(), 'podium-restore-'))
  try {
    const path = join(scratch, 'pack')
    await context.readFileTo(work.file, path, { signal })
    const added = await gitPiped(
      repo,
      ['index-pack', '--stdin', '--fix-thin'],
      { stdin: { path } },
      signal,
    )
    if (!added.ok) throw new Error(`git index-pack: ${added.output.slice(-1000)}`)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
  if (!(await hasCommits(repo, wanted)))
    throw new RestoreError('missing-commit', 'the saved file does not hold its commits')
}

/** Where a fully pushed branch starts when the origin no longer has its commit. */
async function startOf(repo: string, work: RestoreWork): Promise<string> {
  const candidates = [work.tip, `refs/remotes/origin/${work.branch}`, 'refs/remotes/origin/HEAD']
  for (const rev of [...candidates, 'HEAD']) {
    const sha = rev ? await commitOf(repo, rev) : undefined
    if (sha) return sha
  }
  throw new RestoreError('missing-commit', 'the repository has no commit to start from')
}

/** The branch at `tip`, by its own name; a clone that has the name elsewhere gives it another. */
async function putBranch(repo: string, name: string, tip: string): Promise<string> {
  const at = await commitOf(repo, `refs/heads/${name}`)
  if (at === tip) return name
  const tree = (await worktreesOf(repo)).find((candidate) => candidate.branch === name)
  if (tree && at) {
    // The clone checked it out by itself: nobody worked here yet.
    const clean = (await mustGit(tree.path, ['status', '--porcelain'])).trim() === ''
    const ours = (await gitStep(repo, ['rev-list', '--count', at, '--not', '--remotes'])).stdout
    if (clean && Number(ours) === 0) {
      await mustGit(tree.path, ['reset', '--quiet', '--hard', tip])
      return name
    }
  }
  const placed = await placeBranch(repo, { name, tip })
  if (!placed) throw new Error(`no branch could be made for ${name}`)
  // Checked out before it had a commit: a repository made here.
  if (tree && placed === name) await mustGit(tree.path, ['reset', '--quiet', '--hard'])
  return placed
}

async function putWorktree(
  repo: string,
  path: string,
  branch: string | undefined,
  tip: string,
): Promise<void> {
  const trees = await worktreesOf(repo)
  const there = trees.find((tree) => sameWorktreePath(tree.path, path))
  const right = (tree: (typeof trees)[number]) =>
    branch ? tree.branch === branch : tree.detached && tree.head === tip
  if (there) {
    if (right(there)) return
    const clean = (await mustGit(path, ['status', '--porcelain'])).trim() === ''
    if (!clean || !machinePathsEqual(path, repo))
      throw new RestoreError('path-in-use', `${path} is a worktree with something else in it`)
    await mustGit(path, ['checkout', '--quiet', ...(branch ? [branch] : ['--detach', tip]), '--'])
    return
  }
  const names = await readdir(path).catch(() => [])
  if (names.length > 0) throw new RestoreError('path-in-use', `${path} is not empty`)
  await mustGit(repo, [
    'worktree',
    'add',
    '--quiet',
    ...(branch ? ['--', path, branch] : ['--detach', '--', path, tip]),
  ])
}

/** A repository Podium did not clone, made again: empty, or with what its origin has. */
async function makeRepository(path: string, origin: string | undefined): Promise<void> {
  await mkdir(path, { recursive: true })
  if (!origin) return void (await mustGit(path, ['init', '--quiet', '--initial-branch=main']))
  // The path is made by `mkdir`: the clone goes into the empty folder.
  await mustGit(path, ['clone', '--quiet', '--', origin, '.'])
}

async function restoreWork(
  repo: { readonly path: string; readonly was: string },
  work: RestoreWork,
  context: CommandRunContext,
  signal: AbortSignal,
): Promise<string | undefined> {
  await addObjects(repo.path, work, context, signal)
  if (work.stash) {
    const have = new Set(lines((await gitStep(repo.path, ['stash', 'list', '--format=%H'])).stdout))
    for (const sha of [...work.stash].reverse()) {
      if (have.has(sha)) continue
      const says = (await mustGit(repo.path, ['show', '--no-patch', '--format=%s', sha])).trim()
      await mustGit(repo.path, ['stash', 'store', '-m', says, sha])
    }
    return undefined
  }
  const tip = work.tip === null ? undefined : await startOf(repo.path, work)
  let branch = work.branch
  if (branch && tip) {
    branch = await putBranch(repo.path, branch, tip)
    if (await commitOf(repo.path, `refs/remotes/origin/${branch}`))
      await gitStep(repo.path, ['branch', `--set-upstream-to=origin/${branch}`, branch])
  }
  if (work.worktreePath) {
    const path = placeOf(work.worktreePath, repo)
    if (tip) await putWorktree(repo.path, path, branch, tip)
    if (work.wip) {
      await mustGit(path, ['restore', `--source=${work.wip}`, '--worktree', '--', ':/'])
    }
  }
  return branch === work.branch ? undefined : branch
}

export function sandboxRestoreKind(
  deps: SandboxRestoreDeps,
): CommandKindDefinition<SandboxRestoreCommandBody> {
  return {
    schema: SandboxRestoreCommandBody,
    onRestart: 'repeat',
    run: async (body, context) => {
      const done: string[] = []
      const renamed: { id: string; branch: string }[] = []
      const answer = (): SandboxRestoreCommandResult => ({
        done,
        ...(renamed.length > 0 ? { renamed } : {}),
      })
      const failed = (reason: SandboxRestoreReason, error: string, id?: string) =>
        ({
          state: 'failed',
          reason,
          result: {
            ...answer(),
            error: error.slice(0, 2000),
            ...(id ? { failedId: id } : {}),
          } satisfies SandboxRestoreCommandResult,
        }) satisfies CommandRunOutcome
      return await bounded(
        context,
        AbortSignal.timeout(deps.limitMs ?? SANDBOX_RESTORE_LIMIT_MS),
        async (signal) => {
          let at: string | undefined
          try {
            const { repo } = body
            if (repo) {
              const isThere = async () => (await gitStep(repo.path, ['rev-parse', '--git-dir'])).ok
              if (!(await isThere()) && repo.make) await makeRepository(repo.path, repo.make.origin)
              if (!(await isThere()))
                return failed('missing-repository', `${repo.path} is no repository`)
              await withRepoLock(
                repo.path,
                async () => {
                  for (const work of repo.work) {
                    signal.throwIfAborted()
                    at = work.id
                    const name = await restoreWork(repo, work, context, signal)
                    if (name) renamed.push({ id: work.id, branch: name })
                    done.push(work.id)
                  }
                },
                deps.lock,
              )
            }
            for (const { id, file, agentKind } of body.conversations) {
              signal.throwIfAborted()
              at = id
              const stateDir = await deps.conversations.stateDir(agentKind)
              if (stateDir) {
                const scratch = await mkdtemp(join(tmpdir(), 'podium-restore-'))
                try {
                  const path = join(scratch, 'conversation')
                  await context.readFileTo(file, path, { signal })
                  await unpackConversation(path, stateDir, signal)
                } finally {
                  await rm(scratch, { recursive: true, force: true })
                }
              }
              done.push(id)
            }
            return { state: 'succeeded', result: answer() }
          } catch (error) {
            if (signal.aborted) throw error
            const message = error instanceof Error ? error.message : String(error)
            if (error instanceof RepoBusyError) return failed('repo-busy', message, at)
            if (error instanceof RestoreError) return failed(error.reason, message, at)
            return failed(
              /\.lock'?: File exists/.test(message) ? 'git-locked' : 'restore-failed',
              message,
              at,
            )
          }
        },
      )
    },
  }
}
