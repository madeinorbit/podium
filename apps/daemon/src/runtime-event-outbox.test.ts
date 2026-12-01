/**
 * The runtime-event outbox on the daemon database (POD-7687). The promises are the ones the
 * file store made (POD-4261, POD-7438, POD-5556); the tests that checked a file detail of that
 * store were replaced by tests of the same promise, listed in POD-7687's report. Each
 * `createRuntimeEventOutbox(dir)` below opens a new connection on `<dir>/daemon.db`, so a second
 * call is a reopen, as after a daemon restart.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionId } from '@podium/model'
import { CausalEnvelope, type RuntimeEventMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import { releaseTestReportStores, testReportStore } from './fixtures/report-store'
import {
  createRuntimeEventOutbox as createOutboxOn,
  type DurableRuntimeEvent,
  prepareRuntimeEventDelivery,
  type RuntimeEventOutbox,
} from './runtime-event-outbox'

const roots: string[] = []
afterEach(() => {
  releaseTestReportStores()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const createRuntimeEventOutbox = (dir: string): RuntimeEventOutbox =>
  createOutboxOn(testReportStore(dir))

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'podium-runtime-event-outbox-'))
  roots.push(dir)
  return dir
}

function event(deliveryId: string, seq = 1): DurableRuntimeEvent {
  return {
    type: 'runtimeEvent',
    deliveryId,
    sessionId: 'session-1' as SessionId,
    event: {
      t: 'delivery',
      rowId: `row-${seq}`,
      outcome: 'delivered',
      at: '2026-08-20T00:00:00.000Z',
      provenance: 'bootstrap',
      cursor: { segmentId: 'segment-1', components: { seq } },
      observerGeneration: 1,
      turnEpoch: 1,
    },
  }
}

describe('coarse runtime event outbox', () => {
  it('survives a daemon-store reopen and retires only the acknowledged delivery', () => {
    const dir = makeDir()
    const first = createRuntimeEventOutbox(dir)
    expect(first.pendingCount).toBe(0)
    first.enqueue(event('delivery-1'))
    first.enqueue(event('delivery-1'))
    expect(first.pendingCount).toBe(1)
    first.enqueue(event('delivery-2', 2))
    expect(first.pendingCount).toBe(2)
    first.close()

    const reopened = createRuntimeEventOutbox(dir)
    expect(reopened.pendingCount).toBe(2)
    expect(reopened.acknowledge('other-delivery')).toBe(false)
    expect(reopened.pendingCount).toBe(2)
    expect(reopened.acknowledge('delivery-1')).toBe(true)
    expect(reopened.pendingCount).toBe(1)
    expect(reopened.pending().map((entry) => entry.deliveryId)).toEqual(['delivery-2'])
    expect(reopened.acknowledge('delivery-1')).toBe(false)
    expect(reopened.pendingCount).toBe(1)
    expect(reopened.acknowledge('delivery-2')).toBe(true)
    expect(reopened.pendingCount).toBe(0)
    reopened.close()
    const drained = createRuntimeEventOutbox(dir)
    expect(drained.pendingCount).toBe(0)
    expect(drained.pending()).toEqual([])
    drained.close()
  })

  // THE REGRESSION GUARD FOR POD-4261 is runtime-event-outbox.cost.integration.test.ts: the cost of one
  // enqueue and acknowledge does not depend on the backlog.
  it('keeps a growing backlog in order across a reopen', () => {
    const dir = makeDir()
    const outbox = createRuntimeEventOutbox(dir)
    for (let i = 0; i <= 64; i += 1) outbox.enqueue(event(`delivery-${i}`, i))
    expect(outbox.pending()).toHaveLength(65)
    expect(
      createRuntimeEventOutbox(dir)
        .pending()
        .map((e) => e.deliveryId),
    ).toEqual(Array.from({ length: 65 }, (_, i) => `delivery-${i}`))
  })

  it('leaves nothing behind once the backlog drains', () => {
    const dir = makeDir()
    const outbox = createRuntimeEventOutbox(dir)
    for (let i = 0; i < 8; i += 1) outbox.enqueue(event(`delivery-${i}`, i))
    for (let i = 0; i < 8; i += 1) expect(outbox.acknowledge(`delivery-${i}`)).toBe(true)
    expect(outbox.pendingCount).toBe(0)
    const reopened = createRuntimeEventOutbox(dir)
    expect(reopened.pending()).toEqual([])
    expect(reopened.pendingCount).toBe(0)
  })

  it('refuses a delivery id reused for different content', () => {
    const dir = makeDir()
    const outbox = createRuntimeEventOutbox(dir)
    outbox.enqueue(event('delivery-1', 1))
    expect(() => outbox.enqueue(event('delivery-1', 99))).toThrow(/delivery id collision/)
    outbox.close()
  })

  it('keeps a backlog past the old compaction threshold whole across a reopen', () => {
    const dir = makeDir()
    const outbox = createRuntimeEventOutbox(dir)
    for (let i = 0; i < 600; i += 1) outbox.enqueue(event(`delivery-${i}`, i))
    const reopened = createRuntimeEventOutbox(dir)
    expect(reopened.pendingCount).toBe(600)
    expect(reopened.pending()).toHaveLength(600)
    reopened.close()
    outbox.close()
  })
})

describe('acknowledgement bursts (POD-7438)', () => {
  /**
   * A reconnect replay acknowledges its whole backlog in one burst. Each acknowledgement removes
   * exactly its own event before it returns; a reopen (a daemon restart) sees the rest, in order.
   * That a kill mid-burst loses nothing is runtime-event-ack-crash.integration.bun.test.ts.
   */
  it('removes each acknowledged event at once and keeps the rest in order', () => {
    const dir = makeDir()
    const outbox = createRuntimeEventOutbox(dir)
    for (let i = 0; i < 700; i += 1) outbox.enqueue(event(`delivery-${i}`, i))
    for (let i = 0; i < 600; i += 1) expect(outbox.acknowledge(`delivery-${i}`)).toBe(true)
    expect(outbox.pendingCount).toBe(100)
    const reopened = createRuntimeEventOutbox(dir)
    expect(reopened.pendingCount).toBe(100)
    expect(reopened.pending().map((entry) => entry.deliveryId)).toEqual(
      Array.from({ length: 100 }, (_, i) => `delivery-${600 + i}`),
    )
  })

  it('keeps a stored-only no-write proof through a burst and a reopen', () => {
    const dir = makeDir()
    const outbox = createRuntimeEventOutbox(dir)
    const sessionId = event('unused').sessionId
    for (let i = 0; i < 600; i += 1) outbox.enqueue(event(`delivery-${i}`, i))
    outbox.deliveryJournal(sessionId).store('witness')
    expect(outbox.acknowledge('delivery-599')).toBe(true)
    const reopened = createRuntimeEventOutbox(dir)
    expect(reopened.pendingCount).toBe(599)
    expect(reopened.deliveryJournal(sessionId).read('witness')).toEqual({ typingStarted: false })
  })
})

