import { randomUUID } from 'node:crypto'
import {
  AgentKind,
  isMachinePathWithinRoot,
  joinMachinePath,
  type MachineId,
  machinePathBasename,
  machinePathRelativeToRoot,
  machinePathSegments,
  machinePathsEqual,
  type RepoId,
  repoNameFromOrigin,
  type SessionId,
  type UserId,
} from '@podium/model'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { resolveRole } from '@podium/runtime'
import { TRPCError } from '@trpc/server'
import type { SessionStore } from '../../store'
import type { DurableIssueAccessIndex } from '../issues/access-index'
import { MachineQueryRefused } from '../machine-queries/refusal'
import type { MachineQueryService } from '../machine-queries/service'
import type { DaemonRpcService } from '../machines/rpc'
import type { MachinesService, MachineUseResolver } from '../machines/service'
import {
  transferHandoffPackage,
  verifiedBundleBases,
  verifiedCommonBundleBases,
} from './handoff-transfer'
import type { SessionIssueWorkflowPort } from './issue-workflow-port'
import type { Session } from './session'

type SessionLookup = (sessionId: SessionId) => Session | undefined

export interface SessionWorkspacePorts {
  store: SessionStore
  rpc: DaemonRpcService
  /** Machine queries (POD-8022): the target machine's home folder. */
  machineQueries: Pick<MachineQueryService, 'ask'>
  machines: MachinesService
  issueAccess: DurableIssueAccessIndex
  getSession: SessionLookup
  /** A session restored from its row when it is parked out of memory (POD-6160 D2f). */
  readSession?(sessionId: SessionId): Promise<Session | undefined>
  onWorktreesChanged(repoPath: string, machineId?: MachineId): void
  /** The repo registry write funnel: the row and the logical repo's record
   *  commit together (POD-6770). Absent: the write runs bare (fixtures). */
  commitRepoWrite?<T>(write: () => Promise<T>): Promise<T>
}

/** Machine-scoped repository and worktree operations used by lifecycle and handoff. */
export class SessionWorkspace {
  constructor(private readonly ports: SessionWorkspacePorts) {}

  async prepareTarget(input: {
    agentKind?: AgentKind
    cwd: string
    machineId?: MachineId
    use?: MachineUseResolver
    /** Whose default harness an unnamed agent kind resolves to (POD-6285). */
    owner: UserId
  }): Promise<{ cwd: string; machineId?: MachineId }> {
    if (!input.machineId) return { cwd: input.cwd }
    const parsed = AgentKind.safeParse(input.agentKind)
    const agentKind = parsed.success
      ? parsed.data
      : resolveRole(await this.ports.store.settings.getSettingsFor(input.owner), 'coding').harness
    // A freshly reconnected daemon temporarily hides its persisted inventory:
    // the old report belongs to the previous socket. Explicit placement can
    // afford to wait for this connection's report before the harness gate, and
    // must do so before ensureTargetRepo can clone anything onto the target.
    if (agentKind !== 'shell') await this.ports.machines.waitForInventory(input.machineId)
    await this.ports.machines.resolveMachineForAgent(
      input.machineId,
      input.cwd,
      agentKind,
      input.use,
    )
    const sourceRepo = (await this.ports.store.repos.listRepos())
      .filter((repo) => isMachinePathWithinRoot(repo.path, input.cwd))
      .sort((a, b) => b.path.length - a.path.length)[0]
    if (!sourceRepo || sourceRepo.machineId === input.machineId) {
      return { cwd: input.cwd, machineId: input.machineId }
    }
    const targetRepo = await this.ensureTargetRepo(sourceRepo, input.machineId)
    const suffix = machinePathRelativeToRoot(sourceRepo.path, input.cwd)
    return {
      cwd: suffix
        ? joinMachinePath(targetRepo.path, ...machinePathSegments(suffix, sourceRepo.path))
        : targetRepo.path,
      machineId: input.machineId,
    }
  }

