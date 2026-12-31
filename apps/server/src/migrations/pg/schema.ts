/**
 * THE SERVER SCHEMA ON POSTGRES [POD-6978, POD-6958 design 2.2, 2.3].
 *
 * The twin of `../schema.ts`, table for table, under the same export names, so the
 * store's binding (`store/executor/binding.ts`) hands a query definition these tables
 * as its `t` on Postgres and the same definition source builds native Postgres SQL.
 *
 * GENERATED ONCE by `scripts/generate-pg-schema.ts`, then kept as source. A schema
 * change edits `../schema.ts` and then reruns `bun run schema:pg` or edits this file by
 * hand; `schema-parity.test.ts` (structure and Postgres types) and
 * `schema-parity.type-test.ts` (row types) fail until the two agree. A deliberate
 * difference goes in `schema-overrides.ts`, with its reason, which the generator keeps.
 *
 * The native types of design 2.3 (operator decision OD5); the column classes are declared
 * in `schema-classes.ts`:
 *
 * | column class (SQLite)                 | Postgres                      | Drizzle here       |
 * |--------------------------------------|-------------------------------|--------------------|
 * | ISO timestamp text (class timestamp) | `timestamptz(3)`              | `isoTimestamp`     |
 * | JSON text (class json)               | `json`                        | `jsonText`         |
 * | JSON, `mode: 'json'`                 | `json`                        | `jsonValue`        |
 * | other text (class text)              | `text COLLATE "C"`            | `textC`            |
 * | integer                              | `bigint`                      | `int8`             |
 * | integer one-column primary key       | `bigint` identity, by default | `int8` + identity  |
 * | integer, `mode: 'boolean'`           | `boolean`                     | `boolean`          |
 * | real                                 | `double precision`            | `doublePrecision`  |
 *
 * Every column's TypeScript type is its SQLite twin's, by reference
 * (`$type<SqliteRow<'table'>['column']>()`), so a brand or a value union cannot drift; the
 * Postgres driver (`store/executor/pg-types.ts`) makes the values match at run time.
 * The column types are the sync package's, shared by both twins.
 */

/**
 * THE IDENTITY TABLES are the identity package's Postgres schema, re-exported as `../schema.ts`
 * re-exports its SQLite one. The package owns both twins and runs one suite on both
 * (`packages/identity/src/testing`); the library tables keep the names the cloud already has,
 * exported here under the server schema's names.
 */
export {
  account as identityAccount,
  countedLimits,
  identityInvitation,
  identityMembership,
  identityMembershipEvent,
  identityOneTimeCode,
  identityWorkspaceRevision,
  rateLimit as identityRateLimit,
  session as identitySession,
  user as identityUser,
  verification as identityVerification,
} from '@podium/identity/schema/pg'

/** Tables only the Postgres schema has: see `PG_ONLY_TABLES` in `schema-overrides.ts`. */
export { transcriptText } from './pg-only-tables'

import { sql } from 'drizzle-orm'
import {
  boolean,
  bytea,
  check,
  doublePrecision,
  foreignKey,
  index,
  pgTable,
  primaryKey,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import {
  int8,
  isoTimestamp,
  jsonText,
  jsonValue,
  textC,
} from '../../../../../packages/sync/src/adapters/pg/schema'
import type * as sqlite from '../schema'

/** The SQLite row of the twin table, whose column types every twin column takes. */
type SqliteRow<T extends keyof typeof sqlite> = (typeof sqlite)[T] extends {
  readonly $inferSelect: infer Row
}
  ? Row
  : never

export const accountMachineSends = pgTable(
  'account_machine_sends',
  {
    accountId: textC('account_id').notNull().$type<SqliteRow<'accountMachineSends'>['accountId']>(),
    machineId: textC('machine_id').notNull().$type<SqliteRow<'accountMachineSends'>['machineId']>(),
    sentAt: isoTimestamp('sent_at').notNull().$type<SqliteRow<'accountMachineSends'>['sentAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'accountMachineSends'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'account_machine_sends_pk',
      columns: [table.workspaceId, table.accountId, table.machineId],
    }),
    foreignKey({
      name: 'fk_account_machine_sends_account_id_accounts_id_fk',
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [accounts.workspaceId, accounts.id],
    }).onDelete('cascade'),
  ],
)

export const accounts = pgTable(
  'accounts',
  {
    id: textC('id').notNull().$type<SqliteRow<'accounts'>['id']>(),
    provider: textC('provider').notNull().$type<SqliteRow<'accounts'>['provider']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'accounts'>['kind']>(),
    credential: textC('credential').notNull().$type<SqliteRow<'accounts'>['credential']>(),
    identity: textC('identity')
      .notNull()
      .default(sql`''`)
      .$type<SqliteRow<'accounts'>['identity']>(),
    scope: textC('scope').notNull().default(sql`'role'`).$type<SqliteRow<'accounts'>['scope']>(),
    createdAt: int8('created_at').notNull().$type<SqliteRow<'accounts'>['createdAt']>(),
    ownerUserId: textC('owner_user_id').$type<SqliteRow<'accounts'>['ownerUserId']>(),
    ref: textC('ref').$type<SqliteRow<'accounts'>['ref']>(),
    accountKey: textC('account_key').$type<SqliteRow<'accounts'>['accountKey']>(),
    sharedWith: textC('shared_with').$type<SqliteRow<'accounts'>['sharedWith']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'accounts'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'accounts_pk', columns: [table.workspaceId, table.id] }),
    uniqueIndex('accounts_owner_account_key').on(
      table.workspaceId,
      table.ownerUserId,
      table.accountKey,
    ),
    index('idx_accounts_account_key').on(table.workspaceId, table.accountKey),
  ],
)

export const agentBranches = pgTable(
  'agent_branches',
  {
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'agentBranches'>['workspaceId']>(),
    sessionId: textC('session_id').notNull().$type<SqliteRow<'agentBranches'>['sessionId']>(),
    issueId: textC('issue_id').notNull().$type<SqliteRow<'agentBranches'>['issueId']>(),
    machineId: textC('machine_id').notNull().$type<SqliteRow<'agentBranches'>['machineId']>(),
    branch: textC('branch').notNull().$type<SqliteRow<'agentBranches'>['branch']>(),
    repoPath: textC('repo_path').$type<SqliteRow<'agentBranches'>['repoPath']>(),
    worktreePath: textC('worktree_path').$type<SqliteRow<'agentBranches'>['worktreePath']>(),
    baseCommit: textC('base_commit').$type<SqliteRow<'agentBranches'>['baseCommit']>(),
    asks: int8('asks').notNull().default(0).$type<SqliteRow<'agentBranches'>['asks']>(),
    exportCommand: textC('export_command').$type<SqliteRow<'agentBranches'>['exportCommand']>(),
    askAgain: boolean('ask_again')
      .notNull()
      .default(false)
      .$type<SqliteRow<'agentBranches'>['askAgain']>(),
    savedTip: textC('saved_tip').$type<SqliteRow<'agentBranches'>['savedTip']>(),
    savedCommits: int8('saved_commits').$type<SqliteRow<'agentBranches'>['savedCommits']>(),
    savedBasis: textC('saved_basis').$type<SqliteRow<'agentBranches'>['savedBasis']>(),
    uncommitted: int8('uncommitted').$type<SqliteRow<'agentBranches'>['uncommitted']>(),
    importCommand: textC('import_command').$type<SqliteRow<'agentBranches'>['importCommand']>(),
    broughtTip: textC('brought_tip').$type<SqliteRow<'agentBranches'>['broughtTip']>(),
    broughtBranch: textC('brought_branch').$type<SqliteRow<'agentBranches'>['broughtBranch']>(),
    broughtMachineId:
      textC('brought_machine_id').$type<SqliteRow<'agentBranches'>['broughtMachineId']>(),
    problem: textC('problem').$type<SqliteRow<'agentBranches'>['problem']>(),
    toldKey: textC('told_key').$type<SqliteRow<'agentBranches'>['toldKey']>(),
    createdAt: int8('created_at').notNull().$type<SqliteRow<'agentBranches'>['createdAt']>(),
    updatedAt: int8('updated_at').notNull().$type<SqliteRow<'agentBranches'>['updatedAt']>(),
  },
  (table) => [
    primaryKey({ name: 'agent_branches_pk', columns: [table.workspaceId, table.sessionId] }),
    index('idx_agent_branches_issue').on(table.workspaceId, table.issueId, table.sessionId),
    index('idx_agent_branches_machine').on(table.workspaceId, table.machineId, table.sessionId),
  ],
)

export const agentProfiles = pgTable(
  'agent_profiles',
  {
    id: textC('id').notNull().$type<SqliteRow<'agentProfiles'>['id']>(),
    name: textC('name').notNull().$type<SqliteRow<'agentProfiles'>['name']>(),
    description: textC('description')
      .notNull()
      .default(sql`''`)
      .$type<SqliteRow<'agentProfiles'>['description']>(),
    candidatesJson: jsonText('candidates_json')
      .notNull()
      .default(sql`'[]'`)
      .$type<SqliteRow<'agentProfiles'>['candidatesJson']>(),
    machineId: textC('machine_id').$type<SqliteRow<'agentProfiles'>['machineId']>(),
    instructions: textC('instructions')
      .notNull()
      .default(sql`''`)
      .$type<SqliteRow<'agentProfiles'>['instructions']>(),
    createdBy: textC('created_by').$type<SqliteRow<'agentProfiles'>['createdBy']>(),
    updatedBy: textC('updated_by').$type<SqliteRow<'agentProfiles'>['updatedBy']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'agentProfiles'>['createdAt']>(),
    updatedAt: isoTimestamp('updated_at')
      .notNull()
      .$type<SqliteRow<'agentProfiles'>['updatedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'agentProfiles'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'agent_profiles_pk', columns: [table.workspaceId, table.id] }),
    unique('agent_profiles_name_unique').on(table.workspaceId, table.name),
  ],
)

export const approvalRequests = pgTable(
  'approval_requests',
  {
    id: textC('id').notNull().$type<SqliteRow<'approvalRequests'>['id']>(),
    machineId: textC('machine_id').notNull().$type<SqliteRow<'approvalRequests'>['machineId']>(),
    sessionId: textC('session_id').notNull().$type<SqliteRow<'approvalRequests'>['sessionId']>(),
    issueId: textC('issue_id').$type<SqliteRow<'approvalRequests'>['issueId']>(),
    opJson: jsonText('op_json').notNull().$type<SqliteRow<'approvalRequests'>['opJson']>(),
    status: textC('status')
      .notNull()
      .default(sql`'pending'`)
      .$type<SqliteRow<'approvalRequests'>['status']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'approvalRequests'>['createdAt']>(),
    actor: textC('actor').$type<SqliteRow<'approvalRequests'>['actor']>(),
    onBehalfOf: textC('on_behalf_of').$type<SqliteRow<'approvalRequests'>['onBehalfOf']>(),
    decidedAt: isoTimestamp('decided_at').$type<SqliteRow<'approvalRequests'>['decidedAt']>(),
    resultText: textC('result_text').$type<SqliteRow<'approvalRequests'>['resultText']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'approvalRequests'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'approval_requests_pk', columns: [table.workspaceId, table.id] }),
    index('idx_approval_requests_status').on(table.workspaceId, table.status, table.createdAt),
    check(
      'approval_requests_check_4',
      sql`status IN ('pending','denied','executing','succeeded','failed')`,
    ),
  ],
)

export const artifactUploads = pgTable(
  'artifact_uploads',
  {
    issueId: textC('issue_id').notNull().$type<SqliteRow<'artifactUploads'>['issueId']>(),
    uploadId: textC('upload_id').notNull().$type<SqliteRow<'artifactUploads'>['uploadId']>(),
    beginJson: jsonText('begin_json').notNull().$type<SqliteRow<'artifactUploads'>['beginJson']>(),
    receivedJson: jsonText('received_json')
      .notNull()
      .$type<SqliteRow<'artifactUploads'>['receivedJson']>(),
    createdAt: int8('created_at').notNull().$type<SqliteRow<'artifactUploads'>['createdAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'artifactUploads'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'artifact_uploads_pk',
      columns: [table.workspaceId, table.issueId, table.uploadId],
    }),
    index('idx_artifact_uploads_created').on(table.workspaceId, table.createdAt),
  ],
)

export const assistantConnections = pgTable(
  'assistant_connections',
  {
    id: textC('id').notNull().$type<SqliteRow<'assistantConnections'>['id']>(),
    memberId: textC('member_id').notNull().$type<SqliteRow<'assistantConnections'>['memberId']>(),
    clientId: textC('client_id').notNull().$type<SqliteRow<'assistantConnections'>['clientId']>(),
    clientName: textC('client_name')
      .notNull()
      .$type<SqliteRow<'assistantConnections'>['clientName']>(),
    homeIssueId: textC('home_issue_id')
      .notNull()
      .$type<SqliteRow<'assistantConnections'>['homeIssueId']>(),
    reposJson: jsonText('repos_json').$type<SqliteRow<'assistantConnections'>['reposJson']>(),
    agentProfileId:
      textC('agent_profile_id').$type<SqliteRow<'assistantConnections'>['agentProfileId']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'assistantConnections'>['createdAt']>(),
    lastUsedAt:
      isoTimestamp('last_used_at').$type<SqliteRow<'assistantConnections'>['lastUsedAt']>(),
    revokedAt: isoTimestamp('revoked_at').$type<SqliteRow<'assistantConnections'>['revokedAt']>(),
    allTasks: boolean('all_tasks')
      .notNull()
      .default(false)
      .$type<SqliteRow<'assistantConnections'>['allTasks']>(),
    pausedAt: isoTimestamp('paused_at').$type<SqliteRow<'assistantConnections'>['pausedAt']>(),
    homeRetiredAt:
      isoTimestamp('home_retired_at').$type<SqliteRow<'assistantConnections'>['homeRetiredAt']>(),
    nickname: textC('nickname').$type<SqliteRow<'assistantConnections'>['nickname']>(),
    defaultMachineId:
      textC('default_machine_id').$type<SqliteRow<'assistantConnections'>['defaultMachineId']>(),
    defaultAgent: textC('default_agent').$type<SqliteRow<'assistantConnections'>['defaultAgent']>(),
    defaultModel: textC('default_model').$type<SqliteRow<'assistantConnections'>['defaultModel']>(),
    defaultEffort:
      textC('default_effort').$type<SqliteRow<'assistantConnections'>['defaultEffort']>(),
    alertsOn: boolean('alerts_on')
      .notNull()
      .default(false)
      .$type<SqliteRow<'assistantConnections'>['alertsOn']>(),
    alertsJson: jsonText('alerts_json').$type<SqliteRow<'assistantConnections'>['alertsJson']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'assistantConnections'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'assistant_connections_pk', columns: [table.workspaceId, table.id] }),
    uniqueIndex('idx_assistant_connections_live')
      .on(table.workspaceId, table.memberId, table.clientId)
      .where(sql`"revoked_at" IS NULL`),
    index('idx_assistant_connections_member').on(
      table.workspaceId,
      table.memberId,
      table.createdAt,
      table.id,
    ),
    index('idx_assistant_connections_home')
      .on(table.workspaceId, table.homeIssueId)
      .where(sql`"revoked_at" IS NULL`),
  ],
)

export const automationRuns = pgTable(
  'automation_runs',
  {
    id: textC('id').notNull().$type<SqliteRow<'automationRuns'>['id']>(),
    actor: textC('actor')
      .notNull()
      .default(sql`'system:automation-migration'`)
      .$type<SqliteRow<'automationRuns'>['actor']>(),
    onBehalfOf: textC('on_behalf_of').notNull().$type<SqliteRow<'automationRuns'>['onBehalfOf']>(),
    automationId: textC('automation_id')
      .notNull()
      .$type<SqliteRow<'automationRuns'>['automationId']>(),
    firedAt: isoTimestamp('fired_at').notNull().$type<SqliteRow<'automationRuns'>['firedAt']>(),
    sessionId: textC('session_id').$type<SqliteRow<'automationRuns'>['sessionId']>(),
    outcome: textC('outcome').notNull().$type<SqliteRow<'automationRuns'>['outcome']>(),
    detail: textC('detail').$type<SqliteRow<'automationRuns'>['detail']>(),
    deletedAt: isoTimestamp('deleted_at').$type<SqliteRow<'automationRuns'>['deletedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'automationRuns'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'automation_runs_pk', columns: [table.workspaceId, table.id] }),
    index('idx_automation_runs_automation').on(
      table.workspaceId,
      table.automationId,
      table.firedAt,
    ),
    index('idx_automation_runs_fired').on(table.workspaceId, table.firedAt, table.id),
    foreignKey({
      name: 'fk_automation_runs_automation_id_automations_id_fk',
      columns: [table.workspaceId, table.automationId],
      foreignColumns: [automations.workspaceId, automations.id],
    }).onDelete('cascade'),
    check(
      'automation_runs_check_20',
      sql`outcome IN ('spawned','missed','skipped_overlap','error')`,
    ),
  ],
)

export const automations = pgTable(
  'automations',
  {
    id: textC('id').notNull().$type<SqliteRow<'automations'>['id']>(),
    ownerUserId: textC('owner_user_id').notNull().$type<SqliteRow<'automations'>['ownerUserId']>(),
    createdByActor: textC('created_by_actor')
      .notNull()
      .$type<SqliteRow<'automations'>['createdByActor']>(),
    createdByOnBehalfOf: textC('created_by_on_behalf_of')
      .notNull()
      .$type<SqliteRow<'automations'>['createdByOnBehalfOf']>(),
    name: textC('name').notNull().$type<SqliteRow<'automations'>['name']>(),
    enabled: boolean('enabled')
      .notNull()
      .default(false)
      .$type<SqliteRow<'automations'>['enabled']>(),
    repoPath: textC('repo_path').$type<SqliteRow<'automations'>['repoPath']>(),
    scheduleKind: textC('schedule_kind')
      .notNull()
      .default(sql`'cron'`)
      .$type<SqliteRow<'automations'>['scheduleKind']>(),
    cron: textC('cron').notNull().$type<SqliteRow<'automations'>['cron']>(),
    runAt: isoTimestamp('run_at').$type<SqliteRow<'automations'>['runAt']>(),
    targetSessionId:
      textC('target_session_id').$type<SqliteRow<'automations'>['targetSessionId']>(),
    agentKind: textC('agent_kind').notNull().$type<SqliteRow<'automations'>['agentKind']>(),
    model: textC('model').notNull().default(sql`'auto'`).$type<SqliteRow<'automations'>['model']>(),
    effort: textC('effort')
      .notNull()
      .default(sql`'auto'`)
      .$type<SqliteRow<'automations'>['effort']>(),
    prompt: textC('prompt').notNull().$type<SqliteRow<'automations'>['prompt']>(),
    nextRunAt: isoTimestamp('next_run_at').$type<SqliteRow<'automations'>['nextRunAt']>(),
    lastRunAt: isoTimestamp('last_run_at').$type<SqliteRow<'automations'>['lastRunAt']>(),
    createdAt: isoTimestamp('created_at').notNull().$type<SqliteRow<'automations'>['createdAt']>(),
    sessionMode: textC('session_mode')
      .notNull()
      .default(sql`'fresh'`)
      .$type<SqliteRow<'automations'>['sessionMode']>(),
    deletedAt: isoTimestamp('deleted_at').$type<SqliteRow<'automations'>['deletedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'automations'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'automations_pk', columns: [table.workspaceId, table.id] }),
    check('automations_session_mode', sql`session_mode IN ('fresh', 'resume')`),
  ],
)

export const blobDeletions = pgTable(
  'blob_deletions',
  {
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'blobDeletions'>['workspaceId']>(),
    key: textC('key').notNull().$type<SqliteRow<'blobDeletions'>['key']>(),
    isPrefix: boolean('is_prefix').notNull().$type<SqliteRow<'blobDeletions'>['isPrefix']>(),
    requestedAt: int8('requested_at').notNull().$type<SqliteRow<'blobDeletions'>['requestedAt']>(),
    dueAt: int8('due_at').notNull().$type<SqliteRow<'blobDeletions'>['dueAt']>(),
  },
  (table) => [
    primaryKey({
      name: 'blob_deletions_pk',
      columns: [table.workspaceId, table.key, table.isPrefix],
    }),
    index('idx_blob_deletions_due').on(table.workspaceId, table.dueAt, table.key, table.isPrefix),
  ],
)

export const carriedSignIns = pgTable(
  'carried_sign_ins',
  {
    oldTokenHash: textC('old_token_hash')
      .notNull()
      .$type<SqliteRow<'carriedSignIns'>['oldTokenHash']>(),
    deviceSignInId: textC('device_sign_in_id')
      .notNull()
      .$type<SqliteRow<'carriedSignIns'>['deviceSignInId']>(),
    sealed: textC('sealed').notNull().$type<SqliteRow<'carriedSignIns'>['sealed']>(),
    expiresAt: isoTimestamp('expires_at')
      .notNull()
      .$type<SqliteRow<'carriedSignIns'>['expiresAt']>(),
    memberId: textC('member_id').notNull().$type<SqliteRow<'carriedSignIns'>['memberId']>(),
    oldLabel: textC('old_label').notNull().$type<SqliteRow<'carriedSignIns'>['oldLabel']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'carriedSignIns'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'carried_sign_ins_pk', columns: [table.workspaceId, table.oldTokenHash] }),
    index('idx_carried_sign_ins_expires').on(table.workspaceId, table.expiresAt),
    index('idx_carried_sign_ins_member').on(table.workspaceId, table.memberId),
    index('idx_carried_sign_ins_label').on(table.workspaceId, table.oldLabel),
  ],
)

export const chatBodies = pgTable(
  'chat_bodies',
  {
    sessionId: textC('session_id').notNull().$type<SqliteRow<'chatBodies'>['sessionId']>(),
    sha256: textC('sha256').notNull().$type<SqliteRow<'chatBodies'>['sha256']>(),
    bytes: int8('bytes').notNull().$type<SqliteRow<'chatBodies'>['bytes']>(),
    mediaType: textC('media_type').notNull().$type<SqliteRow<'chatBodies'>['mediaType']>(),
    parts: int8('parts').notNull().$type<SqliteRow<'chatBodies'>['parts']>(),
    storedAt: int8('stored_at').notNull().$type<SqliteRow<'chatBodies'>['storedAt']>(),
    lostReason: textC('lost_reason').$type<SqliteRow<'chatBodies'>['lostReason']>(),
    previewSha256: textC('preview_sha256').$type<SqliteRow<'chatBodies'>['previewSha256']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'chatBodies'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'chat_bodies_pk',
      columns: [table.workspaceId, table.sessionId, table.sha256],
    }),
  ],
)

export const chatItems = pgTable(
  'chat_items',
  {
    sessionId: textC('session_id').notNull().$type<SqliteRow<'chatItems'>['sessionId']>(),
    seq: int8('seq').notNull().$type<SqliteRow<'chatItems'>['seq']>(),
    itemKey: textC('item_key').notNull().$type<SqliteRow<'chatItems'>['itemKey']>(),
    rev: int8('rev').notNull().$type<SqliteRow<'chatItems'>['rev']>(),
    role: textC('role').notNull().$type<SqliteRow<'chatItems'>['role']>(),
    ts: isoTimestamp('ts').$type<SqliteRow<'chatItems'>['ts']>(),
    body: jsonText('body').notNull().$type<SqliteRow<'chatItems'>['body']>(),
    bodyBytes: int8('body_bytes').notNull().$type<SqliteRow<'chatItems'>['bodyBytes']>(),
    storedAt: int8('stored_at').notNull().default(0).$type<SqliteRow<'chatItems'>['storedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'chatItems'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'chat_items_pk', columns: [table.workspaceId, table.sessionId, table.seq] }),
    uniqueIndex('chat_items_key').on(table.workspaceId, table.sessionId, table.itemKey),
    index('idx_chat_items_rev').on(table.workspaceId, table.sessionId, table.rev),
  ],
)

export const chatPacks = pgTable(
  'chat_packs',
  {
    sessionId: textC('session_id').notNull().$type<SqliteRow<'chatPacks'>['sessionId']>(),
    firstSeq: int8('first_seq').notNull().$type<SqliteRow<'chatPacks'>['firstSeq']>(),
    lastSeq: int8('last_seq').notNull().$type<SqliteRow<'chatPacks'>['lastSeq']>(),
    maxRev: int8('max_rev').notNull().$type<SqliteRow<'chatPacks'>['maxRev']>(),
    fileKey: textC('file_key').notNull().$type<SqliteRow<'chatPacks'>['fileKey']>(),
    bytes: int8('bytes').notNull().$type<SqliteRow<'chatPacks'>['bytes']>(),
    items: int8('items').notNull().$type<SqliteRow<'chatPacks'>['items']>(),
    sha256: textC('sha256').notNull().$type<SqliteRow<'chatPacks'>['sha256']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'chatPacks'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'chat_packs_pk',
      columns: [table.workspaceId, table.sessionId, table.firstSeq],
    }),
  ],
)

export const chatgptSignInAttempts = pgTable(
  'chatgpt_sign_in_attempts',
  {
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'chatgptSignInAttempts'>['workspaceId']>(),
    id: textC('id').notNull().$type<SqliteRow<'chatgptSignInAttempts'>['id']>(),
    ownerUserId: textC('owner_user_id')
      .notNull()
      .$type<SqliteRow<'chatgptSignInAttempts'>['ownerUserId']>(),
    label: textC('label').$type<SqliteRow<'chatgptSignInAttempts'>['label']>(),
    stateHash: textC('state_hash')
      .notNull()
      .$type<SqliteRow<'chatgptSignInAttempts'>['stateHash']>(),
    redirectUri: textC('redirect_uri')
      .notNull()
      .$type<SqliteRow<'chatgptSignInAttempts'>['redirectUri']>(),
    returningJson:
      jsonText('returning_json').$type<SqliteRow<'chatgptSignInAttempts'>['returningJson']>(),
    sealedCiphertext:
      bytea('sealed_ciphertext').$type<SqliteRow<'chatgptSignInAttempts'>['sealedCiphertext']>(),
    sealedNonce: bytea('sealed_nonce').$type<SqliteRow<'chatgptSignInAttempts'>['sealedNonce']>(),
    sealedKeyId: textC('sealed_key_id').$type<SqliteRow<'chatgptSignInAttempts'>['sealedKeyId']>(),
    phase: textC('phase').notNull().$type<SqliteRow<'chatgptSignInAttempts'>['phase']>(),
    claimedAt: int8('claimed_at').$type<SqliteRow<'chatgptSignInAttempts'>['claimedAt']>(),
    outcomeJson:
      jsonText('outcome_json').$type<SqliteRow<'chatgptSignInAttempts'>['outcomeJson']>(),
    listenerEnd: textC('listener_end').$type<SqliteRow<'chatgptSignInAttempts'>['listenerEnd']>(),
    createdAt: int8('created_at')
      .notNull()
      .$type<SqliteRow<'chatgptSignInAttempts'>['createdAt']>(),
    expiresAt: int8('expires_at')
      .notNull()
      .$type<SqliteRow<'chatgptSignInAttempts'>['expiresAt']>(),
    deleteAt: int8('delete_at').notNull().$type<SqliteRow<'chatgptSignInAttempts'>['deleteAt']>(),
  },
  (table) => [
    primaryKey({ name: 'chatgpt_sign_in_attempts_pk', columns: [table.workspaceId, table.id] }),
    uniqueIndex('chatgpt_sign_in_attempts_state_hash').on(table.workspaceId, table.stateHash),
    index('idx_chatgpt_sign_in_attempts_delete').on(table.workspaceId, table.deleteAt),
    check('chatgpt_sign_in_attempts_phase', sql`phase IN ('waiting', 'completing', 'done')`),
  ],
)

