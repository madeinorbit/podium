/** Test-only observation of the state real local-refresh listeners apply in a Core. */
import { type AgentRuntimeState, asMachineId, asSessionId, asUserId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import type { AutoContinueController, AutoContinueDeps } from '../auto-continue'
import type { DaemonLinks } from '../gateway/daemon-link-kind'
import { localRefreshOf } from '../modules/local-refresh'
import { MessagingService } from '../modules/messaging/service'
import type { SessionRepository } from '../modules/sessions/repository'
import type { AutoContinueSettingsRefresh } from '../modules/sessions/settings-refresh'
import type { SessionRegistry } from '../relay'
import { probeStatements, type StatementProbeHolder } from '../store/executor/statement-probe'

export type CoreMemoryRefreshOp =
  | { op: 'diagnostics' }
  | { op: 'networks'; ranges: string[] }
  | { op: 'unrelatedSettings' }
  | { op: 'autoContinue'; memberId: string; enabled: boolean }
  | { op: 'holdRetryable'; sessionId: string }
  | { op: 'telegramRoute'; memberId: string; chatId: string }
  | { op: 'secret'; token: string; rollback?: boolean }
  | { op: 'telegramState' }
  | { op: 'telegramNext'; botId: string; chatId: string }
  | { op: 'telegramSetupStart'; userId: string }
  | { op: 'telegramSetupPoll'; setupId: string; userId: string }
  | { op: 'seal'; value: string }
  | { op: 'revoke'; machineId: string }
  | { op: 'linkKind'; machineId: string }
  | { op: 'holdGit'; sessionId: string }
  | { op: 'archive'; sessionId: string }
  | { op: 'unheldStatements'; size: number }
  | { op: 'repos' }
  | { op: 'addRepo'; machineId: string; path: string }

export interface CoreMemoryRefreshState {
  networksChanged: number
  conditions: string[]
  configured: number
  adapterStarts: number
  rearmed: { enabled: boolean; ids: readonly string[]; only: readonly string[] }[]
  continued: string[]
  gitSessions: string[]
  refreshes: Record<string, number>
}

const retryable: AgentRuntimeState = {
  phase: 'errored',
  since: '2026-12-01T00:00:00.000Z',
  nativeSubagentCount: 0,
  error: { class: 'server_error', retryable: true },
}

export async function coreTestMemoryRefresh(registry: SessionRegistry) {
  const store = registry.sessionStore
  const feed = localRefreshOf(store)
  const links = (registry as unknown as { daemonLinks: DaemonLinks }).daemonLinks
  const life = registry.modules.sessions
  const controls = life as unknown as {
    repository: SessionRepository
    autoContinue: AutoContinueController
    autoContinueSettings: AutoContinueSettingsRefresh
  }
  const workflow = registry.modules.issues.gitWorkflow
  const activity = workflow as unknown as {
    gitCommitsBySession: Map<string, string[]>
    gitTouchedBySession: Map<string, Set<string>>
  }
  const state: CoreMemoryRefreshState = {
    networksChanged: 0,
    conditions: [],
    configured: 0,
    adapterStarts: 0,
    rearmed: [],
    continued: [],
    gitSessions: [],
    refreshes: {},
  }
  const settingsChanged = links.settingsChanged.bind(links)
  links.settingsChanged = () => {
    state.networksChanged++
    settingsChanged()
  }
  const offCondition = registry.modules.bus.on('machine.conditionChanged', ({ machineId }) => {
    state.conditions.push(machineId)
  })
  const onSettingsChanged = controls.autoContinue.onSettingsChanged.bind(controls.autoContinue)
  controls.autoContinue.onSettingsChanged = async (enabled, ids, only) => {
    state.rearmed.push({ enabled, ids, only: only ?? [] })
    await onSettingsChanged(enabled, ids, only)
  }
  // Observe a real arm and its first tick without sending a test agent a real message.
  const controllerDeps = (controls.autoContinue as unknown as { deps: AutoContinueDeps }).deps
  controllerDeps.sendContinue = (id) => state.continued.push(id)

  // API/machine Cores have no worker Telegram bridge. The same service, with only the external
  // adapter replaced, exercises its real reads, fingerprint and local-refresh registration.
  const messaging = new MessagingService({
    bus: registry.modules.bus,
    localRefresh: feed,
    routing: {
      chatIdForUser: async (id) => (await store.telegramBindings.listForUser(id))[0]?.chatId,
    },
    telegramBotToken: async () => await store.secrets.getOrEmpty('notifications.telegramBotToken'),
    telegramBindings: store.telegramBindings,
    superagent: {
      sendTurn: async () => {
        throw new Error('test bridge received an unexpected turn')
      },
      interruptTurn: () => {},
      restartThread: () => {},
      startBtwTurn: async () => {
        throw new Error('unexpected test topic')
      },
      ensureConciergeThread: async () => {
        throw new Error('unexpected test thread')
      },
    },
    createTelegram: () => ({
      channel: 'telegram',
      start: () => {
        state.adapterStarts++
      },
      stop: () => {},
      send: async () => {},
    }),
    registerTelegramCommands: async () => {},
  })
  await messaging.configure()
  const configure = messaging.configure.bind(messaging)
  messaging.configure = async () => {
    state.configured++
    await configure()
  }
  const offRefresh = feed.on(
    ['instancePreferences', 'userPreferences', 'notificationConfig', 'machine', 'session', 'repo'],
    (change) => {
      state.refreshes[change.kind] = (state.refreshes[change.kind] ?? 0) + 1
    },
  )
  await feed.settled()

  return {
    close() {
      offRefresh()
      offCondition()
      messaging.stop()
    },
    async run(op: CoreMemoryRefreshOp): Promise<unknown> {
      if (op.op === 'telegramState') return (await store.telegramPoll.state()) ?? null
      if (op.op === 'telegramNext')
        return (await store.telegramPoll.next(op.botId, op.chatId)) ?? null
      if (op.op === 'telegramSetupStart')
        return await registry.modules.settings.startTelegramSetup(asUserId(op.userId))
      if (op.op === 'telegramSetupPoll')
        return await registry.modules.settings.pollTelegramSetup(op.setupId, asUserId(op.userId))
      if (op.op === 'diagnostics') {
        state.gitSessions = [
          ...new Set([
            ...activity.gitCommitsBySession.keys(),
            ...activity.gitTouchedBySession.keys(),
          ]),
        ]
        return state
      }
      if (op.op === 'linkKind') return await links.daemonLinkKind(asMachineId(op.machineId))
      if (op.op === 'networks' || op.op === 'unrelatedSettings') {
        const settings = await store.settings.getSettings()
        if (op.op === 'networks') settings.daemonLink.trustedNetworks = op.ranges
        else settings.deployment.telemetrySince = (settings.deployment.telemetrySince ?? 0) + 1
        await store.settings.setSettings(settings)
        return null
      }
      if (op.op === 'autoContinue') {
        const member = asUserId(op.memberId)
        const settings = await store.settings.getSettingsFor(member)
        settings.autoContinue.enabled = op.enabled
        await store.settings.setSettingsFor(member, settings, new Date().toISOString())
        return null
      }
      if (op.op === 'holdRetryable') {
        const id = asSessionId(op.sessionId)
        const row = await store.sessions.getSession(id)
        if (!row) throw new Error('retryable session row missing')
        const session = await controls.repository.materializeStoredSession(row)
        if (!session) throw new Error('retryable session could not be materialized')
        session.status = 'live'
        session.agentState = retryable
        controls.repository.registerSession(session)
        await controls.autoContinue.onStateChange(id, retryable)
        return null
      }
      if (op.op === 'telegramRoute') {
        const member = asUserId(op.memberId)
        await store.transact(async () => {
          await store.telegramBindings.upsert({
            chatId: op.chatId,
            userId: member,
            boundAt: new Date().toISOString(),
            boundBy: { actor: { kind: 'user', id: member }, onBehalfOf: member },
          })
          const settings = await store.settings.getSettingsFor(member)
          settings.notifications.telegramChatId = op.chatId
          await store.settings.setSettingsFor(member, settings, new Date().toISOString())
        })
        return null
      }
      if (op.op === 'secret') {
        const before = await store.sync.maxChangeSeq()
        const write = async () => {
          if (op.token)
            await store.secrets.set(
              'notifications.telegramBotToken',
              op.token,
              new Date().toISOString(),
            )
          else await store.secrets.clear('notifications.telegramBotToken')
        }
        if (op.rollback) {
          try {
            await store.transact(async () => {
              await write()
              throw new Error('test rollback')
            })
          } catch (error) {
            if (!(error instanceof Error) || error.message !== 'test rollback') throw error
          }
        } else await write()
        return { before, after: await store.sync.maxChangeSeq() }
      }
      if (op.op === 'seal') {
        const bound = { credentialId: 'core-test-secret', type: 'server-secret', version: 1 }
        const sealed = await store.vault.seal(bound, Buffer.from(op.value))
        return { keyId: sealed.keyId, opened: store.vault.open(bound, sealed).toString('utf8') }
      }
      if (op.op === 'revoke') {
        await store.machines.revokeMachine(asMachineId(op.machineId))
        return null
      }
      if (op.op === 'holdGit') {
        await workflow.projectSessionGitActivity(asSessionId(op.sessionId), {
          commits: ['test-commit'],
          touched: ['test-file'],
        })
        return null
      }
      if (op.op === 'archive') {
        const row = await store.sessions.getSession(asSessionId(op.sessionId))
        if (!row) throw new Error('archive row missing')
        await store.sessions.upsertSession(fixtureWriteScope(), { ...row, archived: true })
        return null
      }
      if (op.op === 'unheldStatements') {
        await feed.settled()
        let count = 0
        const off = probeStatements(store as unknown as StatementProbeHolder, () => {
          count++
        })
        try {
          await workflow.refreshSessionActivity({
            kind: 'session',
            ids: Array.from({ length: op.size }, (_, i) => `ses_unheld_${i}`),
          })
        } finally {
          off()
        }
        return count
      }
      if (op.op === 'addRepo') {
        await store.repos.addRepo(op.path, asMachineId(op.machineId))
        return null
      }
      return await store.repos.listRepoPaths()
    },
  }
}
