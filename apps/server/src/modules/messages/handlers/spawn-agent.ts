import { commandAccess } from '../../issues/command-ctx'
/**
 * Handler for the `mail.spawnAgent` contract (L3).
 *
 * `podium agent spawn`: a full Podium session on the target issue, via the ONE
 * spawn path (SessionLifecycle.createSession). The caller becomes the child's
 * parent (`spawnedBy 'session:<id>'`) — which is what unlocks the parent-grade
 * clamps (interrupt + wake) the clamp matrix already implements. No issue is
 * EVER auto-created: `newTitle` is the explicit --new path.
 *
 * TWO gates, per the contract: write access to the target issue, and `use` on
 * the machine the child is placed on.
 */

import { randomUUID } from 'node:crypto'
import { type ContractInput, type spawnAgentContract, UNADDRESSABLE } from '@podium/commands'
import {
  asIssueId,
  asMutationId,
  CLOUD_PLACE,
  type CloudPlace,
  type CredentialId,
  isPersonCapability,
  type MachineId,
  type SessionId,
  spawnedByTag,
  type UserId,
} from '@podium/model'
import { attributionOf, onBehalfOfUser } from '../../../command-principal'
import { checkIssueAccess } from '../../../issue-authz'
import type { IssueRow } from '../../../store'
import { CredentialRefError } from '../../credentials/credential-ref'
import { SPAWN_BUDGET_PER_DAY } from '../brakes'
import { MailRefusal } from '../refusal'
import { type MailHandlerContext, mailWriter } from './context'

/**
 * THE SPAWN BUDGET REFUSED A SPAWN (brake 2). A refusal; its event is the
 * trail of it, written outside the write it refused (POD-6525).
 */
export class SpawnBudgetExhausted extends MailRefusal {
  constructor(
    readonly issueId: string,
    readonly callerSession: string | null,
    message: string,
  ) {
    super('conflict', message)
  }

  /** The durable trail of the refusal. */
  event(now: string) {
    return {
      ts: now,
      kind: 'agent.spawn_budget_exhausted',
      subject: this.issueId,
      payload: { issueId: this.issueId, caller: this.callerSession },
    }
  }
}

export async function spawnAgentHandler(
  ctx: MailHandlerContext,
  input: ContractInput<typeof spawnAgentContract>,
): Promise<unknown> {
  // ONE CHILD PER REQUEST ID (POD-4763). The CLI mints the id before its first
  // attempt and repeats it only when no answer came back, so a repeat is
  // answered with the child the first attempt started.
  //
  // On the sync write entry point (POD-6525), which every transport takes, the
  // entry point's own dedup by the same id decides that in its write
  // transaction, and the spawn is a `session.launch` record.
  if (ctx.inEntry && ctx.deps.spawnRecord) return await spawnThroughRecord(ctx, input)
  const mutations = ctx.deps.mutations
  if (!input.requestId || !mutations) return await spawnOnce(ctx, input)
  // A gate without the entry point (a hand-built module set): unfenced, as the
  // spawn starts a session on a machine, which must not hold the workspace's
  // write transaction open. The receipt answers a later retry only (POD-7832).
  return (
    await mutations.applyUnfenced(asMutationId(input.requestId), 'mail.spawnAgent', () =>
      spawnOnce(ctx, input),
    )
  ).value
}

/** What a spawn decided and checked before anything starts. */
interface SpawnPlan {
  readonly issueId: string
  readonly issue: IssueRow
  readonly budgeted: boolean
  readonly budget: { ok: boolean; count: number } | null
  readonly cwd: string
  readonly spawnedBy: string
  readonly harness: string | undefined
  readonly model: string | undefined
  readonly effort: string | undefined
  readonly machineId: MachineId | undefined
  /** The child runs in the cloud, in this sandbox (POD-9344). */
  readonly cloud: CloudPlace | undefined
  readonly agentProfileId: string | undefined
  readonly sessionOwner: UserId
  /** The credential `--credential` named (`null`: none); absent: the default. */
  readonly credentialId: CredentialId | null | undefined
  /** The child's first turn: `--prompt`, or a teammate's briefing. */
  readonly prompt: string
  /** The child's curated session name: `--title`, or a teammate's name. */
  readonly name: string | undefined
  /** The issue whose daily budget the spawn takes (a teammate's: its creator's). */
  readonly budgetIssueId: string
  /** Born a Concertmaster: a teammate (POD-7720). */
  readonly concertmaster: boolean
}

