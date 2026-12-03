import { createLogger } from '@podium/logger'
import type { MachineId, UserId } from '@podium/model'
import {
  APPLIED_MUTATION_PRUNE_BATCH_ROWS,
  AUTO_ARCHIVE_READ_WINDOW_MS,
  appliedMutationsPruneRunKey,
  automationFireRunKey,
  CHANGE_KEEP_ROWS,
  CHANGE_MAX_AGE_MS,
  CHANGE_PRUNE_BATCH_ROWS,
  changeLogPruneRunKey,
  connectScanRunKey,
  EVENT_PRUNE_BATCH_ROWS,
  EVENT_RETENTION_MAX_AGE_DAYS,
  EVENT_RETENTION_MAX_ROWS,
  eventLogPruneRunKey,
  issueAutoArchiveRunKey,
  MAINTENANCE_COMMAND_MAX_AGE_MS,
  MAINTENANCE_COMMAND_PRUNE_BATCH_ROWS,
  MAINTENANCE_PROTOCOL_VERSION,
  MAINTENANCE_SCHEMA_VERSION,
  type MaintenanceCommand,
  type MaintenanceCommandReply,
  type MaintenanceHandshake,
  type MaintenanceHandshakeReply,
  type MaintenanceStaleReason,
  MESSAGE_WAIT_TTL_MS,
  maintenanceCommandsPruneRunKey,
  messageExpiryRunKey,
  PROJECTOR_LAG_MAX_MS,
  PROJECTOR_LAG_MAX_ROWS,
  type ProjectorLagObservation,
  projectorLagRunKey,
  QUEUED_MESSAGE_MAX_AGE_MS,
  queuedMessagesExpiryRunKey,
  sessionAutoArchiveRunKey,
  stewardPollRunKey,
  worktreeGcRunKey,
} from '@podium/protocol'
import {
  attributionOf,
  type SystemCommandPrincipal,
  systemPrincipal,
} from '../../command-principal'
import type { SessionStore } from '../../store'
import { moved } from '../../store/messages'
import type { MessageRow } from '../../store/types'
import type { AutomationsService } from '../automations/service'
import type { WriteFunnel } from '../funnel'
import type { IssueService } from '../issues/service'
import type { MessageDeliveryService } from '../messages/service'
import type { EmitNoticeInput } from '../notices/emit'
import { APPLIED_MUTATIONS_MAX_AGE_MS } from '../sessions/session-shared'

const log = createLogger('server:maintenance')

const LEASE_NAME = 'janitor'
const DEFAULT_LEASE_TTL_MS = 90_000
export interface MaintenanceServiceOptions {
  now?: () => number
  leaseTtlMs?: number
  /** Optional until issue auto-archive migrates; tests may omit. */
  issues?: {
    readonly attention: Pick<IssueService['attention'], 'tryAutoArchiveObserved'>
    readonly gitWorkflow: Pick<IssueService['gitWorkflow'], 'tryWorktreeGcObserved'>
  }
  sessions?: {
    tryAutoArchiveStoppedObserved(
      observed: Extract<MaintenanceCommand, { jobKind: 'session-auto-archive' }>['observed'],
      nowMs: number,
    ): Promise<'applied' | 'precondition' | 'not-due'>
  }
  automations?: Pick<AutomationsService, 'applyObservedOccurrence'>
  /** A message's observed expiry, written on the delivery service's own
   *  writer (POD-6602). Absent means message expiry is not wired here. */
  messages?: Pick<MessageDeliveryService, 'expireObserved'>
  /** The worktree-GC policy as settings have it — read fresh on every handshake
   *  and again inside every apply, never cached on this service. Absent means
   *  the sweep is not wired here, which reads to the janitor as `off`. */
  worktreeGcPolicy?: () =>
    | Promise<{ mode: 'off' | 'propose' | 'auto'; afterDays: number }>
    | { mode: 'off' | 'propose' | 'auto'; afterDays: number }
  liveSessionIds?: () => Promise<Set<string>> | Set<string>
  /** Steward poll: deliveries durable before cursor advance. */
  stewardTick?: () => void | Promise<void>
  /** Automatic shallow connect-scan; server rechecks connectivity. */
  connectScan?: (machineId: MachineId) => void | Promise<void>
  localMachineId?: MachineId
  /**
   * The admins' inbox, for a projector the janitor found lagging (POD-7765).
   * Absent, the command is recorded and nobody is told but the log.
   */
  projectorLagNotices?: {
    admins(): Promise<readonly UserId[]>
    emit(notice: EmitNoticeInput): Promise<void>
    resolve(dedupeKey: string): Promise<void>
  }
}

