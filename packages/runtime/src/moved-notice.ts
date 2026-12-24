/**
 * THE OLD ADDRESS OF A WORKSPACE THAT MOVED TO PODIUM CLOUD (POD-9041).
 *
 * After the move, the box that served the workspace is an ordinary machine of the hosted
 * workspace. Until the operator removes the install, its old web address answers every request
 * with where the workspace went, and serves nothing of the workspace: a browser gets a short
 * page with the app address. API and socket calls get `410 Gone` with the API (`movedTo`) and
 * browser (`appUrl`) origins, and the statement of the move the server signed while it still ran:
 * a machine that was offline follows only that (`follow-move.ts`, POD-9199).
 */

import { createServer, type Server } from 'node:http'
import { LIVE_WHERE_PATH, MACHINE_PROOF_HEADER } from '@podium/protocol'
import type { PodiumConfig } from './config'
import { type HostedMoveStatement, SERVER_MOVED } from './move-statement'
import { movedPageScript } from './moved-page'

interface MovedNotice {
  movedTo: string
  appUrl: string
  /** The moved workspace's slug: the page links it at the app (POD-9045). */
  workspaceSlug?: string
  workspaceId?: string
  /** Absent when the server had no update key, or moved before servers signed one. */
  statement?: HostedMoveStatement
}

export interface MovedNoticeOptions extends MovedNotice {
  hostname: string
  port: number
}

export interface MovedNoticeServer {
  /** Resolves true when the listener bound, false when it could not (for example the port is held). */
  ready: Promise<boolean>
  /** Resolves once the address is free. */
  stop(): Promise<void>
}

export const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/**
 * A BROWSER THAT USED THE OLD ADDRESS HAS ITS OWN COPY OF THE WEBSITE (POD-9208). A service worker
 * starts it from a cache, so the page below is never asked for: the old app starts, is refused and
 * says it cannot reach the server. On each visit the browser asks here for the worker's script.
 * This one takes the old one's place, deletes its cache, removes itself and opens the page again,
 * now from here. What the person typed is in the origin's storage and stays: `moved-page.ts` reads it.
 */
const WORKER_SCOPES = new Map([
  ['/sw.js', '/'],
  ['/mobile/sw.js', '/mobile'],
])
const retiredWorker = `self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil((async () => {
  const { scope } = self.registration
  for (const name of await caches.keys()) if (name.endsWith(scope)) await caches.delete(name)
  await self.clients.claim()
  const pages = await self.clients.matchAll({ type: 'window' })
  await self.registration.unregister()
  // Not awaited: a page may not open while its worker is still being activated.
  for (const page of pages) page.navigate(page.url).catch(() => {})
})()))
`

/**
 * The build an open phone page finds served when it comes back to the foreground: another one than
 * its own, so the page offers Refresh, and Refresh takes the worker above.
 */
const PHONE_BUILD_STAMP = '/mobile/podium-build.json'

/**
 * Calls of an old page that never reads why it was refused. Chromium asks for a worker's script
 * once the page's requests have ended, and one whose body nobody reads does not end: with a body
 * here, more than half of the visits stayed on the old page. A client that wants to know where the
 * workspace went asks `/auth/status` or `/version`.
 */
const UNREAD_ANSWERS = new Set(['/readiness', '/trpc/logs.forward'])

/**
 * A page whose worker was replaced while it loaded asks here for its own scripts, and would stay
 * blank. What it gets opens the notice, at an address neither worker ever answered.
 */
const openNotice = "location.replace('/?moved')\n"

/** An old worker whose cache was emptied asks for its page by name, accepting anything. */
export const asksForPage = (path: string, request: Request): boolean =>
  (request.headers.get('accept') ?? '').includes('text/html') || path.endsWith('/index.html')

/**
 * What a page of the website that was here before gets, so that it makes room for the notice;
 * undefined for every other request.
 */
