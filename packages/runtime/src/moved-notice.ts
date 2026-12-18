/**
 * THE OLD ADDRESS OF A WORKSPACE THAT MOVED TO PODIUM CLOUD (POD-9041).
 *
 * After the move, the box that served the workspace is an ordinary machine of the hosted
 * workspace. Until the operator removes the install, its old web address answers every request
 * with where the workspace went, and serves nothing of the workspace: a browser gets a short
 * page with the new address, an API or socket call gets `410 Gone` with `{ movedTo }`.
 */

import { createServer } from 'node:http'

export interface MovedNoticeOptions {
  movedTo: string
  workspaceId?: string
  hostname: string
  port: number
}

export interface MovedNoticeServer {
  stop(): void
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** The answer to one request at the old address. */
export function movedNoticeResponse(
  movedTo: string,
  request: Request,
  workspaceId?: string,
): Response {
  const headers = { 'cache-control': 'no-store' }
  if ((request.headers.get('accept') ?? '').includes('text/html')) {
    const href = escapeHtml(movedTo)
    return new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>This workspace moved</title>` +
        `<meta name="viewport" content="width=device-width,initial-scale=1"></head>` +
        `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5">` +
        `<h1 style="font-size:1.25rem">This workspace moved to Podium Cloud</h1><a href="${href}">${href}</a>` +
        `<p>Sign in there to keep working. This server no longer serves the workspace.</p>` +
        `</body></html>`,
      { status: 410, headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } },
    )
  }
  return Response.json(
    {
      error: 'workspace-moved',
      message: `This workspace moved to ${movedTo}`,
      movedTo,
      workspaceId,
    },
    { status: 410, headers },
  )
}

/** Serve the notice on the old listen address. */
export function serveMovedNotice(options: MovedNoticeOptions): MovedNoticeServer {
  const server = createServer((req, res) => {
    const answer = movedNoticeResponse(
      options.movedTo,
      new Request(`http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`, {
        headers: { accept: String(req.headers.accept ?? '') },
      }),
      options.workspaceId,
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
        { error: 'workspace-moved', movedTo: options.movedTo },
      )}`,
    )
  })
  server.listen(options.port, options.hostname)
  return { stop: () => void server.close() }
}
