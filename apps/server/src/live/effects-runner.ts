/**
 * THE ONE GENERIC TRIGGER AND THE RECOVERY SWEEP (ADR 12 D5 E2, POD-6357).
 *
 * FAST PATH. The runner follows local refreshes of effect records saved by any
 * process. It re-reads their current rows after the commit, never for a write
 * that rolled back. A `pending` row is dispatched to its registered executor. That is the
 * transactional-outbox guarantee: a record is dispatched if and only if it committed, at least
 * once.
 *
 * ONE RUNNER PER WORKSPACE, BY PLACEMENT (POD-8161). Only the machine process's live part builds
 * a runner and registers executors (`effect-executors.ts`); an api or worker process creates
 * records and never runs one. That a workspace has no second runner is the placement's doing (one
 * machine process holds a workspace), not this runner's: it takes no lock. Its claim is still
 * the guarded UPDATE below, so two holders during a handover run a record once.
 *
 * NOT A COMMAND'S RECORD (POD-8015). A record with a machine (`machineId`) is a
 * machine command's status: the command's start and end move it, in the command's
 * transaction. The runner never dispatches, expires or recovers one (its SQL
 * reads leave them out); the retention sweep removes it like any other.
 *
 * RECOVERY PATH. At startup and on a slow sweep:
 *   - `pending` records past their deadline expire and never run;
 *   - `pending` records are dispatched again (a trigger lost in a crash between
 *     the commit and the dispatch);
 *   - `running` records with no live run in this process (the server stopped
 *     mid-run) go to the executor's `recover`, which checks the world and
 *     answers `succeeded`, `failed` or `unknown`. A `running` record is never run
 *     again silently: doing a merge twice can be worse than not knowing;
 *   - ended records past the retention window leave the feed, except `failed`
 *     and `unknown`, which stay until someone dismisses them (ADR 12 O5);
 *     tombstones past it are deleted.
 *
 * EXACTLY ONE RUN. A dispatch claims the record with a guarded UPDATE
 * (`pending` → `running`); of two dispatches (the fast path and the sweep, or two
 * commits that both showed it `pending`) exactly one gets the row back. The
 * in-flight set is live runtime state (which runs this process has going), not a
 * copy of the table: it only spares a second dispatch its claim statement and
 * tells the sweep which `running` rows are live.
 *
 * STATUS IS WRITTEN AS THE SYSTEM, CAUSED BY THE RECORD. Every write here runs in
 * a provenance scope whose `causationId` is the record id and which carries no
 * `mutationId`: it is not part of the create's write, and its receipt does not
 * cover it.
 */

import { createLogger, describeError } from '@podium/logger'
import type { EffectStatus } from '@podium/model'
import type { LedgerWriter, WriteScope } from '@podium/sync'
import { effectKinds as staticEffectKinds } from '../modules/effects/kind-table'
import type { EffectKinds } from '../modules/effects/kinds'
import { SYSTEM_EFFECT_KINDS_OFF_FEED } from '../modules/effects/published-input'
import type {
  EffectExecutor,
  EffectExecutorRegistry,
  EffectOutcome,
  EffectRunContext,
} from '../modules/effects/registry'
import type { LocalRefreshFeed } from '../modules/local-refresh'
import type { EffectRow, EffectsRepository } from '../store/effects'
import { withOwnOperation } from '../store/executor/operation-scope'
import { withWriteProvenance } from '../write-provenance'
import { clearLiveTimer, countLiveConstruction, liveInterval } from './live-census'

const log = createLogger('server:effects')

/** How often the sweep runs after the boot sweep. */
export const EFFECT_SWEEP_INTERVAL_MS = 60_000
/** How long an ended record stays on the feed (succeeded, cancelled, expired). */
export const EFFECT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
/**
 * How long an ended record the server started for no one is kept, for a kind
 * that stays off the feed (`SYSTEM_EFFECT_KINDS_OFF_FEED`). A connect scan
 * saves the whole listing. Each machine's newest succeeded scan stays past it
 * (POD-6970).
 */
export const SYSTEM_EFFECT_RETENTION_MS = 60 * 60 * 1000
/** Rows one sweep step reads or writes at most; the next sweep takes the rest. */
export const EFFECT_SWEEP_BATCH = 100
/** Batches of the server's own ended records one sweep purges at most, a write each. */
export const EFFECT_PURGE_ROUNDS = 10

export type EffectsRunnerRepository = Pick<
  EffectsRepository,
  | 'getMany'
  | 'get'
  | 'claim'
  | 'settle'
  | 'setStage'
  | 'expireDue'
  | 'listInStatus'
  | 'pruneFinished'
  | 'purgeTombstones'
  | 'purgeOffFeedFinished'
