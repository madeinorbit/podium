/**
 * A PRE-UPDATE BACKUP FORGETS THE UPDATE IT WAS TAKEN IN (POD-9502).
 *
 * The new server copies the database at its first start, in the middle of the update. So the
 * copy holds that update as running, and the fleet checkpoint in which every machine already
 * reported the new version. Someone who goes back restores exactly that: the older server takes
 * the update up again, lists each machine as up to date, and the next real update leaves those
 * machines out without a word.
 *
 * WHEN. After the migrations committed, never before: until then the backup is byte-identical to
 * the unchanged database, which is how a retry recognises it and saves a second copy (POD-9530).
 * A server killed between the commit and this step does it at its next start
 * ({@link forgetUpdateInNewestBackup}); it changes nothing when there is nothing to remove.
 *
 * WHAT. The unfinished `update` operations and, inside the checkpoint, what each machine reported
 * and was sent. Which release each channel offers stays, so the update can be started again. A
 * checkpoint that cannot be read is removed whole; the server then builds a new one. It is a key
 * of `meta` before `20261211134313_workspace-update-keys` and of `workspace_meta` after
 * it. The LIVE database is never touched here: its update must go on.
 *
 * A failure is logged and changes nothing about the update: the backup stays the full recovery
 * point it was.
 */
import { statSync, utimesSync } from 'node:fs'
import { createLogger } from '@podium/logger'
import { fsyncPath } from '@podium/runtime/fsync'
import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { retainedSnapshotPaths } from './backup'

const log = createLogger('server:migrations')

const CHECKPOINT_KEY = 'updates.execution.v1'

/** What the update did to the machines: the lists of `updates.execution.v1` that are emptied. */
const MACHINE_PROGRESS = ['machines', 'grants', 'retiredGrants', 'rollouts'] as const

/** The checkpoint without the machines' progress; undefined when it is not one we can read. */
function withoutProgress(value: string): string | undefined {
  try {
    const checkpoint: unknown = JSON.parse(value)
    if (typeof checkpoint !== 'object' || checkpoint === null || Array.isArray(checkpoint))
      return undefined
    const cleared = Object.fromEntries(
      MACHINE_PROGRESS.filter((key) => key in checkpoint).map((key) => [key, []]),
    )
    return JSON.stringify({ ...checkpoint, ...cleared })
  } catch {
    return undefined
  }
}

const hasTable = (db: SqlDatabase, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
  undefined

/** Take the update a published backup was made in out of it. True when it held one. */
export function forgetUpdateInBackup(backupPath: string): boolean {
  try {
    const { atime, mtime } = statSync(backupPath)
    const db = openDatabase(backupPath)
    let changed = 0
    try {
      db.exec('BEGIN IMMEDIATE')
      try {
        if (hasTable(db, 'operations')) {
          changed += Number(
            db
              .prepare(
                `DELETE FROM operations
                 WHERE kind = 'update' AND state NOT IN ('done', 'failed', 'canceled')`,
              )
              .run().changes,
          )
        }
        for (const table of ['meta', 'workspace_meta']) {
          if (!hasTable(db, table)) continue
          const rows = db
            .prepare(`SELECT rowid AS id, value FROM ${table} WHERE key = ?`)
            .all(CHECKPOINT_KEY) as { id: number; value: string }[]
          for (const row of rows) {
            const value = withoutProgress(row.value)
            if (value === row.value) continue
            if (value === undefined) db.prepare(`DELETE FROM ${table} WHERE rowid = ?`).run(row.id)
            else db.prepare(`UPDATE ${table} SET value = ? WHERE rowid = ?`).run(value, row.id)
            changed += 1
          }
        }
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      // People copy the main file alone, so the change must be in it.
      if (changed > 0) db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } finally {
      db.close()
    }
    if (changed > 0) {
      fsyncPath(backupPath)
      // Retention orders backups by this time; it stays the time of the copy.
      utimesSync(backupPath, atime, mtime)
      log.info('the pre-update backup no longer holds the update it was taken in', {
        path: backupPath,
      })
    }
    return changed > 0
  } catch (err) {
    log.warn('could not remove the running update from the pre-update backup', {
      path: backupPath,
      err,
    })
    return false
  }
}

/** The same for the newest backup, when a killed start may have left it undone. */
export function forgetUpdateInNewestBackup(dbPath: string): void {
  const [newest] = retainedSnapshotPaths(dbPath)
  if (newest !== undefined) forgetUpdateInBackup(newest)
}
