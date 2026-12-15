import { asUserId, firstAdminMemberId } from '@podium/model'
import { type Operation, parseOperation } from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { SessionRegistry } from '../../live/relay'
import { appRouter } from '../../router'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { OPERATOR } from '../../test-support/capabilities'
import { requestPartsOf, selfHostedRolloutOf } from '../../test-support/request-parts'
import { countStatements } from '../../test-support/statement-count'
import type { OperationKindDefinition, StepOutcome } from './kinds'

/**
 * THE OPERATION SURFACE, over the real router (POD-2154, closing G1 of the
 * wave-two review).
 *
 * `operations.active`, `history` and `cancel` had no test of any kind. Two
 * things about this file are deliberate:
 *
 *  - It goes through `appRouter.createCaller`, not the engine, because every
 *    claim here is about what the WIRE carries. The engine's own behaviour is
 *    unit-tested next door under a fake clock; nothing in that file can see
 *    whether the bytes a client receives are the bytes the store holds.
 *  - `active`'s answer is fed through `parseOperation` — the conformance parser
 *    from `@podium/protocol`. That is the framework plan's second acceptance
 *    line ("`operations.active` serves a payload that the conformance parser
 *    accepts"), and it was unverifiable before: `trpc.ts` reads the payload
 *    with a bare `JSON.parse`, deliberately, so the served bytes and the parser
 *    had no shared test point anywhere in the repo.
 */

const registries: SessionRegistry[] = []

async function harness() {
  const registry = await SessionRegistry.create(undefined, undefined, {
    instanceId: 'operations-test',
  })
  registries.push(registry)
  const repos = registry.services.repos

  const caller = appRouter.createCaller({
    ...requestPartsOf(registry),
    ...selfHostedRolloutOf(registry),
    repos,
    capability: OPERATOR,
    principal: userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin'),
  } as Parameters<typeof appRouter.createCaller>[0])
  const memberPrincipal = userCommandPrincipal(
    SELF_HOSTED_WORKSPACE_ID,
    asUserId('mem_operations_bob'),
    'member',
  )
  const member = appRouter.createCaller({
    ...requestPartsOf(registry),
    ...selfHostedRolloutOf(registry),
    repos,
    capability: memberPrincipal.capability,
    principal: memberPrincipal,
  } as Parameters<typeof appRouter.createCaller>[0])
  return { registry, caller, member, operations: registry.live.operations }
}

afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.dispose()
})

const done = async (): Promise<StepOutcome> => ({ state: 'done' })
/** A step that hands work outside this call, so the operation stays live. */
const blocks = async (): Promise<StepOutcome> => ({ state: 'running' })

function testKind(over: Partial<OperationKindDefinition> = {}): OperationKindDefinition {
  return {
    kind: 'test',
    exclusionGroup: 'lifecycle',
    plan: () => ({ steps: [{ id: 'first' }, { id: 'second' }] }),
    reconcile: (operation) => operation,
    runners: { first: { ensure: blocks }, second: { ensure: done } },
    ...over,
  } as OperationKindDefinition
}

