/**
 * The task box run chip (POD-7516) in a stand-in chip row. `?state=` picks the
 * case: `chat` (default), `cli`, or `signed-out` (Chat disabled with its reason).
 * `?theme=light` switches the theme. Shots: harness/run-mode-shots.ts.
 */
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { RunModeMenu } from '@/features/setup/RunModeMenu'
import type { RunMode } from '@/features/setup/run-mode'
import '@/index.css'
import '@/styles.css'

const params = new URLSearchParams(location.search)
const theme = params.get('theme') === 'light' ? 'light' : 'dark'
document.documentElement.setAttribute('data-theme', 'podium')
document.documentElement.classList.add(theme)
const state = params.get('state') ?? 'chat'

const chip =
  'inline-flex h-7 max-w-full flex-none items-center gap-1.5 rounded-[7px] px-2 text-[12px] leading-none text-muted-foreground transition-colors hover:bg-accent hover:text-text-strong focus-visible:outline-2 focus-visible:outline-ring'

function Row() {
  const [mode, setMode] = useState<RunMode>(state === 'chat' ? 'chat' : 'cli')
  return (
    <div className="min-h-screen bg-background p-8 text-foreground">
      <div className="w-[640px] rounded-[12px] border border-border bg-card p-3">
        <div className="px-2 pb-6 text-[13px] text-text-faint">What do you want to work on?</div>
        <div className="flex items-center gap-0.5" data-testid="chip-row">
          <span className={chip}>Claude Code · Opus 5.5 · High</span>
          <RunModeMenu
            mode={mode}
            harness="Claude Code"
            machine="ludovico"
            chatBlocked={state === 'signed-out' ? 'signed-out' : undefined}
            onSelect={setMode}
            className={chip}
          />
          <span className={chip}>ludovico</span>
        </div>
      </div>
    </div>
  )
}

const root = document.getElementById('root')
if (root) createRoot(root).render(<Row />)
