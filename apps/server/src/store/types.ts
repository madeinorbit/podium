/**
 * Row/domain types shared by the per-aggregate repositories (store/*.ts) and
 * re-exported from `../store` so existing importers keep working.
 */

import type {
  AccountId,
  AgentRuntimeState,
  Attribution,
  CredentialId,
  Geometry,
  HarnessRefEntry,
  IssueId,
  IssueJoinVia,
  LaunchPostureReport,
  MachineId,
  MachinePresenceSource,
  MachineServiceAssignment,
  MachineServiceReport,
  MessageDeliveryStatus,
  MessageHeld,
  PinKind as ModelPinKind,
  RepoId,
  SessionId,
  SessionMeta,
  SuperagentTurnFailureWire,
  ThreadId,
  TranscriptItemRef,
  UpdateChannel,
  UserId,
  VisibilityClass,
} from '@podium/model'
import type {
  ObservationProvider,
  SessionObservationCheckpointV1,
  SessionPosture,
} from '@podium/protocol'
import type { MessageFailedCause } from '@podium/protocol/daemon'

/** ALIASES @podium/model's PinKind (POD-380). The three literals had four
 *  declarations — here, router.ts, the presence contract and the model family — and
 *  a set of literals is exactly the kind of vocabulary that drifts silently when one
 *  copy gains a member. L0 owns it; this is the name the server reads it by. */
export type PinKind = ModelPinKind

/** sessionId → snooze deadline. `null` = until next message; ISO = timed. */
export type SnoozeMap = Record<string, string | null>

/** One agent action offer — decoded from the `offers` row. */
export interface OfferRecord {
  message: string
  actions: { label: string; prompt: string; input?: boolean }[]
  /** Issue-artifact paths the offer names as evidence [POD-120]; absent = none. */
  artifacts?: string[]
  createdAt: string
}
/** sessionId → its live offer. */
export type OfferMap = Record<string, OfferRecord>

export type SessionStatusPersisted = 'starting' | 'live' | 'hibernated' | 'exited'
export type SessionDeletionSource = 'issue' | 'standalone'

/** Capabilities reported with the last measured driver binding; absence is unknown. */
export type SessionDriverCapabilities = Pick<SessionMeta, 'configureFields' | 'attachKinds'>

/** Durable observer lease plus the last accepted causal checkpoint. */
export interface ObservationLeaseRecord {
  sessionId: SessionId
  provider: ObservationProvider
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  providerSessionId: string | null
  bindingVersion: number
  observationGeneration: number
  checkpoint: SessionObservationCheckpointV1 | null
  updatedAt: string
}

export interface TerminalCandidateFacts {
  schemaVersion: 1
  sessionId: SessionId
  terminalTransitionId: string
  terminalTurnEpoch: number
  provider: ObservationProvider
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  providerSessionId: string | null
  bindingVersion: number
  observerGeneration: number
  providerCursor: import('@podium/protocol').ProviderCursor
  lastLiveReceiptAt: string | null
  lastTransitionId: string | null
  lastActiveAt: string
  lastInputAtMs: number
  lastOutputAtMs: number
  lastResumedAtMs: number
  inputCount: number
  outputCount: number
  activityCount: number
  queuedInputCount: number
  pendingMessages: Array<{
    id: string
    deliveryStatus: string
    deliveredAt: string | null
    injectedAt: string | null
    ackedBy: string | null
  }>
  autoContinueActive: boolean
  /**
   * Work that would genuinely be LOST if the process were parked. A composer
   * draft and a posted offer are neither: both are durable session rows that
   * survive hibernation and are restored on revival, and an offer is what an
   * agent posts at the END of a turn — treating either as active work made
   * every offering session permanently unhibernatable, and made every
   * keystroke in the composer invalidate the proof (POD-1879).
   */
  activeWork: {
    nativeSubagentCount: number
    nativeSubagentIds: string[]
    awaitingSubagents: boolean
    childSessions: Array<{ sessionId: SessionId; status: string; activityCount: number }>
    queueDrainActive: boolean
  }
  resumable: boolean
  machineId: MachineId
}

export interface TerminalCandidateRecord {
  facts: TerminalCandidateFacts
  firstLivePollSequence: number
  lastLivePollSequence: number
  confirmedAt: string | null
  consumedAt: string | null
  updatedAt: string
}

/**
 * WHETHER A LAUNCH EVER HAD A NATIVE CONVERSATION (POD-2392).
 *
 * A resume ref answers "is one known NOW". Recovery needs "was there EVER one",
 * because those diverge in both directions: a harness that dies before opening
 * a thread never acquires a ref, and a session that loses an identity-collision
 * arbitration has its ref taken away (`SessionBindingReceipts`) while its
 * conversation goes on existing.
 *
 * `'never'` is stamped at mint and promoted to `'bound'` — one way, never back —
 * at the first evidence of a conversation. `undefined` is the third state and it
 * is load-bearing: a row written before the fact existed makes NO claim, and is
 * never read as `'never'`.
 */
export type ConversationBinding = 'never' | 'bound'

