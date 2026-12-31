/**
 * THE PREVIEW FOLD (POD-2293).
 *
 * Every property here is one of the three rules in `./turn-preview.ts`, or the
 * coalescing that makes the plane affordable. The fake clock is not a
 * convenience: the whole point of the accumulator is WHEN it publishes, and a
 * test that measured only what it published would pass on an implementation that
 * sent one frame per token.
 */

import type { MachineId, SessionId, TranscriptItem } from '@podium/model'
import type { TurnPreviewMessage } from '@podium/protocol'
import { isRuntimeFineEvent, type RuntimeEvent } from '@podium/protocol/daemon'
import { beforeEach, describe, expect, it } from 'vitest'
import type { RuntimeEventGate, RuntimeEventGateResult } from './runtime-event-gate'
import { SessionRuntimeGateway } from './runtime-gateway'
import { TurnPreviewAccumulator, type TurnPreviewPorts } from './turn-preview'

const SESSION = 'sess-preview' as SessionId

interface World {
  fold: TurnPreviewAccumulator
  sent: TurnPreviewMessage[]
  tick(ms: number): void
  at(): number
}

function world(extra: Pick<TurnPreviewPorts, 'readCheckpoint'> = {}): World {
  let now = 1_000
  const timers: { at: number; fn: () => void; id: number }[] = []
  let nextTimer = 1
  const sent: TurnPreviewMessage[] = []
  const fold = new TurnPreviewAccumulator({
    publish: (_sessionId, frame) => sent.push(frame),
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextTimer++
      timers.push({ at: now + ms, fn, id })
      return id as unknown as ReturnType<typeof setTimeout>
    },
    clearTimer: (handle) => {
      const index = timers.findIndex((t) => t.id === (handle as unknown as number))
      if (index >= 0) timers.splice(index, 1)
    },
    ...extra,
  })
  return {
    fold,
    sent,
    at: () => now,
    tick(ms) {
      now += ms
      for (const timer of timers.filter((t) => t.at <= now)) {
        timers.splice(timers.indexOf(timer), 1)
        timer.fn()
      }
    },
  }
}

let seq = 0
/** The text each item has had so far, so `delta` carries the offset a driver
 *  would (POD-9051). Reset with `seq`. */
const written = new Map<string, number>()
const envelope = (turnEpoch: number): Omit<RuntimeEvent, 't'> =>
  ({
    at: new Date(1_786_700_000_000 + ++seq).toISOString(),
    provenance: 'live',
    cursor: { segmentId: 'seg', components: { seq } },
    observerGeneration: 1,
    turnEpoch,
  }) as Omit<RuntimeEvent, 't'>

/** The next fragment of an item, at the offset where its text so far ends. */
const delta = (turnEpoch: number, itemId: string, textDelta: string): RuntimeEvent => {
  const key = `${turnEpoch}:${itemId}`
  const offset = written.get(key) ?? 0
  written.set(key, offset + textDelta.length)
  return fragment(turnEpoch, itemId, offset, textDelta)
}

/** A fragment at an explicit offset; `0` is a snapshot of the whole text. */
const fragment = (
  turnEpoch: number,
  itemId: string,
  offset: number,
  textDelta: string,
): RuntimeEvent =>
  ({
    ...envelope(turnEpoch),
    t: 'item',
    item: { kind: 'delta', itemId, offset, textDelta },
  }) as RuntimeEvent

const partial = (turnEpoch: number, item: TranscriptItem): RuntimeEvent =>
  ({ ...envelope(turnEpoch), t: 'item', item: { kind: 'partial', item } }) as RuntimeEvent

const complete = (turnEpoch: number, item: TranscriptItem): RuntimeEvent =>
  ({ ...envelope(turnEpoch), t: 'item', item: { kind: 'complete', item } }) as RuntimeEvent

const turnEnd = (turnEpoch: number, ev: 'completed' | 'failed' = 'completed'): RuntimeEvent =>
  ({
    ...envelope(turnEpoch),
    t: 'turn',
    ev:
      ev === 'completed'
        ? { ev, turnEpoch, verdict: 'done' }
        : { ev, turnEpoch, reason: 'provider-error' },
  }) as RuntimeEvent

