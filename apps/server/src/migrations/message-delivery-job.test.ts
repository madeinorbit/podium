/**
 * WAITING MESSAGES BECOME DELIVERY JOBS (POD-7917; design POD-7834 D9).
 *
 * The walk at start and the 5-minute sweep are gone; each target with a waiting message has a
 * `messages.deliver` job row. Messages saved before the migration have none: the migration
 * schedules one, due now, per distinct target with a `stored` message, and none for a message to
 * the operator, one already handed on or a target whose job is already there. On SQLite the test
 * runs the chain up to the migration, then the migration. The Postgres chain is one baseline
 * regenerated in place (`pg/chain.ts`, not frozen): no Postgres database holds rows from before
 * it, so it seeds nothing, and its test asserts the catalogue it builds holds no job row.
 */

import { openDatabase } from '@podium/runtime/sqlite'
import postgres from 'postgres'
import { afterEach, describe, expect, it } from 'vitest'
import { emptyPgTestDatabase, testStoreEngine } from '../test-support/pg-test-database'
import { runDrizzleMigrations } from '.'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { migratePg } from './pg'

const DELIVERY_JOB = DRIZZLE_MIGRATIONS.findIndex((m) => m.name.endsWith('_message-delivery-job'))

describe('the migration on SQLite', () => {
  it('schedules one job, due now, per distinct target with a waiting message', () => {
    expect(DELIVERY_JOB).toBeGreaterThan(0)
    const db = openDatabase(':memory:')
    try {
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, DELIVERY_JOB))
      db.exec('PRAGMA foreign_keys = OFF')
      const message = db.prepare(
        `INSERT INTO messages (workspace_id, id, thread_id, from_kind, to_kind, to_id, kind,
           urgency, lifecycle, body, created_at, delivery_status, hop)
         VALUES (?, ?, ?, 'system', ?, ?, 'message', 'next-turn', 'wait', 'waiting', ?, ?, 0)`,
      )
      const at = '2026-12-05T00:00:00.000Z'
      message.run('ws_a', 'm1', 'm1', 'issue', 'iss_1', at, 'stored')
      message.run('ws_a', 'm2', 'm2', 'issue', 'iss_1', at, 'stored')
      message.run('ws_a', 'm3', 'm3', 'session', 's1', at, 'stored')
      message.run('ws_b', 'm4', 'm4', 'issue', 'iss_1', at, 'stored')
      // Handed on, to the operator, or already covered: no new row.
      message.run('ws_a', 'm5', 'm5', 'session', 's2', at, 'dispatched')
      message.run('ws_a', 'm6', 'm6', 'operator', null, at, 'stored')
      message.run('ws_c', 'm7', 'm7', 'issue', 'iss_9', at, 'stored')
      db.prepare(
        `INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at)
         VALUES ('ws_c', 'messages.deliver', 'issue:iss_9', 'machine-link', 5, 5, 5)`,
      ).run()

      expect(runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, DELIVERY_JOB + 1))).toEqual([
        DRIZZLE_MIGRATIONS[DELIVERY_JOB]?.name,
      ])
      expect(
        db
          .prepare(
            `SELECT workspace_id AS workspace, job_key AS key, lane, due_at AS dueAt,
               payload_json AS payload FROM jobs
              WHERE kind = 'messages.deliver' ORDER BY workspace_id, job_key`,
          )
          .all(),
      ).toEqual([
        {
          workspace: 'ws_a',
          key: 'issue:iss_1',
          lane: 'machine-link',
          dueAt: 0,
          payload: JSON.stringify({ kind: 'issue', id: 'iss_1' }),
        },
        {
          workspace: 'ws_a',
          key: 'session:s1',
          lane: 'machine-link',
          dueAt: 0,
          payload: JSON.stringify({ kind: 'session', id: 's1' }),
        },
        {
          workspace: 'ws_b',
          key: 'issue:iss_1',
          lane: 'machine-link',
          dueAt: 0,
          payload: JSON.stringify({ kind: 'issue', id: 'iss_1' }),
        },
        { workspace: 'ws_c', key: 'issue:iss_9', lane: 'machine-link', dueAt: 5, payload: null },
      ])
      // A second boot applies nothing.
      expect(runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, DELIVERY_JOB + 1))).toEqual([])
    } finally {
      db.close()
    }
  })

  it('schedules nothing where no message waits', () => {
    const db = openDatabase(':memory:')
    try {
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, DELIVERY_JOB + 1))
      expect(
        db.prepare(`SELECT count(*) AS n FROM jobs WHERE kind = 'messages.deliver'`).get(),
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

  it('builds a catalogue with no waiting message and so no job row', async () => {
    const { url } = await emptyPgTestDatabase('test')
    const sql = postgres(url, { max: 1, onnotice: () => {} })
    open.push(sql)
    await migratePg(sql)
    const [row] = await sql.unsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM jobs WHERE kind = 'messages.deliver'`,
    )
    expect(row?.n).toBe(0)
  })
})
