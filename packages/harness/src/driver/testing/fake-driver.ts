import { pageHistory } from '../history'

/**
 * THE IN-MEMORY REFERENCE DRIVER (POD-1761 W1).
 *
 * ---------------------------------------------------------------------------
 * WHAT IT IS FOR, AND WHAT IT IS NOT
 * ---------------------------------------------------------------------------
 *
 * The conformance corpus is worthless if the first thing it ever runs against is
 * a real driver: a red suite would be ambiguous between "the driver is wrong" and
 * "the suite is wrong". So the corpus runs green against THIS first — an honest,
 * complete, in-memory implementation of the contract with no process, no socket
 * and no harness behind it.
 *
 * It is NOT a mock. Mocks assert on calls; this one implements SEMANTICS —
 * turn epochs advance, cursors are monotonic, fences are absorbing, leases
 * exclude, interactions are idempotent, and a "supervisor restart" genuinely
 * loses the handle while the binding survives. When W3 and W5 run the same
 * corpus, any disagreement is about their driver, not about what the corpus
 * means.
 *
 * TWO PERSONALITIES, because one is not enough to test the permitted-failures
 * table: {@link createFakeServerDriver} declares the strong guarantees a server
 * family must meet, and {@link createFakeTerminalDriver} declares the weaknesses
 * the terminal family is allowed to have (unverified sends, at-least-once
 * classifier interactions, no native steer). A corpus that only ever saw the
 * strong one would prove nothing about the hardest driver.
 */

import type { AgentRuntimeState, ResumeRef, SessionId, TranscriptItem } from '@podium/model'
import type { ProviderCursor } from '@podium/protocol'
import { supported, unsupported } from '../../manifest.js'
import { decideConfigure, noWhitespaceCheck } from '../configure.js'
import type { ContextObservation } from '../context.js'
import {
  CONTEXT_MAX_ROWS,
  ContextDetailResult,
  ContextObservationSchema,
  ContextSummary,
  invalidateContextSummary,
  sameContextSample,
} from '../context.js'
import { DriverRefusalError } from '../errors.js'
import { createRuntimeEventStream } from '../events.js'
import type {
  AgentSessionHandle,
  AttachEndpoint,
  AttachmentStageResult,
  AttachRequest,
  CausalEnvelope,
  ConfigureRequest,
  DriverCapabilities,
  DriverFamily,
  DriverId,
  EventStreamStart,
  FailureDisposition,
  InteractionAnswerOutcome,
  InteractionKind,
  InteractionSource,
  ModelPolicy,
  PendingInteraction,
  ProcessEvent,
  Refusal,
  ResumeRefTiming,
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
  TurnEvent,
  TurnFailureReason,
  TurnInput,
  TurnReceipt,
  UsageSnapshot,
  WatchLevel,
} from '../host.js'
import { InProgressText } from '../in-progress-text.js'

// ---------------------------------------------------------------------------
// The surviving-process registry — what makes `adopt()` testable
// ---------------------------------------------------------------------------

/**
 * Sessions that "survive" a supervisor restart, keyed by process identity.
 *
 * This is the fake's stand-in for podium-host masters and harness server processes:
 * dropping a driver instance drops the HANDLES, exactly as a daemon restart
 * does, while the entries here stay put so `adopt()` has something real to find.
 * Without it, a restart test would be adopting an object it never let go of.
 */
const SURVIVORS = new Map<string, SessionCore>()

/**
 * THE HARNESS'S OWN CONVERSATION STORE, KEYED BY RESUME REF (POD-2703, review 1).
 *
 * ---------------------------------------------------------------------------
 * THE FAKE MODELLED THE DEFECT IT IS SUPPOSED TO BE THE REFERENCE AGAINST
 * ---------------------------------------------------------------------------
 *
 * `resume()` built a fresh `newCore` with the requested ref and transferred
 * NOTHING — no items, no log, no state. The returned handle reported the right
 * ref, answered `health()`, took a turn and streamed events, and its
 * conversation was empty. That is precisely the failure the corpus exists to
 * catch, shipped in the corpus's own reference driver, and it went unseen
 * because every resume assertion watched the REF rather than the payload.
 *
 * WHY IT IS SEPARATE FROM {@link SURVIVORS}, and the distinction is the whole
 * adopt/resume split. `SURVIVORS` holds live PROCESSES: a supervisor restart
 * drops the handles and the entries stay, so `adopt()` has something to rebind.
 * This holds the CONVERSATION, which outlives the process entirely — it is the
 * Codex rollout file on disk, opencode's sqlite rows, the Claude project JSONL.
 * `kill()` empties a survivor and must not touch a transcript; that is the
 * difference between a crashed session and a deleted one.
 */
const CONVERSATIONS = new Map<string, TranscriptItem[]>()

/** Clears the survivor registry and the conversation store. Test-support only:
 *  a suite that leaks a survivor into the next case gets a passing adopt it did
 *  not earn, and one that leaks a conversation gets a passing resume. */
