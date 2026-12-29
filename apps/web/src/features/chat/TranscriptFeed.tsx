// Chat scroll code: a change here needs `bun run test:chat-scroll` on an agents VM (docs/agents/testing.md).
import {
  type ConversationRetract,
  dismissNoticeHint,
  retractLine,
  retractMessageHint,
  sentToMachineLine,
  type TurnPreview,
  waitingReasonLine,
} from '@podium/client-core/conversation'
import type { SessionView } from '@podium/client-core/session-values'
import { dayMarksByPosition } from '@podium/client-core/transcript-time'
import type {
  ChatActivity,
  ChatBlock,
  ChatRow,
  RenderableRow,
  SessionIssueOutcome,
  TranscriptAttributionTable,
  TranscriptPhase,
  TranscriptSearchState,
} from '@podium/client-core/values'
import {
  activityRowSingletonDisplay,
  attributionForRole,
  isInteractiveTool,
  sessionWaking,
  toolBatchTitles,
} from '@podium/client-core/values'
import type { SessionModel } from '@podium/client-graph/models'
import { MESSAGE_ACCEPTED_LINE } from '@podium/model'
import type { SessionId } from '@podium/model/browser'
import { agentErrorRecoveryInstruction, formatAgentError } from '@podium/model/browser'
import { ArrowUp, Ban, Image as ImageIcon, RotateCcw } from 'lucide-react'
import { Observer, observer } from 'mobx-react-lite'
import type { JSX, RefCallback, UIEventHandler } from 'react'
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { renderMarkdown, sanitizeRenderedMarkdown } from '@/lib/markdown'
import { renderMarkdownUnsafe } from '@/lib/markdown-renderer'
import type { QuoteInput } from '@/lib/quote/quote-sinks'
import { useKnownRefPrefixesVersion } from '@/lib/use-known-ref-prefixes'
import { cn } from '@/lib/utils'
import {
  ChatBlockView,
  type ProcessPosition,
  StableMarkdown,
  type TurnPosition,
} from './ChatBlockView'
import { ItemAttachments } from './ChatUploadThumb'
import type { PendingItem } from './chat'
import { ConversationPresentation } from './conversation-presentation'
import { HistoryReveal, type PrepItem } from './history-reveal'
import type { OpenChatImage } from './ImageLightbox'
import { IssueOutcomeCard } from './IssueOutcomeCard'
import { MetaGlyph } from './MetaGlyph'
import type { MailReply } from './mail-reply'
import { NarrowMessageActions, useNarrowMessageActions } from './message-actions-layout'
import { OlderMessagesNote } from './OlderMessagesNote'
import { ThinkingNote } from './ThinkingNote'
import { ToolBatchView } from './ToolBatchView'
import { TranscriptCold } from './TranscriptCold'
import { TranscriptStandby } from './TranscriptStandby'
import { TranscriptTail, trailingRunIsLive } from './TranscriptTail'
import { edgeKey, type RowEdge, TranscriptWindowRow, useTranscriptWindow } from './TranscriptWindow'
import { lineOwnsTail, previewMembers, TurnLineView, turnTail } from './TurnLineView'
import { transcriptComputeClient } from './transcript-compute-client'
import { NO_FACE, rowFace } from './transcript-row-face'
import { rowTimestamp } from './transcript-time'
import {
  type FoldLine,
  foldLayout,
  isProcessRow,
  NO_FOLDS,
  TurnFoldState,
  type TurnFolds,
  turnFolds,
} from './turn-fold'
import { PresentedTurn } from './turn-line-model'
import type { ChatSurface } from './use-chat-layout'
import {
  PreviewDrawn,
  rowIdentity,
  useFeedArrivals,
  usePreviewHandOvers,
} from './use-feed-arrivals'

export { isProcessRow } from './turn-fold'

/** Pending text uses the same sanitized Markdown and link handling as history. */
const PendingMarkdown = memo(function PendingMarkdown({
  text,
  sessionId,
  cwd,
  openFile,
}: {
  text: string
  sessionId: SessionId
  cwd: string
  openFile: (sessionId: SessionId, path: string) => void
}): JSX.Element {
  const refPrefixesVersion = useKnownRefPrefixesVersion()
  // biome-ignore lint/correctness/useExhaustiveDependencies: renderMarkdown reads the ref-prefix registry.
  const html = useMemo(() => renderMarkdown(text), [text, refPrefixesVersion])
  return <StableMarkdown html={html} sessionId={sessionId} cwd={cwd} openFile={openFile} />
})

/** Render a live partial through the same worker boundary as settled messages. */
function StreamingMarkdown({ text }: { text: string }): JSX.Element {
  const client = transcriptComputeClient()
  const [computed, setComputed] = useState<{ text: string; unsafeHtml: string } | null>(null)

  useEffect(() => {
    if (!client.usesWorker) return
    let cancelled = false
    // Provider deltas can arrive token by token. Wait for a short quiet edge so
    // superseded partials do not fill the shared worker queue ahead of settled
    // transcript indexing and search requests.
    const timer = window.setTimeout(() => {
      void client.computeMarkdown(text, renderMarkdownUnsafe).then(
        (unsafeHtml) => {
          if (!cancelled) setComputed({ text, unsafeHtml })
        },
        () => {
          if (!cancelled) setComputed({ text, unsafeHtml: renderMarkdownUnsafe(text) })
        },
      )
    }, 80)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [client, text])

  if (!client.usesWorker) {
    return (
      <div
        className="chat-md chat-md--streaming opacity-80"
        data-testid="streaming-text"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: renderMarkdown sanitizes its result
        dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }}
      />
    )
  }

  const unsafeHtml = computed?.text === text ? computed.unsafeHtml : undefined
  if (unsafeHtml === undefined) {
    return (
      <div
        className="chat-md chat-md--streaming whitespace-pre-wrap opacity-80"
        data-testid="streaming-text"
      >
        {text}
      </div>
    )
  }
  return (
    <div
      className="chat-md chat-md--streaming opacity-80"
      data-testid="streaming-text"
      // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized below on the browser thread
      dangerouslySetInnerHTML={{ __html: sanitizeRenderedMarkdown(unsafeHtml) }}
    />
  )
}

/**
 * TURN STRUCTURE (POD-376). Thirty-one blocks used to render as thirty-one
 * siblings at one uniform gap: a one-line aside and a four-minute thirteen-call
 * run were spaced identically, and an exchange had no start and no end.
 *
 * The rule is proximity, not decoration — no boxes, no separators, no new
 * chrome. Every row falls into one of three relationships with the row above:
 *
 *   open   the operator's prompt. It BEGINS an exchange, so the air goes here —
 *          in front of it, between exchanges, where a reader's eye is looking
 *          for the seam.
 *   bind   machine activity: a work line, a stray tool row, the "Churned for"
 *          divider. It is the consequence of the prose that introduced it and
 *          sits right under it, close enough to read as one unit.
 *   (beat) everything else — prose, the answer, a question addressed to the
 *          reader. Keeps the feed's original rhythm.
 *
 * Because activity rows are most of a long turn, the feed also gets SHORTER:
 * the space comes back out of the middle of exchanges and is spent on their
 * edges, which is the trade the teardown asked for.
 */
