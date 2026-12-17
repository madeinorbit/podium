import { issueDefaultAgentKind } from '@podium/client-core/agent-models'
import type { SessionView } from '@podium/client-core/session-values'
import {
  FLIGHT_DECK_FOLDS_KEY,
  FLIGHT_DECK_MODE_KEY,
  readMissionScreenView,
  writeMissionScreenView,
} from '@podium/client-core/ui-state'
import {
  type FlightDeckFoldMap,
  type FlightDeckFoldState,
  type FlightDeckMode,
  type IssueNavigationModel,
  issueAbandoned,
  machineViewsFromWire,
  nativeSubagentRows,
  readFlightDeckFolds,
  reposToViews,
  writeFlightDeckFolds,
} from '@podium/client-core/values'
import { companion, lazy } from '@podium/mobx-helpers'
import { isFinished } from '@podium/model/browser'
import { action, compareShallow, compareStructural, observable } from 'mobx'
import { ISSUE_STUBS } from './collections'
import { headerView } from './header-views'
import { omitGone } from './lookup'
import { FullDeck } from './mission-full-deck'
import {
  type MissionDeckIssueModel,
  MissionViewReader,
  missionView,
  requireLoaded,
  settled,
} from './mission-view'
import type { IssueModel, SessionModel } from './models'
import { myPreferences } from './per-user-records'
import type { MobxPool } from './pool'
import { SlicedWarmup } from './sliced-warmup'
import { LOADING, type Loaded } from './worklist/rollup'

export interface MissionScreenOptions {
  /** Persist a device preference. The pool's preference row is the stored
   * value (the UiStore is not built), so the screen reads it back from there. */
  setPreference?: (key: string, raw: string | null) => void
  /** The desktop and phone decks draw Full only, whatever mode an older phone stored. */
  fullOnly?: boolean
  /** How a session is named where the mission search matches it. */
  sessionName?: (session: SessionView) => string
}

const NO_HOSTS: ReturnType<typeof machineViewsFromWire> = []

/** The mission's search words for one drawn row: title, reference, crew names. */
class MissionRowSearch {
  constructor(
    private readonly row: MissionDeckIssueModel,
    private readonly screen: MissionScreen,
  ) {}
  @lazy({ equals: compareShallow }) get words(): readonly string[] {
    const { row } = this
    const issue = requireLoaded(row.view.catalogIssue(row.id))!
    const name = this.screen.sessionName
    return [
      issue.title.toLowerCase(),
      row.displayRef.toLowerCase(),
      ...row.crewIds.map((id) => {
        const session = row.view.rawSession(id)
        return session && typeof session !== 'symbol' ? name(session).toLowerCase() : ''
      }),
    ]
  }
}

/** Per-session display facts the deck lays out before drawing a row. */
class MissionSession {
  constructor(private readonly session: SessionModel) {}
  @lazy get height(): number {
    const session = settled(() => (this.session.exists ? this.session : undefined))
    if (session === LOADING) throw LOADING
    return 46 + (session ? nativeSubagentRows(session as unknown as SessionView).length * 22 : 0)
  }
}

/**
 * One opening of a mission, drawn by the desktop flight deck and the phone
 * mission screens. The root component creates it and closes it; closing drops
 * the screen's reader, its decks and every companion with it. Search and the
 * archive disclosure are this opening's UI state; mode and folds are device
 * preferences, read from the pool's preference row and written through it.
 */
export class MissionScreen {
  readonly reader: MissionViewReader
  @observable accessor query = ''
  @observable accessor searchOpen = false
  @observable accessor archivedOpen = false
  private readonly search = companion(
    (row: MissionDeckIssueModel) => new MissionRowSearch(row, this),
  )
  private readonly seat = companion((session: SessionModel) => new MissionSession(session))
  /** The Full view (flight deck v6): its own filter, Show done and default
   * folds over this opening's full deck. */
  readonly full: FullDeck = new FullDeck(this)

  constructor(
    readonly pool: MobxPool,
    readonly rootId: string,
    private readonly options: MissionScreenOptions = {},
  ) {
    this.reader = new MissionViewReader(pool)
  }

