/**
 * A SESSION'S TRANSCRIPT FOR ANOTHER READER (read toolkit tiers 2 and 3, #237; POD-8163): the
 * bounded read window with its line cap, and the recap since a per-(reader, target) watermark,
 * over the transcript read. Every read is event-logged.
 */
import { asSessionId, type TranscriptItem } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { READ_LINE_CAP, SessionTranscriptReads } from './transcript-reads'

function harness(opts?: {
  items?: TranscriptItem[]
  hasMore?: boolean
  pageCursors?: boolean
  sourceReset?: boolean
}) {
  const events: { kind: string; subject?: string; payload?: unknown }[] = []
  const watermarks = new Map<string, string>()
  const asked: { anchor?: string; direction: string }[] = []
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
      // Cursor-aware fake: 'after' an anchor returns only the items past it —
      // the delta semantics the recap watermark rides.
      read: async (input) => {
        asked.push({
          ...(input.anchor !== undefined ? { anchor: input.anchor } : {}),
          direction: input.direction,
        })
        const all = opts?.items ?? [
          { id: 'i1', cursor: 'c1', role: 'user', text: 'hi' },
          { id: 'i2', cursor: 'c2', role: 'assistant', text: 'hello' },
        ]
        if (input.direction === 'after' && input.anchor && !opts?.sourceReset) {
          const idx = all.findIndex((i) => i.cursor === input.anchor)
          return { items: idx >= 0 ? all.slice(idx + 1) : all, hasMore: false }
        }
        const page = all.slice(-input.limit)
        return {
          items: page,
          hasMore: opts?.hasMore ?? false,
          ...(opts?.sourceReset ? { reset: true } : {}),
          ...(opts?.pageCursors
            ? { head: 'history:' + page[0]?.cursor, tail: 'history:' + page.at(-1)?.cursor }
            : {}),
        }
      },
    },
    now: () => 't0',
  })
  return { reads, events, watermarks, asked }
}

describe('session read (tier 2)', () => {
  it('returns the bounded window with a paging cursor and event-logs the read', async () => {
    const { reads, events } = harness({ hasMore: true })
    const r = await reads.read({ sessionId: asSessionId('s1'), turns: 2 }, asSessionId('sX'))
    expect(r.items.map((i) => i.text)).toEqual(['hi', 'hello'])
    expect(r.cursor).toBe('c1')
    expect(r.hasMore).toBe(true)
    expect(events[0]).toMatchObject({
      kind: 'session.transcript_read',
      subject: 's1',
      payload: { reader: 'sX' },
    })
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
    // newest items survive
    expect(r.items[r.items.length - 1]!.text).toContain('line9.')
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
    expect(r.recap).toContain('Recap: 1 user / 2 assistant turns')
    expect(r.recap).toContain('do the thing')
    expect(r.watermark).toBe('c3')
    expect(watermarks.get('parent-1|s1')).toBe('c3')
    expect(events[0]).toMatchObject({
      kind: 'session.recap_read',
      subject: 's1',
      payload: { reader: 'parent-1' },
    })
  })

  it('the second call summarizes ONLY the delta and advances the watermark', async () => {
    const { reads, asked } = harness({ items: ITEMS })
    await reads.recap({ sessionId: asSessionId('s1') }, asSessionId('parent-1'))
    // Simulate new activity by re-calling: the fake slices after the anchor.
    const r2 = await reads.recap({ sessionId: asSessionId('s1') }, asSessionId('parent-1'))
    expect(asked[1]).toEqual({ anchor: 'c3', direction: 'after' })
    expect(r2.delta).toBe(true)
    expect(r2.newItems).toBe(0)
    expect(r2.recap).toContain('No new activity since watermark c3')
    expect(r2.watermark).toBe('c3')
  })

  it('an explicit --since overrides the persisted watermark and the delta pays only for what follows', async () => {
    const { reads, asked, watermarks } = harness({ items: ITEMS })
    const r = await reads.recap({ sessionId: asSessionId('s1'), since: 'c1' }, asSessionId('op'))
    expect(asked[0]).toEqual({ anchor: 'c1', direction: 'after' })
    expect(r.delta).toBe(true)
    expect(r.newItems).toBe(2)
    expect(r.recap).toContain('Since you last looked (item c1')
    expect(r.recap).not.toContain('do the thing')
    expect(r.watermark).toBe('c3')
    expect(watermarks.get('op|s1')).toBe('c3')
  })

  it('watermarks are per-reader: a second caller re-summarizes from its own mark', async () => {
    const { reads, watermarks } = harness({ items: ITEMS })
    await reads.recap({ sessionId: asSessionId('s1') }, asSessionId('reader-a'))
    const r = await reads.recap({ sessionId: asSessionId('s1') }, asSessionId('reader-b'))
    expect(r.delta).toBe(false)
    expect(r.newItems).toBe(3)
    expect(watermarks.get('reader-a|s1')).toBe('c3')
    expect(watermarks.get('reader-b|s1')).toBe('c3')
  })

  it('rejects an unknown session', async () => {
    const { reads } = harness()
    await expect(
      reads.recap({ sessionId: asSessionId('nope') }, asSessionId('op')),
    ).rejects.toThrow(/unknown session/)
  })
})

describe('read toolkit opaque history boundaries', () => {
  it('returns the provider page cursor and persists its recap tail', async () => {
    const { reads, watermarks } = harness({ pageCursors: true })
    expect((await reads.read({ sessionId: asSessionId('s1') }, 'operator')).cursor).toBe(
      'history:c1',
    )
    const recap = await reads.recap({ sessionId: asSessionId('s1') }, 'operator')
    expect(recap.watermark).toBe('history:c2')
    expect([...watermarks.values()]).toContain('history:c2')
  })

  it('finds the retained window cursor after dropping rows at the line cap', async () => {
    const items = Array.from({ length: 10 }, (_, n) => ({
      id: 'i' + n,
      cursor: 'c' + n,
      role: 'assistant' as const,
      text: Array.from({ length: 40 }, () => 'line').join('\n'),
    }))
    const { reads } = harness({ items, pageCursors: true })
    const result = await reads.read({ sessionId: asSessionId('s1') }, 'operator')
    expect(result.truncated).toBe(true)
    expect(result.cursor).toBe('history:c' + (10 - result.items.length))
  })
})

it('restarts recap watermarks when history switches to the archive source', async () => {
  const { reads, watermarks } = harness({ pageCursors: true, sourceReset: true })
  const recap = await reads.recap(
    { sessionId: asSessionId('s1'), since: 'runtime-history:old' },
    'operator',
  )
  expect(recap).toMatchObject({ delta: false, watermark: 'history:c2', newItems: 2 })
  expect([...watermarks.values()]).toContain('history:c2')
})
