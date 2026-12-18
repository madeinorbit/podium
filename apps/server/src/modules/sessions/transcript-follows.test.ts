/**
 * THE FOLLOW LIST (POD-9057): a client app follows a conversation from a rev of the item store.
 * The store read here is a fake whose head and items the test sets, so each ordering is exact;
 * the store's own `follow` statement and the whole path are tested in `transcript-follow.test.ts`.
 */
import {
  asMachineId,
  asSessionId,
  type MachineId,
  type SessionId,
  type TranscriptItem,
} from '@podium/model'
import {
  type ServerMessage,
  TRANSCRIPT_FOLLOW_FRAME_BYTES,
  TRANSCRIPT_FOLLOW_MAX_ITEMS,
  type TurnPreviewMessage,
} from '@podium/protocol'
import type { ControlMessage, RuntimeEvent } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import type { ChatItemPosition, StoredChatItem } from '../../store/chat-items'
import { followedItems, TranscriptFollows } from './transcript-follows'

const SESSION = asSessionId('follow-session')
const MACHINE = asMachineId('follow-machine')

function stored(seq: number, rev = seq, text = `item ${seq}`): StoredChatItem {
  const item: TranscriptItem = { id: `i${seq}`, cursor: `c${seq}`, role: 'assistant', text }
  return { seq, rev, key: item.id, item }
}
const pushed = (seq: number, rev = seq, text = `item ${seq}`): TranscriptItem => ({
  ...stored(seq, rev, text).item,
  seq,
  rev,
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => {
    resolve = yes
  })
  return { promise, resolve }
}

type FollowRead = { head: number; items: readonly StoredChatItem[]; packedAbove: boolean }

function world(options: { fineWatch?: boolean; machine?: MachineId | undefined } = {}) {
  const store: StoredChatItem[] = []
  let packedAbove = false
  const reads: { sessionId: SessionId; rev: number; limit: number }[] = []
  /** A read held open until the test releases it. */
  let hold: ReturnType<typeof deferred<void>> | undefined
  const toMachine: { machineId: MachineId; message: ControlMessage }[] = []
  const follows = new TranscriptFollows({
    items: {
      follow: async (sessionId, rev, limit): Promise<FollowRead> => {
        reads.push({ sessionId, rev, limit })
        // The statement's snapshot is taken when it runs; a held read answers that snapshot.
        const head = store.reduce((max, entry) => Math.max(max, entry.rev), 0)
        const items = store
          .filter((entry) => entry.rev > rev)
          .sort((a, b) => a.rev - b.rev)
          .slice(0, limit)
        const answer = { head, items, packedAbove }
        if (hold) await hold.promise
        return answer
      },
    },
    machineOf: async () => ('machine' in options ? options.machine : MACHINE),
    toMachine: (machineId, message) => toMachine.push({ machineId, message }),
    fineWatch: options.fineWatch ?? true,
  })
  return {
    follows,
    store,
    reads,
    toMachine,
    setPacked(value: boolean) {
      packedAbove = value
    },
    holdReads() {
      hold = deferred<void>()
      return () => {
        const held = hold
        hold = undefined
        held?.resolve()
      }
    },
    /** The gate stores items and publishes them, as one committed slice. */
    commit(...entries: StoredChatItem[]) {
      for (const entry of entries) {
        const at = store.findIndex((held) => held.key === entry.key)
        if (at >= 0) store[at] = entry
        else store.push(entry)
      }
      follows.publish(
        SESSION,
        entries.map((entry) => ({ ...entry.item, seq: entry.seq, rev: entry.rev })),
      )
    },
  }
}

