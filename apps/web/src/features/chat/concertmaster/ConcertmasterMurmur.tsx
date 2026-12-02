/**
 * THE END OF A CONCERTMASTER'S CHAT (POD-7527): what the agent is doing right
 * now, as a murmur in its own voice ("Reading the code", "Running the tests",
 * "Waiting for your answer") beside its mark, in place of the transcript's
 * "Working…" line and braille cell.
 *
 * The words come from `murmurOf` (client-core), which reads the runtime state
 * and the call in flight and only ever answers with fixed phrases, so nothing
 * of the command, the path or the agent's own notes reaches the chat. The
 * transcript loads behind the curated chat, which is where the call in flight
 * is read from; it is not drawn.
 *
 * ACTIVITY LABELS (POD-7528). While the murmur is on screen it holds the
 * session's `murmurLabel` reading, and the server's labeller (the person's
 * background model) writes a phrase for the call in flight in terms of their
 * request. The label replaces the fixed phrase only while its call is the one
 * in flight; until it arrives, and when labels are off or fail, the fixed
 * phrase stands.
 *
 * A PHRASE STAYS LONG ENOUGH TO READ. Calls come in bursts (three reads and a
 * search inside a second), and a phrase that flickers through them says
 * nothing. A new phrase in the same tone waits until the current one has stood
 * for {@link DWELL_MS}, and then the latest one wins. A change of tone (work to
 * waiting, waiting to rest) is news and shows at once.
 *
 * It lives in the feed's tail slot, which never changes size, so its arrival
 * and departure move no geometry; idle draws nothing at all.
 */

import {
  type Murmur,
  type MurmurOverride,
  type MurmurTool,
  murmurLabelOverride,
  murmurOf,
  murmurStateOf,
} from '@podium/client-core/values'
import { openConcertmasterAskIds } from '@podium/client-graph/concertmaster'
import { observer } from '@podium/client-graph/react'
import type { SessionId } from '@podium/model/browser'
import { type JSX, useEffect, useRef, useState } from 'react'
import { MurmurBot } from '@/lib/motion/MurmurBot'
import type { ChatSurface } from '../use-chat-layout'
import './concertmaster-murmur.css'

/** How long a phrase stands before another in the same tone may replace it. */
export const DWELL_MS = 1400
/** How long the outgoing phrase takes to leave. Matches the CSS. */
const SWAP_MS = 280

/** The call in flight at the end of the transcript, if one is. */
function callInFlight(view: ChatSurface['view']): MurmurTool | undefined {
  const presentation = view.presentation
  if (!presentation.computeReady) return undefined
  const row = presentation.tailRow(presentation.visibleRows.at(-1))
  if (row?.kind !== 'tools') return undefined
  const last = row.blocks[row.blocks.length - 1]
  if (!last || last.item.role !== 'tool') return undefined
  if (last.result !== undefined || last.item.toolResult !== undefined) return undefined
  const item = last.item
  return {
    id: item.toolUseId ?? item.id,
    name: item.toolName,
    input: item.toolInput,
    title: item.toolTitle,
    paths: item.toolPaths,
  }
}

/** The murmur the chat's facts describe right now. */
export function liveMurmur(
  chat: ChatSurface,
  sessionId: SessionId,
  override?: MurmurOverride,
): Murmur | null {
  const view = chat.view
  const session = view.session
  const activity = view.activity
  // The transcript is only read while the agent computes: nothing else needs
  // the call in flight, and an idle chat should not derive its rows.
  const computing = activity?.tone === 'working'
  const tool = computing ? callInFlight(view) : undefined
  const state = murmurStateOf({
    activity,
    status: session?.status,
    phase: session?.agentPhase,
    awaitingHelpers: session?.agentState?.awaitingSubagents,
    offline: view.presenceOfflineMachineName !== null,
    toolInFlight: tool !== undefined,
    transcriptKnown: computing && view.presentation.computeReady && view.presentation.rowCount > 0,
    openAsks: openConcertmasterAskIds(chat.conversation.pool, sessionId).length,
  })
  return murmurOf(state, tool, { override })
}

