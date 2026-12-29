/**
 * THE WORKSPACE TABLE MANIFEST (POD-6959 design 2.1 and appendix A).
 *
 * Every table this server's database holds, in exactly one class. The classes decide what a
 * query against the table must say about the workspace, so the audit and the type rule read
 * this file rather than guessing from column names:
 *
 *   workspace  every row belongs to one workspace; the table carries workspace_id and every key
 *              leads with it.
 *   identity   the identity package's tables. Account-level rows (a person's login, sessions,
 *              codes) belong to no workspace; the membership tables already carry workspace_id.
 *              Their statements live in packages/identity and are unchanged by this design.
 *   install    one per database: what the installation is, its upgrade marks, its own secrets,
 *              the fleet's job lease and job queue. Hosted has one installation for all
 *              workspaces.
 *   transient  rows that live inside one write transaction (change capture) or are engine
 *              bookkeeping. Never read across a commit.
 *   derived    FTS5 search indexes, built from a workspace table and scoped by joining it.
 *
 * Where a table comes from (`origin`):
 *
 *   schema     declared in migrations/schema.ts, the sync adapter's schema or the identity
 *              package's schema, and created by the migration chain.
 *   legacy     a pre-upgrade shape that migrations/identity-import-schema.ts declares for the
 *              boot identity import; a deferred migration drops it once the import has run.
 *   runtime    created at boot by the store (the search index), not by a migration.
 *   engine     created by SQLite or by the migrator.
 *   planned    a table the design adds; a later task creates it and changes the origin.
 *
 * Id generation (`idgen`): random (minted at random by the server or a client), client (a client
 * may choose it), machine (the daemon's own UUID), derived (a hash or a harness-native id),
 * autoinc (INTEGER PRIMARY KEY AUTOINCREMENT), natural (made of other ids, names or keys),
 * singleton (one row).
 *
 * `store/workspace-manifest.test.ts` holds this list to the schemas and to a freshly migrated
 * database: an unclassified table, or a classified table that no longer exists, fails it.
 * Adding a table means adding its line here, with the reason it is in its class.
 */

export type TableClass = 'workspace' | 'identity' | 'install' | 'transient' | 'derived'
export type TableOrigin = 'schema' | 'legacy' | 'runtime' | 'engine' | 'planned'
export type IdGeneration =
  | 'random'
  | 'client'
  | 'machine'
  | 'derived'
  | 'autoinc'
  | 'natural'
  | 'singleton'

export interface ManifestEntry {
  readonly class: TableClass
  readonly origin: TableOrigin
  readonly idgen: IdGeneration
  readonly reason: string
  /** A hard case the design discusses in section 2.1. */
  readonly hard?: true
  /** An FTS5 virtual table: its shadow tables (`<name>_data`, …) share its entry. */
  readonly fts5?: true
  /**
   * Why a runtime or engine table may be absent from a freshly migrated database that has
   * search on. Without it, the manifest test requires the table to exist.
   */
  readonly mayBeAbsent?: string
  /**
   * A workspace table whose workspace_id column a later task adds, not the column migration
   * (POD-7012). The non-null workspace_id rule skips it, and the manifest test fails once the
   * column exists, so the task that adds it also removes this field.
   */
  readonly workspaceColumnPending?: string
}

const workspace = <const G extends IdGeneration>(idgen: G, reason: string, hard?: true) =>
  ({ class: 'workspace', origin: 'schema', idgen, reason, ...(hard ? { hard } : {}) }) as const

const identity = <const G extends IdGeneration>(idgen: G, reason: string, hard?: true) =>
  ({ class: 'identity', origin: 'schema', idgen, reason, ...(hard ? { hard } : {}) }) as const

