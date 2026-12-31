/**
 * ONE DAEMON LINK'S BUDGET ON A REAL BUN SERVER (POD-8714). A link that sends compressible frames,
 * each a megabyte inflated and about a kilobyte on the wire, must not take the process's memory or
 * loop from another workspace's link.
 *
 * The server runs the production socket settings (`SOCKET_DEFLATE`, `DAEMON_MESSAGE_BYTES`) and
 * the production path a frame takes before its handler: `refuseOversizedMessage`, then the link's
 * `DaemonFrameMeter` over a real limiter and ledger. Its handler parses the frame and waits for a
 * slow store, as a report batch does. The client is a raw socket that deflates its own frames, so
 * what is on the wire is measured, not assumed. It proves:
 * - Bun inflates a frame before the handler sees it, and its `maxPayloadLength` bounds the inflated
 *   size: a deflated frame past it is closed 1009 by Bun, a few kilobytes on the wire;
 * - a flood of maximum-size deflated frames from workspace A is held to A's budget (bytes held and
 *   in flight never past the link's bounds, the process's memory growth bounded) and A's link is
 *   closed 4431;
 * - workspace B's link, on the same process through the flood, keeps answering in time.
 */
import { randomBytes } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'
import { constants, deflateRawSync } from 'node:zlib'
import { WORKSPACE_RATE_LIMITED_CLOSE } from '@podium/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type NativeServer,
  type NativeServerWebSocket,
  SOCKET_DEFLATE,
  serveNative,
} from '../live/gateway/ws-server'
import { DEFAULT_WORKSPACE_RATES, WorkspaceRateLimiter } from '../workspace-rates'
import {
  DAEMON_HELD_FRAMES_MAX_BYTES,
  DAEMON_IN_FLIGHT_MAX_BYTES,
  DaemonFrameMeter,
} from './daemon-frame-meter'
import { DAEMON_MESSAGE_BYTES, refuseOversizedMessage } from './socket-limits'

const MIB = 1024 * 1024

interface LinkData {
  readonly workspaceId: string
  meter?: DaemonFrameMeter
}

/** What the server saw, for the assertions. */
interface Seen {
  handled: Record<string, number>
  handledBytes: Record<string, number>
  /** The most the attacking link held, and had in flight, at any frame. */
  maxHeld: number
  maxInFlight: number
  /** The most every link held and had in flight together. */
  maxProcess: number
  /** The largest frame the handler was given, inflated. */
  largest: number
}

let server: NativeServer<LinkData> | undefined
afterEach(async () => {
  await server?.stop(true)
  server = undefined
})

function start(limiter: WorkspaceRateLimiter, storeMs: number) {
  const seen: Seen = {
    handled: {},
    handledBytes: {},
    maxHeld: 0,
    maxInFlight: 0,
    maxProcess: 0,
    largest: 0,
  }
  const handle = async (native: NativeServerWebSocket<LinkData>, frame: string | Buffer) => {
    const text = frame.toString()
    const message = JSON.parse(text) as { type: string; n?: number }
    const id = native.data.workspaceId
    seen.handled[id] = (seen.handled[id] ?? 0) + 1
    seen.handledBytes[id] = (seen.handledBytes[id] ?? 0) + text.length
    if (message.type === 'ping') {
      native.sendText(JSON.stringify({ type: 'pong', n: message.n }))
      return
    }
    // A report batch: the store saves it a while later.
    await new Promise((resolve) => setTimeout(resolve, storeMs))
  }
  server = serveNative<LinkData>({
    port: 0,
    hostname: '127.0.0.1',
    websocket: {
      data: {} as LinkData,
      perMessageDeflate: SOCKET_DEFLATE,
      maxPayloadLength: DAEMON_MESSAGE_BYTES,
      backpressureLimit: 64 * MIB,
      closeOnBackpressureLimit: false,
      idleTimeout: 0,
      sendPings: false,
      open(native) {
        native.data.meter = new DaemonFrameMeter({
          limiter,
          ledger: limiter.links,
          workspaceId: native.data.workspaceId,
          timers: { setTimeout, clearTimeout: (handle) => clearTimeout(handle as never) },
          handle: (frame) => handle(native, frame),
          overflow: () =>
            native.close(WORKSPACE_RATE_LIMITED_CLOSE.code, WORKSPACE_RATE_LIMITED_CLOSE.reason),
        })
      },
      message(native, frame) {
        seen.largest = Math.max(seen.largest, frame.length)
        if (refuseOversizedMessage(native, frame, 'daemon')) return
        const meter = native.data.meter
        meter?.offer(frame)
        if (meter && native.data.workspaceId === 'ws_flood') {
          seen.maxHeld = Math.max(seen.maxHeld, meter.heldBytes)
          seen.maxInFlight = Math.max(seen.maxInFlight, meter.inFlightBytes)
        }
        const totals = limiter.links.totals
        seen.maxProcess = Math.max(seen.maxProcess, totals.held + totals.inFlight)
      },
      pong() {},
      drain() {},
      close(native) {
        native.data.meter?.dispose()
      },
    },
    fetch(request, native) {
      const workspaceId = new URL(request.url).searchParams.get('workspace') ?? 'none'
      return native.upgrade(request, { data: { workspaceId } })
        ? undefined
        : new Response('no', { status: 400 })
    },
  })
  return { port: server.port, seen }
}

