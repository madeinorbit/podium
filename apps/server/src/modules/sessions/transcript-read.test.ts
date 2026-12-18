/**
 * A SESSION'S CONVERSATION FROM THE STORE (POD-9056): the page read over the item store's page
 * reads. Its anchors, the reset an anchor in another form gets, the page bounds, and a page that
 * crosses packs (a store read that reads one pack file and answers fewer items). The store is
 * played by its three page reads; the engines' own tests are in
 * `transcript-queries.core-process.bun.test.ts`.
 */
import { asSessionId, firstAdminMemberId, type TranscriptItem } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../../store'
import type { ChatItemsPage, StoredChatItem } from '../../store/chat-items'
import {
  anchorSeq,
  readStoredTranscript,
  SessionTranscripts,
  TRANSCRIPT_PAGE_MAX_BYTES,
  TRANSCRIPT_PAGE_MAX_ITEMS,
  transcriptAnchor,
} from './transcript-read'

const sessionId = asSessionId('history-session')
const reader = { kind: 'user' as const, id: firstAdminMemberId() }

const item = (n: number, text = `item ${n}`): TranscriptItem => ({
  id: `i${n}`,
  cursor: `native-${n}`,
  role: n % 2 === 0 ? 'user' : 'assistant',
  text,
})

/**
 * The store's page reads over items at `seqs`. `packEvery`: a read that reaches below the
 * newest `packEvery` items answers at most that many and says `packed`, as a read that met a
 * pack file does.
 */
function store(
  seqs: readonly number[],
  opts?: { packEvery?: number; text?: (n: number) => string },
) {
  const stored: StoredChatItem[] = seqs.map((seq, n) => ({
    seq,
    rev: n + 1,
    key: `i${seq}`,
    item: item(seq, opts?.text?.(seq)),
  }))
  const head = stored.length
  const page = (items: StoredChatItem[]): ChatItemsPage =>
    opts?.packEvery !== undefined ? { head, items, packed: true } : { head, items }
  const cap = (limit: number) => Math.min(limit, opts?.packEvery ?? limit)
  const reads = {
    newest: vi.fn(async (_: unknown, limit: number) =>
      page(stored.slice(Math.max(0, stored.length - cap(limit)))),
    ),
    before: vi.fn(async (_: unknown, seq: number, limit: number) => {
      const below = stored.filter((entry) => entry.seq < seq)
      return page(below.slice(Math.max(0, below.length - cap(limit))))
    }),
    after: vi.fn(async (_: unknown, seq: number, limit: number) =>
      page(stored.filter((entry) => entry.seq > seq).slice(0, cap(limit))),
    ),
  }
  return reads
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, n) => from + n)
const ids = (items: readonly TranscriptItem[]) => items.map((entry) => entry.id)