export const checkoutLost = pgTable(
  'checkout_lost',
  {
    userId: textC('user_id').notNull().$type<SqliteRow<'checkoutLost'>['userId']>(),
    machineId: textC('machine_id').notNull().$type<SqliteRow<'checkoutLost'>['machineId']>(),
    path: textC('path').notNull().$type<SqliteRow<'checkoutLost'>['path']>(),
    root: boolean('root').notNull().default(false).$type<SqliteRow<'checkoutLost'>['root']>(),
    lostAt: isoTimestamp('lost_at').notNull().$type<SqliteRow<'checkoutLost'>['lostAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'checkoutLost'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'checkout_lost_pk',
      columns: [table.workspaceId, table.userId, table.machineId, table.path],
    }),
    index('idx_checkout_lost_machine').on(table.workspaceId, table.machineId),
  ],
)

export const checkoutReach = pgTable(
  'checkout_reach',
  {
    userId: textC('user_id').notNull().$type<SqliteRow<'checkoutReach'>['userId']>(),
    machineId: textC('machine_id').notNull().$type<SqliteRow<'checkoutReach'>['machineId']>(),
    reach: textC('reach').notNull().$type<SqliteRow<'checkoutReach'>['reach']>(),
    updatedAt: isoTimestamp('updated_at')
      .notNull()
      .$type<SqliteRow<'checkoutReach'>['updatedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'checkoutReach'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'checkout_reach_pk',
      columns: [table.workspaceId, table.userId, table.machineId],
    }),
    index('idx_checkout_reach_machine').on(table.workspaceId, table.machineId),
  ],
)

export const checkouts = pgTable(
  'checkouts',
  {
    machineId: textC('machine_id').notNull().$type<SqliteRow<'checkouts'>['machineId']>(),
    path: textC('path').notNull().$type<SqliteRow<'checkouts'>['path']>(),
    root: textC('root').notNull().$type<SqliteRow<'checkouts'>['root']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'checkouts'>['kind']>(),
    repoId: textC('repo_id').$type<SqliteRow<'checkouts'>['repoId']>(),
    branch: textC('branch').$type<SqliteRow<'checkouts'>['branch']>(),
    originUrl: textC('origin_url').$type<SqliteRow<'checkouts'>['originUrl']>(),
    locked: boolean('locked').notNull().default(false).$type<SqliteRow<'checkouts'>['locked']>(),
    prunable: boolean('prunable')
      .notNull()
      .default(false)
      .$type<SqliteRow<'checkouts'>['prunable']>(),
    updatedAt: isoTimestamp('updated_at').notNull().$type<SqliteRow<'checkouts'>['updatedAt']>(),
    removedAt: isoTimestamp('removed_at').$type<SqliteRow<'checkouts'>['removedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'checkouts'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'checkouts_pk', columns: [table.workspaceId, table.machineId, table.path] }),
    index('idx_checkouts_root').on(table.workspaceId, table.machineId, table.root),
  ],
)

export const clientSessions = pgTable(
  'client_sessions',
  {
    tokenHash: textC('token_hash').notNull().$type<SqliteRow<'clientSessions'>['tokenHash']>(),
    userId: textC('user_id').notNull().$type<SqliteRow<'clientSessions'>['userId']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'clientSessions'>['createdAt']>(),
    expiresAt: isoTimestamp('expires_at')
      .notNull()
      .$type<SqliteRow<'clientSessions'>['expiresAt']>(),
    label: textC('label')
      .notNull()
      .default(sql`'login'`)
      .$type<SqliteRow<'clientSessions'>['label']>(),
    sessionId: textC('session_id').$type<SqliteRow<'clientSessions'>['sessionId']>(),
    deviceId: textC('device_id').$type<SqliteRow<'clientSessions'>['deviceId']>(),
    deviceName: textC('device_name').$type<SqliteRow<'clientSessions'>['deviceName']>(),
    platform: textC('platform').$type<SqliteRow<'clientSessions'>['platform']>(),
    lastSeenAt: isoTimestamp('last_seen_at').$type<SqliteRow<'clientSessions'>['lastSeenAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'clientSessions'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'client_sessions_pk', columns: [table.workspaceId, table.tokenHash] }),
    uniqueIndex('idx_client_sessions_session_id').on(table.workspaceId, table.sessionId),
    index('idx_client_sessions_user').on(table.workspaceId, table.userId),
    index('idx_client_sessions_expires').on(table.workspaceId, table.expiresAt),
    index('idx_client_sessions_label').on(table.workspaceId, table.label),
  ],
)

export const cloudMachines = pgTable(
  'cloud_machines',
  {
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'cloudMachines'>['workspaceId']>(),
    machineId: textC('machine_id').notNull().$type<SqliteRow<'cloudMachines'>['machineId']>(),
    madeForIssueId:
      textC('made_for_issue_id').$type<SqliteRow<'cloudMachines'>['madeForIssueId']>(),
    purpose: textC('purpose')
      .notNull()
      .default(sql`'machine'`)
      .$type<SqliteRow<'cloudMachines'>['purpose']>(),
    provider: textC('provider').$type<SqliteRow<'cloudMachines'>['provider']>(),
    requestedProvider:
      textC('requested_provider').$type<SqliteRow<'cloudMachines'>['requestedProvider']>(),
    startOrder: int8('start_order').$type<SqliteRow<'cloudMachines'>['startOrder']>(),
    capacityWait: jsonValue('capacity_wait').$type<SqliteRow<'cloudMachines'>['capacityWait']>(),
    runtimeRef: textC('runtime_ref').$type<SqliteRow<'cloudMachines'>['runtimeRef']>(),
    size: textC('size').notNull().$type<SqliteRow<'cloudMachines'>['size']>(),
    powerDesired: textC('power_desired')
      .notNull()
      .$type<SqliteRow<'cloudMachines'>['powerDesired']>(),
    powerObserved: textC('power_observed')
      .notNull()
      .$type<SqliteRow<'cloudMachines'>['powerObserved']>(),
    generation: int8('generation').notNull().$type<SqliteRow<'cloudMachines'>['generation']>(),
    operationRef: textC('operation_ref').$type<SqliteRow<'cloudMachines'>['operationRef']>(),
    operationKind: textC('operation_kind').$type<SqliteRow<'cloudMachines'>['operationKind']>(),
    observedAt: isoTimestamp('observed_at')
      .notNull()
      .$type<SqliteRow<'cloudMachines'>['observedAt']>(),
    failureCode: textC('failure_code').$type<SqliteRow<'cloudMachines'>['failureCode']>(),
    failureReason: textC('failure_reason').$type<SqliteRow<'cloudMachines'>['failureReason']>(),
    sleepAfterMinutes: int8('sleep_after_minutes')
      .notNull()
      .default(30)
      .$type<SqliteRow<'cloudMachines'>['sleepAfterMinutes']>(),
    workSaved: boolean('work_saved')
      .notNull()
      .default(false)
      .$type<SqliteRow<'cloudMachines'>['workSaved']>(),
    savedAt: isoTimestamp('saved_at').$type<SqliteRow<'cloudMachines'>['savedAt']>(),
    saveProblem: textC('save_problem').$type<SqliteRow<'cloudMachines'>['saveProblem']>(),
    unusedSince: isoTimestamp('unused_since').$type<SqliteRow<'cloudMachines'>['unusedSince']>(),
    deleteAt: isoTimestamp('delete_at').$type<SqliteRow<'cloudMachines'>['deleteAt']>(),
    deleteUnsaved: boolean('delete_unsaved')
      .notNull()
      .default(false)
      .$type<SqliteRow<'cloudMachines'>['deleteUnsaved']>(),
    returnJson: jsonText('return_json').$type<SqliteRow<'cloudMachines'>['returnJson']>(),
    createdByUserId: textC('created_by_user_id')
      .notNull()
      .$type<SqliteRow<'cloudMachines'>['createdByUserId']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'cloudMachines'>['createdAt']>(),
  },
  (table) => [
    primaryKey({ name: 'cloud_machines_pk', columns: [table.workspaceId, table.machineId] }),
    uniqueIndex('idx_cloud_machines_runtime_ref').on(table.workspaceId, table.runtimeRef),
    index('idx_cloud_machines_start').on(table.workspaceId, table.startOrder),
    foreignKey({
      name: 'fk_cloud_machines_machine_id_machines_id_fk',
      columns: [table.workspaceId, table.machineId],
      foreignColumns: [machines.workspaceId, machines.id],
    }).onDelete('cascade'),
  ],
)

export const concertmasterEntries = pgTable(
  'concertmaster_entries',
  {
    id: textC('id').notNull().$type<SqliteRow<'concertmasterEntries'>['id']>(),
    sessionId: textC('session_id')
      .notNull()
      .$type<SqliteRow<'concertmasterEntries'>['sessionId']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'concertmasterEntries'>['kind']>(),
    body: textC('body').notNull().$type<SqliteRow<'concertmasterEntries'>['body']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'concertmasterEntries'>['createdAt']>(),
    artifactsJson:
      jsonText('artifacts_json').$type<SqliteRow<'concertmasterEntries'>['artifactsJson']>(),
    senderUserId:
      textC('sender_user_id').$type<SqliteRow<'concertmasterEntries'>['senderUserId']>(),
    attachmentsJson:
      jsonText('attachments_json').$type<SqliteRow<'concertmasterEntries'>['attachmentsJson']>(),
    number: int8('number').$type<SqliteRow<'concertmasterEntries'>['number']>(),
    askKind: textC('ask_kind').$type<SqliteRow<'concertmasterEntries'>['askKind']>(),
    detail: textC('detail').$type<SqliteRow<'concertmasterEntries'>['detail']>(),
    optionsJson: jsonText('options_json').$type<SqliteRow<'concertmasterEntries'>['optionsJson']>(),
    status: textC('status').$type<SqliteRow<'concertmasterEntries'>['status']>(),
    answer: textC('answer').$type<SqliteRow<'concertmasterEntries'>['answer']>(),
    settledAt: isoTimestamp('settled_at').$type<SqliteRow<'concertmasterEntries'>['settledAt']>(),
    settledBy: textC('settled_by').$type<SqliteRow<'concertmasterEntries'>['settledBy']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'concertmasterEntries'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'concertmaster_entries_pk', columns: [table.workspaceId, table.id] }),
    index('idx_concertmaster_entries_session').on(table.workspaceId, table.sessionId, table.id),
    uniqueIndex('concertmaster_entries_ask_number').on(
      table.workspaceId,
      table.sessionId,
      table.number,
    ),
  ],
)

export const conversationIdentities = pgTable(
  'conversation_identities',
  {
    podiumId: textC('podium_id').notNull().$type<SqliteRow<'conversationIdentities'>['podiumId']>(),
    parentPodiumId:
      textC('parent_podium_id').$type<SqliteRow<'conversationIdentities'>['parentPodiumId']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'conversationIdentities'>['createdAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'conversationIdentities'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'conversation_identities_pk',
      columns: [table.workspaceId, table.podiumId],
    }),
  ],
)

export const conversationSegmentIncarnations = pgTable(
  'conversation_segment_incarnations',
  {
    machineId: textC('machine_id')
      .notNull()
      .$type<SqliteRow<'conversationSegmentIncarnations'>['machineId']>(),
    nativeId: textC('native_id')
      .notNull()
      .$type<SqliteRow<'conversationSegmentIncarnations'>['nativeId']>(),
    sequence: int8('sequence')
      .notNull()
      .$type<SqliteRow<'conversationSegmentIncarnations'>['sequence']>(),
    device: textC('device')
      .notNull()
      .$type<SqliteRow<'conversationSegmentIncarnations'>['device']>(),
    inode: textC('inode').notNull().$type<SqliteRow<'conversationSegmentIncarnations'>['inode']>(),
    mirroredBytes: int8('mirrored_bytes')
      .notNull()
      .default(0)
      .$type<SqliteRow<'conversationSegmentIncarnations'>['mirroredBytes']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'conversationSegmentIncarnations'>['createdAt']>(),
    retiredAt:
      isoTimestamp('retired_at').$type<SqliteRow<'conversationSegmentIncarnations'>['retiredAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'conversationSegmentIncarnations'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'conversation_segment_incarnations_pk',
      columns: [table.workspaceId, table.machineId, table.nativeId, table.sequence],
    }),
    index('idx_conversation_incarnations_active')
      .on(table.workspaceId, table.machineId, table.nativeId, table.sequence)
      .where(sql`"retired_at" IS NULL`),
    index('conversation_segment_incarnations_native').on(
      table.workspaceId,
      table.machineId,
      table.nativeId,
      table.sequence,
    ),
  ],
)

export const conversationSegments = pgTable(
  'conversation_segments',
  {
    machineId: textC('machine_id')
      .notNull()
      .$type<SqliteRow<'conversationSegments'>['machineId']>(),
    nativeId: textC('native_id').notNull().$type<SqliteRow<'conversationSegments'>['nativeId']>(),
    providerId: textC('provider_id')
      .notNull()
      .$type<SqliteRow<'conversationSegments'>['providerId']>(),
    podiumId: textC('podium_id').notNull().$type<SqliteRow<'conversationSegments'>['podiumId']>(),
    path: textC('path').$type<SqliteRow<'conversationSegments'>['path']>(),
    seqInConv: int8('seq_in_conv')
      .notNull()
      .$type<SqliteRow<'conversationSegments'>['seqInConv']>(),
    linkedBy: textC('linked_by').notNull().$type<SqliteRow<'conversationSegments'>['linkedBy']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'conversationSegments'>['createdAt']>(),
    mirroredBytes: int8('mirrored_bytes')
      .notNull()
      .default(0)
      .$type<SqliteRow<'conversationSegments'>['mirroredBytes']>(),
    mirroredAt:
      isoTimestamp('mirrored_at').$type<SqliteRow<'conversationSegments'>['mirroredAt']>(),
    indexedBytes: int8('indexed_bytes')
      .notNull()
      .default(0)
      .$type<SqliteRow<'conversationSegments'>['indexedBytes']>(),
    reportedBytes:
      int8('reported_bytes').$type<SqliteRow<'conversationSegments'>['reportedBytes']>(),
    historyReadBytes:
      int8('history_read_bytes').$type<SqliteRow<'conversationSegments'>['historyReadBytes']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'conversationSegments'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'conversation_segments_pk',
      columns: [table.workspaceId, table.machineId, table.nativeId],
    }),
    index('conversation_segments_podium').on(table.workspaceId, table.podiumId, table.seqInConv),
    index('conversation_segments_path').on(table.workspaceId, table.path),
  ],
)

export const conversations = pgTable(
  'conversations',
  {
    id: textC('id').notNull().$type<SqliteRow<'conversations'>['id']>(),
    agentKind: textC('agent_kind').notNull().$type<SqliteRow<'conversations'>['agentKind']>(),
    providerId: textC('provider_id').notNull().$type<SqliteRow<'conversations'>['providerId']>(),
    title: textC('title').$type<SqliteRow<'conversations'>['title']>(),
    name: textC('name').$type<SqliteRow<'conversations'>['name']>(),
    summary: textC('summary').$type<SqliteRow<'conversations'>['summary']>(),
    projectPath: textC('project_path').$type<SqliteRow<'conversations'>['projectPath']>(),
    resumeKind: textC('resume_kind').$type<SqliteRow<'conversations'>['resumeKind']>(),
    resumeValue: textC('resume_value').$type<SqliteRow<'conversations'>['resumeValue']>(),
    createdAt: isoTimestamp('created_at').$type<SqliteRow<'conversations'>['createdAt']>(),
    updatedAt: isoTimestamp('updated_at').$type<SqliteRow<'conversations'>['updatedAt']>(),
    messageCount: int8('message_count').$type<SqliteRow<'conversations'>['messageCount']>(),
    reportEpoch: int8('report_epoch')
      .notNull()
      .default(0)
      .$type<SqliteRow<'conversations'>['reportEpoch']>(),
    machineId: textC('machine_id').notNull().$type<SqliteRow<'conversations'>['machineId']>(),
    parentConversationId:
      textC('parent_conversation_id').$type<SqliteRow<'conversations'>['parentConversationId']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'conversations'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'conversations_pk', columns: [table.workspaceId, table.id] }),
    index('idx_conversations_machine_epoch').on(
      table.workspaceId,
      table.machineId,
      table.reportEpoch,
    ),
    index('idx_conversations_project_path').on(table.workspaceId, table.projectPath),
    index('idx_conversations_updated_at').on(table.workspaceId, table.updatedAt),
    index('idx_conversations_created_at').on(
      table.workspaceId,
      sql`coalesce("created_at", '-infinity'::timestamptz)`,
      table.id,
    ),
    index('idx_conversations_top_level_updated')
      .on(table.workspaceId, table.updatedAt, table.id)
      .where(sql`"parent_conversation_id" IS NULL`),
    index('idx_conversations_search').using(
      'gin',
      sql`to_tsvector('simple', translate(coalesce("title", '') || ' ' || coalesce("name", '') || ' ' || coalesce("summary", '') || ' ' || coalesce("project_path", ''), '!"#$%&''()*+,-./:;<=>?@[\\]^_\`{|}~ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞàáâãäåçèéêëìíîïñòóôõöùúûüýÿĀāĂăĄąĆćĈĉĊċČčĎďĐĒēĔĕĖėĘęĚěĜĝĞğĠġĢģĤĥĦĨĩĪīĬĭĮįİĲĴĵĶķĹĺĻļĽľĿŁŃńŅņŇňŊŌōŎŏŐőŒŔŕŖŗŘřŚśŜŝŞşŠšŢţŤťŦŨũŪūŬŭŮůŰűŲųŴŵŶŷŸŹźŻżŽžſƁƂƄƆƇƉƊƋƎƏƐƑƓƔƖƗƘƜƝƟƠơƢƤƦƧƩƬƮƯưƱƲƳƵƷƸƼǄǅǇǈǊǋǍǎǏǐǑǒǓǔǕǗǙǛǞǠǢǤǦǧǨǩǪǫǬǮǰǱǲǴǵǶǷǸǹǺǼǾȀȁȂȃȄȅȆȇȈȉȊȋȌȍȎȏȐȑȒȓȔȕȖȗȘșȚțȜȞȟȠȢȤȦȧȨȩȪȬȮȯȰȲȳȺȻȽȾɁɃɄɅɆɈɊɌɎ', '                                aaaaaaæceeeeiiiiðnoooooøuuuuyþaaaaaaceeeeiiiinooooouuuuyyaaaaaaccccccccddđeeeeeeeeeegggggggghhħiiiiiiiiiĳjjkkllllllŀłnnnnnnŋooooooœrrrrrrssssssssttttŧuuuuuuuuuuuuwwyyyzzzzzzsɓƃƅɔƈɖɗƌǝəɛƒɠɣɩɨƙɯɲɵooƣƥʀƨʃƭʈuuʊʋƴƶʒƹƽǆǆǉǉǌǌaaiioouuǖǘǚǜǟǡǣǥggkkooǭǯjǳǳggƕƿnnǻǽǿaaaaeeeeiiiioooorrrruuuussttȝhhƞȣȥaaeeȫȭooȱyyⱥȼƚⱦɂƀʉʌɇɉɋɍɏ'))`,
    ),
  ],
)

export const credentialMachines = pgTable(
  'credential_machines',
  {
    credentialId: textC('credential_id')
      .notNull()
      .$type<SqliteRow<'credentialMachines'>['credentialId']>(),
    machineId: textC('machine_id').notNull().$type<SqliteRow<'credentialMachines'>['machineId']>(),
    allowedBy: textC('allowed_by').notNull().$type<SqliteRow<'credentialMachines'>['allowedBy']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'credentialMachines'>['createdAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'credentialMachines'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'credential_machines_pk',
      columns: [table.workspaceId, table.credentialId, table.machineId],
    }),
    foreignKey({
      name: 'fk_credential_machines_credential_id_credentials_id_fk',
      columns: [table.workspaceId, table.credentialId],
      foreignColumns: [credentials.workspaceId, credentials.id],
    }).onDelete('cascade'),
  ],
)

export const credentialPlacements = pgTable(
  'credential_placements',
  {
    credentialId: textC('credential_id')
      .notNull()
      .$type<SqliteRow<'credentialPlacements'>['credentialId']>(),
    machineId: textC('machine_id')
      .notNull()
      .$type<SqliteRow<'credentialPlacements'>['machineId']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'credentialPlacements'>['kind']>(),
    homeId: textC('home_id').$type<SqliteRow<'credentialPlacements'>['homeId']>(),
    state: textC('state')
      .notNull()
      .default(sql`'present'`)
      .$type<SqliteRow<'credentialPlacements'>['state']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'credentialPlacements'>['createdAt']>(),
    removedAt: isoTimestamp('removed_at').$type<SqliteRow<'credentialPlacements'>['removedAt']>(),
    removalSeq: int8('removal_seq')
      .notNull()
      .default(0)
      .$type<SqliteRow<'credentialPlacements'>['removalSeq']>(),
    removalReason:
      textC('removal_reason').$type<SqliteRow<'credentialPlacements'>['removalReason']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'credentialPlacements'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'credential_placements_pk',
      columns: [table.workspaceId, table.credentialId, table.machineId, table.kind],
    }),
    index('idx_credential_placements_pending')
      .on(table.workspaceId, table.machineId, table.credentialId, table.kind)
      .where(sql`"state" = 'removal-pending'`),
    foreignKey({
      name: 'fk_credential_placements_credential_id_credentials_id_fk',
      columns: [table.workspaceId, table.credentialId],
      foreignColumns: [credentials.workspaceId, credentials.id],
    }).onDelete('cascade'),
    check('credential_placements_kind', sql`kind IN ('home', 'propagated-file')`),
    check(
      'credential_placements_state',
      sql`state IN ('present', 'removal-pending', 'removal-failed', 'removed')`,
    ),
  ],
)

export const credentialSecrets = pgTable(
  'credential_secrets',
  {
    credentialId: textC('credential_id')
      .notNull()
      .$type<SqliteRow<'credentialSecrets'>['credentialId']>(),
    version: int8('version').notNull().$type<SqliteRow<'credentialSecrets'>['version']>(),
    ciphertext: textC('ciphertext').notNull().$type<SqliteRow<'credentialSecrets'>['ciphertext']>(),
    nonce: textC('nonce').notNull().$type<SqliteRow<'credentialSecrets'>['nonce']>(),
    keyId: textC('key_id').notNull().$type<SqliteRow<'credentialSecrets'>['keyId']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'credentialSecrets'>['createdAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'credentialSecrets'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'credential_secrets_pk',
      columns: [table.workspaceId, table.credentialId, table.version],
    }),
    foreignKey({
      name: 'fk_credential_secrets_credential_id_credentials_id_fk',
      columns: [table.workspaceId, table.credentialId],
      foreignColumns: [credentials.workspaceId, credentials.id],
    }).onDelete('cascade'),
  ],
)

