/**
 * THE COLLAPSED DELTA (POD-7981, design catch-up-after-absence §7).
 *
 * A delta answers `(from, through]` with every change the viewer may see, one row per
 * change ({@link scopeChangesRange}). Collapsed, it answers the same range with each
 * changed record ONCE, in its last state in the range. It is still a delta: driven by the
 * change log, covering everything the viewer may see, advancing the cursor, carrying
 * removals, visibility events and command provenance. Its frames are what a client already
 * accepts: rows sparse inside the certified range, seqs non-decreasing (Amendment 1 D13).
 *
 * TWO PASSES, ONE SNAPSHOT.
 *
 * Pass 1 ({@link planCollapsedRange}) reads the range BY NAME, in the uncollapsed delta's
 * own pages, and reads no payload:
 *  - the last seq of each record;
 *  - every row that must survive on its own (below);
 *  - the visibility edges of EVERY row, superseded ones included, page by page as
 *    `scopeBatch` evaluates them: a grant followed by an unrelated edit of the same row
 *    must still move visibility. A page whose derived rows pass the rescope threshold
 *    answers `rescope`, so the collapsed path rescopes exactly when the uncollapsed one
 *    would; and because the pass ends before the first byte, it is always a clean refusal;
 *  - per derived subject, the last causing seq. Every derived row is decided against the
 *    snapshot's CURRENT state (`anchorFor`), so all of one subject's derived rows have the
 *    same outcome and the last stands for them all;
 *  - the seqs at which the viewer's access moved.
 *
 * Pass 2 ({@link scopeCollapsedRange}) sends what survived, in seq order: the stored rows
 * read by seq in batches, decided and shaped as ever, with the derived rows whose causing
 * seq falls in the batch's range. Each frame certifies `(previous, last seq in it]`; the
 * last runs through `through`. `access` is on the frame whose range holds an access move.
 *
 * ROWS THAT SURVIVE: a record's last change; every row carrying command provenance (the
 * client retires its optimistic overlay from that envelope, which the feed carries once,
 * ADR 2 D8); every row of a kind declared as steps (`STEP_RECORD_KINDS`, ADR 2 Amendment 1
 * D16). So a record can appear more than once, always in seq order.
 *
 * WHY THE END STATE IS THE SAME. An upsert carries the whole record and a remove nothing,
 * so a record's state after its rows is its last row's. `decide` reads the record's name
 * and the snapshot, never the row, so all of a record's rows are visible or none. A
 * record's last ordinary row and its last derived row are both sent, ordinary first at a
 * shared seq as `scopeBatch` orders them, so whichever came last is applied last.
 *
 * COST PER REQUEST. Pass 1 holds one names page, one map entry per distinct record changed
 * in the range (its key and last seq), one per derived subject, and one number per surviving
 * row and per access move; nothing per superseded row. Pass 2 holds one batch of stored rows.
 * At the scan bound (200,000 changes) the worst case is every change a different record:
 * 200,000 entries, of the order of 40 MB (an estimate at ~200 bytes an entry). Measured at
 * the bound over 5,000 records (POD-7981 bench): first byte after 0.47 s on SQLite and 1.8 s
 * on Postgres, against the worker's ten-minute deadline. The read snapshot is held through
 * pass 1, which blocks SQLite checkpointing (`producer.ts`), but the whole answer ends in
 * 0.7 s / 2.2 s where the uncollapsed one held it 8.4 s / 14 s for the same range.
 */

import type { Principal } from '@podium/protocol'
import { MetadataEntityKind } from '@podium/protocol'
import {
  ChangeRangeBootstrapRequired,
  type CollapsibleChangeLog,
  retainsAfter,
  sequencedChangesOf,
} from '../change-log'
import { type AnchorRef, type EntityRef, entityKey, humanOf } from '../feed/visibility'
import type { ScopedChange } from './change-lifecycle'
import { anchorFor, type ScopedDelivery, type ScopingDeps, shapedChange } from './scoping'

/** How a collapsed range is read and framed. */
export interface CollapseOptions {
  /**
   * Stored rows per names page: the uncollapsed delta's page size, so the rescope
   * threshold is applied to the same pages and fires exactly when it would there.
   */
  readonly pageRows: number
  /** Stored rows per emitted frame (the uncollapsed delta's 500). */
  readonly frameRows: number
  /**
   * Derived rows per emitted frame, at most, unless one seq alone has more (a seq's rows
   * are never split across frames). Default: the rescope threshold, the most derived
   * rows an uncollapsed frame can carry.
   */
  readonly frameDerivedRows?: number
  /** Kinds whose rows are steps (`STEP_RECORD_KINDS`): every row is sent. */
  readonly stepKinds: ReadonlySet<string>
  /**
   * Called before each names page of pass 1: the caller's abort and deadline check. Pass 1
   * reads the whole range before the first byte, so a job that ran out of time stops here
   * instead of after the scan.
   */
  readonly beforePage?: () => void
}

