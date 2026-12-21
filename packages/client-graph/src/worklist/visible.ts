import { type MissionTaskBucket, missionTaskBucket } from '@podium/client-core/values'
import { LOADING } from '../loading'
import type { IssueSessionFactReader } from '../shared/issue-session-facts'
import { isExcluded, isFinished } from '../shared/predicates'

/**
 * The worklist's visible collection and its order, over the pool's graph.
 *
 * THE RULE IS NOT DEFINED HERE. Which issue earns a row is the slice spec's
 * R-VIS (`docs/plans/pod-4441-round-two-slice.md` §3, "R-VIS — visible
 * predicate"), whose executable definition is the legacy derivation the
 * parity oracle runs (`buildUnifiedRows` and `nestStartedByIssues`,
 * `client-core/src/viewmodels/slices/worklist/rows.ts`, with
 * `sessionRetainsWorklistRow` / `issueVisibleInSidebar` from `visibility.ts`).
 * The functions below are that rule re-expressed as parts over the graph,
 * each citing the legacy line it follows. The order is L1b's `rankOf` /
 * `compareRank` (`shared/src/row-view.ts`, spec R-ORDER), applied at view
 * time over the visible set (audit §7: Linear sorts a collection when a view
 * reads it).
 *
 * ONE RULE, TWO CALLERS (as `views.ts`). The part functions derive their
 * values from their inputs. The live pool caches them in GROUPS on the one object per
 * issue (`IssueModel`, `models.ts`): one cached value per group, each group
 * a function below (`issueFactsOf`, `membersOf`, `presenceOf`, `nestingOf`)
 * or in `rollup.ts` (`attentionOf`, `progressOf`). The rebuild and the pool's
 * plain pass run the same group functions directly, memoized per id for one
 * pass (`directVisibility`).
 *
 * THE GROUPS OF ONE ISSUE. A group is cut where its readers are: a value that
 * a whole list reads (the rank) is its own group, and every other group is
 * read by its own row, its family or one ancestor chain. Groups never read
 * each other in a cycle: every cross-issue read goes one way (children up,
 * ancestors down, spin-offs across). Rescue within a raw parent cycle reads
 * only own-row/member facts, never another cycle member's presence.
 * - facts (`issueFactsOf`): the own row (`VisibleInputs.issueRow`), and the
 *   clock: the standing (structural exclusion, finished, the sessionless
 *   keep's inputs, the raw parent), the row view's own part and the settled
 *   placement.
 * - rank: L1b `rankOf` over the own part (the order and the group lanes read
 *   every visible row's rank, so it is cached apart from the facts).
 * - members (`membersOf`): R2's seats (`issue.sessions`, the maintained
 *   sorted list) and R3's lane (the issueless sessions of `issue.worktree`),
 *   the retained seats at the clock (exited included: the own-row
 *   `activityAt`'s sessions), the roster (retained and not exited), and
 *   whether an own session is on the task.
 * - presence (`presenceOf`): the flat pass (`rows.ts:59-107`), the rescue
 *   read DOWN the children relation (`rows.ts:121-158`: a parent is kept by
 *   a child that is flat or kept), and `present` (flat, or rescued).
 * - nest candidate (`nestCandidatePartOf`): the nearest present ancestor by
 *   the raw `parentId`, without reading nesting. Only a real parent nests.
 * - nesting (`nestingOf`): the nest parent after rejecting the edge that
 *   closes a candidate cycle (`rows.ts:254-359`),
 *   `placed` (under a placed nest parent, or top-level) and
 *   `visible` = present && placed.
 * `unread` (the decay branch of the flat pass) and the children list are
 * read only by the presence group, and only when it needs them, so they are
 * computed inside it and not cached apart.
 *
 * NEST CHILDREN ARE DERIVED (`nestBelowPartOf`, `nestedPartOf`). A present
 * row's nest children are the present rows whose `nestParent` it is. They
 * are found down the raw parent edge (`issue.treeChildren`, through ANY
 * issue, as the nest walk goes up through any issue): a present child is
 * one, a child that is not present passes on the present rows below it. Each candidate is kept only when its own `nestParent` names this row, so
 * the one rule (`nestParentPartOf`) decides and the derivation only finds.
 * The formal children, which the progress roll-up composes over, are the
 * relation engine's own `issue.children` bucket.
 *
 * THE COLLECTION IS MAINTAINED, ONE ROW AT A TIME. Every issue in memory the
 * rule can show is a filing candidate (`VisibleCollection.track`, taken when
 * its row or a session that can keep it enters the table and released when
 * it leaves: `SIDEBAR_CANDIDATES`) and, while a list is on screen
 * (POD-5423), holds ONE reaction on what it files: its placement and rank
 * while it is visible, nothing while it is not. The effect moves
 * that row alone in the visible order and in the groups' lanes
 * (`sorted-lanes.ts`, `groups.ts`). A row not in memory files nothing and
 * holds no reaction; its object is still built on first read when another
 * issue's walk reaches it.
 *
 * CROSS-ISSUE READS STAY TRACKED. A group that looks up another issue asks
 * the pool for it (`VisibleInputs.issue`), which answers the issue's object
 * while the issue is known and undefined otherwise, both tracked: an issue
 * that becomes known later re-runs the reader.
 *
 * THE ORDER is maintained like the lanes: the visible ids in L1b rank order
 * (`compareRank`), a row moved alone when it enters, leaves or changes rank.
 * No reader of the product reads it (the list reads the groups); the
 * snapshot and the tests do.
 */

import { matchesWhere, SIDEBAR_STAGES, type Where } from '@podium/model'
import {
  type SeatInteractions,
  type SeatSessionFacts,
  sessionErrorFact,
  sessionWorkingFact,
} from '@podium/model/browser'
import { SideMap, sideStateUpkeep } from '@podium/sync/side-state'
import { compareStructural, createAtom, reaction, runInAction } from 'mobx'
import { debugName } from '../debug-name'
import { type RelationLinks, refs } from '../shared/links'
import { compareRank, type RowRank } from '../shared/row-view'
import { awaitingMergeOf } from '../shared/schema'
import type { SliceIssue, SliceSession } from '../shared/slice-types'
import {
  FINISHED_GRACE_MS,
  isClosedTopLevel,
  type OwnPart,
  ownPartOfRow,
  parseMs,
  rankOfPart,
} from '../views'
import { type Filing, type Placement, placementOfPart } from './groups'
import {
  type Attention,
  attentionOf,
  formalParentPartOf,
  type Loaded,
  ownFactsPartOf,
  type Progress,
  progressOf,
  type RollupInputs,
  type RollupParts,
  rollupPartOf,
  type SeatVerdict,
  seatActivityPartOf,
  seatVerdictOf,
  tipPartOf,
  waitingPartOf,
} from './rollup'
import { NO_SEATS, type SeatSummary } from './seat-verdicts'
import { SortedLanes } from './sorted-lanes'

/** `SIDEBAR_FINISHED_UNREAD_WINDOW_MS` (`visibility.ts:22`). */
export const FINISHED_UNREAD_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

/** Everything the visibility parts read. Tracked in the live pool; plain in the rebuild. */
export interface VisibleInputs {
  readonly missionBucket?: (id: string) => MissionTaskBucket | null
  readonly issueSessionFact?: IssueSessionFactReader
  /** Every relation, by typed name (POD-4758, `shared/src/links.ts`). */
  readonly links: RelationLinks
  /** An issue's row as the pool holds it; undefined when unknown. */
  issueRow(id: string): SliceIssue | undefined
  /** A session's row as the pool holds it; undefined when unknown. */
  sessionRow(id: string): SliceSession | undefined
  /** Another known issue's parts (its object in the live pool); undefined when unknown. */
  issue(id: string): Omit<IssueVisibility, 'unread'> | undefined
  /** A session's parts (its object in the live pool). */
  session(id: string): SessionVisibility
  /**
   * The issue's read cursor (`readAt`): a non-empty string, null when the row
   * carries none, undefined when the issue is unknown. The live pool reads its
   * read-state lane, which a mark-read writes without touching the row's
   * slot, so a click re-validates only the clicked row; the rebuild reads the
   * row it holds.
   */
  issueRead(id: string): string | null | undefined
  /** Did I pin issue `id`? My `pin` record (POD-6692), never a row field. */
  issuePinned(id: string): boolean
  /** `coarseNow > t`. */
  passed(t: number): boolean
  /** `coarseNow >= t`. */
  reached(t: number): boolean
  /** A RESIDENT issue row; `LOADING` while it is on its way (the read starts its load): the roll-ups' read. */
  loadedIssue(id: string): Loaded<SliceIssue>
  /** A RESIDENT session row; `LOADING` while it is on its way. */
  loadedSession(id: string): Loaded<SliceSession>
  /** Whether a session reads as reconnecting: its model's derived condition
   *  (ADR 12 D1). Rows never carry it. Absent: not known, so not reconnecting. */
  sessionReconnecting?(id: string): boolean
  /** Whether a session is writing to its terminal now: its model's live reading
   *  (POD-6764). Rows never carry it. Absent or unknown: not busy. */
  sessionBusy?(id: string): boolean
  /** Open pending interactions addressed to a session: one of its seat facts (`coordinatedSeat`). */
  openInteractions?(id: string): SeatInteractions
  /** The sessions holding an open pending interaction, in id order. */
  interactionSessions?(): readonly string[]
  /** The present rows whose `nestParent` is `id` (the live pool's derived `nested` group). */
  nested(id: string): Iterable<string>
  /** The known issues whose declared `issue.parent` is `id` (the relation engine's `children` bucket). */
  formalChildren(id: string): Iterable<string>
  /** The maintained SORTED seat list itself, returned without iterating it. */
  seatList(id: string): readonly string[]
  /**
   * TRACKED, live pool only (POD-5423): the explicit seats' verdicts, judged
   * per seat change (`seat-verdicts.ts`). Absent in the plain rebuild, which
   * judges every seat directly.
   */
  seatSummary?(id: string): SeatSummary
}

