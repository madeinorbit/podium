/** Worklist presentation, borrowed by desktop and phone from their companion.
 * No colour tokens, timer formatting, status copy, or glyphs live here.
 * The compatibility payload lets the current row keep its presentation.
 */

import { isOfferOnlyAttention, isSessionWorking, motionPhase, sessionErrored } from '@podium/client-core/values'
import { resolveDescriptors } from '@podium/harness/browser'
import { coordinatedSeat, machinePathBasename, type SeatSessionFacts, seatErrorClass } from '@podium/model/browser'
import type { RowOriginTick } from '../shared/row-view'
import { awaitingMergeOf } from '../shared/schema'
import type { SliceIssue, SlicePhase, SliceSession } from '../shared/slice-types'
import { type CloseFacts, DEFER_NEXT_MESSAGE, FINISHED_GRACE_MS, isClosedTopLevel, issueAbandoned } from '../views'
import { type RoleVerdict, roleVerdictOf, type UnitState } from './rollup'

export interface SidebarProgress extends Readonly<Record<UnitState, number>> { readonly total: number }
export interface SidebarTiming {
  readonly phase: SlicePhase
  readonly sinceMs: number
  readonly baseMs?: number
  readonly totalMs?: number
}
export interface SidebarRowValues {
  readonly idNumber: number
  readonly title: string
  readonly timing: SidebarTiming
  readonly working: boolean
  readonly asking: boolean
  readonly originTick: RowOriginTick | null
  readonly decision: 'merge' | 'review' | null
  readonly mergeCommits: number
  readonly progress: SidebarProgress
  readonly fromChildren: boolean
  /** Legacy enriches root status with progress; a nested row keeps leaf copy. */
  readonly statusFromChildren: boolean
  readonly gitState: SliceIssue['gitState']
  readonly unread: boolean
  readonly errorClass: string | null
  readonly internal: boolean
  readonly unsnoozed: boolean
  readonly deferred: boolean
  readonly awaitsTuck: boolean
  readonly canBringBack: boolean
  readonly draftAgentOnly: boolean
  readonly firstSessionId: string | null
  readonly continuation: { readonly kind: 'continued' | 'duplicate'; readonly ref: string } | null
  readonly fleet: {
    readonly total: number
    readonly parkedCount: number
    readonly nativeCount: number
    readonly tiles: readonly { readonly kind: string | null; readonly parked: boolean }[]
  }
  /** Own immutable row facts, owned by the feed; never a model or store handle. */
  readonly issue: SliceIssue & { readonly displayRef: string }
  readonly sessions: readonly SliceSession[]
  /**
   * The ids of the row's subtree seats (`rowSessions`), in roll-up order.
   * POD-5423 (review finding 9): ids, not rows, so a heartbeat redraws its own
   * row and the activity it moves, never every ancestor's payload.
   */
  readonly aggregateSessionIds: readonly string[]
  readonly awaitingFirstPrompt: boolean
}

/** Exhaustive comparison surface for the round-three sidebar oracle. */
export const SIDEBAR_ROW_FIELDS = [
  'idNumber', 'title', 'timing', 'working', 'asking', 'originTick', 'decision', 'mergeCommits', 'progress',
  'fromChildren', 'statusFromChildren', 'gitState', 'unread', 'errorClass', 'internal', 'unsnoozed',
  'deferred', 'awaitsTuck', 'canBringBack', 'draftAgentOnly', 'firstSessionId',
  'continuation', 'fleet', 'issue', 'sessions', 'aggregateSessionIds', 'awaitingFirstPrompt',
] as const satisfies readonly (keyof SidebarRowValues)[]
const exhaustive: Exclude<keyof SidebarRowValues, typeof SIDEBAR_ROW_FIELDS[number]> extends never ? true : never = true
void exhaustive

export interface SidebarSessionOrder {
  readonly id: string
  readonly working: boolean
  readonly snoozedUntil: SliceSession['snoozedUntil']
  readonly recency: string
  readonly createdAt: string
  readonly offerOnly: boolean
}

/** The existing cached seat verdict owns these immutable-record facts.
 * Replacing the session replaces its verdict; issue-only changes reuse it.
 * Facts are lazy so a singleton roster or a short-circuited comparison reads
 * only the fields it uses. Clock thresholds are read by the sorting caller
 * on every run. A stored row holds no reading, so `recency` here is its
 * record's time: the rebuild's. The live pool's seats read the session
 * model's activity time instead (`WorklistSession`, POD-8048). */
