import type { TranscriptFollowEvent } from '@podium/client-core/transcript'
import { encodeCursor } from '@podium/harness/browser'
import { claudePromptTextMatches, transcriptRecordMapperFor } from '@podium/harness/metadata'
import {
  asSessionId,
  type MessageRecordWire,
  type SessionId,
  type SessionMeta,
  type SessionMetaInput,
  type TranscriptItem,
} from '@podium/model'
import { fireEvent } from '@testing-library/react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import measured283 from '../../../../../docs/measurements/pod-4982-claude-pasted-content/claude-2.1.283-gate-on.jsonl?raw'
import queued283 from '../../../../../docs/measurements/pod-4982-claude-pasted-content/claude-2.1.283-gate-on-queued.jsonl?raw'
import measured285 from '../../../../../docs/measurements/pod-4982-claude-pasted-content/claude-2.1.285-gate-on-boundaries.jsonl?raw'
import queued285 from '../../../../../docs/measurements/pod-4982-claude-pasted-content/claude-2.1.285-gate-on-queued.jsonl?raw'
import './test-support/client-core-mock'
import { fakeStoreHandle, resetFakeStore, setFakeStore } from './test-support/fake-store-handle'
import { outboxChatSendActions } from './test-support/outbox-chat-send'

// ---------------------------------------------------------------------------
// A controllable fake hub + tRPC, injected via the store mock. The hub records
// the (sessionId, fromRev, cb) of each followTranscript call so a test can push
// deltas (or none) and assert what renders.
// ---------------------------------------------------------------------------

type DeltaCb = (items: TranscriptItem[], meta?: { reset: boolean }) => void

interface ReadCall {
  input: { sessionId: SessionId; anchor?: string; direction: 'before' | 'after'; limit: number }
  resolve: (r: {
    items: TranscriptItem[]
    head?: string
    tail?: string
    hasMore: boolean
    rev?: number
  }) => void
}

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
  // ChatView calls these on the hub indirectly via SessionConnection only in
  // native mode; the chat path doesn't, so stubs suffice.
}

const reads: ReadCall[] = []
const fakeTrpc = {
  sessions: {
    transcriptRead: {
      query(input: ReadCall['input']) {
        return new Promise((resolve) => {
          reads.push({ input, resolve })
        })
      },
    },
    sendText: {
      mutate: vi.fn(
        async (): Promise<{
          ok?: boolean
          disposition: string
          reason?: string
          queued?: boolean
          position?: number
        }> => ({
          disposition: 'delivered',
        }),
      ),
    },
    resumeAndSend: {
      mutate: vi.fn(
        async (_input: { sessionId: SessionId; text: string; mutationId?: string }) =>
          ({ ok: true, disposition: 'queued' }) as { ok: boolean; disposition: string },
      ),
    },
    // `reason` is optional but PRESENT in the contract: a stop can be refused
    // with one, and a fake that could not express that could not test it.
    interrupt: {
      mutate: vi.fn(async (): Promise<{ ok: boolean; reason?: string }> => ({ ok: true })),
    },
    answerAskUserQuestion: { mutate: vi.fn(async () => {}) },
    uploadImage: { mutate: vi.fn(async () => ({ path: '/x' })) },
  },
  messages: {
    cancel: { mutate: vi.fn(async () => ({ deliveryStatus: 'cancelled' })) },
    dismissNotice: { mutate: vi.fn(async () => ({ ok: true, dismissed: true })) },
  },
}

// Store ACTIONS, hoisted out of the `useStore` factory so they survive a
// re-render: the factory runs on every hook call, and inline `vi.fn()`s there
// would hand each render a fresh spy with no recorded calls.
// Every chat send runs the REAL outbox, draining into `fakeTrpc` (POD-4762).
const chatSend = outboxChatSendActions(() => fakeTrpc)
const storeActions = {
  setPanelMode: vi.fn((_sessionId: SessionId, _mode: 'chat' | 'native') => {}),
  setSessionDraft: vi.fn(),
  // Stop is a `session.interrupt` effect record naming the turn (POD-6397).
  interruptTurn: vi.fn(
    async (_sessionId: SessionId, _args: { turn?: string; messageId?: string }) => 'eff_1',
  ),
  endSession: vi.fn(async () => ({ ok: true })),
  dismissEffect: vi.fn(async () => {}),
}

let storeSessions: SessionMeta[] = []
let storeDrafts: Record<string, string> = {}
let storeExitKind: 'evicted' | 'removed' | undefined
const fakeUiValues = new Map<string, string>()
const fakeUiListeners = new Set<(changed: ReadonlySet<string>) => void>()
const fakeUiState = {
  get: (key: string) => fakeUiValues.get(key) ?? null,
  set: (key: string, value: string | null) => {
    if ((fakeUiValues.get(key) ?? null) === value) return
    if (value === null) fakeUiValues.delete(key)
    else fakeUiValues.set(key, value)
    for (const listener of [...fakeUiListeners]) listener(new Set([key]))
  },
  subscribe: (listener: (changed: ReadonlySet<string>) => void) => {
    fakeUiListeners.add(listener)
    return () => fakeUiListeners.delete(listener)
  },
}

// Inert replica stub — the offline-copy path has its own suite (ChatView.offline.test.tsx).
const fakeReplica = {
  available: false,
  hydrate: async () => ({ sessions: [], issues: [], conversations: [], cursor: null }),
  applySnapshot: () => {},
  applyChanges: () => {},
  getCursor: () => null,
  setCursor: () => {},
}

vi.mock('@/app/store', () => {
  const useStore = () => ({
    hub: fakeHub,
    trpc: fakeTrpc,
    replica: fakeReplica,
    sessions: storeSessions,
    drafts: storeDrafts,
    setSessionDraft: storeActions.setSessionDraft,
    sendChat: chatSend.sendChat,
    chatSendsFor: chatSend.chatSendsFor,
    discardChat: chatSend.discardChat,
    setPanelMode: storeActions.setPanelMode,
    interruptTurn: storeActions.interruptTurn,
    endSession: storeActions.endSession,
    dismissEffect: storeActions.dismissEffect,
    openFile: vi.fn(),
    httpOrigin: 'http://x',
    uiState: fakeUiState,
  })
  // The selector-store hook reads slices off the same store shape.
  return {
    useStore,
    useSession: (id: string | undefined) =>
      storeSessions.find((session) => session.sessionId === id),
    useSessionDraft: (id: string | undefined) => (id === undefined ? '' : (storeDrafts[id] ?? '')),
    useSessionExitKind: () => storeExitKind,
    readFixture: (sel: (s: unknown) => unknown) => sel(useStore() as never),
  }
})

// How a Stop's record ends; the fixture pool holds no effect records.
const stopEnds = vi.hoisted(() => vi.fn())
vi.mock('@podium/client-graph/write/await-effect', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@podium/client-graph/write/await-effect')>()),
  awaitEffect: stopEnds,
}))

// Voice + markdown touch browser APIs that are flaky under happy-dom — stub them.
vi.mock('@/lib/voice', () => ({
  useVoiceInput: () => ({ supported: false, listening: false, toggle: vi.fn() }),
}))
vi.mock('@/lib/markdown', () => ({
  renderMarkdown: (t: string) => `<p>${t}</p>`,
}))
vi.mock('@/lib/markdown-references', () => ({
  isKnownRefPrefix: () => true,
  getKnownRefPrefixesVersion: () => 0,
  subscribeKnownRefPrefixes: () => () => {},
}))

