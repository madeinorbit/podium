import { machinePathBasename } from '@podium/model'
import { contextCapabilityFor } from '../../../registry.js'
import { RuntimeContextRelay } from '../../context-relay.js'
import {
  createRuntimeEventStream,
  DriverRefusalError,
  headlessAskAndAwait,
} from '../../contract.js'
import type { CausalEnvelope } from '../../events.js'
/**
 * THE HEADLESS RUNTIME DRIVER (POD-4392).
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS IS
 * ---------------------------------------------------------------------------
 *
 * Superagent and shipwright turns are one-shot harness invocations. This
 * module puts them behind the Agent Runtime contract — one `RuntimeDriver`
 * (`id: 'headless'`, per harness) whose `send()` runs one headless turn — so
 * those turns dispatch through the driver-contract WS relay
 * (`runtimeSendRequest` and friends, with the POD-4386 per-turn fields).
 *
 * EVERY TURN RUNS UNDER PODIUM-HOST (POD-4614). A turn is started through the
 * session layer's process owner (`./turn.ts`), under the session's durable
 * label, exactly as every engine is; nothing here spawns. Moved from
 * apps/daemon/src/runtime/headless-driver.ts, which adapted the legacy port
 * (`control/headless.ts`, `headless-drivers.ts`, `durable-headless.ts`) — all
 * three are gone. The daemon supplies the ports below and nothing else.
 *
 * ---------------------------------------------------------------------------
 * WHERE THE TRUTH LIVES (READ THIS BEFORE ADDING A FIELD)
 * ---------------------------------------------------------------------------
 *
 * - Turn OUTCOME truth is the harness transcript tail (bound via the host's
 *   `bindHeadlessSession`), read through `transcript.history`. This driver never
 *   emits `complete` transcript items: synthesizing a second item for text the
 *   tail will also deliver is the duplicate every merge rule exists to prevent.
 *   Live preview travels as turn-scoped `partial` fragments (replaced, never
 *   appended, by the history items on completion) plus turn started/completed /
 *   failed events.
 * - Turn RESULT durability is the turn's podium-host ring, not a journal
 *   here. This driver adds no journal of its own: replay, mismatch refusal,
 *   ack discipline and the original deadline all come out of
 *   `runHostedHeadlessTurn` / `acknowledgeHostedTurn` (./turn.ts).
 * - Turn IDENTITY (`turnId` + `requestDigest` + `accountId`) rides `TurnInput`
 *   (`id`, `requestDigest`, `accountId`, all required) exactly as the WS relay
 *   delivers it (`handlers.ts` maps the frame's `turnId` onto `TurnInput.id`).
 *   The digest is recomputed here over the turn-carried facts with
 *   `canonicalHeadlessContractFacts` and refused on mismatch BEFORE dispatch —
 *   never a rerun.
 *
 * ---------------------------------------------------------------------------
 * KNOWN GAPS (FILED, NOT HIDDEN)
 * ---------------------------------------------------------------------------
 *
 * ESTABLISHMENT. There is no dedicated WS create/resume/adopt verb for
 * headless sessions: they are established the same way every other
 * contract session is — `spawn`/`reattach` carrying
 * `requestedDriverId: 'headless'`, resolved to this driver by explicit
 * preference (no manifest `select()` ever returns it) and created via
 * `runtime.create`/`resume`/`adopt` on the host-minted session id. The
 * legacy `headlessTurnRequest` frame is refused (the daemon's control
 * registry says so); only `headlessTurnAck` still rides a legacy frame, into
 * `acknowledge` below.
 * - Per-turn `contextPrompt`, `systemPrompt` and `timeoutMs` ride `TurnInput`
 *   (and the WS relay) since the caller-migration lane landed them.
 * - A `supervised` claude-code turn (POD-6858: its asks must reach someone)
 *   runs through the stream-json conversation with its permission callback
 *   wired to contract PendingInteractions (open/answer/close). Other
 *   harnesses have no permission channel to route: a supervised turn there
 *   runs on its posture section's terms, which report what it cannot do. A
 *   structured turn runs under podium-host like every other, but a live
 *   conversation cannot be rejoined by the next daemon generation, so it has
 *   no cross-restart replay (the adopting generation fails it loudly).
 * - `export()` ships the harness-native transcript file (the same locator the
 *   terminal driver's `export()` and the handoff package use) for harnesses
 *   that declare one, and refuses `unsupported` for those that do not.
 */

import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createLogger } from '@podium/logger'
import {
  type AccountId,
  type AgentKind,
  type AgentRuntimeState,
  asAccountId,
  asSessionId,
  type HarnessAgent,
  type Inventory,
  type ResumeRef,
  type SessionId,
} from '@podium/model'
import {
  DEFAULT_SESSION_POSTURE,
  type HeadlessTurnEvent,
  type ObservationProvenance,
  PermissionAnswer,
  type SessionPosture,
} from '@podium/protocol'
import type {
  DaemonMessage,
  RuntimeHistoryPage,
  RuntimeHistoryRange,
} from '@podium/protocol/daemon'
import { isRuntimeFineEvent } from '@podium/protocol/daemon'
import type { AgentStateEvent } from '../../../agent-state/types.js'
import type { HarnessContext } from '../../../harness-context-types.js'
import type { ResolvedHarnessInventory } from '../../../inventory/build-inventory.js'
import type { LaunchPosture } from '../../../launch-terms.js'
import type { HarnessObserveInput } from '../../../manifest.js'
import { declaredValue, supported, unsupported } from '../../../manifest.js'
import { reduceAgentState } from '../../../observer.js'
import { harnessAdapterFor } from '../../../registry.js'
import { decideConfigure, noWhitespaceCheck } from '../../configure.js'
import { configureFieldsForDriver } from '../../configure-catalog.js'
import {
  type AgentSessionHandle,
  type AttachEndpoint,
  type AttachmentStageResult,
  type AttachmentStager,
  type ConfigureRequest,
  canonicalHeadlessContractFacts,
  type DeliveryCancelResult,
  type DriverCapabilities,
  type DriverProcedureOverrides,
  type EventStreamStart,
  type InteractionAnswerOutcome,
  type PendingInteraction,
  type Refusal,
  type RuntimeDriver,
  type RuntimeEvent,
  type RuntimeEventBody,
  type SendOptions,
  type SessionArchive,
  type SessionBinding,
  type SessionHealth,
  type SessionLease,
  type SessionSnapshot,
  type SessionSpec,
  sessionPostureOf,
  type TurnDelivery,
  type TurnInput,
  type TurnReceipt,
  textWithAttachmentPaths,
  type UsageSnapshot,
} from '../../contract.js'
import { claudeSdkHarnessKind } from '../claude-sdk/session.js'
import type { EngineProcessOwner } from '../engine-supervision.js'
import type { SessionDriverSlots } from '../session-slots.js'
import { driverLocalCursor, stampRuntimeEvent } from '../terminal/envelope.js'
import {
  installTerminalInstrumentation,
  instrumentationSupportsDriver,
} from '../terminal/instrumentation.js'
import { HeadlessTurnFailure } from '../turn-error.js'
import { headlessInstallation } from './invocation.js'
import {
  acknowledgeHostedTurn,
  type HostedTurnDeadline,
  type HostedTurnDeps,
  type HostedTurnInput,
  rearmHostedTurnDeadline,
  runHostedHeadlessTurn,
} from './turn.js'
import type {
  HeadlessEmit,
  HeadlessTurnHandle,
  HeadlessTurnSpec,
  HostedTurnIdentity,
} from './types.js'

const log = createLogger('harness:headless-driver')

export const HEADLESS_DRIVER_ID = 'headless' as const

/** How many events one headless session's replay buffer retains. Sized for a
 *  reconnect, not for history — history is the harness transcript. */
export const HEADLESS_EVENT_LOG_LIMIT = 512

function refuse(reason: Refusal['reason'], detail?: string): Refusal {
  return detail === undefined ? { reason } : { reason, detail }
}

// ---------------------------------------------------------------------------
// Host — everything this driver needs from the daemon, named explicitly
// ---------------------------------------------------------------------------

/** Session facts the transcript-history read needs. */
export interface HeadlessHistorySession {
  sessionId: SessionId
  agentKind: AgentKind
  cwd: string
  resume?: ResumeRef
}

