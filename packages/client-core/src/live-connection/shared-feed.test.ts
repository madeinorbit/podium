/**
 * ONE FEED SOCKET PER BROWSER PROFILE (POD-7889): tabs over a fake Web Locks
 * manager and a fake BroadcastChannel group, each leader dialling a real
 * FeedSocket over fake sockets. Each case drives one rule of the share:
 * election, relay order, handover on close and on crash, a stale leader, a
 * silent leader, page lifecycle and StrictMode's reversible dispose.
 */
import { encode, type ServerMessage } from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type CompanionReports,
  type FeedServerFrame,
  type FeedSinkPort,
  FeedSocket,
  type WebSocketLike,
} from '../socket-transport'
import type { FeedBroadcastChannel } from './feed-relay'
import {
  type FeedLockManager,
  type FeedSharePort,
  LEADER_ASK_MS,
  LEADER_BEACON_MS,
  LEADER_SILENT_MS,
  type PageLifecycleSource,
  SharedFeedLink,
  sharedFeedName,
} from './shared-feed'

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

function abortError(): Error {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

interface LockEntry {
  callback: (lock: unknown) => Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
  granted: boolean
  tab: number
}

/** Web Locks: per name, FIFO grants, abortable waits, steal. */
class FakeLocks {
  /** `request|grant|release <name> <tab>`, in order. */
  readonly log: string[] = []
  private readonly names = new Map<string, { holder?: LockEntry; queue: LockEntry[] }>()

  holderOf(tab: number): boolean {
    return [...this.names.values()].some((state) => state.holder?.tab === tab)
  }

  forTab(tab: number): FeedLockManager {
    return {
      request: (name, options, callback) =>
        new Promise<void>((resolve, reject) => {
          const state = this.state(name)
          this.log.push(`request ${name} ${tab}`)
          const entry: LockEntry = {
            callback,
            resolve: () => {
              this.log.push(`release ${name} ${tab}`)
              resolve()
            },
            reject: (error) => {
              if (entry.granted) this.log.push(`release ${name} ${tab}`)
              reject(error)
            },
            granted: false,
            tab,
          }
          if (options.steal === true) {
            const held = state.holder
            state.holder = undefined
            held?.reject(abortError())
            this.grant(state, entry)
            return
          }
          options.signal?.addEventListener('abort', () => {
            if (entry.granted) return
            const at = state.queue.indexOf(entry)
            if (at >= 0) state.queue.splice(at, 1)
            reject(abortError())
          })
          state.queue.push(entry)
          this.pump(state)
        }),
    }
  }

  /** The tab's page is gone without a word (a crash): the browser frees its locks. */
  crash(tab: number): void {
    for (const state of this.names.values()) {
      state.queue = state.queue.filter((entry) => entry.tab !== tab)
      if (state.holder?.tab !== tab) continue
      const held = state.holder
      state.holder = undefined
      held.resolve()
      this.pump(state)
    }
  }

  private state(name: string): { holder?: LockEntry; queue: LockEntry[] } {
    let state = this.names.get(name)
    if (state === undefined) {
      state = { queue: [] }
      this.names.set(name, state)
    }
    return state
  }

  private pump(state: { holder?: LockEntry; queue: LockEntry[] }): void {
    if (state.holder !== undefined) return
    const next = state.queue.shift()
    if (next !== undefined) this.grant(state, next)
  }

  private grant(state: { holder?: LockEntry; queue: LockEntry[] }, entry: LockEntry): void {
    entry.granted = true
    this.log.push(`grant ${entry.tab}`)
    state.holder = entry
    void Promise.resolve()
      .then(() => entry.callback({}))
      .then(
        () => {
          if (state.holder === entry) {
            state.holder = undefined
            this.pump(state)
          }
          entry.resolve()
        },
        (error: unknown) => entry.reject(error),
      )
  }
}

class FakeChannel implements FeedBroadcastChannel {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null
  closed = false
  readonly posted: unknown[] = []
  constructor(private readonly group: Set<FakeChannel>) {
    group.add(this)
  }
  postMessage(message: unknown): void {
    if (this.closed) return
    this.posted.push(message)
    this.deliver(message)
  }
  /** Deliver a message again, late, as a slow sender's would arrive. */
  deliver(message: unknown): void {
    const data = structuredClone(message)
    // Asynchronous, as the browser's: never back into the sender's own stack.
    for (const peer of [...this.group])
      if (peer !== this) setTimeout(() => peer.onmessage?.({ data } as MessageEvent), 0)
  }
  close(): void {
    this.closed = true
    this.group.delete(this)
  }
}

class FakeSocket implements WebSocketLike {
  sent: string[] = []
  closed = false
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  constructor(readonly url: string) {}
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.closed = true
  }
  recv(message: ServerMessage | Record<string, unknown>): void {
    this.onmessage?.({ data: encode(message as ServerMessage) })
  }
  /** Open and welcome, as the Sync process does. */
  up(kindTokens: Record<string, string> = { issue: 'k1' }): void {
    this.onopen?.({})
    this.recv({ type: 'welcome', clientId: 'feed', kindTokens })
  }
  hello(): Record<string, unknown> | undefined {
    return this.sent
      .map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .find((frame) => frame.type === 'hello')
  }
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

function recordingSink(cursorSeq: number) {
  const events: string[] = []
  const port = {
    syncHttp: true,
    kindTokens: vi.fn(() => {
      events.push('tokens')
    }),
    helloFields: () => ({ feedCursor: { feedId: 'feed', epoch: 'epoch', seq: cursorSeq } }),
    connected: vi.fn(() => {
      events.push('connected')
    }),
    disconnected: vi.fn(() => {
      events.push('disconnected')
    }),
    frame: vi.fn((frame: FeedServerFrame) => {
      events.push(frame.type === 'feedDelta' ? `delta:${frame.seq}` : frame.type)
    }),
    requestRebootstrap: vi.fn(),
  } satisfies FeedSinkPort
  return { port, events }
}

class Lifecycle implements PageLifecycleSource {
  private readonly listeners = new Map<string, Set<() => void>>()
  addEventListener(type: string, listener: () => void): void {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }
  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener)
  }
  fire(type: string): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener()
  }
}