export const TABLE_MANIFEST = {
  blob_deletions: workspace(
    'natural',
    'Ordinary file deletion requests retained with their workspace until the backup window ends (POD-8560)',
  ),
  counted_limits: {
    class: 'install',
    origin: 'schema',
    idgen: 'natural',
    reason:
      'account and pairing budgets shared by every process (POD-7831); the global port avoids the workspace write lock, workspace pairing keys include their workspace, and deadline triggers schedule bounded expiry on the background worker',
  },
  rate_limit: identity(
    'natural',
    'better-auth request budgets shared by every process on both engines (POD-7831)',
  ),
  chatgpt_sign_in_attempts: workspace(
    'random',
    'ChatGPT sign-in attempts with their secrets sealed, completed once in any process; private server state (POD-7999)',
  ),
  agent_branches: workspace(
    'derived',
    'the own branch of an agent in its own sandbox (POD-9345), keyed by its session: where its checkout is, the save of its commits and what the repository of its task has; private server state',
  ),
  sandbox_saves: workspace(
    'derived',
    'what is saved of a sandbox (POD-9333), per branch, worktree, stash and conversation: names, commit ids and counts, the bytes held as a command file; private server state',
  ),
  machine_moves: workspace(
    'random',
    'moves of a session to another machine (POD-8072), one open per session, moved by the end of each leg in any process; no free-form field; private server state',
  ),
  credential_sign_in_attempts: workspace(
    'random',
    'sign-ins to an agent program on a machine, finished in any process; no secret; private server state (POD-8117)',
  ),
  machine_pairing_codes: workspace(
    'random',
    'machine pairing codes as hashes, single use in any process; private server state (POD-7998)',
  ),
  // ---- server schema: migrations/schema.ts ----
  account_machine_sends: workspace(
    'natural',
    'which machines may use a member credential; follows accounts',
  ),
  accounts: workspace(
    'random',
    'provider credentials of a member (users row); a credential is managed inside the workspace that holds it',
    true,
  ),
  agent_profiles: workspace(
    'random',
    'named launch profiles; global today with UNIQUE(name), which becomes per workspace',
  ),
  approval_requests: workspace('random', 'an agent session asking a member; follows sessions'),
  artifact_uploads: workspace(
    'client',
    "a CLI bundle upload in progress on an issue (POD-7054); the client picks the upload id, and the bytes are chunk objects under the workspace's blob store",
  ),
  assistant_connections: workspace(
    'random',
    'the assistants members connected (POD-9275), their policies and pauses; follows users; no token and no rights; private server state',
  ),
  automation_runs: workspace('random', 'runs of a workspace automation'),
  automations: workspace('random', 'owned by a member (owner_user_id)'),
  carried_sign_ins: workspace(
    'natural',
    'carried product sign-ins of a member; keyed by an old token hash',
  ),
  checkout_lost: workspace('natural', "a member's lost checkouts on a machine"),
  checkout_reach: workspace('natural', "a member's checkout reach on a machine"),
  checkouts: workspace(
    'natural',
    'worktrees on a workspace machine; (machine_id, path) is per machine, and one machine may serve two workspaces',
  ),
  cloud_machines: workspace(
    'machine',
    'a cloud machine of the workspace (POD-8516), keyed by its machines row; the control plane names it by a runtime ref that is unique per workspace',
  ),
  client_sessions: workspace(
    'random',
    "product session tokens of a member; looked up after the request's workspace is known (POD-6960)",
  ),
  conversation_identities: workspace('random', 'conversation ids of workspace transcripts'),
  conversation_segment_incarnations: workspace(
    'derived',
    'harness-native ids on a workspace machine',
  ),
  conversation_segments: workspace('derived', 'harness-native ids on a workspace machine'),
  credential_machines: workspace(
    'natural',
    "machines a credential's owner allowed beyond their own; follows credentials",
  ),
  credential_placements: workspace(
    'natural',
    'what Podium created on a machine for a credential, so it can be removed; follows credentials',
  ),
  credential_secrets: workspace(
    'natural',
    "a credential's sealed secret, one row per version; sealed under the workspace's vault data key; follows credentials",
  ),
  credentials: workspace(
    'random',
    "a member's provider credentials (credential management design §4); the secret is in credential_secrets or a harness home",
  ),
  conversations: workspace(
    'derived',
    'transcripts of workspace sessions; the FTS content table keys on its rowid',
  ),
  effects: workspace('random', 'the effects outbox of workspace writes'),
  grant_audiences: workspace('natural', 'who may see a workspace resource'),
  grants: workspace('natural', 'verbs on workspace resources'),
  issue_comments: workspace('random', 'follows issues'),
  issue_deps: workspace('natural', 'edges between issues'),
  issue_git_states: workspace('natural', 'follows issues'),
  issue_labels: workspace('natural', 'issue to label; label_id is an integer surrogate'),
  issue_message_user_state: workspace('natural', "a member's state of an issue message"),
  issue_messages: workspace('random', 'follows issues'),
  issue_panel_artifacts: workspace('random', 'follows issues; UNIQUE(issue_id, path)'),
  issue_panel_deferred: workspace('random', 'follows issues'),
  issue_panel_states: workspace('random', 'follows issues'),
  issue_panel_todos: workspace('random', 'follows issues'),
  issue_ref_letters: workspace('natural', 'issue reference letters; natural per issue'),
  issue_text_revisions: workspace('autoinc', 'follows issues'),
  issue_user_state: workspace('natural', "a member's state of an issue"),
  issues: workspace(
    'client',
    'the work items; issue numbers UNIQUE(repo_id, seq) count per workspace and repository',
    true,
  ),
  labels: workspace('autoinc', 'no owner today; label names become unique per workspace'),
  lock_waiters: workspace('autoinc', 'follows locks'),
  locks: workspace(
    'natural',
    'no owner today, keyed (repo_id, name); repo ids are hashes of the origin URL, so two workspaces on one repository share a repo_id',
  ),
  machines: workspace(
    'machine',
    "a machine enrolled into the workspace. Its id is the daemon's own UUID, so one daemon that joins two workspaces has the same id in both",
    true,
  ),
  machine_command_heads: workspace(
    'machine',
    "one machine's command numbers and epoch (POD-7688), keyed by the machine id of this workspace",
  ),
  machine_nudges: workspace(
    'machine',
    "one counter per machine of the workspace and topic (POD-7688), keyed by the machine's id",
  ),
  machine_links: workspace(
    'machine',
    "which server process holds the link of a machine of the workspace (POD-8030), keyed by the machine's id",
  ),
  git_watch_lists: workspace(
    'machine',
    "the refs one machine of the workspace watches and the revision of that list (POD-7677), keyed by the machine's id",
  ),
  git_ref_tips: workspace(
    'machine',
    "the last tip one machine of the workspace reported for a ref it watches (POD-7677), keyed by the machine's id, the repository and the ref",
  ),
  session_parking_facts: workspace(
    'natural',
    "the parking facts of one running session of the workspace (POD-7681), the value of its hibernation-session setting, keyed by the session's id",
  ),
  session_tool_tokens: workspace(
    'natural',
    "the tool token of one session of the workspace (POD-7776), its salt and hash only, keyed by the session's id",
  ),
  machine_report_heads: workspace(
    'machine',
    "one machine's report epoch and saved-through number (POD-7725), keyed by the machine id of this workspace",
  ),
  machine_report_values: workspace(
    'machine',
    'the last applied report for each value key of one machine (POD-8225), including removal tombstones, keyed by machine, kind and value key',
  ),
  machine_reports_parked: workspace(
    'machine',
    "a report of one machine of the workspace whose apply failed (POD-7725), keyed by the machine's id and the report's number",
  ),
  machine_command_files: workspace(
    'natural',
    "the bytes a machine command of the workspace names (POD-8060), keyed by the command's id and the file's name; the bytes are in the workspace's file storage",
  ),
  machine_commands: workspace(
    'natural',
    'work handed to one machine of the workspace (POD-7688); the id is chosen from the thing it serves',
  ),
  member_window_presence: {
    class: 'install',
    origin: 'schema',
    idgen: 'natural',
    reason:
      'operational window leases (POD-7342), keyed by workspace and member; the global handle avoids the workspace write lock, as jobs does. The repository binds both keys; no row is synced or captured',
  },
  workspace_state: {
    class: 'install',
    origin: 'schema',
    idgen: 'natural',
    reason:
      "one row per workspace ever provisioned (POD-8490), keyed by its id and written in the global context by the lifecycle; install class because it must outlive the workspace's purge as its tombstone, and no row is synced to a client app",
  },
  workspace_usage: {
    class: 'install',
    origin: 'schema',
    idgen: 'natural',
    reason:
      'storage readings and accepted upload reservations per workspace (POD-8505), written by the lifecycle in the global context; never captured or synced, and removed by workspace purge',
  },
  workspace_upload_charges: {
    class: 'install',
    origin: 'schema',
    idgen: 'natural',
    reason:
      'per-object ownership of measured storage and outstanding upload charges (POD-8979), written with the global usage row lock; bounded snapshot pages, never synced, and removed by workspace purge',
  },
  workspace_suspensions: {
    class: 'install',
    origin: 'schema',
    idgen: 'natural',
    reason:
      "a workspace's suspensions by kind (POD-8490), set and lifted by the lifecycle in the global context; the lock reads their derived level from sync_feed. Install class because the service writes it about a workspace, not the workspace about itself, and no row is synced to a client app",
  },
  workspace_lifecycle_events: {
    class: 'install',
    origin: 'schema',
    idgen: 'random',
    reason:
      "a workspace's lifecycle history (POD-8490): provisioned, suspended, lifted, deletion and purge, written with the change it records and never purged, so it outlives the workspace; no row is synced to a client app",
  },
  install_vault_key: {
    class: 'install',
    origin: 'schema',
    idgen: 'singleton',
    reason:
      "the install's vault data key (POD-8454), wrapped by the outside key file: it seals the install's own secrets in server_secrets. One row per database; vault_key is a workspace's and stays workspace class",
  },
  schema_floor: {
    class: 'install',
    origin: 'schema',
    idgen: 'singleton',
    reason:
      "the database's schema floor (POD-8484): one row, raised only by a contract migration's own SQL; a build whose schema level is below it refuses to start. One per database, read at boot and by the migrator; never synced",
  },
  jobs: {
    class: 'install',
    origin: 'schema',
    idgen: 'natural',
    reason:
      "the fleet's background job queue (POD-7291): one row per (workspace, kind, key). Install class so a claim or a hold renewal never takes a workspace's write lock: it is written in the global context, and a schedule inside a workspace's transaction joins it. workspace_id names whose work a row is ('' for the installation's own) and the handler works through that workspace's own store; no row reaches a device or writes a change-log row",
  },
  maintenance_commands: workspace(
    'natural',
    'outside-effect occurrence receipts for worktree collection and connect scans; other jobs finish with their writes (POD-7293)',
  ),
  concertmaster_entries: workspace(
    'random',
    "one entry of a Concertmaster session's curated conversation (POD-7211); a session's entries stream to the devices that show it",
  ),
  memory_fact_evidence: workspace(
    'random',
    'one write that made or kept a fact of person memory (POD-7745): when, which session, said or inferred',
  ),
  memory_facts: workspace(
    'random',
    "one fact about a person, their shared memory or one bot's own (POD-7745); streams to its owner's devices only",
  ),
  message_reads: workspace('natural', 'per-reader receipts of workspace messages'),
  message_wake_cooldowns: workspace('natural', 'wake cooldowns of workspace sessions'),
  message_spawn_budgets: workspace('natural', 'spawn budgets of workspace issues, per day'),
  messages: workspace('random', 'workspace mail'),
  notices: workspace(
    'random',
    "one notice in one member's inbox (POD-6881); open ones stream to the recipient",
  ),
  meta: {
    class: 'install',
    origin: 'schema',
    idgen: 'natural',
    reason:
      'install keys only (INSTALL_META_KEYS: schema and upgrade marks, installation identity, update execution, fleet channel); its workspace keys moved to workspace_meta (POD-7013)',
    hard: true,
  },
  machine_setting_state: workspace(
    'natural',
    "a setting's delivery state on a machine: sent and acted-on revisions (POD-7689)",
  ),
  native_login_attempts: workspace(
    'natural',
    "a member's latest login in a harness's own directory, finished in any process; no secret (POD-8117)",
  ),
  native_login_opt_ins: workspace('natural', 'a member opting a harness login in'),
  native_login_transfers: workspace('natural', "a member's login transfers to a machine"),
  notification_facts: workspace('natural', 'notification dedupe of workspace facts'),
  offers: workspace('natural', 'one offer per workspace session'),
  operations: workspace(
    'random',
    'long-running operations a member starts on workspace machines; self-hosted server updates run as the one workspace local',
  ),
  pending_interactions: workspace('random', 'prompts of workspace sessions'),
  pending_uploads: workspace(
    'random',
    "a file picked in a member's composer, held until a send or create claims it into an issue (POD-7055); the server mints the id, and the bytes are one object in the workspace's blob store",
  ),
  pins: workspace('natural', "a member's pins"),
  podium_events: workspace(
    'autoinc',
    'the workspace event log; ids are synced entity ids and consumer cursors',
  ),
  queued_messages: workspace('random', 'queued input of workspace sessions'),
  machine_quota_readings: workspace(
    'natural',
    'the last quota reading reported by a machine, outside the client feed',
  ),
  quota_windows: workspace('natural', "a member's provider quota windows"),
  recap_watermarks: workspace('natural', "a reader's recap cursor on a session"),
  repo_draft_seq: workspace(
    'natural',
    'draft counter per repository; repo ids are shared across workspaces',
  ),
  repo_prefixes: workspace(
    'natural',
    'no owner today; UNIQUE(prefix) becomes per workspace, so two workspaces may both use POD',
  ),
  repos: workspace(
    'derived',
    'repositories on workspace machines; repo_id is a hash of the origin URL',
  ),
  runtime_event_checkpoints: workspace('natural', 'per session'),
  runtime_event_projection_cursors: workspace(
    'natural',
    'projector cursors over the workspace event log',
  ),
  server_secrets: {
    class: 'install',
    origin: 'schema',
    idgen: 'natural',
    reason:
      "install secrets only (INSTALL_SECRET_KEYS: installation key, update signing keys, identity signing secret), sealed under install_vault_key's data key but the public update key anchor (POD-8454); a workspace's own secrets moved to workspace_secrets (POD-7013)",
    hard: true,
  },
  session_agent_state: workspace('natural', "a session's saved agent state (POD-9448)"),
  session_context_use: workspace('natural', "a session's saved context measurement (POD-8046)"),
  chat_items: workspace(
    'natural',
    "a session's finished conversation items, keyed by session and item key (POD-9053)",
  ),
  chat_packs: workspace(
    'natural',
    "a quiet session's items moved to pack files, keyed by session and first seq (POD-9058)",
  ),
  chat_bodies: workspace(
    'natural',
    "a session's long tool outputs, stored whole apart from their items, keyed by session and SHA-256 (POD-9059)",
  ),
  session_activity: workspace('natural', "a session's saved terminal activity (POD-8050)"),
  session_drafts: workspace('natural', 'per session'),
  session_message_hops: workspace('natural', "the hop of a workspace session's current turn"),
  session_observation_checkpoints: workspace('natural', 'per session'),
  session_observation_rebinds: workspace('natural', 'per session'),
  session_user_state: workspace('natural', "a member's state of a session"),
  sessions: workspace('client', 'agent sessions; a client may choose the id'),
  settings_audit_events: workspace('autoinc', 'audit of workspace settings changes'),
  snoozes: workspace('natural', "a member's snoozes"),
  steward_state: workspace(
    'natural',
    'event-once marks, the event cursor and background ownership of the workspace event log',
  ),
  subscription_deliveries: workspace(
    'natural',
    'deliveries of workspace events; event_id is an integer surrogate',
  ),
  subscriptions: workspace('random', 'event subscriptions of workspace subscribers'),

  tab_order: workspace('natural', "a member's tab order"),
  transcript_costs: workspace('derived', 'cost of workspace transcripts'),
  upstream_outbox: workspace(
    'client',
    'mutations a workspace queued upstream; mutation ids come from clients',
  ),
  user_dock_shell: workspace('natural', "a member's dock"),
  user_layout: workspace('natural', "a member's layout"),
  user_preferences: workspace('natural', "a member's preferences"),

  users: workspace(
    'random',
    "the workspace's member rows; email unique per workspace, one member per account per workspace",
  ),
  vault_key: workspace(
    'singleton',
    "the workspace's vault data key, wrapped by the installation's outside key file: each workspace seals under its own data key",
  ),
  workflow_bindings: workspace('natural', 'workflow bound to a workspace target'),
  workflow_events: workspace('autoinc', 'workflow event log'),
  workflow_revisions: workspace('random', 'workflow versions'),
  workflow_run_steps: workspace('natural', 'workflow runs'),
  workflow_runs: workspace('random', 'workflow runs; one live run per subject'),
  workflows: workspace('random', 'workflows; names unique per scope per workspace'),

  // ---- identity package: packages/identity/src/schema/sqlite.ts (re-exported by the server schema) ----
  identity_user: identity('random', 'a person, across all workspaces', true),
  identity_account: identity('random', "a person's login method (password, OAuth); account level"),
  identity_session: identity('random', 'a sign-in session; account level'),
  identity_verification: identity('random', 'email verification; account level'),
  identity_one_time_code: identity('random', 'login codes; account level'),
  identity_membership: identity('natural', 'already keyed (workspace_id, member_id)'),
  identity_membership_event: identity('natural', 'already keyed (workspace_id, version)'),
  identity_workspace_revision: identity('natural', 'already keyed by workspace_id'),
  identity_invitation: identity(
    'random',
    'already carries workspace_id; the token hash is globally unique by construction',
  ),

  // ---- sync package: packages/sync/src/adapters/sqlite/schema.ts ----
  changes: workspace(
    'natural',
    'the change log; already keyed (tenant_id, seq); tenant_id is renamed workspace_id',
  ),
  sync_feed: workspace(
    'natural',
    "the workspace's feed head and floor; already keyed by tenant_id; it is also the workspace's provisioning row (contract C4) and names the process that has it live, with its owner number (POD-8469)",
  ),
  sync_kind: workspace('natural', 'kind generations; already keyed (tenant_id, kind)'),
  sync_access_moves: workspace(
    'natural',
    "each human's last access move in the workspace's feed, keyed (workspace_id, human_id)",
  ),
  applied_mutations: workspace(
    'client',
    'the mutation dedupe ledger; mutation ids come from clients, so a global key would let one workspace mark another workspace mutation as applied',
    true,
  ),
  sync_capture: {
    class: 'transient',
    origin: 'schema',
    idgen: 'random',
    reason:
      'captured keys of the open write transaction, drained before commit; the keys carry workspace_id',
  },
  sync_capture_guard: {
    class: 'transient',
    origin: 'schema',
    idgen: 'singleton',
    reason: 'always empty; the deferred foreign key that refuses a commit with undrained capture',
  },

  // ---- pre-upgrade shapes the boot identity import reads: migrations/identity-import-schema.ts ----
  // LEGACY(remove-after: 2027-06): import sources of the boot identity import; remove with identity-import-schema.ts.
  member_invites: {
    class: 'install',
    origin: 'legacy',
    idgen: 'random',
    reason:
      'pre-upgrade invitations, read once by the boot identity import of the one workspace local; no workspace reads it afterwards',
    mayBeAbsent:
      'dropped by the deferred identity-import-retirement migration once the import has run',
  },
  user_credentials: {
    class: 'install',
    origin: 'legacy',
    idgen: 'natural',
    reason:
      'pre-upgrade password hashes, read once by the boot identity import of the one workspace local; no workspace reads it afterwards',
    mayBeAbsent:
      'dropped by the deferred identity-import-retirement migration once the import has run',
  },

  // ---- created at boot by the store while search is on (store/conversations, PDM-25) ----
  conversations_fts: {
    class: 'derived',
    origin: 'runtime',
    idgen: 'natural',
    fts5: true,
    reason: 'FTS5 over conversations (external content, rowid); scoped by joining conversations',
  },
  transcript_fts: {
    class: 'derived',
    origin: 'runtime',
    idgen: 'natural',
    fts5: true,
    reason: 'FTS5 over transcript items; scoped through transcript_fts_keys',
  },
  memory_facts_search: {
    class: 'derived',
    origin: 'runtime',
    idgen: 'natural',
    fts5: true,
    reason:
      'FTS5 over person memory facts (external content, rowid), made at boot (POD-7745); scoped by joining memory_facts',
  },
  transcript_fts_keys: {
    class: 'workspace',
    origin: 'runtime',
    idgen: 'natural',
    reason:
      'segment of each FTS row; carries workspace_id so a search joins it with the workspace predicate',
  },

  // ---- engine bookkeeping ----
  __drizzle_migrations: {
    class: 'install',
    origin: 'engine',
    idgen: 'autoinc',
    reason: 'the migration ledger',
  },
  schema_version: {
    class: 'install',
    origin: 'engine',
    idgen: 'singleton',
    reason: "the legacy runner's ledger on pre-drizzle databases",
    mayBeAbsent: 'only a database first created by the pre-drizzle runner has it',
  },
  sqlite_sequence: {
    class: 'transient',
    origin: 'engine',
    idgen: 'natural',
    reason: 'SQLite AUTOINCREMENT state',
  },
  sqlite_stat1: {
    class: 'transient',
    origin: 'engine',
    idgen: 'natural',
    reason: 'planner statistics',
    mayBeAbsent: 'written by the first ANALYZE, which the store runs on the exclusive lane',
  },

  // ---- the workspace halves of meta and server_secrets (POD-7013) ----
  workspace_meta: workspace(
    'natural',
    'the workspace keys of meta (WORKSPACE_META_KEYS): settings, model catalogs, membership version, sign-in carry-over, retired solo member, its own upgrade receipts; keyed (workspace_id, key)',
  ),
  workspace_secrets: workspace(
    'natural',
    "a workspace's own secrets (WORKSPACE_SECRET_KEYS): the settings secrets, the settings fingerprint key, native login transfers; keyed (workspace_id, key)",
  ),
} as const satisfies Record<string, ManifestEntry>

