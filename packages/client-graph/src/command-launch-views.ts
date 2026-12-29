import type { SpawnTarget } from '@podium/client-core'
import type { IssueViewModel } from '@podium/client-core/replica'
import { type SessionView, sessionActivityAt } from '@podium/client-core/session-values'
import type { ScreenState } from '@podium/client-core/ui'
import {
  canonicalIssueRef,
  issueReferenceModel,
  type RepoView,
  resolveDefaultAgent,
} from '@podium/client-core/values'
import { keyedComputed, lazy } from '@podium/mobx-helpers'
import type { GitRepositoryWire, MachineFacts } from '@podium/model/browser'
import {
  asIssueId,
  HarnessAgent,
  machinePathBasename,
  machinePathKey,
  machinePathsEqual,
  normalizeOriginUrl,
  repoNameFromOrigin,
} from '@podium/model/browser'
import {
  action,
  compareShallow,
  compareStructural,
  computed,
  observable,
  observableRef,
  runInAction,
  untracked,
  when,
} from 'mobx'
import { COMMAND_SUMMARIES, type CommandLaunchRows } from './command-launch-schema'
import { launchOptionViews } from './launch-option-views'
import { type LaunchRepository, launchRecords } from './launch-records'
import { here, omitGone } from './lookup'
import { machineFacts } from './machine-facts'
import type { MachineModel } from './models'
import { IssueModel } from './models'
import { pinnedIds } from './per-user-records'
import type { MobxPool } from './pool'
import type { RepositoryModel } from './requested-models'
import { isFinished } from './shared/predicates'
import { LOADING, type Loaded } from './worklist/rollup'

export type CommandLaunchData = CommandLaunchRows['commandWindow'] & {
  repos: GitRepositoryWire[]
  repoViews: RepoView[]
  machines: MachineFacts[]
  sessionIds: readonly string[]
  issues: IssueViewModel[]
  repoChoices: GitRepositoryWire[]
  initialRepoPath: string
  spawnTargets: SpawnTarget[]
  usage: Readonly<Record<string, number>>
  pending: number
}

type Common = Pick<
  CommandLaunchData,
  'repos' | 'repoViews' | 'machines' | 'usage' | 'repoChoices' | 'initialRepoPath' | 'pending'
> & {
  issueIds: readonly string[]
}

/** Global browsing values have no selection dependency. Only the small
 * placement and selected-context overlays read their window fields. */
