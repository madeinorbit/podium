import type { BlobKey } from '@podium/blob-store'
import type {
  AccountId,
  ArtifactId,
  IssueId,
  IssueTree,
  IssueTreeNode,
  IssueTreeSession,
  MachineId,
  SessionId,
  SessionMeta,
  UserId,
} from '@podium/model'
import type { MetadataChange, RepoOp } from '@podium/protocol'
import type { PodiumSettings } from '@podium/runtime'
import type { EntityChangeSpec, LedgerCommitOp, LedgerCommitResult } from '@podium/sync'
import type { LinearIssue } from '../../../linear'
import type { IssueRow, SessionStore } from '../../../store'
import type { CompleteInput, CompleteResult } from '../../inference/complete'
import type { SessionFacts, SessionSeatFacts } from '../../sessions/facts'
import type { SeatFactsQuery } from '../../sessions/records'
import type { StoredSessionActivity } from '../../sessions/stored-activity'
import type { PendingUploadStore } from '../pending-uploads'

/**
 * The write-funnel face IssueService mutations run through (issue #190): the
 * write-only sites (mail, subscriptions — no publishable change) enter `run` for
 * its authorize → write ordering. Structurally satisfied by
 * {@link ../../funnel.WriteFunnel}; narrow so tests can fake it. Authorization
 * happens UPSTREAM (router / issue-commands authz) — service-level ops pass no
 * `authorize` stage of their own.
 *
 * Committed change rows are the publication boundary. The feature does not
 * perform a separate snapshot fan-out after committing.
 */
export interface IssueFunnel {
  run<T>(op: { authorize?: () => Promise<void>; write: () => Promise<T> }): Promise<T>
}

/** The write-seam change log face (#255): `commit` binds an
 *  issue write and its declared change rows into one transaction; `reconcile`
 *  diffs the full wire truth (including removes) for the derived-ripple and
 *  boot paths. Structurally satisfied by {@link @podium/sync.Ledger}; narrow
 *  so tests can fake it. */
/**
 * What an issue write commits on (ADR 12 D9, POD-6594): the writer of the command
 * that asked, or a named server origin's for the server's own issue writes. The
 * service's write methods take it per call; it never lives in the service.
 */
export type IssueWriter = Pick<IssueLedger, 'commit'>

/** The parameters of a writer-first method, after its writer. */
export type WriterRest<F> = F extends (writer: IssueWriter, ...rest: infer A) => unknown ? A : never

export interface IssueLedger {
  commit<T>(op: LedgerCommitOp<T>): Promise<LedgerCommitResult<T>>
}

/** Read-gated auto-archive window (issue #127): a done+read issue auto-archives
 *  this long after it was read. Reading starts the clock; unread issues wait. */
export const AUTO_ARCHIVE_READ_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

/** Manual unsnooze backdate (issue #133) — see `@podium/model`'s issue-stage
 *  predicates, which now hold the constant because the CLIENT paints the same
 *  backdated instant optimistically (POD-781). Re-exported here so the server's
 *  own callers keep their import path. */
export { UNSNOOZE_BACKDATE_MS } from '@podium/model'

/** One mutation on the agent-published human panel — see IssueService.panelApply. */
export type IssuePanelOp =
  | { op: 'todo-add'; text: string; itemId?: string }
  | { op: 'todo-done' | 'todo-undone' | 'todo-remove'; index?: number; itemId?: string }
  | { op: 'todo-clear' }
  | {
      op: 'artifact-add'
      itemId?: string
      path: string
      title?: string
      /** Permanent-store snapshot fields — set by panelArtifactAdd
       *  after the pull succeeded; a bare artifact-add stays a legacy path entry. */
      artifactId?: ArtifactId
      entry?: string
      files?: { path: string; size: number }[]
      sourcePaths?: string[]
      /** Set by terminal capture or user attachment creation. */
      sourceKind?: 'terminal-evidence' | 'creation-attachment'
      /** Set only by a chat upload's claim (POD-2148). */
      chatUploadId?: string
      chatUploadOwner?: UserId
    }
  | { op: 'artifact-remove'; index?: number; itemId?: string }
  /** An artifact effect's removal (POD-6420): the entry under this path (and
   *  snapshot, when given); already gone is no change. */
  | { op: 'artifact-remove'; path: string; artifactId?: ArtifactId }
  | { op: 'deferred-add'; text: string; itemId?: string }
  | { op: 'deferred-remove'; index?: number; itemId?: string }

