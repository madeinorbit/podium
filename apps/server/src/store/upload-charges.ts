// workspace-scoped (POD-6959)
/**
 * WHAT EACH STORED OBJECT IS CHARGED (POD-8979, POD-9213). No file I/O, no copy in memory.
 *
 * An object's charge is what its workspace's stored bytes hold for it:
 *
 * - `measured`: a listing saw the object. Counted while its generation is the workspace's
 *   published one (`measured_upload_generation`).
 * - `reserved`: charged by an upload or a move since then. Its generation is the workspace's
 *   `upload_generation` at that moment; counted from the published generation on.
 *
 * `stored_blob_bytes` is the sum of the measured rows, `accepted_upload_bytes` of the reserved
 * ones. A measuring pass never rewrites the rows: {@link UploadChargeStatements.reconcile} takes
 * one listed page, compares it with the rows of that key range and writes the rows that differ.
 */
import type { BlobKey } from '@podium/blob-store'
import type { WorkspaceId } from '@podium/model'
import { and, asc, eq, gt, gte, inArray, lt, lte, notExists, or, type SQL, sql } from 'drizzle-orm'
import type { BlobDeletionTargets } from '../modules/files/immediate-blob-deletions'
import { dialectOf } from './executor/dialect-prepared'
import {
  type GlobalTables,
  preparedGlobal,
  type StoreDb,
  type StoreDrizzle,
} from './executor/sync-drizzle'
import { prefixUpperBound } from './prefix-range'

const P = (name: string) => sql.placeholder(name)
type Charges = GlobalTables['workspaceUploadCharges']
type Shape = 'keys' | 'prefix'

function target(db: StoreDrizzle, c: Charges, shape: Shape): SQL | undefined {
  if (shape === 'prefix') return and(gte(c.storageKey, P('lower')), lt(c.storageKey, P('upper')))
  const pg = dialectOf(db) === 'pg'
  const keys = pg
    ? sql`json_array_elements_text(CAST(${P('keys')} AS json)) AS targets(value)`
    : sql`json_each(${P('keys')}) AS targets`
  const selected = db
    .select({ key: pg ? sql<string>`targets.value COLLATE "C"` : sql<string>`targets.value` })
    .from(keys)
  // An array InitPlan makes Postgres seek every requested key. IN (subquery)
  // instead lets a semi-join walk the workspace before filtering those keys.
  return pg ? sql`${c.storageKey} = ANY(ARRAY(${selected}))` : inArray(c.storageKey, selected)
}

const isMeasured = (c: Charges) => and(eq(c.kind, 'measured'), eq(c.generation, P('measured')))
/** A reservation made before generation `before`: a later one is of a newer object. */
const isReserved = (c: Charges) =>
  and(eq(c.kind, 'reserved'), gte(c.generation, P('measured')), lt(c.generation, P('before')))

const bytesWhere = (c: Charges, condition: SQL | undefined) =>
  sql<number>`COALESCE(SUM(CASE WHEN ${condition} THEN ${c.bytes} ELSE 0 END), 0)`.mapWith(Number)

function credits(db: StoreDrizzle, c: Charges, shape: Shape) {
  return db
    .select({
      accepted: bytesWhere(c, isReserved(c)).as('accepted'),
      measured: bytesWhere(c, isMeasured(c)).as('measured'),
    })
    .from(c)
    .where(and(eq(c.workspaceId, P('workspace')), target(db, c, shape)))
    .prepare()
}
const keyCredits = preparedGlobal((db, t) => credits(db, t.workspaceUploadCharges, 'keys'))
const prefixCredits = preparedGlobal((db, t) => credits(db, t.workspaceUploadCharges, 'prefix'))

const reserveCharge = preparedGlobal((db, t) => {
  const c = t.workspaceUploadCharges
  return db
    .insert(c)
    .values({
      workspaceId: P('workspace'),
      storageKey: P('key'),
      kind: 'reserved',
      generation: P('generation'),
      bytes: P('bytes'),
    })
    .onConflictDoUpdate({
      target: [c.workspaceId, c.storageKey, c.kind, c.generation],
      set: { bytes: sql`${c.bytes} + excluded.bytes` },
    })
    .prepare()
})

