/**
 * WHAT PODIUM HOLDS OF A SANDBOX'S WORK (POD-9333; docs/design/cloud-sandboxes.md 3.10).
 *
 * Every clean stop (`prepare-sleep.ts`) saves first: the daemon finds what no origin has and sends
 * it as files of the stop's command. At the command's end, in its transaction, this module keeps
 * them: one row per branch, worktree, stash and conversation (`sandbox_saves`), its bytes held
 * under {@link saveFileId} with the command files of `holdCommandFile` (POD-9345).
 *
 * ONE CURRENT SAVE each: the bytes before go in the transaction that has the newer ones whole. An
 * entry too large to keep leaves the save before and says so. A branch that is gone from the
 * sandbox, or pushed since, needs none any more. A row that is not `present` waits to be put into
 * the sandbox (`return.ts`), and no save of that sandbox touches it.
 */
import { createHash } from 'node:crypto'
import type { MachineId, SessionId } from '@podium/model'
import {
  MACHINE_COMMAND_FILE_MAX_BYTES,
  PrepareSleepResult,
  SANDBOX_CONVERSATION_FILE,
  SANDBOX_SAVE_MAX,
  SANDBOX_WORK_FILE,
  type SandboxSaveRequest,
  type SavedConversation,
  type SavedWork,
} from '@podium/protocol/daemon'
import type { SessionRow, SessionStore } from '../../store'
import type { SandboxSaveRow } from '../../store/sandbox-saves'
import { presentOfAll, readingsOf } from '../live-readings/session-now'
import { deleteCommandFiles, holdCommandFile, type MachineCommandView } from '../machine-commands'

/** What a save's bytes are held under. */
export const saveFileId = (id: string): string => `sandbox-save:${id}`

/** The part of a save only its restore and its sentence read. */
export interface SaveFacts
  extends Partial<
    Pick<SavedWork, 'origin' | 'tip' | 'wip' | 'stash' | 'basis' | 'commits' | 'files' | 'leftOut'>
  > {
  readonly leftOutCount?: number | undefined
  /** The name of the held file. */
  readonly file?: string | undefined
  /** Of a conversation: the harness and its own id of it. */
  readonly agentKind?: string | undefined
  readonly resumeValue?: string | undefined
}

export const factsOf = (row: Pick<SandboxSaveRow, 'factsJson'>): SaveFacts =>
  JSON.parse(row.factsJson) as SaveFacts

const idOf = (machineId: MachineId, ...key: readonly (string | undefined)[]): string =>
  createHash('sha256')
    .update(JSON.stringify([machineId, ...key]))
    .digest('hex')
    .slice(0, 40)

const workId = (machineId: MachineId, work: SavedWork): string =>
  idOf(
    machineId,
    work.repoPath,
    work.stash ? 'stash' : work.branch ? `branch:${work.branch}` : `at:${work.worktreePath}`,
  )

/** What the daemon looks at, from the rows of the moment it is asked. */
export async function saveRequestOf(
  store: SessionStore,
  machineId: MachineId,
): Promise<SandboxSaveRequest> {
  const rows = (await store.sessions.sessionsOnMachine(machineId)).filter(
    (row) => !row.deletedAt && row.agentKind !== 'shell',
  )
  const present = await presentOfAll(
    readingsOf(store),
    rows.map((row) => ({ ...row, sessionId: row.id })),
  )
  const activityOf = (row: SessionRow) => present.get(row.id)?.activityAt ?? row.createdAt
  const sessions = rows.sort((a, b) => activityOf(b).localeCompare(activityOf(a)))
  const repos = [
    ...(await store.repos.listRepos(machineId)).map((repo) => repo.path),
    ...sessions.map((row) => row.cwd),
  ]
  const saves = await store.sandboxSaves.ofMachine(machineId)
  return {
    repos: [...new Set(repos)].slice(0, SANDBOX_SAVE_MAX.repos),
    conversations: sessions
      .flatMap(({ id, agentKind, cwd, resumeValue }) =>
        resumeValue ? [{ sessionId: id, agentKind, cwd, resumeValue }] : [],
      )
      .slice(0, SANDBOX_SAVE_MAX.conversations),
    known: saves
      .filter((save) => save.sizeBytes !== null && !save.problem)
      .map((save) => save.mark)
      .slice(0, SANDBOX_SAVE_MAX.known),
  }
}

/** Let these saves go, bytes and rows, in the caller's transaction. */
export async function letGoOf(
  store: SessionStore,
  rows: readonly Pick<SandboxSaveRow, 'id'>[],
): Promise<void> {
  if (rows.length === 0) return
  await deleteCommandFiles(
    store,
    rows.map((row) => saveFileId(row.id)),
  )
  for (const { id } of rows) await store.sandboxSaves.delete(id)
}

const MB = 1024 * 1024
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** What a person must know about these saves; null: everything is in them. */
export function saveProblemOf(rows: readonly SandboxSaveRow[]): string | null {
  const large = rows.filter((row) => row.problem !== null && row.kind === 'work')
  if (large.length > 0) {
    const names = large.map((row) => row.branch ?? row.worktreePath ?? 'the stash').join(', ')
    return `The work on ${names} is too large to save (at most ${MACHINE_COMMAND_FILE_MAX_BYTES / MB} MB). Push it, or delete the large files.`.slice(
      0,
      1000,
    )
  }
  const left = rows.flatMap((row) => factsOf(row).leftOut ?? [])
  const count = rows.reduce((sum, row) => sum + (factsOf(row).leftOutCount ?? 0), 0)
  if (count === 0) return null
  const more = count > left.length ? ', …' : ''
  return `${plural(count, 'file was', 'files were')} not saved, too large or not readable: ${left.join(', ')}${more}`.slice(
    0,
    1000,
  )
}

