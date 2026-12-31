import { NAVIGATION_LOADING } from '@podium/client-core/navigation-provider'
import type { ClientRuntime } from '@podium/client-core/runtime-root'
import { loadingNavigationProvider } from '@podium/client-core/ui'
import type { MobxPool } from '@podium/client-graph'
import type { PoolScreen } from '@podium/client-graph/host'

const generations = new WeakMap<ClientRuntime, object>()
const navigations = new WeakMap<ClientRuntime, object>()

async function attachNavigation(runtime: ClientRuntime, pool: MobxPool, rootId?: string) {
  const generation = generations.get(runtime)
  const token = {}
  navigations.set(runtime, token)
  const { createPoolNavigationProvider } = await import('./pool-navigation-provider')
  if (
    !generation ||
    generations.get(runtime) !== generation ||
    navigations.get(runtime) !== token ||
    runtime.isDisposed
  )
    return
  const provider = createPoolNavigationProvider(pool)
  runtime.setNavigationProvider(
    rootId === undefined
      ? provider
      : {
          ...provider,
          // Outside this admitted mission, a partial graph establishes no absence.
          // A task read as absent would land a chat link in a workspace of its own (POD-9586).
          issue: (id) => provider.issue(id) ?? NAVIGATION_LOADING,
          session: (id) => provider.session(id) ?? NAVIGATION_LOADING,
          missionRoot(id) {
            const root = provider.missionRoot(id)
            return root === rootId ? root : NAVIGATION_LOADING
          },
          missionMembers: (id) =>
            id === rootId ? provider.missionMembers(id) : NAVIGATION_LOADING,
          issueSessions: (id) =>
            provider.missionRoot(id) === rootId ? provider.issueSessions!(id) : NAVIGATION_LOADING,
        },
  )
  return () => {
    if (generations.get(runtime) === generation && navigations.get(runtime) === token) {
      navigations.delete(runtime)
      runtime.setNavigationProvider(loadingNavigationProvider)
    }
  }
}

export const panePoolScreen: PoolScreen = {
  id: 'pane',
  prepare(runtime) {
    const generation = {}
    generations.set(runtime, generation)
    runtime.setNavigationProvider(loadingNavigationProvider)
    return () => {
      if (generations.get(runtime) !== generation) return
      generations.delete(runtime)
      runtime.setNavigationProvider(loadingNavigationProvider)
    }
  },
  attach: (runtime, pool) => attachNavigation(runtime, pool),
  attachSelected: (runtime, pool, rootId) => attachNavigation(runtime, pool, rootId),
}
