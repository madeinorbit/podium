import { randomUUID } from 'node:crypto'
import {
  AUTO_CONTINUE_SENDER,
  exemptFromWakeCooldown,
  type MailSenderPrincipal,
  type PlacementDecision,
  type SenderFocus,
  senderBrakeKey,
  senderFocus,
} from '@podium/commands'
import { createLogger } from '@podium/logger'
import {
  type Attribution,
  actorAgent,
  actorSystem,
  actorUser,
  asAgentIdentityId,
  asIssueId,
  asSessionId,
  asThreadId,
  type HarnessRef,
  type IssueId,
  type IssueScope,
  isIssueClosed,
  isMessageHandedOn,
  isMessagePending,
  isNotInConversationCause,
  isPersonCapability,
  isSpawnedBy,
  type MachineId,
  MessageDelivery,
  type MessageDeliveryStatus,
  type MessageHeld,
  type NotInConversationCause,
  parseSubscriptionRowId,
  type SessionId,
  type SessionMeta,
  type TranscriptItemRef,
} from '@podium/model'
import { asDelegationRef } from '@podium/protocol'
import type {
  MessageFailedCause,
  NeverTypedCause,
  QueueDrainAbandonedReason,
  RuntimeAttachmentRef,
  TurnReceipt,
} from '@podium/protocol/daemon'
import type { WriteScope } from '@podium/sync'
import { type CommandPrincipal, connectionActor } from '../../command-principal'
import { selectMailNudgeSession } from '../../issue-util'
import { failureNoticeId, spawnPromptMessageId } from '../../message-ids'
import type {
  IssueMessageRow,
  MessageKind,
  MessageLifecycle,
  MessageRow,
  MessageUrgency,
} from '../../store'
import type { EventsRepository } from '../../store/events'
import { afterCommit, spanOpen } from '../../store/executor/executor'
import { withOwnOperation } from '../../store/executor/operation-scope'
import { withReadScope } from '../../store/executor/read-scope'
import { type MessagePageCursor, type MessagesRepository, moved } from '../../store/messages'
import type { NotificationFactsRepository } from '../../store/notification-facts'
import { NotificationArbiter } from '../../store/notification-facts'
import { outsideWriteProvenance } from '../../write-provenance'
import type { IssueService } from '../issues/service'
import type { JobOutcome } from '../jobs/kinds'
import type { SessionFacts } from '../sessions/facts'
import type { InboxPrincipalReference, QueuedRetract } from '../sessions/inbox'
import { DeliveryBrakes, SPAWN_BUDGET_PER_DAY, WAKE_COOLDOWN_MS } from './brakes'
import type { MessageContextRegistry } from './context-providers'
import { DELIVERY_RECHECK_MS, requestMessageDelivery } from './delivery-job-schedule'
import { MessageMailbox } from './mailbox'
import { MailRefusal } from './refusal'
import { deliveredByAJob, MessageRenderer, principalOfRow } from './render'
import type { MessageSender, MessageSendInput, MessageSendResult, SendDisposition } from './types'
import { commitMessages, type MessageWriter } from './writer'

const log = createLogger('server:messages')

export type {
  MessageSender,
  MessageSenderIdentity,
  MessageSendInput,
  MessageSendResult,
  SendDisposition,
} from './types'
export type { MessageWriter } from './writer'

import { cursorOf, DELIVERY_TARGET_PAGE_LIMIT, type DeliveryTarget } from './targets'

/** Chain depth past which lifecycle clamps to wait (brake 3). */
export const HOP_LIMIT = 5
/** The outcome reason of a spawn refused by today's spawn budget (brake 2): its row waits for
 *  the next UTC day, when the budget is new (POD-7917). */
const SPAWN_BUDGET_EXHAUSTED = 'spawn budget exhausted'

/** The start of the UTC day after `ms` (epoch milliseconds). */
function nextUtcDay(ms: number): number {
  const day = new Date(ms)
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1)
}
export const ATTENTION_CLAIM_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** A crashed spawn attempt holds its message for at most ten minutes. */
export const SPAWN_CLAIM_TTL_MS = 10 * 60_000
/**
 * The id of the podium message a user transcript entry IS, or null
 * (transcript-echo confirmation, [POD-834]). The server-rendered frame opens
 * with `[podium message <id> · ` and closes with `[end podium message <id>]`,
 * and the entry counts only when that closing line ends it and the same id's
 * head starts a line above it (the drivers put attachment paths ahead of the
 * text, one per line).
 *
 * ONLY THE ENTRY'S OWN FRAME (POD-4860). Bodies are not escaped, so a mail that
 * quotes another mail's frame carries that id inside its own; every quoted id
 * sits above the outer closing line and never counts. An id anywhere else — a
 * person mentioning a frame, or a frame followed by more words — proves nothing.
 */
function echoedFrameId(text: string): string | null {
  const entry = text.trimEnd()
  const id = /\[end podium message (msg_[0-9a-f-]+)\]$/i.exec(entry)?.[1]
  if (!id) return null
  const head = `[podium message ${id} · `
  return entry.startsWith(head) || entry.includes(`\n${head}`) ? id : null
}

/**
 * The L1 principal projection of a sender, for the policy functions in
 * `@podium/commands`.
 *
 * `user` is `null` on BOTH sides on purpose. The re-keyed brake bucket
 * (`operator:<user>`) needs the human at the root of the delegation chain, and a
 * `MessageRow` has no column to hold one until POD-1075 lands the User
 * aggregate. Stamping the sender side alone would be worse than not stamping it:
 * `senderKey(from)` is compared against `senderKeyOfRow(row)` by the cooldown and
 * by the same-sender guard, so an asymmetric key silently disables both. So the
 * POLICY lands here as one function with its per-user behaviour tested at L1, and
 * the value arrives with the column.
 */
const principalOf = (from: MessageSender): MailSenderPrincipal =>
  ({ ...from, user: from.attribution?.onBehalfOf ?? null }) as MailSenderPrincipal

interface DeliveryAttemptOptions {
  /** Found by a delivery pass, not at send time: a dead letter tells the sender. */
  viaSweep?: boolean
  /** The pass's member lists (POD-6229); absent outside a pass. */
  members?: PassIssueMembers
  /** Cooldown reads and won claims of ONE send or delivery pass. */
  cooldowns?: Map<string, number>
  /**
   * A pass's rows held until their RECIPIENT changes (POD-7974): no live session takes them now
   * and no time will change that (an issue with no session, or only other people's; a parked
   * session or coordinator and mail that waits for its next run). The attempt adds the row's
   * id; the pass sets them no time, and a trigger re-arms the target's job when the recipient
   * changes. Absent outside a pass.
   */
  awaitingRecipient?: Set<string>
}

/** attemptDelivery's result: the transport outcome plus the sender-facing
 *  disposition [POD-834]. */
interface DeliveryOutcome {
  ok: boolean
  queued?: boolean
  reason?: string
  position?: number
  disposition: SendDisposition
}

/** A wake's spawn found its message no longer waiting: its record rolls back with the hand-off. */
class MessageEndedBeforeSpawn extends Error {}

/**
 * THE MEMBERS OF EACH ISSUE A DELIVERY PASS ATTEMPTS, READ ONCE [POD-6229].
 *
 * A pass attempts every queued row of its targets in order, and each row to an
 * issue asks which sessions are its members. Asked per row, that was the
 * issue's member projection (four statements) once per queued message, which
 * with the apply check's machine reads made one send to a session whose issue
 * held 200 messages run 1,272 statements.
 * The pass's own attempts change the members only by a wake (it resumes a
 * parked session) or a spawn (it adds one): those {@link forget} every list,
 * so the next row reads the members again, as it did before. Handing a row to
 * a live session's queue, holding it or failing it leaves them as they were.
 * A session change made elsewhere while the pass runs queues its issue again
 * (`onSessionsEligibilityChanged`), so the next pass decides with it, as it
 * would for a row attempted just before the change. A pass is one snapshot of
 * rows, so nothing is kept past it.
 */
class PassIssueMembers {
  private readonly lists = new Map<string, Promise<SessionMeta[]>>()

  async of(
    issue: { id: IssueId; worktreePath?: string | null },
    read: (worktreePath: string | null, issueId: IssueId) => Promise<SessionMeta[]>,
  ): Promise<SessionMeta[]> {
    const worktreePath = issue.worktreePath ?? null
    const key = `${issue.id}\0${worktreePath ?? ''}`
    let list = this.lists.get(key)
    if (!list) {
      list = read(worktreePath, issue.id)
      this.lists.set(key, list)
      // A failed read is not an answer: the next row asks again.
      list.catch(() => this.lists.delete(key))
    }
    return await list
  }

  forget(): void {
    this.lists.clear()
  }
}

/** Spawn-on-unresumable-wake seam (`spawn.ts`): creates the spawn's
 *  `session.launch` record in `writer`'s unit and answers the session id it
 *  targets (POD-8388); the default (absent) marks the ledger and surfaces
 *  needs-attention instead. */
export interface SpawnOnWake {
  spawn(input: { writer: MessageWriter; issueId: IssueId | null; message: MessageRow }): Promise<{
    ok: boolean
    sessionId?: SessionId
    reason?: string
  }>
}

interface InboxDeliveryInput {
  /** The delivering write's writer (POD-6602): the session inbox writes the
   *  session's row with it, and hands the message on under it. */
  writer: MessageWriter
  sessionId: SessionId
  text: string

  inputOrigin?: 'controller' | 'mail' | 'system' | 'auto_continue'
  principal: InboxPrincipalReference
  sourceMessageId: string
}

export type DeliveryContradictionEvidence =
  | { kind: 'wrapped-frame'; frameId: string; transcriptItem?: TranscriptItemRef }
  | { kind: 'driver-id'; transcriptItem: TranscriptItemRef; harnessRef: HarnessRef }

export interface DeliveryContradiction {
  messageId: string
  sessionId: SessionId
  program: string
  programVersion: string | null
  failedCause: MessageFailedCause | null
  evidence: DeliveryContradictionEvidence
}

/** The subscription a session takes to receive another person's mail to a
 *  task it works on (POD-6296). The steward has no such event, so it nudges nothing. */
export const TASK_MAIL_SUBSCRIPTION = 'issue.mail'

/** The writers the delivery service writes its own work on (POD-6602). */
export interface MessageServiceWriters {
  /** What a machine reports about the messages it was handed (`messages.daemon`). */
  readonly daemon: MessageWriter
  /** The server's own delivery work after a commit: hand-ons, retries, the
   *  boot walk, the sweep, a retract's request to the machine (`messages.delivery`). */
  readonly delivery: MessageWriter
}

export interface MessageDeliveryDeps {
  /**
   * Who a LIVE sender with no attribution acts for: the instance's only active
   * member, or `undefined` when there are none or several (POD-6285). Every
   * production sender attributes itself; this keeps a one-member instance's
   * older call shapes working and refuses them once a second person exists.
   */
  soleActiveMember(): Promise<import('@podium/model').UserId | undefined>
  /**
   * RECOVERY: the human a STORED row with no attribution is read as. Such rows
   * predate per-message attribution, when the instance had one person, its
   * first admin. Used only to read those rows, never to stamp a new one.
   */
  legacyRowOwner(): Promise<import('@podium/model').UserId>
  messages: MessagesRepository
  notificationFacts: NotificationFactsRepository
  events: EventsRepository
  /** The store's transaction: opens one or joins the caller's span as a savepoint. */
  transact<T>(write: () => Promise<T>): Promise<T>
  issues: IssueService
  sessions: {
    /** The NARROW reads delivery actually needs [POD-1653]. The full list is
     *  not an accessor — it is a reader-scoped projection that runs an
     *  authorization check (one issue row + one grants read) and a display-ref
     *  resolution PER SESSION, so resolving one recipient through it cost a full
     *  1208-session pass. Both questions delivery asks have a direct answer:
     *  `sessionById` (POD-1646) and `listSessionsForIssue` (POD-1639). Both are
     *  REQUIRED since POD-3857 — the full-list port they used to fall back to is
     *  gone, so a fixture cannot silently reintroduce the pass. */
    sessionById(sessionId: SessionId): Promise<SessionMeta | undefined>
    listSessionsForIssue(worktreePath: string | null, issueId: IssueId): Promise<SessionMeta[]>
    /** The member sessions of one issue, as cheap facts [POD-3857], read from
     *  the database where they are not resident (POD-6160). */
    readSessionFactsByIssue(worktreePath: string | null, issueId: IssueId): Promise<SessionFacts[]>
    /** Every session at or below a path, whatever issue it is on (POD-6160). */
    readSessionFactsByWorktree(worktreePath: string | null): Promise<SessionFacts[]>
    /** Live position in the SessionInbox FIFO for a ledger row already handed
     * to it by a receipt/queue delivery. */
    queuedMessagePosition?(
      sessionId: SessionId,
      sourceMessageId: string,
    ): Promise<number | undefined>
    sendText(input: InboxDeliveryInput): Promise<{
      ok: boolean
      queued?: boolean
      reason?: string
      position?: number
    }>
    queueText(input: InboxDeliveryInput): Promise<{
      ok: boolean
      queued?: boolean
      reason?: string
      position?: number
    }>
    /** Database-only withdrawal: the queued row and any session.retract join the caller's write. */
    retractQueuedMessage?(
      sessionId: SessionId,
      sourceMessageId: string,
      writer: MessageWriter,
    ): Promise<QueuedRetract>
    hasQueuedMessage?(sessionId: SessionId, sourceMessageId: string): Promise<boolean>
    /** The recipient read the message in its inbox (POD-9031): withdraw the copy queued for
     *  the agent, so no resume types it. Rows only. */
    withdrawReadMessage?(sessionId: SessionId, sourceMessageId: string): Promise<void>
    /** Cut the running turn and type this next (#237 hard interrupt): for an
     *  agent, a durable row in the interrupt delivery mode (POD-4795). */
    interruptText(input: InboxDeliveryInput): Promise<{
      ok: boolean
      queued?: boolean
      reason?: string
      position?: number
    }>
    /** Database-only turn admission, including its receipt. The served port writes the
     * FIFO row and session.deliver command; it never contacts a machine or reads agent
     * readiness. This is the only send port permitted inside the mail write. */
    admitTurn?: NonNullable<MessageDeliveryDeps['sessions']['receiptSend']>
    /**
     * THE RECEIPT PATH (POD-1761 W4), and the ONLY send port delivery uses when
     * it is wired.
     *
     * It subsumes the three verbs above rather than sitting beside them: `via`
     * carries the same choice `injectAndMark` already made, so the urgency x
     * lifecycle table is untouched and the transport it picked is simply named
     * once instead of switched on twice. For an agent every `via` is one durable
     * row under the message id (POD-4795); `onReceipt` carries the queue's own
     * answer, and the daemon's delivery outcome settles the row later by id.
     *
     * OPTIONAL, for the same reason `sessionById` above is: a great many fixtures
     * wire the three verbs and nothing else, and the fallback is the legacy path
     * they already exercise — so an unwired fixture is flag-off, never wrong.
     * `ReceiptSender` decides per session whether a receipt is coming at all; a
     * legacy-driven session gets none, and no reconciliation fires.
     */
    receiptSend?(
      via: 'now' | 'queue' | 'interrupt',
      input: InboxDeliveryInput,
      onReceipt?: (receipt: TurnReceipt) => void | Promise<void>,
    ):
      | { ok: boolean; queued?: boolean; reason?: string; position?: number }
      | Promise<{ ok: boolean; queued?: boolean; reason?: string; position?: number }>
  }
  /**
   * Legacy mailbox mirror (store.issues.addIssueMessage) — issue-addressed
   * sends dual-write so inbox/claim/pending keep working (drop with the table).
   *
   * PROMISE-TYPED BECAUSE IT WRITES THE STORE [POD-3820]. Both mirrors are
   * wired at the composition root to `funnel.run({ write })`, which opens its
   * own transaction. Typed `=> void` those `async` wirings were assignable
   * anyway and the promise was dropped inside the send's span — the POD-3802
   * shape. The honest type leaves `afterCommit` as the only hand-off that
   * compiles, and a wiring that forgets to return its promise is now an error.
   */
  mirrorIssueMail?(row: IssueMessageRow): Promise<void>
  /** Legacy mirror read-marking (store.issues.markIssueMessagesRead): a
   *  substrate inbox read must consume the mirror row's unread status too, or
   *  mailPending's legacy fallback keeps nagging. Drop with the table.
   *  `Promise<void>` for the reason {@link MessageDeliveryDeps.mirrorIssueMail} gives. */
  mirrorMarkIssueMailRead?(
    issueId: IssueId,
    ids: string[],
    /** The session that read it, whose owner's read marker this is; `null`
     *  when nobody did (POD-6291). */
    reader: SessionId | null,
  ): Promise<void>
  /** Spawn-on-wake seam; absent = unresumable wakes surface needs-attention. */
  spawnOnWake?: SpawnOnWake
  /**
   * THE SERVICE'S OWN ACCOUNTS (ADR 12 D9, POD-6602), declared origins in
   * `write-contexts.ts`. Every other messages write takes the writer of whoever
   * asked, per call: a mail command's own, a session or issue command's, a
   * server job's.
   */
  writers: MessageServiceWriters
  /** Existing notify path for needs-attention surfacing (best-effort). A
   *  notification is an external effect and its implementations reach the store,
   *  so it returns `Promise<void>` (POD-3820) and is deferred past the commit
   *  rather than fired inside the sweep's span. */
  notifyOperator?(input: { messageId: string; reason: string; body: string }): Promise<void>
  /** Human-readable machine name for cross-machine provenance [POD-658];
   *  absent (tests) = raw machine id. */
  machineName?(id: string): string | Promise<string>
  /** Last version reported by the session's machine; absent means unobserved. */
  programVersion?(sessionId: SessionId, program: string): Promise<string | undefined>
  /**
   * APPLY-TIME RE-AUTHORIZATION (ADR 3 D8 / Amendment 1 D16, POD-728).
   *
   * Mail is durable-queued: a row accepted while its sender was authorized can
   * sit in the queue until the recipient wakes, and by then the sender's rights
   * may have changed. D8 re-authorizes on every apply, and under readiness
   * §3.1.3 A1 that means RE-RESOLVING the delegation chain live rather than
   * reading a capability snapshotted at accept — which is the whole reason the
   * snapshot was refused.
   *
   * Called on every delivery attempt (the synchronous one at send, and every
   * sweep pass thereafter), plus once before the legacy mirror write. A refusal
   * DEAD-LETTERS the row with the returned reason: never silently dropped
   * (ADR 3 D9), never applied. Found at send time it returns synchronously to
   * the watching sender; found later it notifies the sender once, which is what
   * "surfaced to its sender" means.
   *
   * The reason string is the port's to choose, and the choice is policy:
   *  - a sender who NEVER had access must get a reason indistinguishable from
   *    "no such issue" (Amendment 1 D20.2 — otherwise the queue is an existence
   *    oracle one step removed);
   *  - a sender whose access was REVOKED mid-queue may be told so, because they
   *    already knew the target existed and nothing new leaks.
   *
   * Absent (single-user today, and in partial test harnesses) = allow. That is
   * the honest statement of the current fact rather than a disabled check: with
   * one human there is nothing to revoke. POD-1075/POD-1079 wire the real port.
   */
  authorizeAtApply?(
    message: MessageRow,
  ):
    | { ok: true }
    | { ok: false; reason: string }
    | Promise<{ ok: true } | { ok: false; reason: string }>
  /**
   * WAKE-PATH MACHINE USE (POD-1193 / readiness §3.1.4 M2).
   *
   * A wake resumes a parked session or spawns one — code execution on the
   * TARGET SESSION's (or, for bare spawn-on-wake, the issue's) machine. The
   * contracts declare `machineVerb: 'use'`; this port is the runtime refusal
   * that declaration alone did not provide.
   *
   * Called only on the wake path (parked + lifecycle wake, or unresumable →
   * trySpawn), never for inject into an already-live PTY. Returns the same
   * {@link PlacementDecision} `placementDecision` produces so the composition
   * root can reuse the gate's MachineAccess without a second ACL.
   *
   * ERROR RULE (mail.send / mail.ask, D20.2): unauthorized and unreachable
   * collapse into ONE denial — the caller named a session or issue, not a
   * machine, so machine-specific wording would be an existence oracle over
   * someone else's fleet. spawnAgent keeps M5 (distinguishable) on its own
   * handler path; do not collapse those.
   *
   * Absent = allow. Same honest single-user default as authorizeAtApply.
   */
  placementAtWake?(
    message: MessageRow,
    machineId: MachineId,
  ): PlacementDecision | Promise<PlacementDecision>
  /**
   * THE MESSAGE CONTEXT PROVIDERS (POD-7777), run once per message to a
   * session, in the delivery attempt that first hands it on. Absent = none.
   */
  messageContext?: MessageContextRegistry
  now(): string
}

/**
 * Wake placement refused under the mail error rule (D20.2): unauthorized and
 * unreachable are the SAME reason, and the reason names neither a machine nor
 * a grant. The address oracle for issues/sessions is a different axis; this
 * string only covers the machine half of a wake.
 */
export const WAKE_PLACEMENT_DENIED_REASON = 'target is not available'

/** Derive the sender principal from an authz capability (the relay/registry
 *  caller identity). ONLY a person (any member, POD-6288) is the operator —
 *  "unwrapped = the human" is an invariant the receiver's prime rules trust,
 *  so an issueless agent session (scope 'none' + actorSessionId) must stamp
 *  as an agent (enveloped, peer-clamped, cooldown-subject), never operator.
 *  Server-side only — the mailIdentity() pattern, structured. */
