import { sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import type { JobLane } from '../store/jobs'
import { storeSql } from '../test-support/store-sql'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { PG_MIGRATIONS } from './pg/manifest.generated'

it('moves saved scans and steward polls to the worker in every workspace, preserving holds and deadlines', async () => {
  const [a, b] = await openWorkspaceStores(['ws_scan_a', 'ws_scan_b'], { path: ':memory:' })
  try {
    const move = DRIZZLE_MIGRATIONS.find((m) => m.name.endsWith('_scans-steward-on-worker'))
    if (!move) throw new Error('scan and steward migration missing')
    expect(PG_MIGRATIONS.some((m) => m.sql.includes(move.sql.trim()))).toBe(true)
    const jobs = a.database.jobs
    const scan = 'housekeeping.connect-scans'
    const steward = 'housekeeping.steward-poll'
    const other = 'housekeeping.session-auto-archive'
    const saved = []
    for (const workspace of [a.workspaceId, b.workspaceId]) {
      for (const [kind, key] of [
        [scan, 'held'],
        [scan, 'later'],
        [steward, ''],
        [other, 'unrelated'],
      ] as const) {
        const row = { workspace, kind, key, lane: 'machine-link' as JobLane }
        await jobs.schedule({ ...row, dueAt: key === 'later' ? 123456 : 0, payloadJson: null })
        if (key === 'held') {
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
        lane: kind === other ? 'machine-link' : 'worker',
      })
    }
  } finally {
    await a.close()
  }
})
