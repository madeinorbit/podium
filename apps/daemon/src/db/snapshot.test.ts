/**
 * THE SNAPSHOT A MIGRATING DAEMON TAKES FIRST, AND THE WAY BACK (POD-7690).
 *
 * Every case opens the database the way start-up does (`openDaemonDatabaseAtStart`, whose
 * default `beforeMigrate` is the snapshot) or hands `snapshotDaemonDatabase` a failure seam:
 * the free-space check, a copy that stops half-way, retention, and the documented restore
 * (docs/data-and-upgrades.md, "Restoring a daemon database snapshot").
 */
import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addSink, type LogRecord } from '@podium/logger'
import { acquireStateRootLock, type InstanceGuardHandle } from '@podium/runtime/instance-guard'
import { readDaemonAppliedMigrations } from '@podium/runtime/migration-ledger'
import { openDatabase } from '@podium/runtime/sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DAEMON_SNAPSHOTS_TO_KEEP,
  type DaemonDatabase,
  DaemonDatabaseOpenError,
  daemonDatabasePath,
  daemonSnapshotPaths,
  openDaemonDatabase,
  openDaemonDatabaseAtStart,
  partialDaemonSnapshotPaths,
  readDaemonMeta,
  writeDaemonMeta,
} from '.'
import { DAEMON_MIGRATIONS } from './drizzle-manifest.generated'
import type { DaemonMigration } from './migrate'
import { type DaemonSnapshotDeps, snapshotDaemonDatabase } from './snapshot'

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
    stateDir: tempDir('daemon-snap-state-'),
    instanceUuid: randomUUID(),
  })
  cleanups.push(() => guard.release())
  return guard
}

function step(n: number): DaemonMigration {
  return {
    name: `2999010${n}000000_step-${n}`,
    sql: `CREATE TABLE \`step_${n}\` (\`id\` text PRIMARY KEY);\n`,
  }
}

const BASE = DAEMON_MIGRATIONS
const names = (chain: readonly DaemonMigration[]) => chain.map((m) => m.name)

/** Start-up's open, with the chain given and the snapshot as its hook (or the seams given). */
function start(
  dir: string,
  chain: readonly DaemonMigration[],
  deps?: DaemonSnapshotDeps,
): DaemonDatabase {
  return openDaemonDatabase({
    dir,
    guard: heldGuard(),
    migrations: chain,
    beforeMigrate: (migration) => void snapshotDaemonDatabase(migration, deps),
  })
}

/** A database the previous daemon left: its chain applied, a row written, closed. */
function previousDaemon(dir: string, chain: readonly DaemonMigration[]): void {
  const db = start(dir, chain)
  writeDaemonMeta(db, 'fixture.row', 'kept across the migration')
  db.close()
}

function backups(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => name.includes('.backup-'))
    .sort()
}

function captureLogs(): LogRecord[] {
  const records: LogRecord[] = []
  cleanups.push(addSink({ name: 'daemon-snapshot-test', write: (record) => records.push(record) }))
  return records
}

