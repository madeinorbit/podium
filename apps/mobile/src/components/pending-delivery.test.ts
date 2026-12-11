/**
 * THE LINE UNDER A PHONE BUBBLE, FROM THE SERVER'S RECORD (POD-4885).
 *
 * The record goes through the same projection the chat uses, then through the
 * phone's row and its line — so a status reaches the words a person reads.
 */

import { projectConversation } from '@podium/client-core/conversation'
import { asSessionId, type MessageRecordWire } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { pendingMetaLine, pendingTurnOf } from './pending-delivery'

const record = (status: string, over: Partial<MessageRecordWire> = {}): MessageRecordWire => ({
  id: 'msg-1',
  sessionId: asSessionId('s1'),
  senderUserId: 'usr_me',
  body: 'the words',
  createdAt: '2026-09-29T10:00:00.000Z',
  status: status as MessageRecordWire['status'],
  ...over,
})

/** The phone's line for a message whose record says `status`. */
function lineFor(status: string, over: Partial<MessageRecordWire> = {}, machine?: string): string {
  const [bubble] = projectConversation({
    turns: [],
    records: [record(status, over)],
    transcriptIds: new Set(),
    seenOpen: new Set(),
    hidden: new Set(),
  })
  if (!bubble) throw new Error(`no bubble for a ${status} record`)
  return pendingMetaLine(pendingTurnOf(bubble, machine))
}

describe('the line under a phone bubble', () => {
  it('says the agent has a message its program accepted', () => {
    expect(lineFor('accepted')).toBe('accepted by the agent')
  })

  it('keeps the words it had for the other statuses', () => {
    expect(lineFor('stored')).toBe('waiting its turn')
    expect(lineFor('dispatched')).toBe('sent')
    expect(lineFor('typed')).toBe('sent')
    expect(lineFor('unknown')).toBe('not confirmed')
    expect(lineFor('failed')).toBe('not delivered')
    expect(lineFor('cancelled')).toBe('retracted')
  })

  it('says a retract of an accepted message came too late', () => {
    expect(lineFor('accepted', { retractRequestedAt: '2026-09-29T10:00:01.000Z' })).toBe(
      'too late to retract — already typed',
    )
  })

  it('says where a queued message stands, naming the machine (POD-8292)', () => {
    expect(lineFor('dispatched', { queue: {} }, 'studio')).toBe('waiting its turn')
    expect(
      lineFor('dispatched', { queue: { waitingReason: 'partition-backlog-full' } }, 'studio'),
    ).toBe('waiting · studio has too much waiting')
    expect(lineFor('dispatched', { queue: { atMachine: true } }, 'studio')).toBe('sent to studio')
    expect(lineFor('dispatched', { queue: { atMachine: true } })).toBe('sent to its machine')
    const asked = { retractRequestedAt: '2026-09-29T10:00:01.000Z' }
    expect(
      lineFor('dispatched', { ...asked, queue: { atMachine: true, retract: 'waiting' } }, 'studio'),
    ).toBe('withdrawing, waiting for studio')
    expect(
      lineFor('dispatched', { ...asked, queue: { atMachine: true, retract: 'sent' } }, 'studio'),
    ).toBe('retracting…')
    expect(
      lineFor('dispatched', { ...asked, queue: { atMachine: true, retract: 'failed' } }, 'studio'),
    ).toBe('could not be withdrawn')
  })

  it('reads a status this build does not know as sent, and does not throw', () => {
    expect(lineFor('a-status-from-a-newer-server')).toBe('sent')
  })
})

/** The phone's line for this device's own send while it is in `state`. */
function localLine(
  state: 'sending' | 'queued' | 'sent' | 'failed' | 'interrupted',
  error?: string,
): string {
  const [bubble] = projectConversation({
    turns: [
      {
        id: 'pending-1',
        deliveryId: 'msg-local',
        text: 'a long prompt',
        wire: 'a long prompt',
        at: 0,
        state,
        kind: 'message',
        ...(error ? { error } : {}),
      },
    ],
    records: [],
    transcriptIds: new Set(),
    seenOpen: new Set(),
    hidden: new Set(),
  })
  if (!bubble) throw new Error(`no bubble for a ${state} send`)
  return pendingMetaLine(pendingTurnOf(bubble))
}

describe('a send from this phone, from the press to its answer (POD-2423)', () => {
  it('reads as on its way the moment it is pressed', () => {
    expect(localLine('sending')).toBe('sending…')
  })

  it('then sent, or waiting its turn behind a running one', () => {
    expect(localLine('sent')).toBe('sent')
    expect(localLine('queued')).toBe('waiting its turn')
  })

  it('or not sent, carrying its retry rather than inviting a second copy', () => {
    const [bubble] = projectConversation({
      turns: [
        {
          id: 'pending-1',
          deliveryId: 'msg-local',
          text: 'a long prompt',
          wire: 'a long prompt',
          at: 0,
          state: 'failed',
          kind: 'message',
          error: 'offline',
        },
      ],
      records: [],
      transcriptIds: new Set(),
      seenOpen: new Set(),
      hidden: new Set(),
    })
    const row = pendingTurnOf(bubble!)
    expect(row.failed).toBe('offline')
    expect(pendingMetaLine(row)).toBe('not sent')
  })

  it('says a stopped turn was interrupted, not that the words never left', () => {
    expect(localLine('interrupted')).toBe('interrupted')
  })
})