type Manifest = typeof TABLE_MANIFEST

/** Every table name the manifest classifies (SQL names). */
export type TableName = keyof Manifest

type NamesOf<C extends TableClass> = {
  [K in TableName]: Manifest[K]['class'] extends C ? K : never
}[TableName]

/** Tables whose every row belongs to one workspace, planned tables included. */
export type WorkspaceTableName = NamesOf<'workspace'>
/** Tables that are one per database; the only tables a global context may name. */
export type InstallTableName = NamesOf<'install'>

const namesOf = <C extends TableClass>(cls: C): ReadonlySet<NamesOf<C>> =>
  new Set(
    (Object.keys(TABLE_MANIFEST) as TableName[]).filter(
      (name): name is NamesOf<C> => TABLE_MANIFEST[name].class === cls,
    ),
  )

export const WORKSPACE_TABLES: ReadonlySet<WorkspaceTableName> = namesOf('workspace')
export const INSTALL_TABLES: ReadonlySet<InstallTableName> = namesOf('install')

/**
 * The schema export of each install table a current Drizzle schema declares (the legacy
 * import shapes are not part of the binding's tables), so `GlobalTables`
 * (task A1) can be typed as `Pick<Tables, InstallTableExport>`. The manifest test holds this
 * map to the schemas in both directions.
 */
