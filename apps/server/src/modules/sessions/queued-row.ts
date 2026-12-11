/**
 * A STORED QUEUED ROW, AS THE INBOX AND THE DELIVERY COMMAND READ IT (POD-8062): one decode of a
 * `queued_messages` row, shared by the session inbox (`session-wiring.ts`) and `session.deliver`
 * (`deliver-command.ts`), which reads its rows from the store in any process.
 */
import { createLogger } from '@podium/logger'
import { asUserId, type SessionId } from '@podium/model'
import { asDelegationRef } from '@podium/protocol'
import { RuntimeAttachmentRef } from '@podium/protocol/daemon'
import type { SyncRepository } from '@podium/sync'
import { inboxActorFromColumns, type QueuedInboxMessage } from './inbox'

const log = createLogger('server:queued-row')

export type QueuedMessageRow = Awaited<ReturnType<SyncRepository['listQueuedMessages']>>[number]

/** A queued row's stored file refs (POD-4795). Only the inbox writes the column, from refs
 *  already checked against the session; a value that no longer decodes is reported, and the row
 *  goes on as text alone rather than blocking the session's whole queue. */
function storedQueueAttachments(json: string | null): {
  attachments?: readonly RuntimeAttachmentRef[]
} {
  if (json === null) return {}
  try {
    const parsed = RuntimeAttachmentRef.array().safeParse(JSON.parse(json))
    if (parsed.success) return parsed.data.length ? { attachments: parsed.data } : {}
  } catch {}
  log.error('queued row file refs do not decode; typing its text only')
  return {}
}

/** A stored queued row, as the inbox reads it: from the session's list and from its claim. */
export function inboxRowOf(row: QueuedMessageRow): QueuedInboxMessage {
  return {
    id: row.id,
    text: row.text,
    queuedAt: row.queuedAt,
    attempts: row.attempts,
    deliveryOwner: row.deliveryOwner,
    deliveryJournal: row.deliveryJournal,
    inputOrigin: row.inputOrigin,
    principal: {
      kind: row.principalKind,
      principalRef: row.principalRef,
      delegation: row.delegationRef ? asDelegationRef(row.delegationRef) : null,
      attribution: {
        actor: inboxActorFromColumns(row.actorKind, row.actorId),
        onBehalfOf: row.onBehalfOf ? asUserId(row.onBehalfOf) : null,
      },
    },
    sourceMessageId: row.sourceMessageId,
    delivery: row.delivery,
    ...storedQueueAttachments(row.attachmentsJson),
    ...(row.failureReportedAt != null ? { failureReportedAt: row.failureReportedAt } : {}),
    ...(row.deliveryWaitingReason != null
      ? { deliveryWaitingReason: row.deliveryWaitingReason }
      : {}),
  }
}

/**
 * The 1-based place in `sessionId`'s queue of the row that carries the message
 * `sourceMessageId`, read live so a delivered head moves the rest up; undefined when no row
 * carries it (POD-8372: a row read, in any process).
 */
export async function queuedMessagePosition(
  sync: Pick<SyncRepository, 'listQueuedMessages'>,
  sessionId: SessionId,
  sourceMessageId: string,
): Promise<number | undefined> {
  const rows = await sync.listQueuedMessages(sessionId)
  const position = rows.findIndex((row) => row.sourceMessageId === sourceMessageId)
  return position >= 0 ? position + 1 : undefined
}
