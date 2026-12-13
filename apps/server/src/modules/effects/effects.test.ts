/**
 * EFFECT RECORDS, THE TRIGGER AND THE SWEEP (ADR 12 D5 E2, POD-6357).
 *
 * Driven through the REAL composed server (`makeOracle`): the commands are
 * registered where `relay.ts` registers them, the runner is the one the server
 * starts, and every assertion reads back what the table and the change log hold.
 * A test that needs to control WHEN the trigger and the sweep run stops the
 * server's runner and drives its own over the same repository.
 */

import { type EffectStatus, mintDeviceId, type UserId } from '@podium/model'
import type { SyncSubmitReply } from '@podium/protocol'
import { fixtureCommitWriter, fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { ApiServices } from '../../api-services'
import {
  EFFECT_RETENTION_MS,
  EffectsRunner,
  SYSTEM_EFFECT_RETENTION_MS,
} from '../../live/effects-runner'
import type { LiveServices } from '../../live/live-services'
import type { SessionStore } from '../../store'
import { settledEffects } from '../../test-support/effects'
import { localRefreshOf } from '../local-refresh'
import { disposeOracles, makeOracle, type Oracle } from '../sessions/oracle-support'
import { appliedReply, changeRows, envelope, submit } from '../sync-write/outbox-test-support'
import { NO_TARGET } from '../sync-write/registry'
import { declareEffectKind } from './declared-kinds'
import type { EffectExecutor, EffectOutcome, EffectRunContext } from './registry'

afterEach(() => disposeOracles())

const KIND = 'test.echo'
const READY_KIND = 'test.ready'
const Input = z.object({ text: z.string() })
type Input = z.infer<typeof Input>

// The test's kinds, declared beside the static table (`declared-kinds.ts`): their request half.
declareEffectKind<Input>({
  kind: KIND,
  input: Input,
  target: async () => NO_TARGET,
  deadlineMs: 60_000,
  publish: (input) => ({ length: input.text.length }),
})
declareEffectKind<Input>({
  kind: READY_KIND,
  input: Input,
  target: async () => NO_TARGET,
  deadlineMs: 60_000,
})

interface Harness {
  readonly o: Oracle
  readonly effects: ApiServices['effects']
  /** The machine process's executors and runner. */
  readonly live: LiveServices['effects']
  readonly runs: string[]
  readonly recovers: string[]
  clock: number
  /** Replaces what the next run answers. */
  outcome: (ctx: EffectRunContext<Input>) => Promise<EffectOutcome>
  recover: ((ctx: EffectRunContext<Input>) => Promise<EffectOutcome>) | undefined
}

async function harness(): Promise<Harness> {
  const h = {
    runs: [] as string[],
    recovers: [] as string[],
    clock: Date.parse('2026-11-04T10:00:00.000Z'),
    outcome: async (): Promise<EffectOutcome> => ({ status: 'succeeded', result: { ok: 1 } }),
    recover: undefined as Harness['recover'],
  } as Partial<Harness> & Pick<Harness, 'runs' | 'recovers' | 'clock' | 'outcome' | 'recover'>
  const o = await makeOracle({ now: () => h.clock })
  const effects = o.reg.services.effects
  const liveEffects = o.reg.live.effects
  if (effects === undefined) throw new Error('the composed server has no effects module')
  const executor: EffectExecutor<Input> = {
    kind: KIND,
    run: async (ctx) => {
      h.runs.push(ctx.record.id)
      return await h.outcome(ctx)
    },
    recover: async (ctx) => {
      h.recovers.push(ctx.record.id)
      if (h.recover === undefined) return { status: 'unknown' }
      return await h.recover(ctx)
    },
  }
  liveEffects.executors.register(executor)
  return Object.assign(h, { o, effects, live: liveEffects }) as Harness
}

/** The server's own runner stopped, and a fresh one the test drives. */
async function manualRunner(h: Harness): Promise<EffectsRunner> {
  await h.live.runner.stop()
  return new EffectsRunner({
    writer: fixtureCommitWriter(),
    repo: h.o.store.effects,
    localRefresh: localRefreshOf(h.o.store),
    registry: h.live.executors,
    now: () => h.clock,
    every: () => () => undefined,
  })
}

const createEnv = (id: string, extra: Record<string, unknown> = {}, mutationId?: string) =>
  envelope(
    'effects.create',
    { id, kind: KIND, target: { kind: 'issue', id: 'iss_x' }, input: { text: 'hello' }, ...extra },
    mutationId ?? `m-${crypto.randomUUID()}`,
  )

const newId = () => mintDeviceId('eff_')

function refusal(reply: SyncSubmitReply) {
  if (reply.outcome !== 'rejected') throw new Error(`expected a refusal: ${JSON.stringify(reply)}`)
  return reply.refusal
}

async function statusOf(h: Harness, id: string): Promise<EffectStatus | undefined> {
  return (await h.o.store.effects.get(id))?.status
}

async function effectRows(h: Harness, id: string) {
  return (await changeRows(h.o)).filter((row) => row.entity === 'effect' && row.entityId === id)
}

describe('creating an effect record', () => {
  it('commits it pending, runs it once after the commit, and settles it as status', async () => {
    const h = await harness()
    const id = newId()
    const env = createEnv(id)
    const reply = appliedReply(await submit(h.o, env))
    expect(reply.result).toEqual({ id, status: 'pending', cancelRequested: false })
    // Transport settlement means sent, not received by the PG listener.
    // Observe the fast path's completed dispatch before checking its log rows.
    await vi.waitFor(async () => {
      await settledEffects(h.o.store, h.live.runner)
      expect(h.runs).toEqual([id])
      const row = await h.o.store.effects.get(id)
      expect(row?.status).toBe('succeeded')
      expect(row?.result).toEqual({ ok: 1 })
      expect(row?.attempts).toBe(1)
    })

    // The create's row carries the command; the status rows carry the record as
    // their cause and no mutationId, so the create's receipt covers only the create.
    const rows = await effectRows(h, id)
    expect(rows[0]?.mutationId).toBe(env.mutationId)
    expect(rows[0]?.causationId).toBe(env.mutationId)
    const statusRows = rows.slice(1)
    expect(statusRows.length).toBeGreaterThan(0)
    for (const r of statusRows) {
      expect(r.causationId).toBe(id)
      expect(r.mutationId ?? undefined).toBeUndefined()
    }
    // The feed carries what the kind publishes of its input, never the input.
    const last = JSON.parse(rows[rows.length - 1]?.payload ?? 'null')
    expect(last.input).toEqual({ length: 5 })
    expect(last.effect.status).toBe('succeeded')
    expect(JSON.stringify(rows.map((r) => r.payload))).not.toContain('hello')
  })

  it('a replay of the same envelope is the same record, run once', async () => {
    const h = await harness()
    const id = newId()
    const env = createEnv(id)
    appliedReply(await submit(h.o, env))
    expect(appliedReply(await submit(h.o, env)).replayed).toBe(true)
    await settledEffects(h.o.store, h.live.runner)
    expect(h.runs).toEqual([id])
  })

  it('refuses an existing id under a new command, an unserved kind, a bad input and a bad id', async () => {
    const h = await harness()
    const id = newId()
    appliedReply(await submit(h.o, createEnv(id)))
    expect(refusal(await submit(h.o, createEnv(id)))).toEqual({ kind: 'conflict' })
    expect(refusal(await submit(h.o, createEnv(newId(), { kind: 'test.nobody' })))).toEqual({
      kind: 'unauthorized',
    })
    expect(refusal(await submit(h.o, createEnv(newId(), { input: { text: 3 } })))).toEqual({
      kind: 'invalid',
      details: ['input.text'],
    })
    expect(refusal(await submit(h.o, createEnv('POD-6241'))).kind).toBe('invalid')
  })

  it('a write that rolls back dispatches nothing', async () => {
    const h = await harness()
    const seen: string[] = []
    localRefreshOf(h.o.store).on(['effect'], (change) => {
      if (!('all' in change)) seen.push(...change.ids)
    })
    const id = newId()
    await expect(
      h.o.store.transact(async () => {
        await h.o.store.effects.insert(
          fixtureWriteScope(),
          {
            id,
            kind: KIND,
            target: { kind: 'issue', id: 'iss_x' },
            input: { text: 'x' },
            deadlineAt: undefined,
            createdBy: null,
          },
          h.clock,
        )
        throw new Error('roll back')
      }),
    ).rejects.toThrow('roll back')
    await settledEffects(h.o.store, h.live.runner)
    expect(seen).toEqual([])
    expect(h.runs).toEqual([])
    expect(await h.o.store.effects.get(id)).toBeUndefined()
    // The control: the same write, committed, is announced and run.
    const committed = newId()
    appliedReply(await submit(h.o, createEnv(committed)))
    // The Postgres sender can settle before its notification reaches this process.
    await vi.waitFor(() => expect(seen).toContain(committed))
    await settledEffects(h.o.store, h.live.runner)
    expect(seen).toContain(committed)
    expect(h.runs).toEqual([committed])
  })
})

describe('the trigger runs a record exactly once', () => {
  it('two triggers racing for one pending record run the executor once', async () => {
    const h = await harness()
    const a = await manualRunner(h)
    const b = new EffectsRunner({
      writer: fixtureCommitWriter(),
      repo: h.o.store.effects,
      localRefresh: localRefreshOf(h.o.store),
      registry: h.live.executors,
      now: () => h.clock,
      every: () => () => undefined,
    })
    const id = newId()
    appliedReply(await submit(h.o, createEnv(id)))
    expect(await statusOf(h, id)).toBe('pending')
    await Promise.all([a.sweep(), b.sweep(), a.sweep()])
    await Promise.all([a.idle(), b.idle()])
    expect(h.runs).toEqual([id])
    expect(await statusOf(h, id)).toBe('succeeded')
  })
})

describe('runNow (POD-8400)', () => {
  it('runs a pending record and resolves once it settled', async () => {
    const h = await harness()
    const runner = await manualRunner(h)
    const id = newId()
    appliedReply(await submit(h.o, createEnv(id)))
    await runner.runNow(id)
    expect(h.runs).toEqual([id])
    expect(await statusOf(h, id)).toBe('succeeded')
  })

  it('joins the dispatch already under way: one run, and it resolves after that run settled', async () => {
    const h = await harness()
    const runner = await manualRunner(h)
    const id = newId()
    appliedReply(await submit(h.o, createEnv(id)))
    let finish: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      finish = resolve
    })
    h.outcome = async () => {
      await held
      return { status: 'succeeded', result: { ok: 1 } }
    }
    const swept = runner.sweep()
    await expect.poll(() => h.runs.length).toBe(1)
    let joined = false
    const now = runner.runNow(id).then(() => {
      joined = true
    })
    // A runNow that did not join would have returned by now: the run is still held.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(joined).toBe(false)
    finish()
    await now
    expect(await statusOf(h, id)).toBe('succeeded')
    await swept
    await runner.idle()
    expect(h.runs).toEqual([id])
  })

  it('a record that already ended is not run again', async () => {
    const h = await harness()
    const runner = await manualRunner(h)
    const id = newId()
    appliedReply(await submit(h.o, createEnv(id)))
    await runner.runNow(id)
    await runner.runNow(id)
    expect(h.runs).toEqual([id])
  })
})

