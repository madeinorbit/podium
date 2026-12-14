/** Isolated shipping notice/model. The baseline module is extracted from the parent commit by the capture. */
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import { observer } from 'mobx-react-lite'
import { lazy, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { InterruptNotice } from '@/features/chat/InterruptNotice'
import { CommandStatusStripView } from '@/features/issues/issue-page/CommandStatusStrip'
import { commandStripView } from '@/features/issues/issue-page/command-status-strip-view'
import { SessionCommandStatusStrip } from '@/features/terminal/SessionCommandStatusStrip'
import { pool, scene, sessionId } from './stop-notice-stub'
import '@/index.css'
import '@/styles.css'

const params = new URLSearchParams(location.search)
const before = params.has('before')
const terminal = params.get('surface') === 'terminal'
document.documentElement.dataset.theme = 'podium'
document.documentElement.classList.toggle('dark', params.get('theme') === 'dark')
const Baseline = before
  ? lazy(async () => {
      const source = '/harness/stop-notice-before.tsx'
      const module = await import(/* @vite-ignore */ source)
      return { default: module.InterruptNotice }
    })
  : InterruptNotice

const App = observer(function App() {
  const session = pool.sessionObject(sessionId)
  return (
    <main className="mx-auto max-w-[900px] p-8 text-foreground">
      <div className="mb-4 flex gap-3 text-xs" role="group" aria-label="Harness controls">
        {['pending', 'timeout', 'working', 'idle', 'succeeded'].map((value) => (
          <button
            key={value}
            type="button"
            className="rounded border px-3 py-1"
            onClick={() => scene(value)}
          >
            {value}
          </button>
        ))}
      </div>
      <section
        data-testid="session-panel"
        className="flex h-[520px] flex-col overflow-hidden rounded-xl border border-input bg-background"
      >
        <header className="flex items-center justify-between border-b border-input px-5 py-3 text-sm">
          <strong>Workspace agent</strong>
          <span>{terminal ? 'Terminal' : 'Chat'}</span>
        </header>
        {before ? (
          <CommandStatusStripView
            view={commandStripView(undefined, session.interrupt ? [session.interrupt] : [])}
            worktreePath={null}
            asking={false}
            onCancel={() => {}}
            onDismiss={() => {}}
            onRemove={() => {}}
          />
        ) : (
          <SessionCommandStatusStrip sessionId={sessionId} />
        )}
        <div className="min-h-0 flex-1 p-6 text-sm leading-7">
          {terminal ? (
            <pre className="font-mono text-xs leading-7 text-text-dim">
              {
                'Workspace agent\n\n› Check the workspace changes\n\n● Reading the changed files\n● Checking the notice lifecycle\n\n  Working…'
              }
            </pre>
          ) : (
            <>
              <p className="mb-5 text-right text-text-dim">Check the workspace changes.</p>
              <p>I’ll check the notice lifecycle and keep the message next to the input.</p>
            </>
          )}
        </div>
        <div data-testid="input-seat" className={terminal ? 'px-4 pb-4 font-mono' : 'px-4 pb-4'}>
          <Suspense fallback={null}>
            <Baseline session={session} />
          </Suspense>
          <div className="chat-composer-well rounded-[9px] border border-input px-4 py-3 font-sans">
            <textarea
              className="w-full resize-none bg-transparent text-sm outline-none"
              rows={1}
              placeholder="Message the agent…"
              aria-label="Message the agent"
            />
            <div className="mt-3 flex justify-between text-xs text-text-dim">
              <span>Claude · Medium</span>
              <span>↑</span>
            </div>
          </div>
        </div>
      </section>
    </main>
  )
})
const root = document.getElementById('root')
if (!root) throw new Error('Missing stop-notice harness root')
createRoot(root).render(<App />)
