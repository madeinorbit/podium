/**
 * The server's answers to machine reports (POD-7725), handed to the one sender. A daemon built
 * without a sender (a context made by hand in a test) drops them: the handshake after the next
 * connect asks again.
 */
import type { ControlHandlers } from '../control/context'

export const machineReportHandlers: Pick<
  ControlHandlers,
  'machineReportsResume' | 'machineReportsSaved'
> = {
  machineReportsResume: (ctx, msg) => ctx.machineReports?.onResume(msg),
  machineReportsSaved: (ctx, msg) => ctx.machineReports?.onSaved(msg),
}
