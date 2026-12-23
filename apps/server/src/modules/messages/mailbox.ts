/**
 * The PULL path — extracted from `MessageDeliveryService` (POD-1397).
 *
 * The delivery service pushes a message toward a live PTY and waits for proof.
 * This module is the other half of the same rows' lives: replying to one,
 * reading a mailbox, dismissing a row, reminding a session that it still owes a
 * response, and the bounded waits a sender uses to learn what became of its
 * send. They are one capability because they share one confirmation rule — an
 * inbox READ is what confirms a row the push path could not, and every entry
 * point here either performs that read or reports on it.
 *
 * It owns NO mutable state, so it has no dispose contract; the bounded wait
 * (`awaitAck`) is a self-limiting poll with an injectable sleep, holding no
 * timer between calls. Nothing here waits on DELIVERY: a send answers at once
 * and the daemon's settlement confirms it later [POD-4661].
 *
 * THAT WAIT IS DELIBERATELY OUTSIDE THE DISPOSAL CONTRACT, and the exception is
 * worth stating rather than leaving to be rediscovered. Each iteration sleeps on
 * a fresh `setTimeout` that nothing retains, so there is no handle for a
 * `dispose()` to clear and no timer that outlives the deadline. The consequence:
 * if the service is disposed while a caller is mid-await, the loop wakes ONCE
 * more and reads `getMessage()` from a store that may already be shut. That is
 * the same family as POD-1390 but not its severity — one poll, 250–500ms,
 * read-only, and the caller is still holding the promise it asked for. Giving
 * it an abort would mean deciding what a caller mid-`awaitAck` should
 * observe at shutdown, which is a real question and not this issue's.
 * [POD-1385 review of POD-1397]
 *
 * It composes over the delivery service rather than reaching into it: the one
 * send path, the transition ledger and the sender label all arrive as ports.
 * This is the shape POD-320 established for `issues/service`.
 */

import { createLogger, describeError } from '@podium/logger'
import type { IssueId, SessionId, SessionMeta } from '@podium/model'
import { asIssueId, asSessionId, isMessagePending } from '@podium/model'
import type { MessageKind, MessageLifecycle, MessageRow, MessageUrgency } from '../../store'
import { type MessagesRepository, moved } from '../../store/messages'
import type { NotificationArbiter } from '../../store/notification-facts'
import type { IssueService } from '../issues/service'
import type { QueuedRetract } from '../sessions/inbox'
import { MailRefusal } from './refusal'
import type { MessageSender, MessageSendInput, MessageSendResult } from './types'
import { commitMessages, type MessageWriter } from './writer'

const log = createLogger('server:mailbox')

/**
 * Ports, narrowed from the real collaborators rather than restated.
 */
export interface MessageMailboxDeps {
  messages: Pick<
    MessagesRepository,
    | 'getMessage'
    | 'listDeliveredUnacked'
    | 'listLedger'
    | 'listMessagesFor'
    | 'listSettleNotifiable'
    | 'markRead'
    | 'markCancelled'
    | 'markReminded'
    | 'requestRetract'
    // The per-reader ledger the nag counts [POD-1379] — distinct from `markRead`,
    // which moves the SHARED delivery status for the message as a whole.
    | 'recordRead'
  >
  issues: {
    readonly reports: Pick<IssueService['reports'], 'resolveRef' | 'has'>
  }
  notificationArbiter: Pick<NotificationArbiter, 'retire'>
  /** ONE session by id — the only session read the mailbox makes [POD-3857].
   *  The full-list port it used to carry alongside this was never called. */
  sessionById(sessionId: SessionId): Promise<SessionMeta | undefined>
  now(): string
  /** Legacy mirror read-marking (store.issues.markIssueMessagesRead): a
   *  substrate inbox read must consume the mirror row's unread status too, or
   *  mailPending's legacy fallback keeps nagging. Drop with the table. */
  /** `Promise<void>`, not `void | Promise<void>` [POD-3820]: the mirror is a
   *  store write, and the loose union let a `void`-returning wiring through. */
  mirrorMarkIssueMailRead?(
    issueId: IssueId,
    ids: string[],
    /** The session that read it, whose owner's read marker this is; `null`
     *  when nobody did (POD-6291). */
    reader: SessionId | null,
  ): Promise<void>
  /** THE send path. A reply is an ordinary send with a server-computed
   *  recipient, so it goes through the same clamps, brakes and ledger. */
  send(
    writer: MessageWriter,
    from: MessageSender,
    input: MessageSendInput,
  ): MessageSendResult | Promise<MessageSendResult>
  /** Ask the session holding the message to withdraw its queued row; see
   *  {@link QueuedRetract}. `not-queued` when no session queue holds it. */
  retractQueuedInput(message: MessageRow, writer: MessageWriter): Promise<QueuedRetract>
  /** The recipient read it (POD-9031): withdraw the copy still queued for the agent, so a
   *  later resume does not type it. Optional for test wirings without a session queue. */
  withdrawReadCopy?(message: MessageRow): Promise<void>
  /** The transition ledger — a read is a status transition like any other. */
  emitTransition(
    message: MessageRow,
    kind: string,
    extra?: Record<string, unknown>,
  ): void | Promise<void>
  /** The rendered sender label, for a reminder's render-ready row. */
  fromLabel(message: MessageRow): string | Promise<string>
}

