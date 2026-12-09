import type { GitReader } from '../git/read'
/**
 * Session lifecycle composition types (POD-1396).
 * Hoisted from lifecycle.ts so the service file can fall under the 600-line signal.
 */

import type {
  AgentKind,
  Attribution,
  HarnessRef,
  IssueId,
  MachineId,
  MessageHeld,
  SessionId,
  TranscriptItemRef,
  UserId,
} from '@podium/model'
import type { MetadataChange, SubscriptionRegistry } from '@podium/protocol'
import type { QueueDrainAbandonedReason, RuntimeAttachmentRef } from '@podium/protocol/daemon'
import type {
  LedgerCommitOp,
  LedgerCommitResult,
  MutationLedgerPort,
  WriteScope,
} from '@podium/sync'
import type { ClientConn, ClientRegistry } from '../../gateway/client-registry'
import type { DaemonLinkKind } from '../../gateway/daemon-link-kind'
import type { SessionStore } from '../../store'
import type { EventBus } from '../bus'
import type { AttachAccessDeps } from '../credentials/attach-access'
import type { WriteFunnel } from '../funnel'
import type { DurableIssueAccessIndex } from '../issues/access-index'
import type { MachineQueryService } from '../machine-queries/service'
import type { DaemonRpcService } from '../machines/rpc'
import type { MachinesService } from '../machines/service'
import type { MemoryService } from '../memory/service'
import type { MessageWriter } from '../messages/writer'
import type { PreparedSessionInstructions } from './instructions'
import type { Session } from './session'
import type { SessionStartPorts } from './session-start'

/** Re-exported from session-shared so receipt-retention tests keep a stable site. */
export { APPLIED_MUTATIONS_MAX_AGE_MS } from './session-shared'

/** What a session write commits through: the writer of the command that asked,
 *  or of the named origin a daemon report or server job writes under (ADR 12
 *  D9, POD-6601). */
export type SessionWriter = Pick<SessionLedger, 'commit'>

/** The session service's own writers (see {@link SessionLifecycleDeps.writers}). */
export interface SessionWriters {
  /** A daemon's reports about its sessions (`sessions.daemon`). */
  readonly daemon: SessionWriter
  /** The server acting on a session after a commit (`sessions.lifecycle`). */
  readonly lifecycle: SessionWriter
  /** Live fields persisted to the feed, and the activity flush (`sessions.live`). */
  readonly live: SessionWriter
  /** Boot restores (`boot.reconcile`). */
  readonly boot: SessionLedger
}

export interface SessionLedger {
  commit<T>(op: LedgerCommitOp<T>): Promise<LedgerCommitResult<T>>
}

/** Prepared half of a cross-aggregate issue/session deletion transaction. */
export interface SessionDeletePlan {
  sessionIds: string[]
  /** Inside the issue delete's commit, with its scope. */
  write(scope: WriteScope): Promise<void>
  apply(changes: MetadataChange[], ledgerCursor: number): void
}

/** Prepared half of restoring issue-owned session tombstones. */
export interface SessionRestorePlan {
  sessionIds: string[]
  /** Inside the issue restore's commit, with its scope. */
  write(scope: WriteScope): Promise<void>
  apply(changes: MetadataChange[], ledgerCursor: number): void
}