  get sessionName(): (session: SessionView) => string {
    return this.options.sessionName ?? ((session) => session.name?.trim() || session.title || '')
  }

  // Lifetime
  close(): void {
    this.warmup.dispose()
    this.reader.dispose()
  }

  // Preferences: stored once, in the pool's preference rows
  private preference(key: string): string | null {
    const row = requireLoaded(omitGone(this.pool.row('preference', key)))
    return typeof row === 'object' && row !== null ? row.value : null
  }
  @lazy get mode(): FlightDeckMode {
    return this.options.fullOnly
      ? 'full'
      : readMissionScreenView(this.preference(FLIGHT_DECK_MODE_KEY))
  }
  @lazy({ equals: compareStructural }) get folds(): FlightDeckFoldMap {
    return readFlightDeckFolds(this.preference(FLIGHT_DECK_FOLDS_KEY))
  }
  @action setMode(mode: FlightDeckMode): void {
    this.options.setPreference?.(FLIGHT_DECK_MODE_KEY, writeMissionScreenView(mode))
  }
  @action setFolds(folds: FlightDeckFoldMap): void {
    this.options.setPreference?.(FLIGHT_DECK_FOLDS_KEY, writeFlightDeckFolds(folds))
  }
  /** A fold the operator performed is written explicitly, whichever way it went. */
  @action fold(id: string, closed: boolean): void {
    const next = new Map(this.folds)
    next.set(id, closed ? 'closed' : 'open')
    this.setFolds(next)
  }
  @action toggleFold(row: MissionDeckIssueModel): void {
    this.fold(row.id, !row.folded(this.folds))
  }
  /** Both directions write explicit values for every foldable branch. */
  @action foldAll(): void {
    const closed = !this.allFolded
    this.setFolds(
      new Map(
        this.foldable.map((row): [string, FlightDeckFoldState] => [
          row.id,
          closed ? 'closed' : 'open',
        ]),
      ),
    )
  }

  // Search
  @action setQuery(query: string): void {
    this.query = query
  }
  @action toggleSearch(): void {
    if (this.searchOpen) this.query = ''
    this.searchOpen = !this.searchOpen
  }
  @action closeSearch(): void {
    this.query = ''
    this.searchOpen = false
  }
  @action setArchivedOpen(open: boolean): void {
    this.archivedOpen = open
  }
  /**
   * POD-7580 — the server refused the deck's tree (POD-7595). The deck never
   * gets ready without it; the screen says it is not available instead of
   * loading, and `retry` asks again.
   */
  @lazy get unavailable(): boolean {
    return this.deck.treeUnavailable
  }
  /** POD-7580 — the open archive's instance was refused: the archive says it is not available. */
  @lazy get archiveUnavailable(): boolean {
    return this.archivedOpen && this.reader.archiveUnavailable(this.rootId)
  }
  /** Ask again for what the server refused (a view's "Try again", POD-7595). */
  retry(): void {
    this.pool.collections.retry()
  }

  // The deck
  @lazy get refreshing(): boolean {
    return (
      this.pool.collections.treeStatus(this.rootId) === 'refreshing' ||
      this.pool.collections.reading(undefined, [
        ISSUE_STUBS,
        ...['issueDescription.ofIssue', 'issuePanelState.ofIssue'].map((collection) => ({
          collection,
          args: { issueId: this.rootId },
          part: 'main' as const,
        })),
      ]) === 'refreshing'
    )
  }