/** What a person reads of a sandbox Podium wanted to delete by itself and could not save first. */
export const UNREACHABLE_TEXT =
  'Podium could not reach this sandbox to save its last work, so it was not deleted.'

/** Whether something in the sandbox is in no save. */
export const unsavedWork = (rows: readonly SandboxSaveRow[]): boolean =>
  rows.some((row) => row.problem !== null && row.kind === 'work')

/**
 * THE END OF A CLEAN STOP, in its transaction: what it saved is held. `false`: a file it names is
 * not whole, so nothing is trusted and the saves before stay.
 */
export async function recordSaves(
  store: SessionStore,
  machineId: MachineId,
  command: MachineCommandView,
  now: number,
): Promise<boolean> {
  const saved = PrepareSleepResult.safeParse(command.result ?? {}).data?.saved
  if (saved === undefined) return false
  const before = await store.sandboxSaves.ofMachine(machineId)
  const byId = new Map(before.map((row) => [row.id, row]))
  const holderOf = (mark: string) =>
    before.find((save) => save.mark === mark && save.sizeBytes !== null)
  // Everything is looked at before anything is replaced.
  for (const entry of [...saved.work, ...saved.conversations]) {
    if (entry.unchanged && !holderOf(entry.mark)) return false
    if (!entry.file) continue
    const file = await store.machineCommandFiles.get(command.id, entry.file)
    if (file === undefined || file.sha256 === null) return false
  }
  const seen = new Set<string>()
  const next: SandboxSaveRow[] = []

  const keep = async (
    entry: SavedWork | SavedConversation,
    row: Omit<SandboxSaveRow, 'mark' | 'sizeBytes' | 'savedAt' | 'present' | 'problem'>,
  ): Promise<void> => {
    const prior = byId.get(row.id)
    seen.add(row.id)
    const fresh = { savedAt: now, present: true, problem: null }
    if (entry.problem) {
      next.push(
        prior
          ? { ...prior, problem: entry.problem }
          : { ...row, ...fresh, mark: entry.mark, sizeBytes: null, problem: entry.problem },
      )
      return
    }
    const holder = entry.unchanged ? holderOf(entry.mark) : undefined
    if (holder) {
      // The same content, maybe under the name of a branch that was renamed since.
      if (holder.id !== row.id) {
        const from = { commandId: saveFileId(holder.id), name: factsOf(holder).file ?? '' }
        await holdCommandFile(store, from, saveFileId(row.id))
      }
      const { mark, sizeBytes, factsJson } = holder
      next.push({ ...row, ...fresh, mark, sizeBytes, factsJson })
      return
    }
    if (entry.file) {
      await holdCommandFile(store, { commandId: command.id, name: entry.file }, saveFileId(row.id))
    } else if (prior) await deleteCommandFiles(store, [saveFileId(row.id)])
    next.push({
      ...row,
      ...fresh,
      mark: entry.mark,
      sizeBytes: entry.file ? (entry.sizeBytes ?? 0) : null,
    })
  }

  // The unchanged first: one may take the bytes of a save another entry replaces.
  const first = [...saved.work].sort((x, y) => Number(!!y.unchanged) - Number(!!x.unchanged))
  for (const work of first) {
    const { origin, tip, wip, stash, basis, commits, files, leftOut, leftOutCount, file } = work
    const facts: SaveFacts = {
      ...{ origin, tip, wip, stash, basis, commits, files, leftOut, leftOutCount, file },
    }
    await keep(work, {
      id: workId(machineId, work),
      machineId,
      kind: 'work',
      sessionId: null,
      repoPath: work.repoPath,
      worktreePath: work.worktreePath ?? null,
      branch: work.branch ?? null,
      factsJson: JSON.stringify(facts),
    })
  }
  for (const conversation of saved.conversations) {
    const session = await store.sessions.getSession(conversation.sessionId as SessionId)
    if (!session) continue
    const facts: SaveFacts = {
      agentKind: session.agentKind,
      resumeValue: session.resumeValue ?? undefined,
      file: conversation.file,
    }
    await keep(conversation, {
      id: idOf(machineId, 'conversation', conversation.sessionId),
      machineId,
      kind: 'conversation',
      sessionId: session.id,
      repoPath: null,
      worktreePath: null,
      branch: null,
      factsJson: JSON.stringify(facts),
    })
  }
  for (const row of next) await store.sandboxSaves.put(row)
  // A branch that is gone, or a worktree with nothing in it: the look at the repositories is whole.
  await letGoOf(
    store,
    before.filter((row) => row.kind === 'work' && row.present && !seen.has(row.id)),
  )
  // An oversized branch can keep its previous pack. Match the return comment's
  // oldest work date, and don't date a failed first attempt as a saved copy.
  const workSaved = !unsavedWork(next)
  const held = next.filter((row) => row.kind === 'work' && (!row.problem || row.sizeBytes !== null))
  await store.cloudMachines.setEnd(machineId, {
    workSaved,
    savedAt:
      workSaved || held.length
        ? new Date(Math.min(now, ...held.map((row) => row.savedAt))).toISOString()
        : null,
    saveProblem: saveProblemOf(next),
  })
  return true
}

/** The files a stop may send; the end above holds them, then lets the command's own rows go. */
const numbered = {
  maxBytes: MACHINE_COMMAND_FILE_MAX_BYTES,
  removeAt: 'flow-end',
  numbered: true,
} as const
export const SAVE_FILES = {
  [SANDBOX_WORK_FILE]: numbered,
  [SANDBOX_CONVERSATION_FILE]: numbered,
}