/** One persisted session row. camelCase mirror of the snake_case `sessions` table. */
export interface SessionRow {
  id: SessionId
  /** Immutable human owner; optional only at legacy adapter boundaries. */
  ownerUserId?: UserId
  agentKind: string
  /** Resolved launch configuration captured on the session at spawn. */
  model?: string | null
  effort?: string | null
  /** The model/effort last asked for at RUNTIME through `sessions.configure`
   *  (POD-3081). Null = nobody changed it, and the launch pair above is the
   *  requested one. See the schema column for why this is durable and the
   *  OBSERVED pair is not. */
  requestedModel?: string | null
  requestedEffort?: string | null
  /** Account selection, not credential material. */
  accountId?: AccountId | null
  credentialId?: CredentialId | null
  /** What the harness reported it authenticated with (credential management §9). */
  effectiveAuth?: import('@podium/model').EffectiveAuth | null
  /** The harness answered on another identity than `credentialId` names. */
  credentialMismatch?: import('@podium/model').CredentialMismatch | null
  /** Harness authenticated by this shell; null for every ordinary session. */
  loginHarness?: import('@podium/model').HarnessAgent | null
  cwd: string
  title: string
  /** Curated display name; null = derive from title. Written by a human OR by the
   *  agent naming its own session (#490) — `nameSource` says which. */
  name: string | null
  /** WHO wrote `name` (#490): 'user' = a human (web rename / superagent rename tool)
   *  — an agent may NEVER overwrite it; 'agent' = self-named (it may re-title itself);
   *  null/absent = nobody named it (also every row from before the column existed). */
  nameSource?: 'user' | 'agent' | null
  originKind: 'spawn' | 'resume'
  /** NOT a branded `ConversationId`, and deliberately so — POD-362 branded this
   *  and reverted it on evidence. This column holds the HARNESS-NATIVE
   *  conversation id: `session.ts#toRow` writes `origin.conversationId`, which
   *  `entities/session.ts` documents as the native id that is unbranded BY
   *  DECISION (a native id has no brand; and the `?? ''` default means a `.min(1)`
   *  schema could not hold it either). The stable Podium `ConversationId` is a
   *  DIFFERENT FACT and lives on `conversationPodiumId`. Type-identical, encodes
   *  identically, different id space. */
  /** UNBRANDED BY DECISION: the harness-native conversation id, not Podium's stable ConversationId. */
  conversationId: string | null
  resumeKind: string | null
  resumeValue: string | null
  /**
   * The driver the daemon DECIDED on for this session (POD-2290 round 2).
   *
   * Not the bound one: `driverId` belongs to a live handle and is transient by
   * design, while this is the decision reported before the launch and is
   * therefore a fact about how the session was started. Persisting it is what
   * lets a server restart rehydrate a headless row still knowing it has no
   * terminal — without it the row comes back unbound and family-unknown,
   * which the panel reads as "assume a terminal" and renders as the original
   * bug's dead pane.
   *
   * `null` = a row from before this column, or one whose daemon never reported
   * a selection. Never backfilled.
   */
  selectedDriverId?: string | null
  /** Concrete per-session driver preference, preserved independently of fallback. */
  requestedDriverId?: string | null
  boundDriverId?: string | null
  boundDriverCapabilities?: SessionDriverCapabilities | null
  /** Stored session facts the record projects (POD-6764): the daemon's last
   *  bind report, the transcript tail's last sightings, a move in flight. */
  agentState?: AgentRuntimeState | null
  agentColor?: string | null
  observedModel?: string | null
  observedEffort?: string | null
  /** The harness-reported mode and the last launch's applied terms (POD-6858). */
  observedMode?: string | null
  launchPosture?: LaunchPostureReport | null
  handoffTargetMachineId?: MachineId | null
  /** Did this launch EVER have a native conversation — see {@link ConversationBinding}.
   *  Absent/null = the row predates the fact and makes no claim either way. */
  conversationBinding?: ConversationBinding | null
  status: SessionStatusPersisted
  exitCode: number | null
  /** Daemon-reported reason a spawn never started; null for ordinary exits. */
  spawnFailure?: string | null
  durableLabel: string
  /** Last authoritative PTY grid. Optional only for legacy/test callers; repository
   * reads always materialize the migration defaults when no valid values exist. */
  geometry?: Geometry
  createdAt: string
  lastActiveAt: string
  /** Stored publication value, returned by reads; upserts always take exact lastActiveAt. */
  publishedLastActiveAt?: string
  /** Completed working/compacting time in milliseconds; absent for legacy rows. */
  workingMsTotal?: number | null
  inputCount?: number
  outputCount?: number
  activityCount?: number
  /** Last PTY output frame (ISO); null = none recorded. Hibernation signal only — not recency. */
  lastOutputAt: string | null
  /** Last controller input — any keys/mouse/paste (ISO); null = none. Hibernation signal only. */
  lastInputAt: string | null
  /** Last resume/resurrect (ISO); null = never. Hibernation signal only. */
  lastResumedAt: string | null
  /** WHO created the session (issue #60): 'user', 'issue:<id>', 'superagent:<threadId>', …
   *  null/absent = legacy row from before the field existed. Optional (like machineId)
   *  so pre-#60 row literals stay valid. */
  spawnedBy?: string | null
  /** THE ATTRIBUTION PAIR — who created this session and for whom (ADR 9 D5 A3,
   *  POD-1516). The model's one `Attribution` schema, stored across
   *  `created_by_actor_kind` / `created_by_actor_id` / `created_by_on_behalf_of`.
   *
   *  OPTIONAL, and absent means NO PAIR WAS EVER RECORDED — a row written before
   *  the columns existed. It never means "not evaluated": the spawn path stamps
   *  it unconditionally, so no live write can produce an absence. Distinct from
   *  `spawnedBy` above, which carries at most the ACTOR half and often only its
   *  role, and from `ownerUserId`, which is who the session BELONGS to. */
  delegation?: import('@podium/model').SessionDelegation
  createdBy?: Attribution
  archived: boolean
  /** The Concertmaster mark (POD-7211). Optional so existing row literals stay
   *  valid; absent = an ordinary session. */
  concertmaster?: boolean
  /** The title is locked against the prompt-title fallback (POD-7671). Absent = unlocked. */
  titleLocked?: boolean
  /** Kanban column on the home board; null = unsorted. */
  workState: string | null
  /** The machine this session runs on. REQUIRED (POD-318): the server knows the host
   *  machine's minted id before it writes the first row, so there is no honest moment
   *  at which a durable session exists without one. It was optional while the column
   *  had a `'__local__'` default to manufacture — that default is gone. */
  machineId: MachineId
  /** True for a headless harness session (no PTY; superagent-driven turns).
   *  Optional so pre-existing row literals stay valid; absent = false. */
  headless?: boolean
  /** Explicit issue attachment (issue-as-workspace). null/absent = unattached
   *  (legacy / shells) — cwd-derived worktree grouping applies. */
  issueId?: IssueId | null
  /** BIRTH issue for the permanent human-facing nice name (#474). Set once at
   *  naming time and never changed — re-attaching to a different issue does NOT
   *  rename. null/absent = named in the DRAFT namespace (see refDraft). */
  refIssueId?: IssueId | null
  /** Column letter allocated within refIssueId (`A`, `B`, … `POD-13-A`). */
  refLetter?: string | null
  /** Per-repo DRAFT ordinal for a truly issueless session (`POD-DRAFT-3`). */
  refDraft?: number | null
  /** Durable terminal-transition metadata for completion decay. */
  stoppedAt?: string | null
  /** The four-value column vocabulary. `oom` is NOT one of them — it is derived
   *  from {@link SessionRow.oomKilledAt} on the way back in, because widening
   *  the CHECK would mean a table rebuild (see the store's write path). */
  stopReason?: 'self' | 'parent' | 'forced' | 'exited' | 'oom' | null
  /** Event time of the last kernel OOM kill observed in this session's scope
   *  (POD-2413), or null where none was. */
  oomKilledAt?: string | null
  /**
   * The lifecycle as desired state (ADR 12 D5 E1, POD-6356). Optional on the
   * type so a hand-built row means "nothing recorded": revision and observed
   * revision 1, no intent, nothing pending. Every row a Session writes has it.
   */
  lifecycle?: SessionLifecycleRow
  /** OPTIONAL workflow-coordination pass-through metadata (#285 via #237
   * ): stamped at spawn/assignment by an external
   *  coordinator, never interpreted by the substrate. Parent linkage rides
   *  spawnedBy ('session:<id>') — deliberately NOT duplicated here. */
  workflowRunId?: string | null
  workflowStepId?: string | null
  /** The agent profile the session started from (POD-6107). */
  agentProfileId?: string | null
  /** Issue-lifecycle tombstone. Tombstoned rows are excluded from active session loads. */
  deletedAt?: string | null
  /** User-facing path that created the tombstone. */
  deletionSource?: SessionDeletionSource | null
  /** The issue deletion that produced this tombstone. Kept separate from issueId
   *  because cwd-derived member sessions may not have been explicitly attached. */
  deletedByIssueId?: IssueId | null
}

