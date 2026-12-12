/**
 * ONE START PER MUTATION ID ACROSS API PROCESSES (POD-7832). The ledger's in-process join of
 * `applyUnfenced` is gone: a start's "once" is its `issue.begin` record, written through the sync
 * write entry point under the command's mutation id (the receipt is read in the write
 * transaction) and keyed by it. Two api processes get the same start at the same moment; machine
 * traffic stays on a third process. One record, and both requests answer with it.
 */
import { expect, test } from 'bun:test'
import { expectEffectOnceAcrossProcesses } from './test-support/effect-once-processes'
import { START_ONCE_SCENARIO } from './test-support/issue-start-scenarios'

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: one start under one mutation id on two api processes writes one record`, async () => {
    const seen = await expectEffectOnceAcrossProcesses(engine, START_ONCE_SCENARIO, undefined, {
      roles: { 0: 'api', 1: 'api', 2: 'machine,worker' },
      triggerAt: [0, 1],
      machineAt: 2,
    })
    expect(seen.triggers).toEqual(['ok', 'ok'])
    expect(seen.counts).toEqual([1, 1])
    const answers = seen.answers as { status: number; effectId?: string }[]
    expect(answers.map((answer) => answer.status)).toEqual([200, 200])
    expect(answers[0]?.effectId).toBeDefined()
    expect(answers[1]?.effectId).toBe(answers[0]?.effectId)
  }, 180_000)
}
