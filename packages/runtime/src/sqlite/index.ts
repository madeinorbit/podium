import {
  aliasBunSqliteClient,
  deserializeBunDatabase,
  openBunDatabase,
  serializeBunDatabase,
} from './bun'
import { attributeQueries } from './query-attribution'
import type { OpenOptions, SqlDatabase } from './types'

export { bunSqliteClient } from './bun'
export {
  attributeQueries,
  formatTopQueries,
  type QueryCost,
  queryAttributionEnabled,
  queryAttributionSnapshot,
  queryAttributionTotals,
  queryCallerStacks,
  queryKey,
  resetQueryAttribution,
} from './query-attribution'
export type {
  OpenOptions,
  SqlDatabase,
  SqlParam,
  SqlRunResult,
  SqlStatement,
} from './types'

/** True when running under the Bun runtime. */
export function isBunRuntime(): boolean {
  return typeof process !== 'undefined' && process.versions?.bun != null
}

/**
 * Open a SQLite database with Bun's built-in `bun:sqlite` driver — no native addon,
 * so `bun build --compile` stays free of embedded `.node` files.
 *
 * Bun-only (PDM-25). The Node adapter this used to fall back to was dead weight: the
 * drizzle migrator, `openDatabaseFromImage` and `serializeDatabase` all throw under
 * Node already, every test lane runs `bun --bun`, and the shipped binary IS a Bun
 * build. A Node caller now gets one clear error instead of a database that opens and
 * then fails at the first migration. A test asserts the Node driver stays gone.
 */
export function openDatabase(path: string, opts?: OpenOptions): SqlDatabase {
  if (!isBunRuntime()) {
    throw new Error(
      '@podium/runtime/sqlite requires the Bun runtime (bun:sqlite). Run this under `bun` ' +
        '(or `bun --bun <runner>` for a test lane) — there is no Node driver.',
    )
  }
  return decorate(openBunDatabase(path, opts))
}

/**
 * A fresh in-memory database seeded from a page image (`serializeDatabase`).
 *
 * The image is COPIED, so every call yields an independent database and repeated
 * calls on one image never see each other's writes. Needs `sqlite3_deserialize`,
 * which the shim reaches only through `bun:sqlite`; the one consumer — apps/server's
 * pre-migrated store fixture — runs under the Bun test runtime like the shipped
 * binary does.
 */
export function openDatabaseFromImage(image: Uint8Array): SqlDatabase {
  if (!isBunRuntime()) {
    throw new Error('openDatabaseFromImage requires the bun:sqlite runtime (sqlite3_deserialize)')
  }
  return decorate(deserializeBunDatabase(image))
}

/** This database's whole page image, for `openDatabaseFromImage`. Bun-only. */
export function serializeDatabase(db: SqlDatabase): Uint8Array {
  const image = serializeBunDatabase(db)
  if (image === undefined) {
    throw new Error(
      'serializeDatabase requires a bun:sqlite database opened by this copy of @podium/runtime',
    )
  }
  return image
}

/** Whether `error` is SQLite's "the lock is held" (`SQLITE_BUSY` and its extended codes). */
export function isSqliteBusy(error: unknown): boolean {
  for (let at: unknown = error, depth = 0; at instanceof Error && depth < 4; depth++) {
    const coded = at as Error & { code?: unknown; errno?: unknown }
    if (typeof coded.code === 'string' && coded.code.startsWith('SQLITE_BUSY')) return true
    if (typeof coded.errno === 'number' && (coded.errno & 0xff) === 5) return true
    at = at.cause
  }
  return false
}

function decorate(db: SqlDatabase): SqlDatabase {
  // Returns `db` itself below the `attribution` profile level, so the default
  // path is byte-for-byte what it was. When it does decorate, the raw-handle registration
  // has to follow the new wrapper or the drizzle migrator loses its connection.
  const attributed = attributeQueries(db)
  if (attributed !== db) aliasBunSqliteClient(db, attributed)
  return attributed
}