describe('the recovery sweep', () => {
  it('re-dispatches a pending record whose trigger was lost', async () => {
    const h = await harness()
    const runner = await manualRunner(h)
    const id = newId()
    appliedReply(await submit(h.o, createEnv(id)))
    expect(h.runs).toEqual([])
    await runner.sweep()
    await runner.idle()
    expect(h.runs).toEqual([id])
  })

  it('a record left running by a crash is checked, not run again: done is succeeded', async () => {
    const h = await harness()
    const runner = await manualRunner(h)
    const id = newId()
    appliedReply(await submit(h.o, createEnv(id)))
    // The server claimed it and stopped before it could say how it ended.
    expect((await h.o.store.effects.claim(fixtureWriteScope(), id, h.clock))?.status).toBe(
      'running',
    )
    h.recover = async () => ({ status: 'succeeded', result: { found: true } })
    await runner.sweep()
    await runner.idle()
    expect(h.runs).toEqual([])
    expect(h.recovers).toEqual([id])
    expect((await h.o.store.effects.get(id))?.result).toEqual({ found: true })
    expect(await statusOf(h, id)).toBe('succeeded')
  })

  it('a record left running that the executor cannot check ends unknown', async () => {
    const h = await harness()
    const runner = await manualRunner(h)
    const id = newId()
    appliedReply(await submit(h.o, createEnv(id)))
    await h.o.store.effects.claim(fixtureWriteScope(), id, h.clock)
    await runner.sweep()
    await runner.idle()
    expect(h.runs).toEqual([])
    const row = await h.o.store.effects.get(id)
    expect(row?.status).toBe('unknown')
    expect(row?.error?.code).toBe('lost-track')
  })

  it('a record past its deadline expires and never runs', async () => {
    const h = await harness()
    const runner = await manualRunner(h)
    const id = newId()
    appliedReply(await submit(h.o, createEnv(id, { deadlineMs: 1_000 })))
    h.clock += 1_001
    await runner.sweep()
    await runner.idle()
    expect(h.runs).toEqual([])
    const row = await h.o.store.effects.get(id)
    expect(row?.status).toBe('expired')
    expect(row?.error?.code).toBe('deadline')
  })

  it('prunes ended records after the retention window, but keeps failed and unknown', async () => {
    const h = await harness()
    const runner = await manualRunner(h)
    const ok = newId()
    const bad = newId()
    appliedReply(await submit(h.o, createEnv(ok)))
    await runner.sweep()
    await runner.idle()
    h.outcome = async () => ({ status: 'failed', error: { code: 'nope', message: 'no' } })
    appliedReply(await submit(h.o, createEnv(bad)))
    await runner.sweep()
    await runner.idle()
    h.clock += EFFECT_RETENTION_MS + 1
    await runner.sweep()
    expect((await h.o.store.effects.get(ok))?.deletedAt).toBeDefined()
    expect((await h.o.store.effects.get(bad))?.deletedAt).toBeUndefined()
    expect((await effectRows(h, ok)).at(-1)?.op).toBe('remove')
    // The tombstone is deleted once it has been off the feed for the window.
    h.clock += EFFECT_RETENTION_MS + 1
    await runner.sweep()
    expect(await h.o.store.effects.get(ok)).toBeUndefined()
  })

  it("deletes the server's own ended scans after their short retention, keeping each machine's newest succeeded one (POD-6970)", async () => {
    const h = await harness()
    const runner = await manualRunner(h)
    const repo = h.o.store.effects
    const scope = fixtureWriteScope()
    const person = 'usr_asker' as UserId
    // One ended `machine.scan` record, created and settled at the clock's time.
    const scan = async (
      machine: string,
      status: 'succeeded' | 'failed',
      createdBy: UserId | null = null,
    ) => {
      const id = newId()
      h.clock += 1_000
      await repo.insert(
        scope,
        {
          id,
          kind: 'machine.scan',
          target: { kind: 'machine', id: machine },
          input: { machineId: machine },
          deadlineAt: undefined,
          createdBy,
        },
        h.clock,
      )
      await repo.claim(scope, id, h.clock)
      await repo.settle(
        scope,
        id,
        status,
        status === 'failed'
          ? { error: { code: 'unreachable', message: 'no daemon' } }
          : { result: { repos: [machine] } },
        h.clock,
      )
      return id
    }
    const asked = await scan('mch_one', 'succeeded', person)
    const older = await scan('mch_one', 'succeeded')
    const failed = await scan('mch_one', 'failed')
    const newest = await scan('mch_one', 'succeeded')
    const only = await scan('mch_two', 'succeeded')
    h.clock += SYSTEM_EFFECT_RETENTION_MS - 10_000
    await runner.sweep()
    // Inside the window every record stays.
    for (const id of [asked, older, failed, newest, only]) expect(await repo.get(id)).toBeDefined()
    h.clock += 10_001
    await runner.sweep()
    await runner.idle()
    // Deleted outright: the server's older succeeded scan and its failed one.
    expect(await repo.get(older)).toBeUndefined()
    expect(await repo.get(failed)).toBeUndefined()
    // Each machine's last scan stays, and is what the picker reads.
    expect((await repo.get(newest))?.deletedAt).toBeUndefined()
    expect((await repo.get(only))?.deletedAt).toBeUndefined()
    expect(
      (await repo.newestOnTarget('machine.scan', { kind: 'machine', id: 'mch_one' }, 'succeeded'))
        ?.id,
    ).toBe(newest)
    // A scan a person asked for is on the feed: it keeps the feed's retention.
    expect((await repo.get(asked))?.deletedAt).toBeUndefined()
    // No device held the server's scans, so their deletion is on no record.
    for (const id of [older, failed, newest, only]) expect(await effectRows(h, id)).toEqual([])
  })

  it("drains a backlog of the server's own ended scans a batch per write, ten batches a sweep (POD-7031)", async () => {
    const h = await harness()
    const runner = await manualRunner(h)
    const repo = h.o.store.effects
    const scope = fixtureWriteScope()
    const BACKLOG = 1_150
    await h.o.store.transact(async () => {
      for (let at = 0; at < BACKLOG; at++) {
        const t = h.clock - 2 * SYSTEM_EFFECT_RETENTION_MS + at
        const id = `eff_backlog_${String(at).padStart(5, '0')}`
        await repo.insert(
          scope,
          {
            id,
            kind: 'machine.scan',
            target: { kind: 'machine', id: 'mch_one' },
            input: {},
            deadlineAt: undefined,
            createdBy: null,
          },
          t,
        )
        await repo.claim(scope, id, t)
        await repo.settle(scope, id, 'succeeded', { result: {} }, t)
      }
    })
    const left = async () => {
      let n = 0
      for await (const page of repo.livePages())
        n += page.filter((row) => row.kind === 'machine.scan').length
      return n
    }
    const purge = vi.spyOn(h.o.store.effects, 'purgeOffFeedFinished')
    const batches = async () =>
      await Promise.all(purge.mock.results.map(async (result) => await result.value))

    await runner.sweep()
    // Ten writes of a hundred each; the rest waits for the next sweep.
    expect(await batches()).toEqual(Array(10).fill(100))
    expect(await left()).toBe(BACKLOG - 1_000)
    purge.mockClear()
    await runner.sweep()
    // A short batch ends the drain; the machine's newest succeeded scan stays.
    expect(await batches()).toEqual([100, BACKLOG - 1_000 - 100 - 1])
    expect(await left()).toBe(1)
    expect(
      (
        await h.o.store.effects.newestOnTarget(
          'machine.scan',
          { kind: 'machine', id: 'mch_one' },
          'succeeded',
        )
      )?.id,
    ).toBe(`eff_backlog_${String(BACKLOG - 1).padStart(5, '0')}`)
  })
})

