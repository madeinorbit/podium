import type { MetadataChange } from '@podium/protocol'
import type { AuthorityPort, ScopedChange, ScopedDelivery } from '@podium/sync'
import { describe, expect, it, vi } from 'vitest'
import { scheduleFeedFlush } from '../gateway/feed-serving'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { afterCommit, applyAfterCommit, spanOpen } from '../store/executor/executor'
import { StoreModelLedger as Ledger } from '../test-support/model-ledger'
import { openTestStore } from '../test-support/open-test-store'
import { EventBus } from './bus'
import { WriteFunnel } from './funnel'

/** A serving edge that records the flushes it was asked for. */
function recordingServing() {
  const calls: string[] = []
  return {
    calls,
    port: {
      flushPending: () => {
        calls.push('flush')
      },
      logTail: () => ({
        settled: async () => {
          calls.push('tail')
        },
      }),
    },
  }
}

async function makeFunnel() {
  const store = await openTestStore(':memory:')
  const bus = new EventBus()
  const serving = recordingServing()
  const ledger = new Ledger(store, {
    repo: store.sync,
    now: () => 1_000,
    transact: async (fn) => await store.transact(fn),
    postCommit: afterCommit,
    applyCommit: { spanOpen, onCommit: applyAfterCommit },
  })
  // THE SAME Authority the Ledger wraps — the wiring production uses (POD-305).
  const funnel = new WriteFunnel({
    workspaceId: SELF_HOSTED_WORKSPACE_ID,
    bus,
    serving: serving.port,
    authority: ledger.authority,
  })
  return { store, bus, serving, ledger, funnel }
}

/**
 * A fake Authority exposing only the subscribe bridge (pipe-focused tests).
 *
 * `emit` takes WIRE rows and converts, so these tests keep stating their
 * fixtures in the shape the pipe delivers to clients — which is what they are
 * about — while the funnel still receives the kernel shape it will see in
 * production. Restating every fixture in kernel vocabulary would have changed
 * what these tests are asserting as a side effect of a refactor.
 */
