import { useThoughtDisclosure } from '@podium/client-core/react'
import {
  type ChatBlock,
  THINKING_LABEL,
  THOUGHT_SUMMARY_LABEL,
  thinkingTimeLabel,
  thoughtLabel,
  thoughtOpens,
} from '@podium/client-core/values'
import { streamItemIdOf } from '@podium/harness/browser'
import type { SessionId } from '@podium/model/browser'
import { Brain, ChevronRight } from 'lucide-react'
import { observer } from 'mobx-react-lite'
import {
  type MouseEvent,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useClock } from '@/lib/clock-hooks'
import { renderMarkdown } from '@/lib/markdown'
import { handleChatMdClick } from './chat-md-click'
import { MetaGlyph } from './MetaGlyph'
import { FOLD_GEOMETRY_EVENT } from './turn-fold'

const COPY_ACK_MS = 1400

/**
 * Put the line's top back where it was before its text opened or closed
 * (POD-9063). The text grows BELOW the line, so the reader's place is the
 * line itself: whatever else moved the scroller (a tail still pinned, a
 * browser's own anchoring), the line ends where it began, to the pixel.
 */
export function keepLineTop(scroller: HTMLElement, line: HTMLElement, topBefore: number): void {
  const moved = line.getBoundingClientRect().top - topBefore
  if (Math.abs(moved) >= 0.5) scroller.scrollTop += moved
}

/**
 * THE AGENT'S FINISHED THINKING, AS THE CHAT DRAWS IT (POD-9052, POD-9063):
 * one quiet line among the turn's work, "Thought for 12s", that opens on a
 * click to show the text below it. Never a message: the answer's own quote
 * and copy never reach it, and its text is not part of a selection of the
 * answer (`user-select: none`); the opened text has its own copy action.
 *
 * Open or closed is the reader's choice, kept on the conversation, so it
 * outlives the row leaving the window and a chat switch. A redacted thought
 * shows its line and duration and nothing to open.
 *
 * WHILE THE AGENT THINKS (POD-9068) the same line reads "Thinking…" with its
 * running time, and opened, its text grows. The choice is kept under the
 * thought's stream identity, which its finished item carries too, so when the
 * finished thought takes the row's place the line becomes "Thought for 12s"
 * where it stands, still open if it was.
 */
export const ThoughtLine = observer(function ThoughtLine({
  block,
  index,
  forceOpen = false,
  sessionId,
  cwd,
  openFile,
}: {
  block: ChatBlock
  index?: number | undefined
  /** Find landed here: show the text without changing the reader's choice. */
  forceOpen?: boolean
  sessionId?: SessionId
  cwd?: string
  openFile?: (sessionId: SessionId, path: string) => void
}) {
  const { item } = block
  const running = block.running === true
  const opens = thoughtOpens(item)
  const { open: wantsOpen, toggle } = useThoughtDisclosure(streamItemIdOf(item), forceOpen)
  const open = opens && wantsOpen
  const label = running ? THINKING_LABEL : thoughtLabel(item)
  const bodyId = useId()
  const root = useRef<HTMLDivElement>(null)
  const topBefore = useRef<number | null>(null)
  const drawnOpen = useRef(open)

  const onToggle = useCallback(() => {
    topBefore.current = root.current?.getBoundingClientRect().top ?? null
    toggle()
  }, [toggle])

  // Runs in the commit that opened or closed the text, before paint. A
  // mount draws nothing new for the feed to measure.
  useLayoutEffect(() => {
    const before = topBefore.current
    topBefore.current = null
    if (drawnOpen.current === open) return
    drawnOpen.current = open
    const line = root.current
    const scroller = line?.closest<HTMLElement>('[data-feed-scroller]')
    if (!line || !scroller) return
    if (before !== null) keepLineTop(scroller, line, before)
    scroller.dispatchEvent(new Event(FOLD_GEOMETRY_EVENT))
  }, [open])

  const summary = item.thinking?.visibility === 'summary'
  const face = (
    <>
      <span className="work-line-glyph" aria-hidden="true">
        <Brain size={15} strokeWidth={1.5} aria-hidden="true" />
      </span>
      <span className="work-line-phrase">{label}</span>
      {running && <ThinkingTime since={item.ts} />}
      {opens && (
        <ChevronRight className="work-line-chev" size={12} strokeWidth={1.5} aria-hidden="true" />
      )}
    </>
  )
  return (
    <div
      ref={root}
      className="work-line thought-line min-w-0"
      data-block={index !== undefined && index >= 0 ? index : undefined}
      data-open={open ? 'true' : 'false'}
      data-thought={item.thinking?.visibility ?? 'full'}
      data-running={running || undefined}
      data-testid="thought-line"
    >
      {opens ? (
        <button
          data-pressable
          type="button"
          className="work-line-row"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={onToggle}
        >
          {face}
        </button>
      ) : (
        <div className="work-line-row thought-line-still">{face}</div>
      )}
      {open && (
        <ThoughtText
          id={bodyId}
          text={item.text}
          summary={summary}
          sessionId={sessionId}
          cwd={cwd}
          openFile={openFile}
        />
      )}
    </div>
  )
})

/** How long the thought has run so far, from the shared one-second clock. */
function ThinkingTime({ since }: { since: string | undefined }) {
  const now = useClock(1_000)
  return (
    <span className="work-line-time thought-line-time" data-testid="thinking-time">
      {thinkingTimeLabel({ ts: since }, now)}
    </span>
  )
}

function ThoughtText({
  id,
  text,
  summary,
  sessionId,
  cwd,
  openFile,
}: {
  id: string
  text: string
  summary: boolean
  sessionId?: SessionId | undefined
  cwd?: string | undefined
  openFile?: ((sessionId: SessionId, path: string) => void) | undefined
}) {
  const html = useMemo(() => renderMarkdown(text), [text])
  const [copied, setCopied] = useState(false)
  const ack = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copy = useCallback(() => {
    const clipboard = navigator.clipboard
    if (!clipboard) return
    void clipboard.writeText(text.trim()).then(() => {
      setCopied(true)
      if (ack.current) clearTimeout(ack.current)
      ack.current = setTimeout(() => setCopied(false), COPY_ACK_MS)
    })
  }, [text])
  const onClick = useCallback(
    (event: MouseEvent) => {
      if (sessionId !== undefined && cwd !== undefined && openFile)
        handleChatMdClick(event, sessionId, cwd, openFile)
    },
    [sessionId, cwd, openFile],
  )
  return (
    <div id={id} className="thought-body" data-testid="thought-text">
      <button
        data-pressable
        type="button"
        className="msg-action thought-copy"
        data-message-action="copy-thought"
        onClick={copy}
        title="Copy thinking"
        aria-label={copied ? 'Thinking copied' : 'Copy thinking'}
      >
        <MetaGlyph name={copied ? 'check' : 'copy'} />
      </button>
      {summary && <div className="thought-body-kind">{THOUGHT_SUMMARY_LABEL}</div>}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: delegated clicks activate semantic links in the sanitized markdown. */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: keyboard users activate those anchors natively. */}
      <div
        className="chat-md thought-md"
        onClick={onClick}
        // biome-ignore lint/security/noDangerouslySetInnerHtml: renderMarkdown sanitizes with DOMPurify
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </div>
  )
}
