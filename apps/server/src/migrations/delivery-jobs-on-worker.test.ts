/**
 * THE DELIVERY JOBS MOVE TO THE BACKGROUND WORKER, ONCE (POD-8471).
 *
 * `messages.deliver` ran on lane `machine-link` until POD-8471; a row saved before it names that
 * lane, which no runner takes the kind on any more. The migration moves every such row to lane
 * `worker` and leaves its due time, hold, payload, parking and every other kind's rows as they
 * were. On SQLite the test runs the chain up to the migration, seeds the rows an older version
 * left, then runs the migration. The Postgres chain is one baseline regenerated in place
 * (`pg/chain.ts`, not frozen): no Postgres database holds rows from before it.
 */

import { openDatabase } from '@podium/runtime/sqlite'
import { describe, expect, it } from 'vitest'
import { runDrizzleMigrations } from '.'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'

const MOVE = DRIZZLE_MIGRATIONS.findIndex((m) => m.name.endsWith('_delivery-jobs-on-worker'))

describe('the migration on SQLite', () => {
  it('moves every messages.deliver row to lane worker and keeps every other row', () => {
    expect(MOVE).toBeGreaterThan(0)
    const db = openDatabase(':memory:')
    try {
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, MOVE))
      db.exec('PRAGMA foreign_keys = OFF')
      const job = db.prepare(
        `INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, holder, parked_at,
           payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`,
      )
      const payload = (kind: string, id: string) => JSON.stringify({ kind, id })
      // Moved: due, due later, held by an old process, parked, in two workspaces.
      job.run(
        'ws_a',
        'messages.deliver',
        'issue:i1',
        'machine-link',
        0,
        null,
        null,
        payload('issue', 'i1'),
      )
      job.run(
        'ws_a',
        'messages.deliver',
        'session:s1',
        'machine-link',
        9_000,
        null,
        null,
        payload('session', 's1'),
      )
      job.run(
        'ws_a',
        'messages.deliver',
        'issue:held',
        'machine-link',
        5_000,
        'old-holder',
        null,
        payload('issue', 'held'),
      )
      job.run(
        'ws_a',
        'messages.deliver',
        'issue:parked',
        'machine-link',
        7_000,
        null,
        3,
        payload('issue', 'parked'),
      )
      job.run(
        'ws_b',
        'messages.deliver',
        'issue:i1',
        'machine-link',
        0,
        null,
        null,
        payload('issue', 'i1'),
      )
      // Kept: another flagged kind stays on its lane, and a worker kind on its own.
      job.run('ws_a', 'housekeeping.automation-fires', '', 'machine-link', 0, null, null, null)
      job.run('ws_a', 'quota-history.prune', '', 'worker', 0, null, null, null)

      expect(runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, MOVE + 1))).toEqual([
        DRIZZLE_MIGRATIONS[MOVE]?.name,
      ])
      const rows = db
        .prepare(
          `SELECT workspace_id AS ws, kind, job_key AS key, lane, due_at AS due, holder,
             parked_at AS parked, payload_json AS payload
           FROM jobs WHERE workspace_id IN ('ws_a', 'ws_b') ORDER BY workspace_id, kind, job_key`,
        )
        .all() as Record<string, unknown>[]
      expect(
        rows.filter((row) => row.kind === 'messages.deliver' && row.lane !== 'worker'),
      ).toEqual([])
      expect(rows).toEqual([
        {
          ws: 'ws_a',
          kind: 'housekeeping.automation-fires',
          key: '',
          lane: 'machine-link',
          due: 0,
          holder: null,
          parked: null,
          payload: null,
        },
        {
          ws: 'ws_a',
          kind: 'messages.deliver',
          key: 'issue:held',
          lane: 'worker',
          due: 5_000,
          holder: 'old-holder',
          parked: null,
          payload: payload('issue', 'held'),
        },
        {
          ws: 'ws_a',
          kind: 'messages.deliver',
          key: 'issue:i1',
          lane: 'worker',
          due: 0,
          holder: null,
          parked: null,
          payload: payload('issue', 'i1'),
        },
        {
          ws: 'ws_a',
          kind: 'messages.deliver',
          key: 'issue:parked',
          lane: 'worker',
          due: 7_000,
          holder: null,
          parked: 3,
          payload: payload('issue', 'parked'),
        },
        {
          ws: 'ws_a',
          kind: 'messages.deliver',
          key: 'session:s1',
          lane: 'worker',
          due: 9_000,
          holder: null,
          parked: null,
          payload: payload('session', 's1'),
        },
        {
          ws: 'ws_a',
          kind: 'quota-history.prune',
          key: '',
          lane: 'worker',
          due: 0,
          holder: null,
          parked: null,
          payload: null,
        },
        {
          ws: 'ws_b',
          kind: 'messages.deliver',
          key: 'issue:i1',
          lane: 'worker',
          due: 0,
          holder: null,
          parked: null,
          payload: payload('issue', 'i1'),
        },
      ])
    } finally {
      db.close()
    }
  })
})