export const credentialSignInAttempts = pgTable(
  'credential_sign_in_attempts',
  {
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'credentialSignInAttempts'>['workspaceId']>(),
    id: textC('id').notNull().$type<SqliteRow<'credentialSignInAttempts'>['id']>(),
    credentialId: textC('credential_id')
      .notNull()
      .$type<SqliteRow<'credentialSignInAttempts'>['credentialId']>(),
    renews: boolean('renews').notNull().$type<SqliteRow<'credentialSignInAttempts'>['renews']>(),
    userId: textC('user_id').notNull().$type<SqliteRow<'credentialSignInAttempts'>['userId']>(),
    machineId: textC('machine_id')
      .notNull()
      .$type<SqliteRow<'credentialSignInAttempts'>['machineId']>(),
    credentialType: textC('credential_type')
      .notNull()
      .$type<SqliteRow<'credentialSignInAttempts'>['credentialType']>(),
    harness: textC('harness').notNull().$type<SqliteRow<'credentialSignInAttempts'>['harness']>(),
    label: textC('label').$type<SqliteRow<'credentialSignInAttempts'>['label']>(),
    homeId: textC('home_id').$type<SqliteRow<'credentialSignInAttempts'>['homeId']>(),
    homeCreated:
      boolean('home_created').$type<SqliteRow<'credentialSignInAttempts'>['homeCreated']>(),
    sessionId: textC('session_id').$type<SqliteRow<'credentialSignInAttempts'>['sessionId']>(),
    exitCode: int8('exit_code').$type<SqliteRow<'credentialSignInAttempts'>['exitCode']>(),
    state: textC('state').notNull().$type<SqliteRow<'credentialSignInAttempts'>['state']>(),
    reason: textC('reason').$type<SqliteRow<'credentialSignInAttempts'>['reason']>(),
    outcomeJson:
      jsonText('outcome_json').$type<SqliteRow<'credentialSignInAttempts'>['outcomeJson']>(),
    expiresAt: int8('expires_at')
      .notNull()
      .$type<SqliteRow<'credentialSignInAttempts'>['expiresAt']>(),
    createdAt: int8('created_at')
      .notNull()
      .$type<SqliteRow<'credentialSignInAttempts'>['createdAt']>(),
    updatedAt: int8('updated_at')
      .notNull()
      .$type<SqliteRow<'credentialSignInAttempts'>['updatedAt']>(),
    endedAt: int8('ended_at').$type<SqliteRow<'credentialSignInAttempts'>['endedAt']>(),
  },
  (table) => [
    primaryKey({ name: 'credential_sign_in_attempts_pk', columns: [table.workspaceId, table.id] }),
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

export const credentials = pgTable(
  'credentials',
  {
    id: textC('id').notNull().$type<SqliteRow<'credentials'>['id']>(),
    ownerUserId: textC('owner_user_id').notNull().$type<SqliteRow<'credentials'>['ownerUserId']>(),
    label: textC('label').notNull().$type<SqliteRow<'credentials'>['label']>(),
    type: textC('type').notNull().$type<SqliteRow<'credentials'>['type']>(),
    identity: jsonText('identity')
      .notNull()
      .default(sql`'{}'`)
      .$type<SqliteRow<'credentials'>['identity']>(),
    identityFingerprint:
      textC('identity_fingerprint').$type<SqliteRow<'credentials'>['identityFingerprint']>(),
    status: textC('status')
      .notNull()
      .default(sql`'ok'`)
      .$type<SqliteRow<'credentials'>['status']>(),
    statusReason: textC('status_reason').$type<SqliteRow<'credentials'>['statusReason']>(),
    expiresAt: isoTimestamp('expires_at').$type<SqliteRow<'credentials'>['expiresAt']>(),
    verifiedAt: isoTimestamp('verified_at').$type<SqliteRow<'credentials'>['verifiedAt']>(),
    limitReachedUntil:
      isoTimestamp('limit_reached_until').$type<SqliteRow<'credentials'>['limitReachedUntil']>(),
    legacyId: textC('legacy_id').$type<SqliteRow<'credentials'>['legacyId']>(),
    legacyKey: textC('legacy_key').$type<SqliteRow<'credentials'>['legacyKey']>(),
    createdAt: isoTimestamp('created_at').notNull().$type<SqliteRow<'credentials'>['createdAt']>(),
    updatedAt: isoTimestamp('updated_at').notNull().$type<SqliteRow<'credentials'>['updatedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'credentials'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'credentials_pk', columns: [table.workspaceId, table.id] }),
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
    index('idx_credentials_expiry')
      .on(table.workspaceId, table.expiresAt)
      .where(sql`"expires_at" IS NOT NULL`),
    check('credentials_status', sql`status IN ('ok', 'attention', 'revoked')`),
  ],
)

export const effects = pgTable(
  'effects',
  {
    id: textC('id').notNull().$type<SqliteRow<'effects'>['id']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'effects'>['kind']>(),
    targetKind: textC('target_kind').notNull().$type<SqliteRow<'effects'>['targetKind']>(),
    targetId: textC('target_id').notNull().$type<SqliteRow<'effects'>['targetId']>(),
    inputJson: jsonText('input_json').notNull().$type<SqliteRow<'effects'>['inputJson']>(),
    resultJson: jsonText('result_json').$type<SqliteRow<'effects'>['resultJson']>(),
    cancelRequested: boolean('cancel_requested')
      .notNull()
      .default(false)
      .$type<SqliteRow<'effects'>['cancelRequested']>(),
    status: textC('status').notNull().$type<SqliteRow<'effects'>['status']>(),
    errorCode: textC('error_code').$type<SqliteRow<'effects'>['errorCode']>(),
    errorMessage: textC('error_message').$type<SqliteRow<'effects'>['errorMessage']>(),
    deadlineAt: int8('deadline_at').$type<SqliteRow<'effects'>['deadlineAt']>(),
    attempts: int8('attempts').notNull().default(0).$type<SqliteRow<'effects'>['attempts']>(),
    stage: textC('stage').$type<SqliteRow<'effects'>['stage']>(),
    decision: textC('decision').$type<SqliteRow<'effects'>['decision']>(),
    deciders: textC('deciders').$type<SqliteRow<'effects'>['deciders']>(),
    decidedBy: textC('decided_by').$type<SqliteRow<'effects'>['decidedBy']>(),
    startedAt: int8('started_at').$type<SqliteRow<'effects'>['startedAt']>(),
    finishedAt: int8('finished_at').$type<SqliteRow<'effects'>['finishedAt']>(),
    createdBy: textC('created_by').$type<SqliteRow<'effects'>['createdBy']>(),
    actor: textC('actor').$type<SqliteRow<'effects'>['actor']>(),
    scopeConfirmed: boolean('scope_confirmed')
      .notNull()
      .default(false)
      .$type<SqliteRow<'effects'>['scopeConfirmed']>(),
    machineId: textC('machine_id').$type<SqliteRow<'effects'>['machineId']>(),
    createdAt: int8('created_at').notNull().$type<SqliteRow<'effects'>['createdAt']>(),
    updatedAt: int8('updated_at').notNull().$type<SqliteRow<'effects'>['updatedAt']>(),
    revision: int8('revision').notNull().default(1).$type<SqliteRow<'effects'>['revision']>(),
    deletedAt: int8('deleted_at').$type<SqliteRow<'effects'>['deletedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'effects'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'effects_pk', columns: [table.workspaceId, table.id] }),
    index('idx_effects_status_deadline').on(
      table.workspaceId,
      table.status,
      table.deadlineAt.asc().nullsFirst(),
    ),
    index('idx_effects_status_finished').on(table.workspaceId, table.status, table.finishedAt),
    index('idx_effects_tombstones')
      .on(table.workspaceId, table.deletedAt)
      .where(sql`"deleted_at" IS NOT NULL`),
    index('idx_effects_target').on(
      table.workspaceId,
      table.targetKind,
      table.targetId,
      table.createdAt,
    ),
    index('idx_effects_kind_target').on(
      table.workspaceId,
      table.kind,
      table.targetKind,
      table.targetId,
      table.createdAt,
    ),
    index('idx_effects_awaiting')
      .on(table.workspaceId, table.kind, table.createdAt)
      .where(sql`decision = 'awaiting'`),
    index('idx_effects_unpublished').on(table.workspaceId, table.revision).where(sql`revision = 0`),
    index('idx_effects_machine')
      .on(table.workspaceId, table.machineId, table.createdAt)
      .where(sql`machine_id IS NOT NULL`),
  ],
)

export const gitRefTips = pgTable(
  'git_ref_tips',
  {
    machineId: textC('machine_id').notNull().$type<SqliteRow<'gitRefTips'>['machineId']>(),
    repoPath: textC('repo_path').notNull().$type<SqliteRow<'gitRefTips'>['repoPath']>(),
    ref: textC('ref').notNull().$type<SqliteRow<'gitRefTips'>['ref']>(),
    tip: textC('tip').notNull().$type<SqliteRow<'gitRefTips'>['tip']>(),
    updatedAt: int8('updated_at').notNull().$type<SqliteRow<'gitRefTips'>['updatedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'gitRefTips'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'git_ref_tips_pk',
      columns: [table.workspaceId, table.machineId, table.repoPath, table.ref],
    }),
  ],
)

export const gitWatchLists = pgTable(
  'git_watch_lists',
  {
    machineId: textC('machine_id').notNull().$type<SqliteRow<'gitWatchLists'>['machineId']>(),
    revision: int8('revision').notNull().$type<SqliteRow<'gitWatchLists'>['revision']>(),
    refs: textC('refs').notNull().$type<SqliteRow<'gitWatchLists'>['refs']>(),
    updatedAt: int8('updated_at').notNull().$type<SqliteRow<'gitWatchLists'>['updatedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'gitWatchLists'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'git_watch_lists_pk', columns: [table.workspaceId, table.machineId] }),
  ],
)

export const grantAudiences = pgTable(
  'grant_audiences',
  {
    resourceKind: textC('resource_kind')
      .notNull()
      .$type<SqliteRow<'grantAudiences'>['resourceKind']>(),
    resourceId: textC('resource_id').notNull().$type<SqliteRow<'grantAudiences'>['resourceId']>(),
    grantee: textC('grantee').notNull().$type<SqliteRow<'grantAudiences'>['grantee']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'grantAudiences'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'grant_audiences_pk',
      columns: [table.workspaceId, table.resourceKind, table.resourceId, table.grantee],
    }),
  ],
)

export const grants = pgTable(
  'grants',
  {
    resourceKind: textC('resource_kind').notNull().$type<SqliteRow<'grants'>['resourceKind']>(),
    resourceId: textC('resource_id').notNull().$type<SqliteRow<'grants'>['resourceId']>(),
    grantee: textC('grantee').notNull().$type<SqliteRow<'grants'>['grantee']>(),
    verb: textC('verb').notNull().$type<SqliteRow<'grants'>['verb']>(),
    custody: boolean('custody').notNull().default(false).$type<SqliteRow<'grants'>['custody']>(),
    owner: textC('owner').notNull().$type<SqliteRow<'grants'>['owner']>(),
    visibility: textC('visibility').notNull().$type<SqliteRow<'grants'>['visibility']>(),
    createdAt: isoTimestamp('created_at').notNull().$type<SqliteRow<'grants'>['createdAt']>(),
    actorKind: textC('actor_kind').notNull().$type<SqliteRow<'grants'>['actorKind']>(),
    actorId: textC('actor_id').$type<SqliteRow<'grants'>['actorId']>(),
    onBehalfOf: textC('on_behalf_of').$type<SqliteRow<'grants'>['onBehalfOf']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'grants'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'grants_pk',
      columns: [table.workspaceId, table.resourceKind, table.resourceId, table.grantee, table.verb],
    }),
    uniqueIndex('grants_machine_custodian')
      .on(table.workspaceId, table.resourceId)
      .where(sql`"resource_kind" = 'machine' AND "custody" = true`),
    index('idx_grants_grantee').on(table.workspaceId, table.grantee),
  ],
)

export const installVaultKey = pgTable(
  'install_vault_key',
  {
    id: int8('id').notNull().$type<SqliteRow<'installVaultKey'>['id']>(),
    keyId: textC('key_id').notNull().$type<SqliteRow<'installVaultKey'>['keyId']>(),
    wrappedDataKey: textC('wrapped_data_key')
      .notNull()
      .$type<SqliteRow<'installVaultKey'>['wrappedDataKey']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'installVaultKey'>['createdAt']>(),
  },
  (table) => [
    primaryKey({ name: 'install_vault_key_pk', columns: [table.id] }),
    check('install_vault_key_one_row', sql`id = 1`),
  ],
)

export const issueComments = pgTable(
  'issue_comments',
  {
    id: textC('id').notNull().$type<SqliteRow<'issueComments'>['id']>(),
    issueId: textC('issue_id').notNull().$type<SqliteRow<'issueComments'>['issueId']>(),
    author: textC('author').notNull().$type<SqliteRow<'issueComments'>['author']>(),
    body: textC('body').notNull().$type<SqliteRow<'issueComments'>['body']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'issueComments'>['createdAt']>(),
    actor: textC('actor').$type<SqliteRow<'issueComments'>['actor']>(),
    onBehalfOf: textC('on_behalf_of').$type<SqliteRow<'issueComments'>['onBehalfOf']>(),
    editedAt: isoTimestamp('edited_at').$type<SqliteRow<'issueComments'>['editedAt']>(),
    editedBy: textC('edited_by').$type<SqliteRow<'issueComments'>['editedBy']>(),
    editedOnBehalfOf:
      textC('edited_on_behalf_of').$type<SqliteRow<'issueComments'>['editedOnBehalfOf']>(),
    mentions: jsonText('mentions').$type<SqliteRow<'issueComments'>['mentions']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'issueComments'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'issue_comments_pk', columns: [table.workspaceId, table.id] }),
    index('idx_issue_comments_issue_time').on(
      table.workspaceId,
      table.issueId,
      table.createdAt,
      table.id,
    ),
    foreignKey({
      name: 'fk_issue_comments_issue_id_issues_id_fk',
      columns: [table.workspaceId, table.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
    }).onDelete('cascade'),
  ],
)

export const issueDeps = pgTable(
  'issue_deps',
  {
    fromId: textC('from_id').notNull().$type<SqliteRow<'issueDeps'>['fromId']>(),
    toId: textC('to_id').notNull().$type<SqliteRow<'issueDeps'>['toId']>(),
    type: textC('type')
      .notNull()
      .default(sql`'blocked-by'`)
      .$type<SqliteRow<'issueDeps'>['type']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'issueDeps'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'issue_deps_pk',
      columns: [table.workspaceId, table.fromId, table.toId, table.type],
    }),
    index('idx_issue_deps_to_from').on(table.workspaceId, table.toId, table.fromId, table.type),
    index('idx_issue_deps_from').on(table.workspaceId, table.fromId),
    foreignKey({
      name: 'fk_issue_deps_from_id_issues_id_fk',
      columns: [table.workspaceId, table.fromId],
      foreignColumns: [issues.workspaceId, issues.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'fk_issue_deps_to_id_issues_id_fk',
      columns: [table.workspaceId, table.toId],
      foreignColumns: [issues.workspaceId, issues.id],
    }).onDelete('cascade'),
    check(
      'issue_deps_type',
      sql`type IN ('blocked-by', 'related', 'discovered-from', 'supersedes', 'duplicates')`,
    ),
  ],
)

export const issueGitStates = pgTable(
  'issue_git_states',
  {
    issueId: textC('issue_id').notNull().$type<SqliteRow<'issueGitStates'>['issueId']>(),
    factsJson: jsonText('facts_json').notNull().$type<SqliteRow<'issueGitStates'>['factsJson']>(),
    updatedAt: isoTimestamp('updated_at')
      .notNull()
      .$type<SqliteRow<'issueGitStates'>['updatedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'issueGitStates'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'issue_git_states_pk', columns: [table.workspaceId, table.issueId] }),
    foreignKey({
      name: 'fk_issue_git_states_issue_id_issues_id_fk',
      columns: [table.workspaceId, table.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
    }).onDelete('cascade'),
  ],
)

export const issueLabels = pgTable(
  'issue_labels',
  {
    issueId: textC('issue_id').notNull().$type<SqliteRow<'issueLabels'>['issueId']>(),
    labelId: int8('label_id').notNull().$type<SqliteRow<'issueLabels'>['labelId']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'issueLabels'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'issue_labels_pk',
      columns: [table.workspaceId, table.issueId, table.labelId],
    }),
    index('idx_issue_labels_label_id').on(table.workspaceId, table.labelId),
    foreignKey({
      name: 'fk_issue_labels_issue_id_issues_id_fk',
      columns: [table.workspaceId, table.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'fk_issue_labels_label_id_labels_id_fk',
      columns: [table.workspaceId, table.labelId],
      foreignColumns: [labels.workspaceId, labels.id],
    }).onDelete('cascade'),
  ],
)

export const issueMessageUserState = pgTable(
  'issue_message_user_state',
  {
    userId: textC('user_id').notNull().$type<SqliteRow<'issueMessageUserState'>['userId']>(),
    issueMessageId: textC('issue_message_id')
      .notNull()
      .$type<SqliteRow<'issueMessageUserState'>['issueMessageId']>(),
    readAt: isoTimestamp('read_at').$type<SqliteRow<'issueMessageUserState'>['readAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'issueMessageUserState'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'issue_message_user_state_pk',
      columns: [table.workspaceId, table.userId, table.issueMessageId],
    }),
  ],
)

export const issueMessages = pgTable(
  'issue_messages',
  {
    id: textC('id').notNull().$type<SqliteRow<'issueMessages'>['id']>(),
    issueId: textC('issue_id').notNull().$type<SqliteRow<'issueMessages'>['issueId']>(),
    fromAuthor: textC('from_author').notNull().$type<SqliteRow<'issueMessages'>['fromAuthor']>(),
    body: textC('body').notNull().$type<SqliteRow<'issueMessages'>['body']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'issueMessages'>['createdAt']>(),
    actor: textC('actor').$type<SqliteRow<'issueMessages'>['actor']>(),
    onBehalfOf: textC('on_behalf_of').$type<SqliteRow<'issueMessages'>['onBehalfOf']>(),
    status: textC('status')
      .notNull()
      .default(sql`'unread'`)
      .$type<SqliteRow<'issueMessages'>['status']>(),
    claimedBy: textC('claimed_by').$type<SqliteRow<'issueMessages'>['claimedBy']>(),
    claimedAt: isoTimestamp('claimed_at').$type<SqliteRow<'issueMessages'>['claimedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'issueMessages'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'issue_messages_pk', columns: [table.workspaceId, table.id] }),
    index('idx_issue_messages_issue_time').on(
      table.workspaceId,
      table.issueId,
      table.createdAt,
      table.id,
    ),
    foreignKey({
      name: 'fk_issue_messages_issue_id_issues_id_fk',
      columns: [table.workspaceId, table.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
    }).onDelete('cascade'),
  ],
)

export const issuePanelArtifacts = pgTable(
  'issue_panel_artifacts',
  {
    id: textC('id').notNull().$type<SqliteRow<'issuePanelArtifacts'>['id']>(),
    issueId: textC('issue_id').notNull().$type<SqliteRow<'issuePanelArtifacts'>['issueId']>(),
    position: int8('position').notNull().$type<SqliteRow<'issuePanelArtifacts'>['position']>(),
    path: textC('path').notNull().$type<SqliteRow<'issuePanelArtifacts'>['path']>(),
    value: jsonText('value').notNull().$type<SqliteRow<'issuePanelArtifacts'>['value']>(),
    artifactId: textC('artifact_id').$type<SqliteRow<'issuePanelArtifacts'>['artifactId']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'issuePanelArtifacts'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'issue_panel_artifacts_pk', columns: [table.workspaceId, table.id] }),
    index('idx_issue_panel_artifacts_order').on(
      table.workspaceId,
      table.issueId,
      table.position,
      table.id,
    ),
    uniqueIndex('idx_issue_panel_artifacts_path').on(table.workspaceId, table.issueId, table.path),
    index('idx_issue_panel_artifacts_file').on(table.workspaceId, table.issueId, table.artifactId),
    foreignKey({
      name: 'fk_issue_panel_artifacts_issue_id_issues_id_fk',
      columns: [table.workspaceId, table.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
    }).onDelete('cascade'),
  ],
)

export const issuePanelDeferred = pgTable(
  'issue_panel_deferred',
  {
    id: textC('id').notNull().$type<SqliteRow<'issuePanelDeferred'>['id']>(),
    issueId: textC('issue_id').notNull().$type<SqliteRow<'issuePanelDeferred'>['issueId']>(),
    position: int8('position').notNull().$type<SqliteRow<'issuePanelDeferred'>['position']>(),
    text: textC('text').notNull().$type<SqliteRow<'issuePanelDeferred'>['text']>(),
    addedAt: isoTimestamp('added_at').notNull().$type<SqliteRow<'issuePanelDeferred'>['addedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'issuePanelDeferred'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'issue_panel_deferred_pk', columns: [table.workspaceId, table.id] }),
    index('idx_issue_panel_deferred_order').on(
      table.workspaceId,
      table.issueId,
      table.position,
      table.id,
    ),
    foreignKey({
      name: 'fk_issue_panel_deferred_issue_id_issues_id_fk',
      columns: [table.workspaceId, table.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
    }).onDelete('cascade'),
  ],
)

export const issuePanelStates = pgTable(
  'issue_panel_states',
  {
    id: textC('id').notNull().$type<SqliteRow<'issuePanelStates'>['id']>(),
    text: textC('text').notNull().$type<SqliteRow<'issuePanelStates'>['text']>(),
    updatedAt: isoTimestamp('updated_at')
      .notNull()
      .$type<SqliteRow<'issuePanelStates'>['updatedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'issuePanelStates'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'issue_panel_states_pk', columns: [table.workspaceId, table.id] }),
    foreignKey({
      name: 'fk_issue_panel_states_id_issues_id_fk',
      columns: [table.workspaceId, table.id],
      foreignColumns: [issues.workspaceId, issues.id],
    }).onDelete('cascade'),
  ],
)

export const issuePanelTodos = pgTable(
  'issue_panel_todos',
  {
    id: textC('id').notNull().$type<SqliteRow<'issuePanelTodos'>['id']>(),
    issueId: textC('issue_id').notNull().$type<SqliteRow<'issuePanelTodos'>['issueId']>(),
    position: int8('position').notNull().$type<SqliteRow<'issuePanelTodos'>['position']>(),
    text: textC('text').notNull().$type<SqliteRow<'issuePanelTodos'>['text']>(),
    done: boolean('done').notNull().$type<SqliteRow<'issuePanelTodos'>['done']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'issuePanelTodos'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'issue_panel_todos_pk', columns: [table.workspaceId, table.id] }),
    index('idx_issue_panel_todos_order').on(
      table.workspaceId,
      table.issueId,
      table.position,
      table.id,
    ),
    foreignKey({
      name: 'fk_issue_panel_todos_issue_id_issues_id_fk',
      columns: [table.workspaceId, table.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
    }).onDelete('cascade'),
  ],
)

export const issueRefLetters = pgTable(
  'issue_ref_letters',
  {
    issueId: textC('issue_id').notNull().$type<SqliteRow<'issueRefLetters'>['issueId']>(),
    nextIndex: int8('next_index').notNull().$type<SqliteRow<'issueRefLetters'>['nextIndex']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'issueRefLetters'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'issue_ref_letters_pk', columns: [table.workspaceId, table.issueId] }),
  ],
)

export const issueTextRevisions = pgTable(
  'issue_text_revisions',
  {
    id: int8('id')
      .primaryKey()
      .generatedByDefaultAsIdentity()
      .$type<SqliteRow<'issueTextRevisions'>['id']>(),
    issueId: textC('issue_id').notNull().$type<SqliteRow<'issueTextRevisions'>['issueId']>(),
    field: textC('field').notNull().$type<SqliteRow<'issueTextRevisions'>['field']>(),
    body: textC('body').notNull().$type<SqliteRow<'issueTextRevisions'>['body']>(),
    source: textC('source').notNull().$type<SqliteRow<'issueTextRevisions'>['source']>(),
    restoredFrom: int8('restored_from').$type<SqliteRow<'issueTextRevisions'>['restoredFrom']>(),
    issueRevision: int8('issue_revision').$type<SqliteRow<'issueTextRevisions'>['issueRevision']>(),
    actor: textC('actor').$type<SqliteRow<'issueTextRevisions'>['actor']>(),
    onBehalfOf: textC('on_behalf_of').$type<SqliteRow<'issueTextRevisions'>['onBehalfOf']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'issueTextRevisions'>['createdAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'issueTextRevisions'>['workspaceId']>(),
  },
  (table) => [
    unique('issue_text_revisions_workspace_id_id_unique').on(table.workspaceId, table.id),
    index('idx_issue_text_revisions_issue_field').on(
      table.workspaceId,
      table.issueId,
      table.field,
      table.id,
    ),
    foreignKey({
      name: 'fk_issue_text_revisions_issue_id_issues_id_fk',
      columns: [table.workspaceId, table.issueId],
      foreignColumns: [issues.workspaceId, issues.id],
    }).onDelete('cascade'),
    check('issue_text_revisions_field', sql`field IN ('description', 'brief')`),
    check('issue_text_revisions_source', sql`source IN ('create', 'baseline', 'edit', 'restore')`),
  ],
)

export const issueUserState = pgTable(
  'issue_user_state',
  {
    userId: textC('user_id').notNull().$type<SqliteRow<'issueUserState'>['userId']>(),
    issueId: textC('issue_id').notNull().$type<SqliteRow<'issueUserState'>['issueId']>(),
    readAt: isoTimestamp('read_at').$type<SqliteRow<'issueUserState'>['readAt']>(),
    tuckedAt: isoTimestamp('tucked_at').$type<SqliteRow<'issueUserState'>['tuckedAt']>(),
    joinedAt: isoTimestamp('joined_at').$type<SqliteRow<'issueUserState'>['joinedAt']>(),
    joinedVia: textC('joined_via').$type<SqliteRow<'issueUserState'>['joinedVia']>(),
    assignedAt: isoTimestamp('assigned_at').$type<SqliteRow<'issueUserState'>['assignedAt']>(),
    assignedBy: textC('assigned_by').$type<SqliteRow<'issueUserState'>['assignedBy']>(),
    lastSentAt: isoTimestamp('last_sent_at').$type<SqliteRow<'issueUserState'>['lastSentAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'issueUserState'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'issue_user_state_pk',
      columns: [table.workspaceId, table.userId, table.issueId],
    }),
    index('idx_issue_user_state_issue').on(table.workspaceId, table.issueId),
  ],
)

export const issues = pgTable(
  'issues',
  {
    id: textC('id').notNull().$type<SqliteRow<'issues'>['id']>(),
    ownerUserId: textC('owner_user_id').notNull().$type<SqliteRow<'issues'>['ownerUserId']>(),
    visibility: textC('visibility')
      .notNull()
      .default(sql`'personal'`)
      .$type<SqliteRow<'issues'>['visibility']>(),
    createdByActor: textC('created_by_actor')
      .notNull()
      .$type<SqliteRow<'issues'>['createdByActor']>(),
    createdByOnBehalfOf:
      textC('created_by_on_behalf_of').$type<SqliteRow<'issues'>['createdByOnBehalfOf']>(),
    repoPath: textC('repo_path').notNull().$type<SqliteRow<'issues'>['repoPath']>(),
    repoId: textC('repo_id').$type<SqliteRow<'issues'>['repoId']>(),
    seq: int8('seq').notNull().$type<SqliteRow<'issues'>['seq']>(),
    title: textC('title').notNull().$type<SqliteRow<'issues'>['title']>(),
    description: textC('description')
      .notNull()
      .default(sql`''`)
      .$type<SqliteRow<'issues'>['description']>(),
    brief: textC('brief').$type<SqliteRow<'issues'>['brief']>(),
    stage: textC('stage').notNull().$type<SqliteRow<'issues'>['stage']>(),
    worktreePath: textC('worktree_path').$type<SqliteRow<'issues'>['worktreePath']>(),
    worktreePendingSince:
      isoTimestamp('worktree_pending_since').$type<SqliteRow<'issues'>['worktreePendingSince']>(),
    branch: textC('branch').$type<SqliteRow<'issues'>['branch']>(),
    parentBranch: textC('parent_branch')
      .notNull()
      .default(sql`'main'`)
      .$type<SqliteRow<'issues'>['parentBranch']>(),
    defaultAgent: textC('default_agent').notNull().$type<SqliteRow<'issues'>['defaultAgent']>(),
    defaultModel: textC('default_model')
      .notNull()
      .default(sql`'auto'`)
      .$type<SqliteRow<'issues'>['defaultModel']>(),
    defaultEffort: textC('default_effort')
      .notNull()
      .default(sql`'auto'`)
      .$type<SqliteRow<'issues'>['defaultEffort']>(),
    machineId: textC('machine_id').$type<SqliteRow<'issues'>['machineId']>(),
    cloudPlaceJson: jsonText('cloud_place_json').$type<SqliteRow<'issues'>['cloudPlaceJson']>(),
    subtaskSandbox: textC('subtask_sandbox').$type<SqliteRow<'issues'>['subtaskSandbox']>(),
    agentProfileId: textC('agent_profile_id').$type<SqliteRow<'issues'>['agentProfileId']>(),
    linearId: textC('linear_id').$type<SqliteRow<'issues'>['linearId']>(),
    linearIdentifier: textC('linear_identifier').$type<SqliteRow<'issues'>['linearIdentifier']>(),
    linearUrl: textC('linear_url').$type<SqliteRow<'issues'>['linearUrl']>(),
    suggestedStage: textC('suggested_stage').$type<SqliteRow<'issues'>['suggestedStage']>(),
    suggestedReason: textC('suggested_reason').$type<SqliteRow<'issues'>['suggestedReason']>(),
    blockedBy: jsonText('blocked_by')
      .notNull()
      .default(sql`'[]'`)
      .$type<SqliteRow<'issues'>['blockedBy']>(),
    dependencyNote: textC('dependency_note').$type<SqliteRow<'issues'>['dependencyNote']>(),
    prUrl: textC('pr_url').$type<SqliteRow<'issues'>['prUrl']>(),
    priority: int8('priority').notNull().default(2).$type<SqliteRow<'issues'>['priority']>(),
    type: textC('type').notNull().default(sql`'task'`).$type<SqliteRow<'issues'>['type']>(),
    assignee: textC('assignee').$type<SqliteRow<'issues'>['assignee']>(),
    parentId: textC('parent_id').$type<SqliteRow<'issues'>['parentId']>(),
    acceptance: textC('acceptance').$type<SqliteRow<'issues'>['acceptance']>(),
    dueAt: isoTimestamp('due_at').$type<SqliteRow<'issues'>['dueAt']>(),
    deferUntil: textC('defer_until').$type<SqliteRow<'issues'>['deferUntil']>(),
    closedReason: textC('closed_reason').$type<SqliteRow<'issues'>['closedReason']>(),
    closedAt: isoTimestamp('closed_at').$type<SqliteRow<'issues'>['closedAt']>(),
    closedByUserId: textC('closed_by_user_id').$type<SqliteRow<'issues'>['closedByUserId']>(),
    landedAt: isoTimestamp('landed_at').$type<SqliteRow<'issues'>['landedAt']>(),
    landedSha: textC('landed_sha').$type<SqliteRow<'issues'>['landedSha']>(),
    supersededBy: textC('superseded_by').$type<SqliteRow<'issues'>['supersededBy']>(),
    duplicateOf: textC('duplicate_of').$type<SqliteRow<'issues'>['duplicateOf']>(),
    sortKey: textC('sort_key').$type<SqliteRow<'issues'>['sortKey']>(),
    estimateMin: int8('estimate_min').$type<SqliteRow<'issues'>['estimateMin']>(),
    needsHuman: boolean('needs_human')
      .notNull()
      .default(false)
      .$type<SqliteRow<'issues'>['needsHuman']>(),
    humanQuestion: textC('human_question').$type<SqliteRow<'issues'>['humanQuestion']>(),
    humanQuestionOptions:
      jsonText('human_question_options').$type<SqliteRow<'issues'>['humanQuestionOptions']>(),
    humanQuestionAskedBy:
      textC('human_question_asked_by').$type<SqliteRow<'issues'>['humanQuestionAskedBy']>(),
    humanQuestionAskedAt:
      isoTimestamp('human_question_asked_at').$type<SqliteRow<'issues'>['humanQuestionAskedAt']>(),
    humanQuestionAttribution: jsonText('human_question_attribution').$type<
      SqliteRow<'issues'>['humanQuestionAttribution']
    >(),
    createdAt: isoTimestamp('created_at').notNull().$type<SqliteRow<'issues'>['createdAt']>(),
    actor: textC('actor').$type<SqliteRow<'issues'>['actor']>(),
    onBehalfOf: textC('on_behalf_of').$type<SqliteRow<'issues'>['onBehalfOf']>(),
    updatedAt: isoTimestamp('updated_at').notNull().$type<SqliteRow<'issues'>['updatedAt']>(),
    archived: boolean('archived').notNull().default(false).$type<SqliteRow<'issues'>['archived']>(),
    origin: textC('origin').notNull().default(sql`'human'`).$type<SqliteRow<'issues'>['origin']>(),
    draft: boolean('draft').notNull().default(false).$type<SqliteRow<'issues'>['draft']>(),
    audience: textC('audience')
      .notNull()
      .default(sql`'human'`)
      .$type<SqliteRow<'issues'>['audience']>(),
    deletedAt: isoTimestamp('deleted_at').$type<SqliteRow<'issues'>['deletedAt']>(),
    revision: int8('revision').notNull().default(1).$type<SqliteRow<'issues'>['revision']>(),
    coordinatorSessionId:
      textC('coordinator_session_id').$type<SqliteRow<'issues'>['coordinatorSessionId']>(),
    startedBySession: textC('started_by_session').$type<SqliteRow<'issues'>['startedBySession']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'issues'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'issues_pk', columns: [table.workspaceId, table.id] }),
    index('idx_issues_tombstones')
      .on(table.workspaceId, table.deletedAt)
      .where(sql`"deleted_at" IS NOT NULL`),
    index('idx_issues_closed_projection').on(
      table.workspaceId,
      table.id,
      table.stage,
      table.closedReason,
      table.deletedAt,
    ),
    uniqueIndex('idx_issues_repo_id_seq').on(
      table.workspaceId,
      table.repoId.asc().nullsFirst(),
      table.seq,
    ),
    index('idx_issues_children')
      .on(table.workspaceId, table.parentId)
      .where(sql`"parent_id" IS NOT NULL`),
    index('idx_issues_started_by')
      .on(table.workspaceId, table.startedBySession)
      .where(sql`"started_by_session" IS NOT NULL`),
    index('idx_issues_created_by').on(
      table.workspaceId,
      table.createdByActor,
      table.createdAt,
      table.id,
    ),
    index('idx_issues_seq').on(table.workspaceId, table.seq, table.repoPath, table.id),
    index('idx_issues_repo').on(table.workspaceId, table.repoPath),
    index('idx_issues_stage_updated').on(
      table.workspaceId,
      table.stage,
      sql`"updated_at" desc`,
      table.id,
    ),
    index('idx_issues_updated').on(table.workspaceId, table.updatedAt),
    index('idx_issues_worktree')
      .on(table.workspaceId, table.worktreePath)
      .where(sql`"worktree_path" IS NOT NULL AND "deleted_at" IS NULL`),
    index('idx_issues_worktree_folded')
      .on(table.workspaceId, sql`lower(replace("worktree_path", '/', '\\'))`)
      .where(sql`"worktree_path" IS NOT NULL AND "deleted_at" IS NULL`),
    index('idx_issues_machine')
      .on(table.workspaceId, table.machineId, table.seq)
      .where(sql`"machine_id" IS NOT NULL AND "deleted_at" IS NULL`),
    index('idx_issues_superseded_by')
      .on(table.workspaceId, table.supersededBy)
      .where(sql`"superseded_by" IS NOT NULL`),
    index('idx_issues_duplicate_of')
      .on(table.workspaceId, table.duplicateOf)
      .where(sql`"duplicate_of" IS NOT NULL`),
    index('idx_issues_agent_profile')
      .on(table.workspaceId, table.agentProfileId)
      .where(sql`"agent_profile_id" IS NOT NULL`),
    foreignKey({
      name: 'fk_issues_parent_id_issues_id_fk',
      columns: [table.workspaceId, table.parentId],
      foreignColumns: [table.workspaceId, table.id],
    }),
    foreignKey({
      name: 'fk_issues_superseded_by_issues_id_fk',
      columns: [table.workspaceId, table.supersededBy],
      foreignColumns: [table.workspaceId, table.id],
    }),
    foreignKey({
      name: 'fk_issues_duplicate_of_issues_id_fk',
      columns: [table.workspaceId, table.duplicateOf],
      foreignColumns: [table.workspaceId, table.id],
    }),
    check(
      'issues_check_1',
      sql`stage IN ('proposed', 'backlog', 'planning', 'in_progress', 'review', 'done')`,
    ),
    check('issues_check_2', sql`priority BETWEEN 0 AND 4`),
    check('issues_check_3', sql`type IN ('task', 'phase', 'decision')`),
  ],
)

