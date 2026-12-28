/**
 * Sleep and wake belong to the same writer as the report or use that caused them.
 * Until the sleep job orders a clean stop a use can supersede sleep outright.
 * From that point the old daemon must receive nothing else. Keep the stop's
 * reference through the new wish so its end can release the one waiting wake.
 */
import type { MachineId } from '@podium/model'
import type { MachineReportBody } from '@podium/protocol/daemon'
import type { WorkspaceLimits } from '../../plugins'
import type { SessionStore } from '../../store'
import type { CloudMachineRow } from '../../store/cloud-machines'
import { scheduleCloudMachineJob } from './jobs-refs'

export function stopping(row: CloudMachineRow): boolean {
  return (
    row.operationKind === 'preparing-sleep' ||
    row.operationKind === 'prepared-sleep' ||
    row.operationKind === 'preparing-end' ||
    (row.operationKind === 'sleep' && row.powerObserved === 'sleeping')
  )
}

export async function wakeRefusal(
  store: SessionStore,
  row: CloudMachineRow,
  limits: WorkspaceLimits['cloudMachines'] | null,
) {
  if (limits === undefined) return
  if (!limits || !limits.sizes.includes(row.size))
    return 'This plan does not allow this sandbox size.'
  const awake = await store.cloudMachines.otherAwake(row.machineId, row.createdByUserId)
  if (
    awake &&
    (awake.workspace >= limits.awakePerWorkspace || awake.member >= limits.awakePerMember)
  )
    return 'All sandbox places are in use. Put another sandbox to sleep and try again.'
}

export async function wantAwake(store: SessionStore, row: CloudMachineRow): Promise<number> {
  const { machineId } = row
  if (
    row.powerDesired === 'awake' &&
    (stopping(row) || row.powerObserved === 'waking' || row.powerObserved === 'asleep')
  )
    return row.generation
  const generation = await store.cloudMachines.setDesired(
    machineId,
    'awake',
    row.generation,
    stopping(row) ? row : undefined,
  )
  if (generation === undefined) throw new Error('Cloud machine generation moved during wake')
  await scheduleCloudMachineJob(store, 'wake', machineId, generation)
  return generation
}

/** Caller has authorized the command or read. Repeated uses join the same wake. */
export async function wakeOnUse(store: SessionStore, machineId: MachineId): Promise<void> {
  const row = await store.cloudMachines.get(machineId)
  if (row?.powerDesired !== 'asleep') return
  if (row.powerObserved === 'awake' && !stopping(row)) {
    // The sleep job has not ordered a stop. The daemon is still usable.
    await store.cloudMachines.setDesired(machineId, 'awake', row.generation)
    return
  }
  await wantAwake(store, row)
}

/** A terminal or file read has no enclosing command transaction. */
export async function wakeForRead(store: SessionStore, machineId: MachineId): Promise<boolean> {
  const row = await store.cloudMachines.get(machineId)
  if (!row) return false
  if (row.powerDesired === 'asleep') {
    await store.transact(async () => await wakeOnUse(store, machineId))
    return row.powerObserved !== 'awake' || stopping(row)
  }
  return stopping(row) || row.powerObserved === 'asleep' || row.powerObserved === 'waking'
}

export type IdleSleepDue = MachineReportBody<'idleSleepDue'>

export async function idleStillCurrent(
  store: SessionStore,
  row: CloudMachineRow,
  idle: IdleSleepDue,
) {
  return (
    row.sleepAfterMinutes > 0 &&
    row.powerObserved === 'awake' &&
    idle.settingRevision === (await store.settings.cloudSleepRevision(row.machineId)) &&
    !(await store.machineCommands.hasOpen(row.machineId))
  )
}

/** The daemon owns the idle clock. The report batch already holds the workspace write lock. */
export async function idleSleepDue(store: SessionStore, machineId: MachineId, idle: IdleSleepDue) {
  const row = await store.cloudMachines.get(machineId)
  if (row?.powerDesired !== 'awake' || stopping(row) || !(await idleStillCurrent(store, row, idle)))
    return
  const generation = await store.cloudMachines.setDesired(machineId, 'asleep', row.generation)
  if (generation !== undefined)
    await scheduleCloudMachineJob(store, 'sleep', machineId, generation, idle)
}
