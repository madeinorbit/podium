/**
 * THE CHAT SLICE (POD-405, completing POD-330's per-feature split).
 *
 * Every view-model question the chat surface used to answer inside ChatView with
 * a `useMemo` or a `useEffect` is answered here instead, as a pure function over
 * data. The component that remains renders; it does not derive.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS SLICE IS NOT A `SliceDefinition`
 * ---------------------------------------------------------------------------
 *
 * `slices/publish.ts` memoizes on SNAPSHOT IDENTITY, which is exactly right for a
 * derivation whose whole input is the replica snapshot. The chat surface's
 * dominant input is not: a transcript window is READ over tRPC and tailed over a
 * per-session subscription, and it is held by whoever mounted the view. So this
 * module takes the same shape `slices/workflows.ts` took for the same reason —
 * pure functions over their inputs, published through a source hook per platform
 * rather than through the entity publisher. The derivations survive either
 * answer; only what feeds them would change if transcripts became replicated.
 *
 * Platform-neutral: no React, no DOM, no storage. The web binds it in
 * `apps/web/src/features/chat/use-chat-surface.ts`; mobile can bind the same
 * functions unchanged.
 *
 * ---------------------------------------------------------------------------
 * WHAT MULTI-USER ADDS HERE (docs/multi-user-readiness.md)
 * ---------------------------------------------------------------------------
 *
 * 1. §3.1.6 S1/S2 — SUPERAGENT THREADS ARE PER-USER AND PRIVATE. The embedded
 *    headless chat may only address threads the signed-in principal holds. That
 *    is enforced at the ROUTE (see {@link chatSendRoute}), before a mutation is
 *    composed, and a foreign id is refused with the same answer as an id that
 *    never existed — §3.1.5's consistent-error rule, so the send path cannot
 *    become an existence oracle.
 *
 * 2. §3.1.3 A3 — ATTRIBUTION IS A PAIR, READ AND NEVER ASSERTED. Actor (which
 *    agent) and on-behalf-of (which human) are published apart, from
 *    server-stamped fields only; {@link transcriptAttribution} synthesises
 *    neither half and says so explicitly when a half is not carried yet.
 *
 * 3. §3.1 / POD-1077 — THE TRANSCRIPT RENDERS A PARTIAL WORLD. The session
 *    behind an open chat can be EVICTED without being deleted, and
 *    {@link chatSessionReference} keeps the four causes apart so the view can
 *    neither spin forever on an invisible referent nor announce a deletion that
 *    did not happen.
 *
 * 4. §3.3 / §4 — THE COMPOSER DRAFT IS PERSONAL-CLASS SHARED-SURFACE STATE.
 *    Nothing here reads or writes it. See {@link CHAT_DRAFT_CLASSIFICATION} for
 *    the classification and the reason this slice deliberately has no draft
 *    field at all.
 */
import {
  agentErrorRecoveryInstruction,
  formatAgentError,
  type SessionId,
  splitMessageContext,
  type ThreadId,
  type TranscriptItem,
} from '@podium/model'
import { sessionById } from '../../session-index'
import type { SessionView } from '../../session-values'
import { isCodexAsyncQuestion, isInterviewQuestion, isPendingAskQuestion } from '../ask-question'
import { type ChatBlock, type ChatRow, MACHINE_CONTEXT_RE, transcriptActivityFacts } from '../chat'
import { type ReferentExit, type ReferentState, resolveReferent } from '../session-ownership'
import {
  type ChatActivity,
  chatActivity,
  phoneChatActivity,
  phoneSessionWaking,
  sessionWaking,
} from '../session-status'

// ---------------------------------------------------------------------------
// The composer draft: classified, and deliberately absent.
// ---------------------------------------------------------------------------