function createCommandLaunchViews(pool: MobxPool) {
  const read = <E extends keyof CommandLaunchRows>(entity: E, id: string) =>
    omitGone(pool.row(entity, id)) as Loaded<CommandLaunchRows[E]>
  const counts = {
    catalogBuilds: 0,
    issueBuilds: 0,
    coldSessionVisits: 0,
    usageQueries: 0,
    addressedSessionReads: 0,
  }
  type Window = CommandLaunchRows['commandWindow']
  function windowField<K extends keyof Window>(key: K): Loaded<Window[K]> {
    const window = read('commandWindow', 'window')
    return window && window !== LOADING ? window[key] : window
  }
  // Membership observes only the declared catalog. Each displayed row owns
  // its keyed value; metadata never needs a hand-maintained projection clock.
  const sessionIds = computed(
    (): Loaded<readonly string[]> => {
      const catalog = read('commandCatalog', 'catalog')
      return catalog && catalog !== LOADING ? catalog.sessions : catalog
    },
    { equals: compareStructural },
  )
  const session = keyedComputed(
    'commands.session',
    (id: string): Loaded<SessionView> => {
      counts.addressedSessionReads++
      // untracked-read: launch-session-seed
      if (untracked(() => !pool.tables.session.has(id))) counts.coldSessionVisits++
      const row = omitGone(pool.row('session', id)) as Loaded<SessionView>
      // Return the pool identity; displayed fields subscribe at their readers.
      return row && row !== LOADING ? (pool.sessionObject(id) as unknown as SessionView) : row
    },
    { equals: compareStructural },
  )
  // Search and launch choices explicitly license browsing summaries while the
  // menu is open. The shared launch/window projection carries only their ids.
  const sessions = computed(
    () => {
      const ids = sessionIds.get()
      if (!ids || ids === LOADING) return ids
      const sessions: SessionView[] = []
      for (const id of ids) {
        const row = session(id)
        if (row && row !== LOADING) sessions.push(row)
      }
      return sessions
    },
    { equals: compareStructural },
  )
  const machines = computed(() => {
    const catalog = read('commandCatalog', 'catalog')
    if (!catalog || catalog === LOADING) return []
    // Plain facts (POD-6644): the launch catalog reaches React, which needs a
    // new value when a machine's online or harnesses move.
    return catalog.machines.flatMap((id) => {
      const model = here(pool.model('machine', id))
      return model && !model.isSandbox ? [machineFacts(model as MachineModel)] : []
    })
  })
  const sessionMembership = computed(() => {
    const ids = sessionIds.get()
    return ids && ids !== LOADING ? new Set(ids) : ids
  })
  const common = computed(
    (): Loaded<Common> => {
      const catalog = read('commandCatalog', 'catalog')
      if (catalog === LOADING || !catalog) return catalog
      counts.catalogBuilds++
      let pending = 0
      const rows = <E extends keyof CommandLaunchRows>(
        entity: E,
        ids: readonly string[],
      ): CommandLaunchRows[E][] =>
        ids.flatMap((id) => {
          const row = read(entity, id)
          if (row === LOADING) {
            pending++
            return []
          }
          return row ? [row] : []
        })
      const repos = catalog.repositories.flatMap((id) => here(pool.model('repository', id)) ?? []),
        machines = catalog.machines.flatMap((id) => {
          const machine = here(pool.model('machine', id))
          return machine && !machine.isSandbox ? [machine] : []
        })
      const repoViews: RepoView[] = []
      for (const id of catalog.repos) {
        if (!read('commandRepo', id)) continue
        const repo = launchRecords(pool).group(id)
        if (repo) repoViews.push(repo)
      }
      const usage: Record<string, number> = {}
      for (const repo of repos) {
        counts.usageQueries++
        usage[JSON.stringify([repo.machineId ?? '', machinePathKey(repo.path)])] =
          pool.queries.activity({
            kind: 'commandRootActivity',
            roots: [repo.path, ...repo.worktrees.map((tree) => tree.path)],
          })
      }
      const repoTime = (repo: GitRepositoryWire) =>
        usage[JSON.stringify([repo.machineId ?? '', machinePathKey(repo.path)])] ?? 0
      const choices = repos.filter((repo) => repo.kind !== 'worktree')
      const initialRepoPath =
        [...choices].sort((a, b) => repoTime(b) - repoTime(a))[0]?.path ?? repos[0]?.path ?? ''
      const repoChoices = [...choices].sort(
        (a, b) =>
          repoTime(b) - repoTime(a) ||
          (machinePathBasename(a.path) || a.path).localeCompare(
            machinePathBasename(b.path) || b.path,
            undefined,
            { sensitivity: 'base' },
          ),
      )
      return {
        repos,
        repoViews,
        machines,
        usage,
        repoChoices,
        initialRepoPath,
        pending,
        issueIds: catalog.issues,
      }
    },
    { equals: compareStructural },
  )
  // Presence is licensed by the command summary; facts stay on its model.
  const issueSummary = keyedComputed(
    () => undefined,
    (id: string): Loaded<IssueViewModel> => {
      const value = omitGone(pool.row('commandIssue', id))
      return !value || value === LOADING
        ? value
        : (pool.issueObject(id) as unknown as IssueViewModel)
    },
  )
  const browsing = computed(
    (): Loaded<{ issues: IssueViewModel[]; pending: number }> => {
      const data = common.get()
      if (!data || data === LOADING) return data
      counts.issueBuilds++
      let pending = 0
      const issues: IssueViewModel[] = []
      for (const id of data.issueIds) {
        const value = issueSummary(id)
        if (value === LOADING) {
          pending++
          continue
        }
        if (!value) continue
        issues.push(value)
      }
      return { issues, pending }
    },
    { equals: compareStructural },
  )
  const placement = computed(
    (): Loaded<SpawnTarget[]> => {
      const data = common.get(),
        selectedWorktree = windowField('selectedWorktree')
      if (data === LOADING || selectedWorktree === LOADING) return LOADING
      if (!data) return undefined
      const { repoViews } = data
      const trees = repoViews.flatMap((repo) => repo.worktrees)
      const current =
        selectedWorktree == null
          ? undefined
          : trees.find((tree) => machinePathsEqual(tree.path, selectedWorktree))
      // My pins are synced records (POD-6673).
      const pinPaths = pinnedIds(pool, 'worktree'),
        pinnedRepos = pinnedIds(pool, 'repo')
      const navRepos = [
        ...pinnedRepos.flatMap((path) =>
          repoViews.filter((repo) => machinePathsEqual(repo.path, path)),
        ),
        ...repoViews.filter(
          (repo) =>
            !pinnedRepos.some((path) => machinePathsEqual(path, repo.path)) &&
            repo.worktrees.some(
              (tree) => !pinPaths.some((path) => machinePathsEqual(path, tree.path)),
            ),
        ),
      ]
      const byRepo = new Map<string, number>()
      const pathToRepo = new Map(
        trees.map((tree) => [machinePathKey(tree.path), machinePathKey(tree.repoPath)]),
      )
      for (const repo of repoViews)
        for (const tree of repo.worktrees)
          if (!pinPaths.some((path) => machinePathsEqual(path, tree.path)))
            pathToRepo.set(machinePathKey(tree.path), machinePathKey(repo.path))
      for (const repo of navRepos) {
        const roots = [...pathToRepo]
          .filter(([, path]) => path === machinePathKey(repo.path))
          .map(([path]) => path)
        if (!pathToRepo.has(machinePathKey(repo.path))) roots.push(repo.path)
        byRepo.set(
          machinePathKey(repo.path),
          pool.queries.activity({ kind: 'commandRootActivity', roots, match: 'exact' }),
        )
      }
      const defaultRepo = navRepos.reduce<RepoView | undefined>(
        (best, repo) =>
          !best ||
          (byRepo.get(machinePathKey(repo.path)) ?? 0) >
            (byRepo.get(machinePathKey(best.path)) ?? 0)
            ? repo
            : best,
        undefined,
      )
      const primary = defaultRepo
        ? (defaultRepo.worktrees.find(
            (tree) =>
              !pinPaths.some((path) => machinePathsEqual(path, tree.path)) &&
              tree.isMain &&
              machinePathsEqual(tree.path, defaultRepo.path),
          ) ??
          defaultRepo.worktrees.find(
            (tree) =>
              !pinPaths.some((path) => machinePathsEqual(path, tree.path)) &&
              machinePathsEqual(tree.path, defaultRepo.path),
          ) ?? {
            path: defaultRepo.path,
            repoPath: defaultRepo.path,
            isMain: true,
            ...(defaultRepo.repoId ? { repoId: defaultRepo.repoId } : {}),
          })
        : undefined
      return [
        ...(current ? [current] : []),
        ...(primary && (!current || !machinePathsEqual(primary.path, current.path))
          ? [primary]
          : []),
      ]
    },
    { equals: compareStructural },
  )
  function memberSessionIds(id: string) {
    const membership = sessionMembership.get()
    return pool.queries
      .ids({ kind: 'commandIssueSessions', issueId: id })
      .filter((sid) => {
        if (
          pool.queries.collapsed(sid) ||
          !membership ||
          membership === LOADING ||
          !membership.has(sid)
        )
          return false
        // untracked-read: launch-session-presence
        if (untracked(() => !pool.tables.session.has(sid))) return true
        return pool.queries.has(
          { kind: 'commandIssueSessions', issueId: id, includeShells: false },
          sid,
        )
      })
      .sort((a, b) => {
        const left = pool.queries.orderKey(a),
          right = pool.queries.orderKey(b)
        return left < right ? -1 : left > right ? 1 : a < b ? -1 : a > b ? 1 : 0
      })
  }
  function projection(
    snapshot?: CommandLaunchData,
    memberIds?: string[],
    opening = false,
  ): Loaded<CommandLaunchData> {
    const data = snapshot ?? common.get(),
      ids = snapshot?.sessionIds ?? sessionIds.get(),
      window = read('commandWindow', 'window'),
      spawnTargets = snapshot?.spawnTargets ?? placement.get()
    if (data === LOADING || ids === LOADING || window === LOADING || spawnTargets === LOADING)
      return LOADING
    if (!data || !ids || !window || !spawnTargets) return undefined
    const { issueIds: _issueIds, ...values } = data as Common
    let pending = data.pending,
      issues: IssueViewModel[] = []
    {
      const list = snapshot
        ? { issues: snapshot.issues, pending: 0 }
        : opening
          ? (() => {
              counts.issueBuilds++
              const issues: IssueViewModel[] = []
              let pending = 0
              for (const id of (data as Common).issueIds) {
                const row = read('commandIssue', id)
                if (row === LOADING) pending++
                else if (row) issues.push(pool.issueObject(id) as unknown as IssueViewModel)
              }
              return { issues, pending }
            })()
          : browsing.get()
      if (list === LOADING || !list) return list
      issues = list.issues
      pending += list.pending
      const id = window.openIssueId ?? window.selectedIssueId,
        position = issues.findIndex((issue) => issue.id === id)
      if (id && position >= 0 && !opening) {
        const row = issues[position]!,
          full = omitGone(pool.row('issue', id))
        issues = [...issues]
        if (full === LOADING) {
          pending++
          issues.splice(position, 1)
        } else if (!full) issues.splice(position, 1)
        else {
          issues[position] = pool.issueObject(id) as unknown as IssueViewModel
        }
      }
    }
    return { ...values, ...window, sessionIds: ids, issues, spawnTargets, pending }
  }
  const palette = computed(() => projection(), { equals: compareStructural })
  return {
    picker: (): CommandPaletteView => new CommandPaletteView(pool),
    sessionRow: (id: string): CommandSessionRow => new CommandSessionRow(pool, id),
    palette: () => palette.get(),
    opening: () => projection(undefined, undefined, true),
    selected: (snapshot: CommandLaunchData, memberIds: string[]) => projection(snapshot, memberIds),
    memberSessionIds,
    window: windowField,
    machines: () => machines.get(),
    sessionIds: () => sessionIds.get(),
    session,
    sessions: () => sessions.get(),
    counts,
    dispose() {
      session.clear()
      issueSummary.clear()
    },
  }
}
export function commandLaunchViews(pool: MobxPool) {
  return pool.sources.view('commands', () => createCommandLaunchViews(pool))
}

