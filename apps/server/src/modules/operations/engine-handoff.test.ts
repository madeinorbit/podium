import type { Operation } from '@podium/protocol'
import { openDatabase } from '@podium/runtime/sqlite'
import { describe, expect, it, vi } from 'vitest'
import { runDrizzleMigrations } from '../../migrations'
import { DRIZZLE_MIGRATIONS } from '../../migrations/drizzle-manifest.generated'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { manualClock } from '../../test-support/move-operation'
import { selfHostedQueriesOver } from '../../test-support/self-hosted-queries'
import { type OperationClock, OperationEngine, type OperationTimerHandle } from './engine'
import {
  type OperationKindDefinition,
  OperationKindRegistry,
  type StepOutcome,
  type StepRunner,
} from './kinds'
import { OperationStore } from './store'

function harness(manual?: OperationClock) {
  const db = openDatabase(':memory:')
  runDrizzleMigrations(db, DRIZZLE_MIGRATIONS)
  const store = new OperationStore(selfHostedQueriesOver(db))
  const registry = new OperationKindRegistry()
  const pending = new Map<number, () => void>()
  let timerId = 0
  const clock: OperationClock = manual ?? {
    now: () => 0,
    setTimeout: (fn) => {
      const id = ++timerId
      pending.set(id, fn)
      return id
    },
    clearTimeout: (handle: OperationTimerHandle) => pending.delete(handle as number),
  }
  let minted = 0
  const onChanged = vi.fn()
  const engine = new OperationEngine({
    store,
    registry,
    clock,
    newId: () => `op_${++minted}`,
    onChanged,
  })
  return { store, registry, engine, onChanged, armed: () => pending.size }
}

const done = async (): Promise<StepOutcome> => ({ state: 'done' })
const blocks = async (): Promise<StepOutcome> => ({ state: 'running' })
const runner = (ensure: StepRunner['ensure'], reversible?: boolean): StepRunner => ({
  ensure,
  ...(reversible === undefined ? {} : { reversible }),
})

function kind(
  over: Partial<OperationKindDefinition> = {},
): OperationKindDefinition<unknown, unknown> {
  return {
    kind: 'test',
    exclusionGroup: 'lifecycle',
    plan: () => ({ steps: [{ id: 'first' }, { id: 'second' }] }),
    reconcile: (operation) => operation,
    runners: { first: runner(done), second: runner(done) },
    ...over,
  } as OperationKindDefinition<unknown, unknown>
}

const step = (operation: Operation | null | undefined, id: string) =>
  (operation?.steps ?? []).find((candidate) => candidate.id === id)

/**
 * Let the engine's in-flight drive run to completion.
 *
 * A MACROTASK YIELD, not a count of microtask turns. `await Promise.resolve()`
 * advances a promise chain by exactly ONE link, so "100 turns" is really an
 * assertion that the drive contains fewer than a hundred awaits -- and sealing
 * now performs a durable write, which is a chain whose length is the executor's
 * business, not this helper's. Draining the whole microtask queue each round
 * makes the number of links irrelevant.
 */
const drain = async () => {
  for (let index = 0; index < 50; index++) await new Promise((r) => setImmediate(r))
}