/** One open notice per projector, for every admin; caught up resolves it (POD-7765). */
export const projectorLagNoticeKey = (projector: string): string => `projector-lagging:${projector}`

const HOUR_MS = 60 * 60 * 1000

/** "3 days", "5 hours", "40 minutes": how long a stall has lasted, roughly. */
function roughDuration(ms: number): string {
  if (ms >= 2 * 24 * HOUR_MS) return `${Math.floor(ms / (24 * HOUR_MS))} days`
  if (ms >= 2 * HOUR_MS) return `${Math.floor(ms / HOUR_MS)} hours`
  return `${Math.max(1, Math.floor(ms / 60_000))} minutes`
}

/** The notice an admin reads about one lagging projector. */
export function projectorLagNotice(
  observed: ProjectorLagObservation,
  recipientUserId: UserId,
  nowMs: number,
): EmitNoticeInput {
  const since = Date.parse(observed.pendingSince ?? observed.cursorUpdatedAt)
  const waiting =
    observed.unprojectedRows > PROJECTOR_LAG_MAX_ROWS
      ? `more than ${PROJECTOR_LAG_MAX_ROWS.toLocaleString('en-US')}`
      : observed.unprojectedRows.toLocaleString('en-US')
  return {
    recipientUserId,
    kind: 'projector-lagging',
    subject: { kind: 'server', id: observed.projector },
    title: `The server's ${observed.projector} projection has stopped keeping up`,
    body:
      `Its oldest waiting event (${observed.pendingEventId ?? 'unknown'}) has waited ` +
      `${roughDuration(nowMs - since)}, and ${waiting} events wait behind it. ` +
      'Event retention waits for it, so the event log keeps growing and the server slows. ' +
      'The server log names the event it is stuck on.',
    dedupeKey: projectorLagNoticeKey(observed.projector),
  }
}

/**
 * The server-owned janitor command authority. SQLite observations
 * are only proposals: compatibility, fence, idempotency, row facts, and server
 * time are re-read inside the mutation transaction.
 */
export class MaintenanceService {
  private readonly now: () => number
  private readonly leaseTtlMs: number
  private readonly issues: MaintenanceServiceOptions['issues']
  private readonly sessions: MaintenanceServiceOptions['sessions']
  private readonly automations: MaintenanceServiceOptions['automations']
  private readonly messages: MaintenanceServiceOptions['messages']
  private readonly worktreeGcPolicy: NonNullable<MaintenanceServiceOptions['worktreeGcPolicy']>
  private readonly liveSessionIds: NonNullable<MaintenanceServiceOptions['liveSessionIds']>
  private readonly stewardTick: MaintenanceServiceOptions['stewardTick']
  private readonly connectScan: MaintenanceServiceOptions['connectScan']
  private readonly localMachineId: string | undefined
  private readonly projectorLagNotices: MaintenanceServiceOptions['projectorLagNotices']

  constructor(
    private readonly store: SessionStore,
    private readonly funnel: Pick<WriteFunnel, 'run'>,
    options: MaintenanceServiceOptions = {},
  ) {
    this.now = options.now ?? Date.now
    this.leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS
    this.issues = options.issues
    this.sessions = options.sessions
    this.automations = options.automations
    this.messages = options.messages
    this.worktreeGcPolicy = options.worktreeGcPolicy ?? (() => ({ mode: 'off', afterDays: 14 }))
    this.liveSessionIds = options.liveSessionIds ?? (() => new Set())
    this.stewardTick = options.stewardTick
    this.connectScan = options.connectScan
    this.localMachineId = options.localMachineId
    this.projectorLagNotices = options.projectorLagNotices
  }