/** The columns of a session a flight deck selects its seats by (POD-7431). */
export interface SessionSeatRow {
  id: SessionId
  agentKind: string
  issueId: IssueId | null
  resumeKind: string | null
  resumeValue: string | null
  headless: boolean
  archived: boolean
  status: SessionStatusPersisted
  refIssueId: IssueId | null
  refLetter: string | null
  refDraft: number | null
  cwd: string
  machineId: MachineId
}

/** One row of the machines table (token_hash is internal — not included here). */
export interface MachineRecord {
  supersededBy?: MachineId | null
  revokedAt: string | null
  harnessVersions?: import('@podium/model').MachineHarnessVersion[]
  id: MachineId
  name: string
  hostname: string
  createdAt: string
  lastSeenAt: string
  /** Whether onboarding marked this host as Podium-managed. */ podiumManaged: boolean
  /** Parsed machines.inventory_json (#222); absent until the daemon reports
   *  (or when the stored blob fails to parse — defensive). */
  inventory?: import('@podium/model').Inventory
  /**
   * PER-MACHINE PIN, or `null` for "follow the fleet default" (POD-1882).
   * PRESENT-AND-NULL: absent must not masquerade as answered.
   */
  updateChannelOverride: UpdateChannel | null
  appVersion: string | null
  wireSchemaDigest: string | null
  installKind: string | null
  deliveryCaps: string[]
  presenceSource: MachinePresenceSource | null
  assignmentEvidence: { version: 1; source: string; requestId: string } | null
  availability: { epoch: string; server: boolean; daemon: boolean; supervisor: boolean } | null
  serviceAssignment: MachineServiceAssignment
  serviceReport: MachineServiceReport | null
  buildReportedAt: string | null
  /** Compatibility projection derived from desired assignment. */
  components: import('@podium/model').MachineComponent[] | null
}

