import type { LiveStore, Reading } from '@podium/client-core/live'
import type { NavigationTopologyDelta } from '@podium/client-core/ui'
import type { IssueCloseMemberCounts } from '@podium/client-core/values'
import { createDemandAtoms } from '@podium/mobx-helpers'
import { machinePathAncestors, machinePathKey, machinePathSeparator } from '@podium/model/browser'
import { parseSessionRef } from '@podium/protocol'
import { SideMap, SideSet, sideStateUpkeep, signalledRead } from '@podium/sync/side-state'
import { createAtom, type IAtom, observe, untracked } from 'mobx'
import { residentIds } from './enumerate'
import { omitGone } from './lookup'
import type { MobxPool } from './pool'
import { createKeyedAnswer, createQueryResult, type QueryResultSpec } from './query-result'
import type { DeviceQueries, IssueIdentityReader, IssueQuestionReader } from './shared/device-index'
import type { IssueIdentities } from './shared/issue-identities'
import type { IssueChildCounts, IssueQuestions } from './shared/issue-questions'
import {
  createReaderIndex,
  type IssueScopeFacts,
  questionEntity,
  type ReaderQuestion,
} from './shared/reader-questions'
import type { ModelSchema } from './shared/schema'
import {
  type SessionActivityQuestion,
  type SessionActivityTime,
  sessionActivityAtOf,
  sessionActivityRoots,
  withAgentNow,
} from './shared/session-activity'
import type { SessionQuestionFacts, SessionQuestions } from './shared/session-questions'
import { directSessionReferenceKey, referenceKey } from './shared/session-reference'
import type { SliceSession } from './shared/slice-types'
import type { RowSourceEvent } from './shared/source'
import { createWorktreeQuestions } from './shared/worktree-questions'
import type { LOADING, Loaded } from './worklist/rollup'

type SessionAtomKind =
  | 'collapsed'
  | 'order'
  | 'presence'
  | 'archived'
  | 'agentKind'
  | `activity:${'all' | 'agents'}:${'within' | 'exact'}`
  | 'workspace:within'

interface IdentityResult {
  question: ReaderQuestion
  source: DeviceQueries
  answer: ReturnType<typeof createKeyedAnswer<string>>
  nextOrder: number
}
interface WatchedQuestion {
  atom: IAtom
  version: number
  revision(index: DeviceQueries): number
  routes(index: DeviceQueries): readonly string[]
  keys: readonly string[]
}

/** Query bridge over the pool's device index (`MobxPool.deviceIndex`), which
 * covers exactly the rows in memory (POD-7094). */