export const jobs = pgTable(
  'jobs',
  {
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'jobs'>['workspaceId']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'jobs'>['kind']>(),
    jobKey: textC('job_key').notNull().$type<SqliteRow<'jobs'>['jobKey']>(),
    lane: textC('lane').notNull().default(sql`'worker'`).$type<SqliteRow<'jobs'>['lane']>(),
    dueAt: int8('due_at').$type<SqliteRow<'jobs'>['dueAt']>(),
    holder: textC('holder').$type<SqliteRow<'jobs'>['holder']>(),
    holdUntil: int8('hold_until').$type<SqliteRow<'jobs'>['holdUntil']>(),
    pendingDueAt: int8('pending_due_at').$type<SqliteRow<'jobs'>['pendingDueAt']>(),
    revision: int8('revision').notNull().default(0).$type<SqliteRow<'jobs'>['revision']>(),
    attempt: int8('attempt').notNull().default(0).$type<SqliteRow<'jobs'>['attempt']>(),
    payloadJson: jsonText('payload_json').$type<SqliteRow<'jobs'>['payloadJson']>(),
    lastError: textC('last_error').$type<SqliteRow<'jobs'>['lastError']>(),
    parkedAt: int8('parked_at').$type<SqliteRow<'jobs'>['parkedAt']>(),
    createdAt: int8('created_at').notNull().$type<SqliteRow<'jobs'>['createdAt']>(),
    updatedAt: int8('updated_at').notNull().$type<SqliteRow<'jobs'>['updatedAt']>(),
  },
  (table) => [
    primaryKey({ name: 'jobs_pk', columns: [table.workspaceId, table.kind, table.jobKey] }),
    index('idx_jobs_due').on(table.lane, table.dueAt.asc().nullsFirst()),
    index('idx_jobs_due_workspace').on(
      table.lane,
      table.workspaceId,
      table.dueAt.asc().nullsFirst(),
    ),
    index('idx_jobs_parked').on(table.kind, table.parkedAt).where(sql`parked_at IS NOT NULL`),
    index('idx_jobs_lifecycle_due')
      .on(table.kind, table.dueAt)
      .where(sql`parked_at IS NULL AND due_at IS NOT NULL`),
  ],
)

export const labels = pgTable(
  'labels',
  {
    id: int8('id').primaryKey().generatedByDefaultAsIdentity().$type<SqliteRow<'labels'>['id']>(),
    name: textC('name').notNull().$type<SqliteRow<'labels'>['name']>(),
    color: textC('color').$type<SqliteRow<'labels'>['color']>(),
    description: textC('description').$type<SqliteRow<'labels'>['description']>(),
    createdAt: isoTimestamp('created_at').notNull().$type<SqliteRow<'labels'>['createdAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'labels'>['workspaceId']>(),
  },
  (table) => [
    unique('labels_workspace_id_id_unique').on(table.workspaceId, table.id),
    uniqueIndex('idx_labels_name_nocase').on(table.workspaceId, sql`lower("name")`),
  ],
)

export const lockWaiters = pgTable(
  'lock_waiters',
  {
    id: int8('id')
      .primaryKey()
      .generatedByDefaultAsIdentity()
      .$type<SqliteRow<'lockWaiters'>['id']>(),
    repoId: textC('repo_id').notNull().$type<SqliteRow<'lockWaiters'>['repoId']>(),
    name: textC('name').notNull().$type<SqliteRow<'lockWaiters'>['name']>(),
    sessionId: textC('session_id').notNull().$type<SqliteRow<'lockWaiters'>['sessionId']>(),
    issueId: textC('issue_id').$type<SqliteRow<'lockWaiters'>['issueId']>(),
    label: textC('label').notNull().$type<SqliteRow<'lockWaiters'>['label']>(),
    ttlSeconds: int8('ttl_seconds')
      .notNull()
      .default(120)
      .$type<SqliteRow<'lockWaiters'>['ttlSeconds']>(),
    note: textC('note').$type<SqliteRow<'lockWaiters'>['note']>(),
    enqueuedAt: isoTimestamp('enqueued_at')
      .notNull()
      .$type<SqliteRow<'lockWaiters'>['enqueuedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'lockWaiters'>['workspaceId']>(),
  },
  (table) => [
    unique('lock_waiters_workspace_id_id_unique').on(table.workspaceId, table.id),
    unique('lock_waiters_workspace_id_repo_id_name_session_id_unique').on(
      table.workspaceId,
      table.repoId,
      table.name,
      table.sessionId,
    ),
    index('idx_lock_waiters_session').on(table.workspaceId, table.sessionId),
    index('idx_lock_waiters_lock').on(table.workspaceId, table.repoId, table.name, table.id),
  ],
)

export const locks = pgTable(
  'locks',
  {
    repoId: textC('repo_id').notNull().$type<SqliteRow<'locks'>['repoId']>(),
    name: textC('name').notNull().$type<SqliteRow<'locks'>['name']>(),
    holderSessionId: textC('holder_session_id').$type<SqliteRow<'locks'>['holderSessionId']>(),
    holderIssueId: textC('holder_issue_id').$type<SqliteRow<'locks'>['holderIssueId']>(),
    holderLabel: textC('holder_label').notNull().$type<SqliteRow<'locks'>['holderLabel']>(),
    note: textC('note').$type<SqliteRow<'locks'>['note']>(),
    acquiredAt: isoTimestamp('acquired_at').notNull().$type<SqliteRow<'locks'>['acquiredAt']>(),
    expiresAt: isoTimestamp('expires_at').notNull().$type<SqliteRow<'locks'>['expiresAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'locks'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'locks_pk', columns: [table.workspaceId, table.repoId, table.name] }),
    index('idx_locks_expires').on(table.workspaceId, table.expiresAt),
    index('idx_locks_holder_session').on(table.workspaceId, table.holderSessionId),
  ],
)

export const machineCommandFiles = pgTable(
  'machine_command_files',
  {
    commandId: textC('command_id').notNull().$type<SqliteRow<'machineCommandFiles'>['commandId']>(),
    name: textC('name').notNull().$type<SqliteRow<'machineCommandFiles'>['name']>(),
    size: int8('size').notNull().$type<SqliteRow<'machineCommandFiles'>['size']>(),
    sha256: textC('sha256').$type<SqliteRow<'machineCommandFiles'>['sha256']>(),
    parts: int8('parts').$type<SqliteRow<'machineCommandFiles'>['parts']>(),
    chunkBytes: int8('chunk_bytes').$type<SqliteRow<'machineCommandFiles'>['chunkBytes']>(),
    generation: int8('generation')
      .notNull()
      .default(0)
      .$type<SqliteRow<'machineCommandFiles'>['generation']>(),
    partDigests: jsonText('part_digests')
      .notNull()
      .default(sql`'[]'`)
      .$type<SqliteRow<'machineCommandFiles'>['partDigests']>(),
    storageKey: textC('storage_key')
      .notNull()
      .$type<SqliteRow<'machineCommandFiles'>['storageKey']>(),
    createdAt: int8('created_at').notNull().$type<SqliteRow<'machineCommandFiles'>['createdAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'machineCommandFiles'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'machine_command_files_pk',
      columns: [table.workspaceId, table.commandId, table.name],
    }),
    index('idx_machine_command_files_key').on(table.workspaceId, table.storageKey),
  ],
)

export const machineCommandHeads = pgTable(
  'machine_command_heads',
  {
    machineId: textC('machine_id').notNull().$type<SqliteRow<'machineCommandHeads'>['machineId']>(),
    epoch: int8('epoch').notNull().default(0).$type<SqliteRow<'machineCommandHeads'>['epoch']>(),
    lastSeq: int8('last_seq')
      .notNull()
      .default(0)
      .$type<SqliteRow<'machineCommandHeads'>['lastSeq']>(),
    offered: int8('offered')
      .notNull()
      .default(0)
      .$type<SqliteRow<'machineCommandHeads'>['offered']>(),
    received: int8('received')
      .notNull()
      .default(0)
      .$type<SqliteRow<'machineCommandHeads'>['received']>(),
    databaseId: textC('database_id').$type<SqliteRow<'machineCommandHeads'>['databaseId']>(),
    updatedAt: int8('updated_at').notNull().$type<SqliteRow<'machineCommandHeads'>['updatedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'machineCommandHeads'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'machine_command_heads_pk', columns: [table.workspaceId, table.machineId] }),
  ],
)

export const machineCommands = pgTable(
  'machine_commands',
  {
    id: textC('id').notNull().$type<SqliteRow<'machineCommands'>['id']>(),
    machineId: textC('machine_id').notNull().$type<SqliteRow<'machineCommands'>['machineId']>(),
    seq: int8('seq').notNull().$type<SqliteRow<'machineCommands'>['seq']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'machineCommands'>['kind']>(),
    partitionKey: textC('partition_key')
      .notNull()
      .$type<SqliteRow<'machineCommands'>['partitionKey']>(),
    bodyJson: jsonText('body_json').notNull().$type<SqliteRow<'machineCommands'>['bodyJson']>(),
    onBehalfOf: textC('on_behalf_of').$type<SqliteRow<'machineCommands'>['onBehalfOf']>(),
    startBy: int8('start_by').$type<SqliteRow<'machineCommands'>['startBy']>(),
    runIfJson: jsonText('run_if_json').$type<SqliteRow<'machineCommands'>['runIfJson']>(),
    state: textC('state').notNull().$type<SqliteRow<'machineCommands'>['state']>(),
    reason: textC('reason').$type<SqliteRow<'machineCommands'>['reason']>(),
    resultJson: jsonText('result_json').$type<SqliteRow<'machineCommands'>['resultJson']>(),
    cancelRequested: boolean('cancel_requested')
      .notNull()
      .default(false)
      .$type<SqliteRow<'machineCommands'>['cancelRequested']>(),
    filesClosed: boolean('files_closed')
      .notNull()
      .default(false)
      .$type<SqliteRow<'machineCommands'>['filesClosed']>(),
    afterSeq: int8('after_seq').$type<SqliteRow<'machineCommands'>['afterSeq']>(),
    epoch: int8('epoch').$type<SqliteRow<'machineCommands'>['epoch']>(),
    createdAt: int8('created_at').notNull().$type<SqliteRow<'machineCommands'>['createdAt']>(),
    updatedAt: int8('updated_at').notNull().$type<SqliteRow<'machineCommands'>['updatedAt']>(),
    sentAt: int8('sent_at').$type<SqliteRow<'machineCommands'>['sentAt']>(),
    endedAt: int8('ended_at').$type<SqliteRow<'machineCommands'>['endedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'machineCommands'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'machine_commands_pk', columns: [table.workspaceId, table.id] }),
    uniqueIndex('idx_machine_commands_seq').on(table.workspaceId, table.machineId, table.seq),
    index('idx_machine_commands_machine_state').on(
      table.workspaceId,
      table.machineId,
      table.state,
      table.seq,
    ),
    index('idx_machine_commands_state_start_by').on(table.workspaceId, table.state, table.startBy),
    index('idx_machine_commands_state_ended').on(table.workspaceId, table.state, table.endedAt),
    index('idx_machine_commands_partition_kind').on(
      table.workspaceId,
      table.partitionKey,
      table.kind,
      table.createdAt,
    ),
  ],
)

export const machineLinks = pgTable(
  'machine_links',
  {
    machineId: textC('machine_id').notNull().$type<SqliteRow<'machineLinks'>['machineId']>(),
    holder: textC('holder').notNull().$type<SqliteRow<'machineLinks'>['holder']>(),
    address: textC('address').notNull().$type<SqliteRow<'machineLinks'>['address']>(),
    attachedAt: int8('attached_at').notNull().$type<SqliteRow<'machineLinks'>['attachedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'machineLinks'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'machine_links_pk', columns: [table.workspaceId, table.machineId] }),
  ],
)

export const machineMoves = pgTable(
  'machine_moves',
  {
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'machineMoves'>['workspaceId']>(),
    id: textC('id').notNull().$type<SqliteRow<'machineMoves'>['id']>(),
    sessionId: textC('session_id').notNull().$type<SqliteRow<'machineMoves'>['sessionId']>(),
    sourceMachineId: textC('source_machine_id')
      .notNull()
      .$type<SqliteRow<'machineMoves'>['sourceMachineId']>(),
    targetMachineId: textC('target_machine_id')
      .notNull()
      .$type<SqliteRow<'machineMoves'>['targetMachineId']>(),
    step: textC('step').notNull().$type<SqliteRow<'machineMoves'>['step']>(),
    round: int8('round').notNull().$type<SqliteRow<'machineMoves'>['round']>(),
    outcome: textC('outcome').$type<SqliteRow<'machineMoves'>['outcome']>(),
    reason: textC('reason').$type<SqliteRow<'machineMoves'>['reason']>(),
    requestedBy: textC('requested_by').notNull().$type<SqliteRow<'machineMoves'>['requestedBy']>(),
    accountableMember: textC('accountable_member')
      .notNull()
      .$type<SqliteRow<'machineMoves'>['accountableMember']>(),
    effectId: textC('effect_id').notNull().$type<SqliteRow<'machineMoves'>['effectId']>(),
    sourceRepoPath: textC('source_repo_path')
      .notNull()
      .$type<SqliteRow<'machineMoves'>['sourceRepoPath']>(),
    targetRepoPath: textC('target_repo_path').$type<SqliteRow<'machineMoves'>['targetRepoPath']>(),
    targetCwd: textC('target_cwd').$type<SqliteRow<'machineMoves'>['targetCwd']>(),
    sourceAbort: textC('source_abort').$type<SqliteRow<'machineMoves'>['sourceAbort']>(),
    targetAbort: textC('target_abort').$type<SqliteRow<'machineMoves'>['targetAbort']>(),
    createdAt: int8('created_at').notNull().$type<SqliteRow<'machineMoves'>['createdAt']>(),
    updatedAt: int8('updated_at').notNull().$type<SqliteRow<'machineMoves'>['updatedAt']>(),
  },
  (table) => [
    primaryKey({ name: 'machine_moves_pk', columns: [table.workspaceId, table.id] }),
    index('idx_machine_moves_ended')
      .on(table.workspaceId, table.updatedAt, table.id)
      .where(sql`"outcome" IS NOT NULL`),
    uniqueIndex('machine_moves_open_session')
      .on(table.workspaceId, table.sessionId)
      .where(sql`"outcome" IS NULL`),
  ],
)

export const machineNudges = pgTable(
  'machine_nudges',
  {
    machineId: textC('machine_id').notNull().$type<SqliteRow<'machineNudges'>['machineId']>(),
    topic: textC('topic').notNull().$type<SqliteRow<'machineNudges'>['topic']>(),
    version: int8('version').notNull().default(0).$type<SqliteRow<'machineNudges'>['version']>(),
    updatedAt: int8('updated_at').notNull().$type<SqliteRow<'machineNudges'>['updatedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'machineNudges'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'machine_nudges_pk',
      columns: [table.workspaceId, table.machineId, table.topic],
    }),
  ],
)

export const machinePairingCodes = pgTable(
  'machine_pairing_codes',
  {
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'machinePairingCodes'>['workspaceId']>(),
    codeHash: textC('code_hash').notNull().$type<SqliteRow<'machinePairingCodes'>['codeHash']>(),
    grantJson: jsonText('grant_json')
      .notNull()
      .$type<SqliteRow<'machinePairingCodes'>['grantJson']>(),
    createdAt: int8('created_at').notNull().$type<SqliteRow<'machinePairingCodes'>['createdAt']>(),
    expiresAt: int8('expires_at').notNull().$type<SqliteRow<'machinePairingCodes'>['expiresAt']>(),
  },
  (table) => [
    primaryKey({ name: 'machine_pairing_codes_pk', columns: [table.workspaceId, table.codeHash] }),
    index('idx_machine_pairing_codes_expiry').on(table.workspaceId, table.expiresAt),
  ],
)

export const machineQuotaReadings = pgTable(
  'machine_quota_readings',
  {
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'machineQuotaReadings'>['workspaceId']>(),
    machineId: textC('machine_id')
      .notNull()
      .$type<SqliteRow<'machineQuotaReadings'>['machineId']>(),
    body: jsonText('body').notNull().$type<SqliteRow<'machineQuotaReadings'>['body']>(),
    reportedAt: isoTimestamp('reported_at')
      .notNull()
      .$type<SqliteRow<'machineQuotaReadings'>['reportedAt']>(),
  },
  (table) => [
    primaryKey({
      name: 'machine_quota_readings_pk',
      columns: [table.workspaceId, table.machineId],
    }),
  ],
)

export const machineReportHeads = pgTable(
  'machine_report_heads',
  {
    machineId: textC('machine_id').notNull().$type<SqliteRow<'machineReportHeads'>['machineId']>(),
    databaseId: textC('database_id').$type<SqliteRow<'machineReportHeads'>['databaseId']>(),
    epoch: int8('epoch').notNull().default(0).$type<SqliteRow<'machineReportHeads'>['epoch']>(),
    savedThrough: int8('saved_through')
      .notNull()
      .default(0)
      .$type<SqliteRow<'machineReportHeads'>['savedThrough']>(),
    updatedAt: int8('updated_at').notNull().$type<SqliteRow<'machineReportHeads'>['updatedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'machineReportHeads'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'machine_report_heads_pk', columns: [table.workspaceId, table.machineId] }),
  ],
)

export const machineReportValues = pgTable(
  'machine_report_values',
  {
    machineId: textC('machine_id').notNull().$type<SqliteRow<'machineReportValues'>['machineId']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'machineReportValues'>['kind']>(),
    valueKey: textC('value_key').notNull().$type<SqliteRow<'machineReportValues'>['valueKey']>(),
    epoch: int8('epoch').notNull().$type<SqliteRow<'machineReportValues'>['epoch']>(),
    seq: int8('seq').notNull().$type<SqliteRow<'machineReportValues'>['seq']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'machineReportValues'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'machine_report_values_pk',
      columns: [table.workspaceId, table.machineId, table.kind, table.valueKey],
    }),
  ],
)

export const machineReportsParked = pgTable(
  'machine_reports_parked',
  {
    machineId: textC('machine_id')
      .notNull()
      .$type<SqliteRow<'machineReportsParked'>['machineId']>(),
    epoch: int8('epoch').notNull().$type<SqliteRow<'machineReportsParked'>['epoch']>(),
    seq: int8('seq').notNull().$type<SqliteRow<'machineReportsParked'>['seq']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'machineReportsParked'>['kind']>(),
    body: textC('body').notNull().$type<SqliteRow<'machineReportsParked'>['body']>(),
    error: textC('error').notNull().$type<SqliteRow<'machineReportsParked'>['error']>(),
    parkedAt: int8('parked_at').notNull().$type<SqliteRow<'machineReportsParked'>['parkedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'machineReportsParked'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'machine_reports_parked_pk',
      columns: [table.workspaceId, table.machineId, table.epoch, table.seq],
    }),
    index('idx_machine_reports_parked_kind_order').on(
      table.workspaceId,
      table.kind,
      table.machineId,
      table.epoch,
      table.seq,
    ),
  ],
)

export const machineSettingState = pgTable(
  'machine_setting_state',
  {
    machineId: textC('machine_id').notNull().$type<SqliteRow<'machineSettingState'>['machineId']>(),
    scope: textC('scope').notNull().$type<SqliteRow<'machineSettingState'>['scope']>(),
    scopeId: textC('scope_id').notNull().$type<SqliteRow<'machineSettingState'>['scopeId']>(),
    key: textC('key').notNull().$type<SqliteRow<'machineSettingState'>['key']>(),
    sentRevision: int8('sent_revision')
      .notNull()
      .default(0)
      .$type<SqliteRow<'machineSettingState'>['sentRevision']>(),
    observedRevision: int8('observed_revision')
      .notNull()
      .default(0)
      .$type<SqliteRow<'machineSettingState'>['observedRevision']>(),
    outcome: textC('outcome').$type<SqliteRow<'machineSettingState'>['outcome']>(),
    reason: textC('reason').$type<SqliteRow<'machineSettingState'>['reason']>(),
    observedAt: isoTimestamp('observed_at').$type<SqliteRow<'machineSettingState'>['observedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'machineSettingState'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'machine_setting_state_pk',
      columns: [table.workspaceId, table.machineId, table.scope, table.scopeId, table.key],
    }),
  ],
)

export const machines = pgTable(
  'machines',
  {
    revokedAt: isoTimestamp('revoked_at').$type<SqliteRow<'machines'>['revokedAt']>(),
    supersededBy: textC('superseded_by').$type<SqliteRow<'machines'>['supersededBy']>(),
    id: textC('id').notNull().$type<SqliteRow<'machines'>['id']>(),
    name: textC('name').notNull().$type<SqliteRow<'machines'>['name']>(),
    hostname: textC('hostname').notNull().$type<SqliteRow<'machines'>['hostname']>(),
    tokenHash: textC('token_hash').notNull().$type<SqliteRow<'machines'>['tokenHash']>(),
    credentialKind: textC('credential_kind')
      .notNull()
      .default(sql`'bearer-hash'`)
      .$type<SqliteRow<'machines'>['credentialKind']>(),
    publicKey: textC('public_key').$type<SqliteRow<'machines'>['publicKey']>(),
    createdAt: isoTimestamp('created_at').notNull().$type<SqliteRow<'machines'>['createdAt']>(),
    lastSeenAt: isoTimestamp('last_seen_at').notNull().$type<SqliteRow<'machines'>['lastSeenAt']>(),
    inventoryJson: jsonText('inventory_json').$type<SqliteRow<'machines'>['inventoryJson']>(),
    harnessVersionsJson:
      jsonText('harness_versions_json').$type<SqliteRow<'machines'>['harnessVersionsJson']>(),
    harnessDescriptors:
      jsonText('harness_descriptors').$type<SqliteRow<'machines'>['harnessDescriptors']>(),
    conversationScanDiagnostics: jsonText('conversation_scan_diagnostics').$type<
      SqliteRow<'machines'>['conversationScanDiagnostics']
    >(),
    podiumManaged: boolean('podium_managed')
      .notNull()
      .default(true)
      .$type<SqliteRow<'machines'>['podiumManaged']>(),
    updateChannel: textC('update_channel')
      .notNull()
      .default(sql`'stable'`)
      .$type<SqliteRow<'machines'>['updateChannel']>(),
    updateChannelOverride:
      textC('update_channel_override').$type<SqliteRow<'machines'>['updateChannelOverride']>(),
    appVersion: textC('app_version').$type<SqliteRow<'machines'>['appVersion']>(),
    wireSchemaDigest:
      textC('wire_schema_digest').$type<SqliteRow<'machines'>['wireSchemaDigest']>(),
    installKind: textC('install_kind').$type<SqliteRow<'machines'>['installKind']>(),
    deliveryCapsJson:
      jsonText('delivery_caps_json').$type<SqliteRow<'machines'>['deliveryCapsJson']>(),
    logLevelJson: jsonText('log_level_json').$type<SqliteRow<'machines'>['logLevelJson']>(),
    logLevelRevision: int8('log_level_revision')
      .notNull()
      .default(0)
      .$type<SqliteRow<'machines'>['logLevelRevision']>(),
    presenceSource: textC('presence_source').$type<SqliteRow<'machines'>['presenceSource']>(),
    serviceAssignmentJson: jsonText('service_assignment_json')
      .notNull()
      .default(sql`'{"server":false,"agentExecution":true}'`)
      .$type<SqliteRow<'machines'>['serviceAssignmentJson']>(),
    assignmentEvidenceJson: jsonText('assignment_evidence_json').$type<
      SqliteRow<'machines'>['assignmentEvidenceJson']
    >(),
    availabilityJson:
      jsonText('availability_json').$type<SqliteRow<'machines'>['availabilityJson']>(),
    serviceReportJson:
      jsonText('service_report_json').$type<SqliteRow<'machines'>['serviceReportJson']>(),
    buildReportedAt:
      isoTimestamp('build_reported_at').$type<SqliteRow<'machines'>['buildReportedAt']>(),
    componentsJson: jsonText('components_json').$type<SqliteRow<'machines'>['componentsJson']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'machines'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'machines_pk', columns: [table.workspaceId, table.id] }),
    check(
      'machines_credential_material',
      sql`(
  ("credential_kind" = 'bearer-hash' AND "token_hash" <> '' AND "public_key" IS NULL)
  OR ("credential_kind" = 'ed25519' AND "token_hash" = '' AND "public_key" IS NOT NULL
      AND length("public_key") = 51 AND substr("public_key", 1, 8) = 'ed25519:')
  OR ("credential_kind" = 'pending' AND "token_hash" = '' AND "public_key" IS NULL)
)`,
    ),
  ],
)

