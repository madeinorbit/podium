import type { MutationId } from '@podium/model'
/**
 * FRAMEWORK IDEMPOTENCY — the ONE implementation (POD-382, closing POD-312's
 * "idempotency is framework-owned" clause).
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS REPLACES, AND WHY IT MOVED HERE
 * ---------------------------------------------------------------------------
 *
 * Until this issue the dedup mechanism was a METHOD ON A SESSION SERVICE —
 * `SessionsService.withMutation(mutationId, proc, fn)` — which every write wrapped
 * itself in, and which the issue registry reached by having the relay thread the
 * session service's method into its dependency literal. That shape had three
 * separate problems and only the first is obvious:
 *
 *   1. A per-proc wrapper is a per-proc chance to FORGET. POD-379's idempotency
 *      oracle exists because omitting it on one route is a silent, real regression.
 *   2. It made the issue family depend on the session family for a property that
 *      belongs to neither — `withMutation(mutationId, 'issues.close', …)` reads as
 *      an issue command borrowing a session service.
 *   3. It hid the async subtlety in a 5,600-line service, where the next author of
 *      a second copy would not find it. `JSON.stringify(promise)` is `'{}'`, so a
 *      naive copy durably records an empty result and poisons every replay.
 *
 * It lives in `@podium/sync` rather than in `apps/server` because the durable
 * mechanism it wraps is this package's (`SyncRepository.getAppliedMutation` /
 * `recordAppliedMutation`, docs/spec/outbox-write-path.md §2.1) and because a
 * framework property must not be reachable only through one app's service graph.
 *
 * ---------------------------------------------------------------------------
 * THE SEMANTICS, PRESERVED EXACTLY
 * ---------------------------------------------------------------------------
 *
 *   - No `mutationId` ⇒ no dedup at all. The write runs, every time, and NOTHING
 *     is recorded. (POD-379 pins this as must-not-change: the client outbox stamps
 *     an id only for the entries it queues.)
 *   - A recorded id returns its RECORDED result without running the body. The
 *     result travels through JSON, so a replay is deep-equal and not identical.
 *   - An async body records its RESOLVED value, and a REJECTED body records
 *     nothing — a failed mutation must be retryable, and recording it as applied
 *     would durably convert a transient failure into a permanent one.
 *
 * ---------------------------------------------------------------------------
 * ONE AT A TIME ACROSS SERVER PROCESSES: DECIDE INSIDE THE WRITE (POD-8100)
 * ---------------------------------------------------------------------------
 *
 * {@link MutationLedger.apply} reads the receipt as the FIRST statement of the
 * unit of work, then runs the body and records the receipt in the same unit.
 * The unit is the workspace's write transaction, and every write transaction of
 * a workspace takes the workspace write lock at its start (Postgres: the
 * `sync_feed` row the driver locks in `begin('write')`; SQLite: `BEGIN
 * IMMEDIATE`, one writer per file). So two deliveries of one id, in one server
 * process or in two, are ordered by that lock: the second one's read runs after
 * the first one's commit, finds the receipt, and replays it. Nothing in this
 * process's memory takes part in that order. A replay's answer is built after
 * the unit returned, so a digest's rebuild reads no rows inside the lock.
 *
 * The pattern every guard of this kind follows (docs/agents/server-data.md,
 * "One at a time across server processes"):
 *
 *     await store.transact(async () => {
 *       const row = await repo.get(id)        // read under the workspace lock
 *       if (!canDo(row)) return refuse(row)   // decide: join or refuse
 *       await repo.write(next(row))           // write
 *     })
 *
 * Nothing slow inside (no machine, provider or file store); the loser joins or
 * refuses with a message, never loops; a table outside the workspace lock
 * (`jobs`, `meta`, `server_secrets`, `member_window_presence`) needs the
 * one-statement form instead.
 *
 * {@link MutationLedger.applyUnfenced} is the exception, for a body that cannot
 * run inside a write transaction (it waits for a machine or changes a session
 * held in memory): receipt lookup, body, then receipt, each on its own. That is
 * PROCESS-LOCAL admission only: a delivery that arrives while the first one still
 * runs in THIS ledger joins it, and nothing orders deliveries on two processes.
 * Its callers' "once" across processes belongs to their own tasks (POD-8062,
 * POD-8064, the run command).
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS DOES *NOT* DO — the ordering, which belongs to the caller
 * ---------------------------------------------------------------------------
 *
 * Dedup must run AFTER authorization, never before: a replay of a write whose
 * grant has since been revoked has to be REJECTED, not served out of the dedup
 * cache (ADR 3 D8 / readiness §3.1.3 A1 — the cache must not launder a write the
 * principal may no longer make). This class therefore takes no principal and makes
 * no authorization decision; it is called by an envelope that has already
 * authorized. The two session envelopes (`PresenceRegistry.execute`,
 * `dispatchSessionCommand`) both do so in that order; a write route reaches a
 * handler only through its registration's entry point (ADR 12 D9,
 * `apps/server/src/modules/write-routes/write-routes.test.ts`).
 */

