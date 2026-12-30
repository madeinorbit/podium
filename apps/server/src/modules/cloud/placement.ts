/**
 * WHICH SANDBOX A START IN THE CLOUD USES (POD-9344; docs/design/cloud-sandboxes.md 3.1 to 3.3).
 * The one resolver of the word `cloud` on the server: an issue's start, an agent added to a task,
 * a session with no task yet and an agent's spawn all ask it, and get a machine id back. From
 * there on the start is an ordinary start pinned to a machine that is offline: its commands wait
 * in rows until the sandbox's daemon connects.
 *
 * `place` runs before the start's transaction: it reads the plan (another database on a hosted
 * server), checks what a person must hear at once, and reserves the machine id of a new sandbox.
 * `create` writes the sandbox's rows and its create job. A task's start calls it inside its own
 * transaction, so the task, its sandbox and its session exist together or not at all. A session
 * launched with no task yet (`session-launch-effect.ts`) writes the sandbox first, under an id made
 * from its launch record, and discards it when the start fails.
 *
 * WHO USES A SANDBOX is read from the tasks and sessions with its machine id. Nothing here says
 * one task has one sandbox.
 *
 * THE CHOICE (3.1) is the first of: the start, the task, the nearest task above that says it for
 * its sub-tasks, the member's default, `task`. What it means depends on who starts:
 *
 * | choice   | a task's own start                             | an agent added to a task               |
 * |----------|------------------------------------------------|----------------------------------------|
 * | `task`   | the sandbox the task is in, the one its        | the task's sandbox; when the task is   |
 * |          | sub-tasks share, else a new one                | not in one of the member's: as `own`   |
 * | `own`    | a new one: the first agent holds the task's    | a new one, with a checkout of its own  |
 * |          | worktree there, later ones get their own       | (`own-checkout.ts`)                    |
 * | `parent` | the nearest task above that has one; else one  | the task's sandbox, wherever the task  |
 * |          | made for the task that said it                 | was put                                |
 * | an id    | that one                                       | that one; not the task's: a checkout   |
 * |          |                                                | of its own there                       |
 *
 * ONE MEMBER PER SANDBOX, ALWAYS. `parent` and a named sandbox of another member are refused; an
 * agent added to another member's task gets a sandbox of its own member's by the rules of `own`.
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  asMachineId,
  type CloudPlace,
  DEFAULT_CLOUD_SIZE,
  type IssueId,
  type MachineId,
  resolveSandboxChoice,
  SANDBOX_IMAGE_HARNESSES,
  type SandboxChoice,
  sandboxCrowdedText,
  type UserId,
} from '@podium/model'
import { formatIssueRef } from '@podium/protocol'
import { CLIENT_REFUSAL, type RefusalCode } from '../../client-refusal'
import type { IssueRow, SessionStore } from '../../store'
import { cloneRefusalOf, type SourceRepo } from '../repos/ensure-on-machine'
import { CLOUD_MACHINES_UNAVAILABLE, type CloudMachineService } from './machines'
import { wakeOnUse } from './power'
import { reviveSandbox } from './return'
import { returnWaitOf } from './return-refs'

/** A start in the cloud that cannot be, in the words a person reads. */
export class SandboxPlacementRefused extends Error {
  get [CLIENT_REFUSAL](): RefusalCode {
    return 'PRECONDITION_FAILED'
  }
  constructor(message: string) {
    super(message)
    this.name = 'SandboxPlacementRefused'
  }
}

export const SANDBOX_OF_ANOTHER_MEMBER =
  "A sandbox belongs to one member, because every agent in it can read that member's credentials. Start this in a sandbox of your own"
export const SANDBOX_UNKNOWN = 'There is no such sandbox. Start this in a new one'
export const SANDBOX_GOING =
  "This task's sandbox is being deleted, and its work is being saved. Start it again in a few minutes"
