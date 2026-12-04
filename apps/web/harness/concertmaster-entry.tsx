// The Concertmaster's curated chat and its "Needs you" list in the shipping
// materials (POD-7211): the ask card in every state, between the agent's
// messages and the person's card.
// bun --bun x vite --config harness/vite.concertmaster.config.ts
// /harness/concertmaster.html?theme=light|dark&width=760|390&view=chat|dock|desktop|murmur|murmur-live|labels|labels-live
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import {
  type MurmurState,
  type MurmurTool,
  murmurLabelOverride,
  murmurOf,
} from '@podium/client-core/values'
import type { ConcertmasterEntryModel } from '@podium/client-graph/models'
import { CheckCheck, Monitor, Music2 } from 'lucide-react'
import { type JSX, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ConcertmasterAskCard,
  type RespondToAsk,
} from '@/features/chat/concertmaster/ConcertmasterAskCard'
import { MemoryEntry, type UndoMemory } from '@/features/chat/concertmaster/ConcertmasterFeed'
import { MurmurLine, useSteadyMurmur } from '@/features/chat/concertmaster/ConcertmasterMurmur'
import { MurmurBot } from '@/lib/motion/MurmurBot'
import { DesktopScene } from './concertmaster-desktop-scene'
import '@/index.css'
import '@/styles.css'

const params = new URLSearchParams(location.search)
document.documentElement.dataset.theme = 'podium'
document.documentElement.classList.toggle('dark', params.get('theme') === 'dark')
const view = params.get('view') ?? 'chat'
const dock = view === 'dock' || view === 'desktop'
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

// Memory receipts (POD-7746, design G5): a save, a correction, and one undone.
const receipt = (over: Record<string, unknown>): ConcertmasterEntryModel =>
  ({ sessionId: 's1', kind: 'memory', ...over }) as unknown as ConcertmasterEntryModel
const remembered = receipt({
  id: 's1\nr1',
  entryId: `${at(3)}_r_m61abcd`,
  body: 'Prefers to review layout changes on the phone first.',
  createdAt: at(3),
})
const corrected = receipt({
  id: 's1\nr2',
  entryId: `${at(15)}_r_m62bcde-m40aaaa`,
  body: 'The sidebar release moved to Thursday.',
  createdAt: at(15),
})
const undone = receipt({
  id: 's1\nr3',
  entryId: `${at(16)}_r_m63cdef`,
  body: 'Wants a digest every evening.',
  createdAt: at(16),
  status: 'undone',
})
const undoMemory: UndoMemory = () => new Promise((resolve) => setTimeout(() => resolve(true), 600))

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
      <MemoryEntry entry={remembered} onUndo={undoMemory} />
      <Row entry={answered} />
      <Row entry={withdrawn} />
      <Said time="10:14">The rework is merged on the branch and the desktop tests pass.</Said>
      <MemoryEntry entry={corrected} onUndo={undoMemory} />
      <MemoryEntry entry={undone} onUndo={undoMemory} />
      <Row entry={decision} />
      <Row entry={question} />
      <Row entry={todo} />
    </div>
  )
}

