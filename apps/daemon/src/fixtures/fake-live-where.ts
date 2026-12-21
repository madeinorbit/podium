import type { IncomingMessage, ServerResponse } from 'node:http'
import { LIVE_WHERE_PATH } from '@podium/protocol'
import type { WebSocketServer } from 'ws'

type RequestServer = {
  on(event: 'request', listener: (req: IncomingMessage, res: ServerResponse) => void): unknown
  removeAllListeners(event: 'request'): unknown
}

/**
 * Answer `GET /live/where` for a fake daemon server (POD-9105): a daemon now asks the
 * directory before every link dial. Test servers that only speak the daemon websocket
 * opt into the same answer here; the returned base is the fake server itself.
 */
export function serveFakeLiveWhere(
  wss: WebSocketServer,
  options: { workspaceId?: string; token?: string } = {},
  httpServer?: RequestServer,
): void {
  const server = httpServer ?? (wss as unknown as { _server?: RequestServer })._server
  if (!server) throw new Error('fake live directory needs a standalone WebSocketServer HTTP server')
  // A WebSocketServer created on its own port installs a catch-all 426 responder; the fake
  // server's directory answers those requests instead.
  server.removeAllListeners('request')
  server.on('request', (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake')
    if (url.pathname !== LIVE_WHERE_PATH) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not_found' }))
      return
    }
    const address = wss.address()
    const port = typeof address === 'object' && address ? address.port : 0
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        workspaceId: options.workspaceId ?? url.searchParams.get('workspace') ?? 'ws_fake',
        slot: 'local',
        base: `http://localhost:${port}`,
        token: options.token ?? 'fake-connect-token',
        expiresInMs: 60_000,
      }),
    )
  })
}
