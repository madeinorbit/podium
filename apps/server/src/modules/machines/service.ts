import { randomUUID } from 'node:crypto'
import {
  bundledDescriptorFor,
  gateHarnessVersion,
  HARNESS_VERSION_POLICIES,
  harnessInstallBlock,
} from '@podium/harness/browser'
import { createLogger, describeError } from '@podium/logger'
import type { DaemonReadiness, SessionId } from '@podium/model'
import {
  type AccountId,
  type AgentKind,
  agentCapabilityRejection,
  agentCapabilityRejectionForSelection,
  agentLoginCondition,
  agentProbeTimeoutDescription,
  asAccountId,
  asMachineId,
  asUserId,
  HOST_REPOS,
  type Inventory,
  isMachinePathForOs,
  isMachinePathWithinRoot,
  type MachineAccessWire,
  type MachineComponent,
  type MachineId,
  type MachinePresenceSource,
  type MachineProjection,
  type MachineRejection,
  type MachineRequirement,
  type MachineServiceAssignment,
  type MachineServiceReport,
  type MachineUseDecision,
  type MachineWire,
  machineRejection,
  machineRejectionMessage,
  parseMachineAccessRowId,
  resolveMachineChannel,
  SHARED_MACHINE_ACCOUNT_WARNING,
  type SyncedServiceReport,
  structuralEligibility,
  type UpdateChannel,
  type UserId,
} from '@podium/model'
import type {
  BindingConfirmation,
  BindingConfirmations,
  DaemonHandshake,
  DaemonPtyInputBatch,
  HarnessDescriptorWire,
  MachineConditionPayload,
  MachineSupervisorControlMessage,
  MachineVerb,
  PeerBuild,
  UpdateKeyRotation,
  UpdateSpaceEstimate,
  UpdateSpaceResultMessage,
  UpdateTarget,
} from '@podium/protocol'
import {
  CAP_CREDENTIAL_IDENTITY_GUARD,
  CAP_MACHINE_QUERIES_V1,
  CAP_REPO_ROOT_CHECK,
  CAP_SESSION_ACCESS,
  MACHINE_QUERY_CONTROL_TYPES,
  SERVER_MOVE_CAPABILITY,
  supervisorGenerationOf,
  UPDATE_SPACE_CAPABILITY,
  unknownUpdateSpace,
  wireSchemaDigest,
} from '@podium/protocol'
import {
  CAP_CONTEXT_READ_V1,
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
  carriesAccess,
  type DaemonMessage,
  MACHINE_COMMAND_CONTROL_TYPES,
} from '@podium/protocol/daemon'
import { stateDir } from '@podium/runtime/config'
import { loadSupervisorState } from '@podium/runtime/machine-supervisor'
import { requestParentEnrollment } from '@podium/runtime/parent-control'
import { TRPCError } from '@trpc/server'
import type { DaemonLinkKind } from '../../gateway/daemon-link-kind'
import type { DaemonControlPeer } from '../../gateway/daemon-ports'
import type { HostMachine } from '../../host-machine'
import type { MemberCredentials } from '../../identity/member-credentials'
import { isPrivateOwner } from '../../private-resources'
import { enrollSetupMachine, readSetupEnrollment } from '../../setup-enrollment'
import type { MachineRecord, SessionStore } from '../../store'
import { afterCommit, spanOpen } from '../../store/executor/executor'
import type { CompareMachineRecords } from '../../store/machine-record-writes'
import type { RawBindingConfirmations } from '../../store/sessions'
import type { SettingsAuditRow } from '../../store/settings-audit'
import type { SyncCommandWriter } from '../../write-contexts'
import type { EventBus } from '../bus'
import { custodianFromEdges } from '../issues/execution-visibility'
import { localRefreshOf } from '../local-refresh'
import type { Send } from '../sessions/session'
import * as credentials from './enrollment'
import {
  type EnrollmentHost,
  type MachineManagementContext,
  machineTransition,
  sha256,
} from './enrollment'
import {
  type InstallNoticeDeps,
  raiseInstallNotices,
  reportsManagedInstalls,
} from './install-notices'
import { OFFLINE_FRAME_RULES } from './offline-frames'
import { storedMachineRecordFacts } from './record-facts'
import { REPO_ROOT_UNCHECKED, RefusedSendError } from './refused-send'
import { supersedeMachine } from './supersession'
import { UpdateSpaceRequests } from './update-space-requests'
import { deriveVersionState } from './version-state'

/** The credential lifecycle lives in `./enrollment.ts`; re-exported for the
 *  fixtures and durability tests that hash a token the way the store does. */
export { sha256 } from './enrollment'

export const MACHINE_PRESENCE_GRACE_MS = 30_000

/**
 * One principal's `use` decision, per machine. Supplied by the command layer
 * (`apps/server/src/machine-access.ts`), which is where the principal lives;
 * this service stays principal-free and only carries the answer.
 */
export type MachineUseResolver = (machineId: MachineId) => MachineUseDecision

/** A frame of a `queue` type in {@link OFFLINE_FRAME_RULES}, kept for the machine's next attach. */
interface PendingDaemonDelivery {
  readonly message: ControlMessage
  /** When it was queued (epoch ms): the reconnect fence's comparison point. */
  readonly queuedAt: number
}

/**
 * Frames that retire a session's work rather than carry its owner's authority.
 * The reconnect fence never drops these: stopping a revoked member's agent is
 * exactly what should still reach the machine.
 */
const RETIRING_CONTROL_TYPES: ReadonlySet<ControlMessage['type']> = new Set([
  'kill',
  'sessionBindingRetire',
])

/** The session whose owner's authority a queued frame carries, if any. */
const fencedSessionOf = (delivery: PendingDaemonDelivery): SessionId | undefined => {
  if (RETIRING_CONTROL_TYPES.has(delivery.message.type)) return undefined
  const sessionId = (delivery.message as { sessionId?: unknown }).sessionId
  return typeof sessionId === 'string' ? (sessionId as SessionId) : undefined
}

/** A control frame whose `access` holds a secret (an `env` delivery). */
function carriesAccessSecret(message: ControlMessage): boolean {
  if (!carriesAccess(message.type)) return false
  const access = (message as { access?: { delivery: { kind: string } } }).access
  return access?.delivery.kind === 'env'
}

/** A server-transfer promote frame that holds the vault's data key (credential management §7). */
function carriesVaultKey(message: ControlMessage): boolean {
  return (
    message.type === 'serverTransferPromoteRequest' &&
    message.vaultDataKey !== undefined &&
    message.vaultDataKey !== null
  )
}

/** How often a send judges again a link whose socket was replaced while it was judged. */
const LINK_JUDGE_ATTEMPTS = 3
const LINK_KEPT_CHANGING = 'its daemon connection kept changing while the server judged it'

/** What a send that went out, or was queued, at once returns. */
const SENT: Promise<void> = Promise.resolve()

/**
 * A frame that may go only over a link the server judged safe, so its send
 * reads the link's kind first (credential management §7, §8; POD-7484): an
 * access with a secret, a login-file export or install, a server promotion.
 */
/** A root-addressed file or repo-op frame: it names the repository its root must
 *  resolve inside, which only a daemon with {@link CAP_REPO_ROOT_CHECK} checks. */
function carriesRepoRoot(message: ControlMessage): boolean {
  return 'repoRoot' in message && message.repoRoot !== undefined
}

function judgedAtSend(message: ControlMessage): boolean {
  return (
    message.type === 'credentialExportRequest' ||
    message.type === 'credentialInstallRequest' ||
    carriesAccessSecret(message) ||
    carriesVaultKey(message)
  )
}

const sendControl = (transport: DaemonControlPeer, message: ControlMessage): void => {
  if (typeof transport === 'function') transport(message)
  else transport.send(message)
}

const sendPtyInput = (transport: DaemonControlPeer, input: DaemonPtyInputBatch): void => {
  if (typeof transport !== 'function') {
    transport.sendInput(input)
    return
  }
  transport({
    type: 'input',
    sessionId: input.sessionId,
    inputOrigin: input.inputOrigin,
    data: Buffer.from(input.bytes).toString('base64'),
    ...(input.attribution ? { attribution: input.attribution } : {}),
  })
}

/**
 * One principal's OWNERSHIP answer, per machine (POD-1495) — "are you this
 * machine's current owner". Supplied from the same place and for the same
 * reason as {@link MachineUseResolver}: the principal lives in the command
 * layer, and this service carries only the answer.
 */
export type MachineOwnedResolver = (machineId: MachineId) => boolean

/**
 * A machine row with the calling principal's `use` decision attached.
 *
 * `MachineWire.use` is optional because raw internal inventory has no principal
 * to evaluate. Ownership and grant rows remain server-only policy inputs.
 *
 * Authenticated list and live-update boundaries always supply the decision, so
 * consumers distinguish denial from reachability before reading inventory.
 */
export type MachineListing = MachineWire

/** The machine's position relative to the version this server says it should run. */
export type MachineVersionState = 'unreported' | 'current' | 'behind' | 'ahead'

/** What a machine-record write commits on: a command's own writer (ADR 12 D9). */
export type MachineRecordWriter = Pick<SyncCommandWriter, 'commit'>

/** One machine's synced record facts, before any member's verdicts (POD-6644). */
export interface MachineRecordFacts {
  /** The `machine` record every member reads. */
  readonly machine: MachineProjection
  readonly revokedAt: string | null
  readonly supersededBy: MachineId | null
  /** What a member who may SEE it reads, beside their own verdicts. */
  readonly see: Omit<
    MachineAccessWire,
    | 'userId'
    | 'machineId'
    | 'use'
    | 'owned'
    | 'transferable'
    | 'unowned'
    | 'adoptable'
    | 'supersedable'
    | 'harnessVersions'
    | 'inventory'
  >
  /** What only a member with USE reads. */
  readonly use: Pick<MachineAccessWire, 'harnessVersions' | 'inventory'>
}

/**
 * What became of a supervisor hello. `superseded` is a REFUSAL, not a failure:
 * the peer is a live parent that has already been replaced on this machine, and
 * it must keep dialling (its successor may yet abort), so the socket is closed
 * without a rejection frame and the ordinary reconnect backoff carries it.
 */
export type SupervisorAttachOutcome = 'attached' | 'superseded'

export function deriveServerMoveEligibility(input: {
  currentServer: boolean
  online: boolean
  reportedWireSchemaDigest: string | null
  deliveryCaps: readonly string[]
}): NonNullable<MachineWire['serverMoveEligibility']> {
  if (input.currentServer) return { eligible: false, reason: 'current-server' }
  if (!input.online) return { eligible: false, reason: 'offline' }
  if (
    input.reportedWireSchemaDigest !== wireSchemaDigest() ||
    !input.deliveryCaps.includes(SERVER_MOVE_CAPABILITY)
  ) {
    return { eligible: false, reason: 'unsupported' }
  }
  return { eligible: true }
}

/**
 * DERIVED, NEVER STORED. The server target may move independently of the last
 * hello, so persisting this verdict would make the read model stale.
 *
 * `appVersion` is a label, not a semver. A development identity such as
 * `dev+<sha>` compares by exact string equality only. `ahead` is reserved for
 * the delivery layer; Phase 1 has no downgrade-aware verdict to add here.
 */
export { deriveVersionState } from './version-state'

/**
 * The pairing-code surface this core module consumes WITHOUT importing the hub
 * module that implements it (`hub/pairing.ts` — core never imports hub, see
 * `roles.ts`). The composition root injects a `PairingManager` when the server
 * runs the hub role; absent = inbound pairing is disabled (node role): minting
 * throws and `pair` handshakes are rejected, while `hello` auth is unaffected.
 */
export interface PairingCodes {
  mint(grant?: PairingGrant): Promise<string>
  peek?(code: string): Promise<PairingGrant | undefined>
  redeem(code: string): Promise<PairingGrant | undefined>
}

export interface PairingGrant {
  installationId?: string
  /** Explicit replacement authority, scoped to this retained identity at mint. */
  replaceMachineId?: MachineId
  replaceIncarnation?: string
  clientRegistration?: { machineId: MachineId; publicKey?: string }
  /**
   * WHO THE MACHINE WILL BELONG TO (POD-1079, ADR 9 D6 M3: "a newly paired
   * machine is private to its pairer").
   *
   * Stamped at MINT time from the minting principal, carried opaquely through
   * the code, and written onto the row at redeem. Ownership therefore flows from
   * the person who asked for the code, and the daemon — which supplies
   * everything else in the pair frame — has no say in it. A daemon-supplied
   * owner would be an identity claim from a payload, which ADR 3 D7 forbids.
   *
   * ABSENT MEANS UNOWNED, and an unowned machine grants `use` to NOBODY
   * (`machineUseAllowed`). That is the fail-closed direction: a pairing path that
   * forgets to name an owner produces a machine nobody can run code on, which is
   * visible and fixable, rather than one everybody can.
   */
  ownerUserId?: UserId
  /**
   * The owner's authorization generation when the code was minted (POD-6883).
   * Redeem refuses the code once it differs, so disabling, removing or
   * re-roling the minter ends their unused codes, even across a re-enable.
   */
  ownerAuthzGeneration?: number
  copyAgentCredentials?: boolean
  podiumManaged?: boolean
}

/**
 * The machine facts one operation resolves once and then reads per row — see
 * {@link MachinesService.factsSnapshot}, which is the only thing that builds one.
 *
 * PLAIN FUNCTIONS OVER A CAPTURED MAP, not a live view of the service: a row
 * reading this cannot reach the store, the update authority or the config, and
 * so cannot turn a per-row question into a per-fleet one by accident. That is
 * what it is for.
 */
/**
 * The slice of a machine's wire row that decides what it can RUN — the fields
 * every availability predicate in `@podium/model` reads, and nothing else.
 *
 * Expressed as a `Pick` of the listing rather than as its own shape so the two
 * cannot describe the same fact differently: this IS what the listing puts on
 * the wire for these fields, and it satisfies `HandoffMachine`, which is what
 * the predicates take.
 */
type MachineCapabilityFacts = Pick<
  MachineListing,
  | 'id'
  | 'online'
  | 'services'
  | 'components'
  | 'inventory'
  | 'serviceAssignment'
  | 'availability'
  | 'revokedAt'
  | 'supersededBy'
  | 'daemonReadiness'
>

export interface MachineFactsSnapshot {
  /** `'logged-out'` when a started session on this machine would report it. */
  loginCondition(machineId: MachineId, agentKind: AgentKind): 'logged-out' | undefined
  /** The display name, falling back to the id for a machine not in the snapshot. */
  name(machineId: MachineId): string
  /** Presence as of the snapshot; `false` for a machine not in it. */
  online(machineId: MachineId): boolean
  /** The channel this machine updates from; `undefined` = NOT REGISTERED. */
  channel(machineId: MachineId): UpdateChannel | undefined
}

