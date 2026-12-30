import { createLogger } from '@podium/logger'
import {
  type AgentRuntimeState,
  type AgentState,
  formatAgentError,
  type HarnessRef,
  type ResumeRef,
  type SessionAgentDetail,
  type SessionId,
  type TranscriptItem,
} from '@podium/model'
import type { ObservationProvenance, ProviderCursor } from '@podium/protocol'
import { PermissionAnswer } from '@podium/protocol'
import type {
  QueueDrainAbandonedReason,
  RuntimeHistoryPage,
  RuntimeHistoryRange,
} from '@podium/protocol/daemon'
import { claudeThinkingStreamId } from '../../../adapters/claude-code/transcript.js'
import { isRecord, stringField } from '../../../adapters/shared/json-util.js'
import type { AgentStateEvent } from '../../../agent-state/types.js'
import type { ContextReadOptions } from '../../../context-types.js'
import { reduceAgentState } from '../../../observer.js'
import { type TranscriptAnnotation, toolSummaryAnnotation } from '../../../store/annotations.js'
import { streamItemIdOf } from '../../../store/stream-identity.js'
import type { ProcessIdentity } from '../../binding.js'
import { type ConfigureValueChecks, decideConfigure, noWhitespaceCheck } from '../../configure.js'
import { RuntimeContextRelay } from '../../context-relay.js'
import { withDeliveryQueue } from '../../delivery-queue.js'
import { DeliveryUnprovenError, DriverRefusalError, wasNeverSent } from '../../errors.js'
import type { CausalEnvelope } from '../../events.js'
import { createRuntimeEventStream } from '../../events.js'
import { headlessInterruptMark } from '../../headless-interrupt.js'
import type {
  AgentSessionHandle,
  AttachmentStageResult,
  AttachmentStager,
  ConfigureRequest,
  EventStreamStart,
  InteractionAnswerOutcome,
  InteractionAskSpec,
  ModelPolicy,
  PendingInteraction,
  ProcessEvent,
  QuestionPrompt,
  Refusal,
  RuntimeDriver,
  RuntimeEvent,
  RuntimeEventBody,
  SendOptions,
  SessionArchive,
  SessionBinding,
  SessionHealth,
  SessionLease,
  SessionSnapshot,
  SessionSpec,
  TurnDelivery,
  TurnInput,
  TurnReceipt,
  WatchLevel,
} from '../../host.js'
import { InProgressText } from '../../in-progress-text.js'
import type { OnQueueAbandoned } from '../../queue-abandonment.js'
import { ReadOnGate, type ReadOnOutcome, readOnOnce } from '../../read-on.js'
import { type AskUserGate, askUserRefusal, isAskUserTool } from '../ask-user-gate.js'
import type { SessionDriverSlots } from '../session-slots.js'
import { claudeSdkCapabilities } from './capabilities.js'
import { classifyClaudeSdkFailure, redactClaudeSdkFailureDetail } from './classify.js'
import { claudeUserMessageUuid } from './message-uuid.js'
import type { ClaudePermissionAnswer, ClaudeStreamThinking } from './protocol.js'
import {
  type ClaudeSdkStatusMemory,
  type ClaudeSdkStatusReducer,
  createClaudeSdkStatusReducer,
} from './status.js'
import { askUserQuestionPrompts, askUserQuestionReply, enterWorktreePath } from './tool-asks.js'
import { claudeTranscriptReceipts } from './transcript-receipt.js'

const log = createLogger('harness:claude-sdk-runtime')

const RECEIPT_WATCH_MS = 120_000

interface HeldMessage {
  uuid: string
  resumeValue: string
  options: SendOptions
  deadline: number
  /** The CLI process that took the line exited on its own (POD-4887). */
  exited: boolean
  /** Watched after an `unverified` answer (a line written, never acked): a
   *  record is late proof, a post-exit read without one a late "no", and
   *  anything else ends the watch in silence (POD-4840, POD-4887). */
  late: boolean
}

/**
 * WHAT THE SDK CAN TAKE, structurally. Which model aliases and effort levels
 * exist for an account is the server's live catalog — see the note on the codex
 * checks for why the driver does not keep a second copy.
 */
const CLAUDE_SDK_CONFIGURE_CHECKS: ConfigureValueChecks = {
  model: noWhitespaceCheck('a Claude model name'),
  effort: noWhitespaceCheck('a Claude reasoning effort'),
}

export const CLAUDE_SDK_DRIVER_ID = 'claude-sdk' as const

export interface ClaudeSdkPermissionRequest {
  id: string
  toolName: string
  input?: unknown
  suggestions?: readonly unknown[]
}

/** The CLI's own one-line summary of the calls one model step made. */
export interface ClaudeSdkToolSummary {
  id: string
  summary: string
  toolUseIds: string[]
}

export interface ClaudeSdkTurnResult {
  resumeValue: string
  output: string
  itemId?: string
  observedModel?: string
  observedEffort?: string
}

/**
 * What the provider did with one interrupt request.
 *
 * `unconfirmed` is not a failure to model the world; it IS the world. A host
 * killed while winding down never reports back, and the driver's capability
 * claim is `fenceOnProviderConfirmation` — so a verdict we did not receive must
 * stay distinguishable from one we did, or the fence is manufactured.
 */
export type ClaudeSdkInterruptAck =
  | { outcome: 'accepted' }
  | { outcome: 'rejected'; detail: string }
  | { outcome: 'unconfirmed'; detail: string }

export interface ClaudeSdkTurnHandle {
  done: Promise<ClaudeSdkTurnResult>
  /**
   * THE RECEIPT'S PROOF (POD-4836): resolves on the CLI's own acknowledgement
   * of the user line's uuid, or rejects with the failure that ended the turn
   * before any. Never on the write — a line the child never read is not
   * accepted. The turn opens only once this resolves. A line the session
   * already held resolves it too, and its `done` settles empty at once.
   */
  accepted: Promise<void>
  /** Teardown's interrupt: fire and forget, deliberately unacknowledged. */
  interrupt(): void | Promise<void>
  /**
   * A further user line into this OPEN turn (POD-7707): the CLI fits it in
   * after the running tool call, and the turn stays open until the CLI has
   * answered it. Resolves on the CLI's ack of the line's uuid; rejects as
   * never sent when no turn is open to steer. Optional: a host without it
   * leaves `steer` to wait for the boundary.
   */
  steer?(input: {
    turn: TurnInput
    userMessageUuid: string
    onTypingStarted?: () => void
  }): Promise<void>
  /**
   * The OPERATOR's interrupt, which owes an answer.
   *
   * Optional because not every host can offer one. A host without it is treated
   * as `unconfirmed` rather than as success — the absence of a confirmation
   * channel is exactly the situation where a confirmation must not be assumed.
   */
  requestInterrupt?(): Promise<ClaudeSdkInterruptAck>
  /**
   * THE CLI PROCESS THAT TOOK THIS LINE EXITED ON ITS OWN (POD-4887): the
   * host's exit report, never a Podium stop and never a dead-pipe guess.
   * Absent = the host cannot tell, and no "no" is ever proven from an exit.
   */
  exited?: Promise<void>
  answerPermission(interactionId: string, answer: ClaudePermissionAnswer): void | Promise<void>
  dispose?(): void | Promise<void>
}

/**
 * Where a session's runtime event stream stood: what the next daemon life
 * continues from (POD-6280).
 */
export interface ClaudeSdkStreamPosition {
  /** The ordinal of the last coarse event. */
  seq: number
  turnEpoch: number
  /** The life's observer generation: the gate admits exactly the next one. */
  observerGeneration: number
  bindingVersion: number
  /** The turn that was open, while one was (POD-9262), which the next daemon
   *  life takes up again: the uuid of its user line, and when it started, which
   *  is the name a Stop knows the turn by. */
  openTurn?: ClaudeSdkOpenTurn
  /** Once Claude has reported its own state (POD-9459): how the next daemon life goes on from it. */
  status?: ClaudeSdkStatusPosition
}

export interface ClaudeSdkStatusPosition {
  memory: ClaudeSdkStatusMemory
  /** How much of the engine's output is in it, as a decimal number of bytes. */
  outputSeq?: string
}

/** What the engine tells beside the session's turns: a request of a run Claude started itself
 *  (POD-9465), and what became of the engine, for the agent state (POD-9459). Its lines come
 *  through `observeNative`. */
export type ClaudeEngineNews =
  | { kind: 'request'; request: ClaudeSdkPermissionRequest }
  /** It survived a daemon or a lost channel: the whole lines the host still has. `since` gives
   *  those after a place in the output, or `undefined` when some of them are lost. */
  | {
      kind: 'past'
      lines: readonly string[]
      since(seq: bigint): readonly string[] | undefined
    }
  /** It ended on its own. */
  | { kind: 'exited'; how: string }
  /** None runs: none survived, or Podium ended it. */
  | { kind: 'none' }
  /** It may run on, but nothing it says arrives. */
  | { kind: 'lost'; detail?: string }

export interface ClaudeSdkOpenTurn {
  line: string
  startedAt?: string
}

/** What a turn reports while it runs. */
export interface ClaudeSdkTurnCallbacks {
  onPartialText(text: string, itemHint?: string): void
  /** The model's thinking as it streams (POD-9068). */
  onThinking?(step: ClaudeStreamThinking): void
  onPermission(request: ClaudeSdkPermissionRequest): void
  /** The CLI's summary of a step's calls, after their results. */
  onToolSummary?(summary: ClaudeSdkToolSummary): void
  /** The permission mode the CLI says it is in (POD-6858 §4.8). */
  onMode?(mode: string): void
}

/** A turn taken up from an earlier daemon. Nothing it says arrives before
 *  `begin`, so its owner can open the turn first. */
export interface ClaudeSdkRejoinedTurn extends ClaudeSdkTurnHandle {
  begin(): void
}

/** A session file being followed, or looked for: {@link ClaudeSdkRuntimeHost.watchTranscript}. */
export interface ClaudeSdkTranscriptWatch {
  stop(): void
  /** A turn started or ended: a file that was missing may be there now. */
  look(): void
}

