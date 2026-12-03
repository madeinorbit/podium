/**
 * Durable snapshot tests: free-space refusal, atomic publication, partial-copy
 * cleanup, bounded retention, suspicious-file preservation, and non-fatal
 * pruning. Every filesystem fixture is removed after its test.
 */

import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fsyncPath } from '@podium/runtime/fsync'
import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  backupDatabase,
  backupSpaceShortfall,
  freeDiskBytes,
  MIGRATION_BACKUPS_TO_KEEP,
  measureBackupSpace,
} from './backup'

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    copyFileSync: vi.fn(actual.copyFileSync),
    renameSync: vi.fn(actual.renameSync),
  }
})

vi.mock('@podium/runtime/fsync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@podium/runtime/fsync')>()
  return { ...actual, fsyncPath: vi.fn(actual.fsyncPath) }
})

vi.mock('@podium/runtime/sqlite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@podium/runtime/sqlite')>()
  return {
    ...actual,
    openDatabase: vi.fn(actual.openDatabase),
  }
})

const PLENTY = () => Number.MAX_SAFE_INTEGER
const tempDirs: string[] = []

function tmpDb(name = 'test.sqlite'): { db: SqlDatabase; dbPath: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'podium-backup-'))
  tempDirs.push(dir)
  const dbPath = join(dir, name)
  const db = openDatabase(dbPath)
  db.exec(`CREATE TABLE t (id TEXT PRIMARY KEY); INSERT INTO t VALUES ('x');`)
  return { db, dbPath, dir }
}

function backupMains(dir: string): string[] {
  return readdirSync(dir)
    .filter(
      (name) => name.includes('.backup-v') && !name.endsWith('-wal') && !name.endsWith('-shm'),
    )
    .sort()
}

beforeEach(() => {
  vi.mocked(copyFileSync).mockClear()
  vi.mocked(fsyncPath).mockClear()
  vi.mocked(renameSync).mockClear()
  vi.mocked(openDatabase).mockClear()
})

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('backupDatabase preflight', () => {
  it('throws an actionable error and writes nothing when free space is insufficient', () => {
    const { db, dbPath, dir } = tmpDb()
    const dbSize = statSync(dbPath).size

    expect(() => backupDatabase(db, dbPath, 'preflight', () => 10)).toThrow(
      /refuses to start the migration until disk space is freed/,
    )
    try {
      backupDatabase(db, dbPath, 'preflight', () => 10)
      expect.unreachable('preflight should have thrown')
    } catch (err) {
      const msg = (err as Error).message
      expect(msg).toContain(dir)
      expect(msg).toContain(`need ~${Math.ceil(dbSize * 1.1)} bytes`)
      expect(msg).toContain('only 10 bytes free')
    }
    expect(backupMains(dir)).toEqual([])
    db.close()
  })

  /**
   * POD-6255. The old server asks this question before it restarts; the new
   * server's boot backup asks it again before it copies. The old server's
   * answer must never be more permissive than the boot backup's, or a full disk
   * would pass the early check and stop the update after the old server is gone.
   */
  it('the pre-restart preflight is never more permissive than the boot backup', () => {
    const { db, dbPath } = tmpDb()
    // A live WAL that the boot backup will checkpoint away before measuring.
    db.exec(`PRAGMA wal_autocheckpoint=0;
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<200)
      INSERT INTO t SELECT 'row-' || i FROM n;`)
    const preflight = measureBackupSpace(dbPath, PLENTY)
    expect(preflight.needed).toBeGreaterThanOrEqual(statSync(dbPath).size)

    const refused = { ...preflight, available: preflight.required - 1 }
    expect(backupSpaceShortfall(refused)).toContain(
      'Not enough disk space for the pre-migration backup',
    )
    expect(backupSpaceShortfall({ ...preflight, available: preflight.required })).toBeUndefined()

    // Whatever free space passes the preflight also passes the boot backup.
    expect(backupDatabase(db, dbPath, 'after-preflight', () => preflight.required)).toBeDefined()
    db.close()
  })

  it('publishes a sufficient snapshot only after temp-copy fsync and rename', () => {
    const { db, dbPath, dir } = tmpDb()

    const backupPath = backupDatabase(db, dbPath, 'ok', PLENTY)

    expect(backupPath).toBeDefined()
    expect(dirname(backupPath as string)).toBe(dir)
    expect(existsSync(backupPath as string)).toBe(true)
    expect(statSync(backupPath as string).size).toBe(statSync(dbPath).size)
    expect(backupMains(dir)).toEqual([basename(backupPath as string)])
    expect(String(vi.mocked(copyFileSync).mock.calls[0]?.[1])).toContain('.partial-')
    expect(vi.mocked(renameSync).mock.calls.at(-1)?.[1]).toBe(backupPath)
    expect(vi.mocked(fsyncPath).mock.calls[0]?.[0]).toContain('.partial-')
    const fileFsyncOrder = vi.mocked(fsyncPath).mock.invocationCallOrder[0]
    const publishOrder = vi.mocked(renameSync).mock.invocationCallOrder.at(-1)
    if (fileFsyncOrder === undefined || publishOrder === undefined) {
      throw new Error('snapshot did not reach fsync and rename')
    }
    expect(fileFsyncOrder).toBeLessThan(publishOrder)
    db.close()
  })

  it('returns undefined when the database file does not exist', () => {
    const { db, dir } = tmpDb()
    expect(backupDatabase(db, join(dir, 'missing.sqlite'), 'x', PLENTY)).toBeUndefined()
    db.close()
  })
})

