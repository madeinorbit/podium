/**
 * Machine commands on the server (POD-7688): what a feature declares and calls, and the
 * service that hands commands over and applies what comes back.
 */
export {
  announceEnded,
  type CreatedMachineCommand,
  type CreateMachineCommandInput,
  cancelMachineCommand,
  createMachineCommand,
  getMachineCommand,
  MACHINE_COMMAND_BACKLOG_MAX,
  MACHINE_COMMAND_RETENTION_MS,
  type MachineCommandRefusal,
  MachineCommandRefusedError,
} from './commands'
export {
  type CommandBodySchema,
  type CommandEndedHandler,
  createMachineCommandKinds,
  defineCommandKind,
  type MachineCommandKinds,
  type MachineCommandView,
  machineCommandKinds,
  onCommandEnded,
  type ServerCommandKind,
} from './kinds'
export {
  judgeMark,
  MACHINE_COMMAND_PURGE_ROUNDS,
  MACHINE_COMMAND_SWEEP_BATCH,
  MachineCommandService,
  type MachineCommandServiceDeps,
  machineSupportsCommands,
} from './service'
