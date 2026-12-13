import { openDatabase, type SqlDatabase } from '@podium/runtime/sqlite'
import { expect, it } from 'vitest'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'
import { runDrizzleMigrations } from './index'

const REMOVAL = '20261210224952_remove-epic-integration'
const AT = '2026-12-10T00:00:00.000Z'
const WORKSPACES = ['one', 'two']

function insert(db: SqlDatabase, table: string, row: Record<string, unknown>): void {
  const keys = Object.keys(row)
  db.prepare(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
  ).run(...(Object.values(row) as never[]))
}

it('drops root integration receipts and the retired command while keeping merges in each workspace', () => {
  const boundary = DRIZZLE_MIGRATIONS.findIndex((migration) => migration.name === REMOVAL)
  expect(boundary).toBeGreaterThan(0)
  const db = openDatabase(':memory:')
  try {
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, boundary))
    for (const workspace of WORKSPACES) {
      const base = {
        workspace_id: workspace,
        owner_user_id: 'member',
        created_by_actor: 'member',
        created_by_on_behalf_of: 'member',
        repo_path: '/project',
        default_agent: 'codex',
        created_at: AT,
        updated_at: AT,
      }
      insert(db, 'issues', { ...base, id: 'epic', seq: 1, title: 'Epic', stage: 'review' })
      insert(db, 'issues', {
        ...base,
        id: 'child',
        seq: 2,
        title: 'Child',
        stage: 'done',
        closed_reason: 'done',
        parent_id: 'epic',
        branch: 'issue/2-child',
        landed_sha: `${workspace}-landed`,
        landed_at: AT,
      })
      insert(db, 'root_integration_receipts', {
        workspace_id: workspace,
        root_issue_id: 'epic',
        approved_head_sha: 'root-head',
        descendants: JSON.stringify([{ issueId: 'child', approvedHeadSha: 'child-head' }]),
      })
      insert(db, 'issue_comments', {
        workspace_id: workspace,
        id: 'summary',
        issue_id: 'epic',
        author: 'system:integrate',
        body: 'integrated #2',
        created_at: AT,
      })
      for (const [id, kind] of [
        ['retired-effect', 'issue.integrate'],
        ['merge-effect', 'issue.merge'],
      ] as const) {
        insert(db, 'effects', {
          workspace_id: workspace,
          id,
          kind,
          target_kind: 'issue',
          target_id: kind === 'issue.merge' ? 'child' : 'epic',
          input_json: '{}',
          status: 'pending',
          created_at: 1,
          updated_at: 1,
        })
      }
      for (const [index, entityId] of ['retired-effect', 'merge-effect'].entries()) {
        insert(db, 'changes', {
          workspace_id: workspace,
          seq: index + 1,
          entity: 'effect',
          entity_id: entityId,
          op: 'upsert',
          payload: '{}',
          event_time: 1,
        })
      }
      for (const [mutation, proc, input, result] of [
        [
          'create-retired',
          'effects.create',
          { kind: 'issue.integrate', id: 'retired-effect' },
          { id: 'retired-effect' },
        ],
        ['cancel-retired', 'effects.cancel', { id: 'retired-effect' }, { id: 'retired-effect' }],
        ['command-retired', 'issues.integrate', { id: 'epic' }, { ok: true }],
        [
          'create-merge',
          'effects.create',
          { kind: 'issue.merge', id: 'merge-effect' },
          { id: 'merge-effect' },
        ],
        ['command-merge', 'issues.action', { id: 'child', kind: 'merge' }, { ok: true }],
      ] as const) {
        insert(db, 'applied_mutations', {
          workspace_id: workspace,
          mutation_id: mutation,
          proc,
          result: JSON.stringify(result),
          applied_at: 1,
        })
        insert(db, 'upstream_outbox', {
          workspace_id: workspace,
          mutation_id: mutation,
          proc,
          input: JSON.stringify(input),
          queued_at: 1,
        })
      }
      for (const kind of ['issue.integration', 'issue.updated']) {
        insert(db, 'podium_events', {
          workspace_id: workspace,
          ts: AT,
          kind,
          subject: 'epic',
          repo_path: '/project',
          payload: '{}',
        })
      }
      insert(db, 'sync_feed', {
        workspace_id: workspace,
        feed_id: workspace,
        epoch: 'epoch',
        minted_at: 1,
        head_seq: 2,
        floor_seq: 1,
      })
      insert(db, 'sync_kind', { workspace_id: workspace, kind: 'effect', generation: 4 })
      insert(db, 'sync_kind', { workspace_id: workspace, kind: 'issueProjection', generation: 6 })
    }
    const issuesBefore = db.prepare('SELECT * FROM issues ORDER BY workspace_id, id').all()
    const commentsBefore = db.prepare('SELECT * FROM issue_comments ORDER BY workspace_id').all()

    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, boundary + 1))

    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((row) => row.name)
    expect(tables).not.toContain('root_integration_receipts')
    const triggers = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%RAISE(ABORT%'")
      .all()
    expect(triggers).toEqual([])
    expect(db.prepare('SELECT * FROM issues ORDER BY workspace_id, id').all()).toEqual(issuesBefore)
    expect(db.prepare('SELECT * FROM issue_comments ORDER BY workspace_id').all()).toEqual(
      commentsBefore,
    )
    for (const workspace of WORKSPACES) {
      const read = (table: string) =>
        db.prepare(`SELECT * FROM ${table} WHERE workspace_id = ?`).all(workspace) as Record<
          string,
          unknown
        >[]
      expect(read('issues').find((row) => row.id === 'child')).toMatchObject({
        landed_sha: `${workspace}-landed`,
      })
      expect(read('effects')).toMatchObject([{ id: 'merge-effect', kind: 'issue.merge' }])
      expect(read('changes')).toMatchObject([{ entity: 'effect', entity_id: 'merge-effect' }])
      expect(
        read('applied_mutations')
          .map((row) => row.mutation_id)
          .sort(),
      ).toEqual(['command-merge', 'create-merge'])
      expect(
        read('upstream_outbox')
          .map((row) => row.mutation_id)
          .sort(),
      ).toEqual(['command-merge', 'create-merge'])
      expect(read('podium_events')).toMatchObject([{ kind: 'issue.updated' }])
      const generation = (kind: string) =>
        read('sync_kind').find((row) => row.kind === kind)?.generation
      expect(generation('effect')).toBe(5)
      expect(generation('issueProjection')).toBe(6)
    }
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
  } finally {
    db.close()
  }
})
