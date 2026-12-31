import { sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import type { JobLane } from '../store/jobs'
import { testStoreEngine } from '../test-support/pg-test-database'
import { storeSql } from '../test-support/store-sql'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { PG_MIGRATIONS } from './pg/manifest.generated'

const KIND = 'housekeeping.worktree-gc'
const LATER = Date.parse('2099-01-01T00:00:00.000Z')
const MINUTE = 60_000

it('moves saved worktree clean-ups to the worker, the overdue ones a minute apart (POD-9534)', async () => {
  const [a, b] = await openWorkspaceStores(['ws_gc_a', 'ws_gc_b'], { path: ':memory:' })
  try {
    const chain = testStoreEngine() === 'pg' ? PG_MIGRATIONS : DRIZZLE_MIGRATIONS
    const move = chain.find((m) => m.name.endsWith('_worktree-gc-on-worker'))
    if (!move) throw new Error('the worktree clean-up migration is missing')
    const jobs = a.database.jobs
    const old = 'machine-link' as JobLane
    const plant = async (workspace: string, key: string, dueAt: number, kind = KIND, lane = old) =>
      await jobs.schedule({
        workspace: workspace as never,
        kind,
        key,
        lane,
        dueAt,
        payloadJson: null,
      })
    // 200 tasks closed long ago, oldest last by name, so the order is the due time's.
    const overdue = Array.from({ length: 200 }, (_, n) => `old-${String(199 - n).padStart(3, '0')}`)
    for (const [n, key] of overdue.entries()) await plant(a.workspaceId, key, 1000 + n)
    await plant(b.workspaceId, 'old', 5)
    await plant(a.workspaceId, 'later', LATER)
    await plant(a.workspaceId, 'held', 0)
    expect(
      await jobs.claim({
        workspace: a.workspaceId,
        kind: KIND,
        key: 'held',
        lane: old,
        holder: 'old-machine',
        holdMs: MINUTE,
      }),
    ).toBeDefined()
    await plant(a.workspaceId, 'current', 7, KIND, 'worker')
    await plant(a.workspaceId, 'other', 7, 'housekeeping.session-auto-archive', 'worker')
    const get = async (key: string, kind = KIND) => await jobs.get(a.workspaceId, kind, key)
    const before = {
      later: await get('later'),
      held: await get('held'),
      current: await get('current'),
      other: await get('other', 'housekeeping.session-auto-archive'),
    }

    const from = Date.now()
    for (const statement of move.sql.split('--> statement-breakpoint'))
      await storeSql(a).run(sql.raw(statement))
    const to = Date.now()

    const due: number[] = []
    for (const key of overdue) {
      const row = await get(key)
      expect(row).toMatchObject({ lane: 'worker', holder: null })
      due.push(row!.dueAt!)
    }
    expect(due[0]).toBeGreaterThanOrEqual(from + MINUTE - 2000)
    expect(due[0]).toBeLessThanOrEqual(to + MINUTE + 2000)
    expect(due.map((at) => at - due[0]!)).toEqual(overdue.map((_, n) => n * MINUTE))
    // A workspace's own rows count, not its neighbours'.
    const [other] = [await jobs.get(b.workspaceId, KIND, 'old')]
    expect(Math.abs(other!.dueAt! - due[0]!)).toBeLessThan(MINUTE)
    expect(await get('later')).toEqual({ ...before.later, lane: 'worker' })
    expect(await get('held')).toEqual({ ...before.held, lane: 'worker' })
    expect(await get('current')).toEqual(before.current)
    expect(await get('other', 'housekeeping.session-auto-archive')).toEqual(before.other)
  } finally {
    await a.close()
  }
})
