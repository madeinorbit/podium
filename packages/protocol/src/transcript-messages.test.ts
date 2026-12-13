import type { TranscriptItem } from '@podium/model'
import { asSessionId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import {
  ControlMessage,
  DaemonMessage,
  encodeDaemonMessage as encode,
  parseControlMessage,
  parseDaemonMessage,
} from './daemon'
import { parseClientMessage, parseServerMessage, ServerMessage } from './messages'
import { jsonByteLength } from './messages/json-bytes'
import { fitTranscriptPage, MACHINE_QUERY_KINDS } from './messages/machine-queries'

const item: TranscriptItem = {
  id: 'i1',
  cursor: 'c1',
  role: 'assistant',
  text: 'hello',
}

const read = MACHINE_QUERY_KINDS.transcriptRead
const mirror = MACHINE_QUERY_KINDS.transcriptMirrorRead

describe('transcript.read query (POD-8163)', () => {
  it('parses a request with an anchor and the session metadata', () => {
    const request = {
      sessionId: asSessionId('s1'),
      agentKind: 'claude-code' as const,
      cwd: '/work',
      resume: { kind: 'claude-session', value: 'conv-1' },
      anchor: 'c5',
      direction: 'before' as const,
      limit: 50,
    }
    expect(read.request.parse(request)).toEqual(request)
  })

  it('parses a request without an anchor or resume (the initial tail)', () => {
    const request = { sessionId: 's1', direction: 'after' as const, limit: 100 }
    expect(read.request.parse(request)).toEqual(request)
  })

  it('rejects an invalid direction and an out-of-bounds limit', () => {
    const base = { sessionId: 's1', agentKind: 'claude-code', cwd: '/work' }
    expect(read.request.safeParse({ ...base, direction: 'sideways', limit: 10 }).success).toBe(
      false,
    )
    for (const limit of [-1, 0, 3.7, 5000]) {
      expect(read.request.safeParse({ ...base, direction: 'before', limit }).success).toBe(false)
    }
  })

  it('parses a page, with head and tail or without (an empty page)', () => {
    const page = { items: [item], head: 'c1', tail: 'c1', hasMore: false }
    expect(read.answer.parse(page)).toEqual(page)
    expect(read.answer.parse({ items: [], hasMore: true })).toEqual({ items: [], hasMore: true })
  })
})

describe('transcript.mirror-read query', () => {
  it('parses the opened file identity with the ranged bytes', () => {
    const chunk = {
      data: 'aGVsbG8=',
      fileSize: 5,
      eof: true,
      device: '2049',
      inode: '8961297',
    }
    expect(mirror.answer.parse(chunk)).toEqual(chunk)
    expect(mirror.answer.parse({ data: '', fileSize: 0, eof: false, error: 'denied' })).toEqual({
      data: '',
      fileSize: 0,
      eof: false,
      error: 'denied',
    })
  })

  it('caps a read at one MiB', () => {
    expect(mirror.request.safeParse({ path: '/a', offset: 0, maxBytes: 1024 * 1024 }).success).toBe(
      true,
    )
    expect(
      mirror.request.safeParse({ path: '/a', offset: 0, maxBytes: 1024 * 1024 + 1 }).success,
    ).toBe(false)
  })
})

describe('a transcript page over the answer limit (fitTranscriptPage)', () => {
  /** A source of `count` items of `size` characters each, newest last, paged by item index. */
  const source = (count: number, size: number) => {
    const items: TranscriptItem[] = Array.from({ length: count }, (_, n) => ({
      id: `i${n}`,
      cursor: `c${n}`,
      role: 'assistant',
      text: `${n}`.padEnd(size, 'x'),
    }))
    const reads: number[] = []
    const readBefore = (end: number) => async (limit: number) => {
      reads.push(limit)
      const start = Math.max(0, end - limit)
      const page = items.slice(start, end)
      return {
        items: page,
        ...(page[0] ? { head: page[0].cursor, tail: page.at(-1)?.cursor } : {}),
        hasMore: start > 0,
      }
    }
    return { readBefore, reads }
  }

  it('answers a page under the limit unchanged, in one read', async () => {
    const { readBefore, reads } = source(10, 100)
    const page = await fitTranscriptPage(readBefore(10), 5, 4096)
    expect(page.items.map((i) => i.id)).toEqual(['i5', 'i6', 'i7', 'i8', 'i9'])
    expect(page.hasMore).toBe(true)
    expect(reads).toEqual([5])
  })

  it('reads again with half the items until the page fits, and the next page goes on', async () => {
    const { readBefore } = source(40, 1000)
    const max = 8 * 1024
    const seen: string[] = []
    let end = 40
    for (let pages = 0; end > 0; pages++) {
      expect(pages).toBeLessThan(40)
      const page = await fitTranscriptPage(readBefore(end), 40, max)
      expect(jsonByteLength(page)).toBeLessThanOrEqual(max)
      seen.unshift(...page.items.map((i) => i.id))
      if (!page.hasMore) break
      // The next page is read from this page's head, as the client does.
      end = Number(page.head?.slice(1))
    }
    expect(seen).toEqual(Array.from({ length: 40 }, (_, n) => `i${n}`))
  })

  it('cuts the text of a single item over the limit and says there is more', async () => {
    const { readBefore } = source(1, 64 * 1024)
    const page = await fitTranscriptPage(readBefore(1), 10, 16 * 1024)
    expect(jsonByteLength(page)).toBeLessThanOrEqual(16 * 1024)
    expect(page.items).toHaveLength(1)
    expect(page.items[0]?.text.endsWith('…')).toBe(true)
    expect(page.hasMore).toBe(true)
  })
})

describe('transcript delta (daemon -> server AND server -> client)', () => {
  const msg = {
    type: 'transcriptDelta' as const,
    sessionId: asSessionId('s1'),
    items: [item],
    tail: 'c1',
    reset: true,
  }

  it('round-trips a transcriptDelta through the daemon union', () => {
    expect(parseDaemonMessage(encode(msg))).toEqual(msg)
  })

  it('allows a full replay window and refuses larger deltas', () => {
    const items = Array.from({ length: 12_000 }, (_, i) => ({ ...item, id: String(i) }))
    expect(ServerMessage.safeParse({ ...msg, items }).success).toBe(true)
    const over = DaemonMessage.safeParse({ ...msg, items: Array(12_001).fill(null) })
    expect(over.error?.issues).toEqual([
      expect.objectContaining({ code: 'too_big', path: ['items'], maximum: 12_000 }),
    ])
  })

  it('bounds transcript text, identifiers, cursors and nested fields on the daemon wire', () => {
    const text = 'x'.repeat(256 * 1024)
    expect(DaemonMessage.safeParse({ ...msg, items: [{ ...item, text }] }).success).toBe(true)
    for (const fields of [
      { text: text + 'x' },
      { id: 'x'.repeat(1025) },
      { cursor: 'x'.repeat(4097) },
      { toolPaths: ['x'.repeat(4097)] },
      { tags: [{ kind: 'file', label: 'x'.repeat(4097) }] },
      { compaction: { notice: text + 'x' } },
      { toolExecution: { output: { capture: 'complete', note: text } } },
      { toolEffects: [{ kind: 'background-task', taskId: text }] },
    ]) {
      expect(DaemonMessage.safeParse({ ...msg, items: [{ ...item, ...fields }] }).success).toBe(
        false,
      )
    }
    expect(DaemonMessage.safeParse({ ...msg, tail: 'x'.repeat(4097) }).success).toBe(false)
  })

  it('round-trips a transcriptDelta through the server union', () => {
    expect(parseServerMessage(encode(msg))).toEqual(msg)
  })

  it('round-trips a transcriptDelta with tail/reset omitted', () => {
    const minimal = {
      type: 'transcriptDelta' as const,
      sessionId: asSessionId('s1'),
      items: [item],
    }
    expect(parseServerMessage(encode(minimal))).toEqual(minimal)
  })
})

describe('transcript subscribe (client -> server)', () => {
  it('round-trips a transcriptSubscribe with a since cursor', () => {
    const msg = { type: 'transcriptSubscribe' as const, sessionId: asSessionId('s1'), since: 'c9' }
    expect(parseClientMessage(encode(msg))).toEqual(msg)
  })

  it('round-trips a transcriptSubscribe without since (full stream)', () => {
    const msg = { type: 'transcriptSubscribe' as const, sessionId: asSessionId('s1') }
    expect(parseClientMessage(encode(msg))).toEqual(msg)
  })

  it('round-trips a transcriptUnsubscribe', () => {
    const msg = { type: 'transcriptUnsubscribe' as const, sessionId: asSessionId('s1') }
    expect(parseClientMessage(encode(msg))).toEqual(msg)
  })
})

describe('retired transcript message literals no longer parse', () => {
  it('rejects transcriptAppend in the server and daemon unions', () => {
    const raw = JSON.stringify({
      type: 'transcriptAppend',
      sessionId: asSessionId('s1'),
      items: [],
    })
    expect(() => parseServerMessage(raw)).toThrow()
    expect(() => parseDaemonMessage(raw)).toThrow()
    expect(ServerMessage.safeParse(JSON.parse(raw)).success).toBe(false)
    expect(DaemonMessage.safeParse(JSON.parse(raw)).success).toBe(false)
  })

  it('rejects transcriptSnapshot in the server union', () => {
    const raw = JSON.stringify({
      type: 'transcriptSnapshot',
      sessionId: asSessionId('s1'),
      items: [],
    })
    expect(() => parseServerMessage(raw)).toThrow()
    expect(ServerMessage.safeParse(JSON.parse(raw)).success).toBe(false)
  })

  it('rejects transcriptPageRequest in the control union', () => {
    const raw = JSON.stringify({
      type: 'transcriptPageRequest',
      requestId: 'r1',
      agentKind: 'claude-code',
      cwd: '/w',
      resume: { kind: 'claude-session', value: 'x' },
      fromEnd: 0,
      limit: 50,
    })
    expect(() => parseControlMessage(raw)).toThrow()
    expect(ControlMessage.safeParse(JSON.parse(raw)).success).toBe(false)
  })

  it('rejects transcriptPageResult in the daemon union', () => {
    const raw = JSON.stringify({
      type: 'transcriptPageResult',
      requestId: 'r1',
      items: [],
      hasMore: false,
    })
    expect(() => parseDaemonMessage(raw)).toThrow()
    expect(DaemonMessage.safeParse(JSON.parse(raw)).success).toBe(false)
  })

  it('rejects the old transcriptReadRequest literal in the control union', () => {
    // The old request shape carried agentKind/cwd/resume under type
    // 'transcriptReadRequest'; the read is now the `transcript.read` machine query.
    const raw = JSON.stringify({
      type: 'transcriptReadRequest',
      requestId: 'r1',
      agentKind: 'claude-code',
      cwd: '/w',
      resume: { kind: 'claude-session', value: 'x' },
    })
    expect(() => parseControlMessage(raw)).toThrow()
    expect(ControlMessage.safeParse(JSON.parse(raw)).success).toBe(false)
  })

  it('rejects the frames the machine queries replaced (POD-8163)', () => {
    for (const type of [
      'transcriptRead',
      'transcriptMirrorRead',
      'transcriptContextRequest',
      'usageRequest',
      'runtimeContextReadRequest',
      'runtimeContextReadCancel',
    ]) {
      expect(ControlMessage.safeParse({ type, requestId: 'r1' }).success, type).toBe(false)
    }
    for (const type of [
      'transcriptReadResult',
      'transcriptMirrorResult',
      'usageResult',
      'runtimeContextReadResult',
    ]) {
      expect(DaemonMessage.safeParse({ type, requestId: 'r1' }).success, type).toBe(false)
    }
  })
})
