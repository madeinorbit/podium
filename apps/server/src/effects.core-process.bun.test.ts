/** Effect starts, cancellation and waits follow writes made by any Core process. */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { EffectRow } from './store/effects'
import { startCoreTestCluster } from './test-support/core-test-cluster'

type Cluster = Awaited<ReturnType<typeof startCoreTestCluster>>
interface Diagnostics {
  runs: string[]
  aborted: string[]
  refreshed: string[]
  waiting: number
}
const diagnostics = async (c: Cluster, process: number) =>
  (await c.effect(process, { op: 'diagnostics' })) as Diagnostics
const record = async (c: Cluster, process: number, effectId: string) =>
  (await c.effect(process, { op: 'get', effectId })) as EffectRow | null

async function until<T>(read: () => Promise<T | undefined>, withinMs = 2_000): Promise<T> {
  const started = Date.now()
  do {
    const value = await read()
    if (value !== undefined) return value
    await delay(10)
  } while (Date.now() - started < withinMs)
  throw new Error(`effect did not reach its expected state within ${withinMs} ms`)
}
const succeeded = async (c: Cluster, process: number, id: string) => {
  let last: EffectRow | null = null
  try {
    return await until(async () => {
      last = await record(c, process, id)
      return last?.status === 'succeeded' ? last : undefined
    })
  } catch (error) {
    // The record as last read says why it never succeeded (its status and error).
    throw new Error(`${(error as Error).message}; last read: ${JSON.stringify(last)}`)
  }
}

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: another process starts, cancels and finishes an effect promptly; restart sweeps pending work`, async () => {
    const c = await startCoreTestCluster(engine, {
      // Neither process runs a background job lane or the ordinary effects runner.
      // Only process 1 holds the controlled executor, using the production runner and feed.
      roles: { 0: 'api,machine', 1: 'api,machine' },
      effectExecutors: [1],
      wakeUpPollMs: 60_000,
    })
    try {
      let at = Date.now()
      await c.effect(0, { op: 'create', effectId: 'eff_cross_start' })
      const ran = await succeeded(c, 0, 'eff_cross_start')
      expect(Date.now() - at).toBeLessThan(2_000)
      expect(ran.result).toEqual({ pid: c.route(1).pid })

      await c.effect(0, { op: 'create', effectId: 'eff_cross_cancel', waitForCancel: true })
      await until(
        async () => (await diagnostics(c, 1)).runs.includes('eff_cross_cancel') || undefined,
      )
      at = Date.now()
      await c.effect(0, { op: 'cancel', effectId: 'eff_cross_cancel' })
      await until(
        async () => (await diagnostics(c, 1)).aborted.includes('eff_cross_cancel') || undefined,
      )
      expect(Date.now() - at).toBeLessThan(2_000)
      await until(
        async () => (await record(c, 0, 'eff_cross_cancel'))?.status === 'cancelled' || undefined,
      )

      await c.effect(0, { op: 'create', effectId: 'eff_cross_wait', waitForCancel: true })
      await until(
        async () => (await diagnostics(c, 1)).runs.includes('eff_cross_wait') || undefined,
      )
      const waiting = c.effect(0, { op: 'await', effectId: 'eff_cross_wait', timeoutMs: 10_000 })
      await until(async () => (await diagnostics(c, 0)).waiting === 1 || undefined)
      at = Date.now()
      await c.effect(1, { op: 'settle', effectId: 'eff_cross_wait' })
      expect(await waiting).toMatchObject({ status: 'succeeded' })
      expect(Date.now() - at).toBeLessThan(2_000)

      await c.stop(1)
      await c.effect(0, { op: 'create', effectId: 'eff_after_restart' })
      expect((await record(c, 0, 'eff_after_restart'))?.status).toBe('pending')
      await c.start(1)
      expect((await succeeded(c, 0, 'eff_after_restart')).result).toEqual({ pid: c.route(1).pid })
    } finally {
      await c.close()
    }
  }, 180_000)

  test(`${engine}: an off-feed system machine.scan starts and settles on the other process`, async () => {
    const c = await startCoreTestCluster(engine, {
      roles: { 0: 'api,machine', 1: 'api,machine' },
      effectExecutors: [1],
      wakeUpPollMs: 60_000,
    })
    try {
      const at = Date.now()
      await c.effect(0, { op: 'create', effectId: 'eff_system_scan', offFeed: true })
      const row = await c.effect(0, { op: 'await', effectId: 'eff_system_scan', timeoutMs: 10_000 })
      expect(row).toMatchObject({
        status: 'succeeded',
        createdBy: null,
        kind: 'machine.scan',
        result: { pid: c.route(1).pid },
      })
      expect(Date.now() - at).toBeLessThan(2_000)
      expect(await c.effect(0, { op: 'logged' })).not.toContain('eff_system_scan')
      expect((await diagnostics(c, 1)).runs).toEqual(['eff_system_scan'])
    } finally {
      await c.close()
    }
  }, 180_000)

  test(`${engine}: an effect saved by a worker-only job starts on the serving process`, async () => {
    const c = await startCoreTestCluster(engine, {
      roles: { 0: 'api,machine', 1: 'worker' },
      effectExecutors: [0],
      wakeUpPollMs: 60_000,
      jobPollMs: 200,
    })
    try {
      const at = Date.now()
      await c.scheduleTestJob(0, { key: 'effect-writer', payload: { effectId: 'eff_job_start' } })
      const ran = await succeeded(c, 0, 'eff_job_start')
      expect(Date.now() - at).toBeLessThan(2_000)
      expect(ran.result).toEqual({ pid: c.route(0).pid })
      expect((await c.jobRuns(0)).find((run) => run.key === 'effect-writer')?.pid).toBe(
        c.route(1).pid,
      )
    } finally {
      await c.close()
    }
  }, 180_000)

  test(`${engine}: both processes refresh one effect, and exactly one claims and runs it`, async () => {
    const c = await startCoreTestCluster(engine, {
      roles: { 0: 'api,machine', 1: 'api,machine' },
      effectExecutors: [0, 1],
      wakeUpPollMs: 60_000,
    })
    try {
      await c.effect(0, { op: 'create', effectId: 'eff_two_runners' })
      const ran = await succeeded(c, 0, 'eff_two_runners')
      for (const process of [0, 1]) {
        await until(
          async () => (await diagnostics(c, process)).refreshed.includes(ran.id) || undefined,
        )
      }
      const runs = [...(await diagnostics(c, 0)).runs, ...(await diagnostics(c, 1)).runs]
      expect(runs).toEqual([ran.id])
      expect(ran.attempts).toBe(1)
    } finally {
      await c.close()
    }
  }, 180_000)
}
