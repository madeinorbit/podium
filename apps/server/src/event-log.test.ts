import type { SessionMeta } from '@podium/model'
import { asMachineId, asSessionId, firstAdminMemberId } from '@podium/model'
import { normalizeSettings } from '@podium/runtime'
import { openDatabase } from '@podium/runtime/sqlite'
import { describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './live/relay'
import { runDrizzleMigrations } from './migrations'
import { DRIZZLE_MIGRATIONS } from './migrations/drizzle-manifest.generated'
import { type IssueDeps, IssueService } from './modules/issues/service'
import { issueTestPlumbing } from './modules/issues/service/test-plumbing'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import type { SessionStore } from './store'
import { PostCommitError } from './store/executor'
import { attachHostDaemon } from './test-support/host-daemon'
import { TEST_MACHINE_ID } from './test-support/machine-id'
import { reportToServer } from './test-support/machine-reports'
import { openTestStore } from './test-support/open-test-store'
import { OPERATOR_PLANNER_STATISTICS } from './test-support/operator-planner-statistics'
import { seedRows } from './test-support/seed-rows'
import { sessionReadPorts } from './test-support/session-facts'

async function harness(sessions: SessionMeta[] = [], extra: Partial<IssueDeps> = {}) {
  const store = await openTestStore(':memory:', TEST_MACHINE_ID)
  // Issues are placed on a machine that reported their repo (2b803efb5 refuses
  // implicit placement), so the fixture's repo is reported by the host machine.
  await store.repos.addRepo('/r', store.hostMachine!.id)
  const broadcast = vi.fn()
  const deps: IssueDeps & { broadcast: ReturnType<typeof vi.fn> } = {
    resolveMachine: async () => TEST_MACHINE_ID,
    store,
    ...sessionReadPorts(() => sessions),
    getSettings: async () =>
      normalizeSettings({
        gitWorkflow: {
          defaultParentBranch: '',
          autoRebaseBeforeMerge: true,
        },
        sessionDefaults: { agent: 'claude-code' },
      }),
    spawnSession: vi.fn(async () => ({
      sessionId: asSessionId('s1'),
      machine: 'machine-under-test',
    })),
    readRepo: vi.fn(async () => ({ ok: true, output: '' })),
    broadcast,
    ...issueTestPlumbing((msg) => broadcast(msg), { store }),
    now: () => '2026-07-02T00:00:00.000Z',
  }
  return { store, deps, svc: await IssueService.create({ ...deps, ...extra }) }
}

/**
 * The operator's planner statistics for the event log (captured before the workspace
 * key), each index led by its one workspace, and the (workspace_id, id) key one row
 * per id: what the plan audit models a large log as.
 */
function withOperatorEventStatistics(db: ReturnType<typeof openDatabase>): void {
  db.exec('ANALYZE')
  db.exec('DELETE FROM sqlite_stat1')
  const insert = db.prepare('INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES (?, ?, ?)')
  let rows = '1'
  for (const [table, index, stat] of OPERATOR_PLANNER_STATISTICS) {
    if (table !== 'podium_events' || index === null) continue
    const [total = '1', ...perPrefix] = stat.split(' ')
    rows = total
    insert.run(table, index, [total, total, ...perPrefix].join(' '))
  }
  insert.run('podium_events', 'sqlite_autoindex_podium_events_1', `${rows} ${rows} 1`)
  db.exec('ANALYZE sqlite_schema')
}

describe('SessionStore event log', () => {
  it('appends a diagnostic once per kind and subject, atomically', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    const diagnostic = {
      ts: 't1',
      kind: 'message.delivery_contradiction',
      subject: 'msg_one',
      payload: { messageId: 'msg_one' },
    }
    const recorded = await Promise.all([
      store.events.appendEventOnce(diagnostic),
      store.events.appendEventOnce(diagnostic),
    ])
    expect(recorded.filter((id) => id !== undefined)).toHaveLength(1)
    expect(await store.events.listEventsSince(0)).toHaveLength(1)
    const other = { ...diagnostic, subject: 'msg_other' }
    await expect(
      store.transact(async () => {
        await store.events.appendEventOnce(other)
        throw new Error('rollback')
      }),
    ).rejects.toThrow('rollback')
    expect(await store.events.listEventsSince(0)).toHaveLength(1)
    expect(await store.events.appendEventOnce(other)).toBeTypeOf('number')
    expect(
      await store.events.appendEventOnce({ ...diagnostic, kind: 'another.diagnostic' }),
    ).toBeTypeOf('number')
    expect(await store.events.listEventsSince(0)).toHaveLength(3)
    // Retention may remove the diagnostic, but it must not reset the limiter.
    const plan = await store.events.planEventPrune({ maxAgeDays: 1, maxRows: 0 })
    expect(await store.events.pruneEventBatch(plan)).toBe(3)
    expect(await store.events.appendEventOnce(diagnostic)).toBeUndefined()
    expect(await store.events.listEventsSince(0)).toEqual([])
  })

  it('appendEvent/listEventsSince round-trips payloads and returns ascending ids', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    const id1 = await store.events.appendEvent({
      ts: 't1',
      kind: 'a',
      subject: 's1',
      payload: { x: 1 },
    })
    const id2 = await store.events.appendEvent({
      ts: 't2',
      kind: 'b',
      subject: 's2',
      repoPath: '/r',
    })
    expect(id2).toBeGreaterThan(id1)
    const all = await store.events.listEventsSince(0)
    expect(all.map((e) => e.id)).toEqual([id1, id2])
    expect(all[0]).toMatchObject({
      ts: 't1',
      kind: 'a',
      subject: 's1',
      repoPath: null,
      payload: { x: 1 },
    })
    expect(all[1]).toMatchObject({ kind: 'b', repoPath: '/r', payload: {} })
  })

  it('since-cursor returns only events after the cursor', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    const id1 = await store.events.appendEvent({ ts: 't1', kind: 'a', subject: 's' })
    const id2 = await store.events.appendEvent({ ts: 't2', kind: 'a', subject: 's' })
    expect((await store.events.listEventsSince(id1)).map((e) => e.id)).toEqual([id2])
    expect(await store.events.listEventsSince(id2)).toEqual([])
  })

  it('filters by kind list, repoPath, and honors limit', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    await store.events.appendEvent({ ts: 't', kind: 'a', subject: 's', repoPath: '/r1' })
    await store.events.appendEvent({ ts: 't', kind: 'b', subject: 's', repoPath: '/r2' })
    await store.events.appendEvent({ ts: 't', kind: 'c', subject: 's', repoPath: '/r1' })
    expect(
      (await store.events.listEventsSince(0, { kinds: ['a', 'c'] })).map((e) => e.kind),
    ).toEqual(['a', 'c'])
    expect((await store.events.listEventsSince(0, { repoPath: '/r2' })).map((e) => e.kind)).toEqual(
      ['b'],
    )
    expect((await store.events.listEventsSince(0, { limit: 2 })).length).toBe(2)
  })

  // POD-532: the per-issue activity feed used to drain the whole repo log and
  // filter on `subject` in the browser. The filter belongs here.
  it('narrows to one subject, and returns every subject when omitted', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    await store.events.appendEvent({
      ts: 't1',
      kind: 'issue.created',
      subject: 'POD-1',
      repoPath: '/r',
    })
    await store.events.appendEvent({
      ts: 't2',
      kind: 'issue.created',
      subject: 'POD-2',
      repoPath: '/r',
    })
    const mine = await store.events.appendEvent({
      ts: 't3',
      kind: 'issue.closed',
      subject: 'POD-1',
      repoPath: '/r',
    })

    expect(
      (await store.events.listEventsSince(0, { subject: 'POD-1' })).map((e) => e.kind),
    ).toEqual(['issue.created', 'issue.closed'])
    expect(await store.events.listEventsSince(0, { subject: 'POD-9' })).toEqual([])
    // The omitted case is the whole point of keeping the parameter optional:
    // every existing caller reads repo-wide exactly as before.
    expect((await store.events.listEventsSince(0)).map((e) => e.subject)).toEqual([
      'POD-1',
      'POD-2',
      'POD-1',
    ])
    // Composes with the cursor and the other filters rather than replacing them.
    expect(
      (await store.events.listEventsSince(0, { subject: 'POD-1', kinds: ['issue.closed'] })).map(
        (e) => e.id,
      ),
    ).toEqual([mine])
    expect(await store.events.listEventsSince(0, { subject: 'POD-1', repoPath: '/other' })).toEqual(
      [],
    )
    expect(await store.events.listEventsSince(mine, { subject: 'POD-1' })).toEqual([])
  })

  // The narrowed read exists to be CHEAP enough to refetch on every issue tick.
  // Without an index SQLite walks the log — the rows carry JSON payloads, so a
  // walk costs the payload bytes, not the row count. The plan is what decides;
  // a timing assertion on a small fixture passes either way.
  it('searches an index for a subject-narrowed read instead of scanning the log', () => {
    const db = openDatabase(':memory:')
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)
    const plan = (
      db
        .prepare(
          // As the store reads it: inside the workspace (POD-6951).
          'EXPLAIN QUERY PLAN SELECT * FROM podium_events WHERE workspace_id = ? AND id > ? AND subject = ? ORDER BY id ASC LIMIT ?',
        )
        .all(SELF_HOSTED_WORKSPACE_ID, 0, 'POD-1', 200) as { detail: string }[]
    )
      .map((r) => r.detail)
      .join(' | ')

    expect(plan).toContain('idx_podium_events_subject')
    expect(plan).toContain('SEARCH')
    expect(plan).not.toContain('SCAN podium_events')
  })

  // POD-5832: a view that shows the last few things pages BACKWARD from the
  // newest row, one bounded page at a time, instead of draining from id 0.
  it('pages one subject newest first below a cursor, without bookkeeping kinds', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    const ids: number[] = []
    for (let n = 0; n < 7; n++)
      ids.push(
        await store.events.appendEvent({
          ts: `t${n}`,
          kind: n % 3 === 1 ? 'issue.read' : 'issue.pinned',
          subject: n === 5 ? 'POD-2' : 'POD-1',
          repoPath: '/r',
        }),
      )
    const page = (before?: number) =>
      store.events.listEventsSince(0, {
        subject: 'POD-1',
        order: 'desc',
        limit: 2,
        excludeKinds: ['issue.read'],
        ...(before != null ? { before } : {}),
      })
    // Visible POD-1 rows are n = 0, 2, 3, 6 (n = 1, 4 are reads; n = 5 is POD-2).
    const newest = await page()
    expect(newest.map((e) => e.id)).toEqual([ids[6], ids[3]])
    const older = await page(newest.at(-1)!.id)
    expect(older.map((e) => e.id)).toEqual([ids[2], ids[0]])
    expect(await page(older.at(-1)!.id)).toEqual([])
    // Ascending stays the default, and `before` bounds it too.
    expect(
      (await store.events.listEventsSince(ids[0]!, { subject: 'POD-1', before: ids[6] })).map(
        (e) => e.id,
      ),
    ).toEqual([ids[1], ids[2], ids[3], ids[4]])

    const db = openDatabase(':memory:')
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)
    // With no statistics SQLite prefers the (workspace_id, id) key's range, which on a
    // real log is the whole workspace below the cursor; on the operator's it reads
    // the subject's index, as the store's own read does (POD-7118).
    withOperatorEventStatistics(db)
    const plan = (
      db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT * FROM podium_events WHERE workspace_id = ? AND id > ? AND id < ? AND kind NOT IN ('issue.read') AND subject = ? ORDER BY id DESC LIMIT ?",
        )
        .all(SELF_HOSTED_WORKSPACE_ID, 0, 100, 'POD-1', 50) as { detail: string }[]
    )
      .map((r) => r.detail)
      .join(' | ')
    expect(plan).toContain('idx_podium_events_subject')
    expect(plan).not.toContain('TEMP B-TREE')
  })

  // POD-7764: the spawn budget counted today's spawns from the OLDEST 5000 spawn
  // events, so a longer history hid today's and the brake let spawns through.
  it('reads every spawn event of one UTC day, whatever history precedes it', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    await store.transact(async () => {
      for (let n = 0; n < 5001; n++)
        await store.events.appendEvent({
          ts: '2026-12-02T12:00:00.000Z',
          kind: n % 2 ? 'agent.spawned' : 'message.spawned',
          subject: `old${n}`,
          payload: { spawnIssue: 'POD-1', budgetIssue: 'POD-1' },
        })
    })
    const append = (ts: string, kind: string, subject: string) =>
      store.events.appendEvent({ ts, kind, subject, payload: { spawnIssue: 'POD-1' } })
    await append('2026-12-02T23:59:59.999Z', 'message.spawned', 'eve')
    await append('2026-12-03T00:00:00.000Z', 'message.spawned', 'first')
    await append('2026-12-03T09:00:00.000Z', 'message.delivered', 'other-kind')
    await append('2026-12-03T23:59:59.999Z', 'agent.spawned', 'last')
    await append('2026-12-04T00:00:00.000Z', 'message.spawned', 'tomorrow')

    const day = await store.events.listSpawnEventsOfDay('2026-12-03')
    expect(day.map((e) => [e.kind, e.ts]).sort()).toEqual([
      ['agent.spawned', '2026-12-03T23:59:59.999Z'],
      ['message.spawned', '2026-12-03T00:00:00.000Z'],
    ])
    expect(day[0]!.payload).toEqual({ spawnIssue: 'POD-1' })
    expect(await store.events.listSpawnEventsOfDay('2026-12-05')).toEqual([])
    await expect(store.events.listSpawnEventsOfDay('not-a-day')).rejects.toThrow(RangeError)
  })

  it('reads a kind window with the last prior value for step-function consumers', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    await store.events.appendEvent({
      ts: '2026-08-06T09:00:00.000Z',
      kind: 'fleet',
      subject: 'all',
      payload: { count: 2 },
    })
    await store.events.appendEvent({
      ts: '2026-08-06T10:00:00.000Z',
      kind: 'other',
      subject: 'all',
    })
    await store.events.appendEvent({
      ts: '2026-08-06T11:00:00.000Z',
      kind: 'fleet',
      subject: 'all',
      payload: { count: 5 },
    })
    await store.events.appendEvent({
      ts: '2026-08-06T12:00:00.000Z',
      kind: 'fleet',
      subject: 'all',
      payload: { count: 3 },
    })

    expect(
      (
        await store.events.listKindSubjectSinceWithPrior('fleet', 'all', '2026-08-06T10:30:00.000Z')
      ).map((row) => row.payload),
    ).toEqual([{ count: 2 }, { count: 5 }, { count: 3 }])
  })

  /**
   * POD-3363. This per-subject read is the ONLY thing that serves the Flight
   * Deck waterfall, and two of its properties are what bound the POD-3331
   * double-write residue: it is scoped to ONE kind (so rows the pre-fix
   * recorder left under `session.phase` are simply not part of the answer) and
   * it reaches past `since` for at most ONE row (so a row stops being
   * reachable one window after it was written, bar that single carried-in
   * edge). Both are asserted here against the real SQL rather than a fake,
   * because the bound is the reason those rows are left alone.
   */
  it('scopes the per-subject window to one kind and carries in at most one prior row', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    const since = '2026-08-31T12:00:00.000Z'
    for (const row of [
      // Two candidates for the carried-in slot — only the newest may come back.
      { ts: '2026-08-29T09:00:00.000Z', kind: 'session.phase_sample' },
      { ts: '2026-08-30T09:00:00.000Z', kind: 'session.phase_sample' },
      // Residue: the pre-fix recorder's sample, in window, under the old kind.
      { ts: '2026-08-31T13:00:00.000Z', kind: 'session.phase' },
      { ts: '2026-08-31T14:00:00.000Z', kind: 'session.phase_sample' },
    ]) {
      await store.events.appendEvent({ ...row, subject: 's1', payload: { phase: 'idle' } })
    }
    // Same kind, same window, a different session — must not leak in.
    await store.events.appendEvent({
      ts: '2026-08-31T13:30:00.000Z',
      kind: 'session.phase_sample',
      subject: 's2',
      payload: { phase: 'working' },
    })

    expect(
      (await store.events.listKindSubjectSinceWithPrior('session.phase_sample', 's1', since)).map(
        (row) => `${row.ts} ${row.kind} ${row.subject}`,
      ),
    ).toEqual([
      '2026-08-30T09:00:00.000Z session.phase_sample s1',
      '2026-08-31T14:00:00.000Z session.phase_sample s1',
    ])
  })
})