export const INSTALL_TABLE_EXPORTS = {
  counted_limits: 'countedLimits',
  workspace_usage: 'workspaceUsage',
  workspace_upload_charges: 'workspaceUploadCharges',
  meta: 'meta',
  server_secrets: 'serverSecrets',
  jobs: 'jobs',
  member_window_presence: 'memberWindowPresence',
  workspace_state: 'workspaceState',
  workspace_suspensions: 'workspaceSuspensions',
  workspace_lifecycle_events: 'workspaceLifecycleEvents',
  schema_floor: 'schemaFloor',
  install_vault_key: 'installVaultKey',
} as const satisfies Partial<Record<InstallTableName, string>>
export type InstallTableExport = (typeof INSTALL_TABLE_EXPORTS)[keyof typeof INSTALL_TABLE_EXPORTS]

/** The suffixes SQLite gives an FTS5 table's shadow tables. */
const FTS5_SHADOW = /^(.+)_(data|idx|content|docsize|config)$/

/**
 * The entry for a table name as it appears in `sqlite_master`. An FTS5 shadow table resolves
 * to its virtual table's entry; anything else must be listed by name.
 */
export function classifyTable(name: string): ManifestEntry | undefined {
  const own = (TABLE_MANIFEST as Record<string, ManifestEntry>)[name]
  if (own !== undefined) return own
  const shadow = FTS5_SHADOW.exec(name)
  if (shadow === null) return undefined
  const parent = (TABLE_MANIFEST as Record<string, ManifestEntry>)[shadow[1] as string]
  return parent?.fts5 ? parent : undefined
}

