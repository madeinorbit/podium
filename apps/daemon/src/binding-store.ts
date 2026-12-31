import { createHash, randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { manifestFor } from '@podium/harness'
import type { TerminalProofWatch } from '@podium/harness/driver/host'
import { createLogger } from '@podium/logger'
import {
  AgentDelegation,
  type AgentIdentityId,
  type AgentKind,
  asMachineId,
  asSessionId,
  asUserId,
  type ConversationId,
  type DelegationScope,
  type MachineId,
  SessionDelegation,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { BindingConfirmations } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { readMachineState } from '@podium/runtime/local-machine'
import { mapLimit } from './map-limit'

/**
 * This is the DAEMON binding-store version. It is deliberately unrelated to the
 * server database's drizzle journal: the two stores have different owners,
 * lifecycles and migration lineages (ADR 6 D5.2 / POD-414 S1).
 */
export const BINDING_STORE_SCHEMA_VERSION = 3
export const SESSION_BINDING_SCHEMA_VERSION = 1

const MANIFEST_NAME = 'manifest.json'
const BINDINGS_DIR = 'bindings'
const RECEIPT_NAME = /^([\w.-]+)\.json$/
const CLAIM_NAME = /^([\w.-]+?)\.json\.\d+\.[0-9a-f-]+\.ack$/
const log = createLogger('daemon:binding-store')

/** Binding files the inventory reads at once: enough to keep the file thread pool busy. */
const INVENTORY_READS = 32

type BindingRecoveryState = 'confirmed' | 'quarantined' | 'retained-handoff-history'

/**
 * How long a committed source record of a session that moved away is kept
 * after its transfer settled, at minimum (POD-7534). After that it is retired
 * at the first connect whose server authorization and local checks pass.
 */
export const HANDOFF_HISTORY_RETENTION_MS = 14 * 24 * 60 * 60 * 1000

/** One retirement pass, as machine-wide counts only (no session identities). */
export interface HandoffHistoryRetirement {
  retired: number
  /** Within the retention window, or the settle time is unreadable or in the future. */
  heldForRetention: number
  /** A pending server acknowledgement, terminal proof watch or spooled receipt. */
  heldForEvidence: number
  heldForProcess: number
  /** The record or its classification changed since inventory (a later transfer or a return). */
  heldForChange: number
  /** This connect's server facts did not authorize retirement. */
  notAuthorized: number
}

/** Inventory's view of one committed source export: the exact transfer it saw. */
interface InventoriedExport {
  machineId: MachineId
  transferId: string
}

/** One binding file the inventory read: which version of it, and the committed export it held. */
interface InventoriedFile {
  version: string
  committed: InventoriedExport | undefined
}

/** Why a return adoption over handoff history was refused: a fixed word, never a session fact. */
export type ReturnAdoptionRefusal =
  | 'not-a-return-claim'
  | 'not-handoff-history'
  | 'machine-not-confirmed'
  | 'other-machine'
  | 'other-placement'
  | 'same-transfer'
  | 'reconnected'
  | 'record-changed'
  | 'receipt-unacknowledged'
  | 'proof-watch-open'
  | 'receipt-spooled'
  | 'process-alive'
  | 'check-failed'

/** What a return adoption over handoff history was admitted with (POD-7534). */
interface ReturnAdoptionGate {
  generation: number
  seen: InventoriedExport
  placement: MachineId
  receiptDir: string
  probe: (id: SessionId) => Promise<boolean>
}

/**
 * `exporting` and `adopting` are deliberately NON-LIVE ownership states.
 * During a handoff there may be a durable row on both machines, but never two
 * rows entitled to launch the agent. `exported` is terminal on that host until
 * a later round-trip explicitly adopts the same SessionId back onto it.
 */
export type BindingState =
  | 'unbound'
  | 'bound'
  | 'conflicted'
  | 'exporting'
  | 'adopting'
  | 'exported'
  | 'retired'
export type ObservationConfidence = 'exact' | 'heuristic'
export type ObservationSource =
  | 'native-hook'
  | 'launch-marker'
  | 'process'
  | 'discovery'
  | 'handoff-import'
  | 'control'
  | 'adapter-observer'
  | 'legacy-control'
  | 'headless-driver'
  | 'legacy-observer'
  | 'legacy-adapter'

/** Native values and local aliases are observations, never pane identity. */
export type BindingObservationChannel =
  | 'resume-ref'
  | 'provider-session'
  | 'transcript-path'
  | 'rollout-path'
  | 'process-ownership'
  | 'cwd'
  | 'worktree-pin'

export interface BindingObservation {
  observationId: string
  channel: BindingObservationChannel
  value: string | null
  /** Resume/provider kind when `value` is a harness-native id. */
  nativeKind?: string
  confidence: ObservationConfidence
  source: ObservationSource
  observedAt: string
  recordedAt: string
  supersedes: string | null
  /**
   * A host receipt awaits delivery until the server acknowledges this exact value
   * or a committed handoff ends its source incarnation. The observation remains.
   * POD-737 moves delivery onto this field; POD-415 imports it without deleting
   * the load-bearing legacy receipt file.
   */
  pendingServerAck?: { nativeKind: string; value: string }
  receipt?: NonNullable<Extract<DaemonMessage, { type: 'sessionResumeRef' }>['receipt']>
  /** Unknown future fields are retained by read-modify-write. */
  [key: string]: unknown
}

/**
 * Historical delegation observations are retained as evidence, never used as
 * the current server-authored record. `grantedScope` is the declared left-hand operand; no rights,
 * capability, permission, role, grant list or cached allow-bit belongs here.
 */
export interface BindingDelegationObservation {
  observationId: string
  actor: AgentIdentityId
  onBehalfOf: UserId
  grantedScope: DelegationScope
  parentBindingId: SessionId | null
  observedAt: string
  recordedAt: string
  supersedes: string | null
  retired: boolean
  [key: string]: unknown
}

export interface BindingTransfer {
  transferId: string
  side: 'source' | 'target'
  phase: 'claimed' | 'committed' | 'aborted'
  fromMachineId: MachineId
  toMachineId: MachineId
  claimedAt: string
  settledAt: string | null
  /** State restored when a claim aborts. `null` means no row predated import. */
  priorState: BindingState | null
  /**
   * The whole committed source record a return adoption claimed over
   * (POD-7534). An abort of that claim restores it exactly (only the transition
   * receipts carry forward), so the record is that handoff history again.
   */
  priorBinding?: SessionBindingRecord
}
export interface BindingTransitionReceipt {
  transitionId: string
  event: SessionBindingEvent
  recordedAt: string
  /**
   * The identity reference that won one reattach generation. It contains no
   * rights or capability result; policy is re-run before every transition.
   * Keeping the accepted reference makes a same-generation retry deterministic
   * across daemon restart and leaves POD-644 a durable CAS hook to extend.
   */
  reattachClaim?: {
    principal: BindingSpawnPrincipal
    requestedGeneration: number
    attemptId: string | null
  }
}

/** A server-arbitrated collision between exact observations on live bindings.
 * The marker is append-only evidence: it never clears either observation and
 * the pending receipt remains queued until a later explicit resolution. */
export interface BindingConflictMarker {
  conflictId: string
  channel: BindingObservationChannel
  value: string
  conflictingSessionIds: SessionId[]
  observedAt: string
  recordedAt: string
  resolvedAt: string | null
}

export interface SessionBindingRecord {
  schemaVersion: 1
  sessionId: SessionId
  conversationId: ConversationId | null
  agentKind: AgentKind
  claimantMachineId: MachineId
  attemptId: string | null
  observationGeneration: number
  observations: BindingObservation[]
  delegation?: SessionDelegation
  delegationHistory: BindingDelegationObservation[]
  transitionHistory: BindingTransitionReceipt[]
  conflictHistory: BindingConflictMarker[]
  transfer: BindingTransfer | null
  state: BindingState
  createdAt: string
  retiredAt: string | null
  /** Expand-only pending terminal receipts; no byte-position baseline. */
  terminalProofWatches?: TerminalProofWatch[]
  /** Unknown future fields are retained by read-modify-write. */
  [key: string]: unknown
}

export interface LegacyBindingSnapshot {
  sessionId: SessionId
  agentKind: AgentKind
  attemptId?: string | null
  conversationId?: ConversationId | null
  observationGeneration?: number
  /** `control/session.ts`: the exact durable host alias and server-supplied pins. */
  control?: {
    durableLabel?: string
    cwd?: string
    resume?: { kind: string; value: string }
  }
  /** `session-observers.ts`: the current lease/provider identity. */
  observer?: {
    /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
    providerSessionId?: string | null
    resumeKind?: string
    pathHint?: string
  }
  /** Adapter-owned native-store and worktree pins. */
  adapter?: {
    nativeId?: string
    resumeKind?: string
    transcriptPath?: string
    rolloutPath?: string
    cwd?: string
    worktreePin?: string
  }
}

export interface LegacyMigrationInventory {
  sessionObservers: number
  controlSessions: number
  adapterPins: number
  daemonIdentityFiles: number
  codexReceipts: number
  codexReceiptClaims: number
}

interface LegacyMigrationResult {
  completedAt: string
  sourceStateDir: string
  inventory: LegacyMigrationInventory
}

interface StoreManifestV1 {
  schemaVersion: 1
  createdAt: string
  [key: string]: unknown
}

interface StoreManifestV2 {
  schemaVersion: 2
  createdAt: string
  legacyMigration: LegacyMigrationResult | null
  [key: string]: unknown
}

export interface CodexReceiptFoldResult {
  completedAt: string
  sourceReceiptDir: string
  inventory: { receipts: number; claims: number }
}

interface StoreManifestV3 {
  schemaVersion: 3
  createdAt: string
  legacyMigration: LegacyMigrationResult | null
  codexReceiptFold: CodexReceiptFoldResult | null
  [key: string]: unknown
}

export interface OpenBindingStoreOptions {
  /** The store itself, normally `<instance-state>/runtime/session-bindings`. */
  dir: string
  /** Real daemon state root containing machine.json and runtime receipt spools. */
  legacyStateDir?: string
  /** Live in-memory facts harvested at cutover; absent on later boots. */
  legacyBindings?: readonly LegacyBindingSnapshot[]
  /** Authenticated server ownership for each legacy session; missing owners fail closed. */
  legacyDelegationForSession?: (sessionId: SessionId) => SessionDelegation | undefined

  /** Runtime/fixture override for the SP-15aa receipt directory. */
  codexReceiptDir?: string
  now?: () => string
}

export interface EnsureBindingInput {
  sessionId: SessionId
  agentKind: AgentKind
  claimantMachineId: MachineId
  attemptId?: string | null
  conversationId?: ConversationId | null
  observationGeneration?: number
  delegation?: SessionDelegation
  createdAt?: string
}

export interface ObserveBindingInput {
  sessionId: SessionId
  channel: BindingObservationChannel
  value: string | null
  nativeKind?: string
  confidence: ObservationConfidence
  source: ObservationSource
  observedAt: string
  pendingServerAck?: { nativeKind: string; value: string }
}

/** The delegation operand that crosses hosts. This is identity, not authority:
 * importing it must never replace the human with the importing principal, and
 * no resolved permission/capability is representable here. */
export interface BindingAdoptDelegation {
  actor: AgentIdentityId
  onBehalfOf: UserId | null
  grantedScope: DelegationScope
  parentBindingId: SessionId | null
}

/** Native ids and paths are re-observed on the target at import time. */
export interface BindingAdoptObservation {
  channel: BindingObservationChannel
  value: string
  nativeKind?: string
}

export interface BindingAdoption {
  agentKind: AgentKind
  observationGeneration: number
  delegation: BindingAdoptDelegation
  serverDelegation?: SessionDelegation
  observations: readonly BindingAdoptObservation[]
}
/**
 * The complete binding event vocabulary. `adopt` is intentionally present even
 * though POD-644 owns the control-plane import choreography: callers can depend
 * on one closed event set without retrofitting a sixth arm later.
 */
export const SESSION_BINDING_EVENTS = [
  'spawn',
  'reattach',
  'hook-repin',
  'headless-allocation',
  'adopt',
  'retire',
  'recover',
] as const
export type SessionBindingEvent = (typeof SESSION_BINDING_EVENTS)[number]

/** Hook and process ownership are sibling evidence sources for ONE repin event. */
export type RepinEvidenceSource = 'hook-receipt' | 'process-ownership-receipt'

/**
 * The result of POD-1079's live machine-use check. The binding state machine
 * consumes this answer; it never owns or reconstructs the fleet ACL.
 */
export type BindingMachineAccess = 'allowed' | 'denied' | 'unreachable'
/** Authorization above arbitration collapses invisible and nonexistent rows. */
export type BindingSessionAccess = 'allowed' | 'not-found'

export type BindingSpawnPrincipal =
  | { kind: 'user'; userId: UserId }
  | { kind: 'agent'; parentBindingId: SessionId }
  | { kind: 'system' }

interface BindingTransitionBase {
  sessionId: SessionId
  /** Stable retry key. A repeat returns the already-materialized result. */
  transitionId: string
}

export type SessionBindingTransition =
  | (BindingTransitionBase & {
      event: 'spawn'
      delegation?: SessionDelegation
      agentKind: AgentKind
      claimantMachineId: MachineId
      machineAccess: BindingMachineAccess
      principal: BindingSpawnPrincipal
      /** The narrow task default: the issue subtree, or `none` for an issueless session. */
      issueId?: import('@podium/model').IssueId
      /** An override is authority input only after the existing confirmation path accepted it. */
      requestedScope?: DelegationScope
      scopeOverrideConfirmed?: boolean
      /** A respawn of an existing session (resurrect), not a birth — see the
       *  `spawn` case for what it changes about an already-present binding. */
      relaunch?: boolean
      attemptId?: string | null
      observationGeneration?: number
      createdAt?: string
    })
  | (BindingTransitionBase & {
      event: 'reattach'
      delegation?: SessionDelegation
      claimantMachineId: MachineId
      machineAccess: BindingMachineAccess
      sessionAccess: BindingSessionAccess
      /** Server-authored from the authenticated transport principal. */
      principal: BindingSpawnPrincipal
      requestedGeneration: number
      attemptId?: string | null
      /** Needed only to ADOPT a survivor that has no record yet — see `adopt`. */
      agentKind?: AgentKind
      /** Server-authored owner of a session minted before the binding store
       *  existed. Present = adopt the survivor under this identity instead of
       *  refusing it as unknown (POD-1647). */
      adopt?: { ownerUserId: UserId; issueId?: import('@podium/model').IssueId }
    })
  | (BindingTransitionBase & {
      event: 'hook-repin'
      evidenceSource: RepinEvidenceSource
      value: string
      nativeKind: string
      observedAt: string
      /** A known predecessor makes succession ordered; absence makes two exact heads conflict. */
      supersedesObservationId?: string
      pendingServerAck?: { nativeKind: string; value: string }
    })
  | (BindingTransitionBase & {
      event: 'headless-allocation'
      attemptId: string
      nativeKind: string
      observedAt: string
      /** Missing means the attempt exited before allocating a native conversation. */
      value?: string
    })
  | (BindingTransitionBase & {
      event: 'adopt'
      machineAccess: BindingMachineAccess
      transferId: string
      role: 'source' | 'target'
      phase: 'claim' | 'commit' | 'abort' | 'launch'
      fromMachineId: MachineId
      toMachineId: MachineId
      at: string
      /** Required only for the target claim, after native artifacts are placed. */
      adoption?: BindingAdoption
      /** A launch creates a new host-local attempt, never a new delegation. */
      attemptId?: string
    })
  | (BindingTransitionBase & {
      event: 'retire'
      retiredAt: string
    })
  | (BindingTransitionBase & {
      /**
       * THE DAEMON PICKS A SURVIVING SESSION UP AGAIN BY ITSELF (POD-7684), after its own
       * restart and with or without a link. No server verdict comes with it: the recovery runs
       * under the verdict the binding last held, and a change of permission is the server's to
       * act on when it applies the daemon's list. Only a binding this machine claims, and that is
       * not retired or moving, is recovered.
       */
      event: 'recover'
      claimantMachineId: MachineId
      /** The generation the recovered observer runs under: the highest the daemon knows plus one. */
      observationGeneration: number
    })

export type BindingTransitionRejection =
  | 'binding-exists'
  | 'binding-missing'
  | 'binding-retired'
  | 'scope-widening-denied'
  | 'parent-binding-missing'
  | 'delegation-missing'
  | 'delegation-revision-conflict'
  | 'parent-delegation-missing'
  | 'delegating-human-mismatch'
  | 'stale-generation'
  | 'claimant-mismatch'
  | 'transfer-conflict'
  | 'adoption-missing'
  | 'adoption-identity-mismatch'
  | 'unsupported-agent-transition'

/**
 * Terminal placement refusals are separate union arms. A caller cannot mistake
 * "you do not have access" for an offline host or an empty machine list.
 */
export type SessionBindingTransitionOutcome =
  | {
      status: 'applied' | 'unchanged'
      event: SessionBindingEvent
      binding: SessionBindingRecord
    }
  | {
      status: 'denied'
      event: 'spawn' | 'reattach' | 'adopt'
      reason: 'machine-use-denied'
      terminal: true
    }
  | {
      status: 'denied'
      event: 'reattach'
      reason: 'not-found' | 'not-claimant'
      terminal: true
    }
  | {
      status: 'unreachable'
      event: 'spawn' | 'reattach' | 'adopt'
      reason: 'machine-unreachable'
      terminal: true
    }
  | {
      status: 'rejected'
      event: SessionBindingEvent
      reason: BindingTransitionRejection
      terminal: true
    }
  | {
      status: 'redundant'
      event: 'reattach'
      binding: SessionBindingRecord
    }

export class BindingStoreVersionError extends Error {
  constructor(
    readonly found: number,
    readonly supported: number,
  ) {
    super(`binding store schema version ${found} is newer than supported version ${supported}`)
    this.name = 'BindingStoreVersionError'
  }
}

export class LegacyBindingMigrationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LegacyBindingMigrationError'
  }
}