export function turnPosition(row: ChatRow): TurnPosition | undefined {
  if (row.kind === 'tools') return 'bind'
  const { item } = row.block
  // A call that addresses the human is not machine activity, whatever its role
  // — it stops the turn and waits, so it keeps its own air.
  if (item.role === 'tool') return isInteractiveTool(item) ? undefined : 'bind'
  if (item.role === 'system' && item.systemKind === 'duration') return 'bind'
  return undefined
}

export function queueIsBlocked(session: SessionView | SessionModel | undefined): boolean {
  const phase = session && 'agentPhase' in session ? session.agentPhase : session?.agentState?.phase
  if (phase !== 'errored') return false
  const error = session && 'agentError' in session ? session.agentError : session?.agentState?.error
  return error?.retryable === false
}
export function queuePositionSuffix(position: number | undefined): string {
  return typeof position === 'number' && Number.isInteger(position) && position > 0
    ? ` · queue position ${position}`
    : ''
}

export function queuedDeliveryLabel(
  session: SessionView | SessionModel | undefined,
  position?: number,
  resumeTimedOut = false,
): string {
  const error = queueIsBlocked(session)
    ? session && 'agentError' in session
      ? session.agentError
      : session?.agentState?.error
    : undefined
  if (error) {
    const instruction = agentErrorRecoveryInstruction(error).replace(/\.$/, '')
    return `blocked · ${formatAgentError(error)} — ${instruction} to send${queuePositionSuffix(position)}`
  }
  const parked = session?.status === 'hibernated' || session?.status === 'exited'
  const label =
    !resumeTimedOut && sessionWaking(session)
      ? 'pending · sends once the agent is up'
      : parked || resumeTimedOut
        ? 'pending · sends when the session resumes'
        : 'pending · sends after this turn'
  return `${label}${queuePositionSuffix(position)}`
}

/** What a bubble says about a retract of it (POD-4776): asked and on its way
 *  to the agent's machine, waiting for that machine, answered too late — typing
 *  had started — or ended with no answer (POD-8292). */
export function retractCaption(
  retract: ConversationRetract,
  session: SessionView | SessionModel | undefined,
): string {
  return retractLine(retract, session?.machineName)
}

/** What a waiting bubble says (POD-8292): why the server cannot hand it on yet,
 *  when it knows, else where the session stands. */
export function waitingCaption(
  p: Pick<PendingItem, 'record' | 'queuePosition' | 'waitingReason'>,
  session: SessionView | SessionModel | undefined,
  resumeTimedOut: boolean,
): string {
  if (p.waitingReason && !queueIsBlocked(session)) {
    return `pending · ${waitingReasonLine(p.waitingReason, session?.machineName)}${queuePositionSuffix(p.queuePosition)}`
  }
  return p.record || queueIsBlocked(session)
    ? queuedDeliveryLabel(session, p.queuePosition, resumeTimedOut)
    : `pending${queuePositionSuffix(p.queuePosition)}`
}

/** What a bubble says when the agent program has the message but its history
 *  does not yet (POD-4885). */
export const ACCEPTED_CAPTION = MESSAGE_ACCEPTED_LINE

/** Take a message back. Shown only while its status still lets a retract win. */
function RetractButton({ onRetract }: { onRetract: () => void }) {
  return (
    <button
      data-pressable
      type="button"
      className="msg-action msg-action--retract"
      aria-label="Retract message"
      title={`Retract message — ${retractMessageHint}`}
      onClick={onRetract}
    >
      <Ban size={12} strokeWidth={1.7} aria-hidden="true" />
    </button>
  )
}

/** Public process narration is visible transcript content, not hidden chain of
 * thought. It includes the assistant's intermediate commentary and the tool
 * activity that commentary introduces, then ends before the final answer. */
export function processPosition(
  row: ChatRow,
  previous: ChatRow | undefined,
): ProcessPosition | undefined {
  if (!isProcessRow(row)) return undefined
  return previous && isProcessRow(previous) ? 'continue' : 'start'
}

/**
 * THE MESSAGES A PERSON SENT THAT ARE NOT HISTORY YET: on their way, waiting
 * behind a turn or for the session to wake, failed, or lost track of. One
 * bubble each, with the delivery state as its caption and the actions that
 * state allows (retract, retry, discard, send again).
 *
 * Its own component because two feeds end with it: the transcript, and a
 * Concertmaster's curated chat (`ConcertmasterFeed`), where a message becomes
 * an entry of the conversation once the agent has it. Extracted from the
 * transcript feed unchanged (POD-7211).
 */
