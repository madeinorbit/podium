import {
  isMachinePathWithinRoot,
  joinMachinePath,
  type MachineId,
  machinePathRelativeToRoot,
  machinePathSegments,
  machinePathsEqual,
  type RepoId,
} from '@podium/model'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { TRPCError } from '@trpc/server'
import type { SessionStore } from '../../store'
import type { DurableIssueAccessIndex } from '../issues/access-index'
import { MachineQueryRefused } from '../machine-queries/refusal'
import type { MachineQueryService } from '../machine-queries/service'
import type { DaemonRpcService } from '../machines/rpc'
import type { MachinesService } from '../machines/service'
import { cloneRefusalOf } from '../repos/ensure-on-machine'
import { repoOnMachineByIdentity } from '../repos/identity'
import { MANAGED_CLONES_FOLDER, managedCloneFolder } from '../repos/managed-folder'
import type { StartClone } from './clone-start'
import type { SessionIssueWorkflowPort } from './issue-workflow-port'
import type { Session } from './session'

export interface SessionWorkspacePorts {
  store: SessionStore
  rpc: DaemonRpcService
  /** Machine queries (POD-8022): the target machine's home folder. */
  machineQueries: Pick<MachineQueryService, 'ask'>
  machines: MachinesService
  issueAccess: DurableIssueAccessIndex
  onWorktreesChanged(repoPath: string, machineId?: MachineId): void
  /** The repo registry write funnel: the row and the logical repo's record
   *  commit together (POD-6770). Absent: the write runs bare (fixtures). */
  commitRepoWrite?<T>(write: () => Promise<T>): Promise<T>
}

/** Machine-scoped repository and worktree operations used by lifecycle and handoff. */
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
   * Where a source repository ALREADY lives on another machine, or null (POD-1571).
   *
   * The lookup only, for the call sites that must not create anything: adding a session to a started issue, and recreating its
   * worktree, both need a repository that is already there — the worktree they are
   * about to use is IN it. Returning null on absence is the point: the caller then
   * guards against the source path and `requireMachineForRepo` still refuses, with its
   * actionable message. A resolver that clones on absence would make that refusal
   * impossible.
   */
  async findRepoOnMachine(
    sourceRepoPath: string,
    targetMachineId: MachineId,
  ): Promise<string | null> {
    const source = (await this.ports.store.repos.listRepos()).find((repo) =>
      machinePathsEqual(repo.path, sourceRepoPath),
    )
    if (!source) return null
    if (source.machineId === targetMachineId) return source.path
    return (await this.repoOnMachineByIdentity(source, targetMachineId))?.path ?? null
  }

  /**
   * THE HANDOFF'S CLONE, LEFT FOR ITS ONE CALLER (POD-8115): a session's start no longer calls
   * it (`prepareTarget` is rows only, and the start's clone is the saved `repo.clone` of
   * `ensureRepoOnMachine`). The handoff's preflight still waits on it; POD-8072 converts that
   * caller to `ensureRepoOnMachine` (`clone:handoff`) and deletes this, `repoOp('clone')` and
   * the daemon's clone repo op.
   */
  async ensureTargetRepo(
    sourceRepo: {
      machineId: MachineId
      path: string
      originUrl: string | null
      repoId: RepoId | null
      prefix: string | null
    },
    targetMachineId: MachineId,
  ): Promise<{
    machineId: MachineId
    path: string
    originUrl: string | null
    repoId: RepoId | null
    prefix: string | null
  }> {
    // ONE IDENTITY RULE, shared with findRepoOnMachine (POD-1571). Fork it and the
    // placement paths drift apart again — and a raw `repoId === repoId` here made
    // every UNIDENTIFIED checkout (null repoId) match every other one.
    const existing = await this.repoOnMachineByIdentity(sourceRepo, targetMachineId)
    if (existing) return existing
    if (!sourceRepo.originUrl || !sourceRepo.repoId) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'target machine lacks this repository and the source has no clone URL',
      })
    }
    const home = await this.ports.machineQueries
      .ask(MACHINE_QUERY_KINDS.dirBrowse, targetMachineId, {})
      .catch((error: unknown) => {
        if (!(error instanceof MachineQueryRefused)) throw error
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: error.message })
      })
    // The one managed-folder rule, shared with `repo.clone` (POD-8082).
    const folder = managedCloneFolder({
      originUrl: sourceRepo.originUrl,
      repoId: sourceRepo.repoId,
    })
    const targetPath = joinMachinePath(
      home.homePath,
      MANAGED_CLONES_FOLDER,
      `${folder.name}-${folder.suffix}`,
    )
    const cloned = await this.ports.rpc.repoOp(
      'clone',
      home.homePath,
      { originUrl: sourceRepo.originUrl, path: targetPath },
      targetMachineId,
    )
    if (!cloned.ok)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `could not clone repository on target: ${cloned.output}`,
      })
    // Through the registry's write funnel, so the cloned repo's record reaches
    // clients with the row. A bare write left it off the feed until the next
    // boot reconcile (POD-6769's finding).
    const originUrl = sourceRepo.originUrl
    const register = async () =>
      await this.ports.store.repos.addRepo(
        targetPath,
        targetMachineId,
        originUrl,
        sourceRepo.prefix ?? undefined,
      )
    await (this.ports.commitRepoWrite ? this.ports.commitRepoWrite(register) : register())
    const registered = (await this.ports.store.repos.listRepos(targetMachineId)).find((repo) =>
      machinePathsEqual(repo.path, targetPath),
    )
    if (!registered || registered.repoId !== sourceRepo.repoId) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'cloned repository identity does not match the handoff source',
      })
    }
    this.ports.onWorktreesChanged(targetPath, targetMachineId)
    return registered
  }

  /**
   * WHERE A RESUMED SESSION RUNS, FROM STORED DATA ONLY (POD-7680 part A): the folder it starts
   * in and, for an issue session with a branch, the work-folder plan its `session.run` command
   * carries. The daemon makes the worktree; nothing here asks a machine. The decision of which
   * machine's paths apply is the one the server's own repair made.
   */
  async resumeWorkFolder(
    session: Pick<Session, 'issueId' | 'cwd' | 'machineId'>,
    issues: SessionIssueWorkflowPort,
  ): Promise<
    | {
        readonly ok: true
        readonly cwd: string
        readonly plan?: Extract<
          Awaited<ReturnType<SessionIssueWorkflowPort['resumeWorktreePlan']>>,
          { ok: true }
        >['plan']
      }
    | { readonly ok: false; readonly reason: string }
  > {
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
        ? await this.findRepoOnMachine(issue.repoPath, assignedMachineId)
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
}
