import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { expect, it } from 'vitest'
import fixture from './drizzle/20261210081013_remove-chat-bridge/upgrade-fixture.json'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { runDrizzleMigrations } from './index'

const REMOVAL = '20261210081013_remove-chat-bridge'
const AT = '2026-12-10T00:00:00.000Z'

function insert(db: SqlDatabase, table: string, row: Record<string, unknown>): void {
  const keys = Object.keys(row)
  db.prepare(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
  ).run(...(Object.values(row) as never[]))
}

it('removes old chat storage and credentials while preserving each workspace’s remaining data', () => {
  const boundary = DRIZZLE_MIGRATIONS.findIndex((migration) => migration.name === REMOVAL)
  expect(boundary).toBeGreaterThan(0)
  const db = openDatabase(':memory:')
  try {
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, boundary))
    const oldNotifications = {
      [fixture.secretLeaf]: 'retired-secret-canary',
      [fixture.routeLeaf]: 'retired-route-canary',
      ntfyTopic: 'keep-topic',
    }
    const oldSettings = JSON.stringify({ notifications: oldNotifications, other: 'keep' })
    const oldPreference = JSON.stringify({
      userId: 'member',
      [fixture.secretKey]: 'retired-secret-canary',
      [fixture.routeKey]: 'retired-route-canary',
      'notifications.ntfyTopic': 'keep-topic',
    })
    insert(db, 'server_secrets', {
      key: fixture.secretKey,
      value: 'retired-secret-canary',
      updated_at: AT,
    })
    insert(db, 'meta', { key: 'settings', value: oldSettings })
    for (const workspace of ['one', 'two']) {
      for (const [table, row] of Object.entries(fixture.tables)) {
        insert(db, table, { workspace_id: workspace, ...row })
      }
      insert(db, 'sync_feed', {
        workspace_id: workspace,
        feed_id: workspace,
        epoch: 'epoch',
        minted_at: 1,
        head_seq: 10,
        floor_seq: 1,
      })
      if (workspace === 'one')
        insert(db, 'sync_kind', { workspace_id: workspace, kind: 'userPreferences', generation: 7 })
      for (const [key, value] of [
        [fixture.secretKey, 'retired-secret-canary'],
        ['integrations.linearApiKey', 'keep-secret'],
      ]) {
        insert(db, 'workspace_secrets', { workspace_id: workspace, key, value, updated_at: AT })
      }
      for (const [key, value] of [
        [fixture.routeKey, 'retired-route-canary'],
        ['notifications.ntfyTopic', 'keep-topic'],
      ]) {
        insert(db, 'user_preferences', {
          workspace_id: workspace,
          user_id: 'member',
          key,
          value: JSON.stringify(value),
          updated_at: AT,
        })
      }
      insert(db, 'workspace_meta', { workspace_id: workspace, key: 'settings', value: oldSettings })
      for (const kind of [fixture.jobKind, 'messages.deliver']) {
        insert(db, 'jobs', {
          workspace_id: workspace,
          kind,
          job_key: 'job',
          lane: 'worker',
          due_at: 0,
          created_at: 0,
          updated_at: 0,
        })
      }
      insert(db, 'machine_command_files', {
        workspace_id: workspace,
        command_id: 'keep-command',
        name: 'upload',
        size: 5,
        sha256: 'a'.repeat(64),
        storage_key: 'keep-file',
        created_at: 1,
      })
      for (const proc of [fixture.procedure, 'settings.set']) {
        insert(db, 'applied_mutations', {
          workspace_id: workspace,
          mutation_id: proc,
          proc,
          result: JSON.stringify({ settings: JSON.parse(oldSettings) }),
          applied_at: 1,
        })
        insert(db, 'upstream_outbox', {
          workspace_id: workspace,
          mutation_id: proc,
          proc,
          input: JSON.stringify({ settings: JSON.parse(oldSettings) }),
          queued_at: 1,
        })
      }
      insert(db, 'changes', {
        workspace_id: workspace,
        seq: 10,
        entity: 'userPreferences',
        entity_id: 'member',
        op: 'upsert',
        payload: oldPreference,
        event_time: 1,
      })
      insert(db, 'sessions', {
        workspace_id: workspace,
        id: 'session',
        owner_user_id: 'member',
        agent_kind: 'codex',
        cwd: '/project',
        title: 'keep session',
        origin_kind: 'spawn',
        status: 'exited',
        durable_label: 'keep',
        created_at: AT,
        last_active_at: AT,
        machine_id: 'machine',
      })
    }
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, boundary + 1))

    const tableNames = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((row) => row.name)
    for (const table of Object.keys(fixture.tables)) expect(tableNames).not.toContain(table)
    expect(
      db.prepare('SELECT * FROM server_secrets WHERE key = ?').get(fixture.secretKey),
    ).toBeUndefined()
    const remaining = { notifications: { ntfyTopic: 'keep-topic' }, other: 'keep' }
    expect(
      JSON.parse(
        (db.prepare("SELECT value FROM meta WHERE key = 'settings'").get() as { value: string })
          .value,
      ),
    ).toEqual(remaining)
    for (const workspace of ['one', 'two']) {
      const read = (table: string) =>
        db.prepare(`SELECT * FROM ${table} WHERE workspace_id = ?`).all(workspace) as Record<
          string,
          unknown
        >[]
      expect(read('workspace_secrets')).toMatchObject([
        { key: 'integrations.linearApiKey', value: 'keep-secret' },
      ])
      expect(read('user_preferences')).toMatchObject([
        { key: 'notifications.ntfyTopic', value: JSON.stringify('keep-topic') },
      ])
      expect(read('jobs')).toMatchObject([{ kind: 'messages.deliver' }])
      expect(read('machine_command_files')).toMatchObject([
        { command_id: 'keep-command', name: 'upload', storage_key: 'keep-file' },
      ])
      expect(read('sessions')).toMatchObject([{ id: 'session', title: 'keep session' }])
      expect(read('sync_kind')).toEqual([
        {
          workspace_id: workspace,
          kind: 'userPreferences',
          generation: workspace === 'one' ? 8 : 1,
        },
      ])
      expect(read('applied_mutations')).toHaveLength(1)
      expect(JSON.parse(read('applied_mutations')[0]!.result as string)).toEqual({
        settings: remaining,
      })
      expect(read('upstream_outbox')).toHaveLength(1)
      expect(JSON.parse(read('upstream_outbox')[0]!.input as string)).toEqual({
        settings: remaining,
      })
      expect(JSON.parse(read('changes')[0]!.payload as string)).toEqual({
        userId: 'member',
        'notifications.ntfyTopic': 'keep-topic',
      })
      expect(JSON.parse(read('workspace_meta')[0]!.value as string)).toEqual(remaining)
    }
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
  } finally {
    db.close()
  }
})
