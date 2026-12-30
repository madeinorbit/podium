import type { IssueViewModel } from '@podium/client-core/replica'
import type { AgentChangeSource } from '@podium/client-core/sound'
import type { RoutedUiState } from '@podium/client-core/ui-state'
import { asUserId, layoutRowId, matchesWhere, SIDEBAR_WHERE } from '@podium/model'
import { Reaction, runInAction, untracked } from 'mobx'
import { _observerFinalizationRegistry } from 'mobx-react-lite'
import { DeadlineClock } from './clock'
import { createWorklistPool, type PoolStartup, type WorklistPoolHandle } from './create'
import { attachHeaderSource } from './header-source'
import { issueSearch } from './issue-search'
import { omitGone } from './lookup'
import type { MobxPool } from './pool'
import { attachPreferenceSource } from './preference-source'
import { prepareStartup } from './prepare-startup'
import { sessionPaneView } from './session-pane-view'
import { attachSettingsSource } from './settings-source'
import { createRowSource, type RowSourceRuntime } from './shared/row-source'
import { shellViews } from './shell-views'
import { draftSortKey } from './write/launch-rows'
import { startEffects } from './write/start-effects'
import {
  createPoolTransactions,
  type PoolTransactions,
  type PoolTransactionsPorts,
} from './write/transactions'

/** Readers return identities owned by their memoized row/band projections.
 * Small scalar tuples may opt into an explicit equality function. */
export const samePoolProjection = Object.is

/** React's scalar/layout readers share MobX tracking without eagerly loading
 * the graph before pool startup. Rows use observer directly; this seam is for the
 * palette and project controls, which need only a small section projection.
 * Optional diagnostics let the structural harness observe this real boundary;
 * the app uses reference equality by default. */
export function createPoolProjection<T>(
  pool: MobxPool,
  read: (pool: MobxPool) => T,
  options: {
    name?: string
    equals?: (before: T, next: T) => boolean
    /** Visited folds retain lazy dependencies, without reading hidden changes. */
    retainWhileInactive?: boolean
  } = {},
) {
  const state = projectionState(pool, read, options)
  const view = {
    /** Hidden owners retain their last paint. A visited fold can also retain
     * its lazy graph: invalidation only marks it dirty until it is revealed. */
    setActive(active: boolean): void {
      if (state.active === active) return
      state.active = active
      state.dirty = true
      if (!active && !state.retainWhileInactive) {
        state.reaction?.dispose()
        state.reaction = null
        _observerFinalizationRegistry.unregister(state)
      }
    },
    getSnapshot(nextRead = state.read): T {
      if (state.read !== nextRead) {
        state.read = nextRead
        state.dirty = true
      }
      if (!state.active) {
        if (state.snapshot === null)
          throw new Error('An inactive projection has no painted snapshot')
        return state.snapshot.value
      }
      if (observeProjection(state) && !state.listeners.size) {
        // React can abandon a render before subscribing. Use the same cleanup
        // as observer components, including its fallback on engines without GC hooks.
        _observerFinalizationRegistry.register(view, state, state)
      }
      refreshProjection(state)
      if (state.error !== null) throw state.error.cause
      return state.snapshot!.value
    },
    subscribe(wake: () => void): () => void {
      const before = state.snapshot,
        error = state.error,
        version = state.version
      if (state.active) observeProjection(state)
      // Lazy reader construction can publish observable initialization during
      // tracking. Settle those real changes before attaching an imperative watch.
      while (state.active && state.dirty) refreshProjection(state)
      _observerFinalizationRegistry.unregister(state)
      const listener = () => wake()
      state.listeners.add(listener)
      // Imperative readers paint before subscribing. A lazy source can finish
      // initialization during that read; publish its newer snapshot at attachment.
      if (
        (before !== null || error !== null || state.version !== version) &&
        (state.snapshot !== before || state.error !== error)
      )
        wake()
      return () => {
        state.listeners.delete(listener)
        releaseProjection(state)
        if (state.reaction !== null && !state.listeners.size)
          _observerFinalizationRegistry.register(view, state, state)
      }
    },
    /** The hook's owner releases retained dependencies when it unmounts. */
    dispose(): void {
      state.reaction?.dispose()
      state.reaction = null
      state.dirty = true
      _observerFinalizationRegistry.unregister(state)
    },
  }
  return view
}

