import type { SessionView } from '@podium/client-core/session-values'
import type { IssueNavigationModel } from '@podium/client-core/values'
import { fullDevice } from '@podium/client-graph/full-device-fixture'
import { reportAgents } from '@podium/client-graph/live-fixture'
import { missionView } from '@podium/client-graph/mission-view'
import { MobxPool } from '@podium/client-graph/pool'
import { LOADING } from '@podium/client-graph/worklist/rollup'
import { autorun, runInAction } from 'mobx'
import { expect, it, vi } from 'vitest'
import { missionPaneReader } from '../harness/src/mission-pane'

const stamp = '2026-10-01T12:00:00Z'
const VISIBLE = 24
function fixture(scale: number) {
  const issues = Array.from({ length: 128 * scale + 1 }, (_, index) => ({
    id: index ? `child-${String(index).padStart(4, '0')}` : 'root',
    seq: index + 1,
    parentId: index ? 'root' : null,
    title: `Task ${index}`,
    stage: 'in_progress',
    description: '',
    deps: [],
    repoPath: '/synthetic',
    createdAt: stamp,
    updatedAt: stamp,
    readAt: stamp,
  })) as unknown as IssueNavigationModel[]
  const sessions = issues.map((issue, index) => ({
    sessionId: `seat-${index}`,
    issueId: issue.id,
    title: `Agent ${index}`,
    cwd: '/synthetic',
    machineId: 'host',
    agentKind: 'codex',
    status: 'live',
    archived: false,
    createdAt: stamp,
    activityAt: stamp,
    agentState: { state: 'working', since: stamp },
  })) as unknown as SessionView[]
  const pool = fullDevice(
    new MobxPool({ selectedIssueId: 'root', coarseNow: Date.parse(stamp) }, undefined, {
      load: () => undefined,
      worklist: 'demand',
    }),
  )
  runInAction(() => reportAgents(pool).online('host', true))
  pool.apply({
    type: 'replace',
    rows: [
      ...issues.map((value) => ({ kind: 'issue' as const, id: value.id, value })),
      ...sessions.map((value) => ({ kind: 'session' as const, id: value.sessionId, value })),
    ],
  })
  return { pool, sessions }
}
/** The mounted spine reads rich fields only for the mounted task bands. */
function click(pane: ReturnType<typeof missionPaneReader>, selectedIssueId: string) {
  return pane.read({ selectedIssueId, paneA: null, paneB: null, split: false, mode: 'full' })
}

it('records first click and revisit once at 1x and 4x', async () => {
  for (const scale of [1, 4]) {
    const { pool } = fixture(scale)
    const pane = missionPaneReader(pool, VISIBLE)
    const read = vi.spyOn(pool, 'row')
    const start = performance.now()
    let value: ReturnType<typeof click> = LOADING
    let stop = autorun(() => {
      value = click(pane, 'root')
    })
    await vi.waitFor(() => {
      pool.hydrate()
      expect(value).not.toBe(LOADING)
    })
    const firstMs = performance.now() - start
    const summaries = (kind: string) =>
      read.mock.calls.filter(([entity, , absent]) => entity === kind && absent === undefined).length
    const first = { issue: summaries('issue'), session: summaries('session') }
    stop()
    read.mockClear()
    const revisit = performance.now()
    stop = autorun(() => {
      value = click(pane, 'child-0001')
    })
    await vi.waitFor(() => {
      pool.hydrate()
      expect(value).not.toBe(LOADING)
    })
    const revisitMs = performance.now() - revisit
    try {
      expect(value).not.toBe(LOADING)
      console.info(
        '[mission click]',
        JSON.stringify({
          scale,
          visible: VISIBLE,
          firstMs,
          revisitMs,
          first,
          revisit: { issue: summaries('issue'), session: summaries('session') },
        }),
      )
    } finally {
      stop()
      read.mockRestore()
      pane.dispose()
      pool.dispose()
    }
  }
})