/**
 * One row of the `issues` table (camelCase mirror; `blockedBy` stored as JSON text).
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS HAND-WRITTEN, AND WHAT NOW BRIDGES IT — inventory §3 #2.
 * ---------------------------------------------------------------------------
 *
 * This is R3: the encoding, not the vocabulary. It is bridged to R1 by the ONE
 * documented `toStorage` / `fromStorage` pair in `./issue-storage.ts` (ADR 4
 * §4.1), landed by POD-1151 — which is what the analysis below (measured at
 * POD-1141) asked for. Read that file before changing a member here: adding a
 * column without a mapping is what the pair exists to make impossible, and
 * `issue-storage.test.ts` is what fails when you do.
 *
 * A `Pick` of the aggregate does not typecheck, and neither does a mapped-type
 * derivation, because the divergence is not a uniform transform:
 *
 *   - `stage`, `type` are `string` here, `IssueStage` / `IssueType` enums on the
 *     group — the row deliberately stores unvalidated text.
 *   - `panel` is `string | null` here (RAW JSON), `IssuePanel` (an object) there.
 *   - the aggregate RENAMES three facts this row predates: `blockedBy` ->
 *     `blockedByNotes`, `origin` -> `intentOrigin`, `draft` -> `isDraftVessel`.
 *   - `description` is a plain string here and an `IssueDocuments`
 *     op-stream document there.
 *   - optionality is historical, not derivable: `linearId: string | null` is a
 *     required key while `brief?: string | null` is optional, for no reason a
 *     transform could infer.
 *
 * A per-key transform table encoding all of that would be as long as this
 * interface and harder to read — a restatement in a worse form, not a deletion
 * of one. And it would protect nothing: a mapped type is checked structurally,
 * so it cannot notice two type-identical members being DIFFERENT FACTS.
 *
 * So the answer was the mapper, and it exists: `StoredIssue` in
 * `./issue-storage.ts` composes the R1 side from `IssueAggregate` (every retained
 * key is the SHARED SCHEMA INSTANCE, asserted with `toBe`), and the pair maps it
 * to and from this shape PER KEY. Its callers are `IssueService.toWire` (which
 * decodes a row once and projects R1 -> R4, instead of performing every split
 * inline) and `IssueService.create` (which builds R1 and encodes once).
 *
 * WHAT THIS ROW STILL IS THAT R1 IS NOT, and who owns closing it:
 *   - `readAt` / `tuckedAt` / `pinned` are GONE (POD-1076). They are per-user
 *     state and now live in `issue_user_state` keyed `(userId, issueId)` (the
 *     pin in `pins` since POD-6692), read
 *     back as {@link StoredIssueUserState}. The aggregate's `registry.test.ts`
 *     fails if one reappears on R1, and `per-user-singletons` counts it if one
 *     reappears here.
 *   - `repoPath` is DERIVED (inventory D-1) and lives on `IssueDerived`.
 *   - there is no column for `owner`, `visibility`, `createdBy`,
 *     `lastLifecycleActor` or the `attribution` half of the needs-human `asked`
 *     group. POD-1075 owns those; `docs/multi-user-readiness.md` is explicit that
 *     they are a table migration plus a wire change plus a replica migration.
 *
 * Until BOTH land, `IssueAggregate` cannot be the service's in-memory type —
 * `Map<string, IssueRow>` in `service/core.ts` reads all four of the excluded
 * classes. That is a measured blocker, not a deferral.
 *
 * THE MUTANT THAT PROVES THE PAIR, and its result: swapping `origin` and
 * `audience` in `toStorage` (both `string`, both 'human' | 'agent', type-
 * identical and byte-identical — the class no golden fixture can see) reddens
 * "round-trips intentOrigin and audience to their OWN columns". Re-derive the
 * pattern from the current file before re-running it.
 */
