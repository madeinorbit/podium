/**
 * THE QUEUED INPUT RETRY BECOMES A JOB (POD-7916; design POD-7834 D10).
 *
 * The 60-second sweep that ran in every server process is gone; a background job per workspace,
 * `sessions.queued-input`, retries text waiting on a running session. Rows queued before the
 * migration have no job row: the migration schedules one, due now, for every workspace that holds
 * a queued row, and none for a workspace that holds none. On SQLite the test runs the chain up to
 * the migration, then the migration. The Postgres chain is one baseline regenerated in place
 * (`pg/chain.ts`, not frozen): no Postgres database holds rows from before it, so it seeds
 * nothing, and its test asserts the catalogue it builds holds no job row.
 */

import { openDatabase } from '@podium/runtime/sqlite'
import postgres from 'postgres'
import { afterEach, describe, expect, it } from 'vitest'
import { emptyPgTestDatabase, testStoreEngine } from '../test-support/pg-test-database'
import { runDrizzleMigrations } from '.'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { migratePg } from './pg'

const RETRY_JOB = DRIZZLE_MIGRATIONS.findIndex((m) => m.name.endsWith('_queued-input-retry-job'))

describe('the migration on SQLite', () => {
  it('schedules the job, due now, for every workspace holding a queued row', () => {
    expect(RETRY_JOB).toBeGreaterThan(0)
    const db = openDatabase(':memory:')
    try {
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, RETRY_JOB))
      db.exec('PRAGMA foreign_keys = OFF')
      const queue = db.prepare(
        `INSERT INTO queued_messages (workspace_id, id, session_id, text, queued_at)
         VALUES (?, ?, ?, 'waiting', 1)`,
      )
      queue.run('ws_a', 'row-1', 'session-1')
      queue.run('ws_a', 'row-2', 'session-2')
      queue.run('ws_b', 'row-3', 'session-3')
      // A workspace whose job is already there keeps it as it is.
      queue.run('ws_c', 'row-4', 'session-4')
      db.prepare(
        `INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
         VALUES ('ws_c', 'sessions.queued-input', '', 'worker', 5, 5, 5)`,
      ).run()

      expect(runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, RETRY_JOB + 1))).toEqual([
        DRIZZLE_MIGRATIONS[RETRY_JOB]?.name,
      ])
      expect(
        db
          .prepare(
            `SELECT workspace_id AS workspace, job_key AS key, lane, due_at AS dueAt FROM jobs
              WHERE kind = 'sessions.queued-input' ORDER BY workspace_id`,
          )
          .all(),
      ).toEqual([
        { workspace: 'ws_a', key: '', lane: 'worker', dueAt: 0 },
        { workspace: 'ws_b', key: '', lane: 'worker', dueAt: 0 },
        { workspace: 'ws_c', key: '', lane: 'worker', dueAt: 5 },
      ])
      // A second boot applies nothing.
      expect(runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, RETRY_JOB + 1))).toEqual([])
    } finally {
      db.close()
    }
  })

  it('schedules nothing where no row waits', () => {
    const db = openDatabase(':memory:')
    try {
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, RETRY_JOB + 1))
      expect(
        db.prepare(`SELECT count(*) AS n FROM jobs WHERE kind = 'sessions.queued-input'`).get(),
      ).toEqual({ n: 0 })
    } finally {
      db.close()
    }
  })
})

describe.skipIf(testStoreEngine() !== 'pg')('the baseline on Postgres', () => {
  const open: postgres.Sql[] = []
  afterEach(async () => {
    for (const sql of open.splice(0)) await sql.end({ timeout: 5 })
  })

  it('builds a catalogue with no queued row and so no job row', async () => {
    const { url } = await emptyPgTestDatabase('test')
    const sql = postgres(url, { max: 1, onnotice: () => {} })
    open.push(sql)
    await migratePg(sql)
    const [row] = await sql.unsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM jobs WHERE kind = 'sessions.queued-input'`,
    )
    expect(row?.n).toBe(0)
  })
})