export interface SessionLifecycleDeps {
  /** Deployment-qualified durable namespace, injected by the composition root. */
  durableLabelFor(sessionId: SessionId): string
  store: SessionStore
  /** The saved readings (POD-8050): `session.activity` is a session's terminal activity. */
  savedReadings: import('../live-readings').SavedReadings
  now(): number
  bus: EventBus
  /** Lazy source-message re-authorization; resolved on every inbox drain. */
  authorizeQueuedMessage?(messageId: string): Promise<import('./inbox').InboxAuthorizationDecision>
  /** A queued row's wake was refused or failed; the text stays for an explicit resume. */
  onWakeUnavailable?(sessionId: SessionId, reason: string): Promise<void>
  /**
   * The `database_id` of the daemon database behind this process's link to the machine, as
   * its daemon last stated it here; `undefined` while none did (POD-7957).
   */
  daemonDatabaseIdOf?(machineId: import('@podium/model').MachineId): string | undefined
  /**
   * A bound process's credential was refused when judged again (POD-7591):
   * credential health flags and stops the session when the refusal withdraws
   * its right, at once or at its next turn boundary by the refusal.
   */
  credentialAccessRefused?(
    sessionId: SessionId,
    credentialId: import('@podium/model').CredentialId,
    refusal: import('@podium/model').AccessRefusal,
  ): Promise<void>
  /**
   * Whether the session takes no input now: its own credential was withdrawn
   * and its stop has not run (POD-7591). The inbox keeps the rows queued.
   */
  credentialInputHeld?(
    sessionId: SessionId,
    credentialId: import('@podium/model').CredentialId | null,
  ): boolean
  /** Dead-letter the durable source intent after a drain-time refusal or a
   *  daemon failure; `cause` names why when the daemon said (POD-4775). */
  rejectQueuedMessage?(
    messageId: string,
    reason: string,
    cause?: import('@podium/protocol/daemon').MessageFailedCause,
  ): Promise<void>
  /** Fail every message still waiting for these sessions, with its sender's
   *  notice, inside the caller's transaction (POD-4816). `endedIssueId`: the
   *  issue is being deleted with them. */
  failMessagesToRemovedSessions?(
    /** The removal's own commit scope (POD-6602): the failures are its write. */
    scope: WriteScope,
    sessionIds: readonly SessionId[],
    opts?: { endedIssueId?: IssueId; notifyOwnersPrompt?: boolean },
  ): Promise<void>
  /** Store a spawn's task prompt as the parent session's message to the child
   *  (POD-4778); answers its id. */
  recordSpawnPrompt?(
    writer: MessageWriter,
    input: {
      parentSessionId: SessionId
      sessionId: SessionId
      text: string
      attachments?: readonly RuntimeAttachmentRef[]
    },
  ): Promise<string>
  /** Store the task a person (or a job) started a session with as the owner's
   *  message, attributed to its creator (POD-4846); answers its id. */
  recordOwnerPrompt?(
    writer: MessageWriter,
    input: {
      sessionId: SessionId
      text: string
      attribution: Attribution
      attachments?: readonly RuntimeAttachmentRef[]
    },
  ): Promise<string>
  /** Chat uploads claimed into an issue (POD-2148): the inbox stages one on
   *  the agent's machine when it forwards the row that carries it, and the
   *  send seam checks a ref names one on the session's issue. Absent = a
   *  server with no issue store; a pathless ref is then refused. */
  chatUploads?: {
    bytes(issueId: IssueId, uploadId: string): Promise<Uint8Array | 'moving' | undefined>
    /** The uploader of the chat upload the issue holds under this id;
     *  undefined when it holds none, null when the entry names nobody. */
    owner(issueId: IssueId, uploadId: string): Promise<UserId | null | undefined>
  }
  /** Send an agent's continue as a message from `system:auto-continue`, one
   *  per errored turn (POD-4846). */
  sendContinue?(
    writer: MessageWriter,
    input: {
      sessionId: SessionId
      erroredTurn: string
    },
  ): Promise<{ ok: boolean; reason?: string }>
  /** The message is about to become this session's input: record the hand-off
   *  and answer whether it may still be handed on (POD-4776). */
  handOffQueuedMessage?(
    /** The send's own writer (POD-6602): the hand-off is part of its write. */
    writer: SessionWriter,
    messageId: string,
    sessionId: SessionId,
  ): Promise<boolean>
  /** Advance the source intent only after queued input crosses into the PTY. */
  confirmQueuedMessageApplied?(messageId: string, sessionId: SessionId): Promise<void>
  /** The daemon proved late that a message it had reported unconfirmed
   *  landed (POD-4840): `unknown` → `confirmed`, nothing else moves. */
  confirmQueuedMessageLate?(messageId: string, sessionId: SessionId): Promise<void>
  /** The daemon proved late that a message it had reported unconfirmed is not
   *  in the agent's conversation (POD-4887): → `failed` with that cause. */
  failQueuedMessageLate?(
    messageId: string,
    sessionId: SessionId,
    reason: string,
    cause: import('@podium/model').NotInConversationCause,
  ): Promise<void>
  /** The agent program took the message and has not recorded it yet
   *  (POD-4886): → `accepted`, forward only, with how it holds it. */
  noteQueuedMessageAccepted?(
    messageId: string,
    sessionId: SessionId,
    held: MessageHeld,
  ): Promise<void>
  /** How the program holds the message, as last reported (POD-4886). */
  queuedMessageHeld?(messageId: string): Promise<MessageHeld | undefined>
  /** Record which entry in the agent's history the message became (POD-4774). */
  nameQueuedMessageEntry?(
    messageId: string,
    sessionId: SessionId,
    transcriptItem: TranscriptItemRef,
  ): Promise<void>
  /** Record an exact driver-id history match even if the message already failed. */
  reportQueuedMessageIdMatch?(
    messageId: string,
    sessionId: SessionId,
    proof: { transcriptItem: TranscriptItemRef; harnessRef: HarnessRef },
  ): Promise<void>
  /** Keep the agent program's own ids for the message (POD-4841). */
  keepQueuedMessageHarnessIds?(
    messageId: string,
    sessionId: SessionId,
    harnessRef: HarnessRef,
  ): Promise<void>
  /** Record that the queued input's bytes reached the CLI, which is short of
   *  delivery: the agent takes it at its own turn boundary (POD-1242). */
  noteQueuedMessageInjected?(messageId: string, sessionId: SessionId): Promise<void>
  /** The queued input was handed on and its fate is lost — a forward timeout,
   *  or the daemon could not prove it landed. Recorded `unknown` (POD-4775). */
  noteQueuedMessageUnconfirmed?(
    messageId: string,
    sessionId: SessionId,
    reason: string,
  ): Promise<void>
  /** Persist the sender-facing correction when a driver queue abandons delivery. */
  queueDrainAbandoned?(input: {
    sessionId: SessionId
    turnIds: readonly string[]
    reason: QueueDrainAbandonedReason
  }): Promise<void>
  /** The queued row was withdrawn before it was typed, on the daemon's word or
   *  because no daemon ever had it (POD-4776): the message is `cancelled`. */
  interruptQueuedMessage?(messageId: string): Promise<void>
  /** The daemon answered a retract: it had already started typing (POD-4776). */
  noteQueuedMessageTyping?(messageId: string, sessionId: SessionId): Promise<void>
  /** Cancel the named operator chat message, or the newest one when a native
   *  terminal interrupt has no chat-side message id. */
  interruptPendingMessage?(sessionId: SessionId, messageId?: string): Promise<void>
  /**
   * FRAMEWORK IDEMPOTENCY (POD-382): the composition root's ONE
   * `MutationLedger`. Threaded through rather than constructed here — the service
   * owns no dedup of its own since `withMutation` was deleted, and a
   * service-built ledger would be a second in-flight map over one durable table.
   *
   * Optional so the ~40 test fixtures that build a bare service literal keep
   * compiling; absent means a private ledger over the same store, which is
   * behaviourally identical for the synchronous session-state writes that reach it and
   * is the only path that can be reached without the composition root.
   */
  mutations?: MutationLedgerPort
  /** THE write funnel (modules/funnel): every broadcast pipeline ends in its
   *  fan-out tail; session deltas ride its ordered pipe via the ledger bridge. */
  funnel: WriteFunnel
  /**
   * THE SESSION SERVICE'S WRITERS, ONE PER DECLARED ORIGIN (ADR 12 D9, POD-6601;
   * `write-contexts.ts`). A write a command makes is made with that command's
   * writer, passed per call; these are the service's own accounts.
   */
  writers: SessionWriters
  /**
   * THE GATEWAY's client connection set (POD-390). Threaded in rather than
   * constructed here: the mux owns the lifecycle, and a service-built registry
   * would be a second connection set.
   *
   * Optional for the same reason `mutations` is — the ~40 test fixtures that
   * build a bare service literal keep compiling, and absent means a private
   * registry that only this service can reach (no socket can ever enter it), the
   * client-plane mirror of the daemon mux's in-process peer form.
   */
  clients?: ClientRegistry
  /** The gateway's ONE routing registry, shared by the feed and room stream. */
  subscriptions: SubscriptionRegistry
  /** Shared live-session registry, constructed before every reader. Lifecycle
   * remains its sole mutation owner. */
  sessions?: Map<SessionId, Session>
  /**
   * WHICH PARKED SESSIONS STAY IN MEMORY (POD-6160, `residency.ts`). Parked
   * sessions nothing uses are evicted unless `evictParked` is false.
   */
  residency?: { evictParked?: boolean; sweepIntervalMs?: number }
  machines: MachinesService
  /**
   * The server's judgement of each connected daemon's connection (credential
   * management §8), `registry.daemonLinks.daemonLinkKind`. Absent: no daemon
   * reads as connected, so a vault credential is refused, never sent.
   */
  daemonLinkKind?(machineId: MachineId): Promise<DaemonLinkKind | undefined>
  /**
   * Issues the token a session on a type Podium renews runs on (the ChatGPT
   * plan keeper, epic Task 15). Absent: such a credential is refused.
   */
  issueToken?: AttachAccessDeps['issueToken']
  rpc: DaemonRpcService
  readRepo: GitReader
  /** Machine queries (POD-8022): a machine's home folder for a checkout it lacks. */
  machineQueries: Pick<MachineQueryService, 'ask'>
  /** Start-path notification; the propagation service decides whether login is needed. */
  onSpawnTargetLogin?(input: {
    machineId: MachineId
    agentKind: AgentKind
    ownerUserId: UserId
  }): void
  memory: MemoryService
  /** Live repository-backed issue access; re-read on every apply and replay. */
  issueAccess: DurableIssueAccessIndex
  /** One issue's installed projection, read by key from the durable authority
   *  (POD-6156): what auto-archive checks a parent against. */
  installedIssueProjection(
    issueId: string,
  ): Promise<{ id: string; parentId?: string | null } | undefined>
  /** POD-665: a worktree appeared/vanished out from under connected clients —
   *  nudge them to re-fetch repos. Raw invalidation, no payload. */
  onWorktreesChanged(repoPath: string, machineId?: MachineId): void
  /**
   * A repo registry write of the server's own (a handoff's clone on its
   * target), committed with the logical repo's record (POD-6770). Absent in
   * fixtures with no feed: the write then runs bare.
   */
  commitRepoWrite?<T>(write: () => Promise<T>): Promise<T>
  /** Prepare every registered source of machine-authored context before spawn.
   * Providers commit side effects only after the session row + command exist. */
  instructionsForStart(input: {
    sessionId: SessionId
    cwd: string
    agentKind: AgentKind
    issueId?: IssueId
    workflowRevisionId?: string
    agentProfileId?: string
    existingOnly?: boolean
    ownerUserId?: UserId
  }): Promise<PreparedSessionInstructions>
  /** Agent-profile launch resolver (POD-6107); absent = profiles are ignored. */
  agentLaunch?: SessionStartPorts['agentLaunch']
  /** The draft task an agent started outside every task joins; absent = none. */
  draftForStart?: SessionStartPorts['draftForStart']
  discardUnlaunchedDraft?: SessionStartPorts['discardUnlaunchedDraft']
  /** A session's owner's start record on its task (POD-6290); absent = none. */
  recordIssueParticipation?: SessionStartPorts['recordIssueParticipation']
  /** The owner's use of the machine at a first start (POD-7758); absent = not checked there. */
  ownerMayUseMachine?: SessionStartPorts['ownerMayUseMachine']
  /**
   * Hand a session's newest live reading to the topic routing (POD-6764):
   * `session.terminalState` or `session.condition`. Dropped when nobody holds
   * the key. Absent in unit fixtures without the stream plane.
   */
  publishSessionLive?(
    kind: 'session.terminalState' | 'session.condition',
    sessionId: SessionId,
    value: unknown,
  ): void
  /**
   * Join/leave the session presence room when a PTY attaches or detaches so
   * occupancy and attach stay one mechanism (POD-1081 §5).
   */
  sessionRoomJoin?(client: ClientConn, sessionId: SessionId): Promise<boolean>
  sessionRoomLeave?(client: ClientConn, sessionId: SessionId): void
}