// ------------------------------------------------------------ own-row facts

/** The own row's facts the visibility parts read (`rows.ts:62-107`). */
export interface Standing {
  /** Archived, deleted, `proposed` or a system-owned stage (`rows.ts:62-69`). */
  readonly excluded: boolean
  /** `stage === 'done' || closedReason != null` (`rows.ts:82`). */
  readonly finished: boolean
  /** Human and planning / in_progress / review (`rows.ts:83-85`). */
  readonly activeHuman: boolean
  /**
   * A finished, non-abandoned issue whose private branch holds unlanded work
   * (`awaitingMergeOf`, `issuePendingDecision`'s `merge`): R-VIS keeps it
   * without limit (`rows.ts:95-104`, `visibility.ts:31-32`), whatever its
   * audience, parent or sessions. Read off the composed row (the wire carries
   * `branch`/`gitState`); never a new row read.
   */
  readonly awaitingMerge: boolean
  /**
   * The sessionless keep, before the clock (`rows.ts:86-96`): `keep`
   * (active human), `drop`, `fold` (a closed top-level issue: kept, no decay,
   * `visibility.ts:30`), or `decay` (a finished formal child: kept inside the
   * `issueVisibleInSidebar` window). An awaiting-merge row never reaches this:
   * `flatOf` keeps it before the switch.
   */
  readonly sessionless: 'keep' | 'drop' | 'fold' | 'decay'
  /** Rescue-eligible: human and not finished (`rows.ts:147`). */
  readonly rescuable: boolean
  /** The raw `parentId` (the nesting walk follows it through ANY issue, `rows.ts:276-283`). */
  readonly parentId: string | null
  /** `issueFinishedAt` (`issues.ts:310`): `closedAt ?? updatedAt`, epoch ms. */
  readonly finishedMs: number
  readonly updatedMs: number | null
  readonly replicaActivityMs?: number | null
  readonly deleted: boolean
  readonly pinned: boolean
  /**
   * The declared `issue.parent` forward key: the relation engine's own
   * `refs.issue.parent` over this row (foreign key and `where`), so it costs this
   * row alone and never the parent's residency. The progress filing's key.
   */
  readonly formalParent: string | null
}

export function standingOf(
  issue: SliceIssue,
  facts?: Pick<
    Standing,
    | 'excluded'
    | 'finished'
    | 'awaitingMerge'
    | 'parentId'
    | 'finishedMs'
    | 'updatedMs'
    | 'formalParent'
    | 'replicaActivityMs'
    | 'pinned'
  >,
  sessionFact?: IssueSessionFactReader,
  pinnedOf?: (id: string) => boolean,
): Standing {
  // These are plain rule answers. A scalar caller reads only its question;
  // the WorklistIssue/IssueModel @lazy getter owns caching and observation.
  // Eagerly filling this object would observe every supplied shared fact,
  // allocating unrelated field computeds during startup filing.
  return {
    get excluded() {
      return facts ? facts.excluded : isExcluded(issue)
    },
    get finished() {
      return facts ? facts.finished : isFinished(issue)
    },
    get activeHuman() {
      return (
        issue.audience === 'human' &&
        (issue.stage === 'planning' || issue.stage === 'in_progress' || issue.stage === 'review')
      )
    },
    get awaitingMerge() {
      return facts ? facts.awaitingMerge : !this.excluded && awaitingMergeOf(issue)
    },
    // The sessionless keep, before the clock (rows.ts:86-96). An awaiting
    // merge is kept by flatOf before it reaches this question.
    get sessionless() {
      return this.activeHuman
        ? 'keep'
        : !this.finished
          ? 'drop'
          : isClosedTopLevel(issue)
            ? 'fold'
            : !issue.parentId || issue.audience === 'agent'
              ? 'drop'
              : 'decay'
    },
    get rescuable() {
      return issue.audience === 'human' && !this.finished
    },
    get parentId() {
      return facts ? facts.parentId : issue.parentId || null
    },
    get finishedMs() {
      return facts ? facts.finishedMs : (parseMs(issue.closedAt ?? issue.updatedAt) ?? 0)
    },
    get updatedMs() {
      return facts ? facts.updatedMs : parseMs(issue.updatedAt)
    },
    get replicaActivityMs() {
      return facts ? facts.replicaActivityMs : parseMs(sessionFact?.(issue.id, 'replicaActivityAt'))
    },
    get deleted() {
      return issue.deletedAt != null
    },
    get pinned() {
      return facts ? facts.pinned : pinnedOf?.(issue.id) === true
    },
    get formalParent() {
      return facts ? facts.formalParent : refs.issue.parent(issue)
    },
  }
}

/** The facts group: everything one read of the own row and the clock gives. */
export interface IssueFacts {
  readonly standing: Standing
  /** The row view's own fields (`views.ts` `OwnPart`). */
  readonly part: OwnPart
  /** Where the row goes with nothing waiting assumed (`groups.ts`). */
  readonly placement: Placement
}

/** The facts group of `issue` (the fold verdict and the band are computed once, here). */
function issueFactsOf(
  issue: SliceIssue,
  input: Pick<VisibleInputs, 'passed' | 'reached' | 'issueSessionFact' | 'issuePinned'>,
): IssueFacts {
  const part = ownPartOfRow(issue, input)
  return {
    standing: standingOf(issue, undefined, input.issueSessionFact, input.issuePinned),
    part,
    placement: placementOfPart(part, issue.repoPath, issue.repoName),
  }
}

/** The facts group of issue `id`; undefined when unknown. */
export function issueFactsPartOf(input: VisibleInputs, id: string): IssueFacts | undefined {
  const issue = input.issueRow(id)
  return issue === undefined ? undefined : issueFactsOf(issue, input)
}

/**
 * The unread rollup's cursor from the read-state lane: the epoch ms of the
 * row's `readAt`, or null when absent or unparseable, and whether the row
 * carries one at all (`''` normalizes to null: `Boolean('')` is false and
 * `Date.parse('')` is NaN, both ways).
 */
function readCursorOf(raw: string | null | undefined): {
  readonly readMs: number | null
  readonly hasRead: boolean
} {
  if (raw == null) return { readMs: null, hasRead: false }
  const parsed = Date.parse(raw)
  return { readMs: Number.isFinite(parsed) ? parsed : null, hasRead: true }
}

