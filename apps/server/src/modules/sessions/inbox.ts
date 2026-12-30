import type { TerminalInputReceipt } from '@podium/protocol'
/**
 * Session inbox: attributed text/answer delivery, durable FIFO draining and
 * controller-gated browser input.
 *
 * Authorization is deliberately a PORT at the command/drain boundary. The
 * daemon gateway below is transport only and never receives or caches a
 * capability. Durable rows carry a delegation REFERENCE plus attribution, not a
 * capability snapshot; {@link InboxAuthorizationPort.authorizeAtDrain} resolves
 * that reference against the live world on every attempt (ADR 3 D8/D16).
 */

import { randomUUID } from 'node:crypto'
import { createLogger } from '@podium/logger'
import type {
  ActorRef,
  AgentKind,
  AgentRuntimeState,
  AssistantConnectionId,
  Attribution,
  Geometry,
  HarnessRef,
  MessageHeld,
  MutationId,
  SessionId,
  TranscriptItemRef,
  UserId,
} from '@podium/model'
import {
  actorAgent,
  actorSystem,
  actorUser,
  agentStateOfRecord,
  asAgentIdentityId,
  asMutationId,
  asUserId,
  isNotInConversationCause,
  type NotInConversationCause,
  sessionDoing,
} from '@podium/model'
import type { AgentObservation, ObservationInputOrigin } from '@podium/protocol'
import { asDelegationRef, type DelegationRef, MESSAGE_WAIT_TTL_MS } from '@podium/protocol'
import { sessionRunStatus } from '@podium/protocol/command-status'
import type { MessageFailedCause, RuntimeAttachmentRef } from '@podium/protocol/daemon'
import type { LedgerWriter } from '@podium/sync'
import { TRPCError } from '@trpc/server'
import type { CommandPrincipal } from '../../command-principal'
import type { ClientPrincipal } from '../../gateway/client-principal'
import type { ClientConn } from '../../gateway/client-registry'
import { driverIdIsServerFamily, type HarnessInterrupt } from '../../harness-manifest'
import { spawnPromptMessageId } from '../../message-ids'
import type { Session, SessionDurableState } from './session'
import type { ViewportRequest } from './terminal'

/** A session write's writer (the same shape as `SessionWriter`), named here
 *  without importing the lifecycle's types (POD-6602). */
type SessionWriter = Pick<LedgerWriter, 'commit'>

const log = createLogger('server:session-inbox')

/** Stable queue key for the prompt supplied in the session creation request. */
const INITIAL_PROMPT_QUEUE_ID_PREFIX = 'session-initial-prompt:'

/** One daemon settlement of a durable row, as the runtime-event gate admits it.
 *  `cause` is read only for the values this server knows (POD-4775).
 *  `accepted` is not a settlement (POD-4886): the program took the row and has
 *  not recorded it yet; `held` says how it holds it. */
export interface DeliveryOutcomeEvent {
  rowId: string
  outcome: 'accepted' | 'delivered' | 'failed' | 'dropped'
  /** On `accepted`: `memory` or `durable`; any other value reads as `memory`,
   *  the kind a timer may still end. */
  held?: string
  reason?: string
  cause?: string
  /** On `delivered`: the entry in the agent's history the row became, when
   *  the daemon identified it — with the confirmation, or in a later
   *  `delivered` for the same id (POD-4774). */
  transcriptItem?: TranscriptItemRef
  /** On any outcome: the agent program's own ids for the row, every one known
   *  by then (POD-4841). A later outcome for the same id may carry more. */
  harnessRef?: HarnessRef
}

const EXACT_HISTORY_IDS: ReadonlySet<string> = new Set([
  'claude-uuid',
  'codex-client-message',
  'grok-prompt',
  'opencode-message',
  'opencode-part',
])

/**
 * Stable authorization identity stored with a queued input.
 *
 * `delegation` is the existing actor-session seam expressed as the canonical
 * opaque reference. POD-323 replaces that transitional value with the
 * SessionBinding delegation reference without changing this module or its row.
 */
export interface InboxPrincipalReference {
  readonly kind: 'user' | 'agent' | 'system'
  readonly attribution: Attribution
  readonly principalRef: string
  readonly delegation: DelegationRef | null
  /**
   * The assistant connection this act was made through (POD-9278). It adds no authority: what
   * the act stores names it, and the delivery checks the connection again.
   */
  readonly viaConnection?: AssistantConnectionId
}

export const inboxPrincipalFromCommand = (principal: CommandPrincipal): InboxPrincipalReference => {
  switch (principal.kind) {
    case 'user':
      return {
        kind: 'user',
        attribution: { actor: actorUser(principal.user), onBehalfOf: principal.user },
        principalRef: principal.user,
        delegation: null,
        ...(principal.via ? { viaConnection: principal.via } : {}),
      }
    case 'agent':
      return {
        kind: 'agent',
        attribution: {
          actor: actorAgent(asAgentIdentityId(principal.agentSessionId)),
          onBehalfOf: principal.onBehalfOf,
        },
        principalRef: principal.agentSessionId,
        // Capability.actorSessionId is the existing server-minted seam. This is
        // a reference only; no role/scope/effective-rights snapshot is stored.
        delegation: asDelegationRef(principal.agentSessionId),
      }
    case 'connection':
      // Queued input is checked again when it is typed, for a person, an agent session or a
      // job. An assistant's words are its member's message, sent through that path.
      throw new Error('an assistant connection cannot queue session input directly')
    case 'system':
      return {
        kind: 'system',
        attribution: { actor: actorSystem(principal.job), onBehalfOf: null },
        principalRef: principal.job,
        delegation: null,
      }
  }
}

export const inboxPrincipalFromClient = (principal: ClientPrincipal): InboxPrincipalReference => ({
  kind: 'user',
  attribution: { actor: actorUser(principal.user), onBehalfOf: principal.user },
  principalRef: principal.user,
  delegation: null,
})

/** In-process fallback for callers that are server jobs, never a transport. */
export const SYSTEM_INBOX_PRINCIPAL: InboxPrincipalReference = {
  kind: 'system',
  attribution: { actor: actorSystem('session-inbox'), onBehalfOf: null },
  principalRef: 'session-inbox',
  delegation: null,
}

export interface QueuedInboxMessage {
  /** UNBRANDED BY DECISION: queue primary key; may be a mutation id or a generated UUID. */
  id: string
  text: string
  /** Epoch ms the row was accepted. Orders the durable FIFO; the daemon
   *  delivers rows in this order and dedupes re-forwards by row id. */
  queuedAt: number
  attempts: number
  deliveryOwner?: string | null
  /** The daemon database the row was first handed to (POD-7957); absent = not known. */
  deliveryJournal?: string | null
  inputOrigin: ObservationInputOrigin
  principal: InboxPrincipalReference
  sourceMessageId: string | null
  delivery: QueuedDelivery
  /** Staged file refs typed with the text; absent = none. */
  attachments?: readonly RuntimeAttachmentRef[]
  /** When this row's failure was reported to its sender (POD-7911), epoch ms;
   *  absent = not yet. The guard is the conditional write that sets it. */
  failureReportedAt?: number | null
  /** Why the row waits: its last delivery's creation was refused (POD-8062); absent = not. */
  deliveryWaitingReason?: string | null
}

/**
 * WHAT A RETRACT CAME TO, as the session inbox saw it (POD-4776).
 *
 *  - `cancelled`  withdrawn, never to be typed: the daemon holding the row said
 *                 so, or no daemon ever had it and the server deleted it.
 *  - `too-late`   the daemon had already started typing it, or it had already
 *                 settled; the row goes on to its own outcome.
 *  - `waiting`    the machine holds the row: a `session.retract` command asks it
 *                 (POD-8062), and only that command's end settles the row.
 *  - `not-queued` no row here carries that message.
 */
export type QueuedRetract = 'cancelled' | 'too-late' | 'waiting' | 'not-queued'

/**
 * HOW THE DAEMON TYPES A QUEUED ROW (POD-4795). `when-ready` waits for the turn
 * boundary; `interrupt` waits ahead of the other rows and cuts the running
 * turn; `steer` (POD-5855) waits ahead of the `when-ready` rows and is handed to
 * a running turn at once where the agent program queues mid-turn input itself,
 * else it waits for the boundary too. One queue, one id per row — no mode is a
 * second path around the queue.
 */
export type QueuedDelivery = 'when-ready' | 'interrupt' | 'steer'

