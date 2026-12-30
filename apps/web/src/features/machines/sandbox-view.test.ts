import { reportAgents } from '@podium/client-graph/live-fixture'
import '@podium/client-graph/synced-models'
import { fullDevice } from '@podium/client-graph/full-device-fixture'
import { MobxPool } from '@podium/client-graph/pool'
import { sandboxes } from '@podium/client-graph/sandbox-view'
import { autorun } from 'mobx'
import { expect, it, vi } from 'vitest'

it('tracks tasks and agents independently through a move and a closure', () => {
  const pool = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: 0 }))
  reportAgents(pool).online('primary', true)
  const createdAt = '2026-03-19T13:00:00.000Z'
  const activityAt = '2026-03-19T14:00:00.000Z'
  const box = (id: string, owned = true) => ({
    kind: 'machine' as const,
    id,
    value: {
      id,
      name: id,
      owned,
      use: 'granted',
      sandbox: true,
      cloud: { purpose: 'sandbox', powerDesired: 'awake', madeForIssueId: 'task', createdAt },
    } as never,
  })
  const task = (id: string) => ({
    kind: 'issue' as const,
    id,
    value: { id, title: id, stage: 'in_progress', machineId: 'primary' } as never,
  })
  const agent = (sessionId: string, machineId: string, status = 'live', fields: object = {}) => ({
    kind: 'session' as const,
    id: sessionId,
    value: {
      sessionId,
      issueId: 'task',
      machineId,
      status,
      agentKind: 'codex',
      name: sessionId,
      ...fields,
    } as never,
  })
  pool.apply({
    type: 'update',
    rows: [
      box('primary'),
      box('separate'),
      box('another-member', false),
      task('task'),
      task('child'),
      agent('worker', 'primary', 'live', { activityAt }),
      agent('reviewer', 'separate', 'starting'),
    ],
  })
  const issues = vi.spyOn(pool.tables.issue, 'keys')
  const sessions = vi.spyOn(pool.tables.session, 'keys')
  const view = sandboxes(pool)
  const primary = view.at('primary')
  const own = view.at('separate')
  expect(view.named.map((m) => m.id)).toEqual(['primary', 'separate'])
  expect(primary?.tasks.map((t) => t.id)).toEqual(['task', 'child'])
  expect(primary?.lastUsed).toBe(activityAt)
  expect(own?.lastUsed).toBe(createdAt)
  expect(primary?.agents.map((a) => a.sessionId)).toEqual(['worker'])
  expect(own?.agents.map((a) => a.sessionId)).toEqual(['reviewer'])
  const first = primary?.tasks[0]
  if (!first) throw new Error('Missing primary task')
  const placement = view.task(first)
  expect(placement.lead?.sessionId).toBe('worker')
  expect(placement.pending.map((agent) => agent.sessionId)).toEqual(['reviewer'])
  expect(primary?.shared).toBe(true)
  expect(own?.shared).toBe(false)
  expect(primary?.interruptedBySleep).toEqual([])
  pool.apply({
    type: 'update',
    rows: [
      agent('worker', 'primary', 'live', { agentState: { phase: 'working' } }),
      agent('reviewer', 'separate', 'live', { agentKind: 'shell' }),
    ],
  })
  expect(placement.pending).toEqual([])
  expect(primary?.interruptedBySleep.map((agent) => agent.sessionId)).toEqual(['worker'])
  expect(own?.interruptedBySleep.map((agent) => agent.sessionId)).toEqual(['reviewer'])
  // The person's own terminal beside the one agent of a task shares nothing (POD-9323).
  expect(primary?.sharingLabel).toBe('Shared by 2')
  expect(own?.occupancy).toBe('1 terminal')
  const seen: number[][] = []
  const stop = autorun(() => {
    seen.push([primary?.count ?? 0, own?.count ?? 0])
  })
  try {
    pool.apply({ type: 'update', rows: [agent('reviewer', 'primary')] })
    pool.apply({ type: 'update', rows: [agent('worker', 'primary', 'exited', { activityAt })] })
    pool.apply({
      type: 'update',
      rows: [
        {
          kind: 'issue',
          id: 'child',
          value: { id: 'child', machineId: 'primary', archived: true } as never,
        },
      ],
    })
    expect(primary?.occupancy).toBe('1 task · 1 agent')
    pool.apply({
      type: 'update',
      rows: [agent('shell', 'primary', 'live', { agentKind: 'shell' })],
    })
    expect(primary?.shared).toBe(false)
    expect(primary?.occupancy).toBe('1 task · 1 agent · 1 terminal')
    expect(primary?.lastUsed).toBe(activityAt)
    expect(issues).not.toHaveBeenCalled()
    expect(sessions).not.toHaveBeenCalled()
    expect(primary?.shared).toBe(false)
    expect(seen).toEqual([
      [3, 1],
      [4, 0],
      [3, 0],
      [2, 0],
      [3, 0],
    ])
  } finally {
    stop()
  }
})
