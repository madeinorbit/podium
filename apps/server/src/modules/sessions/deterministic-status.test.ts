import type { SessionMeta } from '@podium/model'
import { asIssueId } from '@podium/model'
import { afterEach, expect, it } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { reportToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { sessionReadPorts } from '../../test-support/session-facts'
import type { IssueService } from '../issues/service'
import type { MessageDeliveryService } from '../messages/service'
import { SessionReadToolkit } from './read-toolkit'
import { readSessionRefs } from './refs'

const ISSUE = {
  id: 'iss_status',
  seq: 895,
  stage: 'in_progress',
  title: 'Deterministic session status',
  worktreePath: '/wt/status',
  defaultAgent: 'codex',
  defaultModel: 'issue-default-model',
  defaultEffort: 'low',
  panel: { todos: [], artifacts: [], deferred: [] },
}

const registries: SessionRegistry[] = []

afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.dispose()
})

it('captures spawn values instead of drifting issue defaults in row, meta, and status', async () => {
  // SessionStore boot applies the bundled migration chain to this fresh database.
  const store = await openTestStore(':memory:')
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(registry)
  await attachHostDaemon(registry, () => {})

  const spawned = await registry.live.sessions.createSession({
    agentKind: 'codex',
    cwd: ISSUE.worktreePath,
    issueId: asIssueId(ISSUE.id),
    model: 'spawn-selected-model',
    effort: 'high',
    forceUnknownModel: true,
  })

  await reportToServer(registry, registry.sessionStore.hostMachine!.id, 'sessionModel', {
    sessionId: spawned.sessionId,
    model: 'observed-model',
    effort: 'xhigh',
  })
  await reportToServer(registry, registry.sessionStore.hostMachine!.id, 'sessionContextUse', {
    sessionId: spawned.sessionId,
    usedTokens: 38_000,
    capacityTokens: 100_000,
    percent: 38,
    measuredAt: '2026-07-17T21:59:00.000Z',
    observedAt: '2026-07-17T21:59:00.000Z',
  })

  expect(spawned).toMatchObject({
    agentId: spawned.sessionId,
    harness: 'codex',
    model: 'spawn-selected-model',
    effort: 'high',
  })

  const row = (await store.sessions.loadSessions()).find(
    (candidate) => candidate.id === spawned.sessionId,
  )
  expect(row).toMatchObject({
    model: 'spawn-selected-model',
    effort: 'high',
    machineId: expect.any(String),
  })
  expect(row?.model).not.toBe(ISSUE.defaultModel)
  expect(row?.effort).not.toBe(ISSUE.defaultEffort)

  const meta = (await registry.live.sessions.listSessions(undefined, 'rpc')).find(
    (candidate) => candidate.sessionId === spawned.sessionId,
  )
  expect(meta).toMatchObject({
    model: 'spawn-selected-model',
    effort: 'high',
    observedModel: 'observed-model',
    observedEffort: 'xhigh',
  })

  const toolkit = new SessionReadToolkit({
    ...sessionReadPorts(() => [meta as SessionMeta]),
    // Context is a running-session fact. The durable metadata projection no
    // longer carries the LiveStore/topic reading or the machine-name join.
    readSessionFactsByIds: (ids) => registry.live.sessions.readSessionFactsByIds(ids),
    sessionById: async (sessionId) =>
      sessionId === (meta as SessionMeta).sessionId ? (meta as SessionMeta) : undefined,
    sessionsById: async (sessionIds) => {
      const wanted = new Set(sessionIds)
      return [meta as SessionMeta].filter((s) => wanted.has(s.sessionId))
    },
    sessionRefs: async (sessions) => await readSessionRefs(store, sessions),
    machineName: async (machineId) => await registry.live.machines.machineName(machineId),
    connectedMachines: async () => new Set(registry.live.machines.linkedHereIds()),
    issues: {
      reports: {
        resolveRef: async () => ISSUE.id,
        getMeta: async () => ISSUE,
        get: async () => ISSUE,
        issueForCwd: async () => ISSUE.id,
      },
    } as unknown as IssueService,
    messages: { deliveredUnacked: async () => [] } as unknown as MessageDeliveryService,
    events: { appendEvent: async () => 1 },
    readRepo: async () => ({ ok: true, output: '' }),
    now: () => '2026-07-17T22:00:00.000Z',
  })
  const status = await toolkit.status(spawned.sessionId, 'operator')
  expect(status).toMatchObject({
    model: 'observed-model',
    effort: 'xhigh',
    contextUsagePercent: 38,
    machine: expect.any(String),
    draft: false,
  })
  expect(status).not.toHaveProperty('nativeSubagentCount')
  expect(status.model).not.toBe(ISSUE.defaultModel)
  expect(status.effort).not.toBe(ISSUE.defaultEffort)
})