>

export interface EffectsRunnerDeps {
  readonly repo: EffectsRunnerRepository
  readonly localRefresh: Pick<LocalRefreshFeed, 'on'>
  /** The runner's own writer, a `server` origin (`effects.runner`). */
  readonly writer: Pick<LedgerWriter, 'commit'>
  readonly registry: EffectExecutorRegistry
  /**
   * The kinds' request halves: a record's input schema and whether a machine command settles it.
   * Default the static table (`kind-table.ts`); a test passes its own.
   */
  readonly kinds?: EffectKinds
  readonly now: () => number
  /** Schedule the slow sweep; returns a cancel. Injected so tests drive time. */
  readonly every?: (ms: number, fn: () => void) => () => void
  /**
   * A RUN HOLDS ITS WORKSPACE (POD-8102, design 3.5): asked before a dispatch or a recovery
   * claims its record. The release it returns is called once the run has settled. Undefined:
   * the workspace is closing here, and the record is left as it is for the next holder.
   * Absent: runs hold nothing (a runner built alone).
   */
  readonly holdRun?: () => Promise<(() => void) | undefined>
  /**
   * Asked before each claim, after the executor's `ready` (POD-9295): it throws while something
   * the run must know cannot be read. Nothing was done yet, so the record stays `pending` and
   * the next sweep asks again. What it reads decides nothing: the run reads it anew.
   */
  readonly beforeClaim?: (record: EffectRow) => Promise<void>
  /**
   * RECOVERY IS NOT PART OF A SWEEP (POD-8102, design 3.3): a sweep that reads a `running`
   * record with no live run in this process calls this instead of recovering it, and the
   * owner runs its recovery pass, which calls {@link EffectsRunner.recoverLeftRunning}.
   * Absent: the sweep recovers such records itself (a runner built alone).
   */
  readonly onLeftRunning?: () => void
}

interface LiveRun {
  /** Cancel or stop. */
  readonly abort: AbortController
  /** Stop alone. */
  readonly stop: AbortController
}

const defaultEvery = (ms: number, fn: () => void): (() => void) => {
  const timer = liveInterval('effects.sweep', fn, ms)
  return () => clearLiveTimer(timer)
}

export class EffectsRunner {
  /** Runs this process has going, by record id. */
  private readonly live = new Map<string, LiveRun>()
  /** Every dispatch and recovery in flight, so `idle()` can wait for them. */
  private readonly work = new Set<Promise<void>>()
  /** Each dispatch in flight by record id, so `runNow` joins the one already under way. */
  private readonly dispatching = new Map<string, Promise<void>>()
  private stopTimer: (() => void) | undefined
  private unsubscribe: (() => void) | undefined
  private sweeping: Promise<void> | undefined
  private stopped = false

  constructor(private readonly deps: EffectsRunnerDeps) {
    countLiveConstruction('EffectsRunner')
  }

  /**
   * Follow effect changes from every process, then sweep on the slow cadence. `firstSweep:
   * false`: the owner runs the first sweep itself, after its load (POD-8102).
   */
  start(options: { readonly firstSweep?: boolean } = {}): void {
    if (this.unsubscribe !== undefined) return
    this.unsubscribe = this.deps.localRefresh.on(['effect'], async (change) => {
      if ('all' in change) return void this.sweep()
      this.onChanged(await this.deps.repo.getMany(change.ids))
    })
    const every = this.deps.every ?? defaultEvery
    this.stopTimer = every(EFFECT_SWEEP_INTERVAL_MS, () => {
      void this.sweep()
    })
    if (options.firstSweep !== false) void this.sweep()
  }

  /** Stop listening and sweeping; aborts live runs and waits for them to settle. */
  async stop(): Promise<void> {
    this.signalStop()
    await this.idle()
  }

  /**
   * Stop listening and sweeping, and tell every live run its process stops (`stopped`), without
   * waiting for them: a closing workspace does this before it ends the parts the runs use.
   */
  signalStop(): void {
    this.stopped = true
    this.unsubscribe?.()
    this.unsubscribe = undefined
    this.stopTimer?.()
    this.stopTimer = undefined
    for (const run of this.live.values()) {
      run.stop.abort()
      run.abort.abort()
    }
  }

  /** Resolves once every dispatch, recovery and sweep started so far has settled. */
  async idle(): Promise<void> {
    while (this.work.size > 0 || this.sweeping !== undefined) {
      await Promise.allSettled([...this.work, ...(this.sweeping ? [this.sweeping] : [])])
    }
  }