export const SANDBOX_AWAY =
  "This task's sandbox was deleted, and its work is saved. Write to an agent of the task first, which brings it back; then start this one"
export const SANDBOX_NO_PARENT =
  'This task is not a sub-task, so there is no sandbox of a parent task to run in. Give it its own sandbox'
export const sandboxLacksAgent = (agent: string): string =>
  `Sandboxes do not have ${agent}. Choose another agent, or run this on one of your machines`

export interface SandboxAsk {
  /** `start`: the task's own start, or a session with no task yet. `agent`: one more agent on a
   *  task, which never moves the task. */
  readonly by: 'start' | 'agent'
  /** The member the start is for: the sandbox is theirs. */
  readonly owner: UserId
  /** What the start itself says; the task's own place fills the rest. */
  readonly place: CloudPlace
  /** The task, when there is one. */
  readonly task?: {
    readonly id: IssueId
    /** Its ref, `POD-12`, for the sandbox's name. */
    readonly ref: string
    readonly machineId: MachineId | null
    readonly place?: CloudPlace | null
    /** It was started: it has a branch, and its worktree is on the machine it names. */
    readonly started?: boolean
  }
  /** The agent that starts, by harness kind. */
  readonly agent?: string
  /** The repository the sandbox gets its code from. */
  readonly repo?: Pick<SourceRepo, 'originUrl' | 'repoId'>
  /** The machine id a new sandbox gets, when the asker must find it again; absent: a fresh one. */
  readonly newId?: MachineId
}

export interface PreparedSandbox {
  readonly machineId: MachineId
  /** Made by this start: {@link create} writes its rows. */
  readonly isNew: boolean
  /** The agent works in a checkout of its own there, beside its task's worktree. */
  readonly own: boolean
  /** What the person should know: more agents than the sandbox runs well. */
  readonly warning?: string
  /** Create or take the sandbox in the caller's start transaction. */
  create(): Promise<void>
}

export class SandboxPlacement {
  constructor(
    private readonly deps: {
      readonly store: SessionStore
      readonly cloudMachines: Pick<CloudMachineService, 'plan' | 'createSandbox' | 'setPower'>
    },
  ) {}

  /** Whether this workspace has sandboxes at all. */
  async available(): Promise<boolean> {
    return (await this.deps.cloudMachines.plan()).capabilities.enabled
  }

  /** Whether `machineId` is a sandbox, whoever uses it. */
  async isSandbox(machineId: MachineId | null | undefined): Promise<boolean> {
    if (!machineId) return false
    return (await this.deps.store.cloudMachines.get(machineId))?.purpose === 'sandbox'
  }

  /** Why a sandbox that never ran will not, in its own sentence; undefined for any other machine. */
  async failureOf(machineId: MachineId | undefined): Promise<string | undefined> {
    if (machineId === undefined) return undefined
    const row = await this.deps.store.cloudMachines.get(machineId)
    if (row?.powerObserved !== 'failed') return undefined
    if (!(await this.deps.store.machines.awaitsEnrollment(machineId))) return undefined
    return row.failureReason ?? 'The sandbox could not be started.'
  }