/**
 * THE MODE A ROW TAKES WHEN ITS SENDER NAMES NONE: A PERSON'S CHAT STEERS
 * (POD-5855). Words a person typed into the chat (`controller`) are handed to
 * the agent at once — the daemon types them into a running turn wherever the
 * agent program queues mid-turn input itself, and the program fits them in,
 * exactly as if the person had typed into its own terminal. Mail, automation
 * and every other sender keep `when-ready`, the turn boundary their words were
 * written for. Readiness stays the daemon's: a program that does not queue
 * mid-turn input gets a steer at the boundary like any row.
 */
export function queuedDeliveryFor(origin: ObservationInputOrigin): QueuedDelivery {
  return origin === 'controller' ? 'steer' : 'when-ready'
}

export interface InboxQueuePort {
  enqueue(row: {
    id: string
    sessionId: SessionId
    text: string
    queuedAt: number
    inputOrigin: ObservationInputOrigin
    principal: InboxPrincipalReference
    sourceMessageId: string | null
    delivery: QueuedDelivery
    attachments?: readonly RuntimeAttachmentRef[]
  }): Promise<boolean>
  list(sessionId: SessionId): Promise<QueuedInboxMessage[]>
  /** How many rows the session's durable queue holds: one indexed count. */
  count(sessionId: SessionId): Promise<number>
  /** UNBRANDED BY DECISION: queue primary key; may be a mutation id or a generated UUID. */
  delete(id: string): Promise<void>
  /**
   * SETTLE THE ROW ONCE (POD-7911, design POD-7834 D4): delete it and get it back. Exactly one
   * caller ever gets the row, in any server process; every other gets `undefined` and must do
   * nothing. Called in the transaction that writes what the settlement writes.
   */
  claim(id: string): Promise<QueuedInboxMessage | undefined>
  /**
   * REPORTED ONCE (POD-7911, design POD-7834 D3): mark the row's failure reported. True only
   * for the caller whose mark was written; false when it was already marked or the row is gone.
   */
  markFailureReported(id: string, at: number): Promise<boolean>
  /**
   * THE AGENT TOOK NO INPUT; THE ROW GOES AGAIN (POD-9032). Its machine waited out the stuck
   * ceiling and typed nothing: the machine's custody lapses (attempts and journal stay, so the
   * next hand-over is a recovery the daemon answers as a new try), the row reads waiting with
   * {@link NOT_ACCEPTING_INPUT_WAIT} until it is typed, and the queued input retry is scheduled
   * as the safety net. One transaction. The caller then asks for the next delivery: the pace of
   * the tries is the daemon's stuck ceiling, one minute a try, so nothing spins.
   */
  waitForInput(id: string): Promise<void>
}

/** The waiting reason of a row whose agent took no input (POD-9032); see `waitForInput`. */
export const NOT_ACCEPTING_INPUT_WAIT = 'not-accepting-input'

/**
 * HOW LONG A ROW NO PERSON SENT KEEPS TRYING AN AGENT THAT TAKES NO INPUT (POD-9032): the
 * normal life of waiting mail, {@link MESSAGE_WAIT_TTL_MS}, and no attempt cap. Mail is written
 * to wait for the agent: an agent stopped on an error screen takes input again once auto-continue
 * or a person answers the error, however long that outage lasts, and a failure after one minute
 * lost every message sent to it meanwhile. The message's own expiry covers only mail not handed
 * on yet, so this bound is where a handed-on row to an agent that never comes back ends.
 */
export const NOT_ACCEPTING_INPUT_RETRY_MS = MESSAGE_WAIT_TTL_MS

/**
 * THE DELIVERY COMMANDS (POD-8062, `deliver-command.ts`): what hands a queued row to its
 * machine, and what withdraws one. Rows only; the inbox keeps nothing about them.
 */
export interface InboxDeliveriesPort {
  /**
   * Create the session's next `session.deliver` when it may have one. `rebound`: a fresh bind,
   * whose new process or daemon holds none of the rows the old one took; those go again as
   * recoveries (`lapseHeldDeliveries`).
   */
  ensure(sessionId: SessionId, opts?: { readonly rebound?: boolean }): Promise<void>
  /** Withdraw a row: deleted here (`cancelled`), or a `session.retract` asks its machine. */
  withdraw(session: Session, row: QueuedInboxMessage): Promise<'cancelled' | 'waiting'>
  /**
   * Ask the session's machine which rows it holds (POD-9031, `custody-command.ts`) when a row it
   * was given is still open: a row it lost goes again as a recovery. Rows only.
   */
  checkCustody?(sessionId: SessionId): Promise<void>
}

export type InboxEnqueueRow = Parameters<InboxQueuePort['enqueue']>[0]
export type QueuedWake = 'requested' | 'running' | { refused: string } | { failed: string }

export type InboxAuthorizationDecision = { ok: true } | { ok: false; reason: string }

/** The `failed` causes this server reads (POD-4887): none (a refusal), the
 *  ones before POD-4887, and a proven "not in the conversation". */
const failureCauseKnown = (cause: string | undefined): boolean =>
  cause === undefined ||
  cause === 'not-accepting-input' ||
  cause === 'rejected-by-agent' ||
  isNotInConversationCause(cause)

export interface InboxAuthorizationPort {
  /** Resolve live; implementations must never memoize this answer. */
  authorizeAtDrain(input: {
    sessionId: SessionId
    principal: InboxPrincipalReference
    sourceMessageId: string | null
    /** When the row was queued (epoch ms): work queued before its human's
     *  authority changed is refused, never replayed (POD-6293). */
    queuedAt?: number
  }): Promise<InboxAuthorizationDecision>
  rejected(input: {
    queueId: string
    sourceMessageId: string | null
    /**
     * Who sent the turn. Absent only when the daemon reports on a turn id
     * that names no durable queue row (a direct send, settled by ledger id):
     * there is no row to read the sender from, and production routes the
     * report by sourceMessageId alone — so no attribution is invented here.
     */
    principal?: InboxPrincipalReference
    reason: string
    /** Why, when the daemon said so: `not-accepting-input` = the agent was not
     *  taking input, so nothing was typed. Absent = no cause known. */
    cause?: MessageFailedCause
  }): Promise<void>
  /** The row was handed on and nobody can say any more whether it arrived:
   *  the forward timed out, or the daemon could not prove the text landed.
   *  The ledger records it `unknown` — never failed (POD-4775). */
  unconfirmed?(input: {
    sourceMessageId: string
    sessionId: SessionId
    reason: string
  }): Promise<void>
  /**
   * A MESSAGE IS ABOUT TO BECOME THIS SESSION'S INPUT (POD-4776). Called
   * immediately before its queue row is written, or before a shell is typed
   * into: the ledger records the hand-off FIRST and answers whether the message
   * may still be handed on. `false` = it ended meanwhile — a retract won the
   * move — so no row is written and nothing is ever typed. Absent = no ledger.
   */
  handingOn?(input: {
    sourceMessageId: string
    sessionId: SessionId
    /** The send's own writer (POD-6602): the hand-off is part of its write. */
    writer: SessionWriter
  }): Promise<boolean>
  /** The queued row has now crossed the real PTY boundary — and, where the
   *  transcript can witness it, has been seen to become a turn (POD-1100). */
  applied(input: { sourceMessageId: string; sessionId: SessionId }): Promise<void>
  /** The agent's machine proved, after reporting it could not, that a row it
   *  no longer holds landed (POD-4840): the ledger moves the message to
   *  `confirmed` only from `unknown`, for this session. */
  provenLate?(input: { messageId: string; sessionId: SessionId }): Promise<void>
  /** The agent's machine proved, after reporting it could not, that a row it
   *  no longer holds is NOT in the agent's conversation (POD-4887): the ledger
   *  moves the message to `failed` with that cause from any open status handed
   *  on to this session, and tells its sender it is safe to resend. */
  disprovenLate?(input: {
    messageId: string
    sessionId: SessionId
    reason: string
    cause: NotInConversationCause
  }): Promise<void>
  /** The agent program took the row and has not recorded it yet (POD-4886):
   *  the ledger moves the message to `accepted`, forward only, and keeps how
   *  the program holds it. */
  accepted?(input: {
    sourceMessageId: string
    sessionId: SessionId
    held: MessageHeld
  }): Promise<void>
  /** How the program holds a message, as the ledger last heard (POD-4886).
   *  Read when a row is forwarded again as a recovery: a durable hold asks the
   *  new owner to watch for it again rather than give it up. */
  held?(input: { sourceMessageId: string }): Promise<MessageHeld | undefined>
  /** The agent's machine named the entry in its history that message became
   *  (POD-4774). A stamp on the message, independent of its status. */
  named?(input: {
    messageId: string
    sessionId: SessionId
    transcriptItem: TranscriptItemRef
  }): Promise<void>
  /** A driver found this message by exact id in its history (POD-4894).
   * Independent of settlement: a failed message must still report the proof. */
  idMatched?(input: {
    messageId: string
    sessionId: SessionId
    transcriptItem: TranscriptItemRef
    harnessRef: HarnessRef
  }): Promise<void>
  /** The agent's machine reported the program's own ids for that message
   *  (POD-4841). Kept on the message, independent of its status. */
  harnessIds?(input: {
    messageId: string
    sessionId: SessionId
    harnessRef: HarnessRef
  }): Promise<void>
  /** The bytes went into the CLI; the agent has not been seen to take them yet
   *  (POD-1242). Between this and {@link applied} the message is normally the
   *  harness's. An explicit interrupt is the one signal that returns ownership
   *  to this queue so it can cancel instead of retrying. */
  injected?(input: { sourceMessageId: string; sessionId: SessionId }): Promise<void>
  /** The row was withdrawn before it was typed: the daemon holding it said so
   *  (a retract's `ok`, a `dropped` outcome), or no daemon ever had it
   *  (POD-4776). The one way a queued message becomes `cancelled`. */
  interrupted?(input: { sourceMessageId: string | null; sessionId: SessionId }): Promise<void>
  /** The daemon answered a retract: typing had already started (POD-4776). */
  typing?(input: { sourceMessageId: string; sessionId: SessionId }): Promise<void>
  /** The operator interrupted while a chat message was still held in the
   *  higher-level message ledger and had no physical inbox row yet. */
  interruptedPending?(input: { sessionId: SessionId; sourceMessageId?: string }): Promise<void>
}