export interface MachinesDeps {
  /** Deployment configuration only; never an owner or grant input. */
  instanceId: string
  /**
   * The server's judgement of a connected daemon's connection (credential
   * management §8). Read at the send, from the workspace's settings as they are
   * then (POD-7484), so a frame carrying a secret never goes to a socket judged
   * `plain`. Absent: only the capability is checked.
   */
  daemonLinkKind?: (machineId: MachineId) => Promise<DaemonLinkKind | undefined>
  /** Public half of the server update-signing key, sent on every successful machine hello. */
  updatePubkey?: () => string
  /** Old-key-signed path published with the current update key. */
  updateKeyRotations?: () => readonly UpdateKeyRotation[]
  /**
   * What the update authority publishes for ONE CHANNEL: the version, and the
   * actionable reason there is none. Absent means this deployment has no update
   * authority yet, so every machine is unreported.
   *
   * KEYED BY CHANNEL, NOT BY MACHINE (POD-3858). A target is a per-channel fact
   * — the authority stores it that way — and the per-machine form made the
   * caller pay to have the machine's channel resolved AGAIN on the far side of
   * the call, having already resolved it in order to report it. `listMachines`
   * asked twice per machine, once for the version and once for the reason, and
   * each answer came back through a config read.
   */
  channelTarget?: (channel: UpdateChannel) => { version?: string; unavailableReason?: string }
  /**
   * The instance's fleet default update channel — what a machine with no pin of
   * its own follows (POD-1882). Injected rather than read from config here so the
   * service stays free of config I/O and a fixture can state a fleet default.
   * Absent behaves as 'stable', the same floor config resolution uses.
   */
  fleetUpdateChannel?: () => UpdateChannel
  store: SessionStore
  /** Recovery transport must never refresh durable presence. */
  recoveryOnly?: boolean
  /** The server's own install, or null when it has no machine. */
  hostMachine: HostMachine
  /** Hub-role inbound daemon pairing (injected from server assembly; see {@link PairingCodes}). */
  installationId?: string
  pairing?: PairingCodes
  /** A member's password, through their account (POD-6746). Absent: setup with a password refuses. */
  memberCredentials?: MemberCredentials
  /** Whether a proposed custody recipient exists in the member directory. */
  userExists?(userId: UserId): boolean | Promise<boolean>
  /** Production reaction transport for derived session fields. */
  bus?: EventBus
  /** Awaited derived-state work that must complete before inventory observers run. */
  onInventoryRecorded?(): Promise<void>
  /**
   * Notices about Podium-installed harnesses (managed installs §8): updates
   * failing for three days, a rebuilt install ledger. Absent: none are raised.
   */
  installNotices?: InstallNoticeDeps
  /** Compare records around a compound machine transition. */
  compareMachineRecords?: CompareMachineRecords
  /** A machine's live condition moved (`machine.condition`). */
  conditionChanged?(machineId: MachineId): void
  /**
   * The machine's daemon link in this process closed (POD-8023): the request
   * broker ends every request still waiting on it, as offline.
   */
  linkClosed?(machineId: MachineId): void
  /**
   * THE RECONNECT FENCE (POD-6293; design §4.5). Should a frame queued for this
   * machine while its daemon was away, on behalf of `sessionId`'s owner, be
   * dropped instead of sent? True when that owner can no longer act or their
   * authority changed after `queuedAtMs`. Absent = nothing is fenced.
   */
  fenceQueuedDelivery?(sessionId: SessionId, queuedAtMs: number): Promise<boolean>
  /**
   * The machine is being revoked, inside the revoking transaction (POD-7688): its machine
   * commands end there, waiting ones `failed`, handed-over ones `unknown`.
   */
  onMachineRevoked?(machineId: MachineId): Promise<void>
}

/**
 * WHAT A CONNECTING MACHINE MAY LEARN ABOUT THE SESSIONS IT NAMES (design gap 8,
 * POD-6286). A daemon names the session ids it holds; it gets the real facts
 * (owner, placement, closed, delegation) only for a session that is placed on
 * it, which it runs already whoever it acts for, or that its custodian owns.
 * Every other id answers exactly like an id that does not exist, so a machine
 * cannot learn another person's sessions by naming them. The daemon confirms a
 * binding only when its fact names this machine, so a withheld fact only ever
 * means "quarantine", never "run".
 *
 * RETIREMENT (POD-7534). A disclosed fact may also authorize the machine to
 * retire its committed source record of a session that moved away: the session
 * is open, owned, delegated, placed on ANOTHER machine, and no handoff of it is
 * in flight (a return to this machine included). The daemon still checks its
 * own evidence before removing anything. An undisclosed id never carries it.
 */
export function disclosedBindingFacts(
  facts: RawBindingConfirmations,
  machineId: MachineId,
  custodian: UserId | null,
): BindingConfirmations {
  return Object.fromEntries(
    Object.entries(facts).map(([id, raw]): [string, BindingConfirmation] => {
      const { handoffInFlight, ...fact } = raw
      if (
        fact.machineId !== machineId &&
        (fact.owner === null || !isPrivateOwner(custodian, asUserId(fact.owner)))
      )
        return [id, { owner: null, machineId: null, closed: false }]
      const retirable =
        fact.owner !== null &&
        fact.machineId !== null &&
        fact.machineId !== machineId &&
        !fact.closed &&
        fact.delegation !== undefined &&
        handoffInFlight !== true
      return [id, retirable ? { ...fact, retireHandoffHistory: true } : fact]
    }),
  )
}

/**
 * The daemon gateway (issue #13 Phase 2 — peeled off SessionRegistry): per-machine
 * daemon sockets + offline queueing, pairing/auth, the machines table admin, and
 * machine routing/selection (online set, repo affinity).
 */
const log = createLogger('server:machines')

export class MachineHomeUnavailableError extends TRPCError {
  constructor(
    readonly machineId: MachineId,
    readonly machineName: string,
    readonly reason: 'offline' | 'home-unreported',
  ) {
    super({
      code: 'PRECONDITION_FAILED',
      message:
        reason === 'offline'
          ? `machine '${machineName}' is offline — reconnect it and retry`
          : `home directory is unknown — update the daemon on '${machineName}' and retry`,
    })
    this.name = 'MachineHomeUnavailableError'
  }
}

export class MachinesService {
  private readonly spaceRequests = new UpdateSpaceRequests()

  /** Informational inlet only: never route through the offline update/control queue. */
  checkUpdateSpace(
    machineId: MachineId,
    target: UpdateTarget,
    fingerprint: string,
  ): Promise<UpdateSpaceEstimate> {
    const supervisor = this.supervisors.get(machineId)
    if (!supervisor || this.revokedMachines.has(machineId))
      return Promise.resolve(unknownUpdateSpace('The machine is offline.'))
    if (!supervisor.caps.includes(UPDATE_SPACE_CAPABILITY))
      return Promise.resolve(
        unknownUpdateSpace('This machine does not support space previews yet.'),
      )
    return this.spaceRequests.request(machineId, supervisor.send, target, fingerprint)
  }

  recordUpdateSpaceResult(machineId: MachineId, message: UpdateSpaceResultMessage): void {
    const supervisor = this.supervisors.get(machineId)
    if (supervisor) this.spaceRequests.receive(machineId, supervisor.send, message)
  }

  private readonly availabilityEpoch = randomUUID()
  private availabilityWrites: Promise<void> = Promise.resolve()

  private observedAvailability(machineId: MachineId) {
    return {
      epoch: this.availabilityEpoch,
      server: machineId === this.deps.hostMachine?.id,
      daemon: this.daemons.has(machineId),
      supervisor: this.supervisors.has(machineId),
    }
  }

  /** Serialize snapshots so a delayed detach cannot overwrite a later attach. */
  private recordAvailability(machineId: MachineId): Promise<void> {
    if (this.presenceReadOnly) return Promise.resolve()
    const observed = this.observedAvailability(machineId)
    const credentialCurrent = this.credentialFence()
    const write = this.availabilityWrites.then(() =>
      credentialCurrent(machineId)
        ? this.deps.store.machines.setAvailability(machineId, observed)
        : undefined,
    )
    this.availabilityWrites = write.catch((error: unknown) => {
      log.error('availability write failed', { error })
    })
    // Availability is part of the machine's condition (POD-6644).
    this.deps.conditionChanged?.(machineId)
    return write
  }

