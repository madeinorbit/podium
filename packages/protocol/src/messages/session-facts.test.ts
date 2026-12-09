/**
 * One value, one path (POD-8002): a session's model, mode and colour are machine report values,
 * and the title one too. No frame and no runtime event metadata carries them any more.
 */
import { describe, expect, it } from 'vitest'
import { parseDaemonMessage } from '../daemon'
import { MACHINE_REPORT_KINDS } from './machine-reports'
import { SessionMetadataChange } from './runtime'
import { cutSessionFact } from './session-facts'

describe('session facts on the wire', () => {
  it('the model, mode and colour are value kinds', () => {
    for (const kind of ['sessionModel', 'sessionMode', 'sessionColor'] as const)
      expect(MACHINE_REPORT_KINDS[kind].form).toBe('value')
  })

  it('no frame carries them', () => {
    for (const frame of [
      { type: 'agentModel', sessionId: 's', model: 'm' },
      { type: 'agentMode', sessionId: 's', mode: 'plan' },
      { type: 'agentColor', sessionId: 's', color: 'blue' },
    ])
      expect(() => parseDaemonMessage(JSON.stringify(frame))).toThrow()
  })

  it('runtime event metadata has no title, model or colour arm', () => {
    expect(SessionMetadataChange.options.map((option) => option.shape.kind.value).sort()).toEqual([
      'context',
      'context-observation',
    ])
    for (const change of [
      { kind: 'title', source: 'osc', title: 't' },
      { kind: 'model', source: 'native', model: 'm' },
      { kind: 'color', source: 'transcript', color: 'blue' },
    ])
      expect(SessionMetadataChange.safeParse(change).success).toBe(false)
  })

  it('cuts a long name without splitting a surrogate pair', () => {
    expect(cutSessionFact('abc', 3)).toBe('abc')
    expect(cutSessionFact('abcd', 3)).toBe('ab…')
    const cut = cutSessionFact(`a${'😀'.repeat(3)}`, 4)
    expect(cut.length).toBeLessThanOrEqual(4)
    const beforeEllipsis = cut.charCodeAt(cut.length - 2)
    expect(beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff).toBe(false)
  })
})
