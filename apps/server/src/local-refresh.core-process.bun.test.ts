/**
 * A session saved by one server process makes every process re-check which waiting messages can
 * be delivered (POD-7843, the local refresh): the writer's own process and the other one, by the
 * same path. Before, only the process that saved the change re-checked, and the other waited for
 * its five-minute sweep. With the wake-up signals dropped, the wake-up poll still gets it there.
 */
import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startCoreTestCluster } from './test-support/core-test-cluster'

const POLL_MS = 250

test.each([
  'sqlite',
  'pg',
] as const)('%s: a session saved on one process is re-checked for mail on every process', async (engine) => {
  const cluster = await startCoreTestCluster(engine, { wakeUpPollMs: POLL_MS })
  try {
    const writer = 0
    const other = cluster.size - 1
    const daemon = await cluster.enrollDaemon(0)
    const checked = async (index: number) =>
      (await cluster.session(index, { op: 'eligibilityChecked' })) as string[]
    const seed = async (sessionId: string) =>
      await cluster.sessionRow(writer, {
        op: 'seed',
        row: { sessionId, machineId: daemon.machineId, status: 'exited' },
      })
    const until = async (index: number, sessionId: string, withinMs: number) => {
      const started = Date.now()
      while (!(await checked(index)).includes(sessionId)) {
        if (Date.now() - started > withinMs) {
          throw new Error(`process ${index} did not re-check ${sessionId} within ${withinMs} ms`)
        }
        await delay(20)
      }
      return Date.now() - started
    }

    // The signal: within a second, on the other process and on the writer's own.
    await seed('ses_local_refresh_signal')
    await until(other, 'ses_local_refresh_signal', 1_000)
    await until(writer, 'ses_local_refresh_signal', 1_000)

    // The signal lost: the other process's wake-up poll still brings it.
    await cluster.setWakeUpsDropped(other, true)
    try {
      await seed('ses_local_refresh_polled')
      await until(other, 'ses_local_refresh_polled', POLL_MS * 4 + 1_000)
    } finally {
      await cluster.setWakeUpsDropped(other, false)
    }

    // POD-7944: a fresh workspace's empty head was raised to 1 at boot with no row at 1, so its
    // first change is 2. That hole loses nothing: no process was told `all`.
    for (const index of [writer, other]) {
      const told = (await cluster.session(index, { op: 'localRefreshTold' })) as Array<
        readonly string[] | 'all'
      >
      expect(told, `process ${index}`).not.toContain('all')
      expect(told.flat(), `process ${index}`).toContain('ses_local_refresh_signal')
    }
  } finally {
    await cluster.close()
  }
}, 120_000)
