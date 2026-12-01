/**
 * The daemon database's public surface (POD-7685). Code outside `apps/daemon/src/db/` imports
 * from here only; it never sees a statement, a drizzle table or the connection.
 * `scripts/audit-daemon-db.ts` enforces both.
 */
export type { DaemonDatabase } from './connection'
export { checkDaemonDatabaseIntegrity } from './integrity'
export {
  type HeldCommandState,
  type HeldMachineCommand,
  type IncomingMachineCommand,
  MACHINE_COMMAND_RESULT,
  MACHINE_COMMAND_STARTED,
  type MachineCommandEnd,
  type MachineCommandPosition,
  type MachineCommandStore,
  openMachineCommandStore,
} from './machine-commands'
export {
  type DaemonDatabaseIdentity,
  daemonDatabaseIdentity,
  readDaemonMeta,
  WRITE_ONCE_META_KEYS,
  writeDaemonMeta,
} from './meta'
export {
  type DaemonMigrationPlan,
  NewerDaemonDatabaseError,
} from './migrate'
export {
  type BeforeDaemonMigration,
  DAEMON_DATABASE_FILE,
  DaemonDatabaseOpenError,
  DaemonTransactionAbortedError,
  daemonDatabasePath,
  type OpenDaemonDatabaseOptions,
  openDaemonDatabase,
  SLOW_MIGRATION_MS,
} from './open'
export {
  type DeliveryRecordRow,
  type DurableMessage,
  isDiskFull,
  openReportStore,
  type ReportStore,
  type StoredReport,
} from './reports'
export {
  confirmDaemonSettings,
  type DaemonSettingId,
  type DaemonSettingRow,
  dropDaemonSetting,
  listDaemonSettings,
  pendingDaemonSettings,
  readDaemonSetting,
  recordDaemonSettingOutcome,
  storeDaemonSetting,
} from './settings'
export {
  DAEMON_SNAPSHOTS_TO_KEEP,
  DaemonSnapshotError,
  daemonSnapshotPaths,
  partialDaemonSnapshotPaths,
  snapshotDaemonDatabase,
} from './snapshot'
export { openDaemonDatabaseAtStart } from './start'
