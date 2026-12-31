import { spawn } from 'node:child_process'
import { hostname } from 'node:os'
import { createLogger } from '@podium/logger'
import type { MachineId } from '@podium/model'
import { isNotInConversationCause } from '@podium/model'
import type { BindingConfirmations } from '@podium/protocol'
import {
  CAP_CHECKOUT_CHANGED_V1,
  CAP_CREDENTIAL_IDENTITY_GUARD,
  CAP_DAEMON_GEOMETRY_APPLIED,
  CAP_MACHINE_PROCESSES_V1,
  CAP_MACHINE_QUERIES_V1,
  CAP_REPO_ROOT_CHECK,
  CAP_SESSION_ACCESS,
  CAP_TERMINAL_INPUT_BINARY_V1,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
  CAP_TERMINAL_PICTURE_V1,
  CAP_TOPICS_V1,
  createHandshakeDialer,
  DAEMON_PTY_OUTPUT_MAX_SOURCE_FRAMES,
  DAEMON_WIRE_VERSION,
  DaemonPtyInputMetadata,
  type DaemonPtyOutputBatch,
  decodeBinaryEnvelope,
  encodeBinaryEnvelope,
  MachineChallenge,
  MIN_DAEMON_WIRE_VERSION,
  type PeerBuild,
  type PeerCredential,
  type PeerHello,
  type PeerHelloRejected,
  SERVICE_RESTART_CLOSE,
  SERVICE_RESTART_REDIAL_MAX_MS,
  type UpdateGrantMessage,
  WORKSPACE_DELETED_CLOSE,
  WORKSPACE_HELD_ELSEWHERE_CLOSE,
  WORKSPACE_MACHINE_LIMIT_CLOSE,
  WORKSPACE_MOVED_CLOSE,
  WORKSPACE_RATE_LIMITED_CLOSE,
  WORKSPACE_RATE_LIMITED_RETRY_MS,
  WORKSPACE_SUSPENDED_CLOSE,
} from '@podium/protocol'
import {
  CAP_CHAT_HISTORY_PROBLEM_V1,
  CAP_CONTEXT_OBSERVATION_V1,
  CAP_DELIVERY_ACCEPTED,
  CAP_DELIVERY_NOT_IN_CONVERSATION,
  CAP_GIT_CREDENTIAL_V1,
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  CAP_SESSION_AGENT_STATE_V1,
  type DaemonMessage,
  isDurableRuntimeEvent,
  MACHINE_SETTINGS_CAPABILITY,
} from '@podium/protocol/daemon'
import { loadConfig, resolveConnectBaseUrl, saveConfig, stateDir } from '@podium/runtime/config'
import { WORKSPACE_LINK_RETRY_MS, writeConnectivity } from '@podium/runtime/connectivity'
import { readDaemonHealth, writeDaemonHealth } from '@podium/runtime/daemon-health'
import { probeEndpoint } from '@podium/runtime/endpoint-probe'
import { followMove, LiveDirectoryRefusal, saysMoved } from '@podium/runtime/follow-move'
import { type LinkHeartbeat, startLinkHeartbeat } from '@podium/runtime/link-heartbeat'
import { machineLiveProofHeaders } from '@podium/runtime/live-proof'
import { readMachineState } from '@podium/runtime/local-machine'
import { loadSupervisorState } from '@podium/runtime/machine-supervisor'
import { requestParentHelloSignature } from '@podium/runtime/parent-control'
import { locateDelayMs, locateServer, proveServer } from '@podium/runtime/server-follow'
import {
  applyServerMoveToWorkspace,
  applyServerUrl,
  consumePairCode,
  fetchTargetAppUrl,
  wssFrom,
} from '@podium/runtime/setup'
import {
  acceptsUpdateKeyRotation,
  type UpdateKeyRotation,
  updateKeyFingerprint,
} from '@podium/runtime/update-key-trust'
import {
  dialsWithoutDirectory,
  LIVE_SERVER_TOO_OLD_RETRY_MS,
  LIVE_SPREAD_MAX_MS,
  type LiveAsk,
  type LiveDialEnd,
  LiveDialPolicy,
  type LiveResolution,
  type LiveUse,
  liveDialUrl,
  liveUpdateGrant,
  resolveLive,
  workspaceEndpoint,
} from '@podium/runtime/workspace-target'
import WebSocket, { type RawData } from 'ws'
import { deliveryCaps, settingsCaps } from './build-report'
import type { ChatHold } from './chat-hold'
import type { DaemonOptions, ReconnectTimers } from './daemon-options'
import { savePairingToken, savePinnedUpdatePubkey } from './identity'
import { createItemHold } from './item-hold'
import { plainRemoteServerWarning } from './link-warning'
import type { QueueDrainOutbox } from './queue-drain-outbox'
import type { DurableRuntimeEvent, RuntimeEventOutbox } from './runtime-event-outbox'
import { decideOnProtocolMismatch, decidePostUpdate } from './self-update'
import { probeWorkspaceRefusal, workspaceLinkState } from './workspace-link-state'

const log = createLogger('daemon:connection')

/**
 * WHAT ACTUALLY CLOSED THE SOCKET (POD-4261).
 *
 * `String(error)` on a WebSocket `ErrorEvent` yields the literal string
 * "[object ErrorEvent]" — it has no useful `toString`, and it is not an `Error`,
 * so an `instanceof Error` guard falls through to exactly that. Every one of the
 * 26 link losses during the contract-mode incident recorded that string and
 * nothing else, which is the reason the outage could not be read from the logs.
 *
 * The real reason lives in sibling fields: `message` on the event, and a nested
 * `error` carrying the `code` (ECONNREFUSED, EPIPE, ETIMEDOUT…). Read those
 * before falling back, and keep the fallback describing the SHAPE rather than
 * stringifying something that refuses to describe itself.
 */
export function describeSocketError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code
    return code ? `${error.message} (${code})` : error.message
  }
  if (typeof error === 'object' && error !== null) {
    const event = error as { type?: unknown; message?: unknown; error?: unknown }
    const nested = event.error
    const nestedDetail =
      nested instanceof Error
        ? `${nested.message}${(nested as NodeJS.ErrnoException).code ? ` (${(nested as NodeJS.ErrnoException).code})` : ''}`
        : undefined
    const parts = [
      typeof event.message === 'string' && event.message ? event.message : undefined,
      nestedDetail,
      typeof event.type === 'string' && event.type ? `type=${event.type}` : undefined,
    ].filter(Boolean)
    if (parts.length > 0) return parts.join(' — ')
    // Name the shape; "[object ErrorEvent]" is what this function exists to stop.
    return `unreadable socket error (${Object.prototype.toString.call(error)})`
  }
  return String(error)
}

const RECONNECT_MIN_MS = 500
const RECONNECT_MAX_MS = 5_000
/** This daemon's wire window, sent to the live directory (design section 9). */
const DAEMON_WIRE = { v: DAEMON_WIRE_VERSION, vmin: MIN_DAEMON_WIRE_VERSION } as const
const MACHINE_LIMIT_RECONNECT_MAX_MS = 60_000
/**
 * A LINK CLOSED FOR ITS BUDGET (4431, POD-8714): the server held its frames over the link's or its
 * workspace's rates for too long, or what it held was past a bound. Redialling at once would send
 * the same backlog again (every unconfirmed report) into the same budget, so the wait starts at
 * {@link WORKSPACE_RATE_LIMITED_RETRY_MS} and doubles to a minute with each such close, and starts
 * over only once a link stayed up {@link RATE_LIMITED_STEADY_MS}.
 */
const RATE_LIMITED_RECONNECT_MAX_MS = 60_000
const RATE_LIMITED_STEADY_MS = 120_000
/** The longest wait between two tries to follow a move this machine could not follow yet. */
const MOVE_REFUSED_RECONNECT_MAX_MS = 60_000
const SOCKET_OPEN_DEADLINE_MS = 10_000
const PEER_HELLO_ACK_DEADLINE_MS = 10_000
const QUEUE_DRAIN_RETRY_MS = 500
/*
 * RUNTIME EVENT RETRY ON A LIVE LINK. A link delivers frames in order, so an
 * event without an ack is either still queued at the server or met a server
 * failure. Resending the whole pending set every tick turned slow acks into a
 * storm: a server L ms behind received each event about L/500 times, fell
 * further behind, missed the handshake deadline and dropped the link. A tick
 * now resends only events that went a full interval without an ack, and each
 * resend doubles the interval up to the cap. A new link still replays everything.
 */
const RUNTIME_EVENT_RETRY_MIN_MS = 500
const RUNTIME_EVENT_RETRY_MAX_MS = 30_000
/** Drops in a row before the link is called flapping and logged above info. */
const FLAPPING_DROP_THRESHOLD = 3
/*
 * When the locator is asked again during one outage: `locateDelayMs` in
 * @podium/runtime/server-follow, shared with every client (POD-5921). The
 * daemon measures it in SCHEDULED BACKOFF, not wall clock: each reconnect tick
 * adds the delay it armed, and real time is at least that sum.
 */

/**
 * How long a protocol-mismatch `podium update` may run before it is killed.
 *
 * There was no bound at all before POD-2046. Generous on purpose: an updater
 * that downloads and swaps a build is legitimately slow, so this is a deadlock
 * breaker for a run that has plainly stopped making progress, not a deadline
 * anyone should hit.
 */
const UPDATE_RUN_TIMEOUT_MS = 10 * 60_000

export const REAL_RECONNECT_TIMERS: ReconnectTimers = {
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms)
    handle.unref?.()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export type DaemonConnectionState =
  | 'idle'
  | 'connecting'
  | 'awaiting-ack'
  | 'connected'
  | 'backoff'
  | 'suspended'
  | 'deleted'
  | 'unauthorized'
  | 'blocked'
  | 'closed'

interface SocketLike {
  readonly readyState: number
  send(data: string | Uint8Array): void
  close(): void
  terminate(): void
  /** Absent on an injected transport, which then runs without the machine's own heartbeat. */
  ping?(): void
  once(event: 'open' | 'close', listener: () => void): this
  on(event: 'ping' | 'pong', listener: () => void): this
  on(event: 'message', listener: (raw: RawData, isBinary?: boolean) => void): this
  on(event: 'close', listener: (code: number) => void): this
  on(event: 'error', listener: (error: unknown) => void): this
  on(
    event: 'unexpected-response',
    listener: (_req: unknown, res: import('node:http').IncomingMessage) => void,
  ): this
}

