import type { SessionValues } from '@podium/client-core/session-values'
import type { AgentState, IssueType } from '@podium/model/browser'
/**
 * POD-4442 — the frozen worklist slice all three round-two arms build.
 *
 * Three entity types, four relations, eight rules, three components; see
 * docs/plans/pod-4441-round-two-slice.md (the spec; the oracle checks against
 * it). Every section below cites the spec section it implements — code that
 * cannot cite the spec does not belong in shared/.
 *
 * OWNERSHIP. shared/ is owned by the slice spec (POD-4442). Arms may read it;
 * changing it needs the coordinator (POD-4286 session A), because every arm,
 * the fixture, the oracle and the harness build against these exact shapes.
 * No imports from the legacy view-model, slice, mission, presentation or
 * replica view code — that repeats round one and fails the H4 shape review.
 */

export interface SliceDepEdge {
  id: string
  type: string
}

/**
 * One issue: the wire row joined with its projection row by id (spec §1).
 * The projection is a separate replica kind (`issueProjections`) carrying the
 * issue's own durable fields; the wire row carries the per-user cursor
 * (`readAt`) and the repo join goes through the worktree's prefix. Arms hold
 * both spellings; the join key is always `id`.
 */
export interface SliceIssue {
  id: string
  parentId?: string | null
  /** Immutable creation order key, newest first (spec §3 R-ORDER). */
  seq: number
  createdAt: string
  updatedAt: string
  closedAt?: string | null
  deletedAt?: string | null
  archived?: boolean
  stage: string
  /** Stored IssueProjection.type, used by shell mission complexity. */
  type?: IssueType
  closedReason?: string | null
  /** Set by the merge action: the issue landed on `parentBranch`. */
  landedAt?: string | null
  landedSha?: string | null
  audience?: 'human' | 'agent'
  isDraftVessel?: boolean
  /** Persisted manual key, meaningful only against siblings (spec §3 R-ORDER). */
  sortKey?: string | null
  deferUntil?: string | null
  /** Server-state dismissal into the closed fold (spec §3 R-GROUP). */
  tuckedAt?: string | null
  /** The viewer's own start or join record (POD-6290): when, and how. */
  joinedAt?: string | null
  joinedVia?: 'start' | 'agent' | 'join' | null
  /** The viewer's removable "assigned to you by X" row (POD-6290). */
  assignedAt?: string | null
  assignedBy?: string | null
  /** When the viewer last sent a message to the task or to a session on it (POD-9612). */
  lastSentAt?: string | null
  repoId?: string | null
  repoPath: string
  /** The repo's server-decided name (`repo.name`, joined like `repoPath`; POD-6246). */
  repoName?: string
  worktreePath?: string | null
  coordinatorSessionId?: string | null
  startedBySession?: string | null
  /** Outgoing edges; the `discovered-from` one names the spin-off origin (spec §3 R-ORIGIN). */
  deps?: SliceDepEdge[]
  needsHuman?: boolean
  blocked?: boolean
  readAt?: string | null
  unread?: boolean
  title: string
  linearIdentifier?: string
  color?: string | null
  branch?: string | null
  parentBranch?: string | null
  gitState?: { shared?: boolean; merged?: boolean; ahead?: number; [key: string]: unknown } | null
  intentOrigin?: 'human' | 'agent'
  asked?: { question?: string; options?: readonly string[]; at?: string; by?: string }
  supersededBy?: string | null
  duplicateOf?: string | null
}

/** How its agent stood at the stop, as the row source joined it (`agentStateAtStop`). A
 *  running one is judged from the feed (`withAgentNow`). */
export type SliceAgentState = Pick<AgentState, 'state'> & Partial<AgentState>

/**
 * One session (spec §1). A session with a `worktreePath`-resolvable `cwd` but
 * no `issueId` is owned by longest-prefix containment, never orphaned
 * (spec §2 R3).
 */
