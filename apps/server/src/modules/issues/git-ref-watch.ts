/**
 * THE BRANCHES A MACHINE WATCHES, AND WHAT A MOVED ONE REFRESHES (POD-7677; ADR 15 D2, D6).
 *
 * A merge is the one git event that settles an issue's merge axis, and it almost never happens
 * where the issue's own sessions can see it: agents merge with `git -C <repo>` from their own
 * checkout, and a person merges from a terminal [POD-384]. So every ref a merge might move is
 * watched: each live issue's cut parent branch and, for an issue stacked on something other than
 * the landing base, the landing base too, because a landed sibling parent never moves again
 * [POD-576].
 *
 * The server used to ask every machine every 30 s for the tip of each such ref and keep the tips
 * in memory. Now the daemon watches:
 *
 * - The machine setting `git-watched-refs` names the refs. Its `read` works out the list from the
 *   issues placed on the machine ({@link watchedRefGroups}) and stores it with a revision that
 *   rises only when the list changes (`git_watch_lists`). The writes that can change the list
 *   call {@link GitRefWatch.placesChanged} or {@link GitRefWatch.landingBasesChanged} after their
 *   commit, which sends a changed list to the machine.
 * - The daemon reports the `gitRefTip` value of a ref when its tip moved, and once for a ref it
 *   sees for the first time. {@link GitRefWatch.applyTip} stores it (`git_ref_tips`); a tip that
 *   replaces a different stored one refreshes the git state of every issue watching the ref, in
 *   batches of {@link GIT_PROBE_FANOUT}. A first tip is stored and refreshes nothing, and the
 *   stored tips survive a restart, so the first report after one is compared with a real tip.
 * - A ref that leaves the list loses its stored tip, and a report about a ref the machine does
 *   not watch is not stored.
 *
 * MEMORY. Nothing but the refreshes in flight. The list, its revision and the tips are rows.
 */
import { createLogger } from '@podium/logger'
import { isMachinePathWithinRoot, type MachineId } from '@podium/model'
import {
  GIT_WATCHED_REFS_SETTING_KEY,
  type GitRefTipReport,
  type GitWatchedRef,
  GitWatchedRefsSetting,
} from '@podium/protocol/daemon'
import type { IssueRow, SessionStore } from '../../store'
import { defineMachineSetting, type MachineSettingValue } from '../machine-settings'

const log = createLogger('server:issues')

/**
 * How many issues one moved ref refreshes at once [POD-1085]. Each refresh is one git state
 * question to the machine, which runs about six git processes there; 8 keeps a landing on a busy
 * main from spiking every core of that machine at once. Batches run one after another.
 */
export const GIT_PROBE_FANOUT = 8

/** Issues whose merge axis is a live question [POD-384]: a private worktree on a branch, still
 *  in the worklist, with a parent branch to measure against. A shared checkout has no merge
 *  axis; an archived or deleted row is off the sidebar, so watching for it would let the list grow
 *  with history instead of with work. */
export function watchesParentBranch(row: IssueRow): boolean {
  return (
    !row.deletedAt &&
    !row.archived &&
    row.worktreePath !== null &&
    row.branch !== null &&
    row.parentBranch !== ''
  )
}

/** Where an issue's work lands: the repository's base branch, then the instance default, then
 *  `main` [POD-2065]. */
export function landingBaseFrom(defaults: { repo: string | null; instance: string }): string {
  return defaults.repo || defaults.instance || 'main'
}

/** One watched ref of one machine, and the issues that watch it. */
export interface WatchedRefGroup extends GitWatchedRef {
  readonly ids: string[]
}

const refKey = (repoPath: string, ref: string): string => JSON.stringify([repoPath, ref])

/**
 * The refs `machineId` watches, each with the issues watching it, read in the caller's
 * transaction. An issue is on the machine it is placed on; an issue with no machine is on every
 * machine that registered a repository holding its path, since that is where a request about it
 * would go (`repoOp`'s repository affinity picks one of them by which is online, which the
 * database cannot know).
 */
