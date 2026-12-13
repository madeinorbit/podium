/**
 * ONE GIT REPOSITORY IS CHANGED BY ONE MACHINE COMMAND AT A TIME (POD-8176).
 *
 * Every mutating git step a daemon handler runs is wrapped in `withRepoLock`. The daemon is one
 * process per machine, so the lock lives in this process's memory: nothing is written to disk,
 * and nothing in a person's checkout is ever created or deleted for it.
 *
 * - The lock is keyed by the repository's COMMON git directory (`git rev-parse
 *   --git-common-dir`, as a real path), so a checkout and all its linked worktrees share one.
 * - Waiters are served in arrival order. A wait longer than `waitMs` (60 s) throws
 *   `RepoBusyError` and leaves the queue; the handler ends its command `failed` `repo-busy`
 *   ("The repository was busy; try again") having changed nothing.
 * - The lock is released when `fn` settles, also on a throw.
 *
 * `withWorktreePathLock` is a second lock per worktree path, taken INSIDE the repository lock by
 * the work-folder function (`../runtime/work-folder.ts`), so two runs for one path never
 * interleave, even across repositories that are moved or linked.
 */
import { realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { type GitRunner, runGit } from './run-git'

/** How long a step waits for a repository at most. */
export const REPO_LOCK_WAIT_MS = 60_000
/** The sentence a person reads for `repo-busy`. */
export const REPO_BUSY_TEXT = 'The repository was busy; try again'

/** The lock was not free within the wait: nothing was changed. */
export class RepoBusyError extends Error {
  readonly reason = 'repo-busy' as const
  constructor(
    readonly key: string,
    readonly waitedMs: number,
  ) {
    super(REPO_BUSY_TEXT)
    this.name = 'RepoBusyError'
  }
}

export interface RepoLockOptions {
  /** The longest wait for the lock; 60 s by default. */
  readonly waitMs?: number
}

interface Waiter {
  grant(): void
}

/** An in-process lock per key: arrival order, a bounded wait, released when the work settles. */
class KeyedLock {
  /** A key present is held; its array is the queue behind the holder. */
  private readonly queues = new Map<string, Waiter[]>()

  async run<T>(key: string, fn: () => Promise<T> | T, waitMs: number): Promise<T> {
    await this.acquire(key, waitMs)
    try {
      return await fn()
    } finally {
      this.release(key)
    }
  }

  held(key: string): boolean {
    return this.queues.has(key)
  }

  waiting(key: string): number {
    return this.queues.get(key)?.length ?? 0
  }

  private acquire(key: string, waitMs: number): Promise<void> {
    const queue = this.queues.get(key)
    if (!queue) {
      this.queues.set(key, [])
      return Promise.resolve()
    }
    return new Promise((resolveWait, rejectWait) => {
      const waiter: Waiter = {
        grant: () => {
          clearTimeout(timer)
          resolveWait()
        },
      }
      const timer = setTimeout(() => {
        const at = queue.indexOf(waiter)
        if (at >= 0) queue.splice(at, 1)
        rejectWait(new RepoBusyError(key, waitMs))
      }, waitMs)
      queue.push(waiter)
    })
  }

  private release(key: string): void {
    const queue = this.queues.get(key)
    if (!queue) return
    const next = queue.shift()
    // The next waiter takes the lock over; with none the key is free.
    if (next) next.grant()
    else this.queues.delete(key)
  }
}

const repoLocks = new KeyedLock()
const pathLocks = new KeyedLock()

/**
 * A path as it is compared: the real path of its nearest existing ancestor, joined with the
 * rest, so a link and its target, or a folder not made yet, name the same key.
 */
export async function resolvePathLoosely(path: string): Promise<string> {
  const absolute = resolve(path)
  const rest: string[] = []
  let at = absolute
  for (;;) {
    try {
      const real = await realpath(at)
      return rest.length === 0 ? real : join(real, ...rest.reverse())
    } catch {
      const parent = dirname(at)
      if (parent === at) return absolute
      rest.push(basename(at))
      at = parent
    }
  }
}

/**
 * The repository's lock key: its common git directory as a real path. `undefined` when
 * `repoPath` is not inside a git repository on this machine.
 */
export async function repoLockKey(
  repoPath: string,
  git: GitRunner = runGit,
): Promise<string | undefined> {
  const res = await git(['rev-parse', '--git-common-dir'], repoPath)
  const dir = res.stdout.trim()
  if (!res.ok || dir === '') return undefined
  return await resolvePathLoosely(resolve(repoPath, dir))
}

/** Run `fn` holding the lock of the repository whose key `repoLockKey` gave. */
export async function withRepoLockKey<T>(
  key: string,
  fn: () => Promise<T> | T,
  options: RepoLockOptions = {},
): Promise<T> {
  return await repoLocks.run(key, fn, options.waitMs ?? REPO_LOCK_WAIT_MS)
}

/**
 * Run `fn` holding the lock of the repository at `repoPath`. A path that is not a repository
 * (a folder already gone) is locked by its own resolved path, so its callers still never
 * overlap. Throws `RepoBusyError` after `waitMs`.
 */
export async function withRepoLock<T>(
  repoPath: string,
  fn: () => Promise<T> | T,
  options: RepoLockOptions & { readonly git?: GitRunner } = {},
): Promise<T> {
  const key =
    (await repoLockKey(repoPath, options.git)) ?? `path:${await resolvePathLoosely(repoPath)}`
  return await withRepoLockKey(key, fn, options)
}

/** Run `fn` holding the lock of one worktree path (resolved). Throws `RepoBusyError` too. */
export async function withWorktreePathLock<T>(
  path: string,
  fn: () => Promise<T> | T,
  options: RepoLockOptions = {},
): Promise<T> {
  const key = await resolvePathLoosely(path)
  return await pathLocks.run(key, fn, options.waitMs ?? REPO_LOCK_WAIT_MS)
}

/** For tests: whether a repository key is held now, and how many wait behind its holder. */
export function repoLockHeld(key: string): boolean {
  return repoLocks.held(key)
}
export function repoLockWaiting(key: string): number {
  return repoLocks.waiting(key)
}
