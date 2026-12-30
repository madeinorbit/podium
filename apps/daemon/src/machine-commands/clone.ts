/**
 * CLONING A REPOSITORY ONTO THIS MACHINE (POD-8082): the machine command `repo.clone`.
 *
 * The body names the repository (`{ github: 'owner/name' }` through the machine's own GitHub CLI
 * login, or `{ originUrl }` through `git clone`) and the folder: `<parentPath>/<name>`, or the
 * managed folder `<home>/podium-repos/<name>-<suffix>`, whose `<home>` only this daemon knows.
 * The daemon makes every check itself and reports one result; the server registers the clone
 * when the command ends.
 *
 * Under the folder's lock (`withWorktreePathLock`, POD-8176; a wait over 60 s ends `failed`
 * `repo-busy` having changed nothing):
 *  (a) the folder is already a complete clone of this repository (the same origin; for a GitHub
 *      repository the same `owner/name`) → `succeeded { path, originUrl, head, existed: true }`;
 *  (b) the folder is there and is anything else → `failed` `exists`; it is never touched;
 *  (c) for GitHub, a CLI that is not signed in → `failed` `not-signed-in`;
 *  (d) otherwise the MARKER `command-markers/<command id>.json` is written in the daemon's own
 *      state directory (never next to the folder: it would litter a person's folder), then the
 *      folder is made (it must not exist: a folder that appeared meanwhile is `exists`), then the
 *      clone runs as a child process in its own process group, tied to the command's signal and
 *      to its own limit of 30 minutes. A cancel kills it and removes the folder (`cancelled`); the
 *      limit does the same and ends `failed` `timed-out`; a failed clone removes the folder and
 *      ends `failed` `clone` (`disk-full` when there was no room) with git's last 32 KB. On success the origin and the head are read
 *      from the clone's own config. The marker goes last.
 *
 * IN A CLOUD SANDBOX (`sandbox: true`, POD-9341) the clone always goes over https with git's logins
 * from Podium: a `git@` or `ssh://` address is turned into its https form, a GitHub repository is
 * cloned by its address, and nothing needs to be signed in. A clone that failed because no source
 * had a login ends `failed` `no-git-access`, its `error` the sentence that names what to connect.
 *
 * AFTER A DAEMON RESTART (`onRestart: { check }`), one of three answers, and a folder this command
 * did not make is never removed:
 *  - a complete clone of the repository at the folder → `succeeded` with its result;
 *  - this command's marker is there and the folder is partial → the folder the command made is
 *    removed, then the marker, and it ends `failed` `interrupted` (the person asks again);
 *  - no folder (with or without the marker) → `failed` `not-started`: nothing was made.
 * In a sandbox nobody is there to ask again, and a new one restarts within its first seconds to
 * update itself: there, the last two clone again from the start instead, up to three times.
 * There a managed clone also grows under a name of its own beside the folder and takes the
 * folder's name when it is whole. A fresh cloud disk refuses files for some seconds in a folder
 * made again under the name of one just removed, and the git of the daemon before may still run.
 * A folder that is there with no marker and is not a clone of the repository is the answer (b)
 * of the run that crashed: `failed` `exists`, untouched.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { httpsOriginUrl, normalizeOriginUrl } from '@podium/model'
import type { GitHubCliStatusWire } from '@podium/protocol'
import {
  MACHINE_COMMAND_PROGRESS_MIN_GAP_MS,
  MANAGED_CLONES_FOLDER,
  RepoCloneCommandBody,
  type RepoCloneCommandResult,
} from '@podium/protocol/daemon'
import { stateDir } from '@podium/runtime/config'
import { isDiskFull } from '../db'
import { cutGitOutput } from '../git/output'
import { RepoBusyError, type RepoLockOptions, withWorktreePathLock } from '../git/repo-lock'
import { type GitRunner, runGit } from '../git/run-git'
import { githubCliStatus } from '../github-cli'
import { currentSandboxGit, type SandboxGit } from '../sandbox-git/sandbox-git'
import {
  type CommandCheckOutcome,
  type CommandKindDefinition,
  type CommandRunContext,
  type CommandRunOutcome,
  registerCommandKind,
} from './kinds'

/** The daemon's own limit for one clone, from its start here. */
export const REPO_CLONE_LIMIT_MS = 30 * 60_000

