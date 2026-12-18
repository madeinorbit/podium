import './test-support/no-message-attachments'

/**
 * THE STREAMED TURN, HOOK AND ROW (POD-2293).
 *
 * Two halves, tested where each one's mistakes live: the hook decides WHICH
 * frame is current and when the preview goes away, and the feed decides what a
 * preview row looks like next to the finished rows it precedes.
 */

import { Conversation, DraftStore, type TurnPreview } from '@podium/client-core/conversation'
import type { ChatBlock, RenderableRow } from '@podium/client-core/values'
import { asSessionId, type TranscriptItem } from '@podium/model'
import type { TurnPreviewMessage } from '@podium/protocol'
import { observer } from 'mobx-react-lite'
import { act, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildChatRows, pairToolResults } from './chat'
import { TranscriptFeed } from './TranscriptFeed'

const SESSION = asSessionId('s1')

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => {
    root.unmount()
  })
  host.remove()
  vi.useRealTimers()
})

// -- the hub fake -----------------------------------------------------------

type Listener = (...args: never[]) => void

function fakeHub() {
  const listeners = new Map<string, Set<Listener>>()
  return {
    hub: {
      on(kind: string, cb: Listener) {
        const set = listeners.get(kind) ?? new Set<Listener>()
        set.add(cb)
        listeners.set(kind, set)
        return () => set.delete(cb)
      },
    } as never,
    emit(kind: string, ...args: unknown[]) {
      act(() => {
        for (const cb of listeners.get(kind) ?? []) (cb as (...a: unknown[]) => void)(...args)
      })
    },
    listenerCount: (kind: string) => listeners.get(kind)?.size ?? 0,
  }
}

const frame = (over: Partial<TurnPreviewMessage> = {}): TurnPreviewMessage => ({
  type: 'turnPreview',
  sessionId: SESSION,
  turnEpoch: 1,
  seq: 1,
  items: [{ kind: 'text', itemId: 'a', text: 'partial' }],
  ...over,
})

function createConversation(hub: unknown, sessionId = SESSION) {
  // The conversation's follow (POD-9057): items arrive as `items` events.
  let intake: ((event: { kind: 'items'; items: TranscriptItem[] }) => void) | undefined
  const drafts = new DraftStore({
    storage: { get: () => null, set: () => {} },
    hub: {
      on: () => () => {},
      sendDraftEdit: () => {},
      connectionHealth: () => ({ status: 'ok' }),
    } as never,
  })
  const source = hub as { on(kind: string, listener: (...args: never[]) => void): () => void }
  const conversation = new Conversation({
    sessionId,
    drafts,
    hub: hub as never,
    scheduler: {
      visible: () => false,
      tasks: {
        schedule: (callback) => {
          callback()
        },
        dispose: () => {},
      },
    },
    connection: {
      connected: () => true,
      subscribe: (listener) =>
        source.on('connectionHealth', ((health: { status: string }) =>
          listener(health.status !== 'down')) as never),
    },
    transcript: {
      source: {
        read: async () => ({ items: [], hasMore: false }),
        follow: (_id: unknown, _fromRev: unknown, listener: typeof intake) => {
          intake = listener
          return {
            refollow() {},
            close() {
              intake = undefined
            },
          }
        },
      } as never,
    },
    sends: { createDeliveryId: () => 'test', deliver: async () => ({ state: 'sent' }) },
  })
  return {
    conversation,
    drafts,
    /** Finished items reach the window as the live transcript delivers them. */
    deliver: (items: TranscriptItem[]) => act(() => intake?.({ kind: 'items', items })),
  }
}

/** Mount the hook alone and expose what it currently holds. */
function mountHook(hub: unknown, sessionId = SESSION): { current: () => TurnPreview | null } {
  const { conversation, drafts } = createConversation(hub, sessionId)
  function Probe(): null {
    useEffect(() => {
      void conversation.start()
      return () => {
        conversation.dispose()
        drafts.dispose()
      }
    }, [])
    return null
  }
  act(() => root.render(<Probe />))
  return { current: () => conversation.preview }
}

