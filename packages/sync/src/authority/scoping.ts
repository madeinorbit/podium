/**
 * THE SCOPED SLICE — one global batch, evaluated for ONE principal (POD-1077;
 * ADR 2 Amendment 1 D12/D13/D14).
 *
 * ---------------------------------------------------------------------------
 * THE ONE IDEA IN THIS FILE: THE RANGE TRAVELS WITH THE FILTER
 * ---------------------------------------------------------------------------
 *
 * D13 requires the filter and the watermark to land TOGETHER, and POD-351 stated
 * the failure precisely: *a filter without a watermark is a protocol break, and
 * every suppressed row without one is a permanent invisible gap that heal-loops
 * forever.* The replica's rule is `fromSeq === cursor`; a suppressed seq that
 * nobody certifies is a hole the replica can only respond to by healing, and the
 * heal returns the same filtered rows, forever.
 *
 * That failure is not prevented here by remembering to call a second method. It
 * is prevented by the TYPE: {@link ScopedDelivery} carries `throughSeq` — the
 * inclusive upper bound of the range that was evaluated — as a required field
 * beside `changes`. There is no way to hand a caller a filtered list without also
 * handing it the range the filtering covered, so a suppressed row cannot be
 * delivered as silence. `changes: []` with `throughSeq` above the receiver's
 * position IS the watermark, and under private-by-default it is the normal path.
 *
 * ---------------------------------------------------------------------------
 * WHY THE EVALUATION LIVES ON THE AUTHORITY SIDE
 * ---------------------------------------------------------------------------
 *
 * D12 consequence 7: *"the authority evaluates visibility; the replica never
 * filters, never re-checks, and never receives a row it may not see."* The Feed
 * publisher owns FRAMING — per-connection `fromSeq`, coalescing, the bounded
 * queue, demotion. This module owns the DECISION. One filtering site, one framing
 * site, and neither can be written without the other because the framing side is
 * handed a `ScopedDelivery` and nothing else.
 *
 * ---------------------------------------------------------------------------
 * `rescope` IS DERIVED, NEVER SUPPLIED
 * ---------------------------------------------------------------------------
 *
 * D14.4's terminal path is taken when a visibility change is too large to
 * enumerate. It is produced HERE, from the size of the set the POLICY derived —
 * never from a field a caller set. A caller that could ask for a rescope on
 * another principal's behalf would be an oracle for that principal's rights, and
 * the frame it produced would be indistinguishable from an honest one. So the
 * publisher has no `rescope` method to call: it applies the arm the derivation
 * chose, and `authority.scoped.test.ts` asserts the absence of any other route.
 */

import type { Principal } from '@podium/protocol'
import { type ChangeLogStore, type FloorReadable, readChangesRange } from '../change-log'
import type {
  EntityRef,
  FeedVisibilityPolicy,
  VisibilityAnchorPort,
  VisibilityEdge,
} from '../feed/visibility'
import { humanOf, shapedValue } from '../feed/visibility'
import type { ScopedChange, SequencedChange } from './change-lifecycle'

/**
 * What one principal is delivered for one evaluated range.
 *
 * Two arms and no third: either the range was evaluated and here is exactly what
 * you may see in it (D13), or your rights moved by more than it is worth
 * enumerating and you must re-bootstrap scoped (D14.4 → D7 rung 2). Both carry
 * `throughSeq`, so neither can advance a cursor without saying how far.
 */
export type ScopedDelivery =
  | {
      readonly kind: 'batch'
      /** Inclusive upper bound of the range evaluated against this principal. */
      readonly throughSeq: number
      /** Exactly the rows in that range this principal may see. MAY be empty. */
      readonly changes: readonly ScopedChange[]
      /**
       * THIS PRINCIPAL'S ACCESS MOVED in the range (POD-6947): a row in it is a
       * visibility edge whose audience names them, in either direction. What
       * they may see changed beyond these rows, so every decision taken against
       * their old access (a live topic admitted or refused) is taken again.
       * Absent when nothing moved.
       */
      readonly access?: true
    }
  | {
      readonly kind: 'rescope'
      readonly throughSeq: number
      /** Telemetry MUST be able to tell this from `resync-required` (D14.4). */
      readonly reason: string
    }

/** A subscriber on the ordered pipe, for ONE principal. */
export type ScopedSubscriber = (delivery: ScopedDelivery) => void

