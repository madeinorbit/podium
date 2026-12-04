import type { MachineId } from '@podium/model'
import type { RegistryModules } from '../../relay'
import type { SessionStore } from '../../store'
import { scheduleHousekeeping } from './schedule'

/** Temporary adapters to the process holding this workspace's daemon links. */
export interface MachineHousekeeping {
  readonly modules: RegistryModules
  readonly localMachineId?: MachineId
  stewardTick(): Promise<void>
  connectScan(machineId: MachineId): Promise<void>
}
const adapters = new WeakMap<SessionStore, MachineHousekeeping>()
export function registerMachineHousekeeping(store: SessionStore, work: MachineHousekeeping): void {
  adapters.set(store, work)
  // Connection liveness is not a device record. A reconnect always wakes its
  // scan, even when the persisted machine's name and version did not change.
  work.modules.bus.on('machine.connected', async ({ machineId }) => {
    await scheduleHousekeeping(store.database, store.workspaceId, 'connect-scans', machineId)
  })
}
export function machineHousekeeping(store: SessionStore): MachineHousekeeping {
  const work = adapters.get(store)
  if (!work) throw new Error("housekeeping requires this workspace's machine links")
  return work
}
