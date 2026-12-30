import { autorun, runInAction } from 'mobx'
import { expect, it, vi } from 'vitest'
import { reportAgents } from './live-fixture'
import { MobxPool } from './pool'
import { sidebarNested, sidebarView } from './worklist/sidebar'

const stamp = '2026-10-05T12:00:00Z'
const old = '2026-01-01T00:00:00Z'
const issue = (id: string, patch: object = {}) => ({ id, seq: 1, title: id, stage: 'planning',
  audience: 'human', repoPath: '/synthetic', createdAt: stamp, updatedAt: stamp, ...patch })
const sender = (sessionId: string, patch: object = {}) => ({ sessionId, issueId: 'root',
  cwd: '/synthetic', machineId: 'host', agentKind: 'codex', status: 'exited', archived: true, activityAt: old, ...patch })

for (const history of [32, 128]) {
  it(`reads the shown sidebar neighbourhood without enumerating ${history} archived members`, () => {
    const pool = new MobxPool({ selectedIssueId: null, coarseNow: Date.parse(stamp) })
    reportAgents(pool).online('host', true)
    pool.apply({ type: 'replace', rows: [
      { kind: 'issue', id: 'root', value: issue('root') },
      { kind: 'issue', id: 'child', value: issue('child', { parentId: 'root' }) },
      { kind: 'session', id: 'live', value: sender('live', { status: 'live', archived: false,
        activityAt: stamp, agentState: { state: 'working', since: stamp } }) as never },
      ...Array.from({ length: history }, (_, index) => ({ kind: 'session' as const,
        id: `old-${index}`, value: sender(`old-${index}`) as never })),
    ] })
    const root = pool.worklistRow('root')!
    // Nesting follows parentId alone, so nothing here needs the full member
    // history. This screen must never demand it.
    const members = vi.spyOn(root, 'memberIds', 'get').mockImplementation(() => {
      throw new Error('Sidebar enumerated archived member history')
    })
    let value: ReturnType<ReturnType<typeof sidebarView>['row']>
    const stop = autorun(() => { value = sidebarView(pool).row('root') })
    try {
      expect(value!).toMatchObject({ visibleWorking: true, visibleSessionIds: ['live'], progress: { total: 1 } })
      expect(sidebarNested(root, pool)).toEqual(['child'])
      const read = vi.spyOn(pool, 'row')
      runInAction(() => pool.apply({ type: 'update', rows: [{ kind: 'session', id: 'live',
        value: sender('live', { status: 'live', archived: false, activityAt: '2026-10-05T12:01:00Z',
          agentState: { state: 'working', since: stamp } }) as never }] }))
      expect(value!).toMatchObject({ visibleWorking: true, timing: { sinceMs: Date.parse(stamp) } })
      expect(read.mock.calls.some(([kind, id]) => kind === 'session' && id.startsWith('old-'))).toBe(false)
      expect(members).not.toHaveBeenCalled()
    } finally { stop(); members.mockRestore(); pool.dispose() }
  })
}

it('does not acquire a lane for the nested-child reader without a checkout', () => {
  const pool = new MobxPool({ selectedIssueId: null, coarseNow: Date.parse(stamp) })
  reportAgents(pool)
  pool.apply({ type: 'replace', rows: [{ kind: 'issue', id: 'root', value: issue('root') }] })
  const root = pool.worklistRow('root')!
  // Visibility owns its own member demand; isolate the screen's nesting read.
  const keepPresent = autorun(() => { void root.present })
  const lane = vi.spyOn(root, 'laneMemberIds', 'get')
  const stop = autorun(() => { expect(sidebarNested(root, pool)).toEqual([]) })
  try { expect(lane).not.toHaveBeenCalled() }
  finally { stop(); lane.mockRestore(); keepPresent(); pool.dispose() }
})
