import { type SessionView, sessionActivityAt } from '@podium/client-core/session-values'
import {
  type DeckIssueState,
  deckIssueState,
  deckSessionOrder,
  deckSessions,
  type FlightDeckFoldMap,
  type FlightDeckMode,
  type FlightDeckRow,
  type IssueContinuation,
  type IssueNavigationModel,
  type IssueNote,
  issueAbandoned,
  issueClosed,
  issueNeedsHuman,
  issueOwnContentUnread,
  type MissionDeparture,
  type MissionProgress,
  type PresenceNote,
  panelLabel,
  subtreeUnread,
  tallyMissionBuckets,
} from '@podium/client-core/values'
import { companion, keyedComputed, lazy } from '@podium/mobx-helpers'
import {
  coordinatorLive,
  machinePathsEqual,
  type SeatRole,
  type TaskWord,
  type TaskWords,
} from '@podium/model'
import type { GitRepositoryWire, MachineFacts } from '@podium/model/browser'
import {
  asIssueId,
  type asSessionId,
  DRAFT_ISSUE_TITLE,
  HANDOFF_HARNESS_KINDS,
  isFinished,
  leafTasks,
  repoNameFromOrigin,
} from '@podium/model/browser'
import { issueDisplayRef } from '@podium/protocol'
import { compareShallow, compareStructural } from 'mobx'
import { debugName } from './debug-name'
import { headerEntities } from './header-entities'
import { headerView } from './header-views'
import { here, omitGone } from './lookup'
import { machineFacts } from './machine-facts'
import { missions } from './mission'
import type { IssueModel, MachineModel, ModelOf, SessionModel } from './models'
import type { MobxPool } from './pool'
import type { SeatRelation } from './session-seats'
import { holdingCheckFor } from './shared/holding-relations'
import { createRowOverlay } from './shared/overlay-row'
import { sameIssueStatus } from './shared/predicates'
import { SCHEMA } from './shared/schema'
import { displayRefOf } from './views'
import { LOADING, type Loaded } from './worklist/rollup'

const joinedIssueRef = (issue: { seq: number; prefix?: string | null }): string =>
  displayRefOf(issue.seq, issue.prefix)

/** Another issue as a row names it: its reference and whether it is finished. */
export interface IssueReference {
  readonly id: string
  readonly displayRef: string
  readonly finished: boolean
}

const issueRefOverlay = createRowOverlay()
const issueNavigationOverlay = createRowOverlay()
const menuIssueOverlay = createRowOverlay()
const menuSessionOverlay = createRowOverlay()
const MENU_SESSION_OVERRIDES = Object.freeze({})
// side-state: declaration: a fixed table, never written after module initialization
const MENU_SESSION_OMISSIONS = new Set<PropertyKey>([
  'machineName',
  'condition',
  'handoffTarget',
  'displayRef',
])
// side-state: declaration: a fixed table, never written after module initialization
const MENU_OMISSIONS = new Set<PropertyKey>(['memberSessionIds', 'childIds', 'dependents'])
const menuSessionsHolding = holdingCheckFor(SCHEMA, 'issue', 'pageSessions')

export interface MissionRowPresentation {
  state: DeckIssueState
  note: IssueNote | null
  presence: PresenceNote | null
}
/** An issue's archived mission senders, cached apart from its seats: a
 * seated heartbeat never re-reads history (review finding 2). */
export interface MissionHistory {
  /** Archived senders with a row. */
  readonly count: number
  /** Of those, the ones a roster draws (excluding shells). */
  readonly roster: number
  /** `newestSession` of the archived senders, by id. */
  readonly newest: string | undefined
  /** The first archived sender, in session order, that moved elsewhere. */
  readonly moved: string | undefined
}

type SessionFacts = SessionModel
const NO_HISTORY: MissionHistory = Object.freeze({
  count: 0,
  roster: 0,
  newest: undefined,
  moved: undefined,
})
interface IssueMemberFacts {
  readonly ids: ReturnType<typeof asSessionId>[]
  readonly latest: number
  readonly summary: { total: number; byPhase: Record<string, number> }
}
type MissionIssue = ModelOf['issue'] &
  Pick<
    IssueNavigationModel,
    | 'stage'
    | 'coordinatorSessionId'
    | 'startedBySession'
    | 'closedReason'
    | 'blocked'
    | 'needsHuman'
    | 'parentId'
    | 'updatedAt'
  >

export function settled<T>(read: () => T): T | typeof LOADING {
  try {
    return read()
  } catch (error) {
    if (error === LOADING) return LOADING
    throw error
  }
}
export function requireLoaded<T>(value: T | typeof LOADING): T {
  if (value === LOADING) throw LOADING
  return value
}
/** Read every item before answering: LOADING only once all were tried, so a
 * pending input never keeps its siblings out of the same load window. A list
 * reader that stops at its first cold entry asks for one row per window, and a
 * deep mission then settles in one round per row (POD-6134). */
export function settledAll<T, R>(
  items: Iterable<T>,
  read: (item: T) => R | typeof LOADING,
): Exclude<R, typeof LOADING>[] | typeof LOADING {
  const values: Exclude<R, typeof LOADING>[] = []
  let pending = false
  for (const item of items) {
    const value = settled(() => read(item))
    if (value === LOADING) pending = true
    else values.push(value as Exclude<R, typeof LOADING>)
  }
  return pending ? LOADING : values
}
const NO_CHILDREN: readonly string[] = Object.freeze([])
/** The archived sessions of a tree's issues, one instance (`issueProjection.treeArchive`). */
const treeArchiveOf = (root: string) =>
  ({ collection: 'issueProjection.treeArchive', args: { root }, part: 'main' }) as const
/**
 * The children of `id` a deck draws (POD-7580), through the issue's
 * `children` relation, which holds the tree they sit in
 * (`collections.subtreeHeld`): under the deck's root that is the root's tree,
 * which the deck holds (`MissionDeckModel.treeHeld`), one instance for every
 * row. A provenance member outside it is read as the device holds it: the
 * deck asks no subtree per member. Until the tree is complete it answers the
 * children in memory (`ready`), so the open members paint first and the
 * closed ones arrive with the tree (POD-7088); what must count them all
 * (`progress`) waits for `treeHeld`.
 */
function deckChildIds(view: MissionViewReader, id: string): string[] {
  const children = view.facts(id).children
  const all = view.treeCovers(id) ? children.members : LOADING
  return (all === LOADING ? children.ready : all).map((child) => child.id)
}
interface DeckTopology {
  readonly scope: ReadonlySet<string>
  readonly children: ReadonlyMap<string, readonly string[]>
  readonly parent: ReadonlyMap<string, string>
  readonly parents: ReadonlyMap<string, readonly string[]>
  readonly overlap: boolean
  readonly depths: ReadonlyMap<string, number>
}
const topology = (deck: MissionDeckModel): DeckTopology | typeof LOADING =>
  settled(() => {
    const { view } = deck,
      members = requireLoaded(deck.members)
    const scope = new Set<string>(),
      children = new Map<string, string[]>()
    let pending = false
    // POD-7178: each member's visibility and order are read once per
    // recompute, not once per sibling comparison: the operator's flat root
    // sorts 969 children on every burst of its tree.
    const shown = new Map<string, boolean | undefined>()
    const visible = (id: string) => {
      if (shown.has(id)) return shown.get(id)
      const value = settled(() => view.facts(id).visible)
      const answer = value === LOADING ? undefined : value
      if (value === LOADING) pending = true
      shown.set(id, answer)
      return answer
    }
    const stack = [...members]
    while (stack.length) {
      const id = stack.pop()!
      if (scope.has(id)) continue
      scope.add(id)
      if (visible(id) === false) continue
      const kids = deckChildIds(view, id)
      stack.push(...kids)
      children.set(
        id,
        kids.filter((child) => visible(child) === true),
      )
    }
    // A pending child must not prevent its siblings from being requested in
    // this same loader batch. No topology is published until every input settles.
    if (pending) return LOADING
    for (const id of members) {
      const issue = view.facts(id)
      if (!issue.visible || id === deck.id || (issue.parentId && members.has(issue.parentId)))
        continue
      // The starter's own issue (session.issue, its stored issueId):
      // the starter is looked up by id, so an absent one loads (POD-7580).
      const starter = issue.startedBySession ? view.rawSession(issue.startedBySession) : undefined
      if (starter === LOADING) {
        pending = true
        continue
      }
      const owner = starter?.issueId ?? null
      const parent = owner && members.has(owner) && owner !== id ? owner : deck.id
      const siblings = children.get(parent) ?? []
      if (!siblings.includes(id)) siblings.push(id)
      children.set(parent, siblings)
    }
    if (pending) return LOADING
    const order = new Map<string, Pick<MissionIssue, 'sortKey' | 'seq'>>()
    const orderOf = (id: string) => {
      let key = order.get(id)
      if (key === undefined) {
        const facts = view.facts(id)
        key = { sortKey: facts.sortKey, seq: facts.seq }
        order.set(id, key)
      }
      return key
    }
    for (const siblings of children.values())
      siblings.sort((left, right) => {
        const a = orderOf(left),
          b = orderOf(right)
        return a.sortKey && b.sortKey && a.sortKey !== b.sortKey
          ? a.sortKey.localeCompare(b.sortKey)
          : a.seq - b.seq || (left < right ? -1 : left > right ? 1 : 0)
      })
    const parent = new Map<string, string>(),
      parents = new Map<string, string[]>(),
      seen = new Set<string>()
    let overlap = false
    const firstChild = (id: string) => view.node(id).earliestChild
    for (const [id, kids] of children)
      for (const child of kids) {
        const origins = parents.get(child) ?? []
        origins.push(id)
        parents.set(child, origins)
        if (seen.has(child)) overlap = true
        seen.add(child)
        const previous = parent.get(child) ?? view.facts(child).parentId
        const first = firstChild(id),
          prior = previous ? firstChild(previous) : undefined
        parent.set(
          child,
          !previous || (first !== undefined && (prior === undefined || first < prior))
            ? id
            : previous,
        )
      }
    // Malformed cycles use the same finite, unique closure as the old rows.
    const visiting = new Set<string>(),
      visited = new Set<string>()
    const visit = (id: string) => {
      if (visiting.has(id)) {
        overlap = true
        return
      }
      if (visited.has(id)) return
      visiting.add(id)
      for (const child of children.get(id) ?? []) visit(child)
      visiting.delete(id)
      visited.add(id)
    }
    for (const id of scope) visit(id)
    const depths = new Map<string, number>()
    const depthOf = (id: string, depth: number) => {
      if (depths.has(id)) return
      depths.set(id, depth)
      for (const child of children.get(id) ?? []) depthOf(child, depth + 1)
    }
    depthOf(deck.id, 0)
    return { scope, children, parent, parents, overlap, depths }
  })

type Count =
  | 'tasks'
  | 'done'
  | 'run'
  | 'live'
  | 'working'
  | 'needsYou'
  | 'waiting'
  | 'workingDelegated'
  | 'needsYouDelegated'
  | 'waitingDelegated'
const COUNTS: readonly Count[] = [
  'tasks',
  'done',
  'run',
  'live',
  'working',
  'needsYou',
  'waiting',
  'workingDelegated',
  'needsYouDelegated',
  'waitingDelegated',
]
/** POD-2171: what a row counts of a sub-row. Under a live coordinator every
 * session below is a delegate, so a sub-row adds its delegated counts. */
const childCount = (row: MissionDeckIssueModel, name: Count): Count =>
  row.coordinated && (name === 'working' || name === 'needsYou' || name === 'waiting')
    ? `${name}Delegated`
    : name
