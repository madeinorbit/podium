/**
 * BRINGING AN ISSUE'S BRANCH TO THIS MACHINE, OR FROM IT (POD-8071): the machine commands
 * `branch.tips`, `branch.export` and `branch.import`. The server orders them, each created by the
 * end of the one before; each one makes every check here with this machine's own facts and
 * reports one result.
 *
 * - `branch.tips` (the target, reads only): round 1, the commits the repository has for the
 *   candidate refs and up to {@link BRANCH_TIPS_ANCESTORS} ancestors of each; round 2, which of the
 *   commits the source asked about it has. Own limit {@link BRANCH_TIPS_LIMIT_MS}.
 * - `branch.export` (the source, reads only): `commit` resolved to its id; the part of `basis` this
 *   repository has. Round 1 with none of it: `failed` `no-common-base` with this machine's own
 *   tips, nothing written. Every wanted commit in the basis: `succeeded` `empty`, no file.
 *   Otherwise a git pack of the commits the basis lacks (`git pack-objects --revs --thin`; the
 *   whole history in round 2 with no basis only if already local) is written as the command
 *   file `bundle`. A pack, not a
 *   `git bundle`: a bundle needs a ref name, and `commit` may be only a commit id; making a ref
 *   would write to the source's repository. Larger than {@link BRANCH_BUNDLE_MAX_BYTES}:
 *   `too-large`, nothing written. Own limit {@link BRANCH_TRANSFER_LIMIT_MS}.
 * - An agent's own branch (POD-9345, `body.agentBranch`): the export also counts its commits and the
 *   files not committed, and answers `empty` for a tip the server has. Its import puts the tip on a
 *   branch, too ({@link placeBranch}).
 * - `branch.import` (the target): `tip` already here is `succeeded` at once (a second delivery
 *   and a run after a restart change nothing). Otherwise the file is read into a temporary file
 *   and, under the repository's lock, its objects are added (`git index-pack --fix-thin`): NO ref
 *   is created or moved. Then `tip` must exist. Own limit {@link BRANCH_TRANSFER_LIMIT_MS}.
 *
 * Every kind runs again after a daemon restart (`onRestart: repeat`): tips and export only read,
 * an export writes a new generation of its file (POD-8179), an import finds the objects there.
 * A wait for the repository over 60 s ends an import `failed` `repo-busy` having changed nothing;
 * a git lock file that stays ends it `failed` `git-locked` with its path, and is never deleted.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseGitWorktreeList } from '@podium/model'
import {
  BRANCH_BUNDLE_FILE,
  BRANCH_BUNDLE_MAX_BYTES,
  BRANCH_TIPS_ANCESTORS,
  BRANCH_TIPS_LIMIT_MS,
  BRANCH_TIPS_MAX,
  BRANCH_TRANSFER_LIMIT_MS,
  BranchExportCommandBody,
  type BranchExportCommandResult,
  type BranchExportFailure,
  BranchImportCommandBody,
  type BranchImportCommandResult,
  BranchTipsCommandBody,
  type BranchTipsCommandResult,
} from '@podium/protocol/daemon'
import { gitLockFile, isGitLockFailure, retryOnGitLock } from '../git/git-lock-retry'
import { cutGitOutput } from '../git/output'
import { RepoBusyError, type RepoLockOptions, withRepoLock } from '../git/repo-lock'
import { type GitRunner, runGit } from '../git/run-git'
import { stageDirFor } from '../handoff-package'
import { knownCommits, LOCAL_OBJECTS_ONLY } from '../workspace-package'
import type { CommandKindDefinition, CommandRunOutcome } from './kinds'
import { registerCommandKind } from './kinds'
import { bounded } from './peek'

const ERROR_MAX = 2000

export interface BranchTransferDeps {
  /** This machine's home folder: the stage folder is under it. */
  readonly homeDir?: () => string
  /** A signal that aborts after `ms`: `AbortSignal.timeout` by default (a test's clock). */
  readonly limit?: (ms: number) => AbortSignal
  /** The kinds' own limits, for tests. */
  readonly limits?: { readonly tipsMs?: number; readonly transferMs?: number }
  /** The largest pack, for tests. */
  readonly maxBytes?: number
  /** The repository lock's wait (60 s). */
  readonly lock?: RepoLockOptions & { readonly git?: GitRunner }
  /** The base pause for Git retries, for tests. */
  readonly retryDelayMs?: number
  readonly git?: GitRunner
}