/** The cursor as the lane stores it: a non-empty string, else null. */
export function readAtOf(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

// ------------------------------------------------------------ member sessions

/**
 * One session's part in its issue's visibility, without the clock and
 * without its issue (`sessionRetainsWorklistRow`, `visibility.ts:44-70`). An
 * idle session whose turn finished decays from its ISSUE's finish time when
 * that issue is finished, so `finish` names the case and the issue part
 * resolves it (`retains`).
 */
export interface Retention {
  /** `issueId`, raw: `undefined` makes the session R3 (prefix-owned) material. */
  readonly issueId: string | null | undefined
  readonly archived: boolean
  /** Counts toward a row at all: not archived, not a shell (`isRowSeat`). */
  readonly seat: boolean
  readonly shell: boolean
  readonly exited: boolean
  /** Exited on an error nobody asked for (`sessionErrorFact`: a crash, out-of-memory, a failed start). */
  readonly crashed: boolean
  /** `open`: never finished; `at`: finished at `ms`; `idleDone`: an idle finished turn. */
  readonly finish:
    | { readonly kind: 'open' }
    | { readonly kind: 'at'; readonly ms: number }
    | { readonly kind: 'idleDone'; readonly sinceRaw: string | null }
  readonly unread: boolean
  readonly readMs: number | null
}

/** `idleVerdictFinishedTurn` (`model/src/predicates/idle-verdict.ts:37-55`). */
function finishedTurn(kind: unknown): boolean {
  return kind === 'done' || kind === 'open_todos'
}

export function retentionOf(session: SliceSession | undefined): Retention | null {
  if (session === undefined) return null
  const state = session.agentState as
    | (SliceSession['agentState'] & { idle?: { kind?: unknown } })
    | undefined
  const phase = state?.phase
  const idleDone = phase === 'idle' && finishedTurn(state?.idle?.kind)
  const finishedRaw = session.stoppedAt ?? (phase === 'ended' ? state?.since : undefined)
  return {
    issueId: session.issueId,
    archived: session.archived === true,
    seat: session.archived !== true && session.agentKind !== 'shell',
    shell: session.agentKind === 'shell',
    exited: session.status === 'exited',
    crashed: session.status === 'exited' && sessionErrorFact(session as SeatSessionFacts),
    finish: finishedRaw
      ? { kind: 'at', ms: Date.parse(finishedRaw) || 0 }
      : idleDone
        ? { kind: 'idleDone', sinceRaw: state?.since ?? null }
        : { kind: 'open' },
    unread: session.unread === true,
    readMs:
      typeof session.readAt === 'string' && session.readAt ? Date.parse(session.readAt) || 0 : null,
  }
}

/**
 * Whether a session with `retention` keeps its row at the clock, its issue's
 * `standing` resolving an idle finished turn (`visibility.ts:51-69`).
 */
export function retains(
  retention: Retention,
  issue: Partial<Pick<SliceIssue, 'closedAt' | 'updatedAt'>> | undefined,
  standing: Pick<Standing, 'finished'> | undefined,
  input: Pick<VisibleInputs, 'passed'>,
): boolean {
  let finishedMs: number
  if (retention.finish.kind === 'open') return true
  if (retention.finish.kind === 'at') finishedMs = retention.finish.ms
  else {
    if (standing?.finished !== true) return true
    const raw = issue?.closedAt ?? issue?.updatedAt ?? retention.finish.sinceRaw
    if (!raw) return true
    finishedMs = Date.parse(raw) || 0
  }
  if (retention.unread || retention.readMs === null) {
    return !input.passed(finishedMs + FINISHED_UNREAD_WINDOW_MS)
  }
  return !input.passed(Math.max(finishedMs, retention.readMs) + FINISHED_GRACE_MS)
}

/**
 * POD-6131: a parked session (hibernated or exited) whose issue is finished
 * is no loose roster seat. Its finished issue still owns it, even when that
 * issue never draws (a closed top-level agent issue), and a parked run that
 * never recorded its finish would otherwise stay in the roster forever.
 */
export function parkedOnFinishedIssue(
  status: string | null | undefined,
  issueFinished: boolean | undefined,
): boolean {
  return issueFinished === true && (status === 'hibernated' || status === 'exited')
}

/**
 * A row's `lastActiveAt`, epoch ms. The record's time: what the unread roll-up and retention
 * compare. A stored row carries no reading, so it is also a row's activity time where only rows
 * are held (the rebuild); the live pool reads the order stamp from the session model.
 */
export function activityMsOf(session: SliceSession | undefined): number | null {
  return parseMs(session?.lastActiveAt)
}

// ------------------------------------------------------------------ parts

/** One session's cached parts. */
export interface SessionVisibility {
  readonly retention: Retention | null
  /**
   * The RECORD's time (`lastActiveAt`), epoch ms: the unread roll-up compares it with the read
   * cursor, the same on every client app and offline (POD-8048). Never an order.
   */
  readonly recordActivityMs: number | null
  /**
   * The ACTIVITY time, epoch ms: the newer of the record's time and the activity reading. The
   * roll-up's latest seat (`seatActivity`), so the row's order and its recency anchor. Never
   * unread.
   */
  readonly activityTimeMs: number | null
  /** The seat's roll-up verdict, from the RESIDENT row; `LOADING` while it is on its way. */
  readonly verdict: Loaded<SeatVerdict>
}

/**
 * THE ROW AS A ROLL-UP READS IT, WITH ITS ONE LIVE READING (POD-6764).
 *
 * `busy` left the synced record: it is a condition in the LiveStore, answered by
 * the session model. A roll-up reads rows, and the only thing it asks `busy` for
 * is a session with no agent phase to go by (a shell, or a harness that reports
 * none), so only such a running session is asked, and only then is its topic
 * held. The stored row is never written: a busy session is read through a
 * shallow copy that lives for this one computation.
 */
export function withLiveBusy<T extends SliceSession>(
  input: Pick<VisibleInputs, 'sessionBusy'>,
  id: string,
  row: T,
): T {
  if (row.status !== 'live' && row.status !== 'starting') return row
  const phase = (row.agentState as { phase?: unknown } | null | undefined)?.phase
  if (row.agentKind !== 'shell' && phase != null && phase !== 'unknown') return row
  return input.sessionBusy?.(id) === true ? { ...row, busy: true } : row
}

/** A seat's verdict from the resident row. */
export function verdictPartOf(
  input: Pick<
    VisibleInputs,
    'loadedSession' | 'openInteractions' | 'issueRow' | 'sessionReconnecting' | 'sessionBusy'
  >,
  id: string,
): Loaded<SeatVerdict> {
  const stored = input.loadedSession(id)
  if (stored === undefined || typeof stored === 'symbol') return stored
  const row = withLiveBusy(input, id, stored)
  const task = row.issueId ? input.issueRow(row.issueId) : undefined
  return seatVerdictOf(
    row,
    input.openInteractions?.(id),
    task === undefined || !isFinished(task),
    input.sessionReconnecting?.(id) === true,
  )
}

/** A session's parts computed directly (the rebuild). */
export function directSessionVisibility(
  input: Pick<
    VisibleInputs,
    | 'sessionRow'
    | 'loadedSession'
    | 'openInteractions'
    | 'issueRow'
    | 'sessionReconnecting'
    | 'sessionBusy'
  >,
  id: string,
): SessionVisibility {
  const row = input.sessionRow(id)
  return {
    retention: retentionOf(row),
    // A row holds no reading: its activity time is its record's time.
    recordActivityMs: activityMsOf(row),
    activityTimeMs: activityMsOf(row),
    verdict: verdictPartOf(input, id),
  }
}

/** The members group (see the header). */
export interface Members {
  /** R2: the explicit members (`issue.sessions`: twins collapsed), id order. */
  readonly seatIds: readonly string[]
  /** R3 alone: the lane's sessions with no `issueId`, id order. */
  readonly laneMemberIds: readonly string[]
  /** R2 then R3, id order, no duplicates. Unfiltered: each reader applies its seat rule. */
  readonly memberIds: readonly string[]
  /** The retained seats (`retainedSessions`), exited included: the own-row `activityAt`'s sessions. */
  readonly retainedSeatIds: readonly string[]
  /**
   * The row's seats (`mine`, `rows.ts:71-79`): members that are seats (no
   * shell, not archived), retained at the clock and not exited.
   */
  readonly rosterIds: readonly string[]
  /** R2's exited seats that may still want the human (`exceptionSeatIdsPartOf`), in id order. */
  readonly exceptionSeatIds: readonly string[]
  /** ≥1 retained member session (`rows.ts:70-76`). */
  readonly retained: boolean
  /** An explicit session of its own is on the task (`openIssues`, `mission.ts:582-590`). */
  readonly openOwn: boolean
}

/** One issue's parts (see the header), and its roll-up parts (`rollup.ts`). */
export interface IssueVisibility extends RollupParts, Members {
  readonly standing: Standing | undefined
  /** The raw `parentId` the nesting walk follows (`standing.parentId`). */
  readonly parentRef: string | null
  readonly childIds: readonly string[]
  /** `issue.spinOffs` (R4, the inverse edge), id order: the roll-ups' vacated and continuation tests. */
  readonly spinOffIds: readonly string[]
  readonly unread: boolean
  readonly flat: boolean
  readonly keptBelow: boolean
  readonly keeps: boolean
  readonly present: boolean
  /** The proposed parent before cycle rejection; reads no issue's nesting. */
  readonly nestCandidate: string | null
  readonly nestParent: string | null
  readonly placed: boolean
  readonly visible: boolean
  readonly rank: RowRank | undefined
  /** `standing.finished`, or undefined for an unknown issue (the row picks its root verdict by it). */
  readonly finished: boolean | undefined
  /** R-GROUP 3's "nothing in the subtree waits": the aggregate under this row. */
  readonly waiting: boolean
  /** The present rows found down the raw parent edge through hidden rows (`nestBelowPartOf`). */
  readonly nestBelow: readonly string[]
}

/** The roll-up parts' inputs over the visibility inputs: held issues for rows, sessions for seats. */
export function rollupInputsOf(input: VisibleInputs): RollupInputs {
  return {
    missionBucket:
      input.missionBucket ??
      ((id) => {
        const issue = input.loadedIssue(id)
        if (issue === LOADING) throw LOADING
        if (!issue) return null
        const ids = [...input.links.issue.sessions.ids(id)]
        let working = false
        for (const sessionId of ids) {
          const session = input.loadedSession(sessionId)
          if (session === LOADING) throw LOADING
          working ||= Boolean(
            session &&
              !session.archived &&
              sessionWorkingFact(
                withLiveBusy(input, sessionId, session) as SeatSessionFacts,
                input.sessionReconnecting?.(sessionId) === true,
              ),
          )
        }
        return missionTaskBucket(
          issue,
          input.links.issue.bornSessions.size(id) > 0 || ids.length > 0,
          working,
        )
      }),
    reached: input.reached,
    loadedIssue: (id) => input.loadedIssue(id),
    tipActivityAt: input.issueSessionFact
      ? (id) => input.issueSessionFact!(id, 'tipActivityAt')
      : undefined,
    spinOffCount: (id) => input.links.issue.spinOffs.size(id),
    nested: (id) => input.nested(id),
    formalChildren: function* (id) {
      for (const child of input.formalChildren(id)) {
        const issue = input.loadedIssue(child)
        if (issue === LOADING || (issue && issue.stage !== 'proposed')) yield child
      }
    },
    rollupNode: (id) => input.issue(id),
    seat: (id) => input.session(id).verdict,
    seatActivity: (id) => input.session(id).activityTimeMs,
    spinOffIds: (id) => input.issue(id)?.spinOffIds ?? [],
  }
}

/**
 * R3 alone: the lane's issueless sessions (`indexSessionOwnership`,
 * `session-ownership.ts:152-165`), id order: the maintained issueless set,
 * never session rows filtered. The worktree comes through `issue.worktree`
 * (the relation's forward, keyed by `worktreePath` alone and union-aware),
 * so the union roots seat an unscanned checkout all the same.
 */
export function laneMemberIdsPartOf(input: VisibleInputs, id: string): readonly string[] {
  const worktree = input.links.issue.worktree(id)
  if (worktree === null) return []
  return [...input.links.worktree.sessions.issueless(worktree)].sort()
}

/** R2 then R3, id order, no duplicates. */
export function memberIdsPartOf(
  seatIds: readonly string[],
  laneMemberIds: readonly string[],
): readonly string[] {
  if (laneMemberIds.length === 0) return seatIds
  const members = new Set(seatIds)
  for (const sessionId of laneMemberIds) members.add(sessionId)
  return members.size === seatIds.length ? seatIds : [...members].sort()
}

export function childIdsPartOf(input: VisibleInputs, id: string): readonly string[] {
  return [...input.links.issue.children.ids(id)].sort()
}

export function spinOffIdsPartOf(input: VisibleInputs, id: string): readonly string[] {
  return [...input.links.issue.spinOffs.ids(id)].sort()
}

/**
 * The row's retained seats (`rows.ts:71-79`, `retainedSessions`): seat members
 * (no shell, not archived) retained at the clock, exited ones included, in
 * member order.
 */
export function retainedSeatIdsPartOf(
  input: VisibleInputs,
  id: string,
  standing: Standing | undefined,
  memberIds: readonly string[],
): readonly string[] {
  if (standing === undefined) return []
  let issue: SliceIssue | undefined
  const retained: string[] = []
  for (const sessionId of memberIds) {
    const retention = input.session(sessionId).retention
    if (retention === null || !retention.seat) continue
    if (retention.finish.kind === 'idleDone' && standing.finished) {
      issue ??= input.issueRow(id)
    }
    if (retains(retention, issue, standing, input)) retained.push(sessionId)
  }
  return retained
}

/** `openIssues.has(id)`: an explicit session with this `issueId` present on the task. */
export function openOwnPartOf(
  input: VisibleInputs,
  id: string,
  seatIds: readonly string[],
  standing: Standing | undefined,
): boolean {
  for (const sessionId of seatIds) {
    const retention = input.session(sessionId).retention
    if (
      retention !== null &&
      retention.issueId === id &&
      !retention.archived &&
      !retention.exited
    ) {
      return true
    }
  }
  return false
}

/** The retained seats not exited, in member order (`sessionVisibleInLiveRoster`). */
export function rosterIdsPartOf(
  input: VisibleInputs,
  retainedSeatIds: readonly string[],
): readonly string[] {
  const roster = retainedSeatIds.filter(
    (sessionId) => input.session(sessionId).retention?.exited !== true,
  )
  return roster.length === retainedSeatIds.length ? retainedSeatIds : roster
}

/**
 * R2's exited seats, not archived, that may still want the human (POD-2171):
 * the ones that crashed (`crashed`, the live summary's list) and the ones
 * holding an open pending interaction. Both are R2 seats (`seatIds`, the
 * declared `session.issue` membership: twins collapsed), never a
 * raw `issueId`, and never chosen by the display window. Only candidates: the delegate role verdict
 * (`coordinatedSeat`, through `exceptionSeatsOf`) decides whether one asks, by
 * the same rule as every other seat. The two sources keep the scan small: a
 * long seat history is read only where a crash or an interaction points.
 */
export function exceptionSeatIdsPartOf(
  input: VisibleInputs,
  seatIds: readonly string[],
  crashed: readonly string[] = crashedSeatIdsOf(input, seatIds),
): readonly string[] {
  const asking = (input.interactionSessions?.() ?? []).filter((sessionId) => {
    if (!sortedHas(seatIds, sessionId)) return false
    const retention = input.session(sessionId).retention
    return retention !== null && retention.seat && retention.exited
  })
  if (asking.length === 0) return crashed.length === 0 ? NO_EXCEPTIONS : crashed
  return [...new Set([...crashed, ...asking])].sort()
}

function crashedSeatIdsOf(input: VisibleInputs, seatIds: readonly string[]): readonly string[] {
  return seatIds.filter((sessionId) => {
    const retention = input.session(sessionId).retention
    return retention !== null && retention.seat && retention.crashed
  })
}
const NO_EXCEPTIONS: readonly string[] = Object.freeze([])

/** Who the members are: R2's seats and R3's lane, without judging any of them. */
export type MemberSeats = Pick<Members, 'seatIds' | 'laneMemberIds' | 'memberIds'>

/** What the members' verdicts give, at the clock. */
export type MemberVerdicts = Omit<Members, keyof MemberSeats>

/** The membership part of issue `id`: re-runs only when a seat or lane member joins or leaves. */
function memberSeatsOf(input: VisibleInputs, id: string): MemberSeats {
  // A copy: the maintained list mutates in place, and a cached group must
  // hold a value (a membership change re-runs this through the list's reads).
  const seatIds = input.seatList(id).slice()
  const laneMemberIds = laneMemberIdsPartOf(input, id)
  return { seatIds, laneMemberIds, memberIds: memberIdsPartOf(seatIds, laneMemberIds) }
}

/** Whether `id` is in the sorted `list` (binary search: reads log n elements). */
function sortedHas(list: readonly string[], id: string): boolean {
  let lo = 0
  let hi = list.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if ((list[mid] as string) < id) lo = mid + 1
    else hi = mid
  }
  return list[lo] === id
}

