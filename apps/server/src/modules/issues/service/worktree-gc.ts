import type { IssueId, MachineId } from '@podium/model'
import { isIssueClosed, machinePathKey, parseGitWorktreeList } from '@podium/model'
import type { WorktreeGcObservation } from '@podium/protocol'
import type { WorktreeGcPolicy } from '@podium/runtime'
import type { CommandPrincipal } from '../../../command-principal'
import { liveSessionsUsingWorktree } from '../../../issue-util'
import type { IssueRow, SessionStore } from '../../../store'
import { commandEndedContext } from '../../machine-commands'
import { freeOptionsOf, freeWorktreeIfUnused } from '../worktree-free-command'
import type { IssueStore } from './core'
import { isIssueRefusal } from './refusal'

const DAY_MS = 24 * 60 * 60 * 1000

type FreeWorktree = (
  id: string,
  principal: CommandPrincipal,
  opts?: { job?: string },
) => Promise<{ ok: boolean; output: string; worktreeFreed: boolean | 'asked' }>

type ReleaseWorktreeResult = { asked: true } | { asked: false; reason?: string }

/**
 * Closed-worktree reclamation policy and its fail-safe release gates (POD-564).
 * Kept separate from the issue's interactive git workflow: this capability owns
 * background-job revalidation, candidate selection, and unattended-release refusal.
 */
export class IssueWorktreeGcModule {
  constructor(
    private readonly store: IssueStore,
    private readonly freeWorktreeKeepBranch: FreeWorktree,
  ) {}

  /**
   * Give a finished issue's disk back without force and only when no live
   * session occupies the path on its machine. The branch is always retained.
   */
  async releaseWorktreeIfIdle(
    id: string,
    principal: CommandPrincipal,
    job?: string,
  ): Promise<ReleaseWorktreeResult> {
    return await this.store.d.store.transact(async () => {
      const row = await this.store.rowOrThrow(id)
      const worktreePath = row.worktreePath
      // A planned worktree is not made yet (POD-8068): nothing to release.
      if (!worktreePath || row.worktreePendingSince) return { asked: false }
      const result = await this.freeWorktreeKeepBranch(row.id, principal, job ? { job } : undefined)
      if (result.ok && result.worktreeFreed) return { asked: true }
      return await this.refuseRelease(row, worktreePath, result.output)
    })
  }

  private isCandidate(row: IssueRow, nowMs: number, afterDays: number): boolean {
    if (!row.worktreePath || row.worktreePendingSince || row.deletedAt || !this.store.isClosed(row))
      return false
    const closedMs = Date.parse(row.closedAt ?? '')
    return Number.isFinite(closedMs) && closedMs <= nowMs - afterDays * DAY_MS
  }

  /** Reclaimable paths, oldest close first, shared by the panel and manual apply. */
  async listReclaimableWorktrees(nowMs: number = Date.now(), machineId?: MachineId) {
    const { afterDays } = (await this.store.d.getSettings()).worktreeGc
    // The inventory is served by any API process; occupied worktrees come from stored rows.
    const live = (
      await this.store.d.store.sessions.sessionsWithStatuses(['live', 'starting'])
    ).flatMap((row) =>
      row.machineId
        ? [{ sessionId: row.id, status: row.status, cwd: row.cwd, machineId: row.machineId }]
        : [],
    )
    const repoRows = await this.store.d.store.repos.listRepos(machineId)
    const discovered = new Map<
      string,
      {
        path: string
        branch: string | null
        headSha: string | null
        machineId: MachineId
        repoPath: string
        primary: boolean
      }
    >()
    const diagnostics: Array<{ repoPath: string; machineId: MachineId; reason: string }> = []

    await Promise.all(
      repoRows.map(async (repo) => {
        const result = await this.store.d.readRepo(
          'worktreeList',
          repo.path,
          undefined,
          repo.machineId,
        )
        if (!result.ok) {
          diagnostics.push({
            repoPath: repo.path,
            machineId: repo.machineId,
            reason: result.output,
          })
          return
        }
        const records = parseGitWorktreeList(result.output)
        for (const [index, record] of records.entries()) {
          const key = `${repo.machineId}\0${machinePathKey(record.path)}`
          if (discovered.has(key)) continue
          discovered.set(key, {
            path: record.path,
            branch: record.branch,
            headSha: record.head,
            machineId: repo.machineId,
            repoPath: repo.path,
            primary: index === 0,
          })
        }
      }),
    )

    // RESOLVED ONCE, UP FRONT, so every predicate below stays synchronous.
    // A row's machine is a durable read now, and `rowMachine` used to be called
    // from inside `.map` and `.filter`. An async callback there would put
    // promises in `claimed` (so no membership test could ever match, and claimed
    // worktrees would be swept as reclaimable) and would make the machine filter
    // compare a promise to an id — always unequal, dropping every candidate.
    //
    // Only issues with a worktree recorded (deleted ones included: their path is
    // still claimed) are read, in one SQL listing (POD-6194); they used to be
    // found by scanning the issue map, with a machine resolved for every issue.
    const withWorktrees = await this.store.deps.store.issues.listIssueRowsWhere({
      repo: false,
      live: false,
      hasWorktree: true,
      order: 'path-seq',
    })
    const machineByRow = new Map<IssueId, MachineId>()
    const unresolvedPaths = new Set<string>()
    let skippedUnresolvedMachines = 0
    for (const row of withWorktrees) {
      try {
        machineByRow.set(
          row.id,
          await this.store.resolveWorktreeMachine(row.machineId, row.repoPath),
        )
      } catch (error) {
        if (!isIssueRefusal(error)) throw error
        skippedUnresolvedMachines++
        if (row.worktreePath) unresolvedPaths.add(machinePathKey(row.worktreePath))
      }
    }
    const resolvedRows = withWorktrees.flatMap((row) => {
      const resolvedMachineId = machineByRow.get(row.id)
      return resolvedMachineId === undefined ? [] : [{ row, machineId: resolvedMachineId }]
    })
    const claimed = new Set<string>()
    for (const { row, machineId: resolvedMachineId } of resolvedRows) {
      if (!row.worktreePath) continue
      claimed.add(`${resolvedMachineId}\0${machinePathKey(row.worktreePath)}`)
    }
    const candidates = resolvedRows
      .filter(({ row }) => this.isCandidate(row, nowMs, afterDays))
      .filter((entry) => machineId === undefined || entry.machineId === machineId)
      .filter(
        ({ row, machineId: resolvedMachineId }) =>
          liveSessionsUsingWorktree(row.worktreePath, live, resolvedMachineId).length === 0,
      )
      .sort(
        (a, b) =>
          (a.row.closedAt ?? '').localeCompare(b.row.closedAt ?? '') ||
          a.row.id.localeCompare(b.row.id),
      )
      .map(({ row, machineId: resolvedMachineId }) => {
        const found = discovered.get(`${resolvedMachineId}\0${machinePathKey(row.worktreePath!)}`)
        return {
          issueId: row.id,
          title: row.title,
          worktreePath: row.worktreePath as string,
          closedAt: row.closedAt as string,
          machineId: resolvedMachineId,
          present: Boolean(found),
          protectedReason: found?.primary ? 'repository root' : null,
        }
      })

    const orphans = [...discovered.values()]
      .filter((entry) => !entry.primary)
      .filter((entry) => !unresolvedPaths.has(machinePathKey(entry.path)))
      .filter((entry) => !claimed.has(`${entry.machineId}\0${machinePathKey(entry.path)}`))
      .sort((a, b) => a.path.localeCompare(b.path))
      .map(({ primary: _primary, ...entry }) => entry)
    const allWorktreePaths = [...discovered.values()].map((entry) => entry.path)
    const reclaimableDiskPaths = candidates
      .filter((candidate) => candidate.present && !candidate.protectedReason)
      .map((candidate) => candidate.worktreePath)

    return {
      candidates,
      orphans,
      diagnostics,
      allWorktreePaths,
      reclaimableDiskPaths,
      skippedUnresolvedMachines,
    }
  }