export const PendingBubbles = observer(function PendingBubbles({
  pending,
  session,
  sessionId,
  cwd,
  openFile,
  httpOrigin,
  onOpenImage,
  onRetractQueued,
  onRetryPending,
  onDiscardPending,
  onSendAgain,
  resumeTimedOut = false,
}: {
  pending: readonly PendingItem[]
  session: SessionView | SessionModel | undefined
  sessionId: SessionId
  cwd: string
  openFile: (sessionId: SessionId, path: string) => void
  httpOrigin: string
  onOpenImage: OpenChatImage
  onRetractQueued: (id: string) => Promise<void>
  onRetryPending?: ((id: string) => Promise<void>) | undefined
  onDiscardPending?: ((id: string) => Promise<void>) | undefined
  onSendAgain?: ((id: string) => Promise<void>) | undefined
  /** The session's resume took too long: a waiting bubble stops promising it is coming up. */
  resumeTimedOut?: boolean | undefined
}): JSX.Element {
  return (
    <>
      {pending.map((p) => {
        // Waiting on the server: behind the turn in flight, or for the
        // session to wake. Once handed on toward the agent the bubble keeps
        // the same silence a message in flight keeps everywhere else in this
        // feed (POD-1242), and it leaves when the history entry its record
        // names is on screen (POD-4764).
        const waiting = p.state === 'queued'
        return (
          <div
            key={p.id}
            data-testid={p.record ? 'chat-message-record' : undefined}
            data-delivery={p.record?.status}
            className={cn(
              // An optimistic bubble is the operator opening an exchange, and is
              // spaced like one — otherwise the feed's rhythm changes at the
              // moment the real row replaces it.
              'transcript-row transcript-turn-open',
              // THE MESSAGE IS ON SCREEN BEFORE THE WIRE KNOWS (POD-993). The
              // optimistic row plays the same arrival every landed row plays, so
              // pressing send reads as the message MOVING into the conversation
              // rather than as a row appearing where there wasn't one. The real
              // row replaces it in the same place, at the same measure, and the
              // swap is invisible.
              'transcript-pending transcript-arrive-bubble',
              (p.state === 'failed' || p.state === 'unknown') && 'transcript-pending--failed',
            )}
          >
            <div className="transcript-rail transcript-rail--none" aria-hidden="true" />
            <div className="transcript-body transcript-you">
              <div
                className={cn('transcript-you-bubble', waiting && 'transcript-you-bubble--queued')}
              >
                <div className="transcript-you-body">
                  <PendingMarkdown
                    text={p.text}
                    sessionId={sessionId}
                    cwd={cwd}
                    openFile={openFile}
                  />
                  {p.files && p.files.length > 0 ? (
                    <ItemAttachments
                      sessionId={sessionId}
                      attachments={p.files.map((file) => ({
                        id: file.attachmentId,
                        filename: file.path,
                        kind: file.kind ?? 'file',
                      }))}
                      tags={[]}
                      httpOrigin={httpOrigin}
                      onOpenImage={onOpenImage}
                    />
                  ) : (
                    p.tags &&
                    p.tags.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {p.tags.map((tag, i) => (
                          <span
                            // biome-ignore lint/suspicious/noArrayIndexKey: optimistic tags never reorder.
                            key={`${tag.kind}-${i}`}
                            className="inline-flex items-center gap-1 rounded border border-input px-[7px] py-0.5 text-[11px] text-muted-foreground"
                          >
                            <ImageIcon size={12} aria-hidden="true" />
                            {tag.label ?? tag.kind}
                          </span>
                        ))}
                      </div>
                    )
                  )}
                </div>
              </div>
              {/* THE DELIVERY STATE IS THE CARD'S OWN CAPTION (POD-993) — no voice
    label, because the side already said who spoke.

    A message in flight says NOTHING here: the breath at the end of
    the feed is already the "this is happening" signal, and a second
    one under the card would be the same fact twice, competing with
    it. Only the states the tail cannot express get a caption —
    waiting behind another turn, not arriving, and not knowing; and,
    since delivery is a machine command, which machine holds it
    (POD-8292).

    The word is PENDING, not "queued" — one noun for every
    not-yet-delivered bubble, whatever parked it (a hibernated
    session, a turn already in flight, a server that queued it). */}
              {p.state === 'interrupted' || p.state === 'retracted' ? (
                <div className="msg-foot" data-side="right">
                  <span className="transcript-delivery">{p.state}</span>
                </div>
              ) : p.state !== 'failed' &&
                p.state !== 'unknown' &&
                (waiting ||
                  p.state === 'accepted' ||
                  p.atMachine ||
                  p.retractable ||
                  p.retract ||
                  p.retractError) ? (
                <div className="msg-foot" data-side="right">
                  {p.retract ? (
                    <span className="transcript-delivery" data-testid="retract-state">
                      {retractCaption(p.retract, session)}
                    </span>
                  ) : p.state === 'accepted' ? (
                    // The agent program has it, its history not yet (POD-4885):
                    // a fact the breath at the tail cannot say, so it gets words.
                    <span className="transcript-delivery" data-testid="delivery-accepted">
                      {ACCEPTED_CAPTION}
                    </span>
                  ) : p.atMachine ? (
                    // Its session's machine holds it (POD-8292): the hop the
                    // breath at the tail cannot name.
                    <span className="transcript-delivery" data-testid="delivery-at-machine">
                      {sentToMachineLine(session?.machineName)}
                    </span>
                  ) : waiting ? (
                    <span className="transcript-delivery">
                      {waitingCaption(p, session, resumeTimedOut)}
                    </span>
                  ) : null}
                  {p.retractError && (
                    <span className="transcript-delivery transcript-delivery--error">
                      {`couldn't retract — ${p.retractError}`}
                    </span>
                  )}
                  {p.retractable && <RetractButton onRetract={() => void onRetractQueued(p.id)} />}
                </div>
              ) : p.state === 'failed' || p.state === 'unknown' ? (
                <div className="msg-foot" data-side="right">
                  <span className="transcript-delivery transcript-delivery--error">
                    {p.state === 'unknown'
                      ? 'not confirmed — it may or may not have arrived'
                      : (p.failure ?? 'not delivered')}
                  </span>
                  {p.retract && (
                    <span className="transcript-delivery" data-testid="retract-state">
                      {retractCaption(p.retract, session)}
                    </span>
                  )}
                  {p.retractable && <RetractButton onRetract={() => void onRetractQueued(p.id)} />}
                  {p.retractError && (
                    <span className="transcript-delivery transcript-delivery--error">
                      {`couldn't retract — ${p.retractError}`}
                    </span>
                  )}
                  {p.notice !== undefined
                    ? // THE SERVER HOLDS THIS MESSAGE AND SAYS IT DID NOT ARRIVE (or
                      // cannot say). Never a resend of it: "send again" puts its
                      // words back in the composer and the person sends them as a
                      // NEW message by choice — for an unknown one knowing it may
                      // already be there.
                      onSendAgain && (
                        <button
                          data-pressable
                          type="button"
                          className="msg-action"
                          aria-label={
                            p.notice === 'unknown'
                              ? 'Send again — it may already have arrived'
                              : 'Send again'
                          }
                          title={
                            p.notice === 'unknown'
                              ? 'Review in the composer before sending again — it may already have arrived'
                              : 'Review in the composer before sending again'
                          }
                          onClick={() => void onSendAgain(p.id)}
                        >
                          <RotateCcw size={12} strokeWidth={1.7} aria-hidden="true" />
                        </button>
                      )
                    : // THE SAME MESSAGE AGAIN (POD-4762), never a new one: the
                      // retry re-issues the entry the app still holds, under the id
                      // the server would recognise if the first attempt had in fact
                      // arrived. Withheld when the server refused these words,
                      // because the same words would be refused again.
                      p.retryable !== false &&
                      onRetryPending && (
                        <button
                          data-pressable
                          type="button"
                          className="msg-action"
                          aria-label="Retry sending message"
                          title="Retry sending message"
                          onClick={() => void onRetryPending(p.id)}
                        >
                          <RotateCcw size={12} strokeWidth={1.7} aria-hidden="true" />
                        </button>
                      )}
                  {onDiscardPending && (
                    <button
                      data-pressable
                      type="button"
                      className="msg-action msg-action--retract"
                      aria-label={p.notice !== undefined ? 'Dismiss' : 'Discard unsent message'}
                      title={
                        p.notice !== undefined
                          ? `Dismiss — ${dismissNoticeHint}`
                          : 'Discard unsent message'
                      }
                      onClick={() => void onDiscardPending(p.id)}
                    >
                      <MetaGlyph name="close" />
                    </button>
                  )}
                </div>
              ) : null}
            </div>
          </div>
        )
      })}
    </>
  )
})

/**
 * THE FEED (POD-405) — the scrollable transcript body and everything that rides
 * below it: the optimistic bubbles, the restored queued rows, turn previews
 * and the working indicator.
 *
 * Every decision it renders arrives already made. `phase` says whether to show
 * the loader, the empty copy or rows; `rows` is the derived render window
 * including the sticky continuation, with ABSOLUTE indices; `search` says which
 * row is highlighted and which are dimmed. The component's own job is the DOM
 * and the scroll container — the two things a slice cannot own.
 *
 * WHY `phase` HAS NO 'gone' BRANCH HERE. An evicted session (POD-1077) never
 * reaches this component: the shell leaves the view instead, with no tombstone,
 * no toast and no removal animation, because an eviction is a visibility change
 * and not a deletion. Rendering "this was deleted" for it is the exact defect
 * doc §3.1 names; rendering a spinner forever is the other one.
 */
export interface TranscriptFeedProps {
  chat?: ChatSurface
  resumeTimedOut?: boolean

  setScrollerRef: RefCallback<HTMLDivElement>
  setContentRef: RefCallback<HTMLDivElement>
  onScroll: UIEventHandler<HTMLDivElement>
  onPointerUp: () => void
  compact: boolean

