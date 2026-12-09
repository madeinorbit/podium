/** Test-only writes and observations for watch lists across real Core processes. */
import { asIssueId, asMachineId, asUserId } from '@podium/model'
import type { SessionRegistry } from '../relay'
import type { IssueRow } from '../store'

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
  const issues = registry.modules.issues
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
      const settings = registry.modules.settings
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