/**
 * The files that hold global repositories (repositories over install tables only, built with
 * the global context) or a workspace repository that also reaches install keys (the install
 * halves of `meta` and `server_secrets`, POD-7013). They are the only files that may define a
 * query with `preparedGlobal`
 * (the source guard, `workspace-scope-guard.test.ts`, POD-7014). A file a task has not created
 * yet carries that task in `plannedBy`; the guard fails once the file exists and the field is
 * still set.
 */
export const GLOBAL_REPOSITORY_FILES: ReadonlyMap<
  string,
  { readonly reason: string; readonly plannedBy?: string }
> = new Map([
  [
    'apps/server/src/store/workspace-package.ts',
    {
      reason:
        "the workspace package's id reservation (POD-9039): a block of the engine's global sequence of an auto-numbered table",
    },
  ],
  [
    'apps/server/src/store/database.ts',
    {
      reason:
        "the store database's own statements (POD-7010): each workspace's provisioning insert",
    },
  ],
  [
    'apps/server/src/store/settings.ts',
    {
      reason:
        "a workspace's settings repository; the identity links receipt it records is an install key of meta, read by the migrator (POD-7013)",
    },
  ],
  [
    'apps/server/src/store/issues.ts',
    {
      reason:
        "a workspace's issues repository; the legacy worktree backfill's receipt is an install key of meta (legacy_worktree_machine_ids_v1)",
    },
  ],
  [
    'apps/server/src/store/machine-record-context.ts',
    {
      reason:
        "a workspace's machine record context; the server move availability it reads and records is an install key of meta (POD-7019); the fleet channel and update execution are the workspace's (POD-8192)",
    },
  ],
  [
    'apps/server/src/store/identity-upgrade.ts',
    {
      reason:
        'the boot identity import of the one workspace local; the pre-upgrade password and invitation tables it reads are install tables (POD-7019)',
    },
  ],
  [
    'apps/server/src/store/member-window-presence.ts',
    {
      reason:
        'window visibility leases use the global handle so renewing a device takes no workspace write lock; every operation binds its workspace and member (POD-7342)',
    },
  ],
  [
    'apps/server/src/store/jobs.ts',
    {
      reason:
        "the background job queue (POD-7291): jobs is an install table written in the global context, so a claim or a hold renewal takes no workspace's write lock",
    },
  ],
  [
    'apps/server/src/store/lifecycle-health-reads.ts',
    {
      reason:
        'on-request operator aggregates over the install lifecycle and job tables (POD-8533); no workspace content is read',
    },
  ],
  [
    'apps/server/src/store/workspace-lifecycle.ts',
    {
      reason:
        "the workspace lifecycle's statements (POD-8490): workspace_state, workspace_suspensions and workspace_lifecycle_events are install tables written in the global context; the derived sync_feed.suspended_level is a workspace definition run inside the workspace's system write",
    },
  ],
  [
    'apps/server/src/store/workspace-usage.ts',
    {
      reason:
        'workspace usage readings and upload reservations (POD-8505): workspace_usage is install data written in the global context, with every statement binding the workspace id',
    },
  ],
  [
    'apps/server/src/store/upload-charges.ts',
    {
      reason:
        'per-object charge ownership (POD-8979): every install-owned ledger statement binds one workspace, and mutations share its global usage row lock or a guarded measurement checkpoint',
    },
  ],
  [
    'apps/server/src/store/workspace-purge.ts',
    {
      reason:
        "the workspace purge (POD-8495): a deleted workspace's rows of the install tables jobs, member_window_presence and workspace_usage, each statement binding the workspace id; its workspace tables go through the workspace's own handle",
    },
  ],
  [
    'apps/server/src/store/server-secrets.ts',
    {
      reason:
        "a workspace's secrets repository; the installation key and the identity signing secret it serves are the install's, in server_secrets and meta (POD-7013)",
    },
  ],
])

