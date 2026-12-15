/** A committed retract must survive the API process dying before its first external effect. */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import { enrollCoreTestMachine } from './test-support/core-test-machine'
import {
  RETRACT_COMMITTED,
  RETRACT_MESSAGE,
} from './test-support/message-retract-scenarios'

interface RetractState {
  message: { deliveryStatus: string; retractRequestedAt?: string }
  queued: string[]
  deliveries: { id: string; state: string }[]
  cancellations: number
}

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: a queued retract survives a crash immediately after commit`, async () => {
    const cluster = await startCoreTestCluster(engine, {
      sqliteProcesses: 2,
      postgresProcesses: 2,
      roles: { 0: 'api', 1: 'machine' },
      wakeUpPollMs: 250,
    })
    const trigger = (index: number, scenario: string) =>
      cluster.effectOnce(index, { op: 'trigger', scenario })
    const state = async (index: number) =>
      (await trigger(index, 'messages.retract-state')) as RetractState
    try {
      const daemon = await enrollCoreTestMachine(cluster, 1)
      await cluster.effectOnce(0, {
        op: 'seed',
        scenario: 'messages.retract-send',
        machineId: daemon.machineId,
      })
      expect(await trigger(0, 'messages.retract-send')).toEqual({ ok: true, status: 'dispatched' })
      expect(await state(1)).toMatchObject({
        queued: [RETRACT_MESSAGE],
        deliveries: [{ id: `deliver:${RETRACT_MESSAGE}:1`, state: 'waiting' }],
        cancellations: 0,
      })

      const pending = trigger(0, 'messages.retract-crash').catch(() => undefined)
      const deadline = Date.now() + 10_000
      while (!cluster.output(0).includes(RETRACT_COMMITTED)) {
        if (Date.now() >= deadline) throw new Error(`retract commit not reached: ${cluster.output(0)}`)
        await delay(25)
      }
      // Another process can already see the committed stamp; kill the stopped writer
      // before its old afterCommit callback can run, then reopen it on the same store.
      expect((await state(1)).message.retractRequestedAt).toEqual(expect.any(String))
      await cluster.kill(0)
      await pending
      await cluster.start(0)
      const recovered = await state(1)
      expect(recovered).toMatchObject({
        message: { deliveryStatus: 'cancelled', retractRequestedAt: expect.any(String) },
        queued: [],
        deliveries: [{ id: `deliver:${RETRACT_MESSAGE}:1`, state: 'cancelled' }],
        cancellations: 1,
      })
      expect(await state(0)).toEqual(recovered)
    } finally {
      await cluster.close()
    }
  }, 120_000)
}