/** The direct spawn: a fixture's gate, or one with no record port. */
async function spawnOnce(
  ctx: MailHandlerContext,
  input: ContractInput<typeof spawnAgentContract>,
): Promise<unknown> {
  const { deps } = ctx
  if (!deps.spawnSession) throw new Error('agent spawn is not wired on this server')
  const plan = await planSpawn(ctx, input)
  if (plan.cloud) throw new Error('a start in the cloud is a launch record')
  const { issue, issueId, cwd, spawnedBy, harness, model, effort, machineId, agentProfileId } = plan
  const spawned = await deps.spawnSession({
    ownerUserId: plan.sessionOwner,
    cwd,
    agentKind: harness,
    initialPrompt: plan.prompt,
    // `issue.id` (branded), NOT the local `issueId`: that local may hold
    // UNADDRESSABLE, a DELIBERATE non-id sentinel (see packages/commands'
    // ceiling.ts). Branding it would launder the sentinel, the same mistake the
    // MachineId carve-out exists to prevent. By here the row has been resolved
    // and the throw above has fired, so the row's own id is the honest source.
    issueId: issue.id,
    spawnedBy,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(input.force ? { forceUnknownModel: true } : {}),
    ...(machineId ? { machineId } : {}),
    // CLI `--title` (or a teammate's name) → curated name slot (not derived title).
    ...(plan.name ? { name: plan.name } : {}),
    ...(plan.concertmaster ? { concertmaster: true } : {}),
    ...(input.workflowRunId ? { workflowRunId: input.workflowRunId } : {}),
    ...(input.workflowStepId ? { workflowStepId: input.workflowStepId } : {}),
    ...(agentProfileId ? { agentProfileId } : {}),
    ...(plan.credentialId !== undefined ? { credentialId: plan.credentialId } : {}),
  })
  const sessionId = spawned.sessionId
  const actualHarness = spawned.harness ?? harness
  const actualModel = spawned.model === undefined ? model : (spawned.model ?? undefined)
  const actualEffort = spawned.effort === undefined ? effort : (spawned.effort ?? undefined)
  const actualMachineId = spawned.machineId ?? machineId
  const actualCredentialId = spawned.credentialId ?? undefined
  try {
    await deps.appendEvent?.(
      spawnedEvent(ctx, plan, input, sessionId, {
        harness: actualHarness,
        model: actualModel,
        effort: actualEffort,
        machineId: actualMachineId,
        credentialId: actualCredentialId,
      }),
    )
  } catch {}
  return {
    ok: true,
    sessionId,
    issueId,
    issueSeq: issue.seq,
    cwd,
    agentId: spawned.agentId ?? sessionId,
    harness: actualHarness,
    model: actualModel ?? null,
    effort: actualEffort ?? null,
    machine: spawned.machine ?? actualMachineId ?? null,
    ...(spawned.promptMessageId ? { promptMessageId: spawned.promptMessageId } : {}),
    // The start's record, when the spawn is one: it may still wait for its machine (POD-8365).
    ...(spawned.effectId ? { effectId: spawned.effectId } : {}),
    // Shown on success so a fan-out can plan before the brake refuses (POD-2062).
    ...(plan.budget
      ? { spawnBudget: { used: plan.budget.count, limit: SPAWN_BUDGET_PER_DAY } }
      : {}),
  }
}

/**
 * THE SPAWN AS A WRITE (POD-6525). Everything the spawn decides and checks
 * runs in the write's unit of work: the issue a `--new` creates, the budget
 * (its `agent.spawned` event is the durable count), the placement. The start
 * itself is a `session.launch` record under a session id minted here, created
 * in the same unit: its run starts the child once per id, after checking the
 * writer again. The write answers with what it decided and the record's id,
 * at once (POD-8365): the record waits for its machine, however long.
 *
 * The task rides the record as its first prompt; the start stores it as the
 * spawner's message, as it always did, because an agent that takes its first
 * prompt on its command line never had one.
 */