export interface InboxAttentionPort {
  stateChanged(input: {
    ownerUserId: UserId
    sessionId: SessionId
    prev: AgentRuntimeState | undefined
    next: AgentRuntimeState
    observation?: AgentObservation
  }): void
  /** A queued input did not land: it failed (`unconfirmed: false`, never
   *  typed), or nobody can say whether it arrived (`unconfirmed: true`).
   *  Called inside the transaction that wrote the row's mark (POD-7911): the
   *  event row commits with the mark, and the live signal follows the commit. */
  promptFailed(input: {
    ownerUserId?: UserId
    sessionId: SessionId
    text: string
    reason: string
    initialPrompt: boolean
    unconfirmed: boolean
  }): Promise<void>
}

export interface SessionInboxDeps {
  getSession(sessionId: SessionId): Session | undefined
  queue: InboxQueuePort
  /** Optional only as a fixture affordance: without it an agent's rows stay queued. */
  deliveries?: InboxDeliveriesPort
  authorization: InboxAuthorizationPort
  attention: InboxAttentionPort
  now(): number
  /**
   * ONE TRANSACTION (POD-7911, design POD-7834 D1): a mark and the effect it guards (the
   * event row of a failure) commit together, so only the caller whose mark was written acts.
   * Nested in a caller's transaction it joins it.
   */
  transact<T>(fn: () => Promise<T>): Promise<T>
  /**
   * After the commit of the transaction open now (at once when none is): a live-only step,
   * the broadcast to connected client apps. It may be lost; the saved rows are the record.
   */
  afterCommit(step: () => void | Promise<void>, label: string): void
  /**
   * The inbox's session writes take the writer of whoever asked, per call
   * (ADR 12 D9, POD-6602): a delivery's (the delivery service's own, or the
   * command that sent inline), a command's, or the server's for its own runs.
   */
  persist(writer: SessionWriter, session: Session): Promise<void>
  /** A draft, for the site that must ask whether anything changed at all before
   *  deciding to write [POD-3330]. */
  draft(session: Session): SessionDurableState
  persistDraft(writer: SessionWriter, session: Session, draft: SessionDurableState): Promise<void>
  broadcast(): void
  /** Which key aborts this harness's running turn, and whether it is safe to
   *  press outside one — see {@link SessionInbox.abortKeyFor}. */
  harnessInterrupt(agentKind: AgentKind): HarnessInterrupt
  prepareSend(
    writer: SessionWriter,
    sessionId: SessionId,
    attribution: Attribution,
    kind: 'text' | 'answer',
    origin: ObservationInputOrigin,
  ): Promise<void>
  ownerOf(sessionId: SessionId): Promise<UserId | null | undefined>
  /** Conditional row writes: delivery clears only matching text; recovery only inserts. */
  clearDraftIfText?(input: { sessionId: SessionId; text: string }): Promise<void>
  restoreDraftIfEmpty?(input: { sessionId: SessionId; text: string }): Promise<void>
  /** Authorize the wake, then save the queued row and its session.run command in
   * one transaction. Repeating an existing row asks for the same open run. A
   * refused or failed wake keeps the row; a throw rolls both writes back. */
  enqueueWithWake(
    row: InboxEnqueueRow,
    principal: InboxPrincipalReference,
  ): Promise<{ inserted: boolean; wake: QueuedWake }>
  /** Report a refused or failed wake after queueing has committed. */
  onWakeUnavailable(sessionId: SessionId, reason: string): Promise<void>
  /**
   * Live take-control / hold-control gate (POD-1081). When omitted, controller
   * identity is still stamped but policy is open — unit fixtures without a
   * grant table. Production always injects it, answered from this process's
   * drive verdicts (`drive-verdicts.ts`, POD-8862) where they hold an allow;
   * `fresh` reads in full whatever is held, and keeps the allow it finds.
   */
  authorizeDrive?(
    principal: ClientPrincipal,
    sessionId: SessionId,
    fresh?: boolean,
  ): Promise<boolean>

  /** Bind-reported contract delivery: true means the daemon built a driver handle
   * for this session and the contract is its only delivery. Shells and unbound
   * sessions keep the server path. Optional only as a fixture affordance. */
  contractAnswer?(input: {
    sessionId: SessionId
    interactionId?: string
    choices?: AnswerChoice[]
    skip?: boolean
    principal: InboxPrincipalReference
  }): Promise<{ ok: boolean; reason?: string }>
}

/**
 * One question's answer, as the client picked it: listed options, or the free
 * text the native menu's Other entry takes (POD-599).
 *
 * `multiSelect` and `previewLayout` are the QUESTION's shape, not the answer's,
 * and they travel because the menu cannot be driven without them — see
 * {@link SessionInbox.answerAskUserQuestion}.
 */
export type AnswerChoice = { multiSelect?: boolean; previewLayout?: boolean } & (
  | { optionIndices: number[] }
  | { freeText: string; otherIndex: number }
)

export interface InboxSendInput {
  /** Whose write this send is (POD-6602): its admission and its row's session
   *  write are written with it, and so is the message's hand-off. */
  writer: SessionWriter
  sessionId: SessionId
  text: string
  inputOrigin?: ObservationInputOrigin
  principal?: InboxPrincipalReference
  sourceMessageId?: string
}

/** The refusal when the message a push carries ended before it was handed on. */
export const MESSAGE_ENDED_REASON = 'message is no longer pending'

export const initialPromptQueueId = (sessionId: SessionId): string =>
  `${INITIAL_PROMPT_QUEUE_ID_PREFIX}${sessionId}`

/** The task a session was spawned with: under its fixed queue id, or — when a
 *  session spawned it — as that spawner's message (POD-4778). */
export const isInitialPromptRow = (sessionId: SessionId, row: QueuedInboxMessage): boolean =>
  row.id === initialPromptQueueId(sessionId) ||
  row.sourceMessageId === spawnPromptMessageId(sessionId)

/** A person typing: `human` (at the keyboard) or `controller` (a person's
 *  chat, the owner's own messages). Nothing else is — an agent's mail, a
 *  steward nudge, a system job's message, an automation's prompt, auto-continue
 *  (POD-4844). A message not sent by a person is its sender's to hear about
 *  through the ledger, its owner has nothing to act on, and its text never
 *  belongs in a person's composer (POD-4778). */
export const sentByAPerson = (row: QueuedInboxMessage): boolean =>
  row.inputOrigin === 'human' || row.inputOrigin === 'controller'

/** What a row's owner is told about it: an event row and, after the commit, a live signal. */
interface PromptFailure {
  reason: string
  /** Nobody can say whether it arrived (`true`), or it was never typed (`false`). */
  unconfirmed: boolean
}

/**
 * What the owner is told about a row that did not land, or nothing. By default the owner hears
 * of it only when a person sent it: an agent sender can ask `mail status`, and the owner can do
 * nothing about an agent's message (POD-4778).
 */
const promptFailure = (
  row: QueuedInboxMessage,
  reason: string,
  unconfirmed: boolean,
  tellOwner: boolean = sentByAPerson(row),
): PromptFailure | undefined => (tellOwner ? { reason, unconfirmed } : undefined)

