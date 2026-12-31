import { isDeepStrictEqual } from 'node:util'
import {
  type AgentRuntimeState,
  type AgentStateEvent,
  type AgentStateProvider,
  acceptAgentObservation,
  agentStateProviderFor,
  ClaudeCausalObserver,
  captureClaudeTranscript,
  carryAcrossRebuild,
  claudePromptHookFingerprint,
  claudeTranscriptSegmentId,
  declaredValue,
  type HarnessAccountScope,
  type HarnessAdapter,
  type HarnessContext,
  type HarnessObservation,
  type HarnessObservationLease,
  type HarnessObserveInput,
  type HarnessObserverHost,
  type HarnessProviderRebind,
  harnessAccount,
  harnessAdapterFor,
  initialAgentState,
  locateClaudeSessionFile,
  type ObservedAgentState,
  observeWithCodexProcessLease,
  parseClaudeTranscriptSegmentId,
  reduceAgentState,
  transcriptColorReaderFor,
  transcriptReceiptMapperFor,
  transcriptRecordMapperFor,
  transcriptRuntimeReaderFor,
  withStateChannelEvent,
} from '@podium/harness'
import { hookString } from '@podium/harness/adapters/shared/hook-fields'
import type { TerminalStateObservation } from '@podium/harness/driver/host'
import {
  createSharedStatTick,
  type StatTick,
  type TranscriptRecordMapper,
  type TranscriptTailer,
  tailTranscript,
} from '@podium/harness/store'
import { createLogger } from '@podium/logger'
import {
  type AgentKind,
  type AgentState,
  CLAUDE_CODE_HARNESS_KIND,
  type SessionId,
} from '@podium/model'
import type { DurableAttachment, ScreenReader } from '@podium/process/screen'
import type {
  AccessField,
  AgentInstruction,
  AgentObservation,
  AgentObservationAck,
  ObservationInputOrigin,
  ProviderCursor,
  ProviderRebindAck,
  ToolMount,
} from '@podium/protocol'
import { ObservationProvider, type SessionObservationCheckpointV1 } from '@podium/protocol'
import type {
  CausalEnvelope,
  ControlMessage,
  DaemonMessage,
  MachineReportBody,
} from '@podium/protocol/daemon'
import type { AgentStateOwner } from './agent-state'
import type { AgentDetails } from './agent-state/detail'
import {
  identityChanged,
  type ObservationCheckpointStore,
  observerIdentityOf,
  type StoredObservationLease,
} from './db'
import { createGitCapture, type SessionGitActivityOut } from './git-capture'
import { countTail, timeTask } from './loop-attribution'
import type { SessionBinding } from './session-binding'
import type { SessionFacts } from './session-facts'
import type { SessionTitles } from './session-titles'
import {
  createTerminalScreenObserver,
  type TerminalScreenObserver,
} from './terminal-screen-observer'
import type { SessionCwdTracker } from './worktree-resolve'

const log = createLogger('daemon:session')

/** A report the observers stored, as a test sees it: its kind as `type`, then its body. */
export type ObserverReport =
  | ({ type: 'sessionObserverIdentity' } & MachineReportBody<'sessionObserverIdentity'>)
  | ({ type: 'sessionProviderRebound' } & MachineReportBody<'sessionProviderRebound'>)

/**
 * A SESSION'S PROCESS START, as the daemon's start code takes it: the fields of a `spawn` frame
 * (the headless establish is the last sender of one), and what a `session.run` command adds
 * when it starts the process (POD-7758): the secret and the instructions of its start material,
 * and a first start's prompt. Those three never travel in a `spawn` frame.
 */
export type SpawnControl = Extract<ControlMessage, { type: 'spawn' }> & {
  access?: AccessField
  instructions?: AgentInstruction[]
  initialPrompt?: string
  /** The session's tool mounts, from the start material (POD-7776). */
  toolMounts?: ToolMount[]
}
export type ReattachControl = Extract<ControlMessage, { type: 'reattach' }>

export interface SessionObserverInit {
  /** Wait for the first PTY frame before seeding boot state (fresh spawn — the
   *  CLI isn't up yet); reattach seeds immediately (survivor is at its prompt). */
  seedOnFrame: boolean
  /** Freshness floor for spawn-time session discovery (grok/codex/opencode/cursor);
   *  omitted on reattach so discovery has no floor. */
  startedAtMs?: number
  /**
   * The session's pinned harness context (POD-6533): the observer reads the
   * folders the session's child writes from its `roots`. Spawn passes the one
   * the spec was built with; reattach passes the one the session holds or one
   * rebuilt from the current inventory. Absent for a shell, and for a survivor
   * whose harness left the inventory (the adapter's home-based default stands).
   */
  harnessContext?: HarnessContext
  /** The native id this spawn told the CLI to create under
   *  (capabilities.newSessionIdFlag). The session it names is the one the CLI is
   *  starting, so the observer binds it directly instead of polling for whatever
   *  appears in the cwd — which for grok is nothing at all until the first turn.
   *  Spawn-only; a reattach carries the recorded resume ref instead. [POD-386] */
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  newSessionId?: string
}

export interface SessionObserversDeps {
  /**
   * The observer looked at a session's transcript (POD-7681): `signature` names the lease and the
   * position it saw. The hibernation decider's readiness counts two looks in a row.
   */
  onLook?: (sessionId: SessionId, signature: string) => void
  contextIdentity?(
    sessionId: SessionId,
  ): Pick<CausalEnvelope, 'observerGeneration' | 'turnEpoch'> | undefined
  onContextPayload?(sessionId: SessionId, payload: unknown, causal: CausalEnvelope): void
  onContextReset?(sessionId: SessionId): void
  onContextLost?(sessionId: SessionId): void
  /** The sole durable SessionBinding transition surface. */
  sessionBinding?: SessionBinding
  send(msg: DaemonMessage): void
  /** The observers' folded reading, handed to the terminal driver; the driver's state change
   *  events then reach the agent state owner (POD-7682). */
  onState?: (observation: TerminalStateObservation) => void
  /** The owner of each session's agent state, for what an agent reports itself (POD-9458). Absent
   *  (tests): only the old detection runs. */
  agentState?: Pick<AgentStateOwner, 'report' | 'readAgent'>
  agentDetails?: AgentDetails
  /** Each causal observation that passes its lease, handed to the terminal driver in process
   *  (POD-7682). It used to reach the driver as the `agentObservation` frame on its way to the
   *  server; nothing about it is sent now. */
  onObservation?: (observation: AgentObservation) => void
  /**
   * THE OBSERVER CHECKPOINTS, IN THE DAEMON DATABASE (POD-7682; ADR 15 D2, D4). The daemon runs
   * the acceptance check against these and stores an accepted checkpoint before the observer
   * handles the next hook. A changed observer identity is reported with it (POD-7757); the
   * machine report sender sends the reports.
   * Absent (tests that build the observers by hand), the observers keep them in memory; their
   * reports still reach `reportStored`.
   */
  checkpoints?: ObservationCheckpointStore
  /** For tests: each report stored with a fence, a checkpoint or a rebind, as `{ type: kind, ...body }`. */
  reportStored?: (report: ObserverReport) => void
  /** Test/embedding override; production creates one ticker for this registry. */
  statTick?: StatTick
  /** Discovery homeDir override (tests / isolated HOME). */
  homeDir?: string | undefined
  /**
   * The account a harness kind's sessions run under, for an observer that has
   * no session context (a survivor whose harness left the inventory, a
   * headless bind) (POD-6536). Production names the credential home and the
   * settled command env; absent (tests), the default folders under `homeDir`.
   */
  accountFor?: (kind: AgentKind) => HarnessAccountScope
  /** Product-owned transcript authority root, distinct from the harness account home. */
  transcriptRoot?: string | undefined
  /** A live transcript tail appended — mark the file dirty for the active index refresh. */
  onTranscriptDirty(path: string): void
  /** The hook payload's live cwd — feeds the session cwd tracker. */
  cwdTracker: Pick<SessionCwdTracker, 'onHookCwd'>
  /** A git attribution for a session, for its terminal driver (POD-8004). Absent (tests): dropped. */
  onGitActivity?: (activity: SessionGitActivityOut) => void
  /** Test/embedding override for the otherwise canonical harness registry. */
  harnessAdapterFor?: typeof harnessAdapterFor
  /** Test seam for deterministically fencing an in-flight Claude bootstrap capture. */
  captureClaudeTranscript?: typeof captureClaudeTranscript
  /** Persist and replay an exact process-derived Codex P→T binding until acked. */
  onExactCodexBinding?: (sessionId: SessionId, nativeId: string) => Promise<void>
  /** Paces each tail's FIRST backfill read (the expensive part of a reattach
   *  burst) — narrow concurrency, and held until the burst's bridge wiring has
   *  settled (POD-612). Omitted (tests) = seeds run immediately. */
  tailSeedGate?: (fn: () => Promise<void>) => Promise<void>
  /** A provider saw an explicit login-success line in its native terminal. */
  onAuthSignal?: (sessionId: SessionId) => void
  /** This session's shared TerminalScreen model (P2c): the observer reads it
   *  instead of constructing a second emulator. Omitted (tests) = the observer
   *  mirrors into its own emulator exactly as before. */
  sharedScreenFor?: (sessionId: SessionId) => ScreenReader | undefined
  /** Test override for {@link CLAUDE_INTERRUPT_SETTLE_MS}. */
  interruptSettleMs?: number
  /** Type into this session's terminal, as a person at its keyboard would. Omitted
   *  = the daemon cannot, and a stopped prompt Claude put back stays there. */
  writeInput?: (sessionId: SessionId, bytes: string) => void
  /** Every title a session's terminal sets, from both sources (POD-7671): filtered and
   *  reported only when the stable title changed. Omitted (tests): titles are dropped. */
  titles?: SessionTitles
  /** The model, mode and colour the observers read (POD-8002): kept as report values, sent on no
   *  other path. Omitted (tests): they are dropped. */
  facts?: Pick<SessionFacts, 'model' | 'mode' | 'color'>
}

/** The reattach message's recorded-path evidence; spawns don't carry one. */
export function pathHintOf(msg: SpawnControl | ReattachControl): string | undefined {
  return 'pathHint' in msg ? msg.pathHint : undefined
}

export type SessionObservers = ReturnType<typeof createSessionObservers>

/**
 * Hold before emitting a transition INTO phase `idle` on the wire.
 * Delivery fires on idle; a false-idle beat causes premature mid-turn
 * injection. Title quiet-window uses 500ms (apps/server title-filter); we sit
 * slightly longer in the design's 500–1500ms range for delivery safety.
 * [docs/agent-comms-target.html §04c]
 */
export const IDLE_TRANSITION_DEBOUNCE_MS = 1000

/**
 * How long after Podium sends Claude its Stop key the daemon looks for the stop
 * Claude leaves no record of — a turn taken back before any output (POD-4633).
 * Claude reacts to Esc within ~100 ms; the margin keeps a turn that ended on its
 * own a moment earlier with its own Stop, whose verdict is the richer one.
 * Re-read a few times, in case the screen had not repainted yet.
 */
export const CLAUDE_INTERRUPT_SETTLE_MS = 1_500
const CLAUDE_INTERRUPT_PROBES = 3

/**
 * A turn stopped before any output hands its prompt back to Claude's input box,
 * where the next message would be typed after it and sent as one (POD-4651).
 * Ctrl-U deletes one screen row of the box per press, and joins two rows on the
 * next, so two per row clears it; on an empty box it does nothing. (Esc Esc
 * clears in one go but opens Claude's Rewind menu on an empty box.) The screen
 * is re-read after each try, since the box must be seen empty before the turn
 * may end.
 */
const CLAUDE_CLEAR_INPUT_ROW = '\x15\x15'
const CLAUDE_WITHDRAW_TRIES = 3
const CLAUDE_WITHDRAW_SETTLE_MS = 300

/** A request to look for a user interrupt, queued behind the hooks on the same
 *  causal chain so it can never overtake one. `rewoundEpoch` is set only for a
 *  Stop Podium sent itself: the epoch that was open when it went out. */
const CLAUDE_INTERRUPT_PROBE = Symbol('claude-interrupt-probe')
type ClaudeInterruptProbe = { [CLAUDE_INTERRUPT_PROBE]: true; rewoundEpoch?: number }
const isClaudeInterruptProbe = (payload: unknown): payload is ClaudeInterruptProbe =>
  typeof payload === 'object' && payload !== null && CLAUDE_INTERRUPT_PROBE in payload

const MAX_EARLY_SCREEN_BYTES = 256 * 1024

/**
 * Whether two cursors are the same position: the same segment and components. The predecessor is
 * how a position was reached, not where it is: the first bootstrap after a transcript changed
 * names one, and every later bootstrap of the same segment does not (POD-9290).
 */
function samePosition(a: ProviderCursor, b: ProviderCursor): boolean {
  return a.segmentId === b.segmentId && isDeepStrictEqual(a.components, b.components)
}

/**
 * All per-session observation state the daemon holds: agent-state trackers
 * (hook/observer events folded by the reducer), live transcript tails, and one
 * harness observation per session. The host is GENERIC (#249): everything
 * per-agent — what to watch, when a session id is known, which file to tail,
 * the hook re-pin policy — lives in the harness adapter's `observer`; this
 * factory owns the maps and the wire, so spawn, reattach, headless bind, hook
 * ingest, kill and dispose all mutate the SAME registry.
 */
