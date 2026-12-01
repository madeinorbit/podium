import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  acquireStateRootLock,
  defaultInstanceGuardIo,
  type InstanceGuardHandle,
} from '@podium/runtime/instance-guard'
import { afterEach, describe, expect, it } from 'vitest'
import {
  checkDaemonDatabaseIntegrity,
  DAEMON_DATABASE_FILE,
  type DaemonDatabase,
  DaemonDatabaseOpenError,
  DaemonTransactionAbortedError,
  daemonDatabaseEnabled,
  daemonDatabaseIdentity,
  daemonDatabasePath,
  openDaemonDatabase,
  openDaemonDatabaseAtStart,
  readDaemonMeta,
  writeDaemonMeta,
} from '.'
import { connectionOf } from './connection'
import { DAEMON_MIGRATIONS } from './drizzle-manifest.generated'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** The daemon's state-root guard, held by this test process. */
function heldGuard(): InstanceGuardHandle {
  const guard = acquireStateRootLock({
    stateDir: tempDir('daemon-db-state-'),
    instanceUuid: randomUUID(),
  })
  cleanups.push(() => guard.release())
  return guard
}

function open(dir: string, guard = heldGuard(), now?: () => number): DaemonDatabase {
  const db = openDaemonDatabase({ dir, guard, ...(now ? { now } : {}) })
  cleanups.push(() => db.close())
  return db
}

function ledger(db: DaemonDatabase): unknown[] {
  return connectionOf(db)
    .sql.prepare(
      'SELECT id, hash, created_at, name, applied_at FROM __drizzle_migrations ORDER BY id',
    )
    .all()
}

function metaRows(db: DaemonDatabase): unknown[] {
  return connectionOf(db).sql.prepare('SELECT * FROM daemon_meta ORDER BY key').all()
}

