/**
 * THE UPDATE READS — `checkSpace`, `proposal` and `fleet` from the query table.
 *
 * A table rather than read contracts: a `visibility` class describes what a
 * command WRITES and a read writes nothing. Authorization stays in the handlers:
 * the space preview scopes machines to what the caller may see, the proposal is
 * admin-only (a non-admin sees absence), and the fleet/server-only checks keep
 * their existing words.
 */

import { z } from 'zod'
import {
  canSeeMachine,
  machineUseDecision,
  ownershipSnapshotFromMachines,
} from '../../machine-access'
import type { FamilyState } from '../derived-family'
import { defineQuery } from '../query-table'
import {
  assertServerUpdatesHere,
  releaseProposalFor,
  serverPlacementOf,
  updateFleet,
  updateRolloutOf,
} from './handlers'
import { readUpdateSpacePreview } from './space-preview'

const q = defineQuery<FamilyState>()
const noInput = z.object({}).passthrough().optional()

export const UPDATE_QUERIES = {
  /** Separate informational request. Never called by start/retry. */
  checkSpace: q(
    z
      .object({
        scope: z.enum(['operation', 'all']).optional(),
        expectedVersion: z.string().max(4096).optional(),
      })
      .optional(),
    async (state, input) => {
      // The space check asks each machine's supervisor, a link only the self-hosted server's
      // own process holds: a hosted one refuses, as the rollout does (POD-8408).
      const rollout = updateRolloutOf(state)
      const rows = await state.store.machines.listMachines()
      // Reuse the directory read: one grouped grant read supplies this call's
      // existing SEE/USE policy, without querying separately for each machine.
      const ownership = await ownershipSnapshotFromMachines({
        ownershipRows: () => rows,
        grantsForMachines: (ids) => state.store.grants.listForResources('machine', ids),
      })
      return readUpdateSpacePreview(
        {
          machines: async () => rows,
          // Keep the real host in the directory for operation-channel selection;
          // invisible machines are removed before any supervisor is probed.
          canSee: (id) => canSeeMachine(state.principal, id, ownership),
          target: (channel) => rollout.updates.target(channel),
          fleetChannel: await rollout.updates.fleetDefaultChannel(),
          placement: serverPlacementOf(state),
          check: async (machineId, target, fingerprint) => {
            const estimate = await rollout.machines.checkUpdateSpace(machineId, target, fingerprint)
            if (machineUseDecision(state.principal, machineId, ownership) === 'granted')
              return estimate
            // SEE includes update health, not inventory paths, even for admins.
            // Keep the required wire field schema-valid with public volume labels;
            // freeform supervisor reasons can contain paths and stay private too.
            return {
              status: estimate.status,
              checkedAt: estimate.checkedAt,
              volumes: estimate.volumes.map((volume, index) => ({
                ...volume,
                path: `Volume ${index + 1}`,
              })),
            }
          },
        },
        input,
      )
    },
  ),
  /** Read policy: a non-admin sees absence, not a control they cannot use. */
  proposal: q(noInput, async (state) => await releaseProposalFor(state)),
  /** The fleet read model used by the dialog and Settings. */
  fleet: q(noInput, async (state) => {
    assertServerUpdatesHere(state)
    return await updateFleet(state)
  }),
} as const
