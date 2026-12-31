import { openDatabase } from '@podium/runtime/sqlite'
import { describe, expect, it } from 'vitest'
import { serverRecordBuilders } from '../sync/record-builders'
import { RECORD_SOURCES, sourceTableName } from '../sync/record-sources'
import { DRIZZLE_MIGRATIONS } from './drizzle-manifest.generated'

// Data rewrites invalidate every record derived from the touched table.
// Conservative for cascades and joins: reloading one extra kind is safe.
const kindsByTable: Record<string, readonly string[]> = {
  issues: [
    'issueProjection',
    'issueBrief',
    'issueDescription',
    'issueDep',
    'issueUserState',
    'issueGitState',
    'issuePanelTodo',
    'issuePanelArtifact',
    'issuePanelDeferred',
    'issuePanelState',
    'session',
  ],
  issue_deps: ['issueDep'],
  issue_labels: ['issueProjection'],
  issue_user_state: ['issueUserState'],
  issue_git_states: ['issueGitState'],
  issue_panel_todos: ['issuePanelTodo'],
  issue_panel_artifacts: ['issuePanelArtifact'],
  issue_panel_deferred: ['issuePanelDeferred'],
  issue_panel_states: ['issuePanelState'],
  sessions: ['session', 'sessionUserState', 'message'],
  session_user_state: ['sessionUserState'],
  snoozes: ['sessionUserState'],
  messages: ['message'],
  podium_events: ['session'],
  subscriptions: ['subscription'],
  pending_interactions: ['pendingInteraction'],
  machines: ['machine', 'machineAccess'],
  cloud_machines: ['cloudMachine'],
  users: ['machineAccess', 'sessionUserState'],
  grants: ['machineAccess'],
  repos: ['repo', 'checkout', 'session'],
  repo_prefixes: ['repo', 'session'],
  checkouts: ['checkout'],
  user_layout: ['userLayout'],
  pins: ['pin'],
  tab_order: ['tabOrder'],
  user_preferences: ['userPreferences'],
  meta: ['instancePreferences', 'machine'],
  // The settings blob moved here with the meta split (POD-7013).
  workspace_meta: ['instancePreferences'],
  agent_profiles: ['agentProfile'],
  notices: ['inboxNotice'],
  concertmaster_entries: ['concertmasterEntry'],
  memory_facts: ['memoryFact'],
  effects: ['effect'],
  automations: ['automation'],
  automation_runs: ['automationRun'],
  workflows: ['workflow'],
  workflow_revisions: ['workflow', 'workflowRevision', 'workflowRun'],
  workflow_bindings: ['workflowBinding'],
  workflow_runs: ['workflowRun'],
  workflow_run_steps: ['workflowRun'],
  conversation_identities: ['conversation'],
  conversation_segments: ['conversation'],
  conversations: ['conversation'],
}

/**
 * Migrations that rewrite a record-bearing table and change NO record value, each
 * with the reason. One entry per migration, never a rule over a statement form: a
 * later migration of the same shape is checked like any other until it is listed
 * here with its own reason. A listed migration that does not exist fails the test.
 */
