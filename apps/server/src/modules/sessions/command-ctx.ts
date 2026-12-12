/**
 * A principal's machines, as the fleet view and the spawn surface read them: the listing from
 * rows, with each machine's `use` decision attached. The session command context of the machine
 * process (`live/session-command-ctx.ts`) builds on it.
 */

import type { MachineId, MachineUseDecision } from '@podium/model'
import type { CommandPrincipal } from '../../command-principal'
import {
  type AsyncMachineRowSource,
  canManageMachineCustody,
  canSeeMachine,
  isMachineOwner,
  type MachineOwnershipIndex,
  machineUseDecision,
  machineVerbsFor,
  ownershipSnapshotFromMachines,
} from '../../machine-access'
import type { MachineReads } from '../machines/machine-reads'
import type { MachineListing } from '../machines/service'

/** What a principal's machine list reads: the listing and the ownership rows. */
export type MachineListSource = Pick<MachineReads, 'listMachines'> & AsyncMachineRowSource

/**
 * The same projection, for a principal that is already resolved.
 *
 * Exported because the capability-taking wrapper (`visibleMachinesFor`) cannot express a second
 * human before POD-1075 lands accounts — every capability resolves to the one
 * account — so it is the only way to TEST the scoping rather than merely ship
 * it. The router uses the wrapper; the wrapper is one line over this.
 */
export async function machinesForPrincipal(
  modules: { readonly machines: MachineListSource },
  principal: CommandPrincipal,
  ownership?: MachineOwnershipIndex,
): Promise<MachineListing[]> {
  const resolvedOwnership = ownership ?? (await ownershipSnapshotFromMachines(modules.machines))
  return (
    await modules.machines.listMachines(
      (machineId) => machineUseDecision(principal, machineId, resolvedOwnership),
      // Ownership stays a fact; custody permission is projected separately below.
      (machineId) => isMachineOwner(principal, machineId, resolvedOwnership),
    )
  )
    .filter((machine) => canSeeMachine(principal, machine.id, resolvedOwnership))
    .map((machine) => {
      const unowned = resolvedOwnership.rowFor(machine.id)?.owner === null
      // SEE includes identity, liveness, assignment and update/transport health.
      // Inventory (paths/provider identities) and harness installation history
      // require USE even when the viewer is an admin with MANAGE.
      const { inventory, harnessVersions, ...visible } = machine
      return {
        ...visible,
        ...(machine.use === 'granted' ? { inventory, harnessVersions } : {}),
        supersedable:
          !machine.supersededBy &&
          principal.kind !== 'system' &&
          principal.capability.role === 'admin' &&
          machineVerbsFor(principal, machine.id, resolvedOwnership).has('manage'),
        transferable:
          !machine.revokedAt && canManageMachineCustody(principal, machine.id, resolvedOwnership),
        unowned,
        adoptable:
          unowned &&
          principal.kind !== 'system' &&
          principal.capability.role === 'admin' &&
          machineVerbsFor(principal, machine.id, resolvedOwnership).has('manage'),
      }
    })
}

/** One registered checkout, as the fleet view reports it. */
export interface FleetRepoRow {
  machineId: MachineId
  path: string
}

/**
 * The join itself, over an ALREADY-PROJECTED machine list.
 *
 * Split out from {@link fleetViewFor} so the rule can be tested against a list
 * containing all three cases at once — usable, see-only, invisible — which is the
 * only way to watch it REFUSE. Given a projection that already dropped the
 * invisible machines, a filter that merely echoed its input would look correct
 * against a one-machine fixture and would be a no-op disclosure bug against a
 * real fleet.
 */
export function usableRepos(
  machines: { id: MachineId; use?: MachineUseDecision }[],
  allRepos: FleetRepoRow[],
): FleetRepoRow[] {
  const usable = new Set(
    machines.filter((machine) => machine.use === 'granted').map((machine) => machine.id),
  )
  return allRepos
    .filter((repo) => usable.has(repo.machineId))
    .map((repo) => ({ machineId: repo.machineId, path: repo.path }))
}