describe('Conversation preview', () => {
  it('holds the newest frame and ignores one that lost a race', () => {
    const { hub, emit } = fakeHub()
    const preview = mountHook(hub)
    emit(
      'turnPreview',
      SESSION,
      frame({ seq: 5, items: [{ kind: 'text', itemId: 'a', text: 'five' }] }),
    )
    expect(preview.current()?.items).toEqual([{ kind: 'text', itemId: 'a', text: 'five' }])

    // Same epoch, EARLIER cursor. Applying it would rewind the reply on screen,
    // which is the one artefact a snapshot plane exists to make impossible.
    emit(
      'turnPreview',
      SESSION,
      frame({ seq: 4, items: [{ kind: 'text', itemId: 'a', text: 'four' }] }),
    )
    expect(preview.current()?.items).toEqual([{ kind: 'text', itemId: 'a', text: 'five' }])

    emit(
      'turnPreview',
      SESSION,
      frame({ seq: 6, items: [{ kind: 'text', itemId: 'a', text: 'six' }] }),
    )
    expect(preview.current()?.items).toEqual([{ kind: 'text', itemId: 'a', text: 'six' }])
  })

  it('ignores frames for another session on the same socket', () => {
    const { hub, emit } = fakeHub()
    const preview = mountHook(hub)
    emit('turnPreview', asSessionId('other'), frame())
    expect(preview.current()).toBeNull()
  })

  it('holds the text through the terminal frame until its item lands or 3 s pass', () => {
    vi.useFakeTimers()
    const { hub, emit } = fakeHub()
    const preview = mountHook(hub)
    emit('turnPreview', SESSION, frame())
    expect(preview.current()?.working).toBe(true)
    // `done` can arrive before the finished item: blanking the text here is
    // the flicker, so the row stays drawn, as text and not as work.
    emit('turnPreview', SESSION, frame({ seq: 2, items: [], done: true }))
    expect(preview.current()).toMatchObject({ working: false, items: frame().items })
    act(() => {
      vi.advanceTimersByTime(3_000)
    })
    expect(preview.current()).toBeNull()
  })

  it('does NOT let a late terminal wipe the turn that came after it', () => {
    const { hub, emit } = fakeHub()
    const preview = mountHook(hub)
    emit('turnPreview', SESSION, frame({ turnEpoch: 2, seq: 9 }))
    // Epoch 1's `done`, arriving after epoch 2 started. Clearing on it would
    // blank a reply that is genuinely in progress.
    emit('turnPreview', SESSION, frame({ turnEpoch: 1, seq: 3, items: [], done: true }))
    expect(preview.current()?.turnEpoch).toBe(2)
  })

  it('drops the preview when the socket goes down', () => {
    const { hub, emit } = fakeHub()
    const preview = mountHook(hub)
    emit('turnPreview', SESSION, frame())
    emit('connectionHealth', { status: 'degraded', rttMs: null, since: 0 })
    // Degraded is not down: frames may still be arriving, and blanking a live
    // reply on a slow link would be worse than showing it.
    expect(preview.current()).not.toBeNull()
    emit('connectionHealth', { status: 'down', rttMs: null, since: 0 })
    expect(preview.current()).toBeNull()
  })

  it('gives up on a preview nothing has refreshed', () => {
    vi.useFakeTimers()
    const { hub, emit } = fakeHub()
    const preview = mountHook(hub)
    emit('turnPreview', SESSION, frame())
    act(() => {
      vi.advanceTimersByTime(19_000)
    })
    expect(preview.current()).not.toBeNull()
    // A daemon that died mid-turn sends no terminal and the socket stays up.
    // Without this the chat shows half a reply, apparently still typing, forever.
    act(() => {
      vi.advanceTimersByTime(2_000)
    })
    expect(preview.current()).toBeNull()
  })

  it('unsubscribes on unmount', () => {
    const { hub, listenerCount } = fakeHub()
    mountHook(hub)
    expect(listenerCount('turnPreview')).toBe(1)
    act(() => {
      root.unmount()
    })
    expect(listenerCount('turnPreview')).toBe(0)
    // Re-created so the shared afterEach can unmount without throwing.
    root = createRoot(host)
  })
})

// -- the row ----------------------------------------------------------------

const say = (id: string, text: string): TranscriptItem =>
  ({ id, role: 'assistant', text }) as TranscriptItem