describe('operations.active', () => {
  it('keeps instance operation payloads private from another member', async () => {
    const { registry, caller, member, operations } = await harness()
    operations.kinds.register(testKind())
    const started = await operations.engine.start('test', undefined, { createdBy: 'user' })
    if (!started.started) throw new Error('expected a live operation')
    await operations.engine.whenSettled(started.operation.id)
    expect(await caller.operations.active()).not.toBeNull()
    const read = await countStatements(registry.sessionStore, async () => {
      expect(await member.operations.active()).toBeNull()
      expect(await member.operations.active({ group: 'lifecycle' })).toBeNull()
    })
    expect(read.statements).toBe(0)
  })

  it('serves a payload the conformance parser accepts', async () => {
    const { caller, operations } = await harness()
    operations.kinds.register(testKind())
    const started = await operations.engine.start('test', undefined, { createdBy: 'user' })
    expect(started.started).toBe(true)

    const served = await caller.operations.active()
    // The acceptance line, made checkable: the bytes a client receives are an
    // operation by the one shared definition of what that word means.
    const parsed = parseOperation(served)
    expect(parsed).not.toBeNull()
    expect(parsed?.kind).toBe('test')
    expect(parsed?.state).toBe('running')
    expect(parsed?.steps?.map((s) => s.id)).toEqual(['first', 'second'])
  })

  it('answers null when nothing is live — the ordinary case', async () => {
    const { caller } = await harness()
    expect(await caller.operations.active()).toBeNull()
  })

  it('answers null once the operation has an outcome', async () => {
    const { caller, operations } = await harness()
    operations.kinds.register(testKind({ runners: { first: { ensure: done } } }))
    const started = await operations.engine.start('test')
    if (started.started) await operations.engine.whenSettled(started.operation.id)

    expect(await caller.operations.active()).toBeNull()
  })

  it('scopes to an exclusion group when asked', async () => {
    const { caller, operations } = await harness()
    operations.kinds.register(testKind())
    operations.kinds.register(
      testKind({
        kind: 'reindex',
        exclusionGroup: 'maintenance',
        plan: () => ({ steps: [{ id: 'first' }] }),
        runners: { first: { ensure: blocks } },
      }),
    )
    await operations.engine.start('test')
    await operations.engine.start('reindex')

    expect((await caller.operations.active({ group: 'maintenance' })) as Operation).toMatchObject({
      kind: 'reindex',
    })
    expect((await caller.operations.active({ group: 'lifecycle' })) as Operation).toMatchObject({
      kind: 'test',
    })
    expect(await caller.operations.active({ group: 'nothing-here' })).toBeNull()
  })

  it('serves a field this binary never invented, byte for byte (P8)', async () => {
    const { caller, registry, operations } = await harness()
    operations.kinds.register(testKind())
    await operations.engine.start('test')
    // What a NEWER server wrote before this one adopted its operation. The
    // endpoint must hand it back rather than re-shaping the operation on the
    // way out — the two ends are guaranteed to be different builds here,
    // because the web bundle is swapped during the operation it renders.
    const row = (await registry.sessionStore.operations.active())[0]
    if (!row) throw new Error('expected a live operation')
    await registry.sessionStore.operations.update({
      ...(JSON.parse(row.payload) as Operation),
      exclusionGroup: row.exclusionGroup,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      aFieldAddedNextYear: 'keep me',
    } as never)

    const served = (await caller.operations.active()) as Record<string, unknown>
    expect(served.aFieldAddedNextYear).toBe('keep me')
    expect(parseOperation(served)).not.toBeNull()
  })
  it('serves successor fields after a second engine transition (P8)', async () => {
    const { caller, registry, operations } = await harness()
    operations.kinds.register(testKind())
    const started = await operations.engine.start('test')
    if (!started.started) throw new Error('expected start')
    const id = started.operation.id
    await operations.engine.whenSettled(id)
    const store = registry.sessionStore.operations
    const row = (await store.get(id))!
    await store.update({ ...JSON.parse(row.payload), aFieldAddedNextYear: { text: 'keep me' } })
    for (const done of [1, 2]) {
      await operations.engine.recordProgress(id, 'first', { progress: { done, total: 3 } })
      const served = await caller.operations.active()
      expect(served).toMatchObject({
        aFieldAddedNextYear: { text: 'keep me' },
        steps: [
          expect.objectContaining({ id: 'first', progress: { done, total: 3 } }),
          expect.anything(),
        ],
      })
    }
  })
})

describe('operations.history', () => {
  const finishThree = async (operations: Awaited<ReturnType<typeof harness>>['operations']) => {
    operations.kinds.register(
      testKind({
        plan: () => ({ steps: [{ id: 'first' }] }),
        runners: { first: { ensure: done } },
      }),
    )
    for (let i = 0; i < 3; i++) {
      const started = await operations.engine.start('test')
      if (started.started) await operations.engine.whenSettled(started.operation.id)
    }
  }

  it('keeps completed instance operation payloads private from another member', async () => {
    const { registry, caller, member, operations } = await harness()
    await finishThree(operations)
    expect(await caller.operations.history()).toHaveLength(3)
    const read = await countStatements(registry.sessionStore, async () => {
      expect(await member.operations.history()).toEqual([])
      expect(await member.operations.history({ kind: 'test', limit: 1 })).toEqual([])
    })
    expect(read.statements).toBe(0)
  })

  it('lists finished operations, newest first, and every entry parses', async () => {
    const { caller, operations } = await harness()
    await finishThree(operations)

    const history = (await caller.operations.history()) as unknown[]
    expect(history).toHaveLength(3)
    for (const entry of history) expect(parseOperation(entry)).not.toBeNull()
    const created = history.map((e) => (e as Operation).createdAt ?? 0)
    expect([...created].sort((a, b) => b - a)).toEqual(created)
  })

  it('filters by kind', async () => {
    const { caller, operations } = await harness()
    await finishThree(operations)
    expect(await caller.operations.history({ kind: 'server-move' })).toEqual([])
    expect((await caller.operations.history({ kind: 'test' })) as unknown[]).toHaveLength(3)
  })

  it('honours the limit', async () => {
    const { caller, operations } = await harness()
    await finishThree(operations)
    expect((await caller.operations.history({ limit: 2 })) as unknown[]).toHaveLength(2)
  })

  it('is empty, not an error, before anything has ever run', async () => {
    const { caller } = await harness()
    expect(await caller.operations.history()).toEqual([])
  })
})

