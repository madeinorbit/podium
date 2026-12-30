import { noThinkingNote } from '@podium/client-core/agent-models'
import {
  type ConversationRetract,
  conversationBubblePosition,
  ThoughtDisclosure,
  type TranscriptActivityRun,
  type TranscriptLog,
  type TurnPreviewMember,
} from '@podium/client-core/conversation'
import {
  type ThoughtHost,
  ThoughtHostContext,
  useActivityDisclosure,
  useMailBody,
} from '@podium/client-core/react'
import { dayKey, dayMarksByPosition } from '@podium/client-core/transcript-time'
import {
  activitySingletonDisplay,
  askQuestionAnswerText,
  askQuestionOutcome,
  type ChatBlock,
  formatClock,
  isOperatorQuestion,
  mcpLabel,
  noteSubject,
  type ParsedEnvelope,
  pointerFallbackBody,
  principalShortName,
  toolBatchTitles,
  toolCallPhrase,
  toolRunElapsedMs,
  toolRunFailures,
} from '@podium/client-core/values'
import type { MailReply } from '@podium/client-graph/mail-reply'
import { streamItemIdOf } from '@podium/harness/browser'
import { machinePathBasename, type TranscriptItem } from '@podium/model'
import * as Haptics from 'expo-haptics'
import { untracked } from 'mobx'
import { observer } from 'mobx-react-lite'
import {
  memo,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  Animated,
  Platform,
  type RefreshControlProps,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import { useLayoutMargin } from '../hooks/useLayoutMargin'
import { useReduceMotion } from '../hooks/useReduceMotion'
import type { RefreshAccessibilityProps } from '../hooks/useRefreshableTab'
import { useTranscriptSearchHistory } from '../hooks/useTranscriptSearchHistory'
import { useAgeNow, useClock } from '../lib/clock-hooks'
import {
  type MobileConversationPresentation,
  MobileTranscriptSearch,
} from '../lib/conversation-presentation'
import { copyText } from '../lib/copy-text'
import { selectsInPlace } from '../lib/prose-selection'
import type { TranscriptAssetContext } from '../lib/transcript-assets'
import {
  appendedTranscriptArrivals,
  buildMobileTranscript,
  envelopePrincipal,
  type MobileTranscriptRow,
  matchMobileTranscript,
  messageContextOf,
  parseAskQuestions,
  positionMobileTranscriptSearch,
  quoteTranscriptText,
  transcriptItemKey,
} from '../lib/transcript-feed'
import {
  color,
  elevation,
  font,
  leading,
  mono,
  monoLabel,
  radius,
  sans,
  space,
  spring,
} from '../theme/theme'
import { ActionSheet, type SheetAction } from './ActionSheet'
import { type AskQuestionAnswer, AskQuestionCard } from './AskQuestionCard'
import { DeliveryFailureMark } from './DeliveryFailureMark'
import { Icon } from './Icon'
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FileText,
  Layers,
  Mail,
  MessageCircleQuestion,
  Square,
  X,
} from './icons'
import { MessageMenu } from './MessageMenu'
import type { MessageAction } from './message-menu.types'
import { PendingDeliveryFailure } from './PendingDeliveryFailure'
import { PendingFiles } from './PendingFiles'
import { PressableScale } from './PressableScale'
import { pendingFailure, pendingMetaLine } from './pending-delivery'
import { QuickNote, useQuickNote } from './QuickNote'
import { RichMarkdown, RichMarkdownInline } from './RichMarkdown'
import { SelectTextSheet } from './SelectTextSheet'
import { SharedFiles } from './SharedFiles'
import { StreamingCaret } from './StreamingCaret'
import { ThoughtRow, ToolCallRow } from './ToolCallRow'
import { TranscriptViewport } from './TranscriptViewport'
import type { TranscriptViewportHandle } from './TranscriptViewport.types'
import { ActivityLine } from './transcript-activity'
import {
  type ExpandedWorkRun,
  isWorkRunChild,
  projectWorkRunRows,
  type WorkRunChild,
  workRunChildId,
  workRunChildKey,
} from './transcript-work-run'
import { WorkingMark } from './WorkingMark'
import { useWorkRunDisclosure, WorkRunDisclosures } from './work-run-disclosure'

/**
 * Flat Field rows (POD-159, adapted for mobile in POD-176): the agent's work
 * lies flat on the chassis; the operator's turns are the only elevated surface.
 * They do NOT stick to the top (POD-338) — a phone viewport is too short to
 * spend a permanent band on a message you already read. Tool runs are muted mono
 * one-liners with per-call ✓/✕ verdicts; the final answer stands out by ink
 * alone (POD-2076); an answered ask collapses to a one-line receipt.
 */
interface PendingRow {
  key: string
  kind: 'pending'
  item: TranscriptItem
  blockIndices: []
  turn: 'open'
  pendingText: string
  pendingTurn: PendingTurn
}

type Row = MobileTranscriptRow | PendingRow

type MessageMenuHandler = (text: string, action?: MessageAction, timeLabel?: string) => void

/** A turn the operator just sent, painted before the server echoes it back —
 *  the phone twin of the desktop chat's optimistic bubble (POD-338). Without it
 *  a send into a parked session looks like nothing happened at all. */
export interface PendingTurn {
  id: string
  /** Existing send instant, so its day mark stays put when the echo arrives. */
  at?: number
  afterTranscriptId?: string | null
  beforeTranscriptId?: string
  /** The PROSE, without the attachment paths that ride with it — the paths are
   *  rendered as files below, exactly as they will be once the server echoes
   *  this turn back. */
  text: string
  /** Files uploaded with this turn, so the bubble shows the screenshot the
   *  operator just attached instead of a bare filename in the text. */
  files?: readonly {
    path: string
    previewUri?: string
    name?: string
    attachmentId?: string
    kind?: 'image' | 'file'
  }[]
  /** Set when the send itself was REJECTED (POD-346). A rejected turn that
   *  keeps saying "sending…" is the worst possible outcome — the phone reads as
   *  broken and the words are lost. The row goes red, names the reason, and
   *  offers the send again. */
  failed?: string
  /** False when the server refused these words, so sending them again as they
   *  are cannot work: the row offers only Discard (POD-4762). */
  retryable?: false
  /** The operator stopped this interaction after sending it. */
  interrupted?: boolean
  /** The server holds it, waiting its turn or for the session to wake. */
  queued?: boolean
  /** Where delivery stands once the send left the phone (POD-4764): handed on
   *  toward the agent (`sent`), taken by the agent program but not yet in its
   *  history (`accepted`, POD-4885), or nobody can say whether it arrived
   *  (`unknown`). Absent while it is still leaving. */
  delivery?: 'sent' | 'accepted' | 'unknown'
  /** The server holds this message and says it did not (or may not have)
   *  arrived: the way on is "Send again" — its words back in the composer, as a
   *  NEW message — or Dismiss, never a resend of this one. */
  notice?: 'failed' | 'unknown'
  /** It can still be taken back. */
  retractable?: boolean
  /** Taken back before the agent's machine started typing it (POD-4776). */
  retracted?: boolean
  /** A retract of it is on its way to the agent's machine (`requested`), waits
   *  for that machine (`waiting-for-machine`), came too late: the machine had
   *  already started typing it (POD-4776), or ended with no answer (`failed`,
   *  POD-8292). */
  retract?: ConversationRetract
  /** Its session's machine holds it (POD-8292). */
  atMachine?: true
  /** Why the server cannot hand it on yet (POD-8292). */
  waitingReason?: string
  /** The session's machine, for the lines that name it (POD-8292). */
  machineName?: string
  /** Why this phone's retract of it did not go through. */
  retractError?: string
}

function shortTime(ts: string | undefined): string | undefined {
  if (!ts) return undefined
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return undefined
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** Exact local instant for the message menu, formatted once for both hosts. */
function messageTimeLabel(ts: string | undefined): string | undefined {
  const date = ts ? new Date(ts) : undefined
  return date && !Number.isNaN(date.getTime())
    ? date.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'long' })
    : undefined
}

function MessageText({
  text,
  style,
  onRefPress,
}: {
  text: string
  style: object
  onRefPress?: ((ref: string) => void) | undefined
}) {
  // Under a finger, selection lives in the message menu's Select text view:
  // selectable text would start a second selection on the same long press.
  return (
    <RichMarkdown
      text={text}
      textStyle={style}
      onRefPress={onRefPress}
      selectable={selectsInPlace()}
    />
  )
}

function EnvelopePrincipalLabel({
  label,
  onRefPress,
}: {
  label: string
  onRefPress?: (ref: string) => void
}) {
  const principal = envelopePrincipal(label)
  return (
    <>
      {principal.pre}
      {principal.ref ? (
        <Text
          style={styles.envelopeRef}
          onPress={onRefPress ? () => onRefPress(principal.ref as string) : undefined}
        >
          {principal.ref}
        </Text>
      ) : null}
      {principal.post}
    </>
  )
}

/** A folded pointer says where it went; its opened well loads the body by ID. */
function envelopeText(envelope: ParsedEnvelope): string {
  return envelope.pointer ? pointerFallbackBody(envelope) : envelope.body
}

/** A note's preview line: the body's first line, or what a pointer stands for. */
function envelopeLine(envelope: ParsedEnvelope): string {
  return noteSubject(envelopeText(envelope))
}

/** The murmur column's clock (board Chat): the shared `m:ss` motion clock,
 *  or nothing when there is no duration to show. */
export function murmurClock(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined
  return formatClock(ms)
}

/**
 * ONE MURMUR LINE (board Chat, POD-2380): a 14pt glyph, one line of tertiary
 * text, and a mono clock at the trailing edge. Tool folds, notes from other
 * agents and the live turn all speak at this volume so the agent's own prose
 * stays the loudest thing in the feed.
 */
function MurmurLine({
  glyph,
  label,
  clock,
  tone = 'quiet',
  expanded,
  accessibilityLabel,
  onPress,
  children,
}: {
  glyph: ReactNode
  label: ReactNode
  clock?: ReactNode
  tone?: 'quiet' | 'live' | 'failed'
  expanded?: boolean
  accessibilityLabel: string
  onPress?: () => void
  children?: ReactNode
}) {
  const line = (
    <>
      <View style={styles.murmurGlyph}>{glyph}</View>
      <Text
        style={[
          styles.murmurText,
          tone === 'live' && styles.murmurLive,
          tone === 'failed' && styles.murmurFailed,
        ]}
        numberOfLines={1}
      >
        {label}
      </Text>
      {typeof clock === 'string' ? (
        <Text style={[styles.murmurClock, tone === 'live' && styles.murmurLive]}>{clock}</Text>
      ) : (
        clock
      )}
    </>
  )
  const header = onPress ? (
    <PressableScale
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ expanded: expanded === true }}
      aria-expanded={expanded === true}
      onPress={onPress}
      scaleTo={0.99}
      hitSlop={MURMUR_SLOP}
      style={({ pressed }) => [styles.murmurLine, pressed && styles.murmurPressed]}
    >
      {line}
    </PressableScale>
  ) : (
    <View style={styles.murmurLine} accessible accessibilityLabel={accessibilityLabel}>
      {line}
    </View>
  )
  return (
    <View style={styles.murmur}>
      {tone === 'live' ? (
        <ActivityLine testID="transcript-live-line">{header}</ActivityLine>
      ) : (
        header
      )}
      {children ? <View style={styles.well}>{children}</View> : null}
    </View>
  )
}

/** The web line is 28 high; the slop makes it a 44 target in the feed's gaps. */
const MURMUR_SLOP = Platform.OS === 'web' ? { top: 8, bottom: 8 } : undefined

const disclosureGlyph = (expanded: boolean) => (
  <Icon as={expanded ? ChevronDown : ChevronRight} size={14} color={color.textMicro} />
)

/**
 * AN ASK WITH NO STRUCTURED INPUT (desktop "Needs your input", POD-376): a
 * Codex / MCP interview or a plan approval. A signal-tinted murmur names the
 * tool and its title; the well holds what came back.
 */
function AskedMurmur({ item, result }: { item: TranscriptItem; result: string | undefined }) {
  const [open, setOpen] = useState(false)
  const plan = /(?:exit.*plan|plan.*approval|approve.*plan)/i.test(
    `${item.toolName ?? ''} ${item.toolTitle ?? ''}`,
  )
  // Answered or dismissed: the row stays as history and asks nobody any more.
  const lead =
    result === undefined
      ? plan
        ? 'Plan ready · needs you'
        : 'Needs your input'
      : plan
        ? 'Plan'
        : 'Asked you'
  const tool = item.toolName ? (mcpLabel(item.toolName) ?? item.toolName) : 'a question'
  const title = item.toolTitle ?? item.toolInput
  const label = title ? `${lead} · ${title}` : `${lead} · ${tool}`
  const body = result?.trim()
  return (
    <MurmurLine
      glyph={
        body ? (
          <Icon as={open ? ChevronDown : ChevronRight} size={14} color={color.needsYouText} />
        ) : (
          <Icon as={MessageCircleQuestion} size={14} color={color.needsYouText} />
        )
      }
      label={<Text style={styles.murmurAsked}>{label}</Text>}
      clock={shortTime(item.ts)}
      expanded={open}
      accessibilityLabel={`${label}, ${tool}`}
      onPress={body ? () => setOpen((value) => !value) : undefined}
    >
      {open && body ? (
        <Text selectable style={styles.wellResult}>
          {body}
        </Text>
      ) : null}
    </MurmurLine>
  )
}

