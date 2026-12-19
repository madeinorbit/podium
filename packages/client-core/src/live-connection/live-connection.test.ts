import { createReplicaFixture } from '@podium/client-core/test-support/replica'
import { encode } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import { cookieCredentials } from '../accounts/storage'
import type { PodiumClientApi } from '../api'
import { memoryStorage } from '../replica/contract'
import { createEngineFeedSocket, createEngineHub } from '../runtime-root/connection/hub'
import {
  type CompanionReports,
  type FeedServerFrame,
  type FeedSinkPort,
  SocketHub,
  type WebSocketLike,
  type WireSkew,
} from '../socket-transport'
import {
  browserFollowAdopt,
  browserServerRelocation,
  createFeedRelay,
  createSocketLogin,
  type FeedBroadcastChannel,
  observeLiveConnection,
  serverRelocationDestination,
  socketLoginOptions,
} from './index'

function sink() {
  return {
    syncHttp: true,
    kindTokens: () => {},
    helloFields: () => null,
    connected: vi.fn(),
    disconnected: vi.fn(),
    frame: vi.fn(),
    requestRebootstrap: vi.fn(),
  } satisfies FeedSinkPort
}
const delta = (seq: number): Extract<FeedServerFrame, { type: 'feedDelta' }> => ({
  type: 'feedDelta',
  feedId: 'feed',
  epoch: 'epoch',
  fromSeq: seq - 1,
  seq,
  minAvailableSeq: 0,
  changes: [],
})
function channels() {
  const peers = new Map<string, Set<FeedBroadcastChannel>>()
  const opened: (FeedBroadcastChannel & { posted: unknown[]; closed: boolean })[] = []
  const create = (name: string) => {
    const group = peers.get(name) ?? new Set<FeedBroadcastChannel>()
    peers.set(name, group)
    const channel = {
      onmessage: null as FeedBroadcastChannel['onmessage'],
      posted: [] as unknown[],
      closed: false,
      postMessage: (message: unknown) => {
        channel.posted.push(message)
        for (const peer of group)
          if (peer !== channel) peer.onmessage?.({ data: structuredClone(message) } as MessageEvent)
      },
      close: () => {
        channel.closed = true
        group.delete(channel)
      },
    }
    group.add(channel)
    opened.push(channel)
    return channel
  }
  return { create, opened }
}

describe('shared feed relay', () => {
  it('converges two clients and consumes a racing socket duplicate only once', () => {
    const bus = channels(),
      first = sink(),
      second = sink()
    const options = {
      principal: '["installation","alice"]',
      channelName: 'database',
      createChannel: bus.create,
    }
    const a = createFeedRelay(first, options),
      b = createFeedRelay(second, options)
    a.feed.frame(delta(1))
    b.feed.frame(delta(1))
    expect(first.frame).toHaveBeenCalledTimes(1)
    expect(second.frame).toHaveBeenCalledExactlyOnceWith(delta(1))
    expect(bus.opened.map((c) => c.posted.length)).toEqual([1, 0])
    a.dispose()
    b.dispose()
  })

  it('does not cross an account or database boundary', () => {
    const bus = channels(),
      same = sink(),
      otherAccount = sink(),
      otherDatabase = sink()
    const a = createFeedRelay(same, {
      principal: 'alice',
      channelName: 'one',
      createChannel: bus.create,
    })
    const b = createFeedRelay(otherAccount, {
      principal: 'bob',
      channelName: 'one',
      createChannel: bus.create,
    })
    const c = createFeedRelay(otherDatabase, {
      principal: 'alice',
      channelName: 'two',
      createChannel: bus.create,
    })
    a.feed.frame(delta(1))
    expect(otherAccount.frame).not.toHaveBeenCalled()
    expect(otherDatabase.frame).not.toHaveBeenCalled()
    bus.opened[0]!.onmessage?.({
      data: { kind: 'podium-kernel-feed', version: 2, principal: 'alice', frame: delta(2) },
    } as MessageEvent)
    expect(same.frame).toHaveBeenCalledTimes(1)
    a.dispose()
    b.dispose()
    c.dispose()
  })

  it('shares rescope eviction but keeps resume and rebootstrap owned by the tab', () => {
    const bus = channels(),
      first = sink(),
      second = sink()
    const options = { principal: 'alice', channelName: 'one', createChannel: bus.create }
    const a = createFeedRelay(first, options),
      b = createFeedRelay(second, options)
    const rescope = {
      type: 'feedRescope',
      feedId: 'feed',
      epoch: 'epoch',
      seq: 2,
      evictions: [],
    } as unknown as FeedServerFrame
    a.feed.frame(rescope)
    b.feed.frame(rescope)
    const resume = { type: 'feedResume', feedId: 'feed', epoch: 'epoch', seq: 2 } as FeedServerFrame
    a.feed.frame(resume)
    a.feed.requestRebootstrap?.('backlog-bound')
    expect(first.frame.mock.calls.map(([frame]) => frame.type)).toEqual([
      'feedRescope',
      'feedResume',
    ])
    expect(second.frame).toHaveBeenCalledExactlyOnceWith(rescope)
    expect(first.requestRebootstrap).toHaveBeenCalledOnce()
    expect(first.requestRebootstrap).toHaveBeenCalledWith('backlog-bound')
    expect(second.requestRebootstrap).not.toHaveBeenCalled()
    a.dispose()
    b.dispose()
  })

  it('bounds deduplication history and separates epochs and delta starting positions', () => {
    const target = sink(),
      relay = createFeedRelay(target, { principal: 'alice', channelName: 'one' })
    for (let seq = 1; seq <= 513; seq++) relay.feed.frame(delta(seq))
    relay.feed.frame(delta(1))
    relay.feed.frame({ ...delta(1), epoch: 'new-epoch' })
    relay.feed.frame({ ...delta(1), fromSeq: 99 })
    expect(target.frame).toHaveBeenCalledTimes(516)
    relay.dispose()
  })

  it('cuts off retained socket/channel callbacks before principal erasure', () => {
    const bus = channels(),
      target = sink()
    const relay = createFeedRelay(target, {
      principal: 'alice',
      channelName: 'one',
      createChannel: bus.create,
    })
    const stale = bus.opened[0]!.onmessage!
    relay.dispose()
    relay.dispose()
    stale({
      data: { kind: 'podium-kernel-feed', version: 1, principal: 'alice', frame: delta(1) },
    } as MessageEvent)
    relay.feed.frame(delta(2))
    relay.feed.connected(true)
    relay.feed.requestRebootstrap?.()
    expect(target.frame).not.toHaveBeenCalled()
    expect(target.connected).not.toHaveBeenCalled()
    expect(target.requestRebootstrap).not.toHaveBeenCalled()
    expect(bus.opened[0]!.closed).toBe(true)
  })
})

