import { encode, type ServerMessage } from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FEED_DELTA_RESYNC_QUEUE_DEPTH, FeedSocket } from './feed-socket'
import type { WebSocketLike } from './socket-hub'

class FakeSocket implements WebSocketLike {
  sent: string[] = []
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  closed = false
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.closed = true
    this.onclose?.({})
  }
  open(): void {
    this.onopen?.({})
  }
  deliver(raw: string): void {
    this.onmessage?.({ data: raw })
  }
  recv(msg: ServerMessage): void {
    this.onmessage?.({ data: encode(msg) })
  }
  parsed(): Array<Record<string, unknown>> {
    return this.sent.map((frame) => JSON.parse(frame) as Record<string, unknown>)
  }
}

const rawBootstrap = (
  last: boolean,
  changes: ReadonlyArray<Record<string, unknown>> = [],
): string =>
  JSON.stringify({
    type: 'feedDelta',
    feedId: 'feed-1',
    epoch: 'e1',
    fromSeq: 0,
    seq: changes.length === 0 ? 0 : 2,
    minAvailableSeq: 0,
    changes,
  })

const rawDelta = (seq: number): string =>
  JSON.stringify({
    type: 'feedDelta',
    feedId: 'feed-1',
    epoch: 'e1',
    fromSeq: seq - 1,
    seq,
    minAvailableSeq: 0,
    changes: [],
  })

const bootstrapRow = (entityId: string): Record<string, unknown> => ({
  seq: entityId === 'first' ? 1 : 2,
  entity: 'userReadPosition',
  entityId,
  op: 'upsert',
  value: { userId: 'user:sole' },
})

/**
 * A real macrotask turn taken through the test's own channel, so it still turns
 * with every timer frozen — which is the whole condition under test.
 */
function macrotaskTurn(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      channel.port1.close()
      channel.port2.close()
      resolve()
    }
    channel.port2.postMessage(0)
  })
}

async function macrotaskTurns(count: number): Promise<void> {
  for (let i = 0; i < count + 1; i += 1) await macrotaskTurn()
}

afterEach(() => {
  vi.useRealTimers()
})

