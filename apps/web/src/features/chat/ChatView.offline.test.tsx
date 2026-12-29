import type { TranscriptFollowEvent } from '@podium/client-core/transcript'
import {
  asSessionId,
  type SessionId,
  type SessionMeta,
  type SessionMetaInput,
  type TranscriptItem,
} from '@podium/model'
import { waitFor } from '@testing-library/react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import './test-support/client-core-mock'
import { outboxChatSendActions } from './test-support/outbox-chat-send'

// ---------------------------------------------------------------------------
// ChatView offline-copy path (docs/spec/thin-client-replica.md §2.3): a failed
// transcript read serves the replica's cached window with the "offline copy"
// notice; a successful read writes through into the replica and clears it.
// ---------------------------------------------------------------------------

type DeltaCb = (items: TranscriptItem[], meta?: { reset: boolean }) => void

const fakeHub = {
  subscribes: [] as Array<{
    sessionId: SessionId
    fromRev: number
    cb: DeltaCb
    listener: (event: TranscriptFollowEvent) => void
  }>,
  refollows: [] as Array<{ sessionId: SessionId; fromRev: number }>,
  // The conversation follows from a rev (POD-9057); a test pushes items as the follow would.
  followTranscript(
    sessionId: SessionId,
    fromRev: () => number,
    listener: (event: TranscriptFollowEvent) => void,
  ): { refollow(): void; close(): void } {
    // A reset is what the server now says as `transcriptReread`.
    const cb: DeltaCb = (items, meta) =>
      listener(meta?.reset ? { kind: 'reread' } : { kind: 'items', items })
    this.subscribes.push({ sessionId, fromRev: fromRev(), cb, listener })
    return {
      refollow: () => this.refollows.push({ sessionId, fromRev: fromRev() }),
      close() {},
    }
  },
  // The live link (POD-9057 "behind since"): a test takes it down and brings it back.
  health: 'connected' as 'connected' | 'down',
  healthListeners: new Set<(health: { status: string }) => void>(),
  connectionHealth() {
    return { status: this.health }
  },
  on(kind: string, listener: (health: { status: string }) => void): () => void {
    if (kind !== 'connectionHealth') return () => {}
    this.healthListeners.add(listener)
    return () => this.healthListeners.delete(listener)
  },
  setHealth(status: 'connected' | 'down') {
    this.health = status
    for (const listener of [...this.healthListeners]) listener({ status })
  },
}

interface ReadCall {
  input: { sessionId: SessionId; anchor?: string; direction: 'before' | 'after'; limit: number }
  resolve: (r: { items: TranscriptItem[]; head?: string; tail?: string; hasMore: boolean }) => void
  reject: (err: unknown) => void
}

const reads: ReadCall[] = []
const fakeTrpc = {
  sessions: {
    transcriptRead: {
      query(input: ReadCall['input']) {
        return new Promise((resolve, reject) => {
          reads.push({ input, resolve, reject })
        })
      },
    },
    sendText: { mutate: vi.fn(async () => {}) },
    answerAskUserQuestion: { mutate: vi.fn(async () => {}) },
    uploadImage: { mutate: vi.fn(async () => ({ path: '/x' })) },
  },
}

/** Recording replica fake: stored pages served by key + a log of write-throughs. */
const fakeReplica = {
  available: true,
  windows: new Map<string, { items: TranscriptItem[]; savedAt: number }>(),
  puts: [] as Array<{ key: string; items: TranscriptItem[] }>,
  hydrate: async () => ({ sessions: [], issues: [], conversations: [], cursor: null }),
  applySnapshot: () => {},
  applyChanges: () => {},
  getCursor: () => null,
  setCursor: () => {},
  transcripts: {
    load: async (key: string): Promise<{ items: TranscriptItem[]; savedAt: number } | undefined> =>
      fakeReplica.windows.get(key),
    loadBefore: async () => undefined,
    write(key: string, window: () => readonly TranscriptItem[]): void {
      const items = [...window()]
      fakeReplica.puts.push({ key, items })
      fakeReplica.windows.set(key, { items, savedAt: Date.now() })
    },
  },
}

let storeSessions: SessionMeta[] = []