export interface DaemonConnectionDeps {
  readonly options: DaemonOptions
  readonly build: PeerBuild
  /** False when the sibling server hosts this parent's one update participant. */
  readonly reportUpdateIdentity?: boolean
  readonly machineId: MachineId
  readonly identity: { token?: string; updatePubkey?: string }
  readonly receiveApplicationFrame: (raw: RawData) => void
  readonly receiveBinaryInput?: (metadata: DaemonPtyInputMetadata, payload: Uint8Array) => void
  readonly sendApplicationFrame: (socket: SocketLike | undefined, msg: DaemonMessage) => boolean
  readonly queueDrainOutbox: QueueDrainOutbox
  readonly runtimeEventOutbox: RuntimeEventOutbox
  readonly bindingSessionIds?: () => Promise<readonly string[]>
  readonly onConnected: (
    legacyBindingOwners?: Readonly<Record<string, string>>,
    bindingConfirmations?: BindingConfirmations,
  ) => { convergedVersion?: string } | void
  readonly onTerminal: () => void | Promise<void>
  /**
   * An established link ended: the socket closed, the local attachment was
   * dropped, or the connection was closed. Once per link that reached
   * `connected`, before any reconnect; never for a dial that never connected.
   * Per-link daemon state (ADR 7 Amendment 2 D22: topic watches) is released
   * here, so nothing runs for the server while there is no server to hear it.
   */
  readonly onLinkLost?: () => void
  /**
   * THE TEXT THE OUTAGE TOOK (POD-9051). Fragments of text still being written
   * are live-only: the ones sent while no link was up are gone, and the viewer's
   * row stopped where the link did. Called on every new link right after the
   * runtime event outbox was replayed, so each fine-watched session sends a
   * snapshot of its open items behind the events that came before them.
   */
  readonly onRuntimeEventsReplayed?: () => void
  /** Messages of a chat that wait for older ones the server is missing (`chat-hold.ts`). */
  readonly chatHold?: Pick<ChatHold, 'linkUp' | 'linkDown' | 'keeps' | 'letGo'>
  /** Finished chat items started or stopped waiting for a newer server (`item-hold.ts`). */
  readonly onItemsHeld?: (holding: boolean) => void
  readonly openSocket?: (url: string) => SocketLike
  /**
   * Fetch for the Podium Connect locator read and the candidates' locate
   * proofs (POD-4533, POD-5921). Injected so tests never touch the network; production
   * uses the global fetch.
   */
  readonly locatorFetch?: typeof fetch
  /** Jitter source for service restarts and the locator schedule. */
  readonly random?: () => number
  readonly now?: () => number
  readonly restartAfterUpdate?: () => void
  /** This daemon holds settings (POD-7689): it offers `machine.settings.v1`. */
  readonly holdsSettings?: boolean
  /**
   * THE LIVE DIRECTORY (POD-9105, design section 6). When set, every `/daemon` dial asks it
   * first where the workspace is live and dials the answer's base with its connect token; no
   * base or token outlives one dial. It carries the machine's own proof. Absent: the link dials
   * the server URL itself, as the test doubles do.
   */
  readonly resolveLive?: (ask: LiveAsk) => Promise<LiveResolution>
  /**
   * Production: ask the server's own directory with this machine's proof (its key, signed by
   * the supervisor, or its bearer token). Ignored when `resolveLive` is given.
   */
  readonly liveDirectory?: boolean
}

export interface DaemonConnection {
  readonly state: DaemonConnectionState
  readonly serverUrl: string
  /**
   * The workspace this link serves now: the start's, or the hosted workspace a move to Podium
   * Cloud named at its endpoint commit (POD-9045). Every request the daemon makes beside the
   * link names this one, not the start's.
   */
  readonly workspaceId: string | undefined
  /**
   * The address of one other live dial of this machine (the desktop stream's attach,
   * POD-9105): asked of the directory now, for this one dial only.
   */
  liveEndpoint(path: string, use: LiveUse): Promise<string>
  start(): Promise<void>
  retryHandshake(): void
  sendOutput(batch: DaemonPtyOutputBatch): void
  /**
   * The live link accepted terminal.picture.v1 (POD-4912): the server takes
   * picture items and serves viewers from them. False while disconnected.
   */
  acceptsPictures(): boolean
  /** The live link accepted topics.v1 (ADR 7 Amendment 2). False while disconnected. */
  acceptsTopics(): boolean
  /** The live link accepted `chat-history.problem.v1` (POD-9195). False while disconnected. */
  acceptsChatHistoryProblems(): boolean
  /** The live link's server answers a sandbox's git calls (POD-9341). */
  acceptsGitCalls(): boolean
  /** The live link accepted `machine.settings.v1` (POD-7689). False while disconnected. */
  acceptsMachineSettings(): boolean
  /** The live link accepted machine.commands.v1 (POD-7688). False while disconnected. */
  acceptsMachineCommands(): boolean
  /** The live link accepted session.agent-state.v1 (POD-7682). False while disconnected. */
  acceptsAgentState(): boolean
  /** The live link accepted machine.sessions-held.v1 (POD-7684). False while disconnected. */
  acceptsSessionsHeld(): boolean
  /** The live link accepted machine.reports.v1 (POD-7725). False while disconnected. */
  acceptsMachineReports(): boolean
  send(msg: DaemonMessage): void
  quiesceEndpoint(transferId: string): void
  resumeEndpoint(transferId: string): void
  /** The URL committed to and not yet connected to; a resume then must not undo it. */
  committedEndpoint(): string | undefined
  prepareEndpointCommit(
    transferId: string,
    publicUrl: string,
    workspaceId?: string,
  ): Promise<string>
  activateEndpoint(transferId: string): void
  acknowledgeQueueDrainReport(reportId: string): void
  acknowledgeRuntimeEvent(deliveryId: string): void
  /** Send the messages the chat hold let go (`chat-hold.ts`). */
  sendReleasedEvents(): void
  close(): Promise<void>
}

type DaemonPtyDataBatch = Exclude<DaemonPtyOutputBatch, { type: 'ptyPicture' }>

const assertOutputBatch = (batch: DaemonPtyDataBatch): void => {
  if (
    !Number.isSafeInteger(batch.sourceFrames) ||
    batch.sourceFrames < 1 ||
    batch.sourceFrames > DAEMON_PTY_OUTPUT_MAX_SOURCE_FRAMES
  ) {
    throw new RangeError(
      `daemon PTY output batches require sourceFrames in 1..${DAEMON_PTY_OUTPUT_MAX_SOURCE_FRAMES}`,
    )
  }
}

const legacyOutputMessage = (
  batch: DaemonPtyDataBatch,
): Extract<DaemonMessage, { type: 'agentFrameBatch' }> => {
  return {
    type: 'agentFrameBatch',
    sessionId: batch.sessionId,
    frames: [
      Buffer.from(batch.bytes).toString('base64'),
      ...Array.from({ length: batch.sourceFrames - 1 }, () => ''),
    ],
  }
}

/** Normalize every ws RawData variant without changing any byte values. */
export function normalizeRawData(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw
  if (Array.isArray(raw)) return Buffer.concat(raw)
  return Buffer.from(raw)
}

/** Where the config points this daemon, or undefined when it joins no server. */
function configuredEndpoint():
  | { serverUrl: string; workspaceId?: string; pairCode?: string }
  | undefined {
  try {
    const { mode, serverUrl, workspaceId, pairCode } = loadConfig()
    return mode === 'daemon' && serverUrl ? { serverUrl, workspaceId, pairCode } : undefined
  } catch {
    return undefined
  }
}

/**
 * The daemon transport state machine. The shared protocol dialer owns handshake
 * ordering; this module owns the ONE process-to-server socket lifecycle, the
 * three machine credential choices, retry/backoff, and truthful connectivity.
 *
 * This is not SessionBinding under another name. SessionBinding durably owns
 * identity and launch entitlement for MANY sessions and survives a transport
 * outage unchanged. These states are ephemeral connectivity facts with no
 * SessionId and no binding transition API: a reconnect, auth denial, or backoff
 * must never spawn, reattach, adopt, retire, or otherwise mutate a binding.
 *
 * An `auth-failed` reply is UNAUTHORIZED, not unreachable: it is terminal and
 * never schedules reconnect backoff. Payload claims remain inert because the
 * dialer can only present them; the gateway strategy resolves the principal.
 */
