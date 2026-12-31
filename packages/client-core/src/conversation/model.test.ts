import {
  fakeTranscriptCache,
  storedReadSettled,
} from '@podium/client-core/test-support/transcript-cache'
import { transcriptRecordMapperFor } from '@podium/harness/metadata'
import { asSessionId, type TranscriptItem } from '@podium/model'
import type { TurnPreviewMessage } from '@podium/protocol'
import { autorun, observable, runInAction, spy } from 'mobx'
import { afterEach, describe, expect, it, vi } from 'vitest'

const claudeRecordToItems = transcriptRecordMapperFor('claude-code')!

import type { SocketHub } from '../socket-transport/socket-hub'
import type { TranscriptFollowEvent } from '../transcript/contracts'
import { DraftStore } from './draft-store'
import {
  Conversation,
  type ConversationOptions,
  type ConversationSession,
  TURN_PREVIEW_STALE_MS,
} from './model'

const sid = asSessionId('session')

it.each([
  '',
  'Error: answer could not be delivered',
  '[Tool call interrupted: its outcome is unknown.]',
  'Unknown outcome',
])('never revives paired native history after a later live question settles for %j', async (result) => {
  const questions = {
    questions: [{ question: 'New question?', options: [{ label: 'New choice' }] }],
  }
  const state = observable({ active: true })
  const session = {
    status: 'live',
    get agentState() {
      return {
        state: state.active ? ('blocked' as const) : ('working' as const),
        need: state.active ? { kind: 'question' as const, interview: questions } : undefined,
      }
    },
  }
  const mapCall = (id: string, input: unknown) =>
    claudeRecordToItems({
      type: 'assistant',
      uuid: id,
      message: { content: [{ type: 'tool_use', id: `${id}-use`, name: 'AskUserQuestion', input }] },
    })
  const mapResult = (id: string, content: string) =>
    claudeRecordToItems({
      type: 'user',
      uuid: `${id}-result`,
      message: { content: [{ type: 'tool_result', tool_use_id: `${id}-use`, content }] },
    })
  const history = [
    ...mapCall('old', {
      questions: [{ question: 'Old question?', options: [{ label: 'Old choice' }] }],
    }),
    ...mapResult('old', result),
  ]
  const f = fixture({ readSession: () => session })
  try {
    await f.conversation.start()
    runInAction(() => f.conversation.transcript.merge(history, { reset: true }))
    runInAction(() =>
      f.conversation.transcript.merge([
        ...mapCall('new', questions),
        ...mapResult('new', 'User has answered your questions: "New question?"="New choice".'),
      ]),
    )
    runInAction(() => {
      state.active = false
    })
    expect(f.conversation.graph.pendingQuestionId).toBeUndefined()
    expect(f.conversation.pendingQuestion).toBeNull()
    expect(f.conversation.graph.block(history[0]!.id)?.result).toBe(result)
  } finally {
    f.dispose()
  }
})

const row = (id: string, text = id): TranscriptItem => ({
  id,
  cursor: `c-${id}`,
  role: 'assistant',
  text,
})
const preview = (turnEpoch: number, seq: number, text = `${seq}`): TurnPreviewMessage => ({
  type: 'turnPreview',
  sessionId: sid,
  turnEpoch,
  seq,
  items: [{ kind: 'text', itemId: 'stream', text }],
})

