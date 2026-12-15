/**
 * Two api processes close one issue at the same moment; machine traffic stays on a third process
 * (POD-8114). The close and its parks are one write transaction of the workspace, so each of the
 * closer's sessions gets ONE park command, whichever close wins, and neither close fails.
 */

import { expect, test } from 'bun:test'
import { fetchCoreDiagnostics } from './test-support/core-test-cluster'
import { expectEffectOnceAcrossProcesses } from './test-support/effect-once-processes'

for (const engine of ['sqlite', 'pg'] as const) {
  test(`${engine}: one issue closed through two api processes parks each session once`, async () => {
    const seen = await expectEffectOnceAcrossProcesses(
      engine,
      'issues.close-park',
      async (cluster) => {
        for (const index of [0, 1]) {
          // The closes were served by processes that hold no live composition.
          const version = (await (await fetchCoreDiagnostics(cluster.route(index))).json()) as {
            process: { liveHost: unknown; registriesConstructed: number }
          }
          expect(version.process.liveHost).toBeNull()
          expect(version.process.registriesConstructed).toBe(0)
        }
      },
      {
        roles: { 0: 'api', 1: 'api', 2: 'machine,worker' },
        triggerAt: [0, 1],
        machineAt: 2,
      },
    )
    expect(seen.triggers).toEqual(['ok', 'ok'])
    expect(seen.counts).toEqual([1, 1])
    expect(seen.answers).toEqual([{ status: 200 }, { status: 200 }])
  }, 180_000)
}
