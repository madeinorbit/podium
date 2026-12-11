/**
 * Issues point at agent profiles (POD-6107): `--profile` on create, update and
 * start; the issue's agent fields hand the pick to the profile; the session a
 * start spawns runs the profile's first runnable candidate and records it.
 */
import { asSessionId, firstAdminMemberId, type SessionMeta } from '@podium/model'
import { normalizeSettings } from '@podium/runtime'
import { describe, expect, it, vi } from 'vitest'
import { AgentProfileService } from './modules/agent-profiles/service'
import { type IssueDeps, IssueService } from './modules/issues/service'
import { issueTestPlumbing } from './modules/issues/service/test-plumbing'
import type { SessionStore } from './store'
import { openTestStore } from './test-support/open-test-store'
import { seedRows } from './test-support/seed-rows'
import { sessionReadPorts } from './test-support/session-facts'

async function harness() {
  const store = await openTestStore(':memory:')
  await store.repos.addRepo('/r', store.hostMachine!.id)
  const broadcast = vi.fn()
  const agentProfiles = new AgentProfileService({
    store: store.agentProfiles,
    now: () => '2026-10-14T00:00:00.000Z',
    listMachines: async () => [],
    machineNames: async () => new Map(),
    // Only claude-code is installed: a profile preferring codex falls through.
    requireRunnable: async ({ agentKind }) => {
      if (agentKind !== 'claude-code') throw new Error(`${agentKind} is not installed`)
    },
    roleOf: async () => 'admin',
  })
  const spawnSession = vi.fn<IssueDeps['spawnSession']>(async () => ({
    sessionId: asSessionId('s1'),
    machine: 'm',
  }))
  /** The session fleet the service sees; a test pushes what its spawns produced. */
  const sessions: SessionMeta[] = []
  const repoOp = vi.fn<IssueDeps['repoOp']>(async () => ({ ok: true, output: '' }))
  const deps: IssueDeps = {
    store,
    ...sessionReadPorts(() => sessions),
    getSettings: async () =>
      normalizeSettings({
        gitWorkflow: {
          defaultParentBranch: '',
          autoRebaseBeforeMerge: true,
        },
        sessionDefaults: { agent: 'claude-code' },
      }),
    spawnSession,
    repoOp,
    resolveMachine: vi.fn(async () => store.hostMachine!.id),
    ...issueTestPlumbing((msg) => broadcast(msg), { store }),
    setSessionArchived: vi.fn(),
    clearSessionOffer: vi.fn(),
    onWorktreesChanged: vi.fn(),
    now: () => '2026-10-14T00:00:00.000Z',
    agentProfiles,
  }
  return {
    svc: await IssueService.create(deps),
    store,
    spawnSession,
    agentProfiles,
    sessions,
    repoOp,
  }
}

/** Single-candidate profiles, so no probing decides the pick and each is recognisable. */
async function withProfiles(agentProfiles: AgentProfileService, store: SessionStore) {
  const admin = { userId: firstAdminMemberId(), actorSessionId: null }
  // A profile's record write (POD-6676), on a writer that only runs the write
  // and drops its capture: these profiles are fixtures, not what is measured.
  const writer = {
    commit: async <T>(op: { write: (scope: never) => Promise<T> }) => ({
      result: await seedRows(store, () => op.write(undefined as never)),
    }),
  }
  const make = async (name: string, harness: 'claude-code' | 'codex', effort: string) =>
    await agentProfiles.createRecord(admin, writer as never, `agp_${name}`, {
      name,
      candidates: [{ harness, model: 'auto', effort }],
    })
  return {
    own: await make('p-own', 'claude-code', 'low'),
    parent: await make('p-parent', 'codex', 'medium'),
    mission: await make('p-mission', 'codex', 'high'),
  }
}

/** The fields of the one session start spawned. */
const spawnedWith = (spawnSession: ReturnType<typeof vi.fn>) =>
  (spawnSession.mock.calls.at(-1) as [Record<string, unknown>] | undefined)?.[0]

/** A session record for an issue, as the fleet would show one after a spawn. */
const sessionOn = (issueId: string, cwd: string): SessionMeta =>
  ({
    sessionId: asSessionId(`s-${issueId}`),
    issueId,
    cwd,
    agentKind: 'codex',
    status: 'running',
    title: 'worker',
    createdAt: '2026-10-14T00:00:00.000Z',
    lastActiveAt: '2026-10-14T00:00:00.000Z',
  }) as unknown as SessionMeta