// Counts composer draws without changing them: the ask-anything regression
// below holds an agent-state publication that keeps the phase to none.
const composerRenders = vi.hoisted(() => vi.fn())
vi.mock('./ChatComposer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ChatComposer')>()
  const { createElement } = await import('react')
  return {
    ...actual,
    ChatComposer: (props: Parameters<typeof actual.ChatComposer>[0]) => {
      composerRenders()
      return createElement(actual.ChatComposer, props)
    },
  }
})

const { ChatView } = await import('./ChatView')
const { ASK_ANYTHING_EXAMPLES } = await import('./ask-anything-tip')
const { MemoryTipLog } = await import('@/features/tips/memory-tip-log')
const { TipContext } = await import('@/features/tips/tip-context')
const { TipEngine } = await import('@/features/tips/tip-engine')
const { publishScreenPoolFixture } = await import('@/test-support/mock-screen-pool')

/** `agentState`: what the fixture's feed or record says of the agent. */
function meta(over: Partial<SessionMetaInput> & { agentState?: unknown }): SessionMeta {
  return {
    sessionId: asSessionId('s1'),
    agentKind: 'claude-code',
    title: 't',
    cwd: '/w',
    status: 'live',
    createdAt: '2026-06-03T00:00:00.000Z',
    activityAt: '2026-06-03T00:00:00.000Z',
    origin: { kind: 'spawn' },
    archived: false,
    readAt: null,
    unread: false,
    ...over,
  } as unknown as SessionMeta
}

function item(id: string, cursor: string, text: string): TranscriptItem {
  return { id, cursor, role: 'assistant', text, answer: true }
}

function providerItem(
  id: string,
  role: 'user' | 'assistant',
  text: string,
  offset: number,
): TranscriptItem {
  return {
    id,
    role,
    answer: role === 'assistant',
    text,
    cursor: encodeCursor({ fileId: 'headless-thread', offset, uuid: id, sub: 0 }),
  }
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  reads.length = 0
  fakeHub.subscribes.length = 0
  fakeHub.refollows.length = 0
  storeSessions = [meta({})]
  storeDrafts = {}
  storeExitKind = undefined
  fakeUiValues.clear()
  fakeUiListeners.clear()
  // The chat reads its sent messages' records and the outbox off the store
  // handle (POD-4764); the outbox here is the real one the sends drain from.
  resetFakeStore()
  // The UI port survives the conversations. Publish the fixture's default
  // through it so a previous preference-off case cannot leave a cached read.
  fakeStoreHandle.ui.setDevicePref('podium.chat.stickyPrompts', 'true')
  setFakeStore({ chatSendsFor: chatSend.chatSendsFor })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  chatSend.reset()
  vi.clearAllMocks()
})

/** A synced record of a message sent into s1 (POD-4764). */
function sentRecord(
  id: string,
  body: string,
  over: Partial<MessageRecordWire> = {},
): MessageRecordWire {
  return {
    id,
    sessionId: asSessionId('s1'),
    senderUserId: 'usr_me',
    body,
    createdAt: '2026-06-03T00:00:01.000Z',
    status: 'stored',
    ...over,
  }
}

async function flush(): Promise<void> {
  // Let pending microtasks (the awaited tRPC query) settle inside act.
  await act(async () => {
    await Promise.resolve()
    // ChatView code-splits TranscriptFeed. A focused test run must not depend on
    // an earlier case having warmed that module before this helper settles.
    await vi.dynamicImportSettled()
    await Promise.resolve()
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  })
}

