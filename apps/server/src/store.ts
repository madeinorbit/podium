import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { blobKey } from '@podium/blob-store'
import type { IdentityDatabase, PgDb, SqliteDb } from '@podium/identity'
import { type CountedLimits, createCountedLimits } from '@podium/identity'
import { createLogger } from '@podium/logger'
import { runOutsideLogContext } from '@podium/logger/node'
import { asMachineId, type MachineId, type UserId, type WorkspaceId } from '@podium/model'
import { QUEUED_MESSAGE_MAX_AGE_MS } from '@podium/protocol'
import { stateDir } from '@podium/runtime/config'
import type { InstallationIdentity } from '@podium/runtime/installation-identity'
import { resolveInstanceId } from '@podium/runtime/instance'
import { reportLifecycleProgress } from '@podium/runtime/lifecycle-channel'
import type { SqlDatabase } from '@podium/runtime/sqlite'
import type { UpdateSigningKey } from '@podium/runtime/update-signing-key'
import { fileKeyProvider, resolveVaultKeyPath } from '@podium/runtime/vault-key'
import { SyncRepository } from '@podium/sync'
import { bootStage } from './boot-timing'
import { isFeatureEnabled } from './features'
import type { HostMachine } from './host-machine'
import { IDENTITY_CODE_EXPIRY, IDENTITY_INVITATION_EXPIRY } from './identity/expiry-refs'
import type { BackupPreflight } from './migrations/backup'
import type { BackupSeedOutcome } from './migrations/backup-seed'
import { measureCompactionSpace } from './migrations/legacy-compaction-space'
import {
  planSnapshotScrub,
  SNAPSHOT_SCRUB_ATTEMPTS,
  type SnapshotFailure,
  type SnapshotStamp,
} from './migrations/legacy-snapshot-scrub'
import type { SnapshotVerifierDeps } from './migrations/snapshot-verifier'
import {
  openStoreLifecycle,
  PLANNER_STATISTICS_INTERVAL_MS,
  type StoreLifecycle,
} from './migrations/store-lifecycle'
import { syncServerTables } from './migrations/sync-server-tables'
import { CREDENTIAL_EXPIRY, credentialExpiryDue } from './modules/credentials/expiry'
import { importLegacyCredentials, legacyValuesToDestroy } from './modules/credentials/legacy-import'
import { SECRETS_SEAL } from './modules/credentials/secrets-seal'
import { Vault } from './modules/credentials/vault'
import { VAULT_REWRAP } from './modules/credentials/vault-rewrap'
import {
  ARTIFACT_UPLOAD_EXPIRY,
  PENDING_UPLOAD_EXPIRY,
  scheduleUploadExpiry,
} from './modules/files/cleanup-refs'
import { deleteBlobsLater } from './modules/files/delete-blobs-later'
import { boundFileStorage } from './modules/files/job-storage'
import { scheduleHousekeeping } from './modules/housekeeping/schedule'
import { scheduleJob, wakeJobKind } from './modules/jobs/schedule'
import { MACHINE_DIAGNOSTIC_JOB } from './modules/machines/diagnostic-job-ref'
import { messageDeliveryJobs } from './modules/messages/delivery-job-schedule'
import { OPERATIONS_CLEANUP } from './modules/operations/cleanup'
import { OperationStore } from './modules/operations/store'
import { UpdateRecoveryStore } from './modules/updates/recovery-store'
import { savedReadingName } from './saved-reading-name'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { SELF_HOSTED_CAPABILITIES, type ServerCapabilities } from './server-mode'
import { AgentBranchesRepository } from './store/agent-branches'
import { AgentProfilesRepository } from './store/agent-profiles'
import { ArtifactUploadsRepository } from './store/artifact-uploads'
import { AssistantAlertsRepository } from './store/assistant-alerts'
import { AssistantConnectionsRepository } from './store/assistant-connections'
import { AutomationsRepository } from './store/automations'
import { BlobDeletionsRepository } from './store/blob-deletions'
import { ChatBodiesRepository, deleteChatBodiesOfSession } from './store/chat-bodies'
import { ChatHistoryRepository } from './store/chat-history'
import { ChatItemsRepository } from './store/chat-items'
import { ChatPacksRepository, deleteChatPacksOfSession } from './store/chat-packs'
import { ChatgptSignInAttemptsRepository } from './store/chatgpt-sign-in-attempts'
import { CheckoutsRepository } from './store/checkouts'
import { CloudMachinesRepository } from './store/cloud-machines'
import { ConcertmasterRepository } from './store/concertmaster'
import { ConversationsRepository } from './store/conversations'
import { CredentialSignInAttemptsRepository } from './store/credential-sign-in-attempts'
import { CredentialsRepository, type VaultKeyCheck } from './store/credentials'
import {
  workspaceActiveMemberOfAccount,
  workspaceFeedIdentity,
  workspaceMemberExists,
} from './store/database'
import { EffectsRepository } from './store/effects'
import { EventsRepository } from './store/events'
import type { QueryClient, StoreRefusal, WatchdogOptions } from './store/executor'
import { dialectOf } from './store/executor/dialect-prepared'
import {
  type RootStoreExecutor,
  type StoreContext,
  workspaceContext,
} from './store/executor/executor'
import type { StatementProbe } from './store/executor/statement-probe'
import {
  fleetDb,
  type GlobalQueries,
  type StoreDrizzle,
  type WorkspaceQueries,
  workspaceIdentityDrizzle,
  workspaceQueries,
} from './store/executor/sync-drizzle'
import { GLOBAL_CONTEXT, type LiveOwnership } from './store/executor/transaction-context'
import { FileAuditRepository } from './store/file-audit'
import { GitWatchRepository } from './store/git-watch'
import { GrantsRepository } from './store/grants'
import { HousekeepingRepository } from './store/housekeeping'
import { IdentityUpgradeRepository } from './store/identity-upgrade'
import { InteractionsRepository } from './store/interactions'
import { IssuesRepository } from './store/issues'
import { JobsRepository } from './store/jobs'
import {
  applyLegacyDestruction,
  compactDatabase,
  finishCompaction,
  hasLegacyPlaintextRows,
  LEGACY_PLAINTEXT_COMPACTED_AT_KEY,
  LEGACY_PLAINTEXT_FAILURES_KEY,
  LEGACY_PLAINTEXT_SNAPSHOTS_KEY,
  type LegacyPlaintextOptions,
  type LegacyPlaintextReport,
  type LegacySnapshotScrubReport,
  readLegacyPlaintextState,
  readMeta,
  writeLegacyPlaintextState,
  writeMeta,
} from './store/legacy-plaintext'
import {
  defaultLegacyPlaintextJobRunner,
  type LegacyPlaintextJobRunner,
  withProgressHeartbeat,
} from './store/legacy-plaintext-jobs'
import { lifecycleHealthDiagnostics, lifecycleHealthFigures } from './store/lifecycle-health-reads'
import { LiveHolderRepository, liveHoldersOf, liveHoldsPerAddress } from './store/live-holder'
import { LocksRepository } from './store/locks'
import { MachineCommandFilesRepository } from './store/machine-command-files'
import { MachineCommandsRepository } from './store/machine-commands'
import { MachineLinksRepository } from './store/machine-links'
import { MachineMovesRepository } from './store/machine-moves'
import { MachineNudgesRepository } from './store/machine-nudges'
import { MachinePairingCodesRepository } from './store/machine-pairing-codes'
import { MachineReportsRepository } from './store/machine-reports'
import { MachineSettingStateRepository } from './store/machine-setting-state'
import { MachinesRepository, RETIRED_MACHINE_SENTINELS } from './store/machines'
import { MaintenanceRepository } from './store/maintenance'
import { MemberWindowPresenceRepository } from './store/member-window-presence'
import { MessagesRepository, messageExpiryDeadline } from './store/messages'
import { NativeLoginsRepository } from './store/native-logins'
import { NoticesRepository } from './store/notices'
import { NotificationFactsRepository } from './store/notification-facts'
import { ObservationCheckpointsRepository } from './store/observation-checkpoints'
import { ParkingFactsRepository } from './store/parking-facts'
import { PendingUploadsRepository } from './store/pending-uploads'
import { PersonMemoryRepository } from './store/person-memory'
import { QueuedInputRepository } from './store/queued-input'
import { QuotaHistoryRepository } from './store/quota-history'
import { ReadWatermarksRepository } from './store/read-watermarks'
import { normalizeRepoPath, ReposRepository } from './store/repos'
import { runtimeCommandAge } from './store/runtime-health-reads'
import { SandboxSavesRepository } from './store/sandbox-saves'
import { SavedReadingsRepository } from './store/saved-readings'
import {
  InstallSecrets,
  ServerSecretsRepository,
  VAULT_SEALED_SECRET_KEYS,
} from './store/server-secrets'
import { SessionToolTokensRepository } from './store/session-tool-tokens'
import { SessionsRepository } from './store/sessions'
import { SettingsRepository } from './store/settings'
import { SettingsAuditRepository } from './store/settings-audit'
import { SignInCarryOverRepository } from './store/sign-in-carry-over'
import { TableWrites } from './store/table-writes'
import { TranscriptCostsRepository } from './store/transcript-costs'
import { UserDockShellRepository, UserLayoutRepository } from './store/user-layout'
import { UsersRepository } from './store/users'
import { wakeUpPollOf } from './store/wake-up-reads'
import { WorkflowsRepository } from './store/workflows'
import {
  inProcessWakeUpTransport,
  WakeUpHub,
  type WakeUpTransport,
} from './store/workspace-wake-up'
import {
  type LocalWakeUpTransport,
  localWakeUpSocketPath,
  localWakeUpTransport,
} from './store/workspace-wake-up-local'
import { pgWakeUpTransport } from './store/workspace-wake-up-pg'
import { storeEngineFor } from './store-database'
import { wakeUpPollMsFromEnvironment } from './wake-up-policy'
import { WorkspaceLifecycle } from './workspace-lifecycle'

const log = createLogger('server:store')

export type { MessagePrincipalRef } from './store/messages'
export * from './store/types'
export { normalizeRepoPath }

/** Default DB file: podium.db below the selected instance state root. */
export function defaultDbPath(): string {
  return join(stateDir(), 'podium.db')
}

/**
 * The environment variable naming a Postgres store (POD-6994): a `postgres://` URL.
 * Unset, the server's store is the state directory's SQLite file.
 */
export const DATABASE_URL_ENV = 'PODIUM_DATABASE_URL'
/**
 * Set to `1` to let a Postgres store apply pending migrations at boot (local
 * development). Without it the server only checks the ledger, because on hosted
 * migrating is a deploy step (`podium server migrate`, POD-6958 design 2.7).
 */
export const DATABASE_MIGRATE_AT_BOOT_ENV = 'PODIUM_DATABASE_MIGRATE_AT_BOOT'

/**
 * Where the server's store is, which names its engine: {@link DATABASE_URL_ENV}
 * when set, else {@link defaultDbPath}. A value that is not a Postgres URL is
 * refused rather than opened as a file named after it.
 *
 * THE ENVIRONMENT ONLY. The URL carries the database credential, and credentials
 * come from the environment, never from `config.json` (the rule file storage keeps
 * for its keys). A config key that tries to name the database (`database`,
 * `databaseUrl`, …) is refused at boot rather than ignored, so a misplaced setting
 * cannot leave the server quietly serving the wrong store. The URL is never logged.
 */
export function storeLocation(
  env: Record<string, string | undefined> = process.env,
  config: object = {},
): string {
  const misplaced = Object.keys(config).filter((key) => key.toLowerCase().startsWith('database'))
  if (misplaced.length > 0) {
    throw new Error(
      `config.json sets ${misplaced.join(', ')}: the store's database is named by the ` +
        `${DATABASE_URL_ENV} environment variable only, because its URL carries a credential. ` +
        'Remove the key and set the variable instead.',
    )
  }
  const url = env[DATABASE_URL_ENV]?.trim()
  if (!url) return defaultDbPath()
  if (storeEngineFor(url) !== 'pg') {
    throw new Error(`${DATABASE_URL_ENV} must be a postgres:// or postgresql:// URL`)
  }
  return url
}

/**
 * The environment variable naming a DIRECT connection to the store's Postgres database, for
 * the one connection per process that listens for workspace wake-ups (POD-7292). Set it when
 * {@link DATABASE_URL_ENV} is a transaction pooler's port: a pooler cannot carry `LISTEN`.
 * Unset, the listener uses the store's URL. The environment only, like the store's URL.
 */
export const DATABASE_DIRECT_URL_ENV = 'PODIUM_DATABASE_DIRECT_URL'

