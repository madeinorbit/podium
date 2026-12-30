/** Shell lifetime and dock ownership at a worktree command's end: rows only, any server role. */
import { asIssueId, asSessionId, asUserId, firstAdminMemberId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { composeWorkspaceLedger, type LedgerComposition } from '../../ledger-composition'
import type { SessionStore } from '../../store'
import { issueRowFixture } from '../../test-support/issue-row'
import { endCommandAsMachine, openFreeCommands } from '../../test-support/machine-command-end'
import { openTestStore } from '../../test-support/open-test-store'
import { seedRows } from '../../test-support/seed-rows'
import { freeWorktreeIfUnused } from '../issues/worktree-free-command'
import { stopSessionRows } from '../sessions/stop-rows'

const WT = '/repo/.worktrees/a'
const I = asIssueId('iss_shell_free')
const S = asSessionId('shell_free')
const AT = '2026-12-10T00:00:00.000Z'
let store: SessionStore
let ledger: LedgerComposition
beforeEach(async () => {
  store = await openTestStore(':memory:')
  await store.machines.upsertMachine({
    id: store.hostMachine!.id,
    name: 'build-box',
    hostname: 'build-box',
    tokenHash: 'test',
    ownerUserId: firstAdminMemberId(),
    assignment: { server: false, agentExecution: true },
  })
  await store.repos.addRepo('/repo', store.hostMachine!.id)
  const repoId = await store.repos.resolveIssueRepoId('/repo', store.hostMachine!.id)
  await store.issues.upsertIssue(
    fixtureWriteScope(),
    issueRowFixture({
      id: I,
      repoId,
      repoPath: '/repo',
      ownerUserId: firstAdminMemberId(),
      createdByActor: firstAdminMemberId(),
      createdByOnBehalfOf: firstAdminMemberId(),
      parentId: null,
      worktreePath: WT,
      branch: 'issue/a',
      machineId: store.hostMachine!.id,
      humanQuestionAskedBy: null,
    }),
  )
  await store.sessions.insertSession(fixtureWriteScope(), {
    id: S,
    ownerUserId: firstAdminMemberId(),
    agentKind: 'shell',
    cwd: WT,
    title: 'Shell',
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: 'hibernated',
    exitCode: null,
    durableLabel: 'shell-free-label',
    createdAt: AT,
    finalActivityAt: AT,
    lastResumedAt: null,
    machineId: store.hostMachine!.id,
    archived: false,
    workState: null,
    issueId: I,
  })
  await store.attachChangeLog()
  ledger = composeWorkspaceLedger(store, { now: Date.now }).ledger
})
afterEach(async () => {
  await store.close()
})
async function free(outcome: 'freed' | 'gone' | 'kept-dirty' = 'freed') {
  expect(await freeWorktreeIfUnused(store, I)).toBe('stored')
  const id = (await openFreeCommands(store))[0]!
  await endCommandAsMachine(store, id, {
    state: 'succeeded',
    result: {
      outcome,
      branch: 'issue/a',
      ...(outcome === 'kept-dirty' ? { changes: [' M a.txt'] } : {}),
    },
  })
}
const stop = () =>
  stopSessionRows(
    { store, writer: ledger.writes.system('sessions.lifecycle'), now: Date.now },
    { sessionId: S },
  )

describe('dock shells of a removed worktree', () => {
  it.each([
    'freed',
    'gone',
  ] as const)('%s releases every member mapping for the path and keeps other paths', async (outcome) => {
    const alice = firstAdminMemberId()
    const bob = asUserId('another-member')
    const other = asSessionId('other-shell')
    await store.dockShells.set(alice, WT, S, AT)
    await store.dockShells.set(bob, WT, S, AT)
    await store.dockShells.set(alice, '/repo/.worktrees/b', other, AT)
    await free(outcome)
    expect(await store.dockShells.get(alice, WT)).toBeUndefined()
    expect(await store.dockShells.get(bob, WT)).toBeUndefined()
    expect(await store.dockShells.get(alice, '/repo/.worktrees/b')).toBe(other)
  })
  it('a dirty worktree keeps its dock mapping', async () => {
    await store.dockShells.set(firstAdminMemberId(), WT, S, AT)
    await free('kept-dirty')
    expect(await store.dockShells.get(firstAdminMemberId(), WT)).toBe(S)
    expect((await store.sessions.getSession(S))?.deletedAt).toBeNull()
  })
  it('a mapped worktree takes precedence over the bound issue at stop', async () => {
    const other = asIssueId('iss_shell_bound')
    const issue = (await store.issues.getIssue(I))!
    await seedRows(store, async () => {
      await store.issues.upsertIssue(fixtureWriteScope(), {
        ...issue,
        id: other,
        seq: issue.seq + 1,
        worktreePath: null,
        branch: null,
      })
      await store.sessions.updateColumns(fixtureWriteScope(), S, { issueId: other, status: 'live' })
    })
    await store.dockShells.set(firstAdminMemberId(), WT, S, AT)
    expect(await stop()).toMatchObject({ ok: true, worktreeFreed: 'asked' })
    const park = (await store.machineCommands.openOfKind(store.hostMachine!.id, 'session.park'))[0]!
    expect(JSON.parse(park.bodyJson).freeWorktree.issueId).toBe(I)
    await endCommandAsMachine(store, park.id, { state: 'succeeded' })
    await endCommandAsMachine(store, (await openFreeCommands(store))[0]!, {
      state: 'succeeded',
      result: { outcome: 'freed', branch: 'issue/a' },
    })
    expect((await store.sessions.getSession(S))?.deletedAt).toBeTruthy()
  })
  it('a shell without a mapped worktree follows its bound issue', async () => {
    const issue = (await store.issues.getIssue(I))!
    await seedRows(store, async () => {
      await store.issues.upsertIssue(fixtureWriteScope(), {
        ...issue,
        worktreePath: null,
        branch: null,
      })
      await store.sessions.updateColumns(fixtureWriteScope(), S, { status: 'live' })
    })
    expect(await stop()).toMatchObject({ ok: true, worktreeFreed: false })
    expect((await store.sessions.getSession(S))?.status).toBe('hibernated')
  })
  it('an untouched shell is tombstoned and gets a session.remove', async () => {
    await free()
    expect((await store.sessions.getSession(S))?.deletedAt).toBeTruthy()
    expect(
      await store.machineCommands.openOfKind(store.hostMachine!.id, 'session.remove'),
    ).toHaveLength(1)
  })
  it('a shell with saved input stays parked after its worktree was freed', async () => {
    await store.savedReadings.saveSessionActivity(
      S,
      {
        lastInputAt: AT,
        lastHumanInputAt: AT,
        lastOutputAt: null,
        activityAt: null,
        submittedAt: AT,
        personSubmittedAt: AT,
        active: false,
        busy: false,
      },
      AT,
      store.hostMachine!.id,
    )
    await free()
    expect((await store.sessions.getSession(S))?.deletedAt).toBeNull()
    expect((await store.sessions.getSession(S))?.status).toBe('hibernated')
  })
  it('a login shell stays inspectable', async () => {
    await seedRows(
      store,
      async () =>
        await store.sessions.updateColumns(fixtureWriteScope(), S, { loginHarness: 'claude-code' }),
    )
    await free()
    expect((await store.sessions.getSession(S))?.deletedAt).toBeNull()
  })
})
