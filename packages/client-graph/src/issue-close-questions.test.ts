import { autorun, runInAction } from 'mobx'
import { expect, it, vi } from 'vitest'
import { insideReader, measureWork } from '../../../tests/worklist/harness/src/work-meter'
import { issuePages } from './issue-page'
import { reportAgents } from './live-fixture'
import { MobxPool } from './pool'
import type { RowRecord, RowSourceEvent } from './shared/source'
import { LOADING } from './worklist/rollup'

const old = '2020-01-01T00:00:00Z'
const issue = (id: string, patch: object = {}): RowRecord =>
  ({
    kind: 'issue',
    id,
    value: {
      id,
      seq: 1,
      title: id,
      description: '',
      stage: 'planning',
      parentBranch: 'main',
      repoPath: '/fixture',
      audience: 'human',
      labels: [],
      deps: [],
      priority: 2,
      createdAt: old,
      updatedAt: old,
      ...patch,
    },
  }) as RowRecord
const session = (id: string, patch: object = {}): RowRecord =>
  ({
    kind: 'session',
    id,
    value: {
      sessionId: id,
      machineId: 'host',
      issueId: 'target',
      title: id,
      agentKind: 'codex',
      status: 'live',
      cwd: '/fixture',
      createdAt: old,
      activityAt: old,
      archived: false,
      agentState: { state: 'working', since: old },
      ...patch,
    },
  }) as RowRecord
function fixture(rows: RowRecord[]) {
  const values = new Map(rows.map((row) => [`${row.kind}:${row.id}`, row.value]))
  const pool = new MobxPool(
    { selectedIssueId: null, coarseNow: Date.parse('2026-10-05') },
    undefined,
    {
      load: (kind, id) => values.get(`${kind}:${id}`),
      worklist: 'demand',
      schedule: () => () => {},
    },
  )
  reportAgents(pool).online('host', true)
  pool.apply({ type: 'replace', rows })
  return {
    pool,
    publish(event: RowSourceEvent) {
      for (const row of event.rows) {
        if (row.value) values.set(`${row.kind}:${row.id}`, row.value)
        else values.delete(`${row.kind}:${row.id}`)
      }
      pool.apply(event)
    },
    fresh(rows: RowRecord[]) {
      pool.apply({ type: 'replace', rows })
    },
  }
}

it('maintains canonical web session concerns without counting archives, shells or collapsed twins', () => {
  const f = fixture([
    issue('target'),
    session('working'),
    session('offer', { offer: { message: 'Choose', actions: [], createdAt: old } }),
    session('archive', { archived: true }),
    session('shell', { agentKind: 'shell', busy: true }),
    session('stopped', { status: 'exited' }),
    session('a-twin', { status: 'exited', resume: { kind: 'codex-thread', value: 'twins' } }),
    session('z-twin', {
      status: 'hibernated',
      activityAt: '2020-01-02',
      resume: { kind: 'codex-thread', value: 'twins' },
    }),
  ])
  try {
    expect(f.pool.queries.collapsed('a-twin')).toBe(true)
    expect(f.pool.queries.collapsed('z-twin')).toBe(false)
    expect(issuePages(f.pool).closeFacts('target')).not.toBe(LOADING)
    expect(issuePages(f.pool).closeFacts('absent')).toBeUndefined()
    // Both live agents compute. One also has an open offer.
    expect(f.pool.queries.issueCloseCounts('target')).toEqual({ offers: 1, working: 2 })
    f.publish({
      type: 'update',
      rows: [
        session('a-twin', { status: 'live', resume: { kind: 'codex-thread', value: 'twins' } }),
      ],
    })
    expect(f.pool.queries.issueCloseCounts('target')).toEqual({ offers: 1, working: 3 })
  } finally {
    f.pool.dispose()
  }
})

it('publishes only affected owners across moves, optimism, rollback, deletion and replacement', () => {
  // An offer counts whether or not the pool holds the row; work only with the live feed beside it.
  const offered = { offer: { message: 'Choose', actions: [], createdAt: old } }
  const f = fixture([issue('target'), issue('other'), session('seat', offered)])
  let runs = 0,
    seen: unknown
  const stop = autorun(() => {
    runs++
    seen = f.pool.queries.issueCloseCounts('target')
  })
  try {
    expect(seen).toEqual({ offers: 1, working: 1 })
    f.publish({ type: 'update', rows: [session('seat', { ...offered, title: 'Renamed' })] })
    expect(runs).toBe(1)
    f.publish({ type: 'update', rows: [session('foreign', { issueId: 'other' })] })
    expect(runs).toBe(1)
    runInAction(() =>
      f.pool.tables.session.set('seat', session('seat', { ...offered, issueId: 'other' }).value as never),
    )
    expect(seen).toEqual({ offers: 0, working: 0 })
    runInAction(() => f.pool.tables.session.delete('seat'))
    // The row is cold again. Its offer survives, but its execution is unconfirmed.
    expect(seen).toEqual({ offers: 1, working: 0 })
    f.publish({ type: 'update', rows: [session('seat', { ...offered, issueId: 'other' })] })
    expect(seen).toEqual({ offers: 0, working: 0 })
    f.publish({ type: 'update', rows: [{ kind: 'session', id: 'seat', value: undefined }] })
    expect(seen).toEqual({ offers: 0, working: 0 })
    f.fresh([issue('target'), session('fresh')])
    expect(seen).toEqual({ offers: 0, working: 1 })
  } finally {
    stop()
    f.pool.dispose()
  }
})