export const maintenanceCommands = pgTable(
  'maintenance_commands',
  {
    jobKind: textC('job_kind').notNull().$type<SqliteRow<'maintenanceCommands'>['jobKind']>(),
    runKey: textC('run_key').notNull().$type<SqliteRow<'maintenanceCommands'>['runKey']>(),
    resultJson: jsonText('result_json')
      .notNull()
      .$type<SqliteRow<'maintenanceCommands'>['resultJson']>(),
    appliedAt: isoTimestamp('applied_at')
      .notNull()
      .$type<SqliteRow<'maintenanceCommands'>['appliedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'maintenanceCommands'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'maintenance_commands_pk',
      columns: [table.workspaceId, table.jobKind, table.runKey],
    }),
    index('idx_maintenance_commands_applied_at').on(
      table.workspaceId,
      table.appliedAt,
      table.jobKind,
      table.runKey,
    ),
  ],
)

export const memberWindowPresence = pgTable(
  'member_window_presence',
  {
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'memberWindowPresence'>['workspaceId']>(),
    memberId: textC('member_id').notNull().$type<SqliteRow<'memberWindowPresence'>['memberId']>(),
    leasesJson: jsonText('leases_json')
      .notNull()
      .$type<SqliteRow<'memberWindowPresence'>['leasesJson']>(),
    expiresAt: int8('expires_at').notNull().$type<SqliteRow<'memberWindowPresence'>['expiresAt']>(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.memberId] })],
)

export const memoryFactEvidence = pgTable(
  'memory_fact_evidence',
  {
    id: textC('id').notNull().$type<SqliteRow<'memoryFactEvidence'>['id']>(),
    factId: textC('fact_id').notNull().$type<SqliteRow<'memoryFactEvidence'>['factId']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'memoryFactEvidence'>['kind']>(),
    at: isoTimestamp('at').notNull().$type<SqliteRow<'memoryFactEvidence'>['at']>(),
    atMs: int8('at_ms').notNull().$type<SqliteRow<'memoryFactEvidence'>['atMs']>(),
    sessionId: textC('session_id').$type<SqliteRow<'memoryFactEvidence'>['sessionId']>(),
    messageId: textC('message_id').$type<SqliteRow<'memoryFactEvidence'>['messageId']>(),
    saidByPerson: boolean('said_by_person')
      .notNull()
      .$type<SqliteRow<'memoryFactEvidence'>['saidByPerson']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'memoryFactEvidence'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'memory_fact_evidence_pk', columns: [table.workspaceId, table.id] }),
    index('idx_memory_fact_evidence_fact').on(table.workspaceId, table.factId, table.at),
    index('idx_memory_fact_evidence_session').on(table.workspaceId, table.sessionId, table.atMs),
  ],
)

export const memoryFacts = pgTable(
  'memory_facts',
  {
    id: textC('id').notNull().$type<SqliteRow<'memoryFacts'>['id']>(),
    ownerUserId: textC('owner_user_id').notNull().$type<SqliteRow<'memoryFacts'>['ownerUserId']>(),
    scope: textC('scope').notNull().$type<SqliteRow<'memoryFacts'>['scope']>(),
    botId: textC('bot_id').notNull().$type<SqliteRow<'memoryFacts'>['botId']>(),
    tier: textC('tier').notNull().$type<SqliteRow<'memoryFacts'>['tier']>(),
    text: textC('text').notNull().$type<SqliteRow<'memoryFacts'>['text']>(),
    normalized: textC('normalized').notNull().$type<SqliteRow<'memoryFacts'>['normalized']>(),
    saidByPerson: boolean('said_by_person')
      .notNull()
      .$type<SqliteRow<'memoryFacts'>['saidByPerson']>(),
    learnedBySessionId:
      textC('learned_by_session_id').$type<SqliteRow<'memoryFacts'>['learnedBySessionId']>(),
    learnedByName: textC('learned_by_name').$type<SqliteRow<'memoryFacts'>['learnedByName']>(),
    createdAt: isoTimestamp('created_at').notNull().$type<SqliteRow<'memoryFacts'>['createdAt']>(),
    halfLifeMs: int8('half_life_ms').$type<SqliteRow<'memoryFacts'>['halfLifeMs']>(),
    reinforcedAtMs: int8('reinforced_at_ms')
      .notNull()
      .$type<SqliteRow<'memoryFacts'>['reinforcedAtMs']>(),
    fadesAtMs: int8('fades_at_ms').$type<SqliteRow<'memoryFacts'>['fadesAtMs']>(),
    replacedBy: textC('replaced_by').$type<SqliteRow<'memoryFacts'>['replacedBy']>(),
    validUntil: isoTimestamp('valid_until').$type<SqliteRow<'memoryFacts'>['validUntil']>(),
    pinned: boolean('pinned').notNull().$type<SqliteRow<'memoryFacts'>['pinned']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'memoryFacts'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'memory_facts_pk', columns: [table.workspaceId, table.id] }),
    index('idx_memory_facts_owner').on(
      table.workspaceId,
      table.ownerUserId,
      table.scope,
      table.botId,
      table.tier,
      table.fadesAtMs,
    ),
    index('idx_memory_facts_owner_id').on(table.workspaceId, table.ownerUserId, table.id),
    index('idx_memory_facts_normalized').on(table.workspaceId, table.ownerUserId, table.normalized),
    index('idx_memory_facts_created').on(table.workspaceId, table.createdAt, table.id),
  ],
)

export const messageReads = pgTable(
  'message_reads',
  {
    messageId: textC('message_id').notNull().$type<SqliteRow<'messageReads'>['messageId']>(),
    sessionId: textC('session_id').notNull().$type<SqliteRow<'messageReads'>['sessionId']>(),
    readAt: isoTimestamp('read_at').notNull().$type<SqliteRow<'messageReads'>['readAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'messageReads'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'message_reads_pk',
      columns: [table.workspaceId, table.messageId, table.sessionId],
    }),
    index('idx_message_reads_session').on(table.workspaceId, table.sessionId),
  ],
)

export const messageSpawnBudgets = pgTable(
  'message_spawn_budgets',
  {
    issueKey: textC('issue_key').notNull().$type<SqliteRow<'messageSpawnBudgets'>['issueKey']>(),
    day: textC('day').notNull().$type<SqliteRow<'messageSpawnBudgets'>['day']>(),
    count: int8('count').notNull().$type<SqliteRow<'messageSpawnBudgets'>['count']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'messageSpawnBudgets'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'message_spawn_budgets_pk',
      columns: [table.workspaceId, table.issueKey, table.day],
    }),
  ],
)

export const messageWakeCooldowns = pgTable(
  'message_wake_cooldowns',
  {
    key: textC('key').notNull().$type<SqliteRow<'messageWakeCooldowns'>['key']>(),
    attemptedAt: isoTimestamp('attempted_at')
      .notNull()
      .$type<SqliteRow<'messageWakeCooldowns'>['attemptedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'messageWakeCooldowns'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'message_wake_cooldowns_pk', columns: [table.workspaceId, table.key] }),
  ],
)

export const messages = pgTable(
  'messages',
  {
    id: textC('id').notNull().$type<SqliteRow<'messages'>['id']>(),
    threadId: textC('thread_id').notNull().$type<SqliteRow<'messages'>['threadId']>(),
    inReplyTo: textC('in_reply_to').$type<SqliteRow<'messages'>['inReplyTo']>(),
    fromKind: textC('from_kind').notNull().$type<SqliteRow<'messages'>['fromKind']>(),
    fromSession: textC('from_session').$type<SqliteRow<'messages'>['fromSession']>(),
    fromIssue: textC('from_issue').$type<SqliteRow<'messages'>['fromIssue']>(),
    actorKind: textC('actor_kind').$type<SqliteRow<'messages'>['actorKind']>(),
    actorId: textC('actor_id').$type<SqliteRow<'messages'>['actorId']>(),
    onBehalfOf: textC('on_behalf_of').$type<SqliteRow<'messages'>['onBehalfOf']>(),
    delegationRef: textC('delegation_ref').$type<SqliteRow<'messages'>['delegationRef']>(),
    toKind: textC('to_kind').notNull().$type<SqliteRow<'messages'>['toKind']>(),
    toId: textC('to_id').$type<SqliteRow<'messages'>['toId']>(),
    kind: textC('kind').notNull().default(sql`'message'`).$type<SqliteRow<'messages'>['kind']>(),
    urgency: textC('urgency')
      .notNull()
      .default(sql`'fyi'`)
      .$type<SqliteRow<'messages'>['urgency']>(),
    lifecycle: textC('lifecycle')
      .notNull()
      .default(sql`'wait'`)
      .$type<SqliteRow<'messages'>['lifecycle']>(),
    body: textC('body').notNull().$type<SqliteRow<'messages'>['body']>(),
    attachmentsJson: jsonText('attachments_json').$type<SqliteRow<'messages'>['attachmentsJson']>(),
    expiresAt: isoTimestamp('expires_at').$type<SqliteRow<'messages'>['expiresAt']>(),
    createdAt: isoTimestamp('created_at').notNull().$type<SqliteRow<'messages'>['createdAt']>(),
    deliveryStatus: textC('delivery_status')
      .notNull()
      .default(sql`'stored'`)
      .$type<SqliteRow<'messages'>['deliveryStatus']>(),
    deliveryHeld: textC('delivery_held').$type<SqliteRow<'messages'>['deliveryHeld']>(),
    deliveredAt: isoTimestamp('delivered_at').$type<SqliteRow<'messages'>['deliveredAt']>(),
    deliveredTo: textC('delivered_to').$type<SqliteRow<'messages'>['deliveredTo']>(),
    ackedBy: textC('acked_by').$type<SqliteRow<'messages'>['ackedBy']>(),
    hop: int8('hop').notNull().default(0).$type<SqliteRow<'messages'>['hop']>(),
    clampedFrom: jsonText('clamped_from').$type<SqliteRow<'messages'>['clampedFrom']>(),
    remindedAt: isoTimestamp('reminded_at').$type<SqliteRow<'messages'>['remindedAt']>(),
    fromName: textC('from_name').$type<SqliteRow<'messages'>['fromName']>(),
    readAt: isoTimestamp('read_at').$type<SqliteRow<'messages'>['readAt']>(),
    injectedAt: isoTimestamp('injected_at').$type<SqliteRow<'messages'>['injectedAt']>(),
    deliveryDeferredAt:
      isoTimestamp('delivery_deferred_at').$type<SqliteRow<'messages'>['deliveryDeferredAt']>(),
    deliveryDeferredReason: textC('delivery_deferred_reason').$type<
      SqliteRow<'messages'>['deliveryDeferredReason']
    >(),
    deadLetteredAt:
      isoTimestamp('dead_lettered_at').$type<SqliteRow<'messages'>['deadLetteredAt']>(),
    expectsResponse: boolean('expects_response')
      .notNull()
      .default(false)
      .$type<SqliteRow<'messages'>['expectsResponse']>(),
    factKey: textC('fact_key').$type<SqliteRow<'messages'>['factKey']>(),
    factTarget: textC('fact_target').$type<SqliteRow<'messages'>['factTarget']>(),
    transcriptItemId:
      textC('transcript_item_id').$type<SqliteRow<'messages'>['transcriptItemId']>(),
    transcriptItemCursor:
      textC('transcript_item_cursor').$type<SqliteRow<'messages'>['transcriptItemCursor']>(),
    harnessRefJson: jsonText('harness_ref_json').$type<SqliteRow<'messages'>['harnessRefJson']>(),
    noticeDismissedAt:
      isoTimestamp('notice_dismissed_at').$type<SqliteRow<'messages'>['noticeDismissedAt']>(),
    retractRequestedAt:
      isoTimestamp('retract_requested_at').$type<SqliteRow<'messages'>['retractRequestedAt']>(),
    context: textC('context').$type<SqliteRow<'messages'>['context']>(),
    contextAt: isoTimestamp('context_at').$type<SqliteRow<'messages'>['contextAt']>(),
    focusJson: jsonText('focus_json').$type<SqliteRow<'messages'>['focusJson']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'messages'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'messages_pk', columns: [table.workspaceId, table.id] }),
    index('idx_messages_delivered_to_time').on(
      table.workspaceId,
      table.deliveredTo,
      table.createdAt,
      table.id,
    ),
    index('idx_messages_open_chat')
      .on(table.workspaceId, table.createdAt)
      .where(
        sql`"from_kind" = 'operator' AND "to_kind" = 'session' AND "notice_dismissed_at" IS NULL AND "delivery_status" NOT IN ('confirmed', 'cancelled')`,
      ),
    index('idx_messages_from_session_time').on(
      table.workspaceId,
      table.fromSession,
      table.createdAt,
      table.id,
    ),
    index('idx_messages_from_issue')
      .on(table.workspaceId, table.fromIssue, table.createdAt, table.id)
      .where(sql`"from_issue" IS NOT NULL`),
    index('idx_messages_recipient_time').on(
      table.workspaceId,
      table.toKind,
      table.toId,
      table.createdAt,
      table.id,
    ),
    index('idx_messages_reply')
      .on(table.workspaceId, table.inReplyTo, table.kind)
      .where(sql`"in_reply_to" IS NOT NULL`),
    index('idx_messages_thread').on(table.workspaceId, table.threadId),
    index('idx_messages_recipient_delivery').on(
      table.workspaceId,
      table.toKind,
      table.toId,
      table.deliveryStatus,
      table.createdAt,
      table.id,
    ),
    index('idx_messages_delivery_order').on(
      table.workspaceId,
      table.deliveryStatus,
      table.createdAt,
      table.id,
    ),
    index('idx_messages_delivery_expiry_explicit').on(
      table.workspaceId,
      table.deliveryStatus,
      table.expiresAt.asc().nullsFirst(),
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
    index('idx_messages_recipient_no_id')
      .using('btree', table.workspaceId, table.toKind, table.createdAt, table.id)
      .where(sql`"to_id" IS NULL`),
    check('messages_check_5', sql`from_kind IN ('operator','agent','system')`),
    check('messages_check_6', sql`to_kind IN ('issue','session','operator')`),
    check('messages_check_7', sql`kind IN ('message','ack','notification','question')`),
    check('messages_check_8', sql`urgency IN ('fyi','next-turn','interrupt')`),
    check('messages_check_9', sql`lifecycle IN ('wait','wake')`),
    check(
      'messages_delivery_status',
      sql`delivery_status IN ('stored','dispatched','reached-machine','typing','typed','accepted','confirmed','cancelled','failed','expired','unknown')`,
    ),
    check('messages_delivery_held', sql`delivery_held IN ('memory','durable')`),
  ],
)

export const meta = pgTable('meta', {
  key: textC('key').primaryKey().$type<SqliteRow<'meta'>['key']>(),
  value: textC('value').notNull().$type<SqliteRow<'meta'>['value']>(),
})

export const nativeLoginAttempts = pgTable(
  'native_login_attempts',
  {
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'nativeLoginAttempts'>['workspaceId']>(),
    userId: textC('user_id').notNull().$type<SqliteRow<'nativeLoginAttempts'>['userId']>(),
    harness: textC('harness').notNull().$type<SqliteRow<'nativeLoginAttempts'>['harness']>(),
    machineId: textC('machine_id').notNull().$type<SqliteRow<'nativeLoginAttempts'>['machineId']>(),
    sessionId: textC('session_id').notNull().$type<SqliteRow<'nativeLoginAttempts'>['sessionId']>(),
    state: textC('state').notNull().$type<SqliteRow<'nativeLoginAttempts'>['state']>(),
    error: textC('error').$type<SqliteRow<'nativeLoginAttempts'>['error']>(),
    updatedAt: int8('updated_at').notNull().$type<SqliteRow<'nativeLoginAttempts'>['updatedAt']>(),
  },
  (table) => [
    primaryKey({
      name: 'native_login_attempts_pk',
      columns: [table.workspaceId, table.userId, table.harness],
    }),
    index('idx_native_login_attempts_session').on(table.workspaceId, table.sessionId),
    index('idx_native_login_attempts_machine').on(table.workspaceId, table.machineId),
    check(
      'native_login_attempts_state',
      sql`state IN ('running', 'refreshing', 'succeeded', 'failed')`,
    ),
  ],
)

export const nativeLoginOptIns = pgTable(
  'native_login_opt_ins',
  {
    ownerUserId: textC('owner_user_id')
      .notNull()
      .$type<SqliteRow<'nativeLoginOptIns'>['ownerUserId']>(),
    harness: textC('harness').notNull().$type<SqliteRow<'nativeLoginOptIns'>['harness']>(),
    fingerprint: textC('fingerprint')
      .notNull()
      .$type<SqliteRow<'nativeLoginOptIns'>['fingerprint']>(),
    enabled: int8('enabled').notNull().$type<SqliteRow<'nativeLoginOptIns'>['enabled']>(),
    revision: int8('revision').notNull().$type<SqliteRow<'nativeLoginOptIns'>['revision']>(),
    updatedAt: isoTimestamp('updated_at')
      .notNull()
      .$type<SqliteRow<'nativeLoginOptIns'>['updatedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'nativeLoginOptIns'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'native_login_opt_ins_pk',
      columns: [table.workspaceId, table.ownerUserId, table.harness, table.fingerprint],
    }),
  ],
)

export const nativeLoginTransfers = pgTable(
  'native_login_transfers',
  {
    ownerUserId: textC('owner_user_id')
      .notNull()
      .$type<SqliteRow<'nativeLoginTransfers'>['ownerUserId']>(),
    harness: textC('harness').notNull().$type<SqliteRow<'nativeLoginTransfers'>['harness']>(),
    fingerprint: textC('fingerprint')
      .notNull()
      .$type<SqliteRow<'nativeLoginTransfers'>['fingerprint']>(),
    machineId: textC('machine_id')
      .notNull()
      .$type<SqliteRow<'nativeLoginTransfers'>['machineId']>(),
    outcome: textC('outcome').notNull().$type<SqliteRow<'nativeLoginTransfers'>['outcome']>(),
    revision: int8('revision').notNull().$type<SqliteRow<'nativeLoginTransfers'>['revision']>(),
    at: textC('at').notNull().$type<SqliteRow<'nativeLoginTransfers'>['at']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'nativeLoginTransfers'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'native_login_transfers_pk',
      columns: [
        table.workspaceId,
        table.ownerUserId,
        table.harness,
        table.fingerprint,
        table.machineId,
      ],
    }),
    check('native_login_transfers_outcome', sql`outcome IN ('installed', 'preserved')`),
  ],
)

export const notices = pgTable(
  'notices',
  {
    id: textC('id').notNull().$type<SqliteRow<'notices'>['id']>(),
    recipientUserId: textC('recipient_user_id')
      .notNull()
      .$type<SqliteRow<'notices'>['recipientUserId']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'notices'>['kind']>(),
    subjectKind: textC('subject_kind').notNull().$type<SqliteRow<'notices'>['subjectKind']>(),
    subjectId: textC('subject_id').notNull().$type<SqliteRow<'notices'>['subjectId']>(),
    subjectAnchor: textC('subject_anchor').$type<SqliteRow<'notices'>['subjectAnchor']>(),
    title: textC('title').notNull().$type<SqliteRow<'notices'>['title']>(),
    body: textC('body').$type<SqliteRow<'notices'>['body']>(),
    dedupeKey: textC('dedupe_key').notNull().$type<SqliteRow<'notices'>['dedupeKey']>(),
    createdAt: isoTimestamp('created_at').notNull().$type<SqliteRow<'notices'>['createdAt']>(),
    readAt: isoTimestamp('read_at').$type<SqliteRow<'notices'>['readAt']>(),
    resolvedAt: isoTimestamp('resolved_at').$type<SqliteRow<'notices'>['resolvedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'notices'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'notices_pk', columns: [table.workspaceId, table.id] }),
    uniqueIndex('notices_open_dedupe')
      .on(table.workspaceId, table.recipientUserId, table.dedupeKey)
      .where(sql`"resolved_at" IS NULL`),
    index('idx_notices_dedupe_key').on(table.workspaceId, table.dedupeKey),
    index('idx_notices_open').on(table.workspaceId, table.resolvedAt, table.id),
    index('idx_notices_recipient_open').on(
      table.workspaceId,
      table.recipientUserId,
      table.resolvedAt,
      table.createdAt,
      table.id,
    ),
  ],
)

export const notificationFacts = pgTable(
  'notification_facts',
  {
    factKey: textC('fact_key').notNull().$type<SqliteRow<'notificationFacts'>['factKey']>(),
    target: textC('target').notNull().$type<SqliteRow<'notificationFacts'>['target']>(),
    source: textC('source').$type<SqliteRow<'notificationFacts'>['source']>(),
    issueId: textC('issue_id').$type<SqliteRow<'notificationFacts'>['issueId']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'notificationFacts'>['createdAt']>(),
    expiresAt: isoTimestamp('expires_at').$type<SqliteRow<'notificationFacts'>['expiresAt']>(),
    consumedAt: isoTimestamp('consumed_at').$type<SqliteRow<'notificationFacts'>['consumedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'notificationFacts'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'notification_facts_pk',
      columns: [table.workspaceId, table.factKey, table.target],
    }),
    index('idx_notification_facts_issue').on(table.workspaceId, table.issueId),
    index('idx_notification_facts_expires').on(table.workspaceId, table.expiresAt),
  ],
)