  async changeAssignment(
    machineId: MachineId,
    assignment: MachineServiceAssignment,
    requestId: string,
  ): Promise<void> {
    const result = await this.deps.store.machines.replaceExecutionAssignment(
      machineId,
      assignment,
      { version: 1, source: 'admin-assignment', requestId },
    )
    if (result === 'missing') throw new TRPCError({ code: 'NOT_FOUND', message: 'unknown machine' })
    if (result === 'server-transfer-required')
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'move the server through server transfer',
      })
    // The daemon is told once the assignment has committed (ADR 2 D10, POD-6417).
    await this.outsideTheWrite(async () => {
      this.supervisors.get(machineId)?.send({ type: 'serviceAssignment', assignment })
    }, 'machines:assignment:push')
  }

  /**
   * Work outside the database that follows a machine write (a daemon push, the
   * bus, the clients' `machinesChanged`): after the commit when a unit of work
   * is open, so a rollback sends nothing (ADR 2 D10, POD-6417); at once, and
   * awaited, when none is.
   */
  private async outsideTheWrite(step: () => Promise<void>, label: string): Promise<void> {
    if (spanOpen()) {
      afterCommit(step, label)
      return
    }
    await step()
  }

  // machineId -> control-message sender for that daemon. Replaces the single
  // socket: each connected machine has its own send, so a session's control
  // messages route to the daemon that actually runs it.
  private readonly daemons = new Map<string, DaemonControlPeer>()
  /**
   * WHO HEARS THAT A DAEMON LINK OF THIS PROCESS ENDED (POD-8022): its socket closed, or a newer
   * socket of the same machine replaced it. Machine queries end every query sent on that link.
   */
  private readonly linkEndedListeners = new Set<
    (machineId: MachineId, link: DaemonControlPeer) => void
  >()
  /**
   * THE SESSIONS-HELD REQUEST OPEN ON EACH MACHINE'S CONNECTION (POD-7684): its id, the
   * connection it went out on, and the sessions a start or a reattach was sent to after it (the
   * daemon could not have listed those). State of the connection, not of the list: it ends with
   * the pass that applies the answer, or with the connection.
   */
  private readonly heldRequests = new Map<
    string,
    { requestId: string; transport: DaemonControlPeer; sentAfter: Set<SessionId> }
  >()
  /** The negotiated capability set of each live daemon socket — see
   *  {@link MachineService.daemonSupports}. Keyed and cleared exactly like
   *  {@link MachineService.daemons}, so the two can never disagree. */
  private readonly daemonCaps = new Map<string, ReadonlySet<string>>()
  /** Preferred machine-plane attachment. The daemon map remains agent-only. */
  private readonly supervisors = new Map<
    string,
    {
      send: Send<MachineSupervisorControlMessage>
      build: PeerBuild
      caps: string[]
      /** This attachment's incarnation — the half of the fence attach reads. */
      generation: number
    }
  >()
  /** Compatibility-only server-local participant. A supervisor always wins. */
  private readonly updateParticipants = new Map<
    string,
    Send<Extract<ControlMessage, { type: 'updateGrant' }>>
  >()
  /** Online daemon connections whose current-generation inventory has not arrived yet. */
  private readonly daemonReadiness = new Map<string, DaemonReadiness>()
  private readonly inventoryPending = new Set<string>()
  private readonly inventoryWaiters = new Map<string, Set<() => void>>()
  /** Latest authenticated legacy hello, retained for fallback after supervisor detach. */
  private readonly legacyBuilds = new Map<string, { build: PeerBuild; caps: string[] }>()
  private readonly presenceGraceUntil = new Map<string, number>()
  private readonly presenceGraceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  // Per-machine queue for control messages produced while that daemon is briefly
  // offline (e.g. the local daemon during boot, or a survivor session's reattach
  // before its machine re-attaches). Flushed in order on attach (flushQueued).
  // ONLY the `queue` frames of OFFLINE_FRAME_RULES (POD-8023): every request is
  // refused at once instead, and a frame the machine repeats is dropped.
  //
  // NOT the daemon-RPC correlator (POD-318), judged deliberately: this is an
  // OFFLINE SEND QUEUE keyed by machine, not correlation state keyed by request.
  // Nothing here is waiting for an answer — a queued message may be a fire-and-
  // forget spawn — and it is the layer BELOW the broker, which sends through
  // `toMachine` and never learns whether a message went out or was parked.
  private readonly pendingByMachine = new Map<string, PendingDaemonDelivery[]>()
  /**
   * THE SEND ORDER WHILE A LINK IS JUDGED (POD-7484). A frame that may go only
   * over a safe link waits for the link's kind, which reads the workspace's
   * settings. Every frame sent to that machine meanwhile waits behind it, so
   * frames still reach a daemon in the order they were sent. The tail of each
   * machine's chain, present only while one is in flight; never rejects.
   */
  private readonly sendOrder = new Map<MachineId, Promise<void>>()
  /**
   * Latest durable inventory report received while the server-transfer fence owns
   * SQLite. Inventory is a replaceable machine fact, so one entry per machine is
   * sufficient: an abort flushes the newest report after writability returns; a
   * committed handoff leaves the sealed source untouched and the daemon reports
   * again when it reconnects to the promoted target.
   */
  private readonly deferredInventoryByMachine = new Map<
    MachineId,
    { json: string; descriptors: HarnessDescriptorWire[] }
  >()
  /**
   * Last served harness descriptors per machine (POD-4475): the daemon's
   * `inventoryReport` descriptors, forwarded to clients. In-memory like
   * `daemonReadiness` (a daemon re-reports on every connect, so nothing
   * persists), cleared with the incarnation.
   */
  private readonly harnessDescriptorsByMachine = new Map<MachineId, HarnessDescriptorWire[]>()
  /** The last inventory JSON persisted per machine; cleared with the incarnation. */
  private readonly lastInventoryJsonByMachine = new Map<MachineId, string>()
  /**
   * The credential lifecycle's whole view of this service (see
   * {@link EnrollmentHost}): the injected deps plus the two inventory effects a
   * credential write has. Built once so `./enrollment.ts` never reaches the
   * protected fields.
   */
  private readonly revokedMachines = new Set<MachineId>()
  private readonly credentialEpochs = new Map<MachineId, number>()
  private readonly credentialConnections = new Map<MachineId, Set<() => void>>()

  /** A handshake begun before a revoke cannot attach after it. */
  credentialFence(): (id: MachineId) => boolean {
    const epochs = new Map(this.credentialEpochs)
    return (id) => (epochs.get(id) ?? 0) === (this.credentialEpochs.get(id) ?? 0)
  }

  registerCredentialConnection(id: MachineId, close: () => void): () => void {
    if (this.revokedMachines.has(id)) {
      close()
      return () => {}
    }
    let connections = this.credentialConnections.get(id)
    if (!connections) {
      connections = new Set()
      this.credentialConnections.set(id, connections)
    }
    connections.add(close)
    return () => {
      connections.delete(close)
      if (connections.size === 0) this.credentialConnections.delete(id)
    }
  }

  retireIncarnation(id: MachineId): void {
    this.pendingByMachine.delete(id)
    const ended = this.daemons.get(id)
    if (this.daemons.delete(id)) this.deps.linkClosed?.(id)
    if (ended !== undefined) this.linkEnded(id, ended)
    this.daemonReadiness.delete(id)
    this.daemonCaps.delete(id)
    this.supervisors.delete(id)
    this.updateParticipants.delete(id)
    this.legacyBuilds.delete(id)
    this.inventoryPending.delete(id)
    this.lastInventoryJsonByMachine.delete(id)
    this.harnessDescriptorsByMachine.delete(id)
    this.settleInventoryWaiters(id)
    this.clearPresenceGrace(id)
    const connections = this.credentialConnections.get(id)
    this.credentialConnections.delete(id)
    for (const close of connections ?? []) close()
  }

  private readonly enrollmentHost: EnrollmentHost

  private readonly offMachineRefresh: () => void

  constructor(private readonly deps: MachinesDeps) {
    this.offMachineRefresh = localRefreshOf(deps.store).on(
      ['machine', 'machineAccess'],
      async (change) => {
        // A lost log position rechecks only machines with state held here.
        const ids =
          'all' in change
            ? [
                ...new Set([
                  ...this.credentialConnections.keys(),
                  ...this.daemons.keys(),
                  ...this.supervisors.keys(),
                  ...this.updateParticipants.keys(),
                  ...this.revokedMachines,
                ]),
              ]
            : change.kind === 'machineAccess'
              ? [...new Set(change.ids.map((id) => parseMachineAccessRowId(id).machineId))]
              : change.ids
        const rows = await deps.store.machines.getMachines(ids)
        for (const id of ids) this.applyMachineWrite(id, rows.get(id)?.revokedAt ?? null)
      },
    )
    // Built here, not as a field initializer: `deps` is a parameter property and
    // under ES2022 class-field semantics field initializers run BEFORE it lands.
    this.enrollmentHost = {
      deps,
      hasSupervisor: (machineId) => this.hasSupervisor(machineId),
      retireIncarnation: (machineId) => this.retireIncarnation(machineId),
    }
  }

  /** The local refresh reads committed machine rows, whichever process wrote.
   * A revocation fences and retires the
   * machine's live connections; a delete or a live row clears the fence.
   */
  private applyMachineWrite(id: string, revokedAt: string | null): void {
    if (revokedAt) {
      if (!this.revokedMachines.has(asMachineId(id))) {
        this.revokedMachines.add(asMachineId(id))
        this.credentialEpochs.set(
          asMachineId(id),
          (this.credentialEpochs.get(asMachineId(id)) ?? 0) + 1,
        )
      }
      this.retireIncarnation(asMachineId(id))
    } else this.revokedMachines.delete(asMachineId(id))
  }

  /** Deployment label supplied by the composition root. */
  get instanceId(): string {
    return this.deps.instanceId
  }

  /** The installation's public identity, supplied by the composition root. */
  get installationId(): string | undefined {
    return this.deps.installationId
  }

  async rotateCredential(
    machineId: MachineId,
    rotation: import('@podium/protocol').MachineCredentialRotation,
    transcript: string,
  ): Promise<boolean> {
    if (this.presenceReadOnly) return false
    return this.deps.store.machines.rotateCredential(machineId, rotation, transcript)
  }

  /** This server's own fleet install, when it has one. */
  get hostMachine(): HostMachine {
    return this.deps.hostMachine
  }

  private get presenceReadOnly(): boolean {
    return this.deps.recoveryOnly === true || this.deps.store.transferFenceActive
  }

  /** Register a machine's daemon socket (the bookkeeping half of attachDaemon —
   *  the registry orchestrates adoption/flush/reattach around this). */
  async attach(
    machineId: MachineId,
    transport: DaemonControlPeer,
    caps: readonly string[] = [],
  ): Promise<void> {
    if (this.revokedMachines.has(machineId)) throw new Error('machine is revoked')
    // Before the transport is installed, so every send in the meantime still
    // queues behind the frames being judged and the flush keeps their order.
    // Only when frames DID queue while the daemon was away: with nothing to
    // judge the transport is installed at once, as before the fence, so a frame
    // sent right after attach reaches this daemon and never the socket it
    // replaces (an awaited no-op fence let a synchronous agentRelayResult go to
    // the previous transport).
    if (this.pendingByMachine.has(machineId)) await this.fenceQueued(machineId)
    const replaced = this.daemons.get(machineId)
    this.daemons.set(machineId, transport)
    if (replaced !== undefined && replaced !== transport) this.linkEnded(machineId, replaced)
    // WHAT THIS SOCKET CAN DO, for as long as this socket lasts (POD-3239). Kept
    // beside `daemons` and cleared with it: the question "does the daemon
    // holding this session report applied geometry?" is a question about a live
    // connection, and answering it from a persisted list would keep saying yes
    // after a downgrade.
    this.daemonCaps.set(machineId, new Set(caps))
    // A persisted inventory describes the PREVIOUS connection. Until this daemon
    // reports, treating an old `installed: false` as current turns startup into a
    // confident false negative.
    this.inventoryPending.add(machineId)
    this.daemonReadiness.set(machineId, {
      state: 'attached',
      reason: 'inventory pending',
      quarantinedBindings: 0,
    })
    if (!this.supervisors.has(machineId) && !this.presenceReadOnly) {
      await this.deps.store.machines.setPresenceSource(machineId, 'legacy-daemon')
      this.clearPresenceGrace(machineId)
    }
    // The daemon may have (re-)registered/touched its machine row on the way in
    // (pair/hello, or a test upserting directly before attaching).
    await this.recordAvailability(machineId)
  }

  /**
   * Record that a Podium component durably runs on a machine (POD-2700).
   *
   * ADDITIVE and idempotent — see `MachinesRepository.addMachineComponent` for
   * why. The cheap-path guard matters: this runs on EVERY daemon attach, and
   * without it a reconnect storm would broadcast the whole fleet projection once
   * per socket for a fact that did not change.
   */
  async recordComponent(machineId: MachineId, component: MachineComponent): Promise<void> {
    if (this.presenceReadOnly) return
    if (!(await this.deps.store.machines.addMachineComponent(machineId, component))) return
  }

  /** Server intent returned to the parent after every supervisor attach. */
  async serviceAssignment(machineId: MachineId): Promise<MachineServiceAssignment> {
    return (
      (await this.deps.store.machines.getMachine(machineId))?.serviceAssignment ?? {
        server: false,
        agentExecution: false,
      }
    )
  }

  /**
   * Is this hello from an incarnation OLDER than the one currently attached?
   *
   * The gateway has to ask BEFORE it answers the handshake — a refusal must not
   * establish, or the peer's frames would be admitted for the length of one
   * round trip — while {@link MachineService.attachSupervisor} asks again as its
   * own first act, for callers that reach it directly. One predicate, so the two
   * cannot drift; no await between the two questions, so nothing can attach in
   * between.
   */
  supervisorSuperseded(machineId: MachineId, build: PeerBuild): boolean {
    const attached = this.attachedSupervisorGeneration(machineId)
    return attached !== undefined && attached > supervisorGenerationOf(build)
  }

  /** The incarnation currently holding this machine's supervisor slot, for the
   *  refusal log: "which one am I behind?" is the first question a human asks. */
  attachedSupervisorGeneration(machineId: MachineId): number | undefined {
    return this.supervisors.get(machineId)?.generation
  }

  /**
   * Admit a parent's machine socket, or refuse it as an older incarnation.
   *
   * THE FENCE IS ON BOTH SIDES OF THE HANDOVER NOW (POD-3752). Detach was
   * already fenced by socket identity, but attach was last-writer-wins, and on
   * the coordinator the server dies between the outgoing parent and its
   * successor: all three clients then reconnect on independent backoff, so
   * which hello lands last is a lottery. When the outgoing parent's won, it
   * wrote the version it was about to stop running onto the row and took the
   * map slot the successor held — and nothing could repair either, because a
   * supervised daemon does not report the build and the successor had no reason
   * to say hello again. The row stayed on the old version, the update never
   * settled, and the machine showed `restarting` for ever.
   *
   * So an incarnation OLDER than the one attached is refused outright: no row
   * write, no map displacement, nothing broadcast. Equal (an ordinary
   * reconnect) or newer replaces, as before. Nothing is remembered about the
   * refused peer, which is what lets the abort path work: once the newer
   * socket closes the map is empty, and the predecessor can serve again.
   */
  async attachSupervisor(
    machineId: MachineId,
    send: Send<MachineSupervisorControlMessage>,
    build: PeerBuild,
    caps: string[],
  ): Promise<SupervisorAttachOutcome> {
    if (this.revokedMachines.has(machineId) || this.supervisorSuperseded(machineId, build))
      return 'superseded'
    const generation = supervisorGenerationOf(build)
    // Fenced replacement: the old socket may still close, but cannot detach this one.
    this.supervisors.set(machineId, { send, build, caps: [...caps], generation })
    this.clearPresenceGrace(machineId)
    await this.recordAvailability(machineId)
    if (this.presenceReadOnly) return 'attached'
    await this.deps.store.machines.setMachineBuild(
      machineId,
      build,
      caps,
      new Date().toISOString(),
      'supervisor',
    )
    send({ type: 'serviceAssignment', assignment: await this.serviceAssignment(machineId) })
    return 'attached'
  }

  /**
   * Does THIS socket still hold the machine's supervisor slot?
   *
   * SOCKET IDENTITY, not the incarnation number, and deliberately the same
   * question detach has always asked: the map entry IS what "is the supervisor"
   * means everywhere else, so the close fence and the message-path fence
   * (POD-3782) cannot drift into two notions of holding the slot. An entry that
   * belongs to someone else and no entry at all both answer no — a socket whose
   * successor has gone away does not silently inherit the slot back, it has to
   * say hello again.
   */
  supervisorHolds(machineId: MachineId, send: Send<MachineSupervisorControlMessage>): boolean {
    return this.supervisors.get(machineId)?.send === send
  }

  async detachSupervisor(
    machineId: MachineId,
    send: Send<MachineSupervisorControlMessage>,
  ): Promise<boolean> {
    if (!this.supervisorHolds(machineId, send)) return false
    this.supervisors.delete(machineId)
    await this.recordAvailability(machineId)
    if (this.presenceReadOnly) {
      return true
    }
    const legacy = this.legacyBuilds.get(machineId)
    if (this.daemons.has(machineId) && legacy) {
      await this.deps.store.machines.setMachineBuild(
        machineId,
        legacy.build,
        legacy.caps,
        new Date().toISOString(),
        'legacy-daemon',
      )
      this.clearPresenceGrace(machineId)
    } else if (this.daemons.has(machineId)) {
      await this.deps.store.machines.setPresenceSource(machineId, 'legacy-daemon')
      this.clearPresenceGrace(machineId)
    } else {
      this.beginPresenceGrace(machineId)
    }
    return true
  }

  hasSupervisor(machineId: MachineId): boolean {
    return this.supervisors.has(machineId)
  }

  async recordLegacyBuild(
    machineId: MachineId,
    build: PeerBuild,
    caps: string[],
    at: string,
  ): Promise<void> {
    this.legacyBuilds.set(machineId, { build, caps: [...caps] })
    if (this.presenceReadOnly || this.supervisors.has(machineId)) return
    await this.deps.store.machines.setMachineBuild(machineId, build, caps, at, 'legacy-daemon')
  }

  async recordSupervisorReport(
    machineId: MachineId,
    services: MachineServiceReport,
    at: string,
  ): Promise<void> {
    if (this.presenceReadOnly) return
    const supervisor = this.supervisors.get(machineId)
    if (!supervisor) return
    await this.deps.store.machines.setSupervisorPresence(
      machineId,
      supervisor.build,
      supervisor.caps,
      services,
      at,
    )
  }

  /**
   * Register the pre-supervisor server-local update participant for the migration
   * window. It keeps old server-only installations visible and updateable until
   * their first normal update starts a supervisor; it never outranks one.
   */
  attachUpdateParticipant(
    machineId: MachineId,
    send: Send<Extract<ControlMessage, { type: 'updateGrant' }>>,
  ): void {
    const existing = this.updateParticipants.get(machineId)
    if (existing && existing !== send) {
      throw new Error("machine '" + machineId + "' already has an update participant")
    }
    this.updateParticipants.set(machineId, send)
    if (!this.supervisors.has(machineId)) this.clearPresenceGrace(machineId)
  }

  detachUpdateParticipant(
    machineId: MachineId,
    send?: Send<Extract<ControlMessage, { type: 'updateGrant' }>>,
  ): boolean {
    if (send !== undefined && this.updateParticipants.get(machineId) !== send) return false
    const removed = this.updateParticipants.delete(machineId)
    if (!removed) return false
    if (!this.supervisors.has(machineId) && !this.daemons.has(machineId)) {
      this.beginPresenceGrace(machineId)
    }
    return true
  }

  /** Flush control messages buffered while this machine was offline (e.g. a boot
   *  session's spawn produced before the host daemon's ws connected). Every queue is
   *  keyed by a real machine id, so there is nothing to carry over on attach. */
  /**
   * THE RECONNECT FENCE (POD-6293). Drop every frame queued for this machine
   * whose session owner lost their authority after it was queued, so a daemon
   * coming back cannot be handed work its owner may no longer do. Frames queued
   * while this runs are judged too, in order. Returns how many were dropped.
   */
  async fenceQueued(machineId: MachineId): Promise<number> {
    const fence = this.deps.fenceQueuedDelivery
    if (!fence) return 0
    let dropped = 0
    let judged = 0
    for (;;) {
      const pending = this.pendingByMachine.get(machineId)
      if (!pending || judged >= pending.length) return dropped
      const batch = pending.slice(judged)
      const verdicts = await Promise.all(
        batch.map(async (delivery) => {
          const sessionId = fencedSessionOf(delivery)
          return sessionId !== undefined && (await fence(sessionId, delivery.queuedAt))
        }),
      )
      const fenced = new Set(batch.filter((_, index) => verdicts[index]))
      if (fenced.size > 0) {
        log.warn('dropped frames queued for a reconnecting daemon whose owner lost access', {
          machineId,
          dropped: fenced.size,
        })
        const kept = (this.pendingByMachine.get(machineId) ?? []).filter((d) => !fenced.has(d))
        if (kept.length > 0) this.pendingByMachine.set(machineId, kept)
        else this.pendingByMachine.delete(machineId)
      }
      dropped += fenced.size
      judged += batch.length - fenced.size
    }
  }

  async flushQueued(machineId: MachineId): Promise<void> {
    const row = await this.deps.store.machines.getMachine(machineId)
    if (!row || row.revokedAt) {
      this.pendingByMachine.delete(machineId)
      return
    }
    const transport = this.daemons.get(machineId)
    if (!transport) return
    const pending = this.pendingByMachine.get(machineId)
    if (!pending) return
    this.pendingByMachine.delete(machineId)
    // In the order they were queued: only `queue` frames are here (POD-8023), and
    // none of them withdraws another.
    for (const delivery of pending) sendControl(transport, delivery.message)
  }

  /** Drop a machine's daemon socket (the bookkeeping half of detachDaemon).
   *
   *  `send` identifies the socket that closed. A daemon that reconnects before its
   *  previous socket's `close` fires (the keepalive sweep terminates a wedged socket
   *  a beat AFTER the new one has attached) would otherwise have its FRESH
   *  registration deleted by the dead socket's close — leaving the machine
   *  permanently unroutable while its daemon sits happily connected: every control
   *  message queues in `pendingByMachine` and every daemon-routed tRPC call dies on
   *  the 35s "no daemon answered" timeout.
   *
   *  Returns false when the closing socket is already superseded (nothing to do). */
  /**
   * ASK THE DAEMON FOR THE SESSIONS IT HOLDS (POD-7684), once after every connect, behind the
   * frames queued for it. Never queued: a daemon that did not offer
   * `CAP_MACHINE_SESSIONS_HELD_V1` is asked nothing, and a lost request is asked again by the
   * next connect.
   */
  requestSessionsHeld(machineId: MachineId): void {
    const transport = this.daemons.get(machineId)
    if (!transport || !this.daemonSupports(machineId, CAP_MACHINE_SESSIONS_HELD_V1)) return
    const requestId = randomUUID()
    this.heldRequests.set(machineId, { requestId, transport, sentAfter: new Set() })
    void this.toMachine(machineId, { type: 'machineSessionsHeldRequest', requestId }).catch(
      (err: unknown) => {
        log.warn('the request for the sessions a machine holds was not sent', { machineId, err })
        if (this.heldRequests.get(machineId)?.requestId === requestId)
          this.heldRequests.delete(machineId)
      },
    )
  }

  /**
   * The request this answer names, if it is the one open on the machine's current connection:
   * the sessions a start or a reattach was sent to since, a set that keeps growing until
   * {@link endSessionsHeldRequest}.
   */
  sessionsHeldRequest(machineId: MachineId, requestId: string): ReadonlySet<SessionId> | undefined {
    const open = this.heldRequests.get(machineId)
    if (!open || open.requestId !== requestId) return undefined
    if (this.daemons.get(machineId) !== open.transport) return undefined
    return open.sentAfter
  }

  /** The answer to this request has been applied. */
  endSessionsHeldRequest(machineId: MachineId, requestId: string): void {
    if (this.heldRequests.get(machineId)?.requestId === requestId)
      this.heldRequests.delete(machineId)
  }

  detach(machineId: MachineId, transport?: DaemonControlPeer): boolean {
    if (transport !== undefined && this.daemons.get(machineId) !== transport) return false
    const ended = this.daemons.get(machineId)
    this.daemons.delete(machineId)
    this.deps.linkClosed?.(machineId)
    if (ended !== undefined) this.linkEnded(machineId, ended)
    this.heldRequests.delete(machineId)
    this.daemonReadiness.delete(machineId)
    void this.recordAvailability(machineId).catch(() => {})
    this.daemonCaps.delete(machineId)
    this.inventoryPending.delete(machineId)
    this.settleInventoryWaiters(machineId)
    if (!this.supervisors.has(machineId)) this.beginPresenceGrace(machineId)
    return true
  }

  private clearPresenceGrace(machineId: MachineId): void {
    this.presenceGraceUntil.delete(machineId)
    const timer = this.presenceGraceTimers.get(machineId)
    if (timer) clearTimeout(timer)
    this.presenceGraceTimers.delete(machineId)
  }

  private beginPresenceGrace(machineId: MachineId): void {
    this.clearPresenceGrace(machineId)
    this.presenceGraceUntil.set(machineId, Date.now() + MACHINE_PRESENCE_GRACE_MS)
    const timer = setTimeout(() => {
      this.presenceGraceTimers.delete(machineId)
      this.presenceGraceUntil.delete(machineId)
      this.deps.conditionChanged?.(machineId)
    }, MACHINE_PRESENCE_GRACE_MS)
    timer.unref?.()
    this.presenceGraceTimers.set(machineId, timer)
  }

  private isMachineOnline(machineId: MachineId): boolean {
    if (this.supervisors.has(machineId)) return true
    if (this.updateParticipants.has(machineId)) return true
    if (this.daemons.has(machineId)) return true
    return (this.presenceGraceUntil.get(machineId) ?? 0) > Date.now()
  }

  /** True when machineId has a live daemon socket right now. */
  hasDaemon(machineId: MachineId): boolean {
    return this.daemons.has(machineId)
  }

  /**
   * The machine's live daemon link in this process, or `undefined`: compared by identity only,
   * to tell one link from the next (POD-8022).
   */
  daemonLink(machineId: MachineId): DaemonControlPeer | undefined {
    return this.daemons.get(machineId)
  }

  /** Hear when a daemon link of this process ends (POD-8022). Returns the unsubscribe. */
  onLinkEnded(listener: (machineId: MachineId, link: DaemonControlPeer) => void): () => void {
    this.linkEndedListeners.add(listener)
    return () => this.linkEndedListeners.delete(listener)
  }

  private linkEnded(machineId: MachineId, link: DaemonControlPeer): void {
    for (const listener of this.linkEndedListeners) {
      try {
        listener(machineId, link)
      } catch (err) {
        log.warn('a link-ended listener failed', { machineId, err })
      }
    }
  }

  /**
   * Did the daemon currently attached for `machineId` negotiate this capability?
   *
   * False when no daemon is attached, which is the right answer rather than a
   * missing one: a session whose machine is offline has nothing reporting
   * anything, and the caller's fallback is the conservative branch.
   */
  daemonSupports(machineId: MachineId, cap: string): boolean {
    return this.daemonCaps.get(machineId)?.has(cap) === true
  }

  /** Why a frame carrying a secret may not go to this machine's link of `kind`, if it may not. */
  private secretUnsafe(machineId: MachineId, kind: DaemonLinkKind | undefined): string | undefined {
    if (!this.daemons.has(machineId)) return 'no daemon is connected'
    if (!this.daemonSupports(machineId, CAP_SESSION_ACCESS)) return 'its daemon is too old'
    return this.linkUnsafe(machineId, kind)
  }

  /** Why a secret may not go to `machineId`'s live daemon link of `kind`, if it may not. */
  private linkUnsafe(machineId: MachineId, kind: DaemonLinkKind | undefined): string | undefined {
    if (!this.daemons.has(machineId)) return 'no daemon is connected'
    if (kind === 'plain') return 'its connection is not encrypted'
    return undefined
  }

  /**
   * Why a login file may not cross a live daemon link of `kind`, if it may not
   * (credential management §8; POD-6906 S2). Stricter than the access rule: a
   * link the server has not classified is refused too, because a login file is
   * a harness's whole sign-in, not one session's access.
   */
  private loginKindUnsafe(
    machineId: MachineId,
    kind: DaemonLinkKind | undefined,
  ): string | undefined {
    if (!this.daemons.has(machineId)) return 'no daemon is connected'
    if (kind === 'plain') return 'its connection is not encrypted'
    if (kind === undefined) return 'the server cannot tell whether its connection is encrypted'
    return undefined
  }

  /** The connected daemon's link kind, judged now; undefined without a judge or a daemon. */
  private async linkKindNow(machineId: MachineId): Promise<DaemonLinkKind | undefined> {
    return await this.deps.daemonLinkKind?.(machineId)
  }

  /**
   * Why a login file may not cross `machineId`'s live daemon link now, if it
   * may not, judged with the workspace's settings as they are now. A preflight:
   * the send judges again.
   */
  async loginLinkUnsafe(machineId: MachineId): Promise<string | undefined> {
    for (let attempt = 0; attempt < LINK_JUDGE_ATTEMPTS; attempt++) {
      const transport = this.daemons.get(machineId)
      if (transport === undefined) return 'no daemon is connected'
      const kind = await this.linkKindNow(machineId)
      // A socket that replaced the judged one is judged on its own.
      if (this.daemons.get(machineId) === transport) return this.loginKindUnsafe(machineId, kind)
    }
    return LINK_KEPT_CHANGING
  }

  /** Wait briefly for the live daemon's first inventory, requesting it now. */
  async waitForInventory(machineId: MachineId, timeoutMs = 25_000): Promise<void> {
    if (!this.inventoryPending.has(machineId)) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let settle!: () => void
    const reported = new Promise<void>((resolve) => {
      settle = () => {
        if (timer) clearTimeout(timer)
        this.inventoryWaiters.get(machineId)?.delete(settle)
        resolve()
      }
      const waiters = this.inventoryWaiters.get(machineId)
      if (waiters) waiters.add(settle)
      else this.inventoryWaiters.set(machineId, new Set([settle]))
      timer = setTimeout(settle, timeoutMs)
      timer.unref?.()
    })
    this.toMachine(machineId, { type: 'inventoryRequest' })
    await reported
  }

  private settleInventoryWaiters(machineId: MachineId): void {
    const waiters = this.inventoryWaiters.get(machineId)
    this.inventoryWaiters.delete(machineId)
    for (const settle of waiters ?? []) settle()
  }

  /**
   * Route a control message to the daemon that owns `machineId`. With no link
   * here, {@link OFFLINE_FRAME_RULES} decides: refused, dropped, or (a short
   * named list) queued and flushed in order on the machine's next attach.
   *
   * Settles once the frame was sent, queued or dropped. A refusal
   * (`RefusedSendError` and the others below) means nothing was sent and
   * nothing queued: a frame refused without waiting throws, one refused after
   * waiting rejects. A frame that may go only over a safe link (one holding
   * a secret, a login-file request, a server promotion) is judged against the
   * workspace's settings as they are at the send (POD-7484), so its caller must
   * await this; any other frame goes out before this returns unless one such
   * judgement for the same machine is still in flight, and then right behind it.
   */
  readonly toMachine = (machineId: MachineId, msg: ControlMessage): Promise<void> => {
    if (!judgedAtSend(msg) && !this.sendOrder.has(machineId)) {
      // Refused at once, it throws at once, as every caller has relied on.
      this.deliverControl(machineId, msg, undefined)
      return SENT
    }
    return this.inSendOrder(machineId, async () => {
      if (!judgedAtSend(msg)) {
        this.deliverControl(machineId, msg, undefined)
        return
      }
      for (let attempt = 0; ; attempt++) {
        const transport = this.daemons.get(machineId)
        const kind = transport === undefined ? undefined : await this.linkKindNow(machineId)
        // Sent at once after the judgement, with no await between: the frame
        // goes to the very socket that was judged.
        if (this.daemons.get(machineId) === transport) {
          this.deliverControl(machineId, msg, kind)
          return
        }
        if (attempt + 1 >= LINK_JUDGE_ATTEMPTS) {
          throw new RefusedSendError(
            `refusing to send ${msg.type} to ${machineId}: ${LINK_KEPT_CHANGING}`,
          )
        }
      }
    })
  }

  /** Run `send` after every frame already waiting for `machineId`, in order. */
  private inSendOrder(machineId: MachineId, send: () => Promise<void>): Promise<void> {
    const sent = (this.sendOrder.get(machineId) ?? Promise.resolve()).then(send)
    const tail = sent.then(
      () => {},
      () => {},
    )
    this.sendOrder.set(machineId, tail)
    void tail.then(() => {
      if (this.sendOrder.get(machineId) === tail) this.sendOrder.delete(machineId)
    })
    // A caller that does not await a frame it may drop (every frame that is
    // not judged at the send) must not raise an unhandled rejection; a caller
    // that awaits still receives the refusal.
    sent.catch(() => {})
    return sent
  }

  /**
   * The send itself, synchronous: every fence, then the socket or the offline
   * queue. `kind` is the judgement of the live link, made just before for a
   * frame judged at the send.
   */
  private deliverControl(
    machineId: MachineId,
    msg: ControlMessage,
    kind: DaemonLinkKind | undefined,
  ): void {
    if (this.revokedMachines.has(machineId)) return
    // With no link here, OFFLINE_FRAME_RULES decides (below). The checks before it
    // are about the link a frame would go over.
    const linked = this.daemons.has(machineId)
    // One-off context reads/cancellations belong to the currently connected
    // peer. Never sent to an older peer.
    if (
      (msg.type === 'runtimeContextReadRequest' || msg.type === 'runtimeContextReadCancel') &&
      linked &&
      !this.daemonSupports(machineId, CAP_CONTEXT_READ_V1)
    )
      throw new RefusedSendError('Context read transport is disconnected or unsupported')
    // A MACHINE-COMMAND FRAME GOES ONLY OVER A LINK THAT TAKES THEM (POD-7688). The database
    // holds every command; the daemon's next mark on a live link sends what is missing, in order.
    if (
      MACHINE_COMMAND_CONTROL_TYPES.has(msg.type) &&
      linked &&
      !this.daemonSupports(machineId, CAP_MACHINE_COMMANDS_V1)
    )
      throw new RefusedSendError(`no machine-command link to ${machineId}`)
    // SO DOES A MACHINE QUERY FRAME (POD-8022): a link that did not take machine queries is
    // refused at once; with no link, OFFLINE_FRAME_RULES refuses the query and drops its cancel.
    if (
      MACHINE_QUERY_CONTROL_TYPES.has(msg.type) &&
      linked &&
      !this.daemonSupports(machineId, CAP_MACHINE_QUERIES_V1)
    )
      throw new RefusedSendError(`no machine-query link to ${machineId}`)
    // SO DOES A MACHINE REPORT ANSWER (POD-7725): it answers the handshake or batch of a live
    // link, and the daemon asks again after its next connect.
    if (
      (msg.type === 'machineReportsResume' || msg.type === 'machineReportsSaved') &&
      linked &&
      !this.daemonSupports(machineId, CAP_MACHINE_REPORTS_V1)
    )
      throw new RefusedSendError(`no machine-report link to ${machineId}`)
    // A ROOT CHECKED AGAINST ITS REPOSITORY GOES ONLY TO A DAEMON THAT CHECKS IT
    // (POD-7503). The frame names the repository so the daemon can refuse a
    // symlinked root; an older daemon drops that field unseen and would follow the link.
    if (carriesRepoRoot(msg) && linked && !this.daemonSupports(machineId, CAP_REPO_ROOT_CHECK))
      throw new RefusedSendError(REPO_ROOT_UNCHECKED)
    // A LOGIN FILE CROSSES ONLY A SAFE LINK AND IS NEVER QUEUED (credential
    // management §8; POD-6906 S2). The install carries the file; the export asks
    // the daemon to send it back over the same link. Both are judged at the send,
    // for propagation and for the legacy pairing copy alike.
    if (msg.type === 'credentialExportRequest' || msg.type === 'credentialInstallRequest') {
      const unsafe = this.loginKindUnsafe(machineId, kind)
      if (unsafe) {
        throw new RefusedSendError(
          `refusing to ${msg.type === 'credentialExportRequest' ? 'ask for' : 'send'} a login file ${msg.type === 'credentialExportRequest' ? 'from' : 'to'} ${machineId}: ${unsafe}`,
        )
      }
    }
    // The RPC broker may await before sending, and the live peer can change
    // after propagation's preflight. Check the peer we actually send to; never
    // queue credential bytes for an offline or downgraded replacement.
    if (
      (msg.type === 'credentialExportRequest' || msg.type === 'credentialInstallRequest') &&
      msg.propagation &&
      !this.daemonSupports(machineId, CAP_CREDENTIAL_IDENTITY_GUARD)
    ) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `Upgrade the daemon on ${machineId} before copying a login: the current peer cannot enforce account identity preservation.`,
      })
    }
    // A SECRET IS NEVER QUEUED (credential management §8). The access was
    // attached for the daemon connected when the launch was resolved; if that
    // socket went away or was replaced by an older daemon or a plain link since,
    // the frame is refused here rather than parked for whatever connects next.
    if (carriesAccessSecret(msg)) {
      const unsafe = this.secretUnsafe(machineId, kind)
      if (unsafe) {
        throw new RefusedSendError(`refusing to send a credential to ${machineId}: ${unsafe}`)
      }
    }
    // A SERVER PROMOTION IS NEVER QUEUED either (credential management §7). The
    // transfer checked the target before committing, but the RPC awaits before it
    // sends. A parked promote would reach whatever daemon attaches next, after the
    // transfer timed out as uncertain or was aborted (and ahead of the abort
    // queued behind it), with the vault key when it holds one. The key also needs
    // a link that is not plain. The capability that matters (taking the key) is
    // the transfer's own preflight, so only the live link is judged here.
    if (msg.type === 'serverTransferPromoteRequest') {
      const unsafe = carriesVaultKey(msg) ? this.linkUnsafe(machineId, kind) : undefined
      if (unsafe) {
        throw new RefusedSendError(
          `refusing to send the server promotion to ${machineId}: ${unsafe}`,
        )
      }
    }
    // Keep target and origin together: aggregate task timings cannot distinguish
    // a repeated target from a sweep, or an offline queue from a fresh request.
    if (msg.type === 'kill') {
      log.info('session kill requested', {
        sessionId: msg.sessionId,
        machineId,
        delivery: linked ? 'connected' : 'queued',
        caller: new Error('kill origin').stack,
      })
    }
    if (msg.type === 'updateGrant') {
      const supervisor = this.supervisors.get(machineId)
      if (supervisor) {
        supervisor.send(msg)
        return
      }
      const participant = this.updateParticipants.get(machineId)
      if (participant) {
        participant(msg)
        return
      }
    }
    const transport = this.daemons.get(machineId)
    if (transport) {
      // A start or a reattach sent after the request: the list may not hold it (POD-7684).
      if (msg.type === 'spawn' || msg.type === 'reattach') {
        this.heldRequests.get(machineId)?.sentAfter.add(msg.sessionId)
      }
      sendControl(transport, msg)
      return
    }
    // NO LINK HERE (POD-8023): the table decides, and only its `queue` frames wait.
    switch (OFFLINE_FRAME_RULES[msg.type]) {
      case 'refuse':
        throw new RefusedSendError(`no daemon is connected to ${machineId}`)
      case 'drop':
        return
      case 'queue': {
        const q = this.pendingByMachine.get(machineId)
        const delivery = { message: msg, queuedAt: Date.now() }
        if (q) q.push(delivery)
        else this.pendingByMachine.set(machineId, [delivery])
      }
    }
  }

  /** Route canonical PTY bytes without re-encoding on a capable daemon transport. */
  readonly toPtyInput = (machineId: MachineId, input: DaemonPtyInputBatch): void => {
    // Typed bytes keep their place behind a frame whose link is being judged.
    if (this.sendOrder.has(machineId)) {
      void this.inSendOrder(machineId, async () => this.deliverPtyInput(machineId, input))
      return
    }
    this.deliverPtyInput(machineId, input)
  }

  private deliverPtyInput(machineId: MachineId, input: DaemonPtyInputBatch): void {
    if (this.revokedMachines.has(machineId)) return
    if (input.bytes.byteLength === 0) return
    // Typed bytes for a machine with no link here are dropped, never typed later (POD-8023).
    const transport = this.daemons.get(machineId)
    if (transport) sendPtyInput(transport, input)
  }

  // ---- machine admin + daemon pairing/auth ----

  /** Issue a short-lived, single-use pairing code for a new daemon (UI shows it).
   *  Hub role only — without an injected pairing manager this server does not
   *  accept new machines, so minting is a caller error, surfaced loudly. */
  async mintPairingCode(grant: PairingGrant = {}): Promise<string> {
    if (!this.deps.pairing)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'inbound pairing is disabled on this server',
      })
    return await this.deps.pairing.mint(grant)
  }

  /** The minter's authorization generation, which a pairing code is bound to. */
  async ownerAuthzGeneration(owner: UserId): Promise<number | undefined> {
    return await this.deps.store.users.authzGenerationOf(owner)
  }

  async mintClientRegistrationCode(
    request: { machineId: MachineId; publicKey?: string },
    actor: UserId,
  ): Promise<string> {
    return credentials.mintClientRegistrationCode(this.enrollmentHost, request, actor)
  }

  /** Bind replacement authority to the revoked credential, never merely its id. */
  async mintReplacementPairingCode(
    id: MachineId,
    grant: PairingGrant,
    byAdmin = false,
  ): Promise<string> {
    return credentials.withMachineTransition(this.enrollmentHost, id, async () => {
      const row = await this.deps.store.machines.getMachine(id)
      if (!row?.revokedAt)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'replacement requires a revoked machine',
        })
      if (row.supersededBy)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'superseded machine identities cannot be re-enrolled',
        })
      if (
        !byAdmin &&
        (!grant.ownerUserId || (await this.deps.store.machines.custodian(id)) !== grant.ownerUserId)
      ) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'replacement requires an administrator or the machine grantee',
        })
      }
      const incarnation = await this.deps.store.machines.credentialIncarnation(id)
      if (!incarnation)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'replacement credential is absent',
        })
      return await this.mintPairingCode({
        ...grant,
        replaceMachineId: id,
        replaceIncarnation: incarnation,
      })
    })
  }

  /**
   * Authenticate a daemon's handshake frame — see
   * {@link credentials.authenticateDaemon} for the pair/hello contract and the
   * disjoint guards: pairing checks row collisions before redeeming a code;
   * hello requires an existing, unrevoked database credential.
   */
  async authenticateDaemon(
    frame: credentials.MachineAuthenticationFrame,
    options: credentials.DaemonAuthenticationOptions = {},
  ): Promise<
    | {
        ok: true
        machineId: MachineId
        name: string
        token?: string
        enrolledPublicKey?: string
        pairingGrant?: PairingGrant
        bindingConfirmations?: BindingConfirmations
        legacyBindingOwners?: Readonly<Record<string, string>>
      }
    | { ok: false; reason: string }
  > {
    // Read inventory before consuming a one-use pairing code. A failed lookup
    // can retry the entire handshake; none of these facts leave before auth.
    // The claimed machine's custodian is read here for the same reason.
    const facts =
      options.bindingSessionIds === undefined
        ? undefined
        : await this.deps.store.sessions.bindingConfirmations(options.bindingSessionIds)
    const claimedCustodian =
      facts === undefined ? null : await this.deps.store.machines.custodian(frame.machineId)
    const result = await credentials.authenticateDaemon(this.enrollmentHost, frame, {
      ...options,
      ...(this.presenceReadOnly ? { verifyOnly: true } : {}),
    })
    if (!result.ok) return result
    if (facts === undefined) {
      // A peer that sends no inventory gets the owners of the sessions placed
      // on it, which it already runs: nothing about anyone else's sessions.
      return {
        ...result,
        legacyBindingOwners: await this.deps.store.sessions.bindingOwnersForMachine(
          result.machineId,
        ),
      }
    }
    // A pairing hands custody to the code's minter in the same transaction.
    const custodian =
      frame.type === 'pair'
        ? (result.pairingGrant?.ownerUserId ?? null)
        : result.machineId === frame.machineId
          ? claimedCustodian
          : null
    const bindingConfirmations = disclosedBindingFacts(facts, result.machineId, custodian)
    return {
      ...result,
      bindingConfirmations,
      legacyBindingOwners: Object.fromEntries(
        Object.entries(bindingConfirmations).flatMap(([id, fact]) =>
          fact.owner === null ? [] : [[id, fact.owner]],
        ),
      ),
    }
  }

  /** Transfer ownership in the database.
   *  See {@link credentials.transferOwnership}. */
  async transferOwnership(
    machineId: MachineId,
    newOwnerUserId: UserId,
    opts: { skipRowUpdate?: boolean; txnId?: string } = {},
  ): Promise<void> {
    await credentials.transferOwnership(this.enrollmentHost, machineId, newOwnerUserId, opts)
  }

  /** Owner-or-admin ownership transfer (POD-1480) — the product surface behind
   *  `machines.transferOwnership`. See {@link credentials.transferMachineOwnership}. */
  async transferMachineOwnership(
    id: MachineId,
    newOwnerUserId: UserId,
    actor: UserId,
    context: MachineManagementContext = {},
  ): Promise<void> {
    await credentials.transferMachineOwnership(
      this.enrollmentHost,
      id,
      newOwnerUserId,
      actor,
      context,
    )
  }

  /** Retire an explicitly selected identity; names never establish replacement. */
  async supersedeMachine(
    id: MachineId,
    replacementId: MachineId,
    actor: UserId,
    context: MachineManagementContext = {},
  ): Promise<void> {
    await supersedeMachine(this.enrollmentHost, id, replacementId, actor, context)
  }

  /** Give an owner to an explicitly unowned machine. */
  async adoptMachine(
    id: MachineId,
    newOwnerUserId: UserId,
    actor: UserId,
    context: MachineManagementContext = {},
  ): Promise<void> {
    await credentials.adoptMachine(this.enrollmentHost, id, newOwnerUserId, actor, context)
  }

  /** Effective owner for authorization from the database row. */
  async effectiveOwner(machineId: MachineId): Promise<UserId | null | undefined> {
    return await credentials.effectiveOwner(this.enrollmentHost, machineId)
  }

  /** The fleet, read from the machines table: one row per enrolled machine. */
  private async machineRecords(): Promise<MachineRecord[]> {
    return await this.deps.store.machines.listMachines()
  }

  dispose(): void {
    this.spaceRequests.close()
    this.offMachineRefresh()
  }

  /**
   * The harness login a machine reports, as the id a headless turn is fenced
   * on (`native:<harness>:<fingerprint>`, or `native:<harness>` when it reports
   * no identity). A turn's identity, not a credential choice: which credential
   * a run may use is the resolver's (`modules/credentials/access.ts`).
   */
  async harnessLoginAccountId(machineId: MachineId, agentKind: AgentKind): Promise<AccountId> {
    const identity = (await this.deps.store.machines.getMachine(machineId))?.inventory?.agents.find(
      (agent) => agent.kind === agentKind,
    )?.login.identity
    return asAccountId(
      identity?.fingerprint ? `native:${agentKind}:${identity.fingerprint}` : `native:${agentKind}`,
    )
  }

  /** The password setup chose, written to the actor's account inside setup's transaction. */
  private async setupPassword(actor: UserId, passwordHash: string): Promise<void> {
    if (!this.deps.memberCredentials) throw new Error('setup cannot set a password: no identity')
    await this.deps.memberCredentials.setPasswordHash(actor, passwordHash)
  }

  /** The password and host enrollment are one setup transition; parent effects stay outside it. */
  async completeHostSetup(
    actor: UserId,
    agentExecution: boolean,
    passwordHash?: string,
  ): Promise<void> {
    const host = this.deps.hostMachine
    if (!host)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Host machine enrollment is unavailable on this server.',
      })
    const supervisor = loadSupervisorState(stateDir())
    const pending = supervisor.setupEnrollment
    const committed =
      pending && this.deps.installationId
        ? await readSetupEnrollment(this.deps.store, this.deps.installationId, pending)
        : undefined
    if (committed && !supervisor.enrolledPublicKey) {
      await requestParentEnrollment({
        action: 'confirm',
        agentExecution: committed.agentExecution,
        setupRequestId: committed.requestId,
        publicKey: committed.publicKey,
        installationId: committed.installationId,
      })
    }
    const existing = await this.deps.store.machines.getMachine(host.id)
    // Reconfiguring an enrolled server never replaces its credential or personal grantee.
    if (existing) {
      if (existing.revokedAt)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'host machine is revoked; explicit replacement enrollment required',
        })
      await this.deps.store.transact(async () => {
        if (passwordHash) await this.setupPassword(actor, passwordHash)
        await this.grantHostMachineIfUnowned(actor)
      })
      return
    }
    if (!this.deps.installationId)
      throw new Error('setup enrollment requires installation identity')
    const request = await requestParentEnrollment({ action: 'prepare', agentExecution })
    if (request.machineId !== host.id) throw new Error('parent setup machine identity mismatch')
    const receipt = await this.deps.store.transact(async () => {
      if (passwordHash) await this.setupPassword(actor, passwordHash)
      return enrollSetupMachine(this.deps.store, this.deps.installationId!, request, actor)
    })
    await requestParentEnrollment({
      action: 'confirm',
      agentExecution,
      setupRequestId: receipt.requestId,
      publicKey: receipt.publicKey,
      installationId: receipt.installationId,
    })
  }

  async grantHostMachineIfUnowned(ownerUserId: UserId): Promise<boolean> {
    const host = this.deps.hostMachine
    if (!host) return false
    const row = await this.deps.store.machines.getMachine(host.id)
    if (!row || row.revokedAt || (await this.deps.store.machines.custodian(host.id)) !== null)
      return false
    await this.deps.store.machines.setMachineOwner(host.id, ownerUserId)
    return true
  }

  /** Display name for a machineId (the machines table); falls back to the id. */
  async machineName(id: string): Promise<string> {
    return (await this.deps.store.machines.getMachine(id))?.name ?? id
  }

  /** A folderless launch needs a home reported by this live daemon connection. */
  async machineHome(machineId: MachineId): Promise<string> {
    const machine = await this.deps.store.machines.getMachine(machineId)
    const name = machine?.name ?? machineId
    if (!this.daemons.has(machineId)) {
      throw new MachineHomeUnavailableError(machineId, name, 'offline')
    }
    const home = this.inventoryPending.has(machineId) ? undefined : machine?.inventory?.homePath
    if (!home) throw new MachineHomeUnavailableError(machineId, name, 'home-unreported')
    return home
  }

  /** {@link machineName} for many machines in one query; every asked id gets an entry. */
  async machineNames(ids: readonly string[]): Promise<Map<string, string>> {
    const rows = await this.deps.store.machines.getMachines(ids)
    return new Map(ids.map((id) => [id, rows.get(id)?.name ?? id]))
  }

  /** machineIds with a live daemon socket right now. Public for RepoRegistry fan-out. */
  onlineMachineIds(): MachineId[] {
    // The keys came from authenticated machine principals; the Map is keyed by the
    // plain string only because that is what a Map key is.
    return [...this.daemons.keys()] as MachineId[]
  }

  /** Refuse rather than invent a target when no assigned daemon is attached. */
  async defaultMachine(): Promise<MachineId> {
    const target = (await this.machineRecords()).find(
      (m) => !m.revokedAt && m.serviceAssignment.agentExecution && this.daemons.has(m.id),
    )
    if (!target)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'no assigned and available daemon',
      })
    return target.id
  }

  /** Resolve an explicit online machine or an assigned and available daemon by repo affinity. */
  async resolveMachine(requested: string | undefined, cwd: string): Promise<MachineId> {
    if (
      requested &&
      this.daemons.has(requested) &&
      (await this.serviceAssignment(asMachineId(requested))).agentExecution
    )
      return asMachineId(requested)
    return await this.pickMachineForRepo(undefined, cwd)
  }

  /** Resolve the selected machine and check its harness/login capability before creating a session. */
  async resolveMachineForAgent(
    requested: string | undefined,
    cwd: string,
    agentKind: AgentKind,
    use?: MachineUseResolver,
  ): Promise<MachineId> {
    if (requested) {
      const requestedMachineId = asMachineId(requested)
      await this.requireAgent(requestedMachineId, agentKind, use)
      return requestedMachineId
    }

    const legacy = await this.resolveMachine(undefined, cwd)
    // IMPLICIT placement is a surface too: readiness §3.1.4 M5 says the spawn
    // path must not OFFER a machine the principal cannot use, and an implicit
    // pick offers one without asking. Decorated rows make the existing
    // capability predicate refuse them for us, in the same branch as offline.
    const machines = await this.listMachines(use)
    const selected = machines.find((machine) => machine.id === legacy)
    if (selected && agentCapabilityRejectionForSelection(selected, agentKind) === undefined)
      return legacy

    // Prefer another capable ONLINE machine that actually owns this cwd. This
    // keeps implicit routing useful without ever launching against a foreign path.
    // Repo ownership may disappear; keep these reads local to this placement,
    // never reuse a positive on a later request. Missing rows cannot match.
    const reposByMachine = new Map(
      await Promise.all(
        machines.map(
          async (machine) =>
            [machine.id, await this.deps.store.repos.listRepos(machine.id)] as const,
        ),
      ),
    )
    const byRepo = machines.find(
      (machine) =>
        this.daemons.has(machine.id) &&
        agentCapabilityRejectionForSelection(machine, agentKind) === undefined &&
        reposByMachine.get(machine.id)?.some((repo) => isMachinePathWithinRoot(repo.path, cwd)) ===
          true,
    )
    if (byRepo) return byRepo.id

    // During old/single-machine boot no inventory may have arrived yet; preserve
    // the existing queue-and-attach behavior. Once ANY online daemon reports an
    // inventory, lack of the requested harness is authoritative and actionable.
    if (!machines.some((machine) => machine.online && machine.inventory !== undefined)) {
      const probing = machines.find(
        (machine) =>
          machine.serviceAssignment?.agentExecution === true &&
          machine.availability?.daemon === true &&
          machine.use !== 'denied',
      )
      if (probing) return probing.id
    }
    const available = machines.find(
      (machine) => agentCapabilityRejectionForSelection(machine, agentKind) === undefined,
    )
    if (available) return available.id
    await this.requireAgent(legacy, agentKind, use)
    return legacy
  }

  /** Throw a human-readable reason when a machine cannot run an agent. */
  async requireAgent(
    machineId: MachineId,
    agentKind: AgentKind,
    use?: MachineUseResolver,
  ): Promise<void> {
    const machine = (await this.listMachines(use)).find((candidate) => candidate.id === machineId)
    if (!machine)
      throw new TRPCError({ code: 'NOT_FOUND', message: `unknown machine '${machineId}'` })
    const rejection = agentCapabilityRejection(machine, agentKind)
    // Exhaustive rather than a chain of ifs: a rejection reason nobody handled
    // used to fall through and THROW NOTHING, i.e. a new refusal would fail OPEN
    // and route work to a machine that just refused it. The `never` arm makes
    // adding a reason a compile error at this gate.
    switch (rejection) {
      case undefined:
        return
      case 'unauthorized':
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: `you do not have access to run agents on machine '${machine.name}'`,
        })
      case 'no-daemon':
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: machineRejectionMessage(machine.name, 'no-daemon', `run ${agentKind}`),
        })
      case 'offline':
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `machine '${machine.name}' is offline`,
        })
      case 'reconnecting':
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: machineRejectionMessage(machine.name, 'reconnecting', `run ${agentKind}`),
        })
      case 'inventory-unavailable':
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `machine '${machine.name}' is still probing whether ${agentKind} is installed; wait for the probe or run \`podium machine reprobe ${machine.name}\``,
        })
      case 'harness-probe-timed-out':
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `could not determine whether ${agentKind} is installed on machine '${machine.name}' (probe ${agentProbeTimeoutDescription(machine, agentKind)}); retry`,
        })
      case 'agents-disabled':
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: machineRejectionMessage(machine.name, 'agents-disabled', `run ${agentKind}`),
        })
      case 'agents-unavailable':
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: machineRejectionMessage(machine.name, 'agents-unavailable', `run ${agentKind}`),
        })
      case 'harness-missing': {
        const label =
          this.harnessDescriptorsFor(machineId)?.find((descriptor) => descriptor.kind === agentKind)
            ?.label ??
          bundledDescriptorFor(agentKind)?.label ??
          agentKind
        const harness = machine.inventory?.agents.find((agent) => agent.kind === agentKind)
        const installBlock = harnessInstallBlock(agentKind, harness?.management, machine.inventory)
        const blockers = [
          ...(installBlock
            ? [
                installBlock.reason,
                installBlock.fix,
                ...(installBlock.install ? [installBlock.install.value] : []),
              ]
            : []),
          ...(harness?.missingPrerequisites?.map((prerequisite) => prerequisite.message) ?? []),
        ]
        const guidance =
          blockers.length > 0
            ? `${installBlock ? '' : "Podium can't install it here. "}${blockers.join(' ')}`
            : `Install it from Set up agents… in any harness menu, or in Settings › Machines › ${machine.name}.`
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `${label} isn't installed on machine '${machine.name}'. ${guidance}`,
        })
      }
      default: {
        const exhaustive: never = rejection
        throw new Error(`machine '${machine.name}' cannot run ${agentKind}: ${String(exhaustive)}`)
      }
    }
  }

  /**
   * THE ENFORCEMENT SEAM (POD-2700 §2.5): refuse an action on a machine that
   * cannot perform it, at the ACTION, not only in the picker that offered it.
   *
   * A filtered dropdown is the ergonomic half. This is the safety half — the
   * only one that also covers a stale tab, a CLI call, a raw tRPC request and
   * the next surface somebody adds without reading this file. It answers with
   * the SAME predicate the picker used (`machineRejection` in `@podium/model`)
   * and the same sentence (`machineRejectionMessage`), so a refusal a user sees
   * server-side matches the reason the UI would have given.
   *
   * FAILS CLOSED on an unknown machine, exactly as {@link requireAgent} does:
   * being unable to evaluate a machine is not permission to use it.
   *
   * `action` is the verb phrase for the refusal — "host repositories".
   */
  async requireCapability(
    machineId: MachineId,
    requirement: MachineRequirement,
    action: string,
    use?: MachineUseResolver,
  ): Promise<void> {
    const machine = (await this.listMachines(use)).find((candidate) => candidate.id === machineId)
    if (!machine)
      throw new TRPCError({ code: 'NOT_FOUND', message: `unknown machine '${machineId}'` })
    const rejection = machineRejection(machine, requirement)
    if (rejection === undefined) return
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: machineRejectionMessage(machine.name, rejection, action),
    })
  }

  /** The verdict {@link requireCapability} would throw on, without throwing —
   *  for callers that report rather than refuse (fleet panels, `machine show`). */
  async capabilityRejection(
    machineId: MachineId,
    requirement: MachineRequirement,
    use?: MachineUseResolver,
  ): Promise<MachineRejection | undefined> {
    const machine = (await this.listMachines(use)).find((candidate) => candidate.id === machineId)
    if (!machine) return 'no-daemon'
    return machineRejection(machine, requirement)
  }

  /**
   * Refuse to REGISTER a repository onto a machine that can never hold one
   * (POD-2700) — the guard behind `repos.add` / `repos.addMany` / scan / clone.
   *
   * Distinct from {@link requireMachineForRepo} below, and the gap between them
   * is the reported bug: that one guards operations on a repo the machine
   * ALREADY has, so nothing guarded putting a repo there in the first place, and
   * the repo screen happily offered the server-only coordinator.
   */
  async requireRepoHost(machineId: MachineId, use?: MachineUseResolver): Promise<void> {
    await this.requireCapability(machineId, HOST_REPOS, 'host repositories', use)
  }

  /**
   * The DURABLE half of {@link requireRepoHost}, for the one act that does not
   * touch the daemon: writing the `repos` row.
   *
   * Registering a path is a server-local database write, so refusing it because
   * the machine happens to be asleep would break legitimate flows (a CLI
   * registering a repo on a laptop that is closed, and every test that adds a
   * repo without attaching a socket) for no safety gained. What must NEVER
   * succeed is registering a repo onto a machine that can never hold one — the
   * reported bug — and that is exactly the structural axis, which is what this
   * checks. Everything that then ACTS on the repo still goes through the live
   * check in {@link requireMachineForRepo}.
   */
  async requireRepoHostStructure(machineId: MachineId, repoPath?: string): Promise<void> {
    const machine = (await this.listMachines()).find((candidate) => candidate.id === machineId)
    if (!machine)
      throw new TRPCError({ code: 'NOT_FOUND', message: `unknown machine '${machineId}'` })
    const rejection = structuralEligibility(machine, HOST_REPOS)
    if (rejection !== undefined)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: machineRejectionMessage(machine.name, rejection, 'host repositories'),
      })
    // POD-7501: the path helpers take a path's syntax from its spelling. A POSIX
    // spelling on a Windows machine keeps `\` literal in every server check while
    // the machine treats it as a separator, so `x\..\..` would pass them as one
    // name. A machine that has not reported its OS yet is not judged here; the
    // daemon's realpath check still holds the root inside the repository.
    const os = machine.inventory?.os
    if (repoPath !== undefined && os !== undefined && !isMachinePathForOs(repoPath, os)) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message:
          os === 'win32'
            ? `repo path must be a Windows path (C:\\… or \\\\server\\share\\…) on ${machine.name}: ${repoPath}`
            : `repo path must be a POSIX path starting with / on ${machine.name}: ${repoPath}`,
      })
    }
  }

  /**
   * Guard an explicit machine pin BEFORE any work is routed to it. Without this,
   * an offline machine silently queues the request until the 35s daemonRequest
   * timeout ("no daemon answered…") — and the queued op may still run when the
   * machine reconnects; a machine without the repo fails later with raw git-speak.
   * Throwing here gives the caller an actionable message instead.
   */
  async requireMachineForRepo(machineId: MachineId, repoPath: string): Promise<void> {
    const name = await this.machineName(machineId)
    // STRUCTURAL FIRST (POD-2700 §1.4). A machine that runs no daemon is not
    // "offline": telling its user to bring the daemon online is advice that can
    // never be taken, and following it is what left the operator stuck. The
    // ordering — unauthorized, then structural, then live — is the canonical one
    // and it lives in the shared predicate; here it is spelled out because this
    // function predates the seam and guards the hottest path.
    const machine = (await this.listMachines()).find((candidate) => candidate.id === machineId)
    if (machine && structuralEligibility(machine, HOST_REPOS) === 'no-daemon') {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: machineRejectionMessage(name, 'no-daemon', 'host repositories'),
      })
    }
    if (!this.daemons.has(machineId)) {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: `machine '${name}' is offline — bring its daemon online or clear the issue's machine pin`,
      })
    }
    const hasRepo = (await this.deps.store.repos.listRepos(machineId)).some((r) =>
      isMachinePathWithinRoot(r.path, repoPath),
    )
    if (!hasRepo) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `machine '${name}' has no repo registered at ${repoPath} — clone/register the repo on that machine or clear the issue's machine pin`,
      })
    }
  }

  /** Pick an online machine reporting the repo, or refuse through defaultMachine. */
  async pickMachineForRepo(_originUrl: string | undefined, cwd: string): Promise<MachineId> {
    const online = this.onlineMachineIds()
    // A removed repo would make a retained positive unsafe. Resolve per pick;
    // absent repos and machines that disconnected during the read do not match.
    const reposByMachine = new Map(
      await Promise.all(
        online.map(async (id) => [id, await this.deps.store.repos.listRepos(id)] as const),
      ),
    )
    const byRepo = online.find(
      (id) =>
        this.daemons.has(id) &&
        reposByMachine.get(id)?.some((repo) => isMachinePathWithinRoot(repo.path, cwd)) === true,
    )
    return byRepo ?? (await this.defaultMachine())
  }

  /**
   * All known machines with live online status (a daemon socket is attached).
   *
   * `use` is the CALLING PRINCIPAL's execute decision (ADR 3 Amendment 1 D18 /
   * ADR 9 D6 M5). It is a parameter rather than service state because it is a
   * fact about the caller, not about the fleet: two principals looking at the
   * same machine must get two different answers in the same process.
   *
   * OMITTING IT MEANS NOT EVALUATED, exactly as `MachineUseDecision`'s home in
   * `@podium/model` documents — never "granted". Every consumer downstream
   * (`agentCapabilityRejection`, `machinesForAgent`, `handoffTargets`) already
   * reads the field and already denies FIRST when it says `'denied'`, so
   * supplying it here is what turns the whole placement surface on.
   */
  /**
   * The fleet default every unpinned machine follows (POD-1882). Injected so this
   * service never reads config directly and tests can state a fleet default.
   */
  private fleetChannel(): UpdateChannel {
    return resolveMachineChannel(undefined, this.deps.fleetUpdateChannel?.())
  }

  /**
   * The channel a machine WILL update from: its own pin, or the fleet default.
   * This is the answer every update path wants — nothing downstream should have
   * to remember that a missing pin means "ask the instance".
   */
  async updateChannel(machineId: MachineId): Promise<UpdateChannel | undefined> {
    const machine = await this.deps.store.machines.getMachine(machineId)
    if (!machine) return undefined
    return resolveMachineChannel(machine.updateChannelOverride, this.fleetChannel())
  }

  /**
   * THE CAPABILITY FACTS of one machine record — exactly the fields the
   * availability predicates in `@podium/model` read, and nothing else.
   *
   * It exists so the wire listing and the single-machine questions below cannot
   * drift. `agentLoginCondition` used to answer by building the WHOLE listing
   * and discarding every row but one, which is how a per-session question came
   * to cost a fleet-wide projection. Answering it from the record directly is
   * only safe if it reads the SAME facts the listing would have shown it, and
   * "the same" has to be one piece of code rather than a resemblance.
   *
   * `use` is deliberately absent: none of these callers has resolved a
   * principal, and ABSENT means NOT EVALUATED — never granted. See
   * `SelectableMachine.use`.
   */
  private capabilityFacts(m: MachineRecord): MachineCapabilityFacts {
    // A supervisor attached while the daemon is NOT speaks for the execution
    // plane, and what it last reported as available is not available now.
    const services =
      m.serviceReport &&
      this.supervisors.has(m.id) &&
      m.serviceReport.agentExecution.state === 'available' &&
      !this.daemons.has(m.id)
        ? {
            ...m.serviceReport,
            agentExecution: {
              ...m.serviceReport.agentExecution,
              state: 'stopped' as const,
              reason: 'agent execution plane is disconnected',
              observedAt: new Date().toISOString(),
            },
          }
        : m.serviceReport
    return {
      id: m.id,
      online: !m.revokedAt && this.isMachineOnline(m.id),
      revokedAt: m.revokedAt,
      supersededBy: m.supersededBy,
      ...(services ? { services } : {}),
      // POD-2700: the durable structural axis, `SEE`-visible beside `online`.
      // Omitted when the row has NOT been evaluated, which is how a reader
      // tells "we have not recorded this" from "[] — evaluated, runs nothing".
      components: m.components ?? [],
      serviceAssignment: m.serviceAssignment,
      availability: this.observedAvailability(m.id),
      ...(this.daemonReadiness.has(m.id)
        ? { daemonReadiness: this.daemonReadiness.get(m.id)! }
        : {}),
      // A durable snapshot remains useful while OFFLINE, but it is not evidence
      // about a newly attached daemon until that connection reports once.
      ...(m.inventory && !this.inventoryPending.has(m.id) ? { inventory: m.inventory } : {}),
    }
  }

  async listMachines(
    use?: MachineUseResolver,
    owned?: MachineOwnedResolver,
  ): Promise<MachineListing[]> {
    // A SEQUENTIAL LOOP, NOT `.map`. The per-machine try/catch is the reason
    // this is a loop rather than one Promise.all up front: a machine whose
    // target cannot be resolved must degrade to `null` on its own row without
    // taking the rest of the fleet's listing with it.
    // ONE resolution for the whole call (POD-3840). This is a config read —
    // file, JSON parse, migration pass, schema validation, and a second read of
    // instance.json behind it — and asking per machine put it on the wire path
    // for every row of every listing. The answer cannot differ between two rows
    // of the same listing, so there was never a reason to ask twice.
    const fleetChannel = this.fleetChannel()
    const listings: MachineListing[] = []
    for (const m of await this.machineRecords()) {
      // COMPUTE THE CHANNEL, THEN DERIVE BOTH TARGET FACTS FROM IT (POD-3858).
      // The row reports the channel anyway, and the authority publishes its
      // target per channel, so asking it per machine only bought a second and
      // a third resolution of what this line already holds.
      const updateChannel = resolveMachineChannel(m.updateChannelOverride, fleetChannel)
      let target: string | undefined
      let targetUnavailableReason: string | undefined
      try {
        const published = this.deps.channelTarget?.(updateChannel)
        target = published?.version
        targetUnavailableReason = published?.unavailableReason
      } catch {
        target = undefined
      }
      const facts = this.capabilityFacts(m)
      const serverMoveEligibility =
        this.deps.hostMachine === null
          ? { eligible: false, reason: 'unsupported' as const }
          : deriveServerMoveEligibility({
              currentServer: m.id === this.deps.hostMachine?.id,
              online: !m.revokedAt && this.daemons.has(m.id),
              reportedWireSchemaDigest: m.wireSchemaDigest,
              deliveryCaps: m.deliveryCaps,
            })
      listings.push({
        ...(m.revokedAt ? { use: 'denied' as const } : use ? { use: use(m.id) } : {}),
        // POD-1495: same contract as `use` one line up — supplied means evaluated,
        // omitted means NOT evaluated, and never "yes" by default.
        ...(owned ? { owned: owned(m.id) } : {}),
        // id / online / services / components / inventory all come from the ONE
        // projection `agentLoginCondition` and `factsSnapshot` also read, so the
        // three can never disagree about what a machine can run.
        ...facts,
        harnessVersions: (m.harnessVersions ?? []).map((report) => {
          const policy =
            HARNESS_VERSION_POLICIES[report.harness as keyof typeof HARNESS_VERSION_POLICIES]
          return {
            ...report,
            ...(policy
              ? {
                  verifiedThrough: policy.verifiedThrough,
                  unverified: gateHarnessVersion(policy, report.version) === 'unverified',
                }
              : {}),
          }
        }),
        name: m.name,
        hostname: m.hostname,
        lastSeenAt: m.lastSeenAt,
        ...(m.presenceSource ? { presenceSource: m.presenceSource } : {}),
        serviceAssignment: m.serviceAssignment,
        updateChannel,
        updateChannelOverride: m.updateChannelOverride,
        targetVersion: target ?? null,
        targetUnavailableReason: targetUnavailableReason ?? null,
        appVersion: m.appVersion,
        wireSchemaDigest: m.wireSchemaDigest,
        installKind: m.installKind,
        deliveryCaps: m.deliveryCaps,
        serverMoveEligibility,
        buildReportedAt: m.buildReportedAt,
        versionState: deriveVersionState(m.appVersion, target),
        ...(m.podiumManaged === false ? { podiumManaged: false } : {}),
      })
    }
    return listings
  }

  /**
   * Current login condition for a session's machine and harness.
   *
   * ONE RECORD, NOT A FLEET PROJECTION (POD-3858). The session projection asks
   * this once per session, and it used to answer by building the entire machine
   * listing — every row's target resolved through the update authority, each
   * resolution a config read — and then discarding all but one row. None of
   * that work is read here: the condition is a function of the machine's
   * presence, its structural components and its inventory, all already in
   * memory.
   */
  async agentLoginCondition(
    machineId: MachineId,
    agentKind: AgentKind,
  ): Promise<'logged-out' | undefined> {
    const machine = await this.deps.store.machines.getMachine(machineId)
    return machine ? agentLoginCondition(this.capabilityFacts(machine), agentKind) : undefined
  }

  /**
   * EVERY MACHINE FACT A PER-ROW PROJECTION NEEDS, RESOLVED ONCE (POD-3858).
   *
   * The session projection asks four questions per row — what is this machine
   * called, is it online, which channel does it follow, and is its harness
   * logged out — and asking the service each time made a per-fleet answer out
   * of a per-row question. A snapshot is built once per operation, from one
   * read of the machines table and the in-memory presence sets, and handed to
   * the pass that walks the rows; per-row code then calls nothing.
   *
   * IT IS A SNAPSHOT, AND THAT IS THE POINT: it answers for the fleet as it
   * stood when it was taken. Take it inside the operation that uses it, and do
   * not hold one across an await that could let a machine attach, detach or be
   * written — the next read sees the new rows, a snapshot already taken does not.
   *
   * A machine it was not built from answers "not known" — never a default that
   * reads like a live, named, logged-in host.
   */
  /**
   * THE MACHINE'S SYNCED RECORD FACTS (POD-6644), from the stored rows only.
   *
   * Nothing here reads the live link: whether a machine is online, its presence
   * path, readiness and availability are conditions (`machine.condition`), so a
   * reconnect writes no record. Each answer is the record every member reads
   * (`machine`), the operational facts a member who may SEE it reads, and the
   * execution detail only a member with USE reads; `./records.ts` adds each
   * member's own verdicts and decides who gets which.
   */
  async recordFacts(ids?: readonly MachineId[]): Promise<MachineRecordFacts[]> {
    return await storedMachineRecordFacts(this.deps.store, ids)
  }

  /** Capture the resolved deployment input at boot and on settings publication. */
  async storeRecordChannel(): Promise<boolean> {
    const channel = this.fleetChannel()
    await this.deps.store.machines.recordContext.setServerMoveAvailable(
      this.deps.hostMachine !== null,
    )
    return await this.deps.store.machines.recordContext.setFleetChannel(channel)
  }

  /** The custodian of each machine, from its custody edge, in one read. */
  private async custodiansOf(ids: readonly string[]): Promise<Map<string, UserId | null>> {
    // An isolated fixture's store may hold no grants: nobody holds custody there.
    const grants = (this.deps.store as { grants?: Partial<SessionStore['grants']> }).grants
    const edges =
      ids.length === 0 || !grants?.loadForResources
        ? new Map()
        : await grants.loadForResources('machine', ids)
    return new Map(ids.map((id) => [id, custodianFromEdges(edges.get(id))]))
  }

  // ---------------------------------------------------------------------------
  // The live condition (machine.condition), never a record
  // ---------------------------------------------------------------------------

  /** Presence facts the stored row holds, as last read (live runtime state). */
  private readonly presence = new Map<
    MachineId,
    { lastSeenAt: string; presenceSource: MachinePresenceSource | null }
  >()

  private notePresence(records: readonly MachineRecord[]): void {
    for (const m of records) {
      const before = this.presence.get(m.id)
      if (before?.lastSeenAt === m.lastSeenAt && before.presenceSource === m.presenceSource)
        continue
      this.presence.set(m.id, { lastSeenAt: m.lastSeenAt, presenceSource: m.presenceSource })
      if (before !== undefined) this.deps.conditionChanged?.(m.id)
    }
  }

  /**
   * The machine's condition now: its daemon link, and the presence facts that
   * describe it. Read synchronously by the `machine.condition` topic.
   */
  condition(machineId: MachineId): Omit<MachineConditionPayload, 'since'> {
    const presence = this.presence.get(machineId)
    const readiness = this.daemonReadiness.get(machineId)
    return {
      online: this.daemons.has(machineId),
      ...(presence ? { lastSeenAt: presence.lastSeenAt } : {}),
      ...(presence?.presenceSource ? { presenceSource: presence.presenceSource } : {}),
      availability: this.observedAvailability(machineId),
      ...(readiness ? { daemonReadiness: readiness } : {}),
    }
  }

  async factsSnapshot(): Promise<MachineFactsSnapshot> {
    const fleetChannel = this.fleetChannel()
    const byId = new Map<
      string,
      { facts: MachineCapabilityFacts; name: string; channel: UpdateChannel }
    >()
    for (const m of await this.machineRecords()) {
      byId.set(m.id, {
        facts: this.capabilityFacts(m),
        name: m.name,
        channel: resolveMachineChannel(m.updateChannelOverride, fleetChannel),
      })
    }
    return {
      loginCondition: (machineId, agentKind) => {
        const entry = byId.get(machineId)
        return entry ? agentLoginCondition(entry.facts, agentKind) : undefined
      },
      name: (machineId) => byId.get(machineId)?.name ?? machineId,
      online: (machineId) => byId.get(machineId)?.facts.online ?? false,
      channel: (machineId) => byId.get(machineId)?.channel,
    }
  }

  /**
   * The ownership facts for every machine row — `machine-access.ts`'s
   * `MachineRowSource` (POD-1079).
   *
   * Separate from {@link listMachines} because that one builds the WIRE
   * projection: a client sees a machine's name, liveness and inventory, and does
   * not need to be told who owns it in order to be refused. One read of the
   * machines table per call; `ownershipSnapshotFromMachines` takes it once
   * per decision.
   */
  async ownershipRows(): Promise<
    {
      id: MachineId
      name: string
      revokedAt: string | null
      daemonAssigned: boolean
      daemonAvailable: boolean
    }[]
  > {
    return (await this.machineRecords()).map((m) => ({
      id: m.id,
      revokedAt: m.revokedAt,
      name: m.name,
      daemonAssigned: m.serviceAssignment.agentExecution,
      daemonAvailable: this.daemons.has(m.id),
    }))
  }

  /**
   * The grant edges on one machine, read from the table (POD-1079, POD-6155).
   *
   * Never served from a cache: caching a grant would reintroduce the exact
   * failure ADR 9 D2 rule 4 forbids — a revoked share that keeps working until
   * somebody remembers to invalidate. Inside one operation's read scope the
   * repository's loader batches the reads; inside a write span they stay live.
   */
  async grantsForMachine(
    machineId: MachineId,
  ): Promise<{ grantee: string; verb: string; custody?: boolean }[]> {
    return await this.deps.store.grants.loadForResource('machine', machineId)
  }

  /** {@link grantsForMachine} for many machines in one query. */
  async grantsForMachines(
    machineIds: readonly MachineId[],
  ): Promise<Map<string, { grantee: string; verb: string; custody?: boolean }[]>> {
    return await this.deps.store.grants.listForResources('machine', machineIds)
  }

  /** Persist a daemon's inventoryReport (#222) on its machine row. */
  async recordInventory(
    machineId: MachineId,
    inventory: Inventory,
    descriptors: HarnessDescriptorWire[] = [],
  ): Promise<void> {
    const inventoryJson = JSON.stringify(inventory)
    if (this.deps.store.transferFenceActive) {
      this.deferredInventoryByMachine.set(machineId, { json: inventoryJson, descriptors })
      return
    }
    await this.persistInventory(machineId, inventoryJson, descriptors)
  }

  /** Last served descriptors for a machine (POD-4475), if its daemon reported any. */
  harnessDescriptorsFor(machineId: MachineId): HarnessDescriptorWire[] | undefined {
    return this.harnessDescriptorsByMachine.get(machineId)
  }

  /** Reconcile daemon inventory after a recoverable transfer abort releases SQLite. */
  async resumeAfterTransferFence(): Promise<void> {
    if (this.presenceReadOnly) return
    // A recoverable abort restores the presence facts retained in memory while
    // SQLite was sealed. The socket maps, not historical rows, own current state.
    for (const machineId of this.daemons.keys()) {
      const id = asMachineId(machineId)
      await this.recordAvailability(id)
      if (!this.supervisors.has(id))
        await this.deps.store.machines.setPresenceSource(id, 'legacy-daemon')
    }
    for (const [machineId, supervisor] of this.supervisors) {
      await this.attachSupervisor(
        asMachineId(machineId),
        supervisor.send,
        supervisor.build,
        supervisor.caps,
      )
    }
    for (const [machineId, deferred] of this.deferredInventoryByMachine) {
      await this.persistInventory(machineId, deferred.json, deferred.descriptors)
      // A synchronous projection callback could have received a newer report.
      // Only remove the exact value just persisted so newest-wins remains true.
      if (this.deferredInventoryByMachine.get(machineId) === deferred) {
        this.deferredInventoryByMachine.delete(machineId)
      }
    }
  }

  private async persistInventory(
    machineId: MachineId,
    inventoryJson: string,
    descriptors: HarnessDescriptorWire[] = [],
  ): Promise<void> {
    // Repeated inventory still settles waiters and persists the source, but
    // only a changed report notifies login readers. The source write compares its records.
    // Sessions join machine display facts on the client (POD-4974 S6).
    const previousJson = this.lastInventoryJsonByMachine.get(machineId)
    const unchanged = previousJson === inventoryJson
    const installNotices = unchanged
      ? undefined
      : await this.installNoticeInputs(machineId, previousJson, inventoryJson)
    this.lastInventoryJsonByMachine.set(machineId, inventoryJson)
    this.harnessDescriptorsByMachine.set(machineId, descriptors)
    await this.deps.store.machines.setMachineInventory(machineId, inventoryJson)
    this.inventoryPending.delete(machineId)
    this.settleInventoryWaiters(machineId)
    await this.deps.onInventoryRecorded?.()
    if (installNotices) await this.raiseInstallNotices(machineId, installNotices)
    if (unchanged) return
    if (this.deps.bus) this.deps.bus.emit('machine.metadataChanged', { machineId, inventory: true })
  }

  /**
   * The two reports a changed inventory's install notices compare, or nothing
   * when neither says anything about Podium-installed harnesses. The report
   * before is this process's last one, or the stored one after a restart (read
   * before the new one replaces it), so a restart raises nothing twice.
   */
  private async installNoticeInputs(
    machineId: MachineId,
    previousJson: string | undefined,
    inventoryJson: string,
  ): Promise<{ previous: Inventory | undefined; next: Inventory } | undefined> {
    if (!this.deps.installNotices) return undefined
    try {
      const next = JSON.parse(inventoryJson) as Inventory
      const previous =
        previousJson !== undefined
          ? (JSON.parse(previousJson) as Inventory)
          : (await this.deps.store.machines.getMachine(machineId))?.inventory
      if (!reportsManagedInstalls(next) && !reportsManagedInstalls(previous)) return undefined
      return { previous, next }
    } catch (error) {
      log.warn('install notices: could not read the inventory reports', {
        machineId,
        error: describeError(error),
      })
      return undefined
    }
  }

  /** Never fails the inventory write: a notice that could not be raised is logged. */
  private async raiseInstallNotices(
    machineId: MachineId,
    reports: { previous: Inventory | undefined; next: Inventory },
  ): Promise<void> {
    const deps = this.deps.installNotices
    if (!deps) return
    try {
      await raiseInstallNotices(deps, machineId, reports.previous, reports.next)
    } catch (error) {
      log.warn('install notices: could not raise', { machineId, error: describeError(error) })
    }
  }

  /** Persist the compatibility local participant's build while no supervisor owns it. */
  async setMachineBuild(
    machineId: MachineId,
    build: PeerBuild,
    caps: string[],
    at: string,
  ): Promise<void> {
    if (this.supervisors.has(machineId)) return
    await this.deps.store.machines.setMachineBuild(machineId, build, caps, at, 'legacy-daemon')
  }

  recordDaemonReadiness(machineId: MachineId, readiness: DaemonReadiness | undefined): void {
    if (!readiness || !this.daemons.has(machineId)) return
    if (JSON.stringify(this.daemonReadiness.get(machineId)) === JSON.stringify(readiness)) return
    this.daemonReadiness.set(machineId, readiness)
    this.deps.conditionChanged?.(machineId)
  }

  async recordHarnessVersion(
    machineId: MachineId,
    report: Extract<DaemonMessage, { type: 'machineHarnessVersion' }>,
  ): Promise<void> {
    await this.deps.store.machines.recordHarnessVersion(machineId, {
      ...report,
      probedAt: new Date(report.probedAt).toISOString(),
    })
  }

  /** Route a daemon-local warning with machine scope supplied by the transport. */
  recordDiagnostic(
    machineId: MachineId,
    diagnostic: Extract<DaemonMessage, { type: 'machineDiagnostic' }>,
  ): void {
    const { type: _type, ...detail } = diagnostic
    this.deps.bus?.emit('machine.diagnostic', { machineId, ...detail })
  }

  /**
   * Rename a machine (`records.machine.edit`, POD-6644). The record commits
   * with the rename on `writer`, the command's own, so its change carries the
   * command's provenance; the bus hears it once the write has committed.
   */
  async renameMachine(id: MachineId, name: string, writer?: MachineRecordWriter): Promise<void> {
    await this.deps.store.machines.renameMachine(id, name, writer)
    await this.outsideTheWrite(async () => {
      if (this.deps.bus) this.deps.bus.emit('machine.metadataChanged', { machineId: id })
    }, 'machines:rename:push')
  }

  /** Persist the selected source independently for every joined machine.
   *  `null` removes the pin and hands the machine back to the fleet default. */
  async setUpdateChannel(
    id: MachineId,
    channel: UpdateChannel | null,
    writer?: MachineRecordWriter,
  ): Promise<void> {
    const machine = await this.deps.store.machines.getMachine(id)
    if (!machine || machine.revokedAt)
      throw new TRPCError({ code: 'NOT_FOUND', message: `unknown or revoked machine '${id}'` })
    await this.deps.store.machines.setUpdateChannel(id, channel, writer)
  }

  async shareMachine(
    id: MachineId,
    grantee: string,
    verb: MachineVerb,
    attribution: {
      actor: string
      onBehalfOf: string
      manage?: (machineId: MachineId) => boolean
      /** `false` from a transport caller that has not acknowledged the
       *  shared-machine warning; absent for in-process callers. */
      acknowledgeSharedMachine?: boolean
    },
  ): Promise<void> {
    const machine = await this.deps.store.machines.getMachine(id)
    if (!machine || machine.revokedAt)
      throw new TRPCError({ code: 'NOT_FOUND', message: `unknown machine '${id}'` })
    const custodian = await this.deps.store.machines.custodian(id)
    if (
      attribution.manage?.(id) === false ||
      (custodian !== attribution.onBehalfOf &&
        (await this.deps.store.users.roleOf(asUserId(attribution.onBehalfOf))) !== 'admin')
    ) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'only the machine owner or an admin may change sharing',
      })
    }
    // THE GRANT-TIME WARNING (POD-6300; design §2.4, Q1). Giving another
    // person `use` puts their agents under this machine's one OS account beside
    // the custodian's. There is no accept step, so the grantor is shown the
    // warning and acknowledges it before the grant is written.
    if (verb === 'use' && attribution.acknowledgeSharedMachine === false && custodian !== grantee) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `${SHARED_MACHINE_ACCOUNT_WARNING} Share again with the warning acknowledged to give this person use of the machine.`,
      })
    }
    const actorKind = attribution.actor.startsWith('session:')
      ? 'agent'
      : attribution.actor.startsWith('system:')
        ? 'system'
        : 'user'
    const actorId = attribution.actor.includes(':')
      ? attribution.actor.slice(attribution.actor.indexOf(':') + 1)
      : attribution.actor
    const now = new Date().toISOString()
    // The grant and its audit event commit together (POD-6700). Re-sharing an
    // edge that exists writes neither: nothing about who may use it changed.
    await this.deps.store.transact(async () => {
      const existing = await this.deps.store.grants.loadForResource('machine', id)
      if (existing.some((edge) => edge.grantee === grantee && edge.verb === verb)) return
      await this.deps.store.grants.upsert({
        resourceKind: 'machine',
        resourceId: id,
        grantee,
        verb,
        owner: attribution.onBehalfOf,
        visibility: 'owned-compute',
        createdAt: now,
        actorKind,
        actorId,
        onBehalfOf: attribution.onBehalfOf,
      })
      await this.deps.store.settingsAudit.append({
        command: 'machines.share',
        outcome: 'applied',
        actorKind,
        // The whole actor, as every settings audit row names it.
        actorId: attribution.actor,
        onBehalfOf: attribution.onBehalfOf,
        detail: { machineId: id, grantee, verb },
        redactedPaths: [],
        createdAt: now,
      })
    })
  }

  /**
   * Remove one person's grant (POD-6700). The grantee can start nothing new
   * there from the commit on; a session already running is not stopped, and
   * input queued to it is judged again at dispatch. Removing an absent edge is
   * a no-op and records nothing.
   */
  async unshareMachine(
    id: MachineId,
    grantee: string,
    verb: MachineVerb,
    owner: string,
    context: MachineManagementContext & {
      attribution?: Pick<SettingsAuditRow, 'actorKind' | 'actorId' | 'onBehalfOf'>
    } = {},
  ): Promise<void> {
    const machine = await this.deps.store.machines.getMachine(id)
    if (!machine || machine.revokedAt)
      throw new TRPCError({ code: 'NOT_FOUND', message: `unknown machine '${id}'` })
    const custodian = await this.deps.store.machines.custodian(id)
    if (
      context.manage?.(id) === false ||
      (custodian !== owner && (await this.deps.store.users.roleOf(asUserId(owner))) !== 'admin')
    ) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'only the machine owner or an admin may change sharing',
      })
    }
    // The custodian's own edges come and go with custody (transfer, release),
    // never through unshare.
    if (grantee === custodian) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'the custodian’s own access cannot be removed; transfer custody instead',
      })
    }
    await this.deps.store.transact(async () => {
      if (!(await this.deps.store.grants.remove('machine', id, grantee, verb))) return
      await this.deps.store.settingsAudit.append({
        command: 'machines.unshare',
        outcome: 'applied',
        ...(context.attribution ?? {
          actorKind: 'user' as const,
          actorId: owner,
          onBehalfOf: owner,
        }),
        detail: { machineId: id, grantee, verb },
        redactedPaths: [],
        createdAt: new Date().toISOString(),
      })
    })
  }

  /**
   * Retain the audit identity, atomically remove grants and record revocation.
   * Committed revocation retires transports and queued work before returning.
   *
   * `opts.skipRowDelete` is the crash-injection seam mirroring transfer's
   * `skipRowUpdate`; production callers never pass it.
   */
  async revokeMachine(
    id: MachineId,
    opts: {
      by?: string | null
      attribution?: Pick<SettingsAuditRow, 'actorKind' | 'actorId' | 'onBehalfOf'>
      skipRowDelete?: boolean
      txnId?: string
    } = {},
  ): Promise<void> {
    if (opts.skipRowDelete) return
    await machineTransition(
      this.enrollmentHost,
      [id],
      async () => {
        const now = new Date().toISOString()
        await this.deps.store.transact(async () => {
          const row = await this.deps.store.machines.getMachine(id)
          if (!row || row.revokedAt) return
          await this.deps.store.grants.removeAllForResource('machine', id, true)
          await this.deps.store.machines.revokeMachine(id)
          await this.deps.onMachineRevoked?.(id)
          await this.deps.store.settingsAudit.append({
            command: 'machines.revoke',
            outcome: 'applied',
            ...(opts.attribution ?? {
              actorKind: opts.by ? ('user' as const) : ('system' as const),
              actorId: opts.by ?? 'system:machine-revoke',
              onBehalfOf: opts.by ?? null,
            }),
            detail: { machineId: id },
            redactedPaths: [],
            createdAt: now,
          })
        })
      },
      async () => {
        // The local refresh retires the transports after the commit, including
        // connections held by another process. A rollback never reaches it.
        if (this.deps.bus) this.deps.bus.emit('machine.metadataChanged', { machineId: id })
      },
      'machines:revoke:announce',
    )
  }

  /** Explicit legacy-bearer fixture enrollment. Production setup uses completeHostSetup;
   * server startup must never call this method or create a host row. */
  async ensureHostMachine(
    hostname: string,
    secret: string = randomUUID(),
    assignment?: MachineServiceAssignment,
  ): Promise<string> {
    const host = this.deps.hostMachine
    if (!host)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Host machine enrollment is unavailable on this server.',
      })
    const id = host.id
    const existing = await this.deps.store.machines.getMachine(id)
    const ownerUserId = await this.deps.store.machines.custodian(id)
    await this.deps.store.machines.upsertMachine({
      id,
      name: hostname,
      hostname,
      tokenHash: sha256(secret),
      ownerUserId,
      assignment: assignment ?? { server: true, agentExecution: false },
      assignmentEvidence: { version: 1, source: 'setup', requestId: id },
    })
    if (assignment && !existing?.assignmentEvidence)
      await this.deps.store.machines.setServiceAssignment(id, assignment, {
        version: 1,
        source: 'setup',
        requestId: id,
      })
    await this.recordAvailability(id)
    if (this.deps.bus) this.deps.bus.emit('machine.metadataChanged', { machineId: id })
    return id
  }
}