/** The folder under the state directory that holds the commands' markers. */
export const COMMAND_MARKERS_FOLDER = 'command-markers'

/** The most output kept while a clone runs; a result keeps the last 32 KB of it. */
const OUTPUT_KEEP_BYTES = 256 * 1024

const ERROR_MAX = 2000

export interface CloneChildResult {
  /** The exit code; `null` when it was killed or could not start. */
  readonly code: number | null
  /** stdout and stderr as they came, the last 256 KB. */
  readonly output: string
}

/** Run one clone child in `cwd`; kill it (and what it started) when `signal` aborts. */
export type CloneSpawn = (
  file: string,
  argv: readonly string[],
  options: {
    readonly cwd: string
    readonly signal: AbortSignal
    readonly onStderr?: (chunk: string) => void
  },
) => Promise<CloneChildResult>

export interface RepoCloneCommandDeps {
  /** The daemon's state directory, where the markers live. */
  readonly stateDir?: () => string
  /** This machine's home folder, for a managed clone. */
  readonly homeDir?: () => string
  /** The clone's own limit; 30 minutes. */
  readonly limitMs?: number
  /** How long a sandbox waits before each clone after a restart ({@link AGAIN}). */
  readonly againMs?: number
  /** A signal that aborts after `ms`: `AbortSignal.timeout` by default (a test's clock). */
  readonly limit?: (ms: number) => AbortSignal
  /** The programs: `git` and `gh` on the PATH by default. */
  readonly bins?: { readonly git?: string; readonly gh?: string }
  /** The GitHub CLI's login, asked before a GitHub clone. */
  readonly githubStatus?: () => Promise<GitHubCliStatusWire>
  /** The child process of the clone. */
  readonly spawnClone?: CloneSpawn
  /** The git that reads the folder (origin, head, status). */
  readonly git?: GitRunner
  /** This machine's git as a cloud sandbox's (POD-9341). */
  readonly sandboxGit?: () => SandboxClone | undefined
  /** The folder lock's wait (60 s). */
  readonly lock?: RepoLockOptions
}

/** How often a sandbox clones after a restart that cut its clone off. */
const AGAIN = 3

/** What a clone in a cloud sandbox needs of its git set-up (`sandbox-git/sandbox-git.ts`). */
export type SandboxClone = Pick<SandboxGit, 'cloneAddress' | 'configPath' | 'refusalFor'>

/** The address a sandbox clones: a GitHub repository by its https address. */
const sandboxOrigin = (repository: RepoCloneCommandBody['repository']): string =>
  'github' in repository ? `https://github.com/${repository.github}.git` : repository.originUrl

/** A marker: this command made (or was about to make) `destination`. */
interface CloneMarker {
  readonly commandId: string
  readonly destination: string
  /** Where the clone grows, when that is not `destination` itself. */
  readonly growsAt?: string
  readonly existedBefore: false
}

/** The home folder as the folder browser answers it (`dir.browse`'s `homePath`). */
const defaultHome = (): string => process.env.HOME || homedir()

/** The folder a body names, on this machine. */
export function cloneDestination(body: RepoCloneCommandBody, home: string): string {
  const { destination } = body
  if ('managed' in destination) {
    return join(
      home,
      MANAGED_CLONES_FOLDER,
      `${destination.managed.name}-${destination.managed.suffix}`,
    )
  }
  return join(destination.parentPath, destination.name)
}

/** The address a GitHub repository is compared by: `github.com/<owner>/<name>`, any case. */
const githubKey = (repository: string): string => `github.com/${repository}`.toLowerCase()

/** Whether `origin` (a clone's `remote.origin.url`) is the body's repository. */
export function sameRepository(body: RepoCloneCommandBody, origin: string): boolean {
  if (body.sandbox && 'originUrl' in body.repository) {
    // A sandbox's clone holds the https form of the address it was asked for.
    const asked = httpsOriginUrl(body.repository.originUrl)
    if (asked !== undefined) {
      return normalizeOriginUrl(httpsOriginUrl(origin)) === normalizeOriginUrl(asked)
    }
  }
  const found = normalizeOriginUrl(origin)
  if (found === '') return false
  if ('github' in body.repository) return found.toLowerCase() === githubKey(body.repository.github)
  return found === normalizeOriginUrl(body.repository.originUrl)
}