export interface ScopingDeps {
  readonly policy: FeedVisibilityPolicy
  readonly anchors: VisibilityAnchorPort
  /**
   * Above this many DERIVED anchored rows in one evaluation, take D14.4's
   * terminal path instead of enumerating.
   *
   * A dependency and not a constant because ADR 2 Amendment 1 D13.5/D14.4 leave
   * the numbers to POD-337's measurements and this document does not invent them.
   * The DEFAULT is deliberately small enough that the suite can reach both arms
   * without building a large fixture — a threshold no test can cross is a branch
   * no test covers.
   */
  readonly rescopeThreshold: number
}

export const DEFAULT_RESCOPE_THRESHOLD = 32

/**
 * The bound a deployed authority serves with (POD-6834). {@link
 * DEFAULT_RESCOPE_THRESHOLD} is the suite's number; serving with it made one
 * machine report (its row anchors that machine's tasks, its access rows the
 * member's checkouts: hundreds of rows) send every client back to a full
 * bootstrap of the whole slice, tens of thousands of rows, after every such
 * write. Enumerating a few thousand re-shaped rows in a delta costs a small
 * fraction of that; past it, re-bootstrapping is the cheaper path again.
 */
export const FEED_RESCOPE_THRESHOLD = 2_000

/**
 * ONE BATCH, EVALUATED ONCE, BEFORE ANY PRINCIPAL IS CONSIDERED [POD-3261].
 *
 * Two things in {@link scopeBatch} do not depend on the principal, and both were
 * being redone per principal:
 *
 *   THE VISIBILITY EDGE. `anchors.visibilityEdges(changes)` answers "did this row
 *   move anyone's visibility", and its answer — an audience and a subject list —
 *   is a property of the row and the tables, not of who is asking. The
 *   per-principal test is the `audience.includes(human)` line below, which is
 *   free once the edge is in hand.
 *
 *   THE PREFETCH. Every principal asks `decide` about the same refs, so the rows
 *   those decisions read are the same rows N times over. On a remote database
 *   each of those reads is a round trip, which is what makes this worth a
 *   separate pass rather than a memo.
 *
 * The subject refs are included in the prefetch, not just the changes: an
 * anchored row's `decide` and `currentValuesOf` reach rows the batch never
 * mentions, and a prefetch that stopped at the changes would leave exactly the
 * grant-driven fan-out unbatched.
 *
 * WHAT A CALLER MUST KNOW BEFORE SHARING ONE. A prepared batch is a set of
 * answers read at ONE moment. Sharing it across principals is correct only where
 * every principal's slice is meant to be judged against one state — which is
 * what the ordered drain in `authority.ts` already guarantees for a batch, by
 * capturing `throughSeq` before any subscriber can commit again. A caller that
 * cannot make that claim passes nothing and {@link scopeBatch} prepares its own.
 */
export interface PreparedBatch {
  /** The policy the whole batch is decided through: prefetched where the port
   *  can prefetch, the ordinary policy where it cannot. */
  readonly policy: FeedVisibilityPolicy
  /** `visibilityEdges` per change, positionally. `null` is the common answer. */
  readonly edges: readonly (VisibilityEdge | null)[]
  /** Current values per edge subject, aligned with `edges`; resolved before the
   * synchronous per-principal loop starts. */
  readonly currentValues: readonly (readonly unknown[])[]
}

export async function prepareBatch(
  deps: Pick<ScopingDeps, 'policy' | 'anchors'>,
  changes: readonly SequencedChange[],
): Promise<PreparedBatch> {
  const edges = await deps.anchors.visibilityEdges(
    changes.map(({ entity, entityId, seq }) => ({ entity, entityId, seq })),
  )
  const refs: EntityRef[] = changes.map(({ entity, entityId }) => ({ entity, entityId }))
  const subjects: EntityRef[] = []
  for (const edge of edges) {
    if (edge === null) continue
    for (const subject of edge.subjects) {
      refs.push(subject)
      subjects.push(subject)
    }
  }
  const prepared = deps.policy.forBatch?.(refs)
  const policy = prepared === undefined ? deps.policy : await prepared
  // Every subject's value in one call, then dealt back to its edge in order.
  const values = subjects.length === 0 ? [] : await deps.anchors.currentValuesOf(subjects)
  const currentValues: unknown[][] = []
  let next = 0
  for (const edge of edges) {
    const own: unknown[] = []
    if (edge !== null) {
      for (let i = 0; i < edge.subjects.length; i++) own.push(values[next++])
    }
    currentValues.push(own)
  }
  return { policy, edges, currentValues }
}