/** The store's wake-up settings from the environment (POD-7292). */
export function storeWakeUpOptions(
  env: Record<string, string | undefined> = process.env,
): StoreWakeUpOptions {
  const directUrl = env[DATABASE_DIRECT_URL_ENV]?.trim()
  if (directUrl && storeEngineFor(directUrl) !== 'pg') {
    throw new Error(`${DATABASE_DIRECT_URL_ENV} must be a postgres:// or postgresql:// URL`)
  }
  return {
    pollIntervalMs: wakeUpPollMsFromEnvironment(env),
    ...(directUrl ? { directUrl } : {}),
  }
}

/**
 * SQLITE ONLY (POD-7704): `1` opens the state directory's SQLite file as a SECOND WRITER of a
 * server that already runs on it (`StoreDatabaseOptions.secondWriter`): the second-process
 * shape, as several server processes share one Postgres database. Unset, the server boots the
 * file as its one owner. Refused with a Postgres store, which needs no such switch.
 */
export const STORE_SECOND_WRITER_ENV = 'PODIUM_STORE_SECOND_WRITER'

/** Whether this process opens its store as a second writer ({@link STORE_SECOND_WRITER_ENV}). */
export function storeIsSecondWriter(
  location: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env[STORE_SECOND_WRITER_ENV]?.trim()
  if (!raw || raw === '0') return false
  if (raw !== '1') throw new Error(`${STORE_SECOND_WRITER_ENV} must be 1 or unset, got '${raw}'`)
  if (storeEngineFor(location) === 'pg') {
    throw new Error(`${STORE_SECOND_WRITER_ENV} applies to a SQLite store only`)
  }
  return true
}

/** How a database's workspace wake-ups run (`store/workspace-wake-up.ts`). */
export interface StoreWakeUpOptions {
  /** POSTGRES ONLY: where the listener connects; the store's location when absent. */
  readonly directUrl?: string
  /** The poll period; `DEFAULT_WAKE_UP_POLL_MS` when absent, `0` for none. */
  readonly pollIntervalMs?: number
}

/** Whether {@link DATABASE_MIGRATE_AT_BOOT_ENV} asks a Postgres store to migrate at boot. */
export function storeMigratesAtBoot(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[DATABASE_MIGRATE_AT_BOOT_ENV]?.trim() === '1'
}

/** What {@link StoreDatabase.open} takes beyond the path and the host machine. */
export type StoreDatabaseOptions = SnapshotVerifierDeps & {
  /** Deployment capabilities, also enforced when scheduling installation-only work. */
  capabilities?: ServerCapabilities
  queryOnly?: boolean
  /** The vault's outside key file. Default: `resolveVaultKeyPath` for this instance. */
  vaultKeyFile?: string
  /** Hosted writers require the shared key before opening the database and never mint one. */
  createVaultKey?: boolean
  /** Test seams for destroying the old plaintext keys (`store/legacy-plaintext.ts`). */
  legacyPlaintext?: LegacyPlaintextOptions
  /**
   * `whenLogAttaches` is a test store's (`openTestStore`): no change is
   * captured until a change log attaches to the store
   * ({@link StoreDatabase.attachChangeLog}), so a fixture that seeds rows
   * with no log in the test has nothing to drain. Production captures
   * from the end of the boot (POD-6920).
   */
  changeCapture?: 'atBoot' | 'whenLogAttaches'
  /**
   * THE WORKSPACE THE BOOT OPENS. Its repositories run the per-boot identity
   * refusals and repairs, its settings decide whether this boot carries a
   * full-text index, and the imports that predate workspaces (the enrollment
   * ledger) write into it. A self-hosted install passes
   * `SELF_HOSTED_WORKSPACE_ID`; nothing here chooses one.
   *
   * Absent (POD-8089): a hosted process that serves many workspaces boots none. The boot
   * provisions nothing and reads no workspace's settings, so search stays off; each
   * workspace opens on demand ({@link StoreDatabase.workspace}). A SQLite file and a second
   * writer need one: their boot imports and search decision are the self-hosted workspace's.
   */
  bootWorkspace?: WorkspaceId
  /**
   * POSTGRES ONLY: apply pending migrations at boot (tests and local development).
   * Without it a Postgres store checks the migration ledger and refuses a database
   * that is behind this build, because on hosted migrating is a deploy step
   * (`podium server migrate`, POD-6958 design 2.7). A SQLite store always migrates.
   */
  migrateAtBoot?: boolean
  /**
   * POSTGRES ONLY: the connection pool's size (the driver's default otherwise). A test
   * store opens a small one: a test file may hold many stores at once.
   */
  poolSize?: number
  /** Apply the hosted Postgres transaction deadline and writer reservation. */
  hostedWrites?: boolean
  /**
   * POSTGRES ONLY: a statement probe attached before the boot's first statement, so a test
   * counts what the boot itself runs (POD-8089).
   */
  bootStatementProbe?: StatementProbe
  /**
   * POSTGRES ONLY: the rows a write transaction writes before it re-plans its statements,
   * doubling after each (`PgDriverOptions.replanRowsWritten`, POD-7587). The driver's
   * default otherwise; `null` never re-plans, for a bench's before arm.
   */
  replanRowsWritten?: number | null
  /** The workspace wake-ups' listener and poll ({@link storeWakeUpOptions}). */
  wakeUp?: StoreWakeUpOptions
  /**
   * POD-7766 — open the database READ ONLY, for the Sync process: the engine refuses every
   * write on its connection (`StoreLifecycleOptions.readOnly`). Nothing of the boot runs, no
   * change capture attaches, and a workspace opens with no repair, seed or provisioning; the
   * vault opens to read. On a SQLite file it connects to the booting server's wake-up socket.
   */
  readOnly?: boolean
  /**
   * SQLITE FILE ONLY (POD-7704): open this database as a SECOND WRITER of a file a server's
   * store booted and serves: from a second server process with its own connection (the
   * background worker, POD-7291). Nothing of the file's boot runs (see
   * `openSqliteSecondWriterLifecycle`); its writes take turns with the server's for the
   * file's lock, and its wake-ups connect to the server's local socket.
   */
  secondWriter?: boolean
  /**
   * POSTGRES ONLY, HOSTED (POD-8093): read leases per workspace. Each workspace's reads hold at
   * most three of the pool's read connections at once, except a workspace `exempt` names (one
   * held permanently). SQLite ignores it.
   */
  workspaceReadLeases?: { exempt(workspaceId: string): boolean }
}

/** A write to a suspended workspace (POD-8490), refused by its write lock; see the class. */
export { WorkspaceSuspendedError } from './store/executor/errors'

/**
 * A workspace's store was opened before the workspace was provisioned: it has no
 * `sync_feed` row, which a Postgres store locks at every write of the workspace
 * (POD-6959 contract C4), so the store's first boot step was refused. Provisioning
 * creates the row (`StoreDatabase.provisionWorkspace`) and, on hosted, the workspace's
 * first rows (its first member among them; POD-6964, POD-6965).
 */
export class WorkspaceNotProvisionedError extends Error {
  constructor(
    readonly workspaceId: WorkspaceId,
    cause: unknown,
  ) {
    super(
      `workspace ${workspaceId} is not provisioned: it has no sync_feed row. Provision it ` +
        '(StoreDatabase.provisionWorkspace) before opening its store.',
      { cause },
    )
    this.name = 'WorkspaceNotProvisionedError'
  }
}

/** Whether `error` (or an error it wraps) is the driver's refusal of a missing feed row. */
function causedByMissingFeedRow(error: unknown): boolean {
  for (let at: unknown = error, depth = 0; at instanceof Error && depth < 8; depth++) {
    if (at.name === 'WorkspaceFeedRowMissingError') return true
    at = at.cause
  }
  return false
}

/**
 * ONE DATABASE [POD-6959 design 2.4, "The store splits in two"].
 *
 * Owns what there is one of per database: the executor, the migrations and the
 * boot imports, the lifecycle (transfer, snapshots, planner statistics, close),
 * search setup, the change-capture install, the global repositories, and the
 * workspaces' stores. A workspace's repositories are {@link SessionStore}s,
 * made by {@link StoreDatabase.workspace} and kept for the database's life.
 */
export class StoreDatabase {
  /**
   * The base query capability: the store's one drizzle instance with the global
   * context. Global repositories take it; each workspace's queries are made
   * from it ({@link workspaceQueries}), so every workspace shares its
   * prepared statements.
   */
  readonly queries: GlobalQueries
  /** See {@link StoreLifecycle.legacyIdentityStorage}. */
  get legacyIdentityStorage(): boolean {
    return this.lifecycle.legacyIdentityStorage
  }
  /** See {@link SessionStore.hostMachine}; one per process, so one per database. */
  readonly hostMachine: HostMachine
  /**
   * Each workspace's store, made once and kept until {@link releaseWorkspace}: a workspace's
   * repositories hold its caches.
   */
  private readonly workspaces = new Map<WorkspaceId, Promise<SessionStore>>()
  /** A release in progress; an open of the same workspace waits for it (POD-8089). */
  private readonly releasing = new Map<WorkspaceId, Promise<void>>()
  private closing: Promise<void> | undefined

  private searchIndexEnabledValue = false

  get searchIndexEnabled(): boolean {
    return this.searchIndexEnabledValue
  }

  static async open(
    location: string,
    hostMachine: HostMachine,
    options: StoreDatabaseOptions,
    watchdog: WatchdogOptions = {
      report: (report) => log.warn('transaction lease exceeded idle budget', { ...report }),
      onReportFailure: (error) => log.error('transaction watchdog sink failed', { err: error }),
    },
  ): Promise<StoreDatabase> {
    const vaultKeyPath =
      options.vaultKeyFile ?? resolveVaultKeyPath(process.env, resolveInstanceId(process.env))
    const createVaultKey = options.createVaultKey ?? true
    // Sync never opens secrets. A read-only process can start with locked vaults,
    // while hosted writers still require the provisioned key before touching the database.
    if (!createVaultKey && options.readOnly !== true) {
      await fileKeyProvider(vaultKeyPath, { createIfMissing: false })
    }
    /**
     * The executor's report sinks, defined ONCE for every engine and for both of a
     * SQLite file's connections (migration, then runtime): a connection that logged
     * differently from another would be a diagnostic gap nobody notices until it
     * matters.
     *
     * Every one hands the logger `err` rather than a string. The logger walks
     * `err.cause` recursively with stacks (packages/logger/src/record.ts), so a
     * store refusal wrapped by Drizzle reaches the log WITH the refusal that
     * explains it — which is exactly what `String(error)` threw away (POD-3802 §2).
     */
    const sinks = {
      watchdog,
      effectSink: (error: unknown, label: string) =>
        log.error('shutdown or post-commit effect failed', { label, err: error }),
      /**
       * One line per refused statement, at the source [POD-3805]. The refusal is
       * already a rejection the caller sees; what was missing is a server-side
       * record naming the lane, the frame and the SITE that opened the span, so a
       * wedged queue is one grep rather than a day of guessing.
       */
      onRefusal: (refusal: StoreRefusal) =>
        log.error('store executor refused a statement', {
          label: refusal.label,
          ...(refusal.frameId === undefined ? {} : { frameId: refusal.frameId }),
          ...(refusal.lane === undefined ? {} : { lane: refusal.lane }),
          // The stacks go in their own fields: the logger serializes `err` to
          // name/message/stack/cause and would drop anything else on the error.
          ...(refusal.openedAt === undefined ? {} : { openedAt: refusal.openedAt }),
          ...(refusal.nestedOpenedAt === undefined
            ? {}
            : { nestedOpenedAt: refusal.nestedOpenedAt }),
          err: refusal.error,
        }),
    }
    // THE ENGINE IS CHOSEN HERE, ONCE, FROM THE LOCATION [POD-6979, POD-6994]: a
    // postgres:// URL is a Postgres store, anything else a SQLite file. The
    // store-lifecycle port is the engine's; nothing below asks again.
    const lifecycle = await openStoreLifecycle(location, {
      queryOnly: options.queryOnly === true,
      legacyPlaintextSecrets: (options.capabilities ?? SELF_HOSTED_CAPABILITIES)
        .legacyPlaintextSecrets,
      ...(options.bootWorkspace === undefined ? {} : { bootWorkspace: options.bootWorkspace }),
      sinks,
      snapshotVerifier: options,
      ...(options.migrateAtBoot === undefined ? {} : { migrateAtBoot: options.migrateAtBoot }),
      ...(options.poolSize === undefined ? {} : { poolSize: options.poolSize }),
      ...(options.hostedWrites ? { hostedWrites: true } : {}),
      ...(options.bootStatementProbe === undefined
        ? {}
        : { bootStatementProbe: options.bootStatementProbe }),
      ...(options.replanRowsWritten === undefined
        ? {}
        : { replanRowsWritten: options.replanRowsWritten }),
      stage: bootStage,
      ...(options.secondWriter === true ? { secondWriter: true } : {}),
      ...(options.readOnly === true ? { readOnly: true } : {}),
      ...(options.workspaceReadLeases ? { workspaceReads: options.workspaceReadLeases } : {}),
    })
    const executor = lifecycle.executor
    let store: StoreDatabase | undefined
    try {
      if (lifecycle.applied.length > 0)
        log.info('applied migrations', { applied: lifecycle.applied })
      store = new StoreDatabase(
        location,
        hostMachine,
        lifecycle,
        options.wakeUp ?? {},
        {
          vaultKeyPath,
          createVaultKey,
          queryOnly: options.queryOnly === true || options.readOnly === true,
          legacyPlaintext: options.legacyPlaintext ?? {},
          secondWriter: options.secondWriter === true,
          readOnly: options.readOnly === true,
        },
        options.capabilities ?? SELF_HOSTED_CAPABILITIES,
      )
      // The local wake-up socket is served (or connected to) before anything writes, so a
      // further writer never commits while nobody could hear it.
      await store.localWakeUps?.start()
      // Before anything reads an install secret (POD-8454).
      await store.openInstallVault()
      const backfillStarted = performance.now()
      // A reader (POD-7766) boots nothing: its workspaces open on demand, read only. Nor does
      // a store opened with no boot workspace (POD-8089).
      // A hosted second writer names none either (POD-8102): its workspaces open on demand.
      if (options.secondWriter === true) {
        if (options.bootWorkspace !== undefined) await store.bootSecondWriter(options.bootWorkspace)
      } else if (options.readOnly !== true && options.bootWorkspace !== undefined)
        await store.boot(options.bootWorkspace, options.queryOnly === true)
      bootStage('backfill', backfillStarted)
      // DERIVED CHANGE CAPTURE (POD-6920): from here every write of a row a
      // synced record reads is captured, and a transaction that does not drain
      // its capture into the log cannot commit.
      if (
        !options.queryOnly &&
        options.readOnly !== true &&
        options.changeCapture !== 'whenLogAttaches'
      ) {
        const captureStarted = performance.now()
        await store.attachChangeLog()
        bootStage('change capture', captureStarted)
      }
      // After the migrations and the boot repairs, so the statistics describe
      // the tables as the server will read them. An in-memory store is a test
      // fixture whose tables are empty; statistics would describe nothing.
      if (lifecycle.keepsPlannerStatistics) {
        const statisticsStarted = performance.now()
        await store.refreshPlannerStatistics('open')
        bootStage('planner statistics', statisticsStarted)
        store.startPlannerStatistics()
      }
      // Last, once nothing left in the boot builds an index (see the function).
      await lifecycle.serveTraffic()
      return store
    } catch (error) {
      await store?.wakeUps.close().catch(() => undefined)
      await executor.close()
      throw error
    }
  }