export async function watchedRefGroups(
  store: SessionStore,
  machineId: MachineId,
): Promise<Map<string, WatchedRefGroup>> {
  const groups = new Map<string, WatchedRefGroup & { ids: string[] }>()
  const rows = await store.issues.listIssueRowsWhere({
    repo: false,
    live: true,
    unarchived: true,
    hasWorktree: true,
    order: 'path-seq',
  })
  let ownRepos: string[] | undefined
  let instance: string | undefined
  const landingBases = new Map<string, string>()
  const add = (row: IssueRow, ref: string): void => {
    if (ref === '') return
    const key = refKey(row.repoPath, ref)
    const group = groups.get(key)
    if (group) {
      if (!group.ids.includes(row.id)) group.ids.push(row.id)
    } else groups.set(key, { repoPath: row.repoPath, ref, ids: [row.id] })
  }
  for (const row of rows) {
    if (!watchesParentBranch(row)) continue
    if (row.machineId && row.machineId !== machineId) continue
    if (!row.machineId) {
      ownRepos ??= (await store.repos.listRepos(machineId)).map((repo) => repo.path)
      if (!ownRepos.some((root) => isMachinePathWithinRoot(root, row.repoPath))) continue
    }
    add(row, row.parentBranch)
    // Stacked issue: also watch the landing base, the ref the hard land moves (POD-576).
    const baseKey = JSON.stringify([row.machineId ?? '', row.repoPath])
    let landingBase = landingBases.get(baseKey)
    if (landingBase === undefined) {
      instance ??= (await store.settings.getSettings()).gitWorkflow.defaultParentBranch.trim()
      landingBase = landingBaseFrom({
        repo: await store.repos.defaultParentBranchForIssueRepo(row.repoPath, row.machineId),
        instance,
      })
      landingBases.set(baseKey, landingBase)
    }
    if (row.parentBranch !== landingBase) add(row, landingBase)
  }
  return groups
}

/** A list in its stored form: sorted, so the same refs are the same text. */
function listText(refs: readonly GitWatchedRef[]): string {
  return JSON.stringify(
    [...refs]
      .map(({ repoPath, ref }) => ({ repoPath, ref }))
      .sort((a, b) => a.repoPath.localeCompare(b.repoPath) || a.ref.localeCompare(b.ref)),
  )
}

function parseList(text: string | undefined): GitWatchedRef[] {
  if (!text) return []
  try {
    const parsed = GitWatchedRefsSetting.safeParse({ refs: JSON.parse(text) })
    return parsed.success ? parsed.data.refs : []
  } catch {
    return []
  }
}

/**
 * Work out the machine's list from its issues, store it under a raised revision when it changed,
 * and delete the stored tips of refs it no longer names. In the caller's transaction. The setting's
 * current value, or `undefined` when the machine watches nothing.
 */
export async function syncWatchedRefs(
  store: SessionStore,
  machineId: MachineId,
  now: number = Date.now(),
): Promise<MachineSettingValue<GitWatchedRefsSetting> | undefined> {
  const refs = [...(await watchedRefGroups(store, machineId)).values()].map(
    ({ repoPath, ref }) => ({
      repoPath,
      ref,
    }),
  )
  const text = listText(refs)
  const stored = await store.gitWatch.list(machineId)
  let revision = stored?.revision ?? 0
  if (stored === undefined ? refs.length > 0 : stored.refs !== text) {
    revision += 1
    await store.gitWatch.writeList(machineId, revision, text, now)
  }
  const watched = new Set(refs.map(({ repoPath, ref }) => refKey(repoPath, ref)))
  for (const tip of await store.gitWatch.tips(machineId)) {
    if (!watched.has(refKey(tip.repoPath, tip.ref))) {
      await store.gitWatch.deleteTip(machineId, tip.repoPath, tip.ref)
    }
  }
  if (refs.length === 0) return undefined
  return { revision, value: { refs: parseList(text) } }
}

/** The `git-watched-refs` machine setting. Its value lives in `git_watch_lists`. */
export const gitWatchedRefsSetting = defineMachineSetting<GitWatchedRefsSetting>({
  key: GIT_WATCHED_REFS_SETTING_KEY,
  scope: 'machine',
  schema: GitWatchedRefsSetting,
  read: async (tx, machineId) => await syncWatchedRefs(tx, machineId as MachineId),
})

/** Where an issue's watch lives: its machine (or none) and its repository. */
export interface GitWatchPlace {
  readonly machineId: MachineId | null
  readonly repoPath: string
}

