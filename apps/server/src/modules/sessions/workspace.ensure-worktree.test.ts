import { asMachineId, asRepoId, type MachineId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import type { SessionIssueWorkflowPort } from './issue-workflow-port'
import type { Session } from './session'
import { SessionWorkspace, type SessionWorkspacePorts } from './workspace'

/**
 * POD-1704, now POD-7680 — `resumeWorkFolder` decides where a resumed session runs and, for an
 * issue session with a branch, the work-folder plan its `session.run` command carries. The
 * daemon makes the worktree; nothing here calls a machine.
 *
 * The old bug: the rebuild was gated on `session.stopReason`, so only a session that had been
 * DELIBERATELY stopped got its workspace back. How a process died says nothing about whether
 * its directory exists, so every issue session with a branch gets a plan, and the daemon checks
 * the recorded path before it makes anything.
 */

const issueMeta = (over: {
  worktreePath?: string | null
  branch?: string | null
  machineId?: string
  repoPath?: string
}) => ({
  worktreePath: over.worktreePath ?? null,
  branch: over.branch ?? null,
  ...(over.machineId ? { machineId: over.machineId } : {}),
  ...(over.repoPath ? { repoPath: over.repoPath } : {}),
})

type Plan = Extract<
  Awaited<ReturnType<SessionIssueWorkflowPort['resumeWorktreePlan']>>,
  { ok: true }
>['plan']

const PLAN: Plan = {
  issueId: 'iss_7' as Plan['issueId'],
  repoPath: '/repo',
  path: '/repo/.worktrees/issue-7',
  branch: 'issue/7-thing',
  fallback: {
    branch: 'resume/issue/7-thing',
    path: '/repo/.worktrees/resume-issue-7-thing',
    startPoints: ['HEAD'],
  },
}

function harness(meta: ReturnType<typeof issueMeta>) {
  const resumeWorktreePlan = vi.fn(
    async (
      _issueId: string,
      _machineId?: MachineId,
    ): Promise<Awaited<ReturnType<SessionIssueWorkflowPort['resumeWorktreePlan']>>> => ({
      ok: true,
      plan: PLAN,
    }),
  )
  const ensureWorktree = vi.fn()
  const workspace = new SessionWorkspace({
    issueAccess: { getMeta: () => meta, issueForCwd: () => 'iss_7' },
  } as unknown as SessionWorkspacePorts)
  const issues = { resumeWorktreePlan, ensureWorktree } as unknown as SessionIssueWorkflowPort
  return { workspace, issues, resumeWorktreePlan, ensureWorktree }
}

const session = (over: Partial<Session>) =>
  ({
    issueId: 'iss_7',
    cwd: '/repo/.worktrees/issue-7',
    machineId: 'machine-b',
    ...over,
  }) as Session

describe('resumeWorkFolder plans the worktree regardless of how the process died', () => {
  // A crash leaves no stopReason. This is the case the old gate dropped.
  it('plans for a session that exited without being stopped, and calls no machine', async () => {
    const { workspace, issues, resumeWorktreePlan, ensureWorktree } = harness(
      issueMeta({ worktreePath: null, branch: 'issue/7-thing' }),
    )
    const result = await workspace.resumeWorkFolder(session({}), issues)

    expect(resumeWorktreePlan).toHaveBeenCalledWith('iss_7', undefined)
    expect(result).toEqual({ ok: true, cwd: PLAN.path, plan: PLAN })
    expect(ensureWorktree).not.toHaveBeenCalled()
  })

  it('still plans for a deliberately stopped session', async () => {
    const { workspace, issues, resumeWorktreePlan } = harness(
      issueMeta({ worktreePath: null, branch: 'issue/7-thing' }),
    )
    await workspace.resumeWorkFolder(session({ stopReason: 'self' }), issues)

    expect(resumeWorktreePlan).toHaveBeenCalledOnce()
  })

  it('reports a refused plan rather than starting into a dead path', async () => {
    const { workspace, issues, resumeWorktreePlan } = harness(
      issueMeta({ worktreePath: null, branch: 'issue/7-thing' }),
    )
    resumeWorktreePlan.mockResolvedValueOnce({
      ok: false,
      reason: 'the issue has no worktree available on this machine',
    })

    const result = await workspace.resumeWorkFolder(session({}), issues)

    expect(result).toEqual({
      ok: false,
      reason: 'the issue has no worktree available on this machine',
    })
  })

  it('cannot plan without a branch, and leaves the cwd alone', async () => {
    const { workspace, issues, resumeWorktreePlan } = harness(
      issueMeta({ worktreePath: null, branch: null }),
    )
    const result = await workspace.resumeWorkFolder(session({}), issues)

    expect(resumeWorktreePlan).not.toHaveBeenCalled()
    expect(result).toEqual({ ok: true, cwd: '/repo/.worktrees/issue-7' })
  })

  it('plans even when a path is already recorded: the daemon checks it', async () => {
    const { workspace, issues, resumeWorktreePlan } = harness(
      issueMeta({ worktreePath: '/repo/.worktrees/issue-7', branch: 'issue/7-thing' }),
    )
    const result = await workspace.resumeWorkFolder(session({}), issues)

    expect(result).toEqual({ ok: true, cwd: PLAN.path, plan: PLAN })
    expect(resumeWorktreePlan).toHaveBeenCalledWith('iss_7', undefined)
  })

  it('plans on the session’s own machine when the session moved to another one', async () => {
    const { workspace, issues, resumeWorktreePlan } = harness(
      issueMeta({
        worktreePath: '/repo-a/.worktrees/issue-7',
        branch: 'issue/7-thing',
        machineId: 'machine-a',
        repoPath: '/repo-a',
      }),
    )

    const result = await workspace.resumeWorkFolder(session({}), issues)

    expect(result).toEqual({ ok: true, cwd: PLAN.path, plan: PLAN })
    expect(resumeWorktreePlan).toHaveBeenCalledWith('iss_7', 'machine-b')
  })
})

it.each([
  ['/src/podium', '/src/podium/src/app', 'C:\\src\\podium', 'C:\\src\\podium\\src\\app'],
  ['C:\\src\\podium', 'c:/SRC/podium/src/app', '/src/podium', '/src/podium/src/app'],
])('machine paths: prepares a cwd across platform layouts from %s', async (root, cwd, target, expected) => {
  const sourceMachine = asMachineId('source')
  const targetMachine = asMachineId('target')
  const repoId = asRepoId('shared')
  const rows = [
    {
      machineId: sourceMachine,
      path: root,
      repoId,
      originUrl: 'https://example.test/repo',
      prefix: null,
    },
    {
      machineId: targetMachine,
      path: target,
      repoId,
      originUrl: 'https://example.test/repo',
      prefix: null,
    },
  ]
  const workspace = new SessionWorkspace({
    store: {
      repos: {
        listRepos: async (machineId?: MachineId) =>
          rows.filter((r) => !machineId || r.machineId === machineId),
      },
    },
  } as unknown as SessionWorkspacePorts)
  expect(await workspace.prepareTarget({ cwd, machineId: targetMachine })).toEqual({
    cwd: expected,
  })
  expect(await workspace.findRepoOnMachine(root, targetMachine)).toBe(target)
})

it.each([
  '/home/me',
  String.raw`C:\Users\Me`,
])('machine paths: clones into the target machine home %s', async (home) => {
  const source = {
    machineId: asMachineId('source'),
    path: '/src/podium',
    repoId: asRepoId('repo-12345678'),
    originUrl: 'https://example.test/podium.git',
    prefix: null,
  }
  const targetMachine = asMachineId('target')
  const expected = home.startsWith('C:')
    ? String.raw`C:\Users\Me\podium-repos\podium-12345678`
    : '/home/me/podium-repos/podium-12345678'
  const rows = [source]
  const repoOp = vi.fn(async () => ({ ok: true, output: '' }))
  const workspace = new SessionWorkspace({
    rpc: { repoOp },
    readRepo: repoOp,
    machineQueries: { ask: async () => ({ homePath: home }) },
    store: {
      repos: {
        listRepos: async (machineId?: MachineId) =>
          rows.filter((r) => !machineId || r.machineId === machineId),
        addRepo: async (path: string, machineId: MachineId) => {
          rows.push({ ...source, path, machineId })
        },
      },
    },
    onWorktreesChanged: vi.fn(),
  } as unknown as SessionWorkspacePorts)
  expect((await workspace.ensureTargetRepo(source, targetMachine)).path).toBe(expected)
  expect(repoOp).toHaveBeenCalledWith(
    'clone',
    home,
    { originUrl: source.originUrl, path: expected },
    targetMachine,
  )
})

it.each([
  ['/home/me', '/home/me/podium-repos/podium-12345678/src/app'],
  [String.raw`C:\Users\Me`, String.raw`C:\Users\Me\podium-repos\podium-12345678\src\app`],
  [undefined, '/src/podium/src/app'],
] as const)('a target without the repository: rows only, the clone to make and the folder under home %s (POD-8115)', async (home, expected) => {
  const source = {
    machineId: asMachineId('source'),
    path: '/src/podium',
    repoId: asRepoId('repo_0000000012345678'),
    originUrl: 'https://example.test/podium.git',
    prefix: 'POD',
  }
  const targetMachine = asMachineId('target')
  const getMachine = vi.fn(async () => ({ inventory: home ? { homePath: home } : undefined }))
  const workspace = new SessionWorkspace({
    store: {
      repos: {
        listRepos: async (machineId?: MachineId) =>
          [source].filter((r) => !machineId || r.machineId === machineId),
      },
      machines: { getMachine },
    },
  } as unknown as SessionWorkspacePorts)
  expect(
    await workspace.prepareTarget({ cwd: '/src/podium/src/app', machineId: targetMachine }),
  ).toEqual({
    cwd: expected,
    clone: { sourceRepo: source, cwdSuffix: ['src', 'app'] },
  })
})

it.each([
  ['no origin', { originUrl: null }, /no origin/u],
  [
    'a secret in its address',
    { originUrl: 'https://u:pw@example.test/p.git' },
    /password or token/u,
  ],
] as const)('a target without the repository, which has %s: refused at the request (POD-8115)', async (_name, over, text) => {
  const source = {
    machineId: asMachineId('source'),
    path: '/src/podium',
    repoId: asRepoId('repo_0000000012345678'),
    prefix: null,
    ...over,
  }
  const workspace = new SessionWorkspace({
    store: {
      repos: {
        listRepos: async (machineId?: MachineId) =>
          [source].filter((r) => !machineId || r.machineId === machineId),
      },
    },
  } as unknown as SessionWorkspacePorts)
  await expect(
    workspace.prepareTarget({ cwd: '/src/podium', machineId: asMachineId('target') }),
  ).rejects.toThrow(text)
})

it('registers a handoff clone through the repo write funnel, so its record is published (POD-6770)', async () => {
  const source = {
    machineId: asMachineId('source'),
    path: '/src/podium',
    repoId: asRepoId('repo-12345678'),
    originUrl: 'https://example.test/podium.git',
    prefix: null,
  }
  const targetMachine = asMachineId('target')
  const rows = [source]
  // The funnel as the server wires it: the registry write runs inside it.
  const order: string[] = []
  const commitRepoWrite = vi.fn(async <T>(write: () => Promise<T>) => {
    order.push('commit opens')
    const result = await write()
    order.push('commit closes')
    return result
  })
  const workspace = new SessionWorkspace({
    rpc: { repoOp: async () => ({ ok: true, output: '' }) },
    machineQueries: { ask: async () => ({ homePath: '/home/me' }) },
    store: {
      repos: {
        listRepos: async (machineId?: MachineId) =>
          rows.filter((r) => !machineId || r.machineId === machineId),
        addRepo: async (path: string, machineId: MachineId) => {
          order.push('row written')
          rows.push({ ...source, path, machineId })
        },
      },
    },
    onWorktreesChanged: vi.fn(),
    commitRepoWrite,
  } as unknown as SessionWorkspacePorts)
  await workspace.ensureTargetRepo(source, targetMachine)
  expect(commitRepoWrite).toHaveBeenCalledTimes(1)
  expect(order).toEqual(['commit opens', 'row written', 'commit closes'])
})