/** The one send refusal the server owns: an archived session is retired by a
 * person. Its words are the shared declared session-archived reason, so a send
 * and a start refuse an archived session in the same sentence. Everything about
 * what the agent is doing — a stored `errored` phase, a native view holding the
 * controller lease — is the daemon's to answer when it types (POD-4775): the
 * server never holds a message on its view of the agent. */
export function archivedSessionSendReason(session: Pick<Session, 'archived'>): string | undefined {
  return session.archived ? sessionRunStatus.reasons['session-archived'] : undefined
}

export class SessionInbox {
  /** Set by {@link dispose}: a drain asked for after it creates nothing. */
  private disposed = false

  constructor(private readonly deps: SessionInboxDeps) {}

  /**
   * A drain asked for after the registry closed stands down (POD-2842): `server.ts` closes the
   * store one step after `registry.dispose()`. It loses nothing: the row is durable, and the next
   * bind, reconnect or enqueue asks for its delivery again.
   */
  dispose(): void {
    this.disposed = true
  }

  /**
   * A DURABLE ROW ACCEPTED JUST BEFORE PROCESS DEATH STILL OWNS A DELIVERY
   * (POD-2980).
   *
   * `queueText` requests a wake when the session is already parked. The inverse
   * race used to have no owner: enqueue saw `live`, then `agentExit` changed the
   * row to `exited`, and nothing revisited the wake decision. The input remained
   * durably queued forever even though the caller had been told it was accepted.
   *
   * The lifecycle calls this after applying a real exit. Reuse the oldest row's
   * principal so the saved wake request re-authorizes the same delegation at
   * apply time.
   *
   * THIS IS THE EXACT GROK ACP REPAIR, not a general crashed-agent policy. Only
   * its bound server driver proved the dead-handle send race; terminal Grok,
   * fallback drivers and other runtime families keep their existing explicit
   * recovery behavior. The live binding facts are intentionally transient, so
   * this cannot infer authority from a requested or historical driver.
   */
  async recoverQueuedAfterExit(sessionId: SessionId): Promise<boolean> {
    const session = this.deps.getSession(sessionId)
    // NOTE (POD-4440): no `hasBoundDriver` term here on purpose. The
    // `driverId === 'grok-acp'` pin below already implies a bound driver
    // (`hasBoundDriver` is derived as `driverId !== undefined`), so a bound
    // check would be redundant. This predicate is a Grok-ACP recovery guard,
    // not a delivery path.
    // NOTE (POD-4737): no `agentKind` term either. Driver ids are unique per
    // manifest — no other harness declares the grok-acp server driver — so the
    // driver pin already names the harness, and the repair is keyed on the
    // DRIVER that proved the dead-handle send race rather than on a harness
    // name scattered in the server.
    if (
      !session ||
      session.status !== 'exited' ||
      session.archived ||
      session.driverId !== 'grok-acp' ||
      !session.resume
    ) {
      return false
    }
    const queuedRows: Promise<QueuedInboxMessage[]> = this.deps.queue.list(sessionId)
    const head = (await queuedRows)[0]
    if (!head) return false
    const { wake } = await this.deps.enqueueWithWake({ ...head, sessionId }, head.principal)
    await this.afterQueuedWake(sessionId, wake)
    return true
  }

  /**
   * Queue the prompt that arrived with session creation. Its deterministic id
   * keeps the proof requirement recognizable if the server restarts before the
   * first turn is observed.
   */
  async queueInitialPrompt(
    input: InboxSendInput & { attachments?: readonly RuntimeAttachmentRef[] },
  ): Promise<{
    ok: boolean
    queued?: boolean
    reason?: string
  }> {
    return await this.queueText({
      ...input,
      mutationId: asMutationId(initialPromptQueueId(input.sessionId)),
      // The first turn, never a steer into one, whoever wrote it.
      delivery: 'when-ready',
    })
  }

  async sendText(input: InboxSendInput): Promise<{
    ok: boolean
    queued?: boolean
    reason?: string
  }> {
    const session = this.deps.getSession(input.sessionId)
    const blockedReason = session ? archivedSessionSendReason(session) : undefined
    if (blockedReason) return { ok: false, reason: blockedReason }
    if (!session || (session.status !== 'live' && session.status !== 'starting')) {
      return { ok: false }
    }
    // Every send queues (POD-4279, POD-8383): the durable queue down `session.deliver` is the only
    // delivery, an agent's to its delivery queue and a plain-terminal shell's (POD-4278) onto its
    // terminal. queueText stays the explicit wake path (resumeAndSend).
    return await this.queueText(input)
  }

  async resumeAndSend(input: InboxSendInput & { mutationId?: MutationId }): Promise<{
    ok: boolean
    queued?: boolean
    reason?: string
  }> {
    const session = this.deps.getSession(input.sessionId)
    if (!session) return { ok: false, reason: 'unknown session' }
    const blockedReason = archivedSessionSendReason(session)
    if (blockedReason) return { ok: false, reason: blockedReason }
    if (session.status === 'live' && (await this.deps.queue.count(input.sessionId)) === 0)
      return await this.sendText(input)
    return await this.queueText({ ...input, mutationId: input.mutationId })
  }

  async interruptText(
    input: InboxSendInput,
  ): Promise<{ ok: boolean; queued?: boolean; reason?: string }> {
    const session = this.deps.getSession(input.sessionId)
    const blockedReason = session ? archivedSessionSendReason(session) : undefined
    if (blockedReason) return { ok: false, reason: blockedReason }
    if (!session || (session.status !== 'live' && session.status !== 'starting')) {
      return { ok: false, reason: 'session not running' }
    }
    const principal = input.principal ?? SYSTEM_INBOX_PRINCIPAL
    // An interrupt is a DELIVERY MODE of the durable queue (POD-4795): one stored row under the
    // message id, which the machine puts ahead of the waiting rows. Only the machine knows whether
    // there is a turn to cut (POD-4666): an agent's driver cuts it, and a shell's delivery presses
    // the shell's interrupt key first (POD-8383). The server neither reads the phase nor sends a
    // stop of its own.
    return await this.queueText({ ...input, principal, delivery: 'interrupt' })
  }

  /** Apply the same cancellation when the operator used the native CLI instead
   *  of Podium's stop control. Transcript parsers normalize every harness's
   *  wording to `event: interrupt`, so delivery policy stays provider-neutral.
   *
   *  ONLY A MARKER AS NEW AS THE DELIVERY (POD-9055). A marker read on after a
   *  restart, or stored again, can be older than the queued delivery it would
   *  cancel: such a stop was about an earlier turn. A marker cancels only when its
   *  time is not older than the start of the delivery; one without a time proves
   *  nothing and cancels nothing. */
  async onTranscriptDelta(
    sessionId: SessionId,
    items: readonly { event?: string; ts?: string }[],
  ): Promise<void> {
    const markedAt = items.reduce<number | undefined>((newest, item) => {
      if (item.event !== 'interrupt' || item.ts === undefined) return newest
      const at = Date.parse(item.ts)
      if (!Number.isFinite(at)) return newest
      return newest === undefined || at > newest ? at : newest
    }, undefined)
    if (markedAt === undefined) return
    await this.cancelInterruptedDelivery(sessionId, false, undefined, markedAt)
  }

  private async cancelInterruptedDelivery(
    sessionId: SessionId,
    includeUnattempted = false,
    sourceMessageId?: string,
    /** The interrupt marker's time: a delivery queued after it is not the one it stopped. */
    markedAt?: number,
  ): Promise<boolean> {
    const session = this.deps.getSession(sessionId)
    if (!session) return false
    // Only the head can have crossed into the CLI. Rows behind it have not been
    // part of the interrupted interaction and remain individually retractable.
    const queuedRows: Promise<QueuedInboxMessage[]> = this.deps.queue.list(sessionId)
    const rows = await queuedRows
    const head = sourceMessageId
      ? rows.find((row) => row.sourceMessageId === sourceMessageId)
      : (rows.find((row) => row.attempts > 0) ?? (includeUnattempted ? rows[0] : undefined))
    if (!head) {
      if (includeUnattempted) {
        const retraction: Promise<void> | undefined = this.deps.authorization.interruptedPending?.({
          sessionId,
          ...(sourceMessageId ? { sourceMessageId } : {}),
        })
        await retraction
      }
      return false
    }
    if (markedAt !== undefined && markedAt < head.queuedAt) return false
    // The same withdrawal as a message's cancel (`retractTurnOnRows`), so a stop pulls back a
    // queued send only on the daemon's word, or while no daemon has it (POD-4776).
    return (await this.retractRow(session, head)) === 'cancelled'
  }

