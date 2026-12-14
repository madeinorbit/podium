import { sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import type { JobLane } from '../store/jobs'
import { storeSql } from '../test-support/store-sql'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { PG_MIGRATIONS } from './pg/manifest.generated'

it('moves all saved archive and landing jobs to the worker without disturbing holds or deadlines', async () => {
  const [a, b] = await openWorkspaceStores(['ws_archive_a', 'ws_archive_b'], { path: ':memory:' })
  try {
    const move = DRIZZLE_MIGRATIONS.find((m) => m.name.endsWith('_archive-landing-on-worker'))
    if (!move) throw new Error('archive and landing migration missing')
    expect(PG_MIGRATIONS.some((m) => m.sql.includes(move.sql.trim()))).toBe(true)
    const jobs = a.database.jobs
    const saved = []
    for (const workspace of [a.workspaceId, b.workspaceId]) {
      for (const kind of [
        'housekeeping.issue-auto-archive',
        'housekeeping.session-auto-archive',
        'issues.finish-landing',
        'operations.cleanup',
      ]) {
        const key = 'same-key'
        const row = { workspace, kind, key, lane: 'machine-link' as JobLane }
        await jobs.schedule({ ...row, dueAt: 0, payloadJson: null })
        if (workspace === a.workspaceId) {
          expect(await jobs.claim({ ...row, holder: 'old', holdMs: 60_000 })).toBeDefined()
          await jobs.schedule({ ...row, dueAt: 123, payloadJson: null })
        }
        saved.push({ ...row, before: await jobs.get(workspace, kind, key) })
      }
    }
    await storeSql(a).run(sql.raw(move.sql))
    for (const { workspace, kind, key, before } of saved) {
      expect(await jobs.get(workspace, kind, key)).toEqual({
        ...before,
        lane: kind === 'operations.cleanup' ? 'machine-link' : 'worker',
      })
    }
  } finally {
    await a.close()
  }
})
