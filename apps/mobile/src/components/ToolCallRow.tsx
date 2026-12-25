import { useThoughtDisclosure } from '@podium/client-core/react'
import {
  activitySingletonDisplay,
  type ChatBlock,
  failLine,
  formatClock,
  isThoughtBlock,
  resolveToolEdit,
  THINKING_LABEL,
  THOUGHT_SUMMARY_LABEL,
  thinkingTimeLabel,
  thoughtLabel,
  thoughtOpens,
  toolSubject,
  toolVerdict,
} from '@podium/client-core/values'
import { streamItemIdOf } from '@podium/harness/browser'
import { observer } from 'mobx-react-lite'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { Platform, StyleSheet, Text, View } from 'react-native'
import { useClock } from '../lib/clock-hooks'
import { copyText } from '../lib/copy-text'
import { color, mono, radius, sans, space } from '../theme/theme'
import { Icon } from './Icon'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  Globe,
  Lightbulb,
  Mail,
  Search,
  SquareTerminal,
  Users,
} from './icons'
import { PressableScale } from './PressableScale'
import { ToolCallContent } from './ToolCallContent'
import { ToolDescription } from './ToolDescription'
import { useWorkRunDisclosure } from './work-run-disclosure'

const ToolCallDetails = lazy(() => import('./ToolCallDetails'))

/** A call opens in its fold before the full recorded output needs a sheet.
 *  The agent's recorded thinking sits among the calls as one quiet line that
 *  opens (POD-9052, POD-9063). */
export function ToolCallRow({
  block,
  forceOpen = false,
}: {
  block: ChatBlock
  forceOpen?: boolean
}) {
  return isThoughtBlock(block) ? (
    <ThoughtRow block={block} forceOpen={forceOpen} />
  ) : (
    <CallRow block={block} />
  )
}

const COPY_ACK_MS = 1400

/**
 * THE AGENT'S FINISHED THINKING ON THE PHONE (POD-9063): "Thought for 12s",
 * one quiet line that opens its text below on a tap. Open or closed is kept
 * on the conversation; the transcript's host holds the first visible row
 * still before the text grows (`beforeToggle` → `retainPosition`). Never a
 * message: no hold menu, so quoting or selecting an answer never takes it;
 * the opened text has its own copy action. A redacted thought has its line
 * and duration and nothing to open.
 *
 * While the agent thinks (POD-9068) the line reads "Thinking…" with its
 * running time, and opened, its text grows. The choice is kept under the
 * thought's stream identity, which the finished item carries too, so it is
 * still open when the finished thought replaces the running one.
 */
export const ThoughtRow = observer(function ThoughtRow({
  block,
  forceOpen = false,
}: {
  block: ChatBlock
  /** Find landed here: show the text without changing the reader's choice. */
  forceOpen?: boolean
}) {
  const { item } = block
  const running = block.running === true
  const opens = thoughtOpens(item)
  const { open: wantsOpen, toggle } = useThoughtDisclosure(streamItemIdOf(item), forceOpen)
  const open = opens && wantsOpen
  const label = running ? THINKING_LABEL : thoughtLabel(item)
  const summary = item.thinking?.visibility === 'summary'
  const face = (
    <>
      <Icon as={Lightbulb} size={14} color={color.textMicro} />
      <Text style={styles.thought} numberOfLines={1}>
        {label}
      </Text>
      {running ? <ThinkingTime since={item.ts} /> : null}
      {opens ? (
        <Icon as={open ? ChevronDown : ChevronRight} size={12} color={color.textMicro} />
      ) : null}
    </>
  )
  return (
    <View testID="thought-row">
      {opens ? (
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel={`${open ? 'Collapse' : 'Expand'} thinking: ${label}`}
          accessibilityState={{ expanded: open }}
          aria-expanded={open}
          onPress={toggle}
          style={({ pressed }) => [styles.row, pressed && styles.pressed]}
        >
          {face}
        </PressableScale>
      ) : (
        <View accessible accessibilityLabel={label} style={styles.row}>
          {face}
        </View>
      )}
      {open ? <ThoughtText text={item.text} summary={summary} /> : null}
    </View>
  )
})

/** How long the thought has run so far, from the shared one-second clock. */
function ThinkingTime({ since }: { since: string | undefined }) {
  const now = useClock(1_000)
  return (
    <Text testID="thinking-time" style={styles.meta}>
      {thinkingTimeLabel({ ts: since }, now)}
    </Text>
  )
}

function ThoughtText({ text, summary }: { text: string; summary: boolean }) {
  const [copied, setCopied] = useState(false)
  const ack = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (ack.current) clearTimeout(ack.current)
    },
    [],
  )
  const copy = useCallback(() => {
    void copyText(text.trim()).then((done) => {
      if (!done) return
      setCopied(true)
      if (ack.current) clearTimeout(ack.current)
      ack.current = setTimeout(() => setCopied(false), COPY_ACK_MS)
    })
  }, [text])
  return (
    <View testID="thought-text" style={styles.thoughtBody}>
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel={copied ? 'Thinking copied' : 'Copy thinking'}
        onPress={copy}
        style={styles.thoughtCopy}
      >
        <Icon as={copied ? Check : Copy} size={13} color={color.textMicro} />
      </PressableScale>
      {summary ? <Text style={styles.thoughtKind}>{THOUGHT_SUMMARY_LABEL}</Text> : null}
      <Text style={styles.thoughtText}>{text.trim()}</Text>
    </View>
  )
}

