/**
 * A LOOK AT ANOTHER SESSION'S WORK FOLDER, ON THE MACHINES (POD-8073): the machine commands
 * `peek.bases`, `peek.export`, `peek.import` and `peek.clean`. The server orders them; each one
 * makes every check here with this machine's own facts and reports one result. The git work is
 * in `../workspace-package.ts`.
 *
 * - `peek.bases` (the caller's machine, read only): the commits the repository has for the
 *   candidate refs and their ancestors. Own limit {@link PEEK_BASES_LIMIT_MS}.
 * - `peek.export` (the source machine): under the repository's lock, the snapshot commit and the
 *   package (manifest and thin bundle) in the daemon's stage folder; then, out of the lock, the
 *   package is written as the command file `snapshot` and the stage file is removed. Larger than
 *   {@link PEEK_SNAPSHOT_MAX_BYTES}: `failed` `too-large`, nothing written. No commit of `basis`
 *   here: `failed` `no-common-base`, nothing written. Own limit {@link PEEK_TRANSFER_LIMIT_MS}.
 * - `peek.import` (the caller's machine): a peek of this caller at this snapshot already there is
 *   `succeeded` at once (so a second delivery and a run after a restart make one folder);
 *   without the bases here, `failed` `no-common-base` with nothing made; else the file is read
 *   into a temporary file and, under the repository's lock, made into the peek worktree. Own
 *   limit {@link PEEK_TRANSFER_LIMIT_MS}.
 * - `peek.clean` (the caller's machine): under the repository's lock, this caller's peeks and
 *   every peek with no caller go. Own limit {@link PEEK_CLEAN_LIMIT_MS}.
 *
 * Every kind runs again after a daemon restart (`onRestart: repeat`): each step reads the disk
 * again, an export writes a new generation of its file (POD-8179), an import finds its peek.
 * A wait for the repository over 60 s ends a command `failed` `repo-busy` having changed nothing;
 * a git lock file that stays ends it `failed` `git-locked` with its path, and is never deleted.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { asRepoId } from '@podium/model'
import {
  PEEK_BASES_LIMIT_MS,
  PEEK_SNAPSHOT_MAX_BYTES,
  PEEK_TRANSFER_LIMIT_MS,
  PeekBasesCommandBody,
  type PeekBasesCommandResult,
  PeekCleanCommandBody,
  type PeekCleanCommandResult,
  PeekExportCommandBody,
  type PeekExportCommandResult,
  PeekImportCommandBody,
  type PeekImportCommandResult,
} from '@podium/protocol/daemon'
import { RepoBusyError, type RepoLockOptions, withRepoLock } from '../git/repo-lock'
import { type GitRunner, runGit } from '../git/run-git'
import { stageDirFor } from '../handoff-package'
import {
  cleanWorkspacePeeks,
  existingPeek,
  exportWorkspaceSnapshot,
  importWorkspaceSnapshot,
  knownCommits,
  listPeekBases,
  PeekStepError,
} from '../workspace-package'
import {
  type CommandKindDefinition,
  type CommandRunContext,
  type CommandRunOutcome,
  registerCommandKind,
} from './kinds'

/** The daemon's own limit for one `peek.clean`. */
export const PEEK_CLEAN_LIMIT_MS = 5 * 60_000

/** The most removed paths a clean's result lists. */
const REMOVED_MAX = 500
const ERROR_MAX = 2000

export interface PeekCommandDeps {
  /** This machine's home folder: the stage folder is under it. */
  readonly homeDir?: () => string
  /** A signal that aborts after `ms`: `AbortSignal.timeout` by default (a test's clock). */
  readonly limit?: (ms: number) => AbortSignal
  /** The kinds' own limits, for tests. */
  readonly limits?: {
    readonly basesMs?: number
    readonly transferMs?: number
    readonly cleanMs?: number
  }
  /** The largest package, for tests. */
  readonly maxBytes?: number
  /** The repository lock's wait (60 s). */
  readonly lock?: RepoLockOptions & { readonly git?: GitRunner }
  readonly git?: GitRunner
}

