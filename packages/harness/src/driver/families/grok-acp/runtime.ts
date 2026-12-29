import type {
  AgentRuntimeState,
  HarnessRef,
  NotInConversationCause,
  ResumeRef,
  SessionId,
  TranscriptItem,
} from '@podium/model'
import {
  DEFAULT_SESSION_POSTURE,
  type ObservationProvenance,
  type ProviderCursor,
  type SessionPosture,
} from '@podium/protocol'
import type {
  QueueDrainAbandonedReason,
  RuntimeHistoryPage,
  RuntimeHistoryRange,
} from '@podium/protocol/daemon'
import {
  classifyGrokProviderFailure,
  translateGrokUpdatePayload,
} from '../../../adapters/grok/instrumentation.js'
import { type GrokModelState, grokModelEfforts } from '../../../adapters/grok/model-state.js'
import { grokAcpUpdatesPath } from '../../../adapters/grok/state-locate.js'
import {
  grokPromptEntryId,
  grokReplyItemId,
  grokThinkingItemId,
  grokToolOutput,
} from '../../../adapters/grok/transcript.js'
/**
 * Grok as a real server-family session over `grok agent stdio` (ACP).
 *
 * The child is process-per-session and its inherited pipes are the complete
 * transport: no port, socket, rendezvous file or correlation secret exists.
 * The daemon owns process launch and native-file export through the host port;
 * this package owns protocol, receipts, permissions, observation and resume.
 */
import type { AgentStateEvent } from '../../../agent-state/types.js'
import type { HarnessContext } from '../../../harness-context-types.js'
import { initialAgentState, reduceAgentState } from '../../../observer.js'
import type { PodiumGrants } from '../../../posture-types.js'
import type { AttachEndpoint, AttachRequest, SessionLease } from '../../attach.js'
import type {
  ArchiveFile,
  ProcessIdentity,
  SessionArchive,
  SessionBinding,
  SessionSnapshot,
} from '../../binding.js'
import type {
  ConfigureRequest,
  ScopeResources,
  SessionHealth,
  UsageSnapshot,
} from '../../capabilities.js'
import { decideConfigure, noWhitespaceCheck } from '../../configure.js'
import { createContextPayloadBuffer, RuntimeContextRelay } from '../../context-relay.js'
import { withDeliveryQueue } from '../../delivery-queue.js'
import type { AgentSessionHandle, RuntimeDriver } from '../../driver.js'
import { DeliveryUnprovenError, DriverRefusalError, wasNeverSent } from '../../errors.js'
import type { CausalEnvelope } from '../../events.js'
import {
  createRuntimeEventStream,
  type EventStreamStart,
  type RuntimeEvent,
  type RuntimeEventBody,
  type WatchLevel,
} from '../../events.js'
import { sessionHealth } from '../../health.js'
import type {
  InteractionAnswerOutcome,
  PendingInteraction,
  PermissionAnswer,
} from '../../interactions.js'
import type { OnQueueAbandoned } from '../../queue-abandonment.js'
import { ReadOnGate, type ReadOnOutcome, readOnOnce } from '../../read-on.js'
import type { ModelPolicy } from '../../session-spec.js'
import {
  type EngineSessionSpec,
  instructionsText,
  type SessionSpec,
  sessionPostureOf,
} from '../../session-spec.js'
import {
  type AnswerOptions,
  type AttachmentStager,
  type Refusal,
  type SendOptions,
  type TurnInput,
  type TurnReceipt,
  textWithAttachmentPaths,
} from '../../turns.js'
import { type AskUserGate, askUserRefusal } from '../ask-user-gate.js'
import type { EngineBindingRecords } from '../engine-supervision.js'
import type { SessionDriverSlots } from '../session-slots.js'
import { stampRuntimeEvent } from '../terminal/envelope.js'
import { grokAcpCapabilities } from './capabilities.js'
import {
  createGrokAcpClient,
  type GrokAcpClient,
  type GrokAcpClientConfig,
  type GrokAcpServerRequest,
} from './client.js'
import {
  asPermissionAnswer,
  type GrokPermissionAsk,
  grokAskScope,
  grokPermissionAction,
  grokPermissionAsk,
} from './map.js'
import {
  GROK_ACP_METHODS,
  type GrokAcpFrame,
  GrokAcpPermissionRequest,
  type GrokAcpPromptResult,
  GrokAcpPromptResult as GrokAcpPromptResultSchema,
  GrokAcpQueueChanged,
  GrokAcpRpcError,
  GrokAcpSessionResult,
  type GrokAcpSessionUpdate,
  grokAcpEventOrdinal,
  grokAcpPromptId,
  parseGrokAcpLoadResult,
  parseGrokAcpSessionUpdate,
} from './protocol.js'

export const GROK_ACP_DRIVER_ID = 'grok-acp'
export const GROK_ACP_EVENT_LOG_LIMIT = 512
const GROK_ACP_SEEN_EVENT_ID_LIMIT = 2048
const WHEN_READY_TIMEOUT_MS = 10 * 60_000
const RECEIPT_WATCH_MS = 120_000

export interface GrokAcpEndpoint {
  transport: GrokAcpClientConfig['transport']
  process: ProcessIdentity
  stop(): Promise<void>
  kill(): Promise<void>
  /** Resource truth for this session's scope — memory, tasks, and the kernel's
   *  own OOM-kill counter. `undefined` where there is no cgroup to read. */
  resources(): ScopeResources | undefined
  alive(): boolean
  /**
   * The engine's own exit status, when the host has reported it (POD-4433).
   * The host's EXITED frame, never inferred from a dead pipe — `undefined`
   * while the engine is alive or when no host holds it.
   */
  engineExit?(): { code: number; signal: number } | undefined
  /**
   * The Grok mode the engine's launch terms asked for (POD-6858): `auto`,
   * `default` or a native pick. `grok agent stdio` takes no mode flag, so the
   * session's initial mode is set over ACP from this. Absent or null: the
   * interactive `default`, as before the terms existed.
   */
  requestedMode?: string | null
}

export interface GrokAcpRuntimeHost {
  /** Land an attachment's bytes on the session's machine (POD-6093). */
  stageAttachment: AttachmentStager
  /** Words the refusal of Grok's ask-the-user request (POD-6108). */
  askUserGate?: AskUserGate
  launch(input: {
    sessionId: SessionId
    workdir: string
    /** The session's pinned harness context (POD-6546): the engine runs its
     *  installation and starts from its environment. */
    harnessContext: HarnessContext
    /** The session's posture (POD-6858); an adopted spec's is the default. */
    posture: SessionPosture
    /** Podium's grants: the spec's on create and resume, from
     *  {@link podiumGrantsFor} on adopt. */
    grants: PodiumGrants
    env?: Readonly<Record<string, string>>
  }): Promise<GrokAcpEndpoint>
  /**
   * THE CONTEXT A SESSION RUNS UNDER WHEN NO SPEC IS IN HAND (POD-6546): an
   * adopt, which always opens a fresh stdio channel. The one the session was
   * spawned with while this host holds it; after a supervisor restart, one
   * rebuilt from the current inventory (design §3.3).
   */
  harnessContextFor(sessionId: SessionId): Promise<HarnessContext>
  /** Podium's standing facts for a session with no spec in hand (POD-6858),
   *  beside {@link harnessContextFor}. */
  podiumGrantsFor(sessionId: SessionId): Promise<PodiumGrants>
  readArchive?(input: {
    sessionId: SessionId
    grokSessionId: string
    workdir: string
  }): Promise<readonly ArchiveFile[] | undefined>
  readNativeUpdates?(input: {
    sessionId: SessionId
    grokSessionId: string
    workdir: string
    offset: number
  }): Promise<{ offset: number; bytes: Uint8Array } | undefined>
  attachClient?(input: {
    sessionId: SessionId
    grokSessionId: string
    mode: AttachRequest['mode']
  }): Promise<{ streamId: string; warmTtlMs: number } | undefined>
  /**
   * THE STORE READ OVER THE CHAT HISTORY FILE, and the ONLY history source.
   *
   * The same injected `readHistory` port the terminal, claude-sdk, headless
   * and codex families answer `transcript.history` through: the host resolves
   * the session's transcript source (the `chat_history.jsonl` under
   * `~/.grok/sessions/<cwd>/<id>/`, via the grok adapter's transcript
   * grammar) and slices it with Store cursors. The driver passes the
   * workdir as `cwd` and the native session id as the resume value, which
   * the Store already accepts — no pathHint is needed because the grok
   * layout derives the exact file from those two facts (plus the instance
   * home the host owns). A missing file (a session that has not run its
   * first turn yet) reads as an empty page, never an error.
   */
  readHistory(
    session: {
      sessionId: SessionId
      agentKind: 'grok'
      cwd: string
      resume?: ResumeRef
      pathHint?: string
    },
    range: Omit<RuntimeHistoryRange, 'direction'> & {
      direction?: RuntimeHistoryRange['direction']
    },
  ): Promise<RuntimeHistoryPage>
  /**
   * TURNS THIS DRIVER ACCEPTED AND WILL NEVER DELIVER (POD-2297).
   *
   * The server family's counterpart to `TerminalInjectionPorts.onDrainAbandoned`
   * — see `../../queue-abandonment.ts`. Optional; the daemon's adapter logs every
   * abandonment either way.
   */
  onQueueAbandoned?: OnQueueAbandoned
  /** Opt-in wire evidence for a provider failure. The client has already
   * parsed the JSON-RPC frame, but no classification or projection has run. */
  onRawFrame?(sessionId: SessionId, frame: GrokAcpFrame): void
  /** The session layer's binding record for this family (spec §4.8): this
   *  driver reports what a restart needs and reads it back, never holding
   *  the store. */
  bindings: EngineBindingRecords<GrokAcpJournalEntry>
  now(): number
  mintSessionId(): SessionId
  /** Injected only by tests, which must name an ask id before the driver sees
   *  the ask. The default is a fresh random scope per driver session. */
  mintAskScope?(sessionId: SessionId): string
  /** Poll cadence while a native Grok controller may append provider updates. */
  nativeArchivePollMs?: number
  makeClient?(config: GrokAcpClientConfig): GrokAcpClient
}

export interface GrokAcpJournalEntry {
  sessionId: SessionId
  grokSessionId: string
  workdir: string
  process: ProcessIdentity
  providerEventSeq: number
  seq: number
  turnEpoch: number
  bindingVersion: number
  modelPolicy?: ModelPolicy
}

interface QueuedTurn {
  input: TurnInput
  options: SendOptions
}

interface NativeObservation {
  eventId?: string
  ordinal?: number
  /** The turn the update belongs to (`_meta.promptId` or a body `prompt_id`). */
  promptId?: string
  /** A load replay at or behind the durable provider checkpoint still rebuilds
   *  this handle's projection, but must not mint a later local event cursor. */
  replayedBeforeCheckpoint?: boolean
}

interface BufferedToolResult {
  item: TranscriptItem
  at: string
  provenance: ObservationProvenance
  native: NativeObservation
}

/**
 * AN ITEM IS NAMED AS THE STORE NAMES ITS RECORD (POD-7003).
 *
 * A chat-view session's latest page is the Store's read of Grok's
 * `updates.jsonl` with this driver's complete items laid over it, joined by
 * item id. So every item here carries the id that read gives the same record
 * (`adapters/grok/transcript.ts`): a prompt entry and a reply are named by
 * Grok's `_meta.eventId`, a tool item by Grok's call id. Named any other way,
 * each was shown twice. The entry's receipt names that same id, with the
 * prompt's id as its harness ref (POD-4837), so the message links to the entry
 * the chat shows.
 */

/** The promptId the prompt runs under: ours, or the one minted for a send
 *  with no id. Grok keeps it as the turn's id (POD-4841). */
const grokPromptRef = (promptId: string): HarnessRef => [{ kind: 'grok-prompt', id: promptId }]

/**
 * ONE `session/prompt` ON ITS WAY THROUGH GROK (POD-4837).
 *
 * `acked` once Grok names the promptId in its queue or updates: the turn opens
 * then, never at the write. `recorded` only after reading its user chunk from
 * updates.jsonl (or a load replay), bound by the following turn records.
 */
interface PromptDelivery {
  promptId: string
  origin: SendOptions['origin']
  deliveredAs: 'when-ready' | 'queue' | 'interrupt' | 'at-boundary'
  onTranscriptItem: SendOptions['onTranscriptItem']
  onUnrecorded: SendOptions['onUnrecorded']
  written: boolean
  acked: boolean
  recorded: boolean
  unrecorded: boolean
  deadline: number
  epoch: number | undefined
  /** Resolves once the ack came or the attempt ended without one. */
  decided: Promise<void>
  decide(): void
  /** Answers the send; the first call wins. */
  settle(receipt: TurnReceipt): void
  /** Answers the send as unproven: Grok may hold it (POD-4839). */
  fail(error: Error): void
}

