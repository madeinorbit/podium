/**
 * OPENING A PAGE ASKS THE NETWORK FIRST (POD-9395).
 *
 * Both websites save themselves in a workbox worker, which used to answer every
 * page load from its saved `index.html`. After a release a reload therefore kept
 * the old build until the new worker had saved all of its files (some 500), and
 * nobody could tell that a newer build existed.
 *
 * Now the worker fetches the page, and the saved copy answers when the network
 * does not deliver a whole page within two seconds.
 *
 * OLD AND NEW NEVER MIX, because the fetched page is never stored: the saved
 * `index.html` only ever changes together with the files saved beside it. A
 * newer page under an older worker finds its hashed files missing from the saved
 * copy, so they come from the network; the saved page finds all of its own there.
 *
 * Used by the two build configurations (`apps/web/vite.config.ts` and
 * `apps/mobile/scripts/generate-service-worker.ts`), as an entry of workbox's
 * `runtimeCaching`. Set `navigateFallback: null` and `directoryIndex: null`
 * beside it: either would answer from the saved copy before this route is asked.
 */
export interface FreshPageRouteOptions {
  /** The site's saved page, as the address the worker saved it under. */
  page: string
  /** Paths (with their query) that open the page. */
  allow: readonly RegExp[]
  /** When given, every path that matches none of these opens the page too. */
  deny?: readonly RegExp[]
}

export function freshPageRoute({ page, allow, deny }: FreshPageRouteOptions) {
  const list = (paths: readonly RegExp[]) => `[${paths.map(String).join(',')}]`
  const listed = (paths: readonly RegExp[]) => `${list(paths)}.some((path) => path.test(at))`
  const opensPage = `({ request, url }) => {
    const at = url.pathname + url.search;
    return request.mode === 'navigate' && (${listed(allow)}${deny ? ` || !${listed(deny)}` : ''});
  }`
  return {
    // Workbox writes `toString()` into the worker, where the lists above do not exist.
    urlPattern: Object.assign((_route: { request: Request; url: URL }) => false, {
      toString: () => opensPage,
    }),
    handler: 'NetworkOnly' as const,
    options: {
      // Written into the worker as text as well: these may use nothing from this module.
      plugins: [
        {
          requestWillFetch: async ({ request }: { request: Request }) => {
            // The signal also bounds the body, which is read below.
            const init: RequestInit = { cache: 'no-cache', signal: AbortSignal.timeout(2000) }
            // The server redirects some visitors of the bare address, so it is asked for itself.
            return new URL(request.url).pathname === '/'
              ? new Request(request, init)
              : new Request(new URL('index.html', self.location.href), init)
          },
          fetchDidSucceed: async ({ response }: { response: Response }) => {
            if (response.type === 'opaqueredirect') return response
            if (!response.ok || response.redirected) throw new Error('The server sent no page')
            return new Response(await response.arrayBuffer(), {
              status: response.status,
              headers: response.headers,
            })
          },
        },
      ],
      precacheFallback: { fallbackURL: page },
    },
  }
}
