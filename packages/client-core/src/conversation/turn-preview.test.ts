// The hand-over from streamed text to the finished item (POD-9049): whatever
// order the preview frames and the finished item arrive in, the text is drawn
// exactly once, counted over the preview and the window together.

import { streamItemIdOf } from '@podium/harness/browser'
import { asSessionId, type TranscriptItem } from '@podium/model'
import type { TurnPreviewItem, TurnPreviewMessage } from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SocketHub } from '../socket-transport/socket-hub'
import type { TranscriptFollowEvent } from '../transcript/contracts'
import { thinkingElapsedMs, thinkingTimeLabel } from '../values/chat'
import { DraftStore } from './draft-store'
import {
  Conversation,
  type ConversationOptions,
  TURN_PREVIEW_DONE_HOLD_MS,
  TURN_PREVIEW_HOLD_MS,
} from './model'
import { buildTurnPreviewMembers, type TurnPreview } from './turn-preview'

vi.mock('@podium/harness/browser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@podium/harness/browser')>()
  return { ...actual, streamItemIdOf: vi.fn(actual.streamItemIdOf) }
})

const sid = asSessionId('session')

function fixture() {
  const handlers = new Map<string, Set<(...args: any[]) => void>>()
  const hub = {
    on(kind: string, listener: (...args: any[]) => void) {
      const listeners = handlers.get(kind) ?? new Set()
      listeners.add(listener)
      handlers.set(kind, listeners)
      return () => listeners.delete(listener)
    },
  } as Pick<SocketHub, 'on'>
  const links = new Set<(connected: boolean) => void>()
  let intake: ((event: TranscriptFollowEvent) => void) | undefined
  const drafts = new DraftStore({
    storage: { get: () => null, set: vi.fn() },
    hub: { ...hub, sendDraftEdit: vi.fn() },
  })
  const source = {
    read: async () => ({ items: [] as TranscriptItem[], hasMore: false }),
    follow: (_id: unknown, _fromRev: unknown, listener: typeof intake) => {
      intake = listener
      return {
        refollow() {},
        close() {
          intake = undefined
        },
      }
    },
  } as unknown as ConversationOptions['transcript']['source']
  const conversation = new Conversation({
    sessionId: sid,
    drafts,
    hub,
    // The whole window stays: a long chat is the point of one test.
    transcript: { source, retainHistory: () => true },
    sends: { createDeliveryId: () => 'delivery', deliver: async () => ({ state: 'sent' }) },
    connection: {
      connected: () => true,
      subscribe: (listener) => {
        links.add(listener)
        return () => links.delete(listener)
      },
    },
    // Frames and items apply as they arrive, in arrival order.
    scheduler: { visible: () => false, tasks: { schedule: (cb) => cb(), dispose: () => {} } },
  })
  return {
    conversation,
    frame: (frame: TurnPreviewMessage) => {
      for (const listener of handlers.get('turnPreview') ?? []) listener(sid, frame)
    },
    items: (items: TranscriptItem[], reset = false) =>
      reset
        ? conversation.transcript.merge(items, { reset: true })
        : intake?.({ kind: 'items', items }),
    linkDown: () => {
      for (const listener of links) listener(false)
    },
    /** Rows with this identity in the preview plus items with it in the window. */
    drawn: (identity: string) =>
      (conversation.preview?.items.filter((row) => row.itemId === identity).length ?? 0) +
      conversation.transcript.items.filter((item) => streamItemIdOf(item) === identity).length,
    dispose: () => {
      conversation.dispose()
      drafts.dispose()
    },
  }
}

const frame = (
  turnEpoch: number,
  seq: number,
  items: TurnPreviewItem[],
  done?: true,
): TurnPreviewMessage => ({
  type: 'turnPreview',
  sessionId: sid,
  turnEpoch,
  seq,
  items,
  ...(done ? { done } : {}),
})

interface Case {
  name: string
  identity: string
  row: TurnPreviewItem
  finished: TranscriptItem
}

