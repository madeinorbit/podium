/**
 * `daemon_meta`: facts about the daemon database itself (POD-7685).
 *
 * Two keys are written once, on the first open, and never again: `created_at` and
 * `database_id`. A database restored from a backup or carried over on a replaced disk keeps the
 * id it was given; a fresh file gets a new one. POD-7688 uses that to notice a replaced disk.
 */
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { connectionOf, type DaemonDatabase } from './connection'
import { daemonMeta } from './schema'

/** Keys written once at the first open and never changed. */
export const WRITE_ONCE_META_KEYS: ReadonlySet<string> = new Set(['created_at', 'database_id'])

export interface DaemonDatabaseIdentity {
  /** A random id, written once when the file was created. */
  readonly databaseId: string
  /** When the file was created, in milliseconds since the epoch. */
  readonly createdAt: number
}

/**
 * Write `created_at` and `database_id` if they are missing; leave them alone otherwise. Both
 * rows go in one transaction, so a crash leaves both or neither.
 */
export function ensureDatabaseIdentity(db: DaemonDatabase, nowMs: number): void {
  const { orm } = connectionOf(db)
  db.transaction(() => {
    orm
      .insert(daemonMeta)
      .values([
        { key: 'created_at', value: String(nowMs), updatedAt: nowMs },
        { key: 'database_id', value: randomUUID(), updatedAt: nowMs },
      ])
      .onConflictDoNothing()
      .run()
  })
}

/** The database's identity, as written on its first open. */
export function daemonDatabaseIdentity(db: DaemonDatabase): DaemonDatabaseIdentity {
  const databaseId = readDaemonMeta(db, 'database_id')
  const createdAt = Number(readDaemonMeta(db, 'created_at'))
  if (databaseId === undefined || !Number.isFinite(createdAt)) {
    throw new Error(`the daemon database ${db.path} has no identity in daemon_meta`)
  }
  return { databaseId, createdAt }
}

/** One `daemon_meta` value, or `undefined` when the key is absent. */
export function readDaemonMeta(db: DaemonDatabase, key: string): string | undefined {
  const { orm } = connectionOf(db)
  const row = orm
    .select({ value: daemonMeta.value })
    .from(daemonMeta)
    .where(eq(daemonMeta.key, key))
    .get()
  return row?.value
}

/**
 * Set one `daemon_meta` value. Refuses the write-once keys. Joins the caller's transaction when
 * there is one, so several keys can change together.
 */
export function writeDaemonMeta(
  db: DaemonDatabase,
  key: string,
  value: string,
  nowMs: number = Date.now(),
): void {
  if (WRITE_ONCE_META_KEYS.has(key)) {
    throw new Error(`daemon_meta '${key}' is written once, on the first open, and never changed`)
  }
  const { orm } = connectionOf(db)
  db.transaction(() => {
    orm
      .insert(daemonMeta)
      .values({ key, value, updatedAt: nowMs })
      .onConflictDoUpdate({ target: daemonMeta.key, set: { value, updatedAt: nowMs } })
      .run()
  })
}