function connection(id = 'conn-1') {
  const sent: ServerMessage[] = []
  return {
    id,
    sent,
    send: (message: ServerMessage) => {
      sent.push(message)
    },
    /** Every item frame's items, in order. */
    items(): TranscriptItem[] {
      return sent.flatMap((message) => (message.type === 'transcriptItems' ? message.items : []))
    },
    kinds(): string[] {
      return sent.map((message) => message.type)
    },
  }
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe('following from a rev', () => {
  it('sends what changed since the rev in rev order, then following at the head, then pushes', async () => {
    const w = world()
    w.store.push(stored(1), stored(2), stored(3, 5, 'item 3 changed'), stored(4))
    const c = connection()
    await w.follows.follow(c, SESSION, 2)
    expect(w.reads).toEqual([
      { sessionId: SESSION, rev: 2, limit: TRANSCRIPT_FOLLOW_MAX_ITEMS + 1 },
    ])
    expect(c.sent).toEqual([
      {
        type: 'transcriptItems',
        sessionId: SESSION,
        items: [pushed(4), pushed(3, 5, 'item 3 changed')],
      },
      { type: 'transcriptFollowing', sessionId: SESSION, rev: 5 },
    ])
    w.commit(stored(6))
    w.commit(stored(1, 7, 'item 1 changed'))
    expect(c.items().slice(-2)).toEqual([pushed(6), pushed(1, 7, 'item 1 changed')])
  })

  it('a follow with nothing new says following at its own rev', async () => {
    const w = world()
    w.store.push(stored(1))
    const c = connection()
    await w.follows.follow(c, SESSION, 9)
    expect(c.sent).toEqual([{ type: 'transcriptFollowing', sessionId: SESSION, rev: 9 }])
  })

  it('an item committed during the catch-up read arrives once, after it (acceptance 6)', async () => {
    const w = world()
    w.store.push(stored(1), stored(2))
    const c = connection()
    const release = w.holdReads()
    const following = w.follows.follow(c, SESSION, 0)
    await tick()
    // Committed while the read runs: 3 after its snapshot, 2 changed after it too.
    w.commit(stored(3))
    w.commit(stored(2, 4, 'item 2 changed'))
    expect(c.sent).toEqual([])
    release()
    await following
    expect(c.kinds()).toEqual(['transcriptItems', 'transcriptFollowing', 'transcriptItems'])
    expect(c.sent[1]).toEqual({ type: 'transcriptFollowing', sessionId: SESSION, rev: 2 })
    expect(c.items()).toEqual([pushed(1), pushed(2), pushed(3), pushed(2, 4, 'item 2 changed')])
  })

  it('a push the read already had is not sent twice', async () => {
    const w = world()
    const c = connection()
    const release = w.holdReads()
    // Stored before the read's snapshot, published while the read runs.
    w.store.push(stored(1))
    const following = w.follows.follow(c, SESSION, 0)
    await tick()
    w.follows.publish(SESSION, [pushed(1)])
    release()
    await following
    expect(c.items()).toEqual([pushed(1)])
  })

  it('more than 500 behind, or packed since the rev, is told to read again (acceptance 5)', async () => {
    const w = world()
    for (let seq = 1; seq <= TRANSCRIPT_FOLLOW_MAX_ITEMS + 1; seq++) w.store.push(stored(seq))
    const far = connection('far')
    await w.follows.follow(far, SESSION, 0)
    expect(far.sent).toEqual([{ type: 'transcriptReread', sessionId: SESSION }])
    // Pushes are dropped until it follows again; then it is caught up from its new rev.
    w.commit(stored(TRANSCRIPT_FOLLOW_MAX_ITEMS + 2))
    expect(far.sent).toHaveLength(1)
    await w.follows.follow(far, SESSION, TRANSCRIPT_FOLLOW_MAX_ITEMS + 1)
    expect(far.sent.slice(1)).toEqual([
      {
        type: 'transcriptItems',
        sessionId: SESSION,
        items: [pushed(TRANSCRIPT_FOLLOW_MAX_ITEMS + 2)],
      },
      { type: 'transcriptFollowing', sessionId: SESSION, rev: TRANSCRIPT_FOLLOW_MAX_ITEMS + 2 },
    ])

    const packed = world()
    packed.store.push(stored(1))
    packed.setPacked(true)
    const behind = connection('behind')
    await packed.follows.follow(behind, SESSION, 0)
    expect(behind.sent).toEqual([{ type: 'transcriptReread', sessionId: SESSION }])
  })

  it('exactly 500 behind is caught up, in frames of at most 1 MiB', async () => {
    const w = world()
    const text = 'x'.repeat(10_000)
    for (let seq = 1; seq <= TRANSCRIPT_FOLLOW_MAX_ITEMS; seq++)
      w.store.push(stored(seq, seq, text))
    const c = connection()
    await w.follows.follow(c, SESSION, 0)
    const frames = c.sent.filter((message) => message.type === 'transcriptItems')
    expect(frames.length).toBeGreaterThan(1)
    for (const frame of frames)
      expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(
        TRANSCRIPT_FOLLOW_FRAME_BYTES,
      )
    expect(c.items().map((item) => item.rev)).toEqual(
      Array.from({ length: TRANSCRIPT_FOLLOW_MAX_ITEMS }, (_, n) => n + 1),
    )
    expect(c.sent.at(-1)).toEqual({
      type: 'transcriptFollowing',
      sessionId: SESSION,
      rev: TRANSCRIPT_FOLLOW_MAX_ITEMS,
    })
  })

  it('an item no frame can carry is told to read again', async () => {
    const w = world()
    w.store.push(stored(1, 1, 'y'.repeat(TRANSCRIPT_FOLLOW_FRAME_BYTES)))
    const c = connection()
    await w.follows.follow(c, SESSION, 0)
    expect(c.sent).toEqual([{ type: 'transcriptReread', sessionId: SESSION }])
  })

  it('a failed read is told to read again', async () => {
    const follows = new TranscriptFollows({
      items: {
        follow: async () => {
          throw new Error('store down')
        },
      },
      machineOf: async () => MACHINE,
      toMachine: () => {},
      fineWatch: false,
    })
    const c = connection()
    await follows.follow(c, SESSION, 3)
    expect(c.sent).toEqual([{ type: 'transcriptReread', sessionId: SESSION }])
  })

  it('following again starts over from the new rev; unfollow stops pushes', async () => {
    const w = world()
    w.store.push(stored(1), stored(2))
    const c = connection()
    await w.follows.follow(c, SESSION, 2)
    await w.follows.follow(c, SESSION, 0)
    expect(c.items()).toEqual([pushed(1), pushed(2)])
    expect(w.follows.followerCount(SESSION)).toBe(1)
    w.follows.unfollow(c.id, SESSION)
    expect(w.follows.followerCount(SESSION)).toBe(0)
    const before = c.sent.length
    w.commit(stored(3))
    expect(c.sent).toHaveLength(before)
  })

  it('a follower that left while its read ran gets nothing', async () => {
    const w = world()
    w.store.push(stored(1))
    const c = connection()
    const release = w.holdReads()
    const following = w.follows.follow(c, SESSION, 0)
    await tick()
    w.follows.unfollow(c.id, SESSION)
    release()
    await following
    expect(c.sent).toEqual([])
  })
})

describe('the fine-detail signal and the preview', () => {
  const frame = (done = false, text = 'writing'): TurnPreviewMessage =>
    ({
      type: 'turnPreview',
      sessionId: SESSION,
      turnEpoch: 1,
      seq: 1,
      items: done ? [] : [{ key: 'k', role: 'assistant', text }],
      ...(done ? { done: true } : {}),
    }) as unknown as TurnPreviewMessage

  it('asks the machine for fine detail once per follower count 0 to 1, and coarse at 0', async () => {
    const w = world()
    const a = connection('a')
    const b = connection('b')
    await w.follows.follow(a, SESSION, 0)
    await w.follows.follow(b, SESSION, 0)
    await tick()
    expect(w.toMachine).toEqual([
      { machineId: MACHINE, message: { type: 'runtimeWatch', sessionId: SESSION, level: 'fine' } },
    ])
    w.follows.unfollow('a', SESSION)
    expect(w.toMachine).toHaveLength(1)
    w.follows.unfollow('b', SESSION)
    expect(w.toMachine.at(-1)).toEqual({
      machineId: MACHINE,
      message: { type: 'runtimeWatch', sessionId: SESSION, level: 'coarse' },
    })
  })

  it('asks again when the session is bound again, and not for a session nobody follows', async () => {
    const w = world()
    w.follows.rebound(SESSION, MACHINE)
    expect(w.toMachine).toEqual([])
    await w.follows.follow(connection(), SESSION, 0)
    await tick()
    w.follows.rebound(SESSION, MACHINE)
    expect(w.toMachine.map((sent) => sent.message)).toEqual([
      { type: 'runtimeWatch', sessionId: SESSION, level: 'fine' },
      { type: 'runtimeWatch', sessionId: SESSION, level: 'fine' },
    ])
  })

  it('sends no watch when the preview plane is off, or the session has no machine', async () => {
    const off = world({ fineWatch: false })
    await off.follows.follow(connection(), SESSION, 0)
    await tick()
    off.follows.rebound(SESSION, MACHINE)
    off.follows.unfollow('conn-1', SESSION)
    expect(off.toMachine).toEqual([])

    const gone = world({ machine: undefined })
    await gone.follows.follow(connection(), SESSION, 0)
    await tick()
    gone.follows.unfollow('conn-1', SESSION)
    expect(gone.toMachine).toEqual([])
  })

  it('a follower joining mid-turn gets the newest preview after following; done clears it', async () => {
    const w = world()
    const first = connection('first')
    await w.follows.follow(first, SESSION, 0)
    w.follows.publishPreview(SESSION, frame(false, 'one'))
    w.follows.publishPreview(SESSION, frame(false, 'two'))
    expect(first.kinds()).toEqual(['transcriptFollowing', 'turnPreview', 'turnPreview'])
    const joiner = connection('joiner')
    await w.follows.follow(joiner, SESSION, 0)
    expect(joiner.sent).toEqual([
      { type: 'transcriptFollowing', sessionId: SESSION, rev: 0 },
      frame(false, 'two'),
    ])
    w.follows.publishPreview(SESSION, frame(true))
    const late = connection('late')
    await w.follows.follow(late, SESSION, 0)
    expect(late.kinds()).toEqual(['transcriptFollowing'])
  })

  it('a preview for a session nobody follows is dropped', async () => {
    const w = world()
    w.follows.publishPreview(SESSION, frame(false))
    const c = connection()
    await w.follows.follow(c, SESSION, 0)
    expect(c.kinds()).toEqual(['transcriptFollowing'])
  })
})

describe('followedItems', () => {
  const event = (id: string, text: string): RuntimeEvent =>
    ({
      t: 'item',
      item: { kind: 'complete', item: { id, role: 'assistant', text } },
    }) as unknown as RuntimeEvent
  const at = (key: string, seq: number, rev: number, change: 'new' | 'changed' | 'same') =>
    [{ key, seq, rev, change }] as ChatItemPosition[]

  it('stamps new and changed items, one per rev with the last body, in rev order', () => {
    const items = followedItems(
      [
        event('b', 'b'),
        event('a', 'a first'),
        event('a', 'a last'),
        event('c', 'c'),
        event('d', 'd again'),
        { t: 'turn' } as unknown as RuntimeEvent,
      ],
      [
        at('b', 2, 9, 'new'),
        at('a', 1, 8, 'changed'),
        at('a', 1, 8, 'changed'),
        at('c', 3, 3, 'same'),
        [{ key: 'd', change: 'refused', reason: 'no-key' }],
        undefined,
      ],
    )
    expect(items).toEqual([
      { id: 'a', role: 'assistant', text: 'a last', seq: 1, rev: 8 },
      { id: 'b', role: 'assistant', text: 'b', seq: 2, rev: 9 },
    ])
  })
})
