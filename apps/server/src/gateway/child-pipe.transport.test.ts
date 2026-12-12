/**
 * THE MACHINE PIPE UNDER LOAD, OVER REAL BUN SOCKETS (POD-8168 B2).
 *
 * A self-hosted parent pipes `/client` to its machine child. The child's send pump paces itself
 * on its socket's `bufferedAmount`, and behind a pipe that number is the child's own buffer plus
 * the client leg's, which the parent reports in pressure frames. Without them the child would
 * write a whole world into the parent at Unix-socket speed, and the parent would close a slow
 * client once its leg held more than the queue cap.
 *
 * The child here is the production send pump (`OrderedClientSend`) over the production adapter
 * (`NativeGatewaySocket` with relayed pressure); the parent is the production pipe. The client is
 * a raw socket that reads at its own pace (`throttled-ws-client.ts`):
 *
 *  - a reader that keeps up gets a paced stream complete and in order, the pump's view of the
 *    waiting bytes staying under the mark;
 *  - a slow reader gets a whole bootstrap without a disconnect;
 *  - lossy frames offered meanwhile are dropped, and nothing is closed.
 *
 * By default a short shape runs. `PODIUM_MEASURE_PIPE_TRANSPORT=1` runs the acceptance shape
 * (5 MB/s for 30 s; a 50 MB bootstrap to a 100 KB/s reader, about nine minutes) and appends its
 * figures to `PODIUM_TRANSPORT_TEST_REPORT` when that is set.
 */

import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FeedDeltaMessage } from '@podium/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { bootstrapSource, firstEntityId, rawClient } from '../test-support/throttled-ws-client'
import { CHILD_PIPE_FORWARDED_HEADERS, createChildPipe, withChildPipes } from './child-pipe'
import {
  NATIVE_BACKPRESSURE_LIMIT_BYTES,
  NativeGatewaySocket,
  type NativeServer,
  type NativeWebSocketHandler,
  serveNative,
} from './native-socket'
import { OrderedClientSend, OrderedSendBudget } from './ordered-client-send'
import { CLIENT_PLANE_LIVENESS } from './plane-liveness'
import { relayFactHeaders, stripRelayFactHeaders } from './relay-facts'
import { WS_MAX_PAYLOAD_BYTES } from './ws-send'

const MiB = 1024 * 1024
const measure = process.env.PODIUM_MEASURE_PIPE_TRANSPORT === '1'
const SHAPE = measure
  ? { streamSeconds: 30, bootstrapMiB: 50, slowBytesPerSecond: 100 * 1024 }
  : { streamSeconds: 3, bootstrapMiB: 4, slowBytesPerSecond: 512 * 1024 }
/** The production marks of a client socket. */
const LIMITS = {
  sendBufferLimitBytes: CLIENT_PLANE_LIVENESS.sendBufferLimitBytes,
  lossySendBufferLimitBytes: CLIENT_PLANE_LIVENESS.lossySendBufferLimitBytes,
}

function report(line: string): void {
  console.log(`[pipe-transport] ${line}`)
  const file = process.env.PODIUM_TRANSPORT_TEST_REPORT
  if (file) appendFileSync(file, `[pipe-transport] ${line}\n`)
}

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface ChildData {
  socket?: NativeGatewaySocket
}