/** Two id-ordered lists as one, in id order. */
export function mergeIds(a: readonly string[], b: readonly string[]): readonly string[] {
  if (b.length === 0) return a
  if (a.length === 0) return b
  return [...a, ...b].sort()
}

/** Retained R3 members that are not explicit R2 seats. */
export function laneRetainedSeatIdsPartOf(
  input: VisibleInputs,
  id: string,
  standing: Standing | undefined,
  laneMemberIds: readonly string[],
): readonly string[] {
  const seatList = input.seatList(id)
  const laneOnly = laneMemberIds.filter((sessionId) => !sortedHas(seatList, sessionId))
  return retainedSeatIdsPartOf(input, id, standing, laneOnly)
}

/**
 * The verdicts part of issue `id` over its standing and members. With the
 * live pool's seat summary the explicit seats are already judged (one seat
 * per change), so a re-run costs the retained seats and the lane, never the
 * seat history; the plain rebuild judges every member here.
 */
export function memberVerdictsOf(
  input: VisibleInputs,
  id: string,
  standing: Standing | undefined,
  seats: MemberSeats,
): MemberVerdicts {
  // An issue with no explicit seat needs no summary: its (tracked) empty
  // list re-runs this when one joins, and only then is a summary made.
  const seatList = input.seatList(id)
  const summary =
    input.seatSummary === undefined
      ? undefined
      : seatList.length === 0
        ? NO_SEATS
        : input.seatSummary(id)
  let retainedSeatIds: readonly string[]
  let rosterIds: readonly string[]
  let openOwn: boolean
  let exceptionSeatIds: readonly string[]
  if (summary === undefined) {
    exceptionSeatIds = exceptionSeatIdsPartOf(input, seats.seatIds)
    retainedSeatIds = retainedSeatIdsPartOf(input, id, standing, seats.memberIds)
    rosterIds = rosterIdsPartOf(input, retainedSeatIds)
    openOwn = openOwnPartOf(input, id, seats.seatIds, standing)
  } else {
    // R3 members that are not R2 seats: judged here, as the rebuild does.
    const laneOnly = seats.laneMemberIds.filter((sessionId) => !sortedHas(seatList, sessionId))
    const laneRetained = retainedSeatIdsPartOf(input, id, standing, laneOnly)
    retainedSeatIds = standing === undefined ? [] : mergeIds(summary.retained, laneRetained)
    rosterIds =
      standing === undefined ? [] : mergeIds(summary.roster, rosterIdsPartOf(input, laneRetained))
    openOwn = summary.present > 0
    exceptionSeatIds = exceptionSeatIdsPartOf(input, seats.seatIds, summary.crashed)
  }
  return {
    retainedSeatIds,
    rosterIds,
    exceptionSeatIds,
    retained: standing !== undefined && !standing.excluded && retainedSeatIds.length > 0,
    openOwn,
  }
}