  private constructor(
    /**
     * Where the database is, which names its engine: a SQLite file path or a Postgres
     * URL. Sync and background workers open their own connections here. Never logged:
     * a URL carries its credential.
     */
    readonly location: string,
    hostMachine: HostMachine,
    /** The engine's lifecycle steps, and the executor every repository runs on. */
    private readonly lifecycle: StoreLifecycle,
    wakeUp: StoreWakeUpOptions,
    /**
     * How each workspace's store opens its vault (credential management design §7):
     * the installation's outside key file, whether this boot may write, and the
     * seams of the old plaintext keys' destruction.
     */
    private readonly vaultBoot: {
      readonly vaultKeyPath: string
      readonly createVaultKey: boolean
      readonly queryOnly: boolean
      readonly legacyPlaintext: LegacyPlaintextOptions
      readonly secondWriter: boolean
      /** POD-7766: a reader's workspaces open with no repair, seed or provisioning. */
      readonly readOnly?: boolean
    },
    readonly capabilities: ServerCapabilities,
  ) {
    this.hostMachine = hostMachine
    this.executor = lifecycle.executor
    this.db = lifecycle.connection
    this.queries = lifecycle.executor.queries
    // THE WAKE-UP TRANSPORT IS CHOSEN HERE, BY ENGINE (POD-7292, design 4.2; POD-7704).
    // Postgres may be many processes, so LISTEN/NOTIFY. A SQLite file may have more than
    // one writer too (a second server process), so a local socket that behaves
    // like LISTEN/NOTIFY: the booting store serves it, a second writer connects to it. Only
    // an in-memory store, which no second connection can open, keeps an in-process event.
    // The poll under each reads every subscribed workspace's feed head in one statement.
    const fleet = fleetDb(this.queries)
    let transport: WakeUpTransport
    if (storeEngineFor(location) === 'pg') {
      transport = pgWakeUpTransport({
        listenUrl: wakeUp.directUrl ?? location,
        notifyUrl: location,
      })
    } else if (location === ':memory:') {
      transport = inProcessWakeUpTransport()
    } else {
      this.localWakeUps = localWakeUpTransport({
        path: localWakeUpSocketPath(location),
        role: vaultBoot.secondWriter || vaultBoot.readOnly === true ? 'connect' : 'serve',
      })
      transport = this.localWakeUps
    }
    this.jobs = new JobsRepository(this.queries)
    this.installSecrets = new InstallSecrets(this.queries, capabilities)
    this.countedLimits = createCountedLimits(this.identityCodesDatabase())
    this.memberWindowPresence = new MemberWindowPresenceRepository(this.queries)
    this.wakeUps = new WakeUpHub({
      transport,
      read: async (ids, machines) => await wakeUpPollOf(fleet, ids, machines),
      ...(wakeUp.pollIntervalMs === undefined ? {} : { pollIntervalMs: wakeUp.pollIntervalMs }),
    })
  }

  /**
   * "Tell me when workspace W has new log rows" (POD-7292, design 4.2): one per database,
   * so one per process. Every change-log append of every workspace publishes after its
   * commit ({@link SessionStore}); a server process subscribes for the workspaces it has
   * sockets for.
   */
  readonly wakeUps: WakeUpHub

  /** A SQLite file's local wake-up socket (POD-7704). Absent on Postgres and in memory. */
  readonly localWakeUps?: LocalWakeUpTransport

  /**
   * THE BACKGROUND JOB QUEUE (POD-7291): the install table `jobs`, on the global handle, so a
   * claim or a renewal takes no workspace's write lock. Scheduling goes through
   * `modules/jobs` (`scheduleJob`), which also wakes the runners after the commit.
   */
  readonly jobs: JobsRepository
  /** Install-class budgets, outside the workspace write lock. */
  readonly countedLimits: CountedLimits
  readonly memberWindowPresence: MemberWindowPresenceRepository

  /**
   * WHAT EVERY REPOSITORY IS BOUND TO [POD-3254, spec §3.1]: the executor's
   * query capability, through {@link queries} or a workspace's queries made
   * from it. Lifecycle operations and close use the same scheduler as
   * repository work.
   */
  private readonly executor: RootStoreExecutor<QueryClient>

  /**
   * Every post-commit external effect started so far has settled (an `afterCommit`
   * hand-off such as the legacy issue-mail mirror). For a statement pin that must
   * count an operation's trailing effects whole (POD-7604).
   */
  async effectsSettled(): Promise<void> {
    await this.executor.effectsSettled()
  }

  /**
   * `workspaceId`'s post-commit external effects have settled, those they start included
   * (POD-8089). Another workspace's effects in flight are not waited for:
   * {@link effectsSettled} covers the whole database and, with many workspaces, may never
   * settle.
   */
  async workspaceEffectsSettled(workspaceId: WorkspaceId): Promise<void> {
    await this.executor.workspaceEffectsSettled(workspaceId)
  }

  /**
   * `listener` runs once when a commit application of `workspaceId`'s work fails (POD-8089):
   * that workspace's statements are refused with `StoreUnhealthyError` until its store is
   * released ({@link releaseWorkspace}); other workspaces go on. Returns the unsubscribe.
   */
  onWorkspaceUnhealthy(
    listener: (workspaceId: WorkspaceId, error: unknown, label: string) => void,
  ): () => void {
    return this.executor.onWorkspaceUnhealthy(listener)
  }

  /** Whether `workspaceId`'s work is accepted (it is not marked unhealthy). */
  workspaceHealthy(workspaceId: WorkspaceId): boolean {
    return this.executor.workspaceHealthy(workspaceId)
  }

  /**
   * DROP ONE WORKSPACE'S STORE (POD-8089, design 3.5): wait for its post-commit effects,
   * write its grouped event appends, end what it registered on the database, and forget it.
   * A later {@link workspace} call opens a fresh store; its unhealthy mark is cleared, as the
   * memory that no longer matched the database went with the old store. The database's own
   * timers and the wake-ups stay. Nothing of the released store fires afterwards. A caller
   * that still holds the old object must not use it.
   */
  async releaseWorkspace(workspaceId: WorkspaceId): Promise<void> {
    const pending = this.releasing.get(workspaceId)
    if (pending !== undefined) return await pending
    const open = this.workspaces.get(workspaceId)
    if (open === undefined) return
    // Gone from the map first: an open from here on waits for this release, then opens fresh.
    this.workspaces.delete(workspaceId)
    const release = (async () => {
      let store: SessionStore
      try {
        store = await open
      } catch {
        return
      }
      try {
        await this.executor.workspaceEffectsSettled(workspaceId)
        await store.release()
      } finally {
        this.executor.clearWorkspaceHealth(workspaceId)
      }
    })()
    this.releasing.set(workspaceId, release)
    try {
      await release
    } finally {
      if (this.releasing.get(workspaceId) === release) this.releasing.delete(workspaceId)
    }
  }

  /**
   * What the database holds per workspace, for the leak tests: the open stores, the releases
   * in progress, and the executor's per-workspace counts.
   */
  get workspaceDiagnostics(): {
    readonly stores: number
    readonly releasing: number
    readonly workspacesWithEffects: number
    readonly unhealthyWorkspaces: number
    readonly leasedWorkspaces: number
  } {
    const { workspacesWithEffects, unhealthyWorkspaces, leasedWorkspaces } =
      this.executor.diagnostics
    return {
      stores: this.workspaces.size,
      releasing: this.releasing.size,
      workspacesWithEffects,
      unhealthyWorkspaces,
      leasedWorkspaces,
    }
  }

  /**
   * The connection, for the tests that read rows under the repositories and the
   * statement probe: the SQLite handle, or on Postgres a key that refuses use as one
   * (`StoreLifecycle.connection`).
   */
  readonly db: SqlDatabase

  /**
   * The boot's per-database steps around the boot workspace's own: provision it,
   * run its identity refusals and repairs, and decide search from its settings.
   * The order inside is the order the single store always had: search is set up
   * after the repairs and before the global thread is seeded.
   */
  private async boot(bootWorkspace: WorkspaceId, queryOnly: boolean): Promise<void> {
    // A self-hosted install's row exists from the upgrade (contract C4); this
    // makes it so for any boot workspace. A store that cannot be written
    // provisions nothing.
    if (!queryOnly) await this.provisionWorkspace(bootWorkspace)
    const store = new SessionStore(this, bootWorkspace)
    this.workspaces.set(bootWorkspace, Promise.resolve(store))
    await store.refuseAndRepair()
    const vaultStarted = performance.now()
    await store.openVault(this.vaultBoot.vaultKeyPath, queryOnly, this.vaultBoot.createVaultKey)
    // LEGACY(remove-after: 2027-05): moves keys stored before the vault into it; removing it ends direct upgrades from versions before 2026-11 and drops the accounts table
    if (!queryOnly && this.lifecycle.legacyIdentityStorage) {
      await store.importLegacyCredentials()
      try {
        store.legacyPlaintextReport = await this.destroyLegacyPlaintext(
          store,
          this.vaultBoot.legacyPlaintext,
        )
      } catch (error) {
        log.error('destroying the old plaintext keys failed', { err: error })
      }
    }
    bootStage('vault', vaultStarted)
    // Search is one switch (PDM-25): the `command-palette` flag that shows Cmd+K
    // also decides whether this boot carries a full-text index at all. Read ONCE,
    // here — flipping the toggle takes effect at the next boot, so nothing has to
    // rebuild an index underneath a running process. `settings` is initialized
    // by the repairs above, so a config-forced value is honoured on the very
    // first boot.
    this.searchIndexEnabledValue = isFeatureEnabled(
      'command-palette',
      await store.settings.getSettings(),
    )
    await store.conversations.ensureFts(this.searchIndexEnabledValue)
    // Person memory's recall is always on (POD-7745): its FTS5 index is small
    // (a person's facts), so it does not wait on the command-palette switch.
    await store.personMemory.ensureSearch()
  }