/**
 * THE COMPOSER DRAFT IS **PERSONAL CLASS**, AND ITS FUTURE HOME IS `op-stream`.
 *
 * Recorded here because getting it wrong is cheap to do and expensive to undo,
 * and because the wrong answer is the *obvious* one.
 *
 * - It is PERSONAL (doc §3.1.1): private to its owner and SHAREABLE, listed
 *   there beside sessions and issues. It inherits its parent session's owner and
 *   grants, exactly like every other child of a session.
 * - It is NOT per-user state. Doc §3.3 enumerates that family — `readAt`,
 *   snooze, pins, tab order, preferences — and deliberately EXCLUDES the draft
 *   body, calling it "genuinely shared-surface state". Re-keying it
 *   `(userId, entityId)` and routing it through POD-1076 would make it
 *   never-shared at the MODEL level and close §4's reserved path before anyone
 *   decided to close it. That is the one outcome the carve-out exists to prevent.
 * - Its future conflict class is `op-stream` (doc §4): a per-document ordered op
 *   stream sequenced by the Authority. NOT built now, and this phase must not
 *   entrench the whole-body write path that would have to be unpicked to build
 *   it. Concretely: the view holds no merge logic and no whole-body reconcile;
 *   it calls one action (`setSessionDraft`) through the POD-402 actions seam,
 *   and replacing that action's mechanism with an op stream touches no view.
 * - ADR 1 D1's CRDT rejection is NOT a reason the co-editing path is closed:
 *   that rejection is about daemon observations, and doc §4 carves this out.
 *
 * Today's single-writer behaviour is preserved unchanged.
 */
export const CHAT_DRAFT_CLASSIFICATION = {
  visibilityClass: 'personal',
  perUserStateFamily: false,
  conflictClassToday: 'field-LWW',
  conflictClassReserved: 'op-stream',
  reference: 'docs/multi-user-readiness.md §3.1.1, §3.3, §4',
} as const

// ---------------------------------------------------------------------------
// Attribution — a pair, read from server-stamped fields, never synthesised.
// ---------------------------------------------------------------------------

/**
 * Who produced one transcript row, as a PAIR (doc §3.1.3 A3).
 *
 * `actor` is which agent produced it; `onBehalfOf` is which human it acted for.
 * Both are read from server-stamped data — the transcript's own `role`, and the
 * session's server-owned identity fields. Neither is ever inferred from payload,
 * defaulted to the signed-in user, or filled in from a client guess.
 *
 * THE THIRD VALUE IS LOAD-BEARING. `onBehalfOf: null` means "no human behind
 * this" (a system act); `onBehalfOf: undefined` means "this deployment does not
 * carry the field yet". Collapsing those two is how a UI starts telling people
 * that an unattributed row was a system act. The on-behalf-of half lands on
 * `SessionView` with POD-1075; until it does, `undefined` is the honest answer
 * and `delegated` is likewise undefined rather than false.
 */
export interface TranscriptAttribution {
  /** 'human' for an operator turn, 'agent' for the harness, 'system' for
   *  machine-authored rows. Read from the row's own role — never guessed. */
  readonly actorKind: 'human' | 'agent' | 'system'
  /** Which agent acted: the session's curated name / harness kind, when the
   *  server carries one. Undefined for a human turn — a person is not an actor
   *  agent, and naming them here would collapse the pair into one value. */
  readonly actorId: string | undefined
  /** Which human it acted for. `null` = no human behind it; `undefined` = the
   *  field is not carried on this wire yet (POD-1075). */
  readonly onBehalfOf: string | null | undefined
  /** True when a human is recorded behind the act, false when one is recorded
   *  as absent, undefined when the wire does not carry the half. */
  readonly delegated: boolean | undefined
}

/**
 * The attribution pair for one transcript row.
 *
 * `session` supplies the actor half: it is the server's record of which harness
 * is driving this transcript. A user row's actor is the human themselves, so
 * `actorId` stays undefined rather than borrowing the agent's name.
 */
export function transcriptAttribution(
  item: TranscriptItem,
  session: Pick<SessionView, 'name' | 'agentKind'> | undefined,
): TranscriptAttribution {
  const actorKind: TranscriptAttribution['actorKind'] =
    item.role === 'user' ? 'human' : item.role === 'system' ? 'system' : 'agent'
  const onBehalfOf = sessionOnBehalfOf(session)
  return {
    actorKind,
    actorId: actorKind === 'agent' ? agentActorId(session) : undefined,
    onBehalfOf,
    delegated: onBehalfOf === undefined ? undefined : onBehalfOf !== null,
  }
}