/** The members group of issue `id`, over its standing (both parts, one pass). */
export function membersOf(
  input: VisibleInputs,
  id: string,
  standing: Standing | undefined,
): Members {
  const seats = memberSeatsOf(input, id)
  return { ...seats, ...memberVerdictsOf(input, id, standing, seats) }
}

/**
 * The replica's unread rollup (`issue-views.ts:391-410`): never read, updated
 * past the cursor, or an explicit non-shell seat (archived included) active
 * past it; a deleted issue reads as read.
 */
export function unreadPartOf(
  input: VisibleInputs,
  id: string,
  standing: Standing | undefined,
  seatIds: readonly string[],
): boolean {
  if (standing === undefined || standing.deleted) return false
  const { readMs } = readCursorOf(input.issueRead(id))
  if (readMs === null) return true
  if (standing.updatedMs !== null && standing.updatedMs > readMs) return true
  if (standing.replicaActivityMs != null && standing.replicaActivityMs > readMs) return true
  // The live pool keeps the seats' latest activity in the issue's seat
  // summary (POD-5423): one number, never a walk of the seat history.
  if (input.seatSummary !== undefined) {
    const activity = seatIds.length === 0 ? null : input.seatSummary(id).activity
    return activity !== null && activity > readMs
  }
  for (const sessionId of seatIds) {
    const session = input.session(sessionId)
    if (session.retention === null || session.retention.shell) continue
    const at = session.recordActivityMs
    if (at !== null && at > readMs) return true
  }
  return false
}

interface RescueCycle {
  /** Raw-parent order, recorded only after a rescue path repeats. */
  readonly ids: readonly string[]
}

interface RescueWalk {
  readonly active: Map<string, object>
  /** Cached presence reads; weak references do not retain removed models. */
  readonly paths: WeakMap<object, { id: string; children: WeakRef<object>[] }>
  readonly cycles: WeakMap<object, RescueCycle>
}

const RESCUE_WALK = Symbol('presence-rescue')

/** Native metadata belongs to the pool's inputs, never a module cache. */
function rescueWalkOf(input: VisibleInputs): RescueWalk | undefined {
  return (input as VisibleInputs & { [RESCUE_WALK]?: RescueWalk })[RESCUE_WALK]
}

/** A cached child's dependency check can reach a running presence before its body runs. */
function repeatsRescue(walk: RescueWalk, id: string, child: object): boolean {
  if (walk.active.has(id)) return true
  const pending = [child]
  const seen = new Set<object>()
  while (pending.length > 0) {
    const part = pending.pop() as object
    if (seen.has(part)) continue
    seen.add(part)
    const path = walk.paths.get(part)
    if (path === undefined) continue
    if (walk.active.has(path.id)) return true
    for (const ref of path.children) {
      const below = ref.deref()
      if (below !== undefined) pending.push(below)
    }
  }
  return false
}

/** Parent facts are read only for a repeated path, never for ordinary ancestry. */
function rememberRescueCycle(input: VisibleInputs, walk: RescueWalk, id: string): void {
  const ids: string[] = []
  const seen = new Set<string>()
  let parentId: string | null = id
  while (parentId !== null && !seen.has(parentId)) {
    seen.add(parentId)
    ids.push(parentId)
    parentId = input.issue(parentId)?.parentRef ?? null
  }
  if (parentId !== id) return
  const cycle: RescueCycle = { ids }
  for (const memberId of ids) {
    const part = input.issue(memberId)
    if (part !== undefined) walk.cycles.set(part, cycle)
    const active = walk.active.get(memberId)
    if (active !== undefined) walk.cycles.set(active, cycle)
  }
}

/** A remembered cycle is valid only while every raw parent still closes it. */
function currentRescueCycle(input: VisibleInputs, walk: RescueWalk, self: object): boolean {
  const cycle = walk.cycles.get(self)
  if (cycle === undefined) return false
  const parts = cycle.ids.map((id) => input.issue(id))
  if (parts.every((part, index) => part?.parentRef === cycle.ids[(index + 1) % cycle.ids.length])) {
    for (const part of parts) if (part !== undefined) walk.cycles.set(part, cycle)
    return true
  }
  for (const part of parts) {
    if (part !== undefined && walk.cycles.get(part) === cycle) walk.cycles.delete(part)
  }
  walk.cycles.delete(self)
  return false
}

/** Least rescue verdict: actual flat work below, with no presence dependency back into the walk. */
function flatKeptBelow(input: VisibleInputs, childIds: readonly string[]): boolean {
  const seen = new Set<string>()
  const pending = [...childIds]
  while (pending.length > 0) {
    const childId = pending.pop() as string
    if (seen.has(childId)) continue
    seen.add(childId)
    const child = input.issue(childId)
    if (child === undefined) continue
    const standing = child.standing
    if (standing === undefined || standing.excluded) continue
    if (flatOf(input, childId, standing, child)) return true
    pending.push(...childIdsPartOf(input, childId))
  }
  return false
}

/** Some child is flat or kept, through non-excluded children (`rows.ts:130-146`). */
export function keptBelowPartOf(
  input: VisibleInputs,
  id: string,
  childIds: readonly string[],
  self: Pick<IssueVisibility, 'parentRef'>,
  fromPresence = false,
): boolean {
  if (childIds.length === 0) return false
  let walk = rescueWalkOf(input)
  if (walk === undefined) {
    walk = { active: new Map(), paths: new WeakMap(), cycles: new WeakMap() }
    // A plain rebuild copies the inputs but needs its own guard. Keep this
    // pool-owned metadata non-enumerable, outside the tracked input values.
    Object.defineProperty(input, RESCUE_WALK, { value: walk })
  }
  // Record only the presence group's reads. The standalone keptBelow
  // getter must not replace that cached group's dependency path.
  const path = { id, children: [] as WeakRef<object>[] }
  if (fromPresence) walk.paths.set(self, path)
  if (currentRescueCycle(input, walk, self)) return flatKeptBelow(input, childIds)
  if (walk.active.has(id)) {
    rememberRescueCycle(input, walk, id)
    return flatKeptBelow(input, childIds)
  }
  walk.active.set(id, self)
  try {
    for (const childId of childIds) {
      const child = input.issue(childId)
      if (child === undefined) continue
      if (repeatsRescue(walk, childId, child)) {
        rememberRescueCycle(input, walk, childId)
        return flatKeptBelow(input, childIds)
      }
      if (fromPresence) path.children.push(new WeakRef(child))
      const keeps = child.keeps
      // A child can discover this cycle while the cached read is running.
      if (walk.cycles.has(self)) return flatKeptBelow(input, childIds)
      if (keeps) return true
    }
    return false
  } finally {
    walk.active.delete(id)
  }
}