  phase: TranscriptPhase
  rows: readonly RenderableRow[]
  blocks?: readonly ChatBlock[]
  blockCount?: number
  /** Unsafe HTML produced by the shared worker; ChatBlockView sanitizes it. */
  markdownHtml: ReadonlyMap<string, string>
  search: TranscriptSearchState
  searchQuery?: string
  /** Absolute row requested by an external transcript deep-link. */
  revealedRow?: number
  moreAbove: boolean
  loadingOlder: boolean
  loadOlder: () => void
  sessionId: SessionId
  cwd: string
  session: SessionView | SessionModel | undefined
  httpOrigin: string
  openFile: (sessionId: SessionId, path: string) => void
  onOpenImage: OpenChatImage
  answerInteractionId?: string
  onAnswerAsk: (answer: import('./AskUserQuestionCard').AskUserQuestionAnswer) => Promise<void>
  livePendingAskIndex: number
  /** A live question the transcript does not carry yet, drawn from agent state.
   *  Rendered at the end of the feed, where the transcript item will appear. */
  pendingAskBlock: ChatBlock | null
  lastAnswerBlockIndex: number
  ctxSeq?: number | null
  collapseContext: boolean
  stickyEnabled: boolean
  isOperatorPromptRow: (row: RenderableRow['row']) => boolean
  pending?: readonly PendingItem[]
  onRetractQueued: (id: string) => Promise<void>
  /** "not sent — retry": the same message, under its own id (POD-4762). */
  onRetryPending?: (id: string) => Promise<void>
  /** "not sent — discard": drop the message the app still holds; on a message
   *  the server says did not arrive, dismiss its notice (POD-4764). */
  onDiscardPending?: (id: string) => Promise<void>
  /** "Send again": the text back in the composer, as a NEW message. */
  onSendAgain?: (id: string) => Promise<void>
  /** The in-progress half of the open turn (POD-2293) — assistant text still
   *  being written and tool calls still running, for driver-backed sessions.
   *  Null for every session that produces no fragments, which is what keeps a
   *  PTY chat byte-identical to what it renders today. */
  turnPreview?: TurnPreview | null
  activity?: ChatActivity | null
  /** Why older messages are missing, in words (POD-9195); null when none are. */
  olderMessages?: string | null
  /** LIVE machine presence for the half-2 banner (POD-4808 review): derived
   *  from session.machineId -> the store's machines list, so it appears when
   *  the machine drops and clears when it returns without any re-read. */
  presenceOfflineMachineName?: string | null
  /** The session's three attribution pairs (doc §3.1.3 A3), derived once by the
   *  slice. Each row picks its pair by role; the objects are stable, so the
   *  memoized block views keep skipping renders. */
  attribution: TranscriptAttributionTable
  /** Verbose mode (POD-376): every run renders already unfolded. Verbose changes
   *  how a run LOOKS, not which rows exist, so it rides down here rather than
   *  through the row derivation. */
  expandRuns?: boolean
  /** Quote a message into the composer (POD-376 per-message actions). Absent →
   *  the Quote action is not offered, which is what a host without a composer
   *  should get rather than a button that does nothing. */
  mailReply?: MailReply | undefined
  onQuote?: (quote: QuoteInput) => void
  /** How the session's issue ended, drawn as the feed's last row (POD-2151). */
  outcome?: SessionIssueOutcome | null
}

