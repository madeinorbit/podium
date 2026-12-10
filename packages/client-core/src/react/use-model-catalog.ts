import type { MachineId, ModelChoiceWire } from '@podium/model'
import { useCallback, useSyncExternalStore } from 'react'
import { useReplica } from './commands'

export type ModelCatalog = Record<string, ModelChoiceWire[]>
export type ModelCatalogStatus = 'loading' | 'ready' | 'unavailable'
export interface ModelCatalogState {
  catalog: ModelCatalog
  status: ModelCatalogStatus
}

const EMPTY_CATALOG: ModelCatalog = {}

/** The saved machine report, shared by every picker through the client store.
 * Sync updates mounted web, desktop and phone pickers; opening one never asks a machine.
 * An unchanged report remains valid regardless of age or whether the machine is online. */
export function useModelCatalogState(machineId?: MachineId): ModelCatalogState {
  const replica = useReplica()
  const subscribe = useCallback(
    (changed: () => void) => {
      const rows = replica.subscribeRows('machineAccess', changed)
      const cursor = replica.subscribeCursor?.(changed)
      return () => {
        rows()
        cursor?.()
      }
    },
    [replica],
  )
  const read = useCallback(() => {
    const rows = replica.rows('machineAccess')
    const access = machineId
      ? rows.find((row) => row.machineId === machineId)
      : rows.find((row) => row.hostsServer === true)
    return access ?? (replica.getCursor() === null ? undefined : null)
  }, [machineId, replica])
  const access = useSyncExternalStore(subscribe, read)
  const snapshot = access?.machineModels
  return {
    catalog: snapshot?.byAgent ?? EMPTY_CATALOG,
    status: snapshot ? 'ready' : access === undefined ? 'loading' : 'unavailable',
  }
}

export function useModelCatalog(machineId?: MachineId): ModelCatalog {
  return useModelCatalogState(machineId).catalog
}
