import { reaction } from 'mobx'
import { TranscriptLog, type TranscriptLogOptions } from './transcript-log'

const createTranscriptLog = (options: TranscriptLogOptions) => new TranscriptLog(options)

import {
  fakeTranscriptCache,
  storedReadSettled,
} from '@podium/client-core/test-support/transcript-cache'
import { asSessionId, type TranscriptItem } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import {
  mergeTranscriptFrame,
  TRANSCRIPT_BEHIND_AFTER_MS,
  type TranscriptFollowEvent,
  type TranscriptPage,
  type TranscriptReadRequest,
} from '../transcript/contracts'

function item(id: string, cursor: string, text = id): TranscriptItem {
  return { id, cursor, role: 'assistant', text }
}

/** An item with its place and version in the server's item store (POD-9057). */
function stored(id: string, seq: number, rev = seq, text = id): TranscriptItem {
  return { id, cursor: `c${seq}`, role: 'assistant', text, seq, rev }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (cause: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

function source() {
  const reads: TranscriptReadRequest[] = []
  const pending: Array<ReturnType<typeof deferred<TranscriptPage>>> = []
  let subscriber: ((event: TranscriptFollowEvent) => void) | undefined
  let heldRev: (() => number) | undefined
  /** The rev of each follow sent: the first one and every refollow. */
  const follows: number[] = []
  const follow = vi.fn(
    (
      _sessionId: ReturnType<typeof asSessionId>,
      fromRev: () => number,
      listener: (event: TranscriptFollowEvent) => void,
    ) => {
      subscriber = listener
      heldRev = fromRev
      follows.push(fromRev())
      listener({ kind: 'subscribing' })
      return {
        refollow: () => {
          follows.push(fromRev())
          listener({ kind: 'subscribing' })
        },
        close: () => {
          if (subscriber === listener) subscriber = undefined
        },
      }
    },
  )
  return {
    reads,
    pending,
    follows,
    port: {
      read(request: TranscriptReadRequest) {
        reads.push(request)
        const next = deferred<TranscriptPage>()
        pending.push(next)
        return next.promise
      },
      follow,
    },
    /** Items on the follow; the catch-up is done first, so these are pushes. */
    emit(items: TranscriptItem[]) {
      subscriber?.({ kind: 'items', items })
    },
    following(rev = heldRev?.() ?? 0) {
      subscriber?.({ kind: 'following', rev })
    },
    reread() {
      subscriber?.({ kind: 'reread' })
    },
  }
}

const clients = [
  { name: 'desktop', initialLimit: 200, pageLimit: 400 },
  { name: 'ios', initialLimit: 80, pageLimit: 80 },
] as const

describe.each(clients)('$name transcript contract', ({ initialLimit, pageLimit }) => {
  it('bounds a marathon live window, updates retained ids, and recovers trimmed history by its native anchor', async () => {
    const io = source()
    let reading = false
    const cache = fakeTranscriptCache()
    const controller = createTranscriptLog({
      sessionId: asSessionId('s1'),
      source: io.port,
      initialLimit,
      pageLimit,
      retainHistory: () => reading,
      cache,
    })
    const all = Array.from({ length: 10_000 }, (_, index) =>
      item(`row-${index}`, `cursor-${index}`),
    )
    const starting = controller.start()
    await storedReadSettled()
    io.pending[0]?.resolve({
      items: all.slice(0, initialLimit),
      head: 'authority-head',
      hasMore: false,
    })
    await starting
    io.emit(all.slice(initialLimit, initialLimit + 1))
    expect(controller.head).toBe('authority-head')
    for (let offset = initialLimit + 1; offset < all.length; offset += 11) {
      io.emit(all.slice(offset, offset + 11))
      expect(controller.items.length).toBeLessThanOrEqual(initialLimit * 2)
    }
    const first = 10_000 - initialLimit * 2
    expect(controller.items).toEqual(all.slice(first))
    expect(controller).toMatchObject({ head: `cursor-${first}`, hasMoreOlder: true })
    expect(cache.lastWindow()).toHaveLength(initialLimit * 2)
    io.emit([item(`row-${first}`, `cursor-${first}`, 'updated retained row')])
    expect(controller.items[0]?.text).toBe('updated retained row')
    reading = true
    const older = controller.loadOlder()
    await storedReadSettled()
    expect(io.reads[1]?.anchor).toBe(`cursor-${first}`)
    io.pending[1]?.resolve({
      items: all.slice(first - pageLimit, first),
      head: `cursor-${first - pageLimit}`,
      hasMore: true,
    })
    expect(await older).toBe(true)
    const heldHead = controller.items[0]
    io.emit([item('newest', 'cursor-10000')])
    expect(controller.items[0]).toBe(heldHead)
    reading = false
    io.emit([item('newer', 'cursor-10001')])
    expect(controller.items).toHaveLength(initialLimit * 2)
    expect(controller.items.at(-1)?.id).toBe('newer')
    controller.dispose()
  })
  it('hydrates cache, reads, pages, replaces a same-id record, and writes through', async () => {
    const io = source()
    const cache = fakeTranscriptCache({ items: [item('cached', 'c1', 'saved')], savedAt: 10 })
    const controller = createTranscriptLog({
      sessionId: asSessionId('s1'),
      source: io.port,
      initialLimit,
      pageLimit,
      cache,
    })

    const starting = controller.start()
    await storedReadSettled()
    expect(controller).toMatchObject({
      items: [item('cached', 'c1', 'saved')],
      subscriptionHealthy: false,
      freshness: 'checking',
      initialLoaded: false,
    })
    expect(io.reads[0]).toMatchObject({ limit: initialLimit })
    io.pending[0]?.resolve({
      items: [item('a', 'c1'), item('tail', 'c2', 'partial')],
      head: 'c1',
      tail: 'c2',
      hasMore: true,
    })
    await starting
    expect(controller.subscriptionHealthy).toBe(true)
    expect(io.port.follow).toHaveBeenCalledWith(
      asSessionId('s1'),
      expect.any(Function),
      expect.any(Function),
    )

    io.emit([item('tail', 'c2-updated', 'complete')])
    expect(controller.items.map((entry) => entry.text)).toEqual(['a', 'complete'])

    const paging = controller.loadOlder()
    await storedReadSettled()
    expect(io.reads[1]).toMatchObject({ anchor: 'c1', limit: pageLimit })
    io.pending[1]?.resolve({
      items: [item('older', 'c0'), item('a', 'c1-history')],
      head: 'c0',
      tail: 'c1',
      hasMore: false,
    })
    await paging
    expect(controller.items.map((entry) => entry.cursor)).toEqual(['c0', 'c1', 'c2-updated'])
    expect(cache.writes.length).toBeGreaterThan(0)
    controller.dispose()
  })

  it('rejects an older page after a newest-window replacement', async () => {
    const io = source()
    const controller = createTranscriptLog({
      sessionId: asSessionId('s1'),
      source: io.port,
      initialLimit,
      pageLimit,
    })
    const starting = controller.start()
    io.pending[0]?.resolve({ items: [item('a', 'c2')], head: 'c2', tail: 'c2', hasMore: true })
    await starting

    const older = controller.loadOlder()
    const refresh = controller.refresh()
    io.pending[2]?.resolve({ items: [item('new', 'c9')], head: 'c9', tail: 'c9', hasMore: false })
    await refresh
    io.pending[1]?.resolve({ items: [item('stale', 'c1')], head: 'c1', tail: 'c1', hasMore: false })
    expect(await older).toBe(false)
    expect(controller.items).toEqual([item('new', 'c9')])
    controller.dispose()
  })
})

describe('transcript lifecycle boundaries', () => {
  it('retains the reading prefix and paging cursor across refresh, then trims when released', async () => {
    const io = source()
    let reading = true
    const controller = createTranscriptLog({
      sessionId: asSessionId('s1'),
      source: io.port,
      retainHistory: () => reading,
    })
    const starting = controller.start()
    io.pending[0]?.resolve({
      items: [item('old', 'c1'), item('tail', 'c2')],
      head: 'h1',
      tail: 'h2',
      hasMore: true,
    })
    await starting
    const refresh = controller.refresh()
    io.pending[1]?.resolve({
      items: [item('tail', 'c2', 'updated'), item('new', 'c3')],
      head: 'h2',
      tail: 'h3',
      hasMore: false,
    })
    await refresh
    expect(controller).toMatchObject({
      items: [item('old', 'c1'), item('tail', 'c2', 'updated'), item('new', 'c3')],
      head: 'h1',
      hasMoreOlder: true,
    })
    reading = false
    const resumed = controller.refresh()
    io.pending[2]?.resolve({ items: [item('new', 'c3')], head: 'h3', tail: 'h3', hasMore: true })
    await resumed
    expect(controller.items).toEqual([item('new', 'c3')])
    controller.dispose()
  })

  it('lets a retained-prefix refresh coexist with an older page in flight', async () => {
    const io = source()
    const controller = createTranscriptLog({
      sessionId: asSessionId('s1'),
      source: io.port,
      retainHistory: () => true,
    })
    const starting = controller.start()
    io.pending[0]?.resolve({ items: [item('tail', 'c2')], head: 'h2', tail: 'h2', hasMore: true })
    await starting
    const older = controller.loadOlder()
    const refreshed = controller.refresh()
    io.pending[2]?.resolve({ items: [item('new', 'c3')], head: 'h3', tail: 'h3', hasMore: true })
    await refreshed
    expect(controller.loadingOlder).toBe(true)
    io.pending[1]?.resolve({ items: [item('old', 'c1')], head: 'h1', tail: 'h1', hasMore: false })
    expect(await older).toBe(true)
    expect(controller.items.map((entry) => entry.id)).toEqual(['old', 'tail', 'new'])
    controller.dispose()
  })

  it('honors an explicit source reset even while retaining history', async () => {
    const io = source()
    const controller = createTranscriptLog({
      sessionId: asSessionId('s1'),
      source: io.port,
      retainHistory: () => true,
    })
    const starting = controller.start()
    io.pending[0]?.resolve({ items: [item('old', 'c1')], head: 'h1', tail: 'h1', hasMore: true })
    await starting
    const reset = controller.refresh()
    io.pending[1]?.resolve({
      items: [item('replacement', 'c1')],
      head: 'new-head',
      tail: 'new-tail',
      hasMore: false,
      reset: true,
    })
    await reset
    expect(controller).toMatchObject({
      items: [item('replacement', 'c1')],
      head: 'new-head',
      hasMoreOlder: false,
    })
    controller.dispose()
  })

  it('restarts cleanly after an adapter effect releases its resources', async () => {
    const io = source()
    const controller = createTranscriptLog({
      sessionId: asSessionId('s1'),
      source: io.port,
    })

    const rehearsed = controller.start()
    controller.stop()
    const mounted = controller.start()
    expect(io.reads).toHaveLength(2)

    io.pending[0]?.resolve({
      items: [item('stale', 'c1')],
      head: 'c1',
      tail: 'c1',
      hasMore: false,
    })
    io.pending[1]?.resolve({
      items: [item('mounted', 'c2')],
      head: 'c2',
      tail: 'c2',
      hasMore: false,
    })
    await Promise.all([rehearsed, mounted])

    expect(controller).toMatchObject({
      items: [item('mounted', 'c2')],
      initialLoaded: true,
    })
    expect(io.port.follow).toHaveBeenCalledTimes(1)
    controller.dispose()
  })

  it('refreshes on reconnect and drops the pre-reconnect result', async () => {
    const io = source()
    let connected = false
    let connectionListener: ((next: boolean) => void) | undefined
    const controller = createTranscriptLog({
      sessionId: asSessionId('s1'),
      source: io.port,
      connection: {
        connected: () => connected,
        subscribe(listener) {
          connectionListener = listener
          return () => {
            connectionListener = undefined
          }
        },
      },
    })
    const starting = controller.start()
    connected = true
    connectionListener?.(true)
    io.pending[1]?.resolve({ items: [item('fresh', 'c2')], head: 'c2', tail: 'c2', hasMore: false })
    await Promise.resolve()
    io.pending[0]?.resolve({ items: [item('stale', 'c1')], head: 'c1', tail: 'c1', hasMore: false })
    await starting
    expect(controller.items).toEqual([item('fresh', 'c2')])
    controller.dispose()
  })

  it('ignores a stale initial failure after reconnect succeeds', async () => {
    const io = source()
    let connected = false
    let connectionListener: ((next: boolean) => void) | undefined
    const controller = createTranscriptLog({
      sessionId: asSessionId('s1'),
      source: io.port,
      cache: fakeTranscriptCache({ items: [item('saved', 'c0')], savedAt: 42 }),
      connection: {
        connected: () => connected,
        subscribe(listener) {
          connectionListener = listener
          return () => {
            connectionListener = undefined
          }
        },
      },
    })
    const starting = controller.start()
    connected = true
    connectionListener?.(true)
    await storedReadSettled()
    io.pending[1]?.resolve({
      items: [item('fresh', 'c2')],
      head: 'c2',
      tail: 'c2',
      hasMore: true,
    })
    await Promise.resolve()
    io.pending[0]?.reject(new Error('stale offline failure'))
    await starting
    expect(controller).toMatchObject({
      items: [item('fresh', 'c2')],
      hasMoreOlder: true,
      offlineAsOf: null,
    })
    expect(io.port.follow).toHaveBeenCalledTimes(1)
    controller.dispose()
  })

  it('reads immediately and follows before graph work even when storage stalls', async () => {
    const io = source()
    const disk = deferred<{ items: TranscriptItem[]; savedAt: number }>()
    const cache = fakeTranscriptCache()
    const followsAtChange: number[][] = []
    const controller = createTranscriptLog({
      sessionId: asSessionId('s1'),
      source: io.port,
      cache: { ...cache, load: () => disk.promise },
      onChange: () => followsAtChange.push([...io.follows]),
    })
    const starting = controller.start()
    expect(io.reads).toHaveLength(1)
    const fresh = stored('fresh', 7)
    io.pending[0]?.resolve({ items: [fresh], hasMore: false, rev: 7 })
    await starting
    expect(controller.storedSettled).toBe(false)
    expect(followsAtChange).toEqual([[7]])
    expect(cache.writes).toHaveLength(0)
    disk.resolve({ items: [stored('old', 1)], savedAt: 42 })
    await storedReadSettled()
    expect(controller.items).toEqual([fresh])
    expect(cache.lastWindow()).toEqual([fresh])
    controller.dispose()
  })

  it('waits for pending storage when the network fails first', async () => {
    const io = source()
    const disk = deferred<{ items: TranscriptItem[]; savedAt: number }>()
    const controller = createTranscriptLog({
      sessionId: asSessionId('s1'),
      source: io.port,
      cache: { ...fakeTranscriptCache(), load: () => disk.promise },
    })
    const starting = controller.start()
    io.pending[0]?.reject(new Error('offline'))
    await storedReadSettled()
    expect(controller.initialLoaded).toBe(false)
    const saved = stored('saved', 1)
    disk.resolve({ items: [saved], savedAt: 42 })
    await starting
    expect(controller).toMatchObject({ items: [saved], freshness: 'saved', offlineAsOf: 42 })
    expect(io.follows).toEqual([])
    controller.dispose()
  })

  it('keeps a cached window and marks it saved when the read fails', async () => {
    const io = source()
    const controller = createTranscriptLog({
      sessionId: asSessionId('s1'),
      source: io.port,
      cache: fakeTranscriptCache({ items: [item('a', 'c1')], savedAt: 42 }),
    })
    const starting = controller.start()
    await storedReadSettled()
    io.pending[0]?.reject(new Error('offline'))
    await starting
    expect(controller).toMatchObject({
      items: [item('a', 'c1')],
      initialLoaded: true,
      freshness: 'saved',
      offlineAsOf: 42,
    })
    controller.dispose()
  })

  it('places new items by seq and replaces repeated ids', () => {
    const held = [stored('answer', 9, 9, 'answer')]
    const merged = mergeTranscriptFrame(held, [
      stored('prompt', 1, 1, 'prompt'),
      stored('answer', 9, 10, 'answer complete'),
    ])
    expect(merged.map((entry) => entry.text)).toEqual(['prompt', 'answer complete'])
  })

  it('invalidates an in-flight read when a reset starts its replacement', async () => {
    const io = source()
    const controller = createTranscriptLog({
      sessionId: asSessionId('s1'),
      source: io.port,
    })
    const starting = controller.start()
    io.pending[0]?.resolve({ items: [item('a', 'c1')], head: 'c1', tail: 'c1', hasMore: false })
    await starting

    const stale = controller.refresh({ disclose: true })
    io.reread()
    io.pending[2]?.resolve({ items: [item('fresh', 'c3')], head: 'c3', tail: 'c3', hasMore: false })
    await Promise.resolve()
    io.pending[1]?.resolve({ items: [item('stale', 'c2')], head: 'c2', tail: 'c2', hasMore: false })
    expect(await stale).toBe(false)
    await Promise.resolve()
    expect(controller.items).toEqual([item('fresh', 'c3')])
    controller.dispose()
  })

  it('keeps cache freshness visible until the consumer marks the new graph rendered', async () => {
    const io = source()
    const controller = createTranscriptLog({
      sessionId: asSessionId('s1'),
      source: io.port,
      cache: fakeTranscriptCache({ items: [item('saved', 'c1')], savedAt: 42 }),
    })
    const starting = controller.start()
    await storedReadSettled()
    expect(controller.freshness).toBe('checking')
    io.pending[0]?.resolve({
      items: [item('fresh', 'c2')],
      head: 'c2',
      tail: 'c2',
      hasMore: false,
    })
    await starting
    expect(controller.freshness).toBe('rendering')
    controller.markRendered()
    expect(controller.freshness).toBeNull()
    controller.dispose()
  })
})

describe('history paging and reset boundaries', () => {
  it('uses page cursors for paging and follows from the page rev', async () => {
    const io = source()
    const controller = createTranscriptLog({ sessionId: asSessionId('s1'), source: io.port })
    const starting = controller.start()
    io.pending[0]?.resolve({
      items: [item('new', 'native-new')],
      head: 'history-new',
      tail: 'history-tail',
      hasMore: true,
      rev: 7,
    })
    await starting
    expect(io.follows).toEqual([7])
    const first = controller.loadOlder()
    expect(io.reads[1]?.anchor).toBe('history-new')
    io.pending[1]?.resolve({
      items: [item('older', 'native-old')],
      head: 'history-old',
      tail: 'history-old',
      hasMore: true,
    })
    await first
    const second = controller.loadOlder()
    expect(io.reads[2]?.anchor).toBe('history-old')
    io.pending[2]?.resolve({ items: [], hasMore: false })
    await second
    controller.dispose()
  })

  it('an empty reset removes held rows and saved rows even when refresh fails', async () => {
    const io = source()
    const cache = fakeTranscriptCache()
    const controller = createTranscriptLog({
      sessionId: asSessionId('s1'),
      source: io.port,
      cache,
    })
    const starting = controller.start()
    await storedReadSettled()
    io.pending[0]?.resolve({ items: [item('stale', 'native-old')], hasMore: false })
    await starting
    controller.merge([], { reset: true })
    expect(controller.items).toEqual([])
    expect(cache.writes.at(-1)).toEqual({
      sessionId: asSessionId('s1'),
      items: [],
      options: { replace: true },
    })
    io.pending[1]?.reject(new Error('offline'))
    await Promise.resolve()
    await Promise.resolve()
    expect(controller.items).toEqual([])
    controller.dispose()
  })
})

it('replaces a live window when paging switches to archive history', async () => {
  const io = source()
  const controller = createTranscriptLog({ sessionId: asSessionId('s1'), source: io.port })
  const starting = controller.start()
  io.pending[0]?.resolve({
    items: [item('live', 'native-live')],
    head: 'native-window-head',
    hasMore: true,
  })
  await starting
  const older = controller.loadOlder()
  io.pending[1]?.resolve({
    reset: true,
    items: [item('archived', 'archive-item')],
    head: 'archive-head',
    tail: 'archive-tail',
    hasMore: true,
  })
  await older
  expect(controller).toMatchObject({
    items: [item('archived', 'archive-item')],
    head: 'archive-head',
    hasMoreOlder: true,
  })
  controller.dispose()
})

describe('following from the held rev (POD-9057)', () => {
  async function opened(page: TranscriptPage, connected = true) {
    const io = source()
    let online = connected
    let connectionListener: ((next: boolean) => void) | undefined
    const controller = createTranscriptLog({
      sessionId: asSessionId('s1'),
      source: io.port,
      connection: {
        connected: () => online,
        subscribe(listener) {
          connectionListener = listener
          return () => {
            connectionListener = undefined
          }
        },
      },
    })
    const starting = controller.start()
    io.pending[0]?.resolve(page)
    await starting
    return {
      io,
      controller,
      setConnected(next: boolean) {
        online = next
        connectionListener?.(next)
      },
    }
  }

  it('an open idle chat reads nothing and probes nothing for ten minutes', async () => {
    vi.useFakeTimers()
    const { io, controller } = await opened({ items: [stored('a', 1)], hasMore: false, rev: 1 })
    try {
      io.following(1)
      const reads = io.reads.length
      const follows = io.follows.length
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(io.reads).toHaveLength(reads)
      expect(io.follows).toHaveLength(follows)
    } finally {
      controller.dispose()
      vi.useRealTimers()
    }
  })

  it('takes pushes in rev order and follows again from the held rev on a gap', async () => {
    const { io, controller } = await opened({ items: [stored('a', 1)], hasMore: false, rev: 1 })
    try {
      io.emit([stored('b', 2)])
      io.following(2)
      expect(controller.items.map((entry) => entry.id)).toEqual(['a', 'b'])
      io.emit([stored('c', 3)])
      expect(io.follows).toEqual([1])
      io.emit([stored('e', 5)])
      expect(io.follows).toEqual([1, 3])
      // The catch-up sends what was missed; the items take their places by seq.
      io.emit([stored('d', 4), stored('e', 5)])
      io.following(5)
      expect(controller.items.map((entry) => entry.id)).toEqual(['a', 'b', 'c', 'd', 'e'])
    } finally {
      controller.dispose()
    }
  })

  it('an item changed while away shows its new content and never goes back', async () => {
    const { io, controller } = await opened({
      items: [stored('a', 1), stored('b', 2)],
      hasMore: false,
      rev: 2,
    })
    try {
      io.emit([stored('a', 1, 3, 'a changed')])
      io.following(3)
      expect(controller.items.map((entry) => entry.text)).toEqual(['a changed', 'b'])
      // An older version of a held item (a page read before the change) does not win.
      controller.merge([stored('a', 1, 1, 'a')])
      expect(controller.items[0]?.text).toBe('a changed')
    } finally {
      controller.dispose()
    }
  })

  it('a reread reads the newest page and follows from its rev', async () => {
    const { io, controller } = await opened({ items: [stored('a', 1)], hasMore: false, rev: 1 })
    try {
      io.reread()
      io.pending[1]?.resolve({ items: [stored('a', 1), stored('z', 900)], hasMore: true, rev: 900 })
      await Promise.resolve()
      await Promise.resolve()
      expect(controller.items.map((entry) => entry.id)).toEqual(['a', 'z'])
      expect(io.follows).toEqual([1, 900])
    } finally {
      controller.dispose()
    }
  })

  it('a newest page keeps an item pushed after the rows it holds', async () => {
    const { io, controller } = await opened({ items: [stored('a', 1)], hasMore: false, rev: 1 })
    try {
      io.following(1)
      const refreshed = controller.refresh()
      io.emit([stored('b', 2)])
      io.pending[1]?.resolve({ items: [stored('a', 1)], hasMore: false, rev: 1 })
      await refreshed
      expect(controller.items.map((entry) => entry.id)).toEqual(['a', 'b'])
    } finally {
      controller.dispose()
    }
  })

  it('says it is behind after the connection is down 5 s, until the follow caught up', async () => {
    vi.useFakeTimers()
    const { io, controller, setConnected } = await opened({
      items: [stored('a', 1)],
      hasMore: false,
      rev: 1,
    })
    try {
      io.following(1)
      const downAt = Date.now()
      setConnected(false)
      await vi.advanceTimersByTimeAsync(TRANSCRIPT_BEHIND_AFTER_MS - 1)
      expect(controller.behindSince).toBeNull()
      await vi.advanceTimersByTimeAsync(1)
      expect(controller.behindSince).toBe(downAt)
      setConnected(true)
      expect(controller.behindSince).toBe(downAt)
      io.following(1)
      expect(controller.behindSince).toBeNull()
      // A short drop says nothing.
      setConnected(false)
      await vi.advanceTimersByTimeAsync(TRANSCRIPT_BEHIND_AFTER_MS - 1)
      setConnected(true)
      await vi.advanceTimersByTimeAsync(TRANSCRIPT_BEHIND_AFTER_MS)
      expect(controller.behindSince).toBeNull()
    } finally {
      controller.dispose()
      vi.useRealTimers()
    }
  })
})

it('keeps an addressed boundary through stream and newest-read trimming, then applies the normal cap again', async () => {
  let keep: string | undefined = 'i2'
  let page: TranscriptPage = {
    items: [item('i6', 'c6'), item('i7', 'c7'), item('i8', 'c8')],
    hasMore: true,
  }
  const log = new TranscriptLog({
    sessionId: asSessionId('boundary'),
    initialLimit: 2,
    source: { read: async () => page, follow: () => ({ refollow() {}, close() {} }) },
    cache: fakeTranscriptCache({
      items: Array.from({ length: 6 }, (_, n) => item(`i${n}`, `c${n}`)),
      savedAt: 0,
    }),
    retainFrom: () => keep,
  })
  try {
    await storedReadSettled()
    log.merge([item('i6', 'c6')])
    expect([...log.ids]).toEqual(['i2', 'i3', 'i4', 'i5', 'i6'])
    await log.refresh()
    expect([...log.ids]).toEqual(['i2', 'i3', 'i4', 'i5', 'i6', 'i7', 'i8'])
    keep = undefined
    log.merge([item('i9', 'c9')])
    expect([...log.ids]).toEqual(['i6', 'i7', 'i8', 'i9'])
    // A reset is authoritative, even while a caller names the old boundary.
    keep = 'i6'
    page = { items: [item('replacement', 'r1')], hasMore: false, reset: true }
    await log.refresh()
    expect([...log.ids]).toEqual(['replacement'])
  } finally {
    log.dispose()
  }
})

describe('history that arrives while the chat is open (POD-9195)', () => {
  async function opened(page: TranscriptPage) {
    const io = source()
    const log = createTranscriptLog({ sessionId: asSessionId('s1'), source: io.port })
    const starting = log.start()
    io.pending[0]?.resolve(page)
    await starting
    return { io, log }
  }

  it('pages back again from the oldest message once the history is stored', async () => {
    const { io, log } = await opened({
      items: [stored('a', 1)],
      head: 's:1',
      hasMore: false,
      rev: 1,
      historyState: null,
    })
    expect(log.hasMoreOlder).toBe(false)
    expect(log.historyStored()).toBe(true)
    expect(log.hasMoreOlder).toBe(true)
    const older = log.loadOlder()
    expect(io.reads[1]).toMatchObject({ anchor: 's:1', direction: 'before' })
    io.pending[1]?.resolve({
      items: [stored('y', -1, 0), stored('z', 0, 0)],
      head: 's:-1',
      hasMore: false,
      rev: 1,
      historyState: 'done',
    })
    expect(await older).toBe(true)
    expect(log.items.map((held) => held.id)).toEqual(['y', 'z', 'a'])
    expect(log.hasMoreOlder).toBe(false)
    // Said again (a record sent twice), it asks nothing more.
    expect(log.historyStored()).toBe(false)
    expect(log.hasMoreOlder).toBe(false)
    log.dispose()
  })

  it('reads an empty chat again', async () => {
    const { io, log } = await opened({ items: [], hasMore: false, rev: 0, historyState: null })
    expect(log.historyStored()).toBe(false)
    expect(io.reads).toHaveLength(2)
    io.pending[1]?.resolve({
      items: [stored('z', 0, 0)],
      head: 's:0',
      hasMore: false,
      rev: 0,
      historyState: 'done',
    })
    await vi.waitFor(() => expect(log.items.map((held) => held.id)).toEqual(['z']))
    log.dispose()
  })

  it('reads an empty chat again whose machine had no history, once the server filled it (POD-9204)', async () => {
    const { io, log } = await opened({ items: [], hasMore: false, rev: 0, historyState: 'none' })
    expect(log.hasMoreOlder).toBe(false)
    log.historyStored()
    expect(io.reads).toHaveLength(2)
    io.pending[1]?.resolve({
      items: [stored('z', 0, 0)],
      head: 's:0',
      hasMore: false,
      rev: 0,
      historyState: 'done',
    })
    await vi.waitFor(() => expect(log.items.map((held) => held.id)).toEqual(['z']))
    log.dispose()
  })

  it('a page read before the history was stored does not end the chat', async () => {
    const io = source()
    const log = createTranscriptLog({ sessionId: asSessionId('s1'), source: io.port })
    const starting = log.start()
    // The record says so while the first page, read just before, is still on its way.
    expect(log.historyStored()).toBe(false)
    io.pending[0]?.resolve({
      items: [stored('a', 1)],
      head: 's:1',
      hasMore: false,
      rev: 1,
      historyState: null,
    })
    await starting
    expect(log.hasMoreOlder).toBe(true)
    log.dispose()
  })

  it('a chat whose page already holds the history stays at its end', async () => {
    const { log } = await opened({
      items: [stored('a', 1)],
      head: 's:1',
      hasMore: false,
      rev: 1,
      historyState: 'done',
    })
    expect(log.historyStored()).toBe(false)
    expect(log.hasMoreOlder).toBe(false)
    log.dispose()
  })

  it('a chat opened without a connection pages back once it is read, though the reader reads up', async () => {
    const io = source()
    const cache = fakeTranscriptCache({ items: [stored('b', 2), stored('c', 3)], savedAt: 42 })
    let connected = false
    let listener: ((next: boolean) => void) | undefined
    const log = createTranscriptLog({
      sessionId: asSessionId('s1'),
      source: io.port,
      cache,
      retainHistory: () => true,
      connection: {
        connected: () => connected,
        subscribe: (next) => {
          listener = next
          return () => {}
        },
      },
    })
    const starting = log.start()
    await storedReadSettled()
    io.pending[0]?.reject(new Error('offline'))
    await starting
    expect(log).toMatchObject({ connected: false, pageRead: false, hasMoreOlder: false })
    connected = true
    listener?.(true)
    expect(log.connected).toBe(true)
    io.pending[1]?.resolve({
      items: [stored('c', 3)],
      head: 's:3',
      hasMore: true,
      rev: 3,
      historyState: 'done',
    })
    await vi.waitFor(() => expect(log.pageRead).toBe(true))
    expect(log.hasMoreOlder).toBe(true)
    expect(log.head).toBe('s:2')
    log.dispose()
  })
})
