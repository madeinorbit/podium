/**
 * WHAT A PERSON WOULD LOSE, before they delete a sandbox (POD-9333; docs/design/
 * cloud-sandboxes.md 3.10): who uses it, and what in it is on no origin. A sandbox that runs is
 * asked; one that sleeps, or does not answer, is answered from its last save, which says from when
 * it is.
 */
import type { MachineId } from '@podium/model'
import { formatIssueRef, MACHINE_QUERY_KINDS } from '@podium/protocol'
import type { SessionStore } from '../../store'
import type { SandboxSaveRow } from '../../store/sandbox-saves'
import type { MachineQueryService } from '../machine-queries/service'
import { useOf } from './end'
import { factsOf, saveProblemOf, saveRequestOf, unsavedWork } from './saves'

export interface DeletePreview {
  /** The open tasks and the agents that would lose it, by name. */
  readonly tasks: string[]
  readonly agents: string[]
  /** One line per branch, worktree or stash with something no origin has. */
  readonly work: string[]
  /** False when the sandbox did not answer and these lines are from an older save. */
  readonly current: boolean
  /** Podium already holds this work, or the sandbox reported a clean checkout. */
  readonly saved: boolean
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`

function line(work: {
  readonly branch?: string | null | undefined
  readonly worktreePath?: string | null | undefined
  readonly commits?: number | undefined
  readonly files?: number | undefined
  readonly stashes?: number | undefined
}): string | undefined {
  const what = [
    ...(work.commits ? [`${plural(work.commits, 'commit')} not pushed`] : []),
    ...(work.files ? [`${plural(work.files, 'file')} not committed`] : []),
    ...(work.stashes ? [plural(work.stashes, 'stash entry').replace('entrys', 'entries')] : []),
  ]
  if (what.length === 0) return undefined
  const where = work.branch ?? (work.stashes ? undefined : (work.worktreePath ?? undefined))
  return where ? `${where}: ${what.join(', ')}` : what.join(', ')
}

const savedLine = (save: SandboxSaveRow): string | undefined => {
  const { commits, files, stash } = factsOf(save)
  return line({ ...save, commits, files, stashes: stash?.length })
}

export async function deletePreview(
  store: SessionStore,
  queries: Pick<MachineQueryService, 'ask'>,
  machineId: MachineId,
): Promise<DeletePreview | null> {
  const row = await store.cloudMachines.get(machineId)
  if (row === undefined || row.powerObserved === 'deleted') return null
  const use = await useOf(store, machineId)
  const tasks: string[] = []
  for (const { id, seq, title } of use.tasks) {
    const issue = await store.issues.getIssueLive(id as never)
    const prefix = issue ? await store.repos.prefixForPath(issue.repoPath) : null
    tasks.push(`${prefix ? formatIssueRef(prefix, seq) : `#${seq}`} ${title}`)
  }
  const agents = use.sessions
    .filter((session) => session.agentKind !== 'shell')
    .map((session) => session.name || session.title || session.agentKind)
  const saves = (await store.sandboxSaves.ofMachine(machineId)).filter(
    (save) => save.kind === 'work',
  )
  const fromSaves = (): DeletePreview => {
    const at = row.savedAt ? ` (as of ${row.savedAt.slice(0, 16).replace('T', ' ')} UTC)` : ''
    const work = saves.flatMap((save) => savedLine(save) ?? []).map((text) => `${text}${at}`)
    const problem = saveProblemOf(saves)
    return {
      tasks,
      agents,
      work: problem ? [...work, problem] : work,
      current: row.workSaved,
      saved: row.workSaved && !unsavedWork(saves),
    }
  }
  if (row.workSaved || (await store.machines.awaitsEnrollment(machineId))) return fromSaves()
  try {
    const { repos } = await saveRequestOf(store, machineId)
    const { work } = await queries.ask(MACHINE_QUERY_KINDS.cloudUnsavedWork, machineId, { repos })
    const lines = work.flatMap((entry) => line(entry) ?? [])
    return { tasks, agents, work: lines, current: true, saved: lines.length === 0 }
  } catch {
    // It does not answer: a delete would go with the last save.
    return fromSaves()
  }
}
