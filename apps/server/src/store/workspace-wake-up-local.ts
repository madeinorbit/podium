/**
 * THE LOCAL SOCKET WAKE-UP TRANSPORT [POD-7704]: the self-hosted counterpart of the
 * Postgres one (`workspace-wake-up-pg.ts`), behind the same {@link WakeUpTransport}.
 *
 * Self-hosted splits into the same processes as hosted: the server, the background worker
 * (POD-7291), Sync, each with its own connection to one SQLite file, some writing and some
 * only reading. A commit in one must wake a subscriber in any other, as LISTEN/NOTIFY does
 * between the processes on one Postgres database. Here the channel is a Unix domain socket
 * next to the database file (on Windows a named pipe), and nothing assumes how many
 * processes connect to it:
 *
 * - ONE PROCESS SERVES IT: the store that booted the file (role `serve`). It listens, and
 *   every notice it receives from one connected process, or sends itself, goes to every
 *   connected process and to its own hub.
 * - EVERY OTHER PROCESS CONNECTS (role `connect`), whether it writes or only reads, sends
 *   its notices to the serving process, and receives everyone's, its own included, as a
 *   Postgres listener receives the notifications its own process sent.
 *
 * WHAT THE HUB SEES IS THE SAME AS ON POSTGRES. The same signals (`log`, `machine-nudge`,
 * `member-access`); the signal's key as payload and nothing else: the workspace id, or for
 * member access the workspace and the member as one JSON text (one line per notice,
 * `<signal> <key>`, the signal standing for the Postgres channel); sent by the hub
 * after the commit only, one send per tick of ids (one write of several lines, the
 * counterpart of one NOTIFY statement); `onReady` after every (re)connect so the hub polls
 * once; the feed-head poll as the safety net. A notice is a wake-up with no data: a lost,
 * repeated or early one is never wrong.
 *
 * THE SOCKET FILE is owner-only: it is made in a folder of mode 0700 and set to 0600. A
 * socket file left by a dead server is replaced at start: the server first tries to
 * connect to it, and a refused connection means nobody serves it. A file another LIVE
 * process serves is never taken over; a `serve` store that finds one connects to it
 * instead (two servers booted on one file are then two writers, which is safe), and says so.
 *
 * RECONNECT. A connected writer whose connection drops (the serving process restarted)
 * connects again with a bounded backoff and calls `onReady` once it is back, so its hub
 * polls. While it is away its sends fail, which the hub logs and its poll heals, as a
 * failed NOTIFY does on Postgres.
 */

import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createLogger } from '@podium/logger'
import type { WakeUpKey, WakeUpSignal, WakeUpTransport } from './workspace-wake-up'

const log = createLogger('server:wake-up')

const SIGNALS: ReadonlySet<string> = new Set<WakeUpSignal>([
  'log',
  'machine-nudge',
  'member-access',
  'job',
  'visibility',
  'effect',
  'credential',
  'saved-reading',
  'machine-link',
  'client-log-level',
  'workspace-state',
])

/** A line longer than this is not a notice; the connection that sent it is dropped. */
const MAX_LINE_BYTES = 1024

/**
 * The longest Unix socket path used next to the database. The kernel's limit is 108 bytes on
 * Linux and 104 on macOS, counting the terminator; past this the socket goes to a folder of
 * its own under the system temp folder, named by a hash of the database's path.
 */
const MAX_SOCKET_PATH = 100

/**
 * Where the wake-up socket of the SQLite file `databasePath` is: a Unix socket in the
 * owner-only `wake-up` folder beside it, or on Windows a named pipe named by a hash of the
 * file's absolute path. Every writer of the file computes the same path.
 */
export function localWakeUpSocketPath(
  databasePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const absolute = resolve(databasePath)
  const hash = createHash('sha256').update(absolute).digest('hex').slice(0, 24)
  if (platform === 'win32') return `\\\\.\\pipe\\podium-wake-up-${hash}`
  const beside = join(dirname(absolute), 'wake-up', `${basename(absolute)}.sock`)
  if (Buffer.byteLength(beside) <= MAX_SOCKET_PATH) return beside
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user'
  return join(tmpdir(), `podium-wake-up-${uid}`, `${hash}.sock`)
}

export interface LocalWakeUpTransportOptions {
  /** The socket's path ({@link localWakeUpSocketPath}). */
  readonly path: string
  /** `serve`: the store that booted the file; `connect`: every other writer. */
  readonly role: 'serve' | 'connect'
  /** Reconnect delays of a connected writer: first and largest, in ms. Default 100 and 5,000. */
  readonly reconnectDelayMs?: { readonly initial: number; readonly max: number }
}