/**
 * The durable half, as the ledger needs it — the two `SyncRepository` methods and
 * nothing else.
 *
 * A structural `interface` rather than a `Pick<SyncRepository, …>` because the
 * ledger is also constructed over an in-memory double in tests, and because the
 * whole point of the relocation is that the ledger does not know what a store is.
 */
/** A prior storage key eligible only before an immutable upgrade boundary. */
export interface AppliedMutationFallback {
  readonly mutationId: MutationId
  readonly before: number
}

export interface AppliedMutationStore {
  /** The stored result of an already-applied mutation, or undefined if new. */
  getAppliedMutation(
    mutationId: MutationId,
    fallback?: AppliedMutationFallback,
  ): string | undefined | Promise<string | undefined>
  recordAppliedMutation(
    mutationId: MutationId,
    proc: string,
    result: string,
    appliedAt: number,
  ): void | Promise<void>
}

/**
 * THE LARGEST RESULT A RECEIPT STORES WHOLE (POD-7035), in characters of its JSON.
 *
 * A receipt holds its command's answer so that a replay can return it. Some
 * answers are bulky: an issue command answers with the whole issue report, and
 * one task's panel made that 235 KB; `issues.mailInbox` answered with the whole
 * mailbox, 344 KB a call. Stored whole, they made `applied_mutations` the
 * largest table on the operator's database (760 MB, up to 150 MB a day). A
 * result above this size is stored as its command's DIGEST instead, when the
 * command can rebuild its answer from one ({@link ReceiptCompaction}); a command
 * that cannot still stores it whole.
 */
export const RECEIPT_RESULT_INLINE_MAX = 4096

/**
 * How a command whose answer can be large keeps its receipt small (POD-7035).
 *
 * EXACTLY ONCE IS UNCHANGED: a replay still never runs the body, so the write
 * still applies once. What a digest gives up is the byte-identical answer: the
 * replay rebuilds it from the digest and the current rows (an issue report as it
 * is now, a mailbox's messages as they are now with the original's unread
 * markers), which is what a caller that lost the first answer would read next.
 */
export interface ReceiptCompaction<T = unknown> {
  /**
   * The stand-in stored for `value`, a few hundred bytes of JSON; `undefined`
   * when this answer has none, and the result is stored whole.
   */
  digest(value: T): unknown
  /** The replay's answer, rebuilt from the stored digest. Runs no write. */
  replay(digest: unknown): Promise<T>
}

/** The one key of a stored digest, so a replay can tell it from a result. */
const DIGEST_KEY = '$receiptDigest'

/** The digest a stored receipt holds, or `undefined` when it holds a whole result. */
function storedDigest(stored: unknown): { digest: unknown } | undefined {
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return undefined
  const keys = Object.keys(stored)
  if (keys.length !== 1 || keys[0] !== DIGEST_KEY) return undefined
  return { digest: (stored as Record<string, unknown>)[DIGEST_KEY] }
}

/** Whether a call APPLIED its body or REPLAYED a recorded result. */
export type MutationOutcome = 'applied' | 'replayed'

export interface MutationApplication<T> {
  outcome: MutationOutcome
  value: T
}

/**
 * Runs `fn` as ONE unit of work: everything it writes commits together or not at
 * all. The server passes its store's `transact`.
 */
export type MutationUnitOfWork = <T>(fn: () => Promise<T>) => Promise<T>

