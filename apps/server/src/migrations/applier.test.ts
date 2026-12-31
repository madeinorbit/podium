/**
 * Applier unit tests: `runDrizzleMigrations` / `appliedDrizzleNames`
 * against SYNTHETIC migrations, so the behavior under test is the applier logic
 * itself, never the real
 * (60+ table) production schema — that convergence is covered separately in
 * convergence.test.ts. Every assertion reads the SCHEMA or the
 * `__drizzle_migrations` ledger back from SQLite; a bare return-value check is
 * never trusted on its own.
 */

import { linkSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { reportLifecycleProgress } from '@podium/runtime/lifecycle-channel'
import {
  beginMachineUpdateMigrations,
  MACHINE_UPDATE_GRANT_ENV,
  MachineUpdateExecutor,
  readAppliedUpdateMigrations,
  readMachineUpdateJournal,
} from '@podium/runtime/machine-update'
import { rollbackDecision } from '@podium/runtime/parent-supervisor'
import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { backupDatabase, measureBackupSpace, retainedSnapshotPaths } from './backup'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { appliedDrizzleNames, type DrizzleMigration, runDrizzleMigrations } from './index'
import { migrateStoreConnection } from './store-lifecycle'

vi.mock('@podium/runtime/lifecycle-channel', () => ({ reportLifecycleProgress: vi.fn() }))

const A: DrizzleMigration = {
  name: '20260101000000_a',
  sql: 'CREATE TABLE a (id TEXT PRIMARY KEY);',
}
const B: DrizzleMigration = {
  name: '20260101000001_b',
  sql: 'CREATE TABLE b (id TEXT PRIMARY KEY);',
}
const C: DrizzleMigration = {
  name: '20260101000002_c',
  sql: 'CREATE TABLE c (id TEXT PRIMARY KEY);',
}

function hasTable(db: SqlDatabase, name: string): boolean {
  return (
    db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !==
    undefined
  )
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  vi.unstubAllEnvs()
})
function tmpDbFile(name: string): string {
  const root = mkdtempSync(join(tmpdir(), 'podium-applier-'))
  roots.push(root)
  return join(root, name)
}

