import { machinePathDirname, machinePathSeparator, normalizeMachinePath } from '@podium/model'
import { recordSliceDerivation } from '../perf/store-stats'
import { type SessionView, sessionActivityAt } from '../session-values'

type UsageSession = Pick<SessionView, 'agentKind' | 'cwd' | 'lastActiveAt' | 'activityAt'>
/** A session's place and its activity time (`sessionActivityAt`, POD-8048). */
type Material = { cwd: string; activeAt: string }

/** Component-local, single-snapshot cache. Never shares session scope across stores.
 * Shells alone are excluded, exactly as sidebarSessions does. Session identity,
 * machine, archive state and agent activity are deliberately not usage inputs.
 */
export function createRepositoryUsageSelector() {
  let source: readonly UsageSession[] | undefined
  let material: Material[] = []
  let usage: ReadonlyMap<string, number> = new Map()
  const select = (sessions: readonly UsageSession[]): ReadonlyMap<string, number> => {
    if (sessions === source) return usage
    recordSliceDerivation(select, 'repositoryUsage.materialScan')
    const next: Material[] = []
    let changed = source === undefined
    for (const session of sessions) {
      if (session.agentKind === 'shell') continue
      const cwd = session.cwd
      const activeAt = sessionActivityAt(session)
      const previous = material[next.length]
      if (previous?.cwd === cwd && previous.activeAt === activeAt) {
        next.push(previous)
      } else {
        changed = true
        next.push({ cwd, activeAt })
      }
    }
    source = sessions
    if (!changed && next.length === material.length) return usage
    material = next
    recordSliceDerivation(select, 'repositoryUsage.indexBuild')
    const index = new Map<string, number>()
    for (const { cwd, activeAt } of material) {
      const time = Date.parse(activeAt) || 0
      if (time <= 0) continue
      const add = (path: string) => {
        if (time > (index.get(path) ?? 0)) index.set(path, time)
      }
      if (machinePathSeparator(cwd) === '\\') {
        let ancestor = normalizeMachinePath(cwd).toLowerCase()
        for (;;) {
          add(ancestor)
          const parent = machinePathDirname(ancestor)
          if (parent === ancestor || parent === '.') break
          ancestor = parent
        }
        continue
      }
      add(cwd)
      // Exact prefixes before EVERY slash preserve repoUsageAt's literal
      // `cwd === root || cwd.startsWith(root + '/')`, even for trailing slashes.
      for (let slash = cwd.indexOf('/'); slash !== -1; slash = cwd.indexOf('/', slash + 1)) {
        add(cwd.slice(0, slash))
      }
    }
    usage = index
    return usage
  }
  return select
}

/** Same max over root and linked worktrees as repoUsageAt, without a world scan. */
export function indexedRepoUsageAt(
  repo: { path: string; worktrees: readonly { path: string }[] },
  usage: ReadonlyMap<string, number>,
): number {
  const key = (path: string): string =>
    machinePathSeparator(path) === '\\' ? normalizeMachinePath(path).toLowerCase() : path
  let max = usage.get(key(repo.path)) ?? 0
  for (const worktree of repo.worktrees) max = Math.max(max, usage.get(key(worktree.path)) ?? 0)
  return max
}
