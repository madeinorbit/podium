/**
 * THE CLOUD MACHINE COMMANDS' WRITES (POD-8516; design record docs/design/cloud-machines.md 4.2,
 * 5.4 and 5.5).
 *
 * A cloud machine is a machine of the workspace: one `machines` row, one `cloud_machines` row.
 * The commands here only write rows and schedule jobs, in the command's unit of work; the
 * background worker's jobs call the control plane (`jobs.ts`). No request waits on the cloud.
 *
 * - `createMachine` writes, in one transaction: a `machines` row with the credential kind
 *   `pending` (no credential, hostname ''), owned and held by the caller, Podium-managed, an
 *   agent machine; its `cloud_machines` row (awake wanted, provisioning, generation 1); the
 *   `cloud-machine-create` job; and the workspace's reconcile job. The machine shows in every
 *   machine list at once, offline. The plan's machine limit (POD-8439) counts it.
 * - `createSandbox` writes the same rows for a start in the cloud (`placement.ts`), in the start's
 *   transaction, with the task it was made for and `purpose = 'sandbox'`.
 * - `retry` (`cloud.retry`) asks for a failed one again, with the starts that failed with it.
 * - `setPower` (`cloud.sleep`, `cloud.wake`, `cloud.delete`) sets `power_desired`, starts a new
 *   generation (which clears the operation) and schedules its job. A job of an older generation
 *   finds the row moved on and does nothing.
 *
 * WHAT IS READ BEFORE THE TRANSACTION. The plan's limits are a query to another database on a
 * hosted server, so they are read in the command's target check ({@link CloudMachineService.plan})
 * and passed in; the counts are compared inside the transaction, under the workspace write lock.
 */