export interface MutationApplyOptions {
  /** An authorized legacy key, looked up with the current key in one statement. */
  readonly fallback?: AppliedMutationFallback
  /**
   * THE UNIT THE DECISION RUNS IN (ADR 2 D10, ADR 12 D2 step 7; POD-6273,
   * POD-8100). Absent: the ledger's own, the store's `transact`.
   *
   * The receipt read, the body and the receipt insert run inside it: they see
   * every earlier commit of the workspace, commit together, and a rollback takes
   * both, so the retry finds no receipt and runs again. A caller passes its own
   * to add what its unit carries (the sync write entry point: write
   * provenance); it must still be one write transaction of the workspace.
   *
   * With no `mutationId` the body runs inside the unit only when one is passed
   * here; nothing is recorded.
   */
  readonly unit?: MutationUnitOfWork
  /**
   * How this command's large answers are stored and replayed
   * ({@link RECEIPT_RESULT_INLINE_MAX}). Without one, every result is stored
   * whole, and a stored digest cannot be replayed.
   */
  readonly compaction?: ReceiptCompaction
}

/** {@link MutationLedger.applyUnfenced}'s options: no unit, it runs in none. */
export type MutationUnfencedOptions = Omit<MutationApplyOptions, 'unit'>

/** What the unit of {@link MutationLedger.apply} decided, read after it returned. */
type Decision<T> =
  | { readonly kind: 'applied'; readonly value: T }
  | { readonly kind: 'replayed'; readonly stored: string }

export class MutationLedger {
  /**
   * The deliveries {@link applyUnfenced} runs, by mutation id, held through the
   * receipt: a second delivery of the same id in THIS process joins the first
   * one's answer instead of running the body again. Per ledger, and one ledger
   * is built per workspace composition, so this is per workspace. Used by
   * `applyUnfenced` only; `apply` is ordered by the workspace write lock.
   *
   * Remove with POD-8062 and POD-8064: once a message send, an answer and a
   * session lifecycle command each own their "once" in the database (the
   * message row's id, the answer, the run command's id), nothing calls
   * `applyUnfenced` and this map goes with it.
   */
  private readonly inFlight = new Map<string, Promise<MutationApplication<unknown>>>()

  constructor(
    private readonly store: AppliedMutationStore,
    private readonly now: () => number,
    /** One write transaction of the workspace: the store's `transact`. */
    private readonly transact: MutationUnitOfWork,
  ) {}

  /**
   * Run `body` at most once per `mutationId`, and say which happened.
   *
   * The receipt is read inside the unit (`options.unit`, else the store's
   * transaction), under the workspace write lock: see the file header. A body
   * that waits for a machine or a provider must not come here; it goes to
   * {@link applyUnfenced}.
   *
   * `proc` is the dotted command name the receipt is recorded under. It is
   * recorded but never READ by this class: dedup is keyed on the mutationId
   * ALONE, deliberately, because the client outbox replays one entry under one id
   * and a proc-qualified key would let the same queued write apply twice by
   * arriving on two transports.
   */
  async apply<T>(
    mutationId: MutationId | undefined,
    proc: string,
    body: () => T | Promise<T>,
    options: MutationApplyOptions = {},
  ): Promise<MutationApplication<Awaited<T>>> {
    if (!mutationId) {
      const unit = options.unit
      const value = unit ? await unit(async () => await body()) : await body()
      return { outcome: 'applied', value }
    }
    const unit = options.unit ?? this.transact
    const decision = await unit(async (): Promise<Decision<Awaited<T>>> => {
      // FIRST, under the workspace write lock: a delivery that committed before
      // this unit began is visible here, on any server process.
      const prior = await this.store.getAppliedMutation(mutationId, options.fallback)
      if (prior !== undefined) return { kind: 'replayed', stored: prior }
      const value = await body()
      await this.record(mutationId, proc, value, options.compaction)
      return { kind: 'applied', value }
    })
    if (decision.kind === 'applied') return { outcome: 'applied', value: decision.value }
    // Built after the unit returned: a digest's rebuild reads rows, and the
    // replay's unit holds the workspace lock while writing nothing.
    return {
      outcome: 'replayed',
      value: await this.replay<Awaited<T>>(proc, decision.stored, options),
    }
  }

