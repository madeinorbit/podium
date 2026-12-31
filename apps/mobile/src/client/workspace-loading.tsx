import { createContext, useContext } from 'react'
import { BootSplash } from '../components/BootSplash'
import type { LaunchSplashStatusSource } from './launch-ready'

export const LaunchSplashVisible = createContext(true)

/** Welcome or a recovery page can retire the launch overlay before a workspace opens.
 * In that case the blocking gate owns the same progress surface inline. */
export function WorkspaceLoading({ source }: { source?: LaunchSplashStatusSource }) {
  if (useContext(LaunchSplashVisible)) return null
  // The sync boundary already subscribes to this snapshot.
  return <BootSplash {...(source?.getSnapshot() ?? { label: 'CONNECTING' })} />
}
