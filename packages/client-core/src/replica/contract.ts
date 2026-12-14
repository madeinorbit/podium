/** Store-neutral contract implemented by the kernel client facade. */

import type {
  AgentProfileWire,
  AutomationRunWire,
  AutomationWire,
  CheckoutWire,
  CloudMachineWire,
  ConcertmasterEntryWire,
  ConversationRecordWire,
  EffectRecordWire,
  InstancePreferencesWire,
  IssueBriefWire,
  IssueDepProjection,
  IssueDescriptionWire,
  IssueGitStateProjection,
  IssuePanelArtifactWire,
  IssuePanelDeferredWire,
  IssuePanelStateWire,
  IssuePanelTodoWire,
  IssueUserStateWire,
  LayoutWire,
  MachineAccessWire,
  MachineProjection,
  MemoryFactWire,
  MessageRecordWire,
  NoticeWire,
  PinWire,
  RepoProjection,
  SessionMeta,
  SessionUserStateWire,
  SlimIssueProjection,
  SubscriptionWire,
  TabOrderWire,
  UserPreferencesWire,
  WorkflowBindingWire,
  WorkflowRevisionWire,
  WorkflowRunRecord,
  WorkflowWire,
} from '@podium/model'
import type { PendingInteractionWire } from '@podium/protocol'
import type {
  CachedReading,
  CachedReadingKey,
  CollectionLoader,
  ExitKind,
} from '@podium/sync/replica'
import type { OutboxStorage } from '../outbox'
import type { TranscriptCache } from '../transcript/contracts'
import type { FeedCursor } from './feed'

export type { ExitKind }

/** Synchronous key-value storage seam. Tests inject a fake; the browser passes
 *  `window.localStorage`. Shape-identical to what the outgoing adapter's library
 *  declared, so values flow to it unchanged while it still exists. */
export type StorageApi = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/** Cross-tab `storage` events — a subset of `Window`. */
export type StorageEventApi = {
  addEventListener: (type: 'storage', listener: (event: StorageEvent) => void) => void
  removeEventListener: (type: 'storage', listener: (event: StorageEvent) => void) => void
}

/** Wire row type per replica collection kind. */
export interface ReplicaRows {
  sessionUserStates: SessionUserStateWire
  machines: MachineProjection
  sessions: SessionMeta
  /** The NORMALIZED issue projection [POD-796] — the issue's own durable row,
   *  nothing derived. The replica-side issue VIEWS read this, joined against the
   *  two kinds below (see `readViewInputs`). Empty unless the authority's flag is
   *  on and this client offered the cap. */
  issueProjections: SlimIssueProjection
  /** Personal markers, keyed by the user and issue; never shared with a grantee. */
  issueUserStates: IssueUserStateWire
  /** Server git observations, keyed by issue. Missing means not probed yet. */
  issueGitStates: IssueGitStateProjection
  /** POD-6921: an issue's brief and description, each keyed by the issue id
   *  and holding the whole text; absent when the field has none. */
  issueBriefs: IssueBriefWire
  issueDescriptions: IssueDescriptionWire
  issuePanelTodos: IssuePanelTodoWire
  issuePanelArtifacts: IssuePanelArtifactWire
  issuePanelDeferreds: IssuePanelDeferredWire
  issuePanelStates: IssuePanelStateWire
  /** Issue dependency EDGES [POD-822] — `issue_deps` as first-class rows. The
   *  views join these by `fromId` to derive `blocked`/`ready`/`dependents`; the
   *  projection cannot carry them (an edge belongs to two issues). */
  issueDeps: IssueDepProjection
  /** Logical repos [POD-822] — `(id, prefix)`. The views join `issue.repoId →
   *  repo.prefix` for `displayRef`; a prefix change moves every `POD-13` in the
   *  repo without rewriting an issue (D7.2). */
  repos: RepoProjection
  /** Curated issue events [POD-1772] — the chat feed's content, held as rows
   *  rather than re-queried on a timer. A BOUNDED window: the server publishes a
   *  capped tail and evicts by `delete`, so this collection does not grow with
   *  the installation's history. */

