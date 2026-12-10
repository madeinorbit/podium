/**
 * THE STORE-LIFECYCLE PORT [POD-6994, POD-6958 design 2.8, 2.9].
 *
 * Everything a store does to its database besides running repository statements:
 * opening the connection and the executor over it, bringing the schema to this build's
 * head, the one-time boot imports, switching the change capture on, the planner's
 * statistics, the traffic temp store, the transfer checkpoint and fence, the schema
 * identity a transfer verifies, the pre-migration backup's free-space check and the
 * recovery snapshots. `store.ts` calls the port's methods and never asks which engine
 * it runs on; {@link openStoreLifecycle} chooses the implementation once, from the
 * store's location (`storeEngineFor`).
 *
 * - SQLite ({@link openSqliteStoreLifecycle}, this file): the self-hosted and desktop
 *   store, exactly as it was before the port. Its steps are the functions below.
 * - Postgres (`./pg/store-lifecycle.ts`, loaded only for a Postgres location): the ledger
 *   check (migrating is a deploy step, design 2.7) and the capture switch; every other
 *   step is the platform's (backups, point-in-time recovery, autovacuum and
 *   autoanalyze) and does nothing there.
 */
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import { stateDir } from '@podium/runtime/config'
import { MACHINE_UPDATE_GRANT_ENV, readMachineUpdateJournal } from '@podium/runtime/machine-update'
import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { releaseCarriesNewMigrations } from '@podium/runtime/update-schema'
import {
  importUpdateSigningKey,
  readOrCreateUpdateSigningKey,
  type UpdateSigningKey,
} from '@podium/runtime/update-signing-key'
import { importEnrollmentLedger } from '../enrollment-ledger-import'
import { importFingerprintKey } from '../fingerprint-key-import'
import { importInstallationIdentity } from '../installation-identity-import'
import { importConfigSettings } from '../settings-config-import'
import {
  createBunStoreExecutor,
  foreignCommitCheck,
  SECOND_WRITER_PAUSE_MS,
  SECOND_WRITER_WAL_AUTOCHECKPOINT_PAGES,
  SecondWriterPausedError,
  SQLITE_BACKGROUND_WRITER_BUSY_RETRY,
} from '../store/executor/bun-driver'
import type { DriverSession, QueryClient } from '../store/executor/driver'
import type { RootStoreExecutor, StoreExecutorOptions } from '../store/executor/executor'
import type { StatementProbe } from '../store/executor/statement-probe'
import { sweepOldNativeLoginTransfers } from '../store/native-login-transfer-sweep'
import { openStoreDatabase, storeEngineFor } from '../store-database'
import {
  CAPTURE_TRIGGER_PREFIX,
  captureTriggerStatements,
  dropChangeCapture,
  installChangeCapture,
} from '../sync/capture-triggers'
import {
  type BackupPreflight,
  backupSpaceShortfall,
  freeDiskBytes,
  measureBackupSpace,
} from './backup'
import { type BackupSeedOutcome, discardBackupSeed, writeBackupSeed } from './backup-seed'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import {
  appliedDrizzleNames,
  latestAppliedMigration,
  runDrizzleMigrations,
  UPGRADE_SPACE_FACTOR,
} from './index'
import { SnapshotVerifier, type SnapshotVerifierDeps } from './snapshot-verifier'

const log = createLogger('server:migrations')

/** The executor's report sinks, which the store defines once for every engine. */
export type StoreLifecycleSinks = Pick<
  StoreExecutorOptions<QueryClient>,
  'watchdog' | 'effectSink' | 'onRefusal'
>