describe('cancel and dismiss', () => {
  it('cancel before the start ends it cancelled; it never runs', async () => {
    const h = await harness()
    const runner = await manualRunner(h)
    const id = newId()
    appliedReply(await submit(h.o, createEnv(id)))
    const reply = appliedReply(await submit(h.o, envelope('effects.cancel', { id }, 'c-1')))
    expect(reply.result).toEqual({ id, status: 'cancelled', cancelRequested: true })
    await runner.sweep()
    await runner.idle()
    expect(h.runs).toEqual([])
  })

  it('cancel while running reaches the executor, which ends it cancelled', async () => {
    const h = await harness()
    let started: () => void = () => undefined
    const running = new Promise<void>((resolve) => {
      started = resolve
    })
    h.outcome = async (ctx) => {
      started()
      await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve()))
      expect(await ctx.cancelRequested()).toBe(true)
      return { status: 'cancelled' }
    }
    const id = newId()
    appliedReply(await submit(h.o, createEnv(id)))
    await running
    appliedReply(await submit(h.o, envelope('effects.cancel', { id }, 'c-2')))
    await settledEffects(h.o.store, h.live.runner)
    expect(await statusOf(h, id)).toBe('cancelled')
  })

  it('dismiss takes an ended record off the feed, and refuses one still pending', async () => {
    const h = await harness()
    const runner = await manualRunner(h)
    const id = newId()
    appliedReply(await submit(h.o, createEnv(id)))
    expect(refusal(await submit(h.o, envelope('effects.dismiss', { id }, 'd-1')))).toEqual({
      kind: 'conflict',
    })
    await runner.sweep()
    await runner.idle()
    appliedReply(await submit(h.o, envelope('effects.dismiss', { id }, 'd-2')))
    expect((await effectRows(h, id)).at(-1)?.op).toBe('remove')
  })
})

