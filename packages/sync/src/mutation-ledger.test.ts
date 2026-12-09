/**
 * The framework idempotency implementation (POD-382). These cases were
 * characterized against `SessionsService.withMutation` BEFORE the relocation and
 * assert the same semantics after it — the relocation's whole claim is that
 * nothing about the behaviour moved with the code.
 *
 * The store double is deliberately a real map rather than a mock: every case here
 * turns on what was DURABLY RECORDED, and a mock that only counts calls would pass
 * while recording `'{}'` for an async body — the one bug in this file's history.
 */

import { asMutationId, type MutationId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import {
  type AppliedMutationStore,
  MutationLedger,
  type MutationUnitOfWork,
  RECEIPT_RESULT_INLINE_MAX,
  type ReceiptCompaction,
} from './mutation-ledger'

/** A unit with no transaction: the body runs as it is. Ordering tests use a real one. */
const direct: MutationUnitOfWork = async (fn) => await fn()

function fakeStore(): AppliedMutationStore & {
  rows: Map<string, { proc: string; result: string }>
} {
  const rows = new Map<string, { proc: string; result: string }>()
  return {
    rows,
    getAppliedMutation: (id) => rows.get(id)?.result,
    recordAppliedMutation: (id, proc, result) => {
      // INSERT OR IGNORE, like the real repository: the first write wins.
      if (!rows.has(id)) rows.set(id, { proc, result })
    },
  }
}

function ledger(): { led: MutationLedger; store: ReturnType<typeof fakeStore> } {
  const store = fakeStore()
  return { led: new MutationLedger(store, () => 1_000, direct), store }
}

describe('MutationLedger', () => {
  it('runs the body once per id; a duplicate delivery returns the recorded result', async () => {
    const { led, store } = ledger()
    let runs = 0

    const first = await led.apply(asMutationId('m-1'), 'sessions.rename', () => {
      runs += 1
      return { ok: true, ids: ['a', 'b'] }
    })
    const replay = await led.apply(asMutationId('m-1'), 'sessions.rename', () => {
      runs += 1
      return { ok: true, ids: ['DIFFERENT'] }
    })

    expect(runs).toBe(1)
    expect(first.outcome).toBe('applied')
    expect(replay.outcome).toBe('replayed')
    // Deep-equal, not identical: the replay comes back through JSON.
    expect(replay.value).toEqual(first.value)
    expect(store.rows.get(asMutationId('m-1'))?.proc).toBe('sessions.rename')
  })

  it('is keyed on the mutationId ALONE — the same id under a different proc still dedupes', async () => {
    // The counterfactual that matters: if the key were (mutationId, proc), a
    // queued write arriving on two transports under two proc spellings would apply
    // TWICE. The second call names a different proc and must still be refused.
    const { led } = ledger()
    let runs = 0
    await led.once(asMutationId('m-same'), 'sessions.sendText', () => {
      runs += 1
      return 'first'
    })
    const second = await led.once(asMutationId('m-same'), 'sessions.resumeAndSend', () => {
      runs += 1
      return 'second'
    })
    expect(runs).toBe(1)
    expect(second).toBe('first')
  })

  it('a DIFFERENT id re-applies the same input', async () => {
    const { led } = ledger()
    let runs = 0
    const run = async (id: MutationId) =>
      led.once(id, 'sessions.rename', () => {
        runs += 1
        return id
      })
    expect(await run(asMutationId('m-a'))).toBe(asMutationId('m-a'))
    expect(await run(asMutationId('m-b'))).toBe(asMutationId('m-b'))
    expect(runs).toBe(2)
  })

  it('no mutationId means NO dedup and NOTHING recorded', async () => {
    const { led, store } = ledger()
    let runs = 0
    const run = async () =>
      await led.apply(undefined, 'sessions.rename', () => {
        runs += 1
        return 1
      })
    expect((await run()).outcome).toBe('applied')
    expect((await run()).outcome).toBe('applied')
    expect(runs).toBe(2)
    expect(store.rows.size).toBe(0)
  })

  it('records the RESOLVED value of an async body, never the pending Promise', async () => {
    // JSON.stringify(promise) === '{}', which would poison every replay of an
    // async proc with an empty object. The assertion is on the RECORDED STRING,
    // because a test that only compared return values passes either way.
    const { led, store } = ledger()
    let runs = 0
    const body = async () => {
      runs += 1
      return { id: 'issue-1', title: 'once' }
    }

    const first = await led.once(asMutationId('m-async'), 'issues.create', body)
    const replay = await led.once(asMutationId('m-async'), 'issues.create', body)

    expect(runs).toBe(1)
    expect(first).toEqual({ id: 'issue-1', title: 'once' })
    expect(replay).toEqual(first)
    expect(store.rows.get(asMutationId('m-async'))?.result).toBe('{"id":"issue-1","title":"once"}')
  })

  it('applyUnfenced: a replay arriving BEFORE the original resolves joins the same promise', async () => {
    // A retry during a slow session command (POD-8100 keeps this join for the
    // unfenced callers). Nothing is recorded yet when the second arrives, so only
    // the in-flight map can catch it.
    const { led } = ledger()
    let runs = 0
    let release: (v: string) => void = () => {}
    const body = () => {
      runs += 1
      return new Promise<string>((resolve) => {
        release = resolve
      })
    }

    const aPending = led.applyUnfenced(asMutationId('m-batch'), 'sessions.sendText', body)
    const bPending = led.applyUnfenced(asMutationId('m-batch'), 'sessions.sendText', body)
    await Promise.resolve()
    expect(runs).toBe(1)

    release('done')
    const a = await aPending
    const b = await bPending
    expect(b.outcome).toBe('replayed')
    expect(a.value).toBe('done')
    expect(b.value).toBe('done')
  })

  it('a REJECTED async body records nothing, so the mutation stays retryable', async () => {
    const { led, store } = ledger()
    let runs = 0
    const body = async () => {
      runs += 1
      if (runs === 1) throw new Error('daemon offline')
      return 'second attempt'
    }

    await expect(led.once(asMutationId('m-retry'), 'sessions.create', body)).rejects.toThrow(
      'daemon offline',
    )
    expect(store.rows.size).toBe(0)

    // The retry is a fresh apply, not a replay of the failure.
    await expect(led.once(asMutationId('m-retry'), 'sessions.create', body)).resolves.toBe(
      'second attempt',
    )
    expect(runs).toBe(2)
  })

  describe.each(['lookup', 'body', 'record'] as const)('applyUnfenced: %s failure', (stage) => {
    it.each([false, true])('propagates and permits retry (joiner: %s)', async (withJoiner) => {
      const store = fakeStore()
      const failure = new Error(`${stage} unavailable`)
      let enter!: () => void
      const entered = new Promise<void>((resolve) => {
        enter = resolve
      })
      let reject!: (reason: Error) => void
      const blocked = new Promise<never>((_, fail) => {
        reject = fail
      })
      let shouldFail = true
      const failOnce = async () => {
        if (!shouldFail) return
        shouldFail = false
        enter()
        await blocked
      }
      const lookup = vi.fn(async (id: MutationId) => {
        if (stage === 'lookup') await failOnce()
        return store.getAppliedMutation(id)
      })
      const record = vi.fn(
        async (...args: Parameters<AppliedMutationStore['recordAppliedMutation']>) => {
          if (stage === 'record') await failOnce()
          await store.recordAppliedMutation(...args)
        },
      )
      const body = vi.fn(async () => {
        if (stage === 'body') await failOnce()
        return 'done'
      })
      const led = new MutationLedger(
        {
          getAppliedMutation: lookup,
          recordAppliedMutation: record,
        },
        () => 1_000,
        direct,
      )
      const id = asMutationId('m-failure')
      const owner = led.applyUnfenced(id, 'sessions.create', body)
      await entered
      const joinerBody = vi.fn(() => 'must not run')
      const pending = [owner]
      if (withJoiner) pending.push(led.applyUnfenced(id, 'sessions.create', joinerBody))
      // Observe every caller before triggering rejection. Leave the ledger's
      // internal promise alone so Vitest detects an orphaned rejection itself.
      const settled = Promise.allSettled(pending)
      reject(failure)
      expect(await settled).toEqual(pending.map(() => ({ status: 'rejected', reason: failure })))
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(joinerBody).not.toHaveBeenCalled()
      expect(lookup).toHaveBeenCalledTimes(1)
      expect(body).toHaveBeenCalledTimes(stage === 'lookup' ? 0 : 1)
      expect(record).toHaveBeenCalledTimes(stage === 'record' ? 1 : 0)
      expect(store.rows.size).toBe(0)

      await expect(led.applyUnfenced(id, 'sessions.create', body)).resolves.toEqual({
        outcome: 'applied',
        value: 'done',
      })
      expect(store.rows.get(id)?.result).toBe('"done"')
      await expect(led.applyUnfenced(id, 'sessions.create', joinerBody)).resolves.toEqual({
        outcome: 'replayed',
        value: 'done',
      })
      expect(joinerBody).not.toHaveBeenCalled()
      expect(body).toHaveBeenCalledTimes(stage === 'lookup' ? 1 : 2)
      expect(record).toHaveBeenCalledTimes(stage === 'record' ? 2 : 1)
    })
  })

  it('records the applied-at stamp from the injected clock', async () => {
    const now = vi.fn(() => 4_242)
    const store = fakeStore()
    const record = vi.spyOn(store, 'recordAppliedMutation')
    await new MutationLedger(store, now, direct).once(
      asMutationId('m-clock'),
      'sessions.rename',
      () => 'x',
    )
    expect(record).toHaveBeenCalledWith(asMutationId('m-clock'), 'sessions.rename', '"x"', 4_242)
  })

  it('a body returning undefined records null, and its replay does not re-run', async () => {
    // Every presence write returns void. If `undefined` recorded nothing, the
    // whole session-state class would silently lose its dedup — the exact regression
    // POD-379's per-route oracle was written to catch.
    const { led, store } = ledger()
    let runs = 0
    const body = () => {
      runs += 1
    }
    expect((await led.apply(asMutationId('m-void'), 'sessions.setArchived', body)).outcome).toBe(
      'applied',
    )
    expect((await led.apply(asMutationId('m-void'), 'sessions.setArchived', body)).outcome).toBe(
      'replayed',
    )
    expect(runs).toBe(1)
    expect(store.rows.get(asMutationId('m-void'))?.result).toBe('null')
  })
})

/** Each gate is an actual suspension in the check-run-record pass. The replay
 * enters before releasing the owner, never Promise.all([await a, await b]). */
describe('MutationLedger.applyUnfenced async suspension admission', () => {
  it.each([
    'lookup',
    'body',
    'record',
  ] as const)('joins a replay while the original is suspended at %s', async (stage) => {
    let release = () => {}
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered = () => {}
    const atGate = new Promise<void>((resolve) => {
      entered = resolve
    })
    const pause = async () => {
      entered()
      await blocked
    }
    const rows = new Map<MutationId, string>()
    let lookups = 0
    let runs = 0
    let records = 0
    const store: AppliedMutationStore = {
      getAppliedMutation: async (id) => {
        lookups += 1
        const prior = rows.get(id)
        if (stage === 'lookup') await pause()
        return prior
      },
      recordAppliedMutation: async (id, _proc, result) => {
        records += 1
        if (stage === 'record') await pause()
        if (!rows.has(id)) rows.set(id, result)
      },
    }
    const led = new MutationLedger(store, () => 1_000, direct)
    const id = asMutationId(`suspended-${stage}`)
    // Lookup and recording cases deliberately use a synchronous body: it is
    // the store's awaits, not just an async handler, that need admission.
    const body = () => {
      runs += 1
      const value = { run: runs }
      return stage === 'body' ? pause().then(() => value) : value
    }
    const original = led.applyUnfenced(id, 'sessions.sendText', body)
    await atGate
    const replay = led.applyUnfenced(id, 'sessions.sendText', body)
    const lookupsWhileBlocked = lookups
    release()
    const [first, second] = await Promise.all([original, replay])

    expect(lookupsWhileBlocked, 'replay must join before a second durable lookup').toBe(1)
    expect(runs, 'one mutation body despite concurrent delivery').toBe(1)
    expect(records, 'one durable receipt').toBe(1)
    expect(first).toEqual({ outcome: 'applied', value: { run: 1 } })
    expect(second).toEqual({ outcome: 'replayed', value: { run: 1 } })
    expect(rows.get(id)).toBe('{"run":1}')
    // Cleanup of the reservation must hand the next replay to durable storage.
    expect(await led.applyUnfenced(id, 'sessions.sendText', body)).toEqual(second)
    expect(lookups).toBe(2)
    expect(runs).toBe(1)
  })
})

/**
 * THE DECISION INSIDE THE UNIT OF WORK (ADR 12 D2 step 7, POD-6273, POD-8100).
 *
 * The receipt read, the body and the receipt run inside one unit of work: they
 * commit or roll back together, and the read sees every commit made before the
 * unit began. The order of two deliveries is the unit's (the workspace write
 * lock), not the ledger's.
 */
describe('MutationLedger with a unit of work', () => {
  /** A unit double that stages the store's records and keeps them only on commit. */
  function transactionalStore() {
    const committed = new Map<string, string>()
    let staged: Map<string, string> | undefined
    const events: string[] = []
    const store: AppliedMutationStore = {
      getAppliedMutation: (id) => {
        events.push('lookup')
        return staged?.get(id) ?? committed.get(id)
      },
      recordAppliedMutation: (id, _proc, result) => {
        events.push('record')
        const target = staged ?? committed
        if (!target.has(id)) target.set(id, result)
      },
    }
    const unit = async <T>(fn: () => Promise<T>): Promise<T> => {
      staged = new Map()
      events.push('open')
      try {
        const value = await fn()
        for (const [k, v] of staged) committed.set(k, v)
        events.push('commit')
        return value
      } catch (error) {
        events.push('rollback')
        throw error
      } finally {
        staged = undefined
      }
    }
    return { store, committed, unit, events }
  }

  it('records the result inside the unit, before it commits', async () => {
    const { store, committed, unit, events } = transactionalStore()
    const led = new MutationLedger(store, () => 1_000, unit)
    const seenInside: Array<string | undefined> = []
    const wrapped = async <T>(fn: () => Promise<T>): Promise<T> =>
      await unit(async () => {
        const value = await fn()
        // Still inside the unit: the record must already be staged here.
        seenInside.push(await store.getAppliedMutation(asMutationId('m-u')))
        return value
      })

    const applied = await led.apply(asMutationId('m-u'), 'test.write', async () => 'ok', {
      unit: wrapped,
    })

    expect(applied).toEqual({ outcome: 'applied', value: 'ok' })
    expect(seenInside).toEqual([JSON.stringify('ok')])
    expect(events).toEqual(['open', 'lookup', 'record', 'lookup', 'commit'])
    expect(committed.get(asMutationId('m-u'))).toBe(JSON.stringify('ok'))
  })

  it('a unit that rolls back after the record keeps nothing, so a retry runs again', async () => {
    const { store, committed, unit } = transactionalStore()
    const led = new MutationLedger(store, () => 1_000, unit)
    const failing = async <T>(fn: () => Promise<T>): Promise<T> =>
      await unit(async () => {
        await fn()
        throw new Error('commit refused')
      })

    await expect(
      led.apply(asMutationId('m-r'), 'test.write', async () => 'first', { unit: failing }),
    ).rejects.toThrow('commit refused')
    expect(committed.has(asMutationId('m-r'))).toBe(false)

    const retry = await led.apply(asMutationId('m-r'), 'test.write', async () => 'second', { unit })
    expect(retry).toEqual({ outcome: 'applied', value: 'second' })
  })

  it('reads the receipt as the first statement of the unit, never before it', async () => {
    const { store, unit, events } = transactionalStore()
    const led = new MutationLedger(store, () => 1_000, unit)

    await led.apply(asMutationId('m-first'), 'test.write', async () => {
      events.push('body')
      return 1
    })

    // The ledger's own unit, with no `unit` option: the store's transaction.
    expect(events).toEqual(['open', 'lookup', 'body', 'record', 'commit'])
  })

  it('a recorded id replays in ONE unit that runs no body and records nothing', async () => {
    const { store, unit, events } = transactionalStore()
    const led = new MutationLedger(store, () => 1_000, unit)
    await led.apply(asMutationId('m-p'), 'test.write', async () => 1, { unit })
    events.length = 0
    const body = vi.fn(async () => 2)

    const replay = await led.apply(asMutationId('m-p'), 'test.write', body, { unit })

    expect(replay).toEqual({ outcome: 'replayed', value: 1 })
    expect(body).not.toHaveBeenCalled()
    expect(events).toEqual(['open', 'lookup', 'commit'])
  })

  it("two deliveries at once are ordered by the unit: the second replays the first's answer", async () => {
    // The unit double holds one lock, as the workspace write lock does: the
    // second unit begins only after the first committed. No in-process join.
    const { store, committed, unit } = transactionalStore()
    let tail: Promise<unknown> = Promise.resolve()
    const locked: MutationUnitOfWork = async (fn) => {
      const run = tail.then(async () => await unit(fn))
      tail = run.catch(() => undefined)
      return await run
    }
    const a = new MutationLedger(store, () => 1_000, locked)
    const b = new MutationLedger(store, () => 1_000, locked)
    let runs = 0
    const body = async () => {
      runs += 1
      await new Promise<void>((resolve) => setImmediate(resolve))
      return { run: runs }
    }

    const [first, second] = await Promise.all([
      a.apply(asMutationId('m-race'), 'test.write', body),
      b.apply(asMutationId('m-race'), 'test.write', body),
    ])

    expect(runs).toBe(1)
    expect(first).toEqual({ outcome: 'applied', value: { run: 1 } })
    expect(second).toEqual({ outcome: 'replayed', value: { run: 1 } })
    expect(committed.get(asMutationId('m-race'))).toBe('{"run":1}')
  })

  it('without a mutationId the body still runs inside the unit and nothing is recorded', async () => {
    const { store, committed, unit, events } = transactionalStore()
    const led = new MutationLedger(store, () => 1_000, unit)

    const applied = await led.apply(undefined, 'test.write', async () => 'x', { unit })

    expect(applied).toEqual({ outcome: 'applied', value: 'x' })
    expect(events).toEqual(['open', 'commit'])
    expect(committed.size).toBe(0)
  })
})

describe('MutationLedger: a large answer is stored as a digest (POD-7035)', () => {
  const big = (marker: string) => ({
    id: 'iss_1',
    marker,
    panel: 'p'.repeat(RECEIPT_RESULT_INLINE_MAX),
  })
  const compaction = (
    replayed: (digest: unknown) => unknown,
  ): ReceiptCompaction & { replays: unknown[] } => {
    const replays: unknown[] = []
    return {
      replays,
      digest: (value) => ({ issue: (value as { id: string }).id }),
      replay: async (digest) => {
        replays.push(digest)
        return replayed(digest)
      },
    }
  }

  it('stores the digest, never the bulk, and a replay rebuilds the answer without running the body', async () => {
    const { led, store } = ledger()
    let runs = 0
    const codec = compaction(() => ({ id: 'iss_1', marker: 'rebuilt' }))
    const first = await led.apply(
      asMutationId('m-big'),
      'issues.setState',
      () => {
        runs += 1
        return big('first')
      },
      { compaction: codec },
    )
    const stored = store.rows.get(asMutationId('m-big'))?.result ?? ''
    expect(stored.length).toBeLessThan(200)
    expect(JSON.parse(stored)).toEqual({ $receiptDigest: { issue: 'iss_1' } })
    expect(first.value.marker).toBe('first')

    const replay = await led.apply(
      asMutationId('m-big'),
      'issues.setState',
      () => {
        runs += 1
        return big('second')
      },
      { compaction: codec },
    )
    expect(runs).toBe(1)
    expect(replay).toEqual({ outcome: 'replayed', value: { id: 'iss_1', marker: 'rebuilt' } })
    expect(codec.replays).toEqual([{ issue: 'iss_1' }])
  })

  it('stores a small answer whole even when the command has a digest', async () => {
    const { led, store } = ledger()
    const codec = compaction(() => 'never')
    await led.apply(asMutationId('m-small'), 'issues.setState', () => ({ id: 'iss_1' }), {
      compaction: codec,
    })
    expect(store.rows.get(asMutationId('m-small'))?.result).toBe('{"id":"iss_1"}')
    const replay = await led.apply(asMutationId('m-small'), 'issues.setState', () => null, {
      compaction: codec,
    })
    expect(replay.value).toEqual({ id: 'iss_1' })
    expect(codec.replays).toEqual([])
  })

  it('stores a large answer whole when its command has no digest for it', async () => {
    const { led, store } = ledger()
    const value = big('whole')
    await led.apply(asMutationId('m-whole'), 'p', () => value, {
      compaction: { digest: () => undefined, replay: async () => 'never' },
    })
    expect(store.rows.get(asMutationId('m-whole'))?.result).toBe(JSON.stringify(value))
    await led.apply(asMutationId('m-plain'), 'p', () => value)
    expect(store.rows.get(asMutationId('m-plain'))?.result).toBe(JSON.stringify(value))
  })

  it('refuses to replay a digest through a call that cannot rebuild the answer', async () => {
    const { led } = ledger()
    await led.apply(asMutationId('m-d'), 'issues.setState', () => big('x'), {
      compaction: compaction(() => 'rebuilt'),
    })
    await expect(led.apply(asMutationId('m-d'), 'issues.setState', () => 'ran')).rejects.toThrow(
      /holds a digest/,
    )
  })
})
