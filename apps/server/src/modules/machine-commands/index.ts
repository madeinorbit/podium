/**
 * Machine commands on the server (POD-7688): what a feature declares and calls, and the
 * service that hands commands over and applies what comes back.
 */

export {
  answerCommandFileRead,
  type CommandFileReadDeps,
} from './command-file-reads'
export {
  answerCommandFileWrite,
  type CommandFileWriteDeps,
  commandFileDigest,
} from './command-file-writes'
export {
  COMMAND_FILES_ROOT,
  type CommandFileDeclaration,
  type CommandFileRemoval,
  type CommandFileSource,
  type CommandFilesDeclaration,
  deleteCommandFiles,
  discardStagedFiles,
  holdCommandFile,
  type StagedFile,
  shareCommandFile,
  stageCommandFile,
} from './command-files'
export {
  type CommandBuildContext,
  type CommandRequestContext,
  type CommandStatusRequest,
  commandIdOfEffect,
  effectIdOfCommand,
  insertAnsweredRecord,
  isAnswered,
  isRefusal,
  type RecordEnd,
  type RecordEndAmend,
  type RequestAnswered,
  type RequestedCommand,
  recordEndOf,
  registerCommandStatusWriter,
  type ServerCommandStatus,
} from './command-status'
export {
  abandonMachineCommand,
  announceEnded,
  type CreatedMachineCommand,
  type CreateMachineCommandInput,
  cancelMachineCommand,
  commandEndedContext,
  createMachineCommand,
  endCommandsOfDeletedMachine,
  getMachineCommand,
  MACHINE_COMMAND_BACKLOG_MAX,
  MACHINE_COMMAND_PARTITION_BACKLOG_MAX,
  MACHINE_COMMAND_RETENTION_MS,
  type MachineCommandRefusal,
  MachineCommandRefusedError,
  viewOf as viewOfRow,
} from './commands'
export {
  type CommandBodySchema,
  type CommandEndedContext,
  type CommandEndedHandler,
  createMachineCommandKinds,
  defineCommandKind,
  type MachineCommandKinds,
  type MachineCommandView,
  type MachineRecheckVerb,
  machineCommandKinds,
  onCommandEnded,
  PrepareLater,
  PrepareRefusal,
  recheckVerbOf,
  type ServerCommandKind,
} from './kinds'
export {
  judgeMark,
  MachineCommandService,
  type MachineCommandServiceDeps,
  machineSupportsCommands,
} from './service'
export {
  defineMachineCommandSweepJobs,
  expireDueCommands,
  MACHINE_COMMAND_SWEEP_BATCH,
  MACHINE_COMMAND_SWEEP_JOBS,
  purgeEndedCommands,
} from './sweep-job-kinds'
export { MACHINE_COMMAND_EXPIRE_JOB, MACHINE_COMMAND_PURGE_JOB } from './sweep-jobs'
