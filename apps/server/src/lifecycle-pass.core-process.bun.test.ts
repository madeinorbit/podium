/**
 * A SESSION'S LIFECYCLE PASS IN TWO MACHINE PROCESSES (POD-7832). The controller's in-process
 * chain orders passes in one process only; a link hand-over can leave the old and the new machine
 * process each running a pass of the same session. Each action is decided in its own write
 * transaction against the revision it serves (`wishStillPending`):
 *
 * - two passes of one pending stop at the same moment stop the session once, with one park;
 * - a pass that read an older row, run after a newer `running` wish was met, neither stops the
 *   session nor asks for a run: both answer `moved` and write nothing.
 */
import { expect, test } from 'bun:test'
import { expectEffectOnceAcrossProcesses } from './test-support/effect-once-processes'
import {
  LIFECYCLE_PASS_SCENARIO,
  LIFECYCLE_STALE_SCENARIO,
  type StalePassAnswer,
} from './test-support/lifecycle-pass-scenarios'

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: a stop pending on two machine processes acts once; a stale pass writes nothing`, async () => {
    let stale: StalePassAnswer | undefined
    const seen = await expectEffectOnceAcrossProcesses(
      engine,
      LIFECYCLE_PASS_SCENARIO,
      async (cluster) => {
        stale = (await cluster.effectOnce(1, {
          op: 'trigger',
          scenario: LIFECYCLE_STALE_SCENARIO,
        })) as StalePassAnswer
      },
      // Two machine processes beside the one the test daemon is enrolled on (POD-8111's shape).
      {
        roles: { 0: 'machine', 1: 'machine', 2: 'machine,worker' },
        triggerAt: [0, 1],
        machineAt: 2,
      },
    )
    expect(seen.triggers).toEqual(['ok', 'ok'])
    expect(seen.counts).toEqual([1, 1])
    expect(stale).toEqual({
      stop: { ok: false, moved: true },
      run: { ok: false, moved: true },
      status: 'live',
      parksBefore: 1,
      parksAfter: 1,
      runs: 0,
    })
  }, 180_000)
}