/**
 * POD-7839. The first 0.4.0 start died with SIGBUS twice: the boot backup copied the
 * live `-shm` with plain fs, and closing that descriptor released every POSIX lock
 * this process held on the file, including SQLite's DMS lock. The next process to
 * open the database then truncated `-shm` as a first opener, under this process's
 * mapping. The backup must leave the live `-shm` alone, and with it SQLite's lock.
 */
describe('backupDatabase keeps the live database locked', () => {
  /** This process's POSIX locks on `path` as `start-end` ranges, read from the kernel. */
  function heldLocks(path: string): string[] {
    const inode = statSync(path).ino
    return readFileSync('/proc/locks', 'utf8')
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter((f) => f[1] === 'POSIX' && f[4] === String(process.pid))
      .filter((f) => f[5]?.endsWith(`:${inode}`))
      .map((f) => `${f[6]}-${f[7]}`)
  }

  function walDb(): { db: SqlDatabase; dbPath: string } {
    const fixture = tmpDb()
    fixture.db.exec(`PRAGMA journal_mode = WAL;
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<200)
      INSERT INTO t SELECT 'row-' || i FROM n;`)
    return fixture
  }

  it('never opens the live -shm and publishes no -shm beside the backup', () => {
    const { db, dbPath } = walDb()
    expect(existsSync(`${dbPath}-shm`)).toBe(true)

    const backupPath = backupDatabase(db, dbPath, 'shm', PLENTY) as string

    const sources = vi.mocked(copyFileSync).mock.calls.map(([from]) => String(from))
    expect(sources).not.toContain(`${dbPath}-shm`)
    expect(existsSync(`${backupPath}-shm`)).toBe(false)
    db.close()
  })

  it.runIf(process.platform === 'linux')("still holds SQLite's -shm lock after the backup", () => {
    const { db, dbPath } = walDb()
    // SQLite's DMS byte: held shared by every process with the wal-index open.
    const dms = '128-128'
    expect(heldLocks(`${dbPath}-shm`)).toContain(dms)

    backupDatabase(db, dbPath, 'locks', PLENTY)

    expect(heldLocks(`${dbPath}-shm`)).toContain(dms)
    db.close()
  })
})

describe('backupDatabase partial-copy cleanup', () => {
  it('never publishes the truncated file when a copy fails mid-way', () => {
    const { db, dbPath, dir } = tmpDb()
    vi.mocked(copyFileSync).mockImplementationOnce((_src, dest) => {
      writeFileSync(dest as string, 'truncated')
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    })

    expect(() => backupDatabase(db, dbPath, 'boom', PLENTY)).toThrow(/ENOSPC/)

    expect(backupMains(dir)).toEqual([])
    expect(readdirSync(dir).filter((name) => name.includes('.backup-v'))).toEqual([])
    db.close()
  })
})

describe('backupDatabase retention', () => {
  it('runs on successful snapshots and keeps only the newest three of four', () => {
    expect(MIGRATION_BACKUPS_TO_KEEP).toBe(3)
    const { db, dbPath, dir } = tmpDb()

    for (const label of ['a', 'b', 'c', 'd']) backupDatabase(db, dbPath, label, PLENTY)

    const kept = backupMains(dir)
    expect(kept).toHaveLength(3)
    expect(kept.some((name) => name.includes('.backup-vb-'))).toBe(true)
    expect(kept.some((name) => name.includes('.backup-vc-'))).toBe(true)
    expect(kept.some((name) => name.includes('.backup-vd-'))).toBe(true)
    expect(kept.some((name) => name.includes('.backup-va-'))).toBe(false)
    db.close()
  })

  it('leaves partial residue alone and never evicts the verified fallback', () => {
    // Retention is stat-only now (POD-3068): it does not open a retained file to
    // decide what to keep. Two things still hold — incomplete `.partial-` residue
    // is forensic and untouched, and the snapshot the verifier currently
    // advertises survives even when four newer candidates have been staged.
    const { db, dbPath, dir } = tmpDb()
    const partial = `${dbPath}.backup-vpartial-2026-08-17T00-00-00-000Z.partial-deadbeef`
    writeFileSync(partial, 'half a database')

    const fallback = backupDatabase(db, dbPath, 'proven', PLENTY) as string
    for (const label of ['a', 'b', 'c', 'd']) {
      backupDatabase(db, dbPath, label, PLENTY, undefined, () => fallback)
    }

    const present = readdirSync(dir)
    expect(present).toContain(basename(partial))
    expect(present).toContain(basename(fallback))
    expect(present.filter((name) => /\.backup-v[bcd]-/.test(name))).toHaveLength(3)
    expect(present.some((name) => name.includes('.backup-va-'))).toBe(false)
    db.close()
  })

  it('evicts the oldest set once it is no longer the verified fallback', () => {
    const { db, dbPath, dir } = tmpDb()
    const oldest = backupDatabase(db, dbPath, 'oldest', PLENTY) as string

    // No fallback is advertised, so ordinary retention applies to every set.
    for (const label of ['a', 'b', 'c', 'd']) backupDatabase(db, dbPath, label, PLENTY)

    expect(readdirSync(dir)).not.toContain(basename(oldest))
    expect(backupMains(dir)).toHaveLength(3)
    db.close()
  })

  it('does not fail a completed snapshot when pruning fails', () => {
    const { db, dbPath } = tmpDb()
    const prune = vi.fn(() => {
      throw new Error('retention unavailable')
    })

    const backupPath = backupDatabase(db, dbPath, 'kept', PLENTY, prune)

    expect(prune).toHaveBeenCalledWith(dbPath, undefined)
    expect(backupPath).toBeDefined()
    expect(existsSync(backupPath as string)).toBe(true)
    db.close()
  })
})

describe('freeDiskBytes', () => {
  it('reports a positive free-byte count for a real directory', () => {
    expect(freeDiskBytes(tmpdir())).toBeGreaterThan(0)
  })
})