function CallRow({ block }: { block: ChatBlock }) {
  const [open, setOpen] = useWorkRunDisclosure(`call:${block.item.id}`)
  const [showAll, setShowAll] = useState(false)
  const { item } = block
  const result = block.result ?? item.toolResult
  const verdict = toolVerdict(result, item.toolEffects)
  const display = activitySingletonDisplay(block)
  const mail =
    display.kind === 'sent-note' || display.kind === 'inbox-read' ? display.mail : undefined
  const description = mail
    ? mail.op === 'note'
      ? `Note to ${mail.to}`
      : mail.notes === undefined
        ? 'Read notes'
        : `Read ${mail.notes} notes`
    : toolSubject(item, Number.POSITIVE_INFINITY) || item.toolName || 'Call'
  const glyph = mail
    ? Mail
    : item.toolName === 'Bash'
      ? SquareTerminal
      : item.toolName === 'Task'
        ? Users
        : item.toolName === 'WebFetch' || item.toolName === 'WebSearch'
          ? Globe
          : item.toolName === 'Grep' || item.toolName === 'Glob'
            ? Search
            : FileText
  const edit = resolveToolEdit(item)
  const files = item.toolPaths?.length ?? 0
  return (
    <View>
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel={`${open ? 'Collapse' : 'Expand'} call: ${description}`}
        accessibilityState={{ expanded: open }}
        aria-expanded={open}
        onPress={() => setOpen(!open)}
        style={({ pressed }) => [styles.row, pressed && styles.pressed]}
      >
        <Icon as={glyph} size={14} color={verdict === 'err' ? color.dangerText : color.textMicro} />
        <View style={styles.body}>
          <ToolDescription toolName={mail ? undefined : item.toolName} command={description} />
        </View>
        {edit && edit.added > 0 ? (
          <Text style={[styles.meta, styles.added]}>+{edit.added}</Text>
        ) : null}
        {edit && edit.removed > 0 ? (
          <Text style={[styles.meta, styles.removed]}>−{edit.removed}</Text>
        ) : null}
        {files > 1 ? <Text style={styles.meta}>{files} files</Text> : null}
        {item.durationMs !== undefined ? (
          <Text style={styles.meta}>{formatClock(item.durationMs)}</Text>
        ) : null}
      </PressableScale>
      {verdict === 'err' && (!open || edit) ? (
        <Text style={styles.failure} numberOfLines={2}>
          {failLine(result)}
        </Text>
      ) : null}
      {open ? (
        <View style={styles.preview}>
          <ToolCallContent block={block} preview />
          <PressableScale
            accessibilityRole="button"
            accessibilityLabel={`Show all for ${description}`}
            onPress={() => setShowAll(true)}
            style={styles.showAll}
          >
            <Text style={styles.showAllText}>Show all</Text>
          </PressableScale>
        </View>
      ) : null}
      {showAll ? (
        <Suspense fallback={null}>
          <ToolCallDetails block={block} onClose={() => setShowAll(false)} />
        </Suspense>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: Platform.OS === 'web' ? 44 : 32,
    gap: space.sm,
  },
  body: { flex: 1, minWidth: 0 },
  pressed: { opacity: 0.6 },
  meta: { ...mono(400), color: color.textMicro, fontSize: 11 },
  added: { color: color.workingText },
  removed: { color: color.dangerText },
  failure: { ...mono(400), color: color.dangerText, fontSize: 12, lineHeight: 16, marginLeft: 22 },
  preview: { marginLeft: 22, gap: space.xs },
  showAll: {
    alignSelf: 'flex-start',
    minHeight: Platform.OS === 'web' ? 44 : 32,
    paddingHorizontal: space.sm,
    justifyContent: 'center',
    borderRadius: radius.control,
  },
  showAllText: { ...sans(500), color: color.textDim, fontSize: 13 },
  thought: { ...sans(400), color: color.textDim, fontSize: 13, flexShrink: 1 },
  thoughtBody: {
    marginLeft: 6,
    paddingLeft: 15,
    paddingRight: Platform.OS === 'web' ? 44 : 34,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderLeftColor: color.hairline,
    marginBottom: space.xs,
  },
  thoughtKind: { ...sans(500), color: color.textMicro, fontSize: 12, lineHeight: 18 },
  // The copy action rides the text's first line instead of a row of its own.
  thoughtCopy: {
    position: 'absolute',
    top: Platform.OS === 'web' ? -12 : -4,
    right: 0,
    minWidth: Platform.OS === 'web' ? 44 : 32,
    minHeight: Platform.OS === 'web' ? 44 : 28,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.control,
  },
  thoughtText: { ...sans(400), color: color.textDim, fontSize: 14, lineHeight: 20 },
})
