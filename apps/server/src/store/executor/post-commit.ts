/**
 * The three post-commit mechanisms, with their separate failure contracts
 * [POD-3248, spec §3.3].
 *
 * Publication stays on the far side of commit, as it is today. What changes is
 * that "the tail" stops being one undifferentiated block of work whose failures
 * all mean the same thing. Three mechanisms, three contracts:
 *
 *   1. INTERNAL COMMIT APPLICATION — the baseline fold and the mandatory cache
 *      invalidations, in a defined order, NOT skippable. A failure here means
 *      the in-memory projection no longer matches the database: the store is
 *      marked unhealthy and refuses further work, which is today's contract
 *      (a reseed or a restart).
 *   2. DURABLE FOLLOW-UP WRITES — a write that used to be nested inside the span
 *      and is now an ordered follow-up on the same lease. Durable mail is never
 *      reclassified as best-effort, so these are AWAITED by the outer promise.
 *   3. EXTERNAL EFFECTS — sockets, notifications, process callbacks. Each is
 *      isolated by its own catch and reported to a sink; the outer promise does
 *      not wait for them.
 *
 * THE WAITING RULE, stated once: the promise `transact` returns resolves after
 * the COMMIT, after every commit application, and after every durable follow-up
 * (including those a follow-up itself registers). It does not wait for external
 * effects. A failure in (1) or (2) rejects that promise with an error that
 * carries `committed: true`, because the write DID commit and a caller must
 * never read the rejection as a rollback. Shutdown separately waits for retained
 * effects within a configured deadline, reporting unfinished labels before close.
 *
 * ORDERING. The drain is a QUEUE, not recursion — the same shape, and for the
 * same reason, as the sync kernel's ordered pipe: a follow-up that commits
 * re-entrantly (a projection writing a derived row) pushes its batch and
 * returns, so batch N reaches every follow-up before N+1 begins. A plain
 * recursive call would deliver N+1 in the middle of N and hand delta clients a
 * permanent gap.
 */

import { inRegisteredPlainScope } from '../../plain-command-scope'
import { runAtRoot } from './context'
import { PostCommitError, StaleTransactionError, StoreUnhealthyError } from './errors'
import { holdOperation } from './operation-scope'
import type { StoreContext } from './transaction-context'

export type PostCommitStep = () => void | Promise<void>

/**
 * The liveness of ONE registration, handed back so a staged value can ask
 * whether the unit of work that staged it is still going to commit [POD-3364].
 *
 * Declared here rather than imported from `@podium/sync`'s `CommitRegistration`
 * — which it satisfies structurally — because the store executor does not
 * depend on the sync kernel and this issue is not the place to start.
 */
export interface CommitRegistration {
  /** Will this step still run? False once its registry was discarded. */
  live(): boolean
}

/** Push one step and hand back the handle its liveness is read through. */
function register(into: RegisteredStep[], step: PostCommitStep, label: string): CommitRegistration {
  const entry: RegisteredStep = { step, label, alive: true }
  into.push(entry)
  return { live: () => entry.alive }
}

interface RegisteredStep {
  readonly step: PostCommitStep
  readonly label: string
  /**
   * Cleared by {@link PostCommitRegistry.discard}, which is the ROLLBACK path
   * and only that: {@link PostCommitRegistry.mergeInto} moves the same objects
   * into the parent and leaves them alive. That difference is the whole content
   * of the handle a caller pulls on — see `CommitRegistration` in
   * packages/sync's `ports.ts` [POD-3364].
   */
  alive: boolean
}

/** What a body sees. Obtained from the ambient scope with `postCommit()`. */
export interface PostCommitRegistrar {
  /** Mechanism 1: ordered, not skippable, an invariant. */
  applyCommit(step: PostCommitStep, label?: string): CommitRegistration
  /** Mechanism 2: a durable write the outer promise waits for. */
  followUp(step: PostCommitStep, label?: string): CommitRegistration
  /** Mechanism 3: an external effect, isolated and not waited for. */
  effect(step: PostCommitStep, label?: string): CommitRegistration
}

/**
 * Steps registered by one scope. A savepoint's registry MERGES into its parent
 * on release and is DISCARDED on rollback, because a savepoint release is not a
 * commit: the work belongs to whoever actually commits.
 */
export class PostCommitRegistry implements PostCommitRegistrar {
  readonly commitApplications: RegisteredStep[] = []
  readonly followUps: RegisteredStep[] = []
  readonly effects: RegisteredStep[] = []

