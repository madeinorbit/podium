/**
 * The executor: what a repository is bound to [POD-3248, spec §3.1].
 *
 * `store.x` is the repository set bound to the ROOT executor and it routes
 * ambiently — with no transaction context a call runs on the root through the
 * scheduler, with a live context it runs on that transaction, with a dead token
 * it rejects. `tx.x` is the same classes bound to a transaction and is the
 * explicit form inside the store and the kernel. Services keep their narrowed
 * dependency lambdas and their call shapes; nothing they hold changes.
 *
 * THE OBJECT REPOSITORIES TAKE is `{ drizzle, transact, read, context }`:
 *   drizzle — the query-layer client, bound to whatever scope the executor is.
 *             The root's client resolves the scope PER STATEMENT, which is what
 *             makes ambient routing possible at all; a client that closed over a
 *             connection could not do it.
 *   transact/read — methods, never the raw handle.
 *   context — the workspace the scope is for, or the global context [POD-6959
 *             design 2.4]. Every transaction carries one (see {@link StoreContext}).
 *
 * The prototype's client is `QueryClient` because no query layer exists yet —
 * this issue lands before it, deliberately, so the interfaces stop moving. What
 * the shape fixes is that the client is BUILT FROM A ROUTER and is therefore
 * scope-bound.
 */

import type { WorkspaceId } from '@podium/model'
import { GLOBAL_CONTEXT, type StoreContext } from './transaction-context'

export { GLOBAL_CONTEXT, type StoreContext, workspaceContext } from './transaction-context'

import {
  ALWAYS_ALIVE,
  assertAddressable,
  assertJoinable,
  closeFrame,
  createFrame,
  createInFlight,
  currentScope,
  currentStoreContext,
  poisonUnit,
  rootStatementContext,
  runInScope,
  type StoreScope,
  settleInFlight,
  type TransactionFrame,
} from './context'
import type {
  BatchRouter,
  DriverSession,
  Lane,
  QueryClient,
  Statement,
  StatementResult,
  StatementRouter,
  StoreDriver,
} from './driver'
import {
  AbandonedNestedTransactionError,
  ExclusiveInsideLeaseError,
  NoPostCommitScopeError,
  PostCommitError,
  StaleTransactionError,
  StoreExecutorError,
  StoreUnhealthyError,
  TransactionPoisonedError,
  WriteInsideReadLeaseError,
} from './errors'
import {
  type CommitRegistration,
  type PostCommitRegistrar,
  PostCommitRegistry,
  PostCommitRunner,
  type PostCommitStep,
} from './post-commit'
import { assertReadBatchIntent, batchRead } from './read-batch'
import {
  createScheduler,
  type Lease,
  type Scheduler,
  type WatchdogOptions,
  type WorkspaceReadLeases,
} from './scheduler'
import { type QueryLayer, type StoreQueries, storeQueriesOver } from './sync-drizzle'

/**
 * Register an external effect (mechanism 3) that must not run inside an open
 * span, from code that is reached BOTH inside a span and outside one.
 *
 * The event log's feed announcement and the mail nudge are called from a span body on one path and from a plain handler
 * on another, and the honest answer differs: inside a span the effect waits for
 * the commit, outside one there is nothing to wait for and deferring it would
 * change when the caller's own next line observes it. So with no span open the
 * step RUNS NOW.
 *
 * AND IT RUNS UNGUARDED, which is the asymmetry worth stating rather than
 * hiding. Mechanism 3 isolates an effect because the transaction has already
 * committed and a socket failure must not be reported as a rollback. Outside a
 * transaction there is no commit to protect, and catching there would be a
 * behaviour change at every one of these sites — the event log's listener call
 * is deliberately unguarded today, precisely so a wiring fault surfaces instead
 * of leaving a pane that silently never updates.
 *
 * A read scope is treated as "no span": it commits nothing, so there is nothing
 * for the effect to follow, which is the same argument `postCommit()` makes
 * when it refuses one.
 */
export function afterCommit(step: PostCommitStep, label: string): void {
  const scope = currentScope()
  if (scope.kind !== 'transaction' || scope.frame.lane === 'read' || !addressable(scope.frame)) {
    void step()
    return
  }
  scope.frame.postCommit.effect(step, label)
}

/**
 * Register a DURABLE FOLLOW-UP (mechanism 2) from a tail that may already be
 * outside the commit it follows.
 *
 * Like {@link afterCommit}, a caller inside an enclosing span registers on that
 * span so a rollback discards the work and a commit drains it afterwards. When
 * no span is open, the caller is already on the far side of its commit, so the
 * step runs now. Unlike an external effect, its failure remains visible and is
 * wrapped with the committed guarantee: retrying the original write would be
 * wrong even though its follow-up failed.
 */
export async function followUpAfterCommit(step: PostCommitStep, label: string): Promise<void> {
  const scope = currentScope()
  if (scope.kind === 'transaction' && scope.frame.lane !== 'read' && addressable(scope.frame)) {
    scope.frame.postCommit.followUp(step, label)
    return
  }
  try {
    // AWAITED, and this is the decision merge-steps section 2 left open. A
    // mechanism-2 step is async by design (POD-3467) and the in-span drain
    // already awaits it; the no-span path used to REFUSE a thenable instead,
    // which is why every async follow-up reaching it failed. Running it now
    // means running it to completion, or the caller is told a durable
    // follow-up landed while it is still in flight (POD-3499).
    await step()
  } catch (error) {
    throw new PostCommitError(
      'follow-up',
      `durable follow-up "${label}" failed after the transaction committed`,
      error,
    )
  }
}

/**
 * Is a unit of work open whose COMMIT a fold must wait for [POD-3328]?
 *
 * The same predicate {@link afterCommit} applies, named so a caller can ask
 * BEFORE it stages anything. A read scope answers false for the reason
 * `postCommit()` refuses one: a read commits nothing, so there is nothing to
 * wait for.
 */
export function spanOpen(): boolean {
  return openSpanFrame() !== undefined
}

/**
 * The frame of the open write span {@link spanOpen} answers about, or undefined.
 *
 * The innermost one: a savepoint is its own frame. That is what lets a memo
 * keyed on it die with a savepoint that rolls back, while its parent's memo
 * survives (`operation-loader.ts`, POD-6189).
 */
export function openSpanFrame(): TransactionFrame | undefined {
  const scope = currentScope()
  return scope.kind === 'transaction' && scope.frame.lane !== 'read' && addressable(scope.frame)
    ? scope.frame
    : undefined
}