const cases: Case[] = [
  {
    // Claude names the stream by the API message id; the item's own id differs.
    name: 'text',
    identity: 'msg-1',
    row: { kind: 'text', itemId: 'msg-1', text: 'The answer is' },
    finished: { id: 'uuid-1', streamId: 'msg-1', role: 'assistant', text: 'The answer is 42.' },
  },
  {
    name: 'running tool',
    identity: 'tool-1',
    row: {
      kind: 'running',
      itemId: 'tool-1',
      item: { id: 'tool-1', role: 'tool', text: '', toolName: 'Bash', toolInput: 'ls' },
    },
    finished: {
      id: 'tool-1',
      role: 'tool',
      text: '',
      toolName: 'Bash',
      toolInput: 'ls',
      toolResult: 'README.md',
    },
  },
  {
    // A thought being written (POD-9068): Claude streams it under the API
    // message id, and the record's `streamId` carries that name.
    name: 'thinking',
    identity: 'msg-1:thinking',
    row: {
      kind: 'thinking',
      itemId: 'msg-1:thinking',
      text: 'Checking the guard',
      startedAt: '2026-12-18T09:00:01.000Z',
    },
    finished: {
      id: 'uuid-1:thinking:0',
      streamId: 'msg-1:thinking',
      role: 'thinking',
      text: 'Checking the guard first.',
      ts: '2026-12-18T09:00:01.000Z',
      thinking: { visibility: 'summary', endTs: '2026-12-18T09:00:13.000Z' },
    },
  },
]

const other: TurnPreviewItem = { kind: 'text', itemId: 'other', text: 'Next' }

afterEach(() => vi.useRealTimers())

describe.each(cases)('the hand-over of a $name row', ({ identity, row, finished }) => {
  /** Runs the steps and checks after each one that the row is drawn once. */
  async function once(steps: ((f: ReturnType<typeof fixture>) => void)[]) {
    vi.useFakeTimers()
    const f = fixture()
    try {
      await f.conversation.start()
      for (const [at, step] of steps.entries()) {
        step(f)
        expect(f.drawn(identity), `after step ${at + 1}`).toBe(1)
      }
    } finally {
      f.dispose()
    }
  }

  it('finished item, then a frame without the row', () =>
    once([
      (f) => f.frame(frame(1, 1, [row])),
      (f) => f.items([finished]),
      (f) => f.frame(frame(1, 2, [])),
    ]))

  it('finished item, then a late frame still carrying the row', () =>
    once([
      (f) => f.frame(frame(1, 1, [row])),
      (f) => f.items([finished]),
      (f) => f.frame(frame(1, 2, [row, other])),
      (f) => {
        expect(f.conversation.preview?.items).toEqual([other])
      },
    ]))

  it('a frame without the row, then the item 150 ms later', () =>
    once([
      (f) => f.frame(frame(1, 1, [row])),
      (f) => f.frame(frame(1, 2, [])),
      () => vi.advanceTimersByTime(150),
      (f) => f.items([finished]),
      (f) => expect(f.conversation.preview).toBeNull(),
    ]))

  it('a window rebuild that sends the item again', () =>
    once([
      (f) => f.frame(frame(1, 1, [row])),
      (f) => f.items([finished]),
      (f) => f.items([finished], true),
      (f) => f.frame(frame(1, 2, [row])),
      (f) => expect(f.conversation.preview).toBeNull(),
    ]))

  it('done before the item', () =>
    once([
      (f) => f.frame(frame(1, 1, [row])),
      (f) => f.frame(frame(1, 2, [], true)),
      (f) => expect(f.conversation.preview?.working).toBe(false),
      () => vi.advanceTimersByTime(TURN_PREVIEW_DONE_HOLD_MS - 1),
      (f) => f.items([finished]),
      () => vi.advanceTimersByTime(TURN_PREVIEW_HOLD_MS),
    ]))

  describe('a held row ends', () => {
    async function held(
      how: 'left' | 'done',
      end: (f: ReturnType<typeof fixture>) => void,
      check: (f: ReturnType<typeof fixture>) => void = () => {},
    ) {
      vi.useFakeTimers()
      const f = fixture()
      try {
        await f.conversation.start()
        f.frame(frame(1, 1, [row]))
        f.frame(how === 'done' ? frame(1, 2, [], true) : frame(1, 2, [other]))
        expect(f.conversation.preview?.items[0]).toBe(row)
        expect(f.conversation.preview?.working).toBe(how === 'left')
        end(f)
        expect(
          f.conversation.preview?.items.some((item) => item.itemId === identity) ?? false,
        ).toBe(false)
        check(f)
      } finally {
        f.dispose()
      }
    }

    it('when its item arrives', () =>
      held(
        'left',
        (f) => f.items([finished]),
        (f) => expect(f.drawn(identity)).toBe(1),
      ))

    it('when a newer turn sends a frame', () =>
      held(
        'done',
        (f) => f.frame(frame(2, 1, [other])),
        (f) => expect(f.conversation.preview).toMatchObject({ turnEpoch: 2, items: [other] }),
      ))

    it('when the link drops', () =>
      held(
        'left',
        (f) => f.linkDown(),
        (f) => expect(f.conversation.preview).toBeNull(),
      ))

    it('20 s after it was held', () =>
      held(
        'left',
        (f) => {
          vi.advanceTimersByTime(TURN_PREVIEW_HOLD_MS / 2)
          f.frame(frame(1, 3, [other]))
          vi.advanceTimersByTime(TURN_PREVIEW_HOLD_MS / 2 - 1)
          expect(f.conversation.preview?.items).toEqual([row, other])
          vi.advanceTimersByTime(1)
        },
        (f) => expect(f.conversation.preview?.items).toEqual([other]),
      ))

    it('3 s after the turn is done', () =>
      held(
        'done',
        (f) => {
          vi.advanceTimersByTime(TURN_PREVIEW_DONE_HOLD_MS - 1)
          expect(f.conversation.preview?.items).toEqual([row])
          vi.advanceTimersByTime(1)
        },
        (f) => expect(f.conversation.preview).toBeNull(),
      ))
  })
})

