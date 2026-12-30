/**
 * THE CONCERTMASTER TAB (POD-7524): the right-dock panel of a session marked as
 * a Concertmaster, and its own tab, apart from the Task tab.
 *
 * The chat scrolls; this does not. It is where the Concertmaster keeps what
 * should stay in front of its person while the conversation moves on, in the
 * order a person reads it:
 *
 *  1. NOW: who it is, what it is doing this moment, and the one paragraph it
 *     keeps on where things stand (the issue's state, `podium issue state`).
 *  2. NEEDS YOU: its open asks (questions, decisions, to-dos), answerable here,
 *     with the settled ones under a fold. The same cards as in the chat, over
 *     the same records, so settling one here settles it there.
 *  3. WORKING ON: the work it has handed out, a flight deck cut down to one
 *     line per task (its state word, its title, whether an agent is on it).
 *  4. DESKTOP: the Linux desktop it controls, which the person can watch and
 *     take over (POD-7526).
 *
 * Everything here is read from records the device already syncs; the panel
 * holds the session's conversation while it is shown.
 */

import { chatActivity } from '@podium/client-core/values'
import { isConcertmasterSession } from '@podium/client-graph/concertmaster'
import { here } from '@podium/client-graph/lookup'
import { missionView } from '@podium/client-graph/mission-view'
import type { MobxPool } from '@podium/client-graph/pool'
import { observer } from '@podium/client-graph/react'
import { LOADING } from '@podium/client-graph/worklist/rollup'
import type { SessionId } from '@podium/model/browser'
import { countedWord, type TaskWord } from '@podium/model/browser'
import type { SyncSubmitTransport } from '@podium/protocol'
import { Music2 } from 'lucide-react'
import { type JSX, type ReactNode, useState } from 'react'
import { cn } from '@/lib/utils'
import { ConcertmasterDesktopSection } from '../desktop/ConcertmasterDesktopSection'
import { ConcertmasterNeedsYou } from './ConcertmasterNeedsYou'

/** One section: a quiet label, an optional count, and its body. */
function Section({
  title,
  count,
  attention = false,
  aside,
  children,
  testId,
}: {
  title: string
  count?: number
  attention?: boolean
  aside?: ReactNode
  children: ReactNode
  testId: string
}): JSX.Element {
  return (
    <section className="cm-dock-section" data-testid={testId}>
      <header className="cm-dock-section-head">
        <h3 className="cm-dock-section-title">{title}</h3>
        {count !== undefined && count > 0 && (
          <span className={cn('cm-dock-count', attention && 'cm-dock-count--signal')}>{count}</span>
        )}
        <span className="flex-1" />
        {aside}
      </header>
      {children}
    </section>
  )
}

/** NOW: the agent's name, what it is doing, and where things stand. */
const Now = observer(function Now({
  pool,
  sessionId,
}: {
  pool: MobxPool
  sessionId: SessionId
}): JSX.Element {
  const session = here(pool.model('session', sessionId))
  const issue = session?.issueId ? here(pool.model('issue', session.issueId)) : undefined
  const loadedNotes = issue?.activityNotes
  const notes = typeof loadedNotes === 'string' ? loadedNotes.trim() : undefined
  const [expanded, setExpanded] = useState(false)
  const name = session?.name || session?.title || 'Concertmaster'
  const activity = session ? chatActivity(session, false) : null
  const doing =
    activity?.label ??
    (session?.status === 'hibernated' || session?.status === 'exited' ? 'Resting' : 'Ready')
  return (
    <section className="cm-dock-now" data-testid="concertmaster-dock-now">
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="cm-dock-avatar" aria-hidden="true">
          <Music2 size={15} strokeWidth={1.8} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13.5px] font-semibold text-text-strong">
            {name}
          </span>
          <span
            className={cn(
              'block truncate text-[12px]',
              activity?.tone === 'working' ? 'text-live' : 'text-muted-foreground',
              activity?.tone === 'attention' && 'text-primary',
            )}
            data-testid="concertmaster-dock-doing"
          >
            {doing}
          </span>
        </span>
      </div>
      {notes ? (
        <div className="mt-2.5">
          <p
            className={cn('cm-dock-notes', !expanded && 'cm-dock-notes--clamped')}
            data-testid="concertmaster-dock-notes"
          >
            {notes}
          </p>
          {notes.length > 240 && (
            <button
              data-pressable
              type="button"
              className="mt-1 text-[11.5px] text-text-dim hover:text-foreground"
              aria-expanded={expanded}
              onClick={() => setExpanded((open) => !open)}
            >
              {expanded ? 'Less' : 'More'}
            </button>
          )}
        </div>
      ) : null}
    </section>
  )
})

const WORD_TONE: Record<TaskWord, string> = {
  error: 'cm-dot--error',
  'needs-you': 'cm-dot--signal',
  working: 'cm-dot--live',
  waiting: 'cm-dot--idle',
  unknown: 'cm-dot--quiet',
  idle: 'cm-dot--idle',
  blocked: 'cm-dot--blocked',
  'not-started': 'cm-dot--quiet',
  done: 'cm-dot--done',
}

type Deck = ReturnType<ReturnType<typeof missionView>['deck']>

