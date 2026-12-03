/**
 * THE SERVER KEEPS NO TERMINAL PROOF (POD-7757).
 *
 * The migration drops the proof's table (`session_terminal_candidates`), the server's copy of the
 * daemon's checkpoint (`session_observation_checkpoints.checkpoint_json`) and the activity count
 * the proof alone read (`sessions.activity_count`), and adds `sessions.agent_state_live`, whether
 * the stored agent state was reported live, which boot read from that copy before (0 for every
 * existing row: an upgrade restores no retry loop). The lease keeps its identity: provider,
 * provider session id, binding version and observation generation. On SQLite the test runs the
 * chain up to the drop over a lease with a checkpoint copy, then the drop; on Postgres, whose
 * baseline is the whole schema, it reads the migrated catalogue.
 */

import { openDatabase } from '@podium/runtime/sqlite'
import postgres from 'postgres'
import { afterEach, describe, expect, it } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { emptyPgTestDatabase, testStoreEngine } from '../test-support/pg-test-database'
import { runDrizzleMigrations } from '.'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { migratePg } from './pg'

const DROP = DRIZZLE_MIGRATIONS.findIndex((m) => m.name.endsWith('_drop-server-terminal-proof'))

/** What the lease keeps of a session: its identity. */
const LEASE_COLUMNS = [
  'binding_version',
  'observation_generation',
  'provider',
  'provider_session_id',
  'schema_version',
  'session_id',
  'updated_at',
  'workspace_id',
]

describe('the drop on SQLite', () => {
  it('drops the proof, the checkpoint copy and the activity count, and keeps the lease identity', () => {
    expect(DROP).toBeGreaterThan(0)
    const db = openDatabase(':memory:')
    try {
      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, DROP))
      db.prepare(
        `INSERT INTO session_observation_checkpoints (session_id, schema_version, provider,
           provider_session_id, binding_version, observation_generation, checkpoint_json,
           updated_at, workspace_id)
         VALUES ('s-bound', 1, 'codex', 'thread-1', 3, 9, ?, '2026-12-03T00:00:00.000Z', ?)`,
      ).run(JSON.stringify({ schemaVersion: 1, turnEpoch: 4 }), SELF_HOSTED_WORKSPACE_ID)
      db.prepare(
        `INSERT INTO session_observation_checkpoints (session_id, schema_version, provider,
           provider_session_id, binding_version, observation_generation, checkpoint_json,
           updated_at, workspace_id)
         VALUES ('s-unbound', 1, 'claude-code', NULL, 1, 2, NULL, '2026-12-03T00:00:00.000Z', ?)`,
      ).run(SELF_HOSTED_WORKSPACE_ID)

      runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, DROP + 1))

      const tables = (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
          .all('session_terminal_candidates') as unknown[]
      ).length
      expect(tables).toBe(0)
      const columns = (table: string) =>
        (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
          .map((column) => column.name)
          .sort()
      expect(columns('session_observation_checkpoints')).toEqual(LEASE_COLUMNS)
      expect(columns('sessions')).not.toContain('activity_count')
      expect(columns('sessions')).toContain('agent_state_live')
      // Every lease survives with its identity; "bound" is read from the provider session id.
      expect(
        db
          .prepare(
            `SELECT session_id, provider, provider_session_id, binding_version,
               observation_generation FROM session_observation_checkpoints ORDER BY session_id`,
          )
          .all(),
      ).toEqual([
        {
          session_id: 's-bound',
          provider: 'codex',
          provider_session_id: 'thread-1',
          binding_version: 3,
          observation_generation: 9,
        },
        {
          session_id: 's-unbound',
          provider: 'claude-code',
          provider_session_id: null,
          binding_version: 1,
          observation_generation: 2,
        },
      ])
      // A second boot applies nothing.
      expect(runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, DROP + 1))).toEqual([])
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

  it('has no proof table, checkpoint copy or activity count, and the lease identity', async () => {
    const { url } = await emptyPgTestDatabase('test')
    const sql = postgres(url, { max: 1, onnotice: () => {} })
    open.push(sql)
    await migratePg(sql)
    const columns = async (table: string) =>
      (
        await sql.unsafe<{ name: string }[]>(
          `SELECT column_name AS name FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = $1 ORDER BY 1`,
          [table],
        )
      ).map((row) => row.name)
    expect(await columns('session_terminal_candidates')).toEqual([])
    expect(await columns('session_observation_checkpoints')).toEqual(LEASE_COLUMNS)
    expect(await columns('sessions')).not.toContain('activity_count')
    expect(await columns('sessions')).toContain('agent_state_live')
    expect(await columns('sessions')).toContain('status')
  })
})