describe('coordinator handoff', () => {
  it('seals running bytes, drops later source writes, disarms timers, and never drives a successor', async () => {
    const { registry, engine, store, armed, onChanged } = harness()
    const successor = vi.fn(done)
    registry.register(
      kind({
        deadlines: { first: { silenceMs: 100 } },
        runners: {
          first: runner(async ({ operation, step: current }) => {
            await engine.sealForHandoff(operation.id, current.id, {
              step: { detail: 'detaching' },
              detailsPatch: { handoff: { target: 'other-machine' } },
            })
            await engine.recordProgress(operation.id, current.id, { detail: 'dropped' })
            return { state: 'handed-off' }
          }),
          second: runner(successor),
        },
      }),
    )

    const started = await engine.start('test')
    expect(started.started).toBe(true)
    await engine.whenSettled('op_1')
    const sealed = store.get('op_1')
    expect((await sealed)?.state).toBe('running')
    expect(step((await sealed)?.operation, 'first')).toMatchObject({
      state: 'running',
      detail: 'detaching',
    })
    expect(step((await sealed)?.operation, 'second')?.state).toBe('pending')
    expect((await sealed)?.operation?.details).toMatchObject({
      _handoff: { stepId: 'first' },
      handoff: { target: 'other-machine' },
    })
    expect(successor).not.toHaveBeenCalled()
    expect(armed()).toBe(0)

    expect(onChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'running' }),
      'running',
    )
    const bytes = (await sealed)?.payload
    await engine.recordProgress('op_1', 'first', { state: 'done' })
    await engine.settleAsk('op_1', 'anything')
    expect(await engine.cancel('op_1')).toEqual({ canceled: false, refused: 'handed-off' })
    expect((await store.get('op_1'))?.payload).toBe(bytes)
    await expect(engine.sealForHandoff('op_1', 'first')).rejects.toThrow(/already sealed/)
  })

  it('fails a handed-off outcome that has no durable seal', async () => {
    const { registry, engine, store } = harness()
    registry.register(
      kind({
        runners: {
          first: runner(async () => ({ state: 'handed-off' })),
          second: runner(done),
        },
      }),
    )

    await engine.start('test')
    await engine.whenSettled('op_1')
    expect((await store.get('op_1'))?.state).toBe('failed')
    expect((await store.get('op_1'))?.operation?.error?.code).toBe('handoff-unsealed')
  })

  it('reclaims only inside the sealing runner and frees the exclusion group', async () => {
    const { registry, engine, store, onChanged } = harness()
    registry.register(
      kind({
        runners: {
          first: runner(async ({ operation, step: current }) => {
            await engine.sealForHandoff(operation.id, current.id)
            engine.reclaimHandoff(operation.id)
            expect(() => engine.reclaimHandoff(operation.id)).toThrow(/reclaimable/)
            return { state: 'failed', error: { code: 'pre-promote-failure' } }
          }),
          second: runner(done),
        },
      }),
    )

    await engine.start('test')
    await engine.whenSettled('op_1')
    expect((await store.get('op_1'))?.state).toBe('failed')
    expect((await store.get('op_1'))?.operation?.details).not.toHaveProperty('_handoff')
    expect(onChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'failed' }),
      'running',
    )
    expect(await engine.start('test')).toMatchObject({ started: true })
  })

  it('dispatches a projected sealed action outside a blocked runner queue without changing row bytes', async () => {
    const { registry, engine, store } = harness()
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    let fact = 'uncertain'
    const onAction = vi.fn(async () => {
      fact = 'resolved'
      return { outcome: 'resolved-committed' }
    })
    registry.register(
      kind({
        runners: {
          first: runner(async ({ operation, step: current }) => {
            await engine.sealForHandoff(operation.id, current.id)
            await blocked
            return { state: 'handed-off' }
          }),
          second: runner(done),
        },
        projectSealed: (operation) => ({
          ...operation,
          awaiting: [{ id: 'recover', required: true }],
        }),
        onAction,
      }),
    )

    await engine.start('test')
    await drain()
    expect(engine.isSealed('op_1')).toBe(true)
    const before = (await store.get('op_1'))?.payload
    expect(
      await engine.dispatchAction(
        'op_1',
        'recover',
        { kind: 'system', workspaceId: SELF_HOSTED_WORKSPACE_ID, job: 'test' },
        { settleAsk: true },
      ),
    ).toEqual({ handled: true, result: { outcome: 'resolved-committed' } })
    expect(fact).toBe('resolved')
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ mode: 'sealed' }))
    expect((await store.get('op_1'))?.payload).toBe(before)

    release()
    await engine.whenSettled('op_1')
  })
})