describe('delivery typing state in the runtime-event journal (POD-5556)', () => {
  const sessionId = event('unused').sessionId

  it('retains a fresh stored row across reopen, including a proven no-write', () => {
    const dir = makeDir()
    const first = createRuntimeEventOutbox(dir)
    first.deliveryJournal(sessionId).store('row-1')
    first.close()
    const after = createRuntimeEventOutbox(dir)
    expect(after.deliveryJournal(sessionId).read('row-1')).toEqual({ typingStarted: false })
    after.deliveryJournal(sessionId).start('row-1')
    after.deliveryJournal(sessionId).clear('row-1')
    after.close()
    const reopened = createRuntimeEventOutbox(dir)
    expect(reopened.deliveryJournal(sessionId).read('row-1')).toEqual({ typingStarted: false })
    reopened.close()
  })

  it('retains a typing fence without an event, and clears a proven no-write across reopen', () => {
    const dir = makeDir()
    const first = createRuntimeEventOutbox(dir)
    expect(first.deliveryJournal(sessionId).read('row-1')).toBeUndefined()
    first.deliveryJournal(sessionId).start('row-1')
    first.close()
    const after = createRuntimeEventOutbox(dir)
    expect(after.pending()).toEqual([])
    expect(after.pendingCount).toBe(0)
    expect(after.deliveryJournal(sessionId).read('row-1')).toEqual({ typingStarted: true })
    expect(after.deliveryJournal('other-session' as SessionId).read('row-1')).toBeUndefined()
    after.deliveryJournal(sessionId).clear('row-1')
    after.close()
    const reopened = createRuntimeEventOutbox(dir)
    expect(reopened.deliveryJournal(sessionId).read('row-1')).toBeUndefined()
    reopened.close()
  })

  it('replays the recorded outcome and prunes the fence after its final acknowledgement', () => {
    const dir = makeDir()
    const first = createRuntimeEventOutbox(dir)
    first.deliveryJournal(sessionId).start('row-1')
    first.enqueue(event('delivered'))
    first.close()
    const after = createRuntimeEventOutbox(dir)
    expect(after.deliveryJournal(sessionId).read('row-1')).toEqual({
      typingStarted: true,
      outcome: { t: 'delivery', rowId: 'row-1', outcome: 'delivered' },
    })
    after.acknowledge('delivered')
    after.close()
    const reopened = createRuntimeEventOutbox(dir)
    expect(reopened.deliveryJournal(sessionId).read('row-1')).toBeUndefined()
    expect(reopened.pending()).toEqual([])
    reopened.close()
  })

  it('retains an outcome before an asynchronous event sink has forwarded it', () => {
    const dir = makeDir()
    const first = createRuntimeEventOutbox(dir)
    first.deliveryJournal(sessionId).start('row-1')
    first.deliveryJournal(sessionId).record({
      t: 'delivery',
      rowId: 'row-1',
      outcome: 'delivered',
      transcriptItem: { id: 'entry' },
    })
    first.close()
    const after = createRuntimeEventOutbox(dir)
    expect(after.pending()).toEqual([])
    expect(after.deliveryJournal(sessionId).read('row-1')?.outcome).toEqual({
      t: 'delivery',
      rowId: 'row-1',
      outcome: 'delivered',
      transcriptItem: { id: 'entry' },
    })
    after.close()
  })

  it.each([
    'typing',
    'no-write',
  ] as const)('keeps a known outcome when replaying a later %s record', (mode) => {
    const dir = makeDir()
    const first = createRuntimeEventOutbox(dir)
    const journal = first.deliveryJournal(sessionId)
    journal.record({ t: 'delivery', rowId: 'row-1', outcome: 'accepted', held: 'durable' })
    journal.start('row-1')
    if (mode === 'no-write') journal.clear('row-1')
    const before = journal.read('row-1')
    first.close()
    const after = createRuntimeEventOutbox(dir)
    expect(after.deliveryJournal(sessionId).read('row-1')).toEqual(before)
    expect(after.deliveryJournal(sessionId).read('row-1')?.outcome).toMatchObject({
      outcome: 'accepted',
      held: 'durable',
    })
    after.close()
  })

  it('keeps the final failed outcome when the event stream reports a contradiction', () => {
    const dir = makeDir()
    const first = createRuntimeEventOutbox(dir)
    first
      .deliveryJournal(sessionId)
      .record({ t: 'delivery', rowId: 'row-1', outcome: 'failed', cause: 'agent-exited' })
    first.enqueue(event('contradiction'))
    first.close()
    const after = createRuntimeEventOutbox(dir)
    expect(after.deliveryJournal(sessionId).read('row-1')?.outcome).toMatchObject({
      outcome: 'failed',
      cause: 'agent-exited',
    })
    after.close()
  })

  it('does not prune a later confirmed outcome on an earlier unconfirmed acknowledgement', () => {
    const dir = makeDir()
    const first = createRuntimeEventOutbox(dir)
    const unconfirmed: DurableRuntimeEvent = {
      ...event('unknown'),
      event: {
        ...event('unknown').event,
        t: 'delivery',
        rowId: 'row-1',
        outcome: 'failed',
        cause: 'unconfirmed',
      },
    }
    first.enqueue(unconfirmed)
    first.deliveryJournal(sessionId).record({
      t: 'delivery',
      rowId: 'row-1',
      outcome: 'delivered',
      transcriptItem: { id: 'entry' },
    })
    first.acknowledge('unknown')
    first.close()
    const after = createRuntimeEventOutbox(dir)
    expect(after.deliveryJournal(sessionId).read('row-1')?.outcome).toMatchObject({
      outcome: 'delivered',
      transcriptItem: { id: 'entry' },
    })
    after.close()
  })

  it.each([
    'accepted-first',
    'final-first',
  ] as const)('prunes settled rows with %s acknowledgements', (order) => {
    const dir = makeDir()
    const outbox = createRuntimeEventOutbox(dir)
    outbox.deliveryJournal(sessionId).start('row-1')
    const accepted: DurableRuntimeEvent = {
      ...event('accepted'),
      event: {
        ...event('accepted').event,
        t: 'delivery',
        rowId: 'row-1',
        outcome: 'accepted',
        held: 'durable',
      },
    }
    outbox.enqueue(accepted)
    outbox.enqueue(event('final'))
    for (const id of order === 'accepted-first' ? ['accepted', 'final'] : ['final', 'accepted'])
      outbox.acknowledge(id)
    outbox.close()
    const reopened = createRuntimeEventOutbox(dir)
    expect(reopened.pending()).toEqual([])
    expect(reopened.deliveryJournal(sessionId).read('row-1')).toBeUndefined()
    reopened.close()
  })

  it('keeps a durable program hold through acknowledgement and many later records', () => {
    const dir = makeDir()
    const first = createRuntimeEventOutbox(dir)
    first.deliveryJournal(sessionId).start('row-1')
    first.enqueue({
      ...event('accepted'),
      event: {
        ...event('accepted').event,
        t: 'delivery',
        rowId: 'row-1',
        outcome: 'accepted',
        held: 'durable',
      },
    })
    first.acknowledge('accepted')
    for (let index = 0; index < 520; index++) {
      first.deliveryJournal(sessionId).start(`waiting-${index}`)
      first.deliveryJournal(sessionId).clear(`waiting-${index}`)
    }
    first.close()
    const after = createRuntimeEventOutbox(dir)
    expect(after.deliveryJournal(sessionId).read('row-1')).toEqual({
      typingStarted: true,
      outcome: { t: 'delivery', rowId: 'row-1', outcome: 'accepted', held: 'durable' },
    })
    expect(after.pending()).toEqual([])
    after.close()
  })
})

