import { createRoot } from 'react-dom/client'
import { DesktopWelcome, desktopWelcome } from '@/features/setup/DesktopWelcome'
import '@/index.css'
import '@/styles.css'

document.documentElement.dataset.theme = 'podium'
document.documentElement.classList.toggle(
  'dark',
  new URLSearchParams(location.search).get('theme') !== 'light',
)
createRoot(document.getElementById('root')!).render(
  <DesktopWelcome {...(desktopWelcome() ?? { choose: async () => {} })} />,
)