const ownCount = (name: Count) => (row: MissionDeckIssueModel) => {
  const facts = row.facts
  if (!facts.visible) return 0
  if (name === 'tasks') return 1
  if (name === 'done') return Number(facts.finished && !issueAbandoned(facts))
  if (name === 'run')
    return Number(!facts.finished && (underway(facts.stage) || facts.stage === 'review'))
  row.view.stats.onRollup?.(row.id)
  // POD-7178: a closed task never needs you (`issueNeedsHuman`), whatever its
  // crew, so a closed row answers before building its roster and its
  // dependents overlay: most of a large deck's rows are closed.
  if (name === 'needsYou') {
    const catalog = row.view.catalogIssue(row.id)
    if (catalog !== LOADING && catalog !== undefined && issueClosed(catalog)) return 0
  }
  // Counts do not need the presentation roster's coordinator-first ordering.
  // Keep that additional computed lazy until a row actually draws its crew.
  const crew = requireLoaded(row.view.roster(row.id))
  if (name === 'live')
    return crew.filter((session) => row.view.pool.sessionObject(session.sessionId).open).length
  if (name === 'working') return crew.filter((session) => row.works(session.sessionId)).length
  if (name === 'waiting') return crew.filter((session) => row.asks(session)).length
  // As a delegate to a coordinated ancestor: its work and exceptions, none of the row's own requests.
  if (name === 'workingDelegated')
    return crew.filter((session) => row.works(session.sessionId, 'delegate')).length
  if (name === 'waitingDelegated')
    return crew.filter((session) => row.asks(session, 'delegate')).length
  if (name === 'needsYouDelegated')
    return Number(crew.some((session) => row.asks(session, 'delegate')))
  return Number(
    row.coordinated
      ? issueNeedsHuman(row.rulesIssue!, crew, undefined, (session) => row.asks(session))
      : issueNeedsHuman(row.rulesIssue!, crew),
  )
}
const own = Object.fromEntries(
  COUNTS.map((name) => [name, (row: MissionDeckIssueModel) => row.ownCount(name)]),
) as Record<Count, (row: MissionDeckIssueModel) => number>
const deriveSum = Object.fromEntries(
  COUNTS.map((name) => [
    name,
    (row: MissionDeckIssueModel) =>
      settled(() => {
        row.view.stats.onRollup?.(row.id)
        const overlap = requireLoaded(row.deck.overlap)
        let total = 0,
          pending = false
        const add = (value: number | typeof LOADING) => {
          if (value === LOADING) pending = true
          else total += value
        }
        if (overlap) {
          // A graft or cycle requires unique rows, while delegation still
          // follows every coordinated ancestor along the walk. Flattening the
          // descendants and applying only this row's role loses coordinators
          // inside the subtree and leaks their ordinary requests to the human.
          const counts = new Map<string, Count>([[row.id, name]])
          const todo: Array<[MissionDeckIssueModel, Count]> = [[row, name]]
          while (todo.length) {
            const [parent, count] = todo.pop()!
            const inherited = childCount(parent, count)
            for (const id of requireLoaded(parent.deckChildren)) {
              if (id === row.id) continue
              const previous = counts.get(id)
              if (previous === inherited || previous?.endsWith('Delegated')) continue
              counts.set(id, inherited)
              todo.push([row.deck.model(id), inherited])
            }
          }
          for (const [id, count] of counts) add(settled(() => own[count](row.deck.model(id))))
        } else {
          add(settled(() => own[name](row)))
          for (const id of requireLoaded(row.deckChildren))
            add(sum[childCount(row, name)](row.deck.model(id)))
        }
        return pending ? LOADING : total
      }),
  ]),
) as Record<Count, (row: MissionDeckIssueModel) => number | typeof LOADING>
const sum = Object.fromEntries(
  COUNTS.map((name) => [name, (row: MissionDeckIssueModel) => row.totalCount(name)]),
) as Record<Count, (row: MissionDeckIssueModel) => number | typeof LOADING>
// POD-7178: the walk reads each row's own children, never the whole shape, so
// a burst that leaves a subtree's children as they were re-walks nothing.
const descendants = (row: MissionDeckIssueModel) => {
  const seen = new Set<string>([row.id]),
    ids: string[] = []
  const stack = [...requireLoaded(row.deckChildren)].reverse()
  while (stack.length) {
    const id = stack.pop()!
    if (seen.has(id)) continue
    seen.add(id)
    ids.push(id)
    stack.push(...[...requireLoaded(row.deck.model(id).deckChildren)].reverse())
  }
  return ids
}
const childrenOf = (row: MissionDeckIssueModel) => row.deck.childrenIn(row.id)
const crewIds = (row: MissionDeckIssueModel) => {
  const { view, facts } = row
  // The roster seats (`onRoster`) are what the deck's tree comes with
  // (DECK_SESSION_WHERE): in memory (`ready`) once the tree is, without the
  // archived history (POD-7580).
  return facts.sessions.unarchived.ready
    .map((session) => session.id)
    .filter((id) => view.pool.sessionObject(id).onRoster)
    .sort(
      (a, b) =>
        Number(b === facts.coordinatorSessionId) - Number(a === facts.coordinatorSessionId) ||
        view.pool.sessionObject(a).createdAt.localeCompare(view.pool.sessionObject(b).createdAt) ||
        a.localeCompare(b),
    )
}
const hasPayload = (row: MissionDeckIssueModel) =>
  requireLoaded(row.deckChildren).length > 0 || row.crewIds.length > 0
// A parent shows its most urgent descendant (D6): each child's word is that
// child row's own lazy state, so a change re-derives one path upward and never
// reads a child's note or presence.
const rowState = (row: MissionDeckIssueModel): DeckIssueState => {
  const words = settledAll(requireLoaded(row.deckChildren), (id): TaskWords => {
    const state = row.deck.model(id).state
    return { word: state.state, delegated: state.delegated }
  })
  // The state reads the issue's own fields (stage, close, blocked, deps, its
  // coordinator): the catalog row has them, without the drawn row's member,
  // child and dependent overlays every one of a deck's rows would build
  // (POD-7168). The roster settles before the crew does.
  const issue = row.view.catalogIssue(row.id),
    crew = settled(() => row.sessions)
  if (words === LOADING || issue === LOADING || crew === LOADING) throw LOADING
  if (!issue) throw LOADING
  return row.view.deckState(issue, crew, words)
}
const presentation = (row: MissionDeckIssueModel): MissionRowPresentation =>
  row.view.presentation(row.issue, row.sessions, row.state)
const crewOf = (row: MissionDeckIssueModel) =>
  deckSessionOrder(row.facts, requireLoaded(row.view.roster(row.id)))
const matchedWorking = (row: MissionDeckIssueModel) =>
  row.sessions.some((session) =>
    row.works(session.sessionId, row.roleOf(session.sessionId), 'atWork'),
  )
const matchedNeedsYou = (row: MissionDeckIssueModel) => own.needsYou(row) > 0
const collapsedCrew: (row: MissionDeckIssueModel) => SessionView[] = (
  row: MissionDeckIssueModel,
): SessionView[] => {
  const seen = new Set<string>(),
    candidates: SessionView[] = []
  const rank = (session: SessionView) => {
    const facts = row.view.pool.sessionObject(session.sessionId)
    return facts.open && facts.workingMotion ? 0 : facts.settled ? 2 : 1
  }
  const overlap = requireLoaded(row.deck.overlap)
  const below = overlap
    ? settledAll(row.descendantIds, (id) => row.deck.model(id).sessions)
    : settledAll(requireLoaded(row.deckChildren), (id) => row.deck.model(id).collapsedCrew)
  const own = settled(() => row.sessions)
  if (below === LOADING || own === LOADING) throw LOADING
  const groups = [own, ...below]
  for (const crew of groups) {
    for (const session of crew) {
      if (seen.has(session.sessionId)) continue
      seen.add(session.sessionId)
      candidates.push(session)
    }
    candidates.sort((a, b) => rank(a) - rank(b))
    candidates.length = Math.min(12, candidates.length)
  }
  return candidates
}
const kindCodes: (row: MissionDeckIssueModel) => string = (row: MissionDeckIssueModel): string => {
  const kinds = new Set<SessionView['agentKind']>()
  const overlap = requireLoaded(row.deck.overlap)
  const ownCrew = overlap
    ? [row.id, ...row.descendantIds].flatMap((id) => row.deck.model(id).sessions)
    : row.sessions
  for (const session of ownCrew) {
    if (row.view.pool.sessionObject(session.sessionId).open) kinds.add(session.agentKind)
    if (kinds.size === 2) return JSON.stringify([...kinds])
  }
  // A pending child cannot stop the walk early: its kinds come first, and
  // the siblings after it are asked for in the same window.
  let pending = false
  if (!overlap)
    for (const id of requireLoaded(row.deckChildren)) {
      const codes = settled(() => row.deck.model(id).kindCodes)
      if (codes === LOADING) {
        pending = true
        continue
      }
      for (const kind of JSON.parse(codes) as SessionView['agentKind'][]) {
        kinds.add(kind)
        if (kinds.size === 2 && !pending) return JSON.stringify([...kinds])
      }
    }
  if (pending) throw LOADING
  return JSON.stringify([...kinds])
}
const kindsOf = (row: MissionDeckIssueModel) =>
  JSON.parse(row.kindCodes) as SessionView['agentKind'][]
const latestBelow = (row: MissionDeckIssueModel): string => {
  if (requireLoaded(row.deck.overlap))
    return [row.id, ...row.descendantIds].reduce(
      (at, id) => (row.view.facts(id).updatedAt > at ? row.view.facts(id).updatedAt : at),
      '',
    )
  let at = row.facts.updatedAt
  for (const id of requireLoaded(row.deckChildren)) {
    const next = row.deck.model(id).updatedBelow
    if (next > at) at = next
  }
  return at
}

/** The strip's unread mark: open strips read the issue's own content, folded
 * strips roll up the hidden subtree and crew against this issue's cursor. */
const deckRowUnread = (row: MissionDeckIssueModel, collapsed: boolean): boolean => {
  if (row.workingAgentCount > 0) return false
  const issue = row.issue
  if (!collapsed) return issueOwnContentUnread(issue)
  return subtreeUnread({
    readAt: issue.readAt,
    updatedAt: issue.updatedAt,
    descendantUpdatedAts: [row.updatedBelow],
    sessions: row.collapsedSummary.crew,
  })
}

const rollupValue = (row: MissionDeckIssueModel) =>
  settled(() => ({
    tasks: requireLoaded(sum.tasks(row)),
    done: requireLoaded(sum.done(row)),
    run: requireLoaded(sum.run(row)),
    live: requireLoaded(sum.live(row)),
    working: requireLoaded(sum.working(row)),
    needsYou: requireLoaded(sum.needsYou(row)),
    waiting: requireLoaded(sum.waiting(row)),
  }))
/** A mission-scoped handle on the pool's issue, with lazy computed getters.
 * Scope matters: a graft may have different children and paths in two roots.
 * The handle holds no row, geometry, retained computed or presentation map. */