describe('runDrizzleMigrations', () => {
  it('reports distinct lifecycle stages for rebuilt tables, indexes and statements over rows', () => {
    const db = openDatabase(':memory:')
    try {
      runDrizzleMigrations(db, [A])
      vi.mocked(reportLifecycleProgress).mockClear()
      const rebuild = {
        name: '20260101000003_rebuild',
        sql: [
          'CREATE TABLE "__new_a" (id TEXT PRIMARY KEY);',
          'INSERT INTO "__new_a" SELECT * FROM a;',
          'DROP TABLE a;',
          'ALTER TABLE "__new_a" RENAME TO "a";',
          'CREATE INDEX a_id ON a (id);',
          'CREATE UNIQUE INDEX a_unique ON a (id);',
        ].join('\n--> statement-breakpoint\n'),
      }
      runDrizzleMigrations(db, [A, rebuild])
      expect(vi.mocked(reportLifecycleProgress).mock.calls.map(([stage]) => stage)).toEqual([
        'migration data 1',
        'migration table 1/1: a',
        'migration index 1',
        'migration index 2',
        // The ledger's own row.
        'migration data 2',
        'migration commit',
        'migrations committed',
      ])
      expect(appliedDrizzleNames(db)).toContain(rebuild.name)
      expect(
        db
          .prepare('SELECT name FROM sqlite_master WHERE type = ? AND tbl_name = ?')
          .all('index', 'a'),
      ).toHaveLength(3)
    } finally {
      db.close()
    }
  })
  it('reports before every statement over rows of an upgrade, and none for a new database', () => {
    const data: DrizzleMigration = {
      name: '20260101000004_data',
      sql: [
        "-- A header that says DELETE FROM a.\n-- And more.\nUPDATE a SET id = 'x';",
        "\nWITH old AS (SELECT id FROM a) UPDATE a SET id = 'y' FROM old WHERE old.id = a.id;",
        "delete from a where id = 'none';",
        "INSERT INTO a (id) VALUES ('z');",
        'ALTER TABLE a ADD COLUMN note TEXT;',
        'ALTER TABLE `a` DROP COLUMN note;',
        '-- UPDATE a: only a comment in front of a table\nCREATE TABLE d (id TEXT);',
      ].join('\n--> statement-breakpoint\n'),
    }
    const steps = () =>
      vi
        .mocked(reportLifecycleProgress)
        .mock.calls.filter(([stage]) => stage.startsWith('migration data')).length
    const db = openDatabase(':memory:')
    const fresh = openDatabase(':memory:')
    try {
      runDrizzleMigrations(db, [A])
      vi.mocked(reportLifecycleProgress).mockClear()
      runDrizzleMigrations(db, [A, data])
      // Five statements over rows, and the ledger's row.
      expect(steps()).toBe(6)
      vi.mocked(reportLifecycleProgress).mockClear()
      runDrizzleMigrations(fresh, [A, data])
      expect(vi.mocked(reportLifecycleProgress)).not.toHaveBeenCalled()
    } finally {
      db.close()
      fresh.close()
    }
  })
  it('fresh apply: builds the tables and writes matching __drizzle_migrations rows', () => {
    const db = openDatabase(':memory:')
    const applied = runDrizzleMigrations(db, [A, B, C])

    expect(applied).toEqual([A.name, B.name, C.name])
    expect(hasTable(db, 'a')).toBe(true)
    expect(hasTable(db, 'b')).toBe(true)
    expect(hasTable(db, 'c')).toBe(true)
    expect(appliedDrizzleNames(db)).toEqual(new Set([A.name, B.name, C.name]))
    db.close()
  })

  it('idempotent: a second run applies nothing and leaves the ledger unchanged', () => {
    const db = openDatabase(':memory:')
    runDrizzleMigrations(db, [A, B, C])
    const before = appliedDrizzleNames(db)

    const second = runDrizzleMigrations(db, [A, B, C])

    expect(second).toEqual([])
    expect(appliedDrizzleNames(db)).toEqual(before)
    db.close()
  })

  it('accepts the deployed pre-rebase enrollment migration name without replaying its SQL', () => {
    const db = openDatabase(':memory:')
    const canonical: DrizzleMigration = {
      name: '20260724134702_session-spawn-failure',
      sql: 'ALTER TABLE a ADD COLUMN spawn_failure TEXT;',
    }
    runDrizzleMigrations(db, [A, canonical])
    db.prepare('UPDATE __drizzle_migrations SET name = ? WHERE name = ?').run(
      '20260722210552_session-spawn-failure',
      canonical.name,
    )

    const applied = runDrizzleMigrations(db, [A, canonical])

    expect(applied).toEqual([])
    expect(appliedDrizzleNames(db)).toEqual(
      new Set([A.name, '20260722210552_session-spawn-failure']),
    )
    expect(db.prepare('SELECT spawn_failure FROM a LIMIT 1').all()).toEqual([])
    db.close()
  })

  it('#472 back-fill: a DB that applied A and C (not B) applies exactly B, regardless of position', () => {
    const db = openDatabase(':memory:')
    // Build a DB that has a hole at B — the scenario #472 exists to guard
    // against (a migration applied by NAME set membership, not by counting).
    runDrizzleMigrations(db, [A, C])
    expect(hasTable(db, 'b')).toBe(false)
    expect(appliedDrizzleNames(db)).toEqual(new Set([A.name, C.name]))

    const applied = runDrizzleMigrations(db, [A, B, C])

    expect(applied).toEqual([B.name])
    expect(hasTable(db, 'b')).toBe(true)
    expect(appliedDrizzleNames(db)).toEqual(new Set([A.name, B.name, C.name]))
    db.close()
  })

  it('downgrade guard: a DB ahead of the given migration set throws and touches nothing', () => {
    const db = openDatabase(':memory:')
    runDrizzleMigrations(db, [A, B, C])
    const before = appliedDrizzleNames(db)

    expect(() => runDrizzleMigrations(db, [A, B])).toThrow(/newer than this build/i)
    // The guard fires before any backup/migrate work — ledger is byte-for-byte
    // what it was.
    expect(appliedDrizzleNames(db)).toEqual(before)
    db.close()
  })

  it('one-transaction batch: a bad migration rolls back the WHOLE pending batch', () => {
    const db = openDatabase(':memory:')
    const BAD: DrizzleMigration = {
      name: '20260101000001_bad',
      sql: 'THIS IS NOT VALID SQL AT ALL',
    }

    expect(() => runDrizzleMigrations(db, [A, BAD, C])).toThrow()

    // drizzle applies the whole pending set in ONE transaction: A's CREATE
    // TABLE ran (in name order) before BAD's failure, but the ROLLBACK undoes
    // the entire batch — nothing from it partially commits.
    expect(hasTable(db, 'a')).toBe(false)
    expect(hasTable(db, 'c')).toBe(false)
    expect(appliedDrizzleNames(db)).toEqual(new Set())
    db.close()
  })

  it('reuses an identical backup after rollback with room only for the rewrite', () => {
    const dbPath = tmpDbFile('retry.db')
    const db = openDatabase(dbPath)
    try {
      db.exec('PRAGMA journal_mode = WAL')
      runDrizzleMigrations(db, [A])
      const bad = { ...C, sql: 'SELECT * FROM missing_table' }
      expect(() => runDrizzleMigrations(db, [A, B, bad], { dbPath })).toThrow(/missing_table/)
      const original = retainedSnapshotPaths(dbPath)
      expect(original).toHaveLength(1)
      const size = measureBackupSpace(dbPath).needed
      const retry = (free: number) =>
        runDrizzleMigrations(db, [A, B], { dbPath, freeBytes: () => free })
      expect(() => retry(size)).toThrow(/not enough free disk space/)
      expect(retry(2 * size)).toEqual([B.name])
      expect(retainedSnapshotPaths(dbPath)).toEqual(original)
      expect(hasTable(db, 'b')).toBe(true)
    } finally {
      db.close()
    }
  })

  it('refuses a stale backup even when the ledger and file size match', () => {
    const dbPath = tmpDbFile('changed.db')
    const db = openDatabase(dbPath)
    try {
      db.exec('PRAGMA journal_mode = WAL')
      runDrizzleMigrations(db, [A])
      db.exec("INSERT INTO a VALUES ('old')")
      const bad = { ...B, sql: 'SELECT * FROM missing_table' }
      expect(() => runDrizzleMigrations(db, [A, bad], { dbPath })).toThrow(/missing_table/)
      const size = measureBackupSpace(dbPath).needed
      db.exec("UPDATE a SET id = 'new'")
      expect(() => runDrizzleMigrations(db, [A, B], { dbPath, freeBytes: () => 2 * size })).toThrow(
        /not enough free disk space/,
      )
      expect(hasTable(db, 'b')).toBe(false)
      expect(db.prepare('SELECT id FROM a').get()).toEqual({ id: 'new' })
      expect(retainedSnapshotPaths(dbPath)).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it.each(['journal', 'link', 'wrong count'])('never credits a snapshot with %s', (kind) => {
    const dbPath = tmpDbFile('unsafe.db')
    const db = openDatabase(dbPath)
    try {
      runDrizzleMigrations(db, [A])
      const count = kind === 'wrong count' ? 2 : 1
      if (kind === 'link') linkSync(dbPath, `${dbPath}.backup-vdrizzle-1-2026-12-30T00-00-00-000Z`)
      else {
        const path = backupDatabase(db, dbPath, `drizzle-${count}`)
        expect(path).toBeDefined()
        if (kind === 'journal') writeFileSync(`${path}-wal`, 'uncheckpointed')
      }
      const size = measureBackupSpace(dbPath).needed
      expect(() => runDrizzleMigrations(db, [A, B], { dbPath, freeBytes: () => 2 * size })).toThrow(
        /not enough free disk space/,
      )
      expect(hasTable(db, 'b')).toBe(false)
    } finally {
      db.close()
    }
  })

  it('names the full disk after SQLite rolls back the migration itself', () => {
    const dbPath = tmpDbFile('full.db')
    const db = openDatabase(dbPath)
    try {
      db.exec('PRAGMA journal_mode = WAL')
      runDrizzleMigrations(db, [A])
      db.exec("INSERT INTO a VALUES ('kept')")
      // The page limit raises real SQLITE_FULL without filling the host disk.
      db.exec('PRAGMA max_page_count = 16')
      const full = { ...C, sql: 'INSERT INTO a VALUES (zeroblob(1048576))' }
      const attempt = () => runDrizzleMigrations(db, [A, B, full], { dbPath })
      let failure: unknown
      try {
        attempt()
      } catch (error) {
        failure = error
      }
      expect(String(failure)).toMatch(/disk.*full/i)
      expect(String(failure)).toContain(dirname(dbPath))
      expect(String(failure)).toMatch(/data is unchanged/i)
      expect(appliedDrizzleNames(db)).toEqual(new Set([A.name]))
      expect(hasTable(db, 'b')).toBe(false)
      expect(db.prepare('SELECT id FROM a').get()).toEqual({ id: 'kept' })
    } finally {
      db.close()
    }
  })

  it('reports distinct backup heartbeats during the production boot copy', async () => {
    const dbPath = tmpDbFile('progress.db')
    const db = openDatabase(dbPath)
    try {
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, 1), { skipSchemaRepair: true })
      vi.mocked(reportLifecycleProgress).mockClear()
      await migrateStoreConnection(db, dbPath, 1)
      const stages = vi.mocked(reportLifecycleProgress).mock.calls.map(([stage]) => stage)
      expect(stages).toContain('backup')
      const beforeBackup = stages.slice(0, stages.indexOf('backup'))
      expect(
        new Set(beforeBackup.filter((stage) => stage.startsWith('database backup'))).size,
      ).toBeGreaterThan(1)
      expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
      expect(retainedSnapshotPaths(dbPath)).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('backup (#43): an empty file gets no backup; an advancing one does', () => {
    const file = tmpDbFile('applier.db')
    const dir = dirname(file)
    const db = openDatabase(file)
    const backupsIn = () => readdirSync(dir).filter((n) => n.includes('.backup-v'))

    // First apply: the file is brand new (no real tables yet) — not worth
    // backing up.
    runDrizzleMigrations(db, [A], { dbPath: file })
    expect(backupsIn()).toEqual([])

    // Second apply: the DB now holds a real table (`a`) and is advancing —
    // #43's pre-migration snapshot fires.
    runDrizzleMigrations(db, [A, B], { dbPath: file })
    expect(backupsIn().length).toBeGreaterThan(0)

    db.close()
  })

  it.each([
    { scoped: false, stepId: 'machines' },
    { scoped: true, stepId: 'server' },
  ])('retains a disk refusal for the installed grant before migration (%j)', ({
    scoped,
    stepId,
  }) => {
    const file = tmpDbFile('refusal.db')
    const db = openDatabase(file)
    try {
      runDrizzleMigrations(db, [A])
      db.exec(`CREATE TABLE operations (
        ${scoped ? 'workspace_id TEXT NOT NULL,' : ''}
        id TEXT NOT NULL, kind TEXT NOT NULL, exclusion_group TEXT NOT NULL,
        state TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        finished_at INTEGER, payload TEXT NOT NULL,
        PRIMARY KEY (${scoped ? 'workspace_id,' : ''} id))`)
      const operation = {
        id: 'op_update',
        kind: 'update',
        state: 'running',
        exclusionGroup: 'lifecycle',
        createdAt: 1,
        updatedAt: 2,
        details: { coordinatorSnapshotGrantId: 'installed', preserved: 'receipt' },
        steps: [{ id: stepId, state: 'stalled', startedAt: 2 }],
        futureField: 'preserved',
      }
      const payload = JSON.stringify(operation)
      const insert = db.prepare(
        `INSERT INTO operations VALUES (${scoped ? '?,' : ''} ?, 'update', 'lifecycle', 'running', 1, 2, NULL, ?)`,
      )
      if (scoped) insert.run('another-workspace', operation.id, payload)
      insert.run(...(scoped ? [SELF_HOSTED_WORKSPACE_ID] : []), operation.id, payload)
      expect(() =>
        runDrizzleMigrations(db, [A, B], {
          dbPath: file,
          freeBytes: () => 0,
          update: { grantId: 'installed', runtimeDir: join(dirname(file), 'runtime') },
        }),
      ).toThrow(/not enough free disk space/)
      const rows = db.prepare('SELECT * FROM operations').all() as {
        workspace_id?: string
        state: string
        updated_at: number
        finished_at: number
        payload: string
      }[]
      const row = rows.find((r) => !scoped || r.workspace_id === SELF_HOSTED_WORKSPACE_ID)
      if (!row) throw new Error('missing local operation')
      const refused = JSON.parse(row.payload)
      expect(row.state).toBe('failed')
      expect(row.finished_at).toBe(row.updated_at)
      expect(refused).toMatchObject({
        ...operation,
        state: 'failed',
        futureField: 'preserved',
        finishedAt: row.finished_at,
        error: {
          code: 'handover-failed',
          message: expect.stringContaining('not enough free disk space'),
        },
        updatedAt: row.updated_at,
        steps: [
          {
            id: stepId,
            state: 'failed',
            error: { message: expect.stringContaining('not enough free disk space') },
          },
        ],
      })
      if (scoped)
        expect(rows.find((r) => r.workspace_id === 'another-workspace')?.payload).toBe(payload)
      expect(hasTable(db, 'b')).toBe(false)
      expect(appliedDrizzleNames(db)).toEqual(new Set([A.name]))
      expect(readdirSync(dirname(file)).some((n) => n.includes('.backup-v'))).toBe(false)
    } finally {
      db.close()
    }
  })

  it.each([
    { grantId: 'queued-later', state: 'running', steps: [{ id: 'server', state: 'running' }] },
    { grantId: 'installed', state: 'done', steps: [{ id: 'server', state: 'done' }] },
    { grantId: undefined, state: 'running', steps: [{ id: 'machines', state: 'running' }] },
  ])('does not rewrite an unrelated or completed update on disk refusal: %j', (details) => {
    const file = tmpDbFile('unrelated.db')
    const db = openDatabase(file)
    try {
      runDrizzleMigrations(db, [A])
      db.exec(
        'CREATE TABLE operations (id TEXT PRIMARY KEY, kind TEXT, exclusion_group TEXT, state TEXT, created_at INTEGER, updated_at INTEGER, finished_at INTEGER, payload TEXT)',
      )
      const payload = JSON.stringify({
        id: 'op_update',
        kind: 'update',
        state: details.state,
        details: { coordinatorSnapshotGrantId: details.grantId },
        steps: details.steps,
      })
      db.prepare(
        "INSERT INTO operations VALUES ('op_update', 'update', 'lifecycle', ?, 1, 2, NULL, ?)",
      ).run(details.state, payload)
      expect(() =>
        runDrizzleMigrations(db, [A, B], {
          dbPath: file,
          freeBytes: () => 0,
          update: { grantId: 'installed', runtimeDir: join(dirname(file), 'runtime') },
        }),
      ).toThrow(/not enough free disk space/)
      expect(db.prepare('SELECT payload FROM operations').get()).toEqual({ payload })
    } finally {
      db.close()
    }
  })
})

describe('per-grant migration execution receipts', () => {
  async function updateFixture() {
    const dbPath = tmpDbFile('podium.db')
    const runtimeDir = join(dirname(dbPath), 'runtime')
    const executor = new MachineUpdateExecutor({
      runtimeDir,
      adapter: {
        runningVersion: () => '1.0.0',
        prepare: async () => ({ digest: 'new', releaseHadMigrations: true }),
        activate: async () => {},
        restart: async () => 'handover-pending',
        discard: async () => {},
      },
      report: () => {},
    })
    await executor.accept({
      type: 'updateGrant',
      grantId: 'server-update',
      issuedAt: 1,
      target: { version: '2.0.0', critical: false, artifacts: {} },
    })
    return { dbPath, runtimeDir, executor, update: { runtimeDir, grantId: 'server-update' } }
  }

  it('records only this run, and the parent refuses with the applied ID', async () => {
    const { dbPath, runtimeDir, executor, update } = await updateFixture()
    const db = openDatabase(dbPath)
    try {
      runDrizzleMigrations(db, [A])
      runDrizzleMigrations(db, [A, B], { dbPath, update })
      const entries = [{ id: B.name, appliedAt: expect.any(Number) }]
      expect(executor.snapshot()?.appliedMigrations).toEqual(entries)
      runDrizzleMigrations(db, [A, B], { dbPath, update })
      const appliedMigrations = readMachineUpdateJournal(runtimeDir)?.appliedMigrations
      expect(appliedMigrations).toEqual(entries)
      const decision = rollbackDecision({
        crashLoop: true,
        oldBundlePresent: true,
        appliedMigrations,
      })
      expect(decision).toEqual({ action: 'unavailable', why: expect.stringContaining(B.name) })
    } finally {
      db.close()
    }
  })

  it('a failed transaction records nothing and leaves rollback available', async () => {
    const { dbPath, runtimeDir, update } = await updateFixture()
    const db = openDatabase(dbPath)
    try {
      expect(() =>
        runDrizzleMigrations(db, [A, { ...B, sql: 'INVALID SQL' }], { dbPath, update }),
      ).toThrow()
      expect(appliedDrizzleNames(db)).toEqual(new Set())
      const appliedMigrations = readMachineUpdateJournal(runtimeDir)?.appliedMigrations
      expect(appliedMigrations).toEqual([])
      expect(
        rollbackDecision({ crashLoop: true, oldBundlePresent: true, appliedMigrations }),
      ).toEqual({ action: 'rollback' })
    } finally {
      db.close()
    }
  })

  it('publishes committed IDs even if post-migration boot work throws', async () => {
    const { dbPath, runtimeDir, update } = await updateFixture()
    const db = openDatabase(dbPath)
    const migration = { name: '20260917185720_session-delegation-record', sql: A.sql }
    try {
      // The post-migration diagnostic needs sessions; this synthetic DB lacks it.
      expect(() => runDrizzleMigrations(db, [migration], { dbPath, update })).toThrow()
      expect(appliedDrizzleNames(db)).toEqual(new Set([migration.name]))
      expect(readMachineUpdateJournal(runtimeDir)?.appliedMigrations).toEqual([
        { id: migration.name, appliedAt: expect.any(Number) },
      ])
    } finally {
      db.close()
    }
  })

  it.each([
    false,
    true,
  ])('recovers actual commit state after interrupted receipt publication (committed=%s)', async (committed) => {
    const { dbPath, runtimeDir, update } = await updateFixture()
    const db = openDatabase(dbPath)
    try {
      // Simulate death after intent, either before SQL or after SQLite committed.
      beginMachineUpdateMigrations(runtimeDir, update.grantId, dbPath, [A.name], 123)
      if (committed) runDrizzleMigrations(db, [A])
    } finally {
      db.close()
    }
    expect(readAppliedUpdateMigrations(runtimeDir, update.grantId)).toEqual(
      committed ? [{ id: A.name, appliedAt: 123 }] : [],
    )
  })

  it('the server records against its inherited installed grant, not a later queued update', async () => {
    const { dbPath, runtimeDir } = await updateFixture()
    vi.stubEnv('PODIUM_STATE_DIR', dirname(dbPath))
    vi.stubEnv(MACHINE_UPDATE_GRANT_ENV, 'installed-grant')
    const db = openDatabase(dbPath)
    try {
      const applied = await migrateStoreConnection(db, dbPath)
      expect(applied.length).toBeGreaterThan(0)
      expect(
        readAppliedUpdateMigrations(runtimeDir, 'installed-grant').map((entry) => entry.id),
      ).toEqual(applied)
      expect(readMachineUpdateJournal(runtimeDir)?.appliedMigrations).toEqual([])
    } finally {
      db.close()
    }
  })

  it('the production store boot discovers the current grant and records its migrations', async () => {
    const { dbPath, runtimeDir } = await updateFixture()
    vi.stubEnv('PODIUM_STATE_DIR', dirname(dbPath))
    const db = openDatabase(dbPath)
    try {
      const applied = await migrateStoreConnection(db, dbPath)
      expect(applied.length).toBeGreaterThan(0)
      expect(
        readMachineUpdateJournal(runtimeDir)?.appliedMigrations.map((entry) => entry.id),
      ).toEqual(applied)
      expect(await migrateStoreConnection(db, dbPath)).toEqual([])
      expect(
        readMachineUpdateJournal(runtimeDir)?.appliedMigrations.map((entry) => entry.id),
      ).toEqual(applied)
    } finally {
      db.close()
    }
  })
})