function fixture(over: Partial<ConversationOptions> = {}) {
  const handlers = new Map<string, Set<(...args: any[]) => void>>()
  const hub = {
    on(kind: string, listener: (...args: any[]) => void) {
      const listeners = handlers.get(kind) ?? new Set()
      listeners.add(listener)
      handlers.set(kind, listeners)
      return () => listeners.delete(listener)
    },
  } as Pick<SocketHub, 'on'>
  const frames: (() => void)[] = [],
    tasks: (() => void)[] = []
  let intake: ((event: TranscriptFollowEvent) => void) | undefined
  const drafts = new DraftStore({
    storage: { get: () => null, set: vi.fn() },
    hub: {
      ...hub,
      sendDraftEdit: vi.fn(),
    },
  })
  const current = observable.box<ConversationSession>(
    { status: 'exited', agentState: { state: 'idle', since: 'initial' } },
    { deep: false },
  )
  const read = vi.fn(async () => ({ items: [row('a')], hasMore: false }))
  const source = {
    read,
    follow: vi.fn((_id, _fromRev, listener) => {
      intake = listener
      return {
        refollow: vi.fn(),
        close: () => {
          intake = undefined
        },
      }
    }),
  } satisfies ConversationOptions['transcript']['source']
  const conversation = new Conversation({
    sessionId: sid,
    drafts,
    hub,
    readSession: () => current.get(),
    transcript: { source },
    sends: {
      createDeliveryId: () => 'delivery',
      deliver: vi.fn(async () => ({ state: 'sent' as const })),
    },
    scheduler: {
      visible: () => true,
      requestFrame: (cb) => {
        frames.push(cb)
        return frames.length
      },
      cancelFrame: vi.fn(),
      tasks: {
        schedule: (cb) => tasks.push(cb),
        dispose: () => {
          tasks.length = 0
        },
      },
    },
    ...over,
  })
  const emit = (kind: string, ...args: unknown[]) => {
    for (const listener of handlers.get(kind) ?? []) listener(...args)
  }
  return {
    conversation,
    drafts,
    read,
    source,
    current,
    frames,
    tasks,
    emit,
    // A reset is the conversation's own clear; everything else arrives on the follow.
    delta: (items: TranscriptItem[], reset = false) =>
      reset
        ? conversation.transcript.merge(items, { reset: true })
        : intake?.({ kind: 'items', items }),
    paint: () => frames.shift()?.(),
    subscriptions: () => [...handlers.values()].reduce((sum, set) => sum + set.size, 0),
    dispose: () => {
      conversation.dispose()
      drafts.dispose()
    },
  }
}

afterEach(() => vi.useRealTimers())