/** A marker file's name: the command id with anything a file name may not hold replaced. */
const markerName = (commandId: string): string =>
  `${commandId.replace(/[^A-Za-z0-9._-]/gu, '_')}.json`

/** End a child and every process of its group; on Windows, its tree. */
function killGroup(child: ChildProcess): void {
  const pid = child.pid
  if (pid === undefined) return
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } catch {}
    child.kill('SIGKILL')
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
}

/** The clone child: its own process group, no terminal prompt, killed with its group on abort. */
export const spawnCloneChild: CloneSpawn = (file, argv, options) =>
  new Promise((resolve) => {
    if (options.signal.aborted) {
      resolve({ code: null, output: '' })
      return
    }
    let child: ChildProcess
    try {
      child = spawn(file, [...argv], {
        cwd: options.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
        env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      })
    } catch (error) {
      resolve({ code: null, output: error instanceof Error ? error.message : String(error) })
      return
    }
    let output = ''
    const keep = (chunk: Buffer) => {
      output += chunk.toString('utf8')
      if (output.length > OUTPUT_KEEP_BYTES) output = output.slice(-OUTPUT_KEEP_BYTES)
    }
    child.stdout?.on('data', keep)
    child.stderr?.on('data', (chunk: Buffer) => {
      keep(chunk)
      options.onStderr?.(chunk.toString('utf8'))
    })
    const onAbort = () => killGroup(child)
    options.signal.addEventListener('abort', onAbort, { once: true })
    let settled = false
    const finish = (code: number | null, note?: string) => {
      if (settled) return
      settled = true
      options.signal.removeEventListener('abort', onAbort)
      resolve({ code, output: note ? `${output}\n${note}`.trim() : output })
    }
    child.on('error', (error) => finish(null, error.message))
    child.on('close', (code) => finish(code))
  })

/** Git redraws progress with CR, sometimes across pipe reads. Only a fixed step and its
 * percentage leave this process. Sample after five seconds, then at the link's own cadence. */
function cloneProgress(context: CommandRunContext) {
  let partial = ''
  let stage = 'waiting'
  let percent: number | undefined
  const report = () => {
    context.progress(stage, percent)
    timer = setTimeout(report, MACHINE_COMMAND_PROGRESS_MIN_GAP_MS)
  }
  let timer = setTimeout(report, 5000)
  return {
    onStderr(chunk: string) {
      const lines = (partial + chunk).split(/[\r\n]/)
      partial = lines.pop()?.slice(-256) ?? ''
      for (const line of lines) {
        const match =
          /^(?:remote: )?(Counting objects|Compressing objects|Receiving objects|Resolving deltas|Updating files):\s*(\d{1,2}|100)%/.exec(
            line,
          )
        if (!match?.[1]) continue
        stage = match[1].slice(0, match[1].indexOf(' ')).toLowerCase()
        percent = Number(match[2])
      }
    },
    close: () => clearTimeout(timer),
  }
}