  /** The fast path: current rows after any process's commit, never a rolled-back write. */
  private onChanged(rows: readonly EffectRow[]): void {
    if (this.stopped) return
    for (const row of rows) {
      if (row.deletedAt !== undefined) continue
      // A machine command does its work (POD-8015, POD-8076): the command's moves move it.
      if (this.commandSettled(row)) continue
      // Waiting for its person (POD-6674): an approve commits it again.
      if (row.decision === 'awaiting') continue
      if (row.status === 'pending') {
        this.track(this.dispatch(row.id))
      } else if (row.cancelRequested) {
        // A cancel committed while the run is live: tell the executor.
        this.live.get(row.id)?.abort.abort()
      }
    }
  }

  /**
   * A record whose work a machine command does: one with a machine (POD-8015), or one its kind
   * says a command settles (an approved operation on a machine, POD-8076). Never the runner's.
   */
  private commandSettled(row: EffectRow): boolean {
    if (row.machineId !== undefined) return true
    return this.kinds().get(row.kind)?.settledByCommand?.(row) === true
  }

  /** The kinds' request halves: what a record's input is parsed with before a run. */
  private kinds(): EffectKinds {
    return this.deps.kinds ?? staticEffectKinds
  }

  private track(promise: Promise<void>): void {
    this.work.add(promise)
    void promise.finally(() => this.work.delete(promise))
  }

  /**
   * Dispatch the pending records of one kind now (POD-6398): what a kind with
   * `ready` asks for when the world changes (a machine attached), instead of
   * waiting for the next sweep. The dispatch asks `ready` again.
   */
  async poke(kind: string): Promise<void> {
    if (this.stopped) return
    const rows = await this.deps.repo.listInStatus('pending', EFFECT_SWEEP_BATCH)
    const runs: Promise<void>[] = []
    for (const row of rows) {
      if (row.kind !== kind || this.live.has(row.id)) continue
      const run = this.dispatch(row.id)
      this.track(run)
      runs.push(run)
    }
    await Promise.all(runs)
  }

  /**
   * Run one pending record now, or join its dispatch already under way; resolves once that
   * dispatch ended. For a run that wrote the record and settles after it (POD-8400: an issue's
   * start and its session's launch), so the two end in the same order in every process.
   */
  async runNow(id: string): Promise<void> {
    const run = this.dispatch(id)
    this.track(run)
    await run
  }

  /** The recovery path. One sweep at a time; a sweep asked for during one joins it. */
  async sweep(): Promise<void> {
    if (this.stopped) return
    if (this.sweeping !== undefined) return await this.sweeping
    const run = this.sweepOnce().catch((error: unknown) => {
      log.warn('effects: sweep failed', { error: describeError(error) })
    })
    this.sweeping = run
    try {
      await run
    } finally {
      this.sweeping = undefined
    }
  }

  private async sweepOnce(): Promise<void> {
    const { repo, now } = this.deps
    // Expiry first, so a record past its deadline is never dispatched below.
    await this.sweepWrite(async (scope) => await repo.expireDue(scope, now(), EFFECT_SWEEP_BATCH))
    for (const row of await repo.listInStatus('pending', EFFECT_SWEEP_BATCH)) {
      if (!this.live.has(row.id)) this.track(this.dispatch(row.id))
    }
    const leftRunning = (await repo.listInStatus('running', EFFECT_SWEEP_BATCH)).filter(
      (row) => !this.live.has(row.id) && row.machineId === undefined,
    )
    if (leftRunning.length > 0) {
      if (this.deps.onLeftRunning !== undefined) this.deps.onLeftRunning()
      else for (const row of leftRunning) this.track(this.recover(row))
    }
    await this.sweepWrite(
      async (scope) =>
        await repo.pruneFinished(scope, now() - EFFECT_RETENTION_MS, now(), EFFECT_SWEEP_BATCH),
    )
    const backlogged = await this.sweepWrite(async (scope) => {
      await repo.purgeTombstones(scope, now() - EFFECT_RETENTION_MS, EFFECT_SWEEP_BATCH)
      // The server's own records of a kind off the feed: no device ever held
      // them, so they go outright after their short retention (POD-6970).
      const full: string[] = []
      for (const kind of SYSTEM_EFFECT_KINDS_OFF_FEED) {
        const purged = await repo.purgeOffFeedFinished(
          scope,
          kind,
          now() - SYSTEM_EFFECT_RETENTION_MS,
          EFFECT_SWEEP_BATCH,
        )
        if (purged === EFFECT_SWEEP_BATCH) full.push(kind)
      }
      return full
    })
    await this.drainOffFeed(backlogged)
  }

