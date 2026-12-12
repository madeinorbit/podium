/** A message's admission and outcomes belong to saved rows, across processes (POD-7808). */
import { expect, test } from 'bun:test'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { enrollCoreTestMachine } from './test-support/core-test-machine'
import { DUPLICATE_MESSAGE } from './test-support/message-duplicate-guards'

interface SavedState {
  send: { ok: boolean; disposition: string }
  retract?: { deliveryStatus: string; retractRequestedAt?: string }
  queued: string[]
  admissions: number
  queuedEvents: number
  cancellations: number
  deliveries: string[]
}

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: two processes admit one message and read saved send/retract outcomes after restart`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      postgresProcesses: 2,
      sqliteProcesses: 2,
      roles: { 0: 'api', 1: 'machine' },
      wakeUpPollMs: 60_000,
    })
    const trigger = (index: number, scenario: string) =>
      cluster.effectOnce(index, { op: 'trigger', scenario })
    const state = async (index: number) =>
      (await trigger(index, 'messages.duplicate-state')) as SavedState
    try {
      expect(cluster.route(0).pid).not.toBe(cluster.route(1).pid)
      const daemon = await enrollCoreTestMachine(cluster, 1)
      await cluster.effectOnce(0, {
        op: 'seed',
        scenario: 'messages.duplicate-send',
        machineId: daemon.machineId,
      })
      expect((await state(1)).admissions).toBe(0)
      const sent = await Promise.all([
        trigger(0, 'messages.duplicate-send'),
        trigger(1, 'messages.duplicate-send'),
      ])
      expect(sent).toEqual([
        { id: DUPLICATE_MESSAGE, ok: true },
        { id: DUPLICATE_MESSAGE, ok: true },
      ])
      const pending = await state(1)
      expect(pending).toMatchObject({
        send: { ok: true, disposition: 'queued' },
        queued: [DUPLICATE_MESSAGE],
        admissions: 1,
        queuedEvents: 1,
      })
      expect(await state(1)).toEqual(pending)
      expect(await state(0)).toEqual(pending)
      expect(pending.deliveries).toHaveLength(1)

      // The event and hand-off must not survive an admission that fails before enqueue.
      expect(await trigger(0, 'messages.admission-rollback')).toEqual({
        status: 'stored',
        queued: [DUPLICATE_MESSAGE],
        admissions: 1,
        injected: 0,
      })

      // Process 0 writes the confirmation; process 1 reads it without a local attempt.
      await trigger(0, 'messages.duplicate-confirm')
      expect((await state(1)).send).toEqual({ ok: true, disposition: 'delivered' })

      // A pending retract and its later outcome can both be read in another process.
      await trigger(0, 'messages.duplicate-retract-request')
      expect((await state(1)).retract).toMatchObject({
        deliveryStatus: 'stored',
        retractRequestedAt: expect.any(String),
      })
      const retracts = await Promise.allSettled([
        trigger(0, 'messages.duplicate-retract-finish'),
        trigger(1, 'messages.duplicate-retract-finish'),
      ])
      expect(retracts.some((result) => result.status === 'fulfilled')).toBe(true)
      for (const result of retracts) {
        if (result.status === 'rejected')
          expect(String(result.reason)).toContain('message is no longer queued')
      }
      const settled = await state(0)
      expect(settled.retract).toMatchObject({ deliveryStatus: 'cancelled' })
      expect(settled.cancellations).toBe(1)
      expect(await state(1)).toEqual(settled)

      // A new service process has no promises to consume or in-memory guard to remember.
      await cluster.kill(1)
      await cluster.start(1)
      expect(await state(1)).toEqual(settled)
      await trigger(1, 'messages.duplicate-send')
      expect((await state(0)).admissions).toBe(1)
      expect((await state(1)).queuedEvents).toBe(1)
      expect((await state(1)).queued).toEqual([DUPLICATE_MESSAGE])
    } finally {
      await cluster.close()
    }
  }, 120_000)
}