export function senderFromCapability(capability: {
  // COMPOSED, was a restated `{ kind: string; rootId?: string }` (POD-362): the
  // local shape re-erased the brands `IssueScope` carries.
  scope: IssueScope
  actorSessionId?: SessionId
  actorUser?: string
  onBehalfOf?: import('@podium/model').UserId
}): MessageSender {
  if (isPersonCapability(capability)) return { kind: 'operator' }
  if (capability.scope.kind === 'subtree' && capability.scope.rootId) {
    return {
      kind: 'agent',
      issueId: capability.scope.rootId,
      ...(capability.actorSessionId ? { sessionId: capability.actorSessionId } : {}),
    }
  }
  return {
    kind: 'agent',
    ...(capability.actorSessionId ? { sessionId: capability.actorSessionId } : {}),
  }
}
/** Stamp both attribution halves from the resolved transport principal. */
export function senderFromPrincipal(principal: CommandPrincipal): MessageSender {
  if (principal.kind === 'user') {
    return {
      kind: 'operator',
      attribution: { actor: actorUser(principal.user), onBehalfOf: principal.user },
      // Sent for them by their assistant (POD-9278): the row names the connection, and every
      // apply checks it again.
      delegationRef: principal.via ? connectionActor(principal.via) : null,
    }
  }
  if (principal.kind === 'system') {
    return {
      kind: 'system',
      name: principal.job,
      attribution: { actor: actorSystem(principal.job), onBehalfOf: null },
      delegationRef: null,
    }
  }
  if (principal.kind === 'connection') {
    // Mail is checked again when it is delivered, by the session that sent it; a connection
    // has none. What an assistant says goes out as its member's message.
    throw new Error('an assistant connection sends no mail of its own')
  }
  return {
    ...senderFromCapability(principal.capability),
    attribution: {
      actor: actorAgent(asAgentIdentityId(principal.agentSessionId)),
      onBehalfOf: principal.onBehalfOf,
    },
    delegationRef: principal.agentSessionId,
  }
}

/**
 * The sender a delivery-side principal names (POD-4846): who answered a Tray
 * question or an interaction. A person is the operator with their own
 * attribution (their words, unwrapped); an agent is that agent session; a job
 * is that job.
 */
export function senderFromInboxPrincipal(principal: InboxPrincipalReference): MessageSender {
  // An answer an assistant gave (POD-9278): the row names the connection, as its own send does.
  const via = principal.viaConnection ? connectionActor(principal.viaConnection) : null
  switch (principal.kind) {
    case 'user':
      return { kind: 'operator', attribution: principal.attribution, delegationRef: via }
    case 'agent':
      return {
        kind: 'agent',
        sessionId: asSessionId(principal.principalRef),
        attribution: principal.attribution,
        delegationRef: principal.delegation,
      }
    case 'system':
      return {
        kind: 'system',
        name: principal.principalRef,
        attribution: principal.attribution,
        delegationRef: via,
      }
  }
}

/** How the target session presents at delivery time. */

type ClampNote = { urgency?: MessageUrgency; lifecycle?: MessageLifecycle; reason: string }

const URGENCY_ORDER: MessageUrgency[] = ['fyi', 'next-turn', 'interrupt']

function capUrgency(requested: MessageUrgency, max: MessageUrgency): MessageUrgency {
  return URGENCY_ORDER.indexOf(requested) > URGENCY_ORDER.indexOf(max) ? max : requested
}

/**
 * WHY A MESSAGE ENDED UNDELIVERED, in the terms its sender can act on
 * (POD-4778). Each kind has one reason and one next step in the sender's
 * notice; see {@link MessageDeliveryService.failureWords}.
 *
 *  - `session-gone`  the target session was deleted or archived.
 *                    `mayHaveArrived`: it ended after the message was typed (or
 *                    lost track of) but before anything confirmed it, so
 *                    whether it arrived cannot be known now. `issueEnded`: its
 *                    issue went with it, so nobody else holds that conversation.
 *  - `issue-ended`   the target issue was closed, archived or deleted;
 *                    `deleted` says which, since a deletion's own transaction
 *                    fails the rows before the issue row reads as deleted.
 *  - `not-allowed`   the sender lost the authority to reach it (apply-time
 *                    re-authorization, a refused wake placement); `detail`
 *                    is the refusing gate's own reason.
 *  - `never-typed`   the target's side gave up before typing it:
 *                    `not-accepting-input` (the agent did not take input, POD-9032),
 *                    `never-live` (the injection drain's deadline), `teardown` (stopped first),
 *                    `delivery-failed` (the hand-off failed); `detail` names a
 *                    refusal more precisely when there is one.
 *  - `not-in-conversation` (POD-4887) typed, and the agent program's own
 *                    evidence proves it is not in its conversation: it
 *                    dropped it, never recorded it, or exited without it.
 */
export type SendFailure =
  | { kind: 'session-gone'; mayHaveArrived?: boolean; issueEnded?: boolean; expired?: boolean }
  | { kind: 'issue-ended'; deleted?: boolean }
  | { kind: 'not-allowed'; detail?: string }
  | { kind: 'never-typed'; cause: NeverTypedCause; detail?: string }
  | { kind: 'not-in-conversation'; cause: NotInConversationCause }

/** Why mail to a session ends without its machine typing it again (POD-9031): its issue was
 *  closed, archived or deleted, or it waited past the 7-day expiry. */
export interface MailEnd {
  why: 'issue-ended' | 'expired'
  endedIssueId?: IssueId
}

const SESSION_GONE: SendFailure = { kind: 'session-gone' }

/** Typed, about to be, taken by the program, or lost track of: past the point
 *  where "not delivered" can be claimed. */
const MAY_HAVE_ARRIVED: ReadonlySet<MessageDeliveryStatus> = new Set([
  'typing',
  'typed',
  'accepted',
  'unknown',
])
const NOBODY_HOLDS_IT = 'Nobody else holds that conversation; do not wait for a reply.'

/** A wake whose sender the wake cooldown brakes: the rows a retry checks the
 *  cooldown of before attempting, and arms a retry for after. */
const checksWakeCooldown = (m: MessageRow): boolean =>
  m.lifecycle === 'wake' && !exemptFromWakeCooldown(principalOfRow(m))

/** A row a delivery pass attempts AND checks the cooldown of: one the server
 *  still holds ({@link MessageDeliveryService.prepareQueuedAttempt}). */
const passChecksWakeCooldown = (m: MessageRow): boolean =>
  m.toKind !== 'operator' && m.deliveryStatus === 'stored' && checksWakeCooldown(m)

/** The task a person (or a job) started a session with (POD-4846): its
 *  failure is the inbox's prompt-failed attention, not a notice. */
const isOwnersSpawnPrompt = (m: MessageRow): boolean =>
  m.fromKind === 'operator' &&
  m.toKind === 'session' &&
  m.toId !== null &&
  m.id === spawnPromptMessageId(asSessionId(m.toId))

function inputOriginOf(m: MessageRow): 'controller' | 'mail' | 'system' | 'auto_continue' {
  if (m.fromKind === 'operator') return deliveredByAJob(m) ? 'system' : 'controller'
  if (m.fromKind === 'system' && m.fromName === AUTO_CONTINUE_SENDER) return 'auto_continue'
  return 'mail'
}

/** A failure notice's words: what happened (default "was not delivered"), why,
 *  and the one next step. */
type FailureWords = { outcome?: string; reason: string; action: string }
const ISSUE_ENDED: SendFailure = { kind: 'issue-ended' }
const ISSUE_DELETED: SendFailure = { kind: 'issue-ended', deleted: true }
const notAllowed = (detail: string): SendFailure => ({ kind: 'not-allowed', detail })

/**
 * THE PROGRAM'S OWN "NO" (POD-4887; POD-4819 §6.1): typed, and proven not in
 * the conversation — so, unlike `unknown`, resending cannot run it twice.
 */
function notInConversationWords(cause: NotInConversationCause): FailureWords {
  switch (cause) {
    case 'dropped-by-agent':
      return {
        reason:
          "the agent program dropped it before its conversation took it (a hook blocked it); it is not in the agent's conversation",
        action: 'Sending it again is safe, though the same hook may block it again.',
      }
    case 'not-recorded':
      return {
        reason:
          "the agent program ended its turn without recording it; it is not in the agent's conversation",
        action: 'Sending it again is safe.',
      }
    case 'agent-exited':
      return {
        reason:
          "the agent program exited without recording it; it is not in the agent's conversation",
        action: 'Sending it again is safe.',
      }
  }
}

export class MessageDeliveryService {
  private readonly notificationArbiter: NotificationArbiter
  /** Envelope/pointer rendering and the confirmation mode that follows from it
   *  (POD-1397). Holds no state; owned rather than injected because its deps are
   *  a narrowing of this service's own. */
  private readonly render: MessageRenderer
  /** Containment brakes 1 (wake cooldown) and 2 (spawn budget) — POD-1397.
   *  This service supplies only the keys it is the one able to resolve. WHEN a
   *  waiting row is tried is the background job `messages.deliver` (POD-7917). */
  private readonly brakes: DeliveryBrakes
  /** The PULL path: replies, acks, inbox reads, dismissals and the bounded
   *  waits a sender uses to learn what became of its send (POD-1397). */
  private readonly mailbox: MessageMailbox

  constructor(private readonly deps: MessageDeliveryDeps) {
    this.notificationArbiter = new NotificationArbiter(deps.notificationFacts, deps.now)
    this.brakes = new DeliveryBrakes({ messages: deps.messages, now: deps.now })
    this.mailbox = new MessageMailbox({
      messages: deps.messages,
      issues: deps.issues,
      notificationArbiter: this.notificationArbiter,
      sessionById: async (id) => await deps.sessions.sessionById(id),
      now: deps.now,
      ...(deps.mirrorMarkIssueMailRead
        ? {
            mirrorMarkIssueMailRead: async (
              issueId: IssueId,
              ids: string[],
              reader: SessionId | null,
            ) => await deps.mirrorMarkIssueMailRead?.(issueId, ids, reader),
          }
        : {}),
      send: async (writer, from, input) => await this.send(writer, from, input),
      retractQueuedInput: async (message, writer) => {
        const sessionId =
          message.deliveredTo ?? (message.toKind === 'session' ? message.toId : null)
        if (!sessionId || !deps.sessions.retractQueuedMessage) return 'not-queued'
        return await deps.sessions.retractQueuedMessage(asSessionId(sessionId), message.id, writer)
      },
      withdrawReadCopy: async (message) => {
        const sessionId =
          message.deliveredTo ?? (message.toKind === 'session' ? message.toId : null)
        if (!sessionId || !deps.sessions.withdrawReadMessage) return
        await deps.sessions.withdrawReadMessage(asSessionId(sessionId), message.id)
      },
      emitTransition: async (message, kind, extra) =>
        await this.emitTransition(message, kind, extra),
      fromLabel: async (message) => await this.render.fromLabel(message),
    })
    this.render = new MessageRenderer({
      issues: deps.issues,
      sessionById: async (id) => await deps.sessions.sessionById(id),
      ...(deps.machineName ? { machineName: (id: string) => deps.machineName!(id) } : {}),
    })
  }

  /** The exact text a receiver would see — the delivery service's own view of
   *  its renderer, kept public because callers ask this service, not its parts. */
  async renderFor(message: MessageRow, receiverSessionId?: SessionId): Promise<string> {
    return await this.render.renderFor(message, receiverSessionId)
  }

  /**
   * DELIVERY ELIGIBILITY AFTER SAVED SESSION CHANGES (POD-7843, POD-7917).
   *
   * A change can make waiting mail deliverable (or move it to another member).
   * The local refresh calls this ONCE per pass with the pass's sessions (in
   * every serving process, whichever process saved them): each session is a
   * target, and so is the issue it resolves to now. The targets that have a
   * waiting row get their delivery job, due now ({@link requestMessageDelivery}).
   *
   * It costs one read when nothing waits in the workspace, whatever the number
   * of sessions ({@link MessagesRepository.waitingAddressKinds}); the folder of an
   * unbound session is read only when mail waits for an issue. Moves also save
   * the reaction `messages.recheck-after-move`, which schedules every target
   * with waiting mail, including the targets left behind (POD-7848).
   */
  async onSessionsEligibilityChanged(
    changed: readonly { sessionId: SessionId; session?: SessionMeta }[],
  ): Promise<void> {
    if (changed.length === 0) return
    const kinds = await this.deps.messages.waitingAddressKinds()
    if (!kinds.session && !kinds.issue) return
    const targets: DeliveryTarget[] = []
    const unbound: SessionMeta[] = []
    for (const { sessionId, session: given } of changed) {
      if (kinds.session) targets.push({ kind: 'session', id: sessionId })
      if (!kinds.issue) continue
      const session = given ?? (await this.deps.sessions.sessionById(sessionId))
      if (session?.issueId) targets.push({ kind: 'issue', id: session.issueId })
      else if (session) unbound.push(session)
    }
    if (unbound.length > 0) {
      // The issues their folders belong to, in one indexed read; none when it fails.
      let owners = new Map<string, IssueId | null>()
      try {
        owners = await this.deps.issues.reports.issuesForCwds([
          ...new Set(unbound.map((session) => session.cwd)),
        ])
      } catch {}
      for (const owner of owners.values()) if (owner) targets.push({ kind: 'issue', id: owner })
    }
    await requestMessageDelivery(this.deps.messages, targets)
  }

  /**
   * Issue changes revisit the issue and its current members, each with the
   * issue it resolves to now. A new nested worktree also revisits the issue
   * owning its parent folder. One call per local-refresh pass, one read when
   * nothing waits; the move reaction schedules the former members' mail.
   */
  async onIssuesEligibilityChanged(issueIds: readonly string[]): Promise<void> {
    const changed = new Set(issueIds)
    if (changed.size === 0) return
    const kinds = await this.deps.messages.waitingAddressKinds()
    if (!kinds.session && !kinds.issue) return
    const targets: DeliveryTarget[] = []
    const candidates = new Map<SessionId, SessionFacts>()
    const parents = new Map<string, string>()
    for (const issueId of changed) {
      targets.push({ kind: 'issue', id: issueId })
      const issue = await this.deps.issues.reports.getMeta(issueId)
      const worktreePath = issue?.worktreePath ?? null
      for (const session of await this.deps.sessions.readSessionFactsByIssue(
        worktreePath,
        asIssueId(issueId),
      )) {
        candidates.set(session.sessionId, session)
      }
      const parent = worktreePath ? parentFolder(worktreePath) : null
      if (parent) parents.set(issueId, parent)
    }
    for (const session of candidates.values())
      targets.push({ kind: 'session', id: session.sessionId })
    if (kinds.issue) {
      const owners = await this.issuesForSessions([...candidates.values()])
      for (const issueId of owners.values())
        if (issueId && !changed.has(issueId)) targets.push({ kind: 'issue', id: issueId })
      // The issues that owned the new worktrees' folders before: one read.
      if (parents.size > 0) {
        let byFolder = new Map<string, IssueId | null>()
        try {
          byFolder = await this.deps.issues.reports.issuesForCwds([...new Set(parents.values())])
        } catch {}
        for (const parent of parents.values()) {
          const owner = byFolder.get(parent)
          if (owner && !changed.has(owner)) targets.push({ kind: 'issue', id: owner })
        }
      }
    }
    await requestMessageDelivery(
      this.deps.messages,
      targets.filter((target) => kinds[target.kind]),
    )
  }

  /**
   * A subscription to a task's mail (`issue.mail`) changed (POD-7974): mail held because only
   * other people's sessions work the task may now be typed into the subscriber, so the task's
   * delivery job is due now when mail waits for it. `rowIds` are the change log's names
   * (`subscriptionRowId`). One read when no mail waits for an issue; then one read per changed
   * subscription and the trigger's check.
   */
  async onSubscriptionsEligibilityChanged(rowIds: readonly string[]): Promise<void> {
    if (rowIds.length === 0) return
    if (!(await this.deps.messages.waitingAddressKinds()).issue) return
    const ids = new Set<string>()
    for (const rowId of rowIds) {
      try {
        ids.add(parseSubscriptionRowId(rowId).id)
      } catch {}
    }
    const targets: DeliveryTarget[] = []
    for (const id of ids) {
      const sub = await this.deps.issues.attention.subscriptionGet(id)
      if (sub?.event === TASK_MAIL_SUBSCRIPTION && sub.sourceKind === 'issue' && sub.enabled)
        targets.push({ kind: 'issue', id: sub.sourceRef })
    }
    await requestMessageDelivery(this.deps.messages, targets)
  }

  /**
   * ONE RUN OF THE DELIVERY JOB OF `target` (POD-7917; `delivery-job.ts`).
   *
   * Reads the target's waiting rows a page at a time, in delivery order, and
   * runs the delivery pass over each page, unchanged. Then reads back which of
   * the page's rows still wait and answers when the job is due again:
   *  - none waits: `done`;
   *  - a row waits behind a wake cooldown: at the end of its window;
   *  - a row waits because today's spawn budget is used up: at the start of the
   *    next UTC day;
   *  - a row held until its recipient changes (no session takes it now, and
   *    only a session or issue change can alter that): no time at all. Its
   *    trigger re-arms the job (`onSessionsEligibilityChanged`,
   *    `onIssuesEligibilityChanged`, `onSubscriptionsEligibilityChanged`) and a
   *    new row to the target schedules it (POD-7974);
   *  - any other row: after {@link DELIVERY_RECHECK_MS};
   * the earliest of these, and `done` when none has a time: the job row leaves.
   * `signal` stops the walk between pages (`more`: the next run starts at the
   * first page again).
   *
   * Every effect of a hand-on is safe to repeat (the queued row's id is the
   * message's, the status moves, the wake, the spawn and the alarm are claims),
   * so a run that dies in the middle is simply run again by the job system.
   */
  async deliverTarget(
    target: DeliveryTarget,
    opts: { pageSize?: number; signal?: AbortSignal } = {},
  ): Promise<JobOutcome> {
    const limit = opts.pageSize ?? DELIVERY_TARGET_PAGE_LIMIT
    let again: number | undefined
    let after: MessagePageCursor | undefined
    for (;;) {
      const [page = []] = await this.deps.messages.waitingForPages(
        [{ to: target, ...(after ? { after } : {}) }],
        limit,
      )
      if (page.length > 0) {
        const at = await this.attemptPass(page)
        if (at !== undefined) again = again === undefined ? at : Math.min(again, at)
      }
      const last = page.at(-1)
      if (page.length < limit || !last) break
      if (opts.signal?.aborted) return 'more'
      after = cursorOf(last)
    }
    if (again === undefined) return 'done'
    // A delay, not a time: the times above are this service's clock, and a job's `at` is
    // compared with the database's.
    return { again: { delayMs: Math.max(0, again - this.nowMs()) } }
  }

  /**
   * One delivery pass over a finite snapshot of rows, attempted in order, and
   * when the rows that still wait may be tried again (epoch ms), or `undefined`
   * when none waits. Takes NO session listing [POD-1653]: delivery resolves each
   * recipient through the narrow by-id / by-issue reads. One operation of its
   * own (a drained queue serves many senders): the target issues are read once,
   * together, and each attempt's own read of its issue is answered from the
   * operation's memo (POD-6158). A row whose attempt throws is logged and the
   * pass goes on; it still waits.
   */
  private async attemptPass(messages: readonly MessageRow[]): Promise<number | undefined> {
    return await withOwnOperation(async () => {
      await this.deps.issues.reports.preloadIssues(
        messages.flatMap((message) =>
          message.toKind === 'issue' && message.toId ? [message.toId] : [],
        ),
      )
      // The keys and cooldown snapshot live only for this pass [POD-6174].
      const { keys: wakeKeys, cooldowns } = await this.wakeKeysOf(messages)
      const members = new PassIssueMembers()
      const budgetHeld = new Set<string>()
      const awaitingRecipient = new Set<string>()
      for (const message of messages) {
        try {
          if (
            !(await this.prepareQueuedAttemptSafely(message, wakeKeys.get(message.id), cooldowns))
          )
            continue
          const outcome = await this.attemptDelivery(this.deps.writers.delivery, message, {
            viaSweep: true,
            members,
            cooldowns,
            awaitingRecipient,
          })
          if (outcome.reason === SPAWN_BUDGET_EXHAUSTED) budgetHeld.add(message.id)
        } catch (error) {
          log.warn('a message delivery attempt failed; the row waits for its next run', {
            err: error,
            messageId: message.id,
          })
        }
      }
      // Every row waits for its recipient: none was written, and none has a time (POD-7974).
      if (messages.every((message) => awaitingRecipient.has(message.id))) return undefined
      return await this.againAt(messages, cooldowns, budgetHeld, awaitingRecipient)
    })
  }