export const TranscriptFeed = observer(function TranscriptFeed(
  props: TranscriptFeedProps,
): JSX.Element {
  const {
    setScrollerRef,
    setContentRef,
    onScroll,
    onPointerUp,
    compact,
    phase,
    rows,
    blocks,
    blockCount = blocks?.length ?? 0,
    markdownHtml,
    search,
    revealedRow,
    moreAbove,
    loadingOlder,
    loadOlder,
    sessionId,
    cwd,
    session,
    httpOrigin,
    openFile,
    onOpenImage,
    onAnswerAsk,
    answerInteractionId,
    livePendingAskIndex,
    pendingAskBlock,
    lastAnswerBlockIndex,
    ctxSeq = null,
    collapseContext,
    stickyEnabled,
    isOperatorPromptRow,
    pending = [],
    onRetractQueued,
    onRetryPending,
    onDiscardPending,
    onSendAgain,
    turnPreview = null,
    activity = null,
    olderMessages = null,
    presenceOfflineMachineName,
    attribution,
    expandRuns = false,
    onQuote,
  } = props

  const [localFolds] = useState(() => new TurnFoldState())
  const presentation = props.chat?.view.presentation
  const baseFolds = presentation?.turnFolds ?? turnFolds(rows, isOperatorPromptRow)
  const fallbackSeed =
    !props.chat && baseFolds.trailing?.state !== 'live' ? previewMembers(props)[0] : undefined
  const seedFacts =
    baseFolds.trailing?.state === 'live'
      ? null
      : props.chat && 'previewSeed' in props.chat.view
        ? props.chat.view.previewSeed
        : fallbackSeed
          ? {
              id: fallbackSeed.key,
              role: fallbackSeed.block.item.role,
              toolName: fallbackSeed.block.item.toolName,
            }
          : null
  const seedId = seedFacts?.id,
    seedRole = seedFacts?.role,
    seedToolName = seedFacts?.toolName
  // The preview keeps an item for a frame or more after it lands on the
  // transcript. A seed for a landed item would render a second row under that
  // row's key (POD-9066), so the landed row stands in for it.
  const landedIds = useMemo(() => new Set(rows.map(({ row }) => rowIdentity(row))), [rows])
  const seed = useMemo<RenderableRow | undefined>(
    () =>
      seedId && seedRole && !landedIds.has(seedId)
        ? {
            index: (rows.at(-1)?.index ?? -1) + 1,
            row: {
              kind: 'block',
              blockIndex: -1,
              block: { item: { id: seedId, role: seedRole, toolName: seedToolName, text: '' } },
            },
          }
        : undefined,
    [seedId, seedRole, seedToolName, rows, landedIds],
  )
  const feedRows = useMemo(() => (seed ? [...rows, seed] : rows), [rows, seed])
  const folds = useMemo(
    () => (seed ? turnFolds(feedRows, isOperatorPromptRow) : baseFolds),
    [seed, feedRows, baseFolds, isOperatorPromptRow],
  )
  const foldState = presentation?.folds ?? localFolds
  const foldShape = foldLayout(folds, foldState, [search.activeRow, revealedRow], expandRuns)

  // Which rows LANDED, as opposed to which rows merely rendered — see
  // use-feed-arrivals. Identity is per row and index-free, so paging older
  // messages in above does not read as the whole feed arriving at once.
  const windowKeys = useMemo(
    () => feedRows.map(({ row }) => windowKeyOf(row, folds)),
    [feedRows, folds],
  )
  const sourceKeys = useMemo(() => feedRows.map(({ row }) => rowIdentity(row)), [feedRows])
  const arriving = useFeedArrivals(sourceKeys)
  const handOvers = usePreviewHandOvers()
  const windowScroller = useRef<HTMLDivElement | null>(null)
  const setWindowScroller = useCallback<RefCallback<HTMLDivElement>>(
    (element) => {
      windowScroller.current = element
      return setScrollerRef(element)
    },
    [setScrollerRef],
  )
  const windowing = useTranscriptWindow(
    windowKeys,
    windowScroller,
    `${compact}:${expandRuns}:${collapseContext}:${stickyEnabled}`,
  )
  const searchMatches = useMemo(() => new Set(search.matches), [search.matches])
  // Recomputed with the rows rather than on a clock: "Today" only goes stale at
  // midnight, and by the time it does the next row to land refreshes it.
  // The feed's first row is laid out against the loaded row above it, a shell
  // or a row being prepared: its day mark, seam and turn air then stay the same
  // when older rows enter above it (POD-9018).
  const paged = presentation instanceof ConversationPresentation ? presentation : undefined
  // The shelf needs the prompt of the turn the window starts inside, so the
  // rows put it first. When rows between it and the window's first row are not
  // in the window, it is not that row's neighbour: drawn in flow it sat right
  // above it with the turn's start missing between them, and a reveal pushed
  // them in between later (POD-9198). It is kept for the shelf only, out of
  // flow and out of sight, and the window's first row is laid out against the
  // loaded row really above it.
  const detached =
    feedRows.length > 1 && feedRows[1]!.index > feedRows[0]!.index + 1 ? feedRows[0] : undefined
  const flowRows = useMemo(() => (detached ? feedRows.slice(1) : feedRows), [detached, feedRows])
  const feedContext: ListContext = {
    above: paged?.rowBefore(flowRows[0]?.index),
    top: !moreAbove,
  }
  const dayMarks = useMemo(
    () => marksAfter(feedContext.above, flowRows),
    [feedContext.above, flowRows],
  )
  const detachedList = useMemo(() => (detached ? [detached] : NO_ROWS), [detached])
  const detachedContext: ListContext = {
    above: paged?.rowBefore(detached?.index),
    top: false,
  }
  const detachedMarks = useMemo(
    () => marksAfter(detachedContext.above, detachedList),
    [detachedContext.above, detachedList],
  )
  // What a row shows the row above it (transcript-row-face). The feed reads no
  // row content in its own render: the row above observes it (POD-9198).
  const presentedBlock = (id: string) => presentation?.block(id)
  const faceOf = (
    list: readonly RenderableRow[],
    pos: number,
    shape: ReturnType<typeof foldLayout>,
    rowFolds: TurnFolds,
  ): (() => RowEdge) | undefined => {
    const next = list[pos]
    return next && (() => rowFace(next.row, next.index, shape, rowFolds, presentedBlock))
  }
  const previousFolds = useRef(NO_FOLDS)
  useLayoutEffect(() => {
    previousFolds.current = folds
    foldState.prime()
  }, [folds, foldState])
  const narrowActions = useNarrowMessageActions(windowScroller)
  /** A row's element, from its place in `list`: the feed, or the rows being
   *  prepared above it (POD-9018). */
  // foldLayout builds new line objects on every render. Hand a row the one it
  // had while its fold and state are unchanged, so its memo holds.
  const lines = useRef(new WeakMap<object, FoldLine[]>())
  const steadyLine = (line: FoldLine | undefined): FoldLine | undefined => {
    if (!line) return line
    const known = lines.current.get(line.fold) ?? []
    const same = known.find((k) => k.open === line.open && k.expanded === line.expanded)
    if (same) return same
    lines.current.set(line.fold, [...known, line])
    return line
  }
  const feedRow = (
    list: readonly RenderableRow[],
    pos: number,
    marks: ReadonlyMap<number, string>,
    context: ListContext,
    rowFolds: TurnFolds,
    shape: ReturnType<typeof foldLayout>,
    arrived: boolean,
    revealAnswer: boolean,
  ) => {
    const { row, index } = list[pos]!
    return (
      <TurnFeedRow
        props={props}
        template={row}
        index={index}
        first={pos === 0 && context.top}
        last={list === flowRows && pos === flowRows.length - 1 - (seed ? 1 : 0)}
        previous={pos > 0 ? list[pos - 1]!.row : context.above}
        arrived={arrived}
        dayMark={marks.get(pos)}
        searchMatches={searchMatches}
        hidden={shape.hidden.has(index)}
        line={steadyLine(shape.lines.get(index))}
        foldState={foldState}
        newest={shape.lines.get(index)?.fold === rowFolds.trailing}
        standIn={rowFolds.standIns.has(index)}
        externalAsk={rowFolds.byMember.get(index)?.asks.has(index) === true}
        revealAnswer={revealAnswer}
      />
    )
  }
  // Older rows waiting above the window are rendered and measured off-screen
  // in small slices, then enter the feed as shells of known height.
  const preparing = paged?.preparingRows ?? NO_ROWS
  const prepContext: ListContext = {
    above: paged?.rowBefore(preparing[0]?.index),
    top: preparing[0]?.index === 0 && !paged?.olderExists,
  }
  const prepMarks = useMemo(
    () => marksAfter(prepContext.above, preparing),
    [prepContext.above, preparing],
  )
  const prepShape =
    folds === baseFolds
      ? foldShape
      : foldLayout(baseFolds, foldState, [search.activeRow, revealedRow], expandRuns)
  // The last prepared row sits above the window's first row. Its edge, and so
  // its geometry key, is read when the reveal measures it, not here.
  const prepItems: PrepItem[] = preparing.map(({ row, index }, pos) => {
    const edgeOf =
      faceOf(preparing, pos + 1, prepShape, baseFolds) ?? faceOf(flowRows, 0, foldShape, folds)
    const ownKey = geometryKeyAt(
      preparing,
      pos,
      prepMarks,
      prepContext,
      prepShape,
      isOperatorPromptRow,
    )
    return {
      key: windowKeyOf(row, baseFolds),
      get geometryKey() {
        return `${ownKey}:${edgeKey(edgeOf?.() ?? NO_FACE)}`
      },
      index,
      prompt: paged?.isPromptRow(row) ?? false,
      edgeOf,
      element: feedRow(preparing, pos, prepMarks, prepContext, baseFolds, prepShape, false, false),
    }
  })
  const feed = (
    <div
      data-feed-container=""
      data-compact={compact || undefined}
      className="flex min-h-0 min-w-0 flex-1"
    >
      <div
        // Named so a portalled overlay hanging off a row can find the box it must
        // stay inside. A tooltip's default collision boundary is the VIEWPORT, and
        // the viewport does not stop at the feed — it continues down through the
        // composer, which is how the work-line preview came to cover the prompt
        // box. See WorkLinePreview in ToolBatchView.tsx.
        data-feed-scroller=""
        className={cn(
          // The scrollport is deliberately NOT a flex container. The maintained
          // follow primitive observes the one child below; making that child a
          // shrinkable flex item lets its border box remain viewport-height while
          // descendants overflow it, so ResizeObserver misses message growth even
          // though scrollHeight changed. A plain scrollport + growing content box
          // is the geometry the browser and the observer agree on.
          'min-w-0 flex-1 overflow-x-clip overflow-y-auto overscroll-y-contain',
          // §2.5 feed geometry: 12px/14px padding in the narrow column.
          //
          // THE MEASURE RETURNS, CENTRED (POD-993 round 2). POD-747 removed every
          // cap here, and it was right about what it was fixing: there were two
          // nested caps producing three different right edges inside one pane, with
          // the composer and the tail running full width underneath them. What it
          // put in place — the pane IS the measure — reads well up to about a
          // thousand pixels and then stops: dragged to a 1600px stage the document
          // sets 150-character lines, which is past the width at which the eye can
          // find the start of the next one.
          //
          // So there is ONE cap, and it is on the column rather than on anything
          // inside it: a 74-character measure, centred, with a 32px gutter that wins
          // whenever the pane is narrower than the measure. Every voice obeys it
          // because it is the scroller's own padding — nothing inside sets a width,
          // so the failure POD-747 documented cannot come back. On narrower panes the
          // expression collapses to exactly the flat 32px inset, which is the
          // behaviour of the version this replaces.
          //
          // The feed container already excludes the reading rail. Percentages
          // now resolve against that available width, so the padding subtracts
          // only the measure. The pinned shelf still subtracts the rail from its
          // wider containing block; both resolve to the same column.
          compact
            ? 'px-3.5 pt-3 pb-4'
            : 'px-[max(32px,calc((100%-var(--chat-reading-measure))/2))] pt-[26px] pb-[14px]',
        )}
        ref={setWindowScroller}
        onScroll={onScroll}
        onPointerUp={onPointerUp}
      >
        {/* One observed content column in normal DOM order. `min-h-full` keeps
          the auto-margin spacer working for short conversations. */}
        <div ref={setContentRef} className="feed-column flex min-h-full min-w-0 flex-col">
          {/* A short conversation sits ON the composer instead of stranded at the
          top of an empty scrollport. An auto-margin spacer rather than
          `justify-end`, which makes overflow past the START edge unreachable in
          some engines: this collapses to zero the moment the feed overflows, so
          the scroll math never sees it. Every phase takes it: a state that
          resolves into content must occupy where that content will be (POD-700),
          and the standby's question belongs on the composer it is asking the
          reader to type into rather than centred in a void (POD-746). */}
          <div className="mt-auto" aria-hidden="true" />
          {phase === 'loading' && <TranscriptCold compact={compact} />}
          {phase === 'empty' && (
            <TranscriptStandby session={session} cwd={cwd} olderMessages={olderMessages} />
          )}
          {presenceOfflineMachineName && phase !== 'empty' && phase !== 'loading' && (
            <div
              className="transcript-offline-banner"
              data-testid="transcript-machine-offline"
              role="status"
            >
              <span>{`machine '${presenceOfflineMachineName}' is offline — showing last known transcript.`}</span>
            </div>
          )}
          {/* Top sentinel: only the bounded tail of ROWS is mounted; more exist
          above (windowed-out locally or still on disk). Scrolling here autoloads
          them (onScroll → loadOlder); this is also a manual fallback if the
          scroll trigger is missed. */}
          {blockCount > 0 && moreAbove && (
            <button
              data-pressable
              type="button"
              onClick={loadOlder}
              disabled={loadingOlder}
              className="transcript-pager"
              aria-live="polite"
            >
              <ArrowUp size={11} aria-hidden="true" />
              <strong>Earlier transcript</strong>
              {/* Both states occupy one box, so the pager keeps its height
                when a page starts or ends loading. On a phone the idle line
                wraps and the loading one does not; the change moved a reader
                held at the top (POD-9018). */}
              <span style={{ display: 'inline-grid' }}>
                <span
                  style={{ gridArea: '1 / 1', visibility: loadingOlder ? 'visible' : 'hidden' }}
                >
                  loading…
                </span>
                <span
                  style={{ gridArea: '1 / 1', visibility: loadingOlder ? 'hidden' : 'visible' }}
                >
                  loads automatically · click to retry
                </span>
              </span>
            </button>
          )}
          {blockCount > 0 && !moreAbove && <OlderMessagesNote note={olderMessages} />}
          {/* A harness that records no thinking says so once, at the start (POD-9063). */}
          {blockCount > 0 && !moreAbove && <ThinkingNote agentKind={session?.agentKind} />}
          {/* One list, so a detached prompt that joins the flow keeps its row. */}
          {feedRows.map(({ row, index }, at) => {
            const alone = at === 0 && detached !== undefined
            const list = alone ? detachedList : flowRows
            const pos = alone ? 0 : detached ? at - 1 : at
            const marks = alone ? detachedMarks : dayMarks
            const context = alone ? detachedContext : feedContext
            // The row below in the DOM: a detached prompt's is the flow's first.
            const edgeOf = faceOf(flowRows, alone ? 0 : pos + 1, foldShape, folds)
            return (
              <TranscriptWindowRow
                key={windowKeys[at]}
                window={windowing}
                rowKey={windowKeys[at]!}
                index={index}
                folded={foldShape.hidden.has(index)}
                detached={alone}
                prompt={isOperatorPromptRow(row)}
                edgeOf={edgeOf}
                geometryKey={`${geometryKeyAt(
                  list,
                  pos,
                  marks,
                  context,
                  foldShape,
                  isOperatorPromptRow,
                )}${alone ? ':detached' : ''}`}
              >
                {(remounted) =>
                  feedRow(
                    list,
                    pos,
                    marks,
                    context,
                    folds,
                    foldShape,
                    !remounted && arriving.has(rowIdentity(row)) && !handOvers.handedOver(row),
                    foldState.primed &&
                      folds.endings.has(index) &&
                      (arriving.has(rowIdentity(row)) || previousFolds.current.byMember.has(index)),
                  )
                }
              </TranscriptWindowRow>
            )
          })}
          <Observer>
            {() => (
              <PendingBubbles
                pending={props.chat?.view.pending ?? props.pending ?? []}
                session={props.chat?.view.session ?? props.session}
                sessionId={sessionId}
                cwd={cwd}
                openFile={openFile}
                httpOrigin={httpOrigin}
                onOpenImage={onOpenImage}
                onRetractQueued={onRetractQueued}
                onRetryPending={onRetryPending}
                onDiscardPending={onDiscardPending}
                onSendAgain={onSendAgain}
                resumeTimedOut={props.resumeTimedOut}
              />
            )}
          </Observer>
          <Observer>
            {() => {
              // A live fold line owns the in-flight CALLS; streaming text is
              // the agent's words and renders here, below it (POD-6258).
              const foldOwnsCalls =
                folds.trailing?.state === 'live' || folds.trailing?.state === 'paused'
              const fullPreview = props.chat?.view.preview ?? props.turnPreview
              const turnPreview =
                foldOwnsCalls && fullPreview
                  ? {
                      ...fullPreview,
                      items: fullPreview.items.filter((item) => item.kind === 'text'),
                    }
                  : fullPreview
              return (
                <>
                  <PreviewDrawn
                    identities={turnPreview?.items.map((item) => item.itemId) ?? []}
                    handOvers={handOvers}
                  />
                  {/* THE IN-PROGRESS TURN (POD-2293), in the position its durable items will
          occupy. Each row disappears when the item carrying its identity lands
          in the window — the conversation retires it in the same action
          (POD-9049), so a row still drawn here is one the window does not have
          yet, and the landed row takes its place without an arrival lift.

          Deliberately LIGHTER than the blocks below it: assistant text renders
          through StreamingMarkdown, and a
          running tool is one muted line rather than a ToolBlock. A preview row
          that looked identical to a finished one would be claiming a result it
          does not have. */}
                  {turnPreview && turnPreview.items.length > 0 && (
                    <div className="transcript-row" data-turn-preview>
                      <div className="transcript-rail transcript-rail--none" aria-hidden="true" />
                      <div className="transcript-body">
                        {turnPreview.items.map((item) =>
                          item.kind === 'text' ? (
                            <StreamingMarkdown key={item.itemId} text={item.text} />
                          ) : item.kind === 'thinking' ? null : (
                            <div
                              key={item.itemId}
                              className="mt-1 text-xs text-muted-foreground italic"
                              data-turn-preview-tool
                            >
                              {item.item.toolName ?? 'tool'}
                              {item.item.toolInput ? ` ${item.item.toolInput}` : ''}
                            </div>
                          ),
                        )}
                      </div>
                    </div>
                  )}
                </>
              )
            }}
          </Observer>
          {/* The question Claude Code has not written down yet (POD-1273). A
          pending AskUserQuestion reaches the hook channel immediately but the
          transcript only once it RESOLVES, so for the whole time the agent is
          waiting there is no item to render — the state carries the ask instead
          and the same card draws it here, at the end of the feed where the item
          itself will land. It disappears on answer, when the session leaves
          `needs_user`; the transcript item then arrives on its own clock and
          stands as history. */}
          {pendingAskBlock && (
            <ChatBlockView
              block={pendingAskBlock}
              index={rows.length}
              markdownHtml={markdownHtml}
              highlighted={false}
              dimmed={false}
              sessionId={sessionId}
              cwd={cwd}
              openFile={openFile}
              httpOrigin={httpOrigin}
              onOpenImage={onOpenImage}
              askLivePending={true}
              onAnswerAsk={onAnswerAsk}
              answerInteractionId={answerInteractionId}
              collapseContext={collapseContext}
              compact={compact}
              attribution={attributionForRole(attribution, 'tool')}
            />
          )}
          {props.outcome && <IssueOutcomeCard outcome={props.outcome} />}
          {/* Where the transcript ENDS: the single live-status owner. Tool rows
          can refine its wording but never replace it.

          THE SLOT STANDS WHETHER OR NOT A TAIL IS DUE (POD-1290 follow-up).
          The tail remounts on every phase change (key={kind}, the morph) and
          is absent entirely when idle — both right visually, and each one a
          height change at the very bottom of a pinned feed, which in release
          Safari paints as a small hop: the compositor shows a frame of the
          old offset before the corrective write lands, and an unmount invites
          the engine to clamp up by the vanished height first. The slot never
          changes size (min-height covers the tallest variant, styles.css), so
          phase changes and idle transitions move NO geometry — and as the
          feed's permanent last child it avoids bottom-geometry churn. */}
          <Observer>
            {() => {
              const { activity: tailActivity, session, lastRow, since } = turnTail(props)
              const inline = lineOwnsTail(
                folds.trailing ? foldShape.lines.get(folds.trailing.start) : undefined,
                props,
              )
              // The issue outcome is the ending (POD-2151): a stop keeps the agent's
              // last state (a retryable error, an interrupt), which must not trail it.
              // Only a wake the operator just asked for speaks after it.
              const outcomeOwnsEnd =
                props.outcome != null &&
                tailActivity?.tone !== 'working' &&
                tailActivity?.transient !== 'just-sent'
              return (
                <div
                  className={cn('feed-tail-slot', inline && 'feed-tail-slot--inline')}
                  data-testid="feed-tail-slot"
                >
                  {(phase === 'ready' || tailActivity?.tone === 'working') && !outcomeOwnsEnd && (
                    <TranscriptTail
                      activity={tailActivity}
                      since={since}
                      session={session}
                      lastRow={lastRow}
                      inline={inline}
                    />
                  )}
                </div>
              )
            }}
          </Observer>
        </div>
      </div>
      {paged && (
        <HistoryReveal
          presentation={paged}
          windowing={windowing}
          scroller={windowScroller}
          items={prepItems}
        />
      )}
    </div>
  )
  return <NarrowMessageActions.Provider value={narrowActions}>{feed}</NarrowMessageActions.Provider>
})

