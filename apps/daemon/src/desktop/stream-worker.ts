/** Opaque transport adapter for the sandbox service's optional video worker. */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, constants } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createLogger } from '@podium/logger'
import { type DesktopActionResult, DesktopStreamPath } from '@podium/protocol'
import WebSocket, { type RawData } from 'ws'

const MAX_ASSET = 2 * 1024 * 1024
const MAX_BUFFER = 2 * 1024 * 1024
const log = createLogger('daemon:desktop-stream')

export function findDesktopStreamWorker(path = process.env.PATH ?? ''): string | undefined {
  for (const dir of path.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, 'podium-desktop-stream')
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      /* next */
    }
  }
  return undefined
}

export class DesktopStreamWorker {
  private readonly connections = new Map<string, () => void>()
  private stopping = false
  private idle?: ReturnType<typeof setTimeout>
  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly directory: string,
    private readonly base: string,
    private readonly credential: string,
    private readonly endpoint: () => string | Promise<string>,
    private readonly disconnected: () => void,
  ) {
    child.once('exit', () => {
      this.disconnectAll()
      void rm(directory, { recursive: true, force: true })
    })
    this.armIdle()
  }

  get alive(): boolean {
    return !this.stopping && this.child.exitCode === null && this.child.signalCode === null
  }
  get connected(): boolean {
    return this.connections.size > 0
  }
  private get socketPath(): string {
    return join(this.directory, 'broker.sock')
  }

  static async start(options: {
    executable: string
    sessionId: string
    env: Record<string, string>
    /** The attach address, asked of the live directory before each connection (POD-9105). */
    endpoint: () => string | Promise<string>
    disconnected?: () => void
  }): Promise<DesktopStreamWorker> {
    const directory = await mkdtemp(join(tmpdir(), 'podium-video-'))
    const credential = randomBytes(32).toString('base64url')
    const base = `/desktop-stream/session/${options.sessionId}`
    const child = spawn(
      options.executable,
      ['--socket', join(directory, 'broker.sock'), '--base-path', base],
      {
        env: { ...process.env, ...options.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )
    // Engine logs can contain local paths; they never become a client error.
    child.stderr.on('data', (chunk: Buffer) =>
      log.debug('sandbox worker', {
        diagnostic: chunk.toString().slice(-4096).replaceAll(credential, '[redacted]'),
      }),
    )
    const worker = new DesktopStreamWorker(
      child,
      directory,
      base,
      credential,
      options.endpoint,
      options.disconnected ?? (() => {}),
    )
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => finish(new Error('The streaming worker did not become ready.')),
          20_000,
        )
        let line = ''
        const finish = (error?: Error) => {
          clearTimeout(timer)
          child.stdout.off('data', data)
          child.off('error', failed)
          child.off('exit', exited)
          if (error) reject(error)
          else resolve()
        }
        const failed = () => finish(new Error('The streaming worker could not start.'))
        const exited = () => finish(new Error('The streaming worker exited during startup.'))
        const data = (chunk: Buffer) => {
          line += chunk.toString()
          if (line.length > 4096) {
            failed()
            return
          }
          if (!line.includes('\n')) return
          try {
            const ready = JSON.parse(line.slice(0, line.indexOf('\n')))
            if (ready.ready !== true || ready.protocol !== 'sandbox.desktop.v2') {
              failed()
              return
            }
            finish()
          } catch {
            failed()
          }
        }
        child.once('error', failed)
        child.once('exit', exited)
        child.stdout.on('data', data)
        child.stdin.on('error', () => {})
        child.stdin.write(`${credential}\n`)
      })
      child.stdout.resume()
      return worker
    } catch (error) {
      await worker.stop()
      throw error
    }
  }

  async http(path: string): Promise<NonNullable<DesktopActionResult['stream']>> {
    DesktopStreamPath.parse(path)
    this.armIdle()
    return await new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath: this.socketPath,
          path: this.base + path,
          method: 'GET',
          headers: { authorization: `Bearer ${this.credential}` },
        },
        (response) => {
          const chunks: Buffer[] = []
          let size = 0
          response.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > MAX_ASSET) {
              req.destroy(new Error('Streaming asset exceeds limit.'))
              return
            }
            chunks.push(chunk)
          })
          response.on('error', reject)
          response.on('end', () =>
            resolve({
              status: response.statusCode ?? 502,
              contentType: response.headers['content-type'] ?? 'application/octet-stream',
              body: Buffer.concat(chunks).toString('base64'),
            }),
          )
        },
      )
      req.setTimeout(15_000, () => req.destroy(new Error('Streaming asset request timed out.')))
      req.on('error', reject)
      req.end()
    })
  }

  async connect(ticket: string): Promise<void> {
    if (!this.alive || this.connections.size >= 4)
      throw new Error('Desktop streaming is at capacity.')
    if (this.connections.has(ticket)) throw new Error('Desktop stream is already connected.')
    clearTimeout(this.idle)
    // Held while the address is asked, so the same ticket cannot connect twice meanwhile.
    let withdrawn = false
    const withdraw = () => {
      withdrawn = true
      this.connections.delete(ticket)
      this.armIdle()
    }
    this.connections.set(ticket, withdraw)
    let url: string
    try {
      url = await this.endpoint()
    } catch (error) {
      if (!withdrawn) withdraw()
      throw error
    }
    if (withdrawn) return
    if (!this.alive) {
      withdraw()
      throw new Error('Desktop streaming stopped.')
    }
    const remote = new WebSocket(url, {
      headers: { authorization: `Bearer ${ticket}` },
      maxPayload: MAX_BUFFER,
      perMessageDeflate: false,
      handshakeTimeout: 15_000,
    })
    let local: WebSocket | undefined
    let closed = false
    const queued: (string | Buffer)[] = []
    let queuedBytes = 0
    const close = () => {
      if (closed) return
      closed = true
      remote.terminate()
      local?.terminate()
      this.connections.delete(ticket)
      // Input is shared by the person's views. A departing controlling view
      // must not leave a modifier held just because another view still watches.
      this.disconnected()
      this.armIdle()
    }
    const send = (target: WebSocket, data: RawData | string, binary: boolean) => {
      if (target.readyState !== WebSocket.OPEN || target.bufferedAmount > MAX_BUFFER) {
        close()
        return
      }
      target.send(data, { binary, compress: false }, (error) => {
        if (error) close()
      })
    }
    this.connections.set(ticket, close)
    remote
      .on('error', (error) => {
        log.debug('relay connection failed', { error: error.message })
        close()
      })
      .on('close', close)
    remote.on('message', (data, binary) => {
      const bytes = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data)
      if (bytes.length > 64 * 1024) {
        close()
        return
      }
      if (local?.readyState === WebSocket.OPEN) send(local, data, binary)
      else {
        const value = binary ? bytes : bytes.toString()
        queuedBytes += Buffer.byteLength(value)
        if (queuedBytes > 64 * 1024) {
          close()
          return
        }
        queued.push(value)
      }
    })
    remote.once('open', () => {
      if (closed) return
      local = new WebSocket(`ws://localhost${this.base}/api/websockets`, ['selkies'], {
        createConnection: () => connect(this.socketPath),
        headers: { authorization: `Bearer ${this.credential}` },
        maxPayload: 4 * 1024 * 1024,
        perMessageDeflate: false,
        handshakeTimeout: 15_000,
      })
      local
        .on('error', (error) => {
          log.debug('worker socket failed', { error: error.message })
          close()
        })
        .on('close', (code, reason) => {
          log.debug('worker socket closed', { code, reason: reason.toString().slice(0, 256) })
          close()
        })
      local.on('message', (data, binary) => send(remote, data, binary))
      local.once('open', () => {
        for (const value of queued) send(local as WebSocket, value, typeof value !== 'string')
        queued.length = 0
      })
    })
  }

  disconnect(ticket: string): void {
    this.connections.get(ticket)?.()
  }
  disconnectAll(): void {
    for (const close of [...this.connections.values()]) close()
  }
  private armIdle(): void {
    clearTimeout(this.idle)
    if (this.connected || this.stopping) return
    this.idle = setTimeout(() => {
      void this.stop()
    }, 30_000)
    this.idle.unref?.()
  }
  async stop(): Promise<void> {
    if (this.stopping) return
    this.stopping = true
    clearTimeout(this.idle)
    this.disconnectAll()
    this.child.stdin.end()
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    this.child.kill('SIGTERM')
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill('SIGKILL')
        resolve()
      }, 6000)
      this.child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    await rm(this.directory, { recursive: true, force: true })
  }
}
