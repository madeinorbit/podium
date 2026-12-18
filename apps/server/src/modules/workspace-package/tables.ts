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
import { IMPORT_STATE_KEY } from '../../store/workspace-package'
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
 * Rows of an exported table the package leaves out: the importer's own progress row, and the
 * cursor of the copy into `chat_items` (POD-9054), whose event ids are the source's.
 */
export function leftOut(table: string, row: Readonly<Record<string, unknown>>): boolean {
  return (
    table === 'workspace_meta' &&
    (row.key === IMPORT_STATE_KEY || row.key === CHAT_COPY_PROGRESS_KEY)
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