const NO_ROWS: readonly RenderableRow[] = []
/** The window key of a row: a folded turn's line keeps its fold's key. */
function windowKeyOf(row: ChatRow, folds: TurnFolds): string {
  const fold = folds.byStart.get(rowIdentity(row))
  return fold && !(row.kind === 'tools' && row.blocks[0]?.item.role === 'user')
    ? `turn:${fold.key}`
    : rowIdentity(row)
}
/** What a list of rows is laid out against: the loaded row above its first
 *  row, and whether that first row opens the transcript. */
interface ListContext {
  above: ChatRow | undefined
  top: boolean
}
/** Day marks by position in `list`, judged against the row above it. */
function marksAfter(
  above: ChatRow | undefined,
  list: readonly RenderableRow[],
): ReadonlyMap<number, string> {
  const now = new Date()
  if (!above) return dayMarksByPosition(list, now, ({ row }) => rowTimestamp(row))
  const marks = dayMarksByPosition([above, ...list.map(({ row }) => row)], now, rowTimestamp)
  return new Map([...marks].filter(([at]) => at > 0).map(([at, mark]) => [at - 1, mark]))
}
/** What a row's height depends on beyond its own content: its day mark, its
 *  seam with the row above and the row below, and its fold state. */
function geometryKeyAt(
  list: readonly RenderableRow[],
  pos: number,
  marks: ReadonlyMap<number, string>,
  context: ListContext,
  shape: ReturnType<typeof foldLayout>,
  isPrompt: (row: ChatRow) => boolean,
): string {
  const { row, index } = list[pos]!
  const line = shape.lines.get(index)
  const previous = pos > 0 ? list[pos - 1]!.row : context.above
  const opens = (pos > 0 || !context.top) && isPrompt(row)
  return `${marks.get(pos) ?? ''}:${opens ? 'open' : turnPosition(row)}:${processPosition(row, previous)}:${shape.hidden.has(index)}:${line?.open}:${line?.fold.key ?? ''}`
}