async function spawnThroughRecord(
  ctx: MailHandlerContext,
  input: ContractInput<typeof spawnAgentContract>,
): Promise<unknown> {
  const record = ctx.deps.spawnRecord
  if (record === undefined) throw new Error('agent spawn is not wired on this server')
  if (ctx.writer === undefined) throw new Error('agent spawn: its launch is created in its write')
  const plan = await planSpawn(ctx, input)
  const { issue, issueId, cwd, spawnedBy, harness, model, effort, machineId, agentProfileId } = plan
  const sessionId = randomUUID() as SessionId
  const { effectId } = await record.create(ctx.writer, ctx.caller.principal, {
    sessionId,
    input: {
      ...(harness ? { agentKind: harness } : {}),
      cwd,
      initialPrompt: plan.prompt,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(input.force ? { forceUnknownModel: true } : {}),
      issueId: issue.id,
      ...(machineId ? { machineId } : {}),
      ...(plan.cloud ? { machineId: CLOUD_PLACE, cloud: plan.cloud } : {}),
      spawnAgent: {
        ownerUserId: plan.sessionOwner,
        spawnedBy,
        ...(plan.name ? { name: plan.name } : {}),
        ...(plan.concertmaster ? { concertmaster: true } : {}),
        ...(input.workflowRunId ? { workflowRunId: input.workflowRunId } : {}),
        ...(input.workflowStepId ? { workflowStepId: input.workflowStepId } : {}),
        ...(agentProfileId ? { agentProfileId } : {}),
        ...(plan.credentialId !== undefined ? { credentialId: plan.credentialId } : {}),
      },
    },
  })
  // The budget's durable count, in the write: it commits with the record.
  await ctx.deps.appendEvent?.(
    spawnedEvent(ctx, plan, input, sessionId, { harness, model, effort, machineId }),
  )
  return {
    ok: true,
    sessionId,
    issueId,
    issueSeq: issue.seq,
    cwd,
    agentId: sessionId,
    harness,
    model: model ?? null,
    effort: effort ?? null,
    machine: plan.cloud ? CLOUD_PLACE : (machineId ?? null),
    ...(plan.budget
      ? { spawnBudget: { used: plan.budget.count, limit: SPAWN_BUDGET_PER_DAY } }
      : {}),
    // The start's record: where the spawn stands, on every device.
    effectId,
  }
}

/** The `agent.spawned` event: the durable count brake 2 reads. */
function spawnedEvent(
  ctx: MailHandlerContext,
  plan: SpawnPlan,
  input: ContractInput<typeof spawnAgentContract>,
  sessionId: string,
  actual: {
    harness: string | undefined
    model: string | undefined
    effort: string | undefined
    machineId: MachineId | undefined
    credentialId?: string | undefined
  },
) {
  return {
    ts: ctx.deps.now?.() ?? new Date().toISOString(),
    kind: 'agent.spawned',
    subject: sessionId,
    payload: {
      sessionId,
      issueId: plan.issueId,
      spawnedBy: plan.spawnedBy,
      // Keep budgetIssue in the audit record; absent on unbudgeted operator spawns.
      ...(plan.budgeted ? { budgetIssue: plan.budgetIssueId } : {}),
      harness: actual.harness,
      ...(actual.model ? { model: actual.model } : {}),
      ...(actual.effort ? { effort: actual.effort } : {}),
      ...(actual.machineId ? { machineId: actual.machineId } : {}),
      ...(actual.credentialId ? { credentialId: actual.credentialId } : {}),
      ...(input.workflowRunId ? { workflowRunId: input.workflowRunId } : {}),
      ...(input.workflowStepId ? { workflowStepId: input.workflowStepId } : {}),
      ...(plan.agentProfileId ? { agentProfileId: plan.agentProfileId } : {}),
    },
  }
}

/** A stored issue agent/model/effort as a launch pick: `auto` (or empty) is no pick. */
function stored(value: string | null | undefined): string | undefined {
  return value && value !== 'auto' ? value : undefined
}

