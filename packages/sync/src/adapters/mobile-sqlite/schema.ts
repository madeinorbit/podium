/**
 * THE PHYSICAL LAYOUT of the mobile replica store (ADR 6 D5.1 — mobile SQLite, and
 * explicitly NOT drizzle-managed).
 *
 * ADR 6's normative platform note asks for "explicit object stores (or equivalent)
 * for at least: entities (by kind or unified), meta/cursor, outbox, overlay", and
 * D5.1 adds for mobile: "integer (or ordered) `schema_version` inside the SQLite DB;
 * forward-only migrations owned by the mobile adapter module … prefer few tables
 * keyed by entity kind over mirroring the full server relational schema."
 *
 * This is that shape:
 *
 *   `entities`        PK (principal, entity, entity_id)   one row per cached entity
 *   `meta`            PK (principal, key)                 cursor, markers, policy, load state
 *   `outbox`          PK (principal, mutation_id)         the user's unsent writes
 *   `schema_version`  singleton row                       D5.1's adapter-local version
 *   `disk_index`      PK (principal, key)                 the disk index (version 3, POD-7159)
 *   `reading_cache`   PK (principal, entity, entity_id, topic)  cached saved readings (version 4, POD-8047)
 *
 * FOUR TABLES IN ONE DATABASE FILE, which is the D4.1 requirement rather than a
 * preference: a SQLite transaction spans the tables of one connection, so entities +
 * cursor + outbox in three FILES could not commit together at all. The overlay has
 * no table because the kernel keeps it derived from the outbox
 * (`replica/overlay.ts`); when POD-372 gives it durable state it becomes a fifth
 * table in this same file and inherits the same transaction.
 *
 * PRINCIPAL IS PART OF EVERY PRIMARY KEY, not a filter applied after reading. ADR 6
 * D4.1 and Amendment 1 D15.3 support two principal-bound views over one physical
 * store, and a shared keyspace would make "the other principal's rows" reachable by
 * any query that forgot a `WHERE`. A compound key makes each view's range disjoint
 * by construction — and every statement in `store.ts` binds the principal.
 *
 * SCHEMA VERSION IS A ROW, NOT `PRAGMA user_version`, and that is a decision worth
 * stating. `user_version` is a 32-bit field in the file header that any tool can set
 * and that carries no room for the provenance a later migration will want; a table
 * is what D5.1 asks for ("integer (or ordered) `schema_version` INSIDE the SQLite
 * DB") and it participates in the same transaction as everything else. It is joined
 * to no drizzle journal: `apps/server` remains the sole drizzle-kit consumer (D5.3),
 * and `migration:check` does not see this file.
 *
 * VALUES ARE JSON TEXT. Anything that survives only by object identity fails here
 * the same way it would on device — the class of bug ADR 6 D4 exists to catch — and
 * the round trip is asserted rather than assumed (`store.test.ts`).
 */

import type { MutationId } from '@podium/model'
import type { SqlDatabaseLike } from './sql'

/** The database file name a mobile client opens. Composition chooses the directory. */
export const REPLICA_DB_NAME = 'podium-replica.db'

/** Bump this and add a forward migration when the physical layout changes (D5.1). */
export const REPLICA_SCHEMA_VERSION = 4

export const ENTITY_TABLE = 'entities'
export const META_TABLE = 'meta'
export const OUTBOX_TABLE = 'outbox'
export const SCHEMA_VERSION_TABLE = 'schema_version'
/** Version 3 (POD-7159): the disk index, one row per record and per instance. */
export const INDEX_TABLE = 'disk_index'
/** Version 4 (POD-8047): the cached saved readings, one row per record and topic. */
export const READING_TABLE = 'reading_cache'

/** Every table one transaction must be able to span. Order is irrelevant; completeness is not. */
export const ALL_TABLES: readonly string[] = [
  ENTITY_TABLE,
  META_TABLE,
  OUTBOX_TABLE,
  SCHEMA_VERSION_TABLE,
  INDEX_TABLE,
  READING_TABLE,
]

/**
 * Metadata keys are namespaced per principal by the compound key. The cursor,
 * the markers (one row per instance), the policy and the load state are
 * spelled once for every adapter in `replica/cache-state.ts`.
 */
export { CURSOR_META_KEY as CURSOR_KEY } from '../../replica/cache-state'

/** A cached entity row, as it is stored. */
export interface StoredEntity {
  readonly principal: string
  readonly entity: string
  readonly entityId: string
  readonly value: unknown
  readonly revision?: number
  readonly provenance?: unknown
  /** `'stub'` for an issue held at stub level only; absent for a whole record. */
  readonly part?: 'stub'
  /** The feed number the row is current as of; absent means its provenance seq. */
  readonly asOf?: number
}

/**
 * An outbox row.
 *
 * `ordinal` is the FIFO contract `OutboxStorePort.apply` states in prose — "a first
 * `put` appends, a replacing `put` keeps the record's existing position … an
 * autoincrement column, or IndexedDB key order". SQLite returns rows in whatever
 * order the query asks for and in PRIMARY KEY order when it asks for none, which
 * here is `mutation_id` order and NOT insertion order. So the position is carried
 * explicitly and every read sorts by it. Without this a re-opened store would hand
 * the Outbox its queue in id order, and ADR 3 D12's FIFO-within-a-partition would
 * hold in memory and break on every cold start — which on mobile is every time the
 * OS reclaims the process.
 */