const TurnFeedRow = observer(function TurnFeedRow({
  line,
  hidden,
  foldState,
  newest,
  standIn,
  revealAnswer,
  externalAsk,
  ...rowProps
}: Parameters<typeof TranscriptRow>[0] & {
  line: FoldLine | undefined
  hidden: boolean
  foldState: TurnFoldState
  newest: boolean
  standIn: boolean
  revealAnswer: boolean
  externalAsk: boolean
}) {
  const { props, template } = rowProps
  const fold = line?.fold
  const presentation = props.chat?.view.presentation
  const model = useMemo(
    () =>
      fold
        ? presentation?.turnFolds?.byStart.has(rowIdentity(template))
          ? presentation.turn(template)
          : new PresentedTurn(template, presentation, fold)
        : undefined,
    [fold, presentation, template],
  )
  if (hidden) return null
  const prefix = model?.prefix ?? []
  const prefixRow: ChatRow | undefined =
    prefix.length && template.kind === 'tools'
      ? {
          ...template,
          blocks: prefix,
          ...toolBatchTitles(prefix),
          blockIndices: props.chat?.view.presentation.blockIndex
            ? prefix.map((block) => props.chat!.view.presentation.blockIndex(block.item.id) ?? -1)
            : template.blockIndices.slice(0, prefix.length),
        }
      : undefined
  const originalRow = (
    <TranscriptRow
      key="row"
      {...rowProps}
      template={prefixRow ?? template}
      forceSnapshot={!!prefixRow}
      revealAnswer={revealAnswer}
    />
  )
  return (
    <>
      {line && !prefixRow && rowProps.dayMark && (
        <div className="transcript-daymark" data-testid="transcript-daymark">
          <span className="transcript-daymark-label">{rowProps.dayMark}</span>
        </div>
      )}
      {(!line || prefixRow) &&
        !standIn &&
        (externalAsk ? (
          <div key="row" className="turn-external-ask" style={{ display: 'contents' }}>
            {originalRow}
          </div>
        ) : (
          originalRow
        ))}
      {line && model && (
        <TurnLineView
          key="turn"
          line={line}
          model={model}
          state={foldState}
          props={props}
          newest={newest}
        />
      )}
      {standIn && <TranscriptRow key="row" {...rowProps} revealAnswer={revealAnswer} standIn />}
    </>
  )
})