  get root(): IssueModel {
    return this.reader.facts(this.rootId)
  }
  @lazy get deck() {
    return this.reader.deck(this.rootId, this.mode)
  }
  /**
   * POD-7168: a large deck derives its rows' words and buckets over several
   * tasks before it settles; a deepest row first, so a parent's roll-up finds
   * its children derived. The 970-issue deck did all of it in one task.
   */
  @lazy({ equals: compareShallow }) private get warmOrder(): readonly string[] | typeof LOADING {
    const shape = this.deck.topology
    if (shape === LOADING) return LOADING
    return [...shape.scope].sort((a, b) => (shape.depths.get(b) ?? 0) - (shape.depths.get(a) ?? 0))
  }
  private readonly warmup = new SlicedWarmup(
    () => this.warmOrder,
    (id) => {
      const task = this.full.task(id)
      void task.word
      void task.entity.missionBucket
      void task.shown
      // The desktop and the phone draw Full's leaf counts and words. Their
      // opening must not also derive the older modes' subtree counters and
      // progress units (POD-9075: about 35 MiB on the phone for 1,286 tasks).
      if (this.options.fullOnly) return
      const row = task.row
      void row.tasks
      void row.done
      void row.actionableCount
      // The header's crew counts fold every row's own (POD-7178): derived
      // here, a slice at a time, not all at once when the header first reads.
      void row.liveAgentCount
      void row.workingAgentCount
      void row.waitingAgentCount
      // And the deck's progress, which folds each leaf's unit answer.
      void this.reader.node(id).progressUnit
    },
  )
  /** The deck has settled: its shape, numbers, archive count, header and rows. */
  @lazy get ready(): boolean {
    return (
      settled(() => {
        if (!this.warmup.done) return false
        // A loading device preference must not briefly draw the default folds.
        // Keep display demand inside this opening until its mode and folds arrive.
        const deck = this.deck
        if (this.options.fullOnly && !this.full.ready) return false
        const reads = [
          deck.topology,
          ...(this.options.fullOnly
            ? [
                settled(() => deck.continuation),
                settled(() => deck.note),
                settled(() => deck.presence),
                settled(() => deck.departures),
              ]
            : [deck.progress, deck.headerReady]),
          this.reader.issue(this.rootId),
          settled(() => deck.rowIds()),
          this.folds,
          // A body the server refused (POD-7595) will not load by itself: the
          // deck draws without it and says it is not available (POD-7580).
          this.rootModel.descriptionUnavailable ? null : this.rootModel.description,
          this.rootModel.activityNotesUnavailable ? null : this.rootModel.activityNotes,
        ]
        return !reads.includes(LOADING)
      }) === true
    )
  }
  /** The row spine needs its shape and folds, independently of header totals.
   * Waterfall geometry must not subscribe to whole-mission activity rollups. */
  @lazy get rowsReady(): boolean {
    return (
      settled(() => {
        const reads = [
          this.deck.topology,
          this.reader.issue(this.rootId),
          settled(() => this.deck.rowIds()),
          this.folds,
        ]
        return !reads.includes(LOADING)
      }) === true
    )
  }
  @lazy({ equals: compareShallow }) get rows(): readonly MissionDeckIssueModel[] {
    return this.rowsReady ? this.deck.rows() : []
  }
  /** The mission's own row: the header, which the spine does not print again. */
  @lazy get rootRow(): MissionDeckIssueModel | undefined {
    return this.rows[0]
  }
  @lazy get needle(): string {
    return this.query.trim().toLowerCase()
  }
  matches(row: MissionDeckIssueModel, needle = this.needle): boolean {
    return this.search(row).words.some((word) => word.includes(needle))
  }
  /** Proposals leave the tree for their own tail, unless they carry sub-tasks. */
  @lazy({ equals: compareShallow }) private get proposalIds(): readonly string[] {
    return this.rows
      .filter(
        (row) =>
          row.depth > 0 && row.stage === 'proposed' && requireLoaded(row.deckChildren).length === 0,
      )
      .map((row) => row.id)
  }
  @lazy({ equals: compareShallow }) private get proposals(): readonly MissionDeckIssueModel[] {
    const ids = new Set(this.proposalIds)
    return this.rows.filter((row) => ids.has(row.id))
  }
  @lazy({ equals: compareShallow }) private get tree(): readonly MissionDeckIssueModel[] {
    const ids = new Set(this.proposalIds)
    return this.rows.filter((row) => !ids.has(row.id))
  }
  @lazy({ equals: compareShallow }) private get unfoldedIds(): readonly string[] {
    return this.rowsReady ? requireLoaded(this.deck.rowIds(this.mode, this.folds)) : []
  }
  @lazy({ equals: compareShallow }) private get unfolded(): readonly MissionDeckIssueModel[] {
    const ids = new Set(this.unfoldedIds)
    return this.tree.filter((row) => row.depth > 0 && ids.has(row.id))
  }
  /** The drawn spine: unfolded rows, narrowed by the search to matches and their path. */
  @lazy({ equals: compareShallow }) get visibleRows(): readonly MissionDeckIssueModel[] {
    const needle = this.needle
    if (!needle) return this.unfolded
    const keep = new Set<string>(),
      trail: MissionDeckIssueModel[] = []
    for (const row of this.unfolded) {
      trail.length = row.depth
      trail[row.depth] = row
      if (this.matches(row, needle))
        for (const ancestor of trail) if (ancestor) keep.add(ancestor.id)
    }
    return this.unfolded.filter((row) => keep.has(row.id))
  }
  @lazy({ equals: compareShallow }) get proposedRows(): readonly MissionDeckIssueModel[] {
    const needle = this.needle
    return needle ? this.proposals.filter((row) => this.matches(row, needle)) : this.proposals
  }
  /** Branches "fold every branch" acts on: never the root, never a proposal. */
  @lazy({ equals: compareShallow }) get foldable(): readonly MissionDeckIssueModel[] {
    const ids = new Set(this.proposalIds)
    return this.rows.filter((row) => row.depth > 0 && !ids.has(row.id) && row.hasPayload)
  }
  @lazy get anyFoldable(): boolean {
    return this.foldable.length > 0
  }
  @lazy get allFolded(): boolean {
    return this.anyFoldable && this.foldable.every((row) => row.folded(this.folds))
  }
  /** Every crew member drawn on a row of this mission, in row order. */
  /** The mission's members, unfiltered by the view. */
  @lazy({ equals: compareStructural }) get members(): ReadonlySet<string> {
    return requireLoaded(this.deck.members)
  }
  @lazy({ equals: compareShallow }) get crewIds(): readonly string[] {
    return this.rows.flatMap((row) => row.crewIds)
  }
  @lazy({ equals: compareStructural }) get inMission(): ReadonlySet<string> {
    return new Set(this.crewIds)
  }
  /** Every seated sender across the mission's members, in session order:
   * the crew the phone's mission screen picks its conversation from. */
  @lazy({ equals: compareShallow }) get crew(): readonly SessionModel[] {
    const seats = new Map<string, SessionModel>()
    for (const member of this.members) {
      for (const seat of requireLoaded(this.reader.present(member)))
        seats.set(seat.sessionId, this.pool.sessionObject(seat.sessionId))
    }
    return [...seats.values()].sort(this.reader.sessionOrder)
  }
  @lazy({ equals: compareShallow }) get rootSessionIds(): readonly string[] {
    return this.rootRow?.sessionIds(this.mode) ?? []
  }
  sessionHeight(id: string): number {
    return this.seat(this.pool.sessionObject(id)).height
  }
  /** The phone's proposal author: the filing session's reference, never a
   * collapsed resume twin's. */
  proposalAuthor(row: MissionDeckIssueModel): string | null {
    const authorId = row.facts.startedBySession
    return authorId && this.pool.graph.isCollapsed('session', authorId) ? null : row.authorRef
  }