function drop(db: StoreDrizzle, c: Charges, shape: Shape) {
  return db
    .delete(c)
    .where(
      and(
        eq(c.workspaceId, P('workspace')),
        target(db, c, shape),
        or(eq(c.kind, 'measured'), lt(c.generation, P('before'))),
      ),
    )
    .prepare()
}
const dropKeyCharges = preparedGlobal((db, t) => drop(db, t.workspaceUploadCharges, 'keys'))
const dropPrefixCharges = preparedGlobal((db, t) => drop(db, t.workspaceUploadCharges, 'prefix'))

/** The keys one listed page answers for: after its cursor, up to its last key. */
const inPage = (c: Charges) =>
  and(
    eq(c.workspaceId, P('workspace')),
    gt(c.storageKey, P('after')),
    lte(c.storageKey, P('through')),
  )

/** The keys of the page charged again after its listing began: the listing says nothing of them. */
const chargedSince = preparedGlobal((db, t) => {
  const c = t.workspaceUploadCharges
  return db
    .select({ key: c.storageKey })
    .from(c)
    .where(and(inPage(c), eq(c.kind, 'reserved'), gte(c.generation, P('before'))))
    .prepare()
})

/** The bound page (`listed`) as rows `entries(k, b)`. */
function listedRows(db: StoreDrizzle) {
  const pg = dialectOf(db) === 'pg'
  return {
    from: pg
      ? sql`json_to_recordset(CAST(${P('listed')} AS json)) AS entries(k text, b bigint)`
      : sql`json_each(${P('listed')}) AS entries`,
    key: pg ? sql`entries.k COLLATE "C"` : sql`json_extract(entries.value, '$.k')`,
    bytes: pg ? sql`entries.b` : sql`json_extract(entries.value, '$.b')`,
  }
}

function notSkipped(db: StoreDrizzle, c: Charges): SQL {
  return dialectOf(db) === 'pg'
    ? sql`${c.storageKey} NOT IN (SELECT json_array_elements_text(CAST(${P('skipped')} AS json)) COLLATE "C")`
    : sql`${c.storageKey} NOT IN (SELECT value FROM json_each(${P('skipped')}))`
}

const pageCharges = preparedGlobal((db, t) => {
  const c = t.workspaceUploadCharges
  return db
    .select({
      accepted: bytesWhere(c, isReserved(c)).as('accepted'),
      measured: bytesWhere(c, isMeasured(c)).as('measured'),
    })
    .from(c)
    .where(and(inPage(c), notSkipped(db, c)))
    .prepare()
})

/** The page's reservations end here; so does the measured charge of an object no longer listed. */
const settlePage = preparedGlobal((db, t) => {
  const c = t.workspaceUploadCharges
  const listed = listedRows(db)
  return db
    .delete(c)
    .where(
      and(
        inPage(c),
        notSkipped(db, c),
        or(
          isReserved(c),
          and(
            isMeasured(c),
            sql`${c.storageKey} NOT IN (SELECT ${listed.key} FROM ${listed.from})`,
          ),
        ),
      ),
    )
    .prepare()
})

/** Write the listed objects whose measured charge is missing or differs; the rest stay untouched. */
const chargePage = preparedGlobal((db, t) => {
  const c = t.workspaceUploadCharges
  const listed = listedRows(db)
  // Filtered before the upsert: on Postgres an ON CONFLICT row that changes nothing is still
  // locked, which writes to the row and to the write-ahead log.
  // The key range keeps every plan of it, a hash join included, on the page's own rows.
  const same = db
    .select({ one: sql`1` })
    .from(c)
    .where(
      and(
        inPage(c),
        sql`${c.storageKey} = ${listed.key}`,
        isMeasured(c),
        sql`${c.bytes} = ${listed.bytes}`,
      ),
    )
  const changed = db
    .select({
      workspaceId: sql`${P('workspace')}`.as('workspace_id'),
      storageKey: sql`${listed.key}`.as('storage_key'),
      kind: sql`'measured'`.as('kind'),
      generation: sql`CAST(${P('measured')} AS bigint)`.as('generation'),
      bytes: sql`${listed.bytes}`.as('bytes'),
    })
    .from(listed.from)
    .where(notExists(same))
  return db
    .insert(c)
    .select(changed as never)
    .onConflictDoUpdate({
      target: [c.workspaceId, c.storageKey, c.kind, c.generation],
      set: { bytes: sql`excluded.bytes` },
    })
    .prepare()
})

