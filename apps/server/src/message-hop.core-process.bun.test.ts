/** Hop context is shared by server processes, including the idle report that ends it. */
import { expect, test } from 'bun:test'
import { expectEffectOnceAcrossProcesses } from './test-support/effect-once-processes'

for (const engine of ['sqlite', 'pg'] as const) {
  for (const idleWriter of [0, 1]) {
    test(`${engine}: hand-off on process 0, send on process 1, idle on process ${idleWriter}`, async () => {
      let verified = false
      const seen = await expectEffectOnceAcrossProcesses(
        engine,
        'messages.turn-hop',
        async (cluster) => {
          // A different message (hop 4) handed on by process 0 alone replaces
          // the racing message's context (hop 2).
          await cluster.effectOnce(0, { op: 'trigger', scenario: 'messages.turn-hop-from-zero' })
          await cluster.effectOnce(1, { op: 'trigger', scenario: 'messages.turn-hop-send' })
          expect(
            await cluster.effectOnce(0, { op: 'count', scenario: 'messages.turn-hop-send' }),
          ).toBe(5)
          await cluster.effectOnce(idleWriter, {
            op: 'trigger',
            scenario: 'messages.turn-hop-idle',
          })
          expect(
            await cluster.effectOnce(1 - idleWriter, {
              op: 'count',
              scenario: 'messages.turn-hop-idle',
            }),
          ).toBe(0)
          verified = true
          await cluster.effectOnce(1, { op: 'trigger', scenario: 'messages.turn-hop-fresh-send' })
          expect(
            await cluster.effectOnce(0, { op: 'count', scenario: 'messages.turn-hop-fresh-send' }),
          ).toBe(0)
        },
      )
      expect(seen.counts).toEqual([1, 1])
      expect(seen.triggers).toEqual(['ok', 'ok'])
      expect(verified).toBe(true)
    }, 120_000)
  }
}