  async handshake(request: MaintenanceHandshake): Promise<MaintenanceHandshakeReply> {
    if (
      request.protocolVersion !== MAINTENANCE_PROTOCOL_VERSION ||
      request.schemaVersion !== MAINTENANCE_SCHEMA_VERSION
    ) {
      return {
        status: 'incompatible',
        expectedProtocolVersion: MAINTENANCE_PROTOCOL_VERSION,
        expectedSchemaVersion: MAINTENANCE_SCHEMA_VERSION,
      }
    }

    const policy = await this.worktreeGcPolicy()
    return await this.write(async () => {
      const nowMs = this.now()
      const now = new Date(nowMs).toISOString()
      const existing = await this.store.maintenance.getLease(LEASE_NAME)
      const active = existing !== undefined && Date.parse(existing.expiresAt) > nowMs
      if (active && existing.generationId !== request.generationId) {
        return { status: 'busy' as const, retryAt: existing.expiresAt }
      }
      const fencingToken =
        active && existing.generationId === request.generationId
          ? existing.fencingToken
          : (existing?.fencingToken ?? 0) + 1
      const expiresAt = new Date(nowMs + this.leaseTtlMs).toISOString()
      await this.store.maintenance.putLease({
        name: LEASE_NAME,
        generationId: request.generationId,
        fencingToken,
        expiresAt,
        protocolVersion: request.protocolVersion,
        schemaVersion: request.schemaVersion,
        updatedAt: now,
      })
      return {
        status: 'ready' as const,
        fencingToken,
        expiresAt,
        messageWaitTtlMs: MESSAGE_WAIT_TTL_MS,
        autoArchiveReadWindowMs: AUTO_ARCHIVE_READ_WINDOW_MS,
        eventRetentionMaxAgeDays: EVENT_RETENTION_MAX_AGE_DAYS,
        eventRetentionMaxRows: EVENT_RETENTION_MAX_ROWS,
        changeKeepRows: CHANGE_KEEP_ROWS,
        changeMaxAgeMs: CHANGE_MAX_AGE_MS,
        maintenanceCommandMaxAgeMs: MAINTENANCE_COMMAND_MAX_AGE_MS,
        appliedMutationMaxAgeMs: APPLIED_MUTATIONS_MAX_AGE_MS,
        queuedMessageMaxAgeMs: QUEUED_MESSAGE_MAX_AGE_MS,
        // Settings, not a constant: the janitor gets the policy WITH the lease
        // so a flip takes effect on the next handshake (POD-564).
        worktreeGcMode: policy.mode,
        worktreeGcAfterDays: policy.afterDays,
      }
    })
  }

  async apply(command: MaintenanceCommand): Promise<MaintenanceCommandReply> {
    if (
      command.protocolVersion !== MAINTENANCE_PROTOCOL_VERSION ||
      command.schemaVersion !== MAINTENANCE_SCHEMA_VERSION
    ) {
      return this.stale(command, 'incompatible')
    }

    // Side-effecting jobs: fence/idempotency check inside the write funnel, then
    // run spawn/scan/steward work OUTSIDE the SQLite transaction, then record.
    if (
      command.jobKind === 'automation-fire' ||
      command.jobKind === 'steward-poll' ||
      command.jobKind === 'connect-scan' ||
      command.jobKind === 'worktree-gc' ||
      command.jobKind === 'session-auto-archive' ||
      command.jobKind === 'projector-lag'
    ) {
      const gate = await this.write(async () => await this.gateCommand(command))
      if (gate) return gate
      const nowMs = this.now()
      if (command.jobKind === 'automation-fire') {
        return await this.applyAutomationFire(command, nowMs)
      }
      if (command.jobKind === 'steward-poll') {
        return await this.applyStewardPoll(command)
      }
      if (command.jobKind === 'worktree-gc') {
        return await this.applyWorktreeGc(command, nowMs)
      }
      if (command.jobKind === 'session-auto-archive') {
        return await this.applySessionAutoArchive(command, nowMs)
      }
      if (command.jobKind === 'projector-lag') {
        return await this.applyProjectorLag(command, nowMs)
      }
      return await this.applyConnectScan(command, nowMs)
    }

    return await this.write(async () => {
      const nowMs = this.now()
      const gate = await this.gateCommand(command)
      if (gate) return gate
      switch (command.jobKind) {
        case 'message-expiry':
          return await this.applyMessageExpiry(command, nowMs)
        case 'event-log-prune':
          return await this.applyEventLogPrune(command)
        case 'change-log-prune':
          return await this.applyChangeLogPrune(command, nowMs)
        case 'maintenance-commands-prune':
          return await this.applyMaintenanceCommandsPrune(command)
        case 'applied-mutations-prune':
          return await this.applyAppliedMutationsPrune(command, nowMs)
        case 'queued-messages-expiry':
          return await this.applyQueuedMessagesExpiry(command, nowMs)
        case 'issue-auto-archive':
          return await this.applyIssueAutoArchive(command, nowMs)
      }
    })
  }

