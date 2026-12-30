/**
 * Durable database snapshots shared by boot migrations and update operations.
 *
 * A snapshot is copied to a temporary sibling, fsynced, and renamed only when
 * complete.
 *
 * RETENTION NEVER OPENS A RETAINED SNAPSHOT (POD-3068). Retention used to decide
 * what to evict by running `PRAGMA quick_check` over every retained file, and
 * the read path used to do the same before answering "what can I restore to?" —
 * ~80 seconds of blocked event loop on three ~747 MiB files. Proving a snapshot
 * is now the child process's job (`snapshot-verifier.ts`) and its answer is read
 * from the published catalogue; this module stats, copies, renames and unlinks.
 */

import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, renameSync, rmSync, statfsSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createLogger } from '@podium/logger'
import { fsyncPath } from '@podium/runtime/fsync'
import type { SqlDatabase } from '@podium/runtime/sqlite'
import { backupSeedBytes, usableBackupSeed } from './backup-seed'
import { type LiveFileStep, type LiveFileStepResult, runLiveFileSteps } from './live-file-child'
import { SNAPSHOT_SIDECARS } from './snapshot-catalogue'

const log = createLogger('server:migrations')

/**
 * Keep the upgrade under rehearsal plus two predecessors. Three bounds disk use
 * while leaving two known-good restore points if the newest candidate is bad.
 */
export const MIGRATION_BACKUPS_TO_KEEP = 3

/** Safety margin applied to the measured backup size before the free-space check. */
const PREFLIGHT_MARGIN = 1.1

/** True when the backup file name (not a -wal/-shm sidecar) belongs to `dbFile`. */
function isBackupMain(name: string, dbFile: string): boolean {
  return (
    name.startsWith(`${dbFile}.backup-v`) &&
    !name.includes('.partial-') &&
    !name.endsWith('-wal') &&
    !name.endsWith('-shm')
  )
}

function isPartialBackup(name: string, dbFile: string): boolean {
  return name.startsWith(`${dbFile}.backup-v`) && name.includes('.partial-')
}

/**
 * Free bytes available to this process on the filesystem holding `dir`.
 * Uses `fs.statfsSync` (works under Bun), falling back to `df -Pk` parsing.
 */
export function freeDiskBytes(dir: string): number {
  try {
    const s = statfsSync(dir)
    return Number(s.bavail) * Number(s.bsize)
  } catch {
    const df = spawnSync('df', ['-Pk', dir], { encoding: 'utf8' })
    const lines = (df.stdout ?? '').trim().split('\n')
    const availKb = Number(lines[lines.length - 1]?.trim().split(/\s+/)[3])
    if (df.status !== 0 || !Number.isFinite(availKb)) {
      throw new Error(`Cannot determine free disk space for ${dir} (statfs and df both failed)`)
    }
    return availKb * 1024
  }
}

/** What a pre-migration backup of a database needs on disk, and what is free. */
export interface BackupSpace {
  dir: string
  /** Database plus -wal/-shm sidecars, as they are on disk now. */
  needed: number
  /** `needed` with the safety margin applied. */
  required: number
  available: number
  /**
   * Bytes already on disk that the backup takes over instead of adding: a published
   * seed (`backup-seed.ts`) becomes the backup's main file in place.
   */
  reusable: number
}

/**
 * Measure the pre-migration backup's disk need against the free space.
 *
 * ONE FORMULA FOR BOTH HALVES OF THE UPDATE (POD-6255). The new server takes
 * the backup at boot ({@link backupDatabase}); the old server asks this same
 * question before it restarts, so a disk that cannot hold the copy refuses the
 * update while the old server is still serving instead of after it has stopped.
 * Measuring before a WAL checkpoint counts the sidecars at their current size,
 * which can only overstate what the checkpointed copy needs.
 */
export function measureBackupSpace(
  dbPath: string,
  freeBytes: (dir: string) => number = freeDiskBytes,
): BackupSpace {
  const dir = dirname(dbPath)
  let needed = statSync(dbPath).size
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(`${dbPath}${suffix}`)) needed += statSync(`${dbPath}${suffix}`).size
  }
  return {
    dir,
    needed,
    required: Math.ceil(needed * PREFLIGHT_MARGIN),
    available: freeBytes(dir),
    reusable: backupSeedBytes(dbPath),
  }
}

/** The old server's answer before a restart: room for the boot backup, or why not. */
export type BackupPreflight = { ok: true } | { ok: false; detail: string }

/** The refusal sentence when `space` cannot hold the backup, otherwise undefined. */
export function backupSpaceShortfall(space: BackupSpace): string | undefined {
  if (space.available + space.reusable >= space.required) return undefined
  return (
    `Not enough disk space for the pre-migration backup in ${space.dir}: ` +
    `need ~${space.required} bytes (database + sidecars + 10% margin), only ${space.available} bytes free. ` +
    'The server refuses to start the migration until disk space is freed.'
  )
}