  /**
   * A SECOND WRITER'S BOOT (POD-7704): open the boot workspace as any further workspace
   * opens (its idempotent refusals and repairs, its vault, its seed: the steps every
   * Postgres process runs at its own boot), and adopt the booting store's search decision
   * without building anything. That boot provisioned the workspace and built the index; a
   * second writer that rebuilt it would rewrite the whole index under the server.
   */
  private async bootSecondWriter(bootWorkspace: WorkspaceId): Promise<void> {
    const store = await this.workspace(bootWorkspace)
    this.searchIndexEnabledValue = isFeatureEnabled(
      'command-palette',
      await store.settings.getSettings(),
    )
    const present = (name: string): boolean =>
      this.db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(name) != null
    store.conversations.adoptFts(this.searchIndexEnabledValue, {
      conversations:
        present('conversations_fts') &&
        ['conversations_ai', 'conversations_ad', 'conversations_au'].every(present),
      transcripts: present('transcript_fts') && present('transcript_fts_keys'),
    })
  }

  /** The installation identity: one row of the database, whatever workspace (POD-8102). */
  async installationIdentity(): Promise<InstallationIdentity> {
    return await this.installSecrets.installationIdentity()
  }

  /**
   * THE INSTALL'S SECRETS (POD-8454): the rows of `server_secrets`, sealed by the install
   * vault ({@link openInstallVault}).
   */
  readonly installSecrets: InstallSecrets

  /** A fresh snapshot of the provisioned key ring for one worker rewrap page. */
  async vaultKeyProvider() {
    return await fileKeyProvider(this.vaultBoot.vaultKeyPath, {
      createIfMissing: this.vaultBoot.createVaultKey,
    })
  }

  /**
   * Open the install vault: the install's data key in `install_vault_key`, wrapped by the
   * outside key file every workspace's vault uses. Like a workspace's vault it never fails the
   * boot because of the key file: a locked or empty vault says why in its status, and a sealed
   * install secret then fails its read, naming the vault's state. A writer schedules the
   * sealing of the install secrets still in plain text (`secrets.seal`, install scope).
   */
  private async openInstallVault(): Promise<void> {
    const { vaultKeyPath, createVaultKey, queryOnly } = this.vaultBoot
    const vault = await Vault.open({
      keyPath: vaultKeyPath,
      workspaceId: undefined,
      provider: () => fileKeyProvider(vaultKeyPath, { createIfMissing: createVaultKey }),
      store: this.installSecrets.keyStore,
    })
    this.installSecrets.useVault(vault)
    const status = vault.loadedStatus()
    if (status.problem) {
      log.warn('the install vault cannot use its key', {
        state: status.state,
        keyPath: vaultKeyPath,
        problem: status.problem,
      })
    }
    if (queryOnly) return
    await this.installSecrets.ensureInstallationIdentity()
    await scheduleJob(this, VAULT_REWRAP, { payload: undefined })
    if (await this.installSecrets.hasPlaintext()) {
      await scheduleJob(this, SECRETS_SEAL, { payload: undefined })
    }
  }

  /** The install job `secrets.seal`'s work: seal the install secrets still in plain text. */
  async sealInstallSecrets(): Promise<number> {
    return await this.installSecrets.sealInPlace()
  }

  /** Queue totals for the workspaces this process already holds; does not open stores. */
  /** Install lifecycle counts and bounded diagnostics, read afresh for the operator. */
  async lifecycleHealthFigures(delayMs: number) {
    return await lifecycleHealthFigures(this.queries, delayMs)
  }

  async lifecycleHealthDiagnostics() {
    return await lifecycleHealthDiagnostics(this.queries)
  }

  async runtimeCommandAge(workspaceIds: readonly WorkspaceId[]) {
    return await runtimeCommandAge(fleetDb(this.queries), workspaceIds)
  }

  /**
   * `workspaceId`'s feed identity, or null when the workspace is not provisioned (POD-7766). One
   * allowlisted fleet read, so asking about a workspace that does not exist opens no
   * store for it.
   */
  async readWorkspaceFeedIdentity(
    workspaceId: WorkspaceId,
  ): Promise<{ feedId: string; epoch: string } | null> {
    const [row] = await workspaceFeedIdentity(fleetDb(this.queries)).all({ workspaceId })
    return row === undefined ? null : { feedId: row.feedId, epoch: row.epoch }
  }

  /**
   * ONE CONSISTENT READ OF A WORKSPACE (POD-9039, the workspace package exporter): `read` runs in
   * one read lease of `workspaceId`, handed the workspace's queries. On Postgres the lease is one
   * REPEATABLE READ READ ONLY transaction, so every statement sees the same snapshot. On SQLite a
   * read lease opens no snapshot: the caller holds the server-transfer fence or a suspension that
   * refuses the workspace's writes, so the file does not change under it.
   */
  async readWorkspaceConsistently<T>(
    workspaceId: WorkspaceId,
    read: (queries: WorkspaceQueries) => Promise<T>,
  ): Promise<T> {
    const queries = workspaceQueries(this.queries, workspaceId)
    return await this.executor.read(async () => await read(queries), workspaceContext(workspaceId))
  }

  /**
   * The live holder and owner number of each of `workspaceIds` (POD-8469): one allowlisted
   * fleet read, the ownership re-check's (`live/ownership-recheck.ts`).
   */
  async readLiveHolders(
    workspaceIds: readonly WorkspaceId[],
  ): Promise<ReadonlyMap<WorkspaceId, { holder: string | null; epoch: number }>> {
    return await liveHoldersOf(fleetDb(this.queries), workspaceIds)
  }

  /**
   * How many workspaces each machine process holds live, by its live address (POD-9106): one
   * allowlisted fleet read, the live directory's placement count.
   */
  async readLiveHoldsPerAddress(): Promise<ReadonlyMap<string, number>> {
    return await liveHoldsPerAddress(fleetDb(this.queries))
  }

  /**
   * Whether the named workspace has this member row, in any state. A detached identity
   * handle can check it without opening a store or holding the workspace in this process.
   */
  async memberExists(workspaceId: WorkspaceId, memberId: string): Promise<boolean> {
    const [row] = await workspaceMemberExists(fleetDb(this.queries)).all({ workspaceId, memberId })
    return row !== undefined
  }

  /**
   * Whether `accountId` has an active member row in `workspaceId` (POD-8491): the membership test
   * of a suspended workspace, one allowlisted indexed read that opens no store.
   */
  async activeMemberOfAccount(workspaceId: WorkspaceId, accountId: string): Promise<boolean> {
    const [row] = await workspaceActiveMemberOfAccount(fleetDb(this.queries)).all({
      workspaceId,
      accountId,
    })
    return row !== undefined
  }

  /**
   * Provision `workspaceId` (`WorkspaceLifecycle.provision`, POD-8490): its provisioning row
   * (`store/database.ts`), its state row, its housekeeping jobs and its `provisioned` event, in
   * the global context. Idempotent: a provisioned workspace keeps its rows.
   */
  async provisionWorkspace(workspaceId: WorkspaceId): Promise<void> {
    await this.workspaceLifecycle.provision(workspaceId)
  }

  /**
   * WHETHER EACH WORKSPACE MAY BE USED (POD-8490, `workspace-lifecycle.ts`): provisioning,
   * suspensions and their state, over this database. Made on first use.
   */
  get workspaceLifecycle(): WorkspaceLifecycle {
    this.lifecycleService ??= new WorkspaceLifecycle(this)
    return this.lifecycleService
  }
  private lifecycleService: WorkspaceLifecycle | undefined

  /**
   * `workspaceId`'s store: its repositories over this database, made on the
   * first call and the same object on every later one. The first call runs the
   * workspace's boot steps (the identity refusals and repairs, the global thread). It
   * provisions nothing: a workspace is provisioned by whoever creates it
   * ({@link provisionWorkspace}).
   *
   * NO SQLITE SEARCH HERE, ON PURPOSE (POD-7022's note, decided in POD-7024). Only
   * the boot workspace opens the FTS5 index (`ensureFts` in the boot above).
   * FTS5 is the SQLite engine's search, and a SQLite database is a self-hosted
   * install with one workspace; a hosted workspace runs on Postgres, whose search
   * is the engine task's (POD-6958). A further workspace opened here on a SQLite
   * database searches with the LIKE fallback (`ftsAvailable` stays false), and
   * its rows are never keyed into, or taken from, the self-hosted workspace's
   * search keys (`store/conversations/transcript-index.ts`).
   */
  async workspace(workspaceId: WorkspaceId): Promise<SessionStore> {
    const open = this.workspaces.get(workspaceId)
    if (open !== undefined) return await open
    const released = this.releasing.get(workspaceId)
    if (released !== undefined) {
      await released.catch(() => undefined)
      return await this.workspace(workspaceId)
    }
    const opening = (async () => {
      const store = new SessionStore(this, workspaceId)
      try {
        // A reader (POD-7766) repairs and seeds nothing: the writers did, and it cannot.
        if (this.vaultBoot.readOnly !== true) await store.refuseAndRepair()
        await store.openVault(
          this.vaultBoot.vaultKeyPath,
          this.vaultBoot.queryOnly,
          this.vaultBoot.createVaultKey,
        )
      } catch (error) {
        // A workspace nobody provisioned has no feed row, and a Postgres store refuses
        // its first transaction there (contract C4). Say that, not the statement it hit.
        if (causedByMissingFeedRow(error))
          throw new WorkspaceNotProvisionedError(workspaceId, error)
        throw error
      }
      return store
    })()
    this.workspaces.set(workspaceId, opening)
    // A workspace that failed to open is not kept: the next call tries again.
    opening.catch(() => {
      if (this.workspaces.get(workspaceId) === opening) this.workspaces.delete(workspaceId)
    })
    return await opening
  }

  // LEGACY(remove-after: 2027-05): moves keys stored before the vault into it; removing it ends direct upgrades from versions before 2026-11 and drops the accounts table
  /**
   * The values the scrub after start searches the snapshots for, besides what
   * each holds: kept from the boot's pass until the scrub takes them, and only
   * when a snapshot needs it.
   */
  private legacyKnownValues: string[] | undefined
  /** The scrub after start, once begun ({@link scrubLegacySnapshots}). */
  private legacyScrub: Promise<LegacySnapshotScrubReport> | undefined
  /** Aborted at close: a scrub still running is ended and its result dropped. */
  private readonly legacyJobs = new AbortController()

  private legacyJobRunner(): LegacyPlaintextJobRunner {
    return this.vaultBoot.legacyPlaintext.runJob ?? defaultLegacyPlaintextJobRunner()
  }

  /**
   * What the scrub reads from `meta`: the snapshots done, those that failed, and
   * when the file was compacted clean, which counts only while that is the
   * state: a later deletion makes snapshots after it hold the deleted values.
   */
  private legacyScrubInputs(): {
    done: SnapshotStamp[]
    failures: SnapshotFailure[]
    cleanSinceMs?: number
  } {
    const json = <T>(key: string): T[] => {
      const value = readMeta(this.db, key)
      return value ? (JSON.parse(value) as T[]) : []
    }
    const at = Number(readMeta(this.db, LEGACY_PLAINTEXT_COMPACTED_AT_KEY))
    const clean = readLegacyPlaintextState(this.db) === 'compacted' && at > 0
    return {
      done: json<SnapshotStamp>(LEGACY_PLAINTEXT_SNAPSHOTS_KEY),
      failures: json<SnapshotFailure>(LEGACY_PLAINTEXT_FAILURES_KEY),
      ...(clean ? { cleanSinceMs: at } : {}),
    }
  }

  // LEGACY(remove-after: 2027-05): moves keys stored before the vault into it; removing it ends direct upgrades from versions before 2026-11 and drops the accounts table
  /**
   * Compact the live file for the step (POD-7252). The in-memory database and a
   * small file compact here; a large one on a worker's connection while the
   * boot reports progress, so the handover and systemd's start limit follow it.
   * Without room for the copy and the WAL nothing is written: the state stays
   * pending and the next start measures again.
   */
  private async compactLegacyPlaintext(
    options: LegacyPlaintextOptions,
  ): Promise<'clean' | 'busy' | 'no-space'> {
    if (this.location === ':memory:') return compactDatabase(this.db, options)
    const space = measureCompactionSpace(this.location, options.freeBytes)
    if (!space.ok) {
      log.warn(
        'not compacting the database after removing the old plaintext keys: not enough free disk space; the next start tries again',
        { detail: space.detail },
      )
      return 'no-space'
    }
    const started = performance.now()
    const bytes = space.bytes
    await withProgressHeartbeat(
      'vault: compacting the database',
      async () =>
        await this.legacyJobRunner()(
          { kind: 'vacuum', dbPath: this.location },
          bytes,
          this.legacyJobs.signal,
        ),
      options.progress?.report ?? reportLifecycleProgress,
      options.progress?.everyMs,
    )
    log.info('compacted the database', {
      bytes,
      durationMs: Math.round(performance.now() - started),
    })
    return finishCompaction(this.db, options)
  }

