/**
 * THE CHILD PIPE OVER REAL BUN SOCKETS (POD-7767, POD-8168): its Sync instance.
 *
 * A main listener built as `server.ts` builds it (the relay-fact headers stripped, `/feed` handed
 * to the pipe, the client legs routed by `withChildPipes`) in front of a stand-in child on a Unix
 * socket that behaves as the Sync process's private listener: it admits or refuses by a header,
 * answers a plain GET with the refusal its upgrade would get, echoes frames and closes on
 * command. The cluster test (`sync-child.core-process.bun.test.ts`) runs the real child.
 */

import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConnectionFacts } from '@podium/identity'
import { afterEach, describe, expect, it } from 'vitest'
import { liveDial } from '../test-support/live-dial'
import {
  CHILD_PIPE_FORWARDED_HEADERS,
  type ChildPipe,
  type ChildPipeTarget,
  createChildPipe,
  PRESSURE_REPORT_STEP_BYTES,
  withChildPipes,
} from './child-pipe'
import { FEED_SEND_QUEUE_MAX_BYTES } from './feed-send-budget'
import {
  type NativeServer,
  type NativeServerWebSocket,
  type NativeWebSocketHandler,
  serveNative,
} from './native-socket'
import {
  PIPE_PRESSURE_PREFIX,
  RELAY_CLIENT_ADDRESS_HEADER,
  RELAY_SAME_MACHINE_HEADER,
  RELAY_SECURE_HEADER,
  relayFactHeaders,
  stripRelayFactHeaders,
} from './relay-facts'

interface ChildSocketData {
  headers: Record<string, string>
}

interface StandInChild {
  readonly path: string
  readonly sockets: Set<NativeServerWebSocket<ChildSocketData>>
  readonly received: (string | Uint8Array)[]
  readonly closes: { code: number | undefined; reason: string | undefined }[]
  readonly upgrades: Record<string, string>[]
  stop(): void
}

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A stand-in Sync child on a Unix socket: refuses by a cookie `refuse=<status>:<error>`. */
function standInChild(): StandInChild {
  const dir = mkdtempSync(join(tmpdir(), 'podium-sync-pipe-'))
  const path = join(dir, 'sync.sock')
  const sockets = new Set<NativeServerWebSocket<ChildSocketData>>()
  const received: (string | Uint8Array)[] = []
  const closes: StandInChild['closes'] = []
  const upgrades: Record<string, string>[] = []
  const refusalOf = (request: Request): Response | undefined => {
    const refuse = /refuse=(\d+):(\w+)/.exec(request.headers.get('cookie') ?? '')
    if (refuse === null) return undefined
    return Response.json({ error: refuse[2] }, { status: Number(refuse[1]) })
  }
  const websocket: NativeWebSocketHandler<ChildSocketData> = {
    data: {} as ChildSocketData,
    perMessageDeflate: false,
    maxPayloadLength: 16 * 1024 * 1024,
    backpressureLimit: 64 * 1024 * 1024,
    closeOnBackpressureLimit: false,
    idleTimeout: 0,
    sendPings: false,
    open(socket) {
      sockets.add(socket)
    },
    message(socket, message) {
      const frame = typeof message === 'string' ? message : new Uint8Array(message)
      received.push(frame)
      if (frame === 'close-4401') return socket.close(4401, 'signed_out')
      if (frame === 'die') return socket.terminate()
      if (typeof frame === 'string' && frame.startsWith('send-')) {
        const size = Number(frame.slice(5))
        socket.sendText('z'.repeat(size))
        return
      }
      if (typeof frame === 'string') socket.sendText(`echo:${frame}`)
      else socket.sendBinary(frame)
    },
    pong() {},
    drain() {},
    close(socket, code, reason) {
      sockets.delete(socket)
      closes.push({ code, reason })
    },
  }
  const server = serveNative<ChildSocketData>({
    unix: path,
    websocket,
    fetch(request, srv) {
      const refused = refusalOf(request)
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        return refused ?? Response.json({ error: 'upgrade_required' }, { status: 400 })
      }
      if (refused) return refused
      const headers = Object.fromEntries(request.headers.entries())
      upgrades.push({ ...headers, url: request.url })
      return srv.upgrade(request, { data: { headers } })
        ? undefined
        : new Response('no', { status: 400 })
    },
  })
  const child: StandInChild = {
    path,
    sockets,
    received,
    closes,
    upgrades,
    stop: () => {
      void server.stop(true)
      rmSync(dir, { recursive: true, force: true })
    },
  }
  cleanups.push(() => child.stop())
  return child
}

