import {
  AgentIdentityIdField,
  AgentKind,
  Attribution,
  DelegationScope,
  MachineIdField,
  Ownership,
  SessionDelegation,
  SessionIdField,
  UserIdField,
} from '@podium/model'
import { z } from 'zod'
import { BindingMachineAccess } from './terminal'

// HandoffManifest — the entity-shaped member of this family — lives in @podium/model (POD-300).
// A move between machines is five machine commands (POD-8072, `machine-commands.ts`); what
// stays here is the binding operand and the two instructions their bodies carry.

/** The immutable binding operand copied from the source daemon. It deliberately
 * contains no native artifact id and no resolved authorization result. */
export const HandoffBindingTransfer = z.object({
  serverDelegation: SessionDelegation.optional(),
  transferId: z.string().min(1),
  sessionId: SessionIdField,
  agentKind: AgentKind,
  fromMachineId: MachineIdField,
  toMachineId: MachineIdField,
  observationGeneration: z.number().int().nonnegative(),
  delegation: z.object({
    actor: AgentIdentityIdField,
    onBehalfOf: UserIdField.nullable(),
    grantedScope: DelegationScope,
    parentBindingId: SessionIdField.nullable(),
  }),
})
export type HandoffBindingTransfer = z.infer<typeof HandoffBindingTransfer>

/** Server-authored export instruction. The principal pair comes from the
 * authenticated command transport; the manifest is never allowed to supply it. */
export const HandoffBindingExportInstruction = z.object({
  delegation: SessionDelegation.optional(),
  transitionId: z.string().min(1),
  transferId: z.string().min(1),
  targetMachineId: MachineIdField,
  machineAccess: BindingMachineAccess,
  exportedBy: Attribution,
  owner: UserIdField,
  visibility: Ownership.shape.visibility,
})
export type HandoffBindingExportInstruction = z.infer<typeof HandoffBindingExportInstruction>

export const HandoffBindingImportInstruction = z.object({
  transitionId: z.string().min(1),
  machineAccess: BindingMachineAccess,
  transfer: HandoffBindingTransfer,
})
export type HandoffBindingImportInstruction = z.infer<typeof HandoffBindingImportInstruction>
