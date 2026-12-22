/**
 * WHAT OPENING THE DAEMON DATABASE DOES TO ITS CHAIN (POD-7691).
 *
 * The server's runner (`apps/server/src/migrations/index.ts`) is the model, and its tests the
 * pattern: the downgrade refusal (a database written by a newer daemon is refused unchanged),
 * the out-of-order rule (`out-of-order-rebuild.test.ts`: warn, then apply in name order), the
 * hook before migrating, a restart with nothing pending, the one start-up line and the slow
 * warning, and the read-only reader other programs use.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addSink, type LogRecord } from '@podium/logger'
import { acquireStateRootLock, type InstanceGuardHandle } from '@podium/runtime/instance-guard'
import {
  MIGRATION_NAME_ALIASES,
  readDaemonAppliedMigrations,
} from '@podium/runtime/migration-ledger'
import { openDatabase } from '@podium/runtime/sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type BeforeDaemonMigration,
  checkDaemonDatabaseIntegrity,
  type DaemonDatabase,
  DaemonDatabaseOpenError,
  daemonDatabaseIdentity,
  daemonDatabasePath,
  isNewerDaemonDatabase,
  NewerDaemonDatabaseError,
  type OpenDaemonDatabaseOptions,
  openDaemonDatabase,
  openDaemonDatabaseAtStart,
  SLOW_MIGRATION_MS,
} from '.'
import { connectionOf } from './connection'
import { DAEMON_MIGRATIONS } from './drizzle-manifest.generated'
import { type DaemonMigration, planDaemonMigrations } from './migrate'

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
    stateDir: tempDir('daemon-mig-state-'),
    instanceUuid: randomUUID(),
  })
  cleanups.push(() => guard.release())
  return guard
}

type Extra = Omit<OpenDaemonDatabaseOptions, 'dir' | 'guard'>

function open(dir: string, extra: Extra = {}): DaemonDatabase {
  const db = openDaemonDatabase({ dir, guard: heldGuard(), ...extra })
  cleanups.push(() => db.close())
  return db
}

/** Open, then close: the database as a stopped daemon leaves it. */
function openAndClose(dir: string, extra: Extra = {}): void {
  openDaemonDatabase({ dir, guard: heldGuard(), ...extra }).close()
}

function openError(dir: string, extra: Extra = {}): DaemonDatabaseOpenError {
  try {
    open(dir, extra)
  } catch (error) {
    expect(error).toBeInstanceOf(DaemonDatabaseOpenError)
    return error as DaemonDatabaseOpenError
  }
  throw new Error('the open was expected to fail')
}

/** A migration that sorts after every real one. */
function later(name: string, table: string): DaemonMigration {
  return { name, sql: `CREATE TABLE \`${table}\` (\`id\` text PRIMARY KEY);\n` }
}

const STEP_B = later('29990101000000_step-b', 'step_b')
const STEP_C = later('29990102000000_step-c', 'step_c')
const BASE = DAEMON_MIGRATIONS

/**
 * The database's content: the file and its write-ahead log, name → bytes. The `-shm` file is
 * left out: it is SQLite's shared-memory index of the log, which every connection rewrites (its
 * read marks and salts) and which holds no data.
 */
function files(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of readdirSync(dir).sort()) {
    if (name === 'daemon.db' || name === 'daemon.db-wal')
      out[name] = readFileSync(join(dir, name)).toString('base64')
  }
  return out
}

function tables(dir: string): string[] {
  const db = openDatabase(daemonDatabasePath(dir), { readOnly: true })
  try {
    return (
      db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as {
        name: string
      }[]
    ).map((t) => t.name)
  } finally {
    db.close()
  }
}

function captureLogs(): LogRecord[] {
  const records: LogRecord[] = []
  const dispose = addSink({ name: 'daemon-db-test', write: (record) => records.push(record) })
  cleanups.push(dispose)
  return records
}

const dbLines = (records: LogRecord[]) => records.filter((r) => r.ns === 'daemon:db')

