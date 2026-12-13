/** Test-only effect executor and control port for real Core processes. */
import { fixtureCommitWriter, fixtureWriteScope } from '@podium/sync/testing'
import { z } from 'zod'
import { EffectsRunner } from '../live/effects-runner'
import type { SessionRegistry } from '../live/relay'
import { awaitEffectSettled } from '../modules/effects/await'
import { effectKinds } from '../modules/effects/kind-table'
import { defineEffectKind, type EffectKind } from '../modules/effects/kinds'
import { EffectExecutorRegistry } from '../modules/effects/registry'
import { localRefreshOf } from '../modules/local-refresh'
import { NO_TARGET } from '../modules/sync-write/registry'
import type { SessionStore } from '../store'

export const TEST_EFFECT_KIND = 'test.core-effect'
export type CoreEffectOp =
  | { op: 'create'; effectId: string; waitForCancel?: boolean; offFeed?: boolean }
  | { op: 'get'; effectId: string }
  | { op: 'cancel'; effectId: string }
  | { op: 'settle'; effectId: string }
  | { op: 'await'; effectId: string; timeoutMs: number }
  | { op: 'diagnostics' }
  | { op: 'logged' }

export async function createCoreTestEffect(
  store: SessionStore,
  effectId: string,
  waitForCancel = false,
  offFeed = false,
): Promise<void> {
  await store.effects.insert(
    fixtureWriteScope(),
    {
      id: effectId,
      kind: offFeed ? 'machine.scan' : TEST_EFFECT_KIND,
      target: offFeed
        ? { kind: 'machine', id: 'mac_core_test' }
        : { kind: 'issue', id: 'iss_core_test' },
      input: { waitForCancel },
      deadlineAt: undefined,
      createdBy: null,
    },
    Date.now(),
  )
}

/**
 * The fixture controls which processes hold the executor. The server's ordinary runner is
 * stopped; this is the same runner, repository and local refresh with one test-only kind.
 * It registers the executor BEFORE start, including when a Core process is restarted.
 */
export async function coreTestEffects(registry: SessionRegistry, execute: boolean) {
  const store = registry.sessionStore
  await registry.live.effects?.runner.stop()
  const refreshed: string[] = []
  const offRefresh = localRefreshOf(store).on(['effect'], (change) => {
    if (!('all' in change)) refreshed.push(...change.ids)
  })
  const runs: string[] = []
  const aborted: string[] = []
  let waiting = 0
  const executors = new EffectExecutorRegistry()
  // The test kinds' request halves: the input the runner parses before a run.
  const testKinds = new Map<string, EffectKind>(
    [TEST_EFFECT_KIND, 'machine.scan'].map((kind) => [
      kind,
      defineEffectKind({
        kind,
        input: z.object({ waitForCancel: z.boolean() }),
        target: async () => NO_TARGET,
        deadlineMs: 60_000,
      }) as EffectKind,
    ]),
  )
  for (const kind of testKinds.keys())
    executors.register<{ waitForCancel: boolean }>({
      kind,
      run: async (ctx) => {
        runs.push(ctx.record.id)
        if (ctx.input.waitForCancel) {
          await new Promise<void>((resolve) => {
            ctx.signal.addEventListener('abort', () => resolve(), { once: true })
            if (ctx.signal.aborted) resolve()
          })
          if (ctx.stopped.aborted) return { status: 'running' }
          aborted.push(ctx.record.id)
          return { status: 'cancelled' }
        }
        return { status: 'succeeded', result: { pid: process.pid } }
      },
    })
  const localRefresh = localRefreshOf(store)
  const runner = new EffectsRunner({
    repo: store.effects,
    localRefresh,
    writer: fixtureCommitWriter(),
    registry: executors,
    kinds: { get: (kind) => testKinds.get(kind) ?? effectKinds.get(kind) },
    now: Date.now,
  })
  if (execute) runner.start()
  await runner.idle()
  await localRefresh.settled()
  return {
    close: async () => {
      offRefresh()
      await runner.stop()
    },
    async run(op: CoreEffectOp): Promise<unknown> {
      if (op.op === 'diagnostics') return { runs, aborted, waiting, refreshed }
      if (op.op === 'logged')
        return (await store.sync.changeRefsInRange(0, Number.MAX_SAFE_INTEGER, 1000))
          .filter((row) => row.entity === 'effect')
          .map((row) => row.entityId)
      if (op.op === 'create') {
        await createCoreTestEffect(store, op.effectId, op.waitForCancel, op.offFeed)
        return null
      }
      if (op.op === 'get') return (await store.effects.get(op.effectId)) ?? null
      if (op.op === 'cancel') {
        await store.effects.requestCancel(fixtureWriteScope(), op.effectId, Date.now())
        return null
      }
      if (op.op === 'settle') {
        await store.effects.claim(fixtureWriteScope(), op.effectId, Date.now())
        return await store.effects.settle(
          fixtureWriteScope(),
          op.effectId,
          'succeeded',
          {},
          Date.now(),
        )
      }
      waiting++
      try {
        return (
          (await awaitEffectSettled(
            { repo: store.effects, localRefresh },
            op.effectId,
            op.timeoutMs,
          )) ?? null
        )
      } finally {
        waiting--
      }
    },
  }
}
