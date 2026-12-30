import {
  type SessionValueInput,
  sessionRecordValues,
  sessionValues,
} from '@podium/client-core/session-values'
import { machinePathKey, machinePathsEqual } from '@podium/model'
import { machinePathBasename } from '@podium/model/browser'
import { compareStructural, runInAction } from 'mobx'
import { IssueSessionFactsIndex } from './issue-session-facts'
import { isFinished } from './predicates'
/** Addressed replica rows, optionally painted by PoolTransactions.
 * The feed folds the supplied per-row transaction lists over kernel truth. There is no runtime record snapshot or whole-list optimism fold.
 * Kernel addresses and transaction repaint calls name exactly the touched
 * rows; ordinary locals are followed only for discovery worktree lanes.
 * Bootstrap/rescope and explicit snapshots enumerate identities. All other
 * updates use keyed reads, and evictions carry no tombstone. Pending changes
 * survive outside the slice and repaint on readmission. Resume-twin collapse
 * belongs to the pool's existing relation index.
 */

import {
  foldRowOverlays,
  type OverlayTarget,
  type PendingOverlay,
} from '@podium/client-core/command-reducers'
import type { ReplicaAddressedBatch, ReplicaKind } from '@podium/client-core/replica'
import {
  asIssueId,
  asMachineId,
  asSessionId,
  asUserId,
  type CheckoutWire,
  concertmasterEntryRowId,
  INSTANCE_PREFERENCES_ROW_ID,
  issueUserStateRowId,
  layoutRowId,
  machineAccessRowId,
  memoryFactRowId,
  normalizeOriginUrl,
  noticeRowId,
  type PinKind,
  parseIssueUserStateRowId,
  parseMachineAccessRowId,
  parseSessionUserStateRowId,
  pinRowId,
  repoNameFromOrigin,
  resolveInstancePreferences,
  resolveUserPreferences,
  sessionUserStateRowId,
  subscriptionRowId,
  tabOrderRowId,
  userPreferencesRowId,
  type WorkflowBindingTarget,
  workflowBindingRowId,
} from '@podium/model'
import { SideMap, SideSet, signalledRead } from '@podium/sync/side-state'
import { isSideStateReadError } from '../side-state-guard'
import { repositoriesFromCheckouts } from './checkout-repositories'
import { ExitSignals } from './exit-signals'
import { FeedDiagnostics } from './feed-diagnostics'
import { issueInput } from './issue-input'
import { SCHEMA } from './schema'
import type { SliceIssue, SliceSession, SliceWorktree } from './slice-types'
import type { CollectionLoaderPort, RowRecord, RowSource, RowSourceEvent } from './source'

type AnyRow = { [k: string]: unknown }

interface SessionMemo {
  next: WeakMap<object, SessionMemo>
  value?: AnyRow
}
/** One composed session object per raw row and user-state identity, like
 *  `issueInput`'s memo: event, `row()` and `snapshot()` share it, so an
 *  unchanged row keeps its identity without re-reading companions (S6 reads
 *  none here, so companion changes never invalidate it). */
const composedSessions: SessionMemo = { next: new WeakMap() }
const NO_USER_STATE = Object.freeze({})

interface RepoEntry {
  path: string
  repoId?: string | null
  name?: string
  branch?: string
  originUrl?: string
  machineId?: string
  machines?: readonly { path: string }[]
  worktrees?: readonly { path: string; branch?: string; isMain?: boolean }[]
}

/** The runtime surface. Entity rows come from the replica and
 *  PoolTransactions, by id; repositories and their lanes come from the
 *  replica's `checkout` records (POD-6644). */
export interface RowSourceRuntime {
  readonly principal?: { userId: string }
}

/** The replica surface the row source reads. `row()` and the addressed seam
 *  are optional on the replica contract; this source refuses to start without
 *  them rather than degrading to kind-grained refreshes. */
export interface RowSourceReplica {
  exitKind?(entity: string, id: string): 'removed' | 'evicted' | undefined
  sessionUserStatesLoaded?(): boolean
  subscribeAddressedBatch?(cb: (batch: ReplicaAddressedBatch) => void): () => void
  rows<K extends ReplicaKind>(kind: K): readonly AnyRow[]
  row?<K extends ReplicaKind>(kind: K, id: string): AnyRow | undefined
  issueIdByRef?(ref: string): string | undefined
  issueIdsByRef?(ref: string): readonly string[]
  /** POD-7087 — the one loader, late-bound (`RowSource.loader`). */
  loader?(): CollectionLoaderPort | undefined
}

/** Counts-first instrumentation (methodology §5.7). `rowsVisited` counts slice
 *  rows resolved (one per session, issue or lane read); per flush it equals
 *  the addressed rows plus the pending-overlay rows, plus, on a discovery,
 *  the lanes the new answer names and the lanes that left. `enumerations`
 *  counts whole-list passes — one per replace, one per `snapshot()` call, one
 *  per discovery (a `repos` address before any lane was indexed counts the
 *  index build instead) — and is 0 on every ordinary publication. `flushes`
 *  counts drains that had a signal, emitting or not. */
export interface RowSourceStats {
  rowsVisited: number
  enumerations: number
  flushes: number
  events: number
  /** Failed listener applications, including recovery attempts. */
  applyErrors: number
  sessionFactsVisited: number
  sessionFactsRescanned: number
  reset(): void
}

export interface RowSourceHandle {
  readonly source: RowSource
  readonly stats: RowSourceStats
  /** Drain pending signals synchronously; returns the emitted event, if any.
   *  The microtask scheduler calls this too — same drain, no second path. */
  flush(): RowSourceEvent | null
  dispose(): void
}

/** The pool rows the transaction log repaints: sessions, issues, and POD-6673's
 *  standalone per-user records. */
export type RepaintKind =
  | 'session'
  | 'issue'
  | 'effect'
  | 'subscription'
  | 'userLayout'
  | 'machine'
  | 'pin'
  | 'tabOrder'
  | 'userPreferences'
  | 'instancePreferences'

/** What the pool's transaction log reaches through the feed (POD-5431). */
export interface RowSourceRepaint {
  /**
   * `pooled` mode (POD-5431): re-read these rows now, with the pool's log as it
   * stands, and emit those whose value moved from what the arms hold, as one
   * update. The transaction layer calls it inside the action that changed its
   * log, so the change and the visible row land together. Visits exactly the
   * rows named.
   */
  repaint(
    rows: Iterable<{ readonly kind: RepaintKind; readonly id: string }>,
  ): RowSourceEvent | null
  /**
   * The server-truth row a pending overlay is judged against, by overlay
   * target and row id: the session view with this principal's truth markers
   * joined, the issue projection, or this principal's per-user row. Undefined
   * when absent. One keyed read.
   */
  truth(entity: OverlayTarget, id: string): Readonly<Record<string, unknown>> | undefined
  /**
   * Drain the feed's pending signals into its subscribers now
   * ({@link RowSourceHandle.flush}): the log's launch paint reads its records
   * from the pool, which the feed otherwise fills a microtask later (POD-6411).
   * Absent: the paint waits for that publication.
   */
  flush?(): RowSourceEvent | null
}

// side-state: declaration: a fixed table, never written after module initialization
const SLICE_KINDS: ReadonlySet<ReplicaKind> = new Set([
  'sessions',
  'sessionUserStates',
  'machines',
  'automations',
  'automationRuns',
  'effects',
  'issueUserStates',
  'issueGitStates',
  // POD-6921: an issue's brief and description, records of their own.
  'issueBriefs',
  'issueDescriptions',
  'issuePanelTodos',
  'issuePanelArtifacts',
  'issuePanelDeferreds',
  'issuePanelStates',

  'issueProjections',
  'issueDeps',
  'repos',
  // POD-6673's per-user records, and the read positions.
  'pins',
  'userLayouts',
  'tabOrders',
  'userPreferences',

  // POD-6676: profiles, workflows and trigger subscriptions.
  'agentProfiles',
  'workflows',
  'workflowRevisions',
  'workflowBindings',
  'workflowRuns',
  'subscriptions',
  // POD-6677: the instance settings.
  'instancePreferences',
  // POD-6644: my machine access rows (joined onto the machine), and checkouts.
  'machineAccess',
  'cloudMachines',
  'checkouts',
  // POD-6881: my open notices.
  'inboxNotices',
  // POD-7211: the Concertmaster conversations this device shows.
  'concertmasterEntries',
  // POD-7745: my person-memory facts, while the Memory screen reads them.
  'memoryFacts',
])

