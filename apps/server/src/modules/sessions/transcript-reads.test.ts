/**
 * A SESSION'S TRANSCRIPT FOR ANOTHER READER (read toolkit tiers 2 and 3, #237; POD-8163,
 * POD-9056): the bounded read window with its line cap, and the recap since a per-(reader,
 * target) watermark, over the store's page read. Every read is event-logged.
 */
import { asSessionId, type SessionId, type TranscriptItem } from '@podium/model'
import { describe, expect, it } from 'vitest'
import type { StoredChatItem } from '../../store/chat-items'
import { readStoredTranscript } from './transcript-read'
import { READ_LINE_CAP, SessionTranscriptReads } from './transcript-reads'

/** The store's three page reads over `items`, stored at seqs 1..n. */
function chatItemsOf(items: readonly TranscriptItem[]) {
  const stored: StoredChatItem[] = items.map((item, n) => ({
    seq: n + 1,
    rev: n + 1,
    key: item.id,
    item,
  }))
  const head = stored.length
  const tail = (list: StoredChatItem[], limit: number) =>
    list.slice(Math.max(0, list.length - limit))
  return {
    newest: async (_: SessionId, limit: number) => ({ head, items: tail(stored, limit) }),
    before: async (_: SessionId, seq: number, limit: number) => ({
      head,
      items: tail(
        stored.filter((entry) => entry.seq < seq),
        limit,
      ),
    }),
    after: async (_: SessionId, seq: number, limit: number) => ({
      head,
      items: stored.filter((entry) => entry.seq > seq).slice(0, limit),
    }),
  }
}

function harness(opts?: { items?: TranscriptItem[] }) {
  const events: { kind: string; subject?: string; payload?: unknown }[] = []
  const watermarks = new Map<string, string>()
  const asked: { anchor?: string; direction: string }[] = []
  const chatItems = chatItemsOf(
    opts?.items ?? [
      { id: 'i1', cursor: 'c1', role: 'user', text: 'hi' },
      { id: 'i2', cursor: 'c2', role: 'assistant', text: 'hello' },
    ],
  )
  const reads = new SessionTranscriptReads({
    // One session's row, `s1`.
    sessions: {
      getSession: async (id: string) => (id === 's1' ? { id, deletedAt: null } : undefined),
    } as never,
    events: {
      appendEvent: async (e) => {
        events.push({ kind: e.kind, subject: e.subject, payload: e.payload })
        return 1
      },
    },
    watermarks: {
      getRecapWatermark: async (reader, sessionId) =>
        watermarks.get(`${reader}|${sessionId}`) ?? null,
      setRecapWatermark: async (reader, sessionId, watermark) => {
        watermarks.set(`${reader}|${sessionId}`, watermark)
      },
    },
    transcripts: {
      read: async (input) => {
        asked.push({
          ...(input.anchor !== undefined ? { anchor: input.anchor } : {}),
          direction: input.direction,
        })
        return await readStoredTranscript(chatItems, input)
      },
    },
    now: () => 't0',
  })
  return { reads, events, watermarks, asked }
}

describe('session read (tier 2)', () => {
  it('returns the bounded window with a paging cursor and event-logs the read', async () => {
    const { reads, events } = harness()
    const r = await reads.read({ sessionId: asSessionId('s1'), turns: 1 }, asSessionId('sX'))
    expect(r.items.map((i) => i.text)).toEqual(['hello'])
    expect(r.cursor).toBe('s:2')
    expect(r.hasMore).toBe(true)
    expect(events[0]).toMatchObject({
      kind: 'session.transcript_read',
      subject: 's1',
      payload: { reader: 'sX' },
    })
    const older = await reads.read(
      { sessionId: asSessionId('s1'), turns: 1, cursor: 's:2' },
      asSessionId('sX'),
    )
    expect(older).toMatchObject({ items: [{ text: 'hi' }], cursor: 's:1', hasMore: false })
  })

  it('hard-caps total lines, dropping OLDER items first', async () => {
    const big = Array.from({ length: 10 }, (_, n) => ({
      id: `i${n}`,
      cursor: `c${n}`,
      role: 'assistant' as const,
      text: Array.from({ length: 40 }, (_, l) => `line${n}.${l}`).join('\n'),
    }))
    const { reads } = harness({ items: big })
    const r = await reads.read({ sessionId: asSessionId('s1') }, asSessionId('op'))
    expect(r.truncated).toBe(true)
    const totalLines = r.items.reduce((a, i) => a + i.text.split('\n').length + 1, 0)
    expect(totalLines).toBeLessThanOrEqual(READ_LINE_CAP)
    // newest items survive, and the cursor is the oldest one kept
    expect(r.items[r.items.length - 1]!.text).toContain('line9.')
    expect(r.cursor).toBe(`s:${10 - r.items.length + 1}`)
  })

  it('rejects an unknown session', async () => {
    const { reads } = harness()
    await expect(reads.read({ sessionId: asSessionId('nope') }, asSessionId('op'))).rejects.toThrow(
      /unknown session/,
    )
  })
})