export interface LocalWakeUpTransport extends WakeUpTransport {
  /**
   * Start serving or connecting. Resolves once a `serve` transport listens (or found a live
   * server and connects to it instead), or once a `connect` transport's first attempt
   * settled; a failed first connect keeps retrying in the background. Idempotent; `listen`
   * and `send` start it too, as the Postgres transport connects at its first use.
   */
  start(): Promise<void>
  /**
   * SERVING ONLY: drop every connected writer's connection; each connects again and its hub
   * polls once. Returns how many were dropped. For the tests (the counterpart of terminating
   * a Postgres listener's backend) and for an operator's diagnostics.
   */
  disconnectWriters(): number
  /** What this transport does after `start`: it serves, or it is connected to a server. */
  readonly mode: 'serving' | 'connected' | 'connecting' | 'closed'
}

/**
 * One notice per line: `<signal> <key>`, the key the rest of the line. A key with a line
 * break is not a notice; a JSON key (`memberAccessKey`) never has a raw one.
 */
function encode(keys: readonly WakeUpKey[], signal: WakeUpSignal): string {
  let frame = ''
  for (const key of keys) {
    if (!isKey(key)) continue
    frame += `${signal} ${key}\n`
  }
  return frame
}

function isKey(key: string): boolean {
  return key.length > 0 && !/[\r\n]/.test(key)
}

/** Whether this build knows `signal`: one it does not is the next build's (POD-8484). */
function isKnownSignal(signal: string): signal is WakeUpSignal {
  return SIGNALS.has(signal)
}

/**
 * Split a socket's bytes into notices. Returns a reader: feed it chunks, it calls `onNotice`
 * per complete line, of any signal name (the caller decides what a name it does not know means),
 * and returns false when a line ran past {@link MAX_LINE_BYTES}.
 */
function lineReader(
  onNotice: (key: WakeUpKey, signal: string) => void,
): (chunk: Buffer | string) => boolean {
  let partial = ''
  return (chunk) => {
    partial += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    let newline = partial.indexOf('\n')
    while (newline >= 0) {
      const line = partial.slice(0, newline)
      partial = partial.slice(newline + 1)
      const space = line.indexOf(' ')
      const signal = space > 0 ? line.slice(0, space) : ''
      const key = space > 0 ? line.slice(space + 1) : ''
      if (/^[a-z][a-z-]*$/.test(signal) && isKey(key)) onNotice(key, signal)
      newline = partial.indexOf('\n')
    }
    return partial.length <= MAX_LINE_BYTES
  }
}

/** Whether a process serves `path` now: a connection to it succeeds. */
function someoneServes(path: string): Promise<boolean> {
  return new Promise((done) => {
    const probe = connect(path)
    const finish = (served: boolean) => {
      probe.removeAllListeners()
      probe.destroy()
      done(served)
    }
    probe.once('connect', () => finish(true))
    probe.once('error', () => finish(false))
  })
}

