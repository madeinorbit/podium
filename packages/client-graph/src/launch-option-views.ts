import { machineViewsFromWire, type RepoNavView, usableMachines } from '@podium/client-core/values'
import { companion, keyedComputed, lazy } from '@podium/mobx-helpers'
import {
  type GitRepositoryWire,
  machinePathBasename,
  machinePathKey,
  machinePathsEqual,
} from '@podium/model/browser'
import { action, compareShallow, computed, observable, observableRef } from 'mobx'
import { headerEntities } from './header-entities'
import { launchRecords } from './launch-records'
import { here, isGone, omitGone } from './lookup'
import { machineFacts } from './machine-facts'
import type { MachineModel } from './models'
import { pinnedIds } from './per-user-records'
import type { MobxPool } from './pool'
import type { RepositoryModel } from './requested-models'
import { LOADING } from './worklist/rollup'

/** Live repository/host metadata shared by launchers. Recency is read only
 * by a picker's open action, never by the open launcher's derived fields. */
export function launchOptionViews(pool: MobxPool) {
  return pool.sources.view('launch.options', () => {
    const counts = { repositoryBuilds: 0, usageQueries: 0 }
    const repository = keyedComputed('launch.repository', (id: string) => {
      counts.repositoryBuilds++
      return launchRecords(pool).group(id)
    })
    // My machines as fact snapshots (POD-6644: the launch pickers are plain
    // React and need a new value when one goes offline), in the explicit order,
    // else by name: the records' own order is their keys'.
    const machines = computed(
      () => {
        const facts = (ids: Iterable<string>) =>
          [...ids].flatMap((id) => {
            const model = here(pool.model('machine', id))
            return model && !model.isSandbox ? [machineFacts(model as MachineModel)] : []
          })
        const ordered = headerEntities(pool).orders.get('machine')
        return ordered
          ? facts(ordered)
          : facts(pool.tables.machine.keys()).sort(
              (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
            )
      },
      { equals: compareShallow },
    )
    // My pinned repos, from my synced pin records (POD-6673).
    const pins = computed(() => ({ repos: pinnedIds(pool, 'repo') }))
    const projectForRepository = (repo: NonNullable<ReturnType<typeof repository>>) =>
      launchRecords(pool).byId(repo.id, true)!
    const project = keyedComputed('launch.project', (id: string) =>
      launchRecords(pool).group(id, true),
    )
    const projectIsEligible = (repo: RepoNavView) =>
      pins.get().repos.some((path) => machinePathsEqual(path, repo.path)) ||
      repo.worktrees.length > 0
    const workOnOpen = (mode: LaunchWorkMode) => {
      const pinned = pins.get().repos
      const values = headerEntities(pool)
        .repositoryGroupIds()
        .flatMap((id) => {
          const repo = repository(id)
          if (!repo) return []
          // One metadata read per group in the open action. Exact and within
          // are distinct visible order rules; neither remains observed.
          const roots = [repo.path, ...repo.worktrees.map((tree) => tree.path)]
          const choice = projectForRepository(repo)
          const eligible = projectIsEligible(choice)
          const activity = (match: 'exact' | 'within') => {
            counts.usageQueries++
            return pool.queries.activity({ kind: 'commandRootActivity', roots, match })
          }
          return [
            {
              repo,
              eligible,
              pathAt: mode === 'work' ? 0 : activity('within'),
              projectAt: mode === 'paths' || !eligible ? 0 : activity('exact'),
            },
          ]
        })
      const paths =
        mode === 'work'
          ? []
          : [...values]
              .sort(
                (a, b) =>
                  b.pathAt - a.pathAt ||
                  a.repo.path.localeCompare(b.repo.path, undefined, { sensitivity: 'base' }),
              )
              .map((value) => value.repo.path)
      const projects = mode === 'paths' ? [] : values.filter((value) => value.eligible)
      const pinOrder = new Map(pinned.map((path, at) => [machinePathKey(path), at]))
      projects.sort(
        (a, b) =>
          b.projectAt - a.projectAt ||
          a.repo.name.localeCompare(b.repo.name, undefined, { sensitivity: 'base' }) ||
          (pinOrder.get(machinePathKey(a.repo.path)) ?? pinned.length) -
            (pinOrder.get(machinePathKey(b.repo.path)) ?? pinned.length),
      )
      return {
        paths,
        projects: projects.map((value) => value.repo.path),
        usageAt: new Map(
          projects.map((value) => [machinePathKey(value.repo.path), value.projectAt]),
        ),
      }
    }
    const catalogRoot = keyedComputed('launch.catalogRoot', (id: string) => {
      const row = omitGone(pool.row('repository', id)) as GitRepositoryWire | undefined
      return row && typeof row !== 'symbol' ? row : undefined
    })
    const catalogOnOpen = () => {
      const values = headerEntities(pool)
        .repositoryRootIds()
        .flatMap((id) => {
          const repo = catalogRoot(id)
          return repo && repo.kind !== 'worktree'
            ? [
                {
                  path: repo.path,
                  at: pool.queries.activity({
                    kind: 'commandRootActivity',
                    roots: [repo.path, ...repo.worktrees.map((tree) => tree.path)],
                  }),
                },
              ]
            : []
        })
      // The default keeps discovery order on equal usage. Displayed choices
      // break ties by basename, as the existing New Issue dialog does.
      let initialRepoPath = values.reduce<(typeof values)[number] | undefined>(
        (best, value) => (!best || value.at > best.at ? value : best),
        undefined,
      )?.path
      if (initialRepoPath === undefined) {
        const id = headerEntities(pool).firstId('repository')
        initialRepoPath = id ? (catalogRoot(id)?.path ?? '') : ''
      }
      values.sort(
        (a, b) =>
          b.at - a.at ||
          (machinePathBasename(a.path) || a.path).localeCompare(
            machinePathBasename(b.path) || b.path,
            undefined,
            { sensitivity: 'base' },
          ),
      )
      return { initialRepoPath, repoPaths: values.map((value) => value.path) }
    }
    const eligibleMachineKey = computed(() =>
      JSON.stringify(
        usableMachines(machineViewsFromWire(machines.get())).map((machine) => machine.id),
      ),
    )
    const recentMachineKey = computed(() =>
      JSON.stringify(
        pool.queries.latestMachineSession(JSON.parse(eligibleMachineKey.get()) as string[]) ?? null,
      ),
    )
    const recentMachine = computed(
      () => JSON.parse(recentMachineKey.get()) as { machineId: string; createdAt: string } | null,
    )
    const origin = keyedComputed('launch.origin', (key: string) => {
      const [path, machineId] = JSON.parse(key) as [string, string | null]
      return new LaunchOrigin(pool, path, machineId ?? undefined)
    })
    return {
      workOnOpen,
      catalogOnOpen,
      picker: (): LaunchCatalogPicker => new LaunchCatalogPicker(pool),
      repository: (id: string) => repository(id),
      project: (id: string) => project(id),
      projectIsEligible,
      machines: () => machines.get(),
      recentMachine: () => recentMachine.get() ?? undefined,
      origin: (path: string, machineId?: string) =>
        origin(JSON.stringify([machinePathKey(path), machineId ?? null])),
      counts,
      dispose() {
        repository.clear()
        project.clear()
        origin.clear()
        catalogRoot.clear()
      },
    }
  })
}

/** The choice's scalar fields change independently of unrelated scan metadata. */
class LaunchCatalogRoot {
  constructor(private readonly repository: RepositoryModel) {}
  @lazy get path(): string | undefined {
    return this.repository.kind === 'worktree' ? undefined : this.repository.path
  }
}

/** New-task recency belongs to this opening; host and catalog edits stay live. */
export class LaunchCatalogPicker {
  @observableRef accessor order: string[] = []
  @observable accessor opened = false
  @observable accessor initialRepoPath = ''
  private readonly choice = companion((root: RepositoryModel) => new LaunchCatalogRoot(root))
  // The optional lookup reads the repository kind to distinguish Gone. Keep
  // that read at the addressed root: a branch update may recheck one model,
  // but an unchanged model identity must not rebuild the whole catalog.
  private readonly root = keyedComputed('launch.catalogRootModel', (id: string) =>
    here(this.pool.model('repository', id)),
  )
  constructor(private readonly pool: MobxPool) {}
  @action open() {
    const catalog = launchOptionViews(this.pool).catalogOnOpen()
    this.order = catalog.repoPaths
    this.initialRepoPath = catalog.initialRepoPath
    this.opened = true
  }
  @lazy({ equals: compareShallow }) get roots() {
    return headerEntities(this.pool)
      .repositoryRootIds()
      .flatMap((id) => this.root(id) ?? [])
  }
  @lazy({ equals: compareShallow }) get repoPaths() {
    const paths = this.roots.flatMap((root) => {
      const path = this.choice(root).path
      return path === undefined ? [] : [path]
    })
    return storedOrder(this.order, paths)
  }
  @lazy get machines() {
    return launchOptionViews(this.pool).machines()
  }
  catalog() {
    return this
  }
}
export const createLaunchCatalogPicker = (pool: MobxPool) => new LaunchCatalogPicker(pool)

export type LaunchWorkMode = 'work' | 'paths' | 'both'

/** The phone launch sheet owns recency for one opening; repository metadata stays live. */
export class LaunchWorkPicker {
  @observableRef accessor pathOrder: string[] = []
  @observableRef accessor projectOrder: string[] = []
  // side-state: snapshot: held in an observable reference and replaced whole
  @observableRef accessor usageAt: ReadonlyMap<string, number> = new Map()
  @observable accessor opened = false
  constructor(private readonly pool: MobxPool) {}
  @action open(mode: LaunchWorkMode = 'both') {
    const snapshot = launchOptionViews(this.pool).workOnOpen(mode)
    this.pathOrder = snapshot.paths
    this.projectOrder = snapshot.projects
    this.usageAt = snapshot.usageAt
    this.opened = true
  }
  @lazy({ equals: compareShallow }) get repositoryPaths() {
    const paths = headerEntities(this.pool)
      .repositoryGroupIds()
      .flatMap((id) => launchOptionViews(this.pool).repository(id)?.path ?? [])
    return storedOrder(this.pathOrder, paths)
  }
  @lazy get repositoryAnswer() {
    const window = this.pool.row('commandWindow', 'window')
    const catalog = this.pool.row('commandCatalog', 'catalog')
    if (isGone(window)) return window
    if (isGone(catalog)) return catalog
    // Before a source attaches, resident scans already answer nonempty choices.
    // An empty table answers only after authoritative membership has arrived.
    if (
      catalog === LOADING &&
      !headerEntities(this.pool).orders.has('repository') &&
      this.pool.tables.repository.size === 0
    )
      return LOADING
    return this.repositoryPaths
  }
  @lazy({ equals: compareShallow }) get choices() {
    const views = launchOptionViews(this.pool)
    return headerEntities(this.pool)
      .repositoryGroupIds()
      .flatMap((id) => {
        const repo = views.project(id)
        return repo && views.projectIsEligible(repo) ? [repo] : []
      })
  }
  @lazy({ equals: compareShallow }) get repos() {
    const choices = this.choices
    // Choices already hold the shared project models. Resolving every path
    // through pool.model again subscribed this roster to each full scan row,
    // so a branch change rebuilt the entire launcher catalogue.
    const byPath = new Map<string, (typeof choices)[number]>()
    for (const repo of choices) if (!byPath.has(repo.path)) byPath.set(repo.path, repo)
    return storedOrder(
      this.projectOrder,
      choices.map((repo) => repo.path),
    ).flatMap((path) => byPath.get(path) ?? [])
  }
  /** Machine membership is a scalar question. Keep its scan-field reads out
   * of a launcher's render when an unrelated branch changes. */
  readonly reposOnMachine = keyedComputed(
    'launch.reposOnMachine',
    (machineId: string | null) =>
      machineId === null
        ? this.repos
        : this.repos.filter((repo) => {
            const hosts = repo.machineIds
            return hosts.length === 0 || hosts.includes(machineId as (typeof hosts)[number])
          }),
    { equals: compareShallow },
  )
  @lazy get machines() {
    return launchOptionViews(this.pool).machines()
  }
  @lazy get recentMachine() {
    return launchOptionViews(this.pool).recentMachine()
  }
  newWork() {
    // This whole-view accessor acquires launcher roster membership. Each host's
    // fields remain on its model, read by the small host option that shows it.
    void this.machines
    return this
  }
  repositoryActivity(path: string) {
    return this.usageAt.get(machinePathKey(path)) ?? 0
  }
}
export const createLaunchWorkPicker = (pool: MobxPool) => new LaunchWorkPicker(pool)

function storedOrder(order: readonly string[], paths: readonly string[]): string[] {
  const present = new Set(paths),
    stored = new Set(order)
  return [
    ...order.filter((path) => present.has(path)),
    ...paths.filter((path) => !stored.has(path)),
  ]
}

/** One launch opening addresses a repository by path; facts stay on models. */
export class LaunchOrigin {
  constructor(
    private readonly pool: MobxPool,
    readonly path: string,
    private readonly machineId?: string,
  ) {}
  @lazy private get source() {
    const handoff = headerEntities(this.pool).repositoryScope(this.path, this.machineId)?.handoff
    return handoff ? here(this.pool.model('repository', handoff.repositoryId)) : undefined
  }
  @lazy get repo() {
    return this.source ? launchRecords(this.pool).byId(this.source.id) : undefined
  }
  @lazy get sourceMachineId() {
    return this.source?.machineId
  }
  @lazy get machines() {
    return launchOptionViews(this.pool).machines()
  }
}
