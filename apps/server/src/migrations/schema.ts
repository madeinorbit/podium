/**
 * Podium's server schema as drizzle-kit schema-as-code — the
 * source of truth for `drizzle-kit generate`/`check`. Edit this, then
 * `bun run migration:new <name>` to author a migration.
 *
 * NOT declared here, by design:
 *  - `schema_version` — the legacy runner's ledger, which only lingers on a
 *    pre-drizzle database until the boot bridge stamps it (index.ts); and
 *    `__drizzle_migrations` — drizzle's own ledger. Both are excluded via
 *    `tablesFilter` in drizzle.config.ts.
 *  - the FTS5 virtual tables + their shadow tables + the conversations_a*
 *    triggers — created per-boot by the conversations repository, because their
 *    existence is conditional on the runtime SQLite build (never `push`).
 *
 * This is a drizzle-orm import used ONLY for authoring (a devDependency);
 * runtime code never imports drizzle-orm — the applier is drizzle-runner.ts.
 *
 * ENTITY ID COLUMNS CARRY THEIR BRAND (POD-1199), via drizzle's `$type<Brand>()`.
 * Three things about that are easy to get wrong and each fails quietly:
 *
 *  - **`import type`, never a value import.** drizzle-kit reads this file with
 *    its own loader, which cannot resolve `@podium/model` as a value ("No
 *    exports main defined in node_modules/@podium/model/package.json") and dies
 *    before emitting anything. A type-only import is erased first, so it is the
 *    only form that works here.
 *  - **`$type<>()` goes AFTER a literal `.default(…)`.** Ahead of it, the
 *    default's raw string stops typechecking against the brand. That is the
 *    brand doing its job, but a SQL default is a database literal and not a
 *    `UserId`, so the honest placement types the column and leaves the default
 *    as what it is.
 *  - **It emits NO SQL.** `$type` is type-level only; `drizzle-kit generate`
 *    reports no schema change across the whole flip, which is why branding
 *    every column needed no migration.
 *
 * A FOREIGN KEY declares its brands through {@link workspaceRef}, never through
 * drizzle's own `.references()` or `foreignKey()` (POD-1958, POD-7024). drizzle
 * rc.4 types the referenced columns as bare `SQLiteColumn`s, erasing their
 * brands, so every pairing typechecks — an `AutomationId` column could
 * reference a `SessionId` primary key and `bun run typecheck` still exited 0.
 * `workspaceRef` requires each pair of brands to be EQUAL, and the first pair to
 * be the two workspace columns: every key of a workspace table leads with
 * `workspace_id`, so a reference is `(workspace_id, x)` to `(workspace_id, id)`
 * and can never cross into another workspace. See `branded-ref.ts` for why the
 * check is two-directional and where the error lands; `branded-ref.test.ts`
 * refuses a raw `.references(` or `foreignKey(` in this file.
 *
 * EVERY KEY LEADS WITH THE WORKSPACE (POD-6959 design 2.2 and 2.3, POD-7024). A
 * workspace table's primary key, unique constraints and indexes all begin with
 * `workspace_id`; the seven AUTOINCREMENT tables keep their integer `id` as the
 * primary key, a surrogate global to the database, with UNIQUE (workspace_id, id)
 * beside it. `store/workspace-manifest.ts` says which tables are workspace
 * tables; `migrations/workspace-keys.test.ts` holds a migrated database to it.
 *
 * A column NOT branded here carries an `UNBRANDED` doc comment naming whose id
 * space it belongs to — provider-, harness- and transcript-native ids, matching
 * the carve-outs the zod schemas already record. That token is what
 * `scripts/entity-id-audit.ts` reads, and it raises a ratcheted count, so an
 * excuse costs something rather than passing unnoticed.
 *
 * COLUMN MODES AND THE JSON DECISIONS (POD-3254, spec §6 rules 4 and 10). The
 * async-store epic makes these two edits ONCE, here, so that no conversion wave
 * has to touch this file. Neither emits SQL: the full DDL `drizzle-kit generate`
 * produces from this schema is byte-identical before and after, snapshot `ddl`
 * included, which is the check that was actually run rather than an assumption.
 *
 *  - **`mode: 'boolean'` on the 0/1 columns**, derived from the store's
 *    own read and write idioms (`r.x === 1`, `Boolean(r.x)`, `x ? 1 : 0`) rather
 *    than from column names: `sessions.archived`,
 *    `machines.podium_managed`/`.supervised`,
 *    `subscriptions.deliver_nudge`/`.deliver_notify`/`.enabled`,
 *    `issues.needs_human`/`.archived`/`.draft`,
 *    `messages.expects_response`,
 *    `automations.enabled`, `quota_windows.partial`. `sessions.ref_draft` looks
 *    like one and is NOT: its domain type is `number | null`.
 *
 *    THE DEFAULTS STAY SQL LITERALS (sql tag, 0 and 1), AND THAT IS THE TRICK.
 *    `mode` is type-level and the snapshot does not record it — but a default
 *    does, and drizzle-kit emits `.default(false)` as `DEFAULT false`, which
 *    diffs against the `DEFAULT 0` every existing migration wrote and would cost
 *    a table rebuild on SQLite for no behaviour change. A SQL default is a
 *    database literal, the same reason `$type<>` goes after `.default(…)` above.
 *
 *  - JSON payloads stay plain `text`: their contract is to quarantine corrupt
 *    values or pass them straight through, as pinned by the corrupt-blob oracle
 *    (POD-3245). The passthrough columns include
 *    (`settings_audit_events.detail_json`/`.redacted_paths`,
 *    `podium_events.payload`), `workflow_events.payload_json` (no store reader,
 *    by design — the conversion must not add one). A repository reads these as
 *    `string` and parses through the quarantining helper it already uses.
 */

/**
 * THE IDENTITY TABLES (POD-6744, docs/design/people-and-sign-in.md section 1.1).
 * They are defined by the shared identity package, because the cloud defines
 * the same tables on Postgres from the same package, and re-exported here so
 * this server's migration chain creates them. The package holds no migrations.
 */
export {
  countedLimits,
  identityAccount,
  identityInvitation,
  identityMembership,
  identityMembershipEvent,
  identityOneTimeCode,
  identitySession,
  identityUser,
  identityVerification,
  identityWorkspaceRevision,
  rateLimit as identityRateLimit,
} from '@podium/identity/schema/sqlite'

import type {
  AccountId,
  ArtifactId,
  AssistantConnectionId,
  AutomationId,
  AutomationRunId,
  CloudCapacityWait,
  CloudMachinePowerDesired,
  CloudMachinePowerObserved,
  CloudMachinePurpose,
  CloudMachineSize,
  ConversationId,
  CredentialId,
  IssueId,
  IssuePanelItemId,
  MachineId,
  MessageDeliveryStatus,
  MessageHeld,
  MutationId,
  RepoId,
  SessionAgentStateSaved,
  SessionId,
  SubtaskSandbox,
  ThreadId,
  UserId,
  WorkspaceId,
} from '@podium/model'
import { desc, sql } from 'drizzle-orm'
import {
  blob,
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'
// THE WORKSPACE COLUMN is declared once, in the sync adapter's schema, because
// that package cannot import this one and both declare workspace tables
// (POD-7012). A relative import, like `./branded-ref`: drizzle-kit's loader
// resolves relative files but not every package specifier.
import { workspaceColumn } from '../../../../packages/sync/src/adapters/sqlite/schema'
import { workspaceRef } from './branded-ref'

export const sessions = sqliteTable(
  'sessions',
  {
    id: text().$type<SessionId>().notNull(),
    ownerUserId: text('owner_user_id').$type<UserId>().notNull(),
    agentKind: text('agent_kind').notNull(),
    // Resolved launch placement, captured once at spawn.
    model: text(),
    effort: text(),
    /**
     * THE MODEL / EFFORT LAST ASKED FOR AT RUNTIME (POD-3081), as distinct from
     * the launch pair above and from the OBSERVED pair, which has no column at
     * all.
     *
     * WHY THIS ONE IS DURABLE AND `observed_model` IS NOT. The observed pair is
     * re-learned from the transcript tail on every reattach, so a column would
     * be a second copy of something the tail already answers. Nothing re-learns
     * a REQUEST: no harness stamps "the operator asked for gpt-5.1-codex-max"
     * anywhere a reader could find it. Left transient, a successful
     * `sessions.configure` survived exactly as long as the server process, and
     * the session came back displaying the model it was LAUNCHED with while the
     * driver went on answering as the one it was configured to — which is the
     * requested-vs-observed split telling the lie it exists to prevent.
     *
     * NOT the operative value. The driver's own journal is what actually rides
     * the next request and what survives a DAEMON restart; this is the server's
     * durable record of the last change it successfully made. Reconciling the
     * two on bind is POD-3087's, and until it lands the two can only disagree if
     * a driver journal is lost — in which case this column is still the true
     * answer to "what was asked for".
     *
     * NULL = nobody has changed it, and the launch pair is the requested one.
     * Never backfilled from `model`: "launched as X" and "asked for X" are
     * different claims and only one of them was ever made.
     */
    requestedModel: text('requested_model'),
    requestedEffort: text('requested_effort'),
    accountId: text('account_id').$type<AccountId>(),
    /** The credential the session runs on (credential management §4). NULL: none,
     *  or a session from before credentials, read through its `account_id`. */
    credentialId: text('credential_id').$type<CredentialId>(),
    /** What the harness reported it authenticated with after its last start
     *  (credential management §9 "Launching"): JSON `EffectiveAuth`. NULL:
     *  nothing reported yet. Holds no secret. */
    effectiveAuth: text('effective_auth'),
    /** JSON `CredentialMismatch` while the harness answers on another identity
     *  than `credential_id` names; NULL once a start answers as the choice. */
    credentialMismatch: text('credential_mismatch'),
    /** Harness authenticated by an interactive shell. Its presence protects the
     *  shell from generic idle reaping for the full durable session lifetime. */
    loginHarness: text('login_harness'),
    cwd: text().notNull(),
    title: text().notNull(),
    originKind: text('origin_kind').notNull(),
    /** UNBRANDED BY DECISION: the harness-NATIVE transcript id, not the
     *  Podium-stable {@link ConversationId} — that one lives in
     *  `conversation_registry.podium_id`, which IS branded. `SessionOrigin`'s
     *  resume arm carries the same carve-out for the same value
     *  (`entities/session.ts`), and POD-360 recorded that no brand exists for a
     *  native id and none should: a resume that rolls into a new transcript
     *  file gets a new one, which is the opposite of a stable identity. */
    conversationId: text('conversation_id'),
    resumeKind: text('resume_kind'),
    resumeValue: text('resume_value'),
    /**
     * THE DRIVER THE DAEMON DECIDED ON, DURABLE (POD-2290 round 2).
     *
     * Deliberately NOT `driver_id`. The BOUND driver belongs to a live handle
     * and is transient by design; this is the DECISION the daemon reported
     * before it launched, which is a fact about how the session was started and
     * therefore survives the process that made it.
     *
     * It is here because dropping it broke the fix that needed it: a server
     * restart rehydrates live rows with no daemon bound, and with nothing
     * persisted a headless session came back family-unknown — which the panel
     * reads as "assume a terminal", which is the original bug's screen. Driven
     * live by the reviewer with the daemon held down.
     *
     * NULL = a row written before this column, or one whose daemon never
     * reported a selection. Never backfilled: inventing a driver for a row we
     * were not told about is the guess this whole issue is about removing.
     */
    selectedDriverId: text('selected_driver_id'),
    requestedDriverId: text('requested_driver_id'),
    /**
     * THE DRIVER A DAEMON LAST BOUND THIS SESSION TO (POD-6160 D2g), written by
     * the bind in the same transaction and cleared by a bind that names none or
     * a spawn that never bound. Unlike `selected_driver_id` (the daemon's
     * DECISION, which a launch can fall back from) it is only ever a measured
     * binding, so it is the proof the parked-but-alive revive decides on
     * (POD-2249/POD-2456) once the session is no longer in memory or the server
     * restarted. NULL = never bound, or bound before this column.
     */
    boundDriverId: text('bound_driver_id'),
    /** Daemon-reported capabilities of that binding, retained across server restarts. */
    boundDriverCapabilities: text('bound_driver_capabilities'),
    /**
     * WHAT THE SESSION RECORD USED TO READ FROM SERVER MEMORY (POD-6764), stored
     * so the record builds from this row alone. Each describes the session
     * until it starts again: what the transcript tail last showed (the agent's
     * colour, the model and effort answering), and the machine a move in flight
     * is going to. NULL = not reported, or a row from before these columns.
     */
    agentColor: text('agent_color'),
    // LEGACY(remove-after: 2027-02): agent_state_json, agent_state_live, last_active_at and
    // working_ms_total are RETIRED (POD-9453). This build reads none of them and writes only the
    // NOT NULL last_active_at of a new row, its creation time. They stay for one release, because
    // the build before this one still runs on the database during a roll and after a rollback;
    // the next release drops them with idx_sessions_last_active and fills the final values of the
    // sessions that build stopped meanwhile.
    agentStateJson: text('agent_state_json'),
    agentStateLive: integer('agent_state_live', { mode: 'boolean' }).default(sql`0`).notNull(),
    observedModel: text('observed_model'),
    observedEffort: text('observed_effort'),
    /**
     * THE LAUNCH'S TERMS AS THE DAEMON REPORTED THEM (POD-6858 Task 11): the
     * permission mode the harness itself last reported (`observed_mode`), and
     * the mode Podium asked for at launch with each requirement the launch
     * could not meet (`launch_posture_json`, a `LaunchPostureReport`). Each
     * describes the session until it launches again. NULL = not reported, or a
     * row from before these columns.
     */
    observedMode: text('observed_mode'),
    launchPostureJson: text('launch_posture_json'),
    handoffTargetMachineId: text('handoff_target_machine_id').$type<MachineId>(),
    /**
     * WHETHER THIS LAUNCH EVER HAD A NATIVE CONVERSATION (POD-2392).
     *
     * `resume_value` answers "is one known NOW", which a conversation can leave
     * (identity-collision arbitration clears the loser's ref) and which a
     * harness that dies before opening a thread never acquires. Recovery needs
     * the other question — "was there EVER one" — because only a provably
     * never-bound launch may be relaunched fresh without discarding a
     * conversation.
     *
     * `'never'` is stamped at mint and promoted to `'bound'` at the first
     * observation of a native id, transcript, or provider binding. The
     * promotion is one-way, enforced in the upsert rather than trusted to the
     * caller. NULL means the row predates this column: not proof of anything,
     * and deliberately NOT backfilled to `'never'`, which would assert that
     * every session alive at migration time had no conversation.
     */
    conversationBinding: text('conversation_binding'),
    status: text().notNull(),
    exitCode: integer('exit_code'),
    spawnFailure: text('spawn_failure'),
    durableLabel: text('durable_label').notNull(),
    createdAt: text('created_at').notNull(),
    // Retired, see agent_state_json.
    lastActiveAt: text('last_active_at').notNull(),
    name: text(),
    archived: integer({ mode: 'boolean' }).default(sql`0`).notNull(),
    workState: text('work_state'),
    machineId: text('machine_id').$type<MachineId>().notNull(),
    lastResumedAt: text('last_resumed_at'),
    spawnedBy: text('spawned_by'),
    issueId: text('issue_id').$type<IssueId>(),
    stoppedAt: text('stopped_at'),
    stopReason: text('stop_reason'),
    /**
     * WHEN THE KERNEL LAST OOM-KILLED SOMETHING IN THIS SESSION'S SCOPE
     * (POD-2413), as an event time.
     *
     * ITS OWN COLUMN RATHER THAN A FIFTH `stop_reason` (which is what the first
     * cut tried, and it never persisted): widening that CHECK means a SQLite
     * table rebuild, which the expand-only gate refuses for good reason — and
     * the enum is the wrong home anyway. `OOMPolicy=continue` means the usual
     * victim is a build the agent started and the session keeps serving, so an
     * OOM kill is a FACT WITH A TIME that may or may not explain a later exit,
     * not a terminal reason. The correlation stays in the domain: `Session`
     * reads this back on hydrate and re-derives `stopReason: 'oom'` when the
     * death was close enough to the kill. Additive and nullable — a row written
     * before this column genuinely has no kill recorded, and NULL says so.
     */
    oomKilledAt: text('oom_killed_at'),
    deletedAt: text('deleted_at'),
    deletedByIssueId: text('deleted_by_issue_id').$type<IssueId>(),
    deletionSource: text('deletion_source'),
    workflowRunId: text('workflow_run_id'),
    workflowStepId: text('workflow_step_id'),
    /** The agent profile this session started from (POD-6107), or null. The
     *  launch values it ACTUALLY ran with are `agent_kind`/`model`/`effort`, so
     *  editing or deleting the profile later never rewrites this session's
     *  history. Dangling-tolerant TEXT, no FK, for the same reason. */
    agentProfileId: text('agent_profile_id'),
    nameSource: text('name_source'),
    refIssueId: text('ref_issue_id').$type<IssueId>(),
    refLetter: text('ref_letter'),
    refDraft: integer('ref_draft'),
    terminalCols: integer('terminal_cols').notNull().default(80),
    terminalRows: integer('terminal_rows').notNull().default(24),
    // Retired, see agent_state_json.
    workingMsTotal: integer('working_ms_total'),
    // WHO CREATED THIS SESSION, AND FOR WHOM — ADR 9 D5 A3's pair (POD-1516).
    // All three NULLABLE with no backfill: a row written before these columns
    // existed genuinely has no recorded pair, and `owner_user_id` cannot supply
    // one (it is the on-behalf-of human even when an AGENT acted, so borrowing
    // it would assert "a human did it" for exactly the rows the pair exists to
    // tell apart). NULL reads as "from before the pair existed".
    delegation: text('delegation', { mode: 'json' }).$type<
      import('@podium/model').SessionDelegation
    >(),
    createdByActorKind: text('created_by_actor_kind'),
    /** The actor's id — or, for a `system` actor, its JOB name (ADR 9 D8 S5
     *  gives that arm no id). Decoded through the model's `ActorRef`. */
    createdByActorId: text('created_by_actor_id'),
    createdByOnBehalfOf: text('created_by_on_behalf_of').$type<UserId>(),
    /**
     * THE LIFECYCLE AS DESIRED STATE (ADR 12 D5 E1, POD-6356). `desired` and
     * `desired_force` are spec; `revision` is the spec revision (only spec edits
     * move it); `observed_revision` and `lifecycle_failure` are the server
     * controller's acknowledgement. Additive: an existing row gets no intent
     * (NULL) and revision = observed revision = 1, so nothing is pending.
     */
    desired: text('desired'),
    desiredForce: integer('desired_force', { mode: 'boolean' }).default(sql`0`).notNull(),
    revision: integer('revision').notNull().default(1),
    observedRevision: integer('observed_revision').notNull().default(1),
    // Plain text, decoded by the store: a corrupt blob reads as no failure
    // rather than throwing the whole row read (the json-column decision).
    lifecycleFailure: text('lifecycle_failure'),
    /** Who wrote the current spec revision: the human it was made on behalf
     *  of, and the agent session when an agent wrote it. The controller
     *  re-checks that writer's machine `use` before it STARTS anything. */
    desiredByUser: text('desired_by_user').$type<UserId>(),
    desiredByAgent: text('desired_by_agent').$type<SessionId>(),
    /**
     * WHETHER THE SESSION WAITS FOR THE USER (POD-7104), derived and never
     * written by the application: 1 when the session is neither archived nor
     * deleted and it stopped while its agent was blocked or had failed
     * (`final_state_json`, POD-9451), or it holds an offer no input followed
     * (`offers.input_seen_at` is null, POD-8050). The view
     * `session_asks_user` computes it, and the triggers declared in
     * `migrations/session-asks-user.ts` write it in the same statement as every
     * write of an input: this row's final state, archived and deleted columns,
     * and its offer.
     * `session.asking` seeks it (`collection-sql.ts`).
     */
    asksUser: integer('asks_user', { mode: 'boolean' }).default(sql`0`).notNull(),
    /**
     * THE CONCERTMASTER MARK (POD-7211): this session's person talks to it
     * through its curated conversation (`concertmaster_entries`) and not the
     * transcript or the terminal. Set and cleared by that person; read only
     * while the `concertmaster` feature is on. Additive: an existing row is an
     * ordinary session (0).
     */
    concertmaster: integer({ mode: 'boolean' }).default(sql`0`).notNull(),
    /**
     * THE SESSION HAS STORED CONVERSATION ITEMS (POD-9053): set once, by the append that writes
     * the session's first `chat_items` row, in that commit. Never cleared. The session record's
     * `transcriptAvailable` is this flag (POD-9054).
     */
    hasTranscript: integer('has_transcript', { mode: 'boolean' }).default(sql`0`).notNull(),
    /**
     * WHAT BECAME OF THE SESSION'S HISTORY FROM BEFORE THE ITEM STORE (POD-9060): null while
     * not handled; `done` (uploaded by its machine as pack files below the stored items), `none`
     * (nothing older exists) or `cannot-join` (the source does not hold the lowest stored item).
     * Written by the machine role from the daemon's report, or `none` with the row of a session
     * started fresh (POD-9195); the session record carries it.
     */
    historyState: text('history_state').$type<'done' | 'none' | 'cannot-join'>(),
    /**
     * WHY THAT HISTORY KEEPS FAILING TO COME UP (POD-9195), while `history_state` is null: its
     * machine cannot read it (`unreadable`) or cannot upload it (`not-sent`). The machine goes
     * on trying, and the state it reports in the end clears this. Additive.
     */
    historyProblem: text('history_problem').$type<'unreadable' | 'not-sent'>(),
    /**
     * THE FINAL VALUES (POD-9451): a session's last activity, its last finished turn and, when
     * its agent was blocked or had failed, that state (`SessionFinalState`, JSON). Written by
     * `SessionsRepository` in the write that takes the session out of the running set, from its
     * saved readings, and moved forward by a report that arrives later; never while it runs.
     * `final_activity_at` is the creation time before the first stop. NULL: a row the build
     * before this column wrote; it reads as the creation time.
     */
    finalActivityAt: text('final_activity_at'),
    finalTurnFinishedAt: text('final_turn_finished_at'),
    finalStateJson: text('final_state_json'),
    /**
     * THE LAST START CARRIED A PROMPT (POD-9451) inside its run command, where no queued message
     * shows it: the starting session has work. Every start and wake writes it, with `starting`.
     */
    startsWithPrompt: integer('starts_with_prompt', { mode: 'boolean' }).default(sql`0`).notNull(),
    /**
     * THE TITLE IS LOCKED (POD-7671): the agent set a specific title, or the first prompt
     * named the session, so the prompt-title fallback no longer renames it. Stored because
     * the daemon reports a title only when it changes: after a server restart an unchanged
     * title is not reported again, and a lock held in memory would be lost. Additive: an
     * existing row is unlocked (0), as it was after every restart before.
     */
    titleLocked: integer('title_locked', { mode: 'boolean' }).default(sql`0`).notNull(),
    /**
     * THE SESSION IS BEING STOPPED FOR ACCESS (POD-7880): the open access stop (a `session.park`
     * machine command with a `stop` part) that will end its process, as JSON `{ commandId, when,
     * by?, for }`. Written only in the transactions that save, replace, cancel or end that
     * command (`modules/sessions/access-stop-command.ts`), never by the session upsert, so it is
     * the command's exact view: what holds the session's input in every process and what client
     * apps show. NULL: no stop is open. Additive.
     */
    stoppingJson: text('stopping_json'),
    /**
     * THE COMMAND A NEW SESSION'S START WAITS ON (POD-8115, POD-8071): the id of the open
     * `repo.clone` (later a branch transfer's leg) that must end before the session's
     * `session.run` is created. Written with the row, `WHERE start_waits_on IS NULL` by a later
     * step, cleared `WHERE start_waits_on = <the ended command>` by that command's end handler,
     * and read by a stop or a delete, which cancels the command while it waits. NULL: the start
     * waits on nothing. Additive.
     */
    startWaitsOn: text('start_waits_on'),
    /**
     * THE `session.run` THE WAITING START CREATES (POD-8115), as the request fixed it: its JSON
     * body. Written with `start_waits_on`, cleared with it. Never sent to a client app and never
     * a person's text (a start that waits queues its first prompt as a message). Additive.
     */
    startRunJson: text('start_run_json'),
    /**
     * A CREDENTIAL SWITCH THE NEXT START PLACES (POD-8118): `{ fromAccount, toAccount,
     * modelProvider? }`: the account the conversation is still under, the one it moves to, and
     * the model provider it must record for the login the row names now. Written with the
     * credential by the switch request (`SessionRows.switchCredential`); a succeeded
     * `session.run`'s end clears it, or moves it on, WHERE it still holds what that end read. Its
     * text is compared whole, so it is `text` on Postgres too (`json` has no `=`). NULL: nothing
     * to move. Additive.
     */
    pendingConversationMoveJson: text('pending_conversation_move_json'),
    /**
     * THE MOVE WHOSE TARGET KEPT THIS SESSION (POD-8072, `target-kept`): the next `session.run`
     * of the session carries the move's adopted binding (`adopt:<move id>:target-launch`), and
     * that run's end clears it when it succeeded, `WHERE adopt_move_id = <the move it carried>`.
     * Written by end handlers only. NULL: no move is owed. Additive.
     */
    adoptMoveId: text('adopt_move_id'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'sessions_pk' }),
    index('idx_sessions_deleted_by_issue').on(table.workspaceId, table.deletedByIssueId),
    // Sessions whose desired state the controller has not acknowledged yet
    // (POD-6356): what a daemon reconnect and the boot sweep reconcile. Partial,
    // so it holds the few edits in flight, never the history.
    index('idx_sessions_lifecycle_pending')
      .on(table.workspaceId, table.machineId)
      .where(sql`${table.revision} > ${table.observedRevision} AND ${table.deletedAt} IS NULL`),
    // Sessions whose history from before the item store is not handled yet (POD-9060), newest
    // first per machine: what a daemon's backfill list pages through. Partial, so it holds only
    // the sessions still to do and empties as the machines report.
    index('idx_sessions_history_pending')
      .on(table.workspaceId, table.machineId, table.createdAt, table.id)
      .where(sql`${table.historyState} IS NULL AND ${table.deletedAt} IS NULL`),
    // TOMBSTONES ONLY [POD-7034]. Partial, so `deleted_at IS NULL` can never
    // seek it: ANALYZE counts each NULL as its own value, so a full index read
    // as four sessions per key and live-session reads walked every live row
    // through it. The tombstone reads (`deleted_at < ?`, `IS NOT NULL`) imply
    // the predicate and still seek it.
    index('idx_sessions_tombstones')
      .on(table.workspaceId, table.deletedAt)
      .where(sql`${table.deletedAt} IS NOT NULL`),
    // The second half of POD-1858's per-file resolution: segment identity to the
    // session that owns it. Also the join `conversation_segments` has always
    // implied and never had an index for.
    // RESUME VALUE FIRST. Its only reader (`listSessionsByResumeValues`, the
    // cost harvest's owner lookup) filters on `resume_value` ALONE, and SQLite
    // will not use an index whose leading column the query does not constrain —
    // so led by `machine_id` this index bought nothing and every harvest, i.e.
    // every 90s usage poll, fell back to a full scan of `sessions`.
    index('idx_sessions_resume_machine').on(table.workspaceId, table.resumeValue, table.machineId),
    // LOOKUP KEYS WITH NO INDEX until POD-6148, found by the query-plan audit
    // (`store/query-plan-audit.test.ts`): the sessions of an issue (the
    // visibility pass after writes, the legacy-worktree EXISTS), the sessions
    // that reference one, and a machine's sessions.
    // Full, not partial: SQLite proves `issue_id IS NOT NULL` from `issue_id = ?`
    // but not from `issue_id IN (...)`, which is how the visibility pass asks.
    index('idx_sessions_issue').on(table.workspaceId, table.issueId),
    index('idx_sessions_ref_issue')
      .on(table.workspaceId, table.refIssueId)
      .where(sql`${table.refIssueId} IS NOT NULL`),
    index('idx_sessions_machine').on(table.workspaceId, table.machineId),
    // Sessions under a worktree (POD-6160): issue membership by cwd and the
    // free/GC guards ask for a path and everything below it, as a key range on
    // the literal cwd, and for Windows-style roots on the folded, backslashed
    // cwd (their membership ignores ASCII case and separator spelling). A
    // reader must repeat the folded expression exactly.
    index('idx_sessions_cwd').on(table.workspaceId, table.cwd),
    index('idx_sessions_cwd_folded').on(
      table.workspaceId,
      sql`lower(replace(${table.cwd}, '/', '\\'))`,
    ),
    // A session's children (POD-6160): subagent trees and the steward's parent
    // wake walk `spawned_by = 'session:<id>'`, and a draft birth ref
    // (`POD-DRAFT-3`) names its session by `ref_draft`.
    index('idx_sessions_spawned_by').on(table.workspaceId, table.spawnedBy),
    index('idx_sessions_ref_draft').on(table.workspaceId, table.refDraft),
    // The boot ref backfill's candidates (POD-6222): live sessions with no birth
    // ref, by place (a cwd range on a machine) and by issue. Partial, so a boot
    // reads the few that can still get a ref, not every ref-less one in history.
    index('idx_sessions_refless_place')
      .on(table.workspaceId, table.machineId, table.cwd)
      .where(
        sql`${table.refIssueId} IS NULL AND ${table.refDraft} IS NULL AND ${table.deletedAt} IS NULL`,
      ),
    index('idx_sessions_refless_issue')
      .on(table.workspaceId, table.issueId)
      .where(
        sql`${table.refIssueId} IS NULL AND ${table.refDraft} IS NULL AND ${table.deletedAt} IS NULL AND ${table.issueId} IS NOT NULL`,
      ),
    // Sessions by status (POD-6160): the running ones a boot restores.
    index('idx_sessions_status').on(table.workspaceId, table.status),
    // The collection fetch (POD-7085): recent sessions by the final activity time the record
    // carries (POD-9453), by the expression a rule reads it as (`sync/collection-sql.ts`), and
    // sessions with no issue that are not archived.
    index('idx_sessions_final_activity').on(
      table.workspaceId,
      sql`coalesce(${table.finalActivityAt}, ${table.createdAt})`,
    ),
    // Retired with its column: the build before this one still seeks by it.
    index('idx_sessions_last_active').on(table.workspaceId, table.lastActiveAt),
    index('idx_sessions_issue_archived').on(table.workspaceId, table.issueId, table.archived),
    // The sessions that wait for the user (POD-7104): what the first download's
    // "asking" reads. Partial, so it holds the work that asks, never history.
    index('idx_sessions_asking')
      .on(table.workspaceId, table.asksUser)
      .where(sql`${table.asksUser} = 1`),
    // The live sessions on a credential (credential management §7, §8): what a
    // renewal restarts and a removal stops. Partial: sessions with a credential.
    index('idx_sessions_credential')
      .on(table.workspaceId, table.credentialId)
      .where(sql`${table.credentialId} IS NOT NULL AND ${table.deletedAt} IS NULL`),
    // The sessions with an open access stop (POD-7880): what a process's input holds load.
    // Partial: a few rows while a member or credential change is in flight, never history.
    index('idx_sessions_stopping')
      .on(table.workspaceId)
      .where(sql`${table.stoppingJson} IS NOT NULL`),
    check(
      'sessions_stop_reason_check',
      sql`stop_reason IS NULL OR stop_reason IN ('self', 'parent', 'forced', 'exited')`,
    ),
    // Closed over ADR 9 D1's four principal kinds; a fifth is a D1 amendment,
    // not a convenience. Same spelling as `settings_audit_events`.
    check(
      'sessions_created_by_actor_kind',
      sql`created_by_actor_kind IS NULL OR created_by_actor_kind IN ('user', 'agent', 'machine', 'system')`,
    ),
    // A system principal has no human by construction and is never assigned one.
    check(
      'sessions_created_by_system_has_no_human',
      sql`created_by_actor_kind <> 'system' OR created_by_on_behalf_of IS NULL`,
    ),
  ],
)