import { randomUUID } from 'node:crypto'
import {
  asMachineId,
  CLOUD_MACHINE_SIZES,
  CLOUD_SLEEP_SETTING,
  type CloudMachinePowerDesired,
  type CloudMachinePurpose,
  type CloudMachineSize,
  CloudSleepAfterMinutes,
  type IssueId,
  type MachineId,
  SANDBOX_IMAGE_HARNESSES,
  type SandboxChoiceOffer,
  type SandboxProvider,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { CloudRuntimeProvider } from '../../cloud-runtime'
import type { WorkspaceLimitsOf } from '../../plan-limits'
import type { WorkspaceLimits } from '../../plugins'
import type { SessionStore } from '../../store'
import { nudgeMachine } from '../machine-nudges'
import { defineMachineSetting, MACHINE_SETTINGS_NUDGE } from '../machine-settings'
import { type MachineLimit, requireMachineRoom } from '../machines/machine-limit'
import { setupSandboxCreated } from '../machines/sandbox-setup'
import { advanceQueue, queueStart } from './capacity'
import {
  type CloudLifecycleKind,
  scheduleCloudMachineJob,
  scheduleCloudReconcile,
} from './jobs-refs'
import { savingBeforeDelete, stopping, wakeRefusal, wantAwake } from './power'
import { restartSandboxStarts, type StartsWriter, withdrawStart } from './sandbox-starts'
import { providerSummary } from './settings'

/** One answer for a machine that is not a cloud machine of this workspace, whatever the cause. */
export const CLOUD_MACHINE_UNKNOWN = 'unknown cloud machine'

export const CLOUD_MACHINES_UNAVAILABLE = 'Cloud machines are not available in this workspace.'

export const CLOUD_MACHINE_DELETED = 'This cloud machine is deleted.'

export const CLOUD_MACHINE_NOT_FAILED = 'This sandbox has not failed; there is nothing to retry.'

/** A refusal the sync write entry point answers with its kind and words. */
export class CloudMachineRefusal extends Error {
  constructor(
    readonly kind: 'target-not-found' | 'unauthorized' | 'conflict',
    message: string,
  ) {
    super(message)
    this.name = 'CloudMachineRefusal'
  }
}

/** What `cloud.capabilities` answers. */
export interface CloudMachineCapabilities {
  readonly enabled: boolean
  readonly providers?: readonly SandboxProvider[]
  readonly sizes: readonly CloudMachineSize[]
  /** The agents of the sandbox image: what the cloud can run before any sandbox reported. */
  readonly harnesses: readonly string[]
  /** Who may share a sandbox, of the choices of cloud-sandboxes.md 3.1 this server carries out. */
  readonly sandboxChoices: readonly SandboxChoiceOffer[]
}

/** Every choice of cloud-sandboxes.md 3.1 (`placement.ts`). */
export const SANDBOX_CHOICES_NOW: readonly SandboxChoiceOffer[] = ['task', 'own', 'parent', 'named']

/** The plan's answers, read before the transaction. */
export interface CloudMachinePlan {
  readonly capabilities: CloudMachineCapabilities
  readonly cloudLimits?: WorkspaceLimits['cloudMachines']
  readonly machineLimit: MachineLimit | undefined
}

export interface CloudMachineServiceDeps {
  readonly store: SessionStore
  /** Whether this server has a control plane (`CloudRuntimeProvider.configured`). */
  readonly cloudConfigured: boolean
  readonly offers?: CloudRuntimeProvider['capabilities'] | undefined
  /** A hosted server: a workspace whose plan names no cloud machines has none (design 5.10). */
  readonly hosted: boolean
  /** The workspace's plan; absent, or no plan to read: this server's own default (every size). */
  readonly workspaceLimits?: WorkspaceLimitsOf | undefined
  readonly now: () => number
}

/** The job that carries out a wish. */
const JOB_OF: Record<CloudMachinePowerDesired, CloudLifecycleKind> = {
  awake: 'wake',
  asleep: 'sleep',
  deleted: 'delete',
}

export const cloudSleepSetting = defineMachineSetting({
  key: CLOUD_SLEEP_SETTING,
  scope: 'machine',
  schema: CloudSleepAfterMinutes,
  read: async (store, id) => {
    const machineId = asMachineId(id)
    const row = await store.cloudMachines.get(machineId)
    if (!row || row.powerDesired === 'deleted') return undefined
    return {
      value: row.sleepAfterMinutes,
      revision: await store.settings.cloudSleepRevision(machineId),
    }
  },
})

export class CloudMachineService {
  constructor(private readonly deps: CloudMachineServiceDeps) {}

  /**
   * Whether this workspace may have cloud machines: a control plane is configured AND the plan
   * names cloud machines (design 5.10). A server no plan limits (self-hosted with a control plane
   * of its own) has them in every size. Only the picker reads the capacity sample.
   * If that fails automatic placement remains usable.
   */
  async capabilities(): Promise<CloudMachineCapabilities> {
    const { capabilities } = await this.plan()
    if (!capabilities.enabled || !this.deps.offers) return capabilities
    const sample = await this.deps.offers().catch(() => undefined)
    return sample && Array.isArray(sample.providers)
      ? { ...capabilities, providers: sample.providers.map(providerSummary) }
      : capabilities
  }

  /** The plan's answers; call it before the command's transaction opens. */
  async plan(): Promise<CloudMachinePlan> {
    const { cloudConfigured } = this.deps
    const limits = cloudConfigured ? ((await this.deps.workspaceLimits?.()) ?? null) : null
    const sizes = !cloudConfigured
      ? undefined
      : limits === null && !this.deps.hosted
        ? CLOUD_MACHINE_SIZES
        : limits?.cloudMachines?.sizes
    return {
      capabilities:
        sizes === undefined
          ? { enabled: false, sizes: [], harnesses: [], sandboxChoices: [] }
          : {
              enabled: true,
              sizes,
              harnesses: SANDBOX_IMAGE_HARNESSES,
              sandboxChoices: SANDBOX_CHOICES_NOW,
            },
      cloudLimits: limits?.cloudMachines,
      machineLimit:
        limits?.machines === undefined
          ? undefined
          : {
              allowed: limits.machines,
              ...(limits.upgradeUrl === undefined ? {} : { upgradeUrl: limits.upgradeUrl }),
            },
    }
  }

  /** The worker has the provider separately. Read the plan before taking the write lock. */
  async wakeLimits() {
    const limits = await this.deps.workspaceLimits?.()
    if (limits == null && !this.deps.hosted) return undefined
    return limits?.cloudMachines ?? null
  }

  /** A new cloud machine of `caller`'s, in the caller's transaction. Answers its machine id. */
  async createMachine(
    caller: UserId,
    input: { readonly name: string; readonly size: CloudMachineSize },
    plan: CloudMachinePlan,
  ): Promise<{ machineId: MachineId }> {
    const machineId = asMachineId(randomUUID())
    await this.insert(
      caller,
      { ...input, machineId, purpose: 'machine', provider: null, madeForIssueId: null },
      plan,
    )
    return { machineId }
  }

  /**
   * A sandbox of `owner`'s for a start (docs/design/cloud-sandboxes.md 3.3), in the start's own
   * transaction: the same rows as a named cloud machine, under the id the start planned with.
   */
  async createSandbox(
    owner: UserId,
    input: {
      readonly machineId: MachineId
      readonly name: string
      readonly size: CloudMachineSize
      readonly provider: string | null
      readonly madeForIssueId: IssueId | null
    },
    plan: CloudMachinePlan,
  ): Promise<void> {
    await this.insert(owner, { ...input, purpose: 'sandbox' }, plan)
    await setupSandboxCreated(this.deps.store, owner)
  }

  private async insert(
    owner: UserId,
    input: {
      readonly machineId: MachineId
      readonly name: string
      readonly size: CloudMachineSize
      readonly purpose: CloudMachinePurpose
      readonly provider: string | null
      readonly madeForIssueId: IssueId | null
    },
    plan: CloudMachinePlan,
  ): Promise<void> {
    if (!plan.capabilities.enabled) {
      throw new CloudMachineRefusal('unauthorized', CLOUD_MACHINES_UNAVAILABLE)
    }
    const { store } = this.deps
    await requireMachineRoom({ deps: { store } }, plan.machineLimit)
    const { machineId } = input
    const enrolled = await store.machines.enrollMachine({
      id: machineId,
      name: input.name,
      hostname: '',
      tokenHash: '',
      credentialKind: 'pending',
      ownerUserId: owner,
      podiumManaged: true,
      assignment: { server: false, agentExecution: true },
      assignmentEvidence: { version: 1, source: 'cloud-create', requestId: machineId },
    })
    if (!enrolled) throw new Error(`cloud machine ${machineId}: its id is already registered`)
    await store.cloudMachines.insert({
      machineId,
      madeForIssueId: input.madeForIssueId,
      purpose: input.purpose,
      provider: input.provider,
      size: input.size,
      createdByUserId: owner,
      createdAt: new Date(this.deps.now()).toISOString(),
    })
    await queueStart(store, 'create', machineId, 1)
    await scheduleCloudReconcile(store)
  }

  async setSleepAfter(machineId: MachineId, sleepAfterMinutes: number) {
    const { store } = this.deps
    const row = await store.cloudMachines.get(machineId)
    if (!row) throw new CloudMachineRefusal('target-not-found', CLOUD_MACHINE_UNKNOWN)
    if (row.powerDesired === 'deleted')
      throw new CloudMachineRefusal('conflict', CLOUD_MACHINE_DELETED)
    if (row.sleepAfterMinutes !== sleepAfterMinutes) {
      await store.cloudMachines.setSleepAfter(
        machineId,
        CloudSleepAfterMinutes.parse(sleepAfterMinutes),
      )
      await store.settings.advanceCloudSleepRevision(machineId)
      await nudgeMachine(store, machineId, MACHINE_SETTINGS_NUDGE)
    }
    return { machineId, sleepAfterMinutes }
  }

  /** Admission and cancellation take the same workspace lock. A stale
   * button must never delete a machine that has started in the meantime. */
  async cancelStart(machineId: MachineId, sessionId: SessionId | undefined, writer: StartsWriter) {
    const { store } = this.deps
    const row = await store.cloudMachines.get(machineId)
    if (!row?.capacityWait || row.purpose !== 'sandbox')
      throw new CloudMachineRefusal('conflict', 'This sandbox is no longer waiting.')
    await writer.commit({
      write: async (scope) => {
        const refused = await withdrawStart(store, scope, row, sessionId, this.deps.now())
        if (refused) throw new CloudMachineRefusal('conflict', refused)
      },
    })
    return { machineId }
  }

  /**
   * `cloud.retry`: a failed cloud machine is asked for again, in the caller's transaction. One that
   * never enrolled is made again under the same machine id, and the starts that failed with it
   * start again; one that ran before is woken.
   */
  async retry(
    machineId: MachineId,
    plan: CloudMachinePlan,
    writer: StartsWriter,
  ): Promise<{ machineId: MachineId; generation: number }> {
    const { store } = this.deps
    const row = await store.cloudMachines.get(machineId)
    if (row === undefined) throw new CloudMachineRefusal('target-not-found', CLOUD_MACHINE_UNKNOWN)
    if (row.powerDesired === 'deleted')
      throw new CloudMachineRefusal('conflict', CLOUD_MACHINE_DELETED)
    if (row.powerObserved !== 'failed')
      throw new CloudMachineRefusal('conflict', CLOUD_MACHINE_NOT_FAILED)
    if (!(await store.machines.awaitsEnrollment(machineId)))
      return await this.setPower(machineId, 'awake', plan)
    if (!plan.capabilities.enabled)
      throw new CloudMachineRefusal('unauthorized', CLOUD_MACHINES_UNAVAILABLE)
    const generation = await store.cloudMachines.setDesired(machineId, 'awake', row.generation)
    if (generation === undefined) throw new Error(`cloud machine ${machineId}: generation moved`)
    const now = this.deps.now()
    await store.cloudMachines.observe(machineId, {
      powerObserved: 'provisioning',
      observedAt: new Date(now).toISOString(),
      failureCode: null,
      failureReason: null,
    })
    await queueStart(store, 'create', machineId, generation)
    await restartSandboxStarts(store, machineId, writer, now)
    return { machineId, generation }
  }

  /**
   * Ask for `desired` on a cloud machine of this workspace, in the caller's transaction: a new
   * generation and its job. Waking needs the plan's cloud machines; sleeping and deleting do not,
   * so a workspace whose plan lost them can still stop paying.
   */
  async setPower(
    machineId: MachineId,
    desired: CloudMachinePowerDesired,
    plan: CloudMachinePlan,
    /** A delete that waits for no save of its work (POD-9333): a person said so. */
    withoutSaving = false,
  ): Promise<{ machineId: MachineId; generation: number }> {
    const { store } = this.deps
    if (desired === 'deleted' && withoutSaving)
      await store.cloudMachines.setEnd(machineId, { deleteUnsaved: true })
    const row = await store.cloudMachines.get(machineId)
    const machine = row === undefined ? undefined : await store.machines.getMachine(machineId)
    if (row === undefined || machine === undefined) {
      throw new CloudMachineRefusal('target-not-found', CLOUD_MACHINE_UNKNOWN)
    }
    if (row.powerDesired === 'deleted') {
      // Asked again without a save while it waits for one: a new generation, and no wait.
      if (desired === 'deleted' && !(withoutSaving && savingBeforeDelete(row)))
        return { machineId, generation: row.generation }
      if (desired !== 'deleted') throw new CloudMachineRefusal('conflict', CLOUD_MACHINE_DELETED)
    }
    if (desired === 'awake' && !plan.capabilities.enabled) {
      throw new CloudMachineRefusal('unauthorized', CLOUD_MACHINES_UNAVAILABLE)
    }
    if (desired === 'awake') {
      const refusal = wakeRefusal(row, plan.cloudLimits)
      if (refusal) throw new CloudMachineRefusal('conflict', refusal)
      return { machineId, generation: await wantAwake(store, row) }
    }
    if (
      desired === 'asleep' &&
      row.capacityWait?.kind === 'wake' &&
      row.powerObserved === 'asleep'
    ) {
      const generation = await store.cloudMachines.setDesired(machineId, 'asleep', row.generation)
      if (!generation) throw new Error('Cloud machine generation moved during sleep')
      await advanceQueue(store)
      return { machineId, generation }
    }
    if (desired === 'asleep' && (stopping(row) || row.powerObserved === 'asleep'))
      return { machineId, generation: row.generation }
    const generation = await store.cloudMachines.setDesired(machineId, desired, row.generation)
    // The row was read in this transaction, under the workspace write lock: nothing moved it.
    if (generation === undefined) throw new Error(`cloud machine ${machineId}: generation moved`)
    await scheduleCloudMachineJob(store, JOB_OF[desired], machineId, generation)
    return { machineId, generation }
  }
}
