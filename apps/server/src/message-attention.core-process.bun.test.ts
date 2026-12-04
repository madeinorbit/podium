import { expect, test } from 'bun:test'
import { expectEffectOnceAcrossProcesses } from './test-support/effect-once-processes'

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: two processes raise one alarm for the same message and reason`, async () => {
    const seen = await expectEffectOnceAcrossProcesses(engine, 'messages.needs-attention')
    expect(seen.counts).toEqual([1, 1])
    expect(seen.triggers).toEqual(['ok', 'ok'])
  }, 120_000)
}