describe('SessionStore grouped event appends (POD-6233)', () => {
  const row = (subject: string, payload: unknown = {}) => ({
    ts: 't1',
    kind: 'session.phase',
    subject,
    payload,
  })

  it('writes the appends of one moment in one commit, in call order, resolved after it', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    // What the log holds when each append resolves. An autocommit append would
    // resolve right after its own insert, before the next one exists.
    const visibleAtResolve: number[] = []
    const seen = async (id: number) => {
      visibleAtResolve.push((await store.events.listEventsSince(0)).length)
      return id
    }
    const ids = await Promise.all([
      store.events.appendEventGrouped(row('s1')).then(seen),
      // A sibling listener reaches its append a few microtasks later.
      Promise.resolve().then(
        async () => await store.events.appendEventGrouped(row('s2')).then(seen),
      ),
      store.events.appendEventGrouped(row('s3')).then(seen),
    ])
    // Ids follow the order the appends were made: s1, s3, then s2.
    expect(ids[0]! < ids[2]! && ids[2]! < ids[1]!).toBe(true)
    expect((await store.events.listEventsSince(0)).map((e) => e.subject)).toEqual([
      's1',
      's3',
      's2',
    ])
    expect(visibleAtResolve).toEqual([3, 3, 3])
    await store.close()
  })

  it('joins an open span instead of grouping, so a rollback discards the row', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    await expect(
      store.transact(async () => {
        await store.events.appendEventGrouped(row('s1'))
        expect(await store.events.listEventsSince(0)).toHaveLength(1)
        throw new Error('rollback')
      }),
    ).rejects.toThrow('rollback')
    expect(await store.events.listEventsSince(0)).toEqual([])
    await store.close()
  })

  it('rejects every append of a group that fails, and writes the next group', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    const failed = await Promise.allSettled([
      store.events.appendEventGrouped(row('s1')),
      // Not serializable: the group's transaction rolls back.
      store.events.appendEventGrouped(row('s2', { n: 1n })),
    ])
    expect(failed.map((r) => r.status)).toEqual(['rejected', 'rejected'])
    expect(await store.events.listEventsSince(0)).toEqual([])
    await store.events.appendEventGrouped(row('s3'))
    expect((await store.events.listEventsSince(0)).map((e) => e.subject)).toEqual(['s3'])
    await store.close()
  })

  it('is not stalled by a test that fakes timers', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    vi.useFakeTimers()
    try {
      expect(await store.events.appendEventGrouped(row('s1'))).toBeTypeOf('number')
    } finally {
      vi.useRealTimers()
    }
    await store.close()
  })

  it('writes a pending group before the store closes', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    const appended = store.events.appendEventGrouped(row('s1'))
    await store.events.settleGroupedAppends()
    expect(await appended).toBeTypeOf('number')
    expect(await store.events.listEventsSince(0)).toHaveLength(1)
    const late = store.events.appendEventGrouped(row('s2'))
    await store.close()
    expect(await late).toBeTypeOf('number')
  })
})