export interface IssueRow {
  id: IssueId
  /** Immutable accountable ownership; optional only at legacy adapter boundaries. */
  ownerUserId?: UserId
  visibility?: VisibilityClass
  createdByActor?: string
  createdByOnBehalfOf?: UserId | null
  repoPath: string
  /** Stable repo identity (#74/#164) — the issue's repo KEY: repo-scoped reads
   *  and seq allocation key on it (UNIQUE(repo_id, seq)). repoPath remains the
   *  display/lookup attribute maintained by the repo registry. Nullable only as
   *  defense in depth (the boot heal re-fills NULLs; every write resolves it). */
  repoId?: RepoId | null
  seq: number
  title: string
  description: string
  /** Agent-facing technical handoff, separate from the human summary. */
  brief?: string | null
  stage: string
  worktreePath: string | null
  branch: string | null
  parentBranch: string
  defaultAgent: string
  defaultModel: string
  defaultEffort: string
  /** Agent profile under the three fields above (POD-6107); null = none. */
  agentProfileId?: string | null
  /** Machine (daemon) this issue's agents run on; null = pick by repo affinity. */
  machineId?: MachineId | null
  linearId: string | null
  linearIdentifier: string | null
  linearUrl: string | null
  /** Report input only. Durable state lives in issue_panel_states. */
  activityNotes: string | null
  notesUpdatedAt: string | null
  suggestedStage: string | null
  suggestedReason: string | null
  /** LLM-authored soft-dependency notes (assistant digest — IssueService.
   *  refreshAssistant writes the model's output here): free-form strings,
   *  often BRANCH names rather than issue ids, surfaced verbatim on the wire.
   *  NOT the dependency graph — real edges live in issue_deps. Audited for
   *  #164 step 4: still actively written/read, so the column stays (stored as
   *  JSON text, normalized to a clean string[] on write). */
  blockedBy: string[]
  dependencyNote: string | null
  prUrl: string | null
  createdAt: string
  updatedAt: string
  archived: boolean
  /** Per-entity revision (ADR 2 D3) — authority-assigned, monotonic, bumped on
   *  every accepted write. ASSIGNED BY {@link IssuesRepository.upsertIssue},
   *  never by a caller: it writes the next value onto the row it is given, so a
   *  projection taken AFTER the write (toWire) carries the committed token and
   *  one taken before carries a stale one. Optional so pre-existing row literals
   *  stay valid; a row that has never been written has no revision yet. */
  revision?: number
  /** Soft-delete tombstone. The row and its tracker history remain recoverable. */
  deletedAt?: string | null
  priority: number
  type: string
  /** The legacy free-text assignee label (POD-6287); the assignee is `ownerUserId`. */
  assignee: string | null
  parentId: IssueId | null
  acceptance: string | null
  dueAt: string | null
  deferUntil: string | null
  closedReason: string | null
  /** When the closed-predicate last flipped true; null while open. */
  closedAt: string | null
  /** The member whose close this is (POD-6287); see the column. Storage-only. */
  closedByUserId?: UserId | null
  /** ISO time Podium's own `merge --ff-only` landed this branch [POD-1085].
   *  An OBSERVED EVENT, not a verdict re-derived from history: a later rebase of
   *  the landing branch destroys ancestry, and destroys it for every branch that
   *  landed before it. This survives. Optional so pre-existing row literals stay
   *  valid; null/absent = never landed BY US, which is not the same as never
   *  landed — hand-merges still fall through to the ancestry check. */
  landedAt?: string | null
  /** Branch tip `landedAt` merged — audit/repair evidence, not the live check. */
  landedSha?: string | null
  supersededBy: IssueId | null
  duplicateOf: IssueId | null
  /** Manual order (POD-168): fractional sort key, ascending = top of the row's
   *  sibling scope. Optional so pre-existing row literals stay valid; null/
   *  absent = legacy row (sorts after keyed siblings). */
  sortKey?: string | null
  estimateMin: number | null
  needsHuman: boolean
  humanQuestion: string | null
  /** Structured suggested answers for `humanQuestion` (issue #53) — the Tray's
   *  answer chips. Optional so pre-existing row literals stay valid; null/absent
   *  = free-form question (no chips). */
  humanQuestionOptions?: string[] | null
  /** sessionId of the agent session that asked (issue #53); null/absent =
   *  unattributed (legacy flag or non-session caller). */
  humanQuestionAskedBy?: SessionId | null
  /** ISO time the needs-human flag was raised (issue #53). */
  humanQuestionAskedAt?: string | null
  humanQuestionAttribution?: Attribution | null
  /** Report/import input only; never stored on the issue row.
   *  Optional so pre-existing row literals (tests, ingest) stay valid; absent = none. */
  panel?: string | null
  /** Whose intent this issue captures ('human' | 'agent'). Optional so pre-existing
   *  row literals stay valid; absent = 'human'. */
  origin?: string
  /** Who this issue is FOR ('human' | 'agent') — parallel to origin (#198). 'human'
   *  = a top-level item the human tracks; 'agent' = the agent's internal working
   *  detail, hidden from the top-level board. Optional so pre-existing row literals
   *  stay valid; absent = 'human'. */
  audience?: string
  /** Placeholder-titled draft vessel (issue-as-workspace); retitling clears it.
   *  Optional so pre-existing row literals stay valid; absent = false. */
  draft?: boolean
  /** Designated coordinator session (bare session id) — actionable issue-addressed
   *  mail prefers this when live. Claimable/changeable; dangling-tolerant (no FK).
   *  Optional so pre-existing row literals stay valid; null/absent = unset. */
  coordinatorSessionId?: SessionId | null
  /** Bare session id of the agent that created this issue (started-by provenance).
   *  Null for operator/human creates. Dangling-tolerant. Optional so pre-existing
   *  row literals stay valid. */
  startedBySession?: SessionId | null
}

