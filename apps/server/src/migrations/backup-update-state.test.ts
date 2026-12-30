/**
 * The pre-update backup forgets the update it was taken in (POD-9502): read back from the
 * backup FILE a person would copy, never from a return value.
 */
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { type DrizzleMigration, runDrizzleMigrations } from './index'

const BASE: DrizzleMigration = {
  name: '20260101000000_base',
  sql: [
    'CREATE TABLE operations (id TEXT PRIMARY KEY, kind TEXT, state TEXT, payload TEXT);',
    'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);',
    'CREATE TABLE issues (id TEXT PRIMARY KEY, title TEXT);',
  ].join('\n--> statement-breakpoint\n'),
}
const NEXT: DrizzleMigration = {
  name: '20260101000001_next',
  sql: 'CREATE TABLE next (id TEXT PRIMARY KEY);',
}
const BROKEN: DrizzleMigration = {
  name: '20260101000001_broken',
  sql: 'INSERT INTO no_such_table VALUES (1);',
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A database in the middle of an update, as the replaced server left it. */
function updating(): { db: SqlDatabase; file: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'podium-backup-update-'))
  roots.push(dir)
  const file = join(dir, 'podium.db')
  const db = openDatabase(file)
  db.exec('PRAGMA journal_mode = WAL')
  runDrizzleMigrations(db, [BASE], { dbPath: file })
  db.exec(`INSERT INTO operations VALUES
    ('now', 'update', 'running', '{}'), ('before', 'update', 'done', '{}'),
    ('failed', 'update', 'failed', '{}'), ('move', 'server-move', 'running', '{}')`)
  db.exec(`INSERT INTO meta VALUES ('updates.execution.v1', '{"machines":[]}'), ('settings', '{}')`)
  db.exec("INSERT INTO issues VALUES ('i1', 'Kept')")
  return { db, file, dir }
}

const backupsIn = (dir: string): string[] =>
  readdirSync(dir)
    .filter((name) => /\.backup-v.*Z$/.test(name))
    .map((name) => join(dir, name))

function onlyBackup(dir: string): string {
  const [backup, ...others] = backupsIn(dir)
  expect(others).toEqual([])
  if (backup === undefined) throw new Error('no backup was made')
  return backup
}

/** Every row of every table of the main file ALONE, as `cp` would restore it. */
function rowsOf(path: string, dir: string): Record<string, unknown[]> {
  const copy = join(dir, `read-${Math.random()}.sqlite`)
  copyFileSync(path, copy)
  const db = openDatabase(copy)
  try {
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as { name: string }[]
    return Object.fromEntries(
      tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]),
    )
  } finally {
    db.close()
  }
}

describe('the update a pre-update backup was taken in', () => {
  it('is gone from the backup once the migrations committed, and nothing else is', () => {
    const { db, file, dir } = updating()
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const before = rowsOf(file, dir)

    runDrizzleMigrations(db, [BASE, NEXT], { dbPath: file })

    const backup = rowsOf(onlyBackup(dir), dir)
    expect(backup).toEqual({
      ...before,
      operations: (before.operations as { id: string }[]).filter(({ id }) => id !== 'now'),
      meta: (before.meta as { key: string }[]).filter(({ key }) => key === 'settings'),
    })
    // The update itself goes on in the live database.
    expect(db.prepare("SELECT state FROM operations WHERE id = 'now'").get()).toEqual({
      state: 'running',
    })
    expect(db.prepare("SELECT key FROM meta WHERE key LIKE 'updates%'").get()).toBeDefined()
    db.close()
  })

  it('stays in the backup, byte for byte, while the migration has not succeeded', () => {
    const { db, file, dir } = updating()
    expect(() => runDrizzleMigrations(db, [BASE, BROKEN], { dbPath: file })).toThrow()
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    expect(readFileSync(onlyBackup(dir)).equals(readFileSync(file))).toBe(true)
    db.close()
  })

  it('is removed from a backup that a second attempt reused', () => {
    const { db, file, dir } = updating()
    expect(() => runDrizzleMigrations(db, [BASE, BROKEN], { dbPath: file })).toThrow()
    runDrizzleMigrations(db, [BASE, NEXT], { dbPath: file })
    // Still the one backup of the first attempt, now without the update.
    expect(rowsOf(onlyBackup(dir), dir).operations).toHaveLength(3)
    db.close()
  })

  it('is removed at the next start when the server died right after the migrations', () => {
    const { db, file, dir } = updating()
    expect(() => runDrizzleMigrations(db, [BASE, BROKEN], { dbPath: file })).toThrow()
    const backup = onlyBackup(dir)
    const madeAt = statSync(backup).mtimeMs

    // Nothing pending: what a start after the kill finds.
    runDrizzleMigrations(db, [BASE], { dbPath: file })

    expect(rowsOf(backup, dir).operations).toHaveLength(3)
    expect(rowsOf(backup, dir).meta).toHaveLength(1)
    expect(statSync(backup).mtimeMs).toBeCloseTo(madeAt, -1)
    db.close()
  })
})
