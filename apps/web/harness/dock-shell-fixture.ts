/** The shipping dock readers over resident fixture data and pushed presence. */
import '@podium/client-graph/synced-models'
import { MachineQueryError } from '@podium/client-core/machine-queries'
import { fullDevice } from '@podium/client-graph/full-device-fixture'
import { headerEntities } from '@podium/client-graph/header-entities'
import { seedFixtureMachines } from '@podium/client-graph/live-fixture'
import { MobxPool } from '@podium/client-graph/pool'
import { createPoolProjection } from '@podium/client-graph/runtime-pool'
import { SESSION_PANE_ENTITIES } from '@podium/client-graph/session-pane-schema'
import { sessionPaneView } from '@podium/client-graph/session-pane-view'
import { asMachineId } from '@podium/model/browser'
import { useMemo, useSyncExternalStore } from 'react'

export * from '../../../packages/client-core/src/react/index'

const pool = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: 0 }))
const machines = [
  { id: asMachineId('fixture-laptop'), name: 'laptop', online: false, loggedOutHarnesses: [] },
]
headerEntities(pool).apply(seedFixtureMachines(pool, machines))
headerEntities(pool).order(
  'machine',
  machines.map((machine) => machine.id),
)
pool.sources.register(SESSION_PANE_ENTITIES, {
  read: () => ({ panelMode: {}, dockShells: {} }),
  dispose() {},
})
sessionPaneView(pool)

export const useWorklistPool = () => pool
export function useWorklistPoolProjection<T>(read: (pool: MobxPool) => T, _empty: T): T {
  const projection = useMemo(() => createPoolProjection(pool, read), [read])
  return useSyncExternalStore(projection.subscribe, projection.getSnapshot)
}

const api = {
  shells: {
    forWorktree: {
      mutate: async () => {
        throw new MachineQueryError('machine-offline', 'The machine is offline.')
      },
    },
  },
}
const ui = { setDockShell: () => {}, setDockVisibleSession: () => {} }
export const useRequestClient = () => api
export const useSocketHub = () => ({})
export const useUiValue = (key: keyof typeof ui) => ui[key]