  /** {@link apply} when the caller does not need the outcome — the common case. */
  async once<T>(
    mutationId: MutationId | undefined,
    proc: string,
    body: () => T | Promise<T>,
    options: MutationApplyOptions = {},
  ): Promise<Awaited<T>> {
    return (await this.apply(mutationId, proc, body, options)).value
  }

  /**
   * {@link apply} for a body that cannot run inside a write transaction: it waits
   * for a machine, changes a session held in memory, or calls a provider. The
   * receipt is looked up, the body runs, then the receipt is recorded, each on
   * its own.
   *
   * Once per id only within this ledger: a delivery that arrives while the first
   * still runs joins it ({@link inFlight}). Across two server processes nothing
   * orders them, and a crash between body and receipt lets the retry run the
   * body again. Each caller is listed with the task that will own its "once"
   * (POD-8100 report): message sends and queued input POD-8062, answers
   * POD-8064, session lifecycle commands the run command's id.
   */
  async applyUnfenced<T>(
    mutationId: MutationId | undefined,
    proc: string,
    body: () => T | Promise<T>,
    options: MutationUnfencedOptions = {},
  ): Promise<MutationApplication<Awaited<T>>> {
    if (!mutationId) return { outcome: 'applied', value: await body() }

    const inFlight = this.inFlight.get(mutationId)
    if (inFlight !== undefined) {
      return { outcome: 'replayed', value: (await inFlight).value as Awaited<T> }
    }

    // Establish the join point BEFORE the durable lookup yields. Two deliveries
    // arriving together must not both observe a missing row and run the body.
    const owner = (async (): Promise<MutationApplication<Awaited<T>>> => {
      const prior = await this.store.getAppliedMutation(mutationId, options.fallback)
      if (prior !== undefined) {
        return { outcome: 'replayed', value: await this.replay<Awaited<T>>(proc, prior, options) }
      }
      const value = await body()
      await this.record(mutationId, proc, value, options.compaction)
      return { outcome: 'applied', value }
    })()
    // Share the promise the owner awaits: a derived value-only promise would
    // reject unobserved when no concurrent delivery joins it.
    this.inFlight.set(mutationId, owner)
    try {
      return await owner
    } finally {
      if (this.inFlight.get(mutationId) === owner) this.inFlight.delete(mutationId)
    }
  }

  /** A stored receipt's answer: its result, or the answer rebuilt from its digest. */
  private async replay<T>(
    proc: string,
    prior: string,
    options: MutationUnfencedOptions,
  ): Promise<T> {
    const stored: unknown = JSON.parse(prior)
    const compacted = storedDigest(stored)
    if (compacted === undefined) return stored as T
    if (options.compaction === undefined) {
      // A receipt holds a digest only when a call with a compaction stored
      // it. A replay through a door without one cannot rebuild the answer,
      // and returning the digest as if it were the answer would be a lie.
      throw new Error(`the receipt of ${proc} holds a digest this call cannot replay`)
    }
    return (await options.compaction.replay(compacted.digest)) as T
  }

  private async record(
    mutationId: MutationId,
    proc: string,
    value: unknown,
    compaction: ReceiptCompaction | undefined,
  ): Promise<void> {
    await this.store.recordAppliedMutation(
      mutationId,
      proc,
      storedResult(value, compaction),
      this.now(),
    )
  }
}

/** What a receipt stores for `value`: the result, or its digest when the result is large. */
export function storedResult(value: unknown, compaction: ReceiptCompaction | undefined): string {
  const whole = JSON.stringify(value ?? null)
  if (compaction === undefined || whole.length <= RECEIPT_RESULT_INLINE_MAX) return whole
  const digest = compaction.digest(value)
  if (digest === undefined) return whole
  return JSON.stringify({ [DIGEST_KEY]: digest })
}

/**
 * The ledger as a CONSUMER declares it.
 *
 * A `Pick` of the real class rather than a hand-written pair of signatures: a
 * restated signature is a second declaration that typechecks while drifting, and
 * the class above is where these methods are already documented.
 */
export type MutationLedgerPort = Pick<MutationLedger, 'apply' | 'once' | 'applyUnfenced'>