export interface HeadlessDriverHost {
  /** Existing ingest listener, not another server. Only explicitly declared
   * session instrumentation uses these invocation-scoped capabilities. */
  instrumentation?: {
    settingsDir: string
    endpointFor(sessionId: SessionId, callbackId: string): string
    listen(
      sessionId: SessionId,
      callbackId: string,
      receive: (payload: unknown) => void,
    ): () => void
  }
  /** New invocation after persisted adoption: resolve once from its dispatch
   * snapshot. This is never called to label a surviving writer. */
  turnHarnessContext?(input: {
    sessionId: SessionId
    agent: HarnessAgent
    snapshot: ResolvedHarnessInventory
  }): HarnessContext
  /** Outbound daemon frames. The driver's only path to the server. */
  send(msg: DaemonMessage): void
  /** This generation's harness inventory (executables, command environment). */
  snapshot(): Promise<ResolvedHarnessInventory>
  /** The session layer's process owner: every turn's podium-host is started,
   *  re-attached and released through it — the same door every engine uses.
   *  A daemon without a host backend refuses there, loudly. */
  engines(): EngineProcessOwner
  /** Compose one invocation's child environment: the instance-owned env
   *  (`sessionEnv` below), the adapter's per-invocation env and the family's
   *  overlay, with stored-login precedence applied and the variables to strip
   *  at the process boundary. Precedence is the daemon's decision. */
  turnChildEnv(input: {
    agent: HarnessAgent
    /** The session the turn is for: its access names the home it runs in. */
    sessionId: SessionId
    specEnv: Record<string, string> | undefined
    /** The turn's managed credential (`TurnInput.env`, POD-6733): the only
     *  explicitly selected credential a headless child carries. */
    credentialEnv?: Record<string, string>
    snapshot: ResolvedHarnessInventory
    harnessContext?: HarnessContext
    execEnv?: Record<string, string>
    envOverlay?: Record<string, string>
  }): { env: Record<string, string>; stripEnv: readonly string[] }
  /**
   * The executable one turn runs when the session pinned none (managed
   * installs §4.2): the installation of the side the session's home is on, so
   * a turn in a home Podium made runs Podium's install, the same side
   * `turnChildEnv` composes for. Absent, or undefined: the snapshot's person's
   * install.
   */
  turnExecutable?(input: {
    agent: HarnessAgent
    sessionId: SessionId
    snapshot: ResolvedHarnessInventory
  }): string | undefined
  /** Fail closed when the live native login no longer matches a tool-less turn.
   *  Throws with `assertNativeHeadlessAccount`'s wording. The
   *  inventory slice comes from the same snapshot the dispatch runs under, so
   *  the check cannot pass on a login the launch does not see. */
  assertNativeAccount(
    agent: HarnessAgent,
    accountId: AccountId,
    inventory: Pick<Inventory, 'agents'>,
  ): void
  /** What the instance decides for one turn's child (relay routing, a
   *  tool-less turn's pinned config folder). Never the command env or HOME:
   *  `turnChildEnv` composes those from the turn's account context
   *  (`harnessChildEnv`, POD-6535), so nothing here can make an inherited
   *  credential look chosen. */
  sessionEnv(input: {
    sessionId: SessionId
    agent: HarnessAgent
    toolPolicyNone: boolean
    snapshot: ResolvedHarnessInventory
  }): Record<string, string>
  /**
   * What one turn's launch terms are stated from (POD-6858): the session's
   * posture, Podium's grants for the session, the turn's account context over
   * this snapshot (the same one `turnChildEnv` composes from) and the launch
   * folders. Built on this machine; the turn's mode is the family's.
   */
  turnPosture(input: {
    sessionId: SessionId
    agent: HarnessAgent
    cwd: string
    posture: SessionPosture
    /** The turn's MCP config JSON: Podium's MCP servers it mounts. */
    mcpConfig?: string
    snapshot: ResolvedHarnessInventory
  }): Promise<LaunchPosture>
  /** The exact durable host label for a session (stable across restarts — it is
   *  the process identity `adopt()` matches on). */
  durableLabel(sessionId: SessionId): string
  /** (Re)establish the per-kind transcript observers/tails — the reattach
   *  equivalent for sessions with no PTY. Best-effort at the call site. */
  bindHeadlessSession(
    sessionId: SessionId,
    agentKind: AgentKind,
    cwd: string,
    resumeValue: string,
    invocation?: Pick<HarnessObserveInput, 'harnessContext' | 'startedAtMs'>,
  ): void
  /** A cursor-anchored harness-transcript slice, via the same source layer the
   *  `transcriptRead` frame uses. Must refuse foreign history cursors with a
   *  `DriverRefusalError` (`invalid_value`), exactly as the terminal host does. */
  readHistory(
    session: HeadlessHistorySession,
    range: Omit<RuntimeHistoryRange, 'direction'> & {
      direction?: RuntimeHistoryRange['direction']
    },
  ): Promise<RuntimeHistoryPage>
  /** Locate the harness-native transcript for an archive, or throw with the
   *  harness's own reason when it declares none. Same locator the terminal
   *  driver's `export()` uses (`transcriptForExport`). */
  archiveTranscript(input: {
    agentKind: AgentKind
    cwd: string
    resumeValue: string
  }): Promise<{ path: string; relativeDir?: string }>
  readFileBytes(path: string): Promise<Uint8Array>
  /** Land an attachment's bytes on the session's machine (POD-6093). */
  stageAttachment: AttachmentStager
  now(): number
}

/** One SDK permission ask, as the `canUseTool` callback reports it. */
export interface HeadlessPermissionRequest {
  id: string
  toolName: string
  input?: unknown
  suggestions?: readonly unknown[]
}

/** Live callbacks a structured-permission turn routes into interactions.
 *  Only the stream-json claude turn honours them; every other turn is a
 *  non-interactive CLI surface with no permission channel. */
export interface HeadlessRunnerHooks {
  onInvocationStart?: import('./types.js').HeadlessTurnHooks['onInvocationStart']
  onNativePayload?(payload: unknown): void
  onPermission?: (request: HeadlessPermissionRequest) => void
}

/** The turn-execution seam. Production passes the hosted-turn functions
 *  (./turn.ts); tests inject fakes that record specs and simulate outcomes. */
export interface HeadlessDriverRunners {
  runTurn(deps: HostedTurnDeps, input: HostedTurnInput): HeadlessTurnHandle
  acknowledge(owner: EngineProcessOwner, label: string, identity: HostedTurnIdentity): Promise<void>
}

const defaultRunners: HeadlessDriverRunners = {
  runTurn: runHostedHeadlessTurn,
  acknowledge: acknowledgeHostedTurn,
}

/**
 * The tool-less account fence (spec: a `toolPolicy: 'none'` turn runs under a
 * separately provisioned account HOME, logged in as exactly the native
 * account the server selected). Throws before anything spawns.
 */
export function assertNativeHeadlessAccount(input: {
  agent: HarnessAgent
  accountId: AccountId
  accountHome: { path: string } | undefined
  inventory: Pick<Inventory, 'agents'>
}): void {
  if (!input.accountHome) {
    throw new Error('tool-less headless turns require a separately provisioned account HOME')
  }
  const identity = input.inventory.agents.find((agent) => agent.kind === input.agent)?.login
    .identity
  const expected = identity?.fingerprint
    ? `native:${input.agent}:${identity.fingerprint}`
    : undefined
  if (!expected || input.accountId !== expected) {
    throw new Error(`native ${input.agent} account fingerprint changed before launch`)
  }
}

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

interface LiveTurn {
  invocation?: Pick<HarnessObserveInput, 'harnessContext' | 'startedAtMs'>
  turnId: string
  rowId?: string
  requestDigest: string
  accountId: string
  turnEpoch: number
  deliveredAs: TurnDelivery
  /** Set by `interrupt()` (or an interrupt delivery): the rejection below is
   *  the requested fence, reported as completed/interrupted rather than failed. */
  interrupted: boolean
  handle: HeadlessTurnHandle
  /** Harness-minted conversation id, once the turn reports it. */
  harnessSessionId?: string
  /** The transcript tail is bound to `harnessSessionId` already. */
  bound: boolean
}

interface HeadlessDriverSession {
  harnessContext?: HarnessContext
  sessionId: SessionId
  agentKind: AgentKind
  cwd: string
  label: string
  resume: ResumeRef | null
  bindingVersion: number
  observerGeneration: number
  turnEpoch: number
  seq: number
  log: { seq: number; event: RuntimeEvent }[]
  wakers: Set<() => void>
  watchers: Map<'coarse' | 'fine', number>
  /** Open structured permission asks for the live SDK turn, by interaction id.
   *  Only populated for supervised claude-code turns; every other harness
   *  never opens one. */
  interactions: Map<string, PendingInteraction>
  /** Answered interaction ids, for idempotent `answer()` (`already-answered`). */
  answered: Set<string>
  liveTurn?: LiveTurn
  /** Deadline ownership while a surviving one-shot child has no replaying send. */
  adoptedTurnDeadline?: HostedTurnDeadline
  /** The harness conversation id the transcript tail is bound to. Binding once
   *  per id (and re-arming only when the id changes) mirrors the legacy path:
   *  a redundant rebind per turn would restart the observation it just built. */
  boundResume?: string
  /** Folded from the same causal state events the server projects. */
  state: AgentRuntimeState
  /** Sticky session policy (POD-4386 `SessionSpec` headless defaults);
   *  per-turn `TurnInput` values win over these at dispatch. `permissionMode`
   *  is a mid-session `configure` pick, a native mode. */
  sticky: {
    model?: string
    effort?: string
    permissionMode?: string
    toolPolicy?: 'none'
    mcpConfig?: string
    executablePath?: string
  }
  /** The session's posture (POD-6858): the spec's, or the default for an
   *  adopted session, whose spec is not in hand. */
  posture: SessionPosture
  ended: boolean
  disposed: boolean
}

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

/** Whether this harness can open a structured permission ask on a headless
 *  turn. Only the Claude Agent SDK exposes a `canUseTool` callback to route;
 *  every child-process driver speaks a non-interactive CLI surface. */
function headlessSupportsStructuredPermissions(harness: string): boolean {
  // The family's own key, read as a value: only the Claude Agent SDK exposes
  // a `canUseTool` callback to route; every child-process driver speaks a
  // non-interactive CLI surface.
  return harness === claudeSdkHarnessKind
}