/**
 * What the sharing rules read of an issue (POD-7153): the execution pointers
 * (`executionPointersOf`) and the checkout path. The feed's visibility pass
 * reads this, never the whole row with its bodies.
 */
export type IssueAccessRow = Pick<
  IssueRow,
  | 'id'
  | 'ownerUserId'
  | 'machineId'
  | 'worktreePath'
  | 'coordinatorSessionId'
  | 'startedBySession'
  | 'humanQuestionAskedBy'
>

export interface IssueCommentRow {
  id: string
  issueId: IssueId
  author: string
  body: string
  createdAt: string
  actor?: string | null
  onBehalfOf?: string | null
  /** Last edit (POD-6289); `editedOnBehalfOf` differs from `onBehalfOf` when
   *  an admin moderated it. */
  editedAt?: string | null
  editedBy?: string | null
  editedOnBehalfOf?: string | null
  /** The member ids the comment mentions, as a JSON array (POD-6881). NULL =
   *  written before mentions were stored. */
  mentions?: string | null
}

/** The two task texts that keep a revision history (POD-6289). */
export type IssueTextField = 'description' | 'brief'

/** One recorded text of a task's description or brief (POD-6289). */
export interface IssueTextRevisionRow {
  id: number
  issueId: IssueId
  field: IssueTextField
  body: string
  /** `baseline`: the text a task from before this history held when its
   *  first edit was recorded; its author is unknown. */
  source: 'create' | 'baseline' | 'edit' | 'restore'
  restoredFrom: number | null
  issueRevision: number | null
  actor: string | null
  onBehalfOf: string | null
  createdAt: string
}

/**
 * One user's per-issue markers, as stored (POD-1076).
 *
 * The storage twin of `@podium/model`'s `IssueUserState` minus the key, because
 * the repository already has the key in hand. The pin is not here: an issue pin
 * is a `pins` row of kind 'issue' (POD-6692).
 *
 * All null is not a representable STORED state: such a row is deleted, so
 * "absent" is the only spelling of "this person has done nothing here".
 */
export interface StoredIssueUserState {
  readAt: string | null
  tuckedAt: string | null
  /** Personal records (POD-6290). Absent reads as null: no record. */
  joinedAt?: string | null
  joinedVia?: IssueJoinVia | null
  assignedAt?: string | null
  assignedBy?: UserId | null
}

/** One "agent mail" message addressed to an ISSUE (issue #103). Status lifecycle:
 *  unread → read (inbox listing) → claimed (an agent committing to act on it). */
export interface IssueMessageRow {
  id: string
  issueId: IssueId
  fromAuthor: string
  body: string
  createdAt: string
  status: 'unread' | 'read' | 'claimed'
  claimedBy: string | null
  claimedAt: string | null
}

// ---- unified agent messaging (#237) ----

export type MessageFromKind = 'operator' | 'superagent' | 'agent' | 'system'
export type MessageToKind = 'issue' | 'session' | 'operator'
export type MessageKind = 'message' | 'ack' | 'notification' | 'question'
export type MessageUrgency = 'fyi' | 'next-turn' | 'interrupt'
export type MessageLifecycle = 'wait' | 'wake'
/** One row in the unified `messages` table: the message AND its delivery
 *  ledger (delivery_status, delivered_at/to, acked_by are the ledger columns). */