export function createSessionObservers(deps: SessionObserversDeps) {
  const { send } = deps
  // Both title sources, the PTY's title sequence and the observer's reading, go through the one
  // filter and the one `sessionTitle` value (POD-7671).
  const titleSeen: SessionTitles['seen'] = (sessionId, agentKind, title, source) =>
    deps.titles?.seen(sessionId, agentKind, title, source)
  // Git attribution capture [POD-98]: brackets shell tool calls with HEAD reads.
  const gitCapture = createGitCapture({ send: (activity) => deps.onGitActivity?.(activity) })
  const adapterForKind = deps.harnessAdapterFor ?? harnessAdapterFor
  // One timer fans out every transcript/native-state stat poll in this daemon;
  const captureTranscript = deps.captureClaudeTranscript ?? captureClaudeTranscript
  // observer lifecycle only adds/removes callbacks.
  const statTick = deps.statTick ?? createSharedStatTick()
  // TEST SEAM DEFAULT: production always passes `accountFor`. A test that names
  // no home reads the folders under the process's own HOME, as it always has.
  const accountFor =
    deps.accountFor ??
    ((kind: AgentKind): HarnessAccountScope =>
      harnessAccount(kind, deps.homeDir ?? process.env.HOME ?? '/', {}))
  const trackers = new Map<
    string,
    {
      provider: AgentStateProvider
      state: ObservedAgentState
      observerGeneration: number
      bindingVersion: number
    }
  >()
  const screenObservers = new Map<SessionId, TerminalScreenObserver>()
  const earlyScreenFrames = new Map<SessionId, { frames: Uint8Array[]; bytes: number }>()
  // Per-session pending →idle wire emissions. Cancelled on non-idle transition
  // or session teardown so timers never leak across sessions.
  const pendingIdleEmits = new Map<SessionId, ReturnType<typeof setTimeout>>()
  // Live structured-transcript tails, keyed by Podium session id. Adapters point
  // the tail at their harness's live file (claude via hook payloads and the
  // resume-transcript bootstrap; grok/codex/cursor once their observer learns
  // the harness session id), so reattached chat gets history before new activity.
  const tails = new Map<SessionId, TranscriptTailer>()
  const nativeSessionIds = new Map<SessionId, string>()
  const tailSessionIds = new Map<SessionId, string>()
  // One live observation per session — the adapter-owned watch over the
  // harness's native session store (state observers, tail bootstrap, and for
  // codex the hook re-pin policy). The adapter rides along so the hook ingest
  // can resolve the session's resumeKind and record mapper without per-agent
  // branches.
  const observations = new Map<
    SessionId,
    {
      adapter: HarnessAdapter
      contextLifetime: { active: boolean }
      observation: HarnessObservation
      /** The account the session runs under (POD-6536): hook translation
       *  reads its folders, never the daemon's HOME. */
      account: HarnessAccountScope
    }
  >()
  type CausalLease = HarnessObservationLease & {
    /** The process was running before this lease: a restarted daemon took it over. */
    adopted?: boolean
    cwd: string
  }
  type ClaudeCausalTracker = {
    sessionId: SessionId
    observerGeneration: number
    /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
    providerSessionId: string
    transcriptPath: string
    observer: ClaudeCausalObserver
    bootstrapTransitionId: string
    bootstrapCursor: AgentObservation['providerCursor']
    awaitingBootstrapAck: boolean
    bufferedHooks: unknown[]
    processing: Promise<void>
    acceptedCursor: AgentObservation['providerCursor'] | null
    pendingObservation: AgentObservation | null
    confirming: boolean
    stopConfirmationPoll?: () => void
    interruptTimer?: ReturnType<typeof setTimeout>
    /** The stopped turn whose prompt the daemon already saw back in Claude's box
     *  and began clearing: a later probe that finds the box empty may end it. */
    withdrawnEpoch?: number
    /** The process was running before this lease: a restarted daemon took it over. */
    adopted?: boolean
  }
  const causalLeases = new Map<string, CausalLease>()
  /**
   * WHAT THE AGENT REPORTS ITSELF (POD-9458): one reducer per terminal connection of a harness
   * that has one, fed with the terminal's status records and the raw hooks. It runs beside the old
   * detection, which goes on telling the terminal driver when turns start and end. Until the first
   * record arrives it says nothing, and an agent that never reports keeps the old detection.
   */
  const statusSources = new Map<
    SessionId,
    { attachment: DurableAttachment; onHook(payload: Record<string, unknown>): void; stop(): void }
  >()
  const claudeCausal = new Map<string, ClaudeCausalTracker>()
  /**
   * A provider rebind the daemon decided and whose answer the observer has not taken yet (one
   * microtask, POD-7682). Observations made meanwhile wait here and are emitted under the new
   * binding; a second rebind asked meanwhile is queued behind it.
   */
  const pendingRebinds = new Map<
    SessionId,
    {
      request: HarnessProviderRebind
      observerGeneration: number
      bindingVersion: number
      bufferedObservations: AgentObservation[]
      queuedRebinds: HarnessProviderRebind[]
    }
  >()
  /**
   * THE OBSERVER CHECKPOINTS (POD-7682). The daemon database's, or, for observers built without
   * one (tests), a map whose reports carry what the database's would, sent nowhere but
   * `reportStored`.
   */
  const checkpoints: ObservationCheckpointStore =
    deps.checkpoints ??
    (() => {
      const rows = new Map<string, StoredObservationLease>()
      const write = (lease: StoredObservationLease) => {
        const changed = identityChanged(rows.get(lease.sessionId), lease)
        rows.set(lease.sessionId, lease)
        return changed && lease.bindingVersion >= 1 && lease.observerGeneration >= 1
          ? observerIdentityOf(lease)
          : undefined
      }
      return {
        read: (sessionId) => rows.get(sessionId),
        fence: (lease) => write(lease),
        accept: (lease, checkpoint) => write({ ...lease, checkpoint }),
        rebind: (rebound) => ({
          rebound: { ...rebound } as MachineReportBody<'sessionProviderRebound'>,
          identity: write({
            sessionId: rebound.sessionId,
            provider: rebound.provider,
            providerSessionId: rebound.nextProviderSessionId,
            bindingVersion: rebound.bindingVersion,
            observerGeneration: rebound.observerGeneration,
            checkpoint: null,
          }),
        }),
      }
    })()
  /** A report stored with its row, shown to a test that asks. */
  const reportStored = (
    type: ObserverReport['type'],
    body: MachineReportBody<'sessionObserverIdentity' | 'sessionProviderRebound'> | undefined,
  ): void => {
    if (body) deps.reportStored?.({ type, ...body } as ObserverReport)
  }
  const pendingClaudeOrigins = new Map<string, ObservationInputOrigin[]>()
  const MAX_PENDING_CLAUDE_ORIGINS = 64
  const claudeStarting = new Map<string, unknown[]>()
  /**
   * The stored state each session's observer last started over from (POD-9290). A start over is a
   * file search, a transcript read and a verdict with no pause between them, so one that is
   * refused again from the same state would run for ever at half the daemon's main thread.
   */
  const claudeStartedOverFrom = new Map<SessionId, string>()
  /** What a fresh Claude spawn is assumed to be before its first hook — read
   *  by `trackedState` only, never folded into the tracker (POD-4663). */
  const freshBootIdle = new Map<SessionId, AgentRuntimeState>()
  /** Assume a CLI that never took a prompt is at its prompt, for THIS daemon
   *  only, while its tracker still knows nothing (POD-4663, POD-2253, POD-7961). */
  const holdBootIdle = (sessionId: SessionId): void => {
    const tracker = trackers.get(sessionId)
    if (tracker?.state.phase !== 'unknown') return
    freshBootIdle.set(
      sessionId,
      reduceAgentState(
        tracker.state,
        withStateChannelEvent({ kind: 'session_started' }, 'classifier'),
        new Date().toISOString(),
      ),
    )
  }
  const pendingBindingHooks = new Map<string, Map<string, unknown>>()
  /**
   * THE OBSERVER'S SECOND LOOKS (POD-7681): an unchanged live poll of a session's transcript at
   * the same position. They feed the hibernation decider's "ready to park" (`onLook`) and stay
   * on the daemon; the server is told nothing (POD-7757). A Claude look captures the transcript,
   * so its attempts are limited to two a minute for one unchanged position.
   */
  const lookStates = new Map<
    string,
    {
      signature: string
      attempted: number
      lastAttemptedAt: number
    }
  >()

  const lookSignature = (
    sessionId: SessionId,
    providerCursor: AgentObservation['providerCursor'],
  ): string | undefined => {
    const lease = causalLeases.get(sessionId)
    if (!lease) return undefined
    return JSON.stringify({
      provider: lease.provider,
      providerSessionId: lease.providerSessionId,
      bindingVersion: lease.bindingVersion,
      observerGeneration: lease.observerGeneration,
      providerCursor,
    })
  }

  const isLookDue = (
    sessionId: SessionId,
    providerCursor: AgentObservation['providerCursor'],
  ): boolean => {
    const signature = lookSignature(sessionId, providerCursor)
    if (!signature) return false
    const prior = lookStates.get(sessionId)
    return !(
      prior?.signature === signature &&
      prior.attempted >= 2 &&
      Date.now() - prior.lastAttemptedAt < 60_000
    )
  }

  const recordLookAttempt = (
    sessionId: SessionId,
    providerCursor: AgentObservation['providerCursor'],
  ): void => {
    const signature = lookSignature(sessionId, providerCursor)
    if (!signature) return
    const prior = lookStates.get(sessionId)
    const state =
      prior?.signature === signature ? prior : { signature, attempted: 0, lastAttemptedAt: 0 }
    const now = Date.now()
    const attempted =
      state.attempted >= 2 && now - state.lastAttemptedAt >= 60_000 ? 1 : state.attempted + 1
    lookStates.set(sessionId, { ...state, attempted, lastAttemptedAt: now })
  }

  /** The observer looked again and found the session where it was. */
  const looked = (
    sessionId: SessionId,
    providerCursor: AgentObservation['providerCursor'],
  ): void => {
    const signature = lookSignature(sessionId, providerCursor)
    if (!signature) return
    deps.onLook?.(sessionId, signature)
  }

  /**
   * THE ACCEPTANCE CHECK, WHERE THE OBSERVATION IS MADE (POD-7682; ADR 15 D3). The shared pure
   * check (`acceptAgentObservation`) runs against the checkpoint this daemon stores. An accepted
   * checkpoint is stored before the verdict goes back to the observer, so the next hook is
   * handled from it. The checkpoint stays here; only a changed observer identity (the provider
   * session id learned after the start) is reported, in the same transaction (POD-7757).
   * Nothing waits for the server: a report waits in the database and is sent when the link is
   * up.
   *
   * The verdict reaches the observer one microtask later, as the server's answer used to, so the
   * observers keep handling one observation at a time without being re-entered from inside
   * their own emit.
   */
  const acceptObservation = (
    lease: CausalLease,
    observation: AgentObservation,
  ): ReturnType<typeof acceptAgentObservation>['kind'] => {
    const sessionId = observation.podiumSessionId
    const stored = checkpoints.read(sessionId)
    const checkpoint =
      stored &&
      stored.provider === lease.provider &&
      stored.bindingVersion === lease.bindingVersion &&
      stored.checkpoint?.podiumSessionId === sessionId
        ? stored.checkpoint
        : null
    const leaseIdentity = {
      provider: lease.provider,
      providerSessionId: lease.providerSessionId,
      bindingVersion: lease.bindingVersion,
      observationGeneration: lease.observerGeneration,
    }
    const outcome = acceptAgentObservation(
      checkpoint,
      leaseIdentity,
      observation,
      new Date().toISOString(),
    )
    try {
      if (outcome.kind !== 'rejected') {
        reportStored(
          'sessionObserverIdentity',
          checkpoints.accept(
            {
              sessionId,
              provider: lease.provider,
              providerSessionId: outcome.checkpoint.providerSessionId ?? lease.providerSessionId,
              bindingVersion: lease.bindingVersion,
              observerGeneration: lease.observerGeneration,
            },
            outcome.checkpoint,
          ),
        )
      }
    } catch (error) {
      // The checkpoint could not be stored (the disk is full; the store logs the cause). The
      // observer still gets the verdict and goes on: refusing would only make it boot again
      // into the same full disk. What is lost is the position after a restart, which then
      // replays from the last stored checkpoint.
      log.error('observation checkpoint not stored', {
        sessionId,
        transitionId: observation.transitionId,
        err: error,
      })
    }
    const ack: AgentObservationAck =
      outcome.kind === 'rejected'
        ? {
            sessionId,
            observerGeneration: observation.observerGeneration,
            bindingVersion: observation.bindingVersion,
            transitionId: observation.transitionId,
            result: 'rejected',
            rejectionReason: outcome.rejectionReason,
            ...(checkpoint?.providerCursor ? { acceptedCursor: checkpoint.providerCursor } : {}),
            checkpoint,
          }
        : {
            sessionId,
            observerGeneration: observation.observerGeneration,
            bindingVersion: observation.bindingVersion,
            transitionId: observation.transitionId,
            result: outcome.kind,
            acceptedCursor: outcome.checkpoint.providerCursor,
            checkpoint: outcome.checkpoint,
          }
    queueMicrotask(() => onObservationAck(ack))
    return outcome.kind
  }

  const emitObservation = (sessionId: SessionId, observation: AgentObservation): void => {
    const pending = pendingRebinds.get(sessionId)
    if (pending) {
      pending.bufferedObservations.push(observation)
      return
    }
    const lease = causalLeases.get(sessionId)
    if (
      !lease ||
      observation.podiumSessionId !== sessionId ||
      observation.provider !== lease.provider ||
      observation.observerGeneration !== lease.observerGeneration ||
      observation.bindingVersion !== lease.bindingVersion ||
      (lease.providerSessionId !== null &&
        observation.providerSessionId !== lease.providerSessionId)
    )
      return
    // THE CHECK COMES FIRST (POD-7682). A live observation the daemon's check refuses (a replay
    // of one accepted before a restart, a stale or out-of-order one) never reaches the driver,
    // so its turn event is not published twice. A bootstrap snapshot reaches it either way: it
    // carries no turn event, and a driver started after a restart learns the phase from it.
    if (acceptObservation(lease, observation) === 'rejected' && observation.provenance === 'live')
      return
    applyCausalAgentState(sessionId, observation.state)
    deps.onObservation?.(observation)
  }

  async function applyClaudeHook(causal: ClaudeCausalTracker, payload: unknown): Promise<void> {
    if (causal.pendingObservation) {
      causal.bufferedHooks.push(payload)
      return
    }
    if (isClaudeInterruptProbe(payload)) {
      await applyClaudeInterruptProbe(causal, payload)
      return
    }
    // A prompt Claude queued and then ran as a turn of its own opens no epoch by
    // any hook (POD-4878): its transcript record proves it, and the hook that
    // named it is applied to that turn once the opening is acked.
    const opened = await causal.observer.observePromptTurn(payload)
    if (opened) {
      if (claudeCausal.get(causal.sessionId) !== causal) return
      causal.bufferedHooks.unshift(payload)
      causal.pendingObservation = opened
      emitObservation(opened.podiumSessionId, opened)
      return
    }
    const p = payload as Record<string, unknown>
    const path = typeof p.transcript_path === 'string' ? p.transcript_path : ''
    // An unreadable transcript costs this hook its POSITION, not its existence.
    // Dropping it here cost a session its whole turn: claude posts no
    // SessionStart at all, so the first hook a fresh session delivers is the
    // UserPromptSubmit, which becomes the bootstrap AND is replayed as the live
    // hook — and at that instant claude has not yet created the conversation's
    // .jsonl, so this capture throws. UserPromptSubmit is the only hook that
    // opens a turn epoch, so the drop left the epoch closed; the Stop that
    // arrived minutes later, once the file existed, was refused for having no
    // open epoch, and the phase sat at the bootstrap's `idle` through 80KB of
    // output. The hook is claude's own report of a lifecycle event and is
    // evidence on its own; the transcript only supplies a cursor boundary and
    // prompt-record evidence, and the observer already has a defined answer for
    // having neither. [POD-2810]
    let capture: Awaited<ReturnType<typeof captureClaudeTranscript>> | null = null
    try {
      capture = await captureTranscript(path)
    } catch {
      capture = null
    }
    const baseSegmentId = capture
      ? claudeTranscriptSegmentId(String(p.session_id), capture)
      : undefined
    const promptFingerprint = claudePromptHookFingerprint(payload)
    const promptEvidence =
      capture && promptFingerprint
        ? capture.prompts.findLast((prompt) => prompt.payloadFingerprint === promptFingerprint)
        : undefined
    const observation = await causal.observer.observeHook(
      payload,
      causal.observer.nextHookOffset(capture ? capture.boundary : null),
      undefined,
      baseSegmentId,
      promptEvidence
        ? {
            recordBoundary: promptEvidence.recordBoundary,
            payloadFingerprint: promptEvidence.payloadFingerprint,
          }
        : undefined,
    )
    // Claude re-buckets a conversation's JSONL when the session's cwd changes.
    // The observer follows the hook's path; the tracker has to follow too, or a
    // later reboot/live-confirmation would capture the file's old location and
    // bootstrap from a path that no longer exists [POD-390].
    causal.transcriptPath = causal.observer.currentTranscriptPath
    if (observation) {
      causal.pendingObservation = observation
      emitObservation(observation.podiumSessionId, observation)
      return
    }
    drainClaudeHooks(causal)
  }

  /**
   * A USER INTERRUPT FIRES NO HOOK (POD-4633): read the stop where Claude left
   * it. The transcript's closing interrupt record is proof on its own; a turn
   * taken back before any output left none, so it additionally needs a Stop
   * Podium sent and a screen with Claude's running marks gone. The observer owns
   * every decision about which turn the evidence may end.
   */
  async function applyClaudeInterruptProbe(
    causal: ClaudeCausalTracker,
    probe: ClaudeInterruptProbe,
  ): Promise<void> {
    // Read only the open turn's own range: Claude writes 100+ KB of attachment
    // records after each prompt, so a bounded tail cannot be trusted to hold it.
    const turnStart = causal.observer.openTurnStart
    let capture: Awaited<ReturnType<typeof captureClaudeTranscript>> | null = null
    if (turnStart !== null) {
      try {
        capture = await captureTranscript(causal.transcriptPath, { promptScanStart: turnStart })
      } catch {
        capture = null
      }
    }
    let observation: AgentObservation | null = null
    if (capture?.terminalInterrupt) {
      observation = causal.observer.observeInterrupt({
        kind: 'marker',
        ...capture.terminalInterrupt,
      })
    } else if (
      probe.rewoundEpoch !== undefined &&
      capture &&
      !capture.assistantOutputInRange &&
      causal.observer.openTurnEpoch === probe.rewoundEpoch &&
      (await withdrawRewoundPrompt(causal, probe.rewoundEpoch))
    ) {
      observation = causal.observer.observeInterrupt({
        kind: 'rewound',
        turnEpoch: probe.rewoundEpoch,
        answered: capture.assistantOutputInRange,
      })
    }
    if (observation && claudeCausal.get(causal.sessionId) === causal) {
      causal.pendingObservation = observation
      emitObservation(observation.podiumSessionId, observation)
      return
    }
    drainClaudeHooks(causal)
  }

  /**
   * Proof Claude took a stopped turn back, and the prompt it put back taken out
   * again (POD-4651): its running marks gone and the prompt sitting in its input
   * box, which the daemon then clears and watches go empty. Until the box is
   * empty the turn stays open, because ending it is what releases the next
   * message into that box. An empty box with no running marks proves nothing —
   * unless this daemon saw the prompt there and cleared it for the same turn.
   */
  async function withdrawRewoundPrompt(
    causal: ClaudeCausalTracker,
    epoch: number,
  ): Promise<boolean> {
    const { sessionId } = causal
    const screenObserver = screenObservers.get(sessionId)
    let screen = await screenObserver?.read()
    if (screen?.turnRunning !== false || screen.inputDraft === undefined) return false
    if (screen.inputDraft === '') return causal.withdrawnEpoch === epoch
    if (!deps.writeInput) return false
    causal.withdrawnEpoch = epoch
    const settleMs = Math.min(
      deps.interruptSettleMs ?? CLAUDE_INTERRUPT_SETTLE_MS,
      CLAUDE_WITHDRAW_SETTLE_MS,
    )
    for (let tries = 0; tries < CLAUDE_WITHDRAW_TRIES; tries++) {
      const rows = screen.inputDraft.split('\n').length
      deps.writeInput(sessionId, CLAUDE_CLEAR_INPUT_ROW.repeat(rows))
      await new Promise((resolve) => setTimeout(resolve, settleMs))
      screen = await screenObserver?.read()
      if (screen?.turnRunning !== false || screen.inputDraft === undefined) return false
      if (screen.inputDraft === '') return true
    }
    log.warn('claude kept a stopped prompt in its input box; the turn stays open', { sessionId })
    return false
  }

  const enqueueClaudeInterruptProbe = (sessionId: SessionId, rewoundEpoch?: number): void => {
    const causal = claudeCausal.get(sessionId)
    if (!causal) return
    const probe: ClaudeInterruptProbe = {
      [CLAUDE_INTERRUPT_PROBE]: true,
      ...(rewoundEpoch !== undefined ? { rewoundEpoch } : {}),
    }
    if (causal.awaitingBootstrapAck) causal.bufferedHooks.push(probe)
    else causal.processing = causal.processing.then(() => applyClaudeHook(causal, probe))
  }

  /** Podium sent this session its Stop key. Claude may take the turn back
   *  without leaving a record, so look at the screen once it has had time to. */
  const onInterruptRequested = (sessionId: SessionId): void => {
    // Grok's Stop hook is the cancel's earliest signal: its updates.jsonl
    // `turn_completed`/`cancelled` flush lands ~17s after Ctrl+C, while the
    // hook POST fires when the turn ends. Arm the adapter so that hook can
    // close the open epoch as interrupted on the causal path. No-op for
    // adapters without the method (Claude and the poll-only rest).
    observations.get(sessionId)?.observation.onInterruptRequested?.()
    const causal = claudeCausal.get(sessionId)
    if (!causal) return
    // A Stop right after the send is faster than the hook that opens the turn (POD-9618): then it
    // is the turn that opens while Claude settles, and the probe below still asks for its proof.
    let epoch = causal.observer.openTurnEpoch
    if (causal.interruptTimer !== undefined) clearTimeout(causal.interruptTimer)
    const settleMs = deps.interruptSettleMs ?? CLAUDE_INTERRUPT_SETTLE_MS
    let probes = 0
    const probeLater = (): void => {
      causal.interruptTimer = setTimeout(() => {
        causal.interruptTimer = undefined
        epoch ??= causal.observer.openTurnEpoch
        if (claudeCausal.get(sessionId) !== causal || causal.observer.openTurnEpoch !== epoch)
          return
        if (epoch !== null) enqueueClaudeInterruptProbe(sessionId, epoch)
        probes += 1
        if (probes < CLAUDE_INTERRUPT_PROBES) probeLater()
      }, settleMs)
      causal.interruptTimer.unref?.()
    }
    probeLater()
  }

  function drainClaudeHooks(causal: ClaudeCausalTracker): void {
    if (causal.awaitingBootstrapAck || causal.pendingObservation) return
    const payload = causal.bufferedHooks.shift()
    if (payload !== undefined) {
      causal.processing = causal.processing.then(() => applyClaudeHook(causal, payload))
    }
  }

  /** Where a Claude session's transcripts live: the account its observation
   *  runs under (POD-6536), else the Claude account for this daemon. */
  const claudeLocateAccount = (sessionId: SessionId) => {
    const account = observations.get(sessionId)?.account ?? accountFor(CLAUDE_CODE_HARNESS_KIND)
    return { homeDir: account.home, env: account.env }
  }

  const startClaudeCausal = async (
    sessionId: SessionId,
    payload: unknown,
    bufferInitialPayload = true,
  ): Promise<void> => {
    const lease = causalLeases.get(sessionId)
    const tracker = trackers.get(sessionId)
    const p = payload as Record<string, unknown> | null
    const providerSessionId = typeof p?.session_id === 'string' ? p.session_id : ''
    const transcriptPath = typeof p?.transcript_path === 'string' ? p.transcript_path : ''
    if (!lease || !tracker || !providerSessionId || !transcriptPath) {
      if (!lease || causalLeases.get(sessionId) === lease) claudeStarting.delete(sessionId)
      return
    }

    const checkpoint =
      lease.acceptedCheckpoint &&
      (lease.acceptedCheckpoint.providerSessionId === null ||
        lease.acceptedCheckpoint.providerSessionId === providerSessionId)
        ? lease.acceptedCheckpoint
        : undefined
    const acceptedCursor = checkpoint?.providerCursor
    const acceptedOffset = acceptedCursor?.components.transcript
    const acceptedIdentity = parseClaudeTranscriptSegmentId(acceptedCursor?.segmentId)
    const captureOptions =
      checkpoint && p?.hook_event_name !== 'UserPromptSubmit'
        ? {
            promptScanStart:
              acceptedIdentity && Number.isSafeInteger(acceptedOffset) ? (acceptedOffset ?? 0) : 0,
            ...(acceptedIdentity ? { promptScanIdentity: acceptedIdentity } : {}),
          }
        : {}
    // The path a bootstrap is handed can be stale: Claude re-buckets a
    // conversation's JSONL into ~/.claude/projects/<slug(cwd)>/ when the
    // session's cwd changes, and a reattach replays the last path this daemon
    // saw. Bootstrapping off the resulting "missing" capture is the worst
    // outcome available — boundary 0 means nothing is reclassified, so the
    // previous checkpoint's phase is carried forward verbatim and re-cemented
    // on every restart (POD-390: a session stuck at 'working' for a day). Sweep
    // for the conversation by its native id before accepting that fate.
    let effectivePath = transcriptPath
    let capture: Awaited<ReturnType<typeof captureClaudeTranscript>> | null = null
    try {
      capture = await captureTranscript(effectivePath, captureOptions)
    } catch {
      const located = await locateClaudeSessionFile({
        cwd: lease.cwd,
        resumeValue: providerSessionId,
        ...(acceptedIdentity?.path ? { pathHint: acceptedIdentity.path } : {}),
        ...claudeLocateAccount(sessionId),
      }).catch(() => null)
      if (located !== null && located !== effectivePath) {
        try {
          capture = await captureTranscript(located, captureOptions)
          effectivePath = located
        } catch {
          capture = null
        }
      }
    }
    capture ??= {
      boundary: 0,
      capturedSize: 0,
      path: effectivePath,
      device: 'missing',
      inode: 'missing',
      fileIdentity: 'missing',
      bootEvents: [{ kind: 'session_started' as const }],
      turnEvents: [],
      prompts: [],
      promptCount: 0,
      firstPrompt: null,
      latestPrompt: null,
      terminalInterrupt: null,
      assistantOutputInRange: false,
      compactedInRange: false,
    }
    const bootstrapOffset = capture.boundary
    // Capture is asynchronous; Spawn/Reattach may have replaced this exact
    // generation while I/O was in flight. A replacement tracker is not the
    // tracker this bootstrap was authorized to mutate.
    if (causalLeases.get(sessionId) !== lease || trackers.get(sessionId) !== tracker) return
    const baseSegmentId = claudeTranscriptSegmentId(providerSessionId, capture)
    const acceptedSameFile = Boolean(
      acceptedCursor &&
        acceptedIdentity &&
        acceptedIdentity.path === capture.path &&
        acceptedIdentity.device === capture.device &&
        acceptedIdentity.inode === capture.inode,
    )
    const acceptedSameSegment = Boolean(
      acceptedSameFile &&
        Number.isSafeInteger(acceptedOffset) &&
        bootstrapOffset >= (acceptedOffset ?? 0),
    )
    const segmentId =
      acceptedSameSegment && acceptedCursor
        ? acceptedCursor.segmentId
        : checkpoint
          ? `${baseSegmentId}:after:${checkpoint.lastTransitionId ?? 'checkpoint'}`
          : baseSegmentId
    const bootstrapAdvanced = Boolean(
      checkpoint &&
        (acceptedSameSegment ? bootstrapOffset > (acceptedOffset ?? 0) : bootstrapOffset > 0),
    )
    let gapPromptCount =
      bootstrapAdvanced && p?.hook_event_name !== 'UserPromptSubmit' ? capture.promptCount : 0
    // A UserPromptSubmit may reach us before Claude flushes its user record. Its
    // accepted checkpoint names the prompt, by its native id or else by the hook's
    // fingerprint; when that exact record appears after the cursor, consume it as
    // late evidence for the already-open epoch instead of manufacturing a
    // bootstrap epoch.
    let reconciledLatePrompt = false
    if (
      gapPromptCount > 0 &&
      checkpoint?.providerPromptId &&
      capture.firstPrompt &&
      (checkpoint.providerPromptId === capture.firstPrompt.promptId ||
        checkpoint.providerPromptId === `fingerprint:${capture.firstPrompt.payloadFingerprint}`)
    ) {
      gapPromptCount -= 1
      reconciledLatePrompt = true
    }
    const onlyUnflushedAcceptedPrompt =
      reconciledLatePrompt &&
      gapPromptCount === 0 &&
      capture.firstPrompt?.hasAssistantOutputAfter === false
    const latestPrompt = gapPromptCount > 0 ? capture.latestPrompt : null
    const bootstrapPromptOrigin = latestPrompt?.origin
    // The checkpoint keeps the state as observed on this machine, with its observation.
    let bootstrapState: ObservedAgentState =
      checkpoint?.turnState ?? initialAgentState(new Date().toISOString())
    if (
      !checkpoint ||
      (bootstrapAdvanced && (!onlyUnflushedAcceptedPrompt || capture.compactedInRange))
    ) {
      // Compaction continues the accepted turn. Fold its actual state evidence
      // over that checkpoint; a bounded tail's empty/default guess proves no
      // phase change and must not erase working or waiting state. The same holds
      // for a turn that was open when this process was adopted: a command that
      // runs through a daemon restart leaves its tool call as the newest record.
      // Never for a new process that resumes the conversation: it does nothing yet.
      const phase = checkpoint?.turnState.phase
      const openTurn =
        lease.adopted &&
        // Over, and held for its subagents only: its records say nothing new.
        !checkpoint?.turnState.awaitingSubagents &&
        (phase === 'working' || phase === 'compacting' || phase === 'needs_user')
      const sameTurn = checkpoint && gapPromptCount === 0 && (capture.compactedInRange || openTurn)
      bootstrapState = sameTurn
        ? {
            ...checkpoint.turnState,
            // Keep the accepted state, but the old observer's confidence must
            // not suppress evidence in this new transcript snapshot.
            stateSource: undefined,
            stateConfidence: undefined,
            stateObservedAt: undefined,
          }
        : initialAgentState(new Date().toISOString())
      const wholeTurn =
        !capture.compactedInRange && lease.adopted && (openTurn || latestPrompt !== null)
      for (const event of wholeTurn ? capture.turnEvents : capture.bootEvents) {
        if (sameTurn && event.kind === 'session_started') continue
        // The call a request is about can reach the file after the request.
        if (wholeTurn && sameTurn && phase === 'needs_user' && event.kind === 'activity') continue
        bootstrapState = reduceAgentState(bootstrapState, event, new Date().toISOString())
      }
      if (latestPrompt?.hasAssistantOutputAfter === false) {
        bootstrapState = reduceAgentState(
          initialAgentState(new Date().toISOString()),
          { kind: 'prompt_submitted' },
          new Date().toISOString(),
        )
      }
      // The rebuild above starts from zero and replays what the TRANSCRIPT
      // records, which is right for phase and turn boundaries and destructive
      // for everything else: live subagents (hook-only, and unrecoverable once
      // the identity list is gone) and accumulated working time (a rebuilt 0 is
      // a reseed, not a measurement). A reconnect runs this on essentially every
      // working session, so the loss is routine, not a rare race. Carry the
      // accepted checkpoint's share of the state back over it. [POD-1130]
      bootstrapState = carryAcrossRebuild(bootstrapState, checkpoint?.turnState)
    }
    // UserPromptSubmit is the causal boundary. Claude may append the prompt to
    // JSONL before posting the hook, so a tail classification at hook receipt
    // can already say working. Snapshot the pre-signal side of that boundary;
    // the buffered provider hook then owns the sole live working edge.
    if (
      p?.hook_event_name === 'UserPromptSubmit' &&
      (bootstrapState.phase === 'working' || bootstrapState.phase === 'compacting')
    ) {
      bootstrapState = reduceAgentState(
        bootstrapState,
        { kind: 'turn_completed' },
        new Date().toISOString(),
      )
    }
    const observer = new ClaudeCausalObserver({
      podiumSessionId: sessionId,
      observerGeneration: lease.observerGeneration,
      bindingVersion: lease.bindingVersion,
      providerSessionId,
      transcriptPath: effectivePath,
      transcriptSegmentId: segmentId,
      bootstrapState,
      ...(checkpoint ? { acceptedCheckpoint: checkpoint } : {}),
      bootstrapAdvanced,
      bootstrapPromptCount: gapPromptCount,
      ...(bootstrapPromptOrigin !== undefined ? { bootstrapPromptOrigin } : {}),
      bootstrapOffset,
    })
    for (const origin of pendingClaudeOrigins.get(sessionId) ?? [])
      observer.recordInputOrigin(origin)
    pendingClaudeOrigins.delete(sessionId)

    const snapshot = observer.bootstrap()
    if (!snapshot) return
    const causal: ClaudeCausalTracker = {
      sessionId,
      observerGeneration: snapshot.observerGeneration,
      providerSessionId,
      transcriptPath: effectivePath,
      observer,
      bootstrapTransitionId: snapshot.transitionId,
      bootstrapCursor: snapshot.providerCursor,
      awaitingBootstrapAck: true,
      bufferedHooks: claudeStarting.get(sessionId) ?? (bufferInitialPayload ? [payload] : []),
      processing: Promise.resolve(),
      acceptedCursor: null,
      pendingObservation: null,
      confirming: false,
    }
    if (causalLeases.get(sessionId) !== lease || trackers.get(sessionId) !== tracker) return
    claudeCausal.set(sessionId, causal)
    claudeStarting.delete(sessionId)
    emitObservation(sessionId, snapshot)
  }

  const authoritativeClaudeCheckpoint = (
    sessionId: SessionId,
    causal: ClaudeCausalTracker,
    msg: AgentObservationAck,
  ): SessionObservationCheckpointV1 | null => {
    const lease = causalLeases.get(sessionId)
    const checkpoint = msg.checkpoint
    // The family, not the name: only the claude-causal protocol mints
    // checkpoints this observer reboots from (one harness declares it, so
    // this reads the same fact through the capability).
    const causalProtocol =
      observations.get(sessionId)?.adapter.capabilities.observationProtocol === 'claude-causal'
    return lease &&
      checkpoint &&
      checkpoint.podiumSessionId === sessionId &&
      causalProtocol &&
      checkpoint.providerSessionId === causal.providerSessionId &&
      checkpoint.bindingVersion === lease.bindingVersion &&
      checkpoint.lifecycleObservationGeneration <= lease.observerGeneration
      ? checkpoint
      : null
  }

  const rebootClaudeFromCheckpoint = (
    sessionId: SessionId,
    causal: ClaudeCausalTracker,
    checkpoint: SessionObservationCheckpointV1,
  ): void => {
    const lease = causalLeases.get(sessionId)
    if (!lease) return
    causal.stopConfirmationPoll?.()
    claudeCausal.delete(sessionId)
    causalLeases.set(sessionId, {
      ...lease,
      providerSessionId: checkpoint.providerSessionId,
      acceptedCheckpoint: checkpoint,
    })
    // The durable snapshot subsumes every hook already seen. Replaying those
    // hooks as live would reopen an epoch or repeat terminal side effects.
    claudeStarting.set(sessionId, [])
    void startClaudeCausal(sessionId, {
      hook_event_name: 'SessionStart',
      session_id: causal.providerSessionId,
      transcript_path: causal.transcriptPath,
    })
  }

  const requestClaudeAuthorityRecovery = (
    sessionId: SessionId,
    causal: ClaudeCausalTracker,
    transitionId: string,
  ): void => {
    const lease = causalLeases.get(sessionId)
    if (!lease) return
    causal.stopConfirmationPoll?.()
    claudeStarting.set(sessionId, [
      {
        hook_event_name: 'SessionStart',
        session_id: causal.providerSessionId,
        transcript_path: causal.transcriptPath,
      },
    ])
    sendProviderRebind(sessionId, {
      nextProviderSessionId: causal.providerSessionId,
      resumeKind: 'claude-session',
      rebindId: `recover:${lease.observerGeneration}:${lease.bindingVersion}:${transitionId}`,
    })
  }

  /** The daemon's verdict on one observation ({@link acceptObservation}), for the observer that
   *  made it: only the exact live lease takes it. */
  function onObservationAck(msg: AgentObservationAck): void {
    const lease = causalLeases.get(msg.sessionId)
    if (!lease || msg.observerGeneration !== lease.observerGeneration) return
    if (msg.bindingVersion !== lease.bindingVersion) return
    const bound = observations.get(msg.sessionId)
    bound?.observation.onObservationAck?.(msg)
    const causal = claudeCausal.get(msg.sessionId)
    if (!causal) return
    if (msg.transitionId !== causal.bootstrapTransitionId || !causal.awaitingBootstrapAck) {
      const pending = causal.pendingObservation
      if (!pending || msg.transitionId !== pending.transitionId) return
      const duplicateLive =
        msg.result === 'rejected' &&
        msg.rejectionReason === 'duplicate_transition' &&
        msg.acceptedCursor !== undefined &&
        msg.acceptedCursor !== null &&
        samePosition(msg.acceptedCursor, pending.providerCursor)
      if (msg.result === 'rejected' && !duplicateLive) {
        const checkpoint = authoritativeClaudeCheckpoint(msg.sessionId, causal, msg)
        if (checkpoint) rebootClaudeFromCheckpoint(msg.sessionId, causal, checkpoint)
        else requestClaudeAuthorityRecovery(msg.sessionId, causal, msg.transitionId)
        return
      }
      causal.observer.acknowledgeCursor(msg.acceptedCursor)
      causal.pendingObservation = null
      if (msg.acceptedCursor !== undefined && msg.acceptedCursor !== null) {
        causal.acceptedCursor = msg.acceptedCursor
      }
      const checkpoint = authoritativeClaudeCheckpoint(msg.sessionId, causal, msg)
      if (checkpoint) {
        const current = causalLeases.get(msg.sessionId)
        if (current) causalLeases.set(msg.sessionId, { ...current, acceptedCheckpoint: checkpoint })
      }
      drainClaudeHooks(causal)
      return
    }
    const reconciledBootstrap =
      msg.result === 'rejected' &&
      msg.acceptedCursor !== undefined &&
      msg.acceptedCursor !== null &&
      (msg.rejectionReason === 'cursor_not_after_checkpoint' ||
        msg.rejectionReason === 'terminal_epoch_closed')
    const duplicateBootstrap =
      msg.result === 'rejected' &&
      msg.rejectionReason === 'duplicate_transition' &&
      msg.acceptedCursor !== undefined &&
      msg.acceptedCursor !== null &&
      samePosition(msg.acceptedCursor, causal.bootstrapCursor)
    if (msg.result === 'rejected' && !reconciledBootstrap && !duplicateBootstrap) {
      const checkpoint = authoritativeClaudeCheckpoint(msg.sessionId, causal, msg)
      const from = `${lease.observerGeneration}:${checkpoint?.lastTransitionId ?? 'none'}`
      if (claudeStartedOverFrom.get(msg.sessionId) !== from) {
        claudeStartedOverFrom.set(msg.sessionId, from)
        if (checkpoint) rebootClaudeFromCheckpoint(msg.sessionId, causal, checkpoint)
        else requestClaudeAuthorityRecovery(msg.sessionId, causal, msg.transitionId)
        return
      }
      // Refused twice from one state: go on from what is stored, and let the next hook decide.
      log.warn('observation refused again after a start over; going on from the stored state', {
        sessionId: msg.sessionId,
        reason: msg.rejectionReason,
        transcriptPath: causal.transcriptPath,
      })
    } else claudeStartedOverFrom.delete(msg.sessionId)
    causal.observer.acknowledgeCursor(msg.acceptedCursor)
    if (msg.acceptedCursor !== undefined && msg.acceptedCursor !== null) {
      causal.acceptedCursor = msg.acceptedCursor
    }
    if ((msg.result !== 'rejected' || duplicateBootstrap) && lease.providerSessionId === null) {
      causalLeases.set(msg.sessionId, { ...lease, providerSessionId: causal.providerSessionId })
    }
    const checkpoint = authoritativeClaudeCheckpoint(msg.sessionId, causal, msg)
    if (checkpoint) {
      const current = causalLeases.get(msg.sessionId)
      if (current) causalLeases.set(msg.sessionId, { ...current, acceptedCheckpoint: checkpoint })
    }
    causal.pendingObservation = null
    causal.awaitingBootstrapAck = false
    drainClaudeHooks(causal)
    // A turn inherited open may already have been interrupted — the tester's
    // restart re-derived Working from exactly that (POD-4633).
    if (causal.observer.openTurnEpoch !== null) enqueueClaudeInterruptProbe(msg.sessionId)
    if (!causal.stopConfirmationPoll) {
      causal.stopConfirmationPoll = statTick.subscribe(() => {
        if (causal.awaitingBootstrapAck || causal.confirming || !causal.acceptedCursor) return
        causal.confirming = true
        void causal.processing
          .then(async () => {
            if (
              causal.bufferedHooks.length > 0 ||
              causal.pendingObservation !== null ||
              !causal.acceptedCursor
            )
              return
            const cursor = causal.acceptedCursor
            // Stable Claude sessions used to capture and parse their transcript on
            // every shared 700 ms stat tick, only to discard the look here after the
            // expensive work. Gate the capture itself so the look rate limit also
            // bounds filesystem/syscall load across the session fleet.
            if (!isLookDue(msg.sessionId, cursor)) return
            recordLookAttempt(msg.sessionId, cursor)
            const identity = parseClaudeTranscriptSegmentId(cursor.segmentId)
            if (!identity) return
            const capture = await captureTranscript(causal.transcriptPath, {
              promptScanStart: cursor.components.transcript ?? 0,
              promptScanIdentity: identity,
            })
            if (
              identity.path === capture.path &&
              identity.device === capture.device &&
              identity.inode === capture.inode &&
              capture.capturedSize === capture.boundary &&
              capture.boundary >= (cursor.components.transcript ?? 0) &&
              !capture.prompts.some(
                (prompt) => prompt.recordBoundary > (cursor.components.transcript ?? 0),
              )
            ) {
              looked(msg.sessionId, cursor)
            }
          })
          .catch(() => {})
          .finally(() => {
            causal.confirming = false
          })
      })
    }
  }

  function cancelPendingRebind(sessionId: SessionId): void {
    pendingRebinds.delete(sessionId)
  }

  /**
   * THE AGENT REPLACED ITS PROVIDER SESSION (for example Codex `/new`), POD-7682. The daemon
   * decides it at once, by the rules the server's rebind used to apply: the same provider session
   * again changes nothing and hands back the stored checkpoint; another one advances the binding
   * version and the generation by one and clears the checkpoint. The new lease and its
   * `sessionProviderRebound` report are stored in one transaction, and observation goes on under
   * the new binding without waiting. The server checks that no other Podium session owns the new
   * provider session when the report arrives.
   */
  function sendProviderRebind(sessionId: SessionId, rebind: HarnessProviderRebind): void {
    const lease = causalLeases.get(sessionId)
    if (!lease) return
    const pending = pendingRebinds.get(sessionId)
    if (pending) {
      if (
        pending.request.rebindId !== rebind.rebindId &&
        !pending.queuedRebinds.some((queued) => queued.rebindId === rebind.rebindId)
      )
        pending.queuedRebinds.push(rebind)
      return
    }
    pendingRebinds.set(sessionId, {
      request: rebind,
      observerGeneration: lease.observerGeneration,
      bindingVersion: lease.bindingVersion,
      bufferedObservations: [],
      queuedRebinds: [],
    })
    const base = {
      sessionId,
      provider: lease.provider,
      rebindId: rebind.rebindId,
      priorObserverGeneration: lease.observerGeneration,
      priorBindingVersion: lease.bindingVersion,
      nextProviderSessionId: rebind.nextProviderSessionId,
      result: 'accepted' as const,
    }
    let ack: ProviderRebindAck
    if (lease.providerSessionId === rebind.nextProviderSessionId) {
      const stored = checkpoints.read(sessionId)
      ack = {
        ...base,
        providerSessionId: lease.providerSessionId,
        observerGeneration: lease.observerGeneration,
        bindingVersion: lease.bindingVersion,
        checkpoint:
          stored?.provider === lease.provider && stored.bindingVersion === lease.bindingVersion
            ? stored.checkpoint
            : (lease.acceptedCheckpoint ?? null),
      }
    } else {
      const rebound = {
        sessionId,
        provider: lease.provider,
        priorProviderSessionId: lease.providerSessionId,
        nextProviderSessionId: rebind.nextProviderSessionId,
        resumeKind: rebind.resumeKind,
        bindingVersion: lease.bindingVersion + 1,
        observerGeneration: lease.observerGeneration + 1,
      }
      try {
        const stored = checkpoints.rebind(rebound)
        reportStored('sessionProviderRebound', stored.rebound)
        reportStored('sessionObserverIdentity', stored.identity)
      } catch (error) {
        // Not stored (the disk is full; the store logs the cause). Observation follows the new
        // provider session anyway: the agent already moved there.
        log.error('provider rebind not stored', { sessionId, err: error })
      }
      ack = {
        ...base,
        providerSessionId: rebind.nextProviderSessionId,
        observerGeneration: rebound.observerGeneration,
        bindingVersion: rebound.bindingVersion,
        checkpoint: null,
      }
    }
    queueMicrotask(() => onProviderRebindAck(ack))
  }

  function onProviderRebindAck(msg: ProviderRebindAck): void {
    const lease = causalLeases.get(msg.sessionId)
    const pending = pendingRebinds.get(msg.sessionId)
    if (!lease || !pending) return
    if (
      msg.provider !== lease.provider ||
      msg.rebindId !== pending.request.rebindId ||
      msg.priorObserverGeneration !== lease.observerGeneration ||
      msg.priorBindingVersion !== lease.bindingVersion ||
      msg.nextProviderSessionId !== pending.request.nextProviderSessionId
    )
      return
    const acceptedAdvanced =
      msg.providerSessionId === msg.nextProviderSessionId &&
      msg.observerGeneration === pending.observerGeneration + 1 &&
      msg.bindingVersion === pending.bindingVersion + 1
    const acceptedUnchanged =
      msg.providerSessionId === msg.nextProviderSessionId &&
      lease.providerSessionId === msg.nextProviderSessionId &&
      msg.observerGeneration === pending.observerGeneration &&
      msg.bindingVersion === pending.bindingVersion
    if (msg.result === 'accepted' && !acceptedAdvanced && !acceptedUnchanged) return
    if (
      msg.result === 'rejected' &&
      (msg.observerGeneration < pending.observerGeneration ||
        msg.bindingVersion < pending.bindingVersion)
    )
      return
    cancelPendingRebind(msg.sessionId)
    const acceptedCheckpoint =
      msg.checkpoint &&
      msg.checkpoint.podiumSessionId === msg.sessionId &&
      msg.checkpoint.provider === msg.provider &&
      msg.checkpoint.providerSessionId === msg.providerSessionId &&
      msg.checkpoint.bindingVersion === msg.bindingVersion &&
      msg.checkpoint.lifecycleObservationGeneration <= msg.observerGeneration
        ? msg.checkpoint
        : null
    causalLeases.set(msg.sessionId, {
      provider: msg.provider,
      providerSessionId: msg.providerSessionId,
      observerGeneration: msg.observerGeneration,
      bindingVersion: msg.bindingVersion,
      acceptedCheckpoint,
      cwd: lease.cwd,
    })
    // A pending idle decision belongs to the old identity. The same private
    // screen/provider objects continue only under the acknowledged fence.
    cancelPendingIdleEmit(msg.sessionId)
    const tracker = trackers.get(msg.sessionId)
    if (tracker) {
      tracker.observerGeneration = msg.observerGeneration
      tracker.bindingVersion = msg.bindingVersion
    }
    lookStates.delete(msg.sessionId)
    observations.get(msg.sessionId)?.observation.onProviderRebindAck?.(msg)
    for (const observation of pending.bufferedObservations) {
      emitObservation(msg.sessionId, observation)
    }
    const bindingHooks = pendingBindingHooks.get(msg.sessionId)
    const pendingBindingHook =
      msg.providerSessionId === null
        ? undefined
        : (bindingHooks?.get(msg.providerSessionId) as Record<string, unknown> | undefined)
    if (pendingBindingHook) {
      const transcriptPath = pendingBindingHook.transcript_path
      const adapter = observations.get(msg.sessionId)?.adapter
      if (adapter && typeof transcriptPath === 'string' && transcriptPath) {
        ensureTranscriptTail(
          msg.sessionId,
          transcriptPath,
          adapter.kind,
          transcriptRecordMapperFor(adapter.kind) ?? (() => []),
          msg.providerSessionId ?? undefined,
        )
      }
      bindingHooks?.delete(msg.providerSessionId!)
      if (bindingHooks?.size === 0) pendingBindingHooks.delete(msg.sessionId)
    }
    const pendingClaude = claudeStarting.get(msg.sessionId)
    const pendingClaudeSessionId = (pendingClaude?.[0] as Record<string, unknown> | undefined)
      ?.session_id
    if (
      observations.get(msg.sessionId)?.adapter.capabilities.observationProtocol ===
        'claude-causal' &&
      typeof pendingClaudeSessionId === 'string'
    ) {
      claudeCausal.get(msg.sessionId)?.stopConfirmationPoll?.()
      claudeCausal.delete(msg.sessionId)
      if (pendingClaudeSessionId === msg.providerSessionId) {
        void startClaudeCausal(msg.sessionId, pendingClaude![0])
      } else {
        sendProviderRebind(msg.sessionId, pending.request)
      }
    }
    for (const queued of pending.queuedRebinds) sendProviderRebind(msg.sessionId, queued)
  }

  const recordInputOrigin = (
    sessionId: SessionId,
    origin: ObservationInputOrigin | undefined,
  ): void => {
    if (!origin) return
    const causal = claudeCausal.get(sessionId)
    if (causal) causal.observer.recordInputOrigin(origin)
    else {
      const pending = pendingClaudeOrigins.get(sessionId) ?? []
      pending.push(origin)
      if (pending.length > MAX_PENDING_CLAUDE_ORIGINS) pending.shift()
      pendingClaudeOrigins.set(sessionId, pending)
    }
  }

  // Live-tail SEED window (POD-613): the first read only refills the server's
  // gap-bridging per-session buffer (chat-capability flag, first-prompt title
  // fallback, knownPaths file-read hints) — clients page real history from the
  // server's item store (POD-9056). Sized to
  // match the 2000-item window the already-held reattach re-seed reads
  // (control/session.ts readSlice limit), so the two boot paths stay in step.
  const TAIL_SEED_WINDOW_BYTES = 2 * 1024 * 1024
  const TAIL_SEED_MAX_ITEMS = 2000

  const ensureTranscriptTail = (
    sessionId: SessionId,
    path: string,
    agentKind: string,
    recordToItems: TranscriptRecordMapper,
    resumeValue = nativeSessionIds.get(sessionId),
  ): void => {
    // Wait for native identity: a path fallback would split live and mirrored cursors.
    if (!resumeValue) return
    const existing = tails.get(sessionId)
    if (existing?.path === path && tailSessionIds.get(sessionId) === resumeValue) return
    existing?.stop()
    nativeSessionIds.set(sessionId, resumeValue)
    tailSessionIds.set(sessionId, resumeValue)
    // The agent's `/color` accent rides the same transcript tail. The extractor
    // is the adapter grammar's (POD-4471); absent ⇒ the tail observes no colour.
    const recordColor = transcriptColorReaderFor(agentKind)
    // Proof-only queue records ride the live tail and nothing else (POD-4905):
    // the terminal driver reads them as held receipts, and the frame sink
    // strips them before the delta leaves the machine.
    const recordReceipts = transcriptReceiptMapperFor(agentKind)
    // The wrapper keeps the grammar's turn-end reader, or Grok's answers would
    // lose their marker on the live tail alone (POD-4936).
    const liveRecordToItems: TranscriptRecordMapper = recordReceipts
      ? Object.assign(
          (record: unknown, previousRecord?: unknown) => [
            ...recordToItems(record, previousRecord),
            ...recordReceipts(record),
          ],
          recordToItems.endsTurn ? { endsTurn: recordToItems.endsTurn } : {},
        )
      : recordToItems
    const contextTracker = trackers.get(sessionId)
    const contextGeneration = contextTracker?.observerGeneration
    let contextDriverGeneration = deps.contextIdentity?.(sessionId)?.observerGeneration
    let contextTail: TranscriptTailer | undefined
    let tailEmitted = false
    const ownsContextTail = () => {
      const identity = deps.contextIdentity?.(sessionId)
      contextDriverGeneration ??= identity?.observerGeneration
      return (
        tails.get(sessionId) === contextTail &&
        identity !== undefined &&
        identity.observerGeneration === contextDriverGeneration &&
        trackers.get(sessionId) === contextTracker &&
        contextTracker?.observerGeneration === contextGeneration &&
        nativeSessionIds.get(sessionId) === resumeValue
      )
    }
    contextTail = tailTranscript(
      path,
      (items, meta) => {
        if (items.length === 0 && !meta.reset) return
        // Claude writes its interrupt record and fires no hook (POD-4633).
        if (items.some((item) => item.event === 'interrupt')) {
          enqueueClaudeInterruptProbe(sessionId)
        }
        countTail()
        // The per-batch delta publish (encode + ws send + dirty-mark) is
        // synchronous loop work — timed so a chatty transcript shows up in
        // the stall attribution.
        timeTask(`tailBatch(${items.length})`, () => {
          send({
            type: 'transcriptDelta',
            sessionId,
            items,
            ...(meta.tail ? { tail: meta.tail } : {}),
            ...(meta.reset ? { reset: true } : {}),
          })
          // The tail fired because this transcript file was appended to — mark it
          // dirty so the worker re-summarizes JUST it (coalesced, ~1s) and keeps the
          // search index near-real-time, instead of waiting for the periodic scan.
          deps.onTranscriptDirty(path)
        })
      },
      {
        resumeValue,
        onReset: () => {
          if (ownsContextTail()) deps.onContextReset?.(sessionId)
        },
        onRecord: (payload, source) => {
          const identity = deps.contextIdentity?.(sessionId)
          if (!source.at || !identity || !ownsContextTail()) return
          deps.onContextPayload?.(sessionId, payload, { ...source, at: source.at, ...identity })
        },
        recordToItems: liveRecordToItems,
        statTick,
        ...(recordColor ? { recordColor } : {}),
        // The colour, model + effort (assistant `message.model` / `effort`) and mode are report
        // values (POD-8002): an unchanged one stores and sends nothing.
        onColor: (color) => deps.facts?.color(sessionId, color),
        onModel: (model, effort) => deps.facts?.model(sessionId, model, effort),
        recordRuntime: transcriptRuntimeReaderFor(agentKind) ?? (() => ({})),
        onContextUsage: (percent, at) =>
          send({ type: 'agentContext', sessionId, percent, ...(at ? { at } : {}) }),
        // The mode the harness reports it is in (POD-6858 Task 11).
        onMode: (mode) => deps.facts?.mode(sessionId, mode),
        ...(deps.tailSeedGate ? { seedGate: deps.tailSeedGate } : {}),
        initialWindowBytes: TAIL_SEED_WINDOW_BYTES,
        maxInitialItems: TAIL_SEED_MAX_ITEMS,
        onStatus: (event) => {
          if (event.kind === 'first-emission') {
            tailEmitted = true
            log.info('transcript tail first emission', {
              sessionId,
              path: event.path,
              items: event.items,
              reset: event.reset,
            })
            return
          }
          // A new Claude session's file does not exist until its first
          // record (POD-9033): the tailer retries, and no context was lost.
          if (!tailEmitted && (event.error as { code?: unknown } | null)?.code === 'ENOENT') {
            log.debug('transcript tail file not created yet', { sessionId, path: event.path })
            return
          }
          if (ownsContextTail()) deps.onContextLost?.(sessionId)
          log.warn('transcript tail read failed', {
            sessionId,
            path: event.path,
            error: event.error,
          })
        },
      },
    )
    tails.set(sessionId, contextTail)
  }
  const stopTranscriptTail = (sessionId: SessionId): void => {
    tails.get(sessionId)?.stop()
    tails.delete(sessionId)
    tailSessionIds.delete(sessionId)
  }
  const cancelPendingIdleEmit = (sessionId: SessionId): void => {
    const timer = pendingIdleEmits.get(sessionId)
    if (timer === undefined) return
    clearTimeout(timer)
    pendingIdleEmits.delete(sessionId)
  }
  const applyTrackedState = (
    sessionId: SessionId,
    next: ObservedAgentState,
    handToDriver: boolean,
  ): void => {
    const tracker = trackers.get(sessionId)
    if (!tracker) return
    const prev = tracker.state
    if (isDeepStrictEqual(next, prev)) return
    tracker.state = next

    // Debounce only transitions INTO idle. Non-idle phases emit immediately
    // so working/needs_user/errored stay snappy; a false-idle beat must not
    // reach the wire (delivery fires on idle).
    if (next.phase === 'idle' && pendingIdleEmits.has(sessionId)) return
    const enteringIdle = prev.phase !== 'idle' && next.phase === 'idle'
    if (enteringIdle) {
      cancelPendingIdleEmit(sessionId)
      const timer = setTimeout(() => {
        pendingIdleEmits.delete(sessionId)
        const current = trackers.get(sessionId)?.state
        // Still tracked and still idle: apply the authoritative current state.
        if (trackers.get(sessionId) === tracker && current?.phase === 'idle') {
          if (handToDriver) {
            deps.onState?.({
              sessionId,
              state: current,
              observerGeneration: tracker.observerGeneration,
              bindingVersion: tracker.bindingVersion,
            })
          }
        }
      }, IDLE_TRANSITION_DEBOUNCE_MS)
      pendingIdleEmits.set(sessionId, timer)
      return
    }

    cancelPendingIdleEmit(sessionId)
    if (handToDriver) {
      deps.onState?.({
        sessionId,
        state: next,
        observerGeneration: tracker.observerGeneration,
        bindingVersion: tracker.bindingVersion,
      })
    }
  }

  const applyCausalAgentState = (sessionId: SessionId, next: AgentRuntimeState): void => {
    // The causal observation reaches the driver as an observation; this local
    // fold is solely for daemon consumers such as Draft Sync's idle injection gate.
    applyTrackedState(sessionId, next, false)
  }

  const applyAgentStateEvents = (sessionId: SessionId, events: AgentStateEvent[]): void => {
    for (const event of events) {
      const tracker = trackers.get(sessionId)
      if (!tracker) return
      const next = reduceAgentState(tracker.state, event, new Date().toISOString())
      if (next === tracker.state) continue
      applyTrackedState(sessionId, next, true)
    }
  }

  const stopStatus = (sessionId: SessionId): void => {
    statusSources.get(sessionId)?.stop()
    statusSources.delete(sessionId)
  }
  const startStatus = (
    sessionId: SessionId,
    adapter: HarnessAdapter | undefined,
    attachment: DurableAttachment,
  ): void => {
    // A fresh lease on a connection this daemon still holds: its reducer missed nothing.
    if (statusSources.get(sessionId)?.attachment === attachment) return
    stopStatus(sessionId)
    const owner = deps.agentState
    if (!attachment.onStatus) return
    const detail = deps.agentDetails?.open(sessionId)
    // After a restart, or on a renewed connection, it goes on from the last known state.
    let state = adapter?.statusReducer && owner ? owner.readAgent(sessionId) : undefined
    const reducer = owner && adapter?.statusReducer?.(state)
    if (!reducer && !detail) return
    let live = true
    let caughtUp = false
    const take = (next: AgentState | undefined): void => {
      if (next) state = next
      if (caughtUp && state) owner?.report(sessionId, state)
    }
    const now = () => new Date().toISOString()
    const off = attachment.onStatus((record) => {
      detail?.status(record)
      if (!reducer) return
      const first = !reducer.reported
      take(reducer.status(record, now()))
      if (!first) return
      // The first records come in one go, on subscription or with the host's picture, and only
      // together say where the agent stands. From then on the agent's own word is the state.
      queueMicrotask(() => {
        if (!live) return
        const next = reducer.caughtUp(now())
        caughtUp = true
        take(next)
      })
    })
    statusSources.set(sessionId, {
      attachment,
      onHook: (payload) => {
        detail?.hook(payload)
        if (reducer) take(reducer.hook(payload, now()))
      },
      stop() {
        live = false
        off()
        detail?.clear()
      },
    })
  }

  // The daemon services an adapter's observation drives, closed over one
  // session. Every per-agent difference is behind these five callbacks.
  const hostFor = (
    sessionId: SessionId,
    adapter: HarnessAdapter,
    lifetime: { active: boolean },
  ): HarnessObserverHost => {
    const tracker = trackers.get(sessionId)
    let generation = deps.contextIdentity?.(sessionId)?.observerGeneration
    const contextIdentity = () => {
      if (!lifetime.active || (tracker && trackers.get(sessionId) !== tracker)) return undefined
      const current = deps.contextIdentity?.(sessionId)
      generation ??= current?.observerGeneration
      return current?.observerGeneration === generation ? current : undefined
    }
    return {
      tailFile: (path) =>
        ensureTranscriptTail(
          sessionId,
          path,
          adapter.kind,
          transcriptRecordMapperFor(adapter.kind) ?? (() => []),
        ),
      // Recording a resume ref marks the session resumable (→ hibernate button);
      // the first transcript frame marks it chat-capable (→ chat switcher + BTW
      // button). The kind comes off the adapter — never a literal.
      onResumeValue: (value, confidence) => {
        if (tracker && trackers.get(sessionId) !== tracker) return
        nativeSessionIds.set(sessionId, value)
        if (
          adapter.capabilities.observationProtocol === 'codex-exact' &&
          confidence === 'exact' &&
          deps.onExactCodexBinding
        ) {
          void deps
            .onExactCodexBinding(sessionId, value)
            .catch((err) => log.warn('codex identity receipt failed', { err, sessionId }))
          return
        }
        send({
          type: 'sessionResumeRef',
          sessionId,
          resume: { kind: adapter.resumeKind, value },
          ...(tracker
            ? {
                observerGeneration: tracker.observerGeneration,
                bindingVersion: tracker.bindingVersion,
              }
            : {}),
          ...(confidence ? { confidence } : {}),
        })
      },
      onTitle: (title) => titleSeen(sessionId, adapter.kind, title, 'native'),
      onStateEvents: (events) => {
        if (trackers.get(sessionId) === tracker) applyAgentStateEvents(sessionId, events)
      },
      onObservation: (observation) => emitObservation(sessionId, observation),
      contextIdentity,
      onContextPayload: (payload, causal) => {
        const current = contextIdentity()
        if (!current || current.observerGeneration !== causal.observerGeneration) return
        deps.onContextPayload?.(sessionId, payload, causal)
      },
      onLiveObservationCycle: (cursor) => looked(sessionId, cursor),
      onExactProviderRebind: (rebind) => sendProviderRebind(sessionId, rebind),
      onTranscriptItems: (items, reset) => {
        if (items.length === 0 && !reset) return
        // Items arrive already cursor-stamped by the observer (opencode:
        // stampOpencodeItems), so the live delta carries the same cursors the
        // on-demand read produces.
        const tail = items.at(-1)?.cursor
        send({
          type: 'transcriptDelta',
          sessionId,
          items,
          ...(reset ? { reset: true } : {}),
          ...(tail ? { tail } : {}),
        })
      },
      onModel: (model, effort) => deps.facts?.model(sessionId, model, effort),
    }
  }

  const stopObservation = (sessionId: SessionId): void => {
    const current = observations.get(sessionId)
    if (current) current.contextLifetime.active = false
    current?.observation.stop()
    observations.delete(sessionId)
    nativeSessionIds.delete(sessionId)
  }
  const startObservation = (
    sessionId: SessionId,
    adapter: HarnessAdapter,
    input: HarnessObserveInput,
    session?: DurableAttachment,
  ): void => {
    stopObservation(sessionId)
    if (input.resumeValue) nativeSessionIds.set(sessionId, input.resumeValue)
    // A harness that declares `observer` unsupported gets NO observation — its
    // phase stays 'unknown' and its transcript stays unbound, which is the honest
    // degraded state. Registering a fake or borrowed observer here would report
    // another harness's conventions as this session's status.
    const observe = declaredValue(adapter.observer)
    if (!observe) return
    const contextLifetime = { active: true }
    observations.set(sessionId, {
      adapter,
      contextLifetime,
      account: input.account,
      observation: observeWithCodexProcessLease(
        adapter.kind,
        input,
        (ownedInput) => observe(ownedInput, hostFor(sessionId, adapter, contextLifetime)),
        session,
      ),
    })
  }

  // Seed agent state for a session whose CLI is already running but hasn't fired a
  // hook yet. Claude Code emits no SessionStart at interactive boot, so both a
  // fresh spawn and a post-restart reattach would otherwise sit at phase 'unknown'
  // — which the home board reads as 'working', flagging an idle survivor as active.
  // bootEvents reports idle (a resume value classifies the live transcript for a
  // richer verdict). Guarded on phase still 'unknown' so a real hook that already
  // landed always wins; best-effort, hooks remain authoritative.
  const seedBootState = async (
    sessionId: SessionId,
    provider: AgentStateProvider,
    cwd: string,
    resumeValue: string | undefined,
    pathHint: string | undefined,
    account: HarnessAccountScope,
    processStartedAtMs?: number,
  ): Promise<void> => {
    if (!provider.bootEvents) return
    const originalTracker = trackers.get(sessionId)
    let events: AgentStateEvent[]
    try {
      events = await provider.bootEvents({
        cwd,
        podiumSessionId: sessionId,
        account,
        ...(resumeValue ? { resumeValue } : {}),
        ...(pathHint ? { pathHint } : {}),
        ...(processStartedAtMs !== undefined ? { processStartedAtMs } : {}),
      })
    } catch {
      return
    }
    const tracker = trackers.get(sessionId)
    if (!tracker || tracker !== originalTracker) return
    for (const event of events) {
      // Unknown with provenance can be an observed gap; a delayed boot
      // assumption must not turn that uncertainty into fabricated idle.
      if (tracker.state.phase !== 'unknown' || tracker.state.stateSource !== undefined) return
      const next = reduceAgentState(tracker.state, event, new Date().toISOString())
      if (next === tracker.state) continue
      tracker.state = next
      deps.onState?.({
        sessionId,
        state: next,
        observerGeneration: tracker.observerGeneration,
        bindingVersion: tracker.bindingVersion,
        bootstrap: true,
      })
    }
  }

  // (Re)build the per-session observers a fresh daemon must stand up after
  // wiring the PTY bridge: the agent-state tracker, the terminal screen mirror,
  // the adapter's observation (harness state observer and/or resume transcript
  // tail), and a seeded phase. The frame tap replays its bounded pre-init buffer
  // into the screen mirror before the adapter begins observing.
  // Spawn AND reattach both call this so the two paths can't silently diverge —
  // that drift left idle survivors shown 'working' with an empty chat after a
  // redeploy. 'shell' (and unknown kinds) have no adapter → no observation.
  const initSessionObservers = (
    msg: SpawnControl | ReattachControl,
    session: DurableAttachment,
    provider: AgentStateProvider | undefined,
    init: SessionObserverInit,
  ): void => {
    // A surviving daemon can still hold Claude's exact live binding when a
    // restarted server issues a freshly fenced reattach lease. Retain only the
    // identity needed to reconstruct a bootstrap under that new generation;
    // the old observer, pending effects, and acknowledgement state are retired
    // before anything from the replacement may reach the wire.
    const survivingClaude = claudeCausal.get(msg.sessionId)
    const survivingClaudeBinding = survivingClaude
      ? {
          providerSessionId: survivingClaude.providerSessionId,
          transcriptPath: survivingClaude.transcriptPath,
        }
      : msg.type === 'reattach' && msg.resume?.value && pathHintOf(msg)
        ? { providerSessionId: msg.resume.value, transcriptPath: pathHintOf(msg)! }
        : undefined

    // Spawn/reattach is authoritative even when it replaces an identical
    // generation. Preserve only the identity above for fresh-lease adoption;
    // no delivery timer, pending effect, or provider callback may survive it.
    cancelPendingRebind(msg.sessionId)
    screenObservers.get(msg.sessionId)?.dispose()
    screenObservers.delete(msg.sessionId)
    pendingBindingHooks.delete(msg.sessionId)
    claudeStarting.delete(msg.sessionId)
    claudeCausal.get(msg.sessionId)?.stopConfirmationPoll?.()
    claudeCausal.delete(msg.sessionId)
    causalLeases.delete(msg.sessionId)
    freshBootIdle.delete(msg.sessionId)
    const earlyFrames = earlyScreenFrames.get(msg.sessionId)
    earlyScreenFrames.delete(msg.sessionId)
    const screenProvider =
      provider ??
      ('loginHarness' in msg && msg.loginHarness
        ? agentStateProviderFor(msg.loginHarness)
        : undefined)
    if (screenProvider) {
      trackers.set(msg.sessionId, {
        provider: screenProvider,
        observerGeneration: msg.observationGeneration ?? 1,
        bindingVersion: msg.observationBindingVersion ?? 1,
        state: initialAgentState(new Date().toISOString()),
      })
    }
    if (screenProvider) {
      /**
       * THE HEADLESS SCREEN'S GRID, WHICH IS A HINT (POD-3279). This mirror
       * parses the pty's output against some cols x rows and must be built at
       * one. A spawn creates the child at its requested geometry, so that is the
       * truth; a REATTACH applies no size at all, so the best available number is
       * the server's last-known — never echoed back as a report, and corrected by
       * the first applied resize through `onResize`.
       */
      const screenGeometry = msg.type === 'spawn' ? msg.geometry : msg.lastKnownGeometry
      const screenTracker = trackers.get(msg.sessionId)
      const screenObserver = createTerminalScreenObserver(
        screenProvider,
        screenGeometry,
        {
          onStateEvents: (events) => {
            if (trackers.get(msg.sessionId) === screenTracker)
              applyAgentStateEvents(msg.sessionId, events)
          },
          onLoginSignal: () => deps.onAuthSignal?.(msg.sessionId),
        },
        // P2c: read the session's one screen model instead of constructing a
        // second emulator. Absent (tests) = the observer mirrors on its own.
        deps.sharedScreenFor?.(msg.sessionId),
      )
      if (screenObserver) {
        screenObservers.set(msg.sessionId, screenObserver)
        for (const frame of earlyFrames?.frames ?? []) {
          screenObserver.onData(Buffer.from(frame))
        }
      }
    }
    const adapter = adapterForKind(msg.agentKind)
    startStatus(msg.sessionId, adapter, session)
    const observationProvider = ObservationProvider.safeParse(adapter?.kind)
    if (
      observationProvider.success &&
      msg.observationGeneration !== undefined &&
      msg.observationBindingVersion !== undefined
    ) {
      let providerSessionId =
        msg.observationProviderSessionId !== undefined
          ? msg.observationProviderSessionId
          : (msg.resume?.value ?? null)
      let bindingVersion = msg.observationBindingVersion
      let acceptedCheckpoint: SessionObservationCheckpointV1 | null = null
      /**
       * THE DAEMON'S OWN POSITION (POD-7682, POD-7757). The server keeps no copy of the
       * checkpoint and sends none: the observer continues from this daemon's own row. When this
       * daemon stores a lease for the same provider session, or one it rebound to while the
       * server did not know yet, its own binding and checkpoint stand; the generation is always
       * the message's. Without one the observer boots from the transcript.
       */
      const own = checkpoints.read(msg.sessionId)
      if (
        own &&
        own.provider === observationProvider.data &&
        own.bindingVersion >= msg.observationBindingVersion &&
        (own.bindingVersion > msg.observationBindingVersion ||
          providerSessionId === null ||
          own.providerSessionId === null ||
          own.providerSessionId === providerSessionId)
      ) {
        providerSessionId = own.providerSessionId ?? providerSessionId
        bindingVersion = own.bindingVersion
        acceptedCheckpoint =
          own.checkpoint &&
          own.checkpoint.podiumSessionId === msg.sessionId &&
          own.checkpoint.provider === own.provider &&
          own.checkpoint.bindingVersion === own.bindingVersion &&
          (own.checkpoint.providerSessionId === null ||
            own.checkpoint.providerSessionId === providerSessionId) &&
          own.checkpoint.lifecycleObservationGeneration <= msg.observationGeneration
            ? own.checkpoint
            : null
      }
      causalLeases.set(msg.sessionId, {
        provider: observationProvider.data,
        providerSessionId,
        observerGeneration: msg.observationGeneration,
        bindingVersion,
        cwd: msg.cwd,
        acceptedCheckpoint,
        adopted: msg.type === 'reattach',
      })
      try {
        const identity = checkpoints.fence({
          sessionId: msg.sessionId,
          provider: observationProvider.data,
          providerSessionId,
          bindingVersion,
          observerGeneration: msg.observationGeneration,
          checkpoint: acceptedCheckpoint,
        })
        reportStored('sessionObserverIdentity', identity)
      } catch (error) {
        log.error('observation lease not stored', { sessionId: msg.sessionId, err: error })
      }
    }
    if (adapter) {
      const pathHint = pathHintOf(msg)
      const observationLease = causalLeases.get(msg.sessionId)
      // Reattach carries the durable observation identity even when no resume
      // ref is supplied. Recover it before the adapter requests a tail: an idle
      // survivor will not fire a hook to refill the native identity map.
      const resumeValue =
        msg.resume?.value ??
        init.newSessionId ??
        (msg.type === 'reattach' ? (observationLease?.providerSessionId ?? undefined) : undefined)
      startObservation(
        msg.sessionId,
        adapter,
        {
          cwd: msg.cwd,
          statTick,
          // Unconditional (all harnesses): only the opencode adapter reads it.
          // A closure, not a module — the sqlite source loads on first stamp,
          // never at observation start, so non-opencode sessions pay nothing.
          loadOpencodeSource: () =>
            import('@podium/harness').then((m) => ({ stampOpencodeItems: m.stampOpencodeItems })),
          podiumSessionId: msg.sessionId,
          ...(resumeValue ? { resumeValue } : {}),
          account: init.harnessContext ?? accountFor(msg.agentKind),
          ...(init.harnessContext ? { harnessContext: init.harnessContext } : {}),
          ...(deps.transcriptRoot ? { transcriptRoot: deps.transcriptRoot } : {}),
          ...(init.startedAtMs !== undefined ? { startedAtMs: init.startedAtMs } : {}),
          // Reattach carries the session's original spawn time — the codex
          // lazy-rollout discovery floor (see HarnessObserveInput.createdAtMs).
          ...('createdAtMs' in msg && msg.createdAtMs !== undefined
            ? { createdAtMs: msg.createdAtMs }
            : {}),
          // Reattach carries the server's recorded segment path — evidence beats
          // cwd derivation after a worktree move (conversation registry §3.3).
          ...(pathHint ? { pathHint } : {}),
          ...(observationLease
            ? {
                observationLease: {
                  provider: observationLease.provider,
                  providerSessionId: observationLease.providerSessionId,
                  bindingVersion: observationLease.bindingVersion,
                  observerGeneration: observationLease.observerGeneration,
                  acceptedCheckpoint: observationLease.acceptedCheckpoint,
                },
              }
            : {}),
        },
        session,
      )
      // Claude has no polling observer: without a fresh hook, merely restarting
      // its transcript tail cannot produce the lease bootstrap the server needs.
      // Re-adopt a surviving identity only when it exactly matches the
      // authoritative binding. This synthetic SessionStart is snapshot input,
      // never a buffered live effect; real hooks racing reattach queue behind the
      // bootstrap acknowledgement through claudeStarting.
      if (
        adapter.capabilities.observationProtocol === 'claude-causal' &&
        observationLease !== undefined &&
        observationLease.providerSessionId !== null &&
        survivingClaudeBinding !== undefined &&
        survivingClaudeBinding.providerSessionId === observationLease.providerSessionId
      ) {
        claudeStarting.set(msg.sessionId, [])
        void startClaudeCausal(
          msg.sessionId,
          {
            hook_event_name: 'SessionStart',
            session_id: survivingClaudeBinding.providerSessionId,
            transcript_path: survivingClaudeBinding.transcriptPath,
            cwd: msg.cwd,
          },
          false,
        )
      } else if (
        adapter.capabilities.observationProtocol === 'claude-causal' &&
        observationLease !== undefined &&
        observationLease.providerSessionId !== null &&
        (msg.type === 'spawn' || msg.type === 'reattach') &&
        msg.resume?.value === observationLease.providerSessionId
      ) {
        // A RESUME SPAWN BOOTSTRAPS THE SAME WAY, OR NOTHING EVER DOES (POD-4663).
        // `claude --resume` posts no hook at boot; its first hook is the
        // UserPromptSubmit of whatever is typed next. Waiting for that hook left
        // the phase `unknown` and the new lease with no bootstrap, so the daemon's
        // durable queue — which types only into `idle` — held the send that woke
        // the session until it failed, and the server rejected that failure (and
        // every other event of the resumed process) for want of a bootstrap.
        // Spawns carry no recorded path, so the conversation is found by its
        // native id; real hooks racing the lookup queue behind it.
        // A daemon restart adopts the survivor through `reattach` with no
        // in-memory binding left (POD-4691). When the message carries no recorded
        // segment path the first arm above cannot adopt anything, so the same
        // native-id lookup runs here — otherwise the new lease never bootstraps
        // and the pending send waits behind an `unknown` no hook will cure.
        const lease = causalLeases.get(msg.sessionId)
        const providerSessionId = observationLease.providerSessionId
        claudeStarting.set(msg.sessionId, [])
        void locateClaudeSessionFile({
          cwd: msg.cwd,
          resumeValue: providerSessionId,
          ...claudeLocateAccount(msg.sessionId),
        })
          .catch(() => null)
          .then((transcriptPath) => {
            if (causalLeases.get(msg.sessionId) !== lease || claudeCausal.has(msg.sessionId)) return
            if (transcriptPath) {
              void startClaudeCausal(
                msg.sessionId,
                {
                  hook_event_name: 'SessionStart',
                  session_id: providerSessionId,
                  transcript_path: transcriptPath,
                  cwd: msg.cwd,
                },
                false,
              )
              return
            }
            // Nothing on disk to bootstrap from: fall back to the first real
            // hook, exactly as if the lookup had never held them.
            const held = claudeStarting.get(msg.sessionId) ?? []
            if (held.length > 0) {
              void startClaudeCausal(msg.sessionId, held[0])
              return
            }
            claudeStarting.delete(msg.sessionId)
            // NO TRANSCRIPT YET MEANS NO PROMPT YET (POD-7961). Claude writes its
            // conversation file at the first prompt, so a CLI that reported its
            // native id at boot but never took a prompt has nothing to find, and
            // posts no hook until something is typed. Adopted after a daemon
            // restart, it would read `unknown` until its own first delivery,
            // which the queue never types. Held as for a fresh spawn below.
            holdBootIdle(msg.sessionId)
          })
      } else if (
        adapter.capabilities.observationProtocol === 'claude-causal' &&
        observationLease !== undefined &&
        observationLease.providerSessionId === null &&
        observationLease.acceptedCheckpoint === null &&
        (msg.type === 'spawn' || msg.type === 'reattach') &&
        !msg.resume
      ) {
        // A FRESH SPAWN HAS NOTHING TO BOOTSTRAP FROM, AND IS AT ITS PROMPT
        // (POD-4663). No native id, no transcript, no hook until something is
        // typed — so the durable queue's first row waited for an `idle` that
        // only its own delivery could produce. A freshly booted CLI is at its
        // prompt; say so to THIS daemon only. Nothing goes on the wire: the
        // lease's first bootstrap stays the causal observer's, started by the
        // first real hook exactly as before, and a screen-detected ask (the
        // folder-trust dialog) already set on the tracker is left alone.
        //
        // HELD BESIDE THE TRACKER, NOT IN IT. `trackedState` answers with it only
        // while the tracker still knows nothing; the tracker itself stays
        // `unknown`, so the observer's first state is still a transition INTO
        // idle — debounced — and not an immediate idle beat for the composer's
        // injection gate at the instant a prompt is submitted.
        //
        // A DAEMON RESTART ADOPTS SUCH A CLI THE SAME WAY (POD-7961). A reattach
        // whose lease names no native id and holds no checkpoint is a process
        // that no hook ever came from, so nothing reported it taking a prompt:
        // the same CLI at the same prompt, now behind `reattach`. Without the
        // hold, a message sent while the daemon was down waited in the new
        // daemon's queue for an `idle` that only its own delivery could produce.
        // If the old daemon typed a prompt whose hook died with it, the CLI may
        // be busy: it queues what is typed mid-turn, and its next hook replaces
        // this reading.
        holdBootIdle(msg.sessionId)
      } else if (
        adapter.capabilities.observationProtocol === 'codex-exact' &&
        !msg.resume &&
        (msg.type === 'spawn' ||
          (msg.type === 'reattach' &&
            (observationLease?.providerSessionId ?? null) === null &&
            (observationLease?.acceptedCheckpoint ?? null) === null))
      ) {
        // THE SAME DEADLOCK FOR A FRESH CODEX (POD-2253). Codex writes its
        // rollout lazily, at the first prompt, so its observer stays unbound and
        // the phase `unknown` until something is typed. A first prompt that
        // rides the durable queue (one with a chat upload, POD-2148) waited for
        // an `idle` only its own delivery could produce. Held beside the
        // tracker as for Claude: the rollout's first state replaces it.
        //
        // A daemon restart adopts a never-prompted Codex the same way
        // (POD-7961): no native id, no checkpoint, no rollout to discover. A
        // rollout the boot seed does find replaces the hold.
        holdBootIdle(msg.sessionId)
      }
    }
    // Causal leases (Claude, Grok) skip this: their observers seed idle
    // themselves on an empty bootstrap (GrokCausalObserver.finishBootstrap).
    if (provider?.bootEvents && !causalLeases.has(msg.sessionId)) {
      // const capture so the narrowing survives into the onFrame closure.
      const bootProvider = provider
      const seed = (): void => {
        const run = () =>
          seedBootState(
            msg.sessionId,
            bootProvider,
            msg.cwd,
            msg.resume?.value,
            pathHintOf(msg),
            init.harnessContext ?? accountFor(msg.agentKind),
            // A spawn's start: a resumed turn written before it died with the old process.
            msg.type === 'spawn' ? init.startedAtMs : undefined,
          )
        // Reattach can enqueue 100+ full-rollout reads/classifications at once.
        // Pace those boot-state seeds with transcript backfills so their synchronous
        // parse completions cannot starve watchdog/interaction timers.
        if (!init.seedOnFrame && deps.tailSeedGate) void deps.tailSeedGate(run)
        else void run()
      }
      if (init.seedOnFrame) {
        const offFirstFrame = session.onFrame(() => {
          offFirstFrame()
          seed()
        })
      } else {
        seed()
      }
    }
  }

  /** Stand up the per-kind transcript observation for a headless session — the
   *  same setup initSessionObservers does on reattach, minus the PTY and state
   *  tracker (observations that emit
   *  state events no-op without a tracker). No discovery floor: the harness
   *  session id is always known here, so observers pin rather than discover. */
  const bindHeadlessSession = (
    sessionId: SessionId,
    agentKind: AgentKind,
    cwd: string,
    resumeValue: string,
    invocation?: Pick<HarnessObserveInput, 'harnessContext' | 'startedAtMs'>,
  ): void => {
    const adapter = adapterForKind(agentKind)
    if (!adapter) throw new Error(`agent kind ${agentKind} has no headless transcript binding`)
    startObservation(sessionId, adapter, {
      cwd,
      statTick,
      // Same unconditional port as the spawn path above — headless opencode
      // binds need their stamper too.
      loadOpencodeSource: () =>
        import('@podium/harness').then((m) => ({ stampOpencodeItems: m.stampOpencodeItems })),
      podiumSessionId: sessionId,
      resumeValue,
      account: invocation?.harnessContext ?? accountFor(agentKind),
      ...invocation,
      ...(deps.transcriptRoot ? { transcriptRoot: deps.transcriptRoot } : {}),
    })
  }

  // The shared hook ingest's onPayload: Claude, Codex (≥0.142 native hooks) and
  // Grok Build all post here with the same core shape (session/transcript id +
  // event name) — Claude/Codex snake_case, Grok camelCase, read via hookString.
  // The session's live observation carries its adapter, so the routing is
  // generic: the adapter names the resume kind and the record mapper, and
  // `bindHookThread` (codex) owns the re-pin policy.
  const onHookPayload = (sessionId: SessionId, payload: unknown): void => {
    const tracker = trackers.get(sessionId)
    if (!tracker) return
    // A tracker implies an adapter (the provider comes off the adapter) and the
    // two registries are populated/cleared together, so `bound` is always set
    // when the tracker is; guard anyway rather than assume.
    const bound = observations.get(sessionId)
    if (!bound) return
    const fields = payload as Record<string, unknown> | null
    const harnessSessionId = hookString(payload, 'session_id', 'sessionId')
    const causalLease = causalLeases.get(sessionId)
    if (harnessSessionId && deps.sessionBinding) {
      void deps.sessionBinding
        .transition({
          event: 'hook-repin',
          transitionId: `repin:hook:${bound.adapter.resumeKind}:${harnessSessionId}`,
          sessionId,
          evidenceSource: 'hook-receipt',
          value: harnessSessionId,
          nativeKind: bound.adapter.resumeKind,
          observedAt: new Date().toISOString(),
        })
        .catch((error) => log.warn('hook repin transition failed', { err: error, sessionId }))
    }
    const changedCausalBinding = Boolean(
      harnessSessionId &&
        causalLease &&
        causalLease.providerSessionId !== null &&
        harnessSessionId !== causalLease.providerSessionId,
    )
    const hookEventName = hookString(payload, 'hook_event_name', 'hookEventName')
    const confirmsNewBinding =
      hookEventName === 'SessionStart' || hookEventName === 'UserPromptSubmit'
    if (changedCausalBinding && !confirmsNewBinding) return
    if (fields) statusSources.get(sessionId)?.onHook(fields)
    if (changedCausalBinding) {
      const bindingHooks = pendingBindingHooks.get(sessionId) ?? new Map<string, unknown>()
      bindingHooks.set(harnessSessionId!, payload)
      pendingBindingHooks.set(sessionId, bindingHooks)
      bound.observation.bindHookThread?.(harnessSessionId!)
      if (bound.adapter.capabilities.observationProtocol === 'claude-causal') {
        const starting = claudeStarting.get(sessionId)
        if (starting) starting.push(payload)
        else claudeStarting.set(sessionId, [payload])
        sendProviderRebind(sessionId, {
          nextProviderSessionId: harnessSessionId!,
          resumeKind: bound.adapter.resumeKind,
          rebindId: [
            'rebind',
            causalLease!.bindingVersion,
            causalLease!.observerGeneration,
            harnessSessionId,
          ].join(':'),
        })
      }
      return
    }

    // Same-binding hooks may update the authoritative transcript and resume ref.
    const transcriptPath = hookString(payload, 'transcript_path', 'transcriptPath')
    if (transcriptPath) {
      ensureTranscriptTail(
        sessionId,
        transcriptPath,
        bound.adapter.kind,
        transcriptRecordMapperFor(bound.adapter.kind) ?? (() => []),
        harnessSessionId ?? nativeSessionIds.get(sessionId),
      )
    }
    if (harnessSessionId) {
      send({
        type: 'sessionResumeRef',
        sessionId,
        resume: { kind: bound.adapter.resumeKind, value: harnessSessionId },
        observerGeneration: tracker.observerGeneration,
        bindingVersion: tracker.bindingVersion,
        confidence: 'exact',
        ...(bound.adapter.capabilities.observationProtocol === 'codex-exact'
          ? { ackRequested: true }
          : {}),
      })
      bound.observation.bindHookThread?.(harnessSessionId)
    }
    // The agent's live working directory — follows EnterWorktree and `cd`. The
    // tracker resolves it to the containing worktree root and tells the server
    // only when THAT changes, so the sidebar re-groups on real worktree moves
    // but not on subdirectory cds within the same checkout.
    const hookCwd = fields?.cwd
    if (typeof hookCwd === 'string' && hookCwd) {
      void deps.cwdTracker.onHookCwd(sessionId, hookCwd)
    }
    // Commit/touched-file attribution [POD-98] happens before causal routing.
    gitCapture.onHookPayload(sessionId, fields)
    if (
      bound.adapter.capabilities.observationProtocol === 'claude-causal' &&
      causalLeases.has(sessionId)
    ) {
      const causal = claudeCausal.get(sessionId)
      if (!causal) {
        const starting = claudeStarting.get(sessionId)
        if (starting) starting.push(payload)
        else {
          claudeStarting.set(sessionId, [payload])
          void startClaudeCausal(sessionId, payload)
        }
      } else if (causal.awaitingBootstrapAck) {
        causal.bufferedHooks.push(payload)
      } else {
        causal.processing = causal.processing.then(() => applyClaudeHook(causal, payload))
      }
      return
    }
    // Grok (and any adapter that owns a causal hook ingest) must not fall
    // through to the unfenced agentState wire — a v1 checkpoint rejects those
    // as legacy and Working waits on the delayed JSONL write instead.
    if (bound.observation.onHookPayload?.(payload)) return
    void tracker.provider
      .translate(payload, bound.account)
      .then((events) => {
        if (trackers.get(sessionId) === tracker) applyAgentStateEvents(sessionId, events)
      })
      .catch((err) => log.warn('hook translate failed', { err, sessionId }))
  }

  /** Feed raw PTY output to the provider's event-driven screen mirror. */
  const onFrame = (sessionId: SessionId, data: Uint8Array): void => {
    const observer = screenObservers.get(sessionId)
    if (observer) {
      observer.onData(Buffer.from(data))
      return
    }
    const pending = earlyScreenFrames.get(sessionId) ?? { frames: [], bytes: 0 }
    pending.frames.push(data)
    pending.bytes += data.byteLength
    while (pending.bytes > MAX_EARLY_SCREEN_BYTES && pending.frames.length > 1) {
      const discarded = pending.frames.shift()
      pending.bytes -= discarded?.byteLength ?? 0
    }
    earlyScreenFrames.set(sessionId, pending)
  }

  /** Keep the provider's VT geometry aligned with the real PTY. */
  const onResize = (sessionId: SessionId, cols: number, rows: number): void => {
    screenObservers.get(sessionId)?.onResize(cols, rows)
  }

  /** Current tracked agent state, if the session has a live tracker. */
  const trackedState = (sessionId: SessionId): AgentRuntimeState | undefined => {
    const state = trackers.get(sessionId)?.state
    // A fresh Claude spawn's boot assumption (POD-4663), only until the tracker
    // has anything of its own to say.
    if (state?.phase === 'unknown' && state.stateSource === undefined)
      return freshBootIdle.get(sessionId) ?? state
    return state
  }

  /** Input ownership needs the current screen, including while a turn runs. */
  const readInput = async (sessionId: SessionId): Promise<string | undefined> =>
    (await screenObservers.get(sessionId)?.read())?.inputDraft

  /** Whether a dialog on the current screen would take what is typed (POD-9245). */
  const dialogOpen = async (sessionId: SessionId): Promise<boolean> =>
    (await screenObservers.get(sessionId)?.read())?.dialogOpen ?? false

  /** Whether this session's screen is read and its harness draws an input box. */
  const drawsInputBox = (sessionId: SessionId): boolean =>
    screenObservers.has(sessionId) && trackers.get(sessionId)?.provider.drawsInputBox === true

  /** Tear down every observer + tail + tracker one session holds (exit/kill path). */
  const clearSession = (sessionId: SessionId): void => {
    cancelPendingIdleEmit(sessionId)
    gitCapture.clearSession(sessionId)
    stopStatus(sessionId)
    trackers.delete(sessionId)
    freshBootIdle.delete(sessionId)
    screenObservers.get(sessionId)?.dispose()
    screenObservers.delete(sessionId)
    earlyScreenFrames.delete(sessionId)
    stopObservation(sessionId)
    causalLeases.delete(sessionId)
    cancelPendingRebind(sessionId)
    pendingBindingHooks.delete(sessionId)
    const causal = claudeCausal.get(sessionId)
    causal?.stopConfirmationPoll?.()
    if (causal?.interruptTimer !== undefined) clearTimeout(causal.interruptTimer)
    claudeCausal.delete(sessionId)
    claudeStarting.delete(sessionId)
    pendingClaudeOrigins.delete(sessionId)
    lookStates.delete(sessionId)
    claudeStartedOverFrom.delete(sessionId)
    stopTranscriptTail(sessionId)
  }

  const stopAllTails = (): void => {
    for (const id of [...tails.keys()]) stopTranscriptTail(id)
  }

  /** Stop every observation + tracker (daemon dispose). Tails are stopped
   *  separately by close() — matching the pre-split shutdown order. */
  const disposeObservers = (): void => {
    for (const id of [...pendingIdleEmits.keys()]) cancelPendingIdleEmit(id)
    for (const id of [...pendingRebinds.keys()]) cancelPendingRebind(id)
    for (const id of [...observations.keys()]) stopObservation(id)
    for (const id of [...statusSources.keys()]) stopStatus(id)
    for (const observer of screenObservers.values()) observer.dispose()
    screenObservers.clear()
    earlyScreenFrames.clear()
    trackers.clear()
  }

  return {
    initSessionObservers,
    bindHeadlessSession,
    onHookPayload,
    onFrame,
    onResize,
    trackedState,
    readInput,
    dialogOpen,
    drawsInputBox,
    onInterruptRequested,
    recordInputOrigin,
    titleSeen,
    clearSession,
    stopAllTails,
    disposeObservers,
    /** The transcript the session's tail reads, beside which its harness keeps side files
     *  (POD-9059); undefined when no tail runs for it. */
    transcriptPathOf: (sessionId: SessionId): string | undefined => tails.get(sessionId)?.path,
    /** A SQLite observation (including an adopted headless session) has no file tail. */
    toolOutputDirOf: (sessionId: SessionId): string | undefined =>
      observations.get(sessionId)?.account.roots.toolOutput,
    /** The live observation's adapter — how sessionId-scoped services (browser-
     *  open classification) reach harness-specific behavior. */
    adapterFor: (sessionId: SessionId): HarnessAdapter | undefined =>
      observations.get(sessionId)?.adapter,
    /** The durable observation position, so a fresh daemon's terminal stream resumes it. */
    observationCheckpoint: (sessionId: SessionId): SessionObservationCheckpointV1 | undefined =>
      checkpoints.read(sessionId)?.checkpoint ?? undefined,
  }
}
