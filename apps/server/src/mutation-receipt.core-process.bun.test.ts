/**
 * A CLIENT APP'S WRITE RUNS ONCE, WHICHEVER SERVER PROCESS EACH DELIVERY REACHES (POD-8100).
 *
 * Two `api` processes and one `machine,worker` process over one database, as a hosted
 * workspace runs: the same comment write, under one mutation id, reaches both `api` processes
 * at the same moment. The receipt is read inside the write transaction, under the workspace
 * write lock, so one delivery applies and the other replays its answer; neither throws. A later
 * retry on any process, the machine process included, replays it too: the receipt is a row,
 * not a process's memory.
 */
import { expect, test } from 'bun:test'
import { expectEffectOnceAcrossProcesses } from './test-support/effect-once-processes'
import type { ReceiptAnswer } from './test-support/mutation-receipt-scenarios'

const SCENARIO = 'sync.mutation-receipt'

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: one write to two api processes at once applies once and replays once`, async () => {
    let retried: ReceiptAnswer | undefined
    const seen = await expectEffectOnceAcrossProcesses(
      engine,
      SCENARIO,
      async (cluster) => {
        // The answer was lost: the client app retries on another process.
        retried = (await cluster.effectOnce(2, {
          op: 'trigger',
          scenario: SCENARIO,
        })) as ReceiptAnswer
        for (const index of [0, 1, 2])
          expect(await cluster.effectOnce(index, { op: 'count', scenario: SCENARIO })).toBe(1)
      },
      {
        // Separate machine processes (POD-8102): the trigger runs on the live registry, which only a
        // process with the `machine` role holds; hosted `api,machine` is not a supported shape.
        roles: { 0: 'machine', 1: 'machine', 2: 'machine,worker' },
        triggerAt: [0, 1],
        machineAt: 2,
      },
    )
    expect(seen.triggers).toEqual(['ok', 'ok'])
    expect(seen.counts).toEqual([1, 1])
    const answers = seen.answers as ReceiptAnswer[]
    expect(answers.map((answer) => answer.replayed).sort()).toEqual([false, true])
    expect(answers[0]?.result).toEqual(answers[1]?.result)
    expect(retried).toEqual({ replayed: true, result: answers[0]?.result })
  }, 180_000)
}
