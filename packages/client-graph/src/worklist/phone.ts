import { boardTextMatcher } from '@podium/client-core/values'
import { companion, lazy } from '@podium/mobx-helpers'
import { action, compareShallow, compareStructural, observable, observableRef } from 'mobx'
import { ISSUE_SEARCH_PAGE, issueSearch } from '../issue-search'
import type { MobxPool } from '../pool'
import { firstResidentChildMatch } from '../resident-child-match'
import { RowWindow } from '../row-window'
import { isFinished } from '../shared/predicates'
import { compareRank } from '../shared/row-view'
import { type GroupNode, repoLabelOf, worklistGroups } from './groups'
import type { WorklistIssue } from './issue'
import type { MobileWorkRef } from './mobile'
import type { SidebarBand } from './sidebar'
import type { Worklist } from './view-model'
import { FINISHED_UNREAD_WINDOW_MS } from './visible'

export type PhoneWorkLane = 'open' | 'snoozed' | 'closed'

const EMPTY_IDS: readonly string[] = Object.freeze([])
const EMPTY_REFS: readonly MobileWorkRef[] = Object.freeze([])
const EMPTY_SECTIONS: readonly PhoneWorkSection[] = Object.freeze([])

/** SectionList's identity-only boundary; displayed facts stay on the section. */
export interface PhoneListSection {
  readonly key: string
  readonly source: PhoneWorkSection
  readonly label: string
  readonly kind: 'pinned' | 'project'
  readonly total: number
  readonly data: readonly MobileWorkRef[]
}

export interface PhoneWorkFilterSnapshot {
  lane: PhoneWorkLane
  query: string
}

/** Live filters, with a serializable navigation snapshot for a remounted screen. */
export class PhoneWorkFilters {
  @observable private accessor initialLane: PhoneWorkLane = 'open'
  @observableRef private accessor pool: MobxPool | undefined = undefined
  @lazy get lane(): PhoneWorkLane {
    const value = this.pool?.layoutValue('phone.board.lanes')
    return value === 'open' || value === 'snoozed' || value === 'closed' ? value : this.initialLane
  }
  @action bind(pool: MobxPool): void {
    this.pool = pool
  }
  @observable accessor query = ''
  constructor(
    initial?: PhoneWorkFilterSnapshot,
    private readonly changed?: (snapshot: PhoneWorkFilterSnapshot) => void,
  ) {
    if (initial) this.restore(initial)
  }
  @action restore(snapshot: PhoneWorkFilterSnapshot) {
    if (!this.pool) this.initialLane = snapshot.lane
    this.query = snapshot.query
  }
  @action setLane(lane: PhoneWorkLane) {
    if (this.lane === lane) return
    if (this.pool?.hasLayout) this.pool.setLayoutValue('phone.board.lanes', lane)
    else this.initialLane = lane
    this.changed?.({ lane: this.lane, query: this.query })
  }
  @action setQuery(query: string) {
    if (this.query === query) return
    this.query = query
    this.changed?.({ lane: this.lane, query: this.query })
  }
}

/** The phone draws the desktop's sections and borrows its screen's filters. */
export class PhoneWorklist {
  @lazy get refreshing(): boolean {
    return (
      this.worklist.desktop.refreshing || (Boolean(this.needle) && this.searchResults.refreshing)
    )
  }

  @observableRef accessor filters = new PhoneWorkFilters()
  readonly pinned = new PhoneWorkSection('pinned', this)
  readonly searchSection = new PhoneWorkSection('search-results', this)
  private readonly projectSection = companion(
    (group: GroupNode) => new PhoneWorkSection(group.key, this),
  )

  private readonly searchHit = companion((row: WorklistIssue) => new PhoneSearchHit(row, this))
  /** Whether the "projects with nothing open" row is unfolded; per worklist, not saved. */
  @observable accessor quietExpanded = false

  constructor(readonly worklist: Worklist) {}

  @action toggleQuiet() {
    this.quietExpanded = !this.quietExpanded
  }

  @action setFilters(filters: PhoneWorkFilters) {
    filters.bind(this.worklist.pool)
    this.filters = filters
  }
  get lane() {
    return this.filters.lane
  }
  get query() {
    return this.filters.query
  }
  setLane(lane: PhoneWorkLane) {
    this.filters.setLane(lane)
  }
  setQuery(query: string) {
    this.filters.setQuery(query)
  }
  @lazy get needle() {
    return this.query.trim().toLocaleLowerCase()
  }

