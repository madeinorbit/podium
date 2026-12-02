import type { AgentRuntimeState, SessionId } from '@podium/model'
import { asSessionId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import {
  attentionGroup,
  attentionSummary,
  compareRecency,
  groupSessions,
  withoutShells,
} from './focus'
import type { SessionView, SessionViewInput } from './session-values'

const needsUser = (since: string): AgentRuntimeState => ({
  phase: 'needs_user',
  since,
  nativeSubagentCount: 0,
  need: { kind: 'question', summary: 'Need a decision' },
})

const working = (since: string): AgentRuntimeState => ({
  phase: 'working',
  since,
  nativeSubagentCount: 0,
})

function meta(over: Partial<SessionView> & { sessionId: SessionId }): SessionView {
  const { sessionId, ...rest } = over
  return {
    sessionId,
    agentKind: 'claude-code',
    title: 'task',
    cwd: '/repo',
    status: 'live',
    createdAt: '2026-07-01T00:00:00.000Z',
    lastActiveAt: '2026-07-01T00:00:00.000Z',
    origin: { kind: 'spawn' },
    archived: false,
    readAt: null,
    unread: false,
    ...rest,
  } as unknown as SessionView
}

describe('shared focus selectors', () => {
  it('classifies attention, working, and idle sessions', () => {
    expect(
      attentionGroup(
        meta({ sessionId: asSessionId('need'), agentState: needsUser('2026-07-01T01:00:00.000Z') }),
      ),
    ).toBe('needsYou')
    expect(
      attentionGroup(
        meta({ sessionId: asSessionId('work'), agentState: working('2026-07-01T01:00:00.000Z') }),
      ),
    ).toBe('working')
    expect(attentionGroup(meta({ sessionId: asSessionId('idle'), status: 'exited' }))).toBe('idle')
  })

  it('keeps a pending offer in needs-you after unread is cleared', () => {
    expect(
      attentionGroup(
        meta({
          sessionId: asSessionId('offer'),
          unread: false,
          offer: {
            message: 'Ready to merge',
            actions: [{ label: 'Merge', prompt: 'Merge it' }],
            createdAt: '2026-07-01T01:00:00.000Z',
          },
        }),
      ),
    ).toBe('needsYou')
  })

  it("puts a Concertmaster's open ask in needs-you, whatever the agent does (POD-7536)", () => {
    const asked = { concertmasterAskedAt: '2026-07-01T01:00:00.000Z' }
    expect(
      attentionGroup(
        meta({
          sessionId: asSessionId('cm-working'),
          agentState: working('2026-07-01T01:00:00.000Z'),
          ...asked,
        }),
      ),
    ).toBe('needsYou')
    expect(
      attentionGroup(meta({ sessionId: asSessionId('cm-parked'), status: 'hibernated', ...asked })),
    ).toBe('needsYou')
    expect(
      attentionGroup(
        meta({
          sessionId: asSessionId('cm-none'),
          agentState: working('2026-07-01T01:00:00.000Z'),
        }),
      ),
    ).toBe('working')
  })

  it('a process that has exited or hibernated is not working, however stale its last phase', () => {
    // A harness that emits no terminal event on an abrupt exit (Grok, killed
    // mid-turn) leaves its last live phase at 'working'. A gone process is not
    // doing work — the transported status overrides the stale phase verdict.
    const w = working('2026-07-01T01:00:00.000Z')
    expect(
      attentionGroup(meta({ sessionId: asSessionId('exited'), status: 'exited', agentState: w })),
    ).toBe('idle')
    expect(
      attentionGroup(meta({ sessionId: asSessionId('hib'), status: 'hibernated', agentState: w })),
    ).toBe('idle')
  })

  it('uses the captured need summary on attention cards', () => {
    const s = meta({
      sessionId: asSessionId('need'),
      agentState: needsUser('2026-07-01T01:00:00.000Z'),
    })
    expect(attentionSummary(s)).toBe('Need a decision')
  })

  it('orders each focus group by effective recency', () => {
    const old = meta({
      sessionId: asSessionId('old'),
      lastActiveAt: '2026-07-01T01:00:00.000Z',
      agentState: needsUser('2026-07-01T01:00:00.000Z'),
    })
    const draft = meta({
      sessionId: asSessionId('draft'),
      lastActiveAt: '2026-07-01T00:00:00.000Z',
      draftUpdatedAt: '2026-07-01T02:00:00.000Z',
      agentState: needsUser('2026-07-01T00:00:00.000Z'),
    })
    expect([old, draft].sort(compareRecency).map((s) => s.sessionId)).toEqual(['draft', 'old'])
    expect(groupSessions([old, draft]).needsYou.map((s) => s.sessionId)).toEqual(['draft', 'old'])
  })

  it('drops shells and headless sessions from command-center lists', () => {
    const agent = meta({ sessionId: asSessionId('agent') })
    const shell = meta({ sessionId: asSessionId('shell'), agentKind: 'shell' })
    const headless = meta({ sessionId: asSessionId('headless'), headless: true })
    expect(withoutShells([agent, shell, headless]).map((s) => s.sessionId)).toEqual(['agent'])
  })
})
