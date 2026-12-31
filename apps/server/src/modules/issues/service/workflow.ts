import { randomUUID } from 'node:crypto'
import { createLogger } from '@podium/logger'
import {
  asIssueId,
  asMachineId,
  asSessionId,
  type CredentialId,
  DEFER_NEXT_MESSAGE,
  type GitProbeTarget,
  type IssueGitState,
  type IssueId,
  type IssueProjection,
  type IssueRehomeTarget,
  isAgentFieldSet,
  issueRefsPattern,
  joinMachinePath,
  type MachineId,
  machinePathsEqual,
  type SessionId,
  type SessionMeta,
  sameWorktreePath,
  spawnedByTag,
  type UserId,
} from '@podium/model'
import { formatIssueRef, type WorktreeGcObservation } from '@podium/protocol'
import type { IssueWorkFolderPlan, IssueWorktreeWrite } from '@podium/protocol/daemon'
import { resolveSpawnDefaults } from '@podium/runtime'
import { type CommandPrincipal, systemPrincipal } from '../../../command-principal'
import { sessionsForIssue } from '../../../issue-util'
import { type LinearIssue, searchIssues } from '../../../linear'
import { resolveLaunchSelection } from '../../../model-validation'
import type { IssueRow } from '../../../store'
import { afterCommit } from '../../../store/executor/executor'
import { codeSourceOf, type OwnCheckout, planOwnCheckout } from '../../cloud/own-checkout'
import { type PreparedSandbox, SandboxPlacementRefused } from '../../cloud/placement'
import { CredentialRefError, credentialIdForRef } from '../../credentials/credential-ref'
import { beginChatUploadClaims, creationUploads } from '../../files/upload-move'
import type { LocalRefreshChange } from '../../local-refresh'
import { MachineCommandRefusedError } from '../../machine-commands'
import { cloneRefusalOf, NO_ORIGIN_TEXT, type SourceRepo } from '../../repos/ensure-on-machine'
import type { StartClone } from '../../sessions/clone-start'
import { BRANCH_START_BY_MS, type StartTransfer } from '../branch-transfer'
import { issueWorktreeColumnsOf } from '../issue-worktree-end'
import { createWorktreeEnsure } from '../worktree-ensure-command'
import {
  cancelIssueWorktreeFrees,
  freeOptionsOf,
  freeWorktreeIfUnused,
} from '../worktree-free-command'
import { cleanupRefusal, orderWorktreeRemoval } from '../worktree-remove-command'
import { IssueAssistantDigestModule, type ModelCall } from './assistant'
import type { IssueStore } from './core'
import type { IssueCrudModule } from './crud'
import type { IssueCommentsMailModule } from './mail'
import { IssueRefusal } from './refusal'
import type { CreateIssueInput, IssueWriter } from './types'
import { IssueWorktreeGcModule } from './worktree-gc'

const log = createLogger('server:issues')

function _missingGitReference(output: string, ref: string): boolean {
  return output.split(/\r?\n/u).includes(`fatal: invalid reference: ${ref}`)
}

/** What `start` takes beyond the issue and an explicit harness. */
export interface IssueStartOptions {
  spawnedBy?: string
  /** The human starting this work (POD-6283): the person, or the human an agent
   *  acts for. The session it spawns is theirs, whoever owns the task. Absent
   *  (a system job) = the task's owner. */
  onBehalfOf?: UserId
  /** Client-minted identity for an optimistic first-session insert. */
  sessionId?: SessionId
  forceUnknownModel?: boolean
  /** Explicit per-launch model/effort (POD-1545). Beats the issue's stored value
   *  and PERSISTS onto the issue, so every later spawn on it agrees. */
  model?: string
  effort?: string
  /** Agent profile by name or id (POD-6107); persists onto the issue. */
  agentProfile?: string
  /** The credential the spawned session runs on: a label, an id or `none`
   *  (credential management §9). Launch-only: never stored on the issue. */
  credential?: string
}

/** What `addSession` takes besides the agent: who and what the session runs on. */
export interface AddSessionOptions {
  spawnedBy?: string
  forceUnknownModel?: boolean
  onBehalfOf?: UserId
  sessionId?: SessionId
  /** The credential reference the caller named (label, id or `none`). */
  credential?: string
  /** That reference resolved; set by `addSession` itself before it spawns. */
  credentialId?: CredentialId | null
  /** The new agent's first turn; without one it waits for a message. */
  prompt?: string
}

/** The started issue, plus what was spawned when this start spawned a session. */
export type IssueStartResult = IssueProjection &
  Partial<{
    agentId: string
    harness: string
    model: string | null
    effort: string | null
    machine: string
    /** What the person should know about where it runs (POD-9345). */
    warning: string
  }>

/** Who owns a session started on this task (design §2.3, POD-6283): the human
 *  who started it; the task's owner only when no human did (a system job). */
function sessionOwnerFor(row: IssueRow, opts?: { onBehalfOf?: UserId }): { ownerUserId?: UserId } {
  const owner = opts?.onBehalfOf ?? row.ownerUserId
  return owner ? { ownerUserId: owner } : {}
}

/**
 * Git-workflow capability: ONE issue's git life — worktree start/cleanup, PR/merge
 * actions, extra sessions, Linear search, and the per-session git projection whose
 * debounce this module owns. The LLM activity digest is reached through its own
 * module ({@link IssueAssistantDigestModule}); the delegates below are what keeps
 * its callers on one object.
 *
 * `freeWorktreeKeepBranch` and `cleanup` take an explicit
 * {@link CommandPrincipal} (POD-1344). The authenticated transport had the
 * caller all along; this plane used to drop it and stamp `system:<job>` on the
 * six addComment sites below (POD-1315's honest interim). Callers that truly
 * have no human — tests and in-process jobs — still pass `systemPrincipal`,
 * but every registry/tRPC and session-stop entry hands through the real
 * principal so comments name who asked.
 */
export class IssueGitWorkflowModule {
  /** The activity digest, reached only through its own module (POD-1606). */
  private readonly assistant: IssueAssistantDigestModule
  /** Closed-worktree reclamation and background-job revalidation (POD-564). */
  private readonly worktreeGc: IssueWorktreeGcModule

  constructor(
    readonly store: IssueStore,
    private readonly crud: () => Pick<
      IssueCrudModule,
      'update' | 'create' | 'close' | 'defer' | 'agentProfileIdFor' | 'switchesHarness'
    >,
    private readonly commentsMail: () => Pick<
      IssueCommentsMailModule,
      'addComment' | 'keepComment'
    >,
  ) {
    // The activity digest is a SECOND job that shared this owner only because both
    // are triggered by session activity (POD-1606). Assigned here rather than at the
    // declaration so it is an injected collaborator, not owned state.
    this.assistant = new IssueAssistantDigestModule(store)
    // Capability methods are also handed to lifecycle ports as callbacks. Keep
    // the module as the receiver so its per-instance timers and git-attribution
    // maps can never fall through to undefined or leak into module-global state.
    this.worktreeGc = new IssueWorktreeGcModule(
      store,
      async (id, principal, opts) => await this.freeWorktreeKeepBranch(id, principal, opts),
    )
    // A closed issue's free is a machine command (POD-7674): its result is applied here, in
    // the transaction that ended it, in the process where it ended.

    this.rehome = this.rehome.bind(this)
    this.start = this.start.bind(this)
    this.createAndMaybeStart = this.createAndMaybeStart.bind(this)
    this.freeWorktreeKeepBranch = this.freeWorktreeKeepBranch.bind(this)
    this.releaseWorktreeIfIdle = this.releaseWorktreeIfIdle.bind(this)
    this.tryWorktreeGcObserved = this.tryWorktreeGcObserved.bind(this)
    this.listReclaimableWorktrees = this.listReclaimableWorktrees.bind(this)
    this.resumeWorktreePlan = this.resumeWorktreePlan.bind(this)
    this.cleanup = this.cleanup.bind(this)
    this.addSession = this.addSession.bind(this)
    this.addShell = this.addShell.bind(this)
    this.linearSearch = this.linearSearch.bind(this)
    this.onSessionAttention = this.onSessionAttention.bind(this)
    this.onSessionActivity = this.onSessionActivity.bind(this)
    this.onSessionTurnEnd = this.onSessionTurnEnd.bind(this)
    this.onSessionRemovedOrArchived = this.onSessionRemovedOrArchived.bind(this)
    this.refreshGitState = this.refreshGitState.bind(this)
    this.refreshAssistant = this.refreshAssistant.bind(this)
  }
  /**
   * Move an issue's home to another machine after its session was handed off
   * (, POD-824). The target worktree is where the work now lives,
   * and this trio is what the user sees: the file-browser root, the sidebar's
   * selected worktree, and the cwd a NEW agent on this issue spawns into.
   *
   * All three move together or none do. `repoPath` is deliberately absent from
   * `IssuePatch` — it is not a free-form field — but it IS machine-specific, so
   * leaving it on the source while `machineId` points at the target yields an
   * issue that cannot start: `requireMachineForRepo` rejects a path that machine
   * has never registered, and `worktreePathFor` would site the next worktree
   * under the source's path. Hence one guarded transition rather than a patch.
   *
   * Identity is unaffected: the nice-id prefix and repo scoping both resolve
   * through `repoId` (`prefixForPath` → `resolveRepoIdForPath` → `prefixForRepoId`),
   * which is origin-derived and identical on both machines — so POD-779 stays
   * POD-779. Refuses a target repo whose identity differs, which would silently
   * renumber the issue into another repo.
   */
  async rehome(
    writer: IssueWriter,
    id: string,
    to: IssueRehomeTarget,
  ): Promise<IssueProjection | null> {
    const row = await this.store.row(await this.store.resolveRef(id))
    if (!row) return null
    if (!(await this.isSameRepoIdentity(row, to.repoPath))) return null
    // The repo move rides update()'s own draft [POD-3259]. It used to be
    // assigned onto the map's row here, which left the new repoPath standing on
    // the shared object whether or not the update below committed.
    return await this.crud().update(
      writer,
      id,
      {
        machineId: asMachineId(to.machineId),
        worktreePath: to.worktreePath,
      },
      { repoPath: to.repoPath },
    )
  }