export interface SliceSession
  extends Partial<Pick<SessionValues, 'displayRef' | 'snoozedUntil' | 'readAt' | 'unread'>> {
  sessionId: string
  issueId?: string | null
  cwd: string
  agentKind?: string | null
  title?: string
  createdAt?: string
  name?: string | null
  draftUpdatedAt?: string
  status?: string | null
  /** Runtime activity, independent of the per-user SessionValues companion. */
  busy?: boolean
  /** Whether a running session's `agentState` is current (`withAgentNow`); never stored. */
  agentStateLive?: boolean
  archived?: boolean
  activityAt: string
  turnFinishedAt?: string | null
  readPending?: boolean
  stoppedAt?: string | null
  agentState?: SliceAgentState
  /** Standing offer; only its `createdAt` participates in the slice (waiting-age anchor). */
  offer?: { createdAt?: string } | null
  /** A Concertmaster's oldest open ask (POD-7536): the session waits for its
   *  person, as a non-offer ask does; also the waiting-age anchor. */
  concertmasterAskedAt?: string
  /** Native resume ref. Sessions sharing one collapse per `dedupeSessionsByResume` (POD-4551). */
  resume?: { kind: string; value: string }
}

/**
 * One repo/worktree lane (spec §1). Carries the repo facts the slice needs —
 * grouping key, label and the `displayRef` prefix join — so arms never read
 * the repo collection directly.
 */
export interface SliceWorktree {
  path: string
  repoId?: string | null
  repoPath: string
  repoName: string
  /** Repo prefix for `displayRef`; null/undefined renders `#seq`. */
  prefix?: string | null
  branch?: string
  isMain?: boolean
  projectIndex?: number
  projectRoot?: boolean
  projectAliases?: readonly string[]
}

/**
 * Selection locals (spec §5), published through a keyed LocalsSource.
 * Wall time is an observed clock/deadline, never a runtime local.
 */
export interface SliceLocals {
  selectedIssueId: string | null
  /** Whether the selected row was inside the closed fold when clicked (lane latch). */
  selectedIssueWasFolded?: boolean
  /** Historical corpus fixture seed only; runtime locals never publish time. */
  coarseNow?: number
}

/** One local, as a `LocalsSource` notification names it. */
export type LocalsKey = keyof SliceLocals

/** Every local, in declaration order. The selection keys are the first two. */
export const LOCALS_KEYS: readonly LocalsKey[] = [
  'selectedIssueId',
  'selectedIssueWasFolded',
  'coarseNow',
]

/** Row motion phase (spec §3 R-SUM): waiting dominates, then working. */
export type SlicePhase = 'queued' | 'working' | 'waiting' | 'done'

/**
 * One derived worklist row (spec §3 R-SUM, §7 oracle projection). The
 * comparison surface: the parity oracle checks exactly these fields.
 */
export interface SliceRow {
  id: string
  displayRef: string
  title: string
  phase: SlicePhase
  progressDone: number
  progressTotal: number
  /** An agent on this row is computing right now (spec §3 R-SUM). */
  working: boolean
  /** This row asks the operator for something (waiting sessions + pending decisions). */
  asking: boolean
  /** Order band: 0 pinned/returned, 1 middle, 2 snoozed (spec §3 R-ORDER). */
  band: 0 | 1 | 2
  /** `repoId ?? repoPath` (spec §3 R-GROUP). */
  repoKey: string
  /** Inside its group's closed fold (spec §3 R-GROUP). */
  closed: boolean
}

/**
 * One project group (spec §3 R-GROUP). `rowIds` are the open lanes in order
 * (snoozed-band rows included — the snoozed disclosure is outside the slice's
 * three components); `closedIds` is the per-group closed fold, newest tucked
 * (or finished) first.
 */
export interface SliceGroup {
  key: string
  label: string
  rowIds: string[]
  closedIds: string[]
}

/** The ordered list: pinned section first, then groups (spec §3 R-ORDER, R-GROUP). */
export interface SliceOrder {
  pinnedIds: string[]
  groups: SliceGroup[]
}

/** The whole slice output (spec §7): order plus rows by id. */
export interface SliceSnapshot {
  order: SliceOrder
  rowsById: Record<string, SliceRow>
}
