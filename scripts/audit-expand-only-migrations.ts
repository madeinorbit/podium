#!/usr/bin/env bun
/**
 * THE EXPAND-ONLY GATE for schema migrations.
 *
 *   bun run audit:expand-only            # the gate — exit 1 on any finding
 *   bun run audit:expand-only --json
 *   bun run audit:expand-only --probe    # prove every check can say YES
 *
 * WHY THIS EXISTS
 *
 * Podium's migrations are forward-only, and that is the right choice: a forward
 * migration that drops a column or coalesces rows CANNOT be inverted, because the
 * data is gone. A `down` that appears to work is a false comfort.
 *
 * What replaces it is discipline: additive changes ship in release N, and the
 * destructive contract step ships no earlier than N+1. Then rolling back one
 * release needs no down migration at all, because the older binary simply ignores
 * columns it does not know. That turns rollback into a plain binary swap, which
 * is the property the whole update story leans on.
 *
 * Discipline that nothing checks is a preference. This is the check.
 *
 * TWO CHAINS (POD-7691): the server's (`apps/server/src/migrations/drizzle`) and the daemon
 * database's (`apps/daemon/src/db/drizzle`). Each keeps its own exemption lists: an entry
 * names one file of one chain, and the daemon chain starts with none. For the daemon this is
 * also what keeps the server's POD-1621 hazard out of it: a table rebuild landing out of order
 * can drop a column, the daemon has no repair registry, so a rebuild there fails this gate
 * until someone admits it as a reviewed contract step. `--probe` plants a violation in each
 * chain, so a chain the scan stopped reading cannot pass.
 *
 * THE SCHEMA WINDOW (POD-8484, apps/server/src/migrations/schema-window.ts). Two consecutive
 * builds share one database during a rolling deploy, and the previous build is what a rollback
 * starts. The server's chains (SQLite and Postgres, not the daemon's) are also held to the
 * window's rules, for every migration from {@link WINDOW_RULES_FROM} on:
 *
 * - an admitted contract step carries the line `-- podium:contract` and raises the schema floor
 *   with the statement `schemaFloorRaise` writes, to a level no higher than this build's
 *   `SCHEMA_LEVEL` and no lower than an earlier contract step's; the floor is written nowhere
 *   else;
 * - DATA MIGRATIONS: an INSERT, UPDATE or DELETE on a table the migration did not create rewrites
 *   rows the previous build still reads and writes. It is a contract step (option a), or the
 *   rewrite runs as a job after the deploy (option b): the migration then carries
 *   `-- podium:backfill-job`, schedules the job (an INSERT INTO jobs) and touches no other rows.
 *   A job row needs no mark (an older runner skips kinds it does not know), and a reviewed
 *   exception that writes no row old code writes (a new key, say) is listed in the chain's
 *   {@link MigrationChain.dmlExemptions} with its reason.
 *
 * `--probe` plants each window violation too, and a well-formed contract step, backfill and
 * trigger that must pass.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import removedChatStorage from '../apps/server/src/migrations/drizzle/20261210081013_remove-chat-bridge/upgrade-fixture.json'
import removedDeliveryStorage from '../apps/server/src/migrations/drizzle/20261210094252_remove-shipper/upgrade-fixture.json'
import {
  BACKFILL_JOB_MARK,
  CONTRACT_MARK,
  SCHEMA_FLOOR_TABLE,
  SCHEMA_LEVEL,
  schemaFloorRaise,
} from '../apps/server/src/migrations/schema-window'

const ROOT = join(import.meta.dirname, '..')

export type DestructiveDdlKind =
  | 'drop-table'
  | 'drop-column'
  | 'rename'
  | 'table-rebuild'
  | 'not-null-without-default'

export interface DestructiveDdlFinding {
  statement: string
  kind: DestructiveDdlKind
}

/** What the schema window's rules find (POD-8484); see the header. */
export type WindowFindingKind =
  | 'contract-without-mark'
  | 'contract-without-floor'
  | 'floor-above-level'
  | 'floor-lowered'
  | 'floor-outside-contract'
  | 'dml-without-marker'
  | 'backfill-without-job'

export interface WindowFinding {
  statement: string
  kind: WindowFindingKind
}

export interface MigrationFinding {
  where: string
  statement: string
  kind: DestructiveDdlKind | WindowFindingKind
}

/**
 * These are frozen migrations written before this gate existed. The allowlist
 * contains sites, not explanations the gate would need to parse: each comment
 * is a one-line justification for the reviewer who eventually removes it.
 */
export const HISTORICAL_ALLOWLIST = new Set<string>([
  // Pre-gate SQLite table rebuilds for the per-user state keying migration.
  'apps/server/src/migrations/drizzle/20260730104951_per-user-state-keying/migration.sql',
  // Pre-gate state-family backfill followed by destructive column drops.
  'apps/server/src/migrations/drizzle/20260730201523_per-user-state-family/migration.sql',
  // Pre-gate removal of the retired sync-feed table.
  'apps/server/src/migrations/drizzle/20260731225445_drop-dead-sync-feed/migration.sql',
  // Pre-gate message lifecycle table rebuild.
  'apps/server/src/migrations/drizzle/20260717150407_message-lifecycle-834/migration.sql',
  // Pre-gate proposed-lane issue table rebuild.
  'apps/server/src/migrations/drizzle/20260718123614_proposed-lane-brief/migration.sql',
  // Pre-gate session stop metadata table rebuild.
  'apps/server/src/migrations/drizzle/20260718124039_session-stop-metadata/migration.sql',
  // Pre-gate first-admin user migration table rebuild.
  'apps/server/src/migrations/drizzle/20260730173834_user-accounts-first-admin/migration.sql',
  // Pre-gate feed identity singleton table rebuild.
  'apps/server/src/migrations/drizzle/20260731221009_feed-identity-singleton/migration.sql',
  // Pre-gate inbox attribution table rebuild.
  'apps/server/src/migrations/drizzle/20260801022516_inbox-attribution-delegation/migration.sql',
  // Pre-gate local-machine-defaults table rebuilds.
  'apps/server/src/migrations/drizzle/20260802035017_drop-local-machine-defaults/migration.sql',
  // Pre-gate session attribution table rebuild.
  'apps/server/src/migrations/drizzle/20260803030000_session-attribution-pair/migration.sql',
])

/**
 * CONTRACT STEPS a person decided to ship, each with its reason. Unlike the
 * historical allowlist this names the exact finding admitted — its kind, table
 * and optional column — so anything ELSE destructive in the same file still fails
 * the gate. It is not a policy change: each entry is one reviewed decision.
 */
export interface ApprovedContractStep {
  reason: string
  admits: ReadonlyArray<{ kind: DestructiveDdlKind; table: string; column?: string }>
}

