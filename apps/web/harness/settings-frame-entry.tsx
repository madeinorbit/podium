import {
  legacyServerCapabilities,
  ServerCapabilitiesContext,
} from '@podium/client-core/react/server-capabilities'
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { DensityProvider } from '@/app/density'
import { ThemeProvider } from '@/app/theme'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Toaster } from '@/components/ui/sonner'
import { CloudContext } from '@/features/machines/cloud-place'
import { SettingsView } from '@/features/settings/SettingsView'
import { Row } from '@/features/settings/sections/shared'
import {
  SettingsFrame,
  SettingsPageActions,
  useSettingsFrame,
} from '@/features/settings/settings-frame'
import { useSettingsShortcut } from '@/lib/hooks/use-settings-shortcut'
import { installWebLogging } from '@/lib/logging/install'
import { cloudServer } from '@/test-support/auth-capabilities'
import { hosted } from './settings-frame-store'
import '@/index.css'
import '@/styles.css'
const params = new URLSearchParams(location.search)
// Give the real window diagnostics row its normal controller, with a local sink.
installWebLogging({
  transport: { forward: async () => {}, crash: async () => {} },
  console: false,
})
if (hosted) history.replaceState(null, '', '/w/example/settings/' + location.search)
localStorage.setItem('podium.theme.mode', params.get('theme') === 'light' ? 'light' : 'dark')
document.documentElement.setAttribute('data-theme', 'podium')
document.documentElement.classList.toggle('dark', params.get('theme') !== 'light')
function FlowAction() {
  const { openTakeover } = useSettingsFrame()
  return (
    <SettingsPageActions>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() =>
          openTakeover({
            title: 'Add project',
            description: 'Choose a repository.',
            content: (
              <Row
                label="Repository URL"
                description="Choose the repository you want Podium to work in."
              >
                <Input
                  aria-label="Repository URL"
                  placeholder="https://github.com/example/project"
                />
              </Row>
            ),
          })
        }
      >
        Add project
      </Button>
    </SettingsPageActions>
  )
}
function Harness() {
  const [open, setOpen] = useState(true)
  useSettingsShortcut(() => setOpen(true))
  return (
    <ThemeProvider>
      <DensityProvider>
        <Toaster position="bottom-center" />
        <div style={{ padding: 20, color: 'var(--muted-foreground)' }}>Podium · Work</div>
        {open &&
          (params.has('flow') ? (
            <SettingsFrame
              page="projects"
              selectedPage
              viewer={{ status: 'ready', sections: [], retry() {} }}
              onClose={() => setOpen(false)}
              onPageChange={() => {}}
            >
              <FlowAction />
              <p className="settings-prose">Registered repositories and task defaults.</p>
            </SettingsFrame>
          ) : (
            <SettingsView onClose={() => setOpen(false)} />
          ))}
      </DensityProvider>
    </ThemeProvider>
  )
}
createRoot(document.getElementById('root')!).render(
  <ServerCapabilitiesContext.Provider value={hosted ? cloudServer : legacyServerCapabilities}>
    <CloudContext.Provider
      value={{
        capabilities: { enabled: params.has('sandbox'), sizes: ['medium'] },
        last: {},
        remember: () => {},
      }}
    >
      <Harness />
    </CloudContext.Provider>
  </ServerCapabilitiesContext.Provider>,
)