describe('issues with agent profiles', () => {
  it('create --profile stores the profile and leaves the agent pick to it', async () => {
    const { svc, agentProfiles } = await harness()
    const build = await agentProfiles.show('build')
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Built',
      startNow: false,
      agentProfile: 'build',
    })
    expect(issue).toMatchObject({
      agentProfileId: build.id,
      defaultAgent: 'auto',
      defaultModel: 'auto',
    })
    // Without a profile the harness stays `auto` too (POD-6133): the issue stores
    // picks only, and Settings apply when each session starts.
    const plain = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Plain',
      startNow: false,
    })
    expect(plain).toMatchObject({
      defaultAgent: 'auto',
      defaultModel: 'auto',
      defaultEffort: 'auto',
    })
    expect(plain).not.toHaveProperty('agentProfileId')
  })

  it('refuses an unknown profile before creating anything', async () => {
    const { svc } = await harness()
    await expect(
      svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'Nope',
        startNow: false,
        agentProfile: 'nope',
      }),
    ).rejects.toThrow(/no agent profile 'nope'/)
    expect(await svc.reports.list('/r')).toHaveLength(0)
  })

  it('update --profile hands the agent fields to the profile; null clears it', async () => {
    const { svc, agentProfiles } = await harness()
    const review = await agentProfiles.show('review')
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Picked',
      startNow: false,
      defaultAgent: 'codex',
      defaultEffort: 'low',
    })
    const updated = await svc.crud.update(svc.reports.store.serverWriter, issue.id, {
      agentProfile: 'review',
    })
    expect(updated).toMatchObject({
      agentProfileId: review.id,
      defaultAgent: 'auto',
      defaultModel: 'auto',
      defaultEffort: 'auto',
    })
    // A field named in the same patch still wins.
    const kept = await svc.crud.update(svc.reports.store.serverWriter, issue.id, {
      agentProfile: 'build',
      defaultEffort: 'max',
    })
    expect(kept).toMatchObject({ defaultEffort: 'max' })
    const cleared = await svc.crud.update(svc.reports.store.serverWriter, issue.id, {
      agentProfile: null,
    })
    expect(cleared).not.toHaveProperty('agentProfileId')
  })

  it('start spawns the first runnable candidate and records the profile on the session', async () => {
    const { svc, spawnSession, agentProfiles } = await harness()
    const review = await agentProfiles.show('review')
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Reviewed',
      startNow: false,
    })
    const started = await svc.gitWorkflow.start(issue.id, undefined, { agentProfile: 'review' })
    // `review` prefers codex, which is not installed here.
    expect(spawnSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentKind: 'claude-code',
        agentProfileId: review.id,
        issueId: issue.id,
      }),
    )
    // Design §4.3: the agent never becomes the assignee; the human owner stays.
    expect(started).toMatchObject({ agentProfileId: review.id, assignee: firstAdminMemberId() })
  })
})

/**
 * POD-6119 (flight deck provisional default): starting an issue without a profile
 * of its own uses its parent's, then the mission's — and an own-issue proposal
 * falls back to the mission it was discovered from.
 */