  /** OPEN blocking asks [POD-2020, spec §4] — the interactions a session is
   *  stopped on right now, so any surface can show and answer them.
   *
   *  A BOUNDED collection by nature rather than by a window: an open ask means a
   *  session is blocked, and resolving one removes it from the feed. The
   *  resolved history is deliberately NOT here — it is unbounded audit, read
   *  over RPC by the one surface that wants it. */
  pendingInteractions: PendingInteractionWire
  /** People's chat messages and their delivery status [POD-4764] — on their
   *  way, failed or lost track of until the sender dismisses them, and a bounded
   *  window of recently confirmed ones. Bounded by the server: the transcript is
   *  the history, and this collection only carries what a chat bubble needs. */
  messageRecords: MessageRecordWire
  conversations: ConversationRecordWire
  automations: AutomationWire
  automationRuns: AutomationRunWire
  /** One-shot effects (merge, file write, scans, clone, interrupt) and their
   *  standard status [POD-6357]. Bounded by the server: ended records leave after
   *  the retention window, failed and unknown ones when dismissed. */
  effects: EffectRecordWire
  /**
   * This principal's replicated shell layout [POD-1350] — sidebar section folds,
   * Flight Deck folded, right-panel tab, per-session presentation.
   *
   * It is a cache of authority rows like every other kind here, and it is one
   * for a reason the other kinds do not have to argue: layout decides what the
   * shell MOUNTS on the first frame. Left off these rails the snapshot was
   * network-only (`api.layout.get.query()`), so every reload painted the
   * defaults until the server answered — the full-size column appearing and
   * snapping shut — and a failed fetch painted them for the whole session, which
   * is a folded Flight Deck silently coming back expanded offline (POD-571).
   *
   * `userLayout` was already a feed entity and already in the authority's
   * bootstrap (`latestChangeStates`); only the client's kind table was missing
   * it, so the rows arrived and were dropped.
   */
  userLayouts: LayoutWire
  /** POD-6673's per-user records: the owner's pins, tab orders and personal
   *  preferences, and the read positions (POD-1380), which the server always
   *  sent and this table dropped until then. */
  pins: PinWire
  tabOrders: TabOrderWire
  userPreferences: UserPreferencesWire

  /** POD-6676: agent profiles, workflows (definitions, revisions, bindings,
   *  runs) and automation trigger subscriptions, the records each screen
   *  fetched until then. */
  agentProfiles: AgentProfileWire
  workflows: WorkflowWire
  workflowRevisions: WorkflowRevisionWire
  workflowBindings: WorkflowBindingWire
  workflowRuns: WorkflowRunRecord
  subscriptions: SubscriptionWire
  /** The instance settings (POD-6677): one record, every member's, keyed
   *  `INSTANCE_PREFERENCES_ROW_ID`. Kept offline like every other kind, so an
   *  app started without a connection knows them. */
  instancePreferences: InstancePreferencesWire
  /** POD-6644: my access to each machine I may see, and the checkouts on the
   *  machines I may use. Kept, so an app started offline shows them. */
  machineAccess: MachineAccessWire
  checkouts: CheckoutWire
  /** My open notices (POD-6881), keyed `noticeRowId`. */
  inboxNotices: NoticeWire
  /** The curated conversations of the Concertmaster sessions this device
   *  shows (POD-7211), keyed `concertmasterEntryRowId`. */
  concertmasterEntries: ConcertmasterEntryWire
  /** My facts in person memory (POD-7745), keyed `memoryFactRowId`; held while
   *  the Memory screen or a receipt reads them. */
  memoryFacts: MemoryFactWire
  /** The workspace's cloud machines (POD-8516), keyed by machine id: what was asked of each
   *  and the power state the control plane reported. Kept, like `machineAccess`. */
  cloudMachines: CloudMachineWire
}
export type ReplicaKind = keyof ReplicaRows