it('prepares display fields only for visible rows at 1x and 4x', async () => {
  for (const scale of [1, 4]) {
    const { pool } = fixture(scale)
    const pane = missionPaneReader(pool, VISIBLE)
    const reader = pane.open('root').reader
    const title = vi.spyOn(reader, 'title')
    const presentation = vi.spyOn(reader, 'presentation')
    let value: ReturnType<typeof click> = LOADING
    const stop = autorun(() => {
      value = click(pane, 'root')
    })
    try {
      await vi.waitFor(() => {
        pool.hydrate()
        expect(value).not.toBe(LOADING)
      })
      // Header counts need the tree's facts. Rich strip fields belong only to
      // the header and mounted bands, including while async warming retries.
      for (const read of [title, presentation]) {
        const ids = new Set(read.mock.calls.map(([issue]) => issue.id))
        expect(ids.size, `display fields at ${scale}x`).toBeGreaterThan(0)
        expect(ids.size, `display fields at ${scale}x`).toBeLessThanOrEqual(VISIBLE + 1)
      }
    } finally {
      stop()
      title.mockRestore()
      presentation.mockRestore()
      pane.dispose()
      pool.dispose()
    }
  }
})

it('a heartbeat leaves mission shape and unchanged counts observed without rederiving the pane', async () => {
  const { pool, sessions } = fixture(4)
  const pane = missionPaneReader(pool, VISIBLE)
  let value: ReturnType<typeof click> = LOADING
  const stop = autorun(() => {
    value = click(pane, 'root')
  })
  await vi.waitFor(() => {
    pool.hydrate()
    expect(value).not.toBe(LOADING)
  })
  const screen = pane.screen('root')!
  const before = { rows: screen.rows, visible: screen.visibleRows, crew: screen.crewIds }
  try {
    runInAction(() =>
      pool.apply({
        type: 'update',
        rows: [
          {
            kind: 'session',
            id: sessions[1]!.sessionId,
            value: { ...sessions[1]!, activityAt: '2026-10-01T12:00:01Z' },
          },
        ],
      }),
    )
    expect(runInAction(() => pool.sessionObject(sessions[1]!.sessionId).activityAt)).toBe(
      '2026-10-01T12:00:01Z',
    )
    expect({ rows: screen.rows, visible: screen.visibleRows, crew: screen.crewIds }).toEqual(before)
    expect(screen.rows).toBe(before.rows)
    expect(screen.visibleRows).toBe(before.visible)
    expect(screen.crewIds).toBe(before.crew)
  } finally {
    stop()
    pane.dispose()
    pool.dispose()
  }
})

it('recomputes only the changed issue and its ancestors, and stops unchanged scalar counts', () => {
  const { pool, sessions } = fixture(4)
  const reader = missionView(pool),
    deck = reader.deck('root')
  const publications: unknown[] = []
  const stop = autorun(() => {
    publications.push({ ids: deck.rowIds(), rollup: deck.model('root').rollup })
  })
  const ran: string[] = []
  reader.stats.onRollup = (id) => ran.push(id)
  try {
    pool.apply({
      type: 'update',
      rows: [
        {
          kind: 'session',
          id: sessions[1]!.sessionId,
          value: { ...sessions[1]!, activityAt: '2026-10-01T12:00:01Z' },
        },
      ],
    })
    expect(runInAction(() => pool.sessionObject(sessions[1]!.sessionId).activityAt)).toBe(
      '2026-10-01T12:00:01Z',
    )
    // Activity has its own scalar; unchanged count getters need no roll-up.
    expect(ran).toEqual([])
    expect(publications).toHaveLength(1)
    ran.length = 0
    pool.apply({
      type: 'update',
      rows: [
        {
          kind: 'session',
          id: sessions[1]!.sessionId,
          value: {
            ...sessions[1]!,
            activityAt: '2026-10-01T12:00:01Z',
            agentState: { state: 'idle', since: '2026-10-01T12:00:01Z' },
          },
        },
      ],
    })
    expect(new Set(ran)).toEqual(new Set(['child-0001', 'root']))
    expect(publications).toHaveLength(2)
    expect(deck.model('root').workingAgentCount).toBe(512)
  } finally {
    reader.stats.onRollup = undefined
    stop()
    pool.dispose()
  }
})
