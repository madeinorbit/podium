/**
 * A CONVERSATION AS THE HARNESS KEEPS IT, IN A SAVE (POD-9333): its file and the files beside it,
 * packed by their path below the harness's state folder and put back there. A sandbox that takes
 * over has the same home and the same folders, so the harness finds it as before; `session.run`
 * then places it for the session's credential like any conversation.
 *
 * A harness that keeps none in a file of its own (OpenCode, Grok, Cursor, Antigravity) has nothing
 * here: its session goes on from Podium's copy of the chat.
 */
import { execFile } from 'node:child_process'
import { lstat, mkdir, readdir, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import type { SandboxConversation } from '@podium/protocol/daemon'
import { markOf } from './capture'

export interface LocatedConversation {
  /** The harness's state folder in the home that holds it. */
  readonly stateDir: string
  readonly paths: readonly string[]
}

export interface ConversationHomes {
  /** The newest copy of the conversation in any home of its harness, with its side files. */
  locate(conversation: SandboxConversation): Promise<LocatedConversation | undefined>
  /** Where a conversation of this harness is put back. */
  stateDir(agentKind: string): Promise<string | undefined>
}

const tar = (argv: readonly string[], accept: readonly number[], signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    execFile('tar', [...argv], { ...(signal ? { signal } : {}) }, (error, _out, stderr) => {
      const code = (error as { code?: unknown } | null)?.code
      if (!error || (typeof code === 'number' && accept.includes(code))) resolve()
      else reject(new Error(`tar: ${stderr.slice(-1000) || error.message}`))
    })
  })

/** Size and time of every file below `path`: a conversation nobody wrote to has the same mark. */
async function traceOf(path: string): Promise<string[]> {
  const info = await lstat(path)
  if (!info.isDirectory()) return [`${path}:${info.size}:${info.mtimeMs}`]
  const names = (await readdir(path)).sort()
  return (await Promise.all(names.map((name) => traceOf(join(path, name))))).flat()
}

export const conversationMark = async (found: LocatedConversation): Promise<string> =>
  markOf(...(await Promise.all(found.paths.map(traceOf))).flat())

/** Pack it into `file`; its size. A harness may still be writing: the save after the stop is last. */
export async function packConversation(
  found: LocatedConversation,
  file: string,
  signal?: AbortSignal,
): Promise<number> {
  const names = found.paths.map((path) => relative(found.stateDir, path))
  // 1: a file changed while it was read.
  await tar(['-czf', file, '-C', found.stateDir, '--', ...names], [0, 1], signal)
  return (await stat(file)).size
}

export async function unpackConversation(
  file: string,
  stateDir: string,
  signal?: AbortSignal,
): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  await tar(['-xzf', file, '-C', stateDir, '--no-same-owner'], [0], signal)
}
