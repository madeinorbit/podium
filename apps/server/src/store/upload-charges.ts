// workspace-scoped (POD-6959)
/** Durable ownership of quota charges; no file I/O and no process-local inventory. */
import type { BlobKey } from '@podium/blob-store'
import type { WorkspaceId } from '@podium/model'
import { and, asc, eq, gte, inArray, lt, type SQL, sql } from 'drizzle-orm'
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

const ownedBytes = (c: Charges, kind: 'reserved' | 'measured') =>
  sql<number>`COALESCE(SUM(CASE WHEN ${and(
    eq(c.kind, kind),
    kind === 'reserved' ? gte(c.generation, P('measured')) : eq(c.generation, P('measured')),
  )} THEN ${c.bytes} ELSE 0 END), 0)`

function credits(db: StoreDrizzle, c: Charges, shape: Shape) {
  return db
    .select({
      accepted: ownedBytes(c, 'reserved').mapWith(Number).as('accepted'),
      measured: ownedBytes(c, 'measured').mapWith(Number).as('measured'),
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

const observeCharges = preparedGlobal((db, t) => {
  const c = t.workspaceUploadCharges
  const pg = dialectOf(db) === 'pg'
  const rows = pg
    ? sql`json_to_recordset(CAST(${P('rows')} AS json)) AS entries(k text, b bigint)`
    : sql`json_each(${P('rows')}) AS entries`
  const field = (name: string) =>
    pg ? sql`entries.${sql.identifier(name)}` : sql`json_extract(entries.value, ${`$.${name}`})`
  const selected = db
    .select({
      workspaceId: sql`${P('workspace')}`.as('workspace_id'),
      storageKey: field('k').as('storage_key'),
      kind: sql`'measured'`.as('kind'),
      generation: sql`${P('generation')}`.as('generation'),
      bytes: field('b').as('bytes'),
    })
    .from(rows)
    .where(sql`true`)
  return db
    .insert(c)
    .select(selected as never)
    .onConflictDoUpdate({
      target: [c.workspaceId, c.storageKey, c.kind, c.generation],
      set: { bytes: sql`excluded.bytes` },
    })
    .prepare()
})

function drop(db: StoreDrizzle, c: Charges, shape: Shape) {
  return db
    .delete(c)
    .where(and(eq(c.workspaceId, P('workspace')), target(db, c, shape)))
    .prepare()
}
const dropKeyCharges = preparedGlobal((db, t) => drop(db, t.workspaceUploadCharges, 'keys'))
const dropPrefixCharges = preparedGlobal((db, t) => drop(db, t.workspaceUploadCharges, 'prefix'))

function move(db: StoreDrizzle, c: Charges, shape: Shape) {
  // Two scalar aggregates keep every read on the source key range, without a
  // generation-ordered walk or a grouping sort. The caller invalidates the
  // current measurement, so its replacement consumes all transferred receipts.
  const arm = (kind: 'reserved' | 'measured') => {
    const bytes = ownedBytes(c, kind)
    return db
      .select({
        workspaceId: sql`${P('workspace')}`.as('workspace_id'),
        storageKey: sql`${P('destination')}`.as('storage_key'),
        kind: sql`${kind}`.as('kind'),
        generation: sql`CAST(${P(kind === 'reserved' ? 'generation' : 'measured')} AS bigint)`.as(
          'generation',
        ),
        bytes: bytes.as('bytes'),
      })
      .from(c)
      .where(and(eq(c.workspaceId, P('workspace')), target(db, c, shape)))
      .having(sql`${bytes} > 0`)
  }
  const selected = arm('reserved').unionAll(arm('measured'))
  return db
    .insert(c)
    .select(selected as never)
    .onConflictDoUpdate({
      target: [c.workspaceId, c.storageKey, c.kind, c.generation],
      set: { bytes: sql`${c.bytes} + excluded.bytes` },
    })
    .prepare()
}
const moveKeyCharges = preparedGlobal((db, t) => move(db, t.workspaceUploadCharges, 'keys'))
const movePrefixCharges = preparedGlobal((db, t) => move(db, t.workspaceUploadCharges, 'prefix'))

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

/** All mutations run with the usage row lock or the measurement job's guarded commit. */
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

  async observe(
    workspace: WorkspaceId,
    generation: number,
    entries: readonly { key: BlobKey; size: number }[],
  ): Promise<void> {
    if (!entries.length) return
    await observeCharges(this.db).run({
      workspace,
      generation,
      rows: JSON.stringify(entries.map(({ key, size }) => ({ k: key, b: size }))),
    })
  }

  async credits(
    workspace: WorkspaceId,
    measured: number,
    targets: BlobDeletionTargets,
  ): Promise<{ accepted: number; measured: number }> {
    const query = 'prefix' in targets ? prefixCredits(this.db) : keyCredits(this.db)
    return (
      (await query.get({ ...parameters(workspace, targets), measured })) ?? {
        accepted: 0,
        measured: 0,
      }
    )
  }

  async drop(workspace: WorkspaceId, targets: BlobDeletionTargets): Promise<void> {
    const query = 'prefix' in targets ? dropPrefixCharges(this.db) : dropKeyCharges(this.db)
    await query.run(parameters(workspace, targets))
  }

  async move(
    workspace: WorkspaceId,
    measured: number,
    generation: number,
    targets: BlobDeletionTargets,
    destination: BlobKey,
  ): Promise<void> {
    const query = 'prefix' in targets ? movePrefixCharges(this.db) : moveKeyCharges(this.db)
    await query.run({ ...parameters(workspace, targets), measured, generation, destination })
    await this.drop(workspace, targets)
  }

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
