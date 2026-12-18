/**
 * A CLIENT APP FOLLOWS A CONVERSATION FROM A STORED POSITION (POD-9057), end to end in one
 * process: the client engine (`TranscriptLog` on the production `SocketHub`) over the server's
 * client socket, the session registry with its item store, and items arriving as a machine
 * sends them (runtime events through the gate). The page is the chat's (`sessions.transcriptRead`,
 * items with their seq and rev); the follow starts at the page's rev.
 *
 * The window must equal the store's items in seq order: none missing, none twice, each with the
 * body the store holds.
 */
import { TranscriptLog } from '@podium/client-core/conversation'
import { SocketHub, type WebSocketLike } from '@podium/client-core/socket-transport'
import type { TranscriptPage, TranscriptReadRequest } from '@podium/client-core/transcript'
import {
  firstAdminMemberId,
  type MachineId,
  type SessionId,
  type TranscriptItem,
} from '@podium/model'
import {
  CAP_MACHINE_QUERIES_V1,
  CAP_SESSION_ACCESS,
  type ClientMessage,
  encode,
  type ServerMessage,
  TRANSCRIPT_FOLLOW_FRAME_BYTES,
  TRANSCRIPT_FOLLOW_MAX_ITEMS,
} from '@podium/protocol'
import type { ControlMessage, RuntimeEvent } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './live/relay'
import { storeChatItems } from './test-support/chat-items'
import { attachTestClient } from './test-support/client-transport'
import { attachCommandDaemon } from './test-support/host-daemon'
import { openTestStore } from './test-support/open-test-store'
import { started } from './test-support/session-run'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** The client's socket, in process: its frames go to the server's client gateway. */
class Socket implements WebSocketLike {
  binaryType: 'blob' | 'arraybuffer' = 'arraybuffer'
  bufferedAmount = 0
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  clientId = ''
  closed = false
  constructor(private readonly receive: (socket: Socket, msg: ClientMessage) => void) {}
  send(data: string | Uint8Array): void {
    if (this.closed) return
    if (typeof data === 'string') this.receive(this, JSON.parse(data) as ClientMessage)
  }
  close(): void {
    if (this.closed) return
    this.closed = true
    this.onclose?.({ code: 1000 })
  }
  deliver(msg: ServerMessage): void {
    if (!this.closed) this.onmessage?.({ data: encode(msg) })
  }
}

/** A deterministic random source (mulberry32): a failing run names its seed. */
function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const BASE = Date.UTC(2026, 11, 18, 10, 0, 0)
let cursorSeq = 0
let deliveries = 0

const item = (id: string, text = id): TranscriptItem => ({
  id,
  cursor: `native-${id}`,
  role: 'assistant',
  text,
  ts: new Date(BASE).toISOString(),
})

/** A finished item as a machine sends it: a runtime event, each at a later cursor. */
function itemEvent(entry: TranscriptItem): RuntimeEvent {
  cursorSeq += 1
  return {
    t: 'item',
    item: { kind: 'complete', item: entry },
    at: new Date(BASE + cursorSeq).toISOString(),
    provenance: 'live',
    cursor: { segmentId: 'follow', components: { seq: cursorSeq } },
    observerGeneration: 1,
    turnEpoch: 1,
  } as RuntimeEvent
}