/** One edge endpoint in a dep report: enough to render "#12 title (open, blocks)". */
export interface DepReportRef {
  seq: number
  title: string
  type: string
  closed: boolean
}

/** Per-issue dependency status inside a set (epic subtree or repo) — see depReport(). */
export interface DepReportEntry {
  id: IssueId
  seq: number
  title: string
  stage: string
  closedReason?: string | null
  priority: number
  closed: boolean
  blocked: boolean
  ready: boolean
  /** Outgoing deps: issues this one waits on. */
  deps: DepReportRef[]
  /** Incoming deps: issues waiting on this one. */
  dependents: DepReportRef[]
}

/**
 * Compact session row on an issue-tree node. Enough for an agent
 * to see sibling sessions before spawn — not a full SessionMeta.
 */
/** Inventory §2.1 #19: the definition moved to `@podium/model`
 *  (`projections/session-read.ts`) so `@podium/issue-client` can import it
 *  instead of hand-copying it as `ShowSession` (#20). Re-exported here because
 *  `IssueTreeNode` and this module's consumers name it from here — the
 *  definition moved, the import surface did not (POD-366). */
/** One node of an epic subtree payload — see tree() (issue #82).
 *
 *  DEFINED IN `@podium/model` since POD-1141, for the same reason
 *  {@link IssueTreeSession} above is: `packages/issue-client` cannot import
 *  `apps/server`, so it hand-copied this shape (inventory §3 #7, a drifted
 *  duplicate that dropped `id` and `type`). The definition moved; this module's
 *  import surface did not. */
export type { IssueTree, IssueTreeNode, IssueTreeSession }

/** Resolved metadata returned by the asynchronous spawn port. */
export interface SpawnedSessionResult {
  sessionId: SessionId
  agentId?: string
  harness?: string
  model?: string | null
  effort?: string | null
  /** The machine the session landed on. REQUIRED (POD-318): the spawn path resolves a
   *  machine before it creates anything, so a spawn result that cannot say where the
   *  work went is a spawn that did not happen. It used to be optional, and the issue
   *  workflow made up `'__local__'` when it was missing. */
  machine: string
}

/** Async read and spawn ports deliberately require promises (rule 52b).
 * This rejects synchronous implementations; callers still need behavioral
 * coverage because a promise can be inspected without awaiting its value. */
/**
 * MENTIONS IN ISSUE COMMENTS (POD-6881, credential management spec §13): the
 * comment write asks which members a body mentions, stores them on the comment,
 * and hands the ADDED ones over to be told; names an edit or a delete drops have
 * their notices resolved. Every call runs inside the comment's own transaction.
 */
export interface CommentMentionsPort {
  /** The active members `body` mentions (`@<display name>`), in text order. */
  find(body: string): Promise<UserId[]>
  /** Tell each newly mentioned member who may read the issue, except the author. */
  raise(i: {
    readonly issueId: IssueId
    readonly issueRef: string
    readonly issueTitle: string
    readonly commentId: string
    readonly authorName: string
    readonly authorUserId: UserId | null
    readonly body: string
    readonly mentioned: readonly UserId[]
  }): Promise<void>
  /** Resolve the mention notices of these members for this comment. */
  resolve(commentId: string, users: readonly UserId[]): Promise<void>
}

