import type { SessionMeta } from '@podium/model'
import { asIssueId } from '@podium/model'
import { afterEach, expect, it } from 'vitest'
import { SessionRegistry } from '../../relay'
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

  const spawned = await registry.modules.sessions.createSession({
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
  await registry.gateway.routeDaemonFrame(registry.sessionStore.hostMachine!.id, {
    type: 'agentContext',
    sessionId: spawned.sessionId,
    percent: 37.5,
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

  const meta = (await registry.modules.sessions.listSessions(undefined, 'rpc')).find(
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
    readSessionFactsByIds: (ids) => registry.modules.sessions.readSessionFactsByIds(ids),
    sessionById: async (sessionId) =>
      sessionId === (meta as SessionMeta).sessionId ? (meta as SessionMeta) : undefined,
    sessionsById: async (sessionIds) => {
      const wanted = new Set(sessionIds)
      return [meta as SessionMeta].filter((s) => wanted.has(s.sessionId))
    },
    sessionRefs: async (sessions) => await readSessionRefs(store, sessions),
    machineName: async (machineId) => await registry.modules.machines.machineName(machineId),
    machineOnline: (machineId) => registry.modules.machines.hasDaemon(machineId),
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
    watermarks: {
      getRecapWatermark: async () => null,
      setRecapWatermark: async () => {},
    },
    readRepo: async () => ({ ok: true, output: '' }),
    readTranscript: async () => ({ items: [], hasMore: false }),
    now: () => '2026-07-17T22:00:00.000Z',
  })
  const status = await toolkit.status(spawned.sessionId, 'operator')
  expect(status).toMatchObject({
    model: 'observed-model',
    effort: 'xhigh',
    contextUsagePercent: 37.5,
    machine: expect.any(String),
    draft: false,
    nativeSubagentCount: 0,
  })
  expect(status.model).not.toBe(ISSUE.defaultModel)
  expect(status.effort).not.toBe(ISSUE.defaultEffort)
})
