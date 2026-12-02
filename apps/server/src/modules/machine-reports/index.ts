/** Machine reports on the server (POD-7725): the kinds it saves and the one mechanism. */
export {
  type MachineReportPorts,
  machineCommandResultReport,
  machineCommandStartedReport,
  machineReportKinds,
  sessionAgentStateReport,
  sessionEndedReport,
  sessionObservationCheckpointReport,
  sessionProviderReboundReport,
} from './definitions'
export {
  createReportKindRegistry,
  defineReportKind,
  type MachineReportApplyContext,
  type ReportKindDefinition,
  type ReportKindRegistry,
} from './registry'
export {
  MACHINE_REPORT_REAPPLY_BATCH,
  type MachineReportKindCounters,
  MachineReportService,
  type MachineReportServiceDeps,
  type MachineReportSessions,
  type MachineReportsWaiting,
  newEpochReason,
} from './service'