  /** Shared fence + already-applied check. Caller must be inside write() for pure jobs. */
  private async gateCommand(
    command: MaintenanceCommand,
  ): Promise<MaintenanceCommandReply | undefined> {
    const nowMs = this.now()
    const lease = await this.store.maintenance.getLease(LEASE_NAME)
    if (!lease || lease.fencingToken !== command.fencingToken) {
      return this.stale(command, 'fenced')
    }
    if (Date.parse(lease.expiresAt) <= nowMs) {
      return this.stale(command, 'lease-expired')
    }
    if (
      lease.protocolVersion !== command.protocolVersion ||
      lease.schemaVersion !== command.schemaVersion
    ) {
      return this.stale(command, 'incompatible')
    }
    const prior = await this.store.maintenance.getCommand(command.jobKind, command.runKey)
    if (prior) {
      return {
        status: 'already-applied',
        jobKind: command.jobKind,
        runKey: command.runKey,
        ...(prior.status !== 'stale' && 'deleted' in prior && prior.deleted !== undefined
          ? { deleted: prior.deleted }
          : {}),
      }
    }
    return undefined
  }

  private async applyMessageExpiry(
    command: Extract<MaintenanceCommand, { jobKind: 'message-expiry' }>,
    nowMs: number,
  ): Promise<MaintenanceCommandReply> {
    if (messageExpiryRunKey(command.observed) !== command.runKey) {
      return this.stale(command, 'invalid-run-key')
    }
    const current = await this.store.messages.getMessage(command.observed.messageId)
    if (!current || !this.matchesObservation(current, command.observed)) {
      return this.stale(command, 'precondition')
    }
    if (!this.expiryDue(current, nowMs)) {
      return this.stale(command, 'not-due')
    }
    if (!this.messages) throw new Error('message expiry is not wired on this server')
    if (
      !moved(
        await this.messages.expireObserved({
          id: current.id,
          createdAt: current.createdAt,
          lifecycle: current.lifecycle,
          expiresAt: current.expiresAt,
        }),
      )
    ) {
      return this.stale(command, 'precondition')
    }
    const applied: MaintenanceCommandReply = {
      status: 'applied',
      jobKind: command.jobKind,
      runKey: command.runKey,
    }
    const appliedAt = new Date(nowMs).toISOString()
    await this.appendExpiredEvent(
      current,
      appliedAt,
      systemPrincipal(this.store.workspaceId, 'expiry'),
    )
    await this.store.maintenance.recordCommand(applied, command.fencingToken, appliedAt)
    return applied
  }

  private async applyEventLogPrune(
    command: Extract<MaintenanceCommand, { jobKind: 'event-log-prune' }>,
  ): Promise<MaintenanceCommandReply> {
    const observed = command.observed
    if (eventLogPruneRunKey(observed) !== command.runKey) {
      return this.stale(command, 'invalid-run-key')
    }
    if (
      observed.maxAgeDays !== EVENT_RETENTION_MAX_AGE_DAYS ||
      observed.maxRows !== EVENT_RETENTION_MAX_ROWS ||
      observed.batchSize !== EVENT_PRUNE_BATCH_ROWS
    ) {
      return this.stale(command, 'precondition')
    }
    const plan = await this.store.events.planEventPrune({
      maxAgeDays: observed.maxAgeDays,
      maxRows: observed.maxRows,
    })
    // Accept plans that are at least as aggressive as observed (cutoff not later,
    // capThroughId not lower) so concurrent writers cannot stale a valid batch.
    if (plan.cutoff < observed.cutoff || plan.capThroughId < observed.capThroughId) {
      return this.stale(command, 'precondition')
    }
    const deleted = await this.store.events.pruneEventBatch(
      { cutoff: observed.cutoff, capThroughId: observed.capThroughId },
      observed.batchSize,
    )
    return await this.recordPrune(command, deleted)
  }

  private async applyChangeLogPrune(
    command: Extract<MaintenanceCommand, { jobKind: 'change-log-prune' }>,
    nowMs: number,
  ): Promise<MaintenanceCommandReply> {
    const observed = command.observed
    if (changeLogPruneRunKey(observed) !== command.runKey) {
      return this.stale(command, 'invalid-run-key')
    }
    if (
      observed.keepRows !== CHANGE_KEEP_ROWS ||
      observed.maxAgeMs !== CHANGE_MAX_AGE_MS ||
      observed.batchSize !== CHANGE_PRUNE_BATCH_ROWS
    ) {
      return this.stale(command, 'precondition')
    }
    // The store is one workspace's (POD-7021): a prune of another workspace's
    // feed is not this store's to apply. The janitor observes every workspace
    // with a feed; until a command names the workspace it is applied in
    // (POD-6962), only this store's own feed is pruned here.
    if (observed.tenantId !== this.store.sync.workspaceId) {
      return this.stale(command, 'precondition')
    }
    const repo = this.store.sync
    const plan = await repo.planChangePrune({
      keepRows: observed.keepRows,
      maxAgeMs: observed.maxAgeMs,
      now: nowMs,
    })
    if (plan.thresholdSeq < observed.thresholdSeq) {
      return this.stale(command, 'precondition')
    }
    const deleted = await repo.pruneChangeBatch(
      { thresholdSeq: observed.thresholdSeq },
      observed.batchSize,
    )
    return await this.recordPrune(command, deleted)
  }