/**
 * SYSTEM ROWS AS MURMURS (desktop ChatBlockView): a compaction is one
 * "Context compacted" line that opens its summary, an interrupt says who
 * stopped the turn and when, and a file changed on disk names the file. Churn
 * and anything else stay a quiet mono line (the board draws none of them).
 */
function SystemMurmur({
  item,
  quietText,
  onRefPress,
}: {
  item: TranscriptItem
  quietText: string
  onRefPress?: ((ref: string) => void) | undefined
}) {
  const [open, setOpen] = useState(false)
  const clock = shortTime(item.ts)
  if (item.event === 'interrupt') {
    return (
      <View testID="interrupted-row" style={styles.systemRow}>
        <MurmurLine
          glyph={<Icon as={Square} size={14} color={color.textMicro} />}
          label="Interrupted by you"
          clock={clock}
          accessibilityLabel={`Interrupted by you${clock ? ` at ${clock}` : ''}`}
        />
      </View>
    )
  }
  if (item.role === 'system' && item.systemKind === 'compaction') {
    const summary = item.text.trim()
    const label = summary
      ? `Context compacted · ${open ? 'Hide' : 'Show'} summary`
      : 'Context compacted'
    return (
      <MurmurLine
        glyph={
          summary ? disclosureGlyph(open) : <Icon as={Layers} size={14} color={color.textMicro} />
        }
        label={label}
        clock={clock}
        expanded={open}
        accessibilityLabel={label}
        onPress={summary ? () => setOpen((value) => !value) : undefined}
      >
        {open ? (
          <RichMarkdown text={summary} textStyle={styles.wellProse} onRefPress={onRefPress} />
        ) : null}
      </MurmurLine>
    )
  }
  if (item.role === 'system' && item.systemKind === 'file-changed') {
    const path = item.toolPaths?.[0]
    const label = `Changed on disk · ${path ? machinePathBasename(path) : 'a file'}`
    return (
      <MurmurLine
        glyph={<Icon as={FileText} size={14} color={color.textMicro} />}
        label={label}
        clock={clock}
        accessibilityLabel={label}
      />
    )
  }
  return (
    <View style={styles.systemRow}>
      <Text style={styles.quiet} numberOfLines={2}>
        {quietText}
      </Text>
    </View>
  )
}

/** Each note menu owns the same body the reader sees, with its delivery time. */
function NoteMessage({
  messageId,
  body,
  ts,
  onHold,
  canQuote,
  children,
}: {
  messageId: string
  body: string
  ts?: string
  onHold?: MessageMenuHandler
  canQuote: boolean
  children: ReactNode
}) {
  if (!onHold) return <>{children}</>
  const timeLabel = messageTimeLabel(ts)
  return (
    <MessageMenu
      messageId={messageId}
      text={body}
      timeLabel={timeLabel}
      canQuote={canQuote}
      onAction={(text, action) => onHold(text, action, timeLabel)}
    >
      {children}
    </MessageMenu>
  )
}

/**
 * A NOTE FROM ANOTHER AGENT, as a murmur (board Chat / ChatReply): who sent it
 * and its first line, opened into the full note. A question addressed to the
 * operator says so and opens with Reply and Quote; Reply turns the composer
 * into a reply to the asker (the web's shared MailReply, POD-2289).
 */
const EnvelopeRow = observer(function EnvelopeRow({
  envelope,
  ts,
  onRefPress,
  mailReply,
  onQuote,
  onHold,
}: {
  envelope: ParsedEnvelope
  onHold?: MessageMenuHandler
  ts?: string | undefined
  onRefPress?: (ref: string) => void
  mailReply?: MailReply | undefined
  onQuote?: ((text: string) => void) | undefined
}) {
  const ask = isOperatorQuestion(envelope)
  const [open, setOpen] = useWorkRunDisclosure(`note:${envelope.id}`)
  const answered = ask && mailReply?.message(envelope.id)?.answered === true
  useEffect(() => {
    if (ask && open) void mailReply?.load(envelope.id).catch(() => {})
  }, [ask, open, mailReply, envelope.id])
  const principal = envelopePrincipal(envelope.from)
  const who = principal.ref ?? principalShortName(envelope.from)
  const summary = ask
    ? answered
      ? 'asked you a question · answered'
      : 'asked you a question'
    : envelopeLine(envelope)
  const content = (
    <MurmurLine
      glyph={ask ? disclosureGlyph(open) : <Icon as={Mail} size={14} color={color.textMicro} />}
      label={
        <>
          <Text style={styles.murmurStrong}>{who}</Text>{' '}
          {ask ? summary : <RichMarkdownInline text={summary} onRefPress={onRefPress} />}
        </>
      }
      clock={shortTime(ts)}
      expanded={open}
      accessibilityLabel={`${open ? 'Close' : 'Open'} note from ${who}: ${summary}`}
      onPress={() => setOpen(!open)}
    >
      {open ? (
        <OpenedEnvelope
          envelope={envelope}
          ts={ts}
          onHold={onHold}
          onRefPress={onRefPress}
          mailReply={mailReply}
          onQuote={onQuote}
        />
      ) : null}
    </MurmurLine>
  )
  return envelope.pointer ? (
    content
  ) : (
    <NoteMessage
      messageId={envelope.id}
      body={envelope.body}
      ts={ts}
      onHold={onHold}
      canQuote={onQuote !== undefined}
    >
      {content}
    </NoteMessage>
  )
})

function PointerEnvelope({
  envelope,
  ...props
}: {
  envelope: ParsedEnvelope
  ts?: string
  onHold?: MessageMenuHandler
  onRefPress?: (ref: string) => void
  mailReply?: MailReply
  onQuote?: (text: string) => void
}) {
  const mail = useMailBody(envelope.id)
  if (mail.status === 'ready')
    return <EnvelopeContents envelope={envelope} body={mail.body} {...props} />
  return (
    <View style={{ gap: space.sm }}>
      <Text style={styles.wellProse}>
        {mail.status === 'loading'
          ? 'Loading…'
          : mail.status === 'denied'
            ? "You can't view this message. Only its sender, recipients and an admin can open it."
            : 'Could not load this message.'}
      </Text>
      {mail.status === 'error' ? (
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel="Retry loading note"
          onPress={mail.retry}
          style={styles.wellButton}
        >
          <Text style={styles.wellButtonText}>Retry</Text>
        </PressableScale>
      ) : null}
    </View>
  )
}

function OpenedEnvelope(props: {
  envelope: ParsedEnvelope
  ts?: string
  onHold?: MessageMenuHandler
  onRefPress?: (ref: string) => void
  mailReply?: MailReply
  onQuote?: (text: string) => void
}) {
  return props.envelope.pointer === 'by-id' ? (
    <PointerEnvelope {...props} />
  ) : (
    <EnvelopeContents {...props} body={envelopeText(props.envelope)} />
  )
}

const EnvelopeContents = observer(function EnvelopeContents({
  envelope,
  body,
  onRefPress,
  mailReply,
  onQuote,
  ts,
  onHold,
}: {
  envelope: ParsedEnvelope
  body: string
  ts?: string
  onHold?: MessageMenuHandler
  onRefPress?: (ref: string) => void
  mailReply?: MailReply
  onQuote?: (text: string) => void
}) {
  const who = envelopePrincipal(envelope.from).ref ?? principalShortName(envelope.from)
  const ask = isOperatorQuestion(envelope)
  const answered = ask && mailReply?.message(envelope.id)?.answered === true
  const replying = mailReply?.active === true && mailReply.target?.id === envelope.id
  const prose = (
    <RichMarkdown
      text={body}
      textStyle={styles.wellProse}
      onRefPress={onRefPress}
      selectable={selectsInPlace()}
    />
  )
  return (
    <>
      {envelope.pointer === 'by-id' ? (
        <NoteMessage
          messageId={envelope.id}
          body={body}
          ts={ts}
          onHold={onHold}
          canQuote={onQuote !== undefined}
        >
          {prose}
        </NoteMessage>
      ) : (
        prose
      )}
      {envelope.to ? (
        <Text style={styles.wellMeta} numberOfLines={1}>
          <EnvelopePrincipalLabel label={envelope.from} onRefPress={onRefPress} />
          {' → '}
          <EnvelopePrincipalLabel label={envelope.to} onRefPress={onRefPress} />
          {envelope.expectsReply ? ' · reply requested' : null}
        </Text>
      ) : null}
      {ask && (mailReply || onQuote) ? (
        <View style={styles.wellActions}>
          {mailReply && !answered ? (
            <PressableScale
              accessibilityRole="button"
              accessibilityLabel={`Reply to ${who}`}
              accessibilityState={{ selected: replying }}
              aria-selected={replying}
              onPress={() => mailReply.start(envelope)}
              style={({ pressed }) => [styles.wellButton, pressed && styles.murmurPressed]}
            >
              <Text style={styles.wellButtonText}>{replying ? 'Replying' : 'Reply'}</Text>
            </PressableScale>
          ) : null}
          {onQuote ? (
            <PressableScale
              accessibilityRole="button"
              accessibilityLabel="Quote in your message"
              onPress={() => onQuote(quoteTranscriptText(body))}
              style={({ pressed }) => [styles.wellButton, pressed && styles.murmurPressed]}
            >
              <Text style={styles.wellButtonText}>Quote</Text>
            </PressableScale>
          ) : null}
        </View>
      ) : null}
      {envelope.machineNote ? <Text style={styles.wellMeta}>{envelope.machineNote}</Text> : null}
    </>
  )
})

function EnvelopeGroup({
  envelopes,
  ts,
  onRefPress,
  mailReply,
  onQuote,
  onHold,
  forceOpen = false,
}: {
  envelopes: readonly ParsedEnvelope[]
  onHold?: MessageMenuHandler
  ts?: string
  onRefPress?: (ref: string) => void
  mailReply?: MailReply
  onQuote?: (text: string) => void
  forceOpen?: boolean
}) {
  const [userOpen, setOpen] = useWorkRunDisclosure(`notes:${envelopes[0]?.id}`)
  const open = userOpen || forceOpen
  const toggle = () => setOpen(!userOpen)
  const notes = envelopes.filter((envelope) => !isOperatorQuestion(envelope))
  const questions = envelopes.filter(isOperatorQuestion)
  const row = (envelope: ParsedEnvelope) => (
    <EnvelopeRow
      key={envelope.id}
      envelope={envelope}
      ts={ts}
      onRefPress={onRefPress}
      mailReply={mailReply}
      onQuote={onQuote}
      onHold={onHold}
    />
  )
  return (
    <>
      {notes.length > 1 ? (
        <MurmurLine
          glyph={disclosureGlyph(open)}
          label={`Read ${notes.length} notes`}
          clock={shortTime(ts)}
          expanded={open}
          accessibilityLabel={`${open ? 'Collapse' : 'Expand'} ${notes.length} notes`}
          onPress={toggle}
        >
          {open ? notes.map(row) : null}
        </MurmurLine>
      ) : (
        notes.map(row)
      )}
      {questions.map(row)}
    </>
  )
}

function MachineContextDisclosure({ item }: { item: TranscriptItem }) {
  const [open, setOpen] = useState(false)
  const block = messageContextOf(item)
  const label = block?.label ?? 'message context'
  return (
    <View>
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel={label}
        // `aria-expanded` beside `accessibilityState`: react-native-web 0.21 reads
        // only the former, so the web build announced no state at all. [POD-1664]
        accessibilityState={{ expanded: open }}
        aria-expanded={open}
        onPress={() => setOpen((value) => !value)}
        style={({ pressed }) => [styles.contextToggle, pressed && styles.contextPressed]}
      >
        <Text style={styles.contextGlyph}>{open ? '▾' : '▸'}</Text>
        <Text style={styles.contextLabel}>{label}</Text>
      </PressableScale>
      {open ? (
        <ScrollView style={styles.contextScroll} nestedScrollEnabled>
          <Text selectable style={styles.contextBody}>
            {block?.context ?? item.text}
          </Text>
        </ScrollView>
      ) : null}
    </View>
  )
}

/**
 * A TOOL FOLD (C1, POD-2380 — the web's POD-6258 fold on the phone). The
 * shared transcript graph groups the calls between two pieces of the agent's
 * text into one run; the line is named by the harness's own summary of those
 * calls when it wrote one, else by their subjects ("Ran git status, read
 * chat.ts"), with the run's clock beside it. A tap opens the calls in a well.
 *
 * LIVE, the trailing run of a working turn is the one live turn line: the
 * moving mark, the call in flight ("Reading transcript-graph.ts") and its
 * running clock, in the moving colour. It settles in place into the fold.
 */
