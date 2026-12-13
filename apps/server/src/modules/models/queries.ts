/** The saved per-machine model catalog; explicit checks use machine.refresh and values arrive only as reports. */
import { MachineIdField } from '@podium/model'
import { z } from 'zod'
import type { FamilyState } from '../derived-family'
import { defineQuery } from '../query-table'

const query = defineQuery<FamilyState>()
const catalogInput = z.object({ machineId: MachineIdField.optional() }).optional()

export const MODEL_QUERIES = {
  catalog: query(
    catalogInput,
    async (state, input) =>
      await state.services.settings.getModelCatalog(
        input?.machineId ?? (await state.services.machines.defaultMachine()),
      ),
  ),
} as const