/**
 * Register a COMMIT APPLICATION (mechanism 1) — the baseline fold and the
 * mandatory cache invalidations — to run after the outermost commit.
 *
 * Unlike {@link afterCommit} this refuses when there is no span, rather than
 * running the step now. A commit application is an invariant of a commit that
 * happened; a caller with no span open has no commit to hang one off, and
 * {@link spanOpen} is how it finds that out before it stages the work.
 */
export function applyAfterCommit(step: PostCommitStep, label: string): CommitRegistration {
  const scope = currentScope()
  if (!spanOpen() || scope.kind !== 'transaction') {
    throw new Error(
      `commit application "${label}" was registered with no open transaction scope: there is ` +
        'nothing for it to follow (POD-3328).',
    )
  }
  // The handle is what lets a staged value see a MIDDLE span's rollback while
  // the outer span carries on: `spanOpen()` still answers true there, and only
  // this registration knows its own registry was discarded [POD-3364].
  return scope.frame.postCommit.applyCommit(step, label)
}

/** `assertAddressable` as a predicate: is this frame still the one to register on? */
function addressable(frame: TransactionFrame): boolean {
  try {
    assertAddressable(frame)
    return true
  } catch {
    return false
  }
}

export interface StoreExecutor<TClient = QueryClient> {
  readonly drizzle: TClient
  /**
   * THE SYNCHRONOUS QUERY CAPABILITY: a drizzle instance and a transaction that
   * return values rather than promises. Present when the handle is bun-backed,
   * which is every path that builds a SessionStore.
   *
   * It exists because a local SQLite handle IS synchronous, and repositories are
   * synchronous today. Its asynchronous counterpart is {@link StoreExecutor.drizzle}
   * with {@link StoreExecutor.transact}, which is what a networked backend requires.
   * B1 moves repositories from this pair to that one; the query bodies are the same
   * either way, which is what makes the existing suite the flip's oracle.
   */
  readonly queries: StoreQueries
  /** The context of the scope this executor is bound to; the root's is the global context. */
  readonly context: StoreContext
  /**
   * Open a write transaction, or join the one open. `context` is what the
   * transaction is for: at the root it opens with it (the global context when
   * omitted); nested, it must be joinable ({@link assertJoinable}).
   */
  transact<T>(fn: (tx: StoreExecutor<TClient>) => Promise<T>, context?: StoreContext): Promise<T>
  read<T>(fn: (tx: StoreExecutor<TClient>) => Promise<T>, context?: StoreContext): Promise<T>
}

export interface StoreDiagnostics {
  /** Post-commit runners still owned: those still draining or still settling effects. */
  readonly retainedRunners: number
  /** Workspaces with an after-commit effect in flight (POD-8089). */
  readonly workspacesWithEffects: number
  /** Workspaces marked unhealthy and not yet released (POD-8089). */
  readonly unhealthyWorkspaces: number
  /** Workspaces holding a read lease now (POD-8093). */
  readonly leasedWorkspaces: number
}

export interface StoreHealth {
  readonly healthy: boolean
  readonly error: unknown
}

export interface RootStoreExecutor<TClient = QueryClient> extends StoreExecutor<TClient> {
  /** Nothing else runs: migration, checkpoint, backup, the transfer fence, close. */
  exclusive<T>(fn: (session: DriverSession) => Promise<T>): Promise<T>
  /**
   * The one deliberate committed-view read from inside a body. It runs on a
   * connection outside the lanes, so it sees the committed rows and not the
   * open transaction's — which is the whole point, and why a driver without a
   * reader connection refuses it instead of quietly returning the body's own
   * uncommitted writes.
   */
  outsideTransaction<T>(fn: (view: StoreExecutor<TClient>) => Promise<T>): Promise<T>
  readonly scheduler: Scheduler
  readonly health: StoreHealth
  /**
   * What the executor is still holding. `retainedRunners` is the one that grows
   * with lifetime write volume if a runner is ever kept past its work, so it is
   * the number a leak test can pin (spec §3.3).
   */
  readonly diagnostics: StoreDiagnostics
  /** Every external effect started on any lease so far has settled. */
  effectsSettled(): Promise<void>
  /**
   * Every external effect started for `workspaceId`'s work so far has settled, including
   * those such an effect starts (POD-8089). Another workspace's effects are not waited for.
   */
  workspaceEffectsSettled(workspaceId: WorkspaceId): Promise<void>
  /**
   * `listener` runs once when a commit application of `workspaceId`'s work fails and marks
   * that workspace unhealthy (POD-8089). Returns the unsubscribe.
   */
  onWorkspaceUnhealthy(
    listener: (workspaceId: WorkspaceId, error: unknown, label: string) => void,
  ): () => void
  /** Whether `workspaceId` is marked unhealthy (the handle's own flag aside). */
  workspaceHealthy(workspaceId: WorkspaceId): boolean
  /**
   * Forget `workspaceId`'s unhealthy mark: its store was released, so the memory that no
   * longer matched the database is gone, and a fresh open starts healthy.
   */
  clearWorkspaceHealth(workspaceId: WorkspaceId): void
  /**
   * Mechanism 3 from wherever the caller stands [POD-6226]. Inside a write span
   * it registers on that span, exactly as {@link afterCommit} does. At the root
   * the caller is already past its commit, so it starts now, but on a span
   * effect's terms rather than afterCommit's bare `void step()`: retained
   * through the drain, isolated to the effect sink, and waited for by `close()`.
   * Without that, an effect still reading when `close()` began draining had its
   * read refused, and the refusal surfaced as an unhandled rejection.
   */
  effect(step: PostCommitStep, label: string, context?: StoreContext): void
  close(persist?: () => Promise<void>): Promise<void>
}

/**
 * The stack where a scope is being opened, captured in the CALLER's own turn.
 *
 * It has to happen here, at the `transact`/`read` entry point, and not inside
 * `createFrame`: by the time a frame exists the scheduler has awaited admission
 * and the connection open, so the caller's frames are gone and a capture taken
 * there names the executor's own internals. `scheduler.ts` captures its watchdog
 * stack before queueing for the same reason.
 *
 * Unconditional, unlike the watchdog's. It costs one `Error.stack` per scope —
 * measured at ~1.1µs on this runtime, against a SQLite round trip — and the one
 * thing POD-3802 proves is that a diagnostic nobody turned on is a diagnostic
 * nobody has.
 */
function captureOpenSite(): string {
  return new Error('Transaction scope opened').stack ?? ''
}

/**
 * One refused operation, as the report sink sees it [POD-3805].
 *
 * `label` is the operation that was refused (`statement`, `batch`, `transact`,
 * `read`), in the same spirit as `effectSink`'s label. `frameId` and `lane` name
 * the scope it addressed, when the seam had one in hand.
 */
