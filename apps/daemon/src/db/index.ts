/**
 * The daemon database's public surface (POD-7685). Code outside `apps/daemon/src/db/` imports
 * from here only; it never sees a statement, a drizzle table or the connection.
 * `scripts/audit-daemon-db.ts` enforces both.
 */
export {
  type AgentStateReportBody,
  type AgentStateStore,
  openAgentStateStore,
  SESSION_AGENT_STATE,
  type UnreportedAgentState,
} from './agent-state'
export type { DaemonDatabase } from './connection'
export {
  type HeldSessionRecord,
  type HeldSessionStart,
  type HeldSessionStore,
  openHeldSessionStore,
  type ParkingEnd,
  SESSION_ENDED,
} from './held-sessions'
export { checkDaemonDatabaseIntegrity } from './integrity'
export { type ItemPositionStore, isAfter, openItemPositionStore } from './item-positions'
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
  type DeclaredReportKind,
  type MachineReportPosition,
  type MachineReportStore,
  nextObservedAt,
  openMachineReportStore,
  type ReportEvent,
  type ReportEventOptions,
  type ReportValue,
  type ReportValueInput,
  type ReportValueOptions,
  type ReportValueSource,
  reportValueKey,
} from './machine-reports'
export {
  type DaemonDatabaseIdentity,
  daemonDatabaseIdentity,
  readDaemonMeta,
  WRITE_ONCE_META_KEYS,
  writeDaemonMeta,
} from './meta'
export {
  type DaemonMigrationPlan,
  isNewerDaemonDatabase,
  NewerDaemonDatabaseError,
} from './migrate'
export {
  identityChanged,
  type ObservationCheckpointStore,
  type ObserverIdentity,
  observerIdentityOf,
  openObservationCheckpointStore,
  type ProviderRebound,
  SESSION_OBSERVER_IDENTITY,
  SESSION_PROVIDER_REBOUND,
  type StoredObservationLease,
} from './observation-checkpoints'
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
  type DaemonReportKinds,
  type DaemonReports,
  isWorthReporting,
  machineReportsOf,
  reportedAgentState,
} from './report-kinds'
export {
  type DeliveryRecordRow,
  type DurableMessage,
  isDiskFull,
  type NumberedReport,
  openReportStore,
  type ReportMark,
  type ReportStore,
  type StoredReport,
} from './reports'
export {
  openSessionRecordStore,
  type SessionRecordInput,
  type SessionRecordStore,
} from './session-records'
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