export const sessionObservationCheckpoints = sqliteTable(
  'session_observation_checkpoints',
  {
    sessionId: text('session_id').$type<SessionId>().notNull(),
    schemaVersion: integer('schema_version').default(1).notNull(),
    provider: text().notNull(),
    /** UNBRANDED: PROVIDER-minted, not Podium's. Branding it {@link SessionId}
     *  would launder a foreign id into Podium's id space — the carve-out
     *  `protocol/messages/runtime-state.ts` already records at seven zod fields. */
    providerSessionId: text('provider_session_id'),
    bindingVersion: integer('binding_version').default(0).notNull(),
    observationGeneration: integer('observation_generation').default(0).notNull(),
    updatedAt: text('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.sessionId],
      name: 'session_observation_checkpoints_pk',
    }),
  ],
)

export const sessionObservationRebinds = sqliteTable(
  'session_observation_rebinds',
  {
    sessionId: text('session_id').$type<SessionId>().notNull(),
    provider: text().notNull(),
    /** UNBRANDED: PROVIDER-minted, as `provider_session_id` above. */
    fromProviderSessionId: text('from_provider_session_id'),
    fromBindingVersion: integer('from_binding_version').notNull(),
    fromObservationGeneration: integer('from_observation_generation').notNull(),
    /** UNBRANDED: PROVIDER-minted, as `provider_session_id` above. */
    toProviderSessionId: text('to_provider_session_id').notNull(),
    resultingBindingVersion: integer('resulting_binding_version').notNull(),
    resultingObservationGeneration: integer('resulting_observation_generation').notNull(),
    updatedAt: text('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.sessionId],
      name: 'session_observation_rebinds_pk',
    }),
    workspaceRef({
      name: 'fk_session_observation_rebinds_session_id_session_observation_checkpoints_session_id_fk',
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [
        sessionObservationCheckpoints.workspaceId,
        sessionObservationCheckpoints.sessionId,
      ],
      onDelete: 'cascade',
    }),
  ],
)

/**
 * THE INSTALL'S KEY/VALUE ROWS. One per database: what the installation is, its
 * schema and upgrade marks, the update execution and the fleet channel. A
 * workspace's own keys are in {@link workspaceMeta} (POD-6959 design 2.1,
 * POD-7013); `store/workspace-manifest.ts` lists the keys that belong here.
 */
export const meta = sqliteTable('meta', {
  key: text().primaryKey(),
  value: text().notNull(),
})

/**
 * ONE WORKSPACE'S KEY/VALUE ROWS (POD-6959 design 2.1, POD-7013): its settings
 * blob, model catalogs, membership cursor, sign-in carry-over end, the retired
 * solo member and its own upgrade receipts. Keyed `(workspace_id, key)`, so two
 * workspaces hold the same key apart.
 *
 * Created in its final shape: the workspace column has no default, because no
 * statement writes this table without naming its workspace.
 */
export const workspaceMeta = sqliteTable(
  'workspace_meta',
  {
    workspaceId: text('workspace_id').notNull().$type<WorkspaceId>(),
    key: text().notNull(),
    value: text().notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.key], name: 'workspace_meta_pk' })],
)

/**
 * SERVER-OWNED SECRETS, KEYED — ADR 1 D6's `server-secrets` row at rest
 * (POD-419, 3.7b).
 *
 * The material used to live inside the `meta['settings']` JSON blob, interleaved
 * with preferences. A blob whose members span
 * three matrix rows cannot be replicated, enqueued or authorized as one thing,
 * and the read that served preferences to a browser served the secrets with
 * them.
 *
 * As its own table the three questions have one answer each: this table is
 * replicated by nothing (it is in no change-log entity kind and no wire shape),
 * the outbox refuses the commands that write it BY CLASS rather than by
 * inspecting a payload, and rotation is admin-grade per row.
 *
 * `key` is POD-418's closed vocabulary (`SERVER_SECRET_KEYS`) — the LEGACY
 * dotted paths on purpose, so the migration that lifted each value can be read
 * against the blob it came out of.
 *
 * ABSENCE IS THE ROW BEING ABSENT. There is no `''` spelling of "not
 * configured", which is what lets `SecretPresenceWire.present` mean something;
 * `clearSecret` DELETEs. `updated_at` is the rotation time POD-420 could only
 * return and not persist, because the blob had nowhere to put it.
 */
export const serverSecrets = sqliteTable('server_secrets', {
  key: text().primaryKey(),
  value: text().notNull(),
  updatedAt: text('updated_at').notNull(),
})

/**
 * THE INSTALL'S VAULT DATA KEY (POD-8454): the key that seals the install's own secrets in
 * `server_secrets`, wrapped by the same outside key as every workspace's data key
 * (`vault_key`). One row (`id` is always 1). No row: the install vault is empty and creates
 * its data key at the first seal. A row the outside key cannot open: the install vault is
 * locked, and the install secrets sealed under it cannot be read.
 */
export const installVaultKey = sqliteTable(
  'install_vault_key',
  {
    id: integer().notNull(),
    keyId: text('key_id').notNull(),
    wrappedDataKey: text('wrapped_data_key').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.id], name: 'install_vault_key_pk' }),
    check('install_vault_key_one_row', sql`id = 1`),
  ],
)

/**
 * ONE WORKSPACE'S OWN SECRETS (POD-6959 design 2.1, POD-7013): the settings
 * secrets of `SERVER_SECRET_KEYS`, the
 * settings fingerprint key and its members' native login transfers.
 * `server_secrets` keeps the install's: the installation key, the update
 * signing keys and the identity signing secret. The columns and the
 * absence-is-the-row-being-absent rule are `server_secrets`', keyed
 * `(workspace_id, key)`; created in its final shape, as {@link workspaceMeta}.
 */
export const workspaceSecrets = sqliteTable(
  'workspace_secrets',
  {
    workspaceId: text('workspace_id').notNull().$type<WorkspaceId>(),
    key: text().notNull(),
    value: text().notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.key], name: 'workspace_secrets_pk' }),
  ],
)

/**
 * THE SETTINGS AUDIT TRAIL (POD-421, 3.7d) — append-only, server-only, and the
 * first record this family has had of WHO changed what.
 *
 * Shaped on `workflow_events` (POD-731) rather than invented: the columns that
 * matter are the same columns, and a second answer to "how is attribution
 * stored" is the fork this programme exists to end.
 *
 * ADR 9 D5 A3 — ATTRIBUTION IS A PAIR AND IS NEVER COLLAPSED. `actor_kind` +
 * `actor_id` is WHICH agent, session or person acted; `on_behalf_of` is WHICH
 * HUMAN it acted for. Both are stamped from the authenticated transport (ADR 3
 * D7: payload identity is inert) and neither is reachable from an input. Two
 * columns and not one, because "did a person or an agent rotate this key?" and
 * "whose authority was it under?" are different questions — the same reason
 * `nameSource` and `humanQuestionAskedBy` exist.
 *
 * `on_behalf_of` IS NULLABLE, and the null is load-bearing rather than lazy:
 * ADR 9 D8 S5 says system automations have no human behind them and MUST NOT be
 * given one. A `system` write therefore stores `actor_kind = 'system'` with
 * `on_behalf_of` NULL. `NOT NULL DEFAULT ''` was rejected for POD-731's reason —
 * an empty string compares equal to itself, so "none by construction" and "we
 * failed to record one" stop being distinguishable the moment anything groups by
 * this column.
 *
 * WHAT IT MAY HOLD. `detail_json` is written through the contract's own
 * `redaction` metadata (`@podium/commands`' `redactReport`), so credential
 * material cannot reach this table by construction; `redacted_paths` names what
 * was withheld, so a redaction is a RECORDED fact rather than an absence a
 * reader has to infer. Secret VALUES stay out; secret IDENTITY — which key was
 * rotated, by whom, when — is precisely what the row is for.
 *
 * NO READER, DELIBERATELY, AND SAID OUT LOUD. Nothing in the product projects
 * this table into a wire shape, a replica or a UI — the same standing as
 * `workflow_events` (POD-730 §9). That is what keeps it out of POD-352's
 * cross-user-leakage item today: a preference value recorded here reaches no
 * other user's replica because it reaches no replica at all. If a reader is ever
 * added, the per-user rows become a cross-user surface and `PREFERENCE_REDACTION`
 * has to be revisited before it ships. Recorded here rather than assumed.
 */
export const settingsAuditEvents = sqliteTable(
  'settings_audit_events',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    /** The dotted contract name, e.g. `settings.setSecret`. */
    command: text().notNull(),
    /** `applied` or `refused` — a refusal is an audit fact, not an absence.
     *  A trail that records only successes cannot answer "who TRIED to rotate
     *  this key", which is the question an audit trail exists for. */
    outcome: text().notNull(),
    /** ADR 9 D1's principal kinds. `system` is the arm that must never carry a
     *  human — see `on_behalf_of` above. */
    actorKind: text('actor_kind').notNull(),
    actorId: text('actor_id'),
    onBehalfOf: text('on_behalf_of'),
    /** The redacted payload. Never the material. */
    detailJson: text('detail_json').default('{}').notNull(),
    /** Which declared paths were withheld from `detail_json`. */
    redactedPaths: text('redacted_paths').default('[]').notNull(),
    createdAt: text('created_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    unique('settings_audit_events_workspace_id_id_unique').on(table.workspaceId, table.id),
    index('settings_audit_events_command').on(table.workspaceId, table.command, table.id),
    index('settings_audit_events_person').on(table.workspaceId, table.onBehalfOf, table.id),
    index('settings_audit_events_result').on(table.workspaceId, table.outcome, table.id),
    // The retention's order (POD-8457): rows older than 400 days leave oldest first.
    index('settings_audit_events_created').on(table.workspaceId, table.createdAt, table.id),
    check('settings_audit_events_outcome', sql`outcome IN ('applied', 'refused')`),
    check(
      'settings_audit_events_actor_kind',
      sql`actor_kind IN ('user', 'agent', 'machine', 'system', 'platform')`,
    ),
    // ADR 9 D8 S5, enforced at the STORE and not only in the writer: a system
    // principal has no human, and giving one a name is the failure this constraint
    // makes unrepresentable rather than merely discouraged.
    check(
      'settings_audit_events_system_has_no_human',
      sql`actor_kind <> 'system' OR on_behalf_of IS NULL`,
    ),
  ],
)

// Human-facing ids (#474): stable presentable refs on top of internal ids.
export const repoPrefixes = sqliteTable(
  'repo_prefixes',
  {
    repoId: text('repo_id').$type<RepoId>().notNull(),
    prefix: text().notNull(),
    // The repo's base branch [POD-2065]; NULL defers to the instance default.
    defaultParentBranch: text('default_parent_branch'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.repoId], name: 'repo_prefixes_pk' }),
    unique('repo_prefixes_prefix_unique').on(table.workspaceId, table.prefix),
  ],
)

export const issueRefLetters = sqliteTable(
  'issue_ref_letters',
  {
    issueId: text('issue_id').$type<IssueId>().notNull(),
    nextIndex: integer('next_index').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.issueId], name: 'issue_ref_letters_pk' }),
  ],
)

export const repoDraftSeq = sqliteTable(
  'repo_draft_seq',
  {
    repoId: text('repo_id').$type<RepoId>().notNull(),
    nextSeq: integer('next_seq').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.repoId], name: 'repo_draft_seq_pk' }),
  ],
)

// PER-USER STATE (POD-380, docs/multi-user-readiness.md §3.3): keyed
// (user_id, kind, id). A pin is mine; it was never instance-wide state that
// happened to have one writer.
export const pins = sqliteTable(
  'pins',
  {
    userId: text('user_id').$type<UserId>().notNull(),
    kind: text().notNull(),
    id: text().notNull(),
    pinnedAt: text('pinned_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.userId, table.kind, table.id],
      name: 'pins_pk',
    }),
    // Removing a pinned thing for every user (POD-6148).
    index('idx_pins_target').on(table.workspaceId, table.kind, table.id),
  ],
)

// PER-USER STATE (POD-380): keyed (user_id, worktree).
export const tabOrder = sqliteTable(
  'tab_order',
  {
    userId: text('user_id').$type<UserId>().notNull(),
    worktree: text().notNull(),
    ids: text().notNull(),
    updatedAt: text('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.userId, table.worktree],
      name: 'tab_order_pk',
    }),
  ],
)

// PER-USER STATE (POD-1076): the three markers that were singleton columns on the
// shared entity rows until this migration — ADR 9 D3 rule 4's class, keyed
// (userId, entityId) over packages/model's one PerUserKey fragment.
//
// NO foreign key to `sessions` / `issues` / `issue_messages`, deliberately. A per-user
// row is not the entity's row (ADR 1 matrix, per-user-state `tombstoneNote`): it follows
// the USER and cascades on user deletion, and the entity's own deletion path already
// scrubs these keys explicitly. An ON DELETE CASCADE here would make the entity's
// lifecycle silently own rows it does not own, which is the confusion the class exists
// to prevent.
export const sessionUserState = sqliteTable(
  'session_user_state',
  {
    userId: text('user_id').$type<UserId>().notNull(),
    sessionId: text('session_id').$type<SessionId>().notNull(),
    /** When this person last opened it. Row absent = never opened; there is no
     *  second spelling, because `markUnread` DELETES the row. */
    readAt: text('read_at'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.userId, table.sessionId],
      name: 'session_user_state_pk',
    }),
    // Every user's row for one session (POD-6148).
    index('idx_session_user_state_session').on(table.workspaceId, table.sessionId),
  ],
)

// One row, the markers: they share a key, a writer and a reader (the issue
// projection), so separate tables would be joins per issue list for no invariant
// gained. An issue's PIN is not here: since POD-6692 it is a `pins` row of kind
// 'issue', the one pin mechanism (the `pinned_at` column was copied there and
// dropped).
export const issueUserState = sqliteTable(
  'issue_user_state',
  {
    userId: text('user_id').$type<UserId>().notNull(),
    issueId: text('issue_id').$type<IssueId>().notNull(),
    readAt: text('read_at'),
    tuckedAt: text('tucked_at'),
    // PERSONAL RECORDS (POD-6290): when and how this member first started or
    // joined the task ('start' | 'agent' | 'join'), and the removable
    // "assigned to you by X" row. They feed the member's sidebar and define the
    // task's collaborators; they grant nothing.
    joinedAt: text('joined_at'),
    joinedVia: text('joined_via').$type<'start' | 'agent' | 'join'>(),
    assignedAt: text('assigned_at'),
    assignedBy: text('assigned_by').$type<UserId>(),
    // When this member last sent a message to a session of the task, or to the
    // task itself (POD-9612). The sidebar can sort by it; it grants nothing.
    lastSentAt: text('last_sent_at'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.userId, table.issueId],
      name: 'issue_user_state_pk',
    }),
    // Every user's row for one issue (POD-6148).
    index('idx_issue_user_state_issue').on(table.workspaceId, table.issueId),
  ],
)

export const issueMessageUserState = sqliteTable(
  'issue_message_user_state',
  {
    userId: text('user_id').$type<UserId>().notNull(),
    issueMessageId: text('issue_message_id').notNull(),
    readAt: text('read_at'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.userId, table.issueMessageId],
      name: 'issue_message_user_state_pk',
    }),
  ],
)

/**
 * ONE PERSON'S PERSONAL PREFERENCES (POD-1213) — the per-user state family's
 * preference half, and the last of ADR 1's `preferences-personal` row to leave
 * the instance-wide `meta['settings']` blob.
 *
 * `key` is a dotted settings path from POD-418's DERIVED classification
 * (`settingsPathsInTier('personal-preference')`), never a second hand-written
 * list. `value` is the leaf as JSON TEXT — `JSON.parse` round-trips it — so a
 * boolean stays a boolean and `sidebar.repoOrder` stays an array, which a
 * column-per-type or a `->>` extraction would both have flattened.
 *
 * KEY-AT-A-TIME rather than one blob per user, because a blob is exactly how
 * twenty-four leaves came to share one authorization answer and one conflict
 * rule. ABSENCE IS THE ROW BEING ABSENT: no row means this person has never set
 * this preference and it resolves to the instance blob's value (which, after the
 * migration removed the personal members, is the model's default).
 *
 * NO foreign key to `users`, matching its three siblings above and for their
 * reason: a per-user row follows the USER and is scrubbed by the user's own
 * deletion path, not by another table's lifecycle.
 */
export const userPreferences = sqliteTable(
  'user_preferences',
  {
    userId: text('user_id').$type<UserId>().notNull(),
    key: text().notNull(),
    /** The leaf value as JSON text. */
    value: text().notNull(),
    /** When this person last wrote this preference — a fact the blob never had. */
    updatedAt: text('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.userId, table.key],
      name: 'user_preferences_pk',
    }),
  ],
)

/**
 * ONE PERSON'S SIDEBAR / TAB LAYOUT (POD-1350) — the per-user state family
 * member that was client-local until multi-user required it to follow a person
 * across devices.
 *
 * `key` is a member of `@podium/model`'s closed layout vocabulary
 * (`isLayoutKey` / `LAYOUT_EXACT_KEYS` / `LAYOUT_KEY_PREFIXES`), the same list
 * POD-403's routing table classifies as per-user-replicated. Device-local
 * route, selection, focus, pane/split geometry and sidebar pixel width are
 * deliberately NOT here.
 *
 * KEY-AT-A-TIME rather than one blob per user — concurrent multi-device writes
 * of independent keys (dock tab vs panel mode) must not last-writer-wins
 * over the whole shell. Values are JSON text; absence is the row being absent.
 *
 * NO foreign key to `users`, matching its preference sibling: a per-user row
 * follows the USER and is scrubbed by the user's own deletion path.
 *
 * No SQL backfill: legacy values live in client ui-state; POD-403's one-shot
 * migration forwards them once via `layout.set` then deletes the local keys.
 */
export const userLayout = sqliteTable(
  'user_layout',
  {
    userId: text('user_id').$type<UserId>().notNull(),
    key: text().notNull(),
    /** The layout value as JSON text. */
    value: text().notNull(),
    updatedAt: text('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.userId, table.key], name: 'user_layout_pk' }),
  ],
)

export const conversations = sqliteTable(
  'conversations',
  {
    /** UNBRANDED: the harness-NATIVE transcript id, matching
     * `ConversationSummaryWire.id`; the Podium-stable identity is
     * `conversation_registry.podium_id`, which carries ConversationId. */
    id: text().notNull(),
    agentKind: text('agent_kind').notNull(),
    providerId: text('provider_id').notNull(),
    title: text(),
    name: text(),
    summary: text(),
    projectPath: text('project_path'),
    resumeKind: text('resume_kind'),
    resumeValue: text('resume_value'),
    createdAt: text('created_at'),
    updatedAt: text('updated_at'),
    messageCount: integer('message_count'),
    reportEpoch: integer('report_epoch').notNull().default(0),
    machineId: text('machine_id').$type<MachineId>().notNull(),
    /** UNBRANDED: the parent's NATIVE id, same id space as `id` above — the
     *  carve-out `ConversationSummaryWire.parentConversationId` already makes. */
    parentConversationId: text('parent_conversation_id'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'conversations_pk' }),
    index('idx_conversations_machine_epoch').on(
      table.workspaceId,
      table.machineId,
      table.reportEpoch,
    ),
    index('idx_conversations_project_path').on(table.workspaceId, table.projectPath),
    index('idx_conversations_updated_at').on(table.workspaceId, table.updatedAt),
    // Recent conversations by their creation time, and their history pages
    // newest first (POD-7085). The time may be missing: the collection fetch
    // reads it as the empty text, and this index is on that same expression.
    index('idx_conversations_created_at').on(
      table.workspaceId,
      sql`coalesce(${table.createdAt}, '')`,
      table.id,
    ),
    // The recent top-level conversations, one keyset page at a time, newest
    // first, when memory search has no term (POD-6209).
    index('idx_conversations_top_level_updated')
      .on(table.workspaceId, table.updatedAt, table.id)
      .where(sql`${table.parentConversationId} IS NULL`),
  ],
)

export const machines = sqliteTable(
  'machines',
  {
    /** Retained audit row; only an explicit replacement clears revocation. */
    revokedAt: text('revoked_at'),
    supersededBy: text('superseded_by').$type<MachineId>(),
    id: text().$type<MachineId>().notNull(),
    name: text().notNull(),
    hostname: text().notNull(),
    // Empty token material is required for a keypair; legacy hashes remain until rotation.
    tokenHash: text('token_hash').notNull(),
    /**
     * `pending`: a cloud machine created before its daemon enrolled (POD-8516, design record
     * docs/design/cloud-machines.md 5.1). It holds no credential, so hello never accepts it
     * and no code but one scoped to its id and key can pair it.
     */
    credentialKind: text('credential_kind')
      .$type<'bearer-hash' | 'ed25519' | 'pending'>()
      .notNull()
      .default('bearer-hash'),
    publicKey: text('public_key'),
    createdAt: text('created_at').notNull(),
    lastSeenAt: text('last_seen_at').notNull(),
    inventoryJson: text('inventory_json'),
    harnessVersionsJson: text('harness_versions_json'),
    /**
     * The served harness descriptors the daemon last reported (POD-8005, the
     * `machineHarnessDescriptors` report), as JSON. Served to client apps on request; on no
     * synced record.
     */
    harnessDescriptors: text('harness_descriptors'),
    /** Last conversation scan diagnostics; outside the synced machine record. */
    conversationScanDiagnostics: text('conversation_scan_diagnostics'),
    /** Pairing mode: managed hosts may receive copied native credentials. */ podiumManaged:
      integer('podium_managed', { mode: 'boolean' }).default(sql`1`).notNull(),
    /**
     * SUPERSEDED by `update_channel_override` (POD-1882) and no longer read.
     * Kept because migrations here are expand-only; nothing writes it any more.
     */
    updateChannel: text('update_channel').default('stable').notNull(),
    /**
     * Durable authority choice for this machine's next target. NULLABLE and null is
     * MEANINGFUL (POD-1882): null = this machine follows the FLEET DEFAULT channel
     * (config.updateChannel), which is what Settings → Updates sets. A value here is
     * an operator's explicit per-machine pin, made in Settings → Updates, and it
     * survives the Podium-development flag being switched back off — the selector
     * hides, the pin does not move.
     */
    updateChannelOverride: text('update_channel_override'),
    // BUILD REPORT (POD-1670). What the daemon last told us it is running.
    // ADVISORY: peer-asserted, unverified, never used to grant anything. Additive
    // and nullable because an existing row has simply not reported yet, and that
    // is the truthful answer until the daemon reconnects.
    appVersion: text('app_version'),
    wireSchemaDigest: text('wire_schema_digest'),
    installKind: text('install_kind'),
    deliveryCapsJson: text('delivery_caps_json'),
    /** Expiring daemon log-level setting; never part of the synced machine record. */
    logLevelJson: text('log_level_json'),
    logLevelRevision: integer('log_level_revision').notNull().default(0),
    // The daemon says a desktop app supervises its process. Payload delivery is
    // decided independently from deliveryCapsJson; current Macs are ordinary fleet installs.
    // NULL is the honest reading for every row written before the field existed
    // and for a daemon that has not reported since.
    presenceSource: text('presence_source'),
    serviceAssignmentJson: text('service_assignment_json')
      .notNull()
      .default('{"server":false,"agentExecution":true}'),
    assignmentEvidenceJson: text('assignment_evidence_json'),
    availabilityJson: text('availability_json'),
    serviceReportJson: text('service_report_json'),
    buildReportedAt: text('build_reported_at'),
    // Legacy versioned migration evidence only; current readers derive components from assignment.
    componentsJson: text('components_json'),
    ...workspaceColumn(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.id], name: 'machines_pk' }),
    check(
      'machines_credential_material',
      sql`(
  (${t.credentialKind} = 'bearer-hash' AND ${t.tokenHash} <> '' AND ${t.publicKey} IS NULL)
  OR (${t.credentialKind} = 'ed25519' AND ${t.tokenHash} = '' AND ${t.publicKey} IS NOT NULL
      AND length(${t.publicKey}) = 51 AND substr(${t.publicKey}, 1, 8) = 'ed25519:')
  OR (${t.credentialKind} = 'pending' AND ${t.tokenHash} = '' AND ${t.publicKey} IS NULL)
)`,
    ),
  ],
)

/**
 * A CLOUD MACHINE (POD-8516; design record docs/design/cloud-machines.md 4.3): a machine of the
 * workspace that the control plane runs as a virtual machine. One row per such machine, made in
 * the transaction that makes its `machines` row. What the member asked for (`power_desired`)
 * and what the control plane last reported (`power_observed`) are kept apart; the background
 * jobs of `modules/cloud` carry the one towards the other. Synced to client apps as the
 * `cloudMachine` record.
 */