const failed = (reason: string, result?: unknown): CommandRunOutcome => ({
  state: 'failed',
  reason,
  ...(result === undefined ? {} : { result }),
})

const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, ERROR_MAX)

/** Whether `repoPath` is a git repository on this machine. */
async function isRepository(repoPath: string, git: GitRunner): Promise<boolean> {
  const res = await git(['rev-parse', '--git-dir'], repoPath).catch(() => undefined)
  return res?.ok === true
}

/** The commit id `rev` names here, or `undefined`. */
async function resolveCommit(
  repoPath: string,
  rev: string,
  git: GitRunner,
): Promise<string | undefined> {
  // A name that reads as an option is no ref: git is never handed one.
  if (rev.startsWith('-') || /\s/.test(rev)) return undefined
  const res = await git(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], repoPath)
  const sha = res.stdout.trim()
  return res.ok && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha) ? sha : undefined
}

/**
 * The commits the repository has for `candidates` (ref names; one it lacks is skipped), each with
 * up to {@link BRANCH_TIPS_ANCESTORS} ancestors, at most {@link BRANCH_TIPS_MAX} ids: the
 * candidates' own commits first. Reads only.
 */
export async function listBranchTips(
  repoPath: string,
  candidates: readonly string[],
  git: GitRunner = runGit,
): Promise<string[]> {
  const tips: string[] = []
  for (const ref of candidates) {
    const sha = await resolveCommit(repoPath, ref, git)
    if (sha && !tips.includes(sha)) tips.push(sha)
  }
  const have = [...tips]
  for (const tip of tips) {
    if (have.length >= BRANCH_TIPS_MAX) break
    const res = await git(['rev-list', `--max-count=${BRANCH_TIPS_ANCESTORS + 1}`, tip], repoPath)
    if (!res.ok) continue
    for (const sha of res.stdout.split('\n').map((line) => line.trim())) {
      if (have.length >= BRANCH_TIPS_MAX) break
      if (sha && !have.includes(sha)) have.push(sha)
    }
  }
  return have
}

/** What an agent's own branch holds: its commits after the base, and its files not committed. */
async function agentWork(
  body: BranchExportCommandBody,
  tip: string,
  git: GitRunner,
): Promise<Pick<BranchExportCommandResult, 'commits' | 'uncommitted'>> {
  const { base, worktreePath } = body.agentBranch ?? {}
  const counted = await git(
    ['rev-list', '--count', tip, ...(base ? ['--not', base] : [])],
    body.repoPath,
  )
  const status = worktreePath
    ? await git(['status', '--porcelain'], worktreePath).catch(() => undefined)
    : undefined
  return {
    ...(counted.ok ? { commits: Number(counted.stdout.trim()) } : {}),
    ...(status?.ok ? { uncommitted: status.stdout.split('\n').filter(Boolean).length } : {}),
  }
}

/** How many names `placeBranch` tries. */
const BRANCH_NAMES_MAX = 50

/**
 * Put `tip` on the branch `name`, under the repository's lock: made when it is missing, moved when
 * it holds `expected` (what was put there last) or a commit `tip` follows from. A branch somebody
 * else changed, or one checked out in a worktree, is left alone: the tip gets `<name>-2`, `-3`, ….
 * Answers the branch's name, or `undefined` when git made none.
 */
