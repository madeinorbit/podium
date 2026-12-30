/**
 * WHAT A WORKSPACE PACKAGE CARRIES, TABLE BY TABLE (POD-9039; docs/design/workspace-package.md).
 *
 * Every table of class `workspace` in `store/workspace-manifest.ts` has one rule here, and every
 * table of class `identity` one too. `tables.test.ts` holds both lists to the manifest in both
 * directions: a workspace table with no rule, or a rule for a table the manifest no longer has,
 * fails it. `install`, `transient` and `derived` tables are never exported, and neither is a
 * table of origin `legacy`; a table the manifest marks `planned` or `workspaceColumnPending` is
 * an error to meet, not a skip ({@link exportedTables}).
 *
 * The column plan of a table (its columns, in order, each with how it is carried) comes from the
 * Postgres twin of the table (`store/workspace-package.ts`, `tablePlan`).
 */

import { ENVELOPE_PREFIX } from '@podium/runtime/vault-envelope'
import { CHAT_COPY_PROGRESS_KEY } from '../../store/chat-items'
import {
  type ManifestEntry,
  TABLE_MANIFEST,
  type TableName,
  type WorkspaceTableName,
} from '../../store/workspace-manifest'
import { IMPORT_STATE_KEY, MOVE_ROTATION_KEY } from '../../store/workspace-package'
import { purgeList } from '../../store/workspace-purge'

/** Why a table of the workspace is, or is not, in the package. */
export type ExportRule =
  /** Every row of the workspace travels. */
  | { readonly kind: 'rows' }
  /** The importer makes its own: the change log and feed of the new home (ADR 13). */
  | { readonly kind: 'feed'; readonly reason: string }
  /** Handed over beside the package, never in it. */
  | { readonly kind: 'handed'; readonly reason: string }
  /** State of the source's running processes, meaningless on another server. */
  | { readonly kind: 'live'; readonly reason: string }
  /** Derived from other rows; the importer or the indexer rebuilds it. */
  | { readonly kind: 'rebuilt'; readonly reason: string }

const ROWS = { kind: 'rows' } as const

