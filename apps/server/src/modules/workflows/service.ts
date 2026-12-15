import { randomUUID } from 'node:crypto'
import type { AdvanceIdempotencyPort, WorkflowOwnershipPort } from '@podium/commands'
import {
  type AgentProfileWire,
  asIssueId,
  asMachineId,
  asSessionId,
  asUserId,
  type IssueId,
  type MachineId,
  machinePathsEqual,
  type SessionId,
} from '@podium/model'
import type {
  WorkflowGitObservation as GitObservation,
  WorkflowBindingTarget,
  WorkflowBindingWire,
  WorkflowNextActionWire,
  WorkflowRevisionWire,
  WorkflowRunStepWire,
  WorkflowRunWire,
  WorkflowScope,
  WorkflowWire,
} from '@podium/protocol'
import { TRPCError } from '@trpc/server'
import type { z } from 'zod'
import type { CommandPrincipal } from '../../command-principal'
import type { Capability } from '../../issue-authz'
import type { SessionReach } from '../../private-resources'
import type { IssueRow } from '../../store/types'
import type {
  WorkflowActor,
  WorkflowRunCursor,
  WorkflowRunRow,
  WorkflowsRepository,
} from '../../store/workflows'
import {
  NO_RUN,
  unknownRevision,
  unknownWorkflow,
  WorkflowAccess,
  type WorkflowHandlerContext,
  type WorkflowPolicyPorts,
  WorkflowRefusal,
} from './handlers/context'
import { assignHandler } from './handlers/library'
import {
  committedWorkflowWrite,
  type WorkflowChangeWriter,
  type WorkflowCommandWriter,
} from './records'
import { dispatchWorkflowCommand, type WORKFLOW_COMMANDS, type WorkflowProcName } from './registry'
import {
  mayReadWorkflowRun,
  memberWorkflowRun,
  memberWorkflowStep,
  requiredRunSessionIds,
  workflowRunSessionIds,
} from './session-visibility'

/**
 * THE INPUT TABLE IS GONE (POD-732).
 *
 * `workflowInputs` restated eighteen schemas beside the router. POD-731 pointed
 * its eleven mutation entries at their contracts; this issue deletes the table
 * outright. The eleven validate through `WORKFLOW_CONTRACTS`, the seven queries
 * through `WORKFLOW_QUERIES` in `./queries.ts`, and each is read by BOTH
 * transports — which is the property the table could never have, because a
 * table beside a router is a second declaration of the same surface.
 *
 * The query methods below therefore take STRUCTURAL parameter types rather than
 * `z.infer` of the table that calls them. That is not a loss of checking: the
 * join is checked at `WORKFLOW_QUERIES`, where a schema whose output stops
 * matching its method's parameter is a compile error at the entry that pairs
 * them. It is also what keeps the import acyclic — the table imports this
 * module, not the other way round.
 */

/** The run history's page size when a caller names none, and the largest it
 *  may ask for (POD-6209). */
export const RUN_PAGE_DEFAULT = 100
export const RUN_PAGE_MAX = 500

/** The read-side input shapes, named where the methods that take them live. */
export interface WorkflowListInput {
  includeArchived?: boolean | undefined
  scope?: z.infer<typeof WorkflowScope> | undefined
  scopeRef?: string | undefined
}

export interface WorkflowCaller {
  principal?: CommandPrincipal
  actor: WorkflowActor
  capability?: Capability
  overrideScope?: boolean
  /** Operator calls and approved server-side operations may change protected
   * global/repository defaults and publish global revisions.
   *
   * POD-731 narrowed what this MEANS without changing who sets it: it is the
   * ACCOUNT GRADE (`admin`), and a grade decides the admin-grade paths — the
   * global library — rather than short-circuiting every
   * guard on the surface. See `workflowPrincipal`. */
  protectedWrite?: boolean
  /**
   * THE OTHER HALF OF ADR 9 D5 A3's attribution pair: which HUMAN this actor
   * acts for, resolved from the delegation record by the transport and never
   * from payload.
   *
   * `undefined` means "the transport did not resolve one", which today is every
   * caller and resolves to the single human. `null` means REVOKED — A1's
   * whole revocation semantics, and the reason it is a distinct value rather
   * than an absence: a long-lived unattended run whose delegating human has
   * been revoked must stop advancing at its next apply, with no reaper to
   * write and none to forget.
   */
  onBehalfOf?: string | null
}

interface SessionInfo {
  sessionId: SessionId
  cwd: string
  issueId?: IssueId
  agentKind: string
  machineId?: MachineId
}

type IssueInfo = Pick<IssueRow, 'worktreePath'>