  async place(ask: SandboxAsk): Promise<PreparedSandbox> {
    const { choice, setBy } = await this.choiceOf(ask)
    await this.bringBack(ask, choice)
    const found = await this.find(ask, choice, setBy)
    if ('machineId' in found) {
      const warning = await this.crowded(found.machineId)
      return {
        machineId: found.machineId,
        isNew: false,
        own: found.own,
        ...(warning === undefined ? {} : { warning }),
        create: async () => {
          // Planning runs outside the task's write. Take the disk under the same
          // lock as automatic deletion, before even the first clone is queued.
          const current = await this.usable(found.machineId)
          if (!current) throw new SandboxPlacementRefused(SANDBOX_GOING)
          this.join(current, ask.owner)
          await wakeOnUse(this.deps.store, found.machineId)
        },
      }
    }
    const { own, sharedBy } = found
    const place = { ...sharedBy?.cloudPlace, ...ask.task?.place, ...ask.place }
    const plan = await this.deps.cloudMachines.plan()
    if (!plan.capabilities.enabled) throw new SandboxPlacementRefused(CLOUD_MACHINES_UNAVAILABLE)
    const size = place.size ?? DEFAULT_CLOUD_SIZE
    if (!plan.capabilities.sizes.includes(size)) {
      throw new SandboxPlacementRefused(
        `This workspace has no ${size} sandboxes. Choose ${plan.capabilities.sizes.join(' or ')}`,
      )
    }
    const { agent } = ask
    if (
      agent !== undefined &&
      agent !== 'shell' &&
      !SANDBOX_IMAGE_HARNESSES.some((kind) => kind === agent)
    ) {
      throw new SandboxPlacementRefused(sandboxLacksAgent(agent))
    }
    const refusal = ask.repo === undefined ? undefined : cloneRefusalOf(ask.repo)
    if (refusal !== undefined) throw new SandboxPlacementRefused(refusal.message)
    const { store, cloudMachines } = this.deps
    // Two sub-tasks that start at once make one sandbox: its id says whose it is.
    const machineId =
      sharedBy === undefined
        ? (ask.newId ?? asMachineId(randomUUID()))
        : (await this.sharedOf(sharedBy.id as IssueId, ask.owner)).machineId
    const ref = sharedBy === undefined ? ask.task?.ref : await this.refOf(sharedBy)
    return {
      machineId,
      isNew: true,
      own,
      create: async () => {
        if (sharedBy !== undefined && (await store.cloudMachines.get(machineId)) !== undefined)
          return
        await cloudMachines.createSandbox(
          ask.owner,
          {
            machineId,
            name: ref === undefined ? 'Cloud sandbox' : `Cloud sandbox ${ref}`,
            size,
            // On a separate disk an explicit size and its provider form one
            // choice. Automatic must clear a pin inherited from the task.
            provider: (own && ask.place.size ? ask.place : place).provider ?? null,
            madeForIssueId: sharedBy?.id ?? ask.task?.id ?? null,
          },
          plan,
        )
      },
    }
  }

  /**
   * Delete a sandbox whose start did not become one, in a transaction of its own. Nothing when
   * there is none, it is being deleted, or another start shares it meanwhile.
   */
  async discard(machineId: MachineId): Promise<void> {
    const { store, cloudMachines } = this.deps
    const plan = await cloudMachines.plan()
    await store.transact(async () => {
      if ((await store.cloudMachines.get(machineId)) === undefined) return
      if ((await store.sessions.sessionsOnMachine(machineId)).some((row) => !row.deletedAt)) return
      await cloudMachines.setPower(machineId, 'deleted', plan)
    })
  }

  /**
   * The task's sandbox was deleted, and the task goes on (POD-9333): the sandbox comes back with
   * the saved work, and {@link find} sees one that sleeps. An agent with a checkout of its own
   * takes the task's branch along, which nobody has until the task itself is back.
   */
  private async bringBack(ask: SandboxAsk, choice: SandboxChoice): Promise<void> {
    const { task, owner, by } = ask
    const { store } = this.deps
    if (!task?.machineId || !task.started || !(await returnWaitOf(store, task.machineId))) return
    const row = await store.cloudMachines.get(task.machineId)
    const inIt = by === 'start' || choice === 'task' || choice === 'parent'
    if (!inIt || row?.createdByUserId !== owner) throw new SandboxPlacementRefused(SANDBOX_AWAY)
    if (row.powerObserved === 'deleted') await reviveSandbox(store, task.machineId)
    else if (row.powerDesired === 'deleted') throw new SandboxPlacementRefused(SANDBOX_GOING)
  }

