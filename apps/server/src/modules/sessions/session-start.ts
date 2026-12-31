import { createLogger } from '@podium/logger'
import { machinePathBasename } from '@podium/model'
import { TRPCError } from '@trpc/server'
/**
 * STARTING A SESSION (POD-1396, from POD-1385's god-object audit).
 *
 * Two entry points and one job: turn a request for a session into its row and
 * the machine command that starts it. ROWS ONLY (POD-8068): any server process
 * may run it, an api process included. No session object is kept and nothing is
 * registered, published or emitted here; the machine process builds the resident
 * session from the row when it hands the run over, and client apps learn of the
 * new session through Sync. Every check reads rows: the machine, the harness in
 * its saved inventory, the owner's use of the machine. A machine that is offline
 * is no refusal: the run waits for it.
 *
 *   create()  resolves the REQUEST — harness, model validity, curated name,
 *             issue attachment, owner, machine — then calls spawn().
 *   spawn()   mints the session and writes its row together with its first
 *             start: a `session.run` machine command (POD-7758), which the
 *             daemon runs like a resume, also after the link dropped and for a
 *             machine that is offline now.
 *
 * They are one module rather than two because `create` is `spawn` plus the
 * resolution that precedes it: splitting them puts a call across a boundary and
 * leaves `spawn` — which is not independently meaningful — alone on one side.
 *
 * `spawn` is public because it has a SECOND caller: a resume by conversation
 * reference that finds no row makes a new session for that conversation
 * (`mintResumed`), with an already-resolved request, and must not re-run
 * resolution.
 *
 * ---------------------------------------------------------------------------
 * spawn WRITES THE ROW AND THE COMMAND TOGETHER (POD-7758)
 * ---------------------------------------------------------------------------
 *
 * insert the row, allocate the permanent ref, queue the first prompt and create
 * its run command, in ONE commit (the caller's, when it has a transaction: an
 * issue's start writes the issue in it).
 *
 * The ref and the command ride the same commit as the row,
 * so a session cannot exist durably without its ref, and a new row cannot exist
 * without the command that starts it, nor the command without its row. The
 * command's id is derived from the session id: a second attempt creates no
 * second command. Nothing is sent here: the command module hands the command to
 * the daemon, and the hand-over (`SessionRun.prepare`) fences the observation
 * lease and adds the setup of that moment. The secret and the instructions are
 * the daemon's server call at process start; the credential is only CHOSEN
 * here, by name, so a credential the owner may not use still creates no row.
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS MODULE DOES NOT DECIDE
 * ---------------------------------------------------------------------------
 *
 * WHOSE preferences a spawning read uses: always the session's owner, the
 * person it runs for (POD-6285). There is no "settings viewer" any more.
 *
 * The two owner fallbacks below (`soleMemberFor`) serve only legacy in-process
 * callers that name no owner: on a one-person instance they answer that
 * person, and once a second member exists they refuse.
 */

import { randomUUID } from 'node:crypto'
import type { Attribution, ResumeRef } from '@podium/model'
import {
  AgentKind,
  type AgentSetupFields,
  asMachineId,
  asSessionId,
  type CredentialId,
  type IssueId,
  joinMachinePath,
  type MachineId,
  type RepoId,
  type SessionId,
  type SessionMeta,
  spawnedByParentSessionId,
  terminalRuntimeDriver,
  type UserId,
} from '@podium/model'
import type { SessionBindingSpawnInstruction } from '@podium/protocol'
import {
  FIRST_START_PROMPT_MAX_BYTES,
  type IssueWorkFolderPlan,
  type IssueWorktreeWrite,
  jsonByteLength,
  type RuntimeAttachmentRef,
  type SessionRunCommandBody,
  type SessionRunFirstStart,
} from '@podium/protocol/daemon'
import { resolveRole } from '@podium/runtime'
import type { WriteScope } from '@podium/sync'
import { harnessSupportsEffort, harnessSupportsInitialPrompt } from '../../harness-manifest'
import { type ResolvedLaunchSelection, resolveLaunchSelection } from '../../model-validation'
import { soleMemberFor } from '../../sole-member'
import type { SessionRow, SessionStore } from '../../store'
import { NO_LIFECYCLE } from '../../store/types'
import { ACCESS_REFUSAL_MESSAGES } from '../credentials/access'
import { recordCredentialEvent } from '../credentials/events'
import { openBranchTransfer, type StartTransfer, startRevisionOf } from '../issues/branch-transfer'
import { startTransferId } from '../issues/branch-transfer-ids'
import { readIssue } from '../issues/issue-reader'
import { cancelWorktreeFrees } from '../issues/worktree-free-command'
import { createMachineCommand } from '../machine-commands'
import type { MachineUseResolver } from '../machines/service'
import type { MessageWriter } from '../messages/writer'
import { ensureRepoOnMachine } from '../repos/ensure-on-machine'
import { authorSpawnBinding } from './binding-mint'
import {
  failWaitingStart,
  type PlannedStart,
  plannedStartOf,
  rehomePlan,
  repeatablePlan,
  type StartClone,
} from './clone-start'
import { createdByForBinding } from './command-plane'
import { CredentialRefusal, type SessionLaunchConfig } from './launch-config'
import { NO_LONGER_ALLOWED } from './lifecycle-wish'
import { loginHoldOf, wantHeld } from './login-start'
import { normalizeAgentName } from './naming'
import { runCommandId, SESSION_RUN_KIND, sessionPartition } from './run-command'
import type { SessionWriter } from './session-lifecycle-types'
import { startSessionRow } from './session-record'
import { type RefBirth, SessionRows } from './session-rows'
import { DEFAULT_GEOMETRY } from './session-shared'

/**
 * What the caller of a spawn is told about the session it just created.
 *
 * DECLARED HERE because this module is what produces it — both `create()` and
 * `spawn()` return it, and the resume path gets it back through `spawn()`.
 * POD-302's representation registry records this file as its site; a type whose
 * registered site is a module that merely re-exports it is exactly the rot that
 * audit caught after the extraction.
 *
 * It reports the RESOLVED launch tuple — model/effort/account as the server
 * actually chose them, which the request may have left to defaults — and it
 * carries both `machine` and `machineId`, a duality the aggregate does not have.
 */
const log = createLogger('server:sessions:start')

export interface SessionSpawnResult {
  sessionId: SessionId
  agentId: string
  harness: AgentKind
  model: string | null
  effort: string | null
  machine: string
  machineId: MachineId
  /** The credential the session runs on; `null`: none, the harness's own login. */
  credentialId: CredentialId | null
  /** The task prompt as its spawner's message, when a session spawned this one
   *  and the prompt is queued rather than launched with the process (POD-4778):
   *  the id the spawner checks with `podium mail status`. */
  promptMessageId?: string
}

