/**
 * THE MEMBERSHIP GATE FOR ADR 1's OWNERSHIP MATRIX — POD-1211, from POD-385's
 * sweep (`docs/agents/pod-385-matrix-coverage-sweep.md`).
 *
 * Run:
 *   bun run audit:durable-classes          # the gate — exit 1 on any finding
 *   bun run audit:durable-classes --json
 *   bun run audit:durable-classes --probe  # prove every check can say YES
 *
 * The gate also runs as a TEST (`audit-durable-classes.test.ts`) so CI executes
 * it: `bun run test` is what CI runs, and an auditor nobody invokes is an
 * auditor that proves nothing.
 *
 * ---------------------------------------------------------------------------
 * WHY A SEPARATE INSTRUMENT AT ALL
 * ---------------------------------------------------------------------------
 *
 * `visibilityClassOf` is TOTAL and default-closed: an id it has never heard of
 * resolves to `personal`. On the safety axis that is ADR 9 D4 working exactly as
 * designed. As a DETECTOR it fails completely — a class nobody ever classified
 * and a class deliberately classified `personal` return the same value, and both
 * read green. POD-385 proved the hole admits a whole missing CLASS and not just
 * a typo: pspec had no row at all and every gate in the repo was green about it.
 * POD-731 found the same shape one level down (a MISTYPED row id also resolves
 * `personal` and passes).
 *
 * So: **membership on the matrix is a separate obligation from classification,
 * and has to be asserted independently.** That is this file. It never calls
 * `visibilityClassOf`; it asks whether the row EXISTS in the index.
 *
 * ---------------------------------------------------------------------------
 * AND IT IS NOT KEYED ON THE SQLITE SCHEMA
 * ---------------------------------------------------------------------------
 *
 * POD-385's Limit 2 is the load-bearing constraint here, and it is stated as a
 * counterexample against itself: *"pspec is files in a repo working tree and
 * appears in no schema at all, so a membership gate keyed on the schema would
 * have caught all fourteen and still missed the class that started this."*
 *
 * Four checks, three populations, because no single population sees the others:
 *
 *   §1  DRIZZLE TABLES — both schema files, not one. `feed_identity` lives in
 *       the sync adapter's schema and POD-385's own method never saw it.
 *   §2  RUNTIME-CREATED TABLES — `CREATE TABLE` executed at boot, in databases
 *       drizzle does not manage at all (`<stateDir>/discovery.db`, the mobile
 *       replica, the FTS indexes). Invisible to §1 by construction.
 *   §3  DURABLE WRITE SITES — every module that writes to the filesystem or
 *       opens a database. This is the population that contains pspec, the
 *       headless turn spool, the uploads directory and the daemon identity
 *       file, none of which any schema mentions. A module that starts writing
 *       durable state fails this check until somebody classifies what it writes.
 *   §4  MEMBERSHIP — every declared store resolves to a row that EXISTS on the
 *       matrix, or carries a written reason it is not an entity class.
 *
 * §3 is deliberately at FILE granularity rather than path granularity. A path
 * scanner has to understand how each module composes its paths, and it goes
 * quietly blind the moment one of them stops using the shape the scanner knows;
 * "which files write durable state" is a question a regex can answer completely.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { OWNERSHIP_MATRIX_INDEX } from '../packages/model/src/annotations/matrix'

export interface Finding {
  /** Which obligation failed — the acceptance criterion, in one token. */
  check: string
  /** The store, file or row the finding is about. */
  where: string
  detail: string
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// ---------------------------------------------------------------------------
// The inventory — one entry per durable store, with the row that classifies it
// ---------------------------------------------------------------------------

export type StoreKind =
  /** A table in one of the two drizzle schema files. */
  | 'drizzle-table'
  /** A table created by an executed `CREATE TABLE`, in any database. */
  | 'runtime-table'
  /** Bytes on a filesystem: a file, a directory tree, a non-drizzle database. */
  | 'filesystem'

export interface DurableStore {
  /** The store's name where it lives: a table name, or a path. */
  readonly store: string
  readonly kind: StoreKind
  /**
   * The matrix row id that classifies it. `null` means "durable, and
   * deliberately not an entity class" — which requires {@link notEntityState}.
   */
  readonly row: string | null
  /** Required iff `row` is null, and checked for length: an empty reason is a shrug. */
  readonly notEntityState?: string
  /**
   * Source files that write this store. Every file in the repo that performs a
   * durable write must appear on exactly one entry (§3), which is what makes a
   * NEW store impossible to add silently.
   */
  readonly writeSites?: readonly string[]
  /** Runtime table creators, when a name is reserved for a specific fixture or adapter. */
  readonly creatorSites?: readonly string[]
}

/**
 * THE DURABLE STORE INVENTORY.
 *
 * Adding a table, a file store or a database means adding an entry here, and an
 * entry cannot be added without naming a matrix row or writing down why the
 * store is not an entity class. That is the whole mechanism.
 */
