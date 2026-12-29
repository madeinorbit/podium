import type { AgentState } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { attentionNotice } from './notify'

const state = (state: AgentState['state'], extra: Partial<AgentState> = {}): AgentState => ({
  state,
  since: '2026-06-12T10:00:00.000Z',
  ...extra,
})

describe('attentionNotice', () => {
  it('says what the agent asks', () => {
    const ask = (need: AgentState['need']) => attentionNotice('s', state('blocked', { need }))
    expect(ask({ kind: 'question', summary: 'SQLite or Postgres?' })).toEqual({
      title: 's needs you',
      body: 'SQLite or Postgres?',
    })
    expect(ask({ kind: 'permission' })?.body).toBe('Waiting for permission.')
    expect(ask({ kind: 'plan' })?.title).toBe('s: plan ready')
    expect(ask({ kind: 'auth' })?.body).toContain('sign in')
    expect(ask(undefined)?.title).toBe('s needs you')
  })

  it('fires for an error, and for nothing else', () => {
    expect(
      attentionNotice('s', state('error', { error: { class: 'rate_limit', retryable: true } }))
        ?.body,
    ).toContain('rate_limit')
    for (const quiet of [
      state('working'),
      state('unknown'),
      state('idle', { outcome: 'done' }),
      state('idle', { outcome: 'interrupted' }),
      state('idle', { outcome: 'done', waitingOn: { agents: 0, commands: 1, timers: 0 } }),
    ])
      expect(attentionNotice('s', quiet)).toBeNull()
  })
})