describe('runtime event delivery preparation', () => {
  it.each(['state', 'workspace'] as const)('sends live %s without storing anything', (kind) => {
    const dir = makeDir()
    const outbox = createRuntimeEventOutbox(dir)
    const { deliveryId: _id, ...base } = event('unused')
    const body =
      kind === 'state'
        ? { t: 'state' as const, change: { kind: 'activity' } }
        : { t: 'workspace' as const, ev: { ev: 'cwd-changed' as const, cwd: '/repo' } }
    const message: RuntimeEventMessage = {
      ...base,
      event: { ...CausalEnvelope.parse(base.event), ...body, provenance: 'live' },
    }
    expect(prepareRuntimeEventDelivery(outbox, message)).toBe(message)
    expect(message.deliveryId).toBeUndefined()
    expect(outbox.pending()).toEqual([])
    expect(outbox.pendingCount).toBe(0)
    expect(createRuntimeEventOutbox(dir).pending()).toEqual([])
    outbox.close()
  })

  it('retains bootstrap state synchronously before the transport exists', () => {
    const dir = makeDir()
    const outbox = createRuntimeEventOutbox(dir)
    const { deliveryId: _id, ...base } = event('unused')
    const message: RuntimeEventMessage = {
      ...base,
      event: {
        ...CausalEnvelope.parse(base.event),
        t: 'state',
        change: { kind: 'activity' },
        observerGeneration: 2,
      },
    }
    const prepared = prepareRuntimeEventDelivery(outbox, message)
    expect(prepared.deliveryId).toEqual(expect.any(String))
    // Reopen before close/ack: the call returning, not a timer, is the crash boundary.
    const reopened = createRuntimeEventOutbox(dir)
    expect(reopened.pending()).toEqual([prepared])
    reopened.close()
    outbox.close()
  })

  it('keeps the delivery id and retention of a previously retained live observation', () => {
    const outbox = createRuntimeEventOutbox(makeDir())
    const old: DurableRuntimeEvent = {
      ...event('old-state'),
      event: {
        ...CausalEnvelope.parse(event('old-state').event),
        t: 'state',
        change: { kind: 'activity' },
        provenance: 'live',
      },
    }
    expect(prepareRuntimeEventDelivery(outbox, old)).toEqual(old)
    expect(outbox.pending()).toEqual([old])
    outbox.close()
  })
})