/** A client socket that writes its own frames, deflated or not, and counts its wire bytes. */
interface RawLink {
  readonly socket: Socket
  /** The `client_max_window_bits` the server answered, for the client's deflate. */
  readonly windowBits: number
  wireBytes: number
  readonly closed: Promise<{ code: number }>
  readonly texts: string[]
  send(frame: Buffer): boolean
}

async function dial(port: number, workspace: string): Promise<RawLink> {
  const socket = createConnection({ host: '127.0.0.1', port })
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  socket.write(
    [
      `GET /daemon?workspace=${workspace} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      'Connection: Upgrade',
      'Upgrade: websocket',
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
      'Sec-WebSocket-Version: 13',
      'Sec-WebSocket-Extensions: permessage-deflate; client_no_context_takeover; client_max_window_bits',
      '',
      '',
    ].join('\r\n'),
  )
  let buffer = Buffer.alloc(0)
  let upgraded = false
  let resolveHead!: (head: string) => void
  const head = new Promise<string>((resolve) => {
    resolveHead = resolve
  })
  const texts: string[] = []
  let resolveClosed!: (value: { code: number }) => void
  const closed = new Promise<{ code: number }>((resolve) => {
    resolveClosed = resolve
  })
  socket.on('error', () => resolveClosed({ code: -1 }))
  socket.on('close', () => resolveClosed({ code: -1 }))
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    if (!upgraded) {
      const end = buffer.indexOf('\r\n\r\n')
      if (end < 0) return
      upgraded = true
      resolveHead(buffer.subarray(0, end).toString('latin1'))
      buffer = buffer.subarray(end + 4)
    }
    // Server frames: unmasked, uncompressed below the compression floor (a pong is tiny).
    for (;;) {
      if (buffer.length < 2) return
      const first = buffer[0] as number
      let length = (buffer[1] as number) & 0x7f
      let offset = 2
      if (length === 126) {
        if (buffer.length < 4) return
        length = buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (buffer.length < 10) return
        length = Number(buffer.readBigUInt64BE(2))
        offset = 10
      }
      if (buffer.length < offset + length) return
      const payload = buffer.subarray(offset, offset + length)
      buffer = buffer.subarray(offset + length)
      const opcode = first & 0x0f
      if (opcode === 8) resolveClosed({ code: payload.length >= 2 ? payload.readUInt16BE(0) : 0 })
      else if (opcode === 1) texts.push(payload.toString())
    }
  })
  const answer = await head
  expect(answer.split('\r\n')[0]).toContain('101')
  const extensions = /sec-websocket-extensions:([^\r\n]*)/i.exec(answer)?.[1] ?? ''
  expect(extensions).toContain('permessage-deflate')
  const windowBits = Number(/client_max_window_bits=(\d+)/.exec(extensions)?.[1] ?? 15)
  const link: RawLink = {
    socket,
    windowBits,
    wireBytes: 0,
    closed,
    texts,
    send(frame) {
      link.wireBytes += frame.length
      return socket.write(frame)
    },
  }
  return link
}

/** One masked client frame; `deflated` sets RSV1 over a payload already compressed. */
function clientFrame(payload: Buffer, deflated: boolean): Buffer {
  const mask = randomBytes(4)
  const lengthBytes =
    payload.length < 126
      ? Buffer.from([0x80 | payload.length])
      : payload.length < 65_536
        ? Buffer.from([0x80 | 126, payload.length >> 8, payload.length & 0xff])
        : (() => {
            const out = Buffer.alloc(9)
            out[0] = 0x80 | 127
            out.writeBigUInt64BE(BigInt(payload.length), 1)
            return out
          })()
  const masked = Buffer.alloc(payload.length)
  for (let i = 0; i < payload.length; i++)
    masked[i] = (payload[i] as number) ^ (mask[i % 4] as number)
  return Buffer.concat([Buffer.from([deflated ? 0xc1 : 0x81]), lengthBytes, mask, masked])
}

/** A text deflated as permessage-deflate wants it: a raw stream, sync-flushed, its tail cut. */
function deflated(text: string, windowBits: number): Buffer {
  const raw = deflateRawSync(Buffer.from(text), {
    windowBits: Math.max(9, windowBits),
    finishFlush: constants.Z_SYNC_FLUSH,
  })
  return raw.subarray(0, raw.length - 4)
}

/** A report batch of `bytes` that compresses to almost nothing. */
const compressibleBatch = (bytes: number): string => {
  const head = '{"type":"machineReports","epoch":1,"items":[],"pad":"'
  return `${head}${'a'.repeat(bytes - head.length - 2)}"}`
}

const until = async (check: () => boolean, what: string, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('a daemon link on a real Bun server (POD-8714)', () => {
  it('reaches its handler inflated, and a deflated frame past the inflated bound is closed by Bun', async () => {
    const limiter = new WorkspaceRateLimiter({ rates: DEFAULT_WORKSPACE_RATES })
    const { port, seen } = start(limiter, 1)
    const link = await dial(port, 'ws_one')
    const ordinary = compressibleBatch(MIB / 2)
    link.send(clientFrame(deflated(ordinary, link.windowBits), true))
    await until(() => seen.handled.ws_one === 1, 'the inflated frame')
    expect(seen.handledBytes.ws_one).toBe(ordinary.length)
    const before = link.wireBytes
    link.send(
      clientFrame(deflated(compressibleBatch(DAEMON_MESSAGE_BYTES + MIB), link.windowBits), true),
    )
    expect(link.wireBytes - before).toBeLessThan(64 * 1024)
    expect((await link.closed).code).toBe(1009)
    expect(seen.handled.ws_one).toBe(1)
    // Bun closed it, by the inflated size: the frame never reached the socket's own check.
    expect(seen.largest).toBeLessThanOrEqual(DAEMON_MESSAGE_BYTES)
  })

  it("holds one link's flood of deflated megabyte frames to its budget and closes it; another workspace's link keeps its pace", async () => {
    const limiter = new WorkspaceRateLimiter({ rates: DEFAULT_WORKSPACE_RATES })
    // A store that takes 50 ms a batch: the flood outruns it.
    const { port, seen } = start(limiter, 50)
    const flood = await dial(port, 'ws_flood')
    const steady = await dial(port, 'ws_steady')

    // B pings every 20 ms through the whole flood and times each answer.
    const rtts: number[] = []
    let pinging = true
    const pings = (async () => {
      for (let n = 0; pinging; n++) {
        const sentAt = performance.now()
        steady.send(clientFrame(Buffer.from(JSON.stringify({ type: 'ping', n })), false))
        await until(
          () => steady.texts.some((text) => text.includes(`"n":${n}}`)),
          `pong ${n}`,
          5_000,
        )
        rtts.push(performance.now() - sentAt)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    })()
    await until(() => rtts.length >= 10, 'idle pings')
    const idle = [...rtts]

    // A: frames of a megabyte each, as fast as the socket takes them, for three seconds. Each
    // link it loses it dials again at once, as a daemon in a loop would.
    ;(globalThis as { gc?: () => void }).gc?.()
    const rssBefore = process.memoryUsage().rss
    let rssPeak = rssBefore
    const sampler = setInterval(() => {
      rssPeak = Math.max(rssPeak, process.memoryUsage().rss)
    }, 5)
    const floodStartedAt = Date.now()
    const closes: number[] = []
    let sent = 0
    let wireBytes = 0
    for (
      let link = flood;
      Date.now() - floodStartedAt < 3_000;
      link = await dial(port, 'ws_flood')
    ) {
      const frame = clientFrame(deflated(compressibleBatch(MIB - 64), link.windowBits), true)
      let closedCode: number | undefined
      void link.closed.then(({ code }) => {
        closedCode = code
      })
      while (closedCode === undefined && Date.now() - floodStartedAt < 3_000) {
        sent += 1
        // A full socket waits to drain, or for the close that means it never will.
        if (!link.send(frame))
          await Promise.race([
            new Promise((resolve) => link.socket.once('drain', resolve)),
            link.closed,
          ])
        // Let the loop run: the server shares this thread.
        if (sent % 16 === 0) await new Promise((resolve) => setImmediate(resolve))
      }
      wireBytes += link.wireBytes
      if (closedCode === undefined) {
        link.socket.destroy()
        break
      }
      closes.push(closedCode)
    }
    const floodSeconds = (Date.now() - floodStartedAt) / 1000
    clearInterval(sampler)
    pinging = false
    await pings
    const during = rtts.slice(idle.length)

    const inflatedSent = sent * (MIB - 64)
    const protocolCloses = closes.filter((code) => code !== -1)
    const closed = { code: protocolCloses[0] }
    const p99 = (values: number[]) =>
      [...values].sort((a, b) => a - b)[
        Math.min(values.length - 1, Math.floor(values.length * 0.99))
      ] ?? 0
    console.info(
      `[link-budget] seconds=${floodSeconds.toFixed(1)} links=${closes.length} closes=${[...new Set(closes)].join(',')} sent=${sent} frames wire=${(wireBytes / MIB).toFixed(2)}MiB inflated=${(inflatedSent / MIB).toFixed(0)}MiB handled=${seen.handled.ws_flood ?? 0} maxHeld=${(seen.maxHeld / MIB).toFixed(1)}MiB maxInFlight=${(seen.maxInFlight / MIB).toFixed(1)}MiB rssGrowth=${((rssPeak - rssBefore) / MIB).toFixed(0)}MiB close=${closed.code} idleP99=${p99(idle).toFixed(1)}ms floodP99=${p99(during).toFixed(1)}ms pings=${during.length}`,
    )

    // The flood is tiny on the wire and large inflated.
    expect(wireBytes).toBeLessThan(inflatedSent / 100)
    // Every link of A's was closed for its budget, and A was handled at its workspace's byte
    // rate: its burst and the rate for the time it sent, never what it sent.
    // A raw socket may observe a transport reset (`-1`) while it still writes into
    // a link the server is closing; every protocol close is the workspace budget's.
    expect(protocolCloses.length).toBeGreaterThan(0)
    expect(new Set(protocolCloses)).toEqual(new Set([WORKSPACE_RATE_LIMITED_CLOSE.code]))
    expect(closed.code).toBe(WORKSPACE_RATE_LIMITED_CLOSE.code)
    const workspaceRate = DEFAULT_WORKSPACE_RATES.daemonWorkspaceBytes
    expect(seen.handledBytes.ws_flood ?? 0).toBeLessThanOrEqual(
      workspaceRate * 4 + workspaceRate * (floodSeconds + 1) + MIB,
    )
    expect(inflatedSent).toBeGreaterThan(4 * (seen.handledBytes.ws_flood ?? 0))
    // What it held and had in flight stayed within its bounds, one frame over at most.
    expect(seen.maxHeld).toBeLessThanOrEqual(DAEMON_HELD_FRAMES_MAX_BYTES + MIB)
    expect(seen.maxInFlight).toBeLessThanOrEqual(DAEMON_IN_FLIGHT_MAX_BYTES + MIB)
    // And all of A's links together within the workspace's: held 64 MiB, in flight 32 MiB.
    expect(seen.maxProcess).toBeLessThanOrEqual(96 * MIB + 2 * MIB)
    // The process's memory grew by a bounded amount, not by what was sent: what Bun inflated and
    // dropped is garbage, collected as it goes (measured: ~470 MiB peak for ~4.7 GiB sent).
    expect(rssPeak - rssBefore).toBeLessThan(Math.min(1024 * MIB, inflatedSent / 4))
    // B kept its pace and its link.
    expect(during.length).toBeGreaterThan(0)
    expect(p99(during)).toBeLessThan(Math.max(250, 5 * p99(idle)))
    expect(steady.socket.destroyed).toBe(false)
    // And everything A held is gone from the ledger once its frames in flight settle.
    // Both at once: until the server sees the last link end, a held frame still goes in flight.
    await until(() => {
      const { held, inFlight } = limiter.links.workspaceTotals('ws_flood')
      return held === 0 && inFlight === 0
    }, 'A settled and gone')
    expect(limiter.links.workspaceTotals('ws_flood')).toEqual({ held: 0, inFlight: 0 })
    steady.socket.destroy()
  })
})
