/** Effect refresh reads are batched, and waits re-read only their own record. */
import { fixtureCommitWriter, fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EffectsRunner } from '../../live/effects-runner'
import type { EffectRow } from '../../store/effects'
import { openTestStore } from '../../test-support/open-test-store'
import {
  expectArmed,
  expectConstantStatements,
  type StatementPin,
} from '../../test-support/statement-count'
import type { LocalRefreshChange, LocalRefreshListener } from '../local-refresh'
import { awaitEffectSettled } from './await'
import { EffectExecutorRegistry } from './registry'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const close of cleanups.splice(0).reverse()) await close()
})

function refreshPort() {
  let listener: LocalRefreshListener | undefined
  const off = vi.fn(() => {
    listener = undefined
  })
  return {
    on: (kinds: readonly string[], next: LocalRefreshListener) => {
      expect(kinds).toEqual(['effect'])
      listener = next
      return off
    },
    off,
    emit: async (change: LocalRefreshChange) => {
      await listener?.(change)
    },
  }
}

async function fixture(size: number) {
  const store = await openTestStore(':memory:')
  cleanups.push(async () => await store.close())
  const ids = Array.from({ length: size }, (_, i) => `eff_refresh_${i}`)
  const scope = fixtureWriteScope()
  for (const id of ids) {
    await store.effects.insert(
      scope,
      {
        id,
        kind: 'test.refresh',
        target: { kind: 'issue', id: 'iss_test' },
        input: null,
        deadlineAt: undefined,
        createdBy: null,
      },
      Date.now(),
    )
    await store.effects.claim(scope, id, Date.now())
    await store.effects.settle(scope, id, 'succeeded', {}, Date.now())
  }
  const refresh = refreshPort()
  const runner = new EffectsRunner({
    repo: store.effects,
    localRefresh: refresh,
    registry: new EffectExecutorRegistry(),
    writer: fixtureCommitWriter(),
    now: Date.now,
    every: () => () => undefined,
  })
  cleanups.push(async () => await runner.stop())
  runner.start()
  await runner.idle()
  let loaded: EffectRow[] = []
  const getMany = store.effects.getMany.bind(store.effects)
  vi.spyOn(store.effects, 'getMany').mockImplementation(async (ids) => {
    loaded = await getMany(ids)
    return loaded
  })
  return { store, ids, refresh, runner, loaded: () => loaded }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
const refreshPin: StatementPin<Fixture> = {
  name: 'effect refresh for all changed ids',
  setup: fixture,
  target: (f) => f.store,
  run: async (f) => await f.refresh.emit({ kind: 'effect', ids: f.ids }),
  check: (_result, f) => {
    expect(
      f
        .loaded()
        .map((row) => row.id)
        .sort(),
    ).toEqual([...f.ids].sort())
  },
}

describe('batched effect refresh', () => {
  it('reads the current rows in one statement for 5 and 200 changed ids', async () => {
    await expectConstantStatements(refreshPin, 1)
  })

  it('detects an added read per changed id', async () => {
    await expectArmed(refreshPin, 1, (f) => {
      const getMany = f.store.effects.getMany.bind(f.store.effects)
      f.store.effects.getMany = async (ids) => {
        for (const id of ids) await f.store.effects.get(id)
        return await getMany(ids)
      }
      return () => {
        f.store.effects.getMany = getMany
      }
    })
  })

  it('includes tombstones, ignores absent and duplicate ids, and reuses a prepared shape', async () => {
    const f = await fixture(5)
    const first = f.ids[0]
    if (first === undefined) throw new Error('fixture has no effect')
    await f.store.effects.tombstone(fixtureWriteScope(), first, Date.now())
    // Both engines use this prepared-query facade over their own driver.
    const session = (
      f.store.database.queries.rootDb as unknown as {
        _: { session: { prepareQuery: (...args: unknown[]) => unknown } }
      }
    )._.session
    const prepare = vi.spyOn(session, 'prepareQuery')
    const rows = await f.store.effects.getMany([...f.ids, first, 'eff_absent'])
    expect(rows).toHaveLength(5)
    expect(rows.find((row) => row.id === f.ids[0])?.deletedAt).toBeDefined()
    expect(prepare).toHaveBeenCalledTimes(1)
    await f.store.effects.getMany([...f.ids, 'eff_another_absent'])
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(await f.store.effects.getMany([])).toEqual([])
    expect(prepare).toHaveBeenCalledTimes(1)
  })

  it('sweeps when the retained log no longer names the changed ids', async () => {
    const f = await fixture(1)
    const sweep = vi.spyOn(f.runner, 'sweep')
    await f.refresh.emit({ kind: 'effect', all: true })
    await f.runner.idle()
    expect(sweep).toHaveBeenCalledOnce()
    expect(f.store.effects.getMany).not.toHaveBeenCalled()
  })
})

describe('waiting for an effect through local refresh', () => {
  it('refuses an already aborted wait before subscribing or reading', async () => {
    const refresh = refreshPort()
    const repo = { get: vi.fn(async () => undefined) }
    const on = vi.spyOn(refresh, 'on')
    const abort = new AbortController()
    const reason = new Error('stopping')
    abort.abort(reason)
    await expect(
      awaitEffectSettled({ repo, localRefresh: refresh }, 'eff_wait', 60_000, abort.signal),
    ).rejects.toBe(reason)
    expect(on).not.toHaveBeenCalled()
    expect(repo.get).not.toHaveBeenCalled()
  })

  it('aborts while the first read is pending and unsubscribes', async () => {
    const refresh = refreshPort()
    let finishRead: (row: undefined) => void = () => {}
    const repo = {
      get: vi.fn(
        () =>
          new Promise<undefined>((resolve) => {
            finishRead = resolve
          }),
      ),
    }
    const abort = new AbortController()
    const reason = new Error('stopping during a read')
    const waiting = awaitEffectSettled(
      { repo, localRefresh: refresh },
      'eff_wait',
      60_000,
      abort.signal,
    )
    const stopped = expect(waiting).rejects.toBe(reason)
    abort.abort(reason)
    await stopped
    expect(refresh.off).toHaveBeenCalledOnce()
    finishRead(undefined)
  })

  it('aborts a pending effect wait and clears its timer, subscription and abort listener', async () => {
    vi.useFakeTimers()
    const refresh = refreshPort()
    const row = { id: 'eff_wait', status: 'running' } as EffectRow
    const repo = { get: vi.fn(async () => row) }
    const abort = new AbortController()
    const remove = vi.spyOn(abort.signal, 'removeEventListener')
    const reason = new Error('stopping during a scan')
    const waiting = awaitEffectSettled(
      { repo, localRefresh: refresh },
      row.id,
      60_000,
      abort.signal,
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(1)
    const stopped = expect(waiting).rejects.toBe(reason)
    abort.abort(reason)
    await stopped
    expect(refresh.off).toHaveBeenCalledOnce()
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    expect(vi.getTimerCount()).toBe(0)
    await refresh.emit({ kind: 'effect', ids: [row.id] })
    expect(repo.get).toHaveBeenCalledTimes(1)
  })

  it('subscribes before reading, filters ids, re-reads on all and unsubscribes at settlement', async () => {
    const refresh = refreshPort()
    let row = { id: 'eff_wait', status: 'running' } as EffectRow
    const repo = { get: vi.fn(async () => row) }
    const waiting = awaitEffectSettled({ repo, localRefresh: refresh }, row.id, 60_000)
    await Promise.resolve()
    await refresh.emit({ kind: 'effect', ids: ['eff_someone_else'] })
    expect(repo.get).toHaveBeenCalledTimes(1)
    await refresh.emit({ kind: 'effect', ids: [row.id] })
    expect(repo.get).toHaveBeenCalledTimes(2)
    row = { ...row, status: 'succeeded' }
    await refresh.emit({ kind: 'effect', all: true })
    expect(await waiting).toBe(row)
    expect(refresh.off).toHaveBeenCalledOnce()
  })

  it('keeps the timeout re-read when no refresh is heard', async () => {
    vi.useFakeTimers()
    const refresh = refreshPort()
    let row = { id: 'eff_timeout', status: 'running' } as EffectRow
    const repo = { get: vi.fn(async () => row) }
    const waiting = awaitEffectSettled({ repo, localRefresh: refresh }, row.id, 50)
    await Promise.resolve()
    row = { ...row, status: 'succeeded' }
    await vi.advanceTimersByTimeAsync(50)
    expect(await waiting).toBe(row)
    expect(repo.get).toHaveBeenCalledTimes(2)
    expect(refresh.off).toHaveBeenCalledOnce()
  })
})
