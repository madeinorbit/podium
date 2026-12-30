import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { expect, it } from 'vitest'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { runDrizzleMigrations } from './index'

const AT = '2026-12-10T00:00:00.000Z'
const WORKSPACES = ['one', 'two']

function insert(db: SqlDatabase, table: string, row: Record<string, unknown>): void {
  const keys = Object.keys(row)
  db.prepare(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
  ).run(...(Object.values(row) as never[]))
}

/** Each satellite gets both a retired row and ordinary rows, including a cross-workspace twin. */
function satellites(id: string): Record<string, Record<string, unknown>> {
  return {
    session_observation_checkpoints: { provider: 'codex', updated_at: AT },
    session_observation_rebinds: {
      provider: 'codex',
      from_binding_version: 0,
      from_observation_generation: 0,
      to_provider_session_id: 'native',
      resulting_binding_version: 1,
      resulting_observation_generation: 1,
      updated_at: AT,
    },
    runtime_event_checkpoints: {
      observer_generation: 1,
      cursor_json: '{}',
      turn_epoch: 1,
      updated_at: AT,
    },
    session_user_state: { user_id: 'member', read_at: AT },
    session_drafts: { text: 'draft', updated_at: AT },
    snoozes: { user_id: 'member', created_at: AT },
    offers: { message: 'Review', actions: '[]', created_at: AT },
    queued_messages: { id: `queue-${id}`, text: 'queued', queued_at: 1 },
    session_message_hops: { hop: 1, set_at: AT },
    message_reads: { message_id: 'kept-mail', read_at: AT },
    recap_watermarks: { reader: 'member', watermark: 'cursor', updated_at: AT },
    session_parking_facts: { machine_id: 'machine', revision: 1, value: '{}', updated_at: 1 },
    session_tool_tokens: { salt: 'salt', token_hash: `hash-${id}`, created_at: 1 },
    pending_interactions: {
      id: `ask-${id}`,
      kind: 'permission',
      payload_json: '{}',
      source: 'protocol',
      answerable: 'structured',
      fingerprint: `ask-${id}`,
      asked_at: AT,
    },
    user_dock_shell: { user_id: 'member', worktree_key: `/project/${id}`, updated_at: AT },
    transcript_costs: {
      machine_id: 'machine',
      native_id: id,
      path: `/transcripts/${id}`,
      harness: 'codex',
      models_json: '[]',
      updated_at: AT,
    },
    approval_requests: {
      id: `approval-${id}`,
      machine_id: 'machine',
      op_json: '{}',
      created_at: AT,
    },
    client_sessions: { token_hash: id, user_id: 'member', created_at: AT, expires_at: AT },
    lock_waiters: { repo_id: 'repo', name: id, label: id, enqueued_at: AT },
    concertmaster_entries: { id: `entry-${id}`, kind: 'say', body: 'history', created_at: AT },
  }
}

