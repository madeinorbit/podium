
// @vitest-environment happy-dom

import { MobxPool } from '@podium/client-graph'
import { createPoolProjection } from '@podium/client-graph/runtime-pool'
import type { RowRecord } from '@podium/client-graph/shared/source'
import { asSessionId, type SessionId } from '@podium/model/browser'
import { act, cleanup, render, } from '@testing-library/react'
import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { useWarmSet } from '@/features/terminal/use-warm-set'
import { sessionPaneFixture } from '../../../../tests/worklist/diagnostics/session-pane-fixture'

vi.mock('./store-worklist-pool', () => ({ useWorklistPoolProjection: () => null }))
const { workspaceSessions, readOrphanWorkspaceSession, pendingWorkspaceIssueHasSession } =
  await import('./workspace-inputs')

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanup()
  for (const dispose of cleanups.splice(0).reverse()) dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function fixture(size = 128) {
  const base = sessionPaneFixture()[0]
  if (!base) throw new Error('Missing synthetic pane fixture')
  const session = (id: string, patch: object = {}): RowRecord => ({
    kind: 'session',
    id,
    value: {
      ...base,
      sessionId: asSessionId(id),
      cwd: '/synthetic/worktree',
      issueId: 'wanted',
      title: id,
      ...patch,
    },
  })
  const rows = Array.from({ length: size }, (_, at) =>
    session(`unvisited-${at}`, {
      issueId: 'history-owner',
      status: 'exited',
      archived: true,
      createdAt: '2020-01-01T00:00:00Z',
      stoppedAt: '2020-01-01T00:00:00Z',
      activityAt: '2020-01-01T00:00:00Z',
      readAt: '2020-01-02T00:00:00Z',
    }),
  )
  // Expired history has a real expired owner; dangling sessions stay resident.
  rows.push({
    kind: 'issue',
    id: 'history-owner',
    value: {
      id: 'history-owner',
      title: 'Synthetic archived owner',
      seq: 1,
      stage: 'done',
      archived: true,
      deletedAt: null,
      createdAt: '2020-01-01T00:00:00Z',
      updatedAt: '2020-01-01T00:00:00Z',
      closedAt: '2020-01-01T00:00:00Z',
      repoPath: '/synthetic',
      worktreePath: '/synthetic/worktree',
    },
  })
  rows.push(session('a'), session('b'), session('foreign-warm', { issueId: 'foreign' }))
  const load = vi.fn(
    (entity: string, id: string) => rows.find((row) => row.kind === entity && row.id === id)?.value,
  )
  const pool = new MobxPool(
    { selectedIssueId: null, coarseNow: Date.parse('2026-10-04T12:00:00Z') },
    undefined,
    {
      load,
      schedule: () => () => {},
    },
  )
  pool.apply({ type: 'replace', rows })
  cleanups.push(() => pool.dispose())
  return {
    pool,
    load,
    session,
    publish: (records: RowRecord[]) => {
      const event = { type: 'update' as const, rows: records }
      pool.apply(event)
    },
  }
}

it.each([
  128, 512,
])('reads only current and retained identities with %i unrelated sessions', (size) => {
  const f = fixture(size),
    read = vi.spyOn(f.pool, 'row'),
    ids = vi.spyOn(f.pool.queries, 'ids')
  expect(
    workspaceSessions(f.pool, new Set(['b', 'a', 'file-tab']), ['foreign-warm', 'a']).map(
      (row) => row.sessionId,
    ),
  ).toEqual(['b', 'a', 'foreign-warm'])
  // Full tabs check presence. SessionModel also marks the resident row for
  // its activity fields. Pin every read, including the marks, and no loads.
  expect(read.mock.calls).toEqual([
    ['session', 'b', 'mark'],
    ['session', 'b'],
    ['session', 'b', 'mark'],
    ['session', 'a', 'mark'],
    ['session', 'a'],
    ['session', 'a', 'mark'],
    ['session', 'a', 'mark'],
    ['session', 'file-tab', 'mark'],
    ['session', 'foreign-warm'],
    ['session', 'foreign-warm', 'mark'],
  ])
  expect(ids).not.toHaveBeenCalled()
  expect(f.load).not.toHaveBeenCalled()
})

