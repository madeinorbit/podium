/** Data-layer dock claims in two api processes; machine traffic stays on a third process. */

import { expect, test } from 'bun:test'
import { fetchCoreDiagnostics } from './test-support/core-test-cluster'
import {
  DEAD_DOCK_SESSION,
  DOCK_WORKTREE,
  type DockClaimAnswer,
} from './test-support/dock-shell-scenarios'
import { expectEffectOnceAcrossProcesses } from './test-support/effect-once-processes'

for (const engine of ['sqlite', 'pg'] as const) {
  for (const state of ['fresh', 'failed-launch', 'exited'] as const) {
    test(`${engine}: ${state} data-layer dock claim in two api processes creates once`, async () => {
      const seen = await expectEffectOnceAcrossProcesses(
        engine,
        `shells.claim-${state}`,
        async (cluster) => {
          for (const index of [0, 1]) {
            const route = cluster.route(index)
            const version = (await (await fetchCoreDiagnostics(route)).json()) as {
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
      const answers = seen.answers as DockClaimAnswer[]
      const sessionId = answers[0]?.result.sessionId
      if (sessionId === undefined) throw new Error('no dock claim was answered')
      expect(answers.map((answer) => answer.result.sessionId)).toEqual([sessionId, sessionId])
      expect(answers.map((answer) => answer.result.created).sort()).toEqual([false, true])
      expect(sessionId).toBeString()
      expect(sessionId).not.toBe(DEAD_DOCK_SESSION)
      for (const answer of answers) {
        expect(answer.mapping).toEqual({ [DOCK_WORKTREE]: sessionId })
        expect(answer.launches.filter((id) => id !== DEAD_DOCK_SESSION)).toEqual([sessionId])
        expect(answer.launches).toHaveLength(state === 'failed-launch' ? 2 : 1)
        expect(answer.activeLaunch).toBe(true)
        expect(answer.liveModuleAccesses).toEqual([])
      }
    }, 180_000)
  }
}
