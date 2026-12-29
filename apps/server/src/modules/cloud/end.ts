/**
 * THE END OF A SANDBOX (POD-9333; docs/design/cloud-sandboxes.md 3.10). It lives as long as
 * anybody uses it. A USER is an open task placed in it, or a session in it that has not ended;
 * both are read from the rows that say it, whoever the sandbox was made for.
 *
 * | what is so                                    | what happens                                  |
 * |-----------------------------------------------|-----------------------------------------------|
 * | the last user is gone                         | sleep now, delete after 3 days                |
 * | somebody uses it again before that            | nothing is deleted; a use wakes it            |
 * | no task and no session is left in it at all   | delete now (its last agent moved away)        |
 * | it failed and nobody retries for a day        | delete, with the same save protections        |
 * | it sleeps for 14 days                         | delete, used or not                           |
 * | a branch in it is too large to save           | never deleted by itself                       |
 * | it cannot be reached for its last save        | not deleted by itself; tried again a day later |
 *
 * `delete_at` is on the synced record, so a person sees the date. {@link judgeSandbox} is the one
 * rule. A job asks it when a task or a session ends (`end-refs.ts`), and the cloud reconcile asks
 * it for every sandbox each five minutes, which is also what makes a date come true. A delete
 * saves first (`prepare-sleep.ts`); the work comes back with the next use (`return.ts`).
 */
import {
  isIssueClosed,
  type MachineId,
  SANDBOX_ASLEEP_DAYS,
  SANDBOX_UNUSED_DAYS,
  type UserId,
} from '@podium/model'
import type { SessionStore } from '../../store'
import type { CloudMachineRow } from '../../store/cloud-machines'
import type { SessionRow } from '../../store/types'
import { type JobKinds, jobKinds } from '../jobs/kinds'
import { deleteCommandFiles } from '../machine-commands'
import { heldBranchId } from './agent-branches'
import { SANDBOX_END } from './end-refs'
import { scheduleCloudMachineJob } from './jobs-refs'
import { savingBeforeDelete, stopping } from './power'
import { letGoOf, UNREACHABLE_TEXT, unsavedWork } from './saves'

const DAY_MS = 86_400_000

export interface SandboxUse {
  /** The open tasks placed in it, and its sessions that have not ended. */
  readonly tasks: readonly { readonly id: string; readonly seq: number; readonly title: string }[]
  readonly sessions: readonly SessionRow[]
  /** Nobody could come back to it: no task is placed in it and no session is in it, ended or not. */
  readonly empty: boolean
}

/** Whether a session keeps its sandbox: it runs, starts or waits, or it is parked on open work. */
function keeps(session: SessionRow, closed: ReadonlySet<string>): boolean {
  if (session.deletedAt || session.archived) return false
  // A start that failed may still name what it waited for: nobody waits any more (POD-9323).
  if (session.status === 'exited') return false
  if (session.startWaitsOn || session.status === 'live' || session.status === 'starting')
    return true
  if (session.status !== 'hibernated') return false
  return session.issueId == null || !closed.has(session.issueId)
}

export async function useOf(store: SessionStore, machineId: MachineId): Promise<SandboxUse> {
  const placed = await store.issues.placedOn(machineId)
  const sessions = (await store.sessions.sessionsOnMachine(machineId)).filter(
    (session) => !session.deletedAt,
  )
  const closed = new Set<string>()
  for (const id of new Set(sessions.flatMap((session) => session.issueId ?? []))) {
    const issue = await store.issues.getIssueLive(id)
    if (!issue || issue.deletedAt || issue.archived || isIssueClosed(issue)) closed.add(id)
  }
  return {
    tasks: placed.filter((issue) => !issue.archived && !isIssueClosed(issue)),
    sessions: sessions.filter((session) => keeps(session, closed)),
    // A terminal that ended has nothing to come back to.
    empty:
      placed.length === 0 &&
      sessions.every((session) => session.agentKind === 'shell' && session.status === 'exited'),
  }
}

const later = (iso: string, days: number): string =>
  new Date(Date.parse(iso) + days * DAY_MS).toISOString()

/** Podium's own delete, which saves first, or does not happen. In the caller's transaction. */
async function deleteByItself(store: SessionStore, row: CloudMachineRow): Promise<void> {
  const { machineId } = row
  const generation = await store.cloudMachines.setDesired(machineId, 'deleted', row.generation)
  if (generation !== undefined)
    await scheduleCloudMachineJob(store, 'delete', machineId, generation, { byItself: true })
}

/** Nobody can come back to a deleted sandbox: its saves go, and the machine with them. */
async function forget(store: SessionStore, machineId: MachineId): Promise<void> {
  await letGoOf(store, await store.sandboxSaves.ofMachine(machineId))
  // Loaded when first needed: that module loads this one.
  const { revokeDeleted } = await import('./observe')
  await revokeDeleted(store, machineId)
}

/** A member left (docs/design/cloud-sandboxes.md 3.10): their sandboxes go with their saves, and
 *  nothing is saved first. In the removal's transaction. */
