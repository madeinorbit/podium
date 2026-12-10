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
import { userCommandPrincipal } from '../../command-principal'
import {
  checkMachineUse,
  checkMachineVerb,
  type MachineOwnershipIndex,
  ownershipSnapshotFromMachines,
} from '../../machine-access'
import type { SessionStore } from '../../store'
import type { MayAskInput } from './kinds'
import type { LinkHolderPipe } from './pipe'
import { MachineQueryService } from './service'

/** The workspace's machines and their grants, as stored: one decision's ownership. */
async function storedOwnership(store: SessionStore): Promise<MachineOwnershipIndex> {
  return await ownershipSnapshotFromMachines({
    ownershipRows: async () =>
      (await store.machines.listMachines()).map((machine) => ({
        id: machine.id,
        name: machine.name,
        revokedAt: machine.revokedAt,
        daemonAssigned: machine.serviceAssignment.agentExecution,
        // Read by a system principal's check only; a member's `use` is a grant fact.
        daemonAvailable: false,
      })),
    grantsForMachine: async (machineId) => await store.grants.loadForResource('machine', machineId),
    grantsForMachines: async (machineIds) =>
      await store.grants.listForResources('machine', machineIds),
  })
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
 * The machine query service of a process with no live composition of `store`'s workspace that
 * serves a member's ask: no link here, member access from stored facts, every ask relayed.
 */
export function memberMachineQueriesFromStore(
  store: SessionStore,
  relay:
    | { readonly holder: string; readonly pipe: Pick<LinkHolderPipe, 'call' | 'privateTo'> }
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
        : { holder: relay.holder, workspaceId: store.workspaceId, pipe: relay.pipe },
    secretLinkUnsafe: async () => 'This server process holds no link to the machine.',
    access: {
      machines: storedMachines(store),
      mayUseMachine: async (member, machineId) =>
        await memberMay(
          store,
          member,
          (principal, ownership) => checkMachineUse(principal, machineId, ownership) === undefined,
        ),
    },
    mayManageMachine: async (member, machineId) =>
      await memberMay(
        store,
        member,
        (principal, ownership) =>
          checkMachineVerb(principal, machineId, ownership, 'manage') === undefined,
      ),
  })
}
