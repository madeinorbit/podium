import {
  asSessionId,
  type SessionId,
  type SessionMeta,
  type SessionMetaInput,
  type TranscriptItem,
} from '@podium/model'
import type { HeadlessActivityEvent, TurnPreviewMessage } from '@podium/protocol'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import './test-support/client-core-mock'
import { outboxChatSendActions } from './test-support/outbox-chat-send'

// ---------------------------------------------------------------------------
// ChatView HEADLESS mode (concierge unification, Phase C): overlay row
// lifecycle on synthetic headlessActivity frames, turn-based composer gating,

// machine-context rendering. Mirrors ChatView.test.tsx's fake store/hub setup.
// ---------------------------------------------------------------------------

type DeltaCb = (items: TranscriptItem[], meta: { reset: boolean }) => void
type HeadlessCb = (e: HeadlessActivityEvent) => void
type PreviewCb = (sessionId: SessionId, frame: TurnPreviewMessage) => void

const fakeHub = {
  subscribes: [] as Array<{ sessionId: SessionId; since: string | undefined; cb: DeltaCb }>,
  headlessSubs: [] as Array<{ sessionId: SessionId; cb: HeadlessCb }>,
  previewSubs: [] as PreviewCb[],
  subscribeTranscript(sessionId: SessionId, since: string | undefined, cb: DeltaCb): () => void {
    this.subscribes.push({ sessionId, since, cb })
    return () => {}
  },
  subscribeHeadless(sessionId: SessionId, cb: HeadlessCb): () => void {
    this.headlessSubs.push({ sessionId, cb })
    return () => {}
  },
  on(event: string, cb: PreviewCb): () => void {
    if (event === 'headlessActivity') {
      const sub = {
        sessionId: asSessionId('h1'),
        cb: (frame: HeadlessActivityEvent) =>
          (cb as unknown as (id: SessionId, event: HeadlessActivityEvent) => void)(
            asSessionId('h1'),
            frame,
          ),
      }
      this.headlessSubs.push(sub)
      return () => {
        const index = this.headlessSubs.indexOf(sub)
        if (index >= 0) this.headlessSubs.splice(index, 1)
      }
    }
    if (event !== 'turnPreview') return () => {}
    this.previewSubs.push(cb)
    return () => {
      const index = this.previewSubs.indexOf(cb)
      if (index >= 0) this.previewSubs.splice(index, 1)
    }
  },
}

const sendText = vi.fn(async () => {})
/** The last failure on each thread's synced record (POD-6675), as the server set it. */

/** My thread records, as the replica holds them. */

const fakeTrpc = {
  sessions: {
    transcriptRead: {
      query: vi.fn(async () => ({ items: [] as TranscriptItem[], hasMore: false })),
    },
    sendText: { mutate: sendText },
    answerAskUserQuestion: { mutate: vi.fn(async () => {}) },
    uploadImage: { mutate: vi.fn(async () => ({ path: '/x' })) },
  },
}

let storeSessions: SessionMeta[] = []
let drafts: Record<string, string> = {}

const fakeReplica = {
  available: false,
}

// Every chat send runs the REAL outbox, draining into `fakeTrpc` (POD-4762).
const chatSend = outboxChatSendActions(() => fakeTrpc)

vi.mock('@/app/store', () => {
  const useStore = () => ({
    hub: fakeHub,
    trpc: fakeTrpc,
    replica: fakeReplica,
    sessions: storeSessions,

    drafts,
    setSessionDraft: (id: string, text: string) => {
      drafts = { ...drafts, [id]: text }
    },
    sendChat: chatSend.sendChat,
    chatSendsFor: chatSend.chatSendsFor,
    discardChat: chatSend.discardChat,
    setPanelMode: vi.fn(),
    openFile: vi.fn(),
    httpOrigin: 'http://x',
    getUserFocus: () => ({ view: 'workspace' as const }),
  })
  // The selector-store hook reads slices off the same store shape.
  return {
    useStore,
    useSession: (id: string | undefined) =>
      storeSessions.find((session) => session.sessionId === id),
    useSessionDraft: (id: string | undefined) => (id === undefined ? '' : (drafts[id] ?? '')),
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
    sessionId: asSessionId('h1'),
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
    headless: true,
    ...over,
  } as unknown as SessionMeta
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  fakeHub.subscribes.length = 0
  fakeHub.headlessSubs.length = 0
  fakeHub.previewSubs.length = 0
  drafts = {}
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

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  })
}