export class MissionDeckIssueModel implements FlightDeckRow {
  constructor(
    readonly entity: IssueModel,
    readonly deck: MissionDeckModel,
    private readonly path?: readonly string[],
  ) {}
  get id() {
    return this.entity.id
  }
  @lazy private get ownTasks() {
    return ownCount('tasks')(this)
  }
  @lazy private get totalTasks(): number | typeof LOADING {
    return deriveSum.tasks(this)
  }
  @lazy private get ownDone() {
    return ownCount('done')(this)
  }
  @lazy private get totalDone(): number | typeof LOADING {
    return deriveSum.done(this)
  }
  @lazy private get ownRun() {
    return ownCount('run')(this)
  }
  @lazy private get totalRun(): number | typeof LOADING {
    return deriveSum.run(this)
  }
  @lazy private get ownLive() {
    return ownCount('live')(this)
  }
  @lazy private get totalLive(): number | typeof LOADING {
    return deriveSum.live(this)
  }
  @lazy private get ownWorking() {
    return ownCount('working')(this)
  }
  @lazy private get totalWorking(): number | typeof LOADING {
    return deriveSum.working(this)
  }
  @lazy private get ownNeedsYou() {
    return ownCount('needsYou')(this)
  }
  @lazy private get totalNeedsYou(): number | typeof LOADING {
    return deriveSum.needsYou(this)
  }
  @lazy private get ownWaiting() {
    return ownCount('waiting')(this)
  }
  @lazy private get totalWaiting(): number | typeof LOADING {
    return deriveSum.waiting(this)
  }
  @lazy private get ownNeedsYouDelegated() {
    return ownCount('needsYouDelegated')(this)
  }
  @lazy private get totalNeedsYouDelegated(): number | typeof LOADING {
    return deriveSum.needsYouDelegated(this)
  }
  @lazy private get ownWaitingDelegated() {
    return ownCount('waitingDelegated')(this)
  }
  @lazy private get ownWorkingDelegated() {
    return ownCount('workingDelegated')(this)
  }
  @lazy private get totalWorkingDelegated(): number | typeof LOADING {
    return deriveSum.workingDelegated(this)
  }
  @lazy private get totalWaitingDelegated(): number | typeof LOADING {
    return deriveSum.waitingDelegated(this)
  }
  ownCount(name: Count): number {
    switch (name) {
      case 'tasks':
        return this.ownTasks
      case 'done':
        return this.ownDone
      case 'run':
        return this.ownRun
      case 'live':
        return this.ownLive
      case 'working':
        return this.ownWorking
      case 'needsYou':
        return this.ownNeedsYou
      case 'waiting':
        return this.ownWaiting
      case 'needsYouDelegated':
        return this.ownNeedsYouDelegated
      case 'waitingDelegated':
        return this.ownWaitingDelegated
      case 'workingDelegated':
        return this.ownWorkingDelegated
    }
  }
  totalCount(name: Count): number | typeof LOADING {
    switch (name) {
      case 'tasks':
        return this.totalTasks
      case 'done':
        return this.totalDone
      case 'run':
        return this.totalRun
      case 'live':
        return this.totalLive
      case 'working':
        return this.totalWorking
      case 'needsYou':
        return this.totalNeedsYou
      case 'waiting':
        return this.totalWaiting
      case 'needsYouDelegated':
        return this.totalNeedsYouDelegated
      case 'waitingDelegated':
        return this.totalWaitingDelegated
      case 'workingDelegated':
        return this.totalWorkingDelegated
    }
  }
  @lazy({ equals: compareShallow }) get collapsedCrew(): SessionView[] {
    return collapsedCrew(this)
  }
  @lazy get kindCodes(): string {
    return kindCodes(this)
  }
  @lazy({ equals: compareShallow }) get kinds() {
    return kindsOf(this)
  }
  /** A graft can draw the same issue under two mission paths. */
  get key() {
    return this.path ? JSON.stringify(this.path) : this.id
  }
  private get canonical(): MissionDeckIssueModel {
    return this.path ? this.deck.model(this.id) : this
  }
  get view() {
    return this.deck.view
  }
  get facts() {
    return this.view.facts(this.id)
  }
  get issue() {
    return requireLoaded(this.view.issue(this.id))!
  }
  get rulesIssue() {
    return this.view.rulesIssue(this.id)
  }
  // Displayed fields: each is one value, so a change elsewhere in the
  // issue's row stops here instead of redrawing the strip that shows it.
  @lazy get stage() {
    return this.facts.stage
  }
  @lazy private get ownTitle() {
    return requireLoaded(this.view.title(requireLoaded(this.view.catalogIssue(this.id))!))
  }
  get title() {
    return this.canonical.ownTitle
  }
  @lazy private get ownDisplayRef() {
    return issueDisplayRef(requireLoaded(this.view.catalogIssue(this.id))!)
  }
  get displayRef() {
    return this.canonical.ownDisplayRef
  }
  /** What the status glyph reads. */
  @lazy<{
    stage: IssueNavigationModel['stage']
    closedReason: IssueNavigationModel['closedReason']
  }>({ equals: sameIssueStatus })
  private get ownStatus(): {
    stage: IssueNavigationModel['stage']
    closedReason: IssueNavigationModel['closedReason']
  } {
    const issue = requireLoaded(this.view.catalogIssue(this.id))!
    return { stage: issue.stage, closedReason: issue.closedReason }
  }
  get status() {
    return this.canonical.ownStatus
  }
  /** Unread marks of the strip, open and folded. */
  @lazy private get ownContentUnread() {
    return deckRowUnread(this, false)
  }
  @lazy private get foldedUnread() {
    return deckRowUnread(this, true)
  }
  unread(collapsed: boolean) {
    return collapsed ? this.canonical.foldedUnread : this.canonical.ownContentUnread
  }
  /** The issue's rich row has settled, so its strip can draw. */
  @lazy private get ownDrawable() {
    const issue = this.view.issue(this.id)
    return Boolean(issue) && issue !== LOADING
  }
  get drawable() {
    return this.canonical.ownDrawable
  }
  /** The reference of the session that filed this issue, when it can be named. */
  @lazy private get ownAuthorRef(): string | null {
    // Naming the author needs no roster, activity or inbound dependency payloads.
    const authorId = this.facts.startedBySession
    const author = authorId ? this.view.session(authorId) : undefined
    return author && author !== LOADING ? author.displayRef?.trim() || null : null
  }
  get authorRef() {
    return this.canonical.ownAuthorRef
  }
  /** What a crew member's role reads of its task. */
  @lazy({ equals: compareShallow }) private get ownRoleIssue() {
    return { id: this.id, coordinatorSessionId: this.facts.coordinatorSessionId }
  }
  get roleIssue() {
    return this.canonical.ownRoleIssue as unknown as IssueNavigationModel
  }
  /** Whether the strip draws any crew in a view. */
  @lazy private get drawsFull() {
    return deckSessions(this.canonical, 'full').length > 0
  }
  @lazy private get drawsWorking() {
    return deckSessions(this.canonical, 'working').length > 0
  }
  @lazy private get drawsAsking() {
    return deckSessions(this.canonical, 'needs-you').length > 0
  }
  drawsSessions(mode: FlightDeckMode) {
    const row = this.canonical
    return mode === 'full' ? row.drawsFull : mode === 'working' ? row.drawsWorking : row.drawsAsking
  }
  @lazy({ equals: compareShallow }) private get ownDeckChildren() {
    return childrenOf(this)
  }
  get deckChildren() {
    return this.canonical.ownDeckChildren
  }
  @lazy({ equals: compareShallow }) private get ownDescendantIds() {
    return descendants(this)
  }
  get descendantIds() {
    return this.canonical.ownDescendantIds
  }
  @lazy({ equals: compareShallow }) private get ownSessions() {
    return crewOf(this)
  }
  get sessions() {
    return this.canonical.ownSessions
  }
  @lazy({ equals: compareShallow }) private get ownCrewIds() {
    return crewIds(this)
  }
  get crewIds() {
    return this.canonical.ownCrewIds
  }
  get hasLead() {
    return this.entity.hasLead
  }
  /** POD-2171: the row's coordinator is live (it may sit on an ancestor). */
  @lazy get coordinated() {
    return this.view.coordinated(this.facts)
  }
  /** The session's role on this row, or null on an uncoordinated row. */
  roleOf(sessionId: string): SeatRole | null {
    return !this.coordinated
      ? null
      : sessionId === this.facts.coordinatorSessionId
        ? 'coordinator'
        : 'delegate'
  }
  /** The session wants the human on this row: in its role, its `coordinatedSeat` verdict; else its word. */
  asks(session: Pick<SessionView, 'sessionId'>, role = this.roleOf(session.sessionId)) {
    const model = this.view.pool.sessionObject(session.sessionId)
    if (role === null) return model.attention && !this.entity.finished
    return (role === 'coordinator' ? model.coordinatorSeat : model.delegateSeat).asks
  }
  /** The session works on this row: in a role, its `coordinatedSeat` work (an offer never hides it);
   * else the count's motion or the filter's `atWork`, as before. */
  works(sessionId: string, role = this.roleOf(sessionId), legacy: 'motion' | 'atWork' = 'motion') {
    const model = this.view.pool.sessionObject(sessionId)
    if (role !== null)
      return (
        model.open && (role === 'coordinator' ? model.coordinatorSeat : model.delegateSeat).working
      )
    return legacy === 'atWork' ? model.atWork : model.open && model.workingMotion
  }
  @lazy({ equals: compareShallow }) get workingSessionIds() {
    return this.crewIds.filter((id) => this.works(id, this.roleOf(id), 'atWork'))
  }
  @lazy({ equals: compareShallow }) get askingSessionIds() {
    return this.matches('needs-you')
      ? this.crewIds.filter((id) => this.asks(this.view.pool.sessionObject(id)))
      : []
  }
  sessionIds(mode: FlightDeckMode): readonly string[] {
    const row = this.canonical
    return mode === 'full'
      ? row.crewIds
      : mode === 'working'
        ? row.workingSessionIds
        : row.askingSessionIds
  }
  // A placement's path is immutable; canonical depth reads tracked topology.
  get depth() {
    return this.path ? this.path.length - 1 : this.deck.depth(this.id)
  }
  /** The row's parent in the drawn tree (a graft's placement), or undefined. */
  get parentId(): string | undefined {
    return this.deck.parentIn(this.id)
  }
  // Full mode is a plain value; filtered modes read their lazy predicates.
  get matched() {
    return this.matches(this.deck.mode)
  }
  @lazy get matchesWorking() {
    return matchedWorking(this)
  }
  @lazy get matchesNeedsYou() {
    return matchedNeedsYou(this)
  }
  matches(mode: FlightDeckMode) {
    return (
      mode === 'full' ||
      (mode === 'working' ? this.canonical.matchesWorking : this.canonical.matchesNeedsYou)
    )
  }
  get rollup() {
    return rollupValue(this.canonical)
  }
  @lazy get tasks() {
    return sum.tasks(this.canonical)
  }
  @lazy get done() {
    return sum.done(this.canonical)
  }
  @lazy get run() {
    return sum.run(this.canonical)
  }
  @lazy get actionableCount() {
    return requireLoaded(sum.needsYou(this.canonical))
  }
  @lazy get liveAgentCount() {
    return requireLoaded(sum.live(this.canonical))
  }
  @lazy get workingAgentCount() {
    return requireLoaded(sum.working(this.canonical))
  }
  @lazy get waitingAgentCount() {
    return requireLoaded(sum.waiting(this.canonical))
  }
  get collapsedSummary() {
    const row = this.canonical
    // A searchable placeholder asks only for the task count. Reading it must
    // not observe the hidden row's crew, kinds and other presentation rollups.
    return {
      get tasks() {
        return requireLoaded(row.tasks) - own.tasks(row)
      },
      get done() {
        return requireLoaded(row.done) - own.done(row)
      },
      get run() {
        return requireLoaded(row.run) - own.run(row)
      },
      get kinds() {
        return row.kinds
      },
      get crew() {
        return row.collapsedCrew
      },
      get needsYou() {
        return row.actionableCount > 0
      },
    }
  }
  @lazy({ equals: compareStructural }) private get ownState(): DeckIssueState {
    return rowState(this)
  }
  get state(): DeckIssueState {
    return this.canonical.ownState
  }
  /** The row's task word (D6), rolled up from its crew and its sub-issues. */
  get word(): TaskWord {
    return this.state.state
  }
  @lazy({ equals: compareStructural }) private get ownPresentation() {
    return presentation(this)
  }
  get presentation() {
    return this.canonical.ownPresentation
  }
  @lazy private get ownUpdatedBelow() {
    return latestBelow(this)
  }
  get updatedBelow() {
    return this.canonical.ownUpdatedBelow
  }
  @lazy private get ownHasPayload() {
    return hasPayload(this)
  }
  get hasPayload() {
    return this.canonical.ownHasPayload
  }
  folded(folds: FlightDeckFoldMap) {
    const explicit = folds.get(this.id)
    return explicit === undefined
      ? requireLoaded(this.deckChildren).length === 0 && this.crewIds.length === 1
      : explicit === 'closed'
  }
}

