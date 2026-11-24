// The Concertmaster's curated chat and its "Needs you" list in the shipping
// materials (POD-7211): the ask card in every state, between the agent's
// messages and the person's card.
// bun --bun x vite --config harness/vite.concertmaster.config.ts
// /harness/concertmaster.html?theme=light|dark&width=760|390&view=chat|dock
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import type { ConcertmasterEntryModel } from '@podium/client-graph/models'
import { CheckCheck, Monitor, Music2 } from 'lucide-react'
import { createRoot } from 'react-dom/client'
import {
  ConcertmasterAskCard,
  type RespondToAsk,
} from '@/features/chat/concertmaster/ConcertmasterAskCard'
import '@/index.css'
import '@/styles.css'

const params = new URLSearchParams(location.search)
document.documentElement.dataset.theme = 'podium'
document.documentElement.classList.toggle('dark', params.get('theme') === 'dark')
const dock = params.get('view') === 'dock'
const width = Number(params.get('width') ?? (dock ? 360 : 760))

const at = (minute: number): string => `2026-11-20T09:${String(minute).padStart(2, '0')}:00.000Z`
const ask = (over: Record<string, unknown>): ConcertmasterEntryModel =>
  ({
    id: `s1\n${String(over.number)}`,
    entryId: String(over.number),
    sessionId: 's1',
    kind: 'ask',
    createdAt: at(10),
    status: 'open',
    open: (over.status ?? 'open') === 'open',
    isAsk: true,
    ...over,
  }) as unknown as ConcertmasterEntryModel

const decision = ask({
  number: 4,
  askKind: 'decision',
  body: 'Ship the new sidebar today?',
  detail: 'Tests are green on desktop. The phone layout has not been checked yet.',
  options: ['Ship today', 'Wait for the phone check'],
  createdAt: at(14),
})
const question = ask({
  number: 5,
  askKind: 'question',
  body: 'Which database should the reporting service use?',
  options: ['Postgres', 'SQLite'],
  createdAt: at(21),
})
const todo = ask({
  number: 6,
  askKind: 'todo',
  body: 'Rotate the staging API key',
  detail: 'The current key expires on Friday; only you can mint a new one.',
  createdAt: at(22),
})
const answered = ask({
  number: 2,
  askKind: 'decision',
  body: 'Keep the old export format for one more release?',
  status: 'answered',
  answer: 'Yes, one more release',
  settledBy: 'user',
  settledAt: at(8),
})
const withdrawn = ask({
  number: 3,
  askKind: 'question',
  body: 'Do you still want the nightly digest?',
  status: 'retracted',
  answer: 'You answered this in chat.',
  settledBy: 'agent',
  settledAt: at(9),
})

const respond: RespondToAsk = () => new Promise((resolve) => setTimeout(() => resolve(true), 600))

function Said({ children, time }: { children: string; time: string }) {
  return (
    <div className="transcript-row cm-said">
      <div className="transcript-body">
        <div className="chat-md">
          <p>{children}</p>
        </div>
        <div className="msg-foot" data-side="left">
          <time className="chat-clk">{time}</time>
        </div>
      </div>
    </div>
  )
}

function You({ children, time }: { children: string; time: string }) {
  return (
    <div className="transcript-row transcript-turn-open">
      <div className="transcript-body transcript-you">
        <div className="transcript-you-bubble">
          <div className="transcript-you-body">
            <div className="chat-md">
              <p>{children}</p>
            </div>
          </div>
        </div>
        <div className="msg-foot" data-side="right">
          <time className="chat-clk">{time}</time>
        </div>
      </div>
    </div>
  )
}

function Row({ entry }: { entry: ConcertmasterEntryModel }) {
  return (
    <div className="transcript-row cm-ask-row">
      <div className="transcript-body">
        <ConcertmasterAskCard entry={entry} onRespond={respond} />
      </div>
    </div>
  )
}

