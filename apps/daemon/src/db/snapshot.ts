/**
 * THE DAEMON DATABASE'S SNAPSHOT BEFORE A MIGRATION (POD-7690; POD-7667 design §6 point 5).
 *
 * A daemon that starts with pending migrations copies its database first, through the
 * `beforeMigrate` hook of {@link openDaemonDatabase}, so the operator always has the database
 * as the older daemon left it. The way back is documented in docs/data-and-upgrades.md,
 * "Restoring a daemon database snapshot": stop the daemon, put the snapshot in place of
 * `daemon.db`, start the older program.
 *
 * The rules are the server's (`apps/server/src/migrations/backup.ts`), kept here because the
 * daemon cannot import the server's code:
 *
 * 1. FREE SPACE FIRST. The database and its `-wal`/`-shm` files, plus 10%, measured before the
 *    checkpoint (which can only overstate what the copy needs). Without that room nothing is
 *    copied and nothing is migrated: the hook throws and the open fails with its sentence.
 * 2. CHECKPOINT, then COPY TO A TEMPORARY NAME (`<final>.partial-<uuid>`), the `-wal` too when
 *    the checkpoint could not fold all of it in.
 * 3. VERIFY THE COPY before it gets its name: `PRAGMA quick_check` says ok and its ledger is
 *    exactly the one the migration starts from. The copy is turned into a single file
 *    (`journal_mode = DELETE`) on the way, so a snapshot never depends on a sidecar.
 * 4. FSYNC the copy, PUBLISH it under its final name by rename, fsync the directory. A name
 *    without `.partial-` is therefore always a complete, verified snapshot.
 * 5. KEEP THREE: the newest three published snapshots stay, older ones are removed. A
 *    `.partial-` file left by a crash is never removed by retention; each one is named in a
 *    warning at every snapshot, so it is never lost silently either.
 *
 * Unlike the server, the copy is verified in this process, synchronously: the daemon is not
 * serving anything yet while it opens its database, and the file is small. The server proves
 * its (much larger) snapshots in a child process so its event loop keeps answering.
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createLogger } from '@podium/logger'
import { fsyncPath } from '@podium/runtime/fsync'
import { appliedMigrationNames } from '@podium/runtime/migration-ledger'
import { openDatabase } from '@podium/runtime/sqlite'
import type { BeforeDaemonMigration } from './open'

const log = createLogger('daemon:db')

/** The newest snapshots kept, as the server keeps three of its own. */
export const DAEMON_SNAPSHOTS_TO_KEEP = 3

/** The free-space margin over the database and its sidecar files. */
const SPACE_MARGIN = 1.1

const SIDECARS = ['-wal', '-shm'] as const

/** Seams for the failure tests; every default is the real file system. */
export interface DaemonSnapshotDeps {
  /** Bytes free to this process on the file system holding `dir`. */
  readonly freeBytes?: (dir: string) => number
  /** Copy one file. A test makes it stop half-way. */
  readonly copyFile?: (from: string, to: string) => void
  /** The time in the snapshot's name. */
  readonly now?: () => Date
}

/** What the snapshot needs on disk, and what is free. */
export interface DaemonSnapshotSpace {
  readonly dir: string
  /** The database plus its `-wal` and `-shm` files, as they are on disk now. */
  readonly needed: number
  /** `needed` plus 10%. */
  readonly required: number
  readonly available: number
}

/** The snapshot could not be taken, so no migration was applied. */
export class DaemonSnapshotError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'DaemonSnapshotError'
  }
}

/**
 * Free bytes on the file system holding `dir`. `statfs` everywhere it works (Linux, macOS,
 * Windows under Bun); `df` only on POSIX, where `statfs` failing is a surprise worth one more
 * try. Throws when neither answers: a snapshot whose room cannot be measured is not taken, and
 * so nothing is migrated.
 */