/**
 * The three attribution pairs a transcript can show, derived ONCE per session.
 *
 * A row's pair depends on its role and on the session — nothing else — so there
 * are exactly three of them. Deriving the table rather than one object per row
 * keeps the objects referentially stable, which is what lets the memoized block
 * views keep skipping re-renders: a fresh pair per row would defeat `memo` for
 * every block in the transcript.
 */
export interface TranscriptAttributionTable {
  readonly human: TranscriptAttribution
  readonly agent: TranscriptAttribution
  readonly system: TranscriptAttribution
}

export function transcriptAttributionTable(
  session: Pick<SessionView, 'name' | 'agentKind'> | undefined,
): TranscriptAttributionTable {
  const pair = (role: TranscriptItem['role']): TranscriptAttribution =>
    transcriptAttribution({ role, id: '', text: '' } as TranscriptItem, session)
  return { human: pair('user'), agent: pair('assistant'), system: pair('system') }
}

/** Which of the three pairs a row shows. */
export function attributionForRole(
  table: TranscriptAttributionTable,
  role: TranscriptItem['role'],
): TranscriptAttribution {
  return role === 'user' ? table.human : role === 'system' ? table.system : table.agent
}

/** The agent half of the pair, from server-stamped session fields only. The
 *  curated `name` is preferred because a human may have set it (`nameSource`),
 *  and the harness kind is the fallback identity the server always carries. */
function agentActorId(
  session: Pick<SessionView, 'name' | 'agentKind'> | undefined,
): string | undefined {
  if (!session) return undefined
  return session.name ?? session.agentKind ?? undefined
}

/**
 * The on-behalf-of half, read from whatever the server stamps.
 *
 * `SessionView` does not carry it yet — POD-1075 owns adding it, and
 * `entities/session.ts` records the gap in its own header. Reading through this
 * one function means the field arrives in exactly one place, and until it does
 * every consumer gets `undefined` (unknown) rather than a fabricated value.
 */
function sessionOnBehalfOf(
  session: Pick<SessionView, 'name' | 'agentKind'> | undefined,
): string | null | undefined {
  if (!session) return undefined
  const carried = (session as { onBehalfOf?: string | null }).onBehalfOf
  return carried === undefined ? undefined : carried
}

// ---------------------------------------------------------------------------
// The session behind the chat, over a partial world.
// ---------------------------------------------------------------------------

/**
 * The chat's own referent: the session whose transcript is on screen.
 *
 * Four states, kept apart for the two reasons §3.1's tests enforce. `pending` is
 * the ONLY one a spinner is correct for. `not-visible` is an eviction — a share
 * revoked (POD-1077), the entity still exists, and rendering it as a deletion is
 * the defect this type exists to prevent. `removed` is a real tombstone.
 */
export interface ChatSessionReference<
  T extends Pick<SessionView, 'sessionId'> = Pick<SessionView, 'sessionId'>,
> {
  readonly state: ReferentState
  readonly id: string
  readonly value?: T
}

export function chatSessionReference<T extends Pick<SessionView, 'sessionId'>>(
  sessionId: SessionId,
  sessions: readonly T[],
  exitOf: (id: string) => ReferentExit | undefined = () => undefined,
): ChatSessionReference<T> {
  const resolved = resolveReferent(sessionId, (id) => sessionById(sessions).get(id), exitOf)
  return {
    state: resolved.state,
    id: sessionId,
    ...(resolved.value !== undefined ? { value: resolved.value } : {}),
  }
}

/**
 * What the transcript area should show, as ONE answer rather than three
 * overlapping booleans in JSX.
 *
 * - `loading`   — the initial read has not resolved. Bounded: it is only ever
 *                 returned while the referent is `pending` or `present`.
 * - `empty`     — the read resolved and the feed is genuinely empty.
 * - `ready`     — there is something to render.
 * - `gone`      — the session left the principal's view. NOT a deletion state:
 *                 the caller leaves quietly, with no toast, no tombstone and no
 *                 re-request of the vanished id. `not-visible` and `removed`
 *                 both land here and are deliberately INDISTINGUISHABLE to the
 *                 renderer (§3.1.5) — telling them apart on screen would answer
 *                 "does this exist?" for an entity the principal may not see.
 */