/** Process and native-transcript operations owned by the daemon. */
export interface ClaudeSdkRuntimeHost {
  requestNative?(
    sessionId: SessionId,
    operation: unknown,
    options: ContextReadOptions,
  ): Promise<unknown>
  observeNative?(sessionId: SessionId, listener: (payload: unknown) => void): () => void
  /**
   * The session's saved agent state, and where Claude's own reports of it go (POD-9459). Absent:
   * the state is only what the turns say.
   */
  agentState?: {
    read(sessionId: SessionId): AgentState | undefined
    report(sessionId: SessionId, state: AgentState): void
  }
  /** Private live content. The stream position and the state report never carry this. */
  agentDetail?(sessionId: SessionId): {
    tool(id: string, name: string, input: unknown): void
    finished(id?: string): void
    replace(tasks: SessionAgentDetail['tasks']): void
    clear(): void
  }
  observeEngine?(sessionId: SessionId, listener: (news: ClaudeEngineNews) => void): () => void
  /** Answer a request that has no turn. */
  answerRequest?(sessionId: SessionId, interactionId: string, answer: ClaudePermissionAnswer): void
  /** Stop a run that has no turn, and say what Claude answered. */
  interruptEngine?(sessionId: SessionId): Promise<ClaudeSdkInterruptAck>
  /** Attach to an engine that survived its daemon with no turn of ours open, to hear it again.
   *  What it said meanwhile, and that none survived, comes as {@link ClaudeEngineNews}. */
  attachEngine?(input: {
    sessionId: SessionId
    spec: SessionSpec
    resumeValue: string
  }): Promise<void>
  /** How much of the engine's output was handled. */
  engineOutputSeq?(sessionId: SessionId): bigint | undefined
  /** Refuses the ask-the-user tools for a session below a coordinator (POD-6108). */
  askUserGate?: AskUserGate
  /**
   * Is `path` a working tree of the session folder's repository? Decides an
   * `EnterWorktree` ask without a person (POD-9028). Absent: every such ask
   * goes to the person.
   */
  isSessionWorktree?(workdir: string, path: string): Promise<boolean>
  /**
   * THE STREAM POSITION ACROSS DAEMON LIVES (POD-6280), the codex rule: the
   * ordinal and turn epoch never restart for a session id, and every new life
   * is the next observer generation. A daemon restart resumes a fresh core
   * under the same segment. Restarting its numbering made the gate read the
   * new life as a replay of the old one: every event a silent duplicate, then
   * `turn-epoch-jump` for the rest of the session's life, its turn ends never
   * recorded. Absent (tests that never restart): each life starts at zero.
   */
  streamPosition?: {
    recorded(sessionId: SessionId): ClaudeSdkStreamPosition | undefined
    record(sessionId: SessionId, position: ClaudeSdkStreamPosition): void
  }
  /** Keep an item the CLI never writes to its JSONL, so later reads carry it
   *  (POD-6258). Absent: the item is live-only. */
  recordAnnotation?(sessionId: SessionId, annotation: TranscriptAnnotation): Promise<void>
  mintSessionId(): SessionId
  /** Persist a next-turn selection without mislabelling the surviving engine. */
  recordModelPolicy?(sessionId: SessionId, policy: ModelPolicy): void
  mintResumeValue(): string
  now(): string
  /** Land an attachment's bytes on the session's machine (POD-6093): the
   *  daemon's one staging tree, which `send()` reads the images back from. */
  stageAttachment: AttachmentStager
  startTurn(
    input: ClaudeSdkTurnCallbacks & {
      sessionId: SessionId
      spec: SessionSpec
      turn: TurnInput
      resumeValue: string
      newConversation: boolean
      /** The uuid the CLI records this user turn under, and so the id of its
       *  history entry (POD-4774): derived from the message id (POD-4836). */
      userMessageUuid: string
      onTypingStarted?: SendOptions['onTypingStarted']
    },
  ): ClaudeSdkTurnHandle
  /**
   * Take up the turn a surviving engine was running for an earlier daemon
   * (POD-9262). `undefined` when no engine survived. Absent = this host's
   * engines never outlive it.
   */
  rejoinTurn?(
    input: ClaudeSdkTurnCallbacks & {
      sessionId: SessionId
      spec: SessionSpec
      resumeValue: string
      userMessageUuid: string
    },
  ): Promise<ClaudeSdkRejoinedTurn | undefined>
  /**
   * THE SESSION FILE, TAILED (POD-6280): the Store's tail of the Claude session
   * file, its items stamped with the cursors a read gives them. `from: 'end'`
   * follows a resumed conversation from where its file stands (its history is
   * the read's); `from: 'start'` reads a conversation this session began, all
   * of which is new.
   *
   * The driver's only source of conversation items. It used to build its own
   * copies from the stream: tool calls, tool results and the final reply, under
   * ids of its own. The read served the file's copies, so where the two
   * disagreed the chat kept both, and every Claude SDK reply showed twice. One
   * reader means one identity, by construction (ADR 10 Decision B). Absent
   * (tests that never read a file): the conversation has no live items.
   *
   * The file may be missing: a new conversation's is written by its first turn, and Claude Code
   * deletes one after 30 days (`cleanupPeriodDays`) while its session lives on. Only a turn
   * writes it, so the driver says when one starts and ends (`look`) and whether one runs
   * (`turnOpen`); a host never searches for the file of an idle session (POD-9290).
   */
  watchTranscript?(
    input: {
      sessionId: SessionId
      workdir: string
      resumeValue: string
      from: 'start' | 'end'
      turnOpen(): boolean
    },
    onItems: (items: readonly TranscriptItem[]) => void,
    onContextPayload?: (
      payload: unknown,
      source: { at?: string; cursor: ProviderCursor; provenance: ObservationProvenance },
    ) => void,
    onContextReset?: () => void,
  ): ClaudeSdkTranscriptWatch
  /**
   * Why Claude cannot resume this conversation, in a person's words, when its file is gone;
   * undefined when it can. A model or effort change ends the engine and resumes the conversation
   * in a new one, so it asks first (POD-9290). Absent: every conversation can be resumed.
   */
  conversationGone?(input: {
    sessionId: SessionId
    workdir: string
    resumeValue: string
  }): Promise<string | undefined>
  readTranscript(input: {
    sessionId: SessionId
    workdir: string
    resumeValue: string
    range: Omit<RuntimeHistoryRange, 'direction'> & { direction?: RuntimeHistoryRange['direction'] }
  }): Promise<RuntimeHistoryPage>
  readArchive(input: {
    workdir: string
    resumeValue: string
  }): Promise<{ path: string; bytes: Uint8Array } | undefined>
  /** Report the provider fields carried by a successfully completed assistant turn. */
  reportObservedConfiguration?(input: {
    sessionId: SessionId
    model: string
    effort?: string
  }): void
  /** Report the permission mode the CLI says the session is in (POD-6858
   *  §4.8): the chat view's mode chip shows it over the requested one. */
  reportObservedMode?(input: { sessionId: SessionId; mode: string }): void
  /** Report accepted turns that cannot be delivered after teardown or failure. */
  onQueueAbandoned?: OnQueueAbandoned
  /**
   * END THE SESSION'S ENGINE (POD-4499). The contract runtime owns turns; the
   * engine host owns the per-session `claude` child the turns rode. Absent =
   * no engine (tests, embedded fakes). `retire` true (stop/kill) clears the
   * adopt journal; false (hibernate) keeps it — the session persists and a
   * later resume (or a daemon-restart adopt) rebinds by label.
   */
  stopEngine?(sessionId: SessionId, retire: boolean): Promise<void> | void
  /** Drop every engine hold WITHOUT ending engines (daemon shutdown): the
   *  host owns them now, and the journals stay so the next generation adopts
   *  the survivors. */
  releaseEngines?(): void
  /**
   * THE ENGINE'S PROCESS IDENTITY for this session, read LIVE (POD-4612): its
   * durable label as the key, its scope unit where the platform has one, and
   * its pid while this daemon holds it. The handle's binding carries it, so
   * the generic server-family reap measures a Claude engine exactly as it
   * measures codex — the key never changes for a session, the pid appears
   * once an engine is held. Absent = no engine host (tests, conformance
   * fakes): the binding keeps the in-memory key.
   */
  processFor?(sessionId: SessionId): ProcessIdentity
}

interface QueuedTurn {
  input: TurnInput
  options: SendOptions
}

interface SessionCore {
  detail?: ReturnType<NonNullable<ClaudeSdkRuntimeHost['agentDetail']>>
  stopContextWatch?: () => void
  stopEngineWatch?: () => void
  /** Claude's own state (POD-9459), once it has reported one. It decides nothing about turns. */
  status?: ClaudeSdkStatusReducer
  /** The same from the last daemon life, until the engine's past was read. */
  savedStatus?: ClaudeSdkStatusPosition
  /** What a person has to answer, by interaction. */
  needs: Map<string, NonNullable<AgentState['need']>>
  watchedObserverGeneration?: number
  sessionId: SessionId
  spec: SessionSpec
  binding: SessionBinding
  state: AgentRuntimeState
  seq: number
  turnEpoch: number
  turnOpen: boolean
  /** The uuid of the open turn's user line. Survives this runtime's shutdown in
   *  the stream position, because the CLI's turn does too (POD-9262). */
  turnLine?: string
  /** A user line is out to the CLI and not yet acknowledged (POD-4836):
   *  settles when the CLI acks it or the attempt fails. The turn is not open,
   *  but the child is taken — busy for every send, and an interrupt waits for
   *  the turn this may open. */
  delivering?: Promise<unknown>
  fenced: Set<number>
  observerGeneration: number
  log: { seq: number; event: RuntimeEvent }[]
  wakers: Set<() => void>
  interactions: Map<string, PendingInteraction>
  answered: Set<string>
  interactionResponders: Map<string, (answer: unknown) => void | Promise<void>>
  /** How often the open requests ended with Claude's run (POD-9465). */
  requestsEnded: number
  queue: QueuedTurn[]
  lease: SessionLease | null
  alive: boolean
  disposed: boolean
  oomEvents: number
  watchers: Map<WatchLevel, number>
  active?: ClaudeSdkTurnHandle
  interruptRequested: boolean
  /** What the provider said about the interrupt that closed this turn, kept so
   *  the durable record can distinguish a confirmed stop from an assumed one. */
  interruptConfirmation?: 'accepted' | 'unconfirmed'
  /** Interrupt requests outstanding for the open turn. A second press while the
   *  first is in flight must not mint a second record for one stop. */
  interruptsInFlight: number
  /** The last turn epoch that has already been told, durably, that there was
   *  nothing to interrupt. Bounds the idle-interrupt receipt to one per epoch so
   *  a repeatedly-pressed button cannot bury the transcript. */
  idleInterruptNotedEpoch: number
  /** The text of the open turn's messages still being written, kept at every
   *  watch level so a snapshot can be sent again (POD-9051). */
  inProgress: InProgressText
  /** The live items a read-on holds (POD-9055), and the read-on running, if any. */
  readOnGate: ReadOnGate
  readingOn?: Promise<ReadOnOutcome>
  partialItemId: string
  /** Podium-owned item ids already published (tool summaries). See
   *  `notePublishedToolItem`. */
  publishedToolItems: Set<string>
  /** The file items' identity gate: identity to published content. */
  fileItems: Map<string, string>
  /** Ids of the file items published, for the turn-end record wait. */
  fileIds: Set<string>
  /** Turns waiting for a record id from the file. */
  recordWaiters: Map<string, Array<() => void>>
  /** The conversation the file tail follows, and how to stop it. */
  watchedResume?: string
  watch?: ClaudeSdkTranscriptWatch
  heldMessages: Set<HeldMessage>
  receiptTimer?: ReturnType<typeof setTimeout>
  receiptReading: boolean
  receiptPollMs: number
  handleGeneration: number
  textDeliveries: number
  lastRequestedModel?: ModelPolicy
  conversationStarted: boolean
}

export interface ClaudeSdkRuntime extends RuntimeDriver {
  /** The RuntimeDriver view used by daemon registries that accept several concrete runtimes. */
  readonly driver: RuntimeDriver
  createWithId(sessionId: SessionId, spec: SessionSpec): Promise<AgentSessionHandle>
  resumeWithId(sessionId: SessionId, ref: ResumeRef, spec: SessionSpec): Promise<AgentSessionHandle>
  /** Take up the turn the CLI kept running while its daemon was replaced
   *  (POD-9262). A no-op when no engine survived. */
  rejoinOpenTurn(sessionId: SessionId, open: ClaudeSdkOpenTurn): Promise<void>
  /** Hear the engine that survived its daemon with no turn of ours open (POD-9459). */
  attachEngine(sessionId: SessionId): Promise<void>
  handleFor(sessionId: SessionId): AgentSessionHandle | undefined
  bindings(): readonly SessionBinding[]
  dispose(): void
  permissionRequested(sessionId: SessionId, request: ClaudeSdkPermissionRequest): void
  testInteractionRequested(sessionId: SessionId, spec: InteractionAskSpec): string
  processEvent(sessionId: SessionId, event: ProcessEvent): void
  restartSupervisor(): void
  textDeliveries(sessionId: SessionId): number
  requestedModel(sessionId: SessionId): ModelPolicy | undefined
}

const refuse = (reason: Refusal['reason'], detail?: string): Refusal => ({ reason, detail })

function summarizeInput(input: unknown): string | undefined {
  if (input === undefined) return undefined
  try {
    const text = typeof input === 'string' ? input : JSON.stringify(input)
    return text.length > 240 ? `${text.slice(0, 237)}...` : text
  } catch {
    return undefined
  }
}