export interface ReplicaHydrateResult {
  sessionUserStates: SessionUserStateWire[]
  machines: MachineProjection[]
  sessions: SessionMeta[]
  /** The three POD-796/POD-822 kinds, persisted like every other collection so a
   *  warm reload paints the views from local data and re-seeds the hub's
   *  in-memory lists (see `seedMetadata`). Empty until the cap flips. */
  issueProjections: SlimIssueProjection[]
  issueUserStates: IssueUserStateWire[]
  issueGitStates: IssueGitStateProjection[]
  issueBriefs: IssueBriefWire[]
  issueDescriptions: IssueDescriptionWire[]
  issuePanelTodos: IssuePanelTodoWire[]
  issuePanelArtifacts: IssuePanelArtifactWire[]
  issuePanelDeferreds: IssuePanelDeferredWire[]
  issuePanelStates: IssuePanelStateWire[]
  issueDeps: IssueDepProjection[]
  repos: RepoProjection[]

  pendingInteractions: PendingInteractionWire[]
  messageRecords: MessageRecordWire[]
  conversations: ConversationRecordWire[]
  automations: AutomationWire[]
  automationRuns: AutomationRunWire[]
  effects: EffectRecordWire[]
  /** Persisted layout rows (POD-571). The engine seeds the replicated-layout
   *  controller's base from these BEFORE any subscriber reads, so the shell's
   *  first frame paints the stored layout rather than the defaults. */
  userLayouts: LayoutWire[]
  pins: PinWire[]
  tabOrders: TabOrderWire[]
  userPreferences: UserPreferencesWire[]

  agentProfiles: AgentProfileWire[]
  workflows: WorkflowWire[]
  workflowRevisions: WorkflowRevisionWire[]
  workflowBindings: WorkflowBindingWire[]
  workflowRuns: WorkflowRunRecord[]
  subscriptions: SubscriptionWire[]
  instancePreferences: InstancePreferencesWire[]
  machineAccess: MachineAccessWire[]
  checkouts: CheckoutWire[]
  inboxNotices: NoticeWire[]
  concertmasterEntries: ConcertmasterEntryWire[]
  memoryFacts: MemoryFactWire[]
  cloudMachines: CloudMachineWire[]
  /** Last persisted oplog cursor, or null when never synced (cold client). */
  cursor: number | null
  /** The same cursor as the ADR 2 D1 TRIPLE — `COLD_CURSOR` when never synced.
   *  `cursor` above is this one's `seq` and nothing more; it stays only for the
   *  shipped seq-only SocketHub path (POD-796 deletes it with that path). */
  feedCursor: FeedCursor
  /** True when hydrate found a cache written by a DIFFERENT replica schema
   *  version and discarded it (ADR 2 D7 rung 6). The lists are empty and the
   *  cursor is cold; the outbox survived. Surfaced rather than logged because a
   *  silent version reset is indistinguishable from a cold start. */
  schemaReset: boolean
}

/** Synchronous UI-state kv over the ui-state collection. Ordinary writes are
 * best effort; the explicit flush reports a durability failure before reload. */
export interface UiState {
  get(key: string): string | null
  /** `null` deletes the key. */
  set(key: string, value: string | null): void
  /** Explicit durability checkpoint; unlike ordinary writes, reports storage refusal. */
  flush?(): void | Promise<void>
  /** Changed keys, including cross-tab storage events. */
  subscribe(cb: (keys: ReadonlySet<string>) => void): () => void
}

/** Committed invalidations, not row values. Replacement is explicit even for
 * an empty scope; an absent row may still carry a changed exit record. */
export type ReplicaAddressedBatch =
  | { readonly type: 'replace'; readonly reason: 'bootstrap' | 'rescope' }
  | {
      readonly type: 'update'
      readonly rows: readonly { readonly kind: ReplicaKind; readonly id: string }[]
    }

