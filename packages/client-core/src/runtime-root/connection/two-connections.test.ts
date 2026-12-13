// @vitest-environment happy-dom
/**
 * THE CLIENT APP'S TWO SOCKETS (POD-7768): the request socket (`/client`, the
 * hub) and the feed socket (`/feed`), built by the connection service, over
 * fake sockets. Each case drives one of the ways the two must move together or
 * apart: start, a drop of one, the reconnect triggers, a move, refusals and a
 * sign-in the server ended.
 */
import { asSessionId } from '@podium/model'
import {
  CLIENT_WIRE_VERSION,
  encode,
  type ServerMessage,
  SIGN_IN_ENDED_CLOSE,
  WORKSPACE_CONNECTION_LIMIT_CLOSE,
  WORKSPACE_HELD_ELSEWHERE_CLOSE,
  WORKSPACE_MOVED_CLOSE,
  WORKSPACE_RATE_LIMITED_CLOSE,
  WORKSPACE_RATE_LIMITED_RETRY_MS,
} from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PodiumClientApi } from '../../api'
import { LiveFrameQueue, type LiveFrameScheduler } from '../../live/frame-queue'
import { LiveStore } from '../../live/live-store'
import { createNativeConnectivity } from '../../live-connection/connectivity'
import { observeLiveConnection } from '../../live-connection/observe'
import { watchSignIn } from '../../live-connection/sign-in-watch'
import { workspaceCloseOf } from '../../live-connection/workspace-close'
import type { Replica } from '../../replica/kernel/facade'
import type { FeedServerFrame, FeedSinkPort, WebSocketLike } from '../../socket-transport'
import { ConnectionService, connectionStateOf, FEED_DOWN_NOTICE_MS } from './connection-service'
import type { VisibilitySource } from './visibility'

class ManualFrames implements LiveFrameScheduler {
  private pending: (() => void)[] = []
  enqueue(work: () => void): void {
    this.pending.push(work)
  }
  flush(): void {
    const batch = this.pending
    this.pending = []
    for (const work of batch) work()
  }
  dispose(): void {
    this.pending = []
  }
}

class FakeSocket implements WebSocketLike {
  readonly url: URL
  sent: string[] = []
  closed = false
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  constructor(url: string) {
    this.url = new URL(url)
  }
  get path(): string {
    return this.url.pathname
  }
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.closed = true
  }
  open(): void {
    this.onopen?.({})
  }
  recv(msg: ServerMessage | Record<string, unknown>): void {
    this.onmessage?.({ data: encode(msg as ServerMessage) })
  }
  welcome(): void {
    this.recv({ type: 'welcome', kindTokens: {}, clientId: `${this.path}-id` })
  }
  /** The server (or the network) ended this socket. */
  closedBy(code: number, reason = ''): void {
    this.closed = true
    this.onclose?.({ code, reason, wasClean: code !== 1006 })
  }
  frames(): Array<Record<string, unknown>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>)
  }
  hello(): Record<string, unknown> | undefined {
    return this.frames().find((frame) => frame.type === 'hello')
  }
  pings(): number {
    return this.frames().filter((frame) => frame.type === 'ping').length
  }
}

const CURSOR = { feedCursor: { feedId: 'feed-1', epoch: 'e1', seq: 7 } }

function sink() {
  let accessMoved: (() => void) | undefined
  const frames: FeedServerFrame[] = []
  const port = {
    syncHttp: true,
    kindTokens: vi.fn(),
    helloFields: vi.fn(() => CURSOR),
    connected: vi.fn(),
    disconnected: vi.fn(),
    frame: vi.fn((frame: FeedServerFrame) => {
      frames.push(frame)
    }),
    requestRebootstrap: vi.fn(),
    onAccessMoved: (listener: () => void) => {
      accessMoved = listener
    },
  } satisfies FeedSinkPort
  return { port, frames, accessMoved: () => accessMoved?.() }
}