/** The presence group (see the header). */
export interface Presence {
  /** The flat pass (`rows.ts:59-107`): retained sessions, else the sessionless keep. */
  readonly flat: boolean
  /** What this issue gives its parent's rescue: not excluded, and flat or kept below. */
  readonly keeps: boolean
  /** Has a row before nesting: flat, or a rescued live human ancestor (`rows.ts:121-158`). */
  readonly present: boolean
}

/**
 * The presence group of issue `id`. The decay branch reads `unread` and the
 * rescue reads the children only when the answer needs them (a flat row
 * never reads its children), exactly as the legacy passes short-circuit.
 */
export function presenceOf(
  input: VisibleInputs,
  id: string,
  self: Pick<IssueVisibility, 'standing' | 'retained' | 'seatIds' | 'parentRef'>,
): Presence {
  rescueWalkOf(input)?.paths.delete(self)
  const standing = self.standing
  if (standing === undefined || standing.excluded) {
    return { flat: false, keeps: false, present: false }
  }
  const flat = flatOf(input, id, standing, self)
  if (flat) return { flat, keeps: true, present: true }
  const keptBelow = keptBelowPartOf(input, id, childIdsPartOf(input, id), self, true)
  return { flat, keeps: keptBelow, present: standing.rescuable && keptBelow }
}

/** This row's flat verdict, without rescue or descendant reads. */
export function flatPartOf(
  input: VisibleInputs,
  id: string,
  self: Pick<IssueVisibility, 'standing' | 'retained' | 'seatIds'>,
): boolean {
  const standing = self.standing
  return standing !== undefined && !standing.excluded && flatOf(input, id, standing, self)
}

/** The rescue contribution, preserving the presence walk's cycle guard. */
export function keepsPartOf(
  input: VisibleInputs,
  id: string,
  self: Pick<IssueVisibility, 'standing' | 'flat' | 'parentRef'>,
): boolean {
  rescueWalkOf(input)?.paths.delete(self)
  const standing = self.standing
  if (standing === undefined || standing.excluded) return false
  return self.flat || keptBelowPartOf(input, id, childIdsPartOf(input, id), self, true)
}

function flatOf(
  input: VisibleInputs,
  id: string,
  standing: Standing,
  self: Pick<IssueVisibility, 'retained' | 'seatIds'>,
): boolean {
  // A finished row awaiting merge is kept without limit (`rows.ts:95-104`,
  // `visibility.ts:31-32`): unlanded commits stay unlanded, so no window is
  // read. Before the sessionless switch, as the legacy gate is before its own.
  if (standing.awaitingMerge) return true
  switch (standing.sessionless) {
    case 'keep':
    case 'fold':
      return true
    case 'drop':
      return self.retained
    case 'decay': {
      if (self.retained) return true
      // `issueVisibleInSidebar` (`visibility.ts:25-41`) for a finished child.
      const { readMs, hasRead } = readCursorOf(input.issueRead(id))
      if (!hasRead || unreadPartOf(input, id, standing, self.seatIds)) {
        return !input.passed(standing.finishedMs + FINISHED_UNREAD_WINDOW_MS)
      }
      return !input.passed(Math.max(standing.finishedMs, readMs ?? 0) + FINISHED_GRACE_MS)
    }
  }
}

/**
 * The nearest present ancestor by the raw `parentId`, through any held issue
 * (`rows.ts:271-283`). A parentless task is a root row: the session that
 * started it never nests it (PIPP-351 hid under another repo's task).
 */
export function nestCandidatePartOf(
  input: VisibleInputs,
  id: string,
  standing: Standing | undefined,
  present: boolean,
): string | null {
  if (standing === undefined || !present) return null
  // Cycle-safe like the legacy walk (`seenParents`, `rows.ts:273-281`).
  const seen = new Set<string>([id])
  let parentId = standing.parentId
  while (parentId !== null) {
    if (seen.has(parentId)) return null
    seen.add(parentId)
    const parent = input.issue(parentId)
    if (parent === undefined) break
    if (parent.present) return parentId
    parentId = parent.parentRef
  }
  return null
}

/**
 * Legacy admits edges in the replica's id order and rejects the one that
 * closes a cycle (`rows.ts:310-321`): its greatest id stays top-level. Walk
 * only candidates, never another nesting computation, so placement and the
 * attention roll-up cannot recurse through the cycle. A greater id rules
 * this edge out as the break; a repeated id other than self is a downstream
 * cycle, so incoming branches keep their parent. No whole-collection scan.
 */
export function nestParentPartOf(
  input: VisibleInputs,
  id: string,
  candidate: string | null,
): string | null {
  if (candidate === null || candidate > id) return candidate
  const seen = new Set<string>()
  let walk: string | null = candidate
  while (walk !== null) {
    if (walk === id) return null
    if (walk > id || seen.has(walk)) break
    seen.add(walk)
    walk = input.issue(walk)?.nestCandidate ?? null
  }
  return candidate
}

/** The nesting group (see the header). */
export interface Nesting {
  readonly nestParent: string | null
  /** Reaches the screen: under a placed nest parent, or top-level (any audience). */
  readonly placed: boolean
  readonly visible: boolean
}

const UNPLACED: Nesting = { nestParent: null, placed: false, visible: false }

/** The nesting group of issue `id` (`rows.ts:343-357`). */
export function nestingOf(
  input: VisibleInputs,
  id: string,
  standing: Standing | undefined,
  present: boolean,
  candidate: string | null,
): Nesting {
  if (!present) return UNPLACED
  const nestParent = nestParentPartOf(input, id, candidate)
  const placed =
    nestParent !== null ? input.issue(nestParent)?.placed === true : standing !== undefined
  return { nestParent, placed, visible: placed }
}

const NONE: readonly string[] = Object.freeze([]) as readonly string[]

/**
 * The present rows below `id` down the raw parent edge (`issue.treeChildren`,
 * archived and deleted issues included, as the nest walk goes up through any
 * issue): a present child is one, a hidden child passes on its own. Every
 * row the nest walk from a present descendant would stop at `id` is here
 * (and a few it would not: a parent cycle), so it is a candidate list that
 * `nestedPartOf` filters by each row's own `nestParent`. A walk down a
 * cycle ends at the first present row, and no present row is above a cycle
 * of hidden ones, so the recursion ends.
 */
export function nestBelowPartOf(input: VisibleInputs, id: string): readonly string[] {
  const below: string[] = []
  for (const childId of input.links.issue.treeChildren.ids(id)) {
    const child = input.issue(childId)
    if (child === undefined) continue
    if (child.present) below.push(childId)
    else below.push(...child.nestBelow)
  }
  return below.length === 0 ? NONE : below.sort()
}

/**
 * The present rows nested under `id` (the inverse of `nestParentPartOf`): the
 * candidates below it, each kept when its own `nestParent` is `id`.
 */
export function nestedPartOf(
  input: VisibleInputs,
  id: string,
  self: Pick<IssueVisibility, 'present' | 'nestBelow'>,
): readonly string[] {
  if (!self.present) return NONE
  const nested = self.nestBelow.filter((childId) => input.issue(childId)?.nestParent === id)
  return nested.length === 0 ? NONE : nested
}

/** L1b `rankOf` over the own row: the fields it reads, band from the clock (spec R-ORDER). */
function rankPartOf(input: VisibleInputs, id: string): RowRank | undefined {
  const issue = input.issueRow(id)
  return issue === undefined ? undefined : rankOfPart(id, ownPartOfRow(issue, input))
}

// ----------------------------------------------------------- direct (rebuild)

/**
 * The parts of `id` computed directly (the rebuild and the pool's plain
 * pass), each group memoized per id for ONE pass only (`memo`): a
 * from-scratch pass, like the legacy's own maps.
 */
