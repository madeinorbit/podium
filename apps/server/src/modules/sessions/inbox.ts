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
  asAgentIdentityId,
  asMutationId,
  asUserId,
  isAgentComputing,
  isNotInConversationCause,
  type NotInConversationCause,
} from '@podium/model'
import type { AgentObservation, ObservationInputOrigin } from '@podium/protocol'
import { asDelegationRef, type DelegationRef } from '@podium/protocol'
import type { MessageFailedCause, Refusal, RuntimeAttachmentRef } from '@podium/protocol/daemon'
import type { LedgerWriter } from '@podium/sync'
import { TRPCError } from '@trpc/server'
import type { CommandPrincipal } from '../../command-principal'
import type { ClientPrincipal } from '../../gateway/client-principal'
import type { ClientConn } from '../../gateway/client-registry'
import type { SessionInputGatewayPort } from '../../gateway/daemon-ports'
import { driverIdIsServerFamily, type HarnessInterrupt } from '../../harness-manifest'
import { spawnPromptMessageId } from '../../message-ids'
import { injectionPayload } from './paste'
import type { Session, SessionDurableState } from './session'
import type { ViewportRequest } from './terminal'

/** A session write's writer (the same shape as `SessionWriter`), named here
 *  without importing the lifecycle's types (POD-6602). */
type SessionWriter = Pick<LedgerWriter, 'commit'>

/**
 * What `sessions.interrupt` answers, and what each half of it means (POD-2792).
 *
 * `ok` is "the interrupt was REQUESTED", never "the turn stopped" — see
 * {@link SessionInbox.interruptTurn} for why nothing synchronous can say the
 * second. `requested` names the delivery that carried it, so a caller reading
 * only this object can tell a keystroke typed at a TUI from a request a driver
 * accepted over its protocol; they are different proofs and collapsing them is
 * how the two paths came to look alike while only one of them worked.
 *
 * `reason` is user-facing: the chat composer prints it verbatim.
 */
export type InterruptOutcome =
  /** WHICH delivery carried the stop (POD-2792). `retraction` is the third one
   *  the merge with dev/mw added: the operator's stop was completed by pulling
   *  the queued send back before it ever reached the agent, so no key was typed
   *  and no driver was called — and saying `keystroke` there would name a
   *  delivery that did not happen. `protocol`: the `session.interrupt` machine
   *  command exists (POD-7675); its result comes later. */
  | { ok: true; requested: 'keystroke' | 'protocol' | 'retraction'; reason?: undefined }
  | { ok: false; reason: string; requested?: undefined }

/** What the stop of an agent's turn names when it creates its machine command (POD-7675). */
export interface InterruptCommandRequest {
  /** The turn the stop is for; absent, whatever turn runs when the daemon asks. */
  readonly turn?: string
  /** The command's id: an effect record's stop uses one derived from the record. */
  readonly commandId?: string
  readonly onBehalfOf?: UserId
}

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
}

