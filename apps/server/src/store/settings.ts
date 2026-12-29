// workspace-scoped (POD-6959)
import { captureWrite } from '../sync/capture-pg'
/**
 * Settings/meta aggregate — owns the workspace's key/value rows (`workspace_meta`):
 * the settings blob, the saved machine model lists, the membership cursor and
 * the workspace's upgrade receipts. (It also owned the node⇄hub sync cursor and the
 * received-state blobs until POD-309 retired the dialer that produced them.)
 *
 * ONE WORKSPACE'S ROWS (POD-7013, POD-6959 design 2.1). The repository is built for
 * one workspace, and every key it reads or writes is that workspace's, except one:
 * the legacy identity links receipt, which the migrator itself reads and so stays an
 * install key of `meta`, through a global definition.
 *
 * ---------------------------------------------------------------------------
 * THE BLOB IS NO LONGER THE WHOLE ANSWER (POD-1213)
 * ---------------------------------------------------------------------------
 *
 * ADR 1's matrix puts this blob's leaves on three rows. POD-419 moved the
 * `server-secrets` third into `server_secrets`; POD-1213 moved the
 * `preferences-personal` twenty-four into `user_preferences`, keyed by user. What
 * remains in `meta['settings']` is the `preferences-instance` tier — a property of
 * the DEPLOYMENT, which every reader must resolve identically.
 *
 * So there are now TWO reads and they answer different questions:
 *
 *   - {@link SettingsRepository.getSettings} — the blob as stored. Instance tier
 *     is authoritative; the personal leaves are whatever the shape defaults to.
 *     It belongs to consumers that only need instance policy.
 *   - {@link SettingsRepository.getSettingsFor} — the blob RESOLVED FOR ONE
 *     PERSON. This is what a client is served and what any personal-tier consumer
 *     must read.
 *
 * The resolution is an overlay and never a merge back into storage: a per-user row
 * wins, and the blob's value is the fallback ONLY where no row exists. Writing the
 * resolved object back through {@link setSettings} would re-plant one person's
 * preferences on the shared row, which is the leak this issue removed — so
 * {@link setSettingsFor} is the write half, and it partitions by tier rather than
 * trusting its caller.
 */

import { randomUUID } from 'node:crypto'
import { applySettingsPatch, changedSettingsLeaves, readSettingsLeaf } from '@podium/commands'
import {
  asUserId,
  type MachineId,
  MachineModelCatalog,
  type UserId,
  type UserPreferencesWire,
} from '@podium/model'
import { normalizeSettings, type PodiumSettings } from '@podium/runtime'
import {
  type LayeredKey,
  type LayeredSettings,
  loadConfig,
  type PodiumConfig,
  resolveSetting,
} from '@podium/runtime/config'
import { TIER_DEFAULTS } from '@podium/telemetry'
import { and, eq, gte, lt, sql } from 'drizzle-orm'
import type { workspaceMeta } from '../migrations/schema'
import { CommittedRows } from './committed-rows'
import { applyAfterCommit, spanOpen } from './executor'
import { operationLoader } from './executor/operation-loader'
import type { TransactionRunner, WorkspaceDb, WorkspaceQueries } from './executor/sync-drizzle'
import {
  inListOf,
  inListSize,
  inListValues,
  inWorkspace,
  param,
  prepared,
  preparedFamily,
  preparedGlobal,
  WORKSPACE,
} from './executor/sync-drizzle'
import { jobDatabaseNow } from './job-clock'
import { MachineRecordWrites } from './machine-record-writes'
import { isPersonalPreferenceKey, UserPreferencesRepository } from './user-preferences'
import { MOVE_ROTATION_KEY } from './workspace-package'

/** What the environment and config.json say about telemetry; `undefined` = no say. */
interface TelemetryAboveDatabase {
  usage: 'on' | 'off' | 'absent' | undefined
  crash: 'on' | 'off' | 'absent' | undefined
  installId: string | undefined
}

/**
 * Whether these deployment values, under `above`, leave a tier effectively on
 * with no install id from any layer. Pure: it runs inside a transaction.
 * Layer order matches resolveSetting: env, then config.json, then the database,
 * then the tier default.
 */
function needsTelemetryIdentity(
  deployment: PodiumSettings['deployment'],
  above: TelemetryAboveDatabase,
): boolean {
  if (above.installId ?? deployment.telemetryInstallId) return false
  const on = (tier: 'usage' | 'crash', stored: 'on' | 'off' | undefined): boolean => {
    const chosen = above[tier] ?? stored
    return (chosen === undefined || chosen === 'absent' ? TIER_DEFAULTS[tier] : chosen) === 'on'
  }
  return on('usage', deployment.telemetryUsage) || on('crash', deployment.telemetryCrash)
}