it('keeps foreign warm panels through issue switches and drops addressed archive/removal updates', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  const f = fixture()
  function Panels({ active }: { active: SessionId }) {
    const retained = useRef<SessionId[]>([])
    const retainedIds = retained.current
    const read = useCallback(
      (pool: MobxPool) => workspaceSessions(pool, new Set([active]), retainedIds),
      [active, retainedIds],
    )
    const projection = useMemo(() => createPoolProjection(f.pool, read), [read])
    const sessions = useSyncExternalStore(projection.subscribe, projection.getSnapshot)
    const eligible = sessions.filter((row) => !row.archived).map((row) => row.sessionId)
    const warm = useWarmSet(eligible, [active], retained)
    return <output>{[...warm].sort().join(',')}</output>
  }
  const view = render(<Panels active={asSessionId('a')} />)
  view.rerender(<Panels active={asSessionId('b')} />)
  expect(view.container.textContent).toBe('a,b')
  view.rerender(<Panels active={asSessionId('a')} />)
  expect(view.container.textContent).toBe('a,b')
  act(() => f.publish([f.session('b', { archived: true })]))
  expect(view.container.textContent).toBe('a')
  view.rerender(<Panels active={asSessionId('foreign-warm')} />)
  expect(view.container.textContent).toBe('a,foreign-warm')
  act(() => f.publish([{ kind: 'session', id: 'a', value: undefined }]))
  expect(view.container.textContent).toBe('foreign-warm')
})

it('preserves source resume collapse for addressed tabs and foreign warm sessions', () => {
  const f = fixture()
  const resume = { kind: 'codex-thread', value: 'synthetic-twin' }
  f.publish([
    f.session('a', { resume, status: 'exited' }),
    f.session('b', { resume, status: 'live' }),
  ])
  // A group with an active process stays whole; only a parked group collapses.
  expect(workspaceSessions(f.pool, new Set(['a', 'b'])).map((row) => row.sessionId)).toEqual([
    'a',
    'b',
  ])
  f.publish([f.session('b', { resume, status: 'hibernated' })])
  expect(f.pool.queries.collapsed('a')).toBe(true)
  expect(workspaceSessions(f.pool, new Set(['a', 'b']), ['a']).map((row) => row.sessionId)).toEqual(
    ['b'],
  )
})

it('discovers deleted-worktree orphans in source order, with the current pane preferred', () => {
  const f = fixture()
  f.publish([
    f.session('a', { cwd: '/synthetic/gone/subdir' }),
    f.session('b', { cwd: '/synthetic/gone' }),
  ])
  expect(readOrphanWorkspaceSession(f.pool, '/synthetic/gone', 'b')?.sessionId).toBe('b')
  expect(readOrphanWorkspaceSession(f.pool, '/synthetic/gone', null)?.sessionId).toBe('a')
  expect(readOrphanWorkspaceSession(f.pool, '/synthetic/gone-other', null)).toBeNull()
})

it('reads only the winning orphan while unrelated session history grows', () => {
  const f = fixture(512)
  f.publish([f.session('a', { cwd: '/synthetic/gone' })])
  const read = vi.spyOn(f.pool, 'row'),
    ids = vi.spyOn(f.pool.queries, 'ids')
  expect(readOrphanWorkspaceSession(f.pool, '/synthetic/gone', null)?.sessionId).toBe('a')
  expect(read.mock.calls).toEqual([
    ['session', 'a'],
    ['session', 'a', 'mark'],
  ])
  expect(f.load).not.toHaveBeenCalled()
  expect(ids).not.toHaveBeenCalled()
})
it('preserves filesystem-root and Windows ancestor matching for the orphan fallback', () => {
  const f = fixture()
  expect(readOrphanWorkspaceSession(f.pool, '/', null)?.sessionId).toBe('a')
  f.publish([f.session('a', { cwd: String.raw`C:\Repo\gone\nested` })])
  expect(readOrphanWorkspaceSession(f.pool, String.raw`c:\repo\gone`, null)?.sessionId).toBe('a')
})
it('updates the orphan winner when its cwd or eligibility changes', () => {
  const f = fixture()
  f.publish([
    f.session('a', { cwd: '/synthetic/gone' }),
    f.session('b', { cwd: '/synthetic/gone' }),
  ])
  const projection = createPoolProjection(
    f.pool,
    (pool) => readOrphanWorkspaceSession(pool, '/synthetic/gone', null)?.sessionId,
  )
  const stop = projection.subscribe(() => {})
  try {
    expect(projection.getSnapshot()).toBe('a')
    f.publish([f.session('a', { cwd: '/synthetic/gone', archived: true })])
    expect(projection.getSnapshot()).toBe('b')
    f.publish([f.session('b', { cwd: '/synthetic/elsewhere' })])
    expect(projection.getSnapshot()).toBeUndefined()
  } finally {
    stop()
  }
})
it('checks pending launch membership outside the tab roster, including shell seats', () => {
  const f = fixture(),
    ids = vi.spyOn(f.pool.queries, 'ids')
  expect(pendingWorkspaceIssueHasSession(f.pool, '')).toBe(false)
  expect(ids).not.toHaveBeenCalled()
  f.publish([f.session('untabbed-shell', { issueId: 'launch', agentKind: 'shell' })])
  expect(pendingWorkspaceIssueHasSession(f.pool, 'launch')).toBe(true)
  expect(pendingWorkspaceIssueHasSession(f.pool, 'missing')).toBe(false)
  expect(ids.mock.calls.every(([question]) => question.kind === 'commandIssueSessions')).toBe(true)
})
