/**
 * `issues.action`, THE OLD GIT COMMAND, OVER THE MACHINE COMMANDS (POD-6394, POD-8067).
 *
 * Through the composed server: `issues.action` creates the record of `issue.rebase`, `issue.pr`
 * or `issue.merge` for the issue's machine, waits for it to end, and answers `{ ok, output,
 * issue }` as before. This test's daemons take no machine command: the machine's end is played
 * with `endCommandAsMachine`. The kinds themselves are `issue-git-commands.test.ts`; the git work
 * is the daemon's (`apps/daemon/src/machine-commands/issue-git.test.ts`). The git reads of the
 * issue checkout (assistant, orphans) are machine queries, pinned here too.
 */

import {
  asCredentialId,
  asMachineId,
  firstAdminMemberId,
  type IssueId,
  type MachineId,
  mintDeviceId,
} from '@podium/model'
import { MACHINE_QUERY_KINDS as GitQueryKinds, type RepoOp } from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EffectRow } from '../../store/effects'
import { attachDaemonWithInventory } from '../../test-support/daemon-inventory'
import { endCommandAsMachine } from '../../test-support/machine-command-end'
import type { CompleteInput } from '../inference/complete'
import { disposeOracles, makeOracle, type Oracle } from '../sessions/oracle-support'
import { changeRows } from '../sync-write/outbox-test-support'
import { answerOf, ISSUE_GIT_KIND } from './git-effects'
import { NO_WORKTREE_TEXT } from './issue-git-commands'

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

async function effectsOn(o: Oracle, issueId: string) {
  const ids = new Set(
    (await changeRows(o))
      .filter((row) => row.entity === 'effect' && row.payload !== null)
      .filter((row) => JSON.parse(row.payload ?? 'null')?.target?.id === issueId)
      .map((row) => row.entityId),
  )
  return await Promise.all([...ids].map(async (id) => await o.store.effects.get(id)))
}

