import { readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { WorkspaceId } from '@podium/model'
import type { SqlDatabase } from '@podium/runtime/sqlite'

export const FINGERPRINT_KEY_FILE = 'secret-fingerprint.key'
export const FINGERPRINT_SECRET_KEY = 'settings.fingerprintKey'
export const FINGERPRINT_IMPORT_MARKER = 'secret_fingerprint_import_v1'

/** One-time data migration, on the exclusive migration connection. The key,
 * cleanup receipt commit together before retiring the legacy file.
 * A crash between commit and unlink resumes cleanup, never imports or mints again.
 * In-memory databases have no legacy directory to import.
 *
 * The key is the boot workspace's (`workspace_secrets`, POD-7013); the receipt
 * stays an install key of `meta`. */
export function importFingerprintKey(
  db: SqlDatabase,
  workspaceId: WorkspaceId,
  directory?: string,
): void {
  const marker = () =>
    (
      db.prepare('SELECT value FROM meta WHERE key = ?').get(FINGERPRINT_IMPORT_MARKER) as
        | { value: string }
        | undefined
    )?.value
  if (marker() === 'complete') return
  db.exec('BEGIN IMMEDIATE')
  try {
    if (marker() === undefined) {
      let raw: string | undefined
      if (directory !== undefined) {
        try {
          raw = readFileSync(join(directory, FINGERPRINT_KEY_FILE), 'utf8')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      // Preserve precisely the bytes the legacy reader used, including its hex
      // decoding semantics. Never replace an existing file with a fresh key.
      // Without a file nothing is written: the first reader mints the key sealed
      // (`ServerSecretsRepository.fingerprintKey`, POD-8454). An imported key is
      // written plain here, on the migration connection, and sealed by the job
      // `secrets.seal`.
      if (raw !== undefined) {
        db.prepare(
          'INSERT INTO workspace_secrets (workspace_id, key, value, updated_at) VALUES (?, ?, ?, ?)',
        ).run(
          workspaceId,
          FINGERPRINT_SECRET_KEY,
          Buffer.from(raw.trim(), 'hex').toString('hex'),
          new Date().toISOString(),
        )
      }
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(
        FINGERPRINT_IMPORT_MARKER,
        raw === undefined ? 'complete' : 'pending-cleanup',
      )
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  if (marker() === 'pending-cleanup') {
    if (directory === undefined)
      throw new Error('fingerprint import cleanup requires its state directory')
    try {
      unlinkSync(join(directory, FINGERPRINT_KEY_FILE))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    db.prepare('UPDATE meta SET value = ? WHERE key = ?').run('complete', FINGERPRINT_IMPORT_MARKER)
  }
}
