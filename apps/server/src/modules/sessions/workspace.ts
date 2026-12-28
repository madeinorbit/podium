import {
  isMachinePathWithinRoot,
  joinMachinePath,
  type MachineId,
  machinePathRelativeToRoot,
  machinePathSegments,
  type RepoId,
} from '@podium/model'
import { TRPCError } from '@trpc/server'
import type { SessionStore } from '../../store'
import type { DurableIssueAccessIndex } from '../issues/access-index'
import { cloneRefusalOf } from '../repos/ensure-on-machine'
import { findRepoOnMachine, repoOnMachineByIdentity } from '../repos/identity'
import { MANAGED_CLONES_FOLDER, managedCloneFolder } from '../repos/managed-folder'
import { type StartClone, worktreePathFor } from './clone-start'
import type { SessionIssueWorkflowPort } from './issue-workflow-port'
import type { Session } from './session'

export interface SessionWorkspacePorts {
  store: SessionStore
  issueAccess: DurableIssueAccessIndex
}

/** Machine-scoped repository and worktree operations used by the session lifecycle. */
export class SessionWorkspace {
  constructor(private readonly ports: SessionWorkspacePorts) {}

  /**
   * WHERE A NEW SESSION PINNED TO A MACHINE STARTS, FROM ROWS ONLY (POD-8115). The start calls it
   * once it has resolved the machine (`SessionStart`, with `planTarget`), so it asks no machine,
   * waits for nothing, and answers at once in any server process:
   *  - the machine is the source repository's (or the folder is in no registered repository): the
   *    folder as asked;
   *  - the machine has the repository (the one identity rule): the same folder in its checkout;
   *  - otherwise: a provisional folder (the managed clone folder under the machine's saved home,
   *    else the folder as asked) and `clone`: the start writes the session `starting` with the
   *    repository's clone in the same transaction (`SessionStart.spawn`), and the clone's end
   *    places the session and creates its run. A repository that cannot be cloned (no origin, a
   *    secret in its address) is refused here, before anything is written.
   * The harness gate is the start's, on the saved rows (`resolveMachineForAgent`,
   * `requireAgentPlacement`, POD-8068): a machine that reconnected a second ago is accepted, and
   * the daemon answers in `session.run` when it cannot host the agent.
   */
  async prepareTarget(input: {
    cwd: string
    machineId: MachineId
  }): Promise<{ cwd: string; clone?: StartClone }> {
    const sourceRepo = (await this.ports.store.repos.listRepos())
      .filter((repo) => isMachinePathWithinRoot(repo.path, input.cwd))
      .sort((a, b) => b.path.length - a.path.length)[0]
    if (!sourceRepo || sourceRepo.machineId === input.machineId) return { cwd: input.cwd }
    const suffix = machinePathRelativeToRoot(sourceRepo.path, input.cwd)
    const cwdSuffix = suffix ? machinePathSegments(suffix, sourceRepo.path) : []
    const inFolder = (root: string) =>
      cwdSuffix.length ? joinMachinePath(root, ...cwdSuffix) : root
    const present = await repoOnMachineByIdentity(
      this.ports.store.repos,
      sourceRepo,
      input.machineId,
    )
    if (present) return { cwd: inFolder(present.path) }
    const refusal = cloneRefusalOf(sourceRepo)
    if (refusal) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: refusal.message })
    // The folder the machine will choose, when its saved inventory names its home; the clone's
    // end writes the folder the machine reports either way.
    const home = (await this.ports.store.machines.getMachine(input.machineId))?.inventory?.homePath
    const folder = managedCloneFolder({
      originUrl: sourceRepo.originUrl as string,
      repoId: sourceRepo.repoId as RepoId,
    })
    return {
      cwd: home
        ? inFolder(joinMachinePath(home, MANAGED_CLONES_FOLDER, `${folder.name}-${folder.suffix}`))
        : input.cwd,
      clone: {
        sourceRepo: {
          machineId: sourceRepo.machineId,
          path: sourceRepo.path,
          originUrl: sourceRepo.originUrl,
          repoId: sourceRepo.repoId,
          prefix: sourceRepo.prefix,
        },
        cwdSuffix,
      },
    }
  }

  /**
   * The identity rule itself: which checkout on `targetMachineId` IS this repository.
   *
   * Origin-derived `repoId`, never the path — two machines have two layouts. A null
   * repoId is NOT an identity: unidentified checkouts would all match each other, so
   * they match nothing here and the caller falls back to refusing.
   */
  private async repoOnMachineByIdentity<T extends { repoId: RepoId | null }>(
    sourceRepo: T,
    targetMachineId: MachineId,
  ) {
    return await repoOnMachineByIdentity(this.ports.store.repos, sourceRepo, targetMachineId)
  }

  /**
   * WHERE A RESUMED SESSION RUNS, FROM STORED DATA ONLY (POD-7680 part A): the folder it starts
   * in and, for an issue session with a branch, the work-folder plan its `session.run` command
   * carries. The daemon makes the worktree; nothing here asks a machine. The decision of which
   * machine's paths apply is the one the server's own repair made.
   */
  async resumeWorkFolder(
    session: Pick<Session, 'sessionId' | 'issueId' | 'cwd' | 'machineId'>,
    issues: SessionIssueWorkflowPort,
  ): Promise<
    | {
        readonly ok: true
        readonly cwd: string
        /** The folder is the agent's own checkout, not its issue's worktree (POD-9345). */
        readonly ownBranch?: true
        readonly plan?: Extract<
          Awaited<ReturnType<SessionIssueWorkflowPort['resumeWorktreePlan']>>,
          { ok: true }
        >['plan']
      }
    | { readonly ok: false; readonly reason: string }
  > {
    const own = await this.ports.store.agentBranches.get(session.sessionId)
    if (own?.repoPath && own.worktreePath) {
      const fallback = `resume/${own.branch}`
      return {
        ok: true,
        cwd: own.worktreePath,
        ownBranch: true,
        plan: {
          issueId: own.issueId,
          repoPath: own.repoPath,
          path: own.worktreePath,
          branch: own.branch,
          fallback: {
            branch: fallback,
            path: worktreePathFor(own.repoPath, fallback),
            startPoints: [...(own.baseCommit ? [own.baseCommit] : []), 'HEAD'],
          },
        },
      }
    }
    const issueId = session.issueId ?? (await this.ports.issueAccess.issueForCwd(session.cwd))
    if (!issueId) return { ok: true, cwd: session.cwd }
    const issue = await this.ports.issueAccess.getMeta(issueId)
    if (!issue) return { ok: true, cwd: session.cwd }
    // A recorded path is only valid on the machine that hosts its repository; a session that
    // moved uses the paths of its own machine.
    const assignedMachineId = session.machineId
    const issueMachineId = issue.machineId ?? undefined
    const machineMoved = Boolean(
      assignedMachineId && issueMachineId && assignedMachineId !== issueMachineId,
    )
    const targetRepoPath =
      !machineMoved && assignedMachineId && issueMachineId && issue.repoPath
        ? await findRepoOnMachine(this.ports.store.repos, issue.repoPath, assignedMachineId)
        : null
    const repoPathMoved = Boolean(targetRepoPath && targetRepoPath !== issue.repoPath)
    const requestedMachineId = machineMoved || repoPathMoved ? assignedMachineId : undefined
    if (!issue.branch) {
      return { ok: true, cwd: (!requestedMachineId && issue.worktreePath) || session.cwd }
    }
    const planned = await issues.resumeWorktreePlan(issueId, requestedMachineId)
    if (!planned.ok) return planned
    return { ok: true, cwd: planned.plan.path, plan: planned.plan }
  }

  /**
   * WHERE A SESSION STARTS WHEN ITS FOLDER IS GONE (POD-8837), from stored data only, in order:
   * the issue's worktree, the issue's repository on the session's machine, then the registered
   * repository on that machine that holds the session's folder. The daemon uses the first that
   * exists, else its home folder: a session can always run again.
   */
  async fallbackFolders(
    session: Pick<Session, 'issueId' | 'cwd' | 'machineId'>,
  ): Promise<string[]> {
    const machineId = session.machineId
    if (!machineId) return []
    const folders: string[] = []
    const issueId = session.issueId ?? (await this.ports.issueAccess.issueForCwd(session.cwd))
    const issue = issueId ? await this.ports.issueAccess.getMeta(issueId) : undefined
    if (issue) {
      const sameMachine = !issue.machineId || issue.machineId === machineId
      if (sameMachine && issue.worktreePath) folders.push(issue.worktreePath)
      if (issue.repoPath) {
        const repo = await findRepoOnMachine(this.ports.store.repos, issue.repoPath, machineId)
        if (repo) folders.push(repo)
        else if (sameMachine) folders.push(issue.repoPath)
      }
    }
    const holding = (await this.ports.store.repos.listRepos(machineId))
      .filter((repo) => isMachinePathWithinRoot(repo.path, session.cwd))
      .sort((a, b) => b.path.length - a.path.length)[0]
    if (holding) folders.push(holding.path)
    return [...new Set(folders)].filter((folder) => folder !== session.cwd).slice(0, 4)
  }
}
