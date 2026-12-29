/**
 * "A NEWER PODIUM IS BEING SERVED — REFRESH" (updater-convergence spec §8c
 * decision 11).
 *
 * The phone's interface is a second dist inside the headless bundle (§2), so it
 * is replaced whenever an update is applied — by someone, on some other device,
 * with this phone nowhere near the decision. The page that is open at that
 * moment keeps running the build it loaded, and nothing tells it otherwise.
 *
 * This is deliberately NOT the update panel the desktop app has. The phone gets
 * one sentence and one button: the update has already happened and been
 * consented to elsewhere; all that is left here is to pick it up.
 *
 * WHAT IS COMPARED, and why not something cleverer: the build stamp the running
 * document carries (`<meta name="podium-version">`, injected by
 * `write-web-build-stamp.ts`) against the `appVersion` in the stamp file beside
 * the dist that is being SERVED right now. Both are the artefacts' own identity
 * — neither is inferred from the server's version or from the channel's target
 * (§2.2b). An unstamped page reports the honest `dev` and never offers anything:
 * a page that cannot say what it is running cannot claim something newer exists.
 *
 * WHAT REFRESH DOES (POD-7179). `/mobile` has its own precaching service
 * worker now (`phone-service-worker.ts`), so a reload alone would only reload
 * the precached old page. Refresh runs the desktop's reload handshake: it
 * revalidates the worker, hands over to the one that installed the served
 * build, and reloads once that one controls the page. A stalled handoff uses
 * the network entry, which the old worker lets reach the server. An
 * uncontrolled page can reload directly.
 *
 * The stamp itself is never precached (the worker precaches no JSON), so the
 * `no-store` read below always reaches the server, or fails offline.
 */
import { useCallback, useEffect, useState } from 'react'
import { Platform } from 'react-native'
import { appVersion } from './logging'
import { refreshPhoneBuild } from './phone-service-worker'
import { readServedBuild, type ServedBuild, servesNewerBuild } from './served-stamp'

export { readServedBuild, type ServedBuild, servesNewerBuild } from './served-stamp'

/** Take the refresh: the worker handshake on the web (see the header). */
export function refreshToServedBuild(): void {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return
  void refreshPhoneBuild()
}

export interface ServedBuildRefresh {
  /** True once the server is serving a build this page is not running. */
  needsRefresh: boolean
  refresh: () => void
}

/** How often an open page asks on Podium Cloud. */
export const HOSTED_ASK_EVERY_MS = 5 * 60_000

/**
 * WHEN THE PAGE ASKS (POD-5798): no timer. The server names its build in every
 * `welcome`, so a redeploy shows up as a new `serverBuild` on the reconnect
 * that follows it, and that is when the stamp is read. The phone also asks once
 * each time it comes back to the foreground, where a suspended page catches up.
 *
 * `askEveryMs` is for Podium Cloud (POD-9395): there another host serves the
 * website, and it takes a release at its own moment, so the reconnect can come
 * before the new files do. A page in view then asks again on a timer.
 */
export function useServedBuildRefresh(
  serverBuild: string | undefined,
  read: () => Promise<ServedBuild | undefined> = readServedBuild,
  pageVersion: string = appVersion(),
  askEveryMs?: number,
): ServedBuildRefresh {
  const [needsRefresh, setNeedsRefresh] = useState(false)

  useEffect(() => {
    // Only the web build has a served dist to be behind. A native app updates
    // through its store and has no stamp file to read.
    if (Platform.OS !== 'web' || typeof window === 'undefined') return
    if (needsRefresh) return // The answer cannot become false; stop asking.
    let cancelled = false
    const check = async (): Promise<void> => {
      const served = await read()
      if (!cancelled && servesNewerBuild(pageVersion, served)) setNeedsRefresh(true)
    }
    void check()
    // The decisive moment for an installed phone app: it comes back to the
    // foreground, after however long suspended, and asks once.
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void check()
    }
    document.addEventListener('visibilitychange', onVisible)
    const timer = askEveryMs === undefined ? undefined : window.setInterval(onVisible, askEveryMs)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
    // `serverBuild` is the trigger: each build the server names is asked about once.
  }, [askEveryMs, needsRefresh, pageVersion, read, serverBuild])

  const refresh = useCallback(() => refreshToServedBuild(), [])
  return { needsRefresh, refresh }
}