/** The layered view of a settings blob: its deployment values and the transcript lake. */
function layeredOf({ deployment, transcripts }: PodiumSettings): LayeredSettings {
  return {
    ...deployment,
    transcriptLake:
      transcripts.mirror === undefined ? undefined : transcripts.mirror ? 'on' : 'off',
  }
}

/**
 * One layered setting as the layers ABOVE the database answer it: the environment, then
 * config.json, then the default. Pure: no database read, so a boot fact or a read before a
 * transaction opens.
 */
export function resolveAboveDatabase<K extends LayeredKey>(
  key: K,
  config: PodiumConfig = loadConfig(),
) {
  return resolveSetting(key, config, process.env, {})
}

// Every query this repository runs, prepared once per store [POD-6147].

/** The workspace key holding the hibernation policy's revision (POD-7681). */
const HIBERNATION_REVISION_KEY = 'hibernation_revision'
const APPLIED_MEMBERSHIP_VERSION_KEY = 'identity.appliedMembershipVersion'
/**
 * A client app's log level (POD-8164): the raise, and one answer per process holding client
 * sockets, `client_log_level_reached:<holder>`. The answers are the keys from the first to the
 * last, `:` and the next character `;` bounding them: no LIKE pattern, whose `_` is a wildcard.
 */
const CLIENT_LOG_LEVEL_KEY = 'client_log_level'
const CLIENT_LOG_ANSWER_FIRST = 'client_log_level_reached:'
const CLIENT_LOG_ANSWER_END = 'client_log_level_reached;'
/** An install key of `meta`: the migrator reads it before any repository exists. */
const LEGACY_LINKS_IMPORTED_KEY = 'identity.legacyLinksImported'

// The worker counts one eligible source row per guarded push finish. Only a pointer
// to the latest row is needed, never the address, notice text or signed link.
export interface NoticeMailState {
  lastSentAt: number
  pending: number
  source: string
  event: string
}
const noticeMailState = prepared((db, t) =>
  db
    .select({ now: jobDatabaseNow(db).mapWith(Number), value: t.workspaceMeta.value })
    .from(sql`(SELECT 1) AS mail_clock`)
    .leftJoin(
      t.workspaceMeta,
      inWorkspace(t.workspaceMeta, eq(t.workspaceMeta.key, param(t.workspaceMeta.key, 'key'))),
    )
    .prepare(),
)

/** One workspace key's value: every workspace read here, whichever key it names. */
const workspaceValue = prepared((db, t) =>
  db
    .select({ value: t.workspaceMeta.value })
    .from(t.workspaceMeta)
    .where(inWorkspace(t.workspaceMeta, eq(t.workspaceMeta.key, param(t.workspaceMeta.key, 'key'))))
    .prepare(),
)

const modelCatalogValues = preparedFamily((db, t, size: number) =>
  db
    .select({ key: t.workspaceMeta.key, value: t.workspaceMeta.value })
    .from(t.workspaceMeta)
    .where(inWorkspace(t.workspaceMeta, inListOf(t.workspaceMeta.key, size)))
    .prepare(),
)

/** The workspace's keys from `first` (included) to `end` (excluded), with their values. */
const workspaceValuesBetween = prepared((db, t) =>
  db
    .select({ key: t.workspaceMeta.key, value: t.workspaceMeta.value })
    .from(t.workspaceMeta)
    .where(
      inWorkspace(
        t.workspaceMeta,
        and(
          gte(t.workspaceMeta.key, param(t.workspaceMeta.key, 'first')),
          lt(t.workspaceMeta.key, param(t.workspaceMeta.key, 'end')),
        ),
      ),
    )
    .prepare(),
)

const deleteWorkspaceValue = prepared((db, t) =>
  captureWrite(
    db
      .delete(t.workspaceMeta)
      .where(
        inWorkspace(t.workspaceMeta, eq(t.workspaceMeta.key, param(t.workspaceMeta.key, 'key'))),
      )
      .returning(),
  ).prepare(),
)

const upsertWorkspaceValue = prepared((db, t) =>
  captureWrite(
    db
      .insert(t.workspaceMeta)
      .values({
        workspaceId: WORKSPACE,
        key: sql.placeholder('key'),
        value: sql.placeholder('value'),
      })
      .onConflictDoUpdate({
        target: [t.workspaceMeta.workspaceId, t.workspaceMeta.key],
        set: { value: sql.placeholder('value') },
      })
      .returning(),
  ).prepare(),
)

/** The install's identity links receipt (`meta`), read by the migrator too. */
const legacyLinksReceipt = preparedGlobal((db, t) =>
  db
    .select({ value: t.meta.value })
    .from(t.meta)
    .where(eq(t.meta.key, LEGACY_LINKS_IMPORTED_KEY))
    .prepare(),
)

