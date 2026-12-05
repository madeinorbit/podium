import type { MachineId } from '@podium/model'
import type { RegistryModules } from '../../relay'
import type { SessionStore } from '../../store'

/** Temporary adapters to the process holding this workspace's daemon links. */
export interface MachineHousekeeping {
  readonly modules: RegistryModules
  readonly localMachineId?: MachineId
  stewardTick(): Promise<void>
  connectScan(machineId: MachineId, signal: AbortSignal): Promise<void>
}
const adapters = new WeakMap<SessionStore, MachineHousekeeping>()
export function registerMachineHousekeeping(store: SessionStore, work: MachineHousekeeping): void {
  adapters.set(store, work)
}
export function machineHousekeeping(store: SessionStore): MachineHousekeeping {
  const work = adapters.get(store)
  if (!work) throw new Error("housekeeping requires this workspace's machine links")
  return work
}