export const cloudMachines = sqliteTable(
  'cloud_machines',
  {
    ...workspaceColumn(),
    machineId: text('machine_id').$type<MachineId>().notNull(),
    /** The task whose start made this sandbox (docs/design/cloud-sandboxes.md 3.1), for display
     *  only; null for a machine a member made by name. Who USES a sandbox is read from the tasks
     *  and sessions with its `machine_id`, never from here. */
    madeForIssueId: text('made_for_issue_id').$type<IssueId>(),
    /** `sandbox`: made by a start, never offered as a machine. `machine`: a member's own. */
    purpose: text().$type<CloudMachinePurpose>().notNull().default('machine'),
    /** The sandbox provider: the one the member asked for (null: automatic) until the control
     *  plane answered the create, then the one that runs it. */
    provider: text(),
    /** Keep automatic placement automatic when a failed create is tried again. */
    requestedProvider: text('requested_provider'),
    /** Order of the last create or wake request, retained through capacity retries. */
    startOrder: integer('start_order'),
    /** Non-null until the worker reserves an awake place. */
    capacityWait: text('capacity_wait', { mode: 'json' }).$type<CloudCapacityWait>(),
    /** The control plane's runtime id; null until the create job stores it. */
    runtimeRef: text('runtime_ref'),
    size: text().$type<CloudMachineSize>().notNull(),
    powerDesired: text('power_desired').$type<CloudMachinePowerDesired>().notNull(),
    powerObserved: text('power_observed').$type<CloudMachinePowerObserved>().notNull(),
    /** Bumped by each power command; part of every idempotency key sent to the control plane. */
    generation: integer().notNull(),
    /** The control-plane operation this generation asked for; null until its job stored it. */
    operationRef: text('operation_ref'),
    operationKind: text('operation_kind'),
    /** When `power_observed` was last written. */
    observedAt: text('observed_at').notNull(),
    /** A stable code (`no-enrollment`, `platform-lost`, `control-plane`, …). */
    failureCode: text('failure_code'),
    /** The authored sentence a person reads. */
    failureReason: text('failure_reason'),
    /** 0: never. */
    sleepAfterMinutes: integer('sleep_after_minutes').notNull().default(30),
    /** The work in it was saved, and it has not run since (POD-9333). */
    workSaved: integer('work_saved', { mode: 'boolean' }).notNull().default(false),
    /** When its work was last saved whole, and what a person must know about that save. */
    savedAt: text('saved_at'),
    saveProblem: text('save_problem'),
    /** Since when no open task and no session uses it; null: somebody does. */
    unusedSince: text('unused_since'),
    /** When it is deleted by itself, unless it is used before. */
    deleteAt: text('delete_at'),
    /** Its delete waits for no other save: a person said so, or it cannot be reached. */
    deleteUnsaved: integer('delete_unsaved', { mode: 'boolean' }).notNull().default(false),
    /** Its return after a delete while that is not finished (`modules/cloud/return.ts`); null: none. */
    returnJson: text('return_json'),
    createdByUserId: text('created_by_user_id').$type<UserId>().notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.machineId], name: 'cloud_machines_pk' }),
    workspaceRef({
      name: 'fk_cloud_machines_machine_id_machines_id_fk',
      columns: [table.workspaceId, table.machineId],
      foreignColumns: [machines.workspaceId, machines.id],
      onDelete: 'cascade',
    }),
    // The enrollment ask and the control plane's end report name a runtime (design 9.2).
    uniqueIndex('idx_cloud_machines_runtime_ref').on(table.workspaceId, table.runtimeRef),
    index('idx_cloud_machines_start').on(table.workspaceId, table.startOrder),
  ],
)

/**
 * AN AGENT WITH A CHECKOUT OF ITS OWN (POD-9345; docs/design/cloud-sandboxes.md 3.1): one row per
 * session that works on its own branch beside its task's worktree. `modules/cloud/agent-branches.ts`
 * writes it: with the session's start, at the end of the run that made the checkout, and as the
 * branch is saved in Podium and put into the task's repository. Server-only: no client reads it.
 */
export const agentBranches = sqliteTable(
  'agent_branches',
  {
    ...workspaceColumn(),
    sessionId: text('session_id').$type<SessionId>().notNull(),
    issueId: text('issue_id').$type<IssueId>().notNull(),
    /** The machine the checkout is on; the session's. */
    machineId: text('machine_id').$type<MachineId>().notNull(),
    branch: text().notNull(),
    /** The repository and the checkout there; null until the run made it. */
    repoPath: text('repo_path'),
    worktreePath: text('worktree_path'),
    /** The commit the branch was cut from. */
    baseCommit: text('base_commit'),
    /** How often the branch was asked for: part of the commands' ids. */
    asks: integer().notNull().default(0),
    /** The open `branch.export`, and whether it must be asked again when it ends. */
    exportCommand: text('export_command'),
    askAgain: integer('ask_again', { mode: 'boolean' }).notNull().default(false),
    /** The save's tip and its commits since the base; its file is held (`heldFileId`). */
    savedTip: text('saved_tip'),
    savedCommits: integer('saved_commits'),
    /** The commit the save's pack leans on; null: it holds the whole history. */
    savedBasis: text('saved_basis'),
    /** Files not committed when the branch was last read. */
    uncommitted: integer(),
    /** The open `branch.import` into the task's repository. */
    importCommand: text('import_command'),
    /** What the task's repository has: the tip, the branch's name there, the machine. */
    broughtTip: text('brought_tip'),
    broughtBranch: text('brought_branch'),
    broughtMachineId: text('brought_machine_id').$type<MachineId>(),
    /** Why the last step failed, in a person's words; null once one went well. */
    problem: text(),
    /** What the person and the spawning agent were told last. */
    toldKey: text('told_key'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.sessionId], name: 'agent_branches_pk' }),
    index('idx_agent_branches_issue').on(table.workspaceId, table.issueId, table.sessionId),
    index('idx_agent_branches_machine').on(table.workspaceId, table.machineId, table.sessionId),
  ],
)

/**
 * WHAT IS SAVED OF A SANDBOX (POD-9333; docs/design/cloud-sandboxes.md 3.10): one row per branch,
 * worktree or stash with something in it, and one per conversation. `modules/cloud/saves.ts`
 * writes them at the end of each clean stop; the bytes are held under `saveFileId`. When another
 * sandbox takes over, the rows become its rows. Server-only: a client reads the machine's record.
 */
export const sandboxSaves = sqliteTable(
  'sandbox_saves',
  {
    ...workspaceColumn(),
    id: text().notNull(),
    /** The sandbox the work is in, or comes back to. */
    machineId: text('machine_id').$type<MachineId>().notNull(),
    kind: text().$type<'work' | 'conversation'>().notNull(),
    /** Of a conversation. */
    sessionId: text('session_id').$type<SessionId>(),
    /** Of work: the repository and the worktree in the sandbox, and the branch. */
    repoPath: text('repo_path'),
    worktreePath: text('worktree_path'),
    branch: text(),
    /** What it holds, by content: the daemon sends nothing it finds here. */
    mark: text().notNull(),
    /** The commits, the counts and the names of files left out (`SaveFacts`). */
    factsJson: text('facts_json').notNull(),
    /** The bytes held; null: nothing was to save, the origin has it. */
    sizeBytes: integer('size_bytes'),
    savedAt: integer('saved_at').notNull(),
    /** It is in the sandbox: saved from it, or put back into it. */
    present: integer({ mode: 'boolean' }).notNull().default(true),
    /** Why the newest state is not in it: then this is the save before. */
    problem: text(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'sandbox_saves_pk' }),
    index('idx_sandbox_saves_machine').on(table.workspaceId, table.machineId, table.id),
    index('idx_sandbox_saves_session').on(table.workspaceId, table.sessionId),
  ],
)

export const repos = sqliteTable(
  'repos',
  {
    machineId: text('machine_id').$type<MachineId>().notNull(),
    path: text().notNull(),
    originUrl: text('origin_url'),
    repoName: text('repo_name'),
    addedAt: text('added_at').notNull(),
    repoId: text('repo_id').$type<RepoId>(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.machineId, table.path], name: 'repos_pk' }),
  ],
)

/**
 * THE CHECKOUTS ON EACH MACHINE (POD-6644): each registered repository root and
 * each of its worktrees, as the machine's daemon last reported them. The
 * synced `checkout` record is this row. Written by the server from scans, and
 * only when a checkout appears or goes or its branch changes: no head, no
 * ahead/behind, no dirty flag (they move on every commit).
 */
export const checkouts = sqliteTable(
  'checkouts',
  {
    machineId: text('machine_id').$type<MachineId>().notNull(),
    path: text().notNull(),
    /** The registered repository root this checkout belongs to. */
    root: text().notNull(),
    kind: text({ enum: ['repository', 'worktree', 'bare'] }).notNull(),
    repoId: text('repo_id').$type<RepoId>(),
    branch: text(),
    originUrl: text('origin_url'),
    locked: integer({ mode: 'boolean' }).default(sql`0`).notNull(),
    prunable: integer({ mode: 'boolean' }).default(sql`0`).notNull(),
    updatedAt: text('updated_at').notNull(),
    /** Set when a registered root is unregistered: the root's tombstone, kept
     *  so the feed still knows the removal was a root's and sends it to the
     *  members who could read the root (MANAGE as well as USE). Cleared when
     *  the path is registered again. A worktree's row is deleted instead: its
     *  removal goes to the USE holders, who are the only readers it had. */
    removedAt: text('removed_at'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.machineId, table.path], name: 'checkouts_pk' }),
    index('idx_checkouts_root').on(table.workspaceId, table.machineId, table.root),
  ],
)

/**
 * WHAT EACH MEMBER MAY READ OF EACH MACHINE'S CHECKOUTS (POD-6644): the reach
 * the server last wrote with the member's access row. Server-only: never on
 * the wire.
 *
 * `reach` is `all` for a member holding USE (roots and worktrees), `roots` for
 * MANAGE alone, `none` otherwise; a member with no reach has no row. The
 * feed's machineAccess anchor reads it to re-admit what the member reads now,
 * and evicts what they lost from `checkout_lost`, so no checkout id ever goes
 * to a member who could never read it. Tables, not fields on the access row,
 * because losing SEE removes that row and the removal still needs its evicts.
 */
export const checkoutReach = sqliteTable(
  'checkout_reach',
  {
    userId: text('user_id').$type<UserId>().notNull(),
    machineId: text('machine_id').$type<MachineId>().notNull(),
    reach: text({ enum: ['all', 'roots', 'none'] }).notNull(),
    updatedAt: text('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.userId, table.machineId],
      name: 'checkout_reach_pk',
    }),
    index('idx_checkout_reach_machine').on(table.workspaceId, table.machineId),
  ],
)

/**
 * THE CHECKOUTS A MEMBER COULD READ AND NO LONGER MAY (POD-6644): one row per
 * member, machine and path. Server-only, never on the wire.
 *
 * Written by the access-row write that shrank the member's reach: exactly the
 * live checkouts the old reach covered and the new one does not. The feed's
 * machineAccess anchor evicts every one of them, on every later move of that
 * member's access row too, so a device that was away across several writes
 * still receives the evicts when it catches up. A path leaves only when the
 * member's reach covers it again (a re-grant re-admits it). Bounded by the
 * paths the machine held at the shrinks; a repeated evict of an id the device
 * no longer holds is harmless.
 */
export const checkoutLost = sqliteTable(
  'checkout_lost',
  {
    userId: text('user_id').$type<UserId>().notNull(),
    machineId: text('machine_id').$type<MachineId>().notNull(),
    path: text().notNull(),
    /** The path was a registered root (MANAGE covers it), else a worktree. */
    root: integer({ mode: 'boolean' }).default(sql`0`).notNull(),
    lostAt: text('lost_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.userId, table.machineId, table.path],
      name: 'checkout_lost_pk',
    }),
    index('idx_checkout_lost_machine').on(table.workspaceId, table.machineId),
  ],
)

export const sessionDrafts = sqliteTable(
  'session_drafts',
  {
    sessionId: text('session_id').$type<SessionId>().notNull(),
    text: text().notNull(),
    updatedAt: text('updated_at').notNull(),
    // Draft Sync v2 (POD-859): versioned-draft columns — server-assigned rev, the
    // last-writer origin, and a JSON history ring. Additive; legacy rows default
    // (rev 0, origin/history NULL). The store reads/writes are ALSO column-guarded
    // as defense-in-depth, but drizzle applies by NAME so this migration always runs.
    rev: integer('rev').default(0).notNull(),
    origin: text('origin'),
    history: text('history'),
    // The coarse time the session record carries as `draftUpdatedAt` (POD-8045):
    // set when the draft appears, moved at most once per
    // `DRAFT_LISTED_AT_MIN_GAP_MS` while it is edited. `updated_at` stays exact.
    listedAt: text('listed_at'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.sessionId], name: 'session_drafts_pk' }),
  ],
)

// PER-USER STATE (POD-380): keyed (user_id, session_id). Note snoozed_until
// stays NULLABLE and null is MEANINGFUL — "until next message", a snooze that
// never lapses by time. Absence of the row is "not snoozed".
export const snoozes = sqliteTable(
  'snoozes',
  {
    userId: text('user_id').$type<UserId>().notNull(),
    sessionId: text('session_id').$type<SessionId>().notNull(),
    snoozedUntil: text('snoozed_until'),
    createdAt: text('created_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.userId, table.sessionId], name: 'snoozes_pk' }),
    // Every user's snooze of one session (POD-6148).
    index('idx_snoozes_session').on(table.workspaceId, table.sessionId),
  ],
)

// Agent action offers — one live offer per session (a freeform
// message + JSON-encoded action buttons). Ephemeral overlay like `snoozes`;
// replaced on re-offer, deleted on clear/next-turn.
export const offers = sqliteTable(
  'offers',
  {
    sessionId: text('session_id').$type<SessionId>().notNull(),
    message: text().notNull(),
    actions: text().notNull(), // JSON array of { label, prompt }
    artifacts: text(), // JSON array of issue-artifact paths [POD-120]; NULL = none
    createdAt: text('created_at').notNull(),
    /**
     * WHEN INPUT FOLLOWED THE OFFER (POD-8050): the session's last input time the daemon's
     * activity report carried once it was newer than `created_at`, set in that report's
     * transaction. Not null hides the offer: the session record, the asking collection and
     * `asks_user` read only this. A new offer starts null whatever the last input was.
     */
    inputSeenAt: text('input_seen_at'),
    ...workspaceColumn(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.sessionId], name: 'offers_pk' })],
)

/**
 * A SESSION'S TERMINAL ACTIVITY, THE SAVED READING `session.activity` (POD-8050; POD-7679): the
 * daemon's last `sessionActivity` report, one row per session that ever reported. Outside the
 * change log: no record source and no collection rule reads it, and only the saved-reading
 * module (`modules/live-readings/`, `store/saved-readings.ts`) names it. Its columns are the
 * declaration's saved schema (`session.activity` in `@podium/model`) plus the key and:
 * - `observed_at`: the reporting machine's time of the value (its own clock);
 * - `machine_id`: the machine that reported it;
 * - `saved_at`: the database's clock at the write, epoch milliseconds.
 * No foreign key, like the session's other satellites (`session_drafts`, `offers`): the hard
 * delete of a session removes its row (`purgeSession`).
 */
export const sessionActivity = sqliteTable(
  'session_activity',
  {
    sessionId: text('session_id').$type<SessionId>().notNull(),
    busy: integer({ mode: 'boolean' }).notNull(),
    active: integer({ mode: 'boolean' }).notNull(),
    lastInputAt: text('last_input_at'),
    lastHumanInputAt: text('last_human_input_at'),
    lastOutputAt: text('last_output_at'),
    // POD-8054: the fine activity time, and the last submitted input of any origin and of a person.
    activityAt: text('activity_at'),
    submittedAt: text('submitted_at'),
    personSubmittedAt: text('person_submitted_at'),
    observedAt: text('observed_at').notNull(),
    machineId: text('machine_id').$type<MachineId>().notNull(),
    savedAt: integer('saved_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.sessionId], name: 'session_activity_pk' }),
    // The activity feed reads the rows saved after its position on every wake-up.
    index('idx_session_activity_saved').on(table.workspaceId, table.savedAt),
  ],
)

/**
 * A SESSION'S FINISHED CONVERSATION ITEMS (POD-9053; design POD-9047). Every complete transcript
 * item the machine role confirms to the daemon is written here in that same commit, once
 * (`store/chat-items.ts`, `appendChatItems`). Text still being written is never stored.
 * - `item_key`: the item's `id`, or its `cursor` when the id is empty; unique per session.
 * - `rev`: one counter per session. A new item takes the next rev, which is also its `seq`; a
 *   changed item keeps its seq and takes the next rev. "Everything since rev N" is one range of
 *   `idx_chat_items_rev`; the session's head is that index's last entry.
 * - `seq`: the item's place on screen, never changed. Rising, with gaps.
 * - `body`: the `TranscriptItem` as JSON text, `body_bytes` its UTF-8 length.
 * - `stored_at`: when the row was last written, epoch ms (POD-9058). The pack job reads the
 *   newest row's (the head of `idx_chat_items_rev`) to tell whether the session is quiet. 0 on
 *   rows written before the column.
 * Outside the change log: no record source and no collection reads it. No foreign key, like the
 * session's other satellites: the hard delete of a session removes its rows (`purgeSession`).
 * A quiet session's rows move to pack files ({@link chatPacks}).
 */
export const chatItems = sqliteTable(
  'chat_items',
  {
    sessionId: text('session_id').$type<SessionId>().notNull(),
    seq: integer().notNull(),
    itemKey: text('item_key').notNull(),
    rev: integer().notNull(),
    role: text().notNull(),
    ts: text(),
    body: text().notNull(),
    bodyBytes: integer('body_bytes').notNull(),
    storedAt: integer('stored_at').default(0).notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.sessionId, table.seq], name: 'chat_items_pk' }),
    uniqueIndex('chat_items_key').on(table.workspaceId, table.sessionId, table.itemKey),
    index('idx_chat_items_rev').on(table.workspaceId, table.sessionId, table.rev),
  ],
)

/**
 * A QUIET SESSION'S ITEMS IN FILES (POD-9058; design POD-9047). One row per pack file: the items
 * of one seq range of a session, in seq order, each with its seq and rev, zstd-compressed, about
 * 1 MiB a file (`store/chat-packs.ts`). The job `chat.pack` writes the file, then in one commit
 * inserts this row and deletes the `chat_items` rows it covers. Ranges of one session never
 * overlap, and no `chat_items` row of the session has a seq inside one.
 * - `first_seq`, `last_seq`: the range, both ends included; seqs can be negative (history from
 *   before the store is numbered downward, rev 0).
 * - `max_rev`: the highest rev in the file. The session's head rev is the greater of its rows'
 *   highest rev and its packs' highest `max_rev`.
 * - `file_key`: the file, `chat/<session>/<first_seq>-<16 hex of sha256>` under the workspace
 *   prefix (`chatPackKey`); never overwritten. `bytes`, `items`, `sha256`: the file's size, item
 *   count and SHA-256 (hex, of the stored bytes).
 * Outside the change log, like `chat_items`. The hard delete of a session removes its rows and
 * hands the files to deferred blob deletion in the same commit (`purgeSession`).
 */
export const chatPacks = sqliteTable(
  'chat_packs',
  {
    sessionId: text('session_id').$type<SessionId>().notNull(),
    firstSeq: integer('first_seq').notNull(),
    lastSeq: integer('last_seq').notNull(),
    maxRev: integer('max_rev').notNull(),
    fileKey: text('file_key').notNull(),
    bytes: integer().notNull(),
    items: integer().notNull(),
    sha256: text().notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.sessionId, table.firstSeq],
      name: 'chat_packs_pk',
    }),
  ],
)

/**
 * LONG TOOL OUTPUTS, WHOLE (POD-9059). An item whose output is longer than 4 kB carries a preview
 * and a reference (`toolExecution.output.body`); the whole text, its "body", is uploaded by the
 * daemon after the item, in parts of 4 MiB, to `chat-bodies/<session>/<sha256>/<part>` under the
 * workspace prefix. The api role inserts the row when the last part is in and the whole body's
 * SHA-256 checks; until then a reader is told the body is on its way.
 * - `bytes`: the size of the stored body; `parts`: how many files hold it (the last may be
 *   shorter). `media_type` as the daemon named it.
 * - `stored_at`: when the row was written, epoch ms.
 * - `lost_reason`: set when the daemon reported the body will not come (`dropped`); such a row
 *   has no files (`parts` 0). A later upload of the same body replaces it. `too-large`: an image
 *   larger than the server keeps (POD-9064); `bytes` is then its true size.
 * - `preview_sha256` (POD-9064): an image's preview, a body of the same session stored before
 *   the image's row; set with the row and never changed.
 * Outside the change log. The hard delete of a session removes its rows and hands the files to
 * deferred blob deletion in the same commit (`purgeSession`); the workspace purge removes both.
 */
export const chatBodies = sqliteTable(
  'chat_bodies',
  {
    sessionId: text('session_id').$type<SessionId>().notNull(),
    sha256: text().notNull(),
    bytes: integer().notNull(),
    mediaType: text('media_type').notNull(),
    parts: integer().notNull(),
    storedAt: integer('stored_at').notNull(),
    lostReason: text('lost_reason'),
    previewSha256: text('preview_sha256'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.sessionId, table.sha256],
      name: 'chat_bodies_pk',
    }),
  ],
)

/** The last real context measurement (POD-8046), outside the record change log. */
export const sessionContextUse = sqliteTable(
  'session_context_use',
  {
    sessionId: text('session_id').$type<SessionId>().notNull(),
    usedTokens: integer('used_tokens'),
    capacityTokens: integer('capacity_tokens'),
    percent: integer('percent').notNull(),
    measuredAt: text('measured_at').notNull(),
    observedAt: text('observed_at').notNull(),
    machineId: text('machine_id').$type<MachineId>().notNull(),
    savedAt: integer('saved_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.sessionId], name: 'session_context_use_pk' }),
  ],
)

/**
 * WHAT A SESSION'S AGENT DOES, THE SAVED READING `session.agentState` (POD-9448): the daemon's last
 * `sessionAgentState` report, one row per session, overwritten in place and outside the change log
 * like `session_activity` above. A table of its own: the two reports have their own order, and a
 * column on `sessions` would be captured for sync. `content_json` is what the request asks and what
 * the error says; only the server reads it. A start sets the row to `unknown`
 * (`store/saved-readings.ts`, `startAgentState`).
 */
export const sessionAgentState = sqliteTable(
  'session_agent_state',
  {
    sessionId: text('session_id').$type<SessionId>().notNull(),
    state: text('state').$type<SessionAgentStateSaved['state']>().notNull(),
    since: text('since').notNull(),
    needKind: text('need_kind').$type<SessionAgentStateSaved['needKind']>(),
    outcome: text('outcome').$type<SessionAgentStateSaved['outcome']>(),
    errorClass: text('error_class'),
    errorRetryable: integer('error_retryable', { mode: 'boolean' }),
    errorDetail: text('error_detail'),
    waitingAgents: integer('waiting_agents').notNull(),
    waitingCommands: integer('waiting_commands').notNull(),
    waitingTimers: integer('waiting_timers').notNull(),
    turnStartedAt: text('turn_started_at'),
    turnFinishedAt: text('turn_finished_at'),
    workingMsTotal: integer('working_ms_total'),
    contentJson: text('content_json'),
    observedAt: text('observed_at').notNull(),
    machineId: text('machine_id').$type<MachineId>().notNull(),
    savedAt: integer('saved_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.sessionId], name: 'session_agent_state_pk' }),
  ],
)

// USER ACCOUNTS (POD-1075, ADR 9 D1.2). The identity `client_sessions`,
// ownership and attribution all resolve to. `role` is the instance-level
// account role (`admin` | `member`, ADR 9 D1.4) — distinct from the per-command
// capability role, and the thing that makes secrets management, substrate
// `manage` and fleet administration admin-grade once there is more than one
// human. `disabled_at` is disable-before-remove: per-user rows cascade on
// deletion, but OWNED entities need a transfer story, which is ADR 9 lifecycle
// territory and not this migration's.
export const users = sqliteTable(
  'users',
  {
    id: text().$type<UserId>().notNull(),
    displayName: text('display_name').notNull(),
    email: text(),
    /** UNBRANDED: cloud identity provider's account id, not the managed LLM AccountId. */
    cloudAccountId: text('account_id'),
    avatar: text(),
    role: text().notNull(),
    createdAt: text('created_at').notNull(),
    disabledAt: text('disabled_at'),
    /** Retained removal state for durable access follow-ups; disabled alone is temporary. */
    removedAt: text('removed_at'),
    /**
     * THE AUTHORIZATION GENERATION (POD-6293; design §2.1, §4.5). Bumped in the
     * same transaction as every change to what this member may do: disable,
     * enable, role change, removal and signing out everywhere. Live connections
     * and queued work compare against it, so an access change takes effect at
     * its commit rather than at the next heartbeat or re-login.
     */
    authzGeneration: integer('authz_generation').notNull().default(0),
    /** When the generation last stepped (ISO). Work queued at or before it was
     *  authorized under rights that have since changed, and is refused when it
     *  is dispatched. NULL: the member's authority never changed. */
    authzChangedAt: text('authz_changed_at'),
    /**
     * The version of the membership last applied to this row (POD-6745,
     * docs/design/people-and-sign-in.md sections 1.8 and 2.6). A membership
     * whose version is not above it changes nothing, so applying one twice,
     * or an older one after a newer one, is harmless.
     */
    membershipVersion: integer('membership_version').notNull().default(0),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'users_pk' }),
    uniqueIndex('users_email_unique').on(table.workspaceId, sql`lower(${table.email})`),
    uniqueIndex('users_account_id_unique').on(table.workspaceId, table.cloudAccountId),
  ],
)

// GRANT EDGE (ADR 9 D2): `(entityRef, granteeUserId, verb)`. `owner` is the
// GRANTER — the accountable party, since a grant may never exceed its granter's
// own rights (D2 rule 4) — stored in the one place every owned class stores it
// rather than in a second column. There is deliberately no `expires_at` and no
// resolved permission set: a grant is evaluated LIVE against the granter's
// current rights at every apply (ADR 3 D8), and revocation is removing the row.
//
// The table exists and nothing writes it yet: share / unshare are Phase 3
// commands (POD-290). Landing the shape here is the point of Phase 1 — the
// alternative is a table migration after the POD-308 wire cutover.
/** Historical readers survive revocation and change-log retention. Server-owned. */
export const grantAudiences = sqliteTable(
  'grant_audiences',
  {
    resourceKind: text('resource_kind').notNull(),
    resourceId: text('resource_id').notNull(),
    grantee: text().notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.resourceKind, table.resourceId, table.grantee],
      name: 'grant_audiences_pk',
    }),
  ],
)

export const grants = sqliteTable(
  'grants',
  {
    resourceKind: text('resource_kind').notNull(),
    resourceId: text('resource_id').notNull(),
    grantee: text().notNull(),
    verb: text().notNull(),
    /** Custody is carried only by a machine manage edge. */
    // Keep the SQL spelling shipped by the custody migration.
    custody: integer({ mode: 'boolean' }).notNull().default(sql`false`),
    owner: text().notNull(),
    visibility: text().notNull(),
    createdAt: text('created_at').notNull(),
    actorKind: text('actor_kind').notNull(),
    actorId: text('actor_id'),
    onBehalfOf: text('on_behalf_of'),
    ...workspaceColumn(),
  },
  (table) => [
    uniqueIndex('grants_machine_custodian')
      .on(table.workspaceId, table.resourceId)
      .where(sql`${table.resourceKind} = 'machine' AND ${table.custody} = 1`),
    primaryKey({
      columns: [table.workspaceId, table.resourceKind, table.resourceId, table.grantee, table.verb],
      name: 'grants_pk',
    }),
    // A grantee's grants, removed when the grantee goes (POD-6148).
    index('idx_grants_grantee').on(table.workspaceId, table.grantee),
  ],
)

// LEGACY(remove-after: 2027-06): pre-upgrade sign-ins consumed once by carry-over; removing this table requires older devices to sign in again.
export const clientSessions = sqliteTable(
  'client_sessions',
  {
    tokenHash: text('token_hash').notNull(),
    userId: text('user_id').$type<UserId>().notNull(),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at').notNull(),
    label: text().notNull().default('login'),
    sessionId: text('session_id'),
    deviceId: text('device_id'),
    deviceName: text('device_name'),
    platform: text(),
    lastSeenAt: text('last_seen_at'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.tokenHash], name: 'client_sessions_pk' }),
    uniqueIndex('idx_client_sessions_session_id').on(table.workspaceId, table.sessionId),
    // A user's devices, the expiry sweep and revocation by label (POD-6148).
    index('idx_client_sessions_user').on(table.workspaceId, table.userId),
    index('idx_client_sessions_expires').on(table.workspaceId, table.expiresAt),
    index('idx_client_sessions_label').on(table.workspaceId, table.label),
  ],
)

// LEGACY(remove-after: 2027-06): the sign-in carry-over's repeat records (docs/design/sign-in-carry-over.md, section 4.4); removing the table drops the ten-minute repeat of a carried old sign-in.
// One row per old sign-in that became a device sign-in, for ten minutes. `sealed`
// is the answer's Set-Cookie values, encrypted with a key derived from the old
// token, which the database does not hold. `member_id` and `old_label` exist so
// that whatever ends a member's or a label's old sign-ins can delete their
// records with them.
export const carriedSignIns = sqliteTable(
  'carried_sign_ins',
  {
    oldTokenHash: text('old_token_hash').notNull(),
    deviceSignInId: text('device_sign_in_id').notNull(),
    sealed: text().notNull(),
    expiresAt: text('expires_at').notNull(),
    memberId: text('member_id').$type<UserId>().notNull(),
    oldLabel: text('old_label').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.oldTokenHash], name: 'carried_sign_ins_pk' }),
    index('idx_carried_sign_ins_expires').on(table.workspaceId, table.expiresAt),
    index('idx_carried_sign_ins_member').on(table.workspaceId, table.memberId),
    index('idx_carried_sign_ins_label').on(table.workspaceId, table.oldLabel),
  ],
)