const links: SharedFeedLink[] = []

function browser() {
  const locks = new FakeLocks()
  const groups = new Map<string, Set<FakeChannel>>()
  const sockets: FakeSocket[] = []
  let nextTab = 0
  const tab = (options: { cursorSeq?: number; visible?: boolean; key?: string } = {}) => {
    const id = nextTab++
    const sink = recordingSink(options.cursorSeq ?? 0)
    const reports = { link: vi.fn(), skew: vi.fn() } satisfies CompanionReports
    const onHealth = vi.fn()
    const lifecycle = new Lifecycle()
    let visible = options.visible ?? true
    const channels: FakeChannel[] = []
    const share: FeedSharePort = {
      key: options.key ?? 'db:alice',
      locks: locks.forTab(id),
      createChannel: (name) => {
        const group = groups.get(name) ?? new Set<FakeChannel>()
        groups.set(name, group)
        const channel = new FakeChannel(group)
        channels.push(channel)
        return channel
      },
      lifecycle,
      isVisible: () => visible,
    }
    const tabSockets: FakeSocket[] = []
    const link: SharedFeedLink = new SharedFeedLink({
      share,
      sink: sink.port,
      reports,
      onHealth,
      url: 'wss://podium.test/feed',
      createSocket: (feedSink, health) =>
        new FeedSocket({
          url: 'wss://podium.test/feed',
          sink: feedSink,
          onHealth: health,
          scheduleFeedTask: (task) => task(),
          makeSocket: (url) => {
            const socket = new FakeSocket(url)
            sockets.push(socket)
            tabSockets.push(socket)
            return socket
          },
        }),
    })
    links.push(link)
    return {
      id,
      link,
      sink,
      reports,
      onHealth,
      lifecycle,
      tabSockets,
      setVisible: (next: boolean) => {
        visible = next
      },
      /** The page is gone without running anything: no more messages in or out. */
      crash: () => {
        for (const channel of channels) channel.close()
        locks.crash(id)
      },
      channels,
      socket: () => tabSockets.at(-1),
    }
  }
  return { locks, sockets, tab }
}