const NO_RECORD_CHANGE: Readonly<Record<string, string>> = {
  '20261228222819_sandbox-saves':
    'creates sandbox_saves, which no record reads, and adds cloud_machines columns without a backfill ' +
    '(POD-9333): the record shows savedAt, saveProblem, deleteAt and returning only when they are set ' +
    '(cloud-machine-row.ts), so no existing record changes',
  '20261228213140_agent-branches':
    'creates agent_branches, which no record reads, and adds nullable issues.subtask_sandbox without ' +
    'a backfill (POD-9345): the issue projection shows subtaskSandbox only when it is set ' +
    '(issue-storage.ts), so no existing record changes',
  '20261228233359_sandbox-capacity':
    'adds nullable request and queue fields without a backfill (POD-9353). The cloudMachine record omits capacityWait while unset.',
  '20261228180747_cloud-sandboxes':
    'adds nullable cloud_machines.made_for_issue_id and provider, purpose with its default, and nullable ' +
    'issues.cloud_place_json, all without a backfill (POD-9344): the issue projection shows ' +
    'cloudPlace only when it is set (issue-storage.ts), and no cloud machine was ever made ' +
    'before this migration (the hosted service has no control plane), so no record changes',
  '20261223080320_segment-history-read':
    'adds nullable conversation_segments.history_read_bytes with no backfill (POD-9204); of a ' +
    'segment the conversation record reads only podium_id (record-sources.ts), so no existing ' +
    'record value changes',
  '20261222132316_session-history-problem':
    'adds nullable sessions.history_problem with no backfill (POD-9195): every existing session ' +
    'has no history problem before and after, and the records that carry it omit it while unset, ' +
    'so no existing record value changes',
  '20261218084957_chat-history-state':
    'adds nullable sessions.history_state with no backfill (POD-9060): every existing session ' +
    'has no history state before and after, and the session, message and sessionUserState ' +
    'records omit it while unset, so no existing record value changes',
  '20261218061620_chat-items':
    'creates chat_items, which builds no synced record, and adds sessions.has_transcript with ' +
    'default 0 (POD-9053); the session, message and sessionUserState records exclude that ' +
    'column (record-sources.ts: its own flag source), so no existing record value changes',
  '20261216001555_effect-scope-confirmed':
    'adds effects.scope_confirmed with default 0 and no backfill (POD-8338); the effect record ' +
    '(effectRecordOf) does not carry the confirmation, so every existing record value is unchanged',
  '20261212171026_live-owner-fence':
    'moves the private live-holder.v1 mark from workspace_meta onto sync_feed (POD-8469); ' +
    'instancePreferences reads only the settings key, and no synced record reads the lock row',
  '20261214114210_cloud-machines':
    'rebuilds machines with every row and column unchanged to widen the credential constraint ' +
    '(POD-8516), then creates an empty cloud_machines table; existing machine and machineAccess ' +
    'values are unchanged, and there are no existing cloudMachine records to invalidate',
  '20261211134313_workspace-update-keys':
    'moves the update checkpoint and the fleet channel from meta to workspace_meta under ' +
    "'local', values unchanged (POD-8192); the machine and machineAccess records read the same " +
    'channel and targets after it as before (workspace-update-keys.test.ts: "reads the same ' +
    'fleet channel and targets after the move as before it")',
  '20261210155835_saved-readings':
    'moves the terminal activity out of sessions (columns the session record never carried, ' +
    'record-sources.ts) into session_activity, which no record reads (POD-8050); the offers it ' +
    'marks seen are exactly those a later input made stale, which the session record already ' +
    'read as absent (records.ts), and asks_user is recomputed to the value it had ' +
    '(migrations/saved-readings.test.ts)',
  '20261209223408_effect-machine-id':
    'adds nullable effects.machine_id and its partial index without a backfill (POD-8015); ' +
    'effectRecordOf carries machineId and reads the command input only when it is set, so an ' +
    'existing effect builds the same record',
  '20261210022150_found-conversation-reports':
    'adds conversations.report_epoch (default 0) and machines.conversation_scan_diagnostics ' +
    '(null) without a backfill (POD-8013); the conversation record leaves report_epoch out and ' +
    'the machine and machineAccess records leave the diagnostics out (record-sources.ts)',
  '20261210135954_effects-decided-by':
    'adds nullable effects.decided_by without a backfill; effectRecordOf does not carry it, so ' +
    'no effect record changes',
  '20261210163328_add-issue-worktree-pending':
    'adds nullable issues.worktree_pending_since without a backfill (POD-8068); the issue ' +
    'projection shows worktreePending only when it is set (issue-storage.ts), and no other ' +
    'record reads it',
  '20261210192607_session-start-waits-on':
    'adds nullable sessions.start_waits_on and start_run_json without a backfill; the session ' +
    'record shows startWaitsOn only when it is set (records.ts) and reads no start_run_json, and ' +
    'the message and session user state records read neither',
  '20261210202724_add-pending-conversation-move':
    'adds nullable sessions.pending_conversation_move_json without a backfill; no record reads ' +
    'it (session-columns.ts: a request and machine column, never in the object)',
  '20261211011920_session-move-record':
    'creates machine_moves, which no record reads, and adds nullable sessions.adopt_move_id ' +
    'without a backfill; no record reads that column either',
  '20261209142014_machine-harness-descriptors':
    'adds nullable machines.harness_descriptors without a backfill (POD-8005): the served ' +
    'descriptors, which the machine record and the machineAccess record both leave out ' +
    '(record-sources.ts, MACHINE_ROW_READS), so no record value changes',
  '20261209084628_daemon-log-level-setting':
    'adds machines.log_level_json and log_level_revision outside the synced machine record; ' +
    'existing record values are unchanged and the setting has its own revision',

  '20261204191821_session-stopping':
    'adds nullable sessions.stopping_json and its partial index without a backfill (POD-7880); ' +
    'an existing session has no stopping value before or after the migration, so no record changes',
  '20261204074941_runtime-board-fast-forward':
    'moves an internal projection cursor and writes its private workspace_meta receipt; ' +
    'neither value is part of instancePreferences or any other synced record',
  '20261117054120_session-launch-posture':
    'adds nullable observed_mode and launch_posture_json columns without a backfill; ' +
    'existing sessions still project neither optional value, and no stored record value changes',
  '20261117220206_session-asks-user':
    'materializes the offer/checkpoint asking predicate in sessions.asks_user; ' +
    'the session record does not include this query-only flag (session-asks-user.test.ts ' +
    'checks its backfill and maintenance against the live predicate)',
  '20261118101144_workspace-column':
    "adds the workspace_id partition column and renames the sync tables' tenant_id; " +
    'the column is part of no record value or wire payload (POD-7012), and capture ' +
    'keys are held by their own manifest test (POD-7021)',
  '20261118101227_workspace-meta-split':
    'moves the workspace keys from meta to workspace_meta; the instance preferences ' +
    'blob is moved unchanged and the fleet keys the machine record reads stay in meta ' +
    '(workspace-meta-split.test.ts: "builds the same instance preferences record after ' +
    'the split as before it", and its install-key and other-table cases)',
  '20261118101338_workspace-keys':
    'rebuilds every workspace table with keys that lead with workspace_id, copying every row, ' +
    'its rowid and every column unchanged; no record value or wire payload carries the ' +
    'workspace (POD-6959 design 2.6, "no kind generation bump"). workspace-keys.test.ts holds ' +
    'every row of every table equal before and after.',
  '20261202022625_session-asks-user-row-only':
    'recomputes the query-only sessions.asks_user flag from the session row alone (POD-7682); ' +
    'like 20261117220206_session-asks-user, no record value includes the flag ' +
    '(session-asks-user.test.ts checks the recomputed flag against the row)',
  '20261202222348_session-title-locked':
    'adds sessions.title_locked, default 0, without a backfill (POD-7671); the server-only ' +
    'lock against the prompt-title fallback is part of no record value or wire payload',
  '20261203142830_drop-server-terminal-proof':
    'drops sessions.activity_count and adds sessions.agent_state_live (default 0, no backfill), ' +
    'neither of which the session record reads (record-sources.ts left activity_count out ' +
    'and leaves agent_state_live out), and ' +
    'drops the terminal candidates and the checkpoint copy (POD-7757). The session record read ' +
    'the copy only for "bound", which it now reads from the lease row\'s provider session id: ' +
    'the migration keeps that column, and every saved checkpoint that named a provider session ' +
    'had written it there, so no record value changes',
  '20261203174726_session-activity-report':
    'adds sessions.last_human_input_at, sessions.active and sessions.busy (defaults null, 0, 0, ' +
    "no backfill): the daemon's last activity report (POD-7679), which the session record does " +
    'not read (record-sources.ts leaves them out with the other activity columns)',
  '20261204004821_message-context':
    'adds messages.context, messages.context_at and messages.focus_json without a backfill ' +
    '(POD-7777): what the server types to the agent in front of a message, and the sender ' +
    'focus it is composed from. The message record does not carry them (messageRecordOf), ' +
    'and record-sources.ts leaves them out of the message capture',
  '20261204024613_member-access-removal-state':
    'adds users.removed_at without a backfill (POD-7850): the retained removal state the ' +
    'access follow-ups read. The records that read users (machineAccess, sessionUserState) ' +
    'read only its role and disabled_at, so no record value changes',
}