describe('Conversation real-time intake and ownership', () => {
  it('uses the paired result to retire the pending question when the agent answers', async () => {
    const f = fixture()
    try {
      await f.conversation.start()
      const ask: TranscriptItem = {
        id: 'ask',
        role: 'tool',
        text: '',
        toolName: 'AskUserQuestion',
        toolUseId: 'ask-use',
        toolInputJson: JSON.stringify({
          questions: [{ question: 'Pick a colour', options: [{ label: 'Red' }] }],
        }),
      }
      f.delta([ask])
      f.paint()
      expect(f.conversation.pendingQuestion?.id).toBe('ask')
      f.delta([
        {
          id: 'result',
          role: 'tool',
          text: '',
          toolUseId: 'ask-use',
          toolResult: 'You selected "Red"',
        },
        row('reply', 'You picked Red.'),
      ])
      f.paint()
      expect(f.conversation.pendingQuestion).toBeNull()
      expect(f.conversation.graph.block('ask')?.result).toContain('Red')
    } finally {
      f.dispose()
    }
  })
  it('publishes two deltas and a preview in one frame action, without waking the ids list', async () => {
    const f = fixture()
    await f.conversation.start()
    const ids = vi.fn(),
      content = vi.fn(),
      previews = vi.fn()
    const stopIds = autorun(() => {
      f.conversation.transcript.ids.slice()
      ids()
    })
    const stopRow = autorun(() => {
      f.conversation.transcript.byId.get('a')
      content()
    })
    const stopPreview = autorun(() => {
      f.conversation.preview
      previews()
    })
    ids.mockClear()
    content.mockClear()
    previews.mockClear()
    const actions: string[] = []
    const stopSpy = spy((event) => {
      if (event.type === 'action' && event.name === 'Conversation.applyFrame')
        actions.push(event.name)
    })
    f.delta([row('a', 'partial')])
    f.delta([row('a', 'complete')])
    f.emit('turnPreview', sid, preview(1, 2))
    expect(f.frames).toHaveLength(1)
    expect(f.conversation.transcript.byId.get('a')?.text).toBe('a')
    f.paint()
    expect(actions).toHaveLength(1)
    expect(ids).not.toHaveBeenCalled()
    expect(content).toHaveBeenCalledTimes(1)
    expect(previews).toHaveBeenCalledTimes(1)
    expect(f.conversation.transcript.byId.get('a')?.text).toBe('complete')
    stopSpy()
    stopIds()
    stopRow()
    stopPreview()
    f.dispose()
  })

  it('a preview frame changes only preview', async () => {
    const f = fixture()
    await f.conversation.start()
    const notify = vi.fn()
    const stop = autorun(() => {
      const log = f.conversation.transcript
      log.ids.slice()
      log.byId.get('a')
      log.freshness
      log.tail
      f.conversation.sends.pending.slice()
      f.conversation.sends.bubbles
      notify()
    })
    notify.mockClear()
    f.emit('turnPreview', sid, preview(1, 1))
    f.paint()
    expect(notify).not.toHaveBeenCalled()
    expect(f.conversation.preview?.items).toEqual(preview(1, 1).items)
    stop()
    f.dispose()
  })

  it('hidden documents apply through a real MessageChannel without requesting a paint', async () => {
    const requestFrame = vi.fn()
    const f = fixture({ scheduler: { visible: () => false, requestFrame } })
    await f.conversation.start()
    const applied = new Promise<void>((resolve) => {
      const stop = autorun(() => {
        if (f.conversation.transcript.byId.get('a')?.text !== 'hidden') return
        queueMicrotask(() => {
          stop()
          resolve()
        })
      })
    })
    f.delta([row('a', 'hidden')])
    await applied
    expect(requestFrame).not.toHaveBeenCalled()
    f.dispose()
  })

  it('switches a pending visible frame to a hidden macrotask', async () => {
    let visible = true,
      changed!: () => void
    const frames: (() => void)[] = [],
      tasks: (() => void)[] = []
    const cancel = vi.fn()
    const f = fixture({
      scheduler: {
        visible: () => visible,
        requestFrame: (cb) => {
          frames.push(cb)
          return 7
        },
        cancelFrame: cancel,
        onVisibilityChange: (cb) => {
          changed = cb
          return vi.fn()
        },
        tasks: { schedule: (cb) => tasks.push(cb), dispose: vi.fn() },
      },
    })
    await f.conversation.start()
    f.delta([row('a', 'current')])
    visible = false
    changed()
    expect(cancel).toHaveBeenCalledWith(7)
    expect(tasks).toHaveLength(1)
    tasks.shift()!()
    frames.shift()!()
    expect(f.conversation.transcript.byId.get('a')?.text).toBe('current')
    f.dispose()
  })

  it('orders previews, fences done epochs, and clears disconnected queued work', async () => {
    const listeners = new Set<(connected: boolean) => void>()
    const f = fixture({
      connection: {
        connected: () => true,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      },
    })
    await f.conversation.start()
    f.emit('turnPreview', sid, preview(2, 3))
    f.emit('turnPreview', sid, preview(2, 2))
    f.emit('turnPreview', sid, { ...preview(1, 5), done: true })
    f.paint()
    expect(f.conversation.preview?.items).toEqual(preview(2, 3).items)
    f.emit('turnPreview', sid, { ...preview(2, 4), done: true })
    f.emit('turnPreview', sid, preview(2, 5))
    f.paint()
    // The row's finished item is not in the window yet: it is held, not work.
    expect(f.conversation.preview).toMatchObject({ working: false, items: preview(2, 3).items })
    f.emit('turnPreview', sid, preview(3, 1))
    for (const listener of listeners) listener(false)
    f.paint()
    expect(f.conversation.preview).toBeNull()
    for (const listener of listeners) listener(true)
    f.emit('turnPreview', sid, preview(1, 1))
    f.paint()
    expect(f.conversation.preview?.turnEpoch).toBe(1)
    f.dispose()
    expect(listeners.size).toBe(0)
  })

  it('expires orphaned previews and clears every subscription and timer on disposal', async () => {
    vi.useFakeTimers()
    const f = fixture()
    await f.conversation.start()
    f.emit('turnPreview', sid, preview(1, 1))
    f.paint()
    vi.advanceTimersByTime(TURN_PREVIEW_STALE_MS)
    expect(f.conversation.preview).toBeNull()
    f.emit('turnPreview', sid, preview(2, 1))
    f.paint()
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    f.dispose()
    expect(vi.getTimerCount()).toBe(0)
    expect(f.subscriptions()).toBe(0)
  })

  it('reconciles sends in the same publication as a user item', async () => {
    const f = fixture({
      sends: {
        createDeliveryId: () => 'delivery',
        deliver: async () => ({ state: 'sent' }),
        reconcile: 'next-user-item',
      },
    })
    await f.conversation.start()
    await f.conversation.sends.submit({ text: 'prompt' })
    const observations: { hasItem: boolean; pending: number }[] = []
    const stop = autorun(() =>
      observations.push({
        hasItem: f.conversation.transcript.byId.has('u'),
        pending: f.conversation.sends.pending.length,
      }),
    )
    f.delta([{ id: 'u', cursor: 'c-u', role: 'user', text: 'expanded prompt' }])
    f.paint()
    expect(observations).toEqual([
      { hasItem: false, pending: 1 },
      { hasItem: true, pending: 0 },
    ])
    stop()
    f.dispose()
  })

  it('reacts to row liveness without updateContext pushes or a transcript read', async () => {
    vi.useFakeTimers()
    const f = fixture()
    await f.conversation.start()
    runInAction(() =>
      f.current.set({
        status: 'live',
        activityAt: 'moved',
        agentState: { state: 'working', since: 'turn' },
      }),
    )
    expect(f.conversation.status).toBe('live')
    expect(f.conversation.sends.canInterrupt).toBe(true)
    vi.advanceTimersByTime(10 * 60_000)
    await Promise.resolve()
    // The follow carries what the turn writes (POD-9057): no settle re-read, no probe.
    expect(f.read).toHaveBeenCalledTimes(1)
    f.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('paints stored messages before starting network work', async () => {
    const read = vi.fn(async () => ({ items: [], hasMore: false }))
    const f = fixture({
      transcript: {
        source: { read, follow: vi.fn(() => ({ refollow: vi.fn(), close: vi.fn() })) },
        cache: fakeTranscriptCache({ items: [row('cached')], savedAt: 10 }),
      },
    })
    await storedReadSettled()
    expect(read).not.toHaveBeenCalled()
    expect(f.conversation.transcript.ids.slice()).toEqual(['cached'])
    expect(f.conversation.transcript.byId.get('cached')?.text).toBe('cached')
    f.dispose()
  })
})

describe('why older messages are missing (POD-9195)', () => {
  const at = '2026-12-03T09:30:00.000Z'
  const kept = (id: string, seq: number): TranscriptItem => ({ ...row(id), seq, rev: 1, ts: at })
  type Page = Awaited<ReturnType<ConversationOptions['transcript']['source']['read']>>
  function opened(read: () => Promise<Page>, over: Partial<ConversationOptions> = {}) {
    const session = observable.box<ConversationSession>(
      {
        status: 'hibernated',
        historyState: undefined,
        olderMessages: 'loading',
        homeMachineName: 'studio',
      },
      { deep: false },
    )
    const follow = vi.fn(() => ({ refollow: vi.fn(), close: vi.fn() }))
    const f = fixture({
      readSession: () => session.get(),
      transcript: { source: { read, follow } },
      ...over,
    })
    return { ...f, session }
  }

  it('names the reason, the machine and the oldest message at the start of the chat', async () => {
    const f = opened(async () => ({
      items: [kept('a', 1)],
      head: 's:1',
      hasMore: false,
      historyState: null,
    }))
    try {
      expect(f.conversation.olderMessages).toBeNull()
      await f.conversation.start()
      expect(f.conversation.olderMessages).toEqual({
        reason: 'loading',
        machine: 'studio',
        oldestAt: Date.parse(at),
        empty: false,
      })
      runInAction(() => f.session.set({ ...f.session.get(), olderMessages: 'machine-offline' }))
      expect(f.conversation.olderMessages?.reason).toBe('machine-offline')
      runInAction(() => f.session.set({ status: 'hibernated', historyState: 'none' }))
      expect(f.conversation.olderMessages).toBeNull()
    } finally {
      f.dispose()
    }
  })

  it('says nothing while older messages can still be paged in', async () => {
    const f = opened(async () => ({
      items: [kept('a', 1)],
      head: 's:1',
      hasMore: true,
      historyState: null,
    }))
    try {
      await f.conversation.start()
      expect(f.conversation.olderMessages).toBeNull()
    } finally {
      f.dispose()
    }
  })

  it.each([
    [false, 'app-offline'],
    [true, 'not-read'],
  ] as const)('a chat whose first read failed (connected: %s) is %s', async (connected, reason) => {
    const f = opened(
      async () => {
        throw new Error('no answer')
      },
      { connection: { connected: () => connected, subscribe: () => () => {} } },
    )
    try {
      runInAction(() => f.session.set({ status: 'exited', historyState: 'done' }))
      await f.conversation.start()
      expect(f.conversation.olderMessages).toMatchObject({ reason, empty: true })
    } finally {
      f.dispose()
    }
  })

  it('a shell keeps no transcript, so nothing of it is missing', async () => {
    const f = opened(async () => {
      throw new Error('no answer')
    })
    try {
      runInAction(() => f.session.set({ status: 'exited', agentKind: 'shell' }))
      await f.conversation.start()
      expect(f.conversation.olderMessages).toBeNull()
    } finally {
      f.dispose()
    }
  })

  it.each([
    true,
    false,
  ])('a chat whose history is long there opens with its one page read (more above: %s)', async (hasMore) => {
    const read = vi.fn(
      async (): Promise<Page> => ({
        items: [kept('a', 1)],
        head: 's:1',
        hasMore,
        historyState: 'done',
      }),
    )
    const f = opened(read)
    try {
      runInAction(() => f.session.set({ status: 'hibernated', historyState: 'done' }))
      await f.conversation.start()
      await storedReadSettled()
      expect(read).toHaveBeenCalledTimes(1)
    } finally {
      f.dispose()
    }
  })

  it('shows older messages the moment the machine has sent them, and drops the note', async () => {
    const pages: Page[] = [
      { items: [kept('a', 1)], head: 's:1', hasMore: false, historyState: null },
      { items: [kept('z', 0)], head: 's:0', hasMore: false, historyState: 'done' },
    ]
    const f = opened(async () => pages.shift()!)
    try {
      await f.conversation.start()
      runInAction(() => f.session.set({ status: 'hibernated', historyState: 'done' }))
      await vi.waitFor(() => expect(f.conversation.transcript.ids.slice()).toEqual(['z', 'a']))
      expect(f.conversation.olderMessages).toBeNull()
    } finally {
      f.dispose()
    }
  })

  describe('while transcripts are kept off the server (POD-9520)', () => {
    it.each([
      ['offline', 'machine-offline', 'machine-offline'],
      ['offline', 'machine-gone', 'machine-gone'],
      ['lost', 'loading', 'lost'],
      ['unreadable', 'loading', 'unreadable'],
      ['failed', 'loading', 'not-read'],
      ['end', 'loading', undefined],
    ] as const)('a page that says %s (its record: %s) is %s', async (onMachine, recorded, reason) => {
      const f = opened(async () => ({ items: [], hasMore: false, historyState: null, onMachine }))
      try {
        runInAction(() => f.session.set({ status: 'hibernated', olderMessages: recorded }))
        await f.conversation.start()
        expect(f.conversation.olderMessages?.reason).toBe(reason)
      } finally {
        f.dispose()
      }
    })

    it('reads the messages once their machine is back online, and asks only once', async () => {
      const pages: Page[] = [
        { items: [], hasMore: false, historyState: null, onMachine: 'offline' },
        {
          items: [kept('a', 0)],
          head: 's:0',
          hasMore: false,
          historyState: null,
          onMachine: 'end',
        },
      ]
      const read = vi.fn(async () => pages.shift()!)
      const f = opened(read)
      try {
        runInAction(() => f.session.set({ status: 'hibernated', olderMessages: 'machine-offline' }))
        await f.conversation.start()
        expect(f.conversation.olderMessages).toMatchObject({
          reason: 'machine-offline',
          empty: true,
        })
        runInAction(() => f.session.set({ status: 'hibernated', olderMessages: 'loading' }))
        await vi.waitFor(() => expect(f.conversation.transcript.ids.slice()).toEqual(['a']))
        expect(f.conversation.olderMessages).toBeNull()
        await storedReadSettled()
        expect(read).toHaveBeenCalledTimes(2)
      } finally {
        f.dispose()
      }
    })
  })
})