export type RecentCommand = { kind: 'session' | 'issue'; id: string }
export type CommandPaletteData = CommandLaunchData & { selectedIssue?: IssueViewModel }

/** Match declared identity fields without the display getter's payload demand.
 * Rich labels and reference models are constructed only for returned rows. */
export function commandIssueSearchRef(issue: Pick<IssueViewModel, 'seq' | 'displayRef'>): string {
  const displayRef =
    issue instanceof IssueModel ? issue.storedField('displayRef') : issue.displayRef
  return canonicalIssueRef({
    seq: issue.seq,
    displayRef: typeof displayRef === 'string' ? displayRef : undefined,
    prefix: issue instanceof IssueModel ? (issue.prefix ?? undefined) : undefined,
  })
}

export function commandIssueReference(
  issue:
    | IssueModel
    | (Pick<IssueViewModel, 'id' | 'seq' | 'title' | 'stage' | 'displayRef'> &
        Partial<Pick<IssueViewModel, 'closedReason' | 'archived' | 'deletedAt'>>),
) {
  return issueReferenceModel({
    id: asIssueId(issue.id),
    seq: issue.seq,
    title: issue.title,
    // The declared issue row carries the wire's recognized lifecycle stage.
    stage: issue.stage as IssueViewModel['stage'],
    closedReason: issue.closedReason,
    displayRef: commandIssueSearchRef(issue),
    archived: issue.archived,
    deletedAt: issue.deletedAt ?? undefined,
  })
}

