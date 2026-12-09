import { createHash } from 'node:crypto'
import { MachineIdField } from '@podium/model'
import { MachineDiagnosticReport, machineDiagnosticKey } from '@podium/protocol/daemon'
import { z } from 'zod'
import type { JobKindRef } from '../jobs/kinds'

export const MachineDiagnosticJobPayload = z.object({
  machineId: MachineIdField,
  diagnostic: MachineDiagnosticReport,
})
export type MachineDiagnosticJobPayload = z.infer<typeof MachineDiagnosticJobPayload>

export const MACHINE_DIAGNOSTIC_JOB = {
  kind: 'machines.diagnostic',
  lane: 'worker',
  payload: MachineDiagnosticJobPayload,
} as const satisfies JobKindRef<MachineDiagnosticJobPayload>

/** A portable job key: the daemon's value key may contain a NUL; Postgres text cannot. */
export const machineDiagnosticJobKey = (payload: MachineDiagnosticJobPayload): string =>
  createHash('sha256')
    .update(payload.machineId + '\0' + machineDiagnosticKey(payload.diagnostic))
    .digest('hex')