export interface SessionStartPorts {
  readonly now: () => number
  store: SessionStore
  /** The start's commit (`sessions.lifecycle`, POD-6601): the row, its ref and its command. */
  writer: SessionWriter
  launchConfig: SessionLaunchConfig
  durableLabelFor(sessionId: SessionId): string | Promise<string>
  defaultMachine(): Promise<MachineId>
  machineName(machineId: MachineId): Promise<string>
  resolveMachineForAgent(
    requested: string | undefined,
    cwd: string,
    agentKind: AgentKind,
    use?: MachineUseResolver,
  ): Promise<MachineId>
  /**
   * Where a start with `planTarget` runs on its resolved machine, from rows only (POD-8115,
   * `SessionWorkspace.prepareTarget`): the folder in the machine's checkout, or a provisional one
   * and the repository's clone to make. Absent = the folder as asked (unit fixtures).
   */
  prepareTarget?(input: { cwd: string; machineId: MachineId }): Promise<{
    cwd: string
    clone?: StartClone
  }>
  /** The issue that owns this cwd's worktree on `machineId`, if exactly one does. */
  soleOwnerForCwd(cwd: string, machineId: MachineId): Promise<IssueId | undefined>
  /** Whether `userId` may put work into the issue: every active member may
   *  (tasks are shared, design §2.2). */
  mayJoinIssue(issueId: IssueId, userId: UserId): Promise<boolean>
  /** A new draft task for an agent started outside every task, in the repo
   *  the cwd belongs to on the machine the session runs on; undefined when the
   *  cwd is in no known repo there. Absent = such starts stay task-less. */
  draftForStart?(
    writer: SessionWriter,
    input: {
      cwd: string
      agentKind: AgentKind
      ownerUserId: UserId
      machineId: MachineId
    },
  ): Promise<IssueId | undefined>
  /** Drop a draft with the writer of the start that created it. */
  discardUnlaunchedDraft?(writer: SessionWriter, issueId: IssueId): Promise<void>
  /**
   * Whether the owner may use the machine now, decided as the run command's hand-over decides it
   * (POD-7758). Absent = not checked here (unit fixtures); the hand-over still checks.
   */
  ownerMayUseMachine?(owner: UserId, machineId: MachineId): Promise<boolean>
  /** Record that `userId` started work on the issue (POD-6290): their own start,
   *  or their agent's. Absent = no personal records (unit fixtures). */
  recordIssueParticipation?(
    writer: SessionWriter,
    issueId: IssueId,
    userId: UserId,
    via: 'start' | 'agent',
  ): Promise<void>
  /** The agent-profile launch resolver (POD-6107). Absent = profiles ignored. */
  agentLaunch?(input: { profileId: string; fields: AgentSetupFields; cwd: string }): Promise<{
    profile: { id: string; name: string } | null
    agentKind: string
    model: string
    effort: string
    machineId: MachineId | null
  }>
  sessionOwner(sessionId: SessionId): Promise<{ owner: UserId } | undefined>
  queueInitialPrompt(input: {
    /** The start's own writer: the queued prompt's session write is its. */
    writer: SessionWriter
    sessionId: SessionId
    text: string
    sourceMessageId?: string
    inputOrigin?: 'mail'
    attachments?: readonly RuntimeAttachmentRef[]
  }): Promise<{
    ok: boolean
    queued?: boolean
    reason?: string
  }>
  /** Store the task prompt a session spawned another with as the spawner's
   *  message to it, already handed to it (POD-4778). Answers its id. Absent =
   *  no message ledger: the prompt is queued as plain input. */
  recordSpawnPrompt?(
    writer: MessageWriter,
    input: {
      parentSessionId: SessionId
      sessionId: SessionId
      text: string
      attachments?: readonly RuntimeAttachmentRef[]
    },
  ): Promise<string>
  /** Store the task a person (or a job) started a session with as the owner's
   *  message, attributed to its creator, already handed to it (POD-4846).
   *  Answers its id. Absent = no message ledger. */
  recordOwnerPrompt?(
    writer: MessageWriter,
    input: {
      sessionId: SessionId
      text: string
      attribution: Attribution
      attachments?: readonly RuntimeAttachmentRef[]
    },
  ): Promise<string>
}

export interface SessionStartInput {
  /** Authenticated human owner; every production caller supplies this. */
  ownerUserId?: UserId
  agentKind?: AgentKind
  cwd: string
  title?: string
  name?: string
  machineId?: MachineId
  initialPrompt?: string
  /** Files claimed into the session's issue for the first prompt (POD-2148).
   *  They ride its queued row, so a prompt carrying them is never argv. */
  initialAttachments?: readonly RuntimeAttachmentRef[]
  model?: string
  effort?: string
  /** The credential the launch names; `null`: explicitly none. Absent: the
   *  owner's default for the harness, then none (credential management §9). */
  credentialId?: CredentialId | null
  forceUnknownModel?: boolean
  /** Server-internal issue launch answer, already vetted before workflow mutations. */
  launchSelection?: Pick<ResolvedLaunchSelection, 'model' | 'effort' | 'forced'>
  spawnedBy?: string
  workflowRunId?: string
  workflowStepId?: string
  /**
   * The agent profile to start from (POD-6107). Unless the caller already
   * vetted a `launchSelection`, the profile's first usable candidate decides
   * the harness, model and effort, with `agentKind`/`model`/`effort` applied
   * on top. Recorded on the session either way.
   */
  agentProfileId?: string
  issueId?: IssueId
  sessionId?: SessionId
  workflowRevisionId?: string
  use?: MachineUseResolver
  binding?: Omit<SessionBindingSpawnInstruction, 'transitionId' | 'machineAccess' | 'issueId'>
  loginHarness?: Exclude<AgentKind, 'shell'>
  /** A sign-in pane's home (credential management §6 way 2; Task 9): the
   *  vendor's sign-in runs with the harness's directory variable on it. Only
   *  with `loginHarness`. */
  loginHome?: LoginHome
  /** Explicit driver request from a picker or API caller: a concrete driver
   * id selects that driver; absent is the manifest's headed terminal
   * default. Non-picker producers use requestTerminalDriver to resolve an
   * omitted request from the target machine's inventory instead of the UI flag. */
  requestedDriverId?: string
  /** Non-picker producers request the advertised headed driver after placement. */
  requestTerminalDriver?: boolean
  /** Born a Concertmaster (POD-7720): a Concertmaster's teammate. The row is
   *  written marked, so the session never shows unmarked. */
  concertmaster?: boolean
  /**
   * AN ISSUE'S PLANNED WORKTREE (POD-8068): the daemon makes or adopts it as the first step of
   * the run, and the session starts in it. The issue's start wrote the path with the row.
   */
  workFolder?: IssueWorkFolderPlan
  /** What the issue's start wrote, for the run's end (POD-8068). Only with `workFolder`. */
  issueWorktree?: IssueWorktreeWrite
  /**
   * THE REPOSITORY IS NOT ON THE MACHINE YET (POD-8115, `SessionWorkspace.prepareTarget`): the
   * start writes the session `starting` with the repository's clone in the same transaction, and
   * the clone's end places the session and creates its run. Its first prompt is queued.
   */
  clone?: StartClone
  /**
   * THE ISSUE'S BRANCH IS ON ANOTHER MACHINE (POD-8071): the start writes the session `starting`
   * with the branch transfer's first leg (or the repository's clone) in the same transaction, and
   * the transfer's end creates the planned run. Its first prompt is queued. Only with `issueId`.
   */
  transfer?: StartTransfer
  /** The session works on this branch of its own, beside its issue's (POD-9345). Only with
   *  `issueId` and `workFolder`. */
  ownBranch?: string
  /**
   * The folder names a place on any machine (a person's new session pinned to a machine): once
   * the machine is resolved, the start finds the repository there, or saves its clone
   * (`SessionStartPorts.prepareTarget`, POD-8115). Only with `machineId`.
   */
  planTarget?: true
  /** More writes of the caller in the start's commit (an issue's start writes the issue). */
  withStart?: (scope: WriteScope) => Promise<void>
}