/** Both sums over every charge of the workspace: once per pass, never on a request. */
const allCharges = preparedGlobal((db, t) => {
  const c = t.workspaceUploadCharges
  return db
    .select({
      accepted: bytesWhere(c, isReserved(c)).as('accepted'),
      measured: bytesWhere(c, isMeasured(c)).as('measured'),
    })
    .from(c)
    .where(eq(c.workspaceId, P('workspace')))
    .prepare()
})

type PruneKind = 'reserved' | 'old-measured' | 'abandoned-measured' | 'all'
function prune(db: StoreDrizzle, c: Charges, kind: PruneKind) {
  // Physical row identities live only inside this statement. Fetching the
  // selected rows directly avoids a semi-join over the rest of the table.
  const pg = dialectOf(db) === 'pg'
  const row = pg ? sql<string>`ctid` : sql<string>`rowid`
  const batch = db
    .select({ row })
    .from(c)
    .where(
      and(
        eq(c.workspaceId, P('workspace')),
        kind === 'all' ? undefined : eq(c.kind, kind === 'reserved' ? 'reserved' : 'measured'),
        kind === 'abandoned-measured'
          ? and(gte(c.generation, P('afterMeasured')), lt(c.generation, P('active')))
          : kind === 'all'
            ? undefined
            : lt(c.generation, P('measured')),
      ),
    )
    .orderBy(asc(c.kind), asc(c.generation), asc(c.storageKey))
  // The builder types LIMIT as a bound value only. Keep the purge's literal
  // cap in the SQL so the generic Postgres plan can see its fixed page size.
  const page = sql`${batch.getSQL()} LIMIT ${kind === 'all' ? sql.raw('5000') : P('limit')}`
  return db
    .delete(c)
    .where(
      and(
        // SQLite otherwise prefers its workspace index and filters every row
        // against the batch. The rowids already come from this workspace.
        pg ? eq(c.workspaceId, P('workspace')) : undefined,
        pg ? sql`${row} = ANY(ARRAY(${page}))` : sql`${row} IN (${page})`,
      ),
    )
    .returning({ key: c.storageKey })
    .prepare()
}
const pruneReservedCharges = preparedGlobal((db, t) =>
  prune(db, t.workspaceUploadCharges, 'reserved'),
)
const pruneMeasuredCharges = preparedGlobal((db, t) =>
  prune(db, t.workspaceUploadCharges, 'old-measured'),
)
const pruneAbandonedCharges = preparedGlobal((db, t) =>
  prune(db, t.workspaceUploadCharges, 'abandoned-measured'),
)
const purgeCharges = preparedGlobal((db, t) => prune(db, t.workspaceUploadCharges, 'all'))

function parameters(workspace: WorkspaceId, targets: BlobDeletionTargets) {
  if ('prefix' in targets) {
    const lower = `${targets.prefix}/`
    return { workspace, lower, upper: prefixUpperBound(lower) }
  }
  return { workspace, keys: JSON.stringify(targets) }
}

/** A generation above every stored one: every reservation counts. */
const EVERY_GENERATION = Number.MAX_SAFE_INTEGER
/** Above every blob key: their alphabet is ASCII and ends at `~`. */
const AFTER_EVERY_KEY = '\u007f'

export interface Charged {
  readonly accepted: number
  readonly measured: number
}
const NONE: Charged = { accepted: 0, measured: 0 }