describe('an executor that throws', () => {
  it('ends unknown, never retried silently', async () => {
    const h = await harness()
    h.outcome = async () => {
      throw new Error('socket closed mid-merge')
    }
    const id = newId()
    appliedReply(await submit(h.o, createEnv(id)))
    await vi.waitFor(async () => {
      await settledEffects(h.o.store, h.live.runner)
      const row = await h.o.store.effects.get(id)
      expect(row?.status).toBe('unknown')
      expect(row?.error?.code).toBe('executor-error')
    })
    await h.live.runner.sweep()
    await settledEffects(h.o.store, h.live.runner)
    expect(h.runs).toEqual([id])
  })
})

describe('an executor that is not ready yet (POD-6398)', () => {
  async function readyHarness() {
    const h = await harness()
    const state = { ready: false, runs: [] as string[] }
    h.live.executors.register<Input>({
      kind: READY_KIND,
      ready: () => state.ready,
      run: async (ctx) => {
        state.runs.push(ctx.record.id)
        return { status: 'succeeded' }
      },
    })
    const runner = await manualRunner(h)
    const create = (id: string) =>
      envelope(
        'effects.create',
        { id, kind: READY_KIND, target: { kind: 'issue', id: 'iss_x' }, input: { text: 'hi' } },
        `m-${crypto.randomUUID()}`,
      )
    return { h, state, runner, create }
  }

  it('stays pending, unclaimed, until it is ready; then a poke runs it once', async () => {
    const { h, state, runner, create } = await readyHarness()
    const id = newId()
    appliedReply(await submit(h.o, create(id)))
    await runner.sweep()
    await runner.idle()
    expect(state.runs).toEqual([])
    expect(await h.o.store.effects.get(id)).toMatchObject({ status: 'pending', attempts: 0 })

    state.ready = true
    await runner.poke(READY_KIND)
    await runner.poke(READY_KIND)
    await runner.idle()
    expect(state.runs).toEqual([id])
    expect(await statusOf(h, id)).toBe('succeeded')
  })

  it('a record that is never ready expires at its deadline and never runs', async () => {
    const { h, state, runner, create } = await readyHarness()
    const id = newId()
    appliedReply(await submit(h.o, create(id)))
    await runner.poke(READY_KIND)
    h.clock += 60_001
    await runner.sweep()
    await runner.idle()
    expect(state.runs).toEqual([])
    expect(await h.o.store.effects.get(id)).toMatchObject({
      status: 'expired',
      error: { code: 'deadline' },
    })
  })
})