/** The home a sign-in pane runs in: the credential it is for and the daemon's home id. */
export interface LoginHome {
  credentialId: CredentialId
  homeId: string
}

export async function requestedTerminalDriver(
  store: Pick<SessionStore, 'machines'>,
  machineId: MachineId,
  agentKind: AgentKind,
): Promise<string | undefined> {
  const machine = await store.machines.getMachine(machineId)
  // A sandbox being made has reported no drivers. The image runs the headed default of every agent
  // it holds, which is what an unnamed driver means (POD-9344).
  if (machine?.sandbox === true && machine.inventory === undefined) return undefined
  const driver = terminalRuntimeDriver(machine, agentKind)
  if (!driver) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: `machine ${machineId} has no advertised terminal runtime driver for ${agentKind}`,
    })
  }
  return driver.id
}

export class SessionStart {
  /** The rows-only half of a start (POD-8117): {@link SessionSpawn}, with these ports. */
  private readonly spawner: SessionSpawn

  constructor(private readonly ports: SessionStartPorts) {
    this.spawner = new SessionSpawn(ports)
  }

  /** {@link SessionSpawn.spawn} with this start's ports. */
  async spawn(input: SessionSpawnInput): Promise<SessionSpawnResult> {
    return await this.spawner.spawn(input)
  }
  async create(input: SessionStartInput): Promise<SessionSpawnResult> {
    let draftId: IssueId | undefined
    try {
      return await this.start(input, (id) => {
        draftId = id
      })
    } catch (error) {
      if (draftId) await this.discardDraft(this.ports.writer, draftId)
      throw error
    }
  }

  /**
   * The task a new agent session joins when its start names none. Starting in
   * an issue-owned worktree on `machineId` means continuing that issue (spec:
   * issue-as-workspace) when the starting human may write to it; any other
   * agent gets its own draft task in the repo its cwd belongs to on that
   * machine, so every agent has a row in the task list. Shells, and a cwd
   * outside every known repo, stay task-less.
   */
  async startTask(
    writer: SessionWriter,
    input: {
      cwd: string
      agentKind: AgentKind
      ownerUserId: UserId | undefined
      machineId: MachineId
    },
  ): Promise<{ issueId: IssueId; draft: boolean } | undefined> {
    if (!input.ownerUserId) return undefined
    const owner = await this.ports.soleOwnerForCwd(input.cwd, input.machineId)
    if (owner && (await this.ports.mayJoinIssue(owner, input.ownerUserId)))
      return { issueId: owner, draft: false }
    if (input.agentKind === 'shell') return undefined
    const draft = await this.ports.draftForStart?.(writer, {
      ...input,
      ownerUserId: input.ownerUserId,
    })
    return draft ? { issueId: draft, draft: true } : undefined
  }

  /** Drop a draft minted for a start that failed before its session existed. */
  async discardDraft(writer: SessionWriter, issueId: IssueId): Promise<void> {
    await this.ports.discardUnlaunchedDraft?.(writer, issueId)
  }