export function freeDiskBytes(dir: string): number {
  try {
    const s = statfsSync(dir)
    return Number(s.bavail) * Number(s.bsize)
  } catch (error) {
    if (process.platform === 'win32') {
      throw new DaemonSnapshotError(`cannot determine free disk space for ${dir}`, error)
    }
    const df = spawnSync('df', ['-Pk', dir], { encoding: 'utf8' })
    const lines = (df.stdout ?? '').trim().split('\n')
    const availKb = Number(lines[lines.length - 1]?.trim().split(/\s+/)[3])
    if (df.status !== 0 || !Number.isFinite(availKb)) {
      throw new DaemonSnapshotError(
        `cannot determine free disk space for ${dir} (statfs and df both failed)`,
        error,
      )
    }
    return availKb * 1024
  }
}

/** Measure the snapshot's need against the free space. */
export function measureDaemonSnapshotSpace(
  dbPath: string,
  freeBytes: (dir: string) => number = freeDiskBytes,
): DaemonSnapshotSpace {
  const dir = dirname(dbPath)
  let needed = statSync(dbPath).size
  for (const suffix of SIDECARS) {
    if (existsSync(`${dbPath}${suffix}`)) needed += statSync(`${dbPath}${suffix}`).size
  }
  return {
    dir,
    needed,
    required: Math.ceil(needed * SPACE_MARGIN),
    available: freeBytes(dir),
  }
}

/** A published snapshot's name: `daemon.db.backup-drizzle-<applied>-<time>`. */
function isSnapshotMain(name: string, dbFile: string): boolean {
  return (
    name.startsWith(`${dbFile}.backup-`) &&
    !name.includes('.partial-') &&
    !name.endsWith('-wal') &&
    !name.endsWith('-shm') &&
    !name.endsWith('-journal')
  )
}

function isPartial(name: string, dbFile: string): boolean {
  return name.startsWith(`${dbFile}.backup-`) && name.includes('.partial-')
}

/** Every published snapshot of `dbPath`, newest first. Stat-only. */
export function daemonSnapshotPaths(dbPath: string): string[] {
  const dir = dirname(dbPath)
  const dbFile = basename(dbPath)
  return readdirSync(dir)
    .filter((name) => isSnapshotMain(name, dbFile))
    .flatMap((name) => {
      const path = join(dir, name)
      try {
        return [{ path, mtimeMs: statSync(path).mtimeMs }]
      } catch {
        return []
      }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path))
    .map(({ path }) => path)
}

/** Every unfinished copy of `dbPath` a crash or a failed copy left behind. */
export function partialDaemonSnapshotPaths(dbPath: string): string[] {
  const dir = dirname(dbPath)
  const dbFile = basename(dbPath)
  return readdirSync(dir)
    .filter((name) => isPartial(name, dbFile))
    .map((name) => join(dir, name))
}

/**
 * Keep the newest {@link DAEMON_SNAPSHOTS_TO_KEEP} published snapshots; remove older ones.
 * Every published name is a verified snapshot (it is renamed into place only after the check),
 * so this keeps the newest three verified ones. Partial files are named in a warning and left.
 */
export function pruneDaemonSnapshots(dbPath: string): void {
  for (const partial of partialDaemonSnapshotPaths(dbPath)) {
    log.warn(
      'an unfinished daemon database snapshot is left in place; it is not a snapshot and ' +
        'can be deleted by hand',
      { path: partial },
    )
  }
  for (const stale of daemonSnapshotPaths(dbPath).slice(DAEMON_SNAPSHOTS_TO_KEEP)) {
    rmSync(stale, { force: true })
    log.info('removed an old daemon database snapshot', { path: stale })
  }
}

/**
 * The `beforeMigrate` hook: take the snapshot, or throw {@link DaemonSnapshotError} so nothing
 * is migrated. A database being created (nothing applied yet) has nothing to keep and gets no
 * snapshot. Returns the published path, or `undefined` when none was needed.
 */