export type TranscriptPhase = 'loading' | 'empty' | 'ready' | 'gone'

export function transcriptPhase(input: {
  reference: ChatSessionReference
  blockCount: number
  pendingCount: number
  initialLoaded: boolean
}): TranscriptPhase {
  const { reference, blockCount, pendingCount, initialLoaded } = input
  if (reference.state === 'not-visible' || reference.state === 'removed') return 'gone'
  if (blockCount > 0 || pendingCount > 0) return 'ready'
  // The spinner is bounded by the READ, not by the referent: only `present` and
  // `pending` reach this line (both terminal states left above), and once the
  // initial read has resolved an empty feed is an empty feed, never a longer
  // wait. That is what keeps `pending` — the one state a spinner is ever correct
  // for — from becoming an unbounded one.
  return initialLoaded ? 'empty' : 'loading'
}

// ---------------------------------------------------------------------------
// Operator prompts — the sticky-continuation and minimap unit.
// ---------------------------------------------------------------------------

/**
 * A row the user typed, as opposed to narration, tool noise or a machine-authored
 * context block.
 *
 * `operatorTextOf` is injected rather than imported because the message-envelope
 * parser is a web module today; passing it keeps this file platform-neutral and
 * keeps the predicate ONE definition instead of two that drift. It returns the
 * operator-authored part of an envelope batch, or `undefined` when the text is
 * not an envelope at all.
 */
export interface OperatorPromptOptions {
  /** Headless threads prepend machine-authored seed/delta blocks to the turn;
   *  those are not prompts the user typed and must not anchor a sticky header. */
  readonly collapseMachineContext: boolean
  readonly operatorTextOf?: (text: string) => string | undefined
}

export function isOperatorPrompt(item: TranscriptItem, opts: OperatorPromptOptions): boolean {
  if (item.role !== 'user') return false
  if (item.event === 'interrupt') return false
  if (!item.text.trim()) return false
  // A message context block is the server's (POD-7777): the prompt is the
  // person's message after it, and a block with nothing after it is none.
  const split = splitMessageContext(item.text)
  if (split) {
    if (!split.body.trim()) return false
    const operatorText = opts.operatorTextOf?.(split.body)
    return operatorText === undefined || operatorText !== ''
  }
  if (opts.collapseMachineContext && MACHINE_CONTEXT_RE.test(item.text)) return false
  const operatorText = opts.operatorTextOf?.(item.text)
  return operatorText === undefined || operatorText !== ''
}

export function isOperatorPromptRow(row: ChatRow, opts: OperatorPromptOptions): boolean {
  return row.kind === 'block' && isOperatorPrompt(row.block.item, opts)
}

/** A row to mount, with its ABSOLUTE index into the full `rows` array — the index
 *  the minimap, search and `[data-block]` all key on. */
export interface RenderableRow {
  readonly row: ChatRow
  readonly index: number
}

/**
 * The rows to mount: the bounded trailing window, plus the closest operator
 * prompt ABOVE it kept mounted as a one-row continuation.
 *
 * The continuation exists so a very long answer keeps the question it answers on
 * screen without expanding the virtualized window. It participates in the same
 * native sticky behaviour as an ordinary row, which is why it is a real row here
 * rather than a floating header.
 */
export function renderableRows(input: {
  rows: readonly ChatRow[]
  visibleRows: readonly ChatRow[]
  renderStart: number
  stickyEnabled: boolean
  promptOptions: OperatorPromptOptions
}): RenderableRow[] {
  const { rows, visibleRows, renderStart, stickyEnabled, promptOptions } = input
  const out: RenderableRow[] = []
  if (stickyEnabled && renderStart > 0) {
    for (let i = renderStart - 1; i >= 0; i--) {
      const row = rows[i]
      if (row && isOperatorPromptRow(row, promptOptions)) {
        out.push({ row, index: i })
        break
      }
    }
  }
  visibleRows.forEach((row, ri) => {
    out.push({ row, index: renderStart + ri })
  })
  return out
}

// ---------------------------------------------------------------------------
// Search over the loaded transcript.
// ---------------------------------------------------------------------------

