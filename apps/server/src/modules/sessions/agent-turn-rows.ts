/**
 * A TURN FOR A RUNNING AGENT, QUEUED FROM ITS ROW (POD-8372).
 *
 * Every turn to an agent is one durable row of `queued_messages` under the message's id, handed
 * to its machine by a `session.deliver` command (POD-4795, POD-8062). For a running agent, what
 * the machine process's `SessionInbox.queueText` does for that turn reads and writes rows only:
 * the send's admission (a person's snoozes of the session end, a person's send moves past its
 * offer, the inbox event), the message's hand-off in the ledger, then the row and the session's
 * next delivery in one transaction. This module does the same from the session's row, so any
 * process serves it: mail and `sessions.continue` to a running agent need no session object.
 *
 * A session that is not a running agent is not this module's: a turn to a parked agent wakes
 * it, and a shell's is typed into its terminal. Both stay with the machine process
 * (`sessionInbox.receiptSend`).
 */
import { randomUUID } from 'node:crypto'
import { createLogger } from '@podium/logger'
import type { Attribution, IssueId, SessionId, UserId } from '@podium/model'
import type { TurnReceipt } from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import type { MessageWriter } from '../messages/writer'
import { ensureDeliverCommands } from './deliver-command'
import {
  archivedSessionSendReason,
  inboxActorColumns,
  MESSAGE_ENDED_REASON,
  queuedDeliveryFor,
  SYSTEM_INBOX_PRINCIPAL,
} from './inbox'
import { enqueueWithRetry } from './queued-input-retry'
import { attachmentsBelonging, type ReceiptSendInput, type ReceiptSendResult } from './receipt-send'
import type { ColumnWriter, SessionColumnWrites } from './session-column-writes'
import { liveSessionRow } from './session-gate-rows'

const log = createLogger('server:agent-turn-rows')

/** What an agent's turn is queued with: the workspace's rows and the services that write them. */
export interface AgentTurnRowParts {
  readonly store: SessionStore
  readonly columns: Pick<SessionColumnWrites, 'clearOffer'>
  /**
   * The message moves to handed-on in the ledger before its row exists (POD-4776): false when
   * it ended meanwhile, and then no row is written (`MessageDeliveryService.onQueuedInputHandingOn`).
   */
  handingOn(writer: MessageWriter, messageId: string, sessionId: SessionId): Promise<boolean>
  /** Who uploaded the chat upload `uploadId` of `issueId` (POD-2148); undefined when none. */
  chatUploadOwner(issueId: IssueId, uploadId: string): Promise<UserId | null | undefined>
  now(): number
}

/**
 * What a send into a session writes (the machine's `prepareInboxSend`, on rows): activity ends
 * every person's snooze of it, a person's send (`clearOffer`) moves the conversation past its
 * offer, and the inbox event names who sent.
 */
export async function recordInboxSendOnRows(
  parts: Pick<AgentTurnRowParts, 'store' | 'columns' | 'now'>,
  writer: ColumnWriter,
  sessionId: SessionId,
  input: { attribution: Attribution; kind: 'text' | 'answer'; clearOffer: boolean },
): Promise<void> {
  const { store } = parts
  if (await store.sessions.hasAnySnooze(sessionId)) {
    await writer.commit({
      write: async (scope) => await store.sessions.clearAllSnoozes(scope, sessionId),
    })
  }
  if (input.clearOffer) await parts.columns.clearOffer(writer, sessionId)
  await store.events.appendEvent({
    ts: new Date(parts.now()).toISOString(),
    kind: input.kind === 'answer' ? 'session.inbox.answer' : 'session.inbox.send',
    subject: sessionId,
    payload: { sessionId, attribution: input.attribution },
  })
}

/**
 * Queue one turn for `input.sessionId` when its row is a running agent, and answer as the
 * machine's `ReceiptSender` answers (`onReceipt` with the queue's answer, once); undefined when
 * the session is not a running agent.
 */
