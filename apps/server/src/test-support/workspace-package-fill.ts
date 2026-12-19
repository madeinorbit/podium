/**
 * EVERY TABLE A WORKSPACE PACKAGE CARRIES, FILLED (POD-9039 test generator).
 *
 * `fillEveryTable` writes synthetic rows into every table `exportedTables()` names, for one
 * workspace, through the package's own insert statement (`store/workspace-package.ts`). Values
 * come from each table's column plan, with each Postgres CHECK of the form `col IN (...)`,
 * `BETWEEN`, `> 0` or `= 1` honoured and a few rows shaped by hand (`OVERRIDES`). Self-references
 * point at the table's first row; columns naming an auto-numbered id point at the first id of
 * their table, so the importer's shift is exercised.
 *
 * It FAILS BY NAME when a table cannot be filled or stays empty: a new workspace table is either
 * filled by this generator or the round-trip tests say which one is not.
 */

import * as sqliteIdentity from '@podium/identity/schema/sqlite'
import { envelopeOf, sealWithDataKey } from '@podium/runtime/vault-envelope'
import { PG_RULE_SQL } from '@podium/sync/collections'
import { getTableName, is, type SQL, sql } from 'drizzle-orm'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { getTableConfig as getSqliteTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core'
import * as sqliteSchema from '../migrations/schema'
import { askingSelect } from '../migrations/session-asks-user'
import { type Carried, encodeValue } from '../modules/workspace-package/format'
import {
  rowReader,
  SEALED_COLUMNS,
  type SealedColumnRule,
} from '../modules/workspace-package/sealed'
import {
  AUTOINC_REFERENCES,
  AUTOINC_TABLES,
  exportedTables,
} from '../modules/workspace-package/tables'
import type { SessionStore } from '../store'
import { dialectOf } from '../store/executor/dialect-prepared'
import type { WorkspaceQueries } from '../store/executor/sync-drizzle'
import { pgTableNamed, tablePlan, WorkspacePackageStatements } from '../store/workspace-package'
import { storeSql } from './store-sql'

/** The first auto-numbered id the generator writes in each table. */
export const FIRST_ID = 1000
const BASE_MS = Date.UTC(2026, 10, 1)

/** Values a CHECK forces on a column: the first value it allows. */
function checkedValues(table: string): Map<string, Carried> {
  const forced = new Map<string, Carried>()
  for (const check of getTableConfig(pgTableNamed(table)).checks) {
    const text = sqlText(check.value)
    for (const match of text.matchAll(/"?(\w+)"?\s+IN\s*\(\s*'([^']*)'/g)) {
      const [, column, value] = match
      if (column !== undefined && !forced.has(column)) forced.set(column, value ?? '')
    }
    for (const match of text.matchAll(/"?(\w+)"?\s+BETWEEN\s+(-?\d+)/g)) {
      const [, column, low] = match
      if (column !== undefined) forced.set(column, Number(low))
    }
    for (const match of text.matchAll(/"?(\w+)"?\s*(>|=)\s*(\d+)(?!\d)/g)) {
      const [, column, op, n] = match
      if (column !== undefined && !forced.has(column)) {
        forced.set(column, op === '>' ? Number(n) + 1 : Number(n))
      }
    }
  }
  return forced
}

/** The text of a drizzle SQL template (its literal chunks). */
function sqlText(value: SQL): string {
  return value.queryChunks
    .map((chunk) => {
      const c = chunk as { value?: unknown }
      return Array.isArray(c.value) ? c.value.join('') : typeof c.value === 'string' ? c.value : ''
    })
    .join('')
}

let sqliteTables: Map<string, SQLiteTable> | undefined

/**
 * A table's foreign keys, from its SQLite twin (Postgres declares none): each child column with
 * the parent table and column it names. A reference to the table itself is a self-reference,
 * written by the fix-up, and left out.
 */
function foreignKeysOf(table: string): { column: string; parent: string; parentColumn: string }[] {
  if (sqliteTables === undefined) {
    sqliteTables = new Map()
    for (const source of [sqliteSchema, sqliteIdentity] as readonly object[]) {
      for (const value of Object.values(source)) {
        if (is(value, SQLiteTable)) sqliteTables.set(getTableName(value), value)
      }
    }
  }
  const twin = sqliteTables.get(table)
  if (twin === undefined) return []
  const out: { column: string; parent: string; parentColumn: string }[] = []
  for (const key of getSqliteTableConfig(twin).foreignKeys) {
    const reference = key.reference()
    const parent = getTableName(reference.foreignTable)
    if (parent === table) continue
    reference.columns.forEach((column, i) => {
      const parentColumn = reference.foreignColumns[i]?.name
      if (column.name !== 'workspace_id' && parentColumn !== undefined) {
        out.push({ column: column.name, parent, parentColumn })
      }
    })
  }
  return out
}

/** Rows shaped by hand: what a column's type and checks cannot tell. */
// The sealed columns (`SEALED_COLUMNS`) are sealed for real by `sealRows`, under the vault.
const OVERRIDES: Readonly<Record<string, (i: number) => Readonly<Record<string, Carried>>>> = {
  machines: () => ({ credential_kind: 'bearer-hash', token_hash: 'hash', public_key: null }),
  accounts: () => ({ credential: '' }),
  steward_state: (i): Readonly<Record<string, Carried>> =>
    i === 0 ? { key: 'cursor', value: String(FIRST_ID) } : {},
  sessions: () => ({ created_by_on_behalf_of: null }),
  settings_audit_events: () => ({ on_behalf_of: null }),
}

/** One synthetic value of a column for row `i`. */
function syntheticValue(
  table: string,
  carrier: string,
  column: string,
  i: number,
  tag: string,
): Carried {
  switch (carrier) {
    case 'int':
      return FIRST_ID + i
    case 'real':
      return 1.5 + i
    case 'bool':
      return i % 2 === 0
    case 'json':
      return JSON.stringify({ n: i, table, tag })
    case 'time':
      return new Date(BASE_MS + i * 1000).toISOString()
    case 'ms':
      return BASE_MS + i * 1000
    case 'bytes':
      return encodeValue('bytes', new Uint8Array([i % 256, 255]))
    default:
      return column.endsWith('_json') ? JSON.stringify({ n: i, tag }) : `${column}-${tag}-${i}`
  }
}

/** The synthetic rows of `table`, carried, in its column order. */
export function syntheticRows(
  table: string,
  count: number,
  tag = 'a',
  written: ReadonlyMap<string, Carried[][]> = new Map(),
): Carried[][] {
  const plan = tablePlan(table)
  const forced = checkedValues(table)
  const parents = foreignKeysOf(table)
  const rows: Carried[][] = []
  for (let i = 0; i < count; i++) {
    const shaped = OVERRIDES[table]?.(i) ?? {}
    rows.push(
      plan.columns.map((column) => {
        if (column.name in shaped) return shaped[column.name] ?? null
        const parent = parents.find((key) => key.column === column.name)
        if (parent !== undefined) {
          // A row the parent table holds: the generator fills parents first (the import order).
          // A parent the package does not carry (a person's login) stays unset.
          const rows = written.get(parent.parent) ?? []
          if (rows.length === 0) return null
          const at = tablePlan(parent.parent).columns.findIndex(
            (c) => c.name === parent.parentColumn,
          )
          return rows[i % rows.length]?.[at] ?? null
        }
        if (column.name === 'id' && (AUTOINC_TABLES as readonly string[]).includes(table)) {
          return FIRST_ID + i
        }
        const reference = AUTOINC_REFERENCES.find(
          (ref) => ref.table === table && ref.column === column.name && ref.where === undefined,
        )
        if (reference !== undefined) return FIRST_ID
        const value = forced.get(column.name)
        if (value !== undefined) return value
        return syntheticValue(table, column.carrier, column.name, i, tag)
      }),
    )
  }
  return rows
}

/**
 * SEAL the sealed columns of `rows` for real (POD-9145), in place: a value of its own per row,
 * sealed under `dataKey` bound to `workspaceId`, as the vault seals it, so an import opens it.
 */
export function sealRows(
  table: string,
  rows: Carried[][],
  dataKey: Buffer,
  workspaceId: string,
  written: ReadonlyMap<string, Carried[][]>,
): void {
  const rule = (SEALED_COLUMNS as Readonly<Record<string, SealedColumnRule | undefined>>)[table]
  if (rule === undefined) return
  const columns = tablePlan(table).columns.map((column) => column.name)
  const credentials = written.get('credentials') ?? []
  const credentialColumns = tablePlan('credentials').columns.map((column) => column.name)
  const lookups = {
    credentialType: (id: string) => {
      const row = credentials.find((r) => r[credentialColumns.indexOf('id')] === id)
      return row === undefined ? undefined : String(row[credentialColumns.indexOf('type')])
    },
  }
  rows.forEach((values, i) => {
    const row = rowReader(table, values)
    const binding = rule.form === 'envelope' ? rule.binding(row) : rule.binding(row, lookups)
    if (binding === undefined) throw new Error(`fill: ${table} row ${i} has no binding`)
    const sealed = sealWithDataKey(
      dataKey,
      { ...binding, workspaceId },
      Buffer.from(`secret-${table}-${i}`),
    )
    if (rule.form === 'envelope') {
      values[columns.indexOf(rule.column)] = envelopeOf(sealed)
      return
    }
    const encoding = rule.encoding === 'base64' ? 'base64' : 'hex'
    values[columns.indexOf(rule.ciphertext)] = sealed.ciphertext.toString(encoding)
    values[columns.indexOf(rule.nonce)] = sealed.nonce.toString(encoding)
    values[columns.indexOf(rule.keyId)] = sealed.keyId
  })
}

/** What the generator wrote: rows per table, and the tables it could not fill, with why. */
export interface Filled {
  readonly rows: ReadonlyMap<string, number>
  readonly failed: ReadonlyMap<string, string>
}

/**
 * Fill every exported table of `store`'s workspace with `count` rows (one, for a table whose
 * key or checks admit only one). Each table in a transaction of its own.
 */
export async function fillEveryTable(
  store: SessionStore,
  options: { readonly count?: number; readonly tag?: string } = {},
): Promise<Filled> {
  const count = options.count ?? 3
  const { queries } = store as unknown as { queries: WorkspaceQueries }
  const rows = new Map<string, number>()
  const failed = new Map<string, string>()
  const kept = new Map<string, Carried[][]>()
  const workspaceId = (queries.db as unknown as { context: { workspaceId: string } }).context
    .workspaceId
  // The workspace's real vault data key: every sealed column is sealed under it.
  await store.vault.ready()
  const dataKey = store.vault.exportDataKey()
  if (dataKey === null) throw new Error('fill: the workspace vault has no data key')
  for (const table of exportedTables()) {
    let error: unknown
    for (const n of [count, 1]) {
      try {
        let written: Carried[][] = []
        await queries.createOrJoinTransaction(async () => {
          const statements = new WorkspacePackageStatements(queries.db)
          written = syntheticRows(table, n, options.tag, kept)
          sealRows(table, written, dataKey, workspaceId, kept)
          await statements.insert(table, JSON.stringify(written))
          const plan = tablePlan(table)
          for (const column of plan.selfReferences) {
            if (n < 2) continue
            const at = plan.columns.findIndex((c) => c.name === plan.key[0])
            const refs = written.slice(1).map((row) => [row[at] ?? null, written[0]?.[at] ?? null])
            await statements.setSelfReferences(`${table}.${column}`, JSON.stringify(refs))
          }
        })
        rows.set(table, n)
        kept.set(table, written)
        error = undefined
        break
      } catch (thrown) {
        error = thrown
      }
    }
    if (error !== undefined) {
      const cause = (error as { cause?: unknown }).cause
      failed.set(
        table,
        cause instanceof Error
          ? cause.message
          : error instanceof Error
            ? error.message.slice(0, 300)
            : String(error),
      )
    }
  }
  // DERIVED ON POSTGRES BY THE WRITERS, which the raw inserts above bypass; SQLite's triggers
  // derive them on every write, these included. Set as a real Postgres store always holds them:
  // `sessions.asks_user` from its inputs (POD-7123), and a panel artifact's file reference from
  // its value (the panel write passes both).
  if (dialectOf(queries.db.drizzle) === 'pg') {
    const workspace = workspaceId
    const run = storeSql(store, 'pg')
    await run.run(
      sql`UPDATE sessions AS s SET asks_user = a.asks
        FROM (${askingSelect(PG_RULE_SQL, sql`sessions AS r WHERE r.workspace_id = ${workspace}`)}) AS a
        WHERE s.workspace_id = a.workspace_id AND s.id = a.session_id`,
    )
    await run.run(
      sql`UPDATE issue_panel_artifacts SET artifact_id = CASE
          WHEN json_typeof(value -> 'artifactId') = 'string' THEN value ->> 'artifactId' END
        WHERE workspace_id = ${workspace}`,
    )
  }
  return { rows, failed }
}

/** The row count of `workspace` in `table`, by raw SQL. */
export function countRows(table: string, workspace: string): SQL {
  return sql`SELECT count(*) AS n FROM ${sql.identifier(table)} WHERE workspace_id = ${workspace}`
}
