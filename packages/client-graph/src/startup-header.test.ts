import { autorun, runInAction } from 'mobx'
import { expect, it, vi } from 'vitest'
import { HeaderSession } from './header-companion'
import { headerEntities } from './header-entities'
import { headerView } from './header-views'
import { reportAgents } from './live-fixture'
import { MobxPool } from './pool'

it('prepares header session fields in bounded turns and keeps current machine contributions', async () => {
  const now = Date.parse('2026-10-05T12:00:00Z')
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: now }, undefined, {
    schedule: () => () => {},
  })
  reportAgents(pool)
  const rows = Array.from({ length: 97 }, (_, at) => ({
    sessionId: `session-${at}`,
    agentKind: 'codex',
    status: 'live',
    machineId: 'host-a',
    cwd: '/synthetic',
    resumable: true,
    lastActiveAt: new Date(now).toISOString(),
    agentState: { state: 'idle', since: new Date(now).toISOString(), outcome: 'done' },
  }))
  runInAction(() => {
    pool.apply({
      type: 'replace',
      rows: rows.map((value) => ({
        kind: 'session' as const,
        id: value.sessionId,
        value: value as never,
      })),
    })
    for (const value of rows) headerEntities(pool).change('session', value.sessionId, value)
  })
  const read = vi.spyOn(HeaderSession.prototype, 'working', 'get')
  const turns: number[] = []
  const stops: (() => void)[] = []
  let count = 0
  let stop = () => {}
  try {
    await headerView(pool).prepareStartup(
      async () => {
        turns.push(read.mock.calls.length)
      },
      (disposer) => stops.push(disposer),
      () => false,
    )
    expect(turns).toEqual([32, 64, 96])
    expect(read).toHaveBeenCalledTimes(97)
    stop = autorun(() => {
      count = headerView(pool).workingCount()
      headerView(pool).aggregate('host-a' as never)
      headerView(pool).aggregate('host-b' as never)
    })
    expect(count).toBe(0)
    expect(read).toHaveBeenCalledTimes(97)
    runInAction(() => {
      const value = { ...rows[0]!, machineId: 'host-b' }
      pool.apply({
        type: 'update',
        rows: [{ kind: 'session', id: value.sessionId, value: value as never }],
      })
      headerEntities(pool).change('session', value.sessionId, value)
    })
    expect(headerView(pool).aggregate('host-a' as never).count).toBe(96)
    expect(headerView(pool).aggregate('host-b' as never).count).toBe(1)
  } finally {
    for (const release of stops.reverse()) release()
    stop()
    read.mockRestore()
    pool.dispose()
  }
})