  private async applyMaintenanceCommandsPrune(
    command: Extract<MaintenanceCommand, { jobKind: 'maintenance-commands-prune' }>,
  ): Promise<MaintenanceCommandReply> {
    const observed = command.observed
    if (maintenanceCommandsPruneRunKey(observed) !== command.runKey) {
      return this.stale(command, 'invalid-run-key')
    }
    if (
      observed.maxAgeMs !== MAINTENANCE_COMMAND_MAX_AGE_MS ||
      observed.batchSize !== MAINTENANCE_COMMAND_PRUNE_BATCH_ROWS
    ) {
      return this.stale(command, 'precondition')
    }
    // Re-derive the policy cutoff at apply time. Reject observations that are
    // more aggressive (cutoff later = would delete younger rows than policy allows).
    const serverCutoff = new Date(this.now() - MAINTENANCE_COMMAND_MAX_AGE_MS).toISOString()
    if (observed.cutoffAppliedAt > serverCutoff) {
      return this.stale(command, 'precondition')
    }
    // Authoritative delete uses the server-derived cutoff (never the client's future).
    const deleted = await this.store.maintenance.pruneCommandsBatch(
      serverCutoff,
      observed.batchSize,
    )
    return await this.recordPrune(command, deleted)
  }

  /**
   * One batch of the mutation receipts past their horizon (POD-7035). The
   * observed cutoff may lag the server's (the janitor rounds it down to the
   * hour) but never lead it: a cutoff past the server's would delete a receipt
   * a queued write can still need (ADR 3 D11).
   */
  private async applyAppliedMutationsPrune(
    command: Extract<MaintenanceCommand, { jobKind: 'applied-mutations-prune' }>,
    nowMs: number,
  ): Promise<MaintenanceCommandReply> {
    const observed = command.observed
    if (appliedMutationsPruneRunKey(observed) !== command.runKey) {
      return this.stale(command, 'invalid-run-key')
    }
    if (
      observed.maxAgeMs !== APPLIED_MUTATIONS_MAX_AGE_MS ||
      observed.batchSize !== APPLIED_MUTATION_PRUNE_BATCH_ROWS ||
      observed.cutoffAppliedAt > nowMs - APPLIED_MUTATIONS_MAX_AGE_MS
    ) {
      return this.stale(command, 'precondition')
    }
    const deleted = await this.store.sync.pruneAppliedMutationsBatch(
      observed.cutoffAppliedAt,
      observed.batchSize,
    )
    return await this.recordPrune(command, deleted)
  }

  /**
   * A parked session's rows queued past the horizon (POD-7035). A session that
   * is running drains its own queue, so its rows are left to delivery; the
   * janitor only sees the durable table and cannot tell, so the server does.
   */
  private async applyQueuedMessagesExpiry(
    command: Extract<MaintenanceCommand, { jobKind: 'queued-messages-expiry' }>,
    nowMs: number,
  ): Promise<MaintenanceCommandReply> {
    const observed = command.observed
    if (queuedMessagesExpiryRunKey(observed) !== command.runKey) {
      return this.stale(command, 'invalid-run-key')
    }
    if (observed.maxAgeMs !== QUEUED_MESSAGE_MAX_AGE_MS) {
      return this.stale(command, 'precondition')
    }
    if (observed.throughQueuedAt > nowMs - QUEUED_MESSAGE_MAX_AGE_MS) {
      return this.stale(command, 'not-due')
    }
    if ((await this.liveSessionIds()).has(observed.sessionId)) {
      return this.stale(command, 'precondition')
    }
    const deleted = await this.store.sync.expireQueuedMessagesOfSession(
      observed.sessionId,
      observed.throughQueuedAt,
    )
    if (deleted > 0) {
      log.info('expired queued session input', {
        sessionId: observed.sessionId,
        rows: deleted,
        throughQueuedAt: new Date(observed.throughQueuedAt).toISOString(),
      })
    }
    return await this.recordPrune(command, deleted)
  }