/** Whether this harness declares a locatable harness-native transcript — the
 *  thing that makes `export()` byte-faithful. Mirrors the terminal family's
 *  `archivable` profile, derived from the same `handoffTranscript` axis. */
function headlessArchivable(harness: string): boolean {
  const manifest = harnessAdapterFor(harness as AgentKind)
  if (!manifest) return false
  return declaredValue(manifest.handoffTranscript) !== undefined
}

export function headlessCapabilities(harness?: string): DriverCapabilities {
  const permissionHarness = harness ?? claudeSdkHarnessKind
  const archivableHarness = harness ?? claudeSdkHarnessKind
  return {
    context: contextCapabilityFor(permissionHarness, 'headless'),
    instrumentation: 'none',
    send: {
      readiness: { kind: 'driver-managed' },
      // One live turn per session; a second send refuses `busy` rather than
      // queueing behind it. `interrupt` carries interrupt-and-send: it fences
      // the live turn first instead of joining it.
      native: ['when-ready', 'interrupt'],
      // The turn is accepted once the harness child / durable runner is
      // dispatched; the harness's own session identity arrives on the event
      // stream (and re-arms the transcript bind) before the terminal event.
      proof: ['protocol-ack'],
      mayReturnUnverified: false,
    },
    interrupt: {
      // `interrupt()` kills the harness child / durable label and the turn's
      // rejection IS the fence. No provider round-trip confirms it.
      fenceOnProviderConfirmation: false,
    },
    interactions: headlessSupportsStructuredPermissions(permissionHarness)
      ? supported({
          kinds: ['permission'],
          source: 'sdk-callback',
          answerable: 'structured',
          atLeastOnce: false,
        })
      : unsupported(
          'only claude-code headless turns expose an SDK permission callback; a supervised turn elsewhere runs on its posture section, which reports what it cannot do',
        ),
    observation: { watchLevels: ['coarse', 'fine'], cursorMaterial: 'event-seq' },
    transcript: { supported: true, value: { history: true } },
    // A one-shot turn's only input is its prompt text, so every attachment
    // rides there as its path, the form every harness reads (POD-6093).
    staging: supported({ kinds: ['image', 'file'], promptForm: 'path-text' }),
    attach: {
      supported: false,
      reason: 'headless sessions have no terminal to attach',
    },
    lease: {
      supported: false,
      reason: 'no human terminal to take over on a headless session',
    },
    snapshot: { supported: true, value: {} },
    archive: headlessArchivable(archivableHarness)
      ? supported({ formatVersion: 1, byteFaithful: true })
      : unsupported('this harness declares no handoff transcript locator'),
    resumeRefTiming: 'first-turn',
    placement: 'dedicated',
    configure: {
      supported: true,
      value: {
        fields: configureFieldsForDriver(HEADLESS_DRIVER_ID, harness),
        effective: 'next-turn',
      },
    },
    usage: { supported: false, reason: 'headless turns report no usage accounting' },
    openUrl: { supported: false, reason: 'headless sessions open no browser surface' },
    title: { supported: false, reason: 'the driver observes no title channel' },
    accentColor: { supported: false, reason: 'headless sessions have no terminal theme' },
  }
}

// ---------------------------------------------------------------------------
// The runtime
// ---------------------------------------------------------------------------

export interface HeadlessRuntime {
  contextIdentity(
    sessionId: SessionId,
  ): Pick<CausalEnvelope, 'observerGeneration' | 'turnEpoch'> | undefined
  observeContextPayload(sessionId: SessionId, payload: unknown, causal: CausalEnvelope): void
  invalidateContext(sessionId: SessionId): void
  loseContext(sessionId: SessionId): void
  driverFor(harness: string): RuntimeDriver
  handleFor(sessionId: SessionId): AgentSessionHandle | undefined
  bindings(): readonly SessionBinding[]
  createWithId(sessionId: SessionId, spec: SessionSpec): Promise<AgentSessionHandle>
  resumeWithId(sessionId: SessionId, ref: ResumeRef, spec: SessionSpec): Promise<AgentSessionHandle>
  adopt(binding: SessionBinding): Promise<AgentSessionHandle>
  /** Release a turn's host on exact identity match; rejects otherwise and
   *  retains. The WS ack verb for this is a filed gap — today the legacy
   *  `headlessTurnAck` frame is the one caller. */
  acknowledge(identity: HostedTurnIdentity): Promise<void>
  clear(sessionId: SessionId): void
  dispose(): void
}

/**
 * Build the headless driver over the supervisor's session slots (POD-4512,
 * POD-4610): the ONE live driver handle per session lives ON the session's
 * entry, not in a per-session index here. The driver-internal `sessions` map
 * below keeps the mechanism (the HeadlessDriverSession record: turn state,
 * stream position); the entry owns the handle.
 */