/** A palette mount owns its ordering. Catalog demand lives only in open(). */
export class CommandPaletteView {
  @observableRef accessor openingIds: readonly string[] | typeof LOADING = LOADING
  @observableRef accessor sessionOrder: readonly string[] = []
  // Stored on open: choice order and recency stay still; labels stay live.
  @observableRef accessor repoOrder: readonly string[] = []
  @observableRef accessor repoChoiceOrder: readonly string[] = []
  @observableRef accessor repoViewOrder: readonly string[] = []
  @observableRef accessor openingUsage: Readonly<Record<string, number>> = {}
  @observableRef accessor spawnOrder: readonly { path: string; machineId?: string }[] = []
  @observable accessor initialRepoPath = ''
  @observableRef accessor recent: RecentCommand[] = []
  // Stored on open: membership and recency, never copied labels or references.
  // side-state: snapshot: held in an observable reference and replaced whole
  @observableRef accessor issuePositions = new Map<string, number>()
  @observableRef accessor memberOrder: { issueId: string; sessionId: string }[] = []
  // side-state: snapshot: held in an observable reference and replaced whole
  @observableRef accessor memberPositions = new Map<string, number>()
  @observable accessor defaultAgent = HarnessAgent.enum.codex as SessionView['agentKind']
  private stopLoading: (() => void) | undefined

