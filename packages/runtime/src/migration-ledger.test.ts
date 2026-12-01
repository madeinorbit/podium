import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { instanceRuntimeDir } from './instance'
import {
  appliedMigrationNames,
  canonicalMigrationName,
  DAEMON_DATABASE_FILE,
  daemonDatabasePath,
  instanceDatabasePath,
  readAppliedMigrations,
  readDaemonAppliedMigrations,
} from './migration-ledger'
import { openDatabase } from './sqlite'

let dir: string | undefined

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

function scratch(): string {
  dir = mkdtempSync(join(tmpdir(), 'podium-migration-ledger-'))
  return dir
}

function ledgerAt(path: string, names: string[]): void {
  const db = openDatabase(path)
  db.exec(
    `CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric, name text)`,
  )
  const insert = db.prepare(
    `INSERT INTO __drizzle_migrations (hash, created_at, name) VALUES (?, ?, ?)`,
  )
  for (const [index, name] of names.entries()) insert.run(`h${index}`, index, name)
  db.close()
}

describe('readAppliedMigrations', () => {
  it('answers undefined for a machine that holds no database, and creates nothing', () => {
    const path = join(scratch(), 'podium.db')
    expect(readAppliedMigrations(path)).toBeUndefined()
    expect(existsSync(path)).toBe(false)
  })

  it('reads the migration names the ledger records', () => {
    const path = join(scratch(), 'podium.db')
    ledgerAt(path, ['20260715135845_baseline', '20260809112031_transcript-segment-incarnations'])
    expect(readAppliedMigrations(path)).toEqual([
      '20260715135845_baseline',
      '20260809112031_transcript-segment-incarnations',
    ])
  })

  it('answers an empty list for a database that carries no drizzle ledger', () => {
    const path = join(scratch(), 'podium.db')
    const db = openDatabase(path)
    db.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)')
    db.close()
    expect(readAppliedMigrations(path)).toEqual([])
  })
})

describe('canonicalMigrationName', () => {
  it('resolves a migration deployed under its pre-rebase name to the canonical one', () => {
    expect(canonicalMigrationName('20260722210552_session-spawn-failure')).toBe(
      '20260724134702_session-spawn-failure',
    )
  })

  it('leaves every other name exactly as it is', () => {
    expect(canonicalMigrationName('20260715135845_baseline')).toBe('20260715135845_baseline')
  })
})

describe('instanceDatabasePath', () => {
  it('names podium.db below the state root it is given', () => {
    expect(instanceDatabasePath('/state/root')).toBe(join('/state/root', 'podium.db'))
  })
})

describe('readDaemonAppliedMigrations', () => {
  it('answers undefined when the daemon has no database, and creates nothing', () => {
    const runtime = join(scratch(), 'runtime')
    expect(readDaemonAppliedMigrations(daemonDatabasePath(runtime))).toBeUndefined()
    expect(existsSync(runtime)).toBe(false)
  })

  it("reads the daemon database's ledger in ledger order, read-only", () => {
    const path = join(scratch(), DAEMON_DATABASE_FILE)
    ledgerAt(path, ['20261201181034_baseline', '20261202000000_settings'])
    expect(readDaemonAppliedMigrations(path)).toEqual([
      '20261201181034_baseline',
      '20261202000000_settings',
    ])
    // Read-only: the reader holds no write lock, so a writer opened meanwhile can write.
    const writer = openDatabase(path)
    writer.exec('BEGIN IMMEDIATE')
    expect(readDaemonAppliedMigrations(path)).toHaveLength(2)
    writer.exec('COMMIT')
    expect(appliedMigrationNames(writer)).toHaveLength(2)
    writer.close()
  })
})

describe('daemonDatabasePath', () => {
  it("names daemon.db in the daemon's runtime directory below the state root", () => {
    expect(daemonDatabasePath(instanceRuntimeDir('/state/root'))).toBe(
      join('/state/root', 'runtime', 'daemon.db'),
    )
  })
})
