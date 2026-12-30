import { type AgentRuntimeState, type AgentState, agentStateFromRuntime } from '@podium/model'
import { describe, expect, it } from 'vitest'
import type { SessionView, SessionViewInput } from '../session-values'
import type { IssueViewModel } from '../values/issue-type'
import { formatClock, motionPhase, motionTiming } from './index'

const NOW = Date.parse('2026-07-06T12:00:00.000Z')

function sess(over: Partial<SessionViewInput> = {}): SessionView {
  return {
    sessionId: 's1',
    cwd: '/r/acme',
    activityAt: new Date(NOW - 3_600_000).toISOString(),
    agentKind: 'claude-code',
    status: 'live',
    machineOnline: true,
    busy: false,
    archived: false,
    title: 'some title',
    ...over,
  } as unknown as SessionView
}

/** What the old detection reported, read as every client reads a record. */
function agentState(over: Partial<AgentRuntimeState>): AgentState | undefined {
  return agentStateFromRuntime({
    phase: 'unknown',
    since: new Date(NOW - 60_000).toISOString(),
    nativeSubagentCount: 0,
    ...over,
  } as AgentRuntimeState)
}

describe('motionPhase — the four phases of the motion grammar', () => {
  it('working / compacting agents are working', () => {
    expect(motionPhase(sess({ agentState: agentState({ phase: 'working' }) }))).toBe('working')
    expect(motionPhase(sess({ agentState: agentState({ phase: 'compacting' }) }))).toBe('working')
  })

  it('needs_user and errored are waiting (amber stillness)', () => {
    expect(motionPhase(sess({ agentState: agentState({ phase: 'needs_user' }) }))).toBe('waiting')
    expect(motionPhase(sess({ agentState: agentState({ phase: 'errored' }) }))).toBe('waiting')
  })

  it('a turn that ends on a question in plain text is finished; a plan to approve waits', () => {
    const ended = (kind: 'question' | 'approval') =>
      motionPhase(sess({ agentState: agentState({ phase: 'idle', idle: { kind } }) }))
    expect(ended('question')).toBe('done')
    expect(ended('approval')).toBe('waiting')
  })

  it('a turn that ended with open todos is done, not waiting (POD-415)', () => {
    // The verdict reports an unfinished LIST, not an unfinished turn: the row
    // keeps the finished ✓ and says "todos open" quietly, instead of joining the
    // amber needs-you stillness a whole fleet would otherwise land in.
    expect(
      motionPhase(
        sess({ agentState: agentState({ phase: 'idle', idle: { kind: 'open_todos' } }) }),
      ),
    ).toBe('done')
  })

  it('a pending offer overrides the completed turn verdict', () => {
    expect(
      motionPhase(
        sess({
          offer: {
            message: 'Ready for your decision',
            actions: [{ label: 'Merge', prompt: 'Merge it' }],
            createdAt: new Date(NOW - 30_000).toISOString(),
          },
          agentState: agentState({ phase: 'idle', idle: { kind: 'done' } }),
        }),
      ),
    ).toBe('waiting')
  })

  it('a pending offer on a finished issue is not waiting (POD-290)', () => {
    const offered = sess({
      offer: {
        message: 'Ready for your decision',
        actions: [{ label: 'Merge', prompt: 'Merge it' }],
        createdAt: new Date(NOW - 30_000).toISOString(),
      },
      agentState: agentState({ phase: 'idle', idle: { kind: 'done' } }),
    })
    expect(motionPhase(offered, { stage: 'done', closedReason: 'done' } as IssueViewModel)).toBe(
      'done',
    )
  })

  it('a finished turn is done', () => {
    expect(
      motionPhase(sess({ agentState: agentState({ phase: 'idle', idle: { kind: 'done' } }) })),
    ).toBe('done')
  })

  it('a hibernated session keeps its last phase (parked needs-input stays waiting)', () => {
    expect(
      motionPhase(sess({ status: 'hibernated', agentState: agentState({ phase: 'needs_user' }) })),
    ).toBe('waiting')
  })

  it('shells are working only while a command runs', () => {
    expect(motionPhase(sess({ agentKind: 'shell', busy: true }))).toBe('working')
    expect(motionPhase(sess({ agentKind: 'shell', busy: false }))).toBe('queued')
  })

  it('an empty start and an unknown session are quiet, an exit is done', () => {
    expect(motionPhase(sess({ status: 'starting' }))).toBe('queued')
    expect(motionPhase(sess({ status: 'exited' }))).toBe('done')
    expect(motionPhase(sess())).toBe('queued') // live but no agentState yet
  })
})
describe('motionTiming — canonical PhaseTimer inputs', () => {
  it('exposes the persisted base for a live working stretch', () => {
    const since = NOW - 10_000
    expect(
      motionTiming(
        sess({
          agentState: agentState({
            phase: 'working',
            since: new Date(since).toISOString(),
            workingMsTotal: 330_000,
          }),
        }),
      ),
    ).toEqual({ phase: 'working', sinceMs: since, baseMs: 330_000 })
  })

  it('exposes the persisted total only when the run is done', () => {
    const timing = motionTiming(
      sess({
        agentState: agentState({
          phase: 'idle',
          idle: { kind: 'done' },
          workingMsTotal: 340_000,
        }),
      }),
    )
    expect(timing).toEqual({
      phase: 'done',
      sinceMs: NOW - 60_000,
      totalMs: 340_000,
    })
  })

  it('keeps timing fields absent for legacy runtime state', () => {
    expect(motionTiming(sess({ agentState: agentState({ phase: 'working' }) }))).toEqual({
      phase: 'working',
      sinceMs: NOW - 60_000,
    })
  })
})

describe('formatClock — the motion m:ss format', () => {
  it('formats seconds and minutes as m:ss', () => {
    expect(formatClock(0)).toBe('0:00')
    expect(formatClock(7_000)).toBe('0:07')
    expect(formatClock(390_000)).toBe('6:30')
  })

  it('never rolls minutes into hours', () => {
    expect(formatClock(4_335_000)).toBe('72:15')
  })

  it('clamps negatives to zero', () => {
    expect(formatClock(-5_000)).toBe('0:00')
  })
})