export async function placeBranch(
  repoPath: string,
  want: { readonly name: string; readonly tip: string; readonly expected?: string | undefined },
  git: GitRunner = runGit,
): Promise<string | undefined> {
  const { tip, expected } = want
  if (!(await git(['check-ref-format', '--branch', want.name], repoPath)).ok) return undefined
  const listed = await git(['worktree', 'list', '--porcelain', '-z'], repoPath)
  if (!listed.ok) return undefined
  const checkedOut = new Set(parseGitWorktreeList(listed.stdout).map(({ branch }) => branch))
  for (let n = 1; n <= BRANCH_NAMES_MAX; n++) {
    const name = n === 1 ? want.name : `${want.name}-${n}`
    const ref = `refs/heads/${name}`
    const now = await resolveCommit(repoPath, ref, git)
    if (now === tip) return name
    if (now !== undefined) {
      if (checkedOut.has(name)) continue
      const follows =
        now === expected || (await git(['merge-base', '--is-ancestor', now, tip], repoPath)).ok
      if (!follows) continue
    }
    // The old value is part of the write: an agent's own git that raced it wins.
    const written = await git(
      ['update-ref', '-m', 'podium: brought back', ref, tip, now ?? '0'.repeat(tip.length)],
      repoPath,
    )
    if (written.ok) return name
  }
  return undefined
}

/** Run git with `stdin` from a file (or text) and `stdout` to a file (or kept); its result. */
export function gitPiped(
  repoPath: string,
  argv: readonly string[],
  io: { readonly stdin: string | { readonly path: string }; readonly stdoutPath?: string },
  signal?: AbortSignal,
): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = spawn('git', [...argv], {
      cwd: repoPath,
      stdio: ['pipe', 'pipe', 'pipe'],
      // The fallback with no shared base must never hydrate a partial clone's entire history.
      // Thin packs and their imports can still fetch individual delta bases through the helper.
      env: {
        ...process.env,
        ...(argv[0] === 'pack-objects' && !argv.includes('--thin') ? LOCAL_OBJECTS_ONLY : {}),
        LC_ALL: 'C',
        LANG: 'C',
      },
      ...(signal ? { signal } : {}),
    })
    let output = ''
    let settled = false
    const done = (ok: boolean, extra = ''): void => {
      if (settled) return
      settled = true
      resolve({ ok, output: `${output}${extra}`.slice(-64 * 1024) })
    }
    child.stderr.on('data', (chunk: Buffer) => {
      output = `${output}${chunk.toString('utf8')}`.slice(-64 * 1024)
    })
    // The file is whole only once its stream has finished, after the child closed.
    let flushed: Promise<void> = Promise.resolve()
    if (io.stdoutPath) {
      const file = createWriteStream(io.stdoutPath, { mode: 0o600 })
      flushed = new Promise((ready) => {
        file.on('finish', () => ready())
        file.on('error', () => ready())
      })
      child.stdout.pipe(file)
    } else {
      child.stdout.on('data', (chunk: Buffer) => {
        output = `${output}${chunk.toString('utf8')}`.slice(-64 * 1024)
      })
    }
    child.on('error', (error) => done(false, errorText(error)))
    child.on('close', (code) => {
      void flushed.then(() => done(code === 0))
    })
    child.stdin.on('error', () => undefined)
    if (typeof io.stdin === 'string') child.stdin.end(io.stdin)
    else createReadStream(io.stdin.path).pipe(child.stdin)
  })
}

/**
 * A partial clone may need to fetch a missing delta base during --fix-thin. Replay the
 * same file only when Git names that failed fetch (LC_ALL=C), never for a bad pack.
 * Both the pauses and every child share the original import's deadline and cancellation.
 */
async function indexThinPack(
  repoPath: string,
  path: string,
  signal: AbortSignal,
  retryDelayMs = 1000,
) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    const result = await gitPiped(
      repoPath,
      ['index-pack', '--stdin', '--fix-thin'],
      { stdin: { path } },
      signal,
    )
    if (
      result.ok ||
      attempt >= 3 ||
      !/^fatal: could not fetch [0-9a-f]{40}(?:[0-9a-f]{24})? from promisor remote$/m.test(
        result.output,
      )
    ) {
      return result
    }
    await delay(retryDelayMs * 2 ** attempt, undefined, { signal })
  }
}