function visibilityOf(initial: boolean): VisibilitySource & { set(visible: boolean): void } {
  let visible = initial
  const listeners = new Set<() => void>()
  return {
    isVisible: () => visible,
    subscribe: (onChange) => {
      listeners.add(onChange)
      return () => listeners.delete(onChange)
    },
    set: (next) => {
      visible = next
      for (const cb of [...listeners]) cb()
    },
  }
}

const delta = (seq: number) => ({
  type: 'feedDelta',
  feedId: 'feed-1',
  epoch: 'e1',
  fromSeq: seq - 1,
  seq,
  minAvailableSeq: 0,
  changes: [],
})

/** A real macrotask turn: the feed socket's default scheduler is a MessageChannel. */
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

const services: ConnectionService[] = []

function setup(options: { heartbeatIntervalMs?: number; url?: string } = {}) {
  const sockets: FakeSocket[] = []
  const feed = sink()
  const scheduler = new ManualFrames()
  const live = new LiveStore({ now: () => Date.now() })
  const visibility = visibilityOf(true)
  const connection = new ConnectionService({
    wsClientUrl: options.url ?? 'wss://one.test/client?v=5&workspace=blue',
    api: {} as PodiumClientApi,
    replica: {} as Replica,
    live,
    frames: new LiveFrameQueue(scheduler),
    onFatalError: () => {},
    formatError: (_e, f) => f,
    networkEnabled: true,
    visibility,
    feed: feed.port,
    makeSocket: (url) => {
      const socket = new FakeSocket(url)
      sockets.push(socket)
      return socket
    },
    ...(options.heartbeatIntervalMs !== undefined
      ? { heartbeatIntervalMs: options.heartbeatIntervalMs }
      : {}),
  })
  services.push(connection)
  const newest = (path: '/client' | '/feed') => {
    const socket = sockets.filter((s) => s.path === path).at(-1)
    if (!socket) throw new Error(`no ${path} socket`)
    return socket
  }
  const count = (path: '/client' | '/feed') => sockets.filter((s) => s.path === path).length
  /** Start the service and bring both sockets to `welcome`. */
  const up = () => {
    connection.start()
    vi.advanceTimersByTime(0)
    for (const path of ['/client', '/feed'] as const) {
      newest(path).open()
      newest(path).welcome()
    }
    scheduler.flush()
  }
  const state = () => {
    scheduler.flush()
    return live.connection.state
  }
  return { sockets, feed, connection, live, visibility, newest, count, up, state }
}

afterEach(() => {
  for (const service of services.splice(0)) service.dispose()
  vi.useRealTimers()
})

