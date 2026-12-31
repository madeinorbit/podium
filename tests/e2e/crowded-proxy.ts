import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import {
  createSecureServer,
  type Http2SecureServer,
  type Http2ServerRequest,
  type Http2ServerResponse,
  type ServerHttp2Session,
} from 'node:http2'
import { type AddressInfo, connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** What the proxy does with one request instead of passing it on. */
export interface Refusal {
  status: number
  retryAfter?: number
}

export interface CrowdedProxy {
  origin: string
  /** Paths in the order they were asked for, refused ones included. */
  asked: string[]
  refused: string[]
  /** The most requests that were open at once. */
  peak(): number
  close(): Promise<void>
}

/**
 * A proxy like a Cloudflare quick tunnel (POD-9570): HTTP/2 over TLS, so a browser
 * sends every request at once instead of six per host, some distance to the server,
 * and 429 for each request above `limit` open ones. It does not name itself to the
 * server, so the page is a local visitor's and opens the app without a sign-in.
 */
export async function startCrowdedProxy(options: {
  target: string
  limit?: number
  delayMs?: number
  /** Asked after the limit. `seen` counts earlier requests for the same path. */
  refuse?: (path: string, seen: number, destination: string | undefined) => Refusal | undefined
  /** Send this Cache-Control for every answer, for a browser that keeps nothing. */
  cacheControl?: string
  /** HTTP/1.1 without TLS: a browser saves files for later only from an origin it trusts. */
  plain?: boolean
}): Promise<CrowdedProxy> {
  const target = new URL(options.target)
  const dir = mkdtempSync(join(tmpdir(), 'podium-crowded-proxy-'))
  const file = (name: string) => join(dir, name)
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'],
      ...['-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'],
      ...['-keyout', file('key.pem'), '-out', file('cert.pem')],
    ],
    { stdio: 'ignore' },
  )
  const key = readFileSync(file('key.pem'))
  const cert = readFileSync(file('cert.pem'))
  rmSync(dir, { recursive: true, force: true })

  const scheme = options.plain ? 'http' : 'https'
  const asked: string[] = []
  const refused: string[] = []
  const seen = new Map<string, number>()
  let open = 0
  let peak = 0

  const answer = (
    req: IncomingMessage | Http2ServerRequest,
    res: ServerResponse | Http2ServerResponse,
  ): void => {
    const url = req.url ?? '/'
    const path = url.split('?', 1)[0] ?? url
    const earlier = seen.get(path) ?? 0
    seen.set(path, earlier + 1)
    asked.push(path)
    open += 1
    peak = Math.max(peak, open)
    let counted = true
    res.on('close', () => {
      if (counted) open -= 1
      counted = false
    })
    const destination = req.headers['sec-fetch-dest']
    const refusal =
      open > (options.limit ?? Number.POSITIVE_INFINITY)
        ? { status: 429 }
        : options.refuse?.(path, earlier, destination?.toString())
    if (refusal) {
      refused.push(path)
      res.writeHead(refusal.status, {
        'content-type': 'text/plain',
        'cache-control': 'no-store',
        ...(refusal.retryAfter ? { 'retry-after': String(refusal.retryAfter) } : {}),
      })
      res.end()
      return
    }
    const headers = Object.fromEntries(
      Object.entries(req.headers).filter(([name]) => !name.startsWith(':')),
    )
    const pass = httpRequest(
      {
        host: target.hostname,
        port: target.port,
        path: url,
        method: req.method,
        headers: { ...headers, host: `localhost:${port}` },
      },
      (from) => {
        const kept = Object.fromEntries(
          Object.entries(from.headers).filter(
            ([name]) => !['connection', 'keep-alive', 'transfer-encoding'].includes(name),
          ),
        )
        if (options.cacheControl) kept['cache-control'] = options.cacheControl
        res.writeHead(from.statusCode ?? 502, kept)
        from.pipe(res as ServerResponse)
      },
    )
    pass.on('error', () => res.destroy())
    res.on('close', () => pass.destroy())
    setTimeout(() => req.pipe(pass), options.delayMs ?? 0)
  }

  const server = options.plain
    ? (createServer(answer) as unknown as Http2SecureServer)
    : createSecureServer(
        // Without a number of its own, a browser stops at 100 and hides a larger burst.
        { key, cert, allowHTTP1: true, settings: { maxConcurrentStreams: 1000 } },
        answer,
      )
  const sessions = new Set<ServerHttp2Session>()
  const sockets = new Set<Socket>()
  server.on('session', (session) => {
    sessions.add(session)
    session.on('close', () => sessions.delete(session))
  })
  server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
    const upstream = connect(Number(target.port), target.hostname, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`]
      for (let at = 0; at < req.rawHeaders.length; at += 2) {
        lines.push(`${req.rawHeaders[at]}: ${req.rawHeaders[at + 1]}`)
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
      upstream.write(head)
      socket.pipe(upstream).pipe(socket)
    })
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  return {
    origin: `${scheme}://localhost:${port}`,
    asked,
    refused,
    peak: () => peak,
    close: async () => {
      for (const session of sessions) session.destroy()
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