afterEach(() => {
  for (const link of links.splice(0)) link.dispose()
  vi.useRealTimers()
})

describe('one feed socket per browser profile', () => {
  it.each([
    [4429, 'connection-limit'],
    [4503, 'redial-now'],
  ] as const)('carries close %s to a follower even before its first welcome', async (code, reason) => {
    const b = browser()
    const leader = b.tab(),
      follower = b.tab()
    leader.link.connect()
    follower.link.connect()
    await settle()
    leader.socket()!.onclose?.({ code })
    await settle()
    expect(follower.link.health()).toMatchObject({ status: 'down', reason })
    expect(follower.onHealth).toHaveBeenLastCalledWith(expect.objectContaining({ reason }))
    expect(follower.reports.link).not.toHaveBeenCalledWith('lost')
  })

  it('lets the first tab dial /feed and the others follow without a socket', async () => {
    const b = browser()
    const first = b.tab()
    const second = b.tab()
    const third = b.tab()
    first.link.connect()
    second.link.connect()
    third.link.connect()
    await settle()

    expect(first.link.role).toBe('leader')
    expect(second.link.role).toBe('follower')
    expect(third.link.role).toBe('follower')
    expect(b.sockets).toHaveLength(1)
    expect(b.sockets[0]?.url).toContain('/feed')
  })

  it('relays the leader welcome and frames to followers, in order', async () => {
    const b = browser()
    const leader = b.tab()
    const follower = b.tab()
    leader.link.connect()
    follower.link.connect()
    await settle()
    // A frame before the follower follows an up link is not delivered: its own
    // heal covers it.
    leader.socket()?.up({ issue: 'k7' })
    await settle()
    expect(follower.sink.port.kindTokens).toHaveBeenCalledWith({ issue: 'k7' })
    expect(follower.link.connected).toBe(true)
    expect(follower.reports.link).toHaveBeenCalledWith('welcomed')
    expect(follower.onHealth).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'up' }))

    const socket = leader.socket()
    socket?.recv(delta(1))
    socket?.recv(delta(2))
    socket?.recv({
      type: 'feedRescope',
      feedId: 'feed',
      epoch: 'epoch',
      seq: 3,
      cause: 'rights-changed',
    })
    socket?.recv(delta(4))
    // The leader's own answers stay with the leader.
    socket?.recv({ type: 'feedResume', feedId: 'feed', epoch: 'epoch', seq: 4 })
    await settle()

    expect(follower.sink.events).toEqual([
      'tokens',
      'connected',
      'delta:1',
      'delta:2',
      'feedRescope',
      'delta:4',
    ])
    expect(leader.sink.events).toContain('feedResume')
    expect(follower.sink.port.connected).toHaveBeenCalledWith(false)
  })

  it('tells a tab that opens late where the leader stands', async () => {
    const b = browser()
    const leader = b.tab()
    leader.link.connect()
    await settle()
    leader.socket()?.up()
    await settle()

    const late = b.tab()
    late.link.connect()
    await settle()
    expect(late.link.role).toBe('follower')
    expect(late.link.connected).toBe(true)
    expect(late.sink.events).toEqual(['tokens', 'connected'])
  })

  it('hands the feed to the next tab when the leader closes', async () => {
    const b = browser()
    const first = b.tab()
    const second = b.tab({ cursorSeq: 5 })
    const third = b.tab()
    for (const t of [first, second, third]) t.link.connect()
    await settle()
    first.socket()?.up()
    await settle()

    first.link.dispose()
    await settle()

    expect(second.link.role).toBe('leader')
    expect(b.sockets).toHaveLength(2)
    // The new leader's hello presents its OWN replica's position.
    second.socket()?.onopen?.({})
    expect(second.socket()?.hello()).toMatchObject({
      feedCursor: { feedId: 'feed', epoch: 'epoch', seq: 5 },
    })
    second.socket()?.recv({ type: 'welcome', clientId: 'feed', kindTokens: { issue: 'k1' } })
    await settle()
    second.socket()?.recv(delta(6))
    await settle()

    // The third tab saw the old link end and the new one start: its replica
    // heals across whatever nobody relayed.
    expect(third.sink.events).toEqual([
      'tokens',
      'connected',
      'disconnected',
      'tokens',
      'connected',
      'delta:6',
    ])
    expect(third.reports.link.mock.calls.map((call) => call[0])).toEqual([
      'welcomed',
      'lost',
      'welcomed',
    ])
  })

  it('recovers from a leader that crashed without a word', async () => {
    const b = browser()
    const first = b.tab()
    const second = b.tab()
    const third = b.tab()
    for (const t of [first, second, third]) t.link.connect()
    await settle()
    first.socket()?.up()
    await settle()

    first.crash()
    await settle()
    expect(second.link.role).toBe('leader')
    // The new leader posts its link down before it dials: the third tab stops
    // trusting the crashed one at once.
    expect(third.sink.events.at(-1)).toBe('disconnected')
    expect(third.link.connected).toBe(false)

    second.socket()?.up()
    await settle()
    expect(third.link.connected).toBe(true)
    expect(third.sink.events.slice(-2)).toEqual(['tokens', 'connected'])
  })

  it('ignores a late message from a leader that lost the lock', async () => {
    const b = browser()
    const first = b.tab()
    const second = b.tab()
    const third = b.tab()
    for (const t of [first, second, third]) t.link.connect()
    await settle()
    first.socket()?.up()
    await settle()
    first.socket()?.recv(delta(1))
    await settle()
    const stale = first.channels[0]?.posted.find(
      (message) => (message as { message: { type: string } }).message.type === 'frame',
    )
    expect(stale).toBeDefined()

    // The second tab takes the lock (as a visible tab does from a silent leader).
    ;(second.link as unknown as { requestLock(steal: boolean): void }).requestLock(true)
    await settle()
    expect(second.link.role).toBe('leader')
    expect(first.link.role).toBe('follower')
    expect(first.socket()?.closed).toBe(true)
    second.socket()?.up()
    await settle()
    expect(third.link.connected).toBe(true)
    const seen = [...third.sink.events]

    // The old leader's frame arrives late: an older term, ignored.
    first.channels[0]?.deliver(stale)
    await settle()
    expect(third.sink.events).toEqual(seen)
    expect(b.sockets.filter((socket) => !socket.closed)).toHaveLength(1)
  })

  it('marks a silent leader down and lets a visible tab take the feed', async () => {
    vi.useFakeTimers()
    const b = browser()
    const leader = b.tab()
    const hidden = b.tab({ visible: false })
    const visible = b.tab()
    leader.link.connect()
    await vi.advanceTimersByTimeAsync(10)
    hidden.link.connect()
    visible.link.connect()
    await vi.advanceTimersByTimeAsync(10)
    leader.socket()?.up()
    await vi.advanceTimersByTimeAsync(10)
    expect(visible.link.connected).toBe(true)

    // The leader's page stops running (frozen) but keeps its lock.
    ;(leader.link as unknown as { post: () => void }).post = () => {}
    await vi.advanceTimersByTimeAsync(LEADER_SILENT_MS)
    // It has been asked, and has a moment to answer.
    expect(visible.link.connected).toBe(true)
    await vi.advanceTimersByTimeAsync(LEADER_BEACON_MS + LEADER_ASK_MS)

    expect(hidden.link.connected).toBe(false)
    expect(hidden.link.role).toBe('follower')
    expect(visible.link.role).toBe('leader')
    expect(visible.sink.port.disconnected).toHaveBeenCalled()
    expect(visible.socket()).toBeDefined()
  })

  it('keeps a hidden leader whose timers are throttled: it answers the ask', async () => {
    vi.useFakeTimers()
    const b = browser()
    const leader = b.tab({ visible: false })
    const follower = b.tab()
    leader.link.connect()
    await vi.advanceTimersByTimeAsync(10)
    follower.link.connect()
    await vi.advanceTimersByTimeAsync(10)
    leader.socket()?.up()
    await vi.advanceTimersByTimeAsync(10)
    expect(follower.link.connected).toBe(true)

    // A hidden tab's timers stop for a minute at a time: no beacon, no heartbeat.
    // Its channel handler still runs.
    const throttled = leader.link as unknown as { beaconTimer?: ReturnType<typeof setInterval> }
    clearInterval(throttled.beaconTimer)
    // The feed socket itself stays healthy: the server keeps answering its pings.
    const socket = leader.socket() as FakeSocket
    const pongs = setInterval(() => socket.recv({ type: 'pong' }), 1_000)
    await vi.advanceTimersByTimeAsync(3 * (LEADER_SILENT_MS + LEADER_ASK_MS))
    clearInterval(pongs)

    expect(follower.link.connected).toBe(true)
    expect(follower.link.role).toBe('follower')
    expect(leader.link.role).toBe('leader')
    expect(b.sockets).toHaveLength(1)
    expect(follower.sink.port.disconnected).not.toHaveBeenCalled()
  })

  it('releases the old principal before it leads the new one on a switch or sign-out', async () => {
    const b = browser()
    const alice = b.tab({ key: 'db:alice' })
    const aliceToo = b.tab({ key: 'db:alice' })
    alice.link.connect()
    aliceToo.link.connect()
    await settle()
    alice.socket()?.up()
    await settle()

    // The tab switches workspace: its runtime disposes the old link, then builds
    // the next. By then the old one relays nothing: socket and channel closed, its
    // lock handed back (the browser completes the release a microtask later).
    alice.link.dispose()
    expect(alice.link.role).toBe('idle')
    expect(alice.socket()?.closed).toBe(true)
    expect(alice.channels.every((channel) => channel.closed)).toBe(true)
    const bob = b.tab({ key: 'db:bob' })
    bob.link.connect()
    await settle()

    const log = b.locks.log
    expect(log).toContain(`release ${sharedFeedName('db:alice')} ${alice.id}`)
    expect(log).toContain(`request ${sharedFeedName('db:bob')} ${bob.id}`)
    expect(aliceToo.link.role).toBe('leader')
    expect(bob.link.role).toBe('leader')

    // Neither leader's frames reach the other principal.
    aliceToo.socket()?.up()
    bob.socket()?.up()
    await settle()
    aliceToo.socket()?.recv(delta(1))
    bob.socket()?.recv(delta(9))
    await settle()
    expect(bob.sink.events).not.toContain('delta:1')
    expect(aliceToo.sink.events).not.toContain('delta:9')
    expect(alice.sink.events).not.toContain('delta:9')
  })

  it('resigns on pagehide and leads again on pageshow when the lock is free', async () => {
    const b = browser()
    const only = b.tab()
    only.link.connect()
    await settle()
    only.socket()?.up()
    await settle()

    only.lifecycle.fire('pagehide')
    await settle()
    expect(only.link.role).toBe('follower')
    expect(only.socket()?.closed).toBe(true)
    expect(b.locks.holderOf(only.id)).toBe(false)

    only.lifecycle.fire('pageshow')
    await settle()
    expect(only.link.role).toBe('leader')
  })

  it('starts again after a StrictMode dispose', async () => {
    const b = browser()
    const only = b.tab()
    only.link.connect()
    await settle()
    only.link.dispose()
    await settle()
    expect(only.link.role).toBe('idle')
    expect(b.locks.holderOf(only.id)).toBe(false)

    only.link.connect()
    await settle()
    expect(only.link.role).toBe('leader')
    expect(b.sockets.filter((s) => !s.closed)).toHaveLength(1)
  })

  it('never shares between two principals', async () => {
    const b = browser()
    const alice = b.tab({ key: 'db:alice' })
    const bob = b.tab({ key: 'db:bob' })
    alice.link.connect()
    bob.link.connect()
    await settle()
    alice.socket()?.up()
    await settle()
    // Each leads its own feed; alice's link and frames never reach bob.
    expect(alice.link.role).toBe('leader')
    expect(bob.link.role).toBe('leader')
    expect(b.sockets).toHaveLength(2)
    alice.socket()?.recv(delta(1))
    await settle()
    expect(bob.sink.port.frame).not.toHaveBeenCalled()
    expect(bob.link.connected).toBe(false)
  })
})
