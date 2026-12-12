/**
 * THE ISSUE ROW AT THE END OF ITS PLANNED WORKTREE (POD-8068): one test per row of the end table
 * (`issue-worktree-end.ts`), through the real start and the real end handlers. The start is rows
 * only, so no daemon is attached: the test ends each command as its machine would
 * (`endCommandAsMachine`), cancels it, or expires it.
 */
import {
  asSessionId,
  BUILTIN_HARNESS_KINDS,
  firstAdminMemberId,
  type IssueId,
  type SessionId,
} from '@podium/model'
import type { SessionRunCommandBody } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import { reportInventoryToServer } from '../../test-support/daemon-inventory'
import { settledEffects } from '../../test-support/effects'
import { endCommandAsMachine } from '../../test-support/machine-command-end'
import { openTestStore } from '../../test-support/open-test-store'
import { seedRows } from '../../test-support/seed-rows'
import { firstStartRunId } from '../../test-support/session-run'
import {
  cancelMachineCommand,
  commandEndedContext,
  expireDueCommands,
  getMachineCommand,
} from '../machine-commands'
import { endSessionRun } from '../sessions/run-end'
import { endWorktreeEnsure } from './worktree-ensure-command'
import { freeWorktreeIfUnused } from './worktree-free-command'
import { worktreePartition } from './worktree-partition'

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
})

async function makeRegistry() {
  const store = await openTestStore(':memory:')
  const owner = await firstAdminMemberId(store)
  await store.machines.upsertMachine({
    id: store.hostMachine!.id,
    name: 'test-host',
    hostname: 'test-host',
    tokenHash: 'test',
    ownerUserId: owner,
    assignment: { server: true, agentExecution: true },
  })
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  await store.repos.addRepo('/r', store.hostMachine!.id, 'git@github.com:example/r.git')
  // An issue start asks for a terminal driver: the machine's saved inventory names one.
  await reportInventoryToServer(reg, store.hostMachine!.id, {
    os: 'linux',
    arch: 'x64',
    agents: BUILTIN_HARNESS_KINDS.map((kind) => ({
      kind,
      installed: true,
      login: { state: 'in' as const },
    })),
    tools: [],
    runtimeDrivers: [{ harness: 'claude-code', id: 'claude-pty', family: 'terminal' }],
  })
  return { reg, store, owner }
}

type Reg = Awaited<ReturnType<typeof makeRegistry>>

const writerOf = (r: Reg) => r.reg.services.issues.reports.store.serverWriter

async function newIssue(r: Reg, title = 'Planned'): Promise<IssueId> {
  const issue = await r.reg.services.issues.crud.create(writerOf(r), {
    repoPath: '/r',
    title,
    startNow: false,
    stage: 'proposed',
    // Pinned: with no daemon attached nothing else could place it.
    machineId: r.store.hostMachine!.id,
  })
  return issue.id
}

/** Start the issue: the row write, the session's launch record run (POD-8400), and its run. */
async function start(r: Reg, id: IssueId): Promise<{ sessionId: SessionId; runId: string }> {
  const started = await r.reg.services.issues.gitWorkflow.start(id)
  await settledEffects(r.store, r.reg.live.effects?.runner)
  const sessionId = asSessionId(String((started as { agentId?: string }).agentId))
  return { sessionId, runId: firstStartRunId(sessionId) }
}

const issueRow = async (r: Reg, id: IssueId) => (await r.store.issues.getIssue(id))!

/** The issue deleted (a tombstone): the end handlers find no issue to write. */
const deleteIssue = async (r: Reg, id: IssueId) => {
  const row = await issueRow(r, id)
  await seedRows(
    r.store,
    async () =>
      await r.store.issues.upsertIssue(fixtureWriteScope(), {
        ...row,
        deletedAt: new Date().toISOString(),
      }),
  )
}
const commentsOf = async (r: Reg, id: IssueId) =>
  (await r.store.issues.listIssueComments(id)).map((comment) => comment.body)

const PATH = '/r/.worktrees/issue-1-planned'
const BRANCH = 'issue/1-planned'