export async function endSandboxesOf(store: SessionStore, member: UserId): Promise<void> {
  for (const row of await store.cloudMachines.all()) {
    if (row.createdByUserId !== member || row.purpose !== 'sandbox') continue
    if (row.powerObserved === 'deleted') {
      await forget(store, row.machineId)
      continue
    }
    await letGoOf(store, await store.sandboxSaves.ofMachine(row.machineId))
    if (row.powerDesired === 'deleted' && !savingBeforeDelete(row)) continue
    await store.cloudMachines.setEnd(row.machineId, { deleteUnsaved: true })
    await deleteByItself(store, row)
  }
}

/**
 * The commits an agent with a branch of its own saved at each settle (`agent-branches.ts`) go when
 * the agent or its task is gone for good: until then somebody may still take them.
 */
async function letGoAgentSaves(store: SessionStore, machineId: MachineId): Promise<void> {
  for (const { sessionId, issueId } of await store.agentBranches.onMachine(machineId)) {
    const session = await store.sessions.getSession(sessionId)
    const issue = await store.issues.getIssueLive(issueId)
    if (session && !session.deletedAt && issue && !issue.deletedAt) continue
    await deleteCommandFiles(store, [heldBranchId(sessionId)])
    await store.agentBranches.delete(sessionId)
  }
}

/** What is so of one sandbox now, and what follows. In the caller's transaction. */
export async function judgeSandbox(
  store: SessionStore,
  machineId: MachineId,
  now: number,
): Promise<void> {
  const row = await store.cloudMachines.get(machineId)
  if (row?.purpose !== 'sandbox') return
  await letGoAgentSaves(store, machineId)
  const { empty, tasks, sessions } = await useOf(store, machineId)
  if (row.powerDesired === 'deleted') {
    // Its saves wait for whoever comes back. When nobody can, they go.
    if (row.powerObserved === 'deleted' && empty) await forget(store, machineId)
    return
  }
  // An outstanding ticket is a use, including a retry that still shows the
  // previous failure. Waiting for capacity never starts a deletion clock.
  if (row.capacityWait) return
  const failed = row.powerObserved === 'failed'
  // A command on its way is a use, whatever the rows say a moment later. One that sleeps has none:
  // a use would have woken it, and what waits there is each session's own resume (`orderSleep`).
  const busy =
    stopping(row) ||
    (!failed && row.powerDesired === 'awake' && (await store.machineCommands.hasOpen(machineId)))
  // A move's target owns neither row until commit. During export only the
  // source has a command, so the fresh sandbox would otherwise be deleted.
  const used =
    tasks.length > 0 || sessions.length > 0 || (await store.machineMoves.hasIncoming(machineId))
  // It could not be reached for its last save (`lastSaveEnded`): not before that date.
  const again = row.saveProblem === UNREACHABLE_TEXT ? row.deleteAt : null
  const notBefore = again !== null && Date.parse(again) > now ? again : null
  if (!failed && !used && empty && !busy && !notBefore) return await deleteByItself(store, row)

  const at = new Date(now).toISOString()
  const unusedSince = used ? null : (row.unusedSince ?? at)
  const asleep = row.powerDesired === 'asleep' && row.powerObserved === 'asleep'
  const dates = [
    ...(failed ? [later(row.observedAt, 1)] : []),
    ...(!failed && unusedSince ? [later(unusedSince, SANDBOX_UNUSED_DAYS)] : []),
    ...(asleep ? [later(row.observedAt, SANDBOX_ASLEEP_DAYS)] : []),
  ].sort()
  const kept = unsavedWork(await store.sandboxSaves.ofMachine(machineId))
  const due = kept ? null : (dates[0] ?? null)
  const deleteAt = due !== null && notBefore !== null && due < notBefore ? notBefore : due
  await store.cloudMachines.setEnd(machineId, { unusedSince, deleteAt })
  if (busy) return
  if (deleteAt !== null && Date.parse(deleteAt) <= now) return await deleteByItself(store, row)
  if (!used && row.powerDesired === 'awake' && row.powerObserved === 'awake') {
    const generation = await store.cloudMachines.setDesired(machineId, 'asleep', row.generation)
    if (generation !== undefined)
      await scheduleCloudMachineJob(store, 'sleep', machineId, generation)
  }
}

/** Declare the kind with `registry`; tests pass their own registry and clock. */
export function defineSandboxEndJob(registry: JobKinds = jobKinds, now: () => number = Date.now) {
  return registry.define({
    ...SANDBOX_END,
    maxItems: 1,
    retry: { limit: 10, baseMs: 5_000, maxMs: 10 * 60_000 },
    run: async (ctx) => {
      const { store } = ctx
      if (store === undefined) throw new Error(`${ctx.kind} is a workspace's job`)
      return await ctx.commit(
        async () => await judgeSandbox(store, ctx.key as MachineId, now()),
        'done',
      )
    },
  })
}

export const SANDBOX_END_JOB = defineSandboxEndJob()