/** THE RULE OF EVERY WORKSPACE TABLE. Typed complete: a new workspace table does not compile. */
export const EXPORT_RULES: Readonly<Record<WorkspaceTableName, ExportRule>> = {
  account_machine_sends: ROWS,
  accounts: ROWS,
  agent_profiles: ROWS,
  applied_mutations: ROWS,
  approval_requests: ROWS,
  artifact_uploads: ROWS,
  assistant_connections: ROWS,
  automation_runs: ROWS,
  automations: ROWS,
  blob_deletions: ROWS,
  carried_sign_ins: ROWS,
  changes: {
    kind: 'feed',
    reason:
      'the change log of the source feed; the import starts a new feed with an empty log, so every client app loads from the start',
  },
  // Long tool outputs' rows (POD-9059): their parts travel as class `chat-body`.
  chat_bodies: ROWS,
  // The conversation items themselves (POD-9053): the source of truth, not a cache.
  chat_items: ROWS,
  // The pack rows of quiet sessions (POD-9058): their files travel as class `chat-pack`.
  chat_packs: ROWS,
  chatgpt_sign_in_attempts: ROWS,
  checkout_lost: ROWS,
  checkout_reach: ROWS,
  checkouts: ROWS,
  client_sessions: ROWS,
  cloud_machines: ROWS,
  concertmaster_entries: ROWS,
  conversation_identities: ROWS,
  conversation_segment_incarnations: ROWS,
  conversation_segments: ROWS,
  conversations: ROWS,
  credential_machines: ROWS,
  credential_placements: ROWS,
  credential_secrets: ROWS,
  credential_sign_in_attempts: ROWS,
  credentials: ROWS,
  effects: ROWS,
  git_ref_tips: ROWS,
  git_watch_lists: ROWS,
  grant_audiences: ROWS,
  grants: ROWS,
  issue_comments: ROWS,
  issue_deps: ROWS,
  issue_git_states: ROWS,
  issue_labels: ROWS,
  issue_message_user_state: ROWS,
  issue_messages: ROWS,
  issue_panel_artifacts: ROWS,
  issue_panel_deferred: ROWS,
  issue_panel_states: ROWS,
  issue_panel_todos: ROWS,
  issue_ref_letters: ROWS,
  issue_text_revisions: ROWS,
  issue_user_state: ROWS,
  issues: ROWS,
  labels: ROWS,
  lock_waiters: ROWS,
  locks: ROWS,
  machine_command_files: ROWS,
  machine_command_heads: ROWS,
  machine_commands: ROWS,
  machine_links: {
    kind: 'live',
    reason:
      "which process of the SOURCE server holds each machine's link; on the new home no process holds one until the machine connects there",
  },
  machine_moves: ROWS,
  agent_branches: ROWS,
  sandbox_saves: ROWS,
  machine_nudges: ROWS,
  machine_pairing_codes: ROWS,
  machine_quota_readings: ROWS,
  machine_report_heads: ROWS,
  machine_report_values: ROWS,
  machine_reports_parked: ROWS,
  machine_setting_state: ROWS,
  machines: ROWS,
  maintenance_commands: ROWS,
  memory_fact_evidence: ROWS,
  memory_facts: ROWS,
  message_reads: ROWS,
  message_spawn_budgets: ROWS,
  message_wake_cooldowns: ROWS,
  messages: ROWS,
  native_login_attempts: ROWS,
  native_login_opt_ins: ROWS,
  native_login_transfers: ROWS,
  notices: ROWS,
  notification_facts: ROWS,
  offers: ROWS,
  operations: ROWS,
  pending_interactions: ROWS,
  pending_uploads: ROWS,
  pins: ROWS,
  podium_events: ROWS,
  queued_messages: ROWS,
  quota_windows: ROWS,
  recap_watermarks: ROWS,
  repo_draft_seq: ROWS,
  repo_prefixes: ROWS,
  repos: ROWS,
  runtime_event_checkpoints: ROWS,
  runtime_event_projection_cursors: ROWS,
  session_activity: ROWS,
  session_agent_state: ROWS,
  session_context_use: ROWS,
  session_drafts: ROWS,
  session_message_hops: ROWS,
  session_observation_checkpoints: ROWS,
  session_observation_rebinds: ROWS,
  session_parking_facts: ROWS,
  session_tool_tokens: ROWS,
  session_user_state: ROWS,
  sessions: ROWS,
  settings_audit_events: ROWS,
  snoozes: ROWS,
  steward_state: ROWS,
  subscription_deliveries: ROWS,
  subscriptions: ROWS,
  sync_access_moves: {
    kind: 'feed',
    reason:
      "each person's last access move at a position of the source feed; positions of the old feed mean nothing in the new one",
  },
  sync_feed: {
    kind: 'feed',
    reason:
      "the source feed's identity, head and floor and its live holder; the import provisions the workspace with a new feed identity",
  },
  sync_kind: {
    kind: 'feed',
    reason:
      'kind generations of the source feed; a new feed starts every kind afresh and client apps load from the start',
  },
  tab_order: ROWS,
  transcript_costs: ROWS,
  transcript_fts_keys: {
    kind: 'rebuilt',
    reason:
      'keys of the SQLite transcript search rows; the transcript indexer rebuilds search from the imported transcript files (conversation_segments.indexed_bytes is reset to 0)',
  },
  upstream_outbox: ROWS,
  user_dock_shell: ROWS,
  user_layout: ROWS,
  user_preferences: ROWS,
  users: ROWS,
  vault_key: {
    kind: 'handed',
    reason:
      "the workspace's vault data key, wrapped by the SOURCE installation's outside key; the move hands the data key over separately and the importer wraps it with the target's key (the package carries only its check value)",
  },
  workflow_bindings: ROWS,
  workflow_events: ROWS,
  workflow_revisions: ROWS,
  workflow_run_steps: ROWS,
  workflow_runs: ROWS,
  workflows: ROWS,
  workspace_meta: ROWS,
  workspace_secrets: ROWS,
}

type IdentityTableName = {
  [K in TableName]: (typeof TABLE_MANIFEST)[K]['class'] extends 'identity' ? K : never
}[TableName]

/** What an identity table holds of a workspace. */
export type IdentityRule =
  | { readonly kind: 'rows'; readonly reason: string }
  | { readonly kind: 'stays'; readonly reason: string }