export function createDaemonConnection(deps: DaemonConnectionDeps): DaemonConnection {
  const { options, identity } = deps
  const timers = options.reconnectTimers ?? REAL_RECONNECT_TIMERS
  const openSocket = deps.openSocket ?? ((url: string) => new WebSocket(url) as SocketLike)
  const priorHealth = readDaemonHealth(options.identityDir ?? stateDir())
  // Historical admission, not a live-connectivity claim: old versions already
  // retain lastHelloOkAt here across disconnects, before per-link evidence existed.
  const priorConnectivity = readMachineState(options.identityDir ?? stateDir())?.connectivity
  const workspaceLink = workspaceLinkState({
    dir: options.identityDir ?? stateDir(),
    serverUrl: options.serverUrl,
    workspaceId: options.workspaceId,
    previouslyAdmitted: [priorHealth, priorConnectivity].some(
      (previous) =>
        previous?.serverUrl === options.serverUrl &&
        typeof previous.lastHelloOkAt === 'string' &&
        Number.isFinite(Date.parse(previous.lastHelloOkAt)),
    ),
    now: deps.now,
  })
  // The workspace this daemon names: a server move to Podium Cloud switches it at its commit
  // (POD-9041). Everything that dials reads it here.
  let activeWorkspaceId = options.workspaceId
  let state: DaemonConnectionState = 'idle'
  let socket: SocketLike | undefined
  let reconnectTimer: unknown | undefined
  let socketGeneration = 0
  let openDeadline: { generation: number; handle: unknown } | undefined
  let acknowledgementDeadline: { generation: number; handle: unknown } | undefined
  let queueDrainRetryTimer: unknown | undefined
  let runtimeEventRetryTimer: unknown | undefined
  let releaseTimer: unknown | undefined
  let runtimeEventRetryMs = RUNTIME_EVENT_RETRY_MIN_MS
  /** Retry ticks fired on this link; each send records the tick it went out in. */
  let runtimeEventRetryTick = 0
  const runtimeEventSentAtTick = new Map<string, number>()
  let workspaceState: 'suspended' | 'deleted' | undefined
  let reconnectBackoffMs = RECONNECT_MIN_MS
  /** The directory ask in flight, by ticket; 0 when none. A newer ask or `close` drops it. */
  let resolving = 0
  let resolveTicket = 0
  /** Section 6's table for this link, the slot dialled now, and the slot the next ask avoids. */
  const livePolicy = new LiveDialPolicy()
  let liveSlot: string | undefined
  let avoidSlot: string | undefined
  /** The wait the table chose for the next attempt; spent by `scheduleReconnect`. */
  let liveWait: 'now' | 'spread' | undefined
  /** The wait after the last 4431 close; 0 before the first. */
  let rateLimitedBackoffMs = 0
  /** When the current link was established, for {@link RATE_LIMITED_STEADY_MS}. */
  let linkUpAt: number | undefined
  const clock = deps.now ?? Date.now
  /**
   * Consecutive drops with no successful connect in between (POD-4261).
   *
   * One drop is ordinary — a coordinator applying its own grant takes this link
   * down, which is why the line below is deliberately `info`. A machine that
   * drops REPEATEDLY is not ordinary, and at info it was invisible to any
   * health check filtering on warn or error: that is exactly how a daemon
   * flapping 26 times in 17 minutes was read as healthy.
   */
  let consecutiveDrops = 0
  let closing = false
  /** The current link reached `connected` and its loss has not been reported. */
  let linkEstablished = false
  const linkLost = (): void => {
    if (!linkEstablished) return
    linkEstablished = false
    try {
      deps.chatHold?.linkDown()
      deps.onLinkLost?.()
    } catch (err) {
      log.warn('link-loss cleanup failed', { err })
    }
  }
  let started = false
  /**
   * How many times the locator was consulted since the last successful
   * handshake (POD-4533); it also picks the next wait in the schedule. The
   * first drop of an outage asks at once — a server
   * transfer has already republished, so that answer is fresh. Reset on
   * `established`, so the NEXT outage asks at once again; a healthy link never
   * reaches `scheduleReconnect`, so it never resolves.
   */
  let locatorAsksThisOutage = 0
  /**
   * Backoff scheduled since the last ask in this outage (POD-4646). A rotating
   * tunnel's new url is published AFTER the drop, so one ask can be too early:
   * once this reaches `locatorNextAskMs` the next tick asks again. Not a poll —
   * it only advances while the link is down.
   */
  let locatorBackoffSinceAttemptMs = 0
  /** How much backoff the next ask waits for; see locateDelayMs. */
  let locatorNextAskMs = 0
  /** Backoff scheduled since this outage began; picks fast window or slow tail. */
  let locatorOutageMs = 0
  /** A resolution is still running; never stack a second on top of it. */
  let locatorInFlight = false
  let lastSocketError: string | undefined
  let convergedVersion: string | undefined
  let activeServerUrl = options.serverUrl
  /** This link dials the config's address, so it follows the config (see `followConfig`). */
  const dialsConfig = configuredEndpoint()?.serverUrl === options.serverUrl
  /** The last move was not followed: why (said once per reason), and the slower wait. */
  let moveRefusal: string | undefined
  let moveRefused = false
  let quiescedTransferId: string | undefined
  let endpointActivationPending = false
  let endpointTargetUrl: string | undefined
  /** The public URL the server asked this daemon to commit to, as the server spelled it. */
  let endpointCommittedPublicUrl: string | undefined
  const quiescedFrames: DaemonMessage[] = []
  let acceptedCaps = new Set<string>()
  const itemHold = createItemHold((holding) => deps.onItemsHeld?.(holding))
  const invalidSockets = new WeakSet<SocketLike>()
  let resolveStart!: () => void
  let rejectStart!: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => {
    resolveStart = resolve
    rejectStart = reject
  })

  const connectivityDir =
    options.machineToken || options.identityReadOnly
      ? undefined
      : (options.identityDir ?? stateDir())
  const report = (
    patch: Omit<Parameters<typeof writeConnectivity>[0], 'serverUrl'>,
    machinePresence = true,
  ): void => {
    const observation = {
      serverUrl: activeServerUrl,
      processId: process.pid,
      appVersion: deps.build.appVersion ?? 'dev',
      ...(convergedVersion ? { convergedVersion } : {}),
      ...patch,
    }
    // Read-only machine identity does not suppress this role's health witness.
    // Bootstrap-authenticated sibling daemons need the same production probe.
    try {
      writeDaemonHealth(observation, options.identityDir ?? stateDir())
    } catch (error) {
      log.warn('could not write daemon role health', { err: error })
    }
    if (!machinePresence || !connectivityDir) return
    try {
      writeConnectivity(observation, connectivityDir)
    } catch (error) {
      log.warn('could not write the connectivity status file', { err: error, connectivityDir })
    }
  }

  const credential = (): PeerCredential | null => {
    const supervisor = loadSupervisorState(options.identityDir ?? stateDir())
    if (supervisor.enrolledPublicKey) return { kind: 'machineKey', machineHint: deps.machineId }
    if (options.machineToken)
      return { kind: 'machineToken', token: options.machineToken, machineHint: deps.machineId }
    if (identity.token)
      return { kind: 'machineToken', token: identity.token, machineHint: deps.machineId }
    return null
  }
  /** The directory this link asks before every dial, if any (POD-9105). */
  const resolveLiveDial: ((ask: LiveAsk) => Promise<LiveResolution>) | undefined =
    deps.resolveLive ??
    (deps.liveDirectory
      ? (ask) =>
          resolveLive(ask, {
            headers: async () => {
              const selected = credential()
              if (!selected) throw new Error('daemon has no machine credential; pair it first')
              return machineLiveProofHeaders({
                machineId: deps.machineId,
                credential:
                  selected.kind === 'machineToken'
                    ? { kind: 'machineToken', token: selected.token }
                    : { kind: 'machineKey' },
                selector: ask.workspace ?? '',
                sign: (challenge) =>
                  requestParentHelloSignature(challenge, {
                    stateDir: options.identityDir ?? stateDir(),
                  }),
              })
            },
          })
      : undefined)
  const hellos = new WeakMap<ReturnType<typeof createHandshakeDialer>, PeerHello>()
  const challenged = new WeakSet<ReturnType<typeof createHandshakeDialer>>()
  const firstHello = (dialer: ReturnType<typeof createHandshakeDialer>): PeerHello => {
    const hello = dialer.hello()
    hellos.set(dialer, hello)
    return hello
  }
  const signChallenge = async (
    dialer: ReturnType<typeof createHandshakeDialer>,
    challenge: MachineChallenge,
  ): Promise<PeerHello> => {
    const hello = hellos.get(dialer)
    if (!hello || challenged.has(dialer)) throw new Error('unexpected machine key challenge')
    challenged.add(dialer)
    return answerChallenge(hello, challenge)
  }
  const answerChallenge = async (
    hello: PeerHello,
    challenge: MachineChallenge,
  ): Promise<PeerHello> => {
    if (hello.credential.kind !== 'machineKey' || challenge.machineId !== deps.machineId)
      throw new Error('unexpected machine key challenge')
    const signature = await requestParentHelloSignature(challenge, {
      stateDir: options.identityDir ?? stateDir(),
    })
    return {
      ...hello,
      credential: {
        ...hello.credential,
        proof: {
          nonce: challenge.nonce,
          installationId: challenge.installationId,
          connectionId: challenge.connectionId,
          signature,
        },
      },
    }
  }

  const clearOpenDeadline = (generation?: number): void => {
    if (!openDeadline || (generation !== undefined && openDeadline.generation !== generation))
      return
    timers.clearTimeout(openDeadline.handle)
    openDeadline = undefined
  }

  const clearAcknowledgementDeadline = (generation?: number): void => {
    if (
      !acknowledgementDeadline ||
      (generation !== undefined && acknowledgementDeadline.generation !== generation)
    )
      return
    timers.clearTimeout(acknowledgementDeadline.handle)
    acknowledgementDeadline = undefined
  }

  const clearHandshakeDeadlines = (generation?: number): void => {
    clearOpenDeadline(generation)
    clearAcknowledgementDeadline(generation)
  }

  const stopQueueDrainRetry = (): void => {
    if (queueDrainRetryTimer === undefined) return
    timers.clearTimeout(queueDrainRetryTimer)
    queueDrainRetryTimer = undefined
  }

  const stopRuntimeEventRetry = (): void => {
    if (runtimeEventRetryTimer === undefined) return
    timers.clearTimeout(runtimeEventRetryTimer)
    runtimeEventRetryTimer = undefined
  }

  /**
   * A PROVEN "NO" GOES ONLY TO A SERVER THAT READS IT (POD-4887). A server
   * built before these causes would tell the sender the message was never
   * typed; on its link the row goes as `unconfirmed`, the `unknown` it always
   * recorded for it. At every write, retained replays included: the outbox
   * keeps the real cause for the next link.
   */
  const forLink = (msg: DaemonMessage): DaemonMessage =>
    msg.type === 'runtimeEvent' &&
    msg.event.t === 'delivery' &&
    msg.event.outcome === 'failed' &&
    isNotInConversationCause(msg.event.cause) &&
    !acceptedCaps.has(CAP_DELIVERY_NOT_IN_CONVERSATION)
      ? { ...msg, event: { ...msg.event, cause: 'unconfirmed' } }
      : msg

  const sendConnected = (frame: DaemonMessage): boolean => {
    const msg = forLink(frame)
    return deps.sendApplicationFrame(socket, msg)
  }

  const scheduleQueueDrainRetry = (): void => {
    if (
      closing ||
      state !== 'connected' ||
      queueDrainRetryTimer !== undefined ||
      deps.queueDrainOutbox.pending().length === 0
    ) {
      return
    }
    queueDrainRetryTimer = timers.setTimeout(() => {
      queueDrainRetryTimer = undefined
      replayQueueDrainReports()
    }, QUEUE_DRAIN_RETRY_MS)
  }

  const replayQueueDrainReports = (): void => {
    if (state !== 'connected') return
    for (const report of deps.queueDrainOutbox.pending()) sendConnected(report)
    scheduleQueueDrainRetry()
  }

  const scheduleRuntimeEventRetry = (): void => {
    if (
      closing ||
      state !== 'connected' ||
      runtimeEventRetryTimer !== undefined ||
      // The count, not pending(): since POD-7687 pending() reads the backlog from the database.
      deps.runtimeEventOutbox.pendingCount <= itemHold.count
    )
      return
    runtimeEventRetryTimer = timers.setTimeout(() => {
      runtimeEventRetryTimer = undefined
      resendOverdueRuntimeEvents()
    }, runtimeEventRetryMs)
  }

  /** False when the event did not go out: this link cannot carry it. */
  const sendRuntimeEvent = (event: DurableRuntimeEvent): boolean => {
    if (
      event.event.t === 'metadata' &&
      event.event.change.kind === 'context-observation' &&
      !acceptedCaps.has(CAP_CONTEXT_OBSERVATION_V1)
    ) {
      deps.runtimeEventOutbox.acknowledge(event.deliveryId)
      return false
    }
    if (itemHold.keeps(event) || deps.chatHold?.keeps(event)) return false
    sendConnected(event)
    runtimeEventSentAtTick.set(event.deliveryId, runtimeEventRetryTick)
    return true
  }

  /** A new link: nothing sent on the old one is in flight, so replay it all. */
  const replayRuntimeEvents = (): void => {
    if (state !== 'connected') return
    runtimeEventSentAtTick.clear()
    runtimeEventRetryMs = RUNTIME_EVENT_RETRY_MIN_MS
    for (const event of deps.runtimeEventOutbox.pending()) sendRuntimeEvent(event)
    scheduleRuntimeEventRetry()
  }

  /** Messages of a chat may go that waited (`chat-hold.ts`): send what never went out. */
  const sendReleased = (): void => {
    if (state !== 'connected' || releaseTimer !== undefined) return
    // Several sessions are released together after an update: one read of the outbox for all.
    releaseTimer = timers.setTimeout(() => {
      releaseTimer = undefined
      if (state !== 'connected') return
      deps.chatHold?.letGo()
      for (const event of deps.runtimeEventOutbox.pending())
        if (!runtimeEventSentAtTick.has(event.deliveryId)) sendRuntimeEvent(event)
      scheduleRuntimeEventRetry()
    }, 0)
  }

  /** A retry tick: resend only events sent before the previous tick. */
  const resendOverdueRuntimeEvents = (): void => {
    if (state !== 'connected') return
    runtimeEventRetryTick += 1
    let resent = false
    for (const event of deps.runtimeEventOutbox.pending()) {
      const sentAt = runtimeEventSentAtTick.get(event.deliveryId)
      if (sentAt !== undefined && sentAt >= runtimeEventRetryTick - 1) continue
      if (sendRuntimeEvent(event)) resent = true
    }
    if (resent) {
      runtimeEventRetryMs = Math.min(runtimeEventRetryMs * 2, RUNTIME_EVENT_RETRY_MAX_MS)
    }
    scheduleRuntimeEventRetry()
  }

  /**
   * THE LOCATOR RESCUE (POD-4533): find the server again through Podium
   * Connect, then dial the answer instead of the dead URL. Asked at once when
   * an outage begins, and again on the `locateDelayMs` schedule while it
   * lasts (POD-4646, POD-3274).
   *
   * Triggered from `scheduleReconnect` only — a failed dial on startup, or a
   * dropped link — never on a timer and never while healthy. A box paired
   * before it learned its installation identity has nothing to verify a
   * candidate against, so it skips the whole thing and backs off exactly as
   * before. The write goes through `applyServerUrl`, the same path
   * `podium set-server` uses, so there is exactly one way this box re-points.
   */
  const attemptLocatorResolution = async (): Promise<void> => {
    if (closing || state === 'unauthorized' || state === 'blocked') return
    let installationId: string | undefined
    let installationPublicKey: string | undefined
    let connectBaseUrl: string
    let proofVerified: boolean
    try {
      const config = loadConfig()
      installationId = config.installationId
      installationPublicKey = config.installationPublicKey
      connectBaseUrl = resolveConnectBaseUrl(config, process.env)
      proofVerified = config.connect?.locateProofVerified === true
    } catch {
      return
    }
    if (!installationId || !installationPublicKey) return
    const fetchImpl = deps.locatorFetch ?? fetch
    const askedFrom = activeServerUrl
    let resolved: string | undefined
    try {
      // A candidate is adopted only once it proves it holds the installation
      // key (POD-5921). Until this box has seen its own server answer that
      // proof once, a server too old to know the route may still pass on its
      // `/version` (spec §6) — the one legacy path, removed a release later.
      resolved = await locateServer({
        identity: { installationId, installationPublicKey },
        currentOrigin: activeServerUrl,
        connectBaseUrl,
        fetch: fetchImpl,
        legacyVersionCheck: !proofVerified,
        // Every address tried and refused is named, with why (POD-3274). Before,
        // a refused candidate left no line at all, and a 60 s DNS-cache stall
        // could only be read out of the code.
        report: (event) => {
          if (event.kind === 'rejected') {
            log.warn('locator candidate rejected; keeping the configured server URL', {
              candidate: event.url,
              reason: event.reason,
              serverUrl: activeServerUrl,
            })
          } else if (event.kind === 'no-record') {
            log.warn('locator gave no record for this installation', { connectBaseUrl })
          } else if (event.kind === 'no-new-address') {
            log.info('locator still names the current server URL', { serverUrl: activeServerUrl })
          }
        },
      })
    } catch {
      return
    }
    if (!resolved || closing) return
    // The UI origin belongs to the new deployment, same as a manual re-point.
    const uiUrl = await fetchTargetAppUrl(resolved).catch(() => undefined)
    // This link found another address meanwhile (a move it followed, POD-9199): that one stands.
    if (closing || workspaceState || activeServerUrl !== askedFrom) return
    let applied: { serverUrl: string }
    try {
      // No identity argument: same installation, new address — preserve it.
      applied = applyServerUrl(resolved, uiUrl)
    } catch (error) {
      log.warn('could not adopt the resolved server URL', { err: error })
      return
    }
    if (applied.serverUrl === activeServerUrl) return
    activeServerUrl = applied.serverUrl
    log.info('daemon adopted the resolved server URL', { serverUrl: applied.serverUrl })
    const plain = plainRemoteServerWarning(applied.serverUrl)
    if (plain !== undefined) log.warn(plain, { serverUrl: applied.serverUrl })
    if (reconnectTimer !== undefined) {
      timers.clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
    reconnectBackoffMs = RECONNECT_MIN_MS
    // An answer about the old address is not one about the new.
    resolving = 0
    avoidSlot = undefined
    report({ state: 'connecting' })
    connectSocket()
  }

  /**
   * THE END OF THE LEGACY CHECK (POD-5921, spec §6). Once per established
   * link, until it has happened once: ask the server this box is connected to
   * for the locate proof. The first proof that verifies is recorded as
   * `connect.locateProofVerified`, and from then on a Connect candidate must
   * prove itself — `/version` alone no longer moves this box. Talking to the
   * current server only; Connect is not asked.
   */
  const confirmLocateProof = (): void => {
    if (closing) return
    let installationId: string | undefined
    let installationPublicKey: string | undefined
    try {
      const config = loadConfig()
      if (config.connect?.locateProofVerified === true) return
      installationId = config.installationId
      installationPublicKey = config.installationPublicKey
    } catch {
      return
    }
    if (!installationId || !installationPublicKey) return
    const probed = activeServerUrl
    void proveServer({
      origin: probed,
      identity: { installationId, installationPublicKey },
      fetch: deps.locatorFetch ?? fetch,
    })
      .then((proof) => {
        if (!proof.ok) {
          log.info('server answered no locate proof yet; the legacy check stays on', {
            serverUrl: probed,
            reason: proof.reason,
          })
          return
        }
        const latest = loadConfig()
        if (latest.connect?.locateProofVerified === true) return
        saveConfig({ ...latest, connect: { ...latest.connect, locateProofVerified: true } })
        log.info('server proved its installation key; Connect candidates must now prove it too', {
          serverUrl: probed,
        })
      })
      .catch((error) => {
        log.warn('could not record the verified locate proof', { err: error })
      })
  }

  /**
   * `armedDelayMs` is the backoff `scheduleReconnect` just armed. It counts
   * toward the NEXT ask, never this one: it has not elapsed yet.
   */
  const maybeResolveLocator = (armedDelayMs: number): void => {
    const due = locatorAsksThisOutage === 0 || locatorBackoffSinceAttemptMs >= locatorNextAskMs
    if (due && !locatorInFlight) {
      locatorAsksThisOutage += 1
      locatorNextAskMs = locateDelayMs(locatorAsksThisOutage, locatorOutageMs, deps.random)
      locatorBackoffSinceAttemptMs = 0
      locatorInFlight = true
      void attemptLocatorResolution()
        .catch((error) => {
          log.warn('locator resolution failed; keeping the configured server URL', { err: error })
        })
        .finally(() => {
          locatorInFlight = false
        })
    }
    locatorBackoffSinceAttemptMs += armedDelayMs
    locatorOutageMs += armedDelayMs
  }

  /** The last close's reason text, for the drop line (who refused, and why). */
  let lastCloseReason: string | undefined
  const scheduleReconnect = (code?: number): void => {
    if (closing || reconnectTimer !== undefined || state === 'unauthorized' || state === 'blocked')
      return
    if (code === WORKSPACE_DELETED_CLOSE.code || workspaceLink.deleted) {
      workspaceLink.delete()
      workspaceState = state = 'deleted'
      for (const outbox of [deps.queueDrainOutbox, deps.runtimeEventOutbox]) {
        try {
          outbox.discard()
        } catch (error) {
          log.error('could not discard deleted workspace outbox', { err: error })
        }
      }
      quiescedFrames.length = 0
      log.info('This workspace was deleted.', { code })
      report({ state })
      resolveStart()
      return
    }
    // Suspension keeps the link and its outboxes until a handshake succeeds.
    if (code === WORKSPACE_SUSPENDED_CLOSE.code || workspaceState === 'suspended') {
      if (!workspaceState)
        log.info('This workspace is suspended.', { code, retryBackoffMs: WORKSPACE_LINK_RETRY_MS })
      workspaceState = state = 'suspended'
      report({ state, retryBackoffMs: WORKSPACE_LINK_RETRY_MS })
      reconnectTimer = timers.setTimeout(() => {
        reconnectTimer = undefined
        connectSocket()
      }, WORKSPACE_LINK_RETRY_MS)
      resolveStart()
      return
    }
    const from = state
    state = 'backoff'
    const moved =
      code === WORKSPACE_MOVED_CLOSE.code || code === WORKSPACE_HELD_ELSEWHERE_CLOSE.code
    const restarting = code === SERVICE_RESTART_CLOSE.code
    const planned = moved || restarting
    const machineLimit = code === WORKSPACE_MACHINE_LIMIT_CLOSE.code
    const rateLimited = code === WORKSPACE_RATE_LIMITED_CLOSE.code
    if (rateLimited) {
      const steady = linkUpAt !== undefined && clock() - linkUpAt >= RATE_LIMITED_STEADY_MS
      rateLimitedBackoffMs =
        rateLimitedBackoffMs === 0 || steady
          ? WORKSPACE_RATE_LIMITED_RETRY_MS
          : Math.min(rateLimitedBackoffMs * 2, RATE_LIMITED_RECONNECT_MAX_MS)
    }
    linkUpAt = undefined
    const unfollowed = moveRefused
    moveRefused = false
    const maxBackoffMs = machineLimit
      ? MACHINE_LIMIT_RECONNECT_MAX_MS
      : unfollowed
        ? MOVE_REFUSED_RECONNECT_MAX_MS
        : RECONNECT_MAX_MS
    const jitterWindow = restarting ? SERVICE_RESTART_REDIAL_MAX_MS : RECONNECT_MIN_MS
    const tableWait = liveWait
    liveWait = undefined
    const ordinary = rateLimited ? rateLimitedBackoffMs : Math.min(reconnectBackoffMs, maxBackoffMs)
    const delay =
      tableWait === 'now'
        ? 0
        : tableWait === 'spread'
          ? Math.floor((deps.random ?? Math.random)() * LIVE_SPREAD_MAX_MS)
          : // With the directory, a 4504 past its two at-once redials and a 4503
            // `workspace_loading` take the ordinary backoff (section 6).
            planned && !resolveLiveDial
            ? Math.floor((deps.random ?? Math.random)() * jitterWindow)
            : planned && !restarting
              ? Math.min(reconnectBackoffMs, maxBackoffMs)
              : planned
                ? Math.floor((deps.random ?? Math.random)() * jitterWindow)
                : ordinary
    /**
     * THE LINK GOING AWAY, AND COMING BACK (POD-3224, question 13).
     *
     * A coordinator applying its own grant takes this link down, so the shape of
     * the outage is how a machine tells "the server restarted for the update I
     * am part of" from "the network broke". The status FILE has always carried
     * the current state; nothing carried the transitions, so afterwards there
     * was no way to say when the link dropped, how long the backoff had grown,
     * or how many attempts it took to come back.
     *
     * `info` and bounded: one line per drop, one per return. A daemon that stays
     * connected writes none.
     */
    if (!planned && !machineLimit && !rateLimited && !unfollowed) consecutiveDrops += 1
    // Escalate on repetition, not on the first drop: keeps a healthy daemon
    // silent and an unhealthy one visible above an info filter.
    const flapping = consecutiveDrops >= FLAPPING_DROP_THRESHOLD
    const line = flapping ? log.warn : log.info
    if (restarting) log.info('service restarting, reconnecting', { code, retryBackoffMs: delay })
    else if (moved) log.info('workspace moved; reconnecting', { code, retryBackoffMs: delay })
    else if (machineLimit)
      log.warn('the server refused this machine: the workspace has too many machines connected', {
        code,
        retryBackoffMs: delay,
      })
    else if (rateLimited)
      log.warn('the server closed this link: it sent more than its workspace may', {
        code,
        retryBackoffMs: delay,
      })
    else if (!unfollowed)
      line(
        flapping
          ? 'daemon link flapping; repeated drops without a stable connection'
          : 'daemon link lost; backing off before reconnecting',
        {
          from,
          // The close code says who ended the link and why (1009 too large, 4431 rate, 1006 no
          // close frame); without it a server-side refusal reads as a network drop.
          ...(code === undefined ? {} : { code }),
          ...(lastCloseReason ? { reason: lastCloseReason } : {}),
          retryBackoffMs: delay,
          consecutiveDrops,
          ...(lastSocketError ? { lastError: lastSocketError } : {}),
        },
      )
    report({
      state: 'disconnected',
      retryBackoffMs: delay,
      ...(lastSocketError ? { lastError: lastSocketError } : {}),
    })
    reconnectTimer = timers.setTimeout(() => {
      reconnectTimer = undefined
      connectSocket()
    }, delay)
    // An at-once or spread redial of the table leaves the ordinary backoff where it was.
    if (tableWait === undefined)
      reconnectBackoffMs = planned ? RECONNECT_MIN_MS : Math.min(delay * 2, maxBackoffMs)
    // After the backoff is armed, so a rescue that finds nothing changes
    // nothing: the timer above still dials the configured URL on schedule.
    if (!planned && !machineLimit && !rateLimited) maybeResolveLocator(delay)
  }

  const terminal = (
    kind: 'unauthorized' | 'blocked',
    type: string,
    reason: string,
    active?: SocketLike,
  ): void => {
    state = kind
    closing = true
    linkLost()
    const guidance =
      kind === 'unauthorized'
        ? 'Pairing will not be retried. On the server, open Machines → Add machine, create a new one-use code, then pair this machine with that new code.'
        : 'Not reconnecting; update the daemon or repair its configuration.'
    log.error('the server rejected this daemon', { rejection: type, reason, kind, guidance })
    report(
      kind === 'unauthorized'
        ? { state: 'unauthorized', authorizationReason: `${type}: ${reason}` }
        : { state: 'blocked', blockedReason: `${type}: ${reason}` },
    )
    void deps.onTerminal()
    rejectStart(new Error(`daemon handshake rejected: ${reason}`))
    active?.close()
    options.onBlocked?.({ type, reason })
  }

  const persistPairing = (issuedToken: string, updatePubkey: string | undefined): void => {
    identity.token = issuedToken
    if (updatePubkey === undefined) delete identity.updatePubkey
    else identity.updatePubkey = updatePubkey
    if (!options.identityReadOnly)
      savePairingToken(
        issuedToken,
        updatePubkey,
        options.identityDir ? { dir: options.identityDir } : {},
      )
    if (!options.pairCode) return
    try {
      consumePairCode(options.pairCode)
    } catch (error) {
      log.warn('could not clear the consumed pair code', { err: error })
    }
  }

  const persistBootstrapPin = (updatePubkey: string): void => {
    identity.updatePubkey = updatePubkey
    if (!options.identityReadOnly)
      savePinnedUpdatePubkey(updatePubkey, options.identityDir ? { dir: options.identityDir } : {})
  }

  const established = (
    issuedToken?: string,
    updatePubkey?: string,
    updateKeyRotations?: readonly UpdateKeyRotation[],
    active?: SocketLike,
    caps: readonly string[] = [],
    legacyBindingOwners?: Readonly<Record<string, string>>,
    bindingConfirmations?: BindingConfirmations,
    serverWire: number = DAEMON_WIRE_VERSION,
  ): void => {
    const rotation =
      !issuedToken &&
      updatePubkey !== undefined &&
      identity.updatePubkey !== undefined &&
      updatePubkey !== identity.updatePubkey
        ? { from: identity.updatePubkey, to: updatePubkey }
        : undefined
    if (
      rotation &&
      !acceptsUpdateKeyRotation(rotation.from, rotation.to, updateKeyRotations ?? [])
    ) {
      terminal(
        'blocked',
        'server-update-key',
        'the publisher update key was replaced after this machine enrolled, and no valid ' +
          'old-key-signed rotation reaches it. The existing pin was kept. After verifying ' +
          updateKeyFingerprint(rotation.to) +
          ' out of band with the publisher, recover on this machine with: ' +
          'podium update-key trust ' +
          rotation.to,
        active,
      )
      return
    }
    // Admission and the update-key pin must both be valid before publishing
    // startup migrations or credentials. A losing ownership claim dispatches
    // no application work and leaves the winner's identity intact.
    try {
      options.onAdmitted?.()
    } catch (error) {
      terminal('blocked', 'instance-identity', String(error), active)
      return
    }
    if (issuedToken) {
      persistPairing(issuedToken, updatePubkey)
    } else if (updatePubkey !== undefined && updatePubkey !== identity.updatePubkey) {
      persistBootstrapPin(updatePubkey)
      if (rotation) {
        log.info('accepted signed server update-key rotation', {
          fingerprint: updateKeyFingerprint(updatePubkey),
        })
      }
    }
    const from = state
    workspaceState = undefined
    workspaceLink.admitted()
    state = 'connected'
    linkEstablished = true
    linkUpAt = clock()
    acceptedCaps = new Set(caps)
    itemHold.linked(serverWire)
    // Only a server that knows the older-chats list can be asked where a chat stands. One from
    // before it (0.4.0, updated after its machines) would never answer: nothing waits for it.
    if (acceptedCaps.has(CAP_CHAT_HISTORY_PROBLEM_V1)) deps.chatHold?.linkUp()
    const recoveredAfterMs =
      reconnectBackoffMs === RECONNECT_MIN_MS ? undefined : reconnectBackoffMs
    // READ BEFORE THEY ARE CLEARED. Both of these describe the outage that just
    // ended, and clearing them first is how the field that names the cause ends
    // up permanently absent from the line that exists to report it.
    const recoveredFrom = lastSocketError
    const droppedBefore = consecutiveDrops
    consecutiveDrops = 0
    // The outage is over: the next one resolves afresh. While this link stays
    // up `scheduleReconnect` never runs, so no resolution happens either.
    locatorAsksThisOutage = 0
    locatorBackoffSinceAttemptMs = 0
    locatorNextAskMs = 0
    locatorOutageMs = 0
    reconnectBackoffMs = RECONNECT_MIN_MS
    lastSocketError = undefined
    livePolicy.established()
    log.info('daemon link established', {
      from,
      // The backoff this attempt had grown to. Absent on a first connection —
      // which is itself the distinction between "came back" and "just started".
      ...(recoveredAfterMs !== undefined ? { afterBackoffMs: recoveredAfterMs } : {}),
      ...(recoveredFrom ? { recoveredFrom } : {}),
      ...(droppedBefore > 1 ? { droppedBefore } : {}),
    })
    const boot = deps.onConnected(legacyBindingOwners, bindingConfirmations) ?? {}
    convergedVersion = boot.convergedVersion ?? convergedVersion
    report({
      state: 'connected',
      lastHelloOkAt: new Date().toISOString(),
    })
    confirmLocateProof()
    if (quiescedTransferId && endpointTargetUrl === activeServerUrl) {
      quiescedTransferId = undefined
      endpointTargetUrl = undefined
      endpointCommittedPublicUrl = undefined
      for (const frame of quiescedFrames.splice(0)) sendConnected(frame)
    }
    replayQueueDrainReports()
    replayRuntimeEvents()
    deps.onRuntimeEventsReplayed?.()
    resolveStart()
  }

  const handleProtocolMismatch = (
    active: SocketLike,
    source: 'handshake-rejection' | 'http-426',
  ): void => {
    const installed = !!process.env.PODIUM_HOME || /(?:^|[\\/])podium$/.test(process.execPath)
    // A configured server is the authority for this daemon. A wire mismatch is
    // therefore a signal to wait for a granted convergence, not permission to
    // race the server with a self-update.
    const { action } = decideOnProtocolMismatch({
      installed,
      source,
      attached: Boolean(options.serverUrl),
      parentManaged: process.env.PODIUM_UNDER_PARENT === '1',
    })
    if (action === 'backoff') {
      log.error('protocol mismatch — update the daemon to match the server', { source })
      active.close()
      return
    }
    log.error('protocol mismatch — running `podium update`', { source })
    // LAUNCHED, NOT AWAITED (POD-2046). This runs on the daemon's only thread,
    // which also carries PTY output, the server link and hook ingest. The
    // `spawnSync` this replaces froze all of them for as long as the updater
    // ran — and unlike git delivery it had NO timeout at all, so a `podium
    // update` that never returned wedged the daemon permanently with no alarm.
    // The verdict is reached in the continuation instead; this function stays
    // void, and so do both of its callers.
    const child = spawn(process.execPath, ['update'], {
      stdio: 'inherit',
      env: { ...process.env, PODIUM_LEGACY_AUTO_UPDATE: '1' },
    })
    // The bound the sync version never had. Killed with SIGKILL because an
    // updater wedged badly enough to reach this point cannot be trusted to
    // honour a polite signal.
    const giveUp = setTimeout(() => child.kill('SIGKILL'), UPDATE_RUN_TIMEOUT_MS)
    ;(giveUp as { unref?: () => void }).unref?.()
    // `error` and `close` can BOTH fire — a spawn failure emits error and then
    // closes — and settling twice would restart the daemon on a run that had
    // already been reported as blocked.
    let settled = false
    const settle = (status: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(giveUp)
      if (decidePostUpdate(status) === 'restart') {
        ;(deps.restartAfterUpdate ?? (() => process.exit(0)))()
        return
      }
      terminal(
        'blocked',
        'protocol-mismatch',
        `no newer build available (podium update exit ${status}) — manual update required`,
        active,
      )
    }
    child.once('error', () => settle(null))
    child.once('close', (code) => settle(code))
  }

  const closeForInvalidBinary = (
    active: SocketLike | undefined,
    reason: 'unnegotiated' | 'malformed',
    error: unknown,
  ): void => {
    const detail = describeSocketError(error)
    acceptedCaps.clear()
    lastSocketError = detail
    log.warn('closing daemon connection for invalid binary PTY input', {
      reason,
      err: error,
    })
    if (active) {
      invalidSockets.add(active)
      if (socket === active) state = 'closed'
      active.close()
      return
    }
    state = 'closed'
    linkLost()
  }
  const receiveReply = (
    dialer: ReturnType<typeof createHandshakeDialer>,
    raw: RawData,
    active: SocketLike | undefined,
    isBinary = false,
  ): void => {
    if (closing) return
    if (isBinary) {
      if (dialer.state !== 'established' || !acceptedCaps.has(CAP_TERMINAL_INPUT_BINARY_V1)) {
        closeForInvalidBinary(
          active,
          'unnegotiated',
          new Error('binary PTY input arrived before capability negotiation'),
        )
        return
      }
      let decoded: { metadata: DaemonPtyInputMetadata; payload: Uint8Array }
      try {
        decoded = decodeBinaryEnvelope(normalizeRawData(raw), DaemonPtyInputMetadata)
      } catch (error) {
        closeForInvalidBinary(active, 'malformed', error)
        return
      }
      deps.receiveBinaryInput?.(decoded.metadata, decoded.payload)
      return
    }
    let decoded: unknown
    try {
      decoded = JSON.parse(normalizeRawData(raw).toString())
    } catch {
      decoded = undefined
    }
    const challenge = MachineChallenge.safeParse(decoded)
    if (challenge.success && active) {
      void signChallenge(dialer, challenge.data)
        .then((hello) => {
          if (!closing && socket === active && state === 'awaiting-ack')
            active.send(JSON.stringify(hello))
        })
        .catch((error) => {
          lastSocketError = describeSocketError(error)
          active.terminate()
        })
      return
    }
    const step = dialer.receive(normalizeRawData(raw).toString())
    if (step.action === 'deliver') {
      deps.receiveApplicationFrame(Buffer.from(step.raw))
      return
    }
    if (step.action === 'established') {
      established(
        step.issuedToken,
        step.updatePubkey,
        step.updateKeyRotations,
        active,
        step.caps.accepted,
        step.legacyBindingOwners,
        step.bindingConfirmations,
        step.agreedVersion,
      )
      return
    }
    if (step.action === 'protocol-error') {
      terminal('blocked', 'handshake-protocol', step.error, active)
      return
    }
    const rejection: PeerHelloRejected = step.reply
    if (rejection.reason === 'unsupported-version') {
      if (active) handleProtocolMismatch(active, 'handshake-rejection')
      else terminal('blocked', 'protocol-mismatch', rejection.message ?? rejection.reason)
      return
    }
    terminal(
      rejection.reason === 'auth-failed' ? 'unauthorized' : 'blocked',
      'peerHelloRejected',
      rejection.message ?? rejection.reason,
      active,
    )
  }

  const makeDialer = (bindingSessionIds?: readonly string[]) => {
    const selected = credential()
    if (!selected) throw new Error('daemon has no machine credential; pair it first')
    const reportUpdateIdentity = deps.reportUpdateIdentity !== false
    return createHandshakeDialer({
      peerRole: 'machine',
      support: { wire: DAEMON_WIRE_VERSION, min: MIN_DAEMON_WIRE_VERSION },
      ...(bindingSessionIds === undefined ? {} : { bindingSessionIds }),
      credential: selected,
      caps: [
        CAP_CONTEXT_OBSERVATION_V1,
        ...deliveryCaps(deps.build).filter(
          (cap) => reportUpdateIdentity || cap !== 'update.delivery.feed',
        ),
        CAP_TERMINAL_OUTPUT_BINARY_V1,
        CAP_TERMINAL_PICTURE_V1,
        CAP_TERMINAL_INPUT_BINARY_V1,
        // POD-3239: this daemon reports the grid it applied after every resize
        // it dispatches, which is what licenses the server to stop writing the
        // session's geometry from the request side. Offered from the commit that
        // makes it true, so the advertisement is never ahead of the behaviour.
        CAP_DAEMON_GEOMETRY_APPLIED,
        CAP_CREDENTIAL_IDENTITY_GUARD,
        // Credential management §8: this daemon keeps a session's credential
        // from `access` in memory and applies it at every process start.
        CAP_SESSION_ACCESS,
        // POD-4886: this daemon reports `accepted` for a held row. Offered so
        // a server that reads it can say so; sent only once it has.
        CAP_DELIVERY_ACCEPTED,
        // POD-4887: this daemon reports a proven "not delivered" cause. Sent
        // only once the server accepts it; otherwise as `unconfirmed`.
        CAP_DELIVERY_NOT_IN_CONVERSATION,
        // ADR 7 Amendment 2 (POD-5800): this daemon samples host metrics only on
        // demand (topicWatch) and publishes them as topicPublish.
        CAP_TOPICS_V1,
        CAP_CHECKOUT_CHANGED_V1,
        CAP_MACHINE_PROCESSES_V1,
        // POD-7503: root-addressed file and repo-op requests are checked against
        // their repository on disk; the server sends them only when accepted.
        CAP_REPO_ROOT_CHECK,
        // POD-7689: this daemon stores the server's settings and reports what it acted on.
        ...settingsCaps(deps.holdsSettings === true),
        // POD-7688: this daemon stores, runs and reports machine commands; it sends the
        // machine-command frames only once the server accepts this.
        CAP_MACHINE_COMMANDS_V1,
        // POD-7682: this daemon owns each session's agent state and reports the whole value;
        // it sends those reports only once the server accepts this.
        CAP_SESSION_AGENT_STATE_V1,
        // POD-7684: this daemon holds its sessions, picks them up again after its own restart,
        // answers the server's list request and reports a session's end durably.
        CAP_MACHINE_SESSIONS_HELD_V1,
        // POD-7725: every report this daemon makes (agent state, checkpoints, session ends,
        // machine command reports) travels as a machine report; none goes out before the
        // server accepts this.
        CAP_MACHINE_REPORTS_V1,
        // POD-8022: this daemon answers machine queries; the server sends them only once it
        // accepted this, and refuses a query to a link without it as `machine-too-old`.
        CAP_MACHINE_QUERIES_V1,
        // POD-9195: this daemon says why a session's history keeps failing to come up; sent only
        // once the server accepts it.
        CAP_CHAT_HISTORY_PROBLEM_V1,
        // POD-9341: in a cloud sandbox this daemon asks the server for git logins; on a member's
        // own machine it answers for the member's sandboxes.
        CAP_GIT_CREDENTIAL_V1,
      ],
      ...(reportUpdateIdentity ? { build: deps.build } : {}),
      claims: {
        machineId: deps.machineId,
        hostname: hostname(),
        ...(options.name ? { name: options.name } : {}),
      },
    })
  }

  function connectSocket(): void {
    if (closing || workspaceState === 'deleted' || reconnectTimer !== undefined) return
    if (resolving !== 0 || socket !== undefined) return
    followConfig()
    acceptedCaps.clear()
    state = 'connecting'
    report({ state: 'connecting' })
    const endpoint = workspaceEndpoint(activeServerUrl, '/daemon', activeWorkspaceId)
    const resolve = resolveLiveDial
    if (!resolve) {
      openLink(endpoint, undefined)
      return
    }
    // RESOLVE BEFORE EVERY DIAL (POD-9105 section 6).
    const ticket = ++resolveTicket
    resolving = ticket
    const avoid = avoidSlot
    avoidSlot = undefined
    const asked: Promise<LiveResolution> = (async () =>
      resolve({
        serverUrl: activeServerUrl,
        use: 'daemon',
        ...(activeWorkspaceId ? { workspace: activeWorkspaceId } : {}),
        ...(avoid ? { avoid } : {}),
        wire: DAEMON_WIRE,
      }))().catch((error: unknown) => ({
      ok: false as const,
      refusal: 'unavailable' as const,
      error: describeSocketError(error),
    }))
    void asked.then((answer) => {
      if (resolving !== ticket) return
      resolving = 0
      if (closing || workspaceState === 'deleted' || socket !== undefined) return
      if (answer.ok) openLink(liveDialUrl(endpoint, answer.target), answer.target.slot)
      else if (dialsWithoutDirectory(answer, activeWorkspaceId)) {
        log.info('the server is older than this daemon: linking without the live directory', {
          serverUrl: activeServerUrl,
        })
        openLink(endpoint, undefined)
      } else directoryRefused(answer)
    })
  }

  /** The server this link and everything beside it dial from now on; the config names it already. */
  function switchServer(serverUrl: string, workspaceId: string | undefined, publicUrl: string) {
    // A move to a machine names no workspace and keeps the one this daemon names.
    if (workspaceId) activeWorkspaceId = workspaceId
    activeServerUrl = serverUrl
    // Frames held for a move go out at the first hello of the new server.
    if (!quiescedTransferId) return
    endpointTargetUrl = serverUrl
    endpointCommittedPublicUrl = publicUrl
  }

  /**
   * THE OTHER LINK OF THIS MACHINE MAY HAVE FOLLOWED A MOVE FIRST (POD-9199). The supervisor reads
   * the config before every dial; so does this link, when its address came from there. An address
   * written with a pair code belongs to a new pairing, which starts with the daemon's restart.
   */
  function followConfig(): void {
    if (!dialsConfig) return
    const configured = configuredEndpoint()
    if (!configured || configured.pairCode || configured.serverUrl === activeServerUrl) return
    log.info('the configured server address changed; dialing it', {
      from: activeServerUrl,
      serverUrl: configured.serverUrl,
    })
    switchServer(configured.serverUrl, configured.workspaceId, configured.serverUrl)
    avoidSlot = undefined
  }

  /** The old address says the server moved (POD-9199): follow it, or stay and say why. */
  async function moveNamed(answer: Extract<LiveResolution, { ok: false }>): Promise<void> {
    const ticket = ++resolveTicket
    resolving = ticket
    const from = activeServerUrl
    const wanted = () => resolving === ticket && !closing && socket === undefined
    const outcome = await followMove(answer, {
      from,
      pinnedKey: identity.updatePubkey,
      probe: probeAuthenticatedEndpointOnce,
      wanted,
    }).catch((error: unknown) => ({
      kind: 'refused' as const,
      reason: `the new address could not be written: ${describeSocketError(error)}`,
      movedTo: undefined,
      grant: undefined,
    }))
    if (outcome.kind === 'unwanted' || resolving !== ticket) return
    resolving = 0
    if (outcome.kind === 'refused') {
      if (moveRefusal !== outcome.reason)
        log.warn('the old address says the server moved; staying on the old address', {
          reason: outcome.reason,
          serverUrl: from,
          ...(outcome.movedTo ? { movedTo: outcome.movedTo } : {}),
          byHand: 'podium set-server <join token from the new server>',
        })
      moveRefusal = outcome.reason
      moveRefused = true
      lastSocketError = `the server moved, but ${outcome.reason}`
      if (outcome.grant) updateGranted(outcome.grant)
      scheduleReconnect()
      return
    }
    moveRefusal = undefined
    reconnectBackoffMs = RECONNECT_MIN_MS
    switchServer(outcome.serverUrl, outcome.workspaceId, outcome.serverUrl)
    log.info('followed the server to its new address', { from, serverUrl: outcome.serverUrl })
    connectSocket()
  }

  /** The directory carried the grant a live link would have sent: it goes to the host as that. */
  function updateGranted(grant: UpdateGrantMessage): void {
    log.info('the live directory sent an update grant', {
      grantId: grant.grantId,
      targetVersion: grant.target.version,
    })
    deps.receiveApplicationFrame(Buffer.from(JSON.stringify(grant)) as RawData)
  }

  /** The directory gave no address: the workspace's state, or a backoff like a failed dial. */
  function directoryRefused(answer: Extract<LiveResolution, { ok: false }>): void {
    liveSlot = undefined
    if (saysMoved(answer)) {
      void moveNamed(answer)
      return
    }
    lastSocketError = `live directory: ${answer.refusal}${
      answer.status === undefined ? '' : ` (HTTP ${answer.status})`
    }${answer.error ? ` ${answer.error}` : ''}`
    lastCloseReason = undefined
    if (answer.retryAfterMs !== undefined)
      reconnectBackoffMs = Math.max(reconnectBackoffMs, answer.retryAfterMs)
    if (answer.refusal === 'update-required') {
      // DESIGN SECTION 9: below the server's wire floor no live link opens, so the directory
      // carries the update grant the link would have sent. It goes to the host as that frame.
      const grant = liveUpdateGrant(answer)
      if (grant) updateGranted(grant)
      else
        log.error('protocol mismatch — update the daemon to match the server', {
          source: 'live-directory',
        })
      scheduleReconnect()
      return
    }
    if (answer.refusal === 'server-too-old') {
      // No live directory on a hosted server: it is older than this daemon. No plain dial
      // (`dialsWithoutDirectory`); ask again every minute, so the link comes up once it is updated.
      lastSocketError = `the server is older than this machine${
        answer.status === undefined ? '' : ` (HTTP ${answer.status})`
      }`
      if (closing || reconnectTimer !== undefined) return
      if (state === 'unauthorized' || state === 'blocked') return
      state = 'backoff'
      log.error('the server is older than this daemon: update the server to connect', {
        serverUrl: activeServerUrl,
        ...(answer.status === undefined ? {} : { status: answer.status }),
        retryBackoffMs: LIVE_SERVER_TOO_OLD_RETRY_MS,
      })
      report({
        state: 'disconnected',
        retryBackoffMs: LIVE_SERVER_TOO_OLD_RETRY_MS,
        lastError: lastSocketError,
      })
      reconnectTimer = timers.setTimeout(() => {
        reconnectTimer = undefined
        connectSocket()
      }, LIVE_SERVER_TOO_OLD_RETRY_MS)
      return
    }
    if (answer.refusal === 'deleted') scheduleReconnect(WORKSPACE_DELETED_CLOSE.code)
    else if (answer.refusal === 'suspended') scheduleReconnect(WORKSPACE_SUSPENDED_CLOSE.code)
    else if (workspaceLink.answered(answer.refusal === 'not-found'))
      scheduleReconnect(WORKSPACE_DELETED_CLOSE.code)
    else scheduleReconnect()
  }

  /** Open one `/daemon` socket at `url`; `slot` is the directory's slot for it, when asked. */
  function openLink(url: string, slot: string | undefined): void {
    liveSlot = slot
    const active = openSocket(url)
    const generation = ++socketGeneration
    socket = active
    const isCurrent = (): boolean =>
      !closing && socket === active && socketGeneration === generation
    let dialer: ReturnType<typeof createHandshakeDialer> | undefined
    let opened = false
    let heartbeat: LinkHeartbeat | undefined
    openDeadline = {
      generation,
      handle: timers.setTimeout(() => {
        if (openDeadline?.generation !== generation) return
        openDeadline = undefined
        if (!isCurrent() || state !== 'connecting') return
        lastSocketError = `WebSocket open timed out after ${SOCKET_OPEN_DEADLINE_MS}ms`
        active.terminate()
      }, SOCKET_OPEN_DEADLINE_MS),
    }
    active.once('open', async () => {
      if (!isCurrent()) return
      opened = true
      clearOpenDeadline(generation)
      if (active.ping) {
        const beat = startLinkHeartbeat({
          timers,
          ping: () => active.ping?.(),
          onSilent: () => {
            if (isCurrent()) {
              lastSocketError = 'the server stopped answering pings'
              log.warn('the server stopped answering on this link; linking again')
            }
            active.terminate()
          },
        })
        heartbeat = beat
        active.on('ping', beat.heard)
        active.on('pong', beat.heard)
      }
      if (invalidSockets.has(active)) return
      let bindingSessionIds: readonly string[] | undefined
      try {
        bindingSessionIds = deps.bindingSessionIds ? await deps.bindingSessionIds() : undefined
      } catch (error) {
        lastSocketError = describeSocketError(error)
        active.terminate()
        return
      }
      try {
        dialer = makeDialer(bindingSessionIds)
        if (!isCurrent()) return
        state = 'awaiting-ack'
        report({ state: 'awaiting-ack' })
        acknowledgementDeadline = {
          generation,
          handle: timers.setTimeout(() => {
            if (acknowledgementDeadline?.generation !== generation) return
            acknowledgementDeadline = undefined
            if (!isCurrent() || state !== 'awaiting-ack') return
            lastSocketError = `peerHello acknowledgement timed out after ${PEER_HELLO_ACK_DEADLINE_MS}ms`
            active.terminate()
          }, PEER_HELLO_ACK_DEADLINE_MS),
        }
        active.send(JSON.stringify(firstHello(dialer)))
      } catch (error) {
        clearAcknowledgementDeadline(generation)
        lastSocketError = describeSocketError(error)
        active.terminate()
      }
    })
    active.on('message', (raw, isBinary) => {
      heartbeat?.heard()
      if (!isCurrent() || invalidSockets.has(active)) return
      if (!dialer && isBinary) {
        closeForInvalidBinary(
          active,
          'unnegotiated',
          new Error('binary PTY input arrived before the daemon handshake'),
        )
        return
      }
      if (!dialer) {
        terminal('blocked', 'handshake-protocol', 'reply-before-hello', active)
        return
      }
      receiveReply(dialer, raw, active, isBinary === true)
      if (state !== 'awaiting-ack') clearAcknowledgementDeadline(generation)
    })
    // Bun's built-in socket receives the authenticated close after machine
    // proof. Node ws and injected SocketLike transports also expose HTTP refusals.
    let refusalCode: number | undefined
    let notFound = false
    /** The refused upgrade's status and JSON `error`, for section 6's table. */
    let refusedStatus: number | undefined
    let refusedError: string | undefined
    if (deps.openSocket || !process.versions.bun) {
      active.on('unexpected-response', (_req, response) => {
        if (!isCurrent()) return
        if (invalidSockets.has(active)) return
        refusedStatus = response.statusCode
        if (response.statusCode === 426) handleProtocolMismatch(active, 'http-426')
        else if (
          response.statusCode === 403 ||
          response.statusCode === 410 ||
          response.statusCode === 404 ||
          response.statusCode === 401 ||
          response.statusCode === 503
        ) {
          let body = ''
          response.setEncoding('utf8')
          response.on('data', (chunk: string) => {
            if (body.length < 65536) body += chunk
          })
          response.on('error', () => {
            if (isCurrent()) active.terminate()
          })
          response.on('end', () => {
            if (!isCurrent()) return
            try {
              const error = JSON.parse(body)?.error
              if (typeof error === 'string') refusedError = error
              if (response.statusCode === 403 && error === WORKSPACE_SUSPENDED_CLOSE.reason)
                refusalCode = WORKSPACE_SUSPENDED_CLOSE.code
              if (response.statusCode === 410 && error === WORKSPACE_DELETED_CLOSE.reason)
                refusalCode = WORKSPACE_DELETED_CLOSE.code
              notFound = response.statusCode === 404 && error === 'workspace_not_found'
            } catch {
              // An unrelated HTTP error keeps normal transport backoff.
            }
            active.terminate()
          })
        } else if (resolveLiveDial) {
          // Any other refusal (a 502 from the front) ends this attempt now, not at the open
          // deadline: the table resolves again with `avoid`.
          active.terminate()
        }
      })
    }
    active.on('error', (error) => {
      if (!isCurrent()) return
      lastSocketError = describeSocketError(error)
    })
    active.on('close', async (code: number, reason?: unknown) => {
      heartbeat?.stop()
      if (socket !== active || socketGeneration !== generation) return
      lastCloseReason = reason === undefined ? undefined : String(reason).slice(0, 120) || undefined
      socket = undefined
      acceptedCaps.clear()
      clearHandshakeDeadlines(generation)
      stopQueueDrainRetry()
      stopRuntimeEventRetry()
      linkLost()
      if (closing) return
      if (
        !opened &&
        !deps.openSocket &&
        process.versions.bun &&
        activeWorkspaceId &&
        code !== WORKSPACE_DELETED_CLOSE.code &&
        code !== WORKSPACE_SUSPENDED_CLOSE.code
      ) {
        const refusal = await probeWorkspaceRefusal(url)
        if (closing || socketGeneration !== generation) return
        notFound = refusal === 'not-found'
        if (refusal === 'deleted') refusalCode = WORKSPACE_DELETED_CLOSE.code
      }
      if (workspaceLink.answered(notFound)) refusalCode = WORKSPACE_DELETED_CLOSE.code
      if (resolveLiveDial) {
        const end: LiveDialEnd = {
          opened,
          ...(code ? { code } : {}),
          ...(lastCloseReason ? { reason: lastCloseReason } : {}),
          ...(refusedStatus === undefined ? {} : { status: refusedStatus }),
          ...(refusedError ? { error: refusedError } : {}),
        }
        const plan = livePolicy.ended(end, liveSlot)
        avoidSlot = plan.avoid
        liveWait = plan.wait === 'backoff' ? undefined : plan.wait
      }
      if (endpointActivationPending) {
        endpointActivationPending = false
        reconnectBackoffMs = RECONNECT_MIN_MS
        connectSocket()
      } else {
        scheduleReconnect(refusalCode ?? code)
      }
    })
  }

  /** The address of one live dial to `serverUrl`: through the directory when there is one. */
  const liveUrlAt = async (
    serverUrl: string,
    path: string,
    use: LiveUse,
    workspaceId?: string,
  ): Promise<string> => {
    const endpoint = workspaceEndpoint(serverUrl, path, workspaceId)
    if (!resolveLiveDial) return endpoint
    const answer = await resolveLiveDial({
      serverUrl,
      use,
      ...(workspaceId ? { workspace: workspaceId } : {}),
      wire: DAEMON_WIRE,
    })
    if (!answer.ok && dialsWithoutDirectory(answer, workspaceId)) return endpoint
    if (!answer.ok) throw new LiveDirectoryRefusal(new URL(serverUrl).origin, answer)
    return liveDialUrl(endpoint, answer.target)
  }

  const probeAuthenticatedEndpointOnce = async (
    publicUrl: string,
    workspaceId?: string,
  ): Promise<void> => {
    const url = await liveUrlAt(
      wssFrom(publicUrl),
      '/daemon',
      'daemon',
      workspaceId ?? activeWorkspaceId,
    )
    return probeEndpoint({
      dialer: makeDialer,
      answer: answerChallenge,
      connect: (on) => {
        const candidate = openSocket(url)
        candidate.once('open', on.open)
        candidate.on('message', (raw) => on.message(raw.toString()))
        candidate.on('unexpected-response', (_request, response) =>
          on.failed(
            new Error(
              `promoted server rejected the daemon upgrade with HTTP ${
                response.statusCode ?? 'unknown'
              }`,
            ),
          ),
        )
        candidate.on('error', (error) => on.failed(new Error(describeSocketError(error))))
        candidate.on('close', () =>
          on.failed(new Error('promoted server closed the authentication probe')),
        )
        return candidate
      },
    })
  }

  const probeAuthenticatedEndpoint = async (
    publicUrl: string,
    workspaceId?: string,
  ): Promise<void> => {
    const deadline = Date.now() + 15_000
    let lastError = new Error('promoted server was not ready')
    while (Date.now() < deadline) {
      try {
        await probeAuthenticatedEndpointOnce(publicUrl, workspaceId)
        return
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error))
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 250))
    }
    throw lastError
  }

  return {
    get state() {
      return state
    },
    get serverUrl() {
      return activeServerUrl
    },
    get workspaceId() {
      return activeWorkspaceId
    },
    liveEndpoint(path, use) {
      return liveUrlAt(activeServerUrl, path, use, activeWorkspaceId)
    },
    start() {
      if (!started) {
        started = true
        if (workspaceLink.deleted) {
          scheduleReconnect(WORKSPACE_DELETED_CLOSE.code)
          return ready
        }
        // Preserve the daemon entrypoint's availability semantics: an offline
        // server does not block boot; the state machine keeps retrying.
        const grace = setTimeout(resolveStart, 10_000)
        grace.unref?.()
        connectSocket()
      }
      return ready
    },
    acceptsPictures() {
      return state === 'connected' && acceptedCaps.has(CAP_TERMINAL_PICTURE_V1)
    },
    acceptsTopics() {
      return state === 'connected' && acceptedCaps.has(CAP_TOPICS_V1)
    },
    acceptsChatHistoryProblems() {
      return state === 'connected' && acceptedCaps.has(CAP_CHAT_HISTORY_PROBLEM_V1)
    },
    acceptsGitCalls() {
      return state === 'connected' && acceptedCaps.has(CAP_GIT_CREDENTIAL_V1)
    },
    acceptsMachineSettings() {
      return state === 'connected' && acceptedCaps.has(MACHINE_SETTINGS_CAPABILITY)
    },
    acceptsMachineCommands() {
      return state === 'connected' && acceptedCaps.has(CAP_MACHINE_COMMANDS_V1)
    },
    acceptsAgentState() {
      return state === 'connected' && acceptedCaps.has(CAP_SESSION_AGENT_STATE_V1)
    },
    acceptsSessionsHeld() {
      return state === 'connected' && acceptedCaps.has(CAP_MACHINE_SESSIONS_HELD_V1)
    },
    acceptsMachineReports() {
      return state === 'connected' && acceptedCaps.has(CAP_MACHINE_REPORTS_V1)
    },
    sendOutput(batch) {
      if (socket && invalidSockets.has(socket)) return
      if (state !== 'connected') return
      if (batch.type === 'ptyPicture') {
        // An older server never receives a picture item (N8): it would fail the
        // binary frame and terminate the link. The capability is only accepted
        // together with binary output (E8), so a socket link can carry it.
        if (!acceptedCaps.has(CAP_TERMINAL_PICTURE_V1)) return
        if (!socket) return
        try {
          const picture = encodeBinaryEnvelope(
            {
              v: 1,
              type: 'ptyPicture',
              sessionId: batch.sessionId,
              reason: batch.reason,
              cols: batch.cols,
              rows: batch.rows,
            },
            batch.bytes,
          )
          // The server bounds a binary daemon frame; name a large picture when it goes.
          if (picture.byteLength > 1024 * 1024)
            log.warn('sending a large terminal picture', {
              sessionId: batch.sessionId,
              bytes: picture.byteLength,
            })
          socket.send(picture)
        } catch (error) {
          lastSocketError = describeSocketError(error)
        }
        return
      }
      assertOutputBatch(batch)
      if (socket && acceptedCaps.has(CAP_TERMINAL_OUTPUT_BINARY_V1)) {
        try {
          socket.send(
            encodeBinaryEnvelope(
              {
                v: 1,
                type: 'ptyOutput',
                sessionId: batch.sessionId,
                sourceFrames: batch.sourceFrames,
              },
              batch.bytes,
            ),
          )
        } catch (error) {
          lastSocketError = describeSocketError(error)
        }
        return
      }
      const message = legacyOutputMessage(batch)
      deps.sendApplicationFrame(socket, message)
    },
    retryHandshake() {
      if (closing || state !== 'connected') return
      socket?.close()
    },
    send(msg) {
      if (workspaceState === 'deleted') return
      if (
        state === 'connected' &&
        msg.type === 'runtimeEvent' &&
        msg.event.t === 'metadata' &&
        msg.event.change.kind === 'context-observation' &&
        !acceptedCaps.has(CAP_CONTEXT_OBSERVATION_V1)
      ) {
        if (msg.deliveryId) deps.runtimeEventOutbox.acknowledge(msg.deliveryId)
        return
      }
      // AN `accepted` A SERVER CANNOT READ IS NOT SENT (POD-4886): it would
      // refuse the whole frame. Such a server hears nothing for the hold, as
      // before; the settlement that follows reaches it as ever. Live-only, so
      // nothing is retained to replay into a link that cannot read it.
      if (
        msg.type === 'runtimeEvent' &&
        msg.event.t === 'delivery' &&
        msg.event.outcome === 'accepted' &&
        (state !== 'connected' || !acceptedCaps.has(CAP_DELIVERY_ACCEPTED))
      ) {
        return
      }
      if (state === 'connected' && itemHold.drops(msg)) return
      const isQueueDrainReport = msg.type === 'runtimeQueueDrainAbandoned'
      // Preserve explicitly retained frames from older outboxes even when their
      // kind is now live-only. New live observations have no delivery id.
      const isRetainedRuntimeEvent =
        msg.type === 'runtimeEvent' &&
        (msg.deliveryId !== undefined || isDurableRuntimeEvent(msg.event))
      if (isQueueDrainReport) {
        if (!msg.reportId) {
          throw new Error('runtimeQueueDrainAbandoned requires reportId before daemon send')
        }
        deps.queueDrainOutbox.enqueue({ ...msg, reportId: msg.reportId })
      }
      if (isRetainedRuntimeEvent) {
        if (!msg.deliveryId) throw new Error('runtimeEvent requires deliveryId before daemon send')
        deps.runtimeEventOutbox.enqueue({ ...msg, deliveryId: msg.deliveryId })
      }
      if (quiescedTransferId && msg.type !== 'serverEndpointResult') {
        // Live runtime observations are replaceable; do not accumulate them
        // during a handoff. Retained events replay from their outbox.
        if (!isQueueDrainReport && msg.type !== 'runtimeEvent') quiescedFrames.push(msg)
        return
      }
      if (socket && invalidSockets.has(socket)) return
      if (state !== 'connected') return
      if (msg.type === 'runtimeEvent' && isRetainedRuntimeEvent && msg.deliveryId) {
        sendRuntimeEvent({ ...msg, deliveryId: msg.deliveryId })
        scheduleRuntimeEventRetry()
      } else sendConnected(msg)
      if (isQueueDrainReport) scheduleQueueDrainRetry()
    },
    quiesceEndpoint(transferId) {
      // A final snapshot may replace the target stage (and therefore transfer id)
      // while this same move remains quiesced. Re-key the hold without flushing it.
      quiescedTransferId = transferId
    },
    resumeEndpoint(_transferId) {
      // A failed final restage can leave this daemon holding the preceding stage id.
      // The command arrives on the authenticated old-authority socket, so resuming
      // that authority must release whichever stage of this move currently owns it.
      // Never once committed (POD-8122): the new URL is written; the link to the old
      // server is about to close, and releasing the hold would send to a retired server.
      if (!quiescedTransferId || endpointTargetUrl) return
      quiescedTransferId = undefined
      if (state === 'connected') for (const frame of quiescedFrames.splice(0)) sendConnected(frame)
    },
    committedEndpoint() {
      return endpointTargetUrl ? endpointCommittedPublicUrl : undefined
    },
    async prepareEndpointCommit(transferId, publicUrl, workspaceId) {
      if (quiescedTransferId !== transferId)
        throw new Error('endpoint commit does not own this daemon quiesce')
      await probeAuthenticatedEndpoint(publicUrl, workspaceId)
      // A resume that came while the new server was probed wins: nothing is written.
      if (quiescedTransferId !== transferId)
        throw new Error('endpoint commit was resumed before it was written')
      // A move to Podium Cloud names the hosted workspace; a move to a machine keeps it.
      const applied = workspaceId
        ? applyServerMoveToWorkspace(publicUrl, workspaceId)
        : applyServerUrl(publicUrl)
      switchServer(applied.serverUrl, workspaceId, publicUrl)
      return applied.serverUrl
    },
    activateEndpoint(transferId) {
      if (quiescedTransferId !== transferId) return
      endpointActivationPending = true
      const active = socket
      if (active) active.close()
      else {
        endpointActivationPending = false
        resolving = 0
        avoidSlot = undefined
        connectSocket()
      }
    },
    acknowledgeQueueDrainReport(reportId) {
      deps.queueDrainOutbox.acknowledge(reportId)
      if (deps.queueDrainOutbox.pending().length === 0) stopQueueDrainRetry()
    },
    sendReleasedEvents: sendReleased,
    acknowledgeRuntimeEvent(deliveryId) {
      deps.runtimeEventOutbox.acknowledge(deliveryId)
      runtimeEventSentAtTick.delete(deliveryId)
      if (deps.runtimeEventOutbox.pendingCount <= itemHold.count) {
        stopRuntimeEventRetry()
        runtimeEventRetryMs = RUNTIME_EVENT_RETRY_MIN_MS
      }
    },
    async close() {
      closing = true
      state = 'closed'
      report({ state: 'disconnected' }, false)
      stopQueueDrainRetry()
      stopRuntimeEventRetry()
      if (reconnectTimer !== undefined) {
        timers.clearTimeout(reconnectTimer)
        reconnectTimer = undefined
      }
      clearHandshakeDeadlines()
      linkLost()
      const active = socket
      acceptedCaps.clear()
      socket = undefined
      if (!active || active.readyState === WebSocket.CLOSED) return
      await new Promise<void>((resolve) => {
        active.once('close', resolve)
        active.close()
      })
    },
  }
}
