/** Machine commands on the daemon (POD-7688): the kinds a feature registers, and the runner. */
export {
  CommandFileWriteError,
  CommandFileWriter,
  type WrittenCommandFile,
} from './command-file-writes'
export {
  CommandFileClient,
  CommandFileReadError,
  type CommandFileReader,
} from './command-files'
export {
  type CommandBodySchema,
  type CommandCheckOutcome,
  type CommandFileReadOptions,
  type CommandKindDefinition,
  type CommandKinds,
  type CommandRestartRule,
  type CommandRunContext,
  type CommandRunOutcome,
  createCommandKinds,
  machineCommandKinds,
  NO_COMMAND_FILES,
  registerCommandKind,
} from './kinds'
export {
  MachineCommandRunner,
  type MachineCommandRunnerDeps,
} from './runner'

// Kinds that need no part of the daemon register at module load (POD-8060: saving a file;
// POD-8082: cloning a repository; POD-8116: uninstalling Podium; POD-8073: a look at another
// session's work folder; POD-8071: bringing a branch to another machine).
import './file-write'
import './clone'
import './uninstall'
import './peek'
import './branch-transfer'
