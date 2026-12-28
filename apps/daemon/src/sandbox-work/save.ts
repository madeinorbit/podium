/**
 * THE SAVE OF A SANDBOX, before it sleeps and before it is deleted (POD-9333; docs/design/
 * cloud-sandboxes.md 3.10): what `capture.ts` finds in every repository and each conversation, as
 * numbered files of the `cloud.prepareSleep` command.
 *
 * IT RUNS TWICE. First with the sessions still there, so a save that fails leaves everything as it
 * was; then after they stopped, for what they wrote meanwhile. The second run sends only what
 * changed. What the server has already is never sent again.
 *
 * A throw is a save that failed. An entry too large to keep is an answer: it says so, and the
 * server keeps the save before.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  BRANCH_BUNDLE_MAX_BYTES,
  jsonByteLength,
  MACHINE_COMMAND_JSON_MAX_BYTES,
  SANDBOX_CONVERSATION_FILE,
  SANDBOX_LEFT_OUT_NAMED,
  SANDBOX_SAVE_MAX,
  SANDBOX_WORK_FILE,
  type SandboxSaveRequest,
  type SandboxSaveResult,
  type SavedConversation,
  type SavedWork,
} from '@podium/protocol/daemon'
import type { CommandRunContext } from '../machine-commands/kinds'
import { type Captured, captureRepository, packWork } from './capture'
import { type ConversationHomes, conversationMark, packConversation } from './conversations'
import { commitOf, gitStep } from './git'

export interface SandboxSaveDeps {
  readonly stageDir: () => string
  readonly conversations: ConversationHomes
  /** The largest file of a save, for tests. */
  readonly maxBytes?: number
}

const keyOf = (work: Pick<SavedWork, 'repoPath' | 'worktreePath' | 'branch' | 'stash'>): string =>
  JSON.stringify([
    work.repoPath,
    work.stash ? 'stash' : (work.branch ?? null),
    work.stash || work.branch ? null : (work.worktreePath ?? null),
  ])

/** Each repository once, whatever folders of it were named; a folder that is gone is none. */
async function repositoriesOf(folders: readonly string[]): Promise<string[]> {
  const found = new Map<string, string>()
  for (const folder of folders) {
    const read = await gitStep(folder, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ])
    const common = read.stdout.trim()
    if (read.ok && common && !found.has(common)) found.set(common, folder)
  }
  return [...found.values()]
}

function toWire(work: Captured): Omit<SavedWork, 'basis'> {
  const { needsPack: _needs, leftOut, ...rest } = work
  return {
    ...rest,
    ...(rest.stash ? { stash: [...rest.stash] } : {}),
    ...(leftOut.length > 0
      ? {
          leftOut: leftOut.slice(0, SANDBOX_LEFT_OUT_NAMED).map((name) => name.slice(-300)),
          leftOutCount: leftOut.length,
        }
      : {}),
  }
}

export function createSandboxSave(deps: SandboxSaveDeps) {
  const maxBytes = deps.maxBytes ?? BRANCH_BUNDLE_MAX_BYTES

  /** One look at everything, sending what neither the server nor `before` has. */
  async function save(
    request: SandboxSaveRequest,
    context: Pick<CommandRunContext, 'writeFile' | 'signal'>,
    before?: SandboxSaveResult,
  ): Promise<SandboxSaveResult> {
    const known = new Set(request.known)
    const stage = join(deps.stageDir(), `save-${randomUUID()}`)
    await mkdir(stage, { recursive: true, mode: 0o700 })
    const { signal } = context
    try {
      const sentWork = new Map((before?.work ?? []).map((work) => [keyOf(work), work]))
      const sentTalk = new Map((before?.conversations ?? []).map((c) => [c.sessionId, c]))
      const names = new Set(
        [...sentWork.values(), ...sentTalk.values()].flatMap(({ file }) => file ?? []),
      )
      const fileName = (kind: string, sent: string | undefined): string => {
        if (sent) return sent
        let n = 1
        while (names.has(`${kind}-${n}`)) n++
        names.add(`${kind}-${n}`)
        return `${kind}-${n}`
      }
      const work: SavedWork[] = []
      for (const repo of await repositoriesOf(request.repos)) {
        const { bases, work: captured } = await captureRepository(repo, { rawMax: 4 * maxBytes })
        for (const entry of captured) {
          signal.throwIfAborted()
          const sent = sentWork.get(keyOf(entry))
          if (sent?.mark === entry.mark) {
            work.push(sent)
            continue
          }
          const wire = toWire(entry)
          if (!entry.needsPack) work.push({ ...wire, basis: [] })
          else if (known.has(entry.mark)) work.push({ ...wire, basis: [], unchanged: true })
          else {
            const path = join(stage, 'pack')
            const packed = await packWork(entry, bases, path, maxBytes, signal)
            if (!packed) {
              work.push({ ...wire, basis: [], problem: 'too-large' })
              continue
            }
            const file = packed.work.needsPack
              ? fileName(SANDBOX_WORK_FILE, sent?.file)
              : undefined
            if (file) await context.writeFile(file, { path }, { signal })
            work.push({
              ...toWire(packed.work),
              // The mark of what was found: the next save finds the same and sends nothing.
              mark: entry.mark,
              basis: packed.basis,
              ...(file ? { file, sizeBytes: packed.sizeBytes } : {}),
            })
          }
        }
      }
      if (work.length > SANDBOX_SAVE_MAX.entries) throw new Error('too many branches to save')
      const conversations: SavedConversation[] = []
      for (const conversation of request.conversations) {
        signal.throwIfAborted()
        const { sessionId } = conversation
        const found = await deps.conversations.locate(conversation)
        if (!found) continue
        const mark = await conversationMark(found)
        const sent = sentTalk.get(sessionId)
        if (sent?.mark === mark) conversations.push(sent)
        else if (known.has(mark)) conversations.push({ sessionId, mark, unchanged: true })
        else {
          const path = join(stage, 'conversation')
          const sizeBytes = await packConversation(found, path, signal)
          if (sizeBytes > maxBytes) {
            conversations.push({ sessionId, mark, problem: 'too-large' })
            continue
          }
          const file = fileName(SANDBOX_CONVERSATION_FILE, sent?.file)
          await context.writeFile(file, { path }, { signal })
          conversations.push({ sessionId, mark, file, sizeBytes })
        }
      }
      return fitted({ work, conversations })
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  }

  return { save }
}

/** A result the wire takes: names of left-out files go before anything else does. */
function fitted(result: SandboxSaveResult): SandboxSaveResult {
  if (jsonByteLength(result) < MACHINE_COMMAND_JSON_MAX_BYTES - 1024) return result
  const shorter = {
    ...result,
    work: result.work.map(({ leftOut: _names, ...work }) => work),
  }
  if (jsonByteLength(shorter) >= MACHINE_COMMAND_JSON_MAX_BYTES - 1024)
    throw new Error('too many branches to save')
  return shorter
}

/** What is unsaved now, for a person about to delete the sandbox: nothing is sent. */
export async function lookAtWork(folders: readonly string[]): Promise<Omit<SavedWork, 'basis'>[]> {
  const out: Omit<SavedWork, 'basis'>[] = []
  for (const repo of await repositoriesOf(folders)) {
    for (const work of (await captureRepository(repo)).work) if (work.needsPack) out.push(toWire(work))
  }
  return out
}

/** Whether the repository has every one of `shas`. */
export async function hasCommits(repo: string, shas: readonly string[]): Promise<boolean> {
  for (const sha of shas) if (!(await commitOf(repo, sha))) return false
  return true
}