export const DURABLE_STORES: readonly DurableStore[] = [
  // -- §2 Sessions -----------------------------------------------------------
  { store: 'sessions', kind: 'drizzle-table', row: 'session-identity' },
  { store: 'session_drafts', kind: 'drizzle-table', row: 'composer-draft' },
  { store: 'snoozes', kind: 'drizzle-table', row: 'snooze' },
  { store: 'session_user_state', kind: 'drizzle-table', row: 'session-read-at' },
  { store: 'queued_messages', kind: 'drizzle-table', row: 'queued-agent-messages' },
  { store: 'offers', kind: 'drizzle-table', row: 'agent-offers' },
  {
    store: 'session_observation_checkpoints',
    kind: 'drizzle-table',
    row: 'session-observation-bookkeeping',
  },
  {
    store: 'session_observation_rebinds',
    kind: 'drizzle-table',
    row: 'session-observation-bookkeeping',
  },
  {
    store: '<stateDir>/uploads',
    kind: 'filesystem',
    row: 'session-uploads',
    writeSites: [
      'apps/daemon/src/control/files.ts',
      'apps/daemon/src/file-access.ts',
      // A shell image the server hands over as a command file (POD-8063), placed under the
      // session's uploads folder by the same path rule.
      'apps/daemon/src/machine-commands/upload-place.ts',
    ],
  },
  {
    store: '<stateDir>/session-bindings',
    kind: 'filesystem',
    row: 'session-binding',
    writeSites: ['apps/daemon/src/binding-store.ts'],
  },

  // -- §3 Issues & tracker ---------------------------------------------------
  { store: 'issues', kind: 'drizzle-table', row: 'issue-core' },
  { store: 'issue_deps', kind: 'drizzle-table', row: 'issue-graph' },
  { store: 'issue_labels', kind: 'drizzle-table', row: 'issue-core' },
  { store: 'labels', kind: 'drizzle-table', row: 'issue-core' },
  { store: 'issue_comments', kind: 'drizzle-table', row: 'issue-comments' },
  { store: 'issue_messages', kind: 'drizzle-table', row: 'issue-messages' },
  { store: 'issue_user_state', kind: 'drizzle-table', row: 'issue-message-read-at' },
  { store: 'issue_message_user_state', kind: 'drizzle-table', row: 'issue-message-read-at' },
  { store: 'podium_events', kind: 'drizzle-table', row: 'activity-events' },
  { store: 'subscriptions', kind: 'drizzle-table', row: 'event-subscriptions' },
  { store: 'subscription_deliveries', kind: 'drizzle-table', row: 'subscription-deliveries' },
  {
    store: '<stateDir>/artifacts',
    kind: 'filesystem',
    row: 'artifacts',
    writeSites: ['apps/server/src/modules/issues/artifact-store.ts'],
  },

  // -- §4 Conversations & transcripts ---------------------------------------
  { store: 'conversations', kind: 'drizzle-table', row: 'conversation-registry' },
  { store: 'conversation_identities', kind: 'drizzle-table', row: 'conversation-registry' },
  { store: 'conversation_segments', kind: 'drizzle-table', row: 'segments' },
  { store: 'conversation_segment_incarnations', kind: 'drizzle-table', row: 'segments' },
  {
    store: 'conversations_fts',
    creatorSites: ['apps/server/src/store/conversations/index.ts'],
    kind: 'runtime-table',
    row: null,
    notEntityState:
      'An FTS5 index over the `conversations` row, created per boot when the `command-palette` flag is on and rebuilt from the table. It is a derived read structure, not durable truth: dropping it costs a reindex and loses nothing that is not in the table it indexes.',
    writeSites: [],
  },
  {
    store: 'transcript_fts',
    creatorSites: ['apps/server/src/store/conversations/transcript-index.ts'],
    kind: 'runtime-table',
    row: null,
    notEntityState:
      'An FTS5 index over mirrored transcript text, created per boot from the segments and the lake when the `command-palette` flag is on. Derived read structure, rebuilt from its sources; the classified state is `conversation_segments` and the blobs it points at.',
    writeSites: [],
  },
  {
    store: '<stateDir>/transcripts',
    kind: 'filesystem',
    row: 'blobs',
    writeSites: ['packages/sync/src/mirror.ts'],
  },

  // -- §5 Repos, pins, tabs --------------------------------------------------
  { store: 'repos', kind: 'drizzle-table', row: 'repo-prefix' },
  { store: 'repo_prefixes', kind: 'drizzle-table', row: 'repo-prefix' },
  { store: 'pins', kind: 'drizzle-table', row: 'pins' },
  { store: 'tab_order', kind: 'drizzle-table', row: 'tab-order' },
  // POD-1350. Sidebar/tab layout shell chrome — per-user-state, never grantable.
  // Deliberately NOT `personal` (grantable) and NOT `secret` (must replicate to
  // the owner's own devices). Key routing shared with POD-403.
  { store: 'user_layout', kind: 'drizzle-table', row: 'sidebar-tab-layout' },
  // POD-1380. Event-stream read positions — per-user-state for the same reason
  // as the layout row, and monotonic rather than last-writer-wins.

  // POD-4436. Server-owned dock-shell mapping — per-user-state for the same
  // reason as the layout row: which shell belongs to a worktree follows the
  // person across devices. One row per (user, worktree); tab shells never
  // grow a row here.
  { store: 'user_dock_shell', kind: 'drizzle-table', row: 'dock-shell-mapping' },
  {
    store: '<stateDir>/discovery.db',
    kind: 'filesystem',
    row: 'harness-discovery-cache',
    writeSites: ['packages/harness/src/discovery/cache.ts'],
  },
  { store: 'conversation_cache', kind: 'runtime-table', row: 'harness-discovery-cache' },
  {
    store: 'meta',
    kind: 'runtime-table',
    row: 'harness-discovery-cache',
  },
  {
    store: '<stateDir>/hooks',
    kind: 'filesystem',
    row: 'harness-hook-settings',
    writeSites: [
      'apps/daemon/src/codex-hooks.ts',
      'apps/daemon/src/grok-hooks.ts',
      'apps/daemon/src/hook-ingest.ts',
      'apps/daemon/src/codex-identity-receipts.ts',
    ],
  },

  // -- §6 Settings, secrets, accounts ---------------------------------------
  { store: 'server_secrets', kind: 'drizzle-table', row: 'server-owned-secrets' },
  { store: 'settings_audit_events', kind: 'drizzle-table', row: 'settings-audit-trail' },
  // POD-1213. The row is `preferences-personal-keys` — an EXISTING row, already
  // `per-user-state`, whose values these rows now hold. It is deliberately NOT
  // `settings-audit-trail`'s answer (`secret`) and deliberately NOT `personal`:
  // see docs/agents/pod-1213-preference-class-membership.md, which argues both
  // directions rather than inheriting either.
  { store: 'user_preferences', kind: 'drizzle-table', row: 'preferences-personal-keys' },
  { store: 'accounts', kind: 'drizzle-table', row: 'managed-credentials' },
  { store: 'agent_profiles', kind: 'drizzle-table', row: 'agent-profiles' },
  { store: 'assistant_connections', kind: 'drizzle-table', row: 'delegation-record' },
  {
    store: '<stateDir>/config.json',
    kind: 'filesystem',
    row: 'preferences-instance-keys',
    writeSites: ['packages/runtime/src/config.ts'],
  },
  {
    store: '<stateDir>/auth (instance password hash)',
    kind: 'filesystem',
    row: 'account-credential',
    writeSites: [
      'packages/runtime/src/auth-store.ts',
      'apps/server/src/modules/settings/secret-fingerprint.ts',
      'packages/harness/src/inventory/credentials.ts',
    ],
  },

  // -- §7 Coordination -------------------------------------------------------
  { store: 'locks', kind: 'drizzle-table', row: 'advisory-locks' },
  { store: 'lock_waiters', kind: 'drizzle-table', row: 'advisory-locks' },
  { store: 'approval_requests', kind: 'drizzle-table', row: 'approval-requests' },
  { store: 'pending_interactions', kind: 'drizzle-table', row: 'pending-interactions' },
  { store: 'automations', kind: 'drizzle-table', row: 'automations-and-runs' },
  { store: 'automation_runs', kind: 'drizzle-table', row: 'automations-and-runs' },
  { store: 'effects', kind: 'drizzle-table', row: 'effect-records' },
  {
    store: 'agent_branches',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'A SERVER-OWNED PROCESS RECORD of the branch of one agent that works in its own checkout (POD-9345): where the checkout is, which command holds the save of its commits, and what the repository of its task has. Written only by the start of its session and the end handlers of its machine commands. No client reads it: the person reads the comment on the task, the spawning agent its mail.',
  },
  {
    store: 'sandbox_saves',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'A SERVER-OWNED PROCESS RECORD of what is saved of a sandbox (POD-9333): the branch, worktree or conversation, its commit ids and counts, and whether it is in the sandbox. Written only by the end of a clean stop and of a restore. No client reads it: a person reads savedAt, saveProblem and deleteAt on the synced cloudMachine record, and cloud.deletePreview.',
  },
  {
    store: 'machine_moves',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'A SERVER-OWNED PROCESS RECORD of one session being moved to another machine (POD-8072): its step, its round, its legs and how it ended, written only by the end handlers of its machine commands. Nobody owns it and no client reads it: what a person sees is the `session.handoff` effect record it settles (class `effect-records`) and the session row it re-homes. It is deleted with its legs once it has been ended as long as they have.',
  },
  { store: 'maintenance_commands', kind: 'drizzle-table', row: 'maintenance-command-receipts' },
  { store: 'steward_state', kind: 'drizzle-table', row: 'steward-state' },
  { store: 'notification_facts', kind: 'drizzle-table', row: 'notification-facts' },
  { store: 'message_wake_cooldowns', kind: 'drizzle-table', row: 'message-wake-cooldowns' },
  { store: 'repo_draft_seq', kind: 'drizzle-table', row: 'id-allocation-counters' },
  { store: 'issue_ref_letters', kind: 'drizzle-table', row: 'id-allocation-counters' },
  { store: 'workflows', kind: 'drizzle-table', row: 'workflow-definitions' },
  { store: 'workflow_revisions', kind: 'drizzle-table', row: 'workflow-revisions' },
  { store: 'workflow_bindings', kind: 'drizzle-table', row: 'workflow-bindings' },
  { store: 'workflow_runs', kind: 'drizzle-table', row: 'workflow-runs' },
  { store: 'workflow_run_steps', kind: 'drizzle-table', row: 'workflow-runs' },
  { store: 'workflow_events', kind: 'drizzle-table', row: 'workflow-runs' },
  {
    store: 'operations',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'A SERVER-OWNED PROCESS RECORD, not state anyone owns (POD-2097). One row is one long-running lifecycle job — an update now, a server move later — started by an explicit human click and reaching an outcome on its own. There is no owner to classify: `createdBy` records who asked, not who may see it, and the thing an operation is scoped to is the SERVER, which the ownership matrix does not model as a subject. It is also absent from the change feed by design: clients read it through `operations.active` / `operations.history` as the opaque JSON its frozen contract requires, because the web bundle rendering an update is routinely swapped mid-operation and must be able to display fields it has never heard of. Giving it a visibility class would be classifying a process as if it were a document.',
  },

  { store: 'messages', kind: 'drizzle-table', row: 'messages-substrate' },
  {
    store: 'message_reads',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'PER-READER delivery bookkeeping (POD-1379): one `(message_id, session_id)` row saying that this SESSION has been shown that message, so the mailbox nag stops counting it. Deliberately not the `issue-message-read-at` class, which is a PERSON’s read marker keyed `(user_id, issue_message_id)` — the key here is a session, and a session is not a user: several agent sessions read one issue mailbox and each must be nagged independently, which is the bug that made this table exist (consuming `messages.status`, the ledger SHARED by every session on the issue, destroyed the unread state for all of them). It has no owner, no wire projection and no reader outside the counting predicate; it is the per-reader half of the `messages` delivery ledger, and it dies with the session whose id keys it.',
  },

  { store: 'recap_watermarks', kind: 'drizzle-table', row: 'recap-watermark' },

  // -- §9 Handoff ------------------------------------------------------------
  {
    store: '<stateDir>/handoff',
    kind: 'filesystem',
    row: 'handoff-bundle',
    writeSites: ['apps/daemon/src/handoff-package.ts', 'apps/daemon/src/workspace-package.ts'],
  },
  {
    store: '<stateDir>/handoff-moves',
    kind: 'filesystem',
    row: null,
    notEntityState:
      "A daemon's own restart memory for the session moves it takes part in (POD-8072): the answer an export or import leg already gave, keyed by move id, so a leg run again after a restart answers the same without a second claim. It holds no conversation and no file of the session, nobody reads it but the leg that wrote it, and it is removed once the server has saved that answer, or by the move's commit or abort on this machine.",
    writeSites: ['apps/daemon/src/runtime/handoff-commands.ts'],
  },

  // -- §10 Sync infrastructure ----------------------------------------------
  { store: 'changes', kind: 'drizzle-table', row: 'change-log' },
  { store: 'applied_mutations', kind: 'drizzle-table', row: 'applied-mutations' },
  {
    store: 'upstream_outbox',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'The retired legacy hub forwarder path (POD-309). ADR 1 Amendment 1 §3 §10 marks every one of its cells `n/a`, and it is already in the matrix data’s own DECLARED_OMISSIONS with that reason; annotating a row that is being deleted would create the appearance of a supported class.',
  },
  {
    store: 'meta',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'Schema metadata — the migration ledger’s key/value row, not an entity class. It describes the database rather than anything in the product, and has no owner, no reader and no wire projection.',
  },
  // The client-local replica. Both rows exist; these are the tables they name.
  { store: 'entities', kind: 'runtime-table', row: 'replica-cursor' },
  { store: 'outbox', kind: 'runtime-table', row: 'client-outbox' },
  { store: 'schema_version', kind: 'runtime-table', row: 'replica-cursor' },

  // -- §1 Identity & deployment scope ---------------------------------------
  { store: 'machines', kind: 'drizzle-table', row: 'machine' },
  {
    store: 'client_sessions',
    kind: 'drizzle-table',
    row: 'per-user-client-session',
    // Compatibility input only; the server consumes and deletes these rows.
    writeSites: [],
  },
  {
    store: '<stateDir>/cli-session.json',
    kind: 'filesystem',
    row: null,
    notEntityState:
      'The CLI’s local cache of one signed device sign-in, written owner-readable (0600) so a later `podium` invocation can present it. Not an entity class: the durable truth is the shared identity device sign-in, this file is a copy of the plaintext token that row only stores hashed. Deleting it costs a re-mint and loses nothing else, every read treats missing/malformed/expired alike as "no credential", and `PODIUM_SESSION_TOKEN` overrides it entirely.',
    writeSites: ['packages/runtime/src/session-token.ts'],
  },
  { store: 'users', kind: 'drizzle-table', row: 'user-account' },
  { store: 'grants', kind: 'drizzle-table', row: 'grant-edge' },
  {
    store: '<stateDir>/.server-transfer/journal.json',
    kind: 'filesystem',
    row: null,
    notEntityState:
      'A source-side crash-recovery control record for one atomic server move. It binds the transfer state, target, endpoint, proof and cleanup outcome so boot can fail closed or the coordinator can reconcile; it is infrastructure state rather than a user-owned entity, is never replicated, and is retained after commit only so the desktop supervisor can verify its retarget decision.',
    writeSites: [
      'apps/server/src/modules/server-transfer/journal.ts',
      // Upgrades the source journal and acknowledges the target's promoted stage
      // in .server-transfer/<transfer>/state.json during recovery from 0.4.0.
      'packages/runtime/src/old-server-move.ts',
    ],
  },
  {
    store: '<stateDir>/daemon.json',
    kind: 'filesystem',
    row: 'daemon-identity-file',
    writeSites: ['apps/daemon/src/identity.ts'],
  },
  {
    store: '<stateDir>/pending-update.json',
    kind: 'filesystem',
    row: null,
    notEntityState:
      'Daemon-local convergence recovery marker. It records one server grant and its bounded retry count so boot can confirm, retry, or stop after a failed restart; it is not an owned product entity, is never replicated, and deleting it only discards recovery context.',
    writeSites: ['apps/daemon/src/host-runtime.ts', 'packages/runtime/src/update-pending.ts'],
  },
  {
    store: '<stateDir>/update-signing-key.json',
    kind: 'filesystem',
    row: null,
    notEntityState:
      "The server's own Ed25519 keypair for signing the update bundles it hosts (POD-1725). " +
      'Server infrastructure, not product state: no user owns it, it is never replicated, and it ' +
      'names nothing on the ownership matrix. Its PUBLIC half is what daemons pin at pairing, so ' +
      'losing this file costs a re-pair rather than any user data. Written 0600 with flag wx so a ' +
      'second mint cannot silently replace a key daemons have already pinned.',
    writeSites: ['apps/server/src/modules/updates/signing-key.ts'],
  },
  {
    store: '<stateDir>/daemon.secret',
    kind: 'filesystem',
    row: 'pairing-token',
    writeSites: ['packages/runtime/src/local-machine.ts'],
  },
  {
    store: '<stateDir>/enrollment.ledger',
    kind: 'filesystem',
    row: 'enrollment-ledger',
    writeSites: ['apps/server/src/enrollment-ledger.ts'],
  },
  {
    store: '<stateDir>/instance.json',
    kind: 'filesystem',
    row: 'instance-id',
    writeSites: ['packages/runtime/src/instance.ts'],
  },
  {
    store: '<stateDir>/podium.db',
    kind: 'filesystem',
    row: null,
    notEntityState:
      'The database FILE itself, which is the container for the drizzle tables above rather than a class of its own. Classifying the container as well as its contents would give two answers to every question about one row; the contents are what this inventory enumerates.',
    // `store-database.ts` is the SessionStore open seam extracted at POD-523 so
    // tests can hand back a pre-migrated image: production path is still
    // `openDatabase`, so the open itself is a write of this container. `store.ts`
    // still creates the parent directory and owns the SessionStore; the seam
    // only decides which opener runs.
    writeSites: [
      'apps/server/src/store.ts',
      'apps/server/src/store-database.ts',
      'apps/server/src/migrations/index.ts',
      // The legacy plaintext scrub job opens the same database file by its path.
      'apps/server/src/store/legacy-plaintext-jobs.ts',
    ],
  },
  // Current workspace, credential and runtime stores; exact creator sites below.
  { store: 'cloud_machines', kind: 'drizzle-table', row: 'machine' },
  {
    store: 'blob_deletions',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'A retry queue of storage keys and prefixes whose owning records have already been removed. The blob deletion job consumes it; it has no independent owner or client record.',
  },
  {
    store: 'workspace_usage',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'Install-level storage measurements and upload reservations, one row per workspace, used to admit writes against the workspace plan. Service accounting, never a replicated entity.',
  },
  {
    store: 'workspace_upload_charges',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'Per-object upload accounting (POD-8505): outstanding upload reservations and bounded, versioned storage snapshots used to admit writes against the workspace plan. Service accounting, never a replicated entity.',
  },
  {
    store: 'workspace_state',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'The installation lifecycle registry and purge tombstone for each workspace. It outlives the workspace to prevent resurrection and schedule file removal; it is not workspace-owned client state.',
  },
  {
    store: 'workspace_suspensions',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'Install-level billing, abuse and deletion admission decisions, one per workspace and actor kind. Their effective level gates the workspace; the decisions are never synced as entities.',
  },
  {
    store: 'workspace_lifecycle_events',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'The installation audit history of provisioning, suspension and purge decisions. It survives the deleted workspace and is read as service history, never as a workspace-owned replicated record.',
  },
  {
    store: 'schema_floor',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'One installation compatibility floor raised by contract migrations, so an older server refuses to open the database. Migration protocol state, not a user entity.',
  },
  { store: 'workspace_meta', kind: 'drizzle-table', row: 'preferences-instance-keys' },
  { store: 'workspace_secrets', kind: 'drizzle-table', row: 'server-owned-secrets' },
  { store: 'checkouts', kind: 'drizzle-table', row: 'repo-prefix' },
  { store: 'checkout_reach', kind: 'drizzle-table', row: 'repo-prefix' },
  { store: 'checkout_lost', kind: 'drizzle-table', row: 'repo-prefix' },
  { store: 'grant_audiences', kind: 'drizzle-table', row: 'grant-edge' },
  { store: 'carried_sign_ins', kind: 'drizzle-table', row: 'per-user-client-session' },
  { store: 'transcript_costs', kind: 'drizzle-table', row: 'segments' },
  { store: 'runtime_event_checkpoints', kind: 'drizzle-table', row: 'daemon-observed-runtime' },
  {
    store: 'runtime_event_projection_cursors',
    kind: 'drizzle-table',
    row: 'daemon-observed-runtime',
  },
  { store: 'issue_text_revisions', kind: 'drizzle-table', row: 'issue-document-fields' },
  { store: 'issue_git_states', kind: 'drizzle-table', row: 'issue-core' },
  { store: 'account_machine_sends', kind: 'drizzle-table', row: 'managed-credentials' },
  { store: 'native_login_opt_ins', kind: 'drizzle-table', row: 'per-user-state-family' },
  { store: 'native_login_transfers', kind: 'drizzle-table', row: 'managed-credentials' },
  { store: 'quota_windows', kind: 'drizzle-table', row: 'managed-credentials' },
  { store: 'issue_panel_todos', kind: 'drizzle-table', row: 'issue-core' },
  { store: 'issue_panel_artifacts', kind: 'drizzle-table', row: 'artifacts' },
  { store: 'issue_panel_deferred', kind: 'drizzle-table', row: 'issue-core' },
  { store: 'issue_panel_states', kind: 'drizzle-table', row: 'issue-core' },
  { store: 'artifact_uploads', kind: 'drizzle-table', row: 'artifacts' },
  { store: 'pending_uploads', kind: 'drizzle-table', row: 'session-uploads' },
  { store: 'sync_feed', kind: 'drizzle-table', row: 'feed-identity' },
  { store: 'sync_kind', kind: 'drizzle-table', row: 'change-log' },
  // The feed number at which each human's visibility last moved, read to answer a resume below it as a rescope.
  { store: 'sync_access_moves', kind: 'drizzle-table', row: 'change-log' },
  { store: 'credentials', kind: 'drizzle-table', row: 'managed-credentials' },
  { store: 'credential_secrets', kind: 'drizzle-table', row: 'managed-credentials' },
  { store: 'credential_placements', kind: 'drizzle-table', row: 'managed-credentials' },
  { store: 'credential_machines', kind: 'drizzle-table', row: 'managed-credentials' },
  { store: 'vault_key', kind: 'drizzle-table', row: 'server-owned-secrets' },
  { store: 'install_vault_key', kind: 'drizzle-table', row: 'server-owned-secrets' },
  { store: 'notices', kind: 'drizzle-table', row: 'notices' },
  {
    store: 'sync_capture_guard',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'Transaction-local change capture staging, drained into the classified change log before the unit commits; it has no independent record identity or reader surface.',
  },
  {
    store: 'sync_capture',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'Transaction-local change capture staging, drained into the classified change log before the unit commits; it has no independent record identity or reader surface.',
  },
  {
    store: 'transcript_fts_keys',
    creatorSites: ['apps/server/src/store/conversations/transcript-index.ts'],
    kind: 'runtime-table',
    row: null,
    notEntityState:
      'Derived keys for the transcript FTS index; rebuilt from classified transcript segments and mirrored bytes, with no independently authored record.',
    writeSites: ['apps/server/src/store/conversations/transcript-index.ts'],
  },
  {
    store: 'notes',
    creatorSites: ['apps/server/src/store/executor/harness.ts'],
    kind: 'runtime-table',
    row: null,
    notEntityState:
      'Disposable executor conformance fixture rows, created only by this test harness in its scratch database; not part of any product schema or user store.',
    writeSites: ['apps/server/src/store/executor/harness.ts'],
  },
  {
    store: 'counters',
    creatorSites: ['apps/server/src/store/executor/harness.ts'],
    kind: 'runtime-table',
    row: null,
    notEntityState:
      'Disposable executor conformance counters used to prove transaction ordering and rollback in a scratch database; no product state is stored here.',
    writeSites: ['apps/server/src/store/executor/harness.ts'],
  },
  {
    store: 'spike_run_lease',
    creatorSites: ['apps/server/src/store/spike/turso-append/run-lease.ts'],
    kind: 'runtime-table',
    row: null,
    notEntityState:
      'A process lease for the isolated append-store experiment, coordinating scratch benchmark runs rather than an independently owned product record.',
    writeSites: ['apps/server/src/store/spike/turso-append/run-lease.ts'],
  },
  {
    store: 'transcript_messages',
    creatorSites: ['packages/client-core/src/transcript-store/sqlite.ts'],
    kind: 'runtime-table',
    row: null,
    notEntityState:
      'A local cache of authority transcript pages, reconstructible by reading the classified conversation and transcript stores; it owns no source record.',
    writeSites: ['packages/client-core/src/transcript-store/sqlite.ts'],
  },
  {
    store: 'transcript_chats',
    creatorSites: ['packages/client-core/src/transcript-store/sqlite.ts'],
    kind: 'runtime-table',
    row: null,
    notEntityState:
      'A local page-cache index for cached transcript messages, reconstructed from the authority and deleted with the cache rather than owned independently.',
    writeSites: ['packages/client-core/src/transcript-store/sqlite.ts'],
  },
  {
    store: 'installation_lease',
    creatorSites: ['packages/runtime/src/installation-lease.ts'],
    kind: 'runtime-table',
    row: null,
    notEntityState:
      'Machine-local process occupancy for an installation, used to detect a live competing process and recover after its exit; no user entity is stored.',
    writeSites: ['packages/runtime/src/installation-lease.ts'],
  },
  {
    store: 'disk_index',
    creatorSites: ['packages/sync/src/adapters/mobile-sqlite/schema.ts'],
    kind: 'runtime-table',
    row: 'replica-cursor',
    writeSites: ['packages/sync/src/adapters/mobile-sqlite/schema.ts'],
  },
  {
    // Since POD-7687 the reports waiting for the server's confirmation (runtime events,
    // queue-drain corrections, and later any durable message) are rows of the daemon database,
    // in one send order. The old outbox files are read once and renamed aside by the legacy import.
    store: 'reports',
    kind: 'runtime-table',
    row: 'daemon-observed-runtime',
    creatorSites: ['apps/daemon/src/db/drizzle-manifest.generated.ts'],
    writeSites: [
      'apps/daemon/src/db/reports.ts',
      'apps/daemon/src/runtime-event-outbox.ts',
      'apps/daemon/src/queue-drain-outbox.ts',
      'apps/daemon/src/legacy-report-files.ts',
    ],
  },
  {
    store: 'delivery_records',
    kind: 'runtime-table',
    row: 'daemon-observed-runtime',
    creatorSites: ['apps/daemon/src/db/drizzle-manifest.generated.ts'],
  },
  {
    store: '<stateDir>/engine-journals',
    kind: 'filesystem',
    row: 'session-binding',
    writeSites: ['apps/daemon/src/session/engines.ts', 'apps/daemon/src/session/journal.ts'],
  },
  {
    store: '<machine>/working-tree-files',
    kind: 'filesystem',
    row: 'machine',
    writeSites: [
      'apps/daemon/src/dir-ops.ts',
      'apps/daemon/src/machine-commands/clone.ts',
      // Restores the moved checkout in a Git worktree. The temporary index and path list are removed.
      'apps/daemon/src/base-checkout-move.ts',
    ],
  },
  {
    store: '<stateDir>/staged-attachments',
    kind: 'filesystem',
    row: 'session-uploads',
    writeSites: ['apps/daemon/src/runtime/attachment-staging.ts'],
  },
  {
    store: '<stateDir>/machine.key',
    kind: 'filesystem',
    row: 'pairing-token',
    writeSites: ['packages/runtime/src/machine-credential.ts'],
  },
  {
    store: '<harness-home>/instrumentation',
    kind: 'filesystem',
    row: 'harness-hook-settings',
    writeSites: [
      'apps/daemon/src/harness-home-edits.ts',
      'apps/daemon/src/session-posture.ts',
      'packages/harness/src/adapters/codex/instrumentation.ts',
      'packages/harness/src/adapters/grok/instrumentation.ts',
      'packages/harness/src/driver/families/terminal/instrumentation.ts',
    ],
  },
  {
    store: '<stateDir>/transcript-annotations',
    kind: 'filesystem',
    row: 'segments',
    writeSites: ['packages/harness/src/store/annotations.ts'],
  },
  {
    store: '<stateDir>/homes/<credential>/login',
    kind: 'filesystem',
    row: 'managed-credentials',
    writeSites: ['apps/daemon/src/homes/registry.ts'],
  },
  {
    store: '<harness-home>/conversation-copies',
    kind: 'filesystem',
    row: 'blobs',
    writeSites: ['apps/daemon/src/homes/conversation.ts'],
  },
  {
    store: '<harness-home>/shared-config',
    kind: 'filesystem',
    row: 'harness-hook-settings',
    writeSites: [
      'apps/daemon/src/homes/share.ts',
      // Claude's extracted adapter writes the same onboarding, trust and MCP
      // settings while preserving the selected home's signed-in identity.
      'packages/harness/src/adapters/claude-code/home.ts',
      // "Take my settings" (managed installs §4.5) and the other harnesses' Podium-made homes.
      'apps/daemon/src/homes/fill.ts',
      'packages/harness/src/adapters/antigravity/home.ts',
      'packages/harness/src/adapters/opencode/home.ts',
      'packages/harness/src/adapters/pi/home.ts',
    ],
  },
  {
    store: '<outside-state>/vault.key',
    kind: 'filesystem',
    row: 'server-owned-secrets',
    writeSites: ['packages/runtime/src/vault-key.ts'],
  },

  // -- Swept in by POD-8325: stores that landed without an entry ---------------
  { store: 'session_activity', kind: 'drizzle-table', row: 'daemon-observed-runtime' },
  { store: 'session_context_use', kind: 'drizzle-table', row: 'daemon-observed-runtime' },
  { store: 'session_agent_state', kind: 'drizzle-table', row: 'daemon-observed-runtime' },
  {
    store: 'session_message_hops',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      "A counter of the agent-to-agent hop of a session's current turn (POD-7911), so every server process counts a message chain alike. Deleted when the agent goes idle; no record reads it and nobody owns it.",
  },
  {
    store: 'message_spawn_budgets',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'A per-issue, per-day count of agents that messages started (POD-7911), taken by one guarded upsert so processes cannot overspend; earlier days are deleted. A rate limit, not an entity.',
  },
  {
    store: 'machine_setting_state',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      "Delivery bookkeeping of a machine setting (POD-7689): which revision was sent to the machine and which one its daemon reported acting on. The setting's value and revision live on the feature's own record.",
  },
  { store: 'machine_pairing_codes', kind: 'drizzle-table', row: 'pairing-token' },
  {
    store: 'chatgpt_sign_in_attempts',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'One in-flight ChatGPT sign-in handshake (POD-7999): a hashed state and a sealed nonce and verifier, cleared once done. The credential it produces is stored and classified as managed-credentials.',
  },
  {
    store: 'credential_sign_in_attempts',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'One sign-in to an agent program on a machine (POD-8117): who signed in and where it stands, no token. The login itself stays in the machine home, classified under <stateDir>/homes/<credential>/login.',
  },
  {
    store: 'native_login_attempts',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      "A member's latest login in a harness's own folder on one of their machines (POD-8117): the terminal, the machine and its progress, replaced by the next. No secret; the login stays in the harness's folder.",
  },
  { store: 'machine_commands', kind: 'drizzle-table', row: 'effect-records' },
  { store: 'machine_command_files', kind: 'drizzle-table', row: 'effect-records' },
  {
    store: 'machine_command_heads',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      "The numbering of one machine's command history (POD-7688): last number given, highest handed over, the daemon's mark, the epoch and the daemon database id. Sequencing state of the commands, not an entity.",
  },
  {
    store: 'machine_nudges',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      "A per-machine, per-topic counter raised in a write's transaction so the process holding the machine's socket hears about it (POD-7688). A wake-up signal, not state anyone owns.",
  },
  {
    store: 'machine_links',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      "Which server process holds a machine's daemon link and the address of its pipe (POD-8030). Process routing, deleted when the link ends or its holder stops.",
  },
  {
    store: 'git_watch_lists',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      "The refs a machine watches (POD-7677), worked out again from the issues placed on it whenever they change; the issues are the authority and this is the setting's derived value with its revision.",
  },
  {
    store: 'git_ref_tips',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      "The last tip a machine reported for a watched ref (POD-7677), used to refresh the issues' git state when it moves. A cache of the machine's repository, which is the authority; deleted when the ref leaves the list.",
  },
  {
    store: 'session_parking_facts',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      "The parking facts the server sends a running session's daemon (POD-7681), worked out from its issue, devices and wake-ups; the setting's derived value with its revision, gone when the session parks or ends.",
  },
  { store: 'session_tool_tokens', kind: 'drizzle-table', row: 'server-owned-secrets' },
  {
    store: 'machine_report_heads',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      "What the server saved of one machine's reports (POD-7725): the epoch, the daemon database id and the number saved through. Sequencing state of the reports, not an entity.",
  },
  {
    store: 'machine_report_values',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'The last successfully applied report for each machine value key, including removed keys (POD-8225), kept so replayed reports are recognised. A per-key receipt of what was applied, not an entity; the report content belongs to the classes it applies to.',
  },
  {
    store: 'machine_reports_parked',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'Machine reports whose apply failed, kept with the error so later reports are not held up (POD-7725), and applied again later. A retry queue of reports whose content belongs to the classes they apply to.',
  },
  { store: 'machine_quota_readings', kind: 'drizzle-table', row: 'host-metrics' },
  { store: 'concertmaster_entries', kind: 'drizzle-table', row: 'messages-substrate' },
  {
    store: 'member_window_presence',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      "Database-clock leases of a member's open windows on each edge (POD-7342), never synced. Operational visibility that expires on its own.",
  },
  {
    store: 'jobs',
    kind: 'drizzle-table',
    row: null,
    notEntityState:
      'Background job rows (POD-7291): work a worker runs once due, with its hold and due time. Scheduling state; the data each job reads and writes belongs to its own classified tables.',
  },
  { store: 'memory_facts', kind: 'drizzle-table', row: 'per-user-state-family' },
  { store: 'memory_fact_evidence', kind: 'drizzle-table', row: 'per-user-state-family' },
  {
    store: 'memory_facts_search',
    creatorSites: ['apps/server/src/store/person-memory.ts'],
    kind: 'runtime-table',
    row: null,
    notEntityState:
      'A full-text index over `memory_facts`, rebuilt from that table. A derived read structure: dropping it costs a reindex and loses nothing the table does not hold.',
    writeSites: [],
  },
  {
    store: 'reading_cache',
    creatorSites: ['packages/sync/src/adapters/mobile-sqlite/schema.ts'],
    kind: 'runtime-table',
    row: null,
    notEntityState:
      "The phone replica's cached saved readings (POD-8047), one row per record and topic, refetched from the server; a cache of server state, not an authority.",
    writeSites: [],
  },
  // The daemon database (POD-7685): its tables, created by its migration ledger.
  {
    store: '<stateDir>/daemon.db',
    kind: 'filesystem',
    row: null,
    notEntityState:
      "The daemon database FILE, the container of the daemon tables declared here; classifying the container as well as its contents would give two answers about one row, as for the server's podium.db.",
    writeSites: ['apps/daemon/src/db/open.ts', 'apps/daemon/src/db/snapshot.ts'],
  },
  {
    store: 'daemon_meta',
    kind: 'runtime-table',
    row: null,
    creatorSites: ['apps/daemon/src/db/drizzle-manifest.generated.ts'],
    notEntityState:
      'Facts about the daemon database itself (POD-7685): when it was created and its database id, written once, which the server uses to notice a replaced disk.',
  },
  {
    store: 'settings',
    kind: 'runtime-table',
    row: null,
    creatorSites: ['apps/daemon/src/db/drizzle-manifest.generated.ts'],
    notEntityState:
      "The daemon's copy of the settings the server sent this machine (POD-7689), each with the revision applied. The value's authority is the feature's record on the server; the copy lets the daemon act without it.",
  },
  {
    store: 'machine_commands',
    kind: 'runtime-table',
    row: null,
    creatorSites: ['apps/daemon/src/db/drizzle-manifest.generated.ts'],
    notEntityState:
      "The daemon's copy of the machine commands handed to it (POD-7688), so it runs each once across restarts. The authority is the server's machine_commands row and its effect record.",
  },
  {
    store: 'machine_command_marks',
    kind: 'runtime-table',
    row: null,
    creatorSites: ['apps/daemon/src/db/drizzle-manifest.generated.ts'],
    notEntityState:
      "The daemon's mark of the commands it has received (POD-7688): sequencing state that makes a repeat or a gap detectable, not an entity.",
  },
  {
    store: 'session_agent_state',
    kind: 'runtime-table',
    row: 'daemon-observed-runtime',
    creatorSites: ['apps/daemon/src/db/drizzle-manifest.generated.ts'],
  },
  {
    store: 'observation_checkpoints',
    kind: 'runtime-table',
    row: 'session-observation-bookkeeping',
    creatorSites: ['apps/daemon/src/db/drizzle-manifest.generated.ts'],
  },
  {
    store: 'held_sessions',
    kind: 'runtime-table',
    row: 'session-binding',
    creatorSites: ['apps/daemon/src/db/drizzle-manifest.generated.ts'],
  },
  {
    store: 'session_records',
    kind: 'runtime-table',
    row: 'session-binding',
    creatorSites: ['apps/daemon/src/db/drizzle-manifest.generated.ts'],
  },
  {
    store: 'report_values',
    kind: 'runtime-table',
    row: 'daemon-observed-runtime',
    creatorSites: ['apps/daemon/src/db/drizzle-manifest.generated.ts'],
  },
  {
    store: '__new_reports',
    kind: 'runtime-table',
    row: null,
    creatorSites: ['apps/daemon/src/db/drizzle-manifest.generated.ts'],
    notEntityState:
      'The name the daemon migration 20261202200600_machine-reports rebuilds `reports` under, renamed to `reports` in the same migration. It never exists after the migration commits.',
  },
  // Managed harness installs (POD-7268): release folders, receipts and their ledger.
  {
    store: '<stateDir>/harnesses',
    kind: 'filesystem',
    row: 'machine',
    writeSites: [
      'apps/daemon/src/installs/service.ts',
      'packages/harness/src/inventory/command-install.ts',
      'packages/harness/src/inventory/install-ledger.ts',
      'packages/harness/src/inventory/install-receipt.ts',
      'packages/harness/src/inventory/managed-install.ts',
      'packages/harness/src/inventory/release-archive.ts',
    ],
  },
  ...(
    ['managed_install', 'rejected_release', 'session_install', 'home_edit', 'install_lock'] as const
  ).map(
    (store): DurableStore => ({
      store,
      kind: 'runtime-table',
      row: 'machine',
      creatorSites: ['packages/harness/src/inventory/install-ledger.ts'],
    }),
  ),
  {
    store: '<stateDir>/command-markers',
    kind: 'filesystem',
    row: null,
    notEntityState:
      "A machine command's restart evidence on the daemon (that a clone, a folder step or an uninstall ran), so a check after a restart reports the same result. The command's record is the server's effect record.",
    writeSites: [
      'apps/daemon/src/machine-commands/clone.ts',
      'apps/daemon/src/machine-commands/folders.ts',
      'apps/daemon/src/machine-commands/uninstall.ts',
    ],
  },
  {
    store: '<stateDir>/command-files',
    kind: 'filesystem',
    row: null,
    notEntityState:
      "A running command's upload progress on the daemon (POD-8060): the digests of the parts the server acknowledged and the done mark, so an upload resumes after a restart. The file itself is stored by the server as machine_command_files.",
    writeSites: ['apps/daemon/src/machine-commands/command-file-writes.ts'],
  },
  // Finished conversation content (POD-9053) and its blob-pack metadata, read through the
  // session's own transcript queries and never written by the change log.
  { store: 'chat_items', kind: 'drizzle-table', row: 'segments' },
  { store: 'chat_packs', kind: 'drizzle-table', row: 'segments' },
  { store: 'chat_bodies', kind: 'drizzle-table', row: 'segments' },
  {
    store: 'item_positions',
    kind: 'runtime-table',
    row: 'daemon-observed-runtime',
    creatorSites: ['apps/daemon/src/db/drizzle-manifest.generated.ts'],
  },
  {
    store: '<stateDir>/chat-body-spool',
    kind: 'filesystem',
    row: 'session-uploads',
    writeSites: ['apps/daemon/src/chat-bodies/spool.ts'],
  },
  {
    store: '<stateDir>/chat-history-spool',
    kind: 'filesystem',
    row: 'session-uploads',
    writeSites: ['apps/daemon/src/chat-history/history-packs.ts'],
  },
  {
    store: '<workspace package dir>',
    kind: 'filesystem',
    row: null,
    notEntityState:
      'A portable workspace package exported for a move or an operator import (POD-9039): a transfer artifact written to an operator-chosen directory, never the live authority for the rows it copies.',
    writeSites: ['apps/server/src/modules/workspace-package/directory.ts'],
  },
  {
    store: '<stateDir>/.server-transfer/hosted-credentials.json',
    kind: 'filesystem',
    row: null,
    notEntityState:
      'The sealed one-time import grant a hosted move holds under the install vault (POD-9041). It is transfer authorization, not workspace data, and is dropped when the move ends.',
    writeSites: ['apps/server/src/modules/server-transfer/hosted-credentials.ts'],
  },
]

