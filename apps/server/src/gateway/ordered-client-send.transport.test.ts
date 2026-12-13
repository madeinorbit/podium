/**
 * THE SEND PUMP OVER A REAL BUN SOCKET (POD-3931).
 *
 * A mocked `send` can be scripted to say `-1`; it cannot prove that Bun says it,
 * when, or that `drain` follows. So these cases run `Bun.serve` with the same
 * `NativeGatewaySocket` adapter production uses and a raw TCP client that
 * performs the WebSocket handshake by hand — because a client that merely sleeps
 * in its message callback still lets the runtime read the socket, and the
 * server never feels pressure. `net.Socket.pause()` stops the kernel read, so
 * the server's kernel send buffer fills, Bun's own buffer fills, `send` answers
 * `-1`, and `drain` fires as the client reads again. Measured on Bun 1.3.14.
 *
 * The receiver is THROTTLED, not merely slow: it reads in short bursts with
 * pauses between them, so every transfer here crosses the pause/drain path many
 * times. Each case reports the pump's peak socket bytes, peak application bytes
 * and the shared budget's peak separately.
 */

import { appendFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { NativeGatewaySocket, serveNative } from '../live/gateway/ws-server'
import { bootstrapSource, firstEntityId, rawClient } from '../test-support/throttled-ws-client'
import {
  OrderedClientSend,
  OrderedSendBudget,
  type OrderedSendOptions,
  type OrderedSendStats,
} from './ordered-client-send'
import { WS_MAX_PAYLOAD_BYTES } from './ws-send'

/** Small marks so the 50 MB world is many times the socket's capacity. */
const LIMITS = { sendBufferLimitBytes: 2 * 1024 * 1024, lossySendBufferLimitBytes: 256 * 1024 }
const MiB = 1024 * 1024
/** Scale every world down for a quick local look (e.g. `=4`); the gate runs full size. */
const SCALE = Number(process.env.PODIUM_TRANSPORT_TEST_MIB_SCALE ?? '1')
const worldOf = (mib: number) => bootstrapSource(Math.max(1, Math.round((mib * MiB) / SCALE)))

interface Connection {
  socket: NativeGatewaySocket
  closed: Promise<void>
}

/** One native server whose sockets are wrapped exactly as `ws-server.ts` wraps them. */
function serve() {
  const opened: Array<(c: Connection) => void> = []
  type Data = { socket?: NativeGatewaySocket; closed?: () => void }
  const server = serveNative<Data>({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request, srv) {
      return srv.upgrade(request, { data: {} }) ? undefined : new Response('no', { status: 400 })
    },
    websocket: {
      data: {} as Data,
      perMessageDeflate: { compress: '3KB', decompress: '3KB' },
      maxPayloadLength: WS_MAX_PAYLOAD_BYTES,
      backpressureLimit: LIMITS.sendBufferLimitBytes + WS_MAX_PAYLOAD_BYTES,
      closeOnBackpressureLimit: false,
      idleTimeout: 0,
      sendPings: false,
      open(native) {
        const socket = new NativeGatewaySocket(native as never)
        native.data.socket = socket
        const closed = new Promise<void>((resolve) => {
          native.data.closed = resolve
        })
        opened.shift()?.({ socket, closed })
      },
      message(native, message) {
        native.data.socket?.emit('message', message)
      },
      drain(native) {
        native.data.socket?.emit('drain')
      },
      pong(native) {
        native.data.socket?.emit('pong')
      },
      close(native) {
        native.data.socket?.emit('close')
        native.data.closed?.()
      },
    },
  })
  return {
    port: server.port,
    nextConnection: () => new Promise<Connection>((resolve) => opened.push(resolve)),
    stop: () => server.stop(true),
  }
}

/** Peak socket bytes, peak application bytes and the shared budget, separately.
 * Also appended to `PODIUM_TRANSPORT_TEST_REPORT` when set, because the
 * reporter elides console output of passing tests. */