/** What a store's lifecycle is opened with. */
export interface StoreLifecycleOptions {
  /** A store that must not be written (a recovery-only boot): no capture switch-off. */
  readonly queryOnly: boolean
  /**
   * The workspace the boot imports write into (the self-hosted install's). A SQLite file's
   * boot needs it; a Postgres store opened for many workspaces names none (POD-8089).
   */
  readonly bootWorkspace?: WorkspaceId
  readonly sinks: StoreLifecycleSinks
  /** The recovery-snapshot verifier's seams (SQLite). */
  readonly snapshotVerifier: SnapshotVerifierDeps
  /**
   * Postgres only: apply pending migrations at boot instead of refusing a database
   * that is behind (tests and local development; on hosted, migrating is a deploy
   * step, design 2.7). SQLite always migrates at boot.
   */
  readonly migrateAtBoot?: boolean
  /** Postgres only: the connection pool's size. */
  readonly poolSize?: number
  /**
   * Postgres only: a statement probe attached before the store's first statement, so a
   * count covers the boot itself (a test's; POD-8089). A probe attached after the open
   * misses it: the connection key it attaches to is made here.
   */
  readonly bootStatementProbe?: StatementProbe
  /** Postgres only: when a growing write transaction re-plans (`PgDriverOptions`). */
  readonly replanRowsWritten?: number | null
  /** A boot stage's timing, reported as `store.ts` reports its own. */
  readonly stage: (name: string, startedAt: number) => void
  /**
   * SQLITE ONLY (POD-7704): open as a SECOND WRITER of a file a server's store already
   * booted: from a second server process, with its own connection. Nothing of the boot runs (no migration, import, capture install, planner
   * statistics or snapshot work): the file is checked to be at this build's head with its
   * change capture installed, and refused otherwise. It writes as a background writer
   * (`SqliteWriterOptions`: a gap between its transactions, a longer wait for the lock).
   */
  readonly secondWriter?: boolean
  /**
   * POD-7766 — open the store READ ONLY, for the Sync process: SQLite, a read-only connection
   * with `query_only` on, to a file a server booted (checked as a second writer's is);
   * Postgres, sessions whose transactions are read only, with no migration and no write at
   * open. Nothing of the boot runs, and a write on this store fails at the engine.
   */
  readonly readOnly?: boolean
  /**
   * Postgres only, hosted (POD-8093): each workspace's reads hold at most three of the pool's
   * read connections at once, except a workspace `exempt` names (one held permanently).
   */
  readonly workspaceReads?: { exempt(workspaceId: string): boolean }
}

/**
 * One store's lifecycle, opened. The executor is the one every repository binds to;
 * the methods run on its exclusive lane where they touch the database.
 */
export interface StoreLifecycle {
  readonly executor: RootStoreExecutor<QueryClient>
  /**
   * The object the store's statement probe hub is keyed by (`statementProbeHubFor`):
   * the SQLite handle, or on Postgres an object of the driver's. Tests count a store's
   * statements through it; on Postgres it is not a database handle and refuses use.
   */
  readonly connection: SqlDatabase
  /** The migrations this open applied, in order. */
  readonly applied: readonly string[]
  /**
   * Run `listener` when another connection committed to the database since this store's
   * connection last looked (POD-7704: a SQLite file's second writer). Seen when a lease
   * opens, when a write transaction takes the lock (before its body runs), and whenever
   * {@link checkForeignCommit} runs. A Postgres store never calls it. Returns the
   * unsubscribe.
   */
  onForeignCommit(listener: () => void): () => void
  /**
   * Look now whether another connection committed (SQLite: one `PRAGMA data_version`, no
   * I/O), and run the {@link onForeignCommit} listeners if so. Synchronous, for a cache that
   * serves without opening a lease. A no-op on Postgres.
   */
  checkForeignCommit(): void
  /** Whether the store keeps planner statistics of its own (a SQLite file does). */
  readonly keepsPlannerStatistics: boolean
  /**
   * Whether the database can hold the pre-identity credential and invitation tables the
   * boot imports once (`identity/ensure-local-identity.ts`). A SQLite install may (the
   * retirement migration drops them after the import); a Postgres baseline never had them.
   */
  readonly legacyIdentityStorage: boolean
  /**
   * DERIVED CHANGE CAPTURE ON (POD-6920): from here a transaction that does not drain
   * what it captured cannot commit. Until then a write captures nothing that reaches a
   * commit: SQLite has no capture triggers, and Postgres drops a transaction's capture
   * rows before its COMMIT.
   */
  attachChangeCapture(): Promise<void>
  refreshPlannerStatistics(when: 'open' | 'periodic'): Promise<void>
  /** The connection settings for serving traffic, once nothing in the boot builds an index. */
  serveTraffic(): Promise<void>
  /** The newest applied migration's name, which a transfer target verifies. */
  schemaVersionForTransfer(): Promise<string>
  /** Make the database file complete on its own before a transfer snapshot. */
  checkpointForTransfer(): Promise<void>
  /** Hold or release the transfer write fence, on the caller's exclusive-lane session. */
  setTransferFence(session: DriverSession, held: boolean): Promise<void>
  /** Apply the identity storage retirement once the local import committed its receipt. */
  retireImportedIdentityStorage(): Promise<void>
  /** Can this disk hold the pre-migration backup the successor takes at boot? */
  preflightUpdateBackup(): BackupPreflight
  /**
   * Copy the database, while it serves, into the seed the successor's boot backup
   * starts from (`backup-seed.ts`), when the release declares a migration this
   * database has not applied (or declares nothing). Best effort; never throws.
   */
  seedUpdateBackup(target: {
    schema?: { migrations?: readonly string[] }
  }): Promise<BackupSeedOutcome>
  /** Remove a seed an update that will not restart has left behind. */
  discardUpdateBackupSeed(): void
  /** The newest verified recovery snapshot's path, from metadata only. */
  latestDatabaseSnapshot(): string | undefined
  /** Reconcile the snapshot catalogue and queue at most one verifier; whether one started. */
  discoverDatabaseSnapshots(): boolean
  /** Stop the snapshot verifier; resolves when its child has exited. */
  closeSnapshots(): Promise<void>
  /**
   * The installation's update signing key, read or (when `allowCreate`) minted, in the
   * store's `server_secrets` (`@podium/runtime/update-signing-key`).
   */
  updateSigningKey(opts: { allowCreate: boolean }): Promise<UpdateSigningKey>
}