async function push(event: HeadlessActivityEvent): Promise<void> {
  await act(async () => {
    for (const s of fakeHub.headlessSubs) s.cb(event)
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  })
}

async function pushPreview(text: string): Promise<void> {
  await act(async () => {
    for (const cb of fakeHub.previewSubs) {
      cb(asSessionId('h1'), {
        type: 'turnPreview',
        sessionId: asSessionId('h1'),
        turnEpoch: 1,
        seq: 1,
        items: [{ kind: 'text', itemId: 'grok-assistant-1', text }],
      })
    }
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  })
}

function mount(): void {
  act(() => {
    root.render(<ChatView sessionId={asSessionId('h1')} compact />)
  })
}

const overlayEl = () => container.querySelector('[data-headless-overlay]')
const textarea = () => container.querySelector('textarea') as HTMLTextAreaElement

describe('ChatView headless mode', () => {
  it('subscribes to headlessActivity for the session', async () => {
    mount()
    await flush()
    expect(fakeHub.headlessSubs.map((s) => s.sessionId)).toEqual(['h1'])
  })

  it('overlay row lifecycle: partial-text shows, transcript items clear the text, turn-end removes it', async () => {
    mount()
    await flush()
    expect(overlayEl()).toBeNull()
    await push({ kind: 'turn-start' })
    await push({ kind: 'partial-text', text: 'streaming hello' })
    expect(overlayEl()?.textContent).toContain('streaming hello')
    // The real assistant item lands via the transcript tail → accumulated
    // partial text clears (the item now renders as a normal row).
    act(() => {
      for (const s of fakeHub.subscribes)
        s.cb([{ id: 'a1', cursor: '1', role: 'assistant', text: 'streaming hello world' }], {
          reset: false,
        })
    })
    await flush()
    expect(overlayEl()).toBeNull()
    // A later status frame mid-turn shows in the permanent tail…
    await push({ kind: 'status', status: 'tool', label: 'Bash' })
    expect(container.querySelector('[data-testid="feed-tail"]')?.textContent).toContain(
      'running Bash',
    )
    // …and turn-end clears everything.
    await push({ kind: 'turn-end' })
    expect(overlayEl()).toBeNull()
  })

  it('renders one streaming copy when legacy activity and turn preview carry the same text', async () => {
    mount()
    await flush()
    await push({ kind: 'turn-start' })
    await push({ kind: 'partial-text', text: 'one Grok answer' })
    expect(overlayEl()?.textContent).toContain('one Grok answer')
    await pushPreview('one Grok answer')
    expect(overlayEl()).toBeNull()
    expect(container.textContent?.split('one Grok answer')).toHaveLength(2)
  })

  // POD-3219: the gate is on the SEND. The textarea itself is never disabled —
  // the operator can keep writing while the turn runs and send when it ends.
  it('gates the send on the running turn, not PTY status, and never the box', async () => {
    storeSessions = [meta({ status: 'exited' })] // PTY status must be ignored
    mount()
    await flush()
    expect(textarea().disabled).toBe(false)
    expect(textarea().placeholder).not.toMatch(/working/i)
    await push({ kind: 'turn-start' })
    expect(textarea().disabled).toBe(false)
    expect(textarea().placeholder).toMatch(/working/i)
    await push({ kind: 'turn-end' })
    expect(textarea().placeholder).not.toMatch(/working/i)
  })

  it('starts gated for a late-joining client when the query says the turn is running', async () => {
    act(() => {
      root.render(<ChatView sessionId={asSessionId('h1')} compact initialTurnRunning />)
    })
    await flush()
    expect(textarea().disabled).toBe(false)
    expect(textarea().placeholder).toMatch(/working/i)
    expect(container.querySelector('[data-tail="working"]')?.textContent).toContain('Working')
    expect(container.querySelector('[title="Stop this turn"]')).not.toBeNull()
  })

  /**
   * The translated "turn is already running" copy is GONE with the refusal it
   * translated (POD-782): the server queues a second send now, so the client no
   * longer has a rejection to dress up. What remains is the honest general case
   * — a refusal the server DOES still make (the terminal one-writer lock) is
   * shown verbatim rather than re-worded into a guess about which one it was.
   */

  /**
   * QUEUED IS NOT FAILED (POD-782). A send that arrives mid-turn resolves with
   * `queued: true`, and the optimistic bubble must take the queued affordance —
   * the same one the PTY path has always had — instead of sitting in a "sending"
   * state that settles into a lie 30 seconds later.
   */

  it('does not subscribe to headlessActivity for a normal (non-headless) session', async () => {
    storeSessions = [meta({ headless: false })]
    act(() => root.render(<ChatView sessionId={asSessionId('h1')} compact />))
    await flush()
    expect(fakeHub.headlessSubs).toHaveLength(0)
  })

  /**
   * OFFLINE DEFAULT KEEPS ITS WORDS (POD-4806). The turn never reached a
   * harness, so the transcript is empty and the live turn-end error is gone —
   * a reload that rendered only the transcript read as an empty thread, as if
   * the message was never sent. The server persists the user message plus the
   * failure to history; the pane restores the reason inline, and never the
   * internal spawn text. (The words as a failed bubble with retry rode the
   * dead-letter row the records-driven feed replaced (POD-4764); re-expressing
   * that bubble on the new feed is open.)
   */

  it.each([
    offlineFailure.userText,
    null,
  ])('does not restore Not sent on reopen when a newer transcript item exists (userText: %s)', async (userText) => {
    setFailure({ ...offlineFailure, userText })
    fakeTrpc.sessions.transcriptRead.query.mockResolvedValueOnce({
      items: [
        {
          id: 'recovered-answer',
          cursor: '2',
          role: 'assistant',
          text: 'The later turn succeeded',
          ts: '2026-09-29T01:32:00.000Z',
        },
      ],
      hasMore: false,
    })
    mount()
    await flush()
    await flush()
    expect(container.textContent).toContain('The later turn succeeded')
    expect(container.querySelector('.composer-notices')?.textContent ?? '').not.toContain(
      'Not sent',
    )
    expect(container.textContent).not.toContain(offlineFailure.message)
  })

  it.each([
    '2026-09-29T01:30:00.000Z',
    offlineFailure.at,
    undefined,
    'unknown timestamp',
  ])('keeps the last failure when transcript recency does not supersede it (%s)', async (ts) => {
    setFailure(offlineFailure)
    fakeTrpc.sessions.transcriptRead.query.mockResolvedValueOnce({
      items: [{ id: 'earlier-prompt', cursor: '1', role: 'user', text: 'An earlier prompt', ts }],
      hasMore: false,
    })
    mount()
    await flush()
    await flush()
    expect(container.querySelector('.composer-notices')?.textContent).toContain('Not sent')
    expect(container.textContent).toContain(offlineFailure.message)
  })

  it.each([
    'send',
    'remote turn',
  ])("hides the record's failure at once on %s activity, before the server clears it", async (activity) => {
    setFailure(offlineFailure)
    drafts = { h1: 'A new turn' }
    mount()
    await flush()
    expect(container.querySelector('.composer-notices')?.textContent).toContain('Not sent')
    if (activity === 'send') {
      await act(async () => {
        ;(container.querySelector('[title="Send (Enter)"]') as HTMLButtonElement).click()
      })
      expect(sendTurn).toHaveBeenCalled()
    } else {
      await push({ kind: 'turn-start' })
      await push({ kind: 'turn-end' })
    }
    await flush()
    expect(container.querySelector('.composer-notices')?.textContent ?? '').not.toContain(
      'Not sent',
    )
    // The next turn started on the server, which cleared the failure: a new
    // prop object naming the same thread has none to show.
    setFailure(null)
    mount()
    await flush()
    expect(container.textContent).not.toContain(offlineFailure.message)
  })

  /**
   * A failure WITHOUT its user words restores the reason only (POD-4806
   * review): a post-dispatch failure persists no user row — the transcript
   * carries the prompt — so there is no second bubble after a reload.
   */
})
