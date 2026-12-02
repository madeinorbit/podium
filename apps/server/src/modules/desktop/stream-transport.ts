/** Session-authorized finite assets and a dedicated, bounded media relay. */
import { randomBytes } from 'node:crypto'
import { asSessionId, type MachineId, type SessionId } from '@podium/model'
import { DesktopStreamPath } from '@podium/protocol'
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
  deadline: ReturnType<typeof setTimeout>
}

const MAX_PENDING = 64 * 1024
const MAX_MEDIA = 4 * 1024 * 1024
const MAX_BUFFER = 2 * 1024 * 1024

export class DesktopStreamTransport {
  private readonly pending = new Map<string, Pair>()
  private readonly active = new Set<Pair>()
  constructor(
    private readonly deps: {
      service: DesktopService
      access(request: Request): Promise<DesktopStreamAccess | undefined>
      frameAncestors?: readonly string[]
    },
  ) {}

  private async valid(pair: Pair): Promise<boolean> {
    if (pair.closed) return false
    try {
      if (!(await pair.access.maintain())) return false
      const live = await this.deps.service.authorizeStream(pair.sessionId, pair.access.mayDrive)
      return live.machineId === pair.machineId
    } catch {
      return false
    }
  }

  private close(pair: Pair): void {
    if (pair.closed) return
    pair.closed = true
    clearTimeout(pair.deadline)
    this.pending.delete(pair.ticket)
    this.active.delete(pair)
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
    path = path.replace(/^\/desktop-stream\/workspace\/[^/]+\//, '/desktop-stream/')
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
    const match = /^\/desktop-stream\/session\/([A-Za-z0-9_-]+)\/api\/websockets$/.exec(path)
    if (!match?.[1]) return undefined
    const sessionId = asSessionId(match[1])
    const access = await this.deps.access(request)
    if (!access) return new Response('Unauthorized', { status: 401 })
    let machineId: MachineId
    try {
      machineId = (await this.deps.service.authorizeStream(sessionId, access.mayDrive)).machineId
    } catch {
      return new Response('Not Found', { status: 404 })
    }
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
      deadline: setTimeout(() => this.close(pair), 20_000),
    }
    pair.deadline.unref?.()
    this.active.add(pair)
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
    path = path.replace(/^\/desktop-stream\/workspace\/[^/]+\//, '/desktop-stream/')
    const match = /^\/desktop-stream\/session\/([A-Za-z0-9_-]+)(\/.*)$/.exec(path)
    if (!match?.[1] || !match[2]) return new Response('Not Found', { status: 404 })
    const resource = DesktopStreamPath.safeParse(match[2])
    if (!resource.success) return new Response('Not Found', { status: 404 })
    const access = await this.deps.access(request)
    if (!access) return new Response('Unauthorized', { status: 401 })
    try {
      const result = await this.deps.service.stream(
        asSessionId(match[1]),
        { kind: 'stream-http', path: resource.data },
        access.mayDrive,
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
            'permissions-policy': 'camera=(), microphone=(), geolocation=()',
            'content-security-policy': `default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; worker-src 'self' blob:; frame-ancestors 'self' ${(this.deps.frameAncestors ?? []).join(' ')}`,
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
}