/**
 * Migrations that DO change records and bump those kinds, but rewrite a table that also feeds
 * other kinds whose values they leave unchanged. Each entry names the migration and the exact
 * kinds it may leave unbumped, with the reason; any other kind the rewrite reaches is still
 * required. A kind listed here that the audit would not ask for fails the test.
 */
const UNCHANGED_KINDS: Readonly<Record<string, { kinds: readonly string[]; reason: string }>> = {
  '20261210081013_remove-chat-bridge': {
    kinds: ['instancePreferences', 'machine'],
    reason:
      "removes the retired chat keys from the 'settings' blob in meta and workspace_meta and " +
      "bumps userPreferences. The machine record reads only meta's fleet, server-move and " +
      'update keys, never settings; instancePreferences parses notifications with a schema that ' +
      'already drops those keys (normalizeSettings), so its value is the same before and after',
  },
  '20261210142708_remove-headless-sessions': {
    kinds: [
      'issueBrief',
      'issueDep',
      'issueDescription',
      'issueGitState',
      'issuePanelArtifact',
      'issuePanelDeferred',
      'issuePanelState',
      'issuePanelTodo',
      'issueUserState',
    ],
    reason:
      'clears issues.coordinator_session_id and started_by_session where they named a removed ' +
      'session, and bumps issueProjection, the one issue record that carries them ' +
      '(issue-storage.ts, collection-sql.ts); the other issue records read neither column',
  },
  '20261229230251_session-final-values': {
    kinds: ['message', 'sessionUserState'],
    reason:
      'writes the new final values of sessions and recomputes the query-only asks_user (POD-9451), ' +
      'and bumps session, the one record that carries them; the message and session user state ' +
      'records read neither',
  },
  '20261210224952_remove-epic-integration': {
    kinds: ['session'],
    reason:
      "deletes podium_events of kind 'issue.integration' and bumps effect. The session record " +
      "reads only 'session.runtime' events (RUNTIME_EVENT_LOG_KIND in record-sources.ts)",
  },
}