// `changes` and `applied_mutations` moved to
// packages/sync/src/adapters/sqlite/schema.ts at POD-305. They are GENERIC SYNC
// INFRASTRUCTURE (ADR 1 §10), not product entities, so the sync adapter owns
// them; drizzle.config.ts unions both schema files into the ONE journal, so
// global migration ordering is unchanged. `queued_messages` and
// `upstream_outbox` below stay HERE: the sync adapter reads them, and reading a
// table is not owning it — they are the session inbox and the node->hub
// forwarder's queue, which are feature-owned.

export const queuedMessages = sqliteTable(
  'queued_messages',
  {
    id: text().notNull(),
    sessionId: text('session_id').$type<SessionId>().notNull(),
    text: text().notNull(),
    queuedAt: integer('queued_at').notNull(),
    inputOrigin: text('input_origin').default('unknown').notNull(),
    attempts: integer().default(0).notNull(),
    deliveryOwner: text('delivery_owner'),
    // Authorization identity is a REFERENCE, never a capability snapshot. Agent
    // rows carry the SessionBinding/delegation seam; every drain resolves it live.
    principalKind: text('principal_kind').default('system').notNull(),
    principalRef: text('principal_ref').default('legacy-session-inbox').notNull(),
    delegationRef: text('delegation_ref'),
    // ADR 9 D5 A3: actor and on-behalf-of are separate and transport-stamped.
    actorKind: text('actor_kind').default('system').notNull(),
    actorId: text('actor_id').default('legacy-session-inbox').notNull(),
    onBehalfOf: text('on_behalf_of'),
    // When the queued input is the daemon leg of a durable message, retain the
    // source row reference so a drain-time refusal dead-letters the same intent.
    sourceMessageId: text('source_message_id'),
    // HOW THE DAEMON TYPES THE ROW (POD-4795): 'when-ready' waits for the turn
    // boundary; 'interrupt' goes ahead of waiting rows and cuts the running
    // turn; 'steer' (POD-5855) is handed to a running turn where the agent
    // queues mid-turn input. A mode of the one queue, not a second path around it.
    delivery: text().default('when-ready').notNull(),
    // Staged file refs the row carries to the daemon, as JSON; null = none.
    attachmentsJson: text('attachments_json'),
    // WHY THE ROW WAITS (POD-8062): the refusal of its last `session.deliver` creation
    // (`partition-backlog-full`, `machine-unknown`, ...), written when the machine command
    // was refused and cleared when one is created. Null = not waiting for a refusal.
    deliveryWaitingReason: text('delivery_waiting_reason'),
    // WHERE A WITHDRAW OF THE ROW STANDS (POD-8292): `waiting` while its `session.retract` waits
    // for the machine, `sent` once handed over, `failed` when it ended without an answer or could
    // not be created (the row keeps its state: "could not be withdrawn"). Written with the retract
    // command, at its hand-over and at its end; a withdraw that won deletes the row. Null = none.
    retractState: text('retract_state'),
    // REPORTED ONCE (POD-7911, design POD-7834 D3), epoch ms. Set by the guarded update
    // that writes the "input not delivered / unconfirmed" event in the same transaction:
    // whoever set it reports, a repeat in any process finds it set and does nothing.
    // No record reads it, so setting it reaches no client app. Null = not reported.
    failureReportedAt: integer('failure_reported_at'),
    ...workspaceColumn(),
    // THE QUEUE'S ORDER (POD-7075): one more than the highest of the session's rows,
    // taken by the enqueue INSERT itself. One workspace's writers are serialised (the
    // SQLite writer, the Postgres workspace lock), so it is the order rows were queued
    // on both engines, with no wall clock and no engine row order in it. The DEFAULT
    // exists only so the column could be added in place; every insert names it.
    queueOrder: integer('queue_order').default(0).notNull(),
    // THE DAEMON DATABASE THE ROW WAS FIRST HANDED TO (POD-7957): the `database_id` the
    // machine link stated when a forward first reserved the row, null when no link had
    // stated one or the row had gone out before. A recovery forward carries it; a daemon
    // whose database has this id and no record of the row knows the forward never reached
    // it, and types the row. Cleared with the reservation. No record reads it.
    deliveryJournal: text('delivery_journal'),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'queued_messages_pk' }),
    index('queued_messages_session').on(table.workspaceId, table.sessionId, table.queueOrder),
    check('queued_messages_principal_kind', sql`principal_kind IN ('user','agent','system')`),
    check('queued_messages_actor_kind', sql`actor_kind IN ('user','agent','system')`),
  ],
)

export const conversationIdentities = sqliteTable(
  'conversation_identities',
  {
    podiumId: text('podium_id').$type<ConversationId>().notNull(),
    parentPodiumId: text('parent_podium_id').$type<ConversationId>(),
    createdAt: text('created_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.podiumId],
      name: 'conversation_identities_pk',
    }),
  ],
)

export const conversationSegments = sqliteTable(
  'conversation_segments',
  {
    machineId: text('machine_id').$type<MachineId>().notNull(),
    nativeId: text('native_id').notNull(),
    providerId: text('provider_id').notNull(),
    podiumId: text('podium_id').$type<ConversationId>().notNull(),
    path: text(),
    seqInConv: integer('seq_in_conv').notNull(),
    linkedBy: text('linked_by').notNull(),
    createdAt: text('created_at').notNull(),
    mirroredBytes: integer('mirrored_bytes').default(0).notNull(),
    mirroredAt: text('mirrored_at'),
    indexedBytes: integer('indexed_bytes').default(0).notNull(),
    reportedBytes: integer('reported_bytes'),
    /**
     * THE RAW COPY WAS READ FOR ITS CHAT, AND FILLED NONE (POD-9204): how many mirrored bytes, of
     * all its incarnations, the job `chat.history-from-copy` read without finding an item it could
     * store. The job reads the copy again only when that count changed. NULL: not read, or it
     * filled its chat. Additive.
     */
    historyReadBytes: integer('history_read_bytes'),
    ...workspaceColumn(),
  },
  (table) => [
    index('conversation_segments_podium').on(table.workspaceId, table.podiumId, table.seqInConv),
    // POD-1858 resolves a transcript PATH to a session, once per file, on every
    // usage harvest. Without this the cost fold is a full table scan per file.
    index('conversation_segments_path').on(table.workspaceId, table.path),
    primaryKey({
      columns: [table.workspaceId, table.machineId, table.nativeId],
      name: 'conversation_segments_pk',
    }),
  ],
)

// One native session id can name several different transcript files over time.
// The registry row above remains the current native-id projection; this history
// records the file-identity incarnations whose immutable lake copies form its
// readable transcript chain.
/**
 * WHAT A TRANSCRIPT COST — the durable half of the usage harvest (POD-1858).
 *
 * The hour×model bucket set answers "what did this host spend in the last seven
 * days" and forgets both which file each record came from and everything older
 * than the window. This table is where the walk's per-file fold is banked, so
 * "what did this task cost" survives the window rolling past it.
 *
 * KEYED BY THE TRANSCRIPT, NOT THE SESSION, and the difference is load-bearing.
 * A Claude session's delegates write their own files under
 * `<nativeId>/subagents/`, so a session owns SEVERAL transcripts; and two
 * session rows can name the same `resume_value`, so a session key would double
 * count a resumed conversation. `(machine_id, native_id)` is the same identity
 * `conversation_segments` uses, which is what makes the fold idempotent: the
 * daemon reports absolute per-file totals, so re-ingesting a file overwrites
 * rather than accumulating. Per-session and per-issue figures are GROUPED from
 * here — `session_id` and `issue_id` are the resolution, cached on the row.
 *
 * `scanned_bytes` is the byte cursor the daemon had reached. Stored rather than
 * merely reported so a future seeding pass can resume a partially-read corpus
 * without re-reading it; nothing in this slice reads it back.
 */
export const transcriptCosts = sqliteTable(
  'transcript_costs',
  {
    machineId: text('machine_id').$type<MachineId>().notNull(),
    nativeId: text('native_id').notNull(),
    path: text().notNull(),
    harness: text().notNull(),
    /** Resolved owner. NULL means the transcript maps to no Podium session —
     *  a Codex rollout nobody launched through Podium, and the reason the
     *  attribution figure is not 100%. */
    sessionId: text('session_id').$type<SessionId>(),
    issueId: text('issue_id').$type<IssueId>(),
    scannedBytes: integer('scanned_bytes').default(0).notNull(),
    firstTsMs: integer('first_ts_ms').default(0).notNull(),
    lastTsMs: integer('last_ts_ms').default(0).notNull(),
    messages: integer().default(0).notNull(),
    /** `CostModelTotalWire[]` — tokens by model, for the WHOLE file. NEVER a
     *  dollar figure: the one price table lives in client-core and the server
     *  does not import it. */
    modelsJson: text('models_json').notNull(),
    /** The same fold over the harvest's WINDOW only, and `window_since_ms` is
     *  the window it was taken over. Two folds because they answer different
     *  questions: the durable one is "what did this task cost", which outlives
     *  any window, and the windowed one is "what did this week's spend go on",
     *  which is what the usage sheet compares against its own 7-day total. A row
     *  the latest harvest did not touch has a stale `window_since_ms` and
     *  therefore contributes nothing to the current window — which is correct,
     *  because a file the walk skipped on mtime has no activity in it. */
    windowModelsJson: text('window_models_json').default('[]').notNull(),
    windowSinceMs: integer('window_since_ms').default(0).notNull(),
    updatedAt: text('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    index('idx_transcript_costs_issue').on(table.workspaceId, table.issueId),
    index('idx_transcript_costs_session').on(table.workspaceId, table.sessionId),
    primaryKey({
      columns: [table.workspaceId, table.machineId, table.nativeId],
      name: 'transcript_costs_pk',
    }),
  ],
)

export const conversationSegmentIncarnations = sqliteTable(
  'conversation_segment_incarnations',
  {
    machineId: text('machine_id').$type<MachineId>().notNull(),
    nativeId: text('native_id').notNull(),
    sequence: integer().notNull(),
    device: text().notNull(),
    inode: text().notNull(),
    mirroredBytes: integer('mirrored_bytes').default(0).notNull(),
    createdAt: text('created_at').notNull(),
    retiredAt: text('retired_at'),
    ...workspaceColumn(),
  },
  (table) => [
    index('idx_conversation_incarnations_active')
      .on(table.workspaceId, table.machineId, table.nativeId, table.sequence)
      .where(sql`${table.retiredAt} IS NULL`),
    index('conversation_segment_incarnations_native').on(
      table.workspaceId,
      table.machineId,
      table.nativeId,
      table.sequence,
    ),
    primaryKey({
      columns: [table.workspaceId, table.machineId, table.nativeId, table.sequence],
      name: 'conversation_segment_incarnations_pk',
    }),
  ],
)

export const podiumEvents = sqliteTable(
  'podium_events',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    ts: text().notNull(),
    kind: text().notNull(),
    subject: text().notNull(),
    repoPath: text('repo_path'),
    payload: text().default('{}').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    unique('podium_events_workspace_id_id_unique').on(table.workspaceId, table.id),
    index('idx_podium_events_repo').on(table.workspaceId, table.repoPath),
    index('idx_podium_events_kind').on(table.workspaceId, table.kind),
    index('idx_podium_events_subject').on(table.workspaceId, table.subject),
    // POD-4644: the step-function "with prior" reads (fleet concurrency and
    // per-session phase history) are kind + subject + a ts window, ordered by
    // ts. Keyed on kind alone they walked and sorted every row the kind ever
    // kept — seconds of frozen server on a real-size log.
    index('idx_podium_events_kind_subject_ts').on(
      table.workspaceId,
      table.kind,
      table.subject,
      table.ts,
    ),
    // POD-6224: a session's runtime events newest first by id (the replay and
    // the transcript read). `ts` is the agent's own clock, so the ts index is
    // not in id order; under real statistics the planner took it and sorted
    // every runtime event the session ever kept to return the newest 64.
    index('idx_podium_events_kind_subject_id').on(
      table.workspaceId,
      table.kind,
      table.subject,
      table.id,
    ),
    // POD-7435: retention's age path, oldest first. Ids do not follow ts: a
    // historical transcript replay appends old timestamps under new ids, so the
    // age cutoff needs its own ordered range, apart from the row cap's id range.
    index('idx_podium_events_ts').on(table.workspaceId, table.ts, table.id),
  ],
)

/**
 * The durable head of each session's coarse Agent Runtime stream.
 *
 * `podium_events` is the append-only history, while this row survives that
 * log's bounded retention and fences a daemon bootstrap/replay after a server
 * restart. Keeping the head separate is what prevents retention from turning
 * an old provider cursor back into apparently-new work.
 */
export const runtimeEventCheckpoints = sqliteTable(
  'runtime_event_checkpoints',
  {
    sessionId: text('session_id').$type<SessionId>().notNull(),
    observerGeneration: integer('observer_generation').notNull(),
    cursorJson: text('cursor_json').notNull(),
    turnEpoch: integer('turn_epoch').notNull(),
    closedTurnEpoch: integer('closed_turn_epoch'),
    updatedAt: text('updated_at').notNull(),
    // THE SESSION'S TURN STATE as of this event (POD-6160 D2h): the phase and
    // working time a runtime-driven session shows. Written with the checkpoint
    // in the event's transaction, so a session that leaves memory, or a server
    // that restarts, restores what it showed. Null = none recorded yet.
    turnStateJson: text('turn_state_json'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.sessionId],
      name: 'runtime_event_checkpoints_pk',
    }),
  ],
)

/** Durable consumption head for each coarse-event oplog projector. */
export const runtimeEventProjectionCursors = sqliteTable(
  'runtime_event_projection_cursors',
  {
    projector: text().notNull(),
    lastEventId: integer('last_event_id').notNull(),
    updatedAt: text('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.projector],
      name: 'runtime_event_projection_cursors_pk',
    }),
  ],
)

export const stewardState = sqliteTable(
  'steward_state',
  {
    key: text().notNull(),
    value: text().notNull(),
    ...workspaceColumn(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.key], name: 'steward_state_pk' })],
)

export const upstreamOutbox = sqliteTable(
  'upstream_outbox',
  {
    mutationId: text('mutation_id').$type<MutationId>().notNull(),
    proc: text().notNull(),
    input: text().notNull(),
    queuedAt: integer('queued_at').notNull(),
    attempts: integer().default(0).notNull(),
    ...workspaceColumn(),
    // The parked rows' order (POD-7075): numbered by the migration from (queued_at,
    // rowid). Nothing writes this table any more.
    queueOrder: integer('queue_order').default(0).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.mutationId], name: 'upstream_outbox_pk' }),
  ],
)

export const subscriptions = sqliteTable(
  'subscriptions',
  {
    id: text().notNull(),
    subscriberKind: text('subscriber_kind').notNull(),
    subscriberId: text('subscriber_id').notNull(),
    event: text().notNull(),
    sourceKind: text('source_kind').notNull(),
    sourceRef: text('source_ref').notNull(),
    deliverNudge: integer('deliver_nudge', { mode: 'boolean' }).default(sql`1`).notNull(),
    deliverNotify: integer('deliver_notify', { mode: 'boolean' }).default(sql`0`).notNull(),
    origin: text().default('custom').notNull(),
    enabled: integer({ mode: 'boolean' }).default(sql`1`).notNull(),
    createdAt: text('created_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'subscriptions_pk' }),
    // A subscriber's own rows, and the steward's relationship arm: the rows of
    // the subscribers an event can reach, narrowed by source kind and event
    // (POD-6208).
    index('idx_subscriptions_subscriber_event').on(
      table.workspaceId,
      table.subscriberId,
      table.sourceKind,
      table.event,
    ),
    // The steward's explicit-source arms: the rows watching one session or
    // issue for one event kind (POD-6208).
    index('idx_subscriptions_match').on(
      table.workspaceId,
      table.event,
      table.sourceKind,
      table.sourceRef,
    ),
    // The operator's listing, one keyset page at a time (POD-6208).
    index('idx_subscriptions_created').on(table.workspaceId, table.createdAt, table.id),
  ],
)

export const subscriptionDeliveries = sqliteTable(
  'subscription_deliveries',
  {
    subscriptionId: text('subscription_id').notNull(),
    eventId: integer('event_id').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.subscriptionId, table.eventId],
      name: 'subscription_deliveries_pk',
    }),
  ],
)

export const notificationFacts = sqliteTable(
  'notification_facts',
  {
    factKey: text('fact_key').notNull(),
    target: text().notNull(),
    source: text(),
    issueId: text('issue_id').$type<IssueId>(),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at'),
    consumedAt: text('consumed_at'),
    ...workspaceColumn(),
  },
  (table) => [
    index('idx_notification_facts_issue').on(table.workspaceId, table.issueId),
    index('idx_notification_facts_expires').on(table.workspaceId, table.expiresAt),
    primaryKey({
      columns: [table.workspaceId, table.factKey, table.target],
      name: 'notification_facts_pk',
    }),
  ],
)

/**
 * The label vocabulary (POD-6106, flight deck v6 D3). One row per label; names
 * are unique ignoring case, so `Bug` and `bug` are the same label and the first
 * spelling stays. `color` is a label palette slot name, never a hex. The id is
 * server-local: the wire names a label by its name.
 */
export const labels = sqliteTable(
  'labels',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    name: text().notNull(),
    color: text(),
    description: text(),
    createdAt: text('created_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    unique('labels_workspace_id_id_unique').on(table.workspaceId, table.id),
    uniqueIndex('idx_labels_name_nocase').on(table.workspaceId, sql`lower(${table.name})`),
  ],
)

export const issueLabels = sqliteTable(
  'issue_labels',
  {
    issueId: text('issue_id').$type<IssueId>().notNull(),
    labelId: integer('label_id').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    workspaceRef({
      name: 'fk_issue_labels_issue_id_issues_id_fk',
      columns: [table.workspaceId, table.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
      onDelete: 'cascade',
    }),
    workspaceRef({
      name: 'fk_issue_labels_label_id_labels_id_fk',
      columns: [table.workspaceId, table.labelId],
      foreignColumns: [labels.workspaceId, labels.id],
      onDelete: 'cascade',
    }),
    index('idx_issue_labels_label_id').on(table.workspaceId, table.labelId),
    primaryKey({
      columns: [table.workspaceId, table.issueId, table.labelId],
      name: 'issue_labels_pk',
    }),
  ],
)

export const issueDeps = sqliteTable(
  'issue_deps',
  {
    fromId: text('from_id').$type<IssueId>().notNull(),
    toId: text('to_id').$type<IssueId>().notNull(),
    type: text().default('blocked-by').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    workspaceRef({
      name: 'fk_issue_deps_from_id_issues_id_fk',
      columns: [table.workspaceId, table.fromId],
      foreignColumns: [issues.workspaceId, issues.id],
      onDelete: 'cascade',
    }),
    workspaceRef({
      name: 'fk_issue_deps_to_id_issues_id_fk',
      columns: [table.workspaceId, table.toId],
      foreignColumns: [issues.workspaceId, issues.id],
      onDelete: 'cascade',
    }),
    // Ordered as `depsTo` reads it, so it needs no sort (POD-6148).
    index('idx_issue_deps_to_from').on(table.workspaceId, table.toId, table.fromId, table.type),
    index('idx_issue_deps_from').on(table.workspaceId, table.fromId),
    primaryKey({
      columns: [table.workspaceId, table.fromId, table.toId, table.type],
      name: 'issue_deps_pk',
    }),
    // D7 (POD-6100): the fixed list, the same as `ISSUE_DEP_TYPES` in
    // @podium/model (a value import is not allowed here; see the header).
    check(
      'issue_deps_type',
      sql`type IN ('blocked-by', 'related', 'discovered-from', 'supersedes', 'duplicates')`,
    ),
  ],
)

export const issueComments = sqliteTable(
  'issue_comments',
  {
    id: text().notNull(),
    issueId: text('issue_id').$type<IssueId>().notNull(),
    author: text().notNull(),
    body: text().notNull(),
    createdAt: text('created_at').notNull(),
    actor: text('actor'),
    onBehalfOf: text('on_behalf_of'),
    /** The last edit (POD-6289). Only the author edits a comment, so these name
     *  the author, or an admin who moderated it: `edited_on_behalf_of` differs
     *  from `on_behalf_of` exactly when the edit was moderation. The author
     *  columns above never change. NULL = never edited. */
    editedAt: text('edited_at'),
    editedBy: text('edited_by'),
    editedOnBehalfOf: text('edited_on_behalf_of'),
    /** The members this comment mentions (POD-6881, spec §13): a JSON array of
     *  user ids, matched against the member list when the comment was written
     *  or last edited. NULL = written before mentions were stored. */
    mentions: text('mentions'),
    ...workspaceColumn(),
  },
  // Ordered as an issue's comments are read, so the read needs no sort (POD-6148).
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'issue_comments_pk' }),
    workspaceRef({
      name: 'fk_issue_comments_issue_id_issues_id_fk',
      columns: [table.workspaceId, table.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
      onDelete: 'cascade',
    }),
    index('idx_issue_comments_issue_time').on(
      table.workspaceId,
      table.issueId,
      table.createdAt,
      table.id,
    ),
  ],
)

/**
 * A task's description and brief history (POD-6289, design §2.2/§4.4).
 *
 * One row per text a field has held: the create (`source = 'create'`) and each
 * edit append the new text, attributed to who wrote it (`actor`, the agent
 * session for an agent) and the human it acted for (`on_behalf_of`). On a task
 * written before this table, the first edit also records the text it replaced
 * (`source = 'baseline'`, author unknown, so both attribution columns are
 * NULL), so the original stays restorable. A
 * restore appends a new row (`source = 'restore'`, `restored_from` = the row it
 * copied); nothing here is ever rewritten. Written in the same transaction as
 * the issue row, so history and current text never disagree.
 *
 * `issue_revision` is the issue's revision this text was current at.
 */
export const issueTextRevisions = sqliteTable(
  'issue_text_revisions',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    issueId: text('issue_id').$type<IssueId>().notNull(),
    field: text().notNull(),
    body: text().notNull(),
    source: text().notNull(),
    restoredFrom: integer('restored_from'),
    issueRevision: integer('issue_revision'),
    actor: text('actor'),
    onBehalfOf: text('on_behalf_of'),
    createdAt: text('created_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    unique('issue_text_revisions_workspace_id_id_unique').on(table.workspaceId, table.id),
    workspaceRef({
      name: 'fk_issue_text_revisions_issue_id_issues_id_fk',
      columns: [table.workspaceId, table.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
      onDelete: 'cascade',
    }),
    index('idx_issue_text_revisions_issue_field').on(
      table.workspaceId,
      table.issueId,
      table.field,
      table.id,
    ),
    check('issue_text_revisions_field', sql`field IN ('description', 'brief')`),
    check('issue_text_revisions_source', sql`source IN ('create', 'baseline', 'edit', 'restore')`),
  ],
)

export const issueMessages = sqliteTable(
  'issue_messages',
  {
    id: text().notNull(),
    issueId: text('issue_id').$type<IssueId>().notNull(),
    fromAuthor: text('from_author').notNull(),
    body: text().notNull(),
    createdAt: text('created_at').notNull(),
    actor: text('actor'),
    onBehalfOf: text('on_behalf_of'),
    status: text().default('unread').notNull(),
    claimedBy: text('claimed_by'),
    claimedAt: text('claimed_at'),
    ...workspaceColumn(),
  },
  // Ordered as an issue's messages are read, so the read needs no sort (POD-6148).
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'issue_messages_pk' }),
    workspaceRef({
      name: 'fk_issue_messages_issue_id_issues_id_fk',
      columns: [table.workspaceId, table.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
      onDelete: 'cascade',
    }),
    index('idx_issue_messages_issue_time').on(
      table.workspaceId,
      table.issueId,
      table.createdAt,
      table.id,
    ),
  ],
)

/**
 * THE REFERENCES A DELETE CLEARS (POD-7024). Before the keys migration these four were
 * single-column keys with ON DELETE SET NULL: deleting an issue (or a workflow run) cleared
 * every reference to it. Their keys are composite now, `(workspace_id, x)`, and a plain SET
 * NULL would clear `workspace_id` too, which NOT NULL refuses. So each key declares no action
 * here, and each engine clears the one column: SQLite with a BEFORE DELETE trigger the keys
 * migration writes, Postgres with `ON DELETE SET NULL (column)` (`migrations/pg/chain.ts`).
 * Change capture reads this list for the rows such a delete changes (`sync/capture-pg.ts`).
 */
export const CLEARED_ON_DELETE = [
  { table: 'issues', key: 'fk_issues_parent_id_issues_id_fk', column: 'parent_id' },
  { table: 'issues', key: 'fk_issues_superseded_by_issues_id_fk', column: 'superseded_by' },
  { table: 'issues', key: 'fk_issues_duplicate_of_issues_id_fk', column: 'duplicate_of' },
  {
    table: 'workflow_runs',
    key: 'fk_workflow_runs_supersedes_run_id_workflow_runs_id_fk',
    column: 'supersedes_run_id',
  },
] as const