describe('SessionStore event log retention', () => {
  const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString()

  const pruneEventBatch = async (
    store: SessionStore,
    opts: { maxAgeDays: number; maxRows: number; batchSize?: number },
  ) => {
    const { batchSize = 500, ...planOptions } = opts
    return await store.events.pruneEventBatch(
      await store.events.planEventPrune(planOptions),
      batchSize,
    )
  }

  it('deletes rows older than maxAgeDays and returns the deleted count', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    await store.events.appendEvent({ ts: daysAgo(30), kind: 'old', subject: 's' })
    await store.events.appendEvent({ ts: daysAgo(20), kind: 'old', subject: 's' })
    const keep = await store.events.appendEvent({ ts: daysAgo(1), kind: 'new', subject: 's' })
    expect(await pruneEventBatch(store, { maxAgeDays: 14, maxRows: 100 })).toBe(2)
    expect((await store.events.listEventsSince(0)).map((e) => e.id)).toEqual([keep])
  })

  it('row cap deletes the oldest rows beyond maxRows even when young', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    const ids: number[] = []
    for (let i = 0; i < 5; i++) {
      ids.push(await store.events.appendEvent({ ts: daysAgo(0), kind: 'k', subject: 's' }))
    }
    expect(await pruneEventBatch(store, { maxAgeDays: 14, maxRows: 2 })).toBe(3)
    expect((await store.events.listEventsSince(0)).map((e) => e.id)).toEqual(ids.slice(3))
  })

  it('bounds each delete unit before the retention owner starts another', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    for (let i = 0; i < 5; i++) {
      await store.events.appendEvent({ ts: daysAgo(30), kind: 'old', subject: 's' })
    }

    expect(await pruneEventBatch(store, { maxAgeDays: 14, maxRows: 100, batchSize: 2 })).toBe(2)
    expect(await store.events.listEventsSince(0)).toHaveLength(3)
    expect(await pruneEventBatch(store, { maxAgeDays: 14, maxRows: 100, batchSize: 2 })).toBe(2)
    expect(await store.events.listEventsSince(0)).toHaveLength(1)
  })

  it('a cursor pointing into a pruned range still works — returns only retained rows', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    const id1 = await store.events.appendEvent({ ts: daysAgo(30), kind: 'k', subject: 's' })
    const id2 = await store.events.appendEvent({ ts: daysAgo(30), kind: 'k', subject: 's' })
    const id3 = await store.events.appendEvent({ ts: daysAgo(1), kind: 'k', subject: 's' })
    const id4 = await store.events.appendEvent({ ts: daysAgo(0), kind: 'k', subject: 's' })
    await pruneEventBatch(store, { maxAgeDays: 14, maxRows: 100 })
    // Cursor sits below the oldest retained row (id1) and mid-gap (id2): both
    // simply resume at the first retained row above them — no error, no skip
    // of anything that still exists.
    expect((await store.events.listEventsSince(id1)).map((e) => e.id)).toEqual([id3, id4])
    expect((await store.events.listEventsSince(id2)).map((e) => e.id)).toEqual([id3, id4])
  })

  it('maxEventId tracks the newest retained row; ids never rewind after a full prune', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    await store.events.appendEvent({ ts: daysAgo(30), kind: 'k', subject: 's' })
    const top = await store.events.appendEvent({ ts: daysAgo(0), kind: 'k', subject: 's' })
    await pruneEventBatch(store, { maxAgeDays: 14, maxRows: 100 })
    expect(await store.events.maxEventId()).toBe(top)
    // AUTOINCREMENT: even after deleting EVERY row, the next id continues past
    // the old max — pruned ids are never reused, so cursors stay monotonic.
    await pruneEventBatch(store, { maxAgeDays: 14, maxRows: 0 })
    expect(await store.events.maxEventId()).toBe(0)
    const next = await store.events.appendEvent({ ts: daysAgo(0), kind: 'k', subject: 's' })
    expect(next).toBeGreaterThan(top)
  })

  it('returns 0 when nothing qualifies for pruning', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    await store.events.appendEvent({ ts: daysAgo(1), kind: 'k', subject: 's' })
    expect(await pruneEventBatch(store, { maxAgeDays: 14, maxRows: 100 })).toBe(0)
  })
})