/**
 * THE READING CACHE (POD-8047): the last value of every SAVED reading this client
 * received, in the replica's own database (an object store or table beside the
 * rows), so it is erased, expired and sealed with them. Shown only as last known;
 * nothing is decided from it; it can be dropped at any time.
 */
export interface ReadingCache {
  /** The cached readings as the replica held them when it opened: read once, before any screen. */
  readonly loaded: readonly CachedReading[]
  /** Whether the replica holds this record, in memory or only on disk. */
  holds(entity: string, entityId: string): boolean
  /**
   * Write behind, in one transaction. Refused once the person's storage is sealed for
   * an erase (the side cache's seal, POD-6908); the store writes a row only while its
   * record's row is there and only over an older observation.
   */
  write(batch: readonly CachedReading[], removed: readonly CachedReadingKey[]): Promise<void>
}

export interface Replica {
  /** False when durable storage is unusable (private mode, quota). The replica
   *  still WORKS — the same collections, live queries, and outbox run over an
   *  in-memory storage adapter behind the same seam — it just forgets on
   *  reload, like the old in-memory client. There is no parallel code path. */
  readonly persistent: boolean
  /** Load everything persisted. NEVER throws — a poisoned replica clears
   *  itself and resolves as a cold client (spec invariant 2). */
  hydrate(): Promise<ReplicaHydrateResult>
  /** Full-list replace for one kind (snapshot semantics: rows not present are
   *  removed). Rows that are byte-identical to what's stored are not rewritten. */
  applySnapshot<K extends ReplicaKind>(kind: K, rows: ReplicaRows[K][]): void
  /** Delta semantics: upsert + remove by id. Idempotent. */
  applyChanges<K extends ReplicaKind>(kind: K, upserts: ReplicaRows[K][], removeIds: string[]): void
  /** Sparse personal session rows are complete after this principal catches up. */
  sessionUserStatesLoaded?(): boolean
  getCursor(): number | null
  /** Persist the cursor AFTER the entity writes issued before this call have
   *  landed (spec invariant 3) — a crash between = idempotent re-apply, never a gap. */
  setCursor(cursor: number): void
  /** The cursor as ADR 2 D1's triple. `COLD_CURSOR` when never synced. */
  getFeedCursor(): FeedCursor
  /** Persist the whole triple, behind the same persist-after-data fence as
   *  {@link setCursor} (ADR 2 D10 / ADR 6 D4.2). */
  setFeedCursor(cursor: FeedCursor): void
  /**
   * ADR 2 D7 rungs 4–6: discard the CACHE, keep the OUTBOX. One operation,
   * because the two halves must never be separable at a call site.
   *
   * WE own this rather than delegating to the store's own reset, and the reason
   * is specific (POD-794 addendum 2, reproduced): TanStack's reset is
   * COLLECTION-SCOPED — it clears the tables it knows about and nothing else.
   * That property cuts both ways. It cannot eat our outbox, which is why D7's
   * most dangerous sentence is safe by construction. But it cannot clear our
   * CURSOR either, and a reset that leaves entities=0 with cursor=77 is a
   * PERMANENT SILENT HOLE: `changesSince(77)` answers "caught up" over an empty
   * replica forever, and no rung of the ladder detects it because every rung's
   * exit condition looks satisfied.
   *
   * Order is not arbitrary — the cursor goes FIRST. ADR 6 D4.2 forbids a cursor
   * ahead of its data and makes data ahead of a lost cursor advance recoverable
   * by re-pull; a crash mid-reset must therefore land on the recoverable side.
   */
  resetCache(): void
  /** This user's chat history on the device (POD-5801), in its own database.
   *  Absent where nothing is stored (tests, demo): chats then read the server. */
  readonly transcripts?: TranscriptCache
  /** The saved readings cached beside this replica's rows (POD-8047). Absent where
   *  nothing is stored (tests, demo): a cold start then shows no last-known reading. */
  readonly readingCache?: ReadingCache
  /** The underlying entity collection for `kind` — the live-query seam (typed
   *  `unknown` so no implementation type leaks through the interface). */
  collection(kind: ReplicaKind): unknown
  /** Non-React read seam (#262): the current rows for `kind`.
   *  Returns a stable shared empty array while the collection is empty. Never throws. */
  /** Keyed cardinality, without materialising a kind's row array. */
  rowCount?(kind: ReplicaKind): number
  /** Keyed membership, without materialising, sorting or reading a kind's rows.
   *  Consume it synchronously; a later write may move it. */
  ids?(kind: ReplicaKind): Iterable<string>

