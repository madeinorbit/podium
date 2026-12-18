import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { itemFingerprint } from '@podium/harness/driver/host'
import type { SessionId, TranscriptItem } from '@podium/model'
import type {
  ChatHistoryListMessage,
  ChatHistorySession,
  ChatHistoryState,
  MachineUploadTokenMessage,
} from '@podium/protocol/daemon'
import { chatPackSha256, decodeChatPackWithHeader } from '@podium/runtime/chat-pack'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { ChatHistoryBackfill, type ChatHistoryBackfillDeps } from './backfill'
import { item, sliceSource } from './test-source'

/**
 * A server that keeps what the api role and the machine role would: the uploaded ranges per
 * session (same range and hash answers done, another hash is refused) and each session's state.
 */
class FakeServer {
  readonly ranges = new Map<string, Map<string, { first: number; last: number; sha: string }>>()
  readonly states = new Map<string, ChatHistoryState>()
  readonly uploads: { sessionId: string; first: number; last: number; outbox: number }[] = []
  readonly rows = new Map<string, { seq: number; key: string }[]>()
  outbox = 0
  failAfter = Number.POSITIVE_INFINITY
  listCalls = 0
  waitFirst = false

  constructor(readonly sessions: ChatHistorySession[]) {}

  list(): ChatHistoryListMessage {
    this.listCalls += 1
    if (this.waitFirst) {
      this.waitFirst = false
      return { type: 'chatHistoryList', requestId: 'r', ok: true, sessions: [], waitMs: 5 }
    }
    return {
      type: 'chatHistoryList',
      requestId: 'r',
      ok: true,
      sessions: this.sessions.filter((s) => !this.states.has(s.sessionId)),
    }
  }

  readonly fetch = (async (url: string | URL, init?: RequestInit) => {
    const parts = new URL(String(url)).pathname.split('/')
    const sessionId = decodeURIComponent(parts[3] ?? '')
    const first = Number(parts[4])
    const last = Number(parts[5])
    const headers = new Headers(init?.headers)
    if (headers.get('authorization') !== 'Bearer token-1')
      return Response.json({ reason: 'token' }, { status: 401 })
    if (this.uploads.length >= this.failAfter) throw new Error('link went')
    const bytes = init?.body as Uint8Array
    const sha = chatPackSha256(bytes)
    expect(headers.get('x-podium-sha256')).toBe(sha)
    this.uploads.push({ sessionId, first, last, outbox: this.outbox })
    const held = this.ranges.get(sessionId) ?? new Map()
    this.ranges.set(sessionId, held)
    const same = held.get(`${first}:${last}`)
    if (same) {
      if (same.sha !== sha) return Response.json({ reason: 'other-file' }, { status: 409 })
      return Response.json({ ok: true, state: 'done' })
    }
    held.set(`${first}:${last}`, { first, last, sha })
    const decoded = await decodeChatPackWithHeader(bytes)
    const rows = this.rows.get(sessionId) ?? []
    for (const row of decoded.items) rows.push({ seq: row.seq, key: row.key })
    this.rows.set(sessionId, rows)
    return Response.json({ ok: true, state: 'stored' })
  }) as unknown as typeof fetch
}

function deps(
  server: FakeServer,
  sources: Record<string, TranscriptItem[]>,
  spoolRoot: string,
  extra: Partial<ChatHistoryBackfillDeps> = {},
): ChatHistoryBackfillDeps {
  return {
    calls: {
      uploadToken: async () =>
        ({
          type: 'machineUploadToken',
          requestId: 't',
          ok: true,
          token: 'token-1',
          expiresAt: Date.now() + 15 * 60_000,
        }) satisfies MachineUploadTokenMessage,
      list: async () => server.list(),
      result: async (sessionId, state) => {
        server.states.set(sessionId, state)
        return { type: 'chatHistoryResultSaved', requestId: 'x', ok: true }
      },
    },
    readSource: async (session) => sliceSource(sources[session.sessionId] ?? []),
    outboxPending: () => server.outbox,
    holdsRunning: () => false,
    uploadUrl: (path) => `http://server.test${path}?workspace=w`,
    spoolRoot,
    fetch: server.fetch,
    sleep: async () => {
      // A live item waiting in the outbox leaves while the upload waits.
      server.outbox = 0
    },
    ...extra,
  }
}

