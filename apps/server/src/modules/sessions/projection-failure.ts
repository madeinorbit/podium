/**
 * A RECORD THE BOARD PROJECTION CAN NEVER PROJECT (POD-7763).
 *
 * The runtime board projection drains the event log through one durable cursor,
 * and the cursor moves only after a record's effects resolve. That is right for
 * a failure that goes away: a busy database, a lost connection, a write that
 * timed out. The record is projected again on the next drain. It is wrong for a
 * failure that comes back every time. On 2026-11-30 the interaction aggregate
 * refused one record as an identity collision; the drain retried it with every
 * later runtime event for three days, the cursor never moved, and event-log
 * retention, fenced on that cursor, let the log grow from 50k to 729k rows.
 *
 * So a failure is DETERMINISTIC when the projecting code refused the record
 * itself: a tRPC refusal (the request is wrong, not the server's state of
 * health) or a schema failure. The same record meets the same refusal on every
 * replay. Everything else, including every database and transport error, is
 * treated as transient and retried, because skipping a record a healthy server
 * would have projected loses it.
 */
import type { SessionId, UserId } from '@podium/model'
import { TRPCError } from '@trpc/server'
import { ZodError } from 'zod'
import type { EmitNoticeInput } from '../notices/emit'

/** tRPC codes that refuse the request rather than report the server's trouble. */
const REFUSAL_CODES: ReadonlySet<string> = new Set([
  'PARSE_ERROR',
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'METHOD_NOT_SUPPORTED',
  'CONFLICT',
  'PRECONDITION_FAILED',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'UNPROCESSABLE_CONTENT',
  'NOT_IMPLEMENTED',
])

export function isDeterministicProjectionFailure(err: unknown): boolean {
  if (err instanceof TRPCError) return REFUSAL_CODES.has(err.code)
  return err instanceof ZodError
}

/** A runtime event the projection set aside, as the operator is told about it. */
export interface ParkedRuntimeEvent {
  readonly projector: string
  readonly eventId: number
  readonly sessionId: SessionId
  /** The event's arm, and its sub-event when it has one: `interaction.asked`. */
  readonly eventKind: string
  /** When the event happened. */
  readonly at: string
  /** The refusal, as `describeError` renders it. */
  readonly error: string
}

/**
 * The operator's inbox notice for a record set aside: about the session, one
 * per record (the key holds across a replay that sets it aside again), and an
 * event notice, because nothing later clears it.
 */
export function runtimeEventSetAsideNotice(
  parked: ParkedRuntimeEvent,
  recipientUserId: UserId,
): EmitNoticeInput {
  return {
    recipientUserId,
    kind: 'runtime-event-set-aside',
    subject: { kind: 'session', id: parked.sessionId },
    title: 'Podium skipped a session event it could not process',
    body: `Event ${parked.eventId} (${parked.eventKind}, ${parked.at}) was set aside: ${parked.error}`,
    dedupeKey: `runtime-event-set-aside:${parked.projector}:${parked.eventId}`,
  }
}
