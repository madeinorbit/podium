/**
 * A CREDENTIAL RESTART OWED AT A TURN BOUNDARY RUNS ONCE ACROSS MACHINE PROCESSES (POD-7832).
 * `CredentialHealth.restarts` is gone: a restart asked while a turn ran is owed by the
 * `session.run` restart its daemon ended `in-turn`, read from the rows at the turn's end. Two
 * machine processes hear that boundary at the same moment, as a link hand-over can leave them,
 * beside the `machine,worker` process the test daemon is enrolled on. One restart is asked; the
 * second process joins the open one.
 */
import { expect, test } from 'bun:test'
import { RESTART_OWED_SCENARIO } from './test-support/credential-restart-scenarios'
import { expectEffectOnceAcrossProcesses } from './test-support/effect-once-processes'

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: a restart owed at a turn boundary two machine processes hear is asked once`, async () => {
    const seen = await expectEffectOnceAcrossProcesses(engine, RESTART_OWED_SCENARIO, undefined, {
      roles: { 0: 'machine', 1: 'machine', 2: 'machine,worker' },
      triggerAt: [0, 1],
      machineAt: 2,
    })
    expect(seen.triggers).toEqual(['ok', 'ok'])
    expect(seen.counts).toEqual([1, 1])
  }, 180_000)
}