const TASKS: { title: string; word: string; label: string; tone: string; nested?: boolean }[] = [
  { title: 'Sidebar layout', word: 'working', label: 'Working', tone: 'cm-dot--live' },
  {
    title: 'Phone breakpoints',
    word: 'working',
    label: 'Working',
    tone: 'cm-dot--live',
    nested: true,
  },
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
            <li
              key={task.title}
              className={task.nested ? 'ml-[15px] border-l border-hairline-soft pl-2' : ''}
            >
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

// The murmur at the end of the chat (POD-7527): every state, and the calls
// that refine the working one.
const MURMURS: readonly [string, MurmurState, MurmurTool?][] = [
  ['sending', 'sending'],
  ['waking', 'waking'],
  ['thinking', 'thinking'],
  ['compacting', 'compacting'],
  ['Read src/ChatView.tsx', 'working', { name: 'Read', paths: ['/repo/src/ChatView.tsx'] }],
  ['Edit chat.test.ts', 'working', { name: 'Edit', paths: ['/repo/src/chat.test.ts'] }],
  ['Bash bun run test', 'working', { name: 'Bash', input: 'bun run test' }],
  ['Bash git commit', 'working', { name: 'Bash', input: 'git commit -m "x"' }],
  ['Grep', 'working', { name: 'Grep', input: 'murmur' }],
  ['WebSearch', 'working', { name: 'WebSearch', input: 'x' }],
  ['podium agent spawn', 'working', { name: 'Bash', input: 'podium agent spawn --issue 7' }],
  ['Task (subagent)', 'working', { name: 'Task' }],
  ['podium concertmaster say', 'working', { name: 'Bash', input: 'podium concertmaster say hi' }],
  ['desktop control', 'working', { name: 'mcp__computer-use__left_click' }],
  ['awaiting helpers', 'awaiting-helpers'],
  ['needs answer', 'needs-answer'],
  ['needs approval', 'needs-approval'],
  ['open ask / decision', 'needs-you'],
  ['hibernated', 'hibernated'],
  ['offline', 'offline'],
  ['error', 'error'],
  ['interrupted', 'interrupted'],
]

function Slot({ state, tool }: { state: MurmurState; tool?: MurmurTool }) {
  const murmur = murmurOf(state, tool)
  return <div className="feed-tail-slot">{murmur && <MurmurLine murmur={murmur} />}</div>
}

function MurmurScene() {
  return (
    <div className="bg-card px-8 pt-6 pb-4" data-testid="scene">
      <You time="10:02">Take over the sidebar rework and keep me posted.</You>
      <Said time="10:06">
        On it. Two agents are on the layout and the tests; I will tell you when there is something
        to look at.
      </Said>
      <Slot state="working" tool={{ name: 'Bash', input: 'bun run test' }} />
      <div className="mt-6 grid grid-cols-[180px_1fr] items-center gap-x-4 border-t border-hairline-soft pt-3">
        {MURMURS.map(([label, state, tool]) => (
          <div key={label} className="contents">
            <span className="font-mono text-[10.5px] text-text-dim">{label}</span>
            <Slot state={state} tool={tool} />
          </div>
        ))}
      </div>
    </div>
  )
}

/** The murmur as it moves: one slot walking through a turn. */
const SEQUENCE: readonly [string, MurmurState, MurmurTool?][] = [
  ...MURMURS.filter(([, state]) => state === 'working' || state === 'thinking'),
  ['needs answer', 'needs-answer'],
]

function MurmurLive() {
  const [index, setIndex] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setIndex((i) => (i + 1) % SEQUENCE.length), 2400)
    return () => clearInterval(timer)
  }, [])
  const [, state, tool] = SEQUENCE[index]!
  return (
    <div className="bg-card px-8 pt-6 pb-4" data-testid="scene">
      <Said time="10:06">The rework is merged on the branch and the desktop tests pass.</Said>
      <You time="10:07">Great. Can you check the phone layout too?</You>
      <Slot state={state} tool={tool} />
    </div>
  )
}

// Activity labels (POD-7528): the label the background model wrote for each
// call, put through the murmur's own override path, beside the fixed phrase
// the murmur shows until the label arrives (or when labels are off).
const LABELLED: readonly [MurmurTool, string][] = [
  [{ id: 'c1', name: 'Grep', input: 'loginRedirect' }, 'Looking for where the login redirects'],
  [
    { id: 'c2', name: 'Read', paths: ['/repo/web/src/login.test.ts'] },
    'Reading the failing login test',
  ],
  [
    { id: 'c3', name: 'Bash', input: 'bun test login.test.ts' },
    'Checking why the login test fails',
  ],
  [
    { id: 'c4', name: 'Edit', paths: ['/repo/web/src/session.ts'] },
    'Keeping you signed in on reload',
  ],
  [{ id: 'c5', name: 'Bash', input: 'bun run test' }, 'Making sure nothing else broke'],
  [{ id: 'c6', name: 'Bash', input: 'git commit -m "x"' }, 'Saving the login fix'],
]

