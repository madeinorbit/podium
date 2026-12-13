/** Worktree requests check durable machine grants; an offline machine still accepts intent. */
import type { MachineId } from '@podium/model'
import type { SyncSubmitRefusal } from '@podium/protocol'
import { type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import {
  checkMachineUse,
  machineAccessMessage,
  ownershipSnapshotFromMachines,
} from '../../machine-access'
import type { SessionStore } from '../../store'

export async function worktreeMachineUseRefusal(
  store: SessionStore,
  machineId: MachineId | null | undefined,
  principal: CommandPrincipal,
): Promise<SyncSubmitRefusal | undefined> {
  if (principal.kind === 'system') return undefined
  if (onBehalfOfUser(principal) === null)
    return {
      kind: 'unauthorized',
      message: 'no-accountable-member: The request needs an accountable member.',
    }
  if (!machineId) return undefined
  const row = await store.machines.getMachine(machineId)
  const ownership = await ownershipSnapshotFromMachines({
    ownershipRows: () => (row ? [{ id: row.id, name: row.name, revokedAt: row.revokedAt }] : []),
    grantsForMachine: (id) => store.grants.loadForResource('machine', id),
  })
  const failure = checkMachineUse(principal, machineId, ownership)
  if (failure === undefined) return undefined
  return {
    kind: failure === 'absent' ? 'target-not-found' : 'unauthorized',
    message: machineAccessMessage(failure, machineId, row?.name),
  }
}