  /**
   * WHEN THE ROWS OF A PASS THAT STILL WAIT ARE TRIED AGAIN (design D9): one read
   * of the rows (which still wait), and for a held wake its cooldown's time
   * (read in the same batch as the pass's, POD-6174). `undefined`: none waits
   * with a time, as when every row that still waits awaits its recipient.
   */
  private async againAt(
    messages: readonly MessageRow[],
    primed: Map<string, number>,
    budgetHeld: ReadonlySet<string>,
    awaitingRecipient: ReadonlySet<string>,
  ): Promise<number | undefined> {
    const stored = (await this.deps.messages.getMessages(messages.map((m) => m.id))).filter(
      (message) =>
        message.deliveryStatus === 'stored' &&
        message.toKind !== 'operator' &&
        // Held until its recipient changes: a trigger re-arms the job, no time does (POD-7974).
        !awaitingRecipient.has(message.id),
    )
    if (stored.length === 0) return undefined
    const now = this.nowMs()
    // Each row by its own reason: the end of its wake's cooldown, the next UTC day
    // for a spawn the day's budget refused, else the blind re-check. The earliest wins.
    let at = Number.POSITIVE_INFINITY
    // Won claims update this operation's memo. Lost claims forget their key,
    // so only their winning timestamp needs another read, still batched.
    const { keys, cooldowns } = await this.wakeKeysOf(stored, primed)
    for (const current of stored) {
      const key = keys.get(current.id)
      if (key !== undefined && (await this.brakes.isWakeHot(key, cooldowns)))
        at = Math.min(at, (cooldowns.get(key) ?? now) + WAKE_COOLDOWN_MS)
      else if (budgetHeld.has(current.id)) at = Math.min(at, nextUtcDay(now))
      else at = Math.min(at, now + DELIVERY_RECHECK_MS)
    }
    return at
  }

  /** The keys and one batched snapshot for this pass's checks and retry times. */
  private async wakeKeysOf(
    messages: readonly MessageRow[],
    cooldowns = new Map<string, number>(),
  ): Promise<{
    keys: Map<string, string>
    cooldowns: Map<string, number>
  }> {
    const keys = new Map<string, string>()
    for (const message of messages.filter(passChecksWakeCooldown)) {
      keys.set(message.id, await this.wakeKeyOfRow(message))
    }
    const missing = [...keys.values()].filter((key) => !cooldowns.has(key))
    for (const [key, at] of await this.brakes.primeWakeCooldowns(missing)) cooldowns.set(key, at)
    return { keys, cooldowns }
  }

  private async prepareQueuedAttemptSafely(
    message: MessageRow,
    wakeKey?: string,
    cooldowns?: ReadonlyMap<string, number>,
  ): Promise<boolean> {
    try {
      return await this.prepareQueuedAttempt(message, wakeKey, cooldowns)
    } catch (error) {
      log.warn('a waiting message could not be prepared for delivery', {
        err: error,
        messageId: message.id,
      })
      return false
    }
  }

  private deliveryTargetOf(message: MessageRow): DeliveryTarget | null {
    if (message.toKind === 'operator' || !message.toId) return null
    return { kind: message.toKind, id: message.toId }
  }

  /**
   * Persist + attempt delivery of one message. `from` is the surface's
   * server-derived principal; `input` is the (validated) client payload —
   * any sender-shaped fields a client smuggles in are simply not read.
   * Clamps/brakes downgrade the axes BEFORE the row is written, so the row
   * always holds the effective values and `clamped_from` the requested ones.
   */
  async send(
    writer: MessageWriter,
    from: MessageSender,
    input: MessageSendInput,
  ): Promise<MessageSendResult> {
    return await this.sendUnder(writer, input.messageId ?? `msg_${randomUUID()}`, from, input)
  }

  /** Save a notice in its cause's transaction; terminal checks and delivery wait for commit. */
  async sendInTransaction(
    writer: MessageWriter,
    from: MessageSender,
    input: Omit<MessageSendInput, 'terminalInUnit'>,
  ): Promise<MessageSendResult> {
    if (!spanOpen()) throw new Error('transactional message send requires an open write span')
    const id = input.messageId ?? `msg_${randomUUID()}`
    const saved = await this.saveUnder(writer, id, from, input)
    if (saved.repeated) {
      await this.verifyRepeat(saved.message, from, input)
      return {
        message: saved.message,
        ...(saved.message.deliveryStatus === 'stored' && saved.message.deliveredTo === null
          ? this.deliverAfterCommit(saved.message)
          : await this.standingOf(saved.message)),
      }
    }
    return {
      message: (await this.deps.messages.getMessage(id)) ?? saved.message,
      ...this.deliverAfterCommit(saved.message, saved.cooldowns),
      legacy: saved.legacy,
    }
  }

  /**
   * Store a message under `id` ONCE, for either delivery boundary.
   *
   * THE ROW IS THE DUPLICATE CHECK (POD-4763; POD-4720 §4 rule 2). A sender
   * repeats an attempt it never heard back from under the same id; the insert
   * below does nothing for an id already stored, in the same transaction as the
   * rest of the send's writes, and the repeat is answered from the stored row.
   * There is no second record to write after the effect, so a crash between the
   * store and the answer leaves nothing half done: the retry finds the row and
   * finishes the send the first attempt started.
   */
  private async saveUnder(
    writer: MessageWriter,
    id: string,
    from: MessageSender,
    input: MessageSendInput,
  ): Promise<{
    message: MessageRow
    legacy?: MessageSendResult['legacy']
    repeated: boolean
    cooldowns?: Map<string, number>
  }> {
    const already = await this.deps.messages.getMessage(id)
    if (already) return { message: already, repeated: true }
    const issues = this.deps.issues
    // Resolve an issue recipient ref (#N / seq / id) to the canonical id up
    // front so the stored to_id is stable.
    const toId =
      input.to.kind === 'issue'
        ? await issues.reports.resolveRef(input.to.id ?? '')
        : input.to.kind === 'session'
          ? (input.to.id ?? null)
          : null
    if (input.to.kind === 'session' && !toId)
      throw new MailRefusal('invalid', 'session recipient needs an id')

    const targetSession =
      input.to.kind === 'session'
        ? await this.deps.sessions.sessionById(asSessionId(toId!))
        : undefined

    // v1 defaults: mail stays fyi+wait; session sends declare next-turn.
    const requested = {
      urgency: input.urgency ?? 'fyi',
      lifecycle: input.lifecycle ?? 'wait',
    }
    const clamps: ClampNote[] = []
    let { urgency, lifecycle } = requested
    const cooldowns = new Map<string, number>()

    // Clamp matrix: downgrade-never-reject. --outside-scope
    // only ever confirms scope-crossing at the authz layer — it never reaches
    // here, so it can never elevate past these caps.
    const caps = this.capsFor(from, targetSession)
    if (capUrgency(urgency, caps.maxUrgency) !== urgency) {
      clamps.push({ urgency, reason: `sender cap (${this.relationship(from, targetSession)})` })
      urgency = caps.maxUrgency
    }
    if (lifecycle === 'wake' && caps.maxLifecycle === 'wait') {
      clamps.push({ lifecycle, reason: `sender cap (${this.relationship(from, targetSession)})` })
      lifecycle = 'wait'
    }

    // Brake 3 — chain depth: a message sent from a message-triggered turn
    // inherits hop + 1; past the limit lifecycle clamps to wait and the thread
    // surfaces to the human (ping-pong loops die out, nothing is dropped).
    let hop = 0
    if (from.kind === 'agent' && from.sessionId !== undefined) {
      const triggerHop = await this.deps.messages.turnHopOf(from.sessionId)
      if (triggerHop !== undefined) hop = triggerHop + 1
    }
    let hopClamped = false
    if (hop > HOP_LIMIT && lifecycle === 'wake') {
      clamps.push({ lifecycle, reason: `hop limit (depth ${hop} > ${HOP_LIMIT})` })
      lifecycle = 'wait'
      hopClamped = true
    }

    // Brake 1 — wake cooldown per (sender, target issue). Operator intent is
    // never braked. Checked at send; the sweep also honours it on retries.
    if (lifecycle === 'wake' && !exemptFromWakeCooldown(principalOf(from))) {
      const issueKey =
        input.to.kind === 'issue' ? (toId ?? '') : await this.issueForSession(targetSession)
      const key = `${await this.senderKey(from)}|${issueKey ?? toId ?? ''}`
      for (const [k, at] of await this.brakes.primeWakeCooldowns([key])) cooldowns.set(k, at)
      if (await this.brakes.isWakeHot(key, cooldowns)) {
        clamps.push({ lifecycle, reason: 'wake cooldown (1 per 10min per sender+issue)' })
        lifecycle = 'wait'
      }
    }

    // Acks: kind 'ack' requires in_reply_to; the write
    // below also stamps acked_by on the original in the same transaction.
    // Replies (any kind) inherit the original's thread.
    const original = input.inReplyTo ? await this.deps.messages.getMessage(input.inReplyTo) : null
    if (input.kind === 'ack') {
      if (!input.inReplyTo) throw new MailRefusal('invalid', 'an ack needs in_reply_to')
      if (!original) throw new MailRefusal('target-not-found', `unknown message ${input.inReplyTo}`)
    }

    // A response is OPT-IN [POD-835 §04b]: a plain message owes no reply —
    // receipt is proven mechanically by the ledger (POD-834), no ack traffic. Only an
    // explicit `--expect-response` (or a `question`, which always wants an answer)
    // arms the stop-hook reminder + steward settle-nag. An `ack`/`notification` can
    // never expect one — an ack is never itself ackable (kills the 243 ack-of-acks).
    const kind = input.kind ?? 'message'
    const expectsResponse =
      kind === 'question'
        ? true
        : kind === 'ack' || kind === 'notification'
          ? false
          : (input.expectsResponse ?? false)

    // Semantic-reply-as-ack [POD-835 §04b]: a reply back to the
    // requester within the thread SATISFIES a requested response — not only a
    // `kind:'ack'`. So a thorough substantive reply clears the nag (the 36 false
    // "finished without acking" notices came from treating such a reply as "no ack").
    // But ONLY a genuine reply FROM THE PARTY THAT WAS ASKED fulfils it: the
    // steward's own settle-nag (`kind:'notification'`, in_reply_to the original,
    // from system:steward) must NOT count — it fires precisely BECAUSE the recipient
    // finished without responding, so letting it stamp acked_by would report the
    // request answered and release awaitAck by the nag itself (POD-835 review). Two
    // guards: a notification is structurally never a response, and the responder
    // must be the original's recipient (which also excludes a third party and the
    // requester itself, so !sameSenderAs is subsumed but kept for clarity).
    const respondsToRequest =
      !!original &&
      original.expectsResponse === true &&
      kind !== 'notification' &&
      !(await this.sameSenderAs(from, original)) &&
      this.isRecipientOf(from, original)
    const stampsAck = (kind === 'ack' || respondsToRequest) && !!input.inReplyTo

    const authority = await this.authorityOf(from)
    const message: MessageRow = {
      id,
      threadId: asThreadId(input.threadId ?? original?.threadId ?? id),
      inReplyTo: input.inReplyTo ?? null,
      fromKind: from.kind,
      fromSession: from.kind === 'agent' ? (from.sessionId ?? null) : null,
      fromName: from.kind === 'system' ? (from.name ?? null) : null,
      fromIssue: from.kind === 'agent' ? (from.issueId ?? null) : null,
      attribution: authority.attribution,
      delegationRef: authority.delegationRef,
      toKind: input.to.kind,
      toId,
      kind,
      urgency,
      lifecycle,
      body: input.body,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      expiresAt: input.expiresAt ?? null,
      createdAt: this.deps.now(),
      deliveryStatus: 'stored',
      deliveredAt: null,
      deliveredTo: null,
      ackedBy: null,
      hop,
      clampedFrom: clamps.length
        ? JSON.stringify({
            urgency: requested.urgency,
            lifecycle: requested.lifecycle,
            reasons: clamps.map((c) => c.reason),
          })
        : null,
      remindedAt: null,
      factKey: input.notificationFact?.factKey ?? null,
      factTarget: input.notificationFact?.target ?? null,
      expectsResponse,
      // Only a message to a session has providers to read it (POD-7777).
      ...(input.focus && input.to.kind === 'session'
        ? { focusJson: JSON.stringify(input.focus) }
        : {}),
    }
    // The reply row and the acked_by stamp on the original commit atomically —
    // the steward's suppression check can never observe one without the other.
    const stored = await commitMessages(writer, async (scope): Promise<boolean> => {
      if (!(await this.deps.messages.addMessage(scope, message))) return false
      if (stampsAck && message.inReplyTo) {
        await this.deps.messages.markAcked(scope, message.inReplyTo, id)
      }
      // The person's own words only: an agent's and an assistant's sends do not count (POD-9612).
      const { actor } = message.attribution ?? {}
      const sentTo = input.to.kind === 'issue' ? toId : targetSession?.issueId
      if (from.kind === 'operator' && actor?.kind === 'user' && !message.delegationRef && sentTo) {
        await issues.attention.recordSent(scope, asIssueId(sentTo), actor.id, message.createdAt)
      }
      return true
    })
    if (!stored) {
      // Another server process stored this id between the read above and the
      // insert. It is the same case as a repeat, answered the same way.
      const existing = await this.deps.messages.getMessage(id)
      if (!existing) throw new Error(`message ${id} was neither stored nor found`)
      return { message: existing, repeated: true }
    }
    if (stampsAck && original) {
      await this.emitTransition({ ...original, ackedBy: id }, 'message.acked')
      // A reply PROVES the recipient received the original — a stronger signal than
      // a transcript echo. Confirm it delivered so a missed echo never keeps the
      // sweep re-injecting an already-answered message [POD-834 review]. An
      // already-confirmed original is "already there" in the store; deliveredTo
      // is always set once a row was handed on.
      if (isMessagePending(original.deliveryStatus) && original.deliveredTo) {
        await this.markDelivered(writer, original, original.deliveredTo, 'ack')
      }
    }
    await this.emitTransition(message, 'message.queued')
    if (message.clampedFrom) {
      await this.emitTransition(message, 'message.clamped')
    }
    if (hopClamped) {
      await this.needsAttention(
        message,
        `message chain exceeded depth ${HOP_LIMIT}; wake degraded to wait`,
      )
    }

    const legacy = await this.mirrorToIssueMailbox(message, from)

    return { message, legacy, repeated: false, cooldowns }
  }

  private async sendUnder(
    writer: MessageWriter,
    id: string,
    from: MessageSender,
    input: MessageSendInput,
  ): Promise<MessageSendResult> {
    const saved = await this.saveUnder(writer, id, from, input)
    if (saved.repeated) return await this.answerRepeat(writer, saved.message, from, input)
    const { message, legacy, cooldowns } = saved
    // Preserve the existing send boundary: inline outside a span, deferred inside it.
    if (spanOpen()) return await this.finishInTransaction(writer, message, input, legacy, cooldowns)
    const outcome = await this.attemptDelivery(writer, message, { cooldowns })
    const position =
      outcome.position ?? (outcome.queued ? await this.queuePositionForMessage(message) : undefined)
    return {
      message: (await this.deps.messages.getMessage(id)) ?? message,
      ...outcome,
      ...(position !== undefined ? { position } : {}),
      legacy,
    }
  }

  /** The send's terminal checks and database-only admission, in its own write. */
  private async finishInTransaction(
    writer: MessageWriter,
    message: MessageRow,
    input: MessageSendInput,
    legacy: MessageSendResult['legacy'],
    cooldowns?: Map<string, number>,
  ): Promise<MessageSendResult> {
    const terminal = input.terminalInUnit ? await this.terminalOutcome(writer, message) : undefined
    return {
      message: (await this.deps.messages.getMessage(message.id)) ?? message,
      ...(terminal ??
        (input.terminalInUnit ? await this.admitInTransaction(writer, message) : undefined) ??
        this.deliverAfterCommit(message, cooldowns)),
      legacy,
    }
  }

  /**
   * A running session's database admission shares the send's write (POD-8335).
   * External context preparation and parked-session wake/spawn keep their commit
   * boundary. No agent phase participates: the machine orders and applies the turn.
   */
  private async admitInTransaction(
    writer: MessageWriter,
    message: MessageRow,
  ): Promise<DeliveryOutcome | undefined> {
    const admit = this.deps.sessions.admitTurn
    if (!admit || message.toKind !== 'session' || !message.toId) return undefined
    if (!message.contextAt && this.deps.messageContext?.size) return undefined
    const target = await this.deps.sessions.sessionById(asSessionId(message.toId))
    if (!target || target.archived || target.status === 'hibernated' || target.status === 'exited')
      return undefined
    const interrupt = message.urgency === 'interrupt'
    return await this.injectAndMark(
      writer,
      interrupt ? 'interrupt' : 'queue',
      message,
      target.sessionId,
      interrupt ? 'delivered' : 'queued',
      admit,
    )
  }

  /**
   * Legacy mailbox mirror (same id, so `podium issue mail claim <id>` works on
   * either surface). Belt-and-braces (#463): only mirror when toId is a REAL
   * issue id — an unresolved ref must surface as an undeliverable message,
   * never as a raw SQLite FOREIGN KEY error out of the mirror insert.
   *
   * The apply-time gate runs BEFORE the mirror, not only before delivery.
   * Otherwise a caller who addressed the literal internal id of an issue
   * beyond its human's visibility would land a row in that issue's legacy
   * mailbox even though delivery later refuses it — a write into a workspace
   * the principal cannot see, which is the injection §3.1.5 exists to prevent.
   */
  private async mirrorToIssueMailbox(
    message: MessageRow,
    from: MessageSender,
  ): Promise<IssueMessageRow | undefined> {
    const toId = message.toId
    if (
      message.toKind !== 'issue' ||
      !toId ||
      !(await this.deps.issues.reports.has(toId)) ||
      !(await this.applyAuth(message)).ok
    ) {
      return undefined
    }
    const legacy: IssueMessageRow = {
      id: message.id,
      // `toId` is polymorphic by `toKind` (see the MessageRow field's note), so
      // the brand is recovered HERE, inside the branch that decides the id
      // space — and only after `issues.has(toId)` confirms the row exists.
      issueId: asIssueId(toId),
      fromAuthor: await this.legacyAuthor(from),
      body: message.body,
      createdAt: message.createdAt,
      status: 'unread',
      claimedBy: null,
      claimedAt: null,
    }
    // AFTER THE COMMIT, not inside the span [POD-3806]. Both mirrors are wired
    // at the composition root to `funnel.run({ write })`, which opens its own
    // store transaction. Under the async executor that transaction JOINS
    // whatever span this send is running inside, as a savepoint, so firing it
    // here made the span's next statement address a frame with an open child
    // (refused) and left the mirror's savepoint to die when the span closed.
    // Same shape as the lock bug (POD-3802).
    afterCommit(() => this.deps.mirrorIssueMail?.(legacy), 'legacy-mail-mirror')
    return legacy
  }

  /**
   * Answer a send whose id is already stored (POD-4763).
   *
   * Only the SAME message is answered. An id is the sender's, so a repeat comes
   * from the same sender with the same body to the same address; anything else
   * under a stored id is a different message that must not be merged into this
   * one, and must not be told what this one is.
   *
   * The answer is the stored message and where it stands now. A row still
   * `stored` and never handed on is a send whose first attempt stopped between
   * the store and the delivery (a crash, a lost connection): the repeat finishes
   * it, exactly as the target's delivery job would. Every later status is reported as
   * it is; nothing is handed on a second time.
   */
  private async answerRepeat(
    writer: MessageWriter,
    stored: MessageRow,
    from: MessageSender,
    input: MessageSendInput,
  ): Promise<MessageSendResult> {
    await this.verifyRepeat(stored, from, input)
    if (stored.deliveryStatus === 'stored' && stored.deliveredTo === null) {
      const cooldowns = new Map<string, number>()
      if (spanOpen()) return { message: stored, ...this.deliverAfterCommit(stored, cooldowns) }
      const outcome = await this.attemptDelivery(writer, stored, { cooldowns })
      const position =
        outcome.position ??
        (outcome.queued ? await this.queuePositionForMessage(stored) : undefined)
      return {
        message: (await this.deps.messages.getMessage(stored.id)) ?? stored,
        ...outcome,
        ...(position !== undefined ? { position } : {}),
      }
    }
    return { message: stored, ...(await this.standingOf(stored)) }
  }

  private async verifyRepeat(
    stored: MessageRow,
    from: MessageSender,
    input: MessageSendInput,
  ): Promise<void> {
    const toId =
      input.to.kind === 'issue'
        ? await this.deps.issues.reports.resolveRef(input.to.id ?? '')
        : input.to.kind === 'session'
          ? (input.to.id ?? null)
          : null
    const sameAddress = stored.toKind === input.to.kind && stored.toId === toId
    if (!sameAddress || stored.body !== input.body || !(await this.sameSenderAs(from, stored))) {
      throw new MailRefusal(
        'conflict',
        `message id ${stored.id} is already used by a different message`,
      )
    }
  }

  /**
   * HAND A STORED ROW ON AFTER THE COMMIT [POD-6349], and answer "queued".
   *
   * A delivery attempt is a round trip to the agent's machine: it types into
   * the agent, queues a wake, resurrects a parked session or spawns one. From
   * inside a unit of work it would deliver a message the unit of work can still
   * roll back, and hold the write connection for the daemon's answer. So when a
   * span is open the row commits first and the attempt is an external effect.
   *
   * The reply cannot carry the attempt's outcome, so it says what is true at
   * the commit: the row is stored and waiting. The row is the record of what
   * happens next (ADR 12 D5 E2): a dead letter found by this attempt notifies
   * the sender, exactly as one found by a sweep does, because no sender was
   * waiting on the reply to hear it. A lost attempt (the server died after the
   * commit) leaves the row `stored`, and the boot reconcile and the delivery
   * sweep hand it on.
   *
   * With no span open the send attempts inline. A command's database-only turn
   * admission can instead share its write; external preparation always waits for commit.
   */
  private deliverAfterCommit(
    message: MessageRow,
    cooldowns?: Map<string, number>,
  ): DeliveryOutcome {
    // Outside the write's provenance: the attempt is not part of the write the
    // receipt covers, and what it changes later is the delivery's own record.
    afterCommit(
      () =>
        outsideWriteProvenance(async () => {
          await this.handOn(message, cooldowns)
        }),
      'message-delivery',
    )
    return { ok: true, queued: true, disposition: 'queued' }
  }