export const offers = pgTable(
  'offers',
  {
    sessionId: textC('session_id').notNull().$type<SqliteRow<'offers'>['sessionId']>(),
    message: textC('message').notNull().$type<SqliteRow<'offers'>['message']>(),
    actions: jsonText('actions').notNull().$type<SqliteRow<'offers'>['actions']>(),
    artifacts: jsonText('artifacts').$type<SqliteRow<'offers'>['artifacts']>(),
    createdAt: isoTimestamp('created_at').notNull().$type<SqliteRow<'offers'>['createdAt']>(),
    inputSeenAt: isoTimestamp('input_seen_at').$type<SqliteRow<'offers'>['inputSeenAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'offers'>['workspaceId']>(),
  },
  (table) => [primaryKey({ name: 'offers_pk', columns: [table.workspaceId, table.sessionId] })],
)

export const operations = pgTable(
  'operations',
  {
    id: textC('id').notNull().$type<SqliteRow<'operations'>['id']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'operations'>['kind']>(),
    exclusionGroup: textC('exclusion_group')
      .notNull()
      .$type<SqliteRow<'operations'>['exclusionGroup']>(),
    state: textC('state').notNull().$type<SqliteRow<'operations'>['state']>(),
    createdAt: int8('created_at').notNull().$type<SqliteRow<'operations'>['createdAt']>(),
    updatedAt: int8('updated_at').notNull().$type<SqliteRow<'operations'>['updatedAt']>(),
    finishedAt: int8('finished_at').$type<SqliteRow<'operations'>['finishedAt']>(),
    payload: jsonText('payload').notNull().$type<SqliteRow<'operations'>['payload']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'operations'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'operations_pk', columns: [table.workspaceId, table.id] }),
    index('idx_operations_group_state').on(table.workspaceId, table.exclusionGroup, table.state),
    index('idx_operations_kind_created').on(table.workspaceId, table.kind, table.createdAt),
  ],
)

export const pendingInteractions = pgTable(
  'pending_interactions',
  {
    id: textC('id').notNull().$type<SqliteRow<'pendingInteractions'>['id']>(),
    sessionId: textC('session_id').notNull().$type<SqliteRow<'pendingInteractions'>['sessionId']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'pendingInteractions'>['kind']>(),
    payloadJson: jsonText('payload_json')
      .notNull()
      .$type<SqliteRow<'pendingInteractions'>['payloadJson']>(),
    source: textC('source').notNull().$type<SqliteRow<'pendingInteractions'>['source']>(),
    answerable: textC('answerable')
      .notNull()
      .$type<SqliteRow<'pendingInteractions'>['answerable']>(),
    fingerprint: textC('fingerprint')
      .notNull()
      .$type<SqliteRow<'pendingInteractions'>['fingerprint']>(),
    status: textC('status')
      .notNull()
      .default(sql`'asked'`)
      .$type<SqliteRow<'pendingInteractions'>['status']>(),
    policyVerdict:
      textC('policy_verdict').$type<SqliteRow<'pendingInteractions'>['policyVerdict']>(),
    askedAt: isoTimestamp('asked_at')
      .notNull()
      .$type<SqliteRow<'pendingInteractions'>['askedAt']>(),
    expiresAt: isoTimestamp('expires_at').$type<SqliteRow<'pendingInteractions'>['expiresAt']>(),
    answeredAt: isoTimestamp('answered_at').$type<SqliteRow<'pendingInteractions'>['answeredAt']>(),
    answeredBy: textC('answered_by').$type<SqliteRow<'pendingInteractions'>['answeredBy']>(),
    answerJson: jsonText('answer_json').$type<SqliteRow<'pendingInteractions'>['answerJson']>(),
    deliveredVia: textC('delivered_via').$type<SqliteRow<'pendingInteractions'>['deliveredVia']>(),
    expiredAt: isoTimestamp('expired_at').$type<SqliteRow<'pendingInteractions'>['expiredAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'pendingInteractions'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'pending_interactions_pk', columns: [table.workspaceId, table.id] }),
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

export const pendingUploads = pgTable(
  'pending_uploads',
  {
    id: textC('id').notNull().$type<SqliteRow<'pendingUploads'>['id']>(),
    ownerUserId: textC('owner_user_id')
      .notNull()
      .$type<SqliteRow<'pendingUploads'>['ownerUserId']>(),
    filename: textC('filename').notNull().$type<SqliteRow<'pendingUploads'>['filename']>(),
    entry: textC('entry').notNull().$type<SqliteRow<'pendingUploads'>['entry']>(),
    mediaType: textC('media_type').notNull().$type<SqliteRow<'pendingUploads'>['mediaType']>(),
    size: int8('size').notNull().$type<SqliteRow<'pendingUploads'>['size']>(),
    createdAt: int8('created_at').notNull().$type<SqliteRow<'pendingUploads'>['createdAt']>(),
    claimedIssueId:
      textC('claimed_issue_id').$type<SqliteRow<'pendingUploads'>['claimedIssueId']>(),
    claimedArtifactId:
      textC('claimed_artifact_id').$type<SqliteRow<'pendingUploads'>['claimedArtifactId']>(),
    move: textC('move').$type<SqliteRow<'pendingUploads'>['move']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'pendingUploads'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'pending_uploads_pk', columns: [table.workspaceId, table.id] }),
    index('idx_pending_uploads_created').on(table.workspaceId, table.createdAt),
    index('idx_pending_uploads_claimed').on(table.workspaceId, table.claimedIssueId),
    index('idx_pending_uploads_file').on(
      table.workspaceId,
      table.claimedIssueId,
      table.claimedArtifactId,
    ),
    check('pending_uploads_move', sql`move IS NULL OR move IN ('claiming', 'releasing')`),
    check(
      'pending_uploads_claim_pair',
      sql`(claimed_issue_id IS NULL) = (claimed_artifact_id IS NULL)`,
    ),
  ],
)

export const pins = pgTable(
  'pins',
  {
    userId: textC('user_id').notNull().$type<SqliteRow<'pins'>['userId']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'pins'>['kind']>(),
    id: textC('id').notNull().$type<SqliteRow<'pins'>['id']>(),
    pinnedAt: isoTimestamp('pinned_at').notNull().$type<SqliteRow<'pins'>['pinnedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'pins'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'pins_pk',
      columns: [table.workspaceId, table.userId, table.kind, table.id],
    }),
    index('idx_pins_target').on(table.workspaceId, table.kind, table.id),
  ],
)

export const podiumEvents = pgTable(
  'podium_events',
  {
    id: int8('id')
      .primaryKey()
      .generatedByDefaultAsIdentity()
      .$type<SqliteRow<'podiumEvents'>['id']>(),
    ts: textC('ts').notNull().$type<SqliteRow<'podiumEvents'>['ts']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'podiumEvents'>['kind']>(),
    subject: textC('subject').notNull().$type<SqliteRow<'podiumEvents'>['subject']>(),
    repoPath: textC('repo_path').$type<SqliteRow<'podiumEvents'>['repoPath']>(),
    payload: jsonText('payload')
      .notNull()
      .default(sql`'{}'`)
      .$type<SqliteRow<'podiumEvents'>['payload']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'podiumEvents'>['workspaceId']>(),
  },
  (table) => [
    unique('podium_events_workspace_id_id_unique').on(table.workspaceId, table.id),
    index('idx_podium_events_repo').on(table.workspaceId, table.repoPath),
    index('idx_podium_events_kind').on(table.workspaceId, table.kind),
    index('idx_podium_events_subject').on(table.workspaceId, table.subject),
    index('idx_podium_events_kind_subject_ts').on(
      table.workspaceId,
      table.kind,
      table.subject,
      table.ts,
    ),
    index('idx_podium_events_kind_subject_id').on(
      table.workspaceId,
      table.kind,
      table.subject,
      table.id,
    ),
    index('idx_podium_events_ts').on(table.workspaceId, table.ts, table.id),
  ],
)

export const queuedMessages = pgTable(
  'queued_messages',
  {
    id: textC('id').notNull().$type<SqliteRow<'queuedMessages'>['id']>(),
    sessionId: textC('session_id').notNull().$type<SqliteRow<'queuedMessages'>['sessionId']>(),
    text: textC('text').notNull().$type<SqliteRow<'queuedMessages'>['text']>(),
    queuedAt: int8('queued_at').notNull().$type<SqliteRow<'queuedMessages'>['queuedAt']>(),
    inputOrigin: textC('input_origin')
      .notNull()
      .default(sql`'unknown'`)
      .$type<SqliteRow<'queuedMessages'>['inputOrigin']>(),
    attempts: int8('attempts')
      .notNull()
      .default(0)
      .$type<SqliteRow<'queuedMessages'>['attempts']>(),
    deliveryOwner: textC('delivery_owner').$type<SqliteRow<'queuedMessages'>['deliveryOwner']>(),
    principalKind: textC('principal_kind')
      .notNull()
      .default(sql`'system'`)
      .$type<SqliteRow<'queuedMessages'>['principalKind']>(),
    principalRef: textC('principal_ref')
      .notNull()
      .default(sql`'legacy-session-inbox'`)
      .$type<SqliteRow<'queuedMessages'>['principalRef']>(),
    delegationRef: textC('delegation_ref').$type<SqliteRow<'queuedMessages'>['delegationRef']>(),
    actorKind: textC('actor_kind')
      .notNull()
      .default(sql`'system'`)
      .$type<SqliteRow<'queuedMessages'>['actorKind']>(),
    actorId: textC('actor_id')
      .notNull()
      .default(sql`'legacy-session-inbox'`)
      .$type<SqliteRow<'queuedMessages'>['actorId']>(),
    onBehalfOf: textC('on_behalf_of').$type<SqliteRow<'queuedMessages'>['onBehalfOf']>(),
    sourceMessageId:
      textC('source_message_id').$type<SqliteRow<'queuedMessages'>['sourceMessageId']>(),
    delivery: textC('delivery')
      .notNull()
      .default(sql`'when-ready'`)
      .$type<SqliteRow<'queuedMessages'>['delivery']>(),
    attachmentsJson:
      jsonText('attachments_json').$type<SqliteRow<'queuedMessages'>['attachmentsJson']>(),
    deliveryWaitingReason:
      textC('delivery_waiting_reason').$type<
        SqliteRow<'queuedMessages'>['deliveryWaitingReason']
      >(),
    retractState: textC('retract_state').$type<SqliteRow<'queuedMessages'>['retractState']>(),
    failureReportedAt:
      int8('failure_reported_at').$type<SqliteRow<'queuedMessages'>['failureReportedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'queuedMessages'>['workspaceId']>(),
    queueOrder: int8('queue_order')
      .notNull()
      .default(0)
      .$type<SqliteRow<'queuedMessages'>['queueOrder']>(),
    deliveryJournal:
      textC('delivery_journal').$type<SqliteRow<'queuedMessages'>['deliveryJournal']>(),
  },
  (table) => [
    primaryKey({ name: 'queued_messages_pk', columns: [table.workspaceId, table.id] }),
    index('queued_messages_session').on(table.workspaceId, table.sessionId, table.queueOrder),
    check('queued_messages_principal_kind', sql`principal_kind IN ('user','agent','system')`),
    check('queued_messages_actor_kind', sql`actor_kind IN ('user','agent','system')`),
  ],
)

export const quotaWindows = pgTable(
  'quota_windows',
  {
    accountKey: textC('account_key').notNull().$type<SqliteRow<'quotaWindows'>['accountKey']>(),
    agent: textC('agent').notNull().$type<SqliteRow<'quotaWindows'>['agent']>(),
    windowKey: textC('window_key').notNull().$type<SqliteRow<'quotaWindows'>['windowKey']>(),
    resetsAtBucket: int8('resets_at_bucket')
      .notNull()
      .$type<SqliteRow<'quotaWindows'>['resetsAtBucket']>(),
    label: textC('label').notNull().$type<SqliteRow<'quotaWindows'>['label']>(),
    scopeModel: textC('scope_model').$type<SqliteRow<'quotaWindows'>['scopeModel']>(),
    plan: textC('plan').$type<SqliteRow<'quotaWindows'>['plan']>(),
    resetsAtMs: int8('resets_at_ms').notNull().$type<SqliteRow<'quotaWindows'>['resetsAtMs']>(),
    startedAtMs: int8('started_at_ms').$type<SqliteRow<'quotaWindows'>['startedAtMs']>(),
    windowMinutes: int8('window_minutes')
      .notNull()
      .$type<SqliteRow<'quotaWindows'>['windowMinutes']>(),
    firstSeenMs: int8('first_seen_ms').notNull().$type<SqliteRow<'quotaWindows'>['firstSeenMs']>(),
    lastSeenMs: int8('last_seen_ms').notNull().$type<SqliteRow<'quotaWindows'>['lastSeenMs']>(),
    firstPercent: doublePrecision('first_percent')
      .notNull()
      .$type<SqliteRow<'quotaWindows'>['firstPercent']>(),
    peakPercent: doublePrecision('peak_percent')
      .notNull()
      .$type<SqliteRow<'quotaWindows'>['peakPercent']>(),
    lastPercent: doublePrecision('last_percent')
      .notNull()
      .$type<SqliteRow<'quotaWindows'>['lastPercent']>(),
    sampleCount: int8('sample_count').notNull().$type<SqliteRow<'quotaWindows'>['sampleCount']>(),
    partial: boolean('partial').notNull().$type<SqliteRow<'quotaWindows'>['partial']>(),
    source: textC('source').notNull().$type<SqliteRow<'quotaWindows'>['source']>(),
    trailJson: jsonText('trail_json').notNull().$type<SqliteRow<'quotaWindows'>['trailJson']>(),
    ownerUserId: textC('owner_user_id').$type<SqliteRow<'quotaWindows'>['ownerUserId']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'quotaWindows'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'quota_windows_pk',
      columns: [table.workspaceId, table.accountKey, table.windowKey, table.resetsAtBucket],
    }),
    index('idx_quota_windows_series').on(
      table.workspaceId,
      table.accountKey,
      table.windowKey,
      table.resetsAtMs,
    ),
    index('idx_quota_windows_owner').on(
      table.workspaceId,
      table.ownerUserId,
      table.accountKey,
      table.windowKey,
      table.resetsAtMs,
    ),
    index('idx_quota_windows_resets').on(table.workspaceId, table.resetsAtMs),
  ],
)

export const recapWatermarks = pgTable(
  'recap_watermarks',
  {
    reader: textC('reader').notNull().$type<SqliteRow<'recapWatermarks'>['reader']>(),
    sessionId: textC('session_id').notNull().$type<SqliteRow<'recapWatermarks'>['sessionId']>(),
    watermark: textC('watermark').notNull().$type<SqliteRow<'recapWatermarks'>['watermark']>(),
    updatedAt: isoTimestamp('updated_at')
      .notNull()
      .$type<SqliteRow<'recapWatermarks'>['updatedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'recapWatermarks'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'recap_watermarks_pk',
      columns: [table.workspaceId, table.reader, table.sessionId],
    }),
  ],
)

export const repoDraftSeq = pgTable(
  'repo_draft_seq',
  {
    repoId: textC('repo_id').notNull().$type<SqliteRow<'repoDraftSeq'>['repoId']>(),
    nextSeq: int8('next_seq').notNull().$type<SqliteRow<'repoDraftSeq'>['nextSeq']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'repoDraftSeq'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'repo_draft_seq_pk', columns: [table.workspaceId, table.repoId] }),
  ],
)

export const repoPrefixes = pgTable(
  'repo_prefixes',
  {
    repoId: textC('repo_id').notNull().$type<SqliteRow<'repoPrefixes'>['repoId']>(),
    prefix: textC('prefix').notNull().$type<SqliteRow<'repoPrefixes'>['prefix']>(),
    defaultParentBranch:
      textC('default_parent_branch').$type<SqliteRow<'repoPrefixes'>['defaultParentBranch']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'repoPrefixes'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'repo_prefixes_pk', columns: [table.workspaceId, table.repoId] }),
    unique('repo_prefixes_prefix_unique').on(table.workspaceId, table.prefix),
  ],
)

export const repos = pgTable(
  'repos',
  {
    machineId: textC('machine_id').notNull().$type<SqliteRow<'repos'>['machineId']>(),
    path: textC('path').notNull().$type<SqliteRow<'repos'>['path']>(),
    originUrl: textC('origin_url').$type<SqliteRow<'repos'>['originUrl']>(),
    repoName: textC('repo_name').$type<SqliteRow<'repos'>['repoName']>(),
    addedAt: isoTimestamp('added_at').notNull().$type<SqliteRow<'repos'>['addedAt']>(),
    repoId: textC('repo_id').$type<SqliteRow<'repos'>['repoId']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'repos'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'repos_pk', columns: [table.workspaceId, table.machineId, table.path] }),
  ],
)

export const runtimeEventCheckpoints = pgTable(
  'runtime_event_checkpoints',
  {
    sessionId: textC('session_id')
      .notNull()
      .$type<SqliteRow<'runtimeEventCheckpoints'>['sessionId']>(),
    observerGeneration: int8('observer_generation')
      .notNull()
      .$type<SqliteRow<'runtimeEventCheckpoints'>['observerGeneration']>(),
    cursorJson: jsonText('cursor_json')
      .notNull()
      .$type<SqliteRow<'runtimeEventCheckpoints'>['cursorJson']>(),
    turnEpoch: int8('turn_epoch')
      .notNull()
      .$type<SqliteRow<'runtimeEventCheckpoints'>['turnEpoch']>(),
    closedTurnEpoch:
      int8('closed_turn_epoch').$type<SqliteRow<'runtimeEventCheckpoints'>['closedTurnEpoch']>(),
    updatedAt: isoTimestamp('updated_at')
      .notNull()
      .$type<SqliteRow<'runtimeEventCheckpoints'>['updatedAt']>(),
    turnStateJson:
      jsonText('turn_state_json').$type<SqliteRow<'runtimeEventCheckpoints'>['turnStateJson']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'runtimeEventCheckpoints'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'runtime_event_checkpoints_pk',
      columns: [table.workspaceId, table.sessionId],
    }),
  ],
)

export const runtimeEventProjectionCursors = pgTable(
  'runtime_event_projection_cursors',
  {
    projector: textC('projector')
      .notNull()
      .$type<SqliteRow<'runtimeEventProjectionCursors'>['projector']>(),
    lastEventId: int8('last_event_id')
      .notNull()
      .$type<SqliteRow<'runtimeEventProjectionCursors'>['lastEventId']>(),
    updatedAt: isoTimestamp('updated_at')
      .notNull()
      .$type<SqliteRow<'runtimeEventProjectionCursors'>['updatedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'runtimeEventProjectionCursors'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'runtime_event_projection_cursors_pk',
      columns: [table.workspaceId, table.projector],
    }),
  ],
)

export const sandboxSaves = pgTable(
  'sandbox_saves',
  {
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'sandboxSaves'>['workspaceId']>(),
    id: textC('id').notNull().$type<SqliteRow<'sandboxSaves'>['id']>(),
    machineId: textC('machine_id').notNull().$type<SqliteRow<'sandboxSaves'>['machineId']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'sandboxSaves'>['kind']>(),
    sessionId: textC('session_id').$type<SqliteRow<'sandboxSaves'>['sessionId']>(),
    repoPath: textC('repo_path').$type<SqliteRow<'sandboxSaves'>['repoPath']>(),
    worktreePath: textC('worktree_path').$type<SqliteRow<'sandboxSaves'>['worktreePath']>(),
    branch: textC('branch').$type<SqliteRow<'sandboxSaves'>['branch']>(),
    mark: textC('mark').notNull().$type<SqliteRow<'sandboxSaves'>['mark']>(),
    factsJson: jsonText('facts_json').notNull().$type<SqliteRow<'sandboxSaves'>['factsJson']>(),
    sizeBytes: int8('size_bytes').$type<SqliteRow<'sandboxSaves'>['sizeBytes']>(),
    savedAt: int8('saved_at').notNull().$type<SqliteRow<'sandboxSaves'>['savedAt']>(),
    present: boolean('present')
      .notNull()
      .default(true)
      .$type<SqliteRow<'sandboxSaves'>['present']>(),
    problem: textC('problem').$type<SqliteRow<'sandboxSaves'>['problem']>(),
  },
  (table) => [
    primaryKey({ name: 'sandbox_saves_pk', columns: [table.workspaceId, table.id] }),
    index('idx_sandbox_saves_machine').on(table.workspaceId, table.machineId, table.id),
    index('idx_sandbox_saves_session').on(table.workspaceId, table.sessionId),
  ],
)

export const schemaFloor = pgTable(
  'schema_floor',
  {
    id: int8('id').notNull().$type<SqliteRow<'schemaFloor'>['id']>(),
    floor: int8('floor').notNull().$type<SqliteRow<'schemaFloor'>['floor']>(),
  },
  (table) => [
    primaryKey({ name: 'schema_floor_pk', columns: [table.id] }),
    check('schema_floor_one_row', sql`id = 1`),
  ],
)

export const serverSecrets = pgTable('server_secrets', {
  key: textC('key').primaryKey().$type<SqliteRow<'serverSecrets'>['key']>(),
  value: textC('value').notNull().$type<SqliteRow<'serverSecrets'>['value']>(),
  updatedAt: isoTimestamp('updated_at').notNull().$type<SqliteRow<'serverSecrets'>['updatedAt']>(),
})

