import type { AgentState } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { agentErrorKey } from './AgentOutcomeHaptics'

describe('agentErrorKey', () => {
  it('identifies one arrival of an error and ignores other states', () => {
    const doing = (state: AgentState) => ({ agentNow: { state, live: true } })
    const working = doing({ state: 'working', since: '2026-08-06T12:00:00Z' })
    const errored = doing({
      state: 'error',
      since: '2026-08-06T12:01:00Z',
      error: { class: 'process_exit', retryable: true },
    })

    expect(agentErrorKey(working)).toBeNull()
    expect(agentErrorKey(errored)).toBe('2026-08-06T12:01:00Z:process_exit')
    expect(agentErrorKey(errored)).toBe(agentErrorKey(errored))
  })
})