  // LEGACY(remove-after: 2027-05): moves keys stored before the vault into it; removing it ends direct upgrades from versions before 2026-11 and drops the accounts table
  /**
   * Scrub the retained upgrade snapshots, after the server is up (POD-7252): on
   * a worker thread for a large snapshot, so neither the boot nor a request
   * waits for it. Records what was scrubbed and what failed, with its tries, and
   * finishes the step when nothing is left. Once per process; a later call
   * returns the same report. Never rejects.
   */
  async scrubLegacySnapshots(): Promise<LegacySnapshotScrubReport> {
    this.legacyScrub ??= this.scrubLegacySnapshotsOnce().catch((error: unknown) => {
      if (!this.legacyJobs.signal.aborted) {
        log.warn('scrubbing the old keys from the retained snapshots failed', { err: error })
      }
      return { ran: false } as const
    })
    return await this.legacyScrub
  }

  private async scrubLegacySnapshotsOnce(): Promise<LegacySnapshotScrubReport> {
    const knownValues = this.legacyKnownValues
    this.legacyKnownValues = undefined
    if (knownValues === undefined || this.location === ':memory:') return { ran: false }
    const inputs = await this.executor.exclusive(async () => this.legacyScrubInputs())
    const { toScrub, largestBytes } = planSnapshotScrub(this.location, inputs)
    if (toScrub.length === 0) return { ran: false }
    const outcome = await this.legacyJobRunner()(
      { kind: 'scrub', dbPath: this.location, knownValues, ...inputs },
      largestBytes,
      this.legacyJobs.signal,
    )
    if (outcome.kind !== 'scrub') throw new Error("the scrub job returned another job's result")
    const results = outcome.results
    const problems = results.flatMap((result) =>
      result.outcome === 'failed' ? [`${result.path}: ${result.reason}`] : [],
    )
    const givenUp = results.flatMap((result) =>
      result.outcome === 'given-up' ||
      (result.failure && result.failure.attempts >= SNAPSHOT_SCRUB_ATTEMPTS)
        ? [result.path]
        : [],
    )
    const scrubbed = results.filter((result) => result.outcome === 'scrubbed').length
    await this.executor.exclusive(async () => {
      writeMeta(
        this.db,
        LEGACY_PLAINTEXT_SNAPSHOTS_KEY,
        JSON.stringify(results.flatMap((result) => (result.stamp ? [result.stamp] : []))),
      )
      writeMeta(
        this.db,
        LEGACY_PLAINTEXT_FAILURES_KEY,
        JSON.stringify(results.flatMap((result) => (result.failure ? [result.failure] : []))),
      )
      const clean = results.every(
        (result) => result.outcome !== 'failed' && result.outcome !== 'given-up',
      )
      if (
        clean &&
        readLegacyPlaintextState(this.db) === 'compacted' &&
        !hasLegacyPlaintextRows(this.db)
      ) {
        writeLegacyPlaintextState(this.db, 'done')
      }
    })
    if (scrubbed > 0) log.info('removed the old keys from the retained snapshots', { scrubbed })
    if (problems.length > 0) {
      log.warn('some retained snapshots still hold old keys or could not be read', { problems })
    }
    if (givenUp.length > 0) {
      log.warn(
        'no longer trying to remove the old keys from these retained snapshots; they go when retention prunes them, or delete them',
        { givenUp },
      )
    }
    return { ran: true, scrubbed, problems, givenUp }
  }

  // LEGACY(remove-after: 2027-05): moves keys stored before the vault into it; removing it ends direct upgrades from versions before 2026-11 and drops the accounts table
  /**
   * Destroy the old plaintext keys the import moved (`store/legacy-plaintext.ts`):
   * check each against its credential, delete the confirmed ones, compact the
   * file. The retained snapshots are scrubbed after start
   * ({@link scrubLegacySnapshots}). Nothing once a pass left nothing.
   */
  private async destroyLegacyPlaintext(
    store: SessionStore,
    options: LegacyPlaintextOptions,
  ): Promise<LegacyPlaintextReport> {
    if (options.destroy === false) return { ran: false }
    const state = readLegacyPlaintextState(this.db)
    if (state === 'done' && !hasLegacyPlaintextRows(this.db)) return { ran: false }
    // When old rows are left to destroy, the file is compacted below: the plain secrets, the
    // workspace's and the install's, are sealed first, so their old bytes go with it. Otherwise
    // the job `secrets.seal` does it (POD-8454).
    if (hasLegacyPlaintextRows(this.db)) {
      if (store.vault.state() !== 'locked') {
        try {
          await store.secrets.sealInPlace()
        } catch (error) {
          log.error('sealing the server secrets failed', { err: error })
        }
      }
      try {
        await this.sealInstallSecrets()
      } catch (error) {
        log.error('sealing the install secrets failed', { err: error })
      }
    }
    const { destroy, leftInPlace } = await legacyValuesToDestroy({
      users: store.users,
      credentials: store.credentials,
      grants: store.grants,
      vault: store.vault,
    })
    // What the snapshots are searched for once scrubbed, besides what each holds.
    const knownValues = [...destroy.map((value) => value.value)]
    for (const key of VAULT_SEALED_SECRET_KEYS) {
      const value = await store.secrets.get(key)
      if (value) knownValues.push(value)
    }
    return await this.executor.exclusive(async () => {
      const destroyed = applyLegacyDestruction(this.db, destroy)
      const state = readLegacyPlaintextState(this.db)
      let compaction: 'clean' | 'busy' | 'skipped' | 'no-space' = 'skipped'
      if (state === 'compaction-pending') {
        compaction = await this.compactLegacyPlaintext(options)
      } else if (
        state === 'compacted' &&
        readMeta(this.db, LEGACY_PLAINTEXT_COMPACTED_AT_KEY) === undefined
      ) {
        // Compacted by a version that kept no time: every snapshot there now is
        // older than this, and every later one a copy of the compacted file.
        writeMeta(this.db, LEGACY_PLAINTEXT_COMPACTED_AT_KEY, String(Date.now()))
      }
      const plan =
        this.location === ':memory:'
          ? { toScrub: [], unclean: [], largestBytes: 0 }
          : planSnapshotScrub(this.location, this.legacyScrubInputs())
      if (plan.toScrub.length > 0) this.legacyKnownValues = knownValues
      if (
        (compaction === 'clean' || compaction === 'skipped') &&
        leftInPlace.length === 0 &&
        plan.toScrub.length === 0 &&
        plan.unclean.length === 0
      ) {
        writeLegacyPlaintextState(this.db, 'done')
      }
      if (destroyed > 0 || compaction !== 'skipped') {
        log.info('destroyed the old plaintext keys', { destroyed, compaction })
      }
      return { ran: true, destroyed, leftInPlace, compaction, snapshotsToScrub: plan.toScrub }
    })
  }

  /** Force SQLite WAL contents into the portable database before a transfer snapshot. */
  async checkpointForTransfer(): Promise<void> {
    await this.lifecycle.checkpointForTransfer()
  }

  /**
   * Can this disk hold the pre-migration backup the successor takes at boot?
   *
   * THE OLD SERVER'S HALF OF THE ONE RECOVERY POINT (POD-6255). The update used
   * to stage its own `VACUUM INTO` copy here and prove it in a child process —
   * 50 to 160 seconds on a multi-gigabyte database, all of it shown as
   * "downloading" — only for the new server to copy the database again before
   * migrating. The boot backup (`backupDatabase`) is the recovery point now: it
   * is taken with no other writer, so a file copy is consistent and exact. What
   * the old server still owes is the early refusal: asking the same free-space
   * question here keeps a full disk from stopping the update AFTER the old
   * server has gone. A `stat` and a `statfs`; nothing is opened or written.
   */
  preflightUpdateBackup(): BackupPreflight {
    return this.lifecycle.preflightUpdateBackup()
  }

  /**
   * Write the seed of the successor's pre-migration backup while this server still
   * serves (POD-7576, `migrations/backup-seed.ts`), so the boot backup inside the
   * handover gap rewrites only what changed since. Best effort: an outcome, never a
   * throw, and the boot backup is exact with or without it.
   */
  async seedUpdateBackup(target: {
    schema?: { migrations?: readonly string[] }
  }): Promise<BackupSeedOutcome> {
    return await this.lifecycle.seedUpdateBackup(target)
  }

  /** Remove a seed an update that will not restart left behind. */
  discardUpdateBackupSeed(): void {
    this.lifecycle.discardUpdateBackupSeed()
  }

  /**
   * Newest VERIFIED recovery point, read from metadata and a `stat` only.
   *
   * Deliberately inert: this is called from update planning, which is a request
   * path, and reached even by a machine-only plan that will never take a
   * snapshot. It opens nothing, waits for nothing, writes nothing and STARTS
   * NOTHING — an earlier revision queued a background verifier from here, which
   * quietly reintroduced "planning an unrelated update spawns a disk scan".
   * `undefined` means nothing is proved right now, which is an honest answer.
   *
   * {@link discoverDatabaseSnapshots} is what changes that, at boot.
   */
  latestDatabaseSnapshot(): string | undefined {
    return this.lifecycle.latestDatabaseSnapshot()
  }

  /**
   * Boot/maintenance hook: reconcile the verification catalogue with the
   * snapshots actually on disk and queue at most one background verifier.
   *
   * This is the ONLY caller allowed to start a verifier without an operation
   * asking for one, and it is where 0.1.0 compatibility lives: an installation
   * upgrading into the verifier has retained `<db>.backup-v*` files and no
   * catalogue, and boot migrations stage snapshots without publishing records.
   * Returns whether a background verification was started.
   */
  discoverDatabaseSnapshots(): boolean {
    return this.lifecycle.discoverDatabaseSnapshots()
  }

  /** The installation's update signing key, read or (when `allowCreate`) minted. */
  async updateSigningKey(opts: { allowCreate: boolean }): Promise<UpdateSigningKey> {
    // Its row is sealed by the install vault (POD-8454).
    return await this.lifecycle.updateSigningKey({
      ...opts,
      secrets: await this.installSecrets.codec(),
    })
  }

  /** Account-level one-time codes have no workspace. Only the cleanup worker uses this port. */
  identityCodesDatabase(): IdentityDatabase {
    const db = this.queries.db.drizzle
    const membershipChanged: IdentityDatabase['membershipChanged'] = async () => {
      throw new Error('identity: membership writes need a workspace database port')
    }
    if (dialectOf(db) === 'pg')
      return {
        dialect: 'pg',
        db: db as unknown as PgDb,
        membershipChanged,
        transaction: (fn) =>
          this.transactFor(GLOBAL_CONTEXT, async () => await fn(db as unknown as PgDb)),
      }
    return {
      dialect: 'sqlite',
      db: db as unknown as SqliteDb,
      membershipChanged,
      transaction: (fn) =>
        this.transactFor(GLOBAL_CONTEXT, async () => await fn(db as unknown as SqliteDb)),
    }
  }

  private transferFenceHeld = false

  /** Synchronous write guard for activity callbacks sharing this connection. */
  get transferFenceActive(): boolean {
    return this.transferFenceHeld
  }

  /** In-process fence only: mint-session remains a separate writer until E.5. */
  async beginTransferFence(): Promise<void> {
    await this.executor.exclusive(async (session) => {
      if (this.transferFenceHeld) throw new Error('transfer fence is already held')
      await this.lifecycle.setTransferFence(session, true)
      this.transferFenceHeld = true
    })
  }

  /** Reopen SQLite writes after a confirmed pre-promotion abort. */
  async endTransferFence(): Promise<void> {
    await this.executor.exclusive(async (session) => {
      if (!this.transferFenceHeld) return
      await this.lifecycle.setTransferFence(session, false)
      this.transferFenceHeld = false
    })
  }

  /** The change capture's installation, once started (POD-6920). */
  private changeLogAttached: Promise<void> | undefined

  /**
   * DERIVED CHANGE CAPTURE (POD-6920): from here every write of a row a
   * synced record reads is captured, and a transaction that does not drain
   * its capture into the log cannot commit. The boot does this for every
   * server store; a test store does it when its test wires a change log over
   * the store (`SessionRegistry.create`, `logStoreRecords`). Idempotent: a
   * second call waits for the first. The triggers are the database's, so this
   * covers every workspace.
   */
  async attachChangeLog(): Promise<void> {
    // Once per database, by the first workspace that loads: the database's, so outside that
    // workspace's log context (POD-8104).
    this.changeLogAttached ??= runOutsideLogContext(() => this.lifecycle.attachChangeCapture())
    await this.changeLogAttached
  }