  section(key: string): PhoneWorkSection {
    return key === 'search-results'
      ? this.searchSection
      : key === 'pinned'
        ? this.pinned
        : this.projectSection(worklistGroups(this.worklist.pool).group(key))
  }

  recentClosure(id: string): boolean {
    const row = this.worklist.knownRow(id)
    const at = Date.parse(row?.foldAt ?? '')
    return Number.isFinite(at) && !this.worklist.host.inputs.passed(at + FINISHED_UNREAD_WINDOW_MS)
  }

  /** Pins are an Open presentation. Sleeping/closed pins still belong to their project. */
  @lazy({ equals: compareStructural }) get pinnedLanes(): Readonly<
    Record<PhoneWorkLane, readonly string[]>
  > {
    const lanes: Record<PhoneWorkLane, string[]> = { open: [], snoozed: [], closed: [] }
    for (const id of this.worklist.sections().pinnedIds) {
      const row = this.worklist.knownRow(id)
      if (!row) continue
      const latchedOpen = row.selected && !this.worklist.selectedWasFolded && !row.dismissed
      if (row.closed && !latchedOpen) {
        if (this.recentClosure(id)) lanes.closed.push(id)
      } else lanes[row.issue.deferred ? 'snoozed' : 'open'].push(id)
    }
    return lanes
  }

  @lazy({ equals: compareShallow }) get sections(): readonly PhoneWorkSection[] {
    const sections: PhoneWorkSection[] = []
    if (this.lane === 'open' && this.pinned.ids.length > 0) sections.push(this.pinned)
    const keys = [...this.worklist.desktop.bandKeys(this.worklist.layout)]
    for (const id of this.pinnedLanes[this.lane]) {
      if (this.lane === 'open') break
      const key = this.worklist.knownRow(id)?.repoKey
      if (key && !keys.includes(key)) keys.push(key)
    }
    for (const key of keys) {
      const section = this.section(key)
      // Registered empty projects remain visible in unfiltered Open, like desktop.
      if ((!this.needle && this.lane === 'open') || section.ids.length > 0) sections.push(section)
    }
    if (this.needle && this.searchSection.ids.length > 0) sections.push(this.searchSection)
    return sections
  }

  /** Unfiltered Open folds projects with nothing open into one row (data plan W4);
   * search and the other lanes already leave empty projects out. */
  @lazy({ equals: compareShallow }) get quietSections(): readonly PhoneWorkSection[] {
    if (this.lane !== 'open' || this.needle) return EMPTY_SECTIONS
    const quiet = this.sections.filter((section) => !section.pinned && section.ids.length === 0)
    return quiet.length ? quiet : EMPTY_SECTIONS
  }

  /** {@link sections} without the folded quiet projects. */
  @lazy({ equals: compareShallow }) get activeSections(): readonly PhoneWorkSection[] {
    const quiet = this.quietSections
    return quiet.length
      ? this.sections.filter((section) => !quiet.includes(section))
      : this.sections
  }

  /** The Tasks board's text rule, built once per query (W7). */
  @lazy get textMatcher() {
    return boardTextMatcher(this.query)
  }

  /** A sub-task of the row that matches the search by title or ref (data plan W7),
   * or null. Only sub-tasks already in the pool are searched. */
  childHit(id: string): string | null {
    if (!this.needle) return null
    const row = this.worklist.knownRow(id)
    return row?.ready === 'ready' ? this.searchHit(row).childId : null
  }

  /** What the list draws: the projects with something in them, then the quiet
   * ones once their row is unfolded. */
  @lazy({ equals: compareShallow }) get listSections(): readonly PhoneListSection[] {
    const sections = this.quietExpanded
      ? [...this.activeSections, ...this.quietSections]
      : this.activeSections
    return sections.map((section) => section.listSection)
  }

  matches(id: string): boolean {
    if (!this.needle) return true
    const row = this.worklist.knownRow(id)
    if (row?.ready !== 'ready') return false
    return (
      Boolean(this.textMatcher?.(row.issue)) ||
      row.searchText.includes(this.needle) ||
      this.searchIds.has(id) ||
      this.searchHit(row).childId !== null
    )
  }

