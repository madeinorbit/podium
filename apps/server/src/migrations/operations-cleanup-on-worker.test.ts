import { sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import type { JobLane } from '../store/jobs'
import { storeSql } from '../test-support/store-sql'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { PG_MIGRATIONS } from './pg/manifest.generated'

it('moves saved operation cleanup rows without changing holds, pending schedules, deadlines or payloads', async () => {
  const [a, b] = await openWorkspaceStores(['ws_cleanup_a', 'ws_cleanup_b'], { path: ':memory:' })
  try {
    const move = DRIZZLE_MIGRATIONS.find((m) => m.name.endsWith('_operations-cleanup-on-worker'))
    if (!move) throw new Error('operation cleanup migration missing')
    expect(PG_MIGRATIONS.some((m) => m.sql.includes(move.sql.trim()))).toBe(true)
    const jobs = a.database.jobs
    for (const workspace of [a.workspaceId, b.workspaceId]) {
      const row = {
        workspace,
        kind: 'operations.cleanup',
        key: '',
        lane: 'machine-link' as JobLane,
      }
      await jobs.schedule({ ...row, dueAt: 0, payloadJson: null })
      if (workspace === a.workspaceId) {
        await jobs.claim({ ...row, holder: 'old-machine', holdMs: 60_000 })
        await jobs.schedule({ ...row, dueAt: 123, payloadJson: null })
      }
    }
    const before = await Promise.all(
      [a, b].map((s) => jobs.get(s.workspaceId, 'operations.cleanup', '')),
    )
    await storeSql(a).run(sql.raw(move.sql))
    for (const [index, store] of [a, b].entries()) {
      expect(await jobs.get(store.workspaceId, 'operations.cleanup', '')).toEqual({
        ...before[index],
        lane: 'worker',
      })
    }
  } finally {
    await a.close()
  }
})
