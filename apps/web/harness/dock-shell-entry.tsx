/** Real Shell panel; all data and transport boundaries stay inside the fixture. */
import { asMachineId } from '@podium/model/browser'
import { SquareTerminal } from 'lucide-react'
import { createRoot } from 'react-dom/client'
import { DockShellPanel } from '@/features/terminal/DockShellPanel'
import '@/index.css'
import '@/styles.css'

document.documentElement.setAttribute('data-theme', 'podium')
document.documentElement.classList.add('dark')
const root = document.getElementById('root')
if (!root) throw new Error('Shell harness root is missing')
createRoot(root).render(
  <main className="m-8 flex h-[560px] w-[360px] flex-col overflow-hidden rounded-lg border border-border bg-card text-card-foreground">
    <header className="flex h-11 flex-none items-center gap-[9px] border-b border-border px-3.5">
      <SquareTerminal size={16} className="text-text-dim" aria-hidden="true" />
      <span className="text-[13.5px] font-semibold text-text-strong">Shell</span>
    </header>
    <DockShellPanel cwd="/workspace/project" machineId={asMachineId('fixture-laptop')} />
  </main>,
)
