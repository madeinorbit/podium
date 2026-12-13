import { z } from 'zod'
import { MachineIdField } from '../ids'
import {
  boundedArray,
  boundedRecord,
  WIRE_FRAME_LIST_MAX,
  WIRE_RECORD_KEYS_MAX,
  WIRE_SHORT_LIST_MAX,
} from '../wire-bounds'

/** One selectable model, including authoritative effort choices when known. */
export const ModelChoiceWire = z.object({
  value: z.string(),
  label: z.string(),
  efforts: boundedArray(z.string(), WIRE_SHORT_LIST_MAX).optional(),
})
export type ModelChoiceWire = z.infer<typeof ModelChoiceWire>

/** Whole model lists observed on a machine and in its sign-in homes. */
export const MachineModelLists = z.object({
  byAgent: boundedRecord(
    z.string(),
    boundedArray(ModelChoiceWire, WIRE_FRAME_LIST_MAX),
    WIRE_RECORD_KEYS_MAX,
  ),
  byHome: boundedRecord(
    z.string(),
    boundedRecord(
      z.string(),
      boundedArray(ModelChoiceWire, WIRE_FRAME_LIST_MAX),
      WIRE_RECORD_KEYS_MAX,
    ),
    WIRE_RECORD_KEYS_MAX,
  ).optional(),
})
export type MachineModelLists = z.infer<typeof MachineModelLists>

/** The last model list the machine reported, saved and synced at USE access. */
export const MachineModelCatalog = MachineModelLists.extend({
  machineId: MachineIdField,
  fetchedAt: z.number(),
  version: z.number().optional(),
})
export type MachineModelCatalog = z.infer<typeof MachineModelCatalog>
