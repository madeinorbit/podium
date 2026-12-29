import { useCallback, useEffect } from 'react'
import { useRegisterSW } from '@/app/pwa-register'
import { NEW_VERSION_NOTICE, reportSkew } from '@/app/skew-notice'
import { serverConfig } from '@/app/trpc'
import { askServedAssets } from '@/lib/served-assets'
import { onTakeoverDeferred } from '@/lib/update-takeover'

export const ASK_EVERY_MS = 5 * 60_000
/** Focus moves in and out of the page's own frames, too: those are not returns. */
const RETURN_GAP_MS = 10_000

/**
 * Offline support and the reload notice where the server does no updates of its
 * own, as on Podium Cloud (`UpdatesEngine` does both elsewhere).
 *
 * THE PAGE ASKS WHICH BUILD IS SERVED (POD-9395); it does not wait for the
 * browser to find a new worker, which it does on its own time and, in the macOS
 * app, not at all. It asks when somebody comes back to the window, every five
 * minutes while they look at it, and when a new worker shows up. A page load asks
 * in `SetupGate` and a reconnect in `AppShell`. A page that already runs the
 * served build says nothing, whatever its worker is still doing.
 */
export default function ClientWorker({ httpOrigin }: { httpOrigin?: string }) {
  const origin = httpOrigin ?? serverConfig(window.location).httpOrigin
  const ask = useCallback(async () => {
    if ((await askServedAssets(origin)).answer === 'replaced') reportSkew(NEW_VERSION_NOTICE)
  }, [origin])
  useRegisterSW({ onNeedRefresh: () => void ask() })

  useEffect(() => {
    let asked = Date.now()
    const askIfSeen = () => {
      if (document.visibilityState !== 'visible' || Date.now() - asked < RETURN_GAP_MS) return
      asked = Date.now()
      void ask()
    }
    const timer = window.setInterval(askIfSeen, ASK_EVERY_MS)
    window.addEventListener('focus', askIfSeen)
    document.addEventListener('visibilitychange', askIfSeen)
    const stopTakeover = onTakeoverDeferred(() => void ask())
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', askIfSeen)
      document.removeEventListener('visibilitychange', askIfSeen)
      stopTakeover()
    }
  }, [ask])
  return null
}