  /** Who shares the sandbox, and the task above that said so (3.1: first answer wins). */
  private async choiceOf(
    ask: SandboxAsk,
  ): Promise<{ readonly choice: SandboxChoice; readonly setBy?: IssueRow }> {
    const start = ask.place.sandbox
    const task = ask.task?.place?.sandbox
    let setBy: IssueRow | undefined
    if (start === undefined && task === undefined && ask.task !== undefined)
      setBy = (await this.above(ask.task.id)).find((issue) => issue.subtaskSandbox)
    const parents = setBy?.subtaskSandbox ?? undefined
    let member: SandboxChoice | undefined
    if ((start ?? task ?? parents) === undefined) {
      member = (await this.deps.store.settings.getSettingsFor(ask.owner)).sandboxes.sandbox
      // A default is a wish, never a refusal: a task with no parent has its own.
      if (member === 'parent' && !(ask.task && (await this.above(ask.task.id)).length > 0))
        member = undefined
    }
    return {
      choice: resolveSandboxChoice({ start, task, parents, member }),
      ...(setBy ? { setBy } : {}),
    }
  }

  /** The tasks above `issueId`, the nearest first. */
  private async above(issueId: IssueId): Promise<IssueRow[]> {
    const { issues } = this.deps.store
    const seen = new Set<string>([issueId])
    const found: IssueRow[] = []
    let at = await issues.getIssueLive(issueId)
    while (at?.parentId && !seen.has(at.parentId)) {
      seen.add(at.parentId)
      at = await issues.getIssueLive(at.parentId)
      if (at && !at.deletedAt) found.push(at)
    }
    return found
  }

  /** The sandbox `choice` means, when there is one; else for whom a new one is made. */
  private async find(
    ask: SandboxAsk,
    choice: SandboxChoice,
    setBy: IssueRow | undefined,
  ): Promise<
    | { readonly machineId: MachineId; readonly own: boolean }
    | { readonly own: boolean; readonly sharedBy?: IssueRow }
  > {
    const { task, by } = ask
    const home = await this.usable(task?.machineId)
    // An agent on a task that has no place yet gives it one, as its start would.
    if (by === 'agent' && task !== undefined && (choice === 'own' || task.started || home)) {
      if (choice === 'own') return { own: true }
      if (choice === 'task' || choice === 'parent') {
        if (home !== undefined && home.owner === ask.owner)
          return { machineId: home.machineId, own: false }
        // Asked for by name, another member's sandbox is refused; the default finds a way.
        if (home !== undefined && ask.place.sandbox === 'parent')
          throw new SandboxPlacementRefused(SANDBOX_OF_ANOTHER_MEMBER)
        // Its work is on a machine, or in another member's sandbox: the task stays there.
        return { own: task.started === true || home !== undefined }
      }
      const named = await this.named(choice, ask.owner)
      return { machineId: named, own: task.started === true && named !== task.machineId }
    }
    switch (choice) {
      case 'own':
        // The task's worktree is made there. Its sandbox, when it has one, stays its home.
        return home === undefined ? { own: false } : this.join(home, ask.owner)
      case 'task': {
        if (home !== undefined) return this.join(home, ask.owner)
        if (!task) return { own: false }
        const shared = await this.sharedOf(task.id, ask.owner)
        if (shared.runs) return { machineId: shared.machineId, own: false }
        if (by === 'start') {
          const place = { ...task.place, ...ask.place }
          const prior = await this.deps.store.cloudMachines.previousStart(
            task.id,
            ask.owner,
            place.size ?? DEFAULT_CLOUD_SIZE,
            place.provider,
          )
          const sandbox = await this.usable(prior)
          if (sandbox?.owner === ask.owner) return this.join(sandbox, ask.owner)
        }
        return { own: false }
      }
      case 'parent': {
        if (home !== undefined) return this.join(home, ask.owner)
        const above = task === undefined ? [] : await this.above(task.id)
        const [parent] = above
        if (parent === undefined) throw new SandboxPlacementRefused(SANDBOX_NO_PARENT)
        for (const issue of above) {
          const its = await this.usable(issue.machineId)
          if (its !== undefined) return this.join(its, ask.owner)
          const shared = await this.sharedOf(issue.id as IssueId, ask.owner)
          if (shared.runs) return { machineId: shared.machineId, own: false }
        }
        return { own: false, sharedBy: setBy ?? parent }
      }
      default:
        return { machineId: await this.named(choice, ask.owner), own: false }
    }
  }

