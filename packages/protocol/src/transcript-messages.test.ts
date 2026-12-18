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
import { MACHINE_QUERY_KINDS } from './messages/machine-queries'

const item: TranscriptItem = {
  id: 'i1',
  cursor: 'c1',
  role: 'assistant',
  text: 'hello',
}

const mirror = MACHINE_QUERY_KINDS.transcriptMirrorRead

describe('no transcript.read query (POD-9056)', () => {
  it('is no machine query kind: the server reads conversations from its own store', () => {
    expect(Object.values(MACHINE_QUERY_KINDS).map((kind) => kind.kind)).not.toContain(
      'transcript.read',
    )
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

describe('transcript delta (daemon -> server)', () => {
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
    expect(DaemonMessage.safeParse({ ...msg, items }).success).toBe(true)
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

  it('is no server -> client frame any more (POD-9057): a client app follows from a rev', () => {
    expect(ServerMessage.safeParse(msg).success).toBe(false)
  })
})

describe('conversation follow frames (server -> client, POD-9057)', () => {
  it("round-trips transcriptItems with each item's seq and rev", () => {
    const frame = {
      type: 'transcriptItems' as const,
      sessionId: asSessionId('s1'),
      items: [{ ...item, seq: 3, rev: 9 }],
    }
    expect(parseServerMessage(JSON.stringify(frame))).toEqual(frame)
  })

  it('round-trips transcriptFollowing and transcriptReread', () => {
    const following = { type: 'transcriptFollowing' as const, sessionId: asSessionId('s1'), rev: 9 }
    const reread = { type: 'transcriptReread' as const, sessionId: asSessionId('s1') }
    expect(parseServerMessage(JSON.stringify(following))).toEqual(following)
    expect(parseServerMessage(JSON.stringify(reread))).toEqual(reread)
  })
})

describe('transcript subscribe (client -> server)', () => {
  it('round-trips a transcriptSubscribe from a rev (POD-9057)', () => {
    const msg = { type: 'transcriptSubscribe' as const, sessionId: asSessionId('s1'), fromRev: 9 }
    expect(parseClientMessage(JSON.stringify(msg))).toEqual(msg)
  })

  it('refuses a transcriptSubscribe without a rev (an old client app is told to update)', () => {
    const msg = { type: 'transcriptSubscribe' as const, sessionId: asSessionId('s1') }
    expect(() => parseClientMessage(JSON.stringify(msg))).toThrow()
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
    // 'transcriptReadRequest'; the server now reads its own item store (POD-9056).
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