const progress = (deck: MissionDeckModel): MissionProgress | typeof LOADING =>
  settled(() => {
    // Progress counts the closed members too: on its way until the tree is
    // held whole, never a smaller number from the open members (POD-7088).
    if (!deck.treeHeld) return LOADING
    const { view } = deck,
      members = requireLoaded(deck.members)
    let pending = false
    // Progress is also read without the pane's topology. Visibility answers
    // from the declared cold fields, so a hidden member loads nothing; the leaf
    // walk reads a shown member's payload (`type`), so request every shown
    // member's together and cold siblings do not load one per window.
    for (const id of members) {
      const shown = settled(() => {
        const facts = view.facts(id)
        return facts.visible && facts.type
      })
      if (shown === LOADING) pending = true
    }
    if (pending) return LOADING
    const leaves = leafTasks(deck.id, {
      task: (id) => view.facts(id),
      // Behind treeHeld: the root's tree holds every child (POD-7580).
      children: (id) =>
        requireLoaded(view.facts(id).children.members)
          .map((child) => child.id)
          .filter((child) => view.facts(child).visible && view.facts(child).stage !== 'proposed'),
    })
    // Settle every leaf's session demand before propagating LOADING, so cold
    // history hydrates as one batch rather than restarting the leaf walk per seat.
    for (const id of leaves) {
      if (settled(() => view.facts(id).live) === LOADING) pending = true
    }
    if (pending) return LOADING
    const units = leaves.filter((id) => view.node(id).progressUnit)
    return tallyMissionBuckets(units, (id) => view.facts(id).missionBucket)
  })

// The header is mounted only after its own references and scalar rollups have
// settled. Observing this boolean keeps LOADING in the data boundary; ordinary
// header value changes are read by its observer, without republishing the pane.
const headerReady = (deck: MissionDeckModel) =>
  settled(() => {
    const row = deck.model(deck.id)
    const reads: readonly (() => unknown)[] = [
      () => row.liveAgentCount,
      () => row.workingAgentCount,
      () => row.actionableCount,
      () => row.waitingAgentCount,
      () => deck.continuation,
      () => deck.note,
      () => deck.presence,
      () => deck.departures,
    ]
    let pending = false
    for (const read of reads) if (settled(read) === LOADING) pending = true
    return pending ? LOADING : true
  })
const rootContinuation = (deck: MissionDeckModel) => {
  const root = deck.view.rulesIssue(deck.id)
  return root ? deck.view.continuation(root) : null
}
const rootNote = (deck: MissionDeckModel) => {
  const root = deck.view.rulesIssue(deck.id)
  return root ? deck.view.note(root) : null
}
const rootPresence = (deck: MissionDeckModel) => {
  const root = deck.view.rulesIssue(deck.id)
  return root ? deck.view.presence(root, deck.model(deck.id).sessions) : null
}
const rootDepartures = (deck: MissionDeckModel) => deck.view.departures(deck)

/** A deck's last row placements, by path: reused while their path holds. Weak,
 * so a closed deck keeps none (companions hold no registries of their own). */
const placementsByPath = new WeakMap<MissionDeckModel, ReadonlyMap<string, MissionDeckIssueModel>>()
// side-state: declaration: the shared frozen empty answer
const NO_PLACEMENTS: ReadonlyMap<string, MissionDeckIssueModel> = new Map()

/** Root questions contain IDs and mission-wide numbers. MobX owns every cache
 * lifetime; unobserved row/model questions keep no computed allocations. */
export class MissionDeckModel {
  readonly card = companion((issue: IssueModel) => new MissionDeckIssueModel(issue, this))
  constructor(
    readonly entity: IssueModel,
    readonly view: MissionViewReader,
    readonly mode: FlightDeckMode,
  ) {}
  get id() {
    return this.entity.id
  }
  @lazy get archivedCount() {
    return this.view.readArchiveCount(this)
  }
  /**
   * The deck shows a tree (POD-7088, design "Where each question gets its
   * answer": flight deck): reading its members asks for the tree whole, at
   * the front of the queue. The members the device holds (the open ones are
   * in the sidebar collection) paint at once; the closed ones arrive with
   * the tree. `treeHeld` says when they all have.
   */
  @lazy get members() {
    void this.treeHeld
    return missions(this.view.pool).members(this.id)
  }
  /** Whether the device holds every member of the deck's tree whole. */
  @lazy get treeHeld(): boolean {
    return this.view.pool.collections.treeHeld(this.id)
  }
  /**
   * POD-7580 — the server refused the deck's tree (POD-7595): it is not held,
   * so the deck's shape and numbers stay LOADING, and it will not load by
   * itself. The screen says the deck is not available.
   */
  @lazy get treeUnavailable(): boolean {
    return this.view.pool.collections.treeHolding(this.id) === 'refused'
  }
  @lazy get topology() {
    return topology(this)
  }
  /*
   * POD-7178 — EACH ROW READS ITS OWN PART OF THE SHAPE. Every burst of a
   * large tree's answer builds a new topology. Rows that read the whole shape
   * (their children, parent, depth, or only whether the tree overlaps) all
   * re-derived on every burst: about fifteen roll-ups on each of 970 rows.
   * These narrow reads answer per row and keep an equal answer, so a burst
   * re-derives only the rows whose place in the tree it moved.
   */
  @lazy get overlap(): boolean | typeof LOADING {
    const shape = this.topology
    return shape === LOADING ? LOADING : shape.overlap
  }
  private readonly childrenKey = keyedComputed(
    (id: string) => debugName(() => `MissionDeckModel@${this.id}.children@${id}`),
    (id: string): readonly string[] | typeof LOADING => {
      const shape = this.topology
      return shape === LOADING ? LOADING : (shape.children.get(id) ?? NO_CHILDREN)
    },
    { equals: compareShallow },
  )
  private readonly parentKey = keyedComputed(
    (id: string) => debugName(() => `MissionDeckModel@${this.id}.parent@${id}`),
    (id: string): string | undefined => requireLoaded(this.topology).parent.get(id),
  )
  private readonly depthKey = keyedComputed(
    (id: string) => debugName(() => `MissionDeckModel@${this.id}.depth@${id}`),
    (id: string): number => requireLoaded(this.topology).depths.get(id) ?? 0,
  )
  /** The row's children in the drawn tree, LOADING until the shape settles. */
  childrenIn(id: string): readonly string[] | typeof LOADING {
    return this.childrenKey(id)
  }
  /** The row's parent in the drawn tree. Throws LOADING until the shape settles. */
  parentIn(id: string): string | undefined {
    return this.parentKey(id)
  }
  @lazy get progress() {
    return progress(this)
  }
  @lazy get headerReady() {
    return headerReady(this)
  }
  @lazy get continuation() {
    return rootContinuation(this)
  }
  @lazy get note() {
    return rootNote(this)
  }
  @lazy get presence() {
    return rootPresence(this)
  }
  @lazy get departures() {
    return rootDepartures(this)
  }
  // Topology recomputes on any member's row change; equal paths keep the
  // drawn placements (and their companions) instead of rebuilding every row.
  @lazy({ equals: compareStructural }) private get paths(): string[][] | typeof LOADING {
    return settled(() => this.readPaths())
  }
  @lazy({ equals: compareShallow }) private get placements() {
    return settled(() => requireLoaded(this.paths).map((path) => path[path.length - 1]!))
  }
  private readPaths(): string[][] {
    if (this.mode !== 'full') {
      // Filter the paths the full deck actually draws. A graft's preferred
      // parent can lead outside this root, and graph cycles must retain the
      // same finite paths as the full view.
      const paths = requireLoaded(this.view.deck(this.id, 'full').paths)
      const included = new Set<string>([JSON.stringify([this.id])])
      for (const path of paths) {
        const id = path[path.length - 1]
        if (id === undefined || !this.model(id).matches(this.mode)) continue
        for (let length = 1; length <= path.length; length++) {
          included.add(JSON.stringify(path.slice(0, length)))
        }
      }
      return paths.filter((path) => included.has(JSON.stringify(path)))
    }
    const shape = requireLoaded(this.topology),
      members = requireLoaded(this.members)
    const included = new Set<string>([this.id])
    for (const id of members) {
      if (!this.view.facts(id).visible) continue
      let current: string | undefined = id
      const seen = new Set<string>()
      while (current && !seen.has(current)) {
        seen.add(current)
        included.add(current)
        if (current === this.id) break
        current = shape.parent.get(current)
      }
    }
    const paths: string[][] = []
    const walk = (id: string, path: readonly string[]) => {
      if (path.includes(id) || !included.has(id) || !this.view.facts(id).visible) return
      const next = [...path, id]
      paths.push(next)
      for (const child of shape.children.get(id) ?? []) walk(child, next)
    }
    walk(this.id, [])
    return paths
  }

  rowIds(
    mode: FlightDeckMode = this.mode,
    collapsed: FlightDeckFoldMap | null = null,
  ): readonly string[] | typeof LOADING {
    if (mode !== this.mode) return this.view.deck(this.id, mode).rowIds(mode, collapsed)
    if (collapsed === null) return this.placements
    return settled(() =>
      requireLoaded(this.paths)
        .filter((path) => path.slice(1, -1).every((id) => !this.model(id).folded(collapsed)))
        .map((path) => path[path.length - 1]!),
    )
  }
  // POD-7178: a burst that adds rows keeps every other row's placement (and
  // the answers cached on it); one placement object per path and issue.
  @lazy private get rowPlacements() {
    const previous = placementsByPath.get(this) ?? NO_PLACEMENTS,
      next = new Map<string, MissionDeckIssueModel>()
    const rows = requireLoaded(this.paths).map((path) => {
      const entity = this.view.facts(path[path.length - 1]!),
        key = path.join('\u0000')
      let row = previous.get(key)
      if (row === undefined || row.entity !== entity)
        row = new MissionDeckIssueModel(entity, this, path)
      next.set(key, row)
      return row
    })
    placementsByPath.set(this, next)
    return rows
  }
  rows() {
    return this.rowPlacements
  }
  model(id: string) {
    return this.card(this.view.facts(id))
  }
  depth(id: string) {
    return this.depthKey(id)
  }
  ancestorPath(id: string) {
    const shape = requireLoaded(this.topology),
      ids: string[] = [],
      seen = new Set<string>()
    let current: string | undefined = id
    while (current && !seen.has(current)) {
      seen.add(current)
      ids.push(current)
      if (current === this.id) break
      current = shape.parent.get(current)
    }
    return ids.reverse()
  }
  ancestorIds(id: string) {
    const shape = requireLoaded(this.topology),
      ids = new Set<string>(),
      stack = [id]
    while (stack.length) {
      const current = stack.pop()!
      if (ids.has(current)) continue
      ids.add(current)
      if (current !== this.id) stack.push(...(shape.parents.get(current) ?? []))
    }
    return ids
  }
}

