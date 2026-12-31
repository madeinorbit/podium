import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, readlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { asMachineId } from '@podium/model'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { SessionRegistry } from '../live/relay'
import { SessionStore } from '../store'
import { probeStatements, type StatementProbeHolder } from '../store/executor'
import { CAPTURE_TRIGGER_PREFIX, captureTriggerStatements } from '../sync/capture-triggers'
import { openTestStore } from '../test-support/open-test-store'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { latestAppliedMigration, runDrizzleMigrations } from './index'
import { migrateStoreConnection, withMigrationForeignKeysDisabled } from './store-lifecycle'

const rebuild = [
  {
    name: '20990101000000_rebuild',
    sql: [
      'PRAGMA foreign_keys = OFF;',
      'CREATE TABLE new_parent (id INTEGER PRIMARY KEY);',
      'INSERT INTO new_parent SELECT * FROM parent;',
      'DROP TABLE parent;',
      'ALTER TABLE new_parent RENAME TO parent;',
      'PRAGMA foreign_keys = ON;',
    ].join('\n--> statement-breakpoint\n'),
  },
]

function fixture() {
  const db = openDatabase(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('CREATE TABLE parent (id INTEGER PRIMARY KEY)')
  db.exec('CREATE TABLE child (parent_id INTEGER REFERENCES parent(id))')
  db.exec('INSERT INTO parent VALUES (1)')
  db.exec('INSERT INTO child VALUES (1)')
  return db
}

function engineRefusal(run: () => unknown): () => unknown {
  return () => {
    try {
      return run()
    } catch (error) {
      let cause: unknown = error
      while (cause instanceof Error && cause.cause !== undefined) cause = cause.cause
      throw cause
    }
  }
}

describe('migration connection bracket', () => {
  it('refuses a rebuild with enforcement on despite OFF inside drizzle transaction', () => {
    const db = fixture()
    try {
      expect(
        engineRefusal(() => runDrizzleMigrations(db, rebuild, { skipSchemaRepair: true })),
      ).toThrow(/FOREIGN KEY constraint failed/)
      expect(db.prepare('SELECT * FROM child').all()).toEqual([{ parent_id: 1 }])
      expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    } finally {
      db.close()
    }
  })

  it('preserves children when the bracket and migrator share the connection', () => {
    const db = fixture()
    try {
      withMigrationForeignKeysDisabled(db, () =>
        runDrizzleMigrations(db, rebuild, { skipSchemaRepair: true }),
      )
      expect(db.prepare('SELECT * FROM child').all()).toEqual([{ parent_id: 1 }])
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
      expect(() => db.exec('INSERT INTO child VALUES (2)')).toThrow(/FOREIGN KEY constraint failed/)
    } finally {
      db.close()
    }
  })

  it('a bracket on another connection does not protect the rebuild', () => {
    const db = fixture()
    const wrong = fixture()
    try {
      expect(
        engineRefusal(() =>
          withMigrationForeignKeysDisabled(wrong, () =>
            runDrizzleMigrations(db, rebuild, { skipSchemaRepair: true }),
          ),
        ),
      ).toThrow(/FOREIGN KEY constraint failed/)
      expect(wrong.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    } finally {
      db.close()
      wrong.close()
    }
  })
})


// A page first written inside a savepoint is copied to the sub-journal, which
// spills to a temp file past 64 KiB [POD-6232]. The file is unlinked as it is
// created, so it shows only as an open descriptor named etilqs_… (deleted).
// The bare connection is the control: the same write must spill there.
describe.skipIf(process.platform !== 'linux')('temp store: memory for traffic, file for migrations and maintenance', () => {
  const cleanup: (() => void | Promise<void>)[] = []
  afterEach(async () => {
    for (const step of cleanup.splice(0).reverse()) await step()
  })

  function scratchPath(): string {
    const dir = mkdtempSync(join(tmpdir(), 'podium-store-lifecycle-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    return join(dir, 'podium.db')
  }

  async function fileStore(): Promise<{ store: SessionStore; database: SqlDatabase }> {
    const store = await openTestStore(scratchPath())
    cleanup.push(() => store.close())
    return { store, database: (store as unknown as { db: SqlDatabase }).db }
  }

  const tempStore = (db: SqlDatabase) => (db.prepare('PRAGMA temp_store').get() as { temp_store: number }).temp_store

  /** Rewrite about 64 committed pages inside a savepoint; the temp files open meanwhile. */
  function tempFilesDuringSavepointWrite(db: SqlDatabase): string[] {
    db.exec('CREATE TABLE spill_rows (id INTEGER PRIMARY KEY, body TEXT NOT NULL)')
    db.exec('BEGIN')
    for (let id = 0; id < 256; id++) db.prepare('INSERT INTO spill_rows VALUES (?, ?)').run(id, 'x'.repeat(900))
    db.exec('COMMIT')
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec('SAVEPOINT outer_write')
      db.exec("UPDATE spill_rows SET body = body || 'y'")
      return readdirSync('/proc/self/fd').flatMap((fd) => {
        try {
          const target = readlinkSync(`/proc/self/fd/${fd}`)
          return target.includes('etilqs_') && target.endsWith('(deleted)') ? [target] : []
        } catch {
          return []
        }
      })
    } finally {
      db.exec('ROLLBACK')
    }
  }

  it('a migration connection keeps temp files on disk, so a large savepoint journal spills', async () => {
    const db = openDatabase(scratchPath())
    try {
      await migrateStoreConnection(db, ':memory:')
      expect(tempStore(db)).toBe(0)
      expect(tempFilesDuringSavepointWrite(db)).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('a store open for traffic keeps the savepoint journal in memory', async () => {
    const { database } = await fileStore()
    expect(tempStore(database)).toBe(2)
    expect(tempFilesDuringSavepointWrite(database)).toEqual([])
  })

  it('the periodic statistics refresh runs with temp files on disk, then traffic resumes in memory', async () => {
    const { store, database } = await fileStore()
    const during: number[] = []
    cleanup.push(
      probeStatements(store as unknown as StatementProbeHolder, (observation) => {
        if (observation.sql === 'PRAGMA optimize') during.push(tempStore(database))
      }),
    )
    await store.refreshPlannerStatistics('periodic')
    expect(during).toEqual([1])
    expect(tempStore(database)).toBe(2)
  })
})

// A server that a half-finished move paused opens its store with `queryOnly`, also right after an
// update: its database is the one the older build left, change capture triggers included (POD-9233).
describe('the start while the stopped server still closes the file (POD-9632)', () => {
  it('waits for the file instead of failing with "database is locked"', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-start-locked-'))
    const path = join(dir, 'podium.db')
    const seed = openDatabase(path)
    seed.exec('PRAGMA journal_mode = WAL')
    seed.exec('CREATE TABLE seeded (x)')
    seed.close()
    // The last connection of the old release, as it is while it closes: it holds the whole file.
    const holder = spawn(
      'bun',
      [
        '-e',
        `const db = new (require('bun:sqlite').Database)(process.argv[1])
         db.exec('PRAGMA locking_mode = EXCLUSIVE'); db.exec('BEGIN EXCLUSIVE'); db.exec('COMMIT')
         console.log('held'); setTimeout(() => db.close(), 700)`,
        path,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    )
    const exited = new Promise((resolve) => holder.once('exit', resolve))
    try {
      const held = new Promise((resolve) => holder.stdout.once('data', () => resolve('held')))
      expect(await Promise.race([held, exited])).toBe('held')
      const probe = openDatabase(path)
      expect(() => probe.exec('SELECT count(*) FROM seeded')).toThrow(/database is locked/)
      probe.close()
      const store = await SessionStore.open(path)
      await store.close()
    } finally {
      holder.kill('SIGKILL')
      await exited
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('the start of a paused server after an update', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const HOST = { id: asMachineId('paused-host') }
  const DROP = DRIZZLE_MIGRATIONS.findIndex((m) => m.name.endsWith('_drop-server-terminal-proof'))
  const OLD_TRIGGER = `${CAPTURE_TRIGGER_PREFIX}session__99__u`

  /** What an older build's server leaves: its schema, a row, and a trigger of its capture. */
  function olderDatabase(): { path: string; options: { vaultKeyFile: string } } {
    const dir = mkdtempSync(join(tmpdir(), 'podium-paused-update-'))
    dirs.push(dir)
    const path = join(dir, 'podium.db')
    const db = openDatabase(path)
    try {
      db.exec('PRAGMA journal_mode = WAL')
      withMigrationForeignKeysDisabled(db, () =>
        runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, DROP)),
      )
      db.prepare(
        `INSERT INTO session_observation_checkpoints (session_id, schema_version, provider,
           provider_session_id, binding_version, observation_generation, checkpoint_json,
           updated_at, workspace_id)
         VALUES ('s-kept', 1, 'codex', 'thread-1', 3, 9, '{}', '2026-12-03T00:00:00.000Z', ?)`,
      ).run(SELF_HOSTED_WORKSPACE_ID)
      db.exec(
        `CREATE TRIGGER "${OLD_TRIGGER}" AFTER UPDATE ON session_observation_checkpoints
         FOR EACH ROW WHEN OLD.checkpoint_json IS NOT NEW.checkpoint_json
         BEGIN INSERT INTO sync_capture (kind, source, op, old_key, new_key)
           VALUES ('session', 99, 'u', json_array(OLD.session_id), json_array(NEW.session_id)); END`,
      )
    } finally {
      db.close()
    }
    return { path, options: { vaultKeyFile: join(dir, 'vault.key') } }
  }

  function facts(path: string) {
    const db = openDatabase(path, { readOnly: true })
    try {
      return {
        head: latestAppliedMigration(db),
        triggers: (
          db
            .prepare(
              `SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE '${CAPTURE_TRIGGER_PREFIX}%'`,
            )
            .all() as { sql: string }[]
        )
          .map((row) => row.sql)
          .sort(),
        kept: db.prepare('SELECT session_id FROM session_observation_checkpoints').all(),
      }
    } finally {
      db.close()
    }
  }

  const upToDate = {
    head: DRIZZLE_MIGRATIONS.at(-1)?.name,
    triggers: captureTriggerStatements().sort(),
    kept: [{ session_id: 's-kept' }],
  }

  it('migrates and leaves this build’s change capture on, so its machine child can open the file', async () => {
    const { path, options } = olderDatabase()
    const paused = await SessionStore.open(path, HOST, { ...options, queryOnly: true })
    try {
      expect(facts(path)).toEqual(upToDate)
      // The capture has no log to drain into here: a write of a synced row cannot commit.
      await expect(paused.repos.addRepo('/home/u/a', HOST.id)).rejects.toThrow()
      expect(await paused.repos.listRepoPaths()).toEqual([])
      const child = await SessionStore.open(path, HOST, {
        ...options,
        queryOnly: true,
        secondWriter: true,
      })
      expect(await child.repos.listRepoPaths()).toEqual([])
      await child.close()
    } finally {
      await paused.close()
    }
  })

  it('serves again with its data once the move is undone, however often it started paused', async () => {
    const { path, options } = olderDatabase()
    for (let start = 0; start < 2; start++) {
      await (await SessionStore.open(path, HOST, { ...options, queryOnly: true })).close()
    }
    const store = await SessionStore.open(path, HOST, options)
    // The registry reads the change log, as a server does: a write drains its capture into it.
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'resumed' })
    try {
      expect(facts(path)).toEqual(upToDate)
      await store.repos.addRepo('/home/u/a', HOST.id)
      expect(await store.repos.listRepoPaths()).toEqual(['/home/u/a'])
    } finally {
      await registry.dispose()
      await store.close()
    }
  })
})
