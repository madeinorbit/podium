import { sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import type { JobLane } from '../store/jobs'
import { storeSql } from '../test-support/store-sql'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { PG_MIGRATIONS } from './pg/manifest.generated'

it('moves every saved automation fire to the worker without changing its deadline or other kinds', async () => {
  const [a, b] = await openWorkspaceStores(['ws_automation_a', 'ws_automation_b'], {
    path: ':memory:',
  })
  try {
    const move = DRIZZLE_MIGRATIONS.find((m) => m.name.endsWith('_automation-fires-on-worker'))
    if (!move) throw new Error('automation lane migration missing')
    expect(PG_MIGRATIONS.some((m) => m.sql.includes(move.sql.trim()))).toBe(true)
    const jobs = a.database.jobs
    const kind = 'housekeeping.automation-fires'
    const other = 'housekeeping.session-auto-archive'
    for (const workspace of [a.workspaceId, b.workspaceId]) {
      for (const [key, name] of [
        ['due', kind],
        ['later', kind],
        ['unrelated', other],
      ] as const) {
        await jobs.schedule({
          workspace,
          key,
          kind: name,
          lane: 'machine-link' as JobLane,
          dueAt: key === 'due' ? 0 : 123456,
          payloadJson: null,
        })
      }
    }
    await storeSql(a).run(sql.raw(move.sql))
    for (const workspace of [a.workspaceId, b.workspaceId]) {
      const rows = await jobs.ofKind(workspace, kind)
      expect(rows).toHaveLength(2)
      expect(rows.filter((row) => row.lane === 'machine-link')).toEqual([])
      expect(await jobs.get(workspace, kind, 'due')).toMatchObject({ lane: 'worker', dueAt: 0 })
      expect(await jobs.get(workspace, kind, 'later')).toMatchObject({
        lane: 'worker',
        dueAt: 123456,
      })
      expect(await jobs.get(workspace, other, 'unrelated')).toMatchObject({ lane: 'machine-link' })
    }
  } finally {
    await a.close()
  }
})