export const issues = sqliteTable(
  'issues',
  {
    id: text().$type<IssueId>().notNull(),
    ownerUserId: text('owner_user_id').$type<UserId>().notNull(),
    visibility: text().default('personal').notNull(),
    createdByActor: text('created_by_actor').notNull(),
    createdByOnBehalfOf: text('created_by_on_behalf_of').$type<UserId>(),
    repoPath: text('repo_path').notNull(),
    repoId: text('repo_id').$type<RepoId>(),
    seq: integer().notNull(),
    title: text().notNull(),
    description: text().default('').notNull(),
    brief: text(),
    stage: text().notNull(),
    worktreePath: text('worktree_path'),
    /**
     * The worktree at `worktree_path` is PLANNED, not made yet (POD-8068): a start wrote the path
     * and the run (or `worktree.ensure`) that makes the folder has not ended. Set with the path,
     * cleared by that command's end handler. Null: the path, if any, names a folder that was made.
     */
    worktreePendingSince: text('worktree_pending_since'),
    branch: text(),
    parentBranch: text('parent_branch').default('main').notNull(),
    defaultAgent: text('default_agent').notNull(),
    defaultModel: text('default_model').default('auto').notNull(),
    defaultEffort: text('default_effort').default('auto').notNull(),
    machineId: text('machine_id').$type<MachineId>(),
    /** The task's place is the cloud (`CloudPlace` JSON: which sandbox, its size and provider;
     *  POD-9344). Set by the member's choice; its start finds or makes the sandbox and writes
     *  `machine_id`. Null: a machine
     *  of the workspace, named by `machine_id` or chosen at the start. */
    cloudPlaceJson: text('cloud_place_json'),
    /** Where this task's sub-tasks run in the cloud: `task` (their own sandboxes) or `parent`
     *  (this task's; POD-9345). Null: not said here. */
    subtaskSandbox: text('subtask_sandbox').$type<SubtaskSandbox>(),
    /** Optional agent profile (POD-6107). The effective launch setup is the
     *  profile with `default_agent`/`default_model`/`default_effort`/`machine_id`
     *  applied on top, where `auto` means "not set here" — see the model's
     *  `resolveAgentSetup`. No FK: deleting a profile in use is refused by the
     *  service, and a stale id resolves as "no profile". */
    agentProfileId: text('agent_profile_id'),
    linearId: text('linear_id'),
    linearIdentifier: text('linear_identifier'),
    linearUrl: text('linear_url'),
    suggestedStage: text('suggested_stage'),
    suggestedReason: text('suggested_reason'),
    blockedBy: text('blocked_by').default('[]').notNull(),
    dependencyNote: text('dependency_note'),
    prUrl: text('pr_url'),
    priority: integer().default(2).notNull(),
    type: text().default('task').notNull(),
    // A LEGACY DISPLAY LABEL (POD-6287), not a member: the assignee is
    // `owner_user_id`. Kept for the agent labels and `me` older releases wrote.
    assignee: text(),
    parentId: text('parent_id').$type<IssueId>(),
    acceptance: text(),
    dueAt: text('due_at'),
    deferUntil: text('defer_until'),
    closedReason: text('closed_reason'),
    // When the closed-predicate last flipped true; null while open. The stable
    // completion-decay anchor (updatedAt churns on any touch).
    closedAt: text('closed_at'),
    /** Who closed it (POD-6287): whose sessions the close and the closed-task
     *  sweep stop. NULL for a row closed before this column, or by the
     *  server; the sweep then stops only the assignee's. */
    closedByUserId: text('closed_by_user_id').$type<UserId>(),
    // Landing stamp [POD-1085]. Written the moment Podium's own `merge --ff-only`
    // succeeds, so "this landed" is an OBSERVED EVENT rather than a verdict
    // re-derived from history on every probe. Ancestry (`merge-base --is-ancestor`)
    // cannot survive a later rebase of the LANDING BRANCH itself: that rewrites
    // already-landed commits under new shas, and every branch that landed before
    // it silently reads as unmerged again. `landedSha` is the branch tip we
    // merged — evidence for repair and audit, not the live check.
    landedAt: text('landed_at'),
    landedSha: text('landed_sha'),
    supersededBy: text('superseded_by').$type<IssueId>(),
    duplicateOf: text('duplicate_of').$type<IssueId>(),
    /** Manual order (POD-168): fractional/lexo-rank string, ascending = top.
     *  One key space per sibling scope (project-group top level, a parent's
     *  children, PINNED); null = legacy row, sorts after keyed rows. */
    sortKey: text('sort_key'),
    estimateMin: integer('estimate_min'),
    needsHuman: integer('needs_human', { mode: 'boolean' }).default(sql`0`).notNull(),
    humanQuestion: text('human_question'),
    humanQuestionOptions: text('human_question_options'),
    humanQuestionAskedBy: text('human_question_asked_by').$type<SessionId>(),
    humanQuestionAskedAt: text('human_question_asked_at'),
    humanQuestionAttribution: text('human_question_attribution'),
    createdAt: text('created_at').notNull(),
    actor: text('actor'),
    onBehalfOf: text('on_behalf_of'),
    updatedAt: text('updated_at').notNull(),
    archived: integer({ mode: 'boolean' }).default(sql`0`).notNull(),
    origin: text().default('human').notNull(),
    draft: integer({ mode: 'boolean' }).default(sql`0`).notNull(),
    audience: text().default('human').notNull(),
    deletedAt: text('deleted_at'),
    /** Per-entity revision (ADR 2 D3) — authority-assigned, monotonic, bumped on
     *  every ACCEPTED write by IssuesRepository.upsertIssue (the table's single
     *  SQL writer, so the bump is structural rather than per-call-site). The
     *  token `expectedRevision` echoes back on a mutating command. `DEFAULT 1
     *  NOT NULL` IS the ADR's "backfill revision = 1 for existing rows": SQLite's
     *  ALTER TABLE ... ADD COLUMN materializes the default into every existing
     *  row, so no separate data migration is needed. */
    revision: integer().default(1).notNull(),
    /** Designated coordinator session for this issue (bare session id). Claimable/
     *  changeable; dangling-tolerant — no FK so a later-deleted session leaves the
     *  id in place and routing falls back [docs/agent-comms-target.html §05 q1]. */
    coordinatorSessionId: text('coordinator_session_id').$type<SessionId>(),
    /** Bare session id of the agent session that created this issue (started-by
     *  provenance). Null for operator/human creates. Dangling-tolerant TEXT. */
    startedBySession: text('started_by_session').$type<SessionId>(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'issues_pk' }),
    workspaceRef({
      name: 'fk_issues_parent_id_issues_id_fk',
      columns: [table.workspaceId, table.parentId],
      foreignColumns: [table.workspaceId, table.id],
    }),
    workspaceRef({
      name: 'fk_issues_superseded_by_issues_id_fk',
      columns: [table.workspaceId, table.supersededBy],
      foreignColumns: [table.workspaceId, table.id],
    }),
    workspaceRef({
      name: 'fk_issues_duplicate_of_issues_id_fk',
      columns: [table.workspaceId, table.duplicateOf],
      foreignColumns: [table.workspaceId, table.id],
    }),
    // TOMBSTONES ONLY [POD-7034]: partial, so a live-issue read never walks
    // every live issue through it (see `idx_sessions_tombstones`).
    index('idx_issues_tombstones')
      .on(table.workspaceId, table.deletedAt)
      .where(sql`${table.deletedAt} IS NOT NULL`),
    // COVERS the finished-work projection [POD-1931]. It used to read four
    // narrow columns off EVERY issue; since POD-6155 `closedIssueIdsAmong()`
    // reads them for the asked ids only, and leading with `id` this index
    // answers that without touching a row. The predicate is `isIssueClosed`'s
    // and stays in TypeScript so there is one definition of finished. Before
    // this index the whole-table scan walked the full row,
    // dragging description/brief/acceptance through the page cache:
    // 6.5MB of table pages against 123KB of index, a 53x difference in bytes
    // read. It only became the top line when the box lost its page cache and
    // each scan started costing ~694ms instead of ~60ms — the query was always
    // this shape, the machine stopped hiding it.
    //
    // Column order follows the SELECT so the index is genuinely covering;
    // nothing seeks on it, so no other order would be better.
    index('idx_issues_closed_projection').on(
      table.workspaceId,
      table.id,
      table.stage,
      table.closedReason,
      table.deletedAt,
    ),
    uniqueIndex('idx_issues_repo_id_seq').on(table.workspaceId, table.repoId, table.seq),
    // CHILDREN ONLY [POD-7034]: partial, so a top-level read (`parent_id IS
    // NULL`, most issues) never walks it; a lookup of a parent's children
    // (`parent_id = ?`, `IN (...)`) implies the predicate and seeks it.
    index('idx_issues_children')
      .on(table.workspaceId, table.parentId)
      .where(sql`${table.parentId} IS NOT NULL`),
    // PROVENANCE ONLY [POD-7431]: the issues a session started, which a flight
    // deck grafts under its author's issue. Partial, as `idx_issues_children`:
    // most issues were started by no session.
    index('idx_issues_started_by')
      .on(table.workspaceId, table.startedBySession)
      .where(sql`${table.startedBySession} IS NOT NULL`),
    // WHAT ONE ACTOR CREATED (POD-9313): an outside assistant's retry lookup, newest first.
    index('idx_issues_created_by').on(
      table.workspaceId,
      table.createdByActor,
      table.createdAt,
      table.id,
    ),
    // A bare `#N` reference names every repository's issue N (POD-6158); with
    // the repository path and id after it, the matches come back in the order
    // they are reported without a sort.
    index('idx_issues_seq').on(table.workspaceId, table.seq, table.repoPath, table.id),
    index('idx_issues_repo').on(table.workspaceId, table.repoPath),
    // The collection fetch (POD-7085): the open stages of the sidebar, and one
    // stage's page newest first with the id breaking ties, both off one index;
    // and issues changed in the last N days.
    index('idx_issues_stage_updated').on(
      table.workspaceId,
      table.stage,
      desc(table.updatedAt),
      table.id,
    ),
    index('idx_issues_updated').on(table.workspaceId, table.updatedAt),
    // WHICH LIVE ISSUE OWNS THIS FOLDER (POD-6148): the lookup that replaces the
    // world index's in-memory folder scan (POD-6140). Only live issues with a
    // worktree are in it; a reader must say `worktree_path = ? AND deleted_at
    // IS NULL` for SQLite to use it.
    index('idx_issues_worktree')
      .on(table.workspaceId, table.worktreePath)
      .where(sql`${table.worktreePath} IS NOT NULL AND ${table.deletedAt} IS NULL`),
    // The same lookup for Windows-style roots (POD-6155): their membership
    // ignores ASCII case and separator spelling, so the reader asks for the
    // folded, backslashed path. A reader must repeat this expression exactly.
    index('idx_issues_worktree_folded')
      .on(table.workspaceId, sql`lower(replace(${table.worktreePath}, '/', '\\'))`)
      .where(sql`${table.worktreePath} IS NOT NULL AND ${table.deletedAt} IS NULL`),
    // WHO USES A SANDBOX (POD-9333): the live tasks placed on one machine. A reader must say
    // `machine_id = ? AND deleted_at IS NULL`; most tasks are placed on none.
    index('idx_issues_machine')
      .on(table.workspaceId, table.machineId, table.seq)
      .where(sql`${table.machineId} IS NOT NULL AND ${table.deletedAt} IS NULL`),
    // The ON DELETE SET NULL of `superseded_by` and `duplicate_of`: without
    // these, deleting one issue scanned every issue twice (POD-6148).
    index('idx_issues_superseded_by')
      .on(table.workspaceId, table.supersededBy)
      .where(sql`${table.supersededBy} IS NOT NULL`),
    index('idx_issues_duplicate_of')
      .on(table.workspaceId, table.duplicateOf)
      .where(sql`${table.duplicateOf} IS NOT NULL`),
    // The agent-profile deletion guard looks up the issues that name a profile;
    // most issues name none (POD-6148).
    index('idx_issues_agent_profile')
      .on(table.workspaceId, table.agentProfileId)
      .where(sql`${table.agentProfileId} IS NOT NULL`),
    check(
      'issues_check_1',
      sql`stage IN ('proposed', 'backlog', 'planning', 'in_progress', 'review', 'done')`,
    ),
    check('issues_check_2', sql`priority BETWEEN 0 AND 4`),
    check('issues_check_3', sql`type IN ('task', 'phase', 'decision')`),
  ],
)

/** Last git facts observed on an issue event; the sync log is never their source. */
export const issueGitStates = sqliteTable(
  'issue_git_states',
  {
    issueId: text('issue_id')
      .$type<IssueId>()

      .notNull(),
    factsJson: text('facts_json').notNull(),
    updatedAt: text('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.issueId], name: 'issue_git_states_pk' }),
    workspaceRef({
      name: 'fk_issue_git_states_issue_id_issues_id_fk',
      columns: [table.workspaceId, table.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
      onDelete: 'cascade',
    }),
  ],
)

// LEGACY(remove-after: 2027-02): the approval rows of a binary before POD-6674, kept so a rollback is a binary swap; POD-6674 copied them into `effects`. Dropping it removes that rollback.
export const approvalRequests = sqliteTable(
  'approval_requests',
  {
    id: text().notNull(),
    machineId: text('machine_id').$type<MachineId>().notNull(),
    sessionId: text('session_id').$type<SessionId>().notNull(),
    issueId: text('issue_id').$type<IssueId>(),
    opJson: text('op_json').notNull(),
    status: text().default('pending').notNull(),
    createdAt: text('created_at').notNull(),
    actor: text('actor'),
    onBehalfOf: text('on_behalf_of'),
    decidedAt: text('decided_at'),
    resultText: text('result_text'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'approval_requests_pk' }),
    index('idx_approval_requests_status').on(table.workspaceId, table.status, table.createdAt),
    check(
      'approval_requests_check_4',
      sql`status IN ('pending','denied','executing','succeeded','failed')`,
    ),
  ],
)

export const locks = sqliteTable(
  'locks',
  {
    repoId: text('repo_id').$type<RepoId>().notNull(),
    name: text().notNull(),
    holderSessionId: text('holder_session_id').$type<SessionId>(),
    holderIssueId: text('holder_issue_id').$type<IssueId>(),
    holderLabel: text('holder_label').notNull(),
    note: text(),
    acquiredAt: text('acquired_at').notNull(),
    expiresAt: text('expires_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    index('idx_locks_expires').on(table.workspaceId, table.expiresAt),
    index('idx_locks_holder_session').on(table.workspaceId, table.holderSessionId),
    primaryKey({ columns: [table.workspaceId, table.repoId, table.name], name: 'locks_pk' }),
  ],
)

export const lockWaiters = sqliteTable(
  'lock_waiters',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    repoId: text('repo_id').$type<RepoId>().notNull(),
    name: text().notNull(),
    sessionId: text('session_id').$type<SessionId>().notNull(),
    issueId: text('issue_id').$type<IssueId>(),
    label: text().notNull(),
    ttlSeconds: integer('ttl_seconds').notNull().default(120),
    note: text(),
    enqueuedAt: text('enqueued_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    unique('lock_waiters_workspace_id_id_unique').on(table.workspaceId, table.id),
    index('idx_lock_waiters_session').on(table.workspaceId, table.sessionId),
    index('idx_lock_waiters_lock').on(table.workspaceId, table.repoId, table.name, table.id),
    unique().on(table.workspaceId, table.repoId, table.name, table.sessionId),
  ],
)

export const messages = sqliteTable(
  'messages',
  {
    id: text().notNull(),
    threadId: text('thread_id').$type<ThreadId>().notNull(),
    inReplyTo: text('in_reply_to'),
    fromKind: text('from_kind').notNull(),
    fromSession: text('from_session').$type<SessionId>(),
    fromIssue: text('from_issue').$type<IssueId>(),
    // Transport-stamped attribution pair plus the opaque reference needed to
    // re-resolve an agent's delegation live on every apply.
    actorKind: text('actor_kind'),
    actorId: text('actor_id'),
    onBehalfOf: text('on_behalf_of').$type<UserId>(),
    delegationRef: text('delegation_ref'),
    toKind: text('to_kind').notNull(),
    toId: text('to_id'),
    kind: text().default('message').notNull(),
    urgency: text().default('fyi').notNull(),
    lifecycle: text().default('wait').notNull(),
    body: text().notNull(),
    attachmentsJson: text('attachments_json'),
    expiresAt: text('expires_at'),
    createdAt: text('created_at').notNull(),
    // The delivery lifecycle [POD-4765]: `MessageDelivery` in @podium/model is
    // the table of allowed moves, and every write goes through the store's
    // guarded move. Only moves forward.
    deliveryStatus: text('delivery_status')
      .$type<MessageDeliveryStatus>()
      .default('stored')
      .notNull(),
    // HOW THE AGENT PROGRAM HOLDS AN `accepted` MESSAGE [POD-4885]: `memory`
    // (lost if the program exits) or `durable` (survives a restart; no timer
    // may move it to `unknown`). Set with the move to `accepted` and kept
    // after it; null for a message the program never reported taking.
    deliveryHeld: text('delivery_held').$type<MessageHeld>(),
    deliveredAt: text('delivered_at'),
    deliveredTo: text('delivered_to').$type<SessionId>(),
    ackedBy: text('acked_by'),
    hop: integer().default(0).notNull(),
    clampedFrom: text('clamped_from'),
    remindedAt: text('reminded_at'),
    fromName: text('from_name'),
    readAt: text('read_at'),
    injectedAt: text('injected_at'),
    deliveryDeferredAt: text('delivery_deferred_at'),
    deliveryDeferredReason: text('delivery_deferred_reason'),
    deadLetteredAt: text('dead_lettered_at'),
    // A response is OPT-IN [POD-835 §04b]: only a `--expect-response` send (or a
    // `question`) sets this. It is the sole trigger for the stop-hook reminder and
    // the steward settle-nag — an ordinary message owes no reply, so receipt alone
    // (mechanically proven by the ledger, POD-834) never generates ack traffic.
    expectsResponse: integer('expects_response', { mode: 'boolean' }).default(sql`0`).notNull(),
    // Message-backed notification identity. Both are null for
    // ordinary mail; consume/dismiss retires the matching arbiter fact.
    factKey: text('fact_key'),
    factTarget: text('fact_target'),
    // WHICH ENTRY IN THE AGENT'S OWN HISTORY THIS MESSAGE BECAME [POD-4774]:
    // the transcript item id (and its opaque cursor) the agent's machine named
    // when it confirmed delivery, so the chat matches a message to its entry by
    // id, never by text. Null until named, and null for good when the harness
    // gave no way to identify the item. Written once; the first naming wins.
    transcriptItemId: text('transcript_item_id'),
    transcriptItemCursor: text('transcript_item_cursor'),
    // THE AGENT PROGRAM'S OWN IDS FOR THIS MESSAGE [POD-4841]: a JSON list of
    // `{ kind, id }` (its turn id, prompt id, the id it echoed back) as the
    // agent's machine reported them, so the message can be looked up in that
    // program's history later. Null until the first id; a list that only
    // grows. Plain text, read with a quarantine: an unreadable list reads as
    // none and never fails a message read.
    harnessRefJson: text('harness_ref_json'),
    // THE SENDER DISMISSED THE NOTICE [POD-4764]: a chat message that failed,
    // expired or was lost track of stays on every device's feed as something to
    // look at until its sender dismisses it (or sends it again, which dismisses
    // the old one). A stamp, not a status: the delivery ledger still says what
    // happened to the message.
    noticeDismissedAt: text('notice_dismissed_at'),
    // THE SENDER ASKED TO RETRACT IT [POD-4776]: a stamp, not a status. The
    // retract wins only if it reaches the agent's machine before typing starts;
    // the delivery status then says `cancelled`, and otherwise says how far the
    // message got — which, beside this stamp, is "too late to retract".
    retractRequestedAt: text('retract_requested_at'),
    // MESSAGE CONTEXT [POD-7777]: what the server's message context providers
    // put in front of this message when it was first handed to a session. The
    // person did not write it: it is typed to the agent inside the context
    // markers and folded by every conversation view, and it is in no synced
    // record and no search index. `context_at` says the providers ran (set even
    // when none gave text), so they never run twice; null context = none.
    context: text('context'),
    contextAt: text('context_at'),
    // What the sending client app had on screen at the send (`SenderFocus`,
    // JSON). Kept only until the context is composed: the same write clears it.
    focusJson: text('focus_json'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'messages_pk' }),
    // Ordered by time so the ledger's arms merge without a sort (POD-6148).
    index('idx_messages_delivered_to_time').on(
      table.workspaceId,
      table.deliveredTo,
      table.createdAt,
      table.id,
    ),
    // THE CHAT FEED'S BOOT READ [POD-4764]: a person's messages into sessions
    // that are not settled yet or still await their sender's attention. Partial,
    // so the read touches only that handful and never the confirmed history.
    index('idx_messages_open_chat')
      .on(table.workspaceId, table.createdAt)
      .where(
        sql`${table.fromKind} = 'operator' AND ${table.toKind} = 'session' AND ${table.noticeDismissedAt} IS NULL AND ${table.deliveryStatus} NOT IN ('confirmed', 'cancelled')`,
      ),
    // The THIRD arm of the ledger's OR [POD-1931]. `messages.ledger` asks
    // `from_session = ? OR (to_kind='session' AND to_id = ?) OR delivered_to = ?`;
    // the other two arms were indexed and this one was not, so SQLite could not
    // take the OR-by-union path and fell back to SCAN messages + a temp B-tree
    // for the ORDER BY. Measured on the live server: 8 calls costing 8,214ms of
    // blocked event loop in five minutes, over only 6,969 rows — `SELECT *`
    // drags every message body through the scan.
    index('idx_messages_from_session_time').on(
      table.workspaceId,
      table.fromSession,
      table.createdAt,
      table.id,
    ),
    // The ledger's issue arm and a recipient's history, newest first (POD-6148).
    // Before these the issue ledger read every message and sorted it.
    index('idx_messages_from_issue')
      .on(table.workspaceId, table.fromIssue, table.createdAt, table.id)
      .where(sql`${table.fromIssue} IS NOT NULL`),
    index('idx_messages_recipient_time').on(
      table.workspaceId,
      table.toKind,
      table.toId,
      table.createdAt,
      table.id,
    ),
    // Replies to a message by kind: a correlated NOT EXISTS scanned every
    // message once per candidate row (POD-6148).
    index('idx_messages_reply')
      .on(table.workspaceId, table.inReplyTo, table.kind)
      .where(sql`${table.inReplyTo} IS NOT NULL`),
    index('idx_messages_thread').on(table.workspaceId, table.threadId),
    check('messages_check_5', sql`from_kind IN ('operator','agent','system')`),
    check('messages_check_6', sql`to_kind IN ('issue','session','operator')`),
    check('messages_check_7', sql`kind IN ('message','ack','notification','question')`),
    check('messages_check_8', sql`urgency IN ('fyi','next-turn','interrupt')`),
    check('messages_check_9', sql`lifecycle IN ('wait','wake')`),
    // A LITERAL, because this file may not value-import @podium/model (see the
    // header). `message-delivery-status.test.ts` holds it equal to
    // `MESSAGE_DELIVERY_STATUSES`, so the machine's states are what the CHECK
    // admits.
    check(
      'messages_delivery_status',
      sql`delivery_status IN ('stored','dispatched','reached-machine','typing','typed','accepted','confirmed','cancelled','failed','expired','unknown')`,
    ),
    // `MESSAGE_HELD` in @podium/model, held equal by the same test.
    check('messages_delivery_held', sql`delivery_held IN ('memory','durable')`),
    // A recipient's rows by where delivery stands, oldest first: the mailbox and
    // pending-count reads.
    index('idx_messages_recipient_delivery').on(
      table.workspaceId,
      table.toKind,
      table.toId,
      table.deliveryStatus,
      table.createdAt,
      table.id,
    ),
    // Every row in one delivery status, oldest first: the queue scans.
    index('idx_messages_delivery_order').on(
      table.workspaceId,
      table.deliveryStatus,
      table.createdAt,
      table.id,
    ),
    // The janitor's expiry scans, over the rows the server still holds: a row
    // handed on cannot expire (POD-4765), so it must not sit at the head of
    // every page either.
    index('idx_messages_delivery_expiry_explicit').on(
      table.workspaceId,
      table.deliveryStatus,
      table.expiresAt,
      table.id,
    ),
    index('idx_messages_delivery_expiry_implicit').on(
      table.workspaceId,
      table.deliveryStatus,
      table.lifecycle,
      table.expiresAt,
      table.createdAt,
      table.id,
    ),
  ],
)

export const messageWakeCooldowns = sqliteTable(
  'message_wake_cooldowns',
  {
    key: text().notNull(),
    attemptedAt: text('attempted_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.key], name: 'message_wake_cooldowns_pk' }),
  ],
)

/**
 * THE HOP OF A SESSION'S CURRENT TURN (POD-7911, design POD-7834 D6): one row per session,
 * the hop of the message that started the turn the agent is in, so a chain of agent-to-agent
 * messages is counted the same in every server process and across a restart. Written when a
 * message is handed on, typed or confirmed; deleted when the agent becomes idle and with the
 * session's queued rows. Not synced: no record reads it.
 */
export const sessionMessageHops = sqliteTable(
  'session_message_hops',
  {
    sessionId: text('session_id').$type<SessionId>().notNull(),
    hop: integer().notNull(),
    setAt: text('set_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.sessionId], name: 'session_message_hops_pk' }),
  ],
)

/**
 * THE SPAWN BUDGET, COUNTED IN THE DATABASE (POD-7911, design POD-7834 D8): how many agents
 * messages started for one issue on one UTC day (`YYYY-MM-DD`). A unit is taken by one guarded
 * upsert (`count + 1 WHERE count < limit`), so two processes cannot overspend it; a key's
 * earlier days are deleted when it takes one. Not synced: no record reads it.
 */
export const messageSpawnBudgets = sqliteTable(
  'message_spawn_budgets',
  {
    issueKey: text('issue_key').notNull(),
    day: text().notNull(),
    count: integer().notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.issueKey, table.day],
      name: 'message_spawn_budgets_pk',
    }),
  ],
)

/** Per-READER receipts [POD-1379]: one row per (message, session that has seen
 *  it). `messages.delivery_status` stays the DELIVERY ledger (one pipeline per message);
 *  this table is the per-session "already in my context" ledger, so several
 *  agents on one issue each get the shared mailbox exactly once and no agent's
 *  read consumes a peer's unread status. */
export const messageReads = sqliteTable(
  'message_reads',
  {
    messageId: text('message_id').notNull(),
    sessionId: text('session_id').$type<SessionId>().notNull(),
    readAt: text('read_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.messageId, table.sessionId],
      name: 'message_reads_pk',
    }),
    index('idx_message_reads_session').on(table.workspaceId, table.sessionId),
  ],
)

export const maintenanceCommands = sqliteTable(
  'maintenance_commands',
  {
    jobKind: text('job_kind').notNull(),
    runKey: text('run_key').notNull(),
    resultJson: text('result_json').notNull(),
    appliedAt: text('applied_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.jobKind, table.runKey],
      name: 'maintenance_commands_pk',
    }),
    /**
     * THE RECEIPT PRUNE'S ORDER (POD-7035). `pruneOldestCommands` deletes the
     * oldest receipts by `(applied_at, job_kind, run_key)`, and the janitor's
     * planner finds and counts them by `applied_at`. Without this index each was
     * a scan of the whole ledger plus a temp B-tree: 216k rows, 627 ms a call, on
     * every janitor tick. With it the prune reads its batch off the front of the
     * index and stops.
     */
    index('idx_maintenance_commands_applied_at').on(
      table.workspaceId,
      table.appliedAt,
      table.jobKind,
      table.runKey,
    ),
  ],
)

export const recapWatermarks = sqliteTable(
  'recap_watermarks',
  {
    reader: text().notNull(),
    sessionId: text('session_id').$type<SessionId>().notNull(),
    watermark: text().notNull(),
    updatedAt: text('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.reader, table.sessionId],
      name: 'recap_watermarks_pk',
    }),
  ],
)

/**
 * SETTINGS HELD BY THE DAEMON (POD-7689; POD-7667 design §3): the delivery state of one
 * setting on one machine, for a feature that keeps no acted-on revision on its own record.
 * The value and its revision live on the feature's record; this row says which revision was last
 * sent to the machine and which one its daemon reported acting on, with what outcome. One row per
 * machine, scope, scope id and key; dropped with the setting.
 */
export const machineSettingState = sqliteTable(
  'machine_setting_state',
  {
    machineId: text('machine_id').$type<MachineId>().notNull(),
    /** `machine` or `session`. */
    scope: text().notNull(),
    /** The machine id or the session id. */
    scopeId: text('scope_id').notNull(),
    key: text().notNull(),
    /** The newest revision sent to the machine; 0 when none. */
    sentRevision: integer('sent_revision').notNull().default(0),
    /** The newest revision the daemon reported acting on; 0 when none. */
    observedRevision: integer('observed_revision').notNull().default(0),
    /** `done` or `refused`, for `observed_revision`. */
    outcome: text(),
    reason: text(),
    /** When the daemon's report of `observed_revision` was stored. */
    observedAt: text('observed_at'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.machineId, table.scope, table.scopeId, table.key],
      name: 'machine_setting_state_pk',
    }),
  ],
)

/**
 * MACHINE PAIRING CODES (POD-7998, design POD-7997 section 3). A code a member minted for a new
 * machine's join command, kept as its SHA-256 so any server process can redeem it once and it
 * survives a restart. Server-only: not a record source, never synced, no change-log row. A
 * redeem deletes the row whatever follows; the background worker deletes expired rows
 * (`machines.pairing-code-expiry`).
 */
export const machinePairingCodes = sqliteTable(
  'machine_pairing_codes',
  {
    ...workspaceColumn(),
    /** SHA-256 hex of the code exactly as minted. The code itself is never stored. */
    codeHash: text('code_hash').notNull(),
    /** The `PairingGrant`, installation id included. It holds no secret. */
    grantJson: text('grant_json').notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.codeHash],
      name: 'machine_pairing_codes_pk',
    }),
    index('idx_machine_pairing_codes_expiry').on(table.workspaceId, table.expiresAt),
  ],
)

/**
 * CHATGPT SIGN-IN ATTEMPTS (POD-7999, design POD-7997 section 3). One "sign in with ChatGPT"
 * attempt, so any server process can complete it, exactly once, and it survives a restart.
 * `state` is kept only as its SHA-256; the `nonce` and PKCE `verifier` are sealed by the vault,
 * bound to the attempt id, and cleared once the attempt is done. Server-only: not a record
 * source, never synced, no change-log row. The background worker deletes a row ten minutes after
 * its attempt ended (`credentials.chatgpt-attempt-expiry`).
 */
