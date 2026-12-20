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
// machine off, so the page carries no offline flag. An empty conversation whose
// older history its machine has not copied up yet (the session row has no
// `historyState`, POD-9060) says "Older history is still being copied from the
// machine"; once the history is handled, or when the machine is revoked and never
// will send it, nothing is said.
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
  it.each([
    ['not handled yet', undefined, null, true],
    ['handled', 'done', null, false],
    ['on a revoked machine', undefined, '2026-12-01T00:00:00.000Z', false],
  ] as const)('an empty conversation whose older history is %s', async (_, historyState, revokedAt, shown) => {
    storeSessions = [
      meta({
        status: 'hibernated',
        machineId: asMachineId('m1'),
        machineName: 'desk',
        ...(historyState ? { historyState } : {}),
      } as Partial<SessionViewInput>),
    ]
    storeMachines = [{ id: 'm1', name: 'desk', online: false, revokedAt }]
    act(() => {
      setFakeStore({})
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    expect(reads).toHaveLength(1)
    await act(async () => {
      reads[0]?.resolve({ items: [], hasMore: false })
    })
    await flush()
    await waitFor(() => expect(container.textContent).not.toBe(''))
    const marker = container.querySelector('[data-testid="transcript-history-copying"]')
    if (shown)
      expect(marker?.textContent).toBe('Older history is still being copied from the machine')
    else expect(marker).toBeNull()
  })

  it('half 2: live banner comes from live machine presence, not the frozen transcript flag', async () => {
    storeSessions = [
      meta({
        status: 'live',
        machineId: asMachineId('m1'),
        machineName: 'desk',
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
    expect(
      container.querySelector('[data-testid="transcript-history-copying"]')?.textContent,
    ).toContain('Older history is still being copied')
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
    expect(container.querySelector('[data-testid="transcript-history-copying"]')).toBeNull()
    expect(reads).toHaveLength(1)
  })
})

it('the live offline banner reads the machine record name beside its live condition', async () => {
  const raw = meta({
    status: 'live',
    machineId: asMachineId('m1'),
    machineName: 'Old session name',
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