export class ReaderQueries {
  // side-state: signal: a registry of the atoms readers observe; each answer kept beside its atom is reported through it
  private readonly sessionAtoms = new Map<string, IAtom>()
  // side-state: signal: a registry of the atoms readers observe; each answer kept beside its atom is reported through it
  private readonly issueScopeAtoms = new Map<string, { atom: IAtom; bits: number }>()
  // side-state: signal: a registry of the atoms readers observe; each answer kept beside its atom is reported through it
  private readonly issueCloseAtoms = new Map<
    string,
    { atom: IAtom; value: IssueCloseMemberCounts }
  >()
  // side-state: signal: a registry of the atoms readers observe; each answer kept beside its atom is reported through it
  private readonly issueChildAtoms = new Map<string, { atom: IAtom; value: IssueChildCounts }>()
  // side-state: signal: a registry of the atoms readers observe; each answer kept beside its atom is reported through it
  private readonly containingIssueAtoms = new Map<
    string,
    { atom: IAtom; value: string | undefined }
  >()
  private readonly containingIssuePaths = new SideMap<string, Set<string>>(
    'readerQueries.containingIssuePaths',
  )
  private effectiveIssues: IssueQuestions | undefined
  private borrowedIssueQuestions: IssueQuestionReader | undefined
  private effectiveIssueSource: DeviceQueries | undefined
  private effectiveIssueIdentities: IssueIdentities | undefined
  private borrowedIssueIdentities: IssueIdentityReader | undefined
  private effectiveIdentitySource: DeviceQueries | undefined
  // side-state: signal: a registry of the atoms readers observe; each answer kept beside its atom is reported through it
  private readonly linkedIssueAtoms = new Map<
    string,
    { atom: IAtom; value: string | undefined; identifier: string; referenceOnly: boolean }
  >()
  // side-state: signal: a registry of the atoms readers observe; each answer kept beside its atom is reported through it
  private readonly issuePrefixAtoms = new Map<
    string,
    { atom: IAtom; value: boolean; prefix: string; includeDeleted: boolean }
  >()
  private readonly linkedAliases = new SideMap<string, Set<string>>('readerQueries.linkedAliases')
  private readonly linkedPrefixes = new SideMap<string, Set<string>>('readerQueries.linkedPrefixes')
  private readonly repoOverrides = new SideMap<string, string | undefined>(
    'readerQueries.repoOverrides',
  )
  private readonly repoPrefixCounts = new SideMap<string, number>('readerQueries.repoPrefixCounts')
  private readonly repoPrefixes: string[] = []
  private readonly repoPrefixAtom = createAtom('history.repositoryPrefixKey')
  private repoPrefixValue = ''
  private readonly referenceTokens = new SideMap<string, Set<string>>(
    'readerQueries.referenceTokens',
  )
  // side-state: signal: a registry of the atoms readers observe; each answer kept beside its atom is reported through it
  private readonly sessionReferenceAtoms = new Map<
    string,
    { atom: IAtom; value: string | undefined; ready: boolean; keys: readonly string[] }
  >()
  // side-state: signal: a registry of the atoms readers observe; each answer kept beside its atom is reported through it
  private readonly sessionPathAtoms = new Map<string, { atom: IAtom; value: boolean }>()
  private readonly topologyListeners = new SideSet<(delta: NavigationTopologyDelta) => void>(
    'readerQueries.topologyListeners',
  )
  private readonly activityListeners = new SideSet<(sessionId: string) => void>(
    'readerQueries.activityListeners',
  )
  private readonly worktrees = createWorktreeQuestions()
  private readonly worktreePathAtoms = createDemandAtoms<string>(
    (key) => `history.worktreePath:${key}`,
  )
  private readonly firstWorktreeAtom = createAtom('history.firstWorktree')
  private effectiveSessions: SessionQuestions | undefined
  private effectiveSource: DeviceQueries | undefined
  private sessionBootstrapStarted = false
  // side-state: signal: watched questions and their atoms; a question reader observes the atom
  private readonly observed = new Map<string, WatchedQuestion>()
  private readonly queryRoutes = new SideMap<string, Set<string>>('readerQueries.queryRoutes')
  private readonly dirtyQueries = new SideMap<string, Set<string>>('readerQueries.dirtyQueries')
  private readonly questionMembers = new SideMap<
    string,
    {
      question: ReaderQuestion
      keys: readonly string[]
      listeners: Set<(id: string | undefined) => void>
    }
  >('readerQueries.questionMembers')
  private publishing = false
  /** The first replacement bulk-seeds facets and adopts complete source roots. */
  private initialReplacement = false
  /** Bootstrap can borrow source issue roots until a direct table edit needs
   * its resident shadow. A publication already carries painted optimism. */
  private bootstrapIssues = false
  private unpublishedIssueWrites = false
  /**
   * Whether a feed publication is being installed now (between
   * `beginPublication` and the end of `publish`). Its records enter the
   * tables one by one while the device index already holds all of them: a
   * table observer that reads in between finds the later records absent.
   * Their `onChange` comes once all of them are in (POD-7174).
   */
  get inPublication(): boolean {
    return this.publishing
  }
  private readerChangeSource: DeviceQueries | undefined
  private stopReaderChanges: (() => void) | undefined
  private stopResidentChanges: (() => void) | undefined
  private readonly listeners = new SideSet<(event: RowSourceEvent) => void>(
    'readerQueries.listeners',
  )
  private readonly memberListeners = new SideMap<string, Set<(id: string | undefined) => void>>(
    'readerQueries.memberListeners',
  )
  private sourceSeen: DeviceQueries | undefined
  // side-state: signal: identity answers kept while their watched question atom is observed
  private readonly identities = new Map<string, IdentityResult>()
  /** Resident edits shadow the source by address. Predicate membership is
   * maintained at ingestion, never discovered by walking resident history. */
  private readonly residents = createReaderIndex({ targetSearch: false, recent: false })
  private readonly residentIssueIds = new SideSet<string>('readerQueries.residentIssueIds')
  private readonly residentOrder = {
    issue: new SideMap<string, number>('readerQueries.residentOrder.issue'),
    session: new SideMap<string, number>('readerQueries.residentOrder.session'),
  }
  private residentSequence = 0
  // side-state: identity: one stable result object per question; its answer is observable
  private readonly results = new Map<string, ReturnType<typeof createQueryResult<unknown>>>()
  // Only residents unknown to the effective source contribute this correction.
  // Existing question atoms publish changes; these sets add no tracking objects.
  // Hydration, eviction and optimistic table writes all pass these observers.
  private readonly extras = {
    issue: new SideSet<string>('readerQueries.extras.issue'),
    session: new SideSet<string>('readerQueries.extras.session'),
  }
  private readonly stopTables: (() => void)[] = []
  readonly counts = {
    questions: 0,
    returnedIds: 0,
    scalarVisits: 0,
    revisionChecks: 0,
    membershipChecks: 0,
  }
  /** Question evaluations at the resident write boundary, before equality barriers. */
  get residentUpdates() {
    return { ...this.residents.updates, ...this.sessionQuestions().updates }
  }
  constructor(
    private readonly pool: MobxPool,
    _schema: ModelSchema,
    private readonly source: () => DeviceQueries,
  ) {
    for (const entity of ['issue', 'session'] as const)
      this.stopTables.push(
        observe(pool.tables[entity], (change) => {
          this.updateResident(
            entity,
            change.name,
            change.type === 'update'
              ? (change.oldValue as Readonly<Record<string, unknown>>)
              : undefined,
          )
          this.correctCount(entity, change.name)
          if (!this.publishing) this.publishQueries()
        }),
      )
    this.stopTables.push(
      observe(pool.tables.repo, (change) => {
        this.beginResidentIssueWrite()
        const row =
          change.type === 'delete'
            ? undefined
            : (omitGone(pool.row('repo', change.name)) as
                | Readonly<Record<string, unknown>>
                | undefined)
        this.updateRepo(change.name, row)
        if (!this.publishing) this.publishQueries()
      }),
    )
    this.stopTables.push(
      observe(pool.tables.worktree, (change) => {
        this.beginResidentIssueWrite()
        const row = pool.tables.worktree.get(change.name) as
          | Readonly<Record<string, unknown>>
          | undefined
        this.changeWorktree(change.name, row)
        if (change.type === 'add' || change.type === 'delete')
          this.publishTopology({ reset: false, sessions: [] })
      }),
    )
  }
  /**
   * THE SESSION QUESTIONS FILE THE ACTIVITY TIME (POD-8048). Their orders and picks (the header's
   * most recent session, the next session in attention order, the setup's default agent, a
   * root's latest activity) rank the newer of a session's record time and its activity feed
   * entry. A feed change re-files that one session; a removed entry files its record time again.
   * Bound once by the pool when its LiveStore arrives; released with the queries.
   */
  bindActivity(live: LiveStore): void {
    // A link change can move a session between working and idle without a row write.
    this.stopTables.push(
      observe(live.machineConditions, (change) => {
        const before =
          change.type !== 'add' && change.oldValue.known && change.oldValue.value.online
        const after =
          change.type !== 'delete' && change.newValue.known && change.newValue.value.online
        if (before === after) return
        for (const id of this.index().relations.members('machine', change.name, 'sessions')) {
          const row = this.pool.tables.session.get(id) as
            | Readonly<Record<string, unknown>>
            | undefined
          if (row)
            this.changeSessionFacts(id, (questions) =>
              questions.set(id, this.filedSession(id, row)),
            )
        }
        if (!this.publishing) this.publishQueries()
      }),
    )
    this.stopTables.push(
      observe(live.sessionActivityFeed, (change) => {
        const id = change.name
        if (!this.pool.tables.session.has(id)) return
        // untracked-read: reader-activity-refile
        const row = untracked(() => this.pool.tables.session.get(id)) as
          | Readonly<Record<string, unknown>>
          | undefined
        this.changeSessionFacts(id, (questions) => questions.set(id, this.filedSession(id, row)))
        if (!this.publishing) this.publishQueries()
        for (const listener of this.activityListeners) listener(id)
      }),
    )
  }
  /**
   * A session's activity feed entry changed (POD-8048): a declared query that orders by the
   * activity time re-reads that one member, as a row change would make it.
   */
  onActivity(listener: (sessionId: string) => void): () => void {
    this.activityListeners.add(listener)
    return () => this.activityListeners.delete(listener)
  }
  /**
   * A resident session row as the session questions file it (POD-8048): its `lastActiveAt` is the
   * session model's derived `activityAt` (the newer of the record and its activity reading, the
   * one rule every order reads), and while the session runs its agent state is the feed's
   * (`withAgentNow`). The questions are a maintained index that files rows on row
   * events and cannot observe a model field, so the row is filed as a shallow copy for this one
   * filing (as `withLiveReadings` reads `busy`), and `bindActivity` re-files it when the reading
   * moves. The stored row is never written; unread never reads the copy.
   */
  private filedSession(
    id: string,
    row: Readonly<Record<string, unknown>> | undefined,
  ): Readonly<Record<string, unknown>> | undefined {
    if (!row) return row
    const live = this.pool.live
    if (!live) return row
    const entry = live.sessionActivityFeed.get(id)
    let reading: Reading<SessionActivityTime> | undefined = entry
    if (!reading?.known) {
      const topic = live.readingsOf('session.activity').get(id)
      if (topic?.known) reading = topic
    }
    const lastActiveAt = typeof row.lastActiveAt === 'string' ? row.lastActiveAt : null
    const activityAt = sessionActivityAtOf(lastActiveAt, reading)
    const machineOnline =
      typeof row.machineId === 'string' ? live.onlineOf(row.machineId) : undefined
    const now = withAgentNow(row as unknown as SliceSession, entry)
    return now !== (row as unknown) ||
      (activityAt && activityAt !== row.lastActiveAt) ||
      machineOnline !== undefined
      ? { ...now, machineOnline, lastActiveAt: activityAt || row.lastActiveAt }
      : row
  }
  private changeWorktree(id: string, row: Readonly<Record<string, unknown>> | undefined): void {
    const before = this.worktrees.first()
    const key = machinePathKey(id)
    const pathBefore = this.worktrees.path(key)
    this.worktrees.set(id, row)
    if (pathBefore !== this.worktrees.path(key)) this.worktreePathAtoms.get(key)?.reportChanged()
    if (before !== this.worktrees.first()) {
      this.firstWorktreeAtom.reportChanged()
      this.publishTopology({ reset: false, sessions: [] })
    }
  }
  registeredWorktreePath(path: string): string | undefined {
    this.worktreePathAtoms.observe(machinePathKey(path))
    // untracked-read: worktree-path
    return signalledRead(() => this.worktrees.path(path))
  }
  firstWorktreePath(): string | null {
    this.firstWorktreeAtom.reportObserved()
    this.counts.scalarVisits++
    return this.worktrees.first()
  }
  /** Presence is independent of an activity timestamp, including epoch zero. */
  hasSessionWithin(path: string): boolean {
    path = machinePathKey(path)
    const value = this.sessionQuestions().hasWithin(path),
      state = this.sessionPathAtoms.get(path)
    if (state) state.atom.reportObserved()
    else {
      const atom = createAtom(`history.sessionPath:${path}`, undefined, () =>
        this.sessionPathAtoms.delete(path),
      )
      if (atom.reportObserved()) this.sessionPathAtoms.set(path, { atom, value })
    }
    this.counts.scalarVisits++
    return value
  }
  /** The deleted-worktree pane asks for one source-order winner, never its catalogue. */
  workspaceSessionWithin(path: string, preferred: string | null): string | undefined {
    this.observeSession('workspace:within', machinePathKey(path))
    this.counts.scalarVisits++
    return this.sessionQuestions().firstWithin(path, preferred)
  }
  private publishSessionPath(path: string): void {
    const state = this.sessionPathAtoms.get(path)
    if (!state) return
    const value = this.sessionQuestions().hasWithin(path)
    if (value === state.value) return
    state.value = value
    state.atom.reportChanged()
  }
  onTopology(listener: (delta: NavigationTopologyDelta) => void): () => void {
    // Fork the already maintained source roots before its next publication.
    this.sessionQuestions()
    this.topologyListeners.add(listener)
    return () => this.topologyListeners.delete(listener)
  }
  private publishTopology(delta: NavigationTopologyDelta): void {
    for (const listener of this.topologyListeners) listener(delta)
  }
  sessionTopology(id: string): NavigationTopologyDelta['sessions'][number]['after'] {
    const questions = this.sessionQuestions(),
      fact = questions.fact(id)
    return fact && questions.present(id)
      ? { cwd: fact.cwd, issueId: fact.issueId, order: fact.order }
      : undefined
  }
  private updateResident(
    entity: 'issue' | 'session',
    id: string,
    previous?: Readonly<Record<string, unknown>>,
  ): void {
    if (entity === 'issue') this.beginResidentIssueWrite()
    const present = this.pool.tables[entity].has(id)
    if (!present) this.residentOrder[entity].delete(id)
    else if (!this.residentOrder[entity].has(id))
      this.residentOrder[entity].set(id, ++this.residentSequence)
    if (entity === 'issue') {
      if (present) this.residentIssueIds.add(id)
      else this.residentIssueIds.delete(id)
    }
    // At startup the complete source roots are already being installed.
    // Keep insertion/presence bookkeeping here. The incoming batch already
    // seeded facets before slot observers can read them.
    if (this.initialReplacement || (this.bootstrapIssues && entity === 'issue')) return
    // Index stored fields, including painted edits, from the resident slot.
    // A display facade would evaluate companion joins during hydration.
    // biome-ignore format: Keep the call-site inventory tag immediately above its call.
    // untracked-read: reader-resident-maintenance
    const row = present ? (untracked(() => this.pool.tables[entity].get(id)) as | Readonly<Record<string, unknown>> | undefined) : undefined
    if (entity === 'session') this.residents.updateSession(id, row, previous)
    else
      this.residents.apply({
        type: 'update',
        rows: [
          {
            kind: entity,
            id,
            value: row,
          } as RowSourceEvent['rows'][number],
        ],
      })
    if (entity === 'session') {
      this.changeSessionFacts(id, (questions) => {
        if (present) questions.set(id, this.filedSession(id, row))
        else questions.setFacts(id, this.index().sessionQuestionFact(id))
      })
    } else {
      this.changeIssueIdentity(id, (identities) => {
        if (present) identities.set(id, row as Readonly<Record<string, unknown>> | undefined)
        else identities.setFact(id, this.index().issueIdentityFact(id))
      })
      this.changeIssueFacts(id, (questions) => {
        if (present) questions.set(id, row as Readonly<Record<string, unknown>> | undefined)
        else questions.setFacts(id, this.index().issueQuestionFact(id))
      })
      this.publishIssueScope(id)
    }
    this.routeQueryChanges(this.residents.changes)
  }
  private updateRepo(id: string, row: Readonly<Record<string, unknown>> | undefined): void {
    // Repository facets join normalized resident keys when a query asks for
    // them. Keep them current on repository changes, never on issue loads.
    this.residents.apply({
      type: 'update',
      rows: [{ kind: 'repo', id, value: row } as RowSourceEvent['rows'][number]],
    })
    this.routeQueryChanges(this.residents.changes)
    this.changeRepoIdentity(id, typeof row?.prefix === 'string' ? row.prefix : undefined)
  }
  private sessionQuestions(): SessionQuestions {
    const index = this.index()
    if (!this.effectiveSessions || this.effectiveSource !== index) {
      this.effectiveSource = index
      this.effectiveSessions = index.forkSessionQuestions(
        (id) => this.index().sessionCollapsed(id),
        (id) => this.index().sessionOrderKey(id),
      )
    }
    return this.effectiveSessions
  }
  private issueQuestions(): IssueQuestionReader {
    const index = this.index()
    if (this.borrowedIssueQuestions && this.effectiveIssueSource === index)
      return this.borrowedIssueQuestions
    this.borrowedIssueQuestions = undefined
    if (!this.effectiveIssues || this.effectiveIssueSource !== index) {
      this.effectiveIssueSource = index
      this.effectiveIssues = index.forkIssueQuestions()
    }
    return this.effectiveIssues
  }
  private ownIssueQuestions(): IssueQuestions {
    if (this.borrowedIssueQuestions) {
      this.borrowedIssueQuestions = undefined
      this.effectiveIssues = undefined
    }
    this.issueQuestions()
    return this.effectiveIssues!
  }
  private correctCount(entity: 'issue' | 'session', id: string): void {
    const before = this.extras[entity].has(id)
    const extra = this.pool.tables[entity].has(id) && !this.index().known(entity, id)
    if (extra) this.extras[entity].add(id)
    else this.extras[entity].delete(id)
    if (before !== extra) this.observed.get(`count:${entity}`)?.atom.reportChanged()
  }
  private issueIdentities(): IssueIdentityReader {
    const source = this.index()
    if (this.borrowedIssueIdentities && this.effectiveIdentitySource === source)
      return this.borrowedIssueIdentities
    this.borrowedIssueIdentities = undefined
    if (!this.effectiveIssueIdentities || this.effectiveIdentitySource !== source) {
      this.effectiveIdentitySource = source
      const identities = source.forkIssueIdentities()
      this.effectiveIssueIdentities = identities
      // untracked-read: reader-identity-fork
      sideStateUpkeep(() => {
        for (const [id, prefix] of this.repoOverrides) identities.setRepo(id, prefix)
      })
    }
    return this.effectiveIssueIdentities
  }
  private ownIssueIdentities(): IssueIdentities {
    if (this.borrowedIssueIdentities) {
      this.borrowedIssueIdentities = undefined
      this.effectiveIssueIdentities = undefined
    }
    this.issueIdentities()
    return this.effectiveIssueIdentities!
  }
  private beginResidentIssueWrite(): void {
    if (this.publishing) return
    this.unpublishedIssueWrites = true
    // Detach before repo override bookkeeping changes, so alias comparisons
    // still see the previous prefix and never edit the borrowed source.
    if (this.borrowedIssueQuestions) this.ownIssueQuestions()
    if (this.borrowedIssueIdentities) this.ownIssueIdentities()
  }
  /** Exact ID, exact display alias, then a parsed human ref. First demand
   * reads maintained roots; it never seeds references from resident rows. */
  linkedIssueId(identifier: string): string | undefined {
    return this.readIssueIdentity(identifier, false)
  }
  /** A terminal token asks about a human reference, even when an unrelated
   * raw issue ID happens to have the same spelling. */
  issueReferenceId(token: string): string | undefined {
    return this.readIssueIdentity(token, true)
  }
  private readIssueIdentity(identifier: string, referenceOnly: boolean): string | undefined {
    // untracked-read: reader-linked-issue
    return signalledRead(() => {
      const identities = this.issueIdentities()
      const value = referenceOnly
        ? identities.referenceId(identifier)
        : identities.resolve(identifier)
      const question = JSON.stringify([referenceOnly, identifier])
      const state = this.linkedIssueAtoms.get(question)
      if (state) state.atom.reportObserved()
      else {
        const keys = identities.aliasKeys(identifier)
        const prefixes = keys
          .filter((key) => !key.startsWith('#'))
          .map((key) => JSON.parse(key)[0] as string)
        const atom = createAtom(`history.linkedIssue:${identifier}`, undefined, () => {
          this.linkedIssueAtoms.delete(question)
          const remove = (map: Map<string, Set<string>>, key: string) => {
            const ids = map.get(key)
            ids?.delete(question)
            if (!ids?.size) map.delete(key)
          }
          for (const key of keys) remove(this.linkedAliases, key)
          for (const prefix of prefixes) remove(this.linkedPrefixes, prefix)
        })
        if (atom.reportObserved()) {
          this.linkedIssueAtoms.set(question, { atom, value, identifier, referenceOnly })
          const add = (map: Map<string, Set<string>>, key: string) => {
            let ids = map.get(key)
            if (!ids) {
              ids = new Set()
              map.set(key, ids)
            }
            ids.add(question)
          }
          for (const key of keys) add(this.linkedAliases, key)
          for (const prefix of prefixes) add(this.linkedPrefixes, prefix)
        }
      }
      this.counts.scalarVisits++
      return value ?? this.stubIdentity(identities, identifier)
    })
  }
  /**
   * A reference to an issue the device holds only as a stub: the stub knows
   * its repository and number, so a link or chip resolves at once (POD-7088,
   * design "Search and references"). Tracked through the stubs; `#N` alone
   * names no repository and stays unresolved.
   */
  private stubIdentity(identities: IssueIdentityReader, identifier: string): string | undefined {
    if (!this.pool.collections.available) return undefined
    for (const key of identities.aliasKeys(identifier)) {
      if (key.startsWith('#')) continue
      const [prefix, seq] = JSON.parse(key) as [string, string]
      for (const repoId of identities.repoIds(prefix)) {
        const id = this.pool.collections.stubIdAt(repoId, Number(seq))
        if (id !== undefined) return id
      }
    }
    return undefined
  }
  private publishLinkedIssue(question: string): void {
    const state = this.linkedIssueAtoms.get(question)
    if (!state) return
    const identities = this.issueIdentities()
    const value = state.referenceOnly
      ? identities.referenceId(state.identifier)
      : identities.resolve(state.identifier)
    if (value === state.value) return
    state.value = value
    state.atom.reportChanged()
  }
  private publishLinkedAlias(key: string | undefined): void {
    if (key)
      for (const identifier of this.linkedAliases.get(key) ?? [])
        this.publishLinkedIssue(identifier)
  }
  private changeIssueIdentity(id: string, change: (identities: IssueIdentities) => void): void {
    const identities = this.ownIssueIdentities(),
      previous = identities.fact(id)
    const before = identities.factAlias(previous)
    const beforePrefix = previous?.repoId ? identities.repoPrefix(previous.repoId) : undefined
    change(identities)
    this.publishLinkedIssue(JSON.stringify([false, id]))
    this.publishLinkedAlias(before)
    const after = identities.factAlias(identities.fact(id))
    if (after !== before) this.publishLinkedAlias(after)
    const next = identities.fact(id)
    const afterPrefix = next?.repoId ? identities.repoPrefix(next.repoId) : undefined
    if (beforePrefix) this.publishIssuePrefix(beforePrefix)
    if (afterPrefix && afterPrefix !== beforePrefix) this.publishIssuePrefix(afterPrefix)
  }
  private changeRepoIdentity(id: string, prefix: string | undefined): void {
    const previous = this.repoOverrides.get(id)
    if (previous !== prefix) {
      let changed = false
      if (previous) {
        const count = this.repoPrefixCounts.get(previous) ?? 0
        if (count > 1) this.repoPrefixCounts.set(previous, count - 1)
        else {
          this.repoPrefixCounts.delete(previous)
          this.repoPrefixes.splice(this.repoPrefixPosition(previous), 1)
          changed = true
        }
      }
      if (prefix) {
        const count = this.repoPrefixCounts.get(prefix) ?? 0
        this.repoPrefixCounts.set(prefix, count + 1)
        if (count === 0) {
          this.repoPrefixes.splice(this.repoPrefixPosition(prefix), 0, prefix)
          changed = true
        }
      }
      if (changed) {
        this.repoPrefixValue = this.repoPrefixes.join(',')
        this.repoPrefixAtom.reportChanged()
      }
    }
    this.repoOverrides.set(id, prefix)
    const row = omitGone(this.pool.row('repo', id)) as Readonly<Record<string, unknown>> | undefined
    this.residents.apply({ type: 'update', rows: [{ kind: 'repo', id, value: row }] })
    this.routeQueryChanges(this.residents.changes)
    const identities = this.ownIssueIdentities(),
      before = identities.repoPrefix(id)
    const bare = identities.setRepo(id, prefix)
    for (const token of this.sessionReferenceAtoms.keys()) {
      const key = parseSessionRef(token)?.prefix
      if (key === before || key === prefix) this.publishSessionReference(token)
    }
    for (const key of bare) this.publishLinkedAlias(key)
    for (const key of new Set([before, prefix]))
      if (key) {
        for (const question of this.linkedPrefixes.get(key) ?? []) this.publishLinkedIssue(question)
        this.publishIssuePrefix(key)
      }
  }
  private repoPrefixPosition(prefix: string): number {
    let lo = 0,
      hi = this.repoPrefixes.length
    while (lo < hi) {
      const at = (lo + hi) >>> 1
      if (this.repoPrefixes[at]! < prefix) lo = at + 1
      else hi = at
    }
    return lo
  }
  /** Registered resident repo prefixes, including repos with no issues.
   * Membership is filed with the existing addressed identity facts. */
  repositoryPrefixKey(): string {
    this.repoPrefixAtom.reportObserved()
    this.counts.scalarVisits++
    return this.repoPrefixValue
  }
  /** One prefix's maintained membership: terminal links require a live issue;
   * inbox references also admit deleted issue identities. No catalog demand. */
  hasIssuePrefix(prefix: string, includeDeleted = false): boolean {
    const key = JSON.stringify([includeDeleted, prefix])
    const value = this.issueIdentities().hasPrefix(prefix, includeDeleted),
      state = this.issuePrefixAtoms.get(key)
    if (state) state.atom.reportObserved()
    else {
      const atom = createAtom(`history.issuePrefix:${key}`, undefined, () =>
        this.issuePrefixAtoms.delete(key),
      )
      if (atom.reportObserved())
        this.issuePrefixAtoms.set(key, { atom, value, prefix, includeDeleted })
    }
    this.counts.scalarVisits++
    if (value || !this.pool.collections.available) return value
    // Issues the device holds only as stubs still count (POD-7088).
    return this.issueIdentities()
      .repoIds(prefix)
      .some((repoId) => this.pool.collections.hasStubIn(repoId, includeDeleted))
  }
  private publishIssuePrefix(prefix: string): void {
    for (const includeDeleted of [false, true]) {
      const state = this.issuePrefixAtoms.get(JSON.stringify([includeDeleted, prefix]))
      if (!state) continue
      const value = this.issueIdentities().hasPrefix(prefix, includeDeleted)
      if (state.value === value) continue
      state.value = value
      state.atom.reportChanged()
    }
  }
  private referenceKeys(ref: string): string[] {
    const prefix = parseSessionRef(ref)?.prefix
    if (!prefix) return []
    return [
      directSessionReferenceKey(ref)!,
      ...this.issueIdentities()
        .repoIds(prefix)
        .map((id) => referenceKey(id, ref)!),
    ]
  }
  private releaseReference(ref: string): void {
    for (const key of this.sessionReferenceAtoms.get(ref)?.keys ?? []) {
      const tokens = this.referenceTokens.get(key)
      tokens?.delete(ref)
      if (!tokens?.size) this.referenceTokens.delete(key)
    }
    this.sessionReferenceAtoms.delete(ref)
  }
  private referenceWinner(ref: string, questions: SessionQuestions): string | undefined {
    const parsed = parseSessionRef(ref)
    if (!parsed) return undefined
    const ids = this.issueIdentities().repoIds(parsed.prefix)
    let first = questions.referenceId(directSessionReferenceKey(ref)!)
    for (const repoId of ids) {
      const id = questions.referenceId(referenceKey(repoId, ref)!)
      if (
        id &&
        (first === undefined ||
          this.index().sessionOrderKey(id) < this.index().sessionOrderKey(first))
      )
        first = id
    }
    return first
  }
  sessionReferenceId(ref: string): string | undefined {
    // untracked-read: reader-session-reference
    return signalledRead(() => {
      const questions = this.sessionQuestions(),
        before = questions.visits,
        value = this.referenceWinner(ref, questions)
      this.counts.scalarVisits += questions.visits - before
      const state = this.sessionReferenceAtoms.get(ref)
      if (state) state.atom.reportObserved()
      else {
        const atom = createAtom(`history.sessionReference:${ref}`, undefined, () =>
          this.releaseReference(ref),
        )
        if (atom.reportObserved()) {
          const keys = this.referenceKeys(ref)
          this.sessionReferenceAtoms.set(ref, {
            atom,
            value,
            ready: this.index().version > 0,
            keys,
          })
          for (const key of keys) {
            let tokens = this.referenceTokens.get(key)
            if (!tokens) {
              tokens = new Set()
              this.referenceTokens.set(key, tokens)
            }
            tokens.add(ref)
          }
        }
      }
      return value
    })
  }
  linkedSessionId(identifier: string): string | undefined {
    this.observeSession('presence', identifier)
    const present = this.sessionQuestions().fact(identifier) !== undefined
    if (present && !this.collapsed(identifier)) return identifier
    const ref = identifier.trim()
    return parseSessionRef(ref) ? this.sessionReferenceId(ref) : undefined
  }
  private publishSessionReference(ref: string | undefined): void {
    if (!ref) return
    const state = this.sessionReferenceAtoms.get(ref)
    if (!state) {
      for (const token of [...(this.referenceTokens.get(ref) ?? [])])
        this.publishSessionReference(token)
      return
    }
    const keys = this.referenceKeys(ref)
    if (keys.length !== state.keys.length || keys.some((key, at) => state.keys[at] !== key)) {
      for (const key of state.keys) {
        const tokens = this.referenceTokens.get(key)
        tokens?.delete(ref)
        if (!tokens?.size) this.referenceTokens.delete(key)
      }
      state.keys = keys
      for (const key of keys) {
        let tokens = this.referenceTokens.get(key)
        if (!tokens) {
          tokens = new Set()
          this.referenceTokens.set(key, tokens)
        }
        tokens.add(ref)
      }
    }
    const value = this.referenceWinner(ref, this.sessionQuestions())
    const ready = this.index().version > 0
    if (value === state.value && ready === state.ready) return
    state.value = value
    state.ready = ready
    state.atom.reportChanged()
  }
  private sourceOnly(question: ReaderQuestion): boolean {
    return (
      question.kind === 'issueMentionMatches' ||
      question.kind === 'mobileIssueTargets' ||
      question.kind === 'spawnIssues' ||
      (question.kind === 'commandIssueSessions' &&
        (question.archived !== undefined || question.includeShells !== undefined))
    )
  }
  private includes(question: ReaderQuestion, id: string): boolean {
    this.counts.membershipChecks++
    if (question.kind === 'residentIssues') return this.residentIssueIds.has(id)
    if (!this.sourceOnly(question) && this.pool.tables[questionEntity(question)].has(id))
      return this.residents.contains(question, id)
    return this.index().readerContains(question, id)
  }
  /** Addressed predicate membership; no identity answer is enumerated. */
  has(question: ReaderQuestion, id: string): boolean {
    return this.includes(question, id)
  }
  /** Gesture-local order of a named resident slot, matching table insertion
   * ties without iterating the table to discover that slot's position. */
  residentInsertionOrder(entity: 'issue' | 'session', id: string): number | undefined {
    return this.residentOrder[entity].get(id)
  }
  /** Ancestor scope follows only its four visibility bits, never its title or
   * other presentation fields. Resident writes shadow the source by address. */
  issueScope(id: string): IssueScopeFacts | undefined {
    // untracked-read: reader-issue-scope
    return signalledRead(() => {
      const value = this.issueScopeValue(id)
      const state = this.issueScopeAtoms.get(id)
      if (!state) {
        const atom = createAtom(`history.issueScope:${id}`, undefined, () =>
          this.issueScopeAtoms.delete(id),
        )
        if (atom.reportObserved())
          this.issueScopeAtoms.set(id, { atom, bits: this.scopeBits(value) })
      } else state.atom.reportObserved()
      return value
    })
  }
  private issueScopeValue(id: string): IssueScopeFacts | undefined {
    if (this.residentIssueIds.has(id)) return this.residents.issueScope(id)
    const indexed = this.index().issueScope(id)
    if (indexed !== undefined || !this.pool.collections.available) return indexed
    // The four bits are stub fields: an issue the device holds only as a
    // stub still answers (POD-7088), an absent one stays undefined.
    const stub = this.pool.collections.stubOf(id)
    return stub === undefined
      ? undefined
      : {
          draft: Boolean(stub.isDraftVessel),
          deleted: Boolean(stub.deletedAt),
          archived: Boolean(stub.archived),
          agent: stub.audience === 'agent',
        }
  }
  private scopeBits(value: IssueScopeFacts | undefined): number {
    return value === undefined
      ? -1
      : Number(value.draft) |
          (Number(value.deleted) << 1) |
          (Number(value.archived) << 2) |
          (Number(value.agent) << 3)
  }
  private publishIssueScope(id: string): void {
    const state = this.issueScopeAtoms.get(id)
    if (!state) return
    const bits = this.scopeBits(this.issueScopeValue(id))
    if (bits === state.bits) return
    state.bits = bits
    state.atom.reportChanged()
  }
  /** Maintained own-session concern counts. A close asks for this key only;
   * neither first demand nor repeated clicks construct a history roster. */
  issueCloseCounts(id: string): IssueCloseMemberCounts {
    const value = this.sessionQuestions().issueCloseCounts(id)
    const state = this.issueCloseAtoms.get(id)
    if (state) state.atom.reportObserved()
    else {
      const atom = createAtom(`history.issueClose:${id}`, undefined, () =>
        this.issueCloseAtoms.delete(id),
      )
      if (atom.reportObserved()) this.issueCloseAtoms.set(id, { atom, value })
    }
    this.counts.scalarVisits++
    return value
  }
  private publishIssueClose(id: string): void {
    const state = this.issueCloseAtoms.get(id)
    if (!state) return
    const value = this.sessionQuestions().issueCloseCounts(id)
    if (value.offers === state.value.offers && value.working === state.value.working) return
    state.value = value
    state.atom.reportChanged()
  }
  private changeSessionFacts(id: string, change: (questions: SessionQuestions) => void): void {
    const questions = this.sessionQuestions(),
      previous = questions.fact(id)
    const before = previous?.issueId,
      beforeRef = previous?.referenceKey
    const beforePresent = previous !== undefined
    const beforeVisible = questions.present(id)
    change(questions)
    const next = questions.fact(id)
    const afterVisible = questions.present(id)
    if (
      previous?.activity !== next?.activity ||
      previous?.archived !== next?.archived ||
      beforePresent !== (next !== undefined)
    )
      this.routeQuery('session:recent', id)
    if (
      previous?.machineId !== next?.machineId ||
      previous?.createdAt !== next?.createdAt ||
      previous?.order !== next?.order ||
      beforeVisible !== afterVisible
    ) {
      if (previous?.machineId) this.routeQuery(`machine:${previous.machineId}`, id)
      if (next?.machineId) this.routeQuery(`machine:${next.machineId}`, id)
    }
    if (beforeVisible !== afterVisible) this.routeQuery('setup:count', id)
    if (
      beforeVisible !== afterVisible ||
      previous?.activity !== next?.activity ||
      previous?.agentKind !== next?.agentKind ||
      previous?.setupOrder !== next?.setupOrder
    )
      this.routeQuery('setup:agent', id)
    this.publishSessionActivity(previous, beforeVisible, next, afterVisible)
    if (beforePresent !== (next !== undefined))
      this.sessionAtoms.get(`presence:${id}`)?.reportChanged()
    if (previous?.agentKind !== next?.agentKind)
      this.sessionAtoms.get(`agentKind:${id}`)?.reportChanged()
    if (previous?.archived !== next?.archived)
      this.sessionAtoms.get(`archived:${id}`)?.reportChanged()
    const after = next?.issueId
    const afterRef = next?.referenceKey
    if (
      beforeVisible !== afterVisible ||
      before !== after ||
      previous?.closeOffers !== next?.closeOffers ||
      previous?.closeWorking !== next?.closeWorking
    ) {
      if (before) this.publishIssueClose(before)
      if (after && after !== before) this.publishIssueClose(after)
    }
    if (
      beforeVisible !== afterVisible ||
      beforeRef !== afterRef ||
      previous?.order !== next?.order
    ) {
      this.publishSessionReference(beforeRef)
      if (afterRef !== beforeRef) this.publishSessionReference(afterRef)
    }
    if (
      this.sessionPathAtoms.size &&
      (beforeVisible !== afterVisible || previous?.cwd !== next?.cwd)
    ) {
      const paths = new Set<string>()
      for (const cwd of [previous?.cwd, next?.cwd]) {
        if (cwd === undefined) continue
        for (const root of sessionActivityRoots(cwd)) paths.add(root)
      }
      for (const path of paths) this.publishSessionPath(path)
    }
    if (this.topologyListeners.size) {
      if (
        beforeVisible !== afterVisible ||
        (beforeVisible &&
          afterVisible &&
          (previous?.cwd !== next?.cwd ||
            previous?.issueId !== next?.issueId ||
            previous?.order !== next?.order))
      )
        this.publishTopology({
          reset: false,
          sessions: [
            {
              id,
              before:
                previous && beforeVisible
                  ? { cwd: previous.cwd, issueId: previous.issueId, order: previous.order }
                  : undefined,
              after:
                next && afterVisible
                  ? { cwd: next.cwd, issueId: next.issueId, order: next.order }
                  : undefined,
            },
          ],
        })
    }
  }
  /** Activity observers subscribe to declared path keys. A session write
   * invalidates its old/new exact path and ancestors, using the same atom
   * registry as presence/order; it never revisits a query's root catalog. */
  private publishSessionActivity(
    before: SessionQuestionFacts | undefined,
    beforeVisible: boolean,
    after: SessionQuestionFacts | undefined,
    afterVisible: boolean,
  ): void {
    const at = (value: SessionQuestionFacts | undefined) => Date.parse(value?.activity ?? '') || 0
    const allActivityChanged =
      beforeVisible !== afterVisible || before?.cwd !== after?.cwd || at(before) !== at(after)
    const agentActivityChanged =
      allActivityChanged || (before?.agentKind === 'shell') !== (after?.agentKind === 'shell')
    const workspaceChanged =
      beforeVisible !== afterVisible ||
      before?.cwd !== after?.cwd ||
      before?.archived !== after?.archived ||
      before?.order !== after?.order
    if (!allActivityChanged && !agentActivityChanged && !workspaceChanged) return
    const keys = new Set<string>()
    const add = (value: SessionQuestionFacts | undefined, visible: boolean) => {
      if (!value || !visible) return
      if (workspaceChanged) {
        keys.add(`workspace:within:${machinePathKey(value.cwd)}`)
        for (const ancestor of machinePathAncestors(value.cwd))
          keys.add(`workspace:within:${machinePathKey(ancestor)}`)
      }
      if (!agentActivityChanged) return
      const roots = sessionActivityRoots(value.cwd)
      for (const kind of value.agentKind === 'shell' ? ['all'] : ['all', 'agents']) {
        if (kind === 'all' && !allActivityChanged) continue
        keys.add(`activity:${kind}:exact:${machinePathKey(value.cwd)}`)
        for (const root of roots) keys.add(`activity:${kind}:within:${root}`)
      }
    }
    add(before, beforeVisible)
    add(after, afterVisible)
    for (const key of keys) this.sessionAtoms.get(key)?.reportChanged()
  }
  /** Raw parent edges count archived/deleted children, with only stage=done
   * contributing to the completed count, matching the issue close contract.
   * A pool that reads a device store answers from the stubs, for all history,
   * and LOADING until they (or the parent's tree) are complete (POD-7088,
   * design "Counts"); the rows in memory are not all history. */
  issueChildCounts(id: string): IssueChildCounts | typeof LOADING {
    if (this.pool.collections.available) return this.pool.collections.childCounts(id)
    const value = this.issueQuestions().childCounts(id),
      state = this.issueChildAtoms.get(id)
    if (state) state.atom.reportObserved()
    else {
      const atom = createAtom(`history.issueChildren:${id}`, undefined, () =>
        this.issueChildAtoms.delete(id),
      )
      if (atom.reportObserved()) this.issueChildAtoms.set(id, { atom, value })
    }
    this.counts.scalarVisits++
    return value
  }
  private publishIssueChildren(id: string): void {
    const state = this.issueChildAtoms.get(id)
    if (!state) return
    const value = this.issueQuestions().childCounts(id)
    if (
      value.childCount === state.value.childCount &&
      value.childDoneCount === state.value.childDoneCount
    )
      return
    state.value = value
    state.atom.reportChanged()
  }
  private changeIssueFacts(id: string, change: (questions: IssueQuestions) => void): void {
    const questions = this.ownIssueQuestions(),
      previous = questions.fact(id),
      before = previous?.parentId
    change(questions)
    const next = questions.fact(id),
      after = next?.parentId
    if (before) this.publishIssueChildren(before)
    if (after && after !== before) this.publishIssueChildren(after)
    if (previous?.containment !== next?.containment) {
      const paths = new Set([previous?.containment?.path, next?.containment?.path])
      const questions = new Set<string>()
      for (const path of paths)
        if (path)
          for (const cwd of this.containingIssuePaths.get(machinePathKey(path)) ?? [])
            questions.add(cwd)
      for (const cwd of questions) this.publishContainingIssue(cwd)
    }
  }
  /** One live issue for a file's path: longest containing root, then the
   * smallest sequence and that root's source insertion order. */
  containingIssueId(cwd: string): string | undefined {
    // untracked-read: reader-containing-issue
    return signalledRead(() => {
      cwd = machinePathKey(cwd)
      const value = this.issueQuestions().containingIssueId(cwd),
        state = this.containingIssueAtoms.get(cwd)
      if (state) state.atom.reportObserved()
      else {
        const paths = new Set([machinePathKey(cwd)])
        if (machinePathSeparator(cwd) === '\\') {
          for (const ancestor of machinePathAncestors(cwd)) paths.add(machinePathKey(ancestor))
        } else
          for (let at = cwd.indexOf('/'); at >= 0; at = cwd.indexOf('/', at + 1)) {
            paths.add(cwd.slice(0, at))
            paths.add(cwd.slice(0, at + 1))
          }
        const atom = createAtom(`history.containingIssue:${cwd}`, undefined, () => {
          this.containingIssueAtoms.delete(cwd)
          for (const path of paths) {
            const questions = this.containingIssuePaths.get(machinePathKey(path))
            questions?.delete(cwd)
            if (!questions?.size) this.containingIssuePaths.delete(machinePathKey(path))
          }
        })
        if (atom.reportObserved()) {
          this.containingIssueAtoms.set(cwd, { atom, value })
          for (const path of paths) {
            let questions = this.containingIssuePaths.get(machinePathKey(path))
            if (!questions) {
              questions = new Set()
              this.containingIssuePaths.set(machinePathKey(path), questions)
            }
            questions.add(cwd)
          }
        }
      }
      this.counts.scalarVisits++
      return value
    })
  }
  private publishContainingIssue(cwd: string): void {
    const state = this.containingIssueAtoms.get(cwd)
    if (!state) return
    const value = this.issueQuestions().containingIssueId(cwd)
    if (state.value === value) return
    state.value = value
    state.atom.reportChanged()
  }
  private updateIdentity(key: string, result: IdentityResult, id: string): void {
    const before = result.answer.has(id),
      after = this.includes(result.question, id)
    if (before === after) return
    if (after) this.addIdentity(result, id)
    else result.answer.delete(id)
    this.observed.get(key)?.atom.reportChanged()
  }
  private addIdentity(result: IdentityResult, id: string): void {
    const order =
      questionEntity(result.question) === 'session'
        ? id
        : String(result.nextOrder++).padStart(16, '0')
    result.answer.set(id, order, id)
  }
  private identityResult(question: ReaderQuestion, source: DeviceQueries): IdentityResult {
    const result = { question, source, answer: createKeyedAnswer<string>(), nextOrder: 0 }
    for (const id of this.initialIds(question, source)) this.addIdentity(result, id)
    return result
  }
  private index(): DeviceQueries {
    return this.source()
  }
  private routeQuery(route: string, id: string): void {
    for (const key of this.queryRoutes.get(route) ?? []) {
      let ids = this.dirtyQueries.get(key)
      if (!ids) {
        ids = new Set()
        this.dirtyQueries.set(key, ids)
      }
      ids.add(id)
    }
  }
  private routeQueryChanges(changes: ReadonlyMap<string, ReadonlySet<string>>): void {
    for (const [route, ids] of changes) for (const id of ids) this.routeQuery(route, id)
  }
  private unrouteQuery(key: string, state: { keys: readonly string[] }): void {
    // untracked-read: reader-unroute-query
    sideStateUpkeep(() => {
      for (const route of state.keys) {
        const keys = this.queryRoutes.get(route)
        keys?.delete(key)
        if (!keys?.size) this.queryRoutes.delete(route)
      }
      if (!this.queryRoutes.size) this.releaseReaderChanges()
    })
  }
  private refileQuery(key: string, state: WatchedQuestion, index: DeviceQueries): void {
    this.unrouteQuery(key, state)
    state.keys = [...new Set(state.routes(index))]
    this.registerRoutes(key, state.keys)
  }
  private registerRoutes(key: string, routes: readonly string[]): void {
    const index = this.index()
    this.sourceSeen ??= index
    if (!this.stopResidentChanges) this.stopResidentChanges = this.residents.watchChanges()
    if (this.readerChangeSource !== index) {
      this.stopReaderChanges?.()
      this.readerChangeSource = index
      this.stopReaderChanges = index.watchReaderChanges()
    }
    // untracked-read: reader-register-routes
    sideStateUpkeep(() => {
      for (const route of routes) {
        let keys = this.queryRoutes.get(route)
        if (!keys) {
          keys = new Set()
          this.queryRoutes.set(route, keys)
        }
        keys.add(key)
      }
    })
  }
  private releaseReaderChanges(): void {
    this.stopReaderChanges?.()
    this.stopResidentChanges?.()
    this.stopReaderChanges = this.stopResidentChanges = undefined
    this.readerChangeSource = undefined
  }
  private publishQueries(reset = false, companionChanged = false): void {
    const index = this.index()
    const keys = reset
      ? new Set([...this.observed.keys(), ...this.questionMembers.keys()])
      : this.dirtyQueries.keys()
    for (const key of keys) {
      const members = this.questionMembers.get(key)
      if (members) {
        if (reset || companionChanged) {
          this.unrouteQuery(key, members)
          members.keys = this.questionRoutesFor(members.question, index)
          this.registerRoutes(key, members.keys)
          for (const listener of [...members.listeners]) listener(undefined)
        } else
          for (const id of this.dirtyQueries.get(key) ?? [])
            for (const listener of members.listeners) listener(id)
      }
      const state = this.observed.get(key)
      if (!state) continue
      this.counts.revisionChecks++
      const version = state.revision(index)
      const result = this.identities.get(key)
      const joined =
        result?.question.kind === 'sessionReference' ||
        (result?.question.kind === 'boardIssues' && !!result.question.projectPaths?.length)
      if (
        result &&
        (reset ||
          result.source !== index ||
          (joined && companionChanged && state.version !== version))
      ) {
        this.identities.set(key, this.identityResult(result.question, index))
        state.atom.reportChanged()
      } else if (result) {
        for (const id of this.dirtyQueries.get(key) ?? []) this.updateIdentity(key, result, id)
      } else if (state.version !== version || reset) state.atom.reportChanged()
      state.version = version
      // Companion joins can change the concrete repo/ref revision keys.
      if (reset || companionChanged) this.refileQuery(key, state, index)
    }
    this.dirtyQueries.clear()
  }
  private questionRoutesFor(question: ReaderQuestion, index: DeviceQueries): readonly string[] {
    return [
      ...new Set([
        ...index.readerRevisionKeys(question),
        ...(this.sourceOnly(question) ? [] : this.residents.revisionKeys(question)),
      ]),
    ]
  }
  /** Opening-owned results subscribe without entering the shared result registry. */
  onQuestionMembers(
    question: ReaderQuestion,
    listener: (id: string | undefined) => void,
  ): () => void {
    // untracked-read: reader-on-question-members
    return sideStateUpkeep(() => {
      const questionKey = JSON.stringify(question)
      // Source-only projections and identity readers ask the same revision
      // question. Share its existing routes rather than registering them twice.
      const key = this.sourceOnly(question) ? questionKey : `members:${questionKey}`
      const observed = this.observed.get(key)
      let state = this.questionMembers.get(key)
      if (!state) {
        state = {
          question,
          keys: observed?.keys ?? this.questionRoutesFor(question, this.index()),
          listeners: new Set(),
        }
        this.questionMembers.set(key, state)
        if (!observed) this.registerRoutes(key, state.keys)
      }
      state.listeners.add(listener)
      return () => {
        state.listeners.delete(listener)
        if (!state.listeners.size) {
          this.questionMembers.delete(key)
          if (!this.observed.has(key)) {
            this.unrouteQuery(key, state)
            this.dirtyQueries.delete(key)
          }
        }
      }
    })
  }
  private watch(
    key: string,
    revision: (index: DeviceQueries) => number,
    routes: (index: DeviceQueries) => readonly string[],
  ): DeviceQueries {
    const index = this.index()
    let state = this.observed.get(key)
    const created = state === undefined
    if (!state) {
      state = {
        atom: createAtom(`history.${key}`, undefined, () => {
          const state = this.observed.get(key)
          this.observed.delete(key)
          this.identities.delete(key)
          if (state && !this.questionMembers.has(key)) {
            this.unrouteQuery(key, state)
            this.dirtyQueries.delete(key)
          }
        }),
        version: revision(index),
        revision,
        routes,
        keys: [],
      }
      this.observed.set(key, state)
    }
    if (!state.atom.reportObserved() && created) {
      this.observed.delete(key)
    } else if (created) this.refileQuery(key, state, index)
    return index
  }
  private publicationTopologyBefore:
    | Map<string, NavigationTopologyDelta['sessions'][number]['before']>
    | undefined
  /** Keep the named before facts before table observers can adopt a freshly
   * replaced source root. This is publication input, released at publish. */
  beginPublication(event: RowSourceEvent, options?: { readonly bootstrap?: boolean }): void {
    this.publishing = true
    if (
      options?.bootstrap &&
      !this.sessionBootstrapStarted &&
      event.rows.some((row) => row.kind === 'session' && row.value !== undefined)
    ) {
      this.sessionBootstrapStarted = true
      this.sessionQuestions().beginBootstrap()
    }
    for (const record of event.rows)
      if (
        (record.kind === 'issue' || record.kind === 'session') &&
        record.sourcePosition !== undefined &&
        record.value !== undefined
      ) {
        this.residentOrder[record.kind].set(record.id, record.sourcePosition)
        this.residentSequence = Math.max(this.residentSequence, record.sourcePosition)
      }
    this.initialReplacement = this.sourceSeen === undefined && event.type === 'replace'
    this.bootstrapIssues =
      options?.bootstrap === true &&
      event.type === 'update' &&
      !this.unpublishedIssueWrites &&
      event.rows.every((row) => row.kind === 'issue')
    // Freeze the before roots before the source changes. The first ordinary
    // update must still compare the old and new parent/alias facts correctly.
    if (!this.bootstrapIssues) {
      if (this.borrowedIssueQuestions) this.ownIssueQuestions()
      if (this.borrowedIssueIdentities) this.ownIssueIdentities()
    }
    if (this.initialReplacement || this.bootstrapIssues) {
      this.residents.apply(event)
      this.routeQueryChanges(this.residents.changes)
    }
    this.publicationTopologyBefore = undefined
    if (
      !this.topologyListeners.size ||
      !this.effectiveSessions ||
      (event.type !== 'replace' &&
        (this.sourceSeen === undefined || this.sourceSeen === this.index()))
    )
      return
    const before = new Map<string, NavigationTopologyDelta['sessions'][number]['before']>()
    for (const row of event.rows)
      if (row.kind === 'session' && !before.has(row.id)) {
        const fact = this.effectiveSessions.fact(row.id)
        before.set(
          row.id,
          fact && this.effectiveSessions.present(row.id)
            ? { cwd: fact.cwd, issueId: fact.issueId, order: fact.order }
            : undefined,
        )
      }
    this.publicationTopologyBefore = before
  }
  /** Seal the same query indexes in slices before the full pool is published. */
  *finishBootstrap(): Iterable<() => unknown> {
    const sessions = this.effectiveSessions
    if (!sessions) return
    for (const finish of sessions.finishBootstrap()) {
      if (this.effectiveSessions !== sessions) return
      yield finish
    }
  }
  /** Borrow current read-only roots without forking between bounded batches.
   * Forks would force the source to copy its AVL paths again for the next batch. */
  adoptBootstrapIssues(): void {
    if (!this.bootstrapIssues) return
    const index = this.index()
    this.effectiveIssueSource = index
    this.effectiveIssues = undefined
    this.borrowedIssueQuestions = index.borrowIssueQuestions()
    this.effectiveIdentitySource = index
    this.effectiveIssueIdentities = undefined
    this.borrowedIssueIdentities = index.borrowIssueIdentities()
  }
  publish(event: RowSourceEvent): void {
    const index = this.index()
    const initial = this.sourceSeen === undefined
    const initialReplacement = this.initialReplacement
    this.initialReplacement = false
    const fresh = !initial && this.sourceSeen !== index
    this.sourceSeen = index
    // A replacement carries every new identity. Compare those addressed
    // records against the prior persistent roots before forking the new roots;
    // new IDs have no before fact and remain first sight.
    const beforeReplacement =
      this.publicationTopologyBefore ??
      new Map<string, NavigationTopologyDelta['sessions'][number]['before']>()
    const captured = this.publicationTopologyBefore !== undefined
    this.publicationTopologyBefore = undefined
    if (
      !captured &&
      (event.type === 'replace' || fresh) &&
      this.topologyListeners.size &&
      this.effectiveSessions
    )
      for (const row of event.rows)
        if (row.kind === 'session' && !beforeReplacement.has(row.id)) {
          const fact = this.effectiveSessions.fact(row.id)
          beforeReplacement.set(
            row.id,
            fact && this.effectiveSessions.present(row.id)
              ? { cwd: fact.cwd, issueId: fact.issueId, order: fact.order }
              : undefined,
          )
        }
    for (const row of event.rows)
      if (row.kind === 'worktree')
        this.changeWorktree(row.id, row.value as Readonly<Record<string, unknown>> | undefined)
    if (this.bootstrapIssues) {
      // These small registries contain observed questions only. Their cached
      // answers still describe the previous roots and publish real changes.
      for (const id of this.issueChildAtoms.keys()) this.publishIssueChildren(id)
      for (const cwd of this.containingIssueAtoms.keys()) this.publishContainingIssue(cwd)
      for (const id of this.linkedIssueAtoms.keys()) this.publishLinkedIssue(id)
      for (const state of this.issuePrefixAtoms.values()) this.publishIssuePrefix(state.prefix)
    }
    if (event.type === 'replace' || fresh) {
      this.borrowedIssueQuestions = undefined
      this.borrowedIssueIdentities = undefined
      this.effectiveSource = index
      this.effectiveSessions = index.forkSessionQuestions(
        (id) => this.index().sessionCollapsed(id),
        (id) => this.index().sessionOrderKey(id),
      )
      this.effectiveIssueSource = index
      this.effectiveIssues = index.forkIssueQuestions()
      this.effectiveIdentitySource = index
      this.effectiveIssueIdentities = index.forkIssueIdentities()
      for (const [id, prefix] of this.repoOverrides)
        this.effectiveIssueIdentities.setRepo(id, prefix)
      if (!initialReplacement)
        for (const id of residentIds(this.pool, 'issue')) this.updateResident('issue', id)
      for (const id of residentIds(this.pool, 'session')) {
        if (initialReplacement) {
          // The fork already contains every resident session. A saved/live
          // activity reading can rank one differently; file only that override.
          // untracked-read: reader-startup-activity
          const row = untracked(() => this.pool.tables.session.get(id)) as
            | Readonly<Record<string, unknown>>
            | undefined
          const filed = this.filedSession(id, row)
          if (filed !== row) this.effectiveSessions.set(id, filed)
        } else this.updateResident('session', id)
      }
      for (const entity of ['issue', 'session'] as const) {
        this.extras[entity].clear()
        for (const id of residentIds(this.pool, entity)) this.correctCount(entity, id)
      }
    } else {
      const delta = index.changes(event)
      const flipped = new Set<string>()
      for (const [entity, id] of delta.flips)
        if (entity === 'session') {
          flipped.add(id)
          this.changeSessionFacts(id, (questions) => questions.visibilityChanged(id))
        }
      for (const [entity, id] of delta.orders)
        if (entity === 'session' && !flipped.has(id))
          this.changeSessionFacts(id, (questions) => questions.orderChanged(id))
    }
    // A repo keeps a stable field facade. Replacing its fields does not
    // produce a map-slot event, so refresh these addressed identities for a
    // replacement too, before publishing the new source's reference answers.
    for (const id of index.issueIdentityRepoChanges(event)) {
      // untracked-read: reader-repo-identity
      const row = untracked(() => omitGone(this.pool.row('repo', id))) as
        | Readonly<Record<string, unknown>>
        | undefined
      this.updateRepo(id, row)
    }
    // Replacement counts were rebuilt from residents above. Observed identity
    // answers are rebuilt below from the new source catalog. Updating every
    // member here would construct an answer that is immediately discarded.
    for (const row of event.rows)
      if (row.kind === 'issue' || row.kind === 'session') {
        if (event.type !== 'replace' && !fresh) {
          this.correctCount(row.kind, row.id)
        }
        if (row.kind === 'session' && !this.pool.tables.session.has(row.id))
          this.changeSessionFacts(row.id, (questions) =>
            questions.setFacts(row.id, index.sessionQuestionFact(row.id)),
          )
        if (row.kind === 'issue') {
          if (!this.pool.tables.issue.has(row.id)) {
            this.changeIssueIdentity(row.id, (identities) =>
              identities.setFact(row.id, index.issueIdentityFact(row.id)),
            )
            this.changeIssueFacts(row.id, (questions) =>
              questions.setFacts(row.id, index.issueQuestionFact(row.id)),
            )
          }
          this.publishIssueScope(row.id)
        }
      }
    if (initial && event.type !== 'replace' && !fresh)
      for (const ref of this.sessionReferenceAtoms.keys()) this.publishSessionReference(ref)
    if (event.type === 'replace' || fresh) {
      for (const id of this.issueScopeAtoms.keys()) this.publishIssueScope(id)
      for (const id of this.issueCloseAtoms.keys()) this.publishIssueClose(id)
      for (const id of this.issueChildAtoms.keys()) this.publishIssueChildren(id)
      for (const cwd of this.containingIssueAtoms.keys()) this.publishContainingIssue(cwd)
      for (const id of this.linkedIssueAtoms.keys()) this.publishLinkedIssue(id)
      for (const state of this.issuePrefixAtoms.values()) this.publishIssuePrefix(state.prefix)
      for (const ref of this.sessionReferenceAtoms.keys()) this.publishSessionReference(ref)
      for (const path of this.sessionPathAtoms.keys()) this.publishSessionPath(path)
      const sessions: NavigationTopologyDelta['sessions'][number][] = []
      for (const [id, before] of beforeReplacement) {
        const after = this.sessionTopology(id)
        if (
          before?.cwd !== after?.cwd ||
          before?.issueId !== after?.issueId ||
          before?.order !== after?.order
        )
          sessions.push({ id, before, after })
      }
      this.publishTopology({ reset: true, sessions })
    }
    this.routeQueryChanges(index.readerChanges())
    this.publishQueries(
      event.type === 'replace' || fresh,
      event.rows.some((row) => row.kind === 'repo' || row.kind === 'worktree'),
    )
    this.publishing = false
    this.bootstrapIssues = false
    if (event.type === 'replace' || fresh) {
      for (const atom of this.sessionAtoms.values()) atom.reportChanged()
    } else {
      const delta = index.changes(event)
      for (const [entity, id] of delta.flips)
        if (entity === 'session') this.sessionAtoms.get(`collapsed:${id}`)?.reportChanged()
      for (const [entity, id] of delta.orders)
        if (entity === 'session') this.sessionAtoms.get(`order:${id}`)?.reportChanged()
    }
    if (event.type === 'replace' || fresh) {
      const listeners = [...this.memberListeners.values()].flatMap((value) => [...value])
      for (const listener of listeners) listener(undefined)
    } else {
      for (const [relation, owner, member] of index.changes(event).buckets)
        for (const listener of [...(this.memberListeners.get(`${relation}:${owner}`) ?? [])])
          listener(member)
    }
    for (const listener of [...this.listeners]) listener(event)
  }
  onChange(listener: (event: RowSourceEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  /** A declared relation's keyed membership deltas, without waking every
   * other owner's query when a member moves. */
  onMembers(
    entity: 'issue' | 'session',
    owner: string,
    relation: string,
    listener: (id: string | undefined) => void,
  ): () => void {
    // untracked-read: reader-on-members
    return sideStateUpkeep(() => {
      const key = `${entity}.${relation}:${owner}`
      let listeners = this.memberListeners.get(key)
      if (!listeners) {
        listeners = new Set()
        this.memberListeners.set(key, listeners)
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (!listeners.size) this.memberListeners.delete(key)
      }
    })
  }
  /** Addressed membership in the source's declared relation. Maintenance
   * callers pair this with onMembers, rather than enumerating the bucket. */
  hasMember(entity: 'issue' | 'session', owner: string, relation: string, id: string): boolean {
    return this.index().relations.members(entity, owner, relation).has(id)
  }
  ids(question: ReaderQuestion): string[] {
    const key = JSON.stringify(question)
    const index = this.watch(
      key,
      (value) =>
        question.kind === 'headerRecentSession'
          ? this.sessionQuestions().recentRevision()
          : value.readerRevision(question) +
            (this.sourceOnly(question) ? 0 : this.residents.revision(question)),
      (value) =>
        question.kind === 'headerRecentSession'
          ? ['session:recent']
          : this.questionRoutesFor(question, value),
    )
    // Ranked windows stay bounded in the source's existing index.
    if (
      question.kind === 'issueMentionMatches' ||
      question.kind === 'mobileIssueTargets' ||
      question.kind === 'headerRecentSession'
    ) {
      const ids = this.initialIds(question, index)
      this.counts.questions++
      this.counts.returnedIds += ids.length
      return ids
    }
    let result = this.identities.get(key)
    if (!result) {
      // watch() owns membership invalidation. Seeding must not leak a table
      // membership dependency for every candidate into the caller.
      // untracked-read: reader-identity-seed
      result = untracked(() => this.identityResult(question, index))
      if (this.observed.has(key)) this.identities.set(key, result)
    }
    const ids = result.answer.snapshot()
    this.counts.questions++
    this.counts.returnedIds += ids.length
    // Legacy callers own their sorting/filtering array. The maintained answer
    // remains identities only, and is never re-derived for a payload change.
    return ids
  }
  private initialIds(question: ReaderQuestion, index: DeviceQueries): string[] {
    const entity = questionEntity(question)
    // These predicates are answered by the effective source feed, including
    // its pending overlays. Adding every resident identity would break the
    // target window or the requested issue/archive/shell roster.
    if (this.sourceOnly(question)) return index.readerIds(question)
    if (question.kind === 'residentIssues') return [...this.residentIssueIds]
    if (question.kind === 'headerRecentSession') {
      const excluded =
        question.excluded && 'has' in question.excluded
          ? question.excluded
          : new Set(question.excluded)
      const questions = this.sessionQuestions(),
        before = questions.visits
      const answer = questions.recent(excluded)
      this.counts.scalarVisits += questions.visits - before
      return answer ? [answer.id] : []
    }
    const ids = [
      ...new Set([
        ...index
          .readerIds(question)
          .filter(
            (id) => !this.pool.tables[entity].has(id) || this.residents.contains(question, id),
          ),
        ...this.residents.ids(question),
      ]),
    ]
    return entity === 'session' ? ids.sort() : ids
  }
  /** A declared question's demanded row answers, maintained by changed key.
   * They use only pool.row in the caller, and disappear when unobserved. */
  private projection<T>(
    question: ReaderQuestion,
    name: string,
    read: (id: string) => Loaded<T>,
    options: Pick<QueryResultSpec<T>, 'order' | 'collapse'> = {},
  ): ReturnType<typeof createQueryResult<T>> {
    const key = `${name}:${JSON.stringify(question)}`
    let result = this.results.get(key)
    if (!result) {
      const created = createQueryResult<T>({
        name,
        ...options,
        // untracked-read: query-membership-seed
        ids: () => untracked(() => this.ids(question)),
        // untracked-read: query-membership-probe
        has: (id) => untracked(() => this.includes(question, id)),
        read,
        subscribe: (changed) => this.onQuestionMembers(question, changed),
        released: () => this.results.delete(key),
      })
      result = created
      this.results.set(key, result)
    }
    return result as ReturnType<typeof createQueryResult<T>>
  }
  project<T>(
    question: ReaderQuestion,
    name: string,
    read: (id: string) => Loaded<T>,
    options: Pick<QueryResultSpec<T>, 'order' | 'collapse'> = {},
    owned?: ReturnType<typeof createQueryResult<T>>,
  ): Loaded<T[]> {
    // An opening can own the result while retaining this shared read boundary,
    // including its instrumentation and full-rebuild negative controls.
    return (owned ?? this.projection(question, name, read, options)).get()
  }
  /** A service's addressed relation answer, released with its last observer.
   * It holds no screen model and updates only the changed member's read. */
  relatedRows<T>(
    entity: 'issue' | 'session',
    owner: string,
    relation: string,
    name: string,
    read: (id: string) => Loaded<T>,
    options: Pick<QueryResultSpec<T>, 'order' | 'collapse'> = {},
  ): Loaded<T[]> {
    const key = `relation:${name}:${entity}.${relation}:${owner}`
    let result = this.results.get(key)
    if (!result) {
      result = createQueryResult<T>({
        name,
        ...options,
        ids: () => this.pool.graph.many(entity, owner, relation),
        has: (id) => this.hasMember(entity, owner, relation, id),
        read,
        subscribe: (changed) => this.onMembers(entity, owner, relation, changed),
        released: () => this.results.delete(key),
      }) as ReturnType<typeof createQueryResult<unknown>>
      this.results.set(key, result)
    }
    return result.get() as Loaded<T[]>
  }
  summarize<T>(
    question: ReaderQuestion,
    name: string,
    read: (id: string) => Loaded<T>,
    options: Pick<QueryResultSpec<T>, 'order' | 'collapse'> = {},
  ): { rows: T[]; pending: number } {
    return this.projection(question, name, read, options).summary()
  }
  /** The effective source's indexed candidates, including pending overlays.
   * References, context paths and ranked windows must not add every resident
   * identity to an already bounded answer. */
  indexed(
    question: Extract<
      ReaderQuestion,
      { kind: 'sessionReference' | 'spawnIssues' | 'headerRecentSession' | 'containingIssues' }
    >,
  ): string[] {
    const index = this.watch(
      JSON.stringify(question),
      (value) => value.readerRevision(question),
      (value) => value.readerRevisionKeys(question),
    )
    const ids = index.readerIds(question)
    this.counts.questions++
    this.counts.returnedIds += ids.length
    return ids
  }
  /**
   * How many records of the kind the DEVICE holds whole: "is the device
   * still empty" and diagnostics ("Sessions: N"). Never a count over all
   * history: the device holds the policy's collections, not history
   * (POD-7088). Counts over all history read `pool.collections`.
   */
  heldCount(entity: 'issue' | 'session'): number {
    const question: ReaderQuestion = {
      kind: entity === 'issue' ? 'commandIssues' : 'commandSessions',
    }
    const index = this.watch(
      `count:${entity}`,
      (value) => value.readerRevision(question),
      () => [`${entity}:all`],
    )
    // untracked-read: reader-held-count
    return index.count(entity) + signalledRead(() => this.extras[entity].size)
  }
  repoIds(repoPath?: string): string[] {
    const key =
      repoPath === undefined ? 'repos' : `repos.path:${JSON.stringify(machinePathKey(repoPath))}`
    const index = this.watch(
      key,
      (value) =>
        repoPath === undefined
          ? value.issueRepoRevision + this.residents.repoRevision
          : value.issueRepoPathRevision(repoPath) + this.residents.repoPathRevision(repoPath),
      () => [repoPath === undefined ? 'issue:repos' : `issueRepoPath:${machinePathKey(repoPath)}`],
    )
    return [
      ...new Set([...index.issueRepoIds(repoPath), ...this.residents.repoIds(repoPath)]),
    ].sort()
  }
  /** POD-5561 cheap local title/ref id set. One pass over feed short strings,
   * no fact objects, no descriptions. Tracked by the shared text revision so
   * board/explorer keystroke computeds re-run on title/seq edits only. */
  localTextIds(needle: string): Set<string> {
    const index = this.watch(
      'localText',
      (value) => value.localTextRevision(),
      () => ['issue:localText'],
    )
    const ids = index.localTextIds(needle)
    this.counts.questions++
    this.counts.returnedIds += ids.size
    return ids
  }
  activity(question: SessionActivityQuestion): number {
    for (const root of question.roots)
      this.observeSession(
        `activity:${question.agentsOnly ? 'agents' : 'all'}:${question.match ?? 'within'}`,
        machinePathKey(root),
      )
    const questions = this.sessionQuestions(),
      before = questions.activityVisits
    const answer = questions.activity(question)
    this.counts.scalarVisits += questions.activityVisits - before
    return answer
  }
  collapsed(id: string): boolean {
    this.observeSession('collapsed', id)
    return this.index().sessionCollapsed(id)
  }
  /** One successor in attention order; absence starts at the first agent.
   * The source includes pending overlays; resident edits shadow changed keys. */
  nextTriageSession(id: string): string | undefined {
    const questions = this.sessionQuestions(),
      now = this.pool.clock.peekNow(),
      before = questions.visits
    const after = questions.triageFact(id, now)
    const answer = questions.next(after, now) ?? questions.next(undefined, now)
    this.counts.scalarVisits += questions.visits - before
    return answer?.id === id ? undefined : answer?.id
  }
  latestMachineSession(
    machineIds: readonly string[],
  ): { machineId: string; createdAt: string } | undefined {
    this.watch(
      `latestMachine:${JSON.stringify(machineIds)}`,
      () => this.sessionQuestions().machineRevision(machineIds),
      () => machineIds.map((id) => `machine:${id}`),
    )
    const questions = this.sessionQuestions(),
      before = questions.visits
    const answer = questions.latest(machineIds)
    this.counts.scalarVisits += questions.visits - before
    return answer && { machineId: answer.machineId, createdAt: answer.createdAt }
  }
  /** Setup uses effective source winners, including archived sessions.
   * These scalar answers never project the session catalog. */
  setupDefaultAgent(): string | undefined {
    this.watch(
      'setup:agent',
      () => this.sessionQuestions().setupRevision('agent'),
      () => ['setup:agent'],
    )
    this.counts.scalarVisits++
    return this.sessionQuestions().setupAgent()
  }
  setupSessionCount(): number {
    this.watch(
      'setup:count',
      () => this.sessionQuestions().setupRevision('count'),
      () => ['setup:count'],
    )
    this.counts.scalarVisits++
    return this.sessionQuestions().setupCount()
  }
  setupSessionPresent(id: string): boolean {
    this.observeSession('presence', id)
    this.observeSession('collapsed', id)
    this.counts.scalarVisits++
    return this.sessionQuestions().present(id)
  }
  /** Raw addressed field input for SessionModel; readers ask the model's fact. */
  sessionStoredField(id: string, field: 'archived'): boolean | undefined
  sessionStoredField(id: string, field: 'agentKind'): string | undefined
  sessionStoredField(id: string, field: 'archived' | 'agentKind'): boolean | string | undefined {
    this.observeSession(field, id)
    this.counts.scalarVisits++
    return this.sessionQuestions().fact(id)?.[field]
  }
  orderKey(id: string): string {
    this.observeSession('order', id)
    return this.index().sessionOrderKey(id)
  }
  private observeSession(kind: SessionAtomKind, id: string): void {
    const key = `${kind}:${id}`
    const atom = this.sessionAtoms.get(key)
    if (!atom) {
      const created = createAtom(`history.${key}`, undefined, () => this.sessionAtoms.delete(key))
      if (!created.reportObserved()) return
      this.sessionAtoms.set(key, created)
    } else atom.reportObserved()
  }
  dispose(): void {
    this.releaseReaderChanges()
    this.sourceSeen = undefined
    for (const stop of this.stopTables) stop()
    this.repoOverrides.clear()
    this.repoPrefixCounts.clear()
    this.repoPrefixes.length = 0
    this.repoPrefixValue = ''
    for (const result of [...this.results.values()]) result.dispose()
    this.results.clear()
    this.identities.clear()
    this.listeners.clear()
    this.memberListeners.clear()
    this.observed.clear()
    this.queryRoutes.clear()
    this.dirtyQueries.clear()
    this.questionMembers.clear()
    this.sessionAtoms.clear()
    this.issueScopeAtoms.clear()
    this.issueCloseAtoms.clear()
    this.issueChildAtoms.clear()
    this.containingIssueAtoms.clear()
    this.containingIssuePaths.clear()
    this.linkedIssueAtoms.clear()
    this.issuePrefixAtoms.clear()
    this.linkedAliases.clear()
    this.linkedPrefixes.clear()
    this.sessionReferenceAtoms.clear()
    this.referenceTokens.clear()
    this.sessionPathAtoms.clear()
    this.topologyListeners.clear()
    this.publicationTopologyBefore = undefined
    this.worktrees.clear()
    this.worktreePathAtoms.clear()
    this.residentIssueIds.clear()
    this.residentOrder.issue.clear()
    this.residentOrder.session.clear()
    this.residents.apply({ type: 'replace', rows: [] })
    this.effectiveSessions?.clear()
    this.effectiveSessions = undefined
    this.effectiveSource = undefined
    this.effectiveIssues?.clear()
    this.effectiveIssues = undefined
    this.borrowedIssueQuestions = undefined
    this.effectiveIssueSource = undefined
    this.effectiveIssueIdentities?.clear()
    this.effectiveIssueIdentities = undefined
    this.borrowedIssueIdentities = undefined
    this.effectiveIdentitySource = undefined
  }
}