export interface WorkflowServiceDeps {
  store: WorkflowsRepository
  now(): string
  /** Required at composition: workflow access, including admin, never grants private session reach. */
  sessionReach(caller: WorkflowCaller): Pick<SessionReach, 'reachable'>
  /** A task scope may name a shared issue or a private session. */
  readableTaskRefs(caller: WorkflowCaller, refs: readonly string[]): Promise<ReadonlySet<string>>
  /** The CALLER's own session, while it runs: its row, with a status that is neither exited
   *  nor hibernated (POD-8187: an api process holds no session); any other session is
   *  {@link readSession}. */
  session(sessionId: SessionId): Promise<SessionInfo | undefined>
  /** Any session, running or parked: from the database where it is not
   *  resident (POD-6160). */
  readSession(sessionId: SessionId): Promise<SessionInfo | undefined>
  issue(issueId: IssueId): IssueInfo | undefined | Promise<IssueInfo | undefined>
  repoIdForPath(path: string): Promise<string | null>
  /** An agent profile by id or name (POD-6114); a run pins what this returns. */
  agentProfile(ref: string): Promise<AgentProfileWire | null>
  /**
   * A notice to the run's coordinator, saved IN THE CALLER'S TRANSACTION (POD-8188): the
   * composition root wires it to the message service's `sendInTransaction`, so the notice
   * commits with the checkpoint that caused it. PROMISE-TYPED BECAUSE IT WRITES THE STORE
   * [POD-3820]: `advances.ts` awaits it, so its savepoint closes inside the checkpoint's span.
   * `writer` is the command's own: a write inside a client command belongs to the command,
   * under its scope. Absent (no command), the notice is the server's own.
   */
  notifyCoordinator?(
    sessionId: SessionId,
    text: string,
    writer: WorkflowCommandWriter | undefined,
  ): Promise<void>
  /**
   * The feed's own writer (the `feed.workflows` mirror origin, POD-6676): an
   * operation no command's writer reaches (the run a spawn starts, inside
   * whichever operation spawned the session) commits its rows and their change
   * entries through it. Absent (the engine's unit tests), writes publish nothing.
   */
  changes?: WorkflowChangeWriter
}

function globalTargetId(): string {
  return ''
}

/** ` (claude-code/auto/high, then codex/auto/high)`, or '' with no candidates. */
function describeCandidates(profile: AgentProfileWire): string {
  if (profile.candidates.length === 0) return ''
  return ` (${profile.candidates
    .map((candidate) => `${candidate.harness}/${candidate.model}/${candidate.effort}`)
    .join(', then ')})`
}

/**
 * What a HANDLER may reach on the engine — the run arithmetic and the state
 * machine, and nothing that decides authorization.
 *
 * A named interface rather than the class itself, for two reasons that both
 * matter to the next issue. It is the LIST of what still has to move when
 * POD-732 finishes the cut, written where a reader will find it; and it keeps
 * the handlers unable to reach a guard by accident, because there is no guard
 * on it to reach. Authorization arrives through `ctx.access` or not at all.
 */
export interface WorkflowEngine {
  actor(caller: WorkflowCaller): WorkflowActor
  scopeRef(scope: z.infer<typeof WorkflowScope>, raw: string | null | undefined): string | null
  currentStep(run: WorkflowRunWire): WorkflowRunStepWire | null
  nextPacket(runId: string, message: string, warnings?: string[]): Promise<WorkflowNextActionWire>
  /** Resolves a run AND takes its visibility decision — an unknown id and an
   *  invisible one leave by the same throw (ADR 3 Amendment 1 D20.2). */
  runFor(caller: WorkflowCaller, requested?: string): Promise<WorkflowRunWire>
  observationWarningsForRun(
    run: WorkflowRunWire,
    step: WorkflowRunStepWire,
    caller: WorkflowCaller,
    status: 'active' | 'blocked' | 'complete',
    observation: GitObservation | null,
  ): string[] | Promise<string[]>
  assertRevisionMatchesStart(
    revision: WorkflowRevisionWire,
    input: { sessionId: SessionId; cwd: string; issueId?: IssueId },
  ): Promise<void>
  startRun(input: {
    sessionId: SessionId
    cwd: string
    issueId?: IssueId
    revisionId: string
    supersedesRunId?: string
    startStepId?: string
    /** The delegating human, when the caller could resolve one. */
    onBehalfOf?: string | null
  }): Promise<WorkflowRunWire>
}

export class WorkflowService implements WorkflowEngine {
  private readonly deps: WorkflowServiceDeps

  constructor(
    deps: WorkflowServiceDeps,
    ports?: WorkflowPolicyPorts & { ledger?: AdvanceIdempotencyPort },
  ) {
    this.deps = deps
    this.access = new WorkflowAccess(this.deps, ports)
    this.ledger = ports?.ledger
  }

  /** Run one operation as one commit of its rows and their change entries. */
  private async committed<T>(
    writer: WorkflowChangeWriter | undefined,
    operation: () => Promise<T>,
  ): Promise<T> {
    return await committedWorkflowWrite(writer ?? this.deps.changes, operation)
  }

  /**
   * The run-scoped idempotency ledger (`applied_mutations`, as a port).
   *
   * ABSENT is not "idempotency off". The framework's other half — refusing an
   * advance that names neither a step nor a mutation id — runs regardless, and
   * it is the half that closes POD-730 §6's double-advance. The ledger adds
   * at-most-once for callers that DO mint a delivery id; without it such a
   * caller simply gets today's behaviour for its replay, which for every
   * advance except `retry` is already idempotent in effect.
   */
  private readonly ledger: AdvanceIdempotencyPort | undefined

  actor(caller: WorkflowCaller): WorkflowActor {
    return caller.actor
  }

  async sessionFor(caller: WorkflowCaller): Promise<SessionInfo | undefined> {
    return caller.actor.kind === 'session' && caller.actor.id
      ? await this.deps.session(caller.actor.id)
      : undefined
  }

  scopeRef(scope: z.infer<typeof WorkflowScope>, raw: string | null | undefined): string | null {
    if (scope === 'global') return null
    if (!raw) throw new WorkflowRefusal('invalid', `${scope} workflows require scopeRef`)
    return raw
  }

