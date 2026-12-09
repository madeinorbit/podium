/** The saved per-machine model catalog; a forced live probe is a machine query. */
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
      await state.modules.settings.getModelCatalog(
        input?.machineId ?? (await state.modules.machines.defaultMachine()),
      ),
  ),
} as const