/** A derived row's subject and the last seq whose change moved it, in pass-1 order. */
interface DerivedSubject {
  readonly seq: number
  readonly subject: EntityRef
}

/** What pass 1 learned: everything pass 2 needs, and nothing it does not. */
export interface CollapsedPlan {
  readonly kind: 'plan'
  readonly from: number
  readonly through: number
  /** Names read in pass 1, every row of the range (unknown kinds included). */
  readonly scanned: number
  /** Distinct records changed in the range (known kinds). */
  readonly records: number
  /** Stored rows pass 2 reads and decides: last changes plus surviving earlier rows. */
  readonly survivors: readonly number[]
  /** Derived rows to send, by subject, ascending by causing seq. */
  readonly derived: readonly DerivedSubject[]
  /** Seqs at which this viewer's access moved, ascending. */
  readonly accessSeqs: readonly number[]
}

/** Pass 1's other answer: the range moves this viewer's access by more than a delta carries. */
export interface CollapsedRescope {
  readonly kind: 'rescope'
  readonly throughSeq: number
  readonly reason: string
  readonly scanned: number
}

/**
 * PASS 1: the range by name, before any byte is sent. Throws
 * {@link ChangeRangeBootstrapRequired} for a range the log no longer holds whole, exactly
 * as the uncollapsed read does.
 */
export async function planCollapsedRange(
  store: CollapsibleChangeLog,
  deps: ScopingDeps,
  principal: Principal,
  from: number,
  through: number,
  options: CollapseOptions,
): Promise<CollapsedPlan | CollapsedRescope> {
  const { pageRows } = options
  if (!Number.isSafeInteger(pageRows) || pageRows <= 0)
    throw new RangeError('pageRows must be positive')
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(through) || from < 0 || from > through)
    throw new ChangeRangeBootstrapRequired('compacted-or-unknown')
  const human = humanOf(principal)
  const known = new Map<string, boolean>()
  const isKnown = (entity: string): boolean => {
    let answer = known.get(entity)
    if (answer === undefined) {
      answer = MetadataEntityKind.safeParse(entity).success
      known.set(entity, answer)
    }
    return answer
  }
  // Re-inserted on every change, so iteration order is ascending by last seq.
  const last = new Map<string, number>()
  const derived = new Map<string, DerivedSubject>()
  const kept: number[] = []
  const accessSeqs: number[] = []
  let scanned = 0
  let cursor = from
  while (cursor < through) {
    options.beforePage?.()
    const page = await store.changeRefsInRange(cursor, through, pageRows)
    // After the page, before it is used: `readChangesRange`'s rule, so a prune that
    // committed under a live read is a refusal, never a hole.
    if (!(await retainsAfter(store, cursor)))
      throw new ChangeRangeBootstrapRequired('compacted-or-unknown')
    if (page.length === 0) break
    scanned += page.length
    const pageEnd = page[page.length - 1]!.seq
    // The rows `sequencedChangesOf` keeps: a kind this build does not know is left out,
    // and its seq is still certified by the frame whose range holds it.
    const refs: AnchorRef[] = []
    for (const ref of page) {
      if (!isKnown(ref.entity)) continue
      const key = entityKey(ref.entity, ref.entityId)
      last.delete(key)
      last.set(key, ref.seq)
      if (ref.provenance || options.stepKinds.has(ref.entity)) kept.push(ref.seq)
      refs.push({
        entity: ref.entity as MetadataEntityKind,
        entityId: ref.entityId,
        seq: ref.seq,
      })
    }
    if (refs.length === 0) {
      cursor = pageEnd
      continue
    }
    const edges = await deps.anchors.visibilityEdges(refs)
    let anchoredRows = 0
    const moved: DerivedSubject[] = []
    for (const [index, edge] of edges.entries()) {
      if (edge === null || human === null || !edge.audience.includes(human)) continue
      const seq = refs[index]!.seq!
      // Named in the audience is the access move itself, even with no subjects.
      if (accessSeqs[accessSeqs.length - 1] !== seq) accessSeqs.push(seq)
      anchoredRows += edge.subjects.length
      for (const subject of edge.subjects) moved.push({ seq, subject })
    }
    // The uncollapsed page's own test (`scopeBatch`), on the same page and count.
    if (anchoredRows > deps.rescopeThreshold) {
      return {
        kind: 'rescope',
        throughSeq: pageEnd,
        reason: `visibility-change:${anchoredRows}-rows-over-threshold-${deps.rescopeThreshold}`,
        scanned,
      }
    }
    for (const entry of moved) {
      const key = entityKey(entry.subject.entity, entry.subject.entityId)
      derived.delete(key)
      derived.set(key, entry)
    }
    cursor = pageEnd
  }
  return {
    kind: 'plan',
    from,
    through,
    scanned,
    records: last.size,
    survivors: mergeAscending([...last.values()], kept),
    derived: [...derived.values()],
    accessSeqs,
  }
}