function report(
  name: string,
  stats: OrderedSendStats,
  budget: OrderedSendBudget,
  extra: Record<string, unknown> = {},
) {
  const line =
    `[transport] ${name}: sentFrames=${stats.sentFrames} sentBytes=${stats.sentBytes} pauses=${stats.pauses} ` +
    `peakSocketBufferedBytes=${stats.peakSocketBufferedBytes} peakQueuedBytes=${stats.peakQueuedBytes} ` +
    `sharedBudgetBytes=${budget.bytes} ` +
    Object.entries(extra)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(' ')
  console.log(line)
  const file = process.env.PODIUM_TRANSPORT_TEST_REPORT
  if (file) appendFileSync(file, `${line}\n`)
}

const THROTTLE = { readMs: 2, gapMs: 150 }

describe('send pump over a real Bun socket', () => {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
  })

  async function connect(
    options: OrderedSendOptions = {},
    budget = new OrderedSendBudget(),
    throttle = THROTTLE,
  ) {
    const server = serve()
    cleanups.push(server.stop)
    const pending = server.nextConnection()
    const client = rawClient(server.port, throttle)
    cleanups.push(client.destroy)
    if (process.env.PODIUM_TRANSPORT_TEST_TRACE === '1')
      process.stderr.write('[trace] awaiting open\n')
    const connection = await pending
    if (process.env.PODIUM_TRANSPORT_TEST_TRACE === '1') process.stderr.write('[trace] open\n')
    const sink = new OrderedClientSend(connection.socket, LIMITS, budget, {
      noProgressTimeoutMs: 20_000,
      ...options,
    })
    connection.socket.on('close', () => sink.dispose())
    if (process.env.PODIUM_TRANSPORT_TEST_TRACE === '1') {
      const sampler = setInterval(() => {
        const s = sink.stats()
        process.stderr.write(
          `[sample] sent=${s.sentFrames}/${s.sentBytes} paused=${s.paused} pauses=${s.pauses} buffered=${s.socketBufferedBytes} queued=${s.queuedBytes} read=${client.bytesRead()} frames=${client.frames.length}\n`,
        )
      }, 1000)
      cleanups.push(() => clearInterval(sampler))
    }
    return { server, client, connection, sink, budget }
  }

  it('a 50 MB uncompressed bootstrap to a throttled receiver completes, once, in order', async () => {
    const { client, sink, budget } = await connect()
    const world = worldOf(50)
    const outcome = await sink.sendSequence(world.source)
    expect(outcome).toEqual({ ok: true })
    await client.waitForFrames(world.count())
    const stats = sink.stats()
    report('uncompressed-50MB', stats, budget, { chunks: world.count(), bytes: world.bytes() })
    expect(client.frames.map((f) => firstEntityId(f, false))).toEqual(world.chunks)
    expect(stats.failure).toBeUndefined()
    // Backpressure was genuinely exercised, not merely survived.
    expect(stats.pauses).toBeGreaterThan(3)
    // Bun's buffer never exceeds the mark by more than one frame ...
    expect(stats.peakSocketBufferedBytes).toBeLessThan(LIMITS.sendBufferLimitBytes + 8 * MiB)
    // ... and the application never held more than the prepare window.
    expect(stats.peakQueuedBytes).toBeLessThan(3 * 8 * MiB)
    expect(stats.queuedBytes).toBe(0)
    expect(budget.bytes).toBe(0)
  }, 120_000)

  it('a receiver that stops reading and resumes gets the rest; one that never resumes is cut off with a reason', async () => {
    const resumed = await connect({ noProgressTimeoutMs: 5_000 })
    // Large enough that it cannot have been handed to the socket in full by
    // the time the receiver stops reading; the pause below is then certain.
    const world = worldOf(50)
    const outcome = resumed.sink.sendSequence(world.source)
    await resumed.client.waitForFrames(2)
    resumed.client.hold()
    await new Promise((r) => setTimeout(r, 800))
    expect(resumed.sink.stats().paused).toBe(true)
    resumed.client.release()
    expect(await outcome).toEqual({ ok: true })
    await resumed.client.waitForFrames(world.count())
    report('stop-resume', resumed.sink.stats(), resumed.budget)

    const dead = await connect({ noProgressTimeoutMs: 400 })
    const stuck = worldOf(50)
    const stuckOutcome = dead.sink.sendSequence(stuck.source)
    await dead.client.waitForFrames(1)
    dead.client.hold()
    expect(await stuckOutcome).toEqual({ ok: false, reason: 'no-progress-timeout' })
    expect(dead.sink.stats().failure).toBe('no-progress-timeout')
    // A paused `net` stream reports the peer's close only once it reads again.
    dead.client.release()
    await dead.client.closed()
    report('never-resumes', dead.sink.stats(), dead.budget)
    expect(dead.budget.bytes).toBe(0)
  }, 60_000)

  it('lossy traffic is dropped under pressure and never ends the reliable transfer', async () => {
    const { client, sink, budget } = await connect()
    const world = worldOf(12)
    const outcome = sink.sendSequence(world.source)
    let refused = 0
    let admitted = 0
    for (let i = 0; i < 200; i++) {
      if (sink.sendLossy({ type: 'pong' })) admitted += 1
      else refused += 1
      await new Promise((r) => setTimeout(r, 2))
    }
    expect(await outcome).toEqual({ ok: true })
    await client.waitForFrames(world.count())
    report('lossy-pressure', sink.stats(), budget, { admitted, refused })
    expect(refused).toBeGreaterThan(0)
    expect(sink.stats().failure).toBeUndefined()
    const bootstraps = client.frames.filter((f) =>
      f.payload.subarray(0, 24).toString().includes('feedDelta'),
    )
    expect(bootstraps.map((f) => firstEntityId(f, false))).toEqual(world.chunks)
  }, 60_000)

  it('two clients exhaust a small shared budget and both still finish', async () => {
    const budget = new OrderedSendBudget(6 * MiB)
    const a = await connect({ prepareAheadBytes: 4 * MiB }, budget)
    const b = await connect({ prepareAheadBytes: 4 * MiB }, budget)
    const worldA = worldOf(10)
    const worldB = worldOf(10)
    let peakBudget = 0
    const sample = setInterval(() => {
      peakBudget = Math.max(peakBudget, budget.bytes)
    }, 1)
    const [oa, ob] = await Promise.all([
      a.sink.sendSequence(worldA.source),
      b.sink.sendSequence(worldB.source),
    ])
    clearInterval(sample)
    expect(oa).toEqual({ ok: true })
    expect(ob).toEqual({ ok: true })
    await a.client.waitForFrames(worldA.count())
    await b.client.waitForFrames(worldB.count())
    report('shared-budget-a', a.sink.stats(), budget, { peakBudget })
    report('shared-budget-b', b.sink.stats(), budget, { peakBudget })
    expect(peakBudget).toBeLessThanOrEqual(budget.maxBytes)
    expect(budget.bytes).toBe(0)
    expect(a.client.frames.map((f) => firstEntityId(f, true))).toEqual(worldA.chunks)
    expect(b.client.frames.map((f) => firstEntityId(f, true))).toEqual(worldB.chunks)
  }, 120_000)

  it('a fast client stays responsive while a slow one receives 50 MB', async () => {
    const slow = await connect()
    const fast = await connect({}, new OrderedSendBudget(), { readMs: 1000, gapMs: 0 })
    const world = worldOf(50)
    const outcome = slow.sink.sendSequence(world.source)
    let worst = 0
    let probes = 0
    while (!slow.sink.stats().failure && slow.sink.stats().sentFrames < world.count()) {
      const before = fast.client.frames.length
      const t0 = performance.now()
      fast.sink.send({ type: 'pong' })
      await fast.client.waitForFrames(before + 1, 5_000)
      worst = Math.max(worst, performance.now() - t0)
      probes += 1
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(await outcome).toEqual({ ok: true })
    report('fast-client-latency', slow.sink.stats(), slow.budget, {
      probes,
      worstMs: worst.toFixed(1),
    })
    expect(probes).toBeGreaterThan(5)
    expect(worst).toBeLessThan(500)
  }, 120_000)
})
