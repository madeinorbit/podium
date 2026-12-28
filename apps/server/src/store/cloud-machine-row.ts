/** Stored cloud-machine values and their synced record, without repository or capture wiring. */
import type {
  CloudMachinePowerDesired,
  CloudMachinePowerObserved,
  CloudMachinePurpose,
  CloudMachineSize,
  CloudMachineWire,
  IssueId,
  MachineId,
  UserId,
} from '@podium/model'

/** One stored cloud machine. */
export interface CloudMachineRow {
  readonly machineId: MachineId
  readonly madeForIssueId: IssueId | null
  readonly purpose: CloudMachinePurpose
  readonly provider: string | null
  readonly runtimeRef: string | null
  readonly size: CloudMachineSize
  readonly powerDesired: CloudMachinePowerDesired
  readonly powerObserved: CloudMachinePowerObserved
  readonly generation: number
  readonly operationRef: string | null
  readonly operationKind: string | null
  readonly observedAt: string
  readonly failureCode: string | null
  readonly failureReason: string | null
  readonly sleepAfterMinutes: number
  readonly createdByUserId: UserId
  readonly createdAt: string
}

/** The record's wire shape of a row. */
export function cloudMachineWireOf(row: CloudMachineRow): CloudMachineWire {
  return {
    machineId: row.machineId,
    madeForIssueId: row.madeForIssueId,
    purpose: row.purpose,
    provider: row.provider,
    size: row.size,
    powerDesired: row.powerDesired,
    powerObserved: row.powerObserved,
    observedAt: row.observedAt,
    failureCode: row.failureCode,
    failureReason: row.failureReason,
    sleepAfterMinutes: row.sleepAfterMinutes,
    createdByUserId: row.createdByUserId,
    createdAt: row.createdAt,
  }
}
