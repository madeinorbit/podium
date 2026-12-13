/**
 * WHAT A PHONE BUBBLE SAYS ABOUT ITS DELIVERY (POD-4764, POD-4776, POD-4885).
 *
 * The shared conversation controller decides where a message stands (its
 * bubble state); this turns that into the row the transcript list draws and
 * the one line under it. Kept apart from the components so the words can be
 * held by a test without rendering a transcript.
 */

import {
  type ConversationBubble,
  retractLine as retractWords,
  sentToMachineLine,
  waitingReasonLine,
} from '@podium/client-core/conversation'
import { MESSAGE_ACCEPTED_LINE } from '@podium/model'
import type { PendingTurn } from './TranscriptList'

export type LocalPendingTurn = PendingTurn & { wire: string }

/** The transcript list's row for one bubble. `machineName` names the session's
 *  machine in the lines about it (POD-8292). */
export function pendingTurnOf(bubble: ConversationBubble, machineName?: string): LocalPendingTurn {
  return {
    id: bubble.id,
    at: bubble.at,
    afterTranscriptId: bubble.afterTranscriptId,
    beforeTranscriptId: bubble.beforeTranscriptId,
    text: bubble.text,
    wire: bubble.wire,
    ...(bubble.files ? { files: bubble.files as NonNullable<PendingTurn['files']> } : {}),
    ...(bubble.state === 'failed'
      ? { failed: bubble.error ?? (bubble.notice ? 'not delivered' : 'not sent') }
      : {}),
    ...(bubble.retryable === false ? { retryable: false } : {}),
    ...(bubble.state === 'interrupted' ? { interrupted: true } : {}),
    ...(bubble.state === 'queued' ? { queued: true } : {}),
    ...(bubble.state === 'sent' || bubble.state === 'accepted' || bubble.state === 'unknown'
      ? { delivery: bubble.state }
      : {}),
    ...(bubble.notice ? { notice: bubble.notice } : {}),
    ...(bubble.retractable ? { retractable: true } : {}),
    ...(bubble.state === 'retracted' ? { retracted: true } : {}),
    ...(bubble.retract ? { retract: bubble.retract } : {}),
    ...(bubble.retractError ? { retractError: bubble.retractError } : {}),
    ...(bubble.atMachine ? { atMachine: true as const } : {}),
    ...(bubble.waitingReason ? { waitingReason: bubble.waitingReason } : {}),
    ...(machineName ? { machineName } : {}),
  }
}

/** What the line under a bubble says about a retract of it (POD-4776, POD-8292). */
export function retractLine(
  turn: Pick<PendingTurn, 'retracted' | 'retract' | 'machineName'>,
): string | undefined {
  if (turn.retracted) return 'retracted'
  return turn.retract ? retractWords(turn.retract, turn.machineName) : undefined
}

/** Why the bubble is drawn as not arriving, or undefined when it is not. */
export function pendingFailure(turn: PendingTurn): string | undefined {
  return (
    turn.failed ??
    (turn.delivery === 'unknown' ? 'not confirmed — it may or may not have arrived' : undefined)
  )
}

/** The one line under a bubble. */
export function pendingMetaLine(turn: PendingTurn): string {
  if (pendingFailure(turn)) {
    if (turn.delivery === 'unknown') return 'not confirmed'
    return turn.notice !== undefined ? 'not delivered' : 'not sent'
  }
  return (
    retractLine(turn) ??
    (turn.interrupted
      ? 'interrupted'
      : turn.queued
        ? turn.waitingReason
          ? `waiting · ${waitingReasonLine(turn.waitingReason, turn.machineName)}`
          : 'waiting its turn'
        : turn.delivery === 'accepted'
          ? MESSAGE_ACCEPTED_LINE
          : turn.delivery === 'sent'
            ? turn.atMachine
              ? sentToMachineLine(turn.machineName)
              : 'sent'
            : 'sending…')
  )
}
