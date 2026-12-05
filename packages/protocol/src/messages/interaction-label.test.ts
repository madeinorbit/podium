import { asSessionId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { encodeDaemonMessage, parseDaemonMessage, RuntimeEventMessage } from '../daemon'
import { encode } from './codec'
import { interactionsForWire } from './interaction-label'

const event = {
  ev: 'answered' as const,
  id: 'ask-one',
  at: '2026-12-05T00:00:00.000Z',
}
const envelope = {
  at: event.at,
  provenance: 'live' as const,
  observerGeneration: 2,
  turnEpoch: 1,
  cursor: { segmentId: 'segment', components: { seq: 1 } },
}

describe('answer attribution during rolling upgrades', () => {
  it.each(['superagent', 'agent'])('decodes the %s label as one internal agent value', (label) => {
    const frame = {
      type: 'runtimeEvent',
      sessionId: asSessionId('s1'),
      event: { ...envelope, t: 'interaction', ev: { ...event, answeredBy: label } },
    }
    const parsed = parseDaemonMessage(JSON.stringify(frame))
    expect(parsed).toMatchObject({ event: { ev: { answeredBy: 'agent' } } })
  })

  it('keeps the old encoded label for an older peer on both JSON encoders', () => {
    const frame = RuntimeEventMessage.parse({
      type: 'runtimeEvent',
      sessionId: asSessionId('s1'),
      event: { ...envelope, t: 'interaction', ev: { ...event, answeredBy: 'agent' } },
    })
    expect(JSON.parse(encodeDaemonMessage(frame))).toMatchObject({
      event: { ev: { answeredBy: 'superagent' } },
    })
    expect(JSON.parse(encode(frame as never))).toMatchObject({
      event: { ev: { answeredBy: 'superagent' } },
    })
    expect(frame.event).toMatchObject({ ev: { answeredBy: 'agent' } })
  })

  it('converts an interaction row at the HTTP response boundary', () => {
    const row = {
      id: 'ask-one',
      sessionId: 's1',
      kind: 'question',
      askedAt: event.at,
      answeredBy: 'agent',
    }
    expect(interactionsForWire([row])).toMatchObject([{ answeredBy: 'superagent' }])
    expect(row.answeredBy).toBe('agent')
  })

  it('preserves arbitrary user JSON with a similarly named field', () => {
    const data = { answer: { answeredBy: 'agent', text: 'keep this text' } }
    expect(interactionsForWire(data)).toEqual(data)
  })
})
