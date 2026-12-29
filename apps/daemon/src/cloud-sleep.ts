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
import {
  type MachineReportBody,
  PrepareSleepBody,
  type PrepareSleepResult,
  type SandboxSaveRequest,
  type SandboxSaveResult,
} from '@podium/protocol/daemon'
import type { HeldSessionRecord } from './db'
import type { CommandKinds, CommandRunContext } from './machine-commands/kinds'
import type { SessionJob } from './runtime/session-work'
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
  terminals(): string[]
  viewer(): boolean
  commandRunning(): boolean
  commandRevision(): number
  backgroundWork(): SessionJob[]
  report(idle: Idle): void
  stop(): Promise<boolean>
  /**
   * Save what no origin has (POD-9333): before the sessions stop, and again after it with what the
   * first run sent. A throw keeps the sandbox up.
   */
  save?(
    request: SandboxSaveRequest,
    context: CommandRunContext,
    before?: SandboxSaveResult,
  ): Promise<SandboxSaveResult>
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
  // The idle clock needs only the first reason. Manual sleep confirmation
  // lists every affected session, including detached commands.
  async function* work() {
    for (const row of deps.rows()) {
      const sessionId = asSessionId(row.sessionId)
      const state = deps.state(sessionId)
      if (
        row.state !== 'running' ||
        state?.phase === 'working' ||
        state?.phase === 'compacting' ||
        state?.awaitingSubagents ||
        state?.nativeSubagentCount ||
        state?.nativeSubagents?.length ||
        (await deps.workBeyondTurn(sessionId))
      ) {
        yield { reason: 'session', sessionId, program: row.agentKind }
      }
    }
    for (const { sessionId, program } of deps.backgroundWork()) {
      yield { reason: 'background', sessionId, program }
    }
  }
  async function busyReason() {
    const previous = commands
    commands = deps.commandRevision()
    if (commands !== previous || deps.commandRunning()) return { reason: 'command' }
    const terminal = deps.terminals()[0]
    if (terminal) return { reason: 'terminal', sessionId: terminal }
    if (deps.viewer()) return { reason: 'viewer' }
    for await (const reason of work()) return reason
    if (deps.commandRevision() !== commands) return { reason: 'command' }
  }
  let lastReason: string | undefined
  async function busy() {
    const reason = await busyReason()
    const key = JSON.stringify(reason)
    if (key !== lastReason) {
      if (reason) log.info('Sandbox stays awake', reason)
      else log.info('Sandbox idle clock started')
      lastReason = key
    }
    return !!reason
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
    lastReason = undefined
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
    async run({ idle, save }, context) {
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
      let step: 'save' | 'prepare-sleep' = 'save'
      try {
        const before = save && (await deps.save?.(save, context))
        step = 'prepare-sleep'
        if (await deps.stop()) {
          step = 'save'
          // What the sessions wrote until they stopped. Most often nothing is sent.
          const saved = save && (await deps.save?.(save, context, before))
          const result: PrepareSleepResult = saved ? { saved } : {}
          return { state: 'succeeded', result }
        }
      } catch (error) {
        if (context.signal.aborted) return { state: 'cancelled' }
        // Never include machine output in the answer.
        log.warn('the sandbox stays up', { step, err: error })
      } finally {
        // A provider can refuse sleep after the guest is ready. This daemon
        // must still be able to judge a new idle period after the next use.
        stopping = false
        reset()
      }
      return { state: 'failed', reason: step }
    },
  })
  arm()
  return {
    sample,
    reset,
    async check() {
      const workingSessionIds = new Set<string>()
      for await (const { sessionId } of work()) workingSessionIds.add(sessionId)
      const terminalSessionIds = deps.terminals()
      return {
        working: workingSessionIds.size > 0,
        workingSessionIds: [...workingSessionIds],
        terminalOpen: terminalSessionIds.length > 0,
        terminalSessionIds,
      }
    },
    close() {
      closed = true
      if (timer) clearInterval(timer)
      unregister()
    },
  }
}