describe('ChatView read-then-subscribe', () => {
  it('double Escape interrupts a working native turn and recalls its prompt once it stopped', async () => {
    let end = (_stop: unknown): void => {}
    stopEnds.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          end = resolve
        }),
    )
    storeSessions = [
      meta({
        agentState: {
          phase: 'working',
          since: '2026-06-03T00:00:01.000Z',
          nativeSubagentCount: 0,
          turnStartedAt: '2026-06-03T00:00:01.000Z',
        },
      }),
    ]
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await act(async () => {
      reads[0]?.resolve({
        items: [{ id: 'u1', cursor: 'c1', role: 'user', text: 'tighten the copy' }],
        head: 'c1',
        tail: 'c1',
        hasMore: false,
      })
    })
    await flush()

    const textarea = container.querySelector('textarea')
    if (!textarea) throw new Error('chat composer missing')
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })

    // The Stop names the turn on screen, so it can never stop the next one.
    expect(storeActions.interruptTurn).toHaveBeenCalledWith('s1', {
      turn: '2026-06-03T00:00:01.000Z',
    })
    await flush()
    // Not before the agent has stopped: a prompt back in the box says it has (POD-9602).
    expect(storeActions.setSessionDraft).not.toHaveBeenCalled()
    await act(async () => end({ status: 'succeeded', result: { ended: 'stopped' } }))
    await flush()
    expect(storeActions.setSessionDraft).toHaveBeenCalledWith('s1', 'tighten the copy')
  })

  // POD-1214: the chord is armed by LIVENESS, not by the observed phase. The
  // observation lags the agent, so a session that has gone quiet-but-busy (or
  // whose observer is a beat behind) used to swallow both Escapes in silence —
  // the exact moment the operator wants out.
  it('interrupts a LIVE session whose observed phase is not working', async () => {
    storeSessions = [meta({ status: 'live', agentState: undefined })]
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await act(async () => {
      reads[0]?.resolve({
        items: [{ id: 'u1', cursor: 'c1', role: 'user', text: 'keep going' }],
        head: 'c1',
        tail: 'c1',
        hasMore: false,
      })
    })
    await flush()

    const textarea = container.querySelector('textarea')
    if (!textarea) throw new Error('chat composer missing')
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })

    // No observed turn to name: the Stop is for whatever turn runs.
    expect(storeActions.interruptTurn).toHaveBeenCalledWith('s1', {})
  })

  it('leaves the chord inert on a session that is not running', async () => {
    storeSessions = [meta({ status: 'exited', agentState: undefined })]
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await act(async () => {
      reads[0]?.resolve({ items: [], hasMore: false })
    })
    await flush()

    const textarea = container.querySelector('textarea')
    if (!textarea) throw new Error('chat composer missing')
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })

    expect(storeActions.interruptTurn).not.toHaveBeenCalled()
  })

  // A Stop that could not even be queued says so at once. A refusal by the
  // agent arrives later on the record, as the stuck notice with Kill.
  it('shows why a stop that could not be queued did not stop anything', async () => {
    storeActions.interruptTurn.mockRejectedValueOnce(
      new Error('Codex only takes an interrupt while it is working'),
    )
    storeSessions = [meta({ status: 'live', agentKind: 'codex', agentState: undefined })]
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await act(async () => {
      reads[0]?.resolve({ items: [], hasMore: false })
    })
    await flush()

    const textarea = container.querySelector('textarea')
    if (!textarea) throw new Error('chat composer missing')
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    await flush()

    const notice = container.querySelector('[data-notice="interrupt-error"]')
    expect(notice?.textContent).toContain('Not stopped')
    expect(notice?.textContent).toContain('only takes an interrupt while it is working')
  })

  it('renders a LIVE session transcript from the initial read even with ZERO hub deltas', async () => {
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    // The read-then-subscribe effect fires a transcriptRead.
    expect(reads).toHaveLength(1)
    expect(reads[0]?.input).toMatchObject({ sessionId: asSessionId('s1'), direction: 'before' })
    // Resolve it with a window — and push NO hub deltas.
    await act(async () => {
      reads[0]?.resolve({
        items: [item('a', 'c1', 'hello from read'), item('b', 'c2', 'world')],
        head: 'c1',
        tail: 'c2',
        hasMore: false,
        rev: 2,
      })
    })
    await flush()
    // The regression: items render purely from the read, no live stream needed.
    expect(container.textContent).toContain('hello from read')
    expect(container.textContent).toContain('world')
    // And the follow starts at the page's rev (POD-9057).
    expect(fakeHub.subscribes).toHaveLength(1)
    expect(fakeHub.subscribes[0]).toMatchObject({ sessionId: asSessionId('s1'), fromRev: 2 })
  })

  it('merges a live delta without duplicating an item already in the read window', async () => {
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await act(async () => {
      reads[0]?.resolve({
        items: [item('a', 'c1', 'first'), item('b', 'c2', 'second')],
        head: 'c1',
        tail: 'c2',
        hasMore: false,
      })
    })
    await flush()
    const cb = fakeHub.subscribes[0]?.cb
    // A live delta that REPEATS the last read item (c2) plus a genuinely new one.
    await act(async () => {
      cb?.([item('b', 'c2', 'second'), item('c', 'c3', 'third')], { reset: false })
    })
    await flush()
    expect(container.textContent).toContain('third')
    // 'second' must appear exactly once (no duplicate from the overlapping delta).
    const occurrences = container.textContent?.split('second').length ?? 0
    expect(occurrences - 1).toBe(1)
  })

  it('keeps provider user and assistant items unique through two reopen hydration cycles', async () => {
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })

    const hydrate = async (readIndex: number, offset: number): Promise<void> => {
      const user = providerItem('provider-user-1', 'user', 'unique operator prompt', offset)
      const assistant = providerItem(
        'provider-assistant-1',
        'assistant',
        'unique assistant reply',
        offset + 1,
      )
      await act(async () => {
        reads[readIndex]?.resolve({
          items: [user, assistant],
          head: user.cursor,
          tail: assistant.cursor,
          hasMore: false,
        })
      })
      await flush()
    }

    await hydrate(0, 10)
    const subscription = fakeHub.subscribes[0]?.cb

    for (let cycle = 0; cycle < 2; cycle++) {
      // The live observer and the durable re-read describe the same provider
      // items, but at later offsets — exactly the identity drift on reopen.
      await act(async () => {
        subscription?.(
          [
            providerItem('provider-user-1', 'user', 'unique operator prompt', 20 + cycle * 10),
            providerItem(
              'provider-assistant-1',
              'assistant',
              'unique assistant reply',
              21 + cycle * 10,
            ),
          ],
          { reset: false },
        )
        subscription?.([], { reset: true })
      })
      await hydrate(cycle + 1, 30 + cycle * 10)
    }

    const rows = [...container.querySelectorAll('.transcript-row')]
    const rowCount = (text: string): number =>
      rows.filter((row) => row.textContent?.includes(text)).length
    expect(rowCount('unique operator prompt')).toBe(1)
    expect(rowCount('unique assistant reply')).toBe(1)
  })

  it('re-reads the window when a reset delta arrives', async () => {
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await act(async () => {
      reads[0]?.resolve({
        items: [item('a', 'c1', 'old content')],
        head: 'c1',
        tail: 'c1',
        hasMore: false,
      })
    })
    await flush()
    expect(reads).toHaveLength(1)
    const cb = fakeHub.subscribes[0]?.cb
    await act(async () => {
      cb?.([], { reset: true })
    })
    // A reset triggers a fresh read.
    expect(reads).toHaveLength(2)
    await act(async () => {
      reads[1]?.resolve({
        items: [item('z', 'c9', 'fresh content')],
        head: 'c9',
        tail: 'c9',
        hasMore: false,
      })
    })
    await flush()
    expect(container.textContent).toContain('fresh content')
  })

  it('shows the standby state when the read resolves empty', async () => {
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await act(async () => {
      reads[0]?.resolve({ items: [], hasMore: false })
    })
    await flush()
    expect(container.querySelector('[data-testid="transcript-empty-state"]')).not.toBeNull()
  })

  it('does a read-then-subscribe for a PARKED (hibernated) session too — no parked gate', async () => {
    storeSessions = [meta({ status: 'hibernated' })]
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    // Same uniform path: an initial read, then a subscribe — no separate parked fetch.
    expect(reads).toHaveLength(1)
    await act(async () => {
      reads[0]?.resolve({
        items: [item('p', 'cp', 'parked history')],
        head: 'cp',
        tail: 'cp',
        hasMore: false,
      })
    })
    await flush()
    expect(container.textContent).toContain('parked history')
    expect(fakeHub.subscribes).toHaveLength(1)
  })

  it('makes the real operator row sticky after collapsed tools but excludes delivered mail', async () => {
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    const tools: TranscriptItem[] = [
      { id: 't1', cursor: 'c1', role: 'tool', text: '', toolName: 'Read', toolResult: 'ok' },
      { id: 't2', cursor: 'c2', role: 'tool', text: '', toolName: 'Grep', toolResult: 'ok' },
    ]
    const prompt: TranscriptItem = {
      id: 'u1',
      cursor: 'c3',
      role: 'user',
      text: 'LATEST PROMPT after tools',
    }
    const deliveredMail: TranscriptItem = {
      id: 'u2',
      cursor: 'c4',
      role: 'user',
      text: `[podium message msg_sticky · from issue:POD-16 · to your session · reply: podium mail reply msg_sticky]
This is agent mail, not the operator's latest prompt.
[end podium message msg_sticky]`,
    }
    await act(async () => {
      reads[0]?.resolve({
        items: [...tools, prompt, deliveredMail],
        head: 'c1',
        tail: 'c4',
        hasMore: false,
      })
    })
    await flush()

    const userRow = [...container.querySelectorAll<HTMLElement>('.transcript-row')].find((el) =>
      el.textContent?.includes('LATEST PROMPT after tools'),
    )
    expect(userRow).toBeDefined()
    if (!userRow) return
    // Two transcript tool blocks collapse into row 0, so the user block at
    // block index 2 is rendered as row 1. Sticky lookup must use that row index.
    expect(userRow.dataset.block).toBe('1')
    expect(userRow.dataset.operatorPrompt).toBe('true')
    // POD-993 round 2: the pin left the column. The row stays in flow and is
    // merely MARKED as one the shelf drawn over the feed may carry.
    expect(userRow.dataset.pinnable).toBe('true')
    expect(userRow.className).not.toContain('sticky')
    expect(container.querySelector('[data-testid="sticky-user-message"]')).toBeNull()

    const mailRow = [...container.querySelectorAll<HTMLElement>('.transcript-row')].find(
      (el) => el.querySelector('.mail-group') !== null,
    )
    expect(mailRow).toBeDefined()
    expect(mailRow?.dataset.operatorPrompt).toBeUndefined()
    expect(mailRow?.dataset.pinnable).toBeUndefined()
  })

  it('keeps operator prompts in normal flow when the device preference is disabled', async () => {
    fakeStoreHandle.ui.setDevicePref('podium.chat.stickyPrompts', 'false')
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await act(async () => {
      reads[0]?.resolve({
        items: [
          { id: 'u1', cursor: 'c1', role: 'user', text: 'NON STICKY PROMPT' },
          item('a1', 'c2', 'answer'),
        ],
        head: 'c1',
        tail: 'c2',
        hasMore: false,
      })
    })
    await flush()

    const userRow = [...container.querySelectorAll<HTMLElement>('.transcript-row')].find((el) =>
      el.textContent?.includes('NON STICKY PROMPT'),
    )
    expect(userRow?.dataset.operatorPrompt).toBe('true')
    expect(userRow?.className).not.toContain('sticky')
    // With the preference off no row is offered to the shelf at all.
    expect(userRow?.dataset.pinnable).toBeUndefined()
    expect(container.querySelector('[data-testid="pinned-brief"]')).toBeNull()
  })

  it('mounts the pinned-brief shelf before the feed so DOM order matches visual order', async () => {
    // POD-4829. The shelf is drawn OVER the top of the feed (absolute), but it
    // was mounted AFTER the scroller in DOM order — so any DOM-order reader
    // (text scrape, screen reader, tab order) met the scrolled-off operator
    // prompt AGAIN at the bottom, just before the composer's "Transcript
    // updated." live region, while the phone (which has no shelf) showed it
    // once. The transcript carries the prompt once; the shelf is the repeat.
    // It persists across reload and restart because it is derived from scroll
    // geometry, not from delivery state, and it carries a clock (unlike a
    // pending bubble) because it copies the row's own time.
    const promptText = 'the scrolled-off operator prompt'
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await act(async () => {
      reads[0]?.resolve({
        items: [
          {
            id: 'u1',
            cursor: 'c1',
            role: 'user',
            text: promptText,
            ts: '2026-09-29T13:59:00.000Z',
          },
          item('a1', 'c2', 'the answer'),
        ],
        head: 'c1',
        tail: 'c2',
        hasMore: false,
      })
    })
    await flush()

    const scroller = container.querySelector<HTMLElement>('[data-feed-scroller]')
    expect(scroller).not.toBeNull()
    if (!scroller) return
    // The browser scroll controller deliberately ignores a hidden, zero-height
    // viewport. Give this DOM-order fixture a visible viewport and an actually
    // scrolled-off prompt, then deliver its position notification.
    const prompt = scroller.querySelector<HTMLElement>('[data-operator-prompt="true"]')!
    expect(prompt.dataset.pinnable).toBe('true')
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, value: 600 },
      scrollHeight: { configurable: true, value: 900 },
    })
    const viewportRect = vi
      .spyOn(scroller, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 100, 800, 600))
    const promptRect = vi
      .spyOn(prompt, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 800, 40))
    act(() => scroller.dispatchEvent(new Event('scroll', { bubbles: true })))
    await flush()
    const shelf = container.querySelector('[data-testid="pinned-brief"]')
    expect(shelf).not.toBeNull()
    if (!shelf) return
    // The shelf carries the prompt's own words — that copy is the repeat the
    // harness scraped at the bottom of the desktop chat.
    expect(shelf.textContent).toContain(promptText)
    // Structural rule: DOM order matches visual order. The shelf is drawn over
    // the top of the feed, so it comes first in the DOM.
    expect(shelf.compareDocumentPosition(scroller) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
    viewportRect.mockRestore()
    promptRect.mockRestore()
    // The reported symptom: nothing after the feed tail may repeat the prompt.
    const tail = container.querySelector('[data-testid="feed-tail-slot"]')
    expect(tail).not.toBeNull()
    if (!tail) return
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
    walker.currentNode = tail
    let repeatAfterTail = false
    let node = walker.nextNode()
    while (node) {
      if (node.textContent?.includes(promptText)) {
        repeatAfterTail = true
        break
      }
      node = walker.nextNode()
    }
    expect(repeatAfterTail).toBe(false)
  })
})

