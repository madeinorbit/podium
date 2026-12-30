/**
 * HOW LONG EVERY TABLE KEEPS ITS ROWS (POD-7035, audit guard 3).
 *
 * The audit found the largest table on the operator's database
 * (`applied_mutations`, 760 MB) pruned only at boot, and a queue (`queued_messages`)
 * whose rows of a parked session never left. Neither was a decision: nobody had
 * been asked what bounds those tables. So every table now answers that question
 * here, and `retention.test.ts` fails for a table that does not, the day it is
 * added:
 *
 *  - `pruned`: a job removes rows past a horizon. `by` names the job and the
 *    horizon. The background worker's retention jobs also report their backlog after each
 *    run and warn when it stops shrinking (guard 4, `@podium/runtime/retention-backlog`).
 *  - `bounded`: the table does not grow with work. Its size follows people,
 *    machines, repositories, settings, or a set of live things (one row per open
 *    session, per held lock), or it is a queue its consumer empties.
 *  - `unbounded`: the table grows with work and nothing removes its rows. That is
 *    allowed only with the reason it is kept, so the next audit reads a decision
 *    and not an accident.
 *
 * A child row a foreign key deletes with its parent (`ON DELETE CASCADE`) is
 * bounded by that parent; it says so.
 */

export type TableRetention =
  | { readonly kind: 'pruned'; readonly by: string }
  | { readonly kind: 'bounded'; readonly by: string }
  | { readonly kind: 'unbounded'; readonly reason: string }

const pruned = (by: string): TableRetention => ({ kind: 'pruned', by })
const bounded = (by: string): TableRetention => ({ kind: 'bounded', by })
const unbounded = (reason: string): TableRetention => ({ kind: 'unbounded', reason })

/** Work history people read back: tasks, their text, their mail. */
const RECORD_OF_WORK =
  'The record of the work itself, which people read back; deleting it is a product decision no one has made.'

