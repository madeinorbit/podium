/**
 * The settings frames (POD-7689): the server's whole value, drop and confirmation for the
 * settings this daemon holds. A routing fact only; what they mean is `settings/`'s. A daemon
 * without its database offers no `machine.settings.v1`, so a server sends it none of these; one
 * that arrives anyway is logged and dropped.
 */
import { createLogger } from '@podium/logger'
import type { ControlHandlers } from './context'

const log = createLogger('daemon:settings')

export const machineSettingsHandlers: Pick<
  ControlHandlers,
  'machineSettingSet' | 'machineSettingDrop' | 'machineSettingsConfirm'
> = {
  machineSettingSet: (ctx, msg) => receive(ctx, msg),
  machineSettingDrop: (ctx, msg) => receive(ctx, msg),
  machineSettingsConfirm: (ctx, msg) => receive(ctx, msg),
}

function receive(
  ctx: Parameters<ControlHandlers['machineSettingSet']>[0],
  msg: Parameters<NonNullable<typeof ctx.machineSettings>['receive']>[0],
): void {
  if (!ctx.machineSettings) {
    log.warn('a settings frame arrived, but this daemon holds no settings', { type: msg.type })
    return
  }
  ctx.machineSettings.receive(msg)
}
