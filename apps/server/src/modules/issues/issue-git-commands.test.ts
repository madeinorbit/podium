/**
 * AN ISSUE'S REBASE, PULL REQUEST AND MERGE ARE MACHINE COMMANDS (POD-8067).
 *
 * Over a real registry and store, the daemon played by the test (`endCommandAsMachine`,
 * `reportBatchToServer`):
 *  - the kinds, their request (refusals, the answered landed case, the bodies, the ten minutes),
 *    and who may ask (the issue's write scope, not machine use);
 *  - every end of a merge: a success stamps the issue and schedules the close job in the ending
 *    transaction; a failure, an expiry, a cancel and a machine deletion leave the issue as it was;
 *    the same end twice is one stamp and one job;
 *  - the close job: it closes once, repairs a stamp with no close, and changes nothing twice;
 *  - two processes on one database: asked in one, reported and closed through the other.
 * The adapter `issues.action` is `git-effects.test.ts`; the git work is the daemon's
 * (`apps/daemon/src/machine-commands/issue-git.test.ts`).
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asIssueId,
  asMachineId,
  asMutationId,
  firstAdminMemberId,
  mintDeviceId,
  type UserId,
} from '@podium/model'
import { issueMergeStatus, issuePrStatus, issueRebaseStatus } from '@podium/protocol/command-status'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { SessionRegistry } from '../../live/relay'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import type { IssueRow, SessionStore } from '../../store'
import { memberFacts } from '../../store/fixtures/test-support'
import { runJobNow, runJobTwice } from '../../test-support/jobs'
import { endCommandAsMachine } from '../../test-support/machine-command-end'
import { reportBatchToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { testRecordWritingStores } from '../../test-support/record-writing-stores'
import { seedRows } from '../../test-support/seed-rows'
import { commandRecordInput } from '../effects/published-input'
import { jobKinds } from '../jobs/kinds'
import {
  announceEnded,
  cancelMachineCommand,
  commandEndedContext,
  createMachineCommand,
  effectIdOfCommand,
  endCommandsOfDeletedMachine,
  expireDueCommands,
  getMachineCommand,
  machineCommandKinds,
} from '../machine-commands'
import { FINISH_LANDING_JOB, ISSUE_FINISH_LANDING } from './finish-landing-job'
import {
  endIssueMerge,
  endIssuePr,
  ISSUE_GIT_KIND,
  ISSUE_GIT_START_BY_MS,
  NO_WORKTREE_TEXT,
} from './issue-git-commands'

const BOX = asMachineId('m-8067-box')
const REPO = '/work/project'
const WORKTREE = '/work/project/.worktrees/issue-1-x'
const BRANCH = 'issue/1-x'
const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const WRITER = 'usr_8067_writer' as UserId

const stores: SessionStore[] = []
const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
  for (const store of stores.splice(0).reverse()) await store.close()
})

async function addBox(store: SessionStore): Promise<void> {
  await store.machines.upsertMachine({
    id: BOX,
    name: 'build-box',
    hostname: 'build-box',
    tokenHash: 'build-box',
    ownerUserId: await firstAdminMemberId(store),
    assignment: { server: false, agentExecution: true },
  })
  await store.repos.addRepo(REPO, BOX)
}

/** Write columns of an issue row as a fixture (no command, no session's turn). */
async function setColumns(store: SessionStore, issueId: string, columns: Partial<IssueRow>) {
  const row = await store.issues.getIssue(asIssueId(issueId))
  if (!row) throw new Error(`no issue ${issueId}`)
  await seedRows(
    store,
    async () => await store.issues.upsertIssue(fixtureWriteScope(), { ...row, ...columns }),
  )
}

/** A registry over `path` with the box and an issue started on it (rows only). */
async function setUp(path = ':memory:', opts: { worktree?: 'there' | 'pending' | 'none' } = {}) {
  const store = await openTestStore(path)
  stores.push(store)
  await addBox(store)
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  const writer = reg.issues.reports.store.serverWriter
  const issue = await reg.issues.crud.create(writer, {
    repoPath: REPO,
    machineId: BOX,
    title: 'merge me',
    startNow: false,
  })
  const worktree = opts.worktree ?? 'there'
  await reg.issues.crud.update(writer, issue.id, {
    branch: BRANCH,
    parentBranch: 'main',
    ...(worktree === 'none' ? {} : { worktreePath: WORKTREE }),
  })
  if (worktree === 'pending') {
    await setColumns(store, issue.id, { worktreePendingSince: new Date().toISOString() })
  }
  const owner = await firstAdminMemberId(store)
  return { store, reg, id: issue.id, owner }
}