  /** Apply retirement DDL only after the local import committed its receipt. */
  async retireImportedIdentityStorage(): Promise<void> {
    await this.lifecycle.retireImportedIdentityStorage()
  }

  /**
   * Run `fn` atomically as `context`'s transaction: a root transaction opened
   * with it, or a savepoint of the open one when `context` may join it
   * (`assertJoinable`). What {@link SessionStore.transact} runs on.
   */
  async transactFor<T>(context: StoreContext, fn: () => T | Promise<T>): Promise<T> {
    return await this.executor.transact(async () => fn(), context)
  }

  /** An external effect after the caller's commit: on the open span, or at once
   *  when none is open, retained, isolated and waited for by {@link close}
   *  either way [POD-6226]. `context` names the workspace it is for when no span is
   *  open, so {@link workspaceEffectsSettled} counts it (POD-8089). */
  effect(step: () => void | Promise<void>, label: string, context?: StoreContext): void {
    this.executor.effect(step, label, context)
  }

  private plannerStatisticsTimer: ReturnType<typeof setInterval> | undefined

  /**
   * Refresh the planner's statistics on the exclusive lane (see
   * `refreshPlannerStatistics`). Refused from inside a transaction scope:
   * `exclusive()` throws there rather than run it inside the transaction.
   */
  async refreshPlannerStatistics(when: 'open' | 'periodic'): Promise<void> {
    await this.lifecycle.refreshPlannerStatistics(when)
  }

  /** Refresh the statistics every `intervalMs` until the database closes. Restarts a running timer. */
  startPlannerStatistics(intervalMs: number = PLANNER_STATISTICS_INTERVAL_MS): void {
    if (this.plannerStatisticsTimer !== undefined) clearInterval(this.plannerStatisticsTimer)
    this.plannerStatisticsTimer = setInterval(() => {
      this.refreshPlannerStatistics('periodic').catch((error: unknown) =>
        log.warn('planner statistics refresh failed', { err: error }),
      )
    }, intervalMs)
    this.plannerStatisticsTimer.unref?.()
  }

  /**
   * Close the database, and with it every workspace's store. The first call
   * closes; a later one (another workspace's store closing the same database)
   * waits for it.
   */
  async close(persist?: () => Promise<void>): Promise<void> {
    this.closing ??= this.closeOnce(persist)
    await this.closing
  }

  /** An open handle has already passed the schema ledger check or SQLite migrations. */
  get isOpen(): boolean {
    return this.closing === undefined
  }

  private async closeOnce(persist?: () => Promise<void>): Promise<void> {
    // A snapshot scrub still running is ended; its result is not written.
    this.legacyJobs.abort()
    if (this.plannerStatisticsTimer !== undefined) clearInterval(this.plannerStatisticsTimer)
    this.plannerStatisticsTimer = undefined
    // Abort the detached verifier first, then await its child inside close so a
    // scan cannot outlive the database (rule 67). This is persist ordering, not
    // exclusive-lane membership — the proof never held exclusive.
    // Grouped event appends still waiting for their transaction are written,
    // not dropped with the connection (POD-6233), in every workspace.
    const opened = await Promise.allSettled(this.workspaces.values())
    for (const result of opened) {
      if (result.status === 'fulfilled') await result.value.events.settleGroupedAppends()
    }
    const verifierClosed = this.lifecycle.closeSnapshots()
    const wakeUpsClosed = this.wakeUps.close().catch((error: unknown) => {
      log.warn('closing the workspace wake-ups failed', { err: error })
    })
    await this.executor.close(async () => {
      try {
        await persist?.()
      } finally {
        await verifierClosed
      }
    })
    await wakeUpsClosed
  }
}

/**
 * ONE WORKSPACE'S REPOSITORIES over a {@link StoreDatabase} [POD-6959 design
 * 2.4]. Made by `database.workspace(id)`; callers hold the aggregate repository
 * they need (`store.issues`, `store.sync`, …).
 *
 * Every repository here is handed this workspace's queries: its statements and
 * transactions name this workspace, and join only this workspace's work.
 *
 * The lifecycle methods below are the database's, forwarded so a caller holding
 * the store keeps working; on a self-hosted install there is one workspace, so
 * closing its store closes the database.
 */
export class SessionStore {
  /** The database these repositories run over. */
  readonly database: StoreDatabase
  /** The workspace every repository here is bound to. */
  readonly workspaceId: WorkspaceId
  /** The connection, for the tests that read rows under the repositories. */
  protected readonly db: SqlDatabase
  /** This workspace's queries; every repository below takes them. */
  private readonly queries: WorkspaceQueries
  /** Identity builds its own statements, over this workspace-bound ambient client. */
  private identityDrizzle: StoreDrizzle | undefined
  /** The context of this workspace's transactions. */
  private readonly context: StoreContext
  readonly repos: ReposRepository
  /** Each machine's checkouts, as its scans reported them (POD-6644). */
  readonly checkouts: CheckoutsRepository
  /** The workspace's cloud machines: what was asked and what the control plane reported (POD-8516). */
  readonly cloudMachines: CloudMachinesRepository
  readonly sessions: SessionsRepository
  /** Durable causal observer generations and accepted checkpoints. */
  readonly observationCheckpoints: ObservationCheckpointsRepository
  readonly issues: IssuesRepository
  readonly conversations: ConversationsRepository
  /** The workspace's change log, feed and kind generations: bound to this workspace. */
  readonly sync: SyncRepository
  readonly identityUpgrade: IdentityUpgradeRepository
  readonly settings: SettingsRepository
  /** Sidebar/tab layout rows keyed `(user_id, key)` (POD-1350) — the shell chrome
   *  that follows a person across devices. Device-local route/selection/geometry
   *  stay in client ui-state. */
  readonly layout: UserLayoutRepository
  /** Server-owned dock-shell mapping keyed `(user_id, worktree_key)` (POD-4436) —
   *  which shell belongs to a worktree, so the same dock shell opens on every
   *  device. Device-local `podium.dockShells` remains as a cache; the server wins. */
  readonly dockShells: UserDockShellRepository
  /** Event-stream read positions keyed `(user_id, stream_id)` (POD-1380) — how far
   *  a person has read the issue-event log, on every device they use. */

  /**
   * Server-owned secrets (ADR 1 D6): this workspace's own (`workspace_secrets`),
   * and the install's (`server_secrets`, `meta`) through global definitions
   * (POD-7013).
   */
  readonly secrets: ServerSecretsRepository
  /** The settings family's append-only audit trail (POD-421, ADR 9 D5 A3) — who
   *  changed which setting, and who was refused. Server-only and projected into
   *  nothing; see `store/settings-audit.ts` for why that is load-bearing. */
  readonly settingsAudit: SettingsAuditRepository
  /** Each member's D11 choices for their native logins, and the copies made under them. */
  readonly nativeLogins: NativeLoginsRepository
  /** Credentials and their sealed secrets (credential management design §4). */
  readonly credentials: CredentialsRepository
  /** The vault as the credentials repository sees it; set once the store opens it. */
  private vaultKeyCheck: VaultKeyCheck | undefined
  private openedVault: Vault | undefined
  /** What destroying the old plaintext keys did at this start (tests read it). */
  legacyPlaintextReport: LegacyPlaintextReport | undefined
  /** The credential vault (credential management design §7), opened at boot. */
  get vault(): Vault {
    if (!this.openedVault) throw new Error("the vault is opened with the workspace's store")
    return this.openedVault
  }
  /**
   * Why the vault cannot use its key, when it cannot (POD-8102): a key file that does not open
   * this workspace's data key. Undefined while the vault works or before it opened.
   */
  get vaultProblem(): string | undefined {
    return this.openedVault?.loadedStatus().problem ?? undefined
  }

  readonly machines: MachinesRepository
  /** The `(entityRef, granteeUserId, verb)` grant edges (POD-1079, ADR 9 D2) —
   *  read live at every access decision, never cached into a rights snapshot. */
  readonly grants: GrantsRepository
  /** User accounts (POD-1075's table, POD-1079's first reader) — the instance
   *  role a command contract's `roleFloor` is compared against. */
  readonly users: UsersRepository
  /** Old sign-ins from before shared sign-in, and their carry records (POD-6751). */
  readonly signInCarryOver: SignInCarryOverRepository
  readonly events: EventsRepository
  /** Cross-producer notification deduplication. */
  readonly notificationFacts: NotificationFactsRepository
  /** Each person's notice inbox (POD-6881, credential management spec §13). */
  readonly notices: NoticesRepository
  /** Concertmaster sessions' curated conversations (POD-7211). */
  readonly concertmaster: ConcertmasterRepository
  /** Facts about each person: their shared memory and their bots' own (POD-7745). */
  readonly personMemory: PersonMemoryRepository
  /** One row per run of a plan quota window (POD-1571) — the only place Podium
   *  keeps a quota number after the live read that produced it goes stale. */
  readonly quotaHistory: QuotaHistoryRepository
  /** Machine pairing codes, saved as hashes, single use in any process (POD-7998). */
  readonly machinePairingCodes: MachinePairingCodesRepository
  /** ChatGPT sign-in attempts, secrets sealed, completed once in any process (POD-7999). */
  readonly chatgptSignInAttempts: ChatgptSignInAttemptsRepository
  /** Sign-ins to an agent program on a machine, moved on in any process (POD-8117). */
  readonly credentialSignInAttempts: CredentialSignInAttemptsRepository
  /** One row per transcript the usage harvest has read (POD-1858) — what a task
   *  cost, after the harvest's 7-day window has rolled past the work. */
  readonly transcriptCosts: TranscriptCostsRepository
  /** Unified agent messaging (#237). */
  readonly messages: MessagesRepository
  /** Recap watermarks (#237). */
  readonly readWatermarks: ReadWatermarksRepository
  /** Settings held by the daemon: delivery state per setting and machine (POD-7689). */
  readonly machineSettingState: MachineSettingStateRepository
  /** Machine commands and each machine's command numbers (POD-7688). */
  readonly machineCommands: MachineCommandsRepository
  /** The files machine commands name (POD-8060). */
  readonly machineCommandFiles: MachineCommandFilesRepository
  readonly machineMoves: MachineMovesRepository
  /** Agents with a branch of their own (POD-9345). */
  readonly agentBranches: AgentBranchesRepository
  /** What is saved of the sandboxes (POD-9333). */
  readonly sandboxSaves: SandboxSavesRepository
  readonly machineReports: MachineReportsRepository
  /** The last-known values of live readings, outside the change log (POD-8050). */
  readonly savedReadings: SavedReadingsRepository
  /** The refs each machine watches and their last reported tips (POD-7677). */
  readonly gitWatch: GitWatchRepository
  /** The parking facts of each running session, the daemons' `hibernation-session` settings (POD-7681). */
  readonly parkingFacts: ParkingFactsRepository
  /** Each session's tool token, its salt and hash only (POD-7776). */
  readonly sessionToolTokens: SessionToolTokensRepository
  /** Nudges for the process holding a machine's socket (POD-7688). */
  readonly machineNudges: MachineNudgesRepository
  /** Which server process holds a machine's link, for the machine query relay (POD-8030). */
  readonly machineLinks: MachineLinksRepository
  /** Which process has the workspace live, at which owner number (POD-8469). */
  readonly liveHolder: LiveHolderRepository
  /** This process's live ownership of the workspace: what its writes are fenced with (POD-8469). */
  readonly liveOwnership: LiveOwnership
  /** Where queued input waits on a running session: the queued input retry's reads (POD-7916). */
  readonly queuedInput: QueuedInputRepository
  /** Blocking asks (POD-2020, spec §4) — durable so a stuck session is enumerable. */
  readonly interactions: InteractionsRepository
  readonly workflows: WorkflowsRepository
  readonly agentProfiles: AgentProfilesRepository
  /** The outside assistants members connected (POD-9275). */
  readonly assistantConnections: AssistantConnectionsRepository
  /** Where a connection's alerts go (POD-9406). */
  readonly assistantAlerts: AssistantAlertsRepository
  /** Advisory named lease locks — podium lock / merge-lock. */
  readonly locks: LocksRepository
  /** CLI bundle uploads in progress (POD-6963 design 2.4): their state; the bytes are blobs. */
  readonly artifactUploads: ArtifactUploadsRepository
  /** Files picked in a composer (POD-6963 design 2.5): their records; the bytes are blobs. */
  readonly pendingUploads: PendingUploadsRepository
  readonly fileAudit: FileAuditRepository
  readonly blobDeletions: BlobDeletionsRepository
  /** Every session's finished conversation items (POD-9053), written by the runtime event gate. */
  readonly chatItems: ChatItemsRepository
  /** The pack files of quiet sessions' items (POD-9058), written by the job `chat.pack`. */
  readonly chatPacks: ChatPacksRepository
  /** Long tool outputs' bodies (POD-9059), uploaded by the daemon after their items. */
  readonly chatBodies: ChatBodiesRepository
  /** A session's history from before the item store, uploaded by its machine (POD-9060). */
  readonly chatHistory: ChatHistoryRepository
  /** Workspace-scoped occurrence receipts for outside effects. */
  readonly maintenance: MaintenanceRepository
  readonly housekeeping: HousekeepingRepository
  /** Scheduled automations + their run history (#470). */
  readonly automations: AutomationsRepository
  /** One-shot effects as data (ADR 12 D5 E2, POD-6357). */
  readonly effects: EffectsRepository
  /** Durable long-running operations (POD-2097) — updates now, server moves later. */
  readonly updateRecovery: UpdateRecoveryStore
  readonly operations: OperationStore

