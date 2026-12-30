/**
 * THE AUTO-ARCHIVE SWEEP READS ITS CANDIDATES' SESSIONS TOGETHER (POD-7036).
 *
 * The hourly sweep asked each closed, read issue for its member sessions on its
 * own, and each ask restored those sessions with single-id reads of every
 * satellite table (`offers`, `session_drafts`, checkpoints, transcripts, turn
 * states): the POD-7027 audit's `WHERE session_id IN (?)` bursts, on the
 * sweep's hourly beat. Measured before the fix with this fixture: 15 statements
 * at 4 issues, 75 at 24 (six per closed, read issue). Now the statement count
 * does not grow with the number of closed issues.
 */

import { recordOf } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { TEST_MACHINE_ID } from '../../test-support/machine-id'
import { reportToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import {
  countStatements,
  quietBackgroundWork,
  settledCommand,
  settledOperation,
} from '../../test-support/statement-count'

const registries: SessionRegistry[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const r of registries.splice(0)) await r.dispose()
})

/** `n` issues, half closed and read; every issue has a parked session whose
 *  turn ended after the read, so the sweep looks at each and archives none. */
async function world(n: number, now?: () => number) {
  const store = await openTestStore(':memory:', TEST_MACHINE_ID)
  await store.repos.addRepo('/r', TEST_MACHINE_ID)
  const reg = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    sessionResidency: { evictParked: true, sweepIntervalMs: 0 },
    ...(now ? { now } : {}),
  })
  registries.push(reg)
  await attachHostDaemon(reg)
  const w = reg.services.issues.reports.store.serverWriter
  const members = []
  for (let i = 0; i < n; i++) {
    const issue = await reg.services.issues.crud.create(w, {
      repoPath: '/r',
      title: `I${i}`,
      startNow: false,
    })
    if (i % 2 === 0) {
      await reg.services.issues.crud.close(w, issue.id, 'done')
      await reg.services.issues.crud.markIssueRead(w, issue.id)
    }
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/r',
      issueId: issue.id,
    })
    members.push({ issueId: issue.id, sessionId })
    await reg.gateway.routeDaemonFrame(TEST_MACHINE_ID, {
      type: 'agentExit',
      sessionId,
      code: 0,
    })
    const ended = new Date((now ?? Date.now)() + 1_000).toISOString()
    await reportToServer(reg, TEST_MACHINE_ID, 'sessionAgentState', {
      sessionId,
      state: { state: 'idle', since: ended, outcome: 'done', turnFinishedAt: ended },
      observedAt: ended,
    })
  }
  reg.live.sessions.residency.sweep()
  return { reg, store, members, writer: w }
}

describe('auto-archive sweep statement count (POD-7036)', () => {
  // The activity reading's smallest gap: the longest a final value can trail its last change.
  const TIMES_GAP_MS = recordOf('session').liveReadings['session.activity'].source.minGapMs ?? 0
  for (const delay of [0, TIMES_GAP_MS]) {
    it(`a turn that ended after the read, reported ${delay} ms after the stop, keeps a done issue unread and out of the sweep (POD-8051, POD-8055)`, async () => {
      let now = Date.now()
      const { reg, members, writer } = await world(1, () => now)
      const { issueId, sessionId } = members[0]!
      now += 10_000
      await reg.services.issues.crud.markIssueRead(writer, issueId)
      expect(await reg.services.issues.reports.unreadFor(issueId)).toBe(false)
      const readAt = now
      const eventAt = readAt + 1_000
      now = eventAt + delay
      // The stopped session's last value: its turn ended after the read. What it only did is
      // nothing to read (design section 11, point 9).
      await reportToServer(reg, TEST_MACHINE_ID, 'sessionAgentState', {
        sessionId,
        state: {
          state: 'idle',
          since: new Date(eventAt).toISOString(),
          outcome: 'done',
          turnFinishedAt: new Date(eventAt).toISOString(),
        },
        observedAt: new Date(now).toISOString(),
      })
      expect(await reg.services.issues.reports.unreadFor(issueId)).toBe(true)
      const sweepAt = now + 9 * 24 * 3600_000
      expect(await reg.services.issues.attention.sweepAutoArchive(sweepAt)).toEqual([])
      // Arm the assertion: once that result is read, the same sweep archives the issue.
      await reg.services.issues.crud.markIssueRead(writer, issueId)
      expect(await reg.services.issues.reports.unreadFor(issueId)).toBe(false)
      expect(
        (await reg.services.issues.attention.sweepAutoArchive(sweepAt)).map((row) => row.id),
      ).toEqual([issueId])
    })
  }

  it('reads the sessions of every candidate together, whatever their number', async () => {
    const counts: number[] = []
    for (const n of [4, 16]) {
      const { reg, store } = await settledOperation(() => world(n))
      // Finish retained setup work and stop unrelated refresh reads before the probe.
      await quietBackgroundWork(reg)
      reg.live.sessions.residency.sweep()
      // The issue service's session reads are the api services' rows (POD-8162).
      const asked = vi.spyOn(reg.services.sessionRecords, 'factsByIssues')
      const tally = await countStatements(store, () =>
        settledCommand(async () => {
          const archived = await reg.services.issues.attention.sweepAutoArchive(
            Date.now() + 9 * 24 * 3600_000,
          )
          expect(archived).toEqual([])
        }),
      )
      // Armed: one batch reached every closed, read issue.
      expect(asked).toHaveBeenCalledTimes(1)
      expect(asked.mock.calls.flatMap(([issues]) => issues)).toHaveLength(n / 2)
      counts.push(tally.statements)
    }
    expect(counts[1]).toBe(counts[0])
  }, 120_000)
})