export const inboxPrincipalFromCommand = (principal: CommandPrincipal): InboxPrincipalReference => {
  switch (principal.kind) {
    case 'user':
      return {
        kind: 'user',
        attribution: { actor: actorUser(principal.user), onBehalfOf: principal.user },
        principalRef: principal.user,
        delegation: null,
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
}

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
    /** Why, when the daemon said so: `never-live` = the agent was not
     *  accepting input, so nothing was typed. Absent = no cause known. */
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
  answered(input: {
    ownerUserId: UserId
    sessionId: SessionId
    attribution: Attribution
  }): Promise<void>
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
  /**
   * A shell takes no input now: its credential was withdrawn and its stop has not run
   * (POD-7591). The shell drain stops and every row STAYS QUEUED (review F6). An agent's rows
   * are held by `ensureDeliverCommands`, from the saved stop row.
   */
  inputHeld?(session: Session): boolean
  queue: InboxQueuePort
  /** Optional only as a fixture affordance: without it an agent's rows stay queued. */
  deliveries?: InboxDeliveriesPort
  daemon: SessionInputGatewayPort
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
  /** The harness's human-facing name, for a refusal an operator will read. */
  harnessName(agentKind: AgentKind): string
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
   * grant table. Production always injects it.
   */
  authorizeDrive?(principal: ClientPrincipal, sessionId: SessionId): Promise<boolean>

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

  /**
   * STOP THE TURN: create the `session.interrupt` machine command (POD-7675) —
   * the only delivery an agent session has. `ok` says the command exists; the
   * daemon judges, stops, waits and reports its one result on the command.
   *
   * Optional only as a fixture affordance, and the missing case REFUSES rather
   * than confirming: a stop that cannot be delivered must say so.
   */
  contractInterrupt?(
    sessionId: SessionId,
    opts?: InterruptCommandRequest,
  ): Promise<{ ok: true; commandId?: string } | Refusal>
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
 * person. Everything about what the agent is doing — a stored `errored` phase,
 * a native view holding the controller lease — is the daemon's to answer when
 * it types (POD-4775): the server never holds a message on its view of the
 * agent. */
export function archivedSessionSendReason(session: Pick<Session, 'archived'>): string | undefined {
  return session.archived ? 'session is archived' : undefined
}

export class SessionInbox {
  private readonly activeDrains = new Set<SessionId>()
  /** Generation fence for binds racing a shell drain. */
  private readonly drainGenerations = new Map<SessionId, number>()
  /** Set by {@link dispose}; read at every drain re-entry point. */
  private disposed = false

  constructor(private readonly deps: SessionInboxDeps) {}

  private invalidateDrain(sessionId: SessionId): void {
    this.drainGenerations.set(sessionId, (this.drainGenerations.get(sessionId) ?? 0) + 1)
    this.activeDrains.delete(sessionId)
  }

  /**
   * A SHELL DRAIN OUTLIVES THE REGISTRY THAT STARTED IT (POD-2842).
   *
   * `forwardShellRows` awaits the store between rows, and can be in flight when
   * `server.ts` closes the SQLite handle one step after `registry.dispose()` ("a
   * late write against a closed DB would throw"). It checks `disposed` at every
   * re-entry, so a
   * shutdown taken while a row is in flight stands down instead of waking into
   * a closed store.
   *
   * A stopped drain loses nothing: the row is durable, and the next bind,
   * reconnect or enqueue re-arms a fresh pass over it.
   */
  dispose(): void {
    this.disposed = true
    this.activeDrains.clear()
  }

  isDraining(sessionId: SessionId): boolean {
    return this.activeDrains.has(sessionId)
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
    this.invalidateDrain(sessionId)
    const { wake } = await this.deps.enqueueWithWake({ ...head, sessionId }, head.principal)
    await this.afterQueuedWake(sessionId, wake)
    return true
  }

  /** A new bind fences off any shell drain the previous bind armed. */
  markSessionBound(sessionId: SessionId): void {
    this.invalidateDrain(sessionId)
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
    // Agents always queue (POD-4279): the durable queue down the drain's
    // contract branch is the only delivery. queueText stays the explicit wake
    // path (resumeAndSend). Plain-terminal shells (POD-4278) have no driver, so
    // they keep the raw transport below: bytes onto the PTY the operator is
    // watching, exactly as a controller keystroke would land.
    if (session.agentKind !== 'shell') {
      return await this.queueText(input)
    }
    // A live menu is holding the shell (`needs_user`). Typing a prompt into it
    // would answer the wrong question (#473): refuse rather than queue, because
    // "not yet" and "no" are not the same answer to give a caller.
    if (session.agentState?.phase === 'needs_user') return { ok: false }
    // Ordering, not readiness: a live send past a non-empty durable queue would
    // land ahead of older rows still waiting to drain.
    if (
      !this.deps.daemon.canSendInput(input.sessionId) ||
      this.isDraining(input.sessionId) ||
      (await this.deps.queue.count(input.sessionId)) > 0
    ) {
      return await this.queueText(input)
    }
    // Complete metadata admission before entering the synchronous byte path.
    await this.deps.prepareSend(
      input.writer,
      input.sessionId,
      (input.principal ?? SYSTEM_INBOX_PRINCIPAL).attribution,
      'text',
      input.inputOrigin ?? 'controller',
    )
    if (
      this.deps.getSession(input.sessionId) !== session ||
      (session.status !== 'live' && session.status !== 'starting')
    )
      return { ok: false, reason: 'session changed during admission' }
    const currentRefusal = archivedSessionSendReason(session)
    if (currentRefusal) return { ok: false, reason: currentRefusal }
    if (!(await this.mayHandOn(input))) return { ok: false, reason: MESSAGE_ENDED_REASON }
    if (!this.deps.daemon.canSendInput(input.sessionId)) return await this.queueText(input)
    this.sendShellText(session, input)
    return { ok: true }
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
    // An agent's interrupt is a DELIVERY MODE of its durable queue (POD-4795):
    // one stored row under the message id, which the daemon puts ahead of the
    // waiting rows, cutting the running turn before typing it. Only the daemon
    // knows whether there is a turn to cut (POD-4666), so the server neither
    // reads the phase nor sends a stop of its own. Plain-terminal shells
    // (POD-4278) keep the raw path below — they have no driver to call.
    if (session.agentKind !== 'shell') {
      return await this.queueText({ ...input, principal, delivery: 'interrupt' })
    }
    // An idle agent has no turn to cut into, so the abort key is skipped rather
    // than refused — the message still lands, which is the point of this path.
    // Skipping matters for a harness whose key exits when idle: an
    // interrupt-urgency message must never be the thing that kills the session.
    await this.deps.prepareSend(
      input.writer,
      input.sessionId,
      principal.attribution,
      'text',
      input.inputOrigin ?? 'controller',
    )
    if (
      this.deps.getSession(input.sessionId) !== session ||
      (session.status !== 'live' && session.status !== 'starting')
    )
      return { ok: false, reason: 'session changed during admission' }
    const currentRefusal = archivedSessionSendReason(session)
    if (currentRefusal) return { ok: false, reason: currentRefusal }
    if (!(await this.mayHandOn(input))) return { ok: false, reason: MESSAGE_ENDED_REASON }
    const abort = this.abortKeyFor(session)
    if (abort) {
      this.sendInput(session, abort, input.inputOrigin ?? 'controller', principal.attribution)
    }
    this.sendShellText(session, { ...input, principal })
    return { ok: true }
  }

  /**
   * Interrupt the active native turn without injecting a replacement prompt.
   *
   * WHAT `ok: true` CLAIMS, SAID EXACTLY, because the difference is the whole
   * bug (POD-2792). It claims the interrupt was REQUESTED — the abort key went
   * to the terminal, or the driver accepted the request — and `requested` names
   * which of those two happened. It does NOT claim the turn stopped. Nothing
   * synchronous can: the contract models `interrupt()` as a request for a fence,
   * and the fence is a provider-confirmed terminal turn event that arrives later
   * on the causal stream. A reply that said "stopped" would be a claim this
   * server cannot check, which is the shape of lie this issue is about.
   *
   * TWO PATHS, BECAUSE THERE ARE TWO KINDS OF SESSION, and routing every stop
   * down the terminal one is what made the button lie. A server-family session
   * has no PTY: the daemon finds no bridge for its `input` frame, logs
   * `discarding input bytes for a bridgeless contract session` and drops the
   * abort key on the floor — while this method had already answered `ok: true`.
   * That is POD-2291's vanish, reached through the stop button instead of
   * through a queued row, and it was measured on the opencode headless arm as
   * "the interrupt returns ok and the turn runs on". The contract branch below
   * is the delivery those sessions actually have; every server driver
   * implements `interrupt()` and none of them was ever called.
   */
  async interruptTurn(
    // A stop writes no session row of its own: it takes no writer.
    input: Omit<InboxSendInput, 'text' | 'writer'> & {
      /** The turn the stop is for (POD-6397): the daemon stops only that turn. */
      turn?: string
    },
  ): Promise<InterruptOutcome | Promise<InterruptOutcome>> {
    const session = this.deps.getSession(input.sessionId)
    if (!session || (session.status !== 'live' && session.status !== 'starting')) {
      return { ok: false, reason: 'session not running' }
    }
    // Contract-only stops for agents (POD-4279). Plain-terminal shells
    // (POD-4278) keep the raw abort path below — they have no driver to call.
    if (session.agentKind !== 'shell') {
      const cancelled = await this.retractForInterrupt(input)
      // NO PHASE GATE (POD-4666): only the daemon knows whether a turn is
      // running, and the server's copy lags it. The stop is a machine command
      // the daemon judges (POD-7675); a refusal to create it after a
      // retraction still completed the operator's stop.
      const interruption = await this.requestInterruptCommand(input.sessionId, {
        ...(input.turn !== undefined ? { turn: input.turn } : {}),
      })
      if ('ok' in interruption) return { ok: true, requested: 'protocol' }
      if (cancelled) return { ok: true, requested: 'retraction' }
      return { ok: false, reason: this.interruptRefusalReason(session.agentKind, interruption) }
    }
    const cancelledDelivery = await this.cancelInterruptedDelivery(
      input.sessionId,
      true,
      input.sourceMessageId,
    )
    const abort = this.abortKeyFor(session)
    // REFUSED, not skipped: unlike interruptText there is nothing else this call
    // does, so a silent `{ ok: true }` would be the lie POD-1214 set out to fix —
    // the operator pressed stop and would be told it worked. The reason is
    // user-facing (the chat composer prints it verbatim).
    if (!abort) {
      if (cancelledDelivery) return { ok: true, requested: 'retraction' }
      return {
        ok: false,
        reason: `${this.deps.harnessName(session.agentKind)} only takes an interrupt while it is working, and it is not working right now`,
      }
    }
    const principal = input.principal ?? SYSTEM_INBOX_PRINCIPAL
    this.sendInput(session, abort, input.inputOrigin ?? 'controller', principal.attribution)
    return { ok: true, requested: 'keystroke' }
  }

  /**
   * THE FIRST HALF OF AN AGENT'S STOP: pull the queued send back before it
   * reaches the agent. A stop for a named turn pulls back only the send it
   * names: the head of the queue may be the NEXT turn's message (POD-6397).
   * True when a send was pulled back.
   */
  async retractForInterrupt(input: {
    sessionId: SessionId
    sourceMessageId?: string
    turn?: string
  }): Promise<boolean> {
    if (input.turn !== undefined && input.sourceMessageId === undefined) return false
    return await this.cancelInterruptedDelivery(input.sessionId, true, input.sourceMessageId)
  }

  /**
   * THE SECOND HALF: the `session.interrupt` machine command (POD-7675). The
   * unwired case refuses rather than confirming — a fixture without the port is
   * still a stop that did not happen.
   */
  async requestInterruptCommand(
    sessionId: SessionId,
    request: InterruptCommandRequest = {},
  ): Promise<{ ok: true; commandId?: string } | Refusal | { reason: 'unwired' }> {
    const session = this.deps.getSession(sessionId)
    if (!session || (session.status !== 'live' && session.status !== 'starting')) {
      return { reason: 'not_running', detail: 'session not running' }
    }
    const request_ = this.deps.contractInterrupt
    if (!request_) return { reason: 'unwired' }
    return await request_(sessionId, request)
  }

  /**
   * The reason travels back VERBATIM where the driver gave one: the chat
   * composer prints this string, and 'not_running' with the driver's own detail
   * tells an operator more than a sentence this layer invented would.
   */
  interruptRefusalReason(agentKind: AgentKind, refusal: Refusal | { reason: 'unwired' }): string {
    if (refusal.reason === 'unwired') {
      return `${this.deps.harnessName(agentKind)} is running headless and this server has no runtime connection to it, so the stop could not be delivered`
    }
    const detail = 'detail' in refusal ? refusal.detail : undefined
    return detail ? `${refusal.reason}: ${detail}` : refusal.reason
  }

  /** Apply the same cancellation when the operator used the native CLI instead
   *  of Podium's stop control. Transcript parsers normalize every harness's
   *  wording to `event: interrupt`, so delivery policy stays provider-neutral. */
  async onTranscriptDelta(
    sessionId: SessionId,
    items: readonly { event?: string }[],
  ): Promise<void> {
    if (!items.some((item) => item.event === 'interrupt')) return
    await this.cancelInterruptedDelivery(sessionId)
  }

  private async cancelInterruptedDelivery(
    sessionId: SessionId,
    includeUnattempted = false,
    sourceMessageId?: string,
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
    // The same retract as the chat's, so a stop pulls back a queued send only
    // on the daemon's word, or while no daemon has it (POD-4776).
    return (await this.retractRow(session, head)) === 'cancelled'
  }

  /**
   * RETRACT A QUEUED MESSAGE BY ITS ID (POD-4776; POD-4720 §4 rule 5).
   *
   * A row no daemon has custody of is deleted here — nothing past the server
   * ever held it, so nothing can type it — and a delivery command that was not
   * handed over yet is cancelled with it. A row a daemon holds is the daemon's
   * to withdraw: a `session.retract` machine command asks it (POD-8062), and
   * only that command's end settles the row: withdrawn, or "too late" left to
   * its own outcome. A machine that is away holds the command until it is
   * back. The server never decides on its own that a row it handed on was not
   * typed.
   */
  async retract(sessionId: SessionId, sourceMessageId: string): Promise<QueuedRetract> {
    const session = this.deps.getSession(sessionId)
    if (!session) return 'not-queued'
    const queuedRows: Promise<QueuedInboxMessage[]> = this.deps.queue.list(sessionId)
    const row = (await queuedRows).find((entry) => entry.sourceMessageId === sourceMessageId)
    if (!row) return 'not-queued'
    return await this.retractRow(session, row)
  }

  private async retractRow(session: Session, row: QueuedInboxMessage): Promise<QueuedRetract> {
    // Shells have no daemon queue: their rows are only ever the server's.
    if (session.agentKind === 'shell') {
      await this.deps.queue.delete(row.id)
      await this.withdrawn(session, row)
      return 'cancelled'
    }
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
   * The phase read here is the SERVER's `agentState`, the authority the client's
   * replica is a copy of — which is why the client no longer gates the chord on
   * its own copy of it (see `use-chat-surface.ts`).
   */
  private abortKeyFor(session: Session): string | undefined {
    const abort = this.deps.harnessInterrupt(session.agentKind)
    if (abort.quitsWhenIdle && !isAgentComputing(session)) return undefined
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
    if (parked && session.agentKind !== 'shell' && !session.resume) {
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

  /** Current FIFO position for a message-ledger row already handed to the
   * SessionInbox queue. The lookup is intentionally live so a drained head
   * immediately moves the remaining row to its honest new ordinal. */
  async queuedMessagePosition(
    sessionId: SessionId,
    sourceMessageId: string,
  ): Promise<number | undefined> {
    const queuedRows: Promise<QueuedInboxMessage[]> = this.deps.queue.list(sessionId)
    const position = (await queuedRows).findIndex((row) => row.sourceMessageId === sourceMessageId)
    return position >= 0 ? position + 1 : undefined
  }

  /** Reconstruct a lost wake intent from the durable queue after liveness proof. */
  async reconcileQueuedWake(sessionId: SessionId): Promise<void> {
    const session = this.deps.getSession(sessionId)
    if (
      !session ||
      session.archived ||
      (session.status !== 'hibernated' && session.status !== 'exited') ||
      (session.agentKind !== 'shell' && !session.resume)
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

  /** A shell drain is running for this session (POD-6160 D2f: it stays resident until it
   *  settles). An agent's rows go out as machine commands, which hold nothing here. */
  holdsWork(sessionId: SessionId): boolean {
    return this.activeDrains.has(sessionId)
  }

  /** The delivered half of a row's settlement: the ledger learns it was
   *  applied, a draft holding the same text clears, the row leaves the queue. */
  private async settleDelivered(session: Session, row: QueuedInboxMessage): Promise<void> {
    const sessionId = session.sessionId
    if (row.sourceMessageId)
      await this.deps.authorization.applied({ sessionId, sourceMessageId: row.sourceMessageId })
    await this.deps.clearDraftIfText?.({ sessionId, text: row.text })
    await this.deps.queue.delete(row.id)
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
          ? 'never-live'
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
      failure = promptFailure(row, reason, false, sentByAPerson(row) || cause === 'never-live')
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

  async drain(
    sessionId: SessionId,
    opts?: {
      justBound?: boolean
      /**
       * Called when the pass ended EARLY on a running session (`starting` or `live`): a row it
       * read still waits for something other than the daemon's report, and nothing about the
       * session may change to start the pass again. The local refresh schedules the queued
       * input retry here (POD-7916, design POD-7834 D10). Never called for an empty queue.
       */
      onEarlyEnd?: () => Promise<void>
    },
  ): Promise<void> {
    const session = this.deps.getSession(sessionId)
    if (!session || this.disposed) return
    const ended = async (complete: boolean): Promise<void> => {
      if (complete || !opts?.onEarlyEnd || this.disposed) return
      const now = this.deps.getSession(sessionId)
      if (now?.status === 'starting' || now?.status === 'live') await opts.onEarlyEnd()
    }
    // Plain-terminal shells (POD-4278) keep the raw transport below: they have
    // no driver, and chat-to-shell types into the PTY the operator is watching.
    // An agent's rows go to its machine as `session.deliver` commands (POD-8062): this only asks
    // for the next one when the session may have it, in the caller's transaction when one is
    // open (awaited: a scope left open behind the caller would outlive its commit). Nothing waits
    // for the machine and nothing is retried from memory: a refused command schedules the queued
    // input retry itself.
    if (session.agentKind !== 'shell') {
      const deliveries = this.deps.deliveries
      if (!deliveries) return
      const rebound = opts?.justBound === true
      try {
        await deliveries.ensure(sessionId, rebound ? { rebound } : undefined)
      } catch (error) {
        log.warn('the next delivery could not be created', { sessionId, err: error })
      }
      return
    }
    await ended(await this.forwardShellRows(session))
  }

  /**
   * The shell's drain: FIFO rows onto the raw transport, settled on send.
   *
   * Shells have no driver and no transcript witness — bytes onto the PTY the
   * operator is watching ARE the delivery, exactly as a controller keystroke.
   * The daemon connection and PTY bind must exist before bytes can land.
   * Disconnected input stays durable until reconnect/bind re-arms this drain.
   * A row its owner may no longer accept is removed with a refusal; accepted
   * rows are sent once and settled, with no agent-activity gate or confirmation
   * poll. Single-flight per session so concurrent re-arms cannot double-send.
   */
  /** Answers false when the pass ended early with a row still queued (see `drain`). */
  private async forwardShellRows(session: Session): Promise<boolean> {
    const sessionId = session.sessionId
    if (this.activeDrains.has(sessionId)) return false
    const generation = (this.drainGenerations.get(sessionId) ?? 0) + 1
    this.drainGenerations.set(sessionId, generation)
    this.activeDrains.add(sessionId)
    const isCurrent = (): boolean =>
      !this.disposed &&
      this.drainGenerations.get(sessionId) === generation &&
      this.activeDrains.has(sessionId) &&
      this.deps.getSession(sessionId) === session
    try {
      // A pass that stops before its read, or for want of a bound PTY, is not an early end: a
      // newer pass owns the session, or the PTY bind starts the pass again.
      for (;;) {
        if (!isCurrent()) return true
        if (!this.deps.daemon.canSendInput(sessionId)) return true
        if (session.status !== 'live' && session.status !== 'starting') return true
        const blockedReason = archivedSessionSendReason(session)
        const rows = await this.deps.queue.list(sessionId)
        const head = rows[0]
        if (!head) return true
        if (blockedReason) {
          await this.reportShellBlocked(session, head, blockedReason)
          return false
        }
        // A live menu holds the shell: bytes typed now would answer the wrong
        // question (#473). The row waits for the menu-cleared re-arm in
        // `stateChanged`, reported once so the hold is visible.
        if (session.agentState?.phase === 'needs_user') {
          await this.reportShellBlocked(
            session,
            head,
            'the agent is waiting for an answer before this input can be sent',
          )
          return false
        }
        // Held for a withdrawn credential: the row stays queued (POD-7591).
        if (this.deps.inputHeld?.(session)) return false
        // The security boundary is HERE, immediately before the daemon gateway.
        // Nothing accepted at enqueue is trusted now.
        const authorized = await this.deps.authorization.authorizeAtDrain({
          sessionId,
          principal: head.principal,
          sourceMessageId: head.sourceMessageId,
        })
        if (!isCurrent()) return false
        // A cancel can race asynchronous admission. The durable row remains the authority.
        if (!(await this.deps.queue.list(sessionId)).some((row) => row.id === head.id)) continue
        if (!authorized.ok) {
          await this.deps.queue.delete(head.id)
          await this.deps.authorization.rejected({
            queueId: head.id,
            sourceMessageId: head.sourceMessageId,
            principal: head.principal,
            reason: authorized.reason,
          })
          continue
        }
        if (!this.deps.daemon.canSendInput(sessionId)) return true
        this.sendShellText(session, {
          sessionId,
          text: head.text,
          inputOrigin: head.inputOrigin,
          principal: head.principal,
          ...(head.sourceMessageId ? { sourceMessageId: head.sourceMessageId } : {}),
        })
        await this.settleDelivered(session, head)
        if (!isCurrent()) return false
        this.deps.broadcast()
      }
    } finally {
      if (this.drainGenerations.get(sessionId) === generation) {
        this.activeDrains.delete(sessionId)
      }
    }
  }

  /** A shell row that met a session it must not be typed into. The row stays
   *  durable and visible; the failure is reported once per row. */
  private async reportShellBlocked(
    session: Session,
    head: QueuedInboxMessage,
    reason: string,
  ): Promise<void> {
    const sessionId = session.sessionId
    // REPORTED ONCE (POD-7911, design POD-7834 D3). A pass over a held row that
    // is already marked does nothing, so it never refills a composer the person
    // emptied. Otherwise the person's text goes back into an empty composer
    // first (repeat-safe, and outside the transaction: the draft write is
    // broadcast at once and runs on its own serialized edit queue), so it is
    // there when the notice is. Then the mark and the event row commit together:
    // only the pass whose mark was written notifies.
    if (head.failureReportedAt != null) return
    if (sentByAPerson(head)) await this.restoreDraft(sessionId, head)
    await this.deps.transact(async () => {
      if (!(await this.deps.queue.markFailureReported(head.id, this.deps.now()))) return
      await this.writePromptFailure(sessionId, head, promptFailure(head, reason, false, true))
    })
  }

  /**
   * Answer an interaction through the caller's delivery — in production the
   * runtime gateway's `answer`, which reaches the driver that owns the menu
   * (POD-4427). The keystroke script this method used to type lives in the
   * terminal driver now (`menuScriptFor`); the server never types menu keys.
   *
   * Admission (owner resolution, liveness, prepareSend) stays here: it is the
   * transport's gate, not the driver's.
   */
  async deliverInteractionAnswer(
    input: { sessionId: SessionId; principal: InboxPrincipalReference; writer: SessionWriter },
    deliver: () => Promise<import('@podium/protocol').InteractionAnswerOutcome>,
  ): Promise<import('@podium/protocol').InteractionAnswerOutcome> {
    const session = this.deps.getSession(input.sessionId)
    const ownerUserId = await this.deps.ownerOf(input.sessionId)
    if (!session || !ownerUserId || (session.status !== 'live' && session.status !== 'starting')) {
      return { ok: false, reason: 'expired' }
    }
    const origin =
      input.principal.kind === 'user'
        ? 'human'
        : input.principal.kind === 'agent'
          ? 'steward'
          : 'system'
    await this.deps.prepareSend(
      input.writer,
      input.sessionId,
      input.principal.attribution,
      'answer',
      origin,
    )
    if (
      this.deps.getSession(input.sessionId) !== session ||
      (await this.deps.ownerOf(input.sessionId)) !== ownerUserId ||
      (session.status !== 'live' && session.status !== 'starting')
    )
      return { ok: false, reason: 'expired' }
    const result = await deliver()
    if (result.ok)
      await this.deps.attention.answered({
        ownerUserId,
        sessionId: input.sessionId,
        attribution: input.principal.attribution,
      })
    return result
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
  ): Promise<void> {
    if (bytes.byteLength === 0) return
    const session = this.deps.getSession(sessionId)
    if (!session) return
    // Live re-auth at apply: a revoked human (or their agent) loses control here
    // rather than via a reaper (ADR 9 D5 A1 / ADR 3 D8).
    if (this.deps.authorizeDrive && !(await this.deps.authorizeDrive(principal, sessionId))) {
      if (session.terminal.controllerId === client.id) session.terminal.revokeController()
      return
    }
    if (this.deps.getSession(sessionId) !== session) return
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
    )
  }

  /**
   * Preemptive take-control (POD-1081 §3). The current controller cannot refuse;
   * rights are re-checked live against owner/grants + machine use.
   */
  async requestControl(
    principal: ClientPrincipal,
    client: ClientConn,
    sessionId: SessionId,
    geometry?: Geometry,
  ): Promise<void> {
    const session = this.deps.getSession(sessionId)
    if (!session) return
    if (this.deps.authorizeDrive && !(await this.deps.authorizeDrive(principal, sessionId))) {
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

  /**
   * Raw bytes for a shell turn: the bracketed paste plus its submit, with no
   * timers behind them (POD-4427).
   *
   * This is transport, not delivery: the same bytes a controller keystroke
   * would put on the wire, and the reason shells are exempt from the
   * never-types rule — there is no harness here to type AT, only a PTY the
   * operator is watching. One submit, sent with the paste: the delayed-CR
   * verify loop that used to follow is gone with the agent typing path whose
   * doubled characters it produced.
   *
   * THE TRUST BOUNDARY, AND IT IS CROSSED EXACTLY HERE (POD-2708).
   *
   * `injectionPayload` is the only thing on this side that puts caller text
   * inside a bracketed paste, and it cannot do so without first removing every
   * byte a shell's line discipline would read as control — so no text arriving
   * at this line can close the envelope it is about to be wrapped in, whoever
   * sent it.
   */
  private sendShellText(session: Session, input: Omit<InboxSendInput, 'writer'>): void {
    const principal = input.principal ?? SYSTEM_INBOX_PRINCIPAL
    this.sendInput(
      session,
      injectionPayload(input.text, { rawFirstTurn: false }),
      input.inputOrigin ?? 'controller',
      principal.attribution,
    )
    this.sendInput(session, '\r', input.inputOrigin ?? 'controller', principal.attribution)
  }

  private sendInput(
    session: Session,
    data: string,
    inputOrigin: ObservationInputOrigin,
    attribution: Attribution,
  ): void {
    // The daemon's activity keeper counts this input as it hands it on (POD-7679).
    // Live last-input attribution for watchers (POD-1081 §2). The durable half
    // of intentional sends remains the queue row, not this field.
    session.terminal.noteInputAttribution(attribution)
    this.deps.daemon.sendInput(session.machineId, {
      bytes: Buffer.from(data),
      sessionId: session.sessionId,
      inputOrigin,
      attribution,
    })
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