export interface IssueDeps {
  store: SessionStore
  /** Mentions in comments (POD-6881). Absent: comments store and raise none. */
  commentMentions?: CommentMentionsPort
  /** The resident RUNNING sessions' facts (live, starting, reconnecting):
   *  synchronous and free of I/O, for the worktree occupancy guards (POD-6160). */
  runningSessionFacts(): SessionFacts[]
  /** Every live (not deleted) session's facts, from the database (POD-6160). */
  readSessionFacts(): Promise<SessionFacts[]>
  /** A flight deck's seat candidates (POD-7431): the live sessions on these
   *  issues, with these ids or on these resume refs, as the few facts seats are
   *  selected by, without reading any session's satellites. */
  readSessionSeatFacts(query: SeatFactsQuery): Promise<SessionSeatFacts[]>
  /** One session's facts, from the database where it is not resident. */
  readSessionFactsById(sessionId: SessionId): Promise<SessionFacts | undefined>
  /** The member sessions of ONE issue, from the database (`sessionsForIssue`'s
   *  membership: its id, or a cwd in its worktree for an unattached session). */
  readSessionFactsByIssue(
    worktreePath: string | null,
    issueId: IssueId | undefined,
  ): Promise<SessionFacts[]>
  /** {@link readSessionFactsByIssue} for a set of issues, read together (POD-7036). */
  readSessionFactsByIssues(
    issues: readonly { worktreePath: string | null; issueId: IssueId }[],
  ): Promise<Map<IssueId, SessionFacts[]>>
  /** ONE session by id, without the full reader-scoped pass [POD-1646]. */
  sessionById(sessionId: SessionId): Promise<SessionMeta | undefined>
  /** The member sessions of ONE issue, WIRED [POD-1639] — for the two reads
   *  whose output carries the sessions to a client (`issues.get`, the tree).
   *  `forUser` is the reader those sessions are handed to; omitted, the read is
   *  the service's own (POD-6285). */
  listSessionsForIssue(
    worktreePath: string | null,
    issueId: IssueId,
    forUser?: UserId,
  ): Promise<SessionMeta[]>
  /** A KNOWN SET of sessions, wired [POD-2322]. The issue tree selects member
   *  ids across the whole subtree from facts, then projects only those.
   *  `forUser` as for {@link listSessionsForIssue}. */
  sessionsById(sessionIds: Iterable<SessionId>, forUser?: UserId): Promise<SessionMeta[]>
  /** Current label from MachinesService; omitted by fixtures that only know ids. */
  machineName?(machineId: MachineId): Promise<string>
  /** The server's own daemon link to a machine, for the shown session status
   *  (`shownSessionStatus`, ADR 12 D1); omitted by fixtures (not known). */
  machineOnline?(machineId: MachineId): boolean
  /** Settings as `forUser` sees them: their personal preferences on the
   *  instance's. Omitted means workspace defaults, with no member's personal
   *  overlay. Launches resolve their member through IssueStore.settingsFor. */
  getSettings(forUser?: UserId): Promise<PodiumSettings>
  /** Spawn a session in the issue's worktree. `initialPrompt` hands the agent its
   *  first prompt at spawn (argv for capable agents, draft-seed fallback otherwise —
   *  resolved inside createSession), which is the race-free way to start the work.
   *  `spawnedBy` records provenance (issue #60): issue workflow calls preserve
   *  their exact initiating session/operator when known, with `issue:<id>` as the
   *  legacy direct-service fallback. */
  spawnSession(o: {
    sessionId?: SessionId
    cwd: string
    /** Explicit issue attachment (POD-529): the workflow knows the issue, so the
     *  session must not fall back to cwd-derived attachment (or a DRAFT birth ref). */
    issueId?: IssueId
    agentKind?: string
    model?: string
    effort?: string
    accountId?: AccountId
    /** Deliberately spawn with a model slug the live catalog doesn't list. */
    forceUnknownModel?: boolean
    initialPrompt?: string
    spawnedBy?: string
    machineId?: MachineId
    ownerUserId?: import('@podium/model').UserId
    /** The agent profile the session starts from (POD-6107). */
    agentProfileId?: string
    /** The credential the start named, already resolved (`null`: none). */
    credentialId?: import('@podium/model').CredentialId | null
  }): Promise<SpawnedSessionResult>
  /**
   * The read-only half of {@link repoOp} that create uses to choose a parent branch
   * the selected repository has [POD-2065]: `revParseVerify` and `statusProbe`
   * only, routed to `machineId` — the machine that reported the issue's repo at
   * `cwd` — or, without one, to the machine that holds `cwd`. Its own member so the
   * span lint can tell it from git writes: create runs inside spans (attach
   * --subissue). Optional; without it create keeps the unprobed default.
   */
  readRepo?(
    op: Extract<RepoOp, 'revParseVerify' | 'statusProbe'>,
    cwd: string,
    args?: Record<string, string>,
    machineId?: MachineId,
  ): Promise<{ ok: boolean; output: string }>
  repoOp(
    op: RepoOp,
    cwd: string,
    args?: Record<string, string>,
    machineId?: MachineId,
  ): Promise<{ ok: boolean; output: string }>
  /**
   * The whole git state of one checkout, in ONE machine query (POD-7677; ADR 15 D5): the daemon
   * runs the shared probe over its local git. The relay always wires it. Absent (test deps): the
   * shared probe runs here over {@link repoOp}, one request per git step.
   */
  gitStateProbe?(
    target: import('@podium/model').GitProbeTarget,
    machineId: MachineId | undefined,
    /** The stamp of the state (`updatedAt`): the server's clock. */
    now: string,
  ): Promise<import('@podium/model').IssueGitState>
  /**
   * Resolve the target an unpinned machine operation would choose for cwd.
   *
   * Worktree writers call this before their first operation, persist the result,
   * and pass that same id to the operation. Undefined means no available machine;
   * production injects the daemon router's exact resolver.
   */
  resolveMachine(requested: string | undefined, cwd: string): Promise<MachineId | undefined>
  /** Pre-flight for an explicit machine pin: throws (actionable message) when the
   *  machine is offline or lacks the repo. Injected by the relay; optional so
   *  existing test deps literals stay valid. */
  requireMachineForRepo?(machineId: MachineId, repoPath: string): Promise<void>
  /**
   * Pre-flight for HOMING an issue on a machine (POD-2700): throws when the
   * machine can never hold a worktree because it runs no Podium daemon.
   *
   * Separate from `requireMachineForRepo` above because the two guard different
   * moments and must NOT be merged. That one runs at START, against a resolved
   * repo path, and refuses an offline machine — correct there, since starting
   * actually needs the daemon. This one runs when the PROPERTY is set, where
   * offline is fine (the machine may be exactly the right home once it wakes)
   * and only the durable answer is knowable. Injected by the relay; optional so
   * the existing test deps literals stay valid.
   */
  requireIssueHomeMachine?(machineId: MachineId): Promise<void>
  /**
   * Prepare a machine-pinned start (POD-1424): put the right REPOSITORY on the target
   * (resolved by repo IDENTITY, cloned on absence — POD-1386) and the right COMMITS in
   * it (bundled directly, because a local-only base is on no shared remote — POD-1405).
   * Returns the path the repository actually has on THAT machine, which is not the
   * source's: two machines have two layouts.
   *
   * The returned `startPoint` is what the target can ACTUALLY resolve — the branch name
   * when it was already there, a commit id when the objects had to be shipped, since a
   * bundle lands as objects and not as a ref.
   *
   * Optional so existing test deps literals stay valid; absent = same-machine behaviour.
   */
  prepareMachineStart?(input: {
    repoPath: string
    machineId: MachineId
    startPoint?: string
  }): Promise<{ repoPath: string; startPoint?: string }>
  /**
   * Where this repository ALREADY is on `machineId`, by identity, or null (POD-1571).
   *
   * The paths that run AFTER a start — add-session and worktree recreate — must not
   * clone anything, so they get the lookup-only resolver and keep requireMachineForRepo
   * as the refusal. Optional so existing test deps literals stay valid.
   */
  findRepoOnMachine?(repoPath: string, machineId: MachineId): Promise<string | null>
  /** Recover the exact issue branch from its recorded home. Returns the verified target commit. */
  recoverIssueBranch?(input: {
    sourceRepoPath: string
    sourceMachineId: MachineId
    targetRepoPath: string
    targetMachineId: MachineId
    branch: string
  }): Promise<string>
  /**
   * Agent profiles (POD-6107): `find` turns `--profile <name>` into an id, and
   * `launch` is the one resolver (profile, issue fields on top, first usable
   * candidate). Optional so existing test deps literals stay valid; absent =
   * issues run their own fields exactly as before.
   */
  agentProfiles?: Pick<
    import('../../agent-profiles/service').AgentProfileService,
    'find' | 'launch'
  >
  /** THE write funnel (modules/funnel): every mutation's store write + fan-out
   *  runs through it, so "durable before fan-out" holds by construction. */
  funnel: IssueFunnel
  /** The write-seam change log (#255): issue writes commit their
   *  change rows atomically with the row write; derived ripples reconcile. */
  /**
   * The issues service's OWN writer, a `server` origin (`issues.server`): the
   * boot reconciles and the server's own issue writes. A command's write never
   * uses it; it passes its writer per call.
   */
  ledger: IssueLedger
  /** Wrap a writer in the issue revision arbitration (`IssueAuthorityArbitration.wrap`). */
  arbitrate?: (writer: IssueWriter) => IssueWriter
  /** Publish-spec factory (modules/issues/publish) for the funnel's tail. */
  now?(): string
  /** The session's explicit issue attachment (issue-as-workspace), read from
   *  its record (POD-6160). Injected by the relay; optional so existing test
   *  deps literals stay valid. */
  readSessionIssueId?(sessionId: SessionId): Promise<IssueId | null>
  /** Move a session's explicit issue attachment (persist + sessions broadcast). */
  setSessionIssueId?(
    writer: IssueWriter,
    sessionId: SessionId,
    issueId: IssueId | null,
  ): void | Promise<void>
  /** Restamp a session cwd (hopscotch start onto a freshly minted worktree). */
  setSessionCwd?(writer: IssueWriter, sessionId: SessionId, cwd: string): void | Promise<void>
  /** Archive/unarchive a session (persist + sessions broadcast). Injected by the
   *  relay; optional so existing test deps literals stay valid. Used to cascade an
   *  issue archive onto its member sessions (issue #133) so archiving an issue never
   *  leaves a bare, session-less worktree row in the sidebar. */
  setSessionArchived?(
    writer: IssueWriter,
    sessionId: SessionId,
    archived: boolean,
  ): void | Promise<void>
  /** Clear a session's agent action offer. Injected by the relay;
   *  optional so existing test deps literals stay valid. Used to retire pending
   *  decisions when an issue closes (POD-290) so a delegate offer cannot keep
   *  demanding attention after the work is finished elsewhere. */
  clearSessionOffer?(writer: IssueWriter, sessionId: SessionId): Promise<void>
  /** Fired after a worktree is successfully created (POD-665) so connected clients
   *  can re-fetch repos — otherwise a freshly-started issue's worktree is invisible
   *  in every menu until reload. worktree is a per-(branch,machine)
   *  materialization the client has no other way to learn about live. Injected by
   *  the relay; optional so existing test deps literals stay valid. */
  onWorktreesChanged?(repoPath: string, machineId?: MachineId): void
  defaultRepoBranch?(repoPath: string): Promise<string>
  /**
   * Podium's own model calls (credential management §9): the composition root
   * binds `complete` with the machine transport. Absent, calls run over HTTP
   * credentials only, on this store.
   */
  complete?(i: CompleteInput): Promise<CompleteResult>
  linearSearch?(key: string, q: string): Promise<LinearIssue[]>
  /**
   * Fired after a durable closed-predicate flip so session teardown can begin.
   *
   * PROMISE-TYPED BECAUSE IT WRITES THE STORE [POD-3820]: the composition root
   * wires it to `stopClosedIssue`, which reads the issue back and stops its
   * sessions. Typed `=> void` that `async` wiring
   * was assignable anyway and the close dropped the promise mid-span — the
   * POD-3802 shape. Awaited at the call site now; the cleanup itself still
   * defers its own tail past the commit, so the close does not wait on worktree
   * work.
   */
  onIssueClosed?(input: {
    issueId: IssueId
    /** Whose sessions the close stops (POD-6287, MU-24): the human who closed
     *  it, else the task's assignee. Nobody else's. */
    closedBy: UserId
  }): Promise<void>
  /**
   * A task's assignee changed (POD-6287, design §2.2/§4.3). The composition
   * root tells both people in their inbox. Called after the write committed;
   * `by` is the member who reassigned it.
   */
  onIssueReassigned?(input: {
    issueId: IssueId
    seq: number
    title: string
    from: UserId
    to: UserId
    by: UserId
  }): Promise<void>
  /**
   * An issue came into existence, for a composition root that publishes it
   * (podium-cloud's analytics subscriber).
   *
   * The in-process twin of the `issue.created` row `create()` already appends to
   * the durable event log, called from the same line — so this is not a fresh
   * judgement about when an issue is created, it is the existing one, observed.
   * Best-effort: the call site swallows a throw.
   */
  onIssueCreated?(event: { issueId: IssueId; title: string; ownerUserId: UserId }): void
  /**
   * An issue was closed or reopened (POD-7681): the in-process twin of the `issue.closed` and
   * `issue.reopened` rows every close and reopen path appends. Called where the row is written,
   * which may be inside the write's span: a listener that writes defers itself with `afterCommit`.
   */
  onIssueClosedChanged?(event: { issueId: IssueId; closed: boolean }): void
  /**
   * A committed write changed an issue's worktree (set, moved, cleared, or the
   * issue deleted or restored with one; a deleted issue has none). Called after
   * the outermost commit, never for a write that rolled back (POD-6158, for
   * POD-6160's message routing).
   */
  onIssueWorktreeMoved?(event: {
    issueId: IssueId
    previousWorktreePath: string | null
    worktreePath: string | null
  }): void
  /**
   * A write changed where issues watch their parent branches (POD-7677): the places before and
   * after. Called after the outermost commit, never for a write that rolled back. The relay brings
   * the machines' `git-watched-refs` settings up to date.
   */
  onGitWatchChanged?(places: readonly import('../git-ref-watch').GitWatchPlace[]): void
  /** Shell lifetime verbs for the worktree-free trigger (POD-4525). The free
   *  removes the dock mapping, then parks/kills each freed shell per the same
   *  rule the stop path uses (teardown inputs with worktreeFreed true). Live
   *  session reads come from the sessions module; absent ⇒ mapping-only
   *  removal (legacy unit fixtures without a sessions wiring). Optional so
   *  existing test deps literals stay valid. */
  shellPolicy?: {
    liveSession(sessionId: SessionId):
      | {
          sessionId: SessionId
          agentKind: string
          loginHarness?: unknown
          issueId?: IssueId | null
          status: string
          lastActiveAt: string
          /** The daemon's last activity report, as stored (POD-7679). */
          activity: StoredSessionActivity
          terminal: { lastResumedAtMs: number }
        }
      | undefined
    isHeld(sessionId: SessionId): boolean
    isWatched(sessionId: SessionId): boolean
    park(sessionId: SessionId): Promise<{ ok: boolean; reason?: string }>
    kill(sessionId: SessionId): Promise<void>
  }
  /** Permanent artifact snapshot store (#441) — the server-pull
   *  snapshotter panelArtifactAdd/Remove ride. Optional so existing test deps
   *  literals stay valid; absent ⇒ legacy path-only artifact entries. */
  artifacts?: {
    transfer?: import('../artifact-store').IssueArtifactStore['transfer']
    /** Publish a staged CLI upload under a given id (POD-6420). */
    publishUpload?: import('../artifact-store').IssueArtifactStore['publishUpload']
    snapshot(o: {
      issueId: IssueId
      root: string
      machineId?: MachineId
      sourcePath: string
      extraPaths?: string[]
      /** Snapshot under this id, replacing what is there (POD-6420). */
      artifactId?: ArtifactId
    }): Promise<{
      artifactId: ArtifactId
      entry: string
      files: { path: string; size: number }[]
      sourcePaths?: string[]
    }>
    upload(o: { issueId: IssueId; filename: string; dataBase64: string }): Promise<{
      artifactId: ArtifactId
      entry: string
      files: { path: string; size: number }[]
      sourcePaths?: string[]
    }>
    /** Stream one snapshotted file back out (POD-1999) — server-local, so it
     *  answers with the owning machine offline. Null = no such stored file. */
    readStream(
      issueId: IssueId,
      artifactId: ArtifactId,
      relPath: string,
    ): Promise<{ body: ReadableStream<Uint8Array>; contentType: string; size: number } | null>
    remove(issueId: IssueId, artifactId: ArtifactId): Promise<void>
    removeIssue(issueId: IssueId): Promise<void>
    /** Move a chat upload's artifact back to `to`, its pending key — a chat
     *  upload whose task failed to launch returns to pending (POD-2148). */
    relinquish?(o: { issueId: IssueId; artifactId: ArtifactId; to: BlobKey }): Promise<void>
    /** Move a claimed chat upload's file, at `from`, in as an artifact (POD-2148). */
    adopt?(o: { issueId: IssueId; artifactId: ArtifactId; from: BlobKey; entry: string }): Promise<{
      artifactId: ArtifactId
      entry: string
      files: { path: string; size: number }[]
    }>
  }
  /** Files picked in a composer, held until a send or create claims them
   *  (POD-2148). Absent ⇒ chat uploads cannot be claimed. */
  pendingUploads?: Pick<
    PendingUploadStore,
    'meta' | 'markClaimed' | 'markUnclaimed' | 'fileKey' | 'claimedBy'
  >
}

