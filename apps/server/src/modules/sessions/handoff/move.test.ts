/**
 * MOVING A SESSION IS A SAVED RECORD AND MACHINE COMMANDS (POD-8072), against one real store on
 * the leg's engine. The roles and the harness: `test-support/session-move.ts`. A new service
 * between two legs is another process: a server restart. The end-to-end cases of the acceptance
 * list are `move.end-to-end.test.ts`.
 */
import type { HandoffBaseExport, SessionRunCommandBody } from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { asSystemWrite } from '../../../plain-command-scope'
import {
  EFFECT,
  ISSUE,
  MoveHarness,
  PACKAGE,
  SESSION,
  SHA,
  SOURCE_CWD,
  SOURCE_REPO,
  SRC,
  TARGET_CWD,
  TARGET_REPO,
  TGT,
} from '../../../test-support/session-move'
import { commandEndedContext } from '../../machine-commands'
import { loginWaitId } from '../../machines/sandbox-login-refs'
import { failLoginWaits, holdRunForLogin, releaseStartWaits } from '../login-start'
import { runCommandId } from '../run-command'
import { createRunCommand } from '../run-request'
import { cancelMove, moveLegId, occupiedWorktreePaths } from './move'
import { openMove } from './move-open'

let h: MoveHarness

beforeEach(async () => {
  h = await MoveHarness.open()
})

afterEach(async () => {
  await h.close()
})

const open = async (accountableMember?: Parameters<MoveHarness['open']>[0]) =>
  await h.open(accountableMember)
const connect = async (machineId: Parameters<MoveHarness['connect']>[0]) =>
  await h.connect(machineId)
const report = async (...args: Parameters<MoveHarness['report']>) => await h.report(...args)
const restart = async () => await h.restart()
const moveOf = async () => await h.moveOf()
const row = async () => await h.row()
const command = async (id: string) => await h.command(id)

const binding = (moveId: string) => ({
  transferId: moveId,
  sessionId: SESSION,
  agentKind: 'claude-code' as const,
  fromMachineId: SRC,
  toMachineId: TGT,
  observationGeneration: 1,
  delegation: {
    actor: SESSION,
    onBehalfOf: h.admin,
    grantedScope: { kind: 'all' as const },
    parentBindingId: null,
  },
})

/** Through the import's success, a restart between every two legs: answers the move id. */
async function throughImport(): Promise<string> {
  await connect(SRC)
  await connect(TGT)
  const opened = await open()
  expect(opened.kind).toBe('opened')
  await connect(TGT)
  const id = opened.move.id
  expect(opened.move.step).toBe('preparing')
  const prepare = moveLegId(id, { leg: 'prepare', round: 1 })
  expect(await command(prepare)).toMatchObject({ machineId: TGT, handedOver: true })
  await report(TGT, prepare, { state: 'succeeded', result: { have: [SHA(1)] } })
  await restart()
  const exportId = moveLegId(id, { leg: 'export', round: 1 })
  expect(await command(exportId)).toMatchObject({
    machineId: SRC,
    body: { basis: [SHA(1)], cwd: SOURCE_CWD },
  })
  await h.writePackage(exportId)
  await report(SRC, exportId, {
    state: 'succeeded',
    result: { worktreeName: 'issue-42', sizeBytes: PACKAGE.length, binding: binding(id) },
  })
  await restart()
  const importId = moveLegId(id, { leg: 'import' })
  expect(await command(importId)).toMatchObject({
    machineId: TGT,
    handedOver: true,
    body: { repoPath: TARGET_REPO, worktreeName: 'issue-42', occupiedWorktreePaths: [] },
  })
  await report(TGT, importId, {
    state: 'succeeded',
    result: { cwd: TARGET_CWD, worktreeRoot: TARGET_CWD, observationGeneration: 2 },
  })
  await restart()
  return id
}

