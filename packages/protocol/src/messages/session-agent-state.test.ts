import { CONFIRMED_AGENT_ACTIVITY_MAX_AGE_MS } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { AGENT_STATE_OBSERVATION_REFRESH_MS } from './session-agent-state'

describe('AGENT_STATE_OBSERVATION_REFRESH_MS (POD-8033)', () => {
  it('is at most half of the age a silent working phase stays confirmed', () => {
    expect(AGENT_STATE_OBSERVATION_REFRESH_MS).toBeGreaterThan(0)
    expect(AGENT_STATE_OBSERVATION_REFRESH_MS).toBeLessThanOrEqual(
      CONFIRMED_AGENT_ACTIVITY_MAX_AGE_MS / 2,
    )
  })
})