  /**
   * The repository at `sourceRepoPath`, as `targetMachineId` has it — cloned there
   * if it has none. Returns the TARGET's checkout path (POD-1386).
   *
   * This is `prepareTarget`'s first half, exposed for callers that place a
   * REPOSITORY rather than a session cwd — `issues.start` with a machine pin.
   * Sharing it is the point: handoff resolves the target repo by `repoId` and
   * clones on absence, while issue start used to compare the source path
   * literally against the target's registered paths and refuse. Two machines have
   * two layouts, so that predicate refused on every correctly-configured second
   * machine. One resolver, not two.
   *
   * Same machine in and out is a no-op returning the source path, so a caller does
   * not have to ask whether a move is needed.
   */
  async resolveRepoOnMachine(sourceRepoPath: string, targetMachineId: MachineId): Promise<string> {
    const sourceRepo = (await this.ports.store.repos.listRepos())
      .filter((repo) => isMachinePathWithinRoot(repo.path, sourceRepoPath))
      .sort((a, b) => b.path.length - a.path.length)[0]
    if (!sourceRepo)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `no registered repository contains ${sourceRepoPath}`,
      })
    if (sourceRepo.machineId === targetMachineId) return sourceRepo.path
    const target = await this.ensureTargetRepo(sourceRepo, targetMachineId)
    return target.path
  }

  /**
   * MAKE `ref` RESOLVABLE ON `targetMachineId` (POD-1405) — the second of the two
   * faults behind POD-1386.
   *
   * A machine-pinned start hands `worktree add <path> <startPoint>` to the target,
   * and a start point it cannot resolve fails. `resolveRepoOnMachine` already puts
   * the right REPOSITORY there; this puts the right COMMITS in it.
   *
   * CLONE-PLUS-FETCH IS NOT SUFFICIENT, and that is the whole reason this exists:
   * our integration branches never reach origin, so no amount of fetching from a
   * shared remote can produce them. The objects have to move machine-to-machine.
   *
   * ONE MECHANISM, NOT A SECOND TRANSFER. Every step here already existed:
   * `revParseVerify` asks what the target has, `verifiedCommonBundleBases` takes
   * the intersection the source can actually bundle from, and
   * `transferHandoffPackage` is the same chunked source->server->target pipe
   * handoff and workspace-fetch use — this is its third caller. Only the two
   * bundle verbs are new, and they are transport primitives rather than a policy.
   *
   * IT VERIFIES RATHER THAN ASSUMES. The ref is re-checked on the target AFTER the
   * fetch, so a bundle that transferred but did not apply is a failure here rather
   * than a confusing `worktree add` error later.
   *
   * WHAT COMES BACK IS A SHA, NOT THE NAME THAT WENT IN (POD-1424). `bundleFetch`
   * deliberately does not create or move a branch — it makes the OBJECTS reachable
   * and leaves ref management to the caller. So after a successful transfer the
   * commit EXISTS on the target while a ref by that name still does not, and the
   * `worktree add` that follows would fail on the name. A branch name is
   * machine-local; a commit id is not.
   */
  async ensureRefOnMachine(input: {
    /** The machine-local checkout the commits come FROM. Passed rather than
     *  derived by repoId: an unidentified checkout (no origin) has no repoId, and
     *  deriving would silently make this a no-op for it. */
    sourceRepoPath: string
    sourceMachineId?: MachineId
    targetMachineId: MachineId
    targetRepoPath: string
    /** The start point a worktree will be created from — a branch name or sha. */
    ref: string
    /** Refs the target plausibly shares, cheapest first. Intersected, never trusted. */
    baseCandidates?: string[]
  }): Promise<{ transferred: boolean; startPoint: string }> {
    const { rpc } = this.ports
    const source = (await this.ports.store.repos.listRepos()).find(
      (repo) =>
        machinePathsEqual(repo.path, input.sourceRepoPath) &&
        (input.sourceMachineId === undefined || repo.machineId === input.sourceMachineId),
    )
    if (!source)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `no registered repository at ${input.sourceRepoPath}`,
      })
    const sourceRepoPath = source.path
    const sourceMachineId = source.machineId
    if (sourceMachineId === input.targetMachineId) {
      return { transferred: false, startPoint: input.ref }
    }

    // Resolve on the SOURCE first: the sha is what crosses, and what the target is
    // then verified against and started from.
    const sourceRef = await rpc.repoOp(
      'revParseVerify',
      sourceRepoPath,
      { ref: input.ref },
      sourceMachineId,
    )
    if (!sourceRef.ok) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `source machine cannot resolve ${input.ref}: ${sourceRef.output}`,
      })
    }
    const sha = sourceRef.output.trim().split(/\s+/u)[0] ?? ''
    if (!/^[0-9a-f]{40}$/u.test(sha)) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `source machine returned an unusable commit id for ${input.ref}: ${sha}`,
      })
    }

    /**
     * A NAME RESOLVING IS NOT THE SAME COMMIT RESOLVING (POD-1572).
     *
     * This used to return as soon as the target could rev-parse the NAME, which made
     * "every start from an origin branch free". For a SHARED name — `main`,
     * `origin/main` — every machine has its own, so the check passed on a target
     * arbitrarily far behind and the worktree add then started from the target's
     * stale name. Measured 2026-08-03: a start onto vmi3407763 with parentBranch
     * `main` created the branch 455 commits behind ludovico's main, no bundle, no
     * warning, exit status 0. So compare the COMMITS, not the names.
     */
    const already = await rpc.repoOp(
      'revParseVerify',
      input.targetRepoPath,
      { ref: input.ref },
      input.targetMachineId,
    )
    if (already.ok && already.output.trim().split(/\s+/u)[0] === sha) {
      return { transferred: false, startPoint: sha }
    }

    // What the target can prove it holds, intersected with what the source can
    // bundle FROM. `git bundle create ^<sha>` aborts on a base the source does
    // not know, so the intersection is a correctness requirement, not a saving.
    const candidates = [
      ...new Set([...(input.baseCandidates ?? []), 'main', 'origin/main', input.ref]),
    ]
    const sourceVerified = await Promise.all(
      candidates.map(
        async (ref) => await rpc.repoOp('revParseVerify', sourceRepoPath, { ref }, sourceMachineId),
      ),
    )
    const targetVerified = await Promise.all(
      verifiedBundleBases(sourceVerified).map(
        async (ref) =>
          await rpc.repoOp('revParseVerify', input.targetRepoPath, { ref }, input.targetMachineId),
      ),
    )
    const bases = verifiedCommonBundleBases(sourceVerified, targetVerified)

    /**
     * THE TARGET'S OWN TIP IS THE BEST BASE FOR A STALE SHARED NAME (POD-1572).
     *
     * When the target resolves the name to a DIFFERENT commit, that commit is the
     * gap's floor — the target proved it holds it by resolving it. Without it the
     * candidate list can intersect to nothing on a shared name (every candidate
     * resolves to the source's tip, which the target does not have) and the bundle
     * would carry the whole history to close a 455-commit gap. Only usable if the
     * SOURCE can name it too; a target ahead on an unrelated line simply gets the
     * wider bundle.
     */
    const targetSha = already.ok ? (already.output.trim().split(/\s+/u)[0] ?? '') : ''
    if (/^[0-9a-f]{40}$/u.test(targetSha) && !bases.includes(targetSha)) {
      const onSource = await rpc.repoOp(
        'revParseVerify',
        sourceRepoPath,
        { ref: targetSha },
        sourceMachineId,
      )
      if (onSource.ok) bases.push(targetSha)
    }

    /**
     * NOTHING TO SHIP IS NOT A FAILURE (POD-1542).
     *
     * The early return above asks whether the target resolves the ref by NAME to the
     * same commit, and a branch name is machine-local — a target that fetched the
     * branch, or received it from an earlier handoff, holds every commit while
     * having no ref by that name. Then the base intersection legitimately contains
     * the tip itself, `git bundle create <ref> ^<tip>` has an empty commit set, and
     * git refuses: "fatal: Refusing to create empty bundle."
     *
     * IT CANNOT SWALLOW A TRANSPORT FAILURE. `bases` only holds object ids the
     * TARGET independently proved it has (verifiedCommonBundleBases intersects
     * against targetVerified). An unreachable daemon yields no sha at all, so the
     * bundle is built and every downstream failure still throws.
     */
    if (bases.includes(sha)) return { transferred: false, startPoint: sha }

    // A NAME, NOT A PATH. The daemons derive the location from this token inside
    // their own stage dirs, so neither end takes a filesystem path from here.
    const token = `ref-${randomUUID().slice(0, 13)}` as const
    const created = await rpc.repoOp(
      'bundleCreate',
      sourceRepoPath,
      { token, ref: input.ref, ...(bases.length > 0 ? { bases: bases.join(',') } : {}) },
      sourceMachineId,
    )
    if (!created.ok)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `could not bundle ${input.ref} on the source: ${created.output}`,
      })
    // "<sizeBytes>\t<stagePath>" — the path is the SOURCE daemon's own, echoed
    // back exactly as the handoff export echoes its `stagePath`. Only that daemon
    // knows its home directory; a path computed here would be a guess about a
    // filesystem this process cannot see.
    const [rawSize, sourceStagePath] = created.output.split('\t')
    const sizeBytes = Number(rawSize)
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || !sourceStagePath) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `source reported an unusable bundle for ${input.ref}: ${created.output}`,
      })
    }

    await transferHandoffPackage({
      rpc,
      stageToken: token,
      sourceMachineId,
      targetMachineId: input.targetMachineId,
      sourceStagePath,
      sizeBytes,
    })

    const fetched = await rpc.repoOp(
      'bundleFetch',
      input.targetRepoPath,
      { token, ref: input.ref },
      input.targetMachineId,
    )
    if (!fetched.ok) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `could not fetch ${input.ref} on the target: ${fetched.output}`,
      })
    }
    // Verify the COMMIT, not the name: the objects are what travelled.
    const landed = await rpc.repoOp(
      'revParseVerify',
      input.targetRepoPath,
      { ref: sha },
      input.targetMachineId,
    )
    if (!landed.ok) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `${input.ref} (${sha.slice(0, 12)}) still does not resolve on the target after the bundle transferred: ${landed.output}`,
      })
    }
    return { transferred: true, startPoint: sha }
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
    if (!sourceRepo.repoId) return undefined
    return (await this.ports.store.repos.listRepos(targetMachineId)).find(
      (repo) => repo.repoId === sourceRepo.repoId,
    )
  }

  /**
   * Where a source repository ALREADY lives on another machine, or null (POD-1571).
   *
   * The lookup-only half of {@link resolveRepoOnMachine}, for the call sites that must
   * not create anything: adding a session to a started issue, and recreating its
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
    const repoName =
      repoNameFromOrigin(sourceRepo.originUrl)?.replace(/[^a-zA-Z0-9._-]+/gu, '-') || 'repository'
    const suffix = sourceRepo.repoId.replace(/[^a-zA-Z0-9]+/gu, '').slice(-8) || 'checkout'
    const targetPath = joinMachinePath(home.homePath, 'podium-repos', `${repoName}-${suffix}`)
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

  async fetch(input: { sourceSessionId: SessionId; callerSessionId: SessionId }): Promise<{
    path: string
    sameMachine: boolean
    sourceMachine: string
    branch: string
    headSha: string
    dirty: boolean
  }> {
    const source =
      this.ports.getSession(input.sourceSessionId) ??
      (await this.ports.readSession?.(input.sourceSessionId))
    if (!source) throw new TRPCError({ code: 'NOT_FOUND', message: 'unknown source session' })
    const caller = this.ports.getSession(input.callerSessionId)
    if (!caller) throw new TRPCError({ code: 'NOT_FOUND', message: 'unknown calling session' })
    const sourceMachine = (await this.ports.machines.listMachines()).find(
      (machine) => machine.id === source.machineId,
    )
    if (source.machineId === caller.machineId) {
      return {
        path: source.cwd,
        sameMachine: true,
        sourceMachine: sourceMachine?.name ?? source.machineId,
        branch: '',
        headSha: '',
        dirty: false,
      }
    }
    if (!sourceMachine?.online)
      throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'source machine is offline' })

    const repos = await this.ports.store.repos.listRepos()
    const sourceRepo = repos
      .filter(
        (repo) =>
          repo.machineId === source.machineId && isMachinePathWithinRoot(repo.path, source.cwd),
      )
      .sort((a, b) => b.path.length - a.path.length)[0]
    if (!sourceRepo?.repoId)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'source repository is not registered',
      })
    const fetcherRepo = repos.find(
      (repo) => repo.machineId === caller.machineId && repo.repoId === sourceRepo.repoId,
    )
    if (!fetcherRepo)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'this machine does not have the source repository',
      })

    const issue = source.issueId ? await this.ports.issueAccess.getMeta(source.issueId) : undefined
    const branch = issue?.branch ?? machinePathBasename(source.cwd)
    const candidates = [
      ...new Set(
        [issue?.parentBranch, 'main', 'origin/main', branch].filter((ref): ref is string =>
          Boolean(ref),
        ),
      ),
    ]
    const sourceVerified = await Promise.all(
      candidates.map(
        async (ref) =>
          await this.ports.rpc.repoOp('revParseVerify', sourceRepo.path, { ref }, source.machineId),
      ),
    )
    const sourceBaseShas = verifiedBundleBases(sourceVerified)
    const fetcherVerified = await Promise.all(
      sourceBaseShas.map(
        async (ref) =>
          await this.ports.rpc.repoOp(
            'revParseVerify',
            fetcherRepo.path,
            { ref },
            caller.machineId,
          ),
      ),
    )
    const baseShas = verifiedCommonBundleBases(sourceVerified, fetcherVerified)
    if (baseShas.length === 0) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'no verified common bundle base with the source repository',
      })
    }

    // `as const` so the MINT SITE declares the token's shape, the way the
    // base-ref token above already does (POD-1171). Without it this infers plain
    // `string` and the transfer call has to cast — which is the cast reappearing
    // one line further out, not a cast avoided.
    const fetchId = `ws-${randomUUID().slice(0, 13)}` as const
    const exported = await this.ports.rpc.workspaceExport(
      {
        fetchId,
        cwd: source.cwd,
        baseShas,
        repoId: sourceRepo.repoId,
        sourceMachineId: source.machineId,
      },
      source.machineId,
    )
    if (
      !exported.ok ||
      !exported.stagePath ||
      exported.sizeBytes === undefined ||
      !exported.manifest
    ) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: exported.error ?? 'source failed to export its workspace',
      })
    }
    await transferHandoffPackage({
      rpc: this.ports.rpc,
      stageToken: fetchId,
      sourceMachineId: source.machineId,
      targetMachineId: caller.machineId,
      sourceStagePath: exported.stagePath,
      sizeBytes: exported.sizeBytes,
    })
    const imported = await this.ports.rpc.workspaceImport(
      fetchId,
      fetcherRepo.path,
      caller.machineId,
    )
    if (!imported.ok || !imported.path) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: imported.error ?? 'failed to materialize the fetched workspace',
      })
    }
    return {
      path: imported.path,
      sameMachine: false,
      sourceMachine: sourceMachine.name,
      branch: exported.manifest.branch,
      headSha: exported.manifest.headSha,
      dirty: exported.manifest.snapshotSha !== null,
    }
  }

  async cleanPeeks(input: { callerSessionId: SessionId }): Promise<{ removed: string[] }> {
    const caller = this.ports.getSession(input.callerSessionId)
    if (!caller) throw new TRPCError({ code: 'NOT_FOUND', message: 'unknown calling session' })
    const repo = (await this.ports.store.repos.listRepos())
      .filter(
        (candidate) =>
          candidate.machineId === caller.machineId &&
          isMachinePathWithinRoot(candidate.path, caller.cwd),
      )
      .sort((a, b) => b.path.length - a.path.length)[0]
    if (!repo)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'calling session is not inside a registered repository',
      })
    const result = await this.ports.rpc.workspaceClean(repo.path, caller.machineId)
    if (!result.ok)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: result.error ?? 'workspace clean failed',
      })
    return { removed: result.removed ?? [] }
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
