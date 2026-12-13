import { describe, expect, it } from 'vitest'
import { ConversationPlacement, ConversationPlan } from './conversation'

const CRED = 'cred_0b6f6f5e-2d43-4f7a-9d55-6a1f7c3e0e11'

const plan = {
  sessionId: 'sess-1',
  agentKind: 'codex',
  resume: { kind: 'codex-thread', value: 'thread-1' },
  toHomeId: `${CRED}:codex`,
  account: CRED,
  fromAccount: 'none',
  modelProvider: 'openai',
} as const

describe('a conversation plan', () => {
  it('takes the plan of a switch', () => {
    expect(ConversationPlan.parse(plan)).toEqual(plan)
  })

  it('takes the plan without the optional account and provider (a wake)', () => {
    const { fromAccount: _f, modelProvider: _m, ...wake } = plan
    expect(ConversationPlan.parse(wake)).toEqual(wake)
  })

  it('refuses a placement it does not know', () => {
    expect(ConversationPlacement.safeParse('moved').success).toBe(false)
  })
})
