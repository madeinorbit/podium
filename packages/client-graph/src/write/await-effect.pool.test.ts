/**
 * WAITING FOR AN EFFECT RECORD TO END (POD-6523), through the production pool
 * wiring (`createRuntimeWorklistPool`) over the real feed: the helper reads the
 * pool's own `EffectModel`, waits for a record the pool does not hold yet, and
 * resolves only on a terminal status.
 */

import type { ReplicaAddressedBatch, ReplicaKind } from '@podium/client-core/replica'
import { SESSION_CONFIGURE_KIND } from '@podium/client-core/spawn-agent'
import { fixtureRoot } from '@podium/client-core/test-support/command-hooks'
import { asSessionId, type EffectStatus } from '@podium/model'
import { runInAction } from 'mobx'
import { describe, expect, it } from 'vitest'
import { here } from '../lookup'
import { createRuntimeWorklistPool, type WorklistRuntime } from '../runtime-pool'
import { awaitAnswer, awaitEffect } from './await-effect'
import { stopTurn } from './stop-turn'

const EFFECT = 'eff_00000000-0000-4000-8000-0000000000ee'
const stamp = '2026-11-06T12:00:00.000Z'

type Row = Readonly<Record<string, unknown>>

function configureRecord(status: EffectStatus, result?: unknown): Row {
  return {
    id: EFFECT,
    kind: SESSION_CONFIGURE_KIND,
    target: { kind: 'session', id: '00000000-0000-4000-8000-0000000000aa' },
    input: { model: 'claude-sonnet-5-5' },
    ...(result !== undefined ? { result } : {}),
    cancelRequested: false,
    effect: { status, attempts: status === 'pending' ? 0 : 1 },
    createdBy: 'u-1',
    createdAt: stamp,
    updatedAt: stamp,
    revision: 1,
  }
}

function runtime() {
  const rows = new Map<ReplicaKind, Map<string, Row>>([
    ['sessions', new Map()],
    ['effects', new Map()],
  ])
  const addressed: ((batch: ReplicaAddressedBatch) => void)[] = []
  const rt = {
    principal: { userId: 'u-1' },
    readLocal: (key: string) => (key === 'repos' ? [] : null),
    onLocals: () => () => {},
    replica: {
      rows: (kind: ReplicaKind) => [...(rows.get(kind)?.values() ?? [])],
      row: (kind: ReplicaKind, id: string) => rows.get(kind)?.get(id),
      subscribeAddressedBatch(listener: (batch: ReplicaAddressedBatch) => void) {
        addressed.push(listener)
        return () => {
          addressed.splice(addressed.indexOf(listener), 1)
        }
      },
    },
    outbox: {
      pending: () => [],
      awaiting: () => [],
      deadLetters: () => [],
      subscribe: () => () => {},
      enqueue: async () => {},
    },
    subscribeOutboxOutcomes: () => () => {},
    attachPoolWriter: () => () => {},
    spawnNotices: { error: () => {}, info: () => {} },
  }
  const handle = createRuntimeWorklistPool(fixtureRoot(rt) as unknown as WorklistRuntime)
  return {
    pool: handle.pool,
    record(value: Row) {
      rows.get('effects')!.set(EFFECT, value)
      const batch: ReplicaAddressedBatch = {
        type: 'update',
        rows: [{ kind: 'effects', id: EFFECT }],
      }
      for (const listener of [...addressed]) listener(batch)
    },
    dispose: () => handle.dispose(),
  }
}

/** The feed publishes on a microtask; let it. */
const published = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('awaitEffect (POD-6523)', () => {
  it('waits for a record the pool does not hold yet, past pending and running, to its end', async () => {
    const rt = runtime()
    try {
      let settled = false
      const ending = awaitEffect(rt.pool, EFFECT).then((effect) => {
        settled = true
        return effect
      })
      await published()
      expect(settled).toBe(false)
      rt.record(configureRecord('pending'))
      await published()
      expect(settled).toBe(false)
      rt.record(configureRecord('running'))
      await published()
      expect(settled).toBe(false)
      rt.record(configureRecord('succeeded', { ok: true, effective: 'now' }))
      const effect = await ending
      // The pool's own model: the one copy every other reader sees.
      expect(effect).toBe(runInAction(() => here(rt.pool.model('effect', EFFECT))))
      expect(runInAction(() => [effect.status, effect.result])).toEqual([
        'succeeded',
        { ok: true, effective: 'now' },
      ])
    } finally {
      rt.dispose()
    }
  })

  it('resolves at once for a record that has already ended, failures included', async () => {
    const rt = runtime()
    try {
      rt.record(configureRecord('failed', { reason: 'refused' }))
      await published()
      const effect = await awaitEffect(rt.pool, EFFECT)
      expect(runInAction(() => effect.status)).toBe('failed')
    } finally {
      rt.dispose()
    }
  })

  it("stops waiting when the caller's signal aborts", async () => {
    const rt = runtime()
    try {
      const abort = new AbortController()
      const ending = awaitEffect(rt.pool, EFFECT, { signal: abort.signal })
      abort.abort(new Error('left the screen'))
      await expect(ending).rejects.toThrow()
    } finally {
      rt.dispose()
    }
  })
})