  /** One hand-on after a commit; a failed attempt leaves its row to the delivery job. */
  private async handOn(message: MessageRow, cooldowns?: Map<string, number>): Promise<void> {
    try {
      await this.attemptDelivery(this.deps.writers.delivery, message, {
        viaSweep: true,
        cooldowns,
      })
    } catch (error) {
      log.warn('message delivery after commit failed; the stored row waits for the next pass', {
        err: error,
        messageId: message.id,
      })
    }
  }

  /**
   * The saved outcome of a send (POD-7808), readable in any process and after a restart.
   * A hand-on still in progress is pending until its row changes; reading never starts
   * another attempt or consumes an outcome.
   */
  async handOnOf(messageId: string): Promise<DeliveryOutcome | undefined> {
    const message = await this.deps.messages.getMessage(messageId)
    return message ? await this.standingOf(message) : undefined
  }

  /**
   * THE DEAD LETTERS A SEND CAN TELL IN ITS OWN WRITE (POD-6525): the checks
   * at the head of a delivery attempt that read only the database — the
   * apply-time authorization, a session that is gone or archived, an issue
   * that is gone, archived, closed or deleted — and the self-send that has no
   * recipient. One of them stores the row's end in the unit of work and
   * answers as the inline attempt did (no notice: the sender reads the
   * answer). `undefined` leaves the attempt to after the commit.
   */
  private async terminalOutcome(
    writer: MessageWriter,
    message: MessageRow,
  ): Promise<DeliveryOutcome | undefined> {
    const auth = await this.applyAuth(message)
    if (!auth.ok) {
      return await this.deadLetter(writer, message, auth.reason, {
        failure: notAllowed(auth.reason),
      })
    }
    if (message.toKind === 'operator') return undefined
    if (message.toKind === 'session') {
      if (message.fromSession && message.toId === message.fromSession) {
        return await this.suppressSelf(writer, message)
      }
      const target = message.toId
        ? await this.deps.sessions.sessionById(asSessionId(message.toId))
        : undefined
      if (!target) {
        return await this.deadLetter(writer, message, 'session no longer exists', {
          failure: SESSION_GONE,
        })
      }
      if (target.archived) {
        return await this.deadLetter(writer, message, 'session is archived', {
          failure: SESSION_GONE,
        })
      }
      return undefined
    }
    const issue = await this.deps.issues.reports.getMeta(message.toId ?? '')
    if (!issue) {
      return await this.deadLetter(writer, message, 'issue no longer exists', {
        failure: ISSUE_ENDED,
      })
    }
    if (issue.archived) {
      return await this.deadLetter(writer, message, `issue #${issue.seq} is archived`, {
        failure: ISSUE_ENDED,
      })
    }
    if (isIssueClosed(issue)) {
      return await this.deadLetter(writer, message, `issue #${issue.seq} is closed`, {
        failure: ISSUE_ENDED,
      })
    }
    if (issue.deletedAt) {
      return await this.deadLetter(writer, message, `issue #${issue.seq} is deleted`, {
        failure: ISSUE_DELETED,
      })
    }
    return undefined
  }

  /** Where a stored message stands, in the words a send answers with. */
  private async standingOf(message: MessageRow): Promise<DeliveryOutcome> {
    switch (message.deliveryStatus) {
      case 'confirmed':
        return { ok: true, disposition: 'delivered' }
      case 'cancelled':
      case 'failed':
      case 'expired':
        return {
          ok: false,
          reason: message.deliveryDeferredReason ?? message.deliveryStatus,
          disposition: 'dead_letter',
        }
      default: {
        // A stored wake can still be waiting for its after-commit hand-on. That is
        // queued, never a hold inferred from the recipient's reported state. Once
        // the launch is durable, another process can read the same spawning outcome.
        const spawning =
          message.deliveryStatus === 'dispatched' &&
          message.lifecycle === 'wake' &&
          message.deliveredTo !== null &&
          (message.toKind !== 'session' || message.deliveredTo !== message.toId) &&
          (await this.deps.messages.wasSpawnedFor(message.id, message.deliveredTo))
        const position = await this.queuePositionForMessage(message)
        return {
          ok: true,
          queued: true,
          ...(position !== undefined ? { position } : {}),
          disposition: spawning
            ? 'spawning'
            : message.deliveryStatus === 'stored' &&
                message.lifecycle === 'wait' &&
                message.toKind !== 'operator'
              ? 'held'
              : 'queued',
        }
      }
    }
  }

  // ---- delivery resolution (state × axis table) ----

  /**
   * Resolve the recipient to a concrete session NOW (TOCTOU-safe — nothing was
   * decided at send time) and act per the delivery table. Undeliverable
   * messages stay `queued`; retriggers: eligibility changes (bind, resume,
   * membership), the daemon stop-hook (mailPending), and the slow
   * sweep(). None of them is the agent's phase [POD-4661].
   */
  /**
   * NO FULL SESSION PASS [POD-1653]. This used to take an `allSessions` listing
   * so a sweep could share one projection across its pass [POD-817]; the sweep
   * then rebuilt that projection once PER PAGE, and with a 5.5k-message backlog
   * at 100 rows a page that was ~56 full 1208-session passes per reconcile —
   * the largest single source of `issues WHERE id = ?` and of the zero-row
   * `grants` reads in the stall attribution.
   *
   * Sharing a listing was the wrong axis. A delivery attempt asks only two
   * questions — "which session is this id" and "which sessions belong to this
   * issue" — and both have a direct answer that skips the projection entirely.
   * So the parameter is gone rather than hoisted: there is no listing left to
   * share, and no caller can reintroduce the per-page cost by forgetting to
   * pass one.
   */
  private async attemptDelivery(
    writer: MessageWriter,
    message: MessageRow,
    opts?: DeliveryAttemptOptions,
  ): Promise<DeliveryOutcome> {
    return await withReadScope(async () => await this.attemptDeliveryInScope(writer, message, opts))
  }

  /**
   * TASK MAIL IS PUBLISHED COLLABORATION, NEVER INPUT INTO ANOTHER PERSON'S
   * PRIVATE SESSION (POD-6296, design §2.3). Of a task's member sessions, mail
   * is typed only into those of the sender's own human, or into a session that
   * subscribed to the task's mail (its own `issue.mail` subscription sourced
   * on the task: `podium issue subscription add issue.mail --source-kind issue
   * --source-ref <task>`). Everyone reads the mail in the task's mailbox. System mail (no
   * human behind it) and a one-member instance keep every member.
   */
  private async ownMailMembers(
    message: MessageRow,
    issue: { id: IssueId },
    members: SessionMeta[],
  ): Promise<SessionMeta[]> {
    const sender = message.attribution?.onBehalfOf
    if (!sender || members.length === 0) return members
    // The human a session acts for, as the server wrote it at start: no read.
    const foreign = members.filter((s) => {
      const owner = s.delegation?.onBehalfOf ?? s.createdBy?.onBehalfOf
      return owner != null && owner !== sender
    })
    if (foreign.length === 0) return members
    const subscribed = new Set<string>()
    for (const s of foreign) {
      for (const sub of await this.deps.issues.attention.subscriptionList({
        subscriberId: s.sessionId,
      })) {
        if (
          sub.enabled &&
          sub.subscriberKind === 'session' &&
          sub.event === TASK_MAIL_SUBSCRIPTION &&
          sub.sourceKind === 'issue' &&
          sub.sourceRef === issue.id
        )
          subscribed.add(s.sessionId)
      }
    }
    return members.filter((s) => !foreign.includes(s) || subscribed.has(s.sessionId))
  }

  private async attemptDeliveryInScope(
    writer: MessageWriter,
    message: MessageRow,
    opts?: DeliveryAttemptOptions,
  ): Promise<DeliveryOutcome> {
    // A dead-letter found at SEND time returns synchronously to a watching sender
    // (no async notice); one found LATER (sweep) must tell the sender once.
    const notifySender = opts?.viaSweep === true
    // ADR 3 D8: re-authorize on EVERY apply. A queued send whose principal lost
    // access before the drain is rejected here and surfaced to its sender —
    // not silently dropped, not applied.
    const auth = await this.applyAuth(message)
    if (!auth.ok) {
      return await this.deadLetter(writer, message, auth.reason, {
        notifySender,
        failure: notAllowed(auth.reason),
      })
    }
    if (message.toKind === 'operator') {
      // Escalation to the human: stays queued, kind-tagged for UI pickup (ledger
      // view). Its "delivery" is the operator reading their inbox, not a black hole.
      return { ok: true, queued: true, disposition: 'queued' }
    }
    const sessions = this.deps.sessions

    let target: SessionMeta | undefined
    if (message.toKind === 'session') {
      // Self-delivery suppression (§09-H, POD-836): a message must never be
      // surfaced back to the session that sent it (the POD-279 15× self-echo
      // loop). A session-addressed self-send has no other recipient — ledger-only.
      if (message.fromSession && message.toId === message.fromSession) {
        return await this.suppressSelf(writer, message)
      }
      target = message.toId ? await sessions.sessionById(asSessionId(message.toId)) : undefined
      if (!target) {
        // The session row is GONE (not merely parked — parked sessions still
        // list). A session-addressed row records no issue to re-route to, so
        // dead-letter it: never silently queue to a session that will never exist
        // again — the 70 POD-279 losses included exactly this [POD-834 §05].
        return await this.deadLetter(writer, message, 'session no longer exists', {
          notifySender,
          failure: SESSION_GONE,
        })
      }
      // An archived row remains addressable for history, but is retired for
      // delivery. Treat it as a terminal target before the wake path can queue
      // input and revive a hidden process.
      if (target.archived) {
        return await this.deadLetter(writer, message, 'session is archived', {
          notifySender,
          failure: SESSION_GONE,
        })
      }
    } else {
      // The row, not the report: delivery reads only the row's own fields, and
      // a report joins labels, both dependency directions and the comment
      // count for each attempt [POD-6174].
      const issue = await this.deps.issues.reports.getMeta(message.toId ?? '')
      if (!issue) {
        return await this.deadLetter(writer, message, 'issue no longer exists', {
          notifySender,
          failure: ISSUE_ENDED,
        })
      }
      // A closed-and-archived issue is GONE — no future session will prime on it,
      // so holding is a black hole. Dead-letter it [POD-834 §05]. A merely open
      // (or done-but-live) issue with no session is HELD, below.
      if (issue.archived)
        return await this.deadLetter(writer, message, `issue #${issue.seq} is archived`, {
          notifySender,
          failure: ISSUE_ENDED,
        })
      // A closed issue is terminal even when it has not reached the archive
      // lifecycle yet. In particular, a queued wake must not resurrect a
      // session after the close reaper has stopped it.
      if (isIssueClosed(issue))
        return await this.deadLetter(writer, message, `issue #${issue.seq} is closed`, {
          notifySender,
          failure: ISSUE_ENDED,
        })
      // A deleted issue's row stays readable (so a restore can bring it back),
      // but its sessions went with it and nothing will work it: the deletion
      // failed every message open to it, and this fails one that raced it or
      // was stored before deletion did that (POD-4817). A restore does not
      // reopen them; their senders were told not to wait.
      if (issue.deletedAt)
        return await this.deadLetter(writer, message, `issue #${issue.seq} is deleted`, {
          notifySender,
          failure: ISSUE_DELETED,
        })
      // The narrow read applies `isIssueMember` BEFORE the reader-scoped
      // projection is built (POD-1639) — the same predicate `sessionsForIssue`
      // applied after it, so the set is unchanged. The post-filter that used to
      // sit here re-ran that predicate on an already-narrowed list; POD-3857
      // dropped it along with the full-list fallback it existed to cover.
      // In a pass, the members are read once per issue (POD-6229).
      const readMembers = async (worktreePath: string | null, issueId: IssueId) =>
        await sessions.listSessionsForIssue(worktreePath, issueId)
      const allMembers = opts?.members
        ? await opts.members.of(issue, readMembers)
        : await readMembers(issue.worktreePath ?? null, issue.id)
      // Self-delivery suppression (§09-H, POD-836): exclude the sender's own
      // session from issue-recipient resolution, so an agent mailing its own
      // issue never picks itself. selectMailNudgeSession picks the most recently
      // active live member, which would otherwise BE the sender.
      const others = allMembers.filter((s) => s.sessionId !== message.fromSession)
      const members = await this.ownMailMembers(message, issue, others)
      // Prefer the issue's designated coordinator by ROLE (docs/agent-comms-target.html
      // §05 q1), for EVERY urgency [POD-1365] and every non-exited session status
      // [POD-1371]. Routing is by ROLE; urgency and lifecycle govern only HOW the
      // message surfaces (inject now / ride the turn boundary / interrupt / hold /
      // wake), decided below after the target is chosen. They must not decide WHO
      // receives it: worker status reports to a coordinator are correctly 'fyi' —
      // they expect no reply — so gating on live status skipped the coordinator
      // between fan-out waves (when it is normally hibernated) and the fallback
      // below then picked the most-recently-active member, systematically a live
      // worker. `members` already excludes the sender, so a coordinator mailing
      // its own issue still never receives its own message.
      //
      // HOLD vs wake for a parked coordinator [POD-1371]: default lifecycle is
      // `wait`, so fyi (and other wait mail) is HELD for the coordinator's next
      // turn — the parked branch below returns queued without queueText/trySpawn.
      // That is deliberate: every fyi must not spawn a process. lifecycle=wake
      // still rides the existing parked wake path (claimWake + queueText, then
      // trySpawn on 'no resume ref'). Only an exited (or unset/gone) coordinator
      // falls through to today's heuristic. Bare session id on the wire (same
      // format as humanQuestionAskedBy).
      const coordinator =
        typeof issue.coordinatorSessionId === 'string'
          ? members.find(
              (s) =>
                s.sessionId === issue.coordinatorSessionId &&
                s.agentKind !== 'shell' &&
                s.status !== 'exited',
            )
          : undefined
      if (coordinator) {
        target = coordinator
      } else {
        const agents = members.filter((s) => s.agentKind !== 'shell')
        const live = agents.filter((s) => s.status === 'live')
        // Only a choice between live agents asks when each was last active: a parked one's record
        // says it. No live member: a wake picks the most recent parked agent to resurrect.
        const chosen =
          live.length > 1
            ? selectMailNudgeSession(
                (
                  await sessions.readSessionFactsByIssue(issue.worktreePath ?? null, issue.id)
                ).filter((s) => live.some((each) => each.sessionId === s.sessionId)),
              )
            : live[0]?.sessionId
        target = chosen
          ? members.find((s) => s.sessionId === chosen)
          : agents.sort((a, b) => b.finalActivityAt.localeCompare(a.finalActivityAt)).at(0)
      }
      if (!target && members.length < others.length) {
        // Only other people's sessions work this task (POD-6296): the mail is
        // published on the task, for them to read, and typed into nobody's
        // session. HELD for a session of the sender's own human (or one that
        // subscribed); a wake spawns nothing, since nothing of the sender's
        // human is there to wake. A session of the sender's human joining, or a subscription
        // to the task's mail, is the change that ends the hold (POD-7974).
        opts?.awaitingRecipient?.add(message.id)
        return { ok: true, queued: true, disposition: 'held' }
      }
      if (!target) {
        // The sender was the only member: ledger-only, not queued — otherwise
        // it lingers and the stop-hook nags the sender about its own note. It
        // must also never spawn a fresh agent to receive the sender's own mail.
        if (message.fromSession && allMembers.some((s) => s.sessionId === message.fromSession)) {
          return await this.suppressSelf(writer, message)
        }
        if (message.lifecycle === 'wake') {
          // Bare spawn-on-wake places work on the ISSUE's machine (makeSpawnOnWake
          // copies issue.machineId). Gate it before trySpawn, same M2 boundary.
          const denied = await this.refuseWakeUnlessUsable(
            writer,
            message,
            issue.machineId ?? undefined,
            opts?.viaSweep === true,
          )
          if (denied) return denied
          // A spawn adds a member: the pass reads the members again.
          opts?.members?.forget()
          return await this.trySpawn(
            writer,
            message,
            message.toId ? asIssueId(message.toId) : null,
            opts?.cooldowns,
          )
        }
        // Issue is live but has NO session — HOLD for its next session. Delivered
        // when a session binds to it (eligibility change) / the sweep. The
        // sender is TOLD it is held; it is not a silent drop [POD-834 §05]. No time ends the
        // hold, so the pass sets it none (POD-7974).
        opts?.awaitingRecipient?.add(message.id)
        return { ok: true, queued: true, disposition: 'held' }
      }
    }

    // THE SERVER NEVER HOLDS A MESSAGE ON ITS VIEW OF THE AGENT [POD-4661].
    // Only the daemon knows whether a turn is running right now; the server's
    // phase is a report that can lag or drift (POD-4641 held a send forever on
    // it). A session that has a process gets the message at once, down the
    // durable queue to the daemon's delivery queue, which waits for readiness
    // and the turn boundary itself (POD-4427) — so nothing is typed mid-turn
    // (#471) and nothing answers an on-screen menu (#473). Interrupt is the one
    // urgency that asks to cut the running turn; the driver decides whether
    // there is one to cut.
    if (target.status !== 'hibernated' && target.status !== 'exited') {
      if (message.urgency === 'interrupt') {
        return await this.injectAndMark(writer, 'interrupt', message, target.sessionId, 'delivered')
      }
      // Files ride the durable row with the text (POD-4795).
      return await this.injectAndMark(writer, 'queue', message, target.sessionId, 'queued')
    }
    // parked (hibernated/exited): there is no process to hand it to.
    // lifecycle=wait HOLDS the row for this target's next run (bind / sweep) —
    // including a hibernated coordinator preferred by role [POD-1371]. Do not
    // wake on every fyi. The target's next run is a saved session change: the trigger, not a
    // time, tries the row again (POD-7974).
    if (message.lifecycle === 'wait') {
      opts?.awaitingRecipient?.add(message.id)
      return { ok: true, queued: true, disposition: 'queued' }
    }
    // wake: durable queue + resurrect (queueText resurrects parked sessions).
    // A parked coordinator chosen above rides this same path — no second wake
    // mechanism. Code execution on the TARGET SESSION's machine — readiness
    // §3.1.4 M2 / POD-1193. Refuse before claimWake so a denied caller neither
    // starts a process nor burns the wake cooldown.
    {
      const denied = await this.refuseWakeUnlessUsable(
        writer,
        message,
        target.machineId,
        opts?.viaSweep === true,
      )
      if (denied) return denied
    }
    // A wake resumes the target, or spawns in its place: the pass reads the
    // members again.
    opts?.members?.forget()
    // A cold preflight can race another process. Only the claim's winner wakes.
    if (!(await this.claimWake(message, target, opts?.cooldowns))) {
      return { ok: true, queued: true, reason: 'wake cooldown', disposition: 'held' }
    }
    const injected = await this.injectAndMark(writer, 'queue', message, target.sessionId, 'queued')
    if (injected.ok) return injected
    if (injected.reason === 'no resume ref') {
      // Unresumable → spawn-on-wake. The resume attempt was already gated on
      // the parked session's machine; the spawn may land on the ISSUE's machine
      // instead (issue.machineId), so re-check against that placement target.
      const issueId =
        (await this.issueForSession(target)) ?? (message.toId ? asIssueId(message.toId) : null)
      const issueMachine = issueId
        ? ((await this.deps.issues.reports.getMeta(issueId))?.machineId ?? undefined)
        : undefined
      if (issueMachine && issueMachine !== target.machineId) {
        const denied = await this.refuseWakeUnlessUsable(
          writer,
          message,
          issueMachine,
          opts?.viaSweep === true,
        )
        if (denied) return denied
      }
      // The unresumable attempt already claimed this wake's cooldown.
      return await this.trySpawn(writer, message, issueId, opts?.cooldowns, true)
    }
    return injected
  }