describe('ChatView composer', () => {
  it.each([
    '2.1.283',
    '2.1.285',
  ])('shows Claude %s pasted content once, without recorder tags, after confirmation', async (version) => {
    const raw = version === '2.1.283' ? measured283 : measured285
    const measured = raw
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            case: string
            input: string
            record: { uuid: string; message: { content: string } }
          },
      )
      .find((row) => row.case === 'mixed-inline')
    if (!measured) throw new Error('missing measured mixed prompt')
    expect(measured.record.message.content).toContain('<pasted_content id=')
    const toItems = transcriptRecordMapperFor('claude-code')
    if (!toItems) throw new Error('no Claude reader')
    const entry = toItems(measured.record)[0]
    if (!entry) throw new Error('no prompt entry')
    entry.cursor = encodeCursor({ fileId: 'claude-paste', offset: 100, uuid: entry.id, sub: 0 })
    const id = 'msg-person-paste'
    fakeStoreHandle.ui.setDevicePref('podium.chat.stickyPrompts', 'false')
    setFakeStore({ messageRecords: [sentRecord(id, measured.input, { status: 'typed' })] })
    act(() => root.render(<ChatView sessionId={asSessionId('s1')} />))
    await act(async () => reads[0]?.resolve({ items: [], hasMore: false }))
    await flush()
    // Control: the bubble exists before the receipt and history entry arrive.
    expect(container.querySelectorAll('.transcript-pending')).toHaveLength(1)

    // The terminal regression proves the order window. Its real text matcher
    // decides whether this recorded entry can name the send's confirmation.
    const confirmed = claudePromptTextMatches(measured.input, entry.text)
    setFakeStore({
      messageRecords: [
        sentRecord(id, measured.input, {
          status: confirmed ? 'confirmed' : 'unknown',
          ...(confirmed ? { transcriptItem: { id: entry.id, cursor: entry.cursor } } : {}),
        }),
      ],
    })
    act(() => {
      for (const sub of fakeHub.subscribes) sub.cb([entry], { reset: false })
    })
    await flush()
    expect(container.querySelectorAll('.transcript-pending')).toHaveLength(0)
    const prompts = container.querySelectorAll<HTMLElement>(
      '.transcript-row[data-operator-prompt="true"]',
    )
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.textContent).toContain(measured.input)
    expect(container.textContent).not.toContain('pasted_content')
    expect(entry.id).toBe(measured.record.uuid)
  })

  it.each([
    '2.1.283',
    '2.1.285',
  ])('shows Claude %s queued pasted content once, without recorder tags, after confirmation', async (version) => {
    const raw = version === '2.1.283' ? queued283 : queued285
    const measured = raw
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            case: string
            input: string
            record: { uuid: string; message: { content: string } }
          },
      )
      .find((row) => row.case === 'queued-paste-944')
    if (!measured) throw new Error('missing measured queued prompt')
    expect(measured.record.message.content).toContain('<pasted_content id=')
    // Queued form is trimmed: no leading/trailing separators (POD-5269).
    expect(measured.record.message.content.startsWith('<pasted_content')).toBe(true)
    const toItems = transcriptRecordMapperFor('claude-code')
    if (!toItems) throw new Error('no Claude reader')
    const entry = toItems(measured.record)[0]
    if (!entry) throw new Error('no prompt entry')
    entry.cursor = encodeCursor({
      fileId: 'claude-paste-queued',
      offset: 100,
      uuid: entry.id,
      sub: 0,
    })
    const id = 'msg-person-queued-paste'
    fakeStoreHandle.ui.setDevicePref('podium.chat.stickyPrompts', 'false')
    setFakeStore({ messageRecords: [sentRecord(id, measured.input, { status: 'typed' })] })
    act(() => root.render(<ChatView sessionId={asSessionId('s1')} />))
    await act(async () => reads[0]?.resolve({ items: [], hasMore: false }))
    await flush()
    expect(container.querySelectorAll('.transcript-pending')).toHaveLength(1)

    const confirmed = claudePromptTextMatches(measured.input, entry.text)
    setFakeStore({
      messageRecords: [
        sentRecord(id, measured.input, {
          status: confirmed ? 'confirmed' : 'unknown',
          ...(confirmed ? { transcriptItem: { id: entry.id, cursor: entry.cursor } } : {}),
        }),
      ],
    })
    act(() => {
      for (const sub of fakeHub.subscribes) sub.cb([entry], { reset: false })
    })
    await flush()
    expect(container.querySelectorAll('.transcript-pending')).toHaveLength(0)
    const prompts = container.querySelectorAll<HTMLElement>(
      '.transcript-row[data-operator-prompt="true"]',
    )
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.textContent).toContain(measured.input.slice(0, 40))
    expect(container.textContent).not.toContain('pasted_content')
    expect(entry.id).toBe(measured.record.uuid)
  })

  it('releases the composer before a busy-session send is confirmed', async () => {
    let confirmSend:
      | ((result: { ok: true; queued: true; disposition: 'queued'; position: number }) => void)
      | undefined
    let sendConfirmed = false
    const confirmation = new Promise<{
      ok: true
      queued: true
      disposition: 'queued'
      position: number
    }>((resolve) => {
      confirmSend = resolve
    }).then((result) => {
      sendConfirmed = true
      return result
    })
    fakeTrpc.sessions.sendText.mutate.mockImplementationOnce(() => confirmation)
    storeDrafts = { s1: 'first thought' }
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await flush()

    const textarea = container.querySelector('textarea')
    const sendButton = container.querySelector<HTMLButtonElement>('button[title="Send (Enter)"]')
    expect(textarea).not.toBeNull()
    expect(sendButton).not.toBeNull()
    if (!textarea || !sendButton) return

    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      )
      await Promise.resolve()
    })

    expect(sendConfirmed).toBe(false)
    expect(storeActions.setSessionDraft).toHaveBeenCalledWith('s1', '')
    expect(container.querySelector('.transcript-pending')?.textContent).toContain('first thought')

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(textarea, 'second thought')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(sendConfirmed).toBe(false)
    expect(sendButton.disabled).toBe(false)

    confirmSend?.({ ok: true, queued: true, disposition: 'queued', position: 1 })
    await flush()
  })

  it('shows the queue position returned by a busy live session', async () => {
    fakeTrpc.sessions.sendText.mutate.mockResolvedValueOnce({
      ok: true,
      queued: true,
      position: 2,
      disposition: 'queued',
    })
    storeDrafts = { s1: 'second thought' }
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await flush()

    const textarea = container.querySelector('textarea')
    expect(textarea).not.toBeNull()
    if (!textarea) return
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      )
      await Promise.resolve()
    })
    await flush()

    expect(fakeTrpc.sessions.sendText.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: asSessionId('s1'), text: 'second thought' }),
    )
    expect(container.querySelector('.transcript-delivery')?.textContent).toBe(
      'pending · queue position 2',
    )
  })

  it('keeps a refused first send visible: Enter during a daemon restart shows the failure, never an empty feed', async () => {
    // POD-4800. The desktop posted sessions.sendText while the daemon was
    // away, the server answered dead_letter, and the client cleared the
    // composer with no user bubble and no notice. Whatever the server answers,
    // a send that is not accepted keeps the user's message on screen with its
    // reason — through the same textarea-Enter entry point the real UI uses.
    fakeTrpc.sessions.sendText.mutate.mockResolvedValueOnce({
      ok: false,
      reason: 'machine unreachable',
      disposition: 'dead_letter',
    })
    storeDrafts = { s1: 'are you there' }
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await flush()

    const textarea = container.querySelector('textarea')
    expect(textarea).not.toBeNull()
    if (!textarea) return
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      )
      await Promise.resolve()
    })
    await flush()

    expect(fakeTrpc.sessions.sendText.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: asSessionId('s1'), text: 'are you there' }),
    )
    const failed = container.querySelector('.transcript-pending--failed')
    expect(failed).not.toBeNull()
    expect(failed?.textContent).toContain('are you there')
    expect(failed?.textContent).toContain('machine unreachable')
  })

  it('shows a queued message from its synced record after a refresh', async () => {
    setFakeStore({ messageRecords: [sentRecord('msg_queued', 'please do this next')] })
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await flush()

    const queued = container.querySelector('[data-testid="chat-message-record"]')
    expect(queued?.textContent).toContain('please do this next')
    // One noun for every not-yet-delivered bubble, whatever parked it.
    expect(queued?.textContent).toContain('pending · sends after this turn')
    expect(queued?.querySelector('.msg-action--retract')).not.toBeNull()
    // The bubble IS the queue notice now: the composer no longer repeats the
    // count above the field.
    expect(container.querySelector('[data-notice="queue"]')).toBeNull()
  })

  it('shows a message the server says did not arrive with its reason, and "send again" puts its words back', async () => {
    setFakeStore({
      messageRecords: [
        sentRecord('msg_failed', 'please try this again', {
          status: 'failed',
          reason: 'never-live',
        }),
        sentRecord('msg_other_session', 'do not show this here', {
          sessionId: asSessionId('s2'),
          status: 'failed',
          reason: 'teardown',
        }),
        // Confirmed and first seen that way: history, shown by the transcript.
        sentRecord('msg_delivered', 'already delivered', {
          status: 'confirmed',
          transcriptItem: { id: 'entry-1' },
        }),
        sentRecord('msg_unknown', 'did this land?', { status: 'unknown' }),
      ],
    })
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await flush()

    const failed = container.querySelector('[data-delivery="failed"]')
    expect(failed?.textContent).toContain('please try this again')
    expect(failed?.textContent).toContain('not delivered · agent not accepting input')
    expect(container.textContent).not.toContain('do not show this here')
    expect(container.textContent).not.toContain('already delivered')
    const unknown = container.querySelector('[data-delivery="unknown"]')
    expect(unknown?.textContent).toContain('it may or may not have arrived')
    const controls = unknown?.querySelectorAll<HTMLButtonElement>('.msg-action')
    expect(Array.from(controls ?? [], (button) => button.title)).toEqual([
      'Retract message — Try to stop delivery if the message is still queued.',
      'Review in the composer before sending again — it may already have arrived',
      'Dismiss — Hide this notice. Delivery is unchanged.',
    ])
    expect(new Set(Array.from(controls ?? [], (button) => button.innerHTML)).size).toBe(3)
    // Never offered without saying it may already be there.
    expect(
      unknown?.querySelector('[aria-label="Send again — it may already have arrived"]'),
    ).not.toBeNull()

    // POD-4762: the server holds this message and gave up on it; resending it
    // would be a SECOND message. "Send again" is the person's choice to write a
    // NEW one: the words go back into the composer, the old notice goes.
    expect(container.querySelector('[aria-label="Retry sending message"]')).toBeNull()
    await act(async () => {
      failed?.querySelector<HTMLButtonElement>('[aria-label="Send again"]')?.click()
      await Promise.resolve()
    })
    await flush()
    // The composer's draft is the store's: the words land there.
    expect(storeActions.setSessionDraft).toHaveBeenLastCalledWith(
      asSessionId('s1'),
      'please try this again',
    )
    expect(fakeTrpc.messages.dismissNotice.mutate).toHaveBeenCalledWith({ id: 'msg_failed' })
    expect(fakeTrpc.sessions.sendText.mutate).not.toHaveBeenCalled()
  })

  /**
   * "NOT SENT — RETRY" (POD-4762). Every send rides the outbox under the id the
   * composer minted; when the outbox gives up the bubble says so, and its retry
   * is the SAME message — the same id on the wire — never a new one.
   */
  describe('a send the outbox gave up on', () => {
    const submit = async (): Promise<void> => {
      const textarea = container.querySelector('textarea')
      expect(textarea).not.toBeNull()
      await act(async () => {
        textarea?.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
        )
        await Promise.resolve()
      })
    }

    beforeEach(() => {
      storeSessions = [meta({ status: 'live' })]
      storeDrafts = { s1: 'ship it' }
    })

    afterEach(() => {
      vi.useRealTimers()
      // `vi.clearAllMocks` keeps implementations; put the shared fake back.
      fakeTrpc.sessions.sendText.mutate.mockReset()
      fakeTrpc.sessions.sendText.mutate.mockResolvedValue({ disposition: 'delivered' })
    })

    it('shows "not sent" after the give-up window, and its retry reuses the message id', async () => {
      vi.useFakeTimers()
      // The server never answers: every attempt fails as transport.
      fakeTrpc.sessions.sendText.mutate.mockRejectedValue(new Error('fetch failed'))
      act(() => {
        root.render(<ChatView sessionId={asSessionId('s1')} />)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      await submit()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2 * 60 * 1000 + 1)
      })

      const failed = container.querySelector('.transcript-pending--failed')
      expect(failed?.textContent).toContain('ship it')
      expect(failed?.textContent).toContain("not sent — couldn't reach the server")
      const attempts = fakeTrpc.sessions.sendText.mutate.mock.calls.length
      expect(attempts).toBeGreaterThan(1)
      const ids = new Set(
        fakeTrpc.sessions.sendText.mutate.mock.calls.map(
          (call) => (call as unknown as [{ mutationId: string }])[0].mutationId,
        ),
      )
      // Every automatic retry carried the one id the composer minted.
      expect(ids.size).toBe(1)
      const [messageId] = [...ids]
      expect(messageId).toMatch(/^msg_/)

      fakeTrpc.sessions.sendText.mutate.mockReset()
      fakeTrpc.sessions.sendText.mutate.mockResolvedValue({ disposition: 'delivered' })
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[aria-label="Retry sending message"]')?.click()
        await vi.advanceTimersByTimeAsync(0)
      })

      expect(fakeTrpc.sessions.sendText.mutate).toHaveBeenCalledTimes(1)
      expect(fakeTrpc.sessions.sendText.mutate).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 's1', text: 'ship it', mutationId: messageId }),
      )
      expect(container.querySelector('.transcript-pending--failed')).toBeNull()
      expect(container.querySelector('.transcript-pending')?.textContent).toContain('ship it')
    })

    it('names a server refusal and offers only discard, which drops the queued copy', async () => {
      fakeTrpc.sessions.sendText.mutate.mockResolvedValueOnce({
        ok: false,
        disposition: 'dead_letter',
        reason: 'session became unavailable',
      })
      act(() => {
        root.render(<ChatView sessionId={asSessionId('s1')} />)
      })
      await flush()
      await submit()
      await flush()

      const failed = container.querySelector('.transcript-pending--failed')
      expect(failed?.textContent).toContain('not sent — session became unavailable')
      // The same words would be refused the same way: no retry.
      expect(failed?.querySelector('[aria-label="Retry sending message"]')).toBeNull()
      expect(chatSend.outbox()?.deadLetters()).toHaveLength(1)

      await act(async () => {
        failed?.querySelector<HTMLButtonElement>('[aria-label="Discard unsent message"]')?.click()
        await Promise.resolve()
      })
      await flush()

      expect(container.querySelector('.transcript-pending--failed')).toBeNull()
      expect(chatSend.outbox()?.deadLetters()).toEqual([])
      expect(fakeTrpc.sessions.sendText.mutate).toHaveBeenCalledTimes(1)
    })
  })

  it('stops calling a queued message pending once the CLI has been handed it', async () => {
    // Typed into the harness, not yet taken as a turn. The agent may already be
    // acting on it — Claude Code shows queued input to the running turn — so a
    // bubble that still says "sends after this turn" sits under the work it
    // caused and offers a Retract that can no longer retract (POD-1242).
    setFakeStore({
      messageRecords: [sentRecord('msg_injected', 'merge this branch', { status: 'typed' })],
    })
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await flush()

    const queued = container.querySelector('[data-testid="chat-message-record"]')
    expect(queued?.textContent).toContain('merge this branch')
    expect(queued?.textContent).not.toContain('pending')
    expect(queued?.querySelector('.msg-action--retract')).toBeNull()
    // It reads as a message in flight, which is what it is: no reserved-place rim.
    expect(queued?.querySelector('.transcript-you-bubble--queued')).toBeNull()
  })

  // POD-4776: the chat shows what came of a retract — never a silent vanish.
  it('retracts a pending message by its id and says it was retracted', async () => {
    setFakeStore({ messageRecords: [sentRecord('msg_retract', 'do not send this')] })
    fakeTrpc.messages.cancel.mutate.mockImplementationOnce(async () => {
      // The agent's machine agreed; the feed lets the record go.
      setFakeStore({ messageRecords: [] })
      return { deliveryStatus: 'cancelled' }
    })
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await flush()

    const retract = container.querySelector<HTMLButtonElement>('[aria-label="Retract message"]')
    expect(retract).not.toBeNull()
    await act(async () => {
      retract?.click()
      await Promise.resolve()
    })
    await flush()

    expect(fakeTrpc.messages.cancel.mutate).toHaveBeenCalledWith({ id: 'msg_retract' })
    expect(container.textContent).toContain('do not send this')
    expect(container.querySelector('.transcript-pending .transcript-delivery')?.textContent).toBe(
      'retracted',
    )
    expect(container.querySelector('[aria-label="Retract message"]')).toBeNull()
  })

  it('offers Retract on a message handed on toward the agent, and says when it came too late', async () => {
    setFakeStore({
      messageRecords: [sentRecord('msg_late', 'already on its way', { status: 'dispatched' })],
    })
    fakeTrpc.messages.cancel.mutate.mockImplementationOnce(async () => {
      setFakeStore({
        messageRecords: [
          sentRecord('msg_late', 'already on its way', {
            status: 'typing',
            retractRequestedAt: '2026-09-29T10:00:01.000Z',
          }),
        ],
      })
      return { deliveryStatus: 'typing' }
    })
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await flush()

    const retract = container.querySelector<HTMLButtonElement>('[aria-label="Retract message"]')
    expect(retract).not.toBeNull()
    await act(async () => {
      retract?.click()
      await Promise.resolve()
    })
    await flush()

    expect(container.querySelector('[data-testid="retract-state"]')?.textContent).toBe(
      'too late to retract — already typed',
    )
    expect(container.querySelector('[aria-label="Retract message"]')).toBeNull()
  })

  it('says the agent has a message its program accepted, with no Retract (POD-4885)', async () => {
    setFakeStore({
      messageRecords: [sentRecord('msg_accepted', 'in the agent’s queue', { status: 'accepted' })],
    })
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await flush()

    expect(container.textContent).toContain('in the agent’s queue')
    expect(container.querySelector('[data-testid="delivery-accepted"]')?.textContent).toBe(
      'accepted by the agent',
    )
    // Still on its way, not a failure and not a notice.
    expect(container.querySelector('.transcript-pending--failed')).toBeNull()
    expect(container.querySelector('[aria-label="Retract message"]')).toBeNull()
  })

  it('says why a retract did not go through', async () => {
    setFakeStore({ messageRecords: [sentRecord('msg_retract', 'do not send this')] })
    fakeTrpc.messages.cancel.mutate.mockRejectedValueOnce(new Error('server unreachable'))
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await flush()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Retract message"]')?.click()
      await Promise.resolve()
    })
    await flush()
    expect(container.textContent).toContain("couldn't retract — server unreachable")
    expect(container.querySelector('[aria-label="Retract message"]')).not.toBeNull()
  })

  it('does not submit Enter during composition and submits after composition ends', async () => {
    storeDrafts = { s1: '日本語' }
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    const textarea = container.querySelector('textarea')
    expect(textarea).not.toBeNull()
    if (!textarea) return

    await act(async () => {
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      for (const modifiers of [{}, { ctrlKey: true }, { metaKey: true }]) {
        textarea.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            bubbles: true,
            cancelable: true,
            isComposing: true,
            ...modifiers,
          }),
        )
      }
      textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
      await Promise.resolve()
    })

    expect(fakeTrpc.sessions.sendText.mutate).not.toHaveBeenCalled()

    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      )
      await Promise.resolve()
    })

    expect(fakeTrpc.sessions.sendText.mutate).toHaveBeenCalledTimes(1)
    expect(fakeTrpc.sessions.sendText.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: asSessionId('s1'), text: '日本語' }),
    )
  })

  it('sends a staged attachment ref without pasting its path into message text', async () => {
    const attachment = {
      id: 'staged-1',
      path: '/staged/shot.png',
      filename: 'shot.png',
      mediaType: 'image/png',
      kind: 'image' as const,
    }
    fakeTrpc.sessions.uploadImage.mutate.mockResolvedValueOnce({
      path: attachment.path,
      attachment,
    } as never)
    storeDrafts = { s1: 'describe this image' }
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    const input = container.querySelector<HTMLInputElement>('input[type=file]')
    const textarea = container.querySelector('textarea')
    expect(input).not.toBeNull()
    expect(textarea).not.toBeNull()
    if (!input || !textarea) return

    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [new File(['pixels'], 'shot.png', { type: 'image/png' })],
    })
    fireEvent.change(input)
    await vi.waitFor(() => {
      expect(fakeTrpc.sessions.uploadImage.mutate).toHaveBeenCalledTimes(1)
      const strip = container.querySelector('[data-testid="attachment-strip"]')
      expect(strip?.textContent).toContain('shot.png')
      expect(strip?.textContent).not.toContain('Uploading')
    })
    fireEvent.keyDown(textarea, { key: 'Enter' })
    await vi.waitFor(() => expect(fakeTrpc.sessions.sendText.mutate).toHaveBeenCalledTimes(1))
    expect(fakeTrpc.sessions.sendText.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: asSessionId('s1'),
        text: 'describe this image',
        attachments: [attachment],
      }),
    )
  })

  it('shows the exact send refusal and preserves failed attachment chips', async () => {
    const attachment = {
      id: 'att-1',
      path: '/state/uploads/s1/att-1.png',
      filename: 'ready.png',
      mediaType: 'image/png',
      kind: 'image' as const,
    }
    fakeTrpc.sessions.uploadImage.mutate
      .mockResolvedValueOnce({ path: attachment.path, attachment } as never)
      .mockResolvedValueOnce({
        refusal: { reason: 'unsupported', detail: 'This agent refused failed.png' },
      } as never)
    fakeTrpc.sessions.sendText.mutate.mockResolvedValueOnce({
      ok: false,
      disposition: 'dead_letter',
      reason: 'driver rejected staged file',
    } as never)
    storeDrafts = { s1: 'send what is ready' }
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    const input = container.querySelector<HTMLInputElement>('input[type=file]')
    const textarea = container.querySelector('textarea')
    expect(input).not.toBeNull()
    expect(textarea).not.toBeNull()
    if (!input || !textarea) return

    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [new File(['ready'], 'ready.png', { type: 'image/png' })],
    })
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }))
      await vi.waitFor(() => expect(fakeTrpc.sessions.uploadImage.mutate).toHaveBeenCalledTimes(1))
    })
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [new File(['failed'], 'failed.png', { type: 'image/png' })],
    })
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await vi.waitFor(() => expect(fakeTrpc.sessions.uploadImage.mutate).toHaveBeenCalledTimes(2))
    await act(async () => Promise.resolve())
    expect(container.textContent).toContain('This agent refused failed.png')

    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      )
    })
    await vi.waitFor(() => expect(container.textContent).toContain('driver rejected staged file'))

    expect(fakeTrpc.sessions.sendText.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ attachments: [attachment] }),
    )
    const strip = container.querySelector('[data-testid="attachment-strip"]')
    expect(strip?.textContent).toContain('failed.png')
    expect(strip?.textContent).toContain('This agent refused failed.png')
    expect(strip?.textContent).not.toContain('ready.png')
  })

  it('does not submit Enter when the browser only reports IME keyCode 229', async () => {
    storeDrafts = { s1: '中文' }
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    const textarea = container.querySelector('textarea')
    expect(textarea).not.toBeNull()
    if (!textarea) return

    const enter = new KeyboardEvent('keydown', {
      key: 'Enter',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(enter, 'keyCode', { value: 229 })
    await act(async () => {
      textarea.dispatchEvent(enter)
      await Promise.resolve()
    })

    expect(fakeTrpc.sessions.sendText.mutate).not.toHaveBeenCalled()
  })
})