  /**
   * Withdraw one queued row (POD-4776): a row no daemon has custody of is deleted here, and a
   * delivery command not handed over yet is cancelled with it; a row a daemon holds is pulled
   * back by a `session.retract` (POD-8062), whose end alone settles it.
   */
  private async retractRow(session: Session, row: QueuedInboxMessage): Promise<QueuedRetract> {
    // A row no machine holds is deleted (its delivery command cancelled if it waits); a held one
    // is pulled back by a `session.retract` command, whose end settles it (POD-8062).
    if (!this.deps.deliveries) return 'waiting'
    if ((await this.deps.deliveries.withdraw(session, row)) === 'waiting') return 'waiting'
    await this.withdrawn(session, row)
    return 'cancelled'
  }

  /** A retracted row is gone: the queue count, and the message, learn it. */
  private async withdrawn(session: Session, row: QueuedInboxMessage): Promise<void> {
    const sessionId = session.sessionId
    // The queue count on the wire is read from the table; tell the clients.
    this.deps.broadcast()
    const completion: Promise<void> | undefined = this.deps.authorization.interrupted?.({
      sourceMessageId: row.sourceMessageId,
      sessionId,
    })
    await completion
  }

  /**
   * The bytes that abort THIS session's harness, or undefined when sending them
   * would do more harm than nothing (POD-1214).
   *
   * There is no universal abort key, and providers change their bindings. The
   * key comes from the harness manifest; `interruptQuitsWhenIdle` turns a stop
   * into a refusal when that provider's current key would exit an idle CLI.
   *
   * An offer can own the displayed word while a turn is still running.
   * Check what the harness is doing before sending a key that could exit it.
   */
  private abortKeyFor(session: Session): string | undefined {
    const abort = this.deps.harnessInterrupt(session.agentKind)
    if (!abort.quitsWhenIdle) return abort.bytes
    const { doing } = sessionDoing({
      status: session.status,
      agentKind: session.agentKind,
      agentState: agentStateOfRecord(session.agentState),
    })
    if (doing !== 'working') return undefined
    return abort.bytes
  }

  /**
   * THE HAND-OFF COMMITS BEFORE THE ROW EXISTS (POD-4776). A retract that finds
   * no queue row cancels a message the server still holds; a push that read the
   * message as held a moment earlier must not then write a row the daemon would
   * type. So the ledger's move to handed-on is made here, after every refusal
   * that would leave the message where it was, and a message that ended
   * meanwhile gets no row. Input that carries no message has nothing to guard.
   */
  private async mayHandOn(input: InboxSendInput): Promise<boolean> {
    const handingOn = this.deps.authorization.handingOn
    if (!input.sourceMessageId || !handingOn) return true
    return await handingOn({
      sourceMessageId: input.sourceMessageId,
      sessionId: input.sessionId,
      writer: input.writer,
    })
  }

  async queueText(
    input: InboxSendInput & {
      mutationId?: MutationId
      delivery?: QueuedDelivery
      attachments?: readonly RuntimeAttachmentRef[]
    },
  ): Promise<{
    ok: boolean
    queued?: boolean
    reason?: string
  }> {
    const session = this.deps.getSession(input.sessionId)
    if (!session) return { ok: false, reason: 'unknown session' }
    const blockedReason = archivedSessionSendReason(session)
    if (blockedReason) return { ok: false, reason: blockedReason }
    const parked = session.status === 'hibernated' || session.status === 'exited'
    if (parked && session.agentKind !== 'shell' && !session.resume && !session.neverBound) {
      return { ok: false, reason: 'no resume ref' }
    }
    const principal = input.principal ?? SYSTEM_INBOX_PRINCIPAL
    // ONE LEDGER INTENT, ONE PHYSICAL ROW (POD-1703). A ledger row that cannot
    // confirm itself is re-pushed by its delivery job, and this used to mint a
    // fresh queue id for each pass — so the agent was typed the same text three
    // times over five minutes while the FIRST copy was still sitting in the
    // queue, unread. The row already here is the delivery; re-arm the drain in
    // case the earlier pass gave up, but never stack a duplicate behind it.
    // `retract` finds the row by the same key, so a second row would also
    // survive a retract that was meant to withdraw the message entirely.
    const queued = input.sourceMessageId
      ? (await this.deps.queue.list(input.sessionId)).find(
          (row) => row.sourceMessageId === input.sourceMessageId,
        )
      : undefined
    if (queued) {
      if (parked) {
        const { wake } = await this.deps.enqueueWithWake(
          { ...queued, sessionId: input.sessionId },
          principal,
        )
        await this.afterQueuedWake(input.sessionId, wake)
      } else {
        await this.drain(input.sessionId)
      }
      return { ok: true, queued: true }
    }
    // Persist admission before a row can be drained or reported as queued.
    await this.deps.prepareSend(
      input.writer,
      input.sessionId,
      principal.attribution,
      'text',
      input.inputOrigin ?? 'controller',
    )
    if (this.deps.getSession(input.sessionId) !== session)
      return { ok: false, reason: 'session changed during admission' }
    const currentRefusal = archivedSessionSendReason(session)
    if (currentRefusal) return { ok: false, reason: currentRefusal }
    if (!(await this.mayHandOn(input))) return { ok: false, reason: MESSAGE_ENDED_REASON }
    // ONE ID FROM THE SENDER TO THE DAEMON (POD-4763). A row that carries a
    // message is stored under THAT message's id, which is also the id the daemon
    // is handed and settles (`session.deliver`, POD-8062), so no hop mints its own. The
    // insert does nothing for an id already queued, which is what makes a second
    // push of the same message the row already here — atomically, not by the
    // look-then-insert above, which only spares the admission work.
    const row: InboxEnqueueRow = {
      id: input.sourceMessageId ?? input.mutationId ?? randomUUID(),
      sessionId: input.sessionId,
      text: input.text,
      inputOrigin: input.inputOrigin ?? 'controller',
      queuedAt: this.deps.now(),
      principal,
      sourceMessageId: input.sourceMessageId ?? null,
      delivery: input.delivery ?? queuedDeliveryFor(input.inputOrigin ?? 'controller'),
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    }
    const { inserted, wake } = parked
      ? await this.deps.enqueueWithWake(row, principal)
      : { inserted: await this.deps.queue.enqueue(row), wake: undefined }
    if (inserted) {
      const persistence: Promise<void> = this.deps.persist(input.writer, session)
      await persistence
      this.deps.broadcast()
    }
    if (wake !== undefined) await this.afterQueuedWake(input.sessionId, wake)
    else await this.drain(input.sessionId)
    return { ok: true, queued: true }
  }

  private async afterQueuedWake(sessionId: SessionId, wake: QueuedWake): Promise<void> {
    if (wake === 'requested') return // The machine's bind drains the saved row.
    if (wake === 'running') {
      await this.drain(sessionId)
      return
    }
    await this.deps.onWakeUnavailable(
      sessionId,
      'refused' in wake ? `refused: ${wake.refused}` : wake.failed,
    )
  }

  /** Reconstruct a lost wake intent from the durable queue after liveness proof. */
  async reconcileQueuedWake(sessionId: SessionId): Promise<void> {
    const session = this.deps.getSession(sessionId)
    if (
      !session ||
      session.archived ||
      (session.status !== 'hibernated' && session.status !== 'exited') ||
      (session.agentKind !== 'shell' && !session.resume && !session.neverBound)
    )
      return
    const queuedRows: Promise<QueuedInboxMessage[]> = this.deps.queue.list(sessionId)
    const head = (await queuedRows)[0]
    if (head) {
      const { wake } = await this.deps.enqueueWithWake({ ...head, sessionId }, head.principal)
      await this.afterQueuedWake(sessionId, wake)
    }
  }

  async hasQueuedMessage(sessionId: SessionId, sourceMessageId: string): Promise<boolean> {
    const queuedRows: Promise<QueuedInboxMessage[]> = this.deps.queue.list(sessionId)
    return (await queuedRows).some((row) => row.sourceMessageId === sourceMessageId)
  }

  /**
   * THE SENDER CHECK OF A DELIVERY'S HAND-OVER (POD-8062, `deliver-command.ts` `prepare`): the
   * security boundary immediately before the machine, as the drain had it. Nothing accepted at
   * enqueue is trusted now. A refused sender is told (today's notice) and the row deleted, in the
   * hand-over's transaction.
   */
  async admitForDelivery(
    sessionId: SessionId,
    row: QueuedInboxMessage,
  ): Promise<InboxAuthorizationDecision> {
    const allowed = await this.deps.authorization.authorizeAtDrain({
      sessionId,
      principal: row.principal,
      sourceMessageId: row.sourceMessageId,
      queuedAt: row.queuedAt,
    })
    if (!allowed.ok) await this.rejectForDelivery(sessionId, row, allowed.reason)
    return allowed
  }

