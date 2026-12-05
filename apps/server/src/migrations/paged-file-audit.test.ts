import { openDatabase } from '@podium/runtime/sqlite'
import { expect, it } from 'vitest'
import { runDrizzleMigrations } from '.'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'

it('discovers roots once even without surviving file references and backfills direct artifact references', () => {
  const cut = DRIZZLE_MIGRATIONS.findIndex((migration) =>
    migration.name.endsWith('_paged-file-audit'),
  )
  expect(cut).toBeGreaterThan(0)
  const db = openDatabase(':memory:')
  try {
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut))
    db.prepare('DELETE FROM sync_feed').run()
    const feed = db.prepare(
      'INSERT INTO sync_feed (workspace_id, feed_id, epoch, minted_at, head_seq, floor_seq) VALUES (?, ?, ?, 0, 0, 1)',
    )
    feed.run('old-orphan-only', 'feed-old', 'epoch')
    feed.run('with-panel', 'feed-panel', 'epoch')
    db.prepare(`INSERT INTO issues (workspace_id, id, owner_user_id, created_by_actor, repo_path, seq, title, stage, default_agent, created_at, updated_at, revision)
      VALUES ('with-panel', 'issue', 'member', 'user:member', '/repo', 1, 'Example', 'in_progress', 'codex', '2026-01-01', '2026-01-01', 1)`).run()
    db.prepare(`INSERT INTO issue_panel_artifacts (workspace_id, id, issue_id, position, path, value)
      VALUES ('with-panel', 'panel', 'issue', 0, 'report', ?)`).run(
      JSON.stringify({ artifactId: 'original' }),
    )
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut + 1))
    expect(
      db
        .prepare(
          "SELECT workspace_id FROM jobs WHERE kind = 'files.orphan-audit' ORDER BY workspace_id",
        )
        .all(),
    ).toEqual([{ workspace_id: 'old-orphan-only' }, { workspace_id: 'with-panel' }])
    expect(db.prepare('SELECT artifact_id FROM issue_panel_artifacts').get()).toEqual({
      artifact_id: 'original',
    })
    db.prepare(
      "UPDATE issue_panel_artifacts SET value = ? WHERE workspace_id = 'with-panel' AND id = 'panel'",
    ).run(JSON.stringify({ artifactId: 'replacement' }))
    expect(db.prepare('SELECT artifact_id FROM issue_panel_artifacts').get()).toEqual({
      artifact_id: 'replacement',
    })
    db.prepare(
      "UPDATE issue_panel_artifacts SET value = '{}' WHERE workspace_id = 'with-panel' AND id = 'panel'",
    ).run()
    expect(db.prepare('SELECT artifact_id FROM issue_panel_artifacts').get()).toEqual({
      artifact_id: null,
    })
    // A restart never repeats discovery; newly provisioned empty workspaces owe no audit.
    db.prepare("DELETE FROM jobs WHERE kind = 'files.orphan-audit'").run()
    feed.run('new-empty', 'feed-new', 'epoch')
    runDrizzleMigrations(db, DRIZZLE_MIGRATIONS.slice(0, cut + 1))
    expect(
      db.prepare("SELECT workspace_id FROM jobs WHERE kind = 'files.orphan-audit'").all(),
    ).toEqual([])
  } finally {
    db.close()
  }
})