type SetUp = Awaited<ReturnType<typeof setUp>>

/** A person's ask, through `effects.create`, as the client apps send it. */
async function ask(
  s: SetUp,
  kind: keyof typeof ISSUE_GIT_KIND,
  as: { user: UserId; role: 'admin' | 'member' } = { user: s.owner, role: 'admin' },
) {
  const id = mintDeviceId('eff_')
  const reply = await s.reg.services.syncWrite.submit(
    {
      mutationId: asMutationId(mintDeviceId('mut_')),
      command: 'effects.create',
      version: 1,
      input: { id, kind: ISSUE_GIT_KIND[kind], target: { kind: 'issue', id: s.id }, input: {} },
    },
    userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, as.user, as.role),
    'trpc',
  )
  return { id, commandId: `effect:${id}`, reply }
}

const recordOf = async (store: SessionStore, commandId: string) =>
  await store.effects.get(effectIdOfCommand(commandId) as string)

const closeJob = async (store: SessionStore, issueId: string) =>
  await store.database.jobs.get(store.workspaceId, ISSUE_FINISH_LANDING.kind, issueId)

const runCloseJob = async (s: { store: SessionStore; reg: SessionRegistry }, issueId: string) =>
  await runJobNow(s.store.database, jobKinds, {
    kind: ISSUE_FINISH_LANDING.kind,
    workspace: s.store.workspaceId,
    key: issueId,
    services: async () => s.reg.services,
  })

const merged = {
  state: 'succeeded' as const,
  result: { landedSha: SHA, output: 'Fast-forward', rebased: false },
}

describe('the kinds', () => {
  it('are defined with their status and request, no recheck, and their ends; the close job is defined', () => {
    for (const [kind, view] of [
      [ISSUE_GIT_KIND.rebase, issueRebaseStatus],
      [ISSUE_GIT_KIND.pr, issuePrStatus],
      [ISSUE_GIT_KIND.merge, issueMergeStatus],
    ] as const) {
      const defined = machineCommandKinds.get(kind)
      expect(defined?.status?.view).toBe(view)
      expect(defined?.status?.request).toBeDefined()
      expect(defined?.recheck).toBeUndefined()
      expect(view.cancel).toBe('before-start')
    }
    expect(machineCommandKinds.endedHandlers(ISSUE_GIT_KIND.merge)).toContain(endIssueMerge)
    expect(machineCommandKinds.endedHandlers(ISSUE_GIT_KIND.pr)).toContain(endIssuePr)
    expect(jobKinds.get(ISSUE_FINISH_LANDING.kind)).toBe(FINISH_LANDING_JOB)
    expect(FINISH_LANDING_JOB.lane).toBe('worker')
  })

  it('publish only the issue: never a path or a branch', () => {
    const body = {
      issueId: 'iss_1',
      repoPath: REPO,
      worktreePath: WORKTREE,
      branch: BRANCH,
      parentBranch: 'main',
      autoRebase: true,
    }
    for (const kind of Object.values(ISSUE_GIT_KIND)) {
      expect(commandRecordInput(kind, body)).toEqual({ issueId: 'iss_1' })
    }
  })

  it('12: the steps and the waiting line read as the person sees them', () => {
    expect(issueMergeStatus.title).toBe('Merge')
    expect(issuePrStatus.title).toBe('Create pull request')
    expect(issueRebaseStatus.title).toBe('Rebase')
    expect(Object.keys(issueMergeStatus.stages ?? {})).toEqual(['rebasing', 'checking', 'merging'])
  })
})