describe('ChatView delivered send boundary', () => {
  beforeEach(() => {
    storeSessions = [meta({ status: 'live' })]
    storeDrafts = { s1: 'already delivered' }
  })

  it('does not rewrite a delivered bubble as failed when a provider error follows', async () => {
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await flush()

    const textarea = container.querySelector('textarea')
    expect(textarea).not.toBeNull()
    if (!textarea) return
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      )
      await Promise.resolve()
    })
    await flush()

    const delivered = container.querySelector('.transcript-pending')
    expect(delivered?.textContent).toContain('already delivered')
    expect(delivered?.classList.contains('transcript-pending--failed')).toBe(false)

    storeSessions = [
      meta({
        status: 'live',
        agentState: {
          phase: 'errored',
          since: '2026-06-03T00:00:01.000Z',
          nativeSubagentCount: 0,
          error: { class: 'usage_limit', retryable: false, detail: 'balance exhausted' },
        },
      }),
    ]
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await flush()

    expect(container.querySelector('.transcript-pending--failed')).toBeNull()
    expect(container.querySelector('.transcript-pending')?.textContent).toContain(
      'already delivered',
    )
  })
})

/**
 * SENDING INTO A HIBERNATED AGENT (POD-762).
 *
 * The bug was never in delivery — the server durably queues the text and drains
 * it when the resumed PTY binds. It was that the chat said nothing about any of
 * that and then handed the operator a terminal they had not asked for. These pin
 * the three halves of the answer: the panel stays on the surface the send came
 * from, the message reads as QUEUED rather than as eternally in flight, and the
 * server's record of it takes over the bubble by id (POD-4764).
 */
