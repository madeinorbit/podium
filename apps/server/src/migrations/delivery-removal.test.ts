import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { expect, it } from 'vitest'
import fixture from './drizzle/20261210094252_remove-shipper/upgrade-fixture.json'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { runDrizzleMigrations } from './index'

const REMOVAL = '20261210094252_remove-shipper'
const AT = '2026-12-10T00:00:00.000Z'
const WORKSPACES = ['one', 'two']

function insert(db: SqlDatabase, table: string, row: Record<string, unknown>): void {
  const keys = Object.keys(row)
  db.prepare(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
  ).run(...(Object.values(row) as never[]))
}

it('retires delivery storage and pending work while preserving ordinary issue landing in each workspace', () => {
  const boundary = DRIZZLE_MIGRATIONS.findIndex((migration) => migration.name === REMOVAL)
  expect(boundary).toBeGreaterThan(0)
  const db = openDatabase(':memory:')
  try {
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, boundary))
    const retiredRole = {
      accountId: 'retired-account',
      model: 'retired-model',
      effort: 'max',
      harness: 'codex',
      credentialId: 'retired-credential',
    }
    const experimental = {
      workflows: true,
      ...Object.fromEntries(fixture.flags.map((id) => [id, true])),
    }
    const settings = {
      roles: { [fixture.role]: retiredRole, coding: { model: 'keep-model' } },
      experimental,
      other: 'keep',
    }
    const remaining = {
      roles: { coding: { model: 'keep-model' } },
      experimental: { workflows: true },
      other: 'keep',
    }
    insert(db, 'meta', { key: 'settings', value: JSON.stringify(settings) })
    for (const workspace of WORKSPACES) {
      const base = {
        workspace_id: workspace,
        owner_user_id: 'member',
        created_by_actor: 'member',
        created_by_on_behalf_of: 'member',
        repo_path: '/project',
        title: 'Keep task',
        default_agent: 'codex',
        created_at: AT,
        updated_at: AT,
      }
      for (const [index, stage] of fixture.stages.entries()) {
        insert(db, 'issues', {
          ...base,
          id: `legacy-${index + 1}`,
          seq: index + 1,
          stage,
          revision: 4,
        })
      }
      insert(db, 'issues', {
        ...base,
        id: 'plain',
        seq: 3,
        stage: 'done',
        closed_reason: 'done',
        branch: 'issue/plain',
        parent_branch: 'integrate',
        landed_sha: 'keep-commit',
        landed_at: AT,
        worktree_path: '/project/.worktrees/plain',
        revision: 9,
      })
      insert(db, 'issues', {
        ...base,
        id: 'child',
        seq: 4,
        stage: 'review',
        parent_id: 'plain',
        superseded_by: 'plain',
        duplicate_of: 'plain',
        revision: 2,
      })
      for (const [table, rows] of Object.entries(fixture.tables)) {
        for (const row of rows) insert(db, table, { workspace_id: workspace, ...row })
      }
      insert(db, 'root_integration_receipts', {
        workspace_id: workspace,
        root_issue_id: 'child',
        approved_head_sha: 'kept-head',
        descendants: JSON.stringify([{ issueId: 'plain', approvedHeadSha: 'keep-commit' }]),
      })
      insert(db, 'workspace_meta', {
        workspace_id: workspace,
        key: 'settings',
        value: JSON.stringify(settings),
      })
      for (const [key, value] of [
        [`roles.${fixture.role}.model`, 'retired-model'],
        ['experimental', experimental],
        [`experimental.${fixture.flags[0]}`, true],
        ['notifications.ntfyTopic', 'keep-topic'],
      ] as const) {
        insert(db, 'user_preferences', {
          workspace_id: workspace,
          user_id: 'member',
          key,
          value: JSON.stringify(value),
          updated_at: AT,
        })
      }
      insert(db, 'sync_feed', {
        workspace_id: workspace,
        feed_id: workspace,
        epoch: 'epoch',
        minted_at: 1,
        head_seq: 50,
        floor_seq: 1,
      })
      insert(db, 'sync_kind', { workspace_id: workspace, kind: 'userPreferences', generation: 7 })
      for (const kind of fixture.kinds)
        insert(db, 'sync_kind', { workspace_id: workspace, kind, generation: 3 })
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
      for (const [id, kind] of [
        ['retired-effect', fixture.effectKind],
        ['keep-effect', 'issue.merge'],
      ]) {
        insert(db, 'effects', {
          workspace_id: workspace,
          id,
          kind,
          target_kind: 'issue',
          target_id: 'plain',
          input_json: '{}',
          status: 'pending',
          created_at: 1,
          updated_at: 1,
        })
      }
      for (const proc of [...fixture.commands, 'settings.set']) {
        insert(db, 'applied_mutations', {
          workspace_id: workspace,
          mutation_id: proc,
          proc,
          result: JSON.stringify({ settings }),
          applied_at: 1,
        })
        insert(db, 'upstream_outbox', {
          workspace_id: workspace,
          mutation_id: proc,
          proc,
          input: JSON.stringify({
            settings,
            patch: { [`roles.${fixture.role}.model`]: 'retired-model', title: 'keep' },
          }),
          queued_at: 1,
        })
      }
      insert(db, 'applied_mutations', {
        workspace_id: workspace,
        mutation_id: 'effect-create',
        proc: 'effects.create',
        result: JSON.stringify({ id: 'retired-effect', status: 'pending' }),
        applied_at: 1,
      })
      insert(db, 'upstream_outbox', {
        workspace_id: workspace,
        mutation_id: 'effect-create',
        proc: 'effects.create',
        input: JSON.stringify({ kind: fixture.effectKind, id: 'retired-effect' }),
        queued_at: 1,
      })
      for (const [index, entity] of [...fixture.kinds, 'effect', 'userPreferences'].entries()) {
        insert(db, 'changes', {
          workspace_id: workspace,
          seq: index + 1,
          entity,
          entity_id: entity === 'effect' ? 'retired-effect' : 'member',
          op: 'upsert',
          payload: JSON.stringify({
            ...settings,
            [`roles.${fixture.role}.model`]: 'retired-model',
          }),
          event_time: 1,
        })
      }
      for (const [index, kind] of [...fixture.eventKinds, 'issue.updated'].entries()) {
        insert(db, 'podium_events', {
          workspace_id: workspace,
          ts: AT,
          kind,
          subject: 'plain',
          repo_path: '/project',
          payload: JSON.stringify({ index }),
        })
      }
      for (const [name, caller] of [
        ['retired', fixture.systemCaller],
        ['merge:main', 'ordinary-session'],
      ]) {
        insert(db, 'locks', {
          workspace_id: workspace,
          repo_id: 'repo',
          name,
          holder_session_id: caller,
          holder_issue_id: 'plain',
          holder_label: name,
          acquired_at: AT,
          expires_at: AT,
        })
        insert(db, 'lock_waiters', {
          workspace_id: workspace,
          repo_id: 'repo',
          name,
          session_id: caller,
          issue_id: 'plain',
          label: name,
          enqueued_at: AT,
        })
      }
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
    const before = db
      .prepare("SELECT * FROM issues WHERE id IN ('plain', 'child') ORDER BY workspace_id, id")
      .all()
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, boundary + 1))

    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
      name: string
    }[]
    for (const table of Object.keys(fixture.tables))
      expect(names.map((row) => row.name)).not.toContain(table)
    expect(
      db
        .prepare("SELECT * FROM issues WHERE id IN ('plain', 'child') ORDER BY workspace_id, id")
        .all(),
    ).toEqual(before)
    expect(
      JSON.parse(
        (db.prepare("SELECT value FROM meta WHERE key = 'settings'").get() as { value: string })
          .value,
      ),
    ).toEqual(remaining)
    for (const workspace of WORKSPACES) {
      const read = (table: string) =>
        db.prepare(`SELECT * FROM ${table} WHERE workspace_id = ?`).all(workspace) as Record<
          string,
          unknown
        >[]
      expect(read('root_integration_receipts')).toEqual([
        {
          workspace_id: workspace,
          root_issue_id: 'child',
          approved_head_sha: 'kept-head',
          descendants: JSON.stringify([{ issueId: 'plain', approvedHeadSha: 'keep-commit' }]),
        },
      ])
      expect(read('issues').filter((row) => String(row.id).startsWith('legacy-'))).toMatchObject([
        { stage: 'review', needs_human: 1, revision: 5 },
        { stage: 'review', needs_human: 1, revision: 5 },
      ])
      expect(read('sessions')).toMatchObject([{ title: 'keep session' }])
      expect(read('effects')).toMatchObject([{ id: 'keep-effect', kind: 'issue.merge' }])
      expect(read('jobs')).toMatchObject([{ kind: 'messages.deliver' }])
      expect(read('podium_events')).toMatchObject([{ kind: 'issue.updated' }])
      expect(read('locks')).toMatchObject([
        { name: 'merge:main', holder_session_id: 'ordinary-session' },
      ])
      expect(read('lock_waiters')).toMatchObject([
        { name: 'merge:main', session_id: 'ordinary-session' },
      ])
      expect(
        read('user_preferences').map((row) => [row.key, JSON.parse(row.value as string)]),
      ).toEqual([
        ['experimental', { workflows: true }],
        ['notifications.ntfyTopic', 'keep-topic'],
      ])
      expect(read('applied_mutations')).toHaveLength(1)
      expect(JSON.parse(read('applied_mutations')[0]!.result as string)).toEqual({
        settings: remaining,
      })
      expect(read('upstream_outbox')).toHaveLength(1)
      expect(JSON.parse(read('upstream_outbox')[0]!.input as string)).toEqual({
        settings: remaining,
        patch: { title: 'keep' },
      })
      expect(read('changes')).toHaveLength(1)
      expect(JSON.parse(read('changes')[0]!.payload as string)).toEqual(remaining)
      expect(JSON.parse(read('workspace_meta')[0]!.value as string)).toEqual(remaining)
      expect(read('sync_kind').some((row) => fixture.kinds.includes(row.kind as never))).toBe(false)
      expect(read('sync_kind').find((row) => row.kind === 'userPreferences')?.generation).toBe(8)
      expect(read('sync_kind').find((row) => row.kind === 'issueProjection')?.generation).toBe(1)
      expect(read('sync_kind').find((row) => row.kind === 'machine')?.generation).toBe(1)
    }
    // The rebuilt issues table keeps its workspace-scoped reference cleanup.
    db.prepare('DELETE FROM issues WHERE workspace_id = ? AND id = ?').run('one', 'plain')
    expect(
      db
        .prepare(
          "SELECT parent_id, superseded_by, duplicate_of FROM issues WHERE workspace_id = 'one' AND id = 'child'",
        )
        .get(),
    ).toEqual({ parent_id: null, superseded_by: null, duplicate_of: null })
    expect(
      db.prepare("SELECT landed_sha FROM issues WHERE workspace_id = 'two' AND id = 'plain'").get(),
    ).toEqual({ landed_sha: 'keep-commit' })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
  } finally {
    db.close()
  }
})