const recordLegacyLinksReceipt = preparedGlobal((db, t) =>
  captureWrite(
    db
      .insert(t.meta)
      .values({ key: LEGACY_LINKS_IMPORTED_KEY, value: '1' })
      .onConflictDoUpdate({ target: t.meta.key, set: { value: '1' } }),
  ).prepare(),
)

/**
 * Runs the blob write for the feed, inside that write's transaction (POD-6677):
 * the `instancePreferences` feed capture. It is handed the write itself and
 * runs it as a change-log commit (POD-6920).
 */
export type InstancePreferencesFeedCapture = (
  write: () => Promise<void>,
  next?: PodiumSettings,
) => Promise<void>

const projectPrefix = (machineId: MachineId) => 'project_setup:' + JSON.stringify(machineId)

export type ProjectReceipt = {
  repoId: string
  path: string
  sessionId: string
  setup: import('@podium/protocol/daemon').ProjectHookReport
  resume?: import('@podium/protocol/daemon').ProjectHookReport
}

/** A pointer only. File names, omissions and contents stay in the sealed object. */
export type SandboxSetupRef = {
  version: number
  saved?: { id: string; digest: string; source: MachineId; keyId: string; hasFiles: boolean }
}

export class SettingsRepository {
  readonly committedRows: CommittedRows<typeof workspaceMeta.$inferSelect>
  private instanceFeedCapture: InstancePreferencesFeedCapture | undefined

  /** Install the instance preferences feed capture, run inside every blob write. */
  setInstanceFeedCapture(capture: InstancePreferencesFeedCapture): () => void {
    this.instanceFeedCapture = capture
    return () => {
      if (this.instanceFeedCapture === capture) this.instanceFeedCapture = undefined
    }
  }

  /**
   * THE DEPLOYMENT'S LAYERED VALUES, READ NOW (POD-8387). Nothing is held between
   * operations: inside one operation the blob is read once ({@link getSettings}), and the
   * next operation reads it again, so a write by any process (an api process, the machine
   * process, a second writer on SQLite) is seen at the next read.
   */
  async layered(): Promise<LayeredSettings> {
    return layeredOf(await this.getSettings())
  }

  /** One layered setting: the environment, then config.json, then the database, then the default. */
  async resolve<K extends LayeredKey>(key: K, config: PodiumConfig = loadConfig()) {
    return resolveSetting(key, config, process.env, await this.layered())
  }

  /** The telemetry configuration every layer resolves to, read now. */
  async telemetryConfig() {
    const config = loadConfig()
    const layered = await this.layered()
    const resolve = <K extends LayeredKey>(key: K) =>
      resolveSetting(key, config, process.env, layered).value
    const usage = resolve('telemetryUsage')
    const crash = resolve('telemetryCrash')
    return {
      ...config,
      telemetry: {
        ...config.telemetry,
        usage: usage === 'absent' ? undefined : usage,
        crash: crash === 'absent' ? undefined : crash,
        installId: resolve('telemetryInstallId'),
        since: resolve('telemetrySince'),
      },
    }
  }

  /**
   * The telemetry layers that sit ABOVE the database: the environment (kill
   * switches included) and config.json. Read BEFORE a transaction opens, since a
   * transaction body may not touch the filesystem or the environment
   * (lint:span-effects, spec §6 rule 19).
   */
  private telemetryAboveDatabase(): TelemetryAboveDatabase {
    const config = loadConfig()
    const above = <K extends 'telemetryUsage' | 'telemetryCrash' | 'telemetryInstallId'>(
      key: K,
    ) => {
      const resolved = resolveAboveDatabase(key, config)
      return resolved.source === 'env' || resolved.source === 'file' ? resolved.value : undefined
    }
    return {
      usage: above('telemetryUsage'),
      crash: above('telemetryCrash'),
      installId: above('telemetryInstallId'),
    }
  }

  async updateDeployment(
    values: Partial<PodiumSettings['deployment']>,
    firstConsentIdentity?: { installId: string; since: number },
  ): Promise<void> {
    const above = firstConsentIdentity ? this.telemetryAboveDatabase() : undefined
    await this.createOrJoinTransaction(async () => {
      await this.writeDeployment(values, firstConsentIdentity, above)
    })
  }

  private async writeDeployment(
    values: Partial<PodiumSettings['deployment']>,
    firstConsentIdentity: { installId: string; since: number } | undefined,
    above: TelemetryAboveDatabase | undefined,
  ): Promise<void> {
    const current = await this.getSettings()
    const deployment = { ...current.deployment, ...values }
    if (firstConsentIdentity && above && needsTelemetryIdentity(deployment, above)) {
      deployment.telemetryInstallId = firstConsentIdentity.installId
      deployment.telemetrySince = firstConsentIdentity.since
    }
    await this.setSettings({ ...current, deployment })
  }

