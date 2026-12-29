/**
 * A MEMBER'S MACHINE QUERY IN A PROCESS WITHOUT A LIVE COMPOSITION (POD-8102): an `api` process
 * serves `machineQueries.ask` with no registry. The access a kind's `mayAsk` reads comes from
 * stored facts only (the `machines` and `grants` rows, and `machine_links` for presence), and the
 * question goes to the link holder over the pipe (POD-8030), as a job's does.
 *
 * What a live process knows and this one does not: whether the daemon's agent execution plane is
 * up right now and what it reported in this connection. A kind that needs those learns them from
 * the machine's answer, which the link holder relays.
 */
import type { MachineId, UserId } from '@podium/model'
import {
  type HandoffMachine,
  type MachineRejection,
  type MachineRequirement,
  machineRejection,
} from '@podium/model'
import { TRPCError } from '@trpc/server'
import { userCommandPrincipal } from '../../command-principal'
import {
  type AsyncMachineRowSource,
  checkMachineUse,
  checkMachineVerb,
  type MachineAccessFailure,
  type MachineOwnershipIndex,
  ownershipSnapshotFromMachines,
} from '../../machine-access'
import type { SessionStore } from '../../store'
import type { MayAskInput } from './kinds'
import type { LinkHolderPipe, RelayHandler } from './pipe'
import { MachineQueryService } from './service'

/**
 * THE WORKSPACE'S MACHINES AND THEIR GRANTS, AS STORED (POD-8091): the machine rows and the grant
 * edges an access decision reads, with no connection state. `daemonAvailable` is left out: only a
 * system principal's check reads it (`machineVerbsFor`), and a member's `use` is a grant fact.
 * The default machine is the first enrolled one with agent execution assigned and a link row: two
 * reads, as `MachinesService.defaultMachine` decides it with its own sockets.
 */
export function storedMachineRows(
  store: Pick<SessionStore, 'machines' | 'grants' | 'machineLinks'>,
): AsyncMachineRowSource & { defaultMachine(): Promise<MachineId> } {
  return {
    ownershipRows: async () =>
      (await store.machines.listMachines()).map((machine) => ({
        id: machine.id,
        name: machine.name,
        revokedAt: machine.revokedAt,
        daemonAssigned: machine.serviceAssignment.agentExecution,
      })),
    grantsForMachine: async (machineId) => await store.grants.loadForResource('machine', machineId),
    grantsForMachines: async (machineIds) =>
      await store.grants.listForResources('machine', machineIds),
    defaultMachine: async () => {
      const linked = new Set<string>(await store.machineLinks.machineIds())
      const target = (await store.machines.listMachines()).find(
        (machine) =>
          !machine.revokedAt && machine.serviceAssignment.agentExecution && linked.has(machine.id),
      )
      if (target) return target.id
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'no assigned and available daemon',
      })
    },
  }
}

/** The workspace's machines and their grants, as stored: one decision's ownership. */
async function storedOwnership(store: SessionStore): Promise<MachineOwnershipIndex> {
  return await ownershipSnapshotFromMachines(storedMachineRows(store))
}

/** The machines a kind's `mayAsk` reads, from the stored row; presence from `machine_links`. */
function storedMachines(store: SessionStore): MayAskInput['machines'] {
  return {
    machineName: async (id: string) => (await store.machines.getMachine(id))?.name ?? id,
    capabilityRejection: async (
      machineId: MachineId,
      requirement: MachineRequirement,
    ): Promise<MachineRejection | undefined> => {
      const row = await store.machines.getMachine(machineId)
      if (!row) return 'no-daemon'
      const online = !row.revokedAt && (await store.machineLinks.of(machineId)) !== undefined
      const machine = {
        id: row.id,
        name: row.name,
        online,
        revokedAt: row.revokedAt,
        supersededBy: row.supersededBy ?? null,
        components: row.components ?? [],
        serviceAssignment: row.serviceAssignment,
        availability: { daemon: online },
        ...(row.serviceReport ? { services: row.serviceReport } : {}),
        ...(row.inventory ? { inventory: row.inventory } : {}),
      } as unknown as HandoffMachine
      return machineRejection(machine, requirement)
    },
  }
}

async function memberMay(
  store: SessionStore,
  member: UserId,
  check: (
    principal: ReturnType<typeof userCommandPrincipal>,
    ownership: MachineOwnershipIndex,
  ) => boolean,
): Promise<boolean> {
  const user = await store.users.get(member)
  if (!user || user.disabledAt) return false
  return check(
    userCommandPrincipal(store.workspaceId, member, user.role),
    await storedOwnership(store),
  )
}

/**
 * Why `member` may not use `machineId` now, from stored rows only; `undefined` when it may.
 * `absent` is a machine that does not exist or that the member cannot see, with one answer
 * for both; a member who is gone or disabled may use nothing (`unauthorized`).
 */
export async function memberMachineUseFailure(
  store: SessionStore,
  member: UserId,
  machineId: MachineId,
): Promise<MachineAccessFailure | undefined> {
  let failure: MachineAccessFailure | undefined = 'unauthorized'
  await memberMay(store, member, (principal, ownership) => {
    failure = checkMachineUse(principal, machineId, ownership)
    return failure === undefined
  })
  return failure
}

/** Whether `member` may use `machineId` now, from stored rows only: any process, any role. */
export async function memberMayUseMachine(
  store: SessionStore,
  member: UserId,
  machineId: MachineId,
): Promise<boolean> {
  return await memberMay(
    store,
    member,
    (principal, ownership) => checkMachineUse(principal, machineId, ownership) === undefined,
  )
}

/** Whether `member` may manage `machineId` now, from stored rows only. */
export async function memberMayManageMachine(
  store: SessionStore,
  member: UserId,
  machineId: MachineId,
): Promise<boolean> {
  return await memberMay(
    store,
    member,
    (principal, ownership) =>
      checkMachineVerb(principal, machineId, ownership, 'manage') === undefined,
  )
}

/**
 * The machine query service of a member's ask, in every process (POD-8102, POD-8190): no link
 * here, member access from stored facts, every ask relayed. In a process with the `machine` role
 * an ask of a machine this process holds goes to its own link-holder answer (`relay.here`).
 */
export function memberMachineQueriesFromStore(
  store: SessionStore,
  relay:
    | {
        readonly holder: string
        readonly pipe: Pick<LinkHolderPipe, 'call' | 'privateTo'>
        /** This process's own link-holder answer, with the `machine` role (POD-8190). */
        readonly here?: RelayHandler | undefined
      }
    | undefined,
): MachineQueryService {
  return new MachineQueryService({
    link: () => undefined,
    linkSupports: () => false,
    send: () => false,
    links: store.machineLinks,
    store,
    relay:
      relay === undefined
        ? undefined
        : {
            holder: relay.holder,
            workspaceId: store.workspaceId,
            pipe: relay.pipe,
            ...(relay.here === undefined ? {} : { here: relay.here }),
          },
    secretLinkUnsafe: async () => 'This server process holds no link to the machine.',
    access: {
      machines: storedMachines(store),
      mayUseMachine: async (member, machineId) =>
        await memberMayUseMachine(store, member, machineId),
    },
    mayManageMachine: async (member, machineId) =>
      await memberMayManageMachine(store, member, machineId),
  })
}
