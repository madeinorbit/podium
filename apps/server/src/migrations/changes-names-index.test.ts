/**
 * THE COLLAPSED DELTA'S TWO READS, AS SQLITE PLANS THEM (POD-7981).
 *
 * A collapsed delta reads every change of its gap by name, with each row's provenance marker,
 * before its first byte, then the rows that survive by seq. The names read must come from the
 * covering `changes_names` index alone: through the primary key it also reads each row of the
 * table, payload included, which is what made the names scan cost seconds cold on a live-sized
 * log (POD-7980, section G). The rows read seeks the primary key once per seq.
 *
 * The plans are of the statements the repository actually runs, captured by the statement
 * probe, so a rewrite of either read is planned here as it is written.
 */

import { SyncRepository } from '@podium/sync/adapters/sqlite/sync-repository'
import { describe, expect, it } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { probeStatements } from '../store/executor/statement-probe'
import { legacyWorkspaceQueries } from '../store/executor/sync-drizzle'
import { openMigratedTestDatabase } from '../test-support/migrated-database'
import { stageASeam } from '../test-support/stage-a-seam'
import { syncServerTables } from './sync-server-tables'

async function plansOf(read: (sync: SyncRepository) => Promise<unknown>): Promise<string[]> {
  const db = openMigratedTestDatabase()
  try {
    const queries = legacyWorkspaceQueries(stageASeam(db), SELF_HOSTED_WORKSPACE_ID)
    const sync = new SyncRepository(queries, syncServerTables, SELF_HOSTED_WORKSPACE_ID)
    const seen: string[] = []
    const detach = probeStatements({ db }, (observation) => seen.push(observation.sql))
    try {
      await read(sync)
    } finally {
      detach()
    }
    const changes = seen.filter((sql) => /\bfrom\s+"?changes"?\b/i.test(sql))
    // The canary: the read ran a statement on the change log.
    expect(changes.length).toBeGreaterThan(0)
    return changes.map((sql) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
        .map((row) => row.detail)
        .join(' | '),
    )
  } finally {
    db.close()
  }
}

describe('the collapsed delta reads', () => {
  it('reads the names of a range from the covering changes_names index alone', async () => {
    const plans = await plansOf(async (sync) => await sync.changeRefsInRange(0, 100, 10))
    for (const plan of plans) {
      expect(plan).toContain('USING COVERING INDEX changes_names')
      expect(plan).not.toContain('SCAN')
      expect(plan).not.toContain('TEMP B-TREE')
    }
  })

  it('reads the surviving rows by seq through the primary key', async () => {
    const plans = await plansOf(async (sync) => await sync.changesAtSeqs([3, 1, 2]))
    for (const plan of plans) {
      expect(plan).toMatch(/SEARCH changes USING (PRIMARY KEY|INDEX sqlite_autoindex_changes_1)/)
      expect(plan).not.toContain('SCAN')
    }
  })
})