  private async applyIssueAutoArchive(
    command: Extract<MaintenanceCommand, { jobKind: 'issue-auto-archive' }>,
    nowMs: number,
  ): Promise<MaintenanceCommandReply> {
    const observed = command.observed
    if (issueAutoArchiveRunKey(observed) !== command.runKey) {
      return this.stale(command, 'invalid-run-key')
    }
    if (!this.issues) {
      return this.stale(command, 'precondition')
    }
    const result = await this.issues.attention.tryAutoArchiveObserved(
      observed,
      nowMs,
      systemPrincipal(this.store.workspaceId, 'expiry'),
    )
    if (result === 'not-due') return this.stale(command, 'not-due')
    if (result === 'precondition') return this.stale(command, 'precondition')
    const applied: MaintenanceCommandReply = {
      status: 'applied',
      jobKind: command.jobKind,
      runKey: command.runKey,
    }
    await this.store.maintenance.recordCommand(
      applied,
      command.fencingToken,
      new Date(nowMs).toISOString(),
    )
    return applied
  }

  /**
   * Archive one stopped, read session (POD-6206). A SIDE-EFFECTING job: the
   * archive leases the session (loading a parked one), writes through the
   * session funnel and parks any process, none of which belongs inside this
   * service's transaction. So it runs between the fence and the record, and is
   * AWAITED: its refusal decides the reply, and a failure is logged and rejects
   * the command, which stays unrecorded for the next sweep to retry.
   */
  private async applySessionAutoArchive(
    command: Extract<MaintenanceCommand, { jobKind: 'session-auto-archive' }>,
    nowMs: number,
  ): Promise<MaintenanceCommandReply> {
    const observed = command.observed
    if (sessionAutoArchiveRunKey(observed) !== command.runKey) {
      return this.stale(command, 'invalid-run-key')
    }
    if (!this.sessions) return this.stale(command, 'precondition')
    const result = await this.sessions
      .tryAutoArchiveStoppedObserved(observed, nowMs)
      .catch((err: unknown) => {
        log.warn('session auto-archive failed', { err, sessionId: observed.sessionId })
        throw err
      })
    if (result === 'not-due') return this.stale(command, 'not-due')
    if (result === 'precondition') return this.stale(command, 'precondition')
    return await this.recordIfStillFenced(command, {
      status: 'applied',
      jobKind: command.jobKind,
      runKey: command.runKey,
    })
  }

  /**
   * Free (or, under `propose`, only record) one reclaimable checkout (POD-564).
   *
   * A SIDE-EFFECTING job: the release runs git through the daemon, so it cannot
   * sit inside the SQLite transaction — fence first, act outside, re-fence
   * before recording, exactly as automation-fire and steward-poll do.
   *
   * A REFUSAL IS AN APPLIED OCCURRENCE, not a stale one, and that is a decision
   * worth naming. A dirty worktree is refused every time it is asked, so
   * retrying it each tick would emit `issue.worktree_free_refused` twice a
   * minute forever. Recording it consumes the occurrence: the refusal is in the
   * log once, the directory is untouched, and the next sweep re-asks after the
   * command row ages out of `maintenance_commands` retention — or immediately,
   * under a new runKey, if the issue is reopened and re-closed. What did NOT
   * happen is reported by the caller's own event, never by a status that says
   * the disk was reclaimed.
   */
  private async applyWorktreeGc(
    command: Extract<MaintenanceCommand, { jobKind: 'worktree-gc' }>,
    nowMs: number,
  ): Promise<MaintenanceCommandReply> {
    const observed = command.observed
    if (worktreeGcRunKey(observed) !== command.runKey) {
      return this.stale(command, 'invalid-run-key')
    }
    if (!this.issues) return this.stale(command, 'precondition')
    const result = await this.issues.gitWorkflow.tryWorktreeGcObserved(
      observed,
      nowMs,
      systemPrincipal(this.store.workspaceId, 'expiry'),
    )
    if (result.outcome === 'not-due') return this.stale(command, 'not-due')
    if (result.outcome === 'precondition') return this.stale(command, 'precondition')
    return await this.recordIfStillFenced(command, {
      status: 'applied',
      jobKind: command.jobKind,
      runKey: command.runKey,
    })
  }