/** The turn's start as the gate accepted it: fragments fold only inside one (POD-6280). */
const turnStart = (turnEpoch: number): RuntimeEvent =>
  ({
    ...envelope(turnEpoch),
    t: 'turn',
    ev: { ev: 'started', turnEpoch, origin: 'human' },
  }) as RuntimeEvent

const toolItem = (id: string): TranscriptItem => ({
  id,
  role: 'tool',
  text: '',
  toolName: 'Bash',
  toolInput: 'sleep 120',
  toolUseId: id,
})

describe('turn preview — coalescing', () => {
  beforeEach(() => {
    seq = 0
    written.clear()
  })

  it('publishes the FIRST fragment immediately, then at most one frame per window', () => {
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    w.fold.record(SESSION, delta(1, 'a', 'He'))
    // The leading edge. A reply that took 100 ms to start appearing would read as
    // latency the streaming was supposed to remove.
    expect(w.sent).toHaveLength(1)
    expect(w.sent[0]?.items).toEqual([{ kind: 'text', itemId: 'a', text: 'He' }])

    for (const chunk of ['l', 'l', 'o', ' ', 'w', 'o', 'r', 'l', 'd']) {
      w.fold.record(SESSION, delta(1, 'a', chunk))
    }
    // Nine more fragments inside the window produced no further frames.
    expect(w.sent).toHaveLength(1)

    w.tick(100)
    expect(w.sent).toHaveLength(2)
    // And the trailing frame carries ALL of them — the snapshot is why skipping
    // the intermediate ones costs nothing.
    expect(w.sent[1]?.items).toEqual([{ kind: 'text', itemId: 'a', text: 'Hello world' }])
  })

  it('does not publish a trailing frame when nothing changed inside the window', () => {
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    w.fold.record(SESSION, delta(1, 'a', 'x'))
    expect(w.sent).toHaveLength(1)
    w.tick(1000)
    expect(w.sent).toHaveLength(1)
  })
})