/** THE RULE OF EVERY IDENTITY TABLE: which rows are the workspace's, which a person's login. */
export const IDENTITY_RULES: Readonly<Record<IdentityTableName, IdentityRule>> = {
  identity_membership: {
    kind: 'rows',
    reason:
      "who the workspace's members are (member id, role, status); the account a membership names is bound on import ({@link AccountBinding})",
  },
  identity_membership_event: {
    kind: 'rows',
    reason: "the workspace's ordered membership history; historical account ids are kept as text",
  },
  identity_workspace_revision: {
    kind: 'rows',
    reason: "the workspace's membership revision counter, one row",
  },
  identity_invitation: {
    kind: 'rows',
    reason: 'pending invitations of the workspace, as token hashes; expired ones expire as before',
  },
  identity_user: {
    kind: 'stays',
    reason: 'a person across all workspaces: their login is the platform’s, not the workspace’s',
  },
  identity_account: { kind: 'stays', reason: "a person's login method (password, OAuth)" },
  identity_session: { kind: 'stays', reason: "a person's sign-in sessions (cookies)" },
  identity_verification: { kind: 'stays', reason: 'e-mail verification of a person' },
  identity_one_time_code: { kind: 'stays', reason: 'login codes of a person' },
  rate_limit: { kind: 'stays', reason: 'request budgets of the source server' },
}

/**
 * AUTO-NUMBERED IDS (manifest `idgen: autoinc`): global numbers of the database, unique per
 * table across every workspace. Imported into a database that holds other workspaces, the
 * package's numbers would collide, so the importer reserves a block of numbers on the target for
 * each such table and shifts every id, and every column that names one, by the block's offset.
 */
export const AUTOINC_TABLES = [
  'issue_text_revisions',
  'labels',
  'lock_waiters',
  'podium_events',
  'settings_audit_events',
  'workflow_events',
] as const satisfies readonly WorkspaceTableName[]
export type AutoincTable = (typeof AUTOINC_TABLES)[number]

/** A column that holds an auto-numbered id of `of`, shifted with it. */
export interface AutoincReference {
  readonly table: WorkspaceTableName
  readonly column: string
  readonly of: AutoincTable
  /** Only rows whose column `key` equals the value: a key/value table holding a cursor. */
  readonly where?: { readonly column: string; readonly equals: string }
}

export const AUTOINC_REFERENCES: readonly AutoincReference[] = [
  { table: 'issue_labels', column: 'label_id', of: 'labels' },
  { table: 'issue_text_revisions', column: 'restored_from', of: 'issue_text_revisions' },
  { table: 'subscription_deliveries', column: 'event_id', of: 'podium_events' },
  { table: 'runtime_event_projection_cursors', column: 'last_event_id', of: 'podium_events' },
  // The steward's cursor (`STEWARD_CURSOR_KEY` in steward.ts): the last event id it consumed.
  {
    table: 'steward_state',
    column: 'value',
    of: 'podium_events',
    where: { column: 'key', equals: 'cursor' },
  },
]

/**
 * DERIVED COLUMNS the import resets, with the value it writes: the transcript search index is
 * rebuilt from the imported transcript files by the indexer, which starts from this cursor. A
 * reset column is carried in the package as the source has it; the importer writes, and verifies,
 * the reset value.
 */
export const RESET_COLUMNS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  conversation_segments: { indexed_bytes: 0 },
}

/**
 * NO SECRET IN PLAIN TEXT TRAVELS. The workspace's secrets are sealed under its vault data key
 * (which does not travel) or stored as hashes; a row still holding a value in plain text (one
 * written before the vault sealed it) is refused by the exporter, naming the row and what seals
 * it, never the value.
 */
export const PLAINTEXT_CHECKS: Readonly<
  Record<string, (row: Readonly<Record<string, unknown>>) => string | undefined>
> = {
  workspace_secrets: (row) =>
    typeof row.value === 'string' && row.value.startsWith(ENVELOPE_PREFIX)
      ? undefined
      : `the workspace secret '${String(row.key)}' is stored in plain text; the job secrets.seal seals it (or the boot sweep removes an old login transfer) before an export`,
  accounts: (row) =>
    row.credential === ''
      ? undefined
      : `the account ${String(row.id)} still holds a key in plain text; the server moves it into the vault on its next start`,
}