// Every chat send runs the REAL outbox, draining into `fakeTrpc` (POD-4762).
const chatSend = outboxChatSendActions(() => fakeTrpc)

vi.mock('@/app/store', () => {
  const useStore = () => ({
    hub: fakeHub,
    trpc: fakeTrpc,
    replica: fakeReplica,
    sessions: storeSessions,
    drafts: {},
    setSessionDraft: vi.fn(),
    sendChat: chatSend.sendChat,
    chatSendsFor: chatSend.chatSendsFor,
    discardChat: chatSend.discardChat,
    setPanelMode: vi.fn(),
    openFile: vi.fn(),
    httpOrigin: 'http://x',
  })
  // The selector-store hook reads slices off the same store shape.
  return {
    useStore,
    useSession: (id: string | undefined) =>
      storeSessions.find((session) => session.sessionId === id),
    useSessionDraft: () => '',
    useSessionExitKind: () => undefined,
    readFixture: (sel: (s: unknown) => unknown) => sel(useStore() as never),
  }
})

vi.mock('@/lib/voice', () => ({
  useVoiceInput: () => ({ supported: false, listening: false, toggle: vi.fn() }),
}))
vi.mock('@/lib/markdown', () => ({ renderMarkdown: (t: string) => `<p>${t}</p>` }))

const { ChatView } = await import('./ChatView')

function meta(over: Partial<SessionMetaInput>): SessionMeta {
  return {
    sessionId: asSessionId('s1'),
    agentKind: 'claude-code',
    title: 't',
    cwd: '/w',
    status: 'live',
    createdAt: '2026-06-03T00:00:00.000Z',
    lastActiveAt: '2026-06-03T00:00:00.000Z',
    origin: { kind: 'spawn' },
    archived: false,
    readAt: null,
    unread: false,
    ...over,
  } as unknown as SessionMeta
}

function item(id: string, cursor: string, text: string): TranscriptItem {
  return { id, cursor, role: 'assistant', text }
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  reads.length = 0
  fakeHub.subscribes.length = 0
  fakeHub.refollows.length = 0
  fakeHub.health = 'connected'
  fakeHub.healthListeners.clear()
  fakeReplica.windows.clear()
  fakeReplica.puts.length = 0
  storeSessions = [meta({})]
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  chatSend.reset()
  act(() => root.unmount())
  container.remove()
  vi.clearAllMocks()
})

/** The network read starts once the stored page is in hand (POD-5801). */
async function readIssued(): Promise<void> {
  await waitFor(() => expect(reads.length).toBeGreaterThan(0))
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  })
}

