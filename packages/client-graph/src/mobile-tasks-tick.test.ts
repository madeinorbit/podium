import { autorun, runInAction } from 'mobx'
import { afterEach, expect, it, vi } from 'vitest'
import { reportAgents } from './live-fixture'
import { omitGone } from './lookup'
import { attachMobileScreens } from './mobile-screens'
import type { MobileTasksOptions } from './mobile-screens-schema'
import { MobileTasksBoard } from './mobile-tasks'
import { MobxPool } from './pool'
import { LOADING } from './worklist/rollup'

const now = Date.parse('2026-10-05T12:00:00Z')
const options: MobileTasksOptions = {
  showDone: true,
  expanded: [],
  filter: {},
  ordering: 'priority',
  showAgentTasks: false,
}
const issue = (id: string, patch: object = {}) => ({
  id,
  seq: 1,
  title: id,
  description: { value: 'summary description' },
  stage: 'in_progress',
  priority: 2,
  type: 'task',
  audience: 'human' as const,
  repoPath: '/fixture',
  labels: [],
  deps: [],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...patch,
})
const disposals: (() => void)[] = []
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose()
})
async function setup(
  rows: ReturnType<typeof issue>[],
  sessions: Record<string, unknown>[] = [],
) {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: now }, undefined, {
    load: vi.fn(),
    schedule: () => () => {},
  })
  const live = reportAgents(pool, () => now)
  pool.apply({
    type: 'replace',
    rows: [
      ...rows.map((value) => ({ kind: 'issue' as const, id: value.id, value })),
      ...sessions.map((value) => ({
        kind: 'session' as const,
        id: (value as { sessionId: string }).sessionId,
        value,
      })),
    ],
  })
  await attachMobileScreens(pool)
  disposals.push(() => pool.dispose())
  const reader = omitGone(pool.row('mobileScreenReader', 'reader'))
  if (!reader || reader === LOADING) throw new Error('screen reader missing')
  return { pool, reader, live }
}

it('counts a quiet mobile worker until the machine goes offline', async () => {
  const liveAt = new Date(now - 60_000).toISOString()
  const { pool, reader, live } = await setup(
    [issue('root', { memberSessionIds: ['worker'] })],
    [{
      sessionId: 'worker', machineId:'machine', issueId: 'root', status: 'live', agentKind: 'codex',
      activityAt: liveAt,
      agentState: { state: 'working', since: liveAt },
    }],
  )
  live.online('machine', true)
  const board = new MobileTasksBoard(pool, options)
  const model = pool.issueObject('root')
  let tasks: MobileTasksBoard['sections'] | undefined
  let runs = 0, workers = 0
  const stop = autorun(() => { runs += 1; tasks = board.sections })
  disposals.push(autorun(() => { workers = model.confirmedWorkingAgents }))
  disposals.push(stop)
  expect(workers).toBe(1)
  const before = tasks!
  const observed = runs
  runInAction(() => pool.clock.advance(now + 60_000))
  expect(tasks).toBe(before)
  expect(runs).toBe(observed)
  runInAction(() => pool.clock.advance(now + 3_600_000))
  expect(tasks).toBe(before)
  expect(runs).toBe(observed)
  expect(workers).toBe(1)
  live.online('machine', false)
  expect(workers).toBe(0)
  live.online('machine', true)
  expect(workers).toBe(1)
})