function feed(items: readonly TranscriptItem[], turnPreview: TurnPreview | null) {
  const blocks: ChatBlock[] = pairToolResults([...items])
  const rows = buildChatRows(blocks).map((row, index) => ({
    row,
    index,
    ...(row.kind === 'block' ? { blockIndex: row.blockIndex } : {}),
  })) as RenderableRow[]
  return (
    <TranscriptFeed
      setScrollerRef={() => {}}
      setContentRef={() => {}}
      onScroll={() => {}}
      onPointerUp={() => {}}
      compact={false}
      phase="ready"
      rows={rows}
      blocks={blocks}
      markdownHtml={new Map()}
      search={{ activeRow: -1, filtering: false, matches: [], activeMatch: 0 } as never}
      moreAbove={false}
      loadingOlder={false}
      loadOlder={() => {}}
      sessionId={SESSION}
      cwd="/r"
      session={undefined}
      httpOrigin="http://x"
      openFile={() => {}}
      onOpenImage={() => {}}
      onAnswerAsk={async () => {}}
      livePendingAskIndex={-1}
      pendingAskBlock={null}
      lastAnswerBlockIndex={-1}
      ctxSeq={null}
      collapseContext={false}
      stickyEnabled={false}
      isOperatorPromptRow={() => false}
      pending={[]}
      onRetractQueued={async () => {}}
      turnPreview={turnPreview}
      activity={null}
      attribution={{} as never}
    />
  )
}

function renderFeed(items: TranscriptItem[], turnPreview: TurnPreview | null): void {
  act(() => {
    root.render(feed(items, turnPreview))
  })
}

const previewRow = (): HTMLElement | null => host.querySelector('[data-turn-preview]')

describe('the preview row in the feed', () => {
  it('renders nothing at all when there is no preview', () => {
    renderFeed([say('a1', 'done')], null)
    expect(previewRow()).toBeNull()
  })

  it('draws the text still being written', () => {
    renderFeed([], {
      turnEpoch: 1,
      working: true,
      items: [{ kind: 'text', itemId: 'a', text: 'half a rep' }],
    })
    expect(previewRow()?.textContent).toContain('half a rep')
  })

  it('draws an in-flight tool once in the live fold without claiming a result', () => {
    renderFeed([], {
      turnEpoch: 1,
      working: true,
      items: [
        {
          kind: 'running',
          itemId: 'cmd',
          item: { id: 'cmd', role: 'tool', text: '', toolName: 'Bash', toolInput: 'sleep 120' },
        },
      ],
    })
    const tool = host.querySelector('[data-testid="turn-line"]')
    expect(tool?.textContent).toContain('sleep 120')
    expect(tool?.getAttribute('data-state')).toBe('live')
    // The fold owns calls in flight; the trailing preview owns only narration.
    expect(host.querySelector('[data-turn-preview-tool]')).toBeNull()
    expect(host.querySelector('[data-testid="tool-block"]')).toBeNull()
  })

  it('draws the reply once after every frame, whichever arrives first', async () => {
    const { hub, emit } = fakeHub()
    const { conversation, drafts, deliver } = createConversation(hub)
    const prompt = { id: 'u1', role: 'user', text: 'What is the answer?' } as TranscriptItem
    const finished = {
      id: 'uuid-1',
      streamId: 'msg-1',
      role: 'assistant',
      text: 'The answer is 42.',
    } as TranscriptItem
    const row = (text: string) => ({ kind: 'text' as const, itemId: 'msg-1', text })
    // `ids` and `byId` are observable; the materialized `items` array is not.
    const { ids, byId } = conversation.transcript
    const Feed = observer(() =>
      feed(
        ids.flatMap((id) => byId.get(id) ?? []),
        conversation.preview,
      ),
    )
    await act(async () => {
      await conversation.start()
      root.render(<Feed />)
    })
    deliver([prompt])
    const drawn = () => (host.textContent ?? '').split('The answer').length - 1
    const steps: [string, () => void][] = [
      [
        'first words',
        () => emit('turnPreview', SESSION, frame({ seq: 1, items: [row('The answer')] })),
      ],
      [
        'more words',
        () => emit('turnPreview', SESSION, frame({ seq: 2, items: [row('The answer is')] })),
      ],
      // The server retired the row before this client app had the item.
      ['row left the frame', () => emit('turnPreview', SESSION, frame({ seq: 3, items: [] }))],
      ['finished item', () => deliver([finished])],
      [
        'late frame with the row',
        () => emit('turnPreview', SESSION, frame({ seq: 4, items: [row('The answer is')] })),
      ],
      ['terminal', () => emit('turnPreview', SESSION, frame({ seq: 5, items: [], done: true }))],
      // The next turn: `done` first, then its item.
      [
        'next turn',
        () =>
          emit(
            'turnPreview',
            SESSION,
            frame({
              turnEpoch: 2,
              seq: 1,
              items: [{ kind: 'text', itemId: 'msg-2', text: 'The answer again' }],
            }),
          ),
      ],
      [
        'next terminal',
        () => emit('turnPreview', SESSION, frame({ turnEpoch: 2, seq: 2, items: [], done: true })),
      ],
      [
        'next item',
        () =>
          deliver([
            {
              id: 'uuid-2',
              streamId: 'msg-2',
              role: 'assistant',
              text: 'The answer again.',
            } as TranscriptItem,
          ]),
      ],
    ]
    try {
      for (const [name, step] of steps) {
        step()
        expect(drawn(), name).toBe(name.startsWith('next') ? 2 : 1)
        // Text that was already drawn takes its place without an arrival lift.
        expect(
          [...host.querySelectorAll('.transcript-arrive')].filter((row) =>
            row.textContent?.includes('The answer'),
          ),
          name,
        ).toEqual([])
      }
      expect(previewRow()).toBeNull()
    } finally {
      act(() => {
        root.unmount()
      })
      conversation.dispose()
      drafts.dispose()
      root = createRoot(host)
    }
  })
})