describe('workspace close decisions on both live sockets', () => {
  it.each([
    '/client',
    '/feed',
  ] as const)('keeps a %s limit visible while the other socket moves', (limited) => {
    vi.useFakeTimers()
    const h = setup()
    h.up()
    h.newest(limited).closedBy(WORKSPACE_CONNECTION_LIMIT_CLOSE.code)
    h.newest(limited === '/client' ? '/feed' : '/client').closedBy(WORKSPACE_MOVED_CLOSE.code)
    expect(h.state()).toBe('offline')
    expect(h.live.connection.reason).toBe('connection-limit')
  })

  for (const path of ['/client', '/feed'] as const) {
    it.each([
      [4451, 'suspended'],
      [4410, 'deleted'],
    ] as const)(`${path} reports %s without expiring the sign-in or redialling on wake`, (code, kind) => {
      vi.useFakeTimers()
      const h = setup({ heartbeatIntervalMs: 120_000 })
      h.up()
      const onWorkspaceClosed = vi.fn()
      const onSignedOut = vi.fn()
      const check = vi.fn().mockResolvedValue({ kind: 'unreachable' })
      const stop = watchSignIn(h.connection.hub, { check, onSignedOut, onWorkspaceClosed })
      h.newest(path).closedBy(code)
      expect(onWorkspaceClosed).toHaveBeenCalledWith(kind)
      expect(check).not.toHaveBeenCalled()
      h.connection.hub.connectNow()
      vi.advanceTimersByTime(59_999)
      expect(h.count(path)).toBe(1)
      vi.advanceTimersByTime(1)
      expect(h.count(path)).toBe(code === 4451 ? 2 : 1)
      expect(onSignedOut).not.toHaveBeenCalled()
      stop()
    })

    for (const cold of [true, false]) {
      it.each([
        WORKSPACE_MOVED_CLOSE,
        WORKSPACE_HELD_ELSEWHERE_CLOSE,
      ])(`${path} redials $code within 500 ms without sign-out or a refused-version probe (cold=${cold})`, (close) => {
        vi.useFakeTimers()
        const h = setup()
        if (cold) {
          h.connection.start()
          vi.advanceTimersByTime(0)
        } else h.up()
        // Grow the ordinary backoff before the move: it must still redial promptly.
        for (let i = 0; i < 4; i++) {
          h.newest(path).closedBy(1006)
          vi.advanceTimersByTime(10_000)
        }
        const other = path === '/client' ? '/feed' : '/client'
        h.newest(other).open()
        h.newest(other).welcome()
        const before = h.count(path)
        const check = vi.fn(),
          signedOut = vi.fn(),
          refused = vi.fn(),
          disconnected = vi.fn()
        const stopAuth = watchSignIn(h.connection.hub, { check, onSignedOut: signedOut })
        const stopObserve = observeLiveConnection(h.connection.hub, {
          onReconnectRefused: refused,
          onDisconnected: disconnected,
        })
        h.newest(path).closedBy(close.code, close.reason)
        expect(h.state()).toBe('connecting')
        expect(h.live.connection.reason).toBe('redial-now')
        expect(check).not.toHaveBeenCalled()
        expect(signedOut).not.toHaveBeenCalled()
        expect(refused).not.toHaveBeenCalled()
        expect(disconnected).not.toHaveBeenCalled()
        vi.advanceTimersByTime(500)
        expect(h.count(path)).toBe(before + 1)
        for (const socketPath of ['/client', '/feed'] as const) {
          h.newest(socketPath).open()
          h.newest(socketPath).welcome()
        }
        expect(h.state()).toBe('online')
        expect(h.live.connection.reason).toBeUndefined()
        stopAuth()
        stopObserve()
      })

      it(`${path} redials 5 s after a rate-limit close 4431, as reconnecting, with no sign-in check or error (cold=${cold})`, () => {
        vi.useFakeTimers()
        const h = setup()
        if (cold) {
          h.connection.start()
          vi.advanceTimersByTime(0)
        } else h.up()
        const before = h.count(path)
        const check = vi.fn(),
          signedOut = vi.fn(),
          refused = vi.fn(),
          disconnected = vi.fn()
        const stopAuth = watchSignIn(h.connection.hub, { check, onSignedOut: signedOut })
        const stopObserve = observeLiveConnection(h.connection.hub, {
          onReconnectRefused: refused,
          onDisconnected: disconnected,
        })
        h.newest(path).closedBy(
          WORKSPACE_RATE_LIMITED_CLOSE.code,
          WORKSPACE_RATE_LIMITED_CLOSE.reason,
        )
        expect(h.state()).toBe('connecting')
        expect(h.live.connection.reason).toBe('rate-limited')
        expect(check).not.toHaveBeenCalled()
        expect(signedOut).not.toHaveBeenCalled()
        expect(refused).not.toHaveBeenCalled()
        expect(disconnected).not.toHaveBeenCalled()
        stopAuth()
        stopObserve()
        // A wake does not overtake the wait the close asked for.
        h.connection.hub.wake()
        vi.advanceTimersByTime(WORKSPACE_RATE_LIMITED_RETRY_MS - 1)
        expect(h.count(path)).toBe(before)
        vi.advanceTimersByTime(1)
        expect(h.count(path)).toBe(before + 1)
        h.newest(path).open()
        h.newest(path).welcome()
        h.state()
        expect(h.live.connection.reason).toBeUndefined()
      })

      it(`${path} reports 4429 and holds all wake retries for 30 seconds (cold=${cold})`, () => {
        vi.useFakeTimers()
        const h = setup()
        if (cold) {
          h.connection.start()
          vi.advanceTimersByTime(0)
        } else h.up()
        const before = h.count(path)
        h.newest(path).closedBy(WORKSPACE_CONNECTION_LIMIT_CLOSE.code)
        expect(h.state()).toBe('offline')
        expect(h.live.connection.reason).toBe('connection-limit')
        h.connection.hub.connectNow()
        h.connection.hub.wake()
        h.connection.hub.connect()
        vi.advanceTimersByTime(29_999)
        expect(h.count(path)).toBe(before)
        vi.advanceTimersByTime(1)
        expect(h.count(path)).toBe(before + 1)
        h.newest(path).open()
        h.newest(path).welcome()
        h.state()
        expect(h.live.connection.reason).toBeUndefined()
      })
    }
  }

  it.each([4401, 4403, 4430, 4999])('leaves close %s on its existing retry policy', (code) => {
    vi.useFakeTimers()
    const h = setup()
    h.up()
    const check = vi.fn(async () => ({ kind: 'unreachable' as const, cause: 'offline' }))
    const stop = watchSignIn(h.connection.hub, { check, onSignedOut: vi.fn() })
    const cause = { cause: 'close-event' as const, code, reason: '', wasClean: true }
    expect(workspaceCloseOf(cause)).toBeUndefined()
    h.newest('/client').closedBy(code)
    expect(h.state()).toBe('offline')
    expect(h.live.connection.reason).toBeUndefined()
    expect(check).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(500)
    expect(h.count('/client')).toBe(2)
    stop()
  })
})