function Labelled({ tool, label }: { tool: MurmurTool; label: string | undefined }) {
  const override = murmurLabelOverride(label ? { callId: tool.id ?? '', label } : undefined)
  const murmur = murmurOf('working', tool, { override })
  return <div className="feed-tail-slot">{murmur && <MurmurLine murmur={murmur} />}</div>
}

function LabelsScene() {
  return (
    <div className="bg-card px-8 pt-6 pb-4" data-testid="scene">
      <You time="10:02">The login test fails on the phone after a reload. Can you fix it?</You>
      <Said time="10:03">On it. I will find out why the session is lost and tell you.</Said>
      <Labelled tool={LABELLED[2]![0]} label={LABELLED[2]![1]} />
      <div className="mt-6 grid grid-cols-[1fr_1fr] items-center gap-x-6 border-t border-hairline-soft pt-3">
        <span className="font-mono text-[10.5px] text-text-dim">fixed phrase</span>
        <span className="font-mono text-[10.5px] text-text-dim">activity label</span>
        {LABELLED.map(([tool, label]) => (
          <div key={tool.id} className="contents">
            <Labelled tool={tool} label={undefined} />
            <Labelled tool={tool} label={label} />
          </div>
        ))}
      </div>
    </div>
  )
}

/** A turn as the person sees it: each call shows its fixed phrase, then its label once it arrives. */
function LabelsLive() {
  const [index, setIndex] = useState(0)
  const [arrived, setArrived] = useState(false)
  useEffect(() => {
    setArrived(false)
    const label = setTimeout(() => setArrived(true), 900)
    const next = setTimeout(() => setIndex((index + 1) % LABELLED.length), 4200)
    return () => {
      clearTimeout(label)
      clearTimeout(next)
    }
  }, [index])
  const [tool, label] = LABELLED[index]!
  const override = murmurLabelOverride(arrived ? { callId: tool.id ?? '', label } : undefined)
  const shown = useSteadyMurmur(murmurOf('working', tool, { override }))
  return (
    <div className="bg-card px-8 pt-6 pb-4" data-testid="scene">
      <You time="10:02">The login test fails on the phone after a reload. Can you fix it?</You>
      <div className="feed-tail-slot">{shown && <MurmurLine murmur={shown} />}</div>
    </div>
  )
}

/** The mark large, one face per gesture, for judging the drawing itself. */
const FACES = [
  ['think', 'live'],
  ['read', 'live'],
  ['search', 'live'],
  ['write', 'live'],
  ['run', 'live'],
  ['talk', 'live'],
  ['delegate', 'live'],
  ['wake', 'live'],
  ['wait', 'waiting'],
  ['rest', 'resting'],
  ['stop', 'stopped'],
] as const

function Faces() {
  return (
    <div className="flex flex-wrap gap-6 bg-card px-8 py-6" data-testid="scene">
      {FACES.map(([gesture, tone]) => (
        <div key={gesture} className="flex flex-col items-center gap-2">
          <MurmurBot gesture={gesture} tone={tone} size={72} />
          <span className="font-mono text-[10.5px] text-text-dim">{gesture}</span>
        </div>
      ))}
      <div className="flex items-end gap-4">
        {[11, 15, 22].map((size) => (
          <MurmurBot key={size} gesture="think" tone="live" size={size} />
        ))}
      </div>
    </div>
  )
}

const scenes: Record<string, () => JSX.Element> = {
  chat: Chat,
  dock: Dock,
  desktop: DesktopScene,
  murmur: MurmurScene,
  faces: Faces,
  'murmur-live': MurmurLive,
  labels: LabelsScene,
  'labels-live': LabelsLive,
}
const Scene = scenes[view] ?? Chat

createRoot(document.getElementById('root') as HTMLElement).render(
  <main style={{ width: `${width}px`, ...(dock ? { height: '1100px', display: 'flex' } : {}) }}>
    <Scene />
  </main>,
)
