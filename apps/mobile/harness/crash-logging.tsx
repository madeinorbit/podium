/** Browser proof against a disposable real API process; never part of the app entry. */

import { createLogger } from '@podium/logger'
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { PhoneErrorBoundary } from '../src/client/PhoneErrorBoundary'
import { readImageSize } from '../src/lib/image-size'
import { startMobileLogging } from '../src/lib/logging'
import { navigatePhonePage } from '../src/lib/phone-page-lifecycle'

startMobileLogging(() => window.location.origin, 'web')

declare global {
  interface Window {
    phoneLoggingProbe: {
      ready: boolean
      renderError(): void
      fillBuffer(): void
      reload(reason: string): void
      imageSize: typeof readImageSize
    }
  }
}

window.phoneLoggingProbe = {
  ready: false,
  renderError() {},
  fillBuffer: () =>
    createLogger('mobile:probe').warn('large flight recorder', { context: 'x'.repeat(45_000) }),
  reload: (reason) => navigatePhonePage(reason, () => window.location.reload()),
  imageSize: readImageSize,
}

function ProbeScreen() {
  const [broken, setBroken] = useState(false)
  useEffect(() => {
    window.phoneLoggingProbe.ready = true
    window.phoneLoggingProbe.renderError = () => setBroken(true)
  }, [])
  if (broken) throw new Error('phone-render-probe')
  return <div>Phone logging probe ready</div>
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <PhoneErrorBoundary>
    <ProbeScreen />
  </PhoneErrorBoundary>,
)