/** Decide and check a spawn: its issue, budget, folder, agent and machine. */
async function planSpawn(
  ctx: MailHandlerContext,
  input: ContractInput<typeof spawnAgentContract>,
): Promise<SpawnPlan> {
  const { caller, deps, access } = ctx
  if (!caller.principal)
    throw new MailRefusal('unauthorized', 'agent spawn requires an authenticated principal')
  const attribution = attributionOf(caller.principal)
  const callerOwner = onBehalfOfUser(caller.principal)
  if (callerOwner === null)
    throw new MailRefusal('unauthorized', 'agent spawn requires a human owner')
  const issues = deps.issues
  if (input.issue && input.newTitle) {
    throw new MailRefusal('invalid', 'pass --issue OR --new, not both')
  }
  // A LASTING TEAMMATE (POD-7720): a Concertmaster's, on a new issue under its
  // own, named and briefed by the Concertmaster service, which refuses any
  // other caller (and everything while the feature is off) before a write.
  const teammate = input.teammate ? await teammateLaunch(ctx, input) : undefined
  const prompt = teammate?.prompt ?? input.prompt
  if (!prompt) throw new MailRefusal('invalid', 'spawn needs --prompt')
  const newTitle = input.teammate?.name ?? input.newTitle
  let issueId: string
  let scopeIssueId: string | undefined
  if (input.issue) {
    // Under the human ceiling, exactly as on the send path: an issue beyond the
    // delegating human's visibility must fail as an unknown issue, so it takes
    // the `unknown issue` branch below rather than a distinguishable denial.
    const resolved = await access.resolveIssueAddress(input.issue)
    issueId = resolved.kind === 'issue' ? resolved.id : UNADDRESSABLE
    await checkIssueAccess(caller, commandAccess(issues), 'agent.spawn', 'write', issueId)
  } else if (newTitle) {
    if (!deps.createIssue) throw new Error('issue creation is not wired on this server')
    // Deliberate --new: inherit the caller's repo/parent from its own issue
    // scope when it has one (keeps the child inside the parent's subtree);
    // otherwise --repo names the repository explicitly.
    //
    // OWNERSHIP (contract `ownership`, ADR 9 D5 A4 / §3 O4): the issue created
    // here is owned by the on-behalf-of HUMAN with the spawning agent as actor.
    // Its assignee is that human even under someone else's task (POD-6287,
    // design §2.2: a new task defaults to the creating human, for an agent its
    // delegating human); it used to take the parent's owner, which handed Bob's
    // agent's new task to Alice. The rule lives in the contract; this is the
    // site that obeys it.
    const scopeIssue =
      caller.capability.scope.kind === 'subtree'
        ? await issues.reports.getMeta(caller.capability.scope.rootId ?? '')
        : null
    const repoPath = input.repo ?? scopeIssue?.repoPath
    if (teammate && !scopeIssue) {
      throw new MailRefusal(
        'invalid',
        'a teammate is created under your own issue, and this session is on none',
      )
    }
    if (!repoPath) {
      throw new MailRefusal('invalid', '--new needs --repo (no issue scope to inherit a repo from)')
    }
    scopeIssueId = scopeIssue?.id
    issueId = (
      await deps.createIssue(mailWriter(ctx, 'mail.spawnAgent'), {
        ownerUserId: callerOwner,
        createdByActor: attribution.actor,
        createdByOnBehalfOf: callerOwner,
        repoPath,
        title: newTitle,
        description: teammate?.description ?? prompt,
        ...(teammate ? { brief: teammate.brief } : {}),
        ...(scopeIssue ? { parentId: scopeIssue.id } : {}),
        origin: isPersonCapability(caller.capability) ? 'human' : 'agent',
      })
    ).id
  } else {
    throw new MailRefusal('invalid', 'pass --issue <ref> or --new "title"')
  }
  const issue = await issues.reports.getMeta(issueId)
  if (!issue) throw new MailRefusal('target-not-found', `unknown issue ${issueId}`)
  // Brake 2 applies to DIRECT agent spawns too:
  // the same per-issue daily budget as the spawn-on-wake seam, or a looping
  // agent (or its spawned children re-spawning) fork-bombs the host with
  // full PTY sessions. Human intent is never braked (contract: the exemption
  // attaches to a human principal, not to an admin grade).
  //
  // A teammate is charged to its CREATOR's issue (POD-7720): the new issue it
  // lands on always has room, so a looping Concertmaster would otherwise make
  // teammates without bound.
  const budgeted = !isPersonCapability(caller.capability)
  const budgetIssueId = (teammate ? scopeIssueId : undefined) ?? issueId
  const budgetIssue =
    budgetIssueId === issueId ? issue : await issues.reports.getMeta(budgetIssueId)
  const budget = budgeted ? await deps.messages.takeSpawnBudget(asIssueId(budgetIssueId)) : null
  if (budget && !budget.ok) {
    const exhausted = new SpawnBudgetExhausted(
      budgetIssueId,
      caller.capability.actorSessionId ?? null,
      `spawn budget exhausted for issue #${budgetIssue?.seq ?? issue.seq} (${SPAWN_BUDGET_PER_DAY}/day, resets 00:00 UTC); ` +
        'nothing was spawned. Mail a live session on the issue, or ask your coordinator or the operator',
    )
    // In a write, the trail is written after it rolled back (`rolledBack`).
    if (!ctx.inEntry) {
      try {
        await deps.appendEvent?.(exhausted.event(deps.now?.() ?? new Date().toISOString()))
      } catch {}
    }
    throw exhausted
  }
  if (input.worktree && !issue.worktreePath) {
    // Starting an issue (worktree + branch) stays a deliberate coordinator
    // action — podium issue start owns that flow; spawn never forks a second one.
    throw new MailRefusal(
      'conflict',
      `issue #${issue.seq} has no worktree — run \`podium issue start\` first`,
    )
  }
  const cwd = issue.worktreePath ?? issue.repoPath
  const spawnedBy = spawnedByTag(
    caller.capability.actorSessionId
      ? { kind: 'session', id: caller.capability.actorSessionId }
      : isPersonCapability(caller.capability)
        ? { kind: 'user' }
        : { kind: 'agent' },
  )
  // A WORKFLOW STEP that pins an agent profile launches from that profile as
  // the run pinned it (POD-6114). It is the step's own setup, so another
  // --profile is refused rather than silently winning or losing.
  const step =
    input.workflowRunId && input.workflowStepId
      ? await deps.resolveWorkflowStepLaunch?.({
          runId: input.workflowRunId,
          stepId: input.workflowStepId,
          cwd,
          caller,
        })
      : null
  let agentProfileId: string | undefined
  if (input.agentProfile) {
    const found = await deps.findAgentProfile?.(input.agentProfile)
    if (!found) {
      throw new MailRefusal(
        'invalid',
        `no agent profile '${input.agentProfile}' — see \`podium profile list\``,
      )
    }
    if (step && found.id !== step.profile.id) {
      throw new MailRefusal(
        'invalid',
        `workflow step ${input.workflowStepId} runs with agent profile '${step.profile.name}'; ` +
          `drop --profile ${input.agentProfile}`,
      )
    }
    agentProfileId = found.id
  } else if (step) {
    agentProfileId = step.profile.id
  } else if (issue.agentProfileId) {
    agentProfileId = issue.agentProfileId
  }
  // An explicit --profile replaces the issue's agent pick rather than being
  // filtered by it; SessionStart resolves the profile's first usable candidate.
  // A pinned step's pick is already made, and is passed on as it is.
  const harness =
    step?.agentKind ??
    input.harness ??
    (input.agentProfile ? undefined : stored(issue.defaultAgent))
  // The issue's stored model/effort come with its harness pick (POD-7363), as on
  // `issue start` and spawn-on-wake: a spawn that names neither runs what the
  // issue says, not the harness default. Not under an explicit --profile (it
  // replaces the issue's pick) or a pinned step, and not when --harness names a
  // different harness, whose slugs the stored ones were not chosen for.
  const inheritsIssuePick =
    !step && !input.agentProfile && (!input.harness || input.harness === issue.defaultAgent)
  const model =
    step?.model ?? input.model ?? (inheritsIssuePick ? stored(issue.defaultModel) : undefined)
  const effort =
    step?.effort ?? input.effort ?? (inheritsIssuePick ? stored(issue.defaultEffort) : undefined)
  // THE CLOUD (POD-9344): asked for here, or the place of a task that has not started. The start
  // finds or makes the sandbox, which is the session owner's own, so there is no machine to name
  // or to check. So does one on a task that is in a sandbox already: the child joins it, or gets
  // one of its own when the task says so or the sandbox is another member's (POD-9345).
  const inSandbox = issue.machineId != null && (await deps.isSandbox?.(issue.machineId)) === true
  const cloud =
    input.cloud ??
    (inSandbox && step?.machineId === undefined
      ? {}
      : issue.machineId
        ? undefined
        : (issue.cloudPlace ?? undefined))
  const machineId = cloud ? undefined : (step?.machineId ?? issue.machineId)
  /**
   * A DELEGATE CANNOT CROSS MACHINES AWAY FROM ITS ISSUE'S WORKTREE (POD-1386).
   *
   * `cwd` above is the issue's worktree path, and a worktree exists on exactly one
   * machine. Spawning onto a different one sends that path to a host where it does
   * not exist — so the delegate either lands somewhere unrelated or a second
   * checkout of one branch appears on a second machine. Both LOOK like a
   * successful spawn: the command returns an agent id, the sidebar shows a
   * session, and the divergence only surfaces later as work that cannot be merged.
   *
   * This is reachable only through a workflow step's agent profile, which is the
   * one input that can name a machine independently of the issue
   * (`step?.machineId ?? issue.machineId`) — every other caller inherits the
   * issue's home and is therefore already correct.
   *
   * REFUSING IS THE WHOLE ANSWER, not a fallback. Silently retargeting to the
   * issue's machine would ignore a placement the human configured, and silently
   * honouring the profile would fork the worktree. The one operation that MOVES a
   * worktree between machines is `sessions.handoff`, so the refusal names it.
   *
   * An issue with no worktree yet has nothing to diverge from, and a start on a
   * pinned machine is a legitimate way to home it — so the guard keys on the
   * worktree's existence, not on the pin.
   */
  if (issue.worktreePath && machineId && issue.machineId && machineId !== issue.machineId) {
    throw new MailRefusal(
      'conflict',
      `issue ${issue.id} is homed on machine ${issue.machineId} and its worktree lives there; ` +
        `spawning on ${machineId} would create a second checkout of the same branch. ` +
        'Hand the session off to that machine first (`podium session handoff <id> --to <machine>`), ' +
        "or clear the agent profile's machine.",
    )
  }
  // MACHINE PLACEMENT FAILS CLOSED — readiness §3.1.4 M1/M5/M6.
  //
  // `use` is a code-execution boundary, not a privacy one: it means arbitrary
  // execution on someone's hardware with their SSH keys, git identity, dotfiles
  // and checked-out private repos. Checked against the EFFECTIVE principal, so
  // an agent reaches exactly the machines its human may use and a sub-agent
  // cannot reach past its parent — one check, not a separate fleet ACL.
  //
  // The two failures stay DISTINGUISHABLE, which is the deliberate opposite of
  // the address rule above: "denied" and "offline" otherwise produce the same
  // empty list and nobody can tell a permissions problem from a dead machine.
  // Authorization is decided before reachability, so an unauthorized caller
  // cannot read the difference to probe which machines are online. A denied
  // placement is a DENIAL — never a silent retarget onto a machine the caller
  // may use, which would run their code somewhere they did not choose.
  if (machineId) {
    const decision = access.placement(machineId)
    if (decision === 'unauthorized') {
      throw new MailRefusal(
        'unauthorized',
        `not allowed to run agents on machine ${machineId}; ask its owner to grant you 'use'`,
      )
    }
    if (decision === 'unreachable') {
      throw new MailRefusal('conflict', `machine ${machineId} is not reachable right now`)
    }
  }
  // A child acts for its spawning human, regardless of the task's assignee.
  const sessionOwner = callerOwner
  // THE NAMED CREDENTIAL (credential management §9, epic Task 10): matched
  // among the credentials the spawning human can use, before anything starts.
  // An agent names what its person may use, by label; nothing else.
  let credentialId: CredentialId | null | undefined
  if (input.credential !== undefined) {
    if (!deps.launchCredential) throw new Error('credential choice is not wired on this server')
    try {
      credentialId = await deps.launchCredential(input.credential, sessionOwner)
    } catch (error) {
      if (error instanceof CredentialRefError) throw new MailRefusal('invalid', error.message)
      throw error
    }
  }
  return {
    issueId,
    issue,
    budgeted,
    budget,
    cwd,
    spawnedBy,
    harness,
    model,
    effort,
    machineId: machineId ?? undefined,
    cloud,
    agentProfileId,
    sessionOwner,
    credentialId,
    prompt,
    name: input.teammate?.name ?? input.title,
    budgetIssueId,
    concertmaster: teammate !== undefined,
  }
}

/**
 * A teammate's launch (POD-7720), from the Concertmaster service: refused
 * unless the calling session is a Concertmaster and the feature is on. The
 * teammate gets its own issue and its name, so a spawn that names an issue or
 * a title beside it is refused rather than half-honoured.
 */
async function teammateLaunch(
  ctx: MailHandlerContext,
  input: ContractInput<typeof spawnAgentContract>,
): Promise<{ prompt: string; description: string; brief: string }> {
  const teammate = input.teammate
  if (teammate === undefined) throw new Error('teammateLaunch: no teammate')
  if (input.issue || input.newTitle || input.title) {
    throw new MailRefusal(
      'invalid',
      'a teammate gets a new issue of its own and its name as its session name: drop --issue, --new and --title',
    )
  }
  const creator = ctx.caller.capability.actorSessionId
  if (!creator) {
    throw new MailRefusal('unauthorized', 'only a Concertmaster session can create a teammate')
  }
  const launch = ctx.deps.concertmasterTeammate
  if (!launch) throw new MailRefusal('unauthorized', 'teammates are not available on this server')
  return await launch(creator, {
    name: teammate.name,
    role: teammate.role,
    ...(input.prompt ? { task: input.prompt } : {}),
  })
}