/** Case-insensitive keyword match over everything a block shows. */
export function blockMatches(block: ChatBlock, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return false
  const hay = [
    block.item.text,
    block.item.toolName ?? '',
    block.item.toolInput ?? '',
    ...(block.item.toolExecution?.inputs?.map(
      (input) => `${input.description ?? ''}\n${input.text}`,
    ) ?? []),
    block.result ?? block.item.toolResult ?? '',
    block.harnessSummary?.text ?? '',
  ]
    .join('\n')
    .toLowerCase()
  return hay.includes(q)
}

export function searchBlocks(blocks: readonly ChatBlock[], query: string): number[] {
  if (!query.trim()) return []
  const hits: number[] = []
  blocks.forEach((b, i) => {
    if (blockMatches(b, query)) hits.push(i)
  })
  return hits
}

/**
 * Everything the search UI needs, derived once.
 *
 * Search runs per BLOCK (so a hit inside a collapsed tool batch is still found)
 * and the view scrolls to ROWS, so the block→row map is part of the answer
 * rather than a second derivation at the call site.
 */
export interface TranscriptSearchState {
  readonly matches: readonly number[]
  /** The matched BLOCK index under the cursor, or undefined when there are none. */
  readonly activeMatch: number | undefined
  /** The ROW that renders `activeMatch` — what the view scrolls to and expands. */
  readonly activeRow: number | undefined
  /** 1-based position shown next to the count, or 0 when there are no matches. */
  readonly position: number
  readonly total: number
  /** True while a query is active — the dimming gate for non-matching rows. */
  readonly filtering: boolean
}

export function transcriptSearchState(input: {
  blocks: readonly ChatBlock[]
  rows: readonly ChatRow[]
  query: string
  cursor: number
}): TranscriptSearchState {
  const { blocks, rows, query, cursor } = input
  const matches = searchBlocks(blocks, query)
  const total = matches.length
  const activeMatch = total > 0 ? matches[cursor % total] : undefined
  let activeRow: number | undefined
  if (activeMatch !== undefined) {
    for (let ri = 0; ri < rows.length; ri++) {
      const row = rows[ri]
      if (!row) continue
      if (
        row.kind === 'tools'
          ? row.blockIndices.includes(activeMatch)
          : row.blockIndex === activeMatch
      ) {
        activeRow = ri
        break
      }
    }
  }
  return {
    matches,
    activeMatch,
    activeRow,
    position: total > 0 ? (cursor % total) + 1 : 0,
    total,
    filtering: query.trim() !== '',
  }
}

// ---------------------------------------------------------------------------
// Answerable questions and the last answer.
// ---------------------------------------------------------------------------

/**
 * The index (into `blocks`) of the ONE AskUserQuestion the user can answer right
 * now: the last unanswered one, and only while the session is live enough for a
 * digit to reach the agent's native menu. Every other card stays read-only.
 * `-1` when there is none.
 */
export function livePendingAskIndex(
  blocks: readonly ChatBlock[],
  status: SessionView['status'] | undefined,
): number {
  if (status !== 'live' && status !== 'starting') return -1
  let superseded = false
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!
    if (isPendingAskQuestion(block) && (!isCodexAsyncQuestion(block.item) || !superseded)) return i
    if (
      isInterviewQuestion(block.item) ||
      isOperatorPrompt(block.item, {
        collapseMachineContext: true,
        operatorTextOf: () => transcriptActivityFacts(block.item).envelopes?.operatorText,
      })
    )
      superseded = true
  }
  return -1
}

/** The agent's most recent answer: the block index carrying the end-of-turn
 *  marker (for the compact column's context label). */
export interface LastAnswer {
  readonly blockIndex: number
}

// ---------------------------------------------------------------------------
// The composer, and where a send actually goes.
// ---------------------------------------------------------------------------

export interface ComposerState {
  /** A send from the composer would be delivered right now (or would wake the
   *  session and then be delivered). This gates SENDING only: the box itself is
   *  always writable, because typing is local and a draft is never refused. */
  readonly deliverable: boolean
  /** The session can take text straight through. */
  readonly sendable: boolean
  /** Parked but recoverable — submitting wakes it and the text is delivered. */
  readonly canResume: boolean
  readonly placeholder: string
  /** Server refusal copy for a stale client that submits after a terminal failure. */
  readonly refusalReason?: string
}

