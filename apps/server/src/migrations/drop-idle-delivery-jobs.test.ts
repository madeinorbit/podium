/**
 * THE IDLE DELIVERY JOBS OLDER VERSIONS KEPT, DROPPED ONCE (POD-8103, from POD-7974).
 *
 * Each workspace boot used to drop them in one statement; the migration drops them once, so a
 * load issues no statement for it. On SQLite the test runs the chain up to the migration, seeds
 * the rows an older version left, then runs the migration. The Postgres chain is one baseline
 * regenerated in place (`pg/chain.ts`, not frozen): no Postgres database holds rows from before
 * it, so there is nothing to drop there.
 */

import { openDatabase } from '@podium/runtime/sqlite'
import { describe, expect, it } from 'vitest'
import { runDrizzleMigrations } from '.'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'

const DROP = DRIZZLE_MIGRATIONS.findIndex((m) => m.name.endsWith('_drop-idle-delivery-jobs'))

describe('the migration on SQLite', () => {
  it('drops idle rows of mail that waits for its recipient and keeps every other row', () => {
    expect(DROP).toBeGreaterThan(0)
    const db = openDatabase(':memory:')
    try {
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, DROP))
      db.exec('PRAGMA foreign_keys = OFF')
      const later = Date.now() + 30 * 60_000
      const job = db.prepare(
        `INSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, holder, parked_at,
           pending_due_at, created_at, updated_at)
         VALUES (?, ?, ?, 'machine-link', ?, ?, ?, ?, 0, 0)`,
      )
      const message = db.prepare(
        `INSERT INTO messages (workspace_id, id, thread_id, from_kind, to_kind, to_id, kind,
           urgency, lifecycle, body, created_at, delivery_status, hop)
         VALUES (?, ?, ?, 'system', ?, ?, 'message', 'next-turn', ?, 'waiting', ?, 'stored', 0)`,
      )
      const at = '2026-12-05T00:00:00.000Z'
      // The chain's own rows (the boot workspace's housekeeping jobs) are not read below.
      // Dropped: re-checks 30 minutes ahead, as an older version left them, in two workspaces.
      job.run('ws_a', 'messages.deliver', 'issue:idle', later, null, null, null)
      job.run('ws_a', 'messages.deliver', 'session:idle', later, null, null, null)
      job.run('ws_b', 'messages.deliver', 'issue:idle', later, null, null, null)
      // Kept: a wake row's target (a cooldown ends at a time), only in its own workspace ...
      message.run('ws_a', 'w1', 'w1', 'session', 'waker', 'wake', at)
      job.run('ws_a', 'messages.deliver', 'session:waker', later, null, null, null)
      job.run('ws_b', 'messages.deliver', 'session:waker', later, null, null, null)
      // ... a `wait` row does not keep it ...
      message.run('ws_a', 'w2', 'w2', 'issue', 'idle', 'wait', at)
      // ... a row due now, a parked row, a held one, one with a pending reason, another kind.
      job.run('ws_a', 'messages.deliver', 'issue:fresh', 0, null, null, null)
      job.run('ws_a', 'messages.deliver', 'issue:parked', later, null, 1, null)
      job.run('ws_a', 'messages.deliver', 'issue:held', later, 'another-process', null, null)
      job.run('ws_a', 'messages.deliver', 'issue:pending', later, null, null, 5)
      job.run('ws_a', 'quota-history.prune', '', later, null, null, null)

      expect(runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, DROP + 1))).toEqual([
        DRIZZLE_MIGRATIONS[DROP]?.name,
      ])
      expect(
        db
          .prepare(
            `SELECT workspace_id || ' ' || kind || ' ' || job_key AS row FROM jobs
              WHERE workspace_id IN ('ws_a', 'ws_b') ORDER BY workspace_id, kind, job_key`,
          )
          .all()
          .map((r) => (r as { row: string }).row),
      ).toEqual([
        'ws_a messages.deliver issue:fresh',
        'ws_a messages.deliver issue:held',
        'ws_a messages.deliver issue:parked',
        'ws_a messages.deliver issue:pending',
        'ws_a messages.deliver session:waker',
        'ws_a quota-history.prune ',
      ])
    } finally {
      db.close()
    }
  })
})