describe('turn preview — the three rules', () => {
  beforeEach(() => {
    seq = 0
    written.clear()
  })

  it('retires a row when the durable item carrying its identity lands', () => {
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    w.fold.record(SESSION, delta(1, 'msg_1', 'pong'))
    expect(w.sent.at(-1)?.items).toHaveLength(1)

    // The item the fragments were building. `streamItemIdOf` reads `id` for an
    // uncursored item, which is the identity the fragments carried.
    w.fold.record(SESSION, complete(1, { id: 'msg_1', role: 'assistant', text: 'pong' }))
    w.tick(100)
    // RULE 1: replaced, not merged and not left beside it. A preview row that
    // survived here is the duplicate reply a user would notice.
    expect(w.sent.at(-1)?.items).toEqual([])
  })

  it('keeps a row the durable item did NOT supersede', () => {
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    w.fold.record(SESSION, delta(1, 'msg_1', 'writing'))
    w.fold.record(SESSION, partial(1, toolItem('cmd_1')))
    w.tick(100)
    expect(w.sent.at(-1)?.items).toHaveLength(2)

    w.fold.record(SESSION, complete(1, { id: 'cmd_1', role: 'tool', text: '', toolName: 'Bash' }))
    w.tick(100)
    expect(w.sent.at(-1)?.items).toEqual([{ kind: 'text', itemId: 'msg_1', text: 'writing' }])
  })

  it('clears the preview the instant the turn fences, without waiting for a window', () => {
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    w.fold.record(SESSION, delta(1, 'a', 'half a rep'))
    const before = w.sent.length
    w.fold.record(SESSION, turnEnd(1))
    // NOT COALESCED. A preview that lingers past its turn shows a session still
    // typing under a reply that is already complete.
    expect(w.sent).toHaveLength(before + 1)
    expect(w.sent.at(-1)).toMatchObject({ done: true, items: [] })
  })

  it('reports a FAILED turn as done too — how it ended is the transcript’s business', () => {
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    w.fold.record(SESSION, delta(1, 'a', 'partial'))
    w.fold.record(SESSION, turnEnd(1, 'failed'))
    expect(w.sent.at(-1)).toMatchObject({ done: true, items: [] })
  })

  /**
   * THE SAME RULE, WITH NOTHING ON SCREEN — the state the test below never
   * reaches (POD-2701, found by this issue's adversarial reviewer).
   *
   * `never reopens a fenced epoch` fences AFTER a delta, so a preview always
   * exists by the time the terminal lands and `fence` has something to clear.
   * The case that was broken is the opposite one: a turn that completed without
   * ever having published a preview left NO state, `fence` returned early
   * treating absence as nothing-to-do, and a late fragment for that finished
   * epoch then built a preview from scratch with `fencedThrough: -1`.
   *
   * WHAT THE VIEWER SEES when it goes wrong: the durable reply is already
   * sitting complete in the transcript, and underneath it the agent appears to
   * start typing again — until the staleness timer eventually clears it. A
   * dropped or delayed first fragment is all it takes, which is exactly the
   * loss the live-only plane is designed to tolerate.
   */
  it('opens nothing for an epoch that finished before any preview existed', () => {
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    // The turn ends having never streamed a fragment — no state, nothing on
    // screen, and nothing for the terminal to clear.
    w.fold.record(SESSION, turnEnd(1))
    const after = w.sent.length
    w.fold.record(SESSION, delta(1, 'a', 'late'))
    w.tick(1000)
    expect(w.sent).toHaveLength(after)
  })

  it('never reopens a fenced epoch', () => {
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    w.fold.record(SESSION, delta(1, 'a', 'first'))
    w.fold.record(SESSION, turnEnd(1))
    const after = w.sent.length
    // RULE 2. A fragment for epoch 1 now is a late arrival whose preview was
    // already replaced by the durable item.
    w.fold.record(SESSION, delta(1, 'a', ' more'))
    w.tick(1000)
    expect(w.sent).toHaveLength(after)
  })

  it('opens nothing for fragments of a turn whose start the gate never accepted', () => {
    const w = world()
    // POD-6280: the gate rejected this stream's coarse events, so nothing could
    // ever clear a preview built from its fragments. None is built.
    w.fold.record(SESSION, delta(2, 'a', 'unadmitted'))
    w.tick(1000)
    expect(w.sent).toEqual([])
  })

  it('retires a Claude text preview by the provider message id its record carries', () => {
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    w.fold.record(SESSION, delta(1, 'msg_api_1', 'the reply'))
    w.tick(200)
    // The session file's record: its own uuid, the API message id as streamId.
    w.fold.record(
      SESSION,
      complete(1, {
        id: 'record-uuid',
        cursor: 'c1',
        role: 'assistant',
        text: 'the reply',
        streamId: 'msg_api_1',
      }),
    )
    w.tick(200)
    expect(w.sent.at(-1)).toMatchObject({ turnEpoch: 1, items: [] })
  })

  it('starts clean on the next epoch rather than carrying rows across', () => {
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    w.fold.record(SESSION, delta(1, 'a', 'old turn'))
    w.fold.record(SESSION, turnEnd(1))
    w.tick(100)
    w.fold.record(SESSION, turnStart(2))
    w.fold.record(SESSION, delta(2, 'b', 'new turn'))
    expect(w.sent.at(-1)).toMatchObject({
      turnEpoch: 2,
      items: [{ kind: 'text', itemId: 'b', text: 'new turn' }],
    })
  })
})