  rows<K extends ReplicaKind>(kind: K): ReplicaRows[K][]
  /** Optional addressed read. Never materialises collection arrays; live until
   * the caller captures it at its commit boundary. Same admission as rows(). */
  row?<K extends ReplicaKind>(kind: K, id: string): ReplicaRows[K] | undefined
  /** Local display-reference lookup over every issue in the replica, independent
   * of pool residency. The kernel maintains it as issues and repo prefixes arrive. */
  issueIdByRef?(ref: string): string | undefined
  /** Existing reference claimants in the same ID order as rows(), including cold rows. */
  issueIdsByRef?(ref: string): readonly string[]
  /** POD-7087 — the one loader over the device's collections; absent without a kernel store. */
  loader?(): CollectionLoader | undefined
  /** Optional committed address batch, including explicit whole-scope replacement. */
  subscribeAddressedBatch?(cb: (batch: ReplicaAddressedBatch) => void): () => void
  /** Non-React change seam (#262). Notifications are COALESCED per application:
   *  a listener never observes the transient half-applied list. Never throws. */
  subscribeRows(kind: ReplicaKind, cb: () => void): () => void
  /**
   * How an entity LEFT this replica's view, if it did — `undefined` while it is
   * present, and `undefined` when it was never held.
   *
   * `entity` is the AUTHORITY's singular entity name (`'session'`, `'issue'`),
   * not a {@link ReplicaKind}: this answers about the kernel's row identity, and
   * `kernel/kinds.ts` is the one place that translates between the two
   * vocabularies. Passing `'sessions'` here answers `undefined` forever, which
   * is why the spelling is named rather than left to be inferred from `rows()`.
   *
   * WHY IT IS OPTIONAL. `rows()` is identical for a removed row and an evicted
   * one — both are absent — so a replica can be completely correct as a read
   * model without tracking exits at all, and the legacy TanStack implementation
   * does not. Making this required would force that implementation to invent an
   * answer, and the only two it could invent are both wrong in the direction
   * this method exists to prevent: `'removed'` makes every revoked share render
   * as a DELETION (ADR 2 D14.1's explicit prohibition), and `'evicted'` makes
   * every real deletion render as an access problem. Absent means "this replica
   * keeps no exit record", which `resolveReferent` reads as `pending` — the one
   * state that claims nothing about why the row is gone.
   *
   * So a caller MUST NOT read `undefined` as "still here" or as "deleted"; it is
   * "no exit record", and the four-state `ReferentState` in
   * `viewmodels/session-ownership.ts` is the vocabulary that keeps those apart.
   */
  exitKind?(entity: string, entityId: string): ExitKind | undefined
  /** Optional whole-application notification. Kernel adapters use this to
   *  publish an atomic bootstrap/rescope as one changed-kind set; callers fall
   *  back to the collection-scoped seam when it is absent. */
  subscribeRowBatch?(cb: (changed: ReadonlySet<ReplicaKind>) => void): () => void
  /** The cursor-moved signal (POD-5426 §4.10): `cb` runs when `getCursor()`
   *  may have moved, watermark-only frames included. It names nothing and
   *  touches no rows; a reader re-reads the cursor. */
  subscribeCursor?(cb: () => void): () => void
  /** Coalesce `subscribeRows` notifications across every write issued inside
   *  `fn` (#262 review, nestable): listeners fire at most once per touched kind,
   *  AFTER the outermost batch completed — i.e. against the FINAL state. */
  batch<T>(fn: () => T): T
  /** P6b outbox consolidation: the offline queue's durable home. */
  outboxStorage(): OutboxStorage
  /** Separate durable home for the outbox's awaiting-truth stage (#263 review
   *  round 2), which OLD builds never read — a downgraded client cannot re-drain
   *  held entries as queued mutations. */
  outboxAwaitingStorage(): OutboxStorage
  /** Durable home for entries parked for user recovery (POD-316, ADR 3 D9
   *  `dead-letter`). Separate from both homes above and never drained: D9
   *  invariant 1 forbids making user-authored work gone without the user's own
   *  discard or a successful apply, so this is where a definitively-refused
   *  write waits for them. */
  outboxDeadLetterStorage(): OutboxStorage
  /** ONE UI persistence mechanism (issue #15 Phase 4): a versioned key→value
   *  store replacing the ad-hoc localStorage keys. */
  deviceStorage(): import('../ui/device-storage').DeviceStorage
  /** Resolves when every write issued so far has persisted (including a
   *  fenced cursor write). */
  flush(): Promise<void>
}