  /**
   * Is `toRepoPath` the SAME repository this issue already belongs to (POD-1461)?
   *
   * Identity is origin-derived via repoId, so it survives two machines having two
   * layouts — /home/mgw/src/podium here, /home/till/src/podium there. Extracted from
   * {@link rehome} so the machine-pinned START applies the same rule rather than a
   * second copy: a target repo with a different identity would silently renumber the
   * issue into another repo, and that must be refused on BOTH paths that move an issue
   * between machines, not just the one that happened to be written first.
   */
  private async isSameRepoIdentity(row: IssueRow, toRepoPath: string): Promise<boolean> {
    const repos = this.store.d.store.repos
    const from = row.repoId ?? (await repos.resolveIssueRepoId(row.repoPath, row.machineId))
    const target = await repos.resolveRepoIdForPath(toRepoPath)
    return Boolean(target) && (!from || from === target)
  }

  private worktreePathFor(repoPath: string, branch: string): string {
    // branch is `issue/<seq>-<slug>`; flatten to a directory name under <repo>/.worktrees
    const dir = branch.replace(/\//g, '-')
    return joinMachinePath(repoPath, '.worktrees', dir)
  }

  /**
   * THE PROFILE AN ISSUE WITHOUT ONE INHERITS (POD-6119; flight deck D3/D4 and
   * the provisional proposal default "its own, else its parent's, else the
   * mission's"): the nearest ancestor that names a profile, ending at the
   * mission, which is the root of the parent chain.
   *
   * An issue placed as its OWN issue is top level, so it has no parent chain;
   * it falls back to the mission it was discovered from — the root above its
   * `discovered-from` origin — and not to the origin task itself, because own
   * placement says exactly that the work is not part of that task.
   *
   * Nothing here is written to the issue: the session records the profile it
   * ran, and a later start reads the chain as it is then.
   */
  private async inheritedAgentProfileId(
    row: Pick<IssueRow, 'id' | 'parentId'>,
  ): Promise<string | null> {
    const seen = new Set<string>([row.id])
    // One row per level, from the database (POD-6194); the depth bounds it.
    const chain = async (fromId: string): Promise<IssueRow[]> => {
      const found: IssueRow[] = []
      for (
        let at = await this.store.row(fromId);
        at && !seen.has(at.id);
        at = at.parentId ? await this.store.row(at.parentId) : undefined
      ) {
        seen.add(at.id)
        if (!at.deletedAt) found.push(at)
      }
      return found
    }
    if (row.parentId) {
      return (
        (await chain(row.parentId)).find((ancestor) => ancestor.agentProfileId)?.agentProfileId ??
        null
      )
    }
    const originId = (await this.store.deps.store.issues.listIssueDeps(row.id)).find(
      (dep) => dep.type === 'discovered-from',
    )?.toId
    return (originId ? (await chain(originId)).at(-1)?.agentProfileId : null) ?? null
  }

  /**
   * WHAT AN ISSUE SESSION LAUNCHES WITH (POD-6107): the issue's agent profile
   * with the issue's own fields on top, first usable candidate picked — through
   * the one resolver every spawn path shares. Without a profile of its own the
   * issue inherits one ({@link inheritedAgentProfileId}); with none anywhere it
   * is exactly the issue's own fields, as before. Every non-`auto` field is a
   * pick and rides on top of the profile, own or inherited: create stores `auto`
   * for anything not chosen (POD-6133), so a stored harness is never a frozen
   * Settings default. `auto` for the harness becomes the Settings default here,
   * because the vetting below needs a concrete harness.
   */
  private async issueLaunch(
    row: Pick<
      IssueRow,
      'id' | 'parentId' | 'machineId' | 'repoPath' | 'ownerUserId' | 'createdByOnBehalfOf'
    > & {
      agentProfileId?: string | null
    },
    fields: { agent: string; model: string; effort: string },
    cwd: string,
    /** The person the spawn runs for: an unset agent takes THEIR default
     *  harness, never the first admin's (POD-6285). */
    forUser: UserId | undefined,
  ): Promise<{
    agent: string
    issueProfile: { agentKind: string; model: string; effort: string }
    machineId: MachineId | null
    agentProfileId?: string
  }> {
    const profiles = this.store.d.agentProfiles
    let profileId = row.agentProfileId ?? null
    if (!profileId && profiles) profileId = await this.inheritedAgentProfileId(row)
    const launch =
      profileId && profiles
        ? await profiles.launch({
            profileId,
            fields: { ...fields, machineId: row.machineId ?? null },
            cwd,
          })
        : null
    let agent = launch?.agentKind ?? fields.agent
    if (!isAgentFieldSet(agent)) {
      agent = resolveSpawnDefaults(await this.store.settingsFor(row, forUser), {
        agentKind: 'auto',
      }).agentKind
    }
    return {
      agent,
      issueProfile: {
        agentKind: agent,
        model: launch?.model ?? fields.model,
        effort: launch?.effort ?? fields.effort,
      },
      machineId: row.machineId ?? launch?.machineId ?? null,
      ...(launch?.profile ? { agentProfileId: launch.profile.id } : {}),
    }
  }

  /**
   * WHAT A START WOULD RUN NOW (POD-9316), by the start's own steps ({@link startOnce}): the
   * profile and the settings of `forUser`, the machine, and the model and effort its catalog
   * takes. Reads only, for a task that is filed or not yet (`id` empty). `fields` are explicit
   * picks: one the catalog does not know throws, as the start would. `machineId` is null when no
   * machine is online to choose.
   */
  async plannedLaunch(
    task: Parameters<IssueGitWorkflowModule['issueLaunch']>[0],
    fields: { agent: string; model: string; effort: string },
    forUser: UserId,
  ): Promise<{
    agent: string
    model: string
    effort: string
    machineId: MachineId | null
    agentProfileId?: string
  }> {
    const launch = await this.issueLaunch(task, fields, task.repoPath, forUser)
    const machineId =
      launch.machineId ?? (await this.store.d.resolveMachine(undefined, task.repoPath)) ?? null
    const { model, effort } = resolveLaunchSelection({
      agentKind: launch.agent,
      explicit: { model: fields.model, effort: fields.effort },
      issueProfile: launch.issueProfile,
      settings: await this.store.settingsFor(task, forUser),
      catalog:
        machineId === null ? null : await this.store.d.store.settings.getModelCatalog(machineId),
    })
    return {
      agent: launch.agent,
      model,
      effort,
      machineId,
      ...(launch.agentProfileId ? { agentProfileId: launch.agentProfileId } : {}),
    }
  }

  /**
   * START AN ISSUE (POD-8068): rows only, in one transaction ({@link startOnce}). Two starts of
   * one issue, in one process or two, are decided by the row: the second re-reads the issue in
   * its transaction and answers the started no-op.
   */
  async start(id: string, agentKind?: string, opts?: IssueStartOptions): Promise<IssueStartResult> {
    return await this.startOnce(await this.store.resolveRef(id), agentKind, opts)
  }

  /**
   * Starting a started issue (a worktree and any session, live or not) is a
   * deliberate no-op: its projection. A start whose session's launch record still waits for
   * its machine (POD-8400) has no session row yet; its planned worktree is pending until the
   * run reports or the launch's failure puts the issue back, so the pending mark counts as
   * started. But a caller who passed an explicit
   * --model/--effort asked for something this no-op will not do, and accepting
   * it in silence is the same failure one level up: the operator sees `started
   * #n` and believes the choice landed. Refuse, and name what does work.
   * Undefined when the start has work to do. Reads only.
   */
  private async startedNoOp(
    row: IssueRow,
    opts?: IssueStartOptions,
  ): Promise<IssueStartResult | undefined> {
    if (!row.worktreePath) return undefined
    if (!row.worktreePendingSince) {
      const own = await this.ownSessions(row)
      if ((await this.store.factsFor(row)).every(({ sessionId }) => own.has(sessionId)))
        return undefined
    }
    if (opts?.model || opts?.effort || opts?.agentProfile || opts?.credential) {
      throw new IssueRefusal(
        `#${row.seq} is already started — --model/--effort/--profile/--credential apply only to the session start spawns. ` +
          `Use \`podium issue update --id ${row.seq} --model/--effort\` to change the issue's profile, ` +
          `then \`podium issue add-session ${row.seq}\` to spawn a session that runs it.`,
      )
    }
    return await this.store.projection(row)
  }

  /** The issue's sessions that work on a branch of their own (POD-9345): not in its worktree. */
  private async ownSessions(row: Pick<IssueRow, 'id'>): Promise<ReadonlySet<string>> {
    const own = await this.store.d.store.agentBranches.ofIssue(asIssueId(row.id))
    return new Set(own.map(({ sessionId }) => sessionId))
  }

  /**
   * What a command answers with no machine to act on, when that is its whole
   * answer today (POD-6603): its own refusals and its no-ops, before any
   * machine is asked. The old command answers this when no daemon can run its
   * effect record now, rather than a machine refusal. Undefined when the
   * command has work for a machine. Reads only: nothing is written.
   */
  async answerWithoutMachine(command: 'cleanup', id: string): Promise<unknown> {
    const row = await this.store.rowOrThrow(await this.store.resolveRef(id))
    switch (command) {
      case 'cleanup': {
        const refusal = cleanupRefusal(row)
        if (refusal === undefined) return undefined
        return { ok: false, output: refusal, issue: await this.store.projection(row) }
      }
    }
  }

  /** Cleanup's own refusals, before any machine: (a) only a closed issue is
   *  cleanable; (b) nothing recorded is nothing to do. */
  private async startOnce(
    id: string,
    agentKind?: string,
    opts?: IssueStartOptions,
  ): Promise<IssueStartResult> {
    // `let`, because this draft does NOT survive the worktree phase below — see the
    // re-draft after it (POD-3373).
    const row = await this.store.draftOrThrow(id)
    /**
     * A WORKTREE AND NO SESSION AT ALL is a start that cut the worktree and then
     * failed to spawn (POD-6119). Reporting that as "already started" told a retry
     * it had succeeded while nothing ran, so the retry finishes the start instead:
     * the worktree phase is skipped and the spawn below runs. Any session on the
     * issue, live or not, keeps the deliberate no-op.
     */
    const started = await this.startedNoOp(row, opts)
    if (started !== undefined) return started
    // A --profile named here persists like --model, and (as in update) hands the
    // profile the agent pick: stored fields not named in this call become `auto`.
    // Resolved before any mutation, so an unknown name changes nothing.
    const explicitProfileId = opts?.agentProfile
      ? await this.crud().agentProfileIdFor(opts.agentProfile)
      : undefined
    const profileChanged =
      explicitProfileId !== undefined && explicitProfileId !== (row.agentProfileId ?? null)
    // The person this start runs for, whose preferences fill every default.
    const starter = sessionOwnerFor(row, opts).ownerUserId
    // Switching harness at start discards the stored model/effort: they were chosen
    // for the OLD harness and its slugs mean nothing on the new one.
    const switching = Boolean(
      agentKind && (await this.crud().switchesHarness(row, agentKind, starter)),
    )
    const agent = agentKind ?? (profileChanged ? 'auto' : row.defaultAgent)
    const stored = {
      agent,
      model: switching || profileChanged ? 'auto' : row.defaultModel,
      effort: switching || profileChanged ? 'auto' : row.defaultEffort,
    }
    // The credential it named, for that person, before any worktree or spawn:
    // an unknown or ambiguous reference changes nothing (credential management §9).
    const credentialId = await this.launchCredential(opts?.credential, starter)
    const launch = await this.issueLaunch(
      { ...row, agentProfileId: explicitProfileId ?? row.agentProfileId ?? null },
      { agent, model: stored.model, effort: stored.effort },
      row.repoPath,
      starter,
    )
    // Where the worktree is cut: the task's sandbox (POD-9344), the issue's pin, else its
    // profile's machine, else the machine an unpinned start picks.
    let sandbox = await this.sandboxFor(row, starter, launch.agent)
    const picked =
      sandbox !== undefined || launch.machineId
        ? undefined
        : await this.store.d.resolveMachine(undefined, row.worktreePath ?? row.repoPath)
    if (sandbox === undefined && !launch.machineId && picked === undefined) {
      // No machine of the person's can run it: the cloud, where the workspace has it (design 3.2).
      sandbox = await this.sandboxFor(row, starter, launch.agent, true)
    }
    const homeMachineId = sandbox?.machineId ?? launch.machineId ?? undefined
    const startMachineId = homeMachineId ?? picked
    // Refuse an unavailable EXPLICIT model/effort BEFORE mutating any start state
    // (worktree, branch, stage, and the issue's own profile). A
    // refused `--model` must not be left on the issue for the next start to inherit.
    // An inherited value the catalog does not know falls back to `auto` instead —
    // a stale default never blocks a start (POD-3911).
    // Validate against the exact machine used below. Without one, the empty
    // catalog lets placement report its own refusal, even with stale defaults.
    const vetted = resolveLaunchSelection({
      agentKind: launch.agent,
      explicit: { model: opts?.model ?? 'auto', effort: opts?.effort ?? 'auto' },
      issueProfile: launch.issueProfile,
      settings: await this.store.settingsFor(row, starter),
      catalog:
        startMachineId === undefined
          ? null
          : await this.store.d.store.settings.getModelCatalog(startMachineId),
      force: opts?.forceUnknownModel,
    })
    const selection = vetted
    // Accepted explicit picks persist onto the issue. Inherited Settings remain
    // launch-only, so later sessions use the Settings current at their own start.
    //
    // Held as VALUES rather than assigned to `row` here, because the worktree phase
    // below awaits and the draft in hand does not outlive it.
    const profile = {
      defaultAgent: agent,
      // A stored value that was dropped is cleared from the profile too, so the
      // issue shows what it actually runs and the next spawn does not re-check it.
      defaultModel: opts?.model ?? (vetted.dropped.includes('model') ? 'auto' : stored.model),
      defaultEffort: opts?.effort ?? (vetted.dropped.includes('effort') ? 'auto' : stored.effort),
      ...(explicitProfileId ? { agentProfileId: explicitProfileId } : {}),
    }

    // THE PLANNED WORKTREE (POD-8068), from rows only: the server never touches git for a
    // start. The daemon makes or adopts the folder as the first step of the run (a first
    // start's `session.run`, or a `worktree.ensure` when the issue has sessions already), and
    // the run's end writes the issue from what this start wrote. The machine need not be
    // online: the run waits for it.
    if (startMachineId === undefined) {
      throw new IssueRefusal(`no machine for this worktree: ${row.worktreePath ?? row.repoPath}`)
    }
    // A worktree recorded on another machine stays there; the sandbox gets the branch.
    const from =
      sandbox !== undefined && row.machineId !== sandbox.machineId
        ? { ...row, worktreePath: null }
        : row
    const planned = await this.planStartWorktree(from, homeMachineId, startMachineId)
    const { transfer, clone } =
      sandbox === undefined
        ? {
            transfer: await this.planStartTransfer(row, planned, homeMachineId !== undefined),
            clone: undefined,
          }
        : await this.planSandboxCode(from, planned, starter)
    // THE START IN ONE TRANSACTION: the issue's columns, its planned worktree, and the session
    // row with its run (or the `worktree.ensure`). A failure writes none of them.
    return await this.store.d.store.transact(async (): Promise<IssueStartResult> => {
      // RE-READ IN THE TRANSACTION (B9): of two starts of one issue, the second finds the first's
      // planned worktree and session and answers the started no-op. No per-process single
      // flight: the row is the arbiter.
      const at = await this.store.draftOrThrow(id)
      const again = await this.startedNoOp(at, opts)
      if (again !== undefined) return again
      await sandbox?.create()
      await cancelIssueWorktreeFrees(this.store.d.store, at.id)
      const before = issueWorktreeColumnsOf(at)
      Object.assign(at, profile)
      at.branch = planned.branch
      at.machineId = planned.machineId
      at.repoPath = planned.repoPath
      at.worktreePath = planned.path
      at.worktreePendingSince = this.store.now()
      // Starting a CLOSED issue is an explicit reopen (#24): clear the closed
      // markers so the issue doesn't get a live worktree while staying
      // derived-closed (invisible to ready/open). Emitted as issue.reopened so
      // the closed-predicate flip is observable like every other reopen path.
      const wasClosed = this.store.isClosed(at)
      if (wasClosed) {
        at.closedReason = null
        at.closedAt = null
        at.supersededBy = null
        at.duplicateOf = null
        // …including the tuck-away dismissal (POD-333), same as update()'s reopen:
        // work picked back up must not carry a stale fold into its next close.
        // EVERY member's fold (POD-6291): the start is about the task, so another
        // member's tuck must not survive it either.
        await this.store.clearIssueMarkerForAll(this.store.serverWriter, at.id, 'tuckedAt')
      }
      const stageBefore = before.stage
      at.stage = 'in_progress'
      // A start no longer stamps `agent:<kind>` into `assignee` (POD-6287): the
      // assignee is the task's accountable human, and an agent starting work
      // never changes who that is.
      const wire = await this.store.persistRow(this.store.serverWriter, at)
      const issueWorktree: IssueWorktreeWrite = {
        issueId: at.id,
        before,
        wrote: issueWorktreeColumnsOf(at),
      }
      if (wasClosed) {
        await this.store.emitEvent('issue.reopened', at.id, {
          seq: at.seq,
          ...(at.parentId ? { parentId: at.parentId } : {}),
        })
      }
      if (stageBefore !== 'in_progress') {
        await this.store.emitEvent('issue.started', at.id, {
          seq: at.seq,
          branch: at.branch,
          worktreePath: at.worktreePath,
        })
      }
      const own = await this.ownSessions(at)
      const members = await this.store.sessionsFor(at)
      const existing = members.filter(
        (session) =>
          !session.archived && session.status !== 'exited' && !own.has(session.sessionId),
      )
      if (existing.length > 0) {
        // THE ISSUE HAS SESSIONS (B8): none is spawned; one `worktree.ensure` makes the folder,
        // and its end moves each of these sessions into it, only while it is still where it is
        // now. Sessions on another machine stay where they are.
        const onMachine = existing.filter((session) => session.machineId === planned.machineId)
        await this.createEnsure(planned, issueWorktree, onMachine, sessionOwnerFor(at, opts))
        return {
          ...wire,
          machine: existing[0]?.machineId
            ? ((await this.store.d.machineName?.(existing[0].machineId)) ?? existing[0].machineId)
            : 'local',
        }
      }
      // The task's first agent gets the files it was filed with, whenever it starts.
      const { ownerUserId } = sessionOwnerFor(at, opts)
      const attachments =
        members.length === 0 && ownerUserId && launch.agent !== 'shell'
          ? await creationUploads(this.store.d.store, asIssueId(at.id), ownerUserId)
          : []
      // The human summary leads; the technical brief follows verbatim. Files travel with a
      // prompt, so a task that says no more than its title is started with that.
      const initialPrompt =
        [at.description.trim(), at.brief ?? ''].filter(Boolean).join('\n\n') ||
        (attachments.length > 0 ? at.title : '')
      if (sandbox?.warning !== undefined) await this.noteCrowded(at.id, sandbox)
      const spawned = await this.store.d.spawnSession({
        ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
        cwd: planned.path,
        issueId: at.id,
        agentKind: launch.agent,
        model: selection.model,
        effort: selection.effort,
        ...(selection.forced ? { forceUnknownModel: true } : {}),
        ...(initialPrompt ? { initialPrompt } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(launch.agentProfileId ? { agentProfileId: launch.agentProfileId } : {}),
        ...(credentialId !== undefined ? { credentialId } : {}),
        spawnedBy: opts?.spawnedBy ?? spawnedByTag({ kind: 'issue', id: at.id }),
        ...sessionOwnerFor(at, opts),
        machineId: planned.machineId,
        workFolder: planned.plan,
        issueWorktree: { ...issueWorktree, issueStart: true },
        ...(transfer ? { transfer } : {}),
        ...(clone ? { clone } : {}),
      })
      return {
        ...wire,
        agentId: spawned.agentId ?? spawned.sessionId,
        harness: spawned.harness ?? launch.agent,
        model:
          spawned.model === undefined
            ? selection.model === 'auto'
              ? null
              : selection.model
            : spawned.model,
        effort:
          spawned.effort === undefined
            ? selection.effort === 'auto'
              ? null
              : selection.effort
            : spawned.effort,
        machine: spawned.machine,
        ...(sandbox?.warning === undefined ? {} : { warning: sandbox.warning }),
      }
    })
  }

  /**
   * THE SANDBOX A START RUNS IN (POD-9344), when the task's place is the cloud: the one it is in,
   * the one it names, or a new one whose rows the start writes. Undefined for a task on a machine:
   * one that was moved there keeps its old wish, and the machine wins. `anyway`: no machine can
   * run the start, so the cloud does, where the workspace has it.
   */
  private async sandboxFor(
    row: IssueRow,
    owner: UserId | undefined,
    agent: string,
    anyway = false,
  ): Promise<PreparedSandbox | undefined> {
    const sandboxes = this.store.d.sandboxes
    if (sandboxes === undefined || owner === undefined) return undefined
    if (anyway) {
      if (!(await sandboxes.available())) return undefined
    } else {
      if (!row.cloudPlace) return undefined
      if (row.machineId && !(await sandboxes.isSandbox(row.machineId))) return undefined
    }
    return await this.placed(row, owner, agent, 'start')
  }

  /** The person reads on the task that its sandbox has more agents than it runs well. */
  async noteCrowded(
    issueId: string,
    sandbox: Pick<PreparedSandbox, 'machineId' | 'warning'>,
  ): Promise<void> {
    if (sandbox.warning === undefined) return
    await this.commentsMail().keepComment(
      this.store.serverWriter,
      issueId,
      `cmt_sandbox-crowded-${issueId}-${sandbox.machineId}`,
      'system:sandbox',
      `${sandbox.warning}.`,
      systemPrincipal(this.store.d.store.workspaceId, 'sandbox'),
    )
  }

  /** The checkout of an agent beside the task, in the words of this command when there is none. */
  private async ownCheckout(
    issue: IssueRow,
    sandboxId: MachineId,
    owner: UserId,
    sessionId: SessionId,
    agent: string,
  ): Promise<OwnCheckout> {
    const connected = (await this.store.d.connectedMachines?.()) ?? new Set<MachineId>()
    try {
      return await planOwnCheckout(this.store.d.store, {
        issue,
        sandboxId,
        owner,
        sessionId,
        agent,
        connected,
      })
    } catch (error) {
      if (error instanceof SandboxPlacementRefused) throw new IssueRefusal(error.message)
      throw error
    }
  }

  /** The one resolver's answer for a session on this task, or its refusal as this command's. */
  private async placed(
    row: IssueRow,
    owner: UserId,
    agent: string | undefined,
    by: 'start' | 'agent',
  ): Promise<PreparedSandbox> {
    const sandboxes = this.store.d.sandboxes
    if (sandboxes === undefined) throw new IssueRefusal('there are no sandboxes on this server')
    const repo = await codeSourceOf(this.store.d.store, row)
    const prefix = await this.store.d.store.repos.prefixForPath(row.repoPath)
    try {
      return await sandboxes.place({
        by,
        owner,
        place: {},
        task: {
          id: asIssueId(row.id),
          ref: prefix ? formatIssueRef(prefix, row.seq) : `#${row.seq}`,
          machineId: row.machineId ?? null,
          place: row.cloudPlace ?? null,
          started: row.worktreePath !== null || row.branch !== null,
        },
        ...(agent === undefined ? {} : { agent }),
        repo: repo ?? { originUrl: null, repoId: null },
      })
    } catch (error) {
      if (error instanceof SandboxPlacementRefused) throw new IssueRefusal(error.message)
      throw error
    }
  }

  /**
   * HOW A SANDBOX GETS THE START'S COMMITS (POD-9344), from rows only. The person's own machine
   * that has the checkout sends the branch while it is connected, unpushed commits included, as to
   * any other machine (POD-8071). Otherwise nobody has to be there: the repository is cloned from
   * its origin, and the branch starts from the origin's copy. A worktree already in the sandbox
   * needs neither.
   */
  private async planSandboxCode(
    row: IssueRow,
    planned: {
      readonly machineId: MachineId
      readonly repoPath: string
      readonly branch: string
      readonly plan: IssueWorkFolderPlan
    },
    owner: UserId | undefined,
  ): Promise<{ transfer?: StartTransfer; clone?: StartClone }> {
    if (row.worktreePath && row.branch) return {}
    const { store } = this.store.d
    const source = await codeSourceOf(this.store.d.store, row)
    if (source === undefined) throw new IssueRefusal(NO_ORIGIN_TEXT)
    const target = (await store.repos.listRepos(planned.machineId)).find(
      (repo) => source.repoId !== null && repo.repoId === source.repoId,
    )
    if (target === undefined) {
      const refusal = cloneRefusalOf(source)
      if (refusal !== undefined) throw new IssueRefusal(refusal.message)
    }
    const wanted = row.branch ?? row.parentBranch
    const connected = (await this.store.d.connectedMachines?.()) ?? new Set<MachineId>()
    const holder = (await store.repos.listRepos()).find(
      (repo) =>
        machinePathsEqual(repo.path, row.repoPath) &&
        repo.machineId !== planned.machineId &&
        connected.has(repo.machineId),
    )
    if (
      wanted &&
      holder !== undefined &&
      owner !== undefined &&
      (await store.machines.custodian(holder.machineId)) === owner
    ) {
      return {
        transfer: this.transferFrom(
          { ...source, machineId: holder.machineId, path: holder.path },
          row,
          planned.branch,
          target?.path,
        ),
      }
    }
    // The sandbox might already have a different branch checked out. Name the origin's copy.
    if (wanted) planned.plan.create = { startPoint: `refs/remotes/origin/${wanted}` }
    return target === undefined ? { clone: { sourceRepo: source, cwdSuffix: [] } } : {}
  }

  /** The transfer of a start's branch out of `sourceRepo`. */
  private transferFrom(
    sourceRepo: SourceRepo,
    row: IssueRow,
    branch: string,
    targetRepoPath: string | undefined,
  ): StartTransfer {
    return {
      sourceRepo,
      commit: `refs/heads/${row.branch ?? row.parentBranch}`,
      candidates: [
        ...(row.parentBranch ? [`refs/heads/${row.parentBranch}`] : []),
        `refs/heads/${branch}`,
      ],
      ...(targetRepoPath ? { targetRepoPath } : {}),
      startByMs: BRANCH_START_BY_MS,
    }
  }

  /**
   * THE WORKTREE A START PLANS (POD-8068), from rows only. A recorded worktree is adopted where
   * it is (its branch must exist). A preserved branch with no worktree (freed or archived) gets
   * the canonical path for that branch on the start's machine, and the branch must exist there:
   * a missing one fails the run `missing-branch` ("<branch> is not on <machine>"; bringing it
   * over is POD-8071's). A fresh start names its branch and makes it from the parent branch on
   * the start's machine, in that machine's checkout of the repository (resolved by identity,
   * POD-1571); a parent branch missing there fails the run `missing-parent-branch`, and a
   * repository missing there `missing-repository` (cloning it is POD-8115's).
   */
  private async planStartWorktree(
    row: IssueRow,
    homeMachineId: MachineId | undefined,
    startMachineId: MachineId,
  ): Promise<{
    readonly path: string
    readonly branch: string
    readonly machineId: MachineId
    readonly repoPath: string
    readonly plan: IssueWorkFolderPlan
  }> {
    if (row.worktreePath && row.branch) {
      const machineId = await this.store.resolveWorktreeMachine(startMachineId, row.worktreePath)
      const repoPath = row.repoPath
      return {
        path: row.worktreePath,
        branch: row.branch,
        machineId,
        repoPath,
        plan: { issueId: row.id, repoPath, path: row.worktreePath, branch: row.branch },
      }
    }
    const machineId = homeMachineId ?? startMachineId
    // Only a pinned start can land in another machine's checkout (POD-1424): an unpinned one
    // runs where the repository was reported.
    const repoPath = homeMachineId
      ? await this.repoPathOnMachine(row.repoPath, homeMachineId)
      : row.repoPath
    // Refuse a foreign repository BEFORE writing anything (POD-1461): a target whose repoId
    // differs would renumber this issue into another repo.
    if (repoPath !== row.repoPath && !(await this.isSameRepoIdentity(row, repoPath))) {
      throw new IssueRefusal(
        `refusing to start on ${repoPath}: it is not the same repository as ${row.repoPath}`,
      )
    }
    if (row.branch) {
      const path = this.worktreePathFor(repoPath, row.branch)
      return {
        path,
        branch: row.branch,
        machineId,
        repoPath,
        plan: { issueId: row.id, repoPath, path, branch: row.branch },
      }
    }
    const branch = this.store.slug(row.seq, row.title)
    const path = this.worktreePathFor(repoPath, branch)
    return {
      path,
      branch,
      machineId,
      repoPath,
      plan: {
        issueId: row.id,
        repoPath,
        path,
        branch,
        create: row.parentBranch ? { startPoint: `refs/heads/${row.parentBranch}` } : {},
      },
    }
  }

  /**
   * THE BRANCH A START NEEDS FROM ANOTHER MACHINE (POD-8071), from rows only, or `undefined` when
   * the start's machine is the branch's home (no transfer at all: the run is created at once). A
   * preserved branch comes from the machine the issue was last on; a new branch's parent branch
   * comes from the machine of the issue's repository. Integration branches reach no shared remote,
   * so the commits move machine to machine; the run then makes the folder from the commit id. A
   * recorded worktree is adopted where it is, and a new branch without a parent branch is made
   * from the target's own HEAD: neither needs a transfer.
   */
  private async planStartTransfer(
    row: IssueRow,
    planned: { readonly machineId: MachineId; readonly repoPath: string; readonly branch: string },
    pinned: boolean,
  ): Promise<StartTransfer | undefined> {
    if (row.worktreePath && row.branch) return undefined
    const wanted = row.branch ?? row.parentBranch
    if (!wanted) return undefined
    const repos = await this.store.d.store.repos.listRepos()
    const atPath = repos.filter((repo) => machinePathsEqual(repo.path, row.repoPath))
    // A pinned start brings the branch from the other machine that has the checkout the issue
    // names (a checkout with no origin may have the same path on both); an unpinned start runs
    // where that checkout is, and brings nothing.
    if (!pinned) return undefined
    const source = atPath.find((repo) => repo.machineId !== planned.machineId)
    if (!source) return undefined
    // The target's checkout by path: the identity rule found it, or it has the same path (a
    // checkout with no origin has no identity, and is matched by its path only).
    const target = repos.find(
      (repo) =>
        repo.machineId === planned.machineId && machinePathsEqual(repo.path, planned.repoPath),
    )
    return this.transferFrom(
      {
        machineId: source.machineId,
        path: source.path,
        originUrl: source.originUrl,
        repoId: source.repoId,
        prefix: source.prefix,
      },
      row,
      planned.branch,
      target?.path,
    )
  }

  /**
   * One `worktree.ensure` for a start of an issue that has sessions (B8), in the start's
   * transaction. A refusal (a full backlog, an unknown machine) refuses the start with its
   * reason: nothing of the start is written.
   */
  private async createEnsure(
    planned: { readonly machineId: MachineId; readonly plan: IssueWorkFolderPlan },
    issueWorktree: IssueWorktreeWrite,
    sessions: readonly { readonly sessionId: string; readonly cwd: string }[],
    owner: { readonly ownerUserId?: UserId },
  ): Promise<void> {
    try {
      await createWorktreeEnsure(this.store.d.store, {
        machineId: planned.machineId,
        plan: planned.plan,
        issueWorktree,
        sessions: sessions.map((session) => ({ id: session.sessionId, cwd: session.cwd })),
        ...(owner.ownerUserId ? { onBehalfOf: owner.ownerUserId } : {}),
      })
    } catch (error) {
      if (error instanceof MachineCommandRefusedError) throw new IssueRefusal(error.message)
      throw error
    }
  }

  async createAndMaybeStart(
    writer: IssueWriter,
    input: CreateIssueInput,
    opts?: { spawnedBy?: string },
  ): Promise<IssueProjection> {
    const { uploads, ...fields } = input
    // The task and its files in one write: a file that is gone files no task.
    const created = uploads?.length
      ? await this.store.d.store.transact(async () => {
          const issue = await this.crud().create(writer, fields)
          await beginChatUploadClaims(this.store.d.store, issue.id, uploads)
          return issue
        })
      : await this.crud().create(writer, fields)
    return input.startNow
      ? await this.start(created.id, undefined, {
          ...opts,
          ...(input.startSessionId ? { sessionId: input.startSessionId } : {}),
        })
      : created
  }

  /**
   * RECORD A LANDING THAT HAS HAPPENED, and close the issue: what a successful
   * fast-forward is followed by. The `issue.merge` command's end stamps the issue in its
   * own transaction and schedules the job that calls this (`finish-landing-job.ts`,
   * POD-8067). Idempotent: a row already stamped keeps its stamp, and an issue already
   * done is not closed again.
   */
  async finishLanding(id: string, sha?: string): Promise<IssueProjection> {
    const now = await this.store.rowOrThrow(id)
    if (now.landedAt && now.closedAt) return await this.store.projection(now)
    // Landing stamp [POD-1085]. Record that WE landed this, before anything
    // else can rewrite history under it. `merge-base --is-ancestor` answers
    // "is this sha reachable from main", which a later rebase of main makes
    // false for work that unquestionably landed; this row does not lie later.
    if (!now.landedAt) {
      const row = await this.store.draftOrThrow(id)
      row.landedAt = new Date().toISOString()
      if (sha !== undefined) row.landedSha = sha
      await this.store.persistRow(this.store.serverWriter, row)
    }
    // The merge axis is a fact we just produced [POD-2151], not one to infer:
    // write it before close() frees the worktree, so the close broadcast
    // carries it and no later probe is needed to clear "ready to merge".
    // After the stamp, not before: a probe finishing mid-commit still sees no
    // `landedAt` and would overwrite it. The pre-merge dirt count goes too: a
    // freed worktree has none.
    const cached = await this.store.gitState(id)
    await this.store.setGitState(id, {
      branch: now.branch,
      ...cached,
      updatedAt: this.store.now(),
      shared: false,
      dirtyFiles: 0,
      merged: true,
      ahead: 0,
    })
    // The settled state and close are the whole landing. Leave later probes of
    // a retained worktree to the normal Git watch, outside this worker run.
    return await this.crud().close(this.store.serverWriter, id, 'done')
  }

  /** The issue as committed now, for a git effect's adapter answer (POD-6394). */
  async projectionNow(id: string): Promise<IssueProjection> {
    const row = await this.store.rowOrThrow(id)
    const detail = (await this.store.deps.store.issues.panel.readMany([row.id])).get(row.id)
    return {
      ...(await this.store.projection(row)),
      panel: detail?.panel,
      activityNotes: detail?.state?.text,
      notesUpdatedAt: detail?.state?.updatedAt,
    }
  }

  /**
   * Free an issue's working copy while KEEPING its branch.
   * Used by session/issue stop so a finished agent can release the worktree
   * without discarding reversible work on the branch. Does NOT require the
   * issue to be closed (unlike cleanup). Caller is responsible for the
   * unsaved-work guard (dirty tree without --force) and for ensuring no live
   * sessions still use this worktree.
   *
   * `principal` is who asked for the free (POD-1344) — stamped onto the audit
   * comment. The author is the JOB label, and the job is read off a system
   * principal rather than hardcoded (POD-1294): archive, stop, start and the
   * expiry sweep all funnel here, and every one of them used to sign the
   * comment `system:stop` and open its body with `stop:`. That cost a bug
   * report. An operator pressing "Archive all closed issues" got 25 comments
   * announcing a STOP on issues nobody had stopped, which reads as a sweep
   * reaping live agents — and the `actor` column three fields away already
   * said `system:archive`, so the data was right and only the sentence lied.
   * A caller with a human behind it (CLI stop) has no job to name and keeps
   * `stop`, which is the only path that ever meant it.
   */
  /** Ask the worktree's machine; all checks and the result are durable command state. */
  async freeWorktreeKeepBranch(
    id: string,
    principal: CommandPrincipal,
    opts?: { force?: boolean; job?: string },
  ): Promise<{
    ok: boolean
    output: string
    issue: IssueProjection
    worktreeFreed: boolean | 'asked'
  }> {
    const row = await this.store.rowOrThrow(id)
    const result = await freeWorktreeIfUnused(this.store.d.store, row.id, {
      ...freeOptionsOf(principal, opts?.force),
      ...(opts?.job ? { job: opts.job } : {}),
    })
    return {
      ok: result === 'stored' || result === 'open' || result === 'no-worktree',
      output: result === 'stored' || result === 'open' ? 'worktree removal asked' : result,
      issue: await this.store.projection(await this.store.rowOrThrow(id)),
      worktreeFreed: result === 'stored' || result === 'open' ? 'asked' : false,
    }
  }

  async releaseWorktreeIfIdle(id: string, principal: CommandPrincipal) {
    return await this.worktreeGc.releaseWorktreeIfIdle(id, principal)
  }

  async listReclaimableWorktrees(nowMs: number = Date.now(), machineId?: MachineId) {
    return await this.worktreeGc.listReclaimableWorktrees(nowMs, machineId)
  }

  async tryWorktreeGcObserved(
    observed: WorktreeGcObservation,
    nowMs: number,
    principal: CommandPrincipal,
  ) {
    return await this.worktreeGc.tryObserved(observed, nowMs, principal)
  }

  /**
   * The issue's repository as the PINNED machine has it (POD-1571).
   *
   * Falls back to the issue's own path on absence, deliberately: that is what makes
   * requireMachineForRepo still able to say NO, naming a path the user recognises.
   */
  private async repoPathOnMachine(
    repoPath: string,
    machineId: MachineId | null | undefined,
  ): Promise<string> {
    if (!machineId) return repoPath
    return (await this.store.d.findRepoOnMachine?.(repoPath, machineId)) ?? repoPath
  }

  /**
   * THE WORK FOLDER A RESUME NEEDS, FROM STORED DATA ONLY (POD-7680 part A).
   *
   * A `session.run` command carries this plan; the session's daemon makes the worktree itself
   * (`apps/daemon/src/runtime/session-run-command.ts`) and the server writes the outcome when
   * the result arrives (`run-end.ts`, POD-8068, from the issue's columns the hand-over read). The paths are the ones the server's
   * own repair used: the recorded worktree when the issue is homed on the requested machine and
   * its repository resolves to the same checkout there, else the canonical path for the branch;
   * the fallback is the local branch `resume/<branch>` from the parent branch, then `HEAD`.
   * Nothing is fetched from another machine: a branch missing here takes the fallback at once.
   */
  async resumeWorktreePlan(
    id: string,
    requestedMachineId?: MachineId,
  ): Promise<
    | {
        readonly ok: true
        readonly plan: {
          issueId: IssueId
          repoPath: string
          path: string
          branch: string
          fallback: { branch: string; path: string; startPoints: string[] }
        }
      }
    | { readonly ok: false; readonly reason: string }
  > {
    const at = await this.store.rowOrThrow(id)
    const branch = at.branch
    if (!branch) return { ok: false, reason: 'no branch recorded — cannot recreate worktree' }
    const pinnedMachineId = requestedMachineId ?? at.machineId ?? undefined
    const repoPath = await this.repoPathOnMachine(at.repoPath, pinnedMachineId)
    // Repo sameness is IDENTITY, not string equality (POD-1571 / POD-1898), as in
    // `ensureWorktree`.
    const homeMatches =
      requestedMachineId === undefined ||
      (at.machineId === requestedMachineId &&
        (await this.repoPathOnMachine(at.repoPath, at.machineId)) === repoPath)
    const recorded = homeMatches ? at.worktreePath : null
    const fallbackBranch = branch.startsWith('resume/') ? branch : `resume/${branch}`
    return {
      ok: true,
      plan: {
        issueId: at.id as IssueId,
        repoPath,
        path: recorded ?? this.worktreePathFor(repoPath, branch),
        branch,
        fallback: {
          branch: fallbackBranch,
          path: this.worktreePathFor(repoPath, fallbackBranch),
          startPoints: at.parentBranch ? [`refs/heads/${at.parentBranch}`, 'HEAD'] : ['HEAD'],
        },
      },
    }
  }

  /**
   * Guarded worktree+branch cleanup for a merged, closed issue (issue #71).
   * Every guard refuses with {ok:false, output:<reason>} and NO side effects;
   * the destructive ops themselves are non-forcing (`git worktree remove` /
   * `git branch -d` — never --force / -D), so git itself is the last guard.
   * Never touches the repo ROOT checkout: worktreeRemove/branchDelete run
   * with the root as cwd but only ever name the issue's worktree/branch.
   *
   * `principal` is who asked for cleanup (POD-1344). Author stays
   * `system:cleanup` (job label); actor/onBehalfOf name the caller.
   */
  async cleanup(
    id: string,
    principal: CommandPrincipal,
  ): Promise<{ ok: boolean; output: string; issue: IssueProjection }> {
    const row = await this.store.rowOrThrow(id)
    const answer = await orderWorktreeRemoval(this.store.d.store, row.id, principal)
    return { ...answer, issue: await this.store.projection(await this.store.rowOrThrow(id)) }
  }

  /**
   * THE MACHINE WORK ON THIS TASK RUNS ON (POD-6296, design §5 Q4): a task keeps
   * one worktree on one machine. A started task's is where its worktree is; an
   * unstarted one's is where a start would cut it: its pin, else its profile's
   * machine, else the repository's. Read only, so a refusal costs nothing.
   */
  /**
   * The machine an issue's work names from its rows alone (POD-8161): its pin, its worktree's
   * machine, or its profile's. Undefined when only an implicit placement would choose one,
   * which is the machine process's to make ({@link workMachine}).
   */
  async namedWorkMachine(id: string, forUser?: UserId): Promise<MachineId | undefined> {
    const row = await this.store.rowOrThrow(id)
    if (await this.inAnothersSandbox(row, forUser)) return undefined
    if (row.machineId) return row.machineId
    if (row.worktreePath || row.branch || row.cloudPlace) return undefined
    const launch = await this.issueLaunch(
      row,
      { agent: row.defaultAgent, model: row.defaultModel, effort: row.defaultEffort },
      row.repoPath,
      forUser,
    )
    return launch.machineId ?? undefined
  }

  /** The task runs in a sandbox that is not `user`'s: their agent gets one of its own (POD-9345). */
  private async inAnothersSandbox(row: IssueRow, user: UserId | undefined): Promise<boolean> {
    if (!user || !row.machineId || !(await this.store.d.sandboxes?.isSandbox(row.machineId)))
      return false
    return (await this.store.d.store.machines.custodian(row.machineId)) !== user
  }

  /** Undefined: the task's place is the cloud and it is in no sandbox yet, or in another
   *  member's; the one a start makes is the starter's own. */
  async workMachine(id: string, forUser?: UserId): Promise<MachineId | undefined> {
    const row = await this.store.rowOrThrow(id)
    if (row.cloudPlace && !row.machineId) return undefined
    if (await this.inAnothersSandbox(row, forUser)) return undefined
    if (row.machineId || row.worktreePath || row.branch)
      return await this.store.resolveWorktreeMachine(row.machineId, row.repoPath)
    const launch = await this.issueLaunch(
      row,
      { agent: row.defaultAgent, model: row.defaultModel, effort: row.defaultEffort },
      row.repoPath,
      forUser,
    )
    return await this.store.resolveWorktreeMachine(launch.machineId, row.repoPath)
  }

  /**
   * ADD A SESSION TO A STARTED ISSUE (POD-8068): rows only, in one transaction. The session
   * starts in the issue's worktree, and its run's first step makes or adopts it on the
   * session's machine (`worktreePlan`, B10): a worktree that was freed while the branch
   * survived (stop, archive) is planned again at the branch's path, and the issue records the
   * planned path as pending until the run reports. Nothing waits for a machine, and nothing
   * asks git: a branch missing on that machine fails the run (`missing-branch`).
   */
  async addSession(
    id: string,
    agentKind?: string,
    opts?: AddSessionOptions,
  ): Promise<IssueProjection> {
    const row = await this.store.rowOrThrow(id)
    // The credential it named, before anything is written.
    if (opts?.credential !== undefined && agentKind !== 'shell') {
      const credentialId = await this.launchCredential(
        opts.credential,
        sessionOwnerFor(row, opts).ownerUserId,
      )
      opts = { ...opts, credentialId: credentialId ?? null }
    }
    if (!row.worktreePath && !row.branch) throw new IssueRefusal('issue not started')
    const sandbox =
      agentKind === 'shell' ? undefined : await this.sandboxOfAdded(row, agentKind, opts)
    const beside = sandbox?.own ? sandbox : undefined
    const added = await this.spawnAddedSession(row, agentKind, opts, beside)
    if (sandbox) await this.noteCrowded(row.id, sandbox)
    return added
  }

  /**
   * WHERE AN AGENT ADDED TO A TASK IN A SANDBOX RUNS (POD-9345): there, or in one of its own when
   * the task says so or its sandbox is another member's. Undefined: the task is in no sandbox.
   */
  private async sandboxOfAdded(
    row: IssueRow,
    agentKind: string | undefined,
    opts: AddSessionOptions | undefined,
  ): Promise<PreparedSandbox | undefined> {
    const sandboxes = this.store.d.sandboxes
    const owner = sessionOwnerFor(row, opts).ownerUserId
    if (!sandboxes || !owner || !(await sandboxes.isSandbox(row.machineId))) return undefined
    const named = agentKind ?? row.defaultAgent
    return await this.placed(row, owner, isAgentFieldSet(named) ? named : undefined, 'agent')
  }

  /** The added session's launch, read before its transaction; the rows written in one. */
  private async spawnAddedSession(
    row: IssueRow,
    agentKind?: string,
    opts?: AddSessionOptions,
    beside?: PreparedSandbox,
  ): Promise<IssueProjection> {
    // The person this session runs for, whose preferences fill every default.
    const starter = sessionOwnerFor(row, opts).ownerUserId
    const launchCwd = row.worktreePath ?? row.repoPath
    // A shell is a shell: no profile, no candidates.
    const launch =
      agentKind === 'shell'
        ? null
        : await this.issueLaunch(
            row,
            {
              agent: agentKind ?? row.defaultAgent,
              model: row.defaultModel,
              effort: row.defaultEffort,
            },
            launchCwd,
            starter,
          )
    const kind = agentKind === 'shell' ? 'shell' : (launch?.agent ?? row.defaultAgent)
    const sessionMachineId =
      beside?.machineId ??
      row.machineId ??
      launch?.machineId ??
      (await this.store.d.resolveMachine(undefined, launchCwd))
    if (!sessionMachineId) throw new IssueRefusal('no machine to add a session to this issue on')
    // Everything here is inherited from the issue's profile, so nothing here can
    // refuse the spawn: a value the catalog does not know falls back to `auto`
    // (POD-3911). `--force-unknown-model` keeps an unknown stored model as before.
    // A 'shell' session carries no model (addShell), so this is a no-op there.
    const selection = resolveLaunchSelection({
      agentKind: kind,
      issueProfile: launch?.issueProfile ?? {
        agentKind: row.defaultAgent,
        model: row.defaultModel,
        effort: row.defaultEffort,
      },
      settings: await this.store.settingsFor(row, starter),
      catalog: await this.store.d.store.settings.getModelCatalog(sessionMachineId),
      force: opts?.forceUnknownModel,
    })
    const sessionId = opts?.sessionId ?? asSessionId(randomUUID())
    const checkout =
      beside === undefined || starter === undefined
        ? undefined
        : await this.ownCheckout(row, beside.machineId, starter, sessionId, kind)
    return await this.store.d.store.transact(async (): Promise<IssueProjection> => {
      const at = await this.store.draftOrThrow(row.id)
      if (!at.worktreePath && !at.branch) throw new IssueRefusal('issue not started')
      const pinned = Boolean(at.machineId ?? launch?.machineId)
      await beside?.create()
      const where: Awaited<ReturnType<typeof this.worktreePlan>> =
        checkout === undefined
          ? await this.worktreePlan(at, sessionMachineId, pinned)
          : { cwd: checkout.cwd, row: at, plan: checkout.workFolder }
      await this.store.d.spawnSession({
        sessionId,
        cwd: where.cwd,
        issueId: at.id,
        agentKind: kind,
        model: selection.model,
        effort: selection.effort,
        ...(selection.forced ? { forceUnknownModel: true } : {}),
        ...(opts?.prompt && kind !== 'shell' ? { initialPrompt: opts.prompt } : {}),
        spawnedBy: opts?.spawnedBy ?? spawnedByTag({ kind: 'issue', id: at.id }),
        ...sessionOwnerFor(at, opts),
        machineId: sessionMachineId,
        ...(launch?.agentProfileId ? { agentProfileId: launch.agentProfileId } : {}),
        ...(opts?.credentialId !== undefined && kind !== 'shell'
          ? { credentialId: opts.credentialId }
          : {}),
        ...(where.plan ? { workFolder: where.plan } : {}),
        ...(where.issueWorktree ? { issueWorktree: where.issueWorktree } : {}),
        ...(checkout
          ? {
              ownBranch: checkout.ownBranch,
              ...(checkout.transfer ? { transfer: checkout.transfer } : {}),
              ...(checkout.clone ? { clone: checkout.clone } : {}),
            }
          : {}),
      })
      return await this.store.projection(where.row)
    })
  }

  /**
   * THE WORKTREE A SESSION ADDED TO A STARTED ISSUE RUNS IN (POD-8068, B10), in the caller's
   * transaction, from rows only. An issue with a branch: the plan of {@link planStartWorktree}
   * on the session's machine (the recorded worktree adopted, else the branch's path there), and
   * when that moves the issue's worktree columns they are written now with the pending mark, for
   * the run's end. An issue with a worktree and no branch (a shared checkout): that folder, no
   * plan.
   */
  private async worktreePlan(
    at: IssueRow,
    machineId: MachineId,
    pinned: boolean,
  ): Promise<{
    readonly cwd: string
    readonly row: IssueRow
    readonly plan?: IssueWorkFolderPlan
    readonly issueWorktree?: IssueWorktreeWrite
  }> {
    if (!at.branch) return { cwd: at.worktreePath ?? at.repoPath, row: at }
    const planned = await this.planStartWorktree(at, pinned ? machineId : undefined, machineId)
    const before = issueWorktreeColumnsOf(at)
    const moves =
      at.worktreePath !== planned.path ||
      at.machineId !== planned.machineId ||
      at.repoPath !== planned.repoPath
    if (moves) {
      at.worktreePath = planned.path
      at.machineId = planned.machineId
      at.repoPath = planned.repoPath
      at.worktreePendingSince = this.store.now()
      await this.store.persistRow(this.store.serverWriter, at)
    }
    return {
      cwd: planned.path,
      row: at,
      plan: planned.plan,
      issueWorktree: { issueId: at.id, before, wrote: issueWorktreeColumnsOf(at) },
    }
  }

  /**
   * The credential a launch named, for the person it runs for (credential
   * management §9): `undefined` when it named none. A reference that names
   * nothing that person may use is this command's refusal, with its sentence.
   */
  private async launchCredential(
    ref: string | undefined,
    owner: UserId | undefined,
  ): Promise<CredentialId | null | undefined> {
    if (ref === undefined) return undefined
    if (!owner) throw new IssueRefusal('naming a credential needs the person the session runs for')
    try {
      return await credentialIdForRef(this.store.d.store, { ref, actingUserId: owner })
    } catch (error) {
      if (error instanceof CredentialRefError) throw new IssueRefusal(error.message)
      throw error
    }
  }

  async addShell(
    id: string,
    opts?: { spawnedBy?: string; onBehalfOf?: UserId; sessionId?: SessionId },
  ): Promise<IssueProjection> {
    return await this.addSession(id, 'shell', opts)
  }

  async linearSearch(query: string): Promise<LinearIssue[]> {
    // POD-419: the material is in the server-only keyed store, not the blob.
    const key = await this.store.d.store.secrets.get('integrations.linearApiKey')
    if (!key) return []
    const search = this.store.d.linearSearch ?? searchIssues
    return await search(key, query)
  }

  /** A member session just ENTERED an attention phase — a new message needs the
   *  user. End any "until next message" defer on the issue(s) owning the session
   *  so they resurface exactly when there's something new (the issue mirror of a
   *  session's `snoozedUntil: null` snooze). */
  async onSessionAttention(sessionId: SessionId): Promise<void> {
    const sess = await this.store.d.sessionById(sessionId)
    if (!sess) return
    // The live issues carrying a deferral, in one SQL listing (POD-6194).
    const deferred = await this.store.deps.store.issues.listIssueRowsWhere({
      repo: false,
      live: true,
      deferred: true,
      order: 'path-seq',
    })
    for (const row of deferred) {
      if (row.deferUntil !== DEFER_NEXT_MESSAGE || row.deletedAt) continue
      if (sessionsForIssue(row.worktreePath, [sess], row.id).length > 0)
        await this.crud().defer(this.store.serverWriter, row.id, null)
    }
  }

  /** Debounced LLM activity digest — see {@link IssueAssistantDigestModule} for why
   *  it is not part of this module's git debounce. Delegated so the registry, the
   *  session-wiring port and every caller keep the same method on the same object. */
  onSessionActivity(sessionId: SessionId, modelCall?: ModelCall): void | Promise<void> {
    return this.assistant.onSessionActivity(sessionId, modelCall)
  }

  // ── git-state probes [POD-98] ─────────────────────────────────────────────
  // "Has this task committed, and on which branch?" — probed on the working→idle
  // edge (the only moment commits appear), stored as issueGitState status.
  // File attribution comes from the daemon's hook-ingest
  // touched-path capture. Commit attribution uses that daemon HEAD-delta ledger
  // only for private worktrees; shared checkout counts come from issue markers
  // in history because another session can advance HEAD inside the bracket.
  private gitCommitsBySession = new Map<string, string[]>()
  private gitTouchedBySession = new Map<string, Set<string>>()

  /** Capture daemon-reported git attribution and return the board refresh that
   * must complete before a durable runtime projector may advance. */
  private async captureSessionGitActivity(
    sessionId: SessionId,
    activity: { commits?: string[]; touched?: string[] },
  ): Promise<void | undefined> {
    // An agent with a branch of its own (POD-9345): its commits and files are not the task's.
    if (await this.store.d.store.agentBranches.get(sessionId)) return undefined
    const commits = this.gitCommitsBySession.get(sessionId) ?? []
    for (const sha of activity.commits ?? []) if (!commits.includes(sha)) commits.push(sha)
    this.gitCommitsBySession.set(sessionId, commits)
    const touched = this.gitTouchedBySession.get(sessionId) ?? new Set<string>()
    for (const f of activity.touched ?? []) touched.add(f)
    this.gitTouchedBySession.set(sessionId, touched)
    const resolved = await this.issueForSession(sessionId)
    if (!resolved) return undefined
    if (activity.commits?.length || !(await this.store.gitState(resolved.row.id))) {
      return await this.refreshGitState(resolved.row.id, resolved.sess.cwd)
    }
    return undefined
  }

  /** Durable runtime projection path: completion is the projector cursor fence. */
  async projectSessionGitActivity(
    sessionId: SessionId,
    activity: { commits?: string[]; touched?: string[] },
  ): Promise<void> {
    await this.captureSessionGitActivity(sessionId, activity)
  }

  private async sessionTurnEndRefresh(sessionId: SessionId): Promise<void | undefined> {
    const { store } = this.store.d
    if (await store.agentBranches.get(sessionId)) {
      // It settled (POD-9345): what its branch has is saved and brought to the task.
      const { saveAgentBranch } = await import('../../cloud/agent-branches')
      await saveAgentBranch(store, sessionId)
      return undefined
    }
    const resolved = await this.issueForSession(sessionId)
    if (!resolved) return undefined
    return await this.refreshGitState(resolved.row.id, resolved.sess.cwd)
  }

  /** Legacy working→idle notification; best-effort by its existing contract. */
  async onSessionTurnEnd(sessionId: SessionId): Promise<void> {
    void this.sessionTurnEndRefresh(sessionId).catch(() => {})
  }

  /** Durable runtime turn end: do not advance its oplog cursor before refresh. */
  async projectSessionTurnEnd(sessionId: SessionId): Promise<void> {
    await this.sessionTurnEndRefresh(sessionId)
  }

  /** Recheck only sessions whose ephemeral git attribution this process holds. */
  async refreshSessionActivity(change: LocalRefreshChange): Promise<void> {
    const held = (id: string) =>
      this.gitCommitsBySession.has(id) || this.gitTouchedBySession.has(id)
    const ids =
      'all' in change
        ? [...new Set([...this.gitCommitsBySession.keys(), ...this.gitTouchedBySession.keys()])]
        : change.ids.filter(held)
    if (ids.length === 0) return
    const rows = await this.store.d.store.sessions.getSessions(ids)
    for (const id of ids) {
      const row = rows.get(id)
      if (!row || row.archived || row.deletedAt)
        await this.onSessionRemovedOrArchived(asSessionId(id))
    }
  }

  /** A session was archived or permanently removed. Drop its ephemeral
   * attribution ledger immediately; if its issue remains visible, queue a fresh
   * derived state so commits/files from the departed session do not linger. */
  async onSessionRemovedOrArchived(sessionId: SessionId): Promise<void> {
    const resolved = await this.issueForSession(sessionId)
    const removedCommits = this.gitCommitsBySession.delete(sessionId)
    const removedTouched = this.gitTouchedBySession.delete(sessionId)
    if ((!removedCommits && !removedTouched) || !resolved) return
    // After the commit, for the reason `land` states above [POD-3806].
    const { row, sess } = resolved
    afterCommit(() => {
      void this.refreshGitState(row.id, sess.cwd).catch(() => {})
    }, 'issue-git-state-session-departed')
  }

  /** The issue's human ref (`POD-98`, or `#98` before a prefix exists) — the
   *  commit-message marker logIssueCommits greps for. */
  private async issueRef(row: IssueRow): Promise<string> {
    const prefix = await this.store.d.store.repos.prefixForPath(row.repoPath)
    return prefix ? formatIssueRef(prefix, row.seq) : `#${row.seq}`
  }

  /** The issue a session works: explicit attachment or worktree membership. */
  private async issueForSession(
    sessionId: SessionId,
  ): Promise<{ row: IssueRow; sess: SessionMeta } | null> {
    const sess = await this.store.d.sessionById(sessionId)
    if (!sess) return null
    // Membership is the session's explicit attachment, or, without one, its
    // folder inside the issue's worktree (`isIssueMember`): the attached row, or
    // the indexed folder-owner candidates (POD-6194).
    let row: IssueRow | undefined
    if (sess.issueId) {
      const attached = await this.store.row(sess.issueId)
      row = attached && !attached.deletedAt ? attached : undefined
    } else {
      const owner = (await this.store.deps.store.issues.worktreeOwnerCandidates([sess.cwd])).find(
        (candidate) => sessionsForIssue(candidate.worktreePath, [sess], candidate.id).length > 0,
      )
      row = owner ? await this.store.row(owner.id) : undefined
    }
    return row ? { row, sess } : null
  }

  /**
   * Probe the issue's checkout once and save what it answered (POD-8188). One machine query
   * (`gitState`, POD-8025), asked through this process's link or its holder, so any process
   * runs it; nothing here is kept between calls, and no timer waits. A refresh asked while
   * another runs asks again: each saves its own answer, and the save that comes last stands.
   * A failed probe saves nothing and leaves the last state.
   */
  async refreshGitState(id: string, fallbackCwd?: string): Promise<void> {
    const observation = await this.probeGitStateOnce(id, fallbackCwd)
    if (observation) await this.store.setGitState(id, observation.state, observation.landedAt)
  }

  /** Run one probe; its answer, or nothing when the probe failed or the issue moved on. */
  private async probeGitStateOnce(
    id: string,
    fallbackCwd?: string,
  ): Promise<{ state: IssueGitState; landedAt: string | null } | undefined> {
    const row = await this.store.row(id)
    if (!row || row.deletedAt) return undefined
    // Landed and freed [POD-2151]: the merge action wrote the settled state
    // before it freed the worktree. A session's fallback cwd is that deleted
    // worktree, and probing it as a shared checkout would overwrite the
    // verdict, so keep whatever is cached and probe nothing.
    if (row.worktreePath === null && row.landedAt) return undefined
    // A landing during this probe makes its answer pre-merge [POD-2151].
    const landedAt = row.landedAt ?? null
    const shared = row.worktreePath === null
    const cwd = row.worktreePath ?? fallbackCwd
    if (!cwd) return undefined
    try {
      const attribution = await this.gitAttributionOf(row)
      const landingBranch = await this.store.landingBase(row.repoPath, row.machineId)
      const target: GitProbeTarget = {
        cwd,
        shared,
        parentBranch: row.parentBranch,
        // Authoritative merge-axis ancestry target [POD-576]: where work lands,
        // not only where the branch was cut from.
        landingBranch,
        branch: row.branch,
        machineId: row.machineId ?? undefined,
        ...attribution,
        // Restart-proof task axis: commits whose message carries the issue's
        // marker ([POD-98] tag / Podium-Issue trailer) count even when the
        // in-memory ledger is empty or the commits predate capture.
        refsPattern: issueRefsPattern(await this.issueRef(row)),
        // Landing stamp + the two bounds the marker fallback needs [POD-1085].
        landedAt: row.landedAt ?? null,
        createdAt: row.createdAt,
        finished: this.store.isClosed(row) || row.stage === 'review',
      }
      const machineId = row.machineId ?? undefined
      const state = await this.store.d.gitState(target, machineId, this.store.now())
      // Discard it rather than overwrite the state the merge action settled.
      if (((await this.store.row(id))?.landedAt ?? null) !== landedAt) return undefined
      return { state, landedAt }
    } catch {
      // Probe failure leaves the last completed state intact.
      return undefined
    }
  }

  /** Union the attribution ledgers of an issue's member sessions. Absent (not
   *  empty) when NO member ever registered — that absence is what flips the
   *  probe into disclosed fallback mode. The ledgers are the daemon reports this
   *  process heard: a process that heard none (an api process) reads no members. */
  private async gitAttributionOf(row: IssueRow): Promise<{
    commits?: string[]
    touched?: ReadonlySet<string>
  }> {
    if (this.gitCommitsBySession.size === 0 && this.gitTouchedBySession.size === 0) return {}
    const members = await this.store.sessionsFor(row)
    let seen = false
    const commits: string[] = []
    const touched = new Set<string>()
    for (const m of members) {
      const c = this.gitCommitsBySession.get(m.sessionId)
      const t = this.gitTouchedBySession.get(m.sessionId)
      if (c === undefined && t === undefined) continue
      seen = true
      for (const sha of c ?? []) if (!commits.includes(sha)) commits.push(sha)
      for (const f of t ?? []) touched.add(f)
    }
    return seen ? { commits, touched } : {}
  }

  /** The LLM activity digest — see {@link IssueAssistantDigestModule}. */
  async refreshAssistant(id: string, modelCall?: ModelCall): Promise<IssueProjection> {
    return await this.assistant.refreshAssistant(id, modelCall)
  }

  /**
   * The last background-LLM failure's actionable text — see
   * {@link IssueAssistantDigestModule.backgroundLastError}. Read by the
   * accounts hub so Settings → Agents → Background model / Accounts can say why the
   * server AI is failing instead of looking fine.
   */
  backgroundLastError(): string | undefined {
    return this.assistant.backgroundLastError()
  }
}