export function createClaudeSdkRuntime(
  host: ClaudeSdkRuntimeHost,
  // The session's handle lives on the supervisor's entry (POD-4610): this
  // family binds into the slot and reads it back, and keeps no index of its own.
  slots: SessionDriverSlots,
): ClaudeSdkRuntime {
  const cores = new Map<SessionId, SessionCore>()
  const processCores = new Map<string, SessionCore>()
  /**
   * WHAT HIBERNATE LEAVES BEHIND, so `adopt` can wake it (POD-4612). The
   * server family's contract is that a parked session comes back under its
   * own id, on its own conversation and its own sticky model — codex keeps
   * its journal for that, and this is the driver-side twin: `hibernate()`
   * records the core's spec and binding, `stop()`/`kill()` forget it, and a
   * new incarnation of the id supersedes it. The engine's own journal (the
   * session layer's) is what a daemon RESTART wakes from; this answers the
   * same promise inside one daemon life.
   */
  const parked = new Map<SessionId, { spec: SessionSpec; binding: SessionBinding }>()
  /** Each session's last coarse stream position in this daemon life (POD-6280). */
  const streamPositions = new Map<SessionId, ClaudeSdkStreamPosition>()

  const cursorAt = (core: SessionCore, seq = core.seq): ProviderCursor => ({
    segmentId: core.binding.process.key,
    ...(core.binding.resume ? { providerSessionId: core.binding.resume.value } : {}),
    components: { seq },
  })

  const contextRelays = new WeakMap<SessionCore, RuntimeContextRelay>()
  function contextFor(core: SessionCore): RuntimeContextRelay {
    let relay = contextRelays.get(core)
    if (!relay) {
      relay = new RuntimeContextRelay({
        binding: () => core.binding,
        causal: () => ({
          at: host.now(),
          provenance: 'live',
          cursor: cursorAt(core, core.seq + 1),
          observerGeneration: core.observerGeneration,
          turnEpoch: core.turnEpoch,
        }),
        probe: {
          request: (operation, options) =>
            host.requestNative?.(core.sessionId, operation, options) ??
            Promise.reject(new Error('No existing native context transport')),
        },
        emit: (event) => push(core, event, event.at, event),
      })
      contextRelays.set(core, relay)
    }
    return relay
  }

  function push(
    core: SessionCore,
    body: RuntimeEventBody,
    at = host.now(),
    causal?: CausalEnvelope,
  ): void {
    // A read-on holds the live finished items until its own are out (POD-9055).
    if (body.t === 'item' && body.item.kind === 'complete' && core.readOnGate.hold(body.item.item))
      return
    core.seq += 1
    core.log.push({
      seq: core.seq,
      event: {
        ...body,
        at,
        provenance: 'live',
        cursor: cursorAt(core, core.seq),
        observerGeneration: core.observerGeneration,
        turnEpoch: core.turnEpoch,
        ...causal,
      },
    })
    contextFor(core).event(core.log[core.log.length - 1]!.event)
    if (core.log.length > 512) core.log.splice(0, core.log.length - 512)
    // The record of an item ends its in-progress text, and a turn boundary ends
    // all of it: neither may be sent again as a snapshot (POD-9051).
    if (body.t === 'item' && body.item.kind === 'complete') {
      core.inProgress.finish(streamItemIdOf(body.item.item))
    } else if (body.t === 'turn') core.inProgress.clear()
    // Only coarse events checkpoint at the gate, so only they need to survive
    // a restart, and a per-token write would cost a file write per token.
    if (!(body.t === 'item' && body.item.kind !== 'complete')) recordPosition(core)
    for (const wake of [...core.wakers]) wake()
  }

  function recordPosition(core: SessionCore): void {
    const outputSeq = host.engineOutputSeq?.(core.sessionId)
    const status = core.status
      ? {
          memory: core.status.memory,
          ...(outputSeq !== undefined ? { outputSeq: String(outputSeq) } : {}),
        }
      : core.savedStatus
    const position: ClaudeSdkStreamPosition = {
      seq: core.seq,
      turnEpoch: core.turnEpoch,
      observerGeneration: core.observerGeneration,
      bindingVersion: core.binding.bindingVersion,
      ...(core.turnLine
        ? {
            openTurn: {
              line: core.turnLine,
              ...(core.state.turnStartedAt ? { startedAt: core.state.turnStartedAt } : {}),
            },
          }
        : {}),
      ...(status ? { status } : {}),
    }
    streamPositions.set(core.sessionId, position)
    host.streamPosition?.record(core.sessionId, position)
  }

  /** Claude's own state goes to its owner, and what the next daemon life needs beside it. */
  function reportStatus(core: SessionCore, next: AgentState | undefined): void {
    if (!next || !host.agentState) return
    host.agentState.report(core.sessionId, next)
    recordPosition(core)
  }

  function hearDetail(detail: NonNullable<SessionCore['detail']>, line: Record<string, unknown>) {
    if (line.parent_tool_use_id) return
    if (line.type === 'system' && line.subtype === 'background_tasks_changed') {
      const tasks: SessionAgentDetail['tasks'] = []
      for (const task of Array.isArray(line.tasks) ? line.tasks : []) {
        if (!isRecord(task) || task.ambient === true) continue
        const id = stringField(task, 'task_id')
        const title = stringField(task, 'description')
        if (id && title)
          tasks.push({
            id,
            title,
            kind:
              task.task_type === 'local_agent' || task.task_type === 'remote_agent'
                ? 'agent'
                : 'command',
          })
      }
      detail.replace(tasks)
    } else if (
      line.type === 'result' ||
      (line.subtype === 'session_state_changed' && line.state === 'idle')
    ) {
      detail.finished()
    } else if (isRecord(line.message) && Array.isArray(line.message.content)) {
      for (const block of line.message.content) {
        if (!isRecord(block)) continue
        if (
          line.type === 'assistant' &&
          block.type === 'tool_use' &&
          typeof block.name === 'string'
        ) {
          detail.tool(stringField(block, 'id') ?? '', block.name, block.input)
        } else if (line.type === 'user' && block.type === 'tool_result') {
          detail.finished(stringField(block, 'tool_use_id'))
        }
      }
    }
  }

  function hearEngineLine(core: SessionCore, line: unknown): void {
    if (!isRecord(line)) return
    if (core.detail) hearDetail(core.detail, line)
    if (!host.agentState) return
    if (!core.status) {
      // A Claude that does not report its state keeps the one its turns say.
      if (line.subtype !== 'session_state_changed') return
      core.status = createClaudeSdkStatusReducer(host.agentState.read(core.sessionId))
    }
    reportStatus(core, core.status.line(line, host.now()))
    if (line.subtype === 'session_state_changed' && line.state === 'idle') endRequests(core)
  }

  /**
   * A REQUEST OF A RUN CLAUDE STARTED ITSELF (POD-9465), as it does when its background command
   * ends. Such a run is no turn of ours: no message, no receipt. Its requests are the engine's,
   * shown and answered like a turn's.
   */
  function openOwnRequest(core: SessionCore, request: ClaudeSdkPermissionRequest): void {
    if (core.interactions.has(request.id) || core.answered.has(request.id)) return
    const answer = (id: string, reply: ClaudePermissionAnswer) =>
      host.answerRequest?.(core.sessionId, id, reply)
    core.interactionResponders.set(request.id, (reply) =>
      answer(request.id, reply as ClaudePermissionAnswer),
    )
    void routePermission(core, request, answer).catch((error: unknown) => {
      log.warn('could not show a request of Claude', { sessionId: core.sessionId, error })
    })
  }

  /** Claude is idle or gone, so it waits for no answer: every open request ends, a turn's too. */
  function endRequests(core: SessionCore): void {
    core.requestsEnded += 1
    if (core.interactions.size === 0) return
    for (const id of [...core.interactions.keys()]) {
      forgetRequest(core, id)
      push(core, { t: 'interaction', ev: { ev: 'expired', id, at: host.now() } })
    }
    requestsSettled(core)
  }

  /** The request is over. `false`: it was already. */
  function forgetRequest(core: SessionCore, id: string): boolean {
    core.interactionResponders.delete(id)
    core.needs.delete(id)
    core.answered.add(id)
    return core.interactions.delete(id)
  }

  /** Nobody waits for a person any more: Claude goes on, or the next message goes in. */
  function requestsSettled(core: SessionCore): void {
    if (core.interactions.size > 0) return
    // A turn that closed meanwhile has said how it ended.
    if (core.turnOpen) foldState(core, { kind: 'activity' })
    else if (core.state.phase === 'needs_user') foldState(core, { kind: 'session_started' })
    void drain(core)
  }

  function hearEngineNews(core: SessionCore, news: ClaudeEngineNews): void {
    if (news.kind === 'request') {
      openOwnRequest(core, news.request)
      return
    }
    if (news.kind !== 'past') {
      core.detail?.clear()
      endRequests(core)
    }
    if (!host.agentState) return
    const saved = core.savedStatus
    core.savedStatus = undefined
    if (!core.status && !saved && news.kind !== 'past') return
    const status =
      core.status ??
      createClaudeSdkStatusReducer(host.agentState.read(core.sessionId), saved?.memory)
    const at = host.now()
    let next: AgentState | undefined
    switch (news.kind) {
      case 'past': {
        const unseen =
          saved?.outputSeq !== undefined ? news.since(BigInt(saved.outputSeq)) : undefined
        next = status.restore(news.lines, unseen, at)
        if (!next) return // this Claude does not report its state
        break
      }
      case 'exited':
        next = status.ended(
          {
            failure: `the Claude model host process exited ${news.how} before the turn finished`,
            interrupted: core.interruptRequested,
          },
          at,
        )
        break
      case 'none':
        next = status.ended({}, at)
        break
      case 'lost':
        next = status.lost(
          news.detail &&
            `Podium lost its connection to Claude before the turn finished: ${news.detail}`,
          at,
        )
    }
    core.status = status
    reportStatus(core, next)
  }

  /** A person has to answer: both states say so. */
  function foldNeed(
    core: SessionCore,
    interactionId: string,
    change: Extract<AgentStateEvent, { kind: 'needs_user' }>,
  ): void {
    foldState(core, change)
    const { kind: _, need, ...content } = change
    const kind = content.ask?.toolName === 'ExitPlanMode' ? 'plan' : need
    core.needs.set(interactionId, { kind, ...content })
    reportStatus(core, core.status?.request(core.needs.get(interactionId), host.now()))
  }

  function openTurn(core: SessionCore, origin: SendOptions['origin']): number {
    core.turnEpoch += 1
    core.turnOpen = true
    push(core, { t: 'turn', ev: { ev: 'started', turnEpoch: core.turnEpoch, origin } })
    // Open the epoch before its causal state event so the server gate admits it.
    foldState(core, { kind: 'prompt_submitted' })
    return core.turnEpoch
  }

  function foldState(core: SessionCore, change: AgentStateEvent): void {
    const at = host.now()
    core.state = reduceAgentState(core.state, change, at)
    push(core, { t: 'state', change }, at)
  }

  function publishItem(core: SessionCore, item: TranscriptItem): void {
    push(core, { t: 'item', item: { kind: 'complete', item } })
  }

  function watchReceipt(
    core: SessionCore,
    uuid: string,
    options: SendOptions,
    exited: Promise<void> | undefined,
    late = false,
  ): void {
    const message: HeldMessage = {
      uuid,
      resumeValue: core.binding.resume?.value ?? '',
      options,
      deadline: Date.now() + RECEIPT_WATCH_MS,
      exited: false,
      late,
    }
    core.heldMessages.add(message)
    void exited?.then(() => {
      if (!core.heldMessages.has(message)) return
      message.exited = true
      // Read again now, from a timer: the read that decides must start after
      // the exit, and a late watch only after its `unverified` answer settled.
      rearmReceipts(core, 0)
    })
    // A late watch reads from a timer too, for the same second reason.
    rearmReceipts(core, late ? 100 : undefined)
  }

  function rearmReceipts(core: SessionCore, delayMs?: number): void {
    core.receiptPollMs = 100
    if (core.receiptTimer) clearTimeout(core.receiptTimer)
    core.receiptTimer = undefined
    if (delayMs === undefined) {
      void readReceipts(core)
      return
    }
    core.receiptTimer = setTimeout(() => {
      core.receiptTimer = undefined
      void readReceipts(core)
    }, delayMs)
    core.receiptTimer.unref?.()
  }

  /**
   * THE PROCESS EXITED AND ITS HISTORY LACKS THE LINE (POD-4887; POD-4819 §6.1
   * N4). Measured on 2.1.284 (POD-4862): nothing the CLI held survives its
   * exit — a queued line, a line killed right after its ack — and the resumed
   * conversation does not hold it. So a transcript read that STARTED after the
   * exit, and found no record under our uuid, proves it is not in the
   * conversation (the model may still have seen it once). A read that failed
   * proves nothing.
   */
  const EXITED_WITHOUT_IT =
    'Claude exited and its transcript, read after the exit, does not hold it'

  /** One read for all held lines. A turn ending, including an API error, is
   * not a negative receipt and does not close these watches (POD-4819 §6.2). */
  async function readReceipts(core: SessionCore): Promise<void> {
    if (core.receiptReading || core.disposed || core.heldMessages.size === 0) return
    core.receiptReading = true
    try {
      const pending = [...core.heldMessages]
      for (const resumeValue of new Set(pending.map((message) => message.resumeValue))) {
        const messages = pending.filter((message) => message.resumeValue === resumeValue)
        // Which of them this read can decide: those whose exit came before it.
        const readAfterExit = new Set(messages.filter((message) => message.exited))
        const archive = await host
          .readArchive({ workdir: core.spec.workdir, resumeValue })
          .catch(() => undefined)
        if (core.disposed) return
        const found = archive
          ? claudeTranscriptReceipts(
              archive.bytes,
              resumeValue,
              new Set(messages.map((message) => message.uuid)),
            )
          : new Map<string, TranscriptItem>()
        for (const message of messages) {
          if (!core.heldMessages.has(message)) continue
          const item = found.get(message.uuid)
          if (item) {
            core.heldMessages.delete(message)
            // The file's own record, so it shares the tail's identity gate.
            emitFileItems(core, [item])
            const harnessRef: HarnessRef = [{ kind: 'claude-uuid', id: message.uuid }]
            if (message.late) {
              message.options.onLateProof?.({ transcriptItem: { id: item.id }, harnessRef })
            } else {
              message.options.onTranscriptItem?.({ id: item.id }, harnessRef)
            }
          } else if (readAfterExit.has(message)) {
            core.heldMessages.delete(message)
            if (archive) message.options.onUnrecorded?.(EXITED_WITHOUT_IT, 'agent-exited')
            else if (!message.late) {
              // The history could not be read after the exit: nothing proven.
              message.options.onUnrecorded?.('Claude exited and its transcript could not be read')
            }
          } else if (Date.now() >= message.deadline) {
            core.heldMessages.delete(message)
            // Neither an unreadable file nor a timer proves a "no": the watch
            // closes unconfirmed, and a late watch closes in silence.
            if (!message.late) {
              message.options.onUnrecorded?.(
                'Claude transcript receipt watch ended without a record',
              )
            }
          }
        }
      }
    } finally {
      core.receiptReading = false
      if (!core.disposed && core.heldMessages.size > 0) {
        core.receiptTimer = setTimeout(() => {
          core.receiptTimer = undefined
          void readReceipts(core)
        }, core.receiptPollMs)
        core.receiptTimer.unref?.()
        core.receiptPollMs = Math.min(core.receiptPollMs * 2, 1000)
      }
    }
  }

  /**
   * HOW MANY TOOL-ITEM IDS ONE SESSION REMEMBERS.
   *
   * Only large enough that a duplicate can never arrive after its id has been
   * forgotten in practice — duplicates come from the provider re-reporting a
   * message it already sent within the same conversation, not from a call
   * thousands of tools ago. The bound exists so a session that runs for days
   * cannot grow this set without limit.
   */
  const TOOL_ITEM_MEMORY = 4096
  /** How many file items one session remembers for the identity gate. */
  const FILE_ITEM_MEMORY = 4096
  /**
   * How long a finished turn waits for its final record in the file. The tail
   * polls (the Store tailer's cadence); a record the CLI never writes cannot
   * hold the turn open past this. Late, it still lands: the gate admits a
   * complete item in the epoch it closed.
   */
  const TURN_RECORD_WAIT_MS = 3_000

  /**
   * PUBLISH ONE TOOL ITEM AT MOST ONCE (POD-3050).
   *
   * The provider re-reports messages: a resumed conversation replays them, and a
   * superseded assistant message arrives again in corrected form. Every such
   * copy carries the SAME `tool_use.id`, so identity — not arrival order, not a
   * count — is what distinguishes a repeat from a second call. Returns true when
   * the item is new and should be published.
   */
  function notePublishedToolItem(core: SessionCore, id: string): boolean {
    if (core.publishedToolItems.has(id)) return false
    core.publishedToolItems.add(id)
    if (core.publishedToolItems.size > TOOL_ITEM_MEMORY) {
      // Sets iterate in insertion order, so this drops the oldest id.
      const oldest = core.publishedToolItems.values().next()
      if (!oldest.done) core.publishedToolItems.delete(oldest.value)
    }
    return true
  }

  /**
   * ONE IDENTITY GATE FOR THE FILE'S ITEMS (POD-6280), the terminal driver's
   * rule: an item is published when its identity is new or its content
   * changed. A record the turn-end stamper re-marks as the answer comes back
   * under the same identity with new content, and replaces the row it was.
   */
  /**
   * `force`: the read-on after a rebind (POD-9055) sends what follows the stored position even
   * when this core already sent that version; the server's item store tells no one twice.
   */
  function emitFileItems(core: SessionCore, items: readonly TranscriptItem[], force = false): void {
    for (const read of items) {
      const item = withThoughtTimes(core, read)
      const identity = item.cursor ?? item.id
      const version = JSON.stringify(item)
      if (!force && core.fileItems.get(identity) === version) continue
      core.fileItems.set(identity, version)
      core.fileIds.add(item.id)
      // Sets and maps iterate in insertion order: drop the oldest.
      if (core.fileItems.size > FILE_ITEM_MEMORY) {
        const oldest = core.fileItems.keys().next()
        if (!oldest.done) core.fileItems.delete(oldest.value)
      }
      if (core.fileIds.size > FILE_ITEM_MEMORY) {
        const oldest = core.fileIds.values().next()
        if (!oldest.done) core.fileIds.delete(oldest.value)
      }
      publishItem(core, item)
      const waiting = core.recordWaiters.get(item.id)
      if (waiting) {
        core.recordWaiters.delete(item.id)
        for (const wake of waiting) wake()
      }
    }
  }

  /**
   * A THOUGHT THIS DRIVER WATCHED STREAM (POD-9068) is stamped with the times
   * of its stream: it began at its block's start and ended at its block's
   * stop. The record alone has one time, written as the block ended, so a
   * thought read only from the file keeps that and no duration.
   */
  function withThoughtTimes(core: SessionCore, item: TranscriptItem): TranscriptItem {
    if (item.role !== 'thinking') return item
    const times = core.inProgress.thinkingTimes(streamItemIdOf(item))
    if (!times) return item
    const endTs = times.endedAt ?? item.ts
    return {
      ...item,
      ts: times.startedAt,
      thinking: { visibility: item.thinking?.visibility ?? 'full', ...(endTs ? { endTs } : {}) },
    }
  }

  /**
   * Tail the conversation's file, once per conversation the core is on. Called as a turn starts,
   * is taken up again, takes a steered line and ends: a file that was missing can be there then.
   */
  function watchFile(core: SessionCore, from: 'start' | 'end'): void {
    const resumeValue = core.binding.resume?.value
    if (!host.watchTranscript || core.disposed || !resumeValue) return
    if (
      core.watchedResume === resumeValue &&
      core.watchedObserverGeneration === core.observerGeneration
    ) {
      core.watch?.look()
      return
    }
    core.watch?.stop()
    core.watchedResume = resumeValue
    const generation = core.observerGeneration
    core.watchedObserverGeneration = generation
    core.watch = host.watchTranscript(
      {
        sessionId: core.sessionId,
        workdir: core.spec.workdir,
        resumeValue,
        from,
        turnOpen: () => core.turnOpen,
      },
      (items) => {
        if (core.disposed || core.watchedResume !== resumeValue) return
        emitFileItems(core, items)
      },
      (payload, source) => {
        if (
          !core.disposed &&
          core.observerGeneration === generation &&
          core.watchedResume === resumeValue &&
          source.at
        )
          contextFor(core).observe(payload, {
            ...source,
            at: source.at,
            observerGeneration: core.observerGeneration,
            turnEpoch: core.turnEpoch,
          })
      },
      () => {
        if (!core.disposed && core.observerGeneration === generation)
          contextFor(core).invalidate('reset')
      },
    )
  }

  function unwatchFile(core: SessionCore): void {
    core.watch?.stop()
    core.watch = undefined
    core.watchedResume = undefined
    for (const waiting of core.recordWaiters.values()) for (const wake of waiting) wake()
    core.recordWaiters.clear()
  }

  /** Resolves once the tail delivered the record `id`, or after the bound. */
  function fileRecord(core: SessionCore, id: string | undefined): Promise<void> {
    if (!id || !host.watchTranscript || core.disposed) return Promise.resolve()
    if (core.fileIds.has(id)) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(done, TURN_RECORD_WAIT_MS)
      function done(): void {
        clearTimeout(timer)
        resolve()
      }
      const waiting = core.recordWaiters.get(id) ?? []
      waiting.push(done)
      core.recordWaiters.set(id, waiting)
    })
  }

  /** The CLI's summary of a step's calls (POD-6258). Published live and
   *  recorded, because the CLI's own JSONL never carries it. */
  function publishToolSummary(core: SessionCore, summary: ClaudeSdkToolSummary): void {
    const annotation = toolSummaryAnnotation({
      id: `tool-summary:${summary.id}`,
      text: summary.summary,
      toolUseIds: summary.toolUseIds,
      ts: host.now(),
    })
    if (!annotation || !notePublishedToolItem(core, annotation.item.id)) return
    publishItem(core, annotation.item)
    void host.recordAnnotation?.(core.sessionId, annotation).catch(() => {
      // Lost on the next reload, never wrong: the run keeps Podium's own name.
    })
  }

  /** A system transcript item is the operator's copy of the record. The runtime
   *  event stream is the machine's; both are pushed, and neither substitutes for
   *  the other — the daemon forwards `complete` items to the durable transcript,
   *  which is where a human looking at a stopped turn actually goes. */
  function publishSystemNote(core: SessionCore, id: string, text: string): void {
    publishItem(core, { id, role: 'system', text, ts: host.now() })
  }

  /**
   * THE DURABLE RECORD OF A STOPPED TURN, and the defect this issue is about.
   *
   * A turn that ended because the operator interrupted it used to close with a
   * verdict and nothing else: no transcript item, no explanation, nothing a
   * human reading the conversation back could see. The turn simply stopped
   * mid-sentence, which is indistinguishable from the model losing its nerve.
   *
   * Exactly-once is inherited from the caller rather than re-implemented here:
   * `closeTurn` fences its epoch before doing anything, and returns early on an
   * epoch already in `core.fenced`, so every path into this function runs at
   * most once per turn. The item id carries the epoch too, so even a replayed
   * log cannot present two records as two separate stops.
   */
  function publishInterruptRecord(core: SessionCore, epoch: number): void {
    const confirmed = core.interruptConfirmation === 'accepted'
    /**
     * MINTED BY THE SHARED HEADLESS MAPPING (POD-3090), not by hand. The record
     * this driver already wrote was invisible: a plain system note carrying no
     * `event`, so the chat's interrupt arm — the stop rule a terminal session
     * gets for free — never fired for it. Going through the mapping keeps this
     * family's wording and its system role (its consumers key on both) and adds
     * the one field that makes the stop READ as a stop, in the same shape codex
     * and opencode now emit.
     */
    const item = headlessInterruptMark({
      family: 'claude-sdk',
      sessionId: core.sessionId,
      turnEpoch: epoch,
      at: host.now(),
      result: { kind: 'completed', verdict: 'interrupted' },
      role: 'system',
      text: confirmed
        ? 'Turn interrupted by the operator.'
        : 'Turn interrupted by the operator; the model host did not confirm the interrupt before the turn ended.',
    })
    if (item) publishItem(core, item)
  }

  function closeTurn(core: SessionCore, result: 'done' | 'interrupted' | Error): void {
    const epoch = core.turnEpoch
    if (!core.turnOpen || core.fenced.has(epoch)) return
    core.fenced.add(epoch)
    core.turnOpen = false
    core.turnLine = undefined
    core.active = undefined
    if (result instanceof Error) {
      const interrupted = core.interruptRequested
      const failure = interrupted
        ? { errorClass: 'interrupted' as const, retryable: true }
        : classifyClaudeSdkFailure(result.message)
      const detail = redactClaudeSdkFailureDetail(result.message)
      const reason = interrupted
        ? ('interrupted' as const)
        : failure.errorClass === 'authentication'
          ? ('auth-expired' as const)
          : failure.errorClass === 'usage_limit' || failure.errorClass === 'rate_limit'
            ? ('rate-limit' as const)
            : failure.errorClass === 'timeout'
              ? ('timeout' as const)
              : ('provider-error' as const)
      const disposition = interrupted
        ? ('retryable' as const)
        : failure.errorClass === 'authentication'
          ? ('needs-human' as const)
          : failure.retryable
            ? ('retryable' as const)
            : ('fatal' as const)
      // AN OPERATOR STOP IS NOT A FAILED TURN, even when the SDK ends it by
      // throwing. Folded as `turn_failed` it left the session `errored`, which
      // the delivery queue never types into: every later message, a continue
      // included, failed as "agent not accepting input". The turn event below
      // still says how the turn ended; the state says the agent is at rest,
      // the same fold grok-acp and opencode make for an interrupted failure.
      const change: AgentStateEvent = interrupted
        ? { kind: 'turn_completed', verdict: { kind: 'interrupted' } }
        : {
            kind: 'turn_failed',
            errorClass: failure.errorClass,
            retryable: failure.retryable,
            ...(detail ? { detail } : {}),
          }
      // Causal fold before the turn-close event: the durable gate rejects any
      // non-process event once the epoch is closed, so the error class has to
      // land on state (and the transcript) first.
      foldState(core, change)
      if (interrupted) {
        publishInterruptRecord(core, epoch)
      } else {
        const error = {
          class: failure.errorClass,
          retryable: failure.retryable,
          ...(detail ? { detail } : {}),
        }
        publishItem(core, {
          id: `claude-sdk-error-${core.sessionId}-${epoch}`,
          role: 'system',
          text: formatAgentError(error),
          ts: host.now(),
        })
      }
      push(core, {
        t: 'turn',
        ev: {
          ev: 'failed',
          turnEpoch: epoch,
          reason,
          disposition,
          ...(detail ? { detail } : {}),
        },
      })
    } else {
      foldState(core, { kind: 'turn_completed', verdict: { kind: result } })
      if (result === 'interrupted') publishInterruptRecord(core, epoch)
      push(core, { t: 'turn', ev: { ev: 'completed', turnEpoch: epoch, verdict: result } })
    }
    core.interruptRequested = false
    core.interruptConfirmation = undefined
    core.interruptsInFlight = 0
    void drain(core)
  }

  /**
   * Request an interrupt from the provider and record what came back.
   *
   * The contract's `interrupt()` resolves `void` and says to watch the stream,
   * so the stream is where every one of these outcomes has to land. Before this
   * existed the request was a write with no read at all: the flag was set, the
   * child was poked, and whether the provider stopped anything was never asked
   * and never told.
   *
   * ONE STOP, ONE RECORD. `interruptsInFlight` covers the operator pressing the
   * button twice; the epoch fence inside `closeTurn` covers the record itself.
   * A REJECTION UNSETS THE FLAG, which is what keeps late completion honest: a
   * turn whose interrupt the provider declined goes on to finish normally, and
   * must be reported as the completion it is rather than as a stop that never
   * happened.
   */
  async function requestInterrupt(core: SessionCore): Promise<void> {
    const epoch = core.turnEpoch
    const active = core.active
    core.interruptRequested = true
    core.interruptsInFlight += 1
    let ack: ClaudeSdkInterruptAck
    try {
      if (active?.requestInterrupt) {
        ack = await active.requestInterrupt()
      } else {
        await active?.interrupt()
        ack = {
          outcome: 'unconfirmed',
          detail: 'this Claude SDK host offers no interrupt confirmation channel',
        }
      }
    } catch (error) {
      ack = {
        outcome: 'unconfirmed',
        detail: error instanceof Error ? error.message : String(error),
      }
    }
    core.interruptsInFlight -= 1
    // The turn moved on while we were asking. Its own close already wrote the
    // record; adding another here would describe a turn that no longer exists.
    if (!core.turnOpen || core.turnEpoch !== epoch) return
    if (ack.outcome === 'rejected') {
      // Only the LAST outstanding request may clear the flag: an earlier press
      // that the provider accepted must not be undone by a later one it refused.
      if (core.interruptsInFlight === 0) core.interruptRequested = false
      noteInterruptRefused(core, ack.detail)
      return
    }
    core.interruptConfirmation =
      ack.outcome === 'accepted' ? 'accepted' : (core.interruptConfirmation ?? 'unconfirmed')
  }

  function noteInterruptRefused(core: SessionCore, detail: string): void {
    publishSystemNote(
      core,
      `claude-sdk-interrupt-refused-${core.sessionId}-${core.turnEpoch}`,
      `Interrupt refused by the model provider: ${detail} The turn is still running.`,
    )
  }

  /**
   * THE OPERATOR'S STOP, for whatever the session is doing. A line the CLI has
   * not acked yet (POD-4836) is waited out first: the stop is for the turn it
   * opens, and a line the CLI refused left nothing to stop. With no turn open,
   * Claude's own word says whether it runs (POD-9465).
   */
  async function interruptTurn(core: SessionCore): Promise<void> {
    if (core.delivering) await core.delivering
    const run = core.status?.memory.run
    if (
      !core.turnOpen &&
      host.interruptEngine &&
      (run === 'running' || run === 'requires_action')
    ) {
      const ack = await host.interruptEngine(core.sessionId)
      if (ack.outcome === 'rejected') noteInterruptRefused(core, ack.detail)
      return
    }
    if (!core.turnOpen) {
      // AN INTERRUPT WITH NOTHING TO INTERRUPT IS STILL AN ANSWER. Silence
      // here read to the operator as a stop that had worked, on a session
      // that had never been running. One receipt per epoch, so holding the
      // button down cannot bury the transcript under its own refusals.
      if (core.alive && core.idleInterruptNotedEpoch !== core.turnEpoch) {
        core.idleInterruptNotedEpoch = core.turnEpoch
        publishSystemNote(
          core,
          `claude-sdk-interrupt-idle-${core.sessionId}-${core.turnEpoch}`,
          'Interrupt refused: no turn was in flight.',
        )
      }
      return
    }
    await requestInterrupt(core)
  }

  function openPermission(core: SessionCore, request: ClaudeSdkPermissionRequest): void {
    if (!core.alive || core.interactions.has(request.id) || core.answered.has(request.id)) return
    const summary = summarizeInput(request.input)
    const interaction: PendingInteraction = {
      id: request.id,
      sessionId: core.sessionId,
      kind: 'permission',
      payload: {
        v: 1,
        toolName: request.toolName,
        ...(summary ? { inputSummary: summary } : {}),
        canAlwaysAllow: (request.suggestions?.length ?? 0) > 0,
        ...(request.suggestions?.length ? { suggestions: request.suggestions } : {}),
      },
      askedAt: host.now(),
      source: 'sdk-callback',
      answerable: 'structured',
    }
    core.interactions.set(request.id, interaction)
    push(core, { t: 'interaction', ev: { ev: 'asked', interaction } })
    foldNeed(core, request.id, {
      kind: 'needs_user',
      need: 'permission',
      summary: request.toolName,
      ask: { toolName: request.toolName, ...(summary ? { detail: summary } : {}) },
    })
  }

  /**
   * WHERE ONE `can_use_tool` ASK GOES.
   *
   * D5 (POD-6108): a session below a coordinator is denied the ask-the-user
   * tools, and the denial says where to ask instead. Only those tools wait on
   * the gate. Then POD-9028: an `AskUserQuestion` opens as the question it is,
   * and an `EnterWorktree` into this repository's own worktree is allowed
   * without a person. Every other ask opens a permission card at once.
   */
  async function routePermission(
    core: SessionCore,
    request: ClaudeSdkPermissionRequest,
    answer: (id: string, reply: ClaudePermissionAnswer) => void | Promise<void>,
  ): Promise<void> {
    const { requestsEnded } = core
    if (host.askUserGate && isAskUserTool(request.toolName)) {
      const reason = await askUserRefusal(host.askUserGate, core.sessionId)
      if (reason !== null) {
        await answer(request.id, { decision: 'deny', feedback: reason })
        return
      }
      if (core.requestsEnded !== requestsEnded) return
    }
    if (request.toolName === 'AskUserQuestion') {
      const prompts = askUserQuestionPrompts(request.input)
      if (prompts) {
        openQuestion(core, request, prompts, answer)
        return
      }
    }
    if (request.toolName === 'EnterWorktree') {
      const path = enterWorktreePath(request.input)
      if (path && host.isSessionWorktree && (await isSessionWorktree(core.spec.workdir, path))) {
        if (core.alive) await answer(request.id, { decision: 'allow-once' })
        return
      }
      if (core.requestsEnded !== requestsEnded) return
    }
    openPermission(core, request)
  }

  /** The host's worktree answer; a failure is a no, so the person decides. */
  async function isSessionWorktree(workdir: string, path: string): Promise<boolean> {
    try {
      return (await host.isSessionWorktree?.(workdir, path)) === true
    } catch {
      return false
    }
  }

  /** An `AskUserQuestion` as a question card; the person's picks are the
   *  allow reply's `answers` (POD-9028). */
  function openQuestion(
    core: SessionCore,
    request: ClaudeSdkPermissionRequest,
    questions: QuestionPrompt[],
    answer: (id: string, reply: ClaudePermissionAnswer) => void | Promise<void>,
  ): void {
    if (!core.alive || core.interactions.has(request.id) || core.answered.has(request.id)) return
    const interaction: PendingInteraction = {
      id: request.id,
      sessionId: core.sessionId,
      kind: 'question',
      payload: { v: 1, questions },
      askedAt: host.now(),
      source: 'sdk-callback',
      answerable: 'structured',
    }
    core.interactions.set(request.id, interaction)
    core.interactionResponders.set(request.id, async (raw) => {
      await answer(request.id, askUserQuestionReply(request.input, questions, raw))
    })
    push(core, { t: 'interaction', ev: { ev: 'asked', interaction } })
    foldNeed(core, request.id, {
      kind: 'needs_user',
      need: 'question',
      summary: questions[0]?.question ?? 'AskUserQuestion',
      interview: {
        questions: questions.map((q) => ({
          question: q.question,
          ...(q.header ? { header: q.header } : {}),
          multiSelect: q.multiSelect,
          options: q.options.map((o) => ({ ...o })),
        })),
      },
    })
  }

  function openTestInteraction(core: SessionCore, spec: InteractionAskSpec): string {
    const id = `claude-sdk-test-${core.sessionId}-${core.seq + 1}`
    const interaction = {
      ...spec,
      id,
      sessionId: core.sessionId,
      askedAt: host.now(),
      source: 'sdk-callback' as const,
      answerable: 'structured' as const,
    } as PendingInteraction
    core.interactions.set(id, interaction)
    core.interactionResponders.set(id, () => {})
    const need = spec.kind === 'question' ? 'question' : 'permission'
    push(core, { t: 'interaction', ev: { ev: 'asked', interaction } })
    foldNeed(core, id, { kind: 'needs_user', need, summary: spec.kind })
    return id
  }

  /**
   * TYPE ONE USER LINE, AND SAY WHAT THE CLI DID WITH IT (POD-4836).
   *
   * The line carries a uuid derived from the message id, so the history entry
   * it becomes is named by our id, and every attempt at the same message names
   * the same entry. The receipt waits for the CLI's own ack of that uuid
   * (`ClaudeSdkTurnHandle.accepted`); until then the session is `delivering` —
   * not in a turn, but taken. The turn opens on the ack. Only a line never
   * written can be refused if the attempt fails before it.
   *
   * The ack proves only custody in memory. A duplicate may also be queued
   * or running without a record. Only the session file can name its entry;
   * the held receipt is followed by onTranscriptItem when that proof arrives.
   */
  async function deliver(
    core: SessionCore,
    input: TurnInput,
    options: SendOptions,
  ): Promise<TurnReceipt> {
    const userItemId =
      input.id !== undefined ? claudeUserMessageUuid(input.id) : globalThis.crypto.randomUUID()
    // Set when the turn opens: every provider callback before that is dropped
    // (none is expected — the CLI acks the line before it calls the model).
    let epoch = -1
    let child: ClaudeSdkTurnHandle
    try {
      child = host.startTurn({
        sessionId: core.sessionId,
        spec: core.spec,
        turn: input,
        resumeValue: core.binding.resume?.value ?? host.mintResumeValue(),
        newConversation: !core.conversationStarted,
        userMessageUuid: userItemId,
        onTypingStarted: options.onTypingStarted,
        ...turnCallbacks(core, () => ({ epoch, child })),
      })
    } catch (error) {
      return {
        outcome: 'refused',
        refusal: refuse('not_running', error instanceof Error ? error.message : String(error)),
      }
    }
    const acked = child.accepted
    core.delivering = acked.catch(() => undefined)
    core.active = child
    try {
      // A skipped duplicate resolves here too: its `done` has already settled
      // empty, and closes the turn this opens.
      await acked
    } catch (error) {
      core.delivering = undefined
      if (core.active === child) core.active = undefined
      void child.dispose?.()
      void drain(core)
      // ONLY A LINE NEVER WRITTEN IS A "NO" (POD-4839). A line on the CLI's
      // stdin may be in the transcript whatever ended the turn before its
      // ack — the process exiting, an error result (an HTTP 400 left the
      // prompt recorded, POD-4834) — so that failure is unproven, never a
      // refusal the sender would read as safe to resend.
      if (!wasNeverSent(error)) {
        // WRITTEN, NEVER ACKED: `unverified`. Keep watching for its record, or
        // for the exit that lets the history say it is not there (POD-4887).
        if (!core.disposed && (options.onLateProof || options.onUnrecorded)) {
          watchReceipt(core, userItemId, options, child.exited, true)
        }
        throw new DeliveryUnprovenError('claude-sdk send', error)
      }
      return {
        outcome: 'refused',
        refusal: refuse('not_running', error instanceof Error ? error.message : String(error)),
      }
    }
    core.delivering = undefined
    if (core.disposed) {
      options.onUnrecorded?.('Claude session closed before its transcript record was seen')
    } else {
      watchReceipt(core, userItemId, options, child.exited)
    }
    if (!core.alive) {
      // Stopped while the ack was on its way: the CLI took the line, so it is
      // accepted, but no turn opens on a session that has ended.
      return accepted(options, userItemId, core.turnEpoch)
    }
    const conversationIsNew = !core.conversationStarted
    core.turnLine = userItemId
    epoch = openTurn(core, options.origin)
    watchFile(core, conversationIsNew ? 'start' : 'end')
    core.inProgress.clear()
    core.partialItemId = `claude-sdk-${core.sessionId}-${epoch}`
    core.textDeliveries += 1
    core.lastRequestedModel = input.overrides?.supported ? input.overrides.value : core.spec.model
    core.conversationStarted = true
    settleTurn(core, child, epoch)
    return accepted(options, userItemId, epoch)
  }

  /** What a running turn reports while it is the open one. */
  function turnCallbacks(
    core: SessionCore,
    turn: () => { epoch: number; child: ClaudeSdkTurnHandle },
  ): ClaudeSdkTurnCallbacks {
    return {
      onPartialText(text, itemHint) {
        if (!core.turnOpen || core.turnEpoch !== turn().epoch) return
        if (itemHint) core.partialItemId = itemHint
        // Kept whether or not anyone watches: a watch taken mid-message
        // starts from a snapshot of all of it (POD-9051).
        const delta = core.inProgress.set(core.partialItemId, text)
        if (delta && (core.watchers.get('fine') ?? 0) > 0) push(core, { t: 'item', item: delta })
      },
      onThinking(step) {
        if (!core.turnOpen || core.turnEpoch !== turn().epoch) return
        // The thought streams under the name its record will carry
        // (POD-9068). Kept whether or not anyone watches, like text.
        const itemId = claudeThinkingStreamId(step.messageId || core.partialItemId)
        const at = host.now()
        if (step.phase === 'end') {
          core.inProgress.endThinking(itemId, at)
          return
        }
        const delta =
          step.phase === 'start'
            ? core.inProgress.startThinking(itemId, at)
            : core.inProgress.set(itemId, step.text, { startedAt: at })
        if (delta && (core.watchers.get('fine') ?? 0) > 0) push(core, { t: 'item', item: delta })
      },
      onPermission(request) {
        void routePermission(core, request, (id, answer) =>
          turn().child.answerPermission(id, answer),
        ).catch(() => {
          // The turn ended under the gate read: nothing is left to answer.
        })
      },
      onToolSummary(summary) {
        if (!core.turnOpen || core.turnEpoch !== turn().epoch) return
        publishToolSummary(core, summary)
      },
      // A fact about the session, not the turn: reported whenever the CLI
      // states it. The server keeps it only when it changed.
      onMode(mode) {
        host.reportObservedMode?.({ sessionId: core.sessionId, mode })
      },
    }
  }

  /** Close the turn the way the CLI ends it. */
  function settleTurn(core: SessionCore, child: ClaudeSdkTurnHandle, epoch: number): void {
    void child.done.then(
      (result) => {
        if (!core.turnOpen || core.turnEpoch !== epoch) return
        core.binding = {
          ...core.binding,
          resume: { kind: 'claude-session', value: result.resumeValue },
        }
        // The CLI may have moved the conversation (a fork): follow the new file.
        watchFile(core, 'start')
        if (result.observedModel) {
          host.reportObservedConfiguration?.({
            sessionId: core.sessionId,
            model: result.observedModel,
            ...(result.observedEffort ? { effort: result.observedEffort } : {}),
          })
        }
        void child.dispose?.()
        // THE REPLY IS THE FILE'S (POD-6280). Claude can write the final record
        // a moment after the stream's result (measured: up to 1 ms on 2.1.317),
        // so the turn closes once the tail has delivered it, or after a bound.
        void fileRecord(core, result.itemId).then(() => {
          if (!core.turnOpen || core.turnEpoch !== epoch) return
          closeTurn(core, core.interruptRequested ? 'interrupted' : 'done')
        })
      },
      (error) => {
        if (!core.turnOpen || core.turnEpoch !== epoch) return
        void child.dispose?.()
        closeTurn(core, error instanceof Error ? error : new Error(String(error)))
      },
    )
  }

  /**
   * THE TURN THAT OUTLIVED ITS DAEMON (POD-9262). The CLI kept working through
   * the restart, so the session is still in that turn: same epoch, no second
   * start, and it closes when the CLI ends it, or at once when it ended while
   * no daemon was attached. No engine left, or none that can be read, leaves
   * the session idle, as before.
   */
  async function rejoinOpenTurn(core: SessionCore, open: ClaudeSdkOpenTurn): Promise<void> {
    if (!host.rejoinTurn || core.turnOpen || core.delivering) return
    const epoch = core.turnEpoch
    let child!: ClaudeSdkTurnHandle
    const rejoining = host.rejoinTurn({
      sessionId: core.sessionId,
      spec: core.spec,
      resumeValue: core.binding.resume?.value ?? '',
      userMessageUuid: open.line,
      ...turnCallbacks(core, () => ({ epoch, child })),
    })
    // A message that arrives meanwhile waits its turn, as for an unacked line.
    core.delivering = rejoining.catch(() => undefined)
    let rejoined: ClaudeSdkRejoinedTurn | undefined
    try {
      rejoined = await rejoining
    } catch (error) {
      log.warn('could not take up the turn that outlived its daemon', {
        sessionId: core.sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      core.delivering = undefined
    }
    if (!rejoined || core.disposed) {
      void drain(core)
      return
    }
    child = rejoined
    core.active = rejoined
    core.turnOpen = true
    core.turnLine = open.line
    // The turn ran on without a daemon: its file may be there now.
    watchFile(core, 'end')
    core.partialItemId = `claude-sdk-${core.sessionId}-${epoch}`
    const since = open.startedAt ?? host.now()
    foldState(core, {
      kind: 'state_snapshot',
      state: { phase: 'working', since, turnStartedAt: since, nativeSubagentCount: 0 },
    })
    settleTurn(core, rejoined, epoch)
    rejoined.begin()
  }

  function accepted(options: SendOptions, userItemId: string, turnEpoch: number): TurnReceipt {
    return {
      outcome: 'accepted',
      turnEpoch,
      deliveredAs: options.delivery === 'steer' ? 'queue' : options.delivery,
      // The CLI's own ack of the line's uuid (`command_lifecycle`, or its
      // echo): a protocol acknowledgement, not a callback returning.
      provenBy: 'protocol-ack',
      held: 'memory',
      // The uuid the CLI keeps the line under, text or not (POD-4841).
      harnessRef: [{ kind: 'claude-uuid', id: userItemId }],
      at: host.now(),
    }
  }

  /**
   * STEER INTO THE OPEN TURN (POD-7707): the CLI reads the line after the
   * running tool call, in the same turn, and the turn stays open until the CLI
   * has answered it — so the turn epoch does not move. Answers `undefined`
   * when there is no acked turn to steer (nothing was written). Like a turn's
   * line, the ack proves custody only; the session file names the entry.
   */
  async function steerOpenTurn(
    core: SessionCore,
    input: TurnInput,
    options: SendOptions,
  ): Promise<TurnReceipt | undefined> {
    const child = core.active
    if (!core.turnOpen || core.delivering !== undefined || !child?.steer) return undefined
    const epoch = core.turnEpoch
    const userItemId =
      input.id !== undefined ? claudeUserMessageUuid(input.id) : globalThis.crypto.randomUUID()
    try {
      await child.steer({
        turn: input,
        userMessageUuid: userItemId,
        ...(options.onTypingStarted ? { onTypingStarted: options.onTypingStarted } : {}),
      })
    } catch (error) {
      if (wasNeverSent(error)) return undefined
      // WRITTEN, NEVER ACKED: unproven, like a turn's line (POD-4839).
      if (!core.disposed && (options.onLateProof || options.onUnrecorded)) {
        watchReceipt(core, userItemId, options, child.exited, true)
      }
      throw new DeliveryUnprovenError('claude-sdk steer', error)
    }
    core.textDeliveries += 1
    if (core.disposed) {
      options.onUnrecorded?.('Claude session closed before its transcript record was seen')
    } else {
      watchReceipt(core, userItemId, options, child.exited)
    }
    watchFile(core, 'end')
    return {
      outcome: 'accepted',
      turnEpoch: epoch,
      deliveredAs: 'steer',
      provenBy: 'protocol-ack',
      held: 'memory',
      harnessRef: [{ kind: 'claude-uuid', id: userItemId }],
      at: host.now(),
    }
  }

  /** Taken by a turn, or by a line the CLI has not acked yet. */
  const busy = (core: SessionCore): boolean => core.turnOpen || core.delivering !== undefined

  async function drain(core: SessionCore): Promise<void> {
    if (!core.alive || busy(core) || core.interactions.size > 0) return
    const next = core.queue.shift()
    if (!next) return
    const receipt = await deliver(core, next.input, {
      ...next.options,
      delivery: 'when-ready',
    }).catch(() => undefined)
    if (!receipt || receipt.outcome === 'refused') abandonTurn(core, next, 'delivery-failed')
  }

  function reportAbandoned(
    core: SessionCore,
    turns: readonly QueuedTurn[],
    reason: QueueDrainAbandonedReason,
  ): void {
    if (turns.length === 0) return
    try {
      host.onQueueAbandoned?.({ sessionId: core.sessionId, turns, reason })
    } catch {
      // Queue reporting is diagnostic/durable correction; it must not strand the
      // child or prevent the rest of teardown when the host report itself fails.
    }
  }
  function abandonQueue(core: SessionCore, reason: QueueDrainAbandonedReason): void {
    if (core.queue.length === 0) return
    const turns = core.queue.splice(0, core.queue.length)
    reportAbandoned(core, turns, reason)
  }
  function abandonTurn(
    core: SessionCore,
    turn: QueuedTurn,
    reason: QueueDrainAbandonedReason,
  ): void {
    reportAbandoned(core, [turn], reason)
  }
  function end(core: SessionCore, exit?: RuntimeEventBody): void {
    if (core.disposed) return
    if (core.receiptTimer) clearTimeout(core.receiptTimer)
    core.receiptTimer = undefined
    const held = [...core.heldMessages]
    core.heldMessages.clear()
    for (const message of held) {
      // Podium ending the session proves nothing; a late watch just ends.
      if (message.late) continue
      message.options.onUnrecorded?.('Claude session closed before its transcript record was seen')
    }
    core.alive = false
    core.turnOpen = false
    core.fenced.add(core.turnEpoch)
    core.active = undefined
    abandonQueue(core, 'teardown')
    if (exit) push(core, exit)
    core.stopContextWatch?.()
    core.stopContextWatch = undefined
    core.stopEngineWatch?.()
    core.stopEngineWatch = undefined
    core.detail?.clear()
    contextFor(core).dispose()
    core.disposed = true
    unwatchFile(core)
    core.interactions.clear()
    core.interactionResponders.clear()
    slots.release(core.sessionId)
    cores.delete(core.sessionId)
    processCores.delete(core.binding.process.key)
    for (const wake of [...core.wakers]) wake()
  }

  function makeHandle(core: SessionCore): AgentSessionHandle {
    const mintedAt = core.handleGeneration
    const assertCurrent = (): void => {
      if (mintedAt !== core.handleGeneration) {
        throw new Error('claude-sdk: stale handle; adopt the exact surviving binding')
      }
    }
    const handle: AgentSessionHandle = {
      get context() {
        return contextFor(core).reader
      },
      get binding() {
        const engine = host.processFor?.(core.sessionId)
        return engine ? { ...core.binding, process: engine } : core.binding
      },
      async stop() {
        assertCurrent()
        parked.delete(core.sessionId)
        const active = core.active
        end(core, {
          t: 'process',
          ev: { ev: 'exited', code: 0, signal: null, classification: 'clean' },
        })
        await active?.interrupt()
        await active?.dispose?.()
        await host.stopEngine?.(core.sessionId, true)
      },
      async hibernate() {
        assertCurrent()
        if (!core.binding.resume) return refuse('no_resume_ref')
        const active = core.active
        parked.set(core.sessionId, { spec: core.spec, binding: core.binding })
        end(core)
        await active?.interrupt()
        await active?.dispose?.()
        await host.stopEngine?.(core.sessionId, false)
        return { ok: true as const }
      },
      async kill() {
        assertCurrent()
        parked.delete(core.sessionId)
        const active = core.active
        end(core, {
          t: 'process',
          ev: { ev: 'exited', code: null, signal: 'SIGKILL', classification: 'killed' },
        })
        await active?.interrupt()
        await active?.dispose?.()
        await host.stopEngine?.(core.sessionId, true)
      },
      async health(): Promise<SessionHealth> {
        return { alive: core.alive, oomEvents: core.oomEvents }
      },
      async snapshot(): Promise<SessionSnapshot> {
        const context = await contextFor(core).replay()
        assertCurrent()
        return {
          binding: core.binding,
          state: core.state,
          cursor: cursorAt(core),
          observerGeneration: core.observerGeneration,
          turnEpoch: core.turnEpoch,
          context,
          interactions: [...core.interactions.values()],
          at: host.now(),
        }
      },
      async export(): Promise<SessionArchive> {
        assertCurrent()
        const resume = core.binding.resume
        if (!resume) throw new DriverRefusalError({ reason: 'no_resume_ref' }, 'claude-sdk export')
        const archive = await host.readArchive({
          workdir: core.spec.workdir,
          resumeValue: resume.value,
        })
        return {
          harness: 'claude-code',
          formatVersion: 1,
          resume,
          files: archive ? [{ path: archive.path, bytes: archive.bytes }] : [],
          binding: {
            sessionId: core.binding.sessionId,
            driver: core.binding.driver,
            family: core.binding.family,
            harness: core.binding.harness,
            workdir: core.binding.workdir,
            resume,
            ...(core.binding.principal ? { principal: core.binding.principal } : {}),
          },
        }
      },
      async send(input: TurnInput, options: SendOptions): Promise<TurnReceipt> {
        if (options.signal?.aborted)
          return { outcome: 'refused', refusal: { reason: 'not_running' } }
        if (options.deliveryAttempt && core.lease?.kind === 'human-controller') {
          return { outcome: 'refused', refusal: { reason: 'lease_held' } }
        }
        // The daemon queue hands a row over only at a boundary, except a
        // `steer` row into a running turn (POD-7707), which goes on below.
        if (options.deliveryAttempt && busy(core) && options.delivery !== 'steer') {
          return { outcome: 'refused', refusal: { reason: 'busy' } }
        }
        assertCurrent()
        if (!core.alive) return { outcome: 'refused', refusal: refuse('not_running') }
        if (core.interactions.size > 0) return { outcome: 'refused', refusal: refuse('needs_user') }
        if (core.lease?.kind === 'human-controller' && options.origin !== 'human') {
          return { outcome: 'refused', refusal: refuse('lease_held', core.lease.holder) }
        }
        if (options.delivery === 'steer' && busy(core)) {
          const steered = await steerOpenTurn(core, input, options)
          if (steered) return steered
          // No turn open to steer yet (its line is not acked): a queue row
          // waits for the daemon's next pass, never this driver's own queue.
          if (options.deliveryAttempt) return { outcome: 'refused', refusal: refuse('busy') }
        }
        const deliveredAs: TurnDelivery =
          options.delivery === 'steer' || (options.delivery === 'interrupt' && !busy(core))
            ? options.delivery === 'interrupt'
              ? 'when-ready'
              : 'queue'
            : options.delivery
        if (busy(core)) {
          core.queue.push({ input, options })
          if (options.delivery === 'interrupt') await interruptTurn(core)
          return {
            outcome: 'queued',
            position: core.queue.length,
            deliveredAs: options.delivery === 'at-boundary' ? 'at-boundary' : 'queue',
            at: host.now(),
          }
        }
        if (deliveredAs === 'queue' || (deliveredAs === 'at-boundary' && core.queue.length > 0)) {
          core.queue.push({ input, options })
          const position = core.queue.length
          void drain(core)
          return {
            outcome: 'queued',
            position,
            deliveredAs: options.delivery === 'at-boundary' ? 'at-boundary' : 'queue',
            at: host.now(),
          }
        }
        return deliver(core, input, { ...options, delivery: deliveredAs })
      },
      async stageAttachment(source): Promise<AttachmentStageResult> {
        if (!core.alive) return refuse('not_running')
        try {
          return await host.stageAttachment({ sessionId: core.sessionId, source })
        } catch (err) {
          return refuse('staging_failed', String(err))
        }
      },
      async interrupt() {
        assertCurrent()
        await interruptTurn(core)
      },
      /**
       * `/compact` as a user line (POD-7657), the CLI's own compaction command.
       * Measured on claude 2.1.3xx in stream-json: the line is echoed with its
       * uuid (the ack this family's delivery waits for), then a compact
       * boundary and a turn-less result. It rides the ordinary delivery, so the
       * turn opens and closes like any other. Never under an open turn.
       */
      async compact(): Promise<Refusal | { ok: true }> {
        assertCurrent()
        if (!core.alive) return refuse('not_running')
        if (busy(core) || core.queue.length > 0) return refuse('busy')
        if (core.interactions.size > 0) return refuse('needs_user')
        const receipt = await deliver(
          core,
          { text: '/compact' },
          { origin: 'human', delivery: 'when-ready' },
        )
        return receipt.outcome === 'refused' ? receipt.refusal : { ok: true }
      },
      async answer(interactionId, answer, options): Promise<InteractionAnswerOutcome> {
        assertCurrent()
        if (core.answered.has(interactionId)) return { ok: false, reason: 'already-answered' }
        const interaction = core.interactions.get(interactionId)
        if (!interaction) return { ok: false, reason: 'unknown-interaction' }
        const epoch = core.turnEpoch
        const inTurn = core.turnOpen
        const responder = core.interactionResponders.get(interactionId)
        let delivered: unknown
        if (interaction.kind === 'permission') {
          const raw =
            typeof answer === 'object' && answer !== null ? (answer as Record<string, unknown>) : {}
          const decision = raw.decision
          const candidate =
            decision === 'allow'
              ? { ...raw, kind: 'permission', decision: 'allow-once' }
              : decision === 'allow-once' || decision === 'allow-always' || decision === 'deny'
                ? { ...raw, kind: 'permission' }
                : answer
          const parsed = PermissionAnswer.safeParse(candidate)
          if (!parsed.success)
            return { ok: false, reason: 'not-yet-supported', detail: parsed.error.message }
          if (parsed.data.decision === 'allow-always' && !interaction.payload.canAlwaysAllow) {
            return {
              ok: false,
              reason: 'not-yet-supported',
              detail: 'provider offered no persistent permission rule',
            }
          }
          delivered = {
            decision: parsed.data.decision,
            ...(parsed.data.feedback ? { feedback: parsed.data.feedback } : {}),
          }
        } else {
          delivered = answer
        }
        try {
          if (responder) await responder(delivered)
          else if (interaction.kind === 'permission' && core.active) {
            await core.active.answerPermission(
              interactionId,
              delivered as Parameters<ClaudeSdkTurnHandle['answerPermission']>[1],
            )
          } else throw new Error('the SDK turn no longer owns this interaction')
        } catch (error) {
          return {
            ok: false,
            reason: 'delivery-failed',
            detail: error instanceof Error ? error.message : String(error),
          }
        }
        // Claude turned idle while the answer was on its way: the request has ended, and said so.
        if (!forgetRequest(core, interactionId)) return { ok: true }
        reportStatus(core, core.status?.request([...core.needs.values()].at(-1), host.now()))
        // The provider can finish while its answer is being delivered. Do not
        // reopen that closed epoch or publish its answer into a later turn.
        // A request without a turn has no epoch to belong to.
        if (!core.alive) return { ok: true }
        if (inTurn && (core.turnEpoch !== epoch || core.fenced.has(epoch))) return { ok: true }
        push(core, {
          t: 'interaction',
          ev: {
            ev: 'answered',
            id: interactionId,
            answeredBy: options?.principal?.kind === 'agent' ? 'agent' : 'human',
            at: host.now(),
          },
        })
        requestsSettled(core)
        return { ok: true }
      },
      async interactions() {
        return [...core.interactions.values()]
      },
      events(after: EventStreamStart) {
        return createRuntimeEventStream(after, {
          log: core.log,
          wakers: core.wakers,
          currentSeq: () => core.seq,
          isDisposed: () => core.disposed,
        })
      },
      async watch(level: WatchLevel) {
        core.watchers.set(level, (core.watchers.get(level) ?? 0) + 1)
        let released = false
        return () => {
          if (released) return
          released = true
          core.watchers.set(level, Math.max(0, (core.watchers.get(level) ?? 1) - 1))
        }
      },
      resendInProgress() {
        if (!core.turnOpen || (core.watchers.get('fine') ?? 0) <= 0) return
        for (const delta of core.inProgress.snapshots()) push(core, { t: 'item', item: delta })
      },
      async state() {
        return core.state
      },
      transcript: {
        async history(range) {
          const resume = core.binding.resume
          if (!resume) return { items: [], hasMore: false }
          return host.readTranscript({
            sessionId: core.sessionId,
            workdir: core.spec.workdir,
            resumeValue: resume.value,
            range,
          })
        },
      },
      readOn(start) {
        return readOnOnce(core, {
          start,
          history: (range) => handle.transcript.history(range),
          // The file's own records, recorded by the tail's identity gate but always sent.
          emit: (item) => emitFileItems(core, [item], true),
          current: () => cores.get(core.sessionId) === core && !core.disposed,
        })
      },
      async attach() {
        return refuse('unsupported', 'the Claude stream engine has no attach endpoint')
      },
      lease: {
        async acquire(holder, kind) {
          if (core.lease && core.lease.holder !== holder)
            return refuse('lease_held', core.lease.holder)
          core.lease = { holder, kind, acquiredAt: host.now() }
          return core.lease
        },
        async release(holder) {
          if (core.lease?.holder === holder) core.lease = null
        },
        async state() {
          return core.lease
        },
      },
      /**
       * STICKY MODEL AND EFFORT, read fresh on every `startTurn` (POD-3081).
       *
       * "Pinned per turn" was the old refusal, and it described the SDK
       * accurately while drawing the wrong conclusion from it. Each turn here
       * opens its own `query()`, and `claude-sdk-driver.ts` builds that query's
       * options from `input.spec.model` with `input.turn.overrides` taking
       * precedence. So a sticky change is a write to `core.spec.model`: the next
       * turn's query is constructed with it, the one after that too, and a
       * per-turn override still wins for exactly its own turn.
       *
       * `next-turn` is the literal truth on this driver rather than a
       * conservative label. A turn in flight is an open `query()` whose options
       * were fixed when it was constructed; nothing can move it, and this call
       * does not cancel it to make the change look instant.
       *
       * `permissionMode` refuses. The SDK does take one per query, so it would
       * be easy to accept — and that is the trap: `spec.posture` is the
       * daemon host's field, sourced from the session's authorization, and
       * letting the runtime contract rewrite it would put a permission
       * escalation behind a settings control. It stays out until it has an
       * authorization story, and until then the honest answer is that this verb
       * does not change it.
       */
      async configure(request: ConfigureRequest) {
        const declared = claudeSdkCapabilities().configure
        if (!declared.supported) return refuse('unsupported', declared.reason)
        if (!core.alive || core.disposed) {
          return refuse('not_running', 'this Claude SDK session has ended')
        }
        const resumeValue = core.binding.resume?.value
        // Before the policy is read: nothing may come between the decision and its write.
        const gone =
          core.conversationStarted && resumeValue
            ? await host
                .conversationGone?.({
                  sessionId: core.sessionId,
                  workdir: core.spec.workdir,
                  resumeValue,
                })
                .catch(() => undefined)
            : undefined
        const decision = decideConfigure({
          declared: declared.value,
          request,
          policy: core.spec.model,
          checks: CLAUDE_SDK_CONFIGURE_CHECKS,
        })
        if (!('ok' in decision)) return decision
        const { model, effort } = core.spec.model
        const changes = decision.policy.model !== model || decision.policy.effort !== effort
        if (gone !== undefined && changes) return refuse('unsupported', gone)
        host.recordModelPolicy?.(core.sessionId, decision.policy)
        core.spec = { ...core.spec, model: decision.policy }
        return { ok: true as const }
      },
      async usage() {
        return refuse('unsupported', 'SDK usage is not normalized')
      },
    }
    slots.set(core.sessionId, handle)
    const queued = withDeliveryQueue(
      handle,
      (event) => push(core, event),
      undefined,
      () => core.alive,
      slots.deliveryJournal?.(core.sessionId),
      // The CLI reads a line written mid-turn after the running tool call
      // (POD-7707): a person's chat joins the turn.
      () => true,
      // A failed turn leaves the program at rest: the next row opens a new
      // turn over the protocol (POD-7624).
      true,
    )
    const send = queued.send.bind(queued)
    queued.send = (input, options) =>
      send(
        // Claude ignores a repeated uuid even while queued/running and after
        // resume (POD-4819 §3.8, measured on 2.1.284). Clear the shared queue's
        // recovery stop only when this line carries that stable message id.
        input.deliveryRecovery && input.id !== undefined
          ? { ...input, deliveryRecovery: false }
          : input,
        options,
      )
    return queued
  }

  function newCore(
    sessionId: SessionId,
    spec: SessionSpec,
    resume: ResumeRef,
    fresh: boolean,
  ): SessionCore {
    // A session id that already streamed continues where it stood: the next
    // generation, ordinal and epoch where the last life left them (POD-6280).
    // Within one daemon the memory carries it (a hibernate wake), across a
    // restart the journal does; take whichever is further along.
    const carried = [streamPositions.get(sessionId), host.streamPosition?.recorded(sessionId)]
    const previous = carried.reduce<ClaudeSdkStreamPosition | undefined>(
      (best, next) => (next && (!best || next.seq > best.seq) ? next : best),
      undefined,
    )
    const core: SessionCore = {
      detail: host.agentDetail?.(sessionId),
      sessionId,
      spec,
      binding: {
        sessionId,
        driver: CLAUDE_SDK_DRIVER_ID,
        family: 'server',
        harness: 'claude-code',
        workdir: spec.workdir,
        resume,
        ...(spec.principal ? { principal: spec.principal } : {}),
        // The key is fixed for the session's life: the engine's durable
        // label where an engine host answers, the in-memory key otherwise.
        process: { key: host.processFor?.(sessionId).key ?? `claude-sdk:${sessionId}` },
        bindingVersion: (previous?.bindingVersion ?? 0) + 1,
      },
      state: { phase: 'idle', since: host.now(), nativeSubagentCount: 0 },
      seq: previous?.seq ?? 0,
      turnEpoch: previous?.turnEpoch ?? 0,
      turnOpen: false,
      fenced: new Set(),
      observerGeneration: Math.max(
        spec.observerGeneration ?? 1,
        (previous?.observerGeneration ?? 0) + 1,
      ),
      log: [],
      wakers: new Set(),
      interactions: new Map(),
      needs: new Map(),
      ...(previous?.status ? { savedStatus: previous.status } : {}),
      answered: new Set(),
      interactionResponders: new Map(),
      requestsEnded: 0,
      queue: [],
      lease: null,
      alive: true,
      disposed: false,
      oomEvents: 0,
      watchers: new Map(),
      interruptRequested: false,
      interruptsInFlight: 0,
      idleInterruptNotedEpoch: -1,
      inProgress: new InProgressText(),
      readOnGate: new ReadOnGate(),
      partialItemId: '',
      publishedToolItems: new Set<string>(),
      fileItems: new Map(),
      fileIds: new Set(),
      recordWaiters: new Map(),
      heldMessages: new Set(),
      receiptReading: false,
      receiptPollMs: 100,
      handleGeneration: 0,
      textDeliveries: 0,
      conversationStarted: !fresh,
    }
    core.stopContextWatch = host.observeNative?.(sessionId, (payload) => {
      if (core.disposed) return
      contextFor(core).observe(payload)
      hearEngineLine(core, payload)
    })
    core.stopEngineWatch = host.observeEngine?.(sessionId, (news) => hearEngineNews(core, news))
    parked.delete(sessionId)
    cores.set(sessionId, core)
    processCores.set(core.binding.process.key, core)
    foldState(core, { kind: 'session_started' })
    // A resumed conversation's file exists; a fresh one's appears with its first turn.
    if (!fresh) watchFile(core, 'end')
    return core
  }

  async function createWithId(
    sessionId: SessionId,
    spec: SessionSpec,
  ): Promise<AgentSessionHandle> {
    if (spec.harness !== 'claude-code') throw new Error(`claude-sdk cannot drive ${spec.harness}`)
    if (cores.has(sessionId)) throw new Error(`claude-sdk session '${sessionId}' already exists`)
    const handle = makeHandle(
      newCore(sessionId, spec, { kind: 'claude-session', value: host.mintResumeValue() }, true),
    )
    if (spec.initialPrompt) {
      await handle.send({ text: spec.initialPrompt }, { origin: 'system', delivery: 'when-ready' })
    }
    return handle
  }

  async function resumeWithId(
    sessionId: SessionId,
    ref: ResumeRef,
    spec: SessionSpec,
  ): Promise<AgentSessionHandle> {
    if (spec.harness !== 'claude-code') throw new Error(`claude-sdk cannot drive ${spec.harness}`)
    if (cores.has(sessionId)) throw new Error(`claude-sdk session '${sessionId}' already exists`)
    return makeHandle(newCore(sessionId, spec, ref, false))
  }
  const runtime: ClaudeSdkRuntime = {
    get driver() {
      return runtime
    },
    id: CLAUDE_SDK_DRIVER_ID,
    harness: 'claude-code',
    family: 'server',
    capabilities: claudeSdkCapabilities,
    async create(spec) {
      return createWithId(host.mintSessionId(), spec)
    },
    async resume(ref, spec) {
      return resumeWithId(host.mintSessionId(), ref, spec)
    },
    async adopt(binding) {
      const park = parked.get(binding.sessionId)
      if (
        !processCores.has(binding.process.key) &&
        park?.binding.resume &&
        park.binding.process.key === binding.process.key
      ) {
        // WAKE A HIBERNATED SESSION: same id, same conversation, same sticky
        // model — a new binding, so a stale one stays rejectable.
        const woken = newCore(binding.sessionId, park.spec, park.binding.resume, false)
        woken.binding = {
          ...woken.binding,
          bindingVersion: Math.max(
            binding.bindingVersion + 1,
            park.binding.bindingVersion + 1,
            woken.binding.bindingVersion,
          ),
        }
        push(woken, {
          t: 'process',
          ev: { ev: 'adopted', bindingVersion: woken.binding.bindingVersion },
        })
        return makeHandle(woken)
      }
      const core = processCores.get(binding.process.key)
      if (!core || core.binding.sessionId !== binding.sessionId || !core.alive) {
        throw new Error(`claude-sdk: no exact surviving process for ${binding.process.key}`)
      }
      core.binding = { ...core.binding, bindingVersion: core.binding.bindingVersion + 1 }
      core.observerGeneration += 1
      watchFile(core, 'end')
      push(core, {
        t: 'process',
        ev: { ev: 'adopted', bindingVersion: core.binding.bindingVersion },
      })
      return makeHandle(core)
    },
    createWithId,
    resumeWithId,
    async rejoinOpenTurn(sessionId, open) {
      const core = cores.get(sessionId)
      if (core) await rejoinOpenTurn(core, open)
    },
    async attachEngine(sessionId) {
      const core = cores.get(sessionId)
      if (!core || !host.agentState || core.turnOpen || core.delivering) return
      await host.attachEngine?.({
        sessionId,
        spec: core.spec,
        resumeValue: core.binding.resume?.value ?? '',
      })
    },
    handleFor(sessionId) {
      return slots.get(sessionId)
    },
    bindings() {
      return slots.handles().map((handle) => handle.binding)
    },
    permissionRequested(sessionId, request) {
      const core = cores.get(sessionId)
      if (!core) throw new Error(`claude-sdk: no session ${sessionId}`)
      openPermission(core, request)
    },
    testInteractionRequested(sessionId, spec) {
      const core = cores.get(sessionId)
      if (!core) throw new Error(`claude-sdk: no session ${sessionId}`)
      return openTestInteraction(core, spec)
    },
    processEvent(sessionId, event) {
      const core = cores.get(sessionId)
      if (!core) return
      if (event.ev === 'oomKilled') core.oomEvents += 1
      if (event.ev === 'exited') {
        core.alive = false
        // The host's own report of the exit: the next read decides (POD-4887).
        for (const message of core.heldMessages) message.exited = true
        if (core.heldMessages.size > 0) rearmReceipts(core, 0)
      }
      push(core, { t: 'process', ev: event })
    },
    restartSupervisor() {
      for (const handle of slots.handles()) slots.release(handle.binding.sessionId, handle)
      for (const core of cores.values()) {
        core.handleGeneration += 1
        core.wakers.clear()
      }
    },
    textDeliveries(sessionId) {
      return cores.get(sessionId)?.textDeliveries ?? 0
    },
    requestedModel(sessionId) {
      return cores.get(sessionId)?.lastRequestedModel
    },
    dispose() {
      parked.clear()
      // THE ENGINES LIVE ON, AND SO DO THEIR TURNS (POD-9262). This runs when
      // the daemon stops, on every update included. An interrupt here cancelled
      // whatever each session was working on.
      for (const core of [...cores.values()]) end(core)
      host.releaseEngines?.()
    },
  }
  return runtime
}