/** Mission rules and rich read projections belong to this screen companion. */
class MissionIssueReader {
  constructor(
    readonly entity: IssueModel,
    readonly view: MissionViewReader,
  ) {}
  get id() {
    return this.entity.id
  }
  @lazy get earliestChild() {
    let first: string | undefined
    for (const id of deckChildIds(this.view, this.id))
      if (first === undefined || id < first) first = id
    return first
  }
  @lazy get issue() {
    return this.view.readIssue(this.id)
  }
  @lazy get menuIssue() {
    return this.view.readMenuIssue(this.id)
  }
  @lazy get catalog() {
    return this.view.readCatalogIssue(this.id)
  }
  /** A visible leaf counts as a unit of progress: it is live, or it hands off
   * nothing (no local tip, no spin-off waiting on it). POD-7178: one cached
   * answer per issue, so the deck's progress folds answers, not tip walks. */
  @lazy get progressUnit(): boolean {
    const facts = this.view.facts(this.id)
    return (
      facts.visible &&
      (facts.live || (this.view.tipIds(this.id, true).length === 0 && !this.spinOffDependent))
    )
  }
  /** A spin-off (`discovered-from`) waits on this issue: the rules row's
   * dependents, read without building that row (POD-7178). */
  @lazy get spinOffDependent(): boolean {
    const raw = this.view.catalogIssue(this.id)
    if (!raw) return false
    const sources = this.view.incoming(this.id, 'pageDependents')
    let pending = raw === LOADING || sources === LOADING,
      found = false
    for (const sourceId of sources === LOADING ? [] : sources) {
      const source = this.view.catalogIssue(sourceId)
      if (source === LOADING) pending = true
      else if (source?.deps?.some((dep) => dep.id === this.id && dep.type === 'discovered-from'))
        found = true
    }
    if (pending) throw LOADING
    return found
  }
  @lazy({ equals: compareStructural }) get reference() {
    return this.view.readReference(this.id)
  }
  @lazy get rules() {
    return this.view.readRulesIssue(this.id)
  }
  @lazy get localTips() {
    return this.view.readTips(this.id, true)
  }
  @lazy get liveTips() {
    return this.view.readTips(this.id, false)
  }
  @lazy get attached() {
    return this.view.readAttached(this.id)
  }
  @lazy get present() {
    return this.view.readPresent(this.id)
  }
  @lazy get history() {
    return this.view.readHistory(this.id)
  }
  @lazy get historyRosterCount() {
    return this.view.readHistoryRosterCount(this.id)
  }
  @lazy get menuHandoff(): MissionMenuHandoff | typeof LOADING {
    // Every handoff subject, archived ones included: through the
    // holding read of the issue's sessions, LOADING until the device holds
    // them all (POD-7580). One open menu, one issue's history.
    const senders = this.entity.handoffSessions.members
    if (senders === LOADING) return LOADING
    if (senders.length === 0) return { blocker: 'no-agent-session' }
    if (senders.length > 1) return { blocker: 'multiple-sessions' }
    const session = this.view.menuSession(senders[0]!.id)
    return session === LOADING ? LOADING : session ? { session } : { blocker: 'no-agent-session' }
  }
}
const underway = (stage: string) => stage === 'planning' || stage === 'in_progress'
const leftMission = (issue: IssueNavigationModel) =>
  !['proposed', 'backlog'].includes(issue.stage) &&
  Boolean(issue.deps.find((dep) => dep.type === 'discovered-from'))
const originId = (issue: IssueNavigationModel) =>
  issue.deps.find((dep) => dep.type === 'discovered-from')?.id ?? null

/** One read service on the existing principal's pool. There is no source,
 * replica, runtime, outbox or independently maintained relation index here. */
