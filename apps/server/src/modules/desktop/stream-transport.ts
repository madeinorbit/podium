/** Session-authorized finite assets and a dedicated, bounded media relay. */

import { randomBytes } from 'node:crypto'
import { asSessionId, type MachineId, type SessionId } from '@podium/model'
import { CONNECT_TOKEN_QUERY, DesktopStreamPath } from '@podium/protocol'
import type { GatewaySocket } from '../../gateway/ws-send'
import { DesktopRefusal, type DesktopService } from './service'

export interface DesktopStreamAccess {
  mayDrive(id: SessionId): Promise<boolean>
  maintain(): Promise<boolean>
  credentialId?: string
}

/** An already-authorized raw socket; the gateway still owns its heartbeat. */
export interface DesktopStreamSocket {
  open(socket: GatewaySocket): void
  maintain(): Promise<boolean>
  credentialId?: string
}

interface Pair {
  sessionId: SessionId
  machineId: MachineId
  access: DesktopStreamAccess
  ticket: string
  browser?: GatewaySocket
  machine?: GatewaySocket
  pending: (string | Buffer)[]
  pendingBytes: number
  closed: boolean
  paired: boolean
  grant: ViewGrant
  deadline: ReturnType<typeof setTimeout>
}

interface ViewGrant {
  token: string
  sessionId: SessionId
  machineId: MachineId
  access: DesktopStreamAccess
  expiry?: ReturnType<typeof setTimeout>
}

