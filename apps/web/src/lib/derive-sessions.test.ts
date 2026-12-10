import { withoutShells } from '@podium/client-core/focus'
import type { SessionView, SessionViewInput } from '@podium/client-core/session-values'
import { asSessionId } from '@podium/model'
import { describe, expect, it } from 'vitest'

function meta(over: Partial<SessionViewInput>): SessionView {
  return {
    sessionId: asSessionId('s1'),
    agentKind: 'claude-code',
    title: 't',
    cwd: '/w',
    status: 'live',
    createdAt: '2026-06-03T00:00:00.000Z',
    lastActiveAt: '2026-06-03T00:00:00.000Z',
    origin: { kind: 'spawn' },
    archived: false,
    readAt: null,
    unread: false,
    ...over,
  } as unknown as SessionView
}

describe('withoutShells', () => {
  it('drops shell sessions from a command-center list', () => {
    const agent = meta({ sessionId: asSessionId('ag'), agentKind: 'claude-code' })
    const shell = meta({ sessionId: asSessionId('sh'), agentKind: 'shell' })
    expect(withoutShells([agent, shell]).map((s) => s.sessionId)).toEqual(['ag'])
  })

  it('keeps every non-shell agent kind', () => {
    const claude = meta({ sessionId: asSessionId('c'), agentKind: 'claude-code' })
    const codex = meta({ sessionId: asSessionId('x'), agentKind: 'codex' })
    expect(withoutShells([claude, codex]).map((s) => s.sessionId)).toEqual(['c', 'x'])
  })
})