describe('the request (rows only, one unit of work)', () => {
  it('1: a merge is one command for the issue machine, in its repository partition, for ten minutes', async () => {
    const s = await setUp()
    const before = Date.now()
    const { id, commandId, reply } = await ask(s, 'merge')
    expect(reply.outcome).toBe('applied')
    const command = await getMachineCommand(s.store, commandId)
    expect(command).toMatchObject({
      state: 'waiting',
      machineId: BOX,
      partition: `repo:${BOX}:${REPO}`,
      onBehalfOf: s.owner,
      body: {
        issueId: s.id,
        repoPath: REPO,
        worktreePath: WORKTREE,
        branch: BRANCH,
        parentBranch: 'main',
        // The workspace's setting, on by default.
        autoRebase: true,
      },
    })
    const record = await s.store.effects.get(id)
    expect(record).toMatchObject({ kind: 'issue.merge', status: 'pending', machineId: BOX })
    expect(record?.deadlineAt).toBeGreaterThanOrEqual(before + ISSUE_GIT_START_BY_MS)
    expect(record?.deadlineAt).toBeLessThanOrEqual(Date.now() + ISSUE_GIT_START_BY_MS)
  })

  it('4: two merges in one repository share one partition, so they run one after the other', async () => {
    const s = await setUp()
    const first = await ask(s, 'merge')
    const second = await ask(s, 'rebase')
    expect((await getMachineCommand(s.store, first.commandId))?.partition).toBe(
      (await getMachineCommand(s.store, second.commandId))?.partition,
    )
  })

  it('9: no worktree (or one still being made): a rebase and a pull request are refused with the sentence; a merge is asked without one', async () => {
    for (const worktree of ['none', 'pending'] as const) {
      const s = await setUp(':memory:', { worktree })
      for (const kind of ['rebase', 'pr'] as const) {
        const { id, reply } = await ask(s, kind)
        expect(reply).toMatchObject({
          outcome: 'rejected',
          refusal: { message: NO_WORKTREE_TEXT },
        })
        expect(await s.store.effects.get(id)).toBeUndefined()
      }
      const { commandId, reply } = await ask(s, 'merge')
      expect(reply.outcome).toBe('applied')
      expect((await getMachineCommand(s.store, commandId))?.body).not.toHaveProperty('worktreePath')
    }
  })

  it('refuses an issue not started, and writes nothing', async () => {
    const s = await setUp()
    const other = await s.reg.issues.crud.create(s.reg.issues.reports.store.serverWriter, {
      repoPath: REPO,
      title: 'never started',
      startNow: false,
    })
    const { id, reply } = await ask({ ...s, id: other.id }, 'merge')
    expect(reply).toMatchObject({ outcome: 'rejected', refusal: { message: 'issue not started' } })
    expect(await s.store.effects.get(id)).toBeUndefined()
  })

  it('a landed issue is answered without a command, and its close is asked for again', async () => {
    const s = await setUp()
    // Stamped by an earlier merge whose close job is gone.
    await setColumns(s.store, s.id, { landedAt: new Date().toISOString(), landedSha: SHA })
    expect(await closeJob(s.store, s.id)).toBeUndefined()
    const { id, reply } = await ask(s, 'merge')
    expect(reply.outcome).toBe('applied')
    expect(await s.store.effects.get(id)).toMatchObject({
      status: 'succeeded',
      result: { alreadyLanded: true, landedSha: SHA },
    })
    expect(await s.store.machineCommands.openOfKind(BOX, ISSUE_GIT_KIND.merge)).toEqual([])
    expect(await closeJob(s.store, s.id)).toBeDefined()
  })

  it('10: a writer of the issue with no use of its machine may still merge', async () => {
    const s = await setUp()
    await memberFacts(s.store).create({
      id: WRITER,
      displayName: 'Writer',
      role: 'member',
      createdAt: '2026-01-01T00:00:00.000Z',
      disabledAt: null,
    })
    const { commandId, reply } = await ask(s, 'merge', { user: WRITER, role: 'member' })
    expect(reply.outcome).toBe('applied')
    expect((await getMachineCommand(s.store, commandId))?.onBehalfOf).toBe(WRITER)
  })
})

