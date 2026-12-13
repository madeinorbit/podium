/**
 * The empty workspace's getting-started checklist (POD-8556) with fixed facts.
 * `?scene=` picks the state: `empty` (nothing done, the join command shown),
 * `online` (a machine paired), `offline` (paired, not connected) or `done`
 * (all three steps); `?hosted=0` draws the self-hosted copy, `?tab=desktop`
 * opens the desktop-app tab, `?theme=light` the light theme.
 */
import { createRoot } from 'react-dom/client'
import { ThemeProvider } from '@/app/theme'
import { FirstRunChecklistView } from '@/features/setup/FirstRunChecklistView'
import { type ChecklistMachine, checklistState } from '@/features/setup/first-run-checklist'
import '@/index.css'
import '@/styles.css'

const params = new URLSearchParams(location.search)
const scene = params.get('scene') ?? 'empty'
const light = params.get('theme') === 'light'
localStorage.setItem('podium.theme.mode', light ? 'light' : 'dark')
document.documentElement.setAttribute('data-theme', 'podium')
document.documentElement.classList.toggle('dark', !light)

const laptop = {
  id: 'machine-laptop',
  name: 'studio-mac',
  serviceAssignment: { server: false, agentExecution: true },
  online: scene !== 'offline',
  inventory: {
    agents: [
      { kind: 'claude-code', installed: true },
      { kind: 'codex', installed: true },
    ],
  },
} as unknown as ChecklistMachine
const state = checklistState({
  machines: scene === 'empty' ? [] : [laptop],
  sessionStarted: scene === 'done',
  invited: scene === 'done',
})
const labels: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex' }
const command =
  'sh -c \'set -eu; urls="$1"; shift; …\' sh "https://get.example/install.sh" --channel stable --agents codex,claude-code,grok --managed --join pod1.eyJ2IjoxLCJzZXJ2ZXJVcmwiOiJ3c3M6Ly9leGFtcGxlIn0'

const root = document.getElementById('root')
if (!root) throw new Error('the harness page has no #root')
createRoot(root).render(
  <ThemeProvider>
    <div className="flex min-h-screen bg-background text-foreground" data-scene={scene}>
      <FirstRunChecklistView
        state={state}
        hosted={params.get('hosted') !== '0'}
        pairing={{ command, loading: false, error: null, noAddress: false }}
        agentName={(id) => labels[id] ?? id}
        onNewCode={() => {}}
        onStartSession={() => {}}
        onOpenMembers={() => {}}
        onDismiss={() => {}}
      />
    </div>
  </ThemeProvider>,
)