describe('operations mutation authorization', () => {
  it.each([
    'cancel',
    'settleAsk',
    'action',
  ] as const)('%s authorizes a managed target through the real machines ownership adapter', async (procedure) => {
    const { registry, caller, operations } = await harness()
    const targetMachineId = registry.live.machines.ensureHostMachine('Target machine')
    const onAction = vi.fn(async () => ({ outcome: 'recovered' }))
    operations.kinds.register(
      testKind({
        plan: () => ({
          steps: [{ id: 'first' }],
          details: { targetMachineId },
          awaiting: [{ id: 'recover', required: true }],
        }),
        runners: { first: { ensure: done } },
        onAction,
      }),
    )
    const started = await operations.engine.start('test')
    if (!started.started) throw new Error('expected a live operation')

    if (procedure === 'cancel') {
      expect(await caller.operations.cancel({ id: started.operation.id })).toMatchObject({
        canceled: true,
      })
      expect(onAction).not.toHaveBeenCalled()
      return
    }

    const input = { id: started.operation.id, actionId: 'recover' }
    const result =
      procedure === 'settleAsk'
        ? await caller.operations.settleAsk(input)
        : await caller.operations.action(input)

    expect(result).toEqual({ handled: true, result: { outcome: 'recovered' } })
    expect(onAction).toHaveBeenCalledWith(
      expect.objectContaining({ actionId: 'recover', mode: 'engine' }),
    )
  })
})

describe('operations.cancel', () => {
  it.each([
    'running',
    'finished',
    'missing',
  ] as const)('requires an admin account even when the operation is %s', async (state) => {
    const { member, operations, registry } = await harness()
    let id = 'op_nope'
    if (state !== 'missing') {
      operations.kinds.register(
        testKind({
          plan: () => ({ steps: [{ id: 'first' }] }),
          runners: {
            first: { ensure: state === 'finished' ? done : blocks, reversible: true },
          },
        }),
      )
      const started = await operations.engine.start('test')
      if (!started.started) throw new Error('expected an operation')
      id = started.operation.id
      await operations.engine.whenSettled(id)
    }
    const before = await registry.sessionStore.operations.get(id)
    const cancel = vi.spyOn(operations.engine, 'cancel')

    await expect(member.operations.cancel({ id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'operation recovery requires an admin account',
    })

    expect(cancel).not.toHaveBeenCalled()
    expect(await registry.sessionStore.operations.get(id)).toEqual(before)
  })

  it('cancels while the step in flight says it is safe', async () => {
    const { caller, operations } = await harness()
    operations.kinds.register(
      testKind({
        plan: () => ({ steps: [{ id: 'first' }] }),
        runners: { first: { ensure: blocks, reversible: true } },
      }),
    )
    const started = await operations.engine.start('test')
    if (!started.started) throw new Error('expected a live operation')

    expect(await caller.operations.cancel({ id: started.operation.id })).toMatchObject({
      canceled: true,
    })
    expect(await caller.operations.active()).toBeNull()
  })

  it('returns a refusal rather than throwing, and names the step', async () => {
    const { caller, operations } = await harness()
    operations.kinds.register(testKind())
    const started = await operations.engine.start('test')
    if (!started.started) throw new Error('expected a live operation')

    // "This can't be canceled now, it will finish or fail" is a sentence the
    // panel renders — so it arrives as a value, not as a 500.
    expect(await caller.operations.cancel({ id: started.operation.id })).toEqual({
      canceled: false,
      refused: 'irreversible',
      step: 'first',
    })
    expect(await caller.operations.active()).not.toBeNull()
  })

  it('refuses an operation that never existed', async () => {
    const { caller } = await harness()
    expect(await caller.operations.cancel({ id: 'op_nope' })).toEqual({
      canceled: false,
      refused: 'not-found',
    })
  })

  it('refuses one that already finished', async () => {
    const { caller, operations } = await harness()
    operations.kinds.register(
      testKind({
        plan: () => ({ steps: [{ id: 'first' }] }),
        runners: { first: { ensure: done } },
      }),
    )
    const started = await operations.engine.start('test')
    if (!started.started) throw new Error('expected a live operation')
    await operations.engine.whenSettled(started.operation.id)

    expect(await caller.operations.cancel({ id: started.operation.id })).toEqual({
      canceled: false,
      refused: 'already-finished',
    })
  })
})