it('removes retired session rows and linked work in each workspace while preserving ordinary headless drivers', () => {
  const boundary = DRIZZLE_MIGRATIONS.findIndex((migration) =>
    migration.name.endsWith('_remove-headless-sessions'),
  )
  expect(boundary).toBeGreaterThan(0)
  const db = openDatabase(':memory:')
  try {
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, boundary))
    for (const workspace of WORKSPACES) {
      const retired = workspace === 'one' ? 'collision' : 'retired'
      for (const [seq, id] of ['collision', 'retired', 'ordinary'].entries()) {
        insert(db, 'sessions', {
          workspace_id: workspace,
          id,
          owner_user_id: 'member',
          agent_kind: 'codex',
          cwd: '/project',
          title: id,
          origin_kind: 'spawn',
          status: 'exited',
          durable_label: `podium-${id}`,
          created_at: AT,
          last_active_at: AT,
          machine_id: 'machine',
          headless: Number(id === retired),
          selected_driver_id: 'headless',
          requested_driver_id: 'headless',
        })
        for (const [table, row] of Object.entries(satellites(id))) {
          insert(db, table, { workspace_id: workspace, session_id: id, ...row })
        }
        insert(db, 'locks', {
          workspace_id: workspace,
          repo_id: 'repo',
          name: id,
          holder_session_id: id,
          holder_label: id,
          acquired_at: AT,
          expires_at: AT,
        })
        insert(db, 'pins', {
          workspace_id: workspace,
          user_id: 'member',
          kind: 'panel',
          id,
          pinned_at: AT,
        })
        insert(db, 'machine_commands', {
          workspace_id: workspace,
          id: `run-${id}`,
          machine_id: 'machine',
          seq: seq + 1,
          kind: 'session.run',
          partition_key: `session:${id}`,
          body_json: JSON.stringify({ sessionId: id }),
          state: 'waiting',
          created_at: 1,
          updated_at: 1,
        })
        insert(db, 'machine_command_files', {
          workspace_id: workspace,
          command_id: `run-${id}`,
          name: 'file',
          size: 1,
          storage_key: `command/${id}`,
          created_at: 1,
        })
        insert(db, 'jobs', {
          workspace_id: workspace,
          kind: 'session.retry-input',
          job_key: id,
          lane: 'worker',
          due_at: 1,
          payload_json: JSON.stringify({ sessionId: id }),
          created_at: 1,
          updated_at: 1,
        })
        insert(db, 'changes', {
          workspace_id: workspace,
          seq: seq + 1,
          entity: 'session',
          entity_id: id,
          op: 'upsert',
          event_time: 1,
          payload: JSON.stringify({ sessionId: id, headless: id === retired }),
        })
      }
      insert(db, 'issues', {
        workspace_id: workspace,
        id: 'task',
        owner_user_id: 'member',
        created_by_actor: 'member',
        created_by_on_behalf_of: 'member',
        repo_path: '/project',
        seq: 1,
        title: 'Keep task',
        default_agent: 'codex',
        stage: 'review',
        created_at: AT,
        updated_at: AT,
        coordinator_session_id: retired,
        started_by_session: retired,
      })
      insert(db, 'tab_order', {
        workspace_id: workspace,
        user_id: 'member',
        worktree: '/project',
        ids: JSON.stringify(['collision', 'retired', 'ordinary']),
        updated_at: AT,
      })
      insert(db, 'sync_feed', {
        workspace_id: workspace,
        feed_id: workspace,
        epoch: 'epoch',
        minted_at: 1,
        head_seq: 10,
        floor_seq: 1,
      })
      insert(db, 'sync_kind', { workspace_id: workspace, kind: 'session', generation: 7 })
    }

    const expectSessionGeneration = (generation: number) => {
      for (const workspace of WORKSPACES) {
        expect(
          db
            .prepare("SELECT generation FROM sync_kind WHERE workspace_id = ? AND kind = 'session'")
            .get(workspace),
        ).toEqual({ generation })
      }
    }
    const applied = runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, boundary + 1))
    expect(applied).toEqual([DRIZZLE_MIGRATIONS[boundary]!.name])
    expectSessionGeneration(8)
    // The later migration of final session values advances the same record a second time.
    expect(runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)).toContainEqual(
      expect.stringMatching(/_session-final-values$/),
    )
    expectSessionGeneration(9)
    expect(
      db
        .prepare('PRAGMA table_info(sessions)')
        .all()
        .map((row) => (row as { name: string }).name),
    ).not.toContain('headless')
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_sessions_headless'").all(),
    ).toEqual([])
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    for (const workspace of WORKSPACES) {
      const expected = workspace === 'one' ? ['ordinary', 'retired'] : ['collision', 'ordinary']
      const ids = (table: string, column = 'session_id', where = '') =>
        db
          .prepare(
            `SELECT ${column} AS id FROM ${table} WHERE workspace_id = ?${where} ORDER BY ${column}`,
          )
          .all(workspace)
          .map((row) => (row as { id: string }).id)
      expect(ids('sessions', 'id')).toEqual(expected)
      expect(
        db
          .prepare(
            'SELECT DISTINCT requested_driver_id AS driver FROM sessions WHERE workspace_id = ?',
          )
          .all(workspace),
      ).toEqual([{ driver: 'headless' }])
      for (const table of Object.keys(satellites('ordinary')))
        expect(ids(table), table).toEqual(expected)
      expect(ids('locks', 'holder_session_id')).toEqual(expected)
      expect(ids('pins', 'id')).toEqual(expected)
      expect(ids('machine_commands', 'partition_key')).toEqual(
        expected.map((id) => `session:${id}`),
      )
      expect(ids('machine_command_files', 'command_id')).toEqual(expected.map((id) => `run-${id}`))
      // Later migrations seed their own background jobs; the removed sessions' retry jobs are
      // the ones this rewrite deletes.
      expect(ids('jobs', 'job_key', " AND kind = 'session.retry-input'")).toEqual(expected)
      expect(ids('changes', 'entity_id')).toEqual(expected)
      expect(
        db
          .prepare(
            'SELECT coordinator_session_id, started_by_session FROM issues WHERE workspace_id = ?',
          )
          .all(workspace),
      ).toEqual([{ coordinator_session_id: null, started_by_session: null }])
      expect(
        JSON.parse(
          (
            db.prepare('SELECT ids FROM tab_order WHERE workspace_id = ?').get(workspace) as {
              ids: string
            }
          ).ids,
        ),
      ).toEqual(['collision', 'retired', 'ordinary'].filter((id) => expected.includes(id)))
    }
    expect(runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)).toEqual([])
  } finally {
    db.close()
  }
})