const OVERLAID: readonly OverlayTarget[] = [
  'sessions',
  'sessionUserStates',
  'issueUserStates',
  'issueProjections',
  'pins',
  'userLayouts',
  'tabOrders',
  'userPreferences',
  // A human gate's decision, painted on its effect record (POD-6674).
  'effects',
  // A trigger subscription's toggle or removal (POD-6676).
  'subscriptions',
  'instancePreferences',
  // A machine's spec, painted on its record (POD-6644).
  'machines',
]

/**
 * POD-6676: agent profiles, workflows and trigger subscriptions, each a pool row
 * of its own keyed by its FEED id, the id a generic edit names: a binding's is
 * its target (`workflowBindingRowId`), a subscription's carries its subscriber
 * (`subscriptionRowId`; its stored `sub_…` id is `subscriptionId`).
 */
const RECORD_COMPANIONS = {
  issueBrief: 'issueBriefs',
  issueDescription: 'issueDescriptions',
  issuePanelTodo: 'issuePanelTodos',
  issuePanelArtifact: 'issuePanelArtifacts',
  issuePanelDeferred: 'issuePanelDeferreds',
  issuePanelState: 'issuePanelStates',

  agentProfile: 'agentProfiles',
  workflow: 'workflows',
  workflowRevision: 'workflowRevisions',
  workflowBinding: 'workflowBindings',
  workflowRun: 'workflowRuns',
  subscription: 'subscriptions',
  // POD-7211: one entry of a Concertmaster's conversation, keyed by its feed
  // id (`concertmasterEntryRowId`); its own id is `entryId`.
  concertmasterEntry: 'concertmasterEntries',
  // POD-7745: one fact of person memory, keyed by its feed id
  // (`memoryFactRowId`, which names its owner); its own id is `factId`.
  memoryFact: 'memoryFacts',
} as const satisfies Record<string, ReplicaKind>
export type RecordCompanion = keyof typeof RECORD_COMPANIONS
const RECORD_COMPANION_KINDS = Object.keys(RECORD_COMPANIONS) as RecordCompanion[]
// side-state: declaration: a fixed table, never written after module initialization
const RECORD_COMPANION_BY_REPLICA = new Map<string, RecordCompanion>(
  RECORD_COMPANION_KINDS.map((kind) => [RECORD_COMPANIONS[kind], kind]),
)
const isRecordCompanion = (kind: string): kind is RecordCompanion =>
  Object.hasOwn(RECORD_COMPANIONS, kind)
// side-state: declaration: a fixed table, never written after module initialization
const BINDING_TARGETS: ReadonlySet<string> = new Set(['global', 'repository', 'issue', 'session'])

/** A record companion's feed id, from its replica row. */
function recordFeedIdOf(kind: RecordCompanion, row: AnyRow): string | undefined {
  if (kind === 'workflowBinding') {
    return BINDING_TARGETS.has(String(row.targetKind)) && typeof row.targetId === 'string'
      ? workflowBindingRowId(row.targetKind as WorkflowBindingTarget, row.targetId)
      : undefined
  }
  if (kind === 'subscription') {
    if (typeof row.id !== 'string' || typeof row.subscriberId !== 'string') return undefined
    if (row.subscriberKind !== 'session' && row.subscriberKind !== 'issue') return undefined
    return subscriptionRowId(row.subscriberKind, row.subscriberId, row.id)
  }
  if (kind === 'concertmasterEntry') {
    return typeof row.sessionId === 'string' && typeof row.entryId === 'string'
      ? concertmasterEntryRowId(row.sessionId, row.entryId)
      : undefined
  }
  if (kind === 'memoryFact') {
    return typeof row.ownerUserId === 'string' && typeof row.factId === 'string'
      ? memoryFactRowId(row.ownerUserId, row.factId)
      : undefined
  }
  return idOf(row) ?? undefined
}

/**
 * POD-6673: each per-user record kind as the pool's entity. A record is a row
 * of its own, keyed by its feed id; the pending log's overlays fold over it.
 */
const PER_USER_KINDS = {
  pin: { replica: 'pins', target: 'pins' },
  userLayout: { replica: 'userLayouts', target: 'userLayouts' },
  tabOrder: { replica: 'tabOrders', target: 'tabOrders' },
  userPreferences: { replica: 'userPreferences', target: 'userPreferences' },

  // POD-6881: an open notice, keyed `noticeRowId`; written by the server only,
  // so nothing is overlaid on it.
  inboxNotice: { replica: 'inboxNotices', target: undefined },
  // POD-6677: the one instance settings record, every member's, keyed
  // `INSTANCE_PREFERENCES_ROW_ID`.
  instancePreferences: { replica: 'instancePreferences', target: 'instancePreferences' },
} as const satisfies Record<string, { replica: ReplicaKind; target: OverlayTarget | undefined }>
type PerUserKind = keyof typeof PER_USER_KINDS
// side-state: declaration: a fixed table, never written after module initialization
const PER_USER_BY_REPLICA = new Map<string, PerUserKind>(
  (Object.keys(PER_USER_KINDS) as PerUserKind[]).map((kind) => [
    PER_USER_KINDS[kind].replica,
    kind,
  ]),
)
const isPerUserKind = (kind: string): kind is PerUserKind => Object.hasOwn(PER_USER_KINDS, kind)
/**
 * POD-7422: the principal's own choices, keyed by what they choose about
 * (`layoutRowId`, `pinRowId`, ...). Clearing one removes its row; choosing
 * again writes the same key. While that write is painted, the row reads as
 * the write, not as the removal the replica recorded: a removal of one's own
 * choice hides nothing anyone else shared. Never an eviction (a revoked
 * share stays gone however it is painted), and never a record with an
 * identity of its own (an issue, a session, a thread).
 */
// side-state: declaration: a fixed table, never written after module initialization
const RECREATABLE: ReadonlySet<string> = new Set<PerUserKind>([
  'pin',
  'userLayout',
  'tabOrder',
  'userPreferences',
])
const NO_OVERLAYS: readonly PendingOverlay[] = []
type PendingByRow = Record<OverlayTarget, PendingRows>

function repoNameOf(path: string): string {
  const tail = machinePathBasename(path)
  return tail ?? path
}

function sessionIdOf(row: AnyRow): string | null {
  return typeof row.sessionId === 'string' ? (row.sessionId as string) : null
}

function idOf(row: AnyRow): string | null {
  return typeof row.id === 'string' ? (row.id as string) : null
}

/** A per-user record's feed id, from its key fields (POD-6673). */
function perUserIdOf(kind: string, row: AnyRow): string | undefined {
  if (kind === 'instancePreferences') return INSTANCE_PREFERENCES_ROW_ID
  if (kind === 'inboxNotice') {
    return typeof row.recipientUserId === 'string' && typeof row.noticeId === 'string'
      ? noticeRowId(asUserId(row.recipientUserId), row.noticeId)
      : undefined
  }
  const user = typeof row.userId === 'string' ? asUserId(row.userId) : undefined
  if (user === undefined) return undefined
  try {
    if (kind === 'pin') return pinRowId(user, row.kind as PinKind, String(row.entityId))
    if (kind === 'userLayout') return layoutRowId(user, String(row.key))
    if (kind === 'tabOrder') return tabOrderRowId(user, String(row.entityId))
    if (kind === 'userPreferences') return userPreferencesRowId(user)
  } catch {
    return undefined
  }
  return undefined
}

/**
 * The pool's transaction log as the feed reads it (POD-5431): the same
 * per-row overlay lists, in the same fold order, as the transaction log's
 * `pendingByRow`. O(1) to ask for: the log keeps them per row.
 */
export interface PooledPending {
  byRow(entity: OverlayTarget): PendingRows
}

/** One target's pending overlays by row, as the feed reads the pool log. */
export interface PendingRows {
  get(id: string): readonly PendingOverlay[] | undefined
  has(id: string): boolean
  keys(): Iterable<string>
}

/** The row source folds the pool's per-row transaction overlays over kernel truth. */
export interface RowSourceOptions {
  readonly pending: PooledPending
}