describe('session recap (tier 3)', () => {
  const ITEMS: TranscriptItem[] = [
    { id: 'i1', cursor: 'c1', role: 'user', text: 'do the thing' },
    { id: 'i2', cursor: 'c2', role: 'assistant', text: 'done part one' },
    { id: 'i3', cursor: 'c3', role: 'assistant', text: 'done part two' },
  ] as TranscriptItem[]

  it('first call summarizes the latest window and persists the watermark per (reader, target)', async () => {
    const { reads, events, watermarks } = harness({ items: ITEMS })
    const r = await reads.recap({ sessionId: asSessionId('s1') }, asSessionId('parent-1'))
    expect(r.newItems).toBe(3)
    expect(r.delta).toBe(false)
    expect(r.restarted).toBeUndefined()
    expect(r.recap).toContain('Recap: 1 user / 2 assistant turns')
    expect(r.recap).toContain('do the thing')
    expect(r.watermark).toBe('s:3')
    expect(watermarks.get('parent-1|s1')).toBe('s:3')
    expect(events[0]).toMatchObject({
      kind: 'session.recap_read',
      subject: 's1',
      payload: { reader: 'parent-1' },
    })
  })

  it('the second call summarizes ONLY the delta and advances the watermark', async () => {
    const { reads, asked } = harness({ items: ITEMS })
    await reads.recap({ sessionId: asSessionId('s1') }, asSessionId('parent-1'))
    const r2 = await reads.recap({ sessionId: asSessionId('s1') }, asSessionId('parent-1'))
    expect(asked[1]).toEqual({ anchor: 's:3', direction: 'after' })
    expect(r2.delta).toBe(true)
    expect(r2.newItems).toBe(0)
    expect(r2.recap).toContain('No new activity since watermark s:3')
    expect(r2.watermark).toBe('s:3')
  })

  it('an explicit --since overrides the persisted watermark and the delta pays only for what follows', async () => {
    const { reads, asked, watermarks } = harness({ items: ITEMS })
    const r = await reads.recap({ sessionId: asSessionId('s1'), since: 's:1' }, asSessionId('op'))
    expect(asked[0]).toEqual({ anchor: 's:1', direction: 'after' })
    expect(r.delta).toBe(true)
    expect(r.newItems).toBe(2)
    expect(r.recap).toContain('Since you last looked (item s:1')
    expect(r.recap).not.toContain('do the thing')
    expect(r.watermark).toBe('s:3')
    expect(watermarks.get('op|s1')).toBe('s:3')
  })

  it('watermarks are per-reader: a second caller re-summarizes from its own mark', async () => {
    const { reads, watermarks } = harness({ items: ITEMS })
    await reads.recap({ sessionId: asSessionId('s1') }, asSessionId('reader-a'))
    const r = await reads.recap({ sessionId: asSessionId('s1') }, asSessionId('reader-b'))
    expect(r.delta).toBe(false)
    expect(r.newItems).toBe(3)
    expect(watermarks.get('reader-a|s1')).toBe('s:3')
    expect(watermarks.get('reader-b|s1')).toBe('s:3')
  })

  it('rejects an unknown session', async () => {
    const { reads } = harness()
    await expect(
      reads.recap({ sessionId: asSessionId('nope') }, asSessionId('op')),
    ).rejects.toThrow(/unknown session/)
  })
})

it('a recap position saved before the store restarts at the newest items and saves a new one', async () => {
  const { reads, watermarks } = harness()
  watermarks.set('operator|s1', 'WyJmaWxlIiwxMjAsbnVsbCwwXQ')
  const recap = await reads.recap({ sessionId: asSessionId('s1') }, 'operator')
  expect(recap).toMatchObject({ delta: false, restarted: true, watermark: 's:2', newItems: 2 })
  expect(watermarks.get('operator|s1')).toBe('s:2')
  // The next recap is a delta from the new position.
  expect(await reads.recap({ sessionId: asSessionId('s1') }, 'operator')).toMatchObject({
    delta: true,
    newItems: 0,
    watermark: 's:2',
  })
})