/**
 * Rows of an exported table the package leaves out: the importer's own progress row, the
 * cursor of the copy into `chat_items` (POD-9054), whose event ids are the source's, and the
 * update key rotation of an earlier move in (POD-9045), which names this server's key.
 */
export function leftOut(table: string, row: Readonly<Record<string, unknown>>): boolean {
  return (
    table === 'workspace_meta' &&
    (row.key === IMPORT_STATE_KEY ||
      row.key === CHAT_COPY_PROGRESS_KEY ||
      row.key === MOVE_ROTATION_KEY)
  )
}

/** A manifest entry the exporter must never meet (planned, or without its workspace column). */
export function unexportable(entry: ManifestEntry): string | undefined {
  if (entry.origin === 'planned') return 'a planned table the schema does not hold yet'
  if (entry.workspaceColumnPending !== undefined) return 'a table whose workspace column is pending'
  return undefined
}

/**
 * THE TABLES A PACKAGE CARRIES, in the order the importer writes them: parents before children,
 * the purge's order backwards (`store/workspace-purge.ts` holds that order to every foreign key).
 * Throws on a table the manifest marks planned or pending among them.
 */
export function exportedTables(
  manifest: Readonly<Record<string, ManifestEntry>> = TABLE_MANIFEST,
): readonly string[] {
  const out: string[] = []
  // purgeList leaves planned tables out; a planned table with a rows rule is an error here.
  for (const [name, entry] of Object.entries(manifest)) {
    const rule = (EXPORT_RULES as Record<string, ExportRule | undefined>)[name]
    const why = unexportable(entry)
    if (entry.class === 'workspace' && rule?.kind === 'rows' && why !== undefined) {
      throw new Error(`workspace package: ${name} is ${why}`)
    }
  }
  for (const name of [...purgeList(manifest)].reverse()) {
    const entry = manifest[name]
    if (entry === undefined) continue
    const rule =
      entry.class === 'workspace'
        ? (EXPORT_RULES as Record<string, ExportRule | undefined>)[name]
        : entry.class === 'identity'
          ? (IDENTITY_RULES as Record<string, IdentityRule | undefined>)[name]
          : undefined
    if (rule === undefined) {
      throw new Error(`workspace package: the table ${name} has no export rule (tables.ts)`)
    }
    if (rule.kind !== 'rows') continue
    const why = unexportable(entry)
    if (why !== undefined) throw new Error(`workspace package: ${name} is ${why}`)
    out.push(name)
  }
  return out
}

/** The gaps between the rules and the manifest, both ways; empty when they agree. */
export function exportRuleGaps(
  manifest: Readonly<Record<string, ManifestEntry>> = TABLE_MANIFEST,
): string[] {
  const gaps: string[] = []
  const rules = EXPORT_RULES as Record<string, ExportRule | undefined>
  const identity = IDENTITY_RULES as Record<string, IdentityRule | undefined>
  for (const [name, entry] of Object.entries(manifest)) {
    if (entry.class === 'workspace' && rules[name] === undefined) {
      gaps.push(`${name}: a workspace table with no export rule`)
    }
    if (entry.class === 'identity' && identity[name] === undefined) {
      gaps.push(`${name}: an identity table with no export rule`)
    }
  }
  for (const name of Object.keys(rules)) {
    if (manifest[name]?.class !== 'workspace') {
      gaps.push(`${name}: an export rule for a table the manifest does not class workspace`)
    }
  }
  for (const name of Object.keys(identity)) {
    if (manifest[name]?.class !== 'identity') {
      gaps.push(`${name}: an identity rule for a table the manifest does not class identity`)
    }
  }
  return gaps
}

// ---------------------------------------------------------------------------------------------
// The installation section (POD-9043)
// ---------------------------------------------------------------------------------------------

type InstallTableName = {
  [K in TableName]: (typeof TABLE_MANIFEST)[K]['class'] extends 'install' ? K : never
}[TableName]