export function resetFakeRuntime(): void {
  SURVIVORS.clear()
  CONVERSATIONS.clear()
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface FakeDriverOptions {
  id?: DriverId
  family?: DriverFamily
  harness?: string
  /** Deliveries this fake implements NATIVELY. Anything else degrades and the
   *  receipt reports it. */
  nativeDeliveries?: readonly TurnDelivery[]
  /** TERMINAL FAMILY ONLY — the suite asserts a server/embedded fake never sets
   *  this, because claiming a weakness you do not have is as dishonest as hiding
   *  one you do. */
  mayReturnUnverified?: boolean
  interactionSource?: InteractionSource
  /** `true` for classifier-sourced asks: identity is best-effort and
   *  asked→answered is at-least-once. */
  atLeastOnceInteractions?: boolean
  /** Server-family fakes hold a per-session secret; connecting without it must
   *  be refused (spec §6). */
  requiresConnectSecret?: boolean
  /**
   * DELIBERATELY DISHONEST — the impostor the anti-substitution property exists
   * to catch, kept in the tree rather than rebuilt by hand.
   *
   * Both modes report `deliveredAs: 'steer'` with the OPEN turn's epoch and put
   * the words on the QUEUE. Every receipt field is well-formed; the only thing
   * wrong is that nothing reached the agent.
   *
   *   `queues-silently`  — the plain substitution: the words are parked and the
   *                        delivery count does not move, so the receipt-time
   *                        reading catches it.
   *   `queues-and-counts` — the reviewer's round-2 construction, and the reason
   *                        the after-fence reading exists: it ALSO increments,
   *                        which satisfies every receipt-time reading. The count
   *                        moved at the wrong MOMENT rather than by the wrong
   *                        amount, and only fencing the turn separates the two.
   *
   * POD-2085's first round watched the first of these fail once and threw the
   * patch away, which left the property's own teeth living in a commit message
   * (review round 1, finding 3) — a check nothing in the tree would notice
   * weakening.
   */
  steerImpostor?: 'queues-silently' | 'queues-and-counts'
  /**
   * DELIBERATELY DISHONEST — the POD-2059 defect, kept so the corpus's attach
   * assertions can be shown to bite.
   *
   * `'displaces'` takes the control lease on every take-over, so a second
   * attacher silently displaces the first: exactly what opencode's driver did
   * before POD-2059 found it. `'refuses-after-taking'` is the ordering half of
   * the same bug — it refuses for want of a terminal host, but only after it has
   * already taken the lease, which is what left an orphaned TUI attached to a
   * session it had just been refused control of.
   *
   * Both matter because the corpus's two refusal assertions were DORMANT on
   * every landed target when they were written (every fixture hosted a client),
   * so without these they were the two checks nobody could ever watch fail
   * (POD-2085 review round 2, finding 2). Each server fixture has since grown a
   * host that refuses, so the assertions now bite real drivers too; these stay
   * because a driver built to FAIL them is still the only thing that shows the
   * assertions themselves have not been weakened.
   */
  attachLease?: 'honest' | 'displaces' | 'refuses-after-taking'
  /**
   * WHEN — OR WHETHER — THIS FAKE'S HARNESS MINTS A RESUME REF (POD-2703).
   *
   * `'spawn'` is the default and what every bundled fake used to be, which left
   * the corpus's whole refuse-not-degrade arm for `resume()` unreachable: with
   * every target able to resume, "a driver that CANNOT resume must reject rather
   * than start a fresh conversation" was asserted in a branch no driver entered.
   * A suite of only positive assertions cannot tell `implemented` from `quietly
   * does nothing`, and neither can a refusal nobody ever provokes.
   *
   * `'never'` is a CLI with no resume at all. Such a driver must also decline
   * the ARCHIVE — `SessionArchive.resume` is not optional, so there is nothing
   * honest to put in it — and the corpus asserts that pair.
   */
  resumeRefTiming?: ResumeRefTiming
  /**
   * WHETHER THIS FAKE'S HARNESS CAN BE ASKED WHAT IS IN THE CONVERSATION
   * (POD-2703, review 2).
   *
   * `false` is a harness that streams its turns and keeps no readable history —
   * a real shape, and the shape that turned out to be an OFF SWITCH. The
   * corpus's "resume brings the conversation back" property read this
   * declaration and returned early when it was false, so a driver could exempt
   * itself from the only assertion that separates a revived session from a fresh
   * one by describing itself, and the suite stayed green with resume broken.
   *
   * The property now makes the declaration earn it: history must actually
   * REFUSE, and the conversation must still be provable through the archive.
   * This option is what runs that arm — without a target that declares `false`,
   * the repair is itself an untested branch, which is the shape of the bug it
   * repairs.
   */
  transcriptHistory?: boolean
}

/**
 * The out-of-band control surface the corpus needs. Some states have no contract
 * verb that reaches them — a provider cannot be made to fail a turn from the
 * outside, and a process cannot be made to OOM — so a driver under test supplies
 * them here. Real drivers implement this against their own harness (W3 drives a
 * genuine permission prompt; W5 posts a real `permission.updated`).
 */
export interface FakeControl {
  /** Publish normalized synthetic telemetry, with no harness-specific consumer. */
  contextObservation(
    sessionId: SessionId,
    summary: ContextSummary,
    detail?: ContextDetailResult,
  ): void
  invalidateContext(
    sessionId: SessionId,
    cause: import('@podium/model').ContextInvalidationCause,
  ): void
  /** Open a blocking ask, as a provider would. `spec` is the kind paired with
   *  its OWN payload (POD-2020 made that pairing typed); pass a bare kind and
   *  the fake fills in {@link defaultAskFor}'s minimal payload for it. */
  askInteraction(sessionId: SessionId, spec: InteractionKind | InteractionAskSpec): string
  /** Re-ask the SAME logical interaction with a fresh id — the duplicate a
   *  re-rendered menu mints. Only meaningful when `atLeastOnceInteractions`. */
  reaskInteraction(sessionId: SessionId, id: string): string
  /** Make the provider fail the open turn. */
  failTurn(sessionId: SessionId, reason: InducibleFailure): void
  /** Confirm the open turn as finished — the provider confirmation that turns a
   *  requested fence into an emitted one. */
  completeTurn(sessionId: SessionId): void
  /** Emit a process event. */
  processEvent(sessionId: SessionId, ev: ProcessEvent): void
  /** The next `send` cannot prove acceptance inside its window. Refused unless
   *  the driver declared `mayReturnUnverified`. */
  failNextVerification(sessionId: SessionId): void
  /** How many times this session's text has reached the agent — see
   *  `ConformanceControl.textDeliveries` for the four counting rules. */
  textDeliveries(sessionId: SessionId): number
  /** The headless per-turn policy the last delivery carried (POD-4386). */
  lastHeadless(sessionId: SessionId):
    | {
        posture?: TurnInput['posture']
        legacyTerms?: TurnInput['legacyTerms']
        toolPolicy?: 'none'
        mcpConfig?: string
        resumeValue?: string
        sessionUuid?: string
        accountId?: string
        requestDigest?: string
        contextPrompt?: string
        systemPrompt?: string
        timeoutMs?: number
        overrides?: TurnInput['overrides']
      }
    | undefined
  /** The model policy one to ask for, a second to move to, and what the last
   *  delivery actually went out on — see `ConformanceControl.model`. */
  model: {
    policy(): ModelPolicy
    alternate(): ModelPolicy
    requested(sessionId: SessionId): ModelPolicy | undefined
  }
  /** Simulate a supervisor restart: every handle is dropped, the survivor
   *  registry is not. */
  restartSupervisor(): void
  /** Server family only: attempt a connection without the per-session secret.
   *  Must refuse. */
  connectWithoutSecret(sessionId: SessionId): { refused: true } | { refused: false }
  /** Append a transcript item, as a harness writing its native store would. */
  emitItem(sessionId: SessionId, item: TranscriptItem): void
  /** Stream one assistant reply as fragments, then land it whole — the provider
   *  behaviour a fine watcher exists to see. See
   *  `ConformanceControl.streamAssistantText`. */
  streamAssistantText(sessionId: SessionId, chunks: readonly string[]): void
  /** Stream fragments into one assistant item that stays open; a second call
   *  continues it. See `ConformanceControl.streamOpenAssistantText`. */
  streamOpenAssistantText(sessionId: SessionId, chunks: readonly string[]): void
}

export interface FakeDriver extends RuntimeDriver {
  readonly control: FakeControl
}

// ---------------------------------------------------------------------------
// Session core — the state a "surviving process" owns
// ---------------------------------------------------------------------------

interface LoggedEvent {
  seq: number
  event: RuntimeEvent
}

interface SessionCore {
  sessionId: SessionId
  spec: SessionSpec
  binding: SessionBinding
  /** Monotonic, never reset — this is what makes a cursor comparable across an
   *  adopt. Resetting it on restart is the classic way to replay a stream as if
   *  it were new. */
  seq: number
  turnEpoch: number
  /** Open turn, or null. A turn epoch is closed by a terminal event and never
   *  reopens — fences are absorbing. */
  turnOpen: boolean
  /** Epochs that reached a terminal event. Re-closing one is a no-op, which is
   *  what "absorbing" means operationally. */
  fenced: Set<number>
  observerGeneration: number
  state: AgentRuntimeState
  log: LoggedEvent[]
  /** Live consumers, woken when the log grows. */
  wakers: Set<() => void>
  interactions: Map<string, PendingInteraction>
  answered: Set<string>
  expired: Set<string>
  /** The PARKED WORDS, in order — not a list of timestamps. What a drain hands
   *  the agent has to be the caller's own text, or the store `export()` reads
   *  records a turn that never had a body. */
  queue: string[]
  lease: SessionLease | null
  items: TranscriptItem[]
  alive: boolean
  oomEvents: number
  failNextVerification: boolean
  /** Times the caller's text reached the agent, counted so the corpus can prove
   *  directly that an unprovable send is not re-delivered — and that a queued
   *  one is not delivered until it drains. */
  textDeliveries: number
  /** The policy the LAST delivery went out on — the fake's stand-in for reading
   *  a request off a real harness. See `recordDelivery`. */
  requestedModel: ModelPolicy | undefined
  /** The headless per-turn policy the LAST delivery carried (POD-4386). */
  lastHeadless:
    | {
        posture?: TurnInput['posture']
        legacyTerms?: TurnInput['legacyTerms']
        toolPolicy?: 'none'
        mcpConfig?: string
        resumeValue?: string
        sessionUuid?: string
        accountId?: string
        requestDigest?: string
        contextPrompt?: string
        systemPrompt?: string
        timeoutMs?: number
        overrides?: TurnInput['overrides']
      }
    | undefined
  /** Only ever read by `connectWithoutSecret`. Never in argv, never logged —
   *  the fake keeps the discipline the real one must (spec §6). */
  connectSecret: string | null
  watchers: Map<WatchLevel, number>
  /** The open turn's text still being written (POD-9051). */
  inProgress: InProgressText
  usage: UsageSnapshot
  context: ContextObservation | undefined
  contextDetail: ContextDetailResult | undefined
  interruptRequested: boolean
  /** Bumped on every simulated supervisor restart. A handle minted before the
   *  bump is stale and refuses — see `restartSupervisor`. */
  handleGeneration: number
  nextId: number
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Deterministic clock. `Date.now()` in a conformance fake makes a timing-
 *  sensitive assertion flaky for reasons that have nothing to do with the
 *  contract, so time advances one tick per stamped event. */
let clockTick = 0
const stamp = (): string => new Date(Date.UTC(2026, 0, 1) + clockTick++ * 1000).toISOString()

const cursorAt = (core: SessionCore, seq: number): ProviderCursor => ({
  segmentId: core.binding.process.key,
  components: { seq },
})

/** The failure reasons the fake can be driven into. `interrupted` is absent on
 *  purpose: it is produced by `interrupt()` + provider confirmation, not induced. */
export type InducibleFailure = Exclude<TurnFailureReason, 'interrupted'>

export function dispositionFor(reason: InducibleFailure): FailureDisposition {
  switch (reason) {
    case 'rate-limit':
    case 'timeout':
      return 'retryable'
    // ONE ROUTING RULE: `needs-human` failures materialize as PendingInteractions
    // — auth-expired becomes a `login` ask, context-overflow a `recovery` one.
    // That is what keeps a failed session enumerable instead of stuck.
    case 'auth-expired':
    case 'context-overflow':
      return 'needs-human'
    case 'provider-error':
      return 'fatal'
  }
}

const INTERACTION_FOR_FAILURE: Partial<Record<InducibleFailure, InteractionKind>> = {
  'auth-expired': 'login',
  'context-overflow': 'recovery',
}

/** A kind paired with the payload THAT kind takes — the ask half of
 *  {@link PendingInteraction}, without the identity the driver mints.
 *
 *  Distributive on purpose: a plain `Pick<PendingInteraction, 'kind'|'payload'>`
 *  collapses the union into `{kind: InteractionKind; payload: AnyPayload}`,
 *  which would let a `login` kind carry a `question` payload — exactly the
 *  pairing the discriminated union exists to make unrepresentable. */
type AskSpecOf<T> = T extends { kind: infer K; payload: infer P }
  ? { readonly kind: K; readonly payload: P }
  : never
export type InteractionAskSpec = AskSpecOf<PendingInteraction>

/**
 * The smallest VALID payload for each kind.
 *
 * Exists because the corpus mostly cares that an ask opened and closed, not what
 * it said — but "not what it said" stopped being expressible as `{}` when
 * POD-2020 typed the payloads, and that is the point: a test that wants a
 * specific shape now has to name it. These are minimal and deliberately boring,
 * so a corpus case asserting on payload content is obviously doing so on
 * purpose.
 */
/** The `recovery` ask a context-overflow raises, as distinct from the
 *  cache-miss one {@link defaultAskFor} mints. */
const askPayloadForOverflow = () =>
  ({
    v: 1,
    reason: 'context-overflow',
    prompt: 'The context window overflowed. How should this session continue?',
    offered: ['full-resume', 'summary-resume', 'fresh-session', 'abandon'],
  }) as const

export function defaultAskFor(kind: InteractionKind): InteractionAskSpec {
  switch (kind) {
    case 'permission':
      return { kind, payload: { v: 1, toolName: 'Bash', canAlwaysAllow: false } }
    case 'question':
      return {
        kind,
        payload: {
          v: 1,
          questions: [
            {
              question: 'Which way?',
              multiSelect: false,
              previewLayout: false,
              options: [{ label: 'Left' }, { label: 'Right' }],
            },
          ],
        },
      }
    case 'plan-approval':
      return { kind, payload: { v: 1, plan: 'Do the thing.', autoAcceptOffered: false } }
    case 'elicitation':
      return {
        kind,
        payload: { v: 1, message: 'Fill this in.', requestedSchema: { type: 'object' } },
      }
    case 'login':
      return { kind, payload: { v: 1, provider: 'fake', reason: 'auth-expired' } }
    case 'recovery':
      return {
        kind,
        payload: { v: 1, reason: 'cache-miss', prompt: 'Resume?', offered: ['full-resume'] },
      }
  }
}

// ---------------------------------------------------------------------------
// The driver
// ---------------------------------------------------------------------------

export function createFakeDriver(options: FakeDriverOptions = {}): FakeDriver {
  const family: DriverFamily = options.family ?? 'server'
  const id: DriverId = options.id ?? 'fake'
  const harness = options.harness ?? 'fake-harness'
  const nativeDeliveries = options.nativeDeliveries ?? ['when-ready', 'queue', 'interrupt', 'steer']
  const mayReturnUnverified = options.mayReturnUnverified ?? false
  const interactionSource: InteractionSource = options.interactionSource ?? 'protocol'
  const atLeastOnce = options.atLeastOnceInteractions ?? false
  const requiresConnectSecret = options.requiresConnectSecret ?? family === 'server'
  const steerImpostor = options.steerImpostor
  const attachLease = options.attachLease ?? 'honest'
  const resumeRefTiming: ResumeRefTiming = options.resumeRefTiming ?? 'spawn'
  const resumable = resumeRefTiming !== 'never'
  const transcriptHistory = options.transcriptHistory ?? true

  const capabilities = (): DriverCapabilities => ({
    send: {
      readiness:
        family === 'terminal'
          ? { kind: 'terminal-composer', composer: 'on-bind' }
          : { kind: 'driver-managed' },
      native: nativeDeliveries,
      proof: family === 'terminal' ? ['hook', 'transcript-echo'] : ['protocol-ack'],
      mayReturnUnverified,
      verificationWindowMs: mayReturnUnverified ? 1600 : undefined,
    },
    interrupt: { fenceOnProviderConfirmation: true },
    interactions: supported({
      kinds: ['permission', 'question', 'plan-approval', 'elicitation', 'login', 'recovery'],
      source: interactionSource,
      answerable: family === 'terminal' ? 'keystroke-emulated' : 'structured',
      atLeastOnce,
    }),
    observation: {
      watchLevels: ['coarse', 'fine'],
      cursorMaterial: 'in-memory-seq',
    },
    transcript: transcriptHistory
      ? supported({ history: true })
      : unsupported('this harness streams its turns and keeps no readable history'),
    staging: supported({ kinds: ['image', 'file'], promptForm: 'file-part' }),
    attach: supported({ kinds: family === 'terminal' ? ['engine'] : ['client'] }),
    lease: supported({ humanTakeover: true }),
    snapshot: supported({}),
    archive: resumable
      ? supported({ formatVersion: 1, byteFaithful: true })
      : unsupported(
          'this harness mints no resume ref, so an archive could not name a conversation',
        ),
    resumeRefTiming,
    placement: 'dedicated',
    instrumentation: 'none',
    /**
     * `permissionMode` USED TO BE DECLARED HERE AND IS GONE (POD-3081).
     *
     * `SessionSpec` has no permission-mode field, so the fake had nowhere to put
     * one — it accepted the field, wrote nothing, and answered `{ok:true}`. That
     * is the exact "declared, accepted, changed nothing" shape the new
     * conformance block was written to catch, sitting in the reference driver
     * the block is run against. Removing it also gives the corpus an undeclared
     * field to probe on this target, which is why the fake now EXERCISES the
     * refusal property instead of skipping it.
     */
    configure: supported({ fields: ['model', 'effort'], effective: 'next-turn' }),
    usage: supported({ perTurn: true }),
    context: supported({ summary: 'passive-and-explicit', detail: 'on-demand' }),
    openUrl: supported({ intents: ['login', 'link'] }),
    title: supported({ source: 'synthetic' }),
    accentColor: supported(true),
  })

  // -- event plumbing -------------------------------------------------------

  function push(
    core: SessionCore,
    event: RuntimeEventBody,
    provenance: CausalEnvelope['provenance'] = 'live',
  ): void {
    core.seq += 1
    core.log.push({
      seq: core.seq,
      event: {
        ...event,
        at: stamp(),
        provenance,
        cursor: cursorAt(core, core.seq),
        observerGeneration: core.observerGeneration,
        turnEpoch: core.turnEpoch,
      },
    })
    if (event.t === 'item' && event.item.kind === 'complete')
      core.inProgress.finish(event.item.item.id)
    else if (event.t === 'turn') core.inProgress.clear()
    for (const wake of [...core.wakers]) wake()
  }

  function openTurn(core: SessionCore, origin: SendOptions['origin']): number {
    core.turnEpoch += 1
    core.turnOpen = true
    core.state = { ...core.state, phase: 'working', since: stamp() }
    push(core, { t: 'turn', ev: { ev: 'started', turnEpoch: core.turnEpoch, origin } })
    return core.turnEpoch
  }

  /**
   * ONE DELIVERY OF THE CALLER'S WORDS, RECORDED WHERE IT HAPPENS (POD-2703).
   *
   * `core.textDeliveries += 1` used to stand alone at each of these four points.
   * That left the fake declaring `archive: byteFaithful: true` over a store that
   * NOTHING the driver itself did ever wrote to — `core.items` grew only when a
   * test reached past the contract and called `control.emitItem`. So `export()`
   * shipped a zero-byte file for every conversation the fake had actually had,
   * and `transcript.history()` answered `[]` after a turn it had accepted.
   *
   * A harness writes the user's turn to its native store; that is the whole
   * reason a resume ref points at anything. The fake now does too, at exactly
   * the moments its own delivery counter moves — so the count and the store can
   * never disagree, and the archive properties in the corpus measure a
   * conversation rather than an empty file.
   *
   * DELIBERATELY NOT AN EVENT. What the PROVIDER announces stays under the
   * control surface (`emitItem`), where every other provider act in this fake
   * lives. This is the one part of the store the driver itself authors.
   */
  function recordDelivery(core: SessionCore, text: string, input?: TurnInput): void {
    core.textDeliveries += 1
    /**
     * WHAT MODEL THIS DELIVERY WENT OUT ON, resolved the same way the three
     * headless drivers resolve it: a per-turn override wins for this turn, and
     * the session's sticky policy is the fallback.
     *
     * Recorded HERE rather than at `send()` for the reason the counter beside it
     * is: a queued turn's model is whatever the policy says AT THE DRAIN, not
     * what it said when the words were accepted. A configure between the two is
     * a real sequence and this is the moment that decides which model it lands
     * on.
     */
    const overrides = input?.overrides?.supported ? input.overrides.value : undefined
    core.requestedModel = {
      ...core.spec.model,
      ...(overrides?.model !== undefined ? { model: overrides.model } : {}),
      ...(overrides?.effort !== undefined ? { effort: overrides.effort } : {}),
    }
    const item: TranscriptItem = {
      id: `item-${core.sessionId}-${core.nextId++}`,
      role: 'user',
      text,
      ts: stamp(),
    }
    core.items.push(item)
    // AND INTO THE STORE THE REF NAMES, which is what survives the process. A
    // harness writes its transcript file as the turn happens, not at shutdown —
    // so a session killed mid-conversation is still resumable, which is the
    // whole scenario `resume()` exists for.
    writeThrough(core, item)
  }

  /** Mirror one item into the ref-keyed store, where a later `resume()` finds
   *  it. A session with no ref yet has nowhere to write, and correctly loses
   *  nothing: it was not resumable in the first place. */
  function writeThrough(core: SessionCore, item: TranscriptItem): void {
    const ref = core.binding.resume
    if (!ref) return
    const stored = CONVERSATIONS.get(ref.value) ?? []
    stored.push(item)
    CONVERSATIONS.set(ref.value, stored)
  }

  function closeTurn(core: SessionCore, ev: TurnEvent): void {
    // ABSORBING: a second terminal event for an epoch already fenced changes
    // nothing. This is the invariant that stops a late provider message from
    // reopening a turn the observer already closed.
    if (core.fenced.has(ev.turnEpoch)) return
    core.fenced.add(ev.turnEpoch)
    core.turnOpen = false
    push(core, { t: 'turn', ev })
    core.state = {
      ...core.state,
      phase: ev.ev === 'failed' ? 'errored' : 'idle',
      since: stamp(),
    }
    push(core, {
      t: 'state',
      change:
        ev.ev === 'failed'
          ? {
              kind: 'turn_failed',
              errorClass: ev.reason,
              retryable: ev.disposition === 'retryable',
            }
          : { kind: 'turn_completed' },
    })
    // Drain one queued send into the next turn, so `queued` is a real promise
    // rather than a receipt shape nothing honours.
    if (core.queue.length > 0) {
      const drained = core.queue.shift() ?? ''
      // Rule 3, the other end of it: THIS is where a queued turn's words reach
      // the agent. Counting at `send()` instead made "the queue drained" true
      // before the drain, which is the defect that let a queue that silently
      // dropped its words pass the whole corpus (POD-2085 review, finding 1).
      recordDelivery(core, drained)
      openTurn(core, 'system')
    }
  }

  function ask(core: SessionCore, spec: InteractionAskSpec, source: InteractionSource): string {
    const interactionId = `int-${core.sessionId}-${core.nextId++}`
    const interaction: PendingInteraction = {
      ...spec,
      id: interactionId,
      sessionId: core.sessionId,
      askedAt: stamp(),
      source,
      answerable: family === 'terminal' ? 'keystroke-emulated' : 'structured',
    }
    core.interactions.set(interactionId, interaction)
    core.state = { ...core.state, phase: 'needs_user', since: stamp() }
    push(core, { t: 'interaction', ev: { ev: 'asked', interaction } })
    return interactionId
  }

  // -- handle ---------------------------------------------------------------

  function makeHandle(core: SessionCore): AgentSessionHandle {
    const refuse = (reason: Refusal['reason'], detail?: string): Refusal => ({ reason, detail })
    // The generation this handle was minted at. A supervisor restart invalidates
    // it, so holding a stale handle across one is an error the fake REPORTS
    // rather than tolerates.
    const mintedAt = core.handleGeneration
    const assertLive = (): void => {
      if (core.handleGeneration !== mintedAt) {
        throw new Error(
          'fake: this handle was minted before a supervisor restart — adopt() the binding to get a live one',
        )
      }
    }

    const handle: AgentSessionHandle = {
      get binding() {
        return core.binding
      },

      // ---- lifecycle ----
      async stop() {
        core.alive = false
        push(core, {
          t: 'process',
          ev: { ev: 'exited', code: 0, signal: null, classification: 'clean' },
        })
        SURVIVORS.delete(core.binding.process.key)
      },

      async hibernate() {
        // REFUSES WITHOUT A RESUME REF. Hibernating a session we cannot bring
        // back is data loss wearing a lifecycle verb's name.
        if (!core.binding.resume) return refuse('no_resume_ref')
        core.alive = false
        return { ok: true as const }
      },

      async kill() {
        core.alive = false
        push(core, {
          t: 'process',
          ev: { ev: 'exited', code: null, signal: 'SIGKILL', classification: 'killed' },
        })
        SURVIVORS.delete(core.binding.process.key)
      },

      async health(): Promise<SessionHealth> {
        return {
          alive: core.alive,
          memoryBytes: 64 * 1024 * 1024,
          scopeUnit: core.binding.process.scopeUnit,
          oomEvents: core.oomEvents,
        }
      },

      // ---- identity ----
      async snapshot(): Promise<SessionSnapshot> {
        assertLive()
        return {
          binding: core.binding,
          state: core.state,
          cursor: cursorAt(core, core.seq),
          observerGeneration: core.observerGeneration,
          turnEpoch: core.turnEpoch,
          interactions: [...core.interactions.values()],
          context: core.context,
          at: stamp(),
        }
      },

      async export(): Promise<SessionArchive> {
        /**
         * THE DECLARATION IS CHECKED FIRST, and the order is the answer rather
         * than a formality. "This harness has no archive" is PERMANENT and
         * "no ref yet" is NOT YET; a caller retries one and never the other. A
         * driver that reports the temporary reason for a permanent gap sends an
         * archive scheduler round a loop it can never leave.
         */
        if (!capabilities().archive.supported) {
          const declared = capabilities().archive
          throw new DriverRefusalError(
            {
              reason: 'unsupported',
              ...(declared.supported ? {} : { detail: declared.reason }),
            },
            `${id} export`,
          )
        }
        if (!core.binding.resume) {
          // TYPED, not a bare throw: `export()` has no refusal arm in its return
          // type, so this class IS the refusal channel. A caller must be able to
          // tell "this session cannot be archived yet" from "the driver broke".
          throw new DriverRefusalError({ reason: 'no_resume_ref' }, `${id} export`)
        }
        return {
          harness,
          formatVersion: 1,
          resume: core.binding.resume,
          files: [
            {
              path: `${core.sessionId}.jsonl`,
              bytes: new TextEncoder().encode(
                core.items.map((item) => JSON.stringify(item)).join('\n'),
              ),
            },
          ],
          binding: {
            sessionId: core.binding.sessionId,
            driver: core.binding.driver,
            family: core.binding.family,
            harness: core.binding.harness,
            workdir: core.binding.workdir,
            resume: core.binding.resume,
            principal: core.binding.principal,
          },
        }
      },

      // ---- turns ----
      async send(input: TurnInput, options: SendOptions): Promise<TurnReceipt> {
        if (options.delivery === 'at-boundary') {
          return {
            outcome: 'refused',
            refusal: {
              reason: 'unsupported',
              detail: 'boundary delivery is not implemented by this driver',
            },
          }
        }
        assertLive()
        // HEADLESS FENCES (POD-4386). Refuse, never silently drop: a turn that
        // names a digest must name a well-formed one, and a tool-less turn must
        // carry an exact native account. The accepted policy is recorded on the
        // core so tests can prove it reached the driver.
        if (input.requestDigest !== undefined && !/^[a-f0-9]{64}$/.test(input.requestDigest)) {
          return {
            outcome: 'refused',
            refusal: refuse('invalid_value', 'headless request digest mismatch'),
          }
        }
        if (input.toolPolicy === 'none') {
          if (!input.accountId || !input.accountId.startsWith('native:')) {
            return {
              outcome: 'refused',
              refusal: refuse(
                'invalid_value',
                'tool-less headless turn requires an exact native account fingerprint',
              ),
            }
          }
        }
        core.lastHeadless =
          input.posture !== undefined ||
          input.legacyTerms !== undefined ||
          input.toolPolicy !== undefined ||
          input.mcpConfig !== undefined ||
          input.resumeValue !== undefined ||
          input.sessionUuid !== undefined ||
          input.accountId !== undefined ||
          input.requestDigest !== undefined ||
          input.contextPrompt !== undefined ||
          input.systemPrompt !== undefined ||
          input.timeoutMs !== undefined ||
          input.overrides !== undefined
            ? {
                ...(input.posture !== undefined ? { posture: input.posture } : {}),
                ...(input.legacyTerms !== undefined
                  ? { legacyTerms: { ...input.legacyTerms } }
                  : {}),
                ...(input.toolPolicy !== undefined ? { toolPolicy: input.toolPolicy } : {}),
                ...(input.mcpConfig !== undefined ? { mcpConfig: input.mcpConfig } : {}),
                ...(input.resumeValue !== undefined ? { resumeValue: input.resumeValue } : {}),
                ...(input.sessionUuid !== undefined ? { sessionUuid: input.sessionUuid } : {}),
                ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
                ...(input.requestDigest !== undefined
                  ? { requestDigest: input.requestDigest }
                  : {}),
                ...(input.contextPrompt !== undefined
                  ? { contextPrompt: input.contextPrompt }
                  : {}),
                ...(input.contextPrompt !== undefined
                  ? { contextPrompt: input.contextPrompt }
                  : {}),
                ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
                ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
                ...(input.overrides !== undefined ? { overrides: input.overrides } : {}),
              }
            : undefined
        if (!core.alive) return { outcome: 'refused', refusal: refuse('not_running') }
        if (core.interactions.size > 0) {
          return {
            outcome: 'refused',
            refusal: refuse('needs_user', `${core.interactions.size} open interaction(s)`),
          }
        }
        // A human holding take-over serializes ALL controller writes behind
        // them; headless drivers queue rather than interleave.
        if (core.lease?.kind === 'human-controller' && options.origin !== 'human') {
          return { outcome: 'refused', refusal: refuse('lease_held', core.lease.holder) }
        }

        // DELIVERY DEGRADATION IS REPORTED, NEVER SILENT.
        const requested = options.delivery
        const deliveredAs: TurnDelivery = nativeDeliveries.includes(requested)
          ? requested
          : requested === 'steer'
            ? 'queue'
            : 'when-ready'

        /**
         * COUNTED WHERE THE WORDS LEAVE, ONCE PER BRANCH THAT SENDS THEM.
         *
         * This used to be a single increment above, past the refusals, on the
         * argument that "the caller's words were handed over" is decided there.
         * It is not: the QUEUE branch below hands nothing over — it parks the
         * words — so the count ran ahead of the delivery and every assertion
         * about a drain was already true before the drain (POD-2085 review,
         * finding 1). `ConformanceControl.textDeliveries` states the four rules;
         * this is the reference implementation of them, so each branch counts
         * for itself and the queue counts at `closeTurn`'s drain instead.
         */
        if (core.failNextVerification) {
          core.failNextVerification = false
          if (!mayReturnUnverified) {
            throw new Error(
              'fake: verification failure requested on a driver that declared it cannot happen',
            )
          }
          // Rule 1: the keystrokes went out, only the proof did not come back.
          recordDelivery(core, input.text, input)
          return {
            outcome: 'unverified',
            deliveredAs,
            verificationWindowMs: capabilities().send.verificationWindowMs ?? 1600,
            at: stamp(),
          }
        }

        if (deliveredAs === 'interrupt') {
          if (core.turnOpen) {
            closeTurn(core, { ev: 'completed', turnEpoch: core.turnEpoch, verdict: 'interrupted' })
          }
          recordDelivery(core, input.text, input)
          return {
            outcome: 'accepted',
            turnEpoch: openTurn(core, options.origin),
            deliveredAs,
            provenBy: capabilities().send.proof[0] ?? 'protocol-ack',
            at: stamp(),
          }
        }

        if (deliveredAs === 'steer' && core.turnOpen) {
          // Appends into the OPEN turn: the epoch does not advance, which is
          // exactly what distinguishes steer from a new turn. Rule 2 — the
          // delivery is REAL even though no turn opened, and a counter watching
          // turn starts would report nothing here (POD-2024 measured exactly
          // that against their codex fixture).
          if (steerImpostor) core.queue.push(input.text)
          if (!steerImpostor || steerImpostor === 'queues-and-counts') {
            recordDelivery(core, input.text, input)
          }
          return {
            outcome: 'accepted',
            turnEpoch: core.turnEpoch,
            deliveredAs,
            provenBy: capabilities().send.proof[0] ?? 'protocol-ack',
            at: stamp(),
          }
        }

        if (deliveredAs === 'queue' || core.turnOpen) {
          // Rule 3: NOT counted here. The words are parked, and `queued` is the
          // receipt that says so.
          core.queue.push(input.text)
          return {
            outcome: 'queued',
            position: core.queue.length,
            deliveredAs: 'queue',
            at: stamp(),
          }
        }

        recordDelivery(core, input.text, input)
        return {
          outcome: 'accepted',
          turnEpoch: openTurn(core, options.origin),
          deliveredAs,
          provenBy: capabilities().send.proof[0] ?? 'protocol-ack',
          at: stamp(),
        }
      },

      async stageAttachment(source): Promise<AttachmentStageResult> {
        if (!core.alive) return refuse('not_running')
        return {
          id: `att-${core.nextId++}`,
          path: `${core.spec.workdir}/.podium/attachments/${source.filename}`,
          filename: source.filename,
          mediaType: source.mediaType,
          kind: source.mediaType.startsWith('image/') ? 'image' : 'file',
        }
      },

      async interrupt(): Promise<void> {
        // REQUESTS a fence. The fence lands only when the provider confirms —
        // `control.completeTurn` is the fake's provider. Nothing is emitted here.
        core.interruptRequested = true
      },

      async answer(interactionId, _answer): Promise<InteractionAnswerOutcome> {
        if (core.expired.has(interactionId)) return { ok: false, reason: 'expired' }
        // IDEMPOTENT: answering twice is a typed error, not a double action.
        if (core.answered.has(interactionId)) return { ok: false, reason: 'already-answered' }
        const interaction = core.interactions.get(interactionId)
        if (!interaction) return { ok: false, reason: 'unknown-interaction' }
        core.interactions.delete(interactionId)
        core.answered.add(interactionId)
        push(core, {
          t: 'interaction',
          ev: { ev: 'answered', id: interactionId, answeredBy: 'human', at: stamp() },
        })
        if (core.interactions.size === 0) {
          core.state = { ...core.state, phase: core.turnOpen ? 'working' : 'idle', since: stamp() }
        }
        return { ok: true }
      },

      async interactions() {
        return [...core.interactions.values()]
      },

      // ---- observation ----
      events(after: EventStreamStart): AsyncIterable<RuntimeEvent> {
        return createRuntimeEventStream(after, {
          log: core.log,
          wakers: core.wakers,
          currentSeq: () => core.seq,
          isDisposed: () => !core.alive,
        })
      },

      async watch(level: WatchLevel) {
        core.watchers.set(level, (core.watchers.get(level) ?? 0) + 1)
        let released = false
        // REFCOUNTED, and the release is idempotent: a viewer that disconnects
        // twice must not drop somebody else's watch.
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
          if (!transcriptHistory) {
            // REFUSED, NOT EMPTY. A declaration of "no history" that answers
            // with `[]` is indistinguishable from a conversation that is empty,
            // and the corpus cannot tell a harness that keeps nothing from one
            // that lost everything. The typed refusal is what makes the
            // declaration falsifiable — see the resume property in the corpus.
            throw new DriverRefusalError(
              { reason: 'unsupported', detail: 'this harness keeps no readable history' },
              `${id} transcript.history`,
            )
          }
          return pageHistory(core.items, core.sessionId, range)
        },
      },

      // ---- attach & lease ----
      async attach(req: AttachRequest): Promise<AttachEndpoint | Refusal> {
        const declared = capabilities().attach
        if (!declared.supported) return refuse('unsupported', declared.reason)
        if (
          attachLease === 'honest' &&
          req.mode === 'takeover' &&
          core.lease &&
          core.lease.holder !== req.holder
        ) {
          return refuse('lease_held', core.lease.holder)
        }
        if (req.mode === 'takeover') {
          core.lease = {
            holder: req.holder,
            kind: 'human-controller',
            acquiredAt: stamp(),
          }
          if (attachLease === 'refuses-after-taking') {
            return refuse('unsupported', 'this machine cannot host a client terminal')
          }
        }
        return family === 'terminal'
          ? { kind: 'engine', stream: { id: `frames-${core.sessionId}` } }
          : {
              kind: 'client',
              placement: 'on-machine',
              stream: { id: `frames-${core.sessionId}` },
              warm: { ttlMs: 300_000 },
            }
      },

      lease: {
        async acquire(holder, kind) {
          // EXACTLY ONE controller. Spectators do not take a lease at all, which
          // is why there is no spectator arm here.
          if (core.lease && core.lease.holder !== holder) {
            return refuse('lease_held', core.lease.holder)
          }
          core.lease = { holder, kind, acquiredAt: stamp() }
          return core.lease
        },
        async release(holder) {
          if (core.lease?.holder === holder) core.lease = null
        },
        async state() {
          return core.lease
        },
      },

      // ---- extended ----

      /**
       * THE REFERENCE IMPLEMENTATION, and it must go through the same decision
       * function the production drivers do (POD-3081).
       *
       * It used to write whatever it was given: no undeclared-field refusal, no
       * value check, and `permissionMode` declared and silently dropped — which
       * is precisely the shape the new conformance block exists to catch. A fake
       * that is more permissive than the drivers it stands in for is a corpus
       * that passes on the fake and fails in production, so the rules live in
       * one place and this calls it.
       */
      async configure(request: ConfigureRequest) {
        const declared = capabilities().configure
        if (!declared.supported) return refuse('unsupported', declared.reason)
        if (!core.alive) return refuse('not_running', 'this fake session has ended')
        const decision = decideConfigure({
          declared: declared.value,
          request,
          policy: core.spec.model,
          checks: {
            model: noWhitespaceCheck('a fake model name'),
            effort: noWhitespaceCheck('a fake effort'),
          },
        })
        if (!('ok' in decision)) return decision
        core.spec = { ...core.spec, model: decision.policy }
        return { ok: true as const }
      },

      async usage() {
        return core.usage
      },
      context: {
        async summary(options) {
          assertLive()
          if (options.signal?.aborted)
            return {
              status: 'cancelled',
              reason: { code: 'cancelled', message: 'Context summary read was cancelled' },
            }
          if (
            !Number.isInteger(options.timeoutMs) ||
            options.timeoutMs <= 0 ||
            options.timeoutMs > 60_000
          )
            return {
              status: 'refused',
              reason: {
                code: 'invalid-request',
                message: 'Context read needs a bounded positive timeout',
              },
            }
          const observation = core.context ?? {
            at: stamp(),
            provenance: 'live' as const,
            cursor: cursorAt(core, core.seq),
            observerGeneration: core.observerGeneration,
            turnEpoch: core.turnEpoch,
            context: {
              version: 1 as const,
              status: 'pending' as const,
              revision: {
                bindingVersion: core.binding.bindingVersion,
                observerGeneration: core.observerGeneration,
                turnEpoch: core.turnEpoch,
                contextRevision: 0,
              },
              reason: { code: 'waiting', message: 'No synthetic context sample has arrived' },
            },
          }
          return { status: 'observation', observation }
        },
        async detail(request) {
          assertLive()
          const decline = (
            status: 'cancelled' | 'refused' | 'superseded' | 'unsupported',
            message: string,
          ): ContextDetailResult => ({
            version: 1,
            sample: request.sample,
            status,
            reason: { code: status, message },
          })
          if (request.signal?.aborted)
            return decline('cancelled', 'Context detail read was cancelled')
          if (
            !Number.isInteger(request.maxRows) ||
            request.maxRows < 1 ||
            request.maxRows > CONTEXT_MAX_ROWS ||
            !Number.isInteger(request.timeoutMs) ||
            request.timeoutMs <= 0 ||
            request.timeoutMs > 60_000
          )
            return decline('refused', 'Context detail read exceeds its request bounds')
          const summary = core.context?.context
          if (
            !summary ||
            (summary.status !== 'available' && summary.status !== 'stale') ||
            !sameContextSample(summary.sample, request.sample)
          )
            return decline('superseded', 'The requested summary sample is no longer current')
          const detail = core.contextDetail
          if (!detail || !sameContextSample(detail.sample, request.sample))
            return decline('unsupported', 'This synthetic sample contains no detail')
          if (
            detail.status === 'available' &&
            detail.composition &&
            detail.composition.rows.length > request.maxRows
          )
            return decline('refused', 'Composition exceeds the requested row bound')
          return detail
        },
      },
    }

    return handle
  }

  // -- core construction ----------------------------------------------------

  function newCore(sessionId: SessionId, spec: SessionSpec, resume: ResumeRef | null): SessionCore {
    const processKey = `fake-proc-${sessionId}`
    const core: SessionCore = {
      sessionId,
      spec,
      binding: {
        sessionId,
        driver: id,
        family,
        harness,
        workdir: spec.workdir,
        resume,
        principal: spec.principal,
        process: { key: processKey, scopeUnit: `podium-fake-sess-${sessionId}.scope`, pid: 4242 },
        bindingVersion: 1,
      },
      seq: 0,
      turnEpoch: 0,
      turnOpen: false,
      fenced: new Set(),
      observerGeneration: 1,
      state: { phase: 'unknown', since: stamp(), nativeSubagentCount: 0 },
      log: [],
      wakers: new Set(),
      interactions: new Map(),
      answered: new Set(),
      expired: new Set(),
      queue: [],
      lease: null,
      items: [],
      alive: true,
      oomEvents: 0,
      failNextVerification: false,
      textDeliveries: 0,
      requestedModel: undefined,
      lastHeadless: undefined,
      connectSecret: requiresConnectSecret ? `secret-${sessionId}` : null,
      watchers: new Map(),
      inProgress: new InProgressText(),
      usage: {},
      context: undefined,
      contextDetail: undefined,
      interruptRequested: false,
      handleGeneration: 0,
      nextId: 1,
    }
    /**
     * A RESUMED CORE INHERITS THE CONVERSATION THE REF NAMES. This is the line
     * that makes `resume()` mean anything: without it the handle is a fresh
     * session wearing an old name. `create()` passes a ref nothing has written
     * under yet and correctly starts empty.
     */
    if (resume) core.items = [...(CONVERSATIONS.get(resume.value) ?? [])]
    SURVIVORS.set(processKey, core)
    push(core, { t: 'state', change: { kind: 'session_started' } })
    core.context = ContextObservationSchema.parse({
      at: stamp(),
      provenance: 'live',
      cursor: cursorAt(core, core.seq),
      observerGeneration: core.observerGeneration,
      turnEpoch: core.turnEpoch,
      context: {
        version: 1,
        status: 'pending',
        revision: {
          bindingVersion: core.binding.bindingVersion,
          observerGeneration: core.observerGeneration,
          turnEpoch: core.turnEpoch,
          contextRevision: 0,
        },
        reason: { code: 'waiting', message: 'No synthetic context sample has arrived' },
      },
    })
    core.state = { ...core.state, phase: 'idle', since: stamp() }
    return core
  }

  let sessionCounter = 0
  const mintSessionId = (): SessionId => `fake-session-${++sessionCounter}` as SessionId

  const coreFor = (sessionId: SessionId): SessionCore => {
    for (const core of SURVIVORS.values()) if (core.sessionId === sessionId) return core
    throw new Error(`fake: no session ${sessionId}`)
  }

  const control: FakeControl = {
    askInteraction(sessionId, spec) {
      return ask(
        coreFor(sessionId),
        typeof spec === 'string' ? defaultAskFor(spec) : spec,
        interactionSource,
      )
    },
    reaskInteraction(sessionId, id) {
      const core = coreFor(sessionId)
      const previous = core.interactions.get(id)
      // AT-LEAST-ONCE: a re-rendered menu mints a NEW id for the same logical
      // ask. Only a classifier-sourced driver may do this; a protocol-sourced
      // one has a real id from the provider and must not.
      if (!atLeastOnce) {
        throw new Error('fake: re-ask requested on a driver that declared exactly-once identity')
      }
      // Re-asking carries the ORIGINAL payload: a re-rendered menu shows the
      // same question, and a duplicate that said something else would not be
      // the duplicate this property is about.
      return ask(core, previous ?? defaultAskFor('permission'), interactionSource)
    },
    failTurn(sessionId, reason) {
      const core = coreFor(sessionId)
      const disposition = dispositionFor(reason)
      closeTurn(core, { ev: 'failed', turnEpoch: core.turnEpoch, reason, disposition })
      const kind = INTERACTION_FOR_FAILURE[reason]
      // The routing rule, implemented rather than described: `auth-expired`
      // becomes a `login` ask and `context-overflow` a `recovery` one, each
      // carrying the payload ITS kind takes rather than the bare reason.
      if (disposition === 'needs-human' && kind) {
        ask(
          core,
          kind === 'login'
            ? ({ kind, payload: { v: 1, provider: 'fake', reason: 'auth-expired' } } as const)
            : ({ kind: 'recovery', payload: askPayloadForOverflow() } as const),
          interactionSource,
        )
      }
    },
    completeTurn(sessionId) {
      const core = coreFor(sessionId)
      if (!core.turnOpen) return
      closeTurn(core, {
        ev: 'completed',
        turnEpoch: core.turnEpoch,
        verdict: core.interruptRequested ? 'interrupted' : 'done',
      })
      core.interruptRequested = false
    },
    invalidateContext(sessionId, cause) {
      const core = coreFor(sessionId)
      const previous = core.context?.context
      const contextRevision =
        previous?.status === 'available' || previous?.status === 'stale'
          ? previous.sample.contextRevision
          : previous?.status === 'pending' || previous?.status === 'unavailable'
            ? previous.revision.contextRevision
            : 0
      const revision = {
        bindingVersion: core.binding.bindingVersion,
        observerGeneration: core.observerGeneration,
        turnEpoch: core.turnEpoch,
        contextRevision: contextRevision + 1,
      }
      this.contextObservation(sessionId, invalidateContextSummary(previous, cause, revision))
    },
    contextObservation(sessionId, summary, detail) {
      const core = coreFor(sessionId)
      const normalized = ContextSummary.parse(summary)
      const observation = ContextObservationSchema.parse({
        at: normalized.status === 'available' ? normalized.sample.at : stamp(),
        provenance: 'live',
        cursor: cursorAt(core, core.seq + 1),
        observerGeneration: core.observerGeneration,
        turnEpoch: core.turnEpoch,
        context: normalized,
      })
      core.seq += 1
      core.context = observation
      core.contextDetail = detail ? ContextDetailResult.parse(detail) : undefined
      const { context, ...causal } = observation
      core.log.push({
        seq: core.seq,
        event: { ...causal, t: 'metadata', change: { kind: 'context-observation', context } },
      })
      for (const wake of [...core.wakers]) wake()
    },
    processEvent(sessionId, ev) {
      const core = coreFor(sessionId)
      if (ev.ev === 'oomKilled') {
        core.oomEvents += 1
        core.alive = false
      }
      if (ev.ev === 'exited') core.alive = false
      push(core, { t: 'process', ev })
      for (const wake of [...core.wakers]) wake()
    },
    failNextVerification(sessionId) {
      coreFor(sessionId).failNextVerification = true
    },
    textDeliveries(sessionId) {
      return coreFor(sessionId).textDeliveries
    },
    lastHeadless(sessionId) {
      return coreFor(sessionId).lastHeadless
    },
    model: {
      policy: () => ({ model: 'fake-model-a', effort: 'high' }),
      alternate: () => ({ model: 'fake-model-b', effort: 'medium' }),
      requested: (sessionId) => coreFor(sessionId).requestedModel,
    },
    restartSupervisor() {
      // Handles die; survivors do not. The observer generation bump happens on
      // ADOPT, not here — a restart nobody adopted through has not re-observed
      // anything, and pretending otherwise would fabricate a generation.
      //
      // `handleGeneration` is what makes "the handle dies" TRUE rather than
      // merely narrated. An earlier version only cleared the wakers, so the
      // pre-restart handle stayed fully usable and a test could have passed by
      // never letting go of it — which is precisely the mistake `adopt()`
      // exists to prevent a daemon from making.
      for (const core of SURVIVORS.values()) {
        core.wakers.clear()
        core.handleGeneration += 1
      }
    },
    connectWithoutSecret(sessionId) {
      const core = coreFor(sessionId)
      // An unauthenticated per-session endpoint holding a credentialed agent is
      // not acceptable even on loopback: every local process and user can reach
      // it (spec §6).
      return core.connectSecret ? { refused: true } : { refused: false }
    },
    emitItem(sessionId, item) {
      const core = coreFor(sessionId)
      core.items.push(item)
      // The PROVIDER writing to its own store, same as a delivered turn.
      writeThrough(core, item)
      push(core, { t: 'item', item: { kind: 'complete', item } })
    },
    streamAssistantText(sessionId, chunks) {
      const core = coreFor(sessionId)
      // The fake's items carry no cursor, so `streamItemIdOf` reads the `id` —
      // and the fragments carry that same id. Which is the whole point of the
      // corpus property: this is the EASY case, and the driver that could not
      // pass it was the one whose ids were derived from their own text.
      const itemId = `fake-assistant-${core.turnEpoch}`
      let text = ''
      for (const chunk of chunks) {
        text += chunk
        // Kept at every level (POD-9051); sent exactly as a real driver gates
        // it: no watcher, no fragment; and never into an epoch the fence
        // already closed.
        if (!core.turnOpen) continue
        const delta = core.inProgress.append(itemId, chunk)
        if ((core.watchers.get('fine') ?? 0) > 0) push(core, { t: 'item', item: delta })
      }
      const item: TranscriptItem = { id: itemId, role: 'assistant', text }
      core.items.push(item)
      push(core, { t: 'item', item: { kind: 'complete', item } })
      for (const wake of [...core.wakers]) wake()
    },
    streamOpenAssistantText(sessionId, chunks) {
      const core = coreFor(sessionId)
      const itemId = `fake-open-${core.turnEpoch}`
      for (const chunk of chunks) {
        if (!core.turnOpen) continue
        const delta = core.inProgress.append(itemId, chunk)
        if ((core.watchers.get('fine') ?? 0) > 0) push(core, { t: 'item', item: delta })
      }
    },
  }

  return {
    id,
    harness,
    family,
    capabilities,
    async create(spec: SessionSpec) {
      const sessionId = mintSessionId()
      // `resumeRefTiming: 'spawn'` — captured as early as the harness allows,
      // which for this fake is immediately. A driver declaring 'first-turn'
      // would hand `null` here and fill it after the first send.
      return makeHandle(
        newCore(
          sessionId,
          spec,
          resumable ? { kind: `${harness}-session`, value: `native-${sessionId}` } : null,
        ),
      )
    },
    async resume(ref: ResumeRef, spec: SessionSpec) {
      // REFUSE, DO NOT DEGRADE. There is no refusal channel in `resume()`'s
      // return type, so the only honest answer for a harness with no resume is
      // to reject. Handing back a FRESH session here would satisfy every caller
      // and every other property in the corpus, and the user would see a
      // conversation that came back empty — which reads as lost work rather than
      // as a driver that never had the verb.
      if (!resumable) {
        throw new DriverRefusalError(
          { reason: 'unsupported', detail: `this harness cannot reopen a ${ref.kind}` },
          `${id} resume`,
        )
      }
      return makeHandle(newCore(mintSessionId(), spec, ref))
    },
    async adopt(binding: SessionBinding) {
      const core = SURVIVORS.get(binding.process.key)
      // EXACT identity only. A prefix or heuristic match adopts the wrong
      // process, which is worse than not adopting at all.
      if (!core) throw new Error(`fake: no surviving process for ${binding.process.key}`)
      /**
       * ADOPTION MAKES THE SESSION LIVE AGAIN, and this line used to be missing
       * (found by POD-3081's configure properties).
       *
       * `hibernate()` sets `alive = false`; nothing set it back. So every
       * `send()` after an adopt was refused `not_running` — and because the
       * corpus's post-wake sends were followed by assertions that the model was
       * UNCHANGED, the refusal read as a pass. `wakes on the SAME model and
       * effort it was parked on` was therefore vacuous on this target for as
       * long as it has existed: it compared two readings taken before the wake.
       *
       * The rule this restores is the one `adopt()` is for: it rebinds a
       * SURVIVING process tree, and a survivor is by definition still running.
       * The core is in `SURVIVORS` — that is what we just matched on — so
       * reporting it dead is the fake contradicting its own registry.
       */
      core.alive = true
      core.binding = { ...core.binding, bindingVersion: core.binding.bindingVersion + 1 }
      core.observerGeneration += 1
      control.invalidateContext(core.sessionId, 'resume')
      push(core, {
        t: 'process',
        ev: { ev: 'adopted', bindingVersion: core.binding.bindingVersion },
      })
      return makeHandle(core)
    },
    control,
  }
}

/** A fake with the guarantees a SERVER-family driver must meet: structured
 *  interactions, native steer, and no unverified sends anywhere. */
export const createFakeServerDriver = (options: FakeDriverOptions = {}): FakeDriver =>
  createFakeDriver({
    family: 'server',
    interactionSource: 'protocol',
    atLeastOnceInteractions: false,
    mayReturnUnverified: false,
    requiresConnectSecret: true,
    ...options,
  })

/** A fake with the weaknesses the TERMINAL family is PERMITTED: unverified
 *  sends, classifier-sourced at-least-once interactions, no native steer. The
 *  corpus needs this one to prove the permitted-failures table does something. */
export const createFakeTerminalDriver = (options: FakeDriverOptions = {}): FakeDriver =>
  createFakeDriver({
    family: 'terminal',
    id: 'generic-pty',
    interactionSource: 'screen-classifier',
    atLeastOnceInteractions: true,
    mayReturnUnverified: true,
    nativeDeliveries: ['when-ready', 'queue', 'interrupt'],
    requiresConnectSecret: false,
    ...options,
  })