/** The three kinds, with their dependencies. */
export function branchTransferKinds(deps: BranchTransferDeps = {}): {
  readonly tips: CommandKindDefinition<BranchTipsCommandBody>
  readonly export: CommandKindDefinition<BranchExportCommandBody>
  readonly import: CommandKindDefinition<BranchImportCommandBody>
} {
  const home = deps.homeDir ?? (() => process.env.HOME || homedir())
  const limit = deps.limit ?? ((ms: number) => AbortSignal.timeout(ms))
  const git = deps.git ?? runGit
  const maxBytes = deps.maxBytes ?? BRANCH_BUNDLE_MAX_BYTES
  const transferMs = deps.limits?.transferMs ?? BRANCH_TRANSFER_LIMIT_MS

  const tips: CommandKindDefinition<BranchTipsCommandBody> = {
    schema: BranchTipsCommandBody,
    onRestart: 'repeat',
    run: async (body, context) =>
      await bounded(context, limit(deps.limits?.tipsMs ?? BRANCH_TIPS_LIMIT_MS), async () => {
        try {
          if (!(await isRepository(body.repoPath, git))) return failed('missing-repository')
          const have =
            body.round === 1
              ? await listBranchTips(body.repoPath, body.candidates, git)
              : await knownCommits(body.repoPath, body.ask)
          return { state: 'succeeded', result: { have } satisfies BranchTipsCommandResult }
        } catch (error) {
          return failed('tips-failed', { error: errorText(error) })
        }
      }),
  }

  const exportKind: CommandKindDefinition<BranchExportCommandBody> = {
    schema: BranchExportCommandBody,
    onRestart: 'repeat',
    run: async (body, context) => {
      const stageDir = stageDirFor(home())
      // One stage file per run: a repeated run makes its own; the stage sweep reclaims a file a
      // crash left.
      const packPath = join(stageDir, `branch-${randomUUID()}.pack`)
      try {
        return await bounded(context, limit(transferMs), async (signal) => {
          if (!(await isRepository(body.repoPath, git))) return failed('missing-repository')
          const tip = await resolveCommit(body.repoPath, body.commit, git)
          if (tip === undefined) {
            return failed('missing-commit', {
              error: `${body.commit} is not a commit here`,
            } satisfies BranchExportFailure)
          }
          // `^<sha>` of a commit this repository lacks would abort the pack: only the known part.
          const basis = await knownCommits(body.repoPath, body.basis)
          if (basis.length === 0 && body.round === 1) {
            const own = await listBranchTips(body.repoPath, [tip, ...body.candidates], git)
            return failed('no-common-base', { tips: own } satisfies BranchExportFailure)
          }
          // An agent's own branch (POD-9345): what it is worth, whether or not it is sent.
          const own = body.agentBranch ? await agentWork(body, tip, git) : {}
          if (tip === body.agentBranch?.knownTip) {
            return {
              state: 'succeeded',
              result: { tip, empty: true, ...own } satisfies BranchExportCommandResult,
            }
          }
          const counted = await git(
            ['rev-list', '--count', tip, ...(basis.length > 0 ? ['--not', ...basis] : [])],
            body.repoPath,
          )
          if (!counted.ok) {
            return failed('export-failed', { error: counted.stderr.slice(-ERROR_MAX) })
          }
          if (Number(counted.stdout.trim()) === 0) {
            return {
              state: 'succeeded',
              result: { tip, empty: true, ...own } satisfies BranchExportCommandResult,
            }
          }
          await mkdir(stageDir, { recursive: true, mode: 0o700 })
          const packed = await gitPiped(
            body.repoPath,
            ['pack-objects', '--revs', ...(basis.length > 0 ? ['--thin'] : []), '--stdout', '-q'],
            {
              stdin: `${tip}\n${basis.map((sha) => `^${sha}\n`).join('')}`,
              stdoutPath: packPath,
            },
            signal,
          )
          if (!packed.ok) {
            if (signal.aborted) throw new Error('stopped')
            return failed('export-failed', { error: packed.output.slice(-ERROR_MAX) })
          }
          const sizeBytes = (await stat(packPath)).size
          if (sizeBytes > maxBytes) {
            return failed('too-large', { sizeBytes } satisfies BranchExportFailure)
          }
          try {
            await context.writeFile(BRANCH_BUNDLE_FILE, { path: packPath }, { signal })
          } catch (error) {
            if (signal.aborted) throw error
            return failed('export-failed', { error: errorText(error) })
          }
          return {
            state: 'succeeded',
            result: { tip, empty: false, sizeBytes, ...own } satisfies BranchExportCommandResult,
          }
        })
      } finally {
        await rm(packPath, { force: true })
      }
    },
  }

  /** The end of an import whose objects are here: the branch it asked for, if any. */
  const placed = async (
    body: BranchImportCommandBody,
    result: BranchImportCommandResult,
  ): Promise<CommandRunOutcome> => {
    if (!body.branch) return { state: 'succeeded', result }
    const { name, expected } = body.branch
    const branch = await withRepoLock(
      body.repoPath,
      async () => await placeBranch(body.repoPath, { name, tip: body.tip, expected }, git),
      deps.lock,
    )
    return branch === undefined
      ? failed('import-failed', { error: `no branch could be made for ${name}` })
      : {
          state: 'succeeded',
          result: { ...result, branch } satisfies BranchImportCommandResult,
        }
  }

  const importKind: CommandKindDefinition<BranchImportCommandBody> = {
    schema: BranchImportCommandBody,
    onRestart: 'repeat',
    run: async (body, context) =>
      await bounded(context, limit(transferMs), async (signal) => {
        try {
          if (!(await isRepository(body.repoPath, git))) return failed('missing-repository')
          if ((await knownCommits(body.repoPath, [body.tip])).length === 1) {
            return await placed(body, { tip: body.tip, existed: true })
          }
          const basis = body.basis ?? []
          if ((await knownCommits(body.repoPath, basis)).length !== new Set(basis).size) {
            return failed('missing-base')
          }
        } catch (error) {
          if (error instanceof RepoBusyError) return failed('repo-busy')
          return failed('import-failed', { error: errorText(error) })
        }
        const scratch = await mkdtemp(join(tmpdir(), 'podium-branch-file-'))
        try {
          const packPath = join(scratch, 'branch.pack')
          try {
            await context.readFileTo(BRANCH_BUNDLE_FILE, packPath, { signal })
          } catch (error) {
            if (signal.aborted) throw error
            return failed('import-failed', { error: errorText(error) })
          }
          // Objects only: `index-pack` writes a pack into the object store and touches no ref.
          const added = await withRepoLock(
            body.repoPath,
            async () =>
              await retryOnGitLock(
                () => indexThinPack(body.repoPath, packPath, signal, deps.retryDelayMs),
                {
                  ...(deps.retryDelayMs === undefined ? {} : { delayMs: deps.retryDelayMs }),
                  sleep: (ms) => delay(ms, undefined, { signal }),
                },
              ),
            deps.lock,
          )
          if (!added.ok) {
            if (signal.aborted) throw new Error('stopped')
            const kept = cutGitOutput(added.output, ERROR_MAX)
            const detail = { error: kept.output, ...(kept.truncated ? { truncated: true } : {}) }
            if (isGitLockFailure(added.output)) {
              const lockFile = gitLockFile(added.output)
              return failed('git-locked', { ...detail, ...(lockFile ? { lockFile } : {}) })
            }
            return failed('import-failed', detail)
          }
          if ((await knownCommits(body.repoPath, [body.tip])).length !== 1) {
            return failed('missing-commit', {
              error: `the pack did not hold ${body.tip}`,
            })
          }
          return await placed(body, { tip: body.tip })
        } catch (error) {
          if (signal.aborted) throw error
          if (error instanceof RepoBusyError) return failed('repo-busy')
          return failed('import-failed', { error: errorText(error) })
        } finally {
          await rm(scratch, { recursive: true, force: true })
        }
      }),
  }

  return { tips, export: exportKind, import: importKind }
}

const kinds = branchTransferKinds()
registerCommandKind('branch.tips', kinds.tips)
registerCommandKind('branch.export', kinds.export)
registerCommandKind('branch.import', kinds.import)