describe('the ends', () => {
  it('1, A: a merge that succeeded stamps the issue and schedules its close in the ending transaction; nothing parked', async () => {
    const s = await setUp()
    const { commandId } = await ask(s, 'merge')
    await endCommandAsMachine(s.store, commandId, merged)
    expect(await recordOf(s.store, commandId)).toMatchObject({
      status: 'succeeded',
      result: { landedSha: SHA },
    })
    const issue = await s.reg.issues.reports.get(s.id)
    expect(issue?.landedAt).toEqual(expect.any(String))
    expect(issue?.landedSha).toBe(SHA)
    // Not closed by the end: the job closes it.
    expect(issue?.stage).not.toBe('done')
    expect(await closeJob(s.store, s.id)).toBeDefined()
    expect(await s.reg.machineReports.parked()).toEqual([])
  })

  it('B: the same end twice is one stamp and one job row', async () => {
    const s = await setUp()
    const { commandId } = await ask(s, 'merge')
    await endCommandAsMachine(s.store, commandId, merged)
    const stamped = (await s.reg.issues.reports.get(s.id))?.landedAt
    const row = await s.store.machineCommands.get(commandId)
    await s.store.transact(async () => await announceEnded(commandEndedContext(s.store), [row!]))
    expect((await s.reg.issues.reports.get(s.id))?.landedAt).toBe(stamped)
    expect(
      await s.store.database.jobs.ofKind(s.store.workspaceId, ISSUE_FINISH_LANDING.kind),
    ).toMatchObject([{ key: s.id }])
  })

  it('3, 6, 7, A, B: every other end leaves the issue unstamped, schedules nothing, and never throws', async () => {
    const s = await setUp()
    for (const [state, reason] of [
      ['failed', 'root-not-on-parent'],
      ['failed', 'not-fast-forward'],
      ['failed', 'conflict'],
      ['failed', 'dirty'],
      ['failed', 'timeout'],
      ['failed', 'not-done'],
      ['unknown', 'interrupted'],
    ] as const) {
      const { commandId } = await ask(s, 'merge')
      await endCommandAsMachine(s.store, commandId, { state, reason, result: { output: reason } })
      expect(await recordOf(s.store, commandId)).toMatchObject({ error: { code: reason } })
    }
    // A cancel while it waits: nothing reaches the machine later.
    const waiting = await ask(s, 'merge')
    await cancelMachineCommand(s.store, waiting.commandId)
    expect((await recordOf(s.store, waiting.commandId))?.status).toBe('cancelled')
    // Ten minutes with no machine: expired, and never run later.
    const late = await ask(s, 'merge')
    const T = Date.now()
    await s.store.transact(
      async () =>
        await expireDueCommands(s.store, 100, { now: () => T + ISSUE_GIT_START_BY_MS + 1_000 }),
    )
    expect(await recordOf(s.store, late.commandId)).toMatchObject({
      status: 'expired',
      error: { code: 'start-by-passed' },
    })
    expect((await getMachineCommand(s.store, late.commandId))?.state).not.toBe('waiting')
    // The machine removed.
    const gone = await ask(s, 'merge')
    await s.store.transact(async () => await endCommandsOfDeletedMachine(s.store, BOX, Date.now()))
    expect(await recordOf(s.store, gone.commandId)).toMatchObject({
      error: { code: 'machine-deleted' },
    })
    const issue = await s.reg.issues.reports.get(s.id)
    expect(issue?.landedAt).toBeUndefined()
    expect(await closeJob(s.store, s.id)).toBeUndefined()
    expect(await s.reg.machineReports.parked()).toEqual([])
  })

  it('8: a pull request that exists now writes its URL on the issue; a failed one writes nothing', async () => {
    const s = await setUp()
    const failed = await ask(s, 'pr')
    await endCommandAsMachine(s.store, failed.commandId, {
      state: 'failed',
      reason: 'not-signed-in',
      result: { output: 'The GitHub CLI (gh) is not signed in on this machine.' },
    })
    expect((await s.reg.issues.reports.get(s.id))?.prUrl).toBeUndefined()
    const { commandId } = await ask(s, 'pr')
    const url = 'https://github.com/example/project/pull/7'
    await endCommandAsMachine(s.store, commandId, {
      state: 'succeeded',
      result: { prUrl: url, prExisted: true },
    })
    expect((await s.reg.issues.reports.get(s.id))?.prUrl).toBe(url)
  })
})

