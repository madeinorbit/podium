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
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import removedChatStorage from '../apps/server/src/migrations/drizzle/20261210081013_remove-chat-bridge/upgrade-fixture.json'
import removedDeliveryStorage from '../apps/server/src/migrations/drizzle/20261210094252_remove-shipper/upgrade-fixture.json'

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

export interface MigrationFinding extends DestructiveDdlFinding {
  where: string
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
 * Replace comments and SQL string literals with whitespace before matching.
 * Newlines are preserved for readable output and semicolons are blanked inside
 * comments/literals so they cannot manufacture statement boundaries.
 */
export function stripCommentsAndStringLiterals(sql: string): string {
  let state: 'normal' | 'line-comment' | 'block-comment' | 'string' = 'normal'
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

/** One migration chain the gate reads, with exemption lists of its own. */
export interface MigrationChain {
  readonly name: string
  /** The chain's drizzle folder, relative to the repository. */
  readonly root: string
  readonly historicalAllowlist: ReadonlySet<string>
  readonly approvedContractSteps: ReadonlyMap<string, ApprovedContractStep>
}

export const CHAINS: readonly MigrationChain[] = [
  {
    name: 'server',
    root: 'apps/server/src/migrations/drizzle',
    historicalAllowlist: HISTORICAL_ALLOWLIST,
    approvedContractSteps: APPROVED_CONTRACT_STEPS,
  },
  {
    // The daemon's own database (POD-7685). No historical exemptions; its contract steps are
    // listed one by one.
    name: 'daemon',
    root: 'apps/daemon/src/db/drizzle',
    historicalAllowlist: new Set<string>(),
    approvedContractSteps: DAEMON_APPROVED_CONTRACT_STEPS,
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
  for (const file of files) {
    if (chain.historicalAllowlist.has(file.path)) continue
    for (const finding of unadmitted(
      file.path,
      findDestructiveDdl(file.sql()),
      chain.approvedContractSteps,
    )) {
      findings.push({ where: file.path, ...finding })
    }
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

export function probeFailures(): string[] {
  return [
    ...PROBES.flatMap((probe) => {
      const findings = findDestructiveDdl(probe.sql)
      return findings.some((finding) => finding.kind === probe.expect)
        ? []
        : [`${probe.name} → expected ${probe.expect}, got [${findings.map((f) => f.kind)}]`]
    }),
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