describe('openDaemonDatabase', () => {
  it('creates daemon.db with mode 0600, applies the baseline and writes its identity', () => {
    const dir = tempDir('daemon-db-')
    const db = open(dir, heldGuard(), () => 1_700_000_000_000)

    expect(db.path).toBe(join(dir, DAEMON_DATABASE_FILE))
    if (process.platform !== 'win32') {
      expect(statSync(db.path).mode & 0o777).toBe(0o600)
      // SQLite gives its side files the database file's mode.
      for (const side of readdirSync(dir).filter((name) => name.startsWith(DAEMON_DATABASE_FILE))) {
        expect(statSync(join(dir, side)).mode & 0o777, side).toBe(0o600)
      }
    }
    expect(ledger(db).map((row) => (row as { name: string }).name)).toEqual(
      DAEMON_MIGRATIONS.map((m) => m.name),
    )
    const identity = daemonDatabaseIdentity(db)
    expect(identity.createdAt).toBe(1_700_000_000_000)
    expect(identity.databaseId).toMatch(/^[0-9a-f-]{36}$/)
    expect(checkDaemonDatabaseIntegrity(db)).toEqual([])
  })

  it('runs with WAL, full sync, foreign keys and a 5 s busy timeout, never exclusive locking', () => {
    const db = open(tempDir('daemon-db-'))
    const pragma = (name: string): unknown =>
      Object.values(connectionOf(db).sql.prepare(`PRAGMA ${name}`).get() as object)[0]
    expect(pragma('journal_mode')).toBe('wal')
    expect(pragma('synchronous')).toBe(2)
    expect(pragma('foreign_keys')).toBe(1)
    expect(pragma('busy_timeout')).toBe(5000)
    expect(pragma('locking_mode')).toBe('normal')
  })

  it('changes nothing in the ledger on a second open and keeps the same database_id', () => {
    const dir = tempDir('daemon-db-')
    const guard = heldGuard()
    const first = openDaemonDatabase({ dir, guard, now: () => 1 })
    const ledgerBefore = ledger(first)
    const metaBefore = metaRows(first)
    first.close()

    const second = open(dir, guard, () => 2)
    expect(ledger(second)).toEqual(ledgerBefore)
    expect(metaRows(second)).toEqual(metaBefore)
    expect(daemonDatabaseIdentity(second).createdAt).toBe(1)
  })

  it('narrows an existing file to mode 0600', () => {
    if (process.platform === 'win32') return
    const dir = tempDir('daemon-db-')
    open(dir).close()
    const path = daemonDatabasePath(dir)
    // A file widened by hand is narrowed again on the next open.
    chmodSync(path, 0o644)
    open(dir)
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('refuses without the instance guard, and creates no file', () => {
    const dir = tempDir('daemon-db-')
    expect(() => openDaemonDatabase({ dir, guard: undefined })).toThrow(DaemonDatabaseOpenError)
    expect(() => openDaemonDatabase({ dir, guard: undefined })).toThrow(/instance guard/)

    const released = acquireStateRootLock({
      stateDir: tempDir('daemon-db-state-'),
      instanceUuid: randomUUID(),
    })
    released.release()
    expect(() => openDaemonDatabase({ dir, guard: released })).toThrow(/instance guard/)

    // A guard file another process holds.
    const foreign = acquireStateRootLock({
      stateDir: tempDir('daemon-db-state-'),
      instanceUuid: randomUUID(),
      io: { ...defaultInstanceGuardIo, selfPid: () => 1, startTime: () => 'other' },
    })
    expect(() => openDaemonDatabase({ dir, guard: foreign })).toThrow(/instance guard/)

    expect(existsSync(daemonDatabasePath(dir))).toBe(false)
  })

  it('names the file and the cause when the file is not a database', () => {
    const dir = tempDir('daemon-db-')
    writeFileSync(daemonDatabasePath(dir), 'this is not a database, it is a sentence. '.repeat(200))
    let error: unknown
    try {
      open(dir)
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(DaemonDatabaseOpenError)
    expect((error as Error).message).toContain(daemonDatabasePath(dir))
    expect((error as Error).message).toMatch(/not a database/)
  })

  it('checkpoints the write-ahead log on close', () => {
    const dir = tempDir('daemon-db-')
    const db = openDaemonDatabase({ dir, guard: heldGuard() })
    writeDaemonMeta(db, 'k', 'v')
    db.close()
    db.close()
    const wal = `${daemonDatabasePath(dir)}-wal`
    expect(!existsSync(wal) || statSync(wal).size === 0).toBe(true)
    expect(() => db.transaction(() => 1)).toThrow(/closed/)
  })

  it('lets another process read while the daemon holds the database, mid-transaction', () => {
    const dir = tempDir('daemon-db-')
    const db = open(dir)
    const { databaseId } = daemonDatabaseIdentity(db)
    const reader = join(import.meta.dirname, 'fixtures', 'read-only-reader.ts')
    const read = (): Record<string, unknown> => {
      const run = spawnSync(process.execPath, ['--conditions=@podium/source', reader, db.path], {
        encoding: 'utf8',
        timeout: 20_000,
      })
      expect(run.status, run.stderr).toBe(0)
      return JSON.parse(run.stdout.trim())
    }

    expect(read()).toEqual({ databaseId, writeRefused: true })
    // An uncommitted write: the reader neither waits for it nor sees it.
    db.transaction(() => {
      writeDaemonMeta(db, 'reader_probe', 'uncommitted')
      expect(read()).toEqual({ databaseId, writeRefused: true })
    })
    expect(read()).toEqual({ databaseId, readerProbe: 'uncommitted', writeRefused: true })
    expect(readDaemonMeta(db, 'from_reader')).toBeUndefined()
  })
})

describe('transaction', () => {
  it('returns the value and commits', () => {
    const db = open(tempDir('daemon-db-'))
    expect(
      db.transaction(() => {
        writeDaemonMeta(db, 'a', '1')
        return 'done'
      }),
    ).toBe('done')
    expect(readDaemonMeta(db, 'a')).toBe('1')
  })

  it('rolls back every write on a throw', () => {
    const db = open(tempDir('daemon-db-'))
    writeDaemonMeta(db, 'a', 'before')
    expect(() =>
      db.transaction(() => {
        writeDaemonMeta(db, 'a', 'after')
        writeDaemonMeta(db, 'b', 'new')
        throw new Error('boom')
      }),
    ).toThrow('boom')
    expect(readDaemonMeta(db, 'a')).toBe('before')
    expect(readDaemonMeta(db, 'b')).toBeUndefined()
  })

  it('joins a nested call to the outer transaction', () => {
    const db = open(tempDir('daemon-db-'))
    db.transaction(() => {
      writeDaemonMeta(db, 'outer', '1')
      db.transaction(() => writeDaemonMeta(db, 'inner', '1'))
      expect(readDaemonMeta(db, 'inner')).toBe('1')
    })
    expect(readDaemonMeta(db, 'outer')).toBe('1')
    expect(readDaemonMeta(db, 'inner')).toBe('1')

    // Joined, not a savepoint: the outer throw takes the inner's committed-looking write with it.
    expect(() =>
      db.transaction(() => {
        db.transaction(() => writeDaemonMeta(db, 'inner', '2'))
        throw new Error('outer fails')
      }),
    ).toThrow('outer fails')
    expect(readDaemonMeta(db, 'inner')).toBe('1')

    // An inner throw that propagates rolls back the outer's writes too.
    expect(() =>
      db.transaction(() => {
        writeDaemonMeta(db, 'outer', '2')
        db.transaction(() => {
          throw new Error('inner fails')
        })
      }),
    ).toThrow('inner fails')
    expect(readDaemonMeta(db, 'outer')).toBe('1')
  })

  it('rolls back the whole transaction when a caught nested throw left it incomplete', () => {
    const db = open(tempDir('daemon-db-'))
    expect(() =>
      db.transaction(() => {
        writeDaemonMeta(db, 'outer', 'x')
        try {
          db.transaction(() => {
            writeDaemonMeta(db, 'inner', 'x')
            throw new Error('inner fails')
          })
        } catch {
          // swallowed by the caller
        }
      }),
    ).toThrow(DaemonTransactionAbortedError)
    expect(readDaemonMeta(db, 'outer')).toBeUndefined()
    expect(readDaemonMeta(db, 'inner')).toBeUndefined()
    // The handle is usable afterwards.
    writeDaemonMeta(db, 'after', '1')
    expect(readDaemonMeta(db, 'after')).toBe('1')
  })

  it('refuses a function that returns a promise, and rolls back', () => {
    const db = open(tempDir('daemon-db-'))
    expect(() =>
      db.transaction(() => {
        writeDaemonMeta(db, 'a', '1')
        return Promise.resolve()
      }),
    ).toThrow(/synchronous/)
    expect(readDaemonMeta(db, 'a')).toBeUndefined()
  })

  it('keeps the write-once keys', () => {
    const db = open(tempDir('daemon-db-'))
    expect(() => writeDaemonMeta(db, 'database_id', 'x')).toThrow(/written once/)
    expect(() => writeDaemonMeta(db, 'created_at', '0')).toThrow(/written once/)
  })
})

describe('the PODIUM_DAEMON_DB switch', () => {
  it('reads 0 as off, unset and 1 as on (on by default since POD-7690), and refuses anything else', () => {
    expect(daemonDatabaseEnabled({})).toBe(true)
    expect(daemonDatabaseEnabled({ PODIUM_DAEMON_DB: '' })).toBe(true)
    expect(daemonDatabaseEnabled({ PODIUM_DAEMON_DB: '0' })).toBe(false)
    expect(daemonDatabaseEnabled({ PODIUM_DAEMON_DB: '1' })).toBe(true)
    expect(() => daemonDatabaseEnabled({ PODIUM_DAEMON_DB: 'yes' })).toThrow(/must be 0 or 1/)
  })

  it('opens nothing and creates no file when off', () => {
    const dir = tempDir('daemon-db-')
    expect(
      openDaemonDatabaseAtStart({ dir, guard: heldGuard(), env: { PODIUM_DAEMON_DB: '0' } }),
    ).toBeUndefined()
    expect(
      openDaemonDatabaseAtStart({ dir, guard: undefined, env: { PODIUM_DAEMON_DB: '0' } }),
    ).toBeUndefined()
    expect(readdirSync(dir)).toEqual([])
  })

  for (const env of [{}, { PODIUM_DAEMON_DB: '1' }]) {
    it(`opens the database with the switch ${'PODIUM_DAEMON_DB' in env ? 'at 1' : 'unset'}`, () => {
      const dir = tempDir('daemon-db-')
      const db = openDaemonDatabaseAtStart({ dir, guard: heldGuard(), env })
      expect(db).toBeDefined()
      cleanups.push(() => db?.close())
      expect(existsSync(daemonDatabasePath(dir))).toBe(true)
    })
  }
})
