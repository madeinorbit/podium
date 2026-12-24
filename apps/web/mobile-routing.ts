// Imported by vite.config.ts, which Vite loads outside the app's module graph:
// bare '@podium/model' would resolve to the package's unbuilt dist there, so
// reach the source directly (same as the resolve.alias entries in vite.config).
import {
  mobileEntryRedirect,
  mobileSessionRedirect,
} from '../../packages/model/src/predicates/mobile-entry'

/** Return the phone entry redirect for Vite's front door, if one applies. */
export function mobileRedirectLocation(
  rawUrl: string | undefined,
  userAgent: string | undefined,
  mobilePresent: boolean,
): string | null {
  const url = new URL(rawUrl ?? '/', 'http://podium.local')
  const req = {
    pathname: url.pathname,
    search: url.search,
    userAgent,
    mobilePresent,
  }
  // A workspace session link first: on `/` the root rule would carry `?pane=`
  // into `/mobile` and drop the session the same way the shell did [POD-4689].
  return mobileSessionRedirect(req) ?? mobileEntryRedirect(req)
}

/**
 * Navigations the service worker must NOT answer from the precached desktop
 * shell. Matched by workbox against `pathname + search`, so patterns that mean
 * "exactly the root" need the `\?` branch to survive a query string.
 *
 * Two kinds of entry live here:
 *  - Live backend routes (/trpc, /health, …) and the Expo SPA at /mobile, which
 *    the shell must never shadow, plus the hosted /account, /org and
 *    /workspace-invitation pages.
 *  - The redirect endpoints `/` and `/desktop`. These LOOK like they belong to
 *    the shell, which is exactly the trap: once the worker is installed it
 *    answers `/` from the precache and the server-side phone redirect never
 *    runs, so a phone that had ever opened the desktop app was stuck on it
 *    forever (POD-359). The cost is that the bare root needs the network — an
 *    installed shell no longer cold-starts offline at `/`, which is fine
 *    because the app is inert without its server anyway, and every deep link
 *    (/workspace, /session/x) still falls back to the cached shell. Podium
 *    Cloud's workspace addresses (`/w/<name>`, `/w/<name>/workspace`) are such
 *    deep links too: they must open offline, and the shell itself sends a phone
 *    on to `/mobile` (src/app/mobile-entry-redirect.ts) [POD-9215].
 */
export const NAVIGATION_FALLBACK_DENYLIST = [
  // Anchored at the end (or a query string) so only these exact endpoints
  // are withheld — /workspace and /desktops are ordinary SPA routes.
  /^\/(\?|$)/,
  /^\/desktop(\?|$)/,
  /^\/desktop-stream\//,
  /^\/trpc/,
  /^\/health/,
  /^\/mobile/,
  /^\/files/,
  /^\/setup/,
  /^\/auth/,
  /^\/account/,
  /^\/org/,
  // The account app accepts invitations before workspace membership exists.
  /^\/workspace-invitation(\?|$)/,
  /^\/client/,
  /^\/feed/,
  /^\/daemon/,
]