  /**
   * Usage reports are on by default (POD-5922), so a server can be effectively
   * on without anyone ever pressing a switch — and the emitter builds nothing
   * without an install id. Mint and persist one, once, at boot. A box with every
   * tier off (or a kill switch set) gets no identifier. Returns whether it wrote.
   */
  async ensureTelemetryIdentity(now: number = Date.now()): Promise<boolean> {
    const above = this.telemetryAboveDatabase()
    return await this.createOrJoinTransaction(async () => {
      const current = await this.getSettings()
      if (!needsTelemetryIdentity(current.deployment, above)) return false
      await this.writeDeployment({}, { installId: randomUUID(), since: now }, above)
      return true
    })
  }

  /** The per-user half of the same aggregate. Composed rather than injected: the
   *  two tables answer ONE question ("what are this person's settings"), and a
   *  resolver that lived above them both would be a third place that knows which
   *  tier a key is in. */
  readonly userPreferences: UserPreferencesRepository
  private readonly scope: WorkspaceDb
  protected readonly createOrJoinTransaction: TransactionRunner

  /**
   * `UserPreferencesRepository` is composed HERE rather than by `SessionStore`,
   * so it takes this file's capability directly.
   *
   * This construction was the POD-3392 / POD-3393 deadlock: wave 1 converted the
   * repository to take `StoreQueries` while this file, wave 2's, still passed it a
   * raw handle — so neither branch typechecked alone. Both landed in one window
   * and this line is the join.
   *
   * Both repositories use this workspace's bound queries.
   */
  constructor(
    queries: WorkspaceQueries,
    private readonly machineRecordWrites = new MachineRecordWrites(),
    private readonly noticeEmail = false,
  ) {
    this.scope = queries.db
    this.createOrJoinTransaction = queries.createOrJoinTransaction
    this.userPreferences = new UserPreferencesRepository(queries, () => this.settingsWritten())
    this.committedRows = new CommittedRows(queries.createOrJoinTransaction, 'workspace_meta')
    this.committedRows.subscribe(({ rows }) => {
      if (rows.some((row) => row.key === 'settings')) this.instanceSettingsOfOperation.invalidate()
    })
  }

  /**
   * Rule 34a — `db` RESOLVES on every access rather than being frozen at
   * construction, so rule 35's ambient transaction routing has one line to
   * change at B1 and no call site does.
   */
  protected get db(): WorkspaceDb {
    return this.scope
  }

  /**
   * The INSTANCE-TIER settings, plus defaults for everything else.
   *
   * NOT what a client is served and not what a personal-tier consumer may read —
   * see {@link getSettingsFor}. The name is kept because the instance tier is
   * genuinely instance-wide and most consumers of this method want exactly that
   * (hibernation policy, git workflow, the steward toggle).
   */
  /** Immutable migration fact, never inferred from the current member roster. */
  async retiredSoloMemberId(): Promise<UserId | null> {
    const row = await workspaceValue(this.db).get({ key: 'retired_solo_member_id' })
    return row?.value ? asUserId(row.value) : null
  }

  /** Immutable upgrade boundary: later raw receipts are never treated as solo-era receipts. */
  async legacyMutationReceiptCutoff(now: number): Promise<number> {
    return await this.createOrJoinTransaction(async () => {
      const key = 'legacy_mutation_receipt_cutoff'
      const row = await workspaceValue(this.db).get({ key })
      if (row !== undefined) return Number(row.value)
      await this.writeMeta(key, String(now))
      return now
    })
  }

  /** Receipt outlives command retention, so a later agent never runs setup twice. */
  async projectReceipt(machineId: MachineId, repoId: string): Promise<ProjectReceipt | undefined> {
    const row = await workspaceValue(this.db).get({
      key: projectPrefix(machineId) + ':' + repoId,
    })
    return row && JSON.parse(row.value)
  }

  async saveProjectReceipt(machineId: MachineId, receipt: ProjectReceipt) {
    await this.writeMeta(projectPrefix(machineId) + ':' + receipt.repoId, JSON.stringify(receipt))
  }

  private projectRows(machineId: MachineId) {
    const prefix = projectPrefix(machineId)
    return workspaceValuesBetween(this.db).all({ first: prefix + ':', end: prefix + ';' })
  }

  async projectReceipts(machineId: MachineId): Promise<ProjectReceipt[]> {
    return (await this.projectRows(machineId)).map(({ value }) => JSON.parse(value))
  }