export function answerOldPage(
  pathname: string,
  notice: { status: number; build: string },
): Response | undefined {
  const headers = { 'cache-control': 'no-store' }
  const script = { ...headers, 'content-type': 'text/javascript; charset=utf-8' }
  const workerScope = WORKER_SCOPES.get(pathname)
  if (workerScope) {
    return new Response(retiredWorker, {
      headers: { ...script, 'service-worker-allowed': workerScope },
    })
  }
  if (pathname.endsWith('.js')) return new Response(openNotice, { headers: script })
  if (pathname === PHONE_BUILD_STAMP) {
    return Response.json({ appVersion: notice.build }, { headers })
  }
  if (UNREAD_ANSWERS.has(pathname)) {
    return new Response(null, { status: notice.status, headers })
  }
  return undefined
}

/** The answer to one request at the old address. */
export function movedNoticeResponse(
  { movedTo, appUrl, workspaceSlug, workspaceId, statement }: MovedNotice,
  request: Request,
): Response {
  const headers = { 'cache-control': 'no-store' }
  const { pathname } = new URL(request.url)
  const forOldPage = answerOldPage(pathname, { status: 410, build: 'moved' })
  if (forOldPage) return forOldPage
  if (asksForPage(pathname, request)) {
    const valid =
      URL.canParse(appUrl) && new URL(appUrl).origin === appUrl && appUrl.startsWith('https://')
    // The app serves a workspace under /w/<slug>: link the moved one, not the bare app.
    const page =
      valid && workspaceSlug && /^[\w-][\w .-]{0,127}$/.test(workspaceSlug)
        ? `${appUrl}/w/${encodeURIComponent(workspaceSlug)}/`
        : appUrl
    const address = escapeHtml(page)
    const href = valid ? address : '#'
    const workspace = valid && workspaceId && /^[\w-]{1,128}$/.test(workspaceId) ? workspaceId : ''
    const signedIn = /(?:^|;\s*)(?:__Secure-)?podium\.session_token=[^;\s]+/.test(
      request.headers.get('cookie') ?? '',
    )
    return new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>This workspace moved</title>` +
        `<meta name="viewport" content="width=device-width,initial-scale=1"></head>` +
        `<body data-moved-to="${escapeHtml(movedTo)}" data-workspace="${workspace}" data-signed-in="${signedIn ? 'yes' : ''}" style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5">` +
        `<h1 style="font-size:1.25rem">This workspace moved to Podium Cloud</h1><a href="${href}">${address}</a>` +
        `<p>Sign in there to keep working. This server no longer serves the workspace.</p>` +
        (workspace ? `<script>${movedPageScript}</script>` : '') +
        `</body></html>`,
      { status: 410, headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } },
    )
  }
  return Response.json(
    {
      error: 'workspace-moved',
      message: `This workspace moved to ${appUrl}`,
      movedTo,
      appUrl,
      workspaceId,
      ...(statement ? { statement } : {}),
    },
    { status: 410, headers },
  )
}

/** Serve the notice on the old listen address. */
export function serveMovedNotice(options: MovedNoticeOptions): MovedNoticeServer {
  return serveNotice(options, (request) => movedNoticeResponse(options, request), {
    status: '410 Gone',
    body: { error: 'workspace-moved', movedTo: options.movedTo, appUrl: options.appUrl },
  })
}

/** Answer every request at an address with a notice, and refuse every socket upgrade there. */
export function serveNotice(
  at: { hostname: string; port: number },
  answerTo: (request: Request) => Response,
  upgrade: { status: string; body: unknown },
): MovedNoticeServer {
  const server = createServer((req, res) => {
    const answer = answerTo(
      new Request(`http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`, {
        headers: { accept: String(req.headers.accept ?? ''), cookie: req.headers.cookie ?? '' },
      }),
    )
    void answer.text().then((body) => {
      res.writeHead(answer.status, Object.fromEntries(answer.headers.entries()))
      res.end(body)
    })
  })
  server.on('upgrade', (_req, socket) => {
    socket.end(
      `HTTP/1.1 ${upgrade.status}\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n${JSON.stringify(upgrade.body)}`,
    )
  })
  return listening(server, at)
}