describe('turn preview — text in progress after a break (POD-9051)', () => {
  beforeEach(() => {
    seq = 0
    written.clear()
  })

  const textRows = (w: World) => w.sent.at(-1)?.items

  it('applies a fragment only where it fits: one at the wrong offset changes nothing', () => {
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    w.fold.record(SESSION, fragment(1, 'a', 0, 'Hello'))
    // The fragments for offsets 5 to 9 were lost on a broken link. Appending
    // this one would show "Hellouvwxyz": a reply with its middle missing.
    w.fold.record(SESSION, fragment(1, 'a', 10, 'uvwxyz'))
    w.tick(100)
    expect(textRows(w)).toEqual([{ kind: 'text', itemId: 'a', text: 'Hello' }])
    w.fold.record(SESSION, fragment(1, 'a', 5, ', world'))
    w.tick(100)
    expect(textRows(w)).toEqual([{ kind: 'text', itemId: 'a', text: 'Hello, world' }])
  })

  it('replaces the row with a snapshot, and continues from it', () => {
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    w.fold.record(SESSION, fragment(1, 'a', 0, 'Hel'))
    w.fold.record(SESSION, fragment(1, 'a', 9, 'ld'))
    w.fold.record(SESSION, fragment(1, 'a', 0, 'Hello, wor'))
    w.fold.record(SESSION, fragment(1, 'a', 10, 'ld'))
    w.tick(100)
    expect(textRows(w)).toEqual([{ kind: 'text', itemId: 'a', text: 'Hello, world' }])
  })

  it('parks a snapshot for a turn it has not admitted, and applies it when the turn is', () => {
    const w = world()
    w.fold.record(SESSION, fragment(1, 'a', 0, 'Hello, wor'))
    // The fragment after the snapshot extends what is parked: dropping it would
    // leave the row one fragment short, and every fragment after it would miss.
    w.fold.record(SESSION, fragment(1, 'a', 10, 'ld'))
    w.tick(1000)
    expect(w.sent).toEqual([])
    w.fold.record(SESSION, turnStart(1))
    w.tick(100)
    expect(textRows(w)).toEqual([{ kind: 'text', itemId: 'a', text: 'Hello, world' }])
    w.fold.record(SESSION, fragment(1, 'a', 12, '!'))
    w.tick(100)
    expect(textRows(w)).toEqual([{ kind: 'text', itemId: 'a', text: 'Hello, world!' }])
  })

  it('applies a parked snapshot once the replayed outbox brings the turn start through the gate', async () => {
    const w = world()
    let commit!: () => void
    const committed = new Promise<void>((resolve) => {
      commit = resolve
    })
    const events: Pick<RuntimeEventGate, 'record' | 'ready' | 'recent' | 'replayBoardProjection'> =
      {
        record: async (_sessionId, event): Promise<RuntimeEventGateResult> => {
          if (isRuntimeFineEvent(event)) return { kind: 'fine-live-only' }
          await committed
          return { kind: 'accepted', eventId: event.cursor.components.seq ?? 0 }
        },
        ready: () => true,
        recent: async () => [],
        replayBoardProjection: async () => {},
      }
    const gateway = new SessionRuntimeGateway({ events })
    gateway.onEvent(async (sessionId, event) => {
      await w.fold.record(sessionId, event)
    })
    const machine = 'machine-preview' as MachineId
    // The new link replays the turn's start first; its commit is still running
    // when the driver's resend arrives, and fragments skip the session queue.
    const started = gateway.record(machine, { sessionId: SESSION, event: turnStart(1) })
    await gateway.record(machine, { sessionId: SESSION, event: fragment(1, 'a', 0, 'Hello, wor') })
    await gateway.record(machine, { sessionId: SESSION, event: fragment(1, 'a', 10, 'ld') })
    expect(w.sent).toEqual([])
    commit()
    await started
    expect(textRows(w)).toEqual([{ kind: 'text', itemId: 'a', text: 'Hello, world' }])
  })

  it('after a restart, reads the checkpoint once and shows the whole text of a turn still open', async () => {
    const reads: SessionId[] = []
    const w = world({
      readCheckpoint: async (sessionId) => {
        reads.push(sessionId)
        return { turnEpoch: 3, closedTurnEpoch: 2 }
      },
    })
    // No state at all: this process never saw turn 3 start, and nothing will
    // bring that start through its gate again.
    await w.fold.record(SESSION, fragment(3, 'a', 0, 'Hello, wor'))
    await w.fold.record(SESSION, fragment(3, 'a', 10, 'ld'))
    await w.fold.record(SESSION, fragment(3, 'b', 0, 'second item'))
    w.tick(100)
    expect(textRows(w)).toEqual([
      { kind: 'text', itemId: 'a', text: 'Hello, world' },
      { kind: 'text', itemId: 'b', text: 'second item' },
    ])
    // One read for the session, and nothing else: the fold has no way to
    // write, and the text being written is never stored.
    expect(reads).toEqual([SESSION])
  })

  it('after a restart, shows nothing for a turn the checkpoint says has ended', async () => {
    let reads = 0
    const w = world({
      readCheckpoint: async () => {
        reads += 1
        return { turnEpoch: 3, closedTurnEpoch: 3 }
      },
    })
    await w.fold.record(SESSION, fragment(3, 'a', 0, 'late snapshot'))
    await w.fold.record(SESSION, fragment(3, 'a', 0, 'later snapshot'))
    w.tick(1000)
    expect(w.sent).toEqual([])
    expect(reads).toBe(1)
  })

  it('never shows a finished item again from a snapshot sent after it', () => {
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    w.fold.record(SESSION, delta(1, 'msg_1', 'the whole reply'))
    w.fold.record(SESSION, complete(1, { id: 'msg_1', role: 'assistant', text: 'the whole reply' }))
    w.tick(100)
    expect(textRows(w)).toEqual([])
    // RULE 1 for resends: the reply is on the record, and a row beside it would
    // show it twice.
    w.fold.record(SESSION, fragment(1, 'msg_1', 0, 'the whole reply'))
    w.tick(100)
    expect(textRows(w)).toEqual([])
  })

  it('never applies a parked snapshot of an item that finished before its turn was admitted', () => {
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    w.fold.record(SESSION, turnEnd(1))
    w.fold.record(SESSION, fragment(2, 'msg_2', 0, 'parked'))
    w.fold.record(SESSION, complete(2, { id: 'msg_2', role: 'assistant', text: 'parked' }))
    w.fold.record(SESSION, turnStart(2))
    w.tick(100)
    expect(w.sent.at(-1)?.items ?? []).toEqual([])
  })
})