export const chatgptSignInAttempts = sqliteTable(
  'chatgpt_sign_in_attempts',
  {
    ...workspaceColumn(),
    /** `chatgpt_<uuid>`. */
    id: text().notNull(),
    ownerUserId: text('owner_user_id').$type<UserId>().notNull(),
    label: text(),
    /** SHA-256 hex of the attempt's `state`. The state itself is never stored. */
    stateHash: text('state_hash').notNull(),
    redirectUri: text('redirect_uri').notNull(),
    /** A sign-in again to an existing credential: its id, client id and account fingerprint. */
    returningJson: text('returning_json'),
    /** `{ nonce, verifier }` sealed by the vault; null once the attempt is done. */
    sealedCiphertext: blob('sealed_ciphertext', { mode: 'buffer' }),
    sealedNonce: blob('sealed_nonce', { mode: 'buffer' }),
    sealedKeyId: text('sealed_key_id'),
    /** `waiting`, `completing` (claimed by one process) or `done`. */
    phase: text().$type<'waiting' | 'completing' | 'done'>().notNull(),
    claimedAt: integer('claimed_at'),
    /** The `ChatgptSignInStatus` the attempt ended with. */
    outcomeJson: text('outcome_json'),
    /**
     * How the machine's listener of a still waiting attempt ended (POD-8189): the reason of its
     * `chatgpt.listen` command (`port-in-use`, `timed-out`, `interrupted`, `expired`, ...), or
     * null while it listens or when the attempt names no machine. The attempt itself goes on:
     * a paste still completes it.
     */
    listenerEnd: text('listener_end'),
    createdAt: integer('created_at').notNull(),
    /** Created plus ten minutes: a completion after it is refused. */
    expiresAt: integer('expires_at').notNull(),
    /** When the background worker deletes the row: ten minutes after the attempt ended. */
    deleteAt: integer('delete_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'chatgpt_sign_in_attempts_pk' }),
    uniqueIndex('chatgpt_sign_in_attempts_state_hash').on(table.workspaceId, table.stateHash),
    index('idx_chatgpt_sign_in_attempts_delete').on(table.workspaceId, table.deleteAt),
    check('chatgpt_sign_in_attempts_phase', sql`phase IN ('waiting', 'completing', 'done')`),
  ],
)

/**
 * MOVING A SESSION TO ANOTHER MACHINE, AS A ROW (POD-8072). One row per move of one session:
 * its id (`mov_<uuid>`, also the `transferId` of the daemons' binding steps), both machines, the
 * step whose machine command is open and the base agreement's round, and how it ended. Every leg
 * is a machine command named after the move (`handoff:<move id>:<leg>`); the end of each leg
 * moves this row in its own transaction (`advanceMove`), in any server process. It serves the
 * session handoff ONLY and has no free-form field. At most one open move per session (the
 * partial unique index), decided by the database in any process. Whether a side holds a claim is
 * read from that side's claim leg's command row (`handedOver`), never stored here.
 */
export const machineMoves = sqliteTable(
  'machine_moves',
  {
    ...workspaceColumn(),
    /** `mov_<uuid>`. */
    id: text().notNull(),
    sessionId: text('session_id').$type<SessionId>().notNull(),
    sourceMachineId: text('source_machine_id').$type<MachineId>().notNull(),
    targetMachineId: text('target_machine_id').$type<MachineId>().notNull(),
    /** The step whose command is open (`cloning` … `aborting`), or the last one once ended. */
    step: text().notNull(),
    /** The base agreement's round (1, or 2 after a round-1 `no-common-base`). */
    round: integer().notNull(),
    /** NULL while open; `done`, `rolled-back`, `target-kept`, `failed`, `cancelled`, `session-deleted`. */
    outcome: text(),
    /** A named reason (`no-common-base`, `source-commit-failed`, …), never free text. */
    reason: text(),
    /** Who asked: `user:<id>`, or `session:<id>` for an agent. */
    requestedBy: text('requested_by').notNull(),
    /** The member the move runs for: the asker, or the member an agent acts for. */
    accountableMember: text('accountable_member').$type<UserId>().notNull(),
    /** The `session.handoff` effect record the person sees. */
    effectId: text('effect_id').notNull(),
    sourceRepoPath: text('source_repo_path').notNull(),
    /** The repository's path on the target, once known (after its clone). */
    targetRepoPath: text('target_repo_path'),
    /** Where the session lands on the target, once the import answered. */
    targetCwd: text('target_cwd'),
    /** Each side's abort: NULL (none), `open`, `ended`, `failed`. */
    sourceAbort: text('source_abort'),
    targetAbort: text('target_abort'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'machine_moves_pk' }),
    index('idx_machine_moves_ended')
      .on(table.workspaceId, table.updatedAt, table.id)
      .where(sql`"outcome" IS NOT NULL`),
    uniqueIndex('machine_moves_open_session')
      .on(table.workspaceId, table.sessionId)
      .where(sql`"outcome" IS NULL`),
  ],
)

/**
 * A SIGN-IN TO AN AGENT PROGRAM ON A MACHINE, AS A ROW (POD-8117; credential management §6 way 2).
 * Its own id (`signin_<uuid>`): a sign-in again of the same credential is a new row. At most one
 * open attempt per credential (the partial unique index). No token, code or key: the login stays
 * in the machine's home, and the row holds only who signed in once the machine reports it.
 */
export const credentialSignInAttempts = sqliteTable(
  'credential_sign_in_attempts',
  {
    ...workspaceColumn(),
    /** `signin_<uuid>`. */
    id: text().notNull(),
    /** The credential the attempt signs in: an existing one's id, or the id a new one gets. */
    credentialId: text('credential_id').$type<CredentialId>().notNull(),
    /** The credential already existed when the attempt started (a sign-in again). */
    renews: integer({ mode: 'boolean' }).notNull(),
    userId: text('user_id').$type<UserId>().notNull(),
    machineId: text('machine_id').$type<MachineId>().notNull(),
    /** The credential type (`CredentialTypeId`) and the harness whose home it signs in to. */
    credentialType: text('credential_type').notNull(),
    harness: text().notNull(),
    /** The name the person gave a new credential. */
    label: text(),
    /** The home `home.ensure` made or found, and whether THIS attempt made it. */
    homeId: text('home_id'),
    homeCreated: integer('home_created', { mode: 'boolean' }),
    /** The terminal that runs the vendor's sign-in, once the home exists. */
    sessionId: text('session_id').$type<SessionId>(),
    /** The sign-in terminal's exit code, once it exited. */
    exitCode: integer('exit_code'),
    state: text()
      .$type<
        | 'ensuring-home'
        | 'waiting-for-person'
        | 'waiting-for-login-report'
        | 'succeeded'
        | 'failed'
        | 'expired'
        | 'cancelled'
      >()
      .notNull(),
    /** Why it ended; while it waits for the login report, the sentence its deadline ends it with. */
    reason: text(),
    /** The signed-in status (credential, label, email, outcome), once succeeded. */
    outcomeJson: text('outcome_json'),
    /** When the open attempt ends unless the login arrived: the start plus 30 minutes, or 30 s after the terminal exited 0. */
    expiresAt: integer('expires_at').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    /** When it ended; the background worker deletes the row 15 minutes later. */
    endedAt: integer('ended_at'),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'credential_sign_in_attempts_pk' }),
    uniqueIndex('credential_sign_in_attempts_open')
      .on(table.workspaceId, table.credentialId)
      .where(sql`"state" IN ('ensuring-home', 'waiting-for-person', 'waiting-for-login-report')`),
    index('idx_credential_sign_in_attempts_session').on(table.workspaceId, table.sessionId),
    index('idx_credential_sign_in_attempts_home').on(
      table.workspaceId,
      table.machineId,
      table.homeId,
    ),
    check(
      'credential_sign_in_attempts_state',
      sql`state IN ('ensuring-home', 'waiting-for-person', 'waiting-for-login-report', 'succeeded', 'failed', 'expired', 'cancelled')`,
    ),
  ],
)

export const workflows = sqliteTable(
  'workflows',
  {
    id: text().notNull(),
    name: text().notNull(),
    description: text().default('').notNull(),
    scope: text().notNull(),
    scopeRef: text('scope_ref'),
    latestRevisionId: text('latest_revision_id'),
    archivedAt: text('archived_at'),
    createdByKind: text('created_by_kind').notNull(),
    createdById: text('created_by_id'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    ownerUserId: text('owner_user_id').$type<UserId>().notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'workflows_pk' }),
    uniqueIndex('workflows_scope_name_active')
      .on(table.workspaceId, table.scope, sql`COALESCE(${table.scopeRef}, '')`, table.name)
      .where(sql`${table.archivedAt} IS NULL`),
    check('workflows_check_21', sql`scope IN ('global', 'repository', 'task')`),
    check('workflows_check_22', sql`created_by_kind IN ('operator', 'session')`),
  ],
)

export const workflowRevisions = sqliteTable(
  'workflow_revisions',
  {
    id: text().notNull(),
    workflowId: text('workflow_id').notNull(),
    version: integer().notNull(),
    instructions: text().notNull(),
    stepsJson: text('steps_json').default('[]').notNull(),
    createdByKind: text('created_by_kind').notNull(),
    createdById: text('created_by_id'),
    createdAt: text('created_at').notNull(),
    publishedAt: text('published_at'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'workflow_revisions_pk' }),
    workspaceRef({
      name: 'fk_workflow_revisions_workflow_id_workflows_id_fk',
      columns: [table.workspaceId, table.workflowId],
      foreignColumns: [workflows.workspaceId, workflows.id],
      onDelete: 'cascade',
    }),
    index('workflow_revisions_workflow').on(table.workspaceId, table.workflowId, table.version),
    check('workflow_revisions_check_11', sql`version > 0`),
    check('workflow_revisions_check_12', sql`created_by_kind IN ('operator', 'session')`),
    unique().on(table.workspaceId, table.workflowId, table.version),
  ],
)

export const workflowBindings = sqliteTable(
  'workflow_bindings',
  {
    targetKind: text('target_kind').notNull(),
    targetId: text('target_id').notNull(),
    revisionId: text('revision_id').notNull(),
    updatedByKind: text('updated_by_kind').notNull(),
    updatedById: text('updated_by_id'),
    updatedAt: text('updated_at').notNull(),
    ownerUserId: text('owner_user_id').$type<UserId>().notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    workspaceRef({
      name: 'fk_workflow_bindings_revision_id_workflow_revisions_id_fk',
      columns: [table.workspaceId, table.revisionId],
      foreignColumns: [workflowRevisions.workspaceId, workflowRevisions.id],
      onDelete: 'restrict',
    }),
    primaryKey({
      columns: [table.workspaceId, table.targetKind, table.targetId],
      name: 'workflow_bindings_pk',
    }),
    check(
      'workflow_bindings_check_13',
      sql`target_kind IN ('global', 'repository', 'issue', 'session')`,
    ),
    check('workflow_bindings_check_14', sql`updated_by_kind IN ('operator', 'session')`),
  ],
)

/**
 * AGENT PROFILES (POD-6107, flight deck D3/D4): named agent setups that issues
 * and sessions point at. Instance-wide configuration edited only by people.
 *
 * `candidates` is the ordered JSON list of `{harness, model, effort}`; the first
 * one usable on the target machine is picked when a session starts. The table
 * was NEW rather than a rename of `execution_profiles`, which then still backed
 * the workflows feature; POD-6114 moved workflows onto this table and dropped
 * that one. A profile names no credential account: a session takes the
 * Settings account when it starts.
 */
export const agentProfiles = sqliteTable(
  'agent_profiles',
  {
    id: text().notNull(),
    name: text().notNull(),
    description: text().default('').notNull(),
    candidatesJson: text('candidates_json').default('[]').notNull(),
    machineId: text('machine_id').$type<MachineId>(),
    instructions: text().default('').notNull(),
    createdBy: text('created_by'),
    updatedBy: text('updated_by'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'agent_profiles_pk' }),
    unique('agent_profiles_name_unique').on(table.workspaceId, table.name),
  ],
)

/**
 * AN OUTSIDE ASSISTANT'S CONNECTION (POD-9275): a member connected ChatGPT, Claude or another
 * OAuth client to this workspace. ADR 9's delegation record: it names the actor
 * (`connection:<id>`), the member it acts for and the policy the member set. Its scope is not
 * stored: the member's tasks in the allowed repositories, or with `all_tasks` 0 only the issues
 * whose `created_by_actor` is that actor. It holds NO rights: the member's current ones are read on every
 * call. No token is stored here; the platform owns those and asks whether the row is live.
 *
 * ONE LIVE ROW per (member, client). A revoke keeps the row and frees the slot, so connecting
 * again makes a new id and the old one never works again.
 *
 * NO HOME ISSUE ANY MORE (POD-9313). A connection made before it filed its tasks under a home
 * issue. `home_issue_id` stays for the build before, which still reads it, and is empty on every
 * new row. The job `assistant-connections.lift-home-tasks` lifts those tasks to the top level of
 * their own projects and sets `home_retired_at`; a contract step drops both and the index.
 */
export const assistantConnections = sqliteTable(
  'assistant_connections',
  {
    id: text().$type<AssistantConnectionId>().notNull(),
    memberId: text('member_id').$type<UserId>().notNull(),
    /** UNBRANDED: the OAuth client id, minted by the authorization server or a metadata URL. */
    clientId: text('client_id').notNull(),
    clientName: text('client_name').notNull(),
    homeIssueId: text('home_issue_id').$type<IssueId>().notNull(),
    /** The repository ids it may use, as a JSON array; NULL: every repository. */
    reposJson: text('repos_json'),
    /** The profile its tasks start with; NULL: the member's default. */
    agentProfileId: text('agent_profile_id'),
    createdAt: text('created_at').notNull(),
    lastUsedAt: text('last_used_at'),
    revokedAt: text('revoked_at'),
    /**
     * 1: it sees and steers its member's tasks. 0: only the tasks it started, which is what the
     * person was asked before POD-9313; they widen it in Settings.
     */
    allTasks: integer('all_tasks', { mode: 'boolean' }).default(sql`0`).notNull(),
    /** Since when its member has it paused in Settings; NULL: it may act. */
    pausedAt: text('paused_at'),
    /** When its home issue stopped mattering; NULL with a `home_issue_id`: not lifted yet. */
    homeRetiredAt: text('home_retired_at'),
    /** What its member calls it; NULL: the name the client registered (`client_name`). */
    nickname: text(),
    /**
     * What its tasks run with unless something else is named, as its member told the assistant or
     * chose in Settings; NULL each: nothing remembered. UNREFERENCED: a machine that is gone is
     * said so at the next start, never swapped for another.
     */
    defaultMachineId: text('default_machine_id').$type<MachineId>(),
    defaultAgent: text('default_agent'),
    defaultModel: text('default_model'),
    defaultEffort: text('default_effort'),
    /** Its person switched on alerts (POD-9406); the address and the last delivery are beside it. */
    alertsOn: integer('alerts_on', { mode: 'boolean' }).default(sql`0`).notNull(),
    /** `AlertSettings` (store/assistant-alerts.ts); the key is a sealed row of `workspace_secrets`. */
    alertsJson: text('alerts_json'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'assistant_connections_pk' }),
    uniqueIndex('idx_assistant_connections_live')
      .on(table.workspaceId, table.memberId, table.clientId)
      .where(sql`${table.revokedAt} IS NULL`),
    // A member's connections in Settings, newest first.
    index('idx_assistant_connections_member').on(
      table.workspaceId,
      table.memberId,
      table.createdAt,
      table.id,
    ),
    // "Is this issue the home of a live connection?", which only the build before asks.
    index('idx_assistant_connections_home')
      .on(table.workspaceId, table.homeIssueId)
      .where(sql`${table.revokedAt} IS NULL`),
  ],
)

export const workflowRuns = sqliteTable(
  'workflow_runs',
  {
    id: text().notNull(),
    subjectKind: text('subject_kind').notNull(),
    subjectId: text('subject_id').notNull(),
    coordinatorSessionId: text('coordinator_session_id').$type<SessionId>().notNull(),
    revisionId: text('revision_id').notNull(),
    status: text().notNull(),
    supersedesRunId: text('supersedes_run_id'),
    startedAt: text('started_at').notNull(),
    completedAt: text('completed_at'),
    ownerUserId: text('owner_user_id').$type<UserId>().notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'workflow_runs_pk' }),
    workspaceRef({
      name: 'fk_workflow_runs_revision_id_workflow_revisions_id_fk',
      columns: [table.workspaceId, table.revisionId],
      foreignColumns: [workflowRevisions.workspaceId, workflowRevisions.id],
      onDelete: 'restrict',
    }),
    workspaceRef({
      name: 'fk_workflow_runs_supersedes_run_id_workflow_runs_id_fk',
      columns: [table.workspaceId, table.supersedesRunId],
      foreignColumns: [table.workspaceId, table.id],
    }),
    uniqueIndex('workflow_runs_one_live_subject')
      .on(table.workspaceId, table.subjectKind, table.subjectId)
      .where(sql`${table.status} IN ('active', 'blocked')`),
    index('workflow_runs_coordinator').on(
      table.workspaceId,
      table.coordinatorSessionId,
      desc(table.startedAt),
    ),
    // The live runs, and a subject's runs, newest first (POD-6148). The partial
    // unique index above names its statuses as literals, so a query that binds
    // them as parameters cannot use it.
    index('workflow_runs_status').on(table.workspaceId, table.status, table.startedAt),
    index('workflow_runs_subject').on(
      table.workspaceId,
      table.subjectKind,
      table.subjectId,
      table.startedAt,
    ),
    // The run history, one keyset page at a time, newest first (POD-6209).
    index('workflow_runs_started').on(table.workspaceId, table.startedAt, table.id),
    check('workflow_runs_check_23', sql`subject_kind IN ('issue', 'session')`),
    check('workflow_runs_check_24', sql`status IN ('active', 'blocked', 'complete', 'superseded')`),
  ],
)

export const workflowRunSteps = sqliteTable(
  'workflow_run_steps',
  {
    runId: text('run_id').notNull(),
    stepId: text('step_id').notNull(),
    position: integer().notNull(),
    title: text().notNull(),
    instructions: text().default('').notNull(),
    completionGuidance: text('completion_guidance').default('').notNull(),
    /** The step's agent profile (POD-6114): its id, or the ref the step named
     *  when no such profile existed at run start. Dangling-tolerant, no FK. */
    agentProfileId: text('agent_profile_id'),
    /** The profile as it was when the run started, so editing it later never
     *  changes a run in flight. */
    agentProfileJson: text('agent_profile_json'),
    status: text().notNull(),
    assignedSessionId: text('assigned_session_id').$type<SessionId>(),
    attempt: integer().default(1).notNull(),
    summary: text().default('').notNull(),
    evidenceJson: text('evidence_json').default('{}').notNull(),
    observationJson: text('observation_json'),
    warningsJson: text('warnings_json').default('[]').notNull(),
    startedAt: text('started_at'),
    completedAt: text('completed_at'),
    ...workspaceColumn(),
  },
  (table) => [
    workspaceRef({
      name: 'fk_workflow_run_steps_run_id_workflow_runs_id_fk',
      columns: [table.workspaceId, table.runId],
      foreignColumns: [workflowRuns.workspaceId, workflowRuns.id],
      onDelete: 'cascade',
    }),
    index('workflow_run_steps_assignee').on(
      table.workspaceId,
      table.assignedSessionId,
      table.status,
    ),
    primaryKey({
      columns: [table.workspaceId, table.runId, table.stepId],
      name: 'workflow_run_steps_pk',
    }),
    check('workflow_run_steps_check_16', sql`position >= 0`),
    check(
      'workflow_run_steps_check_17',
      sql`status IN ('pending', 'active', 'blocked', 'complete', 'skipped')`,
    ),
    check('workflow_run_steps_check_18', sql`attempt > 0`),
    unique().on(table.workspaceId, table.runId, table.position),
  ],
)

export const workflowEvents = sqliteTable(
  'workflow_events',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    workflowId: text('workflow_id'),
    runId: text('run_id'),
    kind: text().notNull(),
    actorKind: text('actor_kind').notNull(),
    actorId: text('actor_id'),
    // ADR 9 D5 A3 (POD-731): attribution is a PAIR. `actor_*` above is WHICH agent
    // or session acted; this is WHICH HUMAN it acted for, stamped from the
    // transport principal and never from payload. Nullable because rows written
    // before this column have no human recorded and inventing one would be a lie
    // in an audit trail — and because a `system` principal has none by
    // construction (ADR 3 Amendment 1 D14.2/D21).
    onBehalfOf: text('on_behalf_of'),
    payloadJson: text('payload_json').default('{}').notNull(),
    createdAt: text('created_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    unique('workflow_events_workspace_id_id_unique').on(table.workspaceId, table.id),
    index('workflow_events_run').on(table.workspaceId, table.runId, table.id),
    index('workflow_events_workflow').on(table.workspaceId, table.workflowId, table.id),
    check('workflow_events_check_19', sql`actor_kind IN ('operator', 'session')`),
  ],
)

// MANAGED PROVIDER KEYS ARE PER USER (POD-6360, user decision 2026-11-04).
// `id` is the row's storage key; `account_key` is the public account id a role
// selects (`managed:anthropic`), unique per owner. Sharing is explicit and
// never a fallback: `shared_with` is NULL (private) or a JSON array of user ids,
// where `*` is everyone. The three columns are nullable only because the change
// is expand-only; the migration backfills every existing row (owned by the first
// admin, shared with everyone: today's behaviour, recorded). A row without an
// owner is read as nobody's and is never injected.
export const accounts = sqliteTable(
  'accounts',
  {
    id: text().$type<AccountId>().notNull(),
    provider: text().notNull(),
    kind: text().notNull(),
    credential: text().notNull(),
    identity: text().default('').notNull(),
    scope: text().default('role').notNull(),
    createdAt: integer('created_at').notNull(),
    ownerUserId: text('owner_user_id').$type<UserId>(),
    // Legacy integration account selection column; current records use accountKey.
    ref: text().$type<AccountId>(),
    accountKey: text('account_key').$type<AccountId>(),
    sharedWith: text('shared_with'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'accounts_pk' }),
    uniqueIndex('accounts_owner_account_key').on(
      table.workspaceId,
      table.ownerUserId,
      table.accountKey,
    ),
    index('idx_accounts_account_key').on(table.workspaceId, table.accountKey),
  ],
)
/**
 * WHICH MACHINES A MEMBER SENT A CONNECTION TO (POD-6300; design §2.4, Q1).
 *
 * A connection is used on its owner's own custody machines without this row. On
 * a machine where the owner only holds `use`, the credential reaches the
 * machine only after the owner explicitly sent it there, having been told that
 * everyone running on that machine's OS account can read it.
 */
export const accountMachineSends = sqliteTable(
  'account_machine_sends',
  {
    accountId: text('account_id').$type<AccountId>().notNull(),
    machineId: text('machine_id').$type<MachineId>().notNull(),
    sentAt: text('sent_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    workspaceRef({
      name: 'fk_account_machine_sends_account_id_accounts_id_fk',
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [accounts.workspaceId, accounts.id],
      onDelete: 'cascade',
    }),
    primaryKey({
      columns: [table.workspaceId, table.accountId, table.machineId],
      name: 'account_machine_sends_pk',
    }),
  ],
)

/**
 * THE D11 CHECKBOX (POD-6301; design §2.5, §4.6, September addendum §4).
 *
 * One row per native login a member decided about: "use this connection on all
 * machines I hold custody of, now and in future". A native login is named by
 * its harness and the identity fingerprint its daemon reports, so a different
 * account found later is a different row and starts unticked. Unticking keeps
 * the row with `enabled = 0`: nothing already installed is recalled.
 *
 * `revision` grows on every change. A transfer remembers the revision it was
 * exported under and is refused at install if the row moved since (a stale
 * transfer).
 */
export const nativeLoginOptIns = sqliteTable(
  'native_login_opt_ins',
  {
    ownerUserId: text('owner_user_id').$type<UserId>().notNull(),
    harness: text().notNull(),
    fingerprint: text().notNull(),
    enabled: integer().notNull(),
    revision: integer().notNull(),
    updatedAt: text('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.ownerUserId, table.harness, table.fingerprint],
      name: 'native_login_opt_ins_pk',
    }),
  ],
)

/**
 * WHAT HAPPENED THE LAST TIME A TICKED LOGIN WAS COPIED TO A MACHINE (POD-6301).
 *
 * One row per (owner, login, destination machine), replaced on every attempt
 * that reached a decision: `installed`, or `preserved` when the machine already
 * had a different login, which Podium leaves in place and reports. It holds no
 * credential bytes.
 */
export const nativeLoginTransfers = sqliteTable(
  'native_login_transfers',
  {
    ownerUserId: text('owner_user_id').$type<UserId>().notNull(),
    harness: text().notNull(),
    fingerprint: text().notNull(),
    machineId: text('machine_id').$type<MachineId>().notNull(),
    outcome: text().notNull(),
    revision: integer().notNull(),
    at: text().notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.workspaceId,
        table.ownerUserId,
        table.harness,
        table.fingerprint,
        table.machineId,
      ],
      name: 'native_login_transfers_pk',
    }),
    check('native_login_transfers_outcome', sql`outcome IN ('installed', 'preserved')`),
  ],
)

/**
 * A MEMBER'S LATEST LOGIN IN A HARNESS'S OWN DIRECTORY ON ONE OF THEIR MACHINES (POD-8117).
 *
 * One row per (member, harness), replaced by the next login: the terminal that runs the
 * harness's login, the machine, and where it stands. Any server process moves it on: the request
 * that starts it, the terminal's exit and the machine's inventory report
 * (`modules/credentials/native-login.ts`). No secret: the login stays in the harness's directory.
 */
export const nativeLoginAttempts = sqliteTable(
  'native_login_attempts',
  {
    ...workspaceColumn(),
    userId: text('user_id').$type<UserId>().notNull(),
    harness: text().notNull(),
    machineId: text('machine_id').$type<MachineId>().notNull(),
    /** The terminal that runs the harness's login. */
    sessionId: text('session_id').$type<SessionId>().notNull(),
    state: text().$type<'running' | 'refreshing' | 'succeeded' | 'failed'>().notNull(),
    error: text(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.userId, table.harness],
      name: 'native_login_attempts_pk',
    }),
    index('idx_native_login_attempts_session').on(table.workspaceId, table.sessionId),
    index('idx_native_login_attempts_machine').on(table.workspaceId, table.machineId),
    check(
      'native_login_attempts_state',
      sql`state IN ('running', 'refreshing', 'succeeded', 'failed')`,
    ),
  ],
)

export const automations = sqliteTable(
  'automations',
  {
    id: text().$type<AutomationId>().notNull(),
    ownerUserId: text('owner_user_id').$type<UserId>().notNull(),
    createdByActor: text('created_by_actor').notNull(),
    createdByOnBehalfOf: text('created_by_on_behalf_of').$type<UserId>().notNull(),
    name: text().notNull(),
    enabled: integer({ mode: 'boolean' }).default(sql`0`).notNull(),
    repoPath: text('repo_path'),
    scheduleKind: text('schedule_kind').default('cron').notNull(),
    cron: text().notNull(),
    runAt: text('run_at'),
    targetSessionId: text('target_session_id').$type<SessionId>(),
    agentKind: text('agent_kind').notNull(),
    model: text().default('auto').notNull(),
    effort: text().default('auto').notNull(),
    prompt: text().notNull(),
    nextRunAt: text('next_run_at'),
    lastRunAt: text('last_run_at'),
    createdAt: text('created_at').notNull(),
    sessionMode: text('session_mode').default('fresh').notNull(),
    /** Ownership outlives the row (POD-1509): a removal cannot be scoped from
     *  post-delete state, so `remove` stamps this instead of deleting. */
    deletedAt: text('deleted_at'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'automations_pk' }),
    check('automations_session_mode', sql`session_mode IN ('fresh', 'resume')`),
  ],
)

export const automationRuns = sqliteTable(
  'automation_runs',
  {
    id: text().$type<AutomationRunId>().notNull(),
    actor: text().default('system:automation-migration').notNull(),
    onBehalfOf: text('on_behalf_of').$type<UserId>().notNull(),
    automationId: text('automation_id').$type<AutomationId>().notNull(),
    firedAt: text('fired_at').notNull(),
    sessionId: text('session_id').$type<SessionId>(),
    outcome: text().notNull(),
    detail: text(),
    /** Same tombstone, same reason — see `automations.deletedAt`. */
    deletedAt: text('deleted_at'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'automation_runs_pk' }),
    workspaceRef({
      name: 'fk_automation_runs_automation_id_automations_id_fk',
      columns: [table.workspaceId, table.automationId],
      foreignColumns: [automations.workspaceId, automations.id],
      onDelete: 'cascade',
    }),
    index('idx_automation_runs_automation').on(
      table.workspaceId,
      table.automationId,
      table.firedAt,
    ),
    // Recent runs by their firing time (POD-7085).
    index('idx_automation_runs_fired').on(table.workspaceId, table.firedAt, table.id),
    check(
      'automation_runs_check_20',
      sql`outcome IN ('spawned','missed','skipped_overlap','error')`,
    ),
  ],
)

/**
 * Durable long-running operations (POD-2097) — the table behind
 * `@podium/protocol`'s operation contract. One row per operation; the whole
 * wire object lives in `payload`, and the columns beside it are exactly the
 * facts the engine has to ask SQLite rather than JSON: which group is busy,
 * what to list in history, what to sweep.
 *
 * The row is small and always written whole. Writing the payload back entire is
 * what keeps a successor server's unknown fields alive across a restart — a
 * partial update would have to know every field there is, which is precisely
 * what the frozen contract says no writer knows.
 *
 * `state` is text rather than a CHECK constraint on the six states by decision:
 * the constraint would live in the schema of the OLD binary, so a rolling
 * upgrade that adds a state would have the predecessor refuse its successor's
 * writes. The states are enforced where they are parsed.
 */
export const operations = sqliteTable(
  'operations',
  {
    /** `op_<uuid>`, minted by the engine — a lifecycle id, in no entity's id space. */
    id: text().notNull(),
    kind: text().notNull(),
    /** At most one non-terminal operation per group — single-flight's key (P6). */
    exclusionGroup: text('exclusion_group').notNull(),
    state: text().notNull(),
    createdAt: integer('created_at').notNull(),
    /** The heartbeat, mirrored out of the payload so staleness is a query. */
    updatedAt: integer('updated_at').notNull(),
    finishedAt: integer('finished_at'),
    /** The operation object as JSON — the bytes clients are served verbatim. */
    payload: text().notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'operations_pk' }),
    index('idx_operations_group_state').on(table.workspaceId, table.exclusionGroup, table.state),
    index('idx_operations_kind_created').on(table.workspaceId, table.kind, table.createdAt),
  ],
)

