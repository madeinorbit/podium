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
export function useModelCatalogState(
  machineId?: MachineId,
  cloudAgent?: string,
): ModelCatalogState {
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
    // Cloud starts before the sandbox has reported a catalog. Prefer the
    // person's newest usable report for this harness, including offline ones.
    if (cloudAgent) {
      let latest: (typeof rows)[number] | undefined
      for (const row of rows) {
        if (row.use !== 'granted' || !row.machineModels?.byAgent[cloudAgent]?.length) continue
        if (!latest || row.machineModels.fetchedAt > (latest.machineModels?.fetchedAt ?? 0))
          latest = row
      }
      return latest ?? (replica.getCursor() === null ? undefined : null)
    }
    const access = machineId
      ? rows.find((row) => row.machineId === machineId)
      : rows.find((row) => row.hostsServer === true)
    return access ?? (replica.getCursor() === null ? undefined : null)
  }, [machineId, replica, cloudAgent])
  const access = useSyncExternalStore(subscribe, read)
  const snapshot = access?.machineModels
  return {
    catalog: snapshot?.byAgent ?? EMPTY_CATALOG,
    status: snapshot ? 'ready' : access === undefined ? 'loading' : 'unavailable',
  }
}

export function useModelCatalog(machineId?: MachineId, cloudAgent?: string): ModelCatalog {
  return useModelCatalogState(machineId, cloudAgent).catalog
}