describe('login carriage', () => {
  function socketCalls() {
    const calls: unknown[][] = []
    class Socket implements WebSocketLike {
      onopen = null
      onmessage = null
      onclose = null
      send() {}
      close() {}
      constructor(...args: unknown[]) {
        calls.push(args)
      }
    }
    return { calls, Socket }
  }
  const native = {
    ...cookieCredentials,
    delivery: 'native' as const,
    get: vi.fn(async () => 'unreleased-secret'),
  }

  it.each([
    false,
    true,
  ])('the engine threads login carriage into both sockets, feed=%s', (onFeed) => {
    const { calls, Socket } = socketCalls()
    const makeSocket = createSocketLogin({
      credentials: native,
      httpOrigin: 'https://one.test',
      bearer: () => 'released',
      Socket,
    })
    const feed = onFeed ? sink() : undefined
    const hub = createEngineHub({
      wsClientUrl: 'wss://one.test/client?v=5&workspace=blue',
      api: {} as PodiumClientApi,
      replica: createReplicaFixture({ storage: memoryStorage() }),
      onFatalError: vi.fn(),
      feed,
      ...(feed
        ? {
            companion: (reports: CompanionReports) =>
              createEngineFeedSocket({
                wsClientUrl: 'wss://one.test/client?v=5&workspace=blue',
                feed,
                reports,
                onHealth: () => {},
                makeSocket,
              }),
          }
        : {}),
      makeSocket,
    })
    try {
      hub.connect()
      // The feed socket first: the hub hands its lifecycle on before dialling.
      const paths = calls.map((args) => new URL(String(args[0])).pathname)
      expect(paths).toEqual(onFeed ? ['/feed', '/client'] : ['/client'])
      for (const args of calls) {
        expect(args[2]).toEqual({ headers: { Authorization: 'Bearer released' } })
        // The same query (the wire version and the workspace) on both.
        expect(new URL(String(args[0])).searchParams.get('workspace')).toBe('blue')
      }
    } finally {
      hub.dispose()
    }
  })

  it('leaves HttpOnly cookies to the browser constructor without exposing a token', () => {
    const { calls, Socket } = socketCalls(),
      bearer = vi.fn(() => 'must-not-read')
    createSocketLogin({
      credentials: cookieCredentials,
      httpOrigin: 'https://one.test',
      bearer,
      Socket,
    })('wss://one.test/client')
    expect(calls).toEqual([['wss://one.test/client']])
    expect(bearer).not.toHaveBeenCalled()
  })

  it('keeps two native owners isolated and observes revocation without reading storage', () => {
    const { calls, Socket } = socketCalls()
    let alice: string | null = 'alice-token'
    const a = createSocketLogin({
      credentials: native,
      httpOrigin: 'https://one.test',
      bearer: () => alice,
      Socket,
    })
    const b = createSocketLogin({
      credentials: native,
      httpOrigin: 'https://two.test',
      bearer: () => 'bob-token',
      Socket,
    })
    a('wss://one.test/client?v=4')
    b('wss://two.test/client?v=4')
    a('wss://two.test/client')
    alice = null
    a('wss://one.test/client')
    expect(calls.map((args) => args[2])).toEqual([
      { headers: { Authorization: 'Bearer alice-token' } },
      { headers: { Authorization: 'Bearer bob-token' } },
      undefined,
      undefined,
    ])
    expect(native.get).not.toHaveBeenCalled()
  })

  it.each([
    'ws://one.test:8443/client',
    'wss://other.test:8443/client',
    'wss://one.test/client',
    'wss://one.test:8443/terminal',
    'wss://one.test:8443/client/child',
    'ws://one.test:8443/feed',
    'wss://other.test:8443/feed',
    'wss://one.test/feed',
    'wss://one.test:8443/feed/child',
    'invalid',
  ])('does not carry a bearer to %s', (url) => {
    const prior = { headers: { 'X-Trace': 'trace' }, custom: 1 }
    expect(socketLoginOptions(url, 'https://one.test:8443', 'secret', prior)).toBe(prior)
  })

  it('carries the bearer to /feed on the same authority (POD-7768)', () => {
    expect(
      socketLoginOptions('wss://one.test:8443/feed?v=5', 'https://one.test:8443', 'secret'),
    ).toEqual({
      headers: { Authorization: 'Bearer secret' },
    })
  })

  it('preserves native request options while setting the scoped Authorization header', () => {
    expect(
      socketLoginOptions('wss://one.test:8443/client?v=4', 'https://one.test:8443', 'secret', {
        headers: { 'X-Trace': 'trace' },
        custom: 1,
      }),
    ).toEqual({ headers: { 'X-Trace': 'trace', Authorization: 'Bearer secret' }, custom: 1 })
  })
})