describe('a move between two machines', () => {
  it('ends done across restarts: the row on the target, its launch, the record, no file', async () => {
    const id = await throughImport()
    const commitSource = moveLegId(id, { leg: 'commit-source' })
    await report(SRC, commitSource, { state: 'succeeded' })
    await restart()
    const commitTarget = moveLegId(id, { leg: 'commit-target' })
    expect(commitTarget).not.toBe(commitSource)
    await report(TGT, commitTarget, { state: 'succeeded' })
    const ended = await h.store.machineMoves.get(id)
    expect(ended).toMatchObject({ outcome: 'done', targetCwd: TARGET_CWD })
    expect(await row()).toMatchObject({ machineId: TGT, cwd: TARGET_CWD })
    expect((await row()).handoffTargetMachineId ?? null).toBeNull()
    const launch = await command(runCommandId.forTransition(SESSION, `adopt:${id}:target-launch`))
    expect(launch).toMatchObject({ machineId: TGT })
    expect((launch?.body as SessionRunCommandBody).wish.adoptedBinding).toMatchObject({
      transferId: id,
      role: 'target',
    })
    expect(await h.store.effects.get(EFFECT)).toMatchObject({
      status: 'succeeded',
      result: { ok: true, newCwd: TARGET_CWD },
    })
    expect(await h.fileRows(id)).toBe(0)
  })

  describe('a draft, which sits in the project folder', () => {
    /** The session in the project folder, on a task that was never started. */
    const drafted = async () => {
      const issue = await h.store.issues.getIssue(ISSUE)
      if (!issue) throw new Error('no issue')
      const { writes } = commandEndedContext(h.store).ledger
      await asSystemWrite(
        async () =>
          await writes.system('issues.server').commit({
            write: async () =>
              await h.store.issues.applyWorktreeEnd(
                ISSUE,
                {
                  machineId: { wrote: SRC, to: null },
                  worktreePath: { wrote: issue.worktreePath ?? null, to: null },
                  branch: { wrote: issue.branch ?? null, to: null },
                },
                new Date().toISOString(),
              ),
          }),
      )
      await asSystemWrite(
        async () =>
          await writes.system('sessions.lifecycle').commit({
            write: async (scope) =>
              await h.store.sessions.updateColumns(
                scope,
                SESSION,
                { cwd: SOURCE_REPO },
                { machineId: SRC },
              ),
          }),
      )
    }
    /** Every leg, with what the two daemons answered about the folder. */
    const moved = async (
      base: HandoffBaseExport,
      landed: { cwd: string; worktreeRoot: string; branch?: string },
    ) => {
      await connect(SRC)
      await connect(TGT)
      const { id } = (await open()).move
      const leg = (name: Parameters<typeof moveLegId>[1]) => moveLegId(id, name)
      const prepare = leg({ leg: 'prepare', round: 1 })
      await report(TGT, prepare, { state: 'succeeded', result: { have: [SHA(1)] } })
      const exportId = leg({ leg: 'export', round: 1 })
      const asked = (await command(exportId))?.body
      await h.writePackage(exportId)
      const result = { worktreeName: 'issue-42', sizeBytes: PACKAGE.length, binding: binding(id) }
      await report(SRC, exportId, { state: 'succeeded', result: { ...result, base } })
      await report(TGT, leg({ leg: 'import' }), {
        state: 'succeeded',
        result: { ...landed, observationGeneration: 2 },
      })
      await report(SRC, leg({ leg: 'commit-source' }), { state: 'succeeded' })
      await report(TGT, leg({ leg: 'commit-target' }), { state: 'succeeded' })
      expect(await h.store.machineMoves.get(id)).toMatchObject({ outcome: 'done' })
      return { asked, notice: ((await h.record())?.result as { notice?: string }).notice }
    }
    const NOTHING = { work: false, files: 0, names: [], branches: [] }

    it("with nothing of its own goes on in the target's project folder, and stays a draft", async () => {
      await drafted()
      const { asked, notice } = await moved(NOTHING, {
        cwd: TARGET_REPO,
        worktreeRoot: TARGET_REPO,
      })
      expect(asked).toMatchObject({
        cwd: SOURCE_REPO,
        base: { branch: expect.stringMatching(/^issue\/42/), alone: false },
      })
      expect(notice).toBeUndefined()
      expect(await row()).toMatchObject({ machineId: TGT, cwd: TARGET_REPO })
      expect(await h.store.issues.getIssue(ISSUE)).toMatchObject({
        machineId: TGT,
        repoPath: TARGET_REPO,
        worktreePath: null,
        branch: null,
      })
      expect(await h.store.machineCommands.openOfKind(SRC, 'worktree.free')).toEqual([])
    })

    it('with work gets a worktree and a branch, on its task as after a start', async () => {
      await drafted()
      const { notice } = await moved(
        { ...NOTHING, work: true, files: 7, names: ['a', 'b', 'c', 'd', 'e'] },
        { cwd: TARGET_CWD, worktreeRoot: TARGET_CWD, branch: 'issue/42-2' },
      )
      expect(await h.store.issues.getIssue(ISSUE)).toMatchObject({
        machineId: TGT,
        repoPath: TARGET_REPO,
        worktreePath: TARGET_CWD,
        branch: 'issue/42-2',
      })
      expect(notice).toBe(
        'Its work is on the branch issue/42-2, in a worktree of its own. 7 uncommitted files stayed on src-box: a, b, c, d, e and 2 more. Others may use that folder, so only files this agent wrote itself were taken along.',
      )
    })

    it('takes everything along only from a sandbox no other agent uses', async () => {
      await drafted()
      await h.store.cloudMachines.insert({
        machineId: SRC,
        size: 'medium',
        purpose: 'sandbox',
        provider: null,
        madeForIssueId: null,
        createdByUserId: h.admin,
        createdAt: new Date().toISOString(),
      })
      const { asked } = await moved(NOTHING, { cwd: TARGET_REPO, worktreeRoot: TARGET_REPO })
      expect(asked).toMatchObject({ base: { alone: true } })
    })
  })

  it('refuses, with nothing written, a target whose copy has a folder as its origin', async () => {
    const [repo] = await h.store.repos.listRepos(TGT)
    if (!repo) throw new Error('no target repository')
    await h.store.repos.removeRepo(repo.path, TGT)
    await h.store.repos.addRepo('/home/project', TGT, '/srv/mirrors/project.git')
    await expect(open()).rejects.toThrow(
      /^tgt-box has a repository of this name in \/home\/project, but its origin there is a folder/,
    )
    expect(await moveOf()).toBeNull()
    expect((await row()).handoffTargetMachineId ?? null).toBeNull()
  })

  it('a full disk ends the move with its own sentence, the session still on its machine', async () => {
    await connect(SRC)
    await connect(TGT)
    const { move } = await open()
    await report(TGT, moveLegId(move.id, { leg: 'prepare', round: 1 }), {
      state: 'failed',
      reason: 'disk-full',
    })
    expect(await h.store.machineMoves.get(move.id)).toMatchObject({
      outcome: 'failed',
      reason: 'prepare-disk-full',
    })
    expect((await h.record())?.error?.message).toBe(
      'The disk of tgt-box is full, so the session stayed on src-box. Free some space on tgt-box, then move it again.',
    )
    expect(await row()).toMatchObject({ machineId: SRC, status: 'live' })
  })

  it('into a sandbox: the launch waits for the login, and a login that fails keeps it there', async () => {
    // Nothing of the person's is signed in to Claude Code: the sandbox waits for a sign-in.
    await h.store.cloudMachines.insert({
      machineId: TGT,
      size: 'medium',
      purpose: 'sandbox',
      provider: null,
      madeForIssueId: null,
      createdByUserId: h.admin,
      createdAt: new Date().toISOString(),
    })
    const signedOut = (await h.store.machines.getMachine(TGT))?.inventory
    await h.store.machines.setMachineInventory(
      TGT,
      JSON.stringify({
        ...signedOut,
        agents: (signedOut?.agents ?? []).map((agent) => ({ ...agent, login: { state: 'out' } })),
      }),
    )
    const id = await throughImport()
    await report(SRC, moveLegId(id, { leg: 'commit-source' }), { state: 'succeeded' })
    await report(TGT, moveLegId(id, { leg: 'commit-target' }), { state: 'succeeded' })
    const launchId = runCommandId.forTransition(SESSION, `adopt:${id}:target-launch`)
    expect(await h.store.machineMoves.get(id)).toMatchObject({ outcome: 'done' })
    const setup = (await row()).startWaitsOn
    if (!setup?.startsWith('project-setup:')) throw new Error('move did not wait for project setup')
    expect(await command(launchId)).toBeUndefined()
    await report(TGT, setup, { state: 'succeeded', result: { ran: false, failed: false, log: '' } })
    const waiting = await row()
    expect(waiting).toMatchObject({
      machineId: TGT,
      startWaitsOn: loginWaitId('sign-in', TGT, 'claude-code'),
    })
    expect(await command(launchId)).toBeUndefined()

    await failLoginWaits(h.store, [waiting], 'the login did not come')
    expect(await row()).toMatchObject({ status: 'hibernated', machineId: TGT, adoptMoveId: id })

    // Asked for again and signed in: the run carries the move's binding.
    await asSystemWrite(
      async () =>
        await commandEndedContext(h.store)
          .ledger.writes.system('sessions.lifecycle')
          .commit({
            write: async (scope) =>
              await holdRunForLogin(h.store, scope, await row(), {
                id: runCommandId.fresh(SESSION, 'again'),
                wish: { origin: 'request' },
              }),
          }),
    )
    await releaseStartWaits(h.store, TGT, [await row()])
    const run = await command(runCommandId.fresh(SESSION, 'again'))
    expect((run?.body as SessionRunCommandBody).wish.adoptedBinding).toMatchObject({
      transferId: id,
      role: 'target',
    })
  })

  it('tells the target only of the folders that may be in the way, on a machine with thousands', async () => {
    const at = (id: string, cwd: string, more = {}) => ({
      ...{ id, cwd, machineId: TGT, status: 'hibernated', deletedAt: null },
      ...more,
    })
    const rows = [
      ...Array.from({ length: 5_000 }, (_, n) => at(`ses_${n}`, `/src/app/.worktrees/other-${n}`)),
      at('ses_same', '/linked/app/.worktrees/issue-42/apps/web'),
      at('ses_twice', '/linked/app/.worktrees/issue-42/apps/web'),
      at('ses_longer_name', '/src/app/.worktrees/issue-420'),
      at('ses_over', '/src/app/.worktrees/issue-42', { status: 'exited' }),
      at(SESSION, '/src/app/.worktrees/issue-42'),
    ]
    const sessions = vi.spyOn(h.store.sessions, 'sessionsOnMachine').mockResolvedValue(rows as never)
    const target = { sessionId: SESSION, worktreeName: '.worktrees/issue-42' }
    expect(await occupiedWorktreePaths(h.store, TGT, target)).toEqual([
      '/linked/app/.worktrees/issue-42/apps/web',
    ])
    sessions.mockRestore()
  })

  it('refuses every start of the session while the move is open', async () => {
    await connect(SRC)
    await connect(TGT)
    await open()
    await expect(
      createRunCommand(h.store, {
        id: runCommandId.fresh(SESSION, 'x'),
        sessionId: SESSION,
        machineId: SRC,
        cwd: SOURCE_CWD,
        wish: { origin: 'request' },
      }),
    ).rejects.toThrow(/handoff-open/)
  })

  it('a second ask to the same target joins; another target is refused', async () => {
    await open()
    expect((await open()).kind).toBe('opened')
    const other = await openMove(h.store, {
      sessionId: SESSION,
      targetMachineId: TGT,
      effectId: 'eff_other',
      asker: { requestedBy: `user:${h.admin}`, accountableMember: h.admin },
    })
    expect(other.kind).toBe('joined')
  })

  it('an agent with no accountable member is refused and nothing is written', async () => {
    await expect(open(null)).rejects.toThrow('no-accountable-member')
    expect(await moveOf()).toBeNull()
    expect((await row()).handoffTargetMachineId ?? null).toBeNull()
  })

  it('a cancel in preparing ends cancelled: the mark is cleared and the prepare cancelled', async () => {
    const opened = await open()
    const ctx = commandEndedContext(h.store)
    const answer = await asSystemWrite(
      async () =>
        await ctx.ledger.writes
          .system('sessions.lifecycle')
          .commit({ write: async (scope) => await cancelMove(ctx, scope, opened.move) }),
    )
    expect(answer.result).toMatchObject({ ok: true })
    expect(await h.store.machineMoves.get(opened.move.id)).toMatchObject({ outcome: 'cancelled' })
    expect((await row()).handoffTargetMachineId ?? null).toBeNull()
    expect(await command(moveLegId(opened.move.id, { leg: 'prepare', round: 1 }))).toMatchObject({
      state: 'cancelled',
    })
    expect((await row()).machineId).toBe(SRC)
  })

  it('no common base: round 2 asks the target about the source tips', async () => {
    await connect(SRC)
    await connect(TGT)
    const { move } = await open()
    await report(TGT, moveLegId(move.id, { leg: 'prepare', round: 1 }), {
      state: 'succeeded',
      result: { have: [SHA(9)] },
    })
    await report(SRC, moveLegId(move.id, { leg: 'export', round: 1 }), {
      state: 'failed',
      reason: 'no-common-base',
      result: { tips: [SHA(1), SHA(2)] },
    })
    expect(await command(moveLegId(move.id, { leg: 'prepare', round: 2 }))).toMatchObject({
      machineId: TGT,
      body: { round: 2, ask: [SHA(1), SHA(2)] },
    })
    expect(await moveOf()).toMatchObject({ step: 'preparing', round: 2 })
  })

  it('retirement not confirmed: failed with that reason, and no run anywhere', async () => {
    await connect(SRC)
    await connect(TGT)
    const { move } = await open()
    await report(TGT, moveLegId(move.id, { leg: 'prepare', round: 1 }), {
      state: 'succeeded',
      result: { have: [SHA(1)] },
    })
    await report(SRC, moveLegId(move.id, { leg: 'export', round: 1 }), {
      state: 'failed',
      reason: 'retirement-unconfirmed',
    })
    const ended = await h.store.machineMoves.get(move.id)
    expect(ended?.outcome).not.toBeNull()
    expect(ended?.reason).toContain('retirement-unconfirmed')
    for (const machineId of [SRC, TGT]) {
      expect(await h.store.machineCommands.openOfKind(machineId, 'session.run')).toEqual([])
    }
    expect((await row()).handoffTargetMachineId ?? null).toBeNull()
  })

  it('target-kept: the next run carries the move binding through adopt_move_id', async () => {
    const id = await throughImport()
    await report(SRC, moveLegId(id, { leg: 'commit-source' }), { state: 'succeeded' })
    await report(TGT, moveLegId(id, { leg: 'commit-target' }), {
      state: 'failed',
      reason: 'commit-failed',
    })
    expect(await h.store.machineMoves.get(id)).toMatchObject({ outcome: 'target-kept' })
    expect(await row()).toMatchObject({ machineId: TGT, adoptMoveId: id })
    const later = await createRunCommand(h.store, {
      id: runCommandId.fresh(SESSION, 'later'),
      sessionId: SESSION,
      machineId: TGT,
      cwd: TARGET_CWD,
      wish: { origin: 'request' },
    })
    expect((later.command.body as SessionRunCommandBody).wish.adoptedBinding).toMatchObject({
      transferId: id,
      role: 'target',
    })
    expect(await h.fileRows(id)).toBe(0)
  })

  it('the session deleted in committing-source: removed from both machines', async () => {
    const id = await throughImport()
    expect(await moveOf()).toMatchObject({ step: 'committing-source' })
    await h.deleteSession('session')
    expect(await h.store.machineMoves.get(id)).toMatchObject({ outcome: 'session-deleted' })
    for (const machineId of [SRC, TGT]) {
      const removals = await h.store.machineCommands.openOfKind(machineId, 'session.remove')
      expect(removals.length).toBeGreaterThan(0)
    }
    expect(await h.fileRows(id)).toBe(0)
  })
})