/** One task the Concertmaster handed out, and (one level down) its own tasks. */
const TaskRow = observer(function TaskRow({
  deck,
  id,
  depth,
  onOpen,
}: {
  deck: Deck
  id: string
  depth: number
  onOpen: (issueId: string) => void
}): JSX.Element | null {
  const row = deck.model(id)
  if (!row) return null
  const word = row.word
  const children = depth === 0 ? row.deckChildren : LOADING
  const agents = row.workingAgentCount
  return (
    <li>
      <button
        data-pressable
        type="button"
        className={cn(
          'cm-task',
          depth > 0 && 'cm-task--nested',
          word === 'done' && 'cm-task--done',
        )}
        onClick={() => onOpen(id)}
        title={`Open ${row.displayRef}`}
        data-testid="concertmaster-task"
        data-word={word}
      >
        <span
          className={cn('cm-dot', WORD_TONE[row.state.standings.own.stale ? 'unknown' : word])}
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1 truncate">{row.title}</span>
        <span className="cm-task-word">
          {row.state.label}
          {typeof agents === 'number' && agents > 1 ? ` · ${agents}` : ''}
        </span>
      </button>
      {children !== LOADING && children.length > 0 && (
        <ul className="cm-task-list">
          {children.map((child) => (
            <TaskRow key={child} deck={deck} id={child} depth={depth + 1} onOpen={onOpen} />
          ))}
        </ul>
      )}
    </li>
  )
})

/** WORKING ON: the tasks under the Concertmaster's issue, open ones first. */
const WorkingOn = observer(function WorkingOn({
  pool,
  sessionId,
  onOpenIssue,
}: {
  pool: MobxPool
  sessionId: SessionId
  onOpenIssue: (issueId: string) => void
}): JSX.Element {
  const session = here(pool.model('session', sessionId))
  const issueId = session?.issueId
  const deck = issueId ? missionView(pool).deck(issueId) : undefined
  const ids = deck ? deck.childrenIn(issueId as string) : []
  const [showDone, setShowDone] = useState(false)
  if (ids === LOADING) {
    return (
      <Section title="Working on" testId="concertmaster-dock-tasks">
        <p className="cm-dock-empty">Loading…</p>
      </Section>
    )
  }
  const open = deck ? ids.filter((id) => deck.model(id)?.word !== 'done') : []
  const done = deck ? ids.filter((id) => deck.model(id)?.word === 'done') : []
  const active = open.filter(
    (id) => deck && countedWord(deck.model(id).state.standings.own) === 'working',
  ).length
  return (
    <Section
      title="Working on"
      count={active}
      testId="concertmaster-dock-tasks"
      aside={
        done.length > 0 ? (
          <button
            data-pressable
            type="button"
            className="cm-dock-aside"
            aria-expanded={showDone}
            onClick={() => setShowDone((shown) => !shown)}
          >
            {showDone ? 'Hide done' : `Done · ${done.length}`}
          </button>
        ) : null
      }
    >
      {deck && open.length > 0 ? (
        <ul className="cm-task-list">
          {open.map((id) => (
            <TaskRow key={id} deck={deck} id={id} depth={0} onOpen={onOpenIssue} />
          ))}
        </ul>
      ) : (
        <p className="cm-dock-empty">
          Nothing in the background. Work it hands to helpers shows up here.
        </p>
      )}
      {deck && showDone && done.length > 0 && (
        <ul className="cm-task-list cm-task-list--done">
          {done.map((id) => (
            <TaskRow key={id} deck={deck} id={id} depth={1} onOpen={onOpenIssue} />
          ))}
        </ul>
      )}
    </Section>
  )
})

/** DESKTOP: the Linux desktop it controls, live, which the person can take
 *  over (POD-7526). */
function Desktop({
  pool,
  transport,
  sessionId,
}: {
  pool: MobxPool
  transport: SyncSubmitTransport
  sessionId: SessionId
}): JSX.Element {
  return (
    <Section title="Desktop" testId="concertmaster-dock-desktop">
      <ConcertmasterDesktopSection pool={pool} transport={transport} sessionId={sessionId} />
    </Section>
  )
}

/** The panel. `sessionId` is the session on screen; a session that is not a
 *  Concertmaster gets a line saying so (the rail hides the tab for it). */
export const ConcertmasterDock = observer(function ConcertmasterDock({
  pool,
  transport,
  sessionId,
  onOpenIssue,
}: {
  pool: MobxPool
  transport: SyncSubmitTransport
  sessionId: SessionId | null
  onOpenIssue: (issueId: string) => void
}): JSX.Element {
  const session = sessionId ? here(pool.model('session', sessionId)) : undefined
  if (!sessionId || !isConcertmasterSession(pool, session)) {
    return (
      <div className="p-3.5 text-[12px] text-muted-foreground" data-testid="concertmaster-dock">
        The session on screen is not a Concertmaster. Make one from a session's ⋯ menu.
      </div>
    )
  }
  return (
    <div className="cm-dock" data-testid="concertmaster-dock">
      <Now pool={pool} sessionId={sessionId} />
      <ConcertmasterNeedsYou pool={pool} transport={transport} sessionId={sessionId} />
      <WorkingOn pool={pool} sessionId={sessionId} onOpenIssue={onOpenIssue} />
      <Desktop pool={pool} transport={transport} sessionId={sessionId} />
    </div>
  )
})