/**
 * What an identity or install table gives a SERVER MOVE TO A MACHINE beyond the workspace. The
 * hosted service keeps people and the installation in its platform, so only the machine target
 * accepts a section; every other import refuses a package that carries one.
 */
export type InstallationRule =
  /** Its rows travel in the installation section; `keys` limits a key/value table's rows. */
  | {
      readonly kind: 'section'
      readonly reason: string
      /** For `meta` and `server_secrets`: the keys the section carries (and, at the target, owns). */
      readonly keys?: readonly string[]
      /** Columns holding a secret in plain text: sealed under the install vault's key for the trip. */
      readonly sealed?: readonly string[]
      /** Keys whose value must already be sealed at the source (an install vault envelope). */
      readonly mustBeSealed?: readonly string[]
    }
  /** The workspace package carries its rows already (an identity `rows` table). */
  | { readonly kind: 'workspace'; readonly reason: string }
  /** Handed over beside the package, never in it. */
  | { readonly kind: 'handed'; readonly reason: string }
  /** The target makes its own, or it is bookkeeping of the source's database or processes. */
  | { readonly kind: 'stays'; readonly reason: string }

const SEALED_INSTALL_SECRETS = [
  'installation.privateKey',
  'updates.signingKey',
  'identity.signingSecret',
] as const

/**
 * THE INSTALLATION RULE OF EVERY IDENTITY AND INSTALL TABLE. Typed complete: a new table of
 * either class does not compile until it is decided here (and in docs/design/workspace-package.md).
 */
export const INSTALLATION_RULES: Readonly<
  Record<IdentityTableName | InstallTableName, InstallationRule>
> = {
  // ---- identity ----
  identity_user: {
    kind: 'section',
    reason:
      'the people who sign in to this installation; their memberships (workspace rows) name them',
  },
  identity_account: {
    kind: 'section',
    reason:
      "each person's login methods: the password hash, so every person signs in with their old password; an OAuth link's tokens are sealed for the trip",
    sealed: ['access_token', 'refresh_token', 'id_token'],
  },
  identity_session: {
    kind: 'section',
    reason:
      "the client apps' sign-ins (token hashes only), so a signed-in client app stays signed in after the move",
  },
  identity_verification: {
    kind: 'stays',
    reason:
      'short-lived e-mail verification links whose value is the live token; one pending during the move is asked for again',
  },
  identity_one_time_code: {
    kind: 'section',
    reason:
      "the one-time codes, by hash only: among them the relocation claims the source mints for each connected browser just before the fence, with which the browser signs in at the new server's address (a cookie of the old address is not sent to the new one); a pending login code carries over with them",
  },
  rate_limit: {
    kind: 'stays',
    reason: "request budgets of the source server's endpoints; the target counts its own",
  },
  identity_membership: {
    kind: 'workspace',
    reason: "the workspace's memberships: rows of the workspace package",
  },
  identity_membership_event: {
    kind: 'workspace',
    reason: "the workspace's membership history: rows of the workspace package",
  },
  identity_workspace_revision: {
    kind: 'workspace',
    reason: "the workspace's membership revision: rows of the workspace package",
  },
  identity_invitation: {
    kind: 'workspace',
    reason: "the workspace's pending invitations: rows of the workspace package",
  },
  // ---- install ----
  meta: {
    kind: 'section',
    reason:
      "the Connect identity's public half (`installation_identity`, its generation advanced by one on the target so Connect tells the old server from the new); every other install key is a mark of the source database's own upgrades and boot imports, which the target's fresh database sets for itself",
    keys: ['installation_identity'],
  },
  server_secrets: {
    kind: 'section',
    reason:
      "the installation's own secrets and settings: the Connect identity's private key, the update signing key and its public anchor (so update checks of the new server verify with the same key), the identity signing secret (so a client app's sign-in cookie stays valid), and the Linear integration's API key; every value sealed for the trip under the install vault's key, which is handed over (the three the install vault already seals are sealed twice and opened once at the target)",
    keys: [...SEALED_INSTALL_SECRETS, 'updates.signingKeyAnchor', 'integrations.linearApiKey'],
    mustBeSealed: SEALED_INSTALL_SECRETS,
    sealed: ['value'],
  },
  install_vault_key: {
    kind: 'handed',
    reason:
      "the install vault's data key, wrapped by the SOURCE's outside key: it is handed over beside the package (the section carries its check value) and the target wraps it with its own outside key",
  },
  counted_limits: {
    kind: 'stays',
    reason: "account and pairing budgets of the source's processes; the target counts its own",
  },
  member_window_presence: {
    kind: 'stays',
    reason: "window leases of client apps connected to the source's processes",
  },
  workspace_state: {
    kind: 'stays',
    reason: "the target's lifecycle writes its own row when the import provisions the workspace",
  },
  workspace_usage: {
    kind: 'stays',
    reason: "storage readings: the target's usage.measure job measures the imported workspace",
  },
  workspace_upload_charges: {
    kind: 'stays',
    reason: "measured storage per object: the target's usage.measure job measures it again",
  },
  workspace_suspensions: {
    kind: 'stays',
    reason:
      "suspensions the source's service set (the move's own fence among them); the import sets and lifts its own",
  },
  workspace_lifecycle_events: {
    kind: 'stays',
    reason:
      'what the source server did to the workspace; it stays with the fenced source, and the target records the import',
  },
  schema_floor: {
    kind: 'stays',
    reason:
      "the database file's schema floor; the target's database is migrated fresh to the same schema level",
  },
  jobs: {
    kind: 'stays',
    reason:
      'the background queue of the source; the importer schedules the jobs the rows imply and the target seeds its own',
  },
  member_invites: {
    kind: 'stays',
    reason:
      'legacy: pre-upgrade invitations, read once by the boot identity import of the source, which ran there',
  },
  user_credentials: {
    kind: 'stays',
    reason:
      'legacy: pre-upgrade password hashes, read once by the boot identity import of the source, which ran there',
  },
  __drizzle_migrations: {
    kind: 'stays',
    reason: "the migration ledger of the source's database file",
  },
  schema_version: {
    kind: 'stays',
    reason: "the legacy runner's ledger of the source's database file",
  },
}