export const sessionActivity = pgTable(
  'session_activity',
  {
    sessionId: textC('session_id').notNull().$type<SqliteRow<'sessionActivity'>['sessionId']>(),
    busy: boolean('busy').notNull().$type<SqliteRow<'sessionActivity'>['busy']>(),
    active: boolean('active').notNull().$type<SqliteRow<'sessionActivity'>['active']>(),
    lastInputAt: isoTimestamp('last_input_at').$type<SqliteRow<'sessionActivity'>['lastInputAt']>(),
    lastHumanInputAt:
      isoTimestamp('last_human_input_at').$type<SqliteRow<'sessionActivity'>['lastHumanInputAt']>(),
    lastOutputAt:
      isoTimestamp('last_output_at').$type<SqliteRow<'sessionActivity'>['lastOutputAt']>(),
    activityAt: isoTimestamp('activity_at').$type<SqliteRow<'sessionActivity'>['activityAt']>(),
    submittedAt: isoTimestamp('submitted_at').$type<SqliteRow<'sessionActivity'>['submittedAt']>(),
    personSubmittedAt:
      isoTimestamp('person_submitted_at').$type<
        SqliteRow<'sessionActivity'>['personSubmittedAt']
      >(),
    observedAt: isoTimestamp('observed_at')
      .notNull()
      .$type<SqliteRow<'sessionActivity'>['observedAt']>(),
    machineId: textC('machine_id').notNull().$type<SqliteRow<'sessionActivity'>['machineId']>(),
    savedAt: int8('saved_at').notNull().$type<SqliteRow<'sessionActivity'>['savedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'sessionActivity'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'session_activity_pk', columns: [table.workspaceId, table.sessionId] }),
    index('idx_session_activity_saved').on(table.workspaceId, table.savedAt),
  ],
)

export const sessionAgentState = pgTable(
  'session_agent_state',
  {
    sessionId: textC('session_id').notNull().$type<SqliteRow<'sessionAgentState'>['sessionId']>(),
    state: textC('state').notNull().$type<SqliteRow<'sessionAgentState'>['state']>(),
    since: isoTimestamp('since').notNull().$type<SqliteRow<'sessionAgentState'>['since']>(),
    needKind: textC('need_kind').$type<SqliteRow<'sessionAgentState'>['needKind']>(),
    outcome: textC('outcome').$type<SqliteRow<'sessionAgentState'>['outcome']>(),
    errorClass: textC('error_class').$type<SqliteRow<'sessionAgentState'>['errorClass']>(),
    errorRetryable:
      boolean('error_retryable').$type<SqliteRow<'sessionAgentState'>['errorRetryable']>(),
    errorDetail: textC('error_detail').$type<SqliteRow<'sessionAgentState'>['errorDetail']>(),
    waitingAgents: int8('waiting_agents')
      .notNull()
      .$type<SqliteRow<'sessionAgentState'>['waitingAgents']>(),
    waitingCommands: int8('waiting_commands')
      .notNull()
      .$type<SqliteRow<'sessionAgentState'>['waitingCommands']>(),
    waitingTimers: int8('waiting_timers')
      .notNull()
      .$type<SqliteRow<'sessionAgentState'>['waitingTimers']>(),
    turnStartedAt:
      isoTimestamp('turn_started_at').$type<SqliteRow<'sessionAgentState'>['turnStartedAt']>(),
    turnFinishedAt:
      isoTimestamp('turn_finished_at').$type<SqliteRow<'sessionAgentState'>['turnFinishedAt']>(),
    workingMsTotal:
      int8('working_ms_total').$type<SqliteRow<'sessionAgentState'>['workingMsTotal']>(),
    contentJson: jsonText('content_json').$type<SqliteRow<'sessionAgentState'>['contentJson']>(),
    observedAt: isoTimestamp('observed_at')
      .notNull()
      .$type<SqliteRow<'sessionAgentState'>['observedAt']>(),
    machineId: textC('machine_id').notNull().$type<SqliteRow<'sessionAgentState'>['machineId']>(),
    savedAt: int8('saved_at').notNull().$type<SqliteRow<'sessionAgentState'>['savedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'sessionAgentState'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'session_agent_state_pk', columns: [table.workspaceId, table.sessionId] }),
  ],
)

export const sessionContextUse = pgTable(
  'session_context_use',
  {
    sessionId: textC('session_id').notNull().$type<SqliteRow<'sessionContextUse'>['sessionId']>(),
    usedTokens: int8('used_tokens').$type<SqliteRow<'sessionContextUse'>['usedTokens']>(),
    capacityTokens:
      int8('capacity_tokens').$type<SqliteRow<'sessionContextUse'>['capacityTokens']>(),
    percent: int8('percent').notNull().$type<SqliteRow<'sessionContextUse'>['percent']>(),
    measuredAt: isoTimestamp('measured_at')
      .notNull()
      .$type<SqliteRow<'sessionContextUse'>['measuredAt']>(),
    observedAt: isoTimestamp('observed_at')
      .notNull()
      .$type<SqliteRow<'sessionContextUse'>['observedAt']>(),
    machineId: textC('machine_id').notNull().$type<SqliteRow<'sessionContextUse'>['machineId']>(),
    savedAt: int8('saved_at').notNull().$type<SqliteRow<'sessionContextUse'>['savedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'sessionContextUse'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'session_context_use_pk', columns: [table.workspaceId, table.sessionId] }),
  ],
)

export const sessionDrafts = pgTable(
  'session_drafts',
  {
    sessionId: textC('session_id').notNull().$type<SqliteRow<'sessionDrafts'>['sessionId']>(),
    text: textC('text').notNull().$type<SqliteRow<'sessionDrafts'>['text']>(),
    updatedAt: isoTimestamp('updated_at')
      .notNull()
      .$type<SqliteRow<'sessionDrafts'>['updatedAt']>(),
    rev: int8('rev').notNull().default(0).$type<SqliteRow<'sessionDrafts'>['rev']>(),
    origin: textC('origin').$type<SqliteRow<'sessionDrafts'>['origin']>(),
    history: jsonText('history').$type<SqliteRow<'sessionDrafts'>['history']>(),
    listedAt: isoTimestamp('listed_at').$type<SqliteRow<'sessionDrafts'>['listedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'sessionDrafts'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'session_drafts_pk', columns: [table.workspaceId, table.sessionId] }),
  ],
)

export const sessionMessageHops = pgTable(
  'session_message_hops',
  {
    sessionId: textC('session_id').notNull().$type<SqliteRow<'sessionMessageHops'>['sessionId']>(),
    hop: int8('hop').notNull().$type<SqliteRow<'sessionMessageHops'>['hop']>(),
    setAt: isoTimestamp('set_at').notNull().$type<SqliteRow<'sessionMessageHops'>['setAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'sessionMessageHops'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'session_message_hops_pk', columns: [table.workspaceId, table.sessionId] }),
  ],
)

export const sessionObservationCheckpoints = pgTable(
  'session_observation_checkpoints',
  {
    sessionId: textC('session_id')
      .notNull()
      .$type<SqliteRow<'sessionObservationCheckpoints'>['sessionId']>(),
    schemaVersion: int8('schema_version')
      .notNull()
      .default(1)
      .$type<SqliteRow<'sessionObservationCheckpoints'>['schemaVersion']>(),
    provider: textC('provider')
      .notNull()
      .$type<SqliteRow<'sessionObservationCheckpoints'>['provider']>(),
    providerSessionId:
      textC('provider_session_id').$type<
        SqliteRow<'sessionObservationCheckpoints'>['providerSessionId']
      >(),
    bindingVersion: int8('binding_version')
      .notNull()
      .default(0)
      .$type<SqliteRow<'sessionObservationCheckpoints'>['bindingVersion']>(),
    observationGeneration: int8('observation_generation')
      .notNull()
      .default(0)
      .$type<SqliteRow<'sessionObservationCheckpoints'>['observationGeneration']>(),
    updatedAt: isoTimestamp('updated_at')
      .notNull()
      .$type<SqliteRow<'sessionObservationCheckpoints'>['updatedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'sessionObservationCheckpoints'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'session_observation_checkpoints_pk',
      columns: [table.workspaceId, table.sessionId],
    }),
  ],
)

export const sessionObservationRebinds = pgTable(
  'session_observation_rebinds',
  {
    sessionId: textC('session_id')
      .notNull()
      .$type<SqliteRow<'sessionObservationRebinds'>['sessionId']>(),
    provider: textC('provider')
      .notNull()
      .$type<SqliteRow<'sessionObservationRebinds'>['provider']>(),
    fromProviderSessionId: textC('from_provider_session_id').$type<
      SqliteRow<'sessionObservationRebinds'>['fromProviderSessionId']
    >(),
    fromBindingVersion: int8('from_binding_version')
      .notNull()
      .$type<SqliteRow<'sessionObservationRebinds'>['fromBindingVersion']>(),
    fromObservationGeneration: int8('from_observation_generation')
      .notNull()
      .$type<SqliteRow<'sessionObservationRebinds'>['fromObservationGeneration']>(),
    toProviderSessionId: textC('to_provider_session_id')
      .notNull()
      .$type<SqliteRow<'sessionObservationRebinds'>['toProviderSessionId']>(),
    resultingBindingVersion: int8('resulting_binding_version')
      .notNull()
      .$type<SqliteRow<'sessionObservationRebinds'>['resultingBindingVersion']>(),
    resultingObservationGeneration: int8('resulting_observation_generation')
      .notNull()
      .$type<SqliteRow<'sessionObservationRebinds'>['resultingObservationGeneration']>(),
    updatedAt: isoTimestamp('updated_at')
      .notNull()
      .$type<SqliteRow<'sessionObservationRebinds'>['updatedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'sessionObservationRebinds'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'session_observation_rebinds_pk',
      columns: [table.workspaceId, table.sessionId],
    }),
    foreignKey({
      name: 'session_observation_rebinds_session_id_fk',
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [
        sessionObservationCheckpoints.workspaceId,
        sessionObservationCheckpoints.sessionId,
      ],
    }).onDelete('cascade'),
  ],
)

export const sessionParkingFacts = pgTable(
  'session_parking_facts',
  {
    sessionId: textC('session_id').notNull().$type<SqliteRow<'sessionParkingFacts'>['sessionId']>(),
    machineId: textC('machine_id').notNull().$type<SqliteRow<'sessionParkingFacts'>['machineId']>(),
    revision: int8('revision').notNull().$type<SqliteRow<'sessionParkingFacts'>['revision']>(),
    value: textC('value').notNull().$type<SqliteRow<'sessionParkingFacts'>['value']>(),
    updatedAt: int8('updated_at').notNull().$type<SqliteRow<'sessionParkingFacts'>['updatedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'sessionParkingFacts'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'session_parking_facts_pk', columns: [table.workspaceId, table.sessionId] }),
    index('idx_session_parking_facts_machine').on(
      table.workspaceId,
      table.machineId,
      table.sessionId,
    ),
  ],
)

export const sessionToolTokens = pgTable(
  'session_tool_tokens',
  {
    sessionId: textC('session_id').notNull().$type<SqliteRow<'sessionToolTokens'>['sessionId']>(),
    salt: textC('salt').notNull().$type<SqliteRow<'sessionToolTokens'>['salt']>(),
    tokenHash: textC('token_hash').notNull().$type<SqliteRow<'sessionToolTokens'>['tokenHash']>(),
    createdAt: int8('created_at').notNull().$type<SqliteRow<'sessionToolTokens'>['createdAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'sessionToolTokens'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'session_tool_tokens_pk', columns: [table.workspaceId, table.sessionId] }),
    uniqueIndex('idx_session_tool_tokens_hash').on(table.workspaceId, table.tokenHash),
  ],
)

export const sessionUserState = pgTable(
  'session_user_state',
  {
    userId: textC('user_id').notNull().$type<SqliteRow<'sessionUserState'>['userId']>(),
    sessionId: textC('session_id').notNull().$type<SqliteRow<'sessionUserState'>['sessionId']>(),
    readAt: isoTimestamp('read_at').$type<SqliteRow<'sessionUserState'>['readAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'sessionUserState'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'session_user_state_pk',
      columns: [table.workspaceId, table.userId, table.sessionId],
    }),
    index('idx_session_user_state_session').on(table.workspaceId, table.sessionId),
  ],
)

export const sessions = pgTable(
  'sessions',
  {
    id: textC('id').notNull().$type<SqliteRow<'sessions'>['id']>(),
    ownerUserId: textC('owner_user_id').notNull().$type<SqliteRow<'sessions'>['ownerUserId']>(),
    agentKind: textC('agent_kind').notNull().$type<SqliteRow<'sessions'>['agentKind']>(),
    model: textC('model').$type<SqliteRow<'sessions'>['model']>(),
    effort: textC('effort').$type<SqliteRow<'sessions'>['effort']>(),
    requestedModel: textC('requested_model').$type<SqliteRow<'sessions'>['requestedModel']>(),
    requestedEffort: textC('requested_effort').$type<SqliteRow<'sessions'>['requestedEffort']>(),
    accountId: textC('account_id').$type<SqliteRow<'sessions'>['accountId']>(),
    credentialId: textC('credential_id').$type<SqliteRow<'sessions'>['credentialId']>(),
    effectiveAuth: jsonText('effective_auth').$type<SqliteRow<'sessions'>['effectiveAuth']>(),
    credentialMismatch:
      jsonText('credential_mismatch').$type<SqliteRow<'sessions'>['credentialMismatch']>(),
    loginHarness: textC('login_harness').$type<SqliteRow<'sessions'>['loginHarness']>(),
    cwd: textC('cwd').notNull().$type<SqliteRow<'sessions'>['cwd']>(),
    title: textC('title').notNull().$type<SqliteRow<'sessions'>['title']>(),
    originKind: textC('origin_kind').notNull().$type<SqliteRow<'sessions'>['originKind']>(),
    conversationId: textC('conversation_id').$type<SqliteRow<'sessions'>['conversationId']>(),
    resumeKind: textC('resume_kind').$type<SqliteRow<'sessions'>['resumeKind']>(),
    resumeValue: textC('resume_value').$type<SqliteRow<'sessions'>['resumeValue']>(),
    selectedDriverId:
      textC('selected_driver_id').$type<SqliteRow<'sessions'>['selectedDriverId']>(),
    requestedDriverId:
      textC('requested_driver_id').$type<SqliteRow<'sessions'>['requestedDriverId']>(),
    boundDriverId: textC('bound_driver_id').$type<SqliteRow<'sessions'>['boundDriverId']>(),
    boundDriverCapabilities: textC('bound_driver_capabilities').$type<
      SqliteRow<'sessions'>['boundDriverCapabilities']
    >(),
    agentColor: textC('agent_color').$type<SqliteRow<'sessions'>['agentColor']>(),
    agentStateJson: jsonText('agent_state_json').$type<SqliteRow<'sessions'>['agentStateJson']>(),
    agentStateLive: boolean('agent_state_live')
      .notNull()
      .default(false)
      .$type<SqliteRow<'sessions'>['agentStateLive']>(),
    observedModel: textC('observed_model').$type<SqliteRow<'sessions'>['observedModel']>(),
    observedEffort: textC('observed_effort').$type<SqliteRow<'sessions'>['observedEffort']>(),
    observedMode: textC('observed_mode').$type<SqliteRow<'sessions'>['observedMode']>(),
    launchPostureJson:
      jsonText('launch_posture_json').$type<SqliteRow<'sessions'>['launchPostureJson']>(),
    handoffTargetMachineId: textC('handoff_target_machine_id').$type<
      SqliteRow<'sessions'>['handoffTargetMachineId']
    >(),
    conversationBinding:
      textC('conversation_binding').$type<SqliteRow<'sessions'>['conversationBinding']>(),
    status: textC('status').notNull().$type<SqliteRow<'sessions'>['status']>(),
    exitCode: int8('exit_code').$type<SqliteRow<'sessions'>['exitCode']>(),
    spawnFailure: textC('spawn_failure').$type<SqliteRow<'sessions'>['spawnFailure']>(),
    durableLabel: textC('durable_label').notNull().$type<SqliteRow<'sessions'>['durableLabel']>(),
    createdAt: isoTimestamp('created_at').notNull().$type<SqliteRow<'sessions'>['createdAt']>(),
    lastActiveAt: isoTimestamp('last_active_at')
      .notNull()
      .$type<SqliteRow<'sessions'>['lastActiveAt']>(),
    name: textC('name').$type<SqliteRow<'sessions'>['name']>(),
    archived: boolean('archived')
      .notNull()
      .default(false)
      .$type<SqliteRow<'sessions'>['archived']>(),
    workState: textC('work_state').$type<SqliteRow<'sessions'>['workState']>(),
    machineId: textC('machine_id').notNull().$type<SqliteRow<'sessions'>['machineId']>(),
    lastResumedAt: isoTimestamp('last_resumed_at').$type<SqliteRow<'sessions'>['lastResumedAt']>(),
    spawnedBy: textC('spawned_by').$type<SqliteRow<'sessions'>['spawnedBy']>(),
    issueId: textC('issue_id').$type<SqliteRow<'sessions'>['issueId']>(),
    stoppedAt: isoTimestamp('stopped_at').$type<SqliteRow<'sessions'>['stoppedAt']>(),
    stopReason: textC('stop_reason').$type<SqliteRow<'sessions'>['stopReason']>(),
    oomKilledAt: isoTimestamp('oom_killed_at').$type<SqliteRow<'sessions'>['oomKilledAt']>(),
    deletedAt: isoTimestamp('deleted_at').$type<SqliteRow<'sessions'>['deletedAt']>(),
    deletedByIssueId:
      textC('deleted_by_issue_id').$type<SqliteRow<'sessions'>['deletedByIssueId']>(),
    deletionSource: textC('deletion_source').$type<SqliteRow<'sessions'>['deletionSource']>(),
    workflowRunId: textC('workflow_run_id').$type<SqliteRow<'sessions'>['workflowRunId']>(),
    workflowStepId: textC('workflow_step_id').$type<SqliteRow<'sessions'>['workflowStepId']>(),
    agentProfileId: textC('agent_profile_id').$type<SqliteRow<'sessions'>['agentProfileId']>(),
    nameSource: textC('name_source').$type<SqliteRow<'sessions'>['nameSource']>(),
    refIssueId: textC('ref_issue_id').$type<SqliteRow<'sessions'>['refIssueId']>(),
    refLetter: textC('ref_letter').$type<SqliteRow<'sessions'>['refLetter']>(),
    refDraft: int8('ref_draft').$type<SqliteRow<'sessions'>['refDraft']>(),
    terminalCols: int8('terminal_cols')
      .notNull()
      .default(80)
      .$type<SqliteRow<'sessions'>['terminalCols']>(),
    terminalRows: int8('terminal_rows')
      .notNull()
      .default(24)
      .$type<SqliteRow<'sessions'>['terminalRows']>(),
    workingMsTotal: int8('working_ms_total').$type<SqliteRow<'sessions'>['workingMsTotal']>(),
    delegation: jsonValue('delegation').$type<SqliteRow<'sessions'>['delegation']>(),
    createdByActorKind:
      textC('created_by_actor_kind').$type<SqliteRow<'sessions'>['createdByActorKind']>(),
    createdByActorId:
      textC('created_by_actor_id').$type<SqliteRow<'sessions'>['createdByActorId']>(),
    createdByOnBehalfOf:
      textC('created_by_on_behalf_of').$type<SqliteRow<'sessions'>['createdByOnBehalfOf']>(),
    desired: textC('desired').$type<SqliteRow<'sessions'>['desired']>(),
    desiredForce: boolean('desired_force')
      .notNull()
      .default(false)
      .$type<SqliteRow<'sessions'>['desiredForce']>(),
    revision: int8('revision').notNull().default(1).$type<SqliteRow<'sessions'>['revision']>(),
    observedRevision: int8('observed_revision')
      .notNull()
      .default(1)
      .$type<SqliteRow<'sessions'>['observedRevision']>(),
    lifecycleFailure: textC('lifecycle_failure').$type<SqliteRow<'sessions'>['lifecycleFailure']>(),
    desiredByUser: textC('desired_by_user').$type<SqliteRow<'sessions'>['desiredByUser']>(),
    desiredByAgent: textC('desired_by_agent').$type<SqliteRow<'sessions'>['desiredByAgent']>(),
    asksUser: boolean('asks_user')
      .notNull()
      .default(false)
      .$type<SqliteRow<'sessions'>['asksUser']>(),
    concertmaster: boolean('concertmaster')
      .notNull()
      .default(false)
      .$type<SqliteRow<'sessions'>['concertmaster']>(),
    hasTranscript: boolean('has_transcript')
      .notNull()
      .default(false)
      .$type<SqliteRow<'sessions'>['hasTranscript']>(),
    historyState: textC('history_state').$type<SqliteRow<'sessions'>['historyState']>(),
    historyProblem: textC('history_problem').$type<SqliteRow<'sessions'>['historyProblem']>(),
    finalActivityAt:
      isoTimestamp('final_activity_at').$type<SqliteRow<'sessions'>['finalActivityAt']>(),
    finalTurnFinishedAt:
      isoTimestamp('final_turn_finished_at').$type<SqliteRow<'sessions'>['finalTurnFinishedAt']>(),
    finalStateJson: jsonText('final_state_json').$type<SqliteRow<'sessions'>['finalStateJson']>(),
    startsWithPrompt: boolean('starts_with_prompt')
      .notNull()
      .default(false)
      .$type<SqliteRow<'sessions'>['startsWithPrompt']>(),
    titleLocked: boolean('title_locked')
      .notNull()
      .default(false)
      .$type<SqliteRow<'sessions'>['titleLocked']>(),
    stoppingJson: jsonText('stopping_json').$type<SqliteRow<'sessions'>['stoppingJson']>(),
    startWaitsOn: textC('start_waits_on').$type<SqliteRow<'sessions'>['startWaitsOn']>(),
    startRunJson: jsonText('start_run_json').$type<SqliteRow<'sessions'>['startRunJson']>(),
    pendingConversationMoveJson: textC('pending_conversation_move_json').$type<
      SqliteRow<'sessions'>['pendingConversationMoveJson']
    >(),
    adoptMoveId: textC('adopt_move_id').$type<SqliteRow<'sessions'>['adoptMoveId']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'sessions'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'sessions_pk', columns: [table.workspaceId, table.id] }),
    index('idx_sessions_deleted_by_issue').on(table.workspaceId, table.deletedByIssueId),
    index('idx_sessions_lifecycle_pending')
      .on(table.workspaceId, table.machineId)
      .where(sql`"revision" > "observed_revision" AND "deleted_at" IS NULL`),
    index('idx_sessions_history_pending')
      .on(table.workspaceId, table.machineId, table.createdAt, table.id)
      .where(sql`"history_state" IS NULL AND "deleted_at" IS NULL`),
    index('idx_sessions_tombstones')
      .on(table.workspaceId, table.deletedAt)
      .where(sql`"deleted_at" IS NOT NULL`),
    index('idx_sessions_resume_machine').on(table.workspaceId, table.resumeValue, table.machineId),
    index('idx_sessions_issue').on(table.workspaceId, table.issueId),
    index('idx_sessions_ref_issue')
      .on(table.workspaceId, table.refIssueId)
      .where(sql`"ref_issue_id" IS NOT NULL`),
    index('idx_sessions_machine').on(table.workspaceId, table.machineId),
    index('idx_sessions_cwd').on(table.workspaceId, table.cwd),
    index('idx_sessions_cwd_folded').on(table.workspaceId, sql`lower(replace("cwd", '/', '\\'))`),
    index('idx_sessions_spawned_by').on(table.workspaceId, table.spawnedBy),
    index('idx_sessions_ref_draft').on(table.workspaceId, table.refDraft),
    index('idx_sessions_refless_place')
      .on(table.workspaceId, table.machineId, table.cwd)
      .where(sql`"ref_issue_id" IS NULL AND "ref_draft" IS NULL AND "deleted_at" IS NULL`),
    index('idx_sessions_refless_issue')
      .on(table.workspaceId, table.issueId)
      .where(
        sql`"ref_issue_id" IS NULL AND "ref_draft" IS NULL AND "deleted_at" IS NULL AND "issue_id" IS NOT NULL`,
      ),
    index('idx_sessions_status').on(table.workspaceId, table.status),
    index('idx_sessions_final_activity').on(
      table.workspaceId,
      sql`coalesce("final_activity_at", "created_at")`,
    ),
    index('idx_sessions_last_active').on(table.workspaceId, table.lastActiveAt),
    index('idx_sessions_issue_archived').on(table.workspaceId, table.issueId, table.archived),
    index('idx_sessions_asking')
      .on(table.workspaceId, table.asksUser)
      .where(sql`"asks_user" = true`),
    index('idx_sessions_credential')
      .on(table.workspaceId, table.credentialId)
      .where(sql`"credential_id" IS NOT NULL AND "deleted_at" IS NULL`),
    index('idx_sessions_stopping').on(table.workspaceId).where(sql`"stopping_json" IS NOT NULL`),
    check(
      'sessions_stop_reason_check',
      sql`stop_reason IS NULL OR stop_reason IN ('self', 'parent', 'forced', 'exited')`,
    ),
    check(
      'sessions_created_by_actor_kind',
      sql`created_by_actor_kind IS NULL OR created_by_actor_kind IN ('user', 'agent', 'machine', 'system')`,
    ),
    check(
      'sessions_created_by_system_has_no_human',
      sql`created_by_actor_kind <> 'system' OR created_by_on_behalf_of IS NULL`,
    ),
  ],
)

export const settingsAuditEvents = pgTable(
  'settings_audit_events',
  {
    id: int8('id')
      .primaryKey()
      .generatedByDefaultAsIdentity()
      .$type<SqliteRow<'settingsAuditEvents'>['id']>(),
    command: textC('command').notNull().$type<SqliteRow<'settingsAuditEvents'>['command']>(),
    outcome: textC('outcome').notNull().$type<SqliteRow<'settingsAuditEvents'>['outcome']>(),
    actorKind: textC('actor_kind').notNull().$type<SqliteRow<'settingsAuditEvents'>['actorKind']>(),
    actorId: textC('actor_id').$type<SqliteRow<'settingsAuditEvents'>['actorId']>(),
    onBehalfOf: textC('on_behalf_of').$type<SqliteRow<'settingsAuditEvents'>['onBehalfOf']>(),
    detailJson: jsonText('detail_json')
      .notNull()
      .default(sql`'{}'`)
      .$type<SqliteRow<'settingsAuditEvents'>['detailJson']>(),
    redactedPaths: jsonText('redacted_paths')
      .notNull()
      .default(sql`'[]'`)
      .$type<SqliteRow<'settingsAuditEvents'>['redactedPaths']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'settingsAuditEvents'>['createdAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'settingsAuditEvents'>['workspaceId']>(),
  },
  (table) => [
    unique('settings_audit_events_workspace_id_id_unique').on(table.workspaceId, table.id),
    index('settings_audit_events_command').on(table.workspaceId, table.command, table.id),
    index('settings_audit_events_person').on(table.workspaceId, table.onBehalfOf, table.id),
    index('settings_audit_events_result').on(table.workspaceId, table.outcome, table.id),
    index('settings_audit_events_created').on(table.workspaceId, table.createdAt, table.id),
    check('settings_audit_events_outcome', sql`outcome IN ('applied', 'refused')`),
    check(
      'settings_audit_events_actor_kind',
      sql`actor_kind IN ('user', 'agent', 'machine', 'system', 'platform')`,
    ),
    check(
      'settings_audit_events_system_has_no_human',
      sql`actor_kind <> 'system' OR on_behalf_of IS NULL`,
    ),
  ],
)

export const snoozes = pgTable(
  'snoozes',
  {
    userId: textC('user_id').notNull().$type<SqliteRow<'snoozes'>['userId']>(),
    sessionId: textC('session_id').notNull().$type<SqliteRow<'snoozes'>['sessionId']>(),
    snoozedUntil: textC('snoozed_until').$type<SqliteRow<'snoozes'>['snoozedUntil']>(),
    createdAt: isoTimestamp('created_at').notNull().$type<SqliteRow<'snoozes'>['createdAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'snoozes'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'snoozes_pk', columns: [table.workspaceId, table.userId, table.sessionId] }),
    index('idx_snoozes_session').on(table.workspaceId, table.sessionId),
  ],
)

export const stewardState = pgTable(
  'steward_state',
  {
    key: textC('key').notNull().$type<SqliteRow<'stewardState'>['key']>(),
    value: textC('value').notNull().$type<SqliteRow<'stewardState'>['value']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'stewardState'>['workspaceId']>(),
  },
  (table) => [primaryKey({ name: 'steward_state_pk', columns: [table.workspaceId, table.key] })],
)

export const subscriptionDeliveries = pgTable(
  'subscription_deliveries',
  {
    subscriptionId: textC('subscription_id')
      .notNull()
      .$type<SqliteRow<'subscriptionDeliveries'>['subscriptionId']>(),
    eventId: int8('event_id').notNull().$type<SqliteRow<'subscriptionDeliveries'>['eventId']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'subscriptionDeliveries'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'subscription_deliveries_pk',
      columns: [table.workspaceId, table.subscriptionId, table.eventId],
    }),
  ],
)

export const subscriptions = pgTable(
  'subscriptions',
  {
    id: textC('id').notNull().$type<SqliteRow<'subscriptions'>['id']>(),
    subscriberKind: textC('subscriber_kind')
      .notNull()
      .$type<SqliteRow<'subscriptions'>['subscriberKind']>(),
    subscriberId: textC('subscriber_id')
      .notNull()
      .$type<SqliteRow<'subscriptions'>['subscriberId']>(),
    event: textC('event').notNull().$type<SqliteRow<'subscriptions'>['event']>(),
    sourceKind: textC('source_kind').notNull().$type<SqliteRow<'subscriptions'>['sourceKind']>(),
    sourceRef: textC('source_ref').notNull().$type<SqliteRow<'subscriptions'>['sourceRef']>(),
    deliverNudge: boolean('deliver_nudge')
      .notNull()
      .default(true)
      .$type<SqliteRow<'subscriptions'>['deliverNudge']>(),
    deliverNotify: boolean('deliver_notify')
      .notNull()
      .default(false)
      .$type<SqliteRow<'subscriptions'>['deliverNotify']>(),
    origin: textC('origin')
      .notNull()
      .default(sql`'custom'`)
      .$type<SqliteRow<'subscriptions'>['origin']>(),
    enabled: boolean('enabled')
      .notNull()
      .default(true)
      .$type<SqliteRow<'subscriptions'>['enabled']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'subscriptions'>['createdAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'subscriptions'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'subscriptions_pk', columns: [table.workspaceId, table.id] }),
    index('idx_subscriptions_subscriber_event').on(
      table.workspaceId,
      table.subscriberId,
      table.sourceKind,
      table.event,
    ),
    index('idx_subscriptions_match').on(
      table.workspaceId,
      table.event,
      table.sourceKind,
      table.sourceRef,
    ),
    index('idx_subscriptions_created').on(table.workspaceId, table.createdAt, table.id),
  ],
)

export const tabOrder = pgTable(
  'tab_order',
  {
    userId: textC('user_id').notNull().$type<SqliteRow<'tabOrder'>['userId']>(),
    worktree: textC('worktree').notNull().$type<SqliteRow<'tabOrder'>['worktree']>(),
    ids: jsonText('ids').notNull().$type<SqliteRow<'tabOrder'>['ids']>(),
    updatedAt: isoTimestamp('updated_at').notNull().$type<SqliteRow<'tabOrder'>['updatedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'tabOrder'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'tab_order_pk',
      columns: [table.workspaceId, table.userId, table.worktree],
    }),
  ],
)

export const transcriptCosts = pgTable(
  'transcript_costs',
  {
    machineId: textC('machine_id').notNull().$type<SqliteRow<'transcriptCosts'>['machineId']>(),
    nativeId: textC('native_id').notNull().$type<SqliteRow<'transcriptCosts'>['nativeId']>(),
    path: textC('path').notNull().$type<SqliteRow<'transcriptCosts'>['path']>(),
    harness: textC('harness').notNull().$type<SqliteRow<'transcriptCosts'>['harness']>(),
    sessionId: textC('session_id').$type<SqliteRow<'transcriptCosts'>['sessionId']>(),
    issueId: textC('issue_id').$type<SqliteRow<'transcriptCosts'>['issueId']>(),
    scannedBytes: int8('scanned_bytes')
      .notNull()
      .default(0)
      .$type<SqliteRow<'transcriptCosts'>['scannedBytes']>(),
    firstTsMs: int8('first_ts_ms')
      .notNull()
      .default(0)
      .$type<SqliteRow<'transcriptCosts'>['firstTsMs']>(),
    lastTsMs: int8('last_ts_ms')
      .notNull()
      .default(0)
      .$type<SqliteRow<'transcriptCosts'>['lastTsMs']>(),
    messages: int8('messages')
      .notNull()
      .default(0)
      .$type<SqliteRow<'transcriptCosts'>['messages']>(),
    modelsJson: jsonText('models_json')
      .notNull()
      .$type<SqliteRow<'transcriptCosts'>['modelsJson']>(),
    windowModelsJson: jsonText('window_models_json')
      .notNull()
      .default(sql`'[]'`)
      .$type<SqliteRow<'transcriptCosts'>['windowModelsJson']>(),
    windowSinceMs: int8('window_since_ms')
      .notNull()
      .default(0)
      .$type<SqliteRow<'transcriptCosts'>['windowSinceMs']>(),
    updatedAt: isoTimestamp('updated_at')
      .notNull()
      .$type<SqliteRow<'transcriptCosts'>['updatedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'transcriptCosts'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'transcript_costs_pk',
      columns: [table.workspaceId, table.machineId, table.nativeId],
    }),
    index('idx_transcript_costs_issue').on(table.workspaceId, table.issueId),
    index('idx_transcript_costs_session').on(table.workspaceId, table.sessionId),
  ],
)

export const upstreamOutbox = pgTable(
  'upstream_outbox',
  {
    mutationId: textC('mutation_id').notNull().$type<SqliteRow<'upstreamOutbox'>['mutationId']>(),
    proc: textC('proc').notNull().$type<SqliteRow<'upstreamOutbox'>['proc']>(),
    input: textC('input').notNull().$type<SqliteRow<'upstreamOutbox'>['input']>(),
    queuedAt: int8('queued_at').notNull().$type<SqliteRow<'upstreamOutbox'>['queuedAt']>(),
    attempts: int8('attempts')
      .notNull()
      .default(0)
      .$type<SqliteRow<'upstreamOutbox'>['attempts']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'upstreamOutbox'>['workspaceId']>(),
    queueOrder: int8('queue_order')
      .notNull()
      .default(0)
      .$type<SqliteRow<'upstreamOutbox'>['queueOrder']>(),
  },
  (table) => [
    primaryKey({ name: 'upstream_outbox_pk', columns: [table.workspaceId, table.mutationId] }),
  ],
)

export const userDockShell = pgTable(
  'user_dock_shell',
  {
    userId: textC('user_id').notNull().$type<SqliteRow<'userDockShell'>['userId']>(),
    worktreeKey: textC('worktree_key').notNull().$type<SqliteRow<'userDockShell'>['worktreeKey']>(),
    sessionId: textC('session_id').notNull().$type<SqliteRow<'userDockShell'>['sessionId']>(),
    updatedAt: isoTimestamp('updated_at')
      .notNull()
      .$type<SqliteRow<'userDockShell'>['updatedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'userDockShell'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'user_dock_shell_pk',
      columns: [table.workspaceId, table.userId, table.worktreeKey],
    }),
    index('idx_user_dock_shell_session').on(table.workspaceId, table.sessionId),
    index('idx_user_dock_shell_worktree').on(table.workspaceId, table.worktreeKey),
  ],
)