describe('ChatView sending into a hibernated session', () => {
  const submit = async (): Promise<void> => {
    const textarea = container.querySelector('textarea')
    expect(textarea).not.toBeNull()
    if (!textarea) return
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      )
      await Promise.resolve()
    })
  }

  beforeEach(() => {
    storeSessions = [meta({ status: 'hibernated' })]
    storeDrafts = { s1: 'pick this back up' }
  })

  it('wakes it, and keeps the panel on the chat the send came from', async () => {
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await flush()
    await submit()

    expect(fakeTrpc.sessions.resumeAndSend.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: asSessionId('s1'),
        text: 'pick this back up',
        mutationId: expect.stringMatching(/^msg_/),
      }),
    )
    // The live path is not the parked path.
    expect(fakeTrpc.sessions.sendText.mutate).not.toHaveBeenCalled()
    // The mode is pinned to chat as part of the send, so the parked→live flip
    // that follows the wake cannot swap the conversation for a booting terminal.
    expect(storeActions.setPanelMode).toHaveBeenCalledWith(asSessionId('s1'), 'chat')
  })

  it('times a wake from the queued message and leaves the optimistic gap timerless', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-06-03T00:00:07.000Z'))
    try {
      storeSessions = [
        meta({
          status: 'hibernated',
          agentState: { phase: 'idle', since: '2026-06-02T23:39:19Z', nativeSubagentCount: 0 },
        }),
      ]
      act(() => root.render(<ChatView sessionId={asSessionId('s1')} />))
      await flush()
      await submit()
      await flush()
      expect(container.querySelector('.feed-tail-label')?.textContent).toBe('Waking the agent')
      expect(container.querySelector('.feed-tail-figure')).toBeNull()
      const id = fakeTrpc.sessions.resumeAndSend.mutate.mock.calls.at(-1)![0].mutationId!
      setFakeStore({ messageRecords: [sentRecord(id, 'pick this back up')] })
      await flush()
      expect(container.querySelector('.feed-tail-figure')?.textContent).toBe('0:06')
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows the message as queued rather than forever "sending…"', async () => {
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await flush()
    await submit()
    await flush()

    const bubble = container.querySelector('.transcript-pending')
    expect(bubble?.textContent).toContain('pick this back up')
    // 'pending' is the one word every not-yet-delivered bubble wears since
    // 5bc2fd241; the restored-from-record case above already asserts it. What
    // this case is really about is the NEGATIVE below — the bubble must not sit
    // in "sending…", which is the state that becomes a lie once the turn parks.
    expect(bubble?.textContent).toContain('pending')
    expect(bubble?.textContent).not.toContain('sending…')
  })

  it('follows the record by id once the server stores the message', async () => {
    act(() => {
      root.render(<ChatView sessionId={asSessionId('s1')} />)
    })
    await flush()
    await submit()
    await flush()
    const messageId = fakeTrpc.sessions.resumeAndSend.mutate.mock.calls.at(-1)?.[0].mutationId
    expect(messageId).toMatch(/^msg_/)

    setFakeStore({
      messageRecords: [
        sentRecord(messageId as string, 'pick this back up', {
          status: 'confirmed',
          transcriptItem: { id: 'entry-9' },
        }),
      ],
    })
    await flush()
    // Confirmed, and its history entry not on screen yet: still one bubble.
    expect(container.querySelectorAll('.transcript-pending')).toHaveLength(1)
  })
})

