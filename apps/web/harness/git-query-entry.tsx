import { asMachineId } from '@podium/model/browser'
import { createRoot } from 'react-dom/client'
import { GitPanelView } from '@/features/git/GitPanelView'
import '@/index.css'
import '@/styles.css'

document.documentElement.setAttribute('data-theme', 'podium')
document.documentElement.classList.add('dark')
createRoot(document.getElementById('root') as HTMLElement).render(
  <div style={{ width: 420, height: 640, display: 'flex', background: 'var(--card)' }}>
    <GitPanelView cwd="/workspace/project" machineId={asMachineId('laptop')} />
  </div>,
)
