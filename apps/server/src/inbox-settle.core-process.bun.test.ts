/**
 * A DELIVERY REPORT IS SETTLED ONCE ACROSS PROCESSES (POD-7911, design POD-7834 D4): the daemon's
 * report that a person's row was never typed reaches two server processes at the same moment
 * (a repeat after a reconnect, two processes over one database), and the owner's notice is
 * written once. The two-process check of the message guards (`effect-once-processes.ts`).
 */
import { expect, test } from 'bun:test'
import { expectEffectOnceAcrossProcesses } from './test-support/effect-once-processes'

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: a failed report sent to two processes at once notifies the owner once`, async () => {
    const seen = await expectEffectOnceAcrossProcesses(engine, 'inbox.settle-failed')
    expect(seen.counts).toEqual([1, 1])
    expect(seen.triggers).toEqual(['ok', 'ok'])
  }, 120_000)
}
