/**
 * SETTINGS → CONNECTIONS, REAL, IN A BROWSER (POD-6317).
 *
 * Mounts the SHIPPING `ConnectionsSection` inside the settings pane's own
 * classes, at the sheet's form width, on the sheet's card ground, so spacing
 * and type read as they do in the app. `?theme=light` opens the Paper
 * appearance; `?scene=empty` shows a member with no assistants; `?width=`
 * narrows the pane to check the stacked layout.
 */
import type { JSX } from 'react'
import { createRoot } from 'react-dom/client'
import { ConnectionsSection } from '@/features/settings/sections/connections'
import { connectionsApi, sceneName } from './connections-settings-store'
import '@/index.css'
import '@/styles.css'

const params = new URLSearchParams(location.search)
const width = Number(params.get('width') ?? 940)
const api = connectionsApi(sceneName())

function Shell(): JSX.Element {
  return (
    <div
      className="app-sheet-settings settings-pane"
      style={{ width, background: 'var(--card)', color: 'var(--text)', minHeight: '100vh' }}
      data-testid="connections-harness"
      data-scene={sceneName()}
    >
      <div className="settings-pane-scroll" style={{ overflow: 'visible' }}>
        <div className="settings-measure settings-section-enter">
          <ConnectionsSection api={api} onOpenIssue={(id) => console.info('open issue', id)} />
        </div>
      </div>
    </div>
  )
}

document.documentElement.setAttribute('data-theme', 'podium')
document.documentElement.classList.toggle('dark', params.get('theme') !== 'light')
createRoot(document.getElementById('root') as HTMLElement).render(<Shell />)