export function sidebarSessionOrder(session: SliceSession): SidebarSessionOrder {
  let id: string | undefined
  let working: boolean | undefined
  let hasSnoozedUntil = false
  let snoozedUntil: SliceSession['snoozedUntil']
  let recency: string | undefined
  let createdAt: string | undefined
  let offerOnly: boolean | undefined
  return {
    get id() {
      id ??= session.sessionId
      return id
    },
    get working() {
      working ??= isSessionWorking(session as SeatSessionFacts)
      return working
    },
    get snoozedUntil() {
      if (!hasSnoozedUntil) {
        snoozedUntil = session.snoozedUntil
        hasSnoozedUntil = true
      }
      return snoozedUntil
    },
    get recency() {
      if (recency === undefined) {
        const activeAt = session.lastActiveAt
        const draftAt = session.draftUpdatedAt
        recency = draftAt && draftAt > activeAt ? draftAt : activeAt
      }
      return recency
    },
    get createdAt() {
      createdAt ??= session.createdAt ?? ''
      return createdAt
    },
    get offerOnly() {
      offerOnly ??= isOfferOnlyAttention(session as SeatSessionFacts)
      return offerOnly
    },
  }
}

export function sortedSidebarSessions(
  sessions: readonly SliceSession[],
  reached: (at: number) => boolean,
  coordinator?: string | null,
): SliceSession[]
/** The same order over any seat handle (an id, POD-5423) with its order facts. */
export function sortedSidebarSessions<T>(
  sessions: readonly T[],
  reached: (at: number) => boolean,
  coordinator: string | null | undefined,
  orderOf: (session: T) => SidebarSessionOrder,
): T[]
export function sortedSidebarSessions<T>(
  sessions: readonly T[],
  reached: (at: number) => boolean,
  coordinator?: string | null,
  orderOf: (session: T) => SidebarSessionOrder = sidebarSessionOrder as unknown as (session: T) => SidebarSessionOrder,
): T[] {
  const orders = new Map<T, SidebarSessionOrder>()
  const order = (session: T): SidebarSessionOrder => {
    let facts = orders.get(session)
    if (facts === undefined) {
      facts = orderOf(session)
      orders.set(session, facts)
    }
    return facts
  }
  const snoozed = (s: SidebarSessionOrder): boolean => s.snoozedUntil === null ||
    (typeof s.snoozedUntil === 'string' && !reached(Date.parse(s.snoozedUntil)))
  const rank = (s: SidebarSessionOrder): number => s.working ? 2 : snoozed(s) ? 1 : 0
  const recency = (s: SidebarSessionOrder): string => {
    let at = s.recency
    if (typeof s.snoozedUntil === 'string' && reached(Date.parse(s.snoozedUntil)) && s.snoozedUntil > at) at = s.snoozedUntil
    return at
  }
  const sorted = [...sessions].sort((left, right) => {
    const a = order(left), b = order(right)
    return rank(a) - rank(b) || recency(b).localeCompare(recency(a)) ||
      b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)
  })
  const index = sorted.findIndex(s => order(s).id === coordinator)
  if (index > 0) sorted.unshift(...sorted.splice(index, 1))
  return sorted
}

export function sidebarTiming(
  sessions: readonly SliceSession[], phase: SlicePhase, finished: boolean,
  activityAt: number, decidingAt?: number,
  executing: (session: SliceSession) => boolean = (session)=>isSessionWorking(session as SeatSessionFacts),
  stateSince: (session: SliceSession) => number = session => Date.parse(session.agentState?.since ?? session.lastActiveAt),
): SidebarTiming {
  const since = stateSince
  const earliest = (list: readonly SliceSession[]): SliceSession | undefined => list.reduce<SliceSession | undefined>(
    (best, s) => best === undefined || since(s) < since(best) ? s : best, undefined)
  if (phase === 'working') {
    const anchor = earliest(sessions.filter(executing))
    if (anchor) return { phase, sinceMs: since(anchor), ...(anchor.agentState?.workingMsTotal !== undefined ? { baseMs: anchor.agentState.workingMsTotal } : {}) }
  }
  if (phase === 'waiting') {
    const anchor = earliest(sessions.filter(s => motionPhase(s as SeatSessionFacts, finished) === 'waiting'))
    if (anchor) return { phase, sinceMs: Date.parse(anchor.concertmasterAskedAt ?? anchor.offer?.createdAt ?? '') || since(anchor) }
    if (decidingAt !== undefined) return { phase, sinceMs: decidingAt }
  }
  if (phase === 'done') {
    const totals = sessions.flatMap(s => s.agentState?.workingMsTotal === undefined ? [] : [s.agentState.workingMsTotal])
    return { phase, sinceMs: sessions.reduce((at, s) => Math.max(at, since(s) || 0), 0),
      ...(totals.length ? { totalMs: totals.reduce((a, b) => a + b, 0) } : {}) }
  }
  return { phase, sinceMs: activityAt }
}