/** Two sentences, the first closed with a period unless the provider detail already ends one. */
function asSentences(first: string, second: string): string {
  return (/[.!?]$/.test(first) ? first : first + '.') + ' ' + second
}

const RESUME_PLACEHOLDER = 'Message the agent to resume it…'

/**
 * A session its issue's closing stopped (POD-2151) still resumes on a message,
 * in a worktree rebuilt from the branch, but nothing reopens the issue. The
 * resume offer says so; every other placeholder is unchanged.
 */
export function issueClosedPlaceholder(state: ComposerState): string {
  return state.placeholder === RESUME_PLACEHOLDER
    ? 'Message the agent to resume it — the issue stays closed…'
    : state.placeholder
}

export function composerState(input: {
  session:
    | (Pick<
        SessionView,
        'status' | 'resumable' | 'agentState' | 'queuedMessageCount' | 'stoppedAt'
      > & {
        readonly archived?: boolean
      })
    | undefined
  headless: boolean
  turnRunning: boolean
  compact: boolean
  /** PHONE ONLY (POD-2471): present, the phone's waking rule
   *  ({@link phoneSessionWaking}) decides; web omits it and keeps {@link sessionWaking}. */
  phoneWakeRequestedAt?: number | null
}): ComposerState {
  const { session, headless, turnRunning, compact } = input
  // Archive is retirement, not another parked state. In particular, an
  // archived session may still carry the resume ref that made its final park
  // lossless; that capability must not turn a send into an implicit unarchive.
  const archived = session?.archived === true
  const terminalError =
    session?.agentState?.phase === 'errored' && session.agentState.error?.retryable === false
      ? session.agentState.error
      : undefined
  // POD-4800: a reconnecting session (its machine's link is down, ADR 12 D1)
  // is still `live`: transport state, not a stopped session. The server queues
  // the send durably and forwards it when the daemon re-attaches, so the
  // composer routes straight through (route `session`) instead of refusing with
  // "Session is not running" exactly in the window the send must survive. The
  // bubble then reads queued, never failed-or-nothing.
  const sendable =
    !archived && !terminalError && (session?.status === 'live' || session?.status === 'starting')
  const canResume =
    !archived &&
    !terminalError &&
    (session?.status === 'hibernated' ||
      (session?.status === 'exited' && session?.resumable === true))
  // A wake already in flight (POD-762). The composer stays open — a second
  // message queues behind the first — but it must not keep offering to do the
  // thing it is already doing.
  const waking =
    'phoneWakeRequestedAt' in input
      ? phoneSessionWaking(session, false, input.phoneWakeRequestedAt)
      : sessionWaking(session)
  // Headless: PTY status is meaningless — a send goes whenever no turn is
  // running (a turn is one queued unit; the server rejects overlap anyway).
  const deliverable = headless ? !archived && !turnRunning : sendable || canResume
  const placeholder = headless
    ? archived
      ? 'Session is archived.'
      : turnRunning
        ? 'Agent is working. Stop it to interject…'
        : compact
          ? // The fresh-thread box says this too. It is ONE box either side of the
            // first turn, so its statement of scope must not change under the
            // operator at the moment they start using it (POD-516 R3).
            'Ask across all tasks…'
          : 'Message the agent…'
    : archived
      ? 'Session is archived.'
      : terminalError
        ? asSentences(formatAgentError(terminalError), agentErrorRecoveryInstruction(terminalError))
        : waking
          ? 'Waking the agent. Your message will queue…'
          : sendable
            ? 'Message the agent…'
            : canResume
              ? RESUME_PLACEHOLDER
              : 'Session is not running.'
  return {
    deliverable,
    sendable,
    canResume,
    placeholder,
    ...(archived || (!headless && terminalError) ? { refusalReason: placeholder } : {}),
  }
}

/** The superagent thread an embedded (headless) chat fronts. */
export interface SuperThreadRef {
  readonly threadId: ThreadId
  readonly kind: 'global' | 'btw' | 'concierge'
  readonly repoPath?: string
}

