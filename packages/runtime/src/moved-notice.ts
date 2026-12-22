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

import { createServer } from 'node:http'
import type { MoveStatement } from './move-statement'
import { movedPageScript } from './moved-page'

interface MovedNotice {
  movedTo: string
  appUrl: string
  /** The moved workspace's slug: the page links it at the app (POD-9045). */
  workspaceSlug?: string
  workspaceId?: string
  /** Absent when the server had no update key, or moved before servers signed one. */
  statement?: MoveStatement
}

export interface MovedNoticeOptions extends MovedNotice {
  hostname: string
  port: number
}

export interface MovedNoticeServer {
  /** Resolves true when the listener bound, false when it could not (for example the port is held). */
  ready: Promise<boolean>
  stop(): void
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** The answer to one request at the old address. */
export function movedNoticeResponse(
  { movedTo, appUrl, workspaceSlug, workspaceId, statement }: MovedNotice,
  request: Request,
): Response {
  const headers = { 'cache-control': 'no-store' }
  if ((request.headers.get('accept') ?? '').includes('text/html')) {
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
  const server = createServer((req, res) => {
    const answer = movedNoticeResponse(
      options,
      new Request(`http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`, {
        headers: { accept: String(req.headers.accept ?? ''), cookie: req.headers.cookie ?? '' },
      }),
    )
    void answer.text().then((body) => {
      res.writeHead(answer.status, Object.fromEntries(answer.headers.entries()))
      res.end(body)
    })
  })
  // A socket upgrade at the old address is refused with the same answer.
  server.on('upgrade', (_req, socket) => {
    socket.end(
      `HTTP/1.1 410 Gone\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n${JSON.stringify(
        { error: 'workspace-moved', movedTo: options.movedTo, appUrl: options.appUrl },
      )}`,
    )
  })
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
  server.listen(options.port, options.hostname)
  let stopped = false
  return {
    ready,
    stop: () => {
      if (stopped) return
      stopped = true
      try {
        server.close()
      } catch {
        /* never bound, or already closed */
      }
    },
  }
}