/**
 * Yield just the file work. Boot awaits the child and flushes asynchronously
 * while tools and fixtures keep their synchronous migration API. Feed failures
 * back into the same cleanup and fallback paths in either case.
 */
export type BackupSteps<T> = Generator<LiveFileStep[], T, LiveFileStepResult[]>

export function runBackupStepsSync<T>(work: BackupSteps<T>): T {
  let next = work.next()
  while (!next.done) {
    let results: LiveFileStepResult[]
    try {
      results = runLiveFileSteps(next.value)
      for (const step of next.value) if (step.op !== 'compare') fsyncPath(step.to)
    } catch (error) {
      next = work.throw(error)
      continue
    }
    next = work.next(results)
  }
  return next.value
}

/**
 * A failed migration can leave its complete backup beside a rolled-back DB.
 * Only consider a published snapshot for this ledger count, and only at boot
 * with no other writer. Fold away uncommitted WAL residue before measuring
 * free space. If either file still needs a journal, main-file equality alone
 * cannot prove the snapshot contains the same committed data.
 */
export function* matchingMigrationBackup(
  db: SqlDatabase,
  dbPath: string,
  label: string,
): BackupSteps<string | undefined> {
  const candidate = retainedSnapshotPaths(dbPath).find((path) =>
    basename(path).startsWith(`${basename(dbPath)}.backup-v${label}-`),
  )
  if (!candidate) return undefined
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const standalone = (path: string) =>
    !existsSync(`${path}-journal`) &&
    (!existsSync(`${path}-wal`) || statSync(`${path}-wal`).size === 0)
  try {
    if (!standalone(dbPath) || !standalone(candidate)) return undefined
    const [result] = yield [{ op: 'compare', from: dbPath, to: candidate }]
    if (result?.op === 'compare' && result.identical) return candidate
  } catch (err) {
    log.warn('could not compare the previous migration backup', { path: candidate, err })
  }
  return undefined
}

/**
 * Copies the on-disk database (plus its -wal when present) to a timestamped
 * sibling, then prunes old usable snapshots.
 *
 * NEVER A DESCRIPTOR OF THIS PROCESS ON THE LIVE FILES (POD-7865). The copy, and
 * the seed refresh, run in a child process (`live-file-child.ts`): closing a
 * descriptor of the live `podium.db` here would release the SHARED lock SQLite holds
 * on it, which a WAL connection never takes again, and leave this server open to a
 * read-write closer in another process unlinking `-wal` and `-shm` beneath it.
 *
 * NEVER THE LIVE `-shm` (POD-7839). `-shm` is SQLite's derived shared-memory
 * index, not snapshot content ({@link SNAPSHOT_SIDECARS}), and opening it here
 * is what crashed the first 0.4.0 start with SIGBUS. POSIX advisory locks belong
 * to the process, and closing ANY descriptor of a file releases all of them, so
 * the copy's close silently dropped the lock SQLite holds on `-shm` while this
 * process keeps it mapped. The next process to open the database (the parent's
 * migration receipt read, the daemon's ledger check, a CLI) then saw no holder,
 * truncated `-shm` as the first opener does, and this process's next touch of
 * the mapping faulted past the end of the file.
 *
 * Safety: called while this process owns the live connection, after
 * `PRAGMA wal_checkpoint(TRUNCATE)` folded the WAL into the main file. The main
 * backup filename is published last, after every temporary copy has been
 * fsynced, so a mid-copy ENOSPC can never leave a truncated restorable file.
 *
 * A seed the old server wrote before the update (`backup-seed.ts`, POD-7576)
 * becomes the main file's temporary copy and is brought level with the database
 * by rewriting the pages that differ; the result is the same bytes a full copy
 * would have written, published the same way.
 *
 * `freeBytes` and `prune` are injectable for focused failure tests.
 */
export function backupDatabase(
  ...args: Parameters<typeof backupDatabaseSteps>
): string | undefined {
  return runBackupStepsSync(backupDatabaseSteps(...args))
}

