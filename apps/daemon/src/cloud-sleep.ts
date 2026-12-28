/**
 * The idle clock belongs to this daemon. It spans the whole guest, including
 * sessions from other tasks. Only an installed cloud setting arms it. A durable
 * event is emitted once per uninterrupted idle period, even across link gaps.
 */
import { createLogger } from '@podium/logger'
import {
  type AgentRuntimeState,
  asSessionId,
  CLOUD_SLEEP_SETTING,
  CloudSleepAfterMinutes,
  type SessionId,
} from '@podium/model'
import { type MachineReportBody, PrepareSleepBody } from '@podium/protocol/daemon'
import type { HeldSessionRecord } from './db'
import type { CommandKinds } from './machine-commands/kinds'
import type { DaemonSettings } from './settings'

const log = createLogger('daemon:cloud-sleep')
type Idle = MachineReportBody<'idleSleepDue'>

interface SleepDeps {
  machineId: string
  settings: Pick<DaemonSettings, 'currentSetting' | 'registerSettingHandler'>
  commands: Pick<CommandKinds, 'register'>
  rows(): readonly Pick<HeldSessionRecord, 'sessionId' | 'agentKind' | 'state'>[]
  state(id: SessionId): AgentRuntimeState | undefined
  workBeyondTurn(id: SessionId): Promise<boolean>
  terminalOpen(): boolean
  viewer(): boolean
  commandRunning(): boolean
  commandRevision(): number
  backgroundWork(): boolean
  report(idle: Idle): void
  stop(): Promise<boolean>
  beforeSleep?(): Promise<void>
  now?: () => number
}

/** Separate the confirmation (work or terminal) from everything that prevents automatic sleep. */
export function createCloudSleep(deps: SleepDeps) {
  const now = deps.now ?? Date.now
  let timer: ReturnType<typeof setInterval> | undefined
  let period: Idle | undefined
  let sent = false
  let stopping = false
  let checking = false
  let closed = false
  let commands = deps.commandRevision()

  function reset() {
    period = undefined
    sent = false
  }
  function setting() {
    return deps.settings.currentSetting('machine', deps.machineId, CLOUD_SLEEP_SETTING)
  }
  async function working() {
    const rows = deps.rows()
    for (const row of rows) {
      const state = deps.state(asSessionId(row.sessionId))
      if (
        row.state !== 'running' ||
        state?.phase === 'working' ||
        state?.phase === 'compacting' ||
        state?.awaitingSubagents ||
        state?.nativeSubagentCount ||
        state?.nativeSubagents?.length
      )
        return true
    }
    if (deps.backgroundWork()) return true
    for (const row of rows) {
      if (await deps.workBeyondTurn(asSessionId(row.sessionId))) return true
    }
    return false
  }
  async function busy() {
    const previous = commands
    commands = deps.commandRevision()
    return (
      commands !== previous ||
      deps.commandRunning() ||
      deps.terminalOpen() ||
      deps.viewer() ||
      (await working()) ||
      deps.commandRevision() !== commands
    )
  }
  async function sample() {
    if (closed || stopping || checking) return
    checking = true
    try {
      const current = setting()
      const minutes = CloudSleepAfterMinutes.safeParse(current?.value)
      if (!current || !minutes.success || !minutes.data || (await busy())) return reset()
      if (closed || stopping || setting()?.revision !== current.revision) return
      if (period?.settingRevision !== current.revision) {
        period = { idleSince: new Date(now()).toISOString(), settingRevision: current.revision }
        sent = false
      }
      if (!sent && now() - Date.parse(period.idleSince) >= minutes.data * 60_000) {
        deps.report(period)
        sent = true
      }
    } catch (error) {
      reset()
      log.warn('Could not judge sandbox activity', { err: error })
    } finally {
      checking = false
    }
  }
  function arm() {
    reset()
    if (timer) clearInterval(timer)
    timer = undefined
    if (!closed && setting()?.value) {
      timer = setInterval(() => void sample(), 5_000)
      timer.unref?.()
      void sample()
    }
  }
  const unregister = deps.settings.registerSettingHandler(CLOUD_SLEEP_SETTING, {
    schema: CloudSleepAfterMinutes,
    apply: () => {
      arm()
      return { outcome: 'done' }
    },
    dropped: arm,
  })
  deps.commands.register('cloud.prepareSleep', {
    schema: PrepareSleepBody,
    onRestart: 'unknown',
    async run({ idle }, context) {
      // A late viewer, a finished short command or even an old report from a
      // previous boot must not terminate today's work.
      if (context.signal.aborted) return { state: 'cancelled' }
      if (
        idle &&
        ((await busy()) ||
          period?.idleSince !== idle.idleSince ||
          setting()?.revision !== idle.settingRevision ||
          !sent)
      ) {
        reset()
        return { state: 'skipped', reason: 'no-longer-idle' }
      }
      stopping = true
      try {
        await deps.beforeSleep?.()
        if (await deps.stop()) return { state: 'succeeded' }
      } catch {
        // A failed save or stop leaves the sandbox up. Never include machine output.
      }
      stopping = false
      reset()
      return { state: 'failed', reason: 'prepare-sleep' }
    },
  })
  arm()
  return {
    sample,
    reset,
    check: async () => ({ working: await working(), terminalOpen: deps.terminalOpen() }),
    close() {
      closed = true
      if (timer) clearInterval(timer)
      unregister()
    },
  }
}
