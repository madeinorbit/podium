import { createHash, randomUUID } from 'node:crypto'
import { createLogger, describeError } from '@podium/logger'
import {
  type Attribution,
  asDeliveryReceiptId,
  asShipHoldId,
  asShipOrderId,
  asShipStepId,
  asShipTrainSubsetId,
  type DeliveryReceipt,
  type DescendantTip,
  type IssueId,
  type IssueProjection,
  type IssueReport,
  integrationReceiptMatchesOrder,
  type MachineId,
  rawShippingDestinations,
  type ShipAttempt,
  type ShipHold,
  type ShipHoldAction,
  type ShipOrder,
  type ShipOrderId,
  type ShipOrderProjection,
  type ShipOrderState,
  type ShipStep,
  shipRepairRef,
  type WorkspaceId,
} from '@podium/model'
import type { ShippingJobRequestMessage, ShippingJobResult } from '@podium/protocol/daemon'
import {
  SHIPPING_TRAIN_CAPABILITY,
  ShippingJobOperation,
  shippingEvidenceFingerprint,
  shippingJobRequestFingerprint,
  shippingTrainSubsetFingerprint,
} from '@podium/protocol/daemon'
import type { BaselineFoldPort, LedgerCommitOp, LedgerCommitResult, WriteScope } from '@podium/sync'
import { TRPCError } from '@trpc/server'
import { CLIENT_REFUSAL, type RefusalCode } from '../../client-refusal'
import type { CommandPrincipal } from '../../command-principal'
import {
  daemonAcknowledgementKey,
  type RootIntegrationReceiptStore,
  type ShippingDaemonAcknowledgement,
  type ShippingRepairAcknowledgement,
  type ShippingRepository,
  type StoredShippingRecoveryWork,
  type StoredShippingRepairCandidate,
  sameFrozenShipOrder,
} from '../../store/shipping'
import type { ShippingIssueMutation } from '../issues/service/crud'
import { LeaseProjection } from './lease-projection'
import type { ShippingPolicyResolver } from './policy'
import { scheduledShippingProjection, shipOrderProjectionRow } from './projection'
import {
  canonicalShippingDestination,
  GreenPrefixCache,
  isolateShippingTrain,
  type ShippingTrain,
  shippingCompatibilityKey,
  shippingSchedule,
} from './queue'
import {
  type ShippingRepairContext,
  type ShippingRepairDecision,
  type ShippingRepairPort,
  shippingRepairContextDigest,
} from './repair-contract'

const LEASE_MS = 45_000
/** The first wait before a pass that failed is tried again; it doubles per failure. */
const PASS_RETRY_MIN_MS = 2_000
/** The longest wait between two tries of a pass that keeps failing. */
const PASS_RETRY_MAX_MS = 60_000
const log = createLogger('server:shipping')

export interface ApprovedShipOrderInput {
  issueId: IssueId
  principal: CommandPrincipal
  requestedBy: Attribution
  overrideScope: boolean
  approved: {
    sourceBaseSha: string
    sourceHeadSha: string
    policyId: string
    evidenceManifestRef?: string
    previewLeaseIds: string[]
  }
}

/** Command-facing nomination. Approval is the live review-stage repository
 * snapshot; no SHA, policy id, destination, or evidence claim crosses the
 * untrusted command input. */
export interface CurrentShipOrderInput {
  issueId: IssueId
  principal: CommandPrincipal
  overrideScope: boolean
}

export interface EnqueuedShipOrder {
  order: ShipOrder
  projection: ShipOrderProjection
  descendantManifest: DescendantTip[]
  created: boolean
}

export type ShippingAdmissionCode =
  | 'nested-root'
  | 'blocked'
  | 'stage'
  | 'policy'
  | 'evidence'
  | 'source-stale'
  | 'descendant-incomplete'
  | 'missing-repository'
  | 'missing-branch'

export class ShippingAdmissionError extends Error {
  get [CLIENT_REFUSAL](): RefusalCode {
    return 'PRECONDITION_FAILED'
  }
  constructor(
    readonly code: ShippingAdmissionCode,
    message: string,
    readonly rootIssueId?: IssueId,
  ) {
    super(message)
    this.name = 'ShippingAdmissionError'
  }
}

export interface ResolveShipHoldInput {
  orderId: ShipOrderId
  action: ShipHoldAction
  expectedGeneration: number
  principal: CommandPrincipal
  requestedBy?: Attribution
  overrideScope?: boolean
}

export interface ResolvedShipHold {
  order: ShipOrder
  projection: ShipOrderProjection
}

export interface CancelShipOrderInput {
  orderId: ShipOrderId
  principal: CommandPrincipal
  requestedBy?: Attribution
  overrideScope: boolean
}

export interface DeliveryReceiptDetailInput {
  orderId: ShipOrderId
  principal: CommandPrincipal
}

/** Deliberately collapses absent rows and rows whose delivery root is invisible.
 * Order-addressed commands use TARGETED_ERRORS, so revealing which arm failed
 * would turn an opaque order id into an issue-existence oracle. */
export class ShippingOrderAccessError extends Error {
  get [CLIENT_REFUSAL](): RefusalCode {
    return 'NOT_FOUND'
  }
  constructor() {
    super('shipping order not found or inaccessible')
    this.name = 'ShippingOrderAccessError'
  }
}

export interface ShippingIssuePort {
  get(id: string): Promise<IssueReport>
  children(id: string, recursive?: boolean): Promise<IssueReport[]>
  shippingCommit<T>(
    writer: ShippingWriter,
    id: IssueId,
    mutation: ShippingIssueMutation,
    write: (scope: WriteScope) => T | Promise<T>,
  ): Promise<{ issue: IssueProjection; result: T }>
  shippingCommitMany<T>(
    writer: ShippingWriter,
    entries: readonly { id: IssueId; mutation: ShippingIssueMutation }[],
    write: (scope: WriteScope) => T | Promise<T>,
  ): Promise<{ issues: IssueProjection[]; result: T }>
  takeBranchCustody?(issue: IssueReport): Promise<{ ok: boolean; detail: string }>
}

/**
 * What a ship write commits on (ADR 12 D9, POD-6594): the writer of the ship
 * command that asked, or the lanes' own (`shipping.lanes`). Its issue commits go
 * through the issues service on the same writer.
 */
export interface ShippingWriter {
  commit<T>(op: LedgerCommitOp<T>): Promise<LedgerCommitResult<T>>
}

/** The lane machine's own writer, a `server` origin (`shipping.lanes`): every
 *  write the lanes make, the boot reconcile included. Never a command's. */
export interface ShippingLedgerPort extends ShippingWriter {}

export interface ShippingDaemonPort {
  shippingJob(
    input: Omit<ShippingJobRequestMessage, 'type' | 'requestId'>,
    machineId: MachineId,
  ): Promise<ShippingJobResult>
}

export interface ShippingAuthorizationPort {
  attribution(principal: CommandPrincipal): Attribution
  authorize(input: {
    principal: CommandPrincipal
    action: 'enqueue' | 'resolve-hold' | 'cancel' | 'read-receipt'
    issue: IssueReport
    overrideScope: boolean
  }): void
  reauthorize(input: {
    order: ShipOrder
    issue: IssueReport
    machineId: MachineId
    effect:
      | 'preflight'
      | 'apply-repair'
      | 'prepare-merge-group'
      | 'validate'
      | 'commit-merge-group'
      | 'publish'
      | 'verify'
      | 'cancel'
  }): void | Promise<void>
}

export interface ShippingResourceAdmissionPort {
  acquire(input: {
    order: ShipOrder
    attempt: ShipAttempt
    issue: IssueReport
    names: readonly string[]
    ttlSeconds: number
  }): boolean | Promise<boolean>
  renew(input: {
    order: ShipOrder
    attempt: ShipAttempt
    issue: IssueReport
    names: readonly string[]
    ttlSeconds: number
  }): boolean | Promise<boolean>
  release(input: {
    order: ShipOrder
    attempt: ShipAttempt
    issue: IssueReport
    names: readonly string[]
  }): void | Promise<void>
}

export interface AcceptedReviewEvidence {
  issueId: IssueId
  sourceBaseSha: string
  sourceHeadSha: string
  policyId: string
  evidenceManifestRef: string
  previewLeaseIds: string[]
}

export interface ShippingEvidencePort
  extends Pick<RootIntegrationReceiptStore, 'rootIntegrationReceipt'> {
  /** WIDENED to a promise (rule 52b), because implementations already are: the
   *  daemon's recovery fixture returns `async () => null`, which a sync port
   *  accepted only as a type error, and an unawaited call here would compare a
   *  promise's absent fields against the approval boundary (POD-3499). */
  acceptedReviewEvidence(input: {
    issueId: IssueId
    sourceBaseSha: string
    sourceHeadSha: string
    policyId: string
  }): Promise<AcceptedReviewEvidence | null>
}

export interface ShippingServiceDeps {
  /** The workspace whose orders this service ships; its green-prefix cache keys by it. */
  workspaceId: WorkspaceId
  repository: ShippingRepository
  issues: ShippingIssuePort
  ledger: ShippingLedgerPort
  daemon: ShippingDaemonPort
  authorization: ShippingAuthorizationPort
  evidence: ShippingEvidencePort
  policy: ShippingPolicyResolver
  resourceAdmission?: ShippingResourceAdmissionPort
  machineFor(issue: IssueReport): MachineId | Promise<MachineId>
  machineCapabilities?(machineId: MachineId): readonly string[] | Promise<readonly string[]>
  resolveBranchTip(issue: IssueReport): Promise<string>
  resolveRefTip(issue: IssueReport, ref: string): Promise<string>
  isAncestor(issue: IssueReport, ancestorSha: string, descendantSha: string): Promise<boolean>
  now?: () => string
  /**
   * Append-only audit row, awaited with the order's mutation. The implementation
   * isolates a failed write in a savepoint so the audit remains best effort.
   */
  audit?: (kind: string, issueId: IssueId, payload: Record<string, unknown>) => Promise<void>
  beforeCompletionCommit?: (receipt: DeliveryReceipt) => void
  repair?: ShippingRepairPort
  beforeRepairAcknowledge?: (resultToken: string) => void
  /** False: no pass is ever asked for by itself; the caller drives `tick` and
   *  `reconcile`, or calls `start`. Absent: `start` runs at construction. */
  background?: boolean
  /**
   * SAVED ORDER CHANGES, WHOEVER SAVED THEM (POD-7921): the local refresh of the
   * order records (`shipOrder`, `shipLane`), which every saved change of an order,
   * a hold or a stack edge reaches, from any process. `start` registers one
   * listener; it is told nothing but that something changed. Absent: no listener.
   */
  onOrdersChanged?(listener: () => void): () => void
  /**
   * THE MACHINES THIS PROCESS HOLDS A LINK TO (POD-7921). A run sends each step
   * over this process's machine link, so a pass takes only orders whose machine
   * is linked here, and asks for nothing when no machine is. Absent: every
   * machine counts as linked, as in one process with its own daemon.
   */
  machineLinks?: {
    linked(machineId: MachineId): boolean
    any(): boolean
  }
  /**
   * Where the LEASE PROJECTION waits for the outermost commit [POD-3366]. Both
   * claims install a lease on the statement after a `ledger.commit`, and that
   * commit is a savepoint when a caller already has a span open. Unset means
   * every install is immediate.
   */
  applyCommit?: BaselineFoldPort
}

export interface ResourceLease {
  lost: boolean
  expiresAt?: number
  ttlMs?: number
  /**
   * ALWAYS ASYNC, and the union it replaces is the bug this port carries a
   * comment about (POD-3488). `renew?: () => boolean | Promise<boolean>` let a
   * caller write `if (!lease.renew())` and typecheck: the only implementation
   * returns a promise, `!promise` is always false, and a lease whose renewal had
   * FAILED was reported as still held.
   *
   * WHAT THE NARROWING BUYS, precisely, because it is less than it looks: it
   * stops an IMPLEMENTATION from being synchronous, so the port has one shape and
   * every reader knows it must await. It does NOT make a missing `await` a type
   * error — negating a promise is legal at every type, so a caller that drops it
   * still compiles. The caller side is guarded by the boundary test in
   * `service.test.ts`, not by the compiler [POD-3221 rule 52b, as amended].
   */
  renew?: () => Promise<boolean>
  timer?: ReturnType<typeof setInterval>
  /** True while this lease's renew tick is running — its single-flight fence. */
  renewing?: boolean
}

const terminalStep = (step: ShipStep | null): boolean =>
  step?.state === 'succeeded' || step?.state === 'failed' || step?.state === 'cancelled'

const REPAIR_MARKER = 'shipping-repair:v2:'
const TRAIN_PROOF_MARKER = 'shipping-train-proof:v1:'
const CANCELLATION_MARKER = 'shipping-cancel:v1:'

const cancellationSummary = (targetOrderId: ShipOrderId, trainId?: string): string =>
  `${CANCELLATION_MARKER}${JSON.stringify({ targetOrderId, trainId: trainId ?? null })}`

const cancellationTarget = (summary: string): ShipOrderId | null => {
  if (!summary.startsWith(CANCELLATION_MARKER)) return null
  try {
    const parsed = JSON.parse(summary.slice(CANCELLATION_MARKER.length)) as {
      targetOrderId?: unknown
    }
    return typeof parsed.targetOrderId === 'string' ? (parsed.targetOrderId as ShipOrderId) : null
  } catch {
    return null
  }
}

interface DurableRepairMarker {
  decision: Exclude<ShippingRepairDecision, { kind: 'not-applicable' }>
  context: ShippingRepairContext
  acknowledgement: {
    resultToken: string
    orderId: ShipOrder['id']
    attemptId: ShipAttempt['id']
    generation: number
    contextDigest: string
    candidate?: { repairRef: string; candidateHeadSha: string }
  }
}

const repairMarker = (marker: DurableRepairMarker): string =>
  `${REPAIR_MARKER}${JSON.stringify(marker)}`