  /**
   * Revalidate a background-job observation against live settings, row state, age, and
   * live path occupancy before proposing or releasing anything.
   */
  async tryObserved(observed: WorktreeGcObservation, nowMs: number, principal: CommandPrincipal) {
    return await this.store.d.store.transact(async () => {
      const policy = (await this.store.d.getSettings()).worktreeGc
      return await tryObservedWorktreeGc(this.store.d.store, observed, nowMs, principal, policy)
    })
  }

  private async refuseRelease(row: IssueRow, worktreePath: string, reason: string) {
    await this.store.emitEvent('issue.worktree_free_refused', row.id, {
      seq: row.seq,
      worktreePath,
      reason,
    })
    return { asked: false as const, reason }
  }
}

/** The same observed reclaim in the API or background worker, in its finish transaction. */
export async function tryObservedWorktreeGc(
  store: SessionStore,
  observed: WorktreeGcObservation,
  nowMs: number,
  principal: CommandPrincipal,
  policy: WorktreeGcPolicy,
) {
  return await store.transact(async () => {
    if (
      policy.mode === 'off' ||
      policy.mode !== observed.mode ||
      policy.afterDays !== observed.afterDays
    )
      return { outcome: 'precondition' as const }
    const row = await store.issues.getIssue(observed.issueId)
    if (
      !row ||
      row.deletedAt ||
      !isIssueClosed(row) ||
      !row.worktreePath ||
      row.worktreePendingSince ||
      row.worktreePath !== observed.worktreePath ||
      row.stage !== observed.stage ||
      (row.closedReason ?? null) !== observed.closedReason ||
      (row.closedAt ?? null) !== observed.closedAt
    )
      return { outcome: 'precondition' as const }
    const closedMs = Date.parse(row.closedAt ?? '')
    if (!Number.isFinite(closedMs) || closedMs > nowMs - policy.afterDays * DAY_MS)
      return { outcome: 'not-due' as const }
    const there = (await store.sessions.sessionsUnderPath(row.worktreePath)).filter(
      (session) => !row.machineId || session.machineId === row.machineId,
    )
    if (
      there.some(
        (session) =>
          session.status === 'live' ||
          session.status === 'starting' ||
          session.handoffTargetMachineId,
      )
    )
      return { outcome: 'precondition' as const }
    const event = async (kind: string, payload: object) => {
      await commandEndedContext(store)
        .ledger.writes.system('issues.server')
        .commit({
          write: async () => {
            await store.events.appendEvent({
              kind,
              subject: row.id,
              ts: new Date(nowMs).toISOString(),
              payload: { seq: row.seq, ...payload },
            })
          },
        })
    }
    if (observed.mode === 'propose') {
      await event('issue.worktree_gc_proposed', {
        worktreePath: observed.worktreePath,
        closedAt: observed.closedAt,
        afterDays: policy.afterDays,
      })
      return { outcome: 'proposed' as const }
    }
    const result = await freeWorktreeIfUnused(store, row.id, {
      ...freeOptionsOf(principal),
      onlyClosed: true,
      job: 'worktree-gc',
    })
    if (result === 'stored' || result === 'open')
      return { outcome: 'asked' as const, asked: result === 'stored' ? 1 : 0 }
    await event('issue.worktree_free_refused', { worktreePath: row.worktreePath, reason: result })
    return { outcome: 'refused' as const, reason: result }
  })
}