export const ToolsRun = observer(function ToolsRun({
  blocks = [],
  run,
  forceOpen = false,
  viewportDisclosure,
  live = false,
  onRefPress,
  mailReply,
  onQuote,
  onHold,
}: {
  blocks?: ChatBlock[]
  run?: TranscriptActivityRun
  forceOpen?: boolean
  /** The transcript viewport owns child cells; this component draws its header. */
  viewportDisclosure?: { expanded: boolean; toggle: () => void }
  /** The trailing run of a turn that is still working. */
  live?: boolean
  onRefPress?: (ref: string) => void
  mailReply?: MailReply
  onQuote?: (text: string) => void
  onHold?: MessageMenuHandler
}) {
  const disclosure = useActivityDisclosure({ forceOpen })
  const { expanded, toggle } = viewportDisclosure ?? {
    expanded: disclosure.open,
    toggle: disclosure.toggle,
  }
  const failures = run?.failures ?? toolRunFailures(blocks)
  const lastTool = run?.lastTool ?? blocks.findLast((block) => block.item.role === 'tool')
  const inFlight =
    live && lastTool && lastTool.result === undefined && lastTool.item.toolResult === undefined
  const title = inFlight
    ? toolCallPhrase(lastTool.item)
    : live
      ? 'Working'
      : (run?.title ?? toolBatchTitles(blocks).title)
  const label = failures > 0 && !live ? `${title} · ${failures} failed` : title

  return (
    <MurmurLine
      glyph={live ? <WorkingMark size={14} label={null} /> : disclosureGlyph(expanded)}
      label={label}
      clock={<ToolsRunClock run={run} blocks={blocks} live={live} />}
      tone={live ? 'live' : failures > 0 ? 'failed' : 'quiet'}
      expanded={expanded}
      accessibilityLabel={`${expanded ? 'Collapse' : 'Expand'} work run: ${label}`}
      onPress={toggle}
    >
      {expanded && !viewportDisclosure
        ? (run?.blocks ?? blocks).map((b) => {
            const { item } = b
            const display = activitySingletonDisplay(b)
            if (display.kind === 'received-notes')
              return (
                <View key={item.id}>
                  <EnvelopeGroup
                    envelopes={display.batch.envelopes}
                    ts={item.ts}
                    onRefPress={onRefPress}
                    mailReply={mailReply}
                    onQuote={onQuote}
                    onHold={onHold}
                  />
                </View>
              )
            return <ToolCallRow key={item.id} block={b} />
          })
        : null}
    </MurmurLine>
  )
})

/** An addressed observer shapes just the child requested by the viewport. */
const WorkRunChildRow = observer(function WorkRunChildRow({
  child,
  presentation,
  seed,
  transcript,
  sourceIds,
  highlighted,
  found = false,
  dimmed,
  onRefPress,
  mailReply,
  onQuote,
  onHold,
}: {
  child: WorkRunChild
  presentation?: MobileConversationPresentation
  seed?: ChatBlock
  transcript?: Pick<TranscriptLog, 'ids' | 'byId' | 'items'>
  sourceIds?: readonly string[]
  highlighted: boolean
  /** Find's active match is this very child: a thought shows its text. */
  found?: boolean
  dimmed: boolean
  onRefPress?: (ref: string) => void
  mailReply?: MailReply
  onQuote?: (text: string) => void
  onHold?: MessageMenuHandler
}) {
  const block = presentation
    ? presentation.graph.block(child.id)
    : transcript
      ? buildMobileTranscript(
          (sourceIds ?? [child.id])
            .map((id) => transcript.byId.get(id))
            .filter((item): item is TranscriptItem => item !== undefined),
          { includeEmpty: true },
        ).blocks[0]
      : seed
  if (!block) return null
  const display = activitySingletonDisplay(block)
  return (
    <View
      testID="work-run-child"
      nativeID={child.key}
      style={[
        styles.runChild,
        child.first && styles.runChildFirst,
        child.last && styles.runChildLast,
        highlighted && styles.runChildHit,
        highlighted && child.last && styles.runChildHitLast,
        dimmed && styles.searchDim,
      ]}
    >
      {display.kind === 'received-notes' ? (
        <EnvelopeGroup
          envelopes={display.batch.envelopes}
          ts={block.item.ts}
          onRefPress={onRefPress}
          mailReply={mailReply}
          onQuote={onQuote}
          onHold={onHold}
        />
      ) : (
        <ToolCallRow block={block} forceOpen={found} />
      )}
    </View>
  )
})

const ToolsRunClock = observer(function ToolsRunClock({
  run,
  blocks,
  live,
}: {
  run?: TranscriptActivityRun
  blocks: ChatBlock[]
  live: boolean
}) {
  const first = run?.firstBlock ?? blocks[0]
  const lastTool = run?.lastTool ?? blocks.findLast((block) => block.item.role === 'tool')
  const now = useAgeNow(first?.item.ts ?? '', 0, live && first?.item.ts !== undefined, 3_600_000)
  const duration = live
    ? (run?.elapsed(now) ??
      (first && lastTool ? toolRunElapsedMs([first, lastTool], now) : undefined))
    : run?.durationMs ||
      blocks.reduce((total, block) => total + (block.item.durationMs ?? 0), 0) ||
      run?.elapsed()
  const clock = murmurClock(duration || undefined)
  return clock ? <Text style={[styles.murmurClock, live && styles.murmurLive]}>{clock}</Text> : null
})

/** An answered AskUserQuestion, collapsed to "? question — picked" so past
 *  decisions stay auditable without spending attention. */
function AskReceipt({ item }: { item: TranscriptItem }) {
  const skipped = askQuestionOutcome({ item }) === 'skipped'
  const questions = parseAskQuestions(item.toolInputJson)
  const first = questions[0]
  const answer = askQuestionAnswerText({ item })
  const label = skipped ? 'Skipped' : answer ? `Answered: ${answer}` : 'Answered'
  return (
    <View
      style={styles.receipt}
      accessible
      accessibilityLabel={`${skipped ? 'Skipped' : 'Answered'} question: ${first?.question ?? 'Question'}${answer ? ` · ${answer}` : ''}`}
    >
      <Text style={styles.receiptGlyph}>?</Text>
      <Text style={styles.receiptQ} numberOfLines={2}>
        {first?.question ?? item.toolInput ?? 'Question'}
      </Text>
      <Text style={styles.receiptPick} numberOfLines={1}>
        {label}
      </Text>
    </View>
  )
}

export interface TranscriptTailState {
  label: string
  tone: 'working' | 'attention' | 'error' | 'idle'
  since?: string
  waking?: boolean
}