// ---------------------------------------------------------------------------
// The keys of meta and server_secrets (POD-6959 design 2.1, POD-7013)
// ---------------------------------------------------------------------------

/**
 * One key of a key/value table: by its exact name, or every key that starts with a prefix
 * (a key family such as `model_catalog:<machine>`).
 */
export type KeyPattern = { readonly key: string } | { readonly prefix: string }

/** Whether `key` is one of `patterns`. */
export function keyIn(patterns: readonly KeyPattern[], key: string): boolean {
  return patterns.some((p) => ('key' in p ? p.key === key : key.startsWith(p.prefix)))
}

/**
 * THE INSTALL KEYS OF `meta`: what the installation is, its schema and upgrade marks, the
 * fleet-wide update state. One per database; read and written through global definitions or by
 * the migrator and the boot imports. `store/workspace-manifest.test.ts` holds a migrated and
 * booted database's `meta` to this list.
 */
export const INSTALL_META_KEYS: readonly KeyPattern[] = [
  // The legacy runner's version row, on a database the pre-drizzle runner created.
  { key: 'schema_version' },
  // The installation identity's public half (installation-identity.ts).
  { key: 'installation_identity' },
  // Whether this server can move (machine-record-context.ts): the installation's.
  { key: 'machines.server-move.v1' },
  // Read by the migrator before any repository exists (migrations/index.ts).
  { key: 'identity.legacyLinksImported' },
  // The one-time boot imports and upgrade marks.
  { key: 'repo-identity-upgrade' },
  { key: 'installation_identity_import_v1' },
  { key: 'settings_config_import_v1' },
  { key: 'secret_fingerprint_import_v1' },
  { key: 'update_signing_key_imported_v1' },
  { key: 'enrollment_ledger_imported' },
  { key: 'legacy_worktree_machine_ids_v1' },
  // A server move to a machine applied a package's installation section to this database
  // (POD-9043, modules/workspace-package/installation.ts): the package's digest.
  { key: 'server_move_installation_v1' },
  // LEGACY(remove-after: 2027-05): moves keys stored before the vault into it; removing it ends direct upgrades from versions before 2026-11 and drops the accounts table
  // The destruction of the old plaintext keys: its state and the snapshots it scrubbed
  // (store/legacy-plaintext.ts), about the database file, not a workspace's rows.
  { key: 'legacy-plaintext' },
  { key: 'legacy-plaintext:snapshots' },
  { key: 'legacy-plaintext:compacted-at' },
]