export function repoCloneCommand(
  deps: RepoCloneCommandDeps = {},
): CommandKindDefinition<RepoCloneCommandBody> {
  const markersDir = () => join((deps.stateDir ?? stateDir)(), COMMAND_MARKERS_FOLDER)
  const home = deps.homeDir ?? defaultHome
  const limitMs = deps.limitMs ?? REPO_CLONE_LIMIT_MS
  const againMs = deps.againMs ?? 3_000
  const limitSignal = deps.limit ?? ((ms: number) => AbortSignal.timeout(ms))
  const gitBin = deps.bins?.git ?? 'git'
  const ghBin = deps.bins?.gh ?? 'gh'
  const signedIn = deps.githubStatus ?? (() => githubCliStatus())
  const spawnClone = deps.spawnClone ?? spawnCloneChild
  const git = deps.git ?? runGit
  const sandboxGit = deps.sandboxGit ?? currentSandboxGit

  const markerPath = (commandId: string) => join(markersDir(), markerName(commandId))

  const readMarker = async (commandId: string): Promise<CloneMarker | undefined> => {
    try {
      const marker = JSON.parse(await readFile(markerPath(commandId), 'utf8')) as CloneMarker
      return typeof marker.destination === 'string' ? marker : undefined
    } catch {
      return undefined
    }
  }

  const writeMarker = async (
    commandId: string,
    destination: string,
    growsAt: string,
  ): Promise<void> => {
    await mkdir(markersDir(), { recursive: true, mode: 0o700 })
    const marker: CloneMarker = {
      commandId,
      destination,
      ...(growsAt === destination ? {} : { growsAt }),
      existedBefore: false,
    }
    await writeFile(markerPath(commandId), `${JSON.stringify(marker)}\n`, { mode: 0o600 })
  }

  const removeMarker = async (commandId: string): Promise<void> => {
    await rm(markerPath(commandId), { force: true })
  }

  /** What is at `path`: nothing, or a folder or file. */
  const present = async (path: string): Promise<boolean> =>
    (await lstat(path).catch(() => null)) !== null

  /**
   * The folder as a clone: its origin and its head when it is the top of a git checkout whose
   * head resolves and whose files are all checked out; `undefined` when it is not (yet) one.
   */
  const completeClone = async (
    path: string,
  ): Promise<{ readonly originUrl: string; readonly head: string } | undefined> => {
    const top = await git(['rev-parse', '--show-toplevel'], path)
    if (!top.ok) return undefined
    const [real, topReal] = await Promise.all([
      realpathOr(path),
      realpathOr(top.stdout.trim() || path),
    ])
    if (real !== topReal) return undefined
    const origin = await git(['config', '--get', 'remote.origin.url'], path)
    if (!origin.ok || origin.stdout.trim() === '') return undefined
    const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD'], path)
    if (!head.ok || head.stdout.trim() === '') return undefined
    // A clone cut short in its checkout lists its missing files as deleted.
    const status = await git(['status', '--porcelain=v1', '--untracked-files=no'], path)
    if (!status.ok || status.stdout.trim() !== '') return undefined
    return { originUrl: origin.stdout.trim(), head: head.stdout.trim() }
  }

  const succeededWith = (
    path: string,
    clone: { readonly originUrl: string; readonly head: string },
    existed: boolean,
  ): CommandRunOutcome => ({
    state: 'succeeded',
    result: {
      path,
      originUrl: clone.originUrl,
      head: clone.head,
      existed,
    } satisfies RepoCloneCommandResult,
  })

  const failed = (reason: string, result?: RepoCloneCommandResult): CommandRunOutcome => ({
    state: 'failed',
    reason,
    ...(result === undefined ? {} : { result }),
  })

  /** Whether the clone grows under a name of its own first: see the header. */
  const growsApart = (body: RepoCloneCommandBody): boolean =>
    body.sandbox === true && 'managed' in body.destination

  /** A name beside `path` that nothing had before. */
  const unusedName = (path: string): string => `${path}.unfinished-${randomUUID().slice(0, 8)}`

  /** Best effort: what a clone left under a name nobody reads. */
  const discard = async (path: string): Promise<void> => {
    await rm(path, { recursive: true, force: true }).catch(() => undefined)
  }

  /**
   * A clone that never finished, in the folder only Podium names in a sandbox: gone, so another can
   * take its place. Git writes the index last; a repository that has one was used, and stays. An
   * empty folder holds nothing to keep.
   */
  const clearUnfinished = async (path: string): Promise<boolean> => {
    const names = await readdir(path).catch(() => undefined)
    if (names === undefined) return false
    if (names.length > 0) {
      if (!names.includes('.git') || (await present(join(path, '.git', 'index')))) return false
    }
    // Moved first: what may still write to it, or delete it, no longer meets the next clone.
    const aside = unusedName(path)
    await rename(path, aside)
    await discard(aside)
    return true
  }

  /** The folder as it is, judged before anything is made: (a), (b), or `undefined` to go on. */
  const judgeExisting = async (
    body: RepoCloneCommandBody,
    path: string,
  ): Promise<CommandRunOutcome | undefined> => {
    if (!(await present(path))) return undefined
    const clone = await completeClone(path)
    if (clone !== undefined && sameRepository(body, clone.originUrl)) {
      return succeededWith(path, clone, true)
    }
    return failed('exists', { path })
  }

  /** The clone itself, holding the folder's lock. */
  const cloneAt = async (
    body: RepoCloneCommandBody,
    path: string,
    context: CommandRunContext,
  ): Promise<CommandRunOutcome> => {
    let existing = await judgeExisting(body, path)
    const apart = growsApart(body)
    if (existing?.state === 'failed' && apart) {
      if (await clearUnfinished(path)) existing = undefined
    }
    if (existing !== undefined) return existing
    // In a cloud sandbox git asks Podium for each login (POD-9341): over https, never `gh`'s own.
    const sandbox = body.sandbox ? sandboxGit() : undefined
    const address = await sandbox?.cloneAddress(sandboxOrigin(body.repository))
    if ('github' in body.repository && sandbox === undefined) {
      const status = await signedIn()
      if (status.state !== 'ready') {
        return failed('not-signed-in', {
          error:
            status.state === 'missing'
              ? 'The GitHub CLI (gh) is not installed on this machine.'
              : 'The GitHub CLI (gh) is not signed in on this machine.',
        })
      }
    }
    if (context.signal.aborted) return { state: 'cancelled' }
    const parent = dirname(path)
    await mkdir(parent, { recursive: true, mode: 0o700 })
    let growsAt = apart ? unusedName(path) : path
    // The marker first: a restart from here on finds it, and nothing else names the folder ours.
    await writeMarker(context.commandId, path, growsAt)
    try {
      await mkdir(growsAt, { mode: 0o700 })
    } catch (error) {
      await removeMarker(context.commandId)
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return failed('exists', { path })
      throw error
    }
    const limit = limitSignal(limitMs)
    const stop = AbortSignal.any([context.signal, limit])
    const startedAt = Date.now()
    const options = { cwd: parent, signal: stop }
    let ran: CloneChildResult
    if (sandbox && address) {
      // Keep every remote ref and the commit graph for branch transfer. Git fetches the
      // checkout's blobs in one batch, then uses the sandbox's global helper on demand.
      let filter = true
      let branch = body.checkoutBranch
      const progress = cloneProgress(context)
      try {
        for (;;) {
          ran = await spawnClone(
            gitBin,
            [
              '-c',
              `include.path=${sandbox.configPath}`,
              'clone',
              '--progress',
              ...(filter ? ['--filter=blob:none'] : []),
              ...(branch ? ['--branch', branch] : []),
              '--',
              address,
              growsAt,
            ],
            { ...options, onStderr: progress.onStderr },
          )
          if (ran.code === 0 || stop.aborted || sandbox.refusalFor(address, startedAt)) break
          // A server without filter support ordinarily warns and sends a full pack. Retry
          // only an explicit refusal, or a parent that exists solely on the sending machine.
          if (branch && /Remote branch .* not found in upstream origin/i.test(ran.output)) {
            branch = undefined
          } else if (
            filter &&
            /filter.*(?:not supported|not allowed|denied|disabled)|(?:invalid|unsupported|unknown) filter|unknown option .filter/i.test(
              ran.output,
            )
          ) {
            filter = false
          } else break
          if (apart) {
            // Git emptied the folder it failed in: the next one gets a name of its own too.
            await discard(growsAt)
            growsAt = unusedName(path)
            await writeMarker(context.commandId, path, growsAt)
            await mkdir(growsAt, { mode: 0o700 })
          }
        }
      } finally {
        progress.close()
      }
    } else {
      ran =
        'github' in body.repository
          ? await spawnClone(ghBin, ['repo', 'clone', body.repository.github, growsAt], options)
          : await spawnClone(gitBin, ['clone', '--', body.repository.originUrl, growsAt], options)
    }
    const removeMade = async () => {
      if (apart) await discard(growsAt)
      else await rm(growsAt, { recursive: true, force: true })
      await removeMarker(context.commandId)
    }
    if (context.signal.aborted) {
      await removeMade()
      return { state: 'cancelled' }
    }
    if (limit.aborted) {
      await removeMade()
      return failed('timed-out', { path, ...cutGitOutput(ran.output) })
    }
    if (ran.code !== 0) {
      await removeMade()
      const refusal = address && sandbox?.refusalFor(address, startedAt)
      if (refusal) {
        return failed('no-git-access', {
          path,
          error: refusal.slice(0, ERROR_MAX),
          ...cutGitOutput(ran.output),
        })
      }
      const reason = isDiskFull({ message: ran.output }) ? 'disk-full' : 'clone'
      return failed(reason, { path, ...cutGitOutput(ran.output) })
    }
    if (growsAt !== path) {
      try {
        await rename(growsAt, path)
      } catch (error) {
        await removeMade()
        throw error
      }
    }
    const clone = await completeClone(path)
    await removeMarker(context.commandId)
    if (clone === undefined) {
      // An empty repository has no head; the clone is there all the same.
      const origin = await git(['config', '--get', 'remote.origin.url'], path)
      return {
        state: 'succeeded',
        result: {
          path,
          ...(origin.ok && origin.stdout.trim() ? { originUrl: origin.stdout.trim() } : {}),
          existed: false,
        } satisfies RepoCloneCommandResult,
      }
    }
    return succeededWith(path, clone, false)
  }

  const run = async (
    body: RepoCloneCommandBody,
    context: CommandRunContext,
  ): Promise<CommandRunOutcome> => {
    if (context.signal.aborted) return { state: 'cancelled' }
    const path = cloneDestination(body, home())
    if (!isAbsolute(path)) {
      return failed('clone', { path, error: 'The folder to clone into must be an absolute path.' })
    }
    try {
      return await withWorktreePathLock(path, () => cloneAt(body, path, context), deps.lock)
    } catch (error) {
      if (error instanceof RepoBusyError) return failed('repo-busy', { path })
      return failed(isDiskFull(error) ? 'disk-full' : 'clone', {
        path,
        error: (error instanceof Error ? error.message : String(error)).slice(0, ERROR_MAX),
      })
    }
  }

  /**
   * The clone from the start, in a sandbox that restarted. The daemon before this one may still be
   * ending its own clone, and removes that folder by its name: so not at once, and not only once.
   */
  const again = async (
    body: RepoCloneCommandBody,
    context: CommandRunContext,
  ): Promise<CommandRunOutcome> => {
    for (let attempt = 1; ; attempt++) {
      await sleep(againMs, undefined, { signal: context.signal }).catch(() => undefined)
      const outcome = await run(body, context)
      const cutOff = outcome.state === 'failed' && ['clone', 'exists'].includes(outcome.reason)
      if (!cutOff || attempt === AGAIN) return outcome
    }
  }

  /** A clone found `running` at a daemon start: see the header. */
  const check = async (
    body: RepoCloneCommandBody,
    context: CommandRunContext,
  ): Promise<CommandCheckOutcome> => {
    const path = cloneDestination(body, home())
    const marker = await readMarker(context.commandId)
    if (marker?.growsAt !== undefined && marker.destination === path) await discard(marker.growsAt)
    if (!(await present(path))) {
      await removeMarker(context.commandId)
      return body.sandbox ? await again(body, context) : failed('not-started', { path })
    }
    const clone = await completeClone(path)
    if (clone !== undefined && sameRepository(body, clone.originUrl)) {
      await removeMarker(context.commandId)
      return succeededWith(path, clone, marker === undefined)
    }
    if (marker !== undefined && marker.growsAt === undefined && marker.destination === path) {
      await rm(path, { recursive: true, force: true })
      await removeMarker(context.commandId)
      return body.sandbox ? await again(body, context) : failed('interrupted', { path })
    }
    // In the folder only Podium names, what never finished or is empty still makes way.
    return growsApart(body) ? await again(body, context) : failed('exists', { path })
  }

  return { schema: RepoCloneCommandBody, run, onRestart: { check } }
}

async function realpathOr(path: string): Promise<string> {
  return await realpath(path).catch(() => path)
}

registerCommandKind('repo.clone', repoCloneCommand())
