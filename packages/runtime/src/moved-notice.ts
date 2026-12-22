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
  return listening(server, options)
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