  private async start(
    asked: SessionStartInput,
    onDraft: (issueId: IssueId) => void,
  ): Promise<SessionSpawnResult> {
    let input = asked
    if (process.env.PODIUM_REHEARSAL === '1')
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Session spawn disabled during upgrade rehearsal',
      })
    // A SESSION BELONGS TO WHOEVER STARTED IT (design §2.3, POD-6283): the
    // binding's on-behalf-of human, else the authenticated starter. The task it
    // sits on does not change that: Bob's agent on Alice's task is Bob's. The
    // final fallback exists only for legacy in-process callers with neither:
    // the sole member, refused once there are two (POD-6285).
    //
    // Resolved FIRST, because every preference this start reads below (default
    // harness, model and effort) is the owner's: Bob's spawn uses Bob's
    // preferences, never the first admin's (POD-6285).
    const bindingOwner =
      input.binding?.principal.kind === 'user'
        ? input.binding.principal.userId
        : input.binding?.principal.kind === 'agent'
          ? (await this.ports.store.sessions.getSession(input.binding.principal.parentBindingId))
              ?.delegation?.onBehalfOf
          : undefined
    const ownerUserId =
      bindingOwner ??
      input.ownerUserId ??
      (await soleMemberFor(this.ports.store.users, 'a session start'))
    if (!(await this.ports.store.users.get(ownerUserId))) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'a session start requires an active member as owner',
      })
    }
    // Read only when a default is needed, as the old per-site reads were.
    let ownerSettingsRead: ReturnType<SessionStore['settings']['getSettingsFor']> | undefined
    const ownerSettings = () =>
      (ownerSettingsRead ??= this.ports.store.settings.getSettingsFor(ownerUserId))
    // THE PROFILE, RESOLVED ONCE (POD-6107): profile candidates with the
    // caller's fields on top, first usable one wins. A caller that already
    // vetted a launchSelection (issue start / add-session) resolved it itself;
    // the profile is then only recorded and its instructions attached.
    let agentProfileId = input.agentProfileId
    let requestedAgentKind: string | undefined = input.agentKind
    let profileMachineId: MachineId | undefined
    let inheritedSelection: { agentKind: string; model: string; effort: string } | undefined
    if (agentProfileId && this.ports.agentLaunch && !input.launchSelection) {
      const launch = await this.ports.agentLaunch({
        profileId: agentProfileId,
        fields: {
          agent: input.agentKind ?? null,
          model: input.model ?? null,
          effort: input.effort ?? null,
          machineId: input.machineId ?? null,
        },
        cwd: input.cwd,
      })
      if (!launch.profile) agentProfileId = undefined
      requestedAgentKind = launch.agentKind
      inheritedSelection = {
        agentKind: launch.agentKind,
        model: launch.model,
        effort: launch.effort,
      }
      // A profile machine places only a session that is not bound to an issue:
      // an issue session runs where the issue's worktree is (its start homed it).
      if (launch.machineId && !input.machineId && !input.issueId)
        profileMachineId = launch.machineId
    }
    // Resolve the agent down to a concrete AgentKind. `agentKind` may be absent,
    // or carry a non-AgentKind sentinel like 'auto'. 'auto' is NOT a valid
    // AgentKind: persisting it produces an invalid synced session row.
    const requested = AgentKind.safeParse(requestedAgentKind)
    const agentKind = requested.success
      ? requested.data
      : resolveRole(await ownerSettings(), 'coding').harness
    // Resolve the target machine before model validation — the catalog is
    // machine-keyed (POD-1123), so we validate against THIS spawn's host.
    if (input.loginHarness && agentKind !== 'shell') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'loginHarness is only valid for shell sessions',
      })
    }
    if (input.loginHome && !input.loginHarness) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'loginHome is only valid for a sign-in pane',
      })
    }
    const machineId = await this.ports.resolveMachineForAgent(
      input.machineId ?? profileMachineId,
      input.cwd,
      agentKind,
      input.use,
    )
    // The folder on the resolved machine, from rows only (POD-8115): what follows reads it.
    if (input.planTarget && input.machineId && this.ports.prepareTarget) {
      const target = await this.ports.prepareTarget({ cwd: input.cwd, machineId })
      input = { ...input, cwd: target.cwd, ...(target.clone ? { clone: target.clone } : {}) }
    }
    let requestedDriverId = input.requestedDriverId
    if (requestedDriverId === undefined && input.requestTerminalDriver && agentKind !== 'shell') {
      requestedDriverId = await requestedTerminalDriver(this.ports.store, machineId, agentKind)
    }
    // Reject an explicit model/effort the live catalog doesn't list BEFORE any
    // spawn side effect.
    const selection =
      input.launchSelection ??
      resolveLaunchSelection({
        agentKind,
        explicit: { model: input.model ?? 'auto', effort: input.effort ?? 'auto' },
        // The profile's values are INHERITED, like an issue's stored picks: one the
        // catalog does not know falls back to `auto` instead of refusing the start.
        ...(inheritedSelection ? { issueProfile: inheritedSelection } : {}),
        settings: await ownerSettings(),
        catalog: await this.ports.store.settings.getModelCatalog(machineId),
        force: input.forceUnknownModel,
      })
    const { forced } = selection
    // Spawner name is validated before any side effect so a bad title never
    // leaves a half-spawned session.
    let curatedName: string | undefined
    if (input.name !== undefined) {
      const norm = normalizeAgentName(input.name)
      if (!norm.ok) throw new TRPCError({ code: 'BAD_REQUEST', message: norm.reason })
      curatedName = norm.name
    }
    const task = input.issueId
      ? undefined
      : await this.startTask(this.ports.writer, {
          cwd: input.cwd,
          agentKind,
          ownerUserId: input.ownerUserId,
          machineId,
          // A sandbox has no checkout to place the task's repository by: the one it was asked for
          // does, and the launch then moves the task to its sandbox (POD-9344).
          ...(input.clone && (await this.ports.store.machines.getMachine(machineId))?.sandbox
            ? { cwd: asked.cwd, machineId: input.clone.sourceRepo.machineId }
            : {}),
        })
    if (task?.draft) onDraft(task.issueId)
    const issueId = input.issueId ?? task?.issueId
    const sessionId = input.sessionId ?? asSessionId(randomUUID())
    // The instructions are prepared when the process starts (the run's start material,
    // POD-7758), from the row and the wish's workflow revision.
    const taskPrompt = input.initialPrompt?.trim() ? input.initialPrompt.trim() : undefined
    const initialAttachments = input.initialAttachments?.length
      ? input.initialAttachments
      : undefined
    // Argv carries text alone: a prompt with files is queued, where its row
    // stages them on the agent's machine at delivery (POD-2148). So is a long
    // one: the argv prompt rides the run command's wish, which is bounded
    // (POD-7758).
    // A start that waits for its repository's clone queues it too: the run it plans is kept on
    // the row until the clone ends, and a person's text is never kept there (POD-8115).
    // So does one that joins a task whose first start still waits for the code (POD-9344).
    const joinsWaitingTask =
      issueId !== undefined &&
      (await this.spawner.waitingIssueStart({ issueId }, machineId)) !== undefined
    const useArgv =
      taskPrompt !== undefined &&
      !initialAttachments &&
      input.clone === undefined &&
      input.transfer === undefined &&
      !joinsWaitingTask &&
      harnessSupportsInitialPrompt(agentKind) &&
      jsonByteLength(taskPrompt) <= FIRST_START_PROMPT_MAX_BYTES &&
      // A start in a cloud sandbox may wait for its login, with its run kept on the row (POD-9336).
      !(await this.ports.store.cloudMachines.get(machineId))
    // THE BINDING PRINCIPAL, RESOLVED ONCE (POD-1516). It was previously built
    // inline at the `binding:` key below; hoisting it is what lets the durable
    // attribution pair and the daemon binding come from THE SAME identity rather
    // than from two constructions of it.
    const binding = input.binding ?? {
      // One ownership answer feeds both the durable row and the daemon binding;
      // this seam never invents a different principal.
      principal: { kind: 'user' as const, userId: ownerUserId },
    }
    // WHO CREATED THIS SESSION, AND FOR WHOM — stamped here, UNCONDITIONALLY, so
    // that an absent pair downstream can only ever mean "recorded before the
    // field existed" (ADR 9 D5 A3; see `SessionMeta.createdBy`). The human half
    // is the DELEGATING human off the principal, which is also the owner.
    const createdBy = createdByForBinding(binding.principal, ownerUserId)
    // A TASK IS A MESSAGE: from the parent session that spawned this one
    // (POD-4778), or else from its owner, attributed to whoever created it
    // (POD-4846). Stored under the session's spawn-prompt id before it is
    // queued, so its outcome settles that message: a parent is told of a
    // failure; a person hears of it through the prompt-failed attention.
    const parentSessionId = spawnedByParentSessionId(input.spawnedBy)
    let promptMessageId: string | undefined
    const queueFirstPrompt = async (): Promise<void> => {
      if (taskPrompt === undefined || useArgv) return
      promptMessageId = parentSessionId
        ? await this.ports.recordSpawnPrompt?.(this.ports.writer, {
            parentSessionId,
            sessionId,
            text: taskPrompt,
            ...(initialAttachments ? { attachments: initialAttachments } : {}),
          })
        : await this.ports.recordOwnerPrompt?.(this.ports.writer, {
            sessionId,
            text: taskPrompt,
            attribution: createdBy,
            ...(initialAttachments ? { attachments: initialAttachments } : {}),
          })
      const queued = await this.ports.queueInitialPrompt({
        writer: this.ports.writer,
        sessionId,
        text: taskPrompt,
        ...(promptMessageId ? { sourceMessageId: promptMessageId } : {}),
        // A parent's task is agent mail; a person's (or a job's) keeps the
        // start path's own origin, as before.
        ...(parentSessionId && promptMessageId ? { inputOrigin: 'mail' as const } : {}),
        ...(initialAttachments ? { attachments: initialAttachments } : {}),
      })
      if (!queued.ok) {
        // In the start's own commit: the row and its command are not written either.
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: queued.reason ?? 'initial prompt could not be queued',
        })
      }
    }
    const spawned = await this.spawn({
      agentKind,
      ownerUserId,
      cwd: input.cwd,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(curatedName ? { name: curatedName, nameSource: 'agent' as const } : {}),
      origin: { kind: 'spawn' },
      machineId,
      bindingMachineAccess: input.use?.(machineId) === 'denied' ? 'denied' : 'allowed',
      ...(useArgv ? { initialPrompt: taskPrompt } : {}),
      ...(input.workflowRevisionId ? { workflowRevisionId: input.workflowRevisionId } : {}),
      launchSelection: selection,
      ...(input.credentialId !== undefined ? { credentialId: input.credentialId } : {}),
      ...(input.loginHarness ? { loginHarness: input.loginHarness } : {}),
      ...(input.loginHome ? { loginHome: input.loginHome } : {}),
      ...(requestedDriverId !== undefined ? { requestedDriverId } : {}),
      ...(input.spawnedBy ? { spawnedBy: input.spawnedBy } : {}),
      ...(input.workflowRunId ? { workflowRunId: input.workflowRunId } : {}),
      ...(input.workflowStepId ? { workflowStepId: input.workflowStepId } : {}),
      ...(agentProfileId ? { agentProfileId } : {}),
      ...(issueId ? { issueId } : {}),
      ...(input.concertmaster ? { concertmaster: true } : {}),
      binding,
      createdBy,
      sessionId,
      ...(input.workFolder ? { workFolder: input.workFolder } : {}),
      ...(input.issueWorktree ? { issueWorktree: input.issueWorktree } : {}),
      ...(input.clone ? { clone: input.clone } : {}),
      ...(input.transfer ? { transfer: input.transfer } : {}),
      ...(input.ownBranch ? { ownBranch: input.ownBranch } : {}),
      withStart: async (scope) => {
        await input.withStart?.(scope)
        await queueFirstPrompt()
        // A person's first prompt is a message of theirs, whichever way it travels (POD-9612).
        if (taskPrompt !== undefined && issueId && createdBy.actor.kind === 'user') {
          await this.ports.store.issues.noteIssueSent(
            scope,
            createdBy.actor.id,
            issueId,
            new Date(this.ports.now()).toISOString(),
          )
        }
      },
    })
    // Forcing an unlisted model is a deliberate override — make it durable and
    // observable across every spawn path.
    if (forced) {
      await this.ports.store.events.appendEvent({
        ts: new Date(this.ports.now()).toISOString(),
        kind: 'agent.model_forced',
        subject: spawned.sessionId,
        payload: {
          sessionId: spawned.sessionId,
          harness: agentKind,
          model: selection.model,
          ...(issueId ? { issueId } : {}),
          ...(input.spawnedBy ? { spawnedBy: input.spawnedBy } : {}),
        },
      })
    }
    return promptMessageId ? { ...spawned, promptMessageId } : spawned
  }
}