/**
 * Open the lifecycle of the store at `location`: a SQLite file path (`:memory:`
 * included) or a `postgres://` URL. The one place the store's engine decides which
 * implementation runs; the Postgres one (and postgres.js with it) loads only here.
 */
export async function openStoreLifecycle(
  location: string,
  options: StoreLifecycleOptions,
): Promise<StoreLifecycle> {
  if (storeEngineFor(location) === 'pg') {
    const { openPgStoreLifecycle } = await import('./pg/store-lifecycle')
    return await openPgStoreLifecycle(location, options)
  }
  if (options.readOnly === true) return await openSqliteReaderLifecycle(location, options)
  if (options.secondWriter === true) return await openSqliteSecondWriterLifecycle(location, options)
  return await openSqliteStoreLifecycle(location, options)
}

/** The listeners of {@link StoreLifecycle.onForeignCommit}, each isolated from the others. */
function foreignCommitListeners(): {
  readonly notify: () => void
  readonly subscribe: (listener: () => void) => () => void
} {
  const listeners = new Set<() => void>()
  return {
    notify() {
      for (const listener of [...listeners]) {
        try {
          listener()
        } catch (error) {
          log.warn('a foreign-commit listener threw', { err: error })
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

/**
 * The SQLite store's lifecycle: the boot `store.ts` ran before the port, step for step.
 * The capture triggers come off, the chain migrates on the boot connection with its
 * backup, the boot imports run, and a file store then reopens on a fresh connection
 * with foreign keys enforced (an in-memory store keeps its migrated handle: reopening
 * would lose it).
 */
export async function openSqliteStoreLifecycle(
  path: string,
  options: StoreLifecycleOptions,
): Promise<StoreLifecycle> {
  // A hosted process names no workspace (POD-8102): it migrates and imports the install's
  // receipts, and no workspace's old files (a hosted file has none).
  const { sinks, stage, bootWorkspace } = options
  const memory = path === ':memory:'
  if (!memory) mkdirSync(dirname(path), { recursive: true })
  const foreign = foreignCommitListeners()
  let checkForeignCommit = () => {}
  const openStarted = performance.now()
  let database = await openStoreDatabase(path)
  stage('store open', openStarted)
  let executor = createBunStoreExecutor({ database, startOpen: true, ...sinks })
  let applied: string[]
  try {
    applied = await executor.exclusive(async (session) => {
      // The change capture triggers come off before anything migrates or
      // repairs: those writes bump `sync_kind` rather than reach the log, and
      // a trigger left by the last boot would refuse them (POD-6920).
      if (!options.queryOnly) await dropChangeCapture(session)
      const migrationStarted = performance.now()
      const result = migrateStoreConnection(database, path)
      stage('migrations', migrationStarted)
      const importsStarted = performance.now()
      const directory = memory ? undefined : dirname(path)
      // The settings blob and the fingerprint key are the boot workspace's
      // (POD-7013); the import receipts stay the install's.
      if (bootWorkspace !== undefined) {
        importConfigSettings(database, bootWorkspace, directory)
        importFingerprintKey(database, bootWorkspace, directory)
      }
      importInstallationIdentity(database, directory)
      if (directory !== undefined) {
        if (bootWorkspace !== undefined) importEnrollmentLedger(database, directory, bootWorkspace)
        importUpdateSigningKey(database, directory)
      }
      // Before anything else opens the file: the sweep checkpoints the WAL.
      if (!options.queryOnly) sweepOldNativeLoginTransfers(database)
      stage('imports', importsStarted)
      return result
    })
    if (!memory) {
      // Migration owns its connection, including the OFF/ON bracket. Runtime
      // begins on a fresh connection with enforcement enabled. It is a WRITER
      // connection (POD-7704): it waits for the file's write lock without blocking
      // the event loop, and sees a second writer's commits.
      await executor.close()
      database = openDatabase(path)
      checkForeignCommit = foreignCommitCheck(database, foreign.notify)
      executor = createBunStoreExecutor({
        database,
        startOpen: true,
        ...sinks,
        writer: { checkForeignCommit },
      })
      const runtime = database
      await executor.exclusive(async () => configureStoreConnection(runtime))
    }
  } catch (error) {
    await executor.close()
    throw error
  }
  const db = database
  const store = executor
  const snapshotVerifier = new SnapshotVerifier(path, options.snapshotVerifier)
  return {
    executor: store,
    connection: db,
    applied,
    onForeignCommit: foreign.subscribe,
    checkForeignCommit: () => checkForeignCommit(),
    keepsPlannerStatistics: !memory,
    legacyIdentityStorage: true,
    async attachChangeCapture() {
      await store.exclusive(async (session) => await installChangeCapture(session))
    },
    async refreshPlannerStatistics(when) {
      await store.exclusive(
        async (session) =>
          await withFileTempStore(session, () => refreshPlannerStatistics(session, when)),
      )
    },
    async serveTraffic() {
      await store.exclusive(async (session) => await serveTrafficTempStore(session))
    },
    async schemaVersionForTransfer() {
      return await store.exclusive(async () => {
        const name = latestAppliedMigration(db)
        if (name === undefined) throw new Error('database migration identity is unavailable')
        return name
      })
    },
    async checkpointForTransfer() {
      await store.exclusive(async (session) => await checkpointStore(session))
    },
    async setTransferFence(session, held) {
      await setStoreTransferFence(session, held)
    },
    async retireImportedIdentityStorage() {
      await store.exclusive(async () => retireImportedIdentityStorage(db))
    },
    preflightUpdateBackup() {
      if (memory) return { ok: true }
      const shortfall = backupSpaceShortfall(measureBackupSpace(path))
      return shortfall === undefined ? { ok: true } : { ok: false, detail: shortfall }
    },
    async seedUpdateBackup(target) {
      if (memory) return { seeded: false, reason: 'in-memory store', ms: 0 }
      const outcome = await seedBackupFor(resolve(path), target, async () => [
        ...(await store.exclusive(async () => appliedDrizzleNames(db))),
      ])
      if (outcome.seeded)
        log.info('pre-migration backup seed written', { bytes: outcome.bytes, ms: outcome.ms })
      else log.info('no pre-migration backup seed', { reason: outcome.reason, ms: outcome.ms })
      return outcome
    },
    discardUpdateBackupSeed() {
      if (!memory) discardBackupSeed(resolve(path))
    },
    latestDatabaseSnapshot() {
      return memory ? undefined : snapshotVerifier.verifiedFallbackPath()
    },
    discoverDatabaseSnapshots() {
      return memory ? false : snapshotVerifier.discoverAndQueue()
    },
    async closeSnapshots() {
      await snapshotVerifier.close()
    },
    // The state directory's database, on its own short connection, as the server
    // always read it.
    updateSigningKey: async (opts) => readOrCreateUpdateSigningKey(stateDir(), opts),
  }
}

/**
 * Why a second writer refuses to open: the loop store has not booted this file to this
 * build's schema with its change capture on. A write from such a connection could miss
 * the capture (an undrained write the log never sees) or meet a schema it was not built
 * for, so the second writer does not start rather than write.
 */
export class SecondWriterRefusedError extends Error {
  constructor(reason: string) {
    super(`the second writer cannot open the store: ${reason}`)
    this.name = 'SecondWriterRefusedError'
  }
}

/** How long a second writer's open waits for a booting server to install its capture. */
export const SECOND_WRITER_OPEN_WAIT_MS = 60_000

/**
 * WHAT A SECOND WRITER CHECKS BEFORE IT WRITES (POD-7704). It writes only into a file at this
 * build's migration head with its change capture installed: a write while the capture triggers
 * are off (the server's boot drops them, migrates and installs them again) would change rows
 * the change log never hears about. Checked fully at open, and inside the write lock of every
 * transaction when `PRAGMA schema_version` moved since the last check (one read of the file
 * header; a schema change is what can remove a trigger or move the head):
 *
 * - the capture is incomplete: {@link SecondWriterPausedError}. The transaction rolls back
 *   and the scheduler retries it as it retries a held lock, so the writer waits out the boot.
 * - the file's migration head is not this build's: {@link SecondWriterRefusedError}. A newer
 *   server migrated the file; this writer must be restarted with that build.
 */
export function secondWriterGuard(database: SqlDatabase): {
  readonly check: () => void
  readonly checkIfSchemaMoved: () => void
} {
  const schemaVersion = database.prepare('PRAGMA schema_version')
  const triggers = database.prepare(
    `SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND substr(name, 1, ${CAPTURE_TRIGGER_PREFIX.length}) = '${CAPTURE_TRIGGER_PREFIX}'`,
  )
  const head = DRIZZLE_MIGRATIONS[DRIZZLE_MIGRATIONS.length - 1]?.name
  const expected = captureTriggerStatements().length
  const version = () => Number((schemaVersion.get() as { schema_version: number }).schema_version)
  let checkedAt: number | undefined
  const check = () => {
    const at = version()
    const applied = latestAppliedMigration(database)
    if (applied !== head) {
      throw new SecondWriterRefusedError(
        `the file's newest migration is ${applied ?? 'none'}, this build's is ${head}`,
      )
    }
    const installed = Number((triggers.get() as { n: number }).n)
    if (installed !== expected) {
      throw new SecondWriterPausedError(
        `the change capture is not installed (${installed} of ${expected} triggers)`,
      )
    }
    checkedAt = at
  }
  return {
    check,
    checkIfSchemaMoved() {
      if (version() !== checkedAt) check()
    },
  }
}

/**
 * THE SECOND WRITER'S LIFECYCLE (POD-7704): the own connection of a second server process
 * to the file a server's store booted. It runs none of the boot: the
 * server migrated the file, ran the imports and installed the change capture, which are
 * triggers in the file and so capture this connection's writes too. It checks that, and
 * refuses otherwise. It keeps no planner statistics and takes no snapshot, checkpoint,
 * fence or backup: those are the booting store's, which owns the file's lifecycle.
 */
export async function openSqliteSecondWriterLifecycle(
  path: string,
  options: StoreLifecycleOptions,
): Promise<StoreLifecycle> {
  if (path === ':memory:') {
    throw new SecondWriterRefusedError('an in-memory database has no second connection')
  }
  const foreign = foreignCommitListeners()
  const database = await openStoreDatabase(path)
  let checkForeignCommit = () => {}
  let executor: RootStoreExecutor<QueryClient> | undefined
  try {
    const journal = database.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
    if (journal.journal_mode.toLowerCase() !== 'wal') {
      throw new SecondWriterRefusedError(`the file is in ${journal.journal_mode} mode, not WAL`)
    }
    database.exec('PRAGMA foreign_keys = ON')
    // It checkpoints before the server would, in its own process (see the constant).
    database.exec(`PRAGMA wal_autocheckpoint = ${SECOND_WRITER_WAL_AUTOCHECKPOINT_PAGES}`)
    const guard = secondWriterGuard(database)
    // A server that is booting has its capture off for a while: wait for it, boundedly.
    const waitUntil = performance.now() + SECOND_WRITER_OPEN_WAIT_MS
    for (;;) {
      try {
        guard.check()
        break
      } catch (error) {
        if (!(error instanceof SecondWriterPausedError) || performance.now() > waitUntil) {
          throw error instanceof SecondWriterPausedError
            ? new SecondWriterRefusedError(error.message)
            : error
        }
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    }
    checkForeignCommit = foreignCommitCheck(database, foreign.notify)
    executor = createBunStoreExecutor({
      database,
      startOpen: true,
      ...options.sinks,
      writer: {
        checkForeignCommit,
        insideLock: guard.checkIfSchemaMoved,
        pauseBetweenTransactionsMs: SECOND_WRITER_PAUSE_MS,
        busyRetry: SQLITE_BACKGROUND_WRITER_BUSY_RETRY,
      },
    })
    await executor.exclusive(async (session) => await serveTrafficTempStore(session))
  } catch (error) {
    if (executor === undefined) database.close()
    else await executor.close()
    throw error
  }
  const store = executor
  const notHere = (what: string) => async (): Promise<never> => {
    throw new Error(`${what} is the loop store's, not a second writer's`)
  }
  return {
    executor: store,
    connection: database,
    applied: [],
    onForeignCommit: foreign.subscribe,
    checkForeignCommit: () => checkForeignCommit(),
    keepsPlannerStatistics: false,
    // The imports of the pre-identity tables are the loop's boot.
    legacyIdentityStorage: false,
    // Checked at open; the triggers are the file's, installed by the loop's boot.
    async attachChangeCapture() {},
    async refreshPlannerStatistics() {},
    async serveTraffic() {},
    schemaVersionForTransfer: notHere('the transfer'),
    checkpointForTransfer: notHere('the transfer'),
    setTransferFence: notHere('the transfer fence'),
    // The file is at this build's newest migration (checked at open), so the retirement,
    // which is the migrations, has run: nothing is left to apply, as on Postgres.
    async retireImportedIdentityStorage() {},
    preflightUpdateBackup: () => ({ ok: false, detail: 'not on a second writer' }),
    seedUpdateBackup: async () => ({ seeded: false, reason: 'not on a second writer', ms: 0 }),
    discardUpdateBackupSeed() {},
    latestDatabaseSnapshot: () => undefined,
    discoverDatabaseSnapshots: () => false,
    async closeSnapshots() {},
    // The booting server created the key in this file's `server_secrets`: read it, never
    // mint one. On this connection, inside an exclusive lease so nothing else runs on it.
    updateSigningKey: async () =>
      await store.exclusive(async () =>
        readOrCreateUpdateSigningKey(database, { allowCreate: false }),
      ),
  }
}

/**
 * THE READER'S LIFECYCLE (POD-7766): the Sync process's own connection to the file a server's
 * store booted, opened read only (`SQLITE_OPEN_READONLY`, then `PRAGMA query_only`): a write on
 * it fails in SQLite, whatever code asks for it. It runs none of the boot and is checked as a
 * second writer is (`secondWriterGuard`: the file at this build's head, its change capture
 * installed). It sees the writers' commits (`data_version`) so memory derived from rows is
 * dropped as on a second writer.
 */
export async function openSqliteReaderLifecycle(
  path: string,
  options: StoreLifecycleOptions,
): Promise<StoreLifecycle> {
  if (path === ':memory:') {
    throw new SecondWriterRefusedError('an in-memory database has no second connection')
  }
  const foreign = foreignCommitListeners()
  const database = openDatabase(path, { readOnly: true })
  let executor: RootStoreExecutor<QueryClient> | undefined
  let checkForeignCommit = () => {}
  try {
    database.exec('PRAGMA query_only = ON')
    database.exec(`PRAGMA busy_timeout = ${READER_BUSY_TIMEOUT_MS}`)
    const guard = secondWriterGuard(database)
    const waitUntil = performance.now() + SECOND_WRITER_OPEN_WAIT_MS
    for (;;) {
      try {
        guard.check()
        break
      } catch (error) {
        if (!(error instanceof SecondWriterPausedError) || performance.now() > waitUntil) {
          throw error instanceof SecondWriterPausedError
            ? new SecondWriterRefusedError(error.message)
            : error
        }
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    }
    checkForeignCommit = foreignCommitCheck(database, foreign.notify)
    // `writer` only for its lease-open hook: seeing another connection's commit. The connection
    // takes no write lock; a write transaction on it fails at its first statement.
    executor = createBunStoreExecutor({
      database,
      startOpen: true,
      ...options.sinks,
      writer: { checkForeignCommit },
    })
  } catch (error) {
    if (executor === undefined) database.close()
    else await executor.close()
    throw error
  }
  const store = executor
  const notHere = (what: string) => async (): Promise<never> => {
    throw new Error(`${what} is the loop store's, not a reader's`)
  }
  return {
    executor: store,
    connection: database,
    applied: [],
    onForeignCommit: foreign.subscribe,
    checkForeignCommit: () => checkForeignCommit(),
    keepsPlannerStatistics: false,
    legacyIdentityStorage: false,
    async attachChangeCapture() {},
    async refreshPlannerStatistics() {},
    async serveTraffic() {},
    schemaVersionForTransfer: notHere('the transfer'),
    checkpointForTransfer: notHere('the transfer'),
    setTransferFence: notHere('the transfer fence'),
    async retireImportedIdentityStorage() {},
    preflightUpdateBackup: () => ({ ok: false, detail: 'not on a reader' }),
    seedUpdateBackup: async () => ({ seeded: false, reason: 'not on a reader', ms: 0 }),
    discardUpdateBackupSeed() {},
    latestDatabaseSnapshot: () => undefined,
    discoverDatabaseSnapshots: () => false,
    async closeSnapshots() {},
    updateSigningKey: async () =>
      await store.exclusive(async () =>
        readOrCreateUpdateSigningKey(database, { allowCreate: false }),
      ),
  }
}

/** How long a reader's statement waits on a writer's checkpoint lock before it fails. */
const READER_BUSY_TIMEOUT_MS = 5_000

/**
 * Seed the successor's boot backup unless the release provably carries no migration
 * this database lacks: then the successor boots with nothing pending and takes no
 * backup. A release that declares nothing is seeded (it may migrate).
 */
export async function seedBackupFor(
  dbPath: string,
  target: { schema?: { migrations?: readonly string[] } },
  readApplied: () => Promise<string[]>,
  freeBytes: (dir: string) => number = freeDiskBytes,
): Promise<BackupSeedOutcome> {
  const started = performance.now()
  if (releaseCarriesNewMigrations(target, await readApplied()) === false) {
    discardBackupSeed(dbPath)
    return {
      seeded: false,
      reason: 'the release carries no new migration',
      ms: performance.now() - started,
    }
  }
  // THE BOOT'S OWN REQUIREMENT (review F1): below it the boot refuses the upgrade
  // anyway, so a seed would only take disk from the server that is still serving.
  // At or above it, the serving database keeps at least 1.5 times its size free
  // after the seed.
  const requiredBytes = Math.ceil(UPGRADE_SPACE_FACTOR * measureBackupSpace(dbPath).needed)
  return await writeBackupSeed(dbPath, { requiredBytes, freeBytes })
}

/** Connection setup and migration bracket, owned by the exclusive boot lane. */
export function configureStoreConnection(db: SqlDatabase): void {
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('PRAGMA foreign_keys = ON')
}

export function migrateStoreConnection(db: SqlDatabase, path: string): string[] {
  configureStoreConnection(db)
  const runtimeDir = join(stateDir(), 'runtime')
  // Pin the current grant before running SQL; a later executor transition must
  // not attribute this batch to another update. In-memory test stores are not updates.
  const inheritedGrantId = process.env[MACHINE_UPDATE_GRANT_ENV]
  const journal =
    path === ':memory:' || inheritedGrantId ? undefined : readMachineUpdateJournal(runtimeDir)
  const grantId =
    inheritedGrantId ??
    (journal && ['activating', 'restarting'].includes(journal.phase)
      ? journal.grant.grantId
      : undefined)
  const update = path !== ':memory:' && grantId ? { runtimeDir, grantId } : undefined
  // This bracket belongs to this connection, OUTSIDE drizzle's transaction.
  // Inside BEGIN, foreign_keys is a no-op and a rebuild can delete child rows.
  return withMigrationForeignKeysDisabled(db, () =>
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS, {
      dbPath: path === ':memory:' ? undefined : resolve(path),
      update,
    }),
  )
}

/** The initial migration pass already captured the pre-import backup. */
export function retireImportedIdentityStorage(db: SqlDatabase): string[] {
  return withMigrationForeignKeysDisabled(db, () => runDrizzleMigrations(db, DRIZZLE_MIGRATIONS))
}

export function withMigrationForeignKeysDisabled<T>(db: SqlDatabase, migrate: () => T): T {
  db.exec('PRAGMA foreign_keys = OFF')
  try {
    return migrate()
  } finally {
    db.exec('PRAGMA foreign_keys = ON')
  }
}

export async function checkpointStore(session: DriverSession): Promise<void> {
  await session.execute({
    sql: 'PRAGMA wal_checkpoint(TRUNCATE)',
    params: [],
    method: 'all',
    intent: 'write',
  })
}

/**
 * THE PLANNER'S STATISTICS [POD-6148, server data design §3 rule 3].
 *
 * Without `sqlite_stat1` the planner guesses every table's size and every
 * index's selectivity, so it may seek on a column most rows share (a
 * `deleted_at IS NULL`) instead of the key a query names. The live database
 * had never been analysed. SQLite's guidance for a long-lived connection is
 * `PRAGMA optimize=0x10002` when it opens and plain `PRAGMA optimize`
 * periodically (https://sqlite.org/pragma.html#pragma_optimize); both
 * re-analyse only the tables whose statistics are missing or stale, and
 * `analysis_limit` bounds each ANALYZE to a sample of every index, so a pass
 * costs milliseconds whatever the database size.
 *
 * ON THE EXCLUSIVE LANE, NEVER IN A TRANSACTION. ANALYZE writes
 * `sqlite_stat1`, and statistics written inside a transaction would commit or
 * roll back with whatever that transaction was doing. The caller passes the
 * exclusive lane's session, which `exclusive()` refuses to hand out from
 * inside a transaction scope, and the lane opens no transaction of its own.
 */
export const ANALYSIS_LIMIT = 1000

/** How often a running server refreshes the statistics (SQLite suggests hourly to daily). */
export const PLANNER_STATISTICS_INTERVAL_MS = 60 * 60 * 1000

/**
 * A TABLE ANALYSED WHILE TINY KEEPS NO STATISTICS [POD-6223].
 *
 * Statistics describe the table as it was when analysed, and `PRAGMA optimize`
 * re-analyses a table only once its size has changed tenfold, and only when it
 * runs (at boot and hourly). A table analysed at one row and grown to ten
 * thousand in between is planned as one row: the `podium_events` drain
 * (`kind = ? AND id > ? ORDER BY id`) read the whole table instead of
 * `idx_podium_events_kind`, linear in the table. Across the audited queries,
 * statistics from a one-row table turn 137 of them into whole-table scans
 * (`query-plan-audit.test.ts`). With no statistics for a table the planner
 * assumes a large one and takes its indexes, the plans the audit checks.
 *
 * So after each refresh, every table whose statistics count fewer than
 * {@link PLANNER_STATISTICS_ROW_FLOOR} rows loses them, and the connection
 * reloads what remains. Optimize re-analyses such a table at its next run (an
 * index with no statistics is always stale); below the floor it is dropped
 * again, which costs an ANALYZE of a few hundred rows, and from the floor up
 * its statistics stay. The floor is where statistics stop misleading: from it
 * up, a table described at that size plans every audited query by index.
 */
export const PLANNER_STATISTICS_ROW_FLOOR = 1000

export async function refreshPlannerStatistics(
  session: DriverSession,
  when: 'open' | 'periodic',
): Promise<void> {
  const run = async (sql: string): Promise<void> => {
    await session.execute({ sql, params: [], method: 'run', intent: 'write' })
  }
  await run(`PRAGMA analysis_limit = ${ANALYSIS_LIMIT}`)
  if (when === 'periodic') {
    await run('PRAGMA optimize')
    await forgetTinyTables(session)
    return
  }
  // A database that has never been analysed gets its statistics now, in full
  // (each index sampled up to the limit), rather than whenever optimize judges
  // a table stale; after that, optimize keeps them current.
  const analysed = await session.execute({
    sql: "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1'",
    params: [],
    method: 'all',
    intent: 'read',
  })
  if (analysed.rows.length === 0) await run('ANALYZE')
  await run('PRAGMA optimize = 0x10002')
  await forgetTinyTables(session)
}

/**
 * Drop the statistics of every table analysed below the floor. A row's `stat`
 * starts with the rows its index held; a table's size is its largest (a
 * partial index holds fewer), so a large table keeps the row of a small
 * partial index. The planner reads `sqlite_stat1` when the schema loads;
 * `ANALYZE sqlite_schema` reloads it on this connection.
 */
async function forgetTinyTables(session: DriverSession): Promise<void> {
  const tiny = await session.execute({
    sql: `SELECT tbl FROM sqlite_stat1 GROUP BY tbl HAVING max(CAST(stat AS INTEGER)) < ?`,
    params: [PLANNER_STATISTICS_ROW_FLOOR],
    method: 'all',
    intent: 'read',
  })
  if (tiny.rows.length === 0) return
  await session.execute({
    sql: `DELETE FROM sqlite_stat1 WHERE tbl IN (
      SELECT tbl FROM sqlite_stat1 GROUP BY tbl HAVING max(CAST(stat AS INTEGER)) < ?)`,
    params: [PLANNER_STATISTICS_ROW_FLOOR],
    method: 'run',
    intent: 'write',
  })
  await session.execute({
    sql: 'ANALYZE sqlite_schema',
    params: [],
    method: 'run',
    intent: 'write',
  })
}

/**
 * SAVEPOINT JOURNALS STAY IN MEMORY WHILE THE STORE SERVES TRAFFIC [POD-6232].
 *
 * A page first written inside a savepoint is copied to the sub-journal, which
 * SQLite keeps in memory up to 64 KiB and then spills to a temp file: a create,
 * an unlink, the 64 KiB and a close, inside whichever statement crosses the
 * line. A session rename nests two savepoints (its commit inside the rename's
 * own transaction, the change append inside the commit), and the five sessions
 * indexes of POD-6160 put that write past the line: the change-log insert went
 * from 57 to 247 µs on that path. The server creates no temp tables, so this
 * moves the sub-journals and the planner's temp b-trees.
 *
 * NOT FOR MIGRATIONS OR MAINTENANCE. An index build sorts in temp, and the one
 * over the 2 GB `applied_mutations` table must be able to spill to disk. So the
 * store switches only once it is open for traffic (after the migrations, the
 * boot repairs, the full-text setup and the opening statistics), and
 * maintenance on a running store runs inside {@link withFileTempStore}.
 * Both run on the exclusive lane: SQLite refuses the change inside a
 * transaction.
 */
export async function serveTrafficTempStore(session: DriverSession): Promise<void> {
  await session.execute({
    sql: 'PRAGMA temp_store = MEMORY',
    params: [],
    method: 'run',
    intent: 'write',
  })
}

/** Run maintenance with temp files on disk, then put back what the connection had. */
export async function withFileTempStore<T>(
  session: DriverSession,
  step: () => Promise<T>,
): Promise<T> {
  const current = await session.execute({
    sql: 'PRAGMA temp_store',
    params: [],
    method: 'get',
    intent: 'read',
  })
  const before = (current.rows[0] as { temp_store: number } | undefined)?.temp_store ?? 0
  await session.execute({
    sql: 'PRAGMA temp_store = FILE',
    params: [],
    method: 'run',
    intent: 'write',
  })
  try {
    return await step()
  } finally {
    await session.execute({
      sql: `PRAGMA temp_store = ${before}`,
      params: [],
      method: 'run',
      intent: 'write',
    })
  }
}

export async function setStoreTransferFence(session: DriverSession, held: boolean): Promise<void> {
  await session.execute({
    sql: held ? 'PRAGMA query_only = ON' : 'PRAGMA query_only = OFF',
    params: [],
    method: 'run',
    intent: 'write',
  })
}