interface DriverSession {
  sessionId: SessionId
  spec: EngineSessionSpec
  models?: GrokModelState
  defaultModel?: string
  endpoint: GrokAcpEndpoint
  client: GrokAcpClient
  grokSessionId: string
  updatesPath: string | undefined
  binding: SessionBinding
  observerGeneration: number
  turnEpoch: number
  openTurnEpoch: number | undefined
  providerEventSeq: number
  seq: number
  busy: boolean
  /** The exact open prompt epoch for which Podium sent `session/cancel`. */
  interruptRequestedEpoch: number | undefined
  loading: boolean
  /** This connection's ask-id scope (`grokAskIdOf`, POD-7763). */
  askScope: string
  interactions: Map<string, GrokPermissionAsk>
  answered: Set<string>
  queue: QueuedTurn[]
  lease: SessionLease | null
  watchers: { coarse: number; fine: number }
  log: { seq: number; event: RuntimeEvent }[]
  wakers: Set<() => void>
  idleWaiters: Set<() => void>
  state: AgentRuntimeState
  seenProviderEventIds: Set<string>
  /** Interrupt markers already emitted, by item id — history comes from disk
   *  and can never dedupe them, so the live emit guards itself. */
  interruptIds: Set<string>
  nativeArchiveOffset: number
  nativeArchivePrimed: boolean
  nativeArchiveSyncRunning: boolean
  nativeArchiveRead: Promise<void>
  receiptWatches: Map<string, PromptDelivery>
  /** Prompts whose entry was read, by promptId: the entry's item id. */
  recordedPromptIds: Map<string, string>
  toolCallIds: Set<string>
  /** After emission keep only the id for deduplication, not the output body. */
  toolResults: Map<string, BufferedToolResult | undefined>
  /** A user record being read: named by its first chunk's record, bound to a
   *  prompt by the update that ends it (see {@link flushUser}). */
  userBuffer: { id: string; text: string; at: string; promptIndex?: number } | undefined
  /** A reply being streamed. `id` keys its live preview (its first chunk);
   *  `lastEventId` is the chunk Grok files the whole reply under. */
  assistantBuffer: { id: string; text: string; at: string; lastEventId?: string } | undefined
  /** A thought being streamed (POD-9052): kept whole and flushed as ONE
   *  thinking item, under the chunk Grok files it under, when anything else
   *  arrives. Streamed live under `id`, its first chunk's name, from
   *  `startedAt`, the first chunk's time (POD-9068). */
  thoughtBuffer:
    | { id: string; text: string; startedAt: string; at: string; lastEventId?: string }
    | undefined
  /** The prompt out to Grok and not yet finished (POD-4837). The session is
   *  `busy` from the write, before the ack opens its turn. */
  prompt: PromptDelivery | undefined
  usage: UsageSnapshot
  disposed: boolean
  /** The live items a read-on holds (POD-9055), and the read-on running, if any. */
  readOnGate: ReadOnGate
  readingOn?: Promise<ReadOnOutcome>
  ingestChain: Promise<void>
  lastTurnFailure?: {
    turnEpoch: number
    change: Extract<AgentStateEvent, { kind: 'turn_failed' }>
  }
}

export interface GrokAcpRuntime {
  driver: RuntimeDriver
  createWithId(sessionId: SessionId, spec: SessionSpec): Promise<AgentSessionHandle>
  handleFor(sessionId: SessionId): AgentSessionHandle | undefined
  /** ACP sessions have no terminal observer to supply the daemon's side-file boundary. */
  transcriptPathOf(sessionId: SessionId): string | undefined
  bindings(): readonly AgentSessionHandle['binding'][]
  has(sessionId: SessionId): boolean
  /**
   * THE SUPERVISOR OBSERVED A KERNEL OOM KILL in this session's scope
   * (POD-2413).
   *
   * The fact enters through the DRIVER rather than going to the server
   * directly, because a runtime event without a causal envelope is not a
   * runtime event: only the driver holds this session's cursor, observer
   * generation and turn epoch. The supervisor knows WHAT happened; the driver
   * is what can say it in the stream's own language.
   *
   * Not a death. `OOMPolicy=continue` means the kernel killed one process
   * inside the tree and the session usually keeps serving; whether it died is
   * the `exited` arm's business.
   */
  reportOomKill(sessionId: SessionId, scopeUnit?: string): void
  forget(sessionId: SessionId): void
  dispose(): void
}

interface BufferedConnection {
  client: GrokAcpClient
  models?: GrokModelState
  bind(handlers: {
    raw?(payload: unknown, source: Pick<CausalEnvelope, 'at' | 'provenance'>): void
    promptResult(result: GrokAcpPromptResult): void
    notification(frame: GrokAcpFrame): void
    request(request: GrokAcpServerRequest): void
    closed(): void
  }): void
}

