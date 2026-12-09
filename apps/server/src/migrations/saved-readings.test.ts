/**
 * THE SAVED-READINGS MIGRATION ON SQLITE (POD-8050, acceptance 16).
 *
 * Every session's terminal activity moves from the sessions row to `session_activity`, observed
 * when its newest time was, by the session's machine; a deleted session and one with no activity
 * keep none. An offer the session's last input followed is marked seen at that input, so whether
 * the session asks the user does not change. The seven activity columns leave `sessions`.
 *
 * It runs through `SessionStore.open`, the production path, over a database that still has a
 * capture trigger naming a dropped column (the store drops capture triggers before it migrates)
 * and the asks_user view and triggers the migration must take down and put back. A second case
 * times the migration over 100,000 sessions, half of them with an offer.
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { describe, expect, it } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { openTestStore } from '../test-support/open-test-store'
import { runDrizzleMigrations } from '.'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'

const CUT = DRIZZLE_MIGRATIONS.findIndex((m) => m.name.endsWith('_saved-readings'))
const WS = SELF_HOSTED_WORKSPACE_ID
const DROPPED = [
  'active',
  'busy',
  'input_count',
  'last_human_input_at',
  'last_input_at',
  'last_output_at',
  'output_count',
]

function upToTheCut(db: SqlDatabase): void {
  runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, CUT))
  db.prepare(
    "INSERT INTO users (workspace_id, id, display_name, role, created_at) VALUES (?, 'u-owner', 'Owner', 'admin', '2026-10-01')",
  ).run(WS)
}

const session = (db: SqlDatabase) =>
  db.prepare(
    `INSERT INTO sessions (workspace_id, id, agent_kind, cwd, title, origin_kind, status,
       durable_label, created_at, last_active_at, machine_id, owner_user_id, deleted_at,
       last_input_at, last_human_input_at, last_output_at, active, busy)
     VALUES (?, ?, 'shell', '/p', ?, 'spawn', 'live', ?, '2026-11-01T00:00:00.000Z',
       '2026-11-01T00:00:00.000Z', 'machine-1', 'u-owner', ?, ?, ?, ?, ?, ?)`,
  )

const offer = (db: SqlDatabase) =>
  db.prepare(
    "INSERT INTO offers (workspace_id, session_id, message, actions, created_at) VALUES (?, ?, 'Ready', '[]', ?)",
  )

const columns = (db: SqlDatabase, table: string) =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)

describe('the saved-readings migration', () => {
  it('moves the activity, marks stale offers seen and keeps asks_user, through the store open', async () => {
    expect(CUT).toBeGreaterThan(0)
    const path = join(mkdtempSync(join(tmpdir(), 'saved-readings-migration-')), 'podium.db')
    const db = openDatabase(path)
    let asksBefore: Array<{ id: string; asks_user: number }> = []
    try {
      upToTheCut(db)
      const plant = session(db)
      // id, deleted, last input, last human input, last output, active, busy
      plant.run(
        WS,
        's-busy',
        's-busy',
        'l-busy',
        null,
        '2026-11-02T10:00:00.000Z',
        '2026-11-02T10:00:00.000Z',
        '2026-11-02T10:00:05.000Z',
        1,
        1,
      )
      plant.run(
        WS,
        's-output',
        's-output',
        'l-output',
        null,
        null,
        null,
        '2026-11-02T11:00:00.000Z',
        1,
        0,
      )
      plant.run(WS, 's-flags', 's-flags', 'l-flags', null, null, null, null, 1, 0)
      plant.run(WS, 's-quiet', 's-quiet', 'l-quiet', null, null, null, null, 0, 0)
      plant.run(
        WS,
        's-deleted',
        's-deleted',
        'l-deleted',
        '2026-11-03T00:00:00.000Z',
        '2026-11-02T10:00:00.000Z',
        null,
        null,
        0,
        0,
      )
      plant.run(
        WS,
        's-stale',
        's-stale',
        'l-stale',
        null,
        '2026-11-02T12:00:00.000Z',
        null,
        null,
        0,
        0,
      )
      plant.run(
        WS,
        's-fresh',
        's-fresh',
        'l-fresh',
        null,
        '2026-11-02T08:00:00.000Z',
        null,
        null,
        0,
        0,
      )
      const offers = offer(db)
      offers.run(WS, 's-stale', '2026-11-02T09:00:00.000Z')
      offers.run(WS, 's-fresh', '2026-11-02T09:00:00.000Z')
      asksBefore = db.prepare('SELECT id, asks_user FROM sessions ORDER BY id').all() as Array<{
        id: string
        asks_user: number
      }>
      // A capture trigger left from the last run, naming a column the migration drops: the store
      // drops every capture trigger before it migrates.
      db.exec(
        `CREATE TRIGGER sync_capture__session__sessions__u AFTER UPDATE ON sessions FOR EACH ROW
           WHEN OLD.last_input_at IS NOT NEW.last_input_at BEGIN SELECT 1; END`,
      )
    } finally {
      db.close()
    }

    const store = await openTestStore(path)
    await store.close()

    const after = openDatabase(path)
    try {
      expect(columns(after, 'sessions').filter((c) => DROPPED.includes(c))).toEqual([])
      expect(columns(after, 'offers')).toContain('input_seen_at')
      const saved = after
        .prepare(
          `SELECT session_id, busy, active, last_input_at, last_human_input_at, last_output_at,
             observed_at, machine_id, typeof(saved_at) AS saved
           FROM session_activity ORDER BY session_id`,
        )
        .all()
      expect(saved).toEqual([
        {
          session_id: 's-busy',
          busy: 1,
          active: 1,
          last_input_at: '2026-11-02T10:00:00.000Z',
          last_human_input_at: '2026-11-02T10:00:00.000Z',
          last_output_at: '2026-11-02T10:00:05.000Z',
          observed_at: '2026-11-02T10:00:05.000Z',
          machine_id: 'machine-1',
          saved: 'integer',
        },
        {
          session_id: 's-flags',
          busy: 0,
          active: 1,
          last_input_at: null,
          last_human_input_at: null,
          last_output_at: null,
          // No time: observed when the session was last active.
          observed_at: '2026-11-01T00:00:00.000Z',
          machine_id: 'machine-1',
          saved: 'integer',
        },
        expect.objectContaining({ session_id: 's-fresh', observed_at: '2026-11-02T08:00:00.000Z' }),
        expect.objectContaining({ session_id: 's-output', active: 1, busy: 0 }),
        expect.objectContaining({
          session_id: 's-stale',
          last_input_at: '2026-11-02T12:00:00.000Z',
        }),
      ])
      expect(
        after.prepare('SELECT session_id, input_seen_at FROM offers ORDER BY session_id').all(),
      ).toEqual([
        { session_id: 's-fresh', input_seen_at: null },
        { session_id: 's-stale', input_seen_at: '2026-11-02T12:00:00.000Z' },
      ])
      // Whether each session asks the user is what it was.
      expect(after.prepare('SELECT id, asks_user FROM sessions ORDER BY id').all()).toEqual(
        asksBefore,
      )
      // The view and its five triggers are back, reading input_seen_at.
      const asking = after
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name = 'session_asks_user' OR name LIKE 'asks_user__%' ORDER BY name",
        )
        .all() as Array<{ name: string }>
      expect(asking.map((row) => row.name)).toEqual([
        'asks_user__offers__d',
        'asks_user__offers__i',
        'asks_user__offers__u',
        'asks_user__sessions__i',
        'asks_user__sessions__u',
        'session_asks_user',
      ])
    } finally {
      after.close()
    }
  })

  it('migrates 100,000 sessions, half with an offer, with the asks_user triggers installed', () => {
    const db = openDatabase(':memory:')
    try {
      upToTheCut(db)
      db.exec(`
        WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 99999)
        INSERT INTO sessions (workspace_id, id, agent_kind, cwd, title, origin_kind, status,
          durable_label, created_at, last_active_at, machine_id, owner_user_id,
          last_input_at, last_output_at, active, busy)
        SELECT '${WS}', 's-' || i, 'shell', '/p', 't', 'spawn', 'live', 'l-' || i,
          '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', 'machine-1', 'u-owner',
          CASE WHEN i % 3 = 0 THEN NULL ELSE '2026-11-02T10:00:00.000Z' END,
          '2026-11-02T10:00:01.000Z', i % 2, 0
        FROM n;
        INSERT INTO offers (workspace_id, session_id, message, actions, created_at)
        SELECT workspace_id, id, 'Ready', '[]',
          CASE WHEN rowid % 4 = 0 THEN '2026-11-02T09:00:00.000Z' ELSE '2026-11-02T11:00:00.000Z' END
        FROM sessions WHERE rowid % 2 = 0;
      `)
      const started = performance.now()
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, CUT + 1))
      const ms = Math.round(performance.now() - started)
      console.info(`[POD-8050] saved-readings migration over 100,000 sessions: ${ms} ms`)
      const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n
      expect(count('SELECT count(*) AS n FROM session_activity')).toBe(100_000)
      expect(count('SELECT count(*) AS n FROM offers WHERE input_seen_at IS NOT NULL')).toBe(
        count(
          `SELECT count(*) AS n FROM offers o JOIN session_activity a ON a.session_id = o.session_id
             WHERE a.last_input_at > o.created_at`,
        ),
      )
    } finally {
      db.close()
    }
  })
})
