/** One database claim chooses the wake across Core processes, on both engines. */
import { expect, test } from 'bun:test'
import { expectEffectOnceAcrossProcesses } from './test-support/effect-once-processes'

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: one wake wins, the other stays held; the next send sees another process's wake`, async () => {
    const seen = await expectEffectOnceAcrossProcesses(
      engine,
      'messages.wake-cooldown',
      async (cluster) => {
        expect(
          await cluster.effectOnce(0, { op: 'count', scenario: 'messages.wake-cooldown-held' }),
        ).toBe(1)
        // Process 1 already saw this second sender's key cold. Process 0 writes
        // it, and process 1's next send must immediately downgrade wake to wait.
        await cluster.effectOnce(1, { op: 'trigger', scenario: 'messages.wake-visible-cold' })
        await cluster.effectOnce(0, { op: 'trigger', scenario: 'messages.wake-visible-first' })
        await cluster.effectOnce(1, { op: 'trigger', scenario: 'messages.wake-visible-next' })
        expect(
          await cluster.effectOnce(0, { op: 'count', scenario: 'messages.wake-visible-next' }),
        ).toBe(1)
      },
    )
    expect(seen.counts).toEqual([1, 1])
    expect(seen.triggers).toEqual(['ok', 'ok'])
  }, 120_000)
}
