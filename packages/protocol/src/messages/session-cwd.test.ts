/**
 * One value, one path (POD-8004): the folder a session works in is the `sessionCwd` machine report
 * value. No frame and no runtime event carries it; the git activity frame is gone too, because the
 * runtime event stream carries that fact for every session that has it.
 */
import { describe, expect, it } from 'vitest'
import { parseDaemonMessage } from '../daemon'
import { MACHINE_REPORT_KINDS } from './machine-reports'
import { SessionCwdReport } from './session-cwd'

describe('the session folder on the wire', () => {
  it('is a value kind', () => {
    expect(MACHINE_REPORT_KINDS.sessionCwd.form).toBe('value')
  })

  it('no frame carries it, nor git activity', () => {
    for (const frame of [
      { type: 'sessionCwd', sessionId: 's', cwd: '/repo/.worktrees/a', kind: 'worktree' },
      { type: 'sessionGitActivity', sessionId: 's', commits: ['sha'] },
    ])
      expect(() => parseDaemonMessage(JSON.stringify(frame))).toThrow()
  })

  it('a declaration is a time, an observed move has none; there is no explicit flag', () => {
    const moved = { sessionId: 's', cwd: '/repo/.worktrees/a', kind: 'worktree' as const }
    expect(SessionCwdReport.parse(moved)).toEqual(moved)
    const declared = { ...moved, declaredAt: '2026-12-09T10:00:00.000Z' }
    expect(SessionCwdReport.parse(declared)).toEqual(declared)
    expect(SessionCwdReport.parse({ ...moved, explicit: true })).toEqual(moved)
    expect(SessionCwdReport.safeParse({ sessionId: 's', cwd: '/x' }).success).toBe(false)
  })
})