function elapsedSince(since: string | undefined, now: number): string | null {
  if (!since) return null
  const start = Date.parse(since)
  if (Number.isNaN(start)) return null
  const seconds = Math.max(0, Math.floor((now - start) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

export function TranscriptTail({ state }: { state?: TranscriptTailState }) {
  const since =
    state?.label === 'interrupted' || state?.label === 'Sending' ? undefined : state?.since

  if (!state) return null
  // Working with no tool run in flight (thinking, writing): the same one live
  // line a running fold draws, with the turn's own clock.
  if (state.tone === 'working') {
    return (
      <View style={styles.tailWrap}>
        <MurmurLine
          glyph={<WorkingMark size={14} label={null} />}
          label={state.label}
          clock={<TailClock since={since} working />}
          tone="live"
          accessibilityLabel={state.label}
        />
      </View>
    )
  }
  return (
    <View style={styles.tailWrap}>
      <ActivityLine>
        <View style={styles.tail} accessibilityRole="text">
          <Text
            style={[
              styles.tailMark,
              state.tone === 'attention' && styles.tailAttention,
              state.tone === 'error' && styles.murmurFailed,
            ]}
          >
            ●
          </Text>
          <Text style={styles.tailLabel}>{state.label}</Text>
          <TailClock since={since} />
          <View style={styles.tailRule} />
        </View>
      </ActivityLine>
    </View>
  )
}

function TailClock({ since, working = false }: { since?: string; working?: boolean }) {
  const now = useAgeNow(since ?? '', 0, !!since, working ? 3_600_000 : 60_000)
  const start = since ? Date.parse(since) : Number.NaN
  const clock = working
    ? Number.isNaN(start)
      ? undefined
      : murmurClock(Math.max(0, now - start))
    : elapsedSince(since, now)
  return clock ? (
    <Text style={working ? [styles.murmurClock, styles.murmurLive] : styles.tailElapsed}>
      {clock}
    </Text>
  ) : null
}

const DAY_MARK_LOOKBACK = 80

/** Day boundaries inspect a bounded source window without mounting older rows. */
const TranscriptDayMark = observer(function TranscriptDayMark({
  entry,
  index,
  rows,
  suffixRows = [],
  presentation,
  preceding = [],
}: {
  entry: string | Row
  index: number
  rows: readonly (string | Row)[]
  suffixRows?: readonly Row[]
  presentation?: MobileConversationPresentation
  preceding?: readonly Row[]
}) {
  const timestamp = (entry: string | Row | undefined) => {
    const item = typeof entry === 'string' ? presentation?.sourceItem(entry) : entry?.item
    const date = item?.ts ? new Date(item.ts) : undefined
    return date && !Number.isNaN(date.getTime()) ? date : undefined
  }
  const current = timestamp(entry)
  if (!current) return null
  let previous: Date | undefined
  for (let position = preceding.length - 1; position >= 0; position--) {
    previous = timestamp(preceding[position])
    if (previous) break
  }
  const start = Math.max(0, index - DAY_MARK_LOOKBACK)
  for (let position = index - 1; !previous && position >= start; position--) {
    previous = timestamp(
      position < rows.length ? rows[position] : suffixRows[position - rows.length],
    )
    if (previous) break
  }
  // An unknown prefix is not a known date boundary. Undated rows stay transparent.
  if (!previous && start > 0) return null
  if (previous && dayKey(previous) === dayKey(current)) return null
  return <DayMarkLabel dates={previous ? [previous, current] : [current]} />
})

/** Only boundary labels observe the clock; ordinary transcript rows do not. */
function DayMarkLabel({ dates }: { dates: Date[] }) {
  return (
    <ActivityLine>
      <DayMarkText dates={dates} />
    </ActivityLine>
  )
}

function DayMarkText({ dates }: { dates: Date[] }) {
  const now = useClock(60_000)
  const label = dayMarksByPosition(dates, new Date(now), (date) => date).get(dates.length - 1)
  return label ? <Text style={styles.dayMark}>{label}</Text> : null
}

function FeedRowFrame({
  row,
  arrived,
  highlighted,
  dimmed,
  reduceMotion,
  runExpanded = false,
  children,
}: {
  row: Row
  transcript?: Pick<TranscriptLog, 'ids' | 'byId' | 'items'>
  collapseContext?: boolean
  sourceIds?: readonly string[]
  arrived: boolean
  highlighted: boolean
  dimmed: boolean
  reduceMotion: boolean
  runExpanded?: boolean
  children: React.ReactNode
}) {
  const animateArrival =
    arrived && row.item.role !== 'user' && row.kind !== 'pending' && !reduceMotion
  const entrance = useRef(new Animated.Value(animateArrival ? 0 : 1)).current
  useEffect(() => {
    if (!animateArrival) return
    Animated.timing(entrance, { toValue: 1, duration: 220, useNativeDriver: true }).start()
  }, [animateArrival, entrance])
  // A note from another agent is a murmur line, not a turn of its own: it keeps
  // the feed's beat spacing instead of opening a new turn (board Chat).
  const turn = row.kind === 'envelope' && row.turn === 'open' ? 'beat' : row.turn
  return (
    <Animated.View
      style={[
        styles.feedRow,
        turn === 'open' ? styles.turnOpen : turn === 'bind' ? styles.turnBind : styles.turnBeat,
        highlighted && styles.searchHit,
        runExpanded && styles.runHeader,
        runExpanded && highlighted && styles.runHeaderHit,
        dimmed && styles.searchDim,
        {
          opacity: entrance,
          transform: [
            { translateY: entrance.interpolate({ inputRange: [0, 1], outputRange: [7, 0] }) },
          ],
        },
      ]}
    >
      {children}
    </Animated.View>
  )
}

interface TranscriptFeedRowProps {
  row: Row
  transcript?: Pick<TranscriptLog, 'ids' | 'byId' | 'items'>
  collapseContext?: boolean
  sourceIds?: readonly string[]
  arrived: boolean
  highlighted: boolean
  dimmed: boolean
  reduceMotion: boolean
  liveQuestion: boolean
  streaming: boolean
  /** This row is the trailing tool run of a turn still working: the live line. */
  liveRun?: boolean
  runExpanded?: boolean
  onToggleRun?: (key: string) => void
  /** The chat's reply-to-the-asker flow, for notes that ask the operator. */
  mailReply?: MailReply | undefined
  /** Quote text into the composer. */
  onQuoteText?: ((markdown: string) => void) | undefined
  assetContext?: TranscriptAssetContext
  answerInteractionId?: string
  onAnswer: (answer: AskQuestionAnswer) => Promise<void>
  onRefPress?: (ref: string) => void
  onRetryPending?: (turn: PendingTurn) => void
  onDiscardPending?: (turn: PendingTurn) => void
  onSendAgainPending?: (turn: PendingTurn) => void
  onRetractPending?: (id: string) => void
  /** Long-press menu result; no action opens the host's message sheet. */
  onHold: MessageMenuHandler
}

function sameAssetContext(
  previous: TranscriptAssetContext | undefined,
  next: TranscriptAssetContext | undefined,
): boolean {
  return (
    previous === next ||
    (previous !== undefined &&
      next !== undefined &&
      previous.httpOrigin === next.httpOrigin &&
      previous.sessionId === next.sessionId &&
      previous.cwd === next.cwd)
  )
}

function sameRow(previous: Row, next: Row): boolean {
  if (previous === next) return true
  if (previous.key !== next.key || previous.kind !== next.kind || previous.turn !== next.turn)
    return false
  if (previous.kind === 'pending' || next.kind === 'pending') {
    return (
      previous.kind === 'pending' &&
      next.kind === 'pending' &&
      previous.pendingTurn === next.pendingTurn
    )
  }
  if (previous.item !== next.item) return false
  if (
    previous.kind === 'tools' &&
    next.kind === 'tools' &&
    previous.run &&
    previous.run === next.run
  )
    return true
  const previousBlocks = previous.blocks
  const nextBlocks = next.blocks
  if (previousBlocks === nextBlocks) return true
  if (!previousBlocks || !nextBlocks || previousBlocks.length !== nextBlocks.length) return false
  return previousBlocks.every(
    (block, index) =>
      block.item === nextBlocks[index]?.item && block.result === nextBlocks[index]?.result,
  )
}

const RetainedTranscriptRow = observer(function RetainedTranscriptRow({
  presentation,
  rowKey,
  ...props
}: Omit<TranscriptFeedRowProps, 'row'> & {
  presentation: MobileConversationPresentation
  rowKey: string
}) {
  const row = presentation.row(rowKey)
  return row ? <TranscriptFeedRow row={row} {...props} /> : null
})

/** Each settled row tracks only the map entries that make up its message/tool run. */
const ObservedTranscriptRow = observer(function ObservedTranscriptRow({
  transcript,
  collapseContext,
  sourceIds,
  row: seed,
  ...props
}: TranscriptFeedRowProps) {
  if (!transcript || seed.kind === 'pending') return <TranscriptFeedRow row={seed} {...props} />
  const ids = new Set(sourceIds ?? [seed.item.id])
  for (const block of seed.blocks ?? []) {
    ids.add(block.item.id)
  }
  const items = [...ids]
    .map((id) => transcript.byId.get(id))
    .filter((item): item is TranscriptItem => item !== undefined)
  const model = buildMobileTranscript(items, { collapseContext })
  const row = model.rows.find((row) => row.key === seed.key)
  return row ? <TranscriptFeedRow row={row} {...props} /> : null
})

const TranscriptFeedRow = memo(
  function TranscriptFeedRow({
    row,
    arrived,
    highlighted,
    dimmed,
    reduceMotion,
    liveQuestion,
    streaming,
    liveRun = false,
    runExpanded = false,
    onToggleRun,
    mailReply,
    onQuoteText,
    assetContext,
    onAnswer,
    answerInteractionId,
    onRefPress,
    onRetryPending,
    onDiscardPending,
    onSendAgainPending,
    onRetractPending,
    onHold,
  }: TranscriptFeedRowProps) {
    const timeLabel = messageTimeLabel(row.item.ts)
    const message = (text: string, child: ReactNode) => (
      <MessageMenu
        messageId={row.key}
        text={text}
        timeLabel={timeLabel}
        canQuote={onQuoteText !== undefined}
        onAction={(text, action) => onHold(text, action, timeLabel)}
      >
        {child}
      </MessageMenu>
    )

    let content: ReactNode
    switch (row.kind) {
      case 'user': {
        content = message(
          row.item.text,
          <View style={styles.userWrap} testID="operator-message">
            <View style={styles.pendingBubbleLine}>
              <View style={styles.userCard}>
                <MessageText
                  text={row.item.text.trim()}
                  style={styles.userText}
                  onRefPress={onRefPress}
                />
                <SharedFiles item={row.item} context={assetContext} showHeader={false} />
              </View>
            </View>
            <View style={styles.userMetaRow}>
              <Text
                style={styles.userMetaOutside}
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
              >
                {'\u00a0'}
              </Text>
            </View>
          </View>,
        )
        break
      }
      case 'pending': {
        const turn = row.pendingTurn
        const failed = pendingFailure(turn)
        content = message(
          row.pendingText,
          <View style={styles.userWrap} testID="operator-message">
            <View style={styles.pendingBubbleLine}>
              <View style={styles.userCard}>
                <MessageText
                  text={row.pendingText}
                  style={styles.userText}
                  onRefPress={onRefPress}
                />
                <PendingFiles files={turn.files ?? []} context={assetContext} />
                {!failed && turn.retractError ? (
                  <Text
                    style={styles.pendingError}
                  >{`couldn't retract — ${turn.retractError}`}</Text>
                ) : null}
              </View>
              {failed ? (
                <DeliveryFailureMark
                  label={
                    turn.delivery === 'unknown' ? 'Message not confirmed' : 'Message not delivered'
                  }
                />
              ) : null}
            </View>
            {failed ? (
              <PendingDeliveryFailure
                turn={turn}
                onRetry={onRetryPending}
                onSendAgain={onSendAgainPending}
                onDiscard={onDiscardPending}
                onRetract={onRetractPending}
              />
            ) : (
              <View style={styles.userMetaRow}>
                <Text style={styles.userMetaOutside}>{pendingMetaLine(turn)}</Text>
                {turn.retractable && onRetractPending ? (
                  <PressableScale
                    accessibilityRole="button"
                    accessibilityLabel="Retract this message"
                    onPress={() => onRetractPending(turn.id)}
                    hitSlop={12}
                  >
                    <Text style={styles.userMetaOutside}>Retract</Text>
                  </PressableScale>
                ) : null}
              </View>
            )}
          </View>,
        )
        break
      }
      case 'question':
        content = (
          <AskQuestionCard
            key={liveQuestion ? answerInteractionId : row.item.id}
            interactionId={liveQuestion ? answerInteractionId : undefined}
            awaitingMenu={liveQuestion && answerInteractionId === undefined}
            item={row.item}
            live={liveQuestion}
            onAnswer={onAnswer}
          />
        )
        break
      case 'receipt':
        content = <AskReceipt item={row.item} />
        break
      case 'tools':
        content = (
          <ToolsRun
            run={row.run}
            blocks={row.run ? undefined : (row.blocks ?? [])}
            forceOpen={highlighted}
            viewportDisclosure={
              onToggleRun
                ? { expanded: runExpanded, toggle: () => onToggleRun(row.key) }
                : undefined
            }
            live={liveRun}
            onRefPress={onRefPress}
            mailReply={mailReply}
            onQuote={onQuoteText}
            onHold={onHold}
          />
        )
        break
      case 'shared':
        content = <SharedFiles item={row.item} context={assetContext} />
        break
      case 'envelope':
        content = row.envelopes ? (
          <EnvelopeGroup
            envelopes={row.envelopes}
            ts={row.item.ts}
            onRefPress={onRefPress}
            mailReply={mailReply}
            onQuote={onQuoteText}
            forceOpen={highlighted}
            onHold={onHold}
          />
        ) : row.envelope ? (
          <EnvelopeRow
            envelope={row.envelope}
            ts={row.item.ts}
            onRefPress={onRefPress}
            mailReply={mailReply}
            onQuote={onQuoteText}
            onHold={onHold}
          />
        ) : null
        break
      case 'context':
        content = <MachineContextDisclosure item={row.item} />
        break
      case 'recap': {
        content = message(
          row.item.text,
          <View>
            <View style={styles.answerLabelRow}>
              <Text style={styles.answerLabel}>Recap</Text>
            </View>
            <MessageText
              text={row.item.text.trim()}
              style={styles.proseText}
              onRefPress={onRefPress}
            />
          </View>,
        )
        break
      }
      case 'asked':
        content = (
          <AskedMurmur item={row.item} result={row.blocks?.[0]?.result ?? row.item.toolResult} />
        )
        break
      case 'quiet':
        content = (
          <SystemMurmur item={row.item} quietText={row.quietText ?? ''} onRefPress={onRefPress} />
        )
        break
      case 'answer': {
        content = message(
          row.item.text,
          <>
            {/* The answer stands out by ink alone: no eyebrow, no keyline
                (desktop POD-2076; the board draws plain prose). */}
            <View>
              <MessageText
                text={row.item.text.trim()}
                style={styles.proseText}
                onRefPress={onRefPress}
              />
              {streaming ? <StreamingCaret reduceMotion={reduceMotion} /> : null}
            </View>
            <SharedFiles item={row.item} context={assetContext} showHeader={false} />
          </>,
        )
        break
      }
      default:
        content = message(
          row.item.text,
          <>
            <MessageText
              text={row.item.text.trim()}
              style={styles.proseText}
              onRefPress={onRefPress}
            />
            {streaming ? <StreamingCaret reduceMotion={reduceMotion} /> : null}
            <SharedFiles item={row.item} context={assetContext} showHeader={false} />
          </>,
        )
    }

    return (
      <FeedRowFrame
        row={row}
        arrived={arrived}
        highlighted={highlighted}
        dimmed={dimmed}
        reduceMotion={reduceMotion}
        runExpanded={runExpanded}
      >
        {content}
      </FeedRowFrame>
    )
  },
  (previous, next) =>
    sameRow(previous.row, next.row) &&
    previous.arrived === next.arrived &&
    previous.highlighted === next.highlighted &&
    previous.dimmed === next.dimmed &&
    previous.reduceMotion === next.reduceMotion &&
    previous.liveQuestion === next.liveQuestion &&
    previous.streaming === next.streaming &&
    previous.liveRun === next.liveRun &&
    previous.runExpanded === next.runExpanded &&
    previous.onToggleRun === next.onToggleRun &&
    previous.mailReply === next.mailReply &&
    previous.onQuoteText === next.onQuoteText &&
    sameAssetContext(previous.assetContext, next.assetContext) &&
    previous.onAnswer === next.onAnswer &&
    previous.answerInteractionId === next.answerInteractionId &&
    previous.onRefPress === next.onRefPress &&
    previous.onRetryPending === next.onRetryPending &&
    previous.onDiscardPending === next.onDiscardPending &&
    previous.onSendAgainPending === next.onSendAgainPending &&
    previous.onRetractPending === next.onRetractPending &&
    previous.onHold === next.onHold,
)

/**
 * Jump-to-newest, floating ABOVE the prompt box (POD-724).
 *
 * It used to sit `space.sm` off the bottom of the list frame — the same band
 * the composer capsule floats in, as a sibling layer over the same area — so
 * the one control that says "you are behind the conversation" was rendered
 * BEHIND the composer. It is now lifted by the composer's own resting height:
 * the value the feed already pays as bottom padding, plus a gap. With no
 * composer (a read-only transcript) the lift is zero and the pill rests near
 * the bottom edge, where it always did.
 *
 * It also carries what arrived while you were away, because "Newest" answers
 * where the button goes and not whether it is worth pressing.
 */
function JumpToNewest({
  visible,
  unread,
  lift,
  reduceMotion,
  onPress,
}: {
  visible: boolean
  unread: number
  lift: number
  reduceMotion: boolean
  onPress: () => void
}) {
  const [mounted, setMounted] = useState(visible)
  const enter = useRef(new Animated.Value(visible ? 1 : 0)).current

  useEffect(() => {
    if (visible) setMounted(true)
    // Reduce Motion still gets the control, immediately — the appearance is
    // information, only its travel is decoration.
    if (reduceMotion) {
      enter.setValue(visible ? 1 : 0)
      if (!visible) setMounted(false)
      return
    }
    const animation = Animated.spring(enter, {
      toValue: visible ? 1 : 0,
      ...spring.snappy,
      useNativeDriver: true,
    })
    animation.start(({ finished }) => {
      if (finished && !visible) setMounted(false)
    })
    return () => animation.stop()
  }, [enter, reduceMotion, visible])

  if (!mounted || !visible) return null
  return (
    <Animated.View
      pointerEvents={visible ? 'box-none' : 'none'}
      style={[
        styles.newestLayer,
        {
          bottom: lift,
          opacity: enter,
          transform: [
            { translateY: enter.interpolate({ inputRange: [0, 1], outputRange: [10, 0] }) },
          ],
        },
      ]}
    >
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel={
          unread > 0 ? `Jump to ${unread} new messages` : 'Jump to newest message'
        }
        onPress={onPress}
        hitSlop={8}
        // The one control here that is genuinely ABOVE the page rather than
        // carved into it, so it takes the card shadow — a bordered capsule on
        // its own reads as another row that happens to be centred.
        style={({ pressed }) => [styles.newest, elevation.card, pressed && styles.utilityPressed]}
      >
        <Icon as={ChevronDown} size={14} color={color.text} />
        <Text style={styles.newestText}>{unread > 0 ? `${unread} new` : 'Newest'}</Text>
      </PressableScale>
    </Animated.View>
  )
}

/** The streamed turn as the phone conversation publishes it (POD-9050). */
export interface TranscriptPreviewSource {
  readonly previewRows: readonly TurnPreviewMember[]
  readonly previewWorking: boolean
}

/** A long answer re-parses its markdown at most this often while it grows. */
export const PREVIEW_TEXT_INTERVAL_MS = 50
/** Streamed identities remembered for the hand-over to their finished rows. */
const PREVIEW_DRAWN_LIMIT = 256

/** The newest value, re-published at most once per interval. The first value
 *  shows at once; the last is never dropped, only delayed. */
function useThrottledValue<T>(value: T, interval: number): T {
  const [shown, setShown] = useState(value)
  const shownAt = useRef(0)
  // The first value was shown at mount.
  useEffect(() => {
    shownAt.current = Date.now()
  }, [])
  useEffect(() => {
    if (Object.is(value, shown)) return
    const publish = () => {
      shownAt.current = Date.now()
      setShown(value)
    }
    const wait = shownAt.current + interval - Date.now()
    if (wait <= 0) {
      publish()
      return
    }
    const timer = setTimeout(publish, wait)
    return () => clearTimeout(timer)
  }, [value, shown, interval])
  return shown
}

type PreviewRowContext = Pick<
  TranscriptFeedRowProps,
  | 'dimmed'
  | 'reduceMotion'
  | 'mailReply'
  | 'onQuoteText'
  | 'assetContext'
  | 'onAnswer'
  | 'onRefPress'
  | 'onHold'
>

/** One answer being written, drawn as the finished row will be drawn. */
const PreviewTextRow = memo(function PreviewTextRow({
  rowKey,
  text,
  caret,
  ...context
}: PreviewRowContext & { rowKey: string; text: string; caret: boolean }) {
  const shown = useThrottledValue(text, PREVIEW_TEXT_INTERVAL_MS)
  const row = useMemo<Row>(
    () => ({
      key: rowKey,
      kind: 'prose',
      item: { id: rowKey, role: 'assistant', text: shown },
      blockIndices: [],
      turn: 'beat',
    }),
    [rowKey, shown],
  )
  return (
    <View testID="transcript-preview-text">
      <TranscriptFeedRow
        row={row}
        arrived={false}
        highlighted={false}
        liveQuestion={false}
        streaming={caret}
        {...context}
      />
    </View>
  )
})

/** A thought being written (POD-9068): the thought line in its running form,
 *  "Thinking…" and its time, opening to the text as it grows. Never drawn as
 *  answer text; its finished item takes over in the work run. */
const PreviewThoughtRow = memo(function PreviewThoughtRow({ block }: { block: ChatBlock }) {
  return (
    <View style={styles.tailWrap} testID="transcript-preview-thought">
      <ThoughtRow block={block} />
    </View>
  )
})

/** The calls in flight, as one muted line: the newest names itself. */
function PreviewToolLine({ items }: { items: readonly TranscriptItem[] }) {
  const newest = items.at(-1)
  if (!newest) return null
  const phrase = toolCallPhrase(newest)
  const label = items.length > 1 ? `${phrase} · ${items.length - 1} more` : phrase
  return (
    <View style={styles.tailWrap} testID="transcript-preview-tools">
      <MurmurLine glyph={null} label={label} accessibilityLabel={label} />
    </View>
  )
}

/**
 * The answer being written (POD-9050). The only reader of the streamed turn:
 * it redraws per frame, the list body and its settled rows never do. Text rows
 * draw as the finished answer will, with the caret on the newest while the
 * agent writes; calls in flight are one muted line.
 */
const TurnPreviewRows = observer(function TurnPreviewRows({
  source,
  drawn,
  ...context
}: PreviewRowContext & { source: TranscriptPreviewSource; drawn: Set<string> }) {
  const rows = source.previewRows
  const working = source.previewWorking
  useLayoutEffect(() => {
    for (const row of rows) {
      drawn.delete(row.key)
      drawn.add(row.key)
    }
    for (const key of drawn) {
      if (drawn.size <= PREVIEW_DRAWN_LIMIT) break
      drawn.delete(key)
    }
  }, [rows, drawn])
  if (rows.length === 0) return null
  const texts = rows.filter((row) => row.block.item.role === 'assistant')
  const tools = rows.filter((row) => row.block.item.role === 'tool').map((row) => row.block.item)
  const caretKey = working ? texts.at(-1)?.key : undefined
  return (
    <>
      {rows.map((row) =>
        row.block.item.role === 'assistant' ? (
          <PreviewTextRow
            key={row.key}
            rowKey={row.key}
            text={row.block.item.text}
            caret={row.key === caretKey}
            {...context}
          />
        ) : row.block.item.role === 'thinking' ? (
          <PreviewThoughtRow key={row.key} block={row.block} />
        ) : null,
      )}
      {tools.length > 0 ? <PreviewToolLine items={tools} /> : null}
    </>
  )
})

export const TranscriptList = observer(function TranscriptList({
  items: suppliedItems,
  transcript,
  presentation,
  find: suppliedFind,
  transcriptQuestion,
  preview,
  live,
  onAnswer,
  answerInteractionId,
  onLoadOlder,
  moreAbove = onLoadOlder !== undefined,
  loadingOlder = false,
  olderMessages = null,
  onFollowChange,
  onSearchChange,
  onRefPress,
  assetContext,

  collapseContext = true,
  pendingTurns,
  pendingAsk,
  onRetryPending,
  onDiscardPending,
  onSendAgainPending,
  onRetractPending,
  onQuote,
  tail,
  mailReply,
  refreshControl,
  refreshAccessibilityProps,
  emptyComponent,
  footer,
  bottomInset = 0,
  overlayInset,
  topInset = 0,
  hidePendingQuestion = false,
  findRequest = 0,
  pinRequest = 0,
  thoughts,
  agentKind,
}: {
  /** The conversation's opened thoughts (POD-9063): kept with the conversation
   *  so a thought stays open across scrolling and chat switches. */
  thoughts?: ThoughtDisclosure
  /** The session's harness, for the one note a conversation without recorded
   *  thinking opens with (POD-9063). */
  agentKind?: string | null
  items?: TranscriptItem[]
  transcript?: Pick<TranscriptLog, 'ids' | 'byId' | 'items'>
  presentation?: MobileConversationPresentation
  find?: MobileTranscriptSearch
  /** Source-owned raw-order answer; every host supplies its addressed fact. */
  transcriptQuestion: TranscriptItem | null
  /** The answer being written (POD-9050). Its own observer in the footer
   *  draws it; the list body never reads it. */
  preview?: TranscriptPreviewSource
  live: boolean
  answerInteractionId?: string
  onAnswer: (answer: AskQuestionAnswer) => Promise<void>
  /** Called when the user scrolls back to the oldest loaded item (paging). */
  onLoadOlder?: () => void
  moreAbove?: boolean
  loadingOlder?: boolean
  /** Why older messages are missing, in words (POD-9195). */
  olderMessages?: string | null
  onFollowChange?: (following: boolean) => void
  /** Keep loaded search history while live output continues to arrive. */
  onSearchChange?: (searching: boolean) => void
  /** Tap handler for POD-refs in message text (opens the task peek sheet). */
  onRefPress?: (ref: string) => void
  /** Session-scoped server route context for transferred files and image previews. */
  assetContext?: TranscriptAssetContext
  /** Collapse machine-authored headless context blocks behind a disclosure row. */
  collapseContext?: boolean
  /** Turns sent but not yet echoed by the server, appended at the tail. */
  pendingTurns?: readonly PendingTurn[]
  /**
   * A live question the transcript does not carry yet, drawn from agent state
   * (`pendingAskFromState`) and rendered at the end of the feed — where the
   * transcript's own item will land once Claude Code resolves the call. Passing
   * it is how the phone can answer a question during the whole window the
   * transcript is silent about it (POD-1273).
   */
  pendingAsk?: TranscriptItem | null
  /** Send a rejected turn again (only failed rows expose the affordance). */
  onRetryPending?: (turn: PendingTurn) => void
  /** Let an unsent turn go, or dismiss the notice of one the server says did
   *  not arrive (only failed rows expose the affordance). */
  onDiscardPending?: (turn: PendingTurn) => void
  /** Put a message the server says did not arrive back into the composer, to
   *  be sent as a new message (POD-4764). */
  onSendAgainPending?: (turn: PendingTurn) => void
  /** Retract a durable message before the agent begins its turn. */
  onRetractPending?: (id: string) => void
  /** Insert quoted markdown into the screen's composer. */
  onQuote?: (markdown: string) => void
  /** Live/idle state rendered as the transcript's final line. */
  tail?: TranscriptTailState
  /** Native pull control; web uses the pointer boundary around this list. */
  refreshControl?: ReactElement<RefreshControlProps>
  refreshAccessibilityProps?: RefreshAccessibilityProps
  emptyComponent?: ReactElement
  /** Session-owned actions rendered after the tail, inside the scroller rather
   *  than as a persistent bottom accessory. */
  footer?: ReactNode
  /**
   * Room to leave at the end of the feed for chrome that floats OVER it — the
   * composer. Without it the last row rests under the capsule forever.
   */
  bottomInset?: number
  /**
   * Height of the chrome over the feed's bottom edge RIGHT NOW (the composer
   * at its grown height, plus any band above it). The Newest button rides
   * above it; the feed's padding keeps using the resting `bottomInset`.
   * Defaults to `bottomInset`.
   */
  overlayInset?: number
  /**
   * Room at the top for chrome the feed scrolls UNDER — the mission's deck bar
   * (POD-2381). The first row rests below it; scrolled rows pass beneath it.
   */
  topInset?: number
  /** Keep the active ask out of the feed when screen chrome renders its band. */
  hidePendingQuestion?: boolean
  /** Incremented by header/menu chrome to reveal the find bar. */
  findRequest?: number
  /**
   * Incremented by the screen when the OPERATOR SENDS from it. A send is a
   * statement of intent about the tail — the message just written must be
   * visible even if the reader had scrolled up — so each bump re-pins the feed
   * to its newest row, exactly as the web chat's send calls `pinToBottom`.
   */
  pinRequest?: number
  /** Reply to an agent's question from the composer (POD-2380). */
  mailReply?: MailReply
}) {
  const layoutMargin = useLayoutMargin()
  // Order is the list's subscription. Message versions belong to row observers.
  const order = !presentation && transcript ? JSON.stringify(transcript.ids.slice()) : undefined
  // biome-ignore lint/correctness/useExhaustiveDependencies: order is the subscription to transcript membership; the snapshot is read untracked.
  const items = useMemo(
    () =>
      // untracked-read: transcript-order-snapshot
      presentation ? [] : transcript ? untracked(() => transcript.items) : (suppliedItems ?? []),
    [presentation, transcript, order, suppliedItems],
  )
  const reduceMotion = useReduceMotion()
  const [findOpen, setFindOpen] = useState(false)
  const [findBarHeight, setFindBarHeight] = useState(0)
  const localFind = useMemo(
    () => (!suppliedFind && presentation ? new MobileTranscriptSearch(presentation) : undefined),
    [presentation, suppliedFind],
  )
  const find = suppliedFind ?? localFind
  const [legacyQuery, setLegacyQuery] = useState('')
  const query = find?.query ?? legacyQuery
  const setQuery = find?.setQuery ?? setLegacyQuery
  const searching = findOpen && query.trim().length > 0
  useLayoutEffect(() => {
    onSearchChange?.(searching)
    return () => onSearchChange?.(false)
  }, [onSearchChange, searching])
  const [legacyCursor, setLegacyCursor] = useState(0)
  const cursor = find?.cursor ?? legacyCursor
  const setCursor = find?.setCursor ?? setLegacyCursor
  const [actionMessage, setActionMessage] = useState<{ text: string; timeLabel?: string } | null>(
    null,
  )
  const actionText = actionMessage?.text
  const [atTail, setAtTail] = useState(true)
  /** Rows that arrived while the operator was reading further up. */
  const [unread, setUnread] = useState(0)
  const answerRef = useRef(onAnswer)
  const refPressRef = useRef(onRefPress)
  const retryPendingRef = useRef(onRetryPending)
  const discardPendingRef = useRef(onDiscardPending)
  const sendAgainPendingRef = useRef(onSendAgainPending)
  const retractPendingRef = useRef(onRetractPending)
  // Memoized rows need stable wrappers, but their targets must advance only
  // after React commits. Render-time writes can leak handlers from a suspended
  // or abandoned concurrent render into the still-visible previous tree.
  useLayoutEffect(() => {
    answerRef.current = onAnswer
    refPressRef.current = onRefPress
    retryPendingRef.current = onRetryPending
    discardPendingRef.current = onDiscardPending
    sendAgainPendingRef.current = onSendAgainPending
    retractPendingRef.current = onRetractPending
  }, [onAnswer, onDiscardPending, onRefPress, onRetractPending, onRetryPending, onSendAgainPending])
  const answerRow = useCallback((answer: AskQuestionAnswer) => answerRef.current(answer), [])
  const pressRowRef = useCallback((ref: string) => refPressRef.current?.(ref), [])
  const retryPendingRow = useCallback((turn: PendingTurn) => retryPendingRef.current?.(turn), [])
  const discardPendingRow = useCallback(
    (turn: PendingTurn) => discardPendingRef.current?.(turn),
    [],
  )
  const sendAgainPendingRow = useCallback(
    (turn: PendingTurn) => sendAgainPendingRef.current?.(turn),
    [],
  )
  const retractPendingRow = useCallback((id: string) => retractPendingRef.current?.(id), [])

  const pending = transcriptQuestion
  const pendingKey = pending ? transcriptItemKey(pending) : null
  const model = useMemo(
    () =>
      presentation
        ? undefined
        : buildMobileTranscript(items, {
            collapseContext,
            includeEmpty: transcript !== undefined,
            hiddenQuestionId: hidePendingQuestion ? pendingKey : undefined,
          }),
    [presentation, collapseContext, hidePendingQuestion, items, pendingKey, transcript],
  )
  const rowSources = useMemo(() => {
    const sources = new Map<string, string[]>()
    if (presentation || !transcript) return sources
    const calls = new Map<string, string[][]>()
    const users = new Map<string, string[]>()
    for (const row of model!.rows) {
      const ids = [...new Set([row.item.id, ...(row.blocks ?? []).map((block) => block.item.id)])]
      sources.set(row.key, ids)
      for (const block of row.blocks ?? []) {
        const childIds = [block.item.id]
        sources.set(workRunChildKey(block.item.id), childIds)
        if (block.item.toolUseId) calls.set(block.item.toolUseId, [ids, childIds])
      }
      if (row.item.role === 'user') users.set(row.item.id, ids)
    }
    let previousUser: string | undefined
    for (const item of items) {
      if (item.role === 'tool' && item.toolResult !== undefined && item.toolUseId)
        for (const ids of calls.get(item.toolUseId) ?? []) ids.push(item.id)
      if (item.role === 'user') {
        if (item.text === '' && item.toolPaths?.length && previousUser)
          users.get(previousUser)?.push(item.id)
        else previousUser = item.id
      } else previousUser = undefined
    }
    return sources
  }, [items, model, presentation, transcript])
  const membershipVersion = presentation?.version
  const itemCount = transcript?.ids.length ?? items.length
  const statePendingKey = pendingAsk ? transcriptItemKey(pendingAsk) : null
  // The settled rows remain stable viewport data while transport text changes.
  // Tail-only rows are a bounded suffix rendered in the footer, in the same
  // order they had when all rows shared one array.
  const tailRows = useMemo(() => {
    const built: Row[] = []
    for (const turn of pendingTurns ?? []) {
      built.push({
        key: `pending:${turn.id}`,
        kind: 'pending',
        item: {
          id: turn.id,
          role: 'user',
          text: turn.text,
          ...(turn.at !== undefined && Number.isFinite(turn.at) && turn.at > 0
            ? { ts: new Date(turn.at).toISOString() }
            : {}),
          // A held upload (POD-2148) names its file, not a path on the machine.
          ...(turn.files?.some((file) => !file.attachmentId)
            ? {
                toolPaths: turn.files.flatMap((file) => (file.attachmentId ? [] : [file.path])),
              }
            : {}),
        } as TranscriptItem,
        blockIndices: [],
        turn: 'open',
        pendingText: turn.text,
        pendingTurn: turn,
      })
    }
    // The question Claude Code has not written down yet, after the optimistic
    // turns because that is where its own item will arrive. It leaves on answer,
    // when the session drops out of `needs_user` and the caller stops passing it.
    if (pendingAsk && !hidePendingQuestion) {
      built.push({
        key: transcriptItemKey(pendingAsk),
        kind: 'question',
        item: pendingAsk,
        blockIndices: [],
        turn: 'open',
      })
    }
    return built
  }, [hidePendingQuestion, pendingAsk, pendingTurns])
  const rows: readonly (string | Row)[] = presentation ? presentation.keys : model!.rows
  // biome-ignore lint/correctness/useExhaustiveDependencies: positionOfKey reads the source-owned membership version; its observable keys retain their identity.
  const { suffixRows, placedPendingRows } = useMemo(() => {
    const suffixRows: Row[] = []
    const placedPendingRows = new Map<number, PendingRow[]>()
    const positionOfItem = presentation?.positionOfKey ?? model!.positionOfKey
    for (const row of tailRows) {
      const position =
        row.kind === 'pending'
          ? conversationBubblePosition(row.pendingTurn, positionOfItem)
          : undefined
      // Tail positions stay in the footer alongside live transport rows.
      if (position === undefined || position >= rows.length) suffixRows.push(row)
      else {
        const placed = placedPendingRows.get(position) ?? []
        placed.push(row as PendingRow)
        placedPendingRows.set(position, placed)
      }
    }
    return { suffixRows, placedPendingRows }
  }, [tailRows, presentation, model, rows.length, membershipVersion])
  const searchModel =
    !presentation && searching && transcript
      ? buildMobileTranscript(
          transcript.ids.map((id) => transcript.byId.get(id)!),
          { collapseContext, hiddenQuestionId: hidePendingQuestion ? pendingKey : undefined },
        )
      : model
  const legacyMatches = useMemo(
    () => (searchModel ? matchMobileTranscript(searchModel, findOpen ? query : '') : undefined),
    [findOpen, query, searchModel],
  )
  const matches = find ? find.matches : legacyMatches!
  const search = useMemo(() => positionMobileTranscriptSearch(matches, cursor), [cursor, matches])
  // biome-ignore lint/correctness/useExhaustiveDependencies: a newly published first match can anchor the pending cursor after this viewport commits.
  useLayoutEffect(() => find?.anchor(), [find, matches])
  const listRef = useRef<TranscriptViewportHandle>(null)
  // A thought opens below its line: hold the first visible row still and stop
  // following the end before its text takes height (POD-9063).
  const [ownThoughts] = useState(() => new ThoughtDisclosure())
  const thinkingNote = useMemo(() => noThinkingNote(agentKind), [agentKind])
  const thoughtHost = useMemo<ThoughtHost>(
    () => ({
      thoughts: thoughts ?? ownThoughts,
      beforeToggle: () => listRef.current?.retainPosition?.(),
    }),
    [thoughts, ownThoughts],
  )
  const seenKeys = useRef<Set<string> | null>(null)
  const previousKeys = useRef<string[]>([])
  const seenSuffixKeys = useRef(new Set<string>())
  const suffixCommitted = useRef(false)
  const lastFindRequest = useRef(findRequest)

  useEffect(() => {
    if (findRequest === lastFindRequest.current) return
    lastFindRequest.current = findRequest
    setFindOpen(true)
  }, [findRequest])
  const legacyArrivedKeys = useMemo(() => {
    if (presentation) return undefined
    const ordered = rows.map((row) => (row as Row).key)
    const keys = new Set(ordered)
    if (seenKeys.current === null) {
      seenKeys.current = keys
      previousKeys.current = ordered
      return new Set<string>()
    }
    if (previousKeys.current.length === 0) {
      for (const key of keys) seenKeys.current.add(key)
      previousKeys.current = ordered
      return new Set<string>()
    }

    const arrived = appendedTranscriptArrivals(previousKeys.current, seenKeys.current, ordered)
    for (const key of keys) seenKeys.current.add(key)
    previousKeys.current = ordered
    return arrived
  }, [presentation, rows])
  const arrivedKeys = presentation?.arrivalKeys ?? legacyArrivedKeys!
  const appendCount = presentation?.appendCount
  const seenAppendCount = useRef(appendCount)
  const suffixArrivedKeys = useMemo(() => {
    const keys = suffixRows.map((row) => row.key)
    return suffixCommitted.current
      ? new Set(keys.filter((key) => !seenSuffixKeys.current.has(key)))
      : new Set<string>()
  }, [suffixRows])
  useLayoutEffect(() => {
    suffixCommitted.current = true
    for (const row of suffixRows) seenSuffixKeys.current.add(row.key)
  }, [suffixRows])
  // Streamed rows this phone drew, by stream identity: the finished row that
  // takes one's place appears in place, without the arrival lift (POD-9050).
  const previewDrawn = useRef(new Set<string>())
  const tookPreviewPlace = (entry: string | Row): boolean => {
    if (previewDrawn.current.size === 0) return false
    // Read in the viewport's cell, only for a row that just arrived.
    const row = typeof entry === 'string' ? presentation?.row(entry) : entry
    if (!row) return false
    if (previewDrawn.current.has(streamItemIdOf(row.item))) return true
    const blocks = row.kind === 'pending' ? undefined : row.blocks
    return (blocks ?? []).some((block) => previewDrawn.current.has(streamItemIdOf(block.item)))
  }
  // THE ONE LIVE TURN LINE (C1). While the turn works and its newest settled
  // row is a tool run, that run draws the live line itself and the tail steps
  // aside, so the feed never shows the same work twice.
  // A tool left over from before sleep cannot own the wake's clock.
  const working = tail?.tone === 'working' && !tail.waking
  const trailing = suffixRows.length === 0 ? rows.at(-1) : undefined
  const trailingKey = typeof trailing === 'string' ? trailing : trailing?.key
  const trailingRow =
    typeof trailing === 'string' ? presentation?.row(trailing) : (trailing as Row | undefined)
  const liveRunKey = working && trailingRow?.kind === 'tools' ? trailingKey : undefined
  const transcriptId = assetContext?.sessionId ?? 'transcript'
  const disclosureIdentity = presentation ?? transcript ?? transcriptId
  const [runDisclosure, setRunDisclosure] = useState({
    identity: disclosureIdentity,
    keys: new Set<string>(),
  })
  const sourcePositionOfKey = presentation?.positionOfKey ?? model!.positionOfKey
  const toggleRun = useCallback(
    (key: string) => {
      listRef.current?.retainPosition?.()
      setRunDisclosure((previous) => {
        const keys = new Set(previous.identity === disclosureIdentity ? previous.keys : [])
        const position = sourcePositionOfKey(key)
        // A prepended older child can rekey the source run. Retain the reader's
        // disclosure by its surviving block alias, and close every such alias.
        const held = [...keys].filter((id) => sourcePositionOfKey(id) === position)
        if (held.length) for (const id of held) keys.delete(id)
        else keys.add(key)
        return { identity: disclosureIdentity, keys }
      })
    },
    [sourcePositionOfKey, disclosureIdentity],
  )
  const runOrder = presentation?.graph.version
  // biome-ignore lint/correctness/useExhaustiveDependencies: source versions invalidate stable observable row and run-ID arrays. A cursor move inside the same source row does not rebuild slots.
  const viewportRows = useMemo(() => {
    const opened = new Set<number>()
    if (runDisclosure.identity === disclosureIdentity)
      for (const key of runDisclosure.keys) {
        const index = sourcePositionOfKey(key)
        if (index !== undefined) opened.add(index)
      }
    if (search.activeRow !== undefined) opened.add(search.activeRow)
    const expanded: ExpandedWorkRun[] = []
    for (const index of opened) {
      const entry = rows[index]
      const key = typeof entry === 'string' ? entry : entry?.key
      if (key === undefined) continue
      if (presentation) {
        const run = presentation.graph.run(key)
        if (run) expanded.push({ key, index, ids: run.ids })
      } else {
        const row = entry as Row
        if (row.kind === 'tools')
          expanded.push({ key, index, ids: (row.blocks ?? []).map((block) => block.item.id) })
      }
    }
    return projectWorkRunRows(rows, expanded)
  }, [
    rows,
    membershipVersion,
    runOrder,
    runDisclosure,
    disclosureIdentity,
    sourcePositionOfKey,
    search.activeRow,
    presentation,
  ])
  // A THOUGHT STAYS OPEN ACROSS ITS HAND-OVER (POD-9068). A thought being
  // written is drawn below the list; finished, it lands in a work run, which
  // is closed until the reader opens it. When the reader had the thought's
  // text open, its run opens once, before paint, so the thought is still open
  // where it was. Closing the run afterwards is the reader's to keep.
  const openedOnHandover = useRef(new Set<string>())
  useLayoutEffect(() => {
    if (previewDrawn.current.size === 0) return
    const opened: string[] = []
    for (const entry of rows.slice(-3)) {
      const row = typeof entry === 'string' ? presentation?.row(entry) : (entry as Row | undefined)
      if (row?.kind !== 'tools' || viewportRows.expandedKeys.has(row.key)) continue
      const handed = (row.blocks ?? []).some((block) => {
        if (block.item.role !== 'thinking') return false
        const id = streamItemIdOf(block.item)
        if (openedOnHandover.current.has(id) || !previewDrawn.current.has(id)) return false
        if (!thoughtHost.thoughts.isOpen(id)) return false
        openedOnHandover.current.add(id)
        return true
      })
      if (handed) opened.push(row.key)
    }
    if (opened.length === 0) return
    setRunDisclosure((previous) => ({
      identity: disclosureIdentity,
      keys: new Set([
        ...(previous.identity === disclosureIdentity ? previous.keys : []),
        ...opened,
      ]),
    }))
  }, [rows, viewportRows, presentation, thoughtHost, disclosureIdentity])
  const viewportPositionOfKey = useCallback(
    (key: string) => {
      // Row keys still address the header; a folded child's alias addresses its
      // own cell while open and falls back to the source header while closed.
      const childKey = viewportRows.childKeyIndex(key)
      if (childKey !== undefined) return childKey
      const source = sourcePositionOfKey(workRunChildId(key) ?? key)
      const entry = source === undefined ? undefined : rows[source]
      const sourceKey = typeof entry === 'string' ? entry : entry?.key
      return sourceKey === key && source !== undefined
        ? viewportRows.viewIndex(source)
        : (viewportRows.childIndex(key) ??
            (source === undefined ? undefined : viewportRows.viewIndex(source)))
    },
    [sourcePositionOfKey, viewportRows, rows],
  )
  const activeBlock = search.matches[search.position - 1]
  const activeChildId =
    activeBlock === undefined
      ? undefined
      : presentation
        ? presentation.graph.blockIds[activeBlock]
        : searchModel?.blocks[activeBlock]?.item.id
  const activeViewportRow =
    search.activeRow === undefined
      ? undefined
      : ((activeChildId === undefined ? undefined : viewportRows.childIndex(activeChildId)) ??
        viewportRows.viewIndex(search.activeRow))
  const activeViewportTarget = activeChildId ?? search.activeRow
  const followChangeRef = useRef(onFollowChange)
  useLayoutEffect(() => {
    followChangeRef.current = onFollowChange
  }, [onFollowChange])
  const followChanged = useCallback((following: boolean) => {
    setAtTail(following)
    followChangeRef.current?.(following)
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: changing session resets unread state before its first rows arrive
  useLayoutEffect(() => {
    setUnread(0)
  }, [transcriptId])
  const pinToNewest = useCallback(() => {
    setAtTail(true)
    listRef.current?.pinToNewest()
    followChangeRef.current?.(true)
    setUnread(0)
  }, [])

  const lastPinRequest = useRef(pinRequest)
  useLayoutEffect(() => {
    if (pinRequest === lastPinRequest.current) return
    lastPinRequest.current = pinRequest
    // A send re-pins without travel: the optimistic row is about to grow the
    // content, and the follow-on growth pin lands the exact final offset.
    pinToNewest()
  }, [pinRequest, pinToNewest])

  // What landed while the operator was reading further up. `arrivedKeys` is
  // already derived for the row entrance, so the count costs nothing extra.
  useEffect(() => {
    const newlyAppended =
      appendCount === undefined
        ? arrivedKeys.size
        : Math.max(0, appendCount - (seenAppendCount.current ?? appendCount))
    seenAppendCount.current = appendCount
    if (atTail) {
      setUnread(0)
      return
    }
    const arrivals = newlyAppended + suffixArrivedKeys.size
    if (arrivals > 0) setUnread((count) => count + arrivals)
  }, [appendCount, arrivedKeys, atTail, suffixArrivedKeys])

  // biome-ignore lint/correctness/useExhaustiveDependencies: source offsets may move as older pages arrive; the viewport retains the selected child's identity until navigation changes it.
  useEffect(() => {
    if (activeViewportRow === undefined) return
    // Search explicitly enters reading; subsequent page and tail growth retain it.
    listRef.current?.scrollToIndex({
      index: activeViewportRow,
      animated: !reduceMotion,
      viewPosition: 0.35,
    })
    return () => listRef.current?.cancelScrollToIndex?.()
  }, [reduceMotion, activeViewportTarget, disclosureIdentity])

  useTranscriptSearchHistory({
    identity: presentation ?? transcript ?? transcriptId,
    query,
    enabled: findOpen,
    count: itemCount,
    moreAbove,
    loadingOlder,
    onLoadOlder,
  })

  const quoteRef = useRef(onQuote)
  useLayoutEffect(() => {
    quoteRef.current = onQuote
  }, [onQuote])
  const [selectText, setSelectText] = useState<string | null>(null)
  const { note, show: showNote } = useQuickNote()
  const copyMessage = useCallback(
    (text: string) => {
      const copied = copyText(text)
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {})
      // The iOS app answers with the haptic; a web page has none to give.
      if (Platform.OS === 'web')
        void copied.then((done) => showNote(done ? 'Copied' : 'Not copied. Try again.'))
    },
    [showNote],
  )
  const quoteText = useCallback((text: string) => {
    quoteRef.current?.(quoteTranscriptText(text))
  }, [])
  const holdMessage = useCallback(
    (text: string, action?: MessageAction, timeLabel?: string) => {
      if (action === undefined) setActionMessage({ text, timeLabel })
      else if (action === 'copy') copyMessage(text)
      else if (action === 'quote') quoteText(text)
      else setSelectText(text)
    },
    [copyMessage, quoteText],
  )

  const messageActions = useMemo<SheetAction[]>(() => {
    if (!actionText) return []
    const actions: SheetAction[] = [{ label: 'Copy text', onPress: () => copyMessage(actionText) }]
    if (onQuote) {
      actions.push({ label: 'Quote in reply', onPress: () => quoteText(actionText) })
    }
    if (Platform.OS !== 'web' || !selectsInPlace()) {
      actions.push({ label: 'Select text', onPress: () => setSelectText(actionText) })
    }
    return actions
  }, [actionText, copyMessage, onQuote, quoteText])

  const renderTailRow = (row: Row, index: number, preceding?: readonly Row[]) => (
    <View key={row.key}>
      <TranscriptDayMark
        entry={row}
        index={index}
        rows={rows}
        suffixRows={suffixRows}
        presentation={presentation}
        preceding={preceding}
      />
      <TranscriptFeedRow
        row={row}
        arrived={suffixArrivedKeys.has(row.key)}
        highlighted={false}
        dimmed={query.trim().length > 0}
        reduceMotion={reduceMotion}
        liveQuestion={
          statePendingKey === row.key || (live && pendingKey !== null && pendingKey === row.key)
        }
        streaming={false}
        mailReply={mailReply}
        onQuoteText={onQuote}
        assetContext={assetContext}
        onAnswer={answerRow}
        answerInteractionId={answerInteractionId}
        onRefPress={onRefPress ? pressRowRef : undefined}
        onRetryPending={onRetryPending ? retryPendingRow : undefined}
        onDiscardPending={onDiscardPending ? discardPendingRow : undefined}
        onSendAgainPending={onSendAgainPending ? sendAgainPendingRow : undefined}
        onRetractPending={onRetractPending ? retractPendingRow : undefined}
        onHold={holdMessage}
      />
    </View>
  )

  const viewportContent = (
    <View style={styles.listFrame} collapsable={false}>
      <TranscriptViewport
        ref={listRef}
        identity={transcriptId}
        visibleInsets={{
          top: topInset + (Platform.OS !== 'web' && findOpen ? space.sm + findBarHeight : 0),
          bottom: bottomInset,
        }}
        moreAbove={moreAbove}
        loadingOlder={loadingOlder}
        onLoadOlder={onLoadOlder}
        onFollowChange={followChanged}
        data={viewportRows.data}
        extraData={viewportRows}
        positionOfKey={viewportPositionOfKey}
        keyExtractor={(row) => (typeof row === 'string' ? row : row.key)}
        anchorKeys={
          presentation
            ? undefined
            : (entry) => {
                if (isWorkRunChild(entry)) return [entry.id]
                const row = entry as Row
                return row.kind === 'tools'
                  ? (row.blocks?.map((block) => block.item.id) ?? [row.item.id])
                  : [row.key]
              }
        }
        contentContainerStyle={[
          styles.content,
          {
            paddingHorizontal: layoutMargin,
            paddingTop: space.xl + topInset,
            paddingBottom: space.md + bottomInset,
          },
        ]}
        refreshControl={refreshControl}
        {...refreshAccessibilityProps}
        ListEmptyComponent={suffixRows.length === 0 ? emptyComponent : undefined}
        // The iOS chat convention: dragging the transcript down slides the
        // keyboard away with the finger (Messages, Mail, Slack). Android and
        // web get the discrete on-drag dismissal. `handled` keeps a tap on a
        // message/ref chip from being swallowed by keyboard dismissal while
        // typing — taps outside interactive children still dismiss.
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        keyboardShouldPersistTaps="handled"
        ListFooterComponent={
          <>
            {preview ? (
              <TurnPreviewRows
                source={preview}
                drawn={previewDrawn.current}
                dimmed={query.trim().length > 0}
                reduceMotion={reduceMotion}
                mailReply={mailReply}
                onQuoteText={onQuote}
                assetContext={assetContext}
                onAnswer={answerRow}
                onRefPress={onRefPress ? pressRowRef : undefined}
                onHold={holdMessage}
              />
            ) : null}
            {suffixRows.map((row, index) => renderTailRow(row, rows.length + index))}
            <TranscriptTail state={liveRunKey === undefined ? tail : undefined} />
            {footer ? <View style={styles.footer}>{footer}</View> : null}
          </>
        }
        renderItem={({ item: entry, index: viewportIndex }) => {
          const index = viewportRows.sourceIndex(viewportIndex)
          if (isWorkRunChild(entry)) {
            const source = rows[index] as Row
            return (
              <WorkRunChildRow
                child={entry}
                presentation={presentation}
                seed={
                  presentation || source.kind !== 'tools'
                    ? undefined
                    : source.blocks?.[entry.ordinal]
                }
                transcript={presentation ? undefined : transcript}
                sourceIds={rowSources.get(entry.key)}
                highlighted={search.activeRow === index}
                found={entry.id === activeChildId}
                dimmed={query.trim().length > 0 && !search.matchingRows.has(index)}
                mailReply={mailReply}
                onQuote={onQuote}
                onRefPress={onRefPress ? pressRowRef : undefined}
                onHold={holdMessage}
              />
            )
          }
          const key = typeof entry === 'string' ? entry : entry.key
          const props = {
            arrived: arrivedKeys.has(key) && !tookPreviewPlace(entry as string | Row),
            highlighted: search.activeRow === index,
            dimmed: query.trim().length > 0 && !search.matchingRows.has(index),
            reduceMotion,
            liveQuestion:
              statePendingKey === key || (live && pendingKey !== null && pendingKey === key),
            // The caret belongs to the answer being written, never to a
            // finished one (POD-9050).
            streaming: false,
            liveRun: key === liveRunKey,
            runExpanded: viewportRows.expandedKeys.has(key),
            onToggleRun: toggleRun,
            mailReply,
            onQuoteText: onQuote,
            assetContext,
            onAnswer: answerRow,
            answerInteractionId,
            onRefPress: onRefPress ? pressRowRef : undefined,
            onRetryPending: onRetryPending ? retryPendingRow : undefined,
            onDiscardPending: onDiscardPending ? discardPendingRow : undefined,
            onSendAgainPending: onSendAgainPending ? sendAgainPendingRow : undefined,
            onRetractPending: onRetractPending ? retractPendingRow : undefined,
            onHold: holdMessage,
          }
          const content =
            presentation && typeof entry === 'string' ? (
              <RetainedTranscriptRow presentation={presentation} rowKey={entry} {...props} />
            ) : (
              <ObservedTranscriptRow
                transcript={transcript}
                collapseContext={collapseContext}
                sourceIds={rowSources.get(key)}
                row={entry as Row}
                {...props}
              />
            )
          return (
            <View>
              {viewportIndex === 0 && !moreAbove && olderMessages ? (
                // Why the chat starts here (POD-9195); the words are the web's.
                <Text testID="older-messages-note" style={styles.olderMessages}>
                  {olderMessages}
                </Text>
              ) : null}
              {viewportIndex === 0 && !moreAbove && thinkingNote ? (
                // Not a transcript row: one quiet line at the very start of a
                // conversation whose harness records no thinking (POD-9063).
                <Text testID="thinking-note" numberOfLines={1} style={styles.thinkingNote}>
                  {thinkingNote}
                </Text>
              ) : null}
              {placedPendingRows
                .get(index)
                ?.map((row, pendingIndex, pending) =>
                  renderTailRow(row, index, pending.slice(0, pendingIndex)),
                )}
              <TranscriptDayMark
                entry={entry}
                index={index}
                rows={rows}
                presentation={presentation}
                preceding={placedPendingRows.get(index)}
              />
              {content}
            </View>
          )
        }}
      />

      {findOpen ? (
        <View
          style={[styles.findBar, topInset > 0 && { top: space.sm + topInset }]}
          onLayout={
            Platform.OS === 'web'
              ? undefined
              : (event) => setFindBarHeight(event.nativeEvent.layout.height)
          }
        >
          <TextInput
            autoFocus
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel="Find in transcript"
            value={query}
            onChangeText={(value) => {
              setQuery(value)
              setCursor(0)
            }}
            placeholder="Find in transcript…"
            placeholderTextColor={color.textFaint}
            style={styles.findInput}
            {...(Platform.OS === 'ios'
              ? { podiumLiteralPunctuation: true, smartInsertDelete: false }
              : {})}
            returnKeyType="search"
            onSubmitEditing={() => search.total > 0 && setCursor((value) => value + 1)}
          />
          <Text style={styles.findCount}>
            {query.trim() ? (search.total ? `${search.position}/${search.total}` : 'none') : ''}
          </Text>
          <PressableScale
            accessibilityRole="button"
            accessibilityLabel="Previous match"
            disabled={search.total === 0}
            onPress={() => setCursor((value) => value - 1)}
            style={styles.findButton}
          >
            <Icon as={ChevronUp} size={15} color={color.textDim} />
          </PressableScale>
          <PressableScale
            accessibilityRole="button"
            accessibilityLabel="Next match"
            disabled={search.total === 0}
            onPress={() => setCursor((value) => value + 1)}
            style={styles.findButton}
          >
            <Icon as={ChevronDown} size={15} color={color.textDim} />
          </PressableScale>
          <PressableScale
            accessibilityRole="button"
            accessibilityLabel="Close transcript search"
            onPress={() => {
              setFindOpen(false)
              setQuery('')
            }}
            style={styles.findButton}
          >
            <Icon as={X} size={15} color={color.textDim} />
          </PressableScale>
        </View>
      ) : null}

      <JumpToNewest
        visible={!atTail}
        unread={unread}
        lift={(overlayInset ?? bottomInset) + space.md}
        reduceMotion={reduceMotion}
        onPress={pinToNewest}
      />

      <QuickNote note={note} lift={(overlayInset ?? bottomInset) + space.md} />

      <ActionSheet
        visible={actionMessage !== null}
        title="Message"
        subtitle={actionMessage?.timeLabel}
        actions={messageActions}
        onClose={() => setActionMessage(null)}
      />
      <SelectTextSheet
        text={selectText}
        onClose={() => setSelectText(null)}
        onCopy={copyMessage}
        onQuote={onQuote ? quoteText : undefined}
      />
    </View>
  )
  return (
    <ThoughtHostContext value={thoughtHost}>
      <WorkRunDisclosures key={transcriptId} identity={disclosureIdentity}>
        {viewportContent}
      </WorkRunDisclosures>
    </ThoughtHostContext>
  )
})

const styles = StyleSheet.create({
  olderMessages: {
    ...sans(400),
    color: color.textDim,
    fontSize: 12,
    lineHeight: 17,
    textAlign: 'center',
    marginBottom: space.md,
  },
  thinkingNote: {
    ...sans(400),
    color: color.textMicro,
    fontSize: 12,
    lineHeight: 17,
    // One line of a known height: it lands with the first page's rows.
    height: 17,
    textAlign: 'center',
    marginBottom: space.md,
  },
  listFrame: {
    flex: 1,
    minHeight: 0,
    // The page colour (board Chat: black in dark): the transcript is the page.
    backgroundColor: color.bg,
  },
  footer: {
    marginTop: space.xs,
    marginBottom: space.sm,
  },
  content: {
    paddingHorizontal: space.lg,
    paddingTop: space.xl,
    paddingBottom: space.md,
    // A short conversation rests on the composer instead of hanging from the
    // header — the desktop chat's bottom-anchored feel (POD-338).
    flexGrow: 1,
    justifyContent: 'flex-end',
  },
  rowWrap: {
    marginBottom: space.lg,
  },
  feedRow: {
    minWidth: 0,
  },
  // Board Chat rhythm: one 12pt gap between every feed item, murmurs
  // included; an operator turn opens with one extra 12 above its bubble.
  turnOpen: {
    marginTop: space.md,
    marginBottom: space.md,
  },
  turnBeat: {
    marginBottom: space.md,
  },
  turnBind: {
    marginBottom: space.md,
  },
  searchHit: {
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: color.accentBorder,
    backgroundColor: color.accentSoft,
  },
  searchDim: {
    opacity: 0.28,
  },
  envelopeRef: { color: color.accentTint, textDecorationLine: 'underline' },
  contextToggle: {
    minHeight: Platform.OS === 'web' ? 44 : 28,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingVertical: 4,
  },
  contextPressed: {
    opacity: 0.6,
  },
  contextGlyph: {
    ...mono(400),
    width: 12,
    color: color.textMicro,
    fontSize: 10,
  },
  contextLabel: {
    ...sans(600),
    color: color.text,
    fontSize: font.tiny,
  },
  contextScroll: {
    maxHeight: 280,
    marginTop: 4,
    borderWidth: 1,
    borderColor: color.border,
    borderRadius: radius.md,
    backgroundColor: color.bg,
    paddingHorizontal: space.sm + 2,
    paddingVertical: space.sm,
  },
  contextBody: {
    ...mono(400),
    color: color.textDim,
    fontSize: font.small,
    lineHeight: leading(font.small),
  },
  // Operator turn — the ONLY elevated surface on the field. No fill of its own:
  // the list paints the page colour, and a full-width copy of it here kept the
  // old appearance's colour after a live dark/light switch, a band behind the
  // bubble until the row re-rendered (POD-2666).
  userWrap: {
    alignSelf: 'stretch',
    alignItems: 'flex-end',
    gap: 4,
    paddingVertical: space.xs,
  },
  // Board Chat's .you: card colour, card radius 8, 8/12 inset, no outline.
  userCard: {
    maxWidth: '84%',
    backgroundColor: color.card,
    borderColor: color.clear,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
  },
  pendingBubbleLine: {
    width: '100%',
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: 8,
  },
  pendingError: {
    ...mono(400),
    marginTop: space.sm,
    color: color.dangerText,
    fontSize: font.tiny,
    lineHeight: leading(font.tiny),
  },
  retry: {
    alignSelf: 'flex-start',
    marginTop: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: 6,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.danger,
  },
  retryPressed: {
    opacity: 0.6,
  },
  retryText: {
    ...sans(700),
    color: color.dangerText,
    fontSize: font.tiny,
  },
  userMetaOutside: {
    ...mono(400),
    paddingRight: 2,
    color: color.textMicro,
    fontSize: font.micro,
    lineHeight: 16,
    minHeight: 16,
  },
  userMetaRow: { flexDirection: 'row', gap: space.md, minHeight: 16 },
  userText: {
    ...sans(400),
    color: color.text,
    fontSize: font.body,
    lineHeight: leading(font.body, 'prose'),
  },
  // Agent prose — flat on the chassis, no bubble.
  proseText: {
    ...sans(400),
    color: color.body,
    fontSize: 16,
    lineHeight: 24,
  },
  // System/interrupt/churn — quiet mono line.
  systemRow: { paddingTop: space.sm, flexShrink: 0 },
  quiet: {
    ...mono(400),
    color: color.textMicro,
    fontSize: font.tiny,
  },
  answerLabelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: space.xs + 2,
  },
  answerLabel: {
    ...monoLabel(),
    color: color.accentTint,
  },
  dayMark: {
    ...sans(600),
    color: color.textMicro,
    fontSize: 12,
    lineHeight: 16,
    textAlign: 'center',
    marginBottom: space.md,
  },
  // Answered ask — one-line receipt.
  receipt: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: space.sm + 1,
  },
  receiptGlyph: {
    ...mono(500),
    color: color.textMicro,
    fontSize: font.small,
  },
  receiptQ: {
    ...sans(400),
    flexShrink: 1,
    color: color.textDim,
    fontSize: font.small,
    lineHeight: leading(font.small, 'prose'),
  },
  receiptPick: {
    ...sans(500),
    color: color.body,
    fontSize: font.tiny,
    borderColor: color.hairline,
    borderWidth: 1,
    borderRadius: radius.xs,
    paddingHorizontal: 7,
    paddingVertical: 1,
    overflow: 'hidden',
    maxWidth: '40%',
  },
  tailWrap: {
    gap: space.md,
    paddingTop: space.sm,
    paddingBottom: space.xs,
  },
  tail: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    minHeight: 28,
  },
  tailMark: {
    ...mono(500),
    color: color.textMicro,
    fontSize: font.tiny,
  },
  tailAttention: {
    color: color.needsYouText,
  },
  tailLabel: {
    ...sans(500),
    color: color.textDim,
    fontSize: font.tiny,
  },
  tailElapsed: {
    ...mono(400),
    color: color.textMicro,
    fontSize: font.micro,
  },
  tailRule: {
    flex: 1,
    height: StyleSheet.hairlineWidth,
    backgroundColor: color.hairline,
  },
  utilityPressed: {
    opacity: 0.55,
  },
  findBar: {
    position: 'absolute',
    top: space.sm,
    left: space.sm,
    right: space.sm,
    minHeight: 40,
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: color.borderStrong,
    backgroundColor: color.surfaceHigh,
    paddingLeft: space.md,
    paddingRight: 2,
  },
  findInput: {
    ...sans(400),
    flex: 1,
    minWidth: 0,
    color: color.text,
    // Mobile Safari zooms focused form controls below 16px. The body/input
    // token stays above that threshold without disabling user page zoom.
    fontSize: font.body,
    paddingVertical: 0,
    // The bar is the field's frame, and its caret the focus mark.
    ...(Platform.OS === 'web' ? ({ outlineStyle: 'none', minHeight: 44 } as object) : null),
  },
  findCount: {
    ...mono(400),
    minWidth: 34,
    textAlign: 'right',
    color: color.textMicro,
    fontSize: font.micro,
  },
  findButton: {
    width: Platform.OS === 'web' ? 44 : 32,
    height: Platform.OS === 'web' ? 44 : 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** Full-width so the pill centres itself; `bottom` is set per render from the
   *  composer's measured height. `box-none` keeps the feed tappable around it. */
  newestLayer: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
  },
  newest: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    height: 38,
    paddingLeft: space.sm + 2,
    paddingRight: space.md,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.borderStrong,
    backgroundColor: color.surfaceHigh,
  },
  newestText: {
    ...sans(600),
    color: color.text,
    fontSize: font.tiny,
  },
  // MURMUR (board Chat, POD-2380): 13/16 tertiary text, a 14pt glyph in an
  // 8pt-gapped row of at least 24pt, an 11pt mono clock at the trailing edge.
  murmur: { gap: space.xs },
  murmurLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    minHeight: Platform.OS === 'web' ? 28 : 24,
  },
  murmurPressed: { opacity: 0.6 },
  murmurGlyph: { width: 14, alignItems: 'center', justifyContent: 'center' },
  murmurText: {
    flex: 1,
    minWidth: 0,
    ...sans(),
    fontSize: font.tiny,
    lineHeight: 16,
    color: color.textMicro,
  },
  murmurStrong: { ...sans(600), color: color.textDim },
  murmurLive: { color: color.workingText },
  murmurAsked: { color: color.needsYouText },
  wellResult: {
    ...mono(400),
    fontSize: font.micro,
    lineHeight: 16,
    color: color.textFaint,
  },
  murmurFailed: { color: color.dangerText },
  murmurClock: {
    ...mono(),
    fontSize: font.micro,
    lineHeight: 16,
    color: color.textMicro,
    fontVariant: ['tabular-nums'],
  },
  // The opened fold: a quaternary-fill well, card radius 8, 8/12 inset.
  well: {
    backgroundColor: color.quaternaryFill,
    borderRadius: 8,
    paddingVertical: space.sm,
    paddingHorizontal: space.md,
    gap: space.xs,
  },
  // Split the same well into natural-height viewport cells. Spacing and fill
  // remain continuous; there is no inner scroller or fixed child height.
  runHeader: { marginBottom: 0, paddingBottom: space.xs },
  runHeaderHit: {
    borderBottomWidth: 0,
    borderBottomLeftRadius: 0,
    borderBottomRightRadius: 0,
  },
  runChild: {
    backgroundColor: color.quaternaryFill,
    paddingHorizontal: space.md,
    paddingBottom: space.xs,
  },
  runChildFirst: {
    paddingTop: space.sm,
    borderTopLeftRadius: 8,
    borderTopRightRadius: 8,
  },
  runChildLast: {
    paddingBottom: space.sm,
    borderBottomLeftRadius: 8,
    borderBottomRightRadius: 8,
    marginBottom: space.md,
  },
  runChildHit: {
    borderLeftWidth: 1,
    borderRightWidth: 1,
    borderColor: color.accentBorder,
  },
  runChildHitLast: { borderBottomWidth: 1 },
  wellProse: { fontSize: font.small, lineHeight: 20, color: color.text },
  wellMeta: { ...sans(), fontSize: font.tiny, lineHeight: 16, color: color.textMicro },
  wellActions: { flexDirection: 'row', gap: space.sm, paddingTop: space.xs },
  // Control radius 6, 32pt tall: the board's .btn.
  wellButton: {
    height: Platform.OS === 'web' ? 36 : 32,
    paddingHorizontal: space.md,
    borderRadius: radius.sm,
    backgroundColor: color.fill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  wellButtonText: { ...sans(500), fontSize: 14, color: color.text },
})
