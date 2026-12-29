/** Stored cloud-machine values and their synced record, without repository or capture wiring. */
import type {
  CloudCapacityWait,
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
  readonly requestedProvider: string | null
  readonly startOrder: number | null
  readonly capacityWait: CloudCapacityWait | null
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
  readonly workSaved: boolean
  readonly savedAt: string | null
  readonly saveProblem: string | null
  readonly unusedSince: string | null
  readonly deleteAt: string | null
  readonly deleteUnsaved: boolean
  readonly returnJson: string | null
  readonly createdByUserId: UserId
  readonly createdAt: string
}

function savedWorkOf(row: CloudMachineRow): CloudMachineWire['savedWork'] {
  if (row.purpose !== 'sandbox' || !row.savedAt) return
  if (row.powerObserved === 'deleted')
    return row.workSaved && !row.deleteUnsaved && !row.saveProblem ? 'held' : 'previous'
  // A create with an existing save replaces a deleted disk. Only the end of
  // the restore clears returnJson. A later sleep or wake changes the operation.
  if (row.operationKind === 'create' && row.powerObserved === 'awake' && !row.returnJson)
    return 'restored'
}

/** The record's wire shape of a row. */
export function cloudMachineWireOf(row: CloudMachineRow): CloudMachineWire {
  const savedWork = savedWorkOf(row)
  return {
    machineId: row.machineId,
    madeForIssueId: row.madeForIssueId,
    purpose: row.purpose,
    provider: row.provider,
    size: row.size,
    powerDesired: row.powerDesired,
    powerObserved: row.powerObserved,
    ...(row.capacityWait && row.capacityWait.reason !== 'pending'
      ? { capacityWait: row.capacityWait }
      : {}),
    observedAt: row.observedAt,
    failureCode: row.failureCode,
    failureReason: row.failureReason,
    sleepAfterMinutes: row.sleepAfterMinutes,
    ...(row.savedAt ? { savedAt: row.savedAt } : {}),
    ...(savedWork ? { savedWork } : {}),
    ...(row.saveProblem ? { saveProblem: row.saveProblem } : {}),
    ...(row.deleteAt ? { deleteAt: row.deleteAt } : {}),
    ...(row.returnJson ? { returning: true as const } : {}),
    createdByUserId: row.createdByUserId,
    createdAt: row.createdAt,
  }
}