/**
 * WHAT A SPAWN NEEDS (POD-8117): rows and the store's own reads only. A start the server opens
 * itself (a sign-in terminal, at the end of its `home.ensure`) builds it from a store and its
 * ledger in any process (`server-spawn.ts`); a person's {@link SessionStart.create} adds the
 * resolution ports of {@link SessionStartPorts}.
 */
export type SessionSpawnPorts = Pick<
  SessionStartPorts,
  | 'now'
  | 'store'
  | 'writer'
  | 'durableLabelFor'
  | 'defaultMachine'
  | 'machineName'
  | 'ownerMayUseMachine'
  | 'recordIssueParticipation'
> & {
  launchConfig: Pick<
    SessionLaunchConfig,
    'modelDefaults' | 'selectCredential' | 'named' | 'requiredDriver'
  >
}

/** What {@link SessionSpawn.spawn} takes. */
export type SessionSpawnInput = Parameters<SessionSpawn['spawn']>[0]

/**
 * THE ROWS-ONLY HALF OF A START (POD-8068, POD-8117): the session row, its ref and its first
 * `session.run`, in the caller's transaction. No registry and no session object: any process
 * over the database runs it.
 */
export class SessionSpawn {
  private readonly rows: SessionRows

  constructor(private readonly ports: SessionSpawnPorts) {
    this.rows = new SessionRows(ports.store)
  }
  /**
   * Where a new row's permanent ref comes from (#474, as `SessionView.prepareRefAllocation`
   * decides it): its issue's letters, else its repository's draft numbers when the repository
   * has a prefix, else none. Read before the commit; allocated in it.
   */
  /**
   * AN ISSUE SESSION STARTED IN THE ISSUE'S WORKTREE ADOPTS IT FIRST (POD-8068). A session spawned
   * into an issue's recorded worktree by any caller (an agent's `podium agent spawn`, a wake that
   * spawns, a person's new session there) gets the issue's work-folder plan without `create`: the
   * daemon adopts the folder, or makes it from the existing branch when it is not there yet (a
   * planned worktree still pending). Rows only; nothing is written on the issue for it, so its end
   * changes nothing there.
   */
  private async adoptedWorkFolder(
    input: { readonly issueId?: IssueId; readonly cwd: string },
    machineId: MachineId,
  ): Promise<IssueWorkFolderPlan | undefined> {
    if (!input.issueId) return undefined
    const issue = await this.ports.store.issues.getIssue(input.issueId)
    if (!issue || issue.deletedAt || !issue.branch || !issue.worktreePath) return undefined
    if (issue.worktreePath !== input.cwd) return undefined
    if (issue.machineId && issue.machineId !== machineId) return undefined
    return {
      issueId: issue.id,
      repoPath: issue.repoPath,
      path: issue.worktreePath,
      branch: issue.branch,
    }
  }

  /** The run that makes the issue's worktree, while its start waits for the repository. */
  async waitingIssueStart(
    row: Pick<SessionRow, 'issueId'>,
    machineId: MachineId,
  ): Promise<string | undefined> {
    if (!row.issueId) return undefined
    for (const other of await this.ports.store.sessions.findSessionsByIssueIds([row.issueId])) {
      if (other.deletedAt || other.machineId !== machineId || !other.startWaitsOn) continue
      const plan = plannedStartOf(other)
      if (plan?.run.wish.issueWorktree?.issueStart === true) return plan.runId
    }
    return undefined
  }

  private async refBirth(row: SessionRow, cloning?: RepoId): Promise<RefBirth | undefined> {
    if (row.issueId && (await readIssue(this.ports.store.issues, row.issueId))) {
      return { issueId: row.issueId }
    }
    // A start that waits for its repository's clone: the repository the clone registers.
    const repoId =
      cloning ?? (await this.ports.store.repos.resolveRepoIdForPath(row.cwd, row.machineId))
    if ((await this.ports.store.repos.prefixForRepoId(repoId)) === null) return undefined
    return { repoId }
  }