describe('a start is rows only', () => {
  it('writes the planned worktree, pending, with the session and its run, and asks no machine', async () => {
    const r = await makeRegistry()
    const id = await newIssue(r)
    const { sessionId, runId } = await start(r, id)
    expect(await issueRow(r, id)).toMatchObject({
      worktreePath: PATH,
      branch: BRANCH,
      stage: 'in_progress',
      worktreePendingSince: expect.any(String),
    })
    expect((await r.store.sessions.getSession(sessionId))?.status).toBe('starting')
    expect((await getMachineCommand(r.store, runId))?.state).toBe('waiting')
  })
})

describe('around a planned worktree', () => {
  it('a session spawned into it (an agent spawn, a wake) adopts the plan, without create', async () => {
    const r = await makeRegistry()
    const id = await newIssue(r)
    await start(r, id)
    const { sessionId } = await r.reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: PATH,
      issueId: id,
      machineId: r.store.hostMachine!.id,
    })
    const run = await getMachineCommand(r.store, firstStartRunId(sessionId))
    const body = run?.body as SessionRunCommandBody
    expect(body.wish.firstStart?.workFolder).toEqual({
      issueId: id,
      repoPath: '/r',
      path: PATH,
      branch: BRANCH,
    })
    // Nothing was written on the issue for it, so its end writes nothing there.
    expect(body.wish.issueWorktree).toBeUndefined()
  })

  it('a free of a closed issue answers starting while its worktree is pending (acceptance 11)', async () => {
    const r = await makeRegistry()
    const id = await newIssue(r)
    await start(r, id)
    const row = await issueRow(r, id)
    await seedRows(
      r.store,
      async () =>
        await r.store.issues.upsertIssue(fixtureWriteScope(), {
          ...row,
          stage: 'done',
          closedAt: new Date().toISOString(),
        }),
    )
    expect(await freeWorktreeIfUnused(r.store, id)).toBe('starting')
    expect(
      await r.store.machineCommands.openOfKind(r.store.hostMachine!.id, 'worktree.free'),
    ).toHaveLength(0)
  })
})