describe('the snapshot before a daemon database migration', () => {
  it('is taken by a start with pending migrations, verified, and holds the old ledger', () => {
    const forward = tempDir('daemon-snap-')
    previousDaemon(forward, BASE)
    const migrated = start(forward, [...BASE, step(1)])
    migrated.close()
    const [snapshot, ...rest] = daemonSnapshotPaths(daemonDatabasePath(forward))
    expect(rest).toEqual([])
    // The snapshot is named for how many migrations the old file had applied.
    expect(snapshot).toMatch(new RegExp(`daemon\\.db\\.backup-drizzle-${BASE.length}-`))
    expect(readDaemonAppliedMigrations(snapshot!)).toEqual(names(BASE))
    expect(readDaemonAppliedMigrations(daemonDatabasePath(forward))).toEqual(
      names([...BASE, step(1)]),
    )
    // A single, sound file: no sidecar was published with it.
    expect(backups(forward)).toEqual([snapshot!.slice(forward.length + 1)])
    const copy = openDatabase(snapshot!, { readOnly: true })
    try {
      expect(copy.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' })
      expect(copy.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' })
    } finally {
      copy.close()
    }
  })

  it('takes none on a restart with nothing pending, nor for a database being created', () => {
    const dir = tempDir('daemon-snap-')
    start(dir, BASE).close()
    start(dir, BASE).close()
    expect(backups(dir)).toEqual([])
  })

  it("is start-up's default hook", () => {
    const dir = tempDir('daemon-snap-')
    previousDaemon(dir, BASE)
    const db = openDaemonDatabaseAtStart({
      dir,
      guard: heldGuard(),
      migrations: [...BASE, step(1)],
    })
    db.close()
    const snapshots = daemonSnapshotPaths(daemonDatabasePath(dir))
    expect(snapshots).toHaveLength(1)
    expect(readDaemonAppliedMigrations(snapshots[0]!)).toEqual(names(BASE))
  })

  it('copies the write-ahead log too when a reader keeps the checkpoint from folding it in', () => {
    const dir = tempDir('daemon-snap-')
    previousDaemon(dir, BASE)
    const path = daemonDatabasePath(dir)
    const seen: string[] = []
    const db = openDaemonDatabase({
      dir,
      guard: heldGuard(),
      migrations: [...BASE, step(1)],
      beforeMigrate: (migration) => {
        // Claim the checkpoint was blocked: the snapshot must still be the whole database.
        const published = snapshotDaemonDatabase({ ...migration, checkpoint: () => true })
        if (published) seen.push(published)
      },
    })
    db.close()
    expect(seen).toHaveLength(1)
    expect(readDaemonAppliedMigrations(seen[0]!)).toEqual(names(BASE))
    expect(daemonSnapshotPaths(path)).toEqual(seen)
  })
})

describe('when the snapshot cannot be taken, nothing is migrated', () => {
  it('without free space: the open fails saying why, and the ledger is unchanged', () => {
    const dir = tempDir('daemon-snap-')
    previousDaemon(dir, BASE)
    const before = readFileSync(daemonDatabasePath(dir))
    let error: unknown
    try {
      start(dir, [...BASE, step(1)], { freeBytes: () => 1024 })
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(DaemonDatabaseOpenError)
    expect((error as Error).message).toMatch(
      /could not be opened: not enough disk space for the snapshot taken before its migration .* need about \d+ bytes .* only 1024 bytes free\. No migration was applied/,
    )
    expect(readDaemonAppliedMigrations(daemonDatabasePath(dir))).toEqual(names(BASE))
    expect(readFileSync(daemonDatabasePath(dir)).equals(before)).toBe(true)
    expect(backups(dir)).toEqual([])
  })

  it('a copy that stops half-way publishes no restorable name and migrates nothing', () => {
    const dir = tempDir('daemon-snap-')
    previousDaemon(dir, BASE)
    const logs = captureLogs()
    const halfway: DaemonSnapshotDeps = {
      copyFile: (from, to) => {
        const bytes = readFileSync(from)
        writeFileSync(to, bytes.subarray(0, Math.floor(bytes.length / 2)))
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), {
          code: 'ENOSPC',
        })
      },
    }
    expect(() => start(dir, [...BASE, step(1)], halfway)).toThrow(
      /snapshot taken before its migration could not be written \(ENOSPC.*No migration was applied/,
    )
    expect(readDaemonAppliedMigrations(daemonDatabasePath(dir))).toEqual(names(BASE))
    expect(daemonSnapshotPaths(daemonDatabasePath(dir))).toEqual([])
    // The half copy is removed, and the removal is logged: never silent.
    expect(backups(dir)).toEqual([])
    expect(
      logs.some(
        (record) => record.level === 'warn' && /snapshot did not complete/.test(String(record.msg)),
      ),
    ).toBe(true)

    // The next start, with room and a whole copy, migrates as usual.
    start(dir, [...BASE, step(1)]).close()
    expect(readDaemonAppliedMigrations(daemonDatabasePath(dir))).toEqual(names([...BASE, step(1)]))
  })

  it('a copy that is whole but unsound fails its check and is never published', () => {
    const dir = tempDir('daemon-snap-')
    previousDaemon(dir, BASE)
    const garbage: DaemonSnapshotDeps = {
      copyFile: (_from, to) => writeFileSync(to, 'not a database. '.repeat(400)),
    }
    expect(() => start(dir, [...BASE, step(1)], garbage)).toThrow(/No migration was applied/)
    expect(readDaemonAppliedMigrations(daemonDatabasePath(dir))).toEqual(names(BASE))
    expect(backups(dir)).toEqual([])
  })
})

describe('retention', () => {
  it(`keeps the newest ${DAEMON_SNAPSHOTS_TO_KEEP} snapshots and leaves unfinished copies, naming them`, () => {
    const dir = tempDir('daemon-snap-')
    const path = daemonDatabasePath(dir)
    previousDaemon(dir, BASE)
    // A copy a crash left behind: retention must not remove it, and must say it is there.
    const partial = `${path}.backup-drizzle-1-2000-01-01T00-00-00-000Z.partial-${randomUUID()}`
    copyFileSync(path, partial)
    const logs = captureLogs()

    let chain = [...BASE]
    const published: string[] = []
    for (let n = 1; n <= 5; n += 1) {
      chain = [...chain, step(n)]
      const db = start(dir, chain, { now: () => new Date(Date.UTC(2030, 0, n)) })
      db.close()
      const newest = daemonSnapshotPaths(path)[0]!
      published.push(newest)
    }
    expect(daemonSnapshotPaths(path)).toEqual(published.slice(-3).reverse())
    expect(partialDaemonSnapshotPaths(path)).toEqual([partial])
    expect(
      logs.filter(
        (record) =>
          record.level === 'warn' &&
          /unfinished daemon database snapshot is left in place/.test(String(record.msg)),
      ).length,
    ).toBeGreaterThan(0)
    // Every kept snapshot is one ledger step behind the migration it preceded.
    expect(daemonSnapshotPaths(path).map((p) => readDaemonAppliedMigrations(p)?.length)).toEqual([
      BASE.length + 4,
      BASE.length + 3,
      BASE.length + 2,
    ])
  })
})

describe('restoring a snapshot with the older program (the documented steps)', () => {
  it('migrate, restore the snapshot, open with the older manifest', () => {
    const dir = tempDir('daemon-snap-')
    const path = daemonDatabasePath(dir)
    const older = [...BASE]
    const newer = [...BASE, step(1)]
    previousDaemon(dir, older)

    // The newer daemon migrates, after its snapshot, and writes.
    const db = start(dir, newer)
    writeDaemonMeta(db, 'fixture.after', 'written by the newer daemon')
    db.close()
    const [snapshot] = daemonSnapshotPaths(path)
    expect(snapshot).toBeDefined()

    // The older program refuses the migrated database, unchanged.
    expect(() =>
      openDaemonDatabase({ dir, guard: heldGuard(), migrations: older, daemonVersion: '1.0.0' }),
    ).toThrow(/a newer daemon wrote it/)

    // The steps: (1) the daemon is stopped (closed above); (2) move the database and its
    // -wal/-shm files aside; (3) copy the snapshot to daemon.db; (4) start the older program.
    const aside = tempDir('daemon-snap-aside-')
    for (const name of readdirSync(dir).filter((n) => /^daemon\.db(-wal|-shm)?$/.test(n))) {
      copyFileSync(join(dir, name), join(aside, name))
      rmSync(join(dir, name))
    }
    copyFileSync(snapshot!, path)

    const restored = openDaemonDatabase({
      dir,
      guard: heldGuard(),
      migrations: older,
      daemonVersion: '1.0.0',
    })
    try {
      expect(readDaemonAppliedMigrations(path)).toEqual(names(older))
      expect(readDaemonMeta(restored, 'fixture.row')).toBe('kept across the migration')
      expect(readDaemonMeta(restored, 'fixture.after')).toBeUndefined()
    } finally {
      restored.close()
    }
  })
})