/**
 * THE OLD ADDRESS AFTER A MOVE TO AN OWN MACHINE (POD-9199). It answers one question: a machine
 * asking where the server is live, with the statement the old server signed. Everybody else finds
 * nobody there, as before the notice existed: client apps then ask Podium Connect, and the desktop
 * app's window leaves this port alone.
 */
function serveServerMoved(address: NonNullable<PodiumConfig['serverMovedTo']>): MovedNoticeServer {
  const { statement } = address
  const server = createServer((req, res) => {
    const asked = (req.url ?? '').split('?')[0]
    if (asked !== LIVE_WHERE_PATH || !req.headers[MACHINE_PROOF_HEADER.toLowerCase()]) {
      req.socket.destroy()
      return
    }
    res.writeHead(410, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(
      JSON.stringify({
        error: SERVER_MOVED,
        message: `This Podium server moved to ${statement.movedTo}`,
        movedTo: statement.movedTo,
        statement,
      }),
    )
  })
  server.on('upgrade', (_req, socket) => socket.destroy())
  return listening(server, { hostname: address.bindHost, port: address.port })
}

/** The notice this process serves for its box, and how to serve it again after a pause. */
let own: { serve(): MovedNoticeServer; server: MovedNoticeServer | undefined } | undefined

/**
 * Serve what this box's old address says, from its config: where its workspace or its server went.
 * Undefined when it never moved one; else whether the address was free.
 */
export async function startMovedNotice(
  config: Pick<PodiumConfig, 'movedTo' | 'serverMovedTo' | 'workspaceId'>,
): Promise<boolean | undefined> {
  await pauseMovedNotice()
  const { movedTo, serverMovedTo } = config
  own = movedTo
    ? {
        serve: () =>
          serveMovedNotice({
            movedTo: movedTo.url,
            appUrl: movedTo.appUrl,
            ...(movedTo.workspaceSlug ? { workspaceSlug: movedTo.workspaceSlug } : {}),
            ...(movedTo.statement ? { statement: movedTo.statement } : {}),
            ...(config.workspaceId ? { workspaceId: config.workspaceId } : {}),
            hostname: movedTo.bindHost,
            port: movedTo.port,
          }),
        server: undefined,
      }
    : serverMovedTo
      ? { serve: () => serveServerMoved(serverMovedTo), server: undefined }
      : undefined
  return await resumeMovedNotice()
}

/** Give the old address up: a server is about to move (back) to this box. */
export async function pauseMovedNotice(): Promise<void> {
  const server = own?.server
  if (!own || !server) return
  own.server = undefined
  await server.stop()
}

/** The move back did not happen: the old address says again where the server is. */
export async function resumeMovedNotice(): Promise<boolean | undefined> {
  if (!own) return undefined
  const serving = own
  const server = serving.server ?? serving.serve()
  serving.server = server
  const listening = await server.ready
  // Another process holds the address: the next resume tries again.
  if (!listening && serving.server === server) serving.server = undefined
  return listening
}

function listening(server: Server, at: { hostname: string; port: number }): MovedNoticeServer {
  let settleReady!: (listening: boolean) => void
  const ready = new Promise<boolean>((resolve) => {
    settleReady = resolve
  })
  const onError = (): void => settleReady(false)
  server.once('error', onError)
  server.once('listening', () => {
    server.off('error', onError)
    settleReady(true)
  })
  server.listen(at.port, at.hostname)
  let stopped: Promise<void> | undefined
  return {
    ready,
    stop: () => {
      stopped ??= new Promise<void>((resolve) => {
        if (!server.listening) {
          // Never bound, or not yet: nothing holds the address once a pending bind is closed.
          server.close()
          resolve()
          return
        }
        server.close(() => resolve())
        server.closeAllConnections()
      })
      return stopped
    },
  }
}
