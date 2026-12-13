/**
 * A GIT LOCK FILE IS WAITED OUT A LITTLE, NEVER DELETED (POD-8176; machine commands rule 11).
 *
 * An agent's own git can hold `index.lock`, a ref's lock, `config.lock` or `shallow.lock` for a
 * moment. A step that fails on one is tried again up to three times, 1 s apart. When the lock is
 * still there after the last try the step answers `locked: true` with the lock file's path, and
 * the handler ends its command `failed` `git-locked` (or `unknown` in a restart check).
 *
 * NO DAEMON CODE DELETES A LOCK FILE IN A PERSON'S CHECKOUT: a lock that stays may belong to a
 * git that still runs, and removing it can corrupt the person's index or refs.
 */
import { type GitResult, type GitRunner, runGit } from './run-git'

/** How many times a locked step is tried again. */
export const GIT_LOCK_RETRIES = 3
/** The pause between two tries. */
export const GIT_LOCK_RETRY_DELAY_MS = 1000

const LOCK_FAILURE =
  /cannot lock ref|index\.lock|config\.lock|shallow\.lock|could not lock config file|Unable to create '[^']*\.lock'/i

/** Whether git's output says a step failed on a lock file. */
export function isGitLockFailure(output: string): boolean {
  return LOCK_FAILURE.test(output)
}

/** The lock file git names in its output, when it names one. */
export function gitLockFile(output: string): string | undefined {
  const quoted = output.match(/'([^'\n]*\.lock)'/)?.[1]
  if (quoted) return quoted
  const config = output.match(/could not lock config file ([^\n:]+):/i)?.[1]
  return config ? `${config}.lock` : undefined
}

export interface GitLockRetryOptions {
  readonly retries?: number
  readonly delayMs?: number
  /** The pause between tries; a timer by default. */
  readonly sleep?: (ms: number) => Promise<void>
}

/** A step's result once the retries are spent on a lock file. */
export type GitLocked<R> = R & {
  readonly ok: false
  readonly locked: true
  readonly lockFile?: string
}

const sleepFor = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

/**
 * Run `step`, and again while it fails on a lock file, up to `retries` more times. Any other
 * failure and any success are answered at once.
 */
export async function retryOnGitLock<R extends { readonly ok: boolean; readonly output: string }>(
  step: () => Promise<R>,
  options: GitLockRetryOptions = {},
): Promise<R | GitLocked<R>> {
  const retries = options.retries ?? GIT_LOCK_RETRIES
  const delayMs = options.delayMs ?? GIT_LOCK_RETRY_DELAY_MS
  const sleep = options.sleep ?? sleepFor
  let res = await step()
  for (let attempt = 0; !res.ok && isGitLockFailure(res.output); attempt += 1) {
    if (attempt >= retries) {
      const lockFile = gitLockFile(res.output)
      return { ...res, ok: false, locked: true, ...(lockFile ? { lockFile } : {}) }
    }
    await sleep(delayMs)
    res = await step()
  }
  return res
}

/** One git step by its argv, tried again on a lock file. */
export async function gitWithLockRetry(
  argv: readonly string[],
  options: GitLockRetryOptions & { readonly cwd: string; readonly git?: GitRunner },
): Promise<GitResult | GitLocked<GitResult>> {
  const git = options.git ?? runGit
  return await retryOnGitLock(() => git(argv, options.cwd), options)
}

/** Whether a step's result is a lock that stayed. */
export function isGitLocked<R>(res: R | GitLocked<R>): res is GitLocked<R> {
  return (res as { locked?: boolean }).locked === true
}