/**
 * Evaluate one appended batch for one principal.
 *
 * `throughSeq` is the head of the range the AUTHORITY evaluated, not the last
 * visible row's seq. That distinction is the whole watermark: taking it from the
 * data would certify a range that ends where the visible data ends, silently
 * skipping every seq that was evaluated and suppressed — the invisible permanent
 * gap, arriving through the exact door D13 was written to close.
 *
 * `prepared` is the batch's principal-independent half, shared across the
 * subscriber loop by the caller that owns the loop. Absent, it is computed here
 * for this one principal — same answers, one principal's worth of batching.
 */
export async function scopeBatch(
  deps: ScopingDeps,
  principal: Principal,
  changes: readonly SequencedChange[],
  throughSeq: number,
  prepared?: PreparedBatch,
): Promise<ScopedDelivery> {
  const resolved = prepared ?? (await prepareBatch(deps, changes))
  const visible: ScopedChange[] = []
  const anchored: ScopedChange[] = []
  let access = false
  const human = humanOf(principal)
  // Every decision in this pass — the ordinary rows and the anchored ones — goes
  // through the prepared policy, or the two halves would answer from two states.
  const scoped: ScopingDeps = { ...deps, policy: resolved.policy }

  for (const [index, change] of changes.entries()) {
    // 1. The ordinary path: is this row in this principal's slice right now?
    if (scoped.policy.decide(principal, change).visible) {
      visible.push(shapedChange(scoped.policy, principal, change))
    }

    // 2. D14.3: did this row MOVE anyone's visibility? Asked of the port that
    //    owns the tables, never inferred from the payload — a payload-shaped
    //    check would classify by content, and content is exactly what a caller
    //    controls.
    const edge = resolved.edges[index] ?? null
    if (edge === null) continue
    // A principal with no human (machine/system) is in nobody's audience by
    // construction — `audience` names HUMANS whose view moved (D14.3).
    if (human === null || !edge.audience.includes(human)) continue
    // Named in the audience is the access move itself, even when no row
    // follows from it (an edge with no subjects).
    access = true
    for (const [subjectIndex, subject] of edge.subjects.entries()) {
      anchored.push(
        anchorFor(
          scoped,
          principal,
          subject,
          change.seq,
          resolved.currentValues[index]?.[subjectIndex],
        ),
      )
    }
  }

  if (anchored.length > deps.rescopeThreshold) {
    // D14.4: the terminal path, chosen from the size of the DERIVED set. No input
    // reaches this branch; a caller cannot ask for it.
    return {
      kind: 'rescope',
      throughSeq,
      reason: `visibility-change:${anchored.length}-rows-over-threshold-${deps.rescopeThreshold}`,
    }
  }

  // Anchored rows share the seq of the change that caused them (D14.3), so the
  // sort must be STABLE and must not attempt to order within a seq: uniqueness of
  // `seq` is a property of the global log, not of a per-principal frame.
  const rows = [...visible, ...anchored].sort((a, b) => a.seq - b.seq)
  return { kind: 'batch', throughSeq, changes: rows, ...(access ? { access: true } : {}) }
}

/**
 * Two adjacent batches as one (D13.2's range extension): the later range's
 * head, both row lists in order, and an access move if either carried one.
 */
export function extendBatch(
  previous: Extract<ScopedDelivery, { kind: 'batch' }>,
  next: Extract<ScopedDelivery, { kind: 'batch' }>,
): Extract<ScopedDelivery, { kind: 'batch' }> {
  return {
    kind: 'batch',
    throughSeq: next.throughSeq,
    changes: [...previous.changes, ...next.changes],
    ...(previous.access || next.access ? { access: true } : {}),
  }
}

/**
 * THE INSTALLED WORLD for ONE principal, at ONE definite position (POD-1203).
 *
 * A separate type from {@link ScopedDelivery} and not a third arm of it, because
 * the two answer different questions and a caller must not be able to hand one
 * where the other is expected: a delivery says "here is what happened in the
 * range I evaluated", a bootstrap says "here is everything you may see, as of
 * `throughSeq`". `FeedPublisher.publish` takes the first and would silently frame
 * a bootstrap as a delta — a frame certifying `(fromSeq, seq]` whose rows are
 * the whole world — which is a contiguity break that no golden fixture could see.
 */
export interface ScopedBootstrap {
  /** The position the world was read at. The delta stream resumes here. */
  readonly throughSeq: number
  /** Positive state only, in seq order. Every row this principal may see. */
  readonly changes: readonly ScopedChange[]
}

