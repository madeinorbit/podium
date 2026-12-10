import { MACHINE_QUERY_KINDS as GitQueryKinds, type RepoOp } from '@podium/protocol'
/**
 * AN ISSUE'S GIT ACTIONS AS EFFECT RECORDS (POD-6394).
 *
 * Through the composed server: `issues.action` / `issues.integrate` create an
 * effect record, the registered executor runs it after the commit, and the
 * command answers `{ ok, output, issue }` as before. The git work itself is the
 * `GitWorkflow` (covered by `issues.test.ts`); record lifecycle tests stub it,
 * while routing tests run it through the composed daemon RPC.
 */

import {
  asCredentialId,
  asMachineId,
  firstAdminMemberId,
  type IssueId,
  mintDeviceId,
} from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { fixtureCommitWriter, fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { attachDaemonWithInventory } from '../../test-support/daemon-inventory'
import { settledEffects } from '../../test-support/effects'
import { EffectsRunner } from '../effects/runner'
import type { CompleteInput } from '../inference/complete'
import { localRefreshOf } from '../local-refresh'
import { disposeOracles, makeOracle, type Oracle } from '../sessions/oracle-support'
import { changeRows } from '../sync-write/outbox-test-support'
import { ISSUE_GIT_EFFECT_KIND } from './git-effects'

afterEach(() => {
  vi.restoreAllMocks()
  return disposeOracles()
})

async function withIssue(originUrl?: string): Promise<{ o: Oracle; id: IssueId }> {
  const o = await makeOracle()
  await o.store.repos.addRepo('/p', o.machineId, originUrl)
  const id = mintDeviceId('iss_') as IssueId
  await o.call.issues.create({ id, repoPath: '/p', title: 'merge me', startNow: false })
  return { o, id }
}

const workflow = (o: Oracle) => o.reg.modules.issues.gitWorkflow

async function effectsOn(o: Oracle, issueId: string) {
  const ids = new Set(
    (await changeRows(o))
      .filter((row) => row.entity === 'effect' && row.payload !== null)
      .filter((row) => JSON.parse(row.payload ?? 'null')?.target?.id === issueId)
      .map((row) => row.entityId),
  )
  return await Promise.all([...ids].map(async (id) => await o.store.effects.get(id)))
}

describe('issue git operations stay on the pinned machine', () => {
  const repoPath = '/p'
  const worktreePath = '/p/.worktrees/pinned'
  const branch = 'issue/pinned'
  const sha = 'abcdef0123456789abcdef0123456789abcdef0123'
  const prUrl = 'https://github.com/example/project/pull/42'

  type RepoRequest = { op: RepoOp; cwd: string; args?: Record<string, string> }

  async function pinnedIssue(
    opts: {
      originUrl?: string
      reply?(msg: RepoRequest): { ok: boolean; output: string } | undefined
    } = {},
  ) {
    const { o, id } = await withIssue(opts.originUrl)
    const machineId = asMachineId('mach_pinned_git')
    await o.store.machines.upsertMachine({
      id: machineId,
      name: 'Pinned machine',
      hostname: 'pinned-machine',
      tokenHash: 'pinned-token',
      ownerUserId: firstAdminMemberId(),
      assignment: { server: false, agentExecution: true },
    })
    await o.store.repos.addRepo(repoPath, machineId, opts.originUrl)
    const requests: RepoRequest[] = []
    await attachDaemonWithInventory(o.reg, machineId, (msg) => {
      const request =
        msg.type === 'repoOpRequest'
          ? msg
          : msg.type === 'machineQuery' && msg.kind === 'git.read'
            ? GitQueryKinds.gitRead.request.parse(msg.request)
            : undefined
      if (!request) return
      requests.push(request)
      const output =
        request.op === 'status'
          ? `## ${request.cwd === repoPath ? 'main' : branch}\n`
          : request.op === 'revParseVerify'
            ? `${sha}\n`
            : request.op === 'prCreate'
              ? prUrl
              : request.op === 'worktreeList'
                ? `worktree ${repoPath}\0HEAD ${sha}\0branch refs/heads/main\0\0worktree ${worktreePath}\0HEAD ${sha}\0branch refs/heads/${branch}\0\0`
                : ''
      const result = opts.reply?.(request) ?? { ok: request.op !== 'isMergedInto', output }
      if (msg.type === 'machineQuery') {
        void o.reg.gateway.routeDaemonFrame(machineId, {
          type: 'machineQueryAnswer',
          id: msg.id,
          ok: true,
          answer: result,
        })
      } else if (msg.type === 'repoOpRequest') {
        void o.reg.gateway.routeDaemonFrame(machineId, {
          type: 'repoOpResult',
          requestId: msg.requestId,
          ...result,
        })
      }
    })
    await o.reg.issues.crud.update(o.reg.issues.reports.store.serverWriter, id, {
      machineId,
      worktreePath,
      branch,
      parentBranch: 'main',
    })
    // Both online machines reported /p. Path-only routing would pick the other one.
    expect(await o.reg.modules.machines.resolveMachine(undefined, repoPath)).toBe(o.machineId)
    o.daemon.length = 0
    requests.length = 0
    return { o, id, machineId, requests }
  }

  it.each([
    'rebase',
    'pr',
    'merge',
  ] as const)('%s routes every git request to the issue machine when repo paths collide', async (kind) => {
    const { o, id, requests } = await pinnedIssue()
    const reply = await o.call.issues.action({ id, kind })
    await settledEffects(o.store, o.reg.modules.effects?.runner)

    expect(reply.ok).toBe(true)
    expect(o.daemon.filter((msg) => msg.type === 'repoOpRequest')).toEqual([])
    const expected =
      kind === 'rebase'
        ? [{ op: 'rebase', cwd: worktreePath, args: { parentBranch: 'main' } }]
        : kind === 'pr'
          ? [{ op: 'prCreate', cwd: worktreePath, args: { branch, parentBranch: 'main' } }]
          : [
              { op: 'isMergedInto', cwd: repoPath, args: { branch, parentBranch: 'main' } },
              { op: 'rebase', cwd: worktreePath, args: { parentBranch: 'main' } },
              { op: 'status', cwd: repoPath },
              { op: 'revParseVerify', cwd: repoPath, args: { ref: branch } },
              { op: 'mergeFfOnly', cwd: repoPath, args: { branch } },
            ]
    expect(requests.slice(0, expected.length)).toMatchObject(expected)
    const [record] = await effectsOn(o, id)
    expect(record).toMatchObject({ kind: ISSUE_GIT_EFFECT_KIND[kind], status: 'succeeded' })
    if (kind === 'pr') expect(reply.issue.prUrl).toBe(prUrl)
    if (kind === 'merge') expect(reply.issue.landedSha).toBe(sha)
  })
  it.each([
    'fresh',
    'existing',
    'rebased',
    'conflict',
  ] as const)('integration keeps %s rebuilds and recovery on the issue machine', async (mode) => {
    const intBranch = 'integrate/1-merge-me'
    const intWorktree = '/p/.worktrees/integrate-1-merge-me'
    const { o, id, machineId, requests } = await pinnedIssue({
      reply: (msg) => {
        if (msg.op === 'status' && mode === 'fresh')
          return {
            ok: false,
            output: `fatal: cannot change to '${intWorktree}': No such file or directory`,
          }
        if (
          msg.op === 'mergeFfOnly' &&
          msg.args?.branch === sha &&
          (mode === 'rebased' || mode === 'conflict')
        )
          return { ok: false, output: 'not a fast-forward' }
        if (msg.op === 'rebase' && mode === 'conflict')
          return { ok: false, output: 'CONFLICT: overlapping changes' }
        return undefined
      },
    })
    const crud = o.reg.issues.crud
    const writer = o.reg.issues.reports.store.serverWriter
    const child = await crud.create(writer, {
      repoPath,
      machineId,
      title: 'Child',
      parentId: id,
      startNow: false,
    })
    const nested = await crud.create(writer, {
      repoPath,
      machineId,
      title: 'Nested',
      parentId: child.id,
      startNow: false,
    })
    await crud.update(writer, child.id, { branch: 'issue/child' })
    await crud.update(writer, nested.id, { branch: 'issue/nested' })
    await crud.close(writer, nested.id)
    await crud.close(writer, child.id)
    await o.store.issueIntegration.recordRootIntegrationReceipt({
      rootIssueId: child.id,
      approvedHeadSha: sha,
      descendants: [{ issueId: nested.id, approvedHeadSha: sha }],
    })
    o.daemon.length = 0
    requests.length = 0

    const reply = await o.call.issues.integrate({ id })
    await settledEffects(o.store, o.reg.modules.effects?.runner)

    expect(reply.ok).toBe(mode !== 'conflict')
    expect(o.daemon.filter((msg) => msg.type === 'repoOpRequest')).toEqual([])
    const calls = requests.map(({ op, cwd, args }) => ({ op, cwd, ...(args ? { args } : {}) }))
    const temp = `integrate-tmp/${child.seq}`
    expect(calls).toEqual([
      { op: 'revParseVerify', cwd: repoPath, args: { ref: 'issue/child' } },
      { op: 'revParseVerify', cwd: repoPath, args: { ref: 'issue/nested' } },
      { op: 'status', cwd: intWorktree },
      ...(mode === 'fresh'
        ? [
            {
              op: 'worktreeAddReset',
              cwd: repoPath,
              args: { path: intWorktree, branch: intBranch, startPoint: 'main' },
            },
          ]
        : [
            { op: 'rebaseAbort', cwd: intWorktree },
            {
              op: 'checkoutReset',
              cwd: intWorktree,
              args: { branch: intBranch, startPoint: 'main' },
            },
          ]),
      { op: 'mergeFfOnly', cwd: intWorktree, args: { branch: sha } },
      ...(mode === 'rebased' || mode === 'conflict'
        ? [
            { op: 'checkoutReset', cwd: intWorktree, args: { branch: temp, startPoint: sha } },
            { op: 'rebase', cwd: intWorktree, args: { parentBranch: intBranch } },
            ...(mode === 'conflict' ? [{ op: 'rebaseAbort', cwd: intWorktree }] : []),
            { op: 'checkout', cwd: intWorktree, args: { branch: intBranch } },
            ...(mode === 'rebased'
              ? [{ op: 'mergeFfOnly', cwd: intWorktree, args: { branch: temp } }]
              : []),
            { op: 'branchDeleteForce', cwd: intWorktree, args: { branch: temp } },
          ]
        : []),
      ...(mode === 'conflict'
        ? []
        : [{ op: 'revParseVerify', cwd: intWorktree, args: { ref: intBranch } }]),
    ])
    const receipt = await o.store.issueIntegration.rootIntegrationReceipt(id, sha)
    if (mode === 'conflict') expect(receipt).toBeNull()
    else
      expect(receipt?.descendants).toEqual(
        expect.arrayContaining([
          { issueId: child.id, approvedHeadSha: sha },
          { issueId: nested.id, approvedHeadSha: sha },
        ]),
      )
  })

  it('assistant status and history come from the issue checkout', async () => {
    const { o, id, requests } = await pinnedIssue({
      reply: (msg) =>
        msg.op === 'log' ? { ok: true, output: 'pinned checkout history' } : undefined,
    })
    const complete = vi.fn(async (_input: CompleteInput) => ({
      text: JSON.stringify({
        activityNotes: 'Pinned checkout digest',
        blockedBy: [],
        dependencyNote: '',
      }),
      toolCalls: [],
      servedBy: asCredentialId('cred_fake'),
      label: 'fixture',
    }))
    o.reg.issues.reports.store.deps.complete = complete

    await o.call.issues.refreshAssistant({ id })

    expect(o.daemon.filter((msg) => msg.type === 'repoOpRequest')).toEqual([])
    expect(requests.map(({ op, cwd }) => ({ op, cwd }))).toEqual([
      { op: 'status', cwd: worktreePath },
      { op: 'log', cwd: worktreePath },
    ])
    const messages = JSON.stringify(complete.mock.calls[0]?.[0].messages)
    expect(messages).toContain('pinned checkout history')
    expect(messages).toContain(`## ${branch}`)
    expect((await o.store.issues.panel.state(id))?.text).toBe('Pinned checkout digest')
  })

  it.each([
    true,
    false,
  ])('orphan history is isolated per checkout (pinned log succeeds: %s)', async (ok) => {
    const { o, id, machineId, requests } = await pinnedIssue({
      originUrl: 'https://github.com/example/project.git',
      reply: (msg) => (msg.op === 'log' ? { ok, output: 'abc issue/1-pinned' } : undefined),
    })
    const crud = o.reg.issues.crud
    const writer = o.reg.issues.reports.store.serverWriter
    // The other checkout names this issue, but its own checkout never does.
    await crud.create(writer, { repoPath, machineId, title: 'Unreferenced', startNow: false })
    const other = await crud.create(writer, {
      repoPath,
      machineId: o.machineId,
      title: 'Other checkout',
      startNow: false,
    })
    await attachDaemonWithInventory(o.reg, o.machineId, (msg) => {
      o.daemon.push(msg)
      if (msg.type !== 'machineQuery' || msg.kind !== 'git.read') return
      void o.reg.gateway.routeDaemonFrame(o.machineId, {
        type: 'machineQueryAnswer',
        id: msg.id,
        ok: true,
        answer: { ok: true, output: 'def issue/2-wrong-checkout and issue/3-other' },
      })
    })
    o.daemon.length = 0
    requests.length = 0

    const orphans = await o.call.issues.orphans({ repoPath })

    expect(orphans.map((issue) => issue.id)).toEqual(ok ? [id, other.id] : [other.id])
    expect(requests.map(({ op, cwd }) => ({ op, cwd }))).toEqual([{ op: 'log', cwd: repoPath }])
    expect(
      o.daemon.filter((msg) => msg.type === 'machineQuery' && msg.kind === 'git.read'),
    ).toMatchObject([{ request: { op: 'log', cwd: repoPath } }])
  })
})

describe('issues.action merge runs as an effect record', () => {
  it('answers as before, and the record shows its stages and its outcome', async () => {
    const { o, id } = await withIssue()
    const issue = await workflow(o).projectionNow(id)
    vi.spyOn(workflow(o), 'branchLanded').mockResolvedValue(false)
    const action = vi.spyOn(workflow(o), 'action').mockImplementation(async (_ref, _kind, opts) => {
      await opts?.onStage?.('merging')
      return { ok: true, output: 'Fast-forward', issue: { ...issue, landedSha: 'abc123' } }
    })

    const reply = await o.call.issues.action({ id, kind: 'merge' })
    expect(reply.ok).toBe(true)
    expect(reply.output).toBe('Fast-forward')
    expect(reply.issue.id).toBe(id)
    expect(action).toHaveBeenCalledTimes(1)
    expect(action.mock.calls[0]?.slice(0, 2)).toEqual([id, 'merge'])

    const [record] = await effectsOn(o, id)
    expect(record?.kind).toBe(ISSUE_GIT_EFFECT_KIND.merge)
    expect(record?.status).toBe('succeeded')
    expect(record?.result).toEqual({ output: 'Fast-forward', landedSha: 'abc123' })
    // The stage went to every device on the way.
    const stages = (await changeRows(o))
      .filter((row) => row.entity === 'effect' && row.entityId === record?.id)
      .map((row) => JSON.parse(row.payload ?? 'null')?.effect?.stage)
    expect(stages).toContain('merging')
  })

  it('a git failure answers ok: false with the output, and the record failed', async () => {
    const { o, id } = await withIssue()
    const issue = await workflow(o).projectionNow(id)
    vi.spyOn(workflow(o), 'branchLanded').mockResolvedValue(false)
    vi.spyOn(workflow(o), 'action').mockResolvedValue({
      ok: false,
      output: "repo root at /p is on 'dev', not the parent branch 'main'.",
      issue,
    })
    const reply = await o.call.issues.action({ id, kind: 'merge' })
    expect(reply).toMatchObject({
      ok: false,
      output: expect.stringContaining('not the parent branch'),
    })
    const [record] = await effectsOn(o, id)
    expect(record?.status).toBe('failed')
    expect(record?.error?.code).toBe('git')
  })

  it('a refusal answers as the refusal it always was (an issue not started)', async () => {
    const { o, id } = await withIssue()
    // The real workflow: this issue was never started.
    await expect(o.call.issues.action({ id, kind: 'merge' })).rejects.toThrow('issue not started')
    const [record] = await effectsOn(o, id)
    expect(record?.status).toBe('failed')
    expect(record?.error).toEqual({ code: 'refused', message: 'issue not started' })
  })

  it('a merge whose branch has already landed finishes the landing and never merges again', async () => {
    const { o, id } = await withIssue()
    const issue = await workflow(o).projectionNow(id)
    vi.spyOn(workflow(o), 'branchLanded').mockResolvedValue(true)
    const finish = vi
      .spyOn(workflow(o), 'finishLanding')
      .mockResolvedValue({ ...issue, landedSha: 'def456' })
    const action = vi.spyOn(workflow(o), 'action')
    const reply = await o.call.issues.action({ id, kind: 'merge' })
    expect(reply).toMatchObject({ ok: true, output: 'already landed' })
    expect(action).not.toHaveBeenCalled()
    expect(finish).toHaveBeenCalledWith(id)
  })
})

describe('a merge left running by a stopped server', () => {
  async function stranded() {
    const { o, id } = await withIssue()
    const effects = o.reg.modules.effects
    if (effects === undefined) throw new Error('no effects module')
    await effects.runner.stop()
    const record = mintDeviceId('eff_')
    await o.store.effects.insert(
      fixtureWriteScope(),
      {
        id: record,
        kind: ISSUE_GIT_EFFECT_KIND.merge,
        target: { kind: 'issue', id },
        input: {},
        deadlineAt: Date.now() + 60_000,
        createdBy: null,
      },
      Date.now(),
    )
    await o.store.effects.claim(fixtureWriteScope(), record, Date.now())
    const runner = new EffectsRunner({
      writer: fixtureCommitWriter(),
      repo: o.store.effects,
      localRefresh: localRefreshOf(o.store),
      registry: effects.executors,
      now: Date.now,
      every: () => () => undefined,
    })
    const recover = async () => {
      await runner.sweep()
      await runner.idle()
      return await o.store.effects.get(record)
    }
    return { o, id, recover }
  }

  it('landed: the recovery finishes the landing and the record succeeds', async () => {
    const { o, id, recover } = await stranded()
    const issue = await workflow(o).projectionNow(id)
    vi.spyOn(workflow(o), 'branchLanded').mockResolvedValue(true)
    const finish = vi.spyOn(workflow(o), 'finishLanding').mockResolvedValue(issue)
    const action = vi.spyOn(workflow(o), 'action')
    expect((await recover())?.status).toBe('succeeded')
    expect(finish).toHaveBeenCalledWith(id)
    expect(action).not.toHaveBeenCalled()
  })

  it('not in its parent: failed, nothing landed, and it is not merged by the recovery', async () => {
    const { o, recover } = await stranded()
    vi.spyOn(workflow(o), 'branchLanded').mockResolvedValue(false)
    const action = vi.spyOn(workflow(o), 'action')
    const row = await recover()
    expect(row?.status).toBe('failed')
    expect(row?.error?.code).toBe('interrupted')
    expect(action).not.toHaveBeenCalled()
  })

  it('the machine cannot say: unknown', async () => {
    const { o, recover } = await stranded()
    vi.spyOn(workflow(o), 'branchLanded').mockResolvedValue(undefined)
    expect((await recover())?.status).toBe('unknown')
  })
})

describe('issues.integrate runs as an effect record', () => {
  it('answers as before, and the summary is attributed to who asked', async () => {
    const { o, id } = await withIssue()
    const issue = await workflow(o).projectionNow(id)
    const integrate = vi
      .spyOn(workflow(o), 'integrate')
      .mockResolvedValue({ ok: true, output: 'integrated 2 children', issue })
    const reply = await o.call.issues.integrate({ id })
    expect(reply).toMatchObject({ ok: true, output: 'integrated 2 children' })
    const [record] = await effectsOn(o, id)
    expect(record?.kind).toBe(ISSUE_GIT_EFFECT_KIND.integrate)
    expect(record?.status).toBe('succeeded')
    const by = integrate.mock.calls[0]?.[1] as { actor: string; onBehalfOf: string | null }
    expect(by.actor).toBe(record?.actor)
    expect(by.onBehalfOf).toBe(record?.createdBy)
    expect(by.actor).toBeTruthy()
  })
})
