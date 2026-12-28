import { asMachineId, asRepoId, type MachineId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import type { AgentBranchRow } from '../../store/agent-branches'
import { findRepoOnMachine } from '../repos/identity'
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

function harness(meta: ReturnType<typeof issueMeta>, own?: Partial<AgentBranchRow>) {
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
    store: { agentBranches: { get: async () => own } },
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

describe('an agent with a branch of its own (POD-9345)', () => {
  it("resumes in its own checkout, from the commit it was cut from, never in the task's worktree", async () => {
    const { workspace, issues, resumeWorktreePlan } = harness(
      issueMeta({ worktreePath: '/repo/.worktrees/issue-7', branch: 'issue/7-thing' }),
      {
        issueId: PLAN.issueId,
        branch: 'issue/7-thing--codex-1a2b',
        repoPath: '/box/repo',
        worktreePath: '/box/repo/.worktrees/issue-7-thing--codex-1a2b',
        baseCommit: 'abc',
      },
    )
    expect(await workspace.resumeWorkFolder(session({}), issues)).toEqual({
      ok: true,
      cwd: '/box/repo/.worktrees/issue-7-thing--codex-1a2b',
      ownBranch: true,
      plan: {
        issueId: PLAN.issueId,
        repoPath: '/box/repo',
        path: '/box/repo/.worktrees/issue-7-thing--codex-1a2b',
        branch: 'issue/7-thing--codex-1a2b',
        fallback: {
          branch: 'resume/issue/7-thing--codex-1a2b',
          path: '/box/repo/.worktrees/resume-issue-7-thing--codex-1a2b',
          startPoints: ['abc', 'HEAD'],
        },
      },
    })
    expect(resumeWorktreePlan).not.toHaveBeenCalled()
  })
})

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

describe('fallbackFolders: where a session starts when its folder is gone (POD-8837)', () => {
  const machineB = asMachineId('machine-b')
  const rows = [
    { machineId: machineB, path: '/repo', repoId: asRepoId('r'), originUrl: null, prefix: null },
    { machineId: machineB, path: '/other', repoId: asRepoId('o'), originUrl: null, prefix: null },
  ]
  const workspace = (meta: ReturnType<typeof issueMeta> | undefined, issueId = 'iss_7') =>
    new SessionWorkspace({
      issueAccess: { getMeta: () => meta, issueForCwd: () => (meta ? issueId : null) },
      store: {
        repos: {
          listRepos: async (machineId?: MachineId) =>
            rows.filter((r) => !machineId || r.machineId === machineId),
        },
      },
    } as unknown as SessionWorkspacePorts)

  it('names the issue’s worktree, then its repository on the session’s machine', async () => {
    const folders = await workspace(
      issueMeta({
        worktreePath: '/repo/.worktrees/issue-7',
        machineId: 'machine-b',
        repoPath: '/repo',
      }),
    ).fallbackFolders(session({ cwd: '/tmp/gone' }))
    expect(folders).toEqual(['/repo/.worktrees/issue-7', '/repo'])
  })

  it('an issue with no worktree falls back to its repository (a session in a deleted temp folder)', async () => {
    const folders = await workspace(
      issueMeta({ machineId: 'machine-b', repoPath: '/repo' }),
    ).fallbackFolders(session({ cwd: '/private/tmp/scratch-src' }))
    expect(folders).toEqual(['/repo'])
  })

  it('a session with no issue falls back to the registered repository holding its folder', async () => {
    const folders = await workspace(undefined).fallbackFolders(
      session({ issueId: undefined, cwd: '/other/.worktrees/gone' }),
    )
    expect(folders).toEqual(['/other'])
  })

  it('never names the folder itself, and nothing without a machine', async () => {
    expect(
      await workspace(issueMeta({ machineId: 'machine-b', repoPath: '/repo' })).fallbackFolders(
        session({ cwd: '/repo' }),
      ),
    ).toEqual([])
    expect(
      await workspace(issueMeta({ repoPath: '/repo' })).fallbackFolders(
        session({ machineId: undefined }),
      ),
    ).toEqual([])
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
  expect(
    await findRepoOnMachine(
      {
        listRepos: async (machineId?: MachineId) =>
          rows.filter((r) => !machineId || r.machineId === machineId),
      } as never,
      root,
      targetMachine,
    ),
  ).toBe(target)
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