export function snapshotDaemonDatabase(
  migration: BeforeDaemonMigration,
  deps: DaemonSnapshotDeps = {},
): string | undefined {
  const { path: dbPath, applied } = migration
  if (applied.length === 0) return undefined

  const space = measureDaemonSnapshotSpace(dbPath, deps.freeBytes)
  if (space.available < space.required) {
    log.warn('refusing the daemon database snapshot: not enough free disk space', {
      dbPath,
      ...space,
    })
    throw new DaemonSnapshotError(
      `not enough disk space for the snapshot taken before its migration in ${space.dir}: ` +
        `need about ${space.required} bytes (database and its -wal/-shm files plus 10%), ` +
        `only ${space.available} bytes free. No migration was applied; free disk space and ` +
        'start the daemon again.',
    )
  }

  const busy = migration.checkpoint()
  if (busy) {
    log.warn(
      'the daemon database write-ahead log could not be fully checkpointed before the ' +
        'snapshot; the log is copied with it',
      { dbPath },
    )
  }

  const stamp = (deps.now ?? (() => new Date()))().toISOString().replace(/[:.]/g, '-')
  const finalPath = `${dbPath}.backup-drizzle-${applied.length}-${stamp}`
  const partialPath = `${finalPath}.partial-${randomUUID()}`
  const copy = deps.copyFile ?? copyFileSync
  try {
    copy(dbPath, partialPath)
    const wal = `${dbPath}-wal`
    if (existsSync(wal) && statSync(wal).size > 0) copy(wal, `${partialPath}-wal`)
    verifyCopy(partialPath, applied)
    fsyncPath(partialPath)
    renameWithRetry(partialPath, finalPath)
    fsyncPath(dirname(dbPath))
  } catch (error) {
    // A copy that stopped part-way is not a snapshot: it is removed (with this line, so not
    // silently) to give the disk back, and no file ever had the final name.
    log.warn('the daemon database snapshot did not complete; removing its unfinished copy', {
      path: partialPath,
      err: error,
    })
    for (const suffix of ['', ...SIDECARS, '-journal']) {
      rmSync(`${partialPath}${suffix}`, { force: true })
    }
    rmSync(finalPath, { force: true })
    if (error instanceof DaemonSnapshotError) throw error
    const reason = error instanceof Error ? error.message : String(error)
    throw new DaemonSnapshotError(
      `the snapshot taken before its migration could not be written (${reason}). No migration ` +
        'was applied.',
      error,
    )
  }
  log.info('daemon database snapshot taken before its migration', {
    path: finalPath,
    pending: migration.pending,
  })

  try {
    pruneDaemonSnapshots(dbPath)
  } catch (error) {
    // Retention must not turn a durable snapshot into a failed start; the next one retries.
    log.warn('daemon database snapshot retention could not be applied', { dbPath, err: error })
  }
  return finalPath
}

/**
 * Prove the copy before it is named: fold any copied log into it (leaving one file), check it,
 * and require its ledger to be the one the migration starts from.
 */
function verifyCopy(path: string, applied: readonly string[]): void {
  const db = openDatabase(path)
  try {
    db.exec('PRAGMA journal_mode = DELETE')
    const check = db.prepare('PRAGMA quick_check').all() as { quick_check?: string }[]
    const verdict = check.map((row) => row.quick_check).join('; ')
    if (verdict !== 'ok') {
      throw new DaemonSnapshotError(`the snapshot copy failed its integrity check: ${verdict}`)
    }
    const ledger = appliedMigrationNames(db)
    if (ledger.length !== applied.length || ledger.some((name, i) => name !== applied[i])) {
      throw new DaemonSnapshotError(
        `the snapshot copy's ledger (${ledger.join(', ') || 'empty'}) is not the database's ` +
          `(${applied.join(', ')})`,
      )
    }
  } finally {
    db.close()
  }
}

/**
 * Rename, retried briefly on Windows, where a scanner or indexer can hold a just-written file
 * for a moment (EPERM, EBUSY, EACCES). POSIX renames once.
 */
function renameWithRetry(from: string, to: string): void {
  const attempts = process.platform === 'win32' ? 10 : 1
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= attempts || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    }
  }
}
