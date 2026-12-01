/**
 * Settings held by the daemon (POD-7689), the server half. A feature calls
 * {@link defineMachineSetting} once and `machineSettings.changed(scope, scopeId, key)` after the
 * commit that changed its value; nothing else.
 */
export {
  checkMachineSettingValue,
  defineMachineSetting,
  type MachineScopedSetting,
  type MachineSettingDefinition,
  MachineSettingsRegistry,
  type MachineSettingValue,
  MachineSettingValueError,
  machineSettingsRegistry,
  type ObservedMachineSetting,
  type SessionScopedSetting,
} from './registry'
export {
  MACHINE_SETTINGS_NUDGE,
  type MachineSettingChangeResult,
  type MachineSettingsDeps,
  type MachineSettingsLink,
  MachineSettingsService,
} from './service'