  // Header: the root's displayed fields, each its own answer
  @lazy get rootTitle(): string {
    return this.rootRow?.title ?? ''
  }
  @lazy get rootRef(): string {
    return this.deck.model(this.rootId).displayRef
  }
  @lazy get rootStage(): IssueNavigationModel['stage'] {
    return this.rootIssue.stage
  }
  @lazy({ equals: compareShallow }) get rootStatus() {
    return this.deck.model(this.rootId).status
  }
  private get rootIssue(): IssueNavigationModel {
    return requireLoaded(this.reader.issue(this.rootId))!
  }
  @lazy get rootDraftVessel(): boolean {
    return Boolean(this.rootIssue.isDraftVessel)
  }
  @lazy get rootLeadSessionId(): string | undefined {
    return this.rootRow?.crewIds[0]
  }
  /** The root's bodies (POD-6921) come from its pool model, which reads their records. */
  private get rootModel() {
    return this.pool.issueObject(this.rootId)
  }
  @lazy get rootFinished(): boolean {
    return isFinished(this.rootIssue)
  }
  @lazy get rootAbandoned(): boolean {
    return issueAbandoned(this.rootIssue)
  }
  @lazy get rootClosable(): boolean {
    return !this.rootFinished && !this.rootIssue.deletedAt
  }
  @lazy({ equals: compareShallow }) get rootAgentTarget() {
    const { defaultAgent, repoPath, machineId } = this.rootIssue
    return {
      defaultAgent: issueDefaultAgentKind(defaultAgent, myPreferences(this.pool)?.codingHarness),
      repoPath,
      machineId,
    }
  }
  @lazy({ equals: compareStructural }) get progress() {
    const progress = requireLoaded(this.deck.progress)
    if (settled(() => this.root.visible) !== false) return progress
    // A phone can open a hidden root by id. The visible-root meter's fallback
    // must not count it as a unit; accepted formal children still count.
    // Behind deck.progress, so behind the root's tree: the children relation
    // answers from it (POD-7580).
    const childIds = (id: string) =>
      requireLoaded(this.reader.facts(id).children.members).map((child) => child.id)
    const stack = childIds(this.rootId)
    const seen = new Set<string>([this.rootId])
    while (stack.length) {
      const id = stack.pop()!
      if (seen.has(id)) continue
      seen.add(id)
      // The issue's own row (its stage and close), not the board's: the board
      // source is not attached on every device, and its row never loads there.
      const child = requireLoaded(this.reader.catalogIssue(id))
      if (!child || !this.reader.facts(child.id).visible) continue
      if (child.stage !== 'proposed' && !issueAbandoned(child)) return progress
      stack.push(...childIds(id))
    }
    return { total: 0, done: 0, working: 0, waiting: 0, todo: 0 }
  }
  @lazy get liveCount(): number {
    return this.rootRow?.liveAgentCount ?? 0
  }
  @lazy get workingCount(): number {
    return this.rootRow?.workingAgentCount ?? 0
  }
  @lazy get needsCount(): number {
    return this.rootRow?.actionableCount ?? 0
  }
  @lazy get waitingCount(): number {
    return this.rootRow?.waitingAgentCount ?? 0
  }
  /**
   * The archived sessions of the drawn rows, counted once the archive is
   * open; undefined while it is closed. Counting them needs every row's
   * history, which only an open archive holds (POD-7580), so a closed deck
   * never downloads it; there is no count without it.
   */
  @lazy get archivedCount(): number | undefined | typeof LOADING {
    // LOADING while the open archive loads, and while the server refuses it
    // (`archiveUnavailable` says which): never a throw out of the section.
    return this.archivedOpen ? settled(() => this.deck.archivedCount) : undefined
  }
  @lazy({ equals: compareStructural }) get note() {
    return this.deck.note
  }
  /** The root's seat note; drawn only while the root has a row. */
  @lazy({ equals: compareStructural }) get presence() {
    return this.rows.some((row) => row.id === this.rootId) ? this.deck.presence : null
  }
  @lazy({ equals: compareStructural }) get continuation() {
    return this.deck.continuation
  }
  @lazy({ equals: compareStructural }) get departures() {
    return this.deck.departures
  }
  /** The continuation is a departure with an action: listed once, as the card. */
  @lazy({ equals: compareShallow }) get otherDepartures() {
    const target = this.continuation?.target?.id
    return this.departures.filter((departure) => departure.issue.id !== target)
  }
  @lazy({ equals: compareStructural }) get continuationState() {
    const target = this.continuation?.target?.id
    return this.departures.find((departure) => departure.issue.id === target)?.state ?? null
  }
  /** The conversation itself moved (POD-2043): a spin-off took this task's
   * session with it, and no sub-task stayed behind. The deck then has nothing
   * of its own to count, and the pane explains the move in place of the tabs. */
  @lazy get conversationMoved(): boolean {
    return (
      this.continuation?.kind === 'spinoff' &&
      requireLoaded(this.root.children.members).length === 0
    )
  }
  /** What this task wrote down before its conversation moved. */
  @lazy get rootFindings(): string | typeof LOADING {
    const notes = this.rootModel.activityNotes
    return notes === LOADING ? LOADING : (notes?.trim() ?? '')
  }
  /** Proposals this task filed as their own issues, in the deck's proposal rows. */
  @lazy({ equals: compareShallow }) get spinOffProposalIds(): readonly string[] {
    // The root's spin-offs through their holding read (the edges into it,
    // issueDep.toIssue), each one's origin through its lookup (POD-7580).
    return requireLoaded(this.root.spinOffs.members)
      .map((issue) => issue.id)
      .filter((id) => requireLoaded(this.reader.originOf(id)) === this.rootId)
      .filter((id) => settled(() => this.full.task(id).proposed) === true)
      .sort()
  }

