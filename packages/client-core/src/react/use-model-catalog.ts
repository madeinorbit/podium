import type { MachineAccessWire, MachineId, ModelChoiceWire } from '@podium/model'
import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { useReplica } from './commands'

export type ModelCatalog = Record<string, ModelChoiceWire[]>
export type ModelCatalogStatus = 'loading' | 'ready' | 'unavailable'
export interface ModelCatalogState {
  catalog: ModelCatalog
  status: ModelCatalogStatus
}

const EMPTY_CATALOG: ModelCatalog = {}

type Reported = { machineModels?: { byAgent: ModelCatalog } }

/** The models a person's machines reported, for a picker that names no machine
 * while none of theirs hosts the server (hosted Podium). Each harness takes the
 * newest list that has any models; a sandbox image counts only after real machines.
 * The result keeps its identity until a report changes, as an external store must. */
function reportedByMyMachines(): (rows: readonly MachineAccessWire[]) => Reported | undefined {
  let sources: readonly unknown[] = []
  let merged: Reported | undefined
  return (rows) => {
    const reports = rows
      .flatMap((row) =>
        row.use === 'granted' && row.machineModels
          ? [{ sandbox: row.sandbox === true, models: row.machineModels }]
          : [],
      )
      .sort(
        (a, b) => Number(a.sandbox) - Number(b.sandbox) || b.models.fetchedAt - a.models.fetchedAt,
      )
      .map((report) => report.models)
    if (reports.length === sources.length && reports.every((r, i) => r === sources[i])) {
      return merged
    }
    sources = reports
    const byAgent: ModelCatalog = {}
    for (const report of reports) {
      for (const [agent, models] of Object.entries(report.byAgent)) {
        if (!byAgent[agent]?.length) byAgent[agent] = models
      }
    }
    merged = reports.length > 0 ? { machineModels: { byAgent } } : undefined
    return merged
  }
}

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
  const fromMyMachines = useMemo(reportedByMyMachines, [])
  const read = useCallback((): Reported | null | undefined => {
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
      : (rows.find((row) => row.hostsServer === true) ?? fromMyMachines(rows))
    return access ?? (replica.getCursor() === null ? undefined : null)
  }, [machineId, replica, cloudAgent, fromMyMachines])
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