export class MessageMailbox {
  constructor(private readonly deps: MessageMailboxDeps) {}

  async replyTarget(
    original: MessageRow,
  ): Promise<{ kind: 'issue' | 'session' | 'operator'; id?: string }> {
    if (original.fromKind === 'agent') {
      const fromSession = original.fromSession ? asSessionId(original.fromSession) : undefined
      const known = fromSession ? (await this.deps.sessionById(fromSession)) !== undefined : false
      if (original.fromSession && known) {
        return { kind: 'session', id: original.fromSession }
      }
      // Harden against legacy ref-string senders (#463): rows migrated by 016
      // held `issue:#N` in from_issue; anything that doesn't resolve to a real
      // issue must NOT reach the issue_messages mirror's FK — fall through.
      if (original.fromIssue) {
        const id = await this.resolveIssueIdSafe(original.fromIssue)
        if (id) return { kind: 'issue', id }
      }
      if (original.fromSession) return { kind: 'session', id: original.fromSession }
    }
    return { kind: 'operator' }
  }

  /** Resolve an issue ref/id to a VERIFIED existing issue id, or null. Accepts
   *  a legacy `issue:#N` sender ref (#463) as well as `#N` / `iss_…`; an
   *  ambiguous or unknown ref returns null instead of throwing. */
  private async resolveIssueIdSafe(ref: string): Promise<string | null> {
    const issues = this.deps.issues
    const bare = ref.startsWith('issue:') ? ref.slice('issue:'.length) : ref
    try {
      const id = await issues.reports.resolveRef(bare)
      return (await issues.reports.has(id)) ? id : null
    } catch {
      return null
    }
  }

  /** Reply to a message: the recipient is computed server-side from the
   *  original's sender (never caller-supplied). Default kind 'ack' — writing it
   *  stamps acked_by on the original in the same transaction (see send).
   *
   *  A response is PULL-delivered [POD-835 §04b]: the default urgency is `fyi`, so
   *  the reply lands in the requester's mailbox and surfaces at its next natural
   *  stop — it is NEVER pushed as a next-turn that starts a fresh turn (an ack is
   *  never itself ackable, and every ack used to burn a recipient turn). */
  async sendReply(
    writer: MessageWriter,
    from: MessageSender,
    input: {
      inReplyTo: string
      body: string
      kind?: MessageKind
      urgency?: MessageUrgency
      lifecycle?: MessageLifecycle
      terminalInUnit?: boolean
    },
  ): Promise<MessageSendResult> {
    const original = await this.deps.messages.getMessage(input.inReplyTo)
    if (!original) throw new MailRefusal('target-not-found', `unknown message ${input.inReplyTo}`)
    return await this.deps.send(writer, from, {
      to: await this.replyTarget(original),
      body: input.body,
      kind: input.kind ?? 'ack',
      inReplyTo: original.id,
      threadId: original.threadId,
      urgency: input.urgency ?? 'fyi',
      lifecycle: input.lifecycle ?? 'wait',
      ...(input.terminalInUnit ? { terminalInUnit: true } : {}),
    })
  }

  /** Delivered-but-unacked (unexpired) messages awaiting `sessionId`'s reply. */
  async deliveredUnacked(sessionId: SessionId): Promise<MessageRow[]> {
    return await this.deps.messages.listDeliveredUnacked(sessionId, this.deps.now())
  }

  /** The messages that would produce a settle notice for `sessionId` right now
   *  (#468): asked-for-something + not-already-notified. The relay guard uses it
   *  to skip the git-log stitch work when nothing is notifiable. */
  async settleNotifiable(sessionId: SessionId): Promise<MessageRow[]> {
    return await this.deps.messages.listSettleNotifiable(sessionId, this.deps.now())
  }