  /**
   * The ONE place a push toward a session records its ledger state [POD-834].
   * `via` picks the transport; `okDisposition` is what a successful dispatch means
   * to the sender. Crucially it marks the row `dispatched` (handed on, awaiting
   * the daemon's settlement, the receipt or the transcript echo), NOT
   * `confirmed`. This is the fix for the POD-495 defect-B lie: an enqueue is no
   * longer a delivery.
   *
   * ONE EXCEPTION, AND IT IS NOT AN AGENT (POD-4775): a direct push of an
   * unwrapped body with no driver behind it — a plain-terminal shell, whose only
   * delivery is the raw PTY write. There is no agent to take it, no receipt and
   * no echo that could ever confirm it later, and the bytes landing on the
   * terminal the operator is watching is exactly what was asked for, so the
   * push is the confirmation. Every agent push has a driver receipt coming and
   * is only handed on until it lands.
   */
  private async injectAndMark(
    writer: MessageWriter,
    via: 'now' | 'queue' | 'interrupt',
    message: MessageRow,
    sessionId: SessionId,
    okDisposition: SendDisposition,
    admitTurn?: NonNullable<MessageDeliveryDeps['sessions']['admitTurn']>,
  ): Promise<DeliveryOutcome> {
    const sessions = this.deps.sessions
    const principal = await this.inboxPrincipal(message)
    // The context goes in front before the text is first queued, and is stored
    // first, so every later attempt types the same text (POD-7777).
    const typed = await this.withMessageContext(writer, message, sessionId)
    const text = await this.render.renderFor(typed, sessionId)
    // Operator chat / offer buttons ride this substrate after POD-729, but they
    // are still a person typing into the session — not agent mail. Stamp
    // `controller` so prepareInboxSend clears a standing offer
    // and causal turn attribution treats the send as user input (POD-552).

    // offer the human has not acted on [POD-118]. A person's words a job
    // delivers (an automation's prompt, POD-4846) are `system`: nobody is at the
    // keyboard acting on the offer, and the words are not agent mail either.
    const input = {
      writer,
      sessionId,
      text,
      ...(message.attachments?.length ? { attachments: message.attachments } : {}),
      inputOrigin: inputOriginOf(message),
      principal,
      sourceMessageId: message.id,
    }
    // `receiptSend` is the migrated path; the legacy verbs below it are reached
    // whenever this session has no driver behind it. Every agent push is one
    // durable row under this message's id (POD-4795), so its receipt is the
    // queue's own synchronous answer and the row's fate arrives later as the
    // daemon's delivery outcome, by id.
    const receiptSend = admitTurn ?? sessions.receiptSend
    const r = await (receiptSend
      ? receiptSend(via, input, async (receipt) => {
          await this.reconcileReceipt(writer, message.id, sessionId, receipt)
        })
      : via === 'now'
        ? sessions.sendText(input)
        : via === 'interrupt'
          ? sessions.interruptText(input)
          : sessions.queueText(input))
    // Transport rejected the push (e.g. the daemon dropped offline mid-send). The
    // row was still captured + durably queued, so the SWEEP will re-attempt it —
    // `disposition: 'queued'` describes that row position, while `ok: false`
    // reports THIS push attempt failed. The one caller whose ok:false carries a
    // recoverable path — a parked 'no resume ref' — is intercepted upstream and
    // routed to trySpawn, so it never surfaces this mixed signal to a sender.
    if (!r.ok) return { ...r, disposition: 'queued' }
    // A queue acceptance is not delivery. Keep the ledger row queued until
    // SessionInbox settles this exact sourceMessageId (`onQueuedInputApplied`);
    // otherwise the transcript hides a still-pending message as soon as it is
    // accepted, and cancellation can no longer stop it. Recording the chosen
    // target here keeps the row off the retry sweep while it waits. A direct push
    // that the legacy inbox redirected into the same queue is the same case.
    if (via === 'queue' || r.queued === true) {
      await this.markDispatched(writer, message, sessionId)
      return { ...r, disposition: via === 'queue' ? okDisposition : 'queued' }
    }
    // Only a shell's raw push reaches here: every agent push was queued above.
    const confirmed = this.render.confirmedOnInjection(
      message,
      await this.deps.sessions.sessionById(sessionId),
    )
    if (confirmed) {
      // No echo will ever come (unwrapped operator body has no id), or chasing one
      // is pure loop risk (a best-effort ack/notification), and no driver will
      // answer — the injection IS the delivery [POD-834, POD-853].
      await this.markDelivered(writer, message, sessionId, 'injection')
    } else {
      // Enveloped (echo) or a pointer (read): handed on, and the
      // agent's own signal moves it on.
      await this.markDispatched(writer, message, sessionId)
    }
    // Honest sync disposition [POD-854]: `delivered` only when the
    // push was confirmed above; an enveloped push is merely handed on.
    if (okDisposition === 'delivered') {
      return { ...r, disposition: confirmed ? 'delivered' : 'queued' }
    }
    return { ...r, disposition: okDisposition }
  }

  /**
   * THE MESSAGE'S CONTEXT, COMPOSED ONCE (POD-7777).
   *
   * Runs the message context providers for a message to a session the first
   * time it is handed on, stores what they gave (and that they ran) on the
   * row, and answers the row as it now stands, so the caller types it with
   * the context. Called in a delivery attempt, which is never inside a write:
   * a provider may call a machine. A row whose context is stored is answered
   * as it is, and no provider runs again; of two attempts that composed at
   * once (two server processes) the first write wins and the other types the
   * stored text. A plain shell gets no context: there is no agent to read it,
   * and a block typed at a shell would run as commands.
   */
  private async withMessageContext(
    writer: MessageWriter,
    message: MessageRow,
    sessionId: SessionId,
  ): Promise<MessageRow> {
    const registry = this.deps.messageContext
    if (message.toKind !== 'session' || message.contextAt) return message
    if (!registry?.size && !message.focusJson) return message
    const receiver = await this.deps.sessions.sessionById(sessionId)
    if (!receiver || receiver.agentKind === 'shell') return message
    if (spanOpen() && registry?.size)
      throw new Error('message context providers require preparation outside the write')
    const composed = registry?.size
      ? await registry.compose({
          sessionId,
          messageId: message.id,
          sender: message,
          body: message.body,
          ...focusOf(message),
        })
      : { context: null, afterStored: async () => {} }
    const at = this.deps.now()
    const stored = await commitMessages(
      writer,
      async (scope) =>
        await this.deps.messages.storeContext(scope, message.id, composed.context, at),
    )
    if (!stored) {
      // Another attempt stored first: type what it stored.
      return (await this.deps.messages.getMessage(message.id)) ?? message
    }
    await composed.afterStored()
    const { focusJson: _cleared, ...rest } = message
    return {
      ...rest,
      contextAt: at,
      ...(composed.context ? { context: composed.context } : {}),
    }
  }

  /**
   * THE TASK A SESSION SPAWNED ANOTHER WITH IS ITS MESSAGE (POD-4778).
   *
   * Stored from the parent to the child under an id derived from the child, so
   * the parent can follow it with `mail status` and its outcome settles like
   * any message's: the inbox's settlement confirms it, and a failure tells the
   * parent — the one who needs the child to have its task — in the same write.
   * It is stored ALREADY handed to the child, in one transaction: the child's
   * queue is the one delivery it has, and a held row would be pushed a second
   * time by the target's delivery job. A repeat (a retried start) stores nothing new.
   */
  async recordSpawnPrompt(
    writer: MessageWriter,
    input: {
      parentSessionId: SessionId
      sessionId: SessionId
      text: string
      attachments?: readonly RuntimeAttachmentRef[]
    },
  ): Promise<string> {
    const parent = await this.deps.sessions.sessionById(input.parentSessionId)
    const parentIssue = await this.issueForSession(parent)
    const parentHuman = parent?.delegation?.onBehalfOf ?? parent?.createdBy?.onBehalfOf ?? null
    return await this.recordPrompt(
      writer,
      {
        kind: 'agent',
        sessionId: input.parentSessionId,
        ...(parentIssue ? { issueId: parentIssue } : {}),
        // The parent agent speaks for ITS human (POD-6285), never the first admin.
        ...(parentHuman
          ? {
              attribution: {
                actor: actorAgent(asAgentIdentityId(input.parentSessionId)),
                onBehalfOf: parentHuman,
              },
              delegationRef: input.parentSessionId,
            }
          : {}),
      },
      input.sessionId,
      input.text,
      input.attachments,
    )
  }

  /**
   * THE TASK A PERSON STARTED A SESSION WITH IS THEIR MESSAGE (POD-4846) — the
   * twin of {@link recordSpawnPrompt} for a session no other session spawned.
   * The owner's row under the same spawn-prompt id, attributed to whoever
   * created the session (a person, or the job that started it), typed as their
   * own words. Its failure is reported by the inbox's prompt-failed attention,
   * as it always was, so it mails no failure notice ({@link failureNotice}).
   */
  async recordOwnerPrompt(
    writer: MessageWriter,
    input: {
      sessionId: SessionId
      text: string
      attribution: Attribution
      attachments?: readonly RuntimeAttachmentRef[]
    },
  ): Promise<string> {
    return await this.recordPrompt(
      writer,
      { kind: 'operator', attribution: input.attribution, delegationRef: null },
      input.sessionId,
      input.text,
      input.attachments,
    )
  }

  /**
   * An automation run's prompt, under its own id, already handed to the new session.
   * The start queues it as the first turn ({@link handOnToSpawned}) in the same commit.
   * A repeat stores nothing new.
   */
  async recordForLaunch(
    writer: MessageWriter,
    from: MessageSender,
    input: { id: string; sessionId: SessionId; text: string; lifecycle: MessageLifecycle },
  ): Promise<string> {
    return await this.recordPrompt(writer, from, input.sessionId, input.text, undefined, {
      id: input.id,
      lifecycle: input.lifecycle,
    })
  }

  /** Store a session's task prompt from `from`, ALREADY handed to the session:
   *  the start path queues it itself, so the sweep must never push it again. */
  private async recordPrompt(
    writer: MessageWriter,
    from: MessageSender,
    sessionId: SessionId,
    text: string,
    attachments?: readonly RuntimeAttachmentRef[],
    as: { id: string; lifecycle: MessageLifecycle } = {
      id: spawnPromptMessageId(sessionId),
      lifecycle: 'wait',
    },
  ): Promise<string> {
    const { id } = as
    const authority = await this.authorityOf(from)
    const at = this.deps.now()
    const prompt: MessageRow = {
      id,
      threadId: asThreadId(id),
      inReplyTo: null,
      fromKind: from.kind,
      fromSession: from.kind === 'agent' ? (from.sessionId ?? null) : null,
      fromName: null,
      fromIssue: from.kind === 'agent' ? (from.issueId ?? null) : null,
      attribution: authority.attribution,
      delegationRef: authority.delegationRef,
      toKind: 'session',
      toId: sessionId,
      kind: 'message',
      urgency: 'next-turn',
      lifecycle: as.lifecycle,
      body: text,
      ...(attachments?.length ? { attachments } : {}),
      expiresAt: null,
      createdAt: at,
      deliveryStatus: 'stored',
      deliveredAt: null,
      deliveredTo: null,
      ackedBy: null,
      hop: 0,
      clampedFrom: null,
      remindedAt: null,
      factKey: null,
      factTarget: null,
      expectsResponse: false,
    }
    const stored = await commitMessages(writer, async (scope): Promise<boolean> => {
      if (!(await this.deps.messages.addMessage(scope, prompt))) return false
      await this.deps.messages.markDispatched(scope, id, sessionId, at)
      return true
    })
    if (!stored) return id
    await this.emitTransition(prompt, 'message.queued')
    await this.emitTransition(
      { ...prompt, deliveryStatus: 'dispatched', deliveredTo: sessionId, injectedAt: at },
      'message.injected',
    )
    return id
  }

  /**
   * SessionInbox calls this immediately before a message becomes `sessionId`'s
   * input — before its queue row is written (POD-4776). The move to
   * `dispatched` commits first, so a retract that already moved the held
   * message to `cancelled` wins, and the answer `false` keeps its row from ever
   * being written. A message already handed to this session (a repeat push of
   * the same row) may go on; one that ended, or was handed elsewhere, may not.
   */
  async onQueuedInputHandingOn(
    /** The send's writer: the hand-off is part of the write that delivers it. */
    writer: MessageWriter,
    messageId: string,
    sessionId: SessionId,
  ): Promise<boolean> {
    const message = await this.deps.messages.getMessage(messageId)
    if (!message) return false
    if (await this.cancelStoredRetraction(writer, message)) return false
    if (message.deliveryStatus === 'stored') await this.markDispatched(writer, message, sessionId)
    const now = await this.deps.messages.getMessage(messageId)
    if (now && (await this.cancelStoredRetraction(writer, now))) return false
    return now !== null && isMessageHandedOn(now.deliveryStatus) && now.deliveredTo === sessionId
  }

  /** A still-stored row has never left the server. Its committed retract wins
   * before a queue row or buffered control can exist. Daemon-owned rows retain
   * the ordinary cancellation round trip and are never settled from this stamp. */
  private async cancelStoredRetraction(
    writer: MessageWriter,
    message: MessageRow,
  ): Promise<boolean> {
    if (message.deliveryStatus !== 'stored' || !message.retractRequestedAt) return false
    await this.mailbox.cancelStoredRetract(writer, message)
    return true
  }

  /** SessionInbox calls this when the daemon settles a durable row as delivered:
   *  the driver took the turn. That settlement IS the delivery receipt, for every
   *  row — an operator's unwrapped line and enveloped mail, fyi or not, alike
   *  [POD-4661, POD-4845]. A pointer row (an oversized issue body) still waits
   *  for its inbox read. */
  async onQueuedInputApplied(messageId: string, sessionId: SessionId): Promise<void> {
    const writer = this.deps.writers.daemon
    const message = await this.deps.messages.getMessage(messageId)
    if (!message || !isMessagePending(message.deliveryStatus)) return
    // The pointer turn was taken; the body it points at still waits for a read.
    if (this.render.isPointer(message)) await this.markTyped(writer, message, sessionId)
    else await this.markDelivered(writer, message, sessionId, 'injection')
  }

  /** SessionInbox calls this when the agent's machine proves, after it had
   *  reported it could not, that a message landed (POD-4840): the row is gone,
   *  the message `unknown`, and the agent's own history recorded it after
   *  all. Only that moves — `unknown` for this very session → `confirmed` —
   *  so a replayed or stray outcome changes nothing. A pointer turn names
   *  mail its body still waits for a read, so it is not confirmed here. */
  async onQueuedInputProvenLate(messageId: string, sessionId: SessionId): Promise<void> {
    const writer = this.deps.writers.daemon
    const message = await this.deps.messages.getMessage(messageId)
    if (message?.deliveryStatus !== 'unknown' || message.deliveredTo !== sessionId) return
    if (this.render.isPointer(message)) return
    await this.markDelivered(writer, message, sessionId, 'injection')
  }

  /** SessionInbox calls this when the agent's machine reports the program took
   *  the message and has not recorded it yet (POD-4886; POD-4819 §4): →
   *  `accepted`, with how the program holds it. Forward only: the move is the
   *  lifecycle's to allow, so a late report after `confirmed`, `failed` or
   *  any other end changes nothing and records nothing. */
  async onQueuedInputAccepted(
    messageId: string,
    sessionId: SessionId,
    held: MessageHeld,
  ): Promise<void> {
    const message = await this.deps.messages.getMessage(messageId)
    if (!message) return
    const at = this.deps.now()
    const outcome = await commitMessages(
      this.deps.writers.daemon,
      async (scope) =>
        await this.deps.messages.markAccepted(scope, message.id, sessionId, held, at),
    )
    if (!moved(outcome)) return
    await this.emitTransition(
      {
        ...message,
        deliveryStatus: 'accepted',
        held,
        deliveredTo: sessionId,
        injectedAt: message.injectedAt ?? at,
      },
      'message.accepted',
      { held },
    )
  }

  /** SessionInbox calls this the moment a durable row's bytes cross into the CLI,
   *  which is BEFORE the agent takes them: a busy harness parks typed input in its
   *  own composer queue until the running turn ends (POD-1242). Delivery still
   *  waits for {@link onQueuedInputApplied}; what this move says is that the
   *  message is the harness's now (`typed`) — no further copy will be typed, and
   *  the operator's own bubble can stop calling it pending. */
  async onQueuedInputInjected(messageId: string, sessionId: SessionId): Promise<void> {
    const writer = this.deps.writers.daemon
    const message = await this.deps.messages.getMessage(messageId)
    if (!message || !isMessagePending(message.deliveryStatus)) return
    await this.markTyped(writer, message, sessionId)
  }

  /** SessionInbox calls this when a queued row was withdrawn before it was
   *  typed — the daemon holding it said so, or no daemon ever had it
   *  (POD-4776). The only move to `cancelled` a queued message makes. A row
   *  that had already moved on (a late `dropped` replay) changes nothing. */
  async onQueuedInputWithdrawn(
    messageId: string,
    writer: MessageWriter = this.deps.writers.daemon,
  ): Promise<void> {
    const outcome = await commitMessages(
      writer,
      async (scope) => await this.deps.messages.markCancelled(scope, messageId),
    )
    if (!moved(outcome)) return
    const cancelled = await this.deps.messages.getMessage(messageId)
    if (cancelled) await this.emitTransition(cancelled, 'message.cancelled')
  }

  /** SessionInbox calls this when the daemon answered a retract "typing had
   *  already started" (POD-4776): the message is on its way into the agent. */
  async onQueuedInputTyping(messageId: string, sessionId: SessionId): Promise<void> {
    const outcome = await commitMessages(
      this.deps.writers.daemon,
      async (scope) => await this.deps.messages.markTyping(scope, messageId),
    )
    if (!moved(outcome)) return
    const typing = await this.deps.messages.getMessage(messageId)
    if (typing)
      await this.emitTransition(
        { ...typing, deliveredTo: typing.deliveredTo ?? sessionId },
        'message.typing',
      )
  }

  /** SessionInbox calls this when a forwarded durable row's fate is lost: the
   *  forward timed out, or the daemon reported that it cannot prove the text
   *  landed (POD-4775). That is not a failure — the machine may still type it —
   *  so the row goes `unknown`, and the daemon's settlement or the echo still
   *  confirms it later. */
  async onQueuedInputUnknown(
    messageId: string,
    sessionId: SessionId,
    reason: string,
  ): Promise<void> {
    const message = await this.deps.messages.getMessage(messageId)
    if (!message) return
    await this.markUnknown(this.deps.writers.daemon, message, sessionId, reason)
  }

  /**
   * THE DAEMON GAVE UP ON THESE TURNS, SO THE RECEIPT STOPS SAYING `queued`
   * [POD-2132, POD-2202].
   *
   * A terminal queue reached its ready deadline with the session never live
   * (`never-live`); any family's session was torn down still holding them
   * (`teardown`); or a server-family driver pulled one off its own queue and the
   * send failed (`delivery-failed`, POD-2297). Either way the turn was never
   * delivered and nothing on this side will deliver it: the row
   * goes TERMINAL (`failed`), which is what takes it out of `countPending`,
   * off the retry sweep, and out of a blocked sender's `waitFor`. The sender is
   * told once, by the notice stored with the move — being told nothing is the
   * defect this closes.
   *
   * DIRECT TURNS ONLY. A direct turn is a driver-local FIFO entry the daemon
   * held in custody (an interrupt parked behind a lease, a steer queued behind a
   * turn), named by its message id. A DURABLE row is named by the same id since
   * the queue row took the message's id (POD-4763), so it is told apart by what
   * it is — a row still in this session's durable queue — and skipped: it moves
   * nothing and is still acknowledged. Teardown discards delivery state, not
   * durable work, and the row is re-sent to the next owner as a recovery
   * (relay.test.ts "a teardown report naming a durable row leaves it queued for
   * the next owner"). The server never holds messages based on agent state, and
   * failing durable work on a teardown would be a server-side guess about it
   * [POD-4676].
   *
   * REPORTS REPEAT. They are retryable, they survive restarts, and they carry turn
   * ids a previous report already moved. Dedupe is the repository's guarded write,
   * not a set kept here: a repeat finds the row already `failed` and moves
   * nothing, so a duplicated id — inside one report or across two — produces
   * exactly one transition and exactly one sender notice.
   */
  async onQueueDrainAbandoned(
    sessionId: SessionId,
    turnIds: readonly string[],
    reason: QueueDrainAbandonedReason,
  ): Promise<void> {
    const writer = this.deps.writers.daemon
    const at = this.deps.now()
    for (const messageId of turnIds) {
      const message = await this.deps.messages.getMessage(messageId)
      if (!message || !isMessagePending(message.deliveryStatus)) continue
      if (await this.deps.sessions.hasQueuedMessage?.(sessionId, messageId)) continue
      const notice = await this.failureNotice(message, { kind: 'never-typed', cause: reason })
      const outcome = await commitMessages(
        writer,
        async (scope) =>
          await this.deps.messages.markDeliveryAbandoned(
            scope,
            messageId,
            sessionId,
            at,
            reason,
            notice,
          ),
      )
      if (!moved(outcome)) continue
      const abandoned: MessageRow = {
        ...message,
        deliveryStatus: 'failed',
        deadLetteredAt: at,
        deliveredTo: message.deliveredTo ?? sessionId,
        deliveryDeferredAt: at,
        deliveryDeferredReason: reason,
      }
      await this.emitTransition(abandoned, 'message.dead_letter', {
        reason,
        retryable: false,
        deliveryConfirmed: false,
      })
      await this.noticeStored(writer, notice)
    }
  }

  /**
   * THESE SESSIONS ARE GONE, AND SO IS EVERY MESSAGE STILL WAITING FOR THEM
   * (POD-4816). Called INSIDE the transaction that tombstones them and drops
   * their queues: each open message addressed to one of them, or handed on to
   * one, moves to `failed` with its sender's notice in that same write. When
   * their issue is being deleted with them (`endedIssueId`), so does every
   * message still open to that issue, handed on or not (POD-4817): nothing
   * will work it again. So a delete can never commit leaving a message nothing
   * will ever settle, and a repeated delete finds nothing open and tells nobody
   * twice.
   *
   * The words follow what is known (POD-4778 §2). Not yet typed: not delivered,
   * the session ended. Typed or lost track of: it may or may not have arrived,
   * and nobody can check now. An issue-addressed row fails as its issue's
   * deletion when that issue is ending with them; one handed to a killed
   * session of a live issue points its sender back at the issue. No cause is
   * stamped: none is the column's word for "the target was gone", which here
   * it is.
   *
   * The guarded move, failure notice and ledger event are saved with the
   * removal in the caller's transaction. The notice's delivery waits for the
   * commit and is the server's own (`messages.delivery`).
   */
  async failMessagesToRemovedSessions(
    scope: WriteScope,
    sessionIds: readonly SessionId[],
    opts: { endedIssueId?: IssueId; notifyOwnersPrompt?: boolean } = {},
  ): Promise<void> {
    const at = this.deps.now()
    for (const message of await this.deps.messages.listOpenBoundTo(sessionIds, opts.endedIssueId)) {
      const failure: SendFailure =
        message.toKind === 'issue' && message.toId === opts.endedIssueId
          ? ISSUE_DELETED
          : {
              kind: 'session-gone',
              ...(MAY_HAVE_ARRIVED.has(message.deliveryStatus) ? { mayHaveArrived: true } : {}),
              ...(opts.endedIssueId !== undefined ? { issueEnded: true } : {}),
            }
      // The owner's own task gets a notice too when the stop was not theirs (a
      // withdrawn credential, POD-7594): no prompt-failed attention reports a
      // row failed here. Its text stays in the ledger.
      const notice = await this.failureNotice(message, failure, {
        ownersPrompt: opts.notifyOwnersPrompt === true,
      })
      if (!moved(await this.deps.messages.markDeadLetter(scope, message.id, at, undefined, notice)))
        continue
      const failed: MessageRow = { ...message, deliveryStatus: 'failed', deadLetteredAt: at }
      await this.emitTransition(failed, 'message.dead_letter', {
        reason: opts.endedIssueId !== undefined ? 'issue deleted' : 'session removed',
      })
      if (notice) await this.emitTransition(notice, 'message.queued')
      // The notice row is already stored with the failure. This step reaches
      // the recipient's machine, so it remains after the commit.
      afterCommit(async () => {
        await this.noticeStored(this.deps.writers.delivery, notice, { queuedEventStored: true })
      }, 'message-session-removed')
    }
  }

