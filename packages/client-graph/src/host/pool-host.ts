import type { PodiumClientApi } from '@podium/client-core/api'
import { useClientRuntime } from '@podium/client-core/react'
import type { ClientRuntime } from '@podium/client-core/runtime-root'
import {
  type ComponentType,
  createContext,
  createElement,
  type ReactNode,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react'
import type { WorklistPoolHandle } from '../create'
import type { MobxPool } from '../pool'
import type { createPoolProjection } from '../runtime-pool'
import {
  attachPoolScreens,
  type PoolScreen,
  type PoolScreenOptions,
  preparePoolScreens,
  screenOptions,
} from './screens'
import { afterStartupPaint, createStartupYield } from './startup-scheduler'
import { readWorklistViewport, type WorklistViewport } from './warm-worklist'

export interface PoolHostOptions {
  /** The app's permanent pool screen list. */
  readonly screens: readonly PoolScreen[]
  /** Development builds keep weak references to retired pools for leak checks. */
  readonly dev: boolean
  /** Prepare the web worklist in batches; warm starts may publish its saved viewport. */
  readonly warmWorklist?: boolean
  /** App startup work before pool options are read.
   * Its stop runs first at teardown. */
  start?(runtime: ClientRuntime): (() => void) | void
  /** Pool-wide options that belong to no screen (POD-5431: the transaction
   * log). Read when a pool is built; never builds one by itself. They win
   * over the host's screen defaults. */
  options?(runtime: ClientRuntime): PoolScreenOptions
}

export interface PoolHost {
  readonly PoolScope: ComponentType<{
    readonly pool: MobxPool | null
    readonly children: ReactNode
  }>
  /** The store provider's attachRuntime: it owns this teardown, including
   * while the graph import is in flight. */
  attach<TApi extends PodiumClientApi>(
    runtime: ClientRuntime<TApi>,
    onError: (error: Error) => void,
  ): () => void
  /** null while the graph loads; a rebuild wakes existing readers. */
  usePool(options?: { readonly releaseStartup?: boolean }): MobxPool | null
  useStartupPool(): StartupPool | null
  /** The pool when called, for an action: subscribes the caller to nothing. */
  usePoolNow(): () => MobxPool | null
  /** A scalar reader over the pool for components outside observer trees. */
  usePoolProjection<T>(
    read: (pool: MobxPool) => T,
    empty: T,
    active?: boolean,
    retainWhileInactive?: boolean,
  ): T
  /** Force GC between turns first; names retired pool parts still reachable. */
  survivors(): string[]
}

interface PoolSlot {
  handle: WorklistPoolHandle | null
  error: Error | null
  listeners: Set<() => void>
  project: typeof createPoolProjection | null
  ready: boolean
  startup: StartupPool | null
  publication: PoolPublication
}

interface PoolPublication {
  readonly pool: MobxPool | null
  readonly startup: StartupPool | null
}

export interface StartupPool {
  readonly pool: MobxPool
  readonly viewport: WorklistViewport
  readonly selection?: { readonly issueId: string; readonly rootId: string }
  readonly prioritize?: (issueId: string) => Promise<void>
}

/** One pool per signed-in runtime for an app, loaded at runtime attachment. */
export function createPoolHost({
  screens,
  dev,
  warmWorklist = false,
  start,
  options: hostOptions,
}: PoolHostOptions): PoolHost {
  const Scope = createContext<MobxPool | null>(null)
  function PoolScope({ pool, children }: { pool: MobxPool | null; children: ReactNode }) {
    return createElement(Scope.Provider, { value: pool }, children)
  }
  // The store handle IS the runtime. Weak keys never retain a departed principal;
  // clearing the slot also releases the pool from React's subscription closures.
  const slots = new WeakMap<object, PoolSlot>()
  const retired: { name: string; ref: WeakRef<object> }[] = []
  let generation = 0

  function slotFor(runtime: object): PoolSlot {
    let slot = slots.get(runtime)
    if (slot === undefined) {
      slot = {
        handle: null,
        error: null,
        listeners: new Set(),
        project: null,
        ready: false,
        startup: null,
        publication: { pool: null, startup: null },
      }
      slots.set(runtime, slot)
    }
    return slot
  }

  function notify(slot: PoolSlot): void {
    slot.publication = {
      pool: slot.ready ? (slot.handle?.pool ?? null) : null,
      startup: slot.startup,
    }
    for (const listener of slot.listeners) listener()
  }

  // This helper holds only weak references; survivors() keeps its answers
  // alive for the current job.
  function survivors(): string[] {
    return retired.filter(({ ref }) => ref.deref() !== undefined).map(({ name }) => name)
  }

  function retire(pool: MobxPool): void {
    if (!dev) return
    generation += 1
    const owned = {
      pool,
      tables: pool.tables,
      relations: pool.graph,
      worklist: pool.worklist,
      groups: pool.sources.peekView('worklist.groups')!,
      clock: pool.ownedClock,
      residency: pool.residency,
    }
    for (const [name, object] of Object.entries(owned)) {
      if (object !== null) retired.push({ name: `${generation}.${name}`, ref: new WeakRef(object) })
    }
  }

  function attach<TApi extends PodiumClientApi>(
    runtime: ClientRuntime<TApi>,
    onError: (error: Error) => void,
  ): () => void {
    const stopStart = start?.(runtime) ?? (() => {})
    const stopPrepared = preparePoolScreens(screens, runtime)
    const slot = slotFor(runtime)
    slot.error = null
    slot.ready = false
    slot.startup = null
    slot.publication = { pool: null, startup: null }
    let disposed = false
    let stopScreens: ReturnType<typeof attachPoolScreens> | undefined
    let stopStartup: (() => void) | undefined
    let selectedSources: ReturnType<typeof attachPoolScreens> | undefined
    let stopSelectedNavigation: (() => void) | undefined
    const attachedSelectedScreens = new Set<PoolScreen>()
    let selectionVersion = 0
    let selectionRequest: { id: string; ready: Promise<void> } | undefined
    const fail = (cause: unknown): void => {
      if (disposed) return
      runtime.poolAttachFailed?.(cause)
      slot.error = cause instanceof Error ? cause : new Error(String(cause))
      onError(slot.error)
      notify(slot)
    }
    if (dev && typeof window !== 'undefined') {
      Object.assign(window, { __sidebarPool: { survivors } })
    }
    void import('../runtime-pool')
      .then(({ createRuntimeWorklistPool, createPoolProjection }) => {
        if (disposed) return
        const options = {
          ...screenOptions(screens, runtime),
          ...hostOptions?.(runtime),
        }
        const prepareWorklist = warmWorklist && runtime.ui.view === 'workspace'
        const viewport = prepareWorklist ? readWorklistViewport(runtime.ui) : undefined
        if (prepareWorklist)
          options.startup = {
            issueIds: viewport?.sections.flatMap((section) => section.ids) ?? [],
            yieldToHost: createStartupYield(),
          }
        slot.handle = createRuntimeWorklistPool(runtime, options)
        slot.project = createPoolProjection
        const complete = () => {
          if (disposed || slot.ready || !slot.handle) return
          selectionVersion++
          stopScreens = attachPoolScreens(
            screens.filter((screen) => !attachedSelectedScreens.has(screen)),
            runtime,
            slot.handle.pool,
            fail,
          )
          // Keep the admitted mission usable until the full provider replaces
          // it. Its generation guard then makes this release a no-op.
          const releaseSelection = stopSelectedNavigation
          stopSelectedNavigation = undefined
          void stopScreens.ready.then(() => releaseSelection?.())
          slot.startup = null
          slot.ready = true
          notify(slot)
        }
        const handle = slot.handle
        if (viewport && handle.startup) {
          const prioritize = (issueId: string): Promise<void> => {
            if (
              slot.startup?.selection?.rootId === issueId ||
              slot.startup?.selection?.issueId === issueId
            )
              return Promise.resolve()
            if (selectionRequest?.id === issueId) return selectionRequest.ready
            const version = ++selectionVersion
            const ready = Promise.resolve()
              .then(async () => {
                const rootId = await handle.startup!.prioritize?.(issueId)
                if (!rootId || disposed || slot.ready || version !== selectionVersion) return
                if (!selectedSources) {
                  const selected = screens.filter((screen) => screen.selection)
                  for (const screen of selected) attachedSelectedScreens.add(screen)
                  selectedSources = attachPoolScreens(selected, runtime, handle.pool, fail)
                }
                await selectedSources.ready
                if (disposed || slot.ready || slot.error || version !== selectionVersion) return
                const stops = await Promise.all(
                  screens.map((screen) => screen.attachSelected?.(runtime, handle.pool, rootId)),
                )
                const stop = () => {
                  for (const release of stops.reverse()) release?.()
                }
                if (disposed || slot.ready || version !== selectionVersion) {
                  stop()
                  return
                }
                stopSelectedNavigation?.()
                stopSelectedNavigation = stop
                slot.startup = {
                  pool: handle.pool,
                  viewport,
                  prioritize,
                  selection: { issueId, rootId },
                }
                notify(slot)
              })
              .catch(fail)
            selectionRequest = { id: issueId, ready }
            return ready
          }
          slot.startup = { pool: handle.pool, viewport, prioritize }
          notify(slot)
        }
        if (handle.startup) {
          stopStartup = afterStartupPaint(async () => {
            if (await handle.startup!.finish()) complete()
          }, fail)
        } else complete()
      })
      .catch(fail)
    const stopRuntime = runtime.onDispose?.(() => dispose()) ?? (() => {})
    function dispose() {
      if (disposed) return
      disposed = true
      stopRuntime()
      stopStart()
      stopStartup?.()
      selectionVersion++
      stopSelectedNavigation?.()
      selectedSources?.()
      stopScreens?.()
      stopPrepared()
      stopScreens = undefined
      const handle = slot.handle
      slot.handle = null
      slot.project = null
      slot.ready = false
      slot.startup = null
      slot.publication = { pool: null, startup: null }
      slot.error = null
      if (handle !== null) {
        retire(handle.pool)
        handle.dispose()
      }
      queueMicrotask(() => notify(slot))
    }
    return dispose
  }

  function usePublication(): PoolPublication {
    const runtime = useClientRuntime()
    const slot = slotFor(runtime)
    const current = useSyncExternalStore(
      (listener) => {
        slot.listeners.add(listener)
        return () => slot.listeners.delete(listener)
      },
      () => {
        if (slot.error !== null) throw slot.error
        return slot.publication
      },
    )
    // Keep the deferred input stable on a cold attach. Deferring a new publication
    // there would schedule a second render even though there is no viewport to keep.
    const deferred = useDeferredValue(current.startup ? current : null)
    // Only the same pool's warm handoff is deferrable. Principal changes,
    // disposal and errors take effect immediately, with no retired records.
    return current.pool !== null && deferred?.startup?.pool === current.pool ? deferred : current
  }

  function usePool(options?: { readonly releaseStartup?: boolean }): MobxPool | null {
    const runtime = useClientRuntime()
    const slot = slotFor(runtime)
    const scoped = useContext(Scope)
    const published = usePublication().pool
    const pool = scoped && slot.handle?.pool === scoped ? scoped : published
    const releaseStartup = options?.releaseStartup ?? false
    useEffect(() => {
      // The completed tree has committed: its observers now own the fields
      // that startup retained while the old viewport accepted input.
      if (releaseStartup && pool && slot.handle?.pool === pool) slot.handle.startup?.release?.()
    }, [pool, slot, releaseStartup])
    return pool
  }

  function useStartupPool(): StartupPool | null {
    return usePublication().startup
  }

  /**
   * The pool as it is at the moment of an action (POD-6415), read when called:
   * no subscription, so a screen that only ACTS on the pool (waits for an
   * answer's record) is not re-rendered when the pool attaches.
   */
  function usePoolNow(): () => MobxPool | null {
    const runtime = useClientRuntime()
    const scoped = useContext(Scope)
    return useCallback(() => {
      const slot = slotFor(runtime)
      if (slot.error === null && scoped && slot.handle?.pool === scoped) return scoped
      return slot.error === null && slot.ready ? (slot.handle?.pool ?? null) : null
    }, [runtime, scoped])
  }

  /** Keeps one projection per hook. Mount and each observed change read once;
   * readers borrow memoized identities, compared by reference. A new closure
   * adopts changed captures in render. Hidden owners keep their last paint;
   * visited folds may also retain lazy tracking until the owner unmounts.
   * The MobX implementation arrives with the startup attachment. */
  function usePoolProjection<T>(
    read: (pool: MobxPool) => T,
    empty: T,
    active = true,
    retainWhileInactive = false,
  ): T {
    const runtime = useClientRuntime()
    const pool = usePool()
    const project = slotFor(runtime).project
    const reader = useRef(read)
    reader.current = read
    const view = useMemo(
      () => (pool && project ? project(pool, reader.current, { retainWhileInactive }) : null),
      // Reader closures change with props. The view adopts the latest reader
      // below without replacing its observer or React subscription.
      [pool, project, retainWhileInactive],
    )
    useEffect(() => {
      if (retainWhileInactive) return () => view?.dispose()
    }, [view, retainWhileInactive])
    // A principal/pool change discards any previous principal's last paint.
    const last = useMemo(
      () => ({ pool, project, paint: null as { value: T } | null }),
      [pool, project],
    )
    view?.setActive(active)
    const snapshot = useCallback(() => {
      if (!active || view === null) return last.paint ? last.paint.value : empty
      const value = view.getSnapshot(reader.current)
      last.paint = { value }
      return value
    }, [active, empty, last, view])
    return useSyncExternalStore(active && view ? view.subscribe : emptySubscription, snapshot)
  }

  return { PoolScope, attach, usePool, useStartupPool, usePoolNow, usePoolProjection, survivors }
}

const emptySubscription = () => () => {}