export const TABLE_RETENTION: Readonly<Record<string, TableRetention>> = {
  // ---- retention jobs ---------------------------------------------------------
  applied_mutations: pruned(
    'The applied-mutations-prune job, in batches of 100: receipts older than 30 days (APPLIED_MUTATIONS_MAX_AGE_MS, above the 16-day outbox horizon of ADR 3 D11). Large results are stored as a digest.',
  ),
  queued_messages: pruned(
    "Delivery removes a row; the queued-messages-expiry job removes a parked session's rows queued over 14 days ago (QUEUED_MESSAGE_MAX_AGE_MS); a session's removal drops its queue.",
  ),
  maintenance_commands: pruned(
    'The maintenance-commands-prune job: receipts older than 14 days (MAINTENANCE_COMMAND_MAX_AGE_MS), oldest first through idx_maintenance_commands_applied_at.',
  ),
  podium_events: pruned(
    'The event-log-prune job: events older than 14 days, and always the newest 50k rows at most (EVENT_RETENTION_*).',
  ),
  changes: pruned(
    'The change-log-prune job: per tenant, the newest 500k rows and 30 days at most (CHANGE_KEEP_ROWS, CHANGE_MAX_AGE_MS).',
  ),
  effects: pruned(
    "The effect runner's sweep: finished records past their window and soft-deleted tombstones are purged in batches (live/effects-runner.ts).",
  ),
  machine_commands: pruned(
    'The machine-command removal job (modules/machine-commands/sweep-jobs.ts), due when the earliest ended command is 7 days old (MACHINE_COMMAND_RETENTION_MS), in batches; at most 500 wait per machine.',
  ),
  machine_command_files: pruned(
    'Deleted in the transaction that ends its command (or its flow, `deleteCommandFiles`), and with its command by the machine-command removal job (modules/machine-commands/command-files.ts).',
  ),
  agent_branches: bounded(
    "At most one row per session, for one that has a branch of its own (POD-9345); deleted with the session's purge.",
  ),
  assistant_connections: bounded(
    'One row per assistant a member connected (POD-9275); a member connects a handful, and an ended one stays as the record of what it was.',
  ),
  sandbox_saves: bounded(
    'One row per branch and conversation of a sandbox (POD-9333), replaced by its next save; deleted when no task and no session is left that could come back to it, and with the session or the member.',
  ),
  machine_moves: pruned(
    'The machine-command removal job deletes an ended move once it has been ended for 7 days (MACHINE_COMMAND_RETENTION_MS), with its legs (POD-8072).',
  ),
  chatgpt_sign_in_attempts: pruned(
    'The deadline-driven credentials.chatgpt-attempt-expiry job deletes each attempt ten minutes after it ended or expired, at most 100 per run (POD-7999).',
  ),
  credential_sign_in_attempts: pruned(
    'Each attempt has its own credentials.sign-in-expire job: it ends the open attempt at its deadline and deletes the row 15 minutes after it ended (SIGN_IN_KEEP_MS, POD-8117).',
  ),
  blob_deletions: pruned(
    'The blob.delete-due job deletes storage targets in bounded batches and removes their queue rows after completion; a newer request replaces the row for the same key and prefix.',
  ),
  counted_limits: pruned(
    'The deadline-driven limits.expire job removes expired buckets in bounded batches; a bucket without a deadline keeps failures until success clears it or a lock gives it an expiry.',
  ),
  rate_limit: pruned(
    'The identity library prunes database limiter rows older than its longest observed window when a window resets; active counters are updated in place.',
  ),
  machine_pairing_codes: pruned(
    'A redeem deletes its code; the deadline-driven machines.pairing-code-expiry job deletes the rest at their ten-minute expiry, at most 100 per run (POD-7998).',
  ),
  machine_command_heads: bounded('One row per machine that ever had a command.'),
  jobs: bounded(
    'The background job queue (POD-7291): one row per workspace, kind and key; a finished job leaves, a parked one stays until its reason is scheduled again.',
  ),
  machine_nudges: bounded('One counter per machine and topic.'),
  machine_links: bounded(
    'One row per machine with a live link; its holder deletes it when the link ends or the holder stops (POD-8030).',
  ),
  machine_quota_readings: bounded(
    "One row per machine that ever reported its quota; each report replaces the machine's row.",
  ),
  git_watch_lists: bounded('One row per machine that ever watched a ref.'),
  git_ref_tips: bounded(
    "One row per ref a machine watches now; a ref leaves with the machine's list (POD-7677).",
  ),
  session_parking_facts: bounded(
    'One row per starting or running session; it goes when the session is parked or ends (POD-7681).',
  ),
  session_tool_tokens: bounded(
    'At most one row per session; it goes when the session row is purged (POD-7776).',
  ),
  machine_report_heads: bounded('One row per machine that ever stated its report history.'),
  machine_report_values: bounded(
    'One row per machine, report kind and value key: the last applied report receipt, updated in place (POD-8225).',
  ),
  machine_reports_parked: bounded(
    'Reports whose apply failed, until reapplyParkedReports applies them; bounded by the failures of known report kinds.',
  ),
  pending_uploads: pruned(
    "The server's hourly pending-upload sweep: a composer upload no message claimed within 24 hours (PENDING_UPLOAD_MAX_AGE_MS) leaves with its bytes.",
  ),
  artifact_uploads: pruned(
    "The server's hourly artifact-upload sweep (`sweepUploads`, beside the pending-upload sweep): a CLI upload left unfinished is removed with its staged parts.",
  ),
  sync_capture: bounded(
    'Rows a write captures are drained into the change log in the same transaction: empty between writes.',
  ),
  sync_capture_guard: bounded('One guard row per capture slot; empty between writes.'),
  notification_facts: pruned(
    "Expired facts are deleted (deleteExpiredFacts), and an issue's facts go with it.",
  ),
  quota_windows: pruned('Rolling usage windows; old windows are pruned (pruneWindows).'),
  operations: pruned(
    'Finished operations beyond the newest kept are deleted (modules/operations/store.ts).',
  ),

  // ---- queues and live sets ----------------------------------------------------

  upstream_outbox: bounded(
    'Archived at POD-309: nothing enqueues any more; the parked rows are kept for the operator to read (ADR 5 D8).',
  ),
  locks: bounded('One row per held lock; released locks are deleted.'),
  lock_waiters: bounded(
    'One row per queued waiter; deleted when it acquires, cancels or its session goes.',
  ),
  offers: bounded('At most one live offer per session, removed when cleared.'),
  pending_interactions: unbounded(
    "Every question an agent asked a person, answered ones included: the session's history people read back.",
  ),
  steward_state: bounded('A fixed set of steward keys.'),
  runtime_event_projection_cursors: bounded('One cursor per projector.'),
  sync_feed: bounded('One row per tenant.'),
  sync_kind: bounded('One row per synced record kind.'),
  sync_access_moves: bounded(
    'One row per human whose access ever moved, plus the row naming where recording started.',
  ),
  meta: bounded('A fixed set of server keys.'),
  workspace_meta: unbounded(
    'Workspace keys and one immutable hosted update grant per machine/publication, retained so another process or delayed reconnect recovers the same execution authority.',
  ),
  workspace_secrets: bounded(
    "A fixed set of a workspace's secret keys, plus one per provider key a person stores.",
  ),
  schema_version: bounded('One row: the legacy schema marker.'),
  server_secrets: bounded('A fixed set of server keys, plus one per provider key a person stores.'),

  // ---- people, machines, repositories, settings -----------------------------------
  users: bounded('One row per member.'),
  user_credentials: bounded('One credential per member.'),
  member_invites: bounded('Open invitations, a few per member, which people send by hand.'),
  identity_user: bounded('One row per person with an account.'),
  identity_account: bounded('One row per sign-in method per person.'),
  identity_membership: bounded('One row per member of the workspace.'),
  identity_membership_event: unbounded(
    'The membership audit trail: one row per join, role change or removal, which people make by hand.',
  ),
  identity_invitation: bounded('Invitations people send by hand.'),
  identity_one_time_code: unbounded(
    'One row per sign-in code issued; spent and expired codes are kept. A few per sign-in, which people do by hand.',
  ),
  identity_session: bounded('One row per signed-in device.'),
  identity_verification: unbounded(
    'One row per verification issued, expired ones kept; a few per sign-in, which people do by hand.',
  ),
  identity_workspace_revision: bounded('One revision counter per workspace.'),
  client_sessions: bounded('One row per signed-in browser or app; deleted on sign-out.'),
  carried_sign_ins: bounded('A carry-over record per old sign-in, deleted when used.'),
  grants: bounded('Shares people make by hand; revoked grants are deleted.'),
  grant_audiences: bounded('The audiences of the grants people make by hand.'),
  accounts: bounded('Provider accounts the operator configures by hand.'),
  account_machine_sends: bounded('One row per account per machine it was sent to.'),
  native_login_attempts: bounded(
    'One row per person per harness, replaced by their next login (POD-8117).',
  ),
  native_login_opt_ins: bounded('One row per person per provider.'),
  native_login_transfers: bounded(
    'One row per person, harness, credential and machine it was moved to.',
  ),
  credentials: bounded(
    'Credentials people add by hand; a removed one stays as a revoked row with its secret deleted.',
  ),
  credential_secrets: bounded(
    "A credential's current sealed secret: a renewal deletes older versions, and the rows go with the credential.",
  ),
  credential_machines: bounded(
    'The machines a person allowed a credential on, by hand; deleted with the credential.',
  ),
  credential_placements: bounded(
    'One row per credential, machine and kind; a removed placement keeps its row, marked removed, and a new placement reuses it. Deleted with the credential.',
  ),
  vault_key: bounded('One row: the wrapped vault data key.'),
  install_vault_key: bounded('One installation vault key row, with its wrapped data key.'),
  schema_floor: bounded('One row, id 1: the lowest schema level allowed to serve this database.'),
  workspace_usage: bounded(
    "One latest usage measurement and upload reservation per workspace; deleted by that workspace's purge.",
  ),
  workspace_upload_charges: pruned(
    'At most one measured row per stored object and one reservation per upload since the last pass: a deletion removes its rows, usage.measure those of objects gone from storage (POD-9213), usage.prune the old generations of the build before, and a workspace purge the rest.',
  ),
  workspace_state: bounded(
    'One lifecycle row per provisioned workspace; a deleted workspace keeps its tombstone to refuse reprovisioning.',
  ),
  workspace_suspensions: bounded(
    'At most one row per workspace and suspension kind: billing, abuse and deletion; a lift removes its kind.',
  ),
  workspace_lifecycle_events: unbounded(
    'The lifecycle audit history is deliberately never purged and outlives the workspace, recording provisioning, suspension and deletion changes.',
  ),
  notices: unbounded(
    "One row per notice a person gets (credential events, mentions); resolved notices are kept as the person's inbox history and nothing removes them.",
  ),
  concertmaster_entries: unbounded(
    "One row per message or ask of a Concertmaster session's curated conversation, settled asks included: the conversation its person reads back. Nothing removes them.",
  ),
  memory_facts: bounded(
    "Each person's facts about them: a few hundred per person. A forget deletes one; the daily job (POD-7745 design 9.3) deletes faded notes and faded log entries a year after they faded; a removed member's go with them.",
  ),
  memory_fact_evidence: bounded(
    'One row per write that made or kept a fact; deleted with its fact.',
  ),
  machines: bounded('The fleet: one row per enrolled machine.'),
  cloud_machines: bounded('One cloud control-plane state row per cloud machine in the fleet.'),
  repos: bounded('One row per repository checkout per machine.'),
  repo_prefixes: bounded('One row per repository.'),
  repo_draft_seq: bounded('One counter per repository.'),
  checkouts: bounded('One row per checkout on disk; removed with the checkout.'),
  checkout_reach: bounded('Which machines reach each checkout; removed with it.'),
  checkout_lost: bounded('Checkouts reported missing; removed when resolved.'),
  labels: bounded('The label vocabulary, which people create by hand.'),
  workflows: bounded('Workflow definitions people write by hand.'),
  workflow_revisions: bounded('Revisions of the workflows people write by hand.'),
  workflow_bindings: bounded('One binding per workflow target, set by hand.'),
  agent_profiles: bounded('Agent profiles people define by hand.'),
  automations: bounded('Schedules people define by hand.'),
  settings_audit_events: pruned(
    'The event-log-prune job removes rows older than 400 days, oldest first through settings_audit_events_created (SETTINGS_AUDIT_MAX_AGE_DAYS, POD-8457); nothing else updates or deletes a row but the removal of the workspace.',
  ),
  user_preferences: bounded('One row per person per preference.'),
  user_layout: bounded('One layout per person.'),
  user_dock_shell: bounded('One row per person.'),

  tab_order: bounded('One row per person per worktree they arranged.'),
  recap_watermarks: bounded('One watermark per reader per session.'),
  machine_setting_state: bounded(
    'One row per setting per machine; dropped with the setting when its scope is gone.',
  ),

  // ---- sessions and their per-session state ---------------------------------------
  sessions: unbounded(
    'Every session ever run, live or tombstoned; transcripts, costs and issue history point at it. Only a throwaway session is purged.',
  ),
  session_user_state: bounded("Per person per session; deleted with the session's purge."),
  session_drafts: bounded('At most one draft per session.'),
  session_agent_state: bounded('One last agent state per session; purgeSession removes it.'),
  session_context_use: bounded('One last measurement per session; purgeSession removes it.'),
  chat_items: unbounded(
    "Every finished conversation item of every session: the conversation people read back. Kept until the session is deleted: its purge (purgeSession) and the workspace purge remove its rows. Packing moves a quiet session's rows to files later (POD-9047).",
  ),
  chat_packs: unbounded(
    "One row per pack file of a quiet session's items (POD-9058), about one per MiB of compressed items: the conversation people read back. Kept until the session is deleted: its purge (purgeSession) removes the rows and hands the files to deferred blob deletion; the workspace purge removes both.",
  ),
  chat_bodies: unbounded(
    'One row per long tool output a session printed (POD-9059): the whole text people open from the chat. Kept until the session is deleted: its purge (purgeSession) removes the rows and hands the files to deferred blob deletion; the workspace purge removes both.',
  ),
  session_activity: bounded(
    "One saved activity row per session that ever reported; deleted with the session's purge.",
  ),
  pins: bounded('Pins people set by hand.'),
  snoozes: bounded('Snoozes people set by hand; cleared when they end.'),
  session_observation_checkpoints: bounded(
    'One observer lease per observed session (its identity; no checkpoint since POD-7757).',
  ),
  session_observation_rebinds: bounded(
    "One row per session (keyed by it), deleted with the session's checkpoint (cascade).",
  ),
  runtime_event_checkpoints: bounded('One checkpoint per session; deleted with it.'),
  conversations: bounded(
    "One row per agent conversation; a machine's conversations are deleted when it is removed.",
  ),
  conversation_identities: unbounded(
    'One identity per conversation ever seen; transcripts point at it.',
  ),
  conversation_segments: unbounded(
    'The segments of every conversation ever mirrored; transcripts point at them.',
  ),
  conversation_segment_incarnations: unbounded('A few per conversation segment ever mirrored.'),
  transcript_costs: unbounded(
    'One cost row per transcript segment: the usage history people read back.',
  ),

  // ---- issues and their per-issue state ---------------------------------------------
  issues: unbounded(RECORD_OF_WORK),
  issue_comments: unbounded(RECORD_OF_WORK),
  issue_text_revisions: unbounded(`${RECORD_OF_WORK} The revisions of an issue's own text.`),
  issue_messages: unbounded(
    `${RECORD_OF_WORK} The issue mailboxes (28.6k rows, 37 MB on the operator's database, since 2026-07).`,
  ),
  issue_deps: bounded('A few edges per issue; deleted with it.'),
  issue_labels: bounded('A few labels per issue; deleted with it.'),
  issue_ref_letters: bounded('A few ref letters per issue; deleted with it.'),
  issue_user_state: bounded('Per person per issue; deleted with it.'),
  issue_message_user_state: bounded('Per person per issue message; deleted with it (cascade).'),
  issue_git_states: bounded('One git state per issue with a worktree.'),
  issue_panel_todos: bounded("One issue's panel todos; removed when an agent removes them."),
  issue_panel_artifacts: bounded(
    "One issue's panel artifacts; removed when an agent removes them.",
  ),
  issue_panel_deferred: bounded("One issue's deferred items; removed when cleared."),
  issue_panel_states: bounded('One state paragraph per issue.'),
  subscriptions: bounded('Subscriptions people and agents set; deleted when cancelled.'),
  subscription_deliveries: unbounded(
    'One row per notification a subscription delivered: the delivery history.',
  ),
  approval_requests: unbounded(
    'One row per approval asked for: the approval history people read back.',
  ),

  // ---- unified messages -------------------------------------------------------------
  messages: unbounded(
    `${RECORD_OF_WORK} The agent mail and its delivery ledger (49.8k rows, 97 MB with indexes on the operator's database); expiry ends delivery, not the row.`,
  ),
  message_reads: unbounded('One read receipt per reader per message: grows with messages.'),
  message_wake_cooldowns: unbounded(
    'One row per wake key ever attempted (keyed, so a key is written once); grows with the sessions and issues woken.',
  ),
  session_message_hops: bounded(
    "One row per session in a message-started turn: deleted when the agent becomes idle and with the session's queue.",
  ),
  message_spawn_budgets: bounded(
    "One row per issue that started agents by message today: taking a unit deletes that issue's earlier days.",
  ),
  member_window_presence: bounded(
    'One row per member with a window open on some edge: its window leases are pruned on each update.',
  ),

  // ---- workflows and automations runs ---------------------------------------------------
  workflow_runs: unbounded('Every workflow run: the run history people read back.'),
  workflow_run_steps: unbounded('Every step of every workflow run: the run history.'),
  workflow_events: unbounded('The events of every workflow run: the run history.'),
  automation_runs: unbounded('Every scheduled run: the automation history people read back.'),

  // ---- full-text indexes ------------------------------------------------------------------
  transcript_fts: unbounded(
    "The transcript search index (79 MB of content and 24 MB of index on the operator's database); it follows the mirrored transcripts, which are kept.",
  ),
  conversations_fts: bounded('The conversation search index: one entry per conversation row.'),
  // Person memory's search (POD-7745), made at boot: one entry per fact.
  memory_facts_search: bounded('The person memory search index: one entry per memory_facts row.'),
}

/**
 * Tables SQLite or drizzle own, and the shadow tables of the full-text indexes
 * above, which follow their index: not this file's to declare.
 */
export const RETENTION_EXEMPT: ReadonlySet<string> = new Set([
  '__drizzle_migrations',
  'sqlite_sequence',
  'sqlite_stat1',
  'sqlite_stat4',
])

/**
 * Declared tables a store creates when it opens, not a migration (the
 * full-text indexes), or that only an old install carries (`schema_version`).
 * A store built by the migrations alone does not hold them, so the test does
 * not ask it to.
 */
export const CREATED_OUTSIDE_MIGRATIONS: ReadonlySet<string> = new Set([
  'schema_version',
  'transcript_fts',
  'conversations_fts',
  'memory_facts_search',
])

/** The shadow tables an FTS5 table `name` creates. */
export const FTS_SHADOW_SUFFIXES = ['_config', '_content', '_data', '_docsize', '_idx'] as const
