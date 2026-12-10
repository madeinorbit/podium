/**
 * SAVING A FILE FROM THE EDITOR, ON THE MACHINE (POD-8060): the machine command `file.write`.
 *
 * The body says where (`cwd`, `repoRoot` for a repository root, the absolute `path`) and against
 * what (`baseHash`, the `"<mtimeMs>:<size>"` the editor opened); the text is the command's file
 * `text`, read from the server over the link. The write is `writeFileSandboxed`, the function the
 * old request used, with its containment, `.git` and base checks.
 *
 * - ENDS: `succeeded { baseHash }`; `failed` `conflict { baseHash }` (the file changed since it
 *   was opened); `failed` `refused` (outside the folder, inside `.git`); `failed`
 *   `write-failed { error }`; `failed` `not-written` (the text could not be read).
 * - TIME: 120 s for the read and the write together, from the start here; then `failed`
 *   `timed-out` with nothing written. A write that has begun is let finish.
 * - RESTART (`check`): the file's bytes are the text → `succeeded` with its base; its mtime and
 *   size are still `baseHash` (or it is still absent for a new file) → `failed` `not-written`;
 *   anything else → `unknown` `check-file`. The check reads the text again.
 */
import { lstat, readFile } from 'node:fs/promises'
import {
  FILE_WRITE_TEXT_FILE,
  FileWriteCommandBody,
  type FileWriteCommandResult,
} from '@podium/protocol/daemon'
import { sig, writeFileSandboxed } from '../file-access'
import {
  type CommandCheckOutcome,
  type CommandKindDefinition,
  type CommandRunContext,
  type CommandRunOutcome,
  registerCommandKind,
} from './kinds'

/** The daemon's own limit for one save, after the hand-over. */
export const FILE_WRITE_LIMIT_MS = 120_000

/** What the sandbox answers for a place Podium may not write. */
const REFUSALS = new Set([
  'outside workspace',
  'outside repository',
  'repository root required',
  'refusing to write inside .git',
  'file has other hard links',
  'not a file',
])

const ERROR_MAX = 2000
const failed = (reason: string, result?: FileWriteCommandResult): CommandRunOutcome => ({
  state: 'failed',
  reason,
  ...(result === undefined ? {} : { result }),
})
const detail = (error: unknown): FileWriteCommandResult => ({
  error: (error instanceof Error ? error.message : String(error)).slice(0, ERROR_MAX),
})

export interface FileWriteCommandDeps {
  /** The limit after the hand-over; tests make it short. */
  readonly limitMs?: number
}

export function fileWriteCommand(
  deps: FileWriteCommandDeps = {},
): CommandKindDefinition<FileWriteCommandBody> {
  const limitMs = deps.limitMs ?? FILE_WRITE_LIMIT_MS

  const run = async (
    body: FileWriteCommandBody,
    context: CommandRunContext,
  ): Promise<CommandRunOutcome> => {
    if (context.signal.aborted) return { state: 'cancelled' }
    const limit = AbortSignal.timeout(limitMs)
    let text: Uint8Array
    try {
      text = await context.readFile(FILE_WRITE_TEXT_FILE, { signal: limit })
    } catch (error) {
      if (context.signal.aborted) return { state: 'cancelled' }
      if (limit.aborted) return failed('timed-out')
      return failed('not-written', detail(error))
    }
    if (context.signal.aborted) return { state: 'cancelled' }
    if (limit.aborted) return failed('timed-out')
    if (text.byteLength !== body.size) {
      return failed('not-written', {
        error: `the text has ${text.byteLength} bytes, not ${body.size}`,
      })
    }
    const written = await writeFileSandboxed({
      cwd: body.cwd,
      path: body.path,
      content: text,
      ...(body.baseHash ? { baseHash: body.baseHash } : {}),
      ...(body.repoRoot !== undefined ? { repoRoot: body.repoRoot } : {}),
    })
    if (written.ok) {
      return { state: 'succeeded', result: written.baseHash ? { baseHash: written.baseHash } : {} }
    }
    if (written.conflict) {
      return failed('conflict', written.baseHash ? { baseHash: written.baseHash } : {})
    }
    const error = (written.error ?? 'write failed').slice(0, ERROR_MAX)
    return failed(REFUSALS.has(error) ? 'refused' : 'write-failed', { error })
  }

  /** A save found `running` at a daemon start: did it land? */
  const check = async (
    body: FileWriteCommandBody,
    context: CommandRunContext,
  ): Promise<CommandCheckOutcome> => {
    const unknown = { state: 'unknown', reason: 'check-file' } as const
    let text: Uint8Array
    try {
      text = await context.readFile(FILE_WRITE_TEXT_FILE, { signal: AbortSignal.timeout(limitMs) })
    } catch {
      return unknown
    }
    const found = await lstat(body.path).catch(() => null)
    if (found === null) return body.baseHash ? unknown : failed('not-written')
    if (!found.isFile()) return unknown
    if (found.size === text.byteLength) {
      const bytes = await readFile(body.path).catch(() => null)
      if (bytes !== null && Buffer.compare(bytes, text) === 0) {
        return { state: 'succeeded', result: { baseHash: sig(found) } }
      }
    }
    if (body.baseHash && sig(found) === body.baseHash) return failed('not-written')
    return unknown
  }

  return { schema: FileWriteCommandBody, run, onRestart: { check } }
}

registerCommandKind('file.write', fileWriteCommand())