const VIEW_PATH = /^\/desktop-stream\/view\/([A-Za-z0-9_-]{43})\/session\/([A-Za-z0-9_-]+)(\/.*)$/
const canonical = (path: string) =>
  path.replace(/^\/desktop-stream\/workspace\/[^/]+\//, '/desktop-stream/')

/** These requests prove a scoped media grant, never an ambient member cookie. */
export const isDesktopViewPath = (path: string): boolean => VIEW_PATH.test(canonical(path))

const MAX_PENDING = 64 * 1024
const MAX_MEDIA = 4 * 1024 * 1024
const MAX_BUFFER = 2 * 1024 * 1024

export class DesktopStreamTransport {
  private readonly pending = new Map<string, Pair>()
  private readonly active = new Set<Pair>()
  private readonly views = new Map<string, ViewGrant>()
  constructor(
    private readonly deps: {
      service: DesktopService
      access(request: Request): Promise<DesktopStreamAccess | undefined>
      frameAncestors?: readonly string[]
      /**
       * The path of this process's own live base (POD-9106, `/live/<slot>` on hosted): a view
       * URL is minted under it, so the browser's next request reaches this process again.
       * Absent: the origin's root (a self-hosted server).
       */
      liveBasePath?: string
    },
  ) {}

  private async valid(pair: Pair): Promise<boolean> {
    return !pair.closed && (await this.validView(pair.grant))
  }

  private async validView(grant: ViewGrant): Promise<boolean> {
    if (this.views.get(grant.token) !== grant) return false
    try {
      if (await grant.access.maintain()) {
        const live = await this.deps.service.authorizeStream(grant.sessionId, grant.access.mayDrive)
        if (live.machineId === grant.machineId) return true
      }
    } catch {
      /* the original owner, machine or session is no longer reachable */
    }
    this.revokeView(grant)
    return false
  }

  private revokeView(grant: ViewGrant): void {
    clearTimeout(grant.expiry)
    this.views.delete(grant.token)
    for (const pair of [...this.active]) if (pair.grant === grant) this.close(pair)
  }

  private expireView(grant: ViewGrant): void {
    clearTimeout(grant.expiry)
    if (
      this.views.get(grant.token) !== grant ||
      [...this.active].some((pair) => pair.grant === grant)
    )
      return
    // Keep an interrupted decoder's grant briefly for its own reconnect.
    grant.expiry = setTimeout(() => this.revokeView(grant), 60_000)
    grant.expiry.unref?.()
  }

  private close(pair: Pair): void {
    if (pair.closed) return
    pair.closed = true
    clearTimeout(pair.deadline)
    this.pending.delete(pair.ticket)
    this.active.delete(pair)
    this.expireView(pair.grant)
    pair.pending.length = 0
    pair.browser?.terminate()
    pair.machine?.terminate()
    void this.deps.service
      .stream(
        pair.sessionId,
        { kind: 'stream-disconnect', ticket: pair.ticket },
        pair.access.mayDrive,
      )
      .catch(() => {})
  }

  private forward(pair: Pair, socket: GatewaySocket, value: string | Buffer): void {
    if (socket.readyState !== 1 || socket.bufferedAmount > MAX_BUFFER) {
      this.close(pair)
      return
    }
    const sent =
      typeof value === 'string' ? socket.send(value, false) : socket.sendBinary?.(value, false)
    if (sent === 0 || sent === undefined) this.close(pair)
  }

  async upgrade(
    request: Request,
    path: string,
  ): Promise<DesktopStreamSocket | Response | undefined> {
    path = canonical(path)
    if (path === '/desktop-stream/attach') {
      const ticket = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
      const pair = this.pending.get(ticket)
      if (!pair) return new Response('Unauthorized', { status: 401 })
      // One use, also on a failed or concurrent upgrade.
      this.pending.delete(ticket)
      if (!(await this.valid(pair))) {
        this.close(pair)
        return new Response('Unauthorized', { status: 401 })
      }
      return {
        maintain: () => this.valid(pair),
        open: (socket) => {
          if (pair.closed || pair.machine) {
            socket.terminate()
            return
          }
          pair.machine = socket
          pair.paired = true
          clearTimeout(pair.deadline)
          socket.on('close', () => this.close(pair))
          socket.on('message', (message) => {
            if (Buffer.byteLength(message) > MAX_MEDIA || !pair.browser) {
              this.close(pair)
              return
            }
            this.forward(pair, pair.browser, message)
          })
          for (const message of pair.pending) this.forward(pair, socket, message)
          pair.pending.length = 0
          pair.pendingBytes = 0
        },
      }
    }
    const match = VIEW_PATH.exec(path)
    if (!match?.[1] || !match[2] || match[3] !== '/api/websockets') return undefined
    const grant = this.views.get(match[1])
    if (!grant || grant.sessionId !== match[2] || !(await this.validView(grant)))
      return new Response('Unauthorized', { status: 401 })
    const { sessionId, machineId, access } = grant
    if (
      this.active.size >= 128 ||
      [...this.active].filter((pair) => pair.sessionId === sessionId).length >= 4
    ) {
      return new Response('Too many desktop streams', { status: 429 })
    }
    const ticket = randomBytes(32).toString('base64url')
    const pair: Pair = {
      sessionId,
      machineId,
      access,
      ticket,
      pending: [],
      pendingBytes: 0,
      closed: false,
      paired: false,
      grant,
      deadline: setTimeout(() => this.close(pair), 20_000),
    }
    pair.deadline.unref?.()
    this.active.add(pair)
    clearTimeout(grant.expiry)
    this.pending.set(ticket, pair)
    return {
      ...(access.credentialId ? { credentialId: access.credentialId } : {}),
      maintain: () => this.valid(pair),
      open: (socket) => {
        if (pair.closed) {
          socket.terminate()
          return
        }
        pair.browser = socket
        socket.on('close', () => this.close(pair))
        socket.on('message', (message) => {
          if (pair.closed || Buffer.byteLength(message) > MAX_PENDING) {
            this.close(pair)
            return
          }
          if (pair.machine) this.forward(pair, pair.machine, message)
          else {
            pair.pendingBytes += Buffer.byteLength(message)
            if (pair.pendingBytes > MAX_PENDING) {
              this.close(pair)
              return
            }
            pair.pending.push(message)
          }
        })
        void this.deps.service
          .stream(sessionId, { kind: 'stream-connect', ticket }, access.mayDrive)
          .then(
            (result) => {
              if (!result.ok) this.close(pair)
            },
            () => this.close(pair),
          )
      },
    }
  }

  async http(request: Request, path: string): Promise<Response> {
    const publicPath = path
    path = canonical(path)
    const bootstrap = /^\/desktop-stream\/session\/([A-Za-z0-9_-]+)\/$/.exec(path)
    if (bootstrap?.[1]) {
      const access = await this.deps.access(request)
      if (!access) return new Response('Unauthorized', { status: 401 })
      try {
        const sessionId = asSessionId(bootstrap[1])
        const { machineId } = await this.deps.service.authorizeStream(sessionId, access.mayDrive)
        if (this.views.size >= 128) return new Response('Too many desktop views', { status: 429 })
        const token = randomBytes(32).toString('base64url')
        const grant: ViewGrant = { token, sessionId, machineId, access }
        this.views.set(token, grant)
        this.expireView(grant)
        // The redirect is the only cookie-authenticated document request.
        // All decoder requests carry this view-only grant from an opaque origin.
        const url = new URL(request.url)
        url.pathname = `${this.deps.liveBasePath ?? ''}${publicPath.replace('/session/', `/view/${token}/session/`)}`
        // The dial's connect token was for this request alone (POD-9106): not in the view URL.
        url.searchParams.delete(CONNECT_TOKEN_QUERY)
        return new Response(null, {
          status: 307,
          headers: {
            location: url.pathname + url.search,
            'cache-control': 'private, no-store',
            'referrer-policy': 'no-referrer',
          },
        })
      } catch {
        return new Response('Not Found', { status: 404 })
      }
    }
    const match = VIEW_PATH.exec(path)
    if (!match?.[1] || !match[2] || !match[3]) return new Response('Not Found', { status: 404 })
    const resource = DesktopStreamPath.safeParse(match[3])
    if (!resource.success) return new Response('Not Found', { status: 404 })
    const grant = this.views.get(match[1])
    if (!grant || grant.sessionId !== match[2] || !(await this.validView(grant)))
      return new Response('Unauthorized', { status: 401 })
    try {
      const result = await this.deps.service.stream(
        grant.sessionId,
        { kind: 'stream-http', path: resource.data },
        grant.access.mayDrive,
      )
      if (!result.ok || !result.stream)
        return new Response('Desktop stream is unavailable', { status: 503 })
      const { stream } = result
      return new Response(
        [204, 205, 304].includes(stream.status) ? null : Buffer.from(stream.body, 'base64'),
        {
          status: stream.status,
          headers: {
            'content-type': stream.contentType,
            'cache-control': 'private, no-store',
            'referrer-policy': 'no-referrer',
            'x-content-type-options': 'nosniff',
            'access-control-allow-origin': '*',
            'cross-origin-resource-policy': 'cross-origin',
            'permissions-policy': 'camera=(), microphone=(), geolocation=()',
            'content-security-policy': `sandbox allow-scripts; default-src 'self'; script-src 'self' blob: 'unsafe-inline' 'wasm-unsafe-eval'; connect-src 'self' ws: wss:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; worker-src blob:; frame-ancestors 'self' ${(this.deps.frameAncestors ?? []).join(' ')}`,
          },
        },
      )
    } catch (error) {
      return new Response(
        error instanceof DesktopRefusal ? 'Not Found' : 'Desktop stream is unavailable',
        { status: error instanceof DesktopRefusal ? 404 : 503 },
      )
    }
  }

  closeAll(): void {
    for (const pair of [...this.active]) this.close(pair)
  }

  dispose(): void {
    this.closeAll()
    for (const grant of [...this.views.values()]) this.revokeView(grant)
  }
}
