import type { SessionView } from '@podium/client-core/session-values'
import type { PoolTransactions } from '@podium/client-graph/write/transactions'
import { asSessionId, DEFAULT_HARNESS_AGENT } from '@podium/model/browser'
import { runInAction } from 'mobx'
import { SYNTHETIC_CODEX_KIND } from './fixture-kinds.fixtures'

/** Drive the transaction map directly when a UI fixture has no create transport. */
export function setFixtureSpawnPrompt(
  transactions: PoolTransactions,
  id: string,
  text: string | null | undefined,
): void {
  runInAction(() => {
    const prompts = transactions.spawnPrompts as Map<string, string | null>
    if (text === undefined) prompts.delete(id)
    else prompts.set(id, text)
  })
}

export const SESSION_PANE_NOW = Date.parse('2026-10-02T00:00:00Z')
/** Covers process, urgency, queue, capabilities, recovery and model provenance. */
export function sessionPaneFixture(): SessionView[] {
  const variants = [
    {},
    { agentState: { state: 'working' }, resumable: true },
    { agentState: { state: 'working' }, resumable: true },
    {
      agentState: { state: 'blocked', since: '2026-10-01T23:30:00Z' },
      offer: {
        message: 'Review ready',
        actions: [{ label: 'Continue', prompt: 'continue' }],
        createdAt: '2026-10-01T23:40:00Z',
      },
    },
    { agentState: { state: 'error', error: { class: 'synthetic failure', retryable: true } } },
    { status: 'hibernated', resumable: true },
    { status: 'hibernated', agentState: { state: 'idle' }, queuedMessageCount: 2, resumable: true },
    { status: 'exited', exitCode: 2, resumable: true },
    { status: 'exited', agentKind: 'shell', exitCode: 0 },
    { status: 'exited', neverBound: true, spawnFailure: 'synthetic spawn refusal' },
    { status: 'exited', resumable: false },
    { status: 'starting', agentState: undefined, unread: false },
    {
      condition: 'logged-out',
      agentKind: SYNTHETIC_CODEX_KIND,
      machineId: 'machine-b',
      machineName: 'Offline host',
    },
    {
      driverFamily: 'server',
      attachKinds: [],
      configureFields: ['permissionMode'],
    },
    { requestedModel: 'gpt-6', requestedEffort: 'high', configureFields: ['model', 'effort'] },
    { observedModel: 'claude-opus-4-8', observedEffort: 'medium', requestedModel: 'gpt-6' },
    { snoozedUntil: '2026-10-03T00:00:00Z' },
    { handoffTarget: 'Another host', machineName: 'Host' },
    { agentKind: 'shell', status: 'hibernated' },
    { driverFamily: undefined, attachKinds: undefined },
    { machineId: 'machine-b', machineName: 'Offline host' },
    {
      archived: true,
      status: 'exited',
      activityAt: '2020-01-01T00:00:00Z',
      stoppedAt: '2020-01-01T00:00:00Z',
      readAt: '2020-01-02T00:00:00Z',
      unread: false,
    },
  ]
  return variants.map((patch, index) => {
    // be8f95667b deleted SessionStatus.reconnecting (the former pane-12).
    // Keep the remaining corpus identities; offline live sessions below
    // exercise the machine-derived condition instead.
    const i = index < 12 ? index : index + 1
    const row = {
      sessionId: asSessionId(`pane-${i}`),
      agentKind: DEFAULT_HARNESS_AGENT,
      title: `Synthetic pane ${i}`,
      name: i % 2 ? `Named pane ${i}` : undefined,
      cwd: `/synthetic/w${i}`,
      status: 'live',
      machineId: 'machine-a',
      machineName: 'Host',
      displayRef: `POD-${i}.a`,
      createdAt: '2026-10-01T00:00:00Z',
      activityAt: '2026-10-01T23:50:00Z',
      origin: { kind: 'spawn' },
      archived: false,
      turnFinishedAt: null,
      readAt: null,
      unread: true,
      agentState: { state: 'idle' },
      driverFamily: 'terminal',
      attachKinds: ['client'],
      model: 'auto',
      effort: 'auto',
      ...patch,
    } as unknown as SessionView
    if (!row.unread) return row
    const turnFinishedAt = '2026-10-01T22:00:00.000Z'
    return { ...row, turnFinishedAt, agentState: { ...row.agentState!, turnFinishedAt } }
  })
}
