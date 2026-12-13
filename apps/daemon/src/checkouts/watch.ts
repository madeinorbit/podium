/**
 * Registered repositories are watched with or without a server link. The report store keeps
 * the last value across restarts, so unchanged looks store and send nothing. A timer is needed
 * for worktrees made by a person or agent outside this daemon; it runs only with named roots.
 */
import { realpath } from 'node:fs/promises'
import { createLogger } from '@podium/logger'
import { type GitRepositoryWire, machinePathsEqual } from '@podium/model'
import {
  REGISTERED_REPOSITORIES_SETTING_KEY,
  RegisteredRepositoriesSetting,
  type RepositoryCheckoutsReport,
} from '@podium/protocol/daemon'
import { scanRepos } from '../control/discovery'
import type { ReportValue } from '../db'
import type { DaemonSettings } from '../settings'

const log = createLogger('daemon:checkouts')
export const CHECKOUT_WATCH_INTERVAL_MS = 30_000

/** One canonical value: commits and enumeration order are not checkout changes. */
export function repositoryCheckoutsValue(
  repo: GitRepositoryWire,
  path = repo.path,
): RepositoryCheckoutsReport {
  return {
    path,
    kind: repo.kind,
    ...(repo.branch === undefined ? {} : { branch: repo.branch }),
    ...(repo.originUrl === undefined ? {} : { originUrl: repo.originUrl }),
    worktrees: repo.worktrees
      .map((worktree) => ({
        path: machinePathsEqual(worktree.path, repo.path) ? path : worktree.path,
        ...(worktree.branch === undefined ? {} : { branch: worktree.branch }),
        locked: worktree.locked === true,
        prunable: worktree.prunable === true,
      }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  }
}

export interface RepositoryCheckoutWatch {
  /** Look now; true when a changed value was stored. Concurrent looks are serialized. */
  check(): Promise<boolean>
  close(): void
}

export function createRepositoryCheckoutWatch(deps: {
  settings: Pick<DaemonSettings, 'currentSetting' | 'registerSettingHandler'>
  machineId: () => string
  values: Pick<ReportValue<RepositoryCheckoutsReport>, 'set' | 'retain'>
  scan?: (roots: string[]) => Promise<{ repositories: GitRepositoryWire[] }>
  intervalMs?: number
}): RepositoryCheckoutWatch {
  const scan =
    deps.scan ??
    ((roots) => scanRepos({ homeDir: undefined }, roots, { includeHome: false, maxDepth: 0 }))
  let timer: ReturnType<typeof setTimeout> | undefined
  let running: Promise<boolean> | undefined
  let again = false
  let closed = false

  const roots = (): string[] => {
    const held = deps.settings.currentSetting(
      'machine',
      deps.machineId(),
      REGISTERED_REPOSITORIES_SETTING_KEY,
    )
    const parsed = RegisteredRepositoriesSetting.safeParse(held?.value)
    return parsed.success ? [...new Set(parsed.data.roots)].sort() : []
  }
  const arm = (): void => {
    clearTimeout(timer)
    timer = undefined
    if (closed || roots().length === 0) return
    timer = setTimeout(() => {
      timer = undefined
      void check()
    }, deps.intervalMs ?? CHECKOUT_WATCH_INTERVAL_MS)
    timer.unref?.()
  }
  const pass = async (): Promise<boolean> => {
    const paths = roots()
    deps.values.retain(new Set(paths))
    let changed = false
    for (const path of paths) {
      if (closed) break
      let repo: GitRepositoryWire | undefined
      try {
        // The scanner canonicalizes roots; the report's key remains the registered path.
        const canonical = await realpath(path).catch(() => path)
        repo = (await scan([path])).repositories.find((repo) =>
          machinePathsEqual(repo.path, canonical),
        )
      } catch (err) {
        log.debug('registered repository could not be read', { path, err })
      }
      // A setting can change during git's work. Forget that root without publishing a late look.
      if (closed || !roots().includes(path)) continue
      try {
        const value = repo ? repositoryCheckoutsValue(repo, path) : { path, missing: true as const }
        changed = deps.values.set(value) !== undefined || changed
      } catch (err) {
        log.warn('could not store repository checkouts', { path, err })
      }
    }
    return changed
  }
  const check = async (): Promise<boolean> => {
    if (closed) return false
    if (running) {
      again = true
      return await running
    }
    running = (async () => {
      let changed = false
      do {
        again = false
        changed = (await pass()) || changed
      } while (again && !closed)
      arm()
      return changed
    })()
      .catch((err) => {
        log.warn('watching registered repositories failed', { err })
        arm()
        return false
      })
      .finally(() => {
        running = undefined
      })
    return await running
  }
  const unregister = deps.settings.registerSettingHandler(REGISTERED_REPOSITORIES_SETTING_KEY, {
    schema: RegisteredRepositoriesSetting,
    apply: () => {
      void check()
      return { outcome: 'done' }
    },
    dropped: () => {
      void check()
    },
  })
  return {
    check,
    close() {
      closed = true
      clearTimeout(timer)
      unregister()
    },
  }
}