describe('operation cancellation cleanup', () => {
  it('coalesces concurrent cancel calls and records structured cleanup', async () => {
    const { registry, engine, store } = harness()
    const onCancel = vi.fn(async () => ({
      cleanup: 'complete' as const,
      stepPatches: { first: { detail: 'staging removed' } },
      detailsPatch: { targetAborted: true },
    }))
    registry.register(
      kind({
        runners: { first: runner(blocks, true), second: runner(done) },
        onCancel,
      }),
    )
    await engine.start('test')
    await engine.whenSettled('op_1')

    const [first, second] = await Promise.all([engine.cancel('op_1'), engine.cancel('op_1')])
    expect(first).toEqual(second)
    expect(onCancel).toHaveBeenCalledOnce()
    expect((await store.get('op_1'))?.state).toBe('canceled')
    expect(step((await store.get('op_1'))?.operation, 'first')?.detail).toBe('staging removed')
    expect((await store.get('op_1'))?.operation?.details).toMatchObject({
      targetAborted: true,
      cleanup: { status: 'complete' },
    })
  })

  it('keeps cancel terminal on cleanup failure without replaying the live hook', async () => {
    const { registry, engine, store } = harness()
    const onCancel = vi.fn().mockRejectedValue(new Error('target offline'))
    registry.register(
      kind({
        runners: { first: runner(blocks, true), second: runner(done) },
        onCancel,
      }),
    )
    await engine.start('test')
    await engine.whenSettled('op_1')

    await engine.cancel('op_1')
    expect((await store.get('op_1'))?.operation?.details).toMatchObject({
      cleanup: {
        status: 'pending',
        error: 'target offline',
        pending: [{ what: 'operation cleanup', retryable: true }],
      },
    })
    engine.stop()
    expect(onCancel).toHaveBeenCalledOnce()
    expect((await store.get('op_1'))?.state).toBe('canceled')
  })

  it('a deadline that falls due while the seal is being written does not undo it (POD-9201)', async () => {
    const clock = manualClock()
    const { registry, engine, store } = harness(clock)
    let write!: () => void
    const written = new Promise<void>((resolve) => {
      write = resolve
    })
    let sealing!: () => void
    const reached = new Promise<void>((resolve) => {
      sealing = resolve
    })
    const update = store.update.bind(store)
    store.update = async (operation) => {
      if (operation.details?._handoff) {
        sealing()
        await written
      }
      await update(operation)
    }
    registry.register(
      kind({
        deadlines: { first: { silenceMs: 100 } },
        runners: {
          first: runner(async ({ operation, step: current }) => {
            await engine.sealForHandoff(operation.id, current.id)
            return { state: 'handed-off' }
          }),
          second: runner(done),
        },
      }),
    )
    await engine.start('test')
    await reached
    clock.advance(100)
    await drain()
    write()
    await engine.whenSettled('op_1')
    expect(engine.isSealed('op_1')).toBe(true)
    const row = await store.get('op_1')
    expect(row?.operation?.details).toHaveProperty('_handoff')
    expect(step(row?.operation, 'first')).toMatchObject({ state: 'running', attempts: 1 })
    expect(step(row?.operation, 'first')).not.toHaveProperty('stalls')
  })

  it('tells who asked once an operation ends, however it ends, and when the engine stops', async () => {
    const { registry, engine } = harness()
    registry.register(kind({ runners: { first: runner(blocks, true), second: runner(done) } }))
    const heard: string[] = []
    const watch = (id: string) => engine.onEnded(id, (how) => heard.push(`${id} ${how}`))

    await engine.start('test')
    watch('op_1')
    const off = engine.onEnded('op_1', () => heard.push('unsubscribed'))
    off()
    await engine.whenSettled('op_1')
    expect(heard).toEqual([])
    await engine.cancel('op_1')
    expect(heard).toEqual(['op_1 ended'])

    await engine.start('test')
    watch('op_2')
    await engine.whenSettled('op_2')
    await engine.recordProgress('op_2', 'first', { state: 'failed', error: { code: 'x' } })
    expect(heard).toEqual(['op_1 ended', 'op_2 ended'])

    await engine.start('test')
    watch('op_3')
    await engine.whenSettled('op_3')
    engine.stop()
    expect(heard).toEqual(['op_1 ended', 'op_2 ended', 'op_3 stopped'])
    // Asked after the stop: answered at once, or a late asker waits for ever.
    watch('op_4')
    expect(heard.at(-1)).toBe('op_4 stopped')
  })
})