/**
 * Files that perform a durable write but store NO durable class of their own —
 * process supervision, caches rebuilt from source, build tooling, and the
 * generic storage primitives the classified stores are built out of.
 *
 * Every entry carries a reason, and the reason is checked for length, because
 * this list is the one place a real store could be hidden by a shrug.
 */
export const NON_CLASS_WRITE_SITES: readonly { readonly file: string; readonly reason: string }[] =
  [
    {
      file: 'apps/daemon/src/machine-commands/project-hooks.ts',
      reason:
        'Overwrites project-logs/<project hash>/<hook>.log with the latest sandbox script diagnostics. The command reports its result even if the file cannot be written. No state is reconstructed from this log.',
    },
    {
      file: 'apps/web/harness/chat-scroll-recording.ts',
      reason:
        'Records the harness build revision, CPU profiles, scroll timelines and summaries for a benchmark run. These are regenerated measurement outputs.',
    },
    {
      file: 'apps/web/harness/click-test/click-test.ts',
      reason:
        'Writes browser probe and step reports and a click-turn trigger for the test agent when a simulated prompt is missed. Only the test rig consumes them.',
    },
    {
      file: 'apps/daemon/src/sandbox-git/sandbox-git.ts',
      reason:
        "Writes the git and gh wrappers and the git configuration of a cloud sandbox (POD-9341) at every daemon start, from the program itself. No login and no person's data is in them.",
    },
    {
      file: 'packages/harness/src/inventory/sandbox-setup.ts',
      reason:
        "Puts a person's own agent setup (POD-9347) into their sandbox: copies of files that stay on that person's machine, and written again from there.",
    },
    {
      file: 'apps/web/harness/agent-state-recording.ts',
      reason:
        'Creates an output folder for screenshots of synthetic state reports on the sidebar, deck and phone list (POD-9450). The layout harness regenerates them on demand.',
    },
    {
      file: 'apps/web/harness/cloud-settings-shots.ts',
      reason:
        'Screenshot tooling for the Cloud settings page (POD-9339). Writes pictures of seeded records to an output folder the caller names.',
    },
    {
      file: 'apps/mobile/harness/cloud-shots.ts',
      reason:
        "Screenshot tooling for the phone app's cloud controls (POD-9334). Writes pictures of seeded records to an output folder the caller names.",
    },
    {
      file: 'apps/daemon/src/workspace-link-state.ts',
      reason:
        'Persists the daemon link admission and missing/deleted workspace evidence under its run directory so reconnects retain the same safety decision. It contains no workspace documents or independent user record.',
    },
    {
      file: 'apps/server/src/private-child.ts',
      reason:
        'Creates owner-only runtime socket directories and removes stale sockets for private child-process IPC. Process resources, not durable application records.',
    },
    {
      file: 'packages/runtime/src/update-delivery.ts',
      reason:
        'Stages verified release artifact bytes in a temporary download for the installer. Disposable delivery input, not an entity store or the authority for an update operation.',
    },
    {
      file: 'apps/web/harness/hosted-move-shots.ts',
      reason:
        'Writes screenshots of the stubbed hosted-move surfaces to a review directory; review evidence, not live application state or an entity store.',
    },
    {
      file: 'apps/web/harness/turn-line-handover-proof.ts',
      reason:
        'Writes a hand-over measurement report to the requested output path; a review measurement artifact, not a live product store.',
    },
    {
      file: 'apps/server/scripts/workspace-package.ts',
      reason:
        'Development-only CLI that exports or imports a workspace package and writes its optional data key file; a local tooling artifact, not a live product store.',
    },
    {
      file: 'apps/web/harness/connections-settings-shots.ts',
      reason:
        'Writes screenshots of the Settings page for connected assistants from the stubbed web harness into the folder its caller names. It is review evidence, never product data.',
    },
    {
      file: 'apps/web/harness/dock-shell-shots.ts',
      reason:
        'Writes screenshots of the stubbed offline Shell panel to a review directory; no live application state is stored.',
    },
    {
      file: 'apps/web/harness/plan-limit-shots.ts',
      reason:
        'Writes screenshots of stubbed plan-limit settings and refusal states for review; the fixtures make no live requests.',
    },
    {
      file: 'apps/web/harness/stop-notice-shots.ts',
      reason:
        'Writes Stop notice screenshots and their check report against a stubbed web harness. Review evidence, not application records.',
    },
    {
      file: 'apps/web/harness/concertmaster-desktop-shots.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the concertmaster-desktop-shots proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/context-usage-proof.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the context-usage-proof proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/control-help-shots.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the control-help-shots proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/deck-shots.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the deck-shots proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/file-query-shots.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the file-query-shots proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/inventory-refresh-shots.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the inventory-refresh-shots proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/machine-browser-shots.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the machine-browser-shots proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/machine-presence-shots.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the machine-presence-shots proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/managed-installs-shots.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the managed-installs-shots proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/notification-audio-proof.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the notification-audio-proof proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/run-mode-shots.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the run-mode-shots proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/setup-agents-shots.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the setup-agents-shots proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/setup-shots.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the setup-shots proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/sidebar-fold-proof.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the sidebar-fold-proof proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/mobile/harness/work-run-capture.ts',
      reason:
        'Writes layout observations and captures for the phone work-run proof; review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/mobile/scripts/ios-release.ts',
      reason:
        'Release tooling: records the next iOS build number in the CI environment file and its own build metadata; build bookkeeping, not an application record.',
    },
    {
      file: 'apps/mobile/scripts/startup-report.ts',
      reason:
        'Writes an explicitly requested phone startup measurement report to the given path; a measurement output, not a product store.',
    },
    {
      file: 'apps/cli/src/activation-handoff.ts',
      reason:
        'Creates the log folder of a detached activation handoff so its output has somewhere to go; diagnostic logs, not an entity class.',
    },
    {
      file: 'apps/daemon/src/desktop/desktop.ts',
      reason:
        "Creates one virtual desktop's private runtime folder and its X authority cookie for the session's display (POD-7526); process supervision, removed with the desktop.",
    },
    {
      file: 'apps/daemon/src/desktop/home.ts',
      reason:
        "Creates a person's desktop home folders where the desktop's apps keep their files (POD-7732); the apps' own data, as a working tree is, not a Podium entity class.",
    },
    {
      file: 'apps/daemon/src/desktop/manager.ts',
      reason:
        'Creates the private folder the per-session virtual desktops run in (POD-7526); process supervision for the displays, not a durable record.',
    },
    {
      file: 'apps/daemon/src/machine-commands/branch-transfer.ts',
      reason:
        'Stages a git bundle in a private temporary folder and uploads it as a command file; the staging is removed after, and the bytes are stored by the server as machine_command_files.',
    },
    {
      file: 'apps/daemon/src/sandbox-work/save.ts',
      reason:
        'Stages packs and conversation archives of a sandbox save in a private folder and uploads them as command files (POD-9333); the folder is removed after, and the server holds the bytes as machine_command_files named by sandbox_saves.',
    },
    {
      file: 'apps/daemon/src/sandbox-work/conversations.ts',
      reason:
        'Writes the archive of a save into the folder of save.ts, and unpacks one into the harness state folder it came from (POD-9333): the harness owns those files.',
    },
    {
      file: 'apps/daemon/src/sandbox-work/restore.ts',
      reason:
        'Reads a saved pack into a temporary folder it removes, and has git write the person’s repository and worktrees (POD-9333).',
    },
    {
      file: 'apps/daemon/src/machine-commands/peek.ts',
      reason:
        'Stages a peek snapshot package in a private temporary folder and uploads it as a command file; the staging is removed after, and the server stores the bytes.',
    },
    {
      file: 'apps/daemon/src/machine-commands/kinds.ts',
      reason:
        'Declares the command-file port, whose writeFile method uploads bytes to the server; the declaration itself writes nothing to disk.',
    },
    {
      file: 'apps/daemon/src/machine-commands/runner.ts',
      reason:
        'Hands a command with no file port a writeFile that refuses; a refusal stub, it writes nothing durable itself.',
    },
    {
      file: 'apps/server/src/modules/machine-queries/pipe.ts',
      reason:
        'Creates the private folder of the socket that passes machine queries between server processes (POD-8030); interprocess plumbing, not a store.',
    },
    {
      file: 'apps/server/src/store/workspace-wake-up-local.ts',
      reason:
        'Creates the private folder of the local wake-up socket between server processes; interprocess plumbing, the socket is removed when the process stops.',
    },
    {
      file: 'apps/server/src/sync-child.ts',
      reason:
        "Creates the private folder of the Sync child's socket; interprocess plumbing, the socket is removed when the child stops.",
    },
    {
      file: 'packages/blob-store/src/testing/local-race-child.ts',
      reason:
        'A child process of the blob-store race test: it writes rendezvous files and results into the test temporary folder; disposable test fixtures.',
    },
    {
      file: 'packages/harness/src/adapters/antigravity/discovery.ts',
      reason:
        "Opens Antigravity's own conversation summaries database READ-ONLY to discover conversations; it writes nothing, and the harness owns that file.",
    },
    {
      file: 'packages/harness/src/inventory/quota-command.ts',
      reason:
        'Writes a temporary probe script for reading a harness quota into a private temporary folder; removed after, it stores nothing.',
    },
    {
      file: 'packages/harness/src/model-probe.ts',
      reason:
        "Builds a temporary working folder to probe a harness's models; disposable, removed after the probe, it stores nothing.",
    },
    {
      file: 'apps/daemon/src/homes/codex-hook-trust.ts',
      reason:
        'Caches the native harness hook-trust probe by exact version and hook flags. Deleting the cache re-runs the probe; it stores no credential or independently authored entity.',
    },
    {
      file: 'apps/server/src/migrations/legacy-snapshot-scrub.ts',
      reason:
        'Rewrites upgrade backup copies of already classified stores to remove retired plaintext credential values after vault import; a backup is a copy, not an independent class.',
    },
    {
      file: 'apps/web/harness/found-login-shots.ts',
      reason:
        'Writes screenshots and disposable fixtures for the found-login review proof; evidence describes the UI and never becomes an authoritative product store.',
    },
    {
      file: 'packages/harness/src/driver/families/codex/engine-host.ts',
      reason:
        'Creates the runtime directory used by the session-owned durable engine attachment; the engine journal is classified at its owner and this adapter adds no record store.',
    },
    {
      file: 'apps/cli/src/cli-doctor.ts',
      reason:
        'Writes an explicitly requested, scrubbed diagnostic report; the output describes existing state and is never read as an authoritative product record.',
    },
    {
      file: 'apps/cli/src/cli-reachability.ts',
      reason:
        'Opens an existing classified database read-only for observation; it creates no table, changes no record and introduces no durable class of its own.',
    },
    {
      file: 'apps/server/scripts/bootstrap-load.ts',
      reason:
        'Opens an existing classified database read-only for observation; it creates no table, changes no record and introduces no durable class of its own.',
    },
    {
      file: 'apps/server/src/migrations/snapshot-verification.ts',
      reason:
        'Opens an existing classified database read-only for observation; it creates no table, changes no record and introduces no durable class of its own.',
    },
    {
      file: 'apps/server/src/sync-worker/read-session.ts',
      reason:
        'Opens an existing classified database read-only for observation; it creates no table, changes no record and introduces no durable class of its own.',
    },
    {
      file: 'packages/harness/src/driver/families/opencode2/pending.ts',
      reason:
        'Opens an existing classified database read-only for observation; it creates no table, changes no record and introduces no durable class of its own.',
    },
    {
      file: 'packages/runtime/src/migration-ledger.ts',
      reason:
        'Opens an existing classified database read-only for observation; it creates no table, changes no record and introduces no durable class of its own.',
    },
    {
      file: 'apps/cli/src/cli-setup.ts',
      reason:
        'Rewrites the already classified installation configuration during setup or import, preserving its existing settings ownership rather than creating a new record store.',
    },
    {
      file: 'apps/server/src/settings-config-import.ts',
      reason:
        'Rewrites the already classified installation configuration during setup or import, preserving its existing settings ownership rather than creating a new record store.',
    },
    {
      file: 'apps/cli/src/cli.ts',
      reason:
        'Writes the temporary pid evidence used by a detached local command; this is process supervision, meaningful only for the running process and not a user entity.',
    },
    {
      file: 'apps/cli/src/install-path.ts',
      reason:
        'Installs shell PATH snippets for the executable in the operator-selected shell configuration; install plumbing is regenerated from the product and owns no entity rows.',
    },
    {
      file: 'apps/cli/src/profile-cli.ts',
      reason:
        'Supplies report-file and directory ports to the explicit profiling command; outputs are measurements of existing state, never authoritative product state.',
    },
    {
      file: 'apps/cli/src/tunnel-cli.ts',
      reason:
        'Downloads the tunnel executable into its installation cache; the binary is replaceable build material and contains no independently authored product record.',
    },
    {
      file: 'apps/daemon/src/github-cli.ts',
      reason:
        'Creates a directory for the selected GitHub CLI execution environment; the caller owns the operation and this module stores no independent product entity.',
    },
    {
      file: 'apps/daemon/src/instance-bootstrap.ts',
      reason:
        'Creates private local socket directories for process communication; socket placement and stale endpoint cleanup are supervision plumbing, not durable user records.',
    },
    {
      file: 'packages/runtime/src/user-socket.ts',
      reason:
        'Creates private local socket directories for process communication; socket placement and stale endpoint cleanup are supervision plumbing, not durable user records.',
    },
    {
      file: 'packages/pty/src/host.ts',
      reason:
        'Creates private local socket directories for process communication; socket placement and stale endpoint cleanup are supervision plumbing, not durable user records.',
    },
    {
      file: 'apps/desktop/scripts/generate-dmg-background.ts',
      reason:
        'Generates packaged application artwork from source; the image bytes are reproducible build outputs rather than an independently owned product store.',
    },
    {
      file: 'apps/desktop/scripts/generate-icons.ts',
      reason:
        'Generates packaged application artwork from source; the image bytes are reproducible build outputs rather than an independently owned product store.',
    },
    {
      file: 'apps/web/scripts/generate-maskable-icon.ts',
      reason:
        'Generates packaged application artwork from source; the image bytes are reproducible build outputs rather than an independently owned product store.',
    },
    {
      file: 'apps/desktop/scripts/verify-remote-join-runtime.ts',
      reason:
        'Creates isolated state directories and captures evidence for the explicitly invoked desktop runtime probe; fixtures are disposable and never become the live product store.',
    },
    {
      file: 'apps/desktop/scripts/verify-server-down-runtime.ts',
      reason:
        'Creates isolated state directories and captures evidence for the explicitly invoked desktop runtime probe; fixtures are disposable and never become the live product store.',
    },
    {
      file: 'apps/desktop/scripts/verify-update-ui-runtime.ts',
      reason:
        'Creates isolated state directories and captures evidence for the explicitly invoked desktop runtime probe; fixtures are disposable and never become the live product store.',
    },
    {
      file: 'apps/server/scripts/chat-history-dry-run.ts',
      reason:
        'Reads the classified database and the transcript lake read-only and prints counts; the file storage it hands the reader refuses every write.',
    },
    {
      file: 'apps/server/scripts/record-builders.ts',
      reason:
        'Reads the classified database through a read-only connection and writes an optional record-builder measurement report; neither creates a new product class.',
    },
    {
      file: 'apps/server/src/gateway/mobile-client-versions.ts',
      reason:
        'Persists a bounded observation history of connecting client builds for compatibility diagnostics; the history describes connections and does not reconstruct entity state.',
    },
    {
      file: 'apps/server/src/migrations/artifact-key-conversion.ts',
      reason:
        'Converts the physical keys or catalogue layout of already classified artifact and transcript bytes during migration; copied bytes retain their existing class and owner.',
    },
    {
      file: 'apps/server/src/migrations/lake-parts-conversion.ts',
      reason:
        'Converts the physical keys or catalogue layout of already classified artifact and transcript bytes during migration; copied bytes retain their existing class and owner.',
    },
    {
      file: 'apps/server/src/migrations/snapshot-catalogue.ts',
      reason:
        'Writes the catalogue of database backup files and their verification metadata; backups are copies of the classified stores, not a new independently owned entity class.',
    },
    {
      file: 'apps/server/src/migrations/store-lifecycle.ts',
      reason:
        'Opens and migrates the container of the already classified database tables; physical database lifecycle owns no second classification of their rows.',
    },
    {
      file: 'apps/mobile/scripts/generate-service-worker.ts',
      reason:
        'Build step: writes the phone website’s sw.js into its export. No product data.',
    },
    {
      file: 'apps/server/src/migrations/backup-update-state.ts',
      reason:
        'Edits a published pre-update backup, never the live database: it removes the update the copy was taken in, so an older server that opens it does not take that update up again.',
    },
    {
      file: 'packages/runtime/src/opencode-store-rescue.ts',
      reason:
        'Moves the opencode harness’s own conversation store out of the program folder an update replaces. A third-party store; Podium keeps nothing of its own in it.',
    },
    {
      file: 'apps/server/src/migrations/superagent-export.ts',
      reason:
        'Exports retired Superagent conversations to user-readable Markdown on upgrade. The server never reads the files back as product state.',
    },
    {
      file: 'apps/server/src/modules/server-transfer/operation.ts',
      reason:
        'Writes optional crash-boundary evidence markers for the isolated transfer probe; the underlying transfer journal and database retain their own existing classifications.',
    },
    {
      file: 'apps/server/src/live/relay.ts',
      reason:
        'Writes optional crash-boundary evidence markers for the isolated transfer probe; the underlying transfer journal and database retain their own existing classifications.',
    },
    {
      file: 'apps/server/src/modules/updates/build-record.ts',
      reason:
        'Stores locally built release bundles and their resumable publisher bookkeeping; these are reproducible deployment artifacts, not independently owned application records.',
    },
    {
      file: 'apps/server/src/modules/updates/dev-bundle.ts',
      reason:
        'Stores locally built release bundles and their resumable publisher bookkeeping; these are reproducible deployment artifacts, not independently owned application records.',
    },
    {
      file: 'apps/server/src/modules/updates/dev-publisher-state.ts',
      reason:
        'Stores locally built release bundles and their resumable publisher bookkeeping; these are reproducible deployment artifacts, not independently owned application records.',
    },
    {
      file: 'apps/server/src/store/executor/lane-intent-audit.ts',
      reason:
        'Appends an opt-in diagnostic log of query-lane intent; it describes database operations and is never read to reconstruct authoritative entity state.',
    },
    {
      file: 'packages/api-types/build.ts',
      reason:
        'Generates type declarations or protocol fixture vectors from source; these reproducible build outputs carry no independently authored durable product class.',
    },
    {
      file: 'packages/protocol/scripts/generate-server-locate-vectors.ts',
      reason:
        'Generates type declarations or protocol fixture vectors from source; these reproducible build outputs carry no independently authored durable product class.',
    },
    {
      file: 'packages/blob-store/src/local.ts',
      reason:
        'Generic local blob-storage primitive; callers choose namespaces and classify the artifact or transcript bytes they store, while this adapter owns no independent record class.',
    },
    {
      file: 'packages/harness/src/adapters/claude-code/keychain-lock.ts',
      reason:
        'A temporary filesystem lock serializes access to the native keychain; it carries no credential value or independently owned product record.',
    },
    {
      file: 'packages/harness/src/inventory/credential-store.ts',
      reason:
        'Generic guarded credential-file adapter; the harness home and credential owner are selected and classified by the caller, and the primitive creates no separate entity class.',
    },
    {
      file: 'packages/issue-client/src/commands.ts',
      reason:
        'Downloads an existing authorized artifact to the destination explicitly requested by the caller; the copy keeps its artifact classification rather than creating server state.',
    },
    {
      file: 'packages/runtime/src/config-write-lock.ts',
      reason:
        'Creates process-scoped lock directories and holder metadata to serialize access to already classified installation state; locks are operational exclusion, not independently owned records.',
    },
    {
      file: 'packages/runtime/src/instance-guard.ts',
      reason:
        'Creates process-scoped lock directories and holder metadata to serialize access to already classified installation state; locks are operational exclusion, not independently owned records.',
    },
    {
      file: 'packages/runtime/src/daemon-health.ts',
      reason:
        'Writes the current process health observation for its local supervisor; a subsequent probe replaces it and it is not an authoritative product record.',
    },
    {
      file: 'packages/runtime/src/desktop-payload-startup.ts',
      reason:
        'Persists the running process endpoint, payload staging or update/restart recovery markers; installation supervision is local operational state and creates no independently owned application entity.',
    },
    {
      file: 'packages/runtime/src/legacy-daemon-update.ts',
      reason:
        'Persists the running process endpoint, payload staging or update/restart recovery markers; installation supervision is local operational state and creates no independently owned application entity.',
    },
    {
      file: 'packages/runtime/src/machine-update-control.ts',
      reason:
        'Persists the running process endpoint, payload staging or update/restart recovery markers; installation supervision is local operational state and creates no independently owned application entity.',
    },
    {
      file: 'packages/runtime/src/machine-update-headless.ts',
      reason:
        'Persists the running process endpoint, payload staging or update/restart recovery markers; installation supervision is local operational state and creates no independently owned application entity.',
    },
    {
      file: 'packages/runtime/src/machine-update.ts',
      reason:
        'Persists the running process endpoint, payload staging or update/restart recovery markers; installation supervision is local operational state and creates no independently owned application entity.',
    },
    {
      file: 'packages/runtime/src/machine-supervisor.ts',
      reason:
        'Persists the running process endpoint, payload staging or update/restart recovery markers; installation supervision is local operational state and creates no independently owned application entity.',
    },
    {
      file: 'packages/runtime/src/parent-control.ts',
      reason:
        'Persists the running process endpoint, payload staging or update/restart recovery markers; installation supervision is local operational state and creates no independently owned application entity.',
    },
    {
      file: 'packages/runtime/src/parent-process.ts',
      reason:
        'Persists the running process endpoint, payload staging or update/restart recovery markers; installation supervision is local operational state and creates no independently owned application entity.',
    },
    {
      file: 'packages/runtime/src/loop-minute-sink.ts',
      reason:
        'Writes bounded runtime measurements or explicit profiling evidence; these observations describe existing execution and are never a source of truth for product records.',
    },
    {
      file: 'packages/runtime/src/loop-profile-capture.ts',
      reason:
        'Writes bounded runtime measurements or explicit profiling evidence; these observations describe existing execution and are never a source of truth for product records.',
    },
    {
      file: 'packages/runtime/src/release-build-timing.ts',
      reason:
        'Writes bounded runtime measurements or explicit profiling evidence; these observations describe existing execution and are never a source of truth for product records.',
    },
    {
      file: 'packages/runtime/src/stall-watch.ts',
      reason:
        'Writes bounded runtime measurements or explicit profiling evidence; these observations describe existing execution and are never a source of truth for product records.',
    },
    {
      file: 'packages/runtime/src/update-signing-key.ts',
      reason:
        'Opens the classified installation secret store to select update signing material; key ownership stays with that existing secret store and is not duplicated by this helper.',
    },
    {
      file: 'apps/web/harness/account-switch-proof.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the account-switch-proof proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/admin-area-shots.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the admin-area-shots proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/capture-issue-records.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the capture-issue-records proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/capture-terminal-first-frame.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the capture-terminal-first-frame proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/command-execution-proof.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the command-execution-proof proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/conversation-stream-ab.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the conversation-stream-ab proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/device-search.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the device-search proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/fast-scroll.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the fast-scroll proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/full-screen-click-profile.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the full-screen-click-profile proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/full-screen-profile-analyze.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the full-screen-profile-analyze proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/full-screen-profile.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the full-screen-profile proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/heap-owners.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the heap-owners proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/issue-board-controls.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the issue-board-controls proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/issue-board-proof.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the issue-board-proof proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/issue-chips-proof.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the issue-chips-proof proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/live-sidebar-profile.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the live-sidebar-profile proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/message-quote-focus.browser.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the message-quote-focus.browser proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/old-vs-new-cpu.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the old-vs-new-cpu proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/pool-memory.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the pool-memory proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/refreshing-shots.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the refreshing-shots proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/selection-runtime.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the selection-runtime proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/sidebar-acceptance.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the sidebar-acceptance proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/sidebar-actions-proof.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the sidebar-actions-proof proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/sidebar-renderer-proof.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the sidebar-renderer-proof proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/sidebar-search-proof.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the sidebar-search-proof proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/speed-gate.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the speed-gate proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/transcript-window-proof.ts',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the transcript-window-proof proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'apps/web/harness/working-mark-style.tsx',
      reason:
        'Writes captures, measurement reports or disposable fixtures for the working-mark-style proof; these are review evidence, not a live product store or an entity authority.',
    },
    {
      file: 'packages/runtime/src/run-registry.ts',
      reason:
        'Pidfiles under `<stateDir>/run` and the detached-component logs under `<stateDir>/logs`. Process supervision: a pidfile describes a RUNNING PROCESS, is meaningless after a reboot, and names nothing anybody owns.',
    },
    {
      file: 'packages/logger/src/node/file-sink.ts',
      reason:
        'Appends NDJSON log records to `<stateDir>/logs/<role>.ndjson` and rotates them 10 MB x 5 (POD-1901). Logs are a DESCRIPTION of what a process did, not a store of anything the product owns: nothing reads them back to reconstruct state, every record is derived from something already durable elsewhere, and the rotation policy exists precisely because the oldest ones are meant to be destroyed on a schedule. The sink names no entity and has no schema — it is handed a path by packages/runtime/src/logging.ts and writes whatever record it is given.',
    },
    {
      file: 'packages/runtime/src/crash-store.ts',
      reason:
        'Crash events under `<stateDir>/logs/crashes` (POD-1902) — one JSON file per client crash, holding the error and the ring-buffer snapshot that preceded it. Same family as the log sink above, and excused for the same reasons made concrete: a crash event DESCRIBES a failure that already happened, nothing reads one back to reconstruct state, and the store enforces its own destruction (last 50 events or 30 days, whichever bites first), so the oldest are meant to disappear on a schedule. It names no entity, has no schema anything joins against, and an empty crash dir is indistinguishable from a fresh install.',
    },
    {
      file: 'packages/runtime/src/transfer-lifecycle.ts',
      reason:
        'Atomically rewrites the already-classified host config and daemon identity during a server-role transfer, plus a transfer-scoped rollback copy that is deleted after the operation. It introduces no independently owned durable entity.',
    },
    {
      file: 'packages/runtime/src/connectivity.ts',
      reason:
        '`<stateDir>/connectivity.json` is a cache of the last reachability probe, rewritten on every check and correct only for an instant. Deleting it changes nothing except that the next probe has no prior to compare against.',
    },
    {
      file: 'packages/runtime/src/sqlite/index.ts',
      reason:
        'The SQLite driver seam itself — it opens whatever database it is handed. The classes live in the tables, and the callers that own those tables are the entries above.',
    },
    {
      file: 'packages/pty/src/host-bin.ts',
      reason:
        'In a source checkout, builds the vendored Rust podium-host with cargo into `<cache>/podium/podium-host-src/<source hash>`. A build cache keyed on the source it was built from is not state: it names no entity, is byte-identical for every build of that source, and is rebuilt if deleted.',
    },
    {
      file: 'apps/server/src/migrations/restore.ts',
      reason:
        'Restores a backup by COPYING database files — the backup over the live database, and the replaced database to a timestamped sibling. A copy of a classified store is that store, not a new one, and the only row it writes is the re-minted `feed_identity` (classified above, ADR 2 D1). Deliberately creates no schema: the doc comment on `remintRestoredEpoch` records why `CREATE TABLE IF NOT EXISTS` here would leave the restored server unable to boot.',
    },
    {
      file: 'packages/telemetry/src/queue.ts',
      reason:
        'The opt-in telemetry spool, whose contents are events already leaving the instance under the telemetry consent gate rather than durable product state. It is drained and truncated, and an empty queue is indistinguishable from a fresh one.',
    },
    {
      file: 'apps/cli/src/cli-spawn.ts',
      reason:
        'Writes the spawn wrapper scripts and log redirection a detached component needs at launch. Process plumbing, regenerated on every spawn.',
    },
    {
      file: 'apps/cli/src/cli-systemd.ts',
      reason:
        'Renders systemd unit files into the user unit directory. Deployment configuration OUTSIDE the state dir, owned by the host’s init system and reproducible from `scripts/render-systemd.ts`.',
    },
    {
      file: 'apps/cli/src/cli-lifecycle.ts',
      reason:
        'Writes ONE file, and only when a human asks for it: the `podium logs export-crash --out FILE` support bundle (POD-1902). The bytes are a read-only copy of crash events already excused above, rendered to a path the operator chose — normally outside the state dir entirely — so the bundle is an OUTPUT of the CLI rather than a store the instance keeps. Nothing reads it back; deleting it loses nothing that is not still in the crash dir.',
    },
    {
      file: 'apps/cli/src/podium-update.ts',
      reason:
        'Stages downloaded release binaries and a VERSION marker during self-update. Installation artefacts, replaced wholesale by the next update.',
    },
    {
      file: 'apps/daemon/src/update-install.ts',
      reason:
        'Stages downloaded grant artifacts beside the installed daemon and swaps the release tree. These installation bytes are replaced wholesale by the next update and are not Podium product state or an entity class.',
    },
    {
      file: 'packages/runtime/src/update-install.ts',
      reason:
        'Provides the shared atomic release-tree swap used by daemon and coordinator delivery. The staged and rollback bytes are installation artifacts replaced wholesale by the next update, not Podium product state or an entity class.',
    },
    {
      file: 'apps/daemon/src/control/exec.ts',
      reason:
        'Runs an operator-requested command in a workspace; any bytes it writes are the COMMAND’s, in the user’s own repo, and are governed by that repo rather than by this matrix.',
    },
    {
      file: 'apps/daemon/src/control/session.ts',
      reason:
        'Prepares the working directory and scratch files a session needs at spawn. The durable session state is the `sessions` row and the spool, both classified above.',
    },
    {
      file: 'apps/server/src/modules/files/registry.ts',
      reason:
        'Serves and stages files the operator explicitly points at inside their own repos. The bytes are the repo’s, not the instance’s; what Podium stores about them is the artifact row.',
    },
    {
      file: 'apps/desktop/scripts/stage-sidecar.ts',
      reason:
        'BUILD tooling — stages the sidecar binary into the Tauri bundle. Runs at package time, never at runtime, and writes into the build output.',
    },
    {
      file: 'apps/mobile/scripts/patch-web-html.ts',
      reason:
        'BUILD tooling — patches the built web index.html for the mobile shell. Runs at package time and writes into the build output.',
    },
    {
      file: 'apps/mobile/scripts/generate-web-icons.ts',
      reason:
        'BUILD tooling — renders assets/icon.svg into the installed-app icons, launch images and manifest under assets/ and public/icons/ (POD-366, POD-392). Run by hand after the SVG changes; the outputs are committed so the normal build never needs sharp, and nothing is written at runtime.',
    },
    {
      file: 'apps/web/scripts/generate-login-ascii.ts',
      reason:
        'BUILD tooling — generates a static ASCII asset checked into the web app. Runs by hand, writes source, and stores nothing at runtime.',
    },
    {
      file: 'packages/harness/src/discovery/providers/codex-state.ts',
      reason:
        'Opens a THIRD-PARTY harness database read-only to discover its sessions. Another product’s store, on the user’s own disk; Podium classifies what it derives from it (the discovery cache and the conversation registry), not the foreign file.',
    },
    {
      file: 'packages/harness/src/opencode/db.ts',
      reason:
        'Opens the opencode harness’s own database read-only for discovery. A third-party store, for the same reason as the codex one.',
    },
    {
      file: 'packages/sync/src/adapters/indexeddb/store.ts',
      reason:
        'The browser replica’s IndexedDB adapter. Its object stores hold the same replica cache and outbox the mobile SQLite adapter holds, and those two classes (`replica-cursor`, `client-outbox`) are already declared.',
    },
    {
      file: 'packages/sync/src/adapters/mobile-sqlite/store.ts',
      reason:
        'The mobile replica adapter’s open/read/write seam. The tables it creates are enumerated as runtime-table entries above.',
    },
    {
      file: 'apps/daemon/src/server-transfer.ts',
      reason:
        "Receives a server move's workspace package under `<stateDir>/.server-transfer` (POD-9043), has the server's importer build a candidate state folder from it, and moves the candidate's files into place on promote. The package and the candidate are the already-classified stores they carry (the database's rows, artifacts, uploads, transcripts, command files), plus a per-transfer lock, stage journal and promotion inventory that exist only for the duration of the move and are deleted on abort. A staged store is that store, not a new entity class (same shape as `migrations/restore.ts`).",
    },
    {
      file: 'apps/server/src/modules/server-transfer/lock.ts',
      reason:
        'An exclusive-create coordination lock for one source-side transfer. It owns no product entity, is meaningful only while the coordinator process is active, and stale locks are rejected or cleared through the transfer journal recovery path.',
    },
    {
      file: 'apps/server/src/modules/server-transfer/target-import.ts',
      reason:
        "Imports a server move's workspace package into a candidate state folder inside the target's move stage (POD-9043): a fresh database migrated by the store, the installation section and the workspace's rows and files through the workspace package importer. The candidate is the already-classified stores it builds, not a new entity class.",
    },
    {
      file: 'apps/server/src/modules/server-transfer/service.ts',
      reason:
        'Orchestrates the source side of a server transfer and delegates package, journal and lock writes to the classified modules above before driving the daemon RPC path. It is listed because the source scanner sees its storage collaborators, but it writes no independent durable store.',
    },
  ]

