/**
 * The server's machine-query frames, handed to the runner (POD-8022). Every kind travels on these
 * two frames; a new kind adds no handler here.
 */
import type { ControlHandlers } from '../control/context'

export const machineQueryHandlers: Pick<ControlHandlers, 'machineQuery' | 'machineQueryCancel'> = {
  machineQuery: (ctx, msg) => ctx.machineQueries.onQuery(msg),
  machineQueryCancel: (ctx, msg) => ctx.machineQueries.onCancel(msg),
}
