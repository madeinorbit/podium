import { z } from 'zod'
import { MachineIdField } from '../ids'

/** One selectable model, including authoritative effort choices when known. */
export const ModelChoiceWire = z.object({
  value: z.string(),
  label: z.string(),
  efforts: z.array(z.string()).optional(),
})
export type ModelChoiceWire = z.infer<typeof ModelChoiceWire>

/** Whole model lists observed on a machine and in its sign-in homes. */
export const MachineModelLists = z.object({
  byAgent: z.record(z.string(), z.array(ModelChoiceWire)),
  byHome: z.record(z.string(), z.record(z.string(), z.array(ModelChoiceWire))).optional(),
})
export type MachineModelLists = z.infer<typeof MachineModelLists>

/** The last model list the machine reported, saved and synced at USE access. */
export const MachineModelCatalog = MachineModelLists.extend({
  machineId: MachineIdField,
  fetchedAt: z.number(),
  version: z.number().optional(),
})
export type MachineModelCatalog = z.infer<typeof MachineModelCatalog>