function fakeAuthority() {
  const listeners = new Set<(delivery: ScopedDelivery) => void>()
  const authority = {
    // Two parameters since POD-1077: the feed is per principal, and the funnel's
    // subscription names the change-log observer. This fake ignores WHICH principal
    // on purpose — these cases are about the ordered pipe, and the scoping
    // properties belong to `packages/sync/src/authority/authority.scoped.test.ts`
    // rather than being half-asserted here against a fake that decides nothing.
    subscribe: (_principal: unknown, fn: (delivery: ScopedDelivery) => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    changesSince: () => null,
    cursor: () => 0,
  } as unknown as AuthorityPort
  const toKernel = (c: MetadataChange): ScopedChange =>
    ({
      seq: c.seq,
      entity: c.entity,
      entityId: c.id,
      op: c.op,
      value: (c as { value?: unknown }).value,
    }) as ScopedChange
  const deliver = (delivery: ScopedDelivery) => {
    for (const fn of listeners) fn(delivery)
  }
  return {
    authority,
    /** Kernel rows verbatim — for the ops the v1 wire vocabulary cannot spell. */
    emitKernel: (changes: ScopedChange[]) =>
      deliver({
        kind: 'batch',
        throughSeq: changes[changes.length - 1]?.seq ?? 0,
        changes,
      }),
    emitRescope: (throughSeq: number, reason: string) =>
      deliver({ kind: 'rescope', throughSeq, reason }),
    emit: (changes: MetadataChange[]) => {
      const kernel = changes.map(toKernel)
      // The delivery carries the evaluated range beside the rows (D13), so this
      // fake cannot hand the funnel a filtered list with no certified range —
      // the shape the production type forbids is unavailable to the fake too.
      const delivery: ScopedDelivery = {
        kind: 'batch',
        throughSeq: kernel[kernel.length - 1]?.seq ?? 0,
        changes: kernel,
      }
      deliver(delivery)
    },
  }
}

describe('WriteFunnel.run ordering', () => {
  it('runs authorize → write and returns the write result', async () => {
    const { funnel } = await makeFunnel()
    const order: string[] = []
    const result = await funnel.run({
      authorize: async () => void order.push('authorize'),
      write: async () => {
        order.push('write')
        return 42
      },
    })
    expect(result).toBe(42)
    expect(order).toEqual(['authorize', 'write'])
  })

  it('authorize rejecting stops the write', async () => {
    const { funnel } = await makeFunnel()
    const write = vi.fn()
    await expect(
      funnel.run({
        authorize: () => {
          throw new Error('forbidden')
        },
        write,
      }),
    ).rejects.toThrow('forbidden')
    expect(write).not.toHaveBeenCalled()
  })
})

describe('the funnel delivers nothing to devices; the log tail does (POD-7288)', () => {
  it('subscribes the bus observer only, never a device principal', () => {
    const fake = fakeAuthority()
    const subscribe = vi.spyOn(fake.authority, 'subscribe')
    new WriteFunnel({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      bus: new EventBus(),
      serving: recordingServing().port,
      authority: fake.authority,
    })
    expect(subscribe.mock.calls.map(([principal]) => principal)).toEqual([
      expect.objectContaining({ kind: 'system', job: 'change-log-observer' }),
    ])
  })

  it('exposes no way to publish a message beside the feed', async () => {
    const { funnel } = await makeFunnel()
    expect(funnel).not.toHaveProperty('publishComputed')
    expect(funnel).not.toHaveProperty('fanOutSnapshot')
    expect(funnel).not.toHaveProperty('queue')
    expect(await funnel.cursor()).toBe(0)
  })

  it('flushDeltas waits for the log tail, then flushes the serving edge', async () => {
    const { funnel, serving } = await makeFunnel()
    await funnel.flushDeltas()
    expect(serving.calls).toEqual(['tail', 'flush'])
  })

  it('bridges Authority appends onto the bus', () => {
    const bus = new EventBus()
    const fake = fakeAuthority()
    const appended = vi.fn()
    bus.on('oplog.appended', appended)
    new WriteFunnel({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      bus,
      serving: recordingServing().port,
      authority: fake.authority,
    })
    const changes = [
      { seq: 1, entity: 'issueProjection', id: 'iss_1', op: 'remove' },
    ] as MetadataChange[]
    fake.emit(changes)
    expect(appended).toHaveBeenCalledWith({ changes })
  })

  it('an evict appends NO bus row — a visibility move is not an entity transition', () => {
    // The bus event drives message-delivery eligibility, which asks "did this
    // entity change?". An evict answers no: the entity is unchanged and one
    // principal's view of it moved. Feeding it through as a remove would be the
    // ADR 2 Am1 D14.5 error in a second place.
    const bus = new EventBus()
    const fake = fakeAuthority()
    const appended = vi.fn()
    bus.on('oplog.appended', appended)
    new WriteFunnel({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      bus,
      serving: recordingServing().port,
      authority: fake.authority,
    })
    fake.emitKernel([{ seq: 1, entity: 'session', entityId: 's1', op: 'evict' }] as ScopedChange[])
    expect(appended).not.toHaveBeenCalled()
  })

  it('a rescope reaches no bus listener and does not throw', () => {
    const bus = new EventBus()
    const fake = fakeAuthority()
    const appended = vi.fn()
    bus.on('oplog.appended', appended)
    new WriteFunnel({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      bus,
      serving: recordingServing().port,
      authority: fake.authority,
    })
    fake.emitRescope(2, 'rights-changed')
    expect(appended).not.toHaveBeenCalled()
  })
})

/** The serving edge's coalesced publication schedule (`FeedServing.queue`). */
describe('scheduleFeedFlush', () => {
  it('holds a flush until scheduler idle, one turn later', async () => {
    vi.useFakeTimers()
    try {
      const listeners = new Set<() => void>()
      const flush = vi.fn()
      scheduleFeedFlush(flush, (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      })
      await vi.advanceTimersByTimeAsync(1)
      expect(flush).not.toHaveBeenCalled()
      for (const listener of listeners) listener()
      await vi.advanceTimersByTimeAsync(0)
      expect(flush).toHaveBeenCalledOnce()
      expect(listeners.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('flushes within the deadline when the scheduler never becomes idle', async () => {
    vi.useFakeTimers()
    try {
      const unsubscribe = vi.fn()
      const flush = vi.fn()
      scheduleFeedFlush(flush, () => unsubscribe)
      await vi.advanceTimersByTimeAsync(49)
      expect(flush).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(flush).toHaveBeenCalledOnce()
      expect(unsubscribe).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels the idle subscription and deadline after an explicit flush', async () => {
    vi.useFakeTimers()
    try {
      const unsubscribe = vi.fn()
      const flush = vi.fn()
      const cancel = scheduleFeedFlush(flush, () => unsubscribe)
      cancel()
      await vi.advanceTimersByTimeAsync(100)
      expect(flush).not.toHaveBeenCalled()
      expect(unsubscribe).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })
})