export function fleetOf(sessions: readonly SliceSession[],
  open: (session: SliceSession) => boolean = session => !session.archived && session.status !== 'exited',
): SidebarRowValues['fleet'] {
  const present = sessions.filter(open)
  const tiles: { kind: string | null; parked: boolean }[] = []
  for (const session of present) {
    const kind = session.agentKind ?? null
    const existing = tiles.find(t => t.kind === kind)
    if (existing === undefined) tiles.push({ kind, parked: session.status === 'hibernated' })
    else if (session.status !== 'hibernated') existing.parked = false
  }
  return { total: present.length, tiles,
    parkedCount: present.filter(s => s.status === 'hibernated').length,
    nativeCount: present.reduce((count, s) => count + (s.status === 'hibernated' ? 0 : s.agentState?.nativeSubagentCount ?? 0), 0) }
}

/** The session facts a clock-only row redraw needs, composed in the existing
 * attention cache. No redraw walks the borrowed subtree records again. */
interface TimerAnchor {
  readonly stateSince: number
  readonly sinceMs: number
  readonly baseMs?: number
}
export interface SidebarSessionFacts {
  readonly fleet: SidebarRowValues['fleet']
  readonly working?: TimerAnchor
  readonly waitingOpen?: TimerAnchor
  readonly waitingFinished?: TimerAnchor
  /** As a delegate under a live coordinator (POD-2171), from its delegate role verdict: its
   * work read apart from any ask, its exception timed from the exception, and the error's class. */
  readonly workingDelegated?: TimerAnchor
  readonly waitingDelegated?: TimerAnchor
  readonly errorClassDelegated?: string | null
  readonly doneSince: number
  readonly totalMs?: number
  readonly errorClass: string | null
  readonly allUnstarted: boolean
}
export const NO_SIDEBAR_SESSIONS: SidebarSessionFacts = {
  fleet: { total: 0, parkedCount: 0, nativeCount: 0, tiles: [] },
  doneSince: 0, errorClass: null, allUnstarted: true,
}

/** A role verdict's working anchor, carrying the seat's banked working time. */
export function roleWorking(role: RoleVerdict, totalMs: number | undefined): TimerAnchor | undefined {
  const since = role.workingSinceMs
  if (since === null) return undefined
  return { stateSince: since, sinceMs: since, ...(totalMs !== undefined ? { baseMs: totalMs } : {}) }
}

/** A role verdict's waiting anchor, from when its counted want began. */
export function roleWaiting(role: RoleVerdict): TimerAnchor | undefined {
  const since = role.waitingSinceMs
  return role.phase !== 'waiting' || since === null ? undefined : { stateSince: since, sinceMs: since }
}

export function sidebarSessionFacts(session: SliceSession, delegate?: RoleVerdict): SidebarSessionFacts {
  const stateSince = Date.parse(session.agentState?.since ?? session.lastActiveAt)
  const working = isSessionWorking(session as SeatSessionFacts)
  const waiting: TimerAnchor = { stateSince,
    sinceMs: Date.parse(session.concertmasterAskedAt ?? session.offer?.createdAt ?? '') || stateSince }
  const totalMs = session.agentState?.workingMsTotal
  const role = delegate ?? roleVerdictOf(coordinatedSeat(session as SeatSessionFacts, 'delegate'), stateSince)
  const workingDelegated = roleWorking(role, totalMs)
  const waitingDelegated = roleWaiting(role)
  return {
    fleet: fleetOf([session]),
    ...(working ? { working: { stateSince, sinceMs: stateSince,
      ...(totalMs !== undefined ? { baseMs: totalMs } : {}) } } : {}),
    ...(motionPhase(session as SeatSessionFacts) === 'waiting' ? { waitingOpen: waiting } : {}),
    ...(motionPhase(session as SeatSessionFacts, true) === 'waiting' ? { waitingFinished: waiting } : {}),
    ...(workingDelegated ? { workingDelegated } : {}),
    ...(waitingDelegated ? { waitingDelegated } : {}),
    ...(role.errorClass !== null ? { errorClassDelegated: role.errorClass } : {}),
    doneSince: stateSince || 0,
    ...(totalMs !== undefined ? { totalMs } : {}),
    errorClass: sessionErrored(session as SeatSessionFacts) ? seatErrorClass(session as SeatSessionFacts) : null,
    allUnstarted: unstarted(session),
  }
}