/**
 * A row field as a CREATE input: optional, and never `null`. Absent means "use
 * the default", so admitting `null` as well would give one intent two spellings
 * — which is why this is not simply `Partial<Pick<IssueRow, K>>`. {@link IssuePatch}
 * keeps the `null`s, because clearing a field IS a patch.
 */
type CreatableRowFields<K extends keyof IssueRow> = {
  [P in K]?: NonNullable<IssueRow[P]>
}

/**
 * The create-command input, composed from {@link IssueRow} rather than restated
 * (POD-367; POD-364's inventory #5 — the drifted duplicate of the create field
 * set). {@link IssuePatch} was already the compliant reference pattern; this is
 * the same pattern for create.
 *
 * Only three groups are declared by hand, each because it is genuinely NOT the
 * row's field:
 *  - `stage` is deliberately NARROWER than `IssueRow['stage']` (a bare string):
 *    a caller may not forge proposal acceptance.
 *  - `origin` / `audience` are narrower for the same reason the row is wider —
 *    the row stores what was written, the input constrains what may be. The row's
 *    `string` typing is the drift; correcting it belongs to the aggregate work.
 *  - `startNow`, `linear` and `labels` are not row fields at all: the first is a
 *    create-time action, the second is folded into three `linear*` columns, and
 *    labels live in their own table.
 *
 * Two composed members carry create-time meaning the row's own docs do not, kept
 * here because it is about the INPUT, not the column:
 *  - `id` is the client-supplied id (optimistic UI): used verbatim instead of
 *    minting a fresh `iss_${uuid}`, so an optimistic client row reconciles onto
 *    the real issue without a swap. Absent = mint one.
 *  - `startedBySession` is stamped by the registry from the AUTHENTICATED actor
 *    and is not client-forgeable via tRPC input (ADR 3 D7 — identity comes from
 *    the transport, never the payload). Null/absent for operator creates.
 */