/** The murmur as shown: held for its dwell, then the latest one. */
export function useSteadyMurmur(murmur: Murmur | null): Murmur | null {
  const [shown, setShown] = useState(murmur)
  const shownAt = useRef(Date.now())
  const latest = useRef(murmur)
  latest.current = murmur
  const same =
    shown?.phrase === murmur?.phrase &&
    shown?.tone === murmur?.tone &&
    shown?.gesture === murmur?.gesture
  useEffect(() => {
    if (same) return
    const show = () => {
      shownAt.current = Date.now()
      setShown(latest.current)
    }
    // A change of tone, or appearing or leaving, is news: at once.
    if (!murmur || !shown || murmur.tone !== shown.tone) return show()
    const wait = DWELL_MS - (Date.now() - shownAt.current)
    if (wait <= 0) return show()
    const timer = setTimeout(show, wait)
    return () => clearTimeout(timer)
  }, [same, murmur, shown])
  return shown
}

interface PhraseItem {
  id: number
  text: string
  leaving: boolean
}

/** The phrases on screen: the current one, and for a moment the one it replaced. */
function usePhraseSwap(text: string): PhraseItem[] {
  const [items, setItems] = useState<PhraseItem[]>([{ id: 0, text, leaving: false }])
  useEffect(() => {
    setItems((prev) => {
      const current = prev[prev.length - 1]
      if (current?.text === text) return prev
      const outgoing = prev
        .filter((item) => !item.leaving)
        .map((item) => ({ ...item, leaving: true }))
      return [...outgoing, { id: (current?.id ?? 0) + 1, text, leaving: false }]
    })
    const timer = setTimeout(
      () => setItems((prev) => prev.filter((item) => !item.leaving)),
      SWAP_MS,
    )
    return () => clearTimeout(timer)
  }, [text])
  return items
}

/**
 * One murmur, drawn: the mark and the phrase. Pure, so the layout harness can
 * draw every state without a session behind it.
 */
export function MurmurLine({ murmur }: { murmur: Murmur }): JSX.Element {
  const phrases = usePhraseSwap(murmur.phrase)
  return (
    <div
      className="cm-murmur"
      data-tone={murmur.tone}
      data-activity={murmur.activity}
      data-testid="concertmaster-murmur"
    >
      <span className="cm-murmur-mark" aria-hidden="true">
        <MurmurBot gesture={murmur.gesture} tone={murmur.tone} />
      </span>
      <span className="cm-murmur-words" aria-hidden="true">
        {phrases.map((item) => (
          <span
            key={item.id}
            className={item.leaving ? 'cm-murmur-phrase is-leaving' : 'cm-murmur-phrase'}
          >
            {item.text}
          </span>
        ))}
      </span>
    </div>
  )
}

/**
 * The murmur for one Concertmaster's chat, or nothing while it is idle.
 *
 * Assistive tech hears the agent's state, not each phrase: the live region
 * carries the state's own words ("Working on it", "Waiting for your answer"),
 * so a run of tool calls is not read out one by one.
 */
export const ConcertmasterMurmur = observer(function ConcertmasterMurmur({
  chat,
  sessionId,
  override,
}: {
  chat: ChatSurface
  sessionId: SessionId
  /** Replaces the fixed phrases; by default, the session's activity labels. */
  override?: MurmurOverride
}): JSX.Element {
  // Read whenever the murmur is mounted: holding the reading is what lets the
  // server label calls, and only while this chat is on screen.
  const label = chat.view.session?.murmurLabel
  const shown = useSteadyMurmur(liveMurmur(chat, sessionId, override ?? murmurLabelOverride(label)))
  const announced = shown ? murmurAnnouncement(shown) : ''
  return (
    <>
      {shown && <MurmurLine murmur={shown} />}
      <span className="sr-only" role="status" aria-live="polite">
        {announced}
      </span>
    </>
  )
})

/** What a screen reader hears for a murmur: its tone's words, not the call's. */
function murmurAnnouncement(murmur: Murmur): string {
  if (murmur.tone !== 'live') return murmur.phrase
  if (murmur.activity === 'sending' || murmur.activity === 'waking') return murmur.phrase
  return 'Working'
}