  /**
   * MAIL TO SESSIONS THAT WILL NOT TAKE IT AGAIN (POD-9031). Their issue was closed or archived
   * (`issue-ended`), or a message waited for a session that is not running past the 7-day
   * expiry (`expired`). Called in the caller's transaction: every open message bound to one of
   * them ends with its sender's notice, except those in `leftToMachine`, whose queued row a
   * machine was given: only that machine's journal can say whether typing started, and its
   * answer ends them ({@link endHandedMessage}).
   *
   * The words follow what is known, as for a removal: a message already typed or lost track of
   * may have arrived and moves to `unknown`; one never typed fails.
   */
  async endMailOfStoppedSessions(
    scope: WriteScope,
    sessionIds: readonly SessionId[],
    end: MailEnd,
    leftToMachine: ReadonlySet<string> = new Set(),
    mayHaveArrived: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    for (const message of await this.deps.messages.listOpenBoundTo(sessionIds)) {
      if (leftToMachine.has(message.id)) continue
      const sessionId = asSessionId(
        message.deliveredTo ?? (message.toKind === 'session' ? message.toId : null) ?? '',
      )
      if (!sessionIds.includes(sessionId)) continue
      await this.endOne(scope, message, sessionId, {
        ...end,
        mayHaveArrived:
          mayHaveArrived.has(message.id) || MAY_HAVE_ARRIVED.has(message.deliveryStatus),
      })
    }
  }

  /**
   * The messages of queued rows that expired (POD-9031), in the caller's transaction: their
   * session is not running and they waited past the queued-row horizon. Each ends as above.
   */
  async endQueuedMessages(
    scope: WriteScope,
    sessionId: SessionId,
    messageIds: readonly string[],
    end: MailEnd,
    mayHaveArrived: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    for (const message of await this.deps.messages.getMessages(messageIds)) {
      if (!isMessagePending(message.deliveryStatus)) continue
      await this.endOne(scope, message, sessionId, {
        ...end,
        mayHaveArrived:
          mayHaveArrived.has(message.id) || MAY_HAVE_ARRIVED.has(message.deliveryStatus),
      })
    }
  }

  /**
   * A machine answered for a queued row it was given that will never be handed over again
   * (POD-9031): `mayHaveArrived` when its journal says typing started, or when there was no
   * answer to trust. Commits on its own.
   */
  async endHandedMessage(
    messageId: string,
    sessionId: SessionId,
    end: MailEnd & { mayHaveArrived: boolean },
  ): Promise<void> {
    const message = await this.deps.messages.getMessage(messageId)
    if (!message || !isMessagePending(message.deliveryStatus)) return
    await commitMessages(this.deps.writers.daemon, async (scope) => {
      await this.endOne(scope, message, sessionId, {
        ...end,
        mayHaveArrived: end.mayHaveArrived || MAY_HAVE_ARRIVED.has(message.deliveryStatus),
      })
    })
  }

  private async endOne(
    scope: WriteScope,
    message: MessageRow,
    sessionId: SessionId,
    end: MailEnd & { mayHaveArrived: boolean },
  ): Promise<void> {
    const issueEnded = end.why === 'issue-ended'
    const failure: SendFailure =
      issueEnded &&
      !end.mayHaveArrived &&
      message.toKind === 'issue' &&
      message.toId === end.endedIssueId
        ? ISSUE_ENDED
        : {
            kind: 'session-gone',
            ...(end.mayHaveArrived ? { mayHaveArrived: true } : {}),
            ...(issueEnded ? { issueEnded: true } : { expired: true }),
          }
    const notice = await this.failureNotice(message, failure)
    const at = this.deps.now()
    const reason = issueEnded ? 'issue ended' : 'expired'
    if (end.mayHaveArrived) {
      if (!moved(await this.deps.messages.markUnknownNoticed(scope, message.id, sessionId, notice)))
        return
      await this.emitTransition(
        { ...message, deliveryStatus: 'unknown', deliveredTo: sessionId },
        'message.unknown',
        { reason, deliveryConfirmed: false },
      )
    } else {
      if (!moved(await this.deps.messages.markDeadLetter(scope, message.id, at, undefined, notice)))
        return
      await this.emitTransition(
        { ...message, deliveryStatus: 'failed', deadLetteredAt: at },
        'message.dead_letter',
        { reason, retryable: false, deliveryConfirmed: false },
      )
    }
    if (notice) await this.emitTransition(notice, 'message.queued')
    afterCommit(async () => {
      await this.noticeStored(this.deps.writers.delivery, notice, { queuedEventStored: true })
    }, 'message-mail-ended')
  }

  /**
   * The wake this delivery asked for did not happen (POD-1703).
   *
   * `queueText` accepts the row, requests a wake and answers `ok: true, queued`.
   * The wake is dispatched by a reaction that may legitimately refuse — a
   * revoked principal — or simply fail, and BOTH outcomes only reached a
   * `log.warn`. POD-1650 called that out ("the sender is told its message was
   * queued, the session never comes back, and nothing anywhere records why") and
   * fixed the silence in the logs; the sender still saw nothing. Every row
   * addressed to that session is now surfaced the same way an exhausted spawn
   * budget is: a durable `message.needs_attention` transition plus the notify
   * path, deduped per (message, reason) so a refusal that repeats every sweep
   * does not spam either.
   *
   * The rows stay queued — refusing a wake must not drop input, and an explicit
   * resume still delivers them.
   */
  async onWakeUnavailable(sessionId: SessionId, reason: string): Promise<void> {
    let after: MessagePageCursor | undefined
    while (true) {
      // Only this session's rows, by its `delivered_to` index; it used to page
      // the whole pending queue and drop the others here [POD-6174].
      const page = await this.deps.messages.pendingDeliveredToPage(sessionId, {
        ...(after ? { after } : {}),
        limit: DELIVERY_TARGET_PAGE_LIMIT,
      })
      for (const message of page) {
        await this.needsAttention(message, `wake did not happen (${reason}); message stays queued`)
      }
      if (page.length < DELIVERY_TARGET_PAGE_LIMIT) break
      after = cursorOf(page.at(-1)!)
    }
  }

  /**
   * THE MESSAGE THAT WOKE A SPAWN, QUEUED FOR IT (POD-8388). The spawn's record
   * handed the message to the session it targets; its start calls this in its
   * own commit, after the session's row is written, and the message becomes the
   * session's first turn, rendered for it with its context, as any hand-on.
   * A message handed elsewhere, ended or retracted meanwhile refuses the start,
   * so no session or run can commit without its waking turn. Answers why the
   * queue refused it, or undefined.
   */
  async handOnToSpawned(messageId: string, sessionId: SessionId): Promise<string | undefined> {
    const message = await this.deps.messages.getMessage(messageId)
    if (
      message?.deliveryStatus !== 'dispatched' ||
      message.deliveredTo !== sessionId ||
      message.retractRequestedAt
    ) {
      return 'the waking message is no longer waiting for this session'
    }
    const outcome = await this.injectAndMark(
      this.deps.writers.delivery,
      'queue',
      message,
      sessionId,
      'spawning',
    )
    return outcome.ok ? undefined : (outcome.reason ?? 'the message could not be queued')
  }

  /**
   * THE SPAWN A WAKE ASKED FOR DID NOT START (POD-8388): its record ended
   * failed. The message was handed to a session that will never exist, so it
   * fails, its sender is told it was never typed, and its people get the
   * attention the in-request spawn's failure raised. A message no longer
   * handed to that session is left alone.
   */
  async onWakeSpawnFailed(
    messageId: string,
    sessionId: SessionId,
    reason: string,
    writer: MessageWriter = this.deps.writers.delivery,
  ): Promise<void> {
    const message = await this.deps.messages.getMessage(messageId)
    if (message?.deliveryStatus !== 'dispatched' || message.deliveredTo !== sessionId) return
    if (message.retractRequestedAt) {
      await this.onQueuedInputWithdrawn(messageId, writer)
      return
    }
    await this.needsAttention(message, `spawn-on-wake failed: ${reason}`)
    const at = this.deps.now()
    const notice = await this.failureNotice(message, {
      kind: 'never-typed',
      cause: 'delivery-failed',
      detail: `the agent started to take it could not start (${reason})`,
    })
    const outcome = await commitMessages(
      writer,
      async (scope) =>
        await this.deps.messages.markDeadLetter(scope, message.id, at, 'delivery-failed', notice),
    )
    if (!moved(outcome)) return
    await this.emitTransition(
      {
        ...message,
        deliveryStatus: 'failed',
        deadLetteredAt: at,
        deliveryDeferredAt: at,
        deliveryDeferredReason: 'delivery-failed',
      },
      'message.dead_letter',
      { reason: 'spawn-on-wake failed' },
    )
    if (notice) await this.emitTransition(notice, 'message.queued')
    // The row and its notice belong to the cancellation transaction. Delivery
    // reaches the sender's machine, so it must wait for that transaction to commit.
    afterCommit(async () => {
      await this.noticeStored(this.deps.writers.delivery, notice, { queuedEventStored: true })
    }, 'wake-spawn-failure-notice')
  }

  /** Brake 2 + the spawn seam: unresumable wake → spawn a fresh agent on the
   *  target issue (deferred wiring) within the per-issue daily budget; no seam
   *  or budget exhausted → ledger + needs-attention, row stays queued. */
  private async trySpawn(
    writer: MessageWriter,
    message: MessageRow,
    issueId: IssueId | null,
    cooldowns?: Map<string, number>,
    wakeClaimed = false,
  ): Promise<DeliveryOutcome> {
    const key = issueId ?? 'no-issue'
    if (!this.deps.spawnOnWake) {
      // TODO(#237 stage 4/5): wire spawnOnWake to SessionLifecycle.spawn — the
      // message becomes the first prompt after prime.
      await this.needsAttention(
        message,
        'wake target is unresumable and spawn-on-wake is not wired',
      )
      return { ok: true, queued: true, reason: 'unresumable', disposition: 'held' }
    }
    const spawnFactKey = `message.spawn:${message.id}`
    // Both marks commit before the external spawn. A rollback leaves neither;
    // a crash after the commit can spend a unit without starting an agent.
    const admission = await this.deps.transact(async () => {
      if (
        !(await this.notificationArbiter.claim(spawnFactKey, 'spawn', {
          source: 'message.spawn',
          ttlMs: SPAWN_CLAIM_TTL_MS,
        }))
      ) {
        return 'in-progress'
      }
      const budget = await this.brakes.takeSpawnBudget(issueId)
      if (budget.ok) return 'allowed'
      await this.notificationArbiter.retire(spawnFactKey, 'spawn')
      return 'exhausted'
    })
    if (admission === 'in-progress') {
      return { ok: true, queued: true, reason: 'spawn in progress', disposition: 'held' }
    }
    if (admission === 'exhausted') {
      await this.emitTransition(message, 'message.spawn_budget_exhausted')
      await this.needsAttention(
        message,
        `spawn budget exhausted for issue ${key} (${SPAWN_BUDGET_PER_DAY}/day); message stays queued`,
      )
      return { ok: true, queued: true, reason: SPAWN_BUDGET_EXHAUSTED, disposition: 'held' }
    }
    // A spawn attempt IS a wake. A losing wake claim releases the message's
    // spawn claim, while the already committed budget unit stays spent.
    if (
      !wakeClaimed &&
      !exemptFromWakeCooldown(principalOfRow(message)) &&
      !(await this.brakes.claimWake(
        `${this.senderKeyOfRow(message)}|${issueId ?? message.toId ?? ''}`,
        cooldowns,
      ))
    ) {
      await this.notificationArbiter.retire(spawnFactKey, 'spawn')
      return { ok: true, queued: true, reason: 'wake cooldown', disposition: 'held' }
    }
    const spawnOnWake = this.deps.spawnOnWake
    let r: Awaited<ReturnType<SpawnOnWake['spawn']>>
    try {
      // THE SPAWN AND THE HAND-OFF, ONE COMMIT (POD-8388): the launch record and the
      // message's move to the session it targets. The row leaves the server's queue, so no
      // retry spawns twice while the record waits for its machine; the start queues it with the
      // session's row (`handOnToSpawned`). A message that ended meanwhile starts nothing.
      r = await this.deps.transact(async () => {
        const spawned = await spawnOnWake.spawn({ writer, issueId, message })
        if (!spawned.ok || !spawned.sessionId) return spawned
        if (!(await this.markDispatched(writer, message, spawned.sessionId))) {
          throw new MessageEndedBeforeSpawn()
        }
        return spawned
      })
    } catch (error) {
      await this.notificationArbiter.retire(spawnFactKey, 'spawn')
      if (error instanceof MessageEndedBeforeSpawn) {
        return await this.standingOf((await this.deps.messages.getMessage(message.id)) ?? message)
      }
      throw error
    }
    if (r.ok && r.sessionId) {
      // Keep the resolved issue in the audit record for session-addressed wakes.
      await this.emitTransition(message, 'message.spawned', { spawnIssue: key })
      return { ok: true, queued: true, disposition: 'spawning' }
    }
    await this.notificationArbiter.retire(spawnFactKey, 'spawn')
    await this.needsAttention(message, `spawn-on-wake failed: ${r.reason ?? 'unknown'}`)
    return { ok: true, queued: true, reason: r.reason ?? 'spawn failed', disposition: 'held' }
  }

  // ---- retriggers ----

  /** One recipient's live meta, through the narrow read when the composition
   *  root wired it [POD-1653]. Undefined for a session this service cannot see. */
  private async targetOf(sessionId: SessionId): Promise<SessionMeta | undefined> {
    return await this.deps.sessions.sessionById(sessionId)
  }

  /** Shared idempotency/cooldown gate for every event-triggered or sweep retry.
   *  Duplicate eligibility events cannot re-push a handed-on row, and a stored
   *  wake gets a one-shot retry at the exact durable cooldown boundary. */
  private async prepareQueuedAttempt(
    message: MessageRow,
    wakeKey?: string,
    cooldowns?: ReadonlyMap<string, number>,
  ): Promise<boolean> {
    if (message.toKind === 'operator') return false
    // A row already handed on is never pushed again on a timer [POD-4661]. The
    // server cannot see whether the agent is still working on it, so any window
    // it guessed would be a guess about the agent's turn. The daemon settles the
    // row (delivered, failed or dropped), a refusal that clears by waiting hands
    // it to the session's queue, and the echo, a turn boundary or an inbox read
    // confirm it. Only a row the server still holds is ever pushed.
    if (message.deliveryStatus !== 'stored') return false
    if (await this.cancelStoredRetraction(this.deps.writers.delivery, message)) return false
    if (checksWakeCooldown(message)) {
      const key = wakeKey ?? (await this.wakeKeyOfRow(message))
      const primed = cooldowns ?? (await this.brakes.primeWakeCooldowns([key]))
      // Held by the cooldown: the job is due again at the end of its window.
      if (await this.brakes.isWakeHot(key, primed)) return false
    }
    return true
  }

  // ---- acks & reads (#237 phase 3) ----
  //
  // The pull path is its own capability (POD-1397, mailbox.ts). What follows is
  // the facade: callers ask this service, not its parts, exactly as the issue
  // service fronts its POD-320 capability modules.

  /** Where a reply to `original` goes: back to the sender principal. */
  async replyTarget(
    original: MessageRow,
  ): Promise<{ kind: 'issue' | 'session' | 'operator'; id?: string }> {
    return await this.mailbox.replyTarget(original)
  }

