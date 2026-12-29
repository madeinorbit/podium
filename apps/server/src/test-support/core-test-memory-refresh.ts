/** Test-only observation of the state real local-refresh listeners apply in a Core. */
import {
  type AgentRuntimeState,
  agentStateFromRuntime,
  asMachineId,
  asSessionId,
  asUserId,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import type { AutoContinueController, AutoContinueDeps } from '../auto-continue'
import type { DaemonLinks } from '../gateway/daemon-link-kind'
import type { SessionRegistry } from '../live/relay'
import { localRefreshOf } from '../modules/local-refresh'
import type { SessionRepository } from '../modules/sessions/repository'
import type { AutoContinueSettingsRefresh } from '../modules/sessions/settings-refresh'
import { probeStatements, type StatementProbeHolder } from '../store/executor/statement-probe'
import { saveAgentState } from './agent-state-body'
import { seedSessionRow } from './session-row-seed'

export type CoreMemoryRefreshOp =
  | { op: 'diagnostics' }
  | { op: 'networks'; ranges: string[] }
  | { op: 'unrelatedSettings' }
  | { op: 'autoContinue'; memberId: string; enabled: boolean }
  | { op: 'holdRetryable'; sessionId: string }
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
  const life = registry.live.sessions
  const controls = life as unknown as {
    repository: SessionRepository
    autoContinue: AutoContinueController
    autoContinueSettings: AutoContinueSettingsRefresh
  }
  const workflow = registry.services.issues.gitWorkflow
  const activity = workflow as unknown as {
    gitCommitsBySession: Map<string, string[]>
    gitTouchedBySession: Map<string, Set<string>>
  }
  const state: CoreMemoryRefreshState = {
    networksChanged: 0,
    conditions: [],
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
  const offCondition = registry.live.bus.on('machine.conditionChanged', ({ machineId }) => {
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

  const offRefresh = feed.on(
    ['instancePreferences', 'userPreferences', 'machine', 'session', 'repo'],
    (change) => {
      state.refreshes[change.kind] = (state.refreshes[change.kind] ?? 0) + 1
    },
  )
  await feed.settled()

  return {
    close() {
      offRefresh()
      offCondition()
    },
    async run(op: CoreMemoryRefreshOp): Promise<unknown> {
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
        await saveAgentState(store, id, retryable)
        await controls.autoContinue.onStateChange(id, agentStateFromRuntime(retryable))
        return null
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
        await seedSessionRow(store, fixtureWriteScope(), { ...row, archived: true })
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
