/**
 * THE SESSION KEEPS ONE LAST-ACTIVE TIME (POD-7678).
 *
 * The migration drops the published copy of the last-active time and its next-publication time
 * (`sessions.published_last_active_at`, `sessions.last_active_publish_after`) with the pending
 * publications' index, moves the collection fetch's recency index onto `last_active_at`, and
 * makes client apps reload the session-derived records in every workspace that has a feed: their
 * `lastActiveAt` is the exact time from now on. On SQLite the test runs the chain up to the
 * migration, then the migration; on Postgres, whose baseline is the whole schema, it reads the
 * migrated catalogue.
 */

import { openDatabase } from '@podium/runtime/sqlite'
import postgres from 'postgres'
import { afterEach, describe, expect, it } from 'vitest'
import { emptyPgTestDatabase, testStoreEngine } from '../test-support/pg-test-database'
import { runDrizzleMigrations } from '.'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { migratePg } from './pg'

const STORED_ONCE = DRIZZLE_MIGRATIONS.findIndex((m) =>
  m.name.endsWith('_session-last-active-stored-once'),
)
const DROPPED = ['last_active_publish_after', 'published_last_active_at']
const RELOADED = ['message', 'session', 'sessionUserState']
const EXACT = '2999-01-01T00:05:00.000Z'

describe('the migration on SQLite', () => {
  it('drops the published time, indexes the stored one and reloads the session kinds', () => {
    expect(STORED_ONCE).toBeGreaterThan(0)
    const db = openDatabase(':memory:')
    try {
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, STORED_ONCE))
      db.prepare(
        `INSERT INTO sync_feed (workspace_id, feed_id, epoch, minted_at, head_seq, floor_seq)
         VALUES ('ws_other', 'feed-b', 'epoch-b', 1, 0, 1)`,
      ).run()
      db.prepare(
        `INSERT INTO sync_kind (workspace_id, kind, generation) VALUES ('ws_other', 'session', 7)
         ON CONFLICT (workspace_id, kind) DO UPDATE SET generation = 7`,
      ).run()
      // A session whose published copy is behind its exact time: every required column filled
      // with a neutral value, the two times set apart.
      const required = (
        db.prepare('PRAGMA table_info(sessions)').all() as Array<{
          name: string
          type: string
          notnull: number
          dflt_value: string | null
        }>
      ).filter((column) => column.notnull === 1 && column.dflt_value === null)
      const seeded: Record<string, string | number> = Object.fromEntries(
        required.map((column) => [column.name, /INT|REAL/i.test(column.type) ? 0 : ''] as const),
      )
      Object.assign(seeded, {
        id: 'lagging',
        workspace_id: 'ws_other',
        last_active_at: EXACT,
        published_last_active_at: '2999-01-01T00:00:00.000Z',
      })
      db.exec('PRAGMA foreign_keys = OFF')
      db.prepare(
        `INSERT INTO sessions (${Object.keys(seeded).join(', ')})
         VALUES (${Object.keys(seeded)
           .map(() => '?')
           .join(', ')})`,
      ).run(...Object.values(seeded))
      const generations = () =>
        db
          .prepare(
            `SELECT workspace_id AS workspace, kind, generation FROM sync_kind
              WHERE kind IN ('message', 'session', 'sessionUserState')
              ORDER BY workspace_id, kind`,
          )
          .all() as Array<{ workspace: string; kind: string; generation: number }>
      const before = new Map(generations().map((g) => [`${g.workspace}/${g.kind}`, g.generation]))
      const feeds = (
        db.prepare('SELECT workspace_id AS id FROM sync_feed ORDER BY 1').all() as Array<{
          id: string
        }>
      ).map((feed) => feed.id)
      expect(feeds).toContain('ws_other')

      expect(runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, STORED_ONCE + 1))).toEqual([
        DRIZZLE_MIGRATIONS[STORED_ONCE]?.name,
      ])

      const columns = (
        db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
      ).map((column) => column.name)
      for (const column of DROPPED) expect(columns).not.toContain(column)
      expect(columns).toContain('last_active_at')
      const indexes = (
        db.prepare('PRAGMA index_list(sessions)').all() as Array<{ name: string }>
      ).map((index) => index.name)
      expect(indexes).toContain('idx_sessions_last_active')
      expect(indexes).not.toContain('idx_sessions_published_active')
      expect(indexes).not.toContain('idx_sessions_pending_activity')

      // The one stored time is the exact one, and the synced record reads that column.
      expect(
        db.prepare(`SELECT last_active_at AS at FROM sessions WHERE id = 'lagging'`).get(),
      ).toEqual({ at: EXACT })
      // Every feed reloads the three kinds, one generation up from where each stood.
      const after = generations()
      expect(after.map((g) => `${g.workspace}/${g.kind}`)).toEqual(
        feeds.flatMap((feed) => RELOADED.map((kind) => `${feed}/${kind}`)),
      )
      for (const g of after) {
        expect(g.generation, `${g.workspace}/${g.kind}`).toBe(
          (before.get(`${g.workspace}/${g.kind}`) ?? 0) + 1,
        )
      }
      // A second boot applies nothing.
      expect(runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, STORED_ONCE + 1))).toEqual([])
    } finally {
      db.close()
    }
  })
})

describe.skipIf(testStoreEngine() !== 'pg')('the schema on Postgres', () => {
  const open: postgres.Sql[] = []
  afterEach(async () => {
    for (const sql of open.splice(0)) await sql.end({ timeout: 5 })
  })

  it('has one last-active time on sessions, indexed for the collection fetch', async () => {
    const { url } = await emptyPgTestDatabase('test')
    const sql = postgres(url, { max: 1, onnotice: () => {} })
    open.push(sql)
    await migratePg(sql)
    const columns = (
      await sql.unsafe<{ name: string }[]>(
        `SELECT column_name AS name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'sessions'`,
      )
    ).map((row) => row.name)
    for (const column of DROPPED) expect(columns).not.toContain(column)
    expect(columns).toContain('last_active_at')
    const indexes = (
      await sql.unsafe<{ name: string }[]>(
        `SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'sessions'`,
      )
    ).map((row) => row.name)
    expect(indexes).toContain('idx_sessions_last_active')
    expect(indexes).not.toContain('idx_sessions_published_active')
    expect(indexes).not.toContain('idx_sessions_pending_activity')
  })
})