/** The one open command of `kind` for `machineId`, once the ask has written it. */
async function openCommand(o: Oracle, machineId: MachineId, kind: keyof typeof ISSUE_GIT_KIND) {
  let found:
    | Awaited<ReturnType<Oracle['store']['machineCommands']['openOfKind']>>[number]
    | undefined
  await vi.waitFor(async () => {
    const open = await o.store.machineCommands.openOfKind(machineId, ISSUE_GIT_KIND[kind])
    expect(open).toHaveLength(1)
    found = open[0]
  })
  return found!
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
        msg.type === 'machineQuery' && msg.kind === 'git.read'
          ? GitQueryKinds.gitRead.request.parse(msg.request)
          : undefined
      if (!request) return
      requests.push(request)
      const output =
        request.op === 'status'
          ? `## ${request.cwd === repoPath ? 'main' : branch}\n`
          : request.op === 'revParseVerify'
            ? `${sha}\n`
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
      }
    })
    await o.reg.issues.crud.update(o.reg.issues.reports.store.serverWriter, id, {
      machineId,
      worktreePath,
      branch,
      parentBranch: 'main',
    })
    // Both online machines reported /p. Path-only routing would pick the other one.
    expect(await o.reg.live.machines.resolveMachine(undefined, repoPath)).toBe(o.machineId)
    o.daemon.length = 0
    requests.length = 0
    return { o, id, machineId, requests }
  }

  it.each([
    'rebase',
    'pr',
    'merge',
  ] as const)('%s is one command for the issue machine when repo paths collide', async (kind) => {
    const { o, id, machineId } = await pinnedIssue()
    const asked = o.call.issues.action({ id, kind })
    const command = await openCommand(o, machineId, kind)
    expect(command.partition).toBe(`repo:${machineId}:${repoPath}`)
    const body = JSON.parse(command.bodyJson)
    expect(body).toMatchObject({ issueId: id, parentBranch: 'main' })
    if (kind !== 'merge') expect(body.worktreePath).toBe(worktreePath)
    else expect(body).toMatchObject({ repoPath, branch, worktreePath, autoRebase: true })
    // The other machine reported /p too and is asked nothing.
    expect(await o.store.machineCommands.openOfKind(o.machineId, ISSUE_GIT_KIND[kind])).toEqual([])
    await endCommandAsMachine(o.store, command.id, {
      state: 'succeeded',
      result:
        kind === 'pr'
          ? { prUrl }
          : kind === 'merge'
            ? { landedSha: sha, output: 'Fast-forward', rebased: false, rebaseSkipped: 'off' }
            : { head: sha, output: 'Successfully rebased' },
    })
    const reply = await asked
    expect(reply.ok).toBe(true)
    const [record] = await effectsOn(o, id)
    expect(record).toMatchObject({ kind: ISSUE_GIT_KIND[kind], status: 'succeeded', machineId })
    if (kind === 'pr') expect(reply.issue.prUrl).toBe(prUrl)
    if (kind === 'merge') expect(reply.issue.landedSha).toBe(sha)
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
    // The machine process's model call, which the `issue.assistant` run passes (POD-8167).
    Object.assign(o.reg.live, { modelCall: complete })

    await o.call.issues.refreshAssistant({ id })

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

describe('issues.action answers as before', () => {
  async function started(opts: { worktree?: boolean } = {}) {
    const { o, id } = await withIssue()
    await o.reg.issues.crud.update(o.reg.issues.reports.store.serverWriter, id, {
      machineId: o.machineId,
      branch: 'issue/1-merge-me',
      parentBranch: 'main',
      ...(opts.worktree === false ? {} : { worktreePath: '/p/.worktrees/merge-me' }),
    })
    return { o, id }
  }

  it("a failure answers ok: false with its sentence and git's words; the record failed with its reason", async () => {
    const { o, id } = await started()
    const asked = o.call.issues.action({ id, kind: 'merge' })
    const command = await openCommand(o, o.machineId, 'merge')
    await endCommandAsMachine(o.store, command.id, {
      state: 'failed',
      reason: 'root-not-on-parent',
      result: {
        currentBranch: 'dev',
        output: "repo root at /p is on 'dev', not the parent branch 'main'.",
      },
    })
    const reply = await asked
    expect(reply).toMatchObject({ ok: false, output: expect.stringContaining("is on 'dev'") })
    const [record] = await effectsOn(o, id)
    expect(record?.status).toBe('failed')
    expect(record?.error?.code).toBe('root-not-on-parent')
    expect((await o.reg.issues.reports.get(id))?.landedAt).toBeUndefined()
  })

  it('a refusal answers as the refusal it always was, and writes no record', async () => {
    const { o, id } = await withIssue()
    await expect(o.call.issues.action({ id, kind: 'merge' })).rejects.toThrow('issue not started')
    expect(await effectsOn(o, id)).toEqual([])
  })

  it('9: a merge with a freed worktree is asked without one; a rebase or a pull request is refused', async () => {
    const { o, id } = await started({ worktree: false })
    await expect(o.call.issues.action({ id, kind: 'rebase' })).rejects.toThrow(NO_WORKTREE_TEXT)
    await expect(o.call.issues.action({ id, kind: 'pr' })).rejects.toThrow(NO_WORKTREE_TEXT)
    const asked = o.call.issues.action({ id, kind: 'merge' })
    const command = await openCommand(o, o.machineId, 'merge')
    expect(JSON.parse(command.bodyJson).worktreePath).toBeUndefined()
    await endCommandAsMachine(o.store, command.id, {
      state: 'succeeded',
      result: { landedSha: 'def456', rebased: false, rebaseSkipped: 'no-worktree' },
    })
    expect(await asked).toMatchObject({ ok: true, issue: { landedSha: 'def456' } })
  })

  it('an issue stamped as landed is answered without a command', async () => {
    const { o, id } = await started()
    const asked = o.call.issues.action({ id, kind: 'merge' })
    const command = await openCommand(o, o.machineId, 'merge')
    await endCommandAsMachine(o.store, command.id, {
      state: 'succeeded',
      result: { landedSha: 'abc123', rebased: false },
    })
    await asked
    const again = await o.call.issues.action({ id, kind: 'merge' })
    expect(again).toMatchObject({ ok: true, output: expect.stringContaining('already landed') })
    expect(await o.store.machineCommands.openOfKind(o.machineId, ISSUE_GIT_KIND.merge)).toEqual([])
  })
})

describe('the answer for a record not ended at the bound (3, 12)', () => {
  const row = (over: Partial<EffectRow>): EffectRow =>
    ({
      id: 'eff_1',
      kind: ISSUE_GIT_KIND.merge,
      target: { kind: 'issue', id: 'iss_1' },
      input: {},
      result: undefined,
      cancelRequested: false,
      status: 'pending',
      error: undefined,
      deadlineAt: Date.parse('2026-12-11T10:10:00.000Z'),
      attempts: 0,
      stage: undefined,
      machineId: asMachineId('m-box') as MachineId,
      ...over,
    }) as EffectRow
  const name = async () => 'build-box'

  it('waiting: names the machine and the deadline, says nothing was merged, and how to cancel', async () => {
    expect(await answerOf('merge', 'eff_1', row({}), name)).toEqual({
      ok: false,
      waiting: true,
      output:
        'Waiting for build-box; the merge is queued until 2026-12-11T10:10:00.000Z. Nothing was merged yet. Cancel it with: podium command cancel eff_1',
    })
  })

  it('running: says it can no longer be cancelled and how to follow it', async () => {
    expect(
      await answerOf('merge', 'eff_1', row({ status: 'running', stage: 'merging' }), name),
    ).toMatchObject({
      ok: false,
      waiting: true,
      output: expect.stringContaining('running on build-box (merging)'),
    })
  })

  it("expired and cancelled: not waiting, ok: false, with the record's words", async () => {
    for (const status of ['expired', 'cancelled'] as const) {
      const answer = await answerOf(
        'merge',
        'eff_1',
        row({ status, error: { code: 'start-by-passed', message: 'It was not started in time' } }),
        name,
      )
      expect(answer).toEqual({ ok: false, output: 'It was not started in time' })
    }
  })
})
