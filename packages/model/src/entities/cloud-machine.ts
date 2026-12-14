/**
 * A CLOUD MACHINE'S STATE (POD-8516; design record docs/design/cloud-machines.md 4.3), as the
 * `cloudMachine` record carries it to client apps. One record per cloud machine, keyed by its
 * machine id; the machine itself is the ordinary `machine` record.
 *
 * `powerDesired` is what the member asked for; `powerObserved` is the last state the control
 * plane reported or the reconcile job read. A client shows a cloud machine whose daemon is online
 * as awake, whatever `powerObserved` says (design 5.5).
 */
import { z } from 'zod'
import { MachineIdField, UserIdField } from '../ids'

export const CLOUD_MACHINE_SIZES = ['small', 'medium', 'large'] as const
export const CloudMachineSize = z.enum(CLOUD_MACHINE_SIZES)
export type CloudMachineSize = z.infer<typeof CloudMachineSize>

export const CloudMachinePowerDesired = z.enum(['awake', 'asleep', 'deleted'])
export type CloudMachinePowerDesired = z.infer<typeof CloudMachinePowerDesired>

/** `restoring` is set by the restore paths of the backup, placement and repair tasks. */
export const CloudMachinePowerObserved = z.enum([
  'provisioning',
  'awake',
  'sleeping',
  'asleep',
  'waking',
  'restoring',
  'failed',
  'deleting',
  'deleted',
])
export type CloudMachinePowerObserved = z.infer<typeof CloudMachinePowerObserved>

export const CloudMachineWire = z.object({
  machineId: MachineIdField,
  size: CloudMachineSize,
  powerDesired: CloudMachinePowerDesired,
  powerObserved: CloudMachinePowerObserved,
  /** When `powerObserved` was last written (ISO). */
  observedAt: z.string(),
  /** A stable code (`no-enrollment`, `platform-lost`, `limit`, `control-plane`, …). */
  failureCode: z.string().nullable(),
  /** The sentence a person reads. */
  failureReason: z.string().nullable(),
  /** 0: never. */
  sleepAfterMinutes: z.number().int().nonnegative(),
  createdByUserId: UserIdField,
  createdAt: z.string(),
})
export type CloudMachineWire = z.infer<typeof CloudMachineWire>