interface Main {
  readonly port: number
  readonly pipe: ChildPipe
  ready: boolean
}

/** The main listener: strip, relay `/feed`, route client legs; every other path is 404. */
function mainListener(
  child: StandInChild,
  options: { facts?: ConnectionFacts; sendQueueMaxBytes?: number; machine?: boolean } = {},
): Main {
  const state = { ready: true }
  const target = (): ChildPipeTarget | undefined => (state.ready ? { unix: child.path } : undefined)
  const pipe = createChildPipe({
    name: options.machine ? 'machine' : 'sync',
    ...(options.machine ? { reportsPressure: true } : {}),
    target,
    relayHeaders: () =>
      relayFactHeaders(
        options.facts ?? { scheme: 'http', sameMachine: false, clientAddress: '203.0.113.7' },
      ),
    forwardedHeaders: CHILD_PIPE_FORWARDED_HEADERS,
    sendQueueMaxBytes: options.sendQueueMaxBytes ?? FEED_SEND_QUEUE_MAX_BYTES,
  })
  const base: NativeWebSocketHandler<{ kind: 'other' }> = {
    data: { kind: 'other' },
    perMessageDeflate: { compress: '3KB', decompress: '3KB' },
    maxPayloadLength: 16 * 1024 * 1024,
    backpressureLimit: 64 * 1024 * 1024,
    closeOnBackpressureLimit: false,
    idleTimeout: 0,
    sendPings: false,
    open() {},
    message() {},
    pong() {},
    drain() {},
    close() {},
  }
  const server = serveNative({
    port: 0,
    hostname: '127.0.0.1',
    websocket: withChildPipes(base),
    async fetch(request, srv) {
      stripRelayFactHeaders(request.headers)
      if (new URL(request.url).pathname === '/feed') {
        return await pipe.handleRequest(request, srv as NativeServer<never>)
      }
      return new Response('other', { status: 200 })
    },
  })
  cleanups.push(() => {
    pipe.closeAll({ code: 1001, reason: 'going_away' })
    void server.stop(true)
  })
  return Object.assign(state, { port: server.port as number, pipe })
}

function openClient(
  main: Main,
  headers: Record<string, string> = {},
): Promise<{ socket: WebSocket; frames: (string | ArrayBuffer)[] }> {
  const socket = new WebSocket(liveDial(`ws://127.0.0.1:${main.port}/feed?v=9&cap=sync.http.v1`), {
    headers: { cookie: 'session=a', origin: 'http://127.0.0.1', ...headers },
  } as never)
  socket.binaryType = 'arraybuffer'
  const frames: (string | ArrayBuffer)[] = []
  socket.onmessage = (event) => frames.push(event.data as string | ArrayBuffer)
  return new Promise((resolve, reject) => {
    socket.onopen = () => resolve({ socket, frames })
    socket.onerror = (event) => reject(new Error(String((event as ErrorEvent).message)))
  })
}

function closed(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    socket.onclose = (event) => resolve({ code: event.code, reason: event.reason })
  })
}