/**
 * THE INSTALLATION SECTION'S TABLES, in the order the target writes them: a person before their
 * login methods, sign-ins and one-time codes, then the installation's keys.
 */
export const INSTALLATION_TABLES = [
  'identity_user',
  'identity_account',
  'identity_session',
  'identity_one_time_code',
  'meta',
  'server_secrets',
] as const satisfies readonly (IdentityTableName | InstallTableName)[]
export type InstallationTable = (typeof INSTALLATION_TABLES)[number]

/** The rule of a section table. */
export function sectionRule(
  table: InstallationTable,
): Extract<InstallationRule, { kind: 'section' }> {
  const rule = INSTALLATION_RULES[table]
  if (rule.kind !== 'section') throw new Error(`workspace package: ${table} is not in the section`)
  return rule
}

/** The gaps between the installation rules and the manifest, both ways; empty when they agree. */
export function installationRuleGaps(
  manifest: Readonly<Record<string, ManifestEntry>> = TABLE_MANIFEST,
): string[] {
  const gaps: string[] = []
  const rules = INSTALLATION_RULES as Record<string, InstallationRule | undefined>
  for (const [name, entry] of Object.entries(manifest)) {
    if ((entry.class === 'identity' || entry.class === 'install') && rules[name] === undefined) {
      gaps.push(`${name}: an ${entry.class} table with no installation rule`)
    }
  }
  for (const [name, rule] of Object.entries(rules)) {
    const entry = manifest[name]
    if (entry?.class !== 'identity' && entry?.class !== 'install') {
      gaps.push(`${name}: an installation rule for a table the manifest classes neither`)
      continue
    }
    const identity = (IDENTITY_RULES as Record<string, IdentityRule | undefined>)[name]
    if (identity !== undefined && (identity.kind === 'rows') !== (rule?.kind === 'workspace')) {
      gaps.push(`${name}: the workspace package and the installation section disagree`)
    }
  }
  const listed = new Set<string>(INSTALLATION_TABLES)
  for (const [name, rule] of Object.entries(rules)) {
    if ((rule?.kind === 'section') !== listed.has(name)) {
      gaps.push(`${name}: INSTALLATION_TABLES and the section rules disagree`)
    }
  }
  return gaps
}
