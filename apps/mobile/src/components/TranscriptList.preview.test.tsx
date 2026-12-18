/**
 * THE ANSWER BEING WRITTEN, ON THE PHONE (POD-9050).
 *
 * The phone gets the same `turnPreview` frames into the same conversation
 * engine as the web app. These cases drive a real `MobileConversation` with
 * frames and finished items and look at what `TranscriptList` draws: the text
 * while it is written, the hand-over to the finished message with the text
 * shown once at every step, the caret, the cost per frame, and the reading
 * place on the phone web viewport. The native viewport has its own file.
 */
import { DraftStore } from '@podium/client-core/conversation'
import { asSessionId, type TranscriptItem } from '@podium/model'
import type { TurnPreviewMessage } from '@podium/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ComponentType } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const markdownRenders = vi.hoisted(() => new Map<string, number>())
const viewportRenders = vi.hoisted(() => ({ count: 0 }))
const rowShapes = vi.hoisted(() => ({ count: 0 }))

vi.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: { Light: 'light' },
  NotificationFeedbackType: { Success: 'success', Error: 'error' },
  impactAsync: vi.fn(async () => {}),
  notificationAsync: vi.fn(async () => {}),
}))
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn(async () => {}) }))
vi.mock('./TranscriptViewport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./TranscriptViewport')>()
  const { createElement, forwardRef } = await import('react')
  // The list body is everything the viewport is handed: a render of the
  // viewport is a render of the list body.
  const CountingViewport = forwardRef<
    import('./TranscriptViewport.types').TranscriptViewportHandle,
    Record<string, unknown>
  >((props, ref) => {
    viewportRenders.count++
    return createElement(
      actual.TranscriptViewport as unknown as ComponentType<Record<string, unknown>>,
      { ...props, ref },
    )
  })
  return { ...actual, TranscriptViewport: CountingViewport }
})
vi.mock('../lib/transcript-feed', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/transcript-feed')>()
  return {
    ...actual,
    // Every settled row the phone builds is shaped here.
    shapeMobileChatRow: (...args: Parameters<typeof actual.shapeMobileChatRow>) => {
      rowShapes.count++
      return actual.shapeMobileChatRow(...args)
    },
  }
})
vi.mock('./RichMarkdown', () => ({
  RichMarkdownInline: ({ text }: { text: string }) => <>{text}</>,
  RichMarkdown: ({ text }: { text: string }) => {
    markdownRenders.set(text, (markdownRenders.get(text) ?? 0) + 1)
    return <span data-markdown="">{text}</span>
  },
}))
vi.mock('@podium/client-core/react', async (original) => ({
  ...(await original<object>()),
  useMailBody: () => ({ status: 'ready', body: '' }),
}))
vi.mock('../hooks/useReduceMotion', () => ({ useReduceMotion: () => true }))
vi.mock('../client/hooks', () => ({
  useUiState: () => ({ get: () => null, set: () => {}, subscribe: () => () => {} }),
}))
vi.mock('./ActionSheet', () => ({ ActionSheet: () => null }))
vi.mock('./SharedFiles', () => ({ SharedFiles: () => null }))
vi.mock('expo-linear-gradient', () => ({
  LinearGradient: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}))
vi.mock('react-native-svg', async () => {
  const { View } = await import('react-native')
  const Svg = ({ children }: { children?: React.ReactNode }) => <View>{children}</View>
  return { default: Svg, Svg, Circle: () => null }
})

const { TranscriptList, PREVIEW_TEXT_INTERVAL_MS } = await import('./TranscriptList')
const { MobileConversation } = await import('../lib/mobile-conversation')

const SESSION = asSessionId('phone-preview')
const CARET = '▋'

