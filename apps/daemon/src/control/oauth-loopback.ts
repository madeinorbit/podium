/**
 * THE LOOPBACK LISTENER FOR SIGN IN WITH CHATGPT (credential management §11;
 * epic Task 14; POD-8189).
 *
 * OpenAI sends the browser back to `http://127.0.0.1:<port>/auth/callback`,
 * which is this computer when the person signs in here. The machine command
 * `chatgpt.listen` (`../machine-commands/chatgpt-listen.ts`) listens there with
 * {@link listenForOauthReturn}; the first request on the callback path whose
 * `state` hashes to the attempt's is answered with a page that sends the person
 * back to Podium, and its query's `code`, `state`, issued `client_id`, `scope`
 * or `error` are handed to the command, nothing else. The server exchanges the
 * code; no token ever reaches this daemon.
 *
 * It binds `127.0.0.1` only, and takes exactly one return: the one whose
 * `state` hashes (SHA-256) to the attempt's `stateHash`, so the state itself
 * never has to reach the machine. Anything else gets a 404 and the listener
 * keeps waiting. One listener per port: a newer listener for the same port
 * replaces the older one. The code is never logged.
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:http'

/** The query fields of the browser's return. Never a token. */
export interface OauthReturnFields {
  code?: string
  state?: string
  clientId?: string
  scope?: string
  error?: string
  errorDescription?: string
}

/** A listener that is open, or why it could not open. */
export type OauthLoopbackListen =
  | {
      readonly listening: true
      /** The one matching return; never settles when the listener closes first. */
      readonly returned: Promise<OauthReturnFields>
      /** Stop listening; idempotent. */
      close(): void
    }
  | {
      readonly listening: false
      readonly reason: 'port-in-use' | 'listen-failed'
      /** The sentence a person reads. */
      readonly message: string
    }

const CALLBACK_PATH = '/auth/callback'

const listeners = new Map<number, Server>()

const PAGE = (title: string, body: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>` +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5}</style>' +
  `</head><body><h1>${title}</h1><p>${body}</p></body></html>`

const DONE_PAGE = PAGE(
  'Return to Podium',
  'Podium received your sign-in and is finishing it. You can close this tab and return to Podium.',
)

const CALLBACK_FIELDS = [
  ['code', 'code', 4096],
  ['state', 'state', 512],
  ['client_id', 'clientId', 256],
  ['scope', 'scope', 1024],
  ['error', 'error', 128],
  ['error_description', 'errorDescription', 1024],
] as const

/** SHA-256 hex of `state`, compared in constant time with the attempt's. */
function stateMatches(state: string | null, stateHash: string): boolean {
  if (state === null) return false
  const got = Buffer.from(createHash('sha256').update(state).digest('hex'), 'utf8')
  const want = Buffer.from(stateHash, 'utf8')
  return got.length === want.length && timingSafeEqual(got, want)
}

function closeServer(port: number, server: Server): void {
  if (listeners.get(port) === server) listeners.delete(port)
  server.close()
  server.closeAllConnections?.()
}

/** Listen for one OAuth return on `127.0.0.1:<port>`, the one whose state hashes to `stateHash`. */
export async function listenForOauthReturn(i: {
  port: number
  stateHash: string
}): Promise<OauthLoopbackListen> {
  const older = listeners.get(i.port)
  if (older) closeServer(i.port, older)
  let taken = false
  let resolveReturn: (fields: OauthReturnFields) => void = () => {}
  const returned = new Promise<OauthReturnFields>((resolve) => {
    resolveReturn = resolve
  })
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const query = url.searchParams
    if (
      taken ||
      req.method !== 'GET' ||
      url.pathname !== CALLBACK_PATH ||
      !stateMatches(query.get('state'), i.stateHash)
    ) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Not found')
      return
    }
    taken = true
    const fields: Record<string, string> = {}
    for (const [param, key, max] of CALLBACK_FIELDS) {
      const value = query.get(param)
      if (value) fields[key] = value.slice(0, max)
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(DONE_PAGE, () => closeServer(i.port, server))
    resolveReturn(fields as OauthReturnFields)
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(i.port, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'EADDRINUSE'
      ? {
          listening: false,
          reason: 'port-in-use',
          message: `Port ${i.port} on this machine is in use by another program.`,
        }
      : {
          listening: false,
          reason: 'listen-failed',
          message: `This machine could not listen on port ${i.port} (${code ?? 'error'}).`,
        }
  }
  listeners.set(i.port, server)
  return { listening: true, returned, close: () => closeServer(i.port, server) }
}

/** Close every listener (daemon shutdown, tests). */
export function closeOauthLoopbacks(): void {
  for (const [port, server] of [...listeners]) closeServer(port, server)
}