describe('the end table, by session.run', () => {
  it('a result with the work folder: the result path, pending cleared, the rest kept', async () => {
    const r = await makeRegistry()
    const id = await newIssue(r)
    const { sessionId, runId } = await start(r, id)
    await endCommandAsMachine(r.store, runId, {
      state: 'succeeded',
      result: { workFolder: { path: PATH, branch: BRANCH, created: true }, cwd: PATH },
    })
    const row = await issueRow(r, id)
    expect(row).toMatchObject({ worktreePath: PATH, branch: BRANCH, stage: 'in_progress' })
    expect(row.worktreePendingSince ?? null).toBeNull()
    expect((await r.store.sessions.getSession(sessionId))?.cwd).toBe(PATH)
  })

  it('failed in the work-folder step, a first start that made the branch: all put back', async () => {
    const r = await makeRegistry()
    const id = await newIssue(r)
    const { sessionId, runId } = await start(r, id)
    await endCommandAsMachine(r.store, runId, {
      state: 'failed',
      reason: 'missing-parent-branch',
      result: {
        step: 'work-folder',
        reason: 'missing-parent-branch',
        detail: { startPoints: ['refs/heads/main'] },
      },
    })
    const row = await issueRow(r, id)
    expect(row.worktreePath ?? null).toBeNull()
    expect(row.branch ?? null).toBeNull()
    expect(row.stage).toBe('proposed')
    expect(row.worktreePendingSince ?? null).toBeNull()
    const session = (await r.store.sessions.getSession(sessionId))!
    expect(session.status).toBe('exited')
    expect(session.spawnFailure).toContain('The parent branch main is not on test-host')
    expect(session.lifecycle?.failure?.reason).toContain(
      'The parent branch main is not on test-host',
    )
  })

  it('failed in the work-folder step with the branch already there: only the path is put back', async () => {
    const r = await makeRegistry()
    const id = await newIssue(r)
    await r.reg.services.issues.crud.update(writerOf(r), id, { branch: BRANCH })
    const { sessionId, runId } = await start(r, id)
    await endCommandAsMachine(r.store, runId, {
      state: 'failed',
      reason: 'missing-branch',
      result: { step: 'work-folder', reason: 'missing-branch', detail: { branch: BRANCH } },
    })
    const row = await issueRow(r, id)
    expect(row.worktreePath ?? null).toBeNull()
    expect(row.branch).toBe(BRANCH)
    expect(row.stage).toBe('in_progress')
    expect((await r.store.sessions.getSession(sessionId))?.spawnFailure).toBe(
      `${BRANCH} is not on test-host`,
    )
  })

  it('no work folder and never handed over (a cancel): a first start is put back', async () => {
    const r = await makeRegistry()
    const id = await newIssue(r)
    const { runId } = await start(r, id)
    await cancelMachineCommand(r.store, runId)
    const row = await issueRow(r, id)
    expect(row.worktreePath ?? null).toBeNull()
    expect(row.branch ?? null).toBeNull()
    expect(row.stage).toBe('proposed')
    expect(row.worktreePendingSince ?? null).toBeNull()
  })

  it('the machine deleted while the run waits: a first start is put back', async () => {
    const r = await makeRegistry()
    const id = await newIssue(r)
    const { sessionId, runId } = await start(r, id)
    await r.store.transact(
      async () => await r.reg.machineCommands.onMachineDeleted(r.store.hostMachine!.id),
    )
    expect(await getMachineCommand(r.store, runId)).toMatchObject({
      state: 'failed',
      reason: 'machine-deleted',
    })
    const row = await issueRow(r, id)
    expect(row.stage).toBe('proposed')
    expect(row.worktreePath ?? null).toBeNull()
    expect(row.worktreePendingSince ?? null).toBeNull()
    expect((await r.store.sessions.getSession(sessionId))?.status).toBe('exited')
  })

  it('unknown: the planned path is kept for the next start to adopt, pending cleared', async () => {
    const r = await makeRegistry()
    const id = await newIssue(r)
    const { runId } = await start(r, id)
    await endCommandAsMachine(r.store, runId, { state: 'unknown', reason: 'daemon-restarted' })
    const row = await issueRow(r, id)
    expect(row).toMatchObject({ worktreePath: PATH, branch: BRANCH, stage: 'in_progress' })
    expect(row.worktreePendingSince ?? null).toBeNull()
  })

  it('a column that moved on is left, and named in a comment', async () => {
    const r = await makeRegistry()
    const id = await newIssue(r)
    const { runId } = await start(r, id)
    await r.reg.services.issues.crud.update(writerOf(r), id, { stage: 'review' })
    await cancelMachineCommand(r.store, runId)
    const row = await issueRow(r, id)
    expect(row.stage).toBe('review')
    expect(row.branch ?? null).toBeNull()
    expect(await commentsOf(r, id)).toEqual([
      'Not put back, because it changed while the worktree was being made: the stage.',
    ])
  })
})