export interface StoreRefusal {
  readonly error: StoreExecutorError
  readonly label: string
  readonly frameId?: number
  readonly lane?: Lane
  /** See {@link StoreExecutorError.openedAt} — lifted off the error for the sink. */
  readonly openedAt?: string
  /** See {@link StoreExecutorError.nestedOpenedAt}. */
  readonly nestedOpenedAt?: string
}

export interface StoreExecutorOptions<TClient> {
  driver: StoreDriver<TClient>
  /**
   * The drizzle dialect and tables the store's queries build on [POD-6979]. Defaults
   * to SQLite's; it must match the driver's `dialect` (absent means `sqlite`).
   */
  queryLayer?: QueryLayer
  startOpen?: boolean
  /** One second preserves a fast restart while giving ordinary effects time to finish. */
  effectDrainGraceMs?: number
  drainGraceMs?: number
  watchdog?: WatchdogOptions
  /** Read leases per workspace (POD-8093, scheduler.ts). */
  workspaceReads?: WorkspaceReadLeases
  now?: () => number
  /** Mechanism 3's report sink. Failures are reported, never rethrown. */
  effectSink?: (error: unknown, label: string) => void
  /**
   * Called ONCE for every operation the executor refuses, at the source.
   *
   * A refusal is visible to the caller by definition, and that was the problem:
   * POD-3802's refusal reached the operator as Drizzle's `Failed query: …`
   * wrapper and left no server-side trace at all. This hook is the one line per
   * refusal that makes it greppable — see `store.ts` for the production wiring.
   * Reported, never rethrown, like every other sink here.
   */
  onRefusal?: (refusal: StoreRefusal) => void
  /** Called when mechanism 1 fails and the store becomes unhealthy. */
  onUnhealthy?: (error: unknown, label: string) => void
  /**
   * A report sink (`effectSink`, `onUnhealthy`) threw. Sinks are called through
   * a guard so an adapter that throws cannot turn an isolated post-commit
   * failure into an unmarked rejection of a committed write.
   */
  onReportFailure?: (error: unknown, label: string) => void
}

/**
 * The registrar for the three post-commit mechanisms, from inside a body.
 * Registered on the innermost open scope; a savepoint's registrations merge
 * into its parent when it releases and are discarded when it rolls back,
 * because a savepoint release is not a commit.
 */
export function postCommit(): PostCommitRegistrar {
  const scope = currentScope()
  if (scope.kind !== 'transaction') {
    throw new NoPostCommitScopeError(
      'postCommit() needs an open transaction scope: there is nothing for the work to follow',
    )
  }
  if (scope.frame.lane === 'read') {
    // A read scope never commits, so `runTopLevel` is given no runner and its
    // registry is dropped on the floor. Registering here USED to succeed and
    // then silently do nothing, which is the worst of the three outcomes: a
    // refusal is visible and a drain is correct.
    throw new NoPostCommitScopeError(
      'postCommit() inside a read scope: a read commits nothing, so there is nothing for the ' +
        'work to follow. Open the write scope at the top of the operation instead.',
    )
  }
  assertAddressable(scope.frame)
  return scope.frame.postCommit
}