describe('the downgrade refusal', () => {
  it('refuses a database whose ledger names a migration this build lacks, and changes nothing', () => {
    const dir = tempDir('daemon-mig-')
    // A newer daemon wrote this: its chain had one more migration.
    openAndClose(dir, { migrations: [...BASE, STEP_B] })
    const before = files(dir)

    const error = openError(dir, { daemonVersion: '0.9.0-test' })
    expect(error.cause).toBeInstanceOf(NewerDaemonDatabaseError)
    expect((error.cause as NewerDaemonDatabaseError).migration).toBe(STEP_B.name)
    // The file, the first unknown migration, the running version, and what to do.
    expect(error.message).toContain(daemonDatabasePath(dir))
    expect(error.message).toContain(`'${STEP_B.name}'`)
    expect(error.message).toContain('daemon 0.9.0-test')
    expect(error.message).toMatch(/Install that newer daemon again/)
    expect(error.message).toMatch(/was not changed/)

    expect(files(dir)).toEqual(before)
    expect(readDaemonAppliedMigrations(daemonDatabasePath(dir))).toEqual([
      ...BASE.map((m) => m.name),
      STEP_B.name,
    ])
  })

  it('names the FIRST unknown migration in ledger order', () => {
    const dir = tempDir('daemon-mig-')
    openAndClose(dir, { migrations: [...BASE, STEP_B, STEP_C] })
    const error = openError(dir)
    expect((error.cause as NewerDaemonDatabaseError).migration).toBe(STEP_B.name)
  })

  it('names PODIUM_APP_VERSION, else dev, when the caller passes no version', () => {
    const dir = tempDir('daemon-mig-')
    openAndClose(dir, { migrations: [...BASE, STEP_B] })
    const previous = process.env.PODIUM_APP_VERSION
    try {
      delete process.env.PODIUM_APP_VERSION
      expect(openError(dir).message).toContain('daemon dev ')
      process.env.PODIUM_APP_VERSION = '1.2.3-env'
      expect(openError(dir).message).toContain('daemon 1.2.3-env ')
    } finally {
      if (previous === undefined) delete process.env.PODIUM_APP_VERSION
      else process.env.PODIUM_APP_VERSION = previous
    }
  })

  it('stops the daemon at start-up', () => {
    const dir = tempDir('daemon-mig-')
    openAndClose(dir, { migrations: [...BASE, STEP_B] })
    expect(() =>
      openDaemonDatabaseAtStart({
        dir,
        guard: heldGuard(),
        daemonVersion: '0.9.0-test',
      }),
    ).toThrow(/daemon 0\.9\.0-test does not define/)
    // What the process ends with 78 for, and not with a retry.
    expect(isNewerDaemonDatabase(openError(dir))).toBe(true)
    expect(isNewerDaemonDatabase(new Error('no space left'))).toBe(false)
  })

  it('compares names through the shared alias map: an alias of a defined migration is known', () => {
    const [[alias, canonical]] = [...MIGRATION_NAME_ALIASES] as [[string, string]]
    const chain = [{ name: canonical, sql: '' }]
    expect(planDaemonMigrations([alias], chain, 't').pending).toEqual([])
    // Without its canonical migration the alias stays unknown, as on the server.
    expect(() => planDaemonMigrations([alias], [], 't')).toThrow(NewerDaemonDatabaseError)
  })
})

describe('beforeMigrate', () => {
  it('is told what is pending, before any of it is applied', () => {
    const dir = tempDir('daemon-mig-')
    openAndClose(dir)
    const seen: { migration: BeforeDaemonMigration; ledgerThen: string[] | undefined }[] = []
    open(dir, {
      migrations: [...BASE, STEP_C, STEP_B],
      beforeMigrate: (migration) =>
        seen.push({ migration, ledgerThen: readDaemonAppliedMigrations(migration.path) }),
    })
    expect(seen).toEqual([
      {
        migration: {
          path: daemonDatabasePath(dir),
          pending: [STEP_B.name, STEP_C.name],
          applied: BASE.map((m) => m.name),
          checkpoint: expect.any(Function),
        },
        ledgerThen: BASE.map((m) => m.name),
      },
    ])
  })

  it('is called for a database being created, with nothing applied', () => {
    const dir = tempDir('daemon-mig-')
    const seen: BeforeDaemonMigration[] = []
    open(dir, { beforeMigrate: (m) => seen.push(m) })
    expect(seen).toEqual([
      {
        path: daemonDatabasePath(dir),
        pending: BASE.map((m) => m.name),
        applied: [],
        checkpoint: expect.any(Function),
      },
    ])
  })

  it('a throwing callback applies nothing and fails the open with its error', () => {
    const dir = tempDir('daemon-mig-')
    openAndClose(dir)
    const before = files(dir)
    const refusal = new Error('no room for the snapshot')
    const error = openError(dir, {
      migrations: [...BASE, STEP_B],
      beforeMigrate: () => {
        throw refusal
      },
    })
    expect(error.cause).toBe(refusal)
    expect(error.message).toContain('no room for the snapshot')
    expect(readDaemonAppliedMigrations(daemonDatabasePath(dir))).toEqual(BASE.map((m) => m.name))
    expect(tables(dir)).not.toContain('step_b')
    expect(files(dir)).toEqual(before)

    // The next open, without the obstacle, applies it.
    open(dir, { migrations: [...BASE, STEP_B] })
    expect(tables(dir)).toContain('step_b')
  })

  it('a callback that returns a promise is refused before anything is applied', () => {
    const dir = tempDir('daemon-mig-')
    openAndClose(dir)
    const error = openError(dir, {
      migrations: [...BASE, STEP_B],
      beforeMigrate: (() => Promise.resolve()) as unknown as () => void,
    })
    expect(error.message).toMatch(/beforeMigrate must be synchronous/)
    expect(readDaemonAppliedMigrations(daemonDatabasePath(dir))).toEqual(BASE.map((m) => m.name))
  })
})

