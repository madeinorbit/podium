import type { SessionView, SessionViewInput } from '@podium/client-core/session-values'
import type { TranscriptFollowEvent } from '@podium/client-core/transcript'
import { asMachineId, asSessionId, type SessionId, type TranscriptItem } from '@podium/model'
import { waitFor } from '@testing-library/react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import './test-support/client-core-mock'
import { setFakeStore } from './test-support/fake-store-handle'

// ---------------------------------------------------------------------------
// POD-4808, POD-9056: a chat whose machine is offline.
// The conversation is read from Podium's own store (POD-9056), the same with the
// machine off, so the page carries no offline flag. A conversation whose older
// messages its machine has not sent yet (the session row has no `historyState`,
// POD-9060) says so, why, and what comes next (POD-9195); once they are here, or
// when there never were any, nothing is said.
// The 'machine is offline' banner comes from the client's LIVE machine presence
// (session.machineId -> store machines' online), so it appears when the machine
// drops and clears when it returns without any re-read.
// ---------------------------------------------------------------------------

type DeltaCb = (items: TranscriptItem[], meta?: { reset: boolean }) => void

const fakeHub = {
  subscribes: [] as Array<{ sessionId: SessionId; fromRev: number; cb: DeltaCb }>,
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
    this.subscribes.push({ sessionId, fromRev: fromRev(), cb })
    return {
      refollow: () => this.refollows.push({ sessionId, fromRev: fromRev() }),
      close() {},
    }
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

const fakeReplica = {
  available: true,
  hydrate: async () => ({ sessions: [], issues: [], conversations: [], cursor: null }),
  applySnapshot: () => {},
  applyChanges: () => {},
  getCursor: () => null,
  setCursor: () => {},
}

let storeSessions: SessionView[] = []
let storeMachines: Array<{
  id: string
  name: string
  online: boolean
  availability?: { daemon: boolean }
  revokedAt?: string | null
}> = []

vi.mock('@/app/store', () => {
  const useStore = () => ({
    hub: fakeHub,
    trpc: fakeTrpc,
    replica: fakeReplica,
    sessions: storeSessions,
    machines: storeMachines,
    drafts: {},
    setSessionDraft: vi.fn(),
    resumeAndSend: vi.fn(async () => {}),
    // The outbox chat send actions (POD-4762); these tests never send.
    sendChat: vi.fn(async () => ({ state: 'sent' as const })),
    chatSendsFor: () => [],
    discardChat: vi.fn(async () => {}),
    setPanelMode: vi.fn(),
    openFile: vi.fn(),
    httpOrigin: 'http://x',
  })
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

function meta(over: Partial<SessionViewInput>): SessionView {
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
  } as unknown as SessionView
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  reads.length = 0
  fakeHub.subscribes.length = 0
  fakeHub.refollows.length = 0
  storeSessions = [meta({})]
  storeMachines = []
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.clearAllMocks()
})

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  })
}

