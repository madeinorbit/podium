/** Running sessions order by the activity feed, stopped ones by the last stop.
 * A feed tick can reorder a list without lighting the dot or moving a read mark. */
import '@podium/client-graph/synced-models'
import { compareRecency } from '@podium/client-core/focus'
import {
  type SessionView,
  sessionActivityAt,
  sessionView,
} from '@podium/client-core/session-values'
import { pickPaneSession, repoUsageAt } from '@podium/client-core/values'
import { autorun, runInAction } from 'mobx'
import { describe, expect, it } from 'vitest'
import { fullDevice } from './full-device-fixture'
import { issuePages } from './issue-page'
import { liveFixture } from './live-fixture'
import { defaultSeat } from './mission-seat'
import { missionView } from './mission-view'
import type { SessionModel } from './models'
import { navigationActivity } from './navigation-activity'
import { MobxPool } from './pool'
import { sessionRow } from './session-row'
import { worklistView } from './worklist/view-model'

const T0 = Date.parse('2026-12-11T09:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()
const NOW = T0 + 60 * 60_000
/** Records at the turn starts: A at T0, B one second later, C two. */
const RECORD = { A: iso(T0), B: iso(T0 + 1_000), C: iso(T0 + 2_000) } as const

const issue = {
  id: 'task',
  seq: 1,
  title: 'task',
  stage: 'in_progress',
  audience: 'human',
  repoPath: '/repo',
  worktreePath: '/repo',
  createdAt: iso(T0 - 60_000),
  updatedAt: iso(T0 - 60_000),
  // Read after every record, before every reading below.
  readAt: iso(T0 + 3_000),
}
const session = (id: keyof typeof RECORD) => ({
  sessionId: id,
  issueId: 'task',
  title: id,
  cwd: '/repo',
  machineId: 'm-a',
  agentKind: 'claude-code',
  status: 'live',
  archived: false,
  createdAt: RECORD[id],
  activityAt: RECORD[id],
  readAt: iso(T0 + 3_000),
  agentState: { state: 'working', since: RECORD[id] },
})

const entry = (id: string, ms: number, live = true) => ({
  id,
  activityAt: iso(ms),
  busy: true,
  live,
  agent: null,
})

function world(options: { loader?: boolean } = {}) {
  const pool = new MobxPool(
    { selectedIssueId: null, coarseNow: NOW },
    undefined,
    options.loader ? { load: () => undefined, schedule: () => () => {} } : undefined,
  )
  if (!options.loader) fullDevice(pool)
  pool.apply({
    type: 'replace',
    rows: [
      { kind: 'issue', id: 'task', value: issue as never },
      ...(['A', 'B', 'C'] as const).map((id) => ({
        kind: 'session' as const,
        id,
        value: session(id) as never,
      })),
    ],
  })
  const live = liveFixture(pool, () => NOW)
  live.online('m-a', true)
  const feed = (...frames: Parameters<typeof live.live.applyActivityFeed>[0]) =>
    runInAction(() => live.live.applyActivityFeed(frames))
  const models = () => (['A', 'B', 'C'] as const).map((id) => pool.sessionObject(id))
  /** The same models as the client-core functions take them (the wire-shaped `SessionView`). */
  const views = () => models() as unknown as SessionView[]
  return { pool, live, feed, models, views }
}

/** Reads `read` under an autorun, as a screen would, and returns the latest value each time. */
function watch<T>(read: () => T) {
  let value: T | undefined
  const stop = autorun(() => {
    value = read()
  })
  return { get: () => value as T, stop }
}

describe('the activity time orders lists (2)', () => {
  it('the sidebar orders a row by the readings; a moving reading leads within one batch; a dropped feed keeps the order', () => {
    const { pool, feed } = world()
    try {
      const row = worklistView(pool).row(pool.issueObject('task'))
      const order = watch(() => [...row.visibleSessionIds])
      // No reading yet: the records' order, newest first.
      expect(order.get()).toEqual(['C', 'B', 'A'])
      feed({
        kind: 'snapshot',
        entries: [
          entry('A', T0 + 5 * 60_000),
          entry('B', T0 + 9 * 60_000),
          entry('C', T0 + 7 * 60_000),
        ],
      })
      expect(order.get()).toEqual(['B', 'C', 'A'])
      // A's reading moves past the others: first, in the same feed batch.
      feed({ kind: 'update', changed: [entry('A', T0 + 10 * 60_000)], removed: [] })
      expect(order.get()).toEqual(['A', 'B', 'C'])
      // The feed is dropped: every reading goes unknown with its last value; nothing moves.
      feed({ kind: 'unknown' })
      expect(order.get()).toEqual(['A', 'B', 'C'])
      // A machine offline: its sessions' entries are last known; they keep their place.
      feed({
        kind: 'update',
        changed: [entry('A', T0 + 10 * 60_000, false), entry('B', T0 + 9 * 60_000, false)],
        removed: [],
      })
      expect(order.get()).toEqual(['A', 'B', 'C'])
      order.stop()
    } finally {
      pool.dispose()
    }
  })

  it("the issue page's open sessions and the mission view's newest follow the readings", () => {
    const { pool, feed } = world()
    const page = issuePages(pool)
    try {
      const active = watch(() => {
        const list = page.row('task').activeSessions
        return typeof list === 'symbol' ? list : list.map((s) => s.sessionId)
      })
      const newest = watch(() => missionView(pool).newest('task')?.sessionId)
      expect(active.get()).toEqual(['C', 'B', 'A'])
      expect(newest.get()).toBe('C')
      feed({
        kind: 'snapshot',
        entries: [
          entry('A', T0 + 9 * 60_000),
          entry('B', T0 + 5 * 60_000),
          entry('C', T0 + 7 * 60_000),
        ],
      })
      expect(active.get()).toEqual(['A', 'C', 'B'])
      expect(newest.get()).toBe('A')
      feed({ kind: 'update', changed: [entry('B', T0 + 20 * 60_000)], removed: [] })
      expect(active.get()).toEqual(['B', 'A', 'C'])
      expect(newest.get()).toBe('B')
      active.stop()
      newest.stop()
    } finally {
      page.dispose()
      pool.dispose()
    }
  })

  it("the phone's attention order (compareRecency) follows the readings", () => {
    const { pool, feed, views } = world()
    try {
      const order = watch(() =>
        [...views()].sort((a, b) => compareRecency(a, b, NOW)).map((s) => s.sessionId),
      )
      expect(order.get()).toEqual(['C', 'B', 'A'])
      feed({
        kind: 'snapshot',
        entries: [entry('A', T0 + 9 * 60_000), entry('B', T0 + 5 * 60_000)],
      })
      expect(order.get()).toEqual(['A', 'B', 'C'])
      order.stop()
    } finally {
      pool.dispose()
    }
  })
})

describe('M1: most recent picks read the activity time', () => {
  it('the flight deck seat, the pane pick and the issue seat take the newest reading', () => {
    const { pool, feed, models, views } = world()
    try {
      const picks = watch(() => ({
        deck: defaultSeat(models(), null)?.sessionId,
        pane: pickPaneSession(views(), null),
        seat: pool.issueObject('task').liveSeatId,
      }))
      expect(picks.get()).toEqual({ deck: 'C', pane: 'C', seat: 'C' })
      feed({ kind: 'snapshot', entries: [entry('A', T0 + 9 * 60_000)] })
      expect(picks.get()).toEqual({ deck: 'A', pane: 'A', seat: 'A' })
      picks.stop()
    } finally {
      pool.dispose()
    }
  })

  it("the header's most recent session (the session questions) takes the newest reading", () => {
    const { pool, feed } = world({ loader: true })
    try {
      const recent = watch(() => pool.queries.ids({ kind: 'headerRecentSession' }))
      const root = watch(() =>
        pool.queries.activity({ kind: 'commandRootActivity', roots: ['/repo'] }),
      )
      expect(recent.get()).toEqual(['C'])
      expect(root.get()).toBe(T0 + 2_000)
      // A feed entry re-files its session; the stored row is not written.
      const stored = pool.tables.session.get('A')
      feed({ kind: 'snapshot', entries: [entry('A', T0 + 9 * 60_000)] })
      expect(recent.get()).toEqual(['A'])
      expect(root.get()).toBe(T0 + 9 * 60_000)
      expect(pool.tables.session.get('A')).toBe(stored)
      // The entry is removed (the session stopped): the record's time again.
      feed({ kind: 'update', changed: [], removed: ['A'] })
      expect(recent.get()).toEqual(['C'])
      recent.stop()
      root.stop()
    } finally {
      pool.dispose()
    }
  })
})

describe('M3, M4: usage and shown ages read the activity time', () => {
  it("repository usage and a row's age take the reading; an older live reading wins too", () => {
    const { pool, feed, models } = world()
    try {
      const repo = { path: '/repo', worktrees: [] }
      const seen = watch(() => ({
        usage: repoUsageAt(repo, models()),
        age: pool.sessionObject('A').activityAt,
      }))
      expect(seen.get()).toEqual({ usage: T0 + 2_000, age: RECORD.A })
      feed({ kind: 'snapshot', entries: [entry('A', T0 + 9 * 60_000)] })
      expect(seen.get()).toEqual({ usage: T0 + 9 * 60_000, age: iso(T0 + 9 * 60_000) })
      // The machine clock can be behind. Its reading still wins.
      feed({
        kind: 'update',
        changed: [entry('A', T0 - 60_000), entry('B', T0 - 65_000), entry('C', T0 - 70_000)],
        removed: [],
      })
      expect(seen.get().age).toBe(iso(T0 - 60_000))
      expect(pool.issueObject('task').tipActivityAt).toBe(iso(T0 - 60_000))
      expect(sessionActivityAt({ activityAt: RECORD.B })).toBe(RECORD.B)
      seen.stop()
    } finally {
      pool.dispose()
    }
  })
})

describe('unread and the read mark follow the last finished turn', () => {
  /** Every decision this task keeps on the record, read as a screen would. */
  const decisions = (pool: MobxPool, models: () => SessionModel[]) => ({
    issueUnread: pool.issueObject('task').unread,
    sessionUnread: models().map((s) => s.unread),
    rowUnread: worklistView(pool).row(pool.issueObject('task')).emphasizeUnread,
    retained: worklistView(pool).row(pool.issueObject('task')).retained,
    finishes: models().map((s) => s.turnFinishedAt),
    // markRead's cover for an issue (`coveringReadAt`, the navigation activity).
    cover: navigationActivity(pool).activityAt('task'),
  })

  it('unread, the roll-up, retention and the read cover are the same with and without a newer reading', () => {
    const { pool, feed, models } = world()
    try {
      const seen = watch(() => decisions(pool, models))
      const without = seen.get()
      expect(without.issueUnread).toBe(false)
      expect(without.cover).toBe(issue.updatedAt)
      // Every reading is newer than the read cursor.
      feed({
        kind: 'snapshot',
        entries: [
          entry('A', T0 + 9 * 60_000),
          entry('B', T0 + 8 * 60_000),
          entry('C', T0 + 7 * 60_000),
        ],
      })
      expect(pool.sessionObject('A').activityTimeMs).toBe(T0 + 9 * 60_000)
      expect(seen.get()).toEqual(without)
      seen.stop()
    } finally {
      pool.dispose()
    }
  })
})

it('a cold offline list uses cached activity for a running session and final values after a stop', () => {
  const pool = fullDevice(new MobxPool({ selectedIssueId: null, coarseNow: NOW }))
  const { live } = liveFixture(pool, () => NOW)
  const active = iso(T0 + 8_000)
  const finished = iso(T0 + 7_000)
  const older = iso(T0 + 4_000)
  // The cache predates the stop of A and C, and the record of B still has an older run.
  live.seedCachedReadings(
    (['A', 'B', 'C'] as const).map((id) => ({
      topic: 'session.activity',
      id,
      observedAt: NOW,
      value: {
        activityAt: id === 'B' ? iso(T0 + 6_000) : iso(NOW),
        active: false,
        busy: false,
        lastInputAt: null,
        lastOutputAt: null,
      },
    })),
  )
  pool.apply({
    type: 'replace',
    rows: [
      { kind: 'issue', id: 'task', value: issue as never },
      ...(['A', 'B', 'C'] as const).map((id) => ({
        kind: 'session' as const,
        id,
        value: sessionView({
          ...session(id),
          status: id === 'B' ? 'live' : id === 'A' ? 'hibernated' : 'exited',
          finalActivityAt: id === 'A' ? active : id === 'B' ? iso(NOW) : older,
          finalTurnFinishedAt: id === 'C' ? RECORD.C : finished,
        }) as never,
      })),
    ],
  })
  try {
    const models = (['A', 'B', 'C'] as const).map((id) => pool.sessionObject(id))
    const rows = models.map((model) => {
      const row = sessionRow(pool, model.id)
      if (!row || typeof row === 'symbol') throw new Error('Missing offline session')
      return row
    })
    expect(rows.sort((a, b) => compareRecency(a, b, NOW)).map((s) => s.sessionId)).toEqual([
      'A',
      'B',
      'C',
    ])
    expect(pool.queries.ids({ kind: 'headerRecentSession' })).toEqual(['A'])
    expect(models.map((s) => s.activityAt)).toEqual([active, iso(T0 + 6_000), older])
    expect(models.map((s) => s.turnFinishedAt)).toEqual([finished, null, RECORD.C])
    expect(models.map((s) => s.unread)).toEqual([true, false, false])
    expect(pool.issueObject('task').unread).toBe(true)
  } finally {
    pool.dispose()
  }
})