export interface StoredOutboxRecord {
  readonly principal: string
  readonly mutationId: MutationId
  readonly ordinal: number
  readonly record: unknown
}

/**
 * Create every table this version needs, and stamp the version.
 *
 * `IF NOT EXISTS` throughout so a future version's migration arm can add a table
 * without re-creating the others. Called inside the open handshake's own
 * transaction, so a store that dies halfway through creation has no half-schema to
 * come back to.
 */
export function applySchema(db: SqlDatabaseLike): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${ENTITY_TABLE} (
      principal TEXT NOT NULL,
      entity TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      value TEXT NOT NULL,
      revision INTEGER,
      -- NOT NULL: EntityRecord.provenance is REQUIRED on the port and the upsert arm
      -- of CacheOperation cannot be built without it. A nullable column invites a
      -- hydrate that reads undefined back into a required field, which is the error
      -- the in-package typecheck caught here and which no test in this directory
      -- could see. revision stays nullable because it genuinely is optional.
      provenance TEXT NOT NULL,
      -- Version 2 (POD-7086): 'stub' for an issue held at stub level only, and
      -- the feed number the row is current as of (null: its provenance seq).
      part TEXT,
      as_of INTEGER,
      PRIMARY KEY (principal, entity, entity_id)
    );
    CREATE TABLE IF NOT EXISTS ${META_TABLE} (
      principal TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (principal, key)
    );
    CREATE TABLE IF NOT EXISTS ${OUTBOX_TABLE} (
      principal TEXT NOT NULL,
      mutation_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      record TEXT NOT NULL,
      PRIMARY KEY (principal, mutation_id)
    );
    CREATE TABLE IF NOT EXISTS ${SCHEMA_VERSION_TABLE} (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      version INTEGER NOT NULL
    );
  `)
  applyIndexTable(db)
  applyReadingTable(db)
  stampSchemaVersion(db)
}

/**
 * Version 4 (POD-8047): the cached saved readings. A value is the topic's payload
 * as JSON; `observed_at` is the server's observation time, `written_at` this
 * client's (both epoch ms). An upgrade starts it empty.
 */
function applyReadingTable(db: SqlDatabaseLike): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${READING_TABLE} (
      principal TEXT NOT NULL,
      entity TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      topic TEXT NOT NULL,
      value TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      written_at INTEGER NOT NULL,
      PRIMARY KEY (principal, entity, entity_id, topic)
    );
  `)
}

/**
 * Version 3 (POD-7159): the disk index table. Its rows are built from the
 * existing rows at the first open that finds no `disk-index` flag (see
 * `store.ts`), in one transaction, so a crash there repeats it and drops
 * nothing.
 */
function applyIndexTable(db: SqlDatabaseLike): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${INDEX_TABLE} (
      principal TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (principal, key)
    );
  `)
}

/** Bring an earlier layout forward inside the open handshake's write transaction. */
export function migrateSchema(db: SqlDatabaseLike, from: number): void {
  if (from < 2) {
    // Older builds could commit either column before stamping the version.
    const columns = new Set(
      (db.prepare(`PRAGMA table_info(${ENTITY_TABLE})`).all() as { name: string }[]).map(
        (column) => column.name,
      ),
    )
    if (!columns.has('part')) db.exec(`ALTER TABLE ${ENTITY_TABLE} ADD COLUMN part TEXT`)
    if (!columns.has('as_of')) db.exec(`ALTER TABLE ${ENTITY_TABLE} ADD COLUMN as_of INTEGER`)
  }
  if (from < 3) applyIndexTable(db)
  if (from < 4) applyReadingTable(db)
  stampSchemaVersion(db)
}

function stampSchemaVersion(db: SqlDatabaseLike): void {
  db.prepare(
    `INSERT INTO ${SCHEMA_VERSION_TABLE} (singleton, version) VALUES (1, ?)
     ON CONFLICT(singleton) DO UPDATE SET version = excluded.version`,
  ).run(REPLICA_SCHEMA_VERSION)
}

/**
 * The version stamped in the file, or `null` before the first stamp. SQLite
 * reports an invalid file through its own error code.
 */
export function readSchemaVersion(db: SqlDatabaseLike): number | null {
  const table = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(SCHEMA_VERSION_TABLE) as { name?: string } | undefined
  if (table?.name === undefined) return null
  const row = db.prepare(`SELECT version FROM ${SCHEMA_VERSION_TABLE} WHERE singleton = 1`).get() as
    | { version?: unknown }
    | undefined
  const version = row?.version
  return typeof version === 'number' ? version : null
}

/** Drop every table this adapter owns. The D4.5 / D6 clear, before a cold start. */
export function dropSchema(db: SqlDatabaseLike): void {
  for (const table of ALL_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`)
}
