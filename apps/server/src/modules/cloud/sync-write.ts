/**
 * THE CLOUD MACHINE COMMANDS ON THE SYNC WRITE ENTRY POINT (POD-8516; design record
 * docs/design/cloud-machines.md 5.4).
 *
 * `cloud.createMachine`, `cloud.sleep`, `cloud.wake` and `cloud.delete` write rows and schedule
 * a job in the command's unit of work (`machines.ts`); none calls the control plane.
 *
 * THE TARGET CHECK, before the unit of work:
 * - `createMachine` is any signed-in member's, as adding a machine is: a person signed in as
 *   themselves (never an agent, never the system) whose account holds the member floor;
 * - `sleep`, `wake` and `delete` need `manage` on the named machine, from the stored grants and
 *   custody (the fleet gate's verb check). A machine that is not a cloud machine of THIS
 *   workspace, another workspace's included, answers exactly like an unknown one: one refusal,
 *   so the id space tells nothing. So does a cloud machine whose delete finished.
 *
 * The plan is read in the target check too (a query to another database on a hosted server, which
 * the workspace write lock must not wait on), and handed to the handler for the same command.
 */
import { CLOUD_MACHINE_CONTRACTS } from '@podium/commands'
import {
  asMachineId,
  type CloudMachinePowerDesired,
  type UserId,
  type UserRole,
} from '@podium/model'
import { type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import type { SessionStore } from '../../store'
import { fleetAuthzDepsFromRows, machineRefusal, roleSatisfiesFloor } from '../fleet/authz'
import { SyncWriteRefused } from '../sync-write/entry'
import {
  NO_TARGET,
  refuseTarget,
  type SyncWriteRegistry,
  type SyncWriteTarget,
} from '../sync-write/registry'
import {
  CLOUD_MACHINE_UNKNOWN,
  type CloudMachinePlan,
  CloudMachineRefusal,
  type CloudMachineService,
} from './machines'

export interface CloudSyncDeps {
  /** The workspace's cloud machine service (`ApiServices.cloudMachines`). */
  cloudMachines(): CloudMachineService
  store(): SessionStore
  roleOf(user: UserId): Promise<UserRole | undefined>
}

const UNKNOWN = refuseTarget({ kind: 'target-not-found', message: CLOUD_MACHINE_UNKNOWN })

const MEMBER_ONLY = refuseTarget({
  kind: 'unauthorized',
  message: 'Only a signed-in member can create a cloud machine.',
})

/** The person behind the call, signed in as themselves: never an agent or the system. */
const personOf = (principal: CommandPrincipal): UserId | undefined =>
  principal.kind === 'user' ? principal.user : undefined

/** The service's refusals as the entry point's. */
async function refusing<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof CloudMachineRefusal) {
      throw new SyncWriteRefused({ kind: error.kind, message: error.message }, { cause: error })
    }
    throw error
  }
}

export function registerCloudMachineCommands(
  registry: SyncWriteRegistry,
  deps: CloudSyncDeps,
): void {
  // One parsed command's plan, held only until that command is gone.
  const plans = new WeakMap<object, CloudMachinePlan>()
  const planOf = async (input: object): Promise<CloudMachinePlan> => {
    const known = plans.get(input)
    if (known !== undefined) return known
    const plan = await deps.cloudMachines().plan()
    plans.set(input, plan)
    return plan
  }

  /** `manage` on a cloud machine of this workspace, or the one unknown answer. */
  const powerTarget = async (
    input: { machineId: string },
    principal: CommandPrincipal,
    readPlan = true,
  ): Promise<SyncWriteTarget> => {
    const machineId = asMachineId(input.machineId)
    const store = deps.store()
    if ((await store.cloudMachines.get(machineId)) === undefined) return UNKNOWN
    // A deleted machine is gone from the workspace (revoked, its edges removed): unknown too.
    const machine = await store.machines.getMachine(machineId)
    if (machine === undefined || machine.revokedAt) return UNKNOWN
    const user = onBehalfOfUser(principal)
    const role = user === null ? undefined : await deps.roleOf(user)
    if (principal.kind !== 'system' && !roleSatisfiesFloor(role, 'member')) return UNKNOWN
    const authz = await fleetAuthzDepsFromRows(store, principal, role)
    const refusal = await machineRefusal(machineId, 'manage', authz)
    if (refusal === undefined) {
      if (readPlan) await planOf(input)
      return NO_TARGET
    }
    return refusal.code === 'NOT_FOUND'
      ? UNKNOWN
      : refuseTarget({ kind: 'unauthorized', message: refusal.message })
  }

  registry.register({
    contract: CLOUD_MACHINE_CONTRACTS.createMachine,
    target: async (input, { principal }) => {
      const user = personOf(principal)
      if (user === undefined || !roleSatisfiesFloor(await deps.roleOf(user), 'member')) {
        return MEMBER_ONLY
      }
      await planOf(input)
      return NO_TARGET
    },
    handle: async (ctx, input) => {
      const user = personOf(ctx.principal)
      if (user === undefined) throw new SyncWriteRefused(MEMBER_ONLY.syncWriteRefused)
      return await refusing(
        async () => await deps.cloudMachines().createMachine(user, input, await planOf(input)),
      )
    },
  })

  const power = (
    contract: typeof CLOUD_MACHINE_CONTRACTS.sleep | typeof CLOUD_MACHINE_CONTRACTS.wake,
    desired: CloudMachinePowerDesired,
  ) =>
    registry.register({
      contract,
      target: async (input, { principal }) => await powerTarget(input, principal),
      handle: async (_ctx, input) =>
        await refusing(
          async () =>
            await deps
              .cloudMachines()
              .setPower(asMachineId(input.machineId), desired, await planOf(input)),
        ),
    })
  registry.register({
    contract: CLOUD_MACHINE_CONTRACTS.setSleepAfter,
    target: async (input, { principal }) => await powerTarget(input, principal),
    handle: async (_ctx, input) =>
      await refusing(
        async () =>
          await deps.cloudMachines().setSleepAfter(input.machineId, input.sleepAfterMinutes),
      ),
  })
  power(CLOUD_MACHINE_CONTRACTS.sleep, 'asleep')
  power(CLOUD_MACHINE_CONTRACTS.wake, 'awake')
  registry.register({
    contract: CLOUD_MACHINE_CONTRACTS.delete,
    target: async (input, { principal }) => await powerTarget(input, principal),
    handle: async (_ctx, input) =>
      await refusing(
        async () =>
          await deps
            .cloudMachines()
            .setPower(
              asMachineId(input.machineId),
              'deleted',
              await planOf(input),
              input.withoutSaving,
            ),
      ),
  })

  registry.register({
    contract: CLOUD_MACHINE_CONTRACTS.cancelStart,
    // A plan outage must not strand someone in the queue.
    target: async (input, { principal }) => await powerTarget(input, principal, false),
    handle: async (ctx, input) =>
      await refusing(
        async () =>
          await deps.cloudMachines().cancelStart(input.machineId, input.sessionId, ctx.ledger),
      ),
  })

  registry.register({
    contract: CLOUD_MACHINE_CONTRACTS.retry,
    target: async (input, { principal }) => await powerTarget(input, principal),
    handle: async (ctx, input) =>
      await refusing(
        async () =>
          await deps
            .cloudMachines()
            .retry(asMachineId(input.machineId), await planOf(input), ctx.ledger),
      ),
  })
}