describe('turn preview — replay and teardown', () => {
  beforeEach(() => {
    seq = 0
    written.clear()
  })

  it('leaves its viewers the current preview, and a done frame once it ends', () => {
    // The terminal keeps the last frame for late subscribers: what it holds is
    // the fold's last publish, so the fold must always publish the clear.
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    expect(w.sent).toEqual([])
    w.fold.record(SESSION, delta(1, 'a', 'mid-turn'))
    expect(w.sent.at(-1)).toMatchObject({
      turnEpoch: 1,
      items: [{ kind: 'text', itemId: 'a', text: 'mid-turn' }],
    })
    w.fold.record(SESSION, turnEnd(1))
    expect(w.sent.at(-1)).toMatchObject({ done: true, items: [] })
  })

  it('forgets a session outright — its epoch numbering may not survive a rebind', () => {
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    w.fold.record(SESSION, delta(1, 'a', 'x'))
    w.fold.forget(SESSION)
    // Its viewers are told: the terminal's retained frame must not outlive it.
    expect(w.sent.at(-1)).toMatchObject({ done: true, items: [] })
    const after = w.sent.length
    // Any timer the fold had must have gone with it: a coalescing flush landing
    // after teardown publishes into a session that is not there.
    w.tick(1000)
    expect(w.sent).toHaveLength(after)
  })
})

describe('turn preview — a daemon that counts its turns again (POD-9567)', () => {
  it('shows the new count’s first turn, though the old count had closed a higher one', () => {
    const w = world()
    const of = (generation: number, event: RuntimeEvent) =>
      ({ ...event, observerGeneration: generation }) as RuntimeEvent
    w.fold.record(SESSION, of(1, turnStart(57)))
    w.fold.record(SESSION, of(1, delta(57, 'a', 'old')))
    w.fold.record(SESSION, of(2, turnStart(1)))
    // What the replaced daemon was writing is gone from the screen.
    expect(w.sent.at(-1)).toMatchObject({ done: true, items: [] })
    w.tick(1000)
    w.fold.record(SESSION, of(2, delta(1, 'b', 'new')))
    expect(w.sent.at(-1)).toMatchObject({ turnEpoch: 1, items: [{ itemId: 'b', text: 'new' }] })
  })
})