export interface MessageRow {
  id: string
  /** = id for a new thread; replies inherit the original's threadId. */
  threadId: ThreadId
  inReplyTo: string | null
  fromKind: MessageFromKind
  fromSession: SessionId | null
  /** Named system producer (for example `workflow` or `steward`). */
  fromName?: string | null
  /** Sender's issue at send time (agent senders). */
  fromIssue: IssueId | null
  /** Transport-stamped attribution pair. Undefined only on pre-migration rows. */
  attribution?: Attribution
  /** Opaque delegation reference for live apply-time re-authorization. */
  delegationRef?: string | null
  toKind: MessageToKind
  /** DELIBERATELY UNBRANDED (POD-362): which id space this holds is decided by
   *  `toKind` — an IssueId for 'issue', a SessionId for 'session', neither for
   *  'operator'. A single brand here would be a lie in two of the three cases,
   *  and a union would not narrow on the discriminant without restructuring the
   *  row. Consumers narrow at the `toKind` branch; see `messages/service.ts`. */
  toId: string | null
  kind: MessageKind
  urgency: MessageUrgency
  lifecycle: MessageLifecycle
  body: string
  /** Runtime-staged files carried by this turn. Persisted so a retry cannot
   * silently degrade an attachment send into a text-only send. */
  attachments?: readonly import('@podium/protocol/daemon').RuntimeAttachmentRef[]
  expiresAt: string | null
  createdAt: string
  /** Where delivery stands — `MessageDelivery` in @podium/model is the table of
   *  allowed moves; it only moves forward [POD-4765]. */
  deliveryStatus: MessageDeliveryStatus
  /** How the agent program holds it, once it reported taking it (`accepted`,
   *  POD-4885): `memory` or `durable`. Kept after the status moves on. A
   *  durably held message is never moved to `unknown` by a timer. */
  held?: MessageHeld
  /** Current 1-based position while queued. Derived for read projections; never persisted. */
  queuePosition?: number
  /** When it was confirmed — the echo, turn, receipt or read, NOT the enqueue. */
  deliveredAt: string | null
  /** The session it was handed to (set on dispatch; kept when confirmed). */
  deliveredTo: SessionId | null
  /** When the recipient read it from an inbox (PULL path). A read confirms a
   *  message that was not confirmed yet; on a confirmed one it only stamps this. */
  readAt?: string | null
  /** When it was handed on toward `deliveredTo`. A timestamp only: whether it is
   *  on its way is `deliveryStatus`, never this column [POD-4765]. */
  injectedAt?: string | null
  /** When the daemon reported that its drain gave up on this turn [POD-2132,
   * POD-2202]. The row is `failed` by then — this stamp is the CAUSE beside
   * the status, not a softer state next to it. (The column keeps its original
   * `delivery_deferred_*` name from the migration that introduced it.) */
  deliveryDeferredAt?: string | null
  /** Typed machine observation behind `deliveryDeferredAt`: the session never
   * became ready inside the deadline, it was torn down still holding the turn,
   * or a server-family driver's send for it failed outright (POD-2297). */
  deliveryDeferredReason?: MessageFailedCause | null
  /** When it `failed` — the target was gone, or the drain that owned the turn
   * gave up on it (see `deliveryDeferredReason`). */
  deadLetteredAt?: string | null
  /** Ack message id (denormalized for the steward's suppression check). */
  ackedBy: string | null
  /** Chain-depth counter: messages sent from a
   *  message-triggered turn carry trigger.hop + 1; past 5 lifecycle clamps to wait. */
  hop: number
  /** JSON record of the sender's REQUESTED axes when a clamp/brake downgraded
   *  them (`{"urgency":…,"lifecycle":…,"reason":…}`); null = delivered as asked. */
  clampedFrom: string | null
  /** When the stop-hook's ONE unacked-message reminder was issued (never repeats). */
  remindedAt: string | null
  /** Notification-arbiter identity. Reading or dismissing a
   *  message with both fields retires its live fact; ordinary messages are null. */
  factKey?: string | null
  factTarget?: string | null
  /** A response is OPT-IN [POD-835 §04b]: true only for a `--expect-response` send
   *  or a `question`. Receipt is mechanically proven by the ledger (POD-834), so an
   *  ordinary message owes no reply and generates no ack traffic; this flag is the
   *  SOLE trigger for the stop-hook reminder and the steward settle-nag. `ack` and
   *  `notification` never set it — an ack is never itself ackable. Optional in TS
   *  (the column is NOT NULL DEFAULT 0; a missing field reads as false). */
  expectsResponse?: boolean
  /** The entry in the recipient agent's own history this message became, as
   *  its machine named it on delivery [POD-4774]. What the chat matches the
   *  message to its transcript item by — never the text. Absent until named;
   *  stays absent when the harness gave no way to identify the item. */
  transcriptItem?: TranscriptItemRef
  /** The recipient agent program's own ids for this message (its turn id,
   *  prompt id, the id it echoed back), as its machine reported them
   *  [POD-4841]: how the message is found in that program's history later.
   *  Absent until the first id; a list that only grows. */
  harnessRef?: HarnessRefEntry[]
  /** When the sender dismissed the notice of a chat message that failed,
   *  expired or was lost track of [POD-4764]. A stamp beside the status, never a
   *  status: it only takes the message off every device's feed. */
  noticeDismissedAt?: string | null
  /** When the sender asked to retract it [POD-4776]. A stamp beside the status:
   *  `cancelled` says the retract won; any other status past it says how far
   *  the message had got when the retract arrived. */
  retractRequestedAt?: string | null
}

/** A durable event subscription (event-subscriptions design, Phase B). The steward
 *  matches enabled rows against every polled event; a match resolves `source` to the
 *  event's subject and delivers per `deliverNudge`/`deliverNotify`. */
export interface Subscription {
  id: string
  /** Who is notified: a session (in-session nudge) or an issue (its member sessions). */
  subscriberKind: 'session' | 'issue'
  subscriberId: string
  /** The subscription-event kind matched (e.g. 'issue.closed', 'session.finished'). */
  event: string
  /** What is watched: a dynamic relationship, or an explicit issue / session id. */
  sourceKind: 'relationship' | 'issue' | 'session'
  sourceRef: string
  deliverNudge: boolean
  deliverNotify: boolean
  origin: 'default' | 'custom'
  enabled: boolean
  createdAt: string
}

/** One row of the conversation index (camelCase mirror of `conversations`). */
export interface ConversationIndexRow {
  id: string
  agentKind: string
  providerId: string
  title?: string
  /** Command-center-set display name (curation; survives re-discovery). */
  name?: string
  /** Work-LLM state summary (curation; survives re-discovery). */
  summary?: string
  projectPath?: string
  resumeKind?: string
  resumeValue?: string
  createdAt?: string
  updatedAt?: string
  messageCount?: number
  /** Which machine owns this conversation. Optional in the WIRE shape a daemon reports
   *  (it names itself in the frame, not per row); the store stamps the reporting machine
   *  on every row it writes. */
  machineId?: MachineId
  /** Set when this conversation is a subagent (sidechain) of another — the resume
   *  picker filters these out so only top-level sessions are offered. */
  /** UNBRANDED BY DECISION: the harness-native conversation id, not Podium's stable ConversationId. */
  parentConversationId?: string
}