// Released migrations are immutable. Each exception names a later corrective
// migration whose bumps must cover the original rewrite; it is not a claim that
// the original migration changed no published record.
const LATER_GENERATION_BUMPS: Readonly<Record<string, string>> = {
  '20261123165931_remove-draft-sync-engine': '20261123222422_reload-session-kinds-after-draft-sync',
}

/**
 * Migrations that change records of kinds whose SCHEMA changed in the same build. A kind's token
 * holds its schema (`kindTokens`), so every device loads the kind again without a generation bump.
 */
const RELOADED_BY_SCHEMA: Readonly<Record<string, { kinds: readonly string[]; field: string }>> = {
  '20261231105727_last-sent-at': { kinds: ['issueUserState'], field: 'lastSentAt' },
}

/** Operational additions are audited without exempting any record-bearing rewrite. */
const OPERATIONAL_ONLY = {
  '20261204180212_member-window-presence': {
    tables: ['member_window_presence'],
    reason: 'adds only database-clock window leases outside the synced data (POD-7342)',
  },
} as const

function missingBumps(sql: string): string[] {
  const statements = sql.replace(/--[^\n]*/g, '').split(';')
  const rewritten = new Set<string>()
  const bumped = new Set<string>()
  for (const statement of statements) {
    for (const match of statement.matchAll(
      /\b(?:UPDATE|DELETE\s+FROM|INSERT(?:\s+OR\s+\w+)?\s+INTO|ALTER\s+TABLE|DROP\s+TABLE|CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|RENAME\s+TO)\s+[`"]?(\w+)[`"]?/gi,
    )) {
      for (const kind of kindsByTable[match[1]!] ?? []) rewritten.add(kind)
    }
    if (
      /\b(?:INTO|UPDATE)\s+[`"]?sync_kind\b/i.test(statement) &&
      /generation\s*[`"]?\s*(?:=|\))/i.test(statement)
    ) {
      for (const match of statement.matchAll(/'([A-Za-z]+)'/g)) bumped.add(match[1]!)
    }
  }
  return [...rewritten].filter((kind) => !bumped.has(kind)).sort()
}

describe('synced data migration generations', () => {
  it('housekeeping jobs changes no synced record generation', () => {
    const migration = DRIZZLE_MIGRATIONS.find((m) => m.name.endsWith('_housekeeping-jobs'))
    expect(migration).toBeDefined()
    // Install jobs and private occurrence receipts only: no model values change.
    expect(missingBumps(migration!.sql)).toEqual([])
    expect(migration!.sql).not.toMatch(
      /(?:UPDATE|INSERT INTO|DELETE FROM)\s+[`"]?(?:sessions|issues|messages)\b/i,
    )
  })
  const foundation = DRIZZLE_MIGRATIONS.findIndex((m) => m.name.endsWith('_sync-kind-generations'))

  it('operational-only migrations have no record source, capture or generation bump', () => {
    const sources = new Set(Object.values(RECORD_SOURCES).flat().map(sourceTableName))
    for (const [name, audit] of Object.entries(OPERATIONAL_ONLY)) {
      const migration = DRIZZLE_MIGRATIONS.find((m) => m.name === name)
      expect(migration, audit.reason).toBeDefined()
      expect(missingBumps(migration?.sql ?? ''), name).toEqual([])
      expect(migration?.sql).not.toMatch(/\bsync_(?:kind|capture)\b/)
      for (const table of audit.tables) {
        expect(migration?.sql).toContain(table)
        expect(sources.has(table), table).toBe(false)
      }
    }
  })

  it('every later model rewrite invalidates the affected record kinds', () => {
    expect(foundation).toBeGreaterThan(0)
    for (const migration of DRIZZLE_MIGRATIONS.slice(foundation + 1)) {
      if (NO_RECORD_CHANGE[migration.name]) continue
      const repair = DRIZZLE_MIGRATIONS.find(
        (candidate) => candidate.name === LATER_GENERATION_BUMPS[migration.name],
      )
      const unchanged = new Set([
        ...(UNCHANGED_KINDS[migration.name]?.kinds ?? []),
        ...(RELOADED_BY_SCHEMA[migration.name]?.kinds ?? []),
      ])
      expect(
        missingBumps(`${migration.sql}\n${repair?.sql ?? ''}`).filter(
          (kind) => !unchanged.has(kind),
        ),
        migration.name,
      ).toEqual([])
    }
  })

  it('lists as unchanged only kinds the rewrite reaches and does not bump', () => {
    for (const [name, entry] of Object.entries(UNCHANGED_KINDS)) {
      const migration = DRIZZLE_MIGRATIONS.find((m) => m.name === name)
      expect(migration, name).toBeDefined()
      expect(NO_RECORD_CHANGE[name], name).toBeUndefined()
      const missing = missingBumps(migration?.sql ?? '')
      for (const kind of entry.kinds) expect(missing, `${name}: ${kind}`).toContain(kind)
    }
  })

  it('requires each released rewrite repair to exist later and cover every affected kind', () => {
    for (const [name, repairName] of Object.entries(LATER_GENERATION_BUMPS)) {
      const originalIndex = DRIZZLE_MIGRATIONS.findIndex((m) => m.name === name)
      const repairIndex = DRIZZLE_MIGRATIONS.findIndex((m) => m.name === repairName)
      expect(originalIndex, name).toBeGreaterThan(foundation)
      expect(repairIndex, repairName).toBeGreaterThan(originalIndex)
      expect(NO_RECORD_CHANGE[name], name).toBeUndefined()
      const originalSql = DRIZZLE_MIGRATIONS[originalIndex]?.sql ?? ''
      const repairSql = DRIZZLE_MIGRATIONS[repairIndex]?.sql ?? ''
      expect(missingBumps(originalSql), name).not.toEqual([])
      expect(missingBumps(`${originalSql}\n${repairSql}`), repairName).toEqual([])
      expect(
        missingBumps(`${originalSql}\n${repairSql.replace("'sessionUserState'", "'unused'")}`),
      ).toContain('sessionUserState')
    }
  })

  it('keeps the released draft-sync removal unchanged', () => {
    const removal = DRIZZLE_MIGRATIONS.find((m) => m.name.endsWith('_remove-draft-sync-engine'))
    expect(removal?.sql).toBe('ALTER TABLE `sessions` DROP COLUMN `draft_sync_engine`;')
  })

  it('lists only migrations that exist and do rewrite a record-bearing table', () => {
    for (const name of Object.keys(NO_RECORD_CHANGE)) {
      const migration = DRIZZLE_MIGRATIONS.find((m) => m.name === name)
      expect(migration, name).toBeDefined()
      // An entry for a migration the audit would pass anyway is dead weight.
      expect(missingBumps(migration?.sql ?? ''), name).not.toEqual([])
    }
  })

  it('the later repair reloads every workspace without replaying the applied draft-sync removal', () => {
    const removal = DRIZZLE_MIGRATIONS.find((m) => m.name.endsWith('_remove-draft-sync-engine'))
    const migration = DRIZZLE_MIGRATIONS.find((m) =>
      m.name.endsWith('_reload-session-kinds-after-draft-sync'),
    )
    if (!removal || !migration) throw new Error('draft sync removal or reload migration is missing')
    const db = openDatabase(':memory:')
    try {
      db.exec(`
        CREATE TABLE sessions (workspace_id TEXT, id TEXT, title TEXT, draft_sync_engine INTEGER);
        CREATE TABLE sync_feed (workspace_id TEXT PRIMARY KEY);
        CREATE TABLE sync_kind (
          workspace_id TEXT, kind TEXT, generation INTEGER,
          PRIMARY KEY (workspace_id, kind)
        );
        INSERT INTO sessions VALUES ('ws_a', 's1', 'kept', 1), ('ws_b', 's1', 'also kept', 0);
        INSERT INTO sync_feed VALUES ('ws_a'), ('ws_b'), ('ws_empty');
        INSERT INTO sync_kind VALUES
          ('ws_a', 'session', 7), ('ws_a', 'message', 3),
          ('ws_a', 'sessionUserState', 4), ('ws_a', 'pin', 8);
      `)
      // The old migration has already run when an installed database upgrades.
      db.exec(removal.sql)
      db.exec(migration.sql)
      expect(db.prepare('SELECT * FROM sessions ORDER BY workspace_id').all()).toEqual([
        { workspace_id: 'ws_a', id: 's1', title: 'kept' },
        { workspace_id: 'ws_b', id: 's1', title: 'also kept' },
      ])
      expect(db.prepare('SELECT * FROM sync_kind ORDER BY workspace_id, kind').all()).toEqual([
        { workspace_id: 'ws_a', kind: 'message', generation: 4 },
        { workspace_id: 'ws_a', kind: 'pin', generation: 8 },
        { workspace_id: 'ws_a', kind: 'session', generation: 8 },
        { workspace_id: 'ws_a', kind: 'sessionUserState', generation: 5 },
        { workspace_id: 'ws_b', kind: 'message', generation: 1 },
        { workspace_id: 'ws_b', kind: 'session', generation: 1 },
        { workspace_id: 'ws_b', kind: 'sessionUserState', generation: 1 },
        { workspace_id: 'ws_empty', kind: 'message', generation: 1 },
        { workspace_id: 'ws_empty', kind: 'session', generation: 1 },
        { workspace_id: 'ws_empty', kind: 'sessionUserState', generation: 1 },
      ])
    } finally {
      db.close()
    }
  })

  it('refuses a model rewrite whose generation bump is missing', () => {
    const transition = DRIZZLE_MIGRATIONS.find((m) =>
      m.name.endsWith('_sync-without-boot-reconcile'),
    )!
    expect(missingBumps(transition.sql.replace("('session', 1)", "('unused', 1)"))).toContain(
      'session',
    )
    expect(missingBumps("UPDATE pending_interactions SET status = 'expired';")).toEqual([
      'pendingInteraction',
    ])
  })
})
it('covers every registered record kind', () => {
  expect([...new Set(Object.values(kindsByTable).flat())].sort()).toEqual(
    [...serverRecordBuilders().kinds()].sort(),
  )
})
