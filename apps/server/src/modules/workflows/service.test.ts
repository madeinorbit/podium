import { WORKFLOW_CONTRACTS } from '@podium/commands'
import { asIssueId, asMachineId, asSessionId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import type { SessionStore } from '../../store'
import { openTestStore } from '../../test-support/open-test-store'
import { type WorkflowCaller, WorkflowService } from './service'
import { type DrivenWorkflowService, driveWorkflows } from './test-support'

const operator: WorkflowCaller = {
  actor: { kind: 'operator', id: null },
  protectedWrite: true,
}
const agent = (sessionId: string, issueId = 'issue-1'): WorkflowCaller => ({
  actor: { kind: 'session', id: asSessionId(sessionId) },
  capability: {
    workspaceId: SELF_HOSTED_WORKSPACE_ID,
    role: 'worker',
    scope: { kind: 'subtree', rootId: asIssueId(issueId) },
    actorSessionId: asSessionId(sessionId),
  },
})

describe('WorkflowService', () => {
  let store: SessionStore
  // POD-732: the eleven shims are deleted; the suite drives `execute` through
  // the argument-order adapter. See `test-support.ts`.
  let service: DrivenWorkflowService
  let notices: Array<{ sessionId: string; text: string }>
  const sessions = new Map([
    [
      's1',
      {
        sessionId: asSessionId('s1'),
        cwd: '/repo/wt',
        issueId: asIssueId('issue-1'),
        agentKind: 'claude-code',
        machineId: asMachineId('m1'),
      },
    ],
    [
      's2',
      {
        sessionId: asSessionId('s2'),
        cwd: '/repo/wt',
        issueId: asIssueId('issue-1'),
        agentKind: 'codex',
        machineId: asMachineId('m1'),
      },
    ],
  ])

  beforeEach(async () => {
    store = await openTestStore(':memory:')
    notices = []
    service = driveWorkflows(
      new WorkflowService({
        store: store.workflows,
        readableTaskRefs: async (_caller, refs) => new Set(refs),
        sessionReach: () => ({ reachable: async (ids) => new Set(ids) }),
        now: () => '2026-07-13T12:00:00.000Z',
        session: async (id) => sessions.get(id),
        readSession: async (id) => sessions.get(id),
        issue: (id) =>
          id === 'issue-1'
            ? { id, repoId: 'repo-1', repoPath: '/repo', worktreePath: '/repo/wt' }
            : undefined,
        repoIdForPath: async () => 'repo-1',
        agentProfile: async (ref) =>
          (await store.agentProfiles.get(ref)) ?? (await store.agentProfiles.getByName(ref)),
        notifyCoordinator: async (sessionId, text) => {
          notices.push({ sessionId, text })
        },
      }),
    )
  })

  afterEach(() => store.close())

  it.each([
    ['/repo/wt', '/repo/wt', '/repo/other'],
    [String.raw`C:\repo\wt`, 'c:/REPO/wt', 'C:/repo/other'],
  ])('machine paths: workflow observations match worktree %s', async (worktree, reported, other) => {
    const scoped = driveWorkflows(
      new WorkflowService({
        store: store.workflows,
        readableTaskRefs: async (_caller, refs) => new Set(refs),
        sessionReach: () => ({ reachable: async (ids) => new Set(ids) }),
        now: () => '2026-07-13T12:00:00.000Z',
        session: async (id) => sessions.get(id),
        readSession: async (id) => sessions.get(id),
        issue: (id) => ({ id, repoId: 'repo-1', repoPath: '/repo', worktreePath: worktree }),
        repoIdForPath: async () => 'repo-1',
        agentProfile: async () => null,
      }),
    )
    const created = await scoped.create(
      {
        name: 'Path observation',
        description: '',
        scope: 'global',
        instructions: '',
        steps: [{ id: 'work', title: 'Work', instructions: '', completionGuidance: '' }],
      },
      operator,
    )
    const run = await scoped.startRun({
      sessionId: asSessionId('s1'),
      cwd: worktree,
      issueId: asIssueId('issue-1'),
      revisionId: created.revision.id,
    })
    const step = run.steps[0]!
    const observation = {
      cwd: reported,
      worktree: reported,
      branch: 'feature',
      head: 'abc123',
      dirty: false,
      ahead: 0,
      behind: 0,
      observedAt: '2026-07-13T12:00:00.000Z',
    }
    expect(
      await scoped.observationWarningsForRun(run, step, operator, 'complete', observation),
    ).toEqual([])
    expect(
      await scoped.observationWarningsForRun(run, step, operator, 'complete', {
        ...observation,
        worktree: other,
      }),
    ).toEqual([`expected issue worktree ${worktree}, observed ${other}`])
  })

  it('stores immutable revisions and resolves one exact binding by task → repo → global', async () => {
    const global = await service.create(
      { name: 'Global', description: '', scope: 'global', instructions: 'global rules', steps: [] },
      operator,
    )
    const repo = await service.create(
      {
        name: 'Repo',
        description: '',
        scope: 'repository',
        scopeRef: 'repo-1',
        instructions: 'repo rules',
        steps: [],
      },
      operator,
    )
    const task = await service.create(
      {
        name: 'Task',
        description: '',
        scope: 'task',
        scopeRef: 'issue-1',
        instructions: 'task rules',
        steps: [],
      },
      operator,
    )
    await service.publish({ revisionId: global.revision.id }, operator)
    await service.publish({ revisionId: repo.revision.id }, operator)
    await service.assign(
      { targetKind: 'global', targetId: '', revisionId: global.revision.id },
      operator,
    )
    await service.assign(
      { targetKind: 'repository', targetId: 'repo-1', revisionId: repo.revision.id },
      operator,
    )
    await service.assign(
      { targetKind: 'issue', targetId: 'issue-1', revisionId: task.revision.id },
      operator,
    )

    expect(
      (
        await service.resolveRevision({
          sessionId: asSessionId('s1'),
          cwd: '/repo/wt',
          issueId: asIssueId('issue-1'),
        })
      )?.id,
    ).toBe(task.revision.id)

    const revised = await service.revise(
      { workflowId: task.workflow.id, instructions: 'new task rules', steps: [] },
      agent('s1'),
    )
    expect(revised.version).toBe(2)
    expect((await store.workflows.getRevision(task.revision.id))?.instructions).toBe('task rules')
    // The binding points at an exact revision; editing never changes unstarted tasks silently.
    expect(
      (
        await service.resolveRevision({
          sessionId: asSessionId('s1'),
          cwd: '/repo/wt',
          issueId: asIssueId('issue-1'),
        })
      )?.id,
    ).toBe(task.revision.id)
  })

  it('requires approval authority for agent global publication/default changes', async () => {
    // POD-731: the global-scope hole is closed, so the SETUP changes — an agent
    // can no longer create the global workflow this case needs. The brake it
    // asserts is unchanged and now covers create as well as publish.
    await expect(
      service.create(
        { name: 'Candidate', description: '', scope: 'global', instructions: 'rules', steps: [] },
        agent('s1'),
      ),
    ).rejects.toThrow('approval required')
    const created = await service.create(
      { name: 'Candidate', description: '', scope: 'global', instructions: 'rules', steps: [] },
      operator,
    )
    await expect(service.publish({ revisionId: created.revision.id }, agent('s1'))).rejects.toThrow(
      'approval required',
    )
    await expect(
      service.assign(
        { targetKind: 'global', targetId: '', revisionId: created.revision.id },
        agent('s1'),
      ),
    ).rejects.toThrow('approval required')
    expect(
      (await service.publish({ revisionId: created.revision.id }, operator)).publishedAt,
    ).not.toBeNull()
  })
  it('filters task-scoped workflow reads and bindings at the agent boundary', async () => {
    const own = await service.create(
      {
        name: 'Own task',
        description: '',
        scope: 'task',
        scopeRef: 'issue-1',
        instructions: '',
        steps: [],
      },
      operator,
    )
    const other = await service.create(
      {
        name: 'Other task',
        description: '',
        scope: 'task',
        scopeRef: 'issue-other',
        instructions: '',
        steps: [],
      },
      operator,
    )
    await service.assign(
      { targetKind: 'issue', targetId: 'issue-1', revisionId: own.revision.id },
      operator,
    )
    await service.assign(
      { targetKind: 'issue', targetId: 'issue-other', revisionId: other.revision.id },
      operator,
    )
    expect((await service.list({}, agent('s1'))).map((workflow) => workflow.id)).toContain(
      own.workflow.id,
    )
    expect((await service.list({}, agent('s1'))).map((workflow) => workflow.id)).not.toContain(
      other.workflow.id,
    )
    // POD-731 CONVERGENCE (ADR 3 Amendment 1 D20.2): an invisible workflow id
    // fails identically to an unknown one.
    await expect(service.get({ id: other.workflow.id }, agent('s1'))).rejects.toThrow(
      'unknown workflow',
    )
    expect(await service.bindings(agent('s1'))).toMatchObject([
      { targetKind: 'issue', targetId: 'issue-1' },
    ])
    await expect(
      service.assign(
        { targetKind: 'issue', targetId: 'issue-1', revisionId: other.revision.id },
        agent('s1'),
      ),
      // POD-731 CONVERGENCE (D20.2): a revision id no longer confirms existence.
    ).rejects.toThrow('unknown workflow revision')
  })

  it('reports an unavailable agent profile in prime and checkpoint responses', async () => {
    const created = await service.create(
      {
        name: 'Missing profile',
        description: '',
        scope: 'task',
        scopeRef: 'issue-1',
        instructions: '',
        steps: [
          {
            id: 'review',
            title: 'Review',
            instructions: '',
            completionGuidance: '',
            agentProfile: 'profile-missing',
          },
        ],
      },
      operator,
    )
    const run = await service.startRun({
      sessionId: asSessionId('s1'),
      cwd: '/repo/wt',
      issueId: asIssueId('issue-1'),
      revisionId: created.revision.id,
    })
    expect(await service.prime(agent('s1'))).toContain('Agent profile unavailable: profile-missing')
    // POD-731: an advance against a stepped run must name its step or carry a
    // mutation id, so an unnamed delivery cannot be told apart from a duplicate.
    const checkpoint = await service.checkpoint(
      {
        runId: run.id,
        stepId: 'review',
        status: 'active',
        summary: '',
        evidence: { summary: '', tests: [], artifacts: [] },
      },
      agent('s1'),
    )
    expect(checkpoint.warnings).toContain('agent profile profile-missing is unavailable')
  })

  it('checkpoints linear steps, records observations, and tells the coordinator what is next', async () => {
    // The seeded `review` agent profile (POD-6107): codex, then claude-code.
    const profile = (await store.agentProfiles.getByName('review'))!
    const created = await service.create(
      {
        name: 'Build',
        description: '',
        scope: 'task',
        scopeRef: 'issue-1',
        instructions: 'Drive it through completion.',
        steps: [
          {
            id: 'implement',
            title: 'Implement',
            instructions: 'Build it',
            completionGuidance: 'Tests pass',
          },
          {
            id: 'review',
            title: 'Review',
            instructions: 'Review it',
            completionGuidance: 'Findings resolved',
            agentProfile: 'review',
          },
        ],
      },
      operator,
    )
    const run = await service.startRun({
      sessionId: asSessionId('s1'),
      cwd: '/repo/wt',
      issueId: asIssueId('issue-1'),
      revisionId: created.revision.id,
    })
    const pinned = { id: profile.id, candidates: profile.candidates }
    expect(
      await service.agentProfileForStep({ caller: operator, runId: run.id, stepId: 'review' }),
    ).toMatchObject(pinned)
    // Editing the live profile never changes the run in flight.
    await store.agentProfiles.update({
      ...profile,
      machineId: null,
      candidates: [{ harness: 'claude-code', model: 'claude-fable-5', effort: 'high' }],
      actor: 'operator',
      now: '2026-07-13T12:30:00.000Z',
    })
    expect(
      await service.agentProfileForStep({ caller: operator, runId: run.id, stepId: 'review' }),
    ).toMatchObject(pinned)
    const first = await service.checkpoint(
      {
        runId: run.id,
        stepId: 'implement',
        status: 'complete',
        summary: 'implemented',
        evidence: { summary: 'done', tests: ['bun test: pass'], artifacts: ['abc123'] },
        observation: {
          cwd: '/repo/wt',
          worktree: '/repo/wt',
          branch: 'feature',
          head: 'abc123',
          dirty: true,
          ahead: 1,
          behind: 0,
          observedAt: '2026-07-13T12:00:00.000Z',
        },
      },
      agent('s1'),
    )
    expect(first.message).toBe('Step complete. Next: Review')
    expect(first.warnings).toContain('step completed with uncommitted worktree changes')
    expect(first.nextStep?.stepId).toBe('review')
    expect((await service.runs({}, operator)).map((item) => item.id)).toEqual([run.id])
    expect(await service.renderRunPrime(first.run, asSessionId('s1'))).toContain(
      `podium agent spawn --issue issue-1 --prompt "<task>" --workflow-run-id ${run.id} --workflow-step-id review (it starts from the step's agent profile)`,
    )
    expect(await service.renderRunPrime(first.run, asSessionId('s1'))).toContain(
      'Agent profile: review (codex/auto/high, then claude-code/auto/high)',
    )
    expect(await service.renderRunPrime(first.run, asSessionId('s1'))).toContain(
      `podium workflow assign-step review <child-session-id> --run ${run.id}`,
    )

    await service.assignStep(
      { runId: run.id, stepId: 'review', sessionId: asSessionId('s2') },
      agent('s1'),
    )
    const completed = await service.checkpoint(
      {
        runId: run.id,
        stepId: 'review',
        status: 'complete',
        summary: 'reviewed',
        evidence: { summary: '', tests: [], artifacts: [] },
      },
      agent('s2'),
    )
    expect(completed.run.status).toBe('complete')
    expect(completed.message).toBe('Workflow complete.')
    expect(notices).toEqual([
      { sessionId: asSessionId('s1'), text: 'Workflow step "Review" complete: reviewed' },
    ])
    expect(await service.runs({}, operator)).toEqual([])
    expect(await service.runs({ includeTerminal: true }, operator)).toHaveLength(1)
  })

  it('pages the run history newest first and fills a page past runs the caller cannot see (POD-6209)', async () => {
    const created = await service.create(
      { name: 'History', description: '', scope: 'global', instructions: '', steps: [] },
      operator,
    )
    const live = await service.startRun({
      sessionId: asSessionId('s1'),
      cwd: '/repo/wt',
      issueId: asIssueId('issue-1'),
      revisionId: created.revision.id,
    })
    const template = (await store.workflows.getRun(live.id))!
    for (const day of [1, 2, 3, 4]) {
      await store.workflows.insertRun({
        run: {
          ...template,
          id: `h${day}`,
          subjectId: `issue-h${day}`,
          status: 'complete',
          startedAt: `2026-07-0${day}T00:00:00.000Z`,
        },
        steps: [],
      })
    }
    const ids = async (input: Parameters<typeof service.runs>[0]) =>
      (await service.runs({ includeTerminal: true, ...input }, operator)).map((run) => run.id)

    expect(await ids({})).toEqual([live.id, 'h4', 'h3', 'h2', 'h1'])
    expect(await ids({ limit: 2 })).toEqual([live.id, 'h4'])
    expect(
      await ids({ limit: 2, before: { startedAt: '2026-07-04T00:00:00.000Z', id: 'h4' } }),
    ).toEqual(['h3', 'h2'])
    // The live listing is not paged.
    expect(await ids({ includeTerminal: false, limit: 1 })).toEqual([live.id])

    // A store page whose runs the caller cannot see is skipped, and the next
    // store page fills the answer: the page is short only at the end.
    const hidden = new Set([live.id, 'h4', 'h3'])
    const visibleRuns = service.access.visibleRuns.bind(service.access)
    service.access.visibleRuns = (caller, runs, ownership, callerSession) =>
      visibleRuns(caller, runs, ownership, callerSession).filter((run) => !hidden.has(run.id))
    expect(await ids({ limit: 2 })).toEqual(['h2', 'h1'])
    expect(
      await ids({ limit: 2, before: { startedAt: '2026-07-02T00:00:00.000Z', id: 'h2' } }),
    ).toEqual(['h1'])
  })

  it('keeps later issue sessions on the active run revision until explicit adoption', async () => {
    const created = await service.create(
      {
        name: 'Pinned issue workflow',
        description: '',
        scope: 'task',
        scopeRef: 'issue-1',
        instructions: 'version one',
        steps: [{ id: 'build', title: 'Build', instructions: '', completionGuidance: '' }],
      },
      operator,
    )
    const run = await service.startRun({
      sessionId: asSessionId('s1'),
      cwd: '/repo/wt',
      issueId: asIssueId('issue-1'),
      revisionId: created.revision.id,
    })
    const revised = await service.revise(
      {
        workflowId: created.workflow.id,
        instructions: 'version two',
        steps: [{ id: 'build', title: 'Build', instructions: '', completionGuidance: '' }],
      },
      agent('s1'),
    )

    const prepared = await service.prepareStart({
      sessionId: asSessionId('s2'),
      cwd: '/repo/wt',
      issueId: asIssueId('issue-1'),
    })
    expect(prepared?.revision.id).toBe(created.revision.id)
    expect(prepared?.prompt).toContain('version one')
    const rehydrated = await service.prepareExistingSession({
      sessionId: asSessionId('s1'),
      issueId: asIssueId('issue-1'),
    })
    expect(rehydrated?.revision.id).toBe(created.revision.id)
    expect(rehydrated?.prompt).toContain('version one')
    expect(rehydrated?.prompt).not.toContain('version two')
    expect(await service.prime(agent('s2'))).toContain('role: issue participant')
    expect((await service.status({}, agent('s2'))).id).toBe(run.id)
    await expect(
      service.checkpoint(
        {
          runId: run.id,
          stepId: 'build',
          status: 'active',
          summary: '',
          evidence: { summary: '', tests: [], artifacts: [] },
        },
        agent('s2'),
      ),
    ).rejects.toThrow('not assigned')
    await expect(
      service.prepareStart({
        sessionId: asSessionId('s2'),
        cwd: '/repo/wt',
        issueId: asIssueId('issue-1'),
        explicitRevisionId: revised.id,
      }),
    ).rejects.toThrow('adopt a new revision explicitly')
  })

  it('validates adoption completely before superseding the live run', async () => {
    const created = await service.create(
      {
        name: 'Safe adoption',
        description: '',
        scope: 'task',
        scopeRef: 'issue-1',
        instructions: '',
        steps: [{ id: 'build', title: 'Build', instructions: '', completionGuidance: '' }],
      },
      operator,
    )
    const run = await service.startRun({
      sessionId: asSessionId('s1'),
      cwd: '/repo/wt',
      issueId: asIssueId('issue-1'),
      revisionId: created.revision.id,
    })
    await expect(service.adopt({ revisionId: 'missing' }, agent('s1'))).rejects.toThrow(
      'unknown workflow revision',
    )
    expect((await store.workflows.getRun(run.id))?.status).toBe('active')
    await expect(
      service.adopt({ revisionId: created.revision.id, startStepId: 'missing' }, agent('s1')),
    ).rejects.toThrow('workflow has no step missing')
    expect((await store.workflows.getRun(run.id))?.status).toBe('active')
  })

  it('rejects duplicate step ids', async () => {
    expect(() =>
      WORKFLOW_CONTRACTS.create.input.parse({
        name: 'Invalid steps',
        scope: 'global',
        steps: [
          { id: 'same', title: 'One' },
          { id: 'same', title: 'Two' },
        ],
      }),
    ).toThrow('duplicate workflow step id')
  })

  it('adopts a new revision explicitly and preserves the superseded run', async () => {
    const created = await service.create(
      {
        name: 'Adoptable',
        description: '',
        scope: 'task',
        scopeRef: 'issue-1',
        instructions: 'v1',
        steps: [
          { id: 'research', title: 'Research', instructions: '', completionGuidance: '' },
          { id: 'build', title: 'Build', instructions: '', completionGuidance: '' },
        ],
      },
      operator,
    )
    const first = await service.startRun({
      sessionId: asSessionId('s1'),
      cwd: '/repo/wt',
      issueId: asIssueId('issue-1'),
      revisionId: created.revision.id,
    })
    const secondRevision = await service.revise(
      {
        workflowId: created.workflow.id,
        instructions: 'v2',
        steps: [
          { id: 'research', title: 'Research', instructions: '', completionGuidance: '' },
          { id: 'build', title: 'Build', instructions: 'new', completionGuidance: '' },
        ],
      },
      agent('s1'),
    )
    const adopted = await service.adopt(
      { revisionId: secondRevision.id, startStepId: 'build' },
      agent('s1'),
    )
    expect(adopted.supersedesRunId).toBe(first.id)
    expect(adopted.revision.id).toBe(secondRevision.id)
    expect(adopted.steps[0]?.status).toBe('skipped')
    expect(adopted.steps[1]?.status).toBe('pending')
    expect((await store.workflows.getRun(first.id))?.status).toBe('superseded')
  })
})