describe('the value kind: only the newest value waits (POD-7687, ADR 15 D6)', () => {
  const state = (seq: number): RuntimeEventMessage => {
    const { deliveryId: _id, ...base } = event('unused', seq)
    return {
      ...base,
      event: { ...CausalEnvelope.parse(base.event), t: 'state', change: { kind: 'activity' } },
    }
  }
  const ids = (outbox: RuntimeEventOutbox): string[] =>
    outbox.pending().map((entry) => entry.deliveryId)

  it('replaces a waiting value with the same key, durably', () => {
    const dir = makeDir()
    const outbox = createRuntimeEventOutbox(dir)
    const first = outbox.enqueueValue('agent-state:session-1', state(1))
    const second = outbox.enqueueValue('agent-state:session-1', state(2))
    expect(second.deliveryId).not.toBe(first.deliveryId)
    expect(outbox.pending()).toEqual([second])
    expect(outbox.pendingCount).toBe(1)
    expect(createRuntimeEventOutbox(dir).pending()).toEqual([second])
  })

  it('puts the replacing value at the end of the order', () => {
    const outbox = createRuntimeEventOutbox(makeDir())
    const before = outbox.enqueueValue('agent-state:session-1', state(1))
    outbox.enqueue(event('event-a', 2))
    const after = outbox.enqueueValue('agent-state:session-1', state(3))
    expect(ids(outbox)).toEqual(['event-a', after.deliveryId])
    expect(ids(outbox)).not.toContain(before.deliveryId)
  })

  it('answers a late confirmation of the replaced id with false, as an unknown id', () => {
    const outbox = createRuntimeEventOutbox(makeDir())
    const replaced = outbox.enqueueValue('agent-state:session-1', state(1))
    const newest = outbox.enqueueValue('agent-state:session-1', state(2))
    expect(outbox.acknowledge(replaced.deliveryId)).toBe(false)
    expect(outbox.acknowledge('never-enqueued')).toBe(false)
    expect(outbox.pending()).toEqual([newest])
    expect(outbox.acknowledge(newest.deliveryId)).toBe(true)
    expect(outbox.pendingCount).toBe(0)
    // Confirmed: the next value with that key simply waits.
    const next = outbox.enqueueValue('agent-state:session-1', state(3))
    expect(outbox.pending()).toEqual([next])
  })

  it('keeps values and events in one send order, across keys and a reopen', () => {
    const dir = makeDir()
    const outbox = createRuntimeEventOutbox(dir)
    outbox.enqueue(event('event-a', 1))
    const one = outbox.enqueueValue('agent-state:session-1', state(2))
    outbox.enqueue(event('event-b', 3))
    const two = outbox.enqueueValue('agent-state:session-2', state(4))
    const order = ['event-a', one.deliveryId, 'event-b', two.deliveryId]
    expect(ids(outbox)).toEqual(order)
    expect(outbox.pendingCount).toBe(4)
    expect(ids(createRuntimeEventOutbox(dir))).toEqual(order)
  })

  it('keeps an explicit new delivery id, and refuses to reuse the replaced one', () => {
    const outbox = createRuntimeEventOutbox(makeDir())
    const first = outbox.enqueueValue('k', { ...state(1), deliveryId: 'value-1' })
    expect(first.deliveryId).toBe('value-1')
    expect(() => outbox.enqueueValue('k', { ...state(2), deliveryId: 'value-1' })).toThrow(
      /needs a new delivery id/,
    )
    expect(outbox.pending()).toEqual([first])
  })
})