  /**
   * Open a database and return its boot workspace's store: the one-call form
   * for a single-workspace process (a script, a test, a tool). The workspace is
   * `options.workspace`, or the self-hosted install's when absent. The server
   * composition opens the {@link StoreDatabase} itself (`server.ts`).
   */
  static async open(
    path: string = defaultDbPath(),
    hostMachine: HostMachine = { id: asMachineId(randomUUID()) },
    options: Omit<StoreDatabaseOptions, 'bootWorkspace'> & { workspace?: WorkspaceId } = {},
    watchdog?: WatchdogOptions,
  ): Promise<SessionStore> {
    const { workspace = SELF_HOSTED_WORKSPACE_ID, ...rest } = options
    const database = await StoreDatabase.open(
      path,
      hostMachine,
      { ...rest, bootWorkspace: workspace },
      watchdog,
    )
    return await database.workspace(workspace)
  }

  /** For the identity worker during suspension only. No host admission, live
   * services, vault open or repair writes. The caller attaches the ledger. */
  static forMembershipCatchUp(database: StoreDatabase, id: WorkspaceId): SessionStore {
    return new SessionStore(database, id)
  }

  /** Made by the database or for a suspended workspace's membership catch-up. */
  constructor(database: StoreDatabase, workspaceId: WorkspaceId) {
    this.database = database
    this.workspaceId = workspaceId
    this.db = database.db
    // ONE OBJECT PER WORKSPACE: a workspace definition's bound view is cached
    // per handle, so the handle is made once here, never per call.
    this.queries = workspaceQueries(database.queries, workspaceId)
    // The same ownership cell as the handle's: a write this store opens is fenced as theirs.
    this.liveOwnership = this.queries.ownership
    this.context = workspaceContext(workspaceId, this.liveOwnership)
    this.secrets = new ServerSecretsRepository(
      this.queries,
      () => database.installSecrets,
      database.capabilities,
    )

    // Compose the per-aggregate repositories. The three cross-aggregate edges are
    // injected as late-bound lambdas, bound WITHIN the set being built: sessions
    // purge observation checkpoints, issues resolve their stable repo_id via the
    // repos aggregate, and a repo-identity upgrade dual-writes onto issues.
    this.observationCheckpoints = new ObservationCheckpointsRepository(this.queries)
    this.sessions = new SessionsRepository(
      this.queries,
      async (id) => await this.observationCheckpoints.purge(id),
      async (id) => {
        const files = [
          ...(await deleteChatPacksOfSession(this.queries.db, id)).map((key) => blobKey(key)),
          // Its long tool outputs' bodies go the same way (POD-9059).
          ...(await deleteChatBodiesOfSession(this.queries.db, id)),
        ]
        if (files.length > 0) await deleteBlobsLater(this, this.workspaceId, files)
      },
      (id) =>
        database.wakeUps.publishSavedReadings(workspaceId, [
          savedReadingName('session.agentState', id),
        ]),
    )
    this.issues = new IssuesRepository(
      this.queries,
      async (repoPath, machineId) => await this.repos.resolveIssueRepoId(repoPath, machineId),
    )
    this.repos = new ReposRepository(
      this.queries,
      async (repoId, repoPath) => await this.issues.assignRepoIdToIssuesUnder(repoId, repoPath),
      this.tableWrites,
      async () => await wakeJobKind(database, workspaceId, MACHINE_DIAGNOSTIC_JOB),
    )
    this.checkouts = new CheckoutsRepository(this.queries)
    this.cloudMachines = new CloudMachinesRepository(this.queries)
    this.interactions = new InteractionsRepository(this.queries)
    this.conversations = new ConversationsRepository(this.queries)
    // `SyncRepository` lives in `@podium/sync` and cannot import this seam, so it
    // takes the narrow port the PACKAGE declares and `this.queries` satisfies
    // structurally (POD-3338, spec §6 rule 20). It is bound to this workspace:
    // its feed, change log and kind generations are this workspace's.
    this.sync = new SyncRepository(this.queries, syncServerTables, workspaceId)
    this.sync.queueDeadlineScheduled = async (sessionId, queuedAt) => {
      await scheduleHousekeeping(
        this.database,
        this.workspaceId,
        'queued-messages-expiry',
        sessionId,
        queuedAt + QUEUED_MESSAGE_MAX_AGE_MS,
      )
    }
    // Every append to this workspace's log wakes the processes serving it, AFTER the commit:
    // a post-commit effect, never a statement of the write (POD-7292, design 4.2).
    this.sync.onAppended = () =>
      database.effect(() => database.wakeUps.publish(workspaceId), 'workspace wake-up')
    this.identityUpgrade = new IdentityUpgradeRepository(this.queries, {
      legacyStorage: database.legacyIdentityStorage,
    })
    this.grants = new GrantsRepository(this.queries)
    this.settings = new SettingsRepository(
      this.queries,
      this.grants.machineRecordWrites,
      !!database.capabilities.noticeEmail,
    )
    this.layout = new UserLayoutRepository(this.queries)
    this.dockShells = new UserDockShellRepository(this.queries)
    this.settingsAudit = new SettingsAuditRepository(this.queries)
    this.nativeLogins = new NativeLoginsRepository(this.queries)
    this.credentials = new CredentialsRepository(
      this.queries,
      () => this.vaultKeyCheck,
      async (id, expiresAt) => {
        const due = credentialExpiryDue(expiresAt)
        if (due === undefined) {
          await this.database.jobs.cancel(this.workspaceId, CREDENTIAL_EXPIRY.kind, id)
        } else {
          await scheduleJob(this.database, CREDENTIAL_EXPIRY, {
            workspaceId: this.workspaceId,
            key: id,
            payload: undefined,
            due: { at: due },
          })
        }
      },
      (id) => database.wakeUps.publishCredentials(workspaceId, [id]),
    )
    this.machines = new MachinesRepository(
      this.queries,
      this.grants,
      this.grants.machineRecordWrites,
    )
    this.signInCarryOver = new SignInCarryOverRepository(this.queries)
    this.users = new UsersRepository(
      this.queries,
      this.machines,
      this.grants,
      this.signInCarryOver,
      {
        database,
        workspaceId,
      },
    )
    // Every committed change of a member's access wakes the processes holding that member's
    // sockets, AFTER the commit and as its own signal (POD-7288): the listener runs in the
    // commit's application, and the publish only queues the signal for the next tick.
    this.users.onAccessChange((change) =>
      database.wakeUps.publishMemberAccess(workspaceId, change.memberId),
    )
    this.users.setMemberRemoved((id, deleted) => this.removeMemberData(id, deleted))
    this.events = new EventsRepository(this.queries)
    this.notificationFacts = new NotificationFactsRepository(this.queries)
    this.notices = new NoticesRepository(this.queries)
    this.concertmaster = new ConcertmasterRepository(this.queries)
    this.personMemory = new PersonMemoryRepository(this.queries)
    this.quotaHistory = new QuotaHistoryRepository(
      this.queries,
      { database, workspaceId },
      this.grants.machineRecordWrites,
    )
    this.machinePairingCodes = new MachinePairingCodesRepository(this.queries, this.secrets, {
      database,
      workspaceId,
    })
    this.chatgptSignInAttempts = new ChatgptSignInAttemptsRepository(this.queries, {
      database,
      workspaceId,
    })
    this.credentialSignInAttempts = new CredentialSignInAttemptsRepository(this.queries)
    this.transcriptCosts = new TranscriptCostsRepository(this.queries)
    this.messages = new MessagesRepository(this.queries)
    this.messages.setExpiryScheduled(async (message) => {
      const deadline = messageExpiryDeadline(message)
      if (deadline !== undefined)
        await scheduleHousekeeping(
          this.database,
          this.workspaceId,
          'message-expiry',
          message.id,
          deadline,
        )
    })
    // Every waiting row has its target's delivery job (POD-7917).
    this.messages.setDeliveryJobs(messageDeliveryJobs(this.database, this.workspaceId))
    this.readWatermarks = new ReadWatermarksRepository(this.queries)
    this.machineSettingState = new MachineSettingStateRepository(this.queries)
    this.machineCommands = new MachineCommandsRepository(this.queries)
    this.machineCommandFiles = new MachineCommandFilesRepository(this.queries)
    this.machineMoves = new MachineMovesRepository(this.queries)
    this.agentBranches = new AgentBranchesRepository(this.queries)
    this.sandboxSaves = new SandboxSavesRepository(this.queries)
    this.machineReports = new MachineReportsRepository(this.queries)
    this.savedReadings = new SavedReadingsRepository(this.queries)
    this.gitWatch = new GitWatchRepository(this.queries)
    this.parkingFacts = new ParkingFactsRepository(this.queries)
    this.sessionToolTokens = new SessionToolTokensRepository(this.queries)
    this.machineNudges = new MachineNudgesRepository(this.queries)
    this.machineLinks = new MachineLinksRepository(this.queries, async (machineId) => {
      // Only a daemon link can answer a scan. Enrollment and supervisor hellos can
      // write lastSeenAt before (or without) a link. The local install is exempt.
      if (this.shouldScanOnConnect(machineId))
        await scheduleHousekeeping(this.database, this.workspaceId, 'connect-scans', machineId)
    })
    this.liveHolder = new LiveHolderRepository(this.queries)
    this.queuedInput = new QueuedInputRepository(this.queries)
    this.workflows = new WorkflowsRepository(this.queries)
    this.agentProfiles = new AgentProfilesRepository(this.queries)
    this.assistantConnections = new AssistantConnectionsRepository(this.queries)
    this.assistantAlerts = new AssistantAlertsRepository(this.queries)
    this.locks = new LocksRepository(this.queries)
    this.artifactUploads = new ArtifactUploadsRepository(
      this.queries,
      async (at) =>
        await scheduleUploadExpiry(
          this.database,
          this.workspaceId,
          ARTIFACT_UPLOAD_EXPIRY.kind,
          at,
        ),
    )
    this.pendingUploads = new PendingUploadsRepository(
      this.queries,
      async (at) =>
        await scheduleUploadExpiry(this.database, this.workspaceId, PENDING_UPLOAD_EXPIRY.kind, at),
      () => database.wakeUps.publishJob(workspaceId),
    )
    this.fileAudit = new FileAuditRepository(this.queries)
    this.blobDeletions = new BlobDeletionsRepository(this.queries)
    this.chatPacks = new ChatPacksRepository(this.queries)
    this.chatBodies = new ChatBodiesRepository(this.queries)
    this.chatItems = new ChatItemsRepository(this.queries, this.chatPacks, () =>
      boundFileStorage(this.database)?.forWorkspace(this.workspaceId),
    )
    this.chatHistory = new ChatHistoryRepository(this.queries)
    this.maintenance = new MaintenanceRepository(this.queries)
    this.housekeeping = new HousekeepingRepository(this.queries)
    this.events.setEventAppended(async () => {
      await scheduleHousekeeping(this.database, this.workspaceId, 'steward-poll')
    })
    this.automations = new AutomationsRepository(this.queries)
    this.effects = new EffectsRepository(this.queries, (ids) =>
      database.wakeUps.publishEffects(workspaceId, ids),
    )
    this.updateRecovery = new UpdateRecoveryStore(this.queries, this.grants.machineRecordWrites)
    // A pending cleanup's job, in the transaction that marks it (POD-8127).
    this.operations = new OperationStore(this.queries, async () => {
      await scheduleJob(this.database, OPERATIONS_CLEANUP, {
        workspaceId: this.workspaceId,
        payload: undefined,
      })
    })
  }

  async removeMemberData(id: UserId, accountDeleted: boolean): Promise<void> {
    await this.personMemory.deleteOwner(id)
    if (accountDeleted) {
      await this.notices.deleteRecipient(id)
      await this.database.memberWindowPresence.remove(this.workspaceId, id)
    }
  }