export class MissionViewReader {
  private card = companion((issue: IssueModel) => new MissionIssueReader(issue, this))
  private fullDeck = companion((issue: IssueModel) => new MissionDeckModel(issue, this, 'full'))
  private workingDeck = companion(
    (issue: IssueModel) => new MissionDeckModel(issue, this, 'working'),
  )
  private askingDeck = companion(
    (issue: IssueModel) => new MissionDeckModel(issue, this, 'needs-you'),
  )
  readonly stats: {
    issueReads: number
    sessionReads: number
    attachmentEdges: number
    onRollup?: (id: string) => void
  } = { issueReads: 0, sessionReads: 0, attachmentEdges: 0 }
  facts(id: string): MissionIssue {
    return this.pool.issueObject(id) as MissionIssue
  }
  deck(id: string, mode: FlightDeckMode = 'full') {
    const issue = this.facts(id)
    return mode === 'full'
      ? this.fullDeck(issue)
      : mode === 'working'
        ? this.workingDeck(issue)
        : this.askingDeck(issue)
  }
  node(id: string) {
    return this.card(this.facts(id))
  }
  constructor(readonly pool: MobxPool) {}
  issue(id: string): Loaded<IssueNavigationModel> {
    return this.node(id).issue
  }
  /** An open menu shows authored issue fields, unread and cascade counts;
   * it does not show the history roster or its phase summary. */
  menuIssue(id: string): Loaded<IssueNavigationModel> {
    return this.node(id).menuIssue
  }
  readMenuIssue(id: string): Loaded<IssueNavigationModel> {
    const row = this.menuCatalogIssue(id)
    if (!row || row === LOADING) return row
    // Over all history from the stubs: LOADING until they answer (POD-7088).
    const children = this.pool.queries.issueChildCounts(id)
    if (children === LOADING) return LOADING
    // Keep the same completeness boundary without loading each historical
    // member's model merely to count it. The relation maintains the raw total.
    if (menuSessionsHolding && menuSessionsHolding(this.pool.collections, id) !== 'held')
      return LOADING
    const readAt = this.pool.readCursor(id) ?? null,
      readTime = Date.parse(readAt ?? '')
    return menuIssueOverlay(
      row,
      {
        readAt,
        pinned: this.facts(id).pinned,
        unread:
          !row.deletedAt &&
          (!Number.isFinite(readTime) ||
            Date.parse(row.updatedAt) > readTime ||
            (this.pool.visibleInputs.seatSummary?.(id).activity ?? 0) > readTime),
        ...children,
        sessionSummary: { total: this.facts(id).memberCount, byPhase: {} },
      },
      MENU_OMISSIONS,
    ) as IssueNavigationModel
  }
  /** Count the declared capability set, and load a sender only when it is
   * the unique handoff subject. MobX retains this answer only while observed. */
  menuHandoff(id: string) {
    return this.node(id).menuHandoff
  }
  /** Menu metadata is already declared in the cold summary. Reading it does
   * not promote a closed issue and initialize its full display roster. */
  menuCatalogIssue(id: string): Loaded<IssueNavigationModel> {
    const row = omitGone(this.pool.row('issue', id)) as Loaded<IssueNavigationModel>
    if (!row || row === LOADING) return row
    const repoId = this.pool.graph.one('issue', id, 'repo')
    const repo = repoId
      ? (omitGone(this.pool.row('repo', repoId)) as { prefix?: string } | undefined)
      : undefined
    return issueRefOverlay(row, {
      prefix: repo?.prefix,
      displayRef: joinedIssueRef({ seq: row.seq, prefix: repo?.prefix }),
    }) as IssueNavigationModel
  }
  /** Shared raw-member facts: read cursors and machine display changes do not
   * rebuild the archived contribution or the ordered membership IDs. */
  issueMembers(id: string): IssueMemberFacts | typeof LOADING {
    return this.readIssueMembers(id)
  }
  /** Menu catalogs use authored labels and references, not other tasks' crew. */
  catalogIssue(id: string): Loaded<IssueNavigationModel> {
    return this.node(id).catalog
  }
  /**
   * Another issue as a row names it (a dependency, a related issue, the task
   * a proposal came from): its reference and whether it is finished. Stub
   * fields only (POD-7168, design "Lookup"): the device holds every issue's
   * stub, so a target outside the mission is never loaded whole for a
   * reference. Before the stubs are on the device it loads like any lookup.
   */
  reference(id: string): Loaded<IssueReference> {
    return this.node(id).reference
  }
  readReference(id: string): Loaded<IssueReference> {
    const stub = omitGone(this.pool.stub(id))
    if (!stub || stub === LOADING) return stub
    const repo = stub.repoId
      ? (omitGone(this.pool.row('repo', stub.repoId)) as { prefix?: string } | undefined)
      : undefined
    return {
      id,
      displayRef: joinedIssueRef({ seq: stub.seq ?? 0, prefix: repo?.prefix }),
      finished: isFinished(stub),
    }
  }
  readCatalogIssue(id: string): Loaded<IssueNavigationModel> {
    const raw = omitGone(this.pool.row('issue', id))
    if (!raw || raw === LOADING) return raw
    const row = raw as IssueNavigationModel
    const repoId = this.pool.graph.one('issue', id, 'repo')
    const repo = repoId
      ? (omitGone(this.pool.row('repo', repoId)) as { prefix?: string } | undefined)
      : undefined
    return issueRefOverlay(row, {
      prefix: repo?.prefix,
      displayRef: joinedIssueRef({ seq: row.seq, prefix: repo?.prefix }),
    }) as IssueNavigationModel
  }
  /** Every explicit mission sender, archived history included, in session
   * order. Explicit whole-roster readers ask for it; mission derivations
   * compose {@link present} and {@link history} so a seated heartbeat never
   * re-reads history. */
  attached(id: string): readonly SessionView[] | typeof LOADING {
    return this.node(id).attached
  }
  /** Non-archived mission senders, in session order. */
  present(id: string): readonly SessionView[] | typeof LOADING {
    return this.node(id).present
  }
  /** What derivations need from the archived mission senders. */
  history(id: string): MissionHistory | typeof LOADING {
    // Most issues have no archived sender: answer without building a cache.
    return this.hasHistory('sessions', id) === false ? NO_HISTORY : this.node(id).history
  }
  /** A closed archive observes only roster eligibility, without allocating
   * the activity, prompt and handoff winner questions for every hidden seat. */
  historyRosterCount(id: string): number | typeof LOADING {
    return this.hasHistory('sessions', id) === false ? 0 : this.node(id).historyRosterCount
  }
  /** Whether the relation holds archived or unsettled senders (LOADING while seats load). */
  private hasHistory(relation: SeatRelation, id: string): boolean | typeof LOADING {
    const ids = this.seatIds(relation, id, true)
    return ids === LOADING ? LOADING : ids.length > 0
  }
  /** The archived list under a mission root's drawn rows, in row order. */
  archive(rootId: string, mode: FlightDeckMode): SessionView[] | typeof LOADING {
    if (!this.archiveHeld(rootId)) return LOADING
    return deriveMissionArchive(this, this.deck(rootId, mode).rowIds(mode))
  }
  /** An archived session's facts: its shared seat when the whole row is in
   * hand (one cached value per session, shared with navigation and the
   * partitions), else its row, which this read loads. */
  private sessionFacts(sessionId: string): SessionFacts | typeof LOADING | undefined {
    const session = this.pool.sessionObject(sessionId)
    return settled(() => (session.exists ? session : undefined))
  }
  private idOrder = (a: string, b: string): number => {
    const left = this.pool.graph.orderKey('session', a),
      right = this.pool.graph.orderKey('session', b)
    return (left < right ? -1 : left > right ? 1 : 0) || (a < b ? -1 : a > b ? 1 : 0)
  }
  /** Facts of the given sessions in session order; LOADING while any row loads. */
  private factsOfIds(ids: readonly string[]): SessionFacts[] | typeof LOADING {
    const found: SessionFacts[] = []
    let pending = false
    for (const sessionId of ids) {
      const facts = this.sessionFacts(sessionId)
      if (facts === LOADING) pending = true
      else if (facts) found.push(facts)
    }
    return pending ? LOADING : found.sort((a, b) => this.idOrder(a.sessionId, b.sessionId))
  }
  sessionOrder = (a: Pick<SessionView, 'sessionId'>, b: Pick<SessionView, 'sessionId'>): number =>
    this.idOrder(a.sessionId, b.sessionId)
  rawSession(id: string): Loaded<SessionModel & SessionView> {
    const model = this.pool.sessionObject(id)
    return settled(() => (model.exists ? (model as SessionModel & SessionView) : undefined))
  }
  session(id: string): Loaded<SessionView> {
    this.stats.sessionReads++
    const row = this.rawSession(id)
    return row as Loaded<SessionView>
  }
  /** Menu labels and guards use the addressed session's own fields. The
   * machine/login/reference joins belong to its drawn row, not this menu. */
  menuSession(id: string): Loaded<SessionView> {
    // Menus borrow a row projection so omissions and serialization keep their
    // wire shape; session facts everywhere else come from the shared model.
    const row = omitGone(this.pool.row('session', id)) as Loaded<SessionView>
    return !row || row === LOADING
      ? row
      : menuSessionOverlay(row, MENU_SESSION_OVERRIDES, MENU_SESSION_OMISSIONS)
  }
  private seatIds(
    relation: SeatRelation,
    id: string,
    archived: boolean,
  ): readonly string[] | typeof LOADING {
    return this.pool.sessionSeatIds(relation, id, archived)
  }
  private seatRows(
    relation: SeatRelation,
    id: string,
    archived: boolean,
  ): SessionView[] | typeof LOADING {
    const ids = this.seatIds(relation, id, archived)
    if (ids === LOADING) return LOADING
    const found: SessionView[] = []
    let pending = false
    for (const sessionId of ids) {
      this.stats.attachmentEdges++
      const session = this.pool.sessionObject(sessionId)
      const foundSession = settled(() => session.exists && session.archived === archived)
      if (foundSession === LOADING) pending = true
      else if (foundSession) found.push(session as SessionView)
    }
    return pending ? LOADING : found
  }
  /**
   * The issue's seats that are not archived, in session order. The deck's
   * tree brings every one a roster draws (`DECK_SESSION_WHERE`, which is
   * `onRoster`) and the policy every live or asking one, so this reads them
   * as they are in memory (`ready`) without holding the issue's archived
   * history (POD-7580).
   */
  readPresent(id: string): readonly SessionView[] | typeof LOADING {
    const found: SessionView[] = []
    let pending = false
    for (const { id: sessionId } of this.facts(id).sessions.unarchived.ready) {
      const session = this.pool.sessionObject(sessionId)
      const seated = settled(() => session.exists && !session.archived)
      if (seated === LOADING) pending = true
      else if (seated) found.push(session as SessionView)
    }
    return pending ? LOADING : found.sort(this.sessionOrder)
  }
  readHistory(id: string): MissionHistory | typeof LOADING {
    const ids = this.seatIds('sessions', id, true)
    if (ids === LOADING) return LOADING
    const all = this.factsOfIds(ids)
    if (all === LOADING) return LOADING
    const facts: SessionFacts[] = []
    let pending = false
    for (const session of all) {
      // A declared display summary can satisfy exists while these history
      // fields still throw LOADING. Settle at the reader boundary and visit
      // every archived sender so their payloads share one load window.
      const archived = settled(() => {
        if (!session.archived) return false
        void session.rosterEligible
        void session.activityAt
        void session.moved
        return true
      })
      if (archived === LOADING) pending = true
      else if (archived) facts.push(session)
    }
    if (pending) return LOADING
    let newest: SessionFacts | undefined
    for (const session of facts)
      if (!newest || session.activityAt > newest.activityAt) newest = session
    return {
      count: facts.length,
      roster: facts.filter((session) => session.rosterEligible).length,
      newest: newest?.sessionId,
      moved: facts.find((session) => session.moved)?.sessionId,
    }
  }
  readHistoryRosterCount(id: string): number | typeof LOADING {
    const ids = this.seatIds('sessions', id, true)
    if (ids === LOADING) return LOADING
    let count = 0,
      pending = false
    for (const sessionId of ids) {
      const roster = settled(() => this.pool.sessionObject(sessionId).rosterEligible)
      if (roster === LOADING) pending = true
      else if (roster) count++
    }
    return pending ? LOADING : count
  }
  readAttached(id: string): readonly SessionView[] | typeof LOADING {
    const present = this.present(id),
      archived = this.seatRows('sessions', id, true)
    if (present === LOADING || archived === LOADING) return LOADING
    return [...present, ...archived].sort(this.sessionOrder)
  }
  readIssueMembers(id: string): IssueMemberFacts | typeof LOADING {
    const issue = this.facts(id)
    return settled(() => ({
      ids: issue.memberSessionIds,
      latest: issue.memberLatestActivity,
      summary: issue.memberSummary,
    }))
  }
  /** First session in session order among the present and archived candidates. */
  earlier(
    present: SessionView | undefined,
    archived: SessionView | undefined,
  ): SessionView | undefined {
    return !present
      ? archived
      : !archived
        ? present
        : this.sessionOrder(present, archived) <= 0
          ? present
          : archived
  }
  /** `newestSession` over the whole roster: the latest activity, earlier session order on a tie. */
  newest(id: string): SessionView | undefined {
    const present = this.present(id),
      history = this.history(id)
    if (present === LOADING || history === LOADING) throw LOADING
    const left = newestSession(present),
      right = this.resolve(history.newest)
    if (!left || !right) return this.earlier(left, right)
    const leftAt = sessionActivityAt(left),
      rightAt = sessionActivityAt(right)
    if (leftAt === rightAt) return this.earlier(left, right)
    return leftAt > rightAt ? left : right
  }
  /** The first session, present or archived, that moved to another issue. */
  moved(id: string): SessionView | undefined {
    const present = this.present(id),
      history = this.history(id)
    if (present === LOADING || history === LOADING) throw LOADING
    return this.earlier(
      present.find((session) => session.handoffTarget),
      this.resolve(history.moved),
    )
  }
  /** One session's row by id, for an aggregate's chosen member. */
  resolve(sessionId: string | undefined): SessionView | undefined {
    if (sessionId === undefined) return undefined
    const session = this.session(sessionId)
    if (session === LOADING) throw LOADING
    return session
  }
  readIssue(id: string): Loaded<IssueNavigationModel> {
    this.stats.issueReads++
    const raw = omitGone(this.pool.row('issue', id))
    if (raw === LOADING || !raw) return raw
    const row = raw as IssueNavigationModel
    // The present seats only: nothing below reads the archived ones, which
    // are held only while the archive is open (POD-7580).
    if (this.present(id) === LOADING) return LOADING
    // Replica-derived member IDs exclude shells, but include archived
    // attachments. The drawn roster applies its seat rules.
    // Archived members contribute through their own cached facts.
    // Without archived members a heartbeat walks only seated ones.
    const members = this.issueMembers(id)
    let pending = members === LOADING
    // The sub-issues through the relation that holds their tree, as the
    // deck's rows draw them: complete once the tree is (POD-7580). A tip
    // outside every held tree (a spin-off) lists the ones in memory and
    // asks for no tree of its own.
    const tree = this.facts(id).treeChildren,
      held = this.treeCovers(id) ? tree.members : LOADING
    const childIds = (held === LOADING ? tree.ready : held).map((child) => child.id)
    const children = this.pool.queries.issueChildCounts(id)
    if (children === LOADING) pending = true
    // One declared inverse yields source IDs. Reading each source's declared
    // edge list preserves custom types, duplicate edges and per-source order.
    const dependents: IssueNavigationModel['dependents'] = []
    const sources = this.incoming(id, 'pageDependents')
    if (sources === LOADING) pending = true
    for (const sourceId of sources === LOADING ? [] : sources) {
      const source = omitGone(this.pool.row('issue', sourceId)) as Loaded<IssueNavigationModel>
      if (source === LOADING) pending = true
      else if (source)
        for (const dep of source.deps ?? []) {
          if (dep.id === id) dependents.push({ id: asIssueId(sourceId), type: dep.type })
        }
    }
    if (pending || members === LOADING) return LOADING
    const repoId = this.pool.graph.one('issue', id, 'repo')
    const repo = repoId
      ? (omitGone(this.pool.row('repo', repoId)) as { prefix?: string } | undefined)
      : undefined
    const readAt = this.pool.readCursor(id) ?? null
    let unread =
      !readAt ||
      !Number.isFinite(Date.parse(readAt)) ||
      Date.parse(row.updatedAt) > Date.parse(readAt)
    unread ||= members.latest > Date.parse(readAt ?? '')
    const deferAt = row.deferUntil ? Date.parse(row.deferUntil) : NaN
    const deferred = Number.isFinite(deferAt) && !this.pool.clock.reached(deferAt)
    return issueNavigationOverlay(row, {
      worktreePath: row.worktreePath ?? null,
      branch: row.branch ?? null,
      prefix: repo?.prefix,
      displayRef: joinedIssueRef({ seq: row.seq, prefix: repo?.prefix }),
      readAt,
      memberSessionIds: members.ids,
      childIds: [...childIds].sort().map(asIssueId),
      // Over all history from the stubs; the child ids are the device's.
      childCount: children === LOADING ? 0 : children.childCount,
      childDoneCount: children === LOADING ? 0 : children.childDoneCount,
      deferred,
      ready: !row.blocked && !deferred && !this.facts(id).finished,
      dependents,
      unread: row.deletedAt ? false : unread,
      sessionSummary: members.summary,
    }) as IssueNavigationModel
  }
  roster(id: string, archived = false): readonly SessionView[] | typeof LOADING {
    const seats = archived ? this.seatRows('sessions', id, true) : this.present(id)
    if (seats === LOADING) return LOADING
    return (archived ? [...seats].sort(this.sessionOrder) : seats).filter((session) => {
      const model = this.pool.sessionObject(session.sessionId)
      return archived ? model.archived && model.rosterEligible : model.onRoster
    })
  }
  rootFor(selectedId: string | null): Loaded<string> {
    const root = missions(this.pool).rootFor(selectedId)
    if (root !== LOADING || !selectedId) return root
    // The shared root reader supplies the answer. Request its cold ancestry
    // together so a long retained parent chain does not load one row per frame.
    const seen = new Set<string>()
    let id: string | null = selectedId
    while (id && !seen.has(id)) {
      seen.add(id)
      const currentId = id
      const facts = omitGone(this.pool.row('issue', id)) as Loaded<{
        archived?: boolean
        deletedAt?: string
      }>
      const visible = settled(() => this.facts(currentId).visible)
      if (facts === undefined || visible === false) break
      void omitGone(this.pool.row('issue', id))
      id = this.pool.graph.one('issue', id, 'parent')
    }
    return LOADING
  }
  selectedRoot(selectedId: string | null): Loaded<IssueNavigationModel> {
    const rootId = this.rootFor(selectedId)
    if (rootId === LOADING || !rootId) return rootId === LOADING ? LOADING : undefined
    return this.rootValue(rootId)
  }
  private rootValue(rootId: string): Loaded<IssueNavigationModel> {
    const root = this.issue(rootId)
    if (root === LOADING || !root || !this.facts(rootId).visible)
      return root === LOADING ? LOADING : undefined
    if (root.isDraftVessel && !root.worktreePath) {
      const sessions = this.present(rootId)
      if (sessions === LOADING) return LOADING
      if (sessions.length === 0) return undefined
    }
    return root
  }
  title(issue: IssueNavigationModel): string | typeof LOADING {
    if (!issue.isDraftVessel || !['', DRAFT_ISSUE_TITLE].includes(issue.title.trim()))
      return issue.title
    const crew = this.roster(issue.id)
    if (crew === LOADING) return LOADING
    return (
      crew[0]?.name?.trim() ||
      (crew[0] ? `New ${panelLabel(crew[0].agentKind)} session` : 'New agent')
    )
  }
  /**
   * Whether the device holds the archived sessions of every issue in the
   * tree under `rootId`: one instance for the whole deck
   * (`issueProjection.treeArchive`, which comes with each issue's archived
   * roster seats), held while observed, never one per row (POD-7580). The
   * deck reads it only while its archive is open, so a closed deck never
   * downloads history. A provenance member outside the tree is not in it.
   */
  archiveHeld(rootId: string): boolean {
    return this.pool.collections.held(treeArchiveOf(rootId))
  }
  /** POD-7580 — the server refused the archive's instance (POD-7595): read only while it is open. */
  archiveUnavailable(rootId: string): boolean {
    return this.pool.collections.holding(treeArchiveOf(rootId)) === 'refused'
  }
  /** Every drawn row's archived roster, counted: read only while the archive is open. */
  readArchiveCount(deck: MissionDeckModel): number | typeof LOADING {
    return settled(() => {
      if (!this.archiveHeld(deck.id)) return LOADING
      let count = 0,
        pending = false
      for (const id of requireLoaded(deck.rowIds())) {
        const roster = this.historyRosterCount(id)
        if (roster === LOADING) pending = true
        else count += roster
      }
      return pending ? LOADING : count
    })
  }
  departures(deck: MissionDeckModel): MissionDeparture[] {
    const members = requireLoaded(deck.members),
      found: MissionDeparture[] = [],
      seen = new Set<string>()
    let pending = false
    for (const id of [...members].sort()) {
      if (!this.facts(id).visible) continue
      const spinOffs = this.incoming(id, 'spinOffs')
      if (spinOffs === LOADING) {
        pending = true
        continue
      }
      if (spinOffs.length === 0) continue
      const result = settled(() => {
        const empty = !requireLoaded(this.roster(id)).some(
          (session) => this.pool.sessionObject(session.sessionId).open,
        )
        for (const tip of this.tips(id)) {
          if (members.has(tip.id) || seen.has(tip.id) || (!empty && this.facts(tip.id).finished))
            continue
          const value = settled(() => {
            const issue = requireLoaded(this.issue(tip.id))!
            const crew = requireLoaded(this.roster(tip.id))
            return { issue, originId: id, state: this.presentation(issue, crew).state }
          })
          if (value === LOADING) pending = true
          else {
            seen.add(tip.id)
            found.push(value)
          }
        }
      })
      if (result === LOADING) pending = true
    }
    if (pending) throw LOADING
    return found.sort((a, b) => a.issue.seq - b.issue.seq)
  }
  private presentStrict(id: string) {
    return requireLoaded(this.present(id))
  }
  private rosterStrict(id: string, archived = false) {
    return [...requireLoaded(this.roster(id, archived))]
  }
  rulesIssue(id: string): IssueNavigationModel | undefined {
    return this.node(id).rules
  }
  readRulesIssue(id: string): IssueNavigationModel | undefined {
    const raw = this.catalogIssue(id)
    if (!raw) return undefined
    const sources = this.incoming(id, 'pageDependents')
    let pending = raw === LOADING || sources === LOADING
    const dependents: IssueNavigationModel['dependents'] = []
    for (const sourceId of sources === LOADING ? [] : sources) {
      const source = this.catalogIssue(sourceId)
      if (source === LOADING) pending = true
      else if (source)
        for (const dep of source.deps ?? [])
          if (dep.id === id) dependents.push({ id: asIssueId(sourceId), type: dep.type })
    }
    if (pending || raw === LOADING) throw LOADING
    return issueNavigationOverlay(raw, { dependents }) as IssueNavigationModel
  }
  hasSpinOffDependent(id: string) {
    return this.node(id).spinOffDependent
  }
  tipIds(id: string, local = false) {
    return this.tips(id, local).map((issue) => issue.id as string)
  }
  deckState(
    issue: IssueNavigationModel,
    sessions: readonly SessionView[],
    children: readonly TaskWords[] = [],
  ): DeckIssueState {
    return deckIssueState(issue, sessions, {
      children,
      unmetDependency: this.waiting(issue).length > 0,
      coordinated: this.coordinated(issue),
      pendingInteractions: (id) => this.pool.sessionObject(id).openInteractions.count,
    })
  }
  /** POD-2171: the issue's coordinator seat is held by a live session, which may sit on an ancestor. */
  coordinated(issue: Pick<IssueNavigationModel, 'coordinatorSessionId'>): boolean {
    const id = issue.coordinatorSessionId
    if (!id) return false
    const session = this.session(id)
    return session !== LOADING && coordinatorLive(session)
  }
  presentation(
    issue: IssueNavigationModel,
    sessions: readonly SessionView[],
    state = this.deckState(issue, sessions),
  ): MissionRowPresentation {
    return { state, note: this.note(issue, true), presence: this.presence(issue, sessions, true) }
  }
  live(id: string) {
    return this.facts(id).live
  }
  lastActive(issue: IssueNavigationModel, local: boolean) {
    return local
      ? issue.updatedAt
      : this.presentStrict(issue.id).reduce(
          (latest, session) =>
            !session.archived && sessionActivityAt(session) > latest
              ? sessionActivityAt(session)
              : latest,
          issue.updatedAt,
        )
  }
  preferred(
    candidates: readonly IssueNavigationModel[],
    local = false,
  ): IssueNavigationModel | undefined {
    const staffed = local ? [] : candidates.filter((issue) => this.facts(issue.id).live)
    const unfinished = candidates.filter((issue) => !this.facts(issue.id).finished)
    return [...(staffed.length ? staffed : unfinished.length ? unfinished : candidates)].sort(
      (a, b) => this.lastActive(b, local).localeCompare(this.lastActive(a, local)),
    )[0]
  }
  /**
   * The issues whose dependency edges name `id`, sorted: every one
   * (`pageDependents`) or the spin-offs discovered from it (`spinOffs`).
   * For an issue a tree covers (the deck's rows), through the relation's
   * holding read, which reads the tree: the deck's tree comes with the edges
   * into each of its issues and their source issues, so it is LOADING until
   * the tree is here (POD-7580). For an issue no tree covers (a spin-off
   * outside the deck's tree, an issue page's issue), what the device holds
   * now: this reader holds nothing per issue, so a deck asks the same
   * instances whatever the number of its spin-offs. A screen that shows one
   * such issue holds its edges itself (`IssuePageRow`).
   */
  incoming(id: string, relation: 'spinOffs' | 'pageDependents'): string[] | typeof LOADING {
    const edges = this.facts(id)[relation]
    if (!this.treeCovers(id)) return edges.ready.map((source) => source.id).sort()
    const sources = edges.members
    return sources === LOADING ? LOADING : sources.map((source) => source.id).sort()
  }
  /**
   * Whether a tree on the issue's parent chain is held complete, or on its
   * way for an open view (`collections.treeBrings`): then the tree answers
   * the issue's relations, and a read through it asks nothing per issue.
   */
  treeCovers(id: string): boolean {
    return this.pool.collections.treeBrings(id) !== undefined
  }
  tips(origin: string, local = false): IssueNavigationModel[] {
    if (requireLoaded(this.incoming(origin, 'spinOffs')).length === 0) return []
    return local ? this.node(origin).localTips : this.node(origin).liveTips
  }
  readTips(origin: string, local: boolean): IssueNavigationModel[] {
    const seen = new Set<string>(),
      descendants: IssueNavigationModel[] = []
    let pending = false
    const stack = [origin]
    while (stack.length) {
      const parentId = stack.pop()!
      const children = this.incoming(parentId, 'spinOffs')
      if (children === LOADING) {
        pending = true
        continue
      }
      for (const id of children) {
        if (seen.has(id)) continue
        seen.add(id)
        // The relation preserves the legacy first discovered-from edge.
        // Parenting is an ID question; it need not wait for rich issue rows.
        const from = this.originOf(id)
        if (from === LOADING) {
          pending = true
          continue
        }
        if (from !== parentId) continue
        const visible = settled(() => this.facts(id).visible)
        if (visible === false) continue
        // Metadata, dependent-source fields and staffing are independent
        // inputs for this same candidate. Request them in the same window.
        const issue = settled(() => this.rulesIssue(id))
        const live = local ? false : settled(() => this.live(id))
        if (visible === LOADING || issue === LOADING || live === LOADING) {
          pending = true
          stack.push(id)
          continue
        }
        if (!issue) continue
        descendants.push(issue)
        stack.push(id)
      }
    }
    if (!local)
      for (const issue of descendants)
        if (settled(() => this.facts(issue.id).live) === LOADING) pending = true
    if (pending) throw LOADING
    const branches = new Map<string, IssueNavigationModel[]>()
    for (const issue of descendants) {
      if (!leftMission(issue) && (local || !this.facts(issue.id).live)) continue
      let branchId: string = issue.id,
        parentId = requireLoaded(this.originOf(issue.id))
      const path = new Set<string>([issue.id])
      while (parentId && parentId !== origin) {
        if (path.has(parentId)) {
          parentId = null
          break
        }
        path.add(parentId)
        branchId = parentId
        parentId = requireLoaded(this.originOf(parentId))
      }
      if (parentId !== origin) continue
      const candidates = branches.get(branchId) ?? []
      candidates.push(issue)
      branches.set(branchId, candidates)
    }
    return [...branches.values()].flatMap((candidates) => {
      const tip = this.preferred(candidates, local)
      return tip ? [tip] : []
    })
  }
  /**
   * The issue a spin-off was discovered from (`discoveredFrom`, its first
   * discovered-from edge), through the model's lookup: LOADING while an
   * absent origin loads, never null for an origin that is not in memory
   * (POD-7580). Null when it names none, or names one that is gone.
   */
  originOf(id: string): string | null | typeof LOADING {
    const origin = this.facts(id).discoveredFrom
    return origin === LOADING ? LOADING : (origin?.id ?? null)
  }
  continuation(issue: IssueNavigationModel, local = false): IssueContinuation | null {
    // The successor is named by the stored field; the catalog read below looks
    // it up and loads it when absent (POD-7579). A raw relation read answered
    // only a successor in memory, and fell back to this same id.
    const targetId = issue.supersededBy || issue.duplicateOf
    if (targetId) {
      const target = requireLoaded(this.catalogIssue(targetId)),
        ref = target ? issueDisplayRef(target) : 'another task'
      return issue.supersededBy
        ? {
            kind: 'superseded',
            ...(target ? { target } : {}),
            short: ref,
            full: `Work continued in ${ref}`,
            line: `continued · ${ref}`,
          }
        : {
            kind: 'duplicate',
            ...(target ? { target } : {}),
            short: ref,
            full: `The same work is tracked in ${ref}`,
            line: `duplicate · ${ref}`,
          }
    }
    if (
      (local ? this.rosterStrict(issue.id) : this.presentStrict(issue.id)).some(
        (session) => this.pool.sessionObject(session.sessionId).open,
      )
    )
      return null
    const tip = this.preferred(this.tips(issue.id, local), local)
    if (!tip) return null
    const ref = issueDisplayRef(tip)
    return {
      kind: 'spinoff',
      target: tip,
      short: ref,
      full: `Work continued in ${ref}`,
      line: `continued · ${ref}`,
    }
  }
  waiting(issue: IssueNavigationModel): string[] {
    const targets = requireLoaded(
      settledAll(
        issue.deps.filter((dep) => dep.type === 'blocked-by'),
        (dep) => this.reference(dep.id),
      ),
    )
    return targets.flatMap((target) => (target && !target.finished ? [target.displayRef] : []))
  }
  blockLabel(issue: IssueNavigationModel) {
    const refs = this.waiting(issue)
    return refs.length === 1
      ? `Blocked by ${refs[0]}`
      : refs.length > 1
        ? `Blocked by ${refs.length} tasks`
        : (issue.blockedByNotes?.map((line) => line.trim()).find(Boolean) ??
          'Waiting on dependency')
  }
  waitingLabel(issue: IssueNavigationModel) {
    const refs = this.waiting(issue)
    return refs.length === 1
      ? `Waiting for ${refs[0]} to complete`
      : refs.length
        ? `Waiting for ${refs.length} tasks to complete`
        : null
  }
  note(issue: IssueNavigationModel, local = false): IssueNote | null {
    const continuation = this.continuation(issue, local)
    if (continuation)
      return {
        kind: 'continued',
        label: 'continued in',
        short: continuation.short,
        full: continuation.full,
      }
    const refs = this.waiting(issue),
      short = refs.length === 1 ? refs[0]! : `${refs.length} tasks`
    if (issue.blocked) {
      const full = this.blockLabel(issue)
      return {
        kind: 'blocked',
        label: refs.length ? 'blocked by' : null,
        short: refs.length ? short : full,
        full,
      }
    }
    if (refs.length)
      return { kind: 'waiting', label: 'waiting for', short, full: this.waitingLabel(issue)! }
    if (issue.stage === 'proposed') {
      const spin = originId(issue),
        sourceId = spin ?? issue.parentId
      if (sourceId) {
        const source = requireLoaded(this.reference(sourceId)),
          ref = source ? source.displayRef : null
        return spin
          ? {
              kind: 'shape-own',
              label: 'starts',
              short: 'on its own',
              full: ref
                ? `Starts on its own — ${ref} can close without it`
                : 'Starts on its own — the task that found it can close without it',
            }
          : {
              kind: 'shape-mission',
              label: 'starts',
              short: 'in this mission',
              full: ref
                ? `Part of ${ref} — that task is not done until this is`
                : 'Part of the task that found it — that task is not done until this is',
            }
      }
    }
    const verbs: Record<string, string> = {
      'discovered-from': 'Discovered from',
      related: 'Related to',
      tracks: 'Tracks',
      supersedes: 'Supersedes',
      'caused-by': 'Caused by',
      validates: 'Validates',
    }
    // Every relation's target is read before answering, so a pending one
    // never keeps the next out of the same load window.
    const relations = issue.deps.filter(
      (dep) => dep.type !== 'blocked-by' && dep.type !== 'parent-child',
    )
    const targets = requireLoaded(settledAll(relations, (dep) => this.reference(dep.id)))
    const at = targets.findIndex((target) => target !== undefined)
    if (at < 0) return null
    const dep = relations[at]!,
      label = verbs[dep.type] ?? dep.type,
      ref = targets[at]!.displayRef
    return { kind: 'relation', label, short: ref, full: `${label} ${ref}` }
  }
  /** `sessions` is a drawn roster; `roster` names the issue whose whole
   * roster (archived included) answers which session moved. */
  presence(
    issue: IssueNavigationModel,
    sessions: readonly SessionView[],
    local = false,
    roster?: string,
  ): PresenceNote | null {
    if (sessions.some((session) => this.pool.sessionObject(session.sessionId).open)) return null
    const moved =
      roster === undefined ? sessions.find((session) => session.handoffTarget) : this.moved(roster)
    if (moved)
      return { kind: 'moved', text: `Session moved to ${moved.handoffTarget}`, attention: false }
    // A continuation still loading is no continuation yet: the lines below
    // are known without it (offline too), and it wins once it is here.
    const continuation = settled(() => this.continuation(issue, local))
    if (continuation !== LOADING && continuation)
      return { kind: 'moved', text: continuation.full, attention: false }
    if (issue.blocked) return { kind: 'blocked', text: this.blockLabel(issue), attention: false }
    const waiting = this.waitingLabel(issue)
    if (waiting) return { kind: 'waiting', text: waiting, attention: false }
    if (this.facts(issue.id).finished)
      return {
        kind: 'done',
        text: issueAbandoned(issue) ? 'Cancelled · session retired' : 'Completed · session retired',
        attention: false,
      }
    // An issue another session moved to review never had an agent of its own to stop (POD-2313).
    if (issue.stage === 'review')
      return {
        kind: 'review',
        text: sessions.length
          ? 'Waiting for your review · agent stopped'
          : 'Waiting for your review · no agent on it',
        attention: false,
      }
    if (issue.stage === 'planning' || issue.stage === 'backlog')
      return { kind: 'ready', text: 'Ready to start', attention: false }
    if (issue.stage === 'in_progress')
      return { kind: 'attention', text: 'Agent left · choose a handoff', attention: true }
    return { kind: 'ready', text: 'Proposed · not started', attention: false }
  }
  dispose = () => {
    this.card = companion((issue) => new MissionIssueReader(issue, this))
    this.fullDeck = companion((issue) => new MissionDeckModel(issue, this, 'full'))
    this.workingDeck = companion((issue) => new MissionDeckModel(issue, this, 'working'))
    this.askingDeck = companion((issue) => new MissionDeckModel(issue, this, 'needs-you'))
  }
}

