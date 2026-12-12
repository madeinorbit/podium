/**
 * THE WORKSPACE LIFECYCLE TABLES (POD-8490): the migration `workspace-lifecycle` adds
 * `workspace_state`, `workspace_suspensions`, `workspace_lifecycle_events` and
 * `sync_feed.suspended_level`, and gives every workspace that already has a feed row its state
 * row, created when its feed was minted: on a self-hosted install, `local`. Nothing is
 * suspended after it. On Postgres the chain starts at a baseline every database is created
 * from, so no Postgres database holds a workspace from before it.
 */
import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { runDrizzleMigrations } from './index'

const LIFECYCLE = DRIZZLE_MIGRATIONS.findIndex((m) => m.name.endsWith('_workspace-lifecycle'))

type Row = Record<string, unknown>
const rowsOf = (db: SqlDatabase, query: string): Row[] => db.prepare(query).all() as Row[]

describe('the workspace lifecycle migration', () => {
  let db: SqlDatabase
  let applied: readonly string[] = []

  beforeAll(() => {
    expect(LIFECYCLE, 'the migration is in the manifest').toBeGreaterThan(0)
    db = openDatabase(':memory:')
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, LIFECYCLE))
    db.prepare(
      'INSERT INTO sync_feed (workspace_id, feed_id, epoch, minted_at, head_seq, floor_seq) ' +
        "VALUES ('ws_hosted_before', 'feed-b', 'epoch-b', 1234, 0, 1)",
    ).run()
    applied = runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, LIFECYCLE + 1))
  })
  afterAll(() => db.close())

  it('runs alone', () => {
    expect(applied).toEqual([DRIZZLE_MIGRATIONS[LIFECYCLE]?.name])
  })

  it("gives the local workspace, and every other with a feed row, its state row from the feed's minting", () => {
    const minted = new Map(
      rowsOf(db, 'SELECT workspace_id, minted_at FROM sync_feed').map((row) => [
        row.workspace_id,
        row.minted_at,
      ]),
    )
    expect(minted.has('local')).toBe(true)
    expect(
      rowsOf(
        db,
        'SELECT workspace_id, created_at, deleted_at, purge_started_at FROM workspace_state ORDER BY workspace_id',
      ),
    ).toEqual(
      [...minted.keys()].sort().map((id) => ({
        workspace_id: id,
        created_at: minted.get(id),
        deleted_at: null,
        purge_started_at: null,
      })),
    )
  })

  it('suspends nothing', () => {
    expect(rowsOf(db, 'SELECT * FROM workspace_suspensions')).toEqual([])
    expect(
      rowsOf(db, 'SELECT workspace_id FROM sync_feed WHERE suspended_level IS NOT NULL'),
    ).toEqual([])
    expect(rowsOf(db, 'SELECT * FROM workspace_lifecycle_events')).toEqual([])
  })

  it('refuses a kind or a level outside the lists', () => {
    const insert = (kind: string, level: string) =>
      db
        .prepare(
          'INSERT INTO workspace_suspensions (workspace_id, kind, level, reason, set_by, set_at) ' +
            "VALUES ('local', ?, ?, 'r', 'test', 1)",
        )
        .run(kind, level)
    expect(() => insert('mood', 'suspended')).toThrow()
    expect(() => insert('abuse', 'frozen')).toThrow()
    expect(() => insert('abuse', 'suspended')).not.toThrow()
  })
})