describe('a thought being written, in the feed (POD-9068)', () => {
  it('draws one thought line at every step, "Thinking…" first and "Thought for 12s" once finished', async () => {
    const { hub, emit } = fakeHub()
    const { conversation, drafts, deliver } = createConversation(hub)
    const prompt = { id: 'u1', role: 'user', text: 'Why?' } as TranscriptItem
    const thinking = (text: string) => ({
      kind: 'thinking' as const,
      itemId: 'msg-1:thinking',
      text,
      startedAt: '2026-12-18T09:00:01.000Z',
    })
    const finishedThought = {
      id: 'uuid-1:thinking:0',
      streamId: 'msg-1:thinking',
      role: 'thinking',
      text: 'Checking the guard first.',
      ts: '2026-12-18T09:00:01.000Z',
      thinking: { visibility: 'summary', endTs: '2026-12-18T09:00:13.000Z' },
    } as TranscriptItem
    const { ids, byId } = conversation.transcript
    const Feed = observer(() =>
      feed(
        ids.flatMap((id) => byId.get(id) ?? []),
        conversation.preview,
      ),
    )
    await act(async () => {
      await conversation.start()
      root.render(<Feed />)
    })
    deliver([prompt])
    const lines = () => [...host.querySelectorAll('[data-testid="thought-line"]')]
    const turnLine = () => host.querySelector<HTMLElement>('[data-testid="turn-line"]')
    const openFold = () => {
      const button = turnLine()?.querySelector<HTMLButtonElement>(':scope > button')
      if (button?.getAttribute('aria-expanded') === 'false') act(() => button.click())
    }
    try {
      emit('turnPreview', SESSION, frame({ seq: 1, items: [thinking('')] }))
      // Closed, the turn's line says what is happening now.
      expect(turnLine()?.textContent).toContain('Thinking…')
      // Never drawn as answer text.
      expect(previewRow()?.textContent ?? '').not.toContain('Checking')
      openFold()
      expect(lines(), 'opened').toHaveLength(1)
      expect(lines()[0]?.textContent).toContain('Thinking…')

      emit('turnPreview', SESSION, frame({ seq: 2, items: [thinking('Checking the guard')] }))
      expect(lines(), 'more words').toHaveLength(1)
      expect(host.querySelector('[data-testid="streaming-text"]')).toBeNull()

      deliver([finishedThought])
      openFold()
      expect(lines(), 'finished').toHaveLength(1)
      expect(lines()[0]?.textContent).toContain('Thought for 12s')

      emit('turnPreview', SESSION, frame({ seq: 3, items: [thinking('Checking the guard')] }))
      expect(lines(), 'late frame').toHaveLength(1)
      emit('turnPreview', SESSION, frame({ seq: 4, items: [], done: true }))
      expect(lines(), 'terminal').toHaveLength(1)
    } finally {
      act(() => {
        root.unmount()
      })
      conversation.dispose()
      drafts.dispose()
      root = createRoot(host)
    }
  })
})