  async forgetProjects(machineId: MachineId) {
    for (const { key } of await this.projectRows(machineId)) {
      await this.committedRows.write(
        async () => await deleteWorkspaceValue(this.db).all({ key }),
        'delete',
      )
    }
  }

  async sandboxSetup(user: UserId): Promise<SandboxSetupRef> {
    const row = await workspaceValue(this.db).get({ key: `sandbox_setup:${user}` })
    return row ? JSON.parse(row.value) : { version: 0 }
  }

  async saveSandboxSetup(user: UserId, ref: SandboxSetupRef) {
    await this.writeMeta(`sandbox_setup:${user}`, JSON.stringify(ref))
  }

  async noticeMailState(
    user: UserId,
    kind: string,
  ): Promise<{ now: number; state: NoticeMailState }> {
    const row = await noticeMailState(this.db).get({ key: `notice_mail:${kind}:${user}` })
    if (!row) throw new Error('Missing notification clock')
    return {
      now: row.now,
      state: row.value
        ? JSON.parse(row.value)
        : { lastSentAt: 0, pending: 0, source: '', event: '' },
    }
  }

  async saveNoticeMailState(user: UserId, kind: string, state: NoticeMailState) {
    await this.writeMeta(`notice_mail:${kind}:${user}`, JSON.stringify(state))
  }

  /**
   * The update key rotation a server move into this workspace carried (POD-9045,
   * {@link MOVE_ROTATION_KEY}), as stored JSON; undefined when the workspace was not moved in
   * or its source had no update key.
   */
  async moveUpdateKeyRotation(): Promise<string | undefined> {
    return (await workspaceValue(this.db).get({ key: MOVE_ROTATION_KEY }))?.value
  }

  /** Setup enrollment receipts share the database transaction with their machine row. */
  async setupEnrollmentReceipt(key: string): Promise<string | undefined> {
    return (await workspaceValue(this.db).get({ key: `setup_enrollment:${key}` }))?.value
  }

  async recordSetupEnrollment(key: string, receipt: string): Promise<void> {
    await this.writeMeta(`setup_enrollment:${key}`, receipt)
  }

  /**
   * The workspace's setup completion receipt, read afresh by every server process.
   * A workspace key (WORKSPACE_META_KEYS): its setup is the workspace's own.
   */
  async setupFinished(): Promise<boolean> {
    return (await workspaceValue(this.db).get({ key: 'setup_finished' })) !== undefined
  }

  async finishSetup(): Promise<void> {
    await this.writeMeta('setup_finished', '1')
  }

  /** Receipt for a historical upgrade that must use the normal write funnel.
   * Row writes are idempotent and commit before this receipt; an interrupted
   * upgrade retries, while subsequent starts perform only this key lookup. */
  async dataMigrationComplete(name: string): Promise<boolean> {
    return (await workspaceValue(this.db).get({ key: `data_migration:${name}` })) !== undefined
  }

  async completeDataMigration(name: string): Promise<void> {
    await this.writeMeta(`data_migration:${name}`, '1')
  }

  /**
   * The cursor of a hosted workspace (people and sign-in specification,
   * section 11): every membership change up to this version has been applied
   * to the member rows. A self-hosted server never reads or writes it.
   */
  async appliedMembershipVersion(): Promise<number> {
    const row = await workspaceValue(this.db).get({ key: APPLIED_MEMBERSHIP_VERSION_KEY })
    const version = Number(row?.value ?? 0)
    return Number.isSafeInteger(version) && version > 0 ? version : 0
  }

  async recordAppliedMembershipVersion(version: number): Promise<void> {
    await this.writeMeta(APPLIED_MEMBERSHIP_VERSION_KEY, String(version))
  }

  /**
   * A CLIENT APP'S LOG LEVEL (POD-8164): the newest raise of the workspace's client apps, as
   * JSON (`modules/logs/level-director.ts` owns its shape), and the answer of the process that
   * holds the client sockets: which connections it pushed that raise to. Read and written by any
   * process; the `client-log-level` wake-up says that one changed.
   */
  async clientLogLevel(): Promise<string | undefined> {
    return (await workspaceValue(this.db).get({ key: CLIENT_LOG_LEVEL_KEY }))?.value
  }

  async saveClientLogLevel(json: string): Promise<void> {
    await this.writeMeta(CLIENT_LOG_LEVEL_KEY, json)
  }

  /** Every socket holder's answer, by holder. */
  async clientLogLevelAnswers(): Promise<{ holder: string; json: string }[]> {
    const rows = await workspaceValuesBetween(this.db).all({
      first: CLIENT_LOG_ANSWER_FIRST,
      end: CLIENT_LOG_ANSWER_END,
    })
    return rows.map((row) => ({
      holder: row.key.slice(CLIENT_LOG_ANSWER_FIRST.length),
      json: row.value,
    }))
  }