describe('relocation', () => {
  it('preserves the route and carries the cookie claim only in the fragment', () => {
    const next = '/issues?workspace=one#pane'
    expect(serverRelocationDestination('https://new.test/', next)).toBe(
      'https://new.test/issues?workspace=one#pane',
    )
    const destination = new URL(serverRelocationDestination('https://new.test', next, 'secret/+'))
    expect(destination.pathname).toBe('/auth/server-transfer-claim')
    expect(destination.search).toBe('')
    expect(new URLSearchParams(destination.hash.slice(1)).get('token')).toBe('secret/+')
    expect(new URLSearchParams(destination.hash.slice(1)).get('next')).toBe(next)
  })
  it('uses replace so the old authority is not left in browser history', () => {
    const replace = vi.fn()
    browserServerRelocation({
      pathname: '/issues',
      search: '?workspace=one',
      hash: '#pane',
      replace,
    })('https://new.test', 'transfer')
    expect(replace).toHaveBeenCalledExactlyOnceWith('https://new.test/issues?workspace=one#pane')
  })
  // Podium Cloud's app serves a workspace under /w/<slug> (POD-9045): a self-hosted path at
  // its bare origin is no workspace there.
  it('puts the moved workspace in front of the route on Podium Cloud', () => {
    const app = 'https://app.test'
    expect(serverRelocationDestination(app, '/settings/machines?x=1#pane', undefined, 'acme')).toBe(
      'https://app.test/w/acme/settings/machines?x=1#pane',
    )
    expect(serverRelocationDestination(app, '/', undefined, 'acme')).toBe(
      'https://app.test/w/acme/',
    )
    expect(serverRelocationDestination(app, '/issues/iss_1', undefined, 'a b')).toBe(
      'https://app.test/w/a%20b/issues/iss_1',
    )
    // A page already under another workspace's selector moves to the new one.
    expect(serverRelocationDestination(app, '/w/old/workspace', undefined, 'acme')).toBe(
      'https://app.test/w/acme/workspace',
    )
  })
  it('sends a path with no route on Podium Cloud to the app root', () => {
    expect(
      serverRelocationDestination('https://app.test', '/no/such/route/here?x=1', undefined, 'acme'),
    ).toBe('https://app.test/')
  })
  it('follows a move to Podium Cloud into the moved workspace', async () => {
    const replace = vi.fn()
    await browserFollowAdopt({
      location: { pathname: '/settings/machines', search: '', hash: '', replace },
    })({ via: 'transfer', origin: 'https://app.test', transferId: 't', workspaceSlug: 'acme' })
    expect(replace).toHaveBeenCalledExactlyOnceWith('https://app.test/w/acme/settings/machines')
  })
})

