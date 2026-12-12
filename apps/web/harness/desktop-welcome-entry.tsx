import { createRoot } from 'react-dom/client'
import { DesktopWelcome, desktopWelcome } from '@/features/setup/DesktopWelcome'
import '@/index.css'
import '@/styles.css'

createRoot(document.getElementById('root')!).render(
  <DesktopWelcome {...(desktopWelcome() ?? { choose: async () => {} })} />,
)