  /** Save `holder`'s answer and delete the answers of `stale` holders, in one transaction. */
  async saveClientLogLevelAnswer(
    holder: string,
    json: string,
    stale: readonly string[],
  ): Promise<void> {
    await this.createOrJoinTransaction(async () => {
      await this.writeMeta(`${CLIENT_LOG_ANSWER_FIRST}${holder}`, json)
      for (const other of stale) {
        await this.committedRows.write(
          async () =>
            await deleteWorkspaceValue(this.db).all({ key: `${CLIENT_LOG_ANSWER_FIRST}${other}` }),
          'delete',
        )
      }
    })
  }

  /** Import receipt: prevents replay and permits retirement of the source storage. */
  async legacyIdentityLinksImported(): Promise<boolean> {
    return (await legacyLinksReceipt(this.db).get())?.value === '1'
  }

  async recordLegacyIdentityLinksImported(): Promise<void> {
    await recordLegacyLinksReceipt(this.db).run()
  }

  async getSettings(): Promise<PodiumSettings> {
    return (await this.instanceSettingsOfOperation.load('settings'))!
  }

  /** One live blob per operation; writes and their commits invalidate the memo. */
  private readonly instanceSettingsOfOperation = operationLoader<'settings', PodiumSettings>(
    async () => new Map([['settings', await this.readSettings()]]),
    { copy: (settings) => structuredClone(settings), perOperation: true, maxBatchSize: 1 },
  )

  private async readSettings(): Promise<PodiumSettings> {
    const row = await workspaceValue(this.db).get({ key: 'settings' })
    if (!row) return normalizeSettings(undefined)
    try {
      return normalizeSettings(JSON.parse(row.value))
    } catch {
      return normalizeSettings(undefined)
    }
  }

  /**
   * THE ONE BLOB WRITE (POD-6677). `meta['settings']` is the home of the synced
   * `instancePreferences` record: the write runs through the feed capture in
   * the same transaction, so the record reaches every member's devices from
   * the write path, whoever wrote it, and the row and the change log commit or
   * roll back together.
   */
  async setSettings(settings: PodiumSettings): Promise<void> {
    const next = normalizeSettings(settings)
    await this.createOrJoinTransaction(async () => {
      const write = async (): Promise<void> => {
        // THE POLICY'S REVISION (POD-7681): raised in this transaction when, and only when, the
        // hibernation part changes, so the machines' `hibernation` setting moves with it.
        const previous = await this.getSettings()
        if (JSON.stringify(previous.hibernation) !== JSON.stringify(next.hibernation)) {
          const revision = await this.hibernationRevision()
          await this.writeMeta(HIBERNATION_REVISION_KEY, String(revision + 1))
        }
        await this.writeMeta('settings', JSON.stringify(next))
        this.settingsWritten()
      }
      const capture = this.instanceFeedCapture
      if (capture === undefined) await write()
      else await capture(write, next)
    })
  }

  /**
   * The revision of the workspace's hibernation policy (POD-7681): the revision of every
   * machine's `hibernation` setting. 1 until the policy first changes.
   */
  async hibernationRevision(): Promise<number> {
    const row = await workspaceValue(this.db).get({ key: HIBERNATION_REVISION_KEY })
    const stored = row ? Number(row.value) : Number.NaN
    return Number.isInteger(stored) && stored >= 1 ? stored : 1
  }

  /** Like hibernationRevision, per machine. Independent of a provider operation's generation. */
  async cloudSleepRevision(machineId: MachineId): Promise<number> {
    const row = await workspaceValue(this.db).get({ key: `cloud_sleep_revision:${machineId}` })
    return Number(row?.value ?? 1)
  }

  async advanceCloudSleepRevision(machineId: MachineId): Promise<number> {
    const revision = (await this.cloudSleepRevision(machineId)) + 1
    await this.writeMeta(`cloud_sleep_revision:${machineId}`, String(revision))
    return revision
  }

  /**
   * The one workspace key write, shared by {@link setSettings},
   * {@link setModelCatalog} and the receipts.
   *
   * `workspace_meta` carries its `(workspace_id, key)` primary key and NO second
   * uniqueness constraint, so `ON CONFLICT` on that key is `INSERT OR REPLACE`
   * exactly (checklist item 1, as amended: every column is named).
   */
  private async writeMeta(key: string, value: string): Promise<void> {
    await this.committedRows.write(
      async () => await upsertWorkspaceValue(this.db).all({ key, value }),
      'upsert',
    )
  }

  // -------------------------------------------------------------------------
  // The per-user resolution (POD-1213)
  // -------------------------------------------------------------------------