async function world() {
  const store = await openTestStore(':memory:')
  const registry = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    sessionResidency: { evictParked: true, sweepIntervalMs: 0 },
  })
  cleanups.push(async () => {
    await registry.dispose()
    await store.close()
  })
  const machineId = store.hostMachine!.id as MachineId
  await store.machines.upsertMachine({
    id: machineId,
    name: 'Host',
    hostname: 'test',
    tokenHash: 'test',
    ownerUserId: firstAdminMemberId(),
    assignment: { server: true, agentExecution: true },
  })
  /** Every frame the server sent the machine. */
  const toDaemon: ControlMessage[] = []
  await attachCommandDaemon(
    registry,
    machineId,
    (msg) => void toDaemon.push(msg as ControlMessage),
    [CAP_SESSION_ACCESS, CAP_MACHINE_QUERIES_V1],
  )
  const reader = { kind: 'user' as const, id: firstAdminMemberId() }

  async function runningSession(): Promise<SessionId> {
    const { sessionId } = await started(
      registry,
      registry.live.sessions.createSession({ agentKind: 'codex', cwd: '/project' }),
    )
    await registry.gateway.routeDaemonFrame(machineId, {
      type: 'bind',
      sessionId,
      cmd: 'codex',
      cwd: '/project',
      agentKind: 'codex',
      geometry: { cols: 80, rows: 24 },
    })
    return sessionId as SessionId
  }

  /** The machine sends one runtime event of the session. */
  async function send(sessionId: SessionId, event: RuntimeEvent): Promise<void> {
    await registry.gateway.routeDaemonFrame(machineId, {
      type: 'runtimeEvent',
      sessionId,
      deliveryId: `follow-${++deliveries}`,
      event,
    })
  }

  /** The store's items of the session, in seq order: what the window must equal. */
  async function stored(sessionId: SessionId): Promise<[string, string][]> {
    const page = await store.chatItems.newest(sessionId, 2_000)
    return page.items.map((entry) => [entry.item.id, entry.item.text])
  }

  /** The chat's page read (`sessions.transcriptRead`). */
  async function page(request: TranscriptReadRequest): Promise<TranscriptPage> {
    return await registry.services.transcripts.read(request, reader, { positions: true })
  }

  /**
   * A client app: the production hub, over sockets the test can drop. Every socket it opens is
   * a new connection of the server's client gateway.
   */
  function client() {
    const frames: ServerMessage[] = []
    let current: Socket | undefined
    const hub = new SocketHub({
      url: 'ws://follow.test',
      makeSocket: () => {
        const socket = new Socket((from, msg) => {
          void registry.clientGateway.routeClientFrame(from.clientId, msg)
        })
        socket.clientId = attachTestClient(registry.clientGateway, (msg) => {
          frames.push(msg)
          socket.deliver(msg)
        })
        current = socket
        queueMicrotask(() => {
          if (socket.closed) return
          socket.onopen?.({})
          socket.deliver({
            type: 'welcome',
            kindTokens: {},
            clientId: socket.clientId,
          } as ServerMessage)
        })
        return socket
      },
    })
    hub.connect()
    const close = () => {
      if (current) registry.clientGateway.detachClient(current.clientId)
      hub.dispose()
    }
    cleanups.push(close)
    return {
      hub,
      frames,
      close,
      /** The link drops: the server closes the connection, and the hub dials again. */
      drop() {
        if (!current) return
        registry.clientGateway.detachClient(current.clientId)
        current.close()
      },
      get connectionId() {
        return current?.clientId
      },
    }
  }

  function log(
    sessionId: SessionId,
    hub: SocketHub,
    read: (request: TranscriptReadRequest) => Promise<TranscriptPage> = page,
  ): TranscriptLog {
    const transcript = new TranscriptLog({
      sessionId,
      initialLimit: 2_000,
      source: {
        read,
        follow: (id, fromRev, listener) => hub.followTranscript(id, fromRev, listener),
      },
    })
    cleanups.push(() => transcript.dispose())
    return transcript
  }

  return {
    store,
    registry,
    machineId,
    toDaemon,
    runningSession,
    send,
    stored,
    page,
    client,
    log,
  }
}

type World = Awaited<ReturnType<typeof world>>

const shown = (transcript: TranscriptLog): [string, string][] =>
  transcript.items.map((entry) => [entry.id, entry.text])

/** Wait until the window equals the store's items. */
async function matches(w: World, sessionId: SessionId, transcript: TranscriptLog, what: string) {
  await vi.waitFor(
    async () => {
      const want = await w.stored(sessionId)
      const ids = transcript.items.map((entry) => entry.id)
      expect(new Set(ids).size, `${what}: an item twice`).toBe(ids.length)
      expect(shown(transcript), what).toEqual(want)
    },
    { timeout: 3_000, interval: 5 },
  )
}