export function createHeadlessRuntime(
  host: HeadlessDriverHost,
  // This driver's own VIEW of the entries' slots (the daemon passes
  // `driverSlotsOver(registry)`), so a lookup never answers with — and a
  // teardown never empties — a slot another driver has bound (POD-4610).
  slots: SessionDriverSlots,
  runners: HeadlessDriverRunners = defaultRunners,
): HeadlessRuntime {
  const sessions = new Map<SessionId, HeadlessDriverSession>()
  // NO HANDLE INDEX HERE (POD-4512): reads and writes go through `slots`.
  /** Forget one entry's driver handle without touching the handle itself. */
  const forgetDriver = (sessionId: SessionId): void => slots.release(sessionId)

  function publish(sessionId: SessionId, event: RuntimeEvent): void {
    // The one predicate every producer and the server's durable gate reads
    // (POD-2293): partial previews ride the live-only fine plane, everything
    // else the durable coarse one. A producer disagreeing with the gate strands
    // acks or restart heads, so this never grows a local second copy.
    host.send(
      isRuntimeFineEvent(event)
        ? { type: 'runtimeFineEvent', sessionId, event }
        : { type: 'runtimeEvent', sessionId, event },
    )
    // A protocol ask opens in the W2 aggregate through `runtimeInteractionAsked`;
    // the coarse stream above carries all three arms so the same driver also
    // retires it. Without this second frame the session would park on a prompt
    // no surface ever shows — the exact silence the old `unsupported` refusal
    // was fenced against.
    if (event.t === 'interaction' && event.ev.ev === 'asked') {
      host.send({ type: 'runtimeInteractionAsked', sessionId, interaction: event.ev.interaction })
    }
  }

  const contextRelays = new WeakMap<HeadlessDriverSession, RuntimeContextRelay>()
  function contextFor(session: HeadlessDriverSession): RuntimeContextRelay {
    let relay = contextRelays.get(session)
    if (!relay) {
      relay = new RuntimeContextRelay({
        binding: () => bindingFor(session),
        causal: () => ({
          at: new Date(host.now()).toISOString(),
          provenance: 'live',
          cursor: driverLocalCursor(session.label, session.seq + 1),
          observerGeneration: session.observerGeneration,
          turnEpoch: session.turnEpoch,
        }),

        emit: (event) => emit(session, event, event.provenance, event.at, event.turnEpoch, event),
      })
      contextRelays.set(session, relay)
    }
    return relay
  }

  function emit(
    session: HeadlessDriverSession,
    body: RuntimeEventBody,
    provenance: ObservationProvenance,
    at?: string,
    turnEpoch = session.turnEpoch,
    causal?: CausalEnvelope,
  ): void {
    if (session.disposed) return
    session.seq += 1
    const event = {
      ...stampRuntimeEvent(body, at ?? new Date(host.now()).toISOString(), provenance, {
        cursor: driverLocalCursor(session.label, session.seq),
        observerGeneration: session.observerGeneration,
        turnEpoch,
      }),
      ...causal,
    }
    session.log.push({ seq: session.seq, event })
    contextFor(session).event(event)
    if (session.log.length > HEADLESS_EVENT_LOG_LIMIT) {
      session.log.splice(0, session.log.length - HEADLESS_EVENT_LOG_LIMIT)
    }
    for (const wake of [...session.wakers]) wake()
    publish(session.sessionId, event)
  }

  function foldState(
    session: HeadlessDriverSession,
    change: AgentStateEvent,
    at = new Date(host.now()).toISOString(),
  ): void {
    session.state = reduceAgentState(session.state, change, at)
    emit(session, { t: 'state', change }, 'live', at)
  }

  function publishSnapshot(
    session: HeadlessDriverSession,
    provenance: ObservationProvenance = 'bootstrap',
  ): void {
    emit(
      session,
      { t: 'state', change: { kind: 'state_snapshot', state: session.state } },
      provenance,
    )
  }

  function summarizePermissionInput(input: unknown): string | undefined {
    if (input === undefined) return undefined
    try {
      const text = typeof input === 'string' ? input : JSON.stringify(input)
      return text.length > 240 ? `${text.slice(0, 237)}...` : text
    } catch {
      return undefined
    }
  }

  /** Open one structured permission ask around the SDK's `canUseTool` callback.
   *  The interaction id IS the SDK callback's id: `answer()` routes back to
   *  `handle.answerPermission` under the same id, so no mapping table is needed
   *  and a wrong id is `unknown-interaction` rather than a misdelivered grant. */
  function openPermission(
    session: HeadlessDriverSession,
    request: HeadlessPermissionRequest,
  ): void {
    if (!session.liveTurn || session.disposed || session.ended) return
    if (session.interactions.has(request.id) || session.answered.has(request.id)) return
    const summary = summarizePermissionInput(request.input)
    const interaction: PendingInteraction = {
      id: request.id,
      sessionId: session.sessionId,
      kind: 'permission',
      payload: {
        v: 1,
        toolName: request.toolName,
        ...(summary ? { inputSummary: summary } : {}),
        canAlwaysAllow: (request.suggestions?.length ?? 0) > 0,
        ...(request.suggestions?.length ? { suggestions: request.suggestions } : {}),
      },
      askedAt: new Date(host.now()).toISOString(),
      source: 'sdk-callback',
      answerable: 'structured',
    }
    session.interactions.set(request.id, interaction)
    emit(session, { t: 'interaction', ev: { ev: 'asked', interaction } }, 'live')
    publishPermissionState(session)
  }

  /** Retire every open ask when its turn stops owning the SDK callback — an
   *  interrupt, a failure, or a teardown. The callback promise is denied
   *  host-side (the SDK child's teardown denies pending permissions), so the
   *  grant can never land late; `expired` says visibly that the question died
   *  with the turn rather than leaving the session parked on it. */
  function expireOpenPermissions(session: HeadlessDriverSession): void {
    if (session.interactions.size === 0) return
    const at = new Date(host.now()).toISOString()
    for (const id of [...session.interactions.keys()]) {
      session.interactions.delete(id)
      session.answered.add(id)
      emit(session, { t: 'interaction', ev: { ev: 'expired', id, at } }, 'live')
    }
  }

  /** Answering one ask must retain any other asks still owned by this turn. */
  function publishPermissionState(session: HeadlessDriverSession): void {
    const first = session.interactions.values().next().value
    if (first?.kind !== 'permission') return
    foldState(session, {
      kind: 'needs_user',
      need: 'permission',
      summary: first.payload.toolName,
      ...(first.payload.inputSummary
        ? { ask: { toolName: first.payload.toolName, detail: first.payload.inputSummary } }
        : {}),
    })
  }

  function bindingFor(session: HeadlessDriverSession): SessionBinding {
    return {
      sessionId: session.sessionId,
      driver: HEADLESS_DRIVER_ID,
      family: 'server',
      harness: session.agentKind,
      workdir: session.cwd,
      resume: session.resume,
      process: { key: session.label },
      bindingVersion: session.bindingVersion,
    }
  }

  /** Bind the transcript tail the first time a harness id is known — the
   *  conversation exists under that id from now on, and rebinding on success
   *  AND on failure is what keeps an errored turn from orphaning its thread
   *  (legacy `wireTurnResult` does exactly this). Best-effort: a later
   *  resume/adopt rebind retries. */
  function bindTranscript(
    session: HeadlessDriverSession,
    harnessSessionId: string,
    freshInvocation = false,
  ): void {
    if (session.boundResume === harnessSessionId && !freshInvocation) return
    const live = session.liveTurn
    if (live) {
      live.harnessSessionId = harnessSessionId
      live.bound = true
    }
    session.resume = {
      kind: harnessAdapterFor(session.agentKind)?.resumeKind ?? 'headless-session',
      value: harnessSessionId,
    }
    try {
      host.bindHeadlessSession(
        session.sessionId,
        session.agentKind,
        session.cwd,
        harnessSessionId,
        live?.invocation,
      )
      session.boundResume = harnessSessionId
    } catch (error) {
      if (live) live.bound = false
      log.warn('headless transcript bind failed; a later rebind retries', {
        err: error,
        sessionId: session.sessionId,
      })
    }
  }

  function finishLiveTurn(
    session: HeadlessDriverSession,
    live: LiveTurn,
    outcome: { harnessSessionId?: string; error?: string },
  ): void {
    if (session.disposed || session.ended) return
    // An interrupt-and-send supersedes the fenced turn before its rejection
    // lands. Preserve that terminal's originating epoch; only the CURRENT
    // turn may move the session's state or transcript binding. Server admission
    // of superseded outcomes is a separate policy (POD-5905).
    const current = session.liveTurn === live
    if (current) session.liveTurn = undefined
    // The SDK callback died with the turn: retire any ask it opened before the
    // terminal event, so the session never parks on a question nobody can answer.
    // Only the current turn owns the callback; a superseded epoch's late
    // rejection must not expire the replacement turn's fresh ask.
    if (current) expireOpenPermissions(session)
    if (current && outcome.harnessSessionId) bindTranscript(session, outcome.harnessSessionId)
    if (outcome.error === undefined) {
      if (current) foldState(session, { kind: 'turn_completed', verdict: { kind: 'done' } })
      emit(
        session,
        { t: 'turn', ev: { ev: 'completed', turnEpoch: live.turnEpoch, verdict: 'done' } },
        'live',
        undefined,
        live.turnEpoch,
      )
      return
    }
    if (live.interrupted || outcome.error === 'turn interrupted') {
      if (current) foldState(session, { kind: 'turn_completed', verdict: { kind: 'interrupted' } })
      emit(
        session,
        { t: 'turn', ev: { ev: 'completed', turnEpoch: live.turnEpoch, verdict: 'interrupted' } },
        'live',
        undefined,
        live.turnEpoch,
      )
      return
    }
    const timedOut = /timed out/i.test(outcome.error)
    if (current) {
      foldState(session, {
        kind: 'turn_failed',
        errorClass: timedOut ? 'timeout' : 'provider-error',
        retryable: timedOut,
        detail: outcome.error,
      })
    }
    emit(
      session,
      {
        t: 'turn',
        ev: {
          ev: 'failed',
          turnEpoch: live.turnEpoch,
          reason: timedOut ? 'timeout' : 'provider-error',
          disposition: timedOut ? 'retryable' : 'fatal',
          detail: outcome.error,
        },
      },
      'live',
      undefined,
      live.turnEpoch,
    )
  }

  /** Translate one legacy turn event into contract preview state. `partial-text`
   *  is cumulative per assistant message, so each emission replaces the
   *  turn-scoped preview fragment; `status` carries the harness session id that
   *  arms the transcript bind. Terminal results never flow through here — the
   *  tail owns them. */
  function onTurnEvent(
    session: HeadlessDriverSession,
    live: LiveTurn,
    event: HeadlessTurnEvent,
  ): void {
    if (session.liveTurn !== live || session.disposed) return
    if (event.kind === 'partial-text') {
      emit(
        session,
        {
          t: 'item',
          item: {
            kind: 'partial',
            item: {
              id: `headless:${live.turnId}:${event.itemHint ?? 'text'}`,
              role: 'assistant',
              text: event.text,
              ts: new Date(host.now()).toISOString(),
            },
          },
        },
        'live',
      )
      return
    }
    if (event.harnessSessionId) bindTranscript(session, event.harnessSessionId)
  }

  function headlessNoTools(agent: string): 'enforced' | 'unsupported' {
    const manifest = harnessAdapterFor(agent as AgentKind)
    if (!manifest) {
      throw new DriverRefusalError(
        { reason: 'invalid_value', detail: `no harness manifest for '${agent}'` },
        'headless send',
      )
    }
    const headless = declaredValue(manifest.headless)
    if (!headless) {
      throw new DriverRefusalError(
        { reason: 'unsupported', detail: `harness '${agent}' declares headless unsupported` },
        'headless send',
      )
    }
    return headless.noTools
  }

  /** The digest the server minted must recompute here over the SAME
   *  turn-carried facts — prompt, per-turn prompt channels + budget, per-turn
   *  policy, conversation ids and durable identity — and refuse on mismatch
   *  BEFORE anything spawns. Session-sticky defaults are session identity,
   *  not turn identity: they resolve for execution below but are deliberately
   *  excluded from the digest, exactly as `canonicalHeadlessContractFacts`
   *  defines it. */
  function verifyDigest(input: TurnInput, turnId: string, sessionId: SessionId): string {
    const accountId = input.accountId
    const requestDigest = input.requestDigest
    if (!turnId || !requestDigest || !accountId) {
      throw new DriverRefusalError(
        {
          reason: 'invalid_value',
          detail: 'headless turn requires TurnInput.id, requestDigest and accountId',
        },
        'headless send',
      )
    }
    const model = input.overrides?.supported === true ? input.overrides.value.model : undefined
    const effort = input.overrides?.supported === true ? input.overrides.value.effort : undefined
    const legacy = input.legacyTerms
    const actual = createHash('sha256')
      .update(
        canonicalHeadlessContractFacts({
          prompt: input.text,
          ...(input.attachments?.length
            ? { attachmentPaths: input.attachments.map((attachment) => attachment.path) }
            : {}),
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          // The old frame's vendor-worded terms, never `posture`: the server
          // mints the digest over what a pre-posture daemon recomputes.
          ...(legacy?.allowedTools !== undefined ? { allowedTools: [...legacy.allowedTools] } : {}),
          ...(legacy?.permissionMode !== undefined
            ? { permissionMode: legacy.permissionMode }
            : {}),
          ...(input.toolPolicy !== undefined ? { toolPolicy: input.toolPolicy } : {}),
          ...(input.mcpConfig !== undefined ? { mcpConfig: input.mcpConfig } : {}),
          ...(input.resumeValue !== undefined ? { resumeValue: input.resumeValue } : {}),
          ...(input.sessionUuid !== undefined ? { sessionUuid: input.sessionUuid } : {}),
          ...(legacy?.structuredPermissions !== undefined
            ? { structuredPermissions: legacy.structuredPermissions }
            : {}),
          ...(input.contextPrompt !== undefined ? { contextPrompt: input.contextPrompt } : {}),
          ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          turnId,
          sessionId,
          accountId,
        }),
      )
      .digest('hex')
    if (actual !== requestDigest) {
      throw new DriverRefusalError(
        { reason: 'invalid_value', detail: 'headless request digest mismatch' },
        'headless send',
      )
    }
    return accountId
  }

  /** Resolve turn-carried values over session-sticky defaults (turn wins,
   *  absent-means-absent) into the exact spec the legacy path builds. */
  function buildTurnSpec(
    session: HeadlessDriverSession,
    input: TurnInput,
    identity: { accountId: AccountId; toolPolicy: 'none' | undefined },
    snapshot: ResolvedHarnessInventory,
    launchPosture: LaunchPosture,
    structured: boolean,
  ): HeadlessTurnSpec {
    const agent = session.agentKind as HarnessAgent
    const overridesModel =
      input.overrides?.supported === true ? input.overrides.value.model : undefined
    const overridesEffort =
      input.overrides?.supported === true ? input.overrides.value.effort : undefined
    const executablePath =
      session.sticky.executablePath ??
      host.turnExecutable?.({ agent, sessionId: session.sessionId, snapshot })
    return {
      agent,
      accountId: identity.accountId,
      requestDigest: input.requestDigest ?? '',
      cwd: session.cwd,
      prompt: textWithAttachmentPaths(input.text, input.attachments ?? []),
      ...(executablePath !== undefined ? { executablePath } : {}),
      ...((overridesModel ?? session.sticky.model) !== undefined
        ? { model: (overridesModel ?? session.sticky.model) as string }
        : {}),
      ...((overridesEffort ?? session.sticky.effort) !== undefined
        ? { effort: (overridesEffort ?? session.sticky.effort) as string }
        : {}),
      ...(identity.toolPolicy !== undefined ? { toolPolicy: identity.toolPolicy } : {}),
      ...((input.mcpConfig ?? session.sticky.mcpConfig) !== undefined
        ? { mcpConfig: (input.mcpConfig ?? session.sticky.mcpConfig) as string }
        : {}),
      ...((input.resumeValue ?? session.resume?.value) !== undefined
        ? { resumeValue: (input.resumeValue ?? session.resume?.value) as string }
        : {}),
      ...(input.sessionUuid !== undefined ? { sessionUuid: input.sessionUuid } : {}),
      ...(structured ? { structuredPermissions: true as const } : {}),
      ...(input.contextPrompt !== undefined ? { contextPrompt: input.contextPrompt } : {}),
      ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.env ? { credentialVariables: Object.keys(input.env) } : {}),
      env: host.sessionEnv({
        sessionId: session.sessionId,
        agent,
        toolPolicyNone: identity.toolPolicy === 'none',
        snapshot,
      }),
      durableLabel: session.label,
      launchPosture,
    }
  }

  async function send(
    session: HeadlessDriverSession,
    input: TurnInput,
    options: SendOptions,
  ): Promise<TurnReceipt> {
    const at = new Date(host.now()).toISOString()
    if (session.disposed || session.ended) {
      return { outcome: 'refused', refusal: refuse('not_running', 'headless session has ended') }
    }
    // No daemon-held queue, no steer verb, no boundary continuation: refusing
    // is the honest answer, and `at-boundary` MUST refuse rather than degrade.
    if (
      options.delivery === 'steer' ||
      options.delivery === 'at-boundary' ||
      options.delivery === 'queue'
    ) {
      return {
        outcome: 'refused',
        refusal: refuse(
          'unsupported',
          `headless turns do not implement '${options.delivery}' delivery`,
        ),
      }
    }
    const turnId = input.id ?? ''
    let accountId: string
    try {
      accountId = verifyDigest(input, turnId, session.sessionId)
    } catch (error) {
      if (error instanceof DriverRefusalError) return { outcome: 'refused', refusal: error.refusal }
      throw error
    }

    const agent = session.agentKind as HarnessAgent
    const toolPolicy = input.toolPolicy ?? session.sticky.toolPolicy
    // THE TURN'S POSTURE (POD-6858): the turn's own, else a native mode a
    // mid-session `configure` picked, else the session's.
    const posture: SessionPosture =
      input.posture ??
      (session.sticky.permissionMode
        ? { mode: { native: session.sticky.permissionMode } }
        : session.posture)
    // A supervised turn's asks must reach someone: on a harness with an SDK
    // permission callback they reach chat. A tool-less turn has nothing to ask.
    const structured =
      toolPolicy !== 'none' &&
      posture.mode === 'supervised' &&
      headlessSupportsStructuredPermissions(session.agentKind)
    // One snapshot per send, shared by the account fence and the dispatch
    // below — the check cannot pass on a login the launch does not see, and a
    // refused send pays no inventory read at all (digest first, snapshot after).
    let snapshot: ResolvedHarnessInventory
    let launchPosture: LaunchPosture
    try {
      snapshot = await host.snapshot()
      const mcpConfig = input.mcpConfig ?? session.sticky.mcpConfig
      launchPosture = await host.turnPosture({
        sessionId: session.sessionId,
        agent,
        cwd: session.cwd,
        posture,
        ...(mcpConfig !== undefined ? { mcpConfig } : {}),
        snapshot,
      })
    } catch (error) {
      return {
        outcome: 'refused',
        refusal: refuse('not_running', error instanceof Error ? error.message : String(error)),
      }
    }
    if (toolPolicy === 'none') {
      // Fail closed before anything spawns: the harness must own a tested
      // all-tools-off mode AND the turn must carry the exact native login the
      // server selected, verified against the live inventory at dispatch.
      let noTools: 'enforced' | 'unsupported'
      try {
        noTools = headlessNoTools(session.agentKind)
      } catch (error) {
        if (error instanceof DriverRefusalError) {
          return { outcome: 'refused', refusal: error.refusal }
        }
        throw error
      }
      if (noTools !== 'enforced') {
        return {
          outcome: 'refused',
          refusal: refuse(
            'invalid_value',
            `harness ${session.agentKind} cannot enforce a no-tools headless turn`,
          ),
        }
      }
      try {
        host.assertNativeAccount(agent, asAccountId(accountId), snapshot.inventory)
      } catch (error) {
        return {
          outcome: 'refused',
          refusal: refuse('invalid_value', error instanceof Error ? error.message : String(error)),
        }
      }
    }

    const live = session.liveTurn
    if (live) {
      // Reconnect replay of the exact same turn re-arms the same epoch without
      // a rerun — even while a permission ask is open, where the reconnect is
      // rejoining the wait rather than piling on; a same-turnId collision with
      // different identity refuses outright (never a reuse); anything else
      // while a turn is open is a collision, never a queue — except an explicit
      // interrupt delivery, which fences the live turn first (interrupt-and-send).
      if (live.turnId === turnId) {
        if (live.requestDigest === input.requestDigest && live.accountId === accountId) {
          return {
            outcome: 'accepted',
            turnEpoch: live.turnEpoch,
            deliveredAs: live.deliveredAs,
            provenBy: 'protocol-ack',
            at,
          }
        }
        return {
          outcome: 'refused',
          refusal: refuse('invalid_value', 'running headless turn identity mismatch'),
        }
      }
      if (options.delivery !== 'interrupt') {
        // An open permission blocks the next write until it is answered — the
        // same `needs_user` fence every other driver honours. Without it a
        // second send would pile a new turn onto a model that is still waiting
        // for a verdict on the last tool call. A running turn with no open ask
        // is plain `busy`.
        if (session.interactions.size > 0) {
          return {
            outcome: 'refused',
            refusal: refuse('needs_user', 'a permission ask is waiting for an answer'),
          }
        }
        return { outcome: 'refused', refusal: refuse('busy', 'turn already running') }
      }
      live.interrupted = true
      try {
        await live.handle.interrupt()
      } catch {
        // Fencing is best-effort; the old turn's rejection still reports it.
      }
    }

    // Defensive: the turn fence above expires open asks with the turn, so an
    // ask with no live turn is an orphan that must never be silently orphaned
    // further by dispatching over it.
    if (session.interactions.size > 0 && (!session.liveTurn || options.delivery !== 'interrupt')) {
      return {
        outcome: 'refused',
        refusal: refuse('needs_user', 'a permission ask is waiting for an answer'),
      }
    }

    const turnEpoch = session.turnEpoch + 1

    const spec = buildTurnSpec(
      session,
      input,
      {
        accountId: asAccountId(accountId),
        toolPolicy,
      },
      snapshot,
      launchPosture,
      structured,
    )
    try {
      const context =
        session.harnessContext ??
        host.turnHarnessContext?.({
          sessionId: session.sessionId,
          agent,
          snapshot,
        })
      if (context)
        spec.harnessContext = {
          ...context,
          installation: headlessInstallation({ ...spec, harnessContext: context }, snapshot),
        }
    } catch (error) {
      return {
        outcome: 'refused',
        refusal: refuse('not_running', error instanceof Error ? error.message : String(error)),
      }
    }
    const generation = session.observerGeneration
    const bindingVersion = session.bindingVersion
    const ownsTurn = () =>
      sessions.get(session.sessionId) === session &&
      !session.disposed &&
      !session.ended &&
      session.observerGeneration === generation &&
      session.bindingVersion === bindingVersion &&
      session.liveTurn?.turnEpoch === turnEpoch
    let handle: HeadlessTurnHandle
    try {
      const emitFn: HeadlessEmit = (event) => {
        const current = session.liveTurn
        if (current && current.turnEpoch === turnEpoch) onTurnEvent(session, current, event)
      }
      // A structured turn needs the live permission callback, which only the
      // stream-json conversation offers. It runs under podium-host like every
      // other turn, with the same digest fence and transcript bind, but a live
      // conversation cannot be rejoined after a restart: no cross-restart
      // replay for it. The capability declares the permission channel, and the
      // receipt still proves `protocol-ack`.
      const hooks: HeadlessRunnerHooks = {
        onInvocationStart: (invocation) => {
          if (!ownsTurn()) return
          const current = session.liveTurn!
          current.invocation = invocation
          const nativeSessionId =
            invocation.nativeSessionId ?? current.harnessSessionId ?? session.resume?.value
          if (nativeSessionId) bindTranscript(session, nativeSessionId, true)
        },
        onNativePayload: (payload) => {
          if (ownsTurn()) contextFor(session).observe(payload)
        },
        ...(structured
          ? {
              onPermission: (request) => {
                const current = session.liveTurn
                if (current && current.turnEpoch === turnEpoch) openPermission(session, request)
              },
            }
          : {}),
      }
      const specEnv = spec.env
      const credentialEnv = input.env
      const adapter = harnessAdapterFor(agent)
      const instrumentation = adapter && declaredValue(adapter.instrumentation)
      const channel = host.instrumentation
      const invocationContext = spec.harnessContext
      const install =
        instrumentation &&
        instrumentation.scope.kind === 'session' &&
        instrumentationSupportsDriver(instrumentation, HEADLESS_DRIVER_ID) &&
        channel
          ? {
              install: (callbackId: string) =>
                invocationContext
                  ? installTerminalInstrumentation({
                      sessionId: session.sessionId,
                      harness: agent,
                      driverId: HEADLESS_DRIVER_ID,
                      spec: {
                        ...spec,
                        workdir: spec.cwd,
                        harnessContext: invocationContext,
                        instrumentation: {
                          endpointUrl: channel.endpointFor(session.sessionId, callbackId),
                        },
                      },
                      sections: { instrumentation },
                      settingsDir: join(channel.settingsDir, session.sessionId, callbackId),
                    })
                  : Promise.resolve({ args: [] }),
              listen: (callbackId: string) =>
                channel.listen(session.sessionId, callbackId, (payload) =>
                  hooks.onNativePayload?.(payload),
                ),
            }
          : undefined
      // Hand the writer and deadline to the normal replay only after dispatch admission.
      // A refused send must not strand the adopted child without its guard.
      if (session.adoptedTurnDeadline) {
        await session.adoptedTurnDeadline.ready
        if (
          !session.adoptedTurnDeadline.releaseFor({
            sessionId: session.sessionId,
            turnId,
            requestDigest: input.requestDigest ?? '',
            accountId: asAccountId(accountId),
          })
        )
          return {
            outcome: 'refused',
            refusal: refuse('invalid_value', 'running headless turn identity mismatch'),
          }
        session.adoptedTurnDeadline = undefined
      }
      handle = runners.runTurn(
        {
          ...(install ? { instrumentation: install } : {}),
          owner: host.engines(),
          childEnv: (invocation) =>
            host.turnChildEnv({
              agent,
              sessionId: session.sessionId,
              specEnv,
              ...(credentialEnv ? { credentialEnv } : {}),
              snapshot,
              ...(invocationContext ? { harnessContext: invocationContext } : {}),
              ...invocation,
            }),
          now: () => host.now(),
          isRoot: process.getuid?.() === 0,
        },
        {
          spec,
          identity: {
            sessionId: session.sessionId,
            turnId,
            requestDigest: input.requestDigest ?? '',
            accountId: asAccountId(accountId),
          },
          snapshot,
          emit: emitFn,
          ...(hooks ? { hooks } : {}),
        },
      )
    } catch (error) {
      // Nothing started under the label. Do not publish or consume an epoch
      // that a refused dispatch cannot finish.
      return {
        outcome: 'refused',
        refusal: refuse('not_running', error instanceof Error ? error.message : String(error)),
      }
    }

    const next: LiveTurn = {
      turnId,
      ...(input.rowId !== undefined ? { rowId: input.rowId } : {}),
      requestDigest: input.requestDigest ?? '',
      accountId,
      turnEpoch,
      deliveredAs: options.delivery,
      interrupted: false,
      handle,
      bound: false,
    }
    // The old callback cannot retain asks once a replacement owns the turn.
    // Expire them under the old epoch, before announcing the new one.
    expireOpenPermissions(session)
    session.liveTurn = next
    session.turnEpoch = turnEpoch
    const startedAt = new Date(host.now()).toISOString()
    emit(
      session,
      { t: 'turn', ev: { ev: 'started', turnEpoch, origin: options.origin } },
      'live',
      startedAt,
    )
    foldState(session, { kind: 'prompt_submitted' }, startedAt)
    // A first-turn server-minted UUID binds the transcript tail before the
    // harness reports anything (legacy `bindFirstTurn(msg.sessionUuid)`).
    if (!input.resumeValue && input.sessionUuid) bindTranscript(session, input.sessionUuid)
    void handle.done.then(
      (outcome) => finishLiveTurn(session, next, outcome),
      (error: unknown) => {
        const harnessSessionId =
          error instanceof HeadlessTurnFailure ? error.harnessSessionId : undefined
        finishLiveTurn(session, next, {
          ...(harnessSessionId !== undefined ? { harnessSessionId } : {}),
          error: error instanceof Error ? error.message : String(error),
        })
      },
    )
    return {
      outcome: 'accepted',
      turnEpoch,
      deliveredAs: options.delivery,
      provenBy: 'protocol-ack',
      at,
    }
  }

  function endSession(session: HeadlessDriverSession, killed: boolean): void {
    if (session.ended) return
    session.adoptedTurnDeadline?.dispose()
    expireOpenPermissions(session)
    const live = session.liveTurn
    if (live) {
      // No interrupted flag: the live record is dropped first, so the turn's
      // late rejection is ignored rather than fenced — the process exit below
      // is the session's terminal event, and a fence for a dead session would
      // have nobody waiting on it.
      try {
        live.handle.interrupt()
      } catch {
        // Teardown is best-effort.
      }
      session.liveTurn = undefined
    }
    session.ended = true
    // Ending the session also works between turns, after the last epoch closed.
    // A final snapshot is session bookkeeping, not a late update of that turn.
    session.state = reduceAgentState(
      session.state,
      { kind: 'session_ended' },
      new Date(host.now()).toISOString(),
    )
    publishSnapshot(session, 'live')
    emit(
      session,
      {
        t: 'process',
        ev: {
          ev: 'exited',
          code: null,
          signal: null,
          classification: live && killed ? 'killed' : 'clean',
        },
      },
      'live',
    )
    // The stream ends here: no further turn can open, and a reader holding
    // `events()` must terminate instead of hanging on a dead session.
    contextFor(session).dispose()
    session.disposed = true
    for (const wake of [...session.wakers]) wake()
  }

  function makeHandle(session: HeadlessDriverSession): AgentSessionHandle {
    return {
      get context() {
        return contextFor(session).reader
      },
      // A getter, not a snapshot: resume/adopt bump the binding behind this
      // handle, and a stale copy would answer the old generation forever.
      get binding(): SessionBinding {
        return bindingFor(session)
      },
      async stop(): Promise<void> {
        endSession(session, false)
      },
      async hibernate(): Promise<Refusal | { ok: true }> {
        if (!session.resume) return refuse('no_resume_ref', 'hibernating would lose the session')
        if (session.interactions.size > 0)
          return refuse('needs_user', 'a permission ask is waiting for an answer')
        if (session.liveTurn) return refuse('busy', 'a turn is running')
        // Between turns a headless session holds no running process: the
        // harness owns the conversation on disk, and a finished turn's host
        // (kept for its result until acknowledged) survives the handle.
        return { ok: true }
      },
      async kill(): Promise<void> {
        endSession(session, true)
      },
      async health(): Promise<SessionHealth> {
        return { alive: !session.ended && !session.disposed, oomEvents: 0 }
      },
      async snapshot(): Promise<SessionSnapshot> {
        const context = await contextFor(session).replay()
        return {
          binding: bindingFor(session),
          state: session.state,
          cursor: driverLocalCursor(session.label, session.seq),
          observerGeneration: session.observerGeneration,
          turnEpoch: session.turnEpoch,
          context,
          interactions: [...session.interactions.values()],
          at: new Date(host.now()).toISOString(),
        }
      },
      async export(): Promise<SessionArchive> {
        // THE DECLARATION IS CHECKED FIRST, same order as the terminal driver:
        // "no locator" is permanent (`unsupported`, never retry), "not written
        // yet" is `no_resume_ref` (retry after a turn). Reporting `no_resume_ref`
        // for a harness that will never have an archive sends a scheduler round
        // a loop it cannot leave.
        if (!headlessArchivable(session.agentKind)) {
          throw new DriverRefusalError(
            {
              reason: 'unsupported',
              detail: `${session.agentKind} declares no handoff transcript locator`,
            },
            'headless export',
          )
        }
        if (!session.resume) {
          throw new DriverRefusalError({ reason: 'no_resume_ref' }, 'headless export')
        }
        const located = await host.archiveTranscript({
          agentKind: session.agentKind,
          cwd: session.cwd,
          resumeValue: session.resume.value,
        })
        const bytes = await host.readFileBytes(located.path)
        const name = machinePathBasename(located.path) ?? `${session.sessionId}.jsonl`
        return {
          harness: session.agentKind,
          formatVersion: 1,
          resume: session.resume,
          files: [
            {
              // ARCHIVE-RELATIVE. An absolute path is a promise about the
              // DESTINATION machine that the source machine cannot make.
              path: located.relativeDir ? `${located.relativeDir}/${name}` : name,
              bytes,
            },
          ],
          binding: {
            sessionId: session.sessionId,
            driver: HEADLESS_DRIVER_ID,
            family: 'server',
            harness: session.agentKind,
            workdir: session.cwd,
            resume: session.resume,
          },
        }
      },
      send: (input, options) => send(session, input, options),
      // A headless row is a turn the moment `send` accepts it: there is no
      // waiting stage a retract could still win (POD-4776). A running turn for
      // the row is too late, and a retract never stops it — that is Stop's job.
      async cancelDelivery(rowId: string): Promise<DeliveryCancelResult> {
        const live = session.liveTurn
        if (!live || live.rowId !== rowId) {
          return refuse('not_running', 'no live delivery for this row')
        }
        return { ...refuse('busy', 'the row is already a running turn'), tooLate: 'delivered' }
      },
      async stageAttachment(source): Promise<AttachmentStageResult> {
        if (session.disposed || session.ended) return refuse('not_running', 'session has ended')
        try {
          return await host.stageAttachment({ sessionId: session.sessionId, source })
        } catch (err) {
          return refuse('staging_failed', String(err))
        }
      },
      async interrupt(): Promise<void> {
        const live = session.liveTurn
        if (!live) return
        live.interrupted = true
        try {
          await live.handle.interrupt()
        } catch {
          // The turn's rejection is the fence; a throw here would report a
          // request failure that never happened.
        }
      },
      async answer(
        interactionId: string,
        answer: unknown,
        options?: { principal?: { kind: 'user' | 'agent' | 'system'; ref: string } },
      ): Promise<InteractionAnswerOutcome> {
        if (session.answered.has(interactionId)) return { ok: false, reason: 'already-answered' }
        const interaction = session.interactions.get(interactionId)
        if (!interaction) return { ok: false, reason: 'unknown-interaction' }
        if (interaction.kind !== 'permission') {
          return {
            ok: false,
            reason: 'not-yet-supported',
            detail: `headless turns open only permission asks; cannot answer '${interaction.kind}'`,
          }
        }
        const raw =
          typeof answer === 'object' && answer !== null ? (answer as Record<string, unknown>) : {}
        // Accept the UI's shorthand `allow` as `allow-once`; the contract's
        // `PermissionAnswer` is the same shape the embedded SDK driver parses.
        const decision = raw.decision
        const candidate =
          decision === 'allow'
            ? { ...raw, kind: 'permission', decision: 'allow-once' }
            : decision === 'allow-once' || decision === 'allow-always' || decision === 'deny'
              ? { ...raw, kind: 'permission' }
              : answer
        const parsed = PermissionAnswer.safeParse(candidate)
        if (!parsed.success) {
          return { ok: false, reason: 'not-yet-supported', detail: parsed.error.message }
        }
        if (parsed.data.decision === 'allow-always' && !interaction.payload.canAlwaysAllow) {
          return {
            ok: false,
            reason: 'not-yet-supported',
            detail: 'provider offered no persistent permission rule',
          }
        }
        const live = session.liveTurn
        if (!live?.handle.answerPermission) {
          return {
            ok: false,
            reason: 'delivery-failed',
            detail: 'the SDK turn no longer owns this interaction',
          }
        }
        try {
          await live.handle.answerPermission(interactionId, {
            decision:
              parsed.data.decision === 'allow-once'
                ? 'allow-once'
                : parsed.data.decision === 'allow-always'
                  ? 'allow-always'
                  : 'deny',
            ...(parsed.data.feedback ? { feedback: parsed.data.feedback } : {}),
          })
        } catch (error) {
          return {
            ok: false,
            reason: 'delivery-failed',
            detail: error instanceof Error ? error.message : String(error),
          }
        }
        // Delivery yielded: completion, teardown or interrupt-and-send may
        // have retired the callback while its answer was being delivered.
        if (
          session.disposed ||
          session.ended ||
          session.liveTurn !== live ||
          !session.interactions.has(interactionId)
        ) {
          return { ok: false, reason: 'delivery-failed', detail: 'the permission turn has ended' }
        }
        session.interactions.delete(interactionId)
        session.answered.add(interactionId)
        emit(
          session,
          {
            t: 'interaction',
            ev: {
              ev: 'answered',
              id: interactionId,
              answeredBy: options?.principal?.kind === 'agent' ? 'superagent' : 'human',
              at: new Date(host.now()).toISOString(),
            },
          },
          'live',
        )
        if (session.interactions.size > 0) publishPermissionState(session)
        else foldState(session, { kind: 'activity' })
        return { ok: true }
      },
      async interactions(): Promise<readonly PendingInteraction[]> {
        return [...session.interactions.values()]
      },
      events(after: EventStreamStart): AsyncIterable<RuntimeEvent> {
        return createRuntimeEventStream(after, {
          get log() {
            return session.log
          },
          get wakers() {
            return session.wakers
          },
          currentSeq: () => session.seq,
          isDisposed: () => session.disposed,
        })
      },
      async watch(level: 'coarse' | 'fine'): Promise<() => void> {
        session.watchers.set(level, (session.watchers.get(level) ?? 0) + 1)
        let released = false
        return () => {
          if (released) return
          released = true
          const count = (session.watchers.get(level) ?? 1) - 1
          if (count <= 0) session.watchers.delete(level)
          else session.watchers.set(level, count)
        }
      },
      async state(): Promise<AgentRuntimeState> {
        return session.state
      },
      transcript: {
        history: (
          range: Omit<RuntimeHistoryRange, 'direction'> & {
            direction?: RuntimeHistoryRange['direction']
          },
        ): Promise<RuntimeHistoryPage> =>
          host.readHistory(
            {
              sessionId: session.sessionId,
              agentKind: session.agentKind,
              cwd: session.cwd,
              ...(session.resume ? { resume: session.resume } : {}),
            },
            range,
          ),
      },
      async attach(): Promise<AttachEndpoint | Refusal> {
        return refuse('unsupported', 'headless sessions have no terminal to attach')
      },
      lease: {
        async acquire(): Promise<SessionLease | Refusal> {
          return refuse('unsupported', 'no human terminal to take over on a headless session')
        },
        async release(): Promise<void> {},
        async state(): Promise<SessionLease | null> {
          return null
        },
      },
      async configure(request: ConfigureRequest): Promise<Refusal | { ok: true }> {
        if (session.disposed || session.ended) return refuse('not_running', 'session has ended')
        const declared = headlessCapabilities(session.agentKind).configure
        if (!declared.supported) return refuse('unsupported', declared.reason)
        const decision = decideConfigure({
          declared: declared.value,
          request,
          policy: session.sticky,
          checks: {
            model: noWhitespaceCheck('a model id'),
            // OpenCode variants can have account-defined names. The live
            // catalog and native adapter own the ladder, not the fallback list.
            effort: noWhitespaceCheck('a reasoning effort or native variant'),
          },
        })
        if (!('ok' in decision)) return decision
        // Sticky for the session, effective from the next turn: every headless
        // request carries the session's policy, so the change provably cannot
        // reach inside an open turn (capability says `next-turn` for the same
        // reason).
        session.sticky = { ...session.sticky, ...decision.policy }
        if (request.permissionMode !== undefined) {
          session.sticky.permissionMode = request.permissionMode
        }
        return { ok: true }
      },
      async usage(): Promise<UsageSnapshot | Refusal> {
        return refuse('unsupported', 'headless turns report no usage accounting')
      },
    }
  }

  function register(session: HeadlessDriverSession): AgentSessionHandle {
    sessions.set(session.sessionId, session)
    // Fresh handle per registration, stored ON the entry (POD-4512): the map
    // this replaces overwrote unconditionally too, so a re-register supersedes
    // rather than reuses.
    const handle = makeHandle(session)
    slots.set(session.sessionId, handle)
    return handle
  }

  function openSession(
    sessionId: SessionId,
    spec: SessionSpec,
    resume: ResumeRef | null,
  ): HeadlessDriverSession {
    const agentKind = spec.harness as AgentKind
    // Fail fast on a harness this build cannot drive headlessly — creating a
    // session that can never turn is worse than refusing.
    headlessNoTools(spec.harness)
    if (spec.initialPrompt !== undefined) {
      throw new DriverRefusalError(
        {
          reason: 'unsupported',
          detail: 'headless sessions take their first prompt as a turn, not at creation',
        },
        'headless create',
      )
    }
    return {
      harnessContext: spec.harnessContext,
      sessionId,
      agentKind,
      cwd: spec.workdir,
      label: spec.durableLabel ?? host.durableLabel(sessionId),
      resume,
      bindingVersion: 1,
      observerGeneration: 1,
      turnEpoch: 0,
      seq: 0,
      log: [],
      wakers: new Set(),
      watchers: new Map(),
      interactions: new Map(),
      answered: new Set(),
      state: {
        phase: 'idle',
        since: new Date(host.now()).toISOString(),
        nativeSubagentCount: 0,
        idle: { kind: 'done' },
      },
      sticky: {
        ...(spec.model.model !== undefined ? { model: spec.model.model } : {}),
        ...(spec.model.effort !== undefined ? { effort: spec.model.effort } : {}),
        ...(spec.toolPolicy !== undefined ? { toolPolicy: spec.toolPolicy } : {}),
        ...(spec.mcpServers.supported === true && spec.mcpServers.value.transport === 'inline'
          ? { mcpConfig: spec.mcpServers.value.config }
          : {}),
        ...(spec.executablePath !== undefined ? { executablePath: spec.executablePath } : {}),
      },
      posture: sessionPostureOf(spec),
      ended: false,
      disposed: false,
    }
  }

  async function createWithId(
    sessionId: SessionId,
    spec: SessionSpec,
  ): Promise<AgentSessionHandle> {
    if (sessions.has(sessionId)) {
      throw new DriverRefusalError(
        { reason: 'invalid_value', detail: `headless session '${sessionId}' already exists` },
        'headless create',
      )
    }
    const session = openSession(sessionId, spec, null)
    const handle = register(session)
    publishSnapshot(session)
    return handle
  }

  async function resumeWithId(
    sessionId: SessionId,
    ref: ResumeRef,
    spec: SessionSpec,
  ): Promise<AgentSessionHandle> {
    const existing = sessions.get(sessionId)
    if (existing && !existing.disposed && !existing.ended) {
      existing.resume = ref
      existing.bindingVersion += 1
      existing.observerGeneration += 1
      publishSnapshot(existing)
      try {
        host.bindHeadlessSession(sessionId, existing.agentKind, existing.cwd, ref.value)
        existing.boundResume = ref.value
      } catch (error) {
        log.warn('headless resume rebind failed', { err: error, sessionId })
      }
      const handle = slots.get(sessionId)
      if (!handle) throw new Error(`headless session '${sessionId}' lost its handle`)
      return handle
    }
    const session = openSession(sessionId, spec, ref)
    const handle = register(session)
    try {
      host.bindHeadlessSession(sessionId, session.agentKind, session.cwd, ref.value)
      session.boundResume = ref.value
    } catch (error) {
      log.warn('headless resume bind failed', { err: error, sessionId })
    }
    publishSnapshot(session)
    return handle
  }

  /** Rebind a SURVIVING session after a supervisor restart. Matches on the
   *  exact durable label — a prefix or heuristic match here adopts the wrong
   *  process, which is worse than not adopting at all. Re-arm a surviving one-shot child's
   *  deadline even if no send ever arrives; a later send takes over the guard and performs the
   *  normal turn identity check and result replay inside `runHostedHeadlessTurn`. */
  async function adoptBinding(binding: SessionBinding): Promise<AgentSessionHandle> {
    if (binding.driver !== HEADLESS_DRIVER_ID) {
      throw new DriverRefusalError(
        {
          reason: 'invalid_value',
          detail: `headless adopt cannot take a '${binding.driver}' binding`,
        },
        'headless adopt',
      )
    }
    const expected = host.durableLabel(binding.sessionId)
    if (binding.process.key !== expected) {
      throw new DriverRefusalError(
        { reason: 'not_running', detail: 'exact process identity mismatch; refusing adopt' },
        'headless adopt',
      )
    }
    const existing = sessions.get(binding.sessionId)
    if (existing && !existing.disposed) {
      existing.bindingVersion += 1
      existing.observerGeneration += 1
      publishSnapshot(existing)
      if (binding.resume) {
        existing.resume = binding.resume
        try {
          host.bindHeadlessSession(
            existing.sessionId,
            existing.agentKind,
            existing.cwd,
            binding.resume.value,
          )
          existing.boundResume = binding.resume.value
        } catch (error) {
          log.warn('headless adopt rebind failed', { err: error, sessionId: existing.sessionId })
        }
      }
      emit(
        existing,
        { t: 'process', ev: { ev: 'adopted', bindingVersion: existing.bindingVersion } },
        'live',
      )
      const handle = slots.get(binding.sessionId)
      if (!handle) throw new Error(`headless session '${binding.sessionId}' lost its handle`)
      return handle
    }
    // A restart dropped the record but the label (and the harness conversation
    // behind the resume ref) survived: re-index the session so the next send
    // for the running turn finds it instead of minting a duplicate.
    const agentKind = binding.harness as AgentKind
    headlessNoTools(binding.harness)
    const session: HeadlessDriverSession = {
      sessionId: binding.sessionId,
      agentKind,
      cwd: binding.workdir,
      label: expected,
      resume: binding.resume,
      bindingVersion: binding.bindingVersion + 1,
      observerGeneration: 1,
      turnEpoch: 0,
      seq: 0,
      log: [],
      wakers: new Set(),
      watchers: new Map(),
      interactions: new Map(),
      answered: new Set(),
      state: {
        phase: 'idle',
        since: new Date(host.now()).toISOString(),
        nativeSubagentCount: 0,
        idle: { kind: 'done' },
      },
      sticky: {},
      // An adopted session's spec is not in hand: its turns run on the default.
      posture: DEFAULT_SESSION_POSTURE,
      ended: false,
      disposed: false,
    }
    const handle = register(session)
    session.adoptedTurnDeadline = rearmHostedTurnDeadline(
      { owner: host.engines(), now: () => host.now() },
      session.label,
    )
    await session.adoptedTurnDeadline.ready
    if (binding.resume) {
      try {
        host.bindHeadlessSession(session.sessionId, agentKind, session.cwd, binding.resume.value)
        session.boundResume = binding.resume.value
      } catch (error) {
        log.warn('headless adopt rebind failed', { err: error, sessionId: session.sessionId })
      }
    }
    publishSnapshot(session)
    emit(
      session,
      { t: 'process', ev: { ev: 'adopted', bindingVersion: session.bindingVersion } },
      'live',
    )
    return handle
  }

  function driverFor(harness: string): RuntimeDriver {
    // Partial on purpose: the generic one-shot cannot mint headless durable
    // identity (no digest, no turnId), so it would only refuse at the send —
    // the askAndAwait override below is the procedure this driver offers.
    const procedures: Partial<DriverProcedureOverrides> = {
      // The generic composition cannot name a headless turn: the durable
      // identity rides `TurnInput.id` on the wire, so the override carries it
      // into the procedure that owns the journal and the deadline, and returns
      // only the terminal event the override contract promises.
      askAndAwait: (handle, input, options) => {
        const turnId = input.id
        if (!turnId)
          return Promise.reject(
            new Error('headless askAndAwait requires TurnInput.id turn identity'),
          )
        return headlessAskAndAwait(handle, input, { ...options, turnId }).then(
          (outcome) => outcome.terminal,
        )
      },
    }
    return {
      id: HEADLESS_DRIVER_ID,
      harness,
      family: 'server',
      // Per-harness: claude-code opens structured permission asks and (like
      // codex) ships a locatable native transcript; other harnesses declare
      // both gaps as `unsupported` rather than a silent absence.
      capabilities: () => headlessCapabilities(harness),
      create: (spec) => createWithId(asSessionId(randomUUID()), spec),
      resume: (ref, spec) => resumeWithId(asSessionId(randomUUID()), ref, spec),
      adopt: (binding) => adoptBinding(binding),
      procedures,
    }
  }

  return {
    driverFor,
    contextIdentity(sessionId) {
      const session = sessions.get(sessionId)
      return session && !session.disposed
        ? { observerGeneration: session.observerGeneration, turnEpoch: session.turnEpoch }
        : undefined
    },
    observeContextPayload(sessionId, payload, causal) {
      const session = sessions.get(sessionId)
      if (session && !session.disposed && causal.observerGeneration === session.observerGeneration)
        contextFor(session).observe(payload, causal)
    },
    loseContext(sessionId) {
      const session = sessions.get(sessionId)
      if (session) contextFor(session).lost()
    },
    invalidateContext(sessionId) {
      const session = sessions.get(sessionId)
      if (session) contextFor(session).invalidate('reset')
    },
    handleFor: (sessionId) => slots.get(sessionId),
    bindings: () => [...sessions.values()].map(bindingFor),
    createWithId,
    resumeWithId,
    adopt: adoptBinding,
    acknowledge: (identity) =>
      runners.acknowledge(
        host.engines(),
        sessions.get(identity.sessionId)?.label ?? host.durableLabel(identity.sessionId),
        identity,
      ),
    clear: (sessionId) => {
      const session = sessions.get(sessionId)
      if (session) {
        contextFor(session).dispose()
        session.disposed = true
        session.adoptedTurnDeadline?.dispose()
        session.liveTurn?.handle.dispose?.()
        for (const wake of [...session.wakers]) wake()
      }
      sessions.delete(sessionId)
      // Forget the entry's handle WITHOUT destroying it (POD-4512).
      forgetDriver(sessionId)
    },
    dispose: () => {
      for (const session of sessions.values()) {
        contextFor(session).dispose()
        session.disposed = true
        session.adoptedTurnDeadline?.dispose()
        session.liveTurn?.handle.dispose?.()
        for (const wake of [...session.wakers]) wake()
        forgetDriver(session.sessionId)
      }
      sessions.clear()
    },
  }
}
