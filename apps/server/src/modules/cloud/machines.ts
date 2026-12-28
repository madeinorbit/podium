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
  type CloudMachinePowerDesired,
  type CloudMachineSize,
  type MachineId,
  type UserId,
} from '@podium/model'
import type { WorkspaceLimitsOf } from '../../plan-limits'
import type { SessionStore } from '../../store'
import { type MachineLimit, requireMachineRoom } from '../machines/machine-limit'
import {
  type CloudLifecycleKind,
  scheduleCloudMachineJob,
  scheduleCloudReconcile,
} from './jobs-refs'

/** One answer for a machine that is not a cloud machine of this workspace, whatever the cause. */
export const CLOUD_MACHINE_UNKNOWN = 'unknown cloud machine'

export const CLOUD_MACHINES_UNAVAILABLE = 'Cloud machines are not available in this workspace.'

export const CLOUD_MACHINE_DELETED = 'This cloud machine is deleted.'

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
  readonly sizes: readonly CloudMachineSize[]
}

/** The plan's answers, read before the transaction. */
export interface CloudMachinePlan {
  readonly capabilities: CloudMachineCapabilities
  readonly machineLimit: MachineLimit | undefined
}

export interface CloudMachineServiceDeps {
  readonly store: SessionStore
  /** Whether this server has a control plane (`CloudRuntimeProvider.configured`). */
  readonly cloudConfigured: boolean
  /** The workspace's plan; absent: no plan, and no cloud machines. */
  readonly workspaceLimits?: WorkspaceLimitsOf | undefined
  readonly now: () => number
}

/** The job that carries out a wish. */
const JOB_OF: Record<CloudMachinePowerDesired, CloudLifecycleKind> = {
  awake: 'wake',
  asleep: 'sleep',
  deleted: 'delete',
}

export class CloudMachineService {
  constructor(private readonly deps: CloudMachineServiceDeps) {}

  /**
   * Whether this workspace may have cloud machines: a control plane is configured AND the plan
   * names cloud machines (design 5.10). No call to the control plane.
   */
  async capabilities(): Promise<CloudMachineCapabilities> {
    return (await this.plan()).capabilities
  }

  /** The plan's answers; call it before the command's transaction opens. */
  async plan(): Promise<CloudMachinePlan> {
    const limits = this.deps.cloudConfigured ? await this.deps.workspaceLimits?.() : undefined
    const cloud = limits?.cloudMachines
    return {
      capabilities:
        cloud === undefined ? { enabled: false, sizes: [] } : { enabled: true, sizes: cloud.sizes },
      machineLimit:
        limits?.machines === undefined
          ? undefined
          : {
              allowed: limits.machines,
              ...(limits.upgradeUrl === undefined ? {} : { upgradeUrl: limits.upgradeUrl }),
            },
    }
  }

  /** A new cloud machine of `caller`'s, in the caller's transaction. Answers its machine id. */
  async createMachine(
    caller: UserId,
    input: { readonly name: string; readonly size: CloudMachineSize },
    plan: CloudMachinePlan,
  ): Promise<{ machineId: MachineId }> {
    if (!plan.capabilities.enabled) {
      throw new CloudMachineRefusal('unauthorized', CLOUD_MACHINES_UNAVAILABLE)
    }
    const { store } = this.deps
    await requireMachineRoom({ deps: { store } }, plan.machineLimit)
    const machineId = asMachineId(randomUUID())
    const createdAt = new Date(this.deps.now()).toISOString()
    const enrolled = await store.machines.enrollMachine({
      id: machineId,
      name: input.name,
      hostname: '',
      tokenHash: '',
      credentialKind: 'pending',
      ownerUserId: caller,
      podiumManaged: true,
      assignment: { server: false, agentExecution: true },
      assignmentEvidence: { version: 1, source: 'cloud-create', requestId: machineId },
    })
    if (!enrolled) throw new Error(`cloud machine ${machineId}: its id is already registered`)
    await store.cloudMachines.insert({
      machineId,
      madeForIssueId: null,
      purpose: 'machine',
      provider: null,
      size: input.size,
      createdByUserId: caller,
      createdAt,
    })
    await scheduleCloudMachineJob(store, 'create', machineId, 1)
    await scheduleCloudReconcile(store)
    return { machineId }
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
  ): Promise<{ machineId: MachineId; generation: number }> {
    const { store } = this.deps
    const row = await store.cloudMachines.get(machineId)
    const machine = row === undefined ? undefined : await store.machines.getMachine(machineId)
    if (row === undefined || machine === undefined) {
      throw new CloudMachineRefusal('target-not-found', CLOUD_MACHINE_UNKNOWN)
    }
    if (row.powerDesired === 'deleted') {
      if (desired === 'deleted') return { machineId, generation: row.generation }
      throw new CloudMachineRefusal('conflict', CLOUD_MACHINE_DELETED)
    }
    if (desired === 'awake' && !plan.capabilities.enabled) {
      throw new CloudMachineRefusal('unauthorized', CLOUD_MACHINES_UNAVAILABLE)
    }
    const generation = await store.cloudMachines.setDesired(machineId, desired, row.generation)
    // The row was read in this transaction, under the workspace write lock: nothing moved it.
    if (generation === undefined) throw new Error(`cloud machine ${machineId}: generation moved`)
    await scheduleCloudMachineJob(store, JOB_OF[desired], machineId, generation)
    return { machineId, generation }
  }
}