  async spawn(input: {
    agentKind: AgentKind
    ownerUserId?: UserId
    cwd: string
    title?: string
    /** Curated name at birth (spawner-prescribed or other); pairs with nameSource. */
    name?: string
    nameSource?: 'user' | 'agent'
    origin: SessionMeta['origin']
    resume?: ResumeRef
    machineId?: MachineId
    /** The first prompt as a program argument: at most {@link FIRST_START_PROMPT_MAX_BYTES}. */
    initialPrompt?: string
    /** The workflow revision whose instructions the session starts with (not on the row). */
    workflowRevisionId?: string
    model?: string
    effort?: string
    launchSelection?: Pick<ResolvedLaunchSelection, 'model' | 'effort' | 'forced'>
    credentialId?: CredentialId | null
    spawnedBy?: string
    workflowRunId?: string
    workflowStepId?: string
    agentProfileId?: string
    issueId?: IssueId
    sessionId?: SessionId
    binding?: Omit<SessionBindingSpawnInstruction, 'transitionId' | 'machineAccess' | 'issueId'>
    bindingMachineAccess?: SessionBindingSpawnInstruction['machineAccess']
    loginHarness?: Exclude<AgentKind, 'shell'>
    loginHome?: LoginHome
    /** The attribution pair, already derived from the binding principal by the
     *  caller. Optional only for the in-process spawn paths that predate it. */
    createdBy?: Attribution
    /** The operator's per-spawn driver choice — see `create()`'s field of the
     *  same name. Carried straight into the run's wish; absent changes nothing. */
    requestedDriverId?: string
    /** Born a Concertmaster (POD-7720): see `create()`'s field of the same name. */
    concertmaster?: boolean
    /** An issue's planned worktree (POD-8068): see `create()`'s field of the same name. */
    workFolder?: IssueWorkFolderPlan
    /** What the issue's start wrote (POD-8068): see `create()`'s field of the same name. */
    issueWorktree?: IssueWorktreeWrite
    /** The repository's clone the start waits for (POD-8115): see `create()`'s field. */
    clone?: StartClone
    /** The branch transfer the start waits for (POD-8071): see `create()`'s field. */
    transfer?: StartTransfer
    /** A branch of its own (POD-9345): see `create()`'s field. */
    ownBranch?: string
    /** More writes of the caller in the start's commit, after the row and its run are written. */
    withStart?: (scope: WriteScope) => Promise<void>
  }): Promise<SessionSpawnResult> {
    if (process.env.PODIUM_REHEARSAL === '1')
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Session spawn disabled during upgrade rehearsal',
      })
    // A server-minted uuid was unique by construction; a client-supplied id is
    // not. Reject a collision rather than insert over a row or re-fire a spawn.
    if (input.sessionId && (await this.ports.store.sessions.getSession(input.sessionId))) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: `refusing to reuse an existing session id: ${input.sessionId}`,
      })
    }
    const sessionId = input.sessionId ?? asSessionId(randomUUID())
    const machineId = input.machineId
      ? asMachineId(input.machineId)
      : await this.ports.defaultMachine()
    const ownerUserId =
      input.ownerUserId ?? (await soleMemberFor(this.ports.store.users, 'a session spawn'))
    if (!(await this.ports.store.users.get(ownerUserId))) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'a session spawn requires an active member as owner',
      })
    }
    // The owner's preferences, never the first admin's (POD-6285); read only
    // when a default is needed, as the old per-site reads were.
    let ownerSettingsRead: ReturnType<SessionStore['settings']['getSettingsFor']> | undefined
    const ownerSettings = () =>
      (ownerSettingsRead ??= this.ports.store.settings.getSettingsFor(ownerUserId))
    const selection =
      input.launchSelection ??
      resolveLaunchSelection({
        agentKind: input.agentKind,
        explicit: { model: input.model ?? 'auto', effort: input.effort ?? 'auto' },
        settings: await ownerSettings(),
        catalog: await this.ports.store.settings.getModelCatalog(machineId),
      })
    const launch = {
      ...(await this.ports.launchConfig.modelDefaults(input.agentKind, ownerUserId)),
      ...(selection.model !== 'auto' && input.agentKind !== 'shell'
        ? { model: selection.model }
        : {}),
      ...(selection.effort !== 'auto' && harnessSupportsEffort(input.agentKind)
        ? { effort: selection.effort }
        : {}),
    }
    // THE OWNER'S OWN CHOICE (credential management §9): what the launch
    // named, then the owner's default for this harness, then none. Resolved
    // before anything is registered or persisted, so a refused launch leaves
    // nothing behind and sends nothing: it never falls back to another login.
    const choice = await this.ports.launchConfig.selectCredential({
      harness: input.agentKind,
      ...(input.credentialId !== undefined ? { named: input.credentialId } : {}),
      owner: ownerUserId,
      machineId,
      ...(input.requestedDriverId !== undefined ? { driverId: input.requestedDriverId } : {}),
    })
    if (!choice.ok) throw new CredentialRefusal(choice.refusal, choice.message)
    // A credential only one driver accepts (the ChatGPT plan: Codex's server
    // driver) picks that driver when the launch named none; it is recorded as
    // the session's request, so a revival keeps it (epic Task 15).
    const requestedDriverId =
      input.requestedDriverId ??
      (await this.ports.launchConfig.requiredDriver(input.agentKind, choice.credentialId))
    // THE CREDENTIAL BY NAME (POD-7758): resolved with every refusal a launch
    // has for the owner and this machine, but its secret is not read here. The
    // daemon asks for it when it starts the process (the run's start material),
    // where a link or a daemon that may not take it refuses the start.
    if (input.initialPrompt && jsonByteLength(input.initialPrompt) > FIRST_START_PROMPT_MAX_BYTES) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'a first prompt that long is queued as a message, not passed at launch',
      })
    }
    const named = await this.ports.launchConfig.named({
      harness: input.agentKind,
      ...(requestedDriverId !== undefined ? { driverId: requestedDriverId } : {}),
      credentialId: choice.credentialId,
      owner: ownerUserId,
      machineId,
      sessionId,
    })
    if (!named.ok) throw new CredentialRefusal(named.refusal, named.message)
    const principal = input.binding?.principal ?? { kind: 'user' as const, userId: ownerUserId }
    const parent =
      principal.kind === 'agent'
        ? (await this.ports.store.sessions.getSession(principal.parentBindingId))?.delegation
        : undefined
    // THE BINDING PRINCIPAL, RESOLVED ONCE (POD-1516) — authored by the shared
    // mint so every spawn frame carries the same identity half. Hoisting it is
    // what lets the durable attribution pair and the daemon binding come from
    // THE SAME identity rather than from two constructions of it.
    const authored = authorSpawnBinding({
      sessionId,
      principal,
      ...(parent ? { parent } : {}),
      ...(input.issueId ? { issueId: input.issueId } : {}),
      ...(input.binding?.requestedScope ? { requestedScope: input.binding.requestedScope } : {}),
      ...(input.binding?.scopeOverrideConfirmed ? { scopeOverrideConfirmed: true as const } : {}),
      ...(input.binding?.relaunch ? { relaunch: true as const } : {}),
      ...(input.bindingMachineAccess ? { machineAccess: input.bindingMachineAccess } : {}),
    })
    const delegation = authored.delegation
    const row = startSessionRow({
      delegation,
      sessionId,
      durableLabel: await this.ports.durableLabelFor(sessionId),
      ownerUserId,
      agentKind: input.agentKind,
      cwd: input.cwd,
      title: input.title || machinePathBasename(input.cwd) || input.cwd,
      ...(launch.model ? { model: launch.model } : {}),
      ...(launch.effort ? { effort: launch.effort } : {}),
      ...(named.credentialId ? { credentialId: named.credentialId } : {}),
      ...(input.loginHarness ? { loginHarness: input.loginHarness } : {}),
      origin: input.origin,
      createdAt: new Date(this.ports.now()).toISOString(),
      geometry: { ...DEFAULT_GEOMETRY },
      machineId,
      ...(input.resume ? { resume: input.resume } : {}),
      // THE MINT SITE STATES THE CLAIM (POD-2392). This is the one moment the
      // server can honestly say a launch has never had a conversation — it is
      // creating it — so every row born here carries the proof, and `undefined`
      // downstream can only ever mean "written before the fact existed".
      // A resume-origin spawn is bound by construction; `Session` promotes it
      // off `input.resume` regardless, and stating it here would be a second
      // place for the same rule to drift.
      conversationBinding: 'never',
      // Born with no older history (POD-9195), only when nothing says otherwise: a session on an
      // existing conversation (resumed, imported) leaves it open, so its machine is asked for it.
      ...(!input.resume && input.origin.kind === 'spawn' ? { historyState: 'none' as const } : {}),
      ...(input.spawnedBy ? { spawnedBy: input.spawnedBy } : {}),
      ...(input.createdBy ? { createdBy: input.createdBy } : {}),
      ...(input.workflowRunId ? { workflowRunId: input.workflowRunId } : {}),
      ...(input.workflowStepId ? { workflowStepId: input.workflowStepId } : {}),
      ...(input.agentProfileId ? { agentProfileId: input.agentProfileId } : {}),
      ...(input.issueId ? { issueId: input.issueId } : {}),
      ...(input.name ? { name: input.name } : {}),
      ...(input.nameSource ? { nameSource: input.nameSource } : {}),
      ...(requestedDriverId ? { requestedDriverId } : {}),
      ...(input.concertmaster ? { concertmaster: true } : {}),
      // It rides in the run command, where no queued message shows it (POD-9451).
      ...(input.initialPrompt ? { startsWithPrompt: true } : {}),
    })
    // A LAUNCH IN FLIGHT ACROSS A MEMBER'S LEAVING (POD-7594, security review
    // F6). The credential above may have been resolved before a removal or a
    // disable committed; that change stops what is registered, so a start is
    // written only while its owner is still a member, read right before the row
    // is (final review N4). The hand-over and the start material read it again.
    if (!(await this.ports.store.users.get(ownerUserId))) {
      throw new CredentialRefusal('not-yours', ACCESS_REFUSAL_MESSAGES['not-yours'])
    }
    // THE OWNER'S USE OF THE MACHINE (POD-7758). The run command is on the owner's behalf, and its
    // hand-over ends it `access-ended` when the owner may not use the machine. A row written
    // anyway would be dead on arrival, so the start is refused here in the recheck's words; the
    // recheck stays for use that ends between now and the hand-over.
    if (
      this.ports.ownerMayUseMachine &&
      !(await this.ports.ownerMayUseMachine(ownerUserId, machineId))
    ) {
      throw new TRPCError({ code: 'FORBIDDEN', message: NO_LONGER_ALLOWED })
    }
    const workFolder = input.workFolder ?? (await this.adoptedWorkFolder(input, machineId))
    // WHAT THIS FIRST START STARTS (POD-7758): the wish of its run command,
    // fixed now. The setup (lease, label, geometry, the credential's name) is
    // added when the command is handed to the daemon. An issue's planned
    // worktree rides it (POD-8068): the daemon makes it as the run's first step.
    const firstStart: SessionRunFirstStart = {
      binding: authored.binding,
      ...(launch.model ? { model: launch.model } : {}),
      ...(launch.effort ? { effort: launch.effort } : {}),
      ...(launch.subagentModel !== undefined ? { subagentModel: launch.subagentModel } : {}),
      ...(launch.seedCliTheme !== undefined ? { seedCliTheme: launch.seedCliTheme } : {}),
      ...(requestedDriverId !== undefined ? { requestedDriverId } : {}),
      ...(input.loginHarness ? { loginHarness: input.loginHarness } : {}),
      ...(input.loginHome ? { loginHome: input.loginHome } : {}),
      ...(input.resume ? { resume: input.resume } : {}),
      ...(input.initialPrompt ? { initialPrompt: input.initialPrompt } : {}),
      ...(input.workflowRevisionId ? { workflowRevisionId: input.workflowRevisionId } : {}),
      ...(workFolder ? { workFolder } : {}),
    }
    let run: SessionRunCommandBody = {
      sessionId,
      wish: {
        origin: 'first-start',
        firstStart,
        ...(input.issueWorktree ? { issueWorktree: input.issueWorktree } : {}),
      },
    }
    const birth = await this.refBirth(row, input.clone?.sourceRepo.repoId ?? undefined)
    // THE ROW, ITS REF, ITS QUEUED FIRST PROMPT AND ITS RUN COMMAND IN ONE
    // COMMIT, in the caller's transaction when it has one (an issue start writes
    // the issue with it). Nothing is registered here and no session object is
    // kept: the machine process builds the resident session from this row when it
    // hands the run over (POD-8068). The person the start is for is the command's
    // on-behalf-of: the hand-over checks their use of the machine again.
    const runId = runCommandId.forFirstStart(sessionId)
    await this.ports.writer.commit({
      write: async (scope) => {
        // THE REPOSITORY'S CLONE (POD-8115), in this transaction: the session waits on it, and
        // the run planned here is created by the clone's end. Present after all (registered
        // since the placement read it): the session starts in that checkout now.
        let placed = row
        let waitsOn: string | undefined
        if (input.clone) {
          const ensured = await ensureRepoOnMachine(this.ports.store, {
            sourceRepo: input.clone.sourceRepo,
            machineId,
            onBehalfOf: ownerUserId,
            followUp: { kind: 'start', sessionId, run: (row.lifecycle ?? NO_LIFECYCLE).revision },
          })
          if ('refused' in ensured) {
            throw new TRPCError({ code: 'PRECONDITION_FAILED', message: ensured.message })
          }
          if ('present' in ensured) {
            const { cwdSuffix } = input.clone
            // An issue's planned worktree is under the checkout, wherever it is (POD-9344).
            const moved = await rehomePlan(
              this.ports.store,
              { runId, run, onBehalfOf: ownerUserId, cwdSuffix: [...cwdSuffix] },
              ensured.present.repoPath,
              row.createdAt,
            )
            run = moved.run
            placed = {
              ...row,
              cwd:
                moved.run.wish.firstStart?.workFolder?.path ??
                (cwdSuffix.length
                  ? joinMachinePath(ensured.present.repoPath, ...cwdSuffix)
                  : ensured.present.repoPath),
            }
          } else {
            waitsOn = ensured.cloning.commandId
            const plan: PlannedStart = {
              runId,
              run,
              onBehalfOf: ownerUserId,
              cwdSuffix: [...input.clone.cwdSuffix],
              sourceRepo: input.clone.sourceRepo,
            }
            placed = { ...row, startWaitsOn: waitsOn, startRunJson: JSON.stringify(plan) }
          }
        }
        // THE ISSUE'S BRANCH ON ANOTHER MACHINE (POD-8071), in this transaction: the transfer's
        // first leg (or its repository's clone) is created, and its end creates the run planned
        // here. A transfer that cannot be asked for refuses the start: nothing is written.
        if (input.transfer && input.issueId && waitsOn === undefined) {
          const { transfer } = input
          const revision = startRevisionOf(row)
          const opened = await openBranchTransfer(this.ports.store, {
            facts: {
              id: startTransferId(sessionId, revision),
              for: 'start',
              sessionId,
              issueId: input.issueId,
              sourceMachineId: transfer.sourceRepo.machineId,
              sourceRepoPath: transfer.sourceRepo.path,
              targetMachineId: machineId,
              ...(transfer.targetRepoPath ? { targetRepoPath: transfer.targetRepoPath } : {}),
              commit: transfer.commit,
              candidates: [...transfer.candidates],
              ...(transfer.startByMs ? { startByMs: transfer.startByMs } : {}),
              ...(transfer.sourceMember ? { sourceMember: transfer.sourceMember } : {}),
            },
            sourceRepo: transfer.sourceRepo,
            onBehalfOf: ownerUserId,
            run: revision,
          })
          if ('refused' in opened) {
            throw new TRPCError({ code: 'PRECONDITION_FAILED', message: opened.message })
          }
          waitsOn = opened.waitsOn
          const plan: PlannedStart = {
            runId,
            run,
            onBehalfOf: ownerUserId,
            cwdSuffix: [],
            transfer: opened.facts,
            sourceRepo: transfer.sourceRepo,
          }
          placed = { ...placed, startWaitsOn: waitsOn, startRunJson: JSON.stringify(plan) }
        }
        // THE TASK'S FIRST START STILL WAITS FOR THE CODE (POD-9344): this session joined the
        // task meanwhile. The worktree is made by that start's run, so it waits for that run.
        if (waitsOn === undefined && workFolder !== undefined && !workFolder.create) {
          const first = await this.waitingIssueStart(row, machineId)
          if (first !== undefined) {
            waitsOn = first
            const plan: PlannedStart = {
              runId,
              run,
              onBehalfOf: ownerUserId,
              cwdSuffix: [],
              afterRun: first,
            }
            placed = { ...placed, startWaitsOn: waitsOn, startRunJson: JSON.stringify(plan) }
          }
        }
        // THE LOGIN IN A CLOUD SANDBOX (POD-9336), asked last: whatever else a start waits for asks
        // it itself (`placePlanned`). The run is created when the harness can start signed in.
        const hold =
          waitsOn === undefined
            ? await loginHoldOf(
                this.ports.store,
                placed,
                machineId,
                workFolder?.repoPath ?? placed.cwd,
              )
            : undefined
        if (hold) {
          const plan = await repeatablePlan(this.ports.store, machineId, {
            plan: {
              runId,
              run,
              onBehalfOf: ownerUserId,
              cwdSuffix: [],
              ...(input.clone ? { sourceRepo: input.clone.sourceRepo } : {}),
            },
            cwd: placed.cwd,
          })
          if (!('refused' in hold)) waitsOn = hold.waitsOn
          placed = {
            ...placed,
            ...(waitsOn ? { startWaitsOn: waitsOn } : {}),
            startRunJson: JSON.stringify(plan),
          }
        }
        // A START CANCELS THE FREE of a closed issue's worktree it runs in (POD-7674), with the
        // row's own write: one still waiting on the server is never sent after the start.
        await cancelWorktreeFrees(this.ports.store, machineId, placed.cwd)
        await this.ports.store.sessions.insertSession(scope, placed)
        if (input.ownBranch && input.issueId) {
          await this.ports.store.agentBranches.insert(
            { sessionId, issueId: input.issueId, machineId, branch: input.ownBranch },
            this.ports.now(),
          )
        }
        // THE CREDENTIAL'S USE ON THE TRAIL (POD-8457): one row per session start, with the
        // row it starts, never per turn; who started it, which session, which machine.
        if (named.credentialId) {
          await recordCredentialEvent(this.ports.store, {
            kind: 'use',
            credentialId: named.credentialId,
            actorUserId:
              principal.kind === 'agent'
                ? { agentSessionId: principal.parentBindingId, onBehalfOf: ownerUserId }
                : ownerUserId,
            sessionId,
            machineId,
          })
        }
        if (birth) await this.rows.allocateRef(scope, sessionId, birth)
        if (hold && 'refused' in hold) {
          await input.withStart?.(scope)
          // The session is written with its reason: the person reads it on the task and can sign
          // in or choose there, where a refused request would leave nothing to act on.
          const now = new Date(this.ports.now()).toISOString()
          await failWaitingStart(
            this.ports.store,
            scope,
            placed,
            hold.refused,
            now,
            { machineId },
            true,
          )
          return
        }
        if (hold) await wantHeld(this.ports.store, hold, machineId)
        if (waitsOn === undefined)
          await createMachineCommand(this.ports.store, {
            id: runId,
            machineId,
            kind: SESSION_RUN_KIND,
            partition: sessionPartition(sessionId),
            body: run,
            onBehalfOf: ownerUserId,
          })
        // AFTER THE RUN (POD-9638): a message queued here asks for its delivery at once, and a
        // session's commands go one behind the other. Ahead of the run it holds the start up for
        // as long as the machine waits for an agent that is not there yet.
        await input.withStart?.(scope)
      },
    })
    // THE STARTER'S PERSONAL RECORD (POD-6290): a session landing on a task
    // puts that task in its owner's set, as their own start, or as their
    // agent's when an agent spawned it. After the row and its start are
    // written: a record that fails to write must not undo a start.
    if (input.issueId && ownerUserId) {
      await this.ports
        .recordIssueParticipation?.(
          this.ports.writer,
          input.issueId,
          ownerUserId,
          principal.kind === 'agent' ? 'agent' : 'start',
        )
        .catch((error) => log.warn('failed to record the start on the task', { error, sessionId }))
    }
    return {
      sessionId,
      agentId: sessionId,
      harness: input.agentKind,
      model: launch.model ?? null,
      effort: launch.effort ?? null,
      machine: await this.ports.machineName(machineId),
      machineId,
      credentialId: named.credentialId,
    }
  }
}