describe('awaitAnswer (POD-6415)', () => {
  it("reads the delivery's own reply off the record: delivered, or not with its reason", async () => {
    const rt = runtime()
    try {
      const ending = awaitAnswer(rt.pool, EFFECT)
      rt.record(configureRecord('succeeded', { ok: true }))
      expect(await ending).toEqual({ ok: true })
      rt.record(
        configureRecord('failed', {
          ok: false,
          reason: 'delivery-failed',
          detail: 'the menu went away',
        }),
      )
      await published()
      expect(await awaitAnswer(rt.pool, EFFECT)).toEqual({
        ok: false,
        reason: 'the menu went away',
      })
    } finally {
      rt.dispose()
    }
  })

  it('says why when a record ended with no reply (expired before it ran)', async () => {
    const rt = runtime()
    try {
      rt.record({
        ...configureRecord('expired'),
        effect: { status: 'expired', attempts: 0, error: { code: 'expired', message: 'too late' } },
      })
      await published()
      expect(await awaitAnswer(rt.pool, EFFECT)).toEqual({ ok: false, reason: 'too late' })
    } finally {
      rt.dispose()
    }
  })

  it('gives up when no word comes, saying so rather than claiming either way', async () => {
    const rt = runtime()
    try {
      const abort = new AbortController()
      const ending = awaitAnswer(rt.pool, EFFECT, { signal: abort.signal })
      abort.abort()
      expect(await ending).toMatchObject({ ok: false, reason: expect.stringMatching(/No word/) })
    } finally {
      rt.dispose()
    }
  })
})

/** The one rule for the web's and the phone's Stop (POD-9602). */
describe('stopTurn', () => {
  const SESSION = asSessionId('00000000-0000-4000-8000-0000000000aa')
  const press = async (...ends: [status: EffectStatus, result?: unknown][]) => {
    const rt = runtime()
    try {
      const calls: unknown[] = []
      const stopping = stopTurn(
        rt.pool,
        async (sessionId, args) => {
          calls.push([sessionId, args])
          return EFFECT
        },
        { turnStartedAt: stamp },
        SESSION,
        'msg_1',
      )
      for (const [status, result] of ends) {
        await published()
        rt.record({ ...configureRecord(status, result), kind: 'session.interrupt' })
      }
      expect(calls.length === 0 ? undefined : calls).toEqual([
        [SESSION, { turn: stamp, messageId: 'msg_1' }],
      ])
      return await stopping
    } finally {
      rt.dispose()
    }
  }

  it('names the turn on screen and the message, and answers once the stop ended', async () => {
    expect(await press(['running'], ['succeeded', { ended: 'stopped' }])).toBe(true)
    expect(await press(['succeeded', { ended: 'requested', requested: 'retraction' }])).toBe(true)
  })

  it('a stop that stopped nothing answers false', async () => {
    expect(await press(['succeeded', { ended: 'already' }])).toBe(false)
    expect(await press(['failed'])).toBe(false)
    expect(await press(['cancelled'])).toBe(false)
  })

  it('a stop with no answer in time answers false, and a refused write rejects', async () => {
    const rt = runtime()
    try {
      const signal = AbortSignal.timeout(20)
      expect(
        await stopTurn(rt.pool, async () => EFFECT, undefined, SESSION, undefined, { signal }),
      ).toBe(false)
      await expect(
        stopTurn(
          rt.pool,
          async () => {
            throw new Error('offline outbox full')
          },
          undefined,
          SESSION,
        ),
      ).rejects.toThrow('offline outbox full')
    } finally {
      rt.dispose()
    }
  })
})
