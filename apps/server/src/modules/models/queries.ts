/** The saved per-machine model catalog; explicit checks use machine.refresh and values arrive only as reports. */
import { MachineIdField } from '@podium/model'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import { canSeeMachine, ownershipSnapshotFromMachines } from '../../machine-access'
import type { FamilyState } from '../derived-family'
import { defineQuery } from '../query-table'

const query = defineQuery<FamilyState>()
const catalogInput = z.object({ machineId: MachineIdField.optional() }).optional()

export const MODEL_QUERIES = {
  catalog: query(catalogInput, async (state, input) => {
    const machineId = input?.machineId ?? (await state.services.machines.defaultMachine())
    const ownership = await ownershipSnapshotFromMachines(state.services.machines)
    if (!canSeeMachine(state.principal, machineId, ownership)) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'machine not found' })
    }
    return await state.services.settings.getModelCatalog(machineId)
  }),
} as const