  constructor(private readonly pool: MobxPool) {}

  @action open() {
    this.close()
    const views = commandLaunchViews(this.pool)
    const take = () => {
      const snapshot = views.opening()
      this.openingIds =
        snapshot && snapshot !== LOADING ? snapshot.issues.map((issue) => issue.id) : LOADING
      this.issuePositions = new Map(
        snapshot && snapshot !== LOADING
          ? snapshot.issues.map((issue, position) => [issue.id, position])
          : [],
      )
      if (snapshot && snapshot !== LOADING) {
        this.repoOrder = snapshot.repos.map((repo) => (repo as RepositoryModel).id)
        this.repoChoiceOrder = snapshot.repoChoices.map((repo) => (repo as RepositoryModel).id)
        this.repoViewOrder = snapshot.repoViews.map(
          (repo) => (repo as LaunchRepository).repository.id,
        )
        this.spawnOrder = snapshot.spawnTargets.map((target) => ({
          path: target.path,
          ...(target.machineId ? { machineId: target.machineId } : {}),
        }))
        this.openingUsage = snapshot.usage
        this.initialRepoPath = snapshot.initialRepoPath
      }
      const ids = views.sessionIds()
      this.sessionOrder = ids && ids !== LOADING ? ids : []
      this.defaultAgent = resolveDefaultAgent(undefined, this.sessions)
      this.memberOrder = this.sessions
        .flatMap((session) =>
          session.issueId && session.agentKind !== 'shell'
            ? [{ issueId: session.issueId, sessionId: session.sessionId }]
            : [],
        )
        // Stable grouping retains the catalog's order within each issue.
        .sort((a, b) => (a.issueId < b.issueId ? -1 : a.issueId > b.issueId ? 1 : 0))
      // Primitive offsets address the captured range; no ID-to-record map.
      const positions = new Map<string, number>()
      this.memberOrder.forEach((member, position) => {
        if (!positions.has(member.issueId)) positions.set(member.issueId, position)
      })
      this.memberPositions = positions
      const stamp = (iso: string | undefined) => (iso ? Date.parse(iso) || 0 : 0)
      const recent: { at: number; command: RecentCommand }[] = []
      for (const s of this.sessions)
        if (!s.archived)
          recent.push({
            at: stamp(sessionActivityAt(s)),
            command: { kind: 'session', id: s.sessionId },
          })
      if (snapshot && snapshot !== LOADING)
        for (const i of snapshot.issues)
          if (!i.archived && !i.deletedAt && !i.isDraftVessel)
            recent.push({ at: stamp(i.updatedAt), command: { kind: 'issue', id: i.id } })
      recent.sort((a, b) => b.at - a.at)
      this.recent = recent.slice(0, 6).map((value) => value.command)
    }
    take()
    if (this.openingIds === LOADING)
      this.stopLoading = when(() => {
        const value = views.opening()
        return !!value && value !== LOADING && value.pending === 0
      }, take)
  }

