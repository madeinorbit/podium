/**
 * The daemon log level is a saved machine setting with an absolute end time.
 *
 * Every server process selects and writes the same registered machines from the database;
 * the settings mechanism delivers changes across processes and repairs a lost send on reconnect.
 * There is no server timer or remembered raise. The deadline prevents a raise held through an
 * outage from opening a fresh investigation window later, and prevents a saved debug level from
 * forwarding a host's contents indefinitely. The daemon owns the remaining-time expiry.
 */
import type { LogsSetDaemonLevelInput } from '@podium/commands'
import { createLogger } from '@podium/logger'
import type { MachineId } from '@podium/model'
import { DAEMON_LOG_LEVEL_SETTING_KEY, DaemonLogLevelSettingValue } from '@podium/protocol/daemon'
import { DEFAULT_DAEMON_LEVEL_TTL_MS, MAX_DAEMON_LEVEL_TTL_MS } from '@podium/runtime/log-forward'
import type { SessionStore } from '../../store'
import { defineMachineSetting } from '../machine-settings'

const log = createLogger('server:logs')

export const daemonLogLevelSetting = defineMachineSetting({
  key: DAEMON_LOG_LEVEL_SETTING_KEY,
  scope: 'machine',
  schema: DaemonLogLevelSettingValue,
  read: async (tx, machineId) => await tx.machines.getLogLevel(machineId as MachineId),
})

/** One machine for which the setting was saved, including machines that are away. */
export interface RaisedDaemon {
  machineId: MachineId
  name: string
  /** Whether its daemon is connected, from the saved machine record. */
  connected: boolean
  /** Records this machine reported dropping since this server booted. */
  dropped?: number
  /** Records this server dropped under its own ingestion backpressure. */
  serverDropped?: number
}

export interface SetDaemonLevelResult {
  level: LogsSetDaemonLevelInput['level']
  /** Absolute end time of the saved value, in Unix milliseconds. */
  until: number
  /** Every machine for which the setting was saved, in registry order. */
  daemons: RaisedDaemon[]
}

/** The existing per-process ingestion counters. */
export interface FleetDropCounts {
  droppedFor(machineId: MachineId): number
  serverDroppedFor(machineId: MachineId): number
}

export interface FleetLogLevelDeps {
  readonly store: SessionStore
  /** machineSettings.changed, after the value's commit. */
  readonly settingChanged: (machineId: MachineId) => Promise<unknown>
  readonly drops?: FleetDropCounts
  readonly now?: () => number
}

export class FleetLogLevelDirector {
  private readonly now: () => number

  constructor(private readonly deps: FleetLogLevelDeps) {
    this.now = deps.now ?? Date.now
  }

  async setLevel(input: LogsSetDaemonLevelInput): Promise<SetDaemonLevelResult> {
    const value: DaemonLogLevelSettingValue = {
      level: input.level,
      until:
        this.now() + Math.min(input.ttlMs ?? DEFAULT_DAEMON_LEVEL_TTL_MS, MAX_DAEMON_LEVEL_TTL_MS),
    }
    const selected = await this.deps.store.transact(async () => {
      const machines = await this.deps.store.machines.logLevelTargets(input.target?.machineId)
      await this.deps.store.machines.setLogLevels(
        machines.map((machine) => machine.id),
        value,
      )
      return machines
    })
    const daemons: RaisedDaemon[] = []
    for (const machine of selected) {
      await this.deps.settingChanged(machine.id)
      const dropped = this.deps.drops?.droppedFor(machine.id) ?? 0
      const serverDropped = this.deps.drops?.serverDroppedFor(machine.id) ?? 0
      daemons.push({
        machineId: machine.id,
        name: machine.name,
        connected: machine.connected,
        ...(dropped > 0 ? { dropped } : {}),
        ...(serverDropped > 0 ? { serverDropped } : {}),
      })
    }
    log.info('daemon log level setting saved', {
      to: input.level,
      until: value.until,
      machines: daemons.length,
    })
    return { level: input.level, until: value.until, daemons }
  }
}