  /**
   * The stop-hook's single-reminder set: delivered-but-unfulfilled messages that
   * REQUESTED a response [POD-835 §04b] (expects_response — the store gates it;
   * urgency no longer decides, since a `--expect-response fyi` note still owes a
   * reply), never reminded about before. Marking happens here — each message earns
   * exactly ONE reminder, persisted, then the steward fallback owns it. Returns
   * render-ready rows for the daemon's block reason.
   */
  async pendingReminders(
    writer: MessageWriter,
    sessionId: SessionId,
  ): Promise<{ id: string; from: string; body: string }[]> {
    const at = this.deps.now()
    const out: { id: string; from: string; body: string }[] = []
    for (const m of await this.deps.messages.listDeliveredUnacked(sessionId, at)) {
      const reminded = await commitMessages(
        writer,
        async (scope) => await this.deps.messages.markReminded(scope, m.id, at),
      )
      if (!reminded) continue
      out.push({ id: m.id, from: await this.deps.fromLabel(m), body: m.body })
    }
    return out
  }

  /**
   * Deterministic settle fallback: the target
   * session settled (finished/errored) leaving a REQUESTED response unfulfilled
   * (expects_response, not stamped by any in-thread reply). One system-kind
   * notification per such message, stitched with issue stage + last commit, routed
   * like a reply. Suppression is the acked_by null-check — a genuine reply from the
   * recipient that landed first empties the query; one racing after this produces
   * duplicate information, never lost information. This notice is itself a
   * `kind:'notification'` and can never stamp acked_by, so it never masks its own
   * target's unanswered state. System clamps (next-turn/wait) apply.
   */
  async systemAckFallback(
    writer: MessageWriter,
    sessionId: SessionId,
    context: {
      outcome: string
      issueSeq?: number
      issueStage?: string
      lastCommit?: string
      /** #285 pass-through: the settled session's assigned workflow step, when
       *  one was stamped at spawn — the notice flags it as unresolved. */
      workflowStepId?: string
      /** Fact claimed by the steward for this notification emission. */
      notificationFact?: { factKey: string; target: string }
    },
  ): Promise<void> {
    // #468 / [POD-835]: only messages that REQUESTED a response (expects_response)
    // and have not already produced a settle notice. The store gates it (an ordinary
    // message owes no reply) and the once-per-message rule (a prior notification is
    // the marker). One notice PER MESSAGE — not per sender-group — so every message
    // carries its own in_reply_to marker; a group notice referencing only the latest
    // would leave the others unmarked and re-fire them on the next settle (the loop
    // that sent one message 7 notices in 33 minutes).
    const rows = await this.deps.messages.listSettleNotifiable(sessionId, this.deps.now())
    if (rows.length === 0) return
    const stitch = [
      context.issueSeq != null
        ? `issue #${context.issueSeq}${context.issueStage ? ` stage=${context.issueStage}` : ''}`
        : null,
      context.lastCommit ? `last commit: ${context.lastCommit}` : null,
      context.workflowStepId
        ? `workflow step ${context.workflowStepId} unresolved (no report from the worker)`
        : null,
    ].filter(Boolean)
    for (const m of rows) {
      await this.deps.send(
        writer,
        { kind: 'system', name: 'steward' },
        {
          to: await this.replyTarget(m),
          kind: 'notification',
          inReplyTo: m.id,
          // System caps are next-turn/wait; ask for the cap so a settle notice
          // lands as the sender's immediate next turn (clamp matrix enforces).
          urgency: 'next-turn',
          lifecycle: 'wait',
          body:
            `Session ${sessionId} ${context.outcome} without responding to your message ${m.id} ` +
            `(you sent it --expect-response).` +
            (stitch.length ? ` ${stitch.join(' · ')}.` : '') +
            ` Use the read toolkit (podium session status/read) if you need more.`,
          ...(context.notificationFact ? { notificationFact: context.notificationFact } : {}),
        },
      )
    }
  }

  /** Message lookup for the read surfaces (gate/CLI). */
  async message(id: string): Promise<MessageRow | null> {
    return await this.deps.messages.getMessage(id)
  }

  /** The per-issue / per-session delivery ledger (#237) —
   *  a pure read (never consumes queued status). */
  async ledger(q: {
    issueId?: IssueId
    sessionId?: SessionId
    limit?: number
  }): Promise<MessageRow[]> {
    return await this.deps.messages.listLedger(q)
  }