describe('connection observers', () => {
  function hubSource() {
    type Status = 'down' | 'degraded' | 'ok'
    let connected = false
    const health = new Set<(h: { status: Status }) => void>(),
      skews = new Set<(s: WireSkew) => void>()
    const hub = {
      get connected() {
        return connected
      },
      wake: vi.fn(),
      connectNow: vi.fn(),
      suspend: vi.fn(),
      onConnectionHealth: (cb: (h: { status: Status }) => void) => {
        health.add(cb)
        cb({ status: 'ok' })
        return () => health.delete(cb)
      },
      onWireSkew: (cb: (s: WireSkew) => void) => {
        skews.add(cb)
        return () => skews.delete(cb)
      },
    } as unknown as SocketHub
    return {
      hub,
      health,
      skews,
      send: (status: Status) => {
        connected = status !== 'down'
        for (const cb of health) cb({ status })
      },
    }
  }
  it('runs recovery once per outage, never for RTT/degraded health or subscription replay', () => {
    const source = hubSource(),
      reconnected = vi.fn(),
      disconnected = vi.fn(),
      skew = vi.fn()
    const stop = observeLiveConnection(source.hub, {
      onReconnect: reconnected,
      onDisconnected: disconnected,
      onWireSkew: skew,
    })
    source.send('degraded')
    source.send('ok')
    source.send('ok')
    expect(reconnected).not.toHaveBeenCalled()
    expect(disconnected).not.toHaveBeenCalled()
    source.send('down')
    source.send('down')
    source.send('degraded')
    source.send('ok')
    source.send('ok')
    expect(reconnected).toHaveBeenCalledOnce()
    for (const cb of source.skews) cb({ quarantined: 1, refusedFrames: 0, since: 1 })
    expect(skew).toHaveBeenCalledOnce()
    stop()
    source.send('down')
    source.send('ok')
    expect(source.health.size).toBe(0)
    expect(source.skews.size).toBe(0)
    expect(reconnected).toHaveBeenCalledOnce()
  })
  it('reports every refused redial after a drop, never the drop itself, and rearms on welcome', () => {
    // POD-6940: a server on a newer wire answers the upgrade with 426, which a
    // browser socket sees only as a failed dial, and the hub redials forever.
    vi.useFakeTimers()
    try {
      const sockets: WebSocketLike[] = []
      const hub = new SocketHub({
        url: 'ws://podium.test/ws',
        onError: () => {},
        makeSocket: () => {
          const socket: WebSocketLike = {
            send: () => {},
            close: () => socket.onclose?.({}),
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
          }
          sockets.push(socket)
          return socket
        },
      })
      const refused = vi.fn()
      const stop = observeLiveConnection(hub, { onReconnectRefused: refused })
      const welcomeThenDrop = (socket: WebSocketLike): void => {
        socket.onopen?.({})
        socket.onmessage?.({ data: encode({ type: 'welcome', kindTokens: {}, clientId: 'c' }) })
        socket.onclose?.({ code: 1006 })
      }
      const refuseNextDial = (): void => {
        vi.advanceTimersByTime(10_000)
        const socket = sockets.at(-1)!
        socket.onerror?.({})
        socket.onclose?.({ code: 1006 })
      }

      hub.connect()
      welcomeThenDrop(sockets[0]!)
      expect(refused).not.toHaveBeenCalled()
      refuseNextDial()
      refuseNextDial()
      refuseNextDial()
      expect(sockets).toHaveLength(4)
      expect(refused).toHaveBeenCalledTimes(3)
      expect(refused).toHaveBeenLastCalledWith(3)

      vi.advanceTimersByTime(10_000)
      welcomeThenDrop(sockets.at(-1)!)
      expect(refused).toHaveBeenCalledTimes(3)
      refuseNextDial()
      expect(refused).toHaveBeenCalledTimes(4)
      expect(refused).toHaveBeenLastCalledWith(1)

      stop()
      refuseNextDial()
      expect(refused).toHaveBeenCalledTimes(4)
      hub.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
  it('wakes only after hiding and detaches the platform hub on cleanup', () => {
    const source = hubSource(),
      detach = vi.fn()
    let hidden = () => {},
      shown = () => {}
    const stopWake = vi.fn(),
      attachHub = vi.fn(() => detach)
    const stop = observeLiveConnection(source.hub, {
      connectivity: { attachHub },
      wakeSource: {
        subscribe: (hide, show) => {
          hidden = hide
          shown = show
          return stopWake
        },
      },
    })
    shown()
    hidden()
    hidden()
    shown()
    shown()
    expect(source.hub.wake).toHaveBeenCalledOnce()
    expect(attachHub).toHaveBeenCalledExactlyOnceWith(source.hub)
    stop()
    stop()
    expect(detach).toHaveBeenCalledOnce()
    expect(stopWake).toHaveBeenCalledOnce()
  })
})