/** The facts as a seat in one role on a coordinated row shows them (POD-2171):
 * its timers and error line are the role verdict's. A view, so a live reader
 * still observes only the field it asks for. */
export function roleSidebarFacts(facts: SidebarSessionFacts, role: RoleVerdict): SidebarSessionFacts {
  return {
    get fleet() { return facts.fleet },
    get working() { return roleWorking(role, facts.totalMs) },
    get waitingOpen() { return roleWaiting(role) },
    get waitingFinished() { return roleWaiting(role) },
    get workingDelegated() { return facts.workingDelegated },
    get waitingDelegated() { return facts.waitingDelegated },
    get errorClassDelegated() { return facts.errorClassDelegated },
    get doneSince() { return facts.doneSince },
    get totalMs() { return facts.totalMs },
    get errorClass() { return role.errorClass },
    get allUnstarted() { return facts.allUnstarted },
  }
}

/** The facts as a delegate under a live coordinator shows them (POD-2171): the
 * delegate projections stand in for its own. A view. */
export function delegatedSidebarFacts(facts: SidebarSessionFacts): SidebarSessionFacts {
  if (facts === NO_SIDEBAR_SESSIONS) return facts
  return {
    get fleet() { return facts.fleet },
    get working() { return facts.workingDelegated },
    get waitingOpen() { return facts.waitingDelegated },
    get waitingFinished() { return facts.waitingDelegated },
    get workingDelegated() { return facts.workingDelegated },
    get waitingDelegated() { return facts.waitingDelegated },
    get errorClassDelegated() { return facts.errorClassDelegated },
    get doneSince() { return facts.doneSince },
    get totalMs() { return facts.totalMs },
    get errorClass() { return facts.errorClassDelegated ?? null },
    get allUnstarted() { return facts.allUnstarted },
  }
}

/** An exited seat whose exception stands adds only that exception (POD-2171):
 * its delegate anchor and error class, and on a coordinated row the row's own
 * waiting anchors and error line. Nothing else of it is the row's. */
export function exceptionSidebarFacts(facts: SidebarSessionFacts, coordinated: boolean): SidebarSessionFacts {
  const anchor = facts.waitingDelegated
  if (anchor === undefined) return NO_SIDEBAR_SESSIONS
  const errorClass = facts.errorClassDelegated ?? null
  return { ...NO_SIDEBAR_SESSIONS, waitingDelegated: anchor, errorClassDelegated: errorClass,
    ...(coordinated ? { waitingOpen: anchor, waitingFinished: anchor, errorClass } : {}) }
}

/** Ordered and associative: ties keep the first roster member, as the row's
 * earliest-session choice and fleet glyph order do. */
export function combineSidebarSessions(a: SidebarSessionFacts, b: SidebarSessionFacts): SidebarSessionFacts {
  // Sessionless branches are the composition's identity. Borrow the already
  // composed facts instead of copying fleet tiles through every empty branch.
  if (a === NO_SIDEBAR_SESSIONS) return b
  if (b === NO_SIDEBAR_SESSIONS) return a
  const earliest = (left: TimerAnchor | undefined, right: TimerAnchor | undefined) =>
    left === undefined ? right : right !== undefined && right.stateSince < left.stateSince ? right : left
  return {
    fleet: combineFleet(a.fleet, b.fleet),
    working: earliest(a.working, b.working), waitingOpen: earliest(a.waitingOpen, b.waitingOpen),
    waitingFinished: earliest(a.waitingFinished, b.waitingFinished),
    workingDelegated: earliest(a.workingDelegated, b.workingDelegated),
    waitingDelegated: earliest(a.waitingDelegated, b.waitingDelegated),
    errorClassDelegated: a.errorClassDelegated ?? b.errorClassDelegated,
    doneSince: Math.max(a.doneSince, b.doneSince),
    ...(a.totalMs !== undefined || b.totalMs !== undefined ? { totalMs: (a.totalMs ?? 0) + (b.totalMs ?? 0) } : {}),
    errorClass: a.errorClass ?? b.errorClass, allUnstarted: a.allUnstarted && b.allUnstarted,
  }
}