interface ProjectionState<T> {
  readonly pool: MobxPool
  readonly name: string
  readonly equals: (before: T, next: T) => boolean
  readonly retainWhileInactive: boolean
  read: (pool: MobxPool) => T
  snapshot: { value: T } | null
  error: { cause: unknown } | null
  dirty: boolean
  active: boolean
  version: number
  reaction: Reaction | null
  readonly listeners: Set<() => void>
}

/** MobX checks computed staleness before calling a Reaction's invalidator.
 * A hidden retained fold must pause before that check, otherwise marking the
 * snapshot dirty would already have recomputed its entire row graph. */
class ProjectionReaction<T> extends Reaction {
  constructor(
    private readonly state: ProjectionState<T>,
    invalidate: () => void,
  ) {
    super(state.name, invalidate)
  }

  override runReaction_(): void {
    if (!this.state.active && this.state.retainWhileInactive) {
      this.isScheduled = false
      this.state.dirty = true
      this.state.version++
      return
    }
    super.runReaction_()
  }
}

// These helpers stay outside createPoolProjection: reaction closures must not
// share a context with the view, or they would retain the finalization target.
function projectionState<T>(
  pool: MobxPool,
  read: (pool: MobxPool) => T,
  options: {
    name?: string
    equals?: (before: T, next: T) => boolean
    retainWhileInactive?: boolean
  },
): ProjectionState<T> {
  return {
    pool,
    name: options.name ?? 'pool projection',
    equals: options.equals ?? samePoolProjection,
    retainWhileInactive: options.retainWhileInactive ?? false,
    read,
    snapshot: null,
    error: null,
    dirty: true,
    active: true,
    version: 0,
    reaction: null,
    listeners: new Set(),
  }
}

function observeProjection<T>(state: ProjectionState<T>): boolean {
  if (state.reaction !== null) return false
  state.dirty = true
  state.reaction = new ProjectionReaction(state, () => {
    state.dirty = true
    state.version++
    // Filter before notifying React or imperative consumers: equal projections
    // must not trigger owner renders, even when an observed input changes.
    if (state.active && state.listeners.size) {
      const before = state.snapshot,
        error = state.error
      refreshProjection(state)
      if (state.snapshot !== before || state.error !== error)
        for (const listener of [...state.listeners]) listener()
    }
  })
  return true
}

function refreshProjection<T>(state: ProjectionState<T>): void {
  if (!state.dirty) return
  state.dirty = false
  state.error = null
  let next!: T
  state.reaction!.track(() => {
    try {
      next = state.read(state.pool)
    } catch (cause) {
      state.error = { cause }
    }
  })
  if (
    state.error === null &&
    (state.snapshot === null || !state.equals(state.snapshot.value, next))
  )
    state.snapshot = { value: next }
}

function releaseProjection<T>(state: ProjectionState<T>): void {
  if (state.listeners.size) return
  if (!state.active && state.retainWhileInactive) return
  state.reaction?.dispose()
  state.reaction = null
}

/** Structural seam satisfied by the app's StoreProvider runtime. */
export type WorklistRuntime = RowSourceRuntime &
  Pick<
    import('@podium/client-core/runtime-root').ClientRuntime,
    'ui' | 'services' | 'replica' | 'pool' | 'attachPool' | 'api'
  > & {
    readonly live?: import('@podium/client-core/live').LiveStore
    /** Historical corpus harness only; production supplies no manual clock. */
    fixtureClock?: { now(): number; subscribe(tick: (now: number) => void): () => void }
    readonly deviceState?: RoutedUiState
    readonly layout?: import('@podium/client-core/ui').LayoutAccess
    /** This user's LiveStore (POD-5798); machine models read their live fields from it. */
    attachAgentChanges?(source: AgentChangeSource): () => void
  }