export function missionView(pool: MobxPool): MissionViewReader {
  return pool.sources.view('missionView', () => new MissionViewReader(pool))
}

function deriveMissionArchive(
  view: MissionViewReader,
  rowIds: readonly string[] | typeof LOADING,
): SessionView[] | typeof LOADING {
  if (rowIds === LOADING) return LOADING
  const seen = new Set<string>(),
    archived: SessionView[] = []
  for (const id of rowIds) {
    const roster = view.roster(id, true)
    if (roster === LOADING) return LOADING
    for (const session of roster)
      if (!seen.has(session.sessionId)) {
        seen.add(session.sessionId)
        archived.push(session)
      }
  }
  return archived
}

function newestSession(sessions: readonly SessionView[]): SessionView | undefined {
  let newest: SessionView | undefined
  for (const session of sessions) {
    if (!newest || sessionActivityAt(session) > sessionActivityAt(newest)) newest = session
  }
  return newest
}

export type MissionMenuHandoff =
  | { blocker: 'no-agent-session' | 'multiple-sessions' }
  | { session: SessionView }
export interface MissionActionInputs {
  issues: IssueNavigationModel[]
  allIssues: IssueNavigationModel[]
  sessions: SessionView[]
  repos: GitRepositoryWire[]
  machines: MachineFacts[]
  session?: SessionView
  issue?: IssueNavigationModel
  handoff?: MissionMenuHandoff
}
/** Called by mounted menus. Global choices belong to the label/duplicate
 * flyout; a session menu never asks for its issue's other senders. */