/**
 * THE WORKSPACE KEYS OF `meta`, now in `workspace_meta`. The migration
 * `20261118101227_workspace-meta-split` moved these to the workspace `local`; its SQL
 * spells the same list, and `migrations/workspace-meta-split.test.ts` ties the two together.
 * The two update keys at the end were install keys at the split and moved later, by their own
 * migration (POD-8192, `migrations/workspace-update-keys.test.ts`).
 */
export const WORKSPACE_META_KEYS: readonly KeyPattern[] = [
  // The instance-preferences blob (settings.ts).
  { key: 'settings' },
  // The live model catalog per machine, and the unkeyed shape before the split.
  { key: 'model_catalog' },
  { prefix: 'model_catalog:' },
  // The hosted membership cursor (identity/server-identity.ts).
  { key: 'identity.appliedMembershipVersion' },
  // The end of the sign-in carry-over period (sign-in-carry-over.ts).
  { key: 'signInCarryOver.endsAt' },
  // The member the solo era's rows were given, and the receipt cutoff that goes with it.
  { key: 'retired_solo_member_id' },
  { key: 'legacy_mutation_receipt_cutoff' },
  // Setup enrollment receipts, committed with the workspace's machine row.
  { prefix: 'setup_enrollment:' },
  // The setup completion receipt (POD-7118: dev/mw wrote it to meta first).
  { key: 'setup_finished' },
  // Receipts of data migrations over the workspace's own rows.
  { prefix: 'data_migration:' },
  // The retired hub replica blobs (POD-309): inert, but the workspace's data.
  { key: 'upstream_sync_cursor' },
  { key: 'upstream_sessions' },
  { key: 'upstream_conversations' },
  { key: 'upstream_issues' },
  // A workspace's update checkpoint and the last resolution of its fleet channel
  // (store/update-recovery.ts, machine-record-context.ts): its own machines (POD-8192).
  { key: 'updates.execution.v1' },
  // Immutable hosted deployment grants, one per machine and publication.
  { prefix: 'updates.hosted-grant.v1:' },
  { key: 'machines.fleet-channel.v1' },
  // An import's progress row (POD-9039, modules/workspace-package/importer.ts), gone once it ends.
  { key: 'workspace_import.v1' },
]

/** THE INSTALL SECRETS of `server_secrets`; held to a migrated and booted database as `meta`. */
export const INSTALL_SECRET_KEYS: readonly KeyPattern[] = [
  { key: 'installation.privateKey' },
  { key: 'updates.signingKey' },
  { key: 'updates.signingKeyAnchor' },
  { key: 'identity.signingSecret' },
]

/** THE WORKSPACE SECRETS, now in `workspace_secrets`; moved as {@link WORKSPACE_META_KEYS}. */
export const WORKSPACE_SECRET_KEYS: readonly KeyPattern[] = [
  // The settings secrets: the whole SERVER_SECRET_KEYS vocabulary.
  { key: 'apiKeys.openrouter' },
  { key: 'apiKeys.anthropic' },
  { key: 'apiKeys.openai' },
  { key: 'integrations.linearApiKey' },
  // The MAC key of secret fingerprints (fingerprint-key-import.ts).
  { key: 'settings.fingerprintKey' },
  // The key of session tool tokens (POD-7776).
  { key: 'sessionTools.tokenKey' },
  // The key of machine upload tokens (POD-9060).
  { key: 'machineUploads.tokenKey' },
  // A member's native login snapshot while it moves to a machine.
  { prefix: 'native-login-transfer:' },
]
