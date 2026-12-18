/**
 * A FEED SOCKET CLOSED WITH 1012 REDIALS AFTER A RANDOM DELAY (POD-8483).
 *
 * A stopping Sync process closes its sockets with 1012 (service restart), spread over its stop
 * window. Each client app then waits a random delay of up to 2 s before it dials again, drawn
 * from the injected random source; any other close keeps the ordinary backoff.
 */

import { SERVICE_RESTART_CLOSE, SERVICE_RESTART_REDIAL_MAX_MS } from '@podium/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FeedSocket } from './feed-socket'
import type { FeedSinkPort, WebSocketLike } from './index'
import { RECONNECT_MIN_MS } from './socket-common'

class FakeSocket implements WebSocketLike {
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  send(): void {}
  close(): void {
    this.onclose?.({ code: 1000, reason: '', wasClean: true })
  }
  /** The server ends the socket with `code`. */
  closedByServer(code: number, reason: string): void {
    this.onclose?.({ code, reason, wasClean: true })
  }
}

function setup(random: () => number) {
  const sockets: FakeSocket[] = []
  const sink: FeedSinkPort = {
    kindTokens: () => {},
    helloFields: () => ({ feedCursor: { feedId: 'feed_1', epoch: 'epoch_1', seq: 7 } }),
    connected: () => {},
    disconnected: () => {},
    frame: () => {},
  }
  const feed = new FeedSocket({
    url: 'ws://x/feed',
    sink,
    random,
    makeSocket: () => {
      const socket = new FakeSocket()
      sockets.push(socket)
      return socket
    },
  })
  return { feed, sockets }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

it('retries a dropped working feed quickly even when subsequent dials fail', () => {
  const { feed, sockets } = setup(Math.random)
  feed.connect()
  sockets[0]?.onopen?.({})
  sockets[0]?.onmessage?.({ data: JSON.stringify({ type: 'welcome', kindTokens: {} }) })
  for (const limit of [500, 750, 750]) {
    const before = sockets.length
    sockets.at(-1)?.closedByServer(1006, '')
    vi.advanceTimersByTime(limit)
    expect(sockets).toHaveLength(before + 1)
  }
  feed.dispose()
})

describe('a feed socket closed with 1012 (service restart)', () => {
  it('redials after the random share of 2 s the injected source draws', async () => {
    const random = vi.fn(() => 0.75)
    const { feed, sockets } = setup(random)
    feed.connect()
    sockets[0]?.onopen?.({})
    sockets[0]?.closedByServer(SERVICE_RESTART_CLOSE.code, SERVICE_RESTART_CLOSE.reason)
    expect(random).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(0.75 * SERVICE_RESTART_REDIAL_MAX_MS - 1)
    expect(sockets).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(sockets).toHaveLength(2)
    feed.dispose()
  })

  it('spreads client apps over 0 to 2 s: the delay follows the draw, from none to the whole window', async () => {
    for (const [draw, delay] of [
      [0, 0],
      [0.1, 200],
      [0.999, 1998],
    ] as const) {
      const { feed, sockets } = setup(() => draw)
      feed.connect()
      sockets[0]?.closedByServer(SERVICE_RESTART_CLOSE.code, SERVICE_RESTART_CLOSE.reason)
      if (delay > 0) {
        await vi.advanceTimersByTimeAsync(delay - 1)
        expect(sockets).toHaveLength(1)
      }
      await vi.advanceTimersByTimeAsync(1)
      expect(sockets).toHaveLength(2)
      feed.dispose()
    }
  })

  it('keeps the ordinary backoff for any other close, and draws nothing', async () => {
    const random = vi.fn(() => 0.99)
    const { feed, sockets } = setup(random)
    feed.connect()
    sockets[0]?.closedByServer(1006, '')
    expect(random).not.toHaveBeenCalled()
    // The ordinary first step: under RECONNECT_MIN_MS, far below the 1012 draw of 1980 ms.
    await vi.advanceTimersByTimeAsync(RECONNECT_MIN_MS)
    expect(sockets).toHaveLength(2)
    feed.dispose()
  })

  it('uses the draw for the one redial after the 1012 only', async () => {
    const { feed, sockets } = setup(() => 0.9)
    feed.connect()
    sockets[0]?.closedByServer(SERVICE_RESTART_CLOSE.code, SERVICE_RESTART_CLOSE.reason)
    await vi.advanceTimersByTimeAsync(0.9 * SERVICE_RESTART_REDIAL_MAX_MS)
    expect(sockets).toHaveLength(2)
    // The new socket fails before it opens: the ordinary backoff again, not a second draw.
    sockets[1]?.closedByServer(1006, '')
    await vi.advanceTimersByTimeAsync(2 * RECONNECT_MIN_MS)
    expect(sockets).toHaveLength(3)
    feed.dispose()
  })
})