/**
 * One-shot effects as data (ADR 12 D5 E2, POD-6357): merge, file write, scans,
 * clone, interrupt. One row per effect record, created `pending` through
 * `sync.submit` with a device-minted `eff_<uuid>` id; the executor registered
 * for `kind` claims it (`pending` → `running`, a guarded UPDATE so a second
 * trigger claims nothing) and writes its outcome back here.
 *
 * `status` is text without a CHECK, for the reason `operations.state` gives: a
 * successor's new status must not be refused by its predecessor's schema.
 * `input_json` is the whole input, server-side; the feed carries what the kind
 * publishes of it. Times are epoch milliseconds.
 */
export const effects = sqliteTable(
  'effects',
  {
    id: text().notNull(),
    kind: text().notNull(),
    targetKind: text('target_kind').notNull(),
    targetId: text('target_id').notNull(),
    inputJson: text('input_json').notNull(),
    resultJson: text('result_json'),
    cancelRequested: integer('cancel_requested', { mode: 'boolean' }).default(sql`0`).notNull(),
    status: text().notNull(),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    /** A `pending` row past this expires and never runs. */
    deadlineAt: integer('deadline_at'),
    attempts: integer().default(0).notNull(),
    stage: text(),
    /**
     * A human gate (POD-6674): NULL for a kind that has none; `awaiting` while
     * the record waits for its person; then `approve` or `deny`. An awaiting
     * record is never claimed, swept or expired: it waits as long as it takes.
     */
    decision: text(),
    /**
     * Who a gated record is routed to (POD-6674): a JSON array of user ids, set
     * when it is asked. They see it and are offered the decision; NULL (rows
     * copied in by the migration) routes it to its creator.
     */
    deciders: text(),
    /**
     * The member who decided a gated record (POD-8076): an admin may decide for another person,
     * so the decider is not always the record's person. An approved operation on a machine runs
     * on their behalf. NULL: undecided, or decided before the column.
     */
    decidedBy: text('decided_by').$type<UserId>(),
    startedAt: integer('started_at'),
    finishedAt: integer('finished_at'),
    createdBy: text('created_by').$type<UserId>(),
    /** The attribution's actor half (`session:<id>` for an agent, the user id for
     *  a person); `created_by` is its on-behalf-of half. Server-side only. */
    actor: text(),
    /**
     * The out-of-scope confirmation (`--outside-scope`) the create carried: a
     * command an effect runs later as its writer keeps the scope it was authorized
     * under, never a fresh blanket override. Server-side only.
     */
    scopeConfirmed: integer('scope_confirmed', { mode: 'boolean' }).default(sql`0`).notNull(),
    /**
     * The machine whose machine command does the record's work (POD-8015): the record and
     * the command `effect:<id>` are one. NULL: a server executor does it. The effect runner
     * never touches a record that has one; the command's moves move it.
     */
    machineId: text('machine_id').$type<MachineId>(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    revision: integer().default(1).notNull(),
    /**
     * Removed from the feed (dismissed, or pruned past retention). A TOMBSTONE,
     * for the reason `automations.deletedAt` gives: the feed scopes a `remove`
     * after the write, and an effect's audience is read off its target, so the
     * row must outlive its removal. The sweep deletes tombstones later.
     */
    deletedAt: integer('deleted_at'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'effects_pk' }),
    // The sweep: pending by deadline, running, finished rows by age, tombstones.
    index('idx_effects_status_deadline').on(table.workspaceId, table.status, table.deadlineAt),
    index('idx_effects_status_finished').on(table.workspaceId, table.status, table.finishedAt),
    // Tombstones only [POD-7034]: partial, so a live-record read never walks
    // every live record through it (see `idx_sessions_tombstones`).
    index('idx_effects_tombstones')
      .on(table.workspaceId, table.deletedAt)
      .where(sql`${table.deletedAt} IS NOT NULL`),
    // An issue's, a session's or a machine's effects.
    index('idx_effects_target').on(
      table.workspaceId,
      table.targetKind,
      table.targetId,
      table.createdAt,
    ),
    // One kind's records on one target, newest first: a machine's latest scan,
    // and the scan already running there (POD-6396).
    index('idx_effects_kind_target').on(
      table.workspaceId,
      table.kind,
      table.targetKind,
      table.targetId,
      table.createdAt,
    ),
    // The records waiting for a person, oldest first (POD-6674): an agent's
    // repeated request is answered with the one already waiting.
    index('idx_effects_awaiting')
      .on(table.workspaceId, table.kind, table.createdAt)
      .where(sql`decision = 'awaiting'`),
    // Rows a migration copied in that the feed has not seen yet (POD-6674):
    // the boot step republishes them through the write funnel.
    index('idx_effects_unpublished').on(table.workspaceId, table.revision).where(sql`revision = 0`),
    // A machine's command-backed records, newest first (POD-8015): `podium command list
    // --machine`. Only those records have a machine, so the index holds no other.
    index('idx_effects_machine')
      .on(table.workspaceId, table.machineId, table.createdAt)
      .where(sql`machine_id IS NOT NULL`),
  ],
)

/**
 * MACHINE COMMANDS (POD-7688; ADR 15 D5; design POD-7667 section 4): one row per piece of work
 * the server hands whole to one machine's daemon, which stores it, runs it once and reports one
 * result. `modules/machine-commands/` owns the lifecycle; the row is the only state there is.
 *
 * - `id` is chosen by the creator from the thing the command serves (`effect:<id>`, ...).
 * - `seq` is the machine's running number, from `machine_command_heads.last_seq`, raised in the
 *   creating transaction. `after_seq` is set when the command is first handed over: the number
 *   the daemon's mark must hold to store it. NULL means it was never handed over.
 * - `state`: `waiting`, `received`, `running`, then one of `succeeded`, `failed`, `skipped`,
 *   `cancelled`, `expired`, `unknown`. Text without a CHECK, as `effects.status`.
 * - `body_json` and `result_json` are at most 64 KB each; `run_if_json` is the condition the
 *   machine checks before the start. `start_by`: a command not handed over by then expires.
 * - Times are epoch milliseconds. An ended row leaves after 7 days (the service's sweep).
 */
export const machineCommands = sqliteTable(
  'machine_commands',
  {
    id: text().notNull(),
    machineId: text('machine_id').$type<MachineId>().notNull(),
    seq: integer().notNull(),
    kind: text().notNull(),
    partitionKey: text('partition_key').notNull(),
    bodyJson: text('body_json').notNull(),
    onBehalfOf: text('on_behalf_of').$type<UserId>(),
    startBy: integer('start_by'),
    runIfJson: text('run_if_json'),
    state: text().notNull(),
    reason: text(),
    resultJson: text('result_json'),
    cancelRequested: integer('cancel_requested', { mode: 'boolean' }).default(sql`0`).notNull(),
    filesClosed: integer('files_closed', { mode: 'boolean' }).default(sql`0`).notNull(),
    afterSeq: integer('after_seq'),
    /** The machine's epoch when the command was handed over. */
    epoch: integer(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    sentAt: integer('sent_at'),
    endedAt: integer('ended_at'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'machine_commands_pk' }),
    uniqueIndex('idx_machine_commands_seq').on(table.workspaceId, table.machineId, table.seq),
    // One machine's commands in one state, in number order: the hand-over, the backlog count,
    // the commands sent and not ended.
    index('idx_machine_commands_machine_state').on(
      table.workspaceId,
      table.machineId,
      table.state,
      table.seq,
    ),
    // The sweep: waiting commands by `start_by`, ended commands by age.
    index('idx_machine_commands_state_start_by').on(table.workspaceId, table.state, table.startBy),
    index('idx_machine_commands_state_ended').on(table.workspaceId, table.state, table.endedAt),
    // One partition's commands of one kind, newest first: a session's open `session.run`
    // command and its newest one (POD-7680).
    index('idx_machine_commands_partition_kind').on(
      table.workspaceId,
      table.partitionKey,
      table.kind,
      table.createdAt,
    ),
  ],
)

/**
 * COMMAND FILES (POD-8060): the bytes a machine command names, too large for its row. One row
 * per file of a command, named by the kind's declaration (`[a-z0-9.-]`, at most 64 chars). The
 * bytes are one object in the workspace's file storage under `storage_key`
 * (`machine-command-files/<random id>`), written before the command's transaction; the row is
 * written in it. A row goes in the transaction that ends its command (`removeAt: command-end`)
 * or its flow (`flow-end`), or with its command at retention; the object goes after that commit,
 * or by the orphan audit, which reads this table through `idx_machine_command_files_key`.
 * Never synced.
 */
export const machineCommandFiles = sqliteTable(
  'machine_command_files',
  {
    commandId: text('command_id').notNull(),
    name: text().notNull(),
    size: integer().notNull(),
    sha256: text(),
    parts: integer(),
    chunkBytes: integer('chunk_bytes'),
    generation: integer().notNull().default(0),
    partDigests: text('part_digests').notNull().default('[]'),
    storageKey: text('storage_key').notNull(),
    createdAt: integer('created_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.commandId, table.name],
      name: 'machine_command_files_pk',
    }),
    // The orphan audit's reference read, and "does another row still name this object?".
    index('idx_machine_command_files_key').on(table.workspaceId, table.storageKey),
  ],
)

/**
 * NUDGES FOR THE PROCESS THAT HOLDS A MACHINE'S SOCKET (POD-7688; design POD-7667 section 7).
 *
 * One row per machine and topic (`machine-commands`, `machine-settings`, ...): a counter raised
 * in the transaction of a write that the machine's daemon should hear about. The write also
 * sends the workspace wake-up; every server process then reads the rows of the machines
 * connected to it and acts on the topics whose counter moved. The row carries no data: the
 * topic's owner reads what changed from its own tables.
 */
export const machineNudges = sqliteTable(
  'machine_nudges',
  {
    machineId: text('machine_id').$type<MachineId>().notNull(),
    topic: text().notNull(),
    version: integer().default(0).notNull(),
    /** Epoch milliseconds of the last raise. */
    updatedAt: integer('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.machineId, table.topic],
      name: 'machine_nudges_pk',
    }),
  ],
)

/**
 * WHICH SERVER PROCESS HOLDS A MACHINE'S LINK (POD-8030; design POD-8009 section 5.1).
 *
 * One row per machine with a live daemon link: the random id the link holder took at its start
 * (`holder`) and the address of its pipe between server processes (`address`), so a process
 * without the link can pass a machine query to the one that has it. Written by the link holder
 * when a daemon attaches (insert or replace) and deleted by it when the link ends, only where
 * `holder` is its own id; nothing renews it, so a steady link writes nothing. A stale row (its
 * process died) is found when it is used. Outside the synced data: no change-log row, never sent
 * to a client app, because an internal address must not reach one.
 */
export const machineLinks = sqliteTable(
  'machine_links',
  {
    machineId: text('machine_id').$type<MachineId>().notNull(),
    holder: text().notNull(),
    address: text().notNull(),
    /** Epoch milliseconds of the attach that wrote the row. */
    attachedAt: integer('attached_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.machineId],
      name: 'machine_links_pk',
    }),
  ],
)

/**
 * THE NUMBERS OF ONE MACHINE'S COMMAND HISTORY (POD-7688): the last number given out
 * (`last_seq`), the highest number handed over (`offered`), the daemon's stated mark
 * (`received`), the epoch the server gave out and only raises, and the id of the daemon
 * database whose history this is. One row per machine that ever had a command or stated a mark.
 */
export const machineCommandHeads = sqliteTable(
  'machine_command_heads',
  {
    machineId: text('machine_id').$type<MachineId>().notNull(),
    epoch: integer().default(0).notNull(),
    lastSeq: integer('last_seq').default(0).notNull(),
    offered: integer().default(0).notNull(),
    received: integer().default(0).notNull(),
    databaseId: text('database_id'),
    updatedAt: integer('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.machineId], name: 'machine_command_heads_pk' }),
  ],
)

/**
 * THE REFS ONE MACHINE WATCHES (POD-7677): the value of its `git-watched-refs` machine setting as
 * last worked out from the issues placed on it (the parent branch of each live issue with a
 * worktree, and the landing base of a stacked one), and the revision the setting carries. The
 * revision is raised only when the list changes. One row per machine that ever watched a ref.
 */
export const gitWatchLists = sqliteTable(
  'git_watch_lists',
  {
    machineId: text('machine_id').$type<MachineId>().notNull(),
    revision: integer().notNull(),
    /** The watched refs as JSON: `[{ repoPath, ref }]`, sorted. */
    refs: text().notNull(),
    updatedAt: integer('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.machineId], name: 'git_watch_lists_pk' }),
  ],
)

/**
 * THE LAST TIP A MACHINE REPORTED FOR ONE WATCHED REF (POD-7677; `gitRefTip` report). A report
 * that moves a stored tip refreshes the git state of the issues watching the ref; the first tip of
 * a ref is stored and acts on nothing. Rows of refs the machine no longer watches are deleted
 * when its list drops them.
 */
export const gitRefTips = sqliteTable(
  'git_ref_tips',
  {
    machineId: text('machine_id').$type<MachineId>().notNull(),
    repoPath: text('repo_path').notNull(),
    ref: text().notNull(),
    tip: text().notNull(),
    updatedAt: integer('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.machineId, table.repoPath, table.ref],
      name: 'git_ref_tips_pk',
    }),
  ],
)

/**
 * THE PARKING FACTS OF ONE RUNNING SESSION (POD-7681): the value of its `hibernation-session`
 * setting, the slow facts only the server knows that the daemon's hibernation decider reads (its
 * issue, whether a device holds it, its next scheduled wake-up, whether a session it started runs),
 * and the revision the setting carries. Written only when the value changes; the row goes when the
 * session is parked, ends or is deleted. One row per starting or running session.
 */
export const sessionParkingFacts = sqliteTable(
  'session_parking_facts',
  {
    sessionId: text('session_id').$type<SessionId>().notNull(),
    machineId: text('machine_id').$type<MachineId>().notNull(),
    revision: integer().notNull(),
    /** The setting's value as JSON: `{ issue, heldByDevice, wakeAt, childrenRunning }`. */
    value: text().notNull(),
    updatedAt: integer('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.sessionId], name: 'session_parking_facts_pk' }),
    index('idx_session_parking_facts_machine').on(
      table.workspaceId,
      table.machineId,
      table.sessionId,
    ),
  ],
)

/**
 * THE TOOL TOKEN OF ONE SESSION (POD-7776): the opaque secret a session's agent sends to the
 * server's `/mcp` route so the server knows the calling session. Server-only, never synced. The
 * clear text is never stored: it is a keyed hash of the session id and `salt` under the
 * workspace's `sessionTools.tokenKey` secret, derived again for every start; `token_hash` is
 * its SHA-256, which the route looks up. Made when a tool mount provider first asks for it; the
 * row goes when the session row is purged.
 */
export const sessionToolTokens = sqliteTable(
  'session_tool_tokens',
  {
    sessionId: text('session_id').$type<SessionId>().notNull(),
    /** Random per-session salt, base64url. */
    salt: text().notNull(),
    /** SHA-256 of the token's clear text, hex. */
    tokenHash: text('token_hash').notNull(),
    createdAt: integer('created_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.sessionId], name: 'session_tool_tokens_pk' }),
    uniqueIndex('idx_session_tool_tokens_hash').on(table.workspaceId, table.tokenHash),
  ],
)

/**
 * WHAT THE SERVER SAVED OF ONE MACHINE'S REPORTS (POD-7725): the report epoch the server gave
 * out and only raises, the id of the daemon database whose history this is, and "saved through":
 * every report of this epoch numbered at or below it is saved (applied, refused or parked). The
 * batch that saves reports raises it in its own transaction. One row per machine that ever
 * stated its report history.
 */
export const machineReportHeads = sqliteTable(
  'machine_report_heads',
  {
    machineId: text('machine_id').$type<MachineId>().notNull(),
    databaseId: text('database_id'),
    epoch: integer().default(0).notNull(),
    savedThrough: integer('saved_through').default(0).notNull(),
    updatedAt: integer('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.machineId], name: 'machine_report_heads_pk' }),
  ],
)

/** The last successfully applied report for each value key, including removed keys (POD-8225). */
export const machineReportValues = sqliteTable(
  'machine_report_values',
  {
    machineId: text('machine_id').$type<MachineId>().notNull(),
    kind: text().notNull(),
    /** SHA-256 of the daemon key; empty for the migration's history boundary. */
    valueKey: text('value_key').notNull(),
    epoch: integer().notNull(),
    seq: integer().notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.machineId, table.kind, table.valueKey],
      name: 'machine_report_values_pk',
    }),
  ],
)

/**
 * MACHINE REPORTS WHOSE APPLY FAILED (POD-7725): kept with the error, so "saved through" can move
 * past them and the reports after them are not held up. `reapplyParkedReports` applies the
 * parked reports of one kind again and removes each one that applies.
 */
export const machineReportsParked = sqliteTable(
  'machine_reports_parked',
  {
    machineId: text('machine_id').$type<MachineId>().notNull(),
    epoch: integer().notNull(),
    seq: integer().notNull(),
    kind: text().notNull(),
    /** The report's body as JSON text. */
    body: text().notNull(),
    error: text().notNull(),
    /** Epoch milliseconds. */
    parkedAt: integer('parked_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.machineId, table.epoch, table.seq],
      name: 'machine_reports_parked_pk',
    }),
    // A kind's parked reports oldest first per machine, read in the index's order: no sort.
    index('idx_machine_reports_parked_kind_order').on(
      table.workspaceId,
      table.kind,
      table.machineId,
      table.epoch,
      table.seq,
    ),
  ],
)

/**
 * PendingInteraction — the durable blocking-ask aggregate (POD-2020, spec §4).
 *
 * ONE ROW PER ASK, and the row outlives the ask: an answered interaction is the
 * audit trail for a decision a headless run made on its own, so nothing here is
 * deleted on resolution. `status` moves `asked → answered | expired` and stops.
 *
 * `fingerprint` is the classifier-dedupe key (see `PendingInteractionWire` in
 * @podium/protocol for why it is a defence and not a proof). The partial unique
 * index is what actually collapses a re-rendered menu: it constrains only OPEN
 * rows, so the same question asked again after the first was answered is a
 * genuinely new ask and inserts cleanly — which is the behaviour a long-running
 * session needs, and what a plain unique index would get wrong.
 */
export const pendingInteractions = sqliteTable(
  'pending_interactions',
  {
    id: text().notNull(),
    sessionId: text('session_id').$type<SessionId>().notNull(),
    kind: text().notNull(),
    /** The per-kind ask payload, as JSON. Typed by `PendingInteractionWire`'s
     *  arm for `kind`; opaque to SQLite, like every other payload column here. */
    payloadJson: text('payload_json').notNull(),
    source: text().notNull(),
    answerable: text().notNull(),
    fingerprint: text().notNull(),
    status: text().default('asked').notNull(),
    policyVerdict: text('policy_verdict'),
    askedAt: text('asked_at').notNull(),
    expiresAt: text('expires_at'),
    answeredAt: text('answered_at'),
    answeredBy: text('answered_by'),
    answerJson: text('answer_json'),
    deliveredVia: text('delivered_via'),
    expiredAt: text('expired_at'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'pending_interactions_pk' }),
    // A session's interactions newest first, with no sort (POD-6148).
    index('idx_pending_interactions_session_time').on(
      table.workspaceId,
      table.sessionId,
      table.askedAt,
      table.id,
    ),
    index('idx_pending_interactions_open').on(table.workspaceId, table.status, table.askedAt),
    uniqueIndex('idx_pending_interactions_fingerprint')
      .on(table.workspaceId, table.sessionId, table.fingerprint)
      .where(sql`status = 'asked'`),
    check(
      'pending_interactions_status_check',
      sql`status IN ('asked','answered','expired','superseded')`,
    ),
    check(
      'pending_interactions_kind_check',
      sql`kind IN ('permission','question','plan-approval','elicitation','login','recovery')`,
    ),
    check(
      'pending_interactions_source_check',
      sql`source IN ('protocol','sdk-callback','hook','screen-classifier')`,
    ),
  ],
)

/** The newest reported quota per machine; its custodian's access record projects it. */
export const machineQuotaReadings = sqliteTable(
  'machine_quota_readings',
  {
    ...workspaceColumn(),
    machineId: text('machine_id').$type<MachineId>().notNull(),
    body: text().notNull(),
    reportedAt: text('reported_at').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.machineId],
      name: 'machine_quota_readings_pk',
    }),
  ],
)

/**
 * ONE ROW PER QUOTA WINDOW INSTANCE — how much of a plan window was spent before
 * it reset. The first time Podium has written a quota number to disk.
 *
 * WHY INSTANCES AND NOT RAW SAMPLES. A samples table would be the obvious shape
 * and the wrong one: it grows without bound, needs its own retention job, and
 * still has to be folded into windows at read time on every request. Folding on
 * WRITE puts the whole feature in ~15 rows a day, makes retention a single
 * `DELETE`, and makes the analytic unit and the storage unit the same thing.
 *
 * THE UNIQUE KEY IS THE DEDUPE. Two machines signed into one account report the
 * SAME limits, and their accepted reports both write here. They converge on one row because
 * `(account_key, window_key, resets_at_bucket)` is unique and every write is an
 * upsert-then-fold.
 *
 * `resets_at_bucket` IS NOT `resets_at`. The reset time providers report jitters
 * between fetches (see quota-history-fold.ts for the measured traces), so the
 * exact value cannot be an identity. The bucket is a coarse quantisation used
 * ONLY to make the uniqueness constraint expressible in SQL; the tolerant
 * comparison in the fold is the real rule, and `resets_at` keeps the newest
 * reading for display.
 */
export const quotaWindows = sqliteTable(
  'quota_windows',
  {
    /** `<agent>::<email>`, or `<agent>::machine:<id>` when no email is reported. */
    accountKey: text('account_key').notNull(),
    agent: text().notNull(),
    windowKey: text('window_key').notNull(),
    /** floor(resets_at_ms / RESET_BUCKET_MS) — see the note above. */
    resetsAtBucket: integer('resets_at_bucket').notNull(),
    label: text().notNull(),
    scopeModel: text('scope_model'),
    /** Plan tier while this window ran. A percentage of one pool is not
     *  comparable to a percentage of another, so a change segments the series. */
    plan: text(),
    resetsAtMs: integer('resets_at_ms').notNull(),
    /** `resets_at_ms - window_minutes`; null when the provider reports no duration. */
    startedAtMs: integer('started_at_ms'),
    windowMinutes: integer('window_minutes').notNull(),
    firstSeenMs: integer('first_seen_ms').notNull(),
    lastSeenMs: integer('last_seen_ms').notNull(),
    firstPercent: real('first_percent').notNull(),
    /** The ledger's bar height. */
    peakPercent: real('peak_percent').notNull(),
    lastPercent: real('last_percent').notNull(),
    sampleCount: integer('sample_count').notNull(),
    /** 1 when the window was already under way when first observed. */
    partial: integer({ mode: 'boolean' }).notNull(),
    /** `live` | `backfill`. */
    source: text().notNull(),
    /** `[[minutesFromStart, percent], …]` — the burn curve, decimated on write. */
    trailJson: text('trail_json').notNull(),
    /**
     * WHOSE WINDOW THIS IS (POD-6300): the custodian of the machine that
     * recorded it, fixed when the row is opened. A machine's native logins are
     * its custodian's, so their quota is too, and it stays theirs after the
     * login or the machine is gone. Null when that machine had no custodian:
     * such a row answers to nobody. Rows from before owners existed went to the
     * earliest active admin on upgrade.
     */
    ownerUserId: text('owner_user_id').$type<UserId>(),
    ...workspaceColumn(),
  },
  (table) => [
    index('idx_quota_windows_series').on(
      table.workspaceId,
      table.accountKey,
      table.windowKey,
      table.resetsAtMs,
    ),
    // One owner's ledger in its served order (POD-6300).
    index('idx_quota_windows_owner').on(
      table.workspaceId,
      table.ownerUserId,
      table.accountKey,
      table.windowKey,
      table.resetsAtMs,
    ),
    index('idx_quota_windows_resets').on(table.workspaceId, table.resetsAtMs),
    primaryKey({
      columns: [table.workspaceId, table.accountKey, table.windowKey, table.resetsAtBucket],
      name: 'quota_windows_pk',
    }),
  ],
)

/**
 * ONE PERSON'S DOCK SHELL FOR ONE WORKTREE (POD-4436, Phase 2 step 2 of
 * POD-4414) — the server-owned worktree→shell mapping.
 *
 * "Which shell belongs to this worktree" is a server fact so the same dock
 * shell opens on every device and the lifetime policy can bind a shell to its
 * owning worktree (and therefore its top-level issue) instead of to a cwd
 * string. One dock shell per worktree (SP-75b1); tab shells from the + menu
 * are unmapped by design and never grow a row here.
 *
 * `(user_id, worktree_key)` IS THE UNIQUENESS CONSTRAINT the issue's DONE WHEN
 * 2 is judged by: two devices opening the same worktree at once must not
 * create two shells. `forWorktree` claims the row (INSERT ... ON CONFLICT DO
 * NOTHING) before creating the session, so the row arbitrates creation rather
 * than a check-then-insert. `worktree_key` is the normalized absolute path
 * (`normalizeDockWorktreeKey` in `@podium/model`): `a` and `a/` are one row.
 *
 * NO foreign key to `users` or `sessions`, matching the per-user siblings:
 * a per-user row follows the USER and is scrubbed by the user's own deletion
 * path, and a session id is dangling-tolerant by design (a dead shell is
 * replaced, not joined).
 *
 * No SQL backfill: legacy maps live in client ui-state (`podium.dockShells`)
 * and remain valid as a cache until the server answers, then the server wins.
 */
export const userDockShell = sqliteTable(
  'user_dock_shell',
  {
    userId: text('user_id').$type<UserId>().notNull(),
    /** Normalized absolute worktree path — see `normalizeDockWorktreeKey`. */
    worktreeKey: text('worktree_key').notNull(),
    /** The dock shell session for this (user, worktree). */
    sessionId: text('session_id').$type<SessionId>().notNull(),
    updatedAt: text('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.userId, table.worktreeKey],
      name: 'user_dock_shell_pk',
    }),
    index('idx_user_dock_shell_session').on(table.workspaceId, table.sessionId),
    index('idx_user_dock_shell_worktree').on(table.workspaceId, table.worktreeKey),
  ],
)

