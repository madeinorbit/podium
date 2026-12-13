/**
 * WHERE A QUEUED MESSAGE STANDS (POD-8292): the record's `queue`, as the server reads it from the
 * queued row that carries the message to its machine, becomes the bubble's state and the words
 * every client app writes under it.
 */
import { asSessionId, type MessageRecordWire } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { retractLine, sentToMachineLine, waitingReasonLine } from './delivery-lines'
import { type ConversationBubble, projectConversation } from './projection'

const record = (over: Partial<MessageRecordWire>): MessageRecordWire => ({
  id: 'msg-1',
  sessionId: asSessionId('s-1'),
  senderUserId: 'u-1',
  body: 'hello',
  createdAt: '2026-12-11T12:00:00Z',
  status: 'dispatched',
  ...over,
})

const bubbleOf = (over: Partial<MessageRecordWire>): ConversationBubble => {
  const [bubble] = projectConversation({
    turns: [],
    records: [record(over)],
    transcriptIds: new Set(),
    seenOpen: new Set(),
    hidden: new Set(),
  })
  if (!bubble) throw new Error('no bubble')
  return bubble
}

describe('the bubble of a queued message', () => {
  it('waits on the server until a delivery hands it to the machine', () => {
    expect(bubbleOf({ queue: {} })).toMatchObject({ state: 'queued', retractable: true })
    expect(bubbleOf({ queue: {} }).atMachine).toBeUndefined()
    expect(bubbleOf({ queue: { atMachine: true } })).toMatchObject({
      state: 'sent',
      atMachine: true,
      retractable: true,
    })
  })

  it('carries why the server cannot hand it on yet, while it waits', () => {
    expect(bubbleOf({ queue: { waitingReason: 'partition-backlog-full' } })).toMatchObject({
      state: 'queued',
      waitingReason: 'partition-backlog-full',
    })
  })

  it('reads a handed-on message no queue carries as on its way, and a stored one as waiting', () => {
    expect(bubbleOf({}).state).toBe('sent')
    expect(bubbleOf({}).atMachine).toBeUndefined()
    expect(bubbleOf({ status: 'stored' }).state).toBe('queued')
  })

  it('says where a withdraw stands: waiting for the machine, on its way, or not withdrawn', () => {
    const asked = { retractRequestedAt: '2026-12-11T12:01:00Z' }
    expect(bubbleOf({ ...asked, queue: { atMachine: true, retract: 'waiting' } })).toMatchObject({
      retract: 'waiting-for-machine',
      retractable: false,
    })
    expect(bubbleOf({ ...asked, queue: { atMachine: true, retract: 'sent' } }).retract).toBe(
      'requested',
    )
    expect(bubbleOf({ ...asked, queue: { atMachine: true } }).retract).toBe('requested')
    expect(bubbleOf({ ...asked, queue: { atMachine: true, retract: 'failed' } }).retract).toBe(
      'failed',
    )
  })

  it('lets the message’s own status win: typing is too late, whatever the row says', () => {
    expect(
      bubbleOf({
        status: 'typing',
        retractRequestedAt: '2026-12-11T12:01:00Z',
        queue: { atMachine: true, retract: 'failed' },
      }).retract,
    ).toBe('too-late')
  })
})

describe('the words', () => {
  it('names the machine, or says "its machine" when the client app does not know it', () => {
    expect(sentToMachineLine('studio')).toBe('sent to studio')
    expect(sentToMachineLine(undefined)).toBe('sent to its machine')
    expect(sentToMachineLine(' ')).toBe('sent to its machine')
  })

  it.each([
    ['requested', 'retracting…'],
    ['waiting-for-machine', 'withdrawing, waiting for studio'],
    ['too-late', 'too late to retract — already typed'],
    ['failed', 'could not be withdrawn'],
  ] as const)('a retract %s reads "%s"', (retract, line) => {
    expect(retractLine(retract, 'studio')).toBe(line)
  })

  it('says why a message waits, and shows a reason it does not know as named', () => {
    expect(waitingReasonLine('partition-backlog-full', 'studio')).toBe(
      'studio has too much waiting',
    )
    expect(waitingReasonLine('machine-backlog-full', undefined)).toBe(
      'its machine has too much waiting',
    )
    expect(waitingReasonLine('machine-unknown', 'studio')).toBe(
      'studio is no longer in this workspace',
    )
    expect(waitingReasonLine('something-new', 'studio')).toBe('waiting: something-new')
  })
})