const sid = (s: string) => s as SessionId

describe('history backfill', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'history-backfill-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  test('codex sessions join by content; an ambiguous join is counted, not guessed (POD-9099)', async () => {
    const ts = (n: number) => new Date(Date.UTC(2026, 11, 1) + n * 10_000).toISOString()
    // Rollout records: no id, keyed by cursor.
    const rollout = (texts: Record<number, string> = {}) =>
      Array.from({ length: 30 }, (_, n) =>
        item(n, { id: '', ts: ts(n), ...(texts[n] ? { text: texts[n], role: 'user' } : {}) }),
      )
    const sources = { d: rollout(), e: rollout({ 20: 'go on', 21: 'go on' }) }
    const joinOn = (stored: TranscriptItem) => ({
      key: 'app-server-id',
      seq: 1,
      fingerprint: itemFingerprint(stored),
      ts: stored.ts as string,
    })
    const server = new FakeServer([
      { sessionId: sid('d'), agentKind: 'codex', cwd: '/w', join: joinOn(sources.d[25]!) },
      { sessionId: sid('e'), agentKind: 'codex', cwd: '/w', join: joinOn(sources.e[20]!) },
    ])
    const backfill = new ChatHistoryBackfill(deps(server, sources, join(dir, 'spool')))
    await backfill.linkUp()
    expect(Object.fromEntries(server.states)).toEqual({ d: 'done', e: 'cannot-join' })
    expect(server.rows.get('d')?.map((r) => r.key)).toEqual(
      Array.from({ length: 25 }, (_, n) => `c:${n}`),
    )
    expect(server.rows.has('e')).toBe(false)
    expect(backfill.lastPass?.cannotJoin).toEqual({ 'not-found': 0, ambiguous: 1, 'no-time': 0 })
  })

  test('uploads each session oldest file first and reports done, none and cannot-join', async () => {
    const sources = {
      a: Array.from({ length: 50 }, (_, n) => item(n)),
      b: [item(0)],
      c: Array.from({ length: 10 }, (_, n) => item(n)),
    }
    const server = new FakeServer([
      {
        sessionId: sid('a'),
        agentKind: 'claude-code',
        cwd: '/w',
        join: { key: 'item-40', seq: 1 },
      },
      { sessionId: sid('b'), agentKind: 'claude-code', cwd: '/w', join: { key: 'item-0', seq: 1 } },
      { sessionId: sid('c'), agentKind: 'claude-code', cwd: '/w', join: { key: 'gone', seq: 1 } },
    ])
    const backfill = new ChatHistoryBackfill(deps(server, sources, join(dir, 'spool')))
    await backfill.linkUp()
    expect(Object.fromEntries(server.states)).toEqual({ a: 'done', b: 'none', c: 'cannot-join' })
    expect(backfill.lastPass).toEqual({
      done: 1,
      none: 1,
      cannotJoin: { 'not-found': 1, ambiguous: 0, 'no-time': 0 },
      left: 0,
    })
    expect(server.uploads.every((u) => u.sessionId === 'a')).toBe(true)
    expect(server.rows.get('a')?.map((r) => r.seq)).toEqual(
      Array.from({ length: 40 }, (_, n) => -39 + n),
    )
    // The spool is emptied.
    expect(await readdir(join(dir, 'spool'))).toEqual([])
  })

  test('a restart mid-way finishes with no range doubled or missing', async () => {
    // 3,000 items need several files; the first pass loses its link after two uploads.
    const sources = {
      a: Array.from({ length: 3000 }, (_, n) => item(n, { text: 'y'.repeat(4000) })),
    }
    const server = new FakeServer([{ sessionId: sid('a'), agentKind: 'claude-code', cwd: '/w' }])
    server.failAfter = 2
    await new ChatHistoryBackfill(deps(server, sources, join(dir, 'spool'))).linkUp()
    expect(server.states.size).toBe(0)
    expect(server.ranges.get('a')?.size).toBe(2)
    // A new daemon (nothing kept but the server's rows) asks again.
    server.failAfter = Number.POSITIVE_INFINITY
    await new ChatHistoryBackfill(deps(server, sources, join(dir, 'spool'))).linkUp()
    expect(server.states.get('a')).toBe('done')
    const seqs = (server.rows.get('a') ?? []).map((r) => r.seq).sort((x, y) => x - y)
    expect(seqs).toEqual(Array.from({ length: 3000 }, (_, n) => -2999 + n))
    // The two files the first pass sent were answered as done, not stored again.
    const ranges = server.uploads.map((u) => `${u.first}:${u.last}`)
    expect(new Set(ranges).size).toBe(server.ranges.get('a')?.size)
    expect(ranges.length - new Set(ranges).size).toBe(2)
  })

  test('a file goes only while the runtime-event outbox is empty', async () => {
    const server = new FakeServer([{ sessionId: sid('a'), agentKind: 'claude-code', cwd: '/w' }])
    server.outbox = 3
    let waits = 0
    await new ChatHistoryBackfill(
      deps(server, { a: [item(0), item(1)] }, join(dir, 'spool'), {
        sleep: async () => {
          waits += 1
          if (waits === 2) server.outbox = 0
        },
      }),
    ).linkUp()
    expect(waits).toBe(2)
    expect(server.uploads.map((u) => u.outbox)).toEqual([0])
  })

  test('a running session with no stored item is left out', async () => {
    const server = new FakeServer([{ sessionId: sid('a'), agentKind: 'claude-code', cwd: '/w' }])
    await new ChatHistoryBackfill(
      deps(server, { a: [item(0)] }, join(dir, 'spool'), { holdsRunning: () => true }),
    ).linkUp()
    expect(server.uploads).toEqual([])
    expect(server.states.size).toBe(0)
  })

  test('while the store copy runs, the list says wait; the pass asks again after it', async () => {
    const server = new FakeServer([{ sessionId: sid('a'), agentKind: 'claude-code', cwd: '/w' }])
    server.waitFirst = true
    await new ChatHistoryBackfill(deps(server, { a: [item(0)] }, join(dir, 'spool'))).linkUp()
    expect(server.listCalls).toBe(2)
    expect(server.states.get('a')).toBe('done')
  })

  test('a refused file stops that session only; it is not reported', async () => {
    const server = new FakeServer([
      { sessionId: sid('a'), agentKind: 'claude-code', cwd: '/w' },
      { sessionId: sid('b'), agentKind: 'claude-code', cwd: '/w' },
    ])
    const sources = { a: [item(0)], b: [item(5)] }
    // Another file already holds a's range.
    server.ranges.set('a', new Map([['0:0', { first: 0, last: 0, sha: 'other' }]]))
    await new ChatHistoryBackfill(deps(server, sources, join(dir, 'spool'))).linkUp()
    expect(server.states.has('a')).toBe(false)
    expect(server.states.get('b')).toBe('done')
  })

  test('a token the server no longer takes is asked for once more', async () => {
    const server = new FakeServer([{ sessionId: sid('a'), agentKind: 'claude-code', cwd: '/w' }])
    let asked = 0
    const base = deps(server, { a: [item(0)] }, join(dir, 'spool'))
    await new ChatHistoryBackfill({
      ...base,
      calls: {
        ...base.calls,
        uploadToken: async () => {
          asked += 1
          return {
            type: 'machineUploadToken',
            requestId: 't',
            ok: true,
            token: asked === 1 ? 'stale' : 'token-1',
            expiresAt: Date.now() + 15 * 60_000,
          }
        },
      },
    }).linkUp()
    expect(asked).toBe(2)
    expect(server.states.get('a')).toBe('done')
  })
})