describe('the end handlers are robust (POD-8058 rule 3b)', () => {
  /**
   * The issue closed while its first start waited; the run made the folder and then failed, so the
   * session exits and the run's end asks for the free of the closed issue's worktree, the one next
   * command a session.run end creates. Machine revoked: the free is refused `machine-unknown`.
   */
  async function failAfterFolder(revoke: boolean) {
    const r = await makeRegistry()
    const id = await newIssue(r)
    const { sessionId, runId } = await start(r, id)
    const row = await issueRow(r, id)
    await seedRows(
      r.store,
      async () =>
        await r.store.issues.upsertIssue(fixtureWriteScope(), {
          ...row,
          stage: 'done',
          closedAt: new Date().toISOString(),
        }),
    )
    if (revoke) await r.store.machines.revokeMachine(r.store.hostMachine!.id)
    await endCommandAsMachine(r.store, runId, {
      state: 'failed',
      reason: 'spawn claude ENOENT',
      result: {
        step: 'start',
        workFolder: { path: PATH, branch: BRANCH, created: true },
      },
    })
    return { r, id, sessionId, runId }
  }

  it('the next command (the free) is stored when the machine is there (the control)', async () => {
    const { r, sessionId } = await failAfterFolder(false)
    expect((await r.store.sessions.getSession(sessionId))?.status).toBe('exited')
    expect(
      await r.store.machineCommands.openOfKind(r.store.hostMachine!.id, 'worktree.free'),
    ).toHaveLength(1)
  })

  it('the next command refused for a revoked machine: nothing throws, the run ends named', async () => {
    const { r, id, sessionId, runId } = await failAfterFolder(true)
    expect(await getMachineCommand(r.store, runId)).toMatchObject({ state: 'failed' })
    expect((await r.store.sessions.getSession(sessionId))?.status).toBe('exited')
    expect(
      await r.store.machineCommands.openOfKind(r.store.hostMachine!.id, 'worktree.free'),
    ).toHaveLength(0)
    // The issue keeps the folder the run made; the page still offers "Remove worktree".
    const row = await issueRow(r, id)
    expect(row.worktreePath).toBe(PATH)
    expect(row.worktreePendingSince ?? null).toBeNull()
  })

  it('the issue row gone: nothing is written and nothing throws', async () => {
    const r = await makeRegistry()
    const id = await newIssue(r)
    const { sessionId, runId } = await start(r, id)
    await deleteIssue(r, id)
    await endCommandAsMachine(r.store, runId, {
      state: 'failed',
      result: { step: 'work-folder', reason: 'missing-repository', detail: { repoPath: '/r' } },
    })
    expect((await r.store.sessions.getSession(sessionId))?.status).toBe('exited')
  })

  it('the same end twice changes nothing the second time', async () => {
    const r = await makeRegistry()
    const id = await newIssue(r)
    const { runId } = await start(r, id)
    await cancelMachineCommand(r.store, runId)
    const once = await issueRow(r, id)
    const ended = (await getMachineCommand(r.store, runId))!
    await r.store.transact(
      async () =>
        await endSessionRun(ended, commandEndedContext(r.store), new Date().toISOString()),
    )
    const twice = await issueRow(r, id)
    expect(twice).toMatchObject({
      stage: once.stage,
      branch: once.branch,
      worktreePath: once.worktreePath,
    })
    expect(await commentsOf(r, id)).toEqual([])
  })

  it('an expired end (never reached: no start-by) still puts a first start back', async () => {
    const r = await makeRegistry()
    const id = await newIssue(r)
    const { runId } = await start(r, id)
    // A first start waits for its machine with no time limit: the job never ends it…
    await r.store.transact(async () => await expireDueCommands(r.store, 100, { now: DAY_LATER }))
    expect((await getMachineCommand(r.store, runId))?.state).toBe('waiting')
    // …and the handler, given that end anyway, puts the start back without throwing.
    const view = (await getMachineCommand(r.store, runId))!
    const expired = { ...view, state: 'expired' as const, reason: 'start-by-passed' }
    await r.store.transact(async () => await endSessionRun(expired, commandEndedContext(r.store)))
    const row = await issueRow(r, id)
    expect(row.stage).toBe('proposed')
    expect(row.worktreePendingSince ?? null).toBeNull()
  })
})

/** The command handed to its machine, as the hand-over pass marks it (no daemon here). */
async function handOver(r: Reg, id: string): Promise<void> {
  const row = (await r.store.machineCommands.get(id))!
  const { epoch } = await r.store.machineCommands.heads(row.machineId, Date.now())
  await r.store.transact(
    async () =>
      await r.store.machineCommands.handOver({
        id: row.id,
        afterSeq: row.seq - 1,
        epoch,
        bodyJson: row.bodyJson,
        now: Date.now(),
      }),
  )
}

/** A day after anything could be due: the expiry job's pass. */
const DAY_LATER = () => Date.now() + 24 * 60 * 60 * 1000

describe('time limits on both sides of the hand-over (rule 16)', () => {
  it('a first start has no start-by: it waits for its machine, before the hand-over and after it', async () => {
    const r = await makeRegistry()
    const id = await newIssue(r)
    const { runId } = await start(r, id)
    expect((await r.store.machineCommands.get(runId))?.startBy ?? null).toBeNull()
    const expire = async () =>
      await r.store.transact(async () => await expireDueCommands(r.store, 100, { now: DAY_LATER }))
    await expire()
    expect(await getMachineCommand(r.store, runId)).toMatchObject({
      state: 'waiting',
      handedOver: false,
    })
    await handOver(r, runId)
    await expire()
    expect(await getMachineCommand(r.store, runId)).toMatchObject({
      state: 'waiting',
      handedOver: true,
    })
    expect(await issueRow(r, id)).toMatchObject({
      worktreePath: PATH,
      stage: 'in_progress',
      worktreePendingSince: expect.any(String),
    })
  })
})

