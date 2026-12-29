// workspace-scoped (POD-6959)
/**
 * THE WORKSPACE PACKAGE'S STATEMENTS (POD-9039; docs/design/workspace-package.md).
 *
 * What the exporter reads and the importer writes, table by table, generated from each table's
 * Postgres twin (its columns and their types) so one statement shape serves every table:
 *
 *   - a KEYSET PAGE of a table's rows of the workspace, in primary-key order, at most
 *     {@link PACKAGE_PAGE} rows, each integer column read as its decimal text (a Postgres int8
 *     past 2^53 has no JavaScript number) and each identity timestamp as epoch milliseconds;
 *   - one INSERT of a batch of carried rows, the batch bound as ONE JSON array (SQLite binds no
 *     array) and taken apart by the engine (`json_each`, `json_array_elements`), the workspace id
 *     always the statement's own placeholder;
 *   - one UPDATE of a batch of self-references (`issues.parent_id`, …), set after the rows;
 *   - the import's progress row in `workspace_meta`;
 *   - the reservation of a block of auto-numbered ids (global: the engine's sequences).
 *
 * CHANGE CAPTURE. The inserts are plain writes, not capture forms: the workspace being imported
 * is suspended `importing`, its feed is new and its change log empty, so every client app loads
 * it from the start and no reader is left for a captured change. On SQLite the capture triggers
 * still fire; each part discards their rows before it commits ({@link discardCapture}).
 */