export interface CreateIssueInput
  extends Pick<IssueRow, 'repoPath' | 'title' | 'startedBySession'>,
    CreatableRowFields<
      | 'id'
      | 'description'
      | 'brief'
      | 'parentBranch'
      | 'defaultAgent'
      | 'defaultModel'
      | 'defaultEffort'
      | 'machineId'
      | 'priority'
      | 'type'
      | 'parentId'
      | 'draft'
    > {
  /** Client-minted id for the first session when `startNow` is true. */
  startSessionId?: SessionId
  /** Agent profile by name or id (POD-6107); stored as `agentProfileId`. */
  agentProfile?: string
  /** Internal/server-selected initial stage; callers cannot forge proposal acceptance. */
  stage?: 'proposed' | 'backlog'
  startNow: boolean
  /** Server-derived ownership and attribution; never accepted from public schemas. */
  ownerUserId?: import('@podium/model').UserId
  visibility?: import('@podium/model').VisibilityClass
  createdByActor?: string
  createdByOnBehalfOf?: import('@podium/model').UserId | null
  linear?: { id?: string; identifier: string; url: string }
  labels?: string[]
  /** Who CREATED this issue; caller-derived, default 'human' (#198). */
  origin?: 'human' | 'agent'
  /** Who this issue is FOR; agent-declared, default 'human' (#198). */
  audience?: 'human' | 'agent'
}

