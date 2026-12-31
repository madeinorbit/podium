import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { itemFingerprint } from '@podium/harness/driver/host'
import type { TranscriptSource } from '@podium/harness/store'
import type { SessionId, TranscriptItem } from '@podium/model'
import type {
  ChatHistoryListMessage,
  ChatHistorySession,
  ChatHistoryState,
  MachineUploadTokenMessage,
} from '@podium/protocol/daemon'
import { chatPackSha256, decodeChatPackWithHeader } from '@podium/runtime/chat-pack'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { ChatHistoryBackfill, type ChatHistoryBackfillDeps, HISTORY_LOOK_MS } from './backfill'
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
  /** False: a server that does not read problems, or that failed to save them. */
  savesProblems = true
  /** Sessions whose result this server does not save. */
  readonly refusesResult = new Set<string>()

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
        if (server.refusesResult.has(sessionId))
          return { type: 'chatHistoryResultSaved', requestId: 'x', ok: false, reason: 'busy' }
        server.states.set(sessionId, state)
        return { type: 'chatHistoryResultSaved', requestId: 'x', ok: true }
      },
      problem: async () => true,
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

  test('copies off: nothing is asked or sent; a running pass stops; on again it goes up (POD-9520)', async () => {
    const sources = { a: [item(0), item(1)], b: [item(0), item(1)] }
    const server = new FakeServer([
      { sessionId: sid('a'), agentKind: 'claude-code', cwd: '/w' },
      { sessionId: sid('b'), agentKind: 'claude-code', cwd: '/w' },
    ])
    let copies = false
    const looks: (() => unknown)[] = []
    const backfill = new ChatHistoryBackfill(
      deps(server, sources, join(dir, 'spool'), {
        copies: () => copies,
        later: (look) => {
          looks.push(look)
          return () => {
            looks.length = 0
          }
        },
        readSource: async (session) => {
          // The switch goes off while the second session is read.
          if (session.sessionId === 'b' && server.uploads.length === 1) {
            copies = false
            backfill.stop()
          }
          return sliceSource(sources[session.sessionId as 'a' | 'b'])
        },
      }),
    )
    expect(backfill.linkUp()).toBeUndefined()
    expect(server.listCalls).toBe(0)
    copies = true
    await backfill.linkUp()
    expect(server.uploads.map((u) => u.sessionId)).toEqual(['a'])
    expect(looks).toEqual([])
    copies = true
    server.uploads.length = 0
    await backfill.linkUp()
    expect(Object.fromEntries(server.states)).toEqual({ a: 'done', b: 'done' })
  })

  test('uploads what lies before the join and reports done, none and cannot-join', async () => {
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

  /** 3,000 items before a stored one, enough for several files. */
  const long = {
    a: [...Array.from({ length: 3000 }, (_, n) => item(n, { text: 'y'.repeat(4000) })), item(3000)],
  }
  const longServer = () =>
    new FakeServer([
      {
        sessionId: sid('a'),
        agentKind: 'claude-code',
        cwd: '/w',
        join: { key: 'item-3000', seq: 1 },
      },
    ])
  const storedSeqs = (server: FakeServer) =>
    (server.rows.get('a') ?? []).map((r) => r.seq).sort((x, y) => x - y)
  const wholeHistory = Array.from({ length: 3000 }, (_, n) => -2999 + n)

  test('the newest file goes first: a stopped upload leaves no gap below the join, and the next pass goes on (POD-9195)', async () => {
    const server = longServer()
    server.failAfter = 2
    await new ChatHistoryBackfill(deps(server, long, join(dir, 'spool'))).linkUp()
    expect(server.states.size).toBe(0)
    // What is there reaches from just below the join (seq 1) down without a hole.
    const first = storedSeqs(server)
    expect(server.uploads.map((u) => u.last)).toEqual([0, (server.uploads[0]?.first ?? 0) - 1])
    expect(first).toEqual(Array.from({ length: first.length }, (_, n) => n + 1 - first.length))
    // A new daemon (nothing kept but the server's rows) asks again.
    server.failAfter = Number.POSITIVE_INFINITY
    await new ChatHistoryBackfill(deps(server, long, join(dir, 'spool'))).linkUp()
    expect(server.states.get('a')).toBe('done')
    // Every item once, under the seq and key its place gives it.
    expect(storedSeqs(server)).toEqual(wholeHistory)
    for (const row of server.rows.get('a') ?? []) expect(row.key).toBe(`item-${row.seq + 2999}`)
    // The two files the first pass sent were answered as done, not stored again.
    const ranges = server.uploads.map((u) => `${u.first}:${u.last}`)
    expect(new Set(ranges).size).toBe(server.ranges.get('a')?.size)
    expect(ranges.length - new Set(ranges).size).toBe(2)
  })

  test('the oldest files an older daemon already sent are done; the rest fills the gap above them (POD-9195)', async () => {
    const whole = longServer()
    await new ChatHistoryBackfill(deps(whole, long, join(dir, 'spool'))).linkUp()
    const files = [...(whole.ranges.get('a')?.values() ?? [])].sort((x, y) => x.first - y.first)
    expect(files.length).toBeGreaterThan(3)
    const sent = files.slice(0, 2)
    const upTo = sent[1]?.last ?? 0
    const server = longServer()
    server.ranges.set('a', new Map(sent.map((f) => [`${f.first}:${f.last}`, f])))
    server.rows.set('a', whole.rows.get('a')?.filter((row) => row.seq <= upTo) ?? [])
    await new ChatHistoryBackfill(deps(server, long, join(dir, 'spool'))).linkUp()
    expect(server.states.get('a')).toBe('done')
    expect(storedSeqs(server)).toEqual(wholeHistory)
    expect(server.ranges.get('a')?.size).toBe(files.length)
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

  describe('looking again while linked (POD-9195)', () => {
    /** The clock and the timers of a daemon that stays linked: `look()` runs the next one due. */
    function linked(
      server: FakeServer,
      sources: Record<string, TranscriptItem[]>,
      extra: Partial<ChatHistoryBackfillDeps> = {},
    ) {
      let now = Date.UTC(2026, 11, 22)
      let timer: { run: () => Promise<void> | undefined; at: number } | undefined
      const reads: string[] = []
      /** The problems reported, and those the server saved. */
      const asked: [string, string][] = []
      const problems: [string, string][] = []
      const base = deps(server, sources, join(dir, 'spool'), {
        now: () => now,
        later: (run, ms) => {
          timer = { run, at: now + ms }
          return () => {
            timer = undefined
          }
        },
        ...extra,
      })
      const readSource = base.readSource
      const backfill = new ChatHistoryBackfill({
        ...base,
        readSource: async (session) => {
          reads.push(session.sessionId)
          return await readSource(session)
        },
        calls: {
          ...base.calls,
          uploadToken: async () => ({
            type: 'machineUploadToken',
            requestId: 't',
            ok: true,
            token: 'token-1',
            expiresAt: now + 15 * 60_000,
          }),
          problem: async (sessionId, problem) => {
            asked.push([sessionId, problem])
            if (!server.savesProblems) return false
            problems.push([sessionId, problem])
            return true
          },
        },
      })
      return {
        backfill,
        reads,
        asked,
        problems,
        waiting: () => (timer ? timer.at - now : undefined),
        async look() {
          const due = timer
          if (!due) throw new Error('no look is planned')
          timer = undefined
          now = due.at
          await due.run()
        },
      }
    }
    const one = (id: string, join?: ChatHistorySession['join']): ChatHistorySession => ({
      sessionId: sid(id),
      agentKind: 'claude-code',
      cwd: '/w',
      ...(join ? { join } : {}),
    })

    test('a session that comes up after the link is copied at the next look, ten minutes on', async () => {
      const server = new FakeServer([])
      const w = linked(server, { a: [item(0), item(1)] })
      await w.backfill.linkUp()
      expect(w.waiting()).toBe(HISTORY_LOOK_MS)
      server.sessions.push(one('a'))
      await w.look()
      expect(server.states.get('a')).toBe('done')
      expect(w.waiting()).toBe(HISTORY_LOOK_MS)
      w.backfill.close()
      expect(w.waiting()).toBeUndefined()
    })

    test('a look asks nothing and reads nothing while live items wait to leave', async () => {
      const server = new FakeServer([])
      const w = linked(server, { a: [item(0)] })
      await w.backfill.linkUp()
      server.sessions.push(one('a'))
      server.outbox = 2
      const asked = server.listCalls
      await w.look()
      expect(server.listCalls).toBe(asked)
      expect(w.reads).toEqual([])
      expect(server.outbox).toBe(2)
      server.outbox = 0
      await w.look()
      expect(server.states.get('a')).toBe('done')
    })

    test('a source too long to cut is read once, said at once, and read again only when its start moved', async () => {
      // Pages without end: the read gives up at its limit.
      const page = Array.from({ length: 5_000 }, (_, n) => item(n, { id: '', cursor: '' }))
      const endless = {
        readSlice: async () => ({ items: page, head: `h${Math.random()}`, hasMore: true }),
      } as unknown as TranscriptSource
      const server = new FakeServer([one('long')])
      const w = linked(server, {}, { readSource: async () => endless })
      await w.backfill.linkUp()
      expect(w.problems).toEqual([['long', 'unreadable']])
      await w.look()
      await w.look()
      await w.backfill.linkUp()
      expect(w.reads).toEqual(['long'])
      expect(w.problems).toHaveLength(1)
      server.sessions[0] = one('long', { key: 'item-1', seq: 1 })
      await w.look()
      expect(w.reads).toEqual(['long', 'long'])
    })

    test('a problem the server did not save is told again at a later look, without reading the source again, and never holds up another session', async () => {
      const page = Array.from({ length: 5_000 }, (_, n) => item(n, { id: '', cursor: '' }))
      const endless = {
        readSlice: async () => ({ items: page, head: `h${Math.random()}`, hasMore: true }),
      } as unknown as TranscriptSource
      const server = new FakeServer([one('long'), one('b')])
      server.savesProblems = false
      const w = linked(
        server,
        {},
        {
          readSource: async (session) =>
            session.sessionId === 'long' ? endless : sliceSource([item(0)]),
        },
      )
      await w.backfill.linkUp()
      // The pass went past it.
      expect(server.states.get('b')).toBe('done')
      expect(w.asked).toEqual([['long', 'unreadable']])
      await w.look()
      expect(w.asked).toHaveLength(2)
      expect(w.problems).toEqual([])
      // The server is updated: told at the next link, once.
      server.savesProblems = true
      await w.backfill.linkUp()
      expect(w.problems).toEqual([['long', 'unreadable']])
      await w.look()
      expect(w.asked).toHaveLength(3)
      expect(w.reads.filter((id) => id === 'long')).toHaveLength(1)
    })

    test('a result the server did not save counts as a failure: the source is not read at every look', async () => {
      const server = new FakeServer([one('a')])
      server.refusesResult.add('a')
      const w = linked(server, { a: [item(0)] })
      await w.backfill.linkUp()
      await w.look()
      await w.look()
      expect(w.reads).toHaveLength(2)
      server.refusesResult.clear()
      await w.look()
      expect(server.states.get('a')).toBe('done')
    })

    test('a source that cannot be read is said after three tries, tried less and less, and taken back', async () => {
      const server = new FakeServer([one('a')])
      let broken = true
      const w = linked(
        server,
        {},
        {
          readSource: async () => {
            if (broken) throw new Error('EACCES')
            return sliceSource([item(0)])
          },
        },
      )
      await w.backfill.linkUp()
      await w.look()
      expect(w.reads).toHaveLength(2)
      expect(w.problems).toEqual([])
      await w.look() // Not due: it waits twenty minutes after the second try.
      expect(w.reads).toHaveLength(2)
      await w.look()
      expect(w.reads).toHaveLength(3)
      expect(w.problems).toEqual([['a', 'unreadable']])
      broken = false
      for (let n = 0; n < 4; n += 1) await w.look()
      expect(server.states.get('a')).toBe('done')
      expect(w.problems).toHaveLength(1)
    })

    test('uploads that keep failing are said, and never keep the other sessions waiting', async () => {
      const server = new FakeServer([one('a'), one('b')])
      const w = linked(
        server,
        { a: [item(0)], b: [item(0)] },
        {
          fetch: (async (url: string | URL, init?: RequestInit) => {
            if (String(url).includes('/a/')) throw new Error('connection reset')
            return await server.fetch(url, init)
          }) as unknown as typeof fetch,
        },
      )
      await w.backfill.linkUp()
      for (let n = 0; n < 3; n += 1) await w.look()
      expect(server.states.get('b')).toBe('done')
      expect(server.states.has('a')).toBe(false)
      expect(w.problems).toEqual([['a', 'not-sent']])
    })
  })
})
