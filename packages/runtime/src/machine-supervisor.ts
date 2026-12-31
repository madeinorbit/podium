import { readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { createLogger } from '@podium/logger'
import {
  asMachineId,
  type MachineId,
  MachineServiceAssignment,
  type MachineServiceReport,
} from '@podium/model'
import {
  createHandshakeDialer,
  DAEMON_WIRE_VERSION,
  liveWhereTranscript,
  MACHINE_PROOF_HEADER,
  MachineChallenge,
  MachineSupervisorControlMessage,
  type MachineSupervisorMessage,
  MIN_DAEMON_WIRE_VERSION,
  machineHelloTranscript,
  machineKeyProofHeader,
  machinePairProofHeader,
  machineRotationTranscript,
  machineTokenProofHeader,
  type PeerBuild,
  type PeerCredential,
  type PeerHello,
  UPDATE_SPACE_CAPABILITY,
  type UpdateSpaceCheckMessage,
  type UpdateSpaceEstimate,
  unknownUpdateSpace,
  WORKSPACE_DELETED_CLOSE,
  WORKSPACE_SUSPENDED_CLOSE,
} from '@podium/protocol'
import { type PodiumConfig, PodiumMode, stateDir } from './config'
import { WORKSPACE_LINK_RETRY_MS, writeConnectivity } from './connectivity'
import { probeEndpoint } from './endpoint-probe'
import { followMove, LiveDirectoryRefusal, saysMoved } from './follow-move'
import { fsyncPath } from './fsync'
import { type LinkHeartbeat, startLinkHeartbeat } from './link-heartbeat'
import { loadMachineState, readMachineState, updateMachineState } from './local-machine'
import {
  acknowledgeMachineCredentialRotation,
  createMachineCredential,
  machinePublicKeyWire,
  prepareMachineCredentialRotation,
  readMachineCredential,
  signWithMachine,
} from './machine-credential'
import type { MachineUpdateAuthority } from './machine-update'
import { wssFrom } from './setup'
import type { SetupEnrollmentRequest } from './setup-enrollment'
import { acceptsUpdateKeyRotation, type UpdateKeyRotation } from './update-key-trust'
import {
  dialsWithoutDirectory,
  LIVE_SERVER_TOO_OLD_RETRY_MS,
  LIVE_SPREAD_MAX_MS,
  type LiveAsk,
  LiveDialPolicy,
  type LiveResolution,
  liveDialUrl,
  liveUpdateGrant,
  resolveLive,
  saysMachineRemoved,
  workspaceEndpoint,
} from './workspace-target'

const log = createLogger('runtime:machine-supervisor')
const STATE_FILE = 'machine.json'
export const SUPERVISOR_MACHINE_ID_ENV = 'PODIUM_SUPERVISOR_MACHINE_ID'
export const SUPERVISOR_MACHINE_TOKEN_ENV = 'PODIUM_SUPERVISOR_MACHINE_TOKEN'
export const SUPERVISOR_UPDATE_PUBKEY_ENV = 'PODIUM_SUPERVISOR_UPDATE_PUBKEY'
export const SUPERVISOR_SERVICE_ASSIGNMENT_ENV = 'PODIUM_SUPERVISOR_SERVICE_ASSIGNMENT'

const RECONNECT_MIN_MS = 500
const RECONNECT_MAX_MS = 5_000
/** The longest wait between two tries to follow a move this machine could not follow yet. */
const MOVE_REFUSED_RECONNECT_MAX_MS = 60_000

export interface SupervisorState {
  workspaceId?: string
  machineId: MachineId
  token?: string
  enrolledPublicKey?: string
  setupEnrollment?: SetupEnrollmentRequest
  updatePubkey?: string
  assignment?: MachineServiceAssignment
  /**
   * WHICH INCARNATION OF THIS MACHINE'S PARENT LAST RAN (POD-3752). Persisted
   * so the counter survives a reboot; see {@link claimSupervisorGeneration}.
   */
  generation?: number
  /** Public enrollment progress, owned by the credential selector, bound to its server. */
  registration?: {
    serverUrl: string
    state: 'unregistered' | 'pairing' | 'enrolled' | 'rejected'
    /** Runtime-validated enrollment request; no authorization until the admin RPC. */
    recovery?: { publicKey?: string; pairCode?: string }
    /** Written before sending pair, retained across a lost acknowledgement. */
    pendingPairCode?: string
  }
}

/**
 * The number a predecessor hands its successor across a self-handover. The
 * predecessor knows its own incarnation in memory, which is the one thing a
 * successor booting from a shared file cannot be sure of.
 */
export const PARENT_GENERATION_ENV = 'PODIUM_PARENT_GENERATION'

function validSetupRequest(value: unknown, machineId: string): value is SetupEnrollmentRequest {
  if (!value || typeof value !== 'object') return false
  const request = value as Partial<SetupEnrollmentRequest>
  return (
    request.machineId === machineId &&
    typeof request.requestId === 'string' &&
    request.requestId.length > 0 &&
    typeof request.publicKey === 'string' &&
    request.publicKey.length > 0 &&
    typeof request.agentExecution === 'boolean' &&
    typeof request.preauthorized === 'boolean'
  )
}

function parseState(raw: unknown): SupervisorState | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  if (typeof value.machineId !== 'string') return null
  // Corrupt/incomplete enrollment is never a fresh identity. Refuse before a
  // later generation/role write can erase the evidence and attest it as unused.
  for (const field of ['token', 'enrolledPublicKey'] as const) {
    if (field in value && (typeof value[field] !== 'string' || !value[field]))
      throw new Error(`invalid supervisor ${field}`)
  }
  if ('setupEnrollment' in value && !validSetupRequest(value.setupEnrollment, value.machineId))
    throw new Error('invalid supervisor setup enrollment')
  if (value.registration !== undefined) {
    const registration = value.registration as Partial<
      NonNullable<SupervisorState['registration']>
    > | null
    if (
      !registration ||
      typeof registration.serverUrl !== 'string' ||
      !registration.serverUrl ||
      !['unregistered', 'pairing', 'enrolled', 'rejected'].includes(registration.state ?? '') ||
      (registration.pendingPairCode !== undefined &&
        (typeof registration.pendingPairCode !== 'string' || !registration.pendingPairCode)) ||
      (registration.recovery !== undefined &&
        (!registration.recovery ||
          typeof registration.recovery !== 'object' ||
          (registration.recovery.publicKey !== undefined &&
            typeof registration.recovery.publicKey !== 'string') ||
          (registration.recovery.pairCode !== undefined &&
            typeof registration.recovery.pairCode !== 'string')))
    )
      throw new Error('invalid supervisor registration')
  }
  const assignment = MachineServiceAssignment.safeParse(value.assignment)
  if (value.assignment !== undefined && !assignment.success)
    throw new Error('invalid supervisor assignment')
  return {
    machineId: asMachineId(value.machineId),
    ...(validSetupRequest(value.setupEnrollment, value.machineId)
      ? { setupEnrollment: value.setupEnrollment }
      : {}),
    ...(typeof value.workspaceId === 'string' ? { workspaceId: value.workspaceId } : {}),
    ...(typeof value.token === 'string' ? { token: value.token } : {}),
    ...(typeof value.enrolledPublicKey === 'string'
      ? { enrolledPublicKey: value.enrolledPublicKey }
      : {}),
    ...(typeof value.updatePubkey === 'string' ? { updatePubkey: value.updatePubkey } : {}),
    ...(assignment.success ? { assignment: assignment.data } : {}),
    ...(typeof value.generation === 'number' && Number.isSafeInteger(value.generation)
      ? { generation: value.generation }
      : {}),
    ...(value.registration
      ? { registration: value.registration as SupervisorState['registration'] }
      : {}),
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

export function saveSupervisorState(dir: string, state: SupervisorState): void {
  updateMachineState(
    dir,
    (machine) => {
      if (machine.machineId !== state.machineId)
        throw new Error('supervisor machine identity conflict')
      machine.supervisor = { ...state }
    },
    state.machineId,
  )
}

export function loadSupervisorState(dir: string): SupervisorState {
  const machine = loadMachineState(dir)
  // A daemon section is this machine's supervisor state only when it carries the
  // daemon's credential. A 0.1.0 all-in-one left a token-less daemon.json naming an id
  // nothing authenticated as (POD-5931); adopting it clashed with the root identity and
  // the parent died at every start.
  const daemon =
    machine.daemon && typeof machine.daemon.token === 'string' ? machine.daemon : undefined
  const state = parseState(machine.supervisor ?? daemon)
  if (machine.supervisor !== undefined && (!state || state.machineId !== machine.machineId))
    throw new Error('invalid supervisor identity')
  return state ?? { machineId: machine.machineId }
}

/**
 * Claim this process's incarnation number and persist it.
 *
 * MONOTONIC AND CLOCK-FREE, host-local, never compared across machines. Two
 * inputs, and the higher wins: the number a predecessor handed us across a
 * handover, and one past whatever the last incarnation persisted. Either alone
 * would do in the ordinary case — a predecessor persists its own number before
 * it spawns anyone — and keeping both means neither a stale file nor a missing
 * env can hand out a number that has already been used. Junk in the env is
 * ignored rather than trusted: a number that can go backwards is not a fence.
 */
export function claimSupervisorGeneration(
  state: SupervisorState,
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const inherited = Number(env[PARENT_GENERATION_ENV])
  const successor = Number.isSafeInteger(inherited) && inherited > 0 ? inherited : 0
  state.generation = Math.max(successor, (state.generation ?? 0) + 1)
  saveSupervisorState(dir, state)
  return state.generation
}

export function fallbackAssignment(
  mode: 'all-in-one' | 'server' | 'daemon' | 'client' | 'supervisor',
): MachineServiceAssignment {
  return {
    server: mode === 'all-in-one' || mode === 'server',
    agentExecution: mode === 'all-in-one' || mode === 'daemon',
  }
}

/**
 * The assignment a server move leaves a machine with. The new server keeps its own agent
 * assignment: a machine that ran agents before the move still runs them, as the new server's
 * own daemon. A machine that hands the server role away becomes its mode's daemon.
 */
export function transferredAssignment(
  previous: MachineServiceAssignment | undefined,
  mode: 'all-in-one' | 'server' | 'daemon' | 'client' | 'supervisor',
): MachineServiceAssignment {
  const fallback = fallbackAssignment(mode)
  if (mode !== 'server') return fallback
  return { server: true, agentExecution: previous?.agentExecution ?? fallback.agentExecution }
}

/** A write-ahead record owns only the unfinished config/assignment transaction.
 * Backups and completed promotion metadata never override later role policy. */
export const TRANSFER_ASSIGNMENT_FILE = 'supervisor-transfer-pending.json'

function syncFile(path: string): void {
  fsyncPath(path)
}

function configIdentity(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true })
    return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.size}`
  } catch {
    return undefined
  }
}

export function prepareTransferAssignment(
  config: PodiumConfig,
  preparedPath: string,
  dir = stateDir(),
): void {
  const state = loadSupervisorState(dir)
  const path = join(dir, TRANSFER_ASSIGNMENT_FILE)
  const temporary = path + '.tmp-' + process.pid
  writeFileSync(
    temporary,
    JSON.stringify({
      machineId: state.machineId,
      config,
      configIdentity: configIdentity(preparedPath),
    }),
    { mode: 0o600 },
  )
  syncFile(temporary)
  renameSync(temporary, path)
  syncFile(dir)
}

export function targetTransferRecovery(
  state: SupervisorState,
  config: PodiumConfig,
  dir = stateDir(),
): boolean {
  if (config.mode !== 'server' || !config.serverUrl) return false
  // Only the newest target stage may retain a recovery daemon. Never search past
  // a newer aborted/incomplete stage to resurrect an older promotion.
  try {
    const root = join(dir, '.server-transfer')
    const newest = readdirSync(root)
      .filter((name) => /^[0-9a-f-]{36}$/i.test(name))
      .map((name) => ({
        path: join(root, name, 'state.json'),
        modified: statSync(join(root, name, 'state.json')).mtimeMs,
      }))
      .sort((a, b) => b.modified - a.modified)[0]
    const raw = newest && (readJson(newest.path) as Record<string, unknown> | undefined)
    return (
      raw?.targetMachineId === state.machineId &&
      raw.publicUrl === config.publicUrl &&
      raw.acknowledged !== true &&
      ['promoting', 'promoted', 'uncertain'].includes(String(raw.state))
    )
  } catch {
    return false
  }
}

/**
 * THE SETUP A STORED ROLE AND CREDENTIAL BELONG TO (POD-5983).
 *
 * The stored assignment outranks `config.mode` at every start, because a coordinator
 * may have narrowed it and a server transfer commits it ahead of its topology request.
 * That precedence is only sound while the config still names the setup the assignment
 * was decided under. A setup flow that chooses something else — joining another
 * Podium, connecting as a client, the desktop's client → daemon switch — rewrites
 * config.json and nothing more, and several of those writers (the web setup, the
 * desktop shell in Rust) cannot reach this state at all. Recording the origin lets
 * the next start see the change for itself, whoever made it.
 */
export interface SupervisorRoleOrigin {
  mode: NonNullable<PodiumConfig['mode']>
  /**
   * `local` for a box that hosts its own server. Else `workspace:<id>` for a workspace of
   * Podium Cloud, which advertises no installation; else the joined server's installation
   * id, or `remote` when it was never probed.
   */
  coordinator: string
}

function hostsServer(mode: SupervisorRoleOrigin['mode']): boolean {
  return mode === 'all-in-one' || mode === 'server'
}

export function configuredRoleOrigin(config: PodiumConfig): SupervisorRoleOrigin {
  const mode = config.mode ?? 'all-in-one'
  // The workspace first: a hosted join is never probed for an installation, so an id
  // beside it is the one of the server this machine was on before.
  const joined = config.workspaceId
    ? `${WORKSPACE_COORDINATOR}${config.workspaceId}`
    : (config.installationId ?? 'remote')
  return { mode, coordinator: hostsServer(mode) ? 'local' : joined }
}

const WORKSPACE_COORDINATOR = 'workspace:'

function sameCoordinator(recorded: string, configured: string): boolean {
  if (recorded === configured) return true
  if (recorded === 'local' || configured === 'local') return false
  // Every config of a hosted machine names its workspace, also after a new address. One that
  // names another, or none, is another server (POD-9223).
  if (recorded.startsWith(WORKSPACE_COORDINATOR)) return false
  // An own server's workspace may have moved to Podium Cloud, and this machine's row with it.
  if (configured.startsWith(WORKSPACE_COORDINATOR)) return true
  // An unprobed remote is not evidence of another server: `podium set-server` rotates
  // a tunnel URL without an identity, and must keep the pairing (issue #19).
  return recorded === 'remote' || configured === 'remote'
}

export function readRoleOrigin(dir = stateDir()): SupervisorRoleOrigin | undefined {
  const role = readMachineState(dir)?.role
  const mode = PodiumMode.safeParse(role?.mode)
  return mode.success && typeof role?.coordinator === 'string'
    ? { mode: mode.data, coordinator: role.coordinator }
    : undefined
}

/** The supervisor section and its origin travel in ONE machine.json write. */
function saveSupervisorRole(
  dir: string,
  state: SupervisorState,
  origin: SupervisorRoleOrigin,
  dropConnectivity = false,
): void {
  updateMachineState(
    dir,
    (machine) => {
      if (machine.machineId !== state.machineId)
        throw new Error('supervisor machine identity conflict')
      machine.supervisor = { ...state }
      machine.role = { ...origin }
      if (dropConnectivity) delete machine.connectivity
    },
    state.machineId,
  )
}

/**
 * Before the origin was recorded, the one way a joined box came to hold the server
 * role was the first local launch's own enrollment that this repairs: the server
 * role otherwise moves only through a transfer, and a transfer target is `server`.
 */
function legacyRoleOrigin(
  state: SupervisorState,
  configured: SupervisorRoleOrigin,
): SupervisorRoleOrigin {
  return state.assignment?.server && !hostsServer(configured.mode)
    ? { mode: 'all-in-one', coordinator: 'local' }
    : configured
}

/**
 * Follow a setup that changed this machine's role outside a server transfer: the
 * new mode's own topology, and — when it names another server — none of the old
 * server's credential, so the joined server's pair code is what this machine
 * presents. A local all-in-one's enrollment means nothing to a VPS, and it outranks
 * the pair code in every hello.
 */
function adoptConfiguredRole(state: SupervisorState, config: PodiumConfig, dir: string): void {
  const configured = configuredRoleOrigin(config)
  const recorded = readRoleOrigin(dir)
  const origin = recorded ?? legacyRoleOrigin(state, configured)
  const sameServer = sameCoordinator(origin.coordinator, configured.coordinator)
  if (origin.mode === configured.mode && sameServer) {
    // An unprobed URL keeps the server identity already known.
    const next = configured.coordinator === 'remote' ? origin : configured
    if (!isDeepStrictEqual(recorded, next)) saveSupervisorRole(dir, state, next)
    return
  }
  state.assignment = fallbackAssignment(configured.mode)
  if (!sameServer) {
    if (configured.mode === 'client') {
      const retained = readMachineCredential(dir)
      if (retained?.pendingRotation)
        throw new Error('machine credential rotation is awaiting confirmation')
      if (
        state.enrolledPublicKey &&
        (!retained || machinePublicKeyWire(retained) !== state.enrolledPublicKey)
      )
        throw new Error('enrolled machine key unavailable')
    }
    delete state.token
    delete state.enrolledPublicKey
    delete state.setupEnrollment
    delete state.updatePubkey
    // A local bootstrap's key and import receipts belong to its old coordinator.
    // The new client target is unused, but retains this machine's ID and key.
    // Never make this declaration for a refusal on the same coordinator.
    delete state.registration
    if (configured.mode === 'client' && config.serverUrl) {
      state.registration = { serverUrl: config.serverUrl, state: 'unregistered' }
    }
    if (config.workspaceId) state.workspaceId = config.workspaceId
    else delete state.workspaceId
  }
  saveSupervisorRole(dir, state, configured, !sameServer)
  syncFile(join(dir, STATE_FILE))
  syncFile(dir)
  log.info('machine role follows a new setup', {
    from: origin,
    to: configured,
    credentialDropped: !sameServer,
  })
}

export function reconcileSupervisorAssignment(
  state: SupervisorState,
  config: PodiumConfig,
  dir = stateDir(),
): MachineServiceAssignment {
  const path = join(dir, TRANSFER_ASSIGNMENT_FILE)
  const pending = readJson(path) as {
    machineId?: unknown
    config?: unknown
    configIdentity?: unknown
  } | null
  if (
    pending?.machineId === state.machineId &&
    pending.configIdentity !== undefined &&
    pending.configIdentity === configIdentity(join(dir, 'config.json')) &&
    isDeepStrictEqual(pending.config, config)
  ) {
    // A transfer keeps this machine's credential: the new server imported its row.
    state.assignment = transferredAssignment(state.assignment, config.mode ?? 'all-in-one')
    saveSupervisorRole(dir, state, configuredRoleOrigin(config))
    syncFile(join(dir, STATE_FILE))
    syncFile(dir)
    unlinkSync(path)
    syncFile(dir)
  } else if (targetTransferRecovery(state, config, dir)) {
    // The previous target writer left no record; its promotion evidence is the transfer.
    saveSupervisorRole(dir, state, configuredRoleOrigin(config))
  } else {
    adoptConfiguredRole(state, config, dir)
  }
  // A mismatch may be observed before the prepared config rename. Leave it alone;
  // only that exact file incarnation can consume this record, even if a future
  // intentional setup returns to byte-identical config contents.
  if (!state.assignment?.server && targetTransferRecovery(state, config, dir)) {
    // Upgrade recovery for the previous target writer: active, unacknowledged
    // promotion evidence owns the temporary server role, not historical backups.
    state.assignment = transferredAssignment(state.assignment, 'server')
    saveSupervisorState(dir, state)
  }
  if (state.assignment?.server && !hostsServer(config.mode ?? 'all-in-one')) {
    // The config says who the server is; the assignment only says whether agents run here
    // (POD-9207). A server that took over a workspace can still hold this machine's assignment
    // from before the move and send it. Taken, it starts the retired server at the next start:
    // that one refuses, the daemon waits for it, and the machine stays offline.
    state.assignment = { ...state.assignment, server: false }
    saveSupervisorState(dir, state)
  }
  return state.assignment ?? fallbackAssignment(config.mode ?? 'all-in-one')
}

export function effectiveAssignment(input: {
  configured: MachineServiceAssignment
  agentExecutionLockout?: boolean
}): MachineServiceAssignment {
  return {
    server: input.configured.server,
    agentExecution: input.configured.agentExecution && input.agentExecutionLockout !== true,
  }
}

export interface MachineSupervisorConnectionDeps {
  serverUrl: string | (() => string)
  stateDir: string
  state: SupervisorState
  workspaceId?: string | (() => string | undefined)
  pairCode?: string
  name?: string
  build: PeerBuild
  deliveryCaps: readonly string[]
  /** Optional, read-only information channel; never part of grant admission. */
  onSpaceCheck?(message: UpdateSpaceCheckMessage): Promise<UpdateSpaceEstimate>
  report(): MachineServiceReport
  acceptAssignment?(assignment: MachineServiceAssignment): boolean
  onAssignment?(assignment: MachineServiceAssignment): void
  onGrant(
    message: Extract<MachineSupervisorControlMessage, { type: 'updateGrant' }>,
    authority: MachineUpdateAuthority,
  ): void
  onConnected?(): void
  onPaired?(): void
  /**
   * THE LIVE DIRECTORY (POD-9105): every `/machine` dial asks the server's directory first and
   * dials the answer's base with its connect token. `true` asks it with this machine's own proof;
   * a function stands in for it (tests). Absent: dial the server URL itself.
   */
  liveDirectory?:
    | boolean
    | ((ask: LiveAsk, proof: Record<string, string>) => Promise<LiveResolution>)
}

export type MachineLinkState =
  | { accepted: true }
  /** `refused`: the server, or this machine's own identity, said no. `waiting`: not yet. */
  | { accepted: false; refused?: string; waiting?: string }

export interface MachineSupervisorConnection {
  start(): void
  /** null waits for admission/refusal without treating a network outage as refusal. */
  waitUntilConnected(timeoutMs?: number | null): Promise<boolean>
  /**
   * Whether a server has accepted this process's hello, ever: a link that drops later has still
   * proved it. Until then, what the last attempt met (POD-9188).
   */
  linkState(): MachineLinkState
  report(): void
  /** Re-resolve topology now; stale socket callbacks cannot mutate the new connection. */
  reconfigure(): void
  /** Explicit rotation; reconnect retries the persisted proposal until acknowledgement. */
  rotateCredential(): void
  send(message: MachineSupervisorMessage): void
  close(): void
}

export function createMachineSupervisorConnection(
  deps: MachineSupervisorConnectionDeps,
): MachineSupervisorConnection {
  let socket: WebSocket | undefined
  let closed = false
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  /** The directory ask in flight, by ticket; 0 when none (POD-9105). */
  let resolving = 0
  let resolveTicket = 0
  /** Section 6's table, the slot dialled now, whether it opened, and the slot to avoid next. */
  const livePolicy = new LiveDialPolicy()
  let liveSlot: string | undefined
  let liveOpened = false
  let avoidSlot: string | undefined
  let liveWait: 'now' | 'spread' | 'server-too-old' | undefined
  let workspaceState: 'suspended' | 'deleted' | undefined
  let backoffMs = RECONNECT_MIN_MS
  /** The last move was not followed: why (said once per reason), and the slower wait. */
  let moveRefusal: string | undefined
  let moveRefused = false
  let connected = false
  let linkState: MachineLinkState = { accepted: false }
  let spaceCheckInFlight = false
  const resolveServerUrl = (): string =>
    typeof deps.serverUrl === 'function' ? deps.serverUrl() : deps.serverUrl
  let activeServerUrl = resolveServerUrl()
  const resolveWorkspaceId = (): string | undefined =>
    typeof deps.workspaceId === 'function'
      ? deps.workspaceId()
      : (deps.workspaceId ?? deps.state.workspaceId)
  let activeWorkspaceId = resolveWorkspaceId()
  let resolveFirst!: (connected: boolean) => void
  let firstSettled = false
  const firstConnection = new Promise<boolean>((resolve) => {
    resolveFirst = resolve
  })
  const settleFirst = (value: boolean): void => {
    if (firstSettled) return
    firstSettled = true
    resolveFirst(value)
  }
  const reportConnectivity = (
    patch: Omit<Parameters<typeof writeConnectivity>[0], 'serverUrl' | 'processId' | 'appVersion'>,
  ): void => {
    if (patch.state === 'connected') linkState = { accepted: true }
    else if (!linkState.accepted) {
      const refused =
        patch.blockedReason ??
        patch.authorizationReason ??
        (patch.state === 'deleted' ? 'this workspace was deleted' : undefined)
      const waiting =
        patch.lastError ?? (patch.state === 'suspended' ? 'this workspace is suspended' : undefined)
      linkState = {
        accepted: false,
        ...(refused ? { refused } : waiting ? { waiting } : {}),
      }
    }
    try {
      writeConnectivity(
        {
          serverUrl: activeServerUrl,
          processId: process.pid,
          appVersion: deps.build.appVersion ?? 'dev',
          ...patch,
        },
        deps.stateDir,
      )
    } catch (error) {
      log.warn('could not write machine connectivity status', { err: error })
    }
  }

  /**
   * The code this process may pair with, until a pairing consumed it (POD-9227). A machine removed
   * later must not try the spent code, nor name it in its recovery request: the config no longer
   * holds it, and the desktop shell takes a code that differs from the config's as a pairing that
   * is still to come.
   */
  let pairCode = deps.pairCode
  let usePairCode = false
  const missingRegistrationReceipt = deps.state.registration === undefined
  const failedRecoveryAttempt =
    deps.state.registration?.state === 'rejected' &&
    !!pairCode &&
    deps.state.registration.pendingPairCode === pairCode
  const recoveryRequest = (): NonNullable<
    NonNullable<SupervisorState['registration']>['recovery']
  > => {
    const key = readMachineCredential(deps.stateDir)
    // The request of a setup this machine once ran as a server stays after its confirmation.
    if (key?.pendingRotation || (deps.state.setupEnrollment && !deps.state.enrolledPublicKey))
      throw new Error('machine enrollment or rotation is awaiting confirmation')
    if (
      deps.state.enrolledPublicKey &&
      (!key || machinePublicKeyWire(key) !== deps.state.enrolledPublicKey)
    )
      throw new Error('enrolled machine key unavailable')
    const machine = readMachineState(deps.stateDir)
    if (
      !key &&
      (deps.state.token ||
        deps.state.enrolledPublicKey ||
        machine?.daemon ||
        machine?.legacy ||
        Object.keys(machine?.importedFiles ?? {}).length ||
        deps.state.registration?.state === 'enrolled' ||
        deps.state.registration?.state === 'rejected' ||
        deps.state.registration?.pendingPairCode)
    )
      throw new Error('existing machine key unavailable')
    return {
      ...(key ? { publicKey: machinePublicKeyWire(key) } : {}),
      ...(pairCode ? { pairCode } : {}),
    }
  }
  const registration = (
    state: NonNullable<SupervisorState['registration']>['state'],
    recovery?: NonNullable<SupervisorState['registration']>['recovery'],
  ): void => {
    const next = {
      serverUrl: resolveServerUrl(),
      state,
      ...(recovery ? { recovery } : {}),
      ...(state === 'pairing' && pairCode
        ? { pendingPairCode: pairCode }
        : deps.state.registration?.pendingPairCode
          ? { pendingPairCode: deps.state.registration.pendingPairCode }
          : {}),
    }
    if (isDeepStrictEqual(deps.state.registration, next)) return
    updateMachineState(
      deps.stateDir,
      (machine) => {
        if (machine.supervisor && machine.supervisor.machineId !== deps.state.machineId)
          throw new Error('supervisor registration identity conflict')
        machine.supervisor ??= { ...deps.state }
        machine.supervisor.registration = next
      },
      deps.state.machineId,
    )
    deps.state.registration = next
    syncFile(join(deps.stateDir, STATE_FILE))
    syncFile(deps.stateDir)
  }

  /** The server refuses this machine's credential: stop, and keep its identity for a new sign-in. */
  const refuseCredential = (reason: string): void => {
    let recovery: NonNullable<SupervisorState['registration']>['recovery']
    try {
      // This is only a validated request to the authenticated page. The failed pending
      // code remains fenced (`failedRecoveryAttempt`), while a new verified administrator
      // sign-in can ask the server for fresh authority.
      recovery = recoveryRequest()
    } catch {
      /* bounded local identity error */
    }
    registration('rejected', recovery)
    closed = true
    settleFirst(false)
    reportConnectivity({
      state: 'unauthorized',
      authorizationReason: `peerHelloRejected: ${reason}`,
    })
  }

  const credential = (): PeerCredential => {
    // The parent can confirm setup while this connection is already waiting to dial.
    const persisted = loadSupervisorState(deps.stateDir)
    if (persisted.enrolledPublicKey) deps.state.enrolledPublicKey = persisted.enrolledPublicKey
    if (readMachineCredential(deps.stateDir)?.pendingRotation) {
      return { kind: 'machineKey', machineHint: deps.state.machineId }
    }
    if (persisted.setupEnrollment && !persisted.enrolledPublicKey)
      throw new Error('setup enrollment is awaiting confirmation')
    if (usePairCode && pairCode) {
      recoveryRequest()
      const enrollmentKey = createMachineCredential(deps.stateDir)
      registration('pairing')
      return {
        kind: 'pairCode',
        code: pairCode,
        publicKey: machinePublicKeyWire(enrollmentKey),
      }
    }
    if (deps.state.enrolledPublicKey) {
      const key = readMachineCredential(deps.stateDir)
      if (!key || machinePublicKeyWire(key) !== deps.state.enrolledPublicKey)
        throw new Error('enrolled machine key unavailable')
      return { kind: 'machineKey', machineHint: deps.state.machineId }
    }
    if (deps.state.token) {
      return { kind: 'machineToken', token: deps.state.token, machineHint: deps.state.machineId }
    }
    const key = readMachineCredential(deps.stateDir)
    if (!usePairCode && key && deps.state.registration?.state !== 'unregistered')
      return { kind: 'machineKey', machineHint: deps.state.machineId }
    if (pairCode) {
      recoveryRequest() // Missing/corrupt existing keys are never silently replaced.
      const enrollmentKey = createMachineCredential(deps.stateDir)
      registration('pairing')
      return {
        kind: 'pairCode',
        code: pairCode,
        publicKey: machinePublicKeyWire(enrollmentKey),
      }
    }
    registration('unregistered', recoveryRequest())
    throw new Error('machine supervisor has no credential; pair it first')
  }

  const persistHandshake = (
    issuedToken?: string,
    updatePubkey?: string,
    rotations: readonly UpdateKeyRotation[] = [],
    enrolledPublicKey?: string,
    acknowledgePairing = false,
    pairedByCode = false,
  ): boolean => {
    if (enrolledPublicKey) {
      const key = readMachineCredential(deps.stateDir)
      if (!key || machinePublicKeyWire(key.pendingRotation ?? key) !== enrolledPublicKey)
        return false
      deps.state.enrolledPublicKey = enrolledPublicKey
      delete deps.state.token
    } else if (issuedToken) deps.state.token = issuedToken
    // Pairing takes the key of the server it pairs with; an earlier server's is no pin for it.
    if (pairedByCode) delete deps.state.updatePubkey
    if (updatePubkey !== undefined) {
      if (
        deps.state.updatePubkey &&
        !acceptsUpdateKeyRotation(deps.state.updatePubkey, updatePubkey, rotations)
      ) {
        log.error('server update key changed outside pairing; refusing machine plane')
        return false
      }
      deps.state.updatePubkey = updatePubkey
    }
    deps.state.registration = {
      state: 'enrolled',
      serverUrl: activeServerUrl,
      ...(acknowledgePairing && pairCode ? { pendingPairCode: pairCode } : {}),
    }
    const persistedState = loadSupervisorState(deps.stateDir)
    deps.state.assignment = persistedState.assignment
    deps.state.setupEnrollment = persistedState.setupEnrollment
    saveSupervisorState(deps.stateDir, deps.state)
    syncFile(join(deps.stateDir, STATE_FILE))
    syncFile(deps.stateDir)
    if (enrolledPublicKey && readMachineCredential(deps.stateDir)?.pendingRotation) {
      // Make the new-key reference durable before dropping the only old private key.
      // A crash before promotion leaves a pending proposal that the next hello retries.
      syncFile(join(deps.stateDir, STATE_FILE))
      syncFile(deps.stateDir)
      acknowledgeMachineCredentialRotation(deps.stateDir, enrolledPublicKey)
    }
    if (acknowledgePairing && deps.onPaired) {
      try {
        deps.onPaired()
      } catch (error) {
        // The durable ACK retains the exact code until its owner consumes it.
        log.error('machine pairing receipt could not be consumed', { err: error })
        return false
      }
      pairCode = undefined
      delete deps.state.registration.pendingPairCode
      saveSupervisorState(deps.stateDir, deps.state)
      syncFile(join(deps.stateDir, STATE_FILE))
      syncFile(deps.stateDir)
    }
    return true
  }

  const send = (message: MachineSupervisorMessage): void => {
    if (!connected || socket?.readyState !== WebSocket.OPEN) return
    socket.send(JSON.stringify(message))
  }

  const sendReport = (): void => {
    const { topology, ...services } = deps.report()
    send({ type: 'machineReport', services, ...(topology ? { topology } : {}) })
  }

  const scheduleReconnect = (): void => {
    if (closed || reconnectTimer) return
    const tableWait = liveWait
    liveWait = undefined
    const delay = workspaceState
      ? WORKSPACE_LINK_RETRY_MS
      : tableWait === 'server-too-old'
        ? LIVE_SERVER_TOO_OLD_RETRY_MS
        : tableWait === 'now'
          ? 0
          : tableWait === 'spread'
            ? Math.floor(Math.random() * LIVE_SPREAD_MAX_MS)
            : backoffMs
    const maxBackoffMs = moveRefused ? MOVE_REFUSED_RECONNECT_MAX_MS : RECONNECT_MAX_MS
    moveRefused = false
    if (tableWait === undefined) backoffMs = Math.min(backoffMs * 2, maxBackoffMs)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      connect()
    }, delay)
    reconnectTimer.unref?.()
  }

  const makeDialer = (selected: PeerCredential): ReturnType<typeof createHandshakeDialer> =>
    createHandshakeDialer({
      peerRole: 'machine',
      credential: selected,
      caps: [...deps.deliveryCaps, ...(deps.onSpaceCheck ? [UPDATE_SPACE_CAPABILITY] : [])],
      build: deps.build,
      claims: {
        machineId: deps.state.machineId,
        hostname: hostname(),
        assignment: deps.state.assignment ?? {
          server: deps.report().server.policy === 'enabled',
          agentExecution: deps.report().agentExecution.policy === 'enabled',
        },
        ...(deps.name ? { name: deps.name } : {}),
      },
    })

  /** Ask the server's directory where the workspace is live, with this credential's proof. */
  const askDirectory = (ask: LiveAsk, selected: PeerCredential): Promise<LiveResolution> =>
    (async (): Promise<LiveResolution> => {
      const proof = machineProofHeaders(selected, ask.workspace ?? '')
      return typeof deps.liveDirectory === 'function'
        ? deps.liveDirectory(ask, proof)
        : resolveLive(ask, { headers: () => proof })
    })().catch(
      (error: unknown): LiveResolution => ({
        ok: false,
        refusal: 'unavailable',
        error: error instanceof Error ? error.message : String(error),
      }),
    )

  /**
   * Prove this machine at the server of a move it missed (POD-9199), on its own link's path. It
   * stores nothing, and a key rotation that waits for its receipt is not proposed here: the real
   * link does that, so an answer lost with this socket loses nothing.
   */
  const probeServer = async (publicUrl: string, workspaceId = activeWorkspaceId): Promise<void> => {
    const selected = credential()
    if (selected.kind === 'pairCode') throw new Error('this machine is not paired yet')
    const serverUrl = wssFrom(publicUrl)
    const answer = await askDirectory(
      {
        serverUrl,
        use: 'machine',
        ...(workspaceId ? { workspace: workspaceId } : {}),
        wire: { v: DAEMON_WIRE_VERSION, vmin: MIN_DAEMON_WIRE_VERSION },
      },
      selected,
    )
    if (!answer.ok) throw new LiveDirectoryRefusal(new URL(publicUrl).origin, answer)
    const url = liveDialUrl(workspaceEndpoint(serverUrl, '/machine', workspaceId), answer.target)
    await probeEndpoint({
      dialer: () => makeDialer(selected),
      answer: (hello, challenge) => {
        const key = readMachineCredential(deps.stateDir)
        if (
          !key ||
          hello.credential.kind !== 'machineKey' ||
          challenge.machineId !== deps.state.machineId
        )
          throw new Error('unexpected machine key challenge')
        const { nonce, installationId, connectionId } = challenge
        const signature = signWithMachine(key, machineHelloTranscript(challenge))
        return {
          ...hello,
          credential: {
            ...hello.credential,
            proof: { nonce, installationId, connectionId, signature },
          },
        }
      },
      connect: (on) => {
        const candidate = new WebSocket(url)
        candidate.addEventListener('open', on.open)
        candidate.addEventListener('message', (event) => on.message(String(event.data)))
        candidate.addEventListener('error', () => {})
        candidate.addEventListener('close', (event) =>
          on.failed(
            new Error(
              `the connection closed (${event.code || 'no code'}${event.reason ? `: ${event.reason}` : ''})`,
            ),
          ),
        )
        return candidate
      },
    })
  }

  /** The old address says the server moved (POD-9199): follow it, or stay and say why. */
  const moveNamed = async (answer: Extract<LiveResolution, { ok: false }>): Promise<void> => {
    const ticket = ++resolveTicket
    resolving = ticket
    const from = activeServerUrl
    const wanted = () => resolving === ticket && !closed && !socket
    const outcome = await followMove(answer, {
      from,
      pinnedKey: deps.state.updatePubkey,
      probe: probeServer,
      wanted,
    }).catch((error: unknown) => ({
      kind: 'refused' as const,
      reason: `the new address could not be written: ${String(error)}`,
      movedTo: undefined,
      grant: undefined,
    }))
    if (outcome.kind === 'unwanted' || resolving !== ticket) return
    resolving = 0
    if (outcome.kind === 'followed') {
      log.info('followed the server to its new address', { from, serverUrl: outcome.serverUrl })
      moveRefusal = undefined
      backoffMs = RECONNECT_MIN_MS
      connect()
      return
    }
    const { reason, movedTo, grant } = outcome
    if (moveRefusal !== reason)
      log.warn('the old address says the server moved; staying on the old address', {
        reason,
        serverUrl: from,
        ...(movedTo ? { movedTo } : {}),
        byHand: 'podium set-server <join token from the new server>',
      })
    moveRefusal = reason
    moveRefused = true
    if (grant && movedTo)
      // The new server's word, checked against the signed statement; it verifies its artifact.
      deps.onGrant(grant, {
        kind: 'coordinator',
        serverUrl: wssFrom(movedTo),
        isCurrent: () => !closed && activeServerUrl === from,
        // No link opens until the update is in, so nobody could ask for another try.
        retryFailed: true,
      })
    reportConnectivity({
      state: 'disconnected',
      retryBackoffMs: backoffMs,
      lastError: `the server moved, but ${reason}`,
    })
    scheduleReconnect()
  }

  const connect = (): void => {
    if (closed || socket || reconnectTimer || workspaceState === 'deleted') return
    if (resolving !== 0) return
    let dialer: ReturnType<typeof createHandshakeDialer>
    let hello: PeerHello | undefined
    let challengeAnswered = false
    let proofPublicKey: string | undefined
    let selected: PeerCredential
    try {
      selected = credential()
      dialer = makeDialer(selected)
    } catch (error) {
      if (
        deps.state.registration?.state === 'pairing' ||
        (deps.state.registration?.recovery &&
          !(
            error instanceof Error &&
            error.message === 'machine supervisor has no credential; pair it first'
          ))
      )
        registration('rejected')
      log.error('machine supervisor cannot connect', { err: error })
      reportConnectivity({ state: 'blocked', blockedReason: String(error) })
      settleFirst(false)
      scheduleReconnect()
      return
    }
    activeServerUrl = resolveServerUrl()
    activeWorkspaceId = resolveWorkspaceId()
    const grantServerUrl = activeServerUrl
    const endpoint = workspaceEndpoint(activeServerUrl, '/machine', activeWorkspaceId)
    /** Open the one socket of this attempt at `url`; `slot` is the directory's, when asked. */
    const open = (url: string, slot: string | undefined): void => {
      liveSlot = slot
      liveOpened = false
      const active = new WebSocket(url)
      socket = active
      let heartbeat: LinkHeartbeat | undefined
      active.addEventListener('open', () => {
        // Bun's socket pings and terminates; the DOM type does not know it.
        const pinging = active as WebSocket & { ping?(): void; terminate?(): void }
        if (pinging.ping) {
          const beat = startLinkHeartbeat({
            ping: () => pinging.ping?.(),
            onSilent: () => {
              if (socket === active)
                log.warn('the server stopped answering on the machine link; linking again')
              pinging.terminate?.()
            },
          })
          heartbeat = beat
          active.addEventListener('ping' as 'message', beat.heard)
          active.addEventListener('pong' as 'message', beat.heard)
        }
        if (socket === active) {
          liveOpened = true
          hello = dialer.hello()
          active.send(JSON.stringify(hello))
        }
      })
      active.addEventListener('message', (event) => {
        heartbeat?.heard()
        if (socket !== active) return
        let decoded: unknown
        try {
          decoded = JSON.parse(String(event.data))
        } catch {
          decoded = null
        }
        const challenge = MachineChallenge.safeParse(decoded)
        if (challenge.success) {
          if (
            connected ||
            challengeAnswered ||
            hello?.credential.kind !== 'machineKey' ||
            challenge.data.machineId !== deps.state.machineId
          ) {
            active.close()
            return
          }
          const key = readMachineCredential(deps.stateDir)
          if (!key) {
            active.close()
            return
          }
          challengeAnswered = true
          const { nonce, installationId, connectionId } = challenge.data
          const signingKey = key.pendingRotation ?? key
          const newPublicKey = machinePublicKeyWire(signingKey)
          proofPublicKey = newPublicKey
          const transcript = machineRotationTranscript(challenge.data, newPublicKey, newPublicKey)
          const rotation = key.pendingRotation
            ? {
                newKeyId: newPublicKey,
                newPublicKey,
                newSignature: signWithMachine(signingKey, transcript),
                previous: deps.state.token
                  ? { kind: 'bearer-hash' as const, token: deps.state.token }
                  : {
                      kind: 'ed25519' as const,
                      publicKey: machinePublicKeyWire(key),
                      signature: signWithMachine(key, transcript),
                    },
              }
            : undefined
          active.send(
            JSON.stringify({
              ...hello,
              credential: {
                ...hello.credential,
                ...(rotation ? { rotation } : {}),
                proof: {
                  nonce,
                  installationId,
                  connectionId,
                  signature: signWithMachine(signingKey, machineHelloTranscript(challenge.data)),
                },
              },
            }),
          )
          return
        }
        const step = dialer.receive(String(event.data))
        if (step.action === 'established') {
          // A legacy server may omit the receipt on signed hello. Its accepted
          // challenge attests exactly the key we signed with, never an arbitrary
          // disk key and never a token hello. Rotation still needs its explicit ACK.
          const acceptedPublicKey =
            hello?.credential.kind === 'machineKey' && challengeAnswered
              ? (step.enrolledPublicKey ?? proofPublicKey)
              : hello?.credential.kind === 'pairCode'
                ? step.enrolledPublicKey
                : undefined
          if (
            hello?.credential.kind === 'machineKey' &&
            step.enrolledPublicKey !== undefined &&
            step.enrolledPublicKey !== proofPublicKey
          ) {
            active.close()
            return
          }
          const pending = readMachineCredential(deps.stateDir)?.pendingRotation
          if (pending && step.enrolledPublicKey !== machinePublicKeyWire(pending)) {
            active.close()
            return
          }
          if (
            !persistHandshake(
              step.issuedToken,
              step.updatePubkey,
              step.updateKeyRotations,
              acceptedPublicKey,
              hello?.credential.kind === 'pairCode' ||
                (!!acceptedPublicKey &&
                  !!pairCode &&
                  (!deps.state.enrolledPublicKey ||
                    missingRegistrationReceipt ||
                    deps.state.registration?.pendingPairCode === pairCode)),
              hello?.credential.kind === 'pairCode',
            )
          ) {
            active.close()
            return
          }
          usePairCode = false
          if (workspaceState) log.info('Workspace connection restored.')
          workspaceState = undefined
          connected = true
          livePolicy.established()
          reportConnectivity({ state: 'connected', lastHelloOkAt: new Date().toISOString() })
          settleFirst(true)
          backoffMs = RECONNECT_MIN_MS
          sendReport()
          deps.onConnected?.()
          return
        }
        if (step.action === 'deliver') {
          try {
            const message = MachineSupervisorControlMessage.parse(JSON.parse(step.raw))
            if (message.type === 'updateSpaceCheck') {
              // Do not await a preview on the machine control dispatch. A grant
              // arriving next must retain its existing execution path and timing.
              if (resolveServerUrl() !== grantServerUrl) return
              const reply = (estimate: UpdateSpaceEstimate): void => {
                try {
                  if (socket !== active || !connected || resolveServerUrl() !== grantServerUrl)
                    return
                  active.send(
                    JSON.stringify({
                      ...estimate,
                      type: 'updateSpaceResult',
                      requestId: message.requestId,
                      targetFingerprint: message.targetFingerprint,
                    }),
                  )
                } catch {
                  // A preview disappearing with its socket needs no recovery.
                }
              }
              const checkSpace = deps.onSpaceCheck
              if (!checkSpace || spaceCheckInFlight) {
                reply(unknownUpdateSpace('Space preview is unavailable or busy.'))
              } else {
                spaceCheckInFlight = true
                void Promise.resolve()
                  .then(() => checkSpace(message))
                  .then(reply, () => reply(unknownUpdateSpace('Space could not be verified.')))
                  .finally(() => {
                    spaceCheckInFlight = false
                  })
              }
            } else if (message.type === 'serviceAssignment') {
              if (deps.acceptAssignment?.(message.assignment) === false) return
              deps.state.assignment = message.assignment
              saveSupervisorState(deps.stateDir, deps.state)
              deps.onAssignment?.(message.assignment)
              sendReport()
            } else {
              const isCurrent = () =>
                socket === active && connected && resolveServerUrl() === grantServerUrl
              if (!isCurrent()) return
              deps.onGrant(message, { kind: 'coordinator', serverUrl: grantServerUrl, isCurrent })
            }
          } catch (error) {
            log.warn('dropped malformed machine control frame', { err: error })
          }
          return
        }
        if (step.action === 'rejected' || step.action === 'protocol-error') {
          const authFailed = step.action === 'rejected' && step.reply.reason === 'auth-failed'
          if (
            authFailed &&
            hello?.credential.kind !== 'pairCode' &&
            pairCode &&
            !usePairCode &&
            !failedRecoveryAttempt
          ) {
            // Existing credentials get the first attempt, including lost-ACK keys.
            // Only the captured one-use authority may follow their refusal.
            usePairCode = true
            socket = undefined
            active.close()
            connect()
            return
          }
          log.error('machine supervisor handshake refused', { step })
          if (authFailed) refuseCredential(step.reply.message ?? step.reply.reason)
          else {
            registration('rejected')
            closed = true
            settleFirst(false)
            reportConnectivity({
              state: 'blocked',
              blockedReason:
                step.action === 'rejected'
                  ? `peerHelloRejected: ${step.reply.message ?? step.reply.reason}`
                  : `handshake-protocol: ${step.error}`,
            })
          }
          active.close()
        }
      })
      active.addEventListener('error', () => {})
      active.addEventListener('close', (event) => {
        heartbeat?.stop()
        if (socket !== active) return
        socket = undefined
        // The code may be spent and this machine's key enrolled, with the answer lost on the way
        // (POD-9227). The key says so: it goes first again, and the code after its refusal.
        if (!connected && hello?.credential.kind === 'pairCode') usePairCode = false
        connected = false
        if (!closed) {
          if (event.code === WORKSPACE_DELETED_CLOSE.code) {
            workspaceState = 'deleted'
            log.info('This workspace was deleted.')
            reportConnectivity({ state: workspaceState })
            settleFirst(false)
            return
          }
          if (event.code === WORKSPACE_SUSPENDED_CLOSE.code && !workspaceState) {
            workspaceState = 'suspended'
            log.info('This workspace is suspended.')
          }
          if (deps.liveDirectory) {
            const plan = livePolicy.ended(
              {
                opened: liveOpened,
                ...(event.code ? { code: event.code } : {}),
                ...(event.reason ? { reason: event.reason } : {}),
              },
              liveSlot,
            )
            avoidSlot = plan.avoid
            liveWait = plan.wait === 'backoff' ? undefined : plan.wait
          }
          reportConnectivity(
            workspaceState
              ? { state: workspaceState, retryBackoffMs: WORKSPACE_LINK_RETRY_MS }
              : {
                  state: 'disconnected',
                  retryBackoffMs: backoffMs,
                  lastError: `the connection closed (${event.code || 'no code'}${event.reason ? `: ${event.reason}` : ''})`,
                },
          )
          scheduleReconnect()
        }
      })
    }

    if (!deps.liveDirectory) {
      open(endpoint, undefined)
      return
    }
    // RESOLVE BEFORE EVERY DIAL (POD-9105 section 6).
    const ticket = ++resolveTicket
    resolving = ticket
    const avoid = avoidSlot
    avoidSlot = undefined
    const ask: LiveAsk = {
      serverUrl: activeServerUrl,
      use: 'machine',
      ...(activeWorkspaceId ? { workspace: activeWorkspaceId } : {}),
      ...(avoid ? { avoid } : {}),
      // The window this link's hello offers: the server judges /machine by the daemon floor.
      wire: { v: DAEMON_WIRE_VERSION, vmin: MIN_DAEMON_WIRE_VERSION },
    }
    void askDirectory(ask, selected).then((answer) => {
      if (resolving !== ticket) return
      resolving = 0
      if (closed || socket) return
      if (answer.ok) {
        open(liveDialUrl(endpoint, answer.target), answer.target.slot)
        return
      }
      if (saysMoved(answer)) {
        void moveNamed(answer)
        return
      }
      if (dialsWithoutDirectory(answer, activeWorkspaceId)) {
        log.info('the server is older than this machine: linking without the live directory', {
          serverUrl: activeServerUrl,
        })
        open(endpoint, undefined)
        return
      }
      log.info('live directory gave no address', {
        refusal: answer.refusal,
        ...(answer.status === undefined ? {} : { status: answer.status }),
        ...(answer.error ? { error: answer.error } : {}),
      })
      if (answer.refusal === 'deleted') {
        workspaceState = 'deleted'
        log.info('This workspace was deleted.')
        reportConnectivity({ state: workspaceState })
        settleFirst(false)
        return
      }
      if (
        answer.refusal === 'not-found' &&
        selected.kind !== 'pairCode' &&
        pairCode &&
        !usePairCode &&
        !failedRecoveryAttempt
      ) {
        // The directory refuses an unknown machine key the same way as an unknown workspace.
        // A fresh pairing's key is not enrolled until its first pair hello, so try the captured
        // one-use code next, as the socket's auth-failed path does.
        usePairCode = true
        liveWait = 'now'
      } else if (answer.refusal === 'not-found' && selected.kind === 'pairCode') {
        // The directory refuses an unknown or expired pair code without saying whether the
        // workspace exists. A pairing client shows the ceremony's own refusal.
        refuseCredential('invalid or expired code')
        return
      } else if (saysMachineRemoved(answer)) {
        // Any other not-found may be an unknown workspace or this machine's clock: asked again.
        log.error('this machine was removed from the server; it has to be let in again')
        refuseCredential('this machine was removed from the server')
        return
      } else if (
        answer.refusal === 'not-found' &&
        selected.kind === 'machineKey' &&
        !deps.state.enrolledPublicKey
      ) {
        // No server ever accepted this key as far as this machine knows: a desktop from before
        // the enrollment receipt. Its person can sign in to enroll it. It keeps asking meanwhile,
        // because the server may know the key after all (a lost answer, a clock that is off).
        try {
          registration('rejected', recoveryRequest())
        } catch {
          /* bounded local identity error */
        }
      }
      if (answer.refusal === 'update-required') {
        // DESIGN SECTION 9: below the floor no live link opens, so the directory carries the
        // grant the link would have sent. It goes where that frame would, from this server.
        const grant = liveUpdateGrant(answer)
        if (grant) {
          log.info('the live directory sent an update grant', {
            grantId: grant.grantId,
            targetVersion: grant.target.version,
          })
          const isCurrent = () => !closed && resolveServerUrl() === grantServerUrl
          deps.onGrant(grant, { kind: 'coordinator', serverUrl: grantServerUrl, isCurrent })
        } else
          log.error('protocol mismatch — update this machine to match the server', {
            source: 'live-directory',
          })
      }
      if (answer.refusal === 'server-too-old') {
        // No live directory on a hosted server: no plain dial; asked again every minute.
        log.error('the server is older than this machine: update the server to connect', {
          serverUrl: activeServerUrl,
          retryBackoffMs: LIVE_SERVER_TOO_OLD_RETRY_MS,
        })
        liveWait = 'server-too-old'
      }
      if (answer.refusal === 'suspended' && !workspaceState) {
        workspaceState = 'suspended'
        log.info('This workspace is suspended.')
      }
      reportConnectivity(
        workspaceState
          ? { state: workspaceState, retryBackoffMs: WORKSPACE_LINK_RETRY_MS }
          : {
              state: 'disconnected',
              retryBackoffMs: backoffMs,
              lastError: `the server gave no address to connect to: ${[answer.refusal, answer.status && `HTTP ${answer.status}`, answer.error].filter(Boolean).join(', ')}`,
            },
      )
      scheduleReconnect()
    })
  }

  /** The directory proof of the credential this dial presents (POD-9105). */
  const machineProofHeaders = (
    selected: PeerCredential,
    selector: string,
  ): Record<string, string> => {
    const machineId = deps.state.machineId
    if (selected.kind === 'machineToken')
      return { [MACHINE_PROOF_HEADER]: machineTokenProofHeader(machineId, selected.token) }
    if (selected.kind === 'pairCode')
      return { [MACHINE_PROOF_HEADER]: machinePairProofHeader(machineId, selected.code) }
    // The key the server knows now: the enrolled one, also while a rotation waits for its ACK.
    const key = readMachineCredential(deps.stateDir)
    if (!key) throw new Error('enrolled machine key unavailable')
    const issuedAtMs = Date.now()
    const signature = signWithMachine(key, liveWhereTranscript({ machineId, selector, issuedAtMs }))
    return { [MACHINE_PROOF_HEADER]: machineKeyProofHeader({ machineId, issuedAtMs, signature }) }
  }

  return {
    start: connect,
    async waitUntilConnected(timeoutMs: number | null = 10_000) {
      if (timeoutMs === null) return firstConnection
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
        timer.unref?.()
      })
      const result = await Promise.race([firstConnection, timeout])
      if (timer) clearTimeout(timer)
      return result
    },
    linkState: () => linkState,
    report: sendReport,
    rotateCredential() {
      if (!deps.state.enrolledPublicKey && !deps.state.token)
        throw new Error('machine must be enrolled before rotation')
      const current = readMachineCredential(deps.stateDir)
      if (
        deps.state.enrolledPublicKey &&
        (!current ||
          (machinePublicKeyWire(current) !== deps.state.enrolledPublicKey &&
            (!current.pendingRotation ||
              machinePublicKeyWire(current.pendingRotation) !== deps.state.enrolledPublicKey)))
      ) {
        throw new Error('enrolled machine key unavailable')
      }
      prepareMachineCredentialRotation(deps.stateDir)
      this.reconfigure()
    },
    reconfigure() {
      // An unchanged URL can carry a new credential or role assignment.
      // Always renew the handshake and invalidate every old socket callback.
      if (
        workspaceState &&
        activeServerUrl === resolveServerUrl() &&
        activeWorkspaceId === resolveWorkspaceId()
      )
        return
      workspaceState = undefined
      const previous = socket
      socket = undefined
      connected = false
      closed = false
      if (reconnectTimer) clearTimeout(reconnectTimer)
      reconnectTimer = undefined
      backoffMs = RECONNECT_MIN_MS
      // An answer about the old topology is not one about the new.
      resolving = 0
      avoidSlot = undefined
      previous?.close()
      connect()
    },
    send,
    close() {
      closed = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      try {
        socket?.close()
      } catch {}
      socket = undefined
    },
  }
}
