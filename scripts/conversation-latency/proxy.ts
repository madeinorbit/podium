/**
 * THE BROWSER'S LINK TO THE SERVER (POD-9062): a plain TCP pipe the browser dials in place of
 * the server, so the check can shape it and cut it from outside. The server and the fake daemon
 * are not behind it: only what a client app sees is shaped.
 *
 * SHAPING, per direction: a byte leaves after the bytes queued before it have gone at the link's
 * rate (`mbit`), then takes `oneWayMs` to arrive. "Poor" is 75 ms each way (a 150 ms round
 * trip) at 1.5 Mbit/s each way. The profile can change while connections are open: the next
 * chunk is shaped by the new one.
 *
 * `cut()` destroys every open pair and refuses new connections until `restore()`, as a dead
 * network does: the client app's own reconnect loop finds the server gone.
 */
import { connect, createServer, type Server, type Socket } from 'node:net'

export interface LinkProfile {
  readonly name: string
  readonly oneWayMs: number
  /** Megabits per second each way; 0 is unlimited. */
  readonly mbit: number
}

export const GOOD: LinkProfile = { name: 'good', oneWayMs: 0, mbit: 0 }
export const POOR: LinkProfile = { name: 'poor', oneWayMs: 75, mbit: 1.5 }

export interface ShapedLink {
  readonly port: number
  profile: LinkProfile
  readonly down: boolean
  cut(): void
  restore(): void
  /** Bytes carried toward the browser and toward the server since start. */
  readonly bytes: { down: number; up: number }
  close(): Promise<void>
}

/** One direction of one connection: chunks leave in order, each at its shaped time. */
class Lane {
  private freeAt = 0
  private lastArrival = 0
  private queue: Array<{ at: number; chunk: Buffer }> = []
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly out: Socket,
    private readonly link: () => LinkProfile,
    private readonly count: (n: number) => void,
  ) {}

  push(chunk: Buffer): void {
    const profile = this.link()
    this.count(chunk.length)
    if (profile.mbit === 0 && profile.oneWayMs === 0 && this.queue.length === 0) {
      this.out.write(chunk)
      return
    }
    const now = performance.now()
    const sendMs = profile.mbit > 0 ? (chunk.length * 8) / (profile.mbit * 1000) : 0
    const departs = Math.max(now, this.freeAt) + sendMs
    this.freeAt = departs
    // Arrivals stay in order even when the profile shortens mid-stream.
    const at = Math.max(departs + profile.oneWayMs, this.lastArrival)
    this.lastArrival = at
    this.queue.push({ at, chunk })
    this.arm()
  }

  private arm(): void {
    if (this.timer || this.queue.length === 0) return
    const wait = Math.max(0, this.queue[0]!.at - performance.now())
    this.timer = setTimeout(() => {
      this.timer = undefined
      const now = performance.now()
      while (this.queue.length > 0 && this.queue[0]!.at <= now + 0.5) {
        if (this.out.destroyed) {
          this.queue = []
          return
        }
        this.out.write(this.queue.shift()!.chunk)
      }
      this.arm()
    }, wait)
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.queue = []
  }
}

export async function startShapedLink(
  targetPort: number,
  initial: LinkProfile = GOOD,
): Promise<ShapedLink> {
  const open = new Set<Socket>()
  let down = false
  let profile = initial
  const bytes = { down: 0, up: 0 }
  const server: Server = createServer((client) => {
    if (down) {
      client.destroy()
      return
    }
    client.setNoDelay(true)
    const upstream = connect({ host: '127.0.0.1', port: targetPort })
    upstream.setNoDelay(true)
    open.add(client)
    open.add(upstream)
    const toServer = new Lane(
      upstream,
      () => profile,
      (n) => (bytes.up += n),
    )
    const toBrowser = new Lane(
      client,
      () => profile,
      (n) => (bytes.down += n),
    )
    client.on('data', (chunk: Buffer) => toServer.push(chunk))
    upstream.on('data', (chunk: Buffer) => toBrowser.push(chunk))
    const close = () => {
      toServer.stop()
      toBrowser.stop()
      client.destroy()
      upstream.destroy()
      open.delete(client)
      open.delete(upstream)
    }
    client.on('close', close)
    upstream.on('close', close)
    client.on('error', close)
    upstream.on('error', close)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('link proxy has no port')
  return {
    port: address.port,
    get profile() {
      return profile
    },
    set profile(next: LinkProfile) {
      profile = next
    },
    get down() {
      return down
    },
    cut() {
      down = true
      for (const socket of open) socket.destroy()
      open.clear()
    },
    restore() {
      down = false
    },
    bytes,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of open) socket.destroy()
        server.close(() => resolve())
      }),
  }
}