  /** Fail a row for its sender and delete it: a refused sender, or an upload gone. */
  async rejectForDelivery(
    _sessionId: SessionId,
    row: QueuedInboxMessage,
    reason: string,
  ): Promise<void> {
    await this.deps.authorization.rejected({
      queueId: row.id,
      sourceMessageId: row.sourceMessageId,
      principal: row.principal,
      reason,
    })
    await this.deps.queue.delete(row.id)
  }

  /**
   * A SHELL'S ROW WAS TYPED (POD-8383): its `session.deliver` command's raw terminal write is its
   * end, as a driver's delivery event is an agent's. The ledger learns it was applied and a draft
   * holding the same text clears; the command's end deletes the row.
   */
  async shellRowTyped(sessionId: SessionId, row: QueuedInboxMessage): Promise<void> {
    if (row.sourceMessageId)
      await this.deps.authorization.applied({ sessionId, sourceMessageId: row.sourceMessageId })
    await this.deps.clearDraftIfText?.({ sessionId, text: row.text })
    this.deps.broadcast()
  }

  /**
   * A MENU HOLDS THE SHELL, by its machine's answer to the row's `session.deliver` (POD-8383):
   * bytes typed now would answer the wrong question (#473). The row stays queued for the menu's
   * clearing (`stateChanged`).
   *
   * REPORTED ONCE (POD-7911, design POD-7834 D3). A row already marked does nothing, so it never
   * refills a composer the person emptied. Otherwise the person's text goes back into an empty
   * composer first (repeat-safe, and outside the transaction: the draft write is broadcast at once
   * and runs on its own serialized edit queue), so it is there when the notice is. Then the mark
   * and the event row commit together: only the end whose mark was written notifies.
   */
  async shellRowHeld(sessionId: SessionId, row: QueuedInboxMessage): Promise<void> {
    if (row.failureReportedAt != null) return
    if (sentByAPerson(row)) await this.restoreDraft(sessionId, row)
    await this.deps.transact(async () => {
      if (!(await this.deps.queue.markFailureReported(row.id, this.deps.now()))) return
      await this.writePromptFailure(
        sessionId,
        row,
        promptFailure(
          row,
          'the agent is waiting for an answer before this input can be sent',
          false,
          true,
        ),
      )
    })
  }

  /** The ledger learns a row's fate is unknown — never a draft. A guarded move. */
  private async noteUnconfirmed(
    sessionId: SessionId,
    row: QueuedInboxMessage,
    reason: string,
  ): Promise<void> {
    if (!row.sourceMessageId) return
    await this.deps.authorization.unconfirmed?.({
      sessionId,
      sourceMessageId: row.sourceMessageId,
      reason,
    })
  }

  /**
   * The failure's event row, in the caller's transaction and only after its mark was written;
   * its live signal follows the commit. The owner is read here, by the winner only.
   */
  private async writePromptFailure(
    sessionId: SessionId,
    row: QueuedInboxMessage,
    failure: PromptFailure | undefined,
  ): Promise<void> {
    if (!failure) return
    const ownerUserId = await this.deps.ownerOf(sessionId)
    await this.deps.attention.promptFailed({
      ...(ownerUserId ? { ownerUserId } : {}),
      sessionId,
      text: row.text,
      reason: failure.reason,
      initialPrompt: isInitialPromptRow(sessionId, row),
      unconfirmed: failure.unconfirmed,
    })
  }

  /**
   * Already ownership/generation-fenced by the runtime event gate. Repeat-safe by row id: a
   * daemon replays a finished row's outcome on duplicate custody (POD-4687), and two reports
   * for one row may meet in two server processes. The row's claim orders them (POD-7911,
   * design POD-7834 D4): one settles, every other finds no row and goes to the no-row branch,
   * whose every write is a guarded move on the message row.
   */
  async deliveryOutcome(sessionId: SessionId, event: DeliveryOutcomeEvent): Promise<void> {
    await this.settleDeliveryOutcome(sessionId, event)
    // THE ENTRY IS NAMED BY ID, AFTER THE ROW SETTLES (POD-4774). A message's
    // row id IS its message id, so this reaches the message whether the row
    // settled on this outcome, on an earlier one (the entry was learned after
    // the confirmation), or never had a row here (a direct send's turn id).
    if (event.outcome === 'delivered' && event.transcriptItem) {
      await this.deps.authorization.named?.({
        messageId: event.rowId,
        sessionId,
        transcriptItem: event.transcriptItem,
      })
    }
    // THE PROGRAM'S OWN IDS, BY ID, FROM ANY OUTCOME (POD-4841). The turn id
    // of a steer that ended unconfirmed is what finding it later needs most.
    if (event.harnessRef?.length) {
      await this.deps.authorization.harnessIds?.({
        messageId: event.rowId,
        sessionId,
        harnessRef: event.harnessRef,
      })
    }
    // Protocol drivers name entries by these exact ids. Terminal hooks can
    // attach ids to text matches, so their bindings do not qualify as proof.
    // Reuse the existing delivery frame; no new wire field is needed.
    const session = this.deps.getSession(sessionId)
    if (
      event.outcome === 'delivered' &&
      event.transcriptItem &&
      event.harnessRef &&
      event.harnessRef.some((ref) => EXACT_HISTORY_IDS.has(ref.kind)) &&
      driverIdIsServerFamily(session?.driverId ?? '')
    ) {
      await this.deps.authorization.idMatched?.({
        messageId: event.rowId,
        sessionId,
        transcriptItem: event.transcriptItem,
        harnessRef: event.harnessRef,
      })
    }
  }

  private async settleDeliveryOutcome(
    sessionId: SessionId,
    event: DeliveryOutcomeEvent,
  ): Promise<void> {
    const session = this.deps.getSession(sessionId)
    if (!session) return
    const row = (await this.deps.queue.list(sessionId)).find((entry) => entry.id === event.rowId)
    if (!row) {
      // LATE PROOF (POD-4840). An `unconfirmed` failure deleted the row and
      // left the message `unknown`; the daemon kept watching, and the agent's
      // history recorded it after all. A row id IS its message id, so the
      // ledger takes it by id — and moves only a message still `unknown` for
      // this session: a replay of a settled row, a direct send's naming and a
      // message that failed as never typed all find nothing to move.
      if (event.outcome === 'delivered') {
        await this.deps.authorization.provenLate?.({ messageId: event.rowId, sessionId })
        return
      }
      if (event.outcome === 'failed' && isNotInConversationCause(event.cause)) {
        // A LATE "NO" (POD-4887): the same message, now proven not in the
        // agent's conversation by the program's own evidence. A direct send's
        // proven "no" lands here too, and the ledger fails it from any open
        // status with the cause, safe to resend.
        await this.deps.authorization.disprovenLate?.({
          messageId: event.rowId,
          sessionId,
          reason: event.reason ?? "the agent's own record proves it is not in the conversation",
          cause: event.cause,
        })
        return
      }
      // No durable queue row behind this turn id: a DIRECT send the daemon
      // held or typed itself, reported under the ledger message id (POD-4794),
      // or a report for a row already settled here or in another process. Both
      // settle the ledger row it names, and every such write is a guarded move:
      // a repeat of a report that settled the row changes nothing, and a later,
      // different report (a proven `failed` after `unconfirmed`) is honoured as
      // it would be after a restart (POD-7911).
      await this.settleDirectDeliveryOutcome(sessionId, event)
      return
    }
    if (event.outcome === 'accepted') {
      // THE PROGRAM HAS IT, NOT ITS HISTORY YET (POD-4886). Not a settlement:
      // the row stays queued until `delivered` or `failed` follows, and a
      // forward after a daemon restart is a recovery answered by id.
      if (row.sourceMessageId) {
        await this.deps.authorization.accepted?.({
          sourceMessageId: row.sourceMessageId,
          sessionId,
          held: event.held === 'durable' ? 'durable' : 'memory',
        })
      }
      return
    }
    // SETTLED ONCE (POD-7911, design POD-7834 D4). First the steps that are
    // safe to repeat: the message row's move is guarded, a delivered row's
    // draft clears only while it still holds the row's text, and a failed
    // person's text goes back only into an empty composer. The draft writes
    // stay out of the transaction: they are broadcast at once and run on the
    // row's own conditional statements. Then ONE transaction claims the row
    // (deletes it and gets it back) and writes the owner's notice. A repeat in
    // this or any other process finds nothing to claim and stops; the broadcast
    // and the next drain follow the commit, for the winner only.
    let failure: PromptFailure | undefined
    if (event.outcome === 'delivered') {
      if (row.sourceMessageId)
        await this.deps.authorization.applied({ sessionId, sourceMessageId: row.sourceMessageId })
      await this.deps.clearDraftIfText?.({ sessionId, text: row.text })
    } else if (event.outcome === 'dropped') {
      await this.deps.authorization.interrupted?.({
        sessionId,
        sourceMessageId: row.sourceMessageId,
      })
    } else if (
      event.cause === 'not-accepting-input' &&
      !sentByAPerson(row) &&
      !isInitialPromptRow(sessionId, row) &&
      this.deps.now() - row.queuedAt < NOT_ACCEPTING_INPUT_RETRY_MS
    ) {
      // NOT TYPED, AND NOT GIVEN UP ON (POD-9032). The agent took no input for the daemon's
      // stuck ceiling (an `errored` screen, typically, which ends only when something types
      // into it). Mail and notifications are written to wait for the agent, so the row waits
      // for the next try instead of failing its sender a minute after it was sent. A person's
      // own words still fail at once, back into the composer, so nobody waits on a silent row;
      // so does a new session's task, whose spawner must hear at once that it never started.
      await this.deps.queue.waitForInput(row.id)
      await this.drain(sessionId)
      return
    } else if (event.cause === 'unconfirmed' || !failureCauseKnown(event.cause)) {
      // The daemon may have typed it and could not prove it landed: `unknown`,
      // never failed, and never written back into the draft (POD-4775). Keyed
      // on the structured cause, never on reason prose (POD-4802): no
      // dead-letter and no retry affordance, since resending a landed turn
      // duplicates it. A daemon too old to send `cause` keeps the visible
      // failure below.
      // A cause this server does not know is read the same way: it cannot tell
      // whether it proves a "no", and it never guesses one (POD-4887).
      const reason = event.reason ?? "the agent's machine could not confirm delivery"
      await this.noteUnconfirmed(sessionId, row, reason)
      failure = promptFailure(row, reason, true)
    } else {
      // The daemon says it was never typed: a real failure, told once — to
      // the sender by the ledger, and to the session's owner only when a person
      // sent it or only a person can unblock the agent (POD-4778). A person's
      // text goes back to an empty composer so nothing typed is lost; an
      // agent's never lands in a person's box.
      // Or the agent program's own evidence proved it is not in the
      // conversation (POD-4887): typed, and just as safe to resend.
      const reason = event.reason ?? "the agent's machine could not deliver it"
      const cause: MessageFailedCause =
        event.cause === 'not-accepting-input'
          ? 'not-accepting-input'
          : isNotInConversationCause(event.cause)
            ? event.cause
            : 'delivery-failed'
      await this.deps.authorization.rejected({
        queueId: row.id,
        sourceMessageId: row.sourceMessageId,
        principal: row.principal,
        reason,
        cause,
      })
      if (sentByAPerson(row)) await this.restoreDraft(sessionId, row)
      failure = promptFailure(
        row,
        reason,
        false,
        sentByAPerson(row) || cause === 'not-accepting-input',
      )
    }
    const settled = await this.deps.transact(async () => {
      if (!(await this.deps.queue.claim(row.id))) return false
      await this.writePromptFailure(sessionId, row, failure)
      this.deps.afterCommit(() => this.deps.broadcast(), 'inbox settlement broadcast')
      return true
    })
    if (!settled) return
    if ((await this.deps.queue.count(sessionId)) > 0) await this.drain(sessionId)
  }

