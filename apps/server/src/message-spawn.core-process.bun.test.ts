import { expect, test } from 'bun:test'
import { expectEffectOnceAcrossProcesses } from './test-support/effect-once-processes'

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: one spawn per message and ten spawns per issue across two processes`, async () => {
    const seen = await expectEffectOnceAcrossProcesses(
      engine,
      'messages.spawn-once',
      async (cluster) => {
        await cluster.effectOnce(0, {
          op: 'seed',
          scenario: 'messages.spawn-budget-left',
          machineId: '',
        })
        await Promise.all([
          cluster.effectOnce(0, { op: 'trigger', scenario: 'messages.spawn-budget-left' }),
          cluster.effectOnce(1, { op: 'trigger', scenario: 'messages.spawn-budget-right' }),
        ])
        for (const index of [0, 1]) {
          expect(
            await cluster.effectOnce(index, {
              op: 'count',
              scenario: 'messages.spawn-budget-left',
            }),
          ).toBe(10)
        }
      },
    )
    expect(seen.counts).toEqual([1, 1])
    expect(seen.triggers).toEqual(['ok', 'ok'])
  }, 120_000)
}