const failed = (reason: string, result?: unknown): CommandRunOutcome => ({
  state: 'failed',
  reason,
  ...(result === undefined ? {} : { result }),
})

const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, ERROR_MAX)

class LimitReached extends Error {
  constructor() {
    super('the command reached its own time limit')
    this.name = 'LimitReached'
  }
}

/**
 * Run `work` until it settles or its limit or the command's cancel comes first: the limit ends
 * the command `timed-out`, the cancel `cancelled`. A git step that is under way finishes in the
 * background (it holds the repository lock until then); its effect is one a later run finds.
 */
export async function bounded(
  context: CommandRunContext,
  limit: AbortSignal,
  work: (signal: AbortSignal) => Promise<CommandRunOutcome>,
): Promise<CommandRunOutcome> {
  const signal = AbortSignal.any([context.signal, limit])
  if (context.signal.aborted) return { state: 'cancelled' }
  if (limit.aborted) return failed('timed-out')
  let onAbort: (() => void) | undefined
  const stopped = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new LimitReached())
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const running = work(signal)
  // A step that settles after the limit won is dropped; it must not surface as unhandled.
  running.catch(() => undefined)
  try {
    return await Promise.race([running, stopped])
  } catch (error) {
    if (context.signal.aborted) return { state: 'cancelled' }
    if (limit.aborted || error instanceof LimitReached) return failed('timed-out')
    throw error
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

/** A step's failure as the command's: a named reason, or `failed-reason` with the error's text. */
function failure(error: unknown, otherwise: string): CommandRunOutcome {
  if (error instanceof RepoBusyError) return failed('repo-busy')
  if (error instanceof PeekStepError) {
    return failed(error.reason, {
      error: errorText(error),
      ...(error.lockFile ? { lockFile: error.lockFile } : {}),
    })
  }
  return failed(otherwise, { error: errorText(error) })
}

/** The four kinds, with their dependencies. */
export function peekCommandKinds(deps: PeekCommandDeps = {}): {
  readonly bases: CommandKindDefinition<PeekBasesCommandBody>
  readonly export: CommandKindDefinition<PeekExportCommandBody>
  readonly import: CommandKindDefinition<PeekImportCommandBody>
  readonly clean: CommandKindDefinition<PeekCleanCommandBody>
} {
  const home = deps.homeDir ?? (() => process.env.HOME || homedir())
  const limit = deps.limit ?? ((ms: number) => AbortSignal.timeout(ms))
  const git = deps.git ?? runGit
  const maxBytes = deps.maxBytes ?? PEEK_SNAPSHOT_MAX_BYTES

  const bases: CommandKindDefinition<PeekBasesCommandBody> = {
    schema: PeekBasesCommandBody,
    onRestart: 'repeat',
    run: async (body, context) =>
      await bounded(context, limit(deps.limits?.basesMs ?? PEEK_BASES_LIMIT_MS), async () => {
        const have = await listPeekBases(body.repoPath, body.candidates, git)
        return { state: 'succeeded', result: { have } satisfies PeekBasesCommandResult }
      }),
  }

  const exportKind: CommandKindDefinition<PeekExportCommandBody> = {
    schema: PeekExportCommandBody,
    onRestart: 'repeat',
    run: async (body, context) => {
      const stageDir = stageDirFor(home())
      // One stage file per run: a repeated run replaces its own, the stage sweep reclaims a
      // file a crash left.
      const packagePath = join(stageDir, `peek-${randomUUID()}.tgz`)
      try {
        return await bounded(
          context,
          limit(deps.limits?.transferMs ?? PEEK_TRANSFER_LIMIT_MS),
          async (signal) => {
            await mkdir(stageDir, { recursive: true, mode: 0o700 })
            let made: Awaited<ReturnType<typeof exportWorkspaceSnapshot>>
            try {
              made = await withRepoLock(
                body.cwd,
                async () =>
                  await exportWorkspaceSnapshot({
                    exportId: context.commandId,
                    cwd: body.cwd,
                    basis: body.basis,
                    repoId: asRepoId(body.repoId),
                    packagePath,
                    git,
                  }),
                deps.lock,
              )
            } catch (error) {
              return failure(error, 'export-failed')
            }
            if (made.sizeBytes > maxBytes) {
              return failed('too-large', { sizeBytes: made.sizeBytes })
            }
            try {
              await context.writeFile('snapshot', { path: packagePath }, { signal })
            } catch (error) {
              if (signal.aborted) throw error
              return failed('export-failed', { error: errorText(error) })
            }
            const { manifest } = made
            return {
              state: 'succeeded',
              result: {
                bases: manifest.bundleBase,
                snapshot: manifest.snapshotSha ?? manifest.headSha,
                worktreeName: manifest.worktreeName,
                branch: manifest.branch,
                headSha: manifest.headSha,
                dirty: manifest.snapshotSha !== null,
                sizeBytes: made.sizeBytes,
              } satisfies PeekExportCommandResult,
            }
          },
        )
      } finally {
        await rm(packagePath, { force: true })
      }
    },
  }

  const importKind: CommandKindDefinition<PeekImportCommandBody> = {
    schema: PeekImportCommandBody,
    onRestart: 'repeat',
    run: async (body, context) =>
      await bounded(
        context,
        limit(deps.limits?.transferMs ?? PEEK_TRANSFER_LIMIT_MS),
        async (signal) => {
          const peek = { ...body, git }
          try {
            const found = await existingPeek(peek)
            if (found !== undefined) {
              return {
                state: 'succeeded',
                result: { path: found, existed: true } satisfies PeekImportCommandResult,
              }
            }
            const known = await knownCommits(body.repoPath, body.bases)
            if (known.length !== new Set(body.bases).size) {
              return failed('no-common-base', {
                error: 'this repository does not have the commits the snapshot was cut against',
              })
            }
          } catch (error) {
            return failure(error, 'import-failed')
          }
          const scratch = await mkdtemp(join(tmpdir(), 'podium-peek-file-'))
          try {
            const archivePath = join(scratch, 'snapshot.tgz')
            try {
              await context.readFileTo('snapshot', archivePath, { signal })
            } catch (error) {
              if (signal.aborted) throw error
              return failed('import-failed', { error: errorText(error) })
            }
            const made = await withRepoLock(
              body.repoPath,
              async () => await importWorkspaceSnapshot({ ...peek, archivePath }),
              deps.lock,
            )
            return {
              state: 'succeeded',
              result: { path: made.path, existed: made.existed } satisfies PeekImportCommandResult,
            }
          } catch (error) {
            if (signal.aborted) throw error
            return failure(error, 'import-failed')
          } finally {
            await rm(scratch, { recursive: true, force: true })
          }
        },
      ),
  }

  const clean: CommandKindDefinition<PeekCleanCommandBody> = {
    schema: PeekCleanCommandBody,
    onRestart: 'repeat',
    run: async (body, context) =>
      await bounded(context, limit(deps.limits?.cleanMs ?? PEEK_CLEAN_LIMIT_MS), async () => {
        let outcome: Awaited<ReturnType<typeof cleanWorkspacePeeks>>
        try {
          outcome = await withRepoLock(
            body.repoPath,
            async () => await cleanWorkspacePeeks(body.repoPath, body.callerSessionId, git),
            deps.lock,
          )
        } catch (error) {
          return failure(error, 'clean-failed')
        }
        const result: PeekCleanCommandResult = {
          removed: outcome.removed.slice(0, REMOVED_MAX),
          ...(outcome.removed.length > REMOVED_MAX ? { truncated: true as const } : {}),
        }
        if (outcome.locked) {
          return failed('git-locked', {
            ...result,
            path: outcome.locked.path,
            ...(outcome.locked.lockFile ? { lockFile: outcome.locked.lockFile } : {}),
          })
        }
        return { state: 'succeeded', result }
      }),
  }

  return { bases, export: exportKind, import: importKind, clean }
}

const kinds = peekCommandKinds()
registerCommandKind('peek.bases', kinds.bases)
registerCommandKind('peek.export', kinds.export)
registerCommandKind('peek.import', kinds.import)
registerCommandKind('peek.clean', kinds.clean)