const TranscriptRow = observer(function TranscriptRow({
  props,
  template,
  index: idx,
  first,
  last,
  previous,
  arrived,
  dayMark,
  searchMatches,
  forceSnapshot = false,
  revealAnswer = false,
  standIn = false,
}: {
  props: TranscriptFeedProps
  template: ChatRow
  index: number
  /** The row opens the mounted list. Booleans rather than the position, so a
   * batch entering above does not re-render every row below it. */
  first: boolean
  /** The row closes the list, the trailing row the tail's live phrase owns. */
  last: boolean
  previous?: ChatRow
  arrived: boolean
  dayMark?: string
  searchMatches: ReadonlySet<number>
  forceSnapshot?: boolean
  revealAnswer?: boolean
  standIn?: boolean
}) {
  const {
    search,
    revealedRow,
    expandRuns,
    sessionId,
    cwd,
    openFile,
    httpOrigin,
    onOpenImage,
    livePendingAskIndex,
    onAnswerAsk,
    answerInteractionId,
    collapseContext,
    compact,
    lastAnswerBlockIndex,
    stickyEnabled,
    isOperatorPromptRow,
    attribution,
    onQuote,
  } = props
  const ctxSeq = props.chat?.view.ctxSeq ?? props.ctxSeq ?? null
  const markdownHtml = props.chat?.view?.presentation.markdownHtml ?? props.markdownHtml
  const presentation = forceSnapshot ? undefined : props.chat?.view?.presentation
  const base: ChatRow = !presentation
    ? template
    : template.kind === 'block'
      ? { ...template, block: presentation.block(template.block.item.id) ?? template.block }
      : template
  const run = base.kind === 'tools' ? presentation?.run(base.blocks[0]!.item.id) : undefined
  // A LONE NOTE KEEPS ITS OWN ROW (POD-2286). Notes and mail fold into a
  // stretch with the calls around them; on its own, a note reads better as the
  // sender and subject than as "Read a note".
  const singleton = base.kind === 'tools' ? activityRowSingletonDisplay(base, run) : undefined
  const displayRow: ChatRow =
    base.kind === 'tools' && singleton?.asBlock
      ? { kind: 'block', block: singleton.block, blockIndex: base.blockIndices[0] ?? -1 }
      : base
  // One component owns a stretch from its first note onward. Only the display
  // treatment changes when a neighbour arrives, preserving opened note DOM.
  const row = base

  // An operator prompt opens an exchange — except at the very top of the
  // transcript, where the air would only pad the scrollport. While older rows
  // exist above, the first row keeps its air, so its height does not change
  // when they enter (POD-9018).
  const turn: TurnPosition | undefined =
    !first && isOperatorPromptRow(displayRow) ? 'open' : turnPosition(displayRow)
  const process = processPosition(displayRow, previous)
  const identity = rowIdentity(row)
  // THE DAY MARK (POD-701). A per-row clock is ambiguous the moment a
  // session outlives a day, so each date boundary states itself once and
  // resolves every clock beneath it. The leading mark is emitted only when
  // the window does NOT open on today: "Today" over a transcript that is
  // entirely from today is a line that tells the reader nothing.
  // Absolute row index into `rows` keeps minimap/search and
  // [data-block] aligned even for the one-row sticky continuation.
  const rowNode =
    row.kind === 'tools' ? (
      <ToolBatchView
        // A tools row always folds ≥1 block, so [0] and blocks[bi] exist.
        key={identity}
        row={row}
        run={run}
        index={idx}
        highlighted={idx === search.activeRow || idx === revealedRow}
        forceOpen={expandRuns || idx === search.activeRow || idx === revealedRow}
        dimmed={
          search.filtering &&
          !(presentation
            ? presentation.rowMatches(identity)
            : row.blockIndices.some((bi) => searchMatches.has(bi)))
        }
        // Track the trailing call's pending state while the permanent tail
        // owns its live phrase and timer. MOUNT POSITION, not `idx`: `rows`
        // is the bounded trailing window while `idx` is the absolute index.
        live={
          last &&
          trailingRunIsLive(
            props.chat?.view.activity ?? props.activity ?? null,
            presentation?.tailRow(row) ?? row,
          )
        }
        ownsTail={false}
        arrived={arrived}
        turn={turn}
        process={process}
        sessionId={sessionId}
        cwd={cwd}
        openFile={openFile}
      />
    ) : (
      <ChatBlockView
        key={identity}
        block={row.block}
        index={idx}
        markdownHtml={markdownHtml}
        highlighted={idx === search.activeRow || idx === revealedRow}
        dimmed={search.filtering && !searchMatches.has(row.blockIndex)}
        sessionId={sessionId}
        cwd={cwd}
        openFile={openFile}
        httpOrigin={httpOrigin}
        onOpenImage={onOpenImage}
        // AskUserQuestion is its own block-row; light up the one that is the
        // latest unanswered question on a live session (livePendingAskIndex
        // indexes into `blocks`, matched here against the row's blockIndex).
        askLivePending={row.blockIndex === livePendingAskIndex}
        onAnswerAsk={onAnswerAsk}
        answerInteractionId={answerInteractionId}
        collapseContext={collapseContext}
        compact={compact}
        ctxSeq={compact && row.blockIndex === lastAnswerBlockIndex ? ctxSeq : null}
        stickyOperator={stickyEnabled && isOperatorPromptRow(row)}
        attribution={attributionForRole(attribution, row.block.item.role)}
        turn={turn}
        process={process}
        arrived={arrived}
        onQuote={onQuote}
        mailReply={props.chat?.view.reply ?? props.mailReply}
      />
    )
  return (
    <Fragment key={identity}>
      {dayMark && (
        <div className="transcript-daymark" data-testid="transcript-daymark">
          <span className="transcript-daymark-label">{dayMark}</span>
        </div>
      )}
      {standIn || (row.kind === 'block' && row.block.item.answer) ? (
        <div key={`answer:${identity}`} className={cn('tl-answer', revealAnswer && 'is-new')}>
          <div>{rowNode}</div>
        </div>
      ) : (
        rowNode
      )}
    </Fragment>
  )
})