/** The row fields update() accepts — every mutation entry point (router, CLI/MCP
 *  registry, board drag) converges on update() with one of these. */
export type IssuePatch = Partial<
  Pick<
    IssueRow,
    | 'title'
    | 'description'
    | 'brief'
    | 'stage'
    | 'worktreePath'
    | 'branch'
    | 'parentBranch'
    | 'defaultAgent'
    | 'defaultModel'
    | 'defaultEffort'
    | 'agentProfileId'
    | 'machineId'
    | 'archived'
    | 'priority'
    | 'type'
    | 'parentId'
    | 'acceptance'
    | 'dueAt'
    | 'deferUntil'
    | 'closedReason'
    | 'supersededBy'
    | 'duplicateOf'
    | 'sortKey'
    | 'estimateMin'
    | 'needsHuman'
    | 'humanQuestion'
    | 'humanQuestionOptions'
    | 'humanQuestionAskedBy'
    | 'humanQuestionAskedAt'
    | 'humanQuestionAttribution'
    | 'coordinatorSessionId'
  >
> & {
  /**
   * An agent profile by NAME or id (POD-6107), as the CLI and the router take it;
   * `null` clears it. `update()` resolves it to `agentProfileId` before anything
   * else, so it never reaches the row.
   */
  agentProfile?: string | null
}