  // Hosts a mission root can run on
  @lazy private get repoViews() {
    const scans = headerView(this.pool)
      .ids('repository')
      .flatMap((id) => {
        const scan = headerView(this.pool).row('repository', id)
        return scan ? [scan] : []
      })
    // The first view at a path, as the whole-list find answered.
    const byPath = new Map<string, ReturnType<typeof reposToViews>[number]>()
    for (const repo of reposToViews(scans)) if (!byPath.has(repo.path)) byPath.set(repo.path, repo)
    return byPath
  }
  @lazy private get machineViews() {
    return machineViewsFromWire(headerView(this.pool).machines())
  }
  @lazy({ equals: compareShallow }) get agentHosts(): ReturnType<typeof machineViewsFromWire> {
    const machines = this.machineViews
    if (machines.length === 0) return NO_HOSTS
    const { machineId, repoPath } = this.rootAgentTarget
    if (machineId) return machines.filter((view) => view.machine.id === machineId)
    const repo = repoPath == null ? undefined : this.repoViews.get(repoPath)
    return machines.filter((view) =>
      repo?.machines.some((machine) => machine.machineId === view.machine.id),
    )
  }
}

/**
 * POD-7169 — whether a phone opening of a mission has its answer: the mission,
 * or "not found". Not found is only ever the lookup's settled answer (the root
 * is gone, or the pool is past its boot and the selection names nothing);
 * while the mission or anything its screen draws is on its way, the opening
 * is loading. An archived member can still own the current conversation, so
 * its live crew is a shown field even once the deck's rows have settled.
 */