describe('the store page read', () => {
  it('reads the newest page, then pages older and newer by its anchors', async () => {
    const chat = store(range(1, 7))
    const newest = await readStoredTranscript(chat, { sessionId, direction: 'before', limit: 3 })
    expect(newest).toEqual({
      items: [item(5), item(6), item(7)],
      head: 's:5',
      tail: 's:7',
      hasMore: true,
      rev: 7,
    })
    const older = await readStoredTranscript(chat, {
      sessionId,
      anchor: newest.head,
      direction: 'before',
      limit: 3,
    })
    expect(older).toMatchObject({ head: 's:2', tail: 's:4', hasMore: true })
    const first = await readStoredTranscript(chat, {
      sessionId,
      anchor: older.head,
      direction: 'before',
      limit: 3,
    })
    expect(first).toMatchObject({ items: [item(1)], head: 's:1', hasMore: false })
    const newer = await readStoredTranscript(chat, {
      sessionId,
      anchor: 's:5',
      direction: 'after',
      limit: 3,
    })
    expect(newer).toMatchObject({ items: [item(6), item(7)], tail: 's:7', hasMore: false })
  })

  it('pages over gaps in seq and below zero, where uploaded history lies', async () => {
    const chat = store([-3, -2, -1, 1, 4, 9])
    const seen: string[] = []
    let page = await readStoredTranscript(chat, { sessionId, direction: 'before', limit: 2 })
    seen.unshift(...ids(page.items))
    while (page.hasMore) {
      page = await readStoredTranscript(chat, {
        sessionId,
        anchor: page.head,
        direction: 'before',
        limit: 2,
      })
      seen.unshift(...ids(page.items))
    }
    expect(seen).toEqual(['i-3', 'i-2', 'i-1', 'i1', 'i4', 'i9'])
  })

  it('answers the newest page with reset for an anchor in another form', async () => {
    const chat = store(range(1, 4))
    for (const anchor of ['native-2', 'WyJmaWxlIiwxMjAsbnVsbCwwXQ', 's:', 's:1.5', 'x:3']) {
      for (const direction of ['before', 'after'] as const) {
        const page = await readStoredTranscript(chat, { sessionId, anchor, direction, limit: 2 })
        expect(page).toMatchObject({ reset: true, items: [item(3), item(4)], hasMore: true })
      }
    }
    expect(chat.before).not.toHaveBeenCalled()
    expect(chat.after).not.toHaveBeenCalled()
  })

  it('holds at most 2,000 items and 4 MiB, from the anchor side, keeping at least one', async () => {
    const many = store(range(1, 2_500))
    const capped = await readStoredTranscript(many, {
      sessionId,
      direction: 'before',
      limit: 5_000,
    })
    expect(capped.items).toHaveLength(TRANSCRIPT_PAGE_MAX_ITEMS)
    expect(capped).toMatchObject({ head: 's:501', tail: 's:2500', hasMore: true })

    const big = 'x'.repeat(1024 * 1024)
    const heavy = store(range(1, 6), { text: () => big })
    const page = await readStoredTranscript(heavy, { sessionId, direction: 'before', limit: 6 })
    expect(page.items.length).toBeLessThan(6)
    expect(Buffer.byteLength(JSON.stringify(page.items))).toBeLessThanOrEqual(
      TRANSCRIPT_PAGE_MAX_BYTES,
    )
    expect(page).toMatchObject({ tail: 's:6', hasMore: true })
    const after = await readStoredTranscript(heavy, {
      sessionId,
      anchor: 's:0',
      direction: 'after',
      limit: 6,
    })
    expect(after.head).toBe('s:1')
    expect(after.items.length).toBe(page.items.length)

    const huge = store([1, 2], { text: () => 'y'.repeat(5 * 1024 * 1024) })
    const alone = await readStoredTranscript(huge, { sessionId, direction: 'before', limit: 2 })
    expect(alone).toMatchObject({ items: [{ id: 'i2' }], head: 's:2', hasMore: true })
  })

  it('reads on past a pack, a read at a time, without a gap or a repeat', async () => {
    const chat = store(range(1, 30), { packEvery: 4 })
    const page = await readStoredTranscript(chat, { sessionId, direction: 'before', limit: 10 })
    expect(ids(page.items)).toEqual(range(21, 30).map((n) => `i${n}`))
    expect(page.hasMore).toBe(true)
    // Three reads of four make the ten and the one more that says there are more.
    expect(chat.newest).toHaveBeenCalledTimes(1)
    expect(chat.before).toHaveBeenCalledTimes(2)
  })

  it('reads an empty session as an empty page at rev 0', async () => {
    const chat = store([])
    expect(await readStoredTranscript(chat, { sessionId, direction: 'before', limit: 50 })).toEqual(
      { items: [], hasMore: false, rev: 0 },
    )
  })

  it('round-trips an anchor', () => {
    for (const seq of [-40, 0, 1, 2 ** 40]) expect(anchorSeq(transcriptAnchor(seq))).toBe(seq)
  })
})

describe('a session conversation read for a reader', () => {
  function setup(row: Record<string, unknown> | undefined, canRead = true) {
    const chat = store(range(1, 3))
    const getSession = vi.fn(async () => row)
    const transcripts = new SessionTranscripts({
      store: { sessions: { getSession }, chatItems: chat } as unknown as Pick<
        SessionStore,
        'sessions' | 'chatItems'
      >,
      canReadSession: async () => canRead,
    })
    return { transcripts, chat }
  }

  it('reads the store page with the history state from the session row', async () => {
    const { transcripts } = setup({ id: sessionId, deletedAt: null })
    expect(
      await transcripts.read({ sessionId, direction: 'before', limit: 2 }, reader),
    ).toMatchObject({ items: [item(2), item(3)], rev: 3, historyState: null })
    const done = setup({ id: sessionId, deletedAt: null, historyState: 'done' })
    expect(
      await done.transcripts.read({ sessionId, direction: 'before', limit: 2 }, reader),
    ).toMatchObject({ historyState: 'done' })
  })

  it('reads nothing for a reader who may not, or a deleted session', async () => {
    for (const { transcripts, chat } of [
      setup({ id: sessionId, deletedAt: null }, false),
      setup({ id: sessionId, deletedAt: '2026-12-01T00:00:00.000Z' }),
      setup(undefined),
    ]) {
      expect(await transcripts.read({ sessionId, direction: 'before', limit: 2 }, reader)).toEqual({
        items: [],
        hasMore: false,
        rev: 0,
        historyState: null,
      })
      expect(chat.newest).not.toHaveBeenCalled()
    }
  })
})