describe('worktree.ensure (B8)', () => {
  /** An issue with a session in the repository checkout, started again with its worktree gone. */
  async function issueWithSession(r: Reg) {
    const id = await newIssue(r)
    const { sessionId, runId } = await start(r, id)
    await endCommandAsMachine(r.store, runId, {
      state: 'succeeded',
      result: { workFolder: { path: PATH, branch: BRANCH, created: true }, cwd: PATH },
    })
    // Freed: the worktree is gone, the branch and the session stay; the session runs in the
    // repository's checkout now.
    await r.reg.services.issues.crud.update(writerOf(r), id, { worktreePath: null })
    await seedRows(
      r.store,
      async () =>
        await r.store.sessions.updateColumns(fixtureWriteScope(), sessionId, { cwd: '/r' }, {}),
    )
    await r.reg.services.issues.gitWorkflow.start(id)
    const ensure = (await r.store.machineCommands.openOfKindInPartition(
      worktreePartition(PATH),
      'worktree.ensure',
    ))!
    return { id, sessionId, ensureId: ensure.id }
  }

  it('one ensure, no second session; the issue reads pending', async () => {
    const r = await makeRegistry()
    const { id, ensureId } = await issueWithSession(r)
    expect(ensureId).toMatch(/^effect:eff_worktree-ensure_/)
    expect((await r.store.sessions.findSessionsByIssueIds([id])).length).toBe(1)
    expect((await issueRow(r, id)).worktreePendingSince).toEqual(expect.any(String))
  })

  it('has no start-by: it waits for its machine before the hand-over and after it', async () => {
    const r = await makeRegistry()
    const { id, ensureId } = await issueWithSession(r)
    expect((await r.store.machineCommands.get(ensureId))?.startBy ?? null).toBeNull()
    const expire = async () =>
      await r.store.transact(async () => await expireDueCommands(r.store, 100, { now: DAY_LATER }))
    await expire()
    expect((await getMachineCommand(r.store, ensureId))?.state).toBe('waiting')
    await handOver(r, ensureId)
    await expire()
    expect(await getMachineCommand(r.store, ensureId)).toMatchObject({
      state: 'waiting',
      handedOver: true,
    })
    expect((await issueRow(r, id)).worktreePendingSince).toEqual(expect.any(String))
  })

  it('succeeded: the path, pending cleared, and each session still there moves into it', async () => {
    const r = await makeRegistry()
    const { id, sessionId, ensureId } = await issueWithSession(r)
    await endCommandAsMachine(r.store, ensureId, { state: 'succeeded', result: { path: PATH } })
    const row = await issueRow(r, id)
    expect(row.worktreePath).toBe(PATH)
    expect(row.worktreePendingSince ?? null).toBeNull()
    expect((await r.store.sessions.getSession(sessionId))?.cwd).toBe(PATH)
  })

  it('failed: the path put back, and the failure is a comment on the issue', async () => {
    const r = await makeRegistry()
    const { id, ensureId } = await issueWithSession(r)
    await endCommandAsMachine(r.store, ensureId, {
      state: 'failed',
      reason: 'missing-branch',
      result: { reason: 'missing-branch', detail: { branch: BRANCH } },
    })
    const row = await issueRow(r, id)
    expect(row.worktreePath ?? null).toBeNull()
    expect(row.branch).toBe(BRANCH)
    expect(row.worktreePendingSince ?? null).toBeNull()
    expect(await commentsOf(r, id)).toContain(
      `The worktree was not made: ${BRANCH} is not on test-host. The sessions stay in their folders.`,
    )
  })

  it('the same end twice, and the issue gone, change nothing and never throw', async () => {
    const r = await makeRegistry()
    const { id, ensureId } = await issueWithSession(r)
    await endCommandAsMachine(r.store, ensureId, { state: 'succeeded', result: { path: PATH } })
    const ended = (await getMachineCommand(r.store, ensureId))!
    await r.store.transact(async () => await endWorktreeEnsure(ended, commandEndedContext(r.store)))
    expect((await issueRow(r, id)).worktreePath).toBe(PATH)
    await deleteIssue(r, id)
    await r.store.transact(async () => await endWorktreeEnsure(ended, commandEndedContext(r.store)))
  })
})