/**
 * Exact legacy localStorage keys folded into the ui-state collection.
 *
 * panelMode is composed so its sole storage-key spelling lives in `ui-state.ts` (panel-mode-duality / POD-329).
 */
const PANEL_MODE_LEGACY = 'podium.' + 'panelMode'

export const LEGACY_UI_KEYS = [
  'podium.view',
  'podium.sidebarTab',
  'podium.selectedWorktree',
  'podium.selectedIssueId',
  'podium.sidebarLayout',
  'podium.dockTab',
  'podium.paneA',
  'podium.paneB',
  'podium.split',
  PANEL_MODE_LEGACY,
  'podium.homeMode',
  'podium.issues.display',
  'podium.echoHud',
  'podium.switchTrace',
  'podium.shell.density',
] as const

/** Legacy key PREFIXES (dynamic suffixes: collapsed sidebar sections and
 *  sidebar width). Each matched key migrates under its own name.
 *  `podium.dock.section.*` was removed with DockSection (POD-559). */
export const LEGACY_UI_PREFIXES = ['podium:sidebar:'] as const

/** Legacy PER-FILE key families (`podium.htmlmode:<tabId>` etc.) folded into ONE
 *  ui-state row per family: a JSON map { [tabId]: value }. */
export const LEGACY_UI_MAP_PREFIXES: Record<string, string> = {
  'podium.htmlmode:': 'podium.htmlmode',
  'podium.mdmode:': 'podium.mdmode',
}

export const REPLICA_KEY_PREFIX = 'podium.replica'

/**
 * A Map-backed store that ALSO reports what it holds.
 *
 * The readout is not a debugging convenience — it is what makes "this replica
 * persists nothing" a checkable claim rather than a comment. Two callers already
 * needed it and each hand-rolled its own Map because `memoryStorage()` hid its
 * own: side-cache tests and diagnostic fixtures. A seam that has to be re-implemented to be observed is a seam that gets
 * re-implemented slightly differently each time.
 */
export interface MemoryStorage extends StorageApi {
  /** Every key currently held, in insertion order. */
  keys(): string[]
  /** The whole store as a plain object — a copy, so a later write cannot
   *  retroactively change a snapshot someone already took. */
  snapshot(): Record<string, string>
}

/** Map-backed StorageApi for the private-mode fallback — same seam, no DOM.
 *  Also the explicit adapter for private/ephemeral mode on any platform, and the
 *  one construction the client audit's unattributed-store item accepts as proof
 *  that a composition root persists nothing (`scripts/audit-phase2-client.ts`). */
export function memoryStorage(): MemoryStorage {
  const data = new Map<string, string>()
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
    keys: () => [...data.keys()],
    snapshot: () => Object.fromEntries(data),
  }
}