  /** Reply to a message: the recipient is computed server-side from the
   *  original's sender (never caller-supplied). */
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
    return await this.mailbox.sendReply(writer, from, input)
  }

  /** Delivered-but-unacked (unexpired) messages awaiting `sessionId`'s reply. */
  async deliveredUnacked(sessionId: SessionId): Promise<MessageRow[]> {
    return await this.mailbox.deliveredUnacked(sessionId)
  }

  /** The messages that would produce a settle notice for `sessionId` right now (#468). */
  async settleNotifiable(sessionId: SessionId): Promise<MessageRow[]> {
    return await this.mailbox.settleNotifiable(sessionId)
  }

  /** The stop-hook's single-reminder set [POD-835 §04b]. */
  async pendingReminders(
    writer: MessageWriter,
    sessionId: SessionId,
  ): Promise<{ id: string; from: string; body: string }[]> {
    return await this.mailbox.pendingReminders(writer, sessionId)
  }

  /** Deterministic settle fallback. */
  async systemAckFallback(
    writer: MessageWriter,
    sessionId: SessionId,
    context: {
      outcome: string
      issueSeq?: number
      issueStage?: string
      lastCommit?: string
      workflowStepId?: string
      notificationFact?: { factKey: string; target: string }
    },
  ): Promise<void> {
    await this.mailbox.systemAckFallback(writer, sessionId, context)
  }

  /** Message lookup for the read surfaces (gate/CLI). */
  async message(id: string): Promise<MessageRow | null> {
    const message = await this.mailbox.message(id)
    return message ? await this.withQueuePosition(message) : null
  }

  /** The per-issue / per-session delivery ledger (#237) — a pure read. */
  async ledger(q: {
    issueId?: IssueId
    sessionId?: SessionId
    limit?: number
  }): Promise<MessageRow[]> {
    return await Promise.all(
      (await this.mailbox.ledger(q)).map(async (message) => await this.withQueuePosition(message)),
    )
  }

  private async withQueuePosition(message: MessageRow): Promise<MessageRow> {
    const position = await this.queuePositionForMessage(message)
    return position === undefined ? message : { ...message, queuePosition: position }
  }

  /** Resolve a queued row's current ordinal at the boundary that serves both
   * send receipts and ledger reloads. Physical queued rows win because they
   * include boot prompts and other non-ledger work; busy-turn rows fall back to
   * the message table's session-scoped FIFO.
   */
  private async queuePositionForMessage(message: MessageRow): Promise<number | undefined> {
    if (!isMessagePending(message.deliveryStatus)) return undefined
    const sessionId =
      message.deliveredTo ??
      (message.toKind === 'session' && message.toId ? asSessionId(message.toId) : undefined)
    if (!sessionId) return undefined
    const physical = await this.deps.sessions.queuedMessagePosition?.(sessionId, message.id)
    if (physical !== undefined) return physical
    if (message.deliveryStatus !== 'stored') return undefined
    return await this.deps.messages.queuedPositionForSession(sessionId, message.id)
  }

  /** Bounded wait for a message's ack. */
  async awaitAck(
    messageId: string,
    opts: { timeoutMs: number; pollMs?: number; sleep?(ms: number): Promise<void> },
  ): Promise<MessageRow | null> {
    return await this.mailbox.awaitAck(messageId, opts)
  }

  /** Inbox listing for a set of recipient principals, oldest first. */
  async inbox(
    principals: { kind: 'issue' | 'session' | 'operator'; id?: string | null }[],
    opts?: { limit?: number },
  ): Promise<MessageRow[]> {
    return await this.mailbox.inbox(principals, opts)
  }

  /** Inbox read for `podium mail inbox` — the PULL-path confirmation [POD-834 §04d]. */
  async readInbox(
    writer: MessageWriter,
    principals: { kind: 'issue' | 'session' | 'operator'; id?: string | null }[],
    opts?: { consume?: SessionId | null; limit?: number },
  ): Promise<MessageRow[]> {
    return await this.mailbox.readInbox(writer, principals, opts)
  }

  /** Explicitly clear one recipient-owned message without opening the inbox. */
  async dismiss(
    writer: MessageWriter,
    messageId: string,
    consume: string | null,
  ): Promise<MessageRow> {
    return await this.mailbox.dismiss(writer, messageId, consume)
  }

  /**
   * The sender retracts a pending message ({@link MessageMailbox.cancel}).
   * The stamp and the queued row's withdrawal share one write. A row held by a
   * machine gets its durable session.retract in that write; a row still here is
   * cancelled with its waiting delivery. No continuation is kept after commit.
   */
  async cancel(writer: MessageWriter, messageId: string): Promise<MessageRow> {
    return await commitMessages(writer, async () => await this.mailbox.cancel(writer, messageId))
  }

  /** The saved retract state, including a pending request, in any process (POD-7808). */
  async retractOf(messageId: string): Promise<MessageRow | undefined> {
    const message = await this.deps.messages.getMessage(messageId)
    return message?.retractRequestedAt ? message : undefined
  }

  /**
   * OBSERVED EXPIRY (POD-4765): the row moves to `expired` only
   * if every observed fact is still current. The server's own
   * delivery work (`messages.delivery`, POD-6602).
   */
  async expireObserved(
    input: Parameters<MessagesRepository['expireObserved']>[1],
  ): ReturnType<MessagesRepository['expireObserved']> {
    return await commitMessages(
      this.deps.writers.delivery,
      async (scope) => await this.deps.messages.expireObserved(scope, input),
    )
  }

  /** The sender dismissed the notice of a message that did not arrive
   *  (POD-4764): a stamp that takes it off the chat feed. */
  async dismissNotice(writer: MessageWriter, messageId: string): Promise<boolean> {
    const at = this.deps.now()
    return await commitMessages(
      writer,
      async (scope) => await this.deps.messages.dismissNotice(scope, messageId, at),
    )
  }

  /** Retract the named chat send, or the newest held send for a native terminal
   * interrupt that cannot carry the chat mutation id. */
  async cancelPendingOperatorMessage(
    writer: MessageWriter,
    sessionId: SessionId,
    messageId?: string,
  ): Promise<MessageRow | null> {
    const message = messageId
      ? await this.deps.messages.getMessage(messageId)
      : await this.deps.messages.latestPendingOperatorForSession(sessionId)
    if (!message) return null
    if (
      !MessageDelivery.canMove(message.deliveryStatus, 'cancelled') ||
      message.fromKind !== 'operator' ||
      message.toKind !== 'session' ||
      message.toId !== sessionId
    ) {
      return null
    }
    return await this.cancel(writer, message.id)
  }

  // ---- clamp matrix / relationships ----

  private relationship(
    from: MessageSender,
    target: SessionMeta | undefined,
  ): 'operator' | 'parent' | 'peer' | 'system' {
    if (from.kind === 'operator') return 'operator'
    if (from.kind === 'system') return 'system'
    // Parent → child: the sender spawned the target (spawnedBy provenance —
    // 'session:<id>' for session spawns, 'issue:<id>' for issue-agent spawns).
    if (target?.spawnedBy) {
      if (from.sessionId && isSpawnedBy(target.spawnedBy, { kind: 'session', id: from.sessionId }))
        return 'parent'
      if (from.issueId && isSpawnedBy(target.spawnedBy, { kind: 'issue', id: from.issueId }))
        return 'parent'
    }
    return 'peer'
  }

  private capsFor(
    from: MessageSender,
    target: SessionMeta | undefined,
  ): { maxUrgency: MessageUrgency; maxLifecycle: MessageLifecycle } {
    switch (this.relationship(from, target)) {
      case 'operator':
      case 'parent':
        return { maxUrgency: 'interrupt', maxLifecycle: 'wake' }
      case 'peer':
        return { maxUrgency: 'next-turn', maxLifecycle: 'wake' }
      // The server's notices never cut a running turn, and may wake: the
      // steward's session-parent notice exists to resurrect a parked parent
      // (POD-279), and it is a message like any other (POD-4846).
      case 'system':
        return { maxUrgency: 'next-turn', maxLifecycle: 'wake' }
    }
  }

  // ---- state helpers ----

  private async issueForSession(
    s: Pick<SessionMeta, 'issueId' | 'cwd'> | undefined,
  ): Promise<IssueId | null> {
    if (!s) return null
    if (s.issueId) return s.issueId
    try {
      const issueId = await this.deps.issues.reports.issueForCwd(s.cwd)
      return issueId ? asIssueId(issueId) : null
    } catch {
      return null
    }
  }

  /** {@link issueForSession} for many sessions: the bound ones answer
   *  themselves, the rest share one indexed folder read. */
  private async issuesForSessions(
    sessions: readonly Pick<SessionFacts, 'sessionId' | 'issueId' | 'cwd'>[],
  ): Promise<Map<SessionId, IssueId | null>> {
    const out = new Map<SessionId, IssueId | null>()
    const unbound = sessions.filter((session) => !session.issueId)
    let owners = new Map<string, IssueId | null>()
    try {
      if (unbound.length > 0)
        owners = await this.deps.issues.reports.issuesForCwds(unbound.map((s) => s.cwd))
    } catch {
      owners = new Map()
    }
    for (const session of sessions) {
      const issueId = session.issueId ?? owners.get(session.cwd) ?? null
      out.set(session.sessionId, issueId ? asIssueId(issueId) : null)
    }
    return out
  }

  private async senderKey(from: MessageSender): Promise<string> {
    const authority = await this.authorityOf(from)
    return senderBrakeKey(
      principalOf({
        ...from,
        attribution: authority.attribution,
        delegationRef: authority.delegationRef,
      }),
    )
  }

  private senderKeyOfRow(m: MessageRow): string {
    return senderBrakeKey(principalOfRow(m))
  }

  /** Whether `from` is the same principal that sent `original` — guards
   *  semantic-reply-as-ack [POD-835] so a requester can never satisfy its OWN
   *  requested response (only the other party's reply fulfils it). */
  private async sameSenderAs(from: MessageSender, original: MessageRow): Promise<boolean> {
    return (await this.senderKey(from)) === this.senderKeyOfRow(original)
  }

  /** Whether `from` is the party the `original` was addressed to — the ONLY
   *  principal whose reply fulfils a requested response. A
   *  session-addressed original is answered by that session (or whichever session
   *  it was actually pushed to, `delivered_to` — covers a resumed/spawned target);
   *  an issue-addressed one by any member of that issue (or the delivered session);
   *  an operator-addressed one by the operator. Excludes system/steward and any
   *  third party, so the settle-nag can never stamp its own target's request. */
  private isRecipientOf(from: MessageSender, original: MessageRow): boolean {
    if (original.toKind === 'operator') return from.kind === 'operator'
    if (from.kind !== 'agent') return false
    if (original.toKind === 'session') {
      return (
        from.sessionId !== undefined &&
        (from.sessionId === original.toId || from.sessionId === original.deliveredTo)
      )
    }
    // issue-addressed: a member of the issue, or the session it was delivered to.
    return (
      (from.issueId !== undefined && from.issueId === original.toId) ||
      (from.sessionId !== undefined &&
        original.deliveredTo !== null &&
        from.sessionId === original.deliveredTo)
    )
  }

  private nowMs(): number {
    return Date.parse(this.deps.now())
  }

  /** Brake 2 for DIRECT agent spawns (`podium agent spawn`) — the gate shares
   *  the same per-issue daily budget as the spawn-on-wake seam. Delegated: the
   *  budget lives with the brake that enforces it, but the seam is on this
   *  service because that is what the gate holds. */
  async takeSpawnBudget(issueId: IssueId | null): Promise<{ ok: boolean; count: number }> {
    return await this.brakes.takeSpawnBudget(issueId)
  }

  /** The cooldown key of a stored row — MUST mirror claimWake/send: session
   *  targets resolve to their issue. Derived HERE, never inside the brake: this
   *  service owns the session→issue resolution, and a key written by one
   *  derivation and checked by another silently disables the brake. */
  private async wakeKeyOfRow(m: MessageRow): Promise<string> {
    // By-id, not a full pass [POD-1653]: this runs per stored row on the sweep.
    const target =
      m.toKind === 'session' && m.toId
        ? await this.deps.sessions.sessionById(asSessionId(m.toId))
        : undefined
    const issueKey = m.toKind === 'issue' ? m.toId : await this.issueForSession(target)
    return `${this.senderKeyOfRow(m)}|${issueKey ?? m.toId ?? ''}`
  }

  private async claimWake(
    message: MessageRow,
    target: SessionMeta | undefined,
    cooldowns?: Map<string, number>,
  ): Promise<boolean> {
    if (exemptFromWakeCooldown(principalOfRow(message))) return true
    const issueKey = message.toKind === 'issue' ? message.toId : await this.issueForSession(target)
    return await this.brakes.claimWake(
      `${this.senderKeyOfRow(message)}|${issueKey ?? message.toId ?? ''}`,
      cooldowns,
    )
  }

  /** stored → dispatched: record the hand-off toward `sessionId` without
   *  claiming the agent saw it [POD-834]. The receipt, the daemon's settlement,
   *  the transcript echo or an inbox read makes the honest claim later; nothing
   *  pushes a dispatched row again. */
  /** → dispatched toward `sessionId`; false when the row did not move (it already was, or ended). */
  private async markDispatched(
    writer: MessageWriter,
    message: MessageRow,
    sessionId: SessionId,
  ): Promise<boolean> {
    const at = this.deps.now()
    const outcome = await commitMessages(writer, async (scope) => {
      const outcome = await this.deps.messages.markDispatched(scope, message.id, sessionId, at)
      // Only a new hand-off starts a message-triggered turn; a repeat cannot
      // restore a finished turn's hop. The row and status commit together.
      if (moved(outcome)) await this.deps.messages.setTurnHop(sessionId, message.hop, at)
      return outcome
    })
    if (moved(outcome)) {
      await this.emitTransition(
        { ...message, deliveryStatus: 'dispatched', deliveredTo: sessionId, injectedAt: at },
        'message.injected',
      )
    }
    return moved(outcome)
  }

  /** → typed: the bytes crossed into `sessionId`'s CLI (POD-1242). */
  private async markTyped(
    writer: MessageWriter,
    message: MessageRow,
    sessionId: SessionId,
  ): Promise<void> {
    const at = this.deps.now()
    const outcome = await commitMessages(writer, async (scope) => {
      const outcome = await this.deps.messages.markTyped(scope, message.id, sessionId, at)
      if (moved(outcome)) await this.deps.messages.setTurnHop(sessionId, message.hop, at)
      return outcome
    })
    if (moved(outcome)) {
      await this.emitTransition(
        {
          ...message,
          deliveryStatus: 'typed',
          deliveredTo: sessionId,
          injectedAt: message.injectedAt ?? at,
        },
        'message.typed',
      )
    }
  }

  /** → unknown: handed to `sessionId`, and nobody can say any more whether it
   *  arrived (POD-4775). The honest end of a timeout or an unproven write — the
   *  sender is told nothing has failed, because nothing has. */
  private async markUnknown(
    writer: MessageWriter,
    message: MessageRow,
    sessionId: SessionId,
    reason: string,
  ): Promise<void> {
    const outcome = await commitMessages(
      writer,
      async (scope) => await this.deps.messages.markUnknown(scope, message.id, sessionId),
    )
    if (moved(outcome)) {
      await this.emitTransition(
        { ...message, deliveryStatus: 'unknown', deliveredTo: sessionId },
        'message.unknown',
        { reason, deliveryConfirmed: false },
      )
    }
  }

  /**
   * THE QUEUE'S ANSWER, WRITTEN INTO THE LEDGER (POD-1761 W4, POD-4795).
   *
   * Every agent push is one durable row, so the receipt a push hears is the
   * queue's own, given synchronously from inside `receiptSend`: `queued`, or a
   * refusal that kept the row out. It records `message.receipt` beside the
   * row's own transitions and moves nothing — the caller still recording the
   * push owns the row it answers, and what happens at the agent arrives later
   * as the daemon's delivery outcome by id (`onQueuedInputApplied`,
   * `onQueuedInputUnknown`, the drain's rejection). Nothing here resends.
   *
   * ONE REFUSAL ENDS THE ROW [POD-2574]: `unsupported` for a send with files is
   * a CAPABILITY rather than a moment — a shell has no way to take files — so a
   * sweep retrying it would be refused again, for the same reason, forever.
   * WHO GETS TOLD DEPENDS ON WHO CAN HEAR THE SYNCHRONOUS ANSWER. An OPERATOR
   * send is a human at the composer: the refusal is the `ok: false` their own
   * call returns and the chat renders it, so a steward notice on top would be
   * the same refusal twice. An AGENT mailing another session has no such
   * surface, so without the notice it is told nothing at all. The cause is
   * stamped so the row does not read as a vanished target.
   */
  private async reconcileReceipt(
    writer: MessageWriter,
    messageId: string,
    sessionId: SessionId,
    receipt: TurnReceipt,
  ): Promise<void> {
    const message = await this.deps.messages.getMessage(messageId)
    if (!message) return
    const record = spanOpen() ? this.appendTransition.bind(this) : this.emitTransition.bind(this)
    await record({ ...message, deliveredTo: sessionId }, 'message.receipt', {
      outcome: receipt.outcome,
      ...('deliveredAs' in receipt ? { deliveredAs: receipt.deliveredAs } : {}),
      ...(receipt.outcome === 'queued' ? { position: receipt.position } : {}),
      ...(receipt.outcome === 'refused'
        ? {
            refusedFor: receipt.refusal.reason,
            ...(receipt.refusal.detail ? { refusalDetail: receipt.refusal.detail } : {}),
          }
        : {}),
    })
    if (
      receipt.outcome === 'refused' &&
      receipt.refusal.reason === 'unsupported' &&
      message.attachments?.length
    ) {
      const detail = receipt.refusal.detail ?? 'file attachments are unsupported'
      await this.deadLetter(writer, message, detail, {
        cause: 'delivery-failed',
        notifySender: message.fromKind !== 'operator',
        failure: { kind: 'never-typed', cause: 'delivery-failed', detail },
      })
    }
  }

  /** → confirmed: the PUSH is confirmed [POD-834]. `via` records HOW it was
   *  confirmed so the ledger can tell an echo-confirmed row from one confirmed at a
   *  turn boundary / on injection / by an ack — invaluable when debugging delivery
   *  [POD-853]: 'echo' (transcript), 'boundary' (turn ended), 'injection' (unwrapped
   *  or best-effort — the push IS the confirmation), 'ack' (an ack proves the
   *  original was received). */
  private async markDelivered(
    writer: MessageWriter,
    message: MessageRow,
    sessionId: SessionId,
    via: 'echo' | 'boundary' | 'injection' | 'ack',
  ): Promise<void> {
    const at = this.deps.now()
    const outcome = await commitMessages(writer, async (scope) => {
      const outcome = await this.deps.messages.markDelivered(scope, message.id, sessionId, at)
      if (moved(outcome)) await this.deps.messages.setTurnHop(sessionId, message.hop, at)
      return outcome
    })
    if (moved(outcome)) {
      // THE MIRRORS MOVE WITH THE COMMIT [POD-3259, spec §6 rule 12]: process-owned
      // state describing a durable transition sits AFTER the write that makes the
      // transition true, in the same turn it resolves in.
      //
      // Delivery consumes the legacy issue_messages mirror row too, or
      // mailPending's legacy fallback keeps the stop-hook nagging ("You have
      // mail") until the agent runs `podium issue mail inbox`.
      if (message.toKind === 'issue' && message.toId) {
        // After the commit, for the reason the mirror insert above states.
        const readIssueId = asIssueId(message.toId)
        afterCommit(async () => {
          try {
            // AWAITED [POD-3820]: the mirror is a store write and the dep now
            // says so. A synchronous try/catch around a dropped promise caught
            // nothing that mattered.
            await this.deps.mirrorMarkIssueMailRead?.(readIssueId, [message.id], sessionId)
          } catch (err) {
            log.warn('a read message stays unread in its issue mailbox', {
              messageId: message.id,
              err,
            })
          }
        }, 'legacy-mail-mirror-read')
      }
      await this.emitTransition(
        { ...message, deliveryStatus: 'confirmed', deliveredAt: at, deliveredTo: sessionId },
        'message.delivered',
        { confirmedVia: via },
      )
    }
  }

  /** Self-delivery suppression (§09-H, POD-836): a message whose only resolved
   *  recipient is its own sender is consumed straight to the ledger —
   *  delivered-to-nobody, legacy mirror marked read — so it never re-surfaces
   *  via the sweep or the stop-hook, while the row stays visible in inbox
   *  history. "The sender already knows it sent it." Reports `delivered` to the
   *  sender [POD-834]: it is recorded, not dropped — there is no one else to reach. */
  private async suppressSelf(writer: MessageWriter, message: MessageRow): Promise<DeliveryOutcome> {
    const at = this.deps.now()
    const outcome = await commitMessages(
      writer,
      async (scope) => await this.deps.messages.markDelivered(scope, message.id, null, at),
    )
    if (moved(outcome)) {
      if (message.toKind === 'issue' && message.toId) {
        // After the commit, for the reason the mirror insert above states.
        const readIssueId = asIssueId(message.toId)
        afterCommit(async () => {
          try {
            // AWAITED, for the reason the delivery path above states.
            await this.deps.mirrorMarkIssueMailRead?.(readIssueId, [message.id], null)
          } catch (err) {
            log.warn('a read message stays unread in its issue mailbox', {
              messageId: message.id,
              err,
            })
          }
        }, 'legacy-mail-mirror-read')
      }
      await this.emitTransition(
        { ...message, deliveryStatus: 'confirmed', deliveredAt: at, deliveredTo: null },
        'message.self_suppressed',
      )
    }
    return { ok: true, queued: false, disposition: 'delivered' }
  }

  /**
   * Transcript-echo confirmation [POD-834 §04d]: the daemon tails each session's
   * transcript and streams new turns up as `transcript.delta`. A message the
   * substrate typed into a PTY reappears as a user turn carrying its server-
   * rendered `[podium message <id> …]` frame — seeing that id echoed back is
   * proof the agent has it in context, so the row moves to confirmed.
   * Best-effort and idempotent: a late/duplicate echo finds it already there.
   */
  async onTranscriptDelta(
    sessionId: SessionId,
    items: { id?: string; role?: string; text?: string }[],
  ): Promise<void> {
    // Only a user turn echoes a pasted prompt; assistant/tool text quoting the
    // id must never self-confirm a message the agent merely referenced.
    const echoes = items.flatMap((item) => {
      if (item.role !== 'user' || !item.text) return []
      const id = echoedFrameId(item.text)
      return id ? [{ item, id }] : []
    })
    if (echoes.length === 0) return
    const writer = this.deps.writers.daemon
    // Every echoed row in one read, not one read per item [POD-6149]. A row this
    // loop confirms is dropped from the map, so a later echo of the same id reads
    // it again and sees the confirmation, exactly as the per-item read did.
    const rows = new Map<string, MessageRow | null>(echoes.map((echo) => [echo.id, null]))
    for (const row of await this.deps.messages.getMessages([...rows.keys()])) rows.set(row.id, row)
    for (const { item, id } of echoes) {
      const row = rows.has(id) ? rows.get(id) : await this.deps.messages.getMessage(id)
      // `unknown` included: the echo is exactly the proof it was waiting for.
      if (!row) continue
      // Confirm ONLY a push WE made to THIS session. A row we never handed on
      // (still stored — e.g. a HELD issue message with no live session, or
      // one waiting for a boundary) has deliveredTo null; some OTHER session's
      // transcript merely quoting its id (an operator pasting it into a
      // different agent) must NOT flip it delivered-to-the-wrong-place and
      // silently strand the real target — the exact silent-drop class this
      // branch kills [POD-834 review]. A hand-off always sets deliveredTo, so
      // requiring the push target to match closes the loophole.
      if (row.deliveredTo !== sessionId) continue
      if (row.deliveryStatus === 'failed') {
        await this.reportFailedHistoryMatch(row, sessionId, {
          kind: 'wrapped-frame',
          frameId: id,
          ...(item.id ? { transcriptItem: { id: item.id } } : {}),
        })
        continue
      }
      if (!isMessageHandedOn(row.deliveryStatus)) continue
      rows.delete(id)
      await this.markDelivered(writer, row, sessionId, 'echo')
    }
  }

  /** Exact protocol-driver history proof, after the inbox has settled the row.
   * An ack or a text/order match never calls this port. Failed stays final. */
  async onQueuedInputIdMatched(
    messageId: string,
    sessionId: SessionId,
    proof: { transcriptItem: TranscriptItemRef; harnessRef: HarnessRef },
  ): Promise<void> {
    const row = await this.deps.messages.getMessage(messageId)
    if (row?.deliveryStatus !== 'failed' || row.deliveredTo !== sessionId) return
    await this.reportFailedHistoryMatch(row, sessionId, { kind: 'driver-id', ...proof })
  }

  private async reportFailedHistoryMatch(
    row: MessageRow,
    sessionId: SessionId,
    evidence: DeliveryContradictionEvidence,
  ): Promise<void> {
    const session = await this.deps.sessions.sessionById(sessionId)
    const program = session?.agentKind ?? 'unknown'
    await this.reportDeliveryContradiction({
      messageId: row.id,
      sessionId,
      program,
      programVersion: (await this.deps.programVersion?.(sessionId, program)) ?? null,
      failedCause: row.deliveryDeferredReason ?? null,
      evidence,
    })
  }

  /** Local diagnostic ledger, separate from opt-in outbound telemetry. The
   * diagnostic is a log field of its own: custom Error fields are discarded. */
  async reportDeliveryContradiction(diagnostic: DeliveryContradiction): Promise<void> {
    try {
      const recorded = await this.deps.events.appendEventOnce({
        ts: this.deps.now(),
        kind: 'message.delivery_contradiction',
        subject: diagnostic.messageId,
        payload: diagnostic,
      })
      if (recorded !== undefined) {
        afterCommit(
          () => log.warn('message delivery contradiction', { diagnostic }),
          'delivery-contradiction-warning',
        )
      }
    } catch (error) {
      afterCommit(
        () =>
          log.warn('message delivery contradiction recording failed', {
            diagnostic,
            err: error,
          }),
        'delivery-contradiction-recording-failed',
      )
    }
  }

  /** Dead-letter a message that cannot be delivered [POD-834 §05]: mark it
   *  terminal, ledger the transition, and — for a row discovered undeliverable
   *  LATER (sweep, apply, a daemon report), when the sender isn't watching a
   *  synchronous return — tell the sender once. A send-time dead-letter skips
   *  the notice (the sender gets the outcome inline). Returns the `dead_letter`
   *  disposition for the delivery path.
   *
   *  THE NOTICE IS WRITTEN WITH THE MOVE (POD-4778): built first from reads
   *  only, then stored in the same transaction as the move to `failed`, and
   *  only if this call made it. A crash cannot lose it and a repeat cannot
   *  double it; the delivery path takes it from there.
   *
   *  A HANDED-ON ROW IS NOT A VANISHED TARGET [POD-4704]. A row the server
   *  handed on but never saw confirmed (dispatched or further, not stored)
   *  that dies here — e.g. a message cut off mid-turn — must not fall through
   *  to the "target gone" line: the session is alive and what failed is the
   *  delivery. With no explicit cause it therefore stamps `delivery-failed`,
   *  the same arm the refusal paths use for a send the driver never honoured.
   *  Rows never pushed keep the old behaviour: no cause, and downstream readers
   *  correctly read a vanished target. */
  private async deadLetter(
    writer: MessageWriter,
    message: MessageRow,
    reason: string,
    opts: { notifySender?: boolean; cause?: MessageFailedCause; failure: SendFailure },
  ): Promise<DeliveryOutcome> {
    const at = this.deps.now()
    const cause =
      opts.cause ?? (message.deliveryStatus !== 'stored' ? 'delivery-failed' : undefined)
    const notice = opts.notifySender ? await this.failureNotice(message, opts.failure) : null
    const outcome = await commitMessages(
      writer,
      async (scope) =>
        await this.deps.messages.markDeadLetter(scope, message.id, at, cause, notice),
    )
    if (moved(outcome)) {
      await this.emitTransition(
        {
          ...message,
          deliveryStatus: 'failed',
          deadLetteredAt: at,
          ...(cause ? { deliveryDeferredAt: at, deliveryDeferredReason: cause } : {}),
        },
        'message.dead_letter',
        // The event names WHY [POD-3226]. The row records only when; without
        // this, most dead-letter events on a live instance said nothing about
        // the cause.
        { reason },
      )
      await this.noticeStored(writer, notice)
    }
    return { ok: false, reason: `dead-lettered: ${reason}`, disposition: 'dead_letter' }
  }

  /**
   * THE NOTICE A SENDER GETS WHEN ITS MESSAGE ENDED UNDELIVERED (POD-4778), or
   * null when there is nobody to tell: a system/steward sender (no one to tell,
   * and it would loop), a person's words a job delivered (the job records its
   * own outcome — an automation's run, POD-4846), or the task a person started
   * a session with (the inbox's prompt-failed attention reports it, POD-4846).
   * Routed back like a reply — the sending session if it
   * still exists, else its issue, else the operator for a person's own
   * message. Reads only; the caller stores it with the failure.
   */
  private async failureNotice(
    message: MessageRow,
    failure: SendFailure,
    opts: { ownersPrompt?: boolean } = {},
  ): Promise<MessageRow | null> {
    if (
      message.fromKind === 'system' ||
      deliveredByAJob(message) ||
      (isOwnersSpawnPrompt(message) && !opts.ownersPrompt)
    ) {
      return null
    }
    const to = await this.replyTarget(message)
    const { outcome, reason, action } = await this.failureWords(message, failure)
    const from: MessageSender = { kind: 'system', name: 'steward' }
    const authority = await this.authorityOf(from)
    const id = failureNoticeId(message.id)
    return {
      id,
      threadId: asThreadId(id),
      inReplyTo: null,
      fromKind: 'system',
      fromSession: null,
      fromName: 'steward',
      fromIssue: null,
      attribution: authority.attribution,
      delegationRef: authority.delegationRef,
      toKind: to.kind,
      toId: to.kind === 'operator' ? null : (to.id ?? null),
      kind: 'notification',
      urgency: 'next-turn',
      lifecycle: 'wait',
      body: `Your message ${message.id} to ${await this.targetLabel(message)} ${outcome ?? 'was not delivered'}: ${reason}. ${action}`,
      expiresAt: null,
      createdAt: this.deps.now(),
      deliveryStatus: 'stored',
      deliveredAt: null,
      deliveredTo: null,
      ackedBy: null,
      hop: 0,
      clampedFrom: null,
      remindedAt: null,
      factKey: null,
      factTarget: null,
      expectsResponse: false,
    }
  }

  /**
   * THE REASON AND THE ONE NEXT STEP, per failure (POD-4778 §2). A notice an
   * agent cannot act on is noise, so each names what is still worth doing:
   * reach whoever works the target's issue now, send it again (safe only when
   * it was never typed), or stop waiting for a reply. `outcome` replaces "was
   * not delivered" where that would claim more than is known.
   */
  private async failureWords(message: MessageRow, failure: SendFailure): Promise<FailureWords> {
    const words = await (async (): Promise<FailureWords> => {
      switch (failure.kind) {
        case 'session-gone': {
          const action = failure.issueEnded
            ? NOBODY_HOLDS_IT
            : await this.reachIssueInstead(message)
          const session =
            message.toKind === 'issue' ? 'the session it was handed to' : 'that session'
          // Waited past the queued-row horizon for a session that is not running (POD-9031).
          if (failure.mayHaveArrived)
            return {
              outcome: 'may not have been delivered',
              reason: `${session} ${failure.expired ? 'stopped' : 'ended'} before anything confirmed it arrived; whether it did cannot be known now`,
              action,
            }
          return {
            reason: failure.expired
              ? `${session} stopped and did not take it in time`
              : `${session} has ended`,
            action,
          }
        }
        case 'issue-ended': {
          const issue = message.toId
            ? await this.deps.issues.reports.getMeta(message.toId)
            : undefined
          const ref = issue ? await this.deps.issues.reports.niceRef(issue) : 'that issue'
          return {
            reason: failure.deleted ? `${ref} was deleted` : `${ref} is finished`,
            action: 'Do not wait for a reply.',
          }
        }
        case 'not-allowed':
          return {
            reason: `you are no longer allowed to reach it${failure.detail ? ` (${failure.detail})` : ''}`,
            action: 'Do not resend; do not wait for a reply.',
          }
        case 'not-in-conversation':
          return notInConversationWords(failure.cause)
        case 'never-typed':
          switch (failure.cause) {
            case 'not-accepting-input':
              return {
                reason:
                  'the agent was not taking input (it stopped on an error, or its prompt never became ready); it was never typed, and its owner has been told',
                action: 'Sending it again later is safe; nothing is waiting in its queue.',
              }
            case 'never-live':
              return {
                reason:
                  'the target is waiting on a person and was not accepting input; it was never typed, and its owner has been told',
                action: 'Sending it again later is safe; nothing is waiting in its queue.',
              }
            case 'teardown':
              return {
                reason: 'the session was stopped before it was typed; it never saw it',
                action: await this.reachIssueInstead(message),
              }
            case 'delivery-failed':
              return failure.detail
                ? {
                    reason: `${failure.detail}; it was never typed`,
                    action: 'Sending it again without what was refused is safe.',
                  }
                : {
                    reason: "the target's machine could not hand it over; it was never typed",
                    action: 'Sending it again is safe.',
                  }
          }
      }
    })()
    // A spawn prompt that never arrived leaves a child with nothing to do: the
    // one step that helps is giving it the task, or stopping it. Not when the
    // child itself is gone: there is nothing left to give the task to.
    if (
      failure.kind !== 'session-gone' &&
      message.toKind === 'session' &&
      message.toId &&
      message.id === spawnPromptMessageId(asSessionId(message.toId))
    ) {
      return {
        reason: `${words.reason}; the child session ${message.toId} has no task`,
        action: `Send the task with \`podium session send ${message.toId}\` or stop it.`,
      }
    }
    return words
  }

  /** Who a message was addressed to, as its sender would name it. */
  private async targetLabel(message: MessageRow): Promise<string> {
    if (message.toKind === 'issue') {
      const issue = message.toId ? await this.deps.issues.reports.getMeta(message.toId) : undefined
      return issue ? await this.deps.issues.reports.niceRef(issue) : `issue ${message.toId}`
    }
    if (message.toKind === 'session') return `session ${message.toId}`
    return 'the operator'
  }

  /** The next step when the target session is gone: its issue, if still open,
   *  reaches whoever works it now. Otherwise nobody holds that conversation. */
  private async reachIssueInstead(message: MessageRow): Promise<string> {
    const issueId =
      message.toKind === 'issue'
        ? message.toId
        : await this.issueForSession(
            message.toId
              ? await this.deps.sessions.sessionById(asSessionId(message.toId))
              : undefined,
          )
    const issue = issueId ? await this.deps.issues.reports.get(issueId) : undefined
    // A deleted issue's row still reads (POD-4817); nobody works it.
    if (issue && !issue.archived && !issue.deletedAt && !isIssueClosed(issue)) {
      const ref = await this.deps.issues.reports.niceRef(issue)
      return `Send to ${ref} (\`podium issue mail send ${ref} …\`) to reach whoever works it now.`
    }
    return NOBODY_HOLDS_IT
  }

  /** A notice just stored with a failure: ledgered like any send, mirrored into
   *  the issue mailbox when addressed to one, and delivered now, as a send
   *  would be. The failure is already committed, so a delivery attempt that
   *  throws only leaves the notice to the delivery path — a restart, too, loses
   *  nothing: the startup walk finds the stored row. */
  private async noticeStored(
    writer: MessageWriter,
    notice: MessageRow | null,
    opts: { queuedEventStored?: boolean } = {},
  ): Promise<void> {
    if (!notice) return
    if (!opts.queuedEventStored) await this.emitTransition(notice, 'message.queued')
    await this.mirrorToIssueMailbox(notice, { kind: 'system', name: 'steward' })
    try {
      await this.attemptDelivery(writer, notice)
    } catch (error) {
      // Its insert scheduled its target's delivery job (POD-7917): that job tries it again.
      log.warn('failure notice left for the delivery path', { err: error, messageId: notice.id })
    }
  }

  /**
   * The ceiling object this service's apply-time port was built from, or
   * `undefined` when no port is wired (the single-user default).
   *
   * Exists so `MessageGate` can REFUSE AT BOOT to be composed against a
   * different ceiling than the one delivery enforces — POD-728 asked for that
   * pairing and could only document it. Reading the tag rather than comparing
   * behaviour is deliberate: two ceilings that happen to agree today are still
   * two ceilings, and identity is the property the invariant is about.
   */
  get appliedPolicy(): 'dynamic' | 'static' | undefined {
    const port = this.deps.authorizeAtApply as { dynamic?: boolean; ceiling?: unknown } | undefined
    if (!port) return undefined
    return port.dynamic === true ? 'dynamic' : 'static'
  }

  get appliedCeiling(): unknown {
    return (this.deps.authorizeAtApply as { ceiling?: unknown } | undefined)?.ceiling
  }

  /**
   * Whether the wake-path machine-use port is wired (POD-1193).
   *
   * Absent = allow is the deliberate single-user default — the same shape as
   * `authorizeAtApply`. A multi-user composition that FORGETS the port is
   * indistinguishable from that default at the decision site (`if (!port)
   * return null`), so multi-user construction MUST assert this is true. The
   * property is identity of the wiring, not behaviour of a denial: a tree that
   * never exercises a refuse still has to fail when the port is dropped.
   */
  get placementAtWakeWired(): boolean {
    return this.deps.placementAtWake !== undefined
  }

  /** {@link MessageDeliveryDeps.authorizeAtApply}, with the absent-port default
   *  stated once. Never memoized: D8 re-authorizes on EVERY apply, and a cached
   *  answer is the capability snapshot D16 refuses, one layer down. */
  private async applyAuth(
    message: MessageRow,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const port = this.deps.authorizeAtApply
    if (!port) return { ok: true }
    return await port(message)
  }

  /**
   * POD-1193: refuse a wake that would start a process on a machine the sender
   * may not use. `null` = proceed; a DeliveryOutcome = stop (dead-lettered).
   *
   * Missing machineId and a missing port both mean "no gate to consult" — the
   * same fail-open the single-user default uses for authorizeAtApply, and the
   * same `if (machineId)` shape spawnAgent's M5 check already uses. A principal
   * that cannot be re-resolved is a denial (the port returns non-allowed).
   *
   * Only unauthorized refuses, with one reason ({@link WAKE_PLACEMENT_DENIED_REASON}): the
   * mail contracts' D20.2 half; spawnAgent's distinguishable refusals live only on its handler
   * path. An unreachable machine no longer refuses: the wake waits for it (POD-7680).
   *
   * ABSENT vs DELIBERATELY-ABSENT: the decision site cannot tell them apart —
   * both are `if (!port) return null`. Multi-user construction therefore asserts
   * {@link placementAtWakeWired} rather than relying on a denial to fire.
   */
  private async refuseWakeUnlessUsable(
    writer: MessageWriter,
    message: MessageRow,
    machineId: MachineId | undefined,
    notifySender: boolean,
  ): Promise<DeliveryOutcome | null> {
    if (!machineId) return null
    const port = this.deps.placementAtWake
    if (!port) return null
    const decision = await port(message, machineId)
    // AN OFFLINE MACHINE IS NO REFUSAL (POD-7680): the wake is saved as a `session.run`
    // command, which waits for the machine to connect, and the row waits with it.
    if (decision === 'allowed' || decision === 'unreachable') return null
    return await this.deadLetter(writer, message, WAKE_PLACEMENT_DENIED_REASON, {
      notifySender,
      failure: notAllowed(WAKE_PLACEMENT_DENIED_REASON),
    })
  }

  /**
   * Re-authorize a durable inbox row immediately before its daemon apply.
   * Neither this method nor the inbox/gateway caches a capability or decision.
   */
  async authorizeQueuedInput(
    messageId: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const message = await this.deps.messages.getMessage(messageId)
    if (!message) return { ok: false, reason: 'session no longer exists' }
    return await this.applyAuth(message)
  }

  /**
   * The session inbox refused or failed a queued row (POD-4778): its apply-time
   * re-authorization refused it (no `cause`: the sender may no longer reach
   * it), or the daemon said it was never typed (`cause`). The row fails and
   * its sender is told once, in the same write.
   */
  async rejectQueuedInput(
    messageId: string,
    reason: string,
    cause?: MessageFailedCause,
  ): Promise<void> {
    const message = await this.deps.messages.getMessage(messageId)
    if (!message || !isMessagePending(message.deliveryStatus)) return
    await this.deadLetter(this.deps.writers.daemon, message, reason, {
      notifySender: true,
      ...(cause ? { cause } : {}),
      failure: !cause
        ? notAllowed(reason)
        : isNotInConversationCause(cause)
          ? { kind: 'not-in-conversation', cause }
          : { kind: 'never-typed', cause },
    })
  }

  /**
   * A LATE "NO" (POD-4887; POD-4819 §4, §6.1). The daemon reported the
   * message unconfirmed, the server recorded it `unknown` and dropped its
   * row, and the agent program's own evidence has now proved it is not in the
   * conversation — the process exited and its history lacks it, say. `unknown`
   * may still go `failed`; this moves only a message handed on to this
   * session and still open, and tells its sender once, like any failure.
   */
  async onQueuedInputDisprovenLate(
    messageId: string,
    sessionId: SessionId,
    reason: string,
    cause: NotInConversationCause,
  ): Promise<void> {
    const message = await this.deps.messages.getMessage(messageId)
    if (!message || !isMessageHandedOn(message.deliveryStatus) || message.deliveredTo !== sessionId)
      return
    if (this.render.isPointer(message)) return
    await this.deadLetter(this.deps.writers.daemon, message, reason, {
      notifySender: true,
      cause,
      failure: { kind: 'not-in-conversation', cause },
    })
  }

  private async authorityOf(
    from: MessageSender,
    stored: 'live' | 'legacy-row' = 'live',
  ): Promise<{
    attribution: Attribution
    delegationRef: string | null
  }> {
    if (from.attribution) {
      return { attribution: from.attribution, delegationRef: from.delegationRef ?? null }
    }
    // No attribution: never "the first admin" for a live send (POD-6285). Only a
    // stored legacy row is read as the person who was then the only one.
    const human = async () => {
      if (stored === 'legacy-row') return await this.deps.legacyRowOwner()
      const sole = await this.deps.soleActiveMember()
      if (!sole) {
        throw new MailRefusal(
          'invalid',
          `a ${from.kind} message sender carries no attribution, and this instance has more than one member`,
        )
      }
      return sole
    }
    switch (from.kind) {
      case 'operator': {
        const owner = await human()
        return {
          attribution: {
            actor: actorUser(owner),
            onBehalfOf: owner,
          },
          delegationRef: null,
        }
      }
      case 'agent': {
        const actorId = from.sessionId ?? ('unbound-agent' as SessionId)
        return {
          attribution: {
            actor: actorAgent(asAgentIdentityId(actorId)),
            onBehalfOf: await human(),
          },
          delegationRef: from.sessionId ?? null,
        }
      }
      case 'system': {
        const job = from.name ?? 'system'
        return {
          attribution: { actor: actorSystem(job), onBehalfOf: null },
          delegationRef: null,
        }
      }
    }
  }

  private async inboxPrincipal(message: MessageRow): Promise<InboxPrincipalReference> {
    const legacySender: MessageSender =
      message.fromKind === 'operator'
        ? { kind: 'operator' }
        : message.fromKind === 'system'
          ? { kind: 'system', ...(message.fromName ? { name: message.fromName } : {}) }
          : {
              kind: 'agent',
              ...(message.fromIssue ? { issueId: message.fromIssue } : {}),
              ...(message.fromSession ? { sessionId: message.fromSession } : {}),
            }
    const attribution =
      message.attribution ?? (await this.authorityOf(legacySender, 'legacy-row')).attribution
    const actor = attribution.actor
    return {
      kind: actor.kind === 'user' ? 'user' : actor.kind === 'agent' ? 'agent' : 'system',
      attribution,
      principalRef: actor.kind === 'system' ? actor.job : actor.id,
      delegation:
        message.delegationRef && actor.kind === 'agent'
          ? asDelegationRef(message.delegationRef)
          : null,
    }
  }

  private async legacyAuthor(from: MessageSender): Promise<string> {
    switch (from.kind) {
      case 'operator':
        return 'operator'
      case 'system':
        return from.name ?? 'system'
      case 'agent': {
        if (from.issueId) {
          const issue = await this.deps.issues.reports.getMeta(from.issueId)
          if (issue) return `issue:#${issue.seq}`
        }
        return from.sessionId ? `session:${from.sessionId}` : 'agent'
      }
    }
  }

  /** Claim and alarm commit together; only the winner notifies after the commit. */
  private async needsAttention(message: MessageRow, reason: string): Promise<void> {
    const won = await this.deps.transact(async () => {
      const claimed = await this.notificationArbiter.claim(
        `message.attention:${message.id}`,
        reason.slice(0, 200),
        {
          source: 'message.needs_attention',
          ttlMs: ATTENTION_CLAIM_TTL_MS,
          ...(message.toKind === 'issue' && message.toId
            ? { issueId: asIssueId(message.toId) }
            : {}),
        },
      )
      if (!claimed) return false
      // Unlike the other transitions, a failed alarm must roll its claim back.
      await this.appendTransition(message, 'message.needs_attention')
      return true
    })
    if (!won) return
    // The audit row is saved with its cause above. The operator notification
    // is an external effect and must wait for the commit (pushes: POD-7342).
    const notice = { messageId: message.id, reason, body: message.body }
    afterCommit(async () => {
      try {
        await this.deps.notifyOperator?.(notice)
      } catch {}
    }, 'message-needs-attention-notify')
  }

  /** One podium_events row per ledger transition (steward visibility, audit). */
  private async emitTransition(
    message: MessageRow,
    kind: string,
    extra?: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.appendTransition(message, kind, extra)
    } catch (error) {
      // Audit failures must be visible without interrupting message delivery.
      log.warn('message transition recording failed', { err: error, messageId: message.id, kind })
    }
  }

  /** The saved transition; callers choose whether an error must abort their transaction. */
  private async appendTransition(
    message: MessageRow,
    kind: string,
    extra?: Record<string, unknown>,
  ): Promise<void> {
    await this.deps.events.appendEvent({
      ts: this.deps.now(),
      kind,
      subject: message.id,
      payload: {
        messageId: message.id,
        threadId: message.threadId,
        fromKind: message.fromKind,
        ...(message.fromName ? { fromName: message.fromName } : {}),
        ...(message.fromIssue ? { fromIssue: message.fromIssue } : {}),
        ...(message.fromSession ? { fromSession: message.fromSession } : {}),
        toKind: message.toKind,
        ...(message.toId ? { toId: message.toId } : {}),
        kind: message.kind,
        urgency: message.urgency,
        lifecycle: message.lifecycle,
        deliveryStatus: message.deliveryStatus,
        ...(message.hop ? { hop: message.hop } : {}),
        ...(message.clampedFrom ? { clampedFrom: message.clampedFrom } : {}),
        ...(message.deliveredTo ? { deliveredTo: message.deliveredTo } : {}),
        ...extra,
      },
    })
  }
}

/** The folder a worktree sits in, in the path's own separator; null at a root. */
function parentFolder(path: string): string | null {
  const trimmed = path.replace(/[\\/]+$/, '')
  const at = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return at > 0 ? trimmed.slice(0, at) : null
}

/** The sender focus a row keeps until its context is composed; unreadable = none. */
function focusOf(message: MessageRow): { focus?: SenderFocus } {
  if (!message.focusJson) return {}
  try {
    const parsed = senderFocus.safeParse(JSON.parse(message.focusJson))
    if (parsed.success) return { focus: parsed.data }
  } catch {}
  log.warn('message focus unreadable; composing without it', { messageId: message.id })
  return {}
}
