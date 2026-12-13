import { createPoolHost } from '@podium/client-graph/host'
import { poolBackedScreens } from './pool-screens'

/** The web's pool host: the shared host over this app's screen list. */
const host = createPoolHost({
  screens: poolBackedScreens,
  dev: import.meta.env.DEV,
  warmWorklist: true,
})

/** StoreProvider owns this teardown, including while the import is in flight. */
export const attachWorklistPool = host.attach
/** The real sidebar's data hook. null is the initial import/loading state. */
export const useWorklistPool = host.usePool
/** Current records for the remembered viewport while the rest of the graph is prepared. */
export const useStartupWorklistPool = host.useStartupPool
/** Only the addressed workspace can read its admitted records before global readiness. */
export const WorklistPoolScope = host.PoolScope
/** Layout-only pool subscription for companions on their current component tree. */
export const useWorklistPoolProjection = host.usePoolProjection
/** Force GC between turns, then check retired generations. */
export const worklistPoolSurvivors = host.survivors