describe('turn preview — a thought being written (POD-9068)', () => {
  beforeEach(() => {
    seq = 0
    written.clear()
  })

  const STARTED = '2026-12-18T09:00:01.000Z'
  const thought = (turnEpoch: number, itemId: string, offset: number, textDelta: string) =>
    ({
      ...envelope(turnEpoch),
      t: 'item',
      item: { kind: 'delta', itemId, offset, textDelta, thinking: { startedAt: STARTED } },
    }) as RuntimeEvent
  const rows = (w: World) => w.sent.at(-1)?.items

  it('keeps a thought in a thinking row beside the text, never as text', () => {
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    w.fold.record(SESSION, thought(1, 'rs_1', 0, ''))
    w.tick(100)
    // "Thinking…" shows before the first word.
    expect(rows(w)).toEqual([{ kind: 'thinking', itemId: 'rs_1', text: '', startedAt: STARTED }])
    w.fold.record(SESSION, thought(1, 'rs_1', 0, 'Checking'))
    w.fold.record(SESSION, thought(1, 'rs_1', 8, ' the guard'))
    w.fold.record(SESSION, fragment(1, 'msg_1', 0, 'Fixed'))
    w.tick(100)
    expect(rows(w)).toEqual([
      { kind: 'thinking', itemId: 'rs_1', text: 'Checking the guard', startedAt: STARTED },
      { kind: 'text', itemId: 'msg_1', text: 'Fixed' },
    ])
    expect(w.sent.flatMap((frame) => frame.items ?? [])).not.toContainEqual(
      expect.objectContaining({ kind: 'text', itemId: 'rs_1' }),
    )
  })

  it('drops the thinking row when the finished thought arrives, and keeps the text', () => {
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    w.fold.record(SESSION, thought(1, 'rs_1', 0, 'Checking'))
    w.fold.record(SESSION, fragment(1, 'msg_1', 0, 'Fixed'))
    w.tick(100)
    w.fold.record(
      SESSION,
      complete(1, {
        id: 'rs_1',
        role: 'thinking',
        text: 'Checking',
        ts: STARTED,
        thinking: { visibility: 'summary', endTs: '2026-12-18T09:00:13.000Z' },
      }),
    )
    w.tick(100)
    expect(rows(w)).toEqual([{ kind: 'text', itemId: 'msg_1', text: 'Fixed' }])
    // A resend after the record never brings the thought back.
    w.fold.record(SESSION, thought(1, 'rs_1', 0, 'Checking'))
    w.tick(100)
    expect(rows(w)).toEqual([{ kind: 'text', itemId: 'msg_1', text: 'Fixed' }])
  })

  it('restores the whole thought after a reconnect in the middle of it', () => {
    const w = world()
    w.fold.record(SESSION, turnStart(1))
    w.fold.record(SESSION, thought(1, 'rs_1', 0, 'Check'))
    // The link broke: 'ing the' never came. This fragment does not fit.
    w.fold.record(SESSION, thought(1, 'rs_1', 12, ' guard'))
    w.tick(100)
    expect(rows(w)).toEqual([
      { kind: 'thinking', itemId: 'rs_1', text: 'Check', startedAt: STARTED },
    ])
    // The driver's resend on the new link: the thought so far, whole.
    w.fold.record(SESSION, thought(1, 'rs_1', 0, 'Checking the guard'))
    w.fold.record(SESSION, thought(1, 'rs_1', 18, ' first'))
    w.tick(100)
    expect(rows(w)).toEqual([
      { kind: 'thinking', itemId: 'rs_1', text: 'Checking the guard first', startedAt: STARTED },
    ])
  })

  it('after a restart, shows the whole thought of a turn still open, from its start', async () => {
    const w = world({ readCheckpoint: async () => ({ turnEpoch: 3, closedTurnEpoch: 2 }) })
    await w.fold.record(SESSION, thought(3, 'rs_1', 0, 'Checking the guard'))
    w.tick(100)
    expect(rows(w)).toEqual([
      { kind: 'thinking', itemId: 'rs_1', text: 'Checking the guard', startedAt: STARTED },
    ])
  })

  it('parks a thought for a turn not yet admitted, and keeps it a thought', () => {
    const w = world()
    w.fold.record(SESSION, thought(1, 'rs_1', 0, 'Checking'))
    w.fold.record(SESSION, thought(1, 'rs_1', 8, ' it'))
    w.tick(1000)
    expect(w.sent).toEqual([])
    w.fold.record(SESSION, turnStart(1))
    w.tick(100)
    expect(rows(w)).toEqual([
      { kind: 'thinking', itemId: 'rs_1', text: 'Checking it', startedAt: STARTED },
    ])
  })
})
