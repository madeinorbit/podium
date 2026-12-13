/**
 * THE OWNER FENCE COLUMNS (POD-8469): the migration `live-owner-fence` adds `sync_feed.live_holder`,
 * `live_address` and `live_epoch` (0), moves each live-holder mark of POD-8124 (`workspace_meta`,
 * key `live-holder.v1`) onto its workspace's row, so a holder that ended without closing is still
 * named, and deletes the key. A mark that is not one this code wrote names nobody. On Postgres
 * the chain starts at a baseline every database is created from, so no Postgres database holds
 * a mark.
 */
import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { runDrizzleMigrations } from './index'

const FENCE = DRIZZLE_MIGRATIONS.findIndex((m) => m.name.endsWith('_live-owner-fence'))

type Row = Record<string, unknown>
const rowsOf = (db: SqlDatabase, query: string): Row[] => db.prepare(query).all() as Row[]

describe('the live owner fence migration', () => {
  let db: SqlDatabase
  let applied: readonly string[] = []

  beforeAll(() => {
    expect(FENCE, 'the migration is in the manifest').toBeGreaterThan(0)
    db = openDatabase(':memory:')
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, FENCE))
    for (const id of ['ws_marked', 'ws_unreadable', 'ws_clean'])
      db.prepare(
        'INSERT INTO sync_feed (workspace_id, feed_id, epoch, minted_at, head_seq, floor_seq) ' +
          "VALUES (?, 'feed', 'epoch', 1, 0, 1)",
      ).run(id)
    const mark = db.prepare(
      "INSERT INTO workspace_meta (workspace_id, key, value) VALUES (?, 'live-holder.v1', ?)",
    )
    mark.run(
      'ws_marked',
      JSON.stringify({ holder: 'a-killed-process', address: 'unix:/run/a.sock' }),
    )
    mark.run('ws_unreadable', 'not json')
    applied = runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, FENCE + 1))
  })
  afterAll(() => db.close())

  it('runs alone', () => {
    expect(applied).toEqual([DRIZZLE_MIGRATIONS[FENCE]?.name])
  })

  it('moves each mark onto its workspace row, at owner number 0, and deletes the key', () => {
    expect(
      rowsOf(
        db,
        "SELECT workspace_id, live_holder, live_address, live_epoch FROM sync_feed WHERE workspace_id LIKE 'ws_%' ORDER BY workspace_id",
      ),
    ).toEqual([
      { workspace_id: 'ws_clean', live_holder: null, live_address: null, live_epoch: 0 },
      {
        workspace_id: 'ws_marked',
        live_holder: 'a-killed-process',
        live_address: 'unix:/run/a.sock',
        live_epoch: 0,
      },
      { workspace_id: 'ws_unreadable', live_holder: null, live_address: null, live_epoch: 0 },
    ])
    expect(rowsOf(db, "SELECT * FROM workspace_meta WHERE key = 'live-holder.v1'")).toEqual([])
  })
})