/**
 * Where a composed send goes — decided ONCE, as data, before any mutation is
 * composed.
 *
 * `refused` is the multi-user arm and it is the reason this is a route rather
 * than an `if` inside the send handler. Per doc §3.1.6 S2 superagent threads are
 * per-user and private; per §3.1.5 acting on one you cannot see must fail
 * IDENTICALLY to acting on an id that never existed. Both cases produce the same
 * `refused` with the same reason string, so the client cannot be used to ask
 * "does this thread exist?". The Authority re-decides at apply either way — this
 * is UX gating, not authorization.
 */
export type ChatSendRoute =
  | { readonly kind: 'session'; readonly sessionId: SessionId }
  | { readonly kind: 'resume'; readonly sessionId: SessionId }
  | { readonly kind: 'superagent-turn'; readonly threadId: ThreadId }
  | { readonly kind: 'concierge'; readonly repoPath: string }
  | { readonly kind: 'refused'; readonly reason: string }

/** The one refusal string every unreachable-thread path uses. A second wording
 *  anywhere would re-open the oracle this exists to close. */
export const UNKNOWN_THREAD_REFUSAL = 'That conversation is not available.'

export function chatSendRoute(input: {
  sessionId: SessionId
  headless: boolean
  superThread: SuperThreadRef | undefined
  composer: Pick<ComposerState, 'sendable' | 'canResume' | 'refusalReason'>
  /** The signed-in principal's OWN thread ids. A thread absent from this set is
   *  either someone else's or nonexistent, and the route may not tell them
   *  apart. Undefined = the client holds no roster (older peers), in which case
   *  the server remains the only gate and the route does not pretend otherwise. */
  ownThreadIds?: ReadonlySet<string>
}): ChatSendRoute {
  const { sessionId, headless, superThread, composer, ownThreadIds } = input
  if (composer.refusalReason) return { kind: 'refused', reason: composer.refusalReason }
  if (headless && superThread) {
    if (ownThreadIds !== undefined && !ownThreadIds.has(superThread.threadId)) {
      return { kind: 'refused', reason: UNKNOWN_THREAD_REFUSAL }
    }
    if (superThread.kind === 'concierge' && superThread.repoPath) {
      return { kind: 'concierge', repoPath: superThread.repoPath }
    }
    return { kind: 'superagent-turn', threadId: superThread.threadId }
  }
  if (composer.sendable) return { kind: 'session', sessionId }
  if (composer.canResume) return { kind: 'resume', sessionId }
  return { kind: 'refused', reason: composer.refusalReason ?? 'Session is not running.' }
}

// ---------------------------------------------------------------------------
// The offer bar and the working indicator.
// ---------------------------------------------------------------------------

/** The live offer for this session, unless a button click just consumed it
 *  (optimistic hide until the server's cleared meta arrives). Headless superagent
 *  threads never show one. */
export function visibleOffer(input: {
  session: Pick<SessionView, 'offer'> | undefined
  headless: boolean
  dismissedOfferAt: string | null
}): SessionView['offer'] | null {
  const { session, headless, dismissedOfferAt } = input
  if (headless || !session?.offer) return null
  return session.offer.createdAt === dismissedOfferAt ? null : session.offer
}

/**
 * The working indicator.
 *
 * Headless follows TURN BOUNDARIES rather than PTY-derived agent state, because
 * there is no PTY: the streamed overlay row carries the detail and this is only
 * the one-line badge above the composer.
 */
export function chatActivityState(input: {
  session: Parameters<typeof chatActivity>[0]
  headless: boolean
  turnRunning: boolean
  justSent: boolean
  /** PHONE ONLY (POD-2471): see {@link composerState}. */
  phoneWakeRequestedAt?: number | null
}): ChatActivity | null {
  const { session, headless, turnRunning, justSent } = input
  if (!headless)
    return 'phoneWakeRequestedAt' in input
      ? phoneChatActivity(session, justSent, undefined, input.phoneWakeRequestedAt)
      : chatActivity(session, justSent)
  if (turnRunning) return { label: 'Working…', tone: 'working' }
  if (justSent) return { label: 'Sending', tone: 'idle', transient: 'just-sent' }
  return null
}