  async awaitAck(
    messageId: string,
    opts: { timeoutMs: number; pollMs?: number; sleep?(ms: number): Promise<void> },
  ): Promise<MessageRow | null> {
    const pollMs = opts.pollMs ?? 500
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
    const deadline = Date.now() + opts.timeoutMs
    for (;;) {
      const m = await this.deps.messages.getMessage(messageId)
      if (m?.ackedBy) return await this.deps.messages.getMessage(m.ackedBy)
      if (Date.now() >= deadline) return null
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())))
    }
  }

  /** Inbox listing for a set of recipient principals, oldest first. */
  async inbox(
    principals: { kind: 'issue' | 'session' | 'operator'; id?: string | null }[],
    opts?: { limit?: number },
  ): Promise<MessageRow[]> {
    const rows = (
      await Promise.all(
        principals.map(
          async (p) => await this.deps.messages.listMessagesFor(p, { limit: opts?.limit ?? 50 }),
        ),
      )
    ).flat()
    rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    return rows.slice(-(opts?.limit ?? 50))
  }

  /**
   * Inbox read for `podium mail inbox`. When `consume` is set (the RECIPIENT is
   * reading its own box) the returned rows are read — the PULL-path
   * confirmation [POD-834 §04d]: an unconfirmed row is confirmed, and every
   * row gains its first `read_at` — with the legacy issue_messages mirror kept
   * in step so the stop-hook/prime pending counts stop nagging on either
   * surface.
   */
  async readInbox(
    writer: MessageWriter,
    principals: { kind: 'issue' | 'session' | 'operator'; id?: string | null }[],
    opts?: { consume?: SessionId | null; limit?: number },
  ): Promise<MessageRow[]> {
    const rows = await this.inbox(
      principals,
      opts?.limit !== undefined ? { limit: opts.limit } : {},
    )
    if (opts?.consume === undefined) return rows
    const at = this.deps.now()
    // ONE ROW AT A TIME (POD-6625). Inside a sync write's unit every read mark
    // below is a savepoint on that unit, and savepoints are a stack: marked in
    // parallel, the second row's commit (or the first row's receipt write)
    // addresses the unit while a sibling's savepoint is open, and the executor
    // refuses it with ParallelNestedTransactionError — the whole inbox read
    // rolls back. Sequential is also what an inbox of a handful of rows costs.
    const out: MessageRow[] = []
    for (const m of rows) {
      // Per-READER receipt first [POD-1379]: this session has now been shown the
      // row whatever a peer on the same issue mailbox already did to the shared
      // delivery ledger — otherwise a message a peer consumed keeps nagging.
      if (opts.consume) await this.deps.messages.recordRead(m.id, opts.consume, at)
      if (!readable(m) || m.toKind === 'operator') {
        out.push(m)
        continue
      }
      const { firstRead } = await commitMessages(
        writer,
        async (scope) => await this.deps.messages.markRead(scope, m.id, opts.consume ?? null, at),
      )
      if (!firstRead) {
        out.push(m)
        continue
      }
      await this.retireNotificationFact(m, at)
      await this.withdrawReadCopy(m)
      if (m.toKind === 'issue' && m.toId) {
        try {
          await this.deps.mirrorMarkIssueMailRead?.(asIssueId(m.toId), [m.id], opts.consume ?? null)
        } catch (err) {
          log.warn('a read message stays unread in its issue mailbox', { messageId: m.id, err })
        }
      }
      const read = {
        ...m,
        deliveryStatus: 'confirmed' as const,
        readAt: at,
        deliveredTo: m.deliveredTo ?? opts.consume ?? null,
      }
      await this.deps.emitTransition(read, 'message.read')
      out.push(read)
    }
    return out
  }

  /** Explicitly clear one recipient-owned message without opening the inbox.
   * Reuses the read, the existing way a message is cleared. */
  async dismiss(
    writer: MessageWriter,
    messageId: string,
    consume: string | null,
  ): Promise<MessageRow> {
    const message = await this.deps.messages.getMessage(messageId)
    if (!message) throw new MailRefusal('target-not-found', 'unknown message ' + messageId)
    const at = this.deps.now()
    // Clearing it is seeing it, for this reader [POD-1379].
    if (consume) await this.deps.messages.recordRead(message.id, asSessionId(consume), at)
    let firstRead = false
    if (readable(message)) {
      firstRead = (
        await commitMessages(
          writer,
          async (scope) => await this.deps.messages.markRead(scope, message.id, consume, at),
        )
      ).firstRead
      if (message.toKind === 'issue' && message.toId) {
        try {
          await this.deps.mirrorMarkIssueMailRead?.(
            asIssueId(message.toId),
            [message.id],
            consume ? asSessionId(consume) : null,
          )
        } catch (err) {
          log.warn('a read message stays unread in its issue mailbox', {
            messageId: message.id,
            err,
          })
        }
      }
    }
    const dismissed = (await this.deps.messages.getMessage(messageId)) ?? message
    if (firstRead) {
      await this.deps.emitTransition(dismissed, 'message.read')
      await this.withdrawReadCopy(dismissed)
    }
    await this.retireNotificationFact(message, at)
    return dismissed
  }

  /** A read message's queued copy goes (POD-9031); a failure loses nothing the read needs. */
  private async withdrawReadCopy(message: MessageRow): Promise<void> {
    try {
      await this.deps.withdrawReadCopy?.(message)
    } catch (error) {
      log.warn('the queued copy of a read message could not be withdrawn', {
        messageId: message.id,
        err: describeError(error),
      })
    }
  }

  /**
   * THE SENDER RETRACTS A PENDING MESSAGE (POD-4776; POD-4720 §4 rule 5).
   *
   * A request, not a verdict. The stamp goes on the row first, so every device
   * shows the retract as asked; then the session holding the message is asked
   * to withdraw it, and only the daemon holding the row — or the fact that no
   * daemon ever had it — makes it `cancelled` (through that session's
   * withdrawal, {@link MessageDeliveryService.onQueuedInputWithdrawn}). A
   * message the daemon had started typing keeps its status, which beside the
   * stamp reads "too late". One whose machine is away stays pending with the
   * retract stored on its queued row, and the daemon answers it on reconnect.
   *
   * The one case decided here: no queued row anywhere and never handed on
   * (`stored`) — nothing past the server holds it, so it is cancelled now.
   */
  async cancel(writer: MessageWriter, messageId: string): Promise<MessageRow> {
    return await this.finishRetract(writer, await this.requestRetract(writer, messageId))
  }

  /** The retract's request: the stamp on the row (POD-6525: a write's half). */
  async requestRetract(writer: MessageWriter, messageId: string): Promise<MessageRow> {
    const message = await this.deps.messages.getMessage(messageId)
    if (!message) throw new MailRefusal('target-not-found', 'unknown message ' + messageId)
    // The sentinel text is matched by the callers that treat a lost race as benign.
    if (!isMessagePending(message.deliveryStatus)) {
      throw new MailRefusal('conflict', 'message is no longer queued')
    }
    const at = this.deps.now()
    await commitMessages(
      writer,
      async (scope) => await this.deps.messages.requestRetract(scope, message.id, at),
    )
    return (await this.deps.messages.getMessage(message.id)) ?? message
  }

  /** Withdraw through the session's rows in the retract's write, or settle a
   *  message nothing past the server ever held. A machine-held row waits on its command. */
  async finishRetract(writer: MessageWriter, message: MessageRow): Promise<MessageRow> {
    const outcome = await this.deps.retractQueuedInput(message, writer)
    if (outcome === 'not-queued') return await this.cancelStoredRetract(writer, message)
    return (await this.deps.messages.getMessage(message.id)) ?? message
  }

  /** Nothing past the server held a still-stored row: its retract is a guarded row move. */
  async cancelStoredRetract(writer: MessageWriter, message: MessageRow): Promise<MessageRow> {
    const outcome = await commitMessages(
      writer,
      async (scope) =>
        await this.deps.messages.markCancelled(scope, message.id, { onlyFrom: 'stored' }),
    )
    const current = (await this.deps.messages.getMessage(message.id)) ?? message
    if (moved(outcome)) {
      await this.deps.emitTransition(current, 'message.cancelled')
    }
    return current
  }

  private async retireNotificationFact(message: MessageRow, at: string): Promise<void> {
    if (!message.factKey || !message.factTarget) return
    await this.deps.notificationArbiter.retire(message.factKey, message.factTarget, at)
  }
}

/** A read can still do something: confirm a pending row, or stamp the first
 *  read on a confirmed one. */
function readable(message: MessageRow): boolean {
  return (
    isMessagePending(message.deliveryStatus) ||
    (message.deliveryStatus === 'confirmed' && !message.readAt)
  )
}