  /**
   * What the transaction that registered these steps was for (POD-8089): a failed commit
   * application marks this workspace unhealthy, and an effect is counted as this
   * workspace's. Undefined: the work names no workspace, and a failure is the whole handle's.
   */
  constructor(readonly context?: StoreContext) {}

  applyCommit(step: PostCommitStep, label = 'commit-application'): CommitRegistration {
    return register(this.commitApplications, step, label)
  }

  followUp(step: PostCommitStep, label = 'follow-up'): CommitRegistration {
    return register(this.followUps, inRegisteredPlainScope(step), label)
  }

  effect(step: PostCommitStep, label = 'effect'): CommitRegistration {
    return register(this.effects, inRegisteredPlainScope(step), label)
  }

  get empty(): boolean {
    return (
      this.commitApplications.length === 0 &&
      this.followUps.length === 0 &&
      this.effects.length === 0
    )
  }

  /**
   * A savepoint RELEASED: the same step objects move up, still alive, because
   * they are still going to run — whoever actually commits will run them. It
   * must NOT go through {@link discard}, which is the rollback path and kills
   * the handles a staged value reads [POD-3364].
   */
  mergeInto(parent: PostCommitRegistry): void {
    parent.commitApplications.push(...this.commitApplications)
    parent.followUps.push(...this.followUps)
    parent.effects.push(...this.effects)
    this.clear()
  }

  /**
   * A rollback: the steps are thrown away AND their handles are killed, so a
   * staged value whose promotion just died finds that out by asking rather than
   * by being told [POD-3364].
   */
  discard(): void {
    for (const entry of this.commitApplications) entry.alive = false
    for (const entry of this.followUps) entry.alive = false
    for (const entry of this.effects) entry.alive = false
    this.clear()
  }

  /** Empty the lists without touching liveness. */
  private clear(): void {
    this.commitApplications.length = 0
    this.followUps.length = 0
    this.effects.length = 0
  }
}

export interface PostCommitRunnerOptions {
  /** Revoked leases cannot resume mandatory work after shutdown released them. */
  active?: () => boolean
  runEffect?: <T>(body: () => T) => T
  /**
   * Mechanism 1 failed: the projection and the database have diverged. `context` is the
   * failing batch's: a workspace's, or undefined for work that names none.
   */
  markUnhealthy: (error: unknown, label: string, context: StoreContext | undefined) => void
  /** An external effect started for `context` (POD-8089); `settled` never rejects. */
  onEffect?: (settled: Promise<void>, context: StoreContext | undefined) => void
  /** Mechanism 3 failed: reported, never rethrown. */
  effectSink: (error: unknown, label: string) => void
  /**
   * A REPORT SINK ITSELF threw. A logger or telemetry adapter that throws must
   * not become the transaction's error: an isolated effect failure would then
   * reach the caller as an unmarked rejection of an already-committed write.
   * So every sink call is made through {@link report} and a sink's own failure
   * lands here instead of propagating.
   */
  onReportFailure?: (error: unknown, label: string) => void
}

/**
 * Drains registries for ONE lease, in order. There is one runner per lease
 * because phase 3 runs inside the scheduler's ordered operation.
 */
export class PostCommitRunner {
  private readonly queue: PostCommitRegistry[] = []
  private draining = false
  private readonly inFlightEffects = new Map<Promise<void>, string>()

  constructor(private readonly options: PostCommitRunnerOptions) {}

  /** True while a drain is in progress on this lease. */
  get busy(): boolean {
    return this.draining
  }