  /**
   * THE SIXTEEN GUARDS ARE GONE FROM HERE (POD-731).
   *
   * Every authorization question this class used to answer inline — the four
   * scope guards, `canReadWorkflow`, `assertCoordinator`, `checkpoint`'s allowed
   * check, `profileSave`'s inverse guard (gone with the execution profiles,
   * POD-6114), and the three read-shaped branches in
   * `bindings`, `runs` and `runFor` — is now one call into {@link
   * WorkflowAccess}, which takes one decision against a real principal.
   *
   * What survives on this class is the STATE MACHINE and the run arithmetic.
   * That split is deliberate and is the reviewable unit: authorization was the
   * part that was wrong, and moving the state machine in the same diff would
   * have made it impossible to grade against POD-730's oracle. POD-732 does the
   * cutover and the deletion.
   */
  readonly access: WorkflowAccess

  async assertWorkflowRead(caller: WorkflowCaller, workflowId: string): Promise<WorkflowWire> {
    return await this.access.assertWorkflowRead(caller, workflowId)
  }

  async canReadWorkflow(
    caller: WorkflowCaller,
    workflow: WorkflowWire,
    ownership: WorkflowOwnershipPort,
  ): Promise<boolean> {
    return this.access.canReadWorkflow(caller, workflow, ownership)
  }

  async list(input: WorkflowListInput, caller: WorkflowCaller) {
    const workflows = await this.deps.store.listWorkflows(input)
    // Resolve ownership once so every row uses the same per-pass view.
    const ownership = await this.access.ownershipFor(this.access.workflowEntities(workflows))
    const visible: WorkflowWire[] = []
    for (const workflow of workflows) {
      if (await this.canReadWorkflow(caller, workflow, ownership)) visible.push(workflow)
    }
    return await this.memberWorkflows(caller, visible)
  }

  private async memberWorkflows(
    caller: WorkflowCaller,
    workflows: readonly WorkflowWire[],
  ): Promise<WorkflowWire[]> {
    const refs = workflows.flatMap((workflow) =>
      workflow.scope === 'task' && workflow.scopeRef !== null ? [workflow.scopeRef] : [],
    )
    const readable = await this.deps.readableTaskRefs(caller, refs)
    return workflows.filter(
      (workflow) =>
        workflow.scope !== 'task' ||
        (workflow.scopeRef !== null && readable.has(workflow.scopeRef)),
    )
  }

  async get(input: { id: string }, caller: WorkflowCaller) {
    // Both workflow-policy and private-session refusals use the unknown-id answer.
    const workflow = (
      await this.memberWorkflows(caller, [await this.access.assertWorkflowRead(caller, input.id)])
    )[0]
    if (!workflow) throw new WorkflowRefusal('not-found', unknownWorkflow(input.id))
    return {
      workflow,
      revisions: await this.deps.store.listRevisions(input.id),
    }
  }

  /** QUERY, not a mutation — and one of the three read-shaped operator branches
   *  POD-730 pinned for exactly this reason. It returned EVERY binding in the
   *  instance; it now asks the same decision every mutation asks.
   *
   *  The ignored `_input` parameter is gone with `workflowInputs`: it existed
   *  only because the table gave every entry an input schema, and a parameter no
   *  body reads is a parameter a future caller will believe is honoured. */
  async bindings(caller: WorkflowCaller) {
    const all = await this.deps.store.listBindings()
    const visible = await this.access.visibleBindings(
      caller,
      all,
      await this.access.ownershipFor(this.access.bindingEntities(all)),
    )
    const reachable = await this.deps
      .sessionReach(caller)
      .reachable(
        visible
          .filter((binding) => binding.targetKind === 'session')
          .map((binding) => asSessionId(binding.targetId)),
      )
    return visible.filter(
      (binding) => binding.targetKind !== 'session' || reachable.has(asSessionId(binding.targetId)),
    )
  }