  /**
   * After side effects complete, re-check the fence before recording applied.
   * A generation that lost the lease mid-flight must not stamp already-applied
   * for a successor generation [POD-925 Batch 2 review].
   */
  private async recordIfStillFenced(
    command: MaintenanceCommand,
    result: Extract<MaintenanceCommandReply, { status: 'applied' | 'already-applied' }>,
  ): Promise<MaintenanceCommandReply> {
    return await this.write(async () => {
      const nowMs = this.now()
      const lease = await this.store.maintenance.getLease(LEASE_NAME)
      if (!lease || lease.fencingToken !== command.fencingToken) {
        return this.stale(command, 'fenced')
      }
      if (Date.parse(lease.expiresAt) <= nowMs) {
        return this.stale(command, 'lease-expired')
      }
      const prior = await this.store.maintenance.getCommand(command.jobKind, command.runKey)
      if (prior) {
        return {
          status: 'already-applied',
          jobKind: command.jobKind,
          runKey: command.runKey,
        }
      }
      await this.store.maintenance.recordCommand(
        { status: 'applied', jobKind: command.jobKind, runKey: command.runKey },
        command.fencingToken,
        new Date(nowMs).toISOString(),
      )
      return result.status === 'already-applied'
        ? { status: 'already-applied', jobKind: command.jobKind, runKey: command.runKey }
        : { status: 'applied', jobKind: command.jobKind, runKey: command.runKey }
    })
  }

  private async applyAutomationFire(
    command: Extract<MaintenanceCommand, { jobKind: 'automation-fire' }>,
    nowMs: number,
  ): Promise<MaintenanceCommandReply> {
    const observed = command.observed
    if (automationFireRunKey(observed) !== command.runKey) {
      return this.stale(command, 'invalid-run-key')
    }
    if (!this.automations) return this.stale(command, 'precondition')
    const result = await this.automations.applyObservedOccurrence({
      automationId: observed.automationId,
      nextRunAt: observed.nextRunAt,
      enabled: true,
      liveSessionIds: await this.liveSessionIds(),
      now: new Date(nowMs),
    })
    if (result === 'not-due') return this.stale(command, 'not-due')
    if (result === 'precondition') return this.stale(command, 'precondition')
    return await this.recordIfStillFenced(command, {
      status: result === 'already' ? 'already-applied' : 'applied',
      jobKind: command.jobKind,
      runKey: command.runKey,
    })
  }

  private async applyStewardPoll(
    command: Extract<MaintenanceCommand, { jobKind: 'steward-poll' }>,
  ): Promise<MaintenanceCommandReply> {
    const observed = command.observed
    if (stewardPollRunKey(observed) !== command.runKey) {
      return this.stale(command, 'invalid-run-key')
    }
    if (observed.toEventId <= observed.fromCursor) {
      return this.stale(command, 'precondition')
    }
    if (!this.stewardTick) return this.stale(command, 'precondition')
    // StewardService.tick advances the cursor only after durable deliveries.
    await this.stewardTick()
    // Re-check fence AFTER side effects — expired/superseded generations must
    // not record applied for work they no longer own.
    return await this.recordIfStillFenced(command, {
      status: 'applied',
      jobKind: command.jobKind,
      runKey: command.runKey,
    })
  }

  /**
   * A projector's verdict from the janitor (POD-7765). `lagging` is re-read
   * here: the cursor must still be where the janitor saw it, with the same
   * stall or distance, on the server's clock; a cursor that moved since is
   * stale. `caught-up` resolves the notice whatever the cursor does now: the
   * next lagging verdict reopens it.
   */
  private async applyProjectorLag(
    command: Extract<MaintenanceCommand, { jobKind: 'projector-lag' }>,
    nowMs: number,
  ): Promise<MaintenanceCommandReply> {
    const observed = command.observed
    if (projectorLagRunKey(observed) !== command.runKey) {
      return this.stale(command, 'invalid-run-key')
    }
    const key = projectorLagNoticeKey(observed.projector)
    if (observed.state === 'caught-up') {
      if (this.projectorLagNotices) await this.projectorLagNotices.resolve(key)
      log.info('projector caught up; its notice is resolved', { projector: observed.projector })
    } else {
      const cursor = await this.store.events.runtimeEventProjectionCursor(observed.projector)
      if (observed.pendingEventId === null || cursor !== observed.lastEventId) {
        return this.stale(command, 'precondition')
      }
      // The wait as the janitor measured it, on this server's clock.
      const waitedMs = nowMs - Date.parse(observed.pendingSince ?? '')
      if (
        !(waitedMs >= PROJECTOR_LAG_MAX_MS) &&
        observed.unprojectedRows < PROJECTOR_LAG_MAX_ROWS
      ) {
        return this.stale(command, 'not-due')
      }
      const admins = this.projectorLagNotices ? await this.projectorLagNotices.admins() : []
      for (const admin of admins) {
        await this.projectorLagNotices?.emit(projectorLagNotice(observed, admin, nowMs))
      }
      log.warn('projector is lagging; admins are told in their inbox', {
        projector: observed.projector,
        lastEventId: observed.lastEventId,
        pendingEventId: observed.pendingEventId,
        unprojectedRows: observed.unprojectedRows,
        waitedMs,
        admins: admins.length,
      })
    }
    return await this.recordIfStillFenced(command, {
      status: 'applied',
      jobKind: command.jobKind,
      runKey: command.runKey,
    })
  }

