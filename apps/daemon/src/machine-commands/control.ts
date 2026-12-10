/**
 * The server's machine-command frames, handed to the runner (POD-7688). A daemon built without a
 * runner (a context made by hand in a test) drops them: the server sends them again after every
 * connect. The runner's reports travel as machine reports (`../machine-reports/control.ts`).
 */
import type { ControlHandlers } from '../control/context'

export const machineCommandHandlers: Pick<
  ControlHandlers,
  | 'machineCommand'
  | 'machineCommandCancel'
  | 'machineCommandsResume'
  | 'machineCommandFileData'
  | 'machineCommandFileWritten'
> = {
  machineCommand: (ctx, msg) => ctx.machineCommands?.onCommand(msg),
  machineCommandCancel: (ctx, msg) => ctx.machineCommands?.onCancel(msg),
  machineCommandsResume: (ctx, msg) => ctx.machineCommands?.onResume(msg),
  // A chunk of a running command's file (POD-8060); one for no open read is dropped.
  machineCommandFileData: (ctx, msg) => ctx.machineCommands?.onFileData(msg),
  machineCommandFileWritten: (ctx, msg) => ctx.machineCommands?.onFileWritten(msg),
}