describe('a restart with nothing pending', () => {
  it('does nothing: no hook, no ledger write, not one byte changed', () => {
    const dir = tempDir('daemon-mig-')
    openAndClose(dir)
    const before = files(dir)
    const records = captureLogs()
    let called = 0
    openAndClose(dir, {
      beforeMigrate: () => {
        called += 1
      },
    })
    expect(called).toBe(0)
    expect(files(dir)).toEqual(before)
    expect(dbLines(records).map((r) => [r.level, r.msg, r.applied])).toEqual([
      ['info', 'daemon database migrations', []],
    ])
  })
})

describe('the out-of-order rule (the server rule: warn, then apply in name order)', () => {
  it('applies a migration that sorts before one already applied, and names it first', () => {
    const dir = tempDir('daemon-mig-')
    // Branch C landed first; branch B, with an earlier timestamp, lands after it.
    openAndClose(dir, { migrations: [...BASE, STEP_C] })
    const records = captureLogs()
    const seen: BeforeDaemonMigration[] = []
    const db = open(dir, {
      migrations: [...BASE, STEP_B, STEP_C],
      beforeMigrate: (m) => seen.push(m),
    })
    const warning = dbLines(records).find((r) => r.level === 'warn')
    expect(warning?.migrations).toEqual([STEP_B.name])
    expect(seen.map((m) => m.pending)).toEqual([[STEP_B.name]])
    expect(readDaemonAppliedMigrations(db.path)).toEqual([
      ...BASE.map((m) => m.name),
      STEP_C.name,
      STEP_B.name,
    ])
    expect(tables(dir)).toEqual(expect.arrayContaining(['step_b', 'step_c']))
    expect(checkDaemonDatabaseIntegrity(db)).toEqual([])
  })

  it('stays silent on an ordinary forward step', () => {
    const dir = tempDir('daemon-mig-')
    openAndClose(dir)
    const records = captureLogs()
    open(dir, { migrations: [...BASE, STEP_B] })
    expect(dbLines(records).filter((r) => r.level === 'warn')).toEqual([])
  })
})

describe('the start-up line', () => {
  it('says what was applied and how long it took, and warns above the limit', () => {
    const dir = tempDir('daemon-mig-')
    openAndClose(dir)
    const records = captureLogs()
    const times = [1_000, 1_000 + SLOW_MIGRATION_MS + 500]
    open(dir, { migrations: [...BASE, STEP_B], clock: () => times.shift() ?? 0 })
    const lines = dbLines(records)
    expect(lines.map((r) => [r.level, r.msg])).toEqual([
      ['info', 'daemon database migrations'],
      ['warn', expect.stringMatching(/slow/)],
    ])
    expect(lines[0]).toMatchObject({ applied: [STEP_B.name], ms: SLOW_MIGRATION_MS + 500 })
  })

  it('does not warn at or under the limit', () => {
    const dir = tempDir('daemon-mig-')
    const records = captureLogs()
    const times = [0, SLOW_MIGRATION_MS]
    open(dir, { clock: () => times.shift() ?? 0 })
    expect(dbLines(records).map((r) => r.level)).toEqual(['info'])
  })
})