export function missionOpeningResolved(
  screen: MissionScreen | null,
  rootId: Loaded<string>,
  booting: boolean,
): boolean {
  if (screen !== null) return screen.ready && settled(() => screen.crew) !== LOADING
  return rootId !== LOADING && !booting
}

/** The mission root a selection opens, by id. The phone (`structural`) opens
 * archived roots and an addressed cold row explicitly; the desktop opens the
 * visible root only, and not an empty draft vessel. */
export function missionRootId(
  pool: MobxPool,
  selectedId: string | null,
  structural = false,
): Loaded<string> {
  const reader = missionView(pool)
  if (!structural) {
    const root = reader.selectedRoot(selectedId)
    return root === LOADING ? LOADING : root?.id
  }
  const rootId = reader.rootFor(selectedId)
  if (rootId === LOADING) return LOADING
  if (rootId) {
    // Resolving navigation reads identity, not the rich deck header. Its
    // roster/counts can need the tree that the opening will read: waiting
    // for them here prevents that disk load from ever being requested after
    // an offline restart. The screen owns readiness once its root is known.
    const root = omitGone(pool.stub(rootId))
    return root === LOADING ? LOADING : root ? rootId : undefined
  }
  // Cold and unknown selections spend the shared load window; gone selections
  // are omitted after the lookup settles and never restart that load.
  if (selectedId && omitGone(pool.row('issue', selectedId)) === LOADING) return LOADING
  return undefined
}
