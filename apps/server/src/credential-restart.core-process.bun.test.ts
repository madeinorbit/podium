/**
 * A CREDENTIAL RESTART OWED AT A TURN BOUNDARY RUNS ONCE ACROSS MACHINE PROCESSES (POD-7832).
 * `CredentialHealth.restarts` is gone: a restart asked while a turn ran is owed by the
 * `session.run` restart its daemon ended `in-turn`, read from the rows at the turn's end. Two
 * machine processes hear that boundary at the same moment, as a link hand-over can leave them,
 * beside the `machine,worker` process the test daemon is enrolled on. One restart is asked; the
 * second process joins the open one. Then in order, as a hand-over runs: the new process hears
 * the next boundary and asks for nothing more.
 */
import { expect, test } from 'bun:test'
import { RESTART_OWED_SCENARIO } from './test-support/credential-restart-scenarios'
import { expectEffectOnceAcrossProcesses } from './test-support/effect-once-processes'

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: a restart owed at a turn boundary two machine processes hear is asked once`, async () => {
    let afterHandOver: number | undefined
    const seen = await expectEffectOnceAcrossProcesses(
      engine,
      RESTART_OWED_SCENARIO,
      // THE HAND-OVER IN ORDER: the old machine process acted; the new one hears the session's
      // next boundary and reads the restart already asked, so it asks for none.
      async (cluster) => {
        await cluster.effectOnce(1, { op: 'trigger', scenario: RESTART_OWED_SCENARIO })
        afterHandOver = Number(
          await cluster.effectOnce(1, { op: 'count', scenario: RESTART_OWED_SCENARIO }),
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
    expect(afterHandOver).toBe(1)
  }, 180_000)
}