describe('readDaemonAppliedMigrations', () => {
  it('answers "no database" for a directory without one and creates nothing', () => {
    const dir = tempDir('daemon-mig-')
    expect(readDaemonAppliedMigrations(daemonDatabasePath(dir))).toBeUndefined()
    expect(readdirSync(dir)).toEqual([])
  })

  it('reads the ledger while the daemon holds the database open, without blocking it', () => {
    const dir = tempDir('daemon-mig-')
    const db = open(dir, { migrations: [...BASE, STEP_B] })
    expect(readDaemonAppliedMigrations(db.path)).toEqual([...BASE.map((m) => m.name), STEP_B.name])
    // The daemon still writes, inside a transaction, while a reader has just read.
    db.transaction(() => {
      expect(readDaemonAppliedMigrations(db.path)).toHaveLength(BASE.length + 1)
      connectionOf(db).sql.exec(`INSERT INTO step_b (id) VALUES ('x')`)
    })
    expect(daemonDatabaseIdentity(db).databaseId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('reads a stopped daemon’s database', () => {
    const dir = tempDir('daemon-mig-')
    openAndClose(dir)
    expect(readDaemonAppliedMigrations(daemonDatabasePath(dir))).toEqual(BASE.map((m) => m.name))
    expect(existsSync(daemonDatabasePath(dir))).toBe(true)
  })
})

describe('the update path of POD-8002', () => {
  const DROP = '20261209070943_drop-unsendable-metadata-events'

  it('deletes the waiting runtime events of title, model and colour metadata, and keeps the rest', () => {
    const dir = tempDir('daemon-mig-8002-')
    const before = BASE.filter((m) => m.name !== DROP)
    expect(before).toHaveLength(BASE.length - 1)
    const db = openDaemonDatabase({ dir, guard: heldGuard(), migrations: before })
    const event = (deliveryId: string, change: Record<string, unknown>) =>
      JSON.stringify({
        type: 'runtimeEvent',
        sessionId: 's',
        deliveryId,
        event: { t: 'metadata', change },
      })
    const insert = connectionOf(db).sql.prepare(
      'INSERT INTO reports (delivery_id, type, body, enqueued_at) VALUES (?, ?, ?, 0)',
    )
    insert.run(
      'title',
      'runtimeEvent',
      event('title', { kind: 'title', source: 'osc', title: 't' }),
    )
    insert.run(
      'model',
      'runtimeEvent',
      event('model', { kind: 'model', source: 'native', model: 'm' }),
    )
    insert.run(
      'color',
      'runtimeEvent',
      event('color', { kind: 'color', source: 'transcript', color: 'b' }),
    )
    insert.run(
      'context',
      'runtimeEvent',
      event('context', { kind: 'context', source: 'transcript', percent: 1 }),
    )
    insert.run(
      'item',
      'runtimeEvent',
      JSON.stringify({
        type: 'runtimeEvent',
        sessionId: 's',
        deliveryId: 'item',
        event: { t: 'item' },
      }),
    )
    insert.run(
      'other',
      'sessionTitle',
      JSON.stringify({ event: { t: 'metadata', change: { kind: 'title' } } }),
    )
    db.close()

    const updated = open(dir)
    const left = (
      connectionOf(updated)
        .sql.prepare('SELECT delivery_id FROM reports ORDER BY delivery_id')
        .all() as {
        delivery_id: string
      }[]
    ).map((row) => row.delivery_id)
    expect(left).toEqual(['context', 'item', 'other'])
  })
})

describe('the update path of POD-9055', () => {
  const DROP = '20261218064227_drop-transcript-reset-events'

  it('deletes the waiting transcript resets, and keeps every other event and report', () => {
    const dir = tempDir('daemon-mig-9055-')
    const before = BASE.filter((m) => m.name !== DROP)
    expect(before).toHaveLength(BASE.length - 1)
    const db = openDaemonDatabase({ dir, guard: heldGuard(), migrations: before })
    const event = (deliveryId: string, body: Record<string, unknown>) =>
      JSON.stringify({ type: 'runtimeEvent', sessionId: 's', deliveryId, event: body })
    const insert = connectionOf(db).sql.prepare(
      'INSERT INTO reports (delivery_id, type, body, enqueued_at) VALUES (?, ?, ?, 0)',
    )
    insert.run('reset', 'runtimeEvent', event('reset', { t: 'transcript-reset', items: [] }))
    insert.run('item', 'runtimeEvent', event('item', { t: 'item' }))
    insert.run('turn', 'runtimeEvent', event('turn', { t: 'turn' }))
    insert.run('other', 'sessionTitle', JSON.stringify({ event: { t: 'transcript-reset' } }))
    db.close()

    const updated = open(dir)
    const left = (
      connectionOf(updated)
        .sql.prepare('SELECT delivery_id FROM reports ORDER BY delivery_id')
        .all() as { delivery_id: string }[]
    ).map((row) => row.delivery_id)
    expect(left).toEqual(['item', 'other', 'turn'])
  })
})