describe('IssueService event emission', () => {
  it('create emits issue.created with seq/title and the repo path', async () => {
    const { svc, store } = await harness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const evs = await store.events.listEventsSince(0, { kinds: ['issue.created'] })
    expect(evs.length).toBe(1)
    expect(evs[0]).toMatchObject({ subject: w.id, repoPath: '/r', payload: { seq: 1, title: 'A' } })
  })

  it('create calls onIssueCreated once, and no later mutation does', async () => {
    // The in-process twin of the durable row above. Asserted in the same file
    // and against the same call so the two cannot drift into disagreeing about
    // when an issue comes into existence.
    const seen: unknown[] = []
    const { svc } = await harness([], { onIssueCreated: (event) => seen.push(event) })
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    // The first admin is what create() defaults the owner to (crud.ts), and the
    // callback reports the ROW's owner rather than the wire's, because the wire
    // does not carry one.
    expect(seen).toEqual([{ issueId: w.id, title: 'A', ownerUserId: firstAdminMemberId() }])

    await svc.crud.update(svc.reports.store.serverWriter, w.id, { title: 'renamed' })
    expect(seen).toHaveLength(1)
  })

  it('an onIssueCreated that throws does not fail the create', async () => {
    const { svc } = await harness([], {
      onIssueCreated: () => {
        throw new Error('observer exploded')
      },
    })
    await expect(
      svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'A',
        startNow: false,
      }),
    ).resolves.toMatchObject({ title: 'A' })
  })

  it('onIssueCreated waits for the outer commit and is discarded on rollback', async () => {
    const seen: unknown[] = []
    const { svc, store } = await harness([], { onIssueCreated: (event) => seen.push(event) })
    const created = await store.transact(async () => {
      const issue = await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'committed',
        startNow: false,
      })
      expect(seen).toEqual([])
      return issue
    })
    expect(seen).toEqual([
      { issueId: created.id, title: 'committed', ownerUserId: firstAdminMemberId() },
    ])

    await expect(
      store.transact(async () => {
        await svc.crud.create(svc.reports.store.serverWriter, {
          repoPath: '/r',
          title: 'rolled back',
          startNow: false,
        })
        expect(seen).toHaveLength(1)
        throw new Error('rollback after issue creation')
      }),
    ).rejects.toThrow('rollback after issue creation')
    expect(seen).toHaveLength(1)
  })

  it('close emits issue.closed AND issue.ready for a dependent whose only blocker closed', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, b.id, a.id, 'blocked-by')
    await svc.crud.close(svc.reports.store.serverWriter, a.id)
    const closed = await store.events.listEventsSince(0, { kinds: ['issue.closed'] })
    expect(closed.length).toBe(1)
    expect(closed[0]).toMatchObject({ subject: a.id, payload: { seq: a.seq, reason: 'done' } })
    const ready = await store.events.listEventsSince(0, { kinds: ['issue.ready'] })
    expect(ready.length).toBe(1)
    expect(ready[0]).toMatchObject({ subject: b.id, payload: { seq: b.seq, unblockedBy: a.seq } })
  })

  it('close does NOT emit issue.ready for a dependent that is still blocked by another open issue', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'C',
      startNow: false,
    })
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, c.id, a.id, 'blocked-by')
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, c.id, b.id, 'blocked-by')
    await svc.crud.close(svc.reports.store.serverWriter, a.id)
    expect(await store.events.listEventsSince(0, { kinds: ['issue.ready'] })).toEqual([])
  })

  it('stage change emits issue.stage_changed; close does not double-emit it', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, a.id, { stage: 'in_progress' })
    await svc.crud.update(svc.reports.store.serverWriter, a.id, { stage: 'in_progress' }) // same value — no event
    await svc.crud.close(svc.reports.store.serverWriter, a.id)
    const staged = await store.events.listEventsSince(0, { kinds: ['issue.stage_changed'] })
    expect(staged.length).toBe(1)
    expect(staged[0]).toMatchObject({
      subject: a.id,
      payload: { seq: a.seq, from: 'backlog', to: 'in_progress' },
    })
    expect((await store.events.listEventsSince(0, { kinds: ['issue.closed'] })).length).toBe(1)
  })

  it('needs-human set/clear emit their events', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await svc.crud.setNeedsHuman(svc.reports.store.serverWriter, a.id, 'which key?')
    await svc.crud.clearNeedsHuman(svc.reports.store.serverWriter, a.id)
    const flagged = await store.events.listEventsSince(0, { kinds: ['issue.needs_human'] })
    expect(flagged.length).toBe(1)
    expect(flagged[0]).toMatchObject({
      subject: a.id,
      payload: { seq: a.seq, question: 'which key?' },
    })
    expect(
      (await store.events.listEventsSince(0, { kinds: ['issue.needs_human_cleared'] })).length,
    ).toBe(1)
  })

  it('issue.needs_human carries options + askedBy when given (issue #53)', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await svc.crud.setNeedsHuman(svc.reports.store.serverWriter, a.id, 'merge?', {
      options: ['Yes', 'No'],
      askedBy: asSessionId('sess_asker'),
    })
    const flagged = await store.events.listEventsSince(0, { kinds: ['issue.needs_human'] })
    expect(flagged.length).toBe(1)
    expect(flagged[0]).toMatchObject({
      subject: a.id,
      payload: { question: 'merge?', options: ['Yes', 'No'], askedBy: 'sess_asker' },
    })
  })

  // Attention-state transitions S3 renders (issue #124).
  it('markIssueRead emits issue.read', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await svc.crud.markIssueRead(svc.reports.store.serverWriter, a.id)
    const evs = await store.events.listEventsSince(0, { kinds: ['issue.read'] })
    expect(evs.length).toBe(1)
    expect(evs[0]).toMatchObject({ subject: a.id, payload: { seq: a.seq } })
  })

  // issue.pinned is the pin record's event since POD-6692: user-records.test.ts.

  it('defer/undefer emit issue.snoozed / issue.unsnoozed', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await svc.crud.defer(svc.reports.store.serverWriter, a.id, '2999-01-01')
    await svc.crud.defer(svc.reports.store.serverWriter, a.id, null)
    const snoozed = await store.events.listEventsSince(0, { kinds: ['issue.snoozed'] })
    expect(snoozed.length).toBe(1)
    expect(snoozed[0]).toMatchObject({
      subject: a.id,
      payload: { seq: a.seq, until: '2999-01-01' },
    })
    const unsnoozed = await store.events.listEventsSince(0, { kinds: ['issue.unsnoozed'] })
    expect(unsnoozed.length).toBe(1)
    expect(unsnoozed[0]).toMatchObject({ subject: a.id, payload: { seq: a.seq } })
  })

  it('archive emits issue.archived once (on the false->true flip)', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await svc.attention.archive(svc.reports.store.serverWriter, a.id)
    await svc.attention.archive(svc.reports.store.serverWriter, a.id) // already archived — no duplicate event
    const evs = await store.events.listEventsSince(0, { kinds: ['issue.archived'] })
    expect(evs.length).toBe(1)
    expect(evs[0]).toMatchObject({ subject: a.id, payload: { seq: a.seq } })
  })

  it('start emits issue.started with branch + worktreePath', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Fix login',
      startNow: false,
    })
    await svc.gitWorkflow.start(a.id)
    const evs = await store.events.listEventsSince(0, { kinds: ['issue.started'] })
    expect(evs.length).toBe(1)
    expect(evs[0]).toMatchObject({
      subject: a.id,
      payload: {
        seq: a.seq,
        branch: 'issue/1-fix-login',
        worktreePath: '/r/.worktrees/issue-1-fix-login',
      },
    })
  })

  it('an appendEvent failure never breaks the mutation', async () => {
    const { svc, store } = await harness()
    vi.spyOn(store.events, 'appendEvent').mockImplementation(() => {
      throw new Error('disk full')
    })
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    expect((await svc.crud.close(svc.reports.store.serverWriter, w.id)).stage).toBe('done')
  })

  it('update --stage done (board drag / CLI path) emits issue.closed + the ready fanout', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, b.id, a.id, 'blocked-by')
    await svc.crud.update(svc.reports.store.serverWriter, a.id, { stage: 'done' })
    const closed = await store.events.listEventsSince(0, { kinds: ['issue.closed'] })
    expect(closed.length).toBe(1)
    expect(closed[0]).toMatchObject({ subject: a.id, payload: { seq: a.seq, reason: 'done' } })
    expect(await store.events.listEventsSince(0, { kinds: ['issue.stage_changed'] })).toEqual([])
    const ready = await store.events.listEventsSince(0, { kinds: ['issue.ready'] })
    expect(ready.length).toBe(1)
    expect(ready[0]).toMatchObject({ subject: b.id, payload: { seq: b.seq, unblockedBy: a.seq } })
  })

  it('supersede and duplicate emit issue.closed with their reasons', async () => {
    const { svc, store } = await harness()
    const old = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Old',
      startNow: false,
    })
    const canon = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'New',
      startNow: false,
    })
    const dup = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Dup',
      startNow: false,
    })
    await svc.hierarchy.supersede(svc.reports.store.serverWriter, old.id, canon.id)
    await svc.hierarchy.duplicate(svc.reports.store.serverWriter, dup.id, canon.id)
    const closed = await store.events.listEventsSince(0, { kinds: ['issue.closed'] })
    expect(closed.map((e) => [e.subject, (e.payload as { reason: string }).reason])).toEqual([
      [old.id, 'superseded'],
      [dup.id, 'duplicate'],
    ])
  })

  it('double-close emits exactly one issue.closed', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await svc.crud.close(svc.reports.store.serverWriter, a.id)
    await svc.crud.close(svc.reports.store.serverWriter, a.id, 'wontfix')
    await svc.crud.update(svc.reports.store.serverWriter, a.id, { closedReason: 'obsolete' }) // still closed — no re-emit
    expect((await store.events.listEventsSince(0, { kinds: ['issue.closed'] })).length).toBe(1)
  })

  it('a ready-fanout read failure leaves the close durably persisted', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, b.id, a.id, 'blocked-by')

    // Arm the fault only after issue.closed lands, so this test distinguishes
    // a committed close from the post-commit ready fanout that follows it.
    const origAppend = store.events.appendEvent.bind(store.events)
    const origDependents = store.issues.listDependents.bind(store.issues)
    let closedEventAppended = false
    let fanoutReadFailed = false
    vi.spyOn(store.events, 'appendEvent').mockImplementation(async (event) => {
      const id = await origAppend(event)
      if (event.kind === 'issue.closed') closedEventAppended = true
      return id
    })
    vi.spyOn(store.issues, 'listDependents').mockImplementation(async (issueId) => {
      if (closedEventAppended && issueId === a.id) {
        fanoutReadFailed = true
        throw new Error('fanout read failed')
      }
      return await origDependents(issueId)
    })

    try {
      await svc.crud.close(svc.reports.store.serverWriter, a.id)
    } catch {
      // Error surfacing is pinned independently below; this oracle owns the
      // durable state that remains after that post-commit failure.
    }

    expect(fanoutReadFailed).toBe(true)
    expect((await store.issues.getIssue(a.id))?.stage).toBe('done')
    expect((await store.events.listEventsSince(0, { kinds: ['issue.closed'] })).length).toBe(1)
    expect(await store.events.listEventsSince(0, { kinds: ['issue.ready'] })).toEqual([])
  })

  it('a mid-fanout read failure reports the committed close and emits no ready events', async () => {
    const { svc, store } = await harness()
    const origin = 'https://example.test/shared.git'
    await seedRows(
      store,
      async () => await store.repos.addRepo('/clone/one', asMachineId('machine-one'), origin),
    )
    await seedRows(
      store,
      async () => await store.repos.addRepo('/clone/two', asMachineId('machine-two'), origin),
    )
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/clone/one',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/clone/one',
      title: 'B',
      startNow: false,
    })
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/clone/two',
      title: 'C',
      startNow: false,
    })
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, b.id, a.id, 'blocked-by')
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, c.id, a.id, 'blocked-by')

    // Both clones share a repo identity, so the fanout checks both dependents'
    // outgoing blockers. Since POD-6192 that is one read for the set: fail it
    // after the close committed. No issue.ready may append until every
    // readiness read has completed.
    const origAppend = store.events.appendEvent.bind(store.events)
    const origDepsFrom = store.issues.depsFromIssues.bind(store.issues)
    let armed = false
    let fanoutDepReads = 0
    vi.spyOn(store.events, 'appendEvent').mockImplementation(async (event) => {
      const id = await origAppend(event)
      if (event.kind === 'issue.closed') armed = true
      return id
    })
    vi.spyOn(store.issues, 'depsFromIssues').mockImplementation(async (issueIds) => {
      if (armed && issueIds.includes(b.id) && issueIds.includes(c.id)) {
        fanoutDepReads++
        throw new Error('second dependency read failed')
      }
      return await origDepsFrom(issueIds)
    })

    let caught: unknown
    try {
      await svc.crud.close(svc.reports.store.serverWriter, a.id)
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(PostCommitError)
    expect((caught as PostCommitError).committed).toBe(true)
    expect((caught as PostCommitError).mechanism).toBe('follow-up')
    expect((caught as PostCommitError).cause).toMatchObject({
      message: 'second dependency read failed',
    })
    expect(fanoutDepReads).toBe(1)
    expect((await store.issues.getIssue(a.id))?.stage).toBe('done')
    expect((await store.events.listEventsSince(0, { kinds: ['issue.closed'] })).length).toBe(1)
    expect(await store.events.listEventsSince(0, { kinds: ['issue.ready'] })).toEqual([])
  })

  it('a second ready append failure rolls the whole durable fanout back', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'C',
      startNow: false,
    })
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, b.id, a.id, 'blocked-by')
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, c.id, a.id, 'blocked-by')

    const origAppend = store.events.appendEvent.bind(store.events)
    let readyAppends = 0
    vi.spyOn(store.events, 'appendEvent').mockImplementation(async (event) => {
      if (event.kind === 'issue.ready' && ++readyAppends === 2) {
        throw new Error('second ready append failed')
      }
      return await origAppend(event)
    })

    let caught: unknown
    try {
      await svc.crud.close(svc.reports.store.serverWriter, a.id)
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(PostCommitError)
    expect((caught as PostCommitError).committed).toBe(true)
    expect((caught as PostCommitError).cause).toMatchObject({
      message: 'second ready append failed',
    })
    expect(readyAppends).toBe(2)
    expect((await store.issues.getIssue(a.id))?.stage).toBe('done')
    expect(await store.events.listEventsSince(0, { kinds: ['issue.ready'] })).toEqual([])
  })

  it('re-flagging needs-human emits once; re-clearing likewise', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await svc.crud.clearNeedsHuman(svc.reports.store.serverWriter, a.id) // never flagged — nothing to log
    await svc.crud.setNeedsHuman(svc.reports.store.serverWriter, a.id, 'q1')
    await svc.crud.setNeedsHuman(svc.reports.store.serverWriter, a.id, 'q2')
    expect((await store.events.listEventsSince(0, { kinds: ['issue.needs_human'] })).length).toBe(1)
    await svc.crud.clearNeedsHuman(svc.reports.store.serverWriter, a.id)
    await svc.crud.clearNeedsHuman(svc.reports.store.serverWriter, a.id)
    expect(
      (await store.events.listEventsSince(0, { kinds: ['issue.needs_human_cleared'] })).length,
    ).toBe(1)
  })
})

