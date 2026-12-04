/**
 * THE POSITION A CONNECTION PRESENTS, AND WHAT IT BUYS (POD-2061).
 *
 * Two facts about the feed socket (POD-7768; the hub's until then), and they are
 * the whole client half of the change:
 * the `hello` it sends carries whatever the sink handed it, unread; and the sink
 * is told whether that purchased a world. Everything else — which cursor, when
 * to resume, what to do with the answer — belongs to the replica side, and the
 * transport-ownership boundary test asserts that it stays there.
 */

import { CLIENT_WIRE_VERSION } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import { FeedSocket, feedSocketUrl } from './feed-socket'
import type { FeedHelloFields, FeedSinkPort, WebSocketLike } from './index'

class FakeSocket implements WebSocketLike {
  sent: string[] = []
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.onclose?.({})
  }
  open(): void {
    this.onopen?.({})
  }
  hello(): Record<string, unknown> | undefined {
    return this.sent
      .map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .find((msg) => msg.type === 'hello')
  }
}

const POSITION: FeedHelloFields = {
  feedCursor: { feedId: 'feed_1', epoch: 'epoch_1', seq: 42 },
}

function setup(fields: () => FeedHelloFields | null) {
  const sockets: FakeSocket[] = []
  const promised: boolean[] = []
  const feed: FeedSinkPort = {
    kindTokens: () => {},
    helloFields: fields,
    connected: (worldPromised) => promised.push(worldPromised),
    disconnected: () => {},
    frame: () => {},
  }
  const hub = new FeedSocket({
    url: 'ws://x/feed',
    makeSocket: () => {
      const socket = new FakeSocket()
      sockets.push(socket)
      return socket
    },
    sink: feed,
  })
  return { hub, sockets, promised }
}

describe('a reconnecting feed socket presents the replica position', () => {
  it('carries the sink fields in hello and reports no promised world', () => {
    const { hub, sockets, promised } = setup(() => POSITION)
    hub.connect()
    sockets[0]?.open()

    expect(sockets[0]?.hello()).toMatchObject({ feedCursor: POSITION.feedCursor })
    expect(promised).toEqual([false])
  })

  it('omits the field entirely when the replica holds nothing to resume from', () => {
    const { hub, sockets, promised } = setup(() => null)
    hub.connect()
    sockets[0]?.open()

    // ABSENT, not null: the pre-POD-2061 `hello` byte for byte, which is what an
    // older server (and every wire-v1 peer) reads as "serve me the world".
    expect(sockets[0]?.hello()).not.toHaveProperty('feedCursor')
    expect(promised).toEqual([true])
  })

  it('reads the position once per connection', () => {
    const fields = vi.fn(() => POSITION)
    const { hub, sockets } = setup(fields)
    hub.connect()
    sockets[0]?.open()

    // Twice would be two answers to "where does this replica stand" inside one
    // admission, and the second could differ — the value is read from a live
    // replica whose heal may land between the two calls.
    expect(fields).toHaveBeenCalledTimes(1)
  })
})

it('advertises HTTP sync and the wire version at attach and hello', () => {
  const socket = new FakeSocket()
  const makeSocket = vi.fn((_url: string) => socket)
  const hub = new FeedSocket({
    url: 'ws://x/feed?v=3&workspace=blue',
    makeSocket,
    sink: {
      syncHttp: true,
      kindTokens: () => {},
      helloFields: () => POSITION,
      connected() {},
      disconnected() {},
      frame() {},
    },
  })
  try {
    hub.connect()
    const url = new URL(makeSocket.mock.calls[0]![0]!)
    expect(url.searchParams.getAll('cap')).toContain('sync.http.v1')
    expect(url.searchParams.get('workspace')).toBe('blue')
    socket.open()
    expect(socket.hello()?.caps).toContain('sync.http.v1')
    expect(socket.hello()?.wireVersion).toBe(CLIENT_WIRE_VERSION)
  } finally {
    hub.dispose()
  }
})

describe('the feed endpoint, derived from the request socket endpoint', () => {
  it.each([
    ['wss://one.test/client?v=5&workspace=blue', 'wss://one.test/feed?v=5&workspace=blue'],
    ['ws://127.0.0.1:18787/client', 'ws://127.0.0.1:18787/feed'],
    ['wss://proxy.test/podium/client?v=5', 'wss://proxy.test/podium/feed?v=5'],
    ['ws://offline.invalid', 'ws://offline.invalid/feed'],
  ])('%s → %s', (client, feed) => {
    expect(feedSocketUrl(client)).toBe(feed)
  })
})