  /**
   * Open the vault, and schedule the sealing of the workspace's secrets still in plain text
   * (`secrets.seal`, POD-8454). On self-hosted, a missing or unusable key never fails the boot: the vault
   * reports why (`podium vault status`) and the credentials it holds read
   * "needs attention". A read-only (recovery) boot writes nothing.
   */
  async openVault(keyPath: string, readOnly: boolean, createKeyIfMissing = true): Promise<void> {
    const vault = await Vault.open({
      keyPath,
      workspaceId: this.workspaceId,
      provider: () => fileKeyProvider(keyPath, { createIfMissing: createKeyIfMissing }),
      store: {
        readVaultKey: () => this.credentials.readVaultKey(),
        insertVaultKeyIfAbsent: (keyId, wrapped) =>
          this.credentials.insertVaultKeyIfAbsent(keyId, wrapped),
        deleteVaultKeyAndSecrets: (reason) =>
          this.queries.createOrJoinTransaction(async () => {
            const affected = await this.credentials.deleteVaultKeyAndSecrets(reason)
            await this.secrets.clearSealed()
            await this.sessionToolTokens.clearAll()
            return affected
          }),
      },
    })
    this.openedVault = vault
    this.vaultKeyCheck = vault
    this.secrets.useVault(vault)
    const status = vault.loadedStatus()
    if (status.problem) {
      log.warn('the credential vault cannot use its key', {
        state: status.state,
        keyPath,
        problem: status.problem,
      })
    }
    if (readOnly) return
    // A row still in plain text is sealed by the job on the worker, not here (POD-8454).
    if (await this.secrets.hasPlaintext()) {
      await scheduleJob(this.database, SECRETS_SEAL, {
        workspaceId: this.workspaceId,
        payload: undefined,
      })
    }
  }

  // LEGACY(remove-after: 2027-05): moves keys stored before the vault into it; removing it ends direct upgrades from versions before 2026-11 and drops the accounts table
  /** Move the keys stored before the vault into it: the self-hosted workspace's, at boot. */
  async importLegacyCredentials(): Promise<void> {
    try {
      await importLegacyCredentials({
        users: this.users,
        credentials: this.credentials,
        grants: this.grants,
        vault: this.vault,
      })
    } catch (error) {
      log.error('moving the old keys into the vault failed', { err: error })
    }
  }

  /**
   * End what this workspace's store left running on the database (POD-8089): write its
   * grouped event appends. Called by {@link StoreDatabase.releaseWorkspace} only, after the
   * workspace's post-commit effects settled.
   */
  async release(): Promise<void> {
    await this.events.settleGroupedAppends()
  }

  /**
   * This workspace's post-commit external effects have settled (POD-8089); another
   * workspace's effects in flight are not waited for.
   */
  async effectsSettled(): Promise<void> {
    await this.database.workspaceEffectsSettled(this.workspaceId)
  }

  /**
   * The workspace's first boot steps, ahead of every reader of its rows: the identity
   * refusals, then the remaining data heals — never schema DDL.
   *
   * THE IDENTITY REFUSALS RUN FIRST, ahead of every reader in the process. The
   * one-time rewrites they replaced ran here for a reason that outlived them
   * (POD-318): it is not just that nothing may WRITE a pre-upgrade row, nothing
   * may READ one either. `SessionRegistry` loads the sessions map in its
   * constructor, before the composition root can call `ensureHostMachine`. A
   * check that ran there would let live Session objects be built on rows the
   * process is about to declare unservable.
   *
   * #140 defense in depth (ported from main's boot migrate): renumber any
   * (repo_id, seq) collisions left by a pre-UNIQUE-index database. Idempotent --
   * no-ops once the DB is clean; runs AFTER the backfill so rows have repo_ids.
   * POD-1926: references left behind by a hard purge of an empty draft. Neither
   * `sessions.issue_id` nor `issue_ref_letters.issue_id` declares a foreign key,
   * so before the purge learned to scrub them a deleted draft left a session row
   * (and a letter counter) naming an issue that no longer exists. Runs HERE, at
   * the workspace's first open, for the same reason the identity refusals do:
   * ahead of every reader, so no in-memory `Session` can be holding the stale
   * pointer when it is cleared.
   */
  async refuseAndRepair(): Promise<void> {
    await this.refuseLegacyIdentities()
    await this.backfillLegacyWorktreeMachines(this.hostMachine?.id)
  }

  /** Run-once historical migration; no receipt until the host is enrolled. */
  // LEGACY(remove-after: 2027-05): Pin v0.1.0 worktrees to an enrolled host; removing this drops that boot repair.
  private async backfillLegacyWorktreeMachines(hostMachineId?: MachineId): Promise<void> {
    const result = await this.issues.backfillLegacyWorktreeMachineIds(hostMachineId)
    if (result && (result.backfilled > 0 || result.skipped > 0)) {
      log.warn(
        `pinned ${result.backfilled} legacy worktree issue(s) to ${result.hostMachineId}; ` +
          `left ${result.skipped} for manual recovery (a session on another machine contradicts this host)`,
      )
    }
  }

  /**
   * THE TWO IDENTITY REFUSALS THIS DATABASE MUST PASS BEFORE ANYTHING READS IT.
   *
   * Both are the residue halves of one-time boot upgrades that were retired once
   * their deletion horizon passed (POD-3246). The rewrites are gone; the reads
   * that told them whether they had worked are not, because what they answer is
   * not "did the rewrite run" but "is this database servable at all".
   *
   *   - A RETIRED MACHINE SENTINEL (POD-318) means rows naming a machine that
   *     does not exist while the fleet answers to a minted UUID. Serving that is
   *     how the placeholder era stranded people's sessions.
   *   - A MISSING repo_id (POD-1360) means issues that belong to no repo, since
   *     `repo_id` is what they are bucketed and numbered by.
   *
   * Both refuse the boot rather than warning, and both name what they found, so
   * an operator gets a database to restore instead of a week of wrong answers.
   * A MISSING PREFIX only warns, on the same grading as before: it costs a repo
   * its human-facing refs until the next `addRepo` repairs it, and refusing to
   * boot over it would trade a cosmetic defect for an outage.
   */
  private async refuseLegacyIdentities(): Promise<void> {
    const sentinels = await this.machines.legacyMachineSentinelSites()
    if (sentinels.length > 0) {
      throw new Error(
        `retired machine sentinels (${RETIRED_MACHINE_SENTINELS.join(', ')}) are still stored ` +
          `in ${sentinels.join(', ')} — this database predates POD-318 and no shipped ` +
          'Podium can serve it; restore a backup taken after the upgrade',
      )
    }
    const { repoIdsMissing, prefixesMissing } = await this.repos.legacyRepoResidue()
    const issuesMissing = await this.issues.issuesMissingRepoId()
    if (repoIdsMissing > 0 || issuesMissing > 0) {
      throw new Error(
        `legacy repo identity is unfilled (repos: ${repoIdsMissing}, issues: ${issuesMissing}) — ` +
          'this database predates POD-1360 and no shipped Podium can serve it; refusing to ' +
          'serve rows that belong to no repo',
      )
    }
    if (prefixesMissing > 0) {
      log.warn(
        `${prefixesMissing} repo(s) have no human-facing prefix; refs for them ` +
          'resolve once the repo is re-registered',
      )
    }
  }

  /**
   * The server's own install, supplied once by the composition root. Null means
   * it has no fleet machine; workspace content always names its own machine.
   * Standalone stores mint a fixture identity unless explicitly passed null.
   */
  get hostMachine(): HostMachine {
    return this.database.hostMachine
  }

  /** Also checked at execution for saved jobs that predate scheduling on link attachment. */
  shouldScanOnConnect(machineId: MachineId): boolean {
    return machineId !== this.hostMachine?.id
  }

  /** This workspace's table writes invalidate only this workspace's listeners. */
  readonly tableWrites = new TableWrites()

  /** See {@link StoreDatabase.searchIndexEnabled}. */
  get searchIndexEnabled(): boolean {
    return this.database.searchIndexEnabled
  }

  /** Run `fn` atomically on the shared connection (nesting-safe: BEGIN at depth
   *  0, SAVEPOINT inside an open transaction), as THIS WORKSPACE's transaction.
   *  Narrow seam for cross-aggregate atomic writes — the write-seam Ledger binds
   *  an entity write and its change append into one span (#255) —
   *  without exposing the db handle.
   *
   *  The executor owns the transaction scope and drains registered post-commit
   *  work after the outermost commit. Nested registrations are discarded on
   *  rollback or merged into the parent on savepoint release. Opened inside
   *  another workspace's transaction it is refused. */
  async transact<T>(fn: () => T | Promise<T>): Promise<T> {
    return await this.database.transactFor(this.context, fn)
  }

  /**
   * The database port of the identity package (people and sign-in
   * specification, section 2.2): a workspace-bound drizzle instance and this
   * workspace's transaction runner. Library statements, the package's statements
   * and the server's own repository writes therefore join one transaction of
   * this workspace and roll back together.
   */
  identityDatabase(): IdentityDatabase {
    this.identityDrizzle ??= workspaceIdentityDrizzle(
      this.database.queries,
      this.workspaceId,
      this.liveOwnership,
    )
    const drizzle = this.identityDrizzle
    const { createOrJoinTransaction } = this.queries
    // The self-hosted member rows already follow inside the membership transaction.
    const membershipChanged: IdentityDatabase['membershipChanged'] = async () => {}
    const expiryCreated: NonNullable<IdentityDatabase['expiryCreated']> = async (expiry) => {
      if (expiry.workspaceId !== undefined && expiry.workspaceId !== this.workspaceId)
        throw new Error('identity expiry belongs to another workspace')
      await scheduleJob(
        this.database,
        expiry.workspaceId === undefined ? IDENTITY_CODE_EXPIRY : IDENTITY_INVITATION_EXPIRY,
        {
          ...(expiry.workspaceId === undefined ? {} : { workspaceId: this.workspaceId }),
          payload: undefined,
          due: { at: expiry.expiresAt.getTime() },
        },
      )
    }
    // The drizzle instance is the engine's own (POD-6979): the package writes each
    // statement for both dialects and picks by the one named here.
    if (dialectOf(drizzle) === 'pg') {
      const db = drizzle as unknown as PgDb
      return {
        dialect: 'pg',
        countedLimits: this.database.countedLimits,
        expiryCreated,
        membershipChanged,
        db,
        transaction: (fn) => createOrJoinTransaction(async () => await fn(db)),
      }
    }
    const db = drizzle as unknown as SqliteDb
    return {
      dialect: 'sqlite',
      countedLimits: this.database.countedLimits,
      expiryCreated,
      membershipChanged,
      db,
      transaction: (fn) => createOrJoinTransaction(async () => await fn(db)),
    }
  }

  // ---- the database's lifecycle, forwarded (see the class comment) ----

  async checkpointForTransfer(): Promise<void> {
    await this.database.checkpointForTransfer()
  }

  preflightUpdateBackup(): BackupPreflight {
    return this.database.preflightUpdateBackup()
  }

  async seedUpdateBackup(target: {
    schema?: { migrations?: readonly string[] }
  }): Promise<BackupSeedOutcome> {
    return await this.database.seedUpdateBackup(target)
  }

  discardUpdateBackupSeed(): void {
    this.database.discardUpdateBackupSeed()
  }

  latestDatabaseSnapshot(): string | undefined {
    return this.database.latestDatabaseSnapshot()
  }

  discoverDatabaseSnapshots(): boolean {
    return this.database.discoverDatabaseSnapshots()
  }

  // LEGACY(remove-after: 2027-05): moves keys stored before the vault into it; removing it ends direct upgrades from versions before 2026-11 and drops the accounts table
  async scrubLegacySnapshots(): Promise<LegacySnapshotScrubReport> {
    return await this.database.scrubLegacySnapshots()
  }

  get transferFenceActive(): boolean {
    return this.database.transferFenceActive
  }

  async beginTransferFence(): Promise<void> {
    await this.database.beginTransferFence()
  }

  async endTransferFence(): Promise<void> {
    await this.database.endTransferFence()
  }

  async attachChangeLog(): Promise<void> {
    await this.database.attachChangeLog()
  }

  async retireImportedIdentityStorage(): Promise<void> {
    await this.database.retireImportedIdentityStorage()
  }

  effect(step: () => void | Promise<void>, label: string): void {
    this.database.effect(step, label, this.context)
  }

  async refreshPlannerStatistics(when: 'open' | 'periodic'): Promise<void> {
    await this.database.refreshPlannerStatistics(when)
  }

  startPlannerStatistics(intervalMs?: number): void {
    this.database.startPlannerStatistics(intervalMs)
  }

  /** Close the database (and with it every workspace's store over it). */
  async close(persist?: () => Promise<void>): Promise<void> {
    await this.database.close(persist)
  }
}