  @lazy get searchResults() {
    const pool = this.worklist.pool
    return issueSearch(pool).read(
      this.needle,
      this.needle ? pool.queries.localTextIds(this.needle) : [],
      undefined,
      this.searchWant.needle === this.needle ? this.searchWant.count : ISSUE_SEARCH_PAGE,
    )
  }
  /** Server hits the search asks for (POD-7108): a page more each time the
   * list scrolls to its end, back to one page for a new search. */
  @observable private accessor searchWant = { needle: '', count: ISSUE_SEARCH_PAGE }
  /** The server holds more hits than the list has. */
  @lazy get searchMore(): boolean {
    return Boolean(this.needle) && this.searchResults.more
  }
  @action moreSearch(): void {
    if (!this.searchMore) return
    const count = this.searchWant.needle === this.needle ? this.searchWant.count : ISSUE_SEARCH_PAGE
    this.searchWant = { needle: this.needle, count: count + ISSUE_SEARCH_PAGE }
  }
  @lazy get searchIds(): ReadonlySet<string> {
    return new Set(this.searchResults.ids)
  }
  /** Membership is independent of the query. Search hits reuse it while the
   * retained lanes stay the same instead of rebuilding it on every keystroke. */
  @lazy private get listedIds(): ReadonlySet<string> {
    const desktop = this.worklist.sections()
    return new Set([
      ...this.pinnedLanes.open,
      ...this.pinnedLanes.snoozed,
      ...this.pinnedLanes.closed,
      ...desktop.bands.flatMap((band) => [
        ...band.rowIds,
        ...band.snoozedIds,
        ...band.closedIds.filter((id) => this.recentClosure(id)),
      ]),
    ])
  }
  /** Search may find old work outside the sidebar's retained lanes. Keep its
   * IDs in a final section; its rows still use the shared issue models. */
  @lazy get additionalHits(): Readonly<Record<PhoneWorkLane, readonly string[]>> {
    const hits: Record<PhoneWorkLane, string[]> = { open: [], snoozed: [], closed: [] }
    if (!this.needle) return hits
    const present = this.listedIds
    for (const id of this.searchResults.ids) {
      if (present.has(id)) continue
      const scope = this.worklist.pool.queries.issueScope(id)
      if (!scope || scope.archived || scope.deleted || scope.draft) continue
      const row = this.worklist.knownRow(id)
      if (
        !row ||
        row.ready !== 'ready' ||
        row.issue.deletedAt ||
        row.issue.archived ||
        row.issue.isDraftVessel
      )
        continue
      // A sub-task a listed ancestor already names as its search hit shows
      // there (dev/tf's sub-task matches). Any other hit, for example one that
      // matches only by description or brief on the server, keeps its row.
      if (this.representedByListedAncestor(id, row.issue.parentId, present)) continue
      const lane = isFinished(row.issue) ? 'closed' : row.issue.deferred ? 'snoozed' : 'open'
      hits[lane].push(id)
    }
    return hits
  }

  private representedByListedAncestor(
    id: string,
    parentId: string | null | undefined,
    present: ReadonlySet<string>,
  ): boolean {
    const seen = new Set<string>()
    for (let at = parentId; at && !seen.has(at); ) {
      if (present.has(at) && this.childHit(at) === id) return true
      seen.add(at)
      const parent = this.worklist.knownRow(at)
      at = parent?.ready === 'ready' ? parent.issue.parentId : undefined
    }
    return false
  }

  @lazy get counts(): Readonly<Record<PhoneWorkLane, number>> {
    const desktop = this.worklist.sections()
    return {
      open:
        this.pinnedLanes.open.length + desktop.bands.reduce((n, band) => n + band.rowIds.length, 0),
      snoozed:
        this.pinnedLanes.snoozed.length +
        desktop.bands.reduce((n, band) => n + band.snoozedIds.length, 0),
      closed:
        this.pinnedLanes.closed.length +
        desktop.bands.reduce(
          (n, band) => n + band.closedIds.filter((id) => this.recentClosure(id)).length,
          0,
        ),
    }
  }