export async function sendAgentTurnOnRows(
  parts: AgentTurnRowParts,
  via: 'now' | 'queue' | 'interrupt',
  input: ReceiptSendInput,
  onReceipt?: (receipt: TurnReceipt) => void | Promise<void>,
): Promise<ReceiptSendResult | undefined> {
  const { store } = parts
  const sessionId = input.sessionId
  const row = await liveSessionRow(store, sessionId)
  if (row === undefined || row.agentKind === 'shell') return undefined
  if (row.status !== 'live' && row.status !== 'starting') return undefined
  const receipt = async (answer: TurnReceipt): Promise<void> => {
    if (onReceipt === undefined) return
    try {
      await onReceipt(answer)
    } catch (error) {
      // As the machine's sender: reconciliation may have partly committed, so it is reported
      // for inspection and neither replayed nor the message sent again.
      log.error('reconciliation failed', {
        sessionId,
        sourceMessageId: input.sourceMessageId,
        via,
        outcome: answer.outcome,
        error,
      })
    }
  }
  const refused = async (
    reason: Extract<TurnReceipt, { outcome: 'refused' }>['refusal']['reason'],
    detail: string,
  ): Promise<ReceiptSendResult> => {
    await receipt({ outcome: 'refused', refusal: { reason, detail } })
    return { ok: false, reason: detail }
  }

  const archived = archivedSessionSendReason(row)
  if (archived) return { ok: false, reason: archived }
  const issueId = row.issueId ?? undefined
  const attachments = await attachmentsBelonging(input, (_sessionId, uploadId) =>
    issueId ? parts.chatUploadOwner(issueId, uploadId) : undefined,
  )
  if (!attachments) {
    return await refused(
      'staging_failed',
      'file attachment reference was not staged for this session',
    )
  }

  const queued = async (): Promise<ReceiptSendResult> => {
    // The table's real depth, as the machine's durable queue answers it.
    const position = (await store.sync.listQueuedMessages(sessionId)).length
    await receipt({
      outcome: 'queued',
      position,
      deliveredAs: 'queue',
      at: new Date(parts.now()).toISOString(),
    })
    return { ok: true, queued: true, position }
  }
  // ONE LEDGER INTENT, ONE ROW (POD-1703): a message already queued is that turn. Its delivery
  // is asked for again, in case the last one ended without creating the next.
  const sourceMessageId = input.sourceMessageId
  if (sourceMessageId !== undefined) {
    const rows = await store.sync.listQueuedMessages(sessionId)
    if (rows.some((queuedRow) => queuedRow.sourceMessageId === sourceMessageId)) {
      await store.transact(async () => await ensureDeliverCommands(store, sessionId))
      return await queued()
    }
  }

  const principal = input.principal ?? SYSTEM_INBOX_PRINCIPAL
  const origin = input.inputOrigin ?? 'controller'
  await recordInboxSendOnRows(parts, input.writer, sessionId, {
    attribution: principal.attribution,
    kind: 'text',
    clearOffer: origin === 'human' || origin === 'controller',
  })
  if (
    sourceMessageId !== undefined &&
    !(await parts.handingOn(input.writer, sourceMessageId, sessionId))
  ) {
    return await refused('not_running', MESSAGE_ENDED_REASON)
  }
  const actor = inboxActorColumns(principal.attribution.actor)
  // THE ROW AND ITS DELIVERY IN ONE TRANSACTION (POD-8062): an id already queued inserts
  // nothing, and the session's open delivery stays the one it has.
  await store.transact(async () => {
    await enqueueWithRetry(store, {
      id: sourceMessageId ?? input.mutationId ?? randomUUID(),
      sessionId,
      text: input.text,
      queuedAt: parts.now(),
      inputOrigin: origin,
      principalKind: principal.kind,
      principalRef: principal.principalRef,
      delegationRef: principal.delegation,
      actorKind: actor.actorKind,
      actorId: actor.actorId,
      onBehalfOf: principal.attribution.onBehalfOf,
      sourceMessageId: sourceMessageId ?? null,
      delivery: via === 'interrupt' ? 'interrupt' : queuedDeliveryFor(origin),
      attachmentsJson: attachments.length ? JSON.stringify(attachments) : null,
    })
    await ensureDeliverCommands(store, sessionId)
  })
  return await queued()
}
