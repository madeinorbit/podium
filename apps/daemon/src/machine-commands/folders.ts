/**
 * FOLDER PICKER WRITES, ONCE ON THEIR MACHINE (POD-8061).
 *
 * After hand-over each handler does one filesystem operation (plus git init and the seed commit
 * for repo.create), so it has no separate command time limit. Git steps retain their 60 s limit,
 * and the repository lock waits at most 60 s. No operation is repeated after a restart: checks
 * inspect a marker in the daemon's OWN state directory, never in the person's folder. LOOK,
 * persist what existed, ACT, save the result; only then remove the marker.
 */
import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import {
  type FolderCommandResult,
  FolderCreateCommandBody,
  FolderRenameCommandBody,
} from '@podium/protocol/daemon'
import { type DirOp, normalizeSegment, runDirOp } from '../dir-ops'
import { runGit } from '../git/run-git'
import type {
  CommandCheckOutcome,
  CommandKindDefinition,
  CommandKinds,
  CommandRunContext,
  CommandRunOutcome,
} from './kinds'

type Body = FolderCreateCommandBody & { currentName?: string }
type Marker = { existedBefore: boolean; path: string; source?: string }
const ERROR_MAX = 2000
const failed = (reason: string, error?: string, path?: string): CommandRunOutcome => ({
  state: 'failed',
  reason,
  result: {
    ...(error ? { error: error.slice(0, ERROR_MAX) } : {}),
    ...(path ? { path } : {}),
  } satisfies FolderCommandResult,
})
const succeeded = (path: string): CommandRunOutcome => ({ state: 'succeeded', result: { path } })
// Recovery never deletes a git lock, even a ref lock nested under .git/refs.
async function hasGitLock(path: string): Promise<boolean> {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.name.endsWith('.lock')) return true
    if (entry.isDirectory() && (await hasGitLock(join(path, entry.name)))) return true
  }
  return false
}
const exists = async (path: string) => {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export interface FolderCommandDeps {
  readonly stateDir: string
  readonly homePath?: string
  readonly machine?: string
  readonly env?: NodeJS.ProcessEnv
}
/** An opaque command id cannot become a path: hash it for the daemon-owned marker name. */
export const folderMarkerPath = (stateDir: string, id: string) =>
  join(stateDir, 'command-markers', `${createHash('sha256').update(id).digest('hex')}.json`)

export function folderCommand(op: DirOp, deps: FolderCommandDeps): CommandKindDefinition<Body> {
  const markerPath = (ctx: CommandRunContext) => folderMarkerPath(deps.stateDir, ctx.commandId)
  const readMarker = async (ctx: CommandRunContext): Promise<Marker | undefined> => {
    try {
      const value = JSON.parse(await readFile(markerPath(ctx), 'utf8'))
      return typeof value.existedBefore === 'boolean' &&
        typeof value.path === 'string' &&
        (value.source === undefined || typeof value.source === 'string')
        ? value
        : undefined
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError)
        return undefined
      throw error
    }
  }
  const check = async (_body: Body, ctx: CommandRunContext): Promise<CommandCheckOutcome> => {
    const marker = await readMarker(ctx)
    if (!marker) return failed('not-done')
    // Never claim or remove something which was already there before this command.
    if (marker.existedBefore)
      return failed('already-exists', 'The folder already exists', marker.path)
    const target = await exists(marker.path)
    if (op === 'renameFolder') {
      if (!marker.source) return { state: 'unknown', reason: 'lost-track' }
      const old = await exists(marker.source)
      if (target?.isDirectory() && !old) return succeeded(marker.path)
      if (old?.isDirectory() && !target) return failed('not-done')
      return { state: 'unknown', reason: 'lost-track' }
    }
    if (op === 'createFolder')
      return target?.isDirectory() ? succeeded(marker.path) : failed('not-done')
    if (!target) return failed('not-done')
    if (!target.isDirectory() || target.isSymbolicLink())
      return { state: 'unknown', reason: 'lost-track' }
    // An enclosing repository's HEAD is never evidence that this folder was initialized.
    const gitDir = await exists(join(marker.path, '.git'))
    if (gitDir?.isDirectory()) {
      if (await hasGitLock(join(marker.path, '.git')))
        return { state: 'unknown', reason: 'git-locked' }
      const root = await runGit(['rev-list', '--max-parents=0', 'HEAD'], marker.path)
      if (root.ok && root.stdout.trim()) {
        const commit = root.stdout.trim().split('\n')[0]!
        const title = await runGit(['show', '-s', '--format=%s', commit], marker.path)
        const readme = await runGit(['show', `${commit}:README.md`], marker.path)
        if (
          title.ok &&
          title.stdout.trim() === 'Initial commit' &&
          readme.ok &&
          readme.stdout.trim() === `# ${normalizeSegment(_body.name)}`
        )
          return succeeded(marker.path)
      }
    }
    await rm(marker.path, { recursive: true })
    return failed('not-done')
  }
  return {
    schema: op === 'renameFolder' ? FolderRenameCommandBody : FolderCreateCommandBody,
    onRestart: { check },
    run: async (body, ctx) => {
      if (ctx.signal.aborted) return { state: 'cancelled' }
      // The runner deduplicates delivery. A marker also prevents an accidental second ACT.
      if (await readMarker(ctx)) {
        const found = await check(body, ctx)
        return found.state === 'unknown' ? failed('lost-track') : found
      }
      let marker: Marker | undefined
      try {
        const result = await runDirOp(op, body, {
          homePath: deps.homePath ?? homedir(),
          machine: deps.machine ?? hostname(),
          ...(deps.env ? { env: deps.env } : {}),
          before: async (path, existedBefore, source) => {
            marker = { path, existedBefore, ...(source ? { source } : {}) }
            await mkdir(join(deps.stateDir, 'command-markers'), { recursive: true, mode: 0o700 })
            const temporary = `${markerPath(ctx)}.tmp`
            await writeFile(temporary, JSON.stringify(marker), { mode: 0o600, flush: true })
            await rename(temporary, markerPath(ctx))
          },
        })
        if (result.error || !result.path)
          return failed(
            marker?.existedBefore ? 'already-exists' : (result.reason ?? 'dir-op'),
            marker?.existedBefore ? 'The folder already exists' : result.error,
            result.path,
          )
        return succeeded(result.path)
      } catch (error) {
        return failed('dir-op', error instanceof Error ? error.message : String(error))
      }
    },
    resultSaved: async (_body, ctx) => {
      await rm(markerPath(ctx), { force: true })
    },
  }
}

/** Registered on this daemon's kinds, with its own state directory (the database's directory). */
export function registerFolderCommands(kinds: CommandKinds, deps: FolderCommandDeps): void {
  kinds.register('folder.create', folderCommand('createFolder', deps))
  kinds.register('folder.rename', folderCommand('renameFolder', deps))
  kinds.register('repo.create', folderCommand('createRepo', deps))
}