describe('agent profile inheritance on start', () => {
  async function mission() {
    const h = await harness()
    const p = await withProfiles(h.agentProfiles, h.store)
    const root = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Mission',
      startNow: false,
      agentProfile: 'p-mission',
    })
    const task = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Task',
      startNow: false,
      parentId: root.id,
    })
    return { ...h, p, root, task }
  }

  it("the issue's own profile beats its parent's and the mission's", async () => {
    const { svc, spawnSession, p, task } = await mission()
    await svc.crud.update(svc.reports.store.serverWriter, task.id, { agentProfile: 'p-parent' })
    const proposal = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Own',
      startNow: false,
      parentId: task.id,
      stage: 'proposed',
      agentProfile: 'p-own',
    })
    await svc.gitWorkflow.start(proposal.id)
    expect(spawnedWith(spawnSession)).toMatchObject({
      agentKind: 'claude-code',
      agentProfileId: p.own.id,
    })
  })

  it("falls back to the parent's profile", async () => {
    const { svc, spawnSession, p, task } = await mission()
    await svc.crud.update(svc.reports.store.serverWriter, task.id, { agentProfile: 'p-parent' })
    const proposal = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Here',
      startNow: false,
      parentId: task.id,
      stage: 'proposed',
    })
    const started = await svc.gitWorkflow.start(proposal.id)
    expect(spawnedWith(spawnSession)).toMatchObject({
      agentKind: 'codex',
      effort: 'medium',
      agentProfileId: p.parent.id,
    })
    // Design §4.3: the agent never becomes the assignee; the human owner stays.
    expect(started).toMatchObject({ stage: 'in_progress', assignee: firstAdminMemberId() })
    // Inherited, not adopted: the issue still names no profile of its own.
    expect(started).not.toHaveProperty('agentProfileId')
  })

  it("falls back to the mission's profile through a parent without one", async () => {
    const { svc, spawnSession, p, task } = await mission()
    const proposal = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Here',
      startNow: false,
      parentId: task.id,
      stage: 'proposed',
    })
    await svc.gitWorkflow.start(proposal.id)
    expect(spawnedWith(spawnSession)).toMatchObject({
      agentKind: 'codex',
      effort: 'high',
      agentProfileId: p.mission.id,
    })
  })

  it('an own-issue proposal uses the mission it was discovered from, not the origin task', async () => {
    const { svc, spawnSession, p, task } = await mission()
    await svc.crud.update(svc.reports.store.serverWriter, task.id, { agentProfile: 'p-parent' })
    const proposal = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Own issue',
      startNow: false,
      stage: 'proposed',
    })
    await svc.hierarchy.addDep(
      svc.reports.store.serverWriter,
      proposal.id,
      task.id,
      'discovered-from',
    )
    const started = await svc.gitWorkflow.start(proposal.id)
    expect(spawnedWith(spawnSession)).toMatchObject({ agentProfileId: p.mission.id })
    // Starting keeps the placement: still top level, still discovered from the task.
    expect(started).not.toHaveProperty('parentId')
    expect((await svc.reports.get(proposal.id))?.deps).toContainEqual(
      expect.objectContaining({ id: task.id, type: 'discovered-from' }),
    )
  })

  it('with no profile anywhere the launch is the issue fields and Settings, as before', async () => {
    const { svc, spawnSession } = await harness()
    const root = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Bare',
      startNow: false,
    })
    const proposal = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Bare child',
      startNow: false,
      parentId: root.id,
      stage: 'proposed',
    })
    const started = await svc.gitWorkflow.start(proposal.id)
    const spawned = spawnedWith(spawnSession)
    expect(spawned).toMatchObject({ agentKind: 'claude-code' })
    expect(spawned).not.toHaveProperty('agentProfileId')
    // The Settings harness is launch-only: the issue keeps `auto` for the next start.
    expect(started).toMatchObject({ defaultAgent: 'auto' })
  })

  it('a harness pick equal to the Settings default is still a pick (POD-6133)', async () => {
    const { svc, spawnSession, p, task } = await mission()
    const proposal = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Picked default',
      startNow: false,
      parentId: task.id,
      stage: 'proposed',
      defaultAgent: 'claude-code',
    })
    await svc.gitWorkflow.start(proposal.id)
    // The mission's profile lists only codex, so the pick stands alone on top of it.
    expect(spawnedWith(spawnSession)).toMatchObject({
      agentKind: 'claude-code',
      agentProfileId: p.mission.id,
    })
  })

  it("the issue's own picks ride on top of an inherited profile", async () => {
    const { svc, spawnSession, p, task } = await mission()
    const proposal = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Picked',
      startNow: false,
      parentId: task.id,
      stage: 'proposed',
      defaultAgent: 'codex',
      defaultEffort: 'low',
    })
    await svc.gitWorkflow.start(proposal.id)
    expect(spawnedWith(spawnSession)).toMatchObject({
      agentKind: 'codex',
      effort: 'low',
      agentProfileId: p.mission.id,
    })
  })

  it('a per-launch harness or --profile beats the inherited profile', async () => {
    const { svc, spawnSession, p, task } = await mission()
    const named = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Named harness',
      startNow: false,
      parentId: task.id,
    })
    await svc.gitWorkflow.start(named.id, 'claude-code')
    // The mission's profile lists no claude-code candidate, so the override stands alone.
    expect(spawnedWith(spawnSession)).toMatchObject({
      agentKind: 'claude-code',
      agentProfileId: p.mission.id,
    })
    const profiled = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Named profile',
      startNow: false,
      parentId: task.id,
    })
    const started = await svc.gitWorkflow.start(profiled.id, undefined, { agentProfile: 'p-own' })
    expect(spawnedWith(spawnSession)).toMatchObject({ agentProfileId: p.own.id })
    expect(started).toMatchObject({ agentProfileId: p.own.id })
  })

  it('naming the Settings harness on an `auto` issue keeps its model; another harness resets it', async () => {
    const { svc, spawnSession } = await harness()
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Model picked',
      startNow: false,
      defaultModel: 'opus',
    })
    expect(
      await svc.crud.update(svc.reports.store.serverWriter, issue.id, {
        defaultAgent: 'claude-code',
      }),
    ).toMatchObject({
      defaultAgent: 'claude-code',
      defaultModel: 'opus',
    })
    expect(
      await svc.crud.update(svc.reports.store.serverWriter, issue.id, { defaultAgent: 'codex' }),
    ).toMatchObject({
      defaultAgent: 'codex',
      defaultModel: 'auto',
    })
    const atStart = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Start names default',
      startNow: false,
      defaultModel: 'opus',
    })
    const started = await svc.gitWorkflow.start(atStart.id, 'claude-code')
    expect(spawnedWith(spawnSession)).toMatchObject({ agentKind: 'claude-code' })
    expect(started).toMatchObject({ defaultAgent: 'claude-code', defaultModel: 'opus' })
  })

  it('add-session on a started issue inherits the same way', async () => {
    const { svc, spawnSession, p, task, sessions } = await mission()
    const child = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Child',
      startNow: false,
      parentId: task.id,
    })
    const started = await svc.gitWorkflow.start(child.id)
    sessions.push(sessionOn(child.id, started.worktreePath as string))
    await svc.gitWorkflow.addSession(child.id)
    expect(spawnSession).toHaveBeenCalledTimes(2)
    expect(spawnedWith(spawnSession)).toMatchObject({ agentProfileId: p.mission.id })
  })
})