const parseRepairMarker = (summary: string): DurableRepairMarker | null => {
  if (!summary.startsWith(REPAIR_MARKER)) return null
  try {
    const parsed = JSON.parse(summary.slice(REPAIR_MARKER.length)) as DurableRepairMarker
    if (
      !parsed ||
      (parsed.decision?.kind !== 'patched' && parsed.decision?.kind !== 'needs-decision') ||
      !parsed.decision.resultToken ||
      parsed.acknowledgement?.resultToken !== parsed.decision.resultToken ||
      parsed.acknowledgement?.orderId !== parsed.context?.order?.id ||
      parsed.acknowledgement?.attemptId !== parsed.context?.attempt?.id ||
      parsed.acknowledgement?.generation !== parsed.context?.attempt?.leaseGeneration ||
      !/^[a-f0-9]{64}$/.test(parsed.acknowledgement?.contextDigest ?? '') ||
      parsed.context?.contextDigest !== parsed.acknowledgement?.contextDigest ||
      parsed.context?.custody?.attemptId !== parsed.context?.attempt?.id ||
      parsed.context?.custody?.generation !== parsed.context?.attempt?.leaseGeneration ||
      parsed.context?.custody?.machineId !== parsed.context?.attempt?.machineId ||
      parsed.context?.authority?.orderId !== parsed.context?.order?.id ||
      parsed.context?.authority?.attemptId !== parsed.context?.attempt?.id ||
      parsed.context?.authority?.generation !== parsed.context?.attempt?.leaseGeneration ||
      typeof parsed.context?.failure?.repairBaseSha !== 'string' ||
      parsed.context.failure.repairBaseSha.length === 0 ||
      shippingRepairContextDigest({
        order: parsed.context.order,
        attempt: parsed.context.attempt,
        issue: parsed.context.issue,
        failure: parsed.context.failure,
        custody: parsed.context.custody,
        authority: parsed.context.authority,
      }) !== parsed.context.contextDigest ||
      (parsed.context?.failure?.operation !== 'prepare-merge-group' &&
        parsed.context?.failure?.operation !== 'validate')
    ) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

export const shippingResourceHolderId = (
  incarnation: string,
  orderId: string,
  attemptId: string,
  generation: number,
): `system:${string}` => `system:shipping:${incarnation}:${orderId}:${attemptId}:${generation}`

export { canonicalShippingDestination } from './queue'

export class ShippingService {
  private readonly greenPrefixes = new GreenPrefixCache()
  private readonly now: () => string
  private readonly leases: LeaseProjection
  private readonly activeResourceLeases = new Set<ResourceLease>()
  private readonly inFlight = new Set<string>()
  private admissionTail: Promise<void> = Promise.resolve()
  private admissionsInFlight = 0
  /** True while a scheduler pass is running — see {@link ShippingService.tick}. */
  private ticking = false
  /** Set by `start`, cleared by `dispose`: whether passes are asked for at all. */
  private triggersOn = false
  private disposed = false
  /** A pass was asked for while one ran (or was skipped): run exactly one more after it. */
  private passAgain = false
  private offOrdersChanged: (() => void) | undefined
  /** The one single-shot timer of this service: a lease deadline or a failed pass's retry. */
  private leaseDeadline: ReturnType<typeof setTimeout> | undefined
  /** When the earliest lease the last pass watched runs out (ms since epoch). */
  private leaseDeadlineAt: number | undefined
  /** When a pass that failed is tried again, and how long the last wait was. */
  private retryAt: number | undefined
  private retryDelayMs = 0

  constructor(private readonly deps: ShippingServiceDeps) {
    this.leases = new LeaseProjection(deps.applyCommit)
    this.now = deps.now ?? (() => new Date().toISOString())
    if (deps.background !== false) this.start()
  }

  /**
   * NO POLL (POD-7921). A pass runs only when something happened that can make an
   * order runnable: a saved order change from any process (`onOrdersChanged`), a
   * run that ended here, an admission that ended here, a lease that ran out
   * (`armLeaseDeadline`), a failed pass's retry, and `reconcile` at boot and on
   * every machine connection. An idle workspace runs none and reads nothing.
   */
  start(): void {
    if (this.triggersOn || this.disposed) return
    this.triggersOn = true
    this.offOrdersChanged = this.deps.onOrdersChanged?.(() => this.requestPass('orders changed'))
  }

  /**
   * Ask for a pass. One starts now unless one is running, or an admission is in
   * flight; then exactly one more starts after it (`tick`'s finally, or the
   * admission's end), however many asked. Passes never overlap.
   */
  private requestPass(reason: string): void {
    if (!this.triggersOn) return
    if (this.ticking) {
      this.passAgain = true
      return
    }
    // The admission's end asks again (`enqueue`).
    if (this.admissionsInFlight > 0) return
    // No machine is linked here: nothing here can run. A link asks by `reconcile`.
    if (this.deps.machineLinks && !this.deps.machineLinks.any()) return
    void this.tick().catch((err) => log.warn('shipping pass failed', { err, reason }))
  }

  /** Whether a run of `order` may start in this process: its machine is linked here. */
  private linkedHere(order: ShipOrder): boolean {
    // An order saved without a machine names none to check; its claim resolves one.
    if (!this.deps.machineLinks || order.machineId === undefined) return true
    return this.deps.machineLinks.linked(order.machineId)
  }

  /**
   * THE ONE TIMER (POD-7921): it fires at the earlier of the lease deadline the
   * last pass found and a failed pass's retry, and asks for a pass. Losing it is
   * harmless: a restarted process runs `reconcile`.
   */
  private armLeaseDeadline(): void {
    if (this.leaseDeadline !== undefined) clearTimeout(this.leaseDeadline)
    this.leaseDeadline = undefined
    if (!this.triggersOn) return
    const at = Math.min(this.leaseDeadlineAt ?? Infinity, this.retryAt ?? Infinity)
    if (at === Infinity) return
    this.leaseDeadline = setTimeout(
      () => {
        this.leaseDeadline = undefined
        this.requestPass('lease deadline')
      },
      Math.max(0, at - Date.now()) + 1,
    )
    this.leaseDeadline.unref?.()
  }

  /** A pass or a run failed: try again later, waiting twice as long each time. */
  private retryLater(): void {
    if (this.retryAt !== undefined && this.retryAt > Date.now()) return
    this.retryDelayMs = Math.min(
      this.retryDelayMs === 0 ? PASS_RETRY_MIN_MS : this.retryDelayMs * 2,
      PASS_RETRY_MAX_MS,
    )
    this.retryAt = Date.now() + this.retryDelayMs
    this.armLeaseDeadline()
  }

  /** The earliest unexpired lease of `orderIds` not running here, if any. */
  private earliestLeaseExpiry(orderIds: Iterable<ShipOrderId>, now: number): number | undefined {
    let earliest: number | undefined
    for (const id of orderIds) {
      if (this.inFlight.has(id)) continue
      const lease = this.leases.get(id)
      if (!lease || lease.expiresAt <= now) continue
      if (earliest === undefined || lease.expiresAt < earliest) earliest = lease.expiresAt
    }
    return earliest
  }

  /** Resolve the intentionally tiny `issues.ship` command into the live approval
   * snapshot, then enter the same atomic/idempotent admission transaction used by
   * every other Shipping caller. */
  async enqueueCurrent(
    writer: ShippingWriter,
    input: CurrentShipOrderInput,
  ): Promise<EnqueuedShipOrder> {
    const issue = await this.deps.issues.get(input.issueId)
    const policy = await this.deps.policy.resolve(issue)
    const [sourceHeadSha, sourceBaseSha] = await Promise.all([
      this.deps.resolveBranchTip(issue),
      this.deps.resolveRefTip(issue, policy.targetBranch),
    ])
    const evidenceKey = {
      issueId: issue.id,
      sourceBaseSha,
      sourceHeadSha,
      policyId: policy.id,
    }
    const accepted = await this.deps.evidence.acceptedReviewEvidence(evidenceKey)
    if (
      accepted &&
      (accepted.issueId !== evidenceKey.issueId ||
        accepted.sourceBaseSha !== evidenceKey.sourceBaseSha ||
        accepted.sourceHeadSha !== evidenceKey.sourceHeadSha ||
        accepted.policyId !== evidenceKey.policyId)
    ) {
      throw new ShippingAdmissionError(
        'evidence',
        'accepted review evidence does not match the live approval boundary',
      )
    }
    if (!accepted && !policy.evidenceOptional) {
      throw new ShippingAdmissionError('evidence', 'accepted review evidence is required by policy')
    }
    return await this.enqueue(writer, {
      ...input,
      requestedBy: this.deps.authorization.attribution(input.principal),
      approved: {
        sourceBaseSha,
        sourceHeadSha,
        policyId: policy.id,
        ...(accepted ? { evidenceManifestRef: accepted.evidenceManifestRef } : {}),
        previewLeaseIds: accepted?.previewLeaseIds ?? [],
      },
    })
  }

  /** Admission + handoff port consumed by the command layer. All reads finish
   * before the single outer commit; order, issue custody and replica rows then
   * commit or roll back together. */
  async enqueue(writer: ShippingWriter, input: ApprovedShipOrderInput): Promise<EnqueuedShipOrder> {
    this.admissionsInFlight += 1
    let release!: () => void
    const previous = this.admissionTail
    this.admissionTail = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await this.enqueueSerial(writer, input)
    } finally {
      this.admissionsInFlight -= 1
      release()
      // The order admitted here starts now, not after the local refresh's round
      // trip; and a pass skipped for this admission runs.
      if (this.admissionsInFlight === 0) this.requestPass('admission ended')
    }
  }

  private async enqueueSerial(
    writer: ShippingWriter,
    input: ApprovedShipOrderInput,
  ): Promise<EnqueuedShipOrder> {
    const issue = await this.deps.issues.get(input.issueId)
    this.deps.authorization.authorize({
      principal: input.principal,
      action: 'enqueue',
      issue,
      overrideScope: input.overrideScope,
    })
    const requestedBy = this.deps.authorization.attribution(input.principal)
    const existing = await this.deps.repository.activeOrderForIssue(issue.id)
    // AWAITED. `assertAdmission` became async with the flip, and an unawaited
    // async guard cannot refuse anything: the rejection floated and admission
    // carried on to the stage transition, so a nested sub-issue was turned away
    // by a stage fence instead of by the nested-root refusal it is owed
    // (POD-3499, rule 52).
    if (!existing) await this.assertAdmission(issue)
    else if (issue.stage !== 'shipping') {
      throw new Error(`issue ${issue.id} has an active shipping order outside shipping custody`)
    }
    const repoId = issue.repoId
    if (!repoId) {
      throw new ShippingAdmissionError('missing-repository', `issue ${issue.id} has no repository`)
    }
    const policy = await this.deps.policy.resolve(issue)
    const machineId = await this.deps.machineFor(issue)
    const validationProfile = {
      ...policy.validationProfile,
      resourceLocks: [...new Set(policy.validationProfile.resourceLocks)].sort(),
    }
    const validationProfileDigest = createHash('sha256')
      .update(JSON.stringify(validationProfile))
      .digest('hex')
    if (input.approved.policyId !== policy.id) {
      throw new ShippingAdmissionError(
        'policy',
        'approved policy does not match live repository policy',
      )
    }
    if (!input.approved.evidenceManifestRef && !policy.evidenceOptional) {
      throw new ShippingAdmissionError('evidence', 'accepted review evidence is required by policy')
    }
    const [currentSourceHead, currentTargetHead] = await Promise.all([
      this.deps.resolveBranchTip(issue),
      this.deps.resolveRefTip(issue, policy.targetBranch),
    ])
    if (
      currentSourceHead !== input.approved.sourceHeadSha ||
      currentTargetHead !== input.approved.sourceBaseSha
    ) {
      throw new ShippingAdmissionError(
        'source-stale',
        'approved source base/head no longer match repository refs',
      )
    }
    const deliveryDependsOn =
      existing?.deliveryDependsOn ??
      (await this.deliveryDependencies(
        issue,
        repoId,
        policy.destination,
        policy.targetBranch,
        currentSourceHead,
        policy.deliveryDependsOn,
      ))
    const descendants = await this.deps.issues.children(issue.id, true)
    const incomplete = descendants.filter((child) => child.stage !== 'done')
    if (incomplete.length > 0) {
      const firstIncomplete = incomplete[0]
      throw new ShippingAdmissionError(
        'descendant-incomplete',
        `shipping requires every descendant complete (${
          firstIncomplete?.displayRef ?? firstIncomplete?.id ?? 'unknown'
        })`,
      )
    }
    const descendantManifest: DescendantTip[] = []
    for (const child of descendants) {
      if (!child.branch) {
        throw new ShippingAdmissionError(
          'missing-branch',
          `descendant ${child.displayRef ?? child.id} has no branch`,
        )
      }
      descendantManifest.push({
        issueId: child.id,
        approvedHeadSha: await this.deps.resolveBranchTip(child),
      })
    }
    if (existing) {
      let replayManifest: DescendantTip[] = []
      let replayReceipt: ShipOrder['currentIntegrationReceipt']
      const receipt = await this.deps.evidence.rootIntegrationReceipt(issue.id, currentSourceHead)
      if (
        descendantManifest.length > 0 &&
        (!receipt ||
          !integrationReceiptMatchesOrder(receipt, {
            issueId: issue.id,
            approvedHeadSha: currentSourceHead,
            descendantManifest,
          }))
      ) {
        throw new ShippingAdmissionError(
          'evidence',
          'the active shipping order no longer has its exact immutable integration receipt',
        )
      }
      replayManifest = descendantManifest
      replayReceipt = receipt ?? undefined
      const candidate: ShipOrder = {
        id: asShipOrderId(`ship_${randomUUID()}`),
        issueId: issue.id,
        descendantManifest: replayManifest,
        repoId,
        repoPath: issue.repoPath,
        machineId,
        targetBranch: policy.targetBranch,
        destination: policy.destination,
        approvedBaseSha: input.approved.sourceBaseSha,
        approvedHeadSha: input.approved.sourceHeadSha,
        deliveryDependsOn,
        ...(input.approved.evidenceManifestRef
          ? { evidenceManifestRef: input.approved.evidenceManifestRef }
          : {}),
        ...(replayReceipt ? { currentIntegrationReceipt: replayReceipt } : {}),
        ...(policy.providerRef ? { providerRef: policy.providerRef } : {}),
        requestedBy,
        requestedAt: existing.requestedAt,
        policyId: policy.id,
        validationProfile,
        validationProfileDigest,
        closeMode: policy.closeMode,
        state: existing.state,
        stateChangedAt: existing.stateChangedAt,
        ...(existing.holdCode ? { holdCode: existing.holdCode } : {}),
      }
      if (sameFrozenShipOrder(existing, candidate)) {
        await this.assertLiveAdmissionSnapshot(
          issue,
          policy.targetBranch,
          currentSourceHead,
          currentTargetHead,
          descendantManifest,
        )
        return {
          order: existing,
          projection: await this.requiredProjection(existing.id),
          descendantManifest: existing.descendantManifest,
          created: false,
        }
      }
      throw new ShippingAdmissionError(
        'source-stale',
        `issue ${issue.id} already has a different active shipping order`,
      )
    }
    const currentIntegrationReceipt = await this.deps.evidence.rootIntegrationReceipt(
      issue.id,
      currentSourceHead,
    )
    if (
      descendantManifest.length > 0 &&
      (!currentIntegrationReceipt ||
        !integrationReceiptMatchesOrder(currentIntegrationReceipt, {
          issueId: issue.id,
          approvedHeadSha: currentSourceHead,
          descendantManifest,
        }))
    ) {
      throw new ShippingAdmissionError(
        'evidence',
        'integration receipt does not describe the current root and descendant tips',
      )
    }
    const at = this.now()
    const order: ShipOrder = {
      id: asShipOrderId(`ship_${randomUUID()}`),
      issueId: issue.id,
      descendantManifest,
      repoId,
      repoPath: issue.repoPath,
      machineId,
      targetBranch: policy.targetBranch,
      destination: policy.destination,
      approvedBaseSha: input.approved.sourceBaseSha,
      approvedHeadSha: input.approved.sourceHeadSha,
      deliveryDependsOn,
      ...(input.approved.evidenceManifestRef
        ? { evidenceManifestRef: input.approved.evidenceManifestRef }
        : {}),
      ...(currentIntegrationReceipt ? { currentIntegrationReceipt } : {}),
      ...(policy.providerRef ? { providerRef: policy.providerRef } : {}),
      requestedBy,
      requestedAt: at,
      policyId: policy.id,
      validationProfile,
      validationProfileDigest,
      closeMode: policy.closeMode,
      state: 'queued',
      stateChangedAt: at,
    }
    await this.assertLiveAdmissionSnapshot(
      issue,
      policy.targetBranch,
      currentSourceHead,
      currentTargetHead,
      descendantManifest,
    )
    const displaced = await this.deps.repository.activeTrainsForLane(order)
    const admissionRevision = await this.deps.repository.recoveryRevision()
    const stalePredecessor = await this.staleAdmissionPredecessor(order, issue)
    const displacedMembers = [
      ...new Map(
        (
          await Promise.all(
            displaced.flatMap((manifest) =>
              manifest.members.map(async (member) => await this.requiredOrder(member.orderId)),
            ),
          )
        )
          .filter((member) => member.issueId !== issue.id)
          .map((member) => [member.id, member]),
      ).values(),
    ]
    let admission: { order: ShipOrder; created: boolean }
    try {
      admission = await (
        await this.commitMany(
          writer,
          [
            {
              order,
              mutation: {
                expectedStage: ['review', 'shipping'] as const,
                nextStage: 'shipping' as const,
                event: (result: unknown) =>
                  (result as { created: boolean }).created
                    ? {
                        kind: 'issue.shipping_enqueued',
                        payload: {
                          orderId: order.id,
                          destination: order.destination,
                          evidenceManifestRef: input.approved.evidenceManifestRef ?? null,
                          integrationReceiptHeadSha:
                            currentIntegrationReceipt?.approvedHeadSha ?? null,
                          requestedBy: order.requestedBy,
                          overrideScope: input.overrideScope,
                          previewLeaseIds: input.approved.previewLeaseIds,
                        },
                      }
                    : undefined,
              },
            },
            ...displacedMembers.map((member) => ({
              order: member,
              mutation: {
                expectedStage: 'shipping' as const,
                needsHuman: member.state !== 'preflight',
                event: async () => {
                  const hold = await this.deps.repository.openHoldForOrder(member.id)
                  return hold
                    ? {
                        kind: 'issue.ship_hold_raised',
                        payload: {
                          orderId: member.id,
                          holdId: hold.id,
                          generation: hold.generation,
                          reasonCode: hold.reasonCode,
                          actions: hold.actions,
                        },
                      }
                    : {
                        kind: 'issue.shipping_train_reset',
                        payload: { orderId: member.id, reason: 'lane-enqueue' },
                      }
                },
              },
            })),
          ],
          async (scope) => {
            const live = await this.deps.issues.get(issue.id)
            if ((await this.deps.policy.resolve(live)).id !== policy.id) {
              throw new ShippingAdmissionError('policy', 'repository shipping policy changed')
            }
            const receipt = await this.deps.evidence.rootIntegrationReceipt(
              issue.id,
              currentSourceHead,
            )
            if (
              (descendantManifest.length > 0 &&
                (!receipt ||
                  !integrationReceiptMatchesOrder(receipt, {
                    issueId: issue.id,
                    approvedHeadSha: currentSourceHead,
                    descendantManifest,
                  }))) ||
              JSON.stringify(receipt ?? null) !== JSON.stringify(currentIntegrationReceipt ?? null)
            ) {
              throw new ShippingAdmissionError(
                'evidence',
                'integration receipt changed before shipping custody committed',
              )
            }
            await this.deps.repository.assertRecoveryRevision(scope, admissionRevision)
            const result = await this.deps.repository.createOrReturnActiveOrder(scope, {
              ...order,
              ...(receipt ? { currentIntegrationReceipt: receipt } : {}),
            })
            if (result.created && stalePredecessor) {
              await this.deps.repository.queueAdmissionInvalidation(
                scope,
                result.order.id,
                stalePredecessor.order.id,
                stalePredecessor.destinationSha,
              )
            }
            if (result.created) {
              await this.audit('shipping.order_enqueued', issue.id, {
                orderId: result.order.id,
                destination: result.order.destination,
                evidenceManifestRef: input.approved.evidenceManifestRef ?? null,
                principalKind: input.principal.kind,
              })
            }
            return result
          },
        )
      ).result
    } catch (error) {
      if (error instanceof Error && /shipping recovery revision fence failed/.test(error.message)) {
        throw new ShippingAdmissionError(
          'source-stale',
          'shipping changed while predecessor ancestry was checked; retry admission',
        )
      }
      if (error instanceof Error && /different active ship order/.test(error.message)) {
        throw new ShippingAdmissionError('source-stale', error.message)
      }
      throw error
    }
    return {
      order: admission.order,
      projection: await this.requiredProjection(admission.order.id),
      descendantManifest: admission.order.descendantManifest,
      created: admission.created,
    }
  }

  heartbeat(orderId: ShipOrderId, attemptId: ShipAttempt['id'], generation: number): boolean {
    return this.leases.renew(orderId, attemptId, generation, Date.now() + LEASE_MS)
  }

  async tick(): Promise<void> {
    // SINGLE-FLIGHT ON THE PASS (POD-3258). `admissionsInFlight` and `inFlight`
    // fence the ADMISSION, not the pass that decides it, and everything before
    // the first admission already awaits: the covered-prefix recovery, the order
    // read, the schedule build. Two ticks overlapping both build a schedule from
    // the same pre-admission snapshot and both pick the same head order; the
    // custody check in `runOrder` is then the only thing between them and a
    // double admission. A tick that lands on a running pass starts nothing; once
    // the service is started it is not dropped either: exactly one more pass
    // runs after the running one (POD-7921), because no 2-second interval comes
    // to decide the queue again.
    if (this.ticking) {
      if (this.triggersOn) this.passAgain = true
      return
    }
    this.ticking = true
    try {
      await this.runTick()
      this.retryAt = undefined
      this.retryDelayMs = 0
    } catch (error) {
      this.retryLater()
      throw error
    } finally {
      this.ticking = false
      this.armLeaseDeadline()
      if (this.passAgain && !this.disposed) {
        this.passAgain = false
        this.requestPass('asked during a pass')
      }
    }
  }

  private async runTick(): Promise<void> {
    if (this.admissionsInFlight > 0) return
    await this.recoverCoveredPrefixes()
    const now = Date.now()
    const orders = await this.ordersWithNativeStackEdges()
    // The orders whose lease deadline this pass arms: the active ones it saw, and
    // the one it runs (POD-7921).
    const watched = new Set<ShipOrderId>(
      orders
        .filter((order) => !['queued', 'held', 'shipped', 'cancelled'].includes(order.state))
        .map((order) => order.id),
    )
    const schedule = shippingSchedule(orders, [], Date.parse(this.now()))
    const trains = [...schedule.trains].sort(
      (left, right) =>
        right.orders.length - left.orders.length ||
        left.orders[0]!.requestedAt.localeCompare(right.orders[0]!.requestedAt) ||
        left.id.localeCompare(right.id),
    )
    let next: ShipOrder | undefined
    let coveredPrefix: ShipOrder[] = []
    for (const train of trains) {
      const available = train.orders.filter(
        (order) => !this.inFlight.has(order.id) && this.linkedHere(order),
      )
      if (available.length === 0) continue
      const tail = available.at(-1)!
      if (
        available.length > 1 &&
        (await this.claimableExactPrefix({ ...train, orders: available }))
      ) {
        await this.claimDurableTrain({ ...train, orders: available })
        next = tail
        coveredPrefix = available.slice(0, -1)
      } else {
        next = available[0]
      }
      break
    }
    next ??= schedule.entries.find(({ order, blockedBy }) => {
      if (blockedBy.length > 0 || this.inFlight.has(order.id) || !this.linkedHere(order)) {
        return false
      }
      if (order.state === 'queued') return true
      if (order.state === 'held' || order.state === 'shipped' || order.state === 'cancelled') {
        return false
      }
      const lease = this.leases.get(order.id)
      return !lease || lease.expiresAt <= now
    })?.order
    if (next) {
      watched.add(next.id)
      for (const order of coveredPrefix) watched.add(order.id)
      await this.runOrder(next.id, coveredPrefix)
    }
    this.leaseDeadlineAt = this.earliestLeaseExpiry(watched, Date.now())
  }

  /** Boot/reconnect reconciliation. Every active state is resumed from durable
   * order/attempt/step and daemon-journal truth; no originating session exists
   * in this API. */
  async reconcile(): Promise<void> {
    await this.recoverDescendantInvalidations()
    await this.replayDaemonAcknowledgements()
    await this.replayRepairAcknowledgements()
    for (const order of await this.deps.repository.resumableOrders()) {
      const train = await this.deps.repository.activeTrainForOrder(order.id)
      if (train && train.leaderOrderId !== order.id) continue
      const prefix = train
        ? await Promise.all(
            train.members
              .filter((member) => member.orderId !== order.id)
              .map((member) => this.requiredOrder(member.orderId)),
          )
        : []
      await this.runOrder(order.id, prefix)
    }
    await this.tick()
  }

  async runOrder(orderId: ShipOrderId, coveredPrefix: readonly ShipOrder[] = []): Promise<void> {
    const custodyIds = [orderId, ...coveredPrefix.map((order) => order.id)]
    if (custodyIds.some((id) => this.inFlight.has(id))) return
    for (const id of custodyIds) this.inFlight.add(id)
    // How the run ended decides what is asked for after it (POD-7921).
    let ended: 'ran' | 'not-here' | 'threw' = 'ran'
    try {
      let order = await this.requiredOrder(orderId)
      // Its steps go over this process's machine link: another process runs it.
      if (!this.linkedHere(order)) {
        ended = 'not-here'
        return
      }
      if (order.state === 'held' || order.state === 'shipped' || order.state === 'cancelled') return
      let attempt = await this.latestAttempt(order)
      if (
        attempt &&
        !attempt.finishedAt &&
        (await this.deps.repository.hasCancellationIntent(attempt.id, attempt.leaseGeneration))
      ) {
        await this.settleCancellation(
          this.deps.ledger,
          order,
          attempt,
          await this.deps.issues.get(order.issueId),
        )
        return
      }
      const lease = attempt ? this.leases.get(order.id) : undefined
      if (!attempt || attempt.finishedAt) {
        const claimed = await this.claimAttempt(order, attempt)
        order = claimed.order
        attempt = claimed.attempt
      } else if (
        !lease ||
        lease.attemptId !== attempt.id ||
        lease.generation !== attempt.leaseGeneration ||
        lease.expiresAt <= Date.now()
      ) {
        // The durable attempt remains the winner across a server restart or an
        // RPC deadline. Reconstituting its lease lets the daemon replay/observe
        // the same generation and proof chain instead of abandoning a commit
        // that may already have crossed an external effect boundary.
        this.leases.set(order.id, {
          attemptId: attempt.id,
          generation: attempt.leaseGeneration,
          expiresAt: Date.now() + LEASE_MS,
        })
      }
      const issue = await this.deps.issues.get(order.issueId)
      const policy = await this.deps.policy.resolve(issue)
      const liveValidationProfile = {
        ...policy.validationProfile,
        resourceLocks: [...new Set(policy.validationProfile.resourceLocks)].sort(),
      }
      const liveValidationDigest = createHash('sha256')
        .update(JSON.stringify(liveValidationProfile))
        .digest('hex')

      if (
        policy.id !== order.policyId ||
        policy.validationProfile.id !== policy.validationProfileId ||
        (order.validationProfileDigest !== undefined &&
          order.validationProfileDigest !== liveValidationDigest)
      ) {
        await this.hold(
          this.deps.ledger,
          order,
          attempt,
          'policy-refused',
          'Shipping policy changed',
          'Repository policy or its named validation profile changed after approval.',
        )
        return
      }

      if (order.state === 'preflight') {
        if (this.deps.issues.takeBranchCustody) {
          const custody = await this.deps.issues.takeBranchCustody(issue)
          if (!custody.ok) {
            await this.hold(
              this.deps.ledger,
              order,
              attempt,
              'policy:branch-custody',
              'Source branch custody is not available',
              custody.detail,
            )
            return
          }
        }
        const result = await this.runEffect(order, attempt, issue, 'preflight', 'composing')
        if (result?.state !== 'succeeded') return
        order = await this.requiredOrder(order.id)
      }
      if (order.state === 'composing') {
        const prefixRefusal = await this.reauthorizePrefix(
          coveredPrefix,
          attempt.machineId,
          'prepare-merge-group',
        )
        if (prefixRefusal) {
          await this.hold(
            this.deps.ledger,
            order,
            attempt,
            'policy-refused',
            'Train authorization changed',
            prefixRefusal,
          )
          return
        }
        const result = await this.runEffect(
          order,
          attempt,
          issue,
          'prepare-merge-group',
          'validating',
        )
        if (result?.state !== 'succeeded') return
        order = await this.requiredOrder(order.id)
      }
      if (order.state === 'repairing') {
        const result = await this.runEffect(order, attempt, issue, 'apply-repair', 'composing')
        if (result?.state !== 'succeeded') return
        order = await this.requiredOrder(order.id)
      }
      if (order.state === 'validating') {
        const prefixRefusal = await this.reauthorizePrefix(
          coveredPrefix,
          attempt.machineId,
          'validate',
        )
        if (prefixRefusal) {
          await this.hold(
            this.deps.ledger,
            order,
            attempt,
            'policy-refused',
            'Train authorization changed',
            prefixRefusal,
          )
          return
        }
        const names = order.validationProfile?.resourceLocks ?? liveValidationProfile.resourceLocks
        const resourceLease = await this.acquireResources(
          order,
          attempt,
          issue,
          names,
          Math.ceil(
            (order.validationProfile?.timeoutMs ?? liveValidationProfile.timeoutMs) / 1000,
          ) + 30,
        )
        if (!resourceLease) return
        try {
          const result = await this.runEffect(
            order,
            attempt,
            issue,
            'validate',
            'landing',
            resourceLease,
          )
          if (result?.state !== 'succeeded') return
          order = await this.requiredOrder(order.id)
        } finally {
          await this.releaseResources(order, attempt, issue, names, resourceLease)
        }
      }

      if (order.state === 'landing') {
        if (coveredPrefix.length > 0 && !(await this.trainPrefixStillExact(coveredPrefix, order))) {
          await this.hold(
            this.deps.ledger,
            order,
            attempt,
            'approval-stale',
            'A train prefix changed',
            'An approved dependency moved after shared validation; the train was invalidated before landing.',
          )
          return
        }
        const prefixRefusal = await this.reauthorizePrefix(
          coveredPrefix,
          attempt.machineId,
          'commit-merge-group',
        )
        if (prefixRefusal) {
          await this.hold(
            this.deps.ledger,
            order,
            attempt,
            'policy-refused',
            'Train authorization changed',
            prefixRefusal,
          )
          return
        }
        const mergeLock = [`merge:${order.targetBranch}`]
        const resourceLease = await this.acquireResources(order, attempt, issue, mergeLock, 120)
        if (!resourceLease) return
        try {
          const result = await this.runEffect(
            order,
            attempt,
            issue,
            'commit-merge-group',
            'publishing',
            resourceLease,
          )
          if (result?.state !== 'succeeded') return
          order = await this.requiredOrder(order.id)
        } finally {
          await this.releaseResources(order, attempt, issue, mergeLock, resourceLease)
        }
      }
      if (order.state === 'publishing') {
        const prefixRefusal = await this.reauthorizePrefix(
          coveredPrefix,
          attempt.machineId,
          'publish',
        )
        if (prefixRefusal) {
          await this.hold(
            this.deps.ledger,
            order,
            attempt,
            'policy-refused',
            'Train authorization changed',
            prefixRefusal,
          )
          return
        }
        const publicationLock = [this.publicationLockName(order)]
        const resourceLease = await this.acquireResources(
          order,
          attempt,
          issue,
          publicationLock,
          120,
        )
        if (!resourceLease) return
        try {
          const result = await this.runEffect(
            order,
            attempt,
            issue,
            'publish',
            'verifying',
            resourceLease,
          )
          if (result?.state !== 'succeeded') return
          order = await this.requiredOrder(order.id)
        } finally {
          await this.releaseResources(order, attempt, issue, publicationLock, resourceLease)
        }
      }
      if (order.state === 'verifying') {
        const result = await this.runEffect(order, attempt, issue, 'verify')
        if (result?.state !== 'succeeded') return
        const destinationSha = result.observedDestinationSha
        const testedIntegrationSha = result.testedIntegrationSha
        const landedRefSha = result.landedRefSha
        if (
          !destinationSha ||
          !testedIntegrationSha ||
          !landedRefSha ||
          result.validationProfileId !==
            (order.validationProfile?.id ?? policy.validationProfileId) ||
          result.validationResult !== 'passed'
        ) {
          await this.hold(
            this.deps.ledger,
            order,
            attempt,
            'destination-mismatch',
            'Destination proof is incomplete',
            result.summary,
            result.artifactRefs,
            await this.effectCommit(order, attempt, 'verify', result),
          )
          return
        }
        const finishedAt = this.now()
        const leaderResultCommitSha =
          result.trainProofs?.find((proof) => proof.orderId === order.id)?.resultCommitSha ??
          landedRefSha
        const receipt: DeliveryReceipt = {
          id: asDeliveryReceiptId(`receipt_${order.id}`),
          orderId: order.id,
          approvedBaseSha: order.approvedBaseSha,
          approvedHeadSha: order.approvedHeadSha,
          resultCommitSha: leaderResultCommitSha,
          testedIntegrationSha,
          landedRefSha,
          destinationSha,
          validationProfileId: result.validationProfileId,
          validationResult: 'passed',
          destination: order.destination,
          completedAt: finishedAt,
        }
        const coveredSettlements = (
          await Promise.all(
            coveredPrefix.map(async (covered) => {
              const live = await this.deps.repository.getOrder(covered.id)
              const proof = result.trainProofs?.find(
                (candidate) => candidate.orderId === covered.id,
              )
              if (
                !live ||
                live.state !== 'preflight' ||
                !proof ||
                proof.sourceApprovedSha !== live.approvedHeadSha ||
                !proof.resultCommitSha ||
                !proof.testedIntegrationSha ||
                !proof.landedRefSha ||
                !proof.providerLandedRefSha ||
                !proof.destinationSha
              ) {
                return []
              }
              const coveredReceipt: DeliveryReceipt = {
                id: asDeliveryReceiptId(`receipt_${live.id}`),
                orderId: live.id,
                approvedBaseSha: live.approvedBaseSha,
                approvedHeadSha: live.approvedHeadSha,
                resultCommitSha: proof.resultCommitSha,
                testedIntegrationSha,
                landedRefSha,
                destinationSha,
                validationProfileId: result.validationProfileId!,
                validationResult: 'passed',
                destination: live.destination,
                completedAt: finishedAt,
              }
              return [{ order: live, receipt: coveredReceipt }]
            }),
          )
        ).flat()
        if (coveredSettlements.length !== coveredPrefix.length) {
          await this.hold(
            this.deps.ledger,
            order,
            attempt,
            'approval-stale',
            'Train membership changed before settlement',
            'The verified train proof no longer covers every claimed immutable prefix member.',
            result.artifactRefs,
            await this.effectCommit(order, attempt, 'verify', result),
          )
          return
        }
        const landingTrain = await this.deps.repository.trainManifestForAttempt(attempt.id)
        const recoveryRevision = await this.deps.repository.recoveryRevision()
        const descendantInvalidations = await this.planStaleDescendants(
          [order, ...coveredSettlements.map((covered) => covered.order)],
          destinationSha,
        )
        this.deps.beforeCompletionCommit?.(receipt)
        for (const covered of coveredSettlements) {
          this.deps.beforeCompletionCommit?.(covered.receipt)
        }
        try {
          await this.commitMany(
            this.deps.ledger,
            [
              {
                order: order,
                mutation: {
                  expectedStage: 'shipping' as const,
                  nextStage: 'done' as const,
                  needsHuman: false,
                  event: {
                    kind: 'issue.shipped',
                    payload: { orderId: order.id, receiptId: receipt.id },
                  },
                },
              },
              ...coveredSettlements.map((covered) => ({
                order: covered.order,
                mutation: {
                  expectedStage: 'shipping' as const,
                  nextStage: 'done' as const,
                  needsHuman: false,
                  event: {
                    kind: 'issue.shipped',
                    payload: {
                      orderId: covered.order.id,
                      receiptId: covered.receipt.id,
                      coveredBy: order.id,
                    },
                  },
                },
              })),
              ...descendantInvalidations.map(({ order: descendant, hold, invalidatedBy }) => ({
                order: descendant,
                mutation: {
                  expectedStage: 'shipping' as const,
                  needsHuman: true,
                  event: {
                    kind: 'issue.ship_hold_raised' as const,
                    payload: {
                      orderId: descendant.id,
                      holdId: hold.id,
                      generation: hold.generation,
                      reasonCode: hold.reasonCode,
                      actions: hold.actions,
                      invalidatedBy,
                    },
                  },
                },
              })),
            ],
            async (scope) => {
              await this.deps.repository.completeVerifiedTrain(scope, {
                expectedRecoveryRevision: recoveryRevision,
                leader: {
                  orderId: order.id,
                  expectedState: 'verifying',
                  attemptId: attempt.id,
                  generation: attempt.leaseGeneration,
                  ...(await this.effectCommit(order, attempt, 'verify', result)),
                  outcome: {
                    kind: 'verified',
                    receipt,
                    attemptFinishedAt: finishedAt,
                  },
                },
                covered: coveredSettlements.map((covered) => ({
                  receipt: covered.receipt,
                  coveringOrderId: order.id,
                  effectEnvelopeKey: `${result.jobId}:${result.requestDigest}`,
                })),
                invalidations: descendantInvalidations.map(({ hold }) => hold),
                ...(landingTrain
                  ? {
                      release: {
                        trainId: landingTrain.id,
                        releasedAt: finishedAt,
                        reason: 'landed',
                      },
                    }
                  : {}),
              })
              await this.audit('shipping.order_shipped', order.issueId, {
                orderId: order.id,
                receiptId: receipt.id,
              })
              for (const covered of coveredSettlements) {
                await this.audit('shipping.order_shipped', covered.order.issueId, {
                  orderId: covered.order.id,
                  receiptId: covered.receipt.id,
                  coveredBy: order.id,
                })
              }
            },
          )
        } catch (error) {
          if (this.isEffectCustodyRefusal(error)) return
          throw error
        }
        await this.acknowledgeEffect(order, attempt, issue, 'verify')
        this.leases.delete(order.id)
        for (const covered of coveredSettlements) {
          this.leases.delete(covered.order.id)
        }
      }
    } catch (error) {
      ended = 'threw'
      throw error
    } finally {
      for (const id of custodyIds) this.inFlight.delete(id)
      // The next order of the same destination is free now, and `inFlight` just
      // changed, which no saved row says. A run that failed is tried again later,
      // not at once, so a failing order cannot spin.
      if (ended === 'ran') this.requestPass('run ended')
      else if (ended === 'threw') this.retryLater()
    }
  }

  async cancel(writer: ShippingWriter, input: CancelShipOrderInput): Promise<ShipOrder> {
    const { order, issue } = await this.authorizedOrder(
      input.orderId,
      input.principal,
      'cancel',
      input.overrideScope,
    )
    if (order.state === 'held') {
      const hold = await this.deps.repository.openHoldForOrder(order.id)
      if (!hold) throw new Error(`held shipping order ${order.id} has no open hold`)
      return (
        await this.resolveHold(writer, {
          orderId: order.id,
          action: 'return-to-issue',
          expectedGeneration: hold.generation,
          principal: input.principal,
          overrideScope: input.overrideScope,
        })
      ).order
    }
    if (!['queued', 'preflight', 'composing', 'validating', 'repairing'].includes(order.state)) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: `shipping order ${order.id} can no longer be safely cancelled`,
      })
    }
    const activeTrain = await this.deps.repository.activeTrainForOrder(order.id)
    const activeLeader = activeTrain
      ? await this.requiredOrder(activeTrain.leaderOrderId)
      : undefined
    if (
      activeLeader &&
      !['preflight', 'composing', 'validating', 'repairing'].includes(activeLeader.state)
    ) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: `shipping train ${activeTrain!.id} crossed its reversible cancellation boundary`,
      })
    }
    const latestAttempt = await this.latestAttempt(order)
    const attempt = latestAttempt?.finishedAt ? null : latestAttempt
    if (attempt) {
      const intentMember = activeTrain?.members.find(
        (member) => member.orderId === activeTrain.leaderOrderId,
      )
      const intentOrder = intentMember ? await this.requiredOrder(intentMember.orderId) : order
      const intentAttempt = intentMember
        ? await this.deps.repository.getAttempt(intentMember.attemptId)
        : attempt
      if (!intentAttempt || intentAttempt.finishedAt) {
        throw new Error(`shipping cancellation has no live leader custody`)
      }
      const intentKey = `cancel:${intentAttempt.leaseGeneration}`
      const intentStartedAt = this.now()
      const summary = cancellationSummary(order.id, activeTrain?.id)
      // The cancel intent is a ship row write: in a commit on the command's writer (ADR 12 D9).
      await writer.commit({
        write: async (scope) =>
          await this.deps.repository.requestCancellation(scope, {
            orderId: intentOrder.id,
            expectedState: intentOrder.state,
            attemptId: intentAttempt.id,
            generation: intentAttempt.leaseGeneration,
            planned: {
              ...this.step(
                intentOrder,
                intentAttempt,
                intentKey,
                'cancel',
                'planned',
                intentStartedAt,
              ),
              summary,
            },
            running: {
              ...this.step(
                intentOrder,
                intentAttempt,
                intentKey,
                'cancel',
                'running',
                intentStartedAt,
              ),
              summary,
            },
          }),
      })
      await this.settleCancellation(
        writer,
        intentOrder,
        intentAttempt,
        intentOrder.id === order.id ? issue : await this.deps.issues.get(intentOrder.issueId),
      )
      return await this.requiredOrder(order.id)
    }
    const at = this.now()
    const cancellationMembers = activeTrain
      ? await Promise.all(
          activeTrain.members.map(async (member) => await this.requiredOrder(member.orderId)),
        )
      : [order]
    const result = await (
      await this.commitMany(
        writer,
        cancellationMembers.map((member) => ({
          order: member,
          mutation:
            member.id === order.id
              ? {
                  expectedStage: 'shipping' as const,
                  nextStage: 'review' as const,
                  needsHuman: false,
                  event: {
                    kind: 'issue.shipping_cancelled',
                    payload: { orderId: order.id },
                  },
                }
              : {
                  expectedStage: 'shipping' as const,
                  needsHuman: member.state !== 'preflight',
                  event: async () => {
                    const sibling = await this.requiredOrder(member.id)
                    const hold = await this.deps.repository.openHoldForOrder(member.id)
                    return hold
                      ? {
                          kind: 'issue.ship_hold_raised',
                          payload: {
                            orderId: member.id,
                            holdId: hold.id,
                            generation: hold.generation,
                            reasonCode: hold.reasonCode,
                            actions: hold.actions,
                          },
                        }
                      : {
                          kind: 'issue.shipping_train_reset',
                          payload: { orderId: sibling.id, cancelledPeer: order.id },
                        }
                  },
                },
        })),
        async (scope) => {
          return await this.deps.repository.cancelAttemptAndOrder(
            scope,
            order.id,
            order.state as Extract<
              ShipOrderState,
              'queued' | 'preflight' | 'composing' | 'validating' | 'repairing'
            >,
            at,
          )
        },
      )
    ).result
    this.leases.delete(order.id)
    return result
  }

  private async settleCancellation(
    writer: ShippingWriter,
    order: ShipOrder,
    attempt: ShipAttempt,
    issue: IssueReport,
  ): Promise<ShipOrder> {
    const intentKey = `cancel:${attempt.leaseGeneration}`
    const intent = await this.deps.repository.latestStepForEffect(attempt.id, intentKey)
    if (!intent || (intent.state !== 'planned' && intent.state !== 'running')) {
      throw new Error(`ship order ${order.id} has no unsettled durable cancellation intent`)
    }
    const targetOrder = await this.requiredOrder(cancellationTarget(intent.summary) ?? order.id)
    const terminalSteps: ShipStep[] = []
    let daemonAcknowledgement: ShippingDaemonAcknowledgement | undefined
    const train = await this.deps.repository.activeTrainForOrder(order.id)
    const trainLeader = train
      ? train.members.find((member) => member.orderId === train.leaderOrderId)
      : undefined
    const executionOrder = trainLeader ? await this.requiredOrder(trainLeader.orderId) : order
    const executionAttempt = trainLeader
      ? await this.deps.repository.getAttempt(trainLeader.attemptId)
      : attempt
    if (trainLeader && (!executionAttempt || executionAttempt.finishedAt)) {
      throw new Error(`ship train ${train!.id} has no live leader cancellation custody`)
    }
    const effectAttempt = executionAttempt ?? attempt
    const executionIssue =
      executionOrder.id === order.id ? issue : await this.deps.issues.get(executionOrder.issueId)
    const operation = this.operationFor(executionOrder.state)
    if (operation) {
      try {
        await this.deps.authorization.reauthorize({
          order: executionOrder,
          issue: executionIssue,
          machineId: effectAttempt.machineId,
          effect: 'cancel',
        })
      } catch (error) {
        const summary = describeError(error)
        await this.hold(
          writer,
          order,
          attempt,
          'policy-refused',
          'Shipping cancellation authorization changed',
          summary,
          [],
          undefined,
          await this.cancellationFailure(
            order,
            attempt,
            intentKey,
            'authorization-refused',
            summary,
          ),
        )
        return await this.requiredOrder(order.id)
      }
      let result: ShippingJobResult
      try {
        const request = await this.jobInput(
          executionOrder,
          effectAttempt,
          executionIssue,
          operation,
          'cancel',
        )
        result = await this.deps.daemon.shippingJob(request, effectAttempt.machineId)
        await this.assertJobResultFence(executionOrder, effectAttempt, operation, result)
        daemonAcknowledgement = { ...request, action: 'acknowledge' }
      } catch (error) {
        const summary = describeError(error)
        await this.hold(
          writer,
          order,
          attempt,
          'machine-unavailable',
          'Shipping cancellation could not be dispatched',
          summary,
          [],
          undefined,
          await this.cancellationFailure(order, attempt, intentKey, 'cancel-error', summary),
        )
        return await this.requiredOrder(order.id)
      }
      if (result.state !== 'cancelled' && result.state !== 'succeeded') {
        await this.hold(
          writer,
          order,
          attempt,
          'machine-unavailable',
          'Shipping cancellation could not be settled',
          result.summary,
          result.artifactRefs,
          undefined,
          await this.cancellationFailure(
            order,
            attempt,
            intentKey,
            result.classification,
            result.summary,
          ),
        )
        return await this.requiredOrder(order.id)
      }
      const effectKey = await this.effectKeyFor(effectAttempt, operation)
      const latest = await this.deps.repository.latestStepForEffect(effectAttempt.id, effectKey)
      if (latest && !terminalStep(latest)) {
        const finishedAt = result.finishedAt ?? this.now()
        terminalSteps.push({
          ...this.step(
            executionOrder,
            effectAttempt,
            effectKey,
            operation,
            'cancelled',
            latest.startedAt ?? finishedAt,
          ),
          outcome: result.classification,
          summary: result.summary,
          finishedAt,
          ...(result.artifactRefs[0] ? { artifactRef: result.artifactRefs[0] } : {}),
        })
      }
    }
    const liveIntent = await this.deps.repository.latestStepForEffect(attempt.id, intentKey)
    if (!liveIntent || (liveIntent.state !== 'planned' && liveIntent.state !== 'running')) {
      throw new Error(`ship order ${order.id} lost durable cancellation intent`)
    }
    const at = this.now()
    terminalSteps.push({
      ...this.step(order, attempt, intentKey, 'cancel', 'succeeded', liveIntent.startedAt ?? at),
      outcome: 'cancelled',
      summary: 'shipping cancellation settled before custody release',
      finishedAt: at,
    })
    const cancellationMembers = train
      ? await Promise.all(
          train.members.map(async (member) => await this.requiredOrder(member.orderId)),
        )
      : [targetOrder]
    const result = await (
      await this.commitMany(
        writer,
        cancellationMembers.map((member) => ({
          order: member,
          mutation:
            member.id === targetOrder.id
              ? {
                  expectedStage: 'shipping' as const,
                  nextStage: 'review' as const,
                  needsHuman: false,
                  event: { kind: 'issue.shipping_cancelled', payload: { orderId: targetOrder.id } },
                }
              : {
                  expectedStage: 'shipping' as const,
                  needsHuman: member.state !== 'preflight',
                  event: async () => {
                    const hold = await this.deps.repository.openHoldForOrder(member.id)
                    return hold
                      ? {
                          kind: 'issue.ship_hold_raised',
                          payload: {
                            orderId: member.id,
                            holdId: hold.id,
                            generation: hold.generation,
                            reasonCode: hold.reasonCode,
                            actions: hold.actions,
                          },
                        }
                      : {
                          kind: 'issue.shipping_train_reset',
                          payload: { orderId: member.id, cancelledPeer: targetOrder.id },
                        }
                  },
                },
        })),
        async (scope) =>
          await this.deps.repository.cancelAttemptAndOrder(
            scope,
            targetOrder.id,
            targetOrder.state as Extract<
              ShipOrderState,
              'queued' | 'preflight' | 'composing' | 'validating' | 'repairing'
            >,
            at,
            {
              attemptId: attempt.id,
              generation: attempt.leaseGeneration,
              terminalSteps,
              daemonAcknowledgement: terminalSteps.some((step) => step.kind === operation)
                ? daemonAcknowledgement
                : undefined,
            },
          ),
      )
    ).result
    this.leases.delete(targetOrder.id)
    return result
  }

  async resolveHold(
    writer: ShippingWriter,
    input: ResolveShipHoldInput,
  ): Promise<ResolvedShipHold> {
    const { orderId, action, expectedGeneration } = input
    const { order, issue } = await this.authorizedOrder(
      orderId,
      input.principal,
      'resolve-hold',
      input.overrideScope === true,
    )
    const requestedBy = this.deps.authorization.attribution(input.principal)
    if (order.state !== 'held')
      throw new TRPCError({ code: 'CONFLICT', message: `shipping order ${order.id} is not held` })
    const nextState =
      action === 'return-to-issue' ? 'cancelled' : action === 'open-repair' ? 'repairing' : 'queued'
    const admissionRevision =
      nextState === 'queued' ? await this.deps.repository.recoveryRevision() : undefined
    const stalePredecessor =
      nextState === 'queued' ? await this.staleAdmissionPredecessor(order, issue) : undefined
    const at = this.now()
    const hold = await this.deps.repository.openHoldForOrder(order.id)
    if (!hold || hold.generation !== expectedGeneration) {
      throw new Error(
        `ship hold ${order.id} generation fence failed: expected ${expectedGeneration}`,
      )
    }
    let openedRepair:
      | {
          candidate: StoredShippingRepairCandidate
          decision: Extract<ShippingRepairDecision, { kind: 'patched' }>
        }
      | undefined
    if (action === 'open-repair') {
      const repair = this.deps.repair
      const attempt = await this.deps.repository.latestAttemptForOrder(order.id)
      const marker = attempt
        ? (await this.deps.repository.stepsForAttempt(attempt.id))
            .map((step) => parseRepairMarker(step.summary))
            .findLast((candidate) => candidate !== null)
        : null
      if (!repair || !attempt || attempt.finishedAt || !marker) {
        throw new Error(`ship hold ${hold.id} has no live repair context`)
      }
      const context = marker.context
      if (
        context.order.id !== order.id ||
        context.attempt.id !== attempt.id ||
        context.attempt.leaseGeneration !== attempt.leaseGeneration ||
        context.custody.attemptId !== attempt.id ||
        context.custody.generation !== attempt.leaseGeneration
      ) {
        throw new Error(`ship hold ${hold.id} repair context custody changed`)
      }
      // The hold's own command asked: the repair writes as that command (POD-6606).
      const decision = await repair.consider(context, writer)
      if (decision.kind !== 'patched') {
        throw new Error(`ship hold ${hold.id} did not produce an immutable repair candidate`)
      }
      openedRepair = {
        candidate: await this.durableRepairCandidate(order, attempt, context, decision, at),
        decision,
      }
    }
    const result = (
      await this.deps.issues.shippingCommit(
        writer,
        order.issueId,
        {
          expectedStage: 'shipping',
          ...(nextState === 'cancelled' ? { nextStage: 'review' as const } : {}),
          needsHuman: false,
          event: {
            kind: 'issue.ship_hold_resolved',
            payload: {
              orderId: order.id,
              action,
              generation: expectedGeneration,
            },
          },
        },
        async (scope) => {
          if (admissionRevision !== undefined) {
            await this.deps.repository.assertRecoveryRevision(scope, admissionRevision)
          }
          await this.deps.repository.resolveHold(
            scope,
            order.id,
            expectedGeneration,
            action,
            nextState,
            at,
            openedRepair?.candidate,
          )
          if (stalePredecessor) {
            await this.deps.repository.queueAdmissionInvalidation(
              scope,
              order.id,
              stalePredecessor.order.id,
              stalePredecessor.destinationSha,
              `hold:${expectedGeneration}`,
            )
          }
          await this.audit('shipping.hold_resolved', order.issueId, {
            orderId: order.id,
            action,
            generation: expectedGeneration,
            principalKind: input.principal.kind,
            requestedBy,
          })
          return await this.requiredOrder(order.id)
        },
      )
    ).result
    if (openedRepair && this.deps.repair) {
      await this.acknowledgeRepair({
        resultToken: openedRepair.decision.resultToken,
        orderId: order.id,
        attemptId: openedRepair.candidate.attemptId,
        generation: openedRepair.candidate.generation,
        contextDigest: openedRepair.candidate.contextDigest,
        candidate: {
          repairRef: openedRepair.candidate.repairRef,
          candidateHeadSha: openedRepair.candidate.candidateHeadSha,
        },
      })
    }
    return { order: result, projection: await this.requiredProjection(result.id) }
  }

  /** Resolve order -> delivery root and authorize before reporting whether the
   * immutable proof exists, so an opaque order id cannot become an issue oracle. */
  async deliveryReceipt(input: DeliveryReceiptDetailInput): Promise<DeliveryReceipt | null> {
    await this.authorizedOrder(input.orderId, input.principal, 'read-receipt', false)
    return await this.deps.repository.receiptForOrder(input.orderId)
  }

  dispose(): void {
    this.disposed = true
    this.triggersOn = false
    this.offOrdersChanged?.()
    this.offOrdersChanged = undefined
    if (this.leaseDeadline !== undefined) clearTimeout(this.leaseDeadline)
    this.leaseDeadline = undefined
    for (const lease of this.activeResourceLeases) {
      lease.lost = true
      if (lease.timer) clearInterval(lease.timer)
    }
    this.activeResourceLeases.clear()
  }

  private async claimableExactPrefix(train: ShippingTrain): Promise<boolean> {
    const tail = train.orders.at(-1)
    if (!tail || !(await this.trainPrefixStillExact(train.orders.slice(0, -1), tail))) return false
    try {
      const tailMachine = await this.deps.machineFor(await this.deps.issues.get(tail.issueId))
      if (
        train.orders.length > 1 &&
        (!this.deps.machineCapabilities ||
          !(await this.deps.machineCapabilities(tailMachine)).includes(SHIPPING_TRAIN_CAPABILITY))
      ) {
        return false
      }
      for (const order of train.orders) {
        const issue = await this.deps.issues.get(order.issueId)
        if ((await this.deps.machineFor(issue)) !== tailMachine) return false
        await this.deps.authorization.reauthorize({
          order,
          issue,
          machineId: tailMachine,
          effect: 'preflight',
        })
      }
      if (this.deps.issues.takeBranchCustody) {
        for (const order of train.orders) {
          const custody = await this.deps.issues.takeBranchCustody(
            await this.deps.issues.get(order.issueId),
          )
          if (!custody.ok) return false
        }
      }
      return true
    } catch (error) {
      await this.audit('shipping.train_prefix_skipped', tail.issueId, {
        trainId: train.id,
        error: describeError(error),
      })
      return false
    }
  }

  private async claimDurableTrain(train: ShippingTrain): Promise<void> {
    const startedAt = this.now()
    // Pinned BEFORE the write, checked after it — see {@link LeaseProjection}.
    const pinned = this.leases.pin(train.orders.map((order) => order.id))
    const result = (
      await this.deps.ledger.commit({
        write: async (scope) => {
          const claimed = await this.deps.repository.claimTrain(scope, {
            leaderOrderId: train.orders.at(-1)!.id,
            startedAt,
            members: train.orders.map((order) => {
              return {
                orderId: order.id,
              }
            }),
          })
          await this.audit('shipping.train_claimed', train.orders.at(-1)!.issueId, {
            trainId: claimed.manifest.id,
            members: claimed.manifest.members.map((member) => ({
              orderId: member.orderId,
              attemptId: member.attemptId,
              generation: member.generation,
            })),
          })
          return claimed
        },
      })
    ).result
    const expiresAt = Date.now() + LEASE_MS
    const refused = new Set(
      this.leases.installIfUnchanged(
        pinned,
        result.claimed.map(({ order, attempt }) => ({
          orderId: order.id,
          lease: { attemptId: attempt.id, generation: attempt.leaseGeneration, expiresAt },
        })),
      ),
    )
    for (const { order, attempt } of result.claimed) {
      if (!refused.has(order.id)) continue
      await this.audit('shipping.lease_install_refused', order.issueId, {
        orderId: order.id,
        attemptId: attempt.id,
        generation: attempt.leaseGeneration,
        reason: 'the order lease moved while the train claim was committing',
      })
    }
  }

  private async reauthorizePrefix(
    prefix: readonly ShipOrder[],
    machineId: MachineId,
    effect: Parameters<ShippingAuthorizationPort['reauthorize']>[0]['effect'],
  ): Promise<string | null> {
    try {
      for (const order of prefix) {
        await this.deps.authorization.reauthorize({
          order,
          issue: await this.deps.issues.get(order.issueId),
          machineId,
          effect,
        })
      }
      return null
    } catch (error) {
      return describeError(error)
    }
  }

  private async trainPrefixStillExact(
    prefix: readonly ShipOrder[],
    tail: ShipOrder,
  ): Promise<boolean> {
    const tailPolicy = await this.deps.policy.resolve(await this.deps.issues.get(tail.issueId))
    if (!tail.validationProfile || !tail.validationProfileDigest) return false
    for (const member of prefix) {
      const live = await this.deps.repository.getOrder(member.id)
      if (!live || (live.state !== 'queued' && live.state !== 'preflight')) return false
      if (
        !member.validationProfile ||
        member.validationProfileDigest !== tail.validationProfileDigest
      ) {
        return false
      }
      if (shippingCompatibilityKey(member) !== shippingCompatibilityKey(tail)) {
        return false
      }
      const issue = await this.deps.issues.get(member.issueId)
      const policy = await this.deps.policy.resolve(issue)
      if (
        policy.id !== member.policyId ||
        policy.validationProfileId !== tailPolicy.validationProfileId
      ) {
        return false
      }
      if ((await this.deps.resolveBranchTip(issue)) !== member.approvedHeadSha) return false
      if (!(await this.deps.isAncestor(issue, member.approvedHeadSha, tail.approvedHeadSha))) {
        return false
      }
    }
    return true
  }

  private async coveredDependencies(covering: ShipOrder): Promise<ShipOrder[]> {
    // Walked a level at a time, each level's dependencies read by id (POD-6172),
    // never the whole order history.
    const covered = new Map<ShipOrderId, ShipOrder>()
    let frontier: readonly ShipOrder[] = [covering]
    while (frontier.length > 0) {
      const named = [...new Set(frontier.flatMap((order) => order.deliveryDependsOn))].filter(
        (id) => !covered.has(id),
      )
      const next: ShipOrder[] = []
      for (const dependency of await this.deps.repository.ordersByIds(named)) {
        if (
          covered.has(dependency.id) ||
          dependency.repoId !== covering.repoId ||
          dependency.destination !== covering.destination ||
          dependency.targetBranch !== covering.targetBranch ||
          dependency.policyId !== covering.policyId
        ) {
          continue
        }
        covered.set(dependency.id, dependency)
        next.push(dependency)
      }
      frontier = next
    }
    return [...covered.values()].sort(
      (left, right) =>
        left.requestedAt.localeCompare(right.requestedAt) || left.id.localeCompare(right.id),
    )
  }

  private async settleCoveredPrefix(
    covering: ShipOrder,
    coveringReceipt: DeliveryReceipt,
    prefix: readonly ShipOrder[],
    trainProofs: NonNullable<ShippingJobResult['trainProofs']>,
    effectEnvelopeKey: string,
  ): Promise<void> {
    const settlements: { order: ShipOrder; receipt: DeliveryReceipt }[] = []
    for (const frozen of prefix) {
      const order = await this.deps.repository.getOrder(frozen.id)
      if (!order || order.state === 'shipped') continue
      if (order.state !== 'preflight') continue
      const proof = trainProofs.find((candidate) => candidate.orderId === order.id)
      if (
        !proof ||
        proof.sourceApprovedSha !== order.approvedHeadSha ||
        !proof.resultCommitSha ||
        !proof.testedIntegrationSha ||
        !proof.landedRefSha ||
        !proof.providerLandedRefSha ||
        !proof.destinationSha
      ) {
        continue
      }
      const completedAt = this.now()
      const receipt: DeliveryReceipt = {
        id: asDeliveryReceiptId(`receipt_${order.id}`),
        orderId: order.id,
        approvedBaseSha: order.approvedBaseSha,
        approvedHeadSha: order.approvedHeadSha,
        resultCommitSha: proof.resultCommitSha,
        testedIntegrationSha: coveringReceipt.testedIntegrationSha,
        landedRefSha: coveringReceipt.landedRefSha,
        destinationSha: coveringReceipt.destinationSha,
        validationProfileId: coveringReceipt.validationProfileId,
        validationResult: 'passed',
        destination: order.destination,
        completedAt,
      }
      this.deps.beforeCompletionCommit?.(receipt)
      settlements.push({ order, receipt })
    }
    if (settlements.length === 0) return
    await this.commitMany(
      this.deps.ledger,
      settlements.map(({ order, receipt }) => ({
        order: order,
        mutation: {
          expectedStage: 'shipping' as const,
          nextStage: 'done' as const,
          needsHuman: false,
          event: {
            kind: 'issue.shipped',
            payload: { orderId: order.id, receiptId: receipt.id, coveredBy: covering.id },
          },
        },
      })),
      async (scope) => {
        for (const { order, receipt } of settlements) {
          await this.deps.repository.completeCoveredOrder(
            scope,
            receipt,
            covering.id,
            effectEnvelopeKey,
          )
          await this.audit('shipping.order_shipped', order.issueId, {
            orderId: order.id,
            receiptId: receipt.id,
            coveredBy: covering.id,
          })
        }
      },
    )
    for (const { order, receipt } of settlements) {
      await this.invalidateStaleDescendants(
        order,
        coveringReceipt.destinationSha,
        `descendants:${receipt.id}`,
      )
    }
  }

  private async recoverCoveredPrefixes(): Promise<void> {
    // Only an open train whose leader already shipped can still need its
    // covered prefix settled, so each pass reads those trains alone, never the
    // shipped history (POD-6207). Normally there are none.
    for (const leaderOrderId of await this.deps.repository.shippedLeadersOfOpenTrains()) {
      const covering = await this.deps.repository.getOrder(leaderOrderId)
      if (covering?.state !== 'shipped') continue
      const receipt = await this.deps.repository.receiptForOrder(covering.id)
      const attempt = await this.deps.repository.latestAttemptForOrder(covering.id)
      if (!receipt || !attempt) continue
      const manifest = await this.deps.repository.trainManifestForAttempt(attempt.id)
      if (!manifest || manifest.leaderOrderId !== covering.id) continue
      const verifyStep = (await this.deps.repository.stepsForAttempt(attempt.id)).findLast(
        (step) => step.kind === 'verify' && step.summary.startsWith(TRAIN_PROOF_MARKER),
      )
      // The landing recorded the verified train proof under the verify
      // request's job id, which names the train subset, and its digest.
      const verify = await this.jobInput(
        covering,
        attempt,
        await this.deps.issues.get(covering.issueId),
        'verify',
        'status',
      )
      const trainProofs = verifyStep
        ? (JSON.parse(verifyStep.summary.slice(TRAIN_PROOF_MARKER.length)) as NonNullable<
            ShippingJobResult['trainProofs']
          >)
        : []
      await this.settleCoveredPrefix(
        covering,
        receipt,
        await Promise.all(
          manifest.members
            .filter((member) => member.orderId !== covering.id)
            .map(async (member) => await this.requiredOrder(member.orderId)),
        ),
        trainProofs,
        `${verify.jobId}:${verify.requestDigest}`,
      )
      await this.commitMany(
        this.deps.ledger,
        manifest.members.map((member) => ({
          order: { id: member.orderId, issueId: member.issueId },
          mutation: {
            expectedStage: ['shipping', 'done'] as const,
          },
        })),
        async (scope) =>
          await this.deps.repository.releaseTrain(
            scope,
            manifest.id,
            receipt.completedAt,
            'landed',
          ),
      )
    }
  }

  private async planStaleDescendants(
    landedOrders: readonly ShipOrder[],
    destinationSha: string,
  ): Promise<{ order: ShipOrder; hold: ShipHold; invalidatedBy: ShipOrderId }[]> {
    const invalidating = new Set<ShipOrderId>(landedOrders.map((order) => order.id))
    const invalidatedBy = landedOrders.at(-1)?.id
    if (!invalidatedBy) return []
    // Only a queued order is ever invalidated (the state check below), so only
    // the active orders are read, never the shipped history (POD-6172).
    const remaining = (await this.deps.repository.activeOrders()).filter(
      (order) => order.state === 'queued',
    )
    const pending: { order: ShipOrder; hold: ShipHold; invalidatedBy: ShipOrderId }[] = []
    let advanced = true
    while (advanced) {
      advanced = false
      for (const order of remaining) {
        const issue = await this.deps.issues.get(order.issueId)
        let causallyDepends = order.deliveryDependsOn.some((id) => invalidating.has(id))
        if (!causallyDepends && landedOrders.some((landed) => order.repoId === landed.repoId)) {
          for (const id of invalidating) {
            const predecessor = await this.deps.repository.getOrder(id)
            if (
              predecessor &&
              (await this.deps.isAncestor(
                issue,
                predecessor.approvedHeadSha,
                order.approvedHeadSha,
              ))
            ) {
              causallyDepends = true
              break
            }
          }
        }
        if (order.state !== 'queued' || invalidating.has(order.id) || !causallyDepends) {
          continue
        }
        if (
          order.approvedBaseSha === destinationSha ||
          (await this.deps.isAncestor(issue, destinationSha, order.approvedBaseSha))
        ) {
          continue
        }
        const generation = (await this.deps.repository.highestHoldGeneration(order.id)) + 1
        const raisedAt = this.now()
        const hold: ShipHold = {
          id: asShipHoldId(`hold:${order.id}:${generation}`),
          orderId: order.id,
          generation,
          reasonCode: 'approval-stale',
          headline: 'A stack dependency landed',
          detail:
            'The approved descendant was based on an older destination. Return it to review so it can be recomposed against the landed prefix.',
          evidenceRefs: [],
          actions: ['return-to-issue'],
          raisedAt,
        }
        pending.push({ order, hold, invalidatedBy })
        invalidating.add(order.id)
        advanced = true
      }
    }
    return pending
  }

  private async invalidateStaleDescendants(
    landed: ShipOrder,
    destinationSha: string,
    recoveryKey?: string,
  ): Promise<void> {
    const recoveryRevision = await this.deps.repository.recoveryRevision()
    const pending = await this.planStaleDescendants([landed], destinationSha)
    if (pending.length === 0) {
      if (recoveryKey) await this.finishRecoveryWork(recoveryKey, recoveryRevision)
      return
    }
    await this.commitMany(
      this.deps.ledger,
      pending.map(({ order, hold, invalidatedBy }) => ({
        order: order,
        mutation: {
          expectedStage: 'shipping' as const,
          needsHuman: true,
          event: {
            kind: 'issue.ship_hold_raised',
            payload: {
              orderId: order.id,
              holdId: hold.id,
              generation: hold.generation,
              reasonCode: hold.reasonCode,
              actions: hold.actions,
              invalidatedBy,
            },
          },
        },
      })),
      async (scope) => {
        await this.deps.repository.assertRecoveryRevision(scope, recoveryRevision)
        for (const { hold } of pending) await this.deps.repository.raiseHold(scope, hold)
        if (recoveryKey && (await this.deps.repository.recoveryRevision()) === recoveryRevision) {
          await this.deps.repository.completeRecoveryWork(scope, recoveryKey)
        }
      },
    )
  }

  private async recoverDescendantInvalidations(): Promise<void> {
    await this.visitRecoveryWork('descendants', async (work) => {
      const landed = await this.requiredOrder(work.orderId)
      const { destinationSha } = JSON.parse(work.payload) as { destinationSha: string }
      await this.invalidateStaleDescendants(landed, destinationSha, work.key)
    })
  }

  /** Resolve late native-stack admissions at the write boundary. Only a stale
   * predecessor creates debt; boot never searches delivered history for one. */
  private async staleAdmissionPredecessor(
    order: ShipOrder,
    issue: IssueReport,
  ): Promise<{ order: ShipOrder; destinationSha: string } | undefined> {
    const stale = async (predecessor: ShipOrder, destinationSha: string) =>
      order.approvedBaseSha !== destinationSha &&
      !(await this.deps.isAncestor(issue, destinationSha, order.approvedBaseSha)) &&
      (order.deliveryDependsOn.includes(predecessor.id) ||
        (await this.deps.isAncestor(issue, predecessor.approvedHeadSha, order.approvedHeadSha)))

    for (const predecessor of await this.deps.repository.ordersByIds(order.deliveryDependsOn)) {
      if (predecessor.state !== 'shipped') continue
      const receipt = await this.deps.repository.receiptForOrder(predecessor.id)
      if (receipt && (await stale(predecessor, receipt.destinationSha))) {
        return { order: predecessor, destinationSha: receipt.destinationSha }
      }
    }
    const containedDestinations = new Set<string>()
    const containedSpellings = new Map<string, Pick<ShipOrder, 'destination' | 'targetBranch'>>()
    const remember = (destination: string, targetBranch: string) => {
      for (const spelling of rawShippingDestinations(destination)) {
        if (canonicalShippingDestination(spelling, targetBranch) !== destination) continue
        containedSpellings.set(JSON.stringify([spelling, targetBranch]), {
          destination: spelling,
          targetBranch,
        })
      }
    }
    let before: Pick<ShipOrder, 'stateChangedAt' | 'id'> | undefined
    for (;;) {
      const page = await this.deps.repository.shippedPredecessors(order.repoId, before, [
        ...containedSpellings.values(),
      ])
      if (page.length === 0) return
      for (const predecessor of page) {
        const destination = canonicalShippingDestination(
          predecessor.order.destination,
          predecessor.order.targetBranch,
        )
        if (containedDestinations.has(destination)) {
          remember(destination, predecessor.order.targetBranch)
          continue
        }
        if (
          order.approvedBaseSha === predecessor.destinationSha ||
          (await this.deps.isAncestor(issue, predecessor.destinationSha, order.approvedBaseSha))
        ) {
          // Every earlier receipt on this destination is an ancestor of this
          // one. Skip both daemon calls and later SQL pages for that history.
          containedDestinations.add(destination)
          remember(destination, predecessor.order.targetBranch)
        } else if (
          await this.deps.isAncestor(
            issue,
            predecessor.order.approvedHeadSha,
            order.approvedHeadSha,
          )
        ) {
          return predecessor
        }
      }
      before = page.at(-1)!.order
    }
  }

  private async assertAdmission(issue: IssueReport): Promise<void> {
    if (issue.parentId) {
      let root = await this.deps.issues.get(issue.parentId)
      while (root.parentId) root = await this.deps.issues.get(root.parentId)
      const issueRef = issue.displayRef ?? issue.id
      const rootRef = root.displayRef ?? root.id
      throw new ShippingAdmissionError(
        'nested-root',
        `${issueRef} is a sub-issue of delivery root ${rootRef} and cannot ship separately.\n` +
          `To nominate the approved root: podium issue ship ${rootRef} --outside-scope`,
        root.id,
      )
    }
    if (issue.stage !== 'review') {
      throw new ShippingAdmissionError('stage', 'shipping requires review stage')
    }
    if (issue.blocked) throw new ShippingAdmissionError('blocked', 'blocked issue cannot ship')
    if (!issue.repoId) {
      throw new ShippingAdmissionError(
        'missing-repository',
        'shipping requires stable repository identity',
      )
    }
    if (!issue.branch) {
      throw new ShippingAdmissionError('missing-branch', 'shipping requires an issue branch')
    }
  }

  /**
   * The scheduler's input: every ACTIVE order with its inferred native-stack
   * edges merged in, then every order an active one names that is not itself
   * active, read by id (POD-6172). The schedule asks nothing else of the
   * shipped and cancelled history, so it is never read: a lane's ranks and
   * blockers need only its queued members and the orders they name, and the
   * shipped or cancelled orders it leaves out are entries the tick never picks.
   */
  private async ordersWithNativeStackEdges(): Promise<ShipOrder[]> {
    const orders = await this.deps.repository.activeOrders()
    const queued = orders.filter((order) => order.state === 'queued')
    const inferred = new Map<ShipOrderId, ShipOrderId[]>()
    const discovered: { upper: ShipOrder; lowerOrderId: ShipOrderId; recordedAt: string }[] = []
    for (const upper of queued) {
      const issue = await this.deps.issues.get(upper.issueId)
      const ancestors: ShipOrder[] = []
      for (const lower of queued) {
        if (
          lower.id === upper.id ||
          shippingCompatibilityKey(lower) !== shippingCompatibilityKey(upper)
        ) {
          continue
        }
        if (await this.deps.isAncestor(issue, lower.approvedHeadSha, upper.approvedHeadSha)) {
          ancestors.push(lower)
        }
      }
      const nearest: ShipOrderId[] = []
      for (const candidate of ancestors) {
        let shadowed = false
        for (const other of ancestors) {
          if (candidate.id === other.id) continue
          if (await this.deps.isAncestor(issue, candidate.approvedHeadSha, other.approvedHeadSha)) {
            shadowed = true
            break
          }
        }
        if (!shadowed) nearest.push(candidate.id)
      }
      inferred.set(upper.id, nearest)
      for (const lowerOrderId of nearest) {
        if (!(await this.deps.repository.hasNativeStackEdge(upper.id, lowerOrderId))) {
          discovered.push({ upper, lowerOrderId, recordedAt: this.now() })
        }
      }
    }
    if (discovered.length > 0) {
      const affected = new Map<ShipOrderId, ShipOrder>()
      for (const edge of discovered) {
        for (const manifest of await this.deps.repository.activeTrainsForLane(edge.upper)) {
          for (const member of manifest.members) {
            affected.set(member.orderId, await this.requiredOrder(member.orderId))
          }
        }
      }
      const write = async (scope: WriteScope) => {
        for (const edge of discovered) {
          await this.deps.repository.recordNativeStackEdge(scope, {
            upperOrderId: edge.upper.id,
            lowerOrderId: edge.lowerOrderId,
            recordedAt: edge.recordedAt,
          })
        }
      }
      if (affected.size === 0) {
        await this.deps.ledger.commit({
          write,
        })
      } else {
        await this.commitMany(
          this.deps.ledger,
          [...affected.values()].map((member) => ({
            order: member,
            mutation: {
              expectedStage: 'shipping' as const,
              needsHuman: member.state !== 'preflight',
              event: async () => {
                const hold = await this.deps.repository.openHoldForOrder(member.id)
                return hold
                  ? {
                      kind: 'issue.ship_hold_raised',
                      payload: {
                        orderId: member.id,
                        holdId: hold.id,
                        generation: hold.generation,
                        reasonCode: hold.reasonCode,
                        actions: hold.actions,
                      },
                    }
                  : {
                      kind: 'issue.shipping_train_reset',
                      payload: { orderId: member.id, reason: 'native-stack-change' },
                    }
              },
            },
          })),
          write,
        )
      }
    }
    const active = (await this.deps.repository.activeOrders()).map((order) => {
      const edges = inferred.get(order.id)
      return edges?.length
        ? {
            ...order,
            deliveryDependsOn: [...new Set([...order.deliveryDependsOn, ...edges])].sort(),
          }
        : order
    })
    const activeIds = new Set(active.map((order) => order.id))
    const named = active
      .flatMap((order) => order.deliveryDependsOn)
      .filter((id) => !activeIds.has(id))
    const dependencies = (await this.deps.repository.ordersByIds(named)).filter(
      (order) => !activeIds.has(order.id),
    )
    return [...active, ...dependencies]
  }

  /** Freeze the nearest authorized native Git-stack predecessors as delivery
   * edges. Issue hierarchy remains untouched; explicit policy edges always win. */
  private async deliveryDependencies(
    issue: IssueReport,
    repoId: ShipOrder['repoId'],
    destination: string,
    targetBranch: string,
    approvedHeadSha: string,
    declared: readonly ShipOrderId[],
  ): Promise<ShipOrderId[]> {
    const candidates = (
      await this.deps.repository.activeOrdersOfLane(repoId, [destination])
    ).filter(
      (order) =>
        order.issueId !== issue.id &&
        order.repoId === repoId &&
        order.destination === destination &&
        order.targetBranch === targetBranch &&
        order.state !== 'cancelled' &&
        order.state !== 'shipped',
    )
    const ancestors: ShipOrder[] = []
    for (const candidate of candidates) {
      if (await this.deps.isAncestor(issue, candidate.approvedHeadSha, approvedHeadSha)) {
        ancestors.push(candidate)
      }
    }
    const nearest: ShipOrderId[] = []
    for (const candidate of ancestors) {
      let shadowed = false
      for (const other of ancestors) {
        if (candidate.id === other.id) continue
        if (await this.deps.isAncestor(issue, candidate.approvedHeadSha, other.approvedHeadSha)) {
          shadowed = true
          break
        }
      }
      if (!shadowed && candidate.state !== 'shipped') nearest.push(candidate.id)
    }
    return [...new Set([...declared, ...nearest])].sort()
  }

  private async claimAttempt(
    order: ShipOrder,
    previous: ShipAttempt | null,
  ): Promise<{ order: ShipOrder; attempt: ShipAttempt }> {
    const issue = await this.deps.issues.get(order.issueId)
    const startedAt = this.now()
    // Pinned BEFORE the write, checked after it — see {@link LeaseProjection}.
    const pinned = this.leases.pin([order.id])
    const acquired = (
      await this.deps.ledger.commit({
        write: async (scope) => {
          const acquired = await this.deps.repository.claimAttempt(scope, {
            orderId: order.id,
            expectedState: order.state as Exclude<ShipOrderState, 'held' | 'shipped' | 'cancelled'>,
            expectedAttemptId: previous?.id ?? null,
            expectedGeneration: previous?.leaseGeneration ?? 0,
            machineId: await this.deps.machineFor(issue),
            startedAt,
          })
          await this.audit('shipping.attempt_started', order.issueId, {
            orderId: order.id,
            attemptId: acquired.attempt.id,
            generation: acquired.attempt.leaseGeneration,
          })
          return acquired
        },
      })
    ).result
    const refused = this.leases.installIfUnchanged(pinned, [
      {
        orderId: order.id,
        lease: {
          attemptId: acquired.attempt.id,
          generation: acquired.attempt.leaseGeneration,
          expiresAt: Date.now() + LEASE_MS,
        },
      },
    ])
    if (refused.length > 0) {
      await this.audit('shipping.lease_install_refused', order.issueId, {
        orderId: order.id,
        attemptId: acquired.attempt.id,
        generation: acquired.attempt.leaseGeneration,
        reason: 'the order lease moved while the attempt claim was committing',
      })
    }
    return acquired
  }

  private async transition(
    order: ShipOrder,
    next: Exclude<ShipOrderState, 'held' | 'shipped'>,
  ): Promise<ShipOrder> {
    const at = this.now()
    const result = (
      await this.deps.ledger.commit({
        write: async (scope) => {
          const result = await this.deps.repository.transitionOrder(
            scope,
            order.id,
            order.state,
            next,
            at,
          )
          await this.audit('shipping.order_state_changed', order.issueId, {
            orderId: order.id,
            from: order.state,
            to: next,
          })
          return result
        },
      })
    ).result
    return result
  }

  private async runEffect(
    order: ShipOrder,
    attempt: ShipAttempt,
    issue: IssueReport,
    operation: ShippingJobResult['operation'],
    nextState?: Exclude<ShipOrderState, 'held' | 'shipped'>,
    resourceLease?: ResourceLease,
  ): Promise<ShippingJobResult | null> {
    const effectKey = await this.effectKeyFor(attempt, operation)
    let latest = await this.deps.repository.latestStepForEffect(attempt.id, effectKey)
    const startedAt = latest?.startedAt ?? this.now()
    if (!latest) {
      // A step row is a ship row write: in a commit on the lanes' writer (ADR 12 D9).
      latest = (
        await this.deps.ledger.commit({
          write: async (scope) =>
            await this.deps.repository.appendStep(
              scope,
              this.step(order, attempt, effectKey, operation, 'planned', startedAt),
            ),
        })
      ).result
    }
    if (latest.state === 'planned') {
      // A step row is a ship row write: in a commit on the lanes' writer (ADR 12 D9).
      latest = (
        await this.deps.ledger.commit({
          write: async (scope) =>
            await this.deps.repository.appendStep(
              scope,
              this.step(order, attempt, effectKey, operation, 'running', startedAt),
            ),
        })
      ).result
    }
    if (await this.deps.repository.hasCancellationIntent(attempt.id, attempt.leaseGeneration))
      return null
    const lease = this.leases.get(order.id)
    if (!lease || lease.attemptId !== attempt.id || lease.generation !== attempt.leaseGeneration) {
      this.leases.set(order.id, {
        attemptId: attempt.id,
        generation: attempt.leaseGeneration,
        expiresAt: Date.now() + LEASE_MS,
      })
    }
    try {
      await this.deps.authorization.reauthorize({
        order,
        issue,
        machineId: attempt.machineId,
        effect: operation,
      })
    } catch (error) {
      const summary = describeError(error)
      await this.hold(
        this.deps.ledger,
        order,
        attempt,
        'policy-refused',
        'Shipping authorization changed',
        summary,
        [],
        {
          effectKey,
          operation,
          terminalStep: {
            ...this.step(order, attempt, effectKey, operation, 'failed', startedAt),
            outcome: 'authorization-refused',
            summary,
            finishedAt: this.now(),
          },
        },
      )
      return null
    }
    try {
      await this.deps.repository.assertEffectDispatchCustody({
        orderId: order.id,
        expectedState: order.state,
        attemptId: attempt.id,
        generation: attempt.leaseGeneration,
        effectKey,
        operation,
      })
    } catch (error) {
      if (this.isEffectCustodyRefusal(error)) return null
      throw error
    }
    if (!(await this.renewResourceLease(resourceLease))) {
      await this.audit('shipping.resource_lease_lost', order.issueId, {
        orderId: order.id,
        attemptId: attempt.id,
        generation: attempt.leaseGeneration,
        operation,
        boundary: 'before-dispatch',
      })
      return null
    }
    const request = await this.jobInput(order, attempt, issue, operation, 'start')
    const result = await this.deps.daemon.shippingJob(request, attempt.machineId)
    await this.assertJobResultFence(order, attempt, operation, result)
    if (!(await this.renewResourceLease(resourceLease))) {
      await this.audit('shipping.resource_lease_lost', order.issueId, {
        orderId: order.id,
        attemptId: attempt.id,
        generation: attempt.leaseGeneration,
        operation,
        boundary: 'after-effect',
      })
      return null
    }
    this.heartbeat(order.id, attempt.id, attempt.leaseGeneration)
    if (result.state === 'running') return null
    if (result.state === 'succeeded' && request.train && operation === 'verify') {
      // The effect envelope is a ship row write: in a commit on the lanes' writer (ADR 12 D9).
      await this.deps.ledger.commit({
        write: async (scope) =>
          await this.deps.repository.recordEffectEnvelope(scope, {
            request,
            result,
            recordedAt: result.finishedAt ?? this.now(),
          }),
      })
    }
    const effect = await this.effectCommit(order, attempt, operation, result, startedAt, request)
    if (result.state === 'succeeded' && nextState) {
      const changedAt = result.finishedAt ?? this.now()
      try {
        await this.deps.ledger.commit({
          write: async (scope) => {
            await this.deps.repository.commitEffectResult(scope, {
              orderId: order.id,
              expectedState: order.state,
              attemptId: attempt.id,
              generation: attempt.leaseGeneration,
              ...effect,
              outcome: {
                kind: 'transition',
                nextState,
                stateChangedAt: changedAt,
              },
            })
            await this.audit('shipping.order_state_changed', order.issueId, {
              orderId: order.id,
              from: order.state,
              to: nextState,
            })
          },
        })
      } catch (error) {
        if (this.isEffectCustodyRefusal(error)) return null
        throw error
      }
      await this.acknowledgeEffect(order, attempt, issue, operation)
    }
    if (
      result.state === 'held' &&
      result.classification === 'validation-failed' &&
      operation === 'validate' &&
      request.train &&
      'manifest' in request.train &&
      request.train.manifest.members.length > 1 &&
      (await this.isolateValidationFailure(order, attempt, issue, result, effect, resourceLease))
    ) {
      return result
    }
    if (
      result.state === 'held' &&
      (await this.handleRepairFailure(order, attempt, issue, result, effect))
    ) {
      return result
    }
    if (result.state === 'held') {
      await this.hold(
        this.deps.ledger,
        order,
        attempt,
        this.holdCode(result.classification),
        this.holdHeadline(result),
        result.summary,
        result.artifactRefs,
        effect,
      )
      await this.acknowledgeEffect(order, attempt, issue, operation)
    } else if (result.state === 'cancelled') {
      // The daemon may durably record cancellation before the server commits
      // its own cancellation transition. Recovery must classify that boundary
      // instead of redispatching the cancelled effect forever.
      await this.hold(
        this.deps.ledger,
        order,
        attempt,
        'machine-unavailable',
        'Shipping execution was cancelled',
        'The daemon journal recorded cancellation before server custody settled; choose retry or return to the issue.',
        result.artifactRefs,
        effect,
      )
      await this.acknowledgeEffect(order, attempt, issue, operation)
    }
    return result
  }

  private async isolateValidationFailure(
    order: ShipOrder,
    attempt: ShipAttempt,
    issue: IssueReport,
    failed: ShippingJobResult,
    effect: Awaited<ReturnType<ShippingService['effectCommit']>>,
    resourceLease?: ResourceLease,
  ): Promise<boolean> {
    const manifest = await this.deps.repository.activeTrainForOrder(order.id)
    if (!manifest) return false
    const members = await Promise.all(
      manifest.members.map(async (member) => await this.requiredOrder(member.orderId)),
    )
    const durableRepair = await this.repairCandidate(attempt)
    const scope = {
      workspaceId: this.deps.workspaceId,
      repoId: manifest.lane.repoId,
      targetBranch: manifest.lane.targetBranch,
      targetSha: manifest.lane.expectedTargetSha,
      destination: manifest.lane.destination,
      provider: manifest.lane.providerRef ?? null,
      validationProfile: manifest.lane.validationProfile,
      repair: durableRepair
        ? {
            round: durableRepair.round,
            contextDigest: durableRepair.contextDigest,
            repairRef: durableRepair.repairRef,
            candidateHeadSha: durableRepair.candidateHeadSha,
          }
        : null,
      members: manifest.members.map((member) => ({
        orderId: member.orderId,
        attemptId: member.attemptId,
        generation: member.generation,
        approvedHeadSha: member.approvedHeadSha,
      })),
    }
    const isolation = await isolateShippingTrain(
      members,
      async (subset) => {
        if (!(await this.renewResourceLease(resourceLease))) {
          return { passed: false, summary: 'validation resource lease expired' }
        }
        const memberOrderIds = subset.map((candidate) => candidate.id)
        const repair = durableRepair
        const approvedExecution = {
          memberOrderIds,
          repairRound: 0,
          candidate: { kind: 'approved' as const },
        }
        if (repair) {
          const approvedRequest = await this.jobInput(
            order,
            attempt,
            issue,
            'prepare-merge-group',
            'start',
            approvedExecution,
            null,
          )
          const approved = await this.deps.daemon.shippingJob(approvedRequest, attempt.machineId)
          this.assertJobResultAuthority(approvedRequest, attempt, approved)
          if (approved.state !== 'succeeded') {
            return { passed: false, summary: approved.summary }
          }
        }
        const execution = repair
          ? {
              memberOrderIds,
              repairRound: repair.round,
              candidate: {
                kind: 'repair' as const,
                contextDigest: repair.contextDigest,
                repairRef: repair.repairRef,
                candidateHeadSha: repair.candidateHeadSha,
              },
            }
          : approvedExecution
        if (repair) {
          const applyRequest = await this.jobInput(
            order,
            attempt,
            issue,
            'apply-repair',
            'start',
            execution,
            repair,
          )
          const applied = await this.deps.daemon.shippingJob(applyRequest, attempt.machineId)
          this.assertJobResultAuthority(applyRequest, attempt, applied)
          if (applied.state !== 'succeeded') {
            return { passed: false, summary: applied.summary }
          }
        }
        const prepareRequest = await this.jobInput(
          order,
          attempt,
          issue,
          'prepare-merge-group',
          'start',
          execution,
        )
        const prepared = await this.deps.daemon.shippingJob(prepareRequest, attempt.machineId)
        this.assertJobResultAuthority(prepareRequest, attempt, prepared)
        if (
          prepared.jobId !== prepareRequest.jobId ||
          prepared.requestDigest !== prepareRequest.requestDigest ||
          prepared.state !== 'succeeded'
        ) {
          return { passed: false, summary: prepared.summary }
        }
        const validateRequest = await this.jobInput(
          order,
          attempt,
          issue,
          'validate',
          'start',
          execution,
        )
        const validated = await this.deps.daemon.shippingJob(validateRequest, attempt.machineId)
        this.assertJobResultAuthority(validateRequest, attempt, validated)
        const passed =
          validated.jobId === validateRequest.jobId &&
          validated.requestDigest === validateRequest.requestDigest &&
          validated.state === 'succeeded' &&
          validated.classification === 'proved' &&
          validated.validationResult === 'passed'
        return { passed, summary: validated.summary }
      },
      this.greenPrefixes,
      scope,
      true,
    )
    const failureOrderIds = [
      ...new Set([...isolation.failures.flat(), ...isolation.interactions.flat()]),
    ]
    if (failureOrderIds.length === 0) return false
    const detail =
      isolation.interactions.length > 0
        ? `Validation isolated an interaction among ${failureOrderIds.join(', ')}.`
        : `Validation isolated failing changes: ${failureOrderIds.join(', ')}.`
    const failures = new Set(failureOrderIds)
    await this.commitMany(
      this.deps.ledger,
      members.map((member) => ({
        order: member,
        mutation: {
          expectedStage: 'shipping' as const,
          needsHuman: failures.has(member.id),
          event: async () => {
            const hold = await this.deps.repository.openHoldForOrder(member.id)
            return hold
              ? {
                  kind: 'issue.ship_hold_raised',
                  payload: {
                    orderId: member.id,
                    holdId: hold.id,
                    generation: hold.generation,
                    reasonCode: hold.reasonCode,
                    actions: hold.actions,
                  },
                }
              : {
                  kind: 'issue.shipping_train_reset',
                  payload: { orderId: member.id, isolatedFrom: manifest.id },
                }
          },
        },
      })),
      async (scope) => {
        await this.deps.repository.isolateTrainFailure(scope, {
          trainId: manifest.id,
          leaderOrderId: order.id,
          leaderAttemptId: attempt.id,
          generation: attempt.leaseGeneration,
          terminalStep: effect.terminalStep,
          daemonAcknowledgement: effect.daemonAcknowledgement,
          failureOrderIds,
          isolatedAt: failed.finishedAt ?? this.now(),
          detail,
        })
        await this.audit('shipping.train_validation_isolated', order.issueId, {
          trainId: manifest.id,
          failures: isolation.failures,
          interactions: isolation.interactions,
          validationCount: isolation.validationCount,
        })
      },
    )
    for (const member of manifest.members) {
      this.leases.delete(member.orderId)
      this.greenPrefixes.invalidateOrder(member.orderId)
    }
    return true
  }

  private async repairContext(
    order: ShipOrder,
    attempt: ShipAttempt,
    issue: IssueReport,
    failure: ShippingRepairContext['failure'],
  ): Promise<ShippingRepairContext> {
    const context = {
      order,
      attempt,
      issue,
      failure,
      custody: {
        attemptId: attempt.id,
        generation: attempt.leaseGeneration,
        machineId: attempt.machineId,
      },
      authority: {
        type: 'shippingJobRequest' as const,
        requestId: 'shipwright-context',
        ...(await this.jobInput(order, attempt, issue, failure.operation, 'status')),
      },
    }
    return { ...context, contextDigest: shippingRepairContextDigest(context) }
  }

  private async durableRepairCandidate(
    order: ShipOrder,
    attempt: ShipAttempt,
    context: ShippingRepairContext,
    decision: Extract<ShippingRepairDecision, { kind: 'patched' }>,
    recordedAt: string,
  ): Promise<StoredShippingRepairCandidate> {
    const sequence = (await this.deps.repository.repairCandidatesForAttempt(attempt.id)).length + 1
    const expectedRef = shipRepairRef(
      order.id,
      attempt.id,
      attempt.leaseGeneration,
      context.contextDigest,
    )
    if (decision.repairRef !== expectedRef) {
      throw new Error(`shipping repair ref does not match exact context custody`)
    }
    return {
      orderId: order.id,
      attemptId: attempt.id,
      generation: attempt.leaseGeneration,
      sequence,
      round: sequence,
      contextDigest: context.contextDigest,
      repairRef: decision.repairRef,
      candidateHeadSha: decision.candidateHeadSha,
      resultToken: decision.resultToken,
      recordedAt,
    }
  }

  private async handleRepairFailure(
    order: ShipOrder,
    attempt: ShipAttempt,
    issue: IssueReport,
    result: ShippingJobResult,
    effect: Awaited<ReturnType<ShippingService['effectCommit']>>,
  ): Promise<boolean> {
    const repair = this.deps.repair
    if (
      !repair ||
      (result.operation !== 'prepare-merge-group' && result.operation !== 'validate') ||
      !result.repairBaseSha
    ) {
      return false
    }
    const failure: ShippingRepairContext['failure'] = {
      operation: result.operation,
      classification: result.classification,
      summary: result.summary,
      artifactRefs: result.artifactRefs,
      repairBaseSha: result.repairBaseSha,
    }
    const context = await this.repairContext(order, attempt, issue, failure)
    let decision: ShippingRepairDecision
    try {
      // A lane job's failure: the lanes' own write (POD-6606).
      decision = await repair.consider(context, this.deps.ledger)
    } catch (error) {
      await this.audit('shipping.repair_consider_failed', order.issueId, {
        orderId: order.id,
        attemptId: attempt.id,
        generation: attempt.leaseGeneration,
        error: describeError(error),
      })
      return false
    }
    if (decision.kind === 'not-applicable') return false

    const failedEffectAcknowledgement = await this.jobInput(
      order,
      attempt,
      issue,
      result.operation,
      'acknowledge',
    )

    const repairAcknowledgement = {
      resultToken: decision.resultToken,
      orderId: order.id,
      attemptId: attempt.id,
      generation: attempt.leaseGeneration,
      contextDigest: context.contextDigest,
      ...(decision.kind === 'patched'
        ? {
            candidate: {
              repairRef: decision.repairRef,
              candidateHeadSha: decision.candidateHeadSha,
            },
          }
        : {}),
    }

    effect.terminalStep = {
      ...effect.terminalStep,
      summary: repairMarker({
        decision,
        context,
        acknowledgement: repairAcknowledgement,
      }),
    }
    effect.repairAcknowledgement = repairAcknowledgement
    if (decision.kind === 'patched') {
      const changedAt = result.finishedAt ?? this.now()
      const repairCandidate = await this.durableRepairCandidate(
        order,
        attempt,
        context,
        decision,
        changedAt,
      )
      await this.deps.ledger.commit({
        write: async (scope) => {
          await this.deps.repository.commitEffectResult(scope, {
            orderId: order.id,
            expectedState: order.state,
            attemptId: attempt.id,
            generation: attempt.leaseGeneration,
            ...effect,
            repairCandidate,
            outcome: { kind: 'transition', nextState: 'repairing', stateChangedAt: changedAt },
          })
          await this.audit('shipping.order_state_changed', order.issueId, {
            orderId: order.id,
            from: order.state,
            to: 'repairing',
            repairRef: decision.repairRef,
            candidateHeadSha: decision.candidateHeadSha,
          })
        },
      })
    } else {
      await this.hold(
        this.deps.ledger,
        order,
        attempt,
        decision.reasonCode,
        decision.headline,
        decision.detail,
        decision.evidenceRefs,
        effect,
        undefined,
        decision.actions,
        true,
      )
    }
    await this.acknowledgeEffect(
      order,
      attempt,
      issue,
      result.operation,
      failedEffectAcknowledgement,
    )
    await this.acknowledgeRepair(repairAcknowledgement)
    return true
  }

  private async finishRecoveryWork(key: string, revision?: number): Promise<void> {
    await this.deps.ledger.commit({
      write: async (scope) => {
        if (revision !== undefined)
          await this.deps.repository.assertRecoveryRevision(scope, revision)
        await this.deps.repository.completeRecoveryWork(scope, key)
      },
    })
  }

  private async visitRecoveryWork(
    kind: StoredShippingRecoveryWork['kind'],
    visit: (work: StoredShippingRecoveryWork) => Promise<void>,
  ): Promise<void> {
    let after = ''
    for (;;) {
      const page = await this.deps.repository.recoveryWork(kind, after)
      if (page.length === 0) return
      for (const work of page) await visit(work)
      // A failed daemon acknowledgement keeps its row but is tried only once
      // per pass. Successful rows can disappear without shifting this cursor.
      after = page.at(-1)!.key
    }
  }

  private async acknowledgeRepair(input: ShippingRepairAcknowledgement): Promise<void> {
    if (!this.deps.repair) return
    this.deps.beforeRepairAcknowledge?.(input.resultToken)
    await this.deps.repair.acknowledge(input)
    await this.deps.ledger.commit({
      write: async (scope) =>
        await this.deps.repository.completeRepairAcknowledgement(scope, input.resultToken),
    })
  }

  private async replayRepairAcknowledgements(): Promise<void> {
    if (!this.deps.repair) return
    await this.visitRecoveryWork('repair-ack', async (work) => {
      await this.acknowledgeRepair(JSON.parse(work.payload) as ShippingRepairAcknowledgement)
    })
  }

  private async replayDaemonAcknowledgements(): Promise<void> {
    await this.visitRecoveryWork('daemon-ack', async (work) => {
      const order = await this.requiredOrder(work.orderId)
      const payload = JSON.parse(work.payload) as {
        request?: ShippingDaemonAcknowledgement
        stepId?: ShipStep['id']
      }
      let request = payload.request
      // LEGACY(remove-after: 2027-02): one-time migration debts lack a frozen
      // request. Removing this drops acknowledgement recovery for those debts.
      if (!request && payload.stepId) {
        const step = await this.deps.repository.stepById(payload.stepId)
        if (!step || !terminalStep(step)) throw new Error(`missing recovery step ${payload.stepId}`)
        const attempt = await this.deps.repository.getAttempt(step.attemptId)
        if (!attempt) throw new Error(`missing recovery attempt ${step.attemptId}`)
        const repairMatch = step.effectKey.match(/:repair-(\d+)-([a-f0-9]{64})-([a-f0-9]{64})$/)
        const repair = repairMatch
          ? await this.deps.repository.repairCandidateAtSequence(attempt.id, Number(repairMatch[1]))
          : null
        if (
          repairMatch &&
          (!repair ||
            repair.contextDigest !== repairMatch[2] ||
            createHash('sha256')
              .update(`${repair.repairRef}\0${repair.candidateHeadSha}`)
              .digest('hex') !== repairMatch[3])
        ) {
          throw new Error(`shipping repair effect ${step.effectKey} candidate digest changed`)
        }
        request = await this.jobInput(
          order,
          attempt,
          await this.deps.issues.get(order.issueId),
          ShippingJobOperation.parse(step.kind),
          'acknowledge',
          undefined,
          repair,
        )
      }
      if (!request) throw new Error(`missing recovery request ${work.key}`)
      const attempt = await this.deps.repository.getAttempt(request.attemptId)
      if (!attempt) throw new Error(`missing recovery attempt ${request.attemptId}`)
      await this.acknowledgeEffect(
        order,
        attempt,
        await this.deps.issues.get(order.issueId),
        request.operation,
        request,
        work.key,
      )
    })
  }

  private async hold(
    writer: ShippingWriter,
    order: ShipOrder,
    attempt: ShipAttempt,
    reasonCode: ShipHold['reasonCode'],
    headline: string,
    detail: string,
    evidenceRefs: string[] = [],
    effect?: {
      effectKey: string
      operation: ShipStep['kind']
      terminalStep: ShipStep
      daemonAcknowledgement?: ShippingDaemonAcknowledgement
      repairAcknowledgement?: ShippingRepairAcknowledgement
    },
    cancellationFailure?: { intentKey: string; terminalStep: ShipStep },
    actions: ShipHoldAction[] = ['retry', 'return-to-issue'],
    preserveAttempt = false,
  ): Promise<void> {
    const generation = (await this.deps.repository.highestHoldGeneration(order.id)) + 1
    const raisedAt = this.now()
    const hold: ShipHold = {
      id: asShipHoldId(`hold:${order.id}:${generation}`),
      orderId: order.id,
      generation,
      reasonCode,
      headline,
      detail,
      evidenceRefs,
      actions,
      raisedAt,
    }
    const train = await this.deps.repository.activeTrainForOrder(order.id)
    const affected = train
      ? await Promise.all(
          train.members.map(async (member) => await this.requiredOrder(member.orderId)),
        )
      : [order]
    await this.commitMany(
      writer,
      affected.map((member) => ({
        order: member,
        mutation: {
          expectedStage: 'shipping' as const,
          needsHuman: member.id === order.id || member.state !== 'preflight',
          event: async (scope) => {
            const liveHold = await this.deps.repository.openHoldForOrder(member.id)
            return liveHold
              ? {
                  kind: 'issue.ship_hold_raised',
                  payload: {
                    orderId: member.id,
                    holdId: liveHold.id,
                    generation: liveHold.generation,
                    reasonCode: liveHold.reasonCode,
                    actions: liveHold.actions,
                  },
                }
              : {
                  kind: 'issue.shipping_train_reset',
                  payload: { orderId: member.id, heldPeer: order.id },
                }
          },
        },
      })),
      async (scope) =>
        effect
          ? await this.deps.repository.commitEffectResult(scope, {
              orderId: order.id,
              expectedState: order.state,
              attemptId: attempt.id,
              generation: attempt.leaseGeneration,
              ...effect,
              outcome: { kind: 'hold', hold, attemptFinishedAt: raisedAt, preserveAttempt },
            })
          : cancellationFailure
            ? await this.deps.repository.commitCancellationHold(scope, {
                orderId: order.id,
                expectedState: order.state,
                attemptId: attempt.id,
                generation: attempt.leaseGeneration,
                ...cancellationFailure,
                hold,
                attemptFinishedAt: raisedAt,
              })
            : await this.deps.repository.commitCustodyHold(scope, {
                orderId: order.id,
                expectedState: order.state,
                attemptId: attempt.id,
                generation: attempt.leaseGeneration,
                hold,
                attemptFinishedAt: raisedAt,
              }),
    )
    this.leases.delete(order.id)
  }

  private async latestAttempt(order: ShipOrder): Promise<ShipAttempt | null> {
    return await this.deps.repository.latestAttemptForOrder(order.id)
  }

  private step(
    order: ShipOrder,
    attempt: ShipAttempt,
    effectKey: string,
    kind: string,
    state: ShipStep['state'],
    startedAt: string,
  ): ShipStep {
    const at = this.now()
    return {
      id: asShipStepId(`step:${attempt.id}:${effectKey}:${state}`),
      orderId: order.id,
      attemptId: attempt.id,
      effectKey,
      idempotencyKey: `${effectKey}:${state}`,
      generation: attempt.leaseGeneration,
      inputFence: {
        sourceBaseSha: attempt.expectedSourceBaseSha,
        approvedHeadSha: attempt.approvedHeadSha,
        targetSha: attempt.expectedTargetSha,
      },
      kind,
      state,
      summary:
        state === 'planned' ? 'effect planned' : state === 'running' ? 'effect dispatched' : '',
      recordedAt: at,
      ...(state === 'planned' ? {} : { startedAt }),
    }
  }

  private async effectCommit(
    order: ShipOrder,
    attempt: ShipAttempt,
    operation: ShippingJobResult['operation'],
    result: ShippingJobResult,
    startedAt?: string,
    authorityRequest?: ShippingDaemonAcknowledgement,
  ): Promise<{
    effectKey: string
    operation: ShipStep['kind']
    terminalStep: ShipStep
    daemonAcknowledgement: ShippingDaemonAcknowledgement
    repairAcknowledgement?: ShippingRepairAcknowledgement
  }> {
    const effectKey = await this.effectKeyFor(attempt, operation)
    startedAt ??=
      (await this.deps.repository.latestStepForEffect(attempt.id, effectKey))?.startedAt ??
      this.now()
    return {
      effectKey,
      operation,
      daemonAcknowledgement: {
        ...(authorityRequest ??
          (await this.jobInput(
            order,
            attempt,
            await this.deps.issues.get(order.issueId),
            operation,
            'acknowledge',
          ))),
        action: 'acknowledge',
      },
      terminalStep: {
        ...this.step(
          order,
          attempt,
          effectKey,
          operation,
          result.state === 'succeeded'
            ? 'succeeded'
            : result.state === 'cancelled'
              ? 'cancelled'
              : 'failed',
          startedAt,
        ),
        outcome: result.classification,
        summary: result.trainProofs
          ? `${TRAIN_PROOF_MARKER}${JSON.stringify(result.trainProofs)}`
          : result.summary,
        finishedAt: result.finishedAt ?? this.now(),
        ...(result.artifactRefs[0] ? { artifactRef: result.artifactRefs[0] } : {}),
      },
    }
  }

  private async cancellationFailure(
    order: ShipOrder,
    attempt: ShipAttempt,
    intentKey: string,
    outcome: string,
    summary: string,
  ): Promise<{ intentKey: string; terminalStep: ShipStep }> {
    const intent = await this.deps.repository.latestStepForEffect(attempt.id, intentKey)
    const finishedAt = this.now()
    return {
      intentKey,
      terminalStep: {
        ...this.step(
          order,
          attempt,
          intentKey,
          'cancel',
          'failed',
          intent?.startedAt ?? finishedAt,
        ),
        outcome,
        summary,
        finishedAt,
      },
    }
  }

  private async assertLiveAdmissionSnapshot(
    issue: IssueReport,
    targetBranch: string,
    expectedSourceHead: string,
    expectedTargetHead: string,
    expectedDescendants: readonly DescendantTip[],
  ): Promise<void> {
    const descendants = await this.deps.issues.children(issue.id, true)
    if (descendants.some((child) => child.stage !== 'done' || !child.branch)) {
      throw new ShippingAdmissionError(
        'descendant-incomplete',
        'descendant shipping eligibility changed before custody could commit',
      )
    }
    const [sourceHead, targetHead, ...descendantHeads] = await Promise.all([
      this.deps.resolveBranchTip(issue),
      this.deps.resolveRefTip(issue, targetBranch),
      ...descendants.map(async (child) => await this.deps.resolveBranchTip(child)),
    ])
    const liveDescendants = descendants.map((child, index) => ({
      issueId: child.id,
      approvedHeadSha: descendantHeads[index] as string,
    }))
    if (
      sourceHead !== expectedSourceHead ||
      targetHead !== expectedTargetHead ||
      !integrationReceiptMatchesOrder(
        {
          rootIssueId: issue.id,
          approvedHeadSha: expectedSourceHead,
          descendants: expectedDescendants as DescendantTip[],
        },
        {
          issueId: issue.id,
          approvedHeadSha: sourceHead,
          descendantManifest: liveDescendants,
        },
      )
    ) {
      throw new ShippingAdmissionError(
        'source-stale',
        'repository refs changed before shipping custody could commit',
      )
    }
  }

  private isEffectCustodyRefusal(error: unknown): boolean {
    return (
      error instanceof Error &&
      /effect (?:dispatch )?custody fence failed|durable cancellation intent|shipping recovery revision fence failed/.test(
        error.message,
      )
    )
  }

  private async jobInput(
    order: ShipOrder,
    attempt: ShipAttempt,
    issue: IssueReport,
    operation: ShippingJobResult['operation'],
    action: 'start' | 'status' | 'cancel' | 'acknowledge',
    execution?: {
      memberOrderIds: ShipOrderId[]
      repairRound?: number
      candidate?:
        | { kind: 'approved' }
        | {
            kind: 'repair'
            contextDigest: string
            repairRef: string
            candidateHeadSha: string
          }
    },
    repairOverride?: {
      round: number
      contextDigest: string
      repairRef: string
      candidateHeadSha: string
    } | null,
  ): Promise<Omit<ShippingJobRequestMessage, 'type' | 'requestId'>> {
    const train = await this.deps.repository.trainManifestForAttempt(attempt.id)
    const policy = await this.deps.policy.resolve(issue)
    const durableRepair =
      repairOverride === null
        ? undefined
        : (repairOverride ?? (await this.repairCandidate(attempt)))
    const repairFacts = durableRepair
      ? {
          round: durableRepair.round,
          contextDigest: durableRepair.contextDigest,
          repairRef: durableRepair.repairRef,
          candidateHeadSha: durableRepair.candidateHeadSha,
        }
      : undefined
    const memberOrderIds =
      execution?.memberOrderIds ?? train?.members.map((member) => member.orderId)
    const repairRound = execution?.repairRound ?? durableRepair?.round ?? 0
    const candidate =
      execution?.candidate ??
      (durableRepair
        ? {
            kind: 'repair' as const,
            contextDigest: durableRepair.contextDigest,
            repairRef: durableRepair.repairRef,
            candidateHeadSha: durableRepair.candidateHeadSha,
          }
        : ({ kind: 'approved' } as const))
    const subsetId =
      train && memberOrderIds
        ? asShipTrainSubsetId(
            `subset:${createHash('sha256')
              .update(
                shippingTrainSubsetFingerprint({
                  manifest: train,
                  memberOrderIds,
                  repairRound,
                  candidate,
                }),
              )
              .digest('hex')}`,
          )
        : undefined
    const facts = {
      jobId:
        train && subsetId
          ? `${attempt.id}:${operation}:${subsetId}`
          : durableRepair
            ? `${attempt.id}:${operation}:repair-${durableRepair.round}-${durableRepair.contextDigest}-${createHash(
                'sha256',
              )
                .update(`${durableRepair.repairRef}\0${durableRepair.candidateHeadSha}`)
                .digest('hex')}`
            : `${attempt.id}:${operation}`,
      orderId: order.id,
      attemptId: attempt.id,
      generation: attempt.leaseGeneration,
      operation,
      shippingProtocolVersion: (train ? 2 : 1) as 1 | 2,
      repoPath: issue.repoPath,
      repoId: order.repoId,
      sourceBranch: this.requiredBranch(issue),
      targetBranch: order.targetBranch,
      approvedBaseSha: order.approvedBaseSha,
      approvedHeadSha: order.approvedHeadSha,
      expectedTargetSha: attempt.expectedTargetSha,
      destination:
        train?.lane.destination ??
        canonicalShippingDestination(order.destination, order.targetBranch),
      policyId: order.policyId,
      validationProfile: train?.lane.validationProfile ??
        order.validationProfile ?? {
          ...policy.validationProfile,
          resourceLocks: [...policy.validationProfile.resourceLocks].sort(),
        },
      ...(repairFacts ? { repair: repairFacts } : {}),
      ...(train
        ? {
            train: {
              version: 2 as const,
              capability: SHIPPING_TRAIN_CAPABILITY,
              manifest: train,
              subsetId: subsetId!,
              memberOrderIds: memberOrderIds!,
              repairRound,
              candidate,
            },
          }
        : {}),
      ...(order.providerRef ? { providerRef: order.providerRef } : {}),
    }
    return {
      action,
      ...facts,
      requestDigest: createHash('sha256')
        .update(shippingJobRequestFingerprint(facts))
        .digest('hex'),
    }
  }

  private async repairCandidate(
    attempt: ShipAttempt,
  ): Promise<StoredShippingRepairCandidate | undefined> {
    return (await this.deps.repository.repairCandidatesForAttempt(attempt.id)).at(-1)
  }

  private async effectKeyFor(
    attempt: ShipAttempt,
    operation: ShippingJobResult['operation'],
  ): Promise<string> {
    const repair = await this.repairCandidate(attempt)
    if (!repair) return `${operation}:${attempt.leaseGeneration}`
    const repairDigest = createHash('sha256')
      .update(`${repair.repairRef}\0${repair.candidateHeadSha}`)
      .digest('hex')
    return `${operation}:${attempt.leaseGeneration}:repair-${repair.round}-${repair.contextDigest}-${repairDigest}`
  }

  private operationFor(state: ShipOrderState): ShippingJobResult['operation'] | null {
    if (state === 'preflight') return 'preflight'
    if (state === 'composing') return 'prepare-merge-group'
    if (state === 'repairing') return 'apply-repair'
    if (state === 'validating') return 'validate'
    if (state === 'landing') return 'commit-merge-group'
    if (state === 'publishing') return 'publish'
    if (state === 'verifying') return 'verify'
    return null
  }

  private async acquireResources(
    order: ShipOrder,
    attempt: ShipAttempt,
    issue: IssueReport,
    names: readonly string[],
    ttlSeconds: number,
  ): Promise<ResourceLease | null> {
    if (names.length === 0 || !this.deps.resourceAdmission) return { lost: false }
    if (
      !(await this.deps.resourceAdmission.acquire({
        order,
        attempt,
        issue,
        names,
        ttlSeconds,
      }))
    ) {
      return null
    }
    const lease: ResourceLease = {
      lost: false,
      expiresAt: Date.now() + ttlSeconds * 1_000,
      ttlMs: ttlSeconds * 1_000,
      renew: async () =>
        (await this.deps.resourceAdmission?.renew({
          order,
          attempt,
          issue,
          names,
          ttlSeconds,
        })) === true,
    }
    const renewEveryMs = Math.max(250, Math.floor((ttlSeconds * 1_000) / 3))
    lease.timer = setInterval(
      () => void this.renewResourceLeaseTick(lease, ttlSeconds),
      renewEveryMs,
    )
    lease.timer.unref?.()
    this.activeResourceLeases.add(lease)
    return lease
  }

  /**
   * One renew tick for a resource lease.
   *
   * SINGLE-FLIGHT PER LEASE (POD-3258). `renew` reaches the lock service, which
   * is a read-decide-write over the durable lock rows, and this tick fires every
   * ttl/3 — so a renew that takes longer than a third of the TTL is met by the
   * next tick while it is still out. Two renews for one lease race on
   * `lease.lost` and `lease.expiresAt`: the loser's stale verdict can overwrite
   * the winner's, either extending a lease that was actually lost or condemning
   * one that was renewed. Skipped, not queued — the tick is pure heartbeat, and
   * the next one is a third of a TTL away, which is the margin the cadence was
   * chosen to leave.
   *
   * A NAMED METHOD RATHER THAN THE INTERVAL'S CLOSURE, so the fence is testable:
   * fake timers will not re-fire an interval that is currently executing, so an
   * anonymous callback here has no seam a unit test can produce an overlap
   * through. This is the same extraction the other guarded passes in this epic
   * took (`runStalledSweep`, `runTurnReap`, `runTick`).
   */
  async renewResourceLeaseTick(lease: ResourceLease, ttlSeconds: number): Promise<void> {
    if (!this.resourceLeaseLive(lease)) return
    if (lease.renewing === true) return
    lease.renewing = true
    try {
      if (!(await lease.renew?.())) {
        lease.lost = true
      } else {
        lease.expiresAt = Date.now() + ttlSeconds * 1_000
      }
    } catch {
      lease.lost = true
    } finally {
      lease.renewing = false
    }
    if (lease.lost && lease.timer) clearInterval(lease.timer)
  }

  private async releaseResources(
    order: ShipOrder,
    attempt: ShipAttempt,
    issue: IssueReport,
    names: readonly string[],
    lease: ResourceLease,
  ): Promise<void> {
    if (lease.timer) clearInterval(lease.timer)
    this.activeResourceLeases.delete(lease)
    if (names.length === 0 || !this.deps.resourceAdmission) return
    // A failed renew means this incarnation no longer owns a release right.
    // Its lease may already have expired and advanced to a successor.
    if (!this.resourceLeaseLive(lease)) return
    try {
      await this.deps.resourceAdmission.release({ order, attempt, issue, names })
    } catch (error) {
      await this.audit('shipping.resource_release_failed', order.issueId, {
        orderId: order.id,
        names,
        error: describeError(error),
      })
    }
  }

  private resourceLeaseLive(lease?: ResourceLease): boolean {
    if (!lease) return true
    if (lease.lost) return false
    if (lease.expiresAt !== undefined && lease.expiresAt <= Date.now()) {
      lease.lost = true
      if (lease.timer) clearInterval(lease.timer)
      return false
    }
    return true
  }

  /**
   * Re-check that this incarnation still holds `lease` at a boundary that is
   * about to commit or dispatch — the synchronous liveness check plus a real
   * renewal round-trip.
   *
   * ASYNC, AND PUBLIC FOR THE SAME REASON THE TICK IS (POD-3488). `renew`
   * resolves to a promise, so the refusal arm can only be reached by awaiting
   * it; the method that used to read the promise as a boolean never marked a
   * failed lease `lost` and returned `true` to every boundary that asked. Named
   * and reachable so the refusal itself has a unit test, rather than only being
   * observable through a full order run.
   */
  async renewResourceLease(lease?: ResourceLease): Promise<boolean> {
    if (!lease?.renew) return this.resourceLeaseLive(lease)
    if (!this.resourceLeaseLive(lease)) return false
    try {
      if (!(await lease.renew())) {
        lease.lost = true
        return false
      }
      if (lease.ttlMs !== undefined) lease.expiresAt = Date.now() + lease.ttlMs
      return true
    } catch {
      lease.lost = true
      return false
    }
  }

  private publicationLockName(order: ShipOrder): string {
    const canonicalDestination = canonicalShippingDestination(order.destination, order.targetBranch)
    return `publish:${createHash('sha256').update(canonicalDestination).digest('hex')}`
  }

  private async acknowledgeEffect(
    order: ShipOrder,
    attempt: ShipAttempt,
    issue: IssueReport,
    operation: ShippingJobResult['operation'],
    authorityRequest?: Omit<ShippingJobRequestMessage, 'type' | 'requestId'>,
    recoveryKey?: string,
  ): Promise<void> {
    try {
      const request =
        authorityRequest ?? (await this.jobInput(order, attempt, issue, operation, 'acknowledge'))
      const result = await this.deps.daemon.shippingJob(request, attempt.machineId)
      this.assertJobResultAuthority(request, attempt, result)
      if (
        result.jobId !== request.jobId ||
        result.state === 'running' ||
        result.classification === 'invalid-request' ||
        result.classification === 'stale-generation'
      ) {
        throw new Error(`shipping acknowledgement refused for ${request.jobId}`)
      }
      await this.finishRecoveryWork(recoveryKey ?? daemonAcknowledgementKey(request))
    } catch (error) {
      // The server commit is authoritative. A missing ack retains the daemon
      // journal for reconciliation; it must never roll back a committed effect.
      await this.audit('shipping.effect_ack_pending', order.issueId, {
        orderId: order.id,
        attemptId: attempt.id,
        operation,
        error: describeError(error),
      })
    }
  }

  private requiredBranch(issue: IssueReport): string {
    if (!issue.branch) throw new Error(`shipping issue ${issue.id} no longer has a source branch`)
    return issue.branch
  }

  private async assertJobResultFence(
    order: ShipOrder,
    attempt: ShipAttempt,
    operation: ShippingJobResult['operation'],
    result: ShippingJobResult,
  ): Promise<void> {
    const authorityRequest = await this.jobInput(
      order,
      attempt,
      await this.deps.issues.get(order.issueId),
      operation,
      'status',
    )
    this.assertJobResultAuthority(authorityRequest, attempt, result)
  }

  private assertJobResultAuthority(
    authorityRequest: Omit<ShippingJobRequestMessage, 'type' | 'requestId'>,
    attempt: ShipAttempt,
    result: ShippingJobResult,
  ): void {
    const evidenceRefsMatch = result.artifactRefs.every(
      (artifactRef, ordinal) =>
        artifactRef ===
        `artifact://shipping/${createHash('sha256')
          .update(
            shippingEvidenceFingerprint(
              { type: 'shippingJobRequest', requestId: 'evidence', ...authorityRequest },
              attempt.machineId,
              ordinal,
            ),
          )
          .digest('hex')}`,
    )
    if (
      result.orderId !== authorityRequest.orderId ||
      result.requestDigest !== authorityRequest.requestDigest ||
      result.attemptId !== attempt.id ||
      result.generation !== attempt.leaseGeneration ||
      result.operation !== authorityRequest.operation ||
      result.machineId !== attempt.machineId ||
      !evidenceRefsMatch
    ) {
      throw new Error(
        `shipping daemon result fence failed for ${attempt.id}:${authorityRequest.operation}`,
      )
    }
  }

  private holdCode(classification: ShippingJobResult['classification']): ShipHold['reasonCode'] {
    if (classification === 'source-moved') return 'approval-stale'
    if (classification === 'target-moved') return 'landing-conflict'
    if (classification === 'merge-conflict') return 'landing-conflict'
    if (classification === 'validation-failed') return 'validation-failed'
    if (classification === 'destination-mismatch') return 'destination-mismatch'
    if (classification === 'publish-rejected' || classification === 'provider-failed') {
      return 'destination-mismatch'
    }
    if (classification === 'stale-generation') return 'machine-unavailable'
    return 'policy-refused'
  }

  private holdHeadline(result: ShippingJobResult): string {
    if (result.classification === 'source-moved') return 'Approved source changed'
    if (result.classification === 'target-moved') return 'Target changed during shipping'
    if (result.classification === 'merge-conflict') return 'Approved work no longer composes'
    if (result.classification === 'validation-failed') return 'Named validation profile failed'
    if (result.classification === 'dirty-worktree') return 'Repository checkout is not clean'
    if (result.classification === 'wrong-target-checkout') return 'Target checkout needs adoption'
    if (result.classification === 'publish-rejected') return 'Destination rejected publication'
    if (result.classification === 'destination-mismatch') return 'Destination proof failed'
    return 'Shipping needs a supported destination executor'
  }

  private async requiredOrder(id: ShipOrderId): Promise<ShipOrder> {
    const order = await this.deps.repository.getOrder(id)
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: `unknown shipping order ${id}` })
    return order
  }

  private async authorizedOrder(
    id: ShipOrderId,
    principal: CommandPrincipal,
    action: 'resolve-hold' | 'cancel' | 'read-receipt',
    overrideScope: boolean,
  ): Promise<{ order: ShipOrder; issue: IssueReport }> {
    const order = await this.deps.repository.getOrder(id)
    if (!order) throw new ShippingOrderAccessError()
    let issue: IssueReport
    try {
      issue = await this.deps.issues.get(order.issueId)
    } catch {
      throw new ShippingOrderAccessError()
    }
    try {
      this.deps.authorization.authorize({
        principal,
        action,
        issue,
        overrideScope,
      })
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'NOT_FOUND'
      ) {
        throw new ShippingOrderAccessError()
      }
      throw error
    }
    return { order, issue }
  }

  private async requiredProjection(id: ShipOrderId): Promise<ShipOrderProjection> {
    const [order] = await this.deps.repository.ordersByIds([id])
    const row = order
      ? shipOrderProjectionRow(
          order,
          (await this.deps.repository.openHoldsForOrders([id])).get(id),
          (await this.deps.repository.receiptsForOrders([id])).get(id),
        )
      : null
    if (!row) throw new Error(`shipping order ${id} has no active projection`)
    return row.value as ShipOrderProjection
  }

  /** One shipping batch: every entry's issue mutation, one commit. */
  private async commitMany<T>(
    writer: ShippingWriter,
    entries: readonly {
      order: Pick<ShipOrder, 'id' | 'issueId'>
      mutation: ShippingIssueMutation
    }[],
    write: (scope: WriteScope) => T | Promise<T>,
  ): Promise<{ issues: IssueProjection[]; result: T }> {
    return await this.deps.issues.shippingCommitMany(
      writer,
      entries.map((entry) => ({ id: entry.order.issueId, mutation: entry.mutation })),
      write,
    )
  }

  /** Full snapshot oracle for shipping tests. Startup recovery does not call it. */
  private async fullProjection(): Promise<ReturnType<typeof scheduledShippingProjection>> {
    return scheduledShippingProjection(
      await this.deps.repository.listOrders(),
      await this.deps.repository.listHolds(),
      await this.deps.repository.listReceipts(),
      await this.deps.repository.listNativeStackEdges(),
    )
  }

  /** Save the audit row with its cause; a failed audit is best effort. */
  private async audit(
    kind: string,
    issueId: IssueId,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const emit = this.deps.audit
    if (!emit) return
    try {
      await emit(kind, issueId, payload)
    } catch (err) {
      log.warn('shipping audit append failed', { err, kind, issueId })
    }
  }
}