export interface GitRefWatchDeps {
  readonly store: SessionStore
  /** Refresh one issue's git state (the issue git workflow's coalesced refresh). */
  readonly refresh: (issueId: string) => Promise<void>
  /** Send a machine's changed setting: `machineSettings.changed`, when the module exists. */
  readonly settingChanged?: (machineId: MachineId) => Promise<unknown>
  readonly now?: () => number
}

export class GitRefWatch {
  private readonly store: SessionStore
  private readonly now: () => number
  /** The refreshes running now (live runtime state), for {@link idle}. */
  private readonly running = new Set<Promise<void>>()

  constructor(private readonly deps: GitRefWatchDeps) {
    this.store = deps.store
    this.now = deps.now ?? Date.now
  }

  /**
   * A `gitRefTip` report, in the batch's transaction: store the tip of a ref the machine watches.
   * True when it replaced a different stored tip, which is movement; a first tip is not.
   */
  async applyTip(machineId: MachineId, body: GitRefTipReport): Promise<boolean> {
    const list = parseList((await this.store.gitWatch.list(machineId))?.refs)
    if (!list.some((watched) => watched.repoPath === body.repoPath && watched.ref === body.ref)) {
      return false
    }
    const seen = await this.store.gitWatch.tip(machineId, body.repoPath, body.ref)
    if (seen === body.tip) return false
    await this.store.gitWatch.writeTip(machineId, body.repoPath, body.ref, body.tip, this.now())
    return seen !== undefined
  }

  /** After the commit of a report that moved a tip: refresh the issues watching the ref. */
  tipMoved(machineId: MachineId, body: GitRefTipReport): void {
    const run = this.refreshWatchers(machineId, body.repoPath, body.ref)
      .catch((err: unknown) => {
        log.warn('refreshing the issues of a moved ref failed', {
          machineId,
          repoPath: body.repoPath,
          ref: body.ref,
          err,
        })
      })
      .finally(() => this.running.delete(run))
    this.running.add(run)
  }

  /**
   * Refresh every issue watching the ref on the machine, at most {@link GIT_PROBE_FANOUT} at a
   * time [POD-1085]: at 50 issues an unbounded fan-out would start about 300 git processes on the
   * machine at once. The work is the same either way; this only keeps it from arriving as one
   * spike.
   */
  async refreshWatchers(machineId: MachineId, repoPath: string, ref: string): Promise<void> {
    const ids = (await watchedRefGroups(this.store, machineId)).get(refKey(repoPath, ref))?.ids
    if (!ids) return
    for (let i = 0; i < ids.length; i += GIT_PROBE_FANOUT) {
      const batch = ids.slice(i, i + GIT_PROBE_FANOUT)
      await Promise.all(batch.map(async (id) => await this.deps.refresh(id).catch(() => {})))
    }
  }

  /**
   * Issue writes changed where issues watch (a worktree made or freed, an issue archived,
   * restored, deleted, moved, or given another parent branch): bring the lists of the machines
   * those places are on up to date, and send each one that changed. Call after the commit.
   */
  async placesChanged(places: readonly GitWatchPlace[]): Promise<void> {
    const machines = new Set<MachineId>()
    let repos: { machineId: MachineId; path: string }[] | undefined
    for (const place of places) {
      if (place.machineId) {
        machines.add(place.machineId)
        continue
      }
      repos ??= await this.store.repos.listRepos()
      for (const repo of repos) {
        if (isMachinePathWithinRoot(repo.path, place.repoPath)) machines.add(repo.machineId)
      }
    }
    for (const machineId of machines) await this.machineChanged(machineId)
  }

  /** A repository's base branch or the instance default moved: every listed machine may change. */
  async landingBasesChanged(): Promise<void> {
    const machines = new Set(await this.store.gitWatch.listedMachines())
    for (const { machineId } of await this.store.repos.listRepos()) machines.add(machineId)
    for (const machineId of machines) await this.machineChanged(machineId)
  }

  /** Recompute one machine's list; send it when its revision rose. */
  private async machineChanged(machineId: MachineId): Promise<void> {
    const before = (await this.store.gitWatch.list(machineId))?.revision ?? 0
    await this.store.transact(async () => await syncWatchedRefs(this.store, machineId, this.now()))
    const after = (await this.store.gitWatch.list(machineId))?.revision ?? 0
    if (after !== before) await this.deps.settingChanged?.(machineId)
  }

  /** Resolves once no refresh started by a report is running (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running])
  }
}
