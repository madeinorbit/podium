/**
 * Apply the saved log-level setting with only the time left until its deadline.
 * A restart restores even an already acted-on value from the daemon database, with the link
 * up or down. An expired value resets immediately; it never opens another capture window.
 */
import { DAEMON_LOG_LEVEL_SETTING_KEY, DaemonLogLevelSettingValue } from '@podium/protocol/daemon'
import type { DaemonLogForwarding } from '@podium/runtime/log-forward'
import type { DaemonSettings } from './settings'

export function registerLogLevelSetting(deps: {
  readonly settings: Pick<DaemonSettings, 'registerSettingHandler' | 'currentSetting'>
  readonly machineId: () => string
  readonly forwarding: Pick<DaemonLogForwarding, 'raise'>
  readonly now?: () => number
}): () => void {
  const now = deps.now ?? Date.now
  const apply = (value: DaemonLogLevelSettingValue): void => {
    const ttlMs = value.until - now()
    deps.forwarding.raise(
      value.level === null || ttlMs <= 0 ? { level: null } : { level: value.level, ttlMs },
    )
  }
  const unregister = deps.settings.registerSettingHandler(DAEMON_LOG_LEVEL_SETTING_KEY, {
    schema: DaemonLogLevelSettingValue,
    apply: (value, context) => {
      if (context.scope !== 'machine' || context.scopeId !== deps.machineId()) {
        return { outcome: 'refused', reason: 'wrong-machine' }
      }
      apply(value)
      return { outcome: 'done' }
    },
    dropped: (id) => {
      if (id.scope === 'machine' && id.scopeId === deps.machineId()) {
        deps.forwarding.raise({ level: null })
      }
    },
  })
  const held = deps.settings.currentSetting(
    'machine',
    deps.machineId(),
    DAEMON_LOG_LEVEL_SETTING_KEY,
  )
  if (held !== undefined) {
    const parsed = DaemonLogLevelSettingValue.safeParse(held.value)
    if (parsed.success) apply(parsed.data)
  }
  return unregister
}
