/**
 * The reclaim inventory service the host family's command and the live
 * `machine.processes` topic reader both call.
 *
 * Server-originated work calls its service directly rather than reaching a
 * command table or a transport (front-door's system-principal rule). Keeping
 * the work here means the command handler and the topic reader cannot drift,
 * and the joined table stays inside the family.
 */

import type { HOST_CONTRACTS } from '@podium/commands'
import type { z } from 'zod'
import type { ApiServices } from '../../api-services'

/** Exactly what the host family reaches, named. */
export interface HostState {
  readonly hosts: ApiServices['hosts']
  readonly issues: ApiServices['issues']
}

export type HostHandler<In, Out> = (state: HostState, input: In) => Out

export type ReclaimInventoryInput = z.infer<(typeof HOST_CONTRACTS)['reclaimInventory']['input']>

export async function reclaimInventory(state: HostState, input?: ReclaimInventoryInput) {
  const machineId = input?.machineId
  const inventory = await state.issues.gitWorkflow.listReclaimableWorktrees(Date.now(), machineId)
  const estimate = await state.hosts.reclaimDiskEstimate(
    inventory.allWorktreePaths,
    inventory.reclaimableDiskPaths,
    machineId,
  )
  const {
    allWorktreePaths: _allWorktreePaths,
    reclaimableDiskPaths: _reclaimableDiskPaths,
    ...publicInventory
  } = inventory
  return { ...publicInventory, estimate }
}