  private join(
    sandbox: { readonly machineId: MachineId; readonly owner: UserId | null },
    owner: UserId,
  ): { readonly machineId: MachineId; readonly own: false } {
    if (sandbox.owner !== owner) throw new SandboxPlacementRefused(SANDBOX_OF_ANOTHER_MEMBER)
    return { machineId: sandbox.machineId, own: false }
  }

  /** `machineId` as a sandbox that can be used, and whose it is. */
  private async usable(
    machineId: MachineId | null | undefined,
  ): Promise<{ readonly machineId: MachineId; readonly owner: UserId | null } | undefined> {
    if (!machineId) return undefined
    const row = await this.deps.store.cloudMachines.get(machineId)
    if (row?.purpose !== 'sandbox' || row.powerDesired === 'deleted') return undefined
    return { machineId, owner: await this.deps.store.machines.custodian(machineId) }
  }

  /** A sandbox somebody chose by its id. */
  private async named(machineId: MachineId, owner: UserId): Promise<MachineId> {
    const sandbox = await this.usable(machineId)
    if (sandbox === undefined) throw new SandboxPlacementRefused(SANDBOX_UNKNOWN)
    const failed = await this.failureOf(machineId)
    if (failed !== undefined) throw new SandboxPlacementRefused(failed)
    return this.join(sandbox, owner).machineId
  }

  /**
   * The sandbox `owner`'s sub-tasks of `issueId` share while the task itself is in none: the one
   * that runs, else the id the next one gets. The id is made from whose it is, so sub-tasks that
   * start at once make one, and it never names a sandbox made for one agent. One that was deleted,
   * or failed before it ran, is passed over.
   */
  private async sharedOf(
    issueId: IssueId,
    owner: UserId,
  ): Promise<{ readonly machineId: MachineId; readonly runs: boolean }> {
    for (let nth = 0; ; nth++) {
      const machineId = sharedSandboxId(issueId, owner, nth)
      if ((await this.deps.store.cloudMachines.get(machineId)) === undefined)
        return { machineId, runs: false }
      const sandbox = await this.usable(machineId)
      if (sandbox?.owner === owner && (await this.failureOf(machineId)) === undefined)
        return { machineId, runs: true }
    }
  }

  /** The warning when one more agent is more than the sandbox runs well. */
  private async crowded(machineId: MachineId): Promise<string | undefined> {
    const { store } = this.deps
    const row = await store.cloudMachines.get(machineId)
    if (row === undefined) return undefined
    const agents = (await store.sessions.sessionsOnMachine(machineId)).filter(
      (session) =>
        !session.deletedAt &&
        !session.archived &&
        session.agentKind !== 'shell' &&
        session.status !== 'exited',
    )
    return sandboxCrowdedText(row.size, agents.length + 1)
  }

  private async refOf(issue: IssueRow): Promise<string> {
    const prefix = await this.deps.store.repos.prefixForPath(issue.repoPath)
    return prefix ? formatIssueRef(prefix, issue.seq) : `#${issue.seq}`
  }
}

/** The id of the `nth` sandbox `owner`'s sub-tasks of a task share. */
function sharedSandboxId(issueId: IssueId, owner: UserId, nth: number): MachineId {
  const hex = createHash('sha256').update(`shared:${issueId}:${owner}:${nth}`).digest('hex')
  return asMachineId(
    [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20, 32),
    ].join('-'),
  )
}