export interface ToolCallRow {
  id: string
  name: string
  arguments: string
}

/** One message of a superagent thread (the 'global' orchestrator, or a 'btw_<id>' thread). */
export interface SuperagentMessageRow {
  id: number
  ownerUserId: UserId
  role: 'user' | 'assistant' | 'tool' | 'system'
  content: string
  toolCalls?: ToolCallRow[]
  toolCallId?: string
  toolName?: string
  createdAt: string
}

/** A superagent conversation: the always-there 'global' thread, a per-session 'btw'
 *  thread, or a per-repo 'concierge' intake thread. */
export interface SuperagentThreadRow {
  id: string
  ownerUserId: UserId
  kind: 'global' | 'btw' | 'concierge'
  originSessionId?: SessionId
  /** The repo this thread fronts (concierge threads only). */
  repoPath?: string
  title?: string
  /** High-water mark into the origin session's transcript (btw threads), or the
   *  issue event-log id already digested (concierge threads, stringified). */
  watermarkItemId?: string
  watermarkTs?: string
  /** Harness last run on the thread. Settings is the default; a prompt-box
   *  pick from another connector switches this (and starts a fresh session). */
  agentKind?: string
  /** The Podium headless session rendering this thread (concierge unification). */
  podiumSessionId?: SessionId
  /** The harness's own session id — the resume value for every later turn. */
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  harnessSessionId?: string
  /** PTY session holding the "open in terminal" one-writer lock; sendTurn
   *  rejects while this session is live (lazily checked, lazily cleared). */
  /** UNBRANDED BY DECISION: a provider/harness-native session id, not a Podium SessionId. */
  terminalSessionId?: string
  /** The thread's own model / effort (POD-782). Undefined = follow the
   *  `superagent` settings role; a value OVERRIDES it, including the role's
   *  fall-through to the `coding` backend. Unlike `agentKind` these are not
   *  frozen — the operator may change them between turns on one conversation. */
  model?: string
  effort?: string
  createdAt: string
  updatedAt: string
  archived: boolean
  /** A turn is running (POD-6675): set at turn start, cleared at its end. */
  turnRunning: boolean
  /** The last turn failed (POD-6675); cleared when the next turn starts. */
  lastTurnFailure: SuperagentTurnFailureWire | null
}

/** One accepted-but-not-yet-finished superagent turn. The JSON payload mirrors
 * the restart-stable portion of a headlessTurnRequest. */
export interface PendingSuperagentTurnRow {
  turnId: string
  ownerUserId: UserId
  threadId: ThreadId
  podiumSessionId: SessionId
  payload: {
    agent: string
    model?: string
    effort?: string
    cwd: string
    prompt: string
    contextPrompt?: string
    systemPrompt?: string
    mcpConfig?: string
    /** The turn's launch terms (POD-6858). A row an older server persisted
     *  has none, and a `permissionMode: 'auto'` this type no longer names. */
    posture?: SessionPosture
    resumeValue?: string
    sessionUuid?: string
    timeoutMs?: number
  }
  firstTurn: boolean
  createdAt: string
}

/** Raw user input persisted synchronously before context/session preparation. */
export interface QueuedSuperagentInputRow {
  inputId: string
  ownerUserId: UserId
  threadId: ThreadId
  text: string
  /** Prompt-box connector pick. Undefined = follow thread/settings at prepare. */
  agentKind?: string
  /** "Ask superagent (BTW)" (POD-1069): one session digested onto THIS turn.
   *  Deliberately outside `focus` — see the contract's field note. */
  attachSessionId?: SessionId
  /** This turn's own model and effort (POD-6675), never the thread's. `auto`
   *  follows the settings role; undefined runs the thread's choice. */
  model?: string
  effort?: string
  focus?: {
    view?: string
    worktreePath?: string
    issueId?: IssueId
    focusedSessionId?: SessionId
    visibleSessionIds?: SessionId[]
    filePath?: string
  }
  createdAt: string
}

/** The `sessions` lifecycle columns (POD-6356), decoded. */
export interface SessionLifecycleRow {
  readonly desired: import('@podium/model').SessionDesired | null
  readonly force: boolean
  readonly revision: number
  readonly observedRevision: number
  readonly failure: import('@podium/model').SessionLifecycleFailure | null
  /** Who wrote the current revision: the human on whose behalf, and the agent
   *  session when an agent wrote it. Null when nothing was ever edited. */
  readonly byUser: import('@podium/model').UserId | null
  readonly byAgent: import('@podium/model').SessionId | null
}

/** A row with no lifecycle recorded: nothing desired, nothing pending. */
export const NO_LIFECYCLE: SessionLifecycleRow = Object.freeze({
  desired: null,
  force: false,
  revision: 1,
  observedRevision: 1,
  failure: null,
  byUser: null,
  byAgent: null,
})
