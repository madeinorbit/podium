import type { MachineId } from '@podium/model'
import {
  MACHINE_QUERY_KINDS,
  MODEL_CATALOG_MAX_AGE_MS,
  type ModelChoiceWire,
} from '@podium/protocol'
import { useEffect, useState } from 'react'
import type { PodiumClientApi } from '../api'
import { askMachine } from '../machine-queries'
import { useRequestClient } from './commands'

export type ModelCatalog = Record<string, ModelChoiceWire[]>
export type ModelCatalogStatus = 'loading' | 'ready' | 'unavailable'

export interface ModelCatalogState {
  catalog: ModelCatalog
  status: ModelCatalogStatus
}

interface Snapshot {
  machineId: MachineId
  byAgent: ModelCatalog
  fetchedAt: number
  version?: number
}

const DEFAULT_MACHINE = '__default__'
const EMPTY_CATALOG: ModelCatalog = {}

interface CatalogScope {
  cache: Map<string, Snapshot>
  /** When the last unavailable attempt failed, used only for retry backoff. */
  checkedAt: Map<string, number>
  inflight: Map<string, Promise<void>>
  subscribers: Map<string, Set<() => void>>
  statusByKey: Map<string, ModelCatalogStatus>
}

const scopesByApi = new WeakMap<object, CatalogScope>()

function catalogScope(apiIdentity: object): CatalogScope {
  const existing = scopesByApi.get(apiIdentity)
  if (existing) return existing
  const created: CatalogScope = {
    cache: new Map(),
    checkedAt: new Map(),
    inflight: new Map(),
    subscribers: new Map(),
    statusByKey: new Map(),
  }
  scopesByApi.set(apiIdentity, created)
  return created
}

function cacheKey(machineId: MachineId | undefined): string {
  return machineId ?? DEFAULT_MACHINE
}

function publish(
  scope: CatalogScope,
  key: string,
  snapshot: Snapshot,
  status: ModelCatalogStatus,
): void {
  scope.cache.set(key, snapshot)
  if (status === 'unavailable') scope.checkedAt.set(key, Date.now())
  else scope.checkedAt.delete(key)
  scope.statusByKey.set(key, status)
  for (const subscriber of scope.subscribers.get(key) ?? []) subscriber()
}

function publishStatus(scope: CatalogScope, key: string, status: ModelCatalogStatus): void {
  scope.statusByKey.set(key, status)
  for (const subscriber of scope.subscribers.get(key) ?? []) subscriber()
}

function needsRefresh(snapshot: Snapshot): boolean {
  return snapshot.fetchedAt === 0 || Date.now() - snapshot.fetchedAt >= MODEL_CATALOG_MAX_AGE_MS
}

async function fetchCatalog(
  scope: CatalogScope,
  client: PodiumClientApi,
  machineId: MachineId | undefined,
): Promise<void> {
  const key = cacheKey(machineId)
  const existing = scope.inflight.get(key)
  if (existing) return existing

  const pending = (async () => {
    // Let the in-flight entry become visible before publishing. Subscribers may
    // render immediately and must join this request rather than start another.
    await Promise.resolve()
    // A catalog past its recheck boundary is data we can keep displaying, but
    // it is not launch authority until the server proves it fresh again.
    publishStatus(scope, key, 'loading')
    try {
      const input = machineId ? { machineId } : undefined
      if (!client.models) throw new Error('Model catalog is unavailable.')
      const snapshot = await client.models.catalog.query(input)
      if (!needsRefresh(snapshot)) {
        publish(scope, key, snapshot, 'ready')
        return
      }
      publish(scope, key, snapshot, 'loading')
      // A stale server read starts an SWR probe and returns the old value immediately.
      // Ask the machine for a current answer for this mounted picker. The shared max age keeps the client
      // and server on the same definition of stale.
      if (!client.machineQueries) throw new Error('Machine queries are unavailable.')
      const answer = await askMachine(
        { machineQueries: client.machineQueries },
        MACHINE_QUERY_KINDS.refreshModelCatalog,
        snapshot.machineId,
        {},
      )
      const changed = Object.keys(answer.byAgent).length > 0
      const refreshed = changed
        ? {
            ...snapshot,
            byAgent: { ...snapshot.byAgent, ...answer.byAgent },
            fetchedAt: Date.now(),
          }
        : snapshot
      publish(scope, key, refreshed, needsRefresh(refreshed) ? 'unavailable' : 'ready')
    } catch {
      // Keep the last good catalog, but record the check so an unavailable server
      // does not create a tight retry loop across several mounted pickers.
      scope.checkedAt.set(key, Date.now())
      publishStatus(scope, key, 'unavailable')
    } finally {
      scope.inflight.delete(key)
    }
  })()
  scope.inflight.set(key, pending)
  return pending
}

/**
 * Shared stale-while-revalidate model catalog for web and mobile selectors.
 *
 * Catalogs are API-identity and machine scoped because harness models are instance
 * facts. A mounted picker rechecks periodically; previously this happened only on
 * mount, leaving the always-mounted empty-state composer stuck on its first snapshot.
 */
export function useModelCatalogState<TApi extends PodiumClientApi = PodiumClientApi>(
  machineId?: MachineId,
): ModelCatalogState {
  const trpc = useRequestClient<TApi>()
  const [revision, forceRender] = useState(0)
  const key = cacheKey(machineId)
  const scope = catalogScope(trpc)

  useEffect(() => {
    const subscriber = () => forceRender((value) => value + 1)
    const listeners = scope.subscribers.get(key) ?? new Set<() => void>()
    listeners.add(subscriber)
    scope.subscribers.set(key, listeners)

    return () => {
      listeners.delete(subscriber)
      if (listeners.size === 0) scope.subscribers.delete(key)
    }
  }, [key, scope])

  // biome-ignore lint/correctness/useExhaustiveDependencies: revision is the publication signal for the mutable request-answer maps.
  useEffect(() => {
    const api = (trpc as Partial<PodiumClientApi>).models
    if (!api) {
      if (scope.statusByKey.get(key) !== 'unavailable') {
        publishStatus(scope, key, 'unavailable')
      }
      return
    }

    if (scope.inflight.has(key)) return

    const snapshot = scope.cache.get(key)
    const status = scope.statusByKey.get(key)
    const now = Date.now()
    let delay = 0

    if (status === 'ready' && snapshot && !needsRefresh(snapshot)) {
      delay = snapshot.fetchedAt + MODEL_CATALOG_MAX_AGE_MS - now
    } else if (status === 'unavailable') {
      const failedAt = scope.checkedAt.get(key) ?? 0
      delay = failedAt + MODEL_CATALOG_MAX_AGE_MS - now
    }

    if (delay > 0) {
      const timer = setTimeout(() => {
        void fetchCatalog(scope, trpc, machineId)
      }, delay)
      return () => clearTimeout(timer)
    }

    void fetchCatalog(scope, trpc, machineId)
  }, [key, machineId, revision, scope, trpc])

  const snapshot = scope.cache.get(key)
  const storedStatus = scope.statusByKey.get(key) ?? 'loading'
  const status =
    storedStatus === 'ready' && snapshot && needsRefresh(snapshot) ? 'loading' : storedStatus

  return {
    catalog: snapshot?.byAgent ?? EMPTY_CATALOG,
    status,
  }
}

/** Compatibility surface for consumers that only need the last good catalog. */
export function useModelCatalog<TApi extends PodiumClientApi = PodiumClientApi>(
  machineId?: MachineId,
): ModelCatalog {
  return useModelCatalogState<TApi>(machineId).catalog
}