  private async applyConnectScan(
    command: Extract<MaintenanceCommand, { jobKind: 'connect-scan' }>,
    _nowMs: number,
  ): Promise<MaintenanceCommandReply> {
    const observed = command.observed
    if (connectScanRunKey(observed) !== command.runKey) {
      return this.stale(command, 'invalid-run-key')
    }
    if (observed.deep !== false) return this.stale(command, 'precondition')
    if (this.localMachineId && observed.machineId === this.localMachineId) {
      return this.stale(command, 'precondition')
    }
    const machine = await this.store.machines.getMachine(observed.machineId)
    if (!machine || machine.revokedAt) return this.stale(command, 'precondition')
    // Revalidate durable observation: lastSeenAt must still match (daemon
    // re-handshake would change it → new occurrence). Do NOT require wall-clock
    // freshness — lastSeenAt only updates on handshake, so a still-connected
    // machine may be older than 5 minutes [POD-925 Batch 2 review].
    if (machine.lastSeenAt !== observed.lastSeenAt) {
      return this.stale(command, 'precondition')
    }
    if (!this.connectScan) return this.stale(command, 'precondition')
    // Kick the shallow scan; do not await deep work — orchestration only.
    void Promise.resolve(this.connectScan(observed.machineId)).catch((err) => {
      log.warn('connect-scan failed', { err, machineId: observed.machineId })
    })
    return await this.recordIfStillFenced(command, {
      status: 'applied',
      jobKind: command.jobKind,
      runKey: command.runKey,
    })
  }

  private async recordPrune(
    command: MaintenanceCommand,
    deleted: number,
  ): Promise<MaintenanceCommandReply> {
    const applied: MaintenanceCommandReply = {
      status: 'applied',
      jobKind: command.jobKind,
      runKey: command.runKey,
      deleted,
    }
    await this.store.maintenance.recordCommand(
      applied,
      command.fencingToken,
      new Date(this.now()).toISOString(),
    )
    return applied
  }

  private stale(
    command: Pick<MaintenanceCommand, 'jobKind' | 'runKey'>,
    reason: MaintenanceStaleReason,
  ): MaintenanceCommandReply {
    return { status: 'stale', jobKind: command.jobKind, runKey: command.runKey, reason }
  }

  private async write<T>(operation: () => T): Promise<T> {
    return await this.funnel.run({
      write: async () => await this.store.transact(operation),
    })
  }

  private matchesObservation(
    current: MessageRow,
    observed: Extract<MaintenanceCommand, { jobKind: 'message-expiry' }>['observed'],
  ): boolean {
    return (
      // Only a row the server still holds can expire, and the move enforces
      // that too [POD-4765]; a row handed on since the read is stale.
      current.deliveryStatus === observed.deliveryStatus &&
      current.createdAt === observed.createdAt &&
      current.lifecycle === observed.lifecycle &&
      current.expiresAt === observed.expiresAt
    )
  }

  private expiryDue(message: MessageRow, nowMs: number): boolean {
    if (message.expiresAt !== null) return Date.parse(message.expiresAt) <= nowMs
    return (
      message.lifecycle === 'wait' && Date.parse(message.createdAt) <= nowMs - MESSAGE_WAIT_TTL_MS
    )
  }

  /** Message transition ledger append, committed with the row + run outcome. */
  private async appendExpiredEvent(
    message: MessageRow,
    appliedAt: string,
    principal: SystemCommandPrincipal,
  ): Promise<void> {
    await this.store.events.appendEvent({
      ts: appliedAt,
      kind: 'message.expired',
      subject: message.id,
      payload: {
        messageId: message.id,
        threadId: message.threadId,
        fromKind: message.fromKind,
        ...(message.fromName ? { fromName: message.fromName } : {}),
        ...(message.fromIssue ? { fromIssue: message.fromIssue } : {}),
        ...(message.fromSession ? { fromSession: message.fromSession } : {}),
        toKind: message.toKind,
        ...(message.toId ? { toId: message.toId } : {}),
        kind: message.kind,
        urgency: message.urgency,
        lifecycle: message.lifecycle,
        status: 'expired',
        attribution: attributionOf(principal),
        ...(message.hop ? { hop: message.hop } : {}),
        ...(message.clampedFrom ? { clampedFrom: message.clampedFrom } : {}),
        ...(message.deliveredTo ? { deliveredTo: message.deliveredTo } : {}),
      },
    })
  }
}