  /** Search can discover another lifecycle without mixing its tasks into the current list. */
  @lazy({ equals: compareStructural }) get otherLaneHits(): Readonly<
    Record<PhoneWorkLane, number>
  > {
    const hits = { open: 0, snoozed: 0, closed: 0 }
    if (!this.needle) return hits
    const sections = this.worklist.sections()
    const count = (ids: readonly string[]) => ids.reduce((n, id) => n + Number(this.matches(id)), 0)
    for (const lane of ['open', 'snoozed', 'closed'] as const) {
      // The current lane's section IDs already evaluate its matches. Its
      // discovery count is always zero, so do not scan it only to discard it.
      if (lane === this.lane) continue
      hits[lane] = count(this.pinnedLanes[lane]) + this.additionalHits[lane].length
      for (const band of sections.bands) {
        const ids =
          lane === 'open'
            ? band.rowIds
            : lane === 'snoozed'
              ? band.snoozedIds
              : band.closedIds.filter((id) => this.recentClosure(id))
        hits[lane] += count(ids)
      }
    }
    return hits
  }
}

/** One section companion over the existing desktop band, with no second filing/index. */
export class PhoneWorkSection {
  readonly window = new RowWindow(
    () => this.ids,
    (id) => id,
  )
  readonly foldedListSection: PhoneListSection
  constructor(
    readonly key: string,
    readonly phone: PhoneWorklist,
  ) {
    this.foldedListSection = this.listBoundary(EMPTY_REFS)
  }

  private get band(): SidebarBand | undefined {
    return this.phone.worklist.desktop.band(this.phone.worklist.layout, this.key)
  }

  get pinned() {
    return this.key === 'pinned'
  }
  /** The project's repository, for starting new work in it; null for Pinned. */
  get repoPath(): string | null {
    return this.pinned ? null : (this.band?.repoPath ?? null)
  }
  get label() {
    if (this.key === 'search-results') return 'Search results'
    if (this.pinned) return 'Pinned'
    if (this.band) return this.band.label
    const first = this.allIds[0]
    return repoLabelOf((first && this.phone.worklist.knownRow(first)?.issue.repoPath) || this.key)
  }
  get foldKey() {
    return this.pinned ? 'podium:sidebar:pinned-fold' : `podium:sidebar:project-fold:${this.key}`
  }
  @lazy({ equals: compareShallow }) get allIds(): readonly string[] {
    if (this.key === 'search-results') return this.phone.additionalHits[this.phone.lane]
    if (this.pinned) return this.phone.lane === 'open' ? this.phone.pinnedLanes.open : EMPTY_IDS
    const band = this.band
    const base = !band
      ? EMPTY_IDS
      : this.phone.lane === 'open'
        ? band.rowIds
        : this.phone.lane === 'snoozed'
          ? band.snoozedIds
          : band.closedIds.filter((id) => this.phone.recentClosure(id))
    if (this.phone.lane === 'open') return base
    const worklist = this.phone.worklist
    const pins = this.phone.pinnedLanes[this.phone.lane].filter(
      (id) => worklist.knownRow(id)?.repoKey === this.key,
    )
    if (!pins.length) return base
    return [...base, ...pins].sort((a, b) => {
      const left = worklist.knownRow(a)!,
        right = worklist.knownRow(b)!
      if (this.phone.lane === 'closed') {
        const byTime = Date.parse(right.foldAt) - Date.parse(left.foldAt)
        if (byTime) return byTime
      }
      return left.rank && right.rank ? compareRank(left.rank, right.rank) : a.localeCompare(b)
    })
  }
  get total() {
    return this.allIds.length
  }
  @lazy({ equals: compareShallow }) get ids(): readonly string[] {
    return this.phone.needle ? this.allIds.filter((id) => this.phone.matches(id)) : this.allIds
  }
  private listBoundary(data: readonly MobileWorkRef[]): PhoneListSection {
    const source = this
    return {
      key: this.key,
      source,
      data,
      get label() {
        return source.label
      },
      get kind() {
        return source.pinned ? 'pinned' : 'project'
      },
      get total() {
        return source.ids.length
      },
    }
  }
  @lazy get listSection(): PhoneListSection {
    return this.listBoundary(this.ids.map((id) => ({ id, listKey: `${this.key}:${id}` })))
  }
}

/** A row's search rule: the first resident descendant, breadth first, whose
 * title or ref the query matches. Deleted and archived sub-tasks never match. */
class PhoneSearchHit {
  constructor(
    readonly row: WorklistIssue,
    readonly phone: PhoneWorklist,
  ) {}

  @lazy get childId(): string | null {
    const matches = this.phone.textMatcher
    if (!matches) return null
    return firstResidentChildMatch(
      this.phone.worklist.pool,
      this.row.id,
      (issue) => !issue.deletedAt && !issue.archived && matches(issue),
    )
  }
}
