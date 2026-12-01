/** SQLite's own consistency check of the daemon database (POD-7685). */
import { connectionOf, type DaemonDatabase } from './connection'

/**
 * Run `PRAGMA integrity_check` and return the problems it reports; an empty list means the file
 * is sound.
 */
export function checkDaemonDatabaseIntegrity(db: DaemonDatabase): string[] {
  const rows = connectionOf(db).sql.prepare('PRAGMA integrity_check').all() as {
    integrity_check: string
  }[]
  const problems = rows.map((row) => row.integrity_check)
  return problems.length === 1 && problems[0] === 'ok' ? [] : problems
}