/** The machine child's `/client` socket, wrapped as `ws-server.ts` wraps a piped one. */
function machineChild() {
  const dir = mkdtempSync(join(tmpdir(), 'podium-machine-pipe-'))
  const path = join(dir, 'machine.sock')
  const opened: ((socket: NativeGatewaySocket) => void)[] = []
  const websocket: NativeWebSocketHandler<ChildData> = {
    data: {} as ChildData,
    perMessageDeflate: { compress: '3KB', decompress: '3KB' },
    maxPayloadLength: WS_MAX_PAYLOAD_BYTES,
    backpressureLimit: NATIVE_BACKPRESSURE_LIMIT_BYTES,
    closeOnBackpressureLimit: false,
    idleTimeout: 0,
    sendPings: false,
    open(native) {
      const socket = new NativeGatewaySocket(native as never, { relayedPressure: true })
      native.data.socket = socket
      opened.shift()?.(socket)
    },
    message(native, message) {
      const socket = native.data.socket
      if (!socket || socket.takePressureFrame(message)) return
      socket.emit('message', message)
    },
    drain(native) {
      native.data.socket?.emit('drain')
    },
    pong(native) {
      native.data.socket?.emit('pong')
    },
    close(native) {
      native.data.socket?.emit('close')
    },
  }
  const server = serveNative<ChildData>({
    unix: path,
    websocket,
    fetch(request, srv) {
      return srv.upgrade(request, { data: {} }) ? undefined : new Response('no', { status: 400 })
    },
  })
  cleanups.push(() => {
    void server.stop(true)
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    path,
    nextSocket: () => new Promise<NativeGatewaySocket>((resolve) => opened.push(resolve)),
  }
}

/** The parent: its one port, `/client` handed to the machine pipe as `installation.ts` builds it. */
function parent(childPath: string) {
  const pipe = createChildPipe({
    name: 'machine',
    reportsPressure: true,
    target: () => ({ unix: childPath }),
    relayHeaders: () =>
      relayFactHeaders({ scheme: 'http', sameMachine: true, clientAddress: '127.0.0.1' }),
    forwardedHeaders: CHILD_PIPE_FORWARDED_HEADERS,
    sendQueueMaxBytes: NATIVE_BACKPRESSURE_LIMIT_BYTES,
  })
  const closes: { code: number | undefined }[] = []
  const base: NativeWebSocketHandler<{ kind: 'other' }> = {
    data: { kind: 'other' },
    perMessageDeflate: { compress: '3KB', decompress: '3KB' },
    maxPayloadLength: WS_MAX_PAYLOAD_BYTES,
    backpressureLimit: NATIVE_BACKPRESSURE_LIMIT_BYTES,
    closeOnBackpressureLimit: false,
    idleTimeout: 0,
    sendPings: false,
    open() {},
    message() {},
    pong() {},
    drain() {},
    close(_socket, code) {
      closes.push({ code })
    },
  }
  const server = serveNative({
    port: 0,
    hostname: '127.0.0.1',
    websocket: withChildPipes(base),
    async fetch(request, srv) {
      stripRelayFactHeaders(request.headers)
      return await pipe.handleRequest(request, srv as NativeServer<never>)
    },
  })
  cleanups.push(() => {
    pipe.closeAll({ code: 1001, reason: 'going_away' })
    void server.stop(true)
  })
  return { port: server.port as number }
}

async function connect(throttle: Parameters<typeof rawClient>[1], bytesPerSecond?: number) {
  const child = machineChild()
  const main = parent(child.path)
  const pending = child.nextSocket()
  const client = rawClient(
    main.port,
    throttle,
    bytesPerSecond === undefined ? {} : { bytesPerSecond },
  )
  cleanups.push(() => {
    client.destroy()
  })
  const socket = await pending
  const budget = new OrderedSendBudget()
  const sink = new OrderedClientSend(socket, LIMITS, budget, { noProgressTimeoutMs: 60_000 })
  let closed = false
  socket.on('close', () => {
    closed = true
    sink.dispose()
  })
  // What the pump sees waiting (its own buffer plus the client leg's, as the parent reports it),
  // and what is really between the pump and the client: handed over, not yet read.
  let peakWaiting = 0
  let peakInFlight = 0
  const sampler = setInterval(() => {
    peakWaiting = Math.max(peakWaiting, socket.bufferedAmount)
    peakInFlight = Math.max(peakInFlight, sink.stats().sentBytes - client.bytesRead())
  }, 5)
  cleanups.push(() => clearInterval(sampler))
  return {
    client,
    sink,
    budget,
    closed: () => closed,
    peakWaiting: () => peakWaiting,
    peakInFlight: () => peakInFlight,
  }
}

/** One frame of the paced stream: incompressible, so the wire carries every byte. */
function streamFrame(n: number, filler: string): FeedDeltaMessage {
  return {
    type: 'feedDelta',
    feedId: 'feed',
    epoch: 'epoch',
    fromSeq: 0,
    seq: n,
    minAvailableSeq: 0,
    changes: [
      { seq: n, entity: 'session', entityId: `stream-${n}`, op: 'upsert', value: { filler } },
    ] as unknown as FeedDeltaMessage['changes'],
  }
}

describe('the machine pipe under load (POD-8168 B2)', () => {
  it(
    `a client that keeps up gets 5 MB/s for ${SHAPE.streamSeconds} s complete and in order, under the mark`,
    async () => {
      const { client, sink, closed, peakWaiting, peakInFlight } = await connect({
        readMs: 1000,
        gapMs: 0,
      })
      const frameBytes = 50 * 1024
      const perTick = 10 // 10 frames of 50 KB every 100 ms: 5 MB/s
      const filler = randomBytes(frameBytes).toString('base64').slice(0, frameBytes)
      const ticks = SHAPE.streamSeconds * 10
      // A trace, printed only if the stream stalls.
      const trace: string[] = []
      const tracer = setInterval(() => {
        const s = sink.stats()
        trace.push(
          `sent=${s.sentFrames} paused=${s.paused} waiting=${s.socketBufferedBytes} queued=${s.queuedFrames}/${s.queuedBytes} ready=${s.readyBytes} frames=${client.frames.length} read=${client.bytesRead()}`,
        )
      }, 500)
      cleanups.push(() => clearInterval(tracer))
      const started = performance.now()
      let sent = 0
      for (let tick = 0; tick < ticks; tick++) {
        for (let i = 0; i < perTick; i++) sink.send(streamFrame(sent++, filler))
        const due = started + (tick + 1) * 100
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, due - performance.now())))
      }
      try {
        await client.waitForFrames(sent, 60_000)
      } catch (error) {
        report(
          `stream stalled: frames=${client.frames.length}/${sent} bytesRead=${client.bytesRead()} ` +
            `closed=${closed()} last=${client.frames.length ? firstEntityId(client.frames.at(-1)!, false) : '-'} ` +
            `stats=${JSON.stringify(sink.stats())}\n  ${trace.join('\n  ')}`,
        )
        throw error
      }
      const seconds = (performance.now() - started) / 1000
      const stats = sink.stats()
      const ids = client.frames.map((frame) => firstEntityId(frame, false))
      report(
        `stream: frames=${sent} bytes=${client.bytesRead()} seconds=${seconds.toFixed(1)} ` +
          `MBps=${(client.bytesRead() / MiB / seconds).toFixed(2)} peakWaiting=${peakWaiting()} ` +
          `peakInFlight=${peakInFlight()} ` +
          `peakQueuedBytes=${stats.peakQueuedBytes} pauses=${stats.pauses} mark=${LIMITS.sendBufferLimitBytes}`,
      )
      expect(ids).toEqual(Array.from({ length: sent }, (_, n) => `stream-${n}`))
      expect(stats.failure).toBeUndefined()
      expect(closed()).toBe(false)
      // What waited for the client never passed the mark by more than one frame.
      expect(peakWaiting()).toBeLessThan(LIMITS.sendBufferLimitBytes + 2 * frameBytes)
    },
    SHAPE.streamSeconds * 1000 + 180_000,
  )

  it(
    `a ${SHAPE.slowBytesPerSecond / 1024} KB/s client gets a ${SHAPE.bootstrapMiB} MB bootstrap without a disconnect; lossy frames are dropped, not closed`,
    async () => {
      const { client, sink, closed, peakWaiting, peakInFlight } = await connect(
        { readMs: 0, gapMs: 0 },
        SHAPE.slowBytesPerSecond,
      )
      const world = bootstrapSource(SHAPE.bootstrapMiB * MiB)
      const started = performance.now()
      const outcome = sink.sendSequence(world.source)
      let refused = 0
      let admitted = 0
      let lossyDone = false
      const lossy = (async () => {
        while (!lossyDone) {
          if (sink.sendLossy({ type: 'pong' })) admitted += 1
          else refused += 1
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
      })()
      expect(await outcome).toEqual({ ok: true })
      const bootstraps = () =>
        client.frames.filter((frame) =>
          frame.payload.subarray(0, 24).toString().includes('feedDelta'),
        )
      while (bootstraps().length < world.count()) {
        if (closed()) break
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      lossyDone = true
      await lossy
      const seconds = (performance.now() - started) / 1000
      const stats = sink.stats()
      report(
        `bootstrap: MiB=${SHAPE.bootstrapMiB} chunks=${world.count()} jsonBytes=${world.bytes()} ` +
          `wireBytes=${client.bytesRead()} seconds=${seconds.toFixed(1)} ` +
          `readerKBps=${(client.bytesRead() / 1024 / seconds).toFixed(1)} peakWaiting=${peakWaiting()} ` +
          `peakInFlight=${peakInFlight()} ` +
          `pauses=${stats.pauses} lossyAdmitted=${admitted} lossyRefused=${refused} closed=${closed()}`,
      )
      expect(closed()).toBe(false)
      expect(stats.failure).toBeUndefined()
      expect(bootstraps().map((frame) => firstEntityId(frame, false))).toEqual(world.chunks)
      // The client leg's pressure reached the pump: it paused, and lossy frames were refused.
      expect(stats.pauses).toBeGreaterThan(0)
      expect(refused).toBeGreaterThan(0)
      // Queued under the mark: the pump stops at the mark plus the frames in hand, and what is
      // really in flight adds only the kernel's socket buffers. Without the pressure frames the
      // parent's leg would hold the whole world.
      expect(peakWaiting()).toBeLessThan(LIMITS.sendBufferLimitBytes + 4 * MiB)
      expect(peakInFlight()).toBeLessThan(2 * LIMITS.sendBufferLimitBytes)
    },
    measure ? 900_000 : 120_000,
  )
})