export const userLayout = pgTable(
  'user_layout',
  {
    userId: textC('user_id').notNull().$type<SqliteRow<'userLayout'>['userId']>(),
    key: textC('key').notNull().$type<SqliteRow<'userLayout'>['key']>(),
    value: textC('value').notNull().$type<SqliteRow<'userLayout'>['value']>(),
    updatedAt: isoTimestamp('updated_at').notNull().$type<SqliteRow<'userLayout'>['updatedAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'userLayout'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'user_layout_pk', columns: [table.workspaceId, table.userId, table.key] }),
  ],
)

export const userPreferences = pgTable(
  'user_preferences',
  {
    userId: textC('user_id').notNull().$type<SqliteRow<'userPreferences'>['userId']>(),
    key: textC('key').notNull().$type<SqliteRow<'userPreferences'>['key']>(),
    value: textC('value').notNull().$type<SqliteRow<'userPreferences'>['value']>(),
    updatedAt: isoTimestamp('updated_at')
      .notNull()
      .$type<SqliteRow<'userPreferences'>['updatedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'userPreferences'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'user_preferences_pk',
      columns: [table.workspaceId, table.userId, table.key],
    }),
  ],
)

export const users = pgTable(
  'users',
  {
    id: textC('id').notNull().$type<SqliteRow<'users'>['id']>(),
    displayName: textC('display_name').notNull().$type<SqliteRow<'users'>['displayName']>(),
    email: textC('email').$type<SqliteRow<'users'>['email']>(),
    cloudAccountId: textC('account_id').$type<SqliteRow<'users'>['cloudAccountId']>(),
    avatar: textC('avatar').$type<SqliteRow<'users'>['avatar']>(),
    role: textC('role').notNull().$type<SqliteRow<'users'>['role']>(),
    createdAt: isoTimestamp('created_at').notNull().$type<SqliteRow<'users'>['createdAt']>(),
    disabledAt: isoTimestamp('disabled_at').$type<SqliteRow<'users'>['disabledAt']>(),
    removedAt: isoTimestamp('removed_at').$type<SqliteRow<'users'>['removedAt']>(),
    authzGeneration: int8('authz_generation')
      .notNull()
      .default(0)
      .$type<SqliteRow<'users'>['authzGeneration']>(),
    authzChangedAt: isoTimestamp('authz_changed_at').$type<SqliteRow<'users'>['authzChangedAt']>(),
    membershipVersion: int8('membership_version')
      .notNull()
      .default(0)
      .$type<SqliteRow<'users'>['membershipVersion']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'users'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'users_pk', columns: [table.workspaceId, table.id] }),
    uniqueIndex('users_email_unique').on(table.workspaceId, sql`lower("email")`),
    uniqueIndex('users_account_id_unique').on(table.workspaceId, table.cloudAccountId),
  ],
)

export const vaultKey = pgTable(
  'vault_key',
  {
    id: int8('id').notNull().$type<SqliteRow<'vaultKey'>['id']>(),
    keyId: textC('key_id').notNull().$type<SqliteRow<'vaultKey'>['keyId']>(),
    wrappedDataKey: textC('wrapped_data_key')
      .notNull()
      .$type<SqliteRow<'vaultKey'>['wrappedDataKey']>(),
    createdAt: isoTimestamp('created_at').notNull().$type<SqliteRow<'vaultKey'>['createdAt']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'vaultKey'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'vault_key_pk', columns: [table.workspaceId, table.id] }),
    check('vault_key_one_row', sql`id = 1`),
  ],
)

export const workflowBindings = pgTable(
  'workflow_bindings',
  {
    targetKind: textC('target_kind').notNull().$type<SqliteRow<'workflowBindings'>['targetKind']>(),
    targetId: textC('target_id').notNull().$type<SqliteRow<'workflowBindings'>['targetId']>(),
    revisionId: textC('revision_id').notNull().$type<SqliteRow<'workflowBindings'>['revisionId']>(),
    updatedByKind: textC('updated_by_kind')
      .notNull()
      .$type<SqliteRow<'workflowBindings'>['updatedByKind']>(),
    updatedById: textC('updated_by_id').$type<SqliteRow<'workflowBindings'>['updatedById']>(),
    updatedAt: isoTimestamp('updated_at')
      .notNull()
      .$type<SqliteRow<'workflowBindings'>['updatedAt']>(),
    ownerUserId: textC('owner_user_id')
      .notNull()
      .$type<SqliteRow<'workflowBindings'>['ownerUserId']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'workflowBindings'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'workflow_bindings_pk',
      columns: [table.workspaceId, table.targetKind, table.targetId],
    }),
    foreignKey({
      name: 'fk_workflow_bindings_revision_id_workflow_revisions_id_fk',
      columns: [table.workspaceId, table.revisionId],
      foreignColumns: [workflowRevisions.workspaceId, workflowRevisions.id],
    }).onDelete('restrict'),
    check(
      'workflow_bindings_check_13',
      sql`target_kind IN ('global', 'repository', 'issue', 'session')`,
    ),
    check('workflow_bindings_check_14', sql`updated_by_kind IN ('operator', 'session')`),
  ],
)

export const workflowEvents = pgTable(
  'workflow_events',
  {
    id: int8('id')
      .primaryKey()
      .generatedByDefaultAsIdentity()
      .$type<SqliteRow<'workflowEvents'>['id']>(),
    workflowId: textC('workflow_id').$type<SqliteRow<'workflowEvents'>['workflowId']>(),
    runId: textC('run_id').$type<SqliteRow<'workflowEvents'>['runId']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'workflowEvents'>['kind']>(),
    actorKind: textC('actor_kind').notNull().$type<SqliteRow<'workflowEvents'>['actorKind']>(),
    actorId: textC('actor_id').$type<SqliteRow<'workflowEvents'>['actorId']>(),
    onBehalfOf: textC('on_behalf_of').$type<SqliteRow<'workflowEvents'>['onBehalfOf']>(),
    payloadJson: jsonText('payload_json')
      .notNull()
      .default(sql`'{}'`)
      .$type<SqliteRow<'workflowEvents'>['payloadJson']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'workflowEvents'>['createdAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'workflowEvents'>['workspaceId']>(),
  },
  (table) => [
    unique('workflow_events_workspace_id_id_unique').on(table.workspaceId, table.id),
    index('workflow_events_run').on(table.workspaceId, table.runId, table.id),
    index('workflow_events_workflow').on(table.workspaceId, table.workflowId, table.id),
    check('workflow_events_check_19', sql`actor_kind IN ('operator', 'session')`),
  ],
)

export const workflowRevisions = pgTable(
  'workflow_revisions',
  {
    id: textC('id').notNull().$type<SqliteRow<'workflowRevisions'>['id']>(),
    workflowId: textC('workflow_id')
      .notNull()
      .$type<SqliteRow<'workflowRevisions'>['workflowId']>(),
    version: int8('version').notNull().$type<SqliteRow<'workflowRevisions'>['version']>(),
    instructions: textC('instructions')
      .notNull()
      .$type<SqliteRow<'workflowRevisions'>['instructions']>(),
    stepsJson: jsonText('steps_json')
      .notNull()
      .default(sql`'[]'`)
      .$type<SqliteRow<'workflowRevisions'>['stepsJson']>(),
    createdByKind: textC('created_by_kind')
      .notNull()
      .$type<SqliteRow<'workflowRevisions'>['createdByKind']>(),
    createdById: textC('created_by_id').$type<SqliteRow<'workflowRevisions'>['createdById']>(),
    createdAt: isoTimestamp('created_at')
      .notNull()
      .$type<SqliteRow<'workflowRevisions'>['createdAt']>(),
    publishedAt:
      isoTimestamp('published_at').$type<SqliteRow<'workflowRevisions'>['publishedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'workflowRevisions'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'workflow_revisions_pk', columns: [table.workspaceId, table.id] }),
    unique('workflow_revisions_workspace_id_workflow_id_version_unique').on(
      table.workspaceId,
      table.workflowId,
      table.version,
    ),
    index('workflow_revisions_workflow').on(table.workspaceId, table.workflowId, table.version),
    foreignKey({
      name: 'fk_workflow_revisions_workflow_id_workflows_id_fk',
      columns: [table.workspaceId, table.workflowId],
      foreignColumns: [workflows.workspaceId, workflows.id],
    }).onDelete('cascade'),
    check('workflow_revisions_check_11', sql`version > 0`),
    check('workflow_revisions_check_12', sql`created_by_kind IN ('operator', 'session')`),
  ],
)

export const workflowRunSteps = pgTable(
  'workflow_run_steps',
  {
    runId: textC('run_id').notNull().$type<SqliteRow<'workflowRunSteps'>['runId']>(),
    stepId: textC('step_id').notNull().$type<SqliteRow<'workflowRunSteps'>['stepId']>(),
    position: int8('position').notNull().$type<SqliteRow<'workflowRunSteps'>['position']>(),
    title: textC('title').notNull().$type<SqliteRow<'workflowRunSteps'>['title']>(),
    instructions: textC('instructions')
      .notNull()
      .default(sql`''`)
      .$type<SqliteRow<'workflowRunSteps'>['instructions']>(),
    completionGuidance: textC('completion_guidance')
      .notNull()
      .default(sql`''`)
      .$type<SqliteRow<'workflowRunSteps'>['completionGuidance']>(),
    agentProfileId:
      textC('agent_profile_id').$type<SqliteRow<'workflowRunSteps'>['agentProfileId']>(),
    agentProfileJson:
      jsonText('agent_profile_json').$type<SqliteRow<'workflowRunSteps'>['agentProfileJson']>(),
    status: textC('status').notNull().$type<SqliteRow<'workflowRunSteps'>['status']>(),
    assignedSessionId:
      textC('assigned_session_id').$type<SqliteRow<'workflowRunSteps'>['assignedSessionId']>(),
    attempt: int8('attempt').notNull().default(1).$type<SqliteRow<'workflowRunSteps'>['attempt']>(),
    summary: textC('summary')
      .notNull()
      .default(sql`''`)
      .$type<SqliteRow<'workflowRunSteps'>['summary']>(),
    evidenceJson: jsonText('evidence_json')
      .notNull()
      .default(sql`'{}'`)
      .$type<SqliteRow<'workflowRunSteps'>['evidenceJson']>(),
    observationJson:
      jsonText('observation_json').$type<SqliteRow<'workflowRunSteps'>['observationJson']>(),
    warningsJson: jsonText('warnings_json')
      .notNull()
      .default(sql`'[]'`)
      .$type<SqliteRow<'workflowRunSteps'>['warningsJson']>(),
    startedAt: isoTimestamp('started_at').$type<SqliteRow<'workflowRunSteps'>['startedAt']>(),
    completedAt: isoTimestamp('completed_at').$type<SqliteRow<'workflowRunSteps'>['completedAt']>(),
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'workflowRunSteps'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({
      name: 'workflow_run_steps_pk',
      columns: [table.workspaceId, table.runId, table.stepId],
    }),
    unique('workflow_run_steps_workspace_id_run_id_position_unique').on(
      table.workspaceId,
      table.runId,
      table.position,
    ),
    index('workflow_run_steps_assignee').on(
      table.workspaceId,
      table.assignedSessionId,
      table.status,
    ),
    foreignKey({
      name: 'fk_workflow_run_steps_run_id_workflow_runs_id_fk',
      columns: [table.workspaceId, table.runId],
      foreignColumns: [workflowRuns.workspaceId, workflowRuns.id],
    }).onDelete('cascade'),
    check('workflow_run_steps_check_16', sql`position >= 0`),
    check(
      'workflow_run_steps_check_17',
      sql`status IN ('pending', 'active', 'blocked', 'complete', 'skipped')`,
    ),
    check('workflow_run_steps_check_18', sql`attempt > 0`),
  ],
)

export const workflowRuns = pgTable(
  'workflow_runs',
  {
    id: textC('id').notNull().$type<SqliteRow<'workflowRuns'>['id']>(),
    subjectKind: textC('subject_kind').notNull().$type<SqliteRow<'workflowRuns'>['subjectKind']>(),
    subjectId: textC('subject_id').notNull().$type<SqliteRow<'workflowRuns'>['subjectId']>(),
    coordinatorSessionId: textC('coordinator_session_id')
      .notNull()
      .$type<SqliteRow<'workflowRuns'>['coordinatorSessionId']>(),
    revisionId: textC('revision_id').notNull().$type<SqliteRow<'workflowRuns'>['revisionId']>(),
    status: textC('status').notNull().$type<SqliteRow<'workflowRuns'>['status']>(),
    supersedesRunId:
      textC('supersedes_run_id').$type<SqliteRow<'workflowRuns'>['supersedesRunId']>(),
    startedAt: isoTimestamp('started_at').notNull().$type<SqliteRow<'workflowRuns'>['startedAt']>(),
    completedAt: isoTimestamp('completed_at').$type<SqliteRow<'workflowRuns'>['completedAt']>(),
    ownerUserId: textC('owner_user_id').notNull().$type<SqliteRow<'workflowRuns'>['ownerUserId']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'workflowRuns'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'workflow_runs_pk', columns: [table.workspaceId, table.id] }),
    uniqueIndex('workflow_runs_one_live_subject')
      .on(table.workspaceId, table.subjectKind, table.subjectId)
      .where(sql`"status" IN ('active', 'blocked')`),
    index('workflow_runs_coordinator').on(
      table.workspaceId,
      table.coordinatorSessionId,
      sql`"started_at" desc`,
    ),
    index('workflow_runs_status').on(table.workspaceId, table.status, table.startedAt),
    index('workflow_runs_subject').on(
      table.workspaceId,
      table.subjectKind,
      table.subjectId,
      table.startedAt,
    ),
    index('workflow_runs_started').on(table.workspaceId, table.startedAt, table.id),
    foreignKey({
      name: 'fk_workflow_runs_revision_id_workflow_revisions_id_fk',
      columns: [table.workspaceId, table.revisionId],
      foreignColumns: [workflowRevisions.workspaceId, workflowRevisions.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'fk_workflow_runs_supersedes_run_id_workflow_runs_id_fk',
      columns: [table.workspaceId, table.supersedesRunId],
      foreignColumns: [table.workspaceId, table.id],
    }),
    check('workflow_runs_check_23', sql`subject_kind IN ('issue', 'session')`),
    check('workflow_runs_check_24', sql`status IN ('active', 'blocked', 'complete', 'superseded')`),
  ],
)

export const workflows = pgTable(
  'workflows',
  {
    id: textC('id').notNull().$type<SqliteRow<'workflows'>['id']>(),
    name: textC('name').notNull().$type<SqliteRow<'workflows'>['name']>(),
    description: textC('description')
      .notNull()
      .default(sql`''`)
      .$type<SqliteRow<'workflows'>['description']>(),
    scope: textC('scope').notNull().$type<SqliteRow<'workflows'>['scope']>(),
    scopeRef: textC('scope_ref').$type<SqliteRow<'workflows'>['scopeRef']>(),
    latestRevisionId:
      textC('latest_revision_id').$type<SqliteRow<'workflows'>['latestRevisionId']>(),
    archivedAt: isoTimestamp('archived_at').$type<SqliteRow<'workflows'>['archivedAt']>(),
    createdByKind: textC('created_by_kind')
      .notNull()
      .$type<SqliteRow<'workflows'>['createdByKind']>(),
    createdById: textC('created_by_id').$type<SqliteRow<'workflows'>['createdById']>(),
    createdAt: isoTimestamp('created_at').notNull().$type<SqliteRow<'workflows'>['createdAt']>(),
    updatedAt: isoTimestamp('updated_at').notNull().$type<SqliteRow<'workflows'>['updatedAt']>(),
    ownerUserId: textC('owner_user_id').notNull().$type<SqliteRow<'workflows'>['ownerUserId']>(),
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'workflows'>['workspaceId']>(),
  },
  (table) => [
    primaryKey({ name: 'workflows_pk', columns: [table.workspaceId, table.id] }),
    uniqueIndex('workflows_scope_name_active')
      .on(table.workspaceId, table.scope, sql`COALESCE("scope_ref", '')`, table.name)
      .where(sql`"archived_at" IS NULL`),
    check('workflows_check_21', sql`scope IN ('global', 'repository', 'task')`),
    check('workflows_check_22', sql`created_by_kind IN ('operator', 'session')`),
  ],
)

export const workspaceLifecycleEvents = pgTable(
  'workspace_lifecycle_events',
  {
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'workspaceLifecycleEvents'>['workspaceId']>(),
    id: textC('id').notNull().$type<SqliteRow<'workspaceLifecycleEvents'>['id']>(),
    at: int8('at').notNull().$type<SqliteRow<'workspaceLifecycleEvents'>['at']>(),
    event: textC('event').notNull().$type<SqliteRow<'workspaceLifecycleEvents'>['event']>(),
    kind: textC('kind').$type<SqliteRow<'workspaceLifecycleEvents'>['kind']>(),
    level: textC('level').$type<SqliteRow<'workspaceLifecycleEvents'>['level']>(),
    by: textC('by').notNull().$type<SqliteRow<'workspaceLifecycleEvents'>['by']>(),
    detail: textC('detail').$type<SqliteRow<'workspaceLifecycleEvents'>['detail']>(),
  },
  (table) => [
    primaryKey({ name: 'workspace_lifecycle_events_pk', columns: [table.workspaceId, table.id] }),
  ],
)

export const workspaceMeta = pgTable(
  'workspace_meta',
  {
    workspaceId: textC('workspace_id').notNull().$type<SqliteRow<'workspaceMeta'>['workspaceId']>(),
    key: textC('key').notNull().$type<SqliteRow<'workspaceMeta'>['key']>(),
    value: textC('value').notNull().$type<SqliteRow<'workspaceMeta'>['value']>(),
  },
  (table) => [primaryKey({ name: 'workspace_meta_pk', columns: [table.workspaceId, table.key] })],
)

export const workspaceSecrets = pgTable(
  'workspace_secrets',
  {
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'workspaceSecrets'>['workspaceId']>(),
    key: textC('key').notNull().$type<SqliteRow<'workspaceSecrets'>['key']>(),
    value: textC('value').notNull().$type<SqliteRow<'workspaceSecrets'>['value']>(),
    updatedAt: isoTimestamp('updated_at')
      .notNull()
      .$type<SqliteRow<'workspaceSecrets'>['updatedAt']>(),
  },
  (table) => [
    primaryKey({ name: 'workspace_secrets_pk', columns: [table.workspaceId, table.key] }),
  ],
)

export const workspaceState = pgTable(
  'workspace_state',
  {
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'workspaceState'>['workspaceId']>(),
    createdAt: int8('created_at').notNull().$type<SqliteRow<'workspaceState'>['createdAt']>(),
    deletedAt: int8('deleted_at').$type<SqliteRow<'workspaceState'>['deletedAt']>(),
    purgeStartedAt: int8('purge_started_at').$type<SqliteRow<'workspaceState'>['purgeStartedAt']>(),
    blobsRemovedAt: int8('blobs_removed_at').$type<SqliteRow<'workspaceState'>['blobsRemovedAt']>(),
  },
  (table) => [
    primaryKey({ name: 'workspace_state_pk', columns: [table.workspaceId] }),
    index('idx_workspace_state_blobs_due')
      .on(table.deletedAt)
      .where(sql`deleted_at IS NOT NULL AND blobs_removed_at IS NULL`),
  ],
)

export const workspaceSuspensions = pgTable(
  'workspace_suspensions',
  {
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'workspaceSuspensions'>['workspaceId']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'workspaceSuspensions'>['kind']>(),
    level: textC('level').notNull().$type<SqliteRow<'workspaceSuspensions'>['level']>(),
    reason: textC('reason').notNull().$type<SqliteRow<'workspaceSuspensions'>['reason']>(),
    setBy: textC('set_by').notNull().$type<SqliteRow<'workspaceSuspensions'>['setBy']>(),
    setAt: int8('set_at').notNull().$type<SqliteRow<'workspaceSuspensions'>['setAt']>(),
  },
  (table) => [
    primaryKey({ name: 'workspace_suspensions_pk', columns: [table.workspaceId, table.kind] }),
    index('idx_workspace_suspensions_figures').on(table.kind, table.level),
    check('workspace_suspensions_kind', sql`kind IN ('billing', 'abuse', 'deletion', 'importing')`),
    check('workspace_suspensions_level', sql`level IN ('read_only', 'suspended', 'deleting')`),
  ],
)

export const workspaceUploadCharges = pgTable(
  'workspace_upload_charges',
  {
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'workspaceUploadCharges'>['workspaceId']>(),
    storageKey: textC('storage_key')
      .notNull()
      .$type<SqliteRow<'workspaceUploadCharges'>['storageKey']>(),
    kind: textC('kind').notNull().$type<SqliteRow<'workspaceUploadCharges'>['kind']>(),
    generation: int8('generation')
      .notNull()
      .$type<SqliteRow<'workspaceUploadCharges'>['generation']>(),
    bytes: int8('bytes').notNull().$type<SqliteRow<'workspaceUploadCharges'>['bytes']>(),
  },
  (table) => [
    primaryKey({
      name: 'workspace_upload_charges_pk',
      columns: [table.workspaceId, table.storageKey, table.kind, table.generation],
    }),
    index('idx_workspace_upload_charges_generation').on(
      table.workspaceId,
      table.kind,
      table.generation,
      table.storageKey,
    ),
    check('workspace_upload_charges_nonnegative', sql`"generation" >= 0 AND "bytes" >= 0`),
    check('workspace_upload_charges_kind', sql`"kind" IN ('reserved', 'measured')`),
  ],
)

export const workspaceUsage = pgTable(
  'workspace_usage',
  {
    workspaceId: textC('workspace_id')
      .notNull()
      .$type<SqliteRow<'workspaceUsage'>['workspaceId']>(),
    storedBlobBytes: int8('stored_blob_bytes')
      .notNull()
      .$type<SqliteRow<'workspaceUsage'>['storedBlobBytes']>(),
    storedRowBytes: int8('stored_row_bytes')
      .notNull()
      .$type<SqliteRow<'workspaceUsage'>['storedRowBytes']>(),
    acceptedUploadBytes: int8('accepted_upload_bytes')
      .notNull()
      .default(0)
      .$type<SqliteRow<'workspaceUsage'>['acceptedUploadBytes']>(),
    releasedUploadBytes: int8('released_upload_bytes')
      .notNull()
      .default(0)
      .$type<SqliteRow<'workspaceUsage'>['releasedUploadBytes']>(),
    uploadGeneration: int8('upload_generation')
      .notNull()
      .default(0)
      .$type<SqliteRow<'workspaceUsage'>['uploadGeneration']>(),
    measuredUploadGeneration: int8('measured_upload_generation')
      .notNull()
      .default(0)
      .$type<SqliteRow<'workspaceUsage'>['measuredUploadGeneration']>(),
    measuredAt: isoTimestamp('measured_at')
      .notNull()
      .$type<SqliteRow<'workspaceUsage'>['measuredAt']>(),
  },
  (table) => [
    primaryKey({ name: 'workspace_usage_pk', columns: [table.workspaceId] }),
    check(
      'workspace_usage_nonnegative',
      sql`stored_blob_bytes >= 0 AND stored_row_bytes >= 0 AND accepted_upload_bytes >= 0`,
    ),
  ],
)
