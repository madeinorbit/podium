/** The server asks for the sessions this daemon holds (POD-7684). */
import type { ControlHandlers } from '../control/context'

export const heldSessionHandlers: Pick<ControlHandlers, 'machineSessionsHeldRequest'> = {
  machineSessionsHeldRequest: (ctx, msg) => ctx.heldSessions?.answer(msg.requestId),
}