export function directVisibility(
  input: VisibleInputs,
  id: string,
  memo: Map<string, IssueVisibility>,
): IssueVisibility {
  const cached = memo.get(id)
  if (cached !== undefined) return cached
  const values = new Map<string, unknown>()
  const once = <T>(key: string, compute: () => T): T => {
    if (!values.has(key)) values.set(key, compute())
    return values.get(key) as T
  }
  const rollupInputs = rollupInputsOf(input)
  // Part by part, each memoized: a pass asks for a few parts of every known
  // issue (the plain pass: presence and the formal parent), never whole groups.
  const presence = () => once('presence', () => presenceOf(input, id, parts))
  const nesting = () =>
    once('nesting', () => nestingOf(input, id, parts.standing, parts.present, parts.nestCandidate))
  const attention = (): Attention => once('attention', () => attentionOf(rollupInputs, id, parts))
  const progress = (): Progress => once('progress', () => progressOf(rollupInputs, id, parts))
  const parts: IssueVisibility = {
    get standing() {
      return once('standing', () => {
        const issue = input.issueRow(id)
        return issue === undefined
          ? undefined
          : standingOf(issue, undefined, input.issueSessionFact, input.issuePinned)
      })
    },
    get parentRef() {
      return parts.standing?.parentId ?? null
    },
    get seatIds() {
      return once('seatIds', () => input.seatList(id).slice())
    },
    get laneMemberIds() {
      return once('laneMemberIds', () => laneMemberIdsPartOf(input, id))
    },
    get memberIds() {
      return once('memberIds', () => memberIdsPartOf(parts.seatIds, parts.laneMemberIds))
    },
    get retainedSeatIds() {
      return once('retainedSeatIds', () =>
        retainedSeatIdsPartOf(input, id, parts.standing, parts.memberIds),
      )
    },
    get rosterIds() {
      return once('rosterIds', () => rosterIdsPartOf(input, parts.retainedSeatIds))
    },
    get exceptionSeatIds() {
      return once('exceptionSeatIds', () => exceptionSeatIdsPartOf(input, parts.seatIds))
    },
    get retained() {
      const standing = parts.standing
      return standing !== undefined && !standing.excluded && parts.retainedSeatIds.length > 0
    },
    get openOwn() {
      return once('openOwn', () => openOwnPartOf(input, id, parts.seatIds, parts.standing))
    },
    get childIds() {
      return once('childIds', () => childIdsPartOf(input, id))
    },
    get spinOffIds() {
      return once('spinOffIds', () => spinOffIdsPartOf(input, id))
    },
    get unread() {
      return once('unread', () => unreadPartOf(input, id, parts.standing, parts.seatIds))
    },
    get flat() {
      return presence().flat
    },
    get keptBelow() {
      return once('keptBelow', () => keptBelowPartOf(input, id, parts.childIds, parts))
    },
    get keeps() {
      return presence().keeps
    },
    get present() {
      return presence().present
    },
    get nestCandidate() {
      return once('nestCandidate', () =>
        nestCandidatePartOf(input, id, parts.present ? parts.standing : undefined, parts.present),
      )
    },
    get nestParent() {
      return nesting().nestParent
    },
    get placed() {
      return nesting().placed
    },
    get visible() {
      return nesting().visible
    },
    get rank() {
      return once('rank', () => rankPartOf(input, id))
    },
    get finished() {
      return parts.standing?.finished
    },
    get waiting() {
      return waitingPartOf(parts)
    },
    get nestBelow() {
      return once('nestBelow', () => nestBelowPartOf(input, id))
    },
    get ownFacts() {
      return once('ownFacts', () => ownFactsPartOf(rollupInputs, id))
    },
    get formalParent() {
      return formalParentPartOf(parts)
    },
    get ownAttention() {
      return attention().ownAttention
    },
    get aggregate() {
      return attention().aggregate
    },
    get seatActivity() {
      return once('seatActivity', () => seatActivityPartOf(rollupInputs, id, parts))
    },
    get unitOwn() {
      return progress().unitOwn
    },
    get unitsBelow() {
      return progress().unitsBelow
    },
    get tip() {
      return once('tip', () => tipPartOf(rollupInputs, id))
    },
    get rollup() {
      return once('rollup', () => rollupPartOf(parts))
    },
  }
  memo.set(id, parts)
  return parts
}

/**
 * The nest children of every present issue, from scratch (the rebuild's
 * `VisibleInputs.nested`): each known issue's `nestParent`, inverted.
 */
export function directNested(
  ids: Iterable<string>,
  partsOf: (id: string) => IssueVisibility,
): ReadonlyMap<string, readonly string[]> {
  const nested = new Map<string, string[]>()
  for (const id of ids) {
    const parent = partsOf(id).nestParent
    if (parent === null) continue
    const children = nested.get(parent)
    if (children === undefined) nested.set(parent, [id])
    else children.push(id)
  }
  return nested
}

/** Visible ids in L1b rank order (the rebuild's order; the live `order` holds the same list, maintained). */
export function sortByRank(
  ids: Iterable<string>,
  rankOfId: (id: string) => RowRank | undefined,
): string[] {
  const ranks = new Map<string, RowRank>()
  for (const id of ids) {
    const rank = rankOfId(id)
    if (rank !== undefined) ranks.set(id, rank)
  }
  return [...ranks.keys()].sort((a, b) =>
    compareRank(ranks.get(a) as RowRank, ranks.get(b) as RowRank),
  )
}

// ------------------------------------------------------------ the collection

/** One known issue as the worklist reads it: its parts, and where its row goes. */
export interface HeldIssue extends Omit<IssueVisibility, 'unread'> {
  readonly id: string
  readonly placement: Placement | undefined
}

// ------------------------------------------------------------ candidates

/** Not excluded (`isExcluded`): an absent flag reads as unset, as the rule reads it. */
const NOT_EXCLUDED = { archived: { not: true }, deletedAt: { empty: true } } as const
/** Not `proposed`: the stage the rule excludes. */
const SHOWN_STAGE = { not: { in: ['proposed'] } } as const
/** Finished (`isFinished`): done, or closed with a reason. */
const FINISHED = [
  { stage: 'done' },
  { stage: SHOWN_STAGE, closedReason: { not: { empty: true } } },
] as const

/**
 * THE SIDEBAR'S FILING CANDIDATES (POD-7148), DECLARED AS DATA: the issues
 * the rule above can show, and no others. The device holds far more issues
 * than the sidebar shows (recent history, open trees, pages, lookups: design
 * POD-7059), and a candidate pays for standing, nesting, presence and rank
 * while the list is on screen, so only an issue that can earn a row is one.
 * Both rules are the declared rule vocabulary (`@podium/model` `Where`), read
 * by one generic read ({@link isSidebarCandidate}, {@link sidebarKeeperOf}).
 *
 * - `issue`, by the issue's own row: the sidebar collection's rule
 *   (`SIDEBAR_WHERE`: open, not proposed), and the finished rows the rule keeps
 *   by their own fields, which reach the device through the recent collection:
 *   a human issue (the closed fold, a finished child's window) and one with a
 *   private branch (awaiting merge). The clock decides inside those windows,
 *   so neither tests a time: the device's holdings already bound recency, and
 *   a time here would hide a row the rule shows.
 * - `keeper`, a session the device holds: R-VIS 2's seat (not archived, not
 *   a shell). Its issue is a candidate while one is held, whatever its own row
 *   says: a closed issue that a live, asking or recent session brought along
 *   (its declared comes-with) stays shown while the session keeps it. The
 *   pool also asks the seat's retention at its clock (`sidebarKeeperOf`): an
 *   ended session past R-VIS's window keeps nothing (POD-7181), so a deck of
 *   old trees files no rows.
 *
 * Every other issue files nothing: an agent task that is done and has no
 * held seat, a proposed, archived or deleted one, whatever collection (a
 * tree, a page, a lookup) brought it. Pending local writes are in the row the
 * pool holds (the transaction log writes the rebased row into the table), so
 * a local create or edit is judged like any other row.
 *
 * A remaining checkout is also a candidate: an issueless session can keep
 * its issue through R3 (`laneMemberIds`), including when a finished branch
 * has no unmerged work or no branch name remains. Its filing reaction must
 * observe that prefix membership before the first session arrives.
 */
export const SIDEBAR_CANDIDATES = {
  issue: [
    // The sidebar collection's rule, the stages the worklist excludes aside.
    {
      ...NOT_EXCLUDED,
      stage: { in: SIDEBAR_STAGES },
      closedReason: { empty: true },
    },
    ...FINISHED.map((finished) => ({ ...NOT_EXCLUDED, ...finished, audience: 'human' }) as const),
    ...FINISHED.map(
      (finished) => ({ ...NOT_EXCLUDED, ...finished, branch: { not: { empty: true } } }) as const,
    ),
    { ...NOT_EXCLUDED, stage: SHOWN_STAGE, worktreePath: { not: { empty: true } } },
  ],
  keeper: {
    archived: { not: true },
    agentKind: { not: 'shell' },
    issueId: { not: { empty: true } },
  },
} as const satisfies { readonly issue: Where; readonly keeper: Where }