describe('SessionRegistry session.phase events', () => {
  const st = (phase: string, idle?: { kind: string }) =>
    ({
      phase,
      since: '2026-07-01T00:00:00.000Z',
      nativeSubagentCount: 0,
      ...(idle ? { idle } : {}),
    }) as never

  it('logs each fact once, and a restated state never', async () => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      await attachHostDaemon(reg, () => {})
      const { sessionId } = await reg.live.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/proj',
      })
      // The first state of a session, once (POD-9454): a restart reads the state before from its
      // row, so it logs none of its own.
      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: st('working'),
      })
      // The phase rows are written in a group after the frame (POD-6233).
      await store.events.settleGroupedAppends()
      const phases = async () =>
        (await store.events.listEventsSince(0, { kinds: ['session.phase'] })).map(
          (event) => (event.payload as { phase: string }).phase,
        )
      expect(await phases()).toEqual(['working'])
      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: st('working'),
      })
      await store.events.settleGroupedAppends()
      expect(await phases()).toEqual(['working'])
      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: st('idle', { kind: 'question' }),
      })
      // Same-phase refresh → no second row.
      await reportToServer(reg, reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: st('idle'),
      })
      await store.events.settleGroupedAppends()
      const evs = await store.events.listEventsSince(0, { kinds: ['session.phase'] })
      expect(evs.length).toBe(2)
      // A question in plain text is a turn that ended, like any other.
      expect(evs[1]).toMatchObject({
        subject: sessionId,
        payload: { phase: 'idle', verdict: 'done', agentKind: 'claude-code', cwd: '/proj' },
      })
    } finally {
      await reg.dispose()
    }
  })
})