export function* backupDatabaseSteps(
  db: SqlDatabase,
  dbPath: string,
  label: string,
  freeBytes: (dir: string) => number = freeDiskBytes,
  prune: (dbPath: string, activeFallback?: string) => void = pruneBackups,
  activeFallback: () => string | undefined = () => undefined,
): BackupSteps<string | undefined> {
  if (!existsSync(dbPath)) return undefined
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')

  const space = measureBackupSpace(dbPath, freeBytes)
  const shortfall = backupSpaceShortfall(space)
  if (shortfall !== undefined) {
    // LOGGED WHERE THE NUMBERS ARE KNOWN (POD-5289). The update operation
    // reports this reason as its step error, but only this line ties the
    // refusal to the measured database size and the free bytes on this
    // filesystem at the moment it was refused.
    log.warn('refusing the pre-migration backup: not enough free disk space', {
      dbPath,
      ...space,
    })
    throw new Error(shortfall)
  }

  const dir = space.dir
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backupPath = `${dbPath}.backup-v${label}-${stamp}`
  const partialPath = `${backupPath}.partial-${randomUUID()}`
  const suffixes = ['', ...SNAPSHOT_SIDECARS].filter(
    (suffix) => suffix === '' || existsSync(`${dbPath}${suffix}`),
  )
  try {
    // The seed becomes the main file's temporary copy and is brought level in the child.
    const seed = usableBackupSeed(dbPath)
    if (seed !== undefined) renameSync(seed, partialPath)
    const steps: LiveFileStep[] = suffixes.map((suffix) => ({
      op: suffix === '' && seed !== undefined ? 'refresh' : 'copy',
      from: `${dbPath}${suffix}`,
      to: `${partialPath}${suffix}`,
    }))
    const results = yield steps
    for (const result of results) {
      if (result.op !== 'refresh') continue
      if ('refused' in result) {
        log.warn('pre-migration backup seed refused; copied the database in full', {
          reason: result.refused,
        })
      } else {
        log.info('pre-migration backup refreshed from its seed', { path: backupPath, ...result })
      }
    }

    // Sidecars become visible first; the main filename is the trust marker and
    // is published last, only after every byte of the snapshot set is durable.
    for (const suffix of suffixes.filter(Boolean)) {
      renameSync(`${partialPath}${suffix}`, `${backupPath}${suffix}`)
    }
    renameSync(partialPath, backupPath)

    // Persist the directory entry before the update operation records this path
    // and asks the coordinator to restart onto code that may run migrations.
    fsyncPath(dir)
  } catch (err) {
    log.warn('database snapshot did not complete; removing its unpublished files', {
      path: partialPath,
      err,
    })
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(`${partialPath}${suffix}`, { force: true })
      rmSync(`${backupPath}${suffix}`, { force: true })
    }
    throw err
  }

  try {
    // Normal-operation cleanup: every successful snapshot, including the
    // update server step, reaches retention immediately.
    prune(dbPath, activeFallback())
  } catch (err) {
    // Cleanup must not turn an already durable recovery point into an update
    // failure. The next successful snapshot retries retention.
    log.warn('database snapshot retention could not be applied', { path: dbPath, err })
  }
  return backupPath
}

/**
 * Every published snapshot main file for `dbPath`, newest first. Stat-only.
 *
 * This is the naming convention's one reader outside retention, and the reason
 * it exists is 0.1.0 compatibility: an installation that upgrades into the
 * verifier has `<db>.backup-v*` files and no catalogue, and the migration path
 * (`migrations/index.ts`) still stages snapshots without publishing a record.
 * Discovery has to start from the DIRECTORY, not from the catalogue, or those
 * files stay invisible forever.
 */
export function retainedSnapshotPaths(dbPath: string): string[] {
  const dir = dirname(dbPath)
  const dbFile = basename(dbPath)
  try {
    return readdirSync(dir)
      .filter((name) => isBackupMain(name, dbFile))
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
  } catch (err) {
    log.warn('database snapshot history could not be listed', { path: dbPath, err })
    return []
  }
}

/**
 * Keeps the newest snapshot sets by mtime, stat-only.
 *
 * `activeFallback` is the path the verifier currently advertises as the usable
 * restore point. It is never evicted merely because newer targets were prepared:
 * a newer file is only a CANDIDATE until a verifier proves it, and dropping the
 * proven one in the meantime would leave the instance with no restore point at
 * the exact moment an update is being planned.
 *
 * Incomplete `.partial-` residue is left alone for forensics and never advertised.
 */
export function pruneBackups(dbPath: string, activeFallback?: string): void {
  const dir = dirname(dbPath)
  const dbFile = basename(dbPath)
  const names = readdirSync(dir)
  for (const name of names.filter((entry) => isPartialBackup(entry, dbFile))) {
    log.warn('leaving an incomplete database snapshot untouched', { path: join(dir, name) })
  }

  const mains = names
    .filter((name) => isBackupMain(name, dbFile))
    .flatMap((name) => {
      const path = join(dir, name)
      try {
        return [{ name, path, mtimeMs: statSync(path).mtimeMs }]
      } catch {
        return []
      }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))

  for (const stale of mains.slice(MIGRATION_BACKUPS_TO_KEEP)) {
    if (activeFallback && stale.path === activeFallback) {
      log.info('keeping the verified recovery point beyond ordinary retention', {
        path: stale.path,
      })
      continue
    }
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(join(dir, `${stale.name}${suffix}`), { force: true })
    }
  }
}