describe('two sockets per signed-in client app (POD-7768)', () => {
  it('opens /client without a feed position and /feed with it, both on one query', () => {
    vi.useFakeTimers()
    const { sockets, newest, up, state, connection } = setup()
    up()
    expect(sockets.map((s) => s.path).sort()).toEqual(['/client', '/feed'])
    for (const socket of sockets) {
      expect(socket.url.searchParams.get('workspace')).toBe('blue')
      expect(socket.url.searchParams.getAll('cap')).toEqual(['sync.http.v1'])
    }
    expect(newest('/client').hello()).not.toHaveProperty('feedCursor')
    expect(newest('/client').hello()).toMatchObject({ wireVersion: CLIENT_WIRE_VERSION })
    expect(newest('/feed').hello()).toMatchObject({
      ...CURSOR,
      wireVersion: CLIENT_WIRE_VERSION,
      caps: ['sync.http.v1'],
    })
    expect(connection.feedSocket?.connected).toBe(true)
    expect(state()).toBe('online')
  })

  it('is connecting until both sockets are welcomed', () => {
    vi.useFakeTimers()
    const { connection, newest, state } = setup()
    connection.start()
    vi.advanceTimersByTime(0)
    newest('/client').open()
    newest('/client').welcome()
    expect(state()).toBe('connecting')
    newest('/feed').open()
    newest('/feed').welcome()
    expect(state()).toBe('online')
  })

  it('pings on both sockets at the phone cadence', () => {
    vi.useFakeTimers()
    const { newest, up } = setup({ heartbeatIntervalMs: 10_000 })
    up()
    const before = { client: newest('/client').pings(), feed: newest('/feed').pings() }
    vi.advanceTimersByTime(9_999)
    for (const path of ['/client', '/feed'] as const) newest(path).recv({ type: 'pong' })
    expect(newest('/client').pings()).toBe(before.client)
    expect(newest('/feed').pings()).toBe(before.feed)
    vi.advanceTimersByTime(1)
    expect(newest('/client').pings()).toBe(before.client + 1)
    expect(newest('/feed').pings()).toBe(before.feed + 1)
  })

  it('applies saved data from /feed only, never from /client', async () => {
    vi.useFakeTimers()
    const { feed, newest, up } = setup()
    up()
    newest('/client').recv(delta(8))
    newest('/feed').recv(delta(8))
    await macrotaskTurn()
    await macrotaskTurn()
    expect(feed.port.frame).toHaveBeenCalledOnce()
    expect(feed.frames).toEqual([expect.objectContaining({ type: 'feedDelta', seq: 8 })])
  })

  it('a dropped feed socket: terminals keep streaming, the state says so after the notice, the replica resumes', () => {
    vi.useFakeTimers()
    const { connection, feed, newest, count, up, state } = setup()
    up()
    const output: Uint8Array[] = []
    connection.hub.attach(asSessionId('s1'), { onFrame: (bytes) => output.push(bytes) })
    newest('/client').recv({
      type: 'attached',
      sessionId: asSessionId('s1'),
      controllerId: '/client-id',
      geometry: { cols: 80, rows: 24 },
      epoch: 0,
    })

    newest('/feed').closedBy(1012)
    expect(feed.port.disconnected).toHaveBeenCalled()
    expect(state()).toBe('online')
    newest('/client').recv({
      type: 'outputFrame',
      sessionId: asSessionId('s1'),
      seq: 0,
      epoch: 0,
      data: btoa('still here'),
    })
    expect(new TextDecoder().decode(output.at(-1))).toBe('still here')

    // The redial is not answered (a Sync process still restarting).
    vi.advanceTimersByTime(FEED_DOWN_NOTICE_MS)
    expect(count('/feed')).toBe(2)
    expect(state()).toBe('connecting')
    expect(count('/client')).toBe(1)

    newest('/feed').open()
    expect(newest('/feed').hello()).toMatchObject(CURSOR)
    newest('/feed').welcome()
    // The feed no longer decides: the state is the request socket's own (degraded here,
    // its fake server having left three seconds of pings unanswered).
    expect(state()).not.toBe('connecting')
    expect(state()).toBe(
      connectionStateOf(connection.hub.connectionHealth(), connection.hub.connected),
    )
  })

  it('a dropped request socket: saved data keeps arriving, attaches come back', async () => {
    vi.useFakeTimers()
    const { connection, feed, newest, count, up } = setup()
    up()
    connection.hub.attach(asSessionId('s1'))
    newest('/client').closedBy(1006)
    newest('/feed').recv(delta(8))
    await macrotaskTurn()
    await macrotaskTurn()
    expect(feed.frames).toHaveLength(1)
    expect(newest('/feed').closed).toBe(false)
    expect(count('/feed')).toBe(1)
    vi.advanceTimersByTime(1_000)
    expect(count('/client')).toBe(2)
    newest('/client').open()
    expect(newest('/client').frames()).toContainEqual({ type: 'attach', sessionId: 's1' })
  })

  it('shown again: both sockets dial at once', () => {
    vi.useFakeTimers()
    const { visibility, newest, count, up } = setup()
    up()
    newest('/client').closedBy(1006)
    newest('/feed').closedBy(1006)
    visibility.set(false)
    visibility.set(true)
    expect(count('/client')).toBe(2)
    expect(count('/feed')).toBe(2)
  })

  it('network back: both sockets dial at once', () => {
    vi.useFakeTimers()
    const { newest, count, up } = setup()
    up()
    newest('/client').closedBy(1006)
    newest('/feed').closedBy(1006)
    window.dispatchEvent(new Event('online'))
    expect(count('/client')).toBe(2)
    expect(count('/feed')).toBe(2)
  })

  it('a page shown after hiding wakes both sockets', () => {
    vi.useFakeTimers()
    const { connection, count, up } = setup()
    up()
    let hidden = () => {}
    let shown = () => {}
    const stop = observeLiveConnection(connection.hub, {
      wakeSource: {
        subscribe: (hide, show) => {
          hidden = hide
          shown = show
          return () => {}
        },
      },
    })
    hidden()
    shown()
    expect(count('/client')).toBe(2)
    expect(count('/feed')).toBe(2)
    stop()
  })

  it('the phone backgrounded and foregrounded: both sockets suspend and come back', () => {
    vi.useFakeTimers()
    const { connection, newest, count, up } = setup({ heartbeatIntervalMs: 10_000 })
    up()
    let change: (state: 'active' | 'background') => void = () => {}
    const connectivity = createNativeConnectivity({
      appState: {
        currentState: 'active',
        addEventListener: (_type, handler) => {
          change = handler
          return { remove: () => {} }
        },
      },
      netInfo: { addEventListener: () => () => {} },
    })
    connectivity.attachHub(connection.hub)
    change('background')
    expect(newest('/client').closed).toBe(true)
    expect(newest('/feed').closed).toBe(true)
    vi.advanceTimersByTime(30_000)
    expect(count('/client')).toBe(1)
    expect(count('/feed')).toBe(1)
    change('active')
    expect(count('/client')).toBe(2)
    expect(count('/feed')).toBe(2)
    connectivity.dispose()
  })

  it('retarget moves both sockets to the new origin', () => {
    vi.useFakeTimers()
    const { connection, newest, up } = setup()
    up()
    connection.hub.retarget('https://two.test')
    expect(newest('/client').url.host).toBe('two.test')
    expect(newest('/feed').url.host).toBe('two.test')
    expect(newest('/feed').url.searchParams.get('workspace')).toBe('blue')
    expect(connection.feedSocket?.url).toContain('wss://two.test/feed')
  })

  it('refusals of both sockets ask the version question once per backoff step', () => {
    vi.useFakeTimers()
    const { connection, newest, up } = setup()
    up()
    const refused = vi.fn()
    const stop = observeLiveConnection(connection.hub, { onReconnectRefused: refused })
    newest('/client').closedBy(1006)
    newest('/feed').closedBy(1006)
    expect(refused).not.toHaveBeenCalled()
    for (let step = 1; step <= 4; step++) {
      vi.advanceTimersByTime(10_000)
      // A server on a newer wire: both upgrades refused (426, seen as a failed dial).
      newest('/client').closedBy(1006)
      newest('/feed').closedBy(1006)
      expect(refused).toHaveBeenCalledTimes(step)
      expect(refused).toHaveBeenLastCalledWith(step)
    }
    stop()
  })

  it('a feed socket refused on its own still asks', () => {
    vi.useFakeTimers()
    const { connection, newest, up } = setup()
    up()
    const refused = vi.fn()
    const stop = observeLiveConnection(connection.hub, { onReconnectRefused: refused })
    newest('/feed').closedBy(1006)
    vi.advanceTimersByTime(10_000)
    newest('/feed').closedBy(1006)
    expect(refused).toHaveBeenCalledExactlyOnceWith(1)
    stop()
  })

  it('a sign-in only the feed socket hears end stops both sockets for good', async () => {
    vi.useFakeTimers()
    const { connection, newest, count, up } = setup()
    up()
    const signedOut = vi.fn(() => connection.dispose())
    const stop = watchSignIn(connection.hub, {
      check: async () =>
        ({
          kind: 'expired',
          status: { needsAuth: true, authed: false, denied: 'not_workspace_member' },
        }) as never,
      memberId: 'bob',
      onSignedOut: signedOut,
    })
    newest('/feed').closedBy(SIGN_IN_ENDED_CLOSE.accessEnded.code, 'access_ended')
    await vi.advanceTimersByTimeAsync(0)
    expect(signedOut).toHaveBeenCalledExactlyOnceWith('access-ended')
    expect(newest('/client').closed).toBe(true)
    const dialled = { client: count('/client'), feed: count('/feed') }
    vi.advanceTimersByTime(60_000)
    expect({ client: count('/client'), feed: count('/feed') }).toEqual(dialled)
    stop()
  })

  it('an access move the feed reports makes the request socket ask its topics again', () => {
    vi.useFakeTimers()
    const { connection, feed, newest, up } = setup()
    up()
    connection.hub.subscribeTopic('machine.metrics', 'm1', {})
    newest('/client').recv({
      type: 'topicClosed',
      key: 'machine.metrics:m1',
      reason: 'refused',
    })
    const asked = () =>
      newest('/client')
        .frames()
        .filter((frame) => frame.type === 'topicSubscribe').length
    const before = asked()
    feed.accessMoved()
    expect(asked()).toBe(before + 1)
  })
})