/** Compose one demanded fact without observing the other timer or fleet fields. */
export function combineSidebarSessionField<K extends keyof SidebarSessionFacts>(
  field: K, a: SidebarSessionFacts[K], b: SidebarSessionFacts[K],
): SidebarSessionFacts[K] {
  let value: SidebarSessionFacts[keyof SidebarSessionFacts]
  switch (field) {
    case 'fleet':
      value = combineFleet(a as SidebarSessionFacts['fleet'], b as SidebarSessionFacts['fleet'])
      break
    case 'working': case 'waitingOpen': case 'waitingFinished': case 'workingDelegated': case 'waitingDelegated': {
      const left = a as TimerAnchor | undefined, right = b as TimerAnchor | undefined
      value = left === undefined ? right : right !== undefined && right.stateSince < left.stateSince ? right : left
      break
    }
    case 'doneSince': value = Math.max(a as number, b as number); break
    case 'totalMs': value = a === undefined && b === undefined ? undefined : ((a ?? 0) as number) + ((b ?? 0) as number); break
    case 'errorClass': case 'errorClassDelegated': value = a ?? b; break
    case 'allUnstarted': value = (a as boolean) && (b as boolean); break
    default: throw new Error(`Unknown sidebar fact: ${String(field)}`)
  }
  return value as SidebarSessionFacts[K]
}

function combineFleet(a: SidebarRowValues['fleet'], b: SidebarRowValues['fleet']): SidebarRowValues['fleet'] {
  // An exited-only branch can still contribute timing, but contributes no
  // fleet glyphs. Keep the other branch's immutable fleet in that case.
  if (a.total === 0) return b
  if (b.total === 0) return a
  const tiles = a.tiles.map(tile => ({ ...tile }))
  for (const tile of b.tiles) {
    const previous = tiles.find(candidate => candidate.kind === tile.kind)
    if (previous) previous.parked &&= tile.parked
    else tiles.push({ ...tile })
  }
  return { total: a.total + b.total, parkedCount: a.parkedCount + b.parkedCount,
    nativeCount: a.nativeCount + b.nativeCount, tiles }
}

export function sidebarTimingFromFacts(
  facts: SidebarSessionFacts, phase: SlicePhase, finished: boolean, activityAt: number, decidingAt?: number,
): SidebarTiming {
  if (phase === 'working' && facts.working) return { phase, sinceMs: facts.working.sinceMs,
    ...(facts.working.baseMs !== undefined ? { baseMs: facts.working.baseMs } : {}) }
  if (phase === 'waiting') {
    const anchor = finished ? facts.waitingFinished : facts.waitingOpen
    if (anchor) return { phase, sinceMs: anchor.sinceMs }
    if (decidingAt !== undefined) return { phase, sinceMs: decidingAt }
  }
  if (phase === 'done') return { phase, sinceMs: facts.doneSince,
    ...(facts.totalMs !== undefined ? { totalMs: facts.totalMs } : {}) }
  return { phase, sinceMs: activityAt }
}

const labels: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(resolveDescriptors([]).map(d => [d.kind, d.shortLabel])))
export function unstarted(s: SliceSession): boolean {
  if (s.name?.trim()) return false
  const title = (s.title ?? '').replace(/^[\p{So}\p{Sk}·•\s]+/u, '').trim().toLowerCase()
  const kind = s.agentKind ?? ''
  const label = Object.hasOwn(labels, kind) ? labels[kind] : undefined
  return !title || [label?.toLowerCase(), s.agentKind, 'claude code', machinePathBasename(s.cwd).toLowerCase()].includes(title)
}

export function sidebarLifecycle(issue: SliceIssue, asking: boolean, passed: (at: number) => boolean, reached: (at: number) => boolean, facts?: CloseFacts) {
  const settled = isClosedTopLevel(issue, facts?.parentGone) && !issue.needsHuman && !(facts ? facts.awaitingMerge : awaitingMergeOf(issue)) && !asking
  const eligible = settled && !issueAbandoned(issue) &&
    !passed((facts ? facts.finishedMs : Date.parse(issue.closedAt ?? issue.updatedAt) || 0) + FINISHED_GRACE_MS)
  const deadline = Date.parse(issue.deferUntil ?? '')
  const timed = issue.deferUntil !== DEFER_NEXT_MESSAGE && Number.isFinite(deadline)
  return { awaitsTuck: eligible && issue.tuckedAt == null, canBringBack: eligible && issue.tuckedAt != null,
    unsnoozed: timed && reached(deadline), deferred: issue.deferUntil === DEFER_NEXT_MESSAGE || (timed && !reached(deadline)) }
}