describe('an executor whose work outlives its run (POD-6358)', () => {
  it('publishes a result while running, beside its stage', async () => {
    const h = await harness()
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let staged: () => void = () => undefined
    const stagedOnce = new Promise<void>((resolve) => {
      staged = resolve
    })
    h.outcome = async (ctx) => {
      await ctx.stage('first', { operationId: 'op_1' })
      staged()
      await held
      await ctx.stage('second')
      return { status: 'succeeded', result: { operationId: 'op_1', done: true } }
    }
    const id = newId()
    appliedReply(await submit(h.o, createEnv(id)))
    await stagedOnce
    const running = await h.o.store.effects.get(id)
    expect(running?.status).toBe('running')
    expect(running?.stage).toBe('first')
    expect(running?.result).toEqual({ operationId: 'op_1' })
    const onFeed = JSON.parse((await effectRows(h, id)).at(-1)?.payload ?? 'null')
    expect(onFeed.effect).toMatchObject({ status: 'running', stage: 'first' })
    expect(onFeed.result).toEqual({ operationId: 'op_1' })
    release()
    await settledEffects(h.o.store, h.live.runner)
    const row = await h.o.store.effects.get(id)
    // A stage without a result keeps the result it had.
    expect(row?.result).toEqual({ operationId: 'op_1', done: true })
    expect(row?.status).toBe('succeeded')
  })

  it('a run that answers running leaves the record running, and the next boot recovers it', async () => {
    const h = await harness()
    let started: () => void = () => undefined
    const running = new Promise<void>((resolve) => {
      started = resolve
    })
    h.outcome = async (ctx) => {
      await ctx.stage('waiting', { operationId: 'op_9' })
      started()
      await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve()))
      // Not a cancel: this process is stopping, and the work carries on without it.
      expect(await ctx.cancelRequested()).toBe(false)
      return { status: 'running' }
    }
    const id = newId()
    appliedReply(await submit(h.o, createEnv(id)))
    await running
    await h.live.runner.stop()
    const left = await h.o.store.effects.get(id)
    expect(left?.status).toBe('running')
    expect(left?.finishedAt).toBeUndefined()
    expect(left?.result).toEqual({ operationId: 'op_9' })

    // The successor's sweep hands it to the kind's recovery, which finds it done.
    h.recover = async (ctx) => ({
      status: 'succeeded',
      result: { ...(ctx.record.result as object), found: true },
    })
    const successor = new EffectsRunner({
      writer: fixtureCommitWriter(),
      repo: h.o.store.effects,
      localRefresh: localRefreshOf(h.o.store),
      registry: h.live.executors,
      now: () => h.clock,
      every: () => () => undefined,
    })
    await successor.sweep()
    await successor.idle()
    expect(h.recovers).toEqual([id])
    expect(h.runs).toEqual([id])
    const row = await h.o.store.effects.get(id)
    expect(row?.status).toBe('succeeded')
    expect(row?.result).toEqual({ operationId: 'op_9', found: true })
  })
})