// Each panel item is a record; list positions are labels, never identities.
export const issuePanelTodos = sqliteTable(
  'issue_panel_todos',
  {
    /** Caller-minted stable panel item UUID. */
    id: text().$type<IssuePanelItemId>().notNull(),
    issueId: text('issue_id').$type<IssueId>().notNull(),
    position: integer().notNull(),
    text: text().notNull(),
    done: integer({ mode: 'boolean' }).notNull(),
    ...workspaceColumn(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.id], name: 'issue_panel_todos_pk' }),
    workspaceRef({
      name: 'fk_issue_panel_todos_issue_id_issues_id_fk',
      columns: [t.workspaceId, t.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
      onDelete: 'cascade',
    }),
    index('idx_issue_panel_todos_order').on(t.workspaceId, t.issueId, t.position, t.id),
  ],
)
export const issuePanelArtifacts = sqliteTable(
  'issue_panel_artifacts',
  {
    /** Caller-minted stable item UUID, distinct from snapshot id. */
    id: text().$type<IssuePanelItemId>().notNull(),
    issueId: text('issue_id').$type<IssueId>().notNull(),
    position: integer().notNull(),
    path: text().notNull(),
    value: text().notNull(),
    /** Direct stored-file reference, projected from value on every panel write. */
    artifactId: text('artifact_id').$type<ArtifactId>(),
    ...workspaceColumn(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.id], name: 'issue_panel_artifacts_pk' }),
    workspaceRef({
      name: 'fk_issue_panel_artifacts_issue_id_issues_id_fk',
      columns: [t.workspaceId, t.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
      onDelete: 'cascade',
    }),
    index('idx_issue_panel_artifacts_order').on(t.workspaceId, t.issueId, t.position, t.id),
    uniqueIndex('idx_issue_panel_artifacts_path').on(t.workspaceId, t.issueId, t.path),
    index('idx_issue_panel_artifacts_file').on(t.workspaceId, t.issueId, t.artifactId),
  ],
)
export const issuePanelDeferred = sqliteTable(
  'issue_panel_deferred',
  {
    /** Caller-minted stable panel item UUID. */
    id: text().$type<IssuePanelItemId>().notNull(),
    issueId: text('issue_id').$type<IssueId>().notNull(),
    position: integer().notNull(),
    text: text().notNull(),
    addedAt: text('added_at').notNull(),
    ...workspaceColumn(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.id], name: 'issue_panel_deferred_pk' }),
    workspaceRef({
      name: 'fk_issue_panel_deferred_issue_id_issues_id_fk',
      columns: [t.workspaceId, t.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
      onDelete: 'cascade',
    }),
    index('idx_issue_panel_deferred_order').on(t.workspaceId, t.issueId, t.position, t.id),
  ],
)
export const issuePanelStates = sqliteTable(
  'issue_panel_states',
  {
    id: text().$type<IssueId>().notNull(),
    text: text().notNull(),
    updatedAt: text('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'issue_panel_states_pk' }),
    workspaceRef({
      name: 'fk_issue_panel_states_id_issues_id_fk',
      columns: [table.workspaceId, table.id],
      foreignColumns: [issues.workspaceId, issues.id],
      onDelete: 'cascade',
    }),
  ],
)
/**
 * A CLI bundle upload in progress (POD-6963 design 2.4, POD-7054). The bytes are
 * chunk objects in the workspace's blob store under
 * `artifacts/.uploads/<issue>/<upload>/…`; this row is the upload's state, which
 * a `meta.json` beside the bytes held before. No foreign key to `issues`: a hard
 * issue deletion removes the row and the staging together
 * (`IssueArtifactStore.removeIssue`), and the day-old sweep removes the rest.
 */
/** Ordinary file removals retained for the database backup window (POD-8560). */
export const blobDeletions = sqliteTable(
  'blob_deletions',
  {
    ...workspaceColumn(),
    key: text().notNull(),
    isPrefix: integer('is_prefix', { mode: 'boolean' }).notNull(),
    requestedAt: integer('requested_at').notNull(),
    dueAt: integer('due_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.key, t.isPrefix], name: 'blob_deletions_pk' }),
    index('idx_blob_deletions_due').on(t.workspaceId, t.dueAt, t.key, t.isPrefix),
  ],
)

export const artifactUploads = sqliteTable(
  'artifact_uploads',
  {
    issueId: text('issue_id').$type<IssueId>().notNull(),
    /** The client's upload UUID. */
    uploadId: text('upload_id').notNull(),
    /** The `begin` packet as JSON: the members, their declared sizes, the entry, path and title. */
    beginJson: text('begin_json').notNull(),
    /**
     * Bytes received per member, a JSON array in the begin packet's member order.
     * A packet is accepted by a conditional update on this value, so two server
     * processes receiving packets of one upload are ordered by the database.
     */
    receivedJson: text('received_json').notNull(),
    /** Epoch ms; the day-old sweep reads it. */
    createdAt: integer('created_at').notNull(),
    ...workspaceColumn(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.issueId, t.uploadId], name: 'artifact_uploads_pk' }),
    index('idx_artifact_uploads_created').on(t.workspaceId, t.createdAt),
  ],
)
/**
 * A file picked in a chat or new-task composer, held until a send or a create
 * claims it (POD-2148; POD-6963 design 2.5, POD-7055). The bytes are one object
 * in the workspace's blob store at `pending-uploads/<id>/file/<entry>`; this row
 * is what a `meta.json` beside them held before. A claim records its issue and
 * artifact here before the bytes are copied into the artifact, so a claim
 * retried after a crash copies to the same artifact key, and a second issue is
 * refused. The day-old sweep deletes the row and whatever source is left.
 */
export const pendingUploads = sqliteTable(
  'pending_uploads',
  {
    /** A server-minted UUID; it names the blob key and the staged file on the agent's machine. */
    id: text().notNull(),
    ownerUserId: text('owner_user_id').$type<UserId>().notNull(),
    /** The name the person's file had. */
    filename: text().notNull(),
    /** The stored file's name: `filename` when that is a plain name. */
    entry: text().notNull(),
    mediaType: text('media_type').notNull(),
    size: integer().notNull(),
    /** Epoch ms; the day-old sweep reads it. */
    createdAt: integer('created_at').notNull(),
    /** The issue a claim moved the file into; both claim columns are set together. */
    claimedIssueId: text('claimed_issue_id').$type<IssueId>(),
    claimedArtifactId: text('claimed_artifact_id').$type<ArtifactId>(),
    /** The worker is the sole mover; NULL means the file is at rest. */
    move: text().$type<'claiming' | 'releasing'>(),
    ...workspaceColumn(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.id], name: 'pending_uploads_pk' }),
    index('idx_pending_uploads_created').on(t.workspaceId, t.createdAt),
    index('idx_pending_uploads_claimed').on(t.workspaceId, t.claimedIssueId),
    index('idx_pending_uploads_file').on(t.workspaceId, t.claimedIssueId, t.claimedArtifactId),
    check('pending_uploads_move', sql`move IS NULL OR move IN ('claiming', 'releasing')`),
    check(
      'pending_uploads_claim_pair',
      sql`(claimed_issue_id IS NULL) = (claimed_artifact_id IS NULL)`,
    ),
  ],
)
/**
 * CREDENTIALS (credential management design §4; POD-6889).
 *
 * A credential is a record: whose it is, what type it is, whether it is healthy.
 * The secret is never part of it. Types stored in the vault keep their secret in
 * `credential_secrets`, sealed by the vault (`modules/credentials/vault.ts`); the
 * others keep it in a harness home on a machine, which Podium only records.
 *
 * `identity` is JSON with no secret in it (fingerprint, email, plan,
 * organisation). `identity_fingerprint` repeats the fingerprint so the lookup of
 * a login found on a machine is an indexed read rather than a JSON scan.
 *
 * LEGACY(remove-after: 2027-05): moves keys stored before the vault into it; removing it ends direct upgrades from versions before 2026-11 and drops the accounts table
 * `legacy_id` names the row a credential was moved from (an `accounts` id or an
 * `apiKeys.*` server secret), and `legacy_key` the id sessions and settings
 * recorded for it (`managed:anthropic`), unique per owner, so an old session's
 * account id still resolves.
 */
export const credentials = sqliteTable(
  'credentials',
  {
    id: text().notNull(),
    ownerUserId: text('owner_user_id').$type<UserId>().notNull(),
    label: text().notNull(),
    type: text().notNull(),
    identity: text().default('{}').notNull(),
    identityFingerprint: text('identity_fingerprint'),
    status: text().default('ok').notNull(),
    statusReason: text('status_reason'),
    expiresAt: text('expires_at'),
    verifiedAt: text('verified_at'),
    /** ISO time until which the provider reported a plan or rate limit reached. */
    limitReachedUntil: text('limit_reached_until'),
    legacyId: text('legacy_id'),
    legacyKey: text('legacy_key'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'credentials_pk' }),
    index('idx_credentials_owner').on(
      table.workspaceId,
      table.ownerUserId,
      table.createdAt,
      table.id,
    ),
    index('idx_credentials_identity').on(
      table.workspaceId,
      table.ownerUserId,
      table.type,
      table.identityFingerprint,
    ),
    uniqueIndex('credentials_legacy_id').on(table.workspaceId, table.legacyId),
    uniqueIndex('credentials_owner_legacy_key').on(
      table.workspaceId,
      table.ownerUserId,
      table.legacyKey,
    ),
    // The expiry sweep (credential management §7): the few credentials with an expiry.
    index('idx_credentials_expiry')
      .on(table.workspaceId, table.expiresAt)
      .where(sql`${table.expiresAt} IS NOT NULL`),
    check('credentials_status', sql`status IN ('ok', 'attention', 'revoked')`),
  ],
)

/**
 * A credential's sealed secret. AES-256-GCM under the vault's data key, with the
 * credential id, type and version bound in as authenticated data, so a row moved
 * to another credential, type or version does not open. `key_id` names the data
 * key that sealed it. One row per version; a write keeps only the newest.
 */
export const credentialSecrets = sqliteTable(
  'credential_secrets',
  {
    credentialId: text('credential_id').notNull(),
    version: integer().notNull(),
    ciphertext: text().notNull(),
    nonce: text().notNull(),
    keyId: text('key_id').notNull(),
    createdAt: text('created_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.credentialId, table.version],
      name: 'credential_secrets_pk',
    }),
    workspaceRef({
      name: 'fk_credential_secrets_credential_id_credentials_id_fk',
      columns: [table.workspaceId, table.credentialId],
      foreignColumns: [credentials.workspaceId, credentials.id],
      onDelete: 'cascade',
    }),
  ],
)

/** What Podium created on a machine for a credential, so it can be removed (rule R4). */
export const credentialPlacements = sqliteTable(
  'credential_placements',
  {
    credentialId: text('credential_id').notNull(),
    machineId: text('machine_id').$type<MachineId>().notNull(),
    kind: text().notNull(),
    /** A home placement's daemon home id (`<credentialId>:<harness>`); null for a copy. */
    homeId: text('home_id'),
    state: text().default('present').notNull(),
    createdAt: text('created_at').notNull(),
    removedAt: text('removed_at'),
    /**
     * The removal's run number (POD-8075): raised in the transaction that sets
     * `removal-pending`, which creates the removal's machine command named by it, so a
     * placement placed again and removed again gets a new command.
     */
    removalSeq: integer('removal_seq').default(0).notNull(),
    /** Why the last removal failed (`removal-failed`): the command's reason. */
    removalReason: text('removal_reason'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.credentialId, table.machineId, table.kind],
      name: 'credential_placements_pk',
    }),
    workspaceRef({
      name: 'fk_credential_placements_credential_id_credentials_id_fk',
      columns: [table.workspaceId, table.credentialId],
      foreignColumns: [credentials.workspaceId, credentials.id],
      onDelete: 'cascade',
    }),
    // The removals that wait for their machine's command (§8 "cleanup", POD-8075).
    index('idx_credential_placements_pending')
      .on(table.workspaceId, table.machineId, table.credentialId, table.kind)
      .where(sql`${table.state} = 'removal-pending'`),
    check('credential_placements_kind', sql`kind IN ('home', 'propagated-file')`),
    check(
      'credential_placements_state',
      sql`state IN ('present', 'removal-pending', 'removal-failed', 'removed')`,
    ),
  ],
)

/** Machines a credential's owner allowed beyond their own (design §8). */
export const credentialMachines = sqliteTable(
  'credential_machines',
  {
    credentialId: text('credential_id').notNull(),
    machineId: text('machine_id').$type<MachineId>().notNull(),
    allowedBy: text('allowed_by').$type<UserId>().notNull(),
    createdAt: text('created_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.credentialId, table.machineId],
      name: 'credential_machines_pk',
    }),
    workspaceRef({
      name: 'fk_credential_machines_credential_id_credentials_id_fk',
      columns: [table.workspaceId, table.credentialId],
      foreignColumns: [credentials.workspaceId, credentials.id],
      onDelete: 'cascade',
    }),
  ],
)

/**
 * A workspace's vault data key, wrapped by the outside key (a key file outside
 * the state directory, one per installation). `key_id` names the outside key. One
 * row per workspace (`id` is always 1): each workspace's secrets are sealed under
 * its own data key, so a workspace's rows never open with another's key. No row:
 * the vault is empty and creates its data key at the first seal. A row the
 * outside key cannot open: the vault is locked (`podium vault status`).
 */
export const vaultKey = sqliteTable(
  'vault_key',
  {
    id: integer().notNull(),
    keyId: text('key_id').notNull(),
    wrappedDataKey: text('wrapped_data_key').notNull(),
    createdAt: text('created_at').notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'vault_key_pk' }),
    check('vault_key_one_row', sql`id = 1`),
  ],
)

/**
 * THE NOTICE INBOX (POD-6881, credential management spec §13): one row per
 * notice, for one person. Open notices (`resolved_at IS NULL`) stream to their
 * recipient as the per-user record `inboxNotice`; a resolved one leaves the feed
 * and stays here as history.
 *
 * No foreign key to `users`, like the other per-user tables: a notice follows
 * its recipient, and the subject it names may be deleted before it is resolved.
 */
export const notices = sqliteTable(
  'notices',
  {
    id: text().notNull(),
    recipientUserId: text('recipient_user_id').$type<UserId>().notNull(),
    kind: text().notNull(),
    subjectKind: text('subject_kind').notNull(),
    subjectId: text('subject_id').notNull(),
    subjectAnchor: text('subject_anchor'),
    title: text().notNull(),
    body: text(),
    dedupeKey: text('dedupe_key').notNull(),
    createdAt: text('created_at').notNull(),
    readAt: text('read_at'),
    resolvedAt: text('resolved_at'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'notices_pk' }),
    // One open notice per person and key: a second emit of an open condition is a no-op.
    uniqueIndex('notices_open_dedupe')
      .on(table.workspaceId, table.recipientUserId, table.dedupeKey)
      .where(sql`${table.resolvedAt} IS NULL`),
    // resolveNotices(key) across every recipient.
    index('idx_notices_dedupe_key').on(table.workspaceId, table.dedupeKey),
    // Every open notice in id order: the record builder's full stream (`allOpen`)
    // seeks the open ones and reads them in order, never the resolved history.
    index('idx_notices_open').on(table.workspaceId, table.resolvedAt, table.id),
    // A person's open notices, newest first.
    index('idx_notices_recipient_open').on(
      table.workspaceId,
      table.recipientUserId,
      table.resolvedAt,
      table.createdAt,
      table.id,
    ),
  ],
)

/**
 * A CONCERTMASTER'S CURATED CONVERSATION (POD-7211): one row per entry of the
 * chat its person reads instead of the transcript. `kind` says which:
 *
 *  - `say`: a message the agent sent with `podium concertmaster say`;
 *  - `user`: a message the person sent into the session, recorded once the
 *    agent has it. Its id is derived from the message, so recording one
 *    message twice is one row;
 *  - `ask`: something the agent needs from the person. `number` is its handle
 *    in this conversation, `status` where it stands (`open` until settled).
 *
 * AN ID STARTS WITH THE ENTRY'S TIME (`concertmasterEntryId` in
 * `@podium/model`), so the ids of one session sort in conversation order and
 * one index reads the conversation, its newest tail and the sync fetch's keys
 * without a sort.
 *
 * Synced as the record `concertmasterEntry`: a session's rows reach the
 * devices that show its conversation. No foreign key to `sessions`, like the
 * other session-owned tables.
 */
export const concertmasterEntries = sqliteTable(
  'concertmaster_entries',
  {
    id: text().notNull(),
    sessionId: text('session_id').$type<SessionId>().notNull(),
    kind: text().notNull(),
    /** The message text, or an ask's title. */
    body: text().notNull(),
    createdAt: text('created_at').notNull(),
    /** `say`: a JSON list of issue-artifact names shown with the message. */
    artifactsJson: text('artifacts_json'),
    /** `user`: who sent it, and a JSON list of what they attached. */
    senderUserId: text('sender_user_id').$type<UserId>(),
    attachmentsJson: text('attachments_json'),
    /** `ask`: its number in this session's conversation, from 1. */
    number: integer(),
    askKind: text('ask_kind'),
    detail: text(),
    /** `ask`: a JSON list of the choices offered. */
    optionsJson: text('options_json'),
    status: text(),
    /** `ask`: what it was settled with, when, and by whom (`user` | `agent`). */
    answer: text(),
    settledAt: text('settled_at'),
    settledBy: text('settled_by'),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'concertmaster_entries_pk' }),
    // One session's conversation in order (an id starts with its time), with
    // no sort: the `ofSession` collection and the agent's listing seek it.
    index('idx_concertmaster_entries_session').on(table.workspaceId, table.sessionId, table.id),
    // An ask by its number: what every agent command names it by, the next
    // number's read (the session's highest), and the guard that two asks of
    // one session never share a number. Not partial: no read asks for the
    // rows without a number, and a NULL never collides with another.
    uniqueIndex('concertmaster_entries_ask_number').on(
      table.workspaceId,
      table.sessionId,
      table.number,
    ),
  ],
)

/** Operational visibility leases, never synced. A member can have windows on several edges. */
export const memberWindowPresence = sqliteTable(
  'member_window_presence',
  {
    workspaceId: text('workspace_id').notNull(),
    memberId: text('member_id').notNull(),
    /** Window id -> database-clock expiry in epoch milliseconds. Pruned on each update. */
    leasesJson: text('leases_json').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.memberId] })],
)

/**
 * BACKGROUND JOBS (POD-7291; POD-6954 design 4.7). One row per (workspace, kind, key): work a
 * background worker runs once it is due. A worker takes a due row with one guarded update that
 * sets `holder` and moves `due_at` to the end of its hold; when its process dies the hold runs
 * out by the database's clock, the row is due again, and another worker takes it. The handler's
 * last write transaction also finishes the row (deletes it, or moves `due_at`), guarded by
 * `holder` and `attempt`, so a late finish of a former holder changes nothing.
 *
 * An INSTALL table, not a workspace table (`store/workspace-manifest.ts`): it is the fleet's
 * queue, written in the global context, so a claim or a renewal never takes a workspace's write
 * lock. `workspace_id` names whose work a row is (`''`: the installation's own); the handler
 * then works through that workspace's own store. Nothing here is synced to devices and no row
 * writes a change-log row. Times are epoch milliseconds of the DATABASE clock.
 */
export const jobs = sqliteTable(
  'jobs',
  {
    /** The workspace whose work this is; `''` for an install-level job. */
    workspaceId: text('workspace_id').notNull(),
    kind: text().notNull(),
    jobKey: text('job_key').notNull(),
    /**
     * The background worker lane, `worker` or `identity`.
     */
    lane: text().default('worker').notNull(),
    /**
     * When it is due. While held: the end of the hold, so a holder that dies leaves a row that
     * is due again. Null while parked at its retry limit.
     */
    dueAt: integer('due_at'),
    /** The runner holding it, until `hold_until`. */
    holder: text(),
    holdUntil: integer('hold_until'),
    /**
     * A schedule made while the row was held, kept apart from the hold: the earliest due time
     * of a reason the current run may not have seen. A finish moves it back to `due_at`.
     */
    pendingDueAt: integer('pending_due_at'),
    /** Raised by every schedule. */
    revision: integer().default(0).notNull(),
    /** Raised by every claim; back to 0 when a run finishes well. */
    attempt: integer().default(0).notNull(),
    /** The kind's payload, as JSON text. No secrets. */
    payloadJson: text('payload_json'),
    lastError: text('last_error'),
    /** Set when the row stopped at its retry limit (`park`); the diagnostics list it. */
    parkedAt: integer('parked_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.kind, table.jobKey], name: 'jobs_pk' }),
    // The due scan: the next due rows of a lane across workspaces, in due order. A held row is
    // due at the end of its hold, so the same range finds the rows whose holder died.
    index('idx_jobs_due').on(table.lane, table.dueAt),
    // The due scan of a machine process (POD-8092): the next due rows of a lane over the set of
    // workspaces it serves, so the waiting rows of every other workspace are never read.
    index('idx_jobs_due_workspace').on(table.lane, table.workspaceId, table.dueAt),
    // The parked rows, for the diagnostics: few, so only they are indexed.
    index('idx_jobs_parked').on(table.kind, table.parkedAt).where(sql`parked_at IS NOT NULL`),
    // Operator lifecycle lag: only runnable purge rows are visited, by kind and deadline.
    index('idx_jobs_lifecycle_due')
      .on(table.kind, table.dueAt)
      .where(sql`parked_at IS NULL AND due_at IS NOT NULL`),
  ],
)

/**
 * PERSON MEMORY: FACTS ABOUT THE PERSON (POD-7745, person memory design §5, §9.1).
 *
 * One row per fact, replaced ones included (history, G3). A fact belongs to one
 * person in one workspace (`owner_user_id`, G9); `scope` is `agent` (one lasting
 * bot's own memory, `bot_id` its session) or `user` (the person's shared memory,
 * `bot_id` empty). `normalized` is the text after folding case, spaces and
 * punctuation: a duplicate write in the same scope finds its fact by it.
 *
 * FADING IN EPOCH MILLISECONDS (§6): `half_life_ms` and `fades_at_ms` are NULL on a
 * profile fact, which never fades. Retention is computed in the query from these
 * plain numbers, the same arithmetic on both engines; `fades_at_ms` is indexed, so
 * "not yet faded" is a range and nothing has to run for a fact to fade.
 *
 * Synced as the record `memoryFact`, to its owner's devices only.
 */
export const memoryFacts = sqliteTable(
  'memory_facts',
  {
    id: text().notNull(),
    ownerUserId: text('owner_user_id').$type<UserId>().notNull(),
    scope: text().notNull(),
    /** `agent` scope: the bot's session id; `''` for the shared memory. */
    botId: text('bot_id').notNull(),
    tier: text().notNull(),
    text: text().notNull(),
    normalized: text().notNull(),
    saidByPerson: integer('said_by_person', { mode: 'boolean' }).notNull(),
    learnedBySessionId: text('learned_by_session_id').$type<SessionId>(),
    learnedByName: text('learned_by_name'),
    createdAt: text('created_at').notNull(),
    halfLifeMs: integer('half_life_ms'),
    reinforcedAtMs: integer('reinforced_at_ms').notNull(),
    fadesAtMs: integer('fades_at_ms'),
    replacedBy: text('replaced_by'),
    validUntil: text('valid_until'),
    pinned: integer({ mode: 'boolean' }).notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'memory_facts_pk' }),
    // The memory section and the lists (§9.1): one scope's profile by tier, its
    // recent slice by `tier` and the `fades_at_ms` range.
    index('idx_memory_facts_owner').on(
      table.workspaceId,
      table.ownerUserId,
      table.scope,
      table.botId,
      table.tier,
      table.fadesAtMs,
    ),
    // One person's facts in id order: the `memoryFact.ofOwner` collection's
    // keys, the feed id's parts, read without a sort.
    index('idx_memory_facts_owner_id').on(table.workspaceId, table.ownerUserId, table.id),
    // A duplicate write (§8.2) and `forget "<exact text>"` find their fact here.
    index('idx_memory_facts_normalized').on(table.workspaceId, table.ownerUserId, table.normalized),
    // The `memoryFact.recent` and `memoryFact.page` collections: newest first, by id.
    index('idx_memory_facts_created').on(table.workspaceId, table.createdAt, table.id),
  ],
)

/**
 * EVERY WRITE OF A FACT (POD-7745, design §9.1): its first write, each duplicate
 * that reinforced it, a correction, an edit or a pin by the person. When, which
 * session and message, and whether the person said it. Deleted with its fact.
 * The per-session write limit (§8.5) counts a session's rows of the last day.
 */
export const memoryFactEvidence = sqliteTable(
  'memory_fact_evidence',
  {
    id: text().notNull(),
    factId: text('fact_id').notNull(),
    /** `write` | `reinforce` | `replace` | `edit` | `pin` | `unpin`. */
    kind: text().notNull(),
    at: text().notNull(),
    atMs: integer('at_ms').notNull(),
    sessionId: text('session_id').$type<SessionId>(),
    messageId: text('message_id'),
    saidByPerson: integer('said_by_person', { mode: 'boolean' }).notNull(),
    ...workspaceColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'memory_fact_evidence_pk' }),
    index('idx_memory_fact_evidence_fact').on(table.workspaceId, table.factId, table.at),
    index('idx_memory_fact_evidence_session').on(table.workspaceId, table.sessionId, table.atMs),
  ],
)

/** Storage readings and upload reservations (POD-8505): install data, never synced. */
export const workspaceUsage = sqliteTable(
  'workspace_usage',
  {
    workspaceId: text('workspace_id').notNull(),
    storedBlobBytes: integer('stored_blob_bytes').notNull(),
    storedRowBytes: integer('stored_row_bytes').notNull(),
    acceptedUploadBytes: integer('accepted_upload_bytes').notNull().default(0),
    /** Monotonic storage invalidation watermark; never reset by measurement. */
    releasedUploadBytes: integer('released_upload_bytes').notNull().default(0),
    uploadGeneration: integer('upload_generation').notNull().default(0),
    measuredUploadGeneration: integer('measured_upload_generation').notNull().default(0),
    measuredAt: text('measured_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId], name: 'workspace_usage_pk' }),
    check(
      'workspace_usage_nonnegative',
      sql`stored_blob_bytes >= 0 AND stored_row_bytes >= 0 AND accepted_upload_bytes >= 0`,
    ),
  ],
)

/** Per-object charges: outstanding uploads and bounded, versioned storage snapshots. */
export const workspaceUploadCharges = sqliteTable(
  'workspace_upload_charges',
  {
    workspaceId: text('workspace_id').notNull(),
    storageKey: text('storage_key').notNull(),
    kind: text('kind', { enum: ['reserved', 'measured'] }).notNull(),
    generation: integer('generation').notNull(),
    bytes: integer('bytes').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.storageKey, table.kind, table.generation],
      name: 'workspace_upload_charges_pk',
    }),
    index('idx_workspace_upload_charges_generation').on(
      table.workspaceId,
      table.kind,
      table.generation,
      table.storageKey,
    ),
    check(
      'workspace_upload_charges_nonnegative',
      sql`${table.generation} >= 0 AND ${table.bytes} >= 0`,
    ),
    check('workspace_upload_charges_kind', sql`${table.kind} IN ('reserved', 'measured')`),
  ],
)

/**
 * WHAT THE SERVICE KNOWS OF EACH WORKSPACE (POD-8490): one row per workspace ever provisioned,
 * written by `WorkspaceLifecycle.provision` in the global context. An INSTALL table
 * (`store/workspace-manifest.ts`): it outlives the workspace's purge as its tombstone
 * (`deleted_at`), and nothing of it is synced to a client app. Times are epoch milliseconds.
 */
export const workspaceState = sqliteTable(
  'workspace_state',
  {
    workspaceId: text('workspace_id').notNull(),
    createdAt: integer('created_at').notNull(),
    /** When the purge finished: the workspace's rows are gone and this row is its tombstone. */
    deletedAt: integer('deleted_at'),
    /** When the purge began (POD-8495). */
    purgeStartedAt: integer('purge_started_at'),
    /**
     * When the workspace's files were deleted (POD-8495): one backup retention window after the
     * purge, by the `workspace.purge-blobs` job. Null until then.
     */
    blobsRemovedAt: integer('blobs_removed_at'),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId], name: 'workspace_state_pk' }),
    // Tombstones still waiting for their files, excluding every live/completed workspace.
    index('idx_workspace_state_blobs_due')
      .on(table.deletedAt)
      .where(sql`deleted_at IS NOT NULL AND blobs_removed_at IS NULL`),
  ],
)

/**
 * A WORKSPACE'S SUSPENSIONS (POD-8490): one row per actor's kind of suspension, each set and
 * lifted by its own actor (`billing`, `abuse`, `deletion`). The workspace's effective level is
 * the strongest row's (`read_only` < `suspended` < `deleting`); the strongest level that
 * refuses writes is copied to `sync_feed.suspended_level` in the same transaction. An INSTALL
 * table written in the global context; never synced.
 */
export const workspaceSuspensions = sqliteTable(
  'workspace_suspensions',
  {
    workspaceId: text('workspace_id').notNull(),
    /** `billing` | `abuse` | `deletion`. */
    kind: text().notNull(),
    /** `read_only` | `suspended` | `deleting`. */
    level: text().notNull(),
    /** Why, in the actor's words, for the operator and the account page. */
    reason: text().notNull(),
    /** Who set it: `operator`, `platform`, `purge`. */
    setBy: text('set_by').notNull(),
    setAt: integer('set_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.kind], name: 'workspace_suspensions_pk' }),
    index('idx_workspace_suspensions_figures').on(table.kind, table.level),
    check('workspace_suspensions_kind', sql`kind IN ('billing', 'abuse', 'deletion', 'importing')`),
    check('workspace_suspensions_level', sql`level IN ('read_only', 'suspended', 'deleting')`),
  ],
)

/**
 * WHAT HAPPENED TO EACH WORKSPACE (POD-8490): provisioned, suspended, suspension lifted,
 * deletion scheduled or cancelled, purge started or finished. Written in the same transaction
 * as the change it records and never purged, so it outlives the workspace as its history. An
 * INSTALL table; never synced.
 */
export const workspaceLifecycleEvents = sqliteTable(
  'workspace_lifecycle_events',
  {
    workspaceId: text('workspace_id').notNull(),
    id: text().notNull(),
    at: integer().notNull(),
    event: text().notNull(),
    kind: text(),
    level: text(),
    by: text().notNull(),
    detail: text(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.id], name: 'workspace_lifecycle_events_pk' }),
  ],
)

/**
 * THE SCHEMA FLOOR (POD-8484, `./schema-window.ts`): the lowest schema level a build must carry
 * to serve this database. One row, `id` 1, raised only by a contract migration's own SQL
 * (`schemaFloorRaise`); no row reads as 0. A build whose `SCHEMA_LEVEL` is below it refuses to
 * start. An INSTALL table; never synced.
 */
export const schemaFloor = sqliteTable(
  'schema_floor',
  {
    id: integer().notNull(),
    floor: integer().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.id], name: 'schema_floor_pk' }),
    check('schema_floor_one_row', sql`id = 1`),
  ],
)
