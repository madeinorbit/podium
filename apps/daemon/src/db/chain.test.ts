/**
 * THE DAEMON DATABASE'S CHAIN, HELD TO THE SERVER'S STANDARD (POD-7691).
 *
 * Modelled on the server's `convergence.test.ts`, `integrity.test.ts` and its upgrade fixtures
 * (`pre-migrated-fixture.test.ts`, `customer-upgrade-fixture.test.ts`):
 *
 * - CONVERGENCE: a database built by the whole chain has the schema `schema.ts` describes. The
 *   other side is not a hand-written list: drizzle-kit generates the schema file into an empty
 *   chain, exactly as it wrote the baseline, and the two databases are compared table by table
 *   (columns, keys, indexes, foreign keys). A migration that does more or less than the schema
 *   says, or a schema change with no migration, fails here.
 * - INTEGRITY after migrating, on a fresh database and on the upgraded fixture.
 * - THE BASELINE FIXTURE: `fixtures/baseline-20261201181034.sql` is a database as the first
 *   daemon wrote it, ledger table included as that build's drizzle created it. Every later
 *   chain must open it, migrate it to the same schema as a fresh database, and keep its rows.
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireStateRootLock, type InstanceGuardHandle } from '@podium/runtime/instance-guard'
import { readDaemonAppliedMigrations } from '@podium/runtime/migration-ledger'
import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type BeforeDaemonMigration,
  checkDaemonDatabaseIntegrity,
  type DaemonDatabase,
  daemonDatabaseIdentity,
  daemonDatabasePath,
  openDaemonDatabase,
  readDaemonMeta,
} from '.'
import { connectionOf } from './connection'
import { DAEMON_MIGRATIONS } from './drizzle-manifest.generated'
import type { DaemonMigration } from './migrate'

const REPO = join(import.meta.dirname, '..', '..', '..', '..')
const FIXTURE = join(import.meta.dirname, 'fixtures', 'baseline-20261201181034.sql')
const BASELINE = '20261201181034_baseline'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function heldGuard(): InstanceGuardHandle {
  const guard = acquireStateRootLock({
    stateDir: tempDir('daemon-chain-state-'),
    instanceUuid: randomUUID(),
  })
  cleanups.push(() => guard.release())
  return guard
}

function open(
  dir: string,
  extra: {
    migrations?: readonly DaemonMigration[]
    beforeMigrate?: (m: BeforeDaemonMigration) => void
  } = {},
): DaemonDatabase {
  const db = openDaemonDatabase({ dir, guard: heldGuard(), ...extra })
  cleanups.push(() => db.close())
  return db
}

/** The fixture, loaded into `<dir>/daemon.db` the way a baseline daemon left it. */
function loadFixture(dir: string): void {
  mkdirSync(dir, { recursive: true })
  const db = openDatabase(daemonDatabasePath(dir))
  db.exec(readFileSync(FIXTURE, 'utf8'))
  db.close()
}

interface TableShape {
  columns: unknown[]
  indexes: unknown[]
  foreignKeys: unknown[]
}

/**
 * Every table's shape as SQLite reports it, ledger excluded. Columns are keyed by name rather
 * than position (ALTER TABLE appends; the schema file may declare the column elsewhere), and so
 * are an index's columns: `index_xinfo`'s `cid` is the column's position in its TABLE, which an
 * appended column moves for every index on a column declared after it (POD-8042). Index names
 * are SQLite's own for keys and drizzle's for declared indexes, both of which a chain and a
 * fresh build agree on.
 */
function schemaShape(db: SqlDatabase): Record<string, TableShape> {
  const tables = (
    db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
           AND name != '__drizzle_migrations' ORDER BY name`,
      )
      .all() as { name: string }[]
  ).map((t) => t.name)
  const shape: Record<string, TableShape> = {}
  for (const table of tables) {
    const columns = (
      db.prepare(`PRAGMA table_xinfo("${table}")`).all() as Record<string, unknown>[]
    )
      .map(({ cid: _cid, ...column }) => column)
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
    const indexes = (
      db.prepare(`PRAGMA index_list("${table}")`).all() as {
        name: string
        unique: number
        origin: string
        partial: number
      }[]
    )
      .map((index) => ({
        ...index,
        seq: undefined,
        columns: (
          db.prepare(`PRAGMA index_xinfo("${index.name}")`).all() as Record<string, unknown>[]
        )
          .filter((c) => c.key === 1)
          .map(({ cid: _cid, ...column }) => column),
        sql: (
          db
            .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`)
            .get(index.name) as { sql: string | null } | undefined
        )?.sql,
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
    const foreignKeys = (
      db.prepare(`PRAGMA foreign_key_list("${table}")`).all() as Record<string, unknown>[]
    ).map(({ id: _id, seq: _seq, ...fk }) => fk)
    shape[table] = { columns, indexes, foreignKeys }
  }
  return shape
}

