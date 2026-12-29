import type { SessionView } from '@podium/client-core/session-values'
import {
  type ChatActivity,
  type ChatRow,
  formatClock,
  toolCallPhrase,
} from '@podium/client-core/values'
import type { SessionModel } from '@podium/client-graph/models'
import type { TranscriptItem } from '@podium/model/browser'
import { observer } from 'mobx-react-lite'
import type { JSX } from 'react'
import { useAgeNow } from '@/lib/clock-hooks'
import { WorkingMark } from '@/lib/motion/WorkingMark'

/**
 * THE TAIL (POD-376) — the end of the feed, as ONE object in three states.
 *
 * It replaces two unrelated placeholders: a three-dot bounce that fired for
 * every tone (working, needs-you, sending) and a separate "Idle for 17m 39s"
 * clock that appeared when the first one didn't. Both said the same thing in
 * different shapes, and the bounce was perpetual motion in a system whose
 * grammar reserves that for one thing.
 *
 * ONE SHAPE, THREE WEIGHTS. A mark, a phrase, a mono figure, and a rule running
 * out to the right edge — so the transcript visibly ENDS somewhere instead of
 * trailing off. What changes between states is weight, not layout:
 *
 *   working   the braille spinner and a counting timer, in the live hue. The
 *             motion grammar's only perpetual motion, and this is the one place
 *             in the feed licensed to use it (DESIGN.md §5, Agent State).
 *   waiting   still, and the brightest of the three. Stillness is what "needs
 *             you" means here, so the row earns the attention keyline and does
 *             NOT recede — it is the one state the reader must act on. It
 *             arrives with a single one-shot morph and then holds.
 *   (absent)  nothing is happening and nothing is being asked, so there is no
 *             row at all — see `transcriptTailState` for why the idle line went.
 *
 * The figures coarsen with the state. Only a live timer earns per-second
 * precision; an idle clock counting "17m 39s → 17m 40s" is motion that says
 * nothing, redrawing 59 times to change one digit the reader was never reading.
 */

/** `chatActivity` speaks in session-state terms ("needs answer") because the
 *  sidebar and the tab strip label sessions, not readers. At the end of the feed
 *  the reader IS the one being addressed, so the phrase says so. */
const WAITING_LABEL: Record<string, string> = {
  'needs answer': 'Waiting for your answer',
  'needs permission': 'Waiting for your approval',
  'plan ready': 'Plan ready for your approval',
}

type TailMode = 'working' | 'sending' | 'wait' | 'waiting' | 'error' | 'interrupted' | 'note'

export interface TranscriptTailState {
  mode: TailMode
  label: string
  detail?: string
  /** Transport receipts deliberately carry no elapsed figure. */
  timerless?: boolean
  /** The dependency started at the tool call, not necessarily at the parent
   *  session's broader working phase. */
  since?: string
}

/**
 * The tail is the single live-status owner. A tool row can name the current
 * call, but it never replaces this marker; tool-result commits therefore cannot
 * make the working indicator disappear. `transcriptTailState` borrows the
 * trailing call only to make the tail's wording more precise.
 */
export function trailingRunIsLive(
  activity: ChatActivity | null,
  lastRow: ChatRow | undefined,
): boolean {
  if (activity?.tone !== 'working' || lastRow?.kind !== 'tools') return false
  if (activity.transient === 'waking') return false
  const last = lastRow.blocks[lastRow.blocks.length - 1]
  if (last?.item.role !== 'tool') return false
  return last.result === undefined && last.item.toolResult === undefined
}

function dependencySubject(item: TranscriptItem): string | undefined {
  const raw = item.toolTitle ?? item.toolInput
  if (!raw) return undefined
  const line = raw.split('\n', 1)[0]?.trim()
  if (!line) return undefined
  return line.length > 58 ? `${line.slice(0, 57).trimEnd()}…` : line
}

function dependencyKind(toolName: string | undefined): 'shell' | 'agent' | undefined {
  const name = toolName?.split(/[.:/]/).at(-1)?.toLowerCase()
  if (
    name === 'bash' ||
    name === 'shell' ||
    name === 'shell_command' ||
    name === 'exec_command' ||
    name === 'run_command'
  ) {
    return 'shell'
  }
  if (name === 'task' || name === 'wait_agent' || name === 'agent_await') return 'agent'
  return undefined
}

