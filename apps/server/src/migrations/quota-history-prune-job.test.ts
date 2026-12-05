import { sql } from 'drizzle-orm'
import { afterEach, expect, it } from 'vitest'
import { QUOTA_HISTORY_PRUNE_JOB } from '../modules/quota-history/prune-job-refs'
import type { SessionStore } from '../store'
import { seedQuotaWindows } from '../test-support/quota-history'
import { storeSql } from '../test-support/store-sql'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { PG_MIGRATIONS } from './pg/manifest.generated'

let store: SessionStore | undefined
afterEach(async () => await store?.close())

it('seeds one due worker row per workspace with history, and none for an empty workspace, on either engine', async () => {
  const [first, second, empty] = await openWorkspaceStores(
    ['ws_quota_seed_a', 'ws_quota_seed_b', 'ws_quota_seed_empty'],
    { path: ':memory:' },
  )
  store = first
  await seedQuotaWindows(first, [1_000, 2_000], false)
  await seedQuotaWindows(second, [3_000], false)
  const migration = DRIZZLE_MIGRATIONS.find((entry) =>
    entry.name.endsWith('_quota-history-prune-job'),
  )
  expect(migration).toBeDefined()
  if (!migration) throw new Error('quota history migration is missing')
  // The unfrozen Postgres chain carries this same portable seed in its generated baseline.
  expect(PG_MIGRATIONS.some((entry) => entry.sql.includes(migration.sql.trim()))).toBe(true)
  const raw = storeSql(first)
  await raw.run(sql.raw(migration.sql))
  for (const workspace of [first, second]) {
    expect(
      await workspace.database.jobs.get(workspace.workspaceId, QUOTA_HISTORY_PRUNE_JOB.kind, ''),
    ).toMatchObject({
      dueAt: 0,
      lane: 'worker',
      holder: null,
      payloadJson: null,
    })
    expect(
      await workspace.database.jobs.ofKind(workspace.workspaceId, QUOTA_HISTORY_PRUNE_JOB.kind),
    ).toHaveLength(1)
  }
  expect(
    await empty.database.jobs.get(empty.workspaceId, QUOTA_HISTORY_PRUNE_JOB.kind, ''),
  ).toBeUndefined()
  // Replaying the migration cannot duplicate a workspace's row.
  await raw.run(sql.raw(migration.sql))
  expect(
    await first.database.jobs.ofKind(first.workspaceId, QUOTA_HISTORY_PRUNE_JOB.kind),
  ).toHaveLength(1)
})