export function createGrokAcpRuntime(
  host: GrokAcpRuntimeHost,
  // The session's handle lives on the supervisor's entry (POD-4610): this
  // family binds into the slot and reads it back, and keeps no index of its own.
  slots: SessionDriverSlots,
): GrokAcpRuntime {
  const sessions = new Map<SessionId, DriverSession>()
  const capabilities = grokAcpCapabilities()
  const iso = (ms?: number): string => new Date(ms ?? host.now()).toISOString()

  // ACP event ids identify individual updates, not a stable file or provider
  // path. Putting the latest id in pathHint makes every native update look like
  // an unproven path replacement to the durable server gate. The provider
  // ordinal and local sequence are the monotonic cursor components.
  const cursorFor = (session: DriverSession): ProviderCursor => ({
    segmentId: session.grokSessionId || session.binding.process.key,
    components: { event: session.providerEventSeq, seq: session.seq },
  })

  const persist = (session: DriverSession): void => {
    host.bindings.bound({
      sessionId: session.sessionId,
      grokSessionId: session.grokSessionId,
      workdir: session.spec.workdir,
      process: session.binding.process,
      providerEventSeq: session.providerEventSeq,
      seq: session.seq,
      turnEpoch: session.turnEpoch,
      bindingVersion: session.binding.bindingVersion,
      modelPolicy: session.spec.model,
    })
  }

  const contextRelays = new WeakMap<DriverSession, RuntimeContextRelay>()
  function contextFor(session: DriverSession): RuntimeContextRelay {
    let relay = contextRelays.get(session)
    if (!relay) {
      relay = new RuntimeContextRelay({
        binding: () => session.binding,
        causal: () => ({
          at: iso(),
          provenance: 'live',
          cursor: cursorFor(session),
          observerGeneration: session.observerGeneration,
          turnEpoch: session.turnEpoch,
        }),
        probe: {
          request: (operation) => {
            const rpc = operation as { method: string; params?: unknown }
            return session.client.call(rpc.method, rpc.params)
          },
        },
        emit: (event) => emit(session, event, event.at, event.provenance, undefined, event),
      })
      contextRelays.set(session, relay)
    }
    return relay
  }

  function emit(
    session: DriverSession,
    body: RuntimeEventBody,
    at: string,
    provenance: ObservationProvenance = 'live',
    native?: NativeObservation,
    causal?: CausalEnvelope,
  ): void {
    if (session.disposed) return
    // A read-on holds the live finished items until its own are out (POD-9055).
    if (
      provenance === 'live' &&
      body.t === 'item' &&
      body.item.kind === 'complete' &&
      session.readOnGate.hold(body.item.item)
    )
      return
    if (native?.replayedBeforeCheckpoint) return
    if (native?.ordinal !== undefined) {
      session.providerEventSeq = Math.max(session.providerEventSeq, native.ordinal)
    }
    session.seq += 1
    const event = {
      ...stampRuntimeEvent(body, at, provenance, {
        cursor: cursorFor(session),
        observerGeneration: session.observerGeneration,
        turnEpoch: session.turnEpoch,
      }),
      ...causal,
    }
    if (causal && event.t === 'metadata' && event.change.kind === 'context-observation') {
      // Runtime replay advances independently of the native observation. Keep
      // every original source field, rather than relabeling a retained sample.
      event.change = {
        ...event.change,
        source: {
          at: causal.at,
          provenance: causal.provenance,
          cursor: causal.cursor,
          observerGeneration: causal.observerGeneration,
          turnEpoch: causal.turnEpoch,
        },
      }
      event.cursor = cursorFor(session)
    }
    session.log.push({ seq: session.seq, event })
    contextFor(session).event(event)
    if (session.log.length > GROK_ACP_EVENT_LOG_LIMIT) {
      session.log.splice(0, session.log.length - GROK_ACP_EVENT_LOG_LIMIT)
    }
    for (const wake of [...session.wakers]) wake()
    persist(session)
  }

  function foldState(
    session: DriverSession,
    change: AgentStateEvent,
    at: string,
    provenance: ObservationProvenance,
    native?: NativeObservation,
  ): void {
    if (change.kind === 'turn_failed') {
      const turnEpoch = session.openTurnEpoch ?? session.turnEpoch
      const previous = session.lastTurnFailure
      if (
        previous?.turnEpoch === turnEpoch &&
        previous.change.errorClass === change.errorClass &&
        previous.change.retryable === change.retryable &&
        previous.change.detail === change.detail
      )
        return
      if (
        previous?.turnEpoch === turnEpoch &&
        (change.errorClass === 'unknown' || !change.detail) &&
        previous.change.errorClass !== 'unknown' &&
        previous.change.detail
      )
        return
      session.lastTurnFailure = { turnEpoch, change }
    }
    const next = reduceAgentState(session.state, change, at)
    if (next === session.state) return
    // A failed retry attempt is not the outcome of the turn if Grok later
    // reports a successful completion. Clear the causal failure only after the
    // completion actually wins the reducer, so a stale replay cannot erase a
    // live error.
    if (change.kind === 'turn_completed') session.lastTurnFailure = undefined
    session.state = next
    emit(session, { t: 'state', change }, at, provenance, native)
  }

  function addItem(
    session: DriverSession,
    item: TranscriptItem,
    at: string,
    provenance: ObservationProvenance,
    native?: NativeObservation,
  ): void {
    // HISTORY COMES FROM DISK, never from this buffer: the Store over
    // `chat_history.jsonl` is the conversation, and this emit is the live
    // delta that carries the same item to watchers. No in-memory list is
    // kept — a daemon restart empties this process, the file does not.
    emit(session, { t: 'item', item: { kind: 'complete', item } }, at, provenance, native)
  }

  function flushToolResult(session: DriverSession, toolUseId: string): void {
    const result = session.toolResults.get(toolUseId)
    if (!result || !session.toolCallIds.has(toolUseId)) return
    session.toolResults.set(toolUseId, undefined)
    addItem(session, result.item, result.at, result.provenance, result.native)
  }

  function addInterruptMarker(session: DriverSession, epoch: number, at: string): void {
    const id = `grok-interrupt-${epoch}`
    if (session.interruptIds.has(id)) return
    session.interruptIds.add(id)
    addItem(
      session,
      {
        id,
        role: 'user',
        text: '[Request interrupted by user]',
        ts: at,
        event: 'interrupt',
      },
      at,
      'live',
    )
  }

  /**
   * A USER RECORD IS KEYED BY ITS TURN'S PROMPT ID (POD-4837).
   *
   * Grok writes the prompt's `user_message_chunk` at the turn's start, before
   * the turn's first update stamped with its promptId; a `session/load` replays
   * it in that order (measured on grok 1.0.44, `__fixtures__/live-frames.jsonl`).
   * The buffer is therefore bound to its prompt by the update that ends it. The
   * item keeps its record's name (POD-7003), and the receipt names that item.
   */
  function flushUser(
    session: DriverSession,
    provenance: ObservationProvenance,
    native?: NativeObservation,
  ): void {
    const buffer = session.userBuffer
    if (!buffer) return
    session.userBuffer = undefined
    const text = buffer.text.trim()
    if (!text) return
    if (native?.promptId && session.recordedPromptIds.has(native.promptId)) return
    const id = buffer.id
    addItem(session, { id, role: 'user', text, ts: buffer.at }, buffer.at, provenance, native)
    if (native?.promptId) {
      session.recordedPromptIds.set(native.promptId, id)
      markRecorded(session, native.promptId, id)
    }
  }

  /** Only Grok's file or session/load replay can supply a prompt entry. Live
   * output, hook verdicts and replies never substitute for this record. Read
   * it before wire deduplication: its following stamp may already be seen live. */
  function ingestRecordedPrompt(
    session: DriverSession,
    notification: GrokAcpSessionUpdate,
    provenance: ObservationProvenance,
  ): void {
    const { update, _meta: meta } = notification.params
    const promptId = grokAcpPromptId(notification)
    const updateMeta = record(update._meta)
    const promptIndex =
      typeof updateMeta?.promptIndex === 'number' ? updateMeta.promptIndex : undefined
    const ordinal = grokAcpEventOrdinal(meta?.eventId)
    const native: NativeObservation = {
      eventId: meta?.eventId,
      ordinal,
      ...(promptId ? { promptId } : {}),
      replayedBeforeCheckpoint:
        provenance === 'replay' && ordinal !== undefined && ordinal <= session.providerEventSeq,
    }
    if (update.sessionUpdate === 'user_message_chunk') {
      // A new entry is a boundary even if it is an invisible automatic wake.
      // Never merge two prompts or match either one by its text.
      const current = session.userBuffer
      if (current && (promptIndex === undefined || current.promptIndex !== promptIndex)) {
        flushUser(session, provenance)
      }
      if (updateMeta?.hideFromScrollback === true) {
        session.userBuffer = undefined
        return
      }
      const text = updateText(update)
      if (!text) return
      if (session.userBuffer) session.userBuffer.text += text
      else
        session.userBuffer = {
          id: meta?.eventId ? grokPromptEntryId(meta.eventId) : `grok-user-${session.seq + 1}`,
          text,
          at: iso(meta?.agentTimestampMs),
          ...(promptIndex !== undefined ? { promptIndex } : {}),
        }
      if (promptId) flushUser(session, provenance, native)
      return
    }
    // Submit hooks belong to the NEXT prompt, before its user record. They
    // cannot name a preceding unbound entry when a turn's stamps are missing.
    if (
      (update.sessionUpdate === 'hook_execution' || update.sessionUpdate === 'hook_run_started') &&
      update.event_name === 'user_prompt_submit'
    ) {
      flushUser(session, provenance)
      return
    }
    if (update.sessionUpdate === 'turn_completed' && meta?.cancellationCategory === 'HookDenied') {
      flushUser(session, provenance)
      return
    }
    if (
      promptIndex !== undefined &&
      session.userBuffer?.promptIndex !== undefined &&
      promptIndex !== session.userBuffer.promptIndex
    ) {
      flushUser(session, provenance)
      return
    }
    if (promptId) flushUser(session, provenance, native)
    else if (update.sessionUpdate === 'turn_completed') flushUser(session, provenance)
  }

  /** Close whichever text segment is open: a reply or a thought. `endAt` is
   *  the time of what closed it: a thought ends there (POD-9068). */
  function flushText(
    session: DriverSession,
    provenance: ObservationProvenance,
    native?: NativeObservation,
    endAt?: string,
  ): void {
    flushThought(session, provenance, native, endAt)
    flushAssistant(session, provenance, native)
  }

  /** The finished thought as one item, named as the file reader names it:
   *  `grok-thinking-<last chunk's eventId>` (POD-9052). It began at its first
   *  chunk and ended when what followed it came, or at its last chunk; its
   *  `streamId` is the name it streamed under (POD-9068). */
  function flushThought(
    session: DriverSession,
    provenance: ObservationProvenance,
    native?: NativeObservation,
    endAt?: string,
  ): void {
    const buffer = session.thoughtBuffer
    if (!buffer) return
    session.thoughtBuffer = undefined
    const text = buffer.text.trim()
    const id = buffer.lastEventId ? grokThinkingItemId(buffer.lastEventId) : buffer.id
    addItem(
      session,
      {
        id,
        ...(id !== buffer.id ? { streamId: buffer.id } : {}),
        role: 'thinking',
        text,
        ts: buffer.startedAt,
        thinking: { visibility: text ? 'summary' : 'redacted', endTs: endAt ?? buffer.at },
      },
      buffer.at,
      provenance,
      native,
    )
  }

  /** One fragment of the open thought on the fine plane (POD-9068). */
  function emitThought(
    session: DriverSession,
    offset: number,
    textDelta: string,
    at: string,
    provenance: ObservationProvenance,
    native?: NativeObservation,
  ): void {
    const buffer = session.thoughtBuffer
    if (!buffer || session.watchers.fine <= 0 || session.openTurnEpoch === undefined) return
    emit(
      session,
      {
        t: 'item',
        item: {
          kind: 'delta',
          itemId: buffer.id,
          offset,
          textDelta,
          thinking: { startedAt: buffer.startedAt },
        },
      },
      at,
      provenance,
      native,
    )
  }

  function flushAssistant(
    session: DriverSession,
    provenance: ObservationProvenance,
    native?: NativeObservation,
  ): void {
    const buffer = session.assistantBuffer
    if (!buffer) return
    session.assistantBuffer = undefined
    const text = buffer.text.trim()
    if (!text) return
    // Grok files the reply under its last chunk's eventId (POD-7003); the live
    // preview was keyed by the first, and `streamId` keeps that join.
    const id = buffer.lastEventId ? grokReplyItemId(buffer.lastEventId) : buffer.id
    addItem(
      session,
      {
        id,
        ...(id !== buffer.id ? { streamId: buffer.id } : {}),
        role: 'assistant',
        text,
        ts: buffer.at,
      },
      buffer.at,
      provenance,
      native,
    )
  }

  const record = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined

  const hasOwn = (value: Record<string, unknown>, key: string): boolean => Object.hasOwn(value, key)

  function contentText(value: unknown): string {
    if (typeof value === 'string') return value
    if (Array.isArray(value)) return value.map(contentText).filter(Boolean).join('')
    const object = record(value)
    if (!object) return ''
    for (const key of ['text', 'content', 'delta', 'chunk']) {
      const text = contentText(object[key])
      if (text) return text
    }
    return ''
  }

  function updateText(update: Record<string, unknown>): string {
    for (const key of ['content', 'text', 'delta', 'chunk']) {
      const text = contentText(update[key])
      if (text) return text
    }
    return ''
  }

  function explicitContentText(value: unknown): string | undefined {
    if (typeof value === 'string') return value
    if (Array.isArray(value)) {
      const pieces = value
        .map(explicitContentText)
        .filter((piece): piece is string => piece !== undefined)
      return pieces.length > 0 ? pieces.join('') : undefined
    }
    const object = record(value)
    if (!object) return undefined
    for (const key of ['text', 'content', 'delta', 'chunk']) {
      if (!hasOwn(object, key)) continue
      const text = explicitContentText(object[key])
      if (text !== undefined) return text
    }
    return undefined
  }

  function terminalToolResultText(update: Record<string, unknown>): string | undefined {
    const rawOutput = record(update.rawOutput ?? update.raw_output)
    const promptOutput = rawOutput?.output_for_prompt
    // Grok's model-facing output is the canonical result even when it is the
    // explicit empty string. Display content is only a fallback.
    if (typeof promptOutput === 'string') return promptOutput
    for (const key of ['content', 'text', 'delta', 'chunk']) {
      if (!hasOwn(update, key)) continue
      const text = explicitContentText(update[key])
      if (text !== undefined) return text
    }
    return undefined
  }

  function ingestTranscriptUpdate(
    session: DriverSession,
    update: Record<string, unknown>,
    at: string,
    provenance: ObservationProvenance,
    native: NativeObservation,
  ): void {
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
    switch (kind) {
      case 'user_message_chunk': {
        // The history reader owns prompt entries, not the live ACP pipe.
        return
      }
      case 'agent_thought_chunk': {
        flushAssistant(session, provenance, native)
        const text = updateText(update)
        const current = session.thoughtBuffer
        if (current) {
          const offset = current.text.length
          current.text += text
          // The file names the thought by its last chunk and stamps that
          // chunk's time, so the live item does too.
          current.at = at
          if (native.eventId) current.lastEventId = native.eventId
          if (text) emitThought(session, offset, text, at, provenance, native)
        } else {
          session.thoughtBuffer = {
            id: native.eventId
              ? grokThinkingItemId(native.eventId)
              : `grok-thinking-${session.seq + 1}`,
            text,
            startedAt: at,
            at,
            ...(native.eventId ? { lastEventId: native.eventId } : {}),
          }
          // "Thinking…" shows from the first chunk, then its words (POD-9068).
          emitThought(session, 0, '', at, provenance, native)
          if (text) emitThought(session, 0, text, at, provenance, native)
        }
        return
      }
      case 'agent_message_chunk': {
        const text = updateText(update)
        if (!text) return
        flushThought(session, provenance, native, at)
        const current = session.assistantBuffer
        // Where this chunk starts in the reply (POD-9051): the buffer IS the
        // reply's text so far, kept at every watch level.
        const offset = current?.text.length ?? 0
        if (current) {
          current.text += text
          if (native.eventId) current.lastEventId = native.eventId
        } else {
          session.assistantBuffer = {
            id: native.eventId
              ? grokReplyItemId(native.eventId)
              : `grok-assistant-${session.seq + 1}`,
            text,
            at,
            ...(native.eventId ? { lastEventId: native.eventId } : {}),
          }
        }
        const buffer = session.assistantBuffer
        if (!buffer) return
        // NOT INTO A CLOSED TURN (POD-2293). `finishPrompt` clears
        // `openTurnEpoch`, so an absent one means the fence already landed and
        // the viewer already has the durable item — a fragment now could only
        // revive a preview that was correctly replaced. The absorb rule, stated
        // in fragment terms. The buffer still accumulates: a late chunk is real
        // transcript content and belongs in the flushed item, it is only the
        // live PREVIEW of it that has nowhere left to go.
        if (session.watchers.fine > 0 && session.openTurnEpoch !== undefined) {
          emit(
            session,
            {
              t: 'item',
              item: {
                kind: 'delta',
                itemId: buffer.id,
                offset,
                textDelta: text,
              },
            },
            at,
            provenance,
            native,
          )
        }
        return
      }
      case 'tool_call': {
        flushText(session, provenance, native, at)
        const id =
          (typeof update.toolCallId === 'string' && update.toolCallId) ||
          (typeof update.tool_call_id === 'string' && update.tool_call_id) ||
          `grok-tool-${native.eventId ?? session.seq + 1}`
        const title = typeof update.title === 'string' ? update.title : undefined
        const kindName =
          (typeof update.kind === 'string' && update.kind) ||
          (typeof update.name === 'string' && update.name) ||
          'tool'
        const rawInput = update.rawInput ?? update.raw_input ?? update.input
        let toolInput: string | undefined
        try {
          toolInput = rawInput === undefined ? title : JSON.stringify(rawInput)
        } catch {
          toolInput = title
        }
        if (!session.toolCallIds.has(id)) {
          session.toolCallIds.add(id)
          addItem(
            session,
            {
              id,
              role: 'tool',
              text: '',
              ts: at,
              toolName: kindName,
              ...(toolInput ? { toolInput } : {}),
              ...(title ? { toolTitle: title } : {}),
              toolUseId: id,
            },
            at,
            provenance,
            native,
          )
        }
        // ACP is ordered in ordinary live traffic, but replay adapters and
        // reconnects may deliver the terminal update first. Hold that result
        // until its call exists so the shared one-pass renderer never sees an
        // orphan result followed by an unresolved call.
        flushToolResult(session, id)
        return
      }
      case 'tool_call_update': {
        const status = typeof update.status === 'string' ? update.status.trim().toLowerCase() : ''
        if (status !== 'completed' && status !== 'failed') return
        const toolUseId =
          (typeof update.toolCallId === 'string' && update.toolCallId) ||
          (typeof update.tool_call_id === 'string' && update.tool_call_id)
        if (!toolUseId) return
        // A second terminal update is replay/duplication, not another
        // completion. First explicit terminal output wins, so neither the
        // durable transcript nor the runtime event stream inflates.
        if (session.toolResults.has(toolUseId)) return
        const resultText = terminalToolResultText(update)
        // Terminal status alone does not prove a result exists. In particular,
        // do not turn a missing payload into the empty string: only an
        // explicitly supplied empty output resolves the call as empty.
        if (resultText === undefined) return
        session.toolResults.set(toolUseId, {
          item: {
            // The Store's name for the same result (POD-7003).
            id: `${toolUseId}:out`,
            role: 'tool',
            text: '',
            ts: at,
            ...grokToolOutput(update, resultText, status),
            toolUseId,
          },
          at,
          provenance,
          native,
        })
        flushToolResult(session, toolUseId)
        return
      }
      case 'response_completed':
      case 'turn_completed':
        flushText(session, provenance, native, at)
        return
      default:
        return
    }
  }

  /**
   * GROK NAMED THE PROMPT: THE SEND IS ACCEPTED AND ITS TURN OPENS (POD-4837).
   *
   * Every signal that carries our promptId lands here: the queue ack (the
   * earliest, measured 4–90 ms after the write) or an update of the turn.
   * The reply is the turn's end, never an acknowledgement or receipt proof.
   */
  function ackPrompt(session: DriverSession, promptId: string): void {
    const delivery = session.prompt
    if (!delivery || delivery.promptId !== promptId || delivery.acked) return
    delivery.acked = true
    const at = iso()
    session.turnEpoch += 1
    const epoch = session.turnEpoch
    delivery.epoch = epoch
    delivery.deadline = Date.now() + RECEIPT_WATCH_MS
    session.receiptWatches.set(promptId, delivery)
    session.openTurnEpoch = epoch
    // Open the epoch before publishing state that depends on it.
    emit(
      session,
      { t: 'turn', ev: { ev: 'started', turnEpoch: epoch, origin: delivery.origin } },
      at,
    )
    foldState(session, { kind: 'prompt_submitted' }, at, 'live')
    delivery.settle({
      outcome: 'accepted',
      turnEpoch: epoch,
      deliveredAs: delivery.deliveredAs,
      provenBy: 'protocol-ack',
      held: 'memory',
      harnessRef: grokPromptRef(promptId),
      at,
    })
    delivery.decide()
    void startNativeArchiveSync(session)
  }

  /**
   * The history reader has added Grok's actual user entry. Name it once for
   * the held receipt, even if its turn already ended before the file was read.
   */
  function markRecorded(session: DriverSession, promptId: string, id: string): void {
    const delivery =
      session.receiptWatches.get(promptId) ?? (session.prompt?.written ? session.prompt : undefined)
    if (!delivery || delivery.promptId !== promptId || delivery.recorded || delivery.unrecorded)
      return
    if (!delivery.acked) ackPrompt(session, promptId)
    delivery.recorded = true
    session.receiptWatches.delete(promptId)
    delivery.onTranscriptItem?.({ id }, grokPromptRef(promptId))
  }

  function markUnrecorded(
    session: DriverSession,
    delivery: PromptDelivery,
    reason: string,
    proof?: NotInConversationCause,
  ): void {
    if (!delivery.acked || delivery.recorded || delivery.unrecorded) return
    delivery.unrecorded = true
    session.receiptWatches.delete(delivery.promptId)
    delivery.onUnrecorded?.(reason, proof)
  }

  function ingestQueueChanged(session: DriverSession, frame: GrokAcpFrame): void {
    if (session.loading) return
    const parsed = GrokAcpQueueChanged.safeParse(frame.params)
    if (!parsed.success || parsed.data.sessionId !== session.grokSessionId) return
    const delivery = session.prompt
    if (!delivery || delivery.acked) return
    const queue = parsed.data
    if (queue.runningPromptId === delivery.promptId) {
      ackPrompt(session, delivery.promptId)
      return
    }
    const entry = queue.entries.find((candidate) => candidate.id === delivery.promptId)
    if (entry) ackPrompt(session, delivery.promptId)
  }

  function ingestNotification(
    session: DriverSession,
    frame: GrokAcpFrame,
    provenance: ObservationProvenance,
  ): void {
    const notification = parseGrokAcpSessionUpdate(frame)
    if (!notification || notification.params.sessionId !== session.grokSessionId) return
    if (provenance === 'replay') ingestRecordedPrompt(session, notification, provenance)
    const promptId = grokAcpPromptId(notification)
    if (
      notification.params.update.sessionUpdate === 'turn_completed' &&
      notification.params.update.stop_reason === 'cancelled' &&
      notification.params._meta?.cancellationCategory === 'HookDenied' &&
      promptId
    ) {
      // GROK'S OWN RECORD OF THE DROP (POD-4887; POD-4819 §6.1 N2b): measured
      // on 1.0.44, a blocking hook ends our turn `cancelled` as `HookDenied`
      // and writes nothing. Not in the conversation, safe to resend.
      const delivery = session.receiptWatches.get(promptId)
      if (delivery) markUnrecorded(session, delivery, 'dropped by a Grok hook', 'dropped-by-agent')
    }
    const eventId = notification.params._meta?.eventId
    const ordinal = grokAcpEventOrdinal(eventId)
    // Every event Podium treats as causal must carry the provider cursor. The
    // W7 probe found uncursored `_x.ai/*` side channels; they stay side channels.
    if (ordinal === undefined) return
    // ACP adapters may mirror an update during reconnect or replay. The
    // provider event id is the causal identity; fold an exact event only once
    // so a replay cannot append the same chunk or re-run its state transition.
    if (eventId !== undefined) {
      if (session.seenProviderEventIds.has(eventId)) return
      session.seenProviderEventIds.add(eventId)
      if (session.seenProviderEventIds.size > GROK_ACP_SEEN_EVENT_ID_LIMIT) {
        const oldest = session.seenProviderEventIds.values().next()
        if (!oldest.done) session.seenProviderEventIds.delete(oldest.value)
      }
    }
    const at = iso(notification.params._meta?.agentTimestampMs)
    const replayedBeforeCheckpoint = provenance === 'replay' && ordinal <= session.providerEventSeq
    if (!replayedBeforeCheckpoint && ordinal > session.providerEventSeq) {
      // Observation advances even when this update only fills a transcript
      // buffer and therefore emits no runtime event of its own.
      session.providerEventSeq = ordinal
      persist(session)
    }
    const native: NativeObservation = {
      ...(eventId ? { eventId } : {}),
      ordinal,
      ...(promptId ? { promptId } : {}),
      replayedBeforeCheckpoint,
    }
    // A live update naming our id can acknowledge it, but cannot prove that
    // the user record exists. Only ingestRecordedPrompt names the entry.
    if (provenance === 'live' && promptId && session.prompt?.promptId === promptId) {
      ackPrompt(session, promptId)
    }
    ingestTranscriptUpdate(session, notification.params.update, at, provenance, native)
    const payload = {
      ...frame,
      timestamp: at,
    }
    session.ingestChain = session.ingestChain.then(async () => {
      const changes = await translateGrokUpdatePayload(payload, { classifyIdleVerdict: false })
      for (const change of changes) foldState(session, change, change.at ?? at, provenance, native)
    })
  }

  function syncNativeArchiveOnce(session: DriverSession): Promise<void> {
    const read = session.nativeArchiveRead.then(() => readNativeArchive(session))
    session.nativeArchiveRead = read.catch(() => undefined)
    return read
  }

  async function readNativeArchive(session: DriverSession): Promise<void> {
    if (!host.readNativeUpdates || session.disposed) return
    const chunk = await host.readNativeUpdates({
      sessionId: session.sessionId,
      grokSessionId: session.grokSessionId,
      workdir: session.spec.workdir,
      offset: session.nativeArchiveOffset,
    })
    if (!chunk) return
    if (session.disposed) return
    if (chunk.offset < session.nativeArchiveOffset) {
      session.userBuffer = undefined
      for (const delivery of session.receiptWatches.values()) {
        markUnrecorded(session, delivery, 'Grok history changed before its prompt record was seen')
      }
    }
    session.nativeArchiveOffset = chunk.offset
    const priming = !session.nativeArchivePrimed
    const text = new TextDecoder().decode(chunk.bytes)
    let consumed = 0
    for (const line of text.split('\n').slice(0, -1)) {
      consumed += new TextEncoder().encode(line + '\n').length
      if (!line.trim()) continue
      try {
        const frame = JSON.parse(line) as GrokAcpFrame
        const notification = parseGrokAcpSessionUpdate(frame)
        if (notification?.params.sessionId === session.grokSessionId) {
          ingestRecordedPrompt(session, notification, 'live')
        }
        // The initial read supplies prompt proof too, but replaying the rest
        // would repeat the projection already built by session/load.
        if (!priming) ingestNotification(session, frame, 'live')
      } catch {
        // Grok owns this append-only file. A malformed provider line is not a
        // reason to stop observing later complete frames.
        session.userBuffer = undefined
      }
    }
    session.nativeArchiveOffset += consumed
    session.nativeArchivePrimed = true
    await session.ingestChain
  }

  async function startNativeArchiveSync(session: DriverSession): Promise<void> {
    if (session.nativeArchiveSyncRunning || session.disposed) return
    session.nativeArchiveSyncRunning = true
    try {
      while (
        !session.disposed &&
        (session.lease?.kind === 'human-controller' || session.receiptWatches.size > 0)
      ) {
        try {
          await syncNativeArchiveOnce(session)
        } catch {
          // A transient read failure must not permanently disconnect native sync.
        }
        for (const delivery of session.receiptWatches.values()) {
          if (Date.now() >= delivery.deadline) {
            markUnrecorded(
              session,
              delivery,
              'Grok transcript receipt watch ended without a record',
            )
          }
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, host.nativeArchivePollMs ?? 250)
          if (typeof timer === 'object' && 'unref' in timer) timer.unref()
        })
      }
    } finally {
      session.nativeArchiveSyncRunning = false
    }
  }
  function answeredBy(options?: AnswerOptions): 'policy' | 'agent' | 'human' {
    return options?.principal?.kind === 'system'
      ? 'policy'
      : options?.principal?.kind === 'agent'
        ? 'agent'
        : 'human'
  }

  function closeAsk(
    session: DriverSession,
    id: string,
    at: string,
    by: 'policy' | 'agent' | 'human',
  ): void {
    if (!session.interactions.delete(id)) return
    emit(session, { t: 'interaction', ev: { ev: 'answered', id, answeredBy: by, at } }, at)
    foldState(session, { kind: session.busy ? 'activity' : 'turn_completed' }, at, 'live')
    if (!session.busy) void drainQueue(session)
  }

  function expireAsk(session: DriverSession, id: string, at: string): void {
    if (!session.interactions.delete(id)) return
    emit(session, { t: 'interaction', ev: { ev: 'expired', id, at } }, at)
  }

  function ingestServerRequest(session: DriverSession, request: GrokAcpServerRequest): void {
    if (request.method === GROK_ACP_METHODS.askUserQuestion) {
      // This client has no way to put Grok's interview in front of a person, so
      // the request is always refused. A session below a coordinator (POD-6108)
      // is told where to ask instead; the error text reaches the model.
      void askUserRefusal(host.askUserGate, session.sessionId).then((reason) =>
        session.client.respondError(
          request.id,
          -32000,
          reason ?? `Podium does not implement '${request.method}'`,
        ),
      )
      return
    }
    if (request.method !== GROK_ACP_METHODS.requestPermission) {
      // fs/read_text_file cannot legitimately arrive because initialize
      // declares it false. Still answer every request so a vendor regression
      // becomes an error instead of a deadlocked turn.
      session.client.respondError(
        request.id,
        -32601,
        `Podium does not implement '${request.method}'`,
      )
      return
    }
    const parsed = GrokAcpPermissionRequest.safeParse(request.params)
    if (!parsed.success || parsed.data.sessionId !== session.grokSessionId) {
      session.client.respondError(request.id, -32602, 'invalid Grok permission request')
      return
    }
    const at = iso()
    const ask = grokPermissionAsk({
      requestId: request.id,
      askScope: session.askScope,
      request: parsed.data,
      podiumSessionId: session.sessionId,
      at,
    })
    session.interactions.set(ask.interaction.id, ask)
    emit(session, { t: 'interaction', ev: { ev: 'asked', interaction: ask.interaction } }, at)
    const payload = ask.interaction.payload
    if ('toolName' in payload) {
      foldState(
        session,
        {
          kind: 'needs_user',
          need: 'permission',
          summary: payload.inputSummary,
          ask: {
            toolName: payload.toolName,
            ...(payload.inputSummary ? { detail: payload.inputSummary } : {}),
            canAlwaysAllow: payload.canAlwaysAllow,
          },
        },
        at,
        'live',
      )
    }
  }

  function connect(endpoint: GrokAcpEndpoint, sessionId: SessionId): BufferedConnection {
    const contextPayloads = createContextPayloadBuffer(() => iso())
    const promptResults: GrokAcpPromptResult[] = []
    const notifications: GrokAcpFrame[] = []
    const requests: GrokAcpServerRequest[] = []
    let sawClose = false
    let handlers:
      | {
          raw?(payload: unknown, source: Pick<CausalEnvelope, 'at' | 'provenance'>): void
          promptResult(result: GrokAcpPromptResult): void
          notification(frame: GrokAcpFrame): void
          request(request: GrokAcpServerRequest): void
          closed(): void
        }
      | undefined
    const make = host.makeClient ?? createGrokAcpClient
    const client = make({
      sessionId,
      transport: endpoint.transport,
      onNativePayload: (payload) => contextPayloads.push(payload),
      onFrame(frame) {
        host.onRawFrame?.(sessionId, frame)
      },
      onResponse(method, frame) {
        if (method !== GROK_ACP_METHODS.sessionPrompt) return
        const result = GrokAcpPromptResultSchema.safeParse(frame.result)
        if (!result.success) return
        if (handlers) handlers.promptResult(result.data)
        else promptResults.push(result.data)
      },
      onNotification(frame) {
        if (handlers) handlers.notification(frame)
        else notifications.push(frame)
      },
      onServerRequest(request) {
        if (handlers) handlers.request(request)
        else requests.push(request)
      },
      onClose() {
        if (handlers) handlers.closed()
        else sawClose = true
      },
    })
    return {
      client,
      bind(next) {
        handlers = next
        contextPayloads.bind((payload, source) => next.raw?.(payload, source))
        for (const result of promptResults.splice(0)) next.promptResult(result)
        for (const frame of notifications.splice(0)) next.notification(frame)
        for (const request of requests.splice(0)) next.request(request)
        if (sawClose) next.closed()
      },
    }
  }

  function attachSession(input: {
    sessionId: SessionId
    spec: EngineSessionSpec
    updatesPath: string | undefined
    endpoint: GrokAcpEndpoint
    connection: BufferedConnection
    grokSessionId: string
    models?: GrokModelState
    bindingVersion: number
    observerGeneration: number
    providerEventSeq?: number
    seq?: number
    turnEpoch?: number
  }): AgentSessionHandle {
    const now = iso()
    const state = reduceAgentState(initialAgentState(now), { kind: 'session_started' }, now)
    const session: DriverSession = {
      sessionId: input.sessionId,
      spec: input.spec,
      models: input.models ?? input.connection.models,
      defaultModel: input.connection.models?.currentModelId ?? input.models?.currentModelId,
      endpoint: input.endpoint,
      client: input.connection.client,
      grokSessionId: input.grokSessionId,
      updatesPath: input.updatesPath,
      binding: {
        sessionId: input.sessionId,
        driver: GROK_ACP_DRIVER_ID,
        family: 'server',
        harness: 'grok',
        workdir: input.spec.workdir,
        resume: { kind: 'grok-session', value: input.grokSessionId },
        process: input.endpoint.process,
        bindingVersion: input.bindingVersion,
      },
      observerGeneration: input.observerGeneration,
      turnEpoch: input.turnEpoch ?? 0,
      openTurnEpoch: undefined,
      providerEventSeq: input.providerEventSeq ?? 0,
      seq: input.seq ?? 0,
      busy: false,
      interruptRequestedEpoch: undefined,
      loading: false,
      askScope: host.mintAskScope?.(input.sessionId) ?? grokAskScope(),
      interactions: new Map(),
      answered: new Set(),
      queue: [],
      lease: null,
      watchers: { coarse: 0, fine: 0 },
      log: [],
      wakers: new Set(),
      idleWaiters: new Set(),
      state,
      seenProviderEventIds: new Set(),
      interruptIds: new Set(),
      nativeArchiveOffset: 0,
      nativeArchivePrimed: false,
      nativeArchiveSyncRunning: false,
      nativeArchiveRead: Promise.resolve(),
      receiptWatches: new Map(),
      recordedPromptIds: new Map(),
      toolCallIds: new Set(),
      toolResults: new Map(),
      userBuffer: undefined,
      assistantBuffer: undefined,
      thoughtBuffer: undefined,
      prompt: undefined,
      usage: {},
      disposed: false,
      readOnGate: new ReadOnGate(),
      ingestChain: Promise.resolve(),
    }
    registerSession(input.sessionId, session)
    const handle = buildHandle(session)
    slots.set(input.sessionId, handle)
    input.connection.bind({
      raw: (payload, source) =>
        contextFor(session).observe(payload, {
          ...source,
          cursor: cursorFor(session),
          observerGeneration: session.observerGeneration,
          turnEpoch: session.turnEpoch,
        }),
      promptResult(result) {
        const epoch = session.openTurnEpoch
        if (
          session.disposed ||
          epoch === undefined ||
          result.stopReason !== 'cancelled' ||
          session.interruptRequestedEpoch !== epoch
        ) {
          return
        }
        /**
         * THE CONFIRMATION BOUNDARY, NOT THE PROMISE CONTINUATION (POD-2940).
         *
         * `onFrame` calls this synchronously before the JSON-RPC client resolves
         * `session/prompt`. A `.then` continuation runs in a later microtask,
         * and two real actions can land in that gap: a late interrupt request,
         * which must not claim an already-received provider cancellation, or a
         * stop/kill, which must not erase a cancellation already confirmed for
         * the user's request. Bind the marker to this prompt's epoch and persist
         * it now. The id guard makes a duplicated response observation inert.
         *
         * Transcript chunks are dispatched synchronously before the response
         * too. Flush them first so the marker remains the final user action
         * instead of appearing before the assistant text it interrupted.
         */
        const at = iso()
        flushText(session, 'live', undefined, at)
        addInterruptMarker(session, epoch, at)
      },
      notification(frame) {
        if (frame.method === GROK_ACP_METHODS.queueChanged) {
          ingestQueueChanged(session, frame)
          return
        }
        ingestNotification(session, frame, session.loading ? 'replay' : 'live')
      },
      request(request) {
        ingestServerRequest(session, request)
      },
      closed() {
        if (session.disposed) return
        const at = iso()
        emit(
          session,
          {
            t: 'process',
            ev: { ev: 'exited', code: null, signal: null, classification: 'crashed' },
          },
          at,
        )
        foldState(session, { kind: 'session_ended' }, at, 'live')
        /**
         * THE HANDLE DIED WITH THE CHILD (POD-2980).
         *
         * A spontaneous link close is just as terminal for THIS handle as stop,
         * kill or hibernate. Leaving it registered made `handleFor` keep routing
         * sends to a dead child. Worse, a `when-ready` send that raced the close
         * could already be waiting on `idleWaiters`; no prompt response would ever
         * wake it, so the daemon withheld a typed refusal until the ten-minute
         * driver timeout while the server's durable row remained only `queued`.
         *
         * End the handle after emitting the causal exit/state facts. `endSession`
         * reports its parked queue, wakes in-flight waiters and removes this dead
         * object from the runtime maps. The server can then observe `agentExit`
         * and resume any durable row against a fresh child instead of sending it
         * back into this one.
         */
        endSession(session)
      },
    })
    persist(session)
    return handle
  }

  function wakeIdle(session: DriverSession): void {
    for (const resolve of [...session.idleWaiters]) resolve()
    session.idleWaiters.clear()
  }

  async function waitForIdle(session: DriverSession): Promise<boolean> {
    if (!session.busy) return true
    return new Promise<boolean>((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        session.idleWaiters.delete(done)
        resolve(!session.busy)
      }
      const timer = setTimeout(done, WHEN_READY_TIMEOUT_MS)
      if (typeof timer === 'object' && 'unref' in timer) timer.unref()
      session.idleWaiters.add(done)
    })
  }

  type PromptFailure = {
    reason:
      | 'rate-limit'
      | 'auth-expired'
      | 'context-overflow'
      | 'provider-error'
      | 'timeout'
      | 'interrupted'
    disposition: 'retryable' | 'needs-human' | 'fatal'
    errorClass?: string
    detail?: string
  }

  function compactProviderDetail(value: string): string | undefined {
    const detail = value.replace(/\s+/g, ' ').trim()
    return detail ? detail.slice(0, 1000) : undefined
  }

  function nestedProviderDetail(value: unknown, seen = new Set<object>()): string | undefined {
    if (typeof value === 'string') return compactProviderDetail(value)
    if (value instanceof Error) return compactProviderDetail(value.message)
    if (typeof value !== 'object' || value === null) return undefined
    if (seen.has(value)) return undefined
    seen.add(value)
    if (Array.isArray(value)) {
      for (const entry of value) {
        const detail = nestedProviderDetail(entry, seen)
        if (detail) return detail
      }
      return undefined
    }
    const record = value as Record<string, unknown>
    for (const key of [
      'message',
      'detail',
      'agent_result',
      'reason',
      'description',
      'error',
      'data',
    ]) {
      const detail = nestedProviderDetail(record[key], seen)
      if (detail) return detail
    }
    return undefined
  }

  function promptResultDetail(result: GrokAcpPromptResult): string | undefined {
    return nestedProviderDetail(result)
  }

  function promptErrorDetail(error: unknown): string | undefined {
    if (error instanceof GrokAcpRpcError) {
      const status = error.code >= 400 && error.code <= 599 ? `status ${error.code}` : undefined
      const detail = nestedProviderDetail(error.data)
      const message = compactProviderDetail(error.message.replace(/^grok ACP [^:]+:\s*/i, ''))
      return compactProviderDetail([status, detail ?? message].filter(Boolean).join(': '))
    }
    return nestedProviderDetail(error)
  }

  function promptFailureFromDetail(detail: string): PromptFailure {
    return causalTurnFailure(classifyGrokProviderFailure({ agent_result: detail }))
  }

  function promptFailure(result: GrokAcpPromptResult): PromptFailure | null {
    if (result.stopReason === 'end_turn') return null
    if (result.stopReason === 'cancelled')
      return { reason: 'interrupted', disposition: 'retryable' }
    const detail = promptResultDetail(result)
    if (detail) return promptFailureFromDetail(detail)
    return {
      reason: 'provider-error',
      disposition: result.stopReason === 'max_tokens' ? 'retryable' : 'fatal',
      errorClass: result.stopReason,
    }
  }

  function promptFailureFromError(error: unknown): PromptFailure {
    const detail = promptErrorDetail(error)
    if (detail) return promptFailureFromDetail(detail)
    return {
      reason: 'provider-error',
      disposition: 'retryable',
      errorClass: 'provider_error',
    }
  }

  /** Translate the already-normalized state failure back to the causal turn
   * event. The two events are one provider failure: state carries the richer
   * harness class, while the turn contract carries disposition and detail. */
  function causalTurnFailure(
    change: Extract<AgentStateEvent, { kind: 'turn_failed' }>,
  ): PromptFailure {
    const errorClass = change.errorClass.toLowerCase()
    const reason: PromptFailure['reason'] =
      /auth|login|credential|unauthor|forbidden|api[_-]?key/.test(errorClass)
        ? 'auth-expired'
        : /context|overflow|too[_-]?long|token[_-]?limit/.test(errorClass)
          ? 'context-overflow'
          : /rate[_-]?limit|429/.test(errorClass)
            ? 'rate-limit'
            : /timeout|timed[_-]?out/.test(errorClass)
              ? 'timeout'
              : 'provider-error'
    return {
      reason,
      disposition: change.retryable ? 'retryable' : 'needs-human',
      errorClass: change.errorClass,
      ...(change.detail ? { detail: change.detail } : {}),
    }
  }

  function updateUsage(session: DriverSession, result: GrokAcpPromptResult): void {
    const usage = result._meta?.usage
    if (!usage) return
    session.usage = {
      ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
      ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
      ...(usage.costUsdTicks !== undefined ? { costUsd: usage.costUsdTicks / 10_000_000_000 } : {}),
    }
  }

  async function finishPrompt(
    session: DriverSession,
    epoch: number,
    result: GrokAcpPromptResult | undefined,
    error?: unknown,
  ): Promise<void> {
    if (session.disposed || session.openTurnEpoch !== epoch) return
    // ACP sends the provider update before its prompt response. Wait for the
    // already-enqueued translation so the response settlement cannot overwrite
    // a richer causal failure with its generic stop reason.
    await session.ingestChain.catch(() => undefined)
    // The 402 path has no output; its user chunk is bound by the file's
    // turn_completed prompt_id. An unreadable file stays open for late proof.
    await syncNativeArchiveOnce(session).catch(() => undefined)
    if (session.disposed || session.openTurnEpoch !== epoch) return
    const at = iso()
    flushText(session, 'live', undefined, at)
    session.busy = false
    session.prompt = undefined
    session.openTurnEpoch = undefined
    if (session.interruptRequestedEpoch === epoch) session.interruptRequestedEpoch = undefined
    if (result) updateUsage(session, result)
    // A retry_state failure may describe an attempt that Grok recovered before
    // the prompt response. Do not carry that attempt into a successful turn.
    if (result?.stopReason === 'end_turn') session.lastTurnFailure = undefined
    const translatedFailure =
      session.lastTurnFailure?.turnEpoch === epoch
        ? causalTurnFailure(session.lastTurnFailure.change)
        : undefined
    const failure =
      translatedFailure ??
      (result
        ? promptFailure(result)
        : error !== undefined
          ? promptFailureFromError(error)
          : {
              reason: 'provider-error' as const,
              disposition: 'retryable' as const,
              errorClass: 'provider_error',
            })
    if (!failure) {
      emit(session, { t: 'turn', ev: { ev: 'completed', turnEpoch: epoch, verdict: 'done' } }, at)
      foldState(session, { kind: 'turn_completed' }, at, 'live')
    } else {
      emit(
        session,
        {
          t: 'turn',
          ev: {
            ev: 'failed',
            turnEpoch: epoch,
            reason: failure.reason,
            disposition: failure.disposition,
            ...(failure.detail
              ? { detail: failure.detail }
              : result?.stopReason
                ? { detail: result.stopReason }
                : error !== undefined
                  ? { detail: String(error) }
                  : {}),
          },
        },
        at,
      )
      if (!translatedFailure) {
        foldState(
          session,
          failure.reason === 'interrupted'
            ? { kind: 'turn_completed', verdict: { kind: 'interrupted' } }
            : {
                kind: 'turn_failed',
                errorClass: failure.errorClass ?? result?.stopReason ?? 'provider_error',
                retryable: failure.disposition === 'retryable',
                ...(failure.detail ? { detail: failure.detail } : {}),
              },
          at,
          'live',
        )
      }
    }
    wakeIdle(session)
    void drainQueue(session)
  }

  /**
   * SEND ONE PROMPT UNDER OUR ID, AND SAY WHAT GROK DID WITH IT (POD-4837).
   *
   * The prompt carries the message id as `_meta.promptId`, which Grok keeps as
   * the turn's id. The receipt waits for Grok to name that id ({@link
   * ackPrompt}); the session is taken from the write. A response alone leaves
   * it unproven, and a closed pipe is a refusal only if it was never written.
   *
   * A MESSAGE GROK ALREADY HOLDS is not sent again. Grok runs a repeated
   * promptId as a second turn (measured), so an earlier attempt whose receipt
   * was lost would run twice. Its entry is in this session's history, keyed by
   * our id — replayed by `session/load` after a restart — so the send is
   * accepted as it stands, naming that entry, and its turn ends at once.
   */
  function modelConfiguration(
    session: DriverSession,
    policy: ModelPolicy,
  ): Refusal | { model?: string; effort?: string } {
    const model =
      policy.model === 'auto'
        ? session.defaultModel
        : (policy.model ?? session.models?.currentModelId)
    if (!model) {
      return policy.model === 'auto' || (policy.effort && policy.effort !== 'auto')
        ? {
            reason: 'invalid_value',
            detail: 'Grok has not reported the default model for this session',
          }
        : {}
    }
    const info = session.models?.availableModels.find((candidate) => candidate.modelId === model)
    if (session.models && !info)
      return { reason: 'invalid_value', detail: `Grok has not reported model ${model}` }
    const explicitEffort = policy.effort && policy.effort !== 'auto' ? policy.effort : undefined
    if (explicitEffort && info && !grokModelEfforts(info).includes(explicitEffort)) {
      return {
        reason: 'invalid_value',
        detail: `Grok model ${model} does not support effort ${explicitEffort}`,
      }
    }
    const defaultOption = info?._meta?.reasoningEfforts?.find((option) => option.default)
    const effort = explicitEffort ?? defaultOption?.value ?? defaultOption?.id
    return { model, ...(effort ? { effort } : {}) }
  }

  function deliverPrompt(
    session: DriverSession,
    input: TurnInput,
    options: SendOptions,
    deliveredAs: PromptDelivery['deliveredAs'],
  ): Promise<TurnReceipt> {
    const promptId = input.id ?? globalThis.crypto.randomUUID()
    if (session.recordedPromptIds.has(promptId)) {
      return Promise.resolve(acceptHeld(session, promptId, options, deliveredAs))
    }
    return new Promise<TurnReceipt>((resolve, reject) => {
      let answered = false
      let decide!: () => void
      const decided = new Promise<void>((done) => {
        decide = done
      })
      const delivery: PromptDelivery = {
        promptId,
        origin: options.origin,
        deliveredAs,
        onTranscriptItem: options.onTranscriptItem,
        onUnrecorded: options.onUnrecorded,
        written: false,
        acked: false,
        recorded: false,
        unrecorded: false,
        deadline: Number.POSITIVE_INFINITY,
        epoch: undefined,
        decided,
        decide,
        settle(receipt) {
          if (answered) return
          answered = true
          resolve(receipt)
        },
        fail(error) {
          if (answered) return
          answered = true
          reject(error)
        },
      }
      session.prompt = delivery
      session.busy = true
      session.interruptRequestedEpoch = undefined
      session.lastTurnFailure = undefined
      // Reserve the session before the asynchronous history read. Another
      // send or interrupt must see this pending attempt, not an idle session.
      void (async () => {
        if (host.readNativeUpdates) await syncNativeArchiveOnce(session).catch(() => undefined)
        if (session.disposed || !session.endpoint.alive()) {
          delivery.settle({ outcome: 'refused', refusal: { reason: 'not_running' } })
          delivery.decide()
          return
        }
        if (session.recordedPromptIds.has(promptId)) {
          session.prompt = undefined
          session.busy = false
          delivery.settle(acceptHeld(session, promptId, options, deliveredAs))
          delivery.decide()
          wakeIdle(session)
          return
        }
        const overrides = input.overrides?.supported ? input.overrides.value : undefined
        const configuration = modelConfiguration(session, { ...session.spec.model, ...overrides })
        if ('reason' in configuration) {
          throw new DriverRefusalError(configuration, 'Grok model configuration')
        }
        if (configuration.model) {
          const response = await session.client.call<{ _meta?: { model?: { Err?: unknown } } }>(
            GROK_ACP_METHODS.sessionSetModel,
            {
              sessionId: session.grokSessionId,
              modelId: configuration.model,
              ...(configuration.effort ? { _meta: { reasoningEffort: configuration.effort } } : {}),
            },
          )
          if (response._meta?.model?.Err !== undefined) {
            throw new Error(
              `Grok refused the model change: ${JSON.stringify(response._meta.model.Err)}`,
            )
          }
          if (session.models)
            session.models = { ...session.models, currentModelId: configuration.model }
        }
        if (session.disposed || !session.endpoint.alive()) {
          throw new DriverRefusalError({ reason: 'not_running' }, 'Grok model configuration')
        }
        // The ack can land inside this call, before it returns.
        options.onTypingStarted?.()
        delivery.written = true
        void session.client
          .call<unknown>(GROK_ACP_METHODS.sessionPrompt, {
            sessionId: session.grokSessionId,
            // Attachments ride as paths (POD-6093): see the staging capability.
            prompt: [
              { type: 'text', text: textWithAttachmentPaths(input.text, input.attachments ?? []) },
            ],
            _meta: { promptId },
          })
          .then(
            async (raw) => {
              if (delivery.epoch === undefined)
                await syncNativeArchiveOnce(session).catch(() => undefined)
              if (delivery.epoch === undefined) {
                refuseDelivery(
                  session,
                  delivery,
                  new Error('Grok replied without acknowledging or recording the prompt'),
                )
                return
              }
              return finishPrompt(session, delivery.epoch, GrokAcpPromptResultSchema.parse(raw))
            },
            async (error) => {
              if (delivery.epoch === undefined)
                await syncNativeArchiveOnce(session).catch(() => undefined)
              if (delivery.epoch !== undefined)
                return finishPrompt(session, delivery.epoch, undefined, error)
              refuseDelivery(session, delivery, error)
            },
          )
      })().catch((error) => refuseDelivery(session, delivery, error))
    })
  }

  /**
   * THE REQUEST FAILED BEFORE GROK NAMED THE PROMPT: no turn opened, and the
   * session is free again. A refusal only when the request was never written
   * (POD-4839). An error reply or a closed pipe after the write is unproven:
   * no Grok error reply is measured as recording nothing, and a model error
   * there is recorded (POD-4834), so the prompt may be in the history.
   */
  function refuseDelivery(session: DriverSession, delivery: PromptDelivery, error: unknown): void {
    if (session.prompt === delivery) {
      session.prompt = undefined
      session.busy = false
    }
    if (wasNeverSent(error)) {
      delivery.settle({
        outcome: 'refused',
        refusal: {
          reason: 'not_running',
          detail: error instanceof Error ? error.message : String(error),
        },
      })
    } else {
      delivery.fail(new DeliveryUnprovenError('grok session/prompt', error))
    }
    delivery.decide()
    wakeIdle(session)
    if (!session.disposed) void drainQueue(session)
  }

  /** The message is already in this session's history under our id: accepted
   *  without sending it again, and the turn it opens ends at once. The history
   *  entry is the proof. */
  function acceptHeld(
    session: DriverSession,
    promptId: string,
    options: SendOptions,
    deliveredAs: PromptDelivery['deliveredAs'],
  ): TurnReceipt {
    const at = iso()
    session.turnEpoch += 1
    const epoch = session.turnEpoch
    emit(
      session,
      { t: 'turn', ev: { ev: 'started', turnEpoch: epoch, origin: options.origin } },
      at,
    )
    foldState(session, { kind: 'prompt_submitted' }, at, 'live')
    emit(session, { t: 'turn', ev: { ev: 'completed', turnEpoch: epoch, verdict: 'done' } }, at)
    foldState(session, { kind: 'turn_completed' }, at, 'live')
    void drainQueue(session)
    const entry = session.recordedPromptIds.get(promptId)
    return {
      outcome: 'accepted',
      turnEpoch: epoch,
      deliveredAs,
      provenBy: 'transcript-echo',
      ...(entry !== undefined ? { transcriptItem: { id: entry } } : {}),
      harnessRef: grokPromptRef(promptId),
      at,
    }
  }

  /**
   * THE ONE CALL TO THE HOST'S PORT, AND THE ONE GUARD AROUND IT
   * (POD-2297 review, 2).
   *
   * `endSession` is the FIRST statement of `stop`/`kill`/`hibernate`, and this
   * port is not cheap: the daemon's implementation fsyncs a durable outbox, so
   * ENOSPC, EDQUOT, EIO and a reportId collision all reach here as exceptions.
   * Letting one propagate would skip `client.close()`, `endpoint.stop()` and the
   * map deletes that follow — a live `grok agent stdio` child with nobody holding it,
   * which is a worse failure than the one being reported — and inside
   * `dispose()` it would abandon every remaining session mid-loop.
   *
   * SWALLOWING IS SAFE HERE, and only because of where the log line lives: the
   * daemon's adapter writes its `warn` BEFORE it tries to make the report
   * durable, so a turn whose report cannot be persisted has still been said out
   * loud. Silence is what this issue closes; the durable correction is the part
   * that can fail, and the host owns saying so.
   *
   * CALLERS HAVE ALREADY GIVEN THE TURNS UP by the time they reach here, so
   * report-is-the-point-of-no-return holds however this returns.
   */
  function reportAbandoned(
    session: DriverSession,
    turns: readonly QueuedTurn[],
    reason: QueueDrainAbandonedReason,
  ): void {
    if (turns.length === 0) return
    try {
      host.onQueueAbandoned?.({ sessionId: session.sessionId, turns, reason })
    } catch {
      // Intentionally terminal: see above.
    }
  }

  /**
   * SAY WHAT THIS SESSION IS LOSING (POD-2297).
   *
   * `host.onQueueAbandoned` is the server family's `onDrainAbandoned`, and its
   * one rule is the terminal port's: THE REPORT IS THE POINT OF NO RETURN. So
   * the turns leave `session.queue` here, in the same statement that hands them
   * over.
   */
  function abandonQueue(session: DriverSession, reason: QueueDrainAbandonedReason): void {
    if (session.queue.length === 0) return
    const turns = session.queue.splice(0, session.queue.length)
    reportAbandoned(session, turns, reason)
  }

  /**
   * THIS SESSION CAN NO LONGER DRAIN — the one place that becomes true, so the
   * one place its queue's fate is stated. Every caller used to be a bare
   * `session.disposed = true` that discarded the queue against a caller holding
   * a `queued` receipt.
   */
  function endSession(session: DriverSession): void {
    contextFor(session).dispose()
    session.disposed = true
    abandonQueue(session, 'teardown')
    // A send Grok has not named yet is answered: nothing more will come.
    // It was written, so Grok may hold it: unproven, never refused (POD-4839).
    const delivery = session.prompt
    if (delivery && !delivery.acked) {
      if (!delivery.written)
        delivery.settle({ outcome: 'refused', refusal: { reason: 'not_running' } })
      else
        delivery.fail(
          new DeliveryUnprovenError(
            'grok session/prompt',
            'the Grok session ended before it named the prompt',
          ),
        )
      delivery.decide()
    }
    for (const held of session.receiptWatches.values()) {
      markUnrecorded(session, held, 'Grok session closed before its transcript record was seen')
    }
    /**
     * RELEASE ANYONE WAITING ON A SESSION THAT WILL NEVER ANSWER
     * (POD-2297 review, low 2).
     *
     * A `when-ready` send parks on these waiters for up to
     * WHEN_READY_TIMEOUT_MS. Ending the session without waking them left such a
     * caller blocked on a full timeout for an answer that could not come — the
     * same state-the-fate-promptly instinct this whole issue is about, one layer
     * up. Each waiter re-evaluates its own predicate, so waking them turns a
     * ten-minute hang into the immediate refusal the caller should have had.
     */
    wakeIdle(session)
    /**
     * THE HANDLE IS GONE BEFORE THE PROCESS FINISHES GOING AWAY (POD-2942).
     *
     * A park flips the server row before this driver's asynchronous `stop()`
     * has finished waiting for Grok's child. Resurrection can therefore arrive
     * during that wait. Leaving this disposed handle indexed made the daemon
     * mistake the resurrection for a duplicate live spawn instead of loading
     * the journalled native session. The old `stop()` then deleted by session id
     * after its await, which could erase the replacement handle too.
     *
     * Unregister at the synchronous disposal boundary, and only when THIS
     * session is still the indexed owner. `registerSession` also ends a
     * displaced object; the identity guard prevents that old object from ever
     * deleting the replacement installed after it.
     */
    if (sessions.get(session.sessionId) === session) {
      sessions.delete(session.sessionId)
      slots.release(session.sessionId)
    }
  }

  /**
   * REGISTER A SESSION UNDER AN ID, REPORTING WHATEVER IT DISPLACES (POD-2297).
   *
   * `sessions.set` is the OTHER way a session stops draining, and the one the
   * first round of this issue missed. Every `disposed = true` goes through
   * `endSession`, but `adopt()` does not set `disposed` at all — it builds a
   * fresh session object and puts it in the map, and when the id is already
   * there the live object is simply overwritten and garbage-collected with its
   * queue still in it.
   *
   * THAT IS A HOT PATH, NOT A CORNER. The daemon's reattach runs
   * `adoptServerDriverSession` before any live-session check and a server
   * reconnect can re-send a hundred reattaches at once, so a browser refresh
   * was enough to lose nudges parked behind a human's take-over lease — exactly
   * the loss this issue exists to end, through a door it had left open.
   *
   * THE DISPLACED OBJECT IS ENDED, NOT JUST DRAINED. `endSession` also marks it
   * disposed, which is what stops its own loops reading a session nobody can
   * reach any more. What it deliberately does NOT do is close the client or the
   * endpoint: an adopt re-binds the SAME child, and tearing down its transport
   * here would kill the process the new session is about to speak to.
   */
  function registerSession(sessionId: SessionId, session: DriverSession): void {
    const displaced = sessions.get(sessionId)
    if (displaced && displaced !== session) endSession(displaced)
    sessions.set(sessionId, session)
  }

  async function drainQueue(session: DriverSession): Promise<void> {
    if (
      session.disposed ||
      session.busy ||
      session.interactions.size > 0 ||
      session.queue.length === 0
    ) {
      return
    }
    if (session.lease?.kind === 'human-controller') return
    const queued = session.queue.shift()
    if (!queued) return
    /**
     * A TURN GROK REFUSED BEFORE NAMING IT NEVER OPENED (POD-4837), and the
     * shifted turn would simply cease to exist. That is the POD-2297 shape, and
     * it gets the POD-2297 answer. A failure after the ack is a turn failure,
     * reported by `finishPrompt`.
     */
    const receipt = await deliverPrompt(session, queued.input, queued.options, 'queue').catch(
      () => undefined,
    )
    if (!receipt || receipt.outcome === 'refused') {
      reportAbandoned(session, [queued], 'delivery-failed')
    }
  }

  function buildHandle(session: DriverSession): AgentSessionHandle {
    const refused = (reason: Refusal['reason'], detail?: string): TurnReceipt => ({
      outcome: 'refused',
      refusal: { reason, ...(detail ? { detail } : {}) },
    })

    const handle: AgentSessionHandle = {
      get context() {
        return contextFor(session).reader
      },
      get binding() {
        return session.binding
      },

      async stop() {
        endSession(session)
        session.client.close()
        await session.endpoint.stop()
        wakeIdle(session)
      },

      async hibernate() {
        if (!session.binding.resume) return { reason: 'no_resume_ref' as const }
        endSession(session)
        session.client.close()
        await session.endpoint.stop()
        wakeIdle(session)
        return { ok: true as const }
      },

      async kill() {
        endSession(session)
        session.client.close()
        await session.endpoint.kill()
        host.bindings.released(session.sessionId)
        wakeIdle(session)
      },

      async health(): Promise<SessionHealth> {
        return sessionHealth({
          alive: session.endpoint.alive(),
          resources: session.endpoint.resources(),
          ...(session.binding.process.scopeUnit
            ? { scopeUnit: session.binding.process.scopeUnit }
            : {}),
        })
      },

      async snapshot(): Promise<SessionSnapshot> {
        const context = await contextFor(session).replay()
        return {
          binding: session.binding,
          state: session.state,
          cursor: cursorFor(session),
          observerGeneration: session.observerGeneration,
          turnEpoch: session.turnEpoch,
          context,
          interactions: [...session.interactions.values()].map((ask) => ask.interaction),
          at: iso(),
        }
      },

      async export(): Promise<SessionArchive> {
        /**
         * TWO WORLDS HID BEHIND ONE `!files`, AND THEY CALL FOR OPPOSITE ANSWERS
         * (POD-2703, review 2).
         *
         * This arm used to answer `unsupported` to both, which is the
         * classification backwards on the common one. `unsupported` means never;
         * a caller that reads it stops asking. Grok writes `updates.jsonl` and
         * its siblings AS THE CONVERSATION HAPPENS, so a session that has not
         * spoken yet has no files — and answering "never" there talks a caller
         * out of the retry that would have worked. Getting this backwards is
         * worse than leaving it untyped: an untyped throw is at least not
         * trusted.
         */
        if (!host.readArchive) {
          // PERMANENT, for this machine's wiring: no reader exists, so no turn
          // and no wait will produce one. `unsupported` is the honest answer and
          // the caller is right to stop asking.
          throw new DriverRefusalError(
            { reason: 'unsupported', detail: 'this host wires no Grok session-file reader' },
            'grok-acp export',
          )
        }
        const files = await host.readArchive({
          sessionId: session.sessionId,
          grokSessionId: session.grokSessionId,
          workdir: session.spec.workdir,
        })
        if (!files || files.length === 0) {
          // NOT YET. The reader is there and the harness has written nothing to
          // read. Refused rather than answered with an empty archive, because a
          // backup that reports success carrying nothing is the failure this
          // whole refusal exists to make visible — but refused as a condition
          // that CLEARS, which is what a caller needs to know.
          throw new DriverRefusalError(
            {
              reason: 'no_archive_yet',
              detail: "Grok has not written this session's files yet",
            },
            'grok-acp export',
          )
        }
        const resume: ResumeRef = { kind: 'grok-session', value: session.grokSessionId }
        return {
          harness: 'grok',
          formatVersion: 1,
          resume,
          files,
          binding: {
            sessionId: session.sessionId,
            driver: GROK_ACP_DRIVER_ID,
            family: 'server',
            harness: 'grok',
            workdir: session.spec.workdir,
            resume,
            ...(session.binding.principal ? { principal: session.binding.principal } : {}),
          },
        }
      },

      async send(input: TurnInput, options: SendOptions): Promise<TurnReceipt> {
        if (options.signal?.aborted)
          return { outcome: 'refused', refusal: { reason: 'not_running' } }
        if (
          options.deliveryAttempt &&
          (session.busy || session.lease?.kind === 'human-controller')
        ) {
          return { outcome: 'refused', refusal: { reason: session.busy ? 'busy' : 'lease_held' } }
        }
        if (session.disposed || !session.endpoint.alive()) return refused('not_running')
        if (session.interactions.size > 0) return refused('needs_user')
        if (!input.text.trim() && !input.attachments?.length)
          return refused('unsupported', 'Grok ACP requires a text prompt')
        const deliveredAs = options.delivery === 'steer' ? 'queue' : options.delivery
        if (session.lease?.kind === 'human-controller') {
          session.queue.push({ input, options })
          return {
            outcome: 'queued',
            position: session.queue.length,
            deliveredAs: options.delivery === 'at-boundary' ? 'at-boundary' : 'queue',
            at: iso(),
          }
        }
        if (options.delivery === 'at-boundary' && session.queue.length > 0) {
          session.queue.push({ input, options })
          const position = session.queue.length
          void drainQueue(session)
          return { outcome: 'queued', position, deliveredAs, at: iso() }
        }
        if (session.busy) {
          /**
           * THE SESSION MAY HAVE ENDED WHILE THIS SEND WAS PARKED
           * (POD-2297 review, low 3). Governs the `not_running` re-check in BOTH
           * arms below, which is why it sits here rather than being said twice.
           *
           * Each arm awaits `waitForIdle`, and an adopt, a stop or a kill can
           * land inside that await. Without the re-check the send delivered
           * through a session nobody can reach any more and answered `accepted`
           * carrying the DEAD object's turnEpoch — an epoch no consumer can match
           * to anything. The entry guard cannot cover it: that ran before the
           * await.
           */
          if (options.delivery === 'interrupt') {
            await this.interrupt()
            const idle = await waitForIdle(session)
            if (session.disposed || !session.endpoint.alive()) return refused('not_running')
            if (!idle) return refused('busy', 'Grok did not confirm cancellation')
            return await deliverPrompt(session, input, options, 'interrupt')
          }
          if (options.delivery === 'when-ready') {
            const idle = await waitForIdle(session)
            // Liveness wins over the wait predicate. A teardown wakes every
            // waiter while the interrupted turn still has `busy=true`; calling
            // that a busy LIVE session hid the fact that no process remained.
            if (session.disposed || !session.endpoint.alive()) return refused('not_running')
            if (!idle) return refused('busy', 'Grok turn did not finish')
            if (session.interactions.size > 0) return refused('needs_user')
            return await deliverPrompt(session, input, options, 'when-ready')
          }
          session.queue.push({ input, options })
          return {
            outcome: 'queued',
            position: session.queue.length,
            deliveredAs: options.delivery === 'at-boundary' ? 'at-boundary' : 'queue',
            at: iso(),
          }
        }
        return await deliverPrompt(session, input, options, deliveredAs)
      },

      async stageAttachment(source) {
        if (session.disposed || !session.endpoint.alive()) return { reason: 'not_running' }
        try {
          return await host.stageAttachment({ sessionId: session.sessionId, source })
        } catch (err) {
          return { reason: 'staging_failed', detail: String(err) }
        }
      },

      async interrupt() {
        // A prompt Grok has not named yet: the stop is for the turn it opens,
        // and a prompt Grok refused left nothing to stop.
        const delivery = session.prompt
        if (delivery && !delivery.acked) await delivery.decided
        if (!session.busy || session.disposed) return
        session.interruptRequestedEpoch = session.openTurnEpoch
        for (const [id, ask] of [...session.interactions]) {
          session.client.respond(ask.requestId, { outcome: { outcome: 'cancelled' } })
          expireAsk(session, id, iso())
        }
        // ACP defines session/cancel as a notification. The pending
        // session/prompt response carrying stopReason=cancelled is the fence.
        session.client.notify(GROK_ACP_METHODS.sessionCancel, {
          sessionId: session.grokSessionId,
        })
      },

      async answer(
        interactionId: string,
        answer: unknown,
        options?: AnswerOptions,
      ): Promise<InteractionAnswerOutcome> {
        if (session.answered.has(interactionId)) {
          return { ok: false, reason: 'already-answered' }
        }
        const ask = session.interactions.get(interactionId)
        if (!ask) return { ok: false, reason: 'unknown-interaction' }
        if (
          typeof answer === 'object' &&
          answer !== null &&
          'index' in answer &&
          typeof answer.index === 'number'
        ) {
          const option = ask.request.options[answer.index]
          if (!option) {
            return {
              ok: false,
              reason: 'not-yet-supported',
              detail: 'permission option index is unavailable',
            }
          }
          try {
            session.client.respond(ask.requestId, {
              outcome: { outcome: 'selected', optionId: option.optionId },
            })
          } catch (error) {
            return { ok: false, reason: 'delivery-failed', detail: String(error) }
          }
          session.answered.add(interactionId)
          closeAsk(session, interactionId, iso(), answeredBy(options))
          return { ok: true }
        }
        const normalized: PermissionAnswer | undefined =
          asPermissionAnswer(answer) ??
          (typeof answer === 'object' && answer !== null && 'decision' in answer
            ? {
                kind: 'permission',
                decision:
                  answer.decision === 'allow' || answer.decision === 'once'
                    ? 'allow-once'
                    : answer.decision === 'always'
                      ? 'allow-always'
                      : answer.decision === 'deny' || answer.decision === 'reject'
                        ? 'deny'
                        : ('' as 'deny'),
              }
            : undefined)
        if (!normalized || !['allow-once', 'allow-always', 'deny'].includes(normalized.decision)) {
          return {
            ok: false,
            reason: 'not-yet-supported',
            detail: 'permission answer shape mismatch',
          }
        }
        const action = grokPermissionAction(ask, normalized)
        if (!action.ok) {
          return { ok: false, reason: 'not-yet-supported', detail: action.refusal.detail }
        }
        try {
          session.client.respond(ask.requestId, {
            outcome: { outcome: 'selected', optionId: action.option.optionId },
          })
        } catch (error) {
          return { ok: false, reason: 'delivery-failed', detail: String(error) }
        }
        session.answered.add(interactionId)
        closeAsk(session, interactionId, iso(), answeredBy(options))
        return { ok: true }
      },

      async interactions(): Promise<readonly PendingInteraction[]> {
        return [...session.interactions.values()].map((ask) => ask.interaction)
      },

      events(after: EventStreamStart): AsyncIterable<RuntimeEvent> {
        return createRuntimeEventStream(after, {
          log: session.log,
          wakers: session.wakers,
          currentSeq: () => session.seq,
          isDisposed: () => session.disposed,
        })
      },

      async watch(level: WatchLevel): Promise<() => void> {
        session.watchers[level] += 1
        let released = false
        return () => {
          if (released) return
          released = true
          session.watchers[level] = Math.max(0, session.watchers[level] - 1)
        }
      },

      /** The reply still being written, whole (POD-9051): the buffer is the one
       *  open item, and its flush is the record that ends it. A thought being
       *  written is sent the same way (POD-9068). */
      resendInProgress(): void {
        if (session.watchers.fine <= 0 || session.openTurnEpoch === undefined) return
        // The open thought, with or without words yet (POD-9068).
        const thought = session.thoughtBuffer
        if (thought) emitThought(session, 0, thought.text, iso(), 'live')
        const buffer = session.assistantBuffer
        if (!buffer?.text) return
        emit(
          session,
          {
            t: 'item',
            item: { kind: 'delta', itemId: buffer.id, offset: 0, textDelta: buffer.text },
          },
          iso(),
        )
      },

      async state() {
        return session.state
      },

      transcript: {
        /**
         * HISTORY FROM DISK, never from the live process.
         *
         * The `chat_history.jsonl` under `~/.grok/sessions/<cwd>/<id>/` is
         * the conversation: Grok persists the full reply after the stream
         * ends, and asking the live agent would return exactly what the file
         * holds — a disk read with an RPC and a process in front of it. So
         * this delegates to the injected Store port over that file, with the
         * workdir as `cwd` and the native session id as the resume value,
         * like the terminal, claude-sdk, headless and codex families do over
         * their own stores.
         *
         * The file does not exist until the first turn: history before it is
         * an empty page, not an error.
         */
        async history(
          range: Omit<RuntimeHistoryRange, 'direction'> & {
            direction?: RuntimeHistoryRange['direction']
          },
        ): Promise<RuntimeHistoryPage> {
          return host.readHistory(
            {
              sessionId: session.sessionId,
              agentKind: 'grok',
              cwd: session.spec.workdir,
              ...(session.binding.resume ? { resume: session.binding.resume } : {}),
            },
            range,
          )
        },
      },
      readOn(start) {
        return readOnOnce(session, {
          start,
          history: (range) => handle.transcript.history(range),
          emit: (item) =>
            emit(
              session,
              { t: 'item', item: { kind: 'complete', item } },
              item.ts ?? new Date().toISOString(),
            ),
          current: () => sessions.get(session.sessionId) === session && !session.disposed,
        })
      },

      async attach(req: AttachRequest): Promise<AttachEndpoint | Refusal> {
        if (
          req.mode === 'takeover' &&
          session.lease &&
          (session.lease.holder !== req.holder || session.lease.kind !== 'human-controller')
        ) {
          return { reason: 'lease_held', detail: `control is held by ${session.lease.holder}` }
        }
        const previousLease = session.lease
        const acquired = req.mode === 'takeover' && previousLease == null
        if (acquired) {
          session.lease = {
            holder: req.holder,
            kind: 'human-controller',
            acquiredAt: iso(),
          }
        }
        let endpoint: Awaited<ReturnType<NonNullable<typeof host.attachClient>>>
        try {
          endpoint = await host.attachClient?.({
            sessionId: session.sessionId,
            grokSessionId: session.grokSessionId,
            mode: req.mode,
          })
        } catch (err) {
          if (acquired && session.lease?.holder === req.holder) session.lease = previousLease
          throw err
        }
        if (!endpoint) {
          if (acquired && session.lease?.holder === req.holder) session.lease = previousLease
          return {
            reason: 'unsupported',
            detail: 'this machine cannot host a Grok ACP client terminal',
          }
        }
        if (req.mode === 'takeover') void startNativeArchiveSync(session)
        return {
          kind: 'client',
          placement: 'on-machine',
          stream: { id: endpoint.streamId },
          warm: { ttlMs: endpoint.warmTtlMs },
        }
      },

      lease: {
        async acquire(holder, kind) {
          if (session.lease && session.lease.holder !== holder) {
            return {
              reason: 'lease_held' as const,
              detail: `control is held by ${session.lease.holder}`,
            }
          }
          session.lease = { holder, kind, acquiredAt: iso() }
          return session.lease
        },
        async release(holder) {
          if (session.lease?.holder !== holder) return
          session.lease = null
          void drainQueue(session)
        },
        async state() {
          return session.lease
        },
      },

      /** Sticky picks apply at the next prompt boundary, including after
       *  adoption. Mode changes use Grok's immediate mode RPC. */
      async configure(request: ConfigureRequest) {
        const declared = capabilities.configure
        if (!declared.supported) {
          return { reason: 'unsupported' as const, detail: declared.reason }
        }
        if (session.disposed) return { reason: 'not_running' as const }
        const decision = decideConfigure({
          declared: declared.value,
          request,
          policy: session.spec.model,
          checks: {
            model: noWhitespaceCheck('a Grok model id'),
            effort: noWhitespaceCheck('a Grok reasoning effort'),
            permissionMode: noWhitespaceCheck('a Grok ACP mode id'),
          },
        })
        if (!('ok' in decision)) return decision
        const configuration = modelConfiguration(session, decision.policy)
        if ('reason' in configuration) return configuration
        try {
          if (request.permissionMode !== undefined) {
            await session.client.call(GROK_ACP_METHODS.sessionSetMode, {
              sessionId: session.grokSessionId,
              modeId: request.permissionMode,
            })
          }
        } catch (error) {
          return { reason: 'not_running' as const, detail: String(error) }
        }
        session.spec = { ...session.spec, model: decision.policy }
        persist(session)
        return { ok: true as const }
      },

      async usage() {
        return session.usage
      },
    }
    return withDeliveryQueue(
      handle,
      (event) => emit(session, event, iso()),
      undefined,
      () => !session.disposed,
      slots.deliveryJournal?.(session.sessionId),
      undefined,
      // A failed turn leaves the program at rest: the next row opens a new
      // turn over the protocol (POD-7624).
      true,
    )
  }

  async function initializedConnection(
    endpoint: GrokAcpEndpoint,
    sessionId: SessionId,
  ): Promise<BufferedConnection> {
    const connection = connect(endpoint, sessionId)
    const initialized = await connection.client.initialize()
    connection.models = initialized._meta?.modelState
    if (initialized.agentCapabilities?.loadSession === false) {
      throw new Error('Grok ACP initialize declined session/load')
    }
    return connection
  }

  /**
   * THE SESSION'S INITIAL MODE, FROM ITS LAUNCH TERMS (POD-6858 §4.8).
   *
   * Grok's `auto` is the `_meta.autoMode` option of `session/new` and
   * `session/load` (measured on `session/new`, 1.0.70: its classifier ran
   * `podium --version` with no ask). Every other mode is set with
   * `session/set_mode`; with no requested mode that is `default`, so a user's
   * config that defaults to auto-approve cannot silently govern a session
   * whose asks Podium routes to chat.
   */
  function autoModeMeta(endpoint: GrokAcpEndpoint): { autoMode?: true } {
    return endpoint.requestedMode === 'auto' ? { autoMode: true } : {}
  }

  async function setInitialPermissionMode(session: DriverSession): Promise<void> {
    const requested = session.endpoint.requestedMode
    if (requested === 'auto') return
    try {
      await session.client.call(GROK_ACP_METHODS.sessionSetMode, {
        sessionId: session.grokSessionId,
        modeId: requested ?? 'default',
      })
    } catch {
      // Older admitted builds may omit the optional mode switch. The ACP
      // permission request handler remains correct whenever an ask occurs.
    }
  }

  /**
   * THE SESSION'S INSTRUCTIONS AS GROK RULES (POD-5814). ACP has no instruction
   * field, but Grok reads `_meta.rules` on `session/new` into the system prompt.
   * RUN, not read (grok 1.0.46 against a fake model server): the rules land in
   * the session request's system message, while `grok --rules` on `agent stdio`
   * and `_meta.systemPrompt`/`_meta.instructions` reach nothing. `session/load`
   * sends the same field, so a reloaded session asks for its rules too.
   */
  function sessionRules(spec: EngineSessionSpec): { rules?: string } {
    const rules = instructionsText(spec)
    return rules ? { rules } : {}
  }

  /** The `_meta` of `session/new` and `session/load`: the rules and the mode. */
  function sessionMeta(
    spec: EngineSessionSpec,
    endpoint: GrokAcpEndpoint,
  ): { _meta?: { rules?: string; autoMode?: true } } {
    const meta = { ...sessionRules(spec), ...autoModeMeta(endpoint) }
    return Object.keys(meta).length > 0 ? { _meta: meta } : {}
  }

  async function createWithId(
    sessionId: SessionId,
    spec: SessionSpec,
  ): Promise<AgentSessionHandle> {
    const endpoint = await host.launch({
      sessionId,
      workdir: spec.workdir,
      harnessContext: spec.harnessContext,
      posture: spec.posture,
      grants: spec.grants,
      ...(spec.env ? { env: spec.env } : {}),
    })
    const connection = await initializedConnection(endpoint, sessionId)
    const created = GrokAcpSessionResult.parse(
      await connection.client.call(GROK_ACP_METHODS.sessionNew, {
        cwd: spec.workdir,
        mcpServers: [],
        ...sessionMeta(spec, endpoint),
      }),
    )
    const handle = attachSession({
      sessionId,
      spec,
      updatesPath: await grokAcpUpdatesPath(
        spec.harnessContext,
        spec.workdir,
        created.sessionId,
        'new',
      ),
      endpoint,
      connection,
      grokSessionId: created.sessionId,
      models: created.models,
      bindingVersion: 1,
      observerGeneration: 1,
    })
    const session = sessions.get(sessionId)
    if (session) await setInitialPermissionMode(session)
    if (spec.initialPrompt) {
      await handle.send({ text: spec.initialPrompt }, { origin: 'human', delivery: 'when-ready' })
    }
    return handle
  }

  async function loadSession(input: {
    sessionId: SessionId
    spec: EngineSessionSpec
    harnessContext: HarnessContext
    grants: PodiumGrants
    grokSessionId: string
    bindingVersion: number
    observerGeneration: number
    providerEventSeq?: number
    seq?: number
    turnEpoch?: number
  }): Promise<AgentSessionHandle> {
    const { harnessContext, grants, ...attach } = input
    const updatesPath = await grokAcpUpdatesPath(
      harnessContext,
      input.spec.workdir,
      input.grokSessionId,
      'resume',
    )
    const endpoint = await host.launch({
      sessionId: input.sessionId,
      workdir: input.spec.workdir,
      harnessContext,
      posture: sessionPostureOf(input.spec),
      grants,
      ...(input.spec.env ? { env: input.spec.env } : {}),
    })
    const connection = await initializedConnection(endpoint, input.sessionId)
    const handle = attachSession({
      ...attach,
      updatesPath,
      endpoint,
      connection,
    })
    const session = sessions.get(input.sessionId)
    if (!session) throw new Error('Grok ACP session disappeared during load')
    session.loading = true
    try {
      const loaded = parseGrokAcpLoadResult(
        await connection.client.call(GROK_ACP_METHODS.sessionLoad, {
          sessionId: input.grokSessionId,
          cwd: input.spec.workdir,
          mcpServers: [],
          ...sessionMeta(input.spec, endpoint),
        }),
        input.grokSessionId,
      )
      session.models = loaded.models ?? session.models
      await session.ingestChain
      await setInitialPermissionMode(session)
      return handle
    } catch (error) {
      /**
       * A LOAD THAT NEVER BECAME READY NEVER OWNED A LIVE SESSION (POD-2942).
       *
       * `attachSession` registers the provisional handle before `session/load`
       * so notifications emitted during the RPC can be ingested. If the RPC
       * rejects or reaches the client's timeout, leaving that provisional
       * handle indexed makes the next resurrection look like a duplicate live
       * spawn. It also lets an old teardown delete a later replacement by id.
       *
       * Cross the lifecycle boundary synchronously, before waiting for the
       * provider child to stop. The daemon cannot emit `bind` until this
       * function resolves, so a failed or timed-out load remains non-live and
       * the journal stays available for a retry.
       */
      endSession(session)
      session.client.close()
      await Promise.allSettled([session.endpoint.stop()])
      throw error
    } finally {
      session.loading = false
    }
  }

  const adoptedSpec = (workdir: string, model: ModelPolicy = {}): EngineSessionSpec => ({
    harness: 'grok',
    selection: { auth: 'subscription', platform: 'linux', available: [GROK_ACP_DRIVER_ID] },
    workdir,
    // An adopted session's posture is not journalled: it runs on the default.
    posture: DEFAULT_SESSION_POSTURE,
    model,
    instructions: { supported: false, reason: 'adopted session carries its own context' },
    mcpServers: { supported: false, reason: 'adopted session carries its own config' },
  })

  const driver: RuntimeDriver = {
    id: GROK_ACP_DRIVER_ID,
    harness: 'grok',
    family: 'server',
    capabilities: () => capabilities,
    create: (spec) => createWithId(host.mintSessionId(), spec),
    resume: (ref, spec) =>
      loadSession({
        sessionId: host.mintSessionId(),
        spec,
        harnessContext: spec.harnessContext,
        grants: spec.grants,
        grokSessionId: ref.value,
        bindingVersion: 1,
        observerGeneration: 1,
      }),
    async adopt(binding) {
      const entry = host.bindings.recorded(binding.sessionId)
      if (!entry) {
        throw new Error(
          `grok-acp cannot adopt ${binding.sessionId}: no binding journal entry to resume from`,
        )
      }
      if (entry.process.key !== binding.process.key) {
        throw new Error(
          `grok-acp cannot adopt ${binding.sessionId}: journal names process ${entry.process.key}, binding names ${binding.process.key}`,
        )
      }
      const handle = await loadSession({
        sessionId: binding.sessionId,
        spec: adoptedSpec(entry.workdir, entry.modelPolicy),
        harnessContext: await host.harnessContextFor(binding.sessionId),
        grants: await host.podiumGrantsFor(binding.sessionId),
        grokSessionId: entry.grokSessionId,
        bindingVersion: binding.bindingVersion + 1,
        observerGeneration: binding.bindingVersion + 1,
        providerEventSeq: entry.providerEventSeq,
        seq: entry.seq,
        turnEpoch: entry.turnEpoch,
      })
      const session = sessions.get(binding.sessionId)
      if (session) {
        emit(
          session,
          { t: 'process', ev: { ev: 'adopted', bindingVersion: session.binding.bindingVersion } },
          iso(),
        )
      }
      return handle
    },
  }

  return {
    driver,
    createWithId,
    handleFor: (sessionId) => slots.get(sessionId),
    transcriptPathOf: (sessionId) => sessions.get(sessionId)?.updatesPath,
    has: (sessionId) => slots.get(sessionId) !== undefined,
    bindings: () => slots.handles().map((handle) => handle.binding),
    reportOomKill: (sessionId, scopeUnit) => {
      const session = sessions.get(sessionId)
      if (!session) return
      emit(
        session,
        { t: 'process', ev: { ev: 'oomKilled', ...(scopeUnit ? { scopeUnit } : {}) } },
        iso(),
      )
    },
    forget(sessionId) {
      const session = sessions.get(sessionId)
      if (!session) return
      endSession(session)
      wakeIdle(session)
    },
    dispose() {
      for (const session of sessions.values()) {
        endSession(session)
        session.client.close()
        wakeIdle(session)
      }
      sessions.clear()
      for (const handle of slots.handles()) slots.release(handle.binding.sessionId, handle)
    },
  }
}