  /**
   * A person's text goes back to an empty composer: a draft the person wrote
   * since is never overwritten. Called by the one caller whose mark or claim
   * was written, in that transaction (POD-7911).
   */
  private async restoreDraft(sessionId: SessionId, row: QueuedInboxMessage): Promise<void> {
    await this.deps.restoreDraftIfEmpty?.({ sessionId, text: row.text })
  }

  /**
   * Settle a daemon delivery report that names no durable queue row (POD-4794).
   *
   * A direct send — typed by the driver itself, or held daemon-side under the
   * server's turn id (POD-4700) — carries the LEDGER message id as its turn
   * id, so the queue lookup above misses and the report used to vanish: the
   * ledger row stayed queued+injected forever on an idle session, with no echo
   * coming, no turn boundary to confirm it, and nothing visible anywhere.
   *
   * `delivered` is left to the entry naming in `deliveryOutcome` (dev/mw's
   * POD-4774 rule: a direct send settles on its own receipt). A proven
   * `failed` (no inner `unverified` receipt) rejects it the way the durable
   * path does: dead-letter plus the sender notice, which is also what the
   * abandonment channel already does for never-typed held turns. An UNPROVEN
   * failure (`cause: 'unconfirmed'`, POD-4775) is left alone (POD-4802):
   * the bytes may have landed, and dead-lettering them would stamp a
   * delivered message as failed. `dropped` is an explicit retraction its
   * holder ordered and already knows about: nothing to settle.
   */
  private async settleDirectDeliveryOutcome(
    sessionId: SessionId,
    event: DeliveryOutcomeEvent,
  ): Promise<void> {
    // `delivered` with no row here only names the entry (POD-4774, in
    // `deliveryOutcome`): a direct send settles on its own receipt.
    // An unknown cause is no proof of a "no" either (POD-4887): left alone.
    if (
      event.outcome !== 'failed' ||
      event.cause === 'unconfirmed' ||
      !failureCauseKnown(event.cause)
    )
      return
    await this.deps.authorization.rejected({
      queueId: event.rowId,
      sourceMessageId: event.rowId,
      reason: event.reason ?? 'daemon could not confirm delivery',
    })
  }

  /**
   * Ask for the session's next delivery (POD-8062, POD-8383): every row, an agent's and a
   * plain-terminal shell's (POD-4278), goes to its machine as a `session.deliver` command. This
   * only asks for the next one when the session may have it, in the caller's transaction when one
   * is open (awaited: a scope left open behind the caller would outlive its commit). Nothing waits
   * for the machine and nothing is retried from memory: a refused command schedules the queued
   * input retry itself.
   */
  async drain(sessionId: SessionId, opts?: { justBound?: boolean }): Promise<void> {
    const session = this.deps.getSession(sessionId)
    if (!session || this.disposed) return
    const deliveries = this.deps.deliveries
    if (!deliveries) return
    const rebound = opts?.justBound === true
    try {
      await deliveries.ensure(sessionId, rebound ? { rebound } : undefined)
    } catch (error) {
      log.warn('the next delivery could not be created', { sessionId, err: error })
    }
    // A daemon that lists a session it already ran (its link came back, or it started again and
    // adopted the process) may have lost the delivery queue that held rows (POD-9031).
    if (opts?.justBound === false) await this.checkCustody(sessionId)
  }

  /** Ask which rows the machine holds (POD-9031); a failure loses nothing, the next asks again. */
  private async checkCustody(sessionId: SessionId): Promise<void> {
    try {
      await this.deps.deliveries?.checkCustody?.(sessionId)
    } catch (error) {
      log.warn('a custody check could not be created', { sessionId, err: error })
    }
  }

  async answerAskUserQuestion(input: {
    /** Whose write the answer's admission is (POD-6602). */
    writer: SessionWriter
    interactionId?: string
    sessionId: SessionId
    choices?: AnswerChoice[]
    skip?: boolean
    principal: InboxPrincipalReference
  }): Promise<{ ok: boolean; reason?: string }> {
    const session = this.deps.getSession(input.sessionId)
    const ownerUserId = await this.deps.ownerOf(input.sessionId)
    // Attention is per-owner. An unresolved owner is not an invitation to send
    // to an ambient operator; fail closed before bytes or notifications move.
    // Bare `{ok:false}` here is pinned by the command oracle — the NEW refusal
    // class below is the one that carries a reason.
    if (!session || !ownerUserId || (session.status !== 'live' && session.status !== 'starting')) {
      return { ok: false }
    }
    // Contract-only answers (POD-4279). The driver owns the menu script behind
    // its interaction identity; the server never types menu keys. Transcript-
    // derived choices without an authoritative interaction id fail closed
    // rather than typing blind — see POD-4292 and the terminal-answer-contract
    // test for the exercised replacement. Offer retirement still gates
    // admission, exactly as it did for typed answers.
    const attribution = input.principal.attribution
    const answerState = session.agentState
    await this.deps.prepareSend(input.writer, input.sessionId, attribution, 'answer', 'human')
    if (
      this.deps.getSession(input.sessionId) !== session ||
      session.agentState !== answerState ||
      (await this.deps.ownerOf(input.sessionId)) !== ownerUserId ||
      (session.status !== 'live' && session.status !== 'starting')
    )
      return { ok: false, reason: 'session changed during answer admission' }
    if (!input.interactionId || !this.deps.contractAnswer)
      return { ok: false, reason: 'unknown-interaction' }
    // The writer stays here: the driver's answer is not a write of ours.
    const { writer: _writer, ...answer } = input
    return await this.deps.contractAnswer({ ...answer, interactionId: input.interactionId })
  }