describe('the close job', () => {
  it('1: closes the stamped issue once; run twice it changes nothing', async () => {
    const s = await setUp()
    const { commandId } = await ask(s, 'merge')
    await endCommandAsMachine(s.store, commandId, merged)
    const [first, second] = await runJobTwice(s.store.database, jobKinds, {
      kind: ISSUE_FINISH_LANDING.kind,
      workspace: s.store.workspaceId,
      key: s.id,
      services: async () => s.reg.services,
    })
    expect(first?.outcome).toBe('done')
    expect(second?.outcome).toBe('done')
    const issue = await s.reg.issues.reports.get(s.id)
    expect(issue).toMatchObject({ stage: 'done', closedReason: 'done', landedSha: SHA })
    expect(issue?.gitState).toMatchObject({ merged: true, ahead: 0 })
    expect(await closeJob(s.store, s.id)).toBeUndefined()
  })

  it('2: a stamp left without its close (a stop between them) is closed by the job', async () => {
    const s = await setUp()
    await setColumns(s.store, s.id, { landedAt: new Date().toISOString() })
    expect((await runCloseJob(s, s.id))?.outcome).toBe('done')
    expect((await s.reg.issues.reports.get(s.id))?.stage).toBe('done')
  })

  it('an issue gone, never stamped or closed already: done, nothing written', async () => {
    const s = await setUp()
    expect((await runCloseJob(s, s.id))?.outcome).toBe('done')
    expect((await s.reg.issues.reports.get(s.id))?.stage).not.toBe('done')
    expect((await runCloseJob(s, 'iss_8067_gone'))?.outcome).toBe('done')
  })
})

describe('4 (A): asked in an api process, reported to the machine process, closed through the API services', () => {
  it('the report stamps in the machine process; its close job closes; nothing parked', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'issue-git-processes-')), 'podium.db')
    // THE MACHINE PROCESS: the live composition; the issue's rows are written here.
    const machine = await setUp(file)
    // THE API PROCESS: its own handle, the data composition only (a ledger; no registry).
    const api = await openTestStore(file)
    stores.push(api)
    await testRecordWritingStores(api.database, {
      now: Date.now,
      effectExecutors: { get: () => undefined },
    }).store(api.workspaceId)
    const kind = machineCommandKinds.get(ISSUE_GIT_KIND.merge)
    const planned = await kind!.status!.request!.build(
      {},
      { kind: 'issue', id: machine.id },
      userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, machine.owner, 'admin'),
      { store: api, now: Date.now() } as never,
    )
    if (!('body' in planned)) throw new Error(`not planned: ${JSON.stringify(planned)}`)
    const { command } = await createMachineCommand(api, {
      kind: ISSUE_GIT_KIND.merge,
      machineId: planned.machineId,
      partition: planned.partition,
      body: planned.body,
      onBehalfOf: machine.owner,
      ...(planned.startBy === undefined ? {} : { startBy: planned.startBy }),
    })

    const { epoch } = await machine.store.machineCommands.heads(BOX, Date.now())
    await machine.store.transact(async () => {
      const row = await machine.store.machineCommands.get(command.id)
      await machine.store.machineCommands.handOver({
        id: command.id,
        afterSeq: (row?.seq ?? 1) - 1,
        epoch,
        bodyJson: row?.bodyJson ?? '{}',
        now: Date.now(),
      })
    })
    await reportBatchToServer(machine.reg, BOX, [
      { kind: 'machineCommandStarted', body: { epoch, id: command.id } },
      { kind: 'machineCommandResult', body: { epoch, id: command.id, ...merged } },
    ])
    // 5: the same result again (a resent report): applied once.
    await reportBatchToServer(machine.reg, BOX, [
      { kind: 'machineCommandResult', body: { epoch, id: command.id, ...merged } },
    ])
    expect(await machine.reg.machineReports.parked()).toEqual([])
    expect(await recordOf(api, command.id)).toMatchObject({ status: 'succeeded' })
    expect((await api.issues.getIssue(asIssueId(machine.id)))?.landedSha).toBe(SHA)
    expect(await closeJob(api, machine.id)).toBeDefined()
    expect((await runCloseJob(machine, machine.id))?.outcome).toBe('done')
    expect((await api.issues.getIssue(asIssueId(machine.id)))?.closedAt).toEqual(expect.any(String))
  })
})
