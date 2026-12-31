/** Rows-only api requests and end handlers, with no live services composed. Both store engines. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asIssueId,
  asMachineId,
  asSessionId,
  firstAdminMemberId,
  type SessionId,
} from '@podium/model'
import { worktreeGcRunKey } from '@podium/protocol'
import {
  commandStatusText,
  worktreeFreeStatus,
  worktreeRemoveStatus,
} from '@podium/protocol/command-status'
import { normalizeSettings } from '@podium/runtime'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { composeWorkspaceLedger, type LedgerComposition } from '../../ledger-composition'
import type { IssueRow, SessionStore } from '../../store'
import { issueRowFixture } from '../../test-support/issue-row'
import { endCommandAsMachine } from '../../test-support/machine-command-end'
import { openTestStore } from '../../test-support/open-test-store'
import { testStoreEngine } from '../../test-support/pg-test-database'
import { testRecordWritingStores } from '../../test-support/record-writing-stores'
import { seedRows } from '../../test-support/seed-rows'
import { commandRecordInput } from '../effects/published-input'
import { defineHousekeepingJobs } from '../housekeeping/jobs'
import { housekeepingJob, scheduleHousekeeping } from '../housekeeping/schedule'
import { createJobKinds } from '../jobs/kinds'
import { heldJobStores, JobRunner } from '../jobs/runner'
import {
  cancelMachineCommand,
  commandEndedContext,
  createMachineCommand,
  effectIdOfCommand,
  expireDueCommands,
  getMachineCommand,
  machineCommandKinds,
} from '../machine-commands'
import { orderPark } from '../sessions/park-command'
import { createRunCommand } from '../sessions/run-request'
import { stopIssueRows, stopSessionRows } from '../sessions/stop-rows'
import { endWorktreeFree, endWorktreeRemove } from './worktree-command-end'
import {
  cancelIssueWorktreeFrees,
  cancelWorktreeFrees,
  freeWorktreeIfUnused,
} from './worktree-free-command'
import { worktreePartition } from './worktree-partition'
import {
  orderWorktreeRemoval,
  planWorktreeRemoval,
  WORKTREE_REMOVE_KIND,
} from './worktree-remove-command'

const M = asMachineId('machine-8069')
const I = asIssueId('iss_8069')
const S = asSessionId('session-8069')
const WT = '/repo/.worktrees/issue'
const AT = '2026-12-10T00:00:00.000Z'
let store: SessionStore
let ledger: LedgerComposition
let temp: string
let location: string
const extraStores: SessionStore[] = []
const principal = () => userCommandPrincipal(store.workspaceId, firstAdminMemberId(), 'admin')
const write = () => ledger.writes.system('sessions.lifecycle')
const ports = () => ({ store, writer: write(), now: () => Date.parse(AT) })
const commands = async (kind = WORKTREE_REMOVE_KIND as string) =>
  await store.machineCommands.openOfKind(M, kind)
const row = async () => (await store.issues.getIssue(I))!
async function updateIssue(patch: Partial<IssueRow>) {
  await seedRows(
    store,
    async () => await store.issues.upsertIssue(fixtureWriteScope(), { ...(await row()), ...patch }),
  )
}
async function session(id: SessionId = S, extra: Record<string, unknown> = {}) {
  await seedRows(
    store,
    async () =>
      await store.sessions.insertSession(fixtureWriteScope(), {
        id,
        ownerUserId: firstAdminMemberId(),
        agentKind: 'claude-code',
        cwd: WT,
        title: 'Work',
        name: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: 'claude-code',
        resumeValue: id,
        status: 'live',
        exitCode: null,
        durableLabel: `label-${id}`,
        createdAt: AT,
        finalActivityAt: AT,
        lastResumedAt: null,
        machineId: M,
        issueId: I,
        archived: false,
        workState: null,
        ...extra,
      } as never),
  )
}
const removed = {
  outcome: 'removed',
  worktreeRemoved: true,
  branchDeleted: true,
  branch: 'issue/test',
}
async function ask() {
  expect(await orderWorktreeRemoval(store, I, principal())).toMatchObject({ ok: true })
  return (await commands())[0]!.id
}
beforeEach(async () => {
  temp = mkdtempSync(join(tmpdir(), 'worktree-rows-'))
  location = join(temp, 'db')
  store = await openTestStore(location, M)
  await store.machines.upsertMachine({
    id: M,
    name: 'build-box',
    hostname: 'build-box',
    tokenHash: 'test',
    ownerUserId: firstAdminMemberId(),
    assignment: { server: false, agentExecution: true },
  })
  await store.repos.addRepo('/repo', M)
  const repoId = await store.repos.resolveIssueRepoId('/repo', M)
  await store.issues.upsertIssue(
    fixtureWriteScope(),
    issueRowFixture({
      id: I,
      repoId,
      repoPath: '/repo',
      seq: 8069,
      ownerUserId: firstAdminMemberId(),
      createdByActor: firstAdminMemberId(),
      createdByOnBehalfOf: firstAdminMemberId(),
      machineId: M,
      stage: 'done',
      closedAt: AT,
      branch: 'issue/test',
      parentId: null,
      worktreePath: WT,
      linearId: null,
    }),
  )
  await store.attachChangeLog()
  ledger = composeWorkspaceLedger(store, { now: Date.now }).ledger
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const extra of extraStores.splice(0)) await extra.close()
  await store.close()
  rmSync(temp, { recursive: true, force: true })
})

describe('cleanup on rows', () => {
  it('creates a visible waiting command, and applies a report once from another process composition', async () => {
    const id = await ask()
    expect(await getMachineCommand(store, id)).toMatchObject({
      state: 'waiting',
      handedOver: false,
      onBehalfOf: principal().user,
      partition: worktreePartition(WT),
    })
    const record = await store.effects.get(effectIdOfCommand(id)!)
    expect(
      commandStatusText(worktreeRemoveStatus, {
        ...record!,
        kind: 'issue.cleanup',
        cancelRequested: false,
        machineOnline: false,
        machineName: 'build-box',
      }).line,
    ).toContain('Waiting for build-box')
    expect((await row()).worktreePath).toBe(WT)
    const machineStore = await openTestStore(
      location,
      M,
      testStoreEngine() === 'pg' ? {} : { secondWriter: true, migrateAtBoot: false },
    )
    extraStores.push(machineStore)
    await machineStore.attachChangeLog()
    composeWorkspaceLedger(machineStore, { now: Date.now })
    await endCommandAsMachine(machineStore, id, { state: 'succeeded', result: removed })
    const ended = (await getMachineCommand(machineStore, id))!
    await machineStore.transact(
      async () => await endWorktreeRemove(ended, commandEndedContext(machineStore)),
    )
    expect(await row()).toMatchObject({ worktreePath: null, branch: null })
    const comments = await store.issues.listIssueComments(I)
    expect(comments).toHaveLength(1)
    expect(comments[0]).toMatchObject({
      author: 'system:cleanup',
      actor: principal().user,
      onBehalfOf: principal().user,
    })
    expect(
      await store.events.listEventsSince(0, { kinds: ['issue.cleaned'], subject: I }),
    ).toHaveLength(1)
  })
  it('never expires, before or after hand-over; cancel before hand-over touches no issue fields', async () => {
    const id = await ask()
    await expireDueCommands(store, 100, { now: () => Date.now() + 100 * 86400000 })
    expect((await getMachineCommand(store, id))?.state).toBe('waiting')
    await cancelMachineCommand(store, id)
    expect(await row()).toMatchObject({ worktreePath: WT, branch: 'issue/test' })
    const next = await ask()
    const command = (await store.machineCommands.get(next))!
    await store.machineCommands.handOver({
      id: next,
      epoch: 1,
      afterSeq: command.seq - 1,
      bodyJson: command.bodyJson,
      now: Date.now(),
    })
    await expireDueCommands(store, 100, { now: () => Date.now() + 100 * 86400000 })
    expect((await getMachineCommand(store, next))?.endedAt).toBeNull()
  })
  it('a reopen cancels a waiting cleanup, and a late result only applies removed-folder facts', async () => {
    const id = await ask()
    await store.transact(async () => {
      await cancelIssueWorktreeFrees(store, I)
      await updateIssue({ stage: 'in_progress', closedAt: null })
    })
    expect((await getMachineCommand(store, id))?.state).toBe('cancelled')
    const command = (await getMachineCommand(store, id))!
    await store.transact(
      async () =>
        await endWorktreeRemove(
          { ...command, state: 'succeeded', result: removed },
          commandEndedContext(store),
        ),
    )
    expect(await row()).toMatchObject({
      stage: 'in_progress',
      branch: 'issue/test',
      worktreePath: null,
    })
    expect(await store.issues.listIssueComments(I)).toEqual([])
  })
  it('the worker expiry transaction ends both kinds without live services', async () => {
    const planned = await planWorktreeRemoval(store, I, principal())
    if ('kind' in planned) throw new Error('cleanup plan refused')
    const before = Date.now() - 1
    await createMachineCommand(store, {
      ...planned,
      effectId: 'eff_expire-cleanup',
      kind: 'issue.cleanup',
      startBy: before,
    })
    await createMachineCommand(store, {
      effectId: 'eff_expire-free',
      kind: 'worktree.free',
      machineId: M,
      partition: worktreePartition(WT),
      body: { issueId: I, repoPath: '/repo', worktreePath: WT, sessionIds: [] },
      startBy: before,
    })
    const second = await openTestStore(
      location,
      M,
      testStoreEngine() === 'pg' ? {} : { secondWriter: true, migrateAtBoot: false },
    )
    extraStores.push(second)
    const workerStore = await testRecordWritingStores(second.database).store(store.workspaceId)
    await workerStore.transact(
      async () => await expireDueCommands(workerStore, 100, { now: () => Date.now() + 1000 }),
    )
    for (const id of ['effect:eff_expire-cleanup', 'effect:eff_expire-free']) {
      expect((await getMachineCommand(workerStore, id))?.state).toBe('expired')
      expect(await workerStore.effects.get(effectIdOfCommand(id)!)).toMatchObject({
        status: 'expired',
        error: { code: 'start-by-passed' },
      })
    }
    expect(await row()).toMatchObject({ branch: 'issue/test', worktreePath: WT })
  })
  it('a resume cancels a waiting branch-only cleanup in its transaction', async () => {
    await updateIssue({ worktreePath: null })
    await session(S, { status: 'hibernated' })
    const id = await ask()
    expect((await getMachineCommand(store, id))?.partition).toBe(`repo:${M}:/repo`)
    await createRunCommand(store, {
      id: 'resume-branch-only',
      sessionId: S,
      machineId: M,
      cwd: WT,
      wish: { origin: 'request' },
    })
    expect((await getMachineCommand(store, id))?.state).toBe('cancelled')
    expect((await getMachineCommand(store, 'resume-branch-only'))?.state).toBe('waiting')
  })
  it('refuses open issues and open handoffs, and an opening handoff cancels a waiting free', async () => {
    await updateIssue({ stage: 'in_progress', closedAt: null })
    expect(await orderWorktreeRemoval(store, I, principal())).toMatchObject({ ok: false })
    await updateIssue({ stage: 'done', closedAt: AT })
    await session(S, { status: 'hibernated', handoffTargetMachineId: asMachineId('other-box') })
    expect(await planWorktreeRemoval(store, I, principal())).toMatchObject({
      kind: 'conflict',
      message: expect.stringContaining('handoff-open'),
    })
    expect(await freeWorktreeIfUnused(store, I)).toBe('handoff-open')
    await seedRows(
      store,
      async () =>
        await store.sessions.updateColumns(fixtureWriteScope(), S, {
          handoffTargetMachineId: null,
        }),
    )
    expect(await freeWorktreeIfUnused(store, I)).toBe('stored')
    const free = (await commands('worktree.free'))[0]!
    await store.transact(async () => {
      await cancelWorktreeFrees(store, M, WT)
      await seedRows(
        store,
        async () =>
          await store.sessions.updateColumns(fixtureWriteScope(), S, {
            handoffTargetMachineId: asMachineId('other-box'),
          }),
      )
    })
    expect((await getMachineCommand(store, free.id))?.state).toBe('cancelled')
  })
  it.each([
    'kept-dirty',
    'not-merged',
    'in-use',
    'detached',
    'refused',
  ])('keeps the issue for %s and shows a sentence on its status', async (outcome) => {
    const id = await ask()
    await endCommandAsMachine(store, id, {
      state: 'succeeded',
      result: { outcome, worktreeRemoved: false, branchDeleted: false, changes: [' M a.txt'] },
    })
    expect(await row()).toMatchObject({ worktreePath: WT, branch: 'issue/test' })
    expect(await store.effects.get(effectIdOfCommand(id)!)).toMatchObject({
      status: 'failed',
      error: { code: outcome },
    })
    expect(
      worktreeRemoveStatus.reasons[outcome as keyof typeof worktreeRemoveStatus.reasons],
    ).toBeTruthy()
  })
  it('includes a tombstoned session whose process removal has not ended', async () => {
    await session(S, { deletedAt: AT, status: 'exited' })
    await createMachineCommand(store, {
      id: 'removal-still-running',
      machineId: M,
      kind: 'session.remove',
      partition: `session:${S}`,
      body: { sessionId: S },
    })
    const id = await ask()
    expect((await getMachineCommand(store, id))?.body).toMatchObject({ sessionIds: [S] })
  })
  it('records a partial removal, then clears the branch in a branch-only retry', async () => {
    const first = await ask()
    await endCommandAsMachine(store, first, {
      state: 'succeeded',
      result: {
        ...removed,
        outcome: 'refused',
        branchDeleted: false,
        reason: 'Git -d checks root HEAD',
      },
    })
    expect(await row()).toMatchObject({ worktreePath: null, branch: 'issue/test' })
    const second = await ask()
    expect((await getMachineCommand(store, second))?.partition).toBe(`repo:${M}:/repo`)
    await endCommandAsMachine(store, second, {
      state: 'succeeded',
      result: { ...removed, worktreeRemoved: false },
    })
    expect((await row()).branch).toBeNull()
    expect(await store.events.listEventsSince(0, { kinds: ['issue.cleaned'] })).toHaveLength(1)
  })
})

describe('stops and frees on rows', () => {
  it('the background worker asks for a reclaim free and records its count without live modules', async () => {
    await seedRows(
      store,
      async () =>
        await store.settings.setSettings(
          normalizeSettings({ worktreeGc: { mode: 'auto', afterDays: 14 } }),
        ),
    )
    const kinds = createJobKinds()
    defineHousekeepingJobs(kinds, () => Date.parse(AT) + 15 * 86400000)
    const kind = housekeepingJob('worktree-gc')
    expect(kind.lane).toBe('worker')
    const runner = new JobRunner({
      database: store.database,
      kinds,
      lane: 'worker',
      workspaceStore: testRecordWritingStores(store.database).workspaceStore,
    })
    try {
      await scheduleHousekeeping(store.database, store.workspaceId, 'worktree-gc', I)
      expect((await runner.runNow(kind.kind, store.workspaceId, I))?.error).toBeUndefined()
      const [free] = await commands('worktree.free')
      expect(free).toBeDefined()
      expect(JSON.parse(free!.bodyJson)).toMatchObject({ issueId: I, job: 'worktree-gc' })
      const issue = await row()
      const runKey = worktreeGcRunKey({
        issueId: I,
        worktreePath: WT,
        closedAt: AT,
        stage: issue.stage,
        closedReason: issue.closedReason ?? null,
        deletedAt: null,
        mode: 'auto',
        afterDays: 14,
      })
      expect(await store.maintenance.getCommand('worktree-gc', runKey)).toMatchObject({
        status: 'applied',
        asked: 1,
      })
      await scheduleHousekeeping(store.database, store.workspaceId, 'worktree-gc', I)
      expect((await runner.runNow(kind.kind, store.workspaceId, I))?.error).toBeUndefined()
      expect(await commands('worktree.free')).toHaveLength(1)
      // It looks again when its receipt goes, 14 days after the ask, not every hour.
      expect((await store.database.jobs.get(store.workspaceId, kind.kind, I))?.dueAt).toBe(
        Date.parse(AT) + (15 + 14) * 86400000,
      )
    } finally {
      await runner.close(0)
    }
  })
  it('a clean-up that runs months late still asks for nothing in use, reopened or taken over (POD-9534)', async () => {
    const settings = async (mode: 'auto' | 'propose' | 'off') =>
      await seedRows(
        store,
        async () =>
          await store.settings.setSettings(
            normalizeSettings({ worktreeGc: { mode, afterDays: 14 } }),
          ),
      )
    const kinds = createJobKinds()
    const late = Date.parse(AT) + 200 * 86400000
    defineHousekeepingJobs(kinds, () => late)
    const kind = housekeepingJob('worktree-gc').kind
    const runner = new JobRunner({
      database: store.database,
      kinds,
      lane: 'worker',
      workspaceStore: testRecordWritingStores(store.database).workspaceStore,
    })
    const run = async () => {
      await scheduleHousekeeping(store.database, store.workspaceId, 'worktree-gc', I)
      expect((await runner.runNow(kind, store.workspaceId, I))?.error).toBeUndefined()
      return await commands('worktree.free')
    }
    try {
      // The default setting only proposes, however late.
      await settings('propose')
      expect(await run()).toEqual([])
      await settings('off')
      expect(await run()).toEqual([])
      await settings('auto')
      // A session of another task works in the folder now.
      await session(S, { status: 'live', issueId: null })
      expect(await run()).toEqual([])
      await seedRows(
        store,
        async () =>
          await store.sessions.updateColumns(fixtureWriteScope(), S, { status: 'hibernated' }),
      )
      // Reopened since it was closed.
      await updateIssue({ stage: 'in_progress', closedAt: null, closedReason: null })
      expect(await run()).toEqual([])
      // Closed again a week ago: the wait counts from the last close.
      const again = new Date(late - 7 * 86400000).toISOString()
      await updateIssue({ stage: 'done', closedAt: again })
      expect(await run()).toEqual([])
      await updateIssue({ closedAt: AT })
      // Nothing uses it: one ask, never forced. The machine then checks for unsaved changes and
      // stranded commits itself (worktree-free-command.test.ts in the daemon).
      const [free, ...more] = await run()
      expect(more).toEqual([])
      const body = JSON.parse(free!.bodyJson)
      expect(body).toMatchObject({ issueId: I, worktreePath: WT, sessionIds: [S] })
      expect(body).not.toHaveProperty('forced')
    } finally {
      await runner.close(0)
    }
  })

  it('parks an open issue first, then asks for its free; hibernated siblings do not block it', async () => {
    await updateIssue({ stage: 'in_progress', closedAt: null })
    await session()
    await session(asSessionId('sleeping'), { status: 'hibernated' })
    expect(
      await stopSessionRows(ports(), { sessionId: S, principal: principal(), force: true }),
    ).toMatchObject({ ok: true, worktreeFreed: 'asked' })
    expect(await commands('worktree.free')).toHaveLength(0)
    const park = (await commands('session.park'))[0]!
    await endCommandAsMachine(store, park.id, { state: 'succeeded', result: { wasRunning: true } })
    const free = (await commands('worktree.free'))[0]!
    expect(JSON.parse(free.bodyJson)).toMatchObject({ forced: true })
    await endCommandAsMachine(store, free.id, {
      state: 'succeeded',
      result: { outcome: 'freed', branch: 'issue/test' },
    })
    expect(await row()).toMatchObject({
      worktreePath: null,
      branch: 'issue/test',
      stage: 'in_progress',
    })
  })
  it.each([
    'backlog',
    'in_progress',
  ] as const)('frees an archived %s issue only after every session park succeeds', async (stage) => {
    await updateIssue({ stage, closedAt: null, archived: true })
    const sibling = asSessionId('archived-sibling')
    for (const id of [S, sibling]) {
      await session(id, { status: 'hibernated', archived: true })
      await orderPark(store, { sessionId: id, machineId: M, durableLabel: `label-${id}` })
    }
    const parks = await commands('session.park')
    expect(parks).toHaveLength(2)
    expect(await commands('worktree.free')).toHaveLength(0)
    await endCommandAsMachine(store, parks[0]!.id, { state: 'succeeded' })
    expect(await commands('worktree.free')).toHaveLength(0)
    await endCommandAsMachine(store, parks[1]!.id, { state: 'succeeded' })
    const frees = await commands('worktree.free')
    expect(frees).toHaveLength(1)
    expect(JSON.parse(frees[0]!.bodyJson)).toMatchObject({
      issueId: I,
      worktreePath: WT,
      job: 'archive',
    })
    expect(JSON.parse(frees[0]!.bodyJson).forced).toBeUndefined()
    await endCommandAsMachine(store, frees[0]!.id, {
      state: 'succeeded',
      result: { outcome: 'freed', branch: 'issue/test' },
    })
    expect(await row()).toMatchObject({
      stage,
      archived: true,
      closedAt: null,
      worktreePath: null,
      branch: 'issue/test',
    })
  })
  it('archiving only a session keeps its open issue worktree', async () => {
    await updateIssue({ stage: 'in_progress', closedAt: null, archived: false })
    await session(S, { status: 'hibernated', archived: true })
    const park = await orderPark(store, { sessionId: S, machineId: M, durableLabel: `label-${S}` })
    await endCommandAsMachine(store, park!.id, { state: 'succeeded' })
    expect(await commands('worktree.free')).toHaveLength(0)
    expect((await row()).worktreePath).toBe(WT)
  })
  it('unarchiving an open issue before its park ends keeps its worktree', async () => {
    await updateIssue({ stage: 'in_progress', closedAt: null, archived: true })
    await session(S, { status: 'hibernated', archived: true })
    const park = await orderPark(store, { sessionId: S, machineId: M, durableLabel: `label-${S}` })
    await updateIssue({ archived: false })
    await endCommandAsMachine(store, park!.id, { state: 'succeeded' })
    expect(await commands('worktree.free')).toHaveLength(0)
    expect((await row()).worktreePath).toBe(WT)
  })
  it('a running sibling keeps an archived issue worktree after another session parks', async () => {
    await updateIssue({ stage: 'in_progress', closedAt: null, archived: true })
    await session(S, { status: 'hibernated', archived: true })
    await session(asSessionId('running-sibling'))
    const park = await orderPark(store, { sessionId: S, machineId: M, durableLabel: `label-${S}` })
    await endCommandAsMachine(store, park!.id, { state: 'succeeded' })
    expect(await commands('worktree.free')).toHaveLength(0)
    expect((await row()).worktreePath).toBe(WT)
  })
  it.each([
    'failed',
    'unknown',
  ] as const)('keeps an archived issue worktree when its park ends %s', async (state) => {
    await updateIssue({ stage: 'in_progress', closedAt: null, archived: true })
    await session(S, { status: 'hibernated', archived: true })
    const park = await orderPark(store, {
      sessionId: S,
      machineId: M,
      durableLabel: `label-${S}`,
    })
    await endCommandAsMachine(store, park!.id, { state })
    expect(await commands('worktree.free')).toHaveLength(0)
    expect((await row()).worktreePath).toBe(WT)
  })
  it('a starting sibling and a pending worktree each keep the folder', async () => {
    await updateIssue({ stage: 'in_progress', closedAt: null })
    await session()
    await session(asSessionId('starting'), { status: 'starting' })
    await stopSessionRows(ports(), { sessionId: S })
    await endCommandAsMachine(store, (await commands('session.park'))[0]!.id, {
      state: 'succeeded',
    })
    expect(await commands('worktree.free')).toHaveLength(0)
    await updateIssue({ worktreePendingSince: AT })
    expect(await freeWorktreeIfUnused(store, I)).toBe('starting')
  })
  it('a dirty free keeps the folder after a successful stop, with the files on its status', async () => {
    await updateIssue({ stage: 'in_progress', closedAt: null })
    await session()
    expect((await stopIssueRows(ports(), { issueId: I })).ok).toBe(true)
    await endCommandAsMachine(store, (await commands('session.park'))[0]!.id, {
      state: 'succeeded',
    })
    const free = (await commands('worktree.free'))[0]!
    await endCommandAsMachine(store, free.id, {
      state: 'succeeded',
      result: { outcome: 'kept-dirty', changes: [' M a.txt'] },
    })
    const effect = (await store.effects.get(effectIdOfCommand(free.id)!))!
    expect(
      commandStatusText(worktreeFreeStatus, { ...effect, cancelRequested: false }),
    ).toMatchObject({ line: expect.stringContaining('Stopped.'), detail: [' M a.txt'] })
    expect((await row()).worktreePath).toBe(WT)
  })
  it.each([
    false,
    true,
  ])('carries the shell holding fact through the park (held=%s)', async (held) => {
    await updateIssue({ stage: 'in_progress', closedAt: null })
    await session(S, { agentKind: 'shell', resumeKind: null, resumeValue: null })
    await store.parkingFacts.write(
      {
        sessionId: S,
        machineId: M,
        revision: 1,
        value: JSON.stringify({
          issue: 'open',
          heldByDevice: held,
          wakeAt: null,
          childrenRunning: false,
        }),
      },
      Date.now(),
    )
    await stopSessionRows(ports(), { sessionId: S })
    await store.parkingFacts.delete(S)
    await endCommandAsMachine(store, (await commands('session.park'))[0]!.id, {
      state: 'succeeded',
    })
    const free = (await commands('worktree.free'))[0]!
    await endCommandAsMachine(store, free.id, {
      state: 'succeeded',
      result: { outcome: 'freed', branch: 'issue/test' },
    })
    expect(await commands('session.remove')).toHaveLength(held ? 0 : 1)
    expect(Boolean((await store.sessions.getSession(S))?.deletedAt)).toBe(!held)
  })
  it('a refused free after the park ends leaves a named failed record', async () => {
    await session()
    await stopSessionRows(ports(), { sessionId: S })
    const park = (await commands('session.park'))[0]!
    for (let n = 0; n < 16; n++)
      await createMachineCommand(store, {
        id: `blocking-${n}`,
        machineId: M,
        kind: 'session.remove',
        partition: worktreePartition(WT),
        body: { sessionId: `blocking-${n}` },
      })
    await endCommandAsMachine(store, park.id, { state: 'succeeded' })
    const effects = await store.effects.getMany(
      (await store.effects.liveOnTargets([{ kind: 'issue', id: I }])).map((effect) => effect.id),
    )
    expect(
      effects.some(
        (effect) => effect.status === 'failed' && effect.error?.code === 'partition-backlog-full',
      ),
    ).toBe(true)
  })
  it('a revoked machine refuses the shell follow-up as a named shortfall', async () => {
    await session(S, { agentKind: 'shell', resumeKind: null, resumeValue: null })
    await stopSessionRows(ports(), { sessionId: S })
    await endCommandAsMachine(store, (await commands('session.park'))[0]!.id, {
      state: 'succeeded',
    })
    const free = (await commands('worktree.free'))[0]!
    await store.machines.revokeMachine(M)
    await endCommandAsMachine(store, free.id, {
      state: 'succeeded',
      result: { outcome: 'freed', branch: 'issue/test' },
    })
    expect(await store.effects.get(effectIdOfCommand(free.id)!)).toMatchObject({
      status: 'failed',
      error: { code: 'shell-removal-refused' },
    })
    expect((await row()).worktreePath).toBeNull()
  })
  it('a failed park leaves a visible reason and never asks the daemon to free', async () => {
    await session()
    await stopSessionRows(ports(), { sessionId: S })
    const park = (await commands('session.park'))[0]!
    await endCommandAsMachine(store, park.id, { state: 'failed', reason: 'process-not-ended' })
    expect(await commands('worktree.free')).toHaveLength(0)
    const records = await store.effects.getMany(
      (await store.effects.liveOnTargets([{ kind: 'issue', id: I }])).map((effect) => effect.id),
    )
    expect(records).toContainEqual(
      expect.objectContaining({
        status: 'failed',
        error: expect.objectContaining({ code: 'park-failed' }),
      }),
    )
  })
  it('free and cleanup publish only issue id and flags', () => {
    expect(
      commandRecordInput('worktree.free', {
        issueId: I,
        forced: true,
        worktreePath: WT,
        branch: 'secret-name',
        sessionIds: [S],
      }),
    ).toEqual({ issueId: I, forced: true })
    expect(
      commandRecordInput('issue.cleanup', { issueId: I, repoPath: '/repo', worktreePath: WT }),
    ).toEqual({ issueId: I })
  })
  it('every role knows both kinds and end handlers, including the worker ledger', async () => {
    await testRecordWritingStores(store.database).store(store.workspaceId)
    for (const kind of ['worktree.free', 'issue.cleanup']) {
      expect(machineCommandKinds.get(kind)?.status).toBeDefined()
      expect(machineCommandKinds.endedHandlers(kind).length).toBeGreaterThan(0)
    }
    const cleanup = await ask()
    const command = (await getMachineCommand(store, cleanup))!
    await updateIssue({ deletedAt: AT })
    await store.transact(async () => {
      for (let n = 0; n < 2; n++) {
        await endWorktreeRemove(
          { ...command, state: 'expired', result: removed },
          commandEndedContext(store),
        )
        await endWorktreeFree(
          { ...command, kind: 'worktree.free', state: 'expired' },
          commandEndedContext(store),
        )
      }
    })
  })
})