  /**
   * Run `registry`'s steps. When a drain is already in progress — the caller is
   * a follow-up committing re-entrantly — the registry is queued behind the
   * current batch and this returns at once; the outer drain runs it, and the
   * outer promise is still what waits for it.
   */
  async drain(registry: PostCommitRegistry): Promise<void> {
    if (!registry.empty) this.queue.push(registry)
    if (this.draining) return
    this.draining = true
    let failure: unknown
    /** The first commit application that failed in a workspace, rethrown once the drain ends. */
    let unhealthy: StoreUnhealthyError | undefined
    try {
      while (this.queue.length > 0) {
        const batch = this.queue.shift() as PostCommitRegistry
        const failed = await this.applyCommits(batch)
        if (failed !== undefined) {
          const context = batch.context
          // Not skippable and not recoverable: fold nothing more into a projection already
          // known to be wrong. Work that names no workspace stops the drain, as the whole
          // handle is unhealthy. A workspace's failure drops that workspace's batches only
          // (its memory is its own, POD-8089); the others still reach their subscribers.
          if (context?.kind !== 'workspace') throw failed
          unhealthy ??= failed
          for (let at = this.queue.length - 1; at >= 0; at--) {
            const queued = this.queue[at] as PostCommitRegistry
            if (
              queued.context?.kind === 'workspace' &&
              queued.context.workspaceId === context.workspaceId
            )
              this.queue.splice(at, 1)
          }
          continue
        }
        for (const entry of batch.followUps) {
          this.assertActive()
          try {
            await entry.step()
          } catch (error) {
            // Keep draining: the remaining batches must still reach their
            // subscribers in order. The first failure is what the caller sees.
            failure ??= new PostCommitError(
              'follow-up',
              `durable follow-up "${entry.label}" failed after the transaction committed`,
              error,
            )
          }
        }
        for (const entry of batch.effects) {
          this.assertActive()
          this.dispatch(entry, batch.context)
        }
      }
    } finally {
      this.draining = false
    }
    if (unhealthy) throw unhealthy
    if (failure) throw failure
  }

  /** Run `batch`'s commit applications; the refusal to throw when one failed. */
  private async applyCommits(batch: PostCommitRegistry): Promise<StoreUnhealthyError | undefined> {
    for (const entry of batch.commitApplications) {
      this.assertActive()
      try {
        // Synchronous commit applications form one turn. Awaiting void would expose a
        // partially applied commit to microtask readers between two owned-fact writes.
        const result = entry.step()
        if (isThenable(result)) await result
      } catch (error) {
        this.report(
          (failure, label) => this.options.markUnhealthy(failure, label, batch.context),
          error,
          entry.label,
        )
        const scope =
          batch.context?.kind === 'workspace'
            ? `workspace ${batch.context.workspaceId} is unhealthy and needs its store released`
            : 'the store is unhealthy and needs a reseed or a restart'
        return new StoreUnhealthyError(
          `commit application "${entry.label}" failed; ${scope}. The transaction itself committed.`,
          error,
          // The COMMIT already happened. This rejection is not a rollback and
          // a caller that retries it would duplicate a durable write.
          { committed: true },
        )
      }
    }
    return undefined
  }

  private assertActive(): void {
    if (this.options.active && !this.options.active()) {
      throw new StaleTransactionError('post-commit lease revoked during scheduler drain')
    }
  }

  /** Every external effect started on this lease and not yet settled. */
  async effectsSettled(): Promise<void> {
    while (this.inFlightEffects.size > 0) {
      await Promise.all([...this.inFlightEffects.keys()])
    }
  }

  /** Labels retained at the shutdown deadline, for the operator's failure sink. */
  pendingEffectLabels(): string[] {
    return [...this.inFlightEffects.values()]
  }

  private dispatch(entry: RegisteredStep, context: StoreContext | undefined): void {
    let result: void | Promise<void>
    try {
      // AT THE ROOT, not on the lease that just committed: the effect is not
      // awaited, so its continuation outlives the drain and the lease.
      result = runAtRoot(() =>
        this.options.runEffect ? this.options.runEffect(entry.step) : entry.step(),
      )
    } catch (error) {
      this.report(this.options.effectSink, error, entry.label)
      return
    }
    if (!isThenable(result)) return
    const tracked = result.then(
      () => undefined,
      (error: unknown) => this.report(this.options.effectSink, error, entry.label),
    )
    this.inFlightEffects.set(tracked, entry.label)
    void tracked.finally(() => this.inFlightEffects.delete(tracked))
    this.options.onEffect?.(tracked, context)
    // The effect finishes the operation that committed (its publication): the
    // operation's memos stay with it until it settles (POD-6189).
    holdOperation(tracked)
  }

  /**
   * Call a report sink without letting it become the failure it was reporting.
   * The last-resort sink is given the same courtesy, because there is nowhere
   * left to send its failure.
   */
  private report(
    sink: (error: unknown, label: string) => void,
    error: unknown,
    label: string,
  ): void {
    try {
      sink(error, label)
    } catch (sinkError) {
      try {
        this.options.onReportFailure?.(sinkError, label)
      } catch {
        /* the last-resort sink threw; there is nowhere further to report it */
      }
    }
  }
}

function isThenable(value: unknown): value is Promise<void> {
  return (
    value != null &&
    typeof value === 'object' &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}