afterEach(() => {
  cleanup()
  markdownRenders.clear()
  viewportRenders.count = 0
  rowShapes.count = 0
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

/** A real phone conversation, fed the way the socket feeds it. */
async function phoneConversation(seed: TranscriptItem[] = []) {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  // The conversation's follow (POD-9057): items arrive as `items` events.
  let intake: ((event: { kind: 'items'; items: TranscriptItem[] }) => void) | undefined
  const drafts = new DraftStore({
    storage: { get: () => null, set: () => {} },
    hub: { on: () => () => {}, sendDraftEdit: () => true },
  })
  const conversation = new MobileConversation({
    sessionId: SESSION,
    drafts,
    hub: {
      on(kind: string, listener: (...args: unknown[]) => void) {
        const set = listeners.get(kind) ?? new Set()
        set.add(listener)
        listeners.set(kind, set)
        return () => set.delete(listener)
      },
    } as never,
    // Frames apply at once: the scheduler's own batching is not under test.
    scheduler: {
      visible: () => false,
      tasks: { schedule: (callback: () => void) => callback(), dispose: () => {} },
    } as never,
    transcript: {
      initialLimit: Math.max(200, seed.length),
      retainHistory: () => true,
      source: {
        read: async () => ({ items: seed, hasMore: false }),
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
    sends: {
      createDeliveryId: () => 'delivery',
      deliver: async () => ({ state: 'sent' as const }),
    },
  })
  await act(async () => {
    await conversation.start()
  })
  let seq = 0
  return {
    conversation,
    /** One `turnPreview` frame: the whole turn so far. */
    frame(items: TurnPreviewMessage['items'], over: Partial<TurnPreviewMessage> = {}) {
      const frame: TurnPreviewMessage = {
        type: 'turnPreview',
        sessionId: SESSION,
        turnEpoch: 1,
        seq: ++seq,
        items,
        ...over,
      }
      act(() => {
        for (const listener of listeners.get('turnPreview') ?? []) listener(SESSION, frame)
      })
    },
    /** Finished items reach the window as the live transcript delivers them. */
    deliver(items: TranscriptItem[]) {
      act(() => intake?.({ kind: 'items', items }))
    },
    dispose() {
      conversation.dispose()
      drafts.dispose()
    },
  }
}

type PhoneConversation = Awaited<ReturnType<typeof phoneConversation>>

function list(chat: PhoneConversation) {
  return (
    <TranscriptList
      transcript={chat.conversation.transcript}
      presentation={chat.conversation.presentation}
      preview={chat.conversation}
      transcriptQuestion={null}
      live
      onAnswer={async () => {}}
    />
  )
}

/** How many drawn markdown bodies carry exactly this text. */
const drawn = (text: string) =>
  [...document.querySelectorAll('[data-markdown]')].filter((node) => node.textContent === text)
    .length

/** Every sentence fragment of the answer must be on screen at most once. */
function expectOnce(text: string) {
  expect(drawn(text)).toBe(1)
  const bodies = [...document.querySelectorAll('[data-markdown]')].map((node) => node.textContent)
  expect(bodies.filter((body) => body?.includes(text.slice(0, 12)))).toHaveLength(1)
}

const say = (id: string, text: string): TranscriptItem => ({ id, role: 'assistant', text })
const ANSWER = 'The migration is done. Both engines pass, and the old table is gone.'

describe('phone streamed answer', () => {
  it('draws the answer while it is written and hands it to the finished message, once at every step', async () => {
    vi.useFakeTimers()
    const chat = await phoneConversation([
      { id: 'ask', role: 'user', text: 'Is the migration done?' },
    ])
    try {
      render(list(chat))
      for (let end = 8; end < ANSWER.length; end += 8) {
        chat.frame([{ kind: 'text', itemId: 'reply', text: ANSWER.slice(0, end) }])
        act(() => vi.advanceTimersByTime(PREVIEW_TEXT_INTERVAL_MS))
        expectOnce(ANSWER.slice(0, end))
        expect(screen.getAllByTestId('transcript-preview-text')).toHaveLength(1)
      }
      chat.frame([{ kind: 'text', itemId: 'reply', text: ANSWER }])
      act(() => vi.advanceTimersByTime(PREVIEW_TEXT_INTERVAL_MS))
      expectOnce(ANSWER)

      // The finished item lands before the turn's terminal frame: in that same
      // action the preview row leaves and the message takes its place.
      chat.deliver([say('reply', ANSWER)])
      expectOnce(ANSWER)
      expect(screen.queryByTestId('transcript-preview-text')).toBeNull()

      // The terminal frame afterwards draws nothing again.
      chat.frame([], { done: true })
      expectOnce(ANSWER)
      expect(screen.queryByTestId('transcript-preview-text')).toBeNull()
    } finally {
      chat.dispose()
    }
  })

  it('keeps the text through a terminal frame that precedes its finished item', async () => {
    vi.useFakeTimers()
    const chat = await phoneConversation()
    try {
      render(list(chat))
      chat.frame([{ kind: 'text', itemId: 'reply', text: ANSWER }])
      expectOnce(ANSWER)
      chat.frame([], { done: true })
      // Held text, not work: still drawn once, no longer with the caret.
      expectOnce(ANSWER)
      expect(screen.queryByText(CARET)).toBeNull()
      chat.deliver([say('reply', ANSWER)])
      expectOnce(ANSWER)
      expect(screen.queryByTestId('transcript-preview-text')).toBeNull()
    } finally {
      chat.dispose()
    }
  })

  it('puts the caret on the answer being written only, never on a finished answer', async () => {
    const chat = await phoneConversation([
      { id: 'ask', role: 'user', text: 'Check the build' },
      { ...say('before', 'The previous finished answer.'), answer: true },
    ])
    try {
      render(list(chat))
      expect(screen.queryByText(CARET)).toBeNull()
      chat.frame([{ kind: 'text', itemId: 'reply', text: 'Checking now' }])
      expect(screen.getAllByText(CARET)).toHaveLength(1)
      const preview = screen.getByTestId('transcript-preview-text')
      expect(preview.contains(screen.getByText(CARET))).toBe(true)
      expect(preview.textContent).toContain('Checking now')

      // A call after the text keeps the caret on the newest text row.
      chat.frame([
        { kind: 'text', itemId: 'reply', text: 'Checking now' },
        {
          kind: 'running',
          itemId: 'call',
          item: {
            id: 'call',
            role: 'tool',
            text: '',
            toolName: 'Bash',
            toolInput: 'bun run build',
          },
        },
      ])
      expect(screen.getAllByText(CARET)).toHaveLength(1)
      expect(screen.getByTestId('transcript-preview-text').contains(screen.getByText(CARET))).toBe(
        true,
      )
      expect(screen.getByTestId('transcript-preview-tools').textContent).toContain('bun run build')
    } finally {
      chat.dispose()
    }
  })

  it('draws running calls as one muted line and a row of an unknown kind not at all', async () => {
    const chat = await phoneConversation()
    try {
      render(list(chat))
      const running = (id: string, command: string) => ({
        kind: 'running' as const,
        itemId: id,
        item: { id, role: 'tool' as const, text: '', toolName: 'Bash', toolInput: command },
      })
      chat.frame([
        running('one', 'git status'),
        running('two', 'bun run lint'),
        // A kind the wire may gain later: the phone does not know how to draw it.
        { kind: 'diagram', itemId: 'later', text: 'unknown' } as never,
      ])
      expect(screen.getAllByTestId('transcript-preview-tools')).toHaveLength(1)
      const line = screen.getByTestId('transcript-preview-tools').textContent
      expect(line).toContain('bun run lint')
      expect(line).toContain('1 more')
      expect(screen.queryByText('unknown')).toBeNull()
      expect(screen.queryByTestId('transcript-preview-text')).toBeNull()
    } finally {
      chat.dispose()
    }
  })

  it('renders the list body 0 times and rebuilds no settled row during 20 frames on a 2,000-item chat', async () => {
    const seed = Array.from(
      { length: 2_000 },
      (_, index): TranscriptItem =>
        index % 2 === 0
          ? { id: `user:${index}`, role: 'user', text: `Question ${index}` }
          : say(`answer:${index}`, `Settled answer ${index}`),
    )
    const chat = await phoneConversation(seed)
    try {
      expect(chat.conversation.transcript.items).toHaveLength(2_000)
      render(list(chat))
      chat.frame([{ kind: 'text', itemId: 'reply', text: 'A' }])
      const bodyRenders = viewportRenders.count
      const settled = new Map(
        [...markdownRenders].filter(([text]) => text.startsWith('Settled answer')),
      )
      expect(settled.size).toBeGreaterThan(0)
      const shapes = rowShapes.count
      expect(shapes).toBeGreaterThan(0)

      for (let frame = 1; frame <= 20; frame++)
        chat.frame([{ kind: 'text', itemId: 'reply', text: ANSWER.slice(0, frame * 3) }])

      expect(viewportRenders.count - bodyRenders).toBe(0)
      for (const [text, count] of settled) expect(markdownRenders.get(text)).toBe(count)
      expect(rowShapes.count - shapes).toBe(0)
    } finally {
      chat.dispose()
    }
  })

  it('re-draws growing text at most once per 50 ms and always ends on the newest text', async () => {
    vi.useFakeTimers()
    const chat = await phoneConversation()
    try {
      render(list(chat))
      const text = 'x'.repeat(5_000)
      // 100 frames, 5 ms apart: 500 ms of streaming.
      for (let frame = 1; frame <= 100; frame++) {
        chat.frame([{ kind: 'text', itemId: 'reply', text: text.slice(0, frame * 50) }])
        act(() => vi.advanceTimersByTime(5))
      }
      act(() => vi.advanceTimersByTime(PREVIEW_TEXT_INTERVAL_MS))
      const parses = [...markdownRenders].filter(([body]) => body.startsWith('x'))
      const total = parses.reduce((sum, [, count]) => sum + count, 0)
      expect(total).toBeLessThanOrEqual(500 / PREVIEW_TEXT_INTERVAL_MS + 2)
      expectOnce(text)
    } finally {
      chat.dispose()
    }
  })
})

// -- the phone web viewport --------------------------------------------------

const VIEWPORT = 400
let observers: Array<{ notify: () => void; targets: Set<Element> }> = []
let eventTime = 10_000

/** A row is 100 px; the footer grows with the text drawn in it. */
function heightOf(row: HTMLElement): number {
  if (row.dataset.rowKey !== 'transcript:footer') return 100
  return 40 + (row.textContent?.length ?? 0)
}
const rowsOf = (scroller: HTMLElement) =>
  [...scroller.querySelectorAll<HTMLElement>('[data-row-key][data-block]')].filter(
    (row) => row.parentElement?.closest('[data-row-key][data-block]') === null,
  )
const rect = (top: number, height: number) =>
  ({
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 300,
    width: 300,
    x: 0,
    y: top,
    toJSON() {},
  }) as DOMRect

describe('phone thought being written (POD-9068)', () => {
  const STARTED = '2026-12-17T10:00:00.000Z'
  const row = (text: string) => ({
    kind: 'thinking' as const,
    itemId: 'msg-1:thinking',
    text,
    startedAt: STARTED,
  })
  const finished: TranscriptItem = {
    id: 'uuid-1:thinking:0',
    streamId: 'msg-1:thinking',
    role: 'thinking',
    text: 'Checking the guard first.',
    ts: STARTED,
    thinking: { visibility: 'summary', endTs: '2026-12-17T10:00:12.000Z' },
  }

  it('draws "Thinking…" as a thought line, never as answer text, and hands it to the finished thought', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse(STARTED) + 5_000)
    const chat = await phoneConversation([{ id: 'ask', role: 'user', text: 'Why?' }])
    try {
      render(list(chat))
      chat.frame([row('')])
      expect(screen.getAllByTestId('transcript-preview-thought')).toHaveLength(1)
      expect(screen.getByTestId('transcript-preview-thought').textContent).toContain('Thinking…5s')
      expect(screen.queryByTestId('transcript-preview-text')).toBeNull()

      chat.frame([row('Checking the guard'), { kind: 'text', itemId: 'reply', text: 'Fixed' }])
      fireEvent.click(screen.getByLabelText('Expand thinking: Thinking…'))
      expect(screen.getByTestId('thought-text').textContent).toContain('Checking the guard')
      // The thought is never part of the answer being written.
      expect(screen.getByTestId('transcript-preview-text').textContent).not.toContain('Checking')

      chat.deliver([finished])
      expect(screen.queryByTestId('transcript-preview-thought')).toBeNull()
      expect(screen.getAllByTestId('thought-row')).toHaveLength(1)
      // Still open, now under its finished name.
      expect(screen.getByLabelText('Collapse thinking: Thought for 12s')).toBeTruthy()
      expect(screen.getAllByTestId('thought-text')).toHaveLength(1)
    } finally {
      chat.dispose()
      vi.useRealTimers()
    }
  })
})

describe('phone web viewport while an answer is written', () => {
  beforeEach(() => {
    eventTime = 10_000
    vi.spyOn(Date, 'now').mockImplementation(() => eventTime)
    observers = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        targets = new Set<Element>()
        constructor(callback: ResizeObserverCallback) {
          observers.push({
            targets: this.targets,
            notify: () => callback([], this as unknown as ResizeObserver),
          })
        }
        observe(element: Element) {
          this.targets.add(element)
        }
        unobserve(element: Element) {
          this.targets.delete(element)
        }
        disconnect() {
          this.targets.clear()
        }
      },
    )
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.dataset.testid === 'transcript-scroller' ? VIEWPORT : 0
    })
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.dataset.testid === 'transcript-scroller'
        ? rowsOf(this).reduce((sum, row) => sum + heightOf(row), 0)
        : 0
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.dataset.testid === 'transcript-scroller') return rect(0, VIEWPORT)
      const scroller = this.closest<HTMLElement>('[data-testid="transcript-scroller"]')
      if (!scroller) return rect(0, 0)
      let offset = -scroller.scrollTop
      for (const row of rowsOf(scroller)) {
        if (row === this) return rect(offset, heightOf(row))
        offset += heightOf(row)
      }
      return rect(0, 0)
    })
    vi.spyOn(HTMLElement.prototype, 'scrollTo').mockImplementation(function (
      this: HTMLElement,
      options?: number | ScrollToOptions,
    ) {
      if (typeof options === 'object')
        this.scrollTop = Math.max(
          0,
          Math.min(this.scrollHeight - this.clientHeight, options.top ?? this.scrollTop),
        )
    })
  })

  function resized(): void {
    act(() => {
      for (const observer of observers) if (observer.targets.size) observer.notify()
    })
  }

  function stream(chat: PhoneConversation, frames: number, each: (scroller: HTMLElement) => void) {
    const scroller = screen.getByTestId('transcript-scroller')
    for (let frame = 1; frame <= frames; frame++) {
      eventTime += PREVIEW_TEXT_INTERVAL_MS
      chat.frame([{ kind: 'text', itemId: 'reply', text: 'word '.repeat(frame * 20) }])
      resized()
      each(scroller)
    }
  }

  const seed = Array.from({ length: 12 }, (_, index) =>
    index % 2 === 0
      ? ({ id: `user:${index}`, role: 'user', text: `Question ${index}` } as TranscriptItem)
      : say(`answer:${index}`, `Answer ${index}`),
  )

  it('stays at the end as the text grows when the reader is at the end', async () => {
    const chat = await phoneConversation(seed)
    try {
      render(list(chat))
      resized()
      const scroller = screen.getByTestId('transcript-scroller')
      expect(scroller.scrollTop).toBe(scroller.scrollHeight - VIEWPORT)
      let previousHeight = scroller.scrollHeight
      stream(chat, 10, (element) => {
        expect(element.scrollHeight).toBeGreaterThan(previousHeight)
        previousHeight = element.scrollHeight
        expect(element.scrollTop).toBe(element.scrollHeight - VIEWPORT)
      })
    } finally {
      chat.dispose()
    }
  })

  it('moves nothing while the reader is scrolled up', async () => {
    const chat = await phoneConversation(seed)
    try {
      render(list(chat))
      resized()
      const scroller = screen.getByTestId('transcript-scroller')
      act(() => {
        eventTime += 20
        fireEvent.wheel(scroller, { deltaY: -500 })
        scroller.scrollTop = 300
        fireEvent.scroll(scroller)
      })
      const writes = vi.spyOn(scroller, 'scrollTop', 'set')
      const scrollTo = vi.spyOn(scroller, 'scrollTo')
      const scrollIntoView = vi.fn()
      scroller.scrollIntoView = scrollIntoView
      stream(chat, 10, (element) => {
        expect(element.scrollTop).toBe(300)
      })
      expect(writes).not.toHaveBeenCalled()
      expect(scrollTo).not.toHaveBeenCalled()
      expect(scrollIntoView).not.toHaveBeenCalled()
    } finally {
      chat.dispose()
    }
  })
})