  async stateChanged(input: {
    sessionId: SessionId
    prev: AgentRuntimeState | undefined
    next: AgentRuntimeState
    observation?: AgentObservation
  }): Promise<void> {
    // A CLEARED MENU IS A RE-ARM (POD-1703). A send never types into an
    // AskUserQuestion menu — it would answer the wrong question — and the
    // drain then waits for "the next re-arm". That used to mean a daemon bind,
    // which on a healthy long-lived session may never come, so an offer clicked
    // while the agent sat on a permission prompt hung indefinitely. The moment
    // the menu clears is the exact edge that unblocks it, and it costs nothing
    // on a session with an empty queue (a drain over no rows is a no-op).
    if (input.prev?.phase === 'needs_user' && input.next.phase !== 'needs_user') {
      // NOT awaited: this is a re-arm on a state edge, and a drain pass that
      // fails loses nothing — the row is durable and the next bind, reconnect,
      // enqueue or queued input retry re-arms a fresh one (rule 57; see `dispose`).
      void this.drain(input.sessionId)
    }
    // A TURN BOUNDARY (POD-9031): the delivery queue types its next row now, so a row the machine
    // was given and still holds settles soon. Asking which rows it holds finds one it lost: that
    // row goes again. Not awaited, for the same reason as the re-arm above.
    if (input.next.phase === 'idle' && input.prev?.phase !== 'idle') {
      void this.checkCustody(input.sessionId)
    }
    const ownerUserId = await this.deps.ownerOf(input.sessionId)
    if (!ownerUserId) return
    this.deps.attention.stateChanged({ ...input, ownerUserId })
  }

  /**
   * Controller-gated PTY input. Attribution is stamped from the transport
   * principal (ADR 3 D7) and retained LIVE only (POD-1081 §2). Concurrent
   * keystrokes are a control problem, not a text merge (readiness §4).
   */
  async handleControllerInput(
    principal: ClientPrincipal,
    client: ClientConn,
    sessionId: SessionId,
    data: string,
  ): Promise<void> {
    await this.handleControllerInputBytes(principal, client, sessionId, Buffer.from(data, 'base64'))
  }

  async handleControllerInputBytes(
    principal: ClientPrincipal,
    client: ClientConn,
    sessionId: SessionId,
    bytes: Uint8Array,
    input?: TerminalInputReceipt,
  ): Promise<void> {
    if (bytes.byteLength === 0) return
    const answer = (outcome: 'retry' | 'rejected') => {
      if (input) client.send({ type: 'terminalInputResult', sessionId, input, outcome })
    }
    const session = this.deps.getSession(sessionId)
    if (!session) {
      answer('rejected')
      return
    }
    // Live re-auth at apply: a revoked human (or their agent) loses control here
    // rather than via a reaper (ADR 9 D5 A1 / ADR 3 D8). The allow comes from this
    // process's drive verdicts (POD-8862) while one is held, with no statement: a
    // revocation is refused from the first frame after this process's local refresh
    // has heard its commit (the workspace wake-up, healed by its poll), and a refused
    // frame reads in full every time.
    if (this.deps.authorizeDrive && !(await this.deps.authorizeDrive(principal, sessionId))) {
      if (session.terminal.controllerId === client.id) session.terminal.revokeController()
      answer('rejected')
      return
    }
    if (this.deps.getSession(sessionId) !== session) {
      answer('retry')
      return
    }
    // The native terminal sees the operator's abort key before the transcript
    // can report its result. Retract a chat-owned queued row at this boundary,
    // or a row admitted just ahead of the interrupt waits out a drain instead
    // of being pulled back (POD-1733). Compared as bytes: this path no longer
    // carries the base64 the check was first written for.
    const abort = this.abortKeyFor(session)
    if (session.terminal.controllerId === client.id && abort && Buffer.from(abort).equals(bytes)) {
      // Spec rule 57 (POD-3528): the callee went async and this frame handler cannot
      // yield. Left non-blocking, which is exactly today's behaviour — the
      // retraction above runs before the callee's first await.
      // Report a failed retraction without delaying the terminal input frame.
      void this.cancelInterruptedDelivery(sessionId, true).catch((error) => {
        log.warn('native interrupt retraction failed', { err: error, sessionId })
      })
    }
    session.terminal.handleInputBytes(
      client.id,
      bytes,
      inboxPrincipalFromClient(principal).attribution,
      input,
    )
  }

  /**
   * Preemptive take-control (POD-1081 §3). The current controller cannot refuse;
   * rights are re-checked live against owner/grants + machine use, in full (never a
   * held verdict), and the allow is kept so the next keystroke is a hit (POD-8862).
   */
  async requestControl(
    principal: ClientPrincipal,
    client: ClientConn,
    sessionId: SessionId,
    geometry?: Geometry,
  ): Promise<void> {
    const session = this.deps.getSession(sessionId)
    if (!session) return
    if (this.deps.authorizeDrive && !(await this.deps.authorizeDrive(principal, sessionId, true))) {
      client.send({
        type: 'terminalOutcome',
        sessionId,
        outcome: 'unauthorized',
      })
      return
    }
    if (this.deps.getSession(sessionId) !== session) return
    session.terminal.requestControl(client.id, geometry)
  }

  /**
   * If exactly one connection renders the native terminal, make it the driver.
   * Person-level presence intentionally collapses a user's devices, so sizing
   * policy derives from the terminal's per-connection renderer set instead.
   */
  async reconcileActiveRenderer(sessionId: SessionId): Promise<boolean> {
    const session = this.deps.getSession(sessionId)
    if (!session) return false
    const [sole, second] = session.terminal.activeNativeRenderers()
    if (!sole || second) return false
    if (this.deps.authorizeDrive && !(await this.deps.authorizeDrive(sole.principal, sessionId)))
      return false
    const [currentSole, currentSecond] = session.terminal.activeNativeRenderers()
    if (currentSole !== sole || currentSecond || this.deps.getSession(sessionId) !== session)
      return false
    const previous = session.terminal.controllerId
    // Never auto-transfer on a stale/unknown grid. A newly active renderer
    // states its current viewport immediately; the statement path calls back
    // into this method after storing that measurement.
    if (previous !== sole.id && !sole.viewports.has(sessionId)) return false
    session.terminal.requestControl(sole.id)
    return previous !== session.terminal.controllerId
  }

  async handleResize(
    principal: ClientPrincipal,
    client: ClientConn,
    sessionId: SessionId,
    cols: number,
    rows: number,
  ): Promise<boolean> {
    void principal
    const session = this.deps.getSession(sessionId)
    if (!session) return false
    session.terminal.handleResize(client.id, cols, rows)
    return this.reconcileActiveRenderer(sessionId)
  }

  /**
   * A VIEWPORT STATEMENT (POD-3239 B6). The terminal records and reconciles;
   * this seam adds the sole-renderer promotion that follows any recorded
   * measurement, exactly as the legacy resize path does — a statement that was
   * not forwarded still recorded its viewport, which `reconcileActiveRenderer`
   * needs.
   */
  async handleViewportRequest(
    principal: ClientPrincipal,
    client: ClientConn,
    sessionId: SessionId,
    request: ViewportRequest,
  ): Promise<boolean> {
    const session = this.deps.getSession(sessionId)
    if (!session) return false
    // A viewport claim takes control just like requestControl. A refused
    // claim remains a measurement, without promoting its sender.
    if (
      request.claimControl &&
      this.deps.authorizeDrive &&
      !(await this.deps.authorizeDrive(principal, sessionId))
    ) {
      request = { ...request, claimControl: false }
    }
    if (this.deps.getSession(sessionId) !== session) return false
    const controllerChanged = session.terminal.handleViewportRequest(client.id, request)
    return (await this.reconcileActiveRenderer(sessionId)) || controllerChanged
  }

  /** A `viewState` changed who renders what: reconcile (rule 2). */
  reconcileGeometry(sessionId: SessionId): void {
    this.deps.getSession(sessionId)?.terminal.reconcile()
  }
}

export const inboxActorColumns = (
  actor: ActorRef,
): { actorKind: 'user' | 'agent' | 'system'; actorId: string } => {
  if (actor.kind === 'machine') {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'machine principals cannot originate session inbox input',
    })
  }
  return {
    actorKind: actor.kind,
    actorId: actor.kind === 'system' ? actor.job : actor.id,
  }
}

export const inboxActorFromColumns = (kind: 'user' | 'agent' | 'system', id: string): ActorRef => {
  switch (kind) {
    case 'user':
      return actorUser(asUserId(id))
    case 'agent':
      return actorAgent(asAgentIdentityId(id))
    case 'system':
      return actorSystem(id)
  }
}