import * as pgIdentity from '@podium/identity/schema/pg'
import * as sqliteIdentity from '@podium/identity/schema/sqlite'
import type { WorkspaceId } from '@podium/model'
import * as pgSync from '@podium/sync/adapters/pg/schema'
import { eq, getTableName, is, type SQL, sql } from 'drizzle-orm'
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core'
import { getTableConfig as getSqliteTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core'
import * as pgSchema from '../migrations/pg/schema'
import * as sqliteSchema from '../migrations/schema'
import { dialectOf } from './executor/dialect-prepared'
import {
  executeRaw,
  inWorkspace,
  prepared,
  preparedFamily,
  preparedGlobal,
  type StoreDb,
  type StoreDrizzle,
  WORKSPACE,
  type WorkspaceDb,
} from './executor/sync-drizzle'
import { SELF_REFERENCES } from './workspace-purge'

/** Rows one page of a table reads. */
export const PACKAGE_PAGE = 500

/** How a column's value is carried in a package (docs/design/workspace-package.md). */
export type Carrier = 'int' | 'real' | 'bool' | 'text' | 'json' | 'time' | 'ms' | 'bytes'

export interface ColumnPlan {
  readonly name: string
  readonly carrier: Carrier
  /** The Postgres column type, for the cast of the Postgres insert. */
  readonly pgType: string
}

export interface TablePlan {
  readonly name: string
  /** Every column but `workspace_id` and the generated ones, in the Postgres twin's order. */
  readonly columns: readonly ColumnPlan[]
  /** The primary key's columns after `workspace_id`, in key order. */
  readonly key: readonly string[]
  /** Columns naming a row of the same table: written NULL, then set by a fix-up. */
  readonly selfReferences: readonly string[]
}

function carrierOf(pgType: string): Carrier {
  if (pgType.startsWith('text')) return 'text'
  if (pgType === 'bigint' || pgType === 'integer') return 'int'
  if (pgType === 'boolean') return 'bool'
  if (pgType === 'double precision' || pgType === 'real') return 'real'
  if (pgType === 'json' || pgType === 'jsonb') return 'json'
  if (pgType === 'bytea') return 'bytes'
  if (pgType.startsWith('timestamp') && pgType.includes('with time zone')) return 'time'
  if (pgType === 'timestamp') return 'ms'
  throw new Error(`workspace package: no carrier for the Postgres type ${pgType}`)
}

let pgTables: Map<string, PgTable> | undefined
/** The Postgres twin of a table: its columns, types and checks (also the test generator's source). */
export function pgTableNamed(name: string): PgTable {
  if (pgTables === undefined) {
    pgTables = new Map()
    for (const source of [pgSchema, pgSync, pgIdentity] as readonly object[]) {
      for (const value of Object.values(source)) {
        if (is(value, PgTable)) pgTables.set(getTableName(value), value)
      }
    }
  }
  const table = pgTables.get(name)
  if (table === undefined) throw new Error(`workspace package: no Postgres table ${name}`)
  return table
}

const plans = new Map<string, TablePlan>()

/** The column plan of `name`, a table the package carries. */
export function tablePlan(name: string): TablePlan {
  const known = plans.get(name)
  if (known !== undefined) return known
  const config = getTableConfig(pgTableNamed(name))
  const columns = config.columns
    .filter((column) => column.name !== 'workspace_id' && column.generated === undefined)
    .map((column) => ({
      name: column.name,
      carrier: carrierOf(column.getSQLType()),
      pgType: column.getSQLType(),
    }))
  const pk =
    config.primaryKeys[0]?.columns.map((column) => column.name) ??
    config.columns.filter((column) => column.primary).map((column) => column.name)
  // Empty for a table of one row a workspace (its key is the workspace id alone).
  const key = pk.filter((column) => column !== 'workspace_id')
  if (pk.length === 0) throw new Error(`workspace package: ${name} has no primary key`)
  for (const column of key) {
    if (columns.find((c) => c.name === column)?.carrier === 'ms') {
      throw new Error(`workspace package: ${name}'s key column ${column} is a timestamp`)
    }
  }
  const plan: TablePlan = {
    name,
    columns,
    key,
    selfReferences: SELF_REFERENCES.get(name) ?? [],
  }
  plans.set(name, plan)
  return plan
}

let sqliteTables: Map<string, SQLiteTable> | undefined
const sectionPlans = new Map<string, TablePlan>()

/** The carrier of a SQLite column: its stored value as it is, since a section goes to SQLite. */
function sqliteCarrierOf(sqlType: string): Carrier {
  if (sqlType === 'integer') return 'int'
  if (sqlType === 'real') return 'real'
  if (sqlType === 'blob') return 'bytes'
  if (sqlType === 'text') return 'text'
  throw new Error(`workspace package: no carrier for the SQLite type ${sqlType}`)
}

/**
 * The column plan of `name`, a table of the INSTALLATION SECTION. The section goes from a SQLite
 * server to a SQLite server only, and its identity tables have no Postgres twin of the same name
 * and columns, so its plan is the SQLite table's: every column, each carrying its stored value.
 */
export function sectionPlan(name: string): TablePlan {
  const known = sectionPlans.get(name)
  if (known !== undefined) return known
  if (sqliteTables === undefined) {
    sqliteTables = new Map()
    for (const source of [sqliteSchema, sqliteIdentity] as readonly object[]) {
      for (const value of Object.values(source)) {
        if (is(value, SQLiteTable)) sqliteTables.set(getTableName(value), value)
      }
    }
  }
  const table = sqliteTables.get(name)
  if (table === undefined) throw new Error(`workspace package: no SQLite table ${name}`)
  const config = getSqliteTableConfig(table)
  const columns = config.columns
    .filter((column) => column.generated === undefined)
    .map((column) => ({
      name: column.name,
      carrier: sqliteCarrierOf(column.getSQLType()),
      pgType: column.getSQLType(),
    }))
  const key =
    config.primaryKeys[0]?.columns.map((column) => column.name) ??
    config.columns.filter((column) => column.primary).map((column) => column.name)
  if (key.length !== 1) throw new Error(`workspace package: ${name} has no one-column key`)
  const plan: TablePlan = { name, columns, key, selfReferences: [] }
  sectionPlans.set(name, plan)
  return plan
}

/** A quoted identifier, as SQL (so it joins with other SQL). */
const ident = (name: string): SQL => sql`${sql.identifier(name)}`
const P = (name: string) => sql.placeholder(name)
const list = (parts: readonly SQL[]): SQL => sql.join([...parts], sql`, `)

/** A column as the page reads it: integers as decimal text, identity timestamps as epoch ms. */
function readField(db: StoreDrizzle, column: ColumnPlan): SQL {
  const name = ident(column.name)
  if (column.carrier === 'int') return sql`CAST(${name} AS TEXT)`
  if (column.carrier === 'ms') {
    return dialectOf(db) === 'pg'
      ? sql`CAST(CAST(ROUND(EXTRACT(EPOCH FROM ${name}) * 1000) AS BIGINT) AS TEXT)`
      : sql`CAST(${name} AS TEXT)`
  }
  return name
}

/** What the page families need of the engine's query builder (any table of the engine). */
interface SelectBuilder {
  select(fields: Record<string, SQL.Aliased>): {
    from(table: object): {
      where(condition: SQL): {
        orderBy(...order: SQL[]): {
          limit(n: number): { prepare(): PreparedPage }
        }
      }
    }
  }
}
interface PreparedPage {
  execute(values?: Record<string, unknown>): Promise<unknown>
  all(values?: Record<string, unknown>): Promise<Record<string, unknown>[]>
}

/** The engine's table object named `name`, among the family's tables. */
function engineTable(tables: object, name: string): object {
  for (const value of Object.values(tables)) {
    if (value !== null && typeof value === 'object' && getTableName(value as never) === name) {
      return value as object
    }
  }
  throw new Error(`workspace package: the store has no table ${name}`)
}

/**
 * ONE KEYSET PAGE of a table's rows of the workspace. The shape is `<table>` for the first page
 * and `<table>|after` for a page after the key `k0`, `k1`, … (the last row's key, as read).
 * A seek on the primary key (or, for an auto-numbered table, the unique (workspace_id, id)
 * index) from the workspace's first row; never a scan of other workspaces' rows. Built with the
 * query builder so the engine knows it reads: it runs in a read lease (the exporter's one
 * consistent read).
 */
const pageRows = preparedFamily((db, t, shape: string) => {
  const [table = '', after] = shape.split('|')
  const plan = tablePlan(table)
  // The table's own columns, named with the table: a bare name in ORDER BY is the selected field
  // of that name, and an int key is selected as text (1, 10, 100, 2, …), while the seek compares
  // numbers: pages would repeat rows and skip others.
  const keyColumns = (plan.key.length === 0 ? ['workspace_id'] : plan.key).map(
    (column) => sql`${ident(table)}.${ident(column)}`,
  )
  const keys = list(keyColumns)
  const from =
    after === 'after'
      ? sql` AND (${keys}) > (${list(plan.key.map((_, i) => sql`${P(`k${i}`)}`))})`
      : sql``
  // Each field named: an unnamed expression comes back under its type's name, and two of the
  // same name would collapse in the driver's row.
  const fields = Object.fromEntries(
    plan.columns.map((column) => [column.name, readField(db, column).as(column.name)]),
  )
  return (db as unknown as SelectBuilder)
    .select(fields)
    .from(engineTable(t, table))
    .where(sql`workspace_id = ${WORKSPACE}${from}`)
    .orderBy(...keyColumns)
    .limit(PACKAGE_PAGE)
    .prepare()
})

/**
 * The self-references of a table after a key, as the fix-up pass reads them: shape
 * `<table>.<column>` and `<table>.<column>|after`; the key and the column, only rows whose
 * column is set.
 */
const pageSelfReferences = preparedFamily((db, t, shape: string) => {
  const [reference = '', after] = shape.split('|')
  const [table = '', column = ''] = reference.split('.')
  const plan = tablePlan(table)
  const [key] = plan.key
  if (plan.key.length !== 1 || key === undefined || !plan.selfReferences.includes(column)) {
    throw new Error(`workspace package: ${reference} is no self-reference of a one-column key`)
  }
  const from = after === 'after' ? sql` AND ${ident(key)} > ${P('k0')}` : sql``
  return (db as unknown as SelectBuilder)
    .select({ k: ident(key).as('k'), v: ident(column).as('v') })
    .from(engineTable(t, table))
    .where(sql`workspace_id = ${WORKSPACE} AND ${ident(column)} IS NOT NULL${from}`)
    .orderBy(ident(key))
    .limit(PACKAGE_PAGE)
    .prepare()
})

/** Element `i` of a carried row, as the engine's JSON reads it, cast to the column's type. */
function writeExpression(db: StoreDrizzle, column: ColumnPlan, i: number): SQL {
  const index = sql.raw(String(i))
  if (dialectOf(db) !== 'pg') {
    const value = sql`json_extract(j.value, ${sql.raw(`'$[${i}]'`)})`
    return column.carrier === 'bytes' ? sql`unhex(${value})` : value
  }
  const value = sql`(j.v ->> ${index})`
  switch (column.carrier) {
    case 'int':
    case 'real':
    case 'bool':
    case 'json':
      return sql`CAST(${value} AS ${sql.raw(column.pgType)})`
    case 'time':
      return sql`CAST(CASE ${value} WHEN '' THEN '-infinity' WHEN chr(65535) THEN 'infinity' ELSE ${value} END AS timestamptz)`
    case 'ms':
      return sql`(TIMESTAMP 'epoch' + CAST(${value} AS BIGINT) * INTERVAL '1 millisecond')`
    case 'bytes':
      return sql`decode(${value}, 'hex')`
    default:
      return value
  }
}

/**
 * ONE BATCH OF A TABLE'S ROWS, written: `rows` is a JSON array of carried rows in the table's
 * column order. A self-reference column is written NULL here and set by {@link setSelfReferences}
 * once every row of the table is in. The workspace id is the statement's own.
 */
const insertRows = preparedFamily((db, _t, table: string) => {
  const plan = tablePlan(table)
  const names = list([ident('workspace_id'), ...plan.columns.map((column) => ident(column.name))])
  const values = list([
    sql`${WORKSPACE}`,
    ...plan.columns.map((column, i) =>
      plan.selfReferences.includes(column.name) ? sql`NULL` : writeExpression(db, column, i),
    ),
  ])
  const source =
    dialectOf(db) === 'pg'
      ? sql`json_array_elements(CAST(${P('rows')} AS json)) AS j(v)`
      : sql`json_each(${P('rows')}) AS j`
  return db.all<{ one: number }>(
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    sql`INSERT INTO ${ident(table)} (${names}) SELECT ${values} FROM ${source} RETURNING 1 AS one`,
  )
})

/**
 * ONE BATCH OF SELF-REFERENCES, set: shape `<table>.<column>`, `refs` a JSON array of
 * `[key, value]`. Each row is found by its primary key in the workspace.
 */
const setSelfReferences = preparedFamily((db, _t, reference: string) => {
  const [table = '', column = ''] = reference.split('.')
  const plan = tablePlan(table)
  const [key] = plan.key
  if (plan.key.length !== 1 || key === undefined || !plan.selfReferences.includes(column)) {
    throw new Error(`workspace package: ${reference} is no self-reference of a one-column key`)
  }
  if (dialectOf(db) === 'pg') {
    // A column's type may carry its collation (`text COLLATE "C"`), which follows the cast.
    const [type = 'text', collation] = (
      plan.columns.find((c) => c.name === column)?.pgType ?? 'text'
    ).split(' COLLATE ')
    const collate = collation === undefined ? sql`` : sql` COLLATE ${sql.raw(collation)}`
    return db.all<{ one: number }>(
      // CONSTANT-IDENTIFIER STATEMENT POD-9039
      sql`UPDATE ${ident(table)} AS target SET ${ident(column)} = CAST(f.v AS ${sql.raw(type)})${collate}
      FROM (SELECT j.v ->> 0 AS k, j.v ->> 1 AS v
        FROM json_array_elements(CAST(${P('refs')} AS json)) AS j(v)) AS f
      WHERE target.workspace_id = ${WORKSPACE} AND target.${ident(key)} = f.k
      RETURNING 1 AS one`,
    )
  }
  return db.all<{ one: number }>(
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    sql`UPDATE ${ident(table)} SET ${ident(column)} = (
        SELECT json_extract(f.value, '$[1]') FROM json_each(${P('refs')}) AS f
        WHERE json_extract(f.value, '$[0]') = ${ident(table)}.${ident(key)})
      WHERE workspace_id = ${WORKSPACE} AND ${ident(key)} IN (
        SELECT json_extract(value, '$[0]') FROM json_each(${P('refs')}))
      RETURNING 1 AS one`,
  )
})

/** The import's progress row (`workspace_meta`, key {@link IMPORT_STATE_KEY}). */
export const IMPORT_STATE_KEY = 'workspace_import.v1'

const readImportState = prepared((db, t) =>
  db
    .select({ value: t.workspaceMeta.value })
    .from(t.workspaceMeta)
    .where(inWorkspace(t.workspaceMeta, eq(t.workspaceMeta.key, IMPORT_STATE_KEY)))
    .prepare(),
)

const writeImportState = prepared((db, t) =>
  db
    .insert(t.workspaceMeta)
    .values({ workspaceId: WORKSPACE, key: IMPORT_STATE_KEY, value: P('value') })
    .onConflictDoUpdate({
      target: [t.workspaceMeta.workspaceId, t.workspaceMeta.key],
      set: { value: sql`excluded.value` },
    })
    .prepare(),
)

/**
 * The rotation a moved-in workspace's source signed from its update key to this server's
 * (POD-9045, `workspace_meta`): the hello serves it to the workspace's machines, which still pin
 * the source's key. Written once, by the import that opens the workspace; never exported.
 */
export const MOVE_ROTATION_KEY = 'server_move.update_key_rotation.v1'

const writeMoveRotation = prepared((db, t) =>
  db
    .insert(t.workspaceMeta)
    .values({ workspaceId: WORKSPACE, key: MOVE_ROTATION_KEY, value: P('value') })
    .onConflictDoUpdate({
      target: [t.workspaceMeta.workspaceId, t.workspaceMeta.key],
      set: { value: sql`excluded.value` },
    })
    .prepare(),
)

const deleteImportState = prepared((db, t) =>
  db
    .delete(t.workspaceMeta)
    .where(inWorkspace(t.workspaceMeta, eq(t.workspaceMeta.key, IMPORT_STATE_KEY)))
    .prepare(),
)

/** Whether the workspace has a vault data key row. */
const vaultKeyRow = prepared((db, t) =>
  db
    .select({ keyId: t.vaultKey.keyId })
    .from(t.vaultKey)
    .where(inWorkspace(t.vaultKey))
    .limit(1)
    .prepare(),
)

/** The capture rows this transaction's inserts made on SQLite (see the module comment). */
const discardCaptureRows = prepared((db, t) => db.delete(t.syncCapture).prepare())

/**
 * SQLite's last auto-numbered id of a table (`sqlite_sequence`, the engine's own table): an
 * AUTOINCREMENT table never hands out an id at or below it.
 */
const sqliteSequence = preparedGlobal((db) =>
  db.all<{ seq: number | string }>(
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    sql`SELECT CAST(seq AS TEXT) AS seq FROM sqlite_sequence WHERE name = ${P('name')}`,
  ),
)
const raiseSqliteSequence = preparedGlobal((db) =>
  db.all<{ one: number }>(
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    sql`UPDATE sqlite_sequence SET seq = CAST(${P('seq')} AS INTEGER) WHERE name = ${P('name')}
    RETURNING 1 AS one`,
  ),
)
const startSqliteSequence = preparedGlobal((db) =>
  db.all<{ one: number }>(
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    sql`INSERT INTO sqlite_sequence (name, seq) VALUES (${P('name')}, CAST(${P('seq')} AS INTEGER))
    RETURNING 1 AS one`,
  ),
)

/**
 * THE INSTALLATION SECTION'S PAGES (POD-9043): a keyset page of a table the section carries
 * (people, their logins and sign-ins, the installation's keys), read whole: these tables have no
 * workspace column. `key`/`id` is the primary key; `keys`, a JSON array, limits a key/value table
 * to the keys the section owns. Only a SQLite source writes a section (the server move to a
 * machine moves a SQLite server); each table is its own pair of definitions.
 */
/**
 * One keyset page of a section table, BUILT WITH THE QUERY BUILDER so the engine knows it reads
 * (as {@link pageRows} is): a raw statement counts as a write, and on a second writer of the file
 * (a self-hosted machine child, POD-8168) a write outside a transaction takes the write lock,
 * which the move's fence refuses (`PRAGMA query_only`).
 */
function installationPage(db: StoreDrizzle, table: string, after: boolean): PreparedPage {
  const plan = sectionPlan(table)
  const [key] = plan.key
  if (plan.key.length !== 1 || key === undefined) {
    throw new Error(`workspace package: ${table} is no table of a one-column key`)
  }
  const source = sqliteTables?.get(table)
  if (source === undefined) throw new Error(`workspace package: no SQLite table ${table}`)
  const fields = Object.fromEntries(
    plan.columns.map((column) => [column.name, readField(db, column).as(column.name)]),
  )
  const keyed = key === 'key'
  const conditions = [
    ...(keyed ? [sql`${ident('key')} IN (SELECT value FROM json_each(${P('keys')}))`] : []),
    ...(after ? [sql`${ident(key)} > ${P('k0')}`] : []),
  ]
  return (db as unknown as SelectBuilder)
    .select(fields)
    .from(source)
    .where(conditions.length === 0 ? sql`1 = 1` : sql.join(conditions, sql` AND `))
    .orderBy(ident(key))
    .limit(PACKAGE_PAGE)
    .prepare()
}
type InstallationPage = (db: StoreDb) => PreparedPage
const installationPages: Readonly<Record<string, readonly [InstallationPage, InstallationPage]>> = {
  identity_user: [
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    preparedGlobal((db) => installationPage(db, 'identity_user', false)),
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    preparedGlobal((db) => installationPage(db, 'identity_user', true)),
  ],
  identity_account: [
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    preparedGlobal((db) => installationPage(db, 'identity_account', false)),
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    preparedGlobal((db) => installationPage(db, 'identity_account', true)),
  ],
  identity_session: [
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    preparedGlobal((db) => installationPage(db, 'identity_session', false)),
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    preparedGlobal((db) => installationPage(db, 'identity_session', true)),
  ],
  identity_one_time_code: [
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    preparedGlobal((db) => installationPage(db, 'identity_one_time_code', false)),
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    preparedGlobal((db) => installationPage(db, 'identity_one_time_code', true)),
  ],
  meta: [
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    preparedGlobal((db) => installationPage(db, 'meta', false)),
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    preparedGlobal((db) => installationPage(db, 'meta', true)),
  ],
  server_secrets: [
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    preparedGlobal((db) => installationPage(db, 'server_secrets', false)),
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    preparedGlobal((db) => installationPage(db, 'server_secrets', true)),
  ],
}

/**
 * One page of a table of the installation section after the key `after`; `keys` limits a
 * key/value table to the section's keys. Refused on Postgres: a section is a SQLite server's.
 */
export async function installationSectionPage(
  db: StoreDb,
  table: string,
  after: unknown | undefined,
  keys?: readonly string[],
): Promise<Record<string, unknown>[]> {
  if (dialectOf(db.drizzle) === 'pg') {
    throw new Error('workspace package: only a SQLite server writes an installation section')
  }
  const pages = installationPages[table]
  if (pages === undefined) throw new Error(`workspace package: ${table} is not in the section`)
  const values: Record<string, unknown> = {}
  if (keys !== undefined) values.keys = JSON.stringify(keys)
  if (after !== undefined) values.k0 = after
  const page = pages[after === undefined ? 0 : 1](db)
  return (await page.execute(values)) as Record<string, unknown>[]
}

/** Ids one reservation skips past what the sequence gave, on Postgres (see {@link reserveIds}). */
export const PG_RESERVATION_MARGIN = 1_000_000n

/**
 * A BLOCK OF IDS FROM A POSTGRES IDENTITY SEQUENCE, in one statement: the next value `n`, and the
 * sequence set to `n + margin + span`. The block is `[n + margin, n + margin + span)`. Another
 * session's `nextval` between the two calls of this one statement gets a value just above `n`,
 * far below the block; after it, a value above the block. So no id is handed out twice and no
 * table is locked.
 */
const reservePgIds = preparedGlobal((db) =>
  db.all<{ base: string }>(
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    sql`WITH next AS (SELECT nextval(pg_get_serial_sequence(${P('name')}, 'id')) AS n)
    SELECT CAST(n + CAST(${P('margin')} AS BIGINT) AS TEXT) AS base,
      setval(pg_get_serial_sequence(${P('name')}, 'id'),
        n + CAST(${P('margin')} AS BIGINT) + CAST(${P('span')} AS BIGINT)) AS raised
    FROM next`,
  ),
)

/**
 * A JOB THE IMPORTED ROWS IMPLY (docs/design/workspace-package.md, "Jobs"). The jobs table is
 * install-side state the package does not carry, and the rows were written without capture, so
 * no reaction saw them: each case is the job its rows owe, due now (the handler re-reads its rows
 * and re-arms its own deadline). The cases follow the migrations that first scheduled each kind
 * for rows already there (`housekeeping-jobs`, `recurring-timer-jobs`, `queued-input-retry-job`,
 * `message-delivery-job`, `quota-history-prune-job`).
 *
 * `key` is SQL over the row (`''` for one job of the workspace); `payload` a constant JSON text or
 * a JSON object of named columns. Rows are DISTINCT, so many matching rows make one job a key.
 */
interface ImpliedJobCase {
  readonly from: string
  readonly where: string
  readonly key: string
  /**
   * A constant, or a JSON object whose values are SQL expressions over the row (columns, literals).
   * `{C}` in any of the case's SQL is ` COLLATE "C"` on Postgres and nothing on SQLite: computed
   * text that is compared or made DISTINCT takes the column collation (the dialect census).
   */
  readonly payload?:
    | { readonly constant: string }
    | { readonly fields: Readonly<Record<string, string>> }
}

/** `part` escaped for a composite row id (`joinKeyParts`, `messageRecordRowId`): `\` and LF. */
const keyPart = (part: string) => `REPLACE(REPLACE(${part}, '\\', '\\\\'), '\n', '\\\n')`
/** A composite row id of `parts` (`concertmasterEntryRowId`, `messageRecordRowId`). */
const rowId = (...parts: string[]) => `(${parts.map(keyPart).join(` || '\n' || `)}){C}`
/** The payload of a reaction job (`ReactionPayload`) for the record `recordId` (an expression). */
const reactionPayload = (recordKind: string, recordId: string) => ({
  fields: {
    recordKind: `CAST('${recordKind}' AS TEXT)`,
    recordId,
    seq: '0',
    op: `CAST('upsert' AS TEXT)`,
    depth: '0',
  },
})
/**
 * A session of this workspace that has ended. Only a saved session's change runs the
 * ended-session reactions: an operator's or the system's lock holder has no session row.
 */
const sessionEnded = (id: string) => `EXISTS (SELECT 1 FROM sessions AS s
  WHERE s.workspace_id = ${id.split('.')[0]}.workspace_id AND s.id = ${id} AND s.status = 'exited')`
/** The person a chat message is recorded under (`senderOf` in sync/record-sources.ts). */
const MESSAGE_SENDER = `COALESCE(NULLIF(on_behalf_of, ''),
  CASE WHEN actor_kind = 'user' AND actor_id <> '' THEN actor_id END)`

export const IMPLIED_JOB_CASES = {
  'messages.deliver': {
    from: 'messages',
    where: `delivery_status = 'stored' AND to_kind IN ('session', 'issue') AND to_id IS NOT NULL`,
    key: `(to_kind || ':' || to_id){C}`,
    payload: { fields: { kind: 'to_kind', id: 'to_id' } },
  },
  'housekeeping.message-expiry': {
    from: 'messages',
    where: `delivery_status = 'stored' AND (expires_at IS NOT NULL OR lifecycle = 'wait')`,
    key: `''`,
  },
  'housekeeping.queued-messages-expiry': {
    from: 'queued_messages',
    where: 'true',
    key: 'session_id',
  },
  'sessions.queued-input': { from: 'queued_messages', where: 'true', key: `''` },
  'housekeeping.automation-fires': {
    from: 'automations',
    where: 'enabled AND next_run_at IS NOT NULL',
    key: 'id',
  },
  'housekeeping.issue-auto-archive': {
    from: 'issues',
    where: `NOT archived AND deleted_at IS NULL AND (stage = 'done' OR closed_reason IS NOT NULL)`,
    key: 'id',
  },
  'housekeeping.session-auto-archive': {
    from: 'sessions',
    where: 'NOT archived AND stopped_at IS NOT NULL',
    key: 'id',
  },
  'housekeeping.worktree-gc': {
    from: 'issues',
    where: 'worktree_path IS NOT NULL AND closed_at IS NOT NULL',
    key: 'id',
  },
  'housekeeping.steward-poll': { from: 'podium_events', where: 'true', key: `''` },
  // Items still only in the event log (POD-9054): the copy runs again on the new home, where
  // the event ids are new; the items the package's `chat_items` already holds are skipped.
  'chat.copy-runtime-items': {
    from: 'podium_events',
    where: `kind = 'session.runtime'`,
    key: `''`,
  },
  // Chats still to fill from the raw copy (POD-9204): their files come with the package. A server
  // that keeps no raw copies (hosted) ends the job at once.
  'chat.history-from-copy': {
    from: 'sessions',
    where: `(history_state IS NULL OR history_state = 'none') AND deleted_at IS NULL`,
    key: `''`,
  },
  // Tasks still under an assistant's old home issue (POD-9313).
  'assistant-connections.lift-home-tasks': {
    from: 'assistant_connections',
    where: `home_issue_id <> '' AND home_retired_at IS NULL`,
    key: `''`,
  },
  'issues.finish-landing': {
    from: 'issues',
    where: 'landed_at IS NOT NULL AND deleted_at IS NULL AND closed_at IS NULL',
    key: 'id',
  },
  'credentials.expiry': {
    from: 'credentials',
    where: `expires_at IS NOT NULL AND status <> 'revoked'`,
    key: 'id',
  },
  'credentials.sign-in-expire': {
    from: 'credential_sign_in_attempts',
    where: 'true',
    key: 'id',
    payload: { fields: { attemptId: 'id' } },
  },
  'credentials.chatgpt-attempt-expiry': {
    from: 'chatgpt_sign_in_attempts',
    where: 'true',
    key: `''`,
  },
  'files.pending-upload-expiry': { from: 'pending_uploads', where: 'true', key: `''` },
  'files.artifact-upload-expiry': { from: 'artifact_uploads', where: 'true', key: `''` },
  'files.upload-move': { from: 'pending_uploads', where: 'move IS NOT NULL', key: 'id' },
  // Once for every imported workspace: its files came apart from its rows.
  'files.orphan-audit': { from: 'sync_feed', where: 'true', key: `''` },
  'blob.delete-due': { from: 'blob_deletions', where: 'true', key: `''` },
  // A session with item rows has its pack job (POD-9058); the run reads the rows' age.
  'chat.pack': { from: 'chat_items', where: 'true', key: 'session_id' },
  'machine-commands.expire': { from: 'machine_commands', where: 'ended_at IS NULL', key: `''` },
  'machine-commands.purge': {
    from: 'machine_commands',
    where: 'ended_at IS NOT NULL',
    key: `''`,
  },
  'machines.pairing-code-expiry': { from: 'machine_pairing_codes', where: 'true', key: `''` },
  'quota-history.prune': { from: 'quota_windows', where: 'true', key: `''` },
  'identity.invitation-expiry': { from: 'identity_invitation', where: 'true', key: `''` },
  // A succeeded uninstall whose machine is not revoked yet: the revoke its end scheduled.
  'machine.revoke-after-uninstall': {
    from: 'machine_commands',
    where: `kind = 'machine.uninstall' AND state = 'succeeded' AND EXISTS (SELECT 1 FROM machines AS m
      WHERE m.workspace_id = machine_commands.workspace_id AND m.id = machine_commands.machine_id
        AND m.revoked_at IS NULL)`,
    key: 'machine_id',
    payload: { fields: { machineId: 'machine_id', commandId: 'id' } },
  },
  // The reconcile runs in every workspace with a cloud machine (design cloud-machines.md 5.5).
  'cloud-machine-reconcile': { from: 'cloud_machines', where: 'true', key: `''` },
  // REACTIONS (`reaction.<id>`, modules/reactions): written in the commit that owed them, and not
  // run while the workspace is suspended, so one the export fenced is owed again here. Keyed by
  // the record as the reaction keys it; each handler re-reads its rows and is safe to run twice.
  // A lock whose holding session ended: its release and the queue's advance.
  'reaction.locks.release-for-ended-session': {
    from: 'locks',
    where: `holder_session_id IS NOT NULL AND ${sessionEnded('locks.holder_session_id')}`,
    key: 'holder_session_id',
    payload: reactionPayload('session', 'holder_session_id'),
  },
  // An open or answered question of an ended session: closed, and the answered ones overtaken.
  'reaction.interactions.close-for-ended-session': {
    from: 'pending_interactions',
    where: `status IN ('asked', 'answered')
      AND ${sessionEnded('pending_interactions.session_id')}`,
    key: 'session_id',
    payload: reactionPayload('session', 'session_id'),
  },
  // An ended session whose last activity sample is not 'ended' (one seek on the kind index). A
  // session with no sample has no segment to close.
  'reaction.sessions.activity-close-for-ended-session': {
    from: 'sessions',
    where: `status = 'exited' AND COALESCE((SELECT CAST(e.payload AS TEXT) FROM podium_events AS e
      WHERE e.workspace_id = sessions.workspace_id AND e.kind = 'session.phase_sample'
        AND e.subject = sessions.id ORDER BY e.id DESC LIMIT 1), '"phase":"ended"')
        NOT LIKE '%"phase":"ended"%'`,
    key: 'id',
    payload: reactionPayload('session', 'id'),
  },
  // An ended sign-in or login terminal whose attempt is still open (or still running).
  'reaction.credentials.terminal-exited': {
    from: 'sessions',
    where: `status = 'exited' AND (EXISTS (SELECT 1 FROM credential_sign_in_attempts AS a
        WHERE a.workspace_id = sessions.workspace_id AND a.session_id = sessions.id
          AND a.state IN ('ensuring-home', 'waiting-for-person', 'waiting-for-login-report'))
      OR EXISTS (SELECT 1 FROM native_login_attempts AS l
        WHERE l.workspace_id = sessions.workspace_id AND l.session_id = sessions.id
          AND l.state = 'running'))`,
    key: 'id',
    payload: reactionPayload('session', 'id'),
  },
  // A person's confirmed message to a Concertmaster session that its conversation lacks.
  'reaction.concertmaster.record-delivered': {
    from: 'messages',
    where: `delivery_status = 'confirmed' AND from_kind = 'operator' AND to_kind = 'session'
      AND to_id IS NOT NULL AND id NOT LIKE 'cmask:%' AND ${MESSAGE_SENDER} IS NOT NULL
      AND EXISTS (SELECT 1 FROM sessions AS s WHERE s.workspace_id = messages.workspace_id
        AND s.id = messages.to_id AND s.concertmaster)
      AND NOT EXISTS (SELECT 1 FROM concertmaster_entries AS e
        WHERE e.workspace_id = messages.workspace_id AND e.id = (messages.created_at || '_m_' || messages.id){C})`,
    key: rowId('to_id', MESSAGE_SENDER, 'id'),
    payload: reactionPayload('message', rowId('to_id', MESSAGE_SENDER, 'id')),
  },
  // An ask that is open (its notice kept open) or whose notice is still open (to resolve).
  'reaction.concertmaster.ask-attention': {
    from: 'concertmaster_entries',
    where: `kind = 'ask' AND (status = 'open' OR EXISTS (SELECT 1 FROM notices AS n
      WHERE n.workspace_id = concertmaster_entries.workspace_id
        AND n.dedupe_key = ('concertmaster-ask:' || concertmaster_entries.id){C}
        AND n.resolved_at IS NULL))`,
    key: rowId('session_id', 'id'),
    payload: reactionPayload('concertmasterEntry', rowId('session_id', 'id')),
  },
} as const satisfies Record<string, ImpliedJobCase>

/**
 * EVERY OTHER JOB KIND, with why an import does not schedule it. `tables.test.ts` holds this list
 * and {@link IMPLIED_JOB_CASES} to the kinds the server defines, both ways: a new job kind is
 * either scheduled from the rows that imply it or named here with the reason.
 */
export const NOT_IMPLIED_JOB_KINDS: Readonly<Record<string, string>> = {
  // Seeded by provisioning: `beginImport` calls `seedHousekeepingJobs`, as every new workspace.
  'usage.measure':
    'seeded when the import provisions the workspace (seedHousekeepingJobs), and due again when it opens (finishImport)',
  'housekeeping.event-log-prune': 'seeded when the import provisions the workspace',
  'housekeeping.change-log-prune': 'seeded when the import provisions the workspace',
  'housekeeping.maintenance-commands-prune': 'seeded when the import provisions the workspace',
  'housekeeping.applied-mutations-prune': 'seeded when the import provisions the workspace',
  'housekeeping.projector-lag': 'seeded when the import provisions the workspace',
  'usage.prune': 'scheduled by usage.measure when a pass starts',
  // Armed by what happens next on the new home, not by stored rows.
  'housekeeping.connect-scans':
    "a machine's scans after it connects; every machine connects to the new home afresh",
  'machines.login-copy':
    "login propagation runs when a machine connects (it needs an online donor); a copy in flight is the source's, and runs again on the new home",
  'machines.diagnostic': 'asked for by a person, for a connected machine',
  'credentials.chatgpt-renew':
    'asked for by the login keeper when a session needs a fresh ChatGPT login',
  'assistant-connections.ended':
    "tells the SOURCE's platform to delete an ended assistant connection's tokens; no token comes along, and every moved connection is made again by a new sign-in",
  'assistant-connections.alert':
    'tells an assistant about a turn at the moment it ends; old turns are not told again, and every moved connection is made again by a new sign-in',
  'assistant-connections.recheck-replies':
    "takes back an assistant's replies a machine of the SOURCE holds; every moved connection is made again by a new sign-in, and a reply still queued is checked again before it is handed over",
  'members.access-follow-up': "follows a change of a member's access, made on the new home",
  'notify.attention-push': 'a notice at the moment of an event; old events are not notified again',
  'notify.email': 'a notice at the moment of an event; old events are not notified again',
  'cloud-sandbox-end':
    'looks who still uses a sandbox (POD-9333); the new home asks for every sandbox in its own reconcile',
  'cloud-sandbox-return-told':
    'tells once that a deleted sandbox came back (POD-9333); its saves travel, and its next return tells again',
  'cloud.agent-branch-told':
    "tells about an agent's own branch (POD-9345); the branch and its save travel, and its next step tells again",
  'machines.sandbox-login':
    "the copy of a login in one sandbox (POD-9336); a session's start there asks for it, and the job row then renews it",
  'machines.setup-refresh':
    "reads a member's own agent setup again (POD-9347) when their machine connects or their switch changes, both made on the new home",
  'machines.setup-install':
    "writes a member's agent setup into one sandbox (POD-9347), asked for when that sandbox connects to the new home",
  // Nothing in a package for them to do.
  'secrets.seal': 'the exporter refuses a secret in plain text, so an import has none to seal',
  'vault.rewrap': "the importer wraps the vault key with this server's current key itself",
  'workspace.purge': 'a deleting workspace is never exported',
  'workspace.purge-blobs': 'a deleting workspace is never exported',
  'workspace-import.run':
    'an install row of the hosted service, about an import into it; an imported workspace is open and has none',
  'operations.cleanup':
    "retries the cleanup of a cancelled update or server move of the SOURCE server's host, meaningless on another server",
  'limits.expire':
    'install-wide counters (workspace id empty), not part of a workspace; the counter row schedules its own',
  // A separate identity database: the import writes the store's identity rows only.
  'identity.code-expiry': "one-time login codes are a person's (identity `stays`), not carried",
  'identity.separate-code-expiry':
    'sweeps the separate identity database, which an import does not write',
  'identity.separate-invitation-expiry':
    'sweeps the separate identity database, which an import does not write',
  'identity.membership-catch-up':
    'follows changes of the separate identity database, which an import does not write',
  // Cloud machines: the reconcile is implied; a call to the control plane is not re-issued.
  'cloud-machine-create':
    'a lifecycle call to the control plane is not re-issued by an import; the implied reconcile corrects observed power and fails an operation past its deadline, and the move driver (POD-9038) decides about a wish in flight',
  'cloud-machine-wake':
    'a lifecycle call to the control plane is not re-issued by an import; see cloud-machine-create',
  'cloud-machine-sleep':
    'a lifecycle call to the control plane is not re-issued by an import; see cloud-machine-create',
  'cloud-machine-delete':
    'a lifecycle call to the control plane is not re-issued by an import; see cloud-machine-create',
  // Reactions whose whole effect is a job the rows imply themselves.
  'reaction.housekeeping.automation-deadline':
    'schedules housekeeping.automation-fires, implied from the same rows',
  'reaction.housekeeping.issueProjection-deadline':
    'schedules housekeeping.issue-auto-archive and worktree-gc, implied from the same rows',
  'reaction.housekeeping.issueUserState-deadline':
    'schedules housekeeping.issue-auto-archive, implied from the issues',
  'reaction.housekeeping.session-deadline':
    'schedules housekeeping.session-auto-archive and queued-messages-expiry, implied from the same rows',
  'reaction.housekeeping.sessionUserState-deadline':
    'schedules housekeeping.session-auto-archive, implied from the sessions',
  'reaction.housekeeping.policy-changed':
    'schedules housekeeping.steward-poll and worktree-gc, implied from the rows',
  'reaction.messages.recheck-after-move':
    'schedules messages.deliver for every waiting target, implied from the messages',
  'reaction.notices.push':
    'a push at the moment a notice is created; old notices are not pushed again (it drops at its limit too)',
}
/** An implied-job case; its name is its job kind. */
export type ImpliedJobCaseName = keyof typeof IMPLIED_JOB_CASES

/** `'<text>'`, a constant SQL string (case text is code, never input). */
const literal = (text: string) => sql.raw(`'${text.replaceAll("'", "''")}'`)

/**
 * One case's jobs, scheduled: `INSERT INTO jobs … SELECT DISTINCT` over the workspace's rows, due
 * now, an existing row of the same job left as it is. `kind` and `lane` are the job kind's.
 */
const scheduleImpliedJobs = preparedFamily((db, _t, name: ImpliedJobCaseName) => {
  const rule: ImpliedJobCase = IMPLIED_JOB_CASES[name]
  const pg = dialectOf(db) === 'pg'
  const raw = (text: string) => sql.raw(text.replaceAll('{C}', pg ? ' COLLATE "C"' : ''))
  let payload: SQL = sql`CAST(NULL AS TEXT)`
  if (rule.payload !== undefined && 'constant' in rule.payload) {
    payload = literal(rule.payload.constant)
  } else if (rule.payload !== undefined) {
    const pairs = list(
      Object.entries(rule.payload.fields).flatMap(([field, column]) => [
        literal(field),
        raw(column),
      ]),
    )
    payload = pg ? sql`CAST(json_build_object(${pairs}) AS TEXT)` : sql`json_object(${pairs})`
  }
  return db.all<{ one: number }>(
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    // The payload is DISTINCT as text (Postgres json has no equality) and stored as the column's
    // type: json on Postgres, text on SQLite. `WHERE true` keeps SQLite from reading ON CONFLICT
    // as the subquery's join constraint.
    sql`INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, payload_json, created_at, updated_at)
    SELECT ${WORKSPACE}, CAST(${P('kind')} AS TEXT), d.job_key, CAST(${P('lane')} AS TEXT), 0,
      ${pg ? sql`CAST(d.payload AS json)` : sql`d.payload`}, CAST(${P('now')} AS BIGINT),
      CAST(${P('now')} AS BIGINT)
    FROM (SELECT DISTINCT ${raw(rule.key)} AS job_key, ${payload} AS payload
      FROM ${ident(rule.from)}
      WHERE workspace_id = ${WORKSPACE} AND ${raw(rule.where)}) AS d
    WHERE true
    ON CONFLICT (workspace_id, kind, job_key) DO NOTHING
    RETURNING 1 AS one`,
  )
})

/** The statements of a workspace's package, over one workspace handle (a read or a system write). */
export class WorkspacePackageStatements {
  constructor(private readonly db: WorkspaceDb) {}

  /** One page of `table`'s rows after `after` (the last row's key values), as read. */
  async page(
    table: string,
    after: readonly unknown[] | undefined,
  ): Promise<Record<string, unknown>[]> {
    if (after === undefined) return await pageRows(this.db, table).all()
    const values: Record<string, unknown> = {}
    after.forEach((value, i) => {
      values[`k${i}`] = value
    })
    return await pageRows(this.db, `${table}|after`).all(values)
  }

  /** One page of `table.column`'s set self-references after the key `after`. */
  async selfReferences(
    reference: string,
    after: unknown | undefined,
  ): Promise<{ k: string; v: string }[]> {
    if (after === undefined) {
      return (await pageSelfReferences(this.db, reference).all()) as { k: string; v: string }[]
    }
    return (await pageSelfReferences(this.db, `${reference}|after`).all({ k0: after })) as {
      k: string
      v: string
    }[]
  }

  /** Write a batch of carried rows of `table` (JSON array text); how many went in. */
  async insert(table: string, rows: string): Promise<number> {
    return (await executeRaw(insertRows(this.db, table), { rows })).length
  }

  /** Set a batch of `table.column` self-references (`[key, value]` JSON array text). */
  async setSelfReferences(reference: string, refs: string): Promise<number> {
    return (await executeRaw(setSelfReferences(this.db, reference), { refs })).length
  }

  async readImportState(): Promise<string | undefined> {
    return (await readImportState(this.db).get())?.value
  }

  async writeImportState(value: string): Promise<void> {
    await writeImportState(this.db).run({ value })
  }

  async deleteImportState(): Promise<void> {
    await deleteImportState(this.db).run()
  }

  /** Record the move's update key rotation ({@link MOVE_ROTATION_KEY}), a JSON rotation. */
  async writeMoveRotation(value: string): Promise<void> {
    await writeMoveRotation(this.db).run({ value })
  }

  async hasVaultKey(): Promise<boolean> {
    return (await vaultKeyRow(this.db).all()).length > 0
  }

  /** Schedule `name`'s jobs as kind `kind` on lane `lane`; how many rows were new. */
  async scheduleImplied(
    name: ImpliedJobCaseName,
    job: { readonly kind: string; readonly lane: string },
    now: number,
  ): Promise<number> {
    return (
      await executeRaw(scheduleImpliedJobs(this.db, name), {
        kind: job.kind,
        lane: job.lane,
        now,
      })
    ).length
  }

  /** Discard the capture rows the transaction's inserts made (SQLite's triggers). */
  async discardCapture(): Promise<void> {
    await discardCaptureRows(this.db).run()
  }
}

/**
 * RESERVE `span` AUTO-NUMBERED IDS of `table` on this database; the first of the block. Run
 * inside the import's opening transaction. On SQLite the one writer makes it a read and a raise
 * of `sqlite_sequence`; on Postgres see {@link reservePgIds}.
 */
export async function reserveIds(db: StoreDb, table: string, span: bigint): Promise<bigint> {
  if (span <= 0n) throw new Error('workspace package: an id reservation of no ids')
  if (dialectOf(db.drizzle) === 'pg') {
    const [row] = await executeRaw(reservePgIds(db), {
      name: table,
      margin: PG_RESERVATION_MARGIN.toString(),
      span: span.toString(),
    })
    if (row === undefined) throw new Error(`workspace package: no sequence for ${table}`)
    return BigInt(row.base)
  }
  const [row] = await executeRaw(sqliteSequence(db), { name: table })
  const last = row === undefined ? 0n : BigInt(String(row.seq))
  const base = last + 1n
  const seq = (base + span - 1n).toString()
  if (row === undefined) await executeRaw(startSqliteSequence(db), { name: table, seq })
  else await executeRaw(raiseSqliteSequence(db), { name: table, seq })
  return base
}

/** Which of `ids` name a person's login on this SQLite database (`identity_user`). */
const knownAccounts = preparedGlobal((db) =>
  db.all<{ id: string }>(
    // CONSTANT-IDENTIFIER STATEMENT POD-9039
    sql`SELECT id FROM identity_user WHERE id IN ${
      dialectOf(db) === 'pg'
        ? sql`(SELECT json_array_elements_text(CAST(${P('ids')} AS json)) COLLATE "C")`
        : sql`(SELECT value FROM json_each(${P('ids')}))`
    }`,
  ),
)

/**
 * The ids of `ids` that name no login here. On SQLite a membership's `account_id` is a foreign
 * key to `identity_user`, so an absent login is refused by name before the write; on Postgres the
 * people are the separate identity database's and the store holds no such key: none is missing.
 */
export async function missingAccounts(db: StoreDb, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0 || dialectOf(db.drizzle) === 'pg') return []
  const found = new Set(
    (await executeRaw(knownAccounts(db), { ids: JSON.stringify(ids) })).map((row) => row.id),
  )
  return ids.filter((id) => !found.has(id))
}

export type { WorkspaceId }
