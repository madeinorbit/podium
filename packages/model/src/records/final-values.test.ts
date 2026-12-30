import { describe, expect, it } from 'vitest'
import type { AgentState } from '../entities/agent-state'
import { finalValuesAfter, type SessionFinalValues, savedOfAgentState } from './live-payloads'

const at = (minute: number) => new Date(Date.UTC(2026, 11, 29, 10, minute)).toISOString()
const saved = (state: AgentState) => savedOfAgentState(state, at(0))
const error = { class: 'rate_limit', retryable: false }
const before: SessionFinalValues = {
  finalActivityAt: at(10),
  finalTurnFinishedAt: at(9),
  finalState: { state: 'error', since: at(9), error },
}

describe('finalValuesAfter', () => {
  it('takes the later of each time, in whatever form it is written', () => {
    const state = saved({ state: 'error', since: at(9), error, turnFinishedAt: at(8) })
    expect(finalValuesAfter(before, { activityAt: at(5), state }, 'at-stop')).toEqual(before)
    const offset = '2026-12-29T12:30:00.000+02:00'
    expect(finalValuesAfter(before, { activityAt: offset }, 'at-stop').finalActivityAt).toBe(offset)
    expect(
      finalValuesAfter(
        { ...before, finalTurnFinishedAt: null },
        { activityAt: null, state },
        'at-stop',
      ).finalTurnFinishedAt,
    ).toBe(at(8))
  })

  it('leaves the state when nothing was reported since the start', () => {
    const unknown = saved({ state: 'unknown', since: at(20), turnFinishedAt: at(9) })
    for (const state of [undefined, unknown])
      for (const when of ['at-stop', 'after-stop'] as const)
        expect(finalValuesAfter(before, { activityAt: null, state }, when)).toEqual(before)
  })

  it('takes an idle at the stop, and after it only with a newer finished turn', () => {
    const idle = (turnFinishedAt: string) => ({
      activityAt: null,
      state: saved({ state: 'idle', since: at(20), turnFinishedAt }),
    })
    expect(finalValuesAfter(before, idle(at(9)), 'at-stop').finalState).toBeNull()
    expect(finalValuesAfter(before, idle(at(9)), 'after-stop')).toEqual(before)
    expect(finalValuesAfter(before, idle(at(15)), 'after-stop')).toEqual({
      ...before,
      finalTurnFinishedAt: at(15),
      finalState: null,
    })
  })

  it('keeps the content of a request and leaves the rest of the state out', () => {
    const need = { kind: 'plan', summary: 'Ready' } as const
    const state = saved({ state: 'blocked', since: at(12), need, turnStartedAt: at(11) })
    expect(finalValuesAfter(before, { activityAt: null, state }, 'after-stop').finalState).toEqual({
      state: 'blocked',
      since: at(12),
      need,
    })
  })
})