export class BindingStoreAuthoritySnapshotError extends Error {
  constructor(readonly paths: readonly string[]) {
    super(`binding store contains forbidden authorization snapshot fields: ${paths.join(', ')}`)
    this.name = 'BindingStoreAuthoritySnapshotError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const AUTHORITY_SNAPSHOT_KEY =
  /capabilit|effectiveright|rights?|permission|privileg|entitlement|grant|role|acl/i

function assertNoAuthoritySnapshot(value: unknown): void {
  const paths: string[] = []
  const walk = (candidate: unknown, path = ''): void => {
    if (Array.isArray(candidate)) {
      candidate.forEach((entry) => {
        walk(entry, `${path}[]`)
      })
      return
    }
    if (!isRecord(candidate)) return
    for (const [key, child] of Object.entries(candidate)) {
      const childPath = path ? `${path}.${key}` : key
      // The declared scope is the left operand of live authorization, not its
      // resolved result. It is the one authority-shaped key the schema permits.
      if (key !== 'grantedScope' && AUTHORITY_SNAPSHOT_KEY.test(key)) paths.push(childPath)
      walk(child, childPath)
    }
  }
  walk(value)
  if (paths.length > 0) throw new BindingStoreAuthoritySnapshotError(paths)
}

function requiredString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${path} must be non-empty`)
  return value
}

function optionalNullableString(value: unknown, path: string): string | null {
  if (value === null) return null
  return requiredString(value, path)
}

function parseObservation(value: unknown, index: number): BindingObservation {
  if (!isRecord(value)) throw new Error(`observations[${index}] must be an object`)
  const channel = requiredString(value.channel, `observations[${index}].channel`)
  const confidence = value.confidence
  if (confidence !== 'exact' && confidence !== 'heuristic') {
    throw new Error(`observations[${index}].confidence is invalid`)
  }
  const source = requiredString(value.source, `observations[${index}].source`)
  return {
    ...value,
    observationId: requiredString(value.observationId, `observations[${index}].observationId`),
    channel: channel as BindingObservationChannel,
    value: optionalNullableString(value.value, `observations[${index}].value`),
    confidence,
    source: source as ObservationSource,
    observedAt: requiredString(value.observedAt, `observations[${index}].observedAt`),
    recordedAt: requiredString(value.recordedAt, `observations[${index}].recordedAt`),
    supersedes:
      value.supersedes === null
        ? null
        : requiredString(value.supersedes, `observations[${index}].supersedes`),
  }
}

function parseDelegation(value: unknown, index: number): BindingDelegationObservation {
  if (!isRecord(value)) throw new Error(`delegationHistory[${index}] must be an object`)
  const parsed = AgentDelegation.parse({
    agentIdentity: value.actor,
    onBehalfOf: value.onBehalfOf,
    scope: value.grantedScope,
    parentAgentIdentity: null,
    createdAt: value.observedAt,
  })
  if (typeof value.retired !== 'boolean') {
    throw new Error(`delegationHistory[${index}].retired must be boolean`)
  }
  return {
    ...value,
    observationId: requiredString(value.observationId, `delegationHistory[${index}].observationId`),
    actor: parsed.agentIdentity,
    onBehalfOf: parsed.onBehalfOf,
    grantedScope: parsed.scope,
    parentBindingId:
      value.parentBindingId === null
        ? null
        : asSessionId(
            requiredString(value.parentBindingId, `delegationHistory[${index}].parentBindingId`),
          ),
    observedAt: parsed.createdAt,
    recordedAt: requiredString(value.recordedAt, `delegationHistory[${index}].recordedAt`),
    supersedes:
      value.supersedes === null
        ? null
        : requiredString(value.supersedes, `delegationHistory[${index}].supersedes`),
    retired: value.retired,
  }
}

function parseBindingPrincipal(value: unknown, path: string): BindingSpawnPrincipal {
  if (!isRecord(value)) throw new Error(`${path} must be an object`)
  switch (value.kind) {
    case 'user':
      return { kind: 'user', userId: asUserId(requiredString(value.userId, `${path}.userId`)) }
    case 'agent':
      return {
        kind: 'agent',
        parentBindingId: asSessionId(
          requiredString(value.parentBindingId, `${path}.parentBindingId`),
        ),
      }
    case 'system':
      return { kind: 'system' }
    default:
      throw new Error(`${path}.kind is invalid`)
  }
}

function parseBinding(value: unknown): SessionBindingRecord {
  if (!isRecord(value)) throw new Error('binding must be an object')
  const version = value.schemaVersion
  if (typeof version !== 'number') throw new Error('binding schemaVersion must be a number')
  if (version > SESSION_BINDING_SCHEMA_VERSION) {
    throw new BindingStoreVersionError(version, SESSION_BINDING_SCHEMA_VERSION)
  }
  if (version !== SESSION_BINDING_SCHEMA_VERSION) {
    throw new Error(`unsupported binding schema version ${version}`)
  }
  assertNoAuthoritySnapshot(value)
  const state = value.state
  if (
    !['unbound', 'bound', 'conflicted', 'exporting', 'adopting', 'exported', 'retired'].includes(
      String(state),
    )
  ) {
    throw new Error('binding state is invalid')
  }
  if (!Array.isArray(value.observations)) throw new Error('binding observations must be an array')
  if (!Array.isArray(value.delegationHistory)) {
    throw new Error('binding delegationHistory must be an array')
  }
  if (value.transitionHistory !== undefined && !Array.isArray(value.transitionHistory)) {
    throw new Error('binding transitionHistory must be an array')
  }
  if (value.conflictHistory !== undefined && !Array.isArray(value.conflictHistory)) {
    throw new Error('binding conflictHistory must be an array')
  }
  const observationGeneration = value.observationGeneration
  if (!Number.isSafeInteger(observationGeneration) || Number(observationGeneration) < 0) {
    throw new Error('binding observationGeneration must be a non-negative integer')
  }
  return {
    ...value,
    schemaVersion: 1,
    sessionId: asSessionId(requiredString(value.sessionId, 'binding.sessionId')),
    conversationId:
      value.conversationId === null
        ? null
        : (requiredString(value.conversationId, 'binding.conversationId') as ConversationId),
    agentKind: requiredString(value.agentKind, 'binding.agentKind') as AgentKind,
    claimantMachineId: asMachineId(
      requiredString(value.claimantMachineId, 'binding.claimantMachineId'),
    ),
    attemptId: optionalNullableString(value.attemptId, 'binding.attemptId'),
    observationGeneration: Number(observationGeneration),
    observations: value.observations.map(parseObservation),
    ...(value.delegation ? { delegation: SessionDelegation.parse(value.delegation) } : {}),
    delegationHistory: value.delegationHistory.map(parseDelegation),
    transitionHistory: ((value.transitionHistory ?? []) as unknown[]).map((entry, index) => {
      if (!isRecord(entry)) throw new Error(`transitionHistory[${index}] must be an object`)
      const event = requiredString(entry.event, `transitionHistory[${index}].event`)
      if (!(SESSION_BINDING_EVENTS as readonly string[]).includes(event)) {
        throw new Error(`transitionHistory[${index}].event is invalid`)
      }
      const reattachClaim = entry.reattachClaim
      if (reattachClaim !== undefined && !isRecord(reattachClaim)) {
        throw new Error(`transitionHistory[${index}].reattachClaim must be an object`)
      }
      const requestedGeneration = reattachClaim?.requestedGeneration
      if (
        requestedGeneration !== undefined &&
        (!Number.isSafeInteger(requestedGeneration) || Number(requestedGeneration) < 0)
      ) {
        throw new Error(
          `transitionHistory[${index}].reattachClaim.requestedGeneration must be a non-negative integer`,
        )
      }
      return {
        ...entry,
        transitionId: requiredString(
          entry.transitionId,
          `transitionHistory[${index}].transitionId`,
        ),
        event: event as SessionBindingEvent,
        recordedAt: requiredString(entry.recordedAt, `transitionHistory[${index}].recordedAt`),
        ...(reattachClaim
          ? {
              reattachClaim: {
                principal: parseBindingPrincipal(
                  reattachClaim.principal,
                  `transitionHistory[${index}].reattachClaim.principal`,
                ),
                requestedGeneration: Number(requestedGeneration),
                attemptId: optionalNullableString(
                  reattachClaim.attemptId,
                  `transitionHistory[${index}].reattachClaim.attemptId`,
                ),
              },
            }
          : {}),
      }
    }),
    conflictHistory: ((value.conflictHistory ?? []) as unknown[]).map((entry, index) => {
      if (!isRecord(entry)) throw new Error(`conflictHistory[${index}] must be an object`)
      const channel = requiredString(entry.channel, `conflictHistory[${index}].channel`)
      if (
        !(
          [
            'resume-ref',
            'provider-session',
            'transcript-path',
            'rollout-path',
            'process-ownership',
            'cwd',
            'worktree-pin',
          ] as readonly string[]
        ).includes(channel)
      ) {
        throw new Error(`conflictHistory[${index}].channel is invalid`)
      }
      const ids = entry.conflictingSessionIds
      if (!Array.isArray(ids))
        throw new Error(`conflictHistory[${index}].conflictingSessionIds must be an array`)
      return {
        conflictId: requiredString(entry.conflictId, `conflictHistory[${index}].conflictId`),
        channel: channel as BindingObservationChannel,
        value: requiredString(entry.value, `conflictHistory[${index}].value`),
        conflictingSessionIds: ids.map((id, idIndex) =>
          asSessionId(
            requiredString(id, `conflictHistory[${index}].conflictingSessionIds[${idIndex}]`),
          ),
        ),
        observedAt: requiredString(entry.observedAt, `conflictHistory[${index}].observedAt`),
        recordedAt: requiredString(entry.recordedAt, `conflictHistory[${index}].recordedAt`),
        resolvedAt: optionalNullableString(
          entry.resolvedAt,
          `conflictHistory[${index}].resolvedAt`,
        ),
      }
    }),
    transfer: (value.transfer ?? null) as BindingTransfer | null,
    state: state as BindingState,
    createdAt: requiredString(value.createdAt, 'binding.createdAt'),
    retiredAt: optionalNullableString(value.retiredAt, 'binding.retiredAt'),
  }
}

function stableEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function bindsNativeArtifact(channel: BindingObservationChannel): boolean {
  return (
    channel === 'resume-ref' ||
    channel === 'provider-session' ||
    channel === 'transcript-path' ||
    channel === 'rollout-path' ||
    channel === 'process-ownership'
  )
}

function machineAccessOutcome(
  event: 'spawn' | 'reattach' | 'adopt',
  access: BindingMachineAccess,
): Extract<SessionBindingTransitionOutcome, { status: 'denied' | 'unreachable' }> | null {
  if (access === 'denied') {
    return { status: 'denied', event, reason: 'machine-use-denied', terminal: true }
  }
  if (access === 'unreachable') {
    return { status: 'unreachable', event, reason: 'machine-unreachable', terminal: true }
  }
  return null
}

function withTransitionReceipt(
  binding: SessionBindingRecord,
  transition: SessionBindingTransition,
  recordedAt: string,
): SessionBindingRecord {
  const receipt: BindingTransitionReceipt = {
    transitionId: transition.transitionId,
    event: transition.event,
    recordedAt,
    ...(transition.event === 'reattach'
      ? {
          reattachClaim: {
            principal: transition.principal,
            requestedGeneration: transition.requestedGeneration,
            attemptId: transition.attemptId ?? null,
          },
        }
      : {}),
  }
  return {
    ...binding,
    transitionHistory: [...binding.transitionHistory, receipt],
  }
}

/**
 * A fresh binding record. TWO events mint one: `spawn`, where the session is
 * born here, and `reattach` adopting a survivor that predates this store
 * (POD-1647). They must produce the same shape — a survivor adopted into a
 * subtly different record is a divergence nothing downstream would report — so
 * the construction lives here rather than inline at each site.
 */
function newBindingRecord(input: {
  sessionId: SessionId
  agentKind: AgentKind
  claimantMachineId: MachineId
  attemptId?: string | null
  observationGeneration?: number
  createdAt: string
  recordedAt: string
  delegation: SessionDelegation
}): SessionBindingRecord {
  return {
    schemaVersion: 1,
    sessionId: input.sessionId,
    conversationId: null,
    agentKind: input.agentKind,
    claimantMachineId: input.claimantMachineId,
    attemptId: input.attemptId ?? null,
    observationGeneration: input.observationGeneration ?? 1,
    observations: [],
    delegation: input.delegation,
    delegationHistory: [],
    transitionHistory: [],
    conflictHistory: [],
    transfer: null,
    state: 'unbound',
    createdAt: input.createdAt,
    retiredAt: null,
  }
}

function transitionRejected(
  event: SessionBindingEvent,
  reason: BindingTransitionRejection,
): SessionBindingTransitionOutcome {
  return { status: 'rejected', event, reason, terminal: true }
}

export interface BindingOwnershipClaim {
  sessionId: SessionId
  machineId: MachineId
  transferId: string
  role: 'source' | 'target'
  phase: BindingTransfer['phase']
}

/**
 * Authority-free ordering of two durable cross-host claims. For one transfer,
 * an imported target outranks its exporting source: target claim is written
 * only after files and native artifacts landed, while the source claim is
 * already non-live. Unrelated crashed transfers use the server-minted transfer
 * id as a stable tie-breaker; machine clocks are deliberately absent.
 *
 * This answers only WHO owns the binding. The returned claimant must still
 * pass a live machine-use check at its first apply.
 */
export function arbitrateBindingOwnership(
  left: BindingOwnershipClaim,
  right: BindingOwnershipClaim,
): BindingOwnershipClaim {
  if (left.sessionId !== right.sessionId) {
    throw new Error('cannot arbitrate bindings for different sessions')
  }
  const rank = (claim: BindingOwnershipClaim): number => {
    if (claim.phase === 'aborted') return 0
    if (claim.role === 'target') return claim.phase === 'committed' ? 4 : 3
    return claim.phase === 'committed' ? 2 : 1
  }
  // An aborted claim is a dead right under every transfer id. Lexical ordering
  // exists only to choose among still-live competing transfers.
  if (left.phase === 'aborted' && right.phase !== 'aborted') return right
  if (right.phase === 'aborted' && left.phase !== 'aborted') return left
  if (left.transferId === right.transferId) {
    const delta = rank(left) - rank(right)
    if (delta !== 0) return delta > 0 ? left : right
  }
  const leftKey = `${left.transferId}\u0000${left.machineId}\u0000${left.role}`
  const rightKey = `${right.transferId}\u0000${right.machineId}\u0000${right.role}`
  return leftKey >= rightKey ? left : right
}

function fileStem(sessionId: SessionId): string {
  return Buffer.from(sessionId, 'utf8').toString('base64url')
}

async function atomicJsonWrite(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  await rename(tmp, path)
  await chmod(path, 0o600)
}

async function atomicBindingWrite(path: string, value: SessionBindingRecord): Promise<void> {
  assertNoAuthoritySnapshot(value)
  await atomicJsonWrite(path, value)
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8')) as unknown
}

function parseManifest(value: unknown): StoreManifestV1 | StoreManifestV2 | StoreManifestV3 {
  if (!isRecord(value)) throw new Error('binding store manifest must be an object')
  if (!Number.isSafeInteger(value.schemaVersion)) {
    throw new Error('binding store manifest schemaVersion must be an integer')
  }
  const version = Number(value.schemaVersion)
  if (version > BINDING_STORE_SCHEMA_VERSION) {
    throw new BindingStoreVersionError(version, BINDING_STORE_SCHEMA_VERSION)
  }
  if (version !== 1 && version !== 2 && version !== 3)
    throw new Error(`unsupported binding store version ${version}`)
  return {
    ...value,
    schemaVersion: version,
    createdAt: requiredString(value.createdAt, 'manifest.createdAt'),
    ...(version >= 2
      ? { legacyMigration: (value.legacyMigration ?? null) as LegacyMigrationResult | null }
      : {}),
    ...(version === 3
      ? { codexReceiptFold: (value.codexReceiptFold ?? null) as CodexReceiptFoldResult | null }
      : {}),
  } as StoreManifestV1 | StoreManifestV2 | StoreManifestV3
}

async function readDirectory(dir: string): Promise<Dirent<string>[]> {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/** The spooled Codex receipt and claim files a session still has in `dir`. */
async function spooledReceiptNames(dir: string, sessionId: SessionId): Promise<string[]> {
  return (await readDirectory(dir))
    .filter((entry) => {
      const match = RECEIPT_NAME.exec(entry.name) ?? CLAIM_NAME.exec(entry.name)
      return entry.isFile() && match?.[1] === sessionId
    })
    .map((entry) => entry.name)
}

interface LegacyReceipt {
  sessionId: SessionId
  nativeId: string
  processOwned: boolean
  claimed: boolean
  pendingServerAck: boolean
  observedAt: string
}

async function legacyReceipts(dir: string): Promise<LegacyReceipt[]> {
  const receipts: Omit<LegacyReceipt, 'pendingServerAck'>[] = []
  for (const entry of await readDirectory(dir)) {
    if (!entry.isFile()) continue
    const regular = RECEIPT_NAME.exec(entry.name)
    const claim = CLAIM_NAME.exec(entry.name)
    const session = regular?.[1] ?? claim?.[1]
    if (!session) continue
    const path = join(dir, entry.name)
    try {
      const payload = await readJson(path)
      if (!isRecord(payload)) continue
      const nativeId = requiredString(payload.session_id, `${path}.session_id`)
      const info = await stat(path)
      receipts.push({
        sessionId: asSessionId(session),
        nativeId,
        processOwned: payload.hook_event_name === 'PodiumProcessBinding',
        claimed: Boolean(claim),
        observedAt: info.mtime.toISOString(),
      })
    } catch {
      // The shipped spool reader ignored malformed files. Migration mirrors that
      // tolerance; the retired directory is removed after valid facts are durable.
    }
  }
  const sessionsWithRegularReceipt = new Set(
    receipts.filter((receipt) => !receipt.claimed).map((receipt) => receipt.sessionId),
  )
  return receipts
    .map((receipt) => ({
      ...receipt,
      // The retired spool recovered a lone crash-claim, but discarded it when
      // a newer regular receipt already existed for the same session. Keep the
      // claim as history without replaying it over the newer observation.
      pendingServerAck: !receipt.claimed || !sessionsWithRegularReceipt.has(receipt.sessionId),
    }))
    .sort(
      (a, b) =>
        a.observedAt.localeCompare(b.observedAt) ||
        a.sessionId.localeCompare(b.sessionId) ||
        a.nativeId.localeCompare(b.nativeId),
    )
}

async function daemonMachineId(stateDir: string): Promise<MachineId | null> {
  try {
    const payload = readMachineState(stateDir)
    return isRecord(payload) && typeof payload.machineId === 'string' && payload.machineId
      ? asMachineId(payload.machineId)
      : null
  } catch {
    return null
  }
}

function migrationObservationId(parts: readonly string[]): string {
  return `legacy:${createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 24)}`
}

function committedSourceExport(binding: SessionBindingRecord): boolean {
  const transfer = binding.transfer
  return (
    binding.state === 'exported' &&
    binding.attemptId === null &&
    transfer?.side === 'source' &&
    transfer.phase === 'committed' &&
    transfer.fromMachineId === binding.claimantMachineId &&
    typeof transfer.toMachineId === 'string' &&
    transfer.toMachineId.length > 0 &&
    transfer.toMachineId !== binding.claimantMachineId &&
    typeof transfer.transferId === 'string' &&
    transfer.transferId.length > 0 &&
    typeof transfer.claimedAt === 'string' &&
    transfer.claimedAt.length > 0 &&
    typeof transfer.settledAt === 'string' &&
    transfer.settledAt.length > 0
  )
}

/**
 * A committed source no longer delivers native receipts: its attempt has ended
 * and execution has moved to a new machine incarnation. Keep the observations'
 * evidence, but retire delivery markers stamped for this source and generation.
 * Untagged, foreign or newer evidence still needs its ordinary resolution.
 * Also used read-only for exports written before source commit did this (POD-8780).
 */
function retireExportedReceiptDelivery(binding: SessionBindingRecord): BindingObservation[] {
  if (!committedSourceExport(binding)) return binding.observations
  return binding.observations.map((observation) => {
    const { pendingServerAck, receipt } = observation
    if (
      !pendingServerAck ||
      !receipt ||
      receipt.machineId !== binding.claimantMachineId ||
      receipt.ownerId !== binding.delegation?.onBehalfOf ||
      !Number.isSafeInteger(receipt.observerGeneration) ||
      receipt.observerGeneration < 0 ||
      receipt.observerGeneration > binding.observationGeneration ||
      pendingServerAck.nativeKind !== observation.nativeKind ||
      pendingServerAck.value !== observation.value
    )
      return observation
    const { pendingServerAck: _pending, ...retained } = observation
    return retained
  })
}

/**
 * The typed messages of a moved session that are still open HERE (POD-9594). A message typed
 * before the committed move claimed the session went into the program that move stopped, and the
 * move ends its watch: no daemon can close it while the session is away, and a return does not
 * take it along, since the history then holds other prompts that could be taken for it. The
 * message keeps the outcome it has. Anything typed after the claim, or undated, was typed by
 * something the move did not stop, and still holds.
 */
function openProofWatches(binding: SessionBindingRecord): TerminalProofWatch[] {
  const watches = binding.terminalProofWatches ?? []
  if (!committedSourceExport(binding)) return watches
  const claimedAt = Date.parse(binding.transfer?.claimedAt ?? '')
  return watches.filter((watch) => !(Date.parse(watch.typingStartedAt) < claimedAt))
}

export class BindingStore {
  private confirmedMachineId: MachineId | undefined
  private recoveryGeneration = 0
  private recovery = new Map<SessionId, BindingRecoveryState>()
  private recoveryReasons = new Map<SessionId, string>()
  private closedBindings = new Set<SessionId>()
  /** Parsed evidence from this connect inventory, never execution authority. */
  private inventoriedExports = new Map<SessionId, InventoriedExport>()
  /** What the last inventory read in each binding file, and the file version it read it from. */
  private inventoriedFiles = new Map<SessionId, InventoriedFile>()
  /** History ids this connect's server facts authorized for retirement (POD-7534). */
  private retirementAuthorized = new Set<SessionId>()
  /** The placement this connect's server facts disclosed for each history id. */
  private historyPlacements = new Map<SessionId, MachineId>()
  /** Return adoptions claimed over history, until they commit or abort. */
  private returnAdoptions = new Map<SessionId, { seen: InventoriedExport; placement: MachineId }>()
  private receiptDir: string | undefined
  private sourceProcessProbe: ((id: SessionId) => Promise<boolean>) | undefined

  /**
   * The host's live-process probe, required before a return adoption may claim
   * over handoff history. Without one, returns keep the history refusal.
   */
  setSourceProcessProbe(probe: (id: SessionId) => Promise<boolean>): void {
    this.sourceProcessProbe = probe
  }

  /**
   * Whether a target claim would pass BOTH history gates now: addressing, and the
   * record, evidence, spool and live-process checks. The import runs this before
   * it touches any file, because unpacking resets the retained worktree and
   * overwrites the transcript. True for an id this store does not fence at all;
   * the write chain runs every check again when the claim itself arrives.
   */
  async admitsTargetClaim(input: SessionBindingTransition): Promise<boolean> {
    return (await this.targetClaimRefusal(input)) === undefined
  }

  /** {@link admitsTargetClaim}, saying which check refuses; undefined when none does. */
  async targetClaimRefusal(
    input: SessionBindingTransition,
  ): Promise<ReturnAdoptionRefusal | undefined> {
    if (!this.isQuarantined(input.sessionId)) return undefined
    const gate = this.returnAdoptionGate(input)
    const refusal =
      typeof gate === 'string'
        ? gate
        : await this.serialized(input.sessionId, async () => {
            try {
              return await this.returnAdoptionRefusal(input, gate, await this.read(input.sessionId))
            } catch {
              return 'check-failed' as const
            }
          })
    if (refusal) log.warn('a returning session was refused', { reason: refusal })
    return refusal
  }

  private malformedBindings = new Set<SessionId>()

  /** History keeps the same execution fence as unresolved recovery. */
  isQuarantined(sessionId: SessionId): boolean {
    const state = this.recovery.get(sessionId)
    return state === 'quarantined' || state === 'retained-handoff-history'
  }

  get quarantinedCount(): number {
    return [...this.recovery.values()].filter((state) => state === 'quarantined').length
  }

  private setRecovery(
    id: SessionId,
    state: BindingRecoveryState | undefined,
    reason: string,
  ): void {
    if (state === undefined) this.recovery.delete(id)
    else this.recovery.set(id, state)
    const previous = this.recoveryReasons.get(id)
    const next =
      state === 'quarantined' || state === 'retained-handoff-history' ? reason : undefined
    if (previous === next) return
    if (next === undefined) this.recoveryReasons.delete(id)
    else this.recoveryReasons.set(id, next)
    // Machine-wide diagnostics carry reasons only. Session identities and local
    // transfer evidence must not escape through a machine's health readout/logs.
    log.info('binding recovery status changed', { state: state ?? 'removed', reason })
  }

  /**
   * The sessions with a binding this machine claims that is neither retired nor moved away
   * (POD-7684). Read-only: unlike {@link inventory} it starts no recovery round.
   */
  async activeSessionIds(machineId: MachineId): Promise<SessionId[]> {
    const ids: SessionId[] = []
    for (const entry of await readDirectory(join(this.dir, BINDINGS_DIR))) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const stem = entry.name.slice(0, -5)
      const id = asSessionId(Buffer.from(stem, 'base64url').toString('utf8'))
      if (!id || fileStem(id) !== stem) continue
      const binding = await this.read(id).catch(() => null)
      if (!binding || binding.claimantMachineId !== machineId) continue
      if (binding.state === 'retired' || binding.state === 'exported') continue
      ids.push(id)
    }
    return ids
  }

  async inventory(codexReceiptDir: string): Promise<SessionId[]> {
    const ids = new Set<SessionId>()
    const committedExports = new Map<SessionId, InventoriedExport>()
    const malformed = new Set<SessionId>()
    this.confirmedMachineId = undefined
    const generation = ++this.recoveryGeneration
    for (const entry of await readDirectory(join(this.dir, BINDINGS_DIR))) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const stem = entry.name.slice(0, -5)
      const id = asSessionId(Buffer.from(stem, 'base64url').toString('utf8'))
      if (!id || fileStem(id) !== stem) continue
      ids.add(id)
    }
    for (const id of this.inventoriedFiles.keys()) if (!ids.has(id)) this.inventoriedFiles.delete(id)
    await mapLimit([...ids], INVENTORY_READS, async (id) => {
      try {
        const committed = await this.inventoryFile(id)
        if (committed) committedExports.set(id, committed)
      } catch {
        malformed.add(id)
      }
    })
    for (const receipt of await legacyReceipts(codexReceiptDir)) ids.add(receipt.sessionId)
    if (generation !== this.recoveryGeneration) return [...ids].sort()
    this.inventoriedExports = committedExports
    this.retirementAuthorized.clear()
    this.historyPlacements.clear()
    this.returnAdoptions.clear()
    this.receiptDir = codexReceiptDir
    this.malformedBindings = malformed
    this.recovery = new Map([...ids].map((id) => [id, 'quarantined']))
    for (const id of this.recoveryReasons.keys()) {
      if (!ids.has(id)) this.setRecovery(id, undefined, 'binding removed')
    }
    this.closedBindings.clear()
    return [...ids].sort()
  }

  /**
   * The committed export one binding file holds, if any; throws for a malformed one.
   *
   * THE HELLO WAITS FOR THE INVENTORY, and the server ends a link that sends none within ten
   * seconds. A machine that has run for months holds thousands of these files, hundreds of
   * megabytes, so a reconnect reads only what changed since the last one (POD-9290). Every write
   * renames a new file into place, and even a write in place moves the change time, which no
   * program can set: a file with the same inode, size and times is the one read before. Kept is
   * the answer, never the binding: some tens of bytes a file. A malformed file is never remembered: a read that failed once is tried again.
   */
  private async inventoryFile(id: SessionId): Promise<InventoriedExport | undefined> {
    const info = await stat(this.pathFor(id), { bigint: true }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    if (!info) return undefined
    // Taken before the read: a write in between leaves an older version here, and is read again.
    const version = `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
    const known = this.inventoriedFiles.get(id)
    if (known?.version === version) return known.committed
    this.inventoriedFiles.delete(id)
    const binding = await this.read(id)
    if (!binding) return undefined
    if (binding.sessionId !== id) throw new Error('binding identity mismatch')
    const committed = committedSourceExport(binding)
      ? {
          machineId: binding.claimantMachineId,
          transferId: binding.transfer?.transferId ?? '',
        }
      : undefined
    this.inventoriedFiles.set(id, { version, committed })
    return committed
  }

  confirmInventory(machineId: MachineId, facts?: BindingConfirmations): void {
    this.confirmedMachineId = facts === undefined ? undefined : machineId
    // A missing field means an old server: skip recovery, preserving its behavior.
    this.retirementAuthorized.clear()
    this.historyPlacements.clear()
    if (facts === undefined) {
      for (const id of this.recovery.keys())
        this.setRecovery(id, undefined, 'confirmation unavailable')
      this.closedBindings.clear()
      return
    }
    for (const id of this.recovery.keys()) {
      const fact = facts[id]
      if (fact?.closed) this.closedBindings.add(id)
      else this.closedBindings.delete(id)
      if (!fact?.owner || fact.owner === 'user:sole' || !fact.machineId) {
        this.setRecovery(id, 'quarantined', 'confirmation unavailable')
        continue
      }
      if (fact.closed) {
        this.setRecovery(id, 'quarantined', 'session closed')
        continue
      }
      if (fact.delegation === undefined) {
        this.setRecovery(id, 'quarantined', 'missing delegation')
        continue
      }
      if (this.malformedBindings.has(id)) {
        this.setRecovery(id, 'quarantined', 'malformed state')
        continue
      }
      if (fact.machineId === machineId) {
        this.setRecovery(id, 'confirmed', 'placement confirmed')
        continue
      }
      if (this.inventoriedExports.get(id)?.machineId === machineId) {
        this.setRecovery(id, 'retained-handoff-history', 'retained handoff history')
        this.historyPlacements.set(id, fact.machineId as MachineId)
        if (fact.retireHandoffHistory === true) this.retirementAuthorized.add(id)
      } else {
        this.setRecovery(id, 'quarantined', 'placement mismatch')
      }
    }
  }

  async reapQuarantined(
    hasProcess: (id: SessionId) => Promise<boolean>,
    receiptDir: string,
  ): Promise<void> {
    const generation = this.recoveryGeneration
    for (const id of this.closedBindings) {
      if (!this.isQuarantined(id) || (await hasProcess(id))) continue
      await this.writes.get(id)
      if (
        generation !== this.recoveryGeneration ||
        !this.closedBindings.has(id) ||
        !this.isQuarantined(id)
      )
        return
      await rm(this.pathFor(id), { force: true })
      for (const entry of await readDirectory(receiptDir)) {
        const match = RECEIPT_NAME.exec(entry.name) ?? CLAIM_NAME.exec(entry.name)
        if (entry.isFile() && match?.[1] === id)
          await rm(join(receiptDir, entry.name), { force: true })
      }
      this.setRecovery(id, undefined, 'deletion confirmed')
      this.closedBindings.delete(id)
    }
  }

  /**
   * RETURN ADOPTION OVER HISTORY (POD-7534), first gate, before the write chain.
   * Only a server-authorized target CLAIM of a return handoff to this machine,
   * from the placement this connect's server facts disclosed, for a transfer
   * other than the one that took the session away. Anything else keeps the
   * history refusal.
   */
  private returnAdoptionGate(
    input: SessionBindingTransition,
  ): ReturnAdoptionGate | ReturnAdoptionRefusal {
    if (input.event !== 'adopt' || input.role !== 'target' || input.phase !== 'claim')
      return 'not-a-return-claim'
    if (input.machineAccess !== 'allowed' || !input.adoption?.serverDelegation)
      return 'not-a-return-claim'
    if (this.recovery.get(input.sessionId) !== 'retained-handoff-history')
      return 'not-handoff-history'
    const machineId = this.confirmedMachineId
    const seen = this.inventoriedExports.get(input.sessionId)
    const placement = this.historyPlacements.get(input.sessionId)
    const receiptDir = this.receiptDir
    const probe = this.sourceProcessProbe
    if (!machineId || !seen || !placement || receiptDir === undefined || !probe)
      return 'machine-not-confirmed'
    if (input.toMachineId !== machineId || seen.machineId !== machineId) return 'other-machine'
    if (input.fromMachineId === machineId || input.fromMachineId !== placement)
      return 'other-placement'
    if (input.transferId.length === 0 || input.transferId === seen.transferId)
      return 'same-transfer'
    return { generation: this.recoveryGeneration, seen, placement, receiptDir, probe }
  }

  /** Second gate, inside the write chain: the same re-read checks as retirement, minus retention. */
  private async returnAdoptionRefusal(
    input: SessionBindingTransition,
    gate: ReturnAdoptionGate,
    current: SessionBindingRecord | null,
  ): Promise<ReturnAdoptionRefusal | undefined> {
    const stillHistory = () =>
      gate.generation === this.recoveryGeneration &&
      this.recovery.get(input.sessionId) === 'retained-handoff-history' &&
      this.historyPlacements.get(input.sessionId) === gate.placement
    if (!stillHistory()) return 'reconnected'
    if (
      !current ||
      current.sessionId !== input.sessionId ||
      !committedSourceExport(current) ||
      current.claimantMachineId !== gate.seen.machineId ||
      current.transfer?.transferId !== gate.seen.transferId ||
      current.transitionHistory.some((entry) => entry.transitionId === input.transitionId)
    )
      return 'record-changed'
    if (
      retireExportedReceiptDelivery(current).some((entry) => entry.pendingServerAck !== undefined)
    )
      return 'receipt-unacknowledged'
    if (openProofWatches(current).length > 0) return 'proof-watch-open'
    if ((await spooledReceiptNames(gate.receiptDir, input.sessionId)).length > 0)
      return 'receipt-spooled'
    if (await gate.probe(input.sessionId)) return 'process-alive'
    return stillHistory() ? undefined : 'reconnected'
  }

  /** Lift the history fence for an admitted claim; restore it if that claim aborts. */
  private afterReturnAdoptionStep(
    input: SessionBindingTransition,
    gate: ReturnAdoptionGate | undefined,
    changed: SessionBindingRecord,
  ): void {
    const id = input.sessionId
    if (gate) {
      this.retirementAuthorized.delete(id)
      this.inventoriedExports.delete(id)
      this.historyPlacements.delete(id)
      this.closedBindings.delete(id)
      this.returnAdoptions.set(id, { seen: gate.seen, placement: gate.placement })
      this.setRecovery(id, undefined, 'return adoption')
      return
    }
    const returning = this.returnAdoptions.get(id)
    if (!returning || input.event !== 'adopt' || input.role !== 'target') return
    if (input.phase === 'commit') this.returnAdoptions.delete(id)
    if (input.phase !== 'abort') return
    this.returnAdoptions.delete(id)
    if (
      !committedSourceExport(changed) ||
      changed.transfer?.transferId !== returning.seen.transferId
    )
      return
    this.inventoriedExports.set(id, returning.seen)
    this.historyPlacements.set(id, returning.placement)
    this.setRecovery(id, 'retained-handoff-history', 'retained handoff history')
  }

  /**
   * RETIRE HANDOFF HISTORY (POD-7534). Remove the committed source record of a
   * session that moved to another machine, once all of these hold:
   *
   * - this connect's server facts authorized it (`retireHandoffHistory`: open,
   *   owned, delegated, placed elsewhere, no handoff in flight);
   * - no source process is alive;
   * - inside the session's write chain, the record is still the exact committed
   *   export inventory saw (same transfer), so a later transfer or a return
   *   adoption is never removed;
   * - no local evidence is outstanding (pending server acknowledgement, terminal
   *   proof watch, spooled Codex receipt or claim);
   * - `retentionMs` has elapsed since the transfer settled.
   *
   * Call it only right after a connect's recovery: the authorization is that
   * connect's server read. A reconnect (new inventory) aborts the pass.
   */
  async retireHandoffHistory(
    hasProcess: (id: SessionId) => Promise<boolean>,
    receiptDir: string,
    retentionMs: number = HANDOFF_HISTORY_RETENTION_MS,
  ): Promise<HandoffHistoryRetirement> {
    const generation = this.recoveryGeneration
    const result: HandoffHistoryRetirement = {
      retired: 0,
      heldForRetention: 0,
      heldForEvidence: 0,
      heldForProcess: 0,
      heldForChange: 0,
      notAuthorized: 0,
    }
    const candidates = [...this.recovery]
      .filter(([, state]) => state === 'retained-handoff-history')
      .map(([id]) => id)
    for (const id of candidates) {
      if (generation !== this.recoveryGeneration) break
      const seen = this.inventoriedExports.get(id)
      if (!this.retirementAuthorized.has(id) || !seen) {
        result.notAuthorized += 1
        continue
      }
      // A reconnect ends the pass; this one id losing its authorization (a return
      // claimed it while the pass was queued) skips only that id.
      const stillAuthorized = () =>
        this.recovery.get(id) === 'retained-handoff-history' && this.retirementAuthorized.has(id)
      const outcome = await this.serialized(id, async () => {
        if (generation !== this.recoveryGeneration) return 'aborted' as const
        if (!stillAuthorized()) return 'heldForChange' as const
        let current: SessionBindingRecord | null
        try {
          current = await this.read(id)
        } catch {
          return 'heldForChange' as const
        }
        if (
          !current ||
          current.sessionId !== id ||
          !committedSourceExport(current) ||
          current.claimantMachineId !== seen.machineId ||
          current.transfer?.transferId !== seen.transferId
        )
          return 'heldForChange' as const
        if (
          retireExportedReceiptDelivery(current).some(
            (entry) => entry.pendingServerAck !== undefined,
          ) ||
          openProofWatches(current).length > 0 ||
          (await spooledReceiptNames(receiptDir, id)).length > 0
        )
          return 'heldForEvidence' as const
        const settled = Date.parse(current.transfer?.settledAt ?? '')
        const now = Date.parse(this.now())
        if (!Number.isFinite(settled) || !Number.isFinite(now) || now - settled < retentionMs)
          return 'heldForRetention' as const
        if (await hasProcess(id)) return 'heldForProcess' as const
        // The probe is asynchronous: a reconnect may have re-inventoried meanwhile.
        if (generation !== this.recoveryGeneration) return 'aborted' as const
        if (!stillAuthorized()) return 'heldForChange' as const
        await rm(this.pathFor(id), { force: true })
        this.retirementAuthorized.delete(id)
        this.inventoriedExports.delete(id)
        this.closedBindings.delete(id)
        this.setRecovery(id, undefined, 'handoff history retired')
        return 'retired' as const
      })
      if (outcome === 'aborted') break
      result[outcome] += 1
    }
    if (candidates.length > 0) log.info('handoff history retirement pass', { ...result })
    return result
  }

  /** Run `work` in the session's write chain, after any write already queued. */
  private async serialized<T>(sessionId: SessionId, work: () => Promise<T>): Promise<T> {
    const prior = this.writes.get(sessionId) ?? Promise.resolve()
    const next = prior.catch(() => undefined).then(work)
    this.writes.set(sessionId, next)
    try {
      return await next
    } finally {
      if (this.writes.get(sessionId) === next) this.writes.delete(sessionId)
    }
  }

  private readonly now: () => string
  private manifest: StoreManifestV3
  private readonly writes = new Map<SessionId, Promise<unknown>>()

  private constructor(
    readonly dir: string,
    manifest: StoreManifestV3,
    now: () => string,
  ) {
    this.manifest = manifest
    this.now = now
  }

  static async open(options: OpenBindingStoreOptions): Promise<BindingStore> {
    const now = options.now ?? (() => new Date().toISOString())
    await mkdir(join(options.dir, BINDINGS_DIR), { recursive: true, mode: 0o700 })
    const manifestPath = join(options.dir, MANIFEST_NAME)
    let manifest: StoreManifestV1 | StoreManifestV2 | StoreManifestV3
    try {
      manifest = parseManifest(await readJson(manifestPath))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      manifest = {
        schemaVersion: 3,
        createdAt: now(),
        legacyMigration: null,
        codexReceiptFold: null,
      }
      await atomicJsonWrite(manifestPath, manifest)
    }

    // Forward-only, daemon-owned migrations. This lineage is intentionally not
    // represented in, or derived from, the server drizzle journal.
    if (manifest.schemaVersion === 1) {
      manifest = { ...manifest, schemaVersion: 2, legacyMigration: null }
      await atomicJsonWrite(manifestPath, manifest)
    }
    if (manifest.schemaVersion === 2) {
      manifest = { ...manifest, schemaVersion: 3, codexReceiptFold: null }
      await atomicJsonWrite(manifestPath, manifest)
    }
    const store = new BindingStore(options.dir, manifest, now)
    await store.recoverLegacyState(options)
    return store
  }

  /** Run only after the server has supplied authoritative session ownership. */
  async recoverLegacyState(options: OpenBindingStoreOptions): Promise<void> {
    if (options.legacyDelegationForSession) {
      for (const entry of await readDirectory(join(this.dir, BINDINGS_DIR))) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue
        let row: SessionBindingRecord
        try {
          row = parseBinding(await readJson(join(this.dir, BINDINGS_DIR, entry.name)))
        } catch {
          continue
        }
        const delegation = options.legacyDelegationForSession(row.sessionId)
        if (!delegation || this.isQuarantined(row.sessionId)) continue
        await this.update(row.sessionId, (current) => {
          if (!current) throw new Error(`binding ${row.sessionId} disappeared`)
          return { ...current, delegation: SessionDelegation.parse(delegation) }
        })
      }
    }
    if (options.legacyStateDir && this.manifest.legacyMigration === null) {
      await this.migrateLegacyState({
        stateDir: options.legacyStateDir,
        bindings: options.legacyBindings ?? [],

        legacyDelegationForSession: options.legacyDelegationForSession,

        codexReceiptDir:
          options.codexReceiptDir ??
          join(options.legacyStateDir, 'runtime', 'codex-identity-receipts'),
      })
    }
    if (options.legacyStateDir) {
      await this.foldLegacyCodexReceipts({
        stateDir: options.legacyStateDir,
        codexReceiptDir:
          options.codexReceiptDir ??
          join(options.legacyStateDir, 'runtime', 'codex-identity-receipts'),

        legacyDelegationForSession: options.legacyDelegationForSession,
      })
    }
  }

  get schemaVersion(): number {
    return this.manifest.schemaVersion
  }

  get legacyMigration(): LegacyMigrationResult | null {
    return this.manifest.legacyMigration
  }

  get codexReceiptFold(): CodexReceiptFoldResult | null {
    return this.manifest.codexReceiptFold
  }

  pathFor(sessionId: SessionId): string {
    return join(this.dir, BINDINGS_DIR, `${fileStem(sessionId)}.json`)
  }

  async read(sessionId: SessionId): Promise<SessionBindingRecord | null> {
    try {
      return parseBinding(await readJson(this.pathFor(sessionId)))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  async terminalProofWatches(sessionId: SessionId): Promise<readonly TerminalProofWatch[]> {
    const record = await this.read(sessionId)
    if (!record || record.state === 'retired' || record.state === 'exported') return []
    return record.terminalProofWatches ?? []
  }

  async saveTerminalProofWatch(sessionId: SessionId, watch: TerminalProofWatch): Promise<void> {
    await this.update(sessionId, (current) => {
      if (!current) throw new Error(`binding ${sessionId} missing before terminal typing`)
      return {
        ...current,
        terminalProofWatches: [
          ...(current.terminalProofWatches ?? []).filter((entry) => entry.turnId !== watch.turnId),
          watch,
        ],
      }
    })
  }

  async removeTerminalProofWatch(sessionId: SessionId, turnId: string): Promise<void> {
    if (!(await this.read(sessionId))) return
    await this.update(sessionId, (current) => {
      if (!current) throw new Error(`binding ${sessionId} missing while closing terminal receipt`)
      return {
        ...current,
        terminalProofWatches: (current.terminalProofWatches ?? []).filter(
          (entry) => entry.turnId !== turnId,
        ),
      }
    })
  }

  /** Owner-scoped by construction; callers never receive other humans' rows. */
  async bindingsForOwner(owner: UserId): Promise<SessionBindingRecord[]> {
    const rows: SessionBindingRecord[] = []
    for (const entry of await readDirectory(join(this.dir, BINDINGS_DIR))) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const row = parseBinding(await readJson(join(this.dir, BINDINGS_DIR, entry.name)))
      if (this.currentDelegation(row)?.onBehalfOf === owner) rows.push(row)
    }
    return rows.sort((a, b) => a.sessionId.localeCompare(b.sessionId))
  }

  private bindingOwner(binding: SessionBindingRecord): UserId | null {
    return this.currentDelegation(binding)?.onBehalfOf ?? null
  }

  private bindingAcceptsNativeKind(binding: SessionBindingRecord, nativeKind: string): boolean {
    return manifestFor(binding.agentKind)?.resumeKind === nativeKind
  }

  /** Uniform host-local applicability check; no session or owner detail escapes. */
  async acceptsNativeKind(sessionId: SessionId, nativeKind: string): Promise<boolean> {
    const binding = await this.read(sessionId)
    return binding ? this.bindingAcceptsNativeKind(binding, nativeKind) : false
  }

  private async allBindings(): Promise<SessionBindingRecord[]> {
    const rows: SessionBindingRecord[] = []
    for (const entry of await readDirectory(join(this.dir, BINDINGS_DIR))) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      try {
        rows.push(parseBinding(await readJson(join(this.dir, BINDINGS_DIR, entry.name))))
      } catch {
        // Malformed local state stays on disk, quarantined by the connect inventory.
      }
    }
    return rows.sort((a, b) => a.sessionId.localeCompare(b.sessionId))
  }

  /** Owner ids only; policy decides whether a machine principal may enumerate them. */
  async ownersWithPendingReceipts(): Promise<UserId[]> {
    const owners = new Set<UserId>()
    for (const binding of await this.allBindings()) {
      if (!binding.observations.some((entry) => entry.pendingServerAck)) continue
      const owner = this.bindingOwner(binding)
      if (owner) owners.add(owner)
    }
    return [...owners].sort()
  }

  /** Receipt reads are owner-scoped before any session/native value leaves the store. */
  async pendingReceiptsForOwner(
    owner: UserId,
    sessionId?: SessionId,
  ): Promise<Array<{ sessionId: SessionId; nativeKind: string; value: string }>> {
    const receipts = new Map<string, { sessionId: SessionId; nativeKind: string; value: string }>()
    const selected = sessionId
      ? [await this.read(sessionId)].filter((row): row is SessionBindingRecord => row !== null)
      : await this.allBindings()
    for (const binding of selected) {
      if (this.isQuarantined(binding.sessionId) || this.bindingOwner(binding) !== owner) continue
      const latest = binding.observations.findLast((entry) => entry.receipt !== undefined)
      for (const observation of binding.observations) {
        // Preserve superseded evidence, but never replay it over a newer binding.
        if (latest && observation !== latest) continue
        const pending = observation.pendingServerAck
        if (!pending) continue
        if (
          observation.receipt &&
          (observation.receipt.ownerId !== owner ||
            observation.receipt.attemptId !== binding.attemptId ||
            observation.receipt.observerGeneration !== binding.observationGeneration)
        )
          continue
        const receipt = { sessionId: binding.sessionId, ...pending }
        receipts.set(
          `${receipt.sessionId}\u0000${receipt.nativeKind}\u0000${receipt.value}`,
          receipt,
        )
      }
    }
    return [...receipts.values()]
  }

  /** Persist exact Codex evidence and its delivery state in the binding record itself. */
  async recordPendingCodexReceipt(
    sessionId: SessionId,
    nativeId: string,
    source: 'native-hook' | 'process',
    observedAt = this.now(),
  ): Promise<boolean> {
    return this.recordPendingNativeReceipt(
      sessionId,
      { kind: 'codex-thread', value: nativeId },
      source,
      observedAt,
    )
  }

  async recordPendingNativeReceipt(
    sessionId: SessionId,
    resume: { kind: string; value: string },
    source: 'native-hook' | 'process',
    observedAt = this.now(),
  ): Promise<boolean> {
    const nativeId = resume.value
    const expected = await this.read(sessionId)
    if (
      !nativeId ||
      !expected ||
      !this.bindingAcceptsNativeKind(expected, resume.kind) ||
      !this.bindingOwner(expected)
    )
      return false
    let recorded = false
    await this.update(sessionId, (current) => {
      if (!current) throw new Error(`binding ${sessionId} disappeared before receipt persistence`)
      if (
        current.state === 'retired' ||
        current.state === 'exported' ||
        current.claimantMachineId !== expected.claimantMachineId ||
        current.attemptId !== expected.attemptId ||
        current.observationGeneration !== expected.observationGeneration ||
        this.bindingOwner(current) !== this.bindingOwner(expected)
      )
        return current
      const ownerId = this.bindingOwner(current)!
      const head = current.observations.findLast((entry) => entry.receipt !== undefined)
      const same =
        head?.value === nativeId &&
        head.source === source &&
        head.nativeKind === resume.kind &&
        head.receipt?.ownerId === ownerId &&
        head.receipt.machineId === current.claimantMachineId &&
        head.receipt.attemptId === current.attemptId &&
        head.receipt.observerGeneration === current.observationGeneration
      const observation: BindingObservation = same
        ? {
            ...head,
            pendingServerAck: { nativeKind: resume.kind, value: nativeId },
          }
        : {
            observationId: randomUUID(),
            channel: source === 'process' ? 'process-ownership' : 'resume-ref',
            value: nativeId,
            nativeKind: resume.kind,
            confidence: 'exact',
            source,
            observedAt,
            recordedAt: this.now(),
            supersedes: head?.observationId ?? null,
            pendingServerAck: { nativeKind: resume.kind, value: nativeId },
            receipt: {
              id: randomUUID(),
              ownerId,
              machineId: current.claimantMachineId,
              attemptId: current.attemptId,
              observerGeneration: current.observationGeneration,
            },
          }
      recorded = true
      return {
        ...current,
        state: current.state === 'unbound' ? 'bound' : current.state,
        observations: same
          ? current.observations.map((entry) => (entry === head ? observation : entry))
          : [...current.observations, observation],
      }
    })
    return recorded
  }

  /** Hook ingress must not enumerate every session before acknowledging one. */
  async replayPendingReceiptForSession(
    sessionId: SessionId,
    send: (msg: DaemonMessage) => void,
  ): Promise<number> {
    const binding = await this.read(sessionId)
    const owner = binding && this.bindingOwner(binding)
    return owner ? this.replayPendingReceiptsForOwner(owner, send, sessionId) : 0
  }

  async replayPendingReceiptsForOwner(
    owner: UserId,
    send: (msg: DaemonMessage) => void,
    sessionId?: SessionId,
  ): Promise<number> {
    const receipts = await this.pendingReceiptsForOwner(owner, sessionId)
    let replayed = 0
    for (const receipt of receipts) {
      const binding = await this.read(receipt.sessionId)
      if (!binding || this.bindingOwner(binding) !== owner) continue
      const latest = binding.observations.findLast((entry) => entry.receipt !== undefined)
      if (
        latest &&
        (latest.value !== receipt.value ||
          latest.receipt!.ownerId !== owner ||
          latest.receipt!.attemptId !== binding.attemptId ||
          latest.receipt!.observerGeneration !== binding.observationGeneration)
      )
        continue
      send({
        type: 'sessionResumeRef',
        sessionId: receipt.sessionId,
        resume: { kind: receipt.nativeKind, value: receipt.value },
        confidence: 'exact',
        ackRequested: true,
        ...(latest?.receipt ? { receipt: latest.receipt } : {}),
      })
      replayed += 1
    }
    return replayed
  }

  /** Clear only the exact receipt on the binding owned by the acknowledged human. */
  async acknowledgePendingReceipt(
    owner: UserId | undefined,
    sessionId: SessionId,
    resume: { kind: string; value: string },
    receipt?: NonNullable<Extract<DaemonMessage, { type: 'sessionResumeRef' }>['receipt']>,
  ): Promise<boolean> {
    if (!owner) return false
    const binding = await this.read(sessionId)
    if (!binding || this.bindingOwner(binding) !== owner) return false
    let acknowledged = false
    await this.update(sessionId, (current) => {
      if (!current || this.bindingOwner(current) !== owner) return current ?? binding
      const observations = current.observations.map((entry) => {
        if (
          (entry.receipt !== undefined &&
            (!receipt ||
              !stableEqual(entry.receipt, receipt) ||
              (receipt.machineId !== undefined &&
                receipt.machineId !== current.claimantMachineId) ||
              receipt.attemptId !== current.attemptId ||
              receipt.observerGeneration !== current.observationGeneration)) ||
          entry.pendingServerAck?.nativeKind !== resume.kind ||
          entry.pendingServerAck.value !== resume.value
        ) {
          return entry
        }
        acknowledged = true
        const { pendingServerAck: _pendingServerAck, ...rest } = entry
        return rest as BindingObservation
      })
      return acknowledged ? { ...current, observations } : current
    })
    return acknowledged
  }

  /** Persist a server arbitration verdict without acknowledging or deleting
   * either exact observation. This is receipt feedback, not a lifecycle event. */
  async recordReceiptConflict(input: {
    sessionId: SessionId
    conflictId: string
    value: string
    conflictingSessionIds: readonly SessionId[]
    observedAt: string
  }): Promise<SessionBindingRecord | null> {
    const existing = await this.read(input.sessionId)
    if (!existing) return null
    const conflictingSessionIds = [...new Set(input.conflictingSessionIds)].sort()
    return this.update(input.sessionId, (current) => {
      if (!current) return existing
      if (current.conflictHistory.some((entry) => entry.conflictId === input.conflictId)) {
        return current
      }
      const marker: BindingConflictMarker = {
        conflictId: input.conflictId,
        channel: 'resume-ref',
        value: input.value,
        conflictingSessionIds,
        observedAt: input.observedAt,
        recordedAt: this.now(),
        resolvedAt: null,
      }
      return {
        ...current,
        conflictHistory: [...current.conflictHistory, marker],
        state:
          current.state === 'retired' || current.state === 'exported'
            ? current.state
            : 'conflicted',
      }
    })
  }

  currentDelegation(binding: SessionBindingRecord): SessionDelegation | null {
    return binding.state === 'retired' ? null : (binding.delegation ?? null)
  }

  private async update(
    sessionId: SessionId,
    change: (
      current: SessionBindingRecord | null,
    ) => Promise<SessionBindingRecord> | SessionBindingRecord,
  ): Promise<SessionBindingRecord> {
    const prior = this.writes.get(sessionId) ?? Promise.resolve()
    const next = prior.then(async () => {
      const changed = await change(await this.read(sessionId))
      await atomicBindingWrite(this.pathFor(sessionId), changed)
      return changed
    })
    this.writes.set(sessionId, next)
    try {
      return await next
    } finally {
      if (this.writes.get(sessionId) === next) this.writes.delete(sessionId)
    }
  }
  /**
   * Apply one explicit binding event atomically. Authorization decisions arrive
   * as inputs from their owning live resolvers; this method stores only the
   * delegation reference and identity evidence.
   */
  async transition(input: SessionBindingTransition): Promise<SessionBindingTransitionOutcome> {
    const gate = this.isQuarantined(input.sessionId) ? this.returnAdoptionGate(input) : undefined
    const overHistory = typeof gate === 'string' ? undefined : gate
    // A recovery the daemon runs by itself (POD-7684) is not held back while a connect's
    // inventory waits for the server: a binding the server then does not confirm is reaped with
    // its process by `reapQuarantined`, as any other is.
    if (this.isQuarantined(input.sessionId) && !overHistory && input.event !== 'recover')
      return transitionRejected(input.event, 'binding-missing')
    // Authorization runs before arbitration. The lower layer therefore never
    // reads the binding for a caller policy has reduced to `not-found`, and its
    // answer is byte-identical to the genuinely missing-row case below.
    if (input.event === 'reattach' && input.sessionAccess === 'not-found') {
      return { status: 'denied', event: 'reattach', reason: 'not-found', terminal: true }
    }
    if (input.event === 'spawn' || input.event === 'reattach' || input.event === 'adopt') {
      const placement = machineAccessOutcome(input.event, input.machineAccess)
      if (placement) return placement
    }

    const prior = this.writes.get(input.sessionId) ?? Promise.resolve()
    const next = prior.then(async (): Promise<SessionBindingTransitionOutcome> => {
      const current = await this.read(input.sessionId)
      // Same refusal as a missing row: a return that fails any re-read check is
      // indistinguishable from one that reached a machine with no history.
      if (overHistory && (await this.returnAdoptionRefusal(input, overHistory, current)))
        return transitionRejected(input.event, 'binding-missing')
      if (current?.transitionHistory.some((entry) => entry.transitionId === input.transitionId)) {
        return { status: 'unchanged', event: input.event, binding: current }
      }

      const supplied =
        input.event === 'spawn' || input.event === 'reattach'
          ? input.delegation
          : input.event === 'adopt'
            ? input.adoption?.serverDelegation
            : undefined
      if (
        supplied &&
        current?.delegation &&
        (supplied.revision < current.delegation.revision ||
          (supplied.revision === current.delegation.revision &&
            !stableEqual(supplied, current.delegation)))
      )
        return transitionRejected(input.event, 'delegation-revision-conflict')

      let changed: SessionBindingRecord | null = null
      switch (input.event) {
        case 'spawn': {
          if (!input.delegation) return transitionRejected(input.event, 'delegation-missing')
          if (current) {
            // A BIRTH over an existing binding is a duplicate spawn — refuse it.
            // A RELAUNCH is the resurrect path: the row, the delegation and the
            // claimant are already decided, and this frame only re-launches the
            // process under them. Refusing it here is what left every parked
            // session unresumable (POD-1647).
            if (!input.relaunch) return transitionRejected(input.event, 'binding-exists')
            if (current.state === 'retired' || current.state === 'exported') {
              return transitionRejected(input.event, 'binding-retired')
            }
            if (current.state === 'exporting' || current.state === 'adopting') {
              return transitionRejected(input.event, 'transfer-conflict')
            }
            if (current.claimantMachineId !== input.claimantMachineId) {
              return transitionRejected(input.event, 'claimant-mismatch')
            }
            changed = withTransitionReceipt(
              {
                ...current,
                attemptId: input.attemptId ?? current.attemptId,
                observationGeneration: input.observationGeneration ?? current.observationGeneration,
              },
              input,
              this.now(),
            )
            break
          }
          const createdAt = input.createdAt ?? this.now()
          const base = newBindingRecord({
            sessionId: input.sessionId,
            agentKind: input.agentKind,
            claimantMachineId: input.claimantMachineId,
            attemptId: input.attemptId ?? null,
            ...(input.observationGeneration !== undefined
              ? { observationGeneration: input.observationGeneration }
              : {}),
            createdAt,
            recordedAt: this.now(),
            delegation: input.delegation,
          })
          changed = withTransitionReceipt(base, input, this.now())
          break
        }

        case 'reattach': {
          if (!input.delegation) return transitionRejected(input.event, 'delegation-missing')
          if (!current) {
            // ADOPT A SURVIVOR. Every session minted before this store existed
            // has no record, so a bare refusal here left a whole pre-upgrade
            // fleet running and unreachable (POD-1647). Absence is not evidence
            // the session is unknown — the SERVER holds the roster, and when it
            // vouches for the owner we mint the binding and carry on.
            //
            // Without that identity we still refuse: minting from the reattach
            // caller (a system probe) would replace a real human delegation
            // with a placeholder, which reads as adopted and enforces nothing.
            if (!input.agentKind) {
              return { status: 'denied', event: 'reattach', reason: 'not-found', terminal: true }
            }
            changed = withTransitionReceipt(
              newBindingRecord({
                sessionId: input.sessionId,
                agentKind: input.agentKind,
                claimantMachineId: input.claimantMachineId,
                attemptId: input.attemptId ?? null,
                observationGeneration: input.requestedGeneration,
                // The record is born now; the SESSION is older. Nothing here can
                // date it honestly, and inventing an earlier createdAt would
                // fabricate history this store never observed.
                createdAt: this.now(),
                recordedAt: this.now(),
                delegation: input.delegation,
              }),
              input,
              this.now(),
            )
            break
          }
          if (current.state === 'retired' || current.state === 'exported') {
            return transitionRejected(input.event, 'binding-retired')
          }
          if (current.state === 'exporting' || current.state === 'adopting') {
            return transitionRejected(input.event, 'transfer-conflict')
          }
          if (current.claimantMachineId !== input.claimantMachineId) {
            return transitionRejected(input.event, 'claimant-mismatch')
          }
          const acceptedClaim = current.transitionHistory.findLast(
            (entry) =>
              entry.event === 'reattach' &&
              entry.reattachClaim?.requestedGeneration === input.requestedGeneration,
          )?.reattachClaim
          if (acceptedClaim) {
            if (stableEqual(acceptedClaim.principal, input.principal)) {
              return { status: 'redundant', event: 'reattach', binding: current }
            }
            return {
              status: 'denied',
              event: 'reattach',
              reason: 'not-claimant',
              terminal: true,
            }
          }
          if (input.requestedGeneration < current.observationGeneration) {
            return transitionRejected(input.event, 'stale-generation')
          }
          changed = withTransitionReceipt(
            {
              ...current,
              observationGeneration: input.requestedGeneration,
              attemptId: input.attemptId === undefined ? current.attemptId : input.attemptId,
            },
            input,
            this.now(),
          )
          break
        }

        case 'hook-repin': {
          if (!current) return transitionRejected(input.event, 'binding-missing')
          if (current.state === 'retired' || current.state === 'exported') {
            return transitionRejected(input.event, 'binding-retired')
          }
          if (current.state === 'exporting' || current.state === 'adopting') {
            return transitionRejected(input.event, 'transfer-conflict')
          }
          if (current.agentKind === 'shell') {
            return transitionRejected(input.event, 'unsupported-agent-transition')
          }
          const head = current.observations.findLast(
            (entry) => entry.channel === 'resume-ref' && entry.confidence === 'exact',
          )
          const ordered =
            !head ||
            head.value === input.value ||
            input.supersedesObservationId === head.observationId
          const observation: BindingObservation = {
            observationId: randomUUID(),
            channel: 'resume-ref',
            value: input.value,
            nativeKind: input.nativeKind,
            confidence: 'exact',
            source: input.evidenceSource === 'hook-receipt' ? 'native-hook' : 'process',
            observedAt: input.observedAt,
            recordedAt: this.now(),
            supersedes: ordered ? (head?.observationId ?? null) : null,
            ...(ordered && input.pendingServerAck
              ? { pendingServerAck: input.pendingServerAck }
              : {}),
          }
          changed = withTransitionReceipt(
            {
              ...current,
              observations: [...current.observations, observation],
              state: ordered ? 'bound' : 'conflicted',
            },
            input,
            this.now(),
          )
          break
        }

        case 'headless-allocation': {
          if (!current) return transitionRejected(input.event, 'binding-missing')
          if (current.state === 'retired' || current.state === 'exported') {
            return transitionRejected(input.event, 'binding-retired')
          }
          if (current.state === 'exporting' || current.state === 'adopting') {
            return transitionRejected(input.event, 'transfer-conflict')
          }
          if (current.agentKind === 'shell') {
            return transitionRejected(input.event, 'unsupported-agent-transition')
          }
          const observations = [...current.observations]
          if (input.value) {
            const head = observations.findLast(
              (entry) => entry.channel === 'resume-ref' && entry.confidence === 'exact',
            )
            observations.push({
              observationId: randomUUID(),
              channel: 'resume-ref',
              value: input.value,
              nativeKind: input.nativeKind,
              confidence: 'exact',
              source: 'headless-driver',
              observedAt: input.observedAt,
              recordedAt: this.now(),
              supersedes: head?.observationId ?? null,
            })
          }
          changed = withTransitionReceipt(
            {
              ...current,
              attemptId: input.attemptId,
              observations,
              state: input.value ? 'bound' : current.state,
            },
            input,
            this.now(),
          )
          break
        }

        case 'adopt': {
          if (input.role === 'source') {
            if (!current) return transitionRejected(input.event, 'binding-missing')
            if (current.state === 'retired' || current.state === 'exported') {
              return transitionRejected(input.event, 'binding-retired')
            }
            if (current.claimantMachineId !== input.fromMachineId) {
              return transitionRejected(input.event, 'claimant-mismatch')
            }
            if (input.phase === 'claim') {
              if (current.transfer?.phase === 'claimed') {
                return transitionRejected(input.event, 'transfer-conflict')
              }
              changed = {
                ...current,
                state: 'exporting',
                attemptId: null,
                transfer: {
                  transferId: input.transferId,
                  side: 'source',
                  phase: 'claimed',
                  fromMachineId: input.fromMachineId,
                  toMachineId: input.toMachineId,
                  claimedAt: input.at,
                  settledAt: null,
                  priorState: current.state,
                },
              }
            } else {
              if (
                !current.transfer ||
                current.transfer.transferId !== input.transferId ||
                current.transfer.side !== 'source'
              ) {
                return transitionRejected(input.event, 'transfer-conflict')
              }
              if (input.phase === 'commit') {
                if (current.transfer.phase !== 'claimed') {
                  return transitionRejected(input.event, 'transfer-conflict')
                }
                changed = {
                  ...current,
                  state: 'exported',
                  attemptId: null,
                  transfer: {
                    ...current.transfer,
                    phase: 'committed',
                    settledAt: input.at,
                  },
                }
                changed.observations = retireExportedReceiptDelivery(changed)
              } else if (input.phase === 'abort') {
                if (current.transfer.phase !== 'claimed') {
                  return transitionRejected(input.event, 'transfer-conflict')
                }
                changed = {
                  ...current,
                  state: current.transfer.priorState ?? 'unbound',
                  transfer: {
                    ...current.transfer,
                    phase: 'aborted',
                    settledAt: input.at,
                  },
                }
              } else {
                if (current.transfer.phase !== 'aborted' || !input.attemptId) {
                  return transitionRejected(input.event, 'transfer-conflict')
                }
                changed = { ...current, attemptId: input.attemptId }
              }
            }
          } else if (input.phase === 'claim') {
            const adoption = input.adoption
            if (!adoption) return transitionRejected(input.event, 'adoption-missing')
            if (
              current &&
              current.state !== 'exported' &&
              !(
                current.state === 'retired' &&
                current.transfer?.side === 'target' &&
                current.transfer.phase === 'aborted'
              )
            ) {
              return transitionRejected(input.event, 'transfer-conflict')
            }
            if (!adoption.serverDelegation)
              return transitionRejected(input.event, 'delegation-missing')
            const recordedAt = this.now()
            const observations = current ? [...retireExportedReceiptDelivery(current)] : []
            for (const imported of adoption.observations) {
              const predecessor = observations.findLast(
                (entry) => entry.channel === imported.channel,
              )
              observations.push({
                observationId: randomUUID(),
                ...imported,
                confidence: 'exact',
                source: 'handoff-import',
                observedAt: input.at,
                recordedAt,
                supersedes: predecessor?.observationId ?? null,
              })
            }
            changed = {
              schemaVersion: 1,
              ...(current ?? {}),
              sessionId: input.sessionId,
              conversationId: current?.conversationId ?? null,
              agentKind: adoption.agentKind,
              claimantMachineId: input.toMachineId,
              attemptId: null,
              observationGeneration: adoption.observationGeneration,
              observations,
              ...(current?.terminalProofWatches
                ? { terminalProofWatches: openProofWatches(current) }
                : {}),
              delegation: SessionDelegation.parse(adoption.serverDelegation),
              delegationHistory: current?.delegationHistory ?? [],
              transitionHistory: current?.transitionHistory ?? [],
              conflictHistory: current?.conflictHistory ?? [],
              transfer: {
                transferId: input.transferId,
                side: 'target',
                phase: 'claimed',
                fromMachineId: input.fromMachineId,
                toMachineId: input.toMachineId,
                claimedAt: input.at,
                settledAt: null,
                priorState: current?.state ?? null,
                ...(overHistory && current ? { priorBinding: current } : {}),
              },
              state: 'adopting',
              createdAt: current?.createdAt ?? input.at,
              retiredAt: null,
            }
          } else {
            if (
              !current?.transfer ||
              current.transfer.transferId !== input.transferId ||
              current.transfer.side !== 'target'
            ) {
              return transitionRejected(input.event, 'transfer-conflict')
            }
            if (input.phase === 'commit') {
              if (current.transfer.phase !== 'claimed') {
                return transitionRejected(input.event, 'transfer-conflict')
              }
              changed = {
                ...current,
                state: 'bound',
                transfer: {
                  ...current.transfer,
                  phase: 'committed',
                  settledAt: input.at,
                },
              }
            } else if (input.phase === 'abort') {
              if (current.transfer.phase !== 'claimed') {
                return transitionRejected(input.event, 'transfer-conflict')
              }
              const priorBinding = current.transfer.priorBinding
              // An aborted return adoption restores the source history it claimed over.
              changed = priorBinding
                ? { ...priorBinding, transitionHistory: current.transitionHistory }
                : {
                    ...current,
                    state: current.transfer.priorState ?? 'retired',
                    retiredAt: current.transfer.priorState === null ? input.at : current.retiredAt,
                    transfer: {
                      ...current.transfer,
                      phase: 'aborted',
                      settledAt: input.at,
                    },
                  }
            } else {
              if (
                current.transfer.phase !== 'committed' ||
                current.state !== 'bound' ||
                !input.attemptId
              ) {
                return transitionRejected(input.event, 'transfer-conflict')
              }
              changed = { ...current, attemptId: input.attemptId }
            }
          }
          changed = withTransitionReceipt(changed, input, this.now())
          break
        }
        case 'recover': {
          if (!current) return transitionRejected(input.event, 'binding-missing')
          // The last verdict the store holds is the delegation the server last granted: without
          // one nothing was ever allowed here, and a recovery does not invent it.
          if (!current.delegation) return transitionRejected(input.event, 'delegation-missing')
          if (current.state === 'retired' || current.state === 'exported') {
            return transitionRejected(input.event, 'binding-retired')
          }
          if (current.state === 'exporting' || current.state === 'adopting') {
            return transitionRejected(input.event, 'transfer-conflict')
          }
          if (current.claimantMachineId !== input.claimantMachineId) {
            return transitionRejected(input.event, 'claimant-mismatch')
          }
          if (input.observationGeneration < current.observationGeneration) {
            return transitionRejected(input.event, 'stale-generation')
          }
          changed = withTransitionReceipt(
            { ...current, observationGeneration: input.observationGeneration },
            input,
            this.now(),
          )
          break
        }

        case 'retire': {
          if (!current) return transitionRejected(input.event, 'binding-missing')
          if (current.state === 'retired') {
            return { status: 'unchanged', event: input.event, binding: current }
          }
          const head = current.delegationHistory.at(-1)
          changed = withTransitionReceipt(
            {
              ...current,
              state: 'retired',
              attemptId: null,
              retiredAt: input.retiredAt,
              delegationHistory: head
                ? [
                    ...current.delegationHistory,
                    {
                      ...head,
                      observationId: randomUUID(),
                      observedAt: input.retiredAt,
                      recordedAt: this.now(),
                      supersedes: head.observationId,
                      retired: true,
                    },
                  ]
                : current.delegationHistory,
            },
            input,
            this.now(),
          )
          break
        }
      }

      if (!changed) throw new Error(`binding transition ${input.event} produced no outcome`)
      if ((input.event === 'spawn' || input.event === 'reattach') && input.delegation) {
        changed.delegation = SessionDelegation.parse(input.delegation)
      }
      // Reattaching the same process grants a new observer incarnation. Carry
      // outstanding evidence forward atomically, with a new ack token; an old
      // in-flight acknowledgement must not clear the replacement receipt.
      if (
        (input.event === 'reattach' || input.event === 'recover') &&
        current &&
        changed.attemptId === current.attemptId &&
        this.bindingOwner(changed) === this.bindingOwner(current)
      ) {
        changed.observations = changed.observations.map((entry) =>
          entry.pendingServerAck &&
          entry.receipt &&
          entry.receipt.attemptId === changed.attemptId &&
          entry.receipt.ownerId === this.bindingOwner(changed) &&
          entry.receipt.observerGeneration !== changed.observationGeneration
            ? {
                ...entry,
                receipt: {
                  ...entry.receipt,
                  id: randomUUID(),
                  observerGeneration: changed.observationGeneration,
                },
              }
            : entry,
        )
      }
      await atomicBindingWrite(this.pathFor(input.sessionId), changed)
      this.afterReturnAdoptionStep(input, overHistory, changed)
      return { status: 'applied', event: input.event, binding: changed }
    })

    this.writes.set(input.sessionId, next)
    try {
      return await next
    } finally {
      if (this.writes.get(input.sessionId) === next) this.writes.delete(input.sessionId)
    }
  }

  async ensureBinding(input: EnsureBindingInput): Promise<SessionBindingRecord> {
    return this.update(input.sessionId, (current) => {
      const createdAt = input.createdAt ?? this.now()
      const next: SessionBindingRecord = current
        ? {
            ...current,
            agentKind: input.agentKind,
            claimantMachineId: input.claimantMachineId,
            attemptId: input.attemptId === undefined ? current.attemptId : input.attemptId,
            conversationId:
              input.conversationId === undefined ? current.conversationId : input.conversationId,
            observationGeneration: Math.max(
              current.observationGeneration,
              input.observationGeneration ?? 0,
            ),
          }
        : {
            schemaVersion: 1,
            sessionId: input.sessionId,
            conversationId: input.conversationId ?? null,
            agentKind: input.agentKind,
            claimantMachineId: input.claimantMachineId,
            attemptId: input.attemptId ?? null,
            observationGeneration: input.observationGeneration ?? 0,
            observations: [],
            delegationHistory: [],
            transitionHistory: [],
            conflictHistory: [],
            transfer: null,
            state: 'unbound',
            createdAt,
            retiredAt: null,
          }
      if (input.delegation) {
        next.delegation = SessionDelegation.parse(input.delegation)
      }

      return next
    })
  }

  async observe(input: ObserveBindingInput): Promise<SessionBindingRecord> {
    return this.update(input.sessionId, (current) => {
      if (!current) throw new Error(`binding ${input.sessionId} does not exist`)
      const duplicate = current.observations.find(
        (entry) =>
          entry.channel === input.channel &&
          entry.value === input.value &&
          entry.nativeKind === input.nativeKind &&
          entry.confidence === input.confidence &&
          entry.source === input.source,
      )
      if (duplicate) {
        if (
          input.pendingServerAck &&
          !stableEqual(duplicate.pendingServerAck, input.pendingServerAck)
        ) {
          return {
            ...current,
            observations: current.observations.map((entry) =>
              entry.observationId === duplicate.observationId
                ? { ...entry, pendingServerAck: input.pendingServerAck }
                : entry,
            ),
          }
        }
        return current
      }
      const head = current.observations.findLast(
        (entry) => entry.channel === input.channel && entry.confidence === 'exact',
      )
      const observation: BindingObservation = {
        observationId: randomUUID(),
        channel: input.channel,
        value: input.value,
        ...(input.nativeKind ? { nativeKind: input.nativeKind } : {}),
        confidence: input.confidence,
        source: input.source,
        observedAt: input.observedAt,
        recordedAt: this.now(),
        supersedes: head?.observationId ?? null,
        ...(input.pendingServerAck ? { pendingServerAck: input.pendingServerAck } : {}),
      }
      return {
        ...current,
        observations: [...current.observations, observation],
        state:
          bindsNativeArtifact(input.channel) && input.confidence === 'exact' && input.value !== null
            ? 'bound'
            : current.state,
      }
    })
  }

  /**
   * Move the shipped receipt directory into binding observations, then remove
   * the directory only after every valid receipt and the fold marker are
   * durable. Re-running is intentional: an old, still-live Codex process can
   * write one last legacy receipt during a rolling daemon upgrade.
   */
  private async foldLegacyCodexReceipts(input: {
    stateDir: string
    codexReceiptDir: string
    legacyDelegationForSession?: (sessionId: SessionId) => SessionDelegation | undefined
  }): Promise<void> {
    const receipts = await legacyReceipts(input.codexReceiptDir)
    let unresolved = false
    if (receipts.length > 0) {
      const machineId = this.confirmedMachineId ?? (await daemonMachineId(input.stateDir))
      for (const receipt of receipts) {
        if (this.isQuarantined(receipt.sessionId)) {
          unresolved = true
          continue
        }
        let binding = await this.read(receipt.sessionId)
        if (!binding) {
          const delegation = input.legacyDelegationForSession?.(receipt.sessionId)
          if (!delegation) {
            this.setRecovery(receipt.sessionId, 'quarantined', 'missing delegation')
            unresolved = true
            continue
          }
          if (!machineId) {
            this.setRecovery(receipt.sessionId, 'quarantined', 'confirmation unavailable')
            unresolved = true
            continue
          }
          binding = await this.ensureBinding({
            sessionId: receipt.sessionId,
            agentKind: 'codex',
            claimantMachineId: machineId,
            createdAt: receipt.observedAt,
            delegation,
          })
        }
        if (
          !this.bindingAcceptsNativeKind(binding, 'codex-thread') ||
          this.bindingOwner(binding) === null
        ) {
          this.setRecovery(
            receipt.sessionId,
            'quarantined',
            this.bindingOwner(binding) === null ? 'missing delegation' : 'malformed state',
          )
          unresolved = true
          continue
        }
        const source = receipt.processOwned ? 'process' : 'native-hook'
        if (receipt.pendingServerAck) {
          await this.recordPendingCodexReceipt(
            receipt.sessionId,
            receipt.nativeId,
            source,
            receipt.observedAt,
          )
        } else {
          await this.observe({
            sessionId: receipt.sessionId,
            channel: receipt.processOwned ? 'process-ownership' : 'resume-ref',
            value: receipt.nativeId,
            nativeKind: 'codex-thread',
            confidence: 'exact',
            source,
            observedAt: receipt.observedAt,
          })
        }
      }

      // POD-415 may already have lifted these files into schema v2 before the
      // fold. Reconcile superseded claims that v2 marked pending, without
      // clearing a same-value regular receipt that remains genuinely pending.
      const activeKeys = new Set(
        receipts
          .filter((receipt) => receipt.pendingServerAck)
          .map((receipt) => `${receipt.sessionId}\u0000${receipt.nativeId}`),
      )
      for (const receipt of receipts) {
        const key = `${receipt.sessionId}\u0000${receipt.nativeId}`
        if (
          this.isQuarantined(receipt.sessionId) ||
          receipt.pendingServerAck ||
          activeKeys.has(key)
        )
          continue
        const binding = await this.read(receipt.sessionId)
        const owner = binding && this.bindingOwner(binding)
        if (owner) {
          await this.acknowledgePendingReceipt(owner, receipt.sessionId, {
            kind: 'codex-thread',
            value: receipt.nativeId,
          })
        }
      }
    }

    if (unresolved) return
    if (!this.manifest.codexReceiptFold) {
      this.manifest = {
        ...this.manifest,
        codexReceiptFold: {
          completedAt: this.now(),
          sourceReceiptDir: input.codexReceiptDir,
          inventory: {
            receipts: receipts.filter((receipt) => !receipt.claimed).length,
            claims: receipts.filter((receipt) => receipt.claimed).length,
          },
        },
      }
      await atomicJsonWrite(join(this.dir, MANIFEST_NAME), this.manifest)
    }

    // The marker and binding rows are durable before the old store disappears.
    await rm(input.codexReceiptDir, { recursive: true, force: true })
  }

  async migrateLegacyState(input: {
    stateDir: string
    bindings: readonly LegacyBindingSnapshot[]
    legacyDelegationForSession?: (sessionId: SessionId) => SessionDelegation | undefined

    codexReceiptDir: string
  }): Promise<LegacyMigrationResult> {
    if (this.manifest.legacyMigration) return this.manifest.legacyMigration
    const receipts = await legacyReceipts(input.codexReceiptDir)
    const hasBindingFacts = input.bindings.length > 0 || receipts.length > 0
    const machineId = this.confirmedMachineId ?? (await daemonMachineId(input.stateDir))
    let unresolved = false
    const migratedAt = this.now()
    const snapshots = new Map(input.bindings.map((binding) => [binding.sessionId, binding]))
    for (const receipt of receipts) {
      if (!snapshots.has(receipt.sessionId)) {
        snapshots.set(receipt.sessionId, { sessionId: receipt.sessionId, agentKind: 'codex' })
      }
    }

    const observeLegacy = async (
      sessionId: SessionId,
      channel: BindingObservationChannel,
      value: string | null,
      source: ObservationSource,
      options: {
        nativeKind?: string
        observedAt?: string
        pendingServerAck?: { nativeKind: string; value: string }
      } = {},
    ): Promise<void> => {
      const id = migrationObservationId([
        sessionId,
        channel,
        value ?? '<null>',
        source,
        options.nativeKind ?? '',
      ])
      await this.update(sessionId, (current) => {
        if (!current) throw new Error(`binding ${sessionId} does not exist`)
        if (current.observations.some((entry) => entry.observationId === id)) return current
        const head = current.observations.findLast(
          (entry) => entry.channel === channel && entry.confidence === 'exact',
        )
        return {
          ...current,
          observations: [
            ...current.observations,
            {
              observationId: id,
              channel,
              value,
              ...(options.nativeKind ? { nativeKind: options.nativeKind } : {}),
              confidence: 'exact',
              source,
              observedAt: options.observedAt ?? migratedAt,
              recordedAt: migratedAt,
              supersedes: head?.observationId ?? null,
              ...(options.pendingServerAck ? { pendingServerAck: options.pendingServerAck } : {}),
            },
          ],
          state: value !== null && bindsNativeArtifact(channel) ? 'bound' : current.state,
        }
      })
    }

    for (const snapshot of snapshots.values()) {
      const delegation = input.legacyDelegationForSession?.(snapshot.sessionId)
      if (this.isQuarantined(snapshot.sessionId)) {
        unresolved = true
        continue
      }
      if (!machineId || !delegation) {
        this.setRecovery(
          snapshot.sessionId,
          'quarantined',
          !delegation ? 'missing delegation' : 'confirmation unavailable',
        )
        unresolved = true
        continue
      }
      await this.ensureBinding({
        sessionId: snapshot.sessionId,
        agentKind: snapshot.agentKind,
        claimantMachineId: machineId,
        // Today's durable host label is the only surviving identity of the
        // process attempt. It seeds the new attempt field; it is not a native
        // artifact observation (POD-414 W3 / §3.4.3).
        attemptId: snapshot.attemptId ?? snapshot.control?.durableLabel ?? null,
        conversationId: snapshot.conversationId,
        observationGeneration: snapshot.observationGeneration,
        createdAt: migratedAt,
        delegation,
      })
      if (snapshot.control?.cwd) {
        await observeLegacy(snapshot.sessionId, 'cwd', snapshot.control.cwd, 'legacy-control')
      }
      if (snapshot.control?.resume) {
        await observeLegacy(
          snapshot.sessionId,
          'resume-ref',
          snapshot.control.resume.value,
          'legacy-control',
          { nativeKind: snapshot.control.resume.kind },
        )
      }
      if (snapshot.observer?.providerSessionId) {
        await observeLegacy(
          snapshot.sessionId,
          'provider-session',
          snapshot.observer.providerSessionId,
          'legacy-observer',
          { nativeKind: snapshot.observer.resumeKind },
        )
      }
      if (snapshot.observer?.pathHint) {
        await observeLegacy(
          snapshot.sessionId,
          'transcript-path',
          snapshot.observer.pathHint,
          'legacy-observer',
        )
      }
      if (snapshot.adapter?.nativeId) {
        await observeLegacy(
          snapshot.sessionId,
          'provider-session',
          snapshot.adapter.nativeId,
          'legacy-adapter',
          { nativeKind: snapshot.adapter.resumeKind },
        )
      }
      if (snapshot.adapter?.transcriptPath) {
        await observeLegacy(
          snapshot.sessionId,
          'transcript-path',
          snapshot.adapter.transcriptPath,
          'legacy-adapter',
        )
      }
      if (snapshot.adapter?.rolloutPath) {
        await observeLegacy(
          snapshot.sessionId,
          'rollout-path',
          snapshot.adapter.rolloutPath,
          'legacy-adapter',
        )
      }
      if (snapshot.adapter?.cwd) {
        await observeLegacy(snapshot.sessionId, 'cwd', snapshot.adapter.cwd, 'legacy-adapter')
      }
      if (snapshot.adapter?.worktreePin) {
        await observeLegacy(
          snapshot.sessionId,
          'worktree-pin',
          snapshot.adapter.worktreePin,
          'legacy-adapter',
        )
      }
    }

    for (const receipt of receipts) {
      if (this.isQuarantined(receipt.sessionId)) continue
      await observeLegacy(
        receipt.sessionId,
        receipt.processOwned ? 'process-ownership' : 'resume-ref',
        receipt.nativeId,
        receipt.processOwned ? 'process' : 'native-hook',
        {
          nativeKind: 'codex-thread',
          observedAt: receipt.observedAt,
          ...(receipt.pendingServerAck
            ? {
                pendingServerAck: {
                  nativeKind: 'codex-thread',
                  value: receipt.nativeId,
                },
              }
            : {}),
        },
      )
    }

    const result: LegacyMigrationResult = {
      completedAt: migratedAt,
      sourceStateDir: input.stateDir,
      inventory: {
        sessionObservers: input.bindings.filter((binding) => binding.observer).length,
        controlSessions: input.bindings.filter((binding) => binding.control).length,
        adapterPins: input.bindings.filter((binding) => binding.adapter).length,
        daemonIdentityFiles: machineId ? 1 : 0,
        codexReceipts: receipts.filter((receipt) => !receipt.claimed).length,
        codexReceiptClaims: receipts.filter((receipt) => receipt.claimed).length,
      },
    }
    // A RUN THAT MIGRATED NOTHING DOES NOT SPEND THE ONE SHOT. `legacyMigration`
    // is checked as `!== null` at open, so stamping an empty result makes this a
    // one-time no-op forever. That is exactly what happened on the first box to
    // take the rewrite: the store opened with every legacy source cold, recorded
    // an all-zero inventory, and could never look again (POD-1647). Leaving the
    // marker null on an empty run costs a directory scan per boot and keeps the
    // door open; a run that actually found something still closes it.
    if (!hasBindingFacts || unresolved) return result
    this.manifest = { ...this.manifest, legacyMigration: result }
    await atomicJsonWrite(join(this.dir, MANIFEST_NAME), this.manifest)
    return result
  }
}

/** Human-readable diagnostic only; paths remain instance-scoped, never user-scoped. */
export function bindingStoreDescription(dir: string): string {
  return `binding store ${basename(dir)} schema v${BINDING_STORE_SCHEMA_VERSION} (daemon-local, independent of server drizzle)`
}