describe('open, then follow (acceptance 1)', () => {
  it('1,000 seeded runs during a running turn: the window is the store, once each, in seq order', async () => {
    const w = await world()
    const RUNS = 1_000
    const PER_SESSION = 25
    let sessionId = await w.runningSession()
    const keys: string[] = []
    for (let run = 0; run < RUNS; run++) {
      if (run > 0 && run % PER_SESSION === 0) {
        sessionId = await w.runningSession()
        keys.length = 0
      }
      const rng = random(run + 1)
      const yields = async () => {
        for (let n = Math.floor(rng() * 6); n > 0; n--) await Promise.resolve()
        if (rng() < 0.3) await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
      /** A new item, or (after the first) an item stored before, with new text. */
      const arrive = async (label: string) => {
        if (keys.length > 0 && rng() < 0.35) {
          const key = keys[Math.floor(rng() * keys.length)]!
          await w.send(sessionId, itemEvent(item(key, `${key} ${label}`)))
          return
        }
        const key = `r${run}-${label}`
        keys.push(key)
        await w.send(sessionId, itemEvent(item(key)))
      }
      // Before the open.
      for (let n = Math.floor(rng() * 3); n > 0; n--) await arrive(`before-${n}`)
      const c = w.client()
      const busy: Promise<void>[] = []
      const transcript = w.log(sessionId, c.hub, async (request) => {
        // While the page is read.
        for (let n = Math.floor(rng() * 3); n > 0; n--)
          busy.push(yields().then(() => arrive(`reading-${n}`)))
        const answer = await w.page(request)
        await yields()
        return answer
      })
      const opening = transcript.start()
      // While the page is answered, the follow is sent, caught up, and after.
      for (let n = Math.floor(rng() * 5); n > 0; n--)
        busy.push(yields().then(() => arrive(`following-${n}`)))
      await opening
      await Promise.all(busy)
      await matches(w, sessionId, transcript, `run ${run} (seed ${run + 1})`)
      transcript.dispose()
      c.close()
    }
  }, 600_000)
})

describe('changed items and a dropped link (acceptance 2)', () => {
  it('an item changed between the page and the follow shows its new content', async () => {
    const w = await world()
    const sessionId = await w.runningSession()
    await w.send(sessionId, itemEvent(item('a', 'a first')))
    await w.send(sessionId, itemEvent(item('b')))
    const c = w.client()
    const transcript = w.log(sessionId, c.hub, async (request) => {
      const answer = await w.page(request)
      // Stored after the page's snapshot, before the follow is sent.
      await w.send(sessionId, itemEvent(item('a', 'a changed')))
      return answer
    })
    await transcript.start()
    await matches(w, sessionId, transcript, 'changed between page and follow')
    expect(transcript.getItem('a')?.text).toBe('a changed')
  })

  it('an item changed while the link was down shows its new content after following', async () => {
    const w = await world()
    const sessionId = await w.runningSession()
    await w.send(sessionId, itemEvent(item('a', 'a first')))
    const c = w.client()
    const transcript = w.log(sessionId, c.hub)
    await transcript.start()
    await matches(w, sessionId, transcript, 'opened')
    const reads = vi.spyOn(w.registry.services.transcripts, 'read')
    c.drop()
    await w.send(sessionId, itemEvent(item('a', 'a changed while away')))
    await w.send(sessionId, itemEvent(item('b', 'b while away')))
    await vi.waitFor(() => expect(c.hub.connected).toBe(true), { timeout: 10_000 })
    await matches(w, sessionId, transcript, 'after the link came back')
    expect(transcript.getItem('a')?.text).toBe('a changed while away')
    // The catch-up came on the follow: nothing was read again.
    expect(reads).not.toHaveBeenCalled()
  })
})

describe('a session not in memory (acceptance 3, 4)', () => {
  async function parked(w: World): Promise<SessionId> {
    const sessionId = await w.runningSession()
    await w.send(sessionId, itemEvent(item('p1', 'stored while running')))
    await w.registry.gateway.routeDaemonFrame(w.machineId, {
      type: 'agentExit',
      sessionId,
      code: 0,
    })
    expect((await w.registry.live.sessions.hibernateSession({ sessionId })).ok).toBe(true)
    w.registry.live.sessions.residency.sweep()
    expect(w.registry.live.sessions.sessions.has(sessionId)).toBe(false)
    return sessionId
  }

  /** A running session this process does not hold, as on a process that has not loaded it. */
  async function runningOutOfMemory(w: World): Promise<SessionId> {
    const sessionId = await w.runningSession()
    await w.send(sessionId, itemEvent(item('r1', 'stored while running')))
    const sessions = w.registry.live.sessions
    const session = sessions.sessions.get(sessionId)
    if (!session) throw new Error('the running session is not resident')
    sessions.repository.evictResident(session)
    expect(sessions.sessions.has(sessionId)).toBe(false)
    return sessionId
  }

  /** Count every call of the store's event repository: following reads no event rows. */
  function countEventReads(w: World): { calls: string[]; stop(): void } {
    const events = w.store.events as unknown as Record<string, unknown>
    const calls: string[] = []
    const restore: (() => void)[] = []
    let proto: object | null = events
    const names = new Set<string>()
    while (proto && proto !== Object.prototype) {
      for (const name of Object.getOwnPropertyNames(proto)) names.add(name)
      proto = Object.getPrototypeOf(proto)
    }
    for (const name of names) {
      if (name === 'constructor') continue
      const value = events[name]
      if (typeof value !== 'function') continue
      const own = Object.hasOwn(events, name)
      events[name] = function (this: unknown, ...args: unknown[]) {
        calls.push(name)
        return (value as (...a: unknown[]) => unknown).apply(this, args)
      }
      restore.push(() => {
        if (own) events[name] = value
        else delete events[name]
      })
    }
    return {
      calls,
      stop: () => {
        for (const undo of restore) undo()
      },
    }
  }

  it('following delivers the items and later pushes; the session stays out of memory and no event rows are read', async () => {
    const w = await world()
    const sessionId = await parked(w)
    await storeChatItems(w.store, sessionId, [item('p2', 'copied up later')])
    const sessions = w.registry.live.sessions
    const c = w.client()
    await vi.waitFor(() => expect(c.hub.connected).toBe(true))
    // From here on: the page and the follow.
    const acquire = vi.spyOn(sessions.residency, 'acquire')
    const ensure = vi.spyOn(sessions.residency, 'ensure')
    const eventReads = countEventReads(w)
    const transcript = w.log(sessionId, c.hub)
    try {
      await transcript.start()
      await matches(w, sessionId, transcript, 'parked, opened')
      await vi.waitFor(() =>
        expect(c.frames.some((frame) => frame.type === 'transcriptFollowing')).toBe(true),
      )
      expect(eventReads.calls).toEqual([])
      expect(acquire).not.toHaveBeenCalled()
      expect(ensure).not.toHaveBeenCalled()
      expect(sessions.sessions.has(sessionId)).toBe(false)
    } finally {
      eventReads.stop()
    }
    // A later item reaches the follower; the session is not kept in memory for it.
    await storeChatItems(w.store, sessionId, [item('p3', 'stored later')])
    await w.send(sessionId, itemEvent(item('p4', 'sent later')))
    await vi.waitFor(() => expect(transcript.getItem('p4')?.text).toBe('sent later'))
    expect(sessions.sessions.has(sessionId)).toBe(false)
  })

  it('a followed session not in memory shows text being written; the machine is asked for fine detail once', async () => {
    const w = await world()
    const sessionId = await runningOutOfMemory(w)
    const sessions = w.registry.live.sessions
    const acquire = vi.spyOn(sessions.residency, 'acquire')
    const ensure = vi.spyOn(sessions.residency, 'ensure')
    const watches = () =>
      w.toDaemon.filter((frame) => frame.type === 'runtimeWatch' && frame.sessionId === sessionId)
    const first = w.client()
    const second = w.client()
    await w.log(sessionId, first.hub).start()
    await w.log(sessionId, second.hub).start()
    await vi.waitFor(() =>
      expect(watches()).toEqual([{ type: 'runtimeWatch', sessionId, level: 'fine' }]),
    )
    // Following loaded nothing. (The gate loads the session for the turn's events below: storing
    // events is its work, not the follow's.)
    expect(acquire).not.toHaveBeenCalled()
    expect(ensure).not.toHaveBeenCalled()
    expect(sessions.sessions.has(sessionId)).toBe(false)
    // The turn's text as it is written: fine events, live only.
    const envelope = () => {
      cursorSeq += 1
      return {
        at: new Date(BASE + cursorSeq).toISOString(),
        provenance: 'live',
        cursor: { segmentId: 'follow', components: { seq: cursorSeq } },
        observerGeneration: 1,
        turnEpoch: 2,
      }
    }
    await w.send(sessionId, {
      ...envelope(),
      t: 'turn',
      ev: { ev: 'started', turnEpoch: 2, origin: 'human' },
    } as RuntimeEvent)
    await w.send(sessionId, {
      ...envelope(),
      t: 'item',
      item: { kind: 'delta', itemId: 'answer', offset: 0, textDelta: 'being written' },
    } as RuntimeEvent)
    await vi.waitFor(
      () => {
        for (const c of [first, second]) {
          const previews = c.frames.filter((frame) => frame.type === 'turnPreview')
          expect(JSON.stringify(previews.at(-1))).toContain('being written')
        }
      },
      { timeout: 3_000 },
    )
    expect(watches()).toHaveLength(1)
    // The last follower leaves: coarse again.
    first.close()
    second.close()
    await vi.waitFor(() =>
      expect(watches().at(-1)).toEqual({ type: 'runtimeWatch', sessionId, level: 'coarse' }),
    )
  })
})

describe('far behind, and pushes during the catch-up (acceptance 5, 6)', () => {
  it('more than 500 behind is told to read again, then follows correctly; no frame over 1 MiB', async () => {
    const w = await world()
    const sessionId = await w.runningSession()
    await w.send(sessionId, itemEvent(item('first')))
    const c = w.client()
    const transcript = w.log(sessionId, c.hub)
    await transcript.start()
    await matches(w, sessionId, transcript, 'opened')
    c.drop()
    // Away for more than 500 items, some of them large.
    const big = 'z'.repeat(8_000)
    for (let n = 0; n < TRANSCRIPT_FOLLOW_MAX_ITEMS + 20; n++)
      await storeChatItems(w.store, sessionId, [
        item(`away-${n}`, n % 50 === 0 ? big : `away ${n}`),
      ])
    const reads = vi.spyOn(w.registry.services.transcripts, 'read')
    await vi.waitFor(() => expect(c.hub.connected).toBe(true), { timeout: 10_000 })
    await vi.waitFor(
      () => expect(c.frames.some((frame) => frame.type === 'transcriptReread')).toBe(true),
      { timeout: 3_000 },
    )
    await matches(w, sessionId, transcript, 'after the reread')
    expect(reads).toHaveBeenCalledTimes(1)
    // And it follows on from the new page's rev.
    await w.send(sessionId, itemEvent(item('after')))
    await matches(w, sessionId, transcript, 'after the reread, a push')
    for (const frame of c.frames)
      expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(
        TRANSCRIPT_FOLLOW_FRAME_BYTES,
      )
  })

  it('an item committed during the catch-up read arrives once, after it', async () => {
    const w = await world()
    const sessionId = await w.runningSession()
    await w.send(sessionId, itemEvent(item('a')))
    // Hold the follow's store read until an item is committed meanwhile.
    const follow = w.store.chatItems.follow.bind(w.store.chatItems)
    let committed: Promise<void> | undefined
    vi.spyOn(w.store.chatItems, 'follow').mockImplementation(async (...args) => {
      const answer = await follow(...args)
      committed ??= w.send(sessionId, itemEvent(item('during')))
      await committed
      return answer
    })
    const c = w.client()
    const transcript = w.log(sessionId, c.hub)
    await transcript.start()
    await vi.waitFor(() => expect(committed).toBeDefined())
    await committed
    await matches(w, sessionId, transcript, 'committed during the catch-up')
    const sent = c.frames.flatMap((frame) =>
      frame.type === 'transcriptItems' ? frame.items.map((entry) => entry.id) : [],
    )
    expect(sent.filter((id) => id === 'during')).toEqual(['during'])
    const following = c.frames.findIndex((frame) => frame.type === 'transcriptFollowing')
    const during = c.frames.findIndex(
      (frame) => frame.type === 'transcriptItems' && frame.items.some((e) => e.id === 'during'),
    )
    expect(during).toBeGreaterThan(following)
  })

  it('pushes go out in commit order, one rev after the other (the per-session queue)', async () => {
    const w = await world()
    const sessionId = await w.runningSession()
    const c = w.client()
    const transcript = w.log(sessionId, c.hub)
    await transcript.start()
    await vi.waitFor(() =>
      expect(c.frames.some((frame) => frame.type === 'transcriptFollowing')).toBe(true),
    )
    // Many machine frames at once: the gateway runs one session's slices in order.
    await Promise.all(
      Array.from({ length: 60 }, (_, n) =>
        w.send(sessionId, itemEvent(item(n % 7 === 0 && n > 0 ? `k${n - 7}` : `k${n}`, `v${n}`))),
      ),
    )
    await matches(w, sessionId, transcript, 'concurrent arrivals')
    const revs = c.frames.flatMap((frame) =>
      frame.type === 'transcriptItems' ? frame.items.map((entry) => entry.rev ?? 0) : [],
    )
    for (let n = 1; n < revs.length; n++) expect(revs[n]).toBe(revs[n - 1]! + 1)
  })
})
