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
 * one task has one sandbox: `task` (the default) finds the sandbox the task is in, if there is one.
 *
 * `own` and `parent` (3.1) are not built yet and refuse; so does another member's sandbox, always.
 */
import { randomUUID } from 'node:crypto'
import {
  asMachineId,
  type CloudPlace,
  DEFAULT_CLOUD_SIZE,
  type IssueId,
  type MachineId,
  resolveSandboxChoice,
  SANDBOX_IMAGE_HARNESSES,
  type SandboxChoice,
  type UserId,
} from '@podium/model'
import { CLIENT_REFUSAL, type RefusalCode } from '../../client-refusal'
import type { SessionStore } from '../../store'
import { cloneRefusalOf, type SourceRepo } from '../repos/ensure-on-machine'
import { CLOUD_MACHINES_UNAVAILABLE, type CloudMachineService } from './machines'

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
export const SANDBOX_TASK_ELSEWHERE =
  "This task's work is on one of your machines. Move its session to the cloud, or start a task of its own there"
export const SANDBOX_CHOICE_NOT_YET: Readonly<Record<'own' | 'parent', string>> = {
  own: "An agent cannot have a sandbox of its own yet. Use the task's sandbox",
  parent: "A sub-task cannot run in its parent's sandbox yet. Give it its own sandbox",
}
export const sandboxLacksAgent = (agent: string): string =>
  `Sandboxes do not have ${agent}. Choose another agent, or run this on one of your machines`

export interface SandboxAsk {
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
    /** It has a worktree on the machine it names. */
    readonly hasWorktree?: boolean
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
  /** Write a new sandbox's rows and its create job, in the caller's transaction. */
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
    const place = { ...ask.task?.place, ...ask.place }
    const choice = resolveSandboxChoice({
      start: ask.place.sandbox,
      task: ask.task?.place?.sandbox,
    })
    const existing = await this.existing(ask, choice)
    if (existing !== undefined) {
      return { machineId: existing, isNew: false, create: async () => {} }
    }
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
    const machineId = ask.newId ?? asMachineId(randomUUID())
    return {
      machineId,
      isNew: true,
      create: async () =>
        await this.deps.cloudMachines.createSandbox(
          ask.owner,
          {
            machineId,
            name: ask.task === undefined ? 'Cloud sandbox' : `Cloud sandbox ${ask.task.ref}`,
            size,
            provider: place.provider ?? null,
            madeForIssueId: ask.task?.id ?? null,
          },
          plan,
        ),
    }
  }

  /**
   * Delete a sandbox whose start did not become one, in a transaction of its own. Nothing when
   * there is none, or it is being deleted.
   */
  async discard(machineId: MachineId): Promise<void> {
    const { store, cloudMachines } = this.deps
    const plan = await cloudMachines.plan()
    await store.transact(async () => {
      if ((await store.cloudMachines.get(machineId)) === undefined) return
      await cloudMachines.setPower(machineId, 'deleted', plan)
    })
  }

  /** The sandbox `choice` names, when it runs already; undefined: a new one is made. */
  private async existing(ask: SandboxAsk, choice: SandboxChoice): Promise<MachineId | undefined> {
    if (choice === 'own' || choice === 'parent') {
      throw new SandboxPlacementRefused(SANDBOX_CHOICE_NOT_YET[choice === 'own' ? 'own' : 'parent'])
    }
    const named = choice === 'task' ? undefined : choice
    const machineId = named ?? ask.task?.machineId ?? undefined
    if (machineId === undefined) return undefined
    const { store } = this.deps
    const row = await store.cloudMachines.get(machineId)
    if (row === undefined || row.purpose !== 'sandbox' || row.powerDesired === 'deleted') {
      if (named !== undefined) throw new SandboxPlacementRefused(SANDBOX_UNKNOWN)
      if (row === undefined && ask.task?.hasWorktree === true)
        throw new SandboxPlacementRefused(SANDBOX_TASK_ELSEWHERE)
      return undefined
    }
    if ((await store.machines.custodian(machineId)) !== ask.owner) {
      throw new SandboxPlacementRefused(SANDBOX_OF_ANOTHER_MEMBER)
    }
    return machineId
  }
}