  @lazy({ equals: compareShallow }) get sessions(): SessionView[] {
    return this.sessionOrder.flatMap((id) => {
      const row = commandLaunchViews(this.pool).session(id)
      return row && row !== LOADING ? [row] : []
    })
  }
  @lazy({ equals: compareShallow }) get spawnTargets(): SpawnTarget[] {
    return this.spawnOrder.flatMap((target) => {
      const tree = launchRecords(this.pool).treeAt(target.path, target.machineId)
      return tree ? [tree] : []
    })
  }
  @lazy({ equals: compareShallow }) get issues(): IssueViewModel[] {
    if (this.openingIds === LOADING) return []
    return this.openingIds.flatMap((id) => {
      const model = this.pool.issueObject(id)
      return model.residence === 'resident' ? [model as unknown as IssueViewModel] : []
    })
  }
  @lazy get pending() {
    return this.openingIds === LOADING
      ? 0
      : this.openingIds.filter((id) => this.pool.issueObject(id).residence === 'loading').length
  }
  @lazy({ equals: compareShallow }) get repos() {
    return this.repoOrder.flatMap((id) => here(this.pool.model('repository', id)) ?? [])
  }
  @lazy({ equals: compareShallow }) get repoChoices() {
    return this.repoChoiceOrder.flatMap((id) => here(this.pool.model('repository', id)) ?? [])
  }
  @lazy({ equals: compareShallow }) get repoViews() {
    return this.repoViewOrder.flatMap((id) => launchRecords(this.pool).byId(id) ?? [])
  }
  @lazy get snapshot(): Loaded<CommandLaunchData> {
    if (this.openingIds === LOADING) return LOADING
    const window = omitGone(this.pool.row('commandWindow', 'window'))
    if (!window || window === LOADING) return window
    // Each list has its own membership dependency. A window/selection change
    // reads stable model lists rather than replaying the opening catalogue.
    return {
      ...window,
      issues: this.issues,
      pending: this.pending,
      repos: this.repos,
      repoChoices: this.repoChoices,
      repoViews: this.repoViews,
      machines: commandLaunchViews(this.pool).machines(),
      sessionIds: this.sessionOrder,
      spawnTargets: this.spawnTargets,
      usage: this.openingUsage,
      initialRepoPath: this.initialRepoPath,
    }
  }
  @lazy get contextIssueId() {
    const views = commandLaunchViews(this.pool)
    const id = views.window('openIssueId') ?? views.window('selectedIssueId')
    return id && id !== LOADING ? id : undefined
  }
  @lazy({ equals: compareStructural })
  get selection(): Loaded<CommandLaunchData> {
    if (!this.snapshot || this.snapshot === LOADING) return this.snapshot
    const views = commandLaunchViews(this.pool)
    const id = this.contextIssueId
    const position = id ? this.issuePositions.get(id) : undefined
    const issue =
      position === undefined || !id
        ? undefined
        : (this.pool.issueObject(id) as unknown as IssueViewModel)
    return views.selected({ ...this.snapshot, issues: issue ? [issue] : [] }, this.memberIds)
  }
  @lazy({ equals: compareShallow }) get memberIds(): string[] {
    const id = this.contextIssueId
    if (!id) return []
    let start = this.memberPositions.get(id)
    if (start === undefined) return []
    const ids: string[] = []
    while (start < this.memberOrder.length && this.memberOrder[start]!.issueId === id)
      ids.push(this.memberOrder[start++]!.sessionId)
    return ids
  }
  @lazy({ equals: compareStructural })
  get data(): Loaded<CommandPaletteData> {
    const selected = this.selection
    if (!selected || selected === LOADING) return selected
    const snapshot = this.snapshot
    const issue = selected.issues[0]
    return snapshot && snapshot !== LOADING
      ? {
          ...selected,
          issues: snapshot.issues,
          selectedIssue: issue,
          machines: commandLaunchViews(this.pool).machines(),
        }
      : snapshot
  }

  @lazy get selectedRows() {
    const id = this.contextIssueId
    if (!id) return []
    return this.memberIds.map((id) => new CommandSessionRow(this.pool, id))
  }
  @lazy({ equals: compareShallow }) get selectedSessions(): SessionView[] {
    return this.selectedRows.flatMap((row) => {
      const session = row.presentation
      return session && session !== LOADING ? [session] : []
    })
  }
  palette(): Loaded<CommandPaletteData> {
    return this.data
  }
  session(id: string) {
    return commandLaunchViews(this.pool).session(id)
  }
  @action close() {
    this.stopLoading?.()
    this.stopLoading = undefined
    this.openingIds = LOADING
    this.sessionOrder = []
    this.repoOrder = []
    this.repoChoiceOrder = []
    this.repoViewOrder = []
    this.openingUsage = {}
    this.spawnOrder = []
    this.initialRepoPath = ''
    this.recent = []
    this.issuePositions = new Map()
    this.memberOrder = []
    this.memberPositions = new Map()
  }
}
export const createCommandPalette = (pool: MobxPool) => new CommandPaletteView(pool)

/** The palette row's small live answer. Recency belongs to the open order. */
export class CommandSessionRow {
  constructor(
    private readonly pool: MobxPool,
    readonly id: string,
  ) {}
  @lazy({ equals: compareStructural }) get presentation(): Loaded<SessionView> {
    const row = commandLaunchViews(this.pool).session(this.id)
    if (!row || row === LOADING) return row
    return row
  }
}
