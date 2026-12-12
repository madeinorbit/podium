/**
 * ONE CHAT SEND PER MESSAGE ID ACROSS MACHINE PROCESSES (POD-7832). The ledger's in-process join
 * of `applyUnfenced` is gone: a send's "once" is its message row under the message id, decided
 * by the sync write entry point in its write transaction. Two machine processes get the same send
 * at the same moment, beside the `machine,worker` process the test daemon is enrolled on. One
 * message row, and both deliveries answer.
 */
import { expect, test } from 'bun:test'
import { expectEffectOnceAcrossProcesses } from './test-support/effect-once-processes'
import { SEND_ONCE_SCENARIO } from './test-support/send-once-scenarios'

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: one send under one message id on two machine processes stores one message`, async () => {
    let afterHandOver: number | undefined
    const seen = await expectEffectOnceAcrossProcesses(
      engine,
      SEND_ONCE_SCENARIO,
      // THE HAND-OVER IN ORDER: the client app's retry reaches the new machine process after the
      // old one stored the send; the receipt answers it and no second message is stored.
      async (cluster) => {
        await cluster.effectOnce(1, { op: 'trigger', scenario: SEND_ONCE_SCENARIO })
        afterHandOver = Number(
          await cluster.effectOnce(1, { op: 'count', scenario: SEND_ONCE_SCENARIO }),
        )
      },
      {
        roles: { 0: 'machine', 1: 'machine', 2: 'machine,worker' },
        triggerAt: [0, 1],
        machineAt: 2,
      },
    )
    expect(seen.triggers).toEqual(['ok', 'ok'])
    expect(seen.counts).toEqual([1, 1])
    expect(seen.answers).toEqual(['applied', 'applied'])
    expect(afterHandOver).toBe(1)
  }, 180_000)
}