describe('ChatView machine-offline history (POD-4808)', () => {
  const note = () => container.querySelector('[data-testid="older-messages-note"]')?.textContent
  const kept = {
    id: 'a',
    cursor: 'c1',
    role: 'assistant',
    text: 'kept',
    ts: '2026-12-03T12:00:00.000Z',
    seq: 1,
    rev: 1,
  } as TranscriptItem
  async function open(
    historyState: 'done' | 'none' | 'cannot-join' | undefined,
    machine: { online: boolean; revokedAt?: string | null },
    items: TranscriptItem[],
  ) {
    storeSessions = [
      meta({
        status: 'hibernated',
        machineId: asMachineId('m1'),
        machineName: 'desk',
        ...(historyState ? { historyState } : {}),
      } as Partial<SessionViewInput>),
    ]
    storeMachines = [{ id: 'm1', name: 'desk', ...machine }]
    act(() => {
      setFakeStore({})
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    expect(reads).toHaveLength(1)
    await act(async () => {
      reads[0]?.resolve({
        items,
        ...(items.length ? { head: 's:1', tail: 'c1' } : {}),
        hasMore: false,
        rev: items.length,
        historyState: historyState ?? null,
      } as never)
    })
    await flush()
    await waitFor(() => expect(container.textContent).toContain(items.length ? 'kept' : 'Claude'))
  }

  it.each([
    [
      'still loading',
      undefined,
      { online: true },
      'The messages of this chat are still loading from desk. They will appear here on their own.',
    ],
    [
      'on an offline machine',
      undefined,
      { online: false },
      'The messages of this chat are on desk, which is offline. They will appear here once it is back online.',
    ],
    [
      'on a removed machine',
      undefined,
      { online: false, revokedAt: '2026-12-01T00:00:00.000Z' },
      'The messages of this chat can’t be shown. They were on desk, which is no longer connected to Podium.',
    ],
  ] as const)('an empty chat whose messages are %s says so, never "wrote nothing"', async (_, state, machine, text) => {
    await open(state, machine, [])
    expect(container.textContent).toContain(text)
    expect(container.textContent).not.toContain('This session wrote nothing')
  })

  it.each([
    'done',
    'none',
  ] as const)('an empty chat with its history %s wrote nothing', async (state) => {
    await open(state, { online: false }, [])
    expect(container.textContent).toContain('This session wrote nothing')
    expect(container.textContent).not.toContain('The messages of this chat')
  })

  it('above the oldest message, an offline machine is named once', async () => {
    await open(undefined, { online: false }, [kept])
    await waitFor(() =>
      expect(note()).toBe(
        'Older messages are on desk, which is offline. They will appear here once it is back online.',
      ),
    )
    expect(container.querySelector('[data-testid="transcript-machine-offline"]')).toBeNull()
  })

  it('older messages appear in the open chat when the machine has sent them, and the note goes', async () => {
    await open(undefined, { online: true }, [kept])
    await waitFor(() => expect(note()).toContain('still loading from desk'))
    storeSessions = [{ ...storeSessions[0]!, historyState: 'done' } as SessionView]
    act(() => {
      setFakeStore({})
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await waitFor(() => expect(reads).toHaveLength(2))
    expect(reads[1]?.input).toMatchObject({ anchor: 's:1', direction: 'before' })
    await act(async () => {
      reads[1]?.resolve({
        items: [{ ...kept, id: 'z', cursor: 'c0', text: 'from before', seq: 0, rev: 0 }],
        head: 's:0',
        hasMore: false,
        rev: 1,
        historyState: 'done',
      } as never)
    })
    await flush()
    await waitFor(() => expect(container.textContent).toContain('from before'))
    expect(note()).toBeUndefined()
  })

  it('half 2: live banner comes from live machine presence, not the frozen transcript flag', async () => {
    storeSessions = [
      meta({
        status: 'live',
        machineId: asMachineId('m1'),
        machineName: 'desk',
        historyState: 'done',
        agentState: {
          phase: 'working',
          since: new Date(Date.now() - 149_380).toISOString(),
          nativeSubagentCount: 0,
        },
      }),
    ]
    storeMachines = [{ id: 'm1', name: 'desk', online: false }]
    act(() => {
      setFakeStore({})
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    expect(reads).toHaveLength(1)
    // NOTE: no offline flag on the transcript page — the banner must still
    // show, because it reads live presence (session.machineId -> machines).
    await act(async () => {
      reads[0]?.resolve({
        items: [
          {
            id: 'tool-1',
            cursor: 'c1',
            role: 'tool',
            text: '',
            toolName: 'Bash',
            toolInput: 'bun test',
            ts: new Date(Date.now() - 149_380).toISOString(),
          } as TranscriptItem,
        ],
        head: 'c1',
        tail: 'c1',
        hasMore: false,
      })
    })
    await flush()
    await waitFor(() => expect(container.textContent).toContain('Waiting on shell'))
    const marker = container.querySelector('[data-testid="transcript-machine-offline"]')
    expect(marker).not.toBeNull()
    expect(marker?.textContent).toContain('desk')
    expect(marker?.textContent?.toLowerCase()).toContain('offline')
    // Machine comes back online: the banner clears from live presence alone —
    // no transcript re-read is needed for the clear (a reconnect re-read may
    // still be in flight behind it; the banner must already be gone).
    storeMachines = [{ id: 'm1', name: 'desk', online: true }]
    act(() => {
      setFakeStore({})
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await flush()
    await waitFor(() =>
      expect(container.querySelector('[data-testid="transcript-machine-offline"]')).toBeNull(),
    )
  })

  it('POD-4830: supervised daemon loss (online true, degraded) still shows the live banner', async () => {
    storeSessions = [
      meta({
        status: 'live',
        machineId: asMachineId('m1'),
        machineName: 'desk',
        historyState: 'done',
        agentState: {
          phase: 'working',
          since: new Date(Date.now() - 149_380).toISOString(),
          nativeSubagentCount: 0,
        },
      }),
    ]
    // The server keeps `online` true (degraded) while the daemon is gone —
    // the banner must read the daemon too, or a frozen daemon never shows.
    storeMachines = [{ id: 'm1', name: 'desk', online: true, availability: { daemon: false } }]
    act(() => {
      setFakeStore({})
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    expect(reads).toHaveLength(1)
    await act(async () => {
      reads[0]?.resolve({
        items: [
          {
            id: 'tool-1',
            cursor: 'c1',
            role: 'tool',
            text: '',
            toolName: 'Bash',
            toolInput: 'bun test',
            ts: new Date(Date.now() - 149_380).toISOString(),
          } as TranscriptItem,
        ],
        head: 'c1',
        tail: 'c1',
        hasMore: false,
      })
    })
    await flush()
    await waitFor(() => expect(container.textContent).toContain('Waiting on shell'))
    const marker = container.querySelector('[data-testid="transcript-machine-offline"]')
    expect(marker).not.toBeNull()
    expect(marker?.textContent).toContain('desk')
    // Daemon reattaches: the banner clears from live presence alone.
    storeMachines = [{ id: 'm1', name: 'desk', online: true, availability: { daemon: true } }]
    act(() => {
      setFakeStore({})
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await flush()
    await waitFor(() =>
      expect(container.querySelector('[data-testid="transcript-machine-offline"]')).toBeNull(),
    )
  })

  it('the machine coming back reads nothing: the follow brings what it wrote (POD-9057)', async () => {
    storeSessions = [
      meta({ status: 'hibernated', machineId: asMachineId('m1'), machineName: 'desk' }),
    ]
    storeMachines = [{ id: 'm1', name: 'desk', online: false }]
    act(() => {
      setFakeStore({})
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    expect(reads).toHaveLength(1)
    await act(async () => {
      reads[0]?.resolve({ items: [], hasMore: false, rev: 0 } as never)
    })
    await flush()
    await waitFor(() => expect(fakeHub.subscribes).toHaveLength(1))
    // After a hosted move chat packs are already present. The history still owed by
    // this machine is signalled until its next delivery fills the open chat.
    expect(container.textContent).toContain('The messages of this chat are on desk')
    // The machine reconnects: no read, no reload; the conversation follows on from rev 0.
    storeMachines = [{ id: 'm1', name: 'desk', online: true }]
    act(() => {
      setFakeStore({})
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await flush()
    expect(reads).toHaveLength(1)
    expect(fakeHub.subscribes[0]?.fromRev).toBe(0)
    await act(async () => {
      fakeHub.subscribes[0]?.cb([
        { id: 'a', cursor: 'c1', role: 'assistant', text: 'reconnected history', seq: 1, rev: 1 },
      ])
    })
    await flush()
    await waitFor(() => expect(container.textContent).toContain('reconnected history'))
    expect(reads).toHaveLength(1)
  })
})

it('the live offline banner reads the machine record name beside its live condition', async () => {
  const raw = meta({
    status: 'live',
    machineId: asMachineId('m1'),
    machineName: 'Old session name',
    historyState: 'done',
    agentState: {
      phase: 'working',
      since: new Date(Date.now() - 149_380).toISOString(),
      nativeSubagentCount: 0,
    },
  })
  storeSessions = [raw]
  // Listing-shaped fixtures publish name as a durable machine record and
  // online as its separate live condition, just as the current feed does.
  storeMachines = [{ id: 'm1', name: 'Renamed home', online: false }]
  act(() => {
    setFakeStore({})
    root.render(<ChatView sessionId={asSessionId('s1')} />)
  })
  await act(async () => {
    reads[0]?.resolve({
      items: [
        {
          id: 'tool-home',
          cursor: 'c-home',
          role: 'tool',
          text: '',
          toolName: 'Bash',
          toolInput: 'pwd',
          ts: new Date(Date.now() - 149_380).toISOString(),
        } as TranscriptItem,
      ],
      head: 'c-home',
      tail: 'c-home',
      hasMore: false,
    })
  })
  await flush()
  const marker = container.querySelector('[data-testid="transcript-machine-offline"]')
  expect(marker?.textContent).toContain('Renamed home')
  expect(marker?.textContent).not.toContain('Old session name')
  act(() => {
    storeMachines = [{ id: 'm1', name: 'Renamed again', online: false }]
    setFakeStore({})
    root.render(<ChatView sessionId={asSessionId('s1')} />)
  })
  await waitFor(() => expect(marker?.textContent).toContain('Renamed again'))
})
