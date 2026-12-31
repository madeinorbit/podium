/**
 * THE CHECKOUT OF AN AGENT THAT WORKS BESIDE ITS TASK (POD-9345; docs/design/cloud-sandboxes.md
 * 3.1), planned from rows only: a branch of its own, `<task branch>--<agent>`, cut from the task's
 * branch as it is now, in a worktree of its own on its sandbox.
 *
 * WHERE THE COMMITS COME FROM
 * - A task that was started: from its repository on its machine, unpushed commits included, by the
 *   branch transfer (POD-8071). Another member's machine sends them on that member's behalf: whoever
 *   may add an agent to a shared task may read its branch, and gets nothing else of the machine.
 * - A task that has no worktree yet: its parent branch, from the member's own connected machine that
 *   has the checkout, else from the repository's origin.
 *
 * The task's own machine, worktree and branch are not touched, and nothing is written on the task.
 */
import {
  asIssueId,
  type IssueId,
  type MachineId,
  machinePathsEqual,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { IssueWorkFolderPlan } from '@podium/protocol/daemon'
import { slugifyBranch } from '../../issue-util'
import type { IssueRow, SessionStore } from '../../store'
import type { StartTransfer } from '../issues/branch-transfer'
import { cloneRefusalOf, type SourceRepo } from '../repos/ensure-on-machine'
import { type StartClone, worktreePathFor } from '../sessions/clone-start'
import { SandboxPlacementRefused } from './placement'

/** What a session's start takes for a checkout of its own. */
export interface OwnCheckout {
  readonly cwd: string
  readonly workFolder: IssueWorkFolderPlan
  /** The branch; the start writes its row (`agent_branches`). */
  readonly ownBranch: string
  readonly transfer?: StartTransfer
  readonly clone?: StartClone
}

/** A sandbox costs money while it waits for a machine that is off: two minutes a leg. */
const SANDBOX_BRANCH_START_BY_MS = 2 * 60_000

const sourceOf = (
  repo: SourceRepo,
  issue: Pick<IssueRow, 'branch' | 'parentBranch'>,
): SourceRepo => ({
  machineId: repo.machineId,
  path: repo.path,
  originUrl: repo.originUrl,
  repoId: repo.repoId,
  prefix: repo.prefix,
  // Leave the task branch free for its linked worktree, including on a restart.
  ...(issue.parentBranch && issue.parentBranch !== issue.branch
    ? { checkoutBranch: issue.parentBranch }
    : {}),
})

/** The repository row a sandbox's code comes from: the checkout the issue names, else any other
 *  checkout of the same repository that has an address. */
export async function codeSourceOf(
  store: SessionStore,
  issue: Pick<IssueRow, 'repoPath' | 'repoId' | 'machineId' | 'branch' | 'parentBranch'>,
): Promise<SourceRepo | undefined> {
  const repos = await store.repos.listRepos()
  const atPath = repos.filter((repo) => machinePathsEqual(repo.path, issue.repoPath))
  const named = atPath.find((repo) => repo.machineId === issue.machineId) ?? atPath[0]
  const repoId = named?.repoId ?? issue.repoId
  const found =
    named?.originUrl || !repoId
      ? named
      : (repos.find((repo) => repo.repoId === repoId && repo.originUrl) ?? named)
  return found && sourceOf(found, issue)
}

/** `<task branch>--<agent>-<4 of its session's id>`: two agents of one name never meet. */
export function ownBranchName(taskBranch: string, agent: string, sessionId: SessionId): string {
  const name = agent
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 24)
    .replace(/^-+|-+$/g, '')
  return `${taskBranch}--${name || 'agent'}-${sessionId.slice(0, 4)}`
}

export async function planOwnCheckout(
  store: SessionStore,
  input: {
    readonly issue: IssueRow
    readonly sandboxId: MachineId
    /** The member the agent works for: the sandbox is theirs. */
    readonly owner: UserId
    readonly sessionId: SessionId
    /** Its name, else its harness. */
    readonly agent: string
    readonly connected: ReadonlySet<MachineId>
  },
): Promise<OwnCheckout> {
  const { issue, sandboxId, owner } = input
  const source = await codeSourceOf(store, issue)
  const refusal = cloneRefusalOf(source ?? { originUrl: null, repoId: null })
  const target = (await store.repos.listRepos(sandboxId)).find(
    (repo) => source !== undefined && repo.repoId !== null && repo.repoId === source.repoId,
  )
  if (source === undefined || (target === undefined && refusal !== undefined))
    throw new SandboxPlacementRefused(refusal?.message ?? 'The repository is not registered')
  const branch = ownBranchName(
    issue.branch ?? slugifyBranch(issue.seq, issue.title),
    input.agent,
    input.sessionId,
  )
  const repoPath = target?.path ?? source.path
  const plan = (startPoint: string): Pick<OwnCheckout, 'cwd' | 'workFolder' | 'ownBranch'> => {
    const path = worktreePathFor(repoPath, branch)
    return {
      cwd: path,
      ownBranch: branch,
      workFolder: {
        issueId: asIssueId(issue.id) as IssueId,
        repoPath,
        path,
        branch,
        create: { startPoint },
      },
    }
  }
  // The task's own branch, once a run made it; before that, what it will be cut from.
  const made = issue.branch !== null && !issue.worktreePendingSince
  const from = made && issue.branch ? issue.branch : issue.parentBranch
  const holders = (await store.repos.listRepos()).filter(
    (repo) => machinePathsEqual(repo.path, issue.repoPath) && repo.machineId !== sandboxId,
  )
  const home = made ? holders.find((repo) => repo.machineId === issue.machineId) : undefined
  let holder = home
  if (holder === undefined && !made) {
    for (const repo of holders) {
      if (!input.connected.has(repo.machineId)) continue
      if ((await store.machines.custodian(repo.machineId)) !== owner) continue
      holder = repo
      break
    }
  }
  if (holder !== undefined && from) {
    const custodian = await store.machines.custodian(holder.machineId)
    return {
      ...plan(`refs/heads/${from}`),
      transfer: {
        // Its address may be known only from another checkout of the repository.
        sourceRepo: { ...source, machineId: holder.machineId, path: holder.path },
        commit: `refs/heads/${from}`,
        candidates: [
          ...new Set([
            ...(issue.parentBranch ? [`refs/heads/${issue.parentBranch}`] : []),
            `refs/heads/${from}`,
          ]),
        ],
        ...(target ? { targetRepoPath: target.path } : {}),
        startByMs: SANDBOX_BRANCH_START_BY_MS,
        ...(custodian !== null && custodian !== owner ? { sourceMember: custodian } : {}),
      },
    }
  }
  // The task's branch is in the sandbox's own repository, or on the origin.
  const here = made && issue.machineId === sandboxId
  return {
    ...plan(here ? `refs/heads/${from}` : from ? `refs/remotes/origin/${from}` : 'HEAD'),
    ...(target === undefined ? { clone: { sourceRepo: source, cwdSuffix: [] } } : {}),
  }
}