  /**
   * THE RECOVERY PASS'S STEP (POD-8102): every `running` record with no live run in this
   * process goes to its executor's `recover`, which checks the world. Resolves once they
   * settled.
   */
  async recoverLeftRunning(): Promise<number> {
    if (this.stopped) return 0
    const rows = (await this.deps.repo.listInStatus('running', EFFECT_SWEEP_BATCH)).filter(
      (row) => !this.live.has(row.id) && row.machineId === undefined,
    )
    const runs = rows.map((row) => this.recover(row))
    for (const run of runs) this.track(run)
    await Promise.all(runs)
    return rows.length
  }

  /**
   * A kind whose purge filled its batch has a backlog (POD-7031: 46k scans on
   * the operator's server, seven hours at one batch a minute). It is drained a
   * batch per write, so each write stays as small as the sweep's own, up to
   * {@link EFFECT_PURGE_ROUNDS} more batches a sweep.
   */
  private async drainOffFeed(kinds: readonly string[]): Promise<void> {
    const { repo, now } = this.deps
    for (const kind of kinds) {
      for (let round = 1; round < EFFECT_PURGE_ROUNDS && !this.stopped; round++) {
        const purged = await this.sweepWrite(
          async (scope) =>
            await repo.purgeOffFeedFinished(
              scope,
              kind,
              now() - SYSTEM_EFFECT_RETENTION_MS,
              EFFECT_SWEEP_BATCH,
            ),
        )
        if (purged < EFFECT_SWEEP_BATCH) break
      }
    }
  }

  /** Claim one record and run it. Safe to call any number of times for one id. */
  private dispatch(id: string): Promise<void> {
    const inFlight = this.dispatching.get(id)
    if (inFlight !== undefined) return inFlight
    const run = this.dispatchOnce(id).finally(() => this.dispatching.delete(id))
    this.dispatching.set(id, run)
    return run
  }

  private async dispatchOnce(id: string): Promise<void> {
    if (this.live.has(id) || this.stopped) return
    const live: LiveRun = { abort: new AbortController(), stop: new AbortController() }
    // Held from before the claim, so a second dispatch in the same tick returns.
    this.live.set(id, live)
    const release = await this.holdRun()
    if (release === null) {
      this.live.delete(id)
      return
    }
    // The hold can wait for the workspace's load to finish: a runner stopped meanwhile runs
    // nothing (POD-8102).
    if (this.stopped) {
      this.live.delete(id)
      release?.()
      return
    }
    try {
      const { repo, registry, now } = this.deps
      const row = await repo.get(id)
      if (row === undefined || row.status !== 'pending' || row.deletedAt !== undefined) return
      if (row.decision === 'awaiting') return
      // Never a record a machine command does (POD-8015, POD-8076): no failure, not ours.
      if (this.commandSettled(row)) return
      const executor = registry.get(row.kind)
      if (executor === undefined) {
        await this.write(id, async (scope) =>
          repo.settle(scope, id, 'failed', { error: noExecutor(row.kind) }, now()),
        )
        return
      }
      if (row.deadlineAt !== undefined && row.deadlineAt <= now()) {
        await this.write(id, async (scope) =>
          repo.settle(scope, id, 'expired', { error: DEADLINE }, now()),
        )
        return
      }
      const kind = this.kinds().get(row.kind)
      const parsed = kind?.input.safeParse(row.input)
      if (parsed === undefined) {
        await this.write(id, async (scope) =>
          repo.settle(scope, id, 'failed', { error: noExecutor(row.kind) }, now()),
        )
        return
      }
      if (!parsed.success) {
        await this.write(id, async (scope) =>
          repo.settle(scope, id, 'failed', { error: badInput(parsed.error.message) }, now()),
        )
        return
      }
      // Not ready (POD-6398): stays pending, untouched, for the sweep or a poke.
      if (executor.ready !== undefined && !(await executor.ready(row, parsed.data))) return
      await this.deps.beforeClaim?.(row)
      const claimed = await this.write(id, async (scope) => await repo.claim(scope, id, now()))
      if (claimed === undefined) return
      const outcome = await this.runExecutor(executor, claimed, parsed.data, live, 'run')
      await this.settle(claimed, outcome)
    } catch (error) {
      log.warn('effects: dispatch failed', { id, error: describeError(error) })
    } finally {
      this.live.delete(id)
      release?.()
    }
  }

  /** The run's hold on its workspace: null when the workspace is closing here (no run). */
  private async holdRun(): Promise<(() => void) | undefined | null> {
    if (this.deps.holdRun === undefined) return undefined
    return (await this.deps.holdRun().catch(() => undefined)) ?? null
  }