function Chat() {
  return (
    <div className="bg-card px-8 pt-6 pb-4" data-testid="scene">
      <div className="transcript-daymark">
        <span className="transcript-daymark-label">Today</span>
      </div>
      <You time="10:02">Take over the sidebar rework and keep me posted.</You>
      <div className="transcript-row cm-ack">
        <div className="transcript-body">
          <p className="cm-ack-line">
            <CheckCheck className="cm-ack-glyph" size={13} strokeWidth={2} aria-hidden="true" />
            <span className="cm-ack-text">
              On it: taking over the sidebar rework, with helpers on layout and tests.
            </span>
            <time className="chat-clk">10:02</time>
          </p>
        </div>
      </div>
      <Said time="10:06">
        On it. Two agents are on the layout and the tests; I will tell you when there is something
        to look at.
      </Said>
      <Row entry={answered} />
      <Row entry={withdrawn} />
      <Said time="10:14">The rework is merged on the branch and the desktop tests pass.</Said>
      <Row entry={decision} />
      <Row entry={question} />
      <Row entry={todo} />
    </div>
  )
}

const TASKS: { title: string; word: string; label: string; tone: string; nested?: boolean }[] = [
  { title: 'Sidebar layout', word: 'working', label: 'Working', tone: 'cm-dot--live' },
  { title: 'Phone breakpoints', word: 'working', label: 'Working', tone: 'cm-dot--live', nested: true },
  { title: 'Sidebar tests', word: 'needs-you', label: 'Needs you', tone: 'cm-dot--signal' },
  { title: 'Release notes', word: 'not-started', label: 'Not started', tone: 'cm-dot--quiet' },
]

function Dock() {
  return (
    <div className="cm-dock bg-engraved" data-testid="scene">
      <section className="cm-dock-now">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="cm-dock-avatar" aria-hidden="true">
            <Music2 size={15} strokeWidth={1.8} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13.5px] font-semibold text-text-strong">
              Sidebar rework
            </span>
            <span className="block truncate text-[12px] text-live">Working…</span>
          </span>
        </div>
        <p className="cm-dock-notes cm-dock-notes--clamped mt-2.5">
          The rework is merged on the branch and desktop tests pass. Two helpers are on the phone
          layout and the remaining tests; I need your call on shipping before the phone check.
        </p>
      </section>
      <section className="cm-dock-section">
        <header className="cm-dock-section-head">
          <h3 className="cm-dock-section-title">Needs you</h3>
          <span className="cm-dock-count cm-dock-count--signal">3</span>
          <span className="flex-1" />
          <span className="cm-dock-aside">Settled · 2</span>
        </header>
        <div className="flex flex-col gap-2">
          {[decision, question, todo].map((entry) => (
            <ConcertmasterAskCard key={entry.id} entry={entry} dock onRespond={respond} />
          ))}
        </div>
      </section>
      <section className="cm-dock-section">
        <header className="cm-dock-section-head">
          <h3 className="cm-dock-section-title">Working on</h3>
          <span className="cm-dock-count">2</span>
          <span className="flex-1" />
          <span className="cm-dock-aside">Done · 3</span>
        </header>
        <ul className="cm-task-list">
          {TASKS.map((task) => (
            <li key={task.title} className={task.nested ? 'ml-[15px] border-l border-hairline-soft pl-2' : ''}>
              <span className={`cm-task${task.nested ? ' cm-task--nested' : ''}`}>
                <span className={`cm-dot ${task.tone}`} aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{task.title}</span>
                <span className="cm-task-word">{task.label}</span>
              </span>
            </li>
          ))}
        </ul>
      </section>
      <section className="cm-dock-section">
        <header className="cm-dock-section-head">
          <h3 className="cm-dock-section-title">Desktop</h3>
        </header>
        <div className="cm-desktop-empty">
          <Monitor size={16} strokeWidth={1.6} aria-hidden="true" />
          <p className="cm-dock-empty m-0">
            No desktop yet. When your Concertmaster opens one, you watch it here and can take over.
          </p>
        </div>
      </section>
    </div>
  )
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <main style={{ width: `${width}px`, height: dock ? '1100px' : undefined, display: 'flex' }}>
    {dock ? <Dock /> : <Chat />}
  </main>,
)
