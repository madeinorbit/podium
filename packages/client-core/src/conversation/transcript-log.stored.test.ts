import { asSessionId, type TranscriptItem } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { createStoreTranscriptCache } from '../transcript-store/cache'
import { createMemoryTranscriptBackend } from '../transcript-store/memory'
import { createTranscriptStore } from '../transcript-store/store'
import type { TranscriptPage, TranscriptReadRequest } from '../transcript/contracts'
import { TranscriptLog } from './transcript-log'

const chat = asSessionId('chat')
const cursor = (offset: number) =>
  Buffer.from(JSON.stringify(['file', offset, `uuid-${offset}`, 0])).toString('base64url')
const item = (n: number, text = `message ${n}`): TranscriptItem => ({
  id: `m${n}`,
  cursor: cursor(n * 100),
  role: n % 2 === 0 ? 'user' : 'assistant',
  text,
})
/** The same item as the server's store sends it, with its place and version (POD-9057). */
const storedItem = (n: number, text = `message ${n}`, rev = n): TranscriptItem => ({
  ...item(n, text),
  seq: n,
  rev,
})

function delayedSource() {
  const reads: TranscriptReadRequest[] = []
  const replies: ((page: TranscriptPage) => void)[] = []
  const follow = vi.fn((_id: unknown, fromRev: () => number) => {
    follows.push(fromRev())
    return { refollow() {}, close() {} }
  })
  const follows: number[] = []
  return {
    reads,
    follows,
    reply: (page: TranscriptPage) => replies.shift()!(page),
    port: {
      read: (request: TranscriptReadRequest) => {
        reads.push(request)
        return new Promise<TranscriptPage>((resolve) => replies.push(resolve))
      },
      follow,
    },
  }
}

/** One run of the app: a store over the device's (surviving) backend. */
function run(backend: ReturnType<typeof createMemoryTranscriptBackend>) {
  const store = createTranscriptStore({ backend })
  return { store, cache: createStoreTranscriptCache(store, { settleMs: 0 }) }
}

describe('reopening a chat after a restart', () => {
  it('paints the saved messages before any network reply, then the newest page replaces them', async () => {
    const backend = createMemoryTranscriptBackend()
    const before = run(backend)
    // Saved before items carried their place in the server's store.
    const history = Array.from({ length: 300 }, (_, n) => item(n))
    before.cache.write(chat, () => history)
    before.cache.flush()
    await before.store.settled()

    // Restart. The server is slow to answer.
    const after = run(backend)
    const io = delayedSource()
    const log = new TranscriptLog({
      sessionId: chat,
      source: io.port,
      cache: after.cache,
      initialLimit: 200,
    })
    const starting = log.start()
    await vi.waitFor(() => expect(log.items).toHaveLength(200))
    expect(log.items[0]?.id).toBe('m100')
    expect(log.items.at(-1)?.id).toBe('m299')
    expect(log.freshness).toBe('checking')
    // The newest page, never a read after a saved anchor (POD-9057).
    await vi.waitFor(() => expect(io.reads).toHaveLength(1))
    expect(io.reads[0]).toEqual({ sessionId: chat, direction: 'before', limit: 200 })
    const page = Array.from({ length: 200 }, (_, n) => storedItem(n + 102))
    page[197] = storedItem(299, 'message 299, finished', 302)
    io.reply({ items: page, head: 's:102', hasMore: true, rev: 302 })
    await starting
    expect(io.reads).toHaveLength(1)
    expect(log.items.at(-1)?.id).toBe('m301')
    expect(log.items).toHaveLength(200)
    expect(log.items.every((entry) => entry.seq !== undefined)).toBe(true)
    expect(log.getItem('m299')?.text).toBe('message 299, finished')
    expect(io.follows).toEqual([302])
    // The new messages land on the device too.
    log.dispose()
    after.cache.flush()
    await after.store.settled()
    const stored = await after.store.readNewest(chat, 3)
    expect(stored.messages.map((row) => row.item.id)).toEqual(['m299', 'm300', 'm301'])
  })

  it('scrolls back through the device before asking the server', async () => {
    const backend = createMemoryTranscriptBackend()
    const before = run(backend)
    before.cache.write(chat, () => Array.from({ length: 30 }, (_, n) => item(n)))
    before.cache.flush()
    await before.store.settled()

    const after = run(backend)
    const io = delayedSource()
    const log = new TranscriptLog({
      sessionId: chat,
      source: io.port,
      cache: after.cache,
      initialLimit: 10,
      pageLimit: 10,
      retainHistory: () => true,
    })
    const starting = log.start()
    await vi.waitFor(() => expect(io.reads).toHaveLength(1))
    io.reply({ items: [item(29)], head: cursor(2900), hasMore: true })
    await starting
    expect(await log.loadOlder()).toBe(true)
    expect(await log.loadOlder()).toBe(true)
    expect(await log.loadOlder()).toBe(true)
    expect(log.items[0]?.id).toBe('m0')
    expect(io.reads).toHaveLength(1)
    const toServer = log.loadOlder()
    await vi.waitFor(() => expect(io.reads).toHaveLength(2))
    expect(io.reads[1]).toMatchObject({ direction: 'before', anchor: cursor(0) })
    io.reply({ items: [], hasMore: false })
    expect(await toServer).toBe(false)
    log.dispose()
  })
})