export function createStoreExecutor<TClient>(
  options: StoreExecutorOptions<TClient>,
): RootStoreExecutor<TClient> {
  const { driver } = options
  const driverDialect = driver.dialect ?? 'sqlite'
  if (options.queryLayer !== undefined && options.queryLayer.dialect !== driverDialect) {
    throw new Error(
      `a ${options.queryLayer.dialect} query layer cannot run on a ${driverDialect} driver`,
    )
  }
  // A driver of another engine with no layer still runs raw statements; only the
  // repository query capability needs the layer, so that refuses when asked for.
  const layerMissing = options.queryLayer === undefined && driverDialect !== 'sqlite'
  const effectSink =
    options.effectSink ??
    (() => {
      /* dropped by default; the server injects a logger */
    })
  /**
   * Call a report sink without letting it become the failure it was reporting.
   * The same guard `PostCommitRunner` uses, for the same reason: an adapter
   * that throws must not turn an isolated failure into a rejection of an
   * already-committed write.
   */
  function report(error: unknown, label: string): void {
    try {
      effectSink(error, label)
    } catch (sinkError) {
      try {
        options.onReportFailure?.(sinkError, label)
      } catch {
        /* the last-resort sink threw; there is nowhere further to report it */
      }
    }
  }
  /**
   * Refusals already reported, so a refusal is logged ONCE however many layers
   * rethrow it. A statement refused inside a body rejects the body, and the body's
   * error rejects the transaction — the same object arriving at three seams. One
   * line per refusal is the contract; four lines for one refusal would be worse
   * than none, because an operator counting them would be counting layers.
   *
   * Weakly held: the entry dies with the error it describes.
   */
  const reportedRefusals = new WeakSet<StoreExecutorError>()
  /**
   * Report a refusal at the innermost seam that raised it. Anything that is not a
   * refusal passes through untouched — a driver failure is the caller's business
   * and is not the executor saying no.
   */
  function reportRefusal(error: unknown, label: string, frame?: TransactionFrame): void {
    if (!(error instanceof StoreExecutorError)) return
    if (reportedRefusals.has(error)) return
    reportedRefusals.add(error)
    try {
      options.onRefusal?.({
        error,
        label,
        ...(frame ? { frameId: frame.id, lane: frame.lane } : {}),
        ...(error.openedAt === undefined ? {} : { openedAt: error.openedAt }),
        ...(error.nestedOpenedAt === undefined ? {} : { nestedOpenedAt: error.nestedOpenedAt }),
      })
    } catch (sinkError) {
      try {
        options.onReportFailure?.(sinkError, label)
      } catch {
        /* the last-resort sink threw; there is nowhere further to report it */
      }
    }
  }
  const scheduler = createScheduler({
    driver: driver as StoreDriver<unknown>,
    watchdog: options.watchdog,
    drainGraceMs: options.drainGraceMs,
    startOpen: options.startOpen,
    now: options.now,
    ...(options.workspaceReads ? { workspaceReads: options.workspaceReads } : {}),
    // Publication is flushed on idle, and idle is raised from inside the
    // release of the operation that just committed. Reported, never rethrown.
    onIdleFailure: (error) => report(error, 'scheduler-idle'),
  })
  const runners = new Set<PostCommitRunner>()
  let healthy = true
  let healthError: unknown
  /**
   * HEALTH PER WORKSPACE (POD-8089, design 4.3). A commit application writes memory that one
   * workspace's objects own (its store's repositories, its registry, its ledger), so when
   * one of a workspace's fails, only that workspace's projection is wrong: its work is
   * refused until its store is released, and every other workspace goes on. A failure in
   * work that names no workspace keeps the whole-handle flag above.
   */
  const unhealthyWorkspaces = new Map<WorkspaceId, unknown>()
  const workspaceUnhealthyListeners = new Set<
    (workspaceId: WorkspaceId, error: unknown, label: string) => void
  >()
  /** Each workspace's after-commit effects in flight; an empty set is removed. */
  const workspaceEffects = new Map<WorkspaceId, Set<Promise<void>>>()

  function markUnhealthy(error: unknown, label: string, context?: StoreContext): void {
    if (context?.kind === 'workspace') {
      const workspaceId = context.workspaceId
      if (!unhealthyWorkspaces.has(workspaceId)) {
        unhealthyWorkspaces.set(workspaceId, error)
        for (const listener of [...workspaceUnhealthyListeners]) {
          try {
            listener(workspaceId, error, label)
          } catch (listenerError) {
            report(listenerError, label)
          }
        }
      }
    } else {
      healthy = false
      healthError = error
    }
    options.onUnhealthy?.(error, label)
  }

  /**
   * Refuse work on an unhealthy handle, or of an unhealthy workspace. `context` is the
   * work's when the caller knows it; otherwise the open transaction's, or the workspace of
   * the root statement being run.
   */
  function assertHealthy(context?: StoreContext): void {
    if (!healthy) {
      throw new StoreUnhealthyError(
        'the store is unhealthy: a commit application failed, so the in-memory projection no ' +
          'longer matches the database. A reseed or a restart is required.',
        healthError,
      )
    }
    if (unhealthyWorkspaces.size === 0) return
    const work = context ?? currentStoreContext() ?? rootStatementContext()
    if (work?.kind !== 'workspace' || !unhealthyWorkspaces.has(work.workspaceId)) return
    throw new StoreUnhealthyError(
      `workspace ${work.workspaceId} is unhealthy: a commit application of its work failed, so ` +
        'its in-memory projection no longer matches the database. Its store must be released ' +
        'and opened again.',
      unhealthyWorkspaces.get(work.workspaceId),
    )
  }

  function trackEffect(settled: Promise<void>, context: StoreContext | undefined): void {
    if (context?.kind !== 'workspace') return
    const workspaceId = context.workspaceId
    let inFlight = workspaceEffects.get(workspaceId)
    if (inFlight === undefined) {
      inFlight = new Set()
      workspaceEffects.set(workspaceId, inFlight)
    }
    const set = inFlight
    set.add(settled)
    void settled.finally(() => {
      set.delete(settled)
      if (set.size === 0 && workspaceEffects.get(workspaceId) === set)
        workspaceEffects.delete(workspaceId)
    })
  }

  /**
   * A runner belongs to ONE root operation, so the executor may only own it
   * while it still has work. Held past that it is a leak with two costs: a
   * queue, an effect set and an option closure retained per committed or
   * rolled-back write for the lifetime of the process, and an `effectsSettled()`
   * that scans every runner the store has ever created.
   *
   * Retirement waits for the effects, because they outlive the drain by design:
   * dropping the runner at the end of the drain would make `effectsSettled()`
   * blind to exactly the work it exists to wait for.
   */
  async function retire(runner: PostCommitRunner): Promise<void> {
    try {
      await runner.effectsSettled()
    } finally {
      runners.delete(runner)
    }
  }

  function newRunner(active: () => boolean): PostCommitRunner {
    const runner = new PostCommitRunner({
      active,
      markUnhealthy,
      onEffect: trackEffect,
      effectSink,
      runEffect: (body) => scheduler.retain(body),
      ...(options.onReportFailure ? { onReportFailure: options.onReportFailure } : {}),
    })
    runners.add(runner)
    return runner
  }

  /**
   * The ambient router. One statement, resolved against the scope it is issued
   * in — this is the mechanism the whole "root set routes ambiently" sentence
   * rests on.
   */
  const readBatchOwner = {}
  const rootReadScope = {}
  const ambientRouter: StatementRouter = async (statement) => {
    const scope = currentScope()
    try {
      return await routeStatement(statement, scope)
    } catch (error) {
      reportRefusal(error, 'statement', scope.kind === 'transaction' ? scope.frame : undefined)
      throw error
    }
  }

  /**
   * The workspace a statement is for, read in the caller's own turn: inside the scheduler's
   * admission the ambient storage may be whoever released the slot.
   */
  function statementContext(scope: StoreScope): StoreContext | undefined {
    return scope.kind === 'transaction' ? scope.frame.context : rootStatementContext()
  }

  async function routeStatement(statement: Statement, scope: StoreScope): Promise<StatementResult> {
    const work = statementContext(scope)
    assertHealthy(work)
    assertReadBatchIntent(statement)
    if (scope.kind === 'transaction') {
      assertAddressable(scope.frame)
      assertWritable(scope.frame, [statement])
      return await scope.frame.unit.inFlight.track(
        async () => await executeInFrame(statement, scope.frame),
      )
    }
    if (scope.kind === 'post-commit') {
      // The transaction is closed, so this is a root statement — but it stays
      // on the held lease, inside the scheduler's ordered operation.
      assertDraining(scope)
      return await scope.inFlight.track(
        async () =>
          await (batchRead(readBatchOwner, scope, statement, async (statements) =>
            statements.length === 1
              ? [await scope.lease.session.execute(statement)]
              : await scope.lease.session.executeBatch(statements),
          ) ?? scope.lease.session.execute(statement)),
      )
    }
    if (statement.intent === 'read') {
      const batched = batchRead(
        readBatchOwner,
        rootStatementContext() ?? rootReadScope,
        statement,
        async (statements) =>
          await scheduler.run('read', async (lease) => {
            assertHealthy(work)
            return statements.length === 1
              ? [await lease.session.execute(statement)]
              : await lease.session.executeBatch(statements)
          }),
      )
      if (batched) return await batched
    }
    const lane: Lane = laneFor([statement])
    return await scheduler.run(lane, async (lease) => {
      // AGAIN, on the far side of admission. The check above ran when the call
      // was made; a write can sit in the queue behind the very transaction
      // whose commit application fails, and mechanism 1 says the store refuses
      // further work from that moment — including work already waiting.
      assertHealthy(work)
      return lane === 'write'
        ? await lease.atomicWrite(async () => await lease.session.execute(statement))
        : await lease.session.execute(statement)
    })
  }

  /**
   * The post-commit half of the token rule. The lease is released when the
   * drain ends, so a continuation that resolves after it — a follow-up promise
   * the drain did not await — must be refused rather than issued on a
   * connection the scheduler has already handed back.
   */
  function assertDraining(scope: { active(): boolean }): void {
    if (scope.active()) return
    throw new StaleTransactionError(
      'the post-commit scope this operation addressed has ended, so its lease is released. ' +
        'A promise the post-commit work did not await is the usual cause.',
    )
  }

  /**
   * The batch form of the ambient router. Same three routes, one driver call —
   * a batch that resolved its scope per statement would be N round trips again
   * and would lose the atomicity the batch is for.
   */
  const ambientBatchRouter: BatchRouter = async (statements) => {
    const scope = currentScope()
    try {
      return await routeBatch(statements, scope)
    } catch (error) {
      reportRefusal(error, 'batch', scope.kind === 'transaction' ? scope.frame : undefined)
      throw error
    }
  }

  async function routeBatch(
    statements: readonly Statement[],
    scope: StoreScope,
  ): Promise<readonly StatementResult[]> {
    const work = statementContext(scope)
    assertHealthy(work)
    for (const statement of statements) assertReadBatchIntent(statement)
    if (scope.kind === 'transaction') {
      assertAddressable(scope.frame)
      assertWritable(scope.frame, statements)
      return await scope.frame.unit.inFlight.track(
        async () => await scope.frame.lease.session.executeBatch(statements),
      )
    }
    if (scope.kind === 'post-commit') {
      assertDraining(scope)
      return await scope.inFlight.track(
        async () => await scope.lease.session.executeBatch(statements),
      )
    }
    const lane = laneFor(statements)
    return await scheduler.run(lane, async (lease) => {
      assertHealthy(work)
      return lane === 'write'
        ? await lease.atomicWrite(async () => await lease.session.executeBatch(statements))
        : await lease.session.executeBatch(statements)
    })
  }

  /**
   * The lane a root statement or batch takes, from DECLARED intent.
   *
   * NEVER FROM `method` (spec §6 rule 2, POD-3318): drizzle emits `all` for an
   * `INSERT ... RETURNING`, so a lane chosen from the method sends a write past
   * the single write slot and, on a driver with `openReader`, onto a read-only
   * connection. Anything that writes takes the write lane; a batch is one
   * transaction, so one writing statement in it is enough.
   */
  function laneFor(statements: readonly Statement[]): Lane {
    return statements.some((statement) => statement.intent === 'write') ? 'write' : 'read'
  }

  /**
   * A read scope may not be written on.
   *
   * The lane was chosen when the scope opened: a read lease opens no
   * transaction, so a write issued on it AUTOCOMMITS — outside the unit of
   * work, unrollbackable, and on a driver whose read lane is a separate
   * connection, on the wrong one. `read()` is a promise about what the body
   * does, and this is what keeps it one.
   */
  function assertWritable(frame: TransactionFrame, statements: readonly Statement[]): void {
    if (frame.lane !== 'read') return
    if (!statements.some((statement) => statement.intent === 'write')) return
    throw new WriteInsideReadLeaseError(
      `a write was issued inside read scope ${frame.id}: a read lease opens no transaction, so ` +
        'the statement would autocommit outside any unit of work. Open the write scope at the ' +
        'top of the operation instead.',
    )
  }

  function frameRouter(frame: TransactionFrame): StatementRouter {
    return async (statement) => {
      try {
        assertHealthy(frame.context)
        assertReadBatchIntent(statement)
        assertAddressable(frame)
        assertWritable(frame, [statement])
      } catch (error) {
        reportRefusal(error, 'statement', frame)
        throw error
      }
      return await frame.unit.inFlight.track(async () => await executeInFrame(statement, frame))
    }
  }

  function frameBatchRouter(frame: TransactionFrame): BatchRouter {
    return async (statements) => {
      try {
        assertHealthy(frame.context)
        for (const statement of statements) assertReadBatchIntent(statement)
        assertAddressable(frame)
        assertWritable(frame, statements)
      } catch (error) {
        reportRefusal(error, 'batch', frame)
        throw error
      }
      return await frame.unit.inFlight.track(
        async () => await frame.lease.session.executeBatch(statements),
      )
    }
  }

  async function executeInFrame(
    statement: Statement,
    frame: TransactionFrame,
  ): Promise<StatementResult> {
    return await (batchRead(readBatchOwner, frame, statement, async (statements) =>
      statements.length === 1
        ? [await frame.lease.session.execute(statement)]
        : await frame.lease.session.executeBatch(statements),
    ) ?? frame.lease.session.execute(statement))
  }

  const boundExecutors = new WeakMap<TransactionFrame, StoreExecutor<TClient>>()

  function executorForFrame(frame: TransactionFrame): StoreExecutor<TClient> {
    const cached = boundExecutors.get(frame)
    if (cached) return cached
    const bound: StoreExecutor<TClient> = {
      drizzle: driver.client(frameRouter(frame), frameBatchRouter(frame)),
      get queries() {
        return root.queries
      },
      context: frame.context,
      transact: async (fn, context) => await transactOn(frame, fn, captureOpenSite(), context),
      read: async (fn, context) => await readOn(frame, fn, context),
    }
    boundExecutors.set(frame, bound)
    return bound
  }

  /** A frame over a session that the scheduler does not lease (the reader). */
  function detachedLease(session: DriverSession): Lease {
    // No transaction and no scheduler slot: the reader connection is its own
    // snapshot, so `begin` has nothing to open and nothing to retry.
    return {
      id: 0,
      lane: 'read',
      active: ALWAYS_ALIVE,
      session,
      begin: async () => undefined,
      // Nothing to acquire and nothing to serialise against: a read on the
      // reader connection has no write lock to be busy for.
      atomicWrite: (attempt) => attempt(),
      // No scheduler slot means no watchdog watches this lease, so both clocks
      // are reported as the constant they are rather than as a measurement
      // nothing reads.
      heldMs: () => 0,
      idleMs: () => 0,
    }
  }

  /**
   * The lease this transaction runs on went back to the scheduler while one of
   * its own awaits was still in flight. Nothing further may touch the session:
   * it is not ours any more, and on a reusable remote client a statement issued
   * now executes on whoever holds it next.
   */
  function leaseReleased(frame: TransactionFrame): StaleTransactionError {
    return new StaleTransactionError(
      'the post-commit scope this transaction was started from has ended, so the lease it runs ' +
        'on is released. A follow-up that did not return its transaction promise is the usual ' +
        'cause.',
      { openedAt: frame.openedAt },
    )
  }

  async function runTopLevel<T>(
    lease: Lease,
    lane: Lane,
    openedAt: string,
    context: StoreContext,
    fn: (tx: StoreExecutor<TClient>) => Promise<T>,
    runner: PostCommitRunner | undefined,
    /**
     * The lifetime of the SCOPE that started this transaction, when that is not
     * the root: phase 3's drain owns the lease and can end under us.
     */
    scopeAlive: () => boolean = ALWAYS_ALIVE,
  ): Promise<T> {
    const alive = (): boolean => lease.active() && scopeAlive()
    const registry = new PostCommitRegistry(context)
    const frame = createFrame({
      lane,
      lease,
      parent: undefined,
      postCommit: registry,
      context,
      alive,
      openedAt,
    })
    try {
      return await runTopLevelOn(frame, lease, lane, fn, runner, registry, alive)
    } catch (error) {
      // The frame is in hand HERE and nowhere above: `transact` resolves its
      // scope before one exists, so a refusal reported from there would carry no
      // frame id and no lane.
      reportRefusal(error, lane === 'read' ? 'read' : 'transact', frame)
      throw error
    }
  }

  async function runTopLevelOn<T>(
    frame: TransactionFrame,
    lease: Lease,
    lane: Lane,
    fn: (tx: StoreExecutor<TClient>) => Promise<T>,
    runner: PostCommitRunner | undefined,
    registry: PostCommitRegistry,
    alive: () => boolean,
  ): Promise<T> {
    // Through the LEASE, so the driver's bounded busy retry applies: this is
    // the last point at which nothing of the body has run. Inside the frame's
    // scope, so the driver reads the transaction's context at begin
    // (`currentStoreContext()`, POD-6959 contract C3).
    await runInScope({ kind: 'transaction', frame }, async () => await lease.begin(lane))
    if (!alive()) {
      // `begin` was issued while the drain still held the lease and resolved
      // after it ended. The body has not run, and the session is no longer ours
      // to roll back on.
      //
      // The close here is hygiene and NOT observable: `executorForFrame` is
      // only ever called inside `runInScope` for this same frame, so a frame
      // whose body never ran hands out no handle and is never the current
      // scope. Nothing can address it, so no test can distinguish its absence.
      closeFrame(frame)
      registry.discard()
      throw leaseReleased(frame)
    }
    let result: T
    try {
      result = await runInScope({ kind: 'transaction', frame }, () => fn(executorForFrame(frame)))
    } catch (error) {
      // BEFORE the rollback, for the same reason the success arm waits before
      // the commit: a statement the body dropped is still running on this
      // session, and a ROLLBACK issued underneath it is a second operation on a
      // connection that is already busy.
      await settleInFlight(frame.unit.inFlight)
      closeFrame(frame)
      registry.discard()
      if (alive()) {
        try {
          await lease.session.rollback()
        } catch (rollbackError) {
          // Cleanup can fail independently (including on a remote transport).
          // Keep the body failure primary without losing either error or
          // mutating the caller's error and its existing cause chain.
          throw new AggregateError(
            [error, rollbackError],
            `transaction failed: ${String(error)}; rollback also failed`,
            { cause: error },
          )
        }
      }
      throw error
    }
    // A statement the body ADMITTED and did not await. The token cannot help
    // here — it was let through while the scope was open — so the scope waits
    // for it rather than committing and handing the connection back with a
    // round trip still on it (POD-3317).
    await settleInFlight(frame.unit.inFlight)
    // A nested scope the body opened and never awaited. Read BEFORE the close,
    // which cascades through exactly this chain.
    const abandoned = frame.child
    // The token dies HERE: before the callback's result is returned and before
    // the connection is released. Anything the body left in flight now rejects.
    closeFrame(frame)
    if (!alive()) {
      registry.discard()
      throw leaseReleased(frame)
    }
    if (abandoned) {
      // Its savepoint never released, so the frame stack does not describe what
      // the engine holds, and the nested body may still be parked. Committing
      // would commit a unit whose inner half nobody finished.
      registry.discard()
      const error = new AbandonedNestedTransactionError(
        `transaction ${frame.id} is rolled back: it returned while nested scope ` +
          `${abandoned.id} was still open. A transact the body did not await is the usual cause.`,
        { openedAt: frame.openedAt, nestedOpenedAt: abandoned.openedAt },
      )
      try {
        await lease.session.rollback()
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `transaction failed: ${String(error)}; rollback also failed`,
          { cause: error },
        )
      }
      throw error
    }
    if (frame.unit.poisoned !== undefined) {
      // A boundary failed somewhere under this transaction and the body carried
      // on regardless. Committing would commit a frame stack that no longer
      // describes what the engine holds.
      registry.discard()
      const error = new TransactionPoisonedError(
        'the transaction is rolled back: a savepoint boundary failed, so what the engine held ' +
          'open was no longer known and the commit could not be trusted.',
        frame.unit.poisoned,
        { openedAt: frame.openedAt },
      )
      try {
        await lease.session.rollback()
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `transaction failed: ${String(error)}; rollback also failed`,
          { cause: error },
        )
      }
      throw error
    }
    await lease.session.commit()
    if (runner) {
      // The scope dies when the drain does, for the same reason the frame's
      // token dies before the commit: the lease goes back to the scheduler.
      let draining = true
      const inFlight = createInFlight()
      try {
        await runInScope(
          {
            kind: 'post-commit',
            lease,
            runner,
            inFlight,
            active: () => draining && lease.active(),
          },
          async () => await runner.drain(registry),
        )
        // The drain waits for what its steps RETURN; a step that issued a
        // statement and dropped the promise leaves a round trip in flight on
        // the lease the scheduler is about to take back.
        await settleInFlight(inFlight)
      } finally {
        draining = false
      }
    }
    return result
  }

  /**
   * May this frame's unit still be issued on? A savepoint's boundaries live on
   * the SAME session as its parent, so a parent that has already rolled back
   * and gone home takes the whole stack with it — including the right to issue
   * the `ROLLBACK TO`/`RELEASE` that would otherwise tidy up.
   */
  function unitUsable(frame: TransactionFrame): boolean {
    return frame.active && frame.alive()
  }

  function enclosingScopeEnded(
    parent: TransactionFrame,
    frame: TransactionFrame,
  ): StaleTransactionError {
    return new StaleTransactionError(
      `the transaction ${parent.id} this nested scope was opened on has ended, so its lease is ` +
        'no longer held. A nested transact the body did not await is the usual cause.',
      { openedAt: parent.openedAt, nestedOpenedAt: frame.openedAt },
    )
  }

  async function runNested<T>(
    parent: TransactionFrame,
    fn: (tx: StoreExecutor<TClient>) => Promise<T>,
    openedAt: string,
  ): Promise<T> {
    const registry = new PostCommitRegistry(parent.context)
    const frame = createFrame({
      lane: parent.lane,
      lease: parent.lease,
      parent,
      postCommit: registry,
      context: parent.context,
      openedAt,
    })
    // Claimed before the first await, so a second branch opened in the same
    // turn is refused rather than racing for the savepoint stack.
    parent.child = frame
    const name = `podium_nested_${frame.depth}`
    try {
      await parent.lease.session.enterSavepoint(name)
    } catch (error) {
      // The scope never opened, so the parent gets its addressability back
      // rather than being left with a child that will never close. Nothing ran
      // inside it, and an outer COMMIT closes a savepoint that did get created.
      closeFrame(frame)
      throw error
    }
    if (!unitUsable(parent)) {
      // The parent returned while this savepoint was being opened, and rolled
      // the whole unit back. The body must not run, and there is nothing left
      // to roll back to on a session the scheduler has taken back.
      //
      // Hygiene, and not observable, for the reason given at the same branch in
      // `runTopLevel`: the body never ran, so no handle escaped. The
      // `parent.child` this clears cannot be seen either — `assertAddressable`
      // refuses on the parent's own dead token long before it looks at a child.
      closeFrame(frame)
      registry.discard()
      throw enclosingScopeEnded(parent, frame)
    }
    let result: T
    try {
      result = await runInScope({ kind: 'transaction', frame }, () => fn(executorForFrame(frame)))
    } catch (error) {
      await settleInFlight(frame.unit.inFlight)
      closeFrame(frame)
      registry.discard()
      if (!unitUsable(parent)) throw error
      try {
        await parent.lease.session.rollbackToSavepoint(name)
        await parent.lease.session.releaseSavepoint(name)
      } catch (boundaryError) {
        // The body's own error is what the caller asked about, so it still
        // wins — but the transaction state is now unknown, and an outer body
        // that catches this must not go on to commit on top of it.
        poisonUnit(parent, boundaryError)
      }
      throw error
    }
    // The unit's, not this frame's: a savepoint's statements run on the SAME
    // session as its parent's, so the boundary below cannot be issued while any
    // of them is still in flight.
    await settleInFlight(frame.unit.inFlight)
    const abandoned = frame.child
    closeFrame(frame)
    if (!unitUsable(parent)) {
      registry.discard()
      throw enclosingScopeEnded(parent, frame)
    }
    if (abandoned) {
      // The same rule one level down: a savepoint that returned over an open
      // scope of its own is rolled back rather than released, so the parent is
      // left exactly as this scope found it.
      registry.discard()
      try {
        await parent.lease.session.rollbackToSavepoint(name)
        await parent.lease.session.releaseSavepoint(name)
      } catch (boundaryError) {
        poisonUnit(parent, boundaryError)
      }
      throw new AbandonedNestedTransactionError(
        `nested transaction ${frame.id} is rolled back: it returned while nested scope ` +
          `${abandoned.id} was still open. A transact the body did not await is the usual cause.`,
        { openedAt: frame.openedAt, nestedOpenedAt: abandoned.openedAt },
      )
    }
    try {
      await parent.lease.session.releaseSavepoint(name)
    } catch (error) {
      poisonUnit(parent, error)
      throw error
    }
    // A savepoint release is not a commit: the work follows whoever commits.
    registry.mergeInto(parent.postCommit)
    return result
  }

  /**
   * The EXPLICIT form: `tx.transact` addresses the frame the handle came from,
   * not whatever scope the caller happens to be in. A handle whose scope has
   * ended rejects — which is what makes a leaked `tx` a refusal rather than a
   * silent new transaction on the root.
   */
  async function transactOn<T>(
    frame: TransactionFrame,
    fn: (tx: StoreExecutor<TClient>) => Promise<T>,
    // Defaulted rather than required: the default is evaluated in the CALLER's
    // turn, so `tx.transact(fn)` captures its own site and the ambient form
    // passes the one it already took.
    openedAt: string = captureOpenSite(),
    context?: StoreContext,
  ): Promise<T> {
    try {
      assertHealthy(context?.kind === 'workspace' ? context : frame.context)
      assertAddressable(frame)
      assertJoinable(frame, context)
      if (frame.lane === 'read') {
        throw new WriteInsideReadLeaseError(
          'transact() inside a read lease: a read lease has no write to commit. Open the write ' +
            'scope at the top of the operation instead.',
          { openedAt: frame.openedAt },
        )
      }
    } catch (error) {
      reportRefusal(error, 'transact', frame)
      throw error
    }
    try {
      return await runNested(frame, fn, openedAt)
    } catch (error) {
      reportRefusal(error, 'transact', frame)
      throw error
    }
  }

  async function readOn<T>(
    frame: TransactionFrame,
    fn: (tx: StoreExecutor<TClient>) => Promise<T>,
    context?: StoreContext,
  ): Promise<T> {
    try {
      assertHealthy(context?.kind === 'workspace' ? context : frame.context)
      assertAddressable(frame)
      assertJoinable(frame, context)
    } catch (error) {
      reportRefusal(error, 'read', frame)
      throw error
    }
    // Already inside a unit of work: a read sees its own writes, so it needs no
    // scope of its own.
    return fn(executorForFrame(frame))
  }

  /**
   * The AMBIENT form: `store.transact` resolves the caller's scope. Every
   * refusal is a rejection, never a synchronous throw, so a caller never has to
   * guard the call site as well as the promise.
   */
  async function transact<T>(
    fn: (tx: StoreExecutor<TClient>) => Promise<T>,
    context?: StoreContext,
  ): Promise<T> {
    // FIRST, before any await: this is the caller's own turn and the only place
    // the site that opens the scope is still on the stack.
    const openedAt = captureOpenSite()
    assertHealthy(context)
    const scope = currentScope()
    if (scope.kind === 'transaction') return await transactOn(scope.frame, fn, openedAt, context)
    const opens = context ?? GLOBAL_CONTEXT
    if (scope.kind === 'post-commit') {
      // A follow-up committing durably: the same lease, a fresh transaction,
      // and its own post-commit work queued behind the batch being drained.
      assertDraining(scope)
      // BOUND TO THE DRAIN across every await inside it. The drain can only
      // wait for what a step returns, so a follow-up that starts a transaction
      // and drops its promise would otherwise go on begin-ing, writing and
      // committing on a lease the scheduler has taken back.
      return await runTopLevel(scope.lease, 'write', openedAt, opens, fn, scope.runner, () =>
        scope.active(),
      )
    }
    let runner: PostCommitRunner | undefined
    try {
      // The context picks the write slot: one per workspace on a driver that
      // declares per-workspace writes (POD-6996), the single slot otherwise.
      return await scheduler.run(
        'write',
        async (lease) => {
          assertHealthy(opens)
          runner = newRunner(lease.active)
          return await runTopLevel(lease, 'write', openedAt, opens, fn, runner)
        },
        opens,
      )
    } finally {
      // NOT awaited: effects need the released lane for their root operations.
      // Retire outside the body as well: a revoked, parked body may never return.
      if (runner) void retire(runner).catch(() => undefined)
    }
  }

  async function read<T>(
    fn: (tx: StoreExecutor<TClient>) => Promise<T>,
    context?: StoreContext,
  ): Promise<T> {
    const openedAt = captureOpenSite()
    assertHealthy(context)
    const scope = currentScope()
    if (scope.kind === 'transaction') return await readOn(scope.frame, fn, context)
    const opens = context ?? GLOBAL_CONTEXT
    if (scope.kind === 'post-commit') {
      assertDraining(scope)
      return await runTopLevel(scope.lease, 'read', openedAt, opens, fn, undefined, () =>
        scope.active(),
      )
    }
    // The context names the read's workspace: its read lease (POD-8093).
    return await scheduler.run(
      'read',
      async (lease) => {
        assertHealthy(opens)
        return await runTopLevel(lease, 'read', openedAt, opens, fn, undefined)
      },
      opens,
    )
  }

  const rootClient = driver.client(ambientRouter, ambientBatchRouter)
  const rootQueries =
    isQueryClient(rootClient) && !layerMissing
      ? storeQueriesOver(
          rootClient,
          async (fn, context) => await transact(async () => await fn(), context),
          options.queryLayer,
        )
      : undefined
  const root: RootStoreExecutor<TClient> = {
    drizzle: rootClient,
    get queries() {
      if (layerMissing) {
        throw new Error(
          `the repository query capability of a ${driverDialect} driver needs its query layer ` +
            '(StoreExecutorOptions.queryLayer)',
        )
      }
      if (!rootQueries) {
        throw new Error('the repository query capability requires the executor QueryClient')
      }
      return rootQueries
    },
    context: GLOBAL_CONTEXT,
    transact,
    read,
    async exclusive(fn) {
      assertHealthy()
      const scope = currentScope()
      if (scope.kind !== 'root') {
        throw new ExclusiveInsideLeaseError(
          `exclusive() requested from inside a ${scope.kind} scope, which already holds the ` +
            'lane it would have to wait for. Take it from the root.',
        )
      }
      return await scheduler.run('exclusive', async (lease) => {
        assertHealthy()
        return fn(lease.session)
      })
    },
    async outsideTransaction(fn) {
      assertHealthy()
      const scope = currentScope()
      if (scope.kind !== 'transaction') return await read(fn)
      // The context is only a permission to look outside a transaction that is
      // still open. A continuation the body left in flight carries the scope
      // with it, so without this it would resume after the commit and read the
      // committed view successfully — the token rule with a hole in it.
      assertAddressable(scope.frame)
      const caller = scope.frame
      const openedAt = captureOpenSite()
      return await scheduler.detachedRead(async (session) => {
        const frame = createFrame({
          lane: 'read',
          lease: detachedLease(session),
          parent: undefined,
          postCommit: new PostCommitRegistry(),
          // The caller's: a look at the committed view is still that work's look.
          context: caller.context,
          openedAt,
          // BOUND TO THE CALLER'S SCOPE, not just checked on the way in. The
          // reader frame is a fresh top-level frame, so its own token stays
          // open for as long as `fn` runs — and a `fn` whose promise the body
          // dropped goes on reading the committed view after the transaction it
          // was permission to look outside of has committed and gone home
          // (POD-3317).
          alive: () => unitUsable(caller),
        })
        try {
          // The scope is REPLACED, not nested: an ambient call inside `fn` must
          // reach the reader connection, never be routed back into the open
          // transaction the caller is trying to look outside of.
          return await runInScope({ kind: 'transaction', frame }, () => fn(executorForFrame(frame)))
        } finally {
          closeFrame(frame)
        }
      })
    },
    scheduler,
    get health() {
      return { healthy, error: healthError }
    },
    get diagnostics() {
      return {
        retainedRunners: runners.size,
        workspacesWithEffects: workspaceEffects.size,
        unhealthyWorkspaces: unhealthyWorkspaces.size,
        leasedWorkspaces: scheduler.leasedWorkspaces,
      }
    },
    async effectsSettled() {
      await Promise.all([...runners].map((runner) => runner.effectsSettled()))
    },
    async workspaceEffectsSettled(workspaceId) {
      for (;;) {
        const inFlight = workspaceEffects.get(workspaceId)
        if (inFlight === undefined || inFlight.size === 0) return
        await Promise.all([...inFlight])
      }
    },
    onWorkspaceUnhealthy(listener) {
      workspaceUnhealthyListeners.add(listener)
      return () => {
        workspaceUnhealthyListeners.delete(listener)
      }
    },
    workspaceHealthy(workspaceId) {
      return !unhealthyWorkspaces.has(workspaceId)
    },
    clearWorkspaceHealth(workspaceId) {
      unhealthyWorkspaces.delete(workspaceId)
    },
    effect(step, label, context) {
      const scope = currentScope()
      if (scope.kind === 'transaction' && scope.frame.lane !== 'read' && addressable(scope.frame)) {
        scope.frame.postCommit.effect(step, label)
        return
      }
      const registry = new PostCommitRegistry(context ?? rootStatementContext())
      registry.effect(step, label)
      // Effects are dispatched, never awaited, so the drain cannot fail; the
      // runner stays owned until they settle, which is what close() counts.
      const runner = newRunner(() => true)
      void runner
        .drain(registry)
        .finally(() => retire(runner))
        .catch(() => undefined)
    },
    async close(persist) {
      if (currentScope().kind !== 'root') {
        throw new ExclusiveInsideLeaseError(
          'close() requested from inside a lease; close from the root',
        )
      }
      return await scheduler.close(async () => {
        await persist?.()
        // Parked database bodies are bounded by the scheduler, so persistence and
        // queued commits can finish before we census their external effects.
        await scheduler.settled()
        let timer: ReturnType<typeof setTimeout> | undefined
        const settled = async (): Promise<void> => {
          while ([...runners].some((runner) => runner.pendingEffectLabels().length > 0)) {
            await Promise.all([...runners].map((runner) => runner.effectsSettled()))
            await scheduler.settled()
          }
        }
        try {
          // Deliberately bounded: effects have no timeout contract, and an
          // unresponsive socket must not turn a restart into an unbounded wait.
          await Promise.race([
            settled(),
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                for (const runner of runners) {
                  for (const label of runner.pendingEffectLabels()) {
                    report(new Error('external effect still in flight at shutdown deadline'), label)
                  }
                }
                resolve()
              }, options.effectDrainGraceMs ?? 1_000)
            }),
          ])
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
      })
    },
  }
  return root
}

function isQueryClient(client: unknown): client is QueryClient {
  return typeof client === 'object' && client !== null && 'writeAll' in client && 'batch' in client
}