/**
 * Turn the generic session badge into the transcript's more precise ending.
 * This is deliberately presentation-only: it reads the tool row the feed has
 * already built and the runtime's existing subagent facts, with no parser or
 * protocol changes.
 */
type TailSession = SessionView | SessionModel

export function transcriptTailState(
  activity: ChatActivity | null,
  session: TailSession | undefined,
  lastRow: ChatRow | undefined,
  since?: string | undefined,
): TranscriptTailState | null {
  const fallbackSince =
    (session && 'agentSince' in session ? session.agentSince : session?.agentState?.since) ?? since
  // THE HAND-OFF IS ALREADY THE TURN (POD-993). The optimistic YOU bubble
  // records delivery, and this is the mark under it: the moment the operator
  // presses send, the feed shows their message and something breathing beneath
  // it, without waiting for the session's first working frame to arrive over the
  // wire. It stays TIMERLESS — transport is not agent computation and the
  // session's previous phase timestamp may be hours old — so the mark moves and
  // no figure counts, which is exactly the truth of the moment.
  if (activity?.transient === 'just-sent') {
    return { mode: 'sending', label: activity.label, timerless: true }
  }
  // Both the agent phase and any unfinished tool belong to the turn before sleep.
  if (activity?.transient === 'waking') {
    return { mode: 'working', label: activity.label.replace(/…$/, ''), since }
  }
  if (activity?.tone === 'working' && lastRow?.kind === 'tools') {
    const last = lastRow.blocks[lastRow.blocks.length - 1]
    if (last) {
      const unresolved = last.result === undefined && last.item.toolResult === undefined
      const item = last.item
      const subject = dependencySubject(item)
      const dependency = dependencyKind(item.toolName)
      if (unresolved && dependency === 'shell') {
        return { mode: 'wait', label: 'Waiting on shell', detail: subject, since: item.ts }
      }
      if (unresolved && dependency === 'agent') {
        const count =
          session && 'agentNativeSubagentCount' in session
            ? session.agentNativeSubagentCount
            : (session?.agentState?.nativeSubagentCount ??
              session?.agentState?.nativeSubagents?.length ??
              1)
        return {
          mode: 'wait',
          label: count === 1 ? 'Waiting on 1 agent' : `Waiting on ${count} agents`,
          detail: subject,
          since: item.ts,
        }
      }
      if (unresolved) {
        return {
          mode: 'working',
          label: toolCallPhrase(item),
          since: item.ts ?? fallbackSince,
        }
      }
    }
  }

  if (activity?.tone === 'working') {
    return { mode: 'working', label: activity.label.replace(/…$/, ''), since: fallbackSince }
  }
  // NEEDS-YOU IS SAID ONCE (POD-2076). A pending decision is an offer, and the
  // offer card above the composer already says "Needs your decision · 8h"; a
  // second divider at the foot of the feed saying the same thing was noise.
  if (activity?.tone === 'attention' && activity.label === 'waiting on decision') return null
  if (activity?.tone === 'attention') {
    return {
      mode: 'waiting',
      label: WAITING_LABEL[activity.label] ?? 'Waiting for you',
      since: fallbackSince,
    }
  }
  if (activity?.tone === 'error') {
    // The badge label IS the phrase now (POD-1601) — it used to be `error:
    // rate_limit`, so this stripped the prefix and un-snaked the token to get
    // something readable. `agentBadge` reads the same phrase table every other
    // surface does, so there is nothing left to undo.
    return {
      mode: 'error',
      label: 'Agent stopped with an error',
      detail: activity.label,
      since: fallbackSince,
    }
  }
  if (activity?.label === 'interrupted') {
    return { mode: 'interrupted', label: 'Interrupted by you', since: fallbackSince }
  }
  if (activity) return { mode: 'note', label: activity.label, since: fallbackSince }
  // NOTHING IS THE RIGHT ENDING (POD-993 round 3). There was an `idle` row here —
  // a dot, the word "Idle" and a clock counting since the last activity — and it
  // was the most common state of the tail, because most transcripts most of the
  // time are not doing anything. It read as a status that needed reading and was
  // never news: a conversation that has stopped is evident from the conversation
  // having stopped. Stillness is the signal (DESIGN.md §5), and the loudest way
  // to say "still" is to say nothing. The tail now appears only while there is
  // something true to report.
  return null
}

/** Seconds in the first minute, then whole minutes: past 60s the seconds digit
 *  is noise, and dropping it is what lets the row stop redrawing. */
