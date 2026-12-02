/**
 * The server's machine-command frames, handed to the runner (POD-7688). A daemon built without a
 * runner (a context made by hand in a test) drops them: the server sends them again after every
 * connect.
 */
import type { ControlHandlers } from '../control/context'

export const machineCommandHandlers: Pick<
  ControlHandlers,
  'machineCommand' | 'machineCommandCancel' | 'machineCommandsResume' | 'daemonReportConfirmed'
> = {
  machineCommand: (ctx, msg) => ctx.machineCommands?.onCommand(msg),
  machineCommandCancel: (ctx, msg) => ctx.machineCommands?.onCancel(msg),
  machineCommandsResume: (ctx, msg) => ctx.machineCommands?.onResume(msg),
  // One confirmation for every stored daemon report: the agent state reports (POD-7682) are
  // their sender's, the end of a held session (POD-7684) the held sessions', every other type the
  // machine-command runner's.
  daemonReportConfirmed: (ctx, msg) => {
    if (ctx.agentStateReports?.owns(msg.reportType)) ctx.agentStateReports.onReportConfirmed(msg)
    else if (ctx.heldSessions?.ownsReport(msg.reportType)) ctx.heldSessions.onReportConfirmed(msg)
    else ctx.machineCommands?.onReportConfirmed(msg)
  },
}