async function until(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** A raw WebSocket client: reads frame headers itself (RSV1 is the compression bit). */
function rawClient(port: number, extensions: boolean) {
  const socket = net.connect(port, '127.0.0.1')
  const frames: { rsv1: boolean; opcode: number; length: number }[] = []
  let buffer = Buffer.alloc(0)
  let upgraded = false
  const opened = new Promise<string>((resolve, reject) => {
    socket.once('error', reject)
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      if (!upgraded) {
        const end = buffer.indexOf('\r\n\r\n')
        if (end === -1) return
        const head = buffer.subarray(0, end).toString()
        buffer = buffer.subarray(end + 4)
        upgraded = true
        resolve(head)
      }
      for (;;) {
        if (buffer.length < 2) return
        const first = buffer[0] as number
        const second = buffer[1] as number
        let length = second & 0x7f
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
        frames.push({ rsv1: (first & 0x40) !== 0, opcode: first & 0x0f, length })
        buffer = buffer.subarray(offset + length)
      }
    })
  })
  socket.write(
    [
      'GET /feed?v=9&cap=sync.http.v1 HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
      'Sec-WebSocket-Version: 13',
      ...(extensions ? ['Sec-WebSocket-Extensions: permessage-deflate'] : []),
      '',
      '',
    ].join('\r\n'),
  )
  /** Send one masked text frame. */
  const send = (text: string) => {
    const payload = Buffer.from(text)
    const mask = randomBytes(4)
    const header =
      payload.length < 126
        ? Buffer.from([0x81, 0x80 | payload.length])
        : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff])
    const masked = Buffer.from(payload.map((byte, i) => byte ^ (mask[i % 4] as number)))
    socket.write(Buffer.concat([header, mask, masked]))
  }
  cleanups.push(() => {
    socket.destroy()
  })
  return { socket, frames, opened, send }
}