  /**
   * The agent profile a run step pinned when its run started (POD-6114), for a
   * spawn that names the run and the step. Null when the step names none, or
   * the run is not one of ours.
   *
   * The snapshot is what launches, not the live profile: editing a profile
   * never changes a run in flight. A step whose profile was missing when the
   * run started refuses rather than launching something it did not name.
   */
  async agentProfileForStep(input: {
    runId: string
    stepId: string
    caller?: WorkflowCaller
  }): Promise<AgentProfileWire | null> {
    // Run and step ids on a spawn are also pass-through metadata from an
    // EXTERNAL coordinator (#285), which the substrate never interprets. An id
    // that names no run here is one of those: it pins nothing. A run that IS
    // ours with no such step is a mistake, and says so.
    const run = await this.deps.store.getRun(input.runId)
    if (!run) return null
    const step = (await this.deps.store.getRunSteps(run.id)).find(
      (candidate) => candidate.stepId === input.stepId,
    )
    if (!step) throw new Error(`workflow run ${run.id} has no step ${input.stepId}`)
    if (!step.agentProfileId) return null
    const profile = step.agentProfileSnapshot
    if (!profile) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `workflow step ${input.stepId} names agent profile ${step.agentProfileId}, which did not exist when the run started`,
      })
    }
    // PLACEMENT AT APPLY (readiness §3.1.4 M5, and the second half of the check
    // `assignStep` makes at write time).
    //
    // BOTH are needed and neither is redundant. A run is long-lived and
    // unattended: the grant that authorized the assignment can be revoked
    // before the step is ever launched, and the snapshot pinned to the step is
    // correct for REPRODUCIBILITY but must never become the model for
    // AUTHORIZATION (POD-730 §4). So the machine is re-checked here, against
    // the current grants, every time work is actually placed.
    if (!input.caller)
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'workflow launch requires an authenticated caller',
      })
    await this.access.assertMayPlaceOn(
      input.caller,
      profile.machineId === null ? null : asMachineId(profile.machineId),
    )
    return profile
  }

  async liveRunForSession(sessionId: SessionId): Promise<WorkflowRunRow | null> {
    const direct = await this.deps.store.findLiveRunForSession(sessionId)
    if (direct) return direct
    const issueId = (await this.deps.readSession(sessionId))?.issueId
    return issueId ? await this.deps.store.findLiveRun('issue', issueId) : null
  }

  /**
   * QUERY, and the second of the three read-shaped operator branches. It
   * returned every run in the INSTANCE for an operator; a session got only its
   * own live run.
   *
   * BOTH SHAPES SURVIVE, and only the authorization changed. The session arm is
   * still the LIVE run and still ignores `includeTerminal` — POD-730 pins that,
   * and widening a session's list to its own completed runs is a change no
   * criterion here asks for. What changed is that each arm now ends at
   * `canSeeRun`, the same decision `runFor` takes, so a run you cannot open is
   * a run you cannot list rather than two rules that could disagree.
   */
  async runs(
    input: {
      includeTerminal?: boolean | undefined
      before?: WorkflowRunCursor | undefined
      limit?: number | undefined
    },
    caller: WorkflowCaller,
  ) {
    if (caller.actor.kind === 'session' && caller.actor.id !== null) {
      const live = await this.liveRunForSession(caller.actor.id)
      if (!live) return []
      const run = await this.toRun(live)
      const ownership = await this.access.ownershipFor(this.access.runEntities([run]))
      return this.access.canSeeRun(caller, run, ownership, await this.access.callerSession(caller))
        ? await this.memberRuns(caller, [run])
        : []
    }
    if (input.includeTerminal) return await this.runHistoryPage(input, caller)
    return await this.visibleRunsOf(await this.deps.store.listRuns(), caller)
  }

  /**
   * One page of the run history, newest first (POD-6209): up to `limit`
   * visible runs before the cursor, which is the last run of the previous page.
   * Visibility is decided per run in memory, so a store page can hold fewer
   * visible runs than it read; the loop reads the next store page until the
   * page is full or the history ends. A short page means there is no more.
   */
  private async runHistoryPage(
    input: { before?: WorkflowRunCursor | undefined; limit?: number | undefined },
    caller: WorkflowCaller,
  ): Promise<WorkflowRunWire[]> {
    const limit = Math.min(RUN_PAGE_MAX, Math.max(1, Math.trunc(input.limit ?? RUN_PAGE_DEFAULT)))
    const page: WorkflowRunWire[] = []
    let before = input.before
    for (;;) {
      const rows = await this.deps.store.listRunsPage({ ...(before ? { before } : {}), limit })
      page.push(...(await this.visibleRunsOf(rows, caller)))
      const last = rows.at(-1)
      if (rows.length < limit || page.length >= limit || !last) break
      before = { startedAt: last.startedAt, id: last.id }
    }
    return page.slice(0, limit)
  }

  private async visibleRunsOf(
    rows: readonly WorkflowRunRow[],
    caller: WorkflowCaller,
  ): Promise<WorkflowRunWire[]> {
    const runs = await Promise.all(rows.map(async (row) => await this.toRun(row)))
    const visible = this.access.visibleRuns(
      caller,
      runs,
      await this.access.ownershipFor(this.access.runEntities(runs)),
      await this.access.callerSession(caller),
    )
    return await this.memberRuns(caller, visible)
  }

  /** Keep required session pointers private, and remove optional pointers to other members. */
  private async memberRuns(
    caller: WorkflowCaller,
    runs: readonly WorkflowRunWire[],
  ): Promise<WorkflowRunWire[]> {
    const reachable = await this.deps
      .sessionReach(caller)
      .reachable(runs.flatMap(workflowRunSessionIds))
    return runs.flatMap((run) => {
      const visible = memberWorkflowRun(run, (id) => reachable.has(id))
      return visible === undefined ? [] : [visible]
    })
  }

  /** A command answer, including an old receipt, as this caller may receive it now. */
  async memberCommandResult(
    caller: WorkflowCaller,
    proc: WorkflowProcName,
    result: unknown,
  ): Promise<unknown> {
    if (proc === 'adopt') {
      const run = (await this.memberRuns(caller, [result as WorkflowRunWire]))[0]
      if (!run) throw new WorkflowRefusal('not-found', NO_RUN)
      return run
    }
    if (proc !== 'checkpoint' && proc !== 'assignStep' && proc !== 'skip' && proc !== 'retry')
      return result
    const packet = result as WorkflowNextActionWire
    // Packet pointers and an older assignment message can hold sessions not present in
    // the embedded run. Resolve them in the same single owner read, never one per field.
    const assigned =
      proc === 'assignStep' ? /^Step assigned to (.+)\.$/.exec(packet.message)?.[1] : undefined
    const ids = [
      ...workflowRunSessionIds(packet.run),
      ...[packet.currentStep, packet.nextStep].flatMap((step) =>
        step?.assignedSessionId ? [step.assignedSessionId] : [],
      ),
      ...(assigned ? [asSessionId(assigned)] : []),
    ]
    const reachable = await this.deps.sessionReach(caller).reachable(ids)
    const reaches = (id: SessionId) => reachable.has(id)
    const run = memberWorkflowRun(packet.run, reaches)
    if (!run) throw new WorkflowRefusal('not-found', NO_RUN)
    return {
      ...packet,
      run,
      currentStep:
        packet.currentStep === null ? null : memberWorkflowStep(packet.currentStep, reaches),
      nextStep: packet.nextStep === null ? null : memberWorkflowStep(packet.nextStep, reaches),
      message: assigned && !reaches(asSessionId(assigned)) ? 'Step assigned.' : packet.message,
    }
  }

  async assertRevisionMatchesStart(
    revision: WorkflowRevisionWire,
    input: { sessionId: SessionId; cwd: string; issueId?: IssueId },
  ): Promise<void> {
    const workflow = await this.deps.store.getWorkflow(revision.workflowId)
    if (!workflow) throw new Error(`workflow revision ${revision.id} lost its workflow`)
    if (workflow.scope === 'global') return
    if (
      workflow.scope === 'repository' &&
      workflow.scopeRef === (await this.deps.repoIdForPath(input.cwd))
    )
      return
    if (
      workflow.scope === 'task' &&
      (workflow.scopeRef === input.sessionId || workflow.scopeRef === input.issueId)
    )
      return
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `workflow revision ${revision.id} is outside the requested start scope`,
    })
  }

  async resolveRevision(input: {
    sessionId: SessionId
    cwd: string
    issueId?: IssueId
    explicitRevisionId?: string
  }): Promise<WorkflowRevisionWire | null> {
    if (input.explicitRevisionId) {
      const revision = await this.deps.store.getRevision(input.explicitRevisionId)
      if (!revision)
        throw new WorkflowRefusal(
          'not-found',
          `unknown workflow revision: ${input.explicitRevisionId}`,
        )
      await this.assertRevisionMatchesStart(revision, input)
      return revision
    }
    const repoId = await this.deps.repoIdForPath(input.cwd)
    const candidates = [
      await this.deps.store.getBinding('session', input.sessionId),
      input.issueId ? await this.deps.store.getBinding('issue', input.issueId) : null,
      repoId ? await this.deps.store.getBinding('repository', repoId) : null,
      await this.deps.store.getBinding('global', globalTargetId()),
    ]
    const binding = candidates.find((candidate) => candidate !== null)
    return binding ? await this.deps.store.getRevision(binding.revisionId) : null
  }

  async prepareStart(input: {
    sessionId: SessionId
    cwd: string
    issueId?: IssueId
    explicitRevisionId?: string
  }): Promise<{ revision: WorkflowRevisionWire; prompt: string } | null> {
    const existing = input.issueId
      ? await this.deps.store.findLiveRun('issue', input.issueId)
      : null
    if (existing) {
      if (input.explicitRevisionId && input.explicitRevisionId !== existing.revisionId)
        throw new WorkflowRefusal(
          'conflict',
          'the issue already has a pinned workflow; adopt a new revision explicitly',
        )
      const revision = await this.deps.store.getRevision(existing.revisionId)
      if (!revision) throw new Error(`workflow run ${existing.id} lost its revision`)
      return { revision, prompt: await this.renderRevisionPrompt(revision) }
    }
    const revision = await this.resolveRevision(input)
    if (!revision) return null
    return { revision, prompt: await this.renderRevisionPrompt(revision) }
  }

  async prepareExistingSession(input: {
    sessionId: SessionId
    issueId?: IssueId
  }): Promise<{ revision: WorkflowRevisionWire; prompt: string } | null> {
    const existing =
      (await this.deps.store.findLiveRunForSession(input.sessionId)) ??
      (input.issueId ? await this.deps.store.findLiveRun('issue', input.issueId) : null)
    if (!existing) return null
    const revision = await this.deps.store.getRevision(existing.revisionId)
    if (!revision) throw new Error(`workflow run ${existing.id} lost its revision`)
    return { revision, prompt: await this.renderRevisionPrompt(revision) }
  }

  async startRun(input: {
    sessionId: SessionId
    cwd: string
    issueId?: IssueId
    revisionId: string
    supersedesRunId?: string
    startStepId?: string
    /** The delegating human, when the caller could resolve one. */
    onBehalfOf?: string | null
  }): Promise<WorkflowRunWire> {
    return await this.committed(undefined, async () => await this.startRunNow(input))
  }

  private async startRunNow(input: {
    sessionId: SessionId
    cwd: string
    issueId?: IssueId
    revisionId: string
    supersedesRunId?: string
    startStepId?: string
    onBehalfOf?: string | null
  }): Promise<WorkflowRunWire> {
    const subjectKind = input.issueId ? 'issue' : 'session'
    const subjectId = input.issueId ?? input.sessionId
    const existing = await this.deps.store.findLiveRun(subjectKind, subjectId)
    if (existing && !input.supersedesRunId) return await this.toRun(existing)
    const revision = await this.deps.store.getRevision(input.revisionId)
    if (!revision)
      throw new WorkflowRefusal('not-found', `unknown workflow revision: ${input.revisionId}`)
    const startPosition = input.startStepId
      ? revision.steps.findIndex((step) => step.id === input.startStepId)
      : 0
    if (input.startStepId && startPosition < 0)
      throw new WorkflowRefusal('invalid', `workflow has no step ${input.startStepId}`)
    const now = this.deps.now()
    const ownerUserId =
      input.onBehalfOf !== undefined
        ? input.onBehalfOf
        : this.access.owner({
            actor: { kind: 'session', id: input.sessionId },
          })
    if (ownerUserId === null)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'workflow run has no live owner',
      })
    const run: WorkflowRunRow = {
      id: `wrun_${randomUUID()}`,
      subjectKind,
      subjectId,
      coordinatorSessionId: input.sessionId,
      revisionId: revision.id,
      status: 'active',
      supersedesRunId: input.supersedesRunId ?? null,
      startedAt: now,
      completedAt: null,
      ownerUserId: asUserId(ownerUserId),
    }
    await this.deps.store.insertRun({
      run,
      steps: await Promise.all(
        revision.steps.map(async (step) => {
          // Pinned by id; a ref that names no profile is kept as written, so
          // the step reports it as unavailable instead of silently running
          // with no profile.
          const profile = step.agentProfile ? await this.deps.agentProfile(step.agentProfile) : null
          return { ...step, profileId: profile?.id ?? step.agentProfile ?? null, profile }
        }),
      ),
    })
    if (input.startStepId && startPosition > 0) {
      const steps = await this.deps.store.getRunSteps(run.id)
      for (const step of steps.filter((candidate) => candidate.position < startPosition)) {
        await this.deps.store.updateStep({
          runId: run.id,
          stepId: step.stepId,
          status: 'skipped',
          assignedSessionId: null,
          summary: 'Skipped when adopting workflow',
          evidence: { summary: '', tests: [], artifacts: [] },
          observation: null,
          warnings: [],
          startedAt: null,
          completedAt: now,
        })
      }
    }
    await this.deps.store.appendEvent({
      workflowId: revision.workflowId,
      runId: run.id,
      kind: input.supersedesRunId ? 'workflow.run_adopted' : 'workflow.run_started',
      actor: { kind: 'session', id: input.sessionId },
      // ADR 9 D5 A3's attribution PAIR, now on both paths (POD-732 closes
      // POD-730 §9's remaining artefact).
      //
      // POD-731 recorded `null` here for the session-start path and said why:
      // the path takes no caller, and inventing a human would be a lie in an
      // audit trail. That reasoning is inherited, not overturned — what changed
      // is that the human is no longer invented. It is RESOLVED, through the
      // one seam every other apply resolves it through
      // (`WorkflowAccess.onBehalfOf` → `workflowPrincipal`), for the actor this
      // event already names: the session the run belongs to. The answer is the
      // delegation that session runs under — `SINGLE_USER_HUMAN` today,
      // POD-1075's delegation record the day it lands, with nothing here to
      // change.
      //
      // An EXPLICIT `onBehalfOf` still wins and is not re-derived: `adopt`
      // resolved its human from a real caller, and `null` from a caller means
      // REVOKED (A1). Re-resolving that to a live human would be the one
      // substitution this must never make, which is why the test is
      // `!== undefined` and not a truthiness check.
      onBehalfOf:
        input.onBehalfOf !== undefined
          ? input.onBehalfOf
          : this.access.onBehalfOf({
              actor: { kind: 'session', id: input.sessionId },
            }),
      payload: {
        revisionId: revision.id,
        subjectKind,
        subjectId,
        startStepId: input.startStepId,
      },
      now,
    })
    const inserted = await this.deps.store.getRun(run.id)
    if (!inserted) throw new Error(`workflow run ${run.id} was not persisted`)
    return await this.toRun(inserted)
  }

  async toRun(row: WorkflowRunRow): Promise<WorkflowRunWire> {
    const revision = await this.deps.store.getRevision(row.revisionId)
    if (!revision) throw new Error(`workflow run ${row.id} lost revision ${row.revisionId}`)
    return {
      id: row.id,
      subjectKind: row.subjectKind,
      subjectId: row.subjectId,
      coordinatorSessionId: row.coordinatorSessionId,
      revision,
      status: row.status,
      supersedesRunId: row.supersedesRunId,
      steps: await this.deps.store.getRunSteps(row.id),
      // The attribution PAIR for every recorded act on this run (readiness
      // §3.1.3 A3). Projected HERE, at the one place a run becomes a wire, so
      // the surfaces that display it cannot diverge on where it came from — and
      // so it can never be supplied by a caller.
      history: await this.deps.store.listRunEvents(row.id),
      startedAt: row.startedAt,
      completedAt: row.completedAt,
    }
  }

  private async workflowRunFor(
    caller: WorkflowCaller,
    requested?: string,
  ): Promise<WorkflowRunWire> {
    const row = requested
      ? await this.deps.store.getRun(requested)
      : caller.actor.id
        ? await this.liveRunForSession(caller.actor.id)
        : null
    // THE CONSISTENT-ERROR RULE, by construction (ADR 3 Amendment 1 D20.2).
    //
    // An unknown run id and a run the principal may not see leave by the SAME
    // throw with the SAME message. POD-730 §10 pinned these as two outcomes —
    // `no active workflow run for this session` against `workflow run is
    // outside this session` — the second of which confirms the run exists.
    // There is now one site and one string, so they cannot drift back apart.
    if (!row) throw new WorkflowRefusal('not-found', NO_RUN)
    const run = await this.toRun(row)
    const ownership = await this.access.ownershipFor(this.access.runEntities([run]))
    if (!this.access.canSeeRun(caller, run, ownership, await this.access.callerSession(caller)))
      throw new WorkflowRefusal('not-found', NO_RUN)
    return run
  }

  async runFor(caller: WorkflowCaller, requested?: string): Promise<WorkflowRunWire> {
    const run = await this.workflowRunFor(caller, requested)
    // A workflow grant or admin role never grants private execution reach. Keep the
    // raw run for handlers: optional pointers are needed to preserve assignments on write.
    const reachable = await this.deps.sessionReach(caller).reachable(requiredRunSessionIds(run))
    if (!mayReadWorkflowRun(run, (id) => reachable.has(id)))
      throw new WorkflowRefusal('not-found', NO_RUN)
    return run
  }

  async status(input: { runId?: string | undefined }, caller: WorkflowCaller) {
    const run = (await this.memberRuns(caller, [await this.workflowRunFor(caller, input.runId)]))[0]
    if (!run) throw new WorkflowRefusal('not-found', NO_RUN)
    return run
  }

  async prime(caller: WorkflowCaller): Promise<string> {
    if (!caller.actor.id) return 'No workflow is attached to this operator context.'
    const row = await this.liveRunForSession(caller.actor.id)
    if (!row) return 'No workflow is attached to this session.'
    return await this.renderRunPrime(await this.toRun(row), caller.actor.id)
  }

  currentStep(run: WorkflowRunWire): WorkflowRunStepWire | null {
    return (
      run.steps.find((step) => step.status === 'active' || step.status === 'blocked') ??
      run.steps.find((step) => step.status === 'pending') ??
      null
    )
  }

  async nextPacket(
    runId: string,
    message: string,
    warnings: string[] = [],
  ): Promise<WorkflowNextActionWire> {
    const row = await this.deps.store.getRun(runId)
    if (!row) throw new Error(`workflow run ${runId} disappeared`)
    const run = await this.toRun(row)
    const current = this.currentStep(run)
    return { run, currentStep: current, nextStep: current, message, warnings }
  }

  async observationWarningsForRun(
    run: WorkflowRunWire,
    step: WorkflowRunStepWire,
    caller: WorkflowCaller,
    status: 'active' | 'blocked' | 'complete',
    observation: GitObservation | null,
  ): Promise<string[]> {
    const warnings: string[] = []
    const session = caller.actor.id ? await this.deps.session(caller.actor.id) : undefined
    const profile = step.agentProfileSnapshot
    if (step.agentProfileId && !profile) {
      warnings.push(`agent profile ${step.agentProfileId} is unavailable`)
    }
    if (profile && session) {
      const harnesses = profile.candidates.map((candidate) => candidate.harness)
      if (harnesses.length > 0 && !harnesses.some((harness) => harness === session.agentKind)) {
        warnings.push(
          `expected agent profile ${profile.name} (${harnesses.join(' or ')}), used ${session.agentKind}`,
        )
      }
      if (profile.machineId && profile.machineId !== session.machineId) {
        warnings.push(
          `expected machine ${profile.machineId}, used ${session.machineId ?? 'unknown'}`,
        )
      }
    }
    if (status === 'complete' && observation?.dirty === true) {
      warnings.push('step completed with uncommitted worktree changes')
    }
    if (run.subjectKind === 'issue') {
      const issue = await this.deps.issue(asIssueId(run.subjectId))
      if (
        issue?.worktreePath &&
        observation?.worktree &&
        !machinePathsEqual(issue.worktreePath, observation.worktree)
      ) {
        warnings.push(
          `expected issue worktree ${issue.worktreePath}, observed ${observation.worktree}`,
        )
      }
    }
    return warnings
  }

  /**
   * THE ONE DOOR to the eleven (POD-732).
   *
   * ELEVEN SHIMS AND A SECOND DISPATCHER BECAME THIS. POD-731 left
   * `create/revise/…/adopt` as three-line methods plus `dispatch`, a
   * name-keyed reflective call over `workflowInputs`; both are deleted here.
   * Every transport — tRPC (`modules/workflows/trpc.ts`), the relay
   * (`relay.ts`), and POD-730's oracle — now enters through this single
   * function, so "which validation ran" and "did the ledger get consulted" have
   * one answer instead of one per entry point.
   *
   * WHAT IT DOES NOT DO is decide anything. It builds the handler context and
   * hands the framework its ledger; validation is the CONTRACT's, authorization
   * is `WorkflowAccess`'s, and idempotency is the framework's. The ledger is
   * private to this class precisely so that a transport cannot supply a second
   * one: there is exactly one, wired at the composition root.
   *
   * THE INPUT IS ALWAYS PARSED. POD-731 carried a `validated: true` door for
   * the shims, on the reasoning that re-parsing would turn the oracle's
   * hand-built objects into ZodErrors and hide real behaviour changes. Measured
   * rather than assumed: the oracle drives this method WITH the parse and stays
   * green, because every domain error it pins (`task workflows require
   * scopeRef`, the unknown-id convergences) is thrown by a handler for input the
   * schema ACCEPTS. So the unvalidated door is gone rather than inherited — an
   * escape hatch that exists is one a future caller will use.
   */
  execute<N extends WorkflowProcName>(
    caller: WorkflowCaller,
    proc: N,
    rawInput: unknown,
    opts: {
      /** The command's writer: the operation's rows and their change entries
       *  commit on it (POD-6676), and so does an advance's coordinator notice
       *  (POD-8188). Absent: the service's own. */
      writer?: WorkflowCommandWriter
    } = {},
  ): ReturnType<(typeof WORKFLOW_COMMANDS)[N]['handler']> {
    const ctx: WorkflowHandlerContext = {
      caller,
      deps: this.deps,
      access: this.access,
      engine: this,
      ...(opts.writer ? { writer: opts.writer } : {}),
    }
    return this.committed(
      opts.writer,
      async () =>
        await this.memberCommandResult(
          caller,
          proc,
          await dispatchWorkflowCommand(
            proc,
            ctx,
            rawInput,
            this.ledger ? { ledger: this.ledger } : {},
          ),
        ),
    ) as ReturnType<(typeof WORKFLOW_COMMANDS)[N]['handler']>
  }

  /**
   * MAKE A TARGET RUN A REVISION: `records.workflowBinding.edit` (POD-6676),
   * which replaced `workflows.assign`. Its checks are assign's, unchanged.
   */
  async assign(
    caller: WorkflowCaller,
    input: { targetKind: WorkflowBindingTarget; targetId: string; revisionId: string },
    writer?: WorkflowChangeWriter,
  ): Promise<WorkflowBindingWire> {
    const ctx: WorkflowHandlerContext = {
      caller,
      deps: this.deps,
      access: this.access,
      engine: this,
    }
    return await this.committed(writer, async () => await assignHandler(ctx, input))
  }

  /**
   * THE TARGET CHECK of a workflow write, for the sync write entry point
   * (POD-6418, ADR 12 D2 step 4): may this caller write the record the input
   * names, decided NOW, before the handler and before the dedup, so a replay is
   * refused once a grant or a delegation is gone.
   *
   * It is not a second statement of the rules. It asks the same
   * {@link WorkflowAccess} decisions the handler asks, on the record the command
   * acts on: a definition's write for `revise` and `publish`, the source's read
   * for `fork` and `assign`, the run's visibility for the five advances. `create`
   * names no existing record: it is decided by the role, and its scope by the
   * handler. The handler still runs every check it always ran; this one only
   * moves the refusal in front of everything else.
   *
   * The refusal when the decision is no, with its words (a missing record and an
   * invisible one alike: ADR 3 Amendment 1 D20.2); `undefined` when the write
   * may go ahead. Any other failure propagates.
   */
  async targetRefusal(
    caller: WorkflowCaller,
    proc: WorkflowProcName | 'assign',
    input: unknown,
  ): Promise<WorkflowRefusal | undefined> {
    const named = (input ?? {}) as { workflowId?: string; revisionId?: string; runId?: string }
    const sourceOf = async (): Promise<string> => {
      const revisionId = named.revisionId ?? ''
      const revision = await this.deps.store.getRevision(revisionId)
      if (!revision) throw new WorkflowRefusal('not-found', unknownRevision(revisionId))
      return revision.workflowId
    }
    try {
      switch (proc) {
        case 'create':
          return undefined
        case 'revise':
          await this.access.assertWorkflowWrite(caller, named.workflowId ?? '')
          return undefined
        case 'publish':
          await this.access.assertWorkflowWrite(caller, await sourceOf())
          return undefined
        case 'fork':
        case 'assign':
          await this.access.assertWorkflowRead(caller, await sourceOf())
          return undefined
        case 'checkpoint':
        case 'assignStep':
        case 'skip':
        case 'retry':
        case 'adopt':
          await this.runFor(caller, named.runId)
          return undefined
      }
    } catch (error) {
      if (error instanceof WorkflowRefusal) return error
      throw error
    }
  }

  async renderRevisionPrompt(revision: WorkflowRevisionWire): Promise<string> {
    const workflow = await this.deps.store.getWorkflow(revision.workflowId)
    const heading = workflow?.name ?? revision.workflowId
    const steps = revision.steps.length
      ? `\n\nOrdered steps:\n${revision.steps
          .map(
            (step, index) =>
              `${index + 1}. ${step.title}${step.instructions ? ` — ${step.instructions}` : ''}`,
          )
          .join('\n')}`
      : ''
    return [
      `# Podium workflow: ${heading} (revision ${revision.version})`,
      revision.instructions,
      steps,
      '',
      'Follow this workflow while completing the task. Run `podium workflow prime` for current context and use `podium workflow checkpoint` to report progress.',
    ]
      .filter(Boolean)
      .join('\n\n')
  }

  async renderRunPrime(run: WorkflowRunWire, sessionId: SessionId): Promise<string> {
    const workflow = await this.deps.store.getWorkflow(run.revision.workflowId)
    const current = this.currentStep(run)
    const role =
      run.coordinatorSessionId === sessionId
        ? 'coordinator'
        : run.steps.some((step) => step.assignedSessionId === sessionId)
          ? 'assigned worker'
          : 'issue participant'
    const stepText = current
      ? [
          `Current step: ${current.title} [${current.status}]`,
          current.instructions,
          current.completionGuidance ? `Completion: ${current.completionGuidance}` : '',
          current.agentProfileSnapshot
            ? `Agent profile: ${current.agentProfileSnapshot.name}${describeCandidates(current.agentProfileSnapshot)}`
            : current.agentProfileId
              ? `Agent profile unavailable: ${current.agentProfileId}`
              : '',
        ]
          .filter(Boolean)
          .join('\n')
      : run.status === 'complete'
        ? 'Workflow complete.'
        : 'This prompt-only workflow has no structured steps.'
    const delegation =
      role === 'coordinator' && run.subjectKind === 'issue' && current?.agentProfileSnapshot
        ? [
            `Delegate this step with: podium agent spawn --issue ${run.subjectId} --prompt "<task>" --workflow-run-id ${run.id} --workflow-step-id ${current.stepId} (it starts from the step's agent profile)`,
            `Then assign the returned child: podium workflow assign-step ${current.stepId} <child-session-id> --run ${run.id}`,
          ].join('\n')
        : ''
    return [
      `# Workflow ${workflow?.name ?? run.revision.workflowId} · revision ${run.revision.version}`,
      `Run: ${run.id} · role: ${role} · status: ${run.status}`,
      run.revision.instructions,
      stepText,
      delegation,
      'Checkpointing is advisory for behavioral/Git rules; Podium records actual session/worktree evidence and returns the next step.',
    ]
      .filter(Boolean)
      .join('\n\n')
  }
}