export function createRowSource(
  runtime: RowSourceRuntime,
  replica: RowSourceReplica,
  options: RowSourceOptions,
): RowSourceHandle & RowSourceRepaint {
  const pooled = options.pending
  if (!pooled) throw new Error('createRowSource: pending overlays are required')
  const rowOf = replica.row?.bind(replica)
  const addressedOf = replica.subscribeAddressedBatch?.bind(replica)
  if (rowOf === undefined || addressedOf === undefined) {
    throw new Error(
      'createRowSource: the per-row feed needs replica.row() and replica.subscribeAddressedBatch() ' +
        '(the kernel facade has both). A replica without them would force a per-kind rebuild.',
    )
  }

  const readRow: NonNullable<RowSourceReplica['row']> = rowOf
  const subscribeAddressed: NonNullable<RowSourceReplica['subscribeAddressedBatch']> = addressedOf
  const listeners = new SideSet<(event: RowSourceEvent) => void>('rowSource.listeners')
  let disposed = false
  const diagnostics = new FeedDiagnostics()
  const exits = new ExitSignals()

  const userStateKeys = new SideMap<string, string>('rowSource.userStateKeys')
  function installUserKey(key: string): string {
    const { entityId } = parseIssueUserStateRowId(key)
    if (authority('issueUserStates', key)) userStateKeys.set(entityId, key)
    else userStateKeys.delete(entityId)
    return entityId
  }
  function seedIssueJoins(): void {
    userStateKeys.clear()
    for (const row of replica.rows('issueUserStates')) {
      if (typeof row.userId === 'string' && typeof row.entityId === 'string') {
        // Composite keys use the same encoding as the facade, including removals.
        userStateKeys.set(
          row.entityId,
          issueUserStateRowId(asUserId(row.userId), asIssueId(row.entityId)),
        )
      }
    }
  }

  const sessionUserKeys = new SideMap<string, string>('rowSource.sessionUserKeys')
  function installSessionUserKey(key: string): string | undefined {
    const parsed = parseSessionUserStateRowId(key)
    if (runtime.principal && parsed.userId !== runtime.principal.userId) return undefined
    const id = parsed.sessionId
    if (authority('sessionUserStates', key)) sessionUserKeys.set(id, key)
    else sessionUserKeys.delete(id)
    return id
  }
  function seedSessionJoins(): void {
    sessionUserKeys.clear()
    for (const row of replica.rows('sessionUserStates')) {
      if (typeof row.userId === 'string' && typeof row.sessionId === 'string') {
        installSessionUserKey(
          sessionUserStateRowId(asUserId(row.userId), asSessionId(row.sessionId)),
        )
      }
    }
  }
  /** One session's view: its row joined with this principal's per-user row
   *  (read, snooze) folded over that row's own pending overlays (POD-4974 S3),
   *  its own fields. Machine and repo companions are joined by readers. A placeholder with no server row yet is the
   *  spawn insert, joined the same way. */
  function sessionInput(id: string, pending: PendingByRow | null): AnyRow | undefined {
    const overlays = pending?.sessions.get(id) ?? NO_OVERLAYS
    const raw =
      authority('sessions', id) ??
      (
        overlays.find((o) => o.op === 'insert') as
          | Extract<PendingOverlay, { op: 'insert' }>
          | undefined
      )?.insert
    if (!raw) return undefined
    const value = raw as AnyRow & SessionValueInput
    const userState = foldRowOverlays(
      sessionUserKeys.has(id)
        ? authority('sessionUserStates', sessionUserKeys.get(id)!)
        : undefined,
      pending?.sessionUserStates.get(id) ?? NO_OVERLAYS,
    )
    const { agentState, activityAt, turnFinishedAt } = sessionRecordValues(value)
    const readPending = !userState && replica.sessionUserStatesLoaded?.() === false
    const { readAt, unread, snoozedUntil } = sessionValues(
      value,
      {
        userStatesLoaded: !readPending,
        userState: userState as { readAt: string | null; snoozedUntil?: string | null } | undefined,
      },
      turnFinishedAt,
    )
    const {
      machineName: _machineName,
      condition: _condition,
      handoffTarget: _handoffTarget,
      displayRef: _displayRef,
      agentState: _agentState,
      ...own
    } = value as typeof value & { agentState?: unknown }
    let memo = composedSessions
    for (const key of [raw, userState ?? NO_USER_STATE]) {
      let next = memo.next.get(key)
      if (!next) {
        next = { next: new WeakMap() }
        memo.next.set(key, next)
      }
      memo = next
    }
    const current = memo.value
    if (
      current !== undefined &&
      current.readAt === readAt &&
      current.unread === unread &&
      (current.readPending === true) === readPending &&
      current.snoozedUntil === snoozedUntil
    )
      return current
    memo.value = {
      ...own,
      ...(agentState && { agentState }),
      activityAt,
      turnFinishedAt,
      readAt,
      unread,
      ...(readPending && { readPending }),
      snoozedUntil,
    }
    return memo.value
  }

  // Pending signals since the last flush.
  const pendingAddresses = new SideMap<string, { kind: ReplicaKind; id: string }>(
    'rowSource.pendingAddresses',
  )
  let pendingReplace: 'bootstrap' | 'rescope' | null = null
  let scheduled = false

  /** Last published values, including bootstrap snapshots. Compare by the
   *  record's own fields before waking the pool; a new replica object alone
   *  is not a client change. Removed rows and scope replacements drop entries. */
  const published = new SideMap<string, RowRecord['value']>('rowSource.published')
  const seededKinds = new SideSet<RowRecord['kind']>('rowSource.seededKinds')

  // Worktree lanes memoized by path signature (path|repoId|repoPath|name|prefix).
  const laneCache = new SideMap<string, { sig: string; lane: SliceWorktree }>('rowSource.laneCache')
  /** The latest repo index, memoized by the `repos` array it was built from. */
  let repoIndex: RepoIndex | null = null
  /** The lanes the arms hold, by path, and the `repos` array they come from.
   *  `held === null` means "the lanes of `heldFrom`, not derived yet": the
   *  source starts that way, so creation reads no repo. */
  let heldFrom: readonly RepoEntry[] = EMPTY
  let held: Map<string, SliceWorktree> | null = null

  const stats: RowSourceStats = {
    rowsVisited: 0,
    enumerations: 0,
    flushes: 0,
    events: 0,
    applyErrors: 0,
    sessionFactsVisited: 0,
    sessionFactsRescanned: 0,
    reset() {
      stats.rowsVisited = 0
      stats.enumerations = 0
      stats.flushes = 0
      stats.events = 0
      stats.applyErrors = 0
      stats.sessionFactsVisited = 0
      stats.sessionFactsRescanned = 0
    },
  }

  function schedule(): void {
    if (scheduled || disposed) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      flush()
    })
  }

  function onAddressed(batch: ReplicaAddressedBatch): void {
    if (disposed) return
    if (batch.type === 'replace') {
      pendingReplace = batch.reason
      pendingAddresses.clear()
    } else {
      if (pendingReplace !== null) return
      for (const row of batch.rows) {
        if (!SLICE_KINDS.has(row.kind)) continue
        pendingAddresses.set(`${row.kind}:${row.id}`, { kind: row.kind, id: row.id })
      }
    }
    schedule()
  }

  function readPending(): PendingByRow {
    return {
      sessions: pooled.byRow('sessions'),
      sessionUserStates: pooled.byRow('sessionUserStates'),
      issueUserStates: pooled.byRow('issueUserStates'),
      issueProjections: pooled.byRow('issueProjections'),
      pins: pooled.byRow('pins'),
      userLayouts: pooled.byRow('userLayouts'),
      tabOrders: pooled.byRow('tabOrders'),
      userPreferences: pooled.byRow('userPreferences'),

      effects: pooled.byRow('effects'),

      subscriptions: pooled.byRow('subscriptions'),
      instancePreferences: pooled.byRow('instancePreferences'),
      machines: pooled.byRow('machines'),
    }
  }

  function authority(kind: ReplicaKind, id: string): AnyRow | undefined {
    try {
      return readRow(kind, id)
    } catch (error) {
      // The side-state guard's error is a test failure, never an absent row (POD-7454).
      if (isSideStateReadError(error)) throw error
      // The facade's row() never throws; a fake that does reads as gone.
      return undefined
    }
  }

  function folded(
    kind: OverlayTarget,
    id: string,
    pending: PendingByRow | null,
  ): AnyRow | undefined {
    const overlays = pending?.[kind].get(id) ?? NO_OVERLAYS
    return foldRowOverlays(authority(kind, id), overlays)
  }

  /** One slice row's current value. `pending: null` resolves server truth
   *  alone — the value the arms hold for a row that had no overlay. */
  const edgeRows = new SideMap<string, { from: string; to: string; type: string }>(
    'rowSource.edgeRows',
  )
  const outgoing = new SideMap<string, SliceIssue['deps']>('rowSource.outgoing')
  const incoming = new SideMap<string, Set<string>>('rowSource.incoming')
  const closure = new SideMap<string, boolean>('rowSource.closure')
  let edgesReady = false
  // Maintained raw ownership facts are read as scalars by IssueModel. They
  // never become part of an issue row or a synthetic issue publication.
  const issueSessionFacts = new IssueSessionFactsIndex()
  let sessionFactsReady = false

  function installSessionFacts(id: string, row: AnyRow | undefined): void {
    const scanned = issueSessionFacts.stats.rescanned
    issueSessionFacts.install(
      id,
      row && {
        issueId: row.issueId,
        agentKind: row.agentKind,
        archived: row.archived,
        status: row.status,
        ...sessionRecordValues(row),
      },
    )
    stats.sessionFactsVisited += 1 + issueSessionFacts.stats.rescanned - scanned
    stats.sessionFactsRescanned += issueSessionFacts.stats.rescanned - scanned
  }

  function ensureSessionFacts(): void {
    if (sessionFactsReady) return
    sessionFactsReady = true
    for (const row of replica.rows('sessions')) {
      const id = sessionIdOf(row)
      if (id !== null) installSessionFacts(id, row)
    }
  }

  function installEdge(id: string, raw: AnyRow | undefined): string[] {
    const before = edgeRows.get(id)
    const after =
      raw === undefined
        ? undefined
        : {
            from: String(raw.fromId ?? raw.from ?? ''),
            to: String(raw.toId ?? raw.to ?? ''),
            type: String(raw.type ?? ''),
          }
    const owners = new Set<string>()
    if (before !== undefined) {
      owners.add(before.from)
      outgoing.set(
        before.from,
        (outgoing.get(before.from) ?? []).filter(
          (e) => !(e.id === before.to && e.type === before.type),
        ),
      )
      if (before.type === 'blocked-by') incoming.get(before.to)?.delete(before.from)
    }
    edgeRows.delete(id)
    if (after !== undefined && after.from && after.to) {
      edgeRows.set(id, after)
      owners.add(after.from)
      outgoing.set(after.from, [
        ...(outgoing.get(after.from) ?? []),
        { id: after.to, type: after.type },
      ])
      if (after.type === 'blocked-by') {
        let ownersOf = incoming.get(after.to)
        if (ownersOf === undefined) {
          ownersOf = new Set()
          incoming.set(after.to, ownersOf)
        }
        ownersOf.add(after.from)
      }
    }
    return [...owners]
  }

  function ensureEdges(): void {
    if (edgesReady) return
    edgesReady = true
    for (const raw of replica.rows('issueDeps')) {
      const id = idOf(raw)
      if (id !== null) installEdge(id, raw)
    }
  }

  function closedInput(id: string): boolean | undefined {
    // Replica blocking is a truth fact. Optimistic stages change their own
    // row immediately, but a neighbour stops blocking only on the server echo.
    const projection = authority('issueProjections', id)
    return projection === undefined ? undefined : isFinished(projection)
  }

  function resolve(
    kind: 'session' | 'issue',
    id: string,
    pending: PendingByRow | null,
  ): RowRecord['value'] {
    if (kind === 'session')
      return foldRowOverlays(sessionInput(id, pending), pending?.sessions.get(id) ?? NO_OVERLAYS) as
        | SliceSession
        | undefined
    ensureEdges()
    ensureSessionFacts()
    const projection = folded('issueProjections', id, pending)
    const userState = foldRowOverlays(
      authority('issueUserStates', userStateKeys.get(id) ?? ''),
      pending?.issueUserStates.get(id) ?? NO_OVERLAYS,
    )
    const gitState = authority('issueGitStates', id)
    const deps = outgoing.get(id) ?? EMPTY
    const blocked = deps.some(
      (edge) => edge.type === 'blocked-by' && closedInput(edge.id) === false,
    )
    return issueInput(projection, userState, gitState, deps, blocked)
  }

  function laneFor(
    path: string,
    repoId: string | null,
    repoPath: string,
    branch?: string,
    isMain?: boolean,
    projectIndex?: number,
    projectAliases?: readonly string[],
    name?: string,
    projectRoot?: boolean,
  ): SliceWorktree {
    const repoName = name ?? repoNameOf(repoPath)
    const sig = `${path}|${repoId ?? ''}|${repoPath}|${repoName}|${branch ?? ''}|${isMain ?? ''}|${projectIndex ?? ''}|${projectAliases?.join(',') ?? ''}|${projectRoot ?? ''}`
    const cached = laneCache.get(path)
    if (cached !== undefined && cached.sig === sig) return cached.lane
    const lane: SliceWorktree = {
      path,
      ...(repoId !== null ? { repoId } : {}),
      repoPath,
      repoName,
      branch,
      isMain,
      projectIndex,
      projectAliases,
      projectRoot,
    }
    laneCache.set(path, { sig, lane })
    return lane
  }

  function repoIdOf(repo: RepoEntry): string | null {
    return typeof repo.repoId === 'string' && repo.repoId.length > 0 ? repo.repoId : null
  }

  function lanesOf(repo: RepoEntry, project: RepoProject): SliceWorktree[] {
    const repoId = repoIdOf(repo)
    const lanes = [
      laneFor(
        repo.path,
        repoId,
        repo.path,
        repo.branch,
        true,
        project.index,
        project.aliases,
        project.name,
        machinePathsEqual(project.path, repo.path),
      ),
    ]
    for (const wt of repo.worktrees ?? [])
      lanes.push(
        laneFor(
          wt.path,
          repoId,
          repo.path,
          wt.branch,
          false,
          project.index,
          project.aliases,
          project.name,
          false,
        ),
      )
    return lanes
  }

  /** The registered repositories, derived from the checkout records (POD-6644). */
  function currentRepos(): readonly RepoEntry[] {
    try {
      return repositoriesFromCheckouts(replica.rows('checkouts') as readonly CheckoutWire[])
    } catch (error) {
      if (isSideStateReadError(error)) throw error
      return EMPTY
    }
  }

  /**
   * One machine as the pool holds it: its record, joined with my own access
   * row (POD-6644). Live facts (online, presence) are the model's, from the
   * LiveStore; nothing here reads them.
   */
  function machineRow(
    id: string,
    pending: PendingByRow | null = readPending(),
  ): AnyRow | undefined {
    // A rename or pin queued on this device shows at once (ADR 12 D3).
    const record = folded('machines', id, pending)
    if (!record) return undefined
    const principal = runtime.principal?.userId
    const access =
      principal === undefined
        ? undefined
        : authority('machineAccess', machineAccessRowId(asUserId(principal), asMachineId(id)))
    const cloud = authority('cloudMachines', id)
    if (!access) return cloud ? { ...record, cloud } : record
    const { userId: _user, machineId: _machine, ...mine } = access as Record<string, unknown>
    return { ...mine, ...record, ...(cloud ? { cloud } : {}) }
  }

  /** The repo roots (standalone duplicates of linked worktrees dropped) and
   *  the repoId → roots index, rebuilt only when discovery hands the engine a
   *  new `repos` array. A whole-list pass: callers count it. */
  function indexFor(repos: readonly RepoEntry[]): RepoIndex {
    if (repoIndex?.from === repos) return repoIndex
    const linked = new Set<string>()
    for (const repo of repos)
      for (const wt of repo.worktrees ?? []) linked.add(machinePathKey(wt.path))
    const roots: RepoEntry[] = []
    const byId = new Map<string, RepoEntry[]>()
    for (const repo of repos) {
      if (linked.has(machinePathKey(repo.path))) continue
      roots.push(repo)
      const id = repoIdOf(repo)
      if (id === null) continue
      const list = byId.get(id)
      if (list) list.push(repo)
      else byId.set(id, [repo])
    }
    const groups = new Map<string, RepoEntry[]>()
    for (const repo of roots) {
      const origin = normalizeOriginUrl(repo.originUrl)
      const key =
        repoIdOf(repo) ??
        (origin || `__no_remote__:${repo.machineId ?? ''}:${machinePathKey(repo.path)}`)
      const group = groups.get(key)
      if (group) group.push(repo)
      else groups.set(key, [repo])
    }
    const projects: RepoIndex['projects'] = new Map()
    let index = 0
    for (const group of groups.values()) {
      const first = group[0]!
      const origin = group.map((repo) => normalizeOriginUrl(repo.originUrl)).find(Boolean)
      const aliases = [
        repoIdOf(first),
        first.path,
        ...group.filter((repo) => repo.machineId !== undefined).map((repo) => repo.path),
      ].filter((key): key is string => key !== null)
      const project = {
        index: index++,
        path: first.path,
        aliases,
        name: repoNameFromOrigin(origin) ?? repoNameOf(first.path),
      }
      for (const repo of group) projects.set(repo, project)
    }
    repoIndex = { from: repos, roots, byId, projects }
    return repoIndex
  }

  /** Every lane of `repos`, by path, each one resolved (and counted). */
  function lanesByPath(repos: readonly RepoEntry[]): Map<string, SliceWorktree> {
    // Kept as the held lanes (`held`): side state from then on.
    const out = new SideMap<string, SliceWorktree>('rowSource.heldLanes')
    const index = indexFor(repos)
    for (const repo of index.roots) {
      for (const lane of lanesOf(repo, index.projects.get(repo)!)) {
        stats.rowsVisited += 1
        out.set(lane.path, lane)
      }
    }
    return out
  }

  function repoRow(id: string): AnyRow | undefined {
    const raw = authority('repos', id)
    if (!raw) return undefined
    // The repositories the arms hold: kept current by every checkout address
    // and every replace, so a repo change reads no checkout list (POD-6644).
    const roots = indexFor(heldFrom).byId.get(id)
    return { ...raw, repoPath: raw.repoPath ?? roots?.[0]?.path ?? '' }
  }

  /**
   * An effect record with its session target stamped flat (POD-6397), so the
   * `effect.session` relation keys on a field like every other relation does.
   */
  /** One effect row as the pool holds it: server truth with this device's
   *  pending decision painted on (POD-6674), its target stamped. */
  function effectOf(id: string, pending: PendingByRow | null): AnyRow | undefined {
    return effectRow(folded('effects', id, pending))
  }

  /**
   * One profile, workflow or subscription row as the pool holds it (POD-6676):
   * server truth, a subscription with this device's pending toggle or removal
   * folded on, keyed and stamped with its feed id.
   */
  function recordRow(
    kind: RecordCompanion,
    feedId: string,
    pending: PendingByRow | null,
  ): AnyRow | undefined {
    const raw = authority(RECORD_COMPANIONS[kind], feedId)
    if (kind === 'subscription') {
      const value = foldRowOverlays(raw, pending?.subscriptions.get(feedId) ?? NO_OVERLAYS)
      return value === undefined
        ? undefined
        : { ...value, id: feedId, subscriptionId: raw?.id ?? value.id }
    }
    if (raw === undefined) return undefined
    return kind === 'workflowBinding' || kind === 'concertmasterEntry' || kind === 'memoryFact'
      ? { ...raw, id: feedId }
      : raw
  }

  /** Every resident row of one record companion. */
  function recordRows(kind: RecordCompanion, pending: PendingByRow | null): RowRecord[] {
    return replica.rows(RECORD_COMPANIONS[kind]).flatMap((raw) => {
      const id = recordFeedIdOf(kind, raw as AnyRow)
      if (id === undefined) return []
      stats.rowsVisited += 1
      const value = recordRow(kind, id, pending)
      return value === undefined ? [] : [{ kind, id, value }]
    })
  }

  function effectRow(raw: AnyRow | undefined): AnyRow | undefined {
    if (!raw) return undefined
    // Whether the viewer is one it is routed to (POD-6674): an approval reaches
    // the readers of its issue too, but only its deciders are offered it (its
    // owner, or the admins when the owner may not run its operation).
    const viewer = runtime.principal?.userId
    const deciders = raw['deciders']
    const forViewer =
      viewer !== undefined &&
      (Array.isArray(deciders) ? deciders.includes(viewer) : raw['createdBy'] === viewer)
    const target = raw['target'] as { kind?: unknown; id?: unknown } | undefined
    if (typeof target?.id !== 'string') return { ...raw, forViewer }
    if (target.kind === 'session') return { ...raw, sessionId: target.id, forViewer }
    if (target.kind === 'issue') return { ...raw, issueId: target.id, forViewer }
    return { ...raw, forViewer }
  }

  /**
   * One per-user record as the pool holds it (POD-6673): the replica's row with
   * this log's overlays folded over it, its feed id stamped as `id`. A
   * preferences record arrives flat, one field per leaf path; the pool holds it
   * resolved, each group whole with its defaults, so a reader reads
   * `roles.coding.model` as it reads it everywhere else.
   */
  function perUserRow(
    kind: PerUserKind,
    id: string,
    pending: PendingByRow | null,
  ): AnyRow | undefined {
    const { replica: replicaKind, target } = PER_USER_KINDS[kind]
    const raw = authority(replicaKind, id)
    const value =
      target === undefined ? raw : foldRowOverlays(raw, pending?.[target].get(id) ?? NO_OVERLAYS)
    if (kind === 'userPreferences') {
      // The principal's settings are always there: a record never written is
      // every default (an absent leaf is "never chosen").
      if (value === undefined && id !== runtime.principal?.userId) return undefined
      return { ...resolveUserPreferences(value, asUserId(id)), id }
    }
    if (kind === 'instancePreferences') {
      // Flat on the wire, one field per leaf path; resolved here, each group
      // whole with its defaults (POD-6677). Absent until its first publication.
      if (value === undefined) return undefined
      return { ...resolveInstancePreferences(value), id }
    }
    if (value === undefined) return undefined
    return { ...value, id }
  }

  function perUserRows(kind: PerUserKind, pending: PendingByRow | null): RowRecord[] {
    const { replica: replicaKind, target } = PER_USER_KINDS[kind]
    const ids = new Set<string>()
    for (const raw of replica.rows(replicaKind)) {
      const id = perUserIdOf(kind, raw)
      if (id !== undefined) ids.add(id)
    }
    if (target !== undefined) for (const id of pending?.[target].keys() ?? []) ids.add(id)
    const principal = runtime.principal?.userId
    if (kind === 'userPreferences' && principal !== undefined)
      ids.add(userPreferencesRowId(asUserId(principal)))
    const out: RowRecord[] = []
    for (const id of ids) {
      stats.rowsVisited += 1
      const value = perUserRow(kind, id, pending)
      if (value !== undefined) out.push({ kind, id, value })
    }
    return out
  }

  function companions(
    kind: 'repo' | 'machine' | 'automation' | 'automationRun' | 'effect',
  ): RowRecord[] {
    const replicaKind = {
      repo: 'repos',
      machine: 'machines',
      automation: 'automations',
      automationRun: 'automationRuns',
      effect: 'effects',
    } as const
    return replica.rows(replicaKind[kind]).flatMap((raw) => {
      const id = idOf(raw)
      if (!id) return []
      stats.rowsVisited += 1
      return [
        {
          kind,
          id,
          value:
            kind === 'repo'
              ? repoRow(id)
              : kind === 'machine'
                ? machineRow(id)
                : kind === 'effect'
                  ? effectRow(foldRowOverlays(raw, readPending().effects.get(id) ?? NO_OVERLAYS))
                  : raw,
        },
      ]
    })
  }

  /** A discovery since the last flush: the lanes that appeared, changed value
   *  or left, diffed by path against what the arms hold (POD-4606). */
  function discoveryRows(into: Map<string, RowRecord>): void {
    const repos = currentRepos()
    if (repos === heldFrom) return
    stats.enumerations += 1
    const before = held ?? lanesByPath(heldFrom)
    const after = lanesByPath(repos)
    for (const [path, lane] of after) {
      if (before.get(path) !== lane)
        into.set(`worktree:${path}`, { kind: 'worktree', id: path, value: lane })
    }
    for (const path of before.keys()) {
      if (after.has(path)) continue
      stats.rowsVisited += 1
      laneCache.delete(path)
      into.set(`worktree:${path}`, { kind: 'worktree', id: path, value: undefined })
    }
    heldFrom = repos
    held = after
  }

  /** Keep the previously emitted object when the fold recomposed an equal one. */
  function retain(key: string, value: RowRecord['value']): RowRecord['value'] {
    if (!published.has(key)) return value
    const previous = published.get(key)
    return previous !== undefined && value !== undefined && compareStructural(previous, value)
      ? previous
      : value
  }

  function enumerateIds(kind: 'session' | 'issue', pending: PendingByRow): string[] {
    const ids: string[] = []
    const seen = new Set<string>()
    const add = (id: string | null): void => {
      if (id === null || seen.has(id)) return
      seen.add(id)
      ids.push(id)
    }
    if (kind === 'session') {
      for (const row of replica.rows('sessions')) add(sessionIdOf(row))
      for (const id of pending.sessions.keys()) add(id)
      for (const id of pending.sessionUserStates.keys()) add(id)
    } else {
      for (const row of replica.rows('issueProjections')) add(idOf(row))
      for (const id of pending.issueUserStates.keys()) add(id)
      for (const id of pending.issueProjections.keys()) add(id)
    }
    return ids
  }

  // IDs and source positions for this one bootstrap, never row values.
  const bootstrapOrders = new SideMap<'session' | 'issue', Map<string, number>>(
    'rowSource.bootstrapOrders',
  )
  function bootstrapOrder(kind: 'session' | 'issue', pending: PendingByRow): Map<string, number> {
    let order = bootstrapOrders.get(kind)
    if (!order) {
      order = new Map(enumerateIds(kind, pending).map((id, at) => [id, at + 1]))
      bootstrapOrders.set(kind, order)
    }
    return order
  }
  function bootstrapPosition(kind: 'session' | 'issue', id: string): number {
    const order = bootstrapOrder(kind, readPending())
    let position = order.get(id)
    if (position === undefined) {
      position = order.size + 1
      order.set(id, position)
    }
    return position
  }

  /** One gesture's ID closure over the existing raw ownership index and the
   * declared provenance/collapse rules. Values stay in the source and pool. */
  function bootstrapRelated(issueId: string) {
    const loader = replica.loader?.()
    if (!loader) return undefined
    let rootId = issueId
    const ancestors = new Set<string>()
    while (!ancestors.has(rootId)) {
      ancestors.add(rootId)
      const current = row('issue', rootId) ?? loader.stubOf('issueProjection', rootId)
      const parentId = (current as AnyRow | undefined)?.parentId
      if (typeof parentId !== 'string') break
      const parent = row('issue', parentId) ?? loader.stubOf('issueProjection', parentId)
      if (!parent || (parent as AnyRow).archived || (parent as AnyRow).deletedAt) break
      rootId = parentId
    }
    const pending = readPending()
    const issueIds = new Set<string>()
    const formal = [rootId, ...ancestors]
    for (let at = 0; at < formal.length; at++) {
      const id = formal[at]!
      if (issueIds.has(id)) continue
      const value = row('issue', id) as AnyRow | undefined
      if (!value) continue
      if (id !== rootId && !SCHEMA.issue.relations.parent!.where?.test(value)) continue
      issueIds.add(id)
      for (const child of new Set([
        ...loader.stubsByParent(id),
        ...pending.issueProjections.keys(),
      ])) {
        const current = row('issue', child) as AnyRow | undefined
        if (current?.parentId === id) formal.push(child)
      }
    }
    if (!issueIds.has(issueId) || !issueIds.has(rootId)) return undefined
    const sessionIds = new Set<string>()
    const started = new Map<string, string[]>()
    for (const id of enumerateIds('issue', pending)) {
      const projection = pending.issueProjections.has(id)
        ? row('issue', id)
        : readRow('issueProjections', id)
      const starter = (projection as AnyRow | undefined)?.startedBySession
      if (typeof starter !== 'string') continue
      let candidates = started.get(starter)
      if (!candidates) {
        candidates = []
        started.set(starter, candidates)
      }
      candidates.push(id)
    }
    const pendingOwners = new Map<string, string[]>()
    for (const id of pending.sessions.keys()) {
      const session = row('session', id) as AnyRow | undefined
      if (typeof session?.issueId !== 'string') continue
      let ids = pendingOwners.get(session.issueId)
      if (!ids) {
        ids = []
        pendingOwners.set(session.issueId, ids)
      }
      ids.push(id)
    }
    const todo = [...issueIds]
    for (let at = 0; at < todo.length; at++) {
      const id = todo[at]!
      for (const sessionId of [
        ...issueSessionFacts.sessionIds(id),
        ...(pendingOwners.get(id) ?? []),
      ]) {
        // A pending detach wins over the raw ownership summary too.
        const session = row('session', sessionId) as AnyRow | undefined
        if (session?.issueId !== id || sessionIds.has(sessionId)) continue
        sessionIds.add(sessionId)
        for (const candidate of started.get(sessionId) ?? []) {
          if (issueIds.has(candidate)) continue
          const value = row('issue', candidate) as AnyRow | undefined
          const relation = SCHEMA.issue.relations.missionStartedBy!
          if (!value || relation.kind !== 'belongsTo' || !relation.where?.test(value)) continue
          issueIds.add(candidate)
          todo.push(candidate)
        }
      }
    }
    // Resume twins can belong to another issue. Admit the entire group so a
    // partial graph cannot choose a different survivor for the early pane.
    const collapse = SCHEMA.session.collapse!
    const resumes = new Set<string>()
    for (const id of sessionIds) {
      const value = row('session', id)
      const key = value && collapse.groupKey(value as AnyRow)
      if (key) resumes.add(key)
    }
    if (resumes.size)
      for (const id of enumerateIds('session', pending)) {
        const value = pending.sessions.has(id) ? row('session', id) : readRow('sessions', id)
        const key = value && collapse.groupKey(value as AnyRow)
        if (key && resumes.has(key)) sessionIds.add(id)
      }
    return {
      rootId,
      rows: [
        ...[...issueIds].map((id) => ({ kind: 'issue' as const, id })),
        ...[...sessionIds].map((id) => ({ kind: 'session' as const, id })),
      ],
    }
  }

  /** Every row of one kind, once: server truth folded with pending overlays,
   *  plus pending inserts no server row covers yet. */
  function* enumerate(
    kind: 'session' | 'issue',
    pending: PendingByRow,
    bootstrapping = false,
  ): Generator<RowRecord> {
    const order = bootstrapping ? bootstrapOrder(kind, pending) : undefined
    const ids = order ? [...order.keys()] : enumerateIds(kind, pending)
    for (const id of ids) {
      stats.rowsVisited += 1
      const value = retain(`${kind}:${id}`, resolve(kind, id, pending))
      if (kind === 'issue') {
        const closed = closedInput(id)
        if (closed !== undefined) closure.set(id, closed)
      }
      // An insert a server row already covers, or a patch on a row that is
      // gone, resolves to nothing: not a row.
      if (value !== undefined)
        yield { kind, id, value, ...(order ? { sourcePosition: order.get(id) } : {}) }
    }
  }

  /** Every current lane, inside a replace or a `snapshot()` (whose one
   *  enumeration covers it). Derived for the array the arms hold, it is that
   *  array's lanes: kept, so a later discovery diffs without re-deriving. */
  function allLanes(): RowRecord[] {
    const repos = currentRepos()
    const lanes = lanesByPath(repos)
    if (held === null && repos === heldFrom) held = lanes
    const out: RowRecord[] = []
    for (const [path, lane] of lanes) out.push({ kind: 'worktree', id: path, value: lane })
    return out
  }

  function flush(): RowSourceEvent | null {
    return runInAction(flushPending)
  }

  function flushPending(): RowSourceEvent | null {
    if (disposed) return null
    const recovering = diagnostics.resyncPending
    const hadReplace = pendingReplace !== null || recovering
    const addresses = [...pendingAddresses.values()]
    pendingAddresses.clear()
    pendingReplace = null
    if (!hadReplace && addresses.length === 0) return null

    const pending = readPending()

    stats.flushes += 1
    if (hadReplace) {
      bootstrapOrders.clear()
      diagnostics.resyncPending = false
      if (recovering) diagnostics.replaceResyncs += 1
      seedIssueJoins()
      seedSessionJoins()
      edgesReady = false
      edgeRows.clear()
      outgoing.clear()
      incoming.clear()
      closure.clear()
      ensureEdges()
      sessionFactsReady = false
      issueSessionFacts.clear()
      ensureSessionFacts()
      stats.enumerations += 1
      const lanes = allLanes()
      // Every subscriber now holds these lanes.
      heldFrom = currentRepos()
      held = new SideMap(
        'rowSource.heldLanes',
        lanes.map((row) => [row.id, row.value as SliceWorktree]),
      )
      const event: RowSourceEvent = {
        type: 'replace',
        rows: [
          ...enumerate('session', pending),
          ...enumerate('issue', pending),
          ...lanes,
          ...companions('repo'),
          ...companions('machine'),
          ...companions('effect'),
          ...(Object.keys(PER_USER_KINDS) as PerUserKind[]).flatMap((kind) =>
            perUserRows(kind, pending),
          ),
          ...RECORD_COMPANION_KINDS.flatMap((kind) => recordRows(kind, pending)),
        ],
      }
      emit(event, recovering)
      return event
    }

    const byKey = new Map<string, RowRecord>()
    // 0. Discovery: lanes a checkout change moved. Only a checkout address
    //    reads the checkout list (POD-6644).
    if (addresses.some((address) => address.kind === 'checkouts')) discoveryRows(byKey)
    // 1. Resolve kernel-addressed rows; publish only changed client values.
    const addressed = new Map<string, { kind: 'session' | 'issue'; id: string }>()
    for (const address of addresses) {
      if (address.kind === 'repos') {
        stats.rowsVisited += 1
        byKey.set(`repo:${address.id}`, {
          kind: 'repo',
          id: address.id,
          value: repoRow(address.id),
        })
        continue
      }
      if (address.kind === 'sessionUserStates') {
        const id = installSessionUserKey(address.id)
        if (id) addressed.set(`session:${id}`, { kind: 'session', id })
        continue
      }
      if (address.kind === 'machines' || address.kind === 'cloudMachines') {
        stats.rowsVisited += 1
        byKey.set(`machine:${address.id}`, {
          kind: 'machine',
          id: address.id,
          value: machineRow(address.id),
        })
        continue
      }
      if (address.kind === 'machineAccess') {
        let machineId: string
        try {
          machineId = parseMachineAccessRowId(address.id).machineId
        } catch {
          continue
        }
        stats.rowsVisited += 1
        byKey.set(`machine:${machineId}`, {
          kind: 'machine',
          id: machineId,
          value: machineRow(machineId),
        })
        continue
      }
      // A checkout moved: the lanes follow through discovery above.
      if (address.kind === 'checkouts') continue
      const perUser = PER_USER_BY_REPLICA.get(address.kind)
      if (perUser !== undefined) {
        stats.rowsVisited += 1
        byKey.set(`${perUser}:${address.id}`, {
          kind: perUser,
          id: address.id,
          value: perUserRow(perUser, address.id, pending),
        })
        continue
      }
      if (address.kind === 'effects') {
        stats.rowsVisited += 1
        byKey.set(`effect:${address.id}`, {
          kind: 'effect',
          id: address.id,
          value: effectOf(address.id, readPending()),
        })
        continue
      }
      const record = RECORD_COMPANION_BY_REPLICA.get(address.kind)
      if (record !== undefined) {
        stats.rowsVisited += 1
        byKey.set(`${record}:${address.id}`, {
          kind: record,
          id: address.id,
          value: recordRow(record, address.id, readPending()),
        })
        continue
      }
      if (address.kind === 'automations' || address.kind === 'automationRuns') {
        const kind = address.kind === 'automations' ? 'automation' : 'automationRun'
        stats.rowsVisited += 1
        byKey.set(`${kind}:${address.id}`, {
          kind,
          id: address.id,
          value: authority(address.kind, address.id),
        })
        continue
      }
      if (address.kind === 'issueUserStates') {
        const owner = installUserKey(address.id)
        addressed.set(`issue:${owner}`, { kind: 'issue', id: owner })
        continue
      }
      if (address.kind === 'issueGitStates') {
        addressed.set(`issue:${address.id}`, { kind: 'issue', id: address.id })
        continue
      }
      if (address.kind === 'sessions') {
        ensureSessionFacts()
        installSessionFacts(address.id, authority('sessions', address.id))
        addressed.set(`session:${address.id}`, { kind: 'session', id: address.id })
        continue
      }
      if (address.kind === 'issueDeps') {
        ensureEdges()
        for (const owner of installEdge(address.id, authority('issueDeps', address.id))) {
          addressed.set(`issue:${owner}`, { kind: 'issue', id: owner })
        }
      } else {
        addressed.set(`issue:${address.id}`, { kind: 'issue', id: address.id })
        const closed = closedInput(address.id)
        if (closure.get(address.id) !== closed) {
          for (const owner of incoming.get(address.id) ?? EMPTY)
            addressed.set(`issue:${owner}`, { kind: 'issue', id: owner })
        }
        if (closed === undefined) closure.delete(address.id)
        else closure.set(address.id, closed)
      }
    }
    for (const [key, { kind, id }] of addressed) {
      stats.rowsVisited += 1
      byKey.set(key, { kind, id, value: resolve(kind, id, pending) })
    }

    // Pending-log changes (including retirement and rollback) already name
    // their rows through repaint. Feed changes above reconcile their own
    // overlays; unrelated pending rows need no work on this publication.

    // The feed named these rows: their exits may have moved even where the
    // payload did not (POD-7422).
    for (const key of byKey.keys()) exits.moved(key)
    return publishUpdate(byKey.values())
  }

  function publishUpdate(records: Iterable<RowRecord>): RowSourceEvent | null {
    const rows: RowRecord[] = []
    for (const record of records) {
      const key = `${record.kind}:${record.id}`
      const value = retain(key, record.value)
      if (published.has(key) && value === published.get(key)) continue
      rows.push({ ...record, value })
    }
    if (rows.length === 0) return null
    const event: RowSourceEvent = { type: 'update', rows }
    emit(event)
    return event
  }

  function emit(event: RowSourceEvent, recovering = false): void {
    stats.events += 1
    if (event.type === 'replace') {
      published.clear()
      exits.movedAll()
    }
    for (const { kind, id, value } of event.rows) {
      seededKinds.add(kind)
      const key = `${kind}:${id}`
      if (value === undefined) published.delete(key)
      else published.set(key, value)
    }
    function failed(kind: 'listener', error: unknown): void {
      stats.applyErrors += 1
      diagnostics.resyncPending = true
      // One automatic recovery per failing publication. A recovery that also
      // fails waits for the next signal/explicit flush, rather than starving
      // the event loop with an unbounded microtask chain.
      if (!recovering) schedule()
      diagnostics.report(`${kind}:${event.type}`, error)
    }
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch (error) {
        // Preserve observer isolation, but replace the potentially partial
        // pool before delivering another incremental publication.
        failed('listener', error)
      }
    }
  }

  function* snapshotRows(kind: RowRecord['kind'], bootstrapping = false): Generator<RowRecord> {
    // Fail fast (POD-4574): reading a disposed source silently serves
    // whatever it last held — a stale arm reads stale rows and matches
    // nothing, which once looked like a 54-row rollup bug. Both arms get it.
    if (disposed) {
      throw new Error(
        'createRowSource: snapshot() on a disposed source (the principal switched; rebind first)',
      )
    }
    stats.enumerations += 1
    const initial = !seededKinds.has(kind)
    seededKinds.add(kind)
    // Message and interaction rows belong to NoticeSource; this source only
    // enumerates its own core records when the generic pool asks for a kind.
    const rows = isPerUserKind(kind)
      ? perUserRows(kind, readPending())
      : isRecordCompanion(kind)
        ? recordRows(kind, readPending())
        : kind === 'repo' ||
            kind === 'machine' ||
            kind === 'automation' ||
            kind === 'automationRun' ||
            kind === 'effect'
          ? companions(kind)
          : kind === 'worktree'
            ? allLanes()
            : kind === 'issue' || kind === 'session'
              ? enumerate(kind, readPending(), bootstrapping)
              : []
    for (const record of rows) {
      const key = `${record.kind}:${record.id}`
      const value = retain(key, record.value)
      // Later snapshots may serve fresh truth before its scheduled flush.
      // They must not hide that change from existing subscribers.
      if ((initial || bootstrapping) && !published.has(key)) published.set(key, value)
      yield { ...record, value }
    }
  }

  function snapshot(kind: RowRecord['kind']): RowRecord[] {
    return [...snapshotRows(kind)]
  }

  function* bootstrapRows(): Generator<RowRecord> {
    for (const kind of [
      'session',
      'issue',
      'worktree',
      'repo',
      'machine',
      'automation',
      'automationRun',
      'effect',
      ...(Object.keys(PER_USER_KINDS) as PerUserKind[]),
      ...RECORD_COMPANION_KINDS,
    ] as const)
      yield* snapshotRows(kind, true)
  }

  /** One row by id, as `snapshot(kind)` would carry it, with no enumeration
   *  (a pool asking whether the device holds a row). Keeps the object last emitted
   *  when the fold recomposed an equal one; leaves the emit memo alone, so
   *  the next flush still emits whatever moved. Throws on a disposed source,
   *  like `snapshot()` (POD-4574). */
  function row(kind: 'issue' | 'session', id: string): RowRecord['value'] {
    if (disposed) {
      throw new Error(
        'createRowSource: row() on a disposed source (the principal switched; rebind first)',
      )
    }
    stats.rowsVisited += 1
    return retain(`${kind}:${id}`, resolve(kind, id, readPending()))
  }

  /** POD-7422: the pending log makes a recreatable row again (not its removal). */
  function paintedOverRemoval(kind: PerUserKind, id: string): boolean {
    const target = PER_USER_KINDS[kind].target
    if (target === undefined || !pooled.byRow(target).has(id)) return false
    return perUserRow(kind, id, readPending()) !== undefined
  }

  const source: RowSource = {
    diagnostics,
    issueSessionFact: issueSessionFacts.read,
    snapshot,
    bootstrapRows,
    bootstrapPosition,
    releaseBootstrap: () => bootstrapOrders.clear(),
    bootstrapRelated,
    // The per-user records (POD-6673, POD-6675) are companions too: a pool
    // attached over a replica that already holds them (a warm start, a seeded
    // fixture) paints them from its first publication, not only after the next
    // replace.
    // POD-6676's profiles, workflows and subscriptions likewise.
    companions: () => [
      ...snapshot('repo'),
      ...snapshot('machine'),
      ...snapshot('automation'),
      ...snapshot('automationRun'),
      ...snapshot('effect'),
      ...(Object.keys(PER_USER_KINDS) as PerUserKind[]).flatMap((kind) =>
        perUserRows(kind, readPending()),
      ),
      ...RECORD_COMPANION_KINDS.flatMap((kind) => snapshot(kind)),
    ],
    row,
    exitKind(kind, id) {
      const entity = kind === 'issue' ? 'issueProjection' : kind
      // untracked-read: row-exit-kind
      const exit = signalledRead(() => replica.exitKind?.(entity, id))
      if (exit === undefined) return undefined
      // TRACKED from here (POD-7422): the row's way back moves this signal.
      exits.observe(`${kind}:${id}`)
      if (
        exit === 'removed' &&
        RECREATABLE.has(kind) &&
        paintedOverRemoval(kind as PerUserKind, id)
      )
        return undefined
      return exit
    },
    ...(replica.issueIdByRef
      ? {
          issueIdByRef(ref: string): string | undefined {
            if (disposed) throw new Error('createRowSource: issueIdByRef() on a disposed source')
            return replica.issueIdByRef!(ref)
          },
        }
      : {}),
    ...(replica.issueIdsByRef
      ? {
          issueIdsByRef(ref: string): readonly string[] {
            if (disposed) throw new Error('createRowSource: issueIdsByRef() on a disposed source')
            return replica.issueIdsByRef!(ref)
          },
        }
      : {}),
    ...(replica.loader ? { loader: () => (disposed ? undefined : replica.loader?.()) } : {}),
    subscribe(listener: (event: RowSourceEvent) => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  const offs: Array<() => void> = []
  offs.push(subscribeAddressed(onAddressed))
  // The feed reads no runtime publication but discovery: kernel addresses and the log's repaint
  // name their rows, so only a moved `repos` array is a signal.
  heldFrom = currentRepos()

  function repaint(
    rows: Iterable<{ readonly kind: RepaintKind; readonly id: string }>,
  ): RowSourceEvent | null {
    if (disposed) return null
    if (diagnostics.resyncPending) return flush()
    const pending = readPending()
    const byKey = new Map<string, RowRecord>()
    for (const { kind, id } of rows) {
      const key = `${kind}:${id}`
      if (byKey.has(key)) continue
      stats.rowsVisited += 1
      // A paint over a cleared choice reads as present (`exitKind`), and its
      // retirement or refusal as removed again (POD-7422).
      exits.moved(key)
      if (isPerUserKind(kind)) {
        // Warm companions may already be in the pool before their first feed
        // publication. A remove must compare against that existing truth.
        const held = published.has(key) ? published.get(key) : perUserRow(kind, id, null)
        const value = retain(key, perUserRow(kind, id, pending))
        if (value !== held) byKey.set(key, { kind, id, value })
        continue
      }
      // A machine's spec, painted on its record (POD-6644).
      if (kind === 'machine') {
        const held = published.has(key) ? published.get(key) : machineRow(id, null)
        const value = retain(key, machineRow(id, pending))
        if (value !== held) byKey.set(key, { kind, id, value })
        continue
      }
      // A human gate's decision, painted on its effect record (POD-6674).
      if (kind === 'effect') {
        const held = published.has(key) ? published.get(key) : effectOf(id, null)
        const value = retain(key, effectOf(id, pending))
        if (value !== held) byKey.set(key, { kind, id, value })
        continue
      }
      // A subscription's toggle or removal (POD-6676).
      if (kind === 'subscription') {
        const held = published.has(key) ? published.get(key) : recordRow(kind, id, null)
        const value = retain(key, recordRow(kind, id, pending))
        if (value !== held) byKey.set(key, { kind, id, value })
        continue
      }
      const held = published.has(key) ? published.get(key) : resolve(kind, id, null)
      const value = retain(key, resolve(kind, id, pending))
      if (value !== held) byKey.set(key, { kind, id, value })
    }
    return publishUpdate(byKey.values())
  }

  function truth(entity: OverlayTarget, id: string): AnyRow | undefined {
    if (disposed) return undefined
    switch (entity) {
      case 'sessions':
        return sessionInput(id, null)
      case 'issueProjections':
        return authority('issueProjections', id)
      // The per-user keys are computed from the principal rather than read off
      // the join maps: those are installed by the next flush, and a truth read
      // inside a kernel batch (settlement) must see the row that batch wrote.
      case 'issueUserStates': {
        const principal = runtime.principal?.userId
        const key =
          principal === undefined
            ? userStateKeys.get(id)
            : issueUserStateRowId(asUserId(principal), asIssueId(id))
        return key === undefined ? undefined : authority('issueUserStates', key)
      }
      case 'sessionUserStates': {
        const principal = runtime.principal?.userId
        const key =
          principal === undefined
            ? sessionUserKeys.get(id)
            : sessionUserStateRowId(asUserId(principal), asSessionId(id))
        return key === undefined ? undefined : authority('sessionUserStates', key)
      }
      // A standalone per-user record is its replica row, by its own id.
      case 'pins':
      case 'userLayouts':
      case 'tabOrders':
      case 'userPreferences':
      case 'instancePreferences':
        return authority(entity, id)
      case 'effects':
        return authority('effects', id)
      case 'subscriptions':
        return authority('subscriptions', id)
      case 'machines':
        return authority('machines', id)
    }
  }

  // Bootstrap the declared small summaries here, before an addressed update
  // can arrive. Neither the first heartbeat nor the first edge change may
  // hide a whole-kind scan inside an ordinary publication.
  ensureEdges()
  ensureSessionFacts()
  seedIssueJoins()
  seedSessionJoins()

  // Seed the publication memo with the rows already painted at creation, so the
  // first flush compares against what `snapshot()` would have served. O(pending).
  try {
    const pending = readPending()
    for (const kind of OVERLAID) {
      for (const id of pending[kind].keys()) {
        if (kind === 'effects') {
          published.set(`effect:${id}`, effectOf(id, pending))
          continue
        }
        if (kind === 'subscriptions') {
          published.set(`subscription:${id}`, recordRow('subscription', id, pending))
          continue
        }
        if (kind === 'machines') {
          published.set(`machine:${id}`, machineRow(id, pending))
          continue
        }
        const row = kind === 'sessions' || kind === 'sessionUserStates' ? 'session' : 'issue'
        published.set(`${row}:${id}`, resolve(row, id, pending))
      }
    }
  } catch {
    // A runtime that cannot answer yet seeds empty; the first flush heals.
  }

  return {
    source,
    stats,
    flush,
    repaint,
    truth,
    dispose() {
      if (disposed) return
      disposed = true
      for (const off of offs.splice(0)) {
        try {
          off()
        } catch {
          // Teardown is best-effort, matching the engine lifecycle contract.
        }
      }
      listeners.clear()
      issueSessionFacts.clear()
      diagnostics.resyncPending = false
      pendingAddresses.clear()
      published.clear()
      seededKinds.clear()
      bootstrapOrders.clear()
      held = null
      repoIndex = null
    },
  }
}

const EMPTY: readonly never[] = [] as const

interface RepoProject {
  index: number
  path: string
  aliases: string[]
  name: string
}

interface RepoIndex {
  from: readonly RepoEntry[]
  roots: RepoEntry[]
  byId: Map<string, RepoEntry[]>
  projects: Map<RepoEntry, RepoProject>
}