// ---------------------------------------------------------------------------
// The scanners — pure functions over source text, so `--probe` can plant fixtures
// ---------------------------------------------------------------------------

/** Table names declared with drizzle's `sqliteTable('name', …)`. */
export function drizzleTables(source: string): string[] {
  return [...source.matchAll(/sqliteTable\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1] as string)
}

/**
 * Strip `//` and block comments before scanning for EXECUTED SQL.
 *
 * POD-1246: `restore.ts` explains at length why `CREATE TABLE IF NOT EXISTS
 * feed_identity` is the WRONG fix and does not do it — and the scanner read that
 * prose as a create site, demanding a declaration for a table the file never
 * creates. A detector that cannot tell code from a comment about code turns
 * "document the rejected alternative" into a lint failure, which teaches people
 * to stop writing the explanation.
 *
 * Comments cannot create tables, so nothing real is lost. String literals are
 * left alone: `db.exec('CREATE TABLE …')` is exactly what this must still see.
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

/**
 * Table names in an executed `CREATE TABLE` / `CREATE VIRTUAL TABLE`, including
 * the `${CONST}` form — the mobile replica names all four of its tables that
 * way, and a scanner that only understood literals would report a clean file.
 */
export function runtimeTables(source: string): string[] {
  const code = stripComments(source)
  const consts = new Map<string, string>()
  for (const m of code.matchAll(/(?:export\s+)?const\s+(\w+)\s*=\s*['"]([^'"]+)['"]/g)) {
    consts.set(m[1] as string, m[2] as string)
  }
  const names: string[] = []
  for (const m of code.matchAll(
    /CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\b\s*)?(\$\{(\w+)\}|[`"']?(?!IF\b)(\w+)[`"']?)/gi,
  )) {
    const viaConst = m[2] ? consts.get(m[2]) : undefined
    const name = viaConst ?? m[3]
    if (name) names.push(name)
  }
  return names
}

/** Does this file perform a durable write — filesystem or database open? */
export function isDurableWriteSite(source: string): boolean {
  return /\b(writeFileSync|appendFileSync|mkdirSync|writeFile\(|appendFile\(|mkdir\(|openDatabase\(|new Database\()/.test(
    source,
  )
}

const SCANNED_ROOTS = ['apps', 'packages', 'services'] as const
const SCHEMA_FILES = [
  'apps/server/src/migrations/schema.ts',
  'packages/sync/src/adapters/sqlite/schema.ts',
] as const

/** Source files the gate reads: non-test TypeScript under the scanned roots. */
export function sourceFiles(root = ROOT): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry === 'node_modules' || entry === 'dist' || entry === '.git') continue
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.endsWith('.ts') && !entry.endsWith('.tsx')) continue
      const rel = relative(root, full)
      if (/\.test\.|\.spec\.|(^|\/)(test|tests|__tests__|fixtures)\//.test(rel)) continue
      // `*-spec.ts` are runner-neutral CONFORMANCE SPECS imported only by tests
      // (`packages/runtime/src/sqlite/*-spec.ts`), which open scratch databases
      // under the OS temp dir. They are test support that happens not to be
      // named `.test.ts`; §3's own excuse list would be the wrong home, because
      // nothing in the product runs them.
      if (/test-support|test-hermetic|\.bench\.|-spec\.ts$/.test(rel)) continue
      out.push(rel)
    }
  }
  for (const r of SCANNED_ROOTS) walk(join(root, r))
  return out.sort()
}

// ---------------------------------------------------------------------------
// §1 — every drizzle table is declared, and every declared one still exists
// ---------------------------------------------------------------------------

export function checkDrizzleTables(
  schemas: readonly { readonly file: string; readonly source: string }[],
  inventory: readonly DurableStore[] = DURABLE_STORES,
): Finding[] {
  const findings: Finding[] = []
  const declared = new Set(inventory.filter((s) => s.kind === 'drizzle-table').map((s) => s.store))
  const live = new Set<string>()
  for (const { file, source } of schemas) {
    for (const table of drizzleTables(source)) {
      live.add(table)
      if (!declared.has(table)) {
        findings.push({
          check: 'drizzle-table-undeclared',
          where: `${file} → ${table}`,
          detail:
            'A durable table with no entry in DURABLE_STORES. Add one naming the matrix row that classifies it, or a written reason it is not an entity class.',
        })
      }
    }
  }
  for (const table of declared) {
    if (!live.has(table)) {
      findings.push({
        check: 'drizzle-table-stale',
        where: table,
        detail:
          'DURABLE_STORES declares a drizzle table that no schema file declares any more. A stale entry keeps a classification alive for a store that is gone, and hides the next one that goes missing.',
      })
    }
  }
  return findings
}

// ---------------------------------------------------------------------------
// §2 — tables created at runtime, in databases drizzle never sees
// ---------------------------------------------------------------------------

/**
 * The MIGRATION LEDGER carries every historical `CREATE TABLE` as embedded SQL
 * text, so scanning it would re-report all 65 drizzle tables as if they were
 * runtime-created — and worse, would report tables that were dropped ten
 * migrations ago. It is excluded by path, and safely: those statements are
 * generated FROM the drizzle schemas that §1 already enumerates, so nothing can
 * enter the database through the ledger without first entering a schema file.
 */
const MIGRATION_LEDGER = /^apps\/server\/src\/migrations\/(drizzle|.*\.generated\.ts)/

export function checkRuntimeTables(
  files: readonly { readonly file: string; readonly source: string }[],
  inventory: readonly DurableStore[] = DURABLE_STORES,
): Finding[] {
  const declared = inventory.filter((store) => store.kind === 'runtime-table')
  const findings: Finding[] = []
  for (const { file, source } of files) {
    if (MIGRATION_LEDGER.test(file)) continue
    for (const table of runtimeTables(source)) {
      if (
        !declared.some(
          (store) =>
            store.store === table &&
            (store.creatorSites === undefined || store.creatorSites.includes(file)),
        )
      ) {
        findings.push({
          check: 'runtime-table-undeclared',
          where: `${file} → ${table}`,
          detail:
            'A table created by executed SQL, which no drizzle schema mentions and no schema-keyed gate can see. Declare it in DURABLE_STORES.',
        })
      }
    }
  }
  return findings
}

// ---------------------------------------------------------------------------
// §3 — every module that writes durable bytes is accounted for
// ---------------------------------------------------------------------------

export function checkWriteSites(
  files: readonly { readonly file: string; readonly source: string }[],
  inventory: readonly DurableStore[] = DURABLE_STORES,
  nonClass: readonly { readonly file: string; readonly reason: string }[] = NON_CLASS_WRITE_SITES,
): Finding[] {
  const accounted = new Set<string>()
  for (const store of inventory) for (const site of store.writeSites ?? []) accounted.add(site)
  const excused = new Map(nonClass.map((n) => [n.file, n.reason]))
  const findings: Finding[] = []
  for (const { file, source } of files) {
    if (SCHEMA_FILES.includes(file as (typeof SCHEMA_FILES)[number])) continue
    if (!isDurableWriteSite(source)) continue
    if (accounted.has(file)) continue
    const reason = excused.get(file)
    if (reason === undefined) {
      findings.push({
        check: 'write-site-unaccounted',
        where: file,
        detail:
          'This module writes durable bytes (filesystem or database) and appears on no DURABLE_STORES entry and in no NON_CLASS_WRITE_SITES entry. THIS is the check that would have caught pspec: a class can exist entirely outside every schema, but it cannot exist without a module that writes it.',
      })
      continue
    }
    if (reason.length < 60) {
      findings.push({
        check: 'write-site-excuse-too-thin',
        where: file,
        detail:
          'Excused from classification with a reason too short to be one. An unexplained excuse is where a real store hides.',
      })
    }
  }
  for (const [file] of excused) {
    if (!files.some((f) => f.file === file)) {
      findings.push({
        check: 'write-site-excuse-stale',
        where: file,
        detail:
          'NON_CLASS_WRITE_SITES excuses a file that no longer exists in the scanned source. Stale excuses accumulate until the list stops describing the repo.',
      })
    }
  }
  return findings
}

// ---------------------------------------------------------------------------
// §4 — MEMBERSHIP: the row must EXIST, not merely resolve
// ---------------------------------------------------------------------------

export function checkMatrixMembership(
  inventory: readonly DurableStore[] = DURABLE_STORES,
  index: ReadonlyMap<string, unknown> = OWNERSHIP_MATRIX_INDEX,
): Finding[] {
  const findings: Finding[] = []
  const seen = new Set<string>()
  for (const store of inventory) {
    const key = `${store.kind}:${store.store}`
    if (seen.has(key)) {
      findings.push({
        check: 'store-declared-twice',
        where: key,
        detail: 'Two entries for one store. Whichever is read second silently wins.',
      })
    }
    seen.add(key)

    if (store.row !== null && store.notEntityState !== undefined) {
      findings.push({
        check: 'store-classified-and-excused',
        where: key,
        detail: 'An entry claims both a matrix row and a reason it is not an entity class.',
      })
    }
    if (store.row === null) {
      if ((store.notEntityState ?? '').length < 60) {
        findings.push({
          check: 'store-unclassified-without-reason',
          where: key,
          detail:
            'A durable store with no matrix row and no written reason. This is the exact state POD-385 found fourteen times, and it reads green everywhere else because `visibilityClassOf` answers `personal` for a class it has never heard of.',
        })
      }
      continue
    }
    // The membership assertion itself. NOT `visibilityClassOf`, which is total
    // and would answer `personal` for a row id that does not exist — the POD-731
    // typo and the POD-385 missing class are the same failure through that lens.
    if (!index.has(store.row)) {
      findings.push({
        check: 'store-names-a-row-that-does-not-exist',
        where: `${key} → ${store.row}`,
        detail:
          'The named matrix row is absent from OWNERSHIP_MATRIX_INDEX. A misspelled row id resolves `personal` through `visibilityClassOf` and passes every classification test there is; only a membership check can see it.',
      })
    }
  }
  return findings
}

// ---------------------------------------------------------------------------
// Running it against the repo
// ---------------------------------------------------------------------------

export function readSources(files: readonly string[], root = ROOT) {
  return files.map((file) => ({ file, source: readFileSync(join(root, file), 'utf8') }))
}

export function auditRepo(root = ROOT): Finding[] {
  const files = readSources(sourceFiles(root), root)
  const schemas = readSources(SCHEMA_FILES, root)
  return [
    ...checkDrizzleTables(schemas),
    ...checkRuntimeTables(files),
    ...checkWriteSites(files),
    ...checkMatrixMembership(),
  ]
}

// ---------------------------------------------------------------------------
// The probe — every check must be able to say YES, and to stay quiet when clean
// ---------------------------------------------------------------------------

const ROW_THAT_EXISTS = 'advisory-locks'

/**
 * Planted fixtures, one per check, plus the clean counterfactual for each. A
 * check that fires on everything is as useless as one that fires on nothing, so
 * both halves are asserted.
 */
export function probe(): Finding[] {
  const fail: Finding[] = []
  const expect = (name: string, dirty: Finding[], clean: Finding[]): void => {
    if (dirty.length === 0) {
      fail.push({ check: name, where: '<probe>', detail: 'planted violation NOT detected' })
    }
    if (clean.length > 0) {
      fail.push({
        check: name,
        where: '<probe>',
        detail: `fired on the clean fixture: ${clean.map((f) => f.check).join(', ')}`,
      })
    }
  }

  const oneEntry: DurableStore[] = [
    { store: 'declared_table', kind: 'drizzle-table', row: ROW_THAT_EXISTS },
  ]

  expect(
    'drizzle-table-undeclared',
    checkDrizzleTables(
      [{ file: '<probe>', source: `sqliteTable("brand_new_table", {})` }],
      oneEntry,
    ),
    checkDrizzleTables(
      [{ file: '<probe>', source: `sqliteTable("declared_table", {})` }],
      oneEntry,
    ),
  )

  expect(
    'drizzle-table-stale',
    checkDrizzleTables([{ file: '<probe>', source: '' }], oneEntry),
    checkDrizzleTables(
      [{ file: '<probe>', source: `sqliteTable('declared_table', {})` }],
      oneEntry,
    ),
  )

  const runtimeEntry: DurableStore[] = [
    { store: 'declared_cache', kind: 'runtime-table', row: ROW_THAT_EXISTS },
  ]
  expect(
    'runtime-table-undeclared',
    checkRuntimeTables(
      [{ file: '<probe>', source: 'db.exec(`CREATE TABLE IF NOT EXISTS secret_spool (x)`)' }],
      runtimeEntry,
    ),
    checkRuntimeTables(
      [{ file: '<probe>', source: 'db.exec(`CREATE TABLE IF NOT EXISTS declared_cache (x)`)' }],
      runtimeEntry,
    ),
  )

  // The `${CONST}` form: the mobile replica writes all four of its tables this
  // way, so a scanner blind to it would report that file clean.
  expect(
    'runtime-table-interpolated',
    checkRuntimeTables(
      [
        {
          file: '<probe>',
          source:
            "const SPOOL_TABLE = 'undeclared_spool'\ndb.exec(`CREATE TABLE IF NOT EXISTS ${SPOOL_TABLE} (x)`)",
        },
      ],
      runtimeEntry,
    ),
    checkRuntimeTables(
      [
        {
          file: '<probe>',
          source: "const T = 'declared_cache'\ndb.exec(`CREATE TABLE IF NOT EXISTS ${T} (x)`)",
        },
      ],
      runtimeEntry,
    ),
  )

  const writeInventory: DurableStore[] = [
    {
      store: 'declared_store',
      kind: 'filesystem',
      row: ROW_THAT_EXISTS,
      writeSites: ['known/writer.ts'],
    },
  ]
  const excuse = [
    {
      file: 'excused/writer.ts',
      reason:
        'A reason long enough to be an actual explanation of why this module writes bytes that are not durable product state at all.',
    },
  ]
  expect(
    'write-site-unaccounted',
    checkWriteSites(
      [{ file: 'brand/new-writer.ts', source: 'writeFileSync(p, x)' }],
      writeInventory,
      excuse,
    ),
    checkWriteSites(
      [
        { file: 'known/writer.ts', source: 'writeFileSync(p, x)' },
        { file: 'excused/writer.ts', source: 'mkdirSync(d)' },
        { file: 'reader/only.ts', source: 'readFileSync(p)' },
      ],
      writeInventory,
      excuse,
    ),
  )

  expect(
    'write-site-excuse-too-thin',
    checkWriteSites([{ file: 'thin/writer.ts', source: 'writeFileSync(p, x)' }], writeInventory, [
      { file: 'thin/writer.ts', reason: 'not state' },
    ]),
    checkWriteSites(
      [{ file: 'excused/writer.ts', source: 'writeFileSync(p, x)' }],
      writeInventory,
      excuse,
    ),
  )

  expect(
    'write-site-excuse-stale',
    checkWriteSites([], writeInventory, excuse),
    checkWriteSites(
      [{ file: 'excused/writer.ts', source: 'writeFileSync(p, x)' }],
      writeInventory,
      excuse,
    ),
  )

  // §4's two failure shapes — the missing class and the mistyped row id. Both
  // resolve to `personal` through `visibilityClassOf`; only membership sees them.
  expect(
    'store-names-a-row-that-does-not-exist',
    checkMatrixMembership([{ store: 'x', kind: 'drizzle-table', row: 'advisory-loks' }]),
    checkMatrixMembership([{ store: 'x', kind: 'drizzle-table', row: ROW_THAT_EXISTS }]),
  )

  expect(
    'store-unclassified-without-reason',
    checkMatrixMembership([{ store: 'x', kind: 'drizzle-table', row: null }]),
    checkMatrixMembership([
      {
        store: 'x',
        kind: 'drizzle-table',
        row: null,
        notEntityState:
          'A reason long enough to be a real explanation of why this store is not a class anybody owns or reads.',
      },
    ]),
  )

  expect(
    'store-declared-twice',
    checkMatrixMembership([
      { store: 'x', kind: 'drizzle-table', row: ROW_THAT_EXISTS },
      { store: 'x', kind: 'drizzle-table', row: ROW_THAT_EXISTS },
    ]),
    checkMatrixMembership([
      { store: 'x', kind: 'drizzle-table', row: ROW_THAT_EXISTS },
      { store: 'x', kind: 'runtime-table', row: ROW_THAT_EXISTS },
    ]),
  )

  return fail
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const isMain = (): boolean => {
  const entry = process.argv[1]
  return entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url)
}

if (isMain()) {
  const wants = (flag: string): boolean => process.argv.includes(flag)

  // The probe runs FIRST, always, even without the flag: a green audit from an
  // instrument that cannot say YES is not evidence of anything.
  const probeFailures = probe()
  if (probeFailures.length > 0) {
    console.error('durable-class audit: THE INSTRUMENT IS BROKEN — checks that cannot say YES:')
    for (const f of probeFailures) console.error(`  ${f.check}  ${f.where}\n      ${f.detail}`)
    process.exit(2)
  }
  if (wants('--probe')) {
    console.log(
      'durable-class audit: every check found its planted fixture and spared the clean one',
    )
  }

  const findings = auditRepo()
  if (wants('--json')) {
    console.log(JSON.stringify({ findings }, null, 2))
  } else if (findings.length === 0) {
    console.log(
      `durable-class audit: clean — ${DURABLE_STORES.length} durable stores, every one on the matrix or explained`,
    )
  } else {
    console.error(`durable-class audit: ${findings.length} finding(s)`)
    for (const f of findings) console.error(`  ${f.check}  ${f.where}\n      ${f.detail}`)
  }
  process.exit(findings.length === 0 ? 0 : 1)
}
