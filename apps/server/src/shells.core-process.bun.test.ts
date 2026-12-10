/** Two api processes claim one dock shell; machine traffic stays on a third process. */
import { expect, test } from 'bun:test'
import {
  DEAD_DOCK_SESSION,
  DOCK_WORKTREE,
  type DockClaimAnswer,
} from './test-support/dock-shell-scenarios'
import { expectEffectOnceAcrossProcesses } from './test-support/effect-once-processes'

for (const engine of ['sqlite', 'pg'] as const) {
  for (const state of ['fresh', 'failed-launch'] as const) {
    test(`${engine}: ${state} dock claimed through two api processes creates once`, async () => {
      const seen = await expectEffectOnceAcrossProcesses(
        engine,
        `shells.claim-${state}`,
        undefined,
        // Separate machine processes (POD-8102): the trigger runs on the live registry, which only a
        // process with the `machine` role holds; hosted `api,machine` is not a supported shape.
        {
          roles: { 0: 'machine', 1: 'machine', 2: 'machine,worker' },
          triggerAt: [0, 1],
          machineAt: 2,
        },
      )
      expect(seen.triggers).toEqual(['ok', 'ok'])
      expect(seen.counts).toEqual([1, 1])
      const answers = seen.answers as DockClaimAnswer[]
      const sessionId = answers[0]?.result.sessionId
      expect(answers.map((answer) => answer.result.sessionId)).toEqual([sessionId, sessionId])
      expect(answers.map((answer) => answer.result.created).sort()).toEqual([false, true])
      expect(sessionId).toBeString()
      expect(sessionId).not.toBe(DEAD_DOCK_SESSION)
      for (const answer of answers) {
        expect(answer.mapping).toEqual({ [DOCK_WORKTREE]: sessionId })
        expect(answer.launches.filter((id) => id !== DEAD_DOCK_SESSION)).toEqual([sessionId])
        expect(answer.launches).toHaveLength(state === 'failed-launch' ? 2 : 1)
        expect(answer.activeLaunch).toBe(true)
        expect(answer.openedSessions).toEqual([])
        expect(answer.residentSessions).toEqual([])
        expect(answer.daemonLinks).toEqual([])
      }
    }, 180_000)
  }
}