it('counts raw direct children and canonical finished outcomes across parent moves and local edits', () => {
  const f = fixture([
    issue('target'),
    issue('other'),
    issue('open', { parentId: 'target' }),
    issue('done', { parentId: 'target', stage: 'done', archived: true }),
    issue('deleted', { parentId: 'target', deletedAt: old, closedReason: 'cancelled' }),
  ])
  let seen: unknown,
    runs = 0
  const stop = autorun(() => {
    runs++
    seen = f.pool.queries.issueChildCounts('target')
  })
  try {
    expect(seen).toEqual({ childCount: 3, childDoneCount: 2 })
    f.publish({ type: 'update', rows: [issue('open', { parentId: 'target', title: 'Renamed' })] })
    expect(runs).toBe(1)
    runInAction(() =>
      f.pool.tables.issue.set(
        'open',
        issue('open', { parentId: 'other', stage: 'done' }).value as never,
      ),
    )
    expect(seen).toEqual({ childCount: 2, childDoneCount: 2 })
    runInAction(() => f.pool.tables.issue.delete('open'))
    expect(seen).toEqual({ childCount: 3, childDoneCount: 2 })
    f.publish({ type: 'update', rows: [issue('open', { parentId: 'target', stage: 'done' })] })
    expect(seen).toEqual({ childCount: 3, childDoneCount: 3 })
    f.publish({ type: 'update', rows: [{ kind: 'issue', id: 'open', value: undefined }] })
    expect(seen).toEqual({ childCount: 2, childDoneCount: 2 })
    f.fresh([issue('target')])
    expect(seen).toEqual({ childCount: 0, childDoneCount: 0 })
  } finally {
    stop()
    f.pool.dispose()
  }
})

it('keeps question and git payloads out of the structurally compared close answer', () => {
  for (const scale of [1, 4]) {
    const payload = () => ({
      needsHuman: true,
      asked: { question: 'Ship?', history: Array.from({ length: 128 * scale }, (_, n) => ({ n })) },
      gitState: {
        shared: true,
        dirtyOwn: 2,
        dirtyFiles: 9,
        merged: false,
        commits: Array.from({ length: 128 * scale }, (_, n) => ({
          sha: String(n),
          files: [String(n)],
        })),
      },
    })
    const f = fixture([issue('target', payload())])
    let runs = 0,
      seen: unknown
    const stop = autorun(() => {
      runs++
      seen = issuePages(f.pool).closeFacts('target')
    })
    try {
      expect(seen).toEqual({
        subject: {
          needsHuman: true,
          asked: { question: 'Ship?' },
          git: { dirty: 2, delivery: 128 * scale, shared: true, merged: false },
          parentBranch: 'main',
          childCount: 0,
          childDoneCount: 0,
        },
        members: { offers: 0, working: 0 },
      })
      f.publish({ type: 'update', rows: [issue('target', payload())] })
      expect(runs).toBe(1)
    } finally {
      stop()
      f.pool.dispose()
    }
  }
})

it('keeps first/repeated close reads and unrelated updates flat as target history grows 1x/4x', async () => {
  async function measured(scale: 1 | 4) {
    const rows = [
      issue('target'),
      issue('other'),
      session('current'),
      ...Array.from({ length: 128 * scale }, (_, n) =>
        session(`history-${n}`, { archived: true, status: 'exited' }),
      ),
      ...Array.from({ length: 128 * scale }, (_, n) =>
        issue(`child-${n}`, { parentId: 'target', stage: 'done', archived: true }),
      ),
      ...Array.from({ length: 128 * scale }, (_, n) =>
        session(`foreign-${n}`, { issueId: 'other', archived: true }),
      ),
    ]
    const f = fixture(rows),
      ids = vi.spyOn(f.pool.queries, 'ids')
    let close: unknown,
      runs = 0
    try {
      const reads = await measureWork(
        async () =>
          insideReader('close action', () => {
            for (let n = 0; n < 3; n++) close = issuePages(f.pool).closeFacts('target')
          }),
        { pool: f.pool },
      )
      expect(close).toMatchObject({
        subject: { childCount: 128 * scale, childDoneCount: 128 * scale },
        members: { offers: 0, working: 1 },
      })
      const stop = autorun(() => {
        runs++
        close = issuePages(f.pool).closeFacts('target')
      })
      try {
        const unrelated = await measureWork(
          async () =>
            insideReader('unrelated close update', () => {
              f.publish({
                type: 'update',
                rows: [
                  session('foreign-0', {
                    issueId: 'other',
                    archived: true,
                    activityAt: '2026-10-05',
                  }),
                ],
              })
            }),
          { pool: f.pool },
        )
        expect(runs).toBe(1)
        expect(ids).not.toHaveBeenCalled()
        return { reads: reads.work, unrelated: unrelated.work }
      } finally {
        stop()
      }
    } finally {
      ids.mockRestore()
      f.pool.dispose()
    }
  }
  const first = await measured(1),
    second = await measured(4)
  console.info('close facts work 1x/4x', JSON.stringify({ first, second }))
  for (const action of ['reads', 'unrelated'] as const)
    for (const counter of ['rows', 'derivations', 'elements', 'visits'] as const)
      expect(second[action][counter]).toBe(first[action][counter])
})
