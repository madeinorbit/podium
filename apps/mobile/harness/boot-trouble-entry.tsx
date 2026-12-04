/** The real cold-sync boundary at phone size, without a workspace or server. */
import { cookieCredentials } from '@podium/client-core/accounts'
import { CLIENT_WIRE_VERSION } from '@podium/protocol'
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Text } from 'react-native'
import { MobileSyncBoundary } from '../src/client/MobileSyncBoundary'
import {
  type MobileVersionNotice,
  mobileVersionObservers,
} from '../src/client/mobile-live-connection'
import { MobileSyncProgressStore } from '../src/client/mobile-sync-progress'

const progress = new MobileSyncProgressStore()
progress.begin('cold')

function Harness() {
  const [notice, setNotice] = useState<MobileVersionNotice | null>(null)
  useEffect(() => {
    const version = mobileVersionObservers({
      credentials: cookieCredentials,
      fetchVersion: async () => ({ wireVersion: CLIENT_WIRE_VERSION + 1 }),
      report: (message, update) => setNotice(message === null ? null : { message, update }),
    })
    version.onReconnect?.()
    return () => version.dispose()
  }, [])
  return (
    <MobileSyncBoundary store={progress} onRetry={progress.retry} versionNotice={notice}>
      <Text>Unfinished workspace</Text>
    </MobileSyncBoundary>
  )
}

createRoot(document.getElementById('root') as HTMLElement).render(<Harness />)