describe('the cost of a frame', () => {
  it('computes no identity for the window items of a long chat', async () => {
    const f = fixture()
    try {
      await f.conversation.start()
      f.items(
        Array.from({ length: 2_000 }, (_, at) => ({
          id: `item-${at}`,
          role: 'assistant' as const,
          text: `${at}`,
        })),
      )
      expect(f.conversation.transcript.items).toHaveLength(2_000)
      const identity = vi.mocked(streamItemIdOf)
      identity.mockClear()
      f.frame(frame(1, 1, [cases[0]!.row, other]))
      f.frame(frame(1, 2, [other]))
      f.frame(frame(1, 3, [{ ...other, text: 'Next words' }]))
      expect(identity).not.toHaveBeenCalled()
      f.items([cases[0]!.finished])
      // Only the arriving item is read.
      expect(identity.mock.calls.map(([item]) => item.id)).toEqual(['uuid-1'])
      expect(f.conversation.preview?.items).toEqual([{ ...other, text: 'Next words' }])
    } finally {
      f.dispose()
    }
  })
})

describe('a thought being written, as a chat member (POD-9068)', () => {
  const row: TurnPreviewItem = {
    kind: 'thinking',
    itemId: 'rs_1',
    text: 'Checking',
    startedAt: '2026-12-18T09:00:01.000Z',
  }

  it('is a running thought from its start, never answer text', () => {
    const preview: TurnPreview = {
      turnEpoch: 1,
      items: [row, { kind: 'text', itemId: 'msg_1', text: 'Fixed' }],
      working: true,
    }
    const members = buildTurnPreviewMembers(preview)
    expect(
      members.map((member) => [member.key, member.block.item.role, member.block.running]),
    ).toEqual([
      ['rs_1', 'thinking', true],
      ['msg_1', 'assistant', undefined],
    ])
    expect(members[0]?.block.item).toMatchObject({
      id: 'rs_1',
      ts: '2026-12-18T09:00:01.000Z',
      text: 'Checking',
    })
  })

  it('counts its time from when the thought began, on the shared clock', () => {
    const item = { id: 'rs_1', role: 'thinking' as const, text: '', ts: row.startedAt }
    const opened = Date.parse(row.startedAt) + 7_400
    expect(thinkingElapsedMs(item, opened)).toBe(7_400)
    expect(thinkingTimeLabel(item, opened)).toBe(thinkingTimeLabel(item, opened + 500))
    expect(thinkingTimeLabel(item, opened + 1_000)).not.toBe(thinkingTimeLabel(item, opened))
  })
})