function listenOn(server: Server, path: string): Promise<void> {
  return new Promise((done, fail) => {
    const onError = (error: Error) => {
      server.off('listening', onListening)
      fail(error)
    }
    const onListening = () => {
      server.off('error', onError)
      done()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(path)
  })
}

export function localWakeUpTransport(options: LocalWakeUpTransportOptions): LocalWakeUpTransport {
  const initialDelay = options.reconnectDelayMs?.initial ?? 100
  const maxDelay = options.reconnectDelayMs?.max ?? 5_000
  const unix = !options.path.startsWith('\\\\')
  let mode: LocalWakeUpTransport['mode'] = 'connecting'
  let receive: ((key: WakeUpKey, signal: WakeUpSignal) => void) | undefined
  let onReady: (() => void) | undefined
  let onDisconnected: (() => void) | undefined
  /** Ready happened before `listen` registered: call `onReady` there. */
  let readyPending = false
  const ready = () => {
    if (onReady === undefined) readyPending = true
    else onReady()
  }
  const deliver = (key: WakeUpKey, signal: WakeUpSignal) => receive?.(key, signal)

  // ---- serving --------------------------------------------------------------------------
  let server: Server | undefined
  const peers = new Set<Socket>()
  const broadcast = (frame: string) => {
    for (const peer of peers) {
      if (!peer.destroyed) peer.write(frame)
    }
  }
  const accept = (peer: Socket) => {
    peers.add(peer)
    peer.setNoDelay?.(true)
    const read = lineReader((key, signal) => {
      // The serving process wakes its own subscribers and every writer, the sender too. A
      // signal this build does not know is still relayed: the writers of the next build, in a
      // rolling deploy, listen for it (POD-8484).
      if (isKnownSignal(signal)) deliver(key, signal)
      broadcast(`${signal} ${key}\n`)
    })
    peer.on('data', (chunk: Buffer) => {
      if (!read(chunk)) {
        log.warn('workspace wake-up socket: a writer sent a line that is not a notice; dropped it')
        peer.destroy()
      }
    })
    peer.on('error', () => undefined)
    peer.on('close', () => peers.delete(peer))
  }
  const serve = async (): Promise<boolean> => {
    if (unix) {
      mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 })
      // The folder may predate this build with a wider mode; it holds nothing else.
      chmodSync(dirname(options.path), 0o700)
    }
    const listening = createServer({ allowHalfOpen: false }, accept)
    try {
      await listenOn(listening, options.path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
      if (await someoneServes(options.path)) return false
      // A socket file left by a dead server: nobody answers on it, so replace it.
      if (unix && existsSync(options.path)) unlinkSync(options.path)
      await listenOn(listening, options.path)
    }
    if (unix) chmodSync(options.path, 0o600)
    listening.unref()
    server = listening
    mode = 'serving'
    ready()
    return true
  }

  // ---- connecting -----------------------------------------------------------------------
  let socket: Socket | undefined
  let connected = false
  let closed = false
  let delay = initialDelay
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleReconnect = () => {
    if (closed || reconnectTimer !== undefined) return
    const wait = delay
    delay = Math.min(maxDelay, delay * 2)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      void open()
    }, wait)
    reconnectTimer.unref?.()
  }
  /** One connection attempt. Resolves when it connected or failed. */
  const open = (): Promise<void> =>
    new Promise((settled) => {
      if (closed) return settled()
      const attempt = connect(options.path)
      socket = attempt
      let wasConnected = false
      const read = lineReader((key, signal) => {
        if (isKnownSignal(signal)) deliver(key, signal)
      })
      attempt.once('connect', () => {
        wasConnected = true
        connected = true
        mode = 'connected'
        delay = initialDelay
        attempt.setNoDelay?.(true)
        attempt.unref()
        ready()
        settled()
      })
      attempt.on('data', (chunk: Buffer) => {
        if (!read(chunk)) attempt.destroy()
      })
      attempt.on('error', () => undefined)
      attempt.once('close', () => {
        if (socket === attempt) {
          socket = undefined
          connected = false
        }
        if (!closed) {
          mode = 'connecting'
          readyPending = false
          onDisconnected?.()
          if (wasConnected) log.info('workspace wake-up socket closed; connecting again')
          scheduleReconnect()
        }
        settled()
      })
    })

  /**
   * The socket could not be served (a folder it cannot write, a path the platform refuses):
   * this store still wakes its own subscribers, as the in-process transport did, and a further
   * writer cannot reach it. Logged as an error; the poll still covers the other writers.
   */
  let localOnly = false
  let starting: Promise<void> | undefined
  const start = (): Promise<void> =>
    (starting ??= (async () => {
      if (options.role === 'serve') {
        let served: boolean
        try {
          served = await serve()
        } catch (err) {
          log.error('the wake-up socket could not be served; only this store is woken', { err })
          localOnly = true
          mode = 'serving'
          ready()
          return
        }
        if (served) return
      }
      if (options.role === 'serve') {
        log.warn(
          'another process serves the wake-up socket of this database; this store connects to it as a further writer',
        )
      }
      await open()
    })())

  return {
    kind: 'local-socket',
    get mode() {
      return mode
    },

    start,

    disconnectWriters() {
      const dropped = peers.size
      for (const peer of [...peers]) peer.destroy()
      peers.clear()
      return dropped
    },

    listen(onReceive, onReadyCallback, onDisconnectedCallback) {
      receive = onReceive
      onReady = onReadyCallback
      onDisconnected = onDisconnectedCallback
      if (readyPending) {
        readyPending = false
        onReadyCallback()
      }
      start().catch((err: unknown) => {
        if (!closed) log.warn('workspace wake-up socket could not start', { err })
      })
    },

    async send(keys, signal) {
      if (closed || keys.length === 0) return
      await start()
      const frame = encode(keys, signal)
      if (frame.length === 0) return
      if (server !== undefined || localOnly) {
        for (const key of keys) if (isKey(key)) deliver(key, signal)
        broadcast(frame)
        return
      }
      const current = socket
      if (!connected || current === undefined) {
        throw new Error('the wake-up socket is not connected')
      }
      await new Promise<void>((done, fail) =>
        current.write(frame, (error) => (error ? fail(error) : done())),
      )
    },

    async close() {
      if (closed) return
      closed = true
      mode = 'closed'
      receive = undefined
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer)
      reconnectTimer = undefined
      socket?.destroy()
      socket = undefined
      for (const peer of peers) peer.destroy()
      peers.clear()
      const serving = server
      server = undefined
      if (serving !== undefined) {
        await new Promise<void>((done) => serving.close(() => done()))
        // Node removes a Unix socket file when its server closes; Bun may not.
        if (unix && existsSync(options.path)) {
          try {
            unlinkSync(options.path)
          } catch {
            // Gone already, or replaced by a server that started after this one stopped.
          }
        }
      }
    },
  }
}