/** What the transaction log needs from the runtime beyond the row feed. */
type TransactionsRuntime = WorklistRuntime & {
  readonly principal: { userId: string }
  readonly subscribeOutboxOutcomes: PoolTransactionsPorts['outcomes']
  /** Routes the runtime's queued actions through the log (POD-5432). */
  readonly attachPoolWriter: (writer: PoolTransactions) => () => void
}

/** The transaction log over the app's runtime; fixtures reuse this wiring. */
export function createRuntimeTransactions(runtime: WorklistRuntime): PoolTransactions {
  const rt = runtime as Partial<TransactionsRuntime>
  const outbox = rt.services?.outbox.queue
  const subscribeAddressed = runtime.replica.subscribeAddressedBatch?.bind(runtime.replica)
  if (
    !rt.principal ||
    !outbox ||
    !rt.subscribeOutboxOutcomes ||
    !rt.attachPoolWriter ||
    !subscribeAddressed
  ) {
    throw new Error(
      'Pool transactions require the runtime principal, outbox, outcome and addressed writer seams',
    )
  }
  const transactions = createPoolTransactions({
    // THE STARTS' LAUNCH RECORDS (POD-6408, POD-6410, POD-6411): the attached
    // pool's own effect models, a tracked read the log watches, so the paint
    // reconciles after the publication that moved a record and reads what the
    // pool shows. Unknown while no pool is attached.
    launchEffects: () => {
      const pool = runtime.pool as MobxPool | undefined
      return pool === undefined ? undefined : startEffects(pool)
    },
    userId: rt.principal.userId,
    outbox,
    outcomes: rt.subscribeOutboxOutcomes,
    enqueue: async (kind, input, opts) => {
      await outbox.enqueue(kind, input, opts)
    },
    addressed: subscribeAddressed,
    // POD-7087: a command on a record the device does not hold makes no
    // optimistic change; its result arrives through the feed.
    holds: (entity, id) => {
      const replica = runtime.replica
      if (replica.row === undefined) return true
      // untracked-read: command-target-held
      return untracked(() => replica.row!(entity, id) !== undefined)
    },
    // A new record's placement guess (POD-6400): the held repos whose field
    // matches (an issue's repo by its path). Repos only: a handful of rows, read
    // when a create is reduced, never observed. Any other table answers none.
    known: (entity, field, value) =>
      // untracked-read: fresh-record-placement
      untracked(() => {
        const repos =
          entity === 'repo' ? (runtime.pool as MobxPool | undefined)?.tables.repo : undefined
        if (!repos) return []
        const ids: string[] = []
        for (const [id, row] of repos)
          if ((row as Record<string, unknown>)[field] === value) ids.push(id)
        return ids
      }),
    spawn: {
      userId: asUserId(rt.principal.userId),
      notices: (runtime as unknown as { notices: import('@podium/client-core/notices').NoticeSink })
        .notices,
      sortKey: (target) =>
        runInAction(() => {
          const pool = runtime.pool as MobxPool | undefined
          if (!pool) throw new Error('Pool spawn placement is not attached')
          const issues = pool.queries
            .indexed({
              kind: 'spawnIssues',
              repoPath: target.repoPath,
              ...(target.repoId ? { repoId: target.repoId } : {}),
            })
            // untracked-read: spawn-sort-peek
            .map((id) => omitGone(pool.row('issue', id, 'peek')))
            // The top of the list a new task joins is the sidebar's: open
            // issues that are not proposed, which the device holds whole
            // (POD-7088, design "Position of a new task"). Closed history,
            // which the device does not hold, never takes part.
            .filter(
              (row) =>
                row &&
                typeof row !== 'symbol' &&
                // The sidebar rule tests no time, so no clock is read.
                matchesWhere(SIDEBAR_WHERE, row as unknown as Record<string, unknown>, {
                  now: 0,
                  args: {},
                }),
            )
          return draftSortKey(issues as unknown as IssueViewModel[], target.repoPath, target.repoId)
        }),
    },
  })
  return transactions
}