/** The schema file, generated by drizzle-kit into an empty chain: its whole DDL. */
function schemaFileDdl(): string {
  const scratch = tempDir('daemon-schema-ddl-')
  const out = join(scratch, 'drizzle')
  const config = join(scratch, 'drizzle.schema-only.config.ts')
  // A plain object, as `scripts/audit-migration-drift.ts` writes its scratch config: a file
  // under the temp directory cannot resolve drizzle-kit as a module. Same schema and filters
  // as `drizzle.config.daemon.ts`, an empty `out`.
  writeFileSync(
    config,
    `export default {\n` +
      `  dialect: 'sqlite',\n` +
      `  schema: './apps/daemon/src/db/schema.ts',\n` +
      `  out: ${JSON.stringify(out)},\n` +
      `  tablesFilter: ['!sqlite_*', '!__drizzle_migrations'],\n` +
      `}\n`,
  )
  const run = spawnSync(
    join(REPO, 'node_modules', '.bin', 'drizzle-kit'),
    ['generate', `--config=${config}`, '--name=from-schema'],
    { cwd: REPO, encoding: 'utf8', timeout: 60_000 },
  )
  expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0)
  const folders = readdirSync(out)
  expect(folders).toHaveLength(1)
  return readFileSync(join(out, folders[0] as string, 'migration.sql'), 'utf8')
}

describe('the daemon chain converges on the schema file', () => {
  it('a database built by the whole chain has the schema drizzle-kit generates from schema.ts', () => {
    const chain = open(tempDir('daemon-chain-'))
    const fromChain = schemaShape(connectionOf(chain).sql)

    const fromSchema = openDatabase(':memory:')
    cleanups.push(() => fromSchema.close())
    for (const statement of schemaFileDdl().split('--> statement-breakpoint')) {
      if (statement.trim() !== '') fromSchema.exec(statement)
    }

    expect(Object.keys(fromChain).length).toBeGreaterThan(0)
    expect(fromChain).toEqual(schemaShape(fromSchema))
  }, 60_000)

  it('every migration is named by a UTC timestamp and the baseline comes first', () => {
    const names = DAEMON_MIGRATIONS.map((m) => m.name)
    expect(names[0]).toBe(BASELINE)
    expect([...names].sort((a, b) => a.localeCompare(b))).toEqual(names)
    for (const name of names) expect(name).toMatch(/^\d{14}_[a-z0-9-]+$/)
  })
})

describe('integrity after migrating', () => {
  it('a fresh database passes SQLite integrity and foreign key checks', () => {
    const db = open(tempDir('daemon-chain-'))
    expect(checkDaemonDatabaseIntegrity(db)).toEqual([])
    expect(connectionOf(db).sql.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(readDaemonAppliedMigrations(db.path)).toEqual(DAEMON_MIGRATIONS.map((m) => m.name))
  })
})

describe('the baseline fixture', () => {
  it('is the database the baseline daemon wrote: its ledger names the baseline only', () => {
    const dir = tempDir('daemon-fixture-')
    loadFixture(dir)
    expect(readDaemonAppliedMigrations(daemonDatabasePath(dir))).toEqual([BASELINE])
  })

  it('opens with the current chain, migrates to the fresh schema and keeps every row', () => {
    const dir = tempDir('daemon-fixture-')
    loadFixture(dir)
    const seen: BeforeDaemonMigration[] = []
    const db = open(dir, { beforeMigrate: (m) => seen.push(m) })

    const later = DAEMON_MIGRATIONS.map((m) => m.name).filter((name) => name !== BASELINE)
    // The hook runs exactly when this chain has migrations the baseline daemon did not.
    expect(seen).toEqual(
      later.length > 0
        ? [{ path: db.path, pending: later, applied: [BASELINE], checkpoint: expect.any(Function) }]
        : [],
    )
    expect(readDaemonAppliedMigrations(db.path)).toEqual(DAEMON_MIGRATIONS.map((m) => m.name))
    expect(daemonDatabaseIdentity(db)).toEqual({
      databaseId: 'd0d0d0d0-0000-4000-8000-000000000001',
      createdAt: 1_764_612_000_000,
    })
    expect(readDaemonMeta(db, 'fixture.note')).toMatch(/every later chain must keep it/)
    expect(checkDaemonDatabaseIntegrity(db)).toEqual([])
    expect(connectionOf(db).sql.prepare('PRAGMA foreign_key_check').all()).toEqual([])

    const fresh = open(tempDir('daemon-chain-'))
    expect(schemaShape(connectionOf(db).sql)).toEqual(schemaShape(connectionOf(fresh).sql))
  })

  it('also migrates through a later migration (a chain one step longer than today)', () => {
    // Today's chain is the baseline alone, so the test above applies nothing yet. This one
    // appends a migration to prove the fixture's ledger, written by the baseline build's
    // drizzle, takes a real step: the step the next author's migration will be.
    const dir = tempDir('daemon-fixture-')
    loadFixture(dir)
    const step: DaemonMigration = {
      name: '29990101000000_fixture-step',
      sql: 'CREATE TABLE `fixture_step` (`id` text PRIMARY KEY);\n--> statement-breakpoint\nALTER TABLE `daemon_meta` ADD `note` text;',
    }
    const seen: BeforeDaemonMigration[] = []
    const db = open(dir, {
      migrations: [...DAEMON_MIGRATIONS, step],
      beforeMigrate: (m) => seen.push(m),
    })
    expect(seen.at(-1)?.pending.at(-1)).toBe(step.name)
    expect(readDaemonAppliedMigrations(db.path)).toEqual([
      ...DAEMON_MIGRATIONS.map((m) => m.name),
      step.name,
    ])
    expect(daemonDatabaseIdentity(db).databaseId).toBe('d0d0d0d0-0000-4000-8000-000000000001')
    expect(checkDaemonDatabaseIntegrity(db)).toEqual([])
  })
})
