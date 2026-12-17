// THE THOUGHT LINE (POD-9063) in the real work run and line components.
// bunx vite --config vite.harness.config.ts
// /harness/thought-line.html?theme=light|dark&open=0|1 — click the work line to unfold it.
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import { ThoughtDisclosure, TranscriptGraph } from '@podium/client-core/conversation'
import { ThoughtHostContext } from '@podium/client-core/react'
import { asSessionId, type TranscriptItem } from '@podium/model'
import { createRoot } from 'react-dom/client'
import { ToolBatchView } from '@/features/chat/ToolBatchView'
import '@/index.css'
import '@/styles.css'
import './chat-gallery.css'

const params = new URLSearchParams(location.search)
document.documentElement.dataset.theme = 'podium'
document.documentElement.classList.toggle('dark', params.get('theme') === 'dark')
const open = params.get('open') === '1'
const t = (s: number) => new Date(Date.UTC(2026, 11, 17, 10, 4, s)).toISOString()

const items: TranscriptItem[] = [
  {
    id: 'think-1',
    role: 'thinking',
    ts: t(0),
    text: 'The guard runs before the session row exists, so the **first** send has nothing to check against.\n\nTwo ways out: move the guard after the insert, or let the insert carry the check. The second keeps one transaction.',
    thinking: { visibility: 'full', endTs: t(12) },
  },
  {
    id: 'c1',
    role: 'tool',
    ts: t(13),
    text: '',
    toolName: 'Read',
    toolUseId: 'c1',
    toolInput: 'apps/server/src/sends.ts',
    durationMs: 400,
  },
  {
    id: 'think-2',
    role: 'thinking',
    ts: t(14),
    text: 'Summary: the insert already takes the session lock; the check fits there.',
    thinking: { visibility: 'summary', endTs: t(14.4) },
  },
  {
    id: 'c2',
    role: 'tool',
    ts: t(15),
    text: '',
    toolName: 'Bash',
    toolUseId: 'c2',
    toolInput: 'bun run test:file -- apps/server/src/sends.test.ts',
    durationMs: 9_000,
  },
  {
    id: 'think-3',
    role: 'thinking',
    ts: t(25),
    text: '',
    thinking: { visibility: 'redacted', endTs: t(28) },
  },
]

const graph = new TranscriptGraph(items)
const row = graph.structuralRow('think-1')
const thoughts = new ThoughtDisclosure()
if (open) {
  thoughts.setOpen('think-1', true)
  thoughts.setOpen('think-2', true)
}

function App() {
  if (row?.kind !== 'tools') return <p>expected a work run</p>
  return (
    <ThoughtHostContext value={{ thoughts }}>
      <main className="gallery-harness" style={{ width: `${params.get('width') ?? 780}px` }}>
        <header className="gallery-harness-header">
          <strong>Thought line</strong>
          <span>Chat</span>
        </header>
        <div className="gallery-harness-feed" data-feed-scroller="">
          <div className="transcript-row">
            <div className="transcript-body transcript-you">
              <div className="transcript-you-bubble">
                <div className="transcript-you-body">
                  <div className="chat-md">
                    <p>The first send after a restart fails the guard. Fix it.</p>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <ToolBatchView
            row={row}
            run={graph.run('think-1')}
            index={1}
            highlighted={false}
            dimmed={false}
            forceOpen={false}
            sessionId={asSessionId('thought-proof')}
            cwd="/repo"
            openFile={() => {}}
          />
          <div className="gallery-harness-answer">
            <span>Podium</span>
            <p>Fixed: the insert now carries the guard, so the first send passes.</p>
          </div>
        </div>
      </main>
    </ThoughtHostContext>
  )
}

const root = document.getElementById('root')
if (!root) throw new Error('Missing thought harness root')
createRoot(root).render(<App />)