describe('ChatView offline transcript copy', () => {
  it('serves the cached window with the offline-copy notice when the read fails', async () => {
    fakeReplica.windows.set('s1', {
      items: [item('a', 'c1', 'cached hello'), item('b', 'c2', 'cached world')],
      savedAt: Date.parse('2026-07-01T10:00:00.000Z'),
    })
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await readIssued()
    expect(reads).toHaveLength(1)
    await act(async () => {
      reads[0]?.reject(new Error('fetch failed'))
    })
    await flush()
    // Cached reads settle before asynchronous transcript computation paints the rows.
    await waitFor(() => expect(container.textContent).toContain('cached hello'))
    expect(container.textContent).toContain('cached world')
    const notice = container.querySelector('[data-notice="offline"]')
    expect(notice?.textContent).toContain('Offline copy')
    expect(notice?.textContent).toContain('as of')
  })

  it('settles to the empty state (no notice) on a failed read with no cache', async () => {
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await readIssued()
    await act(async () => {
      reads[0]?.reject(new Error('fetch failed'))
    })
    await flush()
    expect(container.querySelector('[data-notice="offline"]')).toBeNull()
    expect(container.querySelector('[data-testid="transcript-empty-state"]')).not.toBeNull()
  })

  it('writes a successful read through into the replica and shows no notice', async () => {
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await readIssued()
    await act(async () => {
      reads[0]?.resolve({
        items: [item('a', 'c1', 'live one'), item('b', 'c2', 'live two')],
        head: 'c1',
        tail: 'c2',
        hasMore: false,
      })
    })
    await flush()
    expect(container.textContent).toContain('live one')
    expect(container.querySelector('[data-notice="offline"]')).toBeNull()
    expect(fakeReplica.puts).toHaveLength(1)
    expect(fakeReplica.puts[0]?.key).toBe('s1')
    expect(fakeReplica.puts[0]?.items.map((i) => i.id)).toEqual(['a', 'b'])
  })

  it('a later successful read clears the offline-copy notice', async () => {
    fakeReplica.windows.set('s1', {
      items: [item('a', 'c1', 'stale cached')],
      savedAt: Date.now(),
    })
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} active={false} />)
    })
    await readIssued()
    await act(async () => {
      reads[0]?.reject(new Error('offline'))
    })
    await flush()
    expect(container.querySelector('[data-notice="offline"]')).not.toBeNull()
    // Becoming active triggers a re-read (the becameActive refresh) — succeed it.
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} active={true} />)
    })
    await flush()
    expect(reads.length).toBeGreaterThanOrEqual(2)
    await act(async () => {
      reads.at(-1)?.resolve({
        items: [item('z', 'c9', 'fresh from server')],
        head: 'c9',
        tail: 'c9',
        hasMore: false,
      })
    })
    await flush()
    expect(container.textContent).toContain('fresh from server')
    expect(container.querySelector('[data-notice="offline"]')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// CACHE-FIRST (POD-700). The same cached window the offline path falls back to
// is also the fastest thing this pane can paint when the server IS reachable:
// the read costs p50 545ms and up to 8.7s on a cold panel open, and the pane
// used to hold nothing for all of it. Seeding is a first-frame paint, not a
// fallback, so it must not borrow any of the offline path's other claims.
// ---------------------------------------------------------------------------
describe('ChatView cache-first transcript', () => {
  it('paints the cached window before the read resolves, with no offline notice', async () => {
    fakeReplica.windows.set('s1', {
      items: [item('a', 'c1', 'cached hello')],
      savedAt: Date.parse('2026-07-01T10:00:00.000Z'),
    })
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await readIssued()
    // The read is in flight and has answered nothing yet.
    expect(reads).toHaveLength(1)
    expect(container.textContent).toContain('cached hello')
    const refreshNotice = container.querySelector('[data-notice="transcript-refreshing"]')
    expect(refreshNotice?.textContent).toContain('Updating transcript')
    expect(refreshNotice?.textContent).toContain('showing previous messages')
    // Not the offline path: the server was never unreachable, so no notice.
    expect(container.querySelector('[data-notice="offline"]')).toBeNull()
    // And not the cold state either — there is real content on screen.
    expect(container.querySelector('[data-testid="transcript-cold"]')).toBeNull()
  })

  it('lets the read reconcile the seed rather than replacing the pane', async () => {
    fakeReplica.windows.set('s1', {
      items: [item('a', 'c1', 'cached hello')],
      savedAt: Date.now(),
    })
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await readIssued()
    await act(async () => {
      reads[0]?.resolve({
        items: [item('a', 'c1', 'cached hello'), item('b', 'c2', 'newer turn')],
        head: 'c1',
        tail: 'c2',
        hasMore: false,
      })
    })
    await flush()
    // The seed is not duplicated by the read that supersedes it.
    expect(container.textContent).toContain('newer turn')
    expect(container.textContent?.match(/cached hello/g)).toHaveLength(1)
    expect(container.querySelector('[data-notice="transcript-refreshing"]')).toBeNull()
  })

  it('keeps qualifying cached rows when the current read is empty', async () => {
    fakeReplica.windows.set('s1', {
      items: [item('a', 'c1', 'cached hello')],
      savedAt: Date.now(),
    })
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await readIssued()
    await act(async () => {
      reads[0]?.resolve({ items: [], hasMore: false })
    })
    await flush()

    expect(container.textContent).toContain('cached hello')
    const notice = container.querySelector('[data-notice="transcript-refreshing"]')
    expect(notice?.textContent).toContain('Transcript may be outdated')
    expect(notice?.textContent).toContain('waiting for current messages')
  })

  it('shows the cold transcript when the session has never been read here', async () => {
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await readIssued()
    expect(container.querySelector('[data-testid="transcript-cold"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="transcript-empty-state"]')).toBeNull()
  })

  // The cache answers "what did we read last time", never "does this conversation
  // have anything in it" — only the read settles that. A seeded pane whose read
  // comes back empty must still be able to reach the terminal empty state.
  it('leaves the empty answer to the read, not to the cache', async () => {
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await readIssued()
    await act(async () => {
      reads[0]?.resolve({ items: [], hasMore: false })
    })
    await flush()
    expect(container.querySelector('[data-testid="transcript-empty-state"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="transcript-cold"]')).toBeNull()
  })

  it('ends a cached two-message OpenCode chat when the server confirms the whole page', async () => {
    storeSessions = [meta({ agentKind: 'opencode' })]
    const items: TranscriptItem[] = [
      { id: 'prompt', role: 'user', text: 'Ready?', seq: 1, rev: 1 },
      { id: 'answer', role: 'assistant', text: 'Ready to go.', seq: 2, rev: 2 },
    ]
    fakeReplica.windows.set('s1', { items, savedAt: Date.now() })
    act(() => root.render(<ChatView sessionId={asSessionId('s1')} />))
    await readIssued()
    await waitFor(() => expect(container.textContent).toContain('Ready to go.'))
    await act(async () => {
      reads[0]?.resolve({ items, head: 's:1', tail: 's:2', hasMore: false })
    })
    await flush()
    expect(container.textContent).toContain('Ready?')
    expect(container.querySelector('.transcript-pager')).toBeNull()
    expect(reads).toHaveLength(1)
  })

  // Back-paging needs an anchor, and the anchor arrives with the read. A seeded
  // pane must not offer a page it would refuse to fetch.
  it('offers no earlier-transcript pager until the read supplies an anchor', async () => {
    fakeReplica.windows.set('s1', {
      items: [item('a', 'c1', 'cached hello')],
      savedAt: Date.now(),
    })
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await readIssued()
    expect(container.textContent).toContain('cached hello')
    expect(container.querySelector('.transcript-pager')).toBeNull()
    await act(async () => {
      reads[0]?.resolve({
        items: [item('a', 'c1', 'cached hello')],
        head: 'c1',
        tail: 'c1',
        hasMore: true,
      })
    })
    await flush()
    // With an anchor in hand it is a real affordance again.
    expect(container.querySelector('.transcript-pager')).not.toBeNull()
  })

  // A seeded window has no live subscription behind it, so re-activating a pane
  // that only ever painted from cache must still go to the server.
  it('does not let a seeded window stand in for a re-read on re-activation', async () => {
    fakeReplica.windows.set('s1', {
      items: [item('a', 'c1', 'cached hello')],
      savedAt: Date.now(),
    })
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} active={false} />)
    })
    await readIssued()
    await act(async () => {
      reads[0]?.reject(new Error('still starting up'))
    })
    await flush()
    const before = reads.length
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} active={true} />)
    })
    await flush()
    expect(reads.length).toBeGreaterThan(before)
  })
})