export const APPROVED_CONTRACT_STEPS = new Map<string, ApprovedContractStep>([
  [
    'apps/server/src/migrations/drizzle/20260812145728_superagent-thread-backend-and-queue/migration.sql',
    {
      reason:
        'POD-7196 historical review: copies every queued input into the thread-backed queue and rebuilds its primary key and thread-order index',
      admits: [{ kind: 'table-rebuild', table: 'superagent_queued_inputs' }],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20260812175034_shipping-durable-model/migration.sql',
    {
      reason:
        'POD-7196 historical review: copies every issue into the rebuilt table to admit the shipping and verifying stages required by the durable shipping model',
      admits: [{ kind: 'table-rebuild', table: 'issues' }],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20260814023533_shipping-train-authority/migration.sql',
    {
      reason:
        'POD-7196 historical review: copies shipping attempts, orders and train members into tables carrying train-authority constraints after releasing the previous train generation',
      admits: [
        { kind: 'table-rebuild', table: 'ship_attempts' },
        { kind: 'table-rebuild', table: 'ship_orders' },
        { kind: 'table-rebuild', table: 'ship_train_members' },
      ],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20260814032110_shipping-train-proof-authority/migration.sql',
    {
      reason:
        'POD-7196 historical review: rebuilds copied delivery receipts and train manifests with immutable proof and execution-location authority',
      admits: [
        { kind: 'table-rebuild', table: 'delivery_receipts' },
        { kind: 'table-rebuild', table: 'ship_train_manifests' },
      ],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20260814032524_interactions-superseded/migration.sql',
    {
      reason:
        'POD-7196 historical review: copies all pending interactions while widening the status CHECK to admit superseded',
      admits: [{ kind: 'table-rebuild', table: 'pending_interactions' }],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20261217105129_workspace-importing-suspension/migration.sql',
    {
      reason:
        "POD-9039: copies every suspension row while widening the kind CHECK to admit 'importing'; the build before reads unknown kinds as none, so the window holds",
      admits: [{ kind: 'table-rebuild', table: 'workspace_suspensions' }],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20260826195939_supervisor-machine-presence/migration.sql',
    {
      reason:
        'POD-7196 historical review: backfills service assignments from recorded machine components, then removes the obsolete supervised flag',
      admits: [{ kind: 'drop-column', table: 'machines', column: 'supervised' }],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20260911082826_retire-the-solo-user/migration.sql',
    {
      reason:
        'POD-7196 historical review: rewrites every solo-user reference to the installation-minted member id and copies all rows into tables without the retired literal owner defaults',
      admits: [
        { kind: 'table-rebuild', table: 'automation_runs' },
        { kind: 'table-rebuild', table: 'automations' },
        { kind: 'table-rebuild', table: 'execution_profiles' },
        { kind: 'table-rebuild', table: 'issues' },
        { kind: 'table-rebuild', table: 'sessions' },
        { kind: 'table-rebuild', table: 'superagent_messages' },
        { kind: 'table-rebuild', table: 'superagent_pending_turns' },
        { kind: 'table-rebuild', table: 'superagent_queued_inputs' },
        { kind: 'table-rebuild', table: 'superagent_threads' },
        { kind: 'table-rebuild', table: 'workflow_bindings' },
        { kind: 'table-rebuild', table: 'workflow_runs' },
        { kind: 'table-rebuild', table: 'workflows' },
      ],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20260917212210_machine-custody-grant-edges/migration.sql',
    {
      reason:
        'POD-7196 historical review: copies recorded machine ownership into use and custody grant edges and grant audiences before dropping owner_user_id',
      admits: [{ kind: 'drop-column', table: 'machines', column: 'owner_user_id' }],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20261025170514_remove-task-colors/migration.sql',
    {
      reason:
        'POD-7196 historical review: removes the retired task color field and rotates the feed epoch so replicas discard cached color payloads',
      admits: [{ kind: 'drop-column', table: 'issues', column: 'color' }],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20261109003141_issue-pins-as-pin-records/migration.sql',
    {
      reason:
        'POD-7196 historical review: copies every issue pin and its original timestamp into pins before removing the redundant pinned_at marker',
      admits: [{ kind: 'drop-column', table: 'issue_user_state', column: 'pinned_at' }],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20261111133104_identity-import-retirement/migration.sql',
    {
      reason:
        'POD-7196 historical review: drops local invite and credential tables only after the local identity import hook has carried their authority into the identity store',
      admits: [
        { kind: 'drop-table', table: 'member_invites' },
        { kind: 'drop-table', table: 'user_credentials' },
      ],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20260929145432_drop-legacy-message-status/migration.sql',
    {
      // POD-4787 (user decision, 2026-09-29): drop the legacy `messages.status`
      // mirror now rather than a release later. The one-release rollback it was
      // kept for does not exist: a database newer than the code refuses to open
      // (apps/daemon/src/convergence.ts), so rolling back across this schema
      // change is refused by design either way.
      reason: 'rollback across a schema change is refused by design (convergence.ts)',
      admits: [{ kind: 'table-rebuild', table: 'messages' }],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20260929210737_accepted-delivery-status/migration.sql',
    {
      // POD-4885: the delivery-status CHECK admits `accepted`. SQLite cannot
      // widen a CHECK in place, so the table is rebuilt; every column and index
      // is copied as it was and one nullable column (`delivery_held`) is added.
      // An expand in substance: nothing is dropped, renamed or narrowed.
      // Flagged for the coordinator's review with the lane's landing.
      reason: 'widens the messages.delivery_status CHECK, which SQLite can only do by a rebuild',
      admits: [{ kind: 'table-rebuild', table: 'messages' }],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20261014173354_issue-types-and-labels/migration.sql',
    {
      // POD-6106 (user decision D2/D3, flight deck v6, 2026-10-14): issue types
      // narrow to task | phase | decision, and labels get their own table. The
      // `issues` CHECK can only change by a rebuild (it also gains `phase`), and
      // `issue_labels` changes its primary key to (issue_id, label_id). Every old
      // label string and every retired type that names a label is carried over
      // as a label link; nothing is lost. Rollback across a schema change is
      // refused by design (convergence.ts).
      reason: 'narrows the issues.type CHECK and re-keys issue_labels onto the labels table',
      admits: [
        { kind: 'table-rebuild', table: 'issue_labels' },
        { kind: 'table-rebuild', table: 'issues' },
      ],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20261014200524_fold-design-notes-into-brief/migration.sql',
    {
      // POD-6101 (user decision D8, flight deck v6, 2026-10-14): issues keep
      // description, brief and acceptance. `design` and `notes` are appended to
      // `brief` under a heading by the same migration before they are dropped,
      // so no text is lost. Rollback across a schema change is refused by
      // design (convergence.ts).
      reason: 'folds issues.design and issues.notes into issues.brief, then drops them',
      admits: [
        { kind: 'drop-column', table: 'issues', column: 'design' },
        { kind: 'drop-column', table: 'issues', column: 'notes' },
      ],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20261015030733_workflow-agent-profiles/migration.sql',
    {
      // POD-6114 (follow-up to POD-6107, flight deck D3/D4, 2026-10-14): the
      // workflows feature moved onto agent profiles, so `execution_profiles`
      // and its two id columns have no reader or writer left. 0 profiles, 0
      // run steps and 0 sessions named one on the operator's instance when
      // this was written; a run step's reference is carried over to
      // `agent_profile_id` first. Rollback across a schema change is refused
      // by design (convergence.ts).
      reason: 'retires execution profiles, which agent profiles replaced',
      admits: [
        { kind: 'drop-table', table: 'execution_profiles' },
        { kind: 'drop-column', table: 'workflow_run_steps', column: 'execution_profile_id' },
        { kind: 'drop-column', table: 'workflow_run_steps', column: 'execution_profile_json' },
        { kind: 'drop-column', table: 'sessions', column: 'execution_profile_id' },
      ],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20261015052941_fixed-dependency-types/migration.sql',
    {
      // POD-6100 (user decision D7, 2026-10-14): dependency types become a fixed
      // list with a CHECK on `issue_deps.type`, and the copy folds the older
      // spellings (`blocks` -> `blocked-by`, …) onto it. SQLite can only add a
      // CHECK by a rebuild. An older binary would write the retired `blocks`
      // default, but a database newer than the code refuses to open
      // (apps/daemon/src/convergence.ts), so that rollback is refused by design.
      reason: 'adds the issue_deps.type CHECK (D7), which SQLite can only do by a rebuild',
      admits: [{ kind: 'table-rebuild', table: 'issue_deps' }],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20261110205811_issue-panel-records/migration.sql',
    {
      reason:
        'POD-6253 authorized panel records (POD-6778): validate and copy panel items and state fields into issue_panel_* before dropping their old columns and the migration-only validation table',
      admits: [
        // The CHECK helper has finished validating the source JSON before this drop.
        { kind: 'drop-table', table: '__panel_migration_validation' },
        // Backfilled into issue_panel_states.text and issue_panel_states.updated_at.
        { kind: 'drop-column', table: 'issues', column: 'activity_notes' },
        { kind: 'drop-column', table: 'issues', column: 'notes_updated_at' },
        // Backfilled into issue_panel_todos, issue_panel_artifacts and issue_panel_deferred.
        { kind: 'drop-column', table: 'issues', column: 'panel' },
      ],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20261111124333_sync-log-only/migration.sql',
    {
      reason:
        'POD-6253 authorized removing the redundant change_latest copy (POD-6771): bootstrap reads canonical model tables and changes retains the replay log',
      admits: [{ kind: 'drop-table', table: 'change_latest' }],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20261111141656_tenant-sync-feed/migration.sql',
    {
      reason:
        'POD-6253 authorized preserving re-keys for tenant numbering; all rows, generations and cursor bounds survive (POD-6775)',
      admits: [
        { kind: 'table-rebuild', table: 'changes' },
        { kind: 'table-rebuild', table: 'sync_kind' },
      ],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20261118101144_workspace-column/migration.sql',
    {
      // POD-7012 (POD-6959 design 2.6, migration M1): the sync tables' tenant column
      // is the workspace column, renamed in place; no reader of the old name is left.
      reason: 'renames the sync tables tenant_id to workspace_id (POD-7012, design 2.6)',
      admits: [
        { kind: 'rename', table: 'changes', column: 'tenant_id' },
        { kind: 'rename', table: 'sync_feed', column: 'tenant_id' },
        { kind: 'rename', table: 'sync_kind', column: 'tenant_id' },
      ],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20261118101338_workspace-keys/migration.sql',
    {
      // POD-7024 (POD-6959 design 2.2, 2.3, 2.6, migration M2): every workspace table
      // is rebuilt so its keys, uniques and indexes lead with workspace_id; every row,
      // rowid and column is copied (workspace-keys.test.ts holds them equal), and the
      // legacy feed_identity singleton is dropped (design 2.1). An older binary cannot
      // open a newer database (convergence.ts), so that rollback is refused by design.
      reason: 'leads every key of a workspace table with workspace_id (POD-7024, design 2.6)',
      admits: [
        { kind: 'table-rebuild', table: 'issue_text_revisions' },
        { kind: 'table-rebuild', table: 'labels' },
        { kind: 'table-rebuild', table: 'lock_waiters' },
        { kind: 'table-rebuild', table: 'podium_events' },
        { kind: 'table-rebuild', table: 'settings_audit_events' },
        { kind: 'table-rebuild', table: 'superagent_messages' },
        { kind: 'table-rebuild', table: 'workflow_events' },
        { kind: 'table-rebuild', table: 'workflow_revisions' },
        { kind: 'table-rebuild', table: 'workflow_run_steps' },
        { kind: 'table-rebuild', table: 'account_machine_sends' },
        { kind: 'table-rebuild', table: 'accounts' },
        { kind: 'table-rebuild', table: 'agent_profiles' },
        { kind: 'table-rebuild', table: 'approval_requests' },
        { kind: 'table-rebuild', table: 'artifact_uploads' },
        { kind: 'table-rebuild', table: 'automation_runs' },
        { kind: 'table-rebuild', table: 'automations' },
        { kind: 'table-rebuild', table: 'carried_sign_ins' },
        { kind: 'table-rebuild', table: 'checkout_lost' },
        { kind: 'table-rebuild', table: 'checkout_reach' },
        { kind: 'table-rebuild', table: 'checkouts' },
        { kind: 'table-rebuild', table: 'client_sessions' },
        { kind: 'table-rebuild', table: 'conversation_identities' },
        { kind: 'table-rebuild', table: 'conversation_segment_incarnations' },
        { kind: 'table-rebuild', table: 'conversation_segments' },
        { kind: 'table-rebuild', table: 'conversations' },
        { kind: 'table-rebuild', table: 'delivery_receipts' },
        { kind: 'table-rebuild', table: 'effects' },
        { kind: 'table-rebuild', table: 'grant_audiences' },
        { kind: 'table-rebuild', table: 'grants' },
        { kind: 'table-rebuild', table: 'issue_comments' },
        { kind: 'table-rebuild', table: 'issue_deps' },
        { kind: 'table-rebuild', table: 'issue_git_states' },
        { kind: 'table-rebuild', table: 'issue_labels' },
        { kind: 'table-rebuild', table: 'issue_message_user_state' },
        { kind: 'table-rebuild', table: 'issue_messages' },
        { kind: 'table-rebuild', table: 'issue_panel_artifacts' },
        { kind: 'table-rebuild', table: 'issue_panel_deferred' },
        { kind: 'table-rebuild', table: 'issue_panel_states' },
        { kind: 'table-rebuild', table: 'issue_panel_todos' },
        { kind: 'table-rebuild', table: 'issue_ref_letters' },
        { kind: 'table-rebuild', table: 'issue_user_state' },
        { kind: 'table-rebuild', table: 'issues' },
        { kind: 'table-rebuild', table: 'locks' },
        { kind: 'table-rebuild', table: 'machines' },
        { kind: 'table-rebuild', table: 'maintenance_commands' },
        { kind: 'table-rebuild', table: 'message_reads' },
        { kind: 'table-rebuild', table: 'message_wake_cooldowns' },
        { kind: 'table-rebuild', table: 'messages' },
        { kind: 'table-rebuild', table: 'messaging_issue_topics' },
        { kind: 'table-rebuild', table: 'messaging_session_attachments' },
        { kind: 'table-rebuild', table: 'native_login_opt_ins' },
        { kind: 'table-rebuild', table: 'native_login_transfers' },
        { kind: 'table-rebuild', table: 'notification_facts' },
        { kind: 'table-rebuild', table: 'offers' },
        { kind: 'table-rebuild', table: 'operations' },
        { kind: 'table-rebuild', table: 'pending_interactions' },
        { kind: 'table-rebuild', table: 'pending_uploads' },
        { kind: 'table-rebuild', table: 'pins' },
        { kind: 'table-rebuild', table: 'queued_messages' },
        { kind: 'table-rebuild', table: 'quota_windows' },
        { kind: 'table-rebuild', table: 'recap_watermarks' },
        { kind: 'table-rebuild', table: 'repo_draft_seq' },
        { kind: 'table-rebuild', table: 'repo_prefixes' },
        { kind: 'table-rebuild', table: 'repos' },
        { kind: 'table-rebuild', table: 'root_integration_receipts' },
        { kind: 'table-rebuild', table: 'runtime_event_checkpoints' },
        { kind: 'table-rebuild', table: 'runtime_event_projection_cursors' },
        { kind: 'table-rebuild', table: 'session_drafts' },
        { kind: 'table-rebuild', table: 'session_observation_checkpoints' },
        { kind: 'table-rebuild', table: 'session_observation_rebinds' },
        { kind: 'table-rebuild', table: 'session_terminal_candidates' },
        { kind: 'table-rebuild', table: 'session_user_state' },
        { kind: 'table-rebuild', table: 'sessions' },
        { kind: 'table-rebuild', table: 'ship_attempts' },
        { kind: 'table-rebuild', table: 'ship_effect_envelopes' },
        { kind: 'table-rebuild', table: 'ship_evidence' },
        { kind: 'table-rebuild', table: 'ship_holds' },
        { kind: 'table-rebuild', table: 'ship_lane_revisions' },
        { kind: 'table-rebuild', table: 'ship_order_stack_edges' },
        { kind: 'table-rebuild', table: 'ship_orders' },
        { kind: 'table-rebuild', table: 'ship_recovery_revision' },
        { kind: 'table-rebuild', table: 'ship_recovery_work' },
        { kind: 'table-rebuild', table: 'ship_repair_candidates' },
        { kind: 'table-rebuild', table: 'ship_steps' },
        { kind: 'table-rebuild', table: 'ship_train_active_claims' },
        { kind: 'table-rebuild', table: 'ship_train_manifests' },
        { kind: 'table-rebuild', table: 'ship_train_members' },
        { kind: 'table-rebuild', table: 'snoozes' },
        { kind: 'table-rebuild', table: 'steward_state' },
        { kind: 'table-rebuild', table: 'subscription_deliveries' },
        { kind: 'table-rebuild', table: 'subscriptions' },
        { kind: 'table-rebuild', table: 'superagent_pending_turns' },
        { kind: 'table-rebuild', table: 'superagent_queued_inputs' },
        { kind: 'table-rebuild', table: 'superagent_threads' },
        { kind: 'table-rebuild', table: 'tab_order' },
        { kind: 'table-rebuild', table: 'telegram_chat_bindings' },
        { kind: 'table-rebuild', table: 'transcript_costs' },
        { kind: 'table-rebuild', table: 'upstream_outbox' },
        { kind: 'table-rebuild', table: 'user_dock_shell' },
        { kind: 'table-rebuild', table: 'user_layout' },
        { kind: 'table-rebuild', table: 'user_preferences' },
        { kind: 'table-rebuild', table: 'user_read_position' },
        { kind: 'table-rebuild', table: 'users' },
        { kind: 'table-rebuild', table: 'workflow_bindings' },
        { kind: 'table-rebuild', table: 'workflow_runs' },
        { kind: 'table-rebuild', table: 'workflows' },
        { kind: 'table-rebuild', table: 'applied_mutations' },
        { kind: 'table-rebuild', table: 'sync_feed' },
        { kind: 'drop-table', table: 'feed_identity' },
      ],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20261123165931_remove-draft-sync-engine/migration.sql',
    {
      reason:
        'Operator-approved 2026-12-02 (POD-7697): removes the retired composer/CLI prompt sync switch, live since 2026-11-24; 20261123222422_reload-session-kinds-after-draft-sync reloads the session-derived records that carried it',
      admits: [{ kind: 'drop-column', table: 'sessions', column: 'draft_sync_engine' }],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20261203142830_drop-server-terminal-proof/migration.sql',
    {
      reason:
        "POD-7757 (daemon-decided hibernation, part 3): the server keeps no terminal proof and no copy of the daemon's observation checkpoint; the daemon decides parking from its own database (POD-7681), and no server code reads or writes either since this release; the sessions' activity count goes with them, the proof having been its only reader",
      admits: [
        { kind: 'drop-table', table: 'session_terminal_candidates' },
        {
          kind: 'drop-column',
          table: 'session_observation_checkpoints',
          column: 'checkpoint_json',
        },
        { kind: 'drop-column', table: 'sessions', column: 'activity_count' },
      ],
    },
  ],
  [
    'apps/server/src/migrations/drizzle/20261204033226_session-last-active-stored-once/migration.sql',
    {
      reason:
        'POD-7678 (session record write rate, design decided in POD-7368): the session keeps one last-active time; the daemon reports it at most once a gap, so the published copy and its next-publication time are gone with the publish step, and no server code reads or writes either since this release; the same migration makes client apps reload the session-derived records',
      admits: [
        { kind: 'drop-column', table: 'sessions', column: 'published_last_active_at' },
        { kind: 'drop-column', table: 'sessions', column: 'last_active_publish_after' },
      ],
    },
  ],
])

APPROVED_CONTRACT_STEPS.set(
  'apps/server/src/migrations/drizzle/20261205162356_remove-superagent/migration.sql',
  {
    reason:
      'Operator decision 2026-12-05 (POD-7964): removes the feature and its unused read cursor; normalizes old sender labels before narrowing the message CHECK. Shared sessions, history, automations, concertmaster and direct attachments remain, with an upgrade test from released 0.4.0.',
    admits: [
      { kind: 'table-rebuild', table: 'messages' },
      { kind: 'drop-table', table: 'messaging_issue_topics' },
      { kind: 'drop-table', table: 'superagent_messages' },
      { kind: 'drop-table', table: 'superagent_pending_turns' },
      { kind: 'drop-table', table: 'superagent_queued_inputs' },
      { kind: 'drop-table', table: 'superagent_threads' },
      { kind: 'drop-table', table: 'user_read_position' },
    ],
  },
)

APPROVED_CONTRACT_STEPS.set(
  'apps/server/src/migrations/drizzle/20261210081013_remove-chat-bridge/migration.sql',
  {
    reason:
      'Operator decision 2026-12-10 (POD-8233): removes the retired integration and its stored credentials, routing and queued work. The upgrade test preserves unrelated workspace data.',
    admits: Object.keys(removedChatStorage.tables).map((table) => ({
      kind: 'drop-table' as const,
      table,
    })),
  },
)

APPROVED_CONTRACT_STEPS.set(
  'apps/server/src/migrations/drizzle/20261210094252_remove-shipper/migration.sql',
  {
    reason:
      'Operator decision 2026-12-10 (POD-8250): removes the retired delivery feature, its preferences, queued work and data. Old custody stages return to review; ordinary issue landing and its recorded SHA remain. The upgrade test seeds every retired table and preserves unrelated workspace data.',
    admits: [
      { kind: 'table-rebuild', table: 'issues' },
      ...Object.keys(removedDeliveryStorage.tables).map((table) => ({
        kind: 'drop-table' as const,
        table,
      })),
    ],
  },
)

APPROVED_CONTRACT_STEPS.set(
  'apps/server/src/migrations/drizzle/20261210140239_placement-removal-failed/migration.sql',
  {
    reason:
      'POD-8075 (brief: "removal-failed is a CHECK change: a NEW migration that rebuilds the CHECK on SQLite"): widens the credential_placements.state CHECK by `removal-failed`, which SQLite can only do by a rebuild; every row and the pending index are kept, two nullable/defaulted columns are added. An expand in substance.',
    admits: [{ kind: 'table-rebuild', table: 'credential_placements' }],
  },
)

APPROVED_CONTRACT_STEPS.set(
  'apps/server/src/migrations/drizzle/20261210142708_remove-headless-sessions/migration.sql',
  {
    reason:
      'Operator decision 2026-12-10 (POD-8253): removes the internal tool-less session path after its sole caller was removed. Workspace-qualified cleanup removes retired rows and linked work before dropping the flag; the populated upgrade preserves ordinary driver-selected sessions and cross-workspace ID twins.',
    admits: [{ kind: 'drop-column', table: 'sessions', column: 'headless' }],
  },
)

APPROVED_CONTRACT_STEPS.set(
  'apps/server/src/migrations/drizzle/20261210155835_saved-readings/migration.sql',
  {
    reason:
      'POD-8050 (saved readings, design "Records and realtime" POD-7368, operator rule: no legacy paths): a session\'s terminal activity moves to session_activity in the same migration, which copies every value; no server code reads or writes the sessions columns since this release, and the counts had no reader since POD-7679. Whether a session asks the user moves to offers.input_seen_at, filled from the last input before the drop',
    admits: [
      { kind: 'drop-column', table: 'sessions', column: 'last_output_at' },
      { kind: 'drop-column', table: 'sessions', column: 'last_input_at' },
      { kind: 'drop-column', table: 'sessions', column: 'last_human_input_at' },
      { kind: 'drop-column', table: 'sessions', column: 'active' },
      { kind: 'drop-column', table: 'sessions', column: 'busy' },
      { kind: 'drop-column', table: 'sessions', column: 'input_count' },
      { kind: 'drop-column', table: 'sessions', column: 'output_count' },
    ],
  },
)

APPROVED_CONTRACT_STEPS.set(
  'apps/server/src/migrations/drizzle/20261210184035_drop-queued-retract-request/migration.sql',
  {
    reason:
      "Coordinator decision 2026-12-10 (POD-6951, for POD-8062): a queued message's withdraw is the machine command session.retract, so the row no longer stores a pending retract request; no code reads or writes the column since this release. The message ledger's own retract column stays.",
    admits: [{ kind: 'drop-column', table: 'queued_messages', column: 'retract_requested_at' }],
  },
)

APPROVED_CONTRACT_STEPS.set(
  'apps/server/src/migrations/drizzle/20261210224952_remove-epic-integration/migration.sql',
  {
    reason:
      "Operator decision 2026-12-10 (POD-8264): removes epic integration and its immutable root receipts, with the retired command's effects, events and queued writes. The per-issue merge action and landed SHA remain; the upgrade test preserves issues, comments and merge records in two workspaces.",
    admits: [{ kind: 'drop-table', table: 'root_integration_receipts' }],
  },
)

APPROVED_CONTRACT_STEPS.set(
  'apps/server/src/migrations/drizzle/20261211125242_chatgpt-listen-command/migration.sql',
  {
    reason:
      'POD-8189 brief (design point 7, coordinator POD-6951): a ChatGPT sign-in listener is the machine command `chatgpt.listen`, whose id is derived from the attempt id, so the attempt no longer stores the listener the old request returned; no code reads or writes the two columns since this release. A waiting attempt keeps working: a paste completes it, and its listener read as stopped.',
    admits: [
      { kind: 'drop-column', table: 'chatgpt_sign_in_attempts', column: 'listener_machine_id' },
      { kind: 'drop-column', table: 'chatgpt_sign_in_attempts', column: 'listener_id' },
    ],
  },
)

APPROVED_CONTRACT_STEPS.set(
  'apps/server/src/migrations/drizzle/20261204203116_housekeeping-jobs/migration.sql',
  {
    reason:
      'Coordinator assignment 2026-12-11 (POD-6951, for POD-8291): housekeeping runs as workspace background jobs on the jobs table, and the fenced maintenance surface that leased and fenced its commands (apps/server/src/modules/maintenance, the janitor worker) was deleted with them. No code reads or writes the lease table or the fencing token since; the maintenance command rows themselves stay.',
    admits: [
      { kind: 'drop-table', table: 'maintenance_leases' },
      { kind: 'drop-column', table: 'maintenance_commands', column: 'fencing_token' },
    ],
  },
)

APPROVED_CONTRACT_STEPS.set(
  'apps/server/src/migrations/drizzle/20261210040855_chat-upload-move/migration.sql',
  {
    reason:
      "Coordinator assignment 2026-12-11 (POD-6951, for POD-8291): the rebuild only adds a CHECK on the new nullable `move` column (NULL, 'claiming' or 'releasing'), which SQLite cannot add in place. Every column and row is copied; existing rows hold NULL, which the check accepts, so the rebuild widens nothing away.",
    admits: [{ kind: 'table-rebuild', table: 'pending_uploads' }],
  },
)

APPROVED_CONTRACT_STEPS.set(
  'apps/server/src/migrations/drizzle/20261210131106_command-file-parts/migration.sql',
  {
    reason:
      'Coordinator assignment 2026-12-11 (POD-6951, for POD-8291): the rebuild relaxes `sha256` from NOT NULL to nullable for a file sent in parts, which SQLite cannot do in place. Every column and row is copied, and a writer that still sets sha256 is unaffected.',
    admits: [{ kind: 'table-rebuild', table: 'machine_command_files' }],
  },
)

APPROVED_CONTRACT_STEPS.set(
  'apps/server/src/migrations/drizzle/20261212154427_settings-audit-platform-retention/migration.sql',
  {
    reason:
      'Coordinator historical review 2026-12-14 (POD-6951, for POD-8860): POD-8457 widens actor_kind to admit the platform actor. Every column and row is copied unchanged; the old writer remains valid. This pre-window migration is already applied and its SQL stays frozen.',
    admits: [{ kind: 'table-rebuild', table: 'settings_audit_events' }],
  },
)

APPROVED_CONTRACT_STEPS.set(
  'apps/server/src/migrations/drizzle/20261214114210_cloud-machines/migration.sql',
  {
    reason:
      "POD-8516 (design record docs/design/cloud-machines.md 5.1, approved by POD-7368): the CHECK machines_credential_material gains the credential kind 'pending' for a cloud machine created before its daemon enrolled, which SQLite can only do by a rebuild. Every column and row is copied with its rowid; every existing row satisfies the wider check, and the build before this one writes only the kinds it already had.",
    admits: [{ kind: 'table-rebuild', table: 'machines' }],
  },
)

/** The daemon chain's contract steps (POD-7685), each one reviewed decision like the server's. */
export const DAEMON_APPROVED_CONTRACT_STEPS = new Map<string, ApprovedContractStep>([
  [
    'apps/daemon/src/db/drizzle/20261202200600_machine-reports/migration.sql',
    {
      reason:
        'POD-7725 (machine reports, brief: "numbers that are never used twice, a migration"): rebuilds the daemon\'s reports table with AUTOINCREMENT so a report number is never reused after the table empties; every row is copied with its number, and an older daemon refuses the newer database anyway',
      admits: [{ kind: 'table-rebuild', table: 'reports' }],
    },
  ],
])

/** The findings an approved contract step does not admit. Each admission is
 *  spent once, so a second rebuild of the same table (or a second drop of the
 *  same column) still fails. */
export function unadmitted(
  path: string,
  findings: DestructiveDdlFinding[],
  steps: ReadonlyMap<string, ApprovedContractStep> = APPROVED_CONTRACT_STEPS,
): DestructiveDdlFinding[] {
  const admits = [...(steps.get(path)?.admits ?? [])]
  return findings.filter((finding) => {
    const at = admits.findIndex(
      (admit) => admit.kind === finding.kind && admitMatches(admit, finding.statement),
    )
    if (at < 0) return true
    admits.splice(at, 1)
    return false
  })
}

function admitMatches(
  admit: { kind: DestructiveDdlKind; table: string; column?: string },
  statement: string,
): boolean {
  const q = '[`"]?'
  if (admit.kind === 'table-rebuild')
    return new RegExp(`\\bCREATE\\s+TABLE\\s+${q}__new_${admit.table}${q}\\s*\\(`, 'i').test(
      statement,
    )
  if (admit.kind === 'drop-table')
    return new RegExp(
      `\\bDROP\\s+TABLE\\s+(IF\\s+EXISTS\\s+)?${q}${admit.table}${q}\\s*(;|$)`,
      'i',
    ).test(statement)
  if (admit.kind === 'rename' && admit.column)
    return new RegExp(
      `\\bALTER\\s+TABLE\\s+${q}${admit.table}${q}\\s+RENAME\\s+COLUMN\\s+${q}${admit.column}${q}\\s+TO\\b`,
      'i',
    ).test(statement)
  if (admit.kind === 'drop-column' && admit.column)
    return new RegExp(
      `\\bALTER\\s+TABLE\\s+${q}${admit.table}${q}\\s+DROP\\s+COLUMN\\s+${q}${admit.column}(?!\\w)`,
      'i',
    ).test(statement)
  return false
}

interface StatementSpan {
  start: number
  end: number
  original: string
  clean: string
}

/**
 * Replace comments, SQL string literals and Postgres dollar-quoted bodies with whitespace
 * before matching.
 * Newlines are preserved for readable output and semicolons are blanked inside
 * comments/literals so they cannot manufacture statement boundaries.
 */
export function stripCommentsAndStringLiterals(sql: string): string {
  let state: 'normal' | 'line-comment' | 'block-comment' | 'string' | 'dollar' = 'normal'
  let dollarTag = ''
  let out = ''

  for (let index = 0; index < sql.length; index++) {
    const char = sql[index]
    const next = sql[index + 1]

    if (state === 'line-comment') {
      if (char === '\n') {
        out += '\n'
        state = 'normal'
      } else {
        out += ' '
      }
      continue
    }

    if (state === 'block-comment') {
      if (char === '*' && next === '/') {
        out += '  '
        index++
        state = 'normal'
      } else {
        out += char === '\n' ? '\n' : ' '
      }
      continue
    }

    if (state === 'dollar') {
      if (sql.startsWith(dollarTag, index)) {
        out += ' '.repeat(dollarTag.length)
        index += dollarTag.length - 1
        state = 'normal'
      } else {
        out += char === '\n' ? '\n' : ' '
      }
      continue
    }

    if (state === 'string') {
      if (char === "'" && next === "'") {
        out += '  '
        index++
      } else if (char === "'") {
        out += ' '
        state = 'normal'
      } else {
        out += char === '\n' ? '\n' : ' '
      }
      continue
    }

    if (char === '-' && next === '-') {
      out += '  '
      index++
      state = 'line-comment'
    } else if (char === '/' && next === '*') {
      out += '  '
      index++
      state = 'block-comment'
    } else if (char === "'") {
      out += ' '
      state = 'string'
    } else if (char === '$' && /^\$[A-Za-z_]*\$/.test(sql.slice(index, index + 64))) {
      // A Postgres dollar-quoted body (`$$ … $$`, `$fn$ … $fn$`): a function's text, not
      // statements of the migration.
      dollarTag = (sql.slice(index).match(/^\$[A-Za-z_]*\$/) as RegExpMatchArray)[0]
      out += ' '.repeat(dollarTag.length)
      index += dollarTag.length - 1
      state = 'dollar'
    } else {
      out += char
    }
  }

  return out
}

function splitStatements(sql: string, clean: string): StatementSpan[] {
  const spans: StatementSpan[] = []
  let start = 0

  const add = (end: number) => {
    const original = sql.slice(start, end).trim()
    const statementClean = clean.slice(start, end).trim()
    if (statementClean !== '') {
      spans.push({ start, end, original, clean: statementClean })
    }
  }

  for (let index = 0; index < clean.length; index++) {
    if (clean[index] !== ';') continue
    add(index + 1)
    start = index + 1
  }
  add(sql.length)

  return spans
}

const IDENTIFIER = '(?:`[^`]+`|"[^"]+"|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_$]*)'

function unquoteIdentifier(identifier: string): string {
  if (
    (identifier.startsWith('`') && identifier.endsWith('`')) ||
    (identifier.startsWith('"') && identifier.endsWith('"')) ||
    (identifier.startsWith('[') && identifier.endsWith(']'))
  ) {
    return identifier.slice(1, -1)
  }
  return identifier
}

function identifierAfter(statement: string, expression: RegExp): string | null {
  return statement.match(expression)?.[1] ?? null
}

interface RebuildFinding {
  start: number
  covered: Set<number>
  finding: DestructiveDdlFinding
}

function findTableRebuilds(sql: string, spans: StatementSpan[]): RebuildFinding[] {
  const rebuilds: RebuildFinding[] = []
  const createRe = new RegExp(
    `\\bCREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENTIFIER})`,
    'i',
  )
  const insertRe = new RegExp(`\\bINSERT\\s+INTO\\s+(${IDENTIFIER})`, 'i')
  const dropRe = new RegExp(`\\bDROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(${IDENTIFIER})`, 'i')
  const renameRe = new RegExp(
    `\\bALTER\\s+TABLE\\s+(${IDENTIFIER})\\s+RENAME\\s+TO\\s+(${IDENTIFIER})`,
    'i',
  )

  for (const [createIndex, createSpan] of spans.entries()) {
    const newTableToken = identifierAfter(createSpan.clean, createRe)
    if (newTableToken === null) continue

    const newTable = unquoteIdentifier(newTableToken)
    if (!newTable.toLowerCase().startsWith('__new_')) continue
    const oldTable = newTable.slice('__new_'.length)

    const insertIndex = spans.findIndex(
      (span, index) =>
        index > createIndex &&
        unquoteIdentifier(identifierAfter(span.clean, insertRe) ?? '').toLowerCase() ===
          newTable.toLowerCase(),
    )
    const dropIndex = spans.findIndex(
      (span, index) =>
        index > createIndex &&
        unquoteIdentifier(identifierAfter(span.clean, dropRe) ?? '').toLowerCase() ===
          oldTable.toLowerCase(),
    )
    const renameIndex = spans.findIndex((span, index) => {
      if (index <= createIndex) return false
      const match = span.clean.match(renameRe)
      const renamedFrom = match?.[1]
      const renamedTo = match?.[2]
      return (
        renamedFrom !== undefined &&
        renamedTo !== undefined &&
        unquoteIdentifier(renamedFrom).toLowerCase() === newTable.toLowerCase() &&
        unquoteIdentifier(renamedTo).toLowerCase() === oldTable.toLowerCase()
      )
    })

    if (insertIndex < 0 || dropIndex < 0 || renameIndex < 0) continue
    const covered = new Set([createIndex, insertIndex, dropIndex, renameIndex])
    const renameSpan = spans[renameIndex]
    if (renameSpan === undefined) continue
    rebuilds.push({
      start: createSpan.start,
      covered,
      finding: {
        kind: 'table-rebuild',
        statement: sql.slice(createSpan.start, renameSpan.end).trim(),
      },
    })
  }

  return rebuilds
}

/** Find destructive DDL in one migration's SQL text. */
export function findDestructiveDdl(sql: string): DestructiveDdlFinding[] {
  // This order is load-bearing: prose and string contents must be gone before
  // any detector runs, or a comment can create a false finding and teach the
  // next migration author to add an allowlist entry for prose.
  const clean = stripCommentsAndStringLiterals(sql)
  const spans = splitStatements(sql, clean)
  const rebuilds = findTableRebuilds(sql, spans)
  const covered = new Set<number>(rebuilds.flatMap((rebuild) => [...rebuild.covered]))
  const findings: Array<{ start: number; finding: DestructiveDdlFinding }> = rebuilds.map(
    ({ start, finding }) => ({ start, finding }),
  )

  const dropTableRe = /\bDROP\s+TABLE\b/i
  const dropColumnRe = /\bALTER\s+TABLE\b[\s\S]*?\bDROP\s+COLUMN\b/i
  const renameRe = /\bALTER\s+TABLE\b[\s\S]*?\bRENAME\b/i
  const addNotNullRe = /\bALTER\s+TABLE\b[\s\S]*?\bADD(?:\s+COLUMN)?\b[\s\S]*?\bNOT\s+NULL\b/i
  const defaultRe = /\bDEFAULT\b/i
  // CHECK predicates can contain IS NOT NULL without constraining the column.
  const columnConstraints = (statement: string): string => {
    let depth = 0
    return [...statement]
      .map((char) => {
        if (char === '(') {
          depth++
          return ' '
        }
        if (char === ')') {
          depth--
          return ' '
        }
        return depth > 0 ? ' ' : char
      })
      .join('')
  }

  for (const [index, span] of spans.entries()) {
    if (covered.has(index)) continue

    let kind: DestructiveDdlKind | null = null
    if (dropTableRe.test(span.clean)) {
      kind = 'drop-table'
    } else if (dropColumnRe.test(span.clean)) {
      kind = 'drop-column'
    } else if (renameRe.test(span.clean)) {
      kind = 'rename'
    } else if (
      addNotNullRe.test(columnConstraints(span.clean)) &&
      !defaultRe.test(columnConstraints(span.clean))
    ) {
      kind = 'not-null-without-default'
    }

    if (kind !== null)
      findings.push({ start: span.start, finding: { kind, statement: span.original } })
  }

  findings.sort((left, right) => left.start - right.start)
  return findings.map(({ finding }) => finding)
}

/**
 * The first migration the schema window's rules hold (POD-8484): the one that made the floor.
 * Older migrations predate the rule and are not read for it.
 */
export const WINDOW_RULES_FROM = '20261212192806'

/** The tables a data migration may write without a mark (see the header). */
const DML_FREE_TABLES: ReadonlySet<string> = new Set(['jobs'])

/** A reviewed data migration that writes no row old code writes, with the tables it writes. */
export interface DmlExemption {
  reason: string
  tables: readonly string[]
  /** Exact frozen statement spans, comments included; each admission is consumed once. */
  statements?: readonly string[]
}

/** The 14-digit timestamp of a chain file's folder; `undefined` for any other path. */
function folderTimestamp(path: string): string | undefined {
  return /(?:^|\/)(\d{14})_[^/]+\/migration\.sql$/.exec(path)?.[1]
}

/** Whether the window's rules read `path`. */
export function underWindowRules(path: string): boolean {
  const stamp = folderTimestamp(path)
  return stamp !== undefined && stamp >= WINDOW_RULES_FROM
}

/** Whether `sql` holds `mark` as a line of its own. */
function hasMark(sql: string, mark: string): boolean {
  return sql.split('\n').some((line) => line.trim() === mark)
}

/** A statement's target table, lower case and unquoted, when it is DML. */
function dmlTarget(clean: string): string | undefined {
  const at = new RegExp(
    `^(?:WITH\\b[\\s\\S]*?\\b)?(?:INSERT(?:\\s+OR\\s+\\w+)?\\s+INTO|REPLACE\\s+INTO|UPDATE(?:\\s+OR\\s+\\w+)?|DELETE\\s+FROM)\\s+(?:ONLY\\s+)?(${IDENTIFIER})`,
    'i',
  ).exec(clean.trim())
  const name = at?.[1]
  return name === undefined ? undefined : unquoteIdentifier(name).toLowerCase()
}

/** The tables a migration creates, lower case. */
function createdTables(spans: readonly StatementSpan[]): Set<string> {
  const create = new RegExp(
    `^CREATE\\s+(?:VIRTUAL\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENTIFIER})`,
    'i',
  )
  const created = new Set<string>()
  for (const span of spans) {
    const name = create.exec(span.clean.trim())?.[1]
    if (name !== undefined) created.add(unquoteIdentifier(name).toLowerCase())
  }
  return created
}

/**
 * The statements outside SQLite trigger bodies: a trigger's `BEGIN … END` holds statements of
 * its own, split here at their semicolons, which are not the migration's.
 */
function outsideTriggers(spans: readonly StatementSpan[]): StatementSpan[] {
  const out: StatementSpan[] = []
  let inTrigger = false
  for (const span of spans) {
    const text = span.clean.trim()
    if (inTrigger) {
      // The body's own END, alone after its last statement's semicolon (a CASE … END ends
      // a statement, not the body).
      if (/^END\s*;?$/i.test(text)) inTrigger = false
      continue
    }
    if (/^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i.test(text)) {
      // SQLite's body is BEGIN … END; a Postgres trigger names a function and has none.
      inTrigger = /\bBEGIN\b/i.test(text)
      continue
    }
    out.push(span)
  }
  return out
}

/** The floor levels a migration's SQL raises to, from {@link schemaFloorRaise}'s statement. */
function floorRaises(spans: readonly StatementSpan[]): Array<{ level: number; statement: string }> {
  const raises: Array<{ level: number; statement: string }> = []
  for (const span of spans) {
    if (dmlTarget(span.clean) !== SCHEMA_FLOOR_TABLE) continue
    const level = /\bVALUES\s*\(\s*1\s*,\s*(\d+)\s*\)/i.exec(span.clean)?.[1]
    const normalized = span.clean.replace(/\s+/g, ' ').trim()
    const expected = level === undefined ? undefined : schemaFloorRaise(Number(level))
    raises.push({
      level: normalized === expected ? Number(level) : Number.NaN,
      statement: span.original,
    })
  }
  return raises
}

/**
 * The window's findings in one migration (see the header). `admittedContract`: the expand-only
 * gate admitted destructive DDL in it as a reviewed contract step. `floorSoFar`: the highest
 * floor an earlier migration of the chain raised to.
 */
export function windowFindings(
  sql: string,
  options: {
    admittedContract: boolean
    floorSoFar: number
    exemption?: DmlExemption
    level?: number
  },
): { findings: WindowFinding[]; floor: number | undefined } {
  const level = options.level ?? SCHEMA_LEVEL
  const clean = stripCommentsAndStringLiterals(sql)
  const spans = outsideTriggers(splitStatements(sql, clean))
  const contract = hasMark(sql, CONTRACT_MARK)
  const backfill = hasMark(sql, BACKFILL_JOB_MARK)
  const findings: WindowFinding[] = []
  const first = spans[0]?.original ?? sql.trim().split('\n')[0] ?? ''

  if (options.admittedContract && !contract) {
    findings.push({ kind: 'contract-without-mark', statement: first })
  }
  const raises = floorRaises(spans)
  let floor: number | undefined
  if (contract && raises.length === 0) {
    findings.push({ kind: 'contract-without-floor', statement: first })
  }
  for (const raise of raises) {
    if (!contract) {
      findings.push({ kind: 'floor-outside-contract', statement: raise.statement })
    } else if (!Number.isSafeInteger(raise.level)) {
      // Not schemaFloorRaise's text: it could lower the floor or write another row.
      findings.push({ kind: 'contract-without-floor', statement: raise.statement })
    } else if (raise.level > level) {
      findings.push({ kind: 'floor-above-level', statement: raise.statement })
    } else if (raise.level < options.floorSoFar) {
      findings.push({ kind: 'floor-lowered', statement: raise.statement })
    } else {
      floor = Math.max(floor ?? 0, raise.level)
    }
  }

  const created = createdTables(spans)
  const exempt = new Set(options.exemption?.tables.map((table) => table.toLowerCase()) ?? [])
  const statements = [...(options.exemption?.statements ?? [])]
  let schedulesJob = false
  for (const span of spans) {
    const target = dmlTarget(span.clean)
    if (target === undefined || target === SCHEMA_FLOOR_TABLE) continue
    if (DML_FREE_TABLES.has(target)) {
      schedulesJob = true
      continue
    }
    if (created.has(target) || exempt.has(target) || contract) continue
    const admitted = statements.findIndex((statement) => statement.trim() === span.original)
    if (admitted >= 0) {
      statements.splice(admitted, 1)
      continue
    }
    findings.push({ kind: 'dml-without-marker', statement: span.original })
  }
  if (backfill && !schedulesJob) findings.push({ kind: 'backfill-without-job', statement: first })
  return { findings, floor }
}

/** One migration chain the gate reads, with exemption lists of its own. */
export interface MigrationChain {
  readonly name: string
  /** The chain's drizzle folder, relative to the repository. */
  readonly root: string
  readonly historicalAllowlist: ReadonlySet<string>
  readonly approvedContractSteps: ReadonlyMap<string, ApprovedContractStep>
  /** Whether the schema window's rules hold it: the server's chains, not the daemon's. */
  readonly window: boolean
  /** Reviewed data migrations that write no row old code writes, by file. */
  readonly dmlExemptions: ReadonlyMap<string, DmlExemption>
}

export const CHAINS: readonly MigrationChain[] = [
  {
    name: 'server',
    root: 'apps/server/src/migrations/drizzle',
    historicalAllowlist: HISTORICAL_ALLOWLIST,
    approvedContractSteps: APPROVED_CONTRACT_STEPS,
    window: true,
    dmlExemptions: new Map([
      [
        'apps/server/src/migrations/drizzle/20261212195108_retire-unused-signing-key/migration.sql',
        {
          reason:
            'Coordinator historical review 2026-12-14 (POD-6951, for POD-8860): a339dc3a54 removed the unused live-grant endpoint and every key reader/writer before 8c25f89347 re-stamped this cleanup after the floor migration. Only this retired key is admitted; the already-applied SQL stays frozen.',
          tables: [],
          statements: [
            "-- Retire an install secret whose signing endpoint has been removed.\n-- reactions: none, because install secrets build no synced record.\nDELETE FROM server_secrets WHERE key = 'liveGrants.signingKeys';",
          ],
        },
      ],
      [
        'apps/server/src/migrations/drizzle/20261230235736_session-log-final-activity/migration.sql',
        {
          reason:
            'POD-9552: adds the last activity to session records the change log kept from before the final values. The build before this one has written the field into every record since it exists (level 1), so no row it writes is touched, and it reads the field already.',
          tables: ['changes'],
        },
      ],
      [
        'apps/server/src/migrations/drizzle/20261231001312_task-log-removed-stage/migration.sql',
        {
          reason:
            'POD-9552: moves task records the change log kept in the stages remove-shipper (20261210094252) took away to the stage it gave the tasks. No build since can write either stage, so no row the build before this one writes is touched.',
          tables: ['changes'],
        },
      ],
      [
        'apps/server/src/migrations/drizzle/20261231105727_last-sent-at/migration.sql',
        {
          reason:
            'POD-9612: fills the column the same migration adds, from stored messages. The build before this one neither reads nor writes that column; a row that holds only it reads there as no markers, which it is.',
          tables: ['issue_user_state'],
        },
      ],
    ]),
  },
  {
    // The server's Postgres chain (POD-6981): the baseline until it is frozen, then each change
    // under the SQLite migration's folder name. Its DDL differs from SQLite's (ALTER TABLE, no
    // rebuilds), so it is read on its own; its contract steps are listed one by one.
    name: 'postgres',
    root: 'apps/server/src/migrations/pg/drizzle',
    historicalAllowlist: new Set<string>(),
    approvedContractSteps: new Map(),
    window: true,
    dmlExemptions: new Map([
      [
        'apps/server/src/migrations/pg/drizzle/20261230235736_session-log-final-activity/migration.sql',
        {
          reason:
            'POD-9552: adds the last activity to session records the change log kept from before the final values. The build before this one has written the field into every record since it exists (level 1), so no row it writes is touched, and it reads the field already.',
          tables: ['changes'],
        },
      ],
      [
        'apps/server/src/migrations/pg/drizzle/20261231001312_task-log-removed-stage/migration.sql',
        {
          reason:
            'POD-9552: moves task records the change log kept in the stages remove-shipper (20261210094252) took away to the stage it gave the tasks. No build since can write either stage, so no row the build before this one writes is touched.',
          tables: ['changes'],
        },
      ],
      [
        'apps/server/src/migrations/pg/drizzle/20261231105727_last-sent-at/migration.sql',
        {
          reason:
            'POD-9612: fills the column the same migration adds, from stored messages. The build before this one neither reads nor writes that column; a row that holds only it reads there as no markers, which it is.',
          tables: ['issue_user_state'],
        },
      ],
    ]),
  },
  {
    // The daemon's own database (POD-7685). No historical exemptions; its contract steps are
    // listed one by one.
    name: 'daemon',
    root: 'apps/daemon/src/db/drizzle',
    historicalAllowlist: new Set<string>(),
    approvedContractSteps: DAEMON_APPROVED_CONTRACT_STEPS,
    // A daemon is not part of the window: an older one gets the update notice.
    window: false,
    dmlExemptions: new Map(),
  },
]

/** Every `migration.sql` under a chain's folder, repository-relative, sorted. */
export function migrationFiles(chain: MigrationChain): string[] {
  const root = join(ROOT, chain.root)
  const files: string[] = []
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.name === 'migration.sql') {
        files.push(relative(ROOT, full))
      }
    }
  }
  walk(root)
  return files.sort()
}

/**
 * The findings of one chain. `planted` adds files the scan reads as if they were on disk; the
 * probe uses it to put a violation into the chain without touching the tree.
 */
export function chainFindings(
  chain: MigrationChain,
  planted: ReadonlyArray<{ path: string; sql: string }> = [],
): MigrationFinding[] {
  const findings: MigrationFinding[] = []
  const files = [
    ...migrationFiles(chain).map((path) => ({
      path,
      sql: () => readFileSync(join(ROOT, path), 'utf8'),
    })),
    ...planted.map((file) => ({ path: file.path, sql: () => file.sql })),
  ]
  let floorSoFar = 0
  for (const file of files) {
    if (chain.historicalAllowlist.has(file.path)) continue
    const sql = file.sql()
    const destructive = findDestructiveDdl(sql)
    const open = unadmitted(file.path, destructive, chain.approvedContractSteps)
    for (const finding of open) findings.push({ where: file.path, ...finding })
    if (!chain.window || !underWindowRules(file.path)) continue
    const window = windowFindings(sql, {
      admittedContract: open.length < destructive.length,
      floorSoFar,
      ...(chain.dmlExemptions.has(file.path)
        ? { exemption: chain.dmlExemptions.get(file.path) as DmlExemption }
        : {}),
    })
    for (const finding of window.findings) findings.push({ where: file.path, ...finding })
    if (window.floor !== undefined) floorSoFar = Math.max(floorSoFar, window.floor)
  }
  return findings
}

export function runChecks(chains: readonly MigrationChain[] = CHAINS): MigrationFinding[] {
  return chains.flatMap((chain) => chainFindings(chain))
}

/**
 * The per-chain self-test: the chain's folder holds migrations, and a destructive migration
 * planted in it is reported. Without it, a chain dropped from {@link CHAINS} or a folder that
 * moved would read as a clean chain forever.
 */
export function chainProbeFailures(chains: readonly MigrationChain[] = CHAINS): string[] {
  return chains.flatMap((chain) => {
    const failures: string[] = []
    if (migrationFiles(chain).length === 0) {
      failures.push(`${chain.name}: no migration.sql found under ${chain.root}`)
    }
    const path = `${chain.root}/99991231235959_expand-only-probe/migration.sql`
    const found = chainFindings(chain, [{ path, sql: 'DROP TABLE probe_table;' }])
    if (!found.some((finding) => finding.where === path && finding.kind === 'drop-table')) {
      failures.push(`${chain.name}: a DROP TABLE planted in ${chain.root} was not reported`)
    }
    return failures
  })
}

/** Every detector gets its own planted violation. A missing check cannot hide
 * behind the clean historical tree and call itself a pass. */
export const PROBES: ReadonlyArray<{
  name: string
  sql: string
  expect: DestructiveDdlKind
}> = [
  { name: 'DROP TABLE', sql: 'DROP TABLE probe_table;', expect: 'drop-table' },
  {
    name: 'DROP COLUMN',
    sql: 'ALTER TABLE probe_table DROP COLUMN old_value;',
    expect: 'drop-column',
  },
  {
    name: 'RENAME',
    sql: 'ALTER TABLE probe_table RENAME COLUMN old_name TO new_name;',
    expect: 'rename',
  },
  {
    name: 'SQLite table rebuild',
    sql: `CREATE TABLE __new_probe_table (id text PRIMARY KEY);
INSERT INTO __new_probe_table SELECT id FROM probe_table;
DROP TABLE probe_table;
ALTER TABLE __new_probe_table RENAME TO probe_table;`,
    expect: 'table-rebuild',
  },
  {
    name: 'NOT NULL without a default',
    sql: 'ALTER TABLE probe_table ADD COLUMN required_value text NOT NULL;',
    expect: 'not-null-without-default',
  },
]

/**
 * THE WINDOW PROBES (POD-8484): each plants one migration into the server's SQLite chain, under
 * the window's rules, and names what the gate must say about it: one finding kind, or `null`
 * for a well-formed migration the gate must pass. `admits` makes the planted file an approved
 * contract step for the probe alone.
 */
export const WINDOW_PROBES: ReadonlyArray<{
  name: string
  sql: string
  expect: WindowFindingKind | null
  admits?: ApprovedContractStep['admits']
}> = [
  {
    name: 'DML rewrite without a marker',
    sql: "UPDATE issues SET stage = 'planning' WHERE stage = 'design';",
    expect: 'dml-without-marker',
  },
  {
    name: 'admitted contract step without -- podium:contract',
    sql: 'ALTER TABLE probe_table DROP COLUMN old_value;',
    admits: [{ kind: 'drop-column', table: 'probe_table', column: 'old_value' }],
    expect: 'contract-without-mark',
  },
  {
    name: '-- podium:contract without the floor raise',
    sql: `${CONTRACT_MARK}\nALTER TABLE probe_table DROP COLUMN old_value;`,
    admits: [{ kind: 'drop-column', table: 'probe_table', column: 'old_value' }],
    expect: 'contract-without-floor',
  },
  {
    name: 'a floor raised above this build',
    sql: `${CONTRACT_MARK}\n${schemaFloorRaise(SCHEMA_LEVEL + 1)}`,
    expect: 'floor-above-level',
  },
  {
    name: 'the floor written outside a contract step',
    sql: schemaFloorRaise(SCHEMA_LEVEL),
    expect: 'floor-outside-contract',
  },
  {
    name: '-- podium:backfill-job that schedules no job',
    sql: `${BACKFILL_JOB_MARK}\nUPDATE issues SET stage = 'planning' WHERE stage = 'design';`,
    expect: 'backfill-without-job',
  },
  {
    name: 'a well-formed contract step (passes)',
    sql: `${CONTRACT_MARK}\n${schemaFloorRaise(SCHEMA_LEVEL)}\n--> statement-breakpoint\nALTER TABLE probe_table DROP COLUMN old_value;\n--> statement-breakpoint\nUPDATE issues SET stage = 'planning' WHERE stage = 'design';`,
    admits: [{ kind: 'drop-column', table: 'probe_table', column: 'old_value' }],
    expect: null,
  },
  {
    name: 'a backfill scheduled as a job (passes)',
    sql: `${BACKFILL_JOB_MARK}\nINSERT INTO jobs (workspace_id, kind, job_key, lane, due_at, created_at, updated_at) SELECT workspace_id, 'probe.backfill', '', 'worker', 0, 0, 0 FROM sync_feed;`,
    expect: null,
  },
  {
    name: 'a new table, its seed rows and a trigger body (passes)',
    sql: `CREATE TABLE probe_new (id text PRIMARY KEY);
INSERT INTO probe_new SELECT id FROM issues;
CREATE TRIGGER probe_new_copy AFTER INSERT ON issues BEGIN
  INSERT INTO probe_new VALUES (NEW.id);
  UPDATE issues SET title = CASE WHEN title = '' THEN 'untitled' ELSE title END WHERE id = NEW.id;
END;`,
    expect: null,
  },
]

/** The planted path of a window probe: under the window's rules, after every real file. */
const WINDOW_PROBE_PATH =
  'apps/server/src/migrations/drizzle/99991231235959_window-probe/migration.sql'

/** What the gate says about one window probe, planted into the server chain. */
export function windowProbeKinds(probe: (typeof WINDOW_PROBES)[number]): string[] {
  const [server] = CHAINS as [MigrationChain]
  const chain: MigrationChain =
    probe.admits === undefined
      ? server
      : {
          ...server,
          approvedContractSteps: new Map([
            ...server.approvedContractSteps,
            [WINDOW_PROBE_PATH, { reason: 'window probe', admits: probe.admits }],
          ]),
        }
  return chainFindings(chain, [{ path: WINDOW_PROBE_PATH, sql: probe.sql }])
    .filter((finding) => finding.where === WINDOW_PROBE_PATH)
    .map((finding) => finding.kind)
}

/** A window probe's failure, or `undefined` when the gate said what it must. */
function windowProbeFailure(probe: (typeof WINDOW_PROBES)[number]): string | undefined {
  const kinds = windowProbeKinds(probe)
  const ok = probe.expect === null ? kinds.length === 0 : kinds.includes(probe.expect)
  return ok
    ? undefined
    : `${probe.name} → expected ${probe.expect ?? 'no finding'}, got [${kinds.join(', ')}]`
}

export function probeFailures(): string[] {
  return [
    ...PROBES.flatMap((probe) => {
      const findings = findDestructiveDdl(probe.sql)
      return findings.some((finding) => finding.kind === probe.expect)
        ? []
        : [`${probe.name} → expected ${probe.expect}, got [${findings.map((f) => f.kind)}]`]
    }),
    ...WINDOW_PROBES.flatMap((probe) => windowProbeFailure(probe) ?? []),
    ...chainProbeFailures(),
  ]
}

if (import.meta.main) {
  const args = new Set(process.argv.slice(2))

  if (args.has('--probe')) {
    const failures = probeFailures()
    for (const probe of PROBES) {
      const findings = findDestructiveDdl(probe.sql)
      const ok = findings.some((finding) => finding.kind === probe.expect)
      console.log(
        `${ok ? 'PASS' : 'FAIL'}  ${probe.name} → expected ${probe.expect}, got [${findings.map((f) => f.kind)}]`,
      )
    }
    for (const probe of WINDOW_PROBES) {
      const failure = windowProbeFailure(probe)
      console.log(
        `${failure === undefined ? 'PASS' : 'FAIL'}  window: ${probe.name} → expected ${probe.expect ?? 'no finding'}, got [${windowProbeKinds(probe).join(', ')}]`,
      )
    }
    for (const chain of CHAINS) {
      const failed = chainProbeFailures([chain])
      console.log(
        `${failed.length === 0 ? 'PASS' : 'FAIL'}  the ${chain.name} chain (${chain.root}) is scanned: a planted DROP TABLE is reported`,
      )
      for (const failure of failed) console.log(`      ${failure}`)
    }

    const clean = runChecks()
    if (clean.length > 0) {
      console.log(`FAIL  the real migration tree should be clean, got ${clean.length} finding(s)`)
    } else {
      console.log(
        'PASS  the real migration tree is clean after the historical allowlist and the approved contract steps',
      )
    }

    if (failures.length > 0 || clean.length > 0) {
      console.error(
        `\nexpand-only migration audit: ${failures.length + (clean.length > 0 ? 1 : 0)} probe/clean-tree failure(s) — the gate is not evidence`,
      )
      process.exit(1)
    }
    console.log(
      '\nexpand-only migration audit: every check fired on its planted violation and spared the clean tree',
    )
    process.exit(0)
  }

  const findings = runChecks()
  if (args.has('--json')) {
    console.log(JSON.stringify({ findings }, null, 2))
  } else {
    for (const finding of findings) {
      console.error(`${finding.kind}\n  ${finding.where}\n  ${finding.statement}\n`)
    }
  }

  if (findings.length > 0) {
    console.error(`expand-only migration audit: ${findings.length} finding(s)`)
    process.exit(1)
  }
  if (!args.has('--json')) {
    console.log('expand-only migration audit OK — all migration DDL is additive')
  }
}