/** Route the runtime's queued actions through the log; returns the detach. */
export function attachRuntimeWriter(
  runtime: WorklistRuntime,
  transactions: PoolTransactions,
): () => void {
  return (runtime as TransactionsRuntime).attachPoolWriter(transactions)
}

/** The principal's pool owns all client optimism and routes queued runtime
 * actions through its transaction log. The outbox is the single durable queue. */
export function createRuntimeWorklistPool(
  runtime: WorklistRuntime,
  options: {
    sessionPane?: boolean
    shell?: boolean
    preferences?: boolean
    settings?: boolean
    header?: boolean
    startup?: PoolStartup
  } = {},
): WorklistPoolHandle & { readonly transactions: PoolTransactions } {
  const transactions = createRuntimeTransactions(runtime)
  let rows: ReturnType<typeof createRowSource>
  try {
    rows = createRowSource(runtime, runtime.replica, { pending: transactions.pending })
  } catch (error) {
    transactions.dispose()
    throw error
  }
  let stopWriter: (() => void) | undefined
  let handle: WorklistPoolHandle | undefined
  let stopSelection: (() => void) | undefined
  let stopHeader: (() => void) | undefined
  let stopSounds: (() => void) | undefined
  let release: (() => void) | undefined
  let attached: WorklistPoolHandle
  let disposed = false
  let stopWarmList: (() => void) | undefined
  let warmFields: ReturnType<typeof prepareStartup> | undefined
  let finishAttach: () => void
  let startupCompletion: Promise<boolean> | undefined
  try {
    handle = createWorklistPool(
      {
        ...rows.source,
        // The pool's display reader follows first-in-replica order. The
        // replica's unique-only resolver keeps its existing ambiguity rule.
        ...(rows.source.issueIdsByRef
          ? { issueIdByRef: (ref: string) => rows.source.issueIdsByRef!(ref)[0] }
          : {}),
        subscribe: (listener) => rows.source.subscribe(listener),
      },
      { get: () => ({ selectedIssueId: null }), subscribe: () => () => {} },
      // POD-5423: the worklist's lanes are filed only while a screen that
      // draws them holds them (its pool screen's attachment) or reads them.
      {
        settings: options.settings,
        worklist: 'demand',
        ...(runtime.fixtureClock ? { clock: new DeadlineClock(runtime.fixtureClock.now()) } : {}),
      },
      'worklist',
      options.startup,
    )
    if (runtime.live) handle.pool.bindLive(runtime.live)
    handle.pool.bindUi(runtime.ui)
    attached = handle
    const activeHandle = handle
    const attachReadSources = () => {
      const pool = activeHandle.pool
      issueSearch(pool).bind((input) => runtime.api.issues.searchNormalized.query(input))
      const principal = runtime.principal
      let stopLayout: () => void = () => {}
      if (runtime.layout && principal) {
        const layout = runtime.layout
        const readLayout = (key: string) => {
          const model = pool.model('userLayout', layoutRowId(asUserId(principal.userId), key))
          return model && typeof model !== 'symbol' && !('reason' in model)
            ? model.value
            : undefined
        }
        stopLayout = layout.attach(readLayout)
        pool.bindLayout({
          read: readLayout,
          ready: (key) =>
            typeof pool.model('userLayout', layoutRowId(asUserId(principal.userId), key)) !==
            'symbol',
          write: (key, value) => layout.set(key, value),
        })
      }
      const disposePool = activeHandle.dispose.bind(activeHandle)
      activeHandle.dispose = () => {
        stopLayout()
        disposePool()
      }
      // This module loads behind the host's graph import. Register the screen
      // companions before it publishes the pool; eager hooks acquire only types.
      if (options.sessionPane) sessionPaneView(activeHandle.pool)
      if (options.shell) shellViews(activeHandle.pool)
      if (options.preferences || options.settings) {
        if (!runtime.deviceState)
          throw new Error('Preferences require the existing runtime UI owner')
        attachPreferenceSource(activeHandle.pool, runtime.deviceState)
      }
      if (options.settings) {
        const owner = { ui: runtime.ui, replica: runtime.replica }
        if (owner.replica === undefined || owner.ui === undefined) {
          throw new Error('Settings require the existing runtime replica and window owner')
        }
        // Machines and repositories come from the replica's records (POD-6644);
        // the provider runtime owns the window field checked above.
        attachSettingsSource(activeHandle.pool, { ui: owner.ui, replica: owner.replica })
      }
      if (options.header)
        stopHeader = attachHeaderSource(
          activeHandle.pool,
          runtime as Parameters<typeof attachHeaderSource>[1],
        )
    }
    // Read-side sources follow each bounded admission. Global runtime writers
    // and sounds wait for the full graph, so unrelated pending starts are safe.
    attachReadSources()
    finishAttach = () => {
      const agentPool = activeHandle.pool
      stopSounds = runtime.attachAgentChanges?.({
        changes: () => agentPool.sessionAgentChanges,
        archived: (id) => agentPool.sessionArchiveField(id) === true,
      })
      if (runtime.fixtureClock) {
        const stopClock = runtime.fixtureClock.subscribe((value) =>
          activeHandle.pool.clock.advance(value),
        )
        const previousStop = stopSounds
        stopSounds = () => {
          stopClock()
          previousStop?.()
        }
      }
      // One action: the bind paints the starts queued before a reload, which
      // place their task by this pool, and the log's launch watch first reads
      // this pool's effects with the feed bound to judge them by.
      attached = activeHandle
      runInAction(() => {
        release = runtime.attachPool(agentPool, () => dispose())
        transactions.bind(rows)
      })
      activeHandle.pool.attachTransactions(transactions, true)
      stopWriter = attachRuntimeWriter(runtime, transactions)
    }
    if (!activeHandle.startup) finishAttach()
  } catch (error) {
    stopSelection?.()
    stopSounds?.()
    stopWriter?.()
    stopHeader?.()
    stopWarmList?.()
    stopWarmList = undefined
    warmFields?.dispose()
    handle?.dispose()
    transactions.dispose()
    release?.()
    rows.dispose()
    throw error
  }
  function dispose(): void {
    if (disposed) return
    disposed = true
    // First: no action may reach a log that is going away.
    stopWriter?.()
    stopSelection?.()
    stopSounds?.()
    stopHeader?.()
    stopWarmList?.()
    stopWarmList = undefined
    warmFields?.dispose()
    // Let go of the pool before it empties its tables: the log's launch
    // watch then has nothing to judge, rather than every start gone.
    try {
      attached.dispose()
    } finally {
      transactions.dispose()
      rows.dispose()
    }
  }
  const warm = attached.startup
  return {
    pool: attached.pool,
    transactions,
    ...(warm
      ? {
          startup: {
            load: warm.load?.bind(warm),
            prioritize: warm.prioritize?.bind(warm),
            finish(): Promise<boolean> {
              if (startupCompletion) return startupCompletion
              startupCompletion = Promise.resolve().then(async () => {
                try {
                  if (!(await warm.finish()) || disposed) return false
                  stopWarmList = await attached.pool.worklist.retainInBatches(
                    options.startup!.yieldToHost,
                  )
                  if (disposed) {
                    stopWarmList()
                    stopWarmList = undefined
                    return false
                  }
                  finishAttach()
                  warmFields = prepareStartup(attached.pool, options.startup!.yieldToHost, {
                    header: options.header,
                    issueIds: options.startup!.issueIds,
                  })
                  await warmFields.ready
                  if (disposed) return false
                  return true
                } catch (error) {
                  dispose()
                  throw error
                }
              })
              return startupCompletion
            },
            release(): void {
              void warmFields?.release().catch(() => warmFields?.dispose())
              stopWarmList?.()
              stopWarmList = undefined
            },
          },
        }
      : {}),
    dispose: () => {
      if (release) release()
      else dispose()
    },
  }
}