/** Two ascending seq lists as one, each seq once. */
function mergeAscending(a: readonly number[], b: readonly number[]): number[] {
  const out: number[] = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    const next = j >= b.length || (i < a.length && a[i]! <= b[j]!) ? a[i++]! : b[j++]!
    if (out[out.length - 1] !== next) out.push(next)
  }
  return out
}

/** One frame's share of a plan: its stored seqs, its derived subjects, and its upper bound. */
interface FramePlan {
  readonly throughSeq: number
  readonly seqs: readonly number[]
  readonly derived: readonly DerivedSubject[]
}

/**
 * The plan cut into frames: at most `frameRows` stored rows and `frameDerivedRows`
 * derived rows each, cut only between seqs, the last running through the plan's end.
 * Always at least one frame, as the uncollapsed delta always certifies its range.
 */
function* framesOf(plan: CollapsedPlan, frameRows: number, frameDerivedRows: number) {
  const { survivors, derived } = plan
  let i = 0
  let j = 0
  let seqs: number[] = []
  let rows: DerivedSubject[] = []
  let lastSeq = plan.from
  while (i < survivors.length || j < derived.length) {
    const seq = Math.min(survivors[i] ?? Infinity, derived[j]?.seq ?? Infinity)
    const stored = survivors[i] === seq ? 1 : 0
    let end = j
    while (end < derived.length && derived[end]!.seq === seq) end++
    const full = seqs.length + stored > frameRows || rows.length + (end - j) > frameDerivedRows
    if (full && seqs.length + rows.length > 0) {
      yield { throughSeq: lastSeq, seqs, derived: rows } satisfies FramePlan
      seqs = []
      rows = []
    }
    if (stored) {
      seqs.push(seq)
      i++
    }
    for (; j < end; j++) rows.push(derived[j]!)
    lastSeq = seq
  }
  yield { throughSeq: plan.through, seqs, derived: rows } satisfies FramePlan
}

/**
 * PASS 2: the plan's rows as frames. Each stored row is read by seq (one statement per
 * frame), decided and shaped as `scopeBatch` does; each derived subject is anchored as
 * `scopeBatch` anchors it, against the snapshot's current value. Throws
 * {@link ChangeRangeBootstrapRequired} if a planned row is gone (the log was pruned under
 * a read outside a snapshot) or its payload is corrupt.
 */
export async function* scopeCollapsedRange(
  store: Pick<CollapsibleChangeLog, 'changesAtSeqs'>,
  deps: ScopingDeps,
  principal: Principal,
  plan: CollapsedPlan,
  options: CollapseOptions,
): AsyncIterable<Extract<ScopedDelivery, { kind: 'batch' }> & { readonly fromSeq: number }> {
  let previous = plan.from
  let access = 0
  for (const frame of framesOf(
    plan,
    options.frameRows,
    options.frameDerivedRows ?? deps.rescopeThreshold,
  )) {
    const stored = frame.seqs.length === 0 ? [] : await store.changesAtSeqs(frame.seqs)
    if (stored.length !== frame.seqs.length)
      throw new ChangeRangeBootstrapRequired('compacted-or-unknown')
    const changes = sequencedChangesOf(stored)
    const subjects = frame.derived.map((entry) => entry.subject)
    // One preparation for the frame, as `prepareBatch` makes one per page: the rows and
    // the subjects every decision below reaches.
    const refs: EntityRef[] = changes.map(({ entity, entityId }) => ({ entity, entityId }))
    refs.push(...subjects)
    const prepared = refs.length === 0 ? undefined : deps.policy.forBatch?.(refs)
    const policy = prepared === undefined ? deps.policy : await prepared
    const scoped: ScopingDeps = { ...deps, policy }
    const values = subjects.length === 0 ? [] : await deps.anchors.currentValuesOf(subjects)
    const visible: ScopedChange[] = []
    for (const change of changes) {
      if (policy.decide(principal, change).visible)
        visible.push(shapedChange(policy, principal, change))
    }
    const anchored = frame.derived.map((entry, index) =>
      anchorFor(scoped, principal, entry.subject, entry.seq, values[index]),
    )
    // Ordinary before derived at a shared seq, as `scopeBatch` orders them: a stable sort.
    const rows = [...visible, ...anchored].sort((a, b) => a.seq - b.seq)
    let moved = false
    while (access < plan.accessSeqs.length && plan.accessSeqs[access]! <= frame.throughSeq) {
      moved = true
      access++
    }
    yield {
      kind: 'batch',
      fromSeq: previous,
      throughSeq: frame.throughSeq,
      changes: rows,
      ...(moved ? { access: true as const } : {}),
    }
    previous = frame.throughSeq
  }
}