  /**
   * THE SETTINGS AS ONE PERSON SEES THEM: the instance blob with that person's
   * own preference rows laid over it.
   *
   * A row wins; the blob is the fallback ONLY where no row exists — which after
   * the migration means the model's default, and for an instance-tier key means
   * the deployment's answer, unchanged. No other user's rows are read: the
   * repository has no method that could.
   *
   * `normalizeSettings` runs LAST, over the overlaid object, so a stored value
   * this build no longer accepts is refused by the same schema that governs the
   * blob rather than by a second validation written here.
   */
  async getSettingsFor(userId: UserId): Promise<PodiumSettings> {
    return (await this.settingsOfOperation.load(userId))!
  }

  /**
   * ONCE PER OPERATION [POD-6218]. The runtime-event paths read the first
   * admin's settings in several phases of one daemon frame (relay
   * `onSessionActivity`, the auto-continue check in `session-wiring.ts`), each
   * a `meta` and a `user_preferences` read: about 5.8k of each per minute on the
   * server-data bench (POD-6220). The loader keeps one person's resolved
   * settings for the rest of the operation; the settings blob write and every
   * preference write invalidate it ({@link settingsWritten}).
   *
   * One person per batch: the preference repository reads one person's rows and
   * has no read across people (see its header). The memo removes the repeats.
   */
  private readonly settingsOfOperation = operationLoader<UserId, PodiumSettings>(
    async ([userId]) => new Map([[userId!, await this.resolveSettingsFor(userId!)]]),
    { copy: (settings) => structuredClone(settings), perOperation: true, maxBatchSize: 1 },
  )

  private async resolveSettingsFor(userId: UserId): Promise<PodiumSettings> {
    const base = await this.getSettings()
    const overlay = await this.userPreferences.getFor(userId)
    if (this.noticeEmail) {
      if (!overlay.has('notifications.email')) overlay.set('notifications.email', true)
    } else {
      overlay.delete('notifications.email')
      overlay.delete('notifications.emailMuted')
    }
    if (overlay.size === 0) return base
    return normalizeSettings(applySettingsPatch(base, Object.fromEntries(overlay)))
  }

  /** A settings blob or preference write: invalidated after it and, inside a span, after its commit. */
  private settingsWritten(): void {
    this.instanceSettingsOfOperation.invalidate()
    this.settingsOfOperation.invalidate()
    if (spanOpen())
      applyAfterCommit(() => this.settingsOfOperation.invalidate(), 'settings:resolved-for')
  }

  /**
   * WRITE A WHOLE SETTINGS OBJECT ON BEHALF OF ONE PERSON, split by tier.
   *
   * This is the legacy `settings.set` shape — the shipped clients send the entire
   * blob back — met at the storage seam rather than trusted. Every leaf that
   * DIFFERS from what that person currently resolves is routed by its
   * classification: a personal leaf becomes their own row, an instance leaf lands
   * on the shared blob, and anything else is left to the caller's own guard
   * (`SettingsService.assertNoSecretChange` refuses a secret change before this
   * is reached).
   *
   * Only CHANGED leaves are written, which is what keeps a save from one client
   * from stamping twenty-four rows of unchanged defaults onto a person who never
   * opened the settings screen — and, more importantly, keeps a save from writing
   * another user's resolved values onto the shared blob.
   *
   * Returns the blob as it now stands (instance tier), for the caller's
   * `settings.changed` event pair.
   */
  async setSettingsFor(
    userId: UserId,
    next: PodiumSettings,
    updatedAt: string,
  ): Promise<PodiumSettings> {
    return await this.inSettingsCommit(
      async () => await this.writeSettingsFor(userId, next, updatedAt),
    )
  }

  /**
   * A preference write as one change-log commit (POD-6920): the person's
   * preference rows and the instance blob reach the log together. Without a
   * capture installed (a store-level test) the write runs as is.
   */
  private async inSettingsCommit<T>(write: () => Promise<T>): Promise<T> {
    const capture = this.instanceFeedCapture
    if (capture === undefined) return await write()
    let result: { value: T } | undefined
    await capture(async () => {
      result = { value: await write() }
    })
    if (result === undefined)
      throw new Error('settings: the change-log commit did not run its write')
    return result.value
  }

  private async writeSettingsFor(
    userId: UserId,
    next: PodiumSettings,
    updatedAt: string,
  ): Promise<PodiumSettings> {
    const resolved = await this.getSettingsFor(userId)
    const instancePatch: Record<string, unknown> = {}
    for (const leaf of changedSettingsLeaves(resolved, next)) {
      if (isPersonalPreferenceKey(leaf.path)) {
        await this.userPreferences.set(userId, leaf.path, leaf.value, updatedAt)
        continue
      }
      // Unclassified leaves land here too, and deliberately: they are members of
      // the blob this build does not classify (an older or newer shape), and the
      // blob is where they already live. The tier gate for a CONTRACTED write is
      // the command's input schema; this method serves the uncontracted legacy
      // blob write, whose job is to not lose them.
      instancePatch[leaf.path] = leaf.value
    }
    const blob = await this.getSettings()
    if (Object.keys(instancePatch).length === 0) return blob
    const updated = normalizeSettings(applySettingsPatch(blob, instancePatch))
    await this.setSettings(updated)
    return updated
  }