/** One listed page: every object with a key after `after`, up to and including `through`. */
export interface ListedPage {
  /** Undefined for the first page. */
  readonly after: BlobKey | undefined
  /** Undefined for the last page: it answers for every key to the end. */
  readonly through: BlobKey | undefined
  /** The generation begun before the listing: later reservations are not its business. */
  readonly before: number
  readonly entries: readonly { readonly key: BlobKey; readonly size: number }[]
}

/** All mutations run under the usage row lock. */
export class UploadChargeStatements {
  constructor(private readonly db: StoreDb) {}

  async reserve(
    workspace: WorkspaceId,
    key: BlobKey,
    generation: number,
    bytes: number,
  ): Promise<void> {
    await reserveCharge(this.db).run({ workspace, key, generation, bytes })
  }

  /**
   * What `targets` are charged. A reservation from generation `before` on is left out: it is of
   * an object written after the caller looked.
   */
  async credits(
    workspace: WorkspaceId,
    measured: number,
    targets: BlobDeletionTargets,
    before = EVERY_GENERATION,
  ): Promise<Charged> {
    const query = 'prefix' in targets ? prefixCredits(this.db) : keyCredits(this.db)
    return (await query.get({ ...parameters(workspace, targets), measured, before })) ?? NONE
  }

  /** Remove the charges {@link credits} counts. */
  async drop(
    workspace: WorkspaceId,
    targets: BlobDeletionTargets,
    before = EVERY_GENERATION,
  ): Promise<void> {
    const query = 'prefix' in targets ? dropPrefixCharges(this.db) : dropKeyCharges(this.db)
    await query.run({ ...parameters(workspace, targets), before })
  }

  /**
   * Make the charges of one page's key range what its listing saw, writing only the rows that
   * differ, and return how far the workspace's two sums move. A key reserved since the listing
   * began keeps its charge as it is. Four statements, whatever the page holds.
   */
  async reconcile(workspace: WorkspaceId, measured: number, page: ListedPage): Promise<Charged> {
    const range = {
      workspace,
      after: page.after ?? '',
      through: page.through ?? AFTER_EVERY_KEY,
      before: page.before,
    }
    const newer = new Set<string>((await chargedSince(this.db).all(range)).map((row) => row.key))
    const entries = page.entries.filter((entry) => !newer.has(entry.key))
    const skipped = JSON.stringify([...newer])
    const listed = JSON.stringify(entries.map(({ key, size }) => ({ k: key, b: size })))
    const charged = (await pageCharges(this.db).get({ ...range, measured, skipped })) ?? NONE
    await settlePage(this.db).run({ ...range, measured, skipped, listed })
    await chargePage(this.db).run({ ...range, measured, listed })
    return {
      accepted: 0 - charged.accepted,
      measured: entries.reduce((sum, entry) => sum + entry.size, 0) - charged.measured,
    }
  }

  /** The sums of every counted charge. */
  async totals(workspace: WorkspaceId, measured: number): Promise<Charged> {
    return (
      (await allCharges(this.db).get({ workspace, measured, before: EVERY_GENERATION })) ?? NONE
    )
  }

  /** Rows of generations no reading counts, at most `limit`: the previous build's snapshots. */
  async prune(
    workspace: WorkspaceId,
    measured: number,
    active: number,
    limit: number,
  ): Promise<number> {
    // Three indexed ranges, at most `limit` rows total. An abandoned pass can be
    // reclaimed before another measurement finishes; the live baseline is kept.
    let removed = (await pruneReservedCharges(this.db).all({ workspace, measured, limit })).length
    if (removed < limit)
      removed += (
        await pruneMeasuredCharges(this.db).all({ workspace, measured, limit: limit - removed })
      ).length
    if (removed < limit)
      removed += (
        await pruneAbandonedCharges(this.db).all({
          workspace,
          afterMeasured: measured + 1,
          active,
          limit: limit - removed,
        })
      ).length
    return removed
  }

  async purge(workspace: WorkspaceId): Promise<number> {
    return (await purgeCharges(this.db).all({ workspace })).length
  }
}
