/**
 * SETTINGS → CONNECTIONS, REAL, IN A BROWSER (POD-9279).
 *
 * The shipping section inside the shipping settings frame (rail, header, takeovers) on a hosted
 * server's capabilities. `?theme=light|dark`, `?scene=list|empty`. A phone-width window gives the
 * phone layout.
 */
import { ServerCapabilitiesContext } from '@podium/client-core/react/server-capabilities'
import { type JSX, useMemo } from 'react'
import { createRoot } from 'react-dom/client'
import { ThemeProvider } from '@/app/theme'
import { Toaster } from '@/components/ui/sonner'
import { ConnectionsSection } from '@/features/settings/sections/connections'
import { SettingsPageSection } from '@/features/settings/settings-anchors'
import { SettingsFrame } from '@/features/settings/settings-frame'
import { cloudServer } from '@/test-support/auth-capabilities'
import { fakeConnections } from './connections-settings-store'
import '@/index.css'
import '@/styles.css'

const params = new URLSearchParams(location.search)
const server = { ...cloudServer, assistantAddress: 'https://api.podium.example/assistant/mcp' }
const viewer = { status: 'ready' as const, sections: [], retry: () => {} }

function Scene(): JSX.Element {
  const api = useMemo(() => fakeConnections(params.get('scene') === 'empty'), [])
  return (
    <ThemeProvider>
      <ServerCapabilitiesContext.Provider value={server}>
        <SettingsFrame
          page="connections"
          selectedPage
          viewer={viewer}
          onPageChange={() => {}}
          onClose={() => {}}
        >
          <SettingsPageSection id="connections">
            <ConnectionsSection api={api} onOpenIssue={(id) => console.info('open', id)} />
          </SettingsPageSection>
        </SettingsFrame>
        <Toaster />
      </ServerCapabilitiesContext.Provider>
    </ThemeProvider>
  )
}

localStorage.setItem('podium.theme.mode', params.get('theme') === 'light' ? 'light' : 'dark')
document.documentElement.setAttribute('data-theme', 'podium')
document.documentElement.classList.toggle('dark', params.get('theme') !== 'light')
document.body.style.background = 'var(--background)'
createRoot(document.getElementById('root') as HTMLElement).render(<Scene />)