  /**
   * Apply a path-addressed patch, each path routed by its own tier — the storage
   * half of the two preference records' edits (`records.userPreferences.edit`,
   * `records.instancePreferences.edit`).
   *
   * The commands' input schemas have already refused every path outside their
   * tier, so this cannot be reached with a mixed patch from them; routing per
   * path anyway means the ONE answer to "where does this key live" is the
   * classification, at both entry points.
   */
  async applyPreferencePatch(
    userId: UserId,
    values: Readonly<Record<string, unknown>>,
    updatedAt: string,
  ): Promise<PodiumSettings> {
    return await this.inSettingsCommit(async () => {
      const instancePatch: Record<string, unknown> = {}
      for (const [path, value] of Object.entries(values)) {
        if (isPersonalPreferenceKey(path)) {
          await this.userPreferences.set(userId, path, value, updatedAt)
          continue
        }
        instancePatch[path] = value
      }
      if (Object.keys(instancePatch).length > 0) {
        await this.setSettings(
          normalizeSettings(applySettingsPatch(await this.getSettings(), instancePatch)),
        )
      }
      return await this.getSettingsFor(userId)
    })
  }

  /** One person's `userPreferences` record: the leaves they chose (POD-6673). */
  async preferenceRecordFor(userId: UserId): Promise<UserPreferencesWire> {
    return await this.userPreferences.recordFor(userId)
  }

  /** Every person's record, for the boot reconcile. */
  async allPreferenceRecordsForBootReconcile(): Promise<UserPreferencesWire[]> {
    return await this.userPreferences.allRecordsForBootReconcile()
  }

  /** One person's value for one dotted path, resolved: their row, else the blob.
   *  For the consumers that need a single preference and should not materialise a
   *  whole settings object to get it. */
  async preferenceFor(userId: UserId, path: string): Promise<unknown> {
    const own = await this.userPreferences.get(userId, path)
    return own !== undefined ? own : readSettingsLeaf(await this.getSettings(), path)
  }

  /** The machine's last model report, kept in its existing workspace key. */
  async getModelCatalog(machineId: MachineId): Promise<MachineModelCatalog | null> {
    const row = await workspaceValue(this.db).get({ key: `model_catalog:${machineId}` })
    return row ? parseModelCatalog(row.value, machineId) : null
  }

  /** A batch read for machine record builders; one statement per 500 machines. */
  async getModelCatalogs(
    machineIds: readonly MachineId[],
  ): Promise<Map<MachineId, MachineModelCatalog>> {
    const ids = [...new Set(machineIds)]
    if (ids.length === 0) return new Map()
    const out = new Map<MachineId, MachineModelCatalog>()
    for (let at = 0; at < ids.length; at += 500) {
      const chunk = ids.slice(at, at + 500)
      const size = inListSize(chunk.length)
      const rows = await modelCatalogValues(this.db, size).all(
        inListValues(
          chunk.map((id) => `model_catalog:${id}`),
          size,
        ),
      )
      for (const row of rows) {
        const id = row.key.slice('model_catalog:'.length) as MachineId
        const snapshot = parseModelCatalog(row.value, id)
        if (snapshot) out.set(id, snapshot)
      }
    }
    return out
  }

  async setModelCatalog(snapshot: MachineModelCatalog): Promise<void> {
    await this.machineRecordWrites.compare(async () => {
      await this.writeMeta(`model_catalog:${snapshot.machineId}`, JSON.stringify(snapshot))
    })
  }

  // RETIRED at POD-309: the node⇄hub cursor (`upstream_sync_cursor`) and the
  // last-known replica blobs (`upstream_sessions` / `upstream_conversations` /
  // `upstream_issues`) were read and written by `UpstreamSync` alone. The ROWS (in
  // `workspace_meta` since POD-7013) are left in place rather than deleted — an operator's last-known hub state is data,
  // and ADR 5 D8 forbids silently discarding parked federation work — but nothing
  // reads them, so they are inert until POD-353 decides their fate.
}

function parseModelCatalog(text: string, machineId: MachineId): MachineModelCatalog | null {
  try {
    const parsed = MachineModelCatalog.safeParse(JSON.parse(text))
    return parsed.success && parsed.data.machineId === machineId ? parsed.data : null
  } catch {
    return null
  }
}
