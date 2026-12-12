import { createRoot } from 'react-dom/client'
import { Platform } from 'react-native'
import { PairingWelcome } from '../src/client/pairing-welcome'

// Show the native actions in the browser fixture. No camera or handoff is invoked.
Object.defineProperty(Platform, 'OS', { value: 'ios' })
const noop = () => {}
createRoot(document.getElementById('root')!).render(
  <PairingWelcome
    canCancel={false}
    error={null}
    onScan={noop}
    onManual={noop}
    onHostedBegin={noop}
    onCancel={noop}
  />,
)
