import { reportAgents } from '@podium/client-graph/live-fixture'
// A Concertmaster's sidebar row in each of its states (POD-7705, mark A of
// POD-7703): the shipping row (`WorklistIssueRow`) over a real pool, its
// companion deciding the face and the words, the `concertmaster` feature on.
// The whole column is the sidebar harness with ?concertmaster=1.
//
// bun --bun x vite --config harness/vite.concertmaster-sidebar.config.ts
// /harness/concertmaster-sidebar.html?theme=light|dark
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import { RuntimeProvider } from '@podium/client-core/react'
import { seedInstancePreferences } from '@podium/client-graph/instance-preferences-fixture'
import { MobxPool } from '@podium/client-graph/pool'
import { worklistView } from '@podium/client-graph/worklist/view-model'
import { setClockWakeSource } from '@podium/mobx-helpers'
import type { JSX } from 'react'
import { createRoot } from 'react-dom/client'
import { SIDEBAR_ASIDE_CLASS } from '@/features/worklist/sidebar-common'
import { WorklistIssueRow } from '@/features/worklist/UnifiedIssueRow'
import { browserClockWakeSource } from '@/lib/clock-wake-source'
import { cn } from '@/lib/utils'
import '@/index.css'
import '@/styles.css'

const params = new URLSearchParams(location.search)
document.documentElement.dataset.theme = 'podium'
document.documentElement.classList.toggle('dark', params.get('theme') !== 'light')
setClockWakeSource(browserClockWakeSource)

const now = Date.now()
const ago = (ms: number) => new Date(now - ms).toISOString()
const MIN = 60_000

/** One Concertmaster per state: its session record as the server sends it. */
const STATES: { id: string; label: string; selected?: boolean; session: object }[] = [
  {
    id: 'asks',
    label: 'Asks waiting (2)',
    session: {
      concertmasterAskedAt: ago(9 * MIN),
      concertmasterAskCount: 2,
      agentState: { state: 'idle', since: ago(9 * MIN), outcome: 'done' },
    },
  },
  {
    id: 'one-ask',
    label: 'One ask, still working',
    session: {
      concertmasterAskedAt: ago(3 * MIN),
      concertmasterAskCount: 1,
      agentState: { state: 'working', since: ago(4 * MIN) },
    },
  },
  {
    id: 'working',
    label: 'Working',
    session: { agentState: { state: 'working', since: ago(4 * MIN + 12_000) } },
  },
  {
    id: 'helpers',
    label: 'Waiting on helpers',
    session: {
      agentState: {
        state: 'idle',
        since: ago(18 * MIN),
        outcome: 'done',
        outcome: 'done',
        waitingOn: { agents: 3, commands: 0, timers: 0 },
      },
    },
  },
  {
    id: 'question',
    label: 'Asking in its terminal',
    session: { agentState: { state: 'blocked', since: ago(2 * MIN) } },
  },
  {
    id: 'idle',
    label: 'Idle',
    session: { agentState: { state: 'idle', since: ago(25 * MIN), outcome: 'done' } },
  },
  {
    id: 'hibernated',
    label: 'Hibernated',
    session: {
      status: 'hibernated',
      agentState: { state: 'idle', since: ago(3 * 60 * MIN), outcome: 'done' },
    },
  },
  {
    id: 'selected',
    label: 'Selected, working',
    selected: true,
    session: { agentState: { state: 'working', since: ago(4 * MIN + 12_000) } },
  },
  {
    id: 'plain',
    label: 'Not a Concertmaster (unchanged)',
    session: { concertmaster: false, agentState: { state: 'working', since: ago(12 * MIN) } },
  },
]

const pool = new MobxPool({ selectedIssueId: 'selected', coarseNow: now })
reportAgents(pool)
pool.apply({
  type: 'replace',
  rows: STATES.flatMap(({ id, session }, i) => [
    {
      kind: 'issue',
      id,
      value: {
        id,
        seq: 810 + i,
        title: 'Ship the reporting service',
        stage: 'in_progress',
        repoPath: '/repo',
        createdAt: ago(2 * 24 * 60 * MIN),
        updatedAt: ago(MIN),
        readAt: ago(0),
      },
    },
    {
      kind: 'session',
      id: `cm-${id}`,
      value: {
        sessionId: `cm-${id}`,
        issueId: id,
        cwd: '/repo',
        agentKind: 'claude-code',
        status: 'live',
        archived: false,
        concertmaster: true,
        createdAt: ago(2 * 24 * 60 * MIN),
        lastActiveAt: ago(MIN),
        ...session,
      },
    },
  ]) as never,
})
seedInstancePreferences(pool, {
  deployment: { updateChannel: 'edge' },
  experimental: { concertmaster: true },
})
const worklist = worklistView(pool)

function States(): JSX.Element {
  return (
    <aside className={cn(SIDEBAR_ASIDE_CLASS, 'py-2')} style={{ width: 306 }}>
      {STATES.map(({ id, label, selected }) => (
        <div key={id} className="pb-2" data-testid={`state-${id}`}>
          <div className="px-[22px] pt-2 pb-1 font-mono text-[8.5px] font-medium tracking-[0.12em] text-text-faint uppercase">
            {label}
          </div>
          <WorklistIssueRow
            model={worklist.row(pool.issueObject(id))}
            now={now}
            active={selected === true}
            onSelectIssue={() => {}}
            onSelectPanelForIssue={() => {}}
            onOpenIssue={() => {}}
            onRenameIssue={() => {}}
          />
        </div>
      ))}
    </aside>
  )
}

// The row's not-saved mark asks the runtime for its pool; with none attached
// it draws nothing, as on a row with no write in flight.
const runtime = {} as never

createRoot(document.getElementById('root') as HTMLElement).render(
  <RuntimeProvider runtime={runtime}>
    <style>
      {'html, body, #root { height: 100%; margin: 0; } body { background: var(--background); }'}
    </style>
    <main data-testid="scene" className="flex" style={{ width: 306 }}>
      <States />
    </main>
  </RuntimeProvider>,
)