describe('FeedSocket ingress drain', () => {
  it('drains feed frames with every timer frozen, as a hidden tab clamps them', async () => {
    vi.useFakeTimers()
    const sock = new FakeSocket()
    const frames: unknown[] = []
    const hub = new FeedSocket({
      url: 'ws://x',
      makeSocket: () => sock,
      sink: {
        kindTokens: () => {},
        helloFields: () => null,
        connected: () => {},
        disconnected: () => {},
        frame: (frame) => frames.push(frame),
      },
    })
    hub.connect()
    sock.open()

    sock.deliver(rawBootstrap(false, [bootstrapRow('first')]))
    sock.deliver(rawBootstrap(true, [bootstrapRow('last')]))
    expect(frames).toHaveLength(0)

    await macrotaskTurns(2)

    expect(frames).toMatchObject([
      { type: 'feedDelta', changes: [{ entityId: 'first' }] },
      { type: 'feedDelta', changes: [{ entityId: 'last' }] },
    ])
    expect(hub.feedBudget()).toMatchObject({ tasks: 2, yieldedTasks: 2 })
    hub.dispose()
  })

  it('re-arms its owned feed scheduler after a StrictMode dispose and remount', async () => {
    vi.useFakeTimers()
    const sockets: FakeSocket[] = []
    const frames: unknown[] = []
    const hub = new FeedSocket({
      url: 'ws://x',
      makeSocket: () => {
        const socket = new FakeSocket()
        sockets.push(socket)
        return socket
      },
      sink: {
        kindTokens: () => {},
        helloFields: () => null,
        connected: () => {},
        disconnected: () => {},
        frame: (frame) => frames.push(frame),
      },
    })

    hub.connect()
    sockets[0]?.open()
    sockets[0]?.deliver(rawBootstrap(true))
    hub.dispose()
    expect(frames).toEqual([])

    hub.connect()
    sockets[1]?.open()
    sockets[1]?.deliver(
      JSON.stringify({ type: 'welcome', kindTokens: {}, clientId: 'replacement' }),
    )
    sockets[1]?.deliver(rawBootstrap(true))
    await macrotaskTurns(2)

    expect(hub.connected).toBe(true)
    expect(frames).toEqual([expect.objectContaining({ type: 'feedDelta', changes: [] })])
    expect(hub.feedBudget()).toMatchObject({ tasks: 1, yieldedTasks: 1 })
    hub.dispose()
  })

  it('requests HTTP recovery for a runaway backlog without closing or losing the resume cursor', () => {
    const sock = new FakeSocket()
    const recovery = vi.fn()
    const hub = new FeedSocket({
      url: 'ws://x',
      makeSocket: () => sock,
      scheduleFeedTask: () => {},
      sink: {
        syncHttp: true,
        requestRebootstrap: recovery,
        kindTokens: () => {},
        helloFields: () => ({ feedCursor: { feedId: 'feed-1', epoch: 'e1', seq: 7 } }),
        connected() {},
        disconnected() {},
        frame() {},
      },
    })
    hub.connect()
    sock.open()
    sock.deliver(JSON.stringify({ type: 'welcome', kindTokens: {}, clientId: 'feed-client' }))
    for (let seq = 1; seq <= FEED_DELTA_RESYNC_QUEUE_DEPTH + 1; seq++) sock.deliver(rawDelta(seq))
    expect(recovery).toHaveBeenCalledOnce()
    expect(recovery).toHaveBeenCalledWith('backlog-bound')
    expect(sock.closed).toBe(false)
    expect(hub.connected).toBe(true)
    expect(sock.parsed().find((frame) => frame.type === 'hello')).toMatchObject({
      feedCursor: { feedId: 'feed-1', epoch: 'e1', seq: 7 },
    })
    expect(hub.feedBudget().backlogResyncs).toBe(1)
    hub.dispose()
  })

  it('yields one feed frame per task and reports feed budgets', () => {
    const sock = new FakeSocket()
    const tasks: Array<() => void> = []
    const frames: unknown[] = []
    const timings: unknown[] = []
    const hub = new FeedSocket({
      url: 'ws://x',
      makeSocket: () => sock,
      sink: {
        kindTokens: () => {},
        helloFields: () => null,
        connected: () => {},
        disconnected: () => {},
        frame: (frame) => frames.push(frame),
      },
      scheduleFeedTask: (task) => tasks.push(task),
      onFeedTask: (timing) => timings.push(timing),
    })
    hub.connect()
    sock.open()

    const rawBootstrap = (last: boolean) =>
      JSON.stringify({
        type: 'feedDelta',
        feedId: 'feed-1',
        epoch: 'e1',
        fromSeq: 0,
        seq: 0,
        minAvailableSeq: 0,
        changes: [],
      })
    sock.onmessage?.({ data: rawBootstrap(false) })
    sock.onmessage?.({ data: rawBootstrap(true) })

    expect(frames).toHaveLength(0)
    expect(tasks).toHaveLength(1)
    tasks.shift()?.()

    expect(frames).toHaveLength(1)
    expect(tasks).toHaveLength(1)
    tasks.shift()?.()
    expect(frames).toHaveLength(2)
    expect(timings).toEqual([
      expect.objectContaining({
        kind: 'feedDelta',
        yielded: true,
        overTaskBudget: false,
        overInteractabilityBudget: false,
      }),
      expect.objectContaining({ kind: 'feedDelta', yielded: true }),
    ])
    expect(hub.feedBudget()).toMatchObject({ tasks: 2, yieldedTasks: 2, maxQueueDepth: 2 })
    hub.dispose()
  })

  it('discards yielded feed frames when their socket closes', () => {
    const sock = new FakeSocket()
    const tasks: Array<() => void> = []
    const frames: unknown[] = []
    const hub = new FeedSocket({
      url: 'ws://x',
      makeSocket: () => sock,
      sink: {
        kindTokens: () => {},
        helloFields: () => null,
        connected: () => {},
        disconnected: () => {},
        frame: (frame) => frames.push(frame),
      },
      scheduleFeedTask: (task) => tasks.push(task),
    })
    hub.connect()
    sock.open()
    sock.recv({
      type: 'feedDelta',
      feedId: 'old-feed',
      epoch: 'old-epoch',
      fromSeq: 0,
      seq: 0,
      minAvailableSeq: 0,
      changes: [],
    })

    expect(tasks).toHaveLength(1)
    sock.close()
    tasks.shift()?.()

    expect(frames).toEqual([])
    expect(hub.feedBudget().tasks).toBe(0)
    hub.dispose()
  })

  it('recovers an HTTP delta backlog without a socket cycle', () => {
    const sock = new FakeSocket()
    const close = vi.spyOn(sock, 'close')
    const fresh = vi.fn()
    const hub = new FeedSocket({
      url: 'ws://x',
      makeSocket: () => sock,
      scheduleFeedTask: () => {},
      sink: {
        syncHttp: true,
        requestRebootstrap: fresh,
        kindTokens: () => {},
        helloFields: () => null,
        connected() {},
        disconnected() {},
        frame() {},
      },
    })
    hub.connect()
    sock.open()
    for (let seq = 1; seq <= FEED_DELTA_RESYNC_QUEUE_DEPTH + 1; seq++) {
      sock.recv({
        type: 'feedDelta',
        feedId: 'f',
        epoch: 'e',
        fromSeq: seq - 1,
        seq,
        minAvailableSeq: 0,
        changes: [],
      })
    }
    expect(fresh).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
    expect(hub.feedBudget().backlogResyncs).toBe(1)
    hub.dispose()
  })

  it('trades a runaway delta backlog for a snapshot resync instead of replaying it', () => {
    // The terminal shape this bounds: deltas arrive faster than one-per-macrotask
    // replay can drain them, the queue only grows, and the main thread never
    // catches up. Past the bound the queue is dropped and HTTP recovery
    // replaces the whole backlog with ONE install; the socket stays.
    const sock = new FakeSocket()
    const tasks: Array<() => void> = []
    const frames: unknown[] = []
    let disconnects = 0
    const rebootstrap = vi.fn()
    const hub = new FeedSocket({
      url: 'ws://x',
      makeSocket: () => sock,
      sink: {
        requestRebootstrap: rebootstrap,
        // No position to present: these cases are about the backlog bound, and a
        // cold hello is the honest answer for a hub that has installed nothing.
        kindTokens: () => {},
        helloFields: () => null,
        connected: () => {},
        disconnected: () => {
          disconnects += 1
        },
        frame: (frame) => frames.push(frame),
      },
      scheduleFeedTask: (task) => tasks.push(task),
    })
    hub.connect()
    sock.open()

    const rawDelta = (seq: number) =>
      JSON.stringify({
        type: 'feedDelta',
        feedId: 'f1',
        epoch: 'e1',
        fromSeq: seq - 1,
        seq,
        minAvailableSeq: 0,
        changes: [],
      })
    for (let seq = 1; seq <= FEED_DELTA_RESYNC_QUEUE_DEPTH + 1; seq += 1) {
      sock.onmessage?.({ data: rawDelta(seq) })
    }

    // The backlog was dropped, not replayed: whatever was scheduled before the
    // bound tripped delivers nothing.
    while (tasks.length > 0) tasks.shift()?.()
    expect(frames).toEqual([])
    expect(hub.feedBudget().backlogResyncs).toBe(1)
    // The socket stays: recovery is the replica's HTTP snapshot.
    expect(disconnects).toBe(0)
    expect(rebootstrap).toHaveBeenCalledOnce()
    hub.dispose()
  })
})