describe('ChatView "behind since" (POD-9057)', () => {
  it('says the chat is behind once the link is down 5 s, outside the list, and clears on following', async () => {
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await readIssued()
    await act(async () => {
      reads[0]?.resolve({
        items: [item('a', 'c1', 'held')],
        head: 'c1',
        tail: 'c1',
        hasMore: false,
        rev: 1,
      } as never)
    })
    await flush()
    const follow = fakeHub.subscribes.at(-1)
    expect(follow?.fromRev).toBe(1)
    const behind = () => container.querySelector('[data-notice="behind"]')
    const advance = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms)
      })
    }
    vi.useFakeTimers()
    try {
      act(() => fakeHub.setHealth('down'))
      await advance(4_999)
      expect(behind()).toBeNull()
      await advance(1)
      expect(behind()?.textContent).toContain('Behind')
      expect(behind()?.textContent).toContain('since')
      // Not inside the scrolling list: it sits with the composer's notices.
      expect(behind()?.closest('.composer-notices')).not.toBeNull()
      // The link is back: still behind until the follow has caught up.
      act(() => fakeHub.setHealth('connected'))
      await advance(50)
      expect(behind()).not.toBeNull()
      act(() => follow?.listener({ kind: 'following', rev: 1 }))
      await advance(50)
      expect(behind()).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