describe('the Sync pipe', () => {
  it('answers 503 server_not_ready while the child is not ready, and other paths normally', async () => {
    const child = standInChild()
    const main = mainListener(child)
    main.ready = false
    const refused = await fetch(`http://127.0.0.1:${main.port}/feed?v=9`, {
      headers: { upgrade: 'websocket', connection: 'upgrade' },
    })
    expect(refused.status).toBe(503)
    expect(((await refused.json()) as { error: string }).error).toBe('server_not_ready')
    expect((await fetch(`http://127.0.0.1:${main.port}/health`)).status).toBe(200)
  })

  it('forwards text and binary frames both ways, unread', async () => {
    const child = standInChild()
    const main = mainListener(child)
    const { socket, frames } = await openClient(main)
    socket.send('{"type":"hello"}')
    socket.send(new Uint8Array([1, 2, 3, 250]))
    await until(() => frames.length === 2)
    expect(frames[0]).toBe('echo:{"type":"hello"}')
    expect([...new Uint8Array(frames[1] as ArrayBuffer)]).toEqual([1, 2, 3, 250])
    expect(child.received[0]).toBe('{"type":"hello"}')
    expect(main.pipe.status().sockets).toBe(1)
  })

  it('sends the child the path, query, sign-in headers and the facts this process worked out', async () => {
    const child = standInChild()
    const main = mainListener(child, {
      facts: { scheme: 'https', sameMachine: false, clientAddress: '198.51.100.4' },
    })
    await openClient(main, {
      'podium-workspace-id': 'ws-1',
      'x-podium-member': 'member-1',
      // Forged by the client app: none of these reaches the child as sent.
      [RELAY_SAME_MACHINE_HEADER]: '1',
      [RELAY_CLIENT_ADDRESS_HEADER]: '127.0.0.1',
      'x-forwarded-for': '10.0.0.1',
      'x-unlisted': 'nope',
    })
    const seen = child.upgrades[0] as Record<string, string>
    expect(new URL(seen.url as string).pathname).toBe('/feed')
    expect(new URL(seen.url as string).search).toBe('?v=9&cap=sync.http.v1')
    expect(seen.cookie).toBe('session=a')
    expect(seen.origin).toBe('http://127.0.0.1')
    expect(seen.host).toBe(`127.0.0.1:${main.port}`)
    expect(seen['podium-workspace-id']).toBe('ws-1')
    expect(seen['x-podium-member']).toBe('member-1')
    expect(seen[RELAY_SAME_MACHINE_HEADER]).toBe('0')
    expect(seen[RELAY_SECURE_HEADER]).toBe('1')
    expect(seen[RELAY_CLIENT_ADDRESS_HEADER]).toBe('198.51.100.4')
    expect(seen['x-forwarded-for']).toBeUndefined()
    expect(seen['x-unlisted']).toBeUndefined()
  })

  it.each([
    [426, 'upgrade_required_version'],
    [403, 'forbidden'],
    [404, 'workspace_not_found'],
    [401, 'unauthorized'],
    [503, 'server_not_ready'],
  ])('answers the child refusal %i with its status and body', async (status, error) => {
    const child = standInChild()
    const main = mainListener(child)
    const answer = await fetch(`http://127.0.0.1:${main.port}/feed?v=9`, {
      headers: {
        upgrade: 'websocket',
        connection: 'upgrade',
        'sec-websocket-key': randomBytes(16).toString('base64'),
        'sec-websocket-version': '13',
        cookie: `refuse=${status}:${error}`,
      },
    })
    expect(answer.status).toBe(status)
    expect(await answer.json()).toEqual({ error })
    expect(child.upgrades).toHaveLength(0)
  })

  it('closes each leg with the code and reason of the other', async () => {
    const child = standInChild()
    const main = mainListener(child)
    const first = await openClient(main)
    const firstClosed = closed(first.socket)
    first.socket.send('close-4401')
    expect(await firstClosed).toEqual({ code: 4401, reason: 'signed_out' })

    const second = await openClient(main)
    await until(() => child.sockets.size === 1)
    second.socket.close(4000, 'bye')
    await until(() => child.closes.length === 2)
    expect(child.closes[1]).toEqual({ code: 4000, reason: 'bye' })
    await until(() => main.pipe.status().sockets === 0)
  })

  it('closes the client leg with 1012 when the child leg ends without a close frame', async () => {
    const child = standInChild()
    const main = mainListener(child)
    const { socket } = await openClient(main)
    const ended = closed(socket)
    socket.send('die')
    expect((await ended).code).toBe(1012)
  })

  it('closes every leg when the main process stops', async () => {
    const child = standInChild()
    const main = mainListener(child)
    const one = await openClient(main)
    const two = await openClient(main)
    const ends = [closed(one.socket), closed(two.socket)]
    main.pipe.closeAll({ code: 1001, reason: 'going_away' })
    expect((await Promise.all(ends)).map((end) => end.code)).toEqual([1001, 1001])
    await until(() => child.sockets.size === 0)
  })

  it('compresses a large frame on the client leg by the main listener rule, not a small one', async () => {
    const child = standInChild()
    const main = mainListener(child)
    const raw = rawClient(main.port, true)
    const head = await raw.opened
    expect(head).toMatch(/permessage-deflate/i)
    raw.send('send-10240')
    raw.send('send-500')
    await until(() => raw.frames.length === 2)
    expect(raw.frames[0]?.rsv1).toBe(true)
    expect(raw.frames[1]).toMatchObject({ rsv1: false, length: 500 })
  })

  it('ends both legs when the client app stops reading past the bound', async () => {
    const child = standInChild()
    const main = mainListener(child, { sendQueueMaxBytes: 1024 * 1024 })
    const raw = rawClient(main.port, false)
    await raw.opened
    raw.socket.pause()
    const ended = new Promise<void>((resolve) => raw.socket.once('close', () => resolve()))
    // 64 KiB a frame until the pipe gives up on the client app.
    for (let i = 0; i < 400 && child.sockets.size > 0; i++) {
      for (const socket of child.sockets) socket.sendText('y'.repeat(64 * 1024))
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    await until(() => child.sockets.size === 0, 5_000)
    raw.socket.resume()
    await ended
    expect(main.pipe.status().sockets).toBe(0)
  })

  it('holds at most the 8 MiB bound per stalled client app: five of them, memory measured', async () => {
    // ACCEPTANCE 14: the default bound, five client apps that stop reading, the child sending
    // 40 MiB to each. Unbounded, this process would hold some 200 MiB more; bounded, each leg
    // ends at 8 MiB and the growth stays near 5 x 8 MiB.
    const child = standInChild()
    const main = mainListener(child)
    const clients = Array.from({ length: 5 }, () => rawClient(main.port, false))
    for (const client of clients) {
      await client.opened
      client.socket.pause()
    }
    await until(() => child.sockets.size === 5)
    const ended = clients.map(
      (client) => new Promise<void>((resolve) => client.socket.once('close', () => resolve())),
    )
    // The server's types are Node's; the test runs under Bun, whose collector is asked directly.
    ;(globalThis as { Bun?: { gc(force: boolean): void } }).Bun?.gc(true)
    const before = process.memoryUsage().rss
    let peak = before
    const frame = 'y'.repeat(64 * 1024)
    for (let i = 0; i < 640 && child.sockets.size > 0; i++) {
      for (const socket of child.sockets) socket.sendText(frame)
      peak = Math.max(peak, process.memoryUsage().rss)
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    await until(() => child.sockets.size === 0, 10_000)
    peak = Math.max(peak, process.memoryUsage().rss)
    for (const client of clients) client.socket.resume()
    await Promise.all(ended)
    expect(main.pipe.status().sockets).toBe(0)
    const growthMiB = (peak - before) / (1024 * 1024)
    console.log(
      `[POD-7767 acceptance 14] five stalled client apps: peak RSS growth ${growthMiB.toFixed(1)} MiB`,
    )
    // 5 x 8 MiB waiting, plus copies on their way, garbage not yet collected and allocator
    // slack (measured 95 and 112 MiB on an agent VM, beside other tests in one worker).
    // Unbounded, the 5 x 40 MiB sent would all wait, on top of the same slack: the bar sits
    // well under that, so only a lost bound fails it.
    expect(growthMiB).toBeLessThan(160)
  }, 30_000)
})

/** The pressure reports a stand-in child received, as numbers, in order. */
function pressureReports(child: StandInChild): number[] {
  return child.received
    .filter((frame): frame is string => typeof frame === 'string')
    .filter((frame) => frame.startsWith(PIPE_PRESSURE_PREFIX))
    .map((frame) => Number(frame.slice(PIPE_PRESSURE_PREFIX.length)))
}

describe("the machine pipe: the client leg's pressure carried to the child (POD-8168 B2)", () => {
  it('reports the bytes waiting for a client app that stopped reading, in steps, and zero once it drained', async () => {
    const child = standInChild()
    // Above the kernel's socket buffers, which take the first megabytes before Bun buffers any.
    const main = mainListener(child, { machine: true, sendQueueMaxBytes: 256 * 1024 * 1024 })
    const raw = rawClient(main.port, false)
    await raw.opened
    await until(() => child.sockets.size === 1)
    raw.socket.pause()
    const frame = 'p'.repeat(64 * 1024)
    for (let i = 0; i < 1600 && pressureReports(child).every((n) => n < 1024 * 1024); i++) {
      for (const socket of child.sockets) socket.sendText(frame)
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    const rising = pressureReports(child)
    expect(rising.length).toBeGreaterThan(0)
    expect(Math.max(...rising)).toBeGreaterThanOrEqual(PRESSURE_REPORT_STEP_BYTES)
    // A report only when the waiting bytes moved by a step: never one per frame.
    for (let i = 1; i < rising.length; i++) {
      expect(Math.abs((rising[i] as number) - (rising[i - 1] as number))).toBeGreaterThanOrEqual(
        PRESSURE_REPORT_STEP_BYTES,
      )
    }
    raw.socket.resume()
    await until(() => pressureReports(child).at(-1) === 0, 5_000)
    // The leg stayed open: pressure is reported, not punished, below the bound.
    expect(main.pipe.status().sockets).toBe(1)
  })

  it("drops a client app's frame that carries the pressure prefix: only this process says it", async () => {
    const child = standInChild()
    const main = mainListener(child, { machine: true })
    const { socket } = await openClient(main)
    await until(() => child.sockets.size === 1)
    socket.send(`${PIPE_PRESSURE_PREFIX}99999999`)
    socket.send('after')
    await until(() => child.received.includes('after'))
    expect(child.received).not.toContain(`${PIPE_PRESSURE_PREFIX}99999999`)
  })

  it('the Sync pipe reports nothing', async () => {
    const child = standInChild()
    const main = mainListener(child)
    const raw = rawClient(main.port, false)
    await raw.opened
    await until(() => child.sockets.size === 1)
    raw.socket.pause()
    for (let i = 0; i < 16; i++) {
      for (const socket of child.sockets) socket.sendText('q'.repeat(64 * 1024))
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    raw.socket.resume()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(pressureReports(child)).toEqual([])
  })
})
