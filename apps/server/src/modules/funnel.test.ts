import { describe, expect, it, vi } from 'vitest'
import { scheduleFeedFlush } from '../gateway/feed-serving'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { afterCommit, applyAfterCommit, spanOpen } from '../store/executor/executor'
import { StoreModelLedger as Ledger } from '../test-support/model-ledger'
import { openTestStore } from '../test-support/open-test-store'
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
    serving: serving.port,
    authority: ledger.authority,
  })
  return { store, serving, ledger, funnel }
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
  it('subscribes to nothing: deliveries follow the log, not the funnel', async () => {
    // POD-7843: the in-process change event is gone. A process that must follow saved
    // changes uses the local refresh (`modules/local-refresh`), which hears every process.
    const { ledger, serving } = await makeFunnel()
    const subscribe = vi.spyOn(ledger.authority, 'subscribe')
    new WriteFunnel({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      serving: serving.port,
      authority: ledger.authority,
    })
    expect(subscribe).not.toHaveBeenCalled()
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