  /** A `running` record with no live run: the executor checks the world. */
  private async recover(row: EffectRow): Promise<void> {
    if (this.live.has(row.id) || this.stopped) return
    // A record a machine command does ends with its command (POD-8015, POD-8076).
    if (this.commandSettled(row)) return
    const live: LiveRun = { abort: new AbortController(), stop: new AbortController() }
    this.live.set(row.id, live)
    const release = await this.holdRun()
    if (release === null) {
      this.live.delete(row.id)
      return
    }
    try {
      const executor = this.deps.registry.get(row.kind)
      const parsed = this.kinds().get(row.kind)?.input.safeParse(row.input)
      const outcome: EffectOutcome =
        executor?.recover === undefined || parsed === undefined || !parsed.success
          ? { status: 'unknown', error: LOST_TRACK }
          : await this.runExecutor(executor, row, parsed.data, live, 'recover')
      await this.settle(row, outcome)
    } catch (error) {
      log.warn('effects: recovery failed', { id: row.id, error: describeError(error) })
    } finally {
      this.live.delete(row.id)
      release?.()
    }
  }

  private async runExecutor(
    executor: EffectExecutor,
    record: EffectRow,
    input: unknown,
    live: LiveRun,
    which: 'run' | 'recover',
  ): Promise<EffectOutcome> {
    const { repo, now } = this.deps
    const ctx: EffectRunContext<unknown> = {
      record,
      input,
      signal: live.abort.signal,
      stopped: live.stop.signal,
      stage: async (stage, result) => {
        await this.write(
          record.id,
          async (scope) => await repo.setStage(scope, record.id, stage, now(), result),
        )
      },
      cancelRequested: async () => (await repo.get(record.id))?.cancelRequested === true,
    }
    try {
      const fn = which === 'run' ? executor.run : executor.recover
      if (fn === undefined) return { status: 'unknown', error: LOST_TRACK }
      // One effect run is one unit of work: its own operation, so its phases share the
      // per-operation memos (the repos registry read, POD-8378) and no caller's leak in.
      return await withOwnOperation(async () => await fn.call(executor, ctx))
    } catch (error) {
      // The executor lost track after the effect may have happened.
      log.warn('effects: executor threw', {
        id: record.id,
        kind: record.kind,
        error: describeError(error),
      })
      return {
        status: 'unknown',
        error: { code: 'executor-error', message: describeError(error) },
      }
    }
  }

  private async settle(record: EffectRow, outcome: EffectOutcome): Promise<void> {
    // The work goes on without this run: the record stays running for recovery.
    if (outcome.status === 'running') return
    const { repo, now } = this.deps
    const to: EffectStatus = outcome.status
    const settlement =
      outcome.status === 'succeeded'
        ? { ...(outcome.result === undefined ? {} : { result: outcome.result }) }
        : outcome.status === 'failed'
          ? {
              error: outcome.error,
              ...(outcome.result === undefined ? {} : { result: outcome.result }),
            }
          : outcome.status === 'unknown'
            ? { error: outcome.error ?? LOST_TRACK }
            : {}
    const settled = await this.write(record.id, async (scope) =>
      repo.settle(scope, record.id, to, settlement, now()),
    )
    if (settled === undefined) {
      log.info('effects: outcome not applied; the record moved on', {
        id: record.id,
        to,
      })
    }
  }

  /** One status write as the system, caused by the record. */
  /**
   * One write of the runner's, under the record's causation, as a commit on the
   * runner's own writer (`effects.runner`, ADR 12 D9): the row change gets its
   * scope there, and the effects table's capture appends its feed change in the
   * same unit.
   */
  private async write<T>(recordId: string, fn: (scope: WriteScope) => Promise<T>): Promise<T> {
    return await withWriteProvenance(
      { causationId: recordId },
      async () => (await this.deps.writer.commit({ write: fn })).result,
    )
  }

  /** A sweep's write, on the runner's own writer. */
  private async sweepWrite<T>(fn: (scope: WriteScope) => Promise<T>): Promise<T> {
    return (await this.deps.writer.commit({ write: fn })).result
  }
}

const DEADLINE = { code: 'deadline', message: 'It waited past its deadline and never ran.' }
const LOST_TRACK = {
  code: 'lost-track',
  message: 'The server stopped while this was running; it may or may not have happened.',
}
const noExecutor = (kind: string) => ({
  code: 'no-executor',
  message: `This server does not run ${kind} effects.`,
})
const badInput = (message: string) => ({ code: 'invalid-input', message })