/**
 * POD-6119, POD-8068: Start must report what happened. The issue's columns, its planned
 * worktree and the session are written in one transaction, so a spawn that throws leaves
 * the issue exactly as it was, and a retry is a first start again.
 */
describe('start failures and retries', () => {
  it('a proposal whose session write fails stays a proposal with nothing written; the retry starts it', async () => {
    const { svc, spawnSession, repoOp } = await harness()
    const proposal = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Flaky',
      startNow: false,
      stage: 'proposed',
    })
    spawnSession.mockRejectedValueOnce(new Error('codex is not logged in'))
    await expect(svc.gitWorkflow.start(proposal.id)).rejects.toThrow(/not logged in/)
    const failed = await svc.reports.get(proposal.id)
    expect(failed).toMatchObject({ stage: 'proposed' })
    expect(failed?.worktreePath ?? null).toBeNull()
    expect(failed?.branch ?? null).toBeNull()
    // Design §4.3: the assignee is the task's human owner, which a start, and so
    // a failed start, never touches (POD-6287).
    expect(failed?.assignee).toBe(firstAdminMemberId())

    const retried = await svc.gitWorkflow.start(proposal.id)
    expect(spawnSession).toHaveBeenCalledTimes(2)
    expect(repoOp).not.toHaveBeenCalled()
    expect(retried).toMatchObject({ stage: 'in_progress', worktreePending: true })
    expect(retried).toHaveProperty('agentId', 's1')
  })

  it('a non-proposal keeps its stage after a failed session write, and a retry still spawns', async () => {
    const { svc, spawnSession } = await harness()
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Backlog',
      startNow: false,
    })
    spawnSession.mockRejectedValueOnce(new Error('unknown machine'))
    await expect(svc.gitWorkflow.start(issue.id)).rejects.toThrow(/unknown machine/)
    expect(await svc.reports.get(issue.id)).toMatchObject({ stage: 'backlog' })
    const retried = await svc.gitWorkflow.start(issue.id)
    expect(spawnSession).toHaveBeenCalledTimes(2)
    expect(retried).toHaveProperty('agentId', 's1')
  })

  it('starting an issue that already has a session is still a no-op', async () => {
    const { svc, spawnSession, sessions } = await harness()
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Once',
      startNow: false,
    })
    const started = await svc.gitWorkflow.start(issue.id)
    sessions.push(sessionOn(issue.id, started.worktreePath as string))
    const again = await svc.gitWorkflow.start(issue.id)
    expect(spawnSession).toHaveBeenCalledTimes(1)
    expect(again).not.toHaveProperty('agentId')
  })

  it('two starts of the same issue at once launch one session: the row decides (B9)', async () => {
    const { svc, spawnSession, sessions } = await harness()
    const proposal = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Double click',
      startNow: false,
      stage: 'proposed',
    })
    spawnSession.mockImplementation(async (o: { cwd: string }) => {
      sessions.push(sessionOn(proposal.id, o.cwd))
      return { sessionId: asSessionId('s1'), machine: 'm' }
    })
    const [a, b] = await Promise.all([
      svc.gitWorkflow.start(proposal.id),
      svc.gitWorkflow.start(proposal.id),
    ])
    expect(spawnSession).toHaveBeenCalledTimes(1)
    expect(b.worktreePath).toBe(a.worktreePath)
  })
})