export function readMissionActionInputs(
  view: MissionViewReader,
  issueIds: readonly string[],
  sessionId?: string,
  handoffEnabled = true,
  targetsOpen = false,
): MissionActionInputs | typeof LOADING {
  const selected: IssueNavigationModel[] = []
  const session = sessionId ? view.menuSession(sessionId) : undefined
  if (session === LOADING) return LOADING
  const requested = sessionId
    ? handoffEnabled && session?.issueId
      ? [session.issueId]
      : []
    : issueIds
  for (const id of requested) {
    const issue = sessionId ? view.menuCatalogIssue(id) : view.menuIssue(id)
    if (issue === LOADING) return LOADING
    if (issue) selected.push(issue)
  }
  const handoff =
    handoffEnabled && !sessionId && selected.length === 1
      ? view.menuHandoff(selected[0]!.id)
      : undefined
  if (handoff === LOADING) return LOADING
  const subject = handoffEnabled
    ? (session ?? (handoff && 'session' in handoff ? handoff.session : undefined))
    : undefined
  // Handoff needs its containing lane and the issue's drift fallback. Other
  // worktrees in the same repository are hidden and remain unread.
  const source = subject
    ? headerEntities(view.pool).repositoryScope(subject.cwd, subject.machineId)?.handoff
    : undefined
  const anchorPath =
    source && machinePathsEqual(source.worktreePath, source.repoPath) && selected[0]?.worktreePath
  const anchorScope = anchorPath
    ? headerEntities(view.pool).repositoryScope(anchorPath, subject?.machineId)?.handoff
    : undefined
  const anchor =
    anchorScope &&
    anchorPath &&
    machinePathsEqual(anchorScope.worktreePath, anchorPath) &&
    (!source || !machinePathsEqual(anchorScope.worktreePath, source.worktreePath))
      ? anchorScope
      : undefined
  // The parent menu displays only source eligibility. Clone checkouts and
  // destination capabilities belong to the opened target submenu. Address
  // peers by the resolved source identity: another machine can register the
  // same path for a different repository without replacing this worktree.
  const group =
    source && targetsOpen
      ? headerEntities(view.pool).repositoryGroupId(source.repositoryId)
      : undefined
  const repositoryIds = source
    ? group !== undefined
      ? headerEntities(view.pool).repositoryGroupRoots(group)
      : [source.repositoryId]
    : []
  const repos = repositoryIds.flatMap((id) => {
    const repo = headerView(view.pool).row('repository', id)
    if (!repo) return []
    const worktrees = [source, anchor].flatMap((tree) =>
      tree &&
      machinePathsEqual(tree.repoPath, repo.path) &&
      !machinePathsEqual(tree.worktreePath, repo.path) &&
      (subject?.machineId === undefined || repo.machineId === subject.machineId)
        ? [{ path: tree.worktreePath }]
        : [],
    )
    return [{ ...repo, worktrees }]
  })
  // The full target picker stays inside the deferred menu component. Here
  // only source eligibility decides whether any machine choices are shown.
  const needsTargets =
    subject &&
    (HANDOFF_HARNESS_KINDS as readonly string[]).includes(subject.agentKind) &&
    repos.some((repo) => repo.repoId)
  // A machine whose copy of this repository has a folder as its origin is told apart by name
  // (POD-9482): only then is another repository's record part of this menu.
  const origin = targetsOpen && needsTargets ? repos.find((repo) => repo.originUrl) : undefined
  const name = repoNameFromOrigin(origin?.originUrl)
  for (const id of name ? headerEntities(view.pool).folderOriginRepositories(name) : []) {
    const repo = repositoryIds.includes(id)
      ? undefined
      : headerView(view.pool).row('repository', id)
    if (repo) repos.push({ ...repo, worktrees: [] })
  }
  // The sender is never a target. Exclude its address before observing any
  // payload so its login/capability changes cannot wake this menu.
  const machines =
    targetsOpen && needsTargets
      ? headerView(view.pool)
          .ids('machine')
          .flatMap((id) => {
            if (id === subject?.machineId) return []
            // The machine's facts as a value (POD-6644): the menu is plain React, and
            // a target going offline must give it a new one.
            const machine = here(view.pool.model('machine', id))
            return machine && !machine.isSandbox ? [machineFacts(machine as MachineModel)] : []
          })
      : []
  return {
    issues: selected,
    allIssues: selected,
    sessions: handoff && 'session' in handoff ? [handoff.session] : [],
    repos,
    machines,
    session,
    issue: selected[0],
    handoff,
  }
}
/** Called only by a mounted Handoff target submenu. */
export function readMissionHandoffTargets(
  view: MissionViewReader,
  sessionId: string,
): Pick<MissionActionInputs, 'repos' | 'machines'> | typeof LOADING {
  const inputs = readMissionActionInputs(view, [], sessionId, true, true)
  return inputs === LOADING ? LOADING : { repos: inputs.repos, machines: inputs.machines }
}