describe('effect records are written only inside their commit (ADR 12 D9)', () => {
  it('a store writer without the commit scope does not typecheck', () => {
    const typeOnly = async (store: SessionStore) => {
      // @ts-expect-error an effect record is written with its commit's scope
      await store.effects.claim('eff_x', 0)
      // @ts-expect-error a settlement too
      await store.effects.settle('eff_x', 'succeeded', {}, 0)
      // @ts-expect-error a sweep too
      await store.effects.expireDue(0, 10)
    }
    void typeOnly
  })
})

describe('an effect write that changes nothing logs nothing (POD-6769)', () => {
  // The effect kind names its records after the write, with no compare: what
  // keeps an unchanged write off the log is that the repository's statements
  // return only the rows they changed. The scan bug of 2026-11-09 was an
  // effect row rewritten, and so logged, on every poll.
  it('a claim that takes no row and sweeps with nothing due append no row', async () => {
    const h = await harness()
    const id = newId()
    appliedReply(await submit(h.o, createEnv(id)))
    await vi.waitFor(async () => {
      await settledEffects(h.o.store, h.live.runner)
      expect(await statusOf(h, id)).toBe('succeeded')
    })
    await h.live.runner.stop()
    expect(await statusOf(h, id)).toBe('succeeded')

    const repo = h.o.store.effects
    const scope = fixtureWriteScope()
    const before = await changeRows(h.o)
    // The record is settled: it cannot be claimed, staged or cancelled again,
    // and nothing is due or old enough to sweep.
    expect(await repo.claim(scope, id, h.clock)).toBeUndefined()
    expect(await repo.setStage(scope, id, 'late', h.clock)).toBeUndefined()
    expect(await repo.requestCancel(scope, id, h.clock)).toBeUndefined()
    expect(await repo.expireDue(scope, h.clock, 100)).toEqual([])
    expect(await repo.pruneFinished(scope, h.clock - EFFECT_RETENTION_MS, h.clock, 100)).toEqual([])
    expect(await changeRows(h.o)).toEqual(before)

    // A write that does change the record logs it once: its tombstone is the
    // record's remove.
    expect(await repo.tombstone(scope, id, h.clock)).toBeDefined()
    const after = (await changeRows(h.o)).slice(before.length)
    expect(after.map((row) => [row.entity, row.entityId, row.op])).toEqual([
      ['effect', id, 'remove'],
    ])
    // And tombstoning it again changes nothing.
    expect(await repo.tombstone(scope, id, h.clock)).toBeUndefined()
    expect(await changeRows(h.o)).toHaveLength(before.length + 1)
  })
})