function coarseElapsed(ms: number): string {
  if (ms < 60_000) return `${Math.max(0, Math.floor(ms / 1000))}s`
  const m = Math.floor(ms / 60_000)
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`
}

export const TranscriptTail = observer(function TranscriptTail({
  activity,
  since,
  session,
  lastRow,
  inline = false,
}: {
  /** The session's live activity, or null when nothing is running. */
  activity: ChatActivity | null
  /** The wake request time while waking, otherwise the agent's last phase change. */
  since?: string | undefined
  /** Runtime detail used to name subagent dependencies without parser work. */
  session?: TailSession | undefined
  /** The visible tail row supplies the active tool's own subject. */
  lastRow?: ChatRow | undefined
  /** The active turn line draws this owner's mark and timer. */
  inline?: boolean
}): JSX.Element | null {
  const state = transcriptTailState(activity, session, lastRow, since)
  const stateSince = state?.timerless ? undefined : (state?.since ?? since)
  const startedAt = stateSince ? Date.parse(stateSince) : Number.NaN
  const known = !Number.isNaN(startedAt)
  const working = state?.mode === 'working'
  const waitingOnDependency = state?.mode === 'wait'
  // Two clocks so nothing wakes faster than its figure can change: the working
  // timer counts seconds, and an idle one only needs that in its first minute.
  const now = useAgeNow(
    startedAt,
    0,
    known && !!state && !inline,
    working || waitingOnDependency ? 3_600_000 : 60_000,
  )
  const elapsed = known ? Math.max(0, now - startedAt) : 0

  if (!state) return null
  if (inline)
    return (
      <span className="sr-only" role="status" aria-live="polite" data-testid="feed-tail-inline">
        {state.label}
        {state.detail ? ` ${state.detail}` : ''}
      </span>
    )

  const kind = state.mode
  const label = state.label
  // A live timer reads as a clock (0:42); everything else is a duration.
  const figure = !known
    ? null
    : working || waitingOnDependency
      ? formatClock(elapsed)
      : coarseElapsed(elapsed)

  return (
    <div
      // Keyed on the state so a PHASE CHANGE remounts the row and replays its
      // one-shot arrival — the motion grammar's "morph, then be still". A
      // ticking figure inside one state must not re-trigger it, and does not.
      //
      // SENDING AND WORKING ARE ONE MOTION (POD-1595). They are two states but a
      // single continuous event: the operator pressed Enter and the agent picked
      // the turn up. Both draw the same `WorkingMark`, so keying them apart
      // remounted the row mid-stride — the mark restarted from frame zero and the
      // arrival morph replayed — for a transition that changes only a word and
      // the appearance of a timer. Sharing the key lets the mark keep turning
      // through the hand-off and leaves the one-shot arrival for the transitions
      // that really are a change of state.
      key={kind === 'sending' ? 'working' : kind}
      className="feed-tail"
      data-tail={kind}
      data-testid="feed-tail"
      // A live region for the states that CHANGE — a phase transition is worth
      // announcing. Idle is not a change, and would announce on every tick.
      {...(kind === 'working' || kind === 'waiting' || kind === 'sending'
        ? ({ role: 'status', 'aria-live': 'polite' } as const)
        : {})}
    >
      {/* Mark, phrase and figure travel together so the waiting state can put a
          keyline round the three of them without the rule joining in. */}
      <span className="feed-tail-body">
        <span className="feed-tail-mark" aria-hidden="true">
          {working || kind === 'sending' ? (
            <WorkingMark size={24} />
          ) : waitingOnDependency ? (
            <span className="feed-tail-wait">◇</span>
          ) : kind === 'interrupted' ? (
            <span className="feed-tail-stop">□</span>
          ) : (
            <span className="feed-tail-dot" />
          )}
        </span>
        <span className="feed-tail-label">{label}</span>
        {state.detail && <span className="feed-tail-detail">{state.detail}</span>}
        {/* The working timer lives inside the live region, so it is hidden from
            it: a counter that announces once a second says nothing and blocks
            everything else. The still figures stay readable. */}
        {figure !== null && (
          <span className="feed-tail-figure" aria-hidden={working ? 'true' : undefined}>
            {figure}
          </span>
        )}
      </span>
      <span className="feed-tail-rule" aria-hidden="true" />
    </div>
  )
})