describe('ChatView ask-anything tip (POD-2222)', () => {
  async function mountWithTips(over: Parameters<typeof meta>[0] = {}) {
    storeSessions = [meta(over)]
    const engine = new TipEngine(new MemoryTipLog(), () => true)
    const disconnect = engine.connect()
    act(() =>
      root.render(
        <TipContext.Provider value={engine}>
          <ChatView sessionId={asSessionId('s1')} />
        </TipContext.Provider>,
      ),
    )
    await act(async () => reads[0]?.resolve({ items: [], hasMore: false }))
    await flush()
    return { engine, disconnect }
  }

  it('appends a chip example to the draft typed after the card opened', async () => {
    const { engine, disconnect } = await mountWithTips()
    await act(async () => {
      engine.replay('ask-anything')
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(engine.current?.registration.id).toBe('ask-anything')
    const textarea = container.querySelector('textarea')
    if (!textarea) throw new Error('chat composer missing')
    // Typed while the card stays open.
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
        textarea,
        'a paragraph typed after the tip opened',
      )
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(textarea.value).toBe('a paragraph typed after the tip opened')
    const card = document.createElement('div')
    document.body.appendChild(card)
    const cardRoot = createRoot(card)
    act(() => cardRoot.render(engine.current?.card.extra))
    const chip = [...card.querySelectorAll('button')].find(
      (b) => b.textContent === ASK_ANYTHING_EXAMPLES[0],
    )
    act(() => chip?.click())
    expect(textarea.value).toBe(
      `a paragraph typed after the tip opened\n${ASK_ANYTHING_EXAMPLES[0]}`,
    )
    act(() => cardRoot.unmount())
    card.remove()
    disconnect()
  })

  it('does not redraw the composer for an agent-state publication that keeps the phase', async () => {
    const since = '2026-06-03T00:00:01.000Z'
    const publish = async (agentState: object) => {
      composerRenders.mockClear()
      storeSessions = [meta({ agentState: agentState as never })]
      act(() => publishScreenPoolFixture())
      await flush()
      return composerRenders.mock.calls.length
    }
    const { disconnect } = await mountWithTips({
      agentState: { phase: 'working', since, workingMsTotal: 10 } as never,
    })
    // The hand-mock store wakes the whole chat on any publish; that is the floor.
    const floor = await publish({ phase: 'working', since, workingMsTotal: 10 })
    expect(await publish({ phase: 'working', since, workingMsTotal: 2_000 })).toBe(floor)
    // Control: a phase change does reach the composer.
    expect(await publish({ phase: 'idle', since, workingMsTotal: 2_000 })).toBeGreaterThan(floor)
    disconnect()
  })
})

it('scrolls again when search moves between commands in the same run', async () => {
  act(() => root.render(<ChatView sessionId={asSessionId('s1')} />))
  await act(async () =>
    reads[0]!.resolve({
      items: [
        { id: 'find-prompt', role: 'user', text: 'Check' },
        { id: 'find-intro', role: 'assistant', text: 'Checking.' },
        {
          id: 'find-one',
          role: 'tool',
          text: '',
          toolName: 'Bash',
          toolInput: 'first',
          toolResult: 'needle first',
        },
        {
          id: 'find-two',
          role: 'tool',
          text: '',
          toolName: 'Bash',
          toolInput: 'second',
          toolResult: 'needle second',
        },
        { id: 'find-answer', role: 'assistant', text: 'Done.', answer: true },
      ],
      hasMore: false,
    }),
  )
  await flush()
  const scroller = container.querySelector<HTMLElement>('[data-feed-scroller]')!
  const scrollTo = vi.fn()
  scroller.scrollTo = scrollTo
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
  const original = HTMLElement.prototype.getBoundingClientRect
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const top =
      this.dataset.transcriptMemberKey === 'find-one'
        ? 500
        : this.dataset.transcriptMemberKey === 'find-two'
          ? 900
          : undefined
    return top === undefined
      ? original.call(this)
      : ({ ...original.call(this).toJSON(), top, bottom: top + 30, height: 30 } as DOMRect)
  })
  act(() =>
    container.querySelector<HTMLButtonElement>('button[aria-label="Find in transcript"]')!.click(),
  )
  const input = container.querySelector<HTMLInputElement>('input[aria-label="Find in transcript"]')!
  act(() => fireEvent.change(input, { target: { value: 'needle' } }))
  await flush()
  expect(scrollTo.mock.calls.some(([options]) => options.top === 315)).toBe(true)
  scrollTo.mockClear()
  act(() => fireEvent.keyDown(input, { key: 'Enter' }))
  await flush()
  expect(scrollTo.mock.calls.some(([options]) => options.top === 715)).toBe(true)
  expect(
    container.querySelector('[data-row-key="find-two"] .tool-result-full')?.textContent,
  ).toContain('needle second')
  vi.restoreAllMocks()
})