/** Neither rule tests a time or an argument. */
const NO_CLOCK = { now: 0, args: {} } as const

/** A finished branch needs unmerged work, or a remaining checkout whose R3 seats may keep it. */
export function isSidebarCandidate(row: SliceIssue): boolean {
  return (
    matchesWhere(
      SIDEBAR_CANDIDATES.issue,
      row as unknown as Readonly<Record<string, unknown>>,
      NO_CLOCK,
    ) &&
    (row.audience === 'human' ||
      !isFinished(row) ||
      awaitingMergeOf(row) ||
      (typeof row.worktreePath === 'string' && row.worktreePath.length > 0))
  )
}

/**
 * The issue a held session keeps a filing candidate (`SIDEBAR_CANDIDATES.keeper`), or undefined.
 * At a clock (`now`, epoch ms), only a seat that R-VIS 2 retains then (`retains`): a finished
 * session past its window keeps nothing (POD-7181). Retention only lapses as time passes, so
 * an answer judged earlier is a superset of the rule's later one, never a subset; an idle
 * finished turn, which the rule times from its issue, is kept without the issue.
 */
export function sidebarKeeperOf(
  session: SliceSession | undefined,
  now?: number,
): string | undefined {
  if (
    session === undefined ||
    !matchesWhere(
      SIDEBAR_CANDIDATES.keeper,
      session as unknown as Readonly<Record<string, unknown>>,
      NO_CLOCK,
    )
  )
    return undefined
  if (now !== undefined) {
    const retention = retentionOf(session)
    if (retention !== null && !retains(retention, undefined, undefined, { passed: (t) => now > t }))
      return undefined
  }
  return session.issueId as string
}

/** What the collection reads from the pool. */
export interface VisibleHost {
  /** The one object of issue `id`, built on first request. */
  issue(id: string): HeldIssue
  /** File one row into the groups' lanes (`WorklistGroups.file`). */
  fileGroups(id: string, filing: Filing | undefined): void
}

/** The order's one key. */
const VISIBLE = 'visible'

type VisibleFiling = Filing & { readonly parent: string | null }

/** What a row files: its placement and rank while visible, else nothing. */
function filingOf(issue: HeldIssue): VisibleFiling | undefined {
  if (!issue.placed) return undefined
  const { placement, rank, nestParent: parent } = issue
  return placement === undefined || rank === undefined
    ? undefined
    : { placement, rank, root: parent === null, parent }
}

/**
 * The visible collection: one filing reaction per tracked issue WHILE THE
 * LIST IS ON SCREEN, the visible order it maintains, and (through the host)
 * the groups' lanes.
 *
 * POD-5423 (review finding 8): the work follows the screen, not memory. An
 * issue in memory is a CANDIDATE (`track`, plain bookkeeping); its filing
 * reaction exists only while the lanes are wanted: held by a screen that
 * draws them (`retain`, taken when the screen attaches, so its first paint
 * finds them filed), or observed by any reader of a lane (`need`, the
 * fallback: the reactions then start when that read's batch ends). With
 * neither, no candidate holds a reaction, so no visibility graph (facts,
 * members, presence, nesting, rank) is kept alive for a header-only,
 * settings-only or detached pool. When the last hold and the last reader go,
 * every reaction stops and every row leaves the lanes, which nobody reads.
 */
export class VisibleCollection {
  /** The visible ids in rank order, one row moved per filing. */
  private readonly visible = new SortedLanes<string, RowRank>(compareRank, 'pool.visible', () =>
    this.need(),
  )
  /** The inverse of the same nesting verdict, in the rule's UTF-16 id order. */
  private readonly nested = new SortedLanes<string, string>(
    (a, b) => (a < b ? -1 : a > b ? 1 : 0),
    'pool.worklist.children',
    () => this.need(),
  )
  /**
   * Every issue in memory that may file a row, with its filing reaction's
   * stop while the list is live, else null (maintenance only, never read by a
   * derivation).
   */
  private readonly stops = new SideMap<string, (() => void) | null>('visible.stops')
  /** Holds taken by screens that draw the list (`retain`). */
  private holds = 0
  /** Whether some derivation reads a lane (the demand atom is observed). */
  private observed = false
  /** Whether the candidates' reactions run. */
  private live = false
  /** Reported by every lane read: observed means a list is drawn. */
  private readonly demand = createAtom(
    'pool.worklist.demand',
    () => {
      this.observed = true
      this.activate()
    },
    () => {
      this.observed = false
      this.settleIdle()
    },
  )

  constructor(private readonly host: VisibleHost) {}

  /** TRACKED: report a read of the filed lanes (every lane read calls this). */
  need(): void {
    this.demand.reportObserved()
  }

  /** Borrow the filed children, without walking hidden historical branches or starting filing. */
  children(id: string): readonly string[] {
    return this.nested.borrow(id)
  }

  /** Borrow every filed row, including nested rows, in the maintained order. */
  ids(): readonly string[] {
    return this.visible.borrow(VISIBLE)
  }

  /**
   * Hold the lanes filed until the returned release runs (a screen that
   * draws the list, from its attachment). Outside any derivation: the
   * reactions start and file every candidate before this returns.
   */
  retain(): () => void {
    this.holds += 1
    runInAction(() => this.activate())
    return this.releaseHold()
  }

  /** Warm startup files candidates between input turns before publishing the full list. */
  async retainInBatches(yieldToHost: () => Promise<void>): Promise<() => void> {
    this.holds += 1
    const release = this.releaseHold()
    try {
      if (this.live) return release
      this.live = true
      const ids = this.stops.keys()
      while (this.live) {
        const batch: string[] = []
        let ended = false
        for (let at = 0; at < 32; at++) {
          const next = ids.next()
          if (next.done) {
            ended = true
            break
          }
          batch.push(next.value)
        }
        runInAction(() => this.startPending(() => batch))
        if (ended) break
        await yieldToHost()
      }
      return release
    } catch (error) {
      release()
      throw error
    }
  }

  private releaseHold(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.holds -= 1
      this.settleIdle()
    }
  }

  /**
   * Issue `id` may file a row (call inside an action; a candidate is left as
   * it is). While the list is live its reaction runs when the action ends
   * and files the row wherever it belongs; afterwards it re-files the row
   * when its filing changes, and only then.
   */
  track(id: string): void {
    if (this.stops.has(id)) return
    this.stops.set(id, this.live ? this.start(id) : null)
  }

  /** Issue `id` files nothing any more: release its reaction and take its row out of every list (inside an action). */
  untrack(id: string): void {
    const stop = this.stops.get(id)
    if (stop === undefined) return
    this.stops.delete(id)
    if (stop === null) return
    stop()
    this.file(id, undefined)
  }

  /** Whether issue `id` is a filing candidate (maintenance: plain). */
  tracks(id: string): boolean {
    return this.stops.has(id)
  }

  /** Stop every reaction and empty the order (the pool's dispose; call inside an action). */
  clear(): void {
    for (const stop of this.stops.values()) stop?.()
    this.stops.clear()
    this.live = false
    this.visible.clear()
    this.nested.clear()
  }

  /** Start every candidate's reaction (they first run when the current batch ends). */
  private activate(): void {
    if (this.live) return
    this.live = true
    this.startPending(() => this.stops.keys())
  }

  private startPending(candidates: () => Iterable<string>): void {
    // untracked-read: worklist-activate
    sideStateUpkeep(() => {
      for (const id of candidates())
        if (this.stops.get(id) === null) this.stops.set(id, this.start(id))
    })
  }

  /** With no hold and no reader left, stop every reaction and empty the lanes. */
  private settleIdle(): void {
    if (!this.live || this.holds > 0 || this.observed) return
    this.live = false
    runInAction(() => {
      for (const [id, stop] of this.stops) {
        if (stop === null) continue
        stop()
        this.stops.set(id, null)
        this.file(id, undefined)
      }
    })
  }

  /** Issue `id`'s filing reaction (a candidate, while the list is live); returns its stop. */
  private start(id: string): () => void {
    const issue = this.host.issue(id)
    return reaction(
      () => filingOf(issue),
      (filing) => this.file(id, filing),
      {
        fireImmediately: true,
        equals: compareStructural,
        name: debugName(() => `pool.file.${id}`),
      },
    )
  }

  /** Move row `id` to where `filing` puts it (inside an action). */
  private file(id: string, filing: VisibleFiling | undefined): void {
    this.visible.file(id, filing === undefined ? undefined : VISIBLE, filing?.rank)
    this.nested.file(id, filing?.parent ?? undefined, id)
    this.host.fileGroups(id, filing)
  }
}