/**
 * Evaluate the CURRENT STATE for one principal (ADR 2 D6 / Amendment 1 D15).
 *
 * SAME POLICY, DIFFERENT QUESTION, AND THE ANCHOR HALF IS DELIBERATELY ABSENT.
 * `scopeBatch` asks two things of every row: may you see it, and did it MOVE
 * anyone's visibility (D14.3, which derives `evict`/re-admit rows and can take
 * D14.4's terminal path). Neither derivation is meaningful here. A bootstrap has
 * no "before": there is no cache to evict from — the replica is installing one —
 * and a `rescope` telling a replica to re-bootstrap in the middle of its
 * bootstrap is a loop. Running the anchor half over a whole world would also trip
 * the rescope threshold on any instance large enough to have grant edges, so the
 * omission is load-bearing rather than an economy.
 *
 * What is NOT duplicated is the decision itself: `decide` is the same policy
 * object, called the same way, so there is still exactly one answer to "may this
 * principal see this row" in the kernel. `authority.scoped.test.ts` pins that a
 * row suppressed on the live path is suppressed here too.
 */
export async function scopeBootstrap(
  deps: Pick<ScopingDeps, 'policy'>,
  principal: Principal,
  state: readonly SequencedChange[],
  throughSeq: number,
): Promise<ScopedBootstrap> {
  // The state list is the complete world this pass will evaluate. Give a policy
  // that supports it one chance to build request-scoped batch maps before the
  // per-row decisions start; policies without that seam retain the same path.
  const prepared = deps.policy.forBootstrap?.(
    state.map(({ entity, entityId }) => ({ entity, entityId })),
  )
  const policy = prepared === undefined ? deps.policy : await prepared
  const changes: ScopedChange[] = []
  for (const row of state) {
    // Positive state ONLY (D15): a bootstrap installs what exists. A `remove` or
    // an `evict` in a bootstrap is malformed — there is nothing to delete from a
    // cache that does not exist yet, and a replica that applied one would be
    // holding a tombstone for an entity it was never told about.
    if (row.op !== 'upsert') continue
    if (!policy.decide(principal, row).visible) continue
    changes.push(shapedChange(policy, principal, row) as ScopedChange)
  }
  return { throughSeq, changes: changes.sort((a, b) => a.seq - b.seq) }
}

/** A visible change as `principal` may receive it: an upsert's value through the
 *  policy's shape (design §4.2), anything else as it is. Shared with the collapsed
 *  delta (`collapse.ts`), so both paths shape a row the same way. */
export function shapedChange<C extends SequencedChange>(
  policy: FeedVisibilityPolicy,
  principal: Principal,
  change: C,
): C {
  if (change.op !== 'upsert' || !policy.shape) return change
  const value = shapedValue(policy, principal, change, (change as { value?: unknown }).value)
  return value === (change as { value?: unknown }).value ? change : { ...change, value }
}

/**
 * One anchored row, with the OP DERIVED FROM THE POLICY.
 *
 * Re-admission (D14.2) needs the entity's current value; when the port has none —
 * the entity is gone — there is nothing to re-admit and the honest row is the
 * eviction, which is also what a replica holding a stale copy needs.
 *
 * `remove` is unreachable from here and that is normative (D14.5): reusing it
 * would make the replica render a revoked share as a deletion, and a later
 * re-grant as a resurrection.
 */
export function anchorFor(
  deps: ScopingDeps,
  principal: Principal,
  subject: EntityRef,
  seq: number,
  currentValue: unknown,
): ScopedChange {
  const base = { seq, entity: subject.entity, entityId: subject.entityId }
  if (deps.policy.decide(principal, subject).visible) {
    if (currentValue !== undefined) {
      return {
        ...base,
        op: 'upsert',
        value: shapedValue(deps.policy, principal, subject, currentValue),
      }
    }
  }
  return { ...base, op: 'evict' }
}

/** Shared bounded range semantics for the live authority and a worker snapshot. */
export async function* scopeChangesRange(
  store: FloorReadable & Pick<ChangeLogStore, 'changesInRange'>,
  deps: ScopingDeps,
  principal: Principal,
  from: number,
  through: number,
  pageRows: number,
): AsyncIterable<ScopedDelivery & { readonly fromSeq: number }> {
  let pending: SequencedChange[] | undefined
  let previous = from
  for await (const page of readChangesRange(store, from, through, pageRows)) {
    if (pending) {
      const end = pending[pending.length - 1]!.seq
      const delivery = await scopeBatch(deps, principal, pending, end)
      yield { ...delivery, fromSeq: previous }
      if (delivery.kind === 'rescope') return
      previous = end
    }
    pending = page
  }
  yield { ...(await scopeBatch(deps, principal, pending ?? [], through)), fromSeq: previous }
}
