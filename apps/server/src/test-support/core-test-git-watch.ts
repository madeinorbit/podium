/** Test-only writes and observations for watch lists across real Core processes. */
import { asIssueId, asMachineId, asUserId } from '@podium/model'
import type { WriteScope } from '@podium/sync'
import { composedLedgerOf } from '../ledger-composition'
import type { SessionRegistry } from '../live/relay'
import type { IssueRow, SessionStore } from '../store'
import { issueRowFixture } from './issue-row'

export const CORE_GIT_WATCH_REPO = '/core-test/git-watch'

export type CoreGitWatchOp =
  | { op: 'seed'; machineId: string }
  | {
      op: 'edit'
      issueId: string
      patch: Partial<
        Pick<IssueRow, 'title' | 'parentBranch' | 'branch' | 'worktreePath' | 'machineId'>
      >
    }
  | { op: 'defaultBase'; branch: string }
  | { op: 'repoBase'; machineId: string; branch: string | null }
  | { op: 'state'; machineId: string }
  /** The issue row as this process's database holds it (POD-8004). */
  | { op: 'issue'; issueId: string }

export function coreTestGitWatch(registry: SessionRegistry) {
  const store = registry.sessionStore
  const issues = registry.services.issues
  const issueStore = issues.reports.store
  let passes = 0
  const recheck = registry.gitRefWatch.landingBasesChanged.bind(registry.gitRefWatch)
  registry.gitRefWatch.landingBasesChanged = async (ids) => {
    passes++
    await recheck(ids)
  }
  return async (op: CoreGitWatchOp): Promise<unknown> => {
    if (op.op === 'issue') return (await store.issues.getIssue(asIssueId(op.issueId))) ?? null
    if (op.op === 'state') {
      return { passes, list: (await store.gitWatch.list(asMachineId(op.machineId))) ?? null }
    }
    if (op.op === 'defaultBase') {
      const owner = await store.users.earliestAdmin()
      if (!owner) throw new Error('the workspace has no administrator')
      const settings = registry.services.settings
      const current = await settings.getSettings()
      await settings.setSettingsFor(asUserId(owner.id), {
        ...current,
        gitWorkflow: { ...current.gitWorkflow, defaultParentBranch: op.branch },
      })
      return null
    }
    if (op.op === 'repoBase') {
      await issueStore.serverWriter.commit({
        write: async () =>
          await store.repos.setRepoDefaultParentBranch(
            asMachineId(op.machineId),
            CORE_GIT_WATCH_REPO,
            op.branch,
          ),
      })
      return null
    }
    if (op.op === 'edit') {
      const row = await issueStore.draftOrThrow(op.issueId)
      Object.assign(row, op.patch)
      await issueStore.persist(issueStore.serverWriter, row)
      return null
    }
    const machineId = asMachineId(op.machineId)
    await issueStore.serverWriter.commit({
      write: async () => await store.repos.addRepo(CORE_GIT_WATCH_REPO, machineId),
    })
    const created = await issues.crud.create(issueStore.serverWriter, {
      repoPath: CORE_GIT_WATCH_REPO,
      title: 'Watched issue',
      startNow: false,
    })
    const row = await issueStore.draftOrThrow(created.id)
    row.machineId = machineId
    row.branch = 'issue/watched'
    row.worktreePath = `${CORE_GIT_WATCH_REPO}/worktree`
    row.parentBranch = 'main'
    await issueStore.persist(issueStore.serverWriter, row)
    return { issueId: row.id }
  }
}

/**
 * The same writes from a core without a live composition (a worker-only process, POD-8102):
 * through the workspace's store, as the background worker's own jobs write. It counts no recheck
 * passes: those happen where the watch lists live.
 */
export function coreTestGitWatchOnStore(store: SessionStore) {
  // A synced write commits through the store's ledger, as a background job's does.
  const committed = async (write: (scope: WriteScope) => Promise<void>) => {
    const composition = composedLedgerOf(store)
    if (!composition) throw new Error('the git watch fixture needs the writing composition')
    await composition.writes.system('boot.reconcile').commit({ write })
  }
  return async (op: CoreGitWatchOp): Promise<unknown> => {
    if (op.op === 'issue') return (await store.issues.getIssue(asIssueId(op.issueId))) ?? null
    if (op.op === 'state') {
      return { passes: 0, list: (await store.gitWatch.list(asMachineId(op.machineId))) ?? null }
    }
    if (op.op === 'defaultBase') {
      const current = await store.settings.getSettings()
      await committed(async () => {
        await store.settings.setSettings({
          ...current,
          gitWorkflow: { ...current.gitWorkflow, defaultParentBranch: op.branch },
        })
      })
      return null
    }
    if (op.op === 'repoBase') {
      await committed(async () => {
        await store.repos.setRepoDefaultParentBranch(
          asMachineId(op.machineId),
          CORE_GIT_WATCH_REPO,
          op.branch,
        )
      })
      return null
    }
    if (op.op === 'edit') {
      const row = await store.issues.getIssue(asIssueId(op.issueId))
      if (!row) throw new Error(`no issue ${op.issueId}`)
      await committed(async (scope) => {
        await store.issues.upsertIssue(scope, { ...row, ...op.patch })
      })
      return null
    }
    const machineId = asMachineId(op.machineId)
    await committed(async () => {
      await store.repos.addRepo(CORE_GIT_WATCH_REPO, machineId)
    })
    const owner = await store.users.earliestAdmin()
    if (!owner) throw new Error('the workspace has no administrator')
    const id = asIssueId('iss_core_git_watch')
    const repoId = await store.repos.resolveRepoIdForPath(CORE_GIT_WATCH_REPO, machineId)
    await committed(async (scope) => {
      await store.issues.upsertIssue(
        scope,
        issueRowFixture({
          id,
          seq: 1,
          title: 'Watched issue',
          repoPath: CORE_GIT_WATCH_REPO,
          repoId,
          machineId,
          ownerUserId: owner.id,
          createdByActor: owner.id,
          createdByOnBehalfOf: owner.id,
          parentId: null,
          blockedBy: [],
          branch: 'issue/watched',
          worktreePath: `${CORE_GIT_WATCH_REPO}/worktree`,
          parentBranch: 'main',
          deletedAt: null,
        }),
      )
    })
    return { issueId: id }
  }
}
