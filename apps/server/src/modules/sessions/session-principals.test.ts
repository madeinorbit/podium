import { asIssueId, asMachineId, asSessionId, firstAdminMemberId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import { seedAgentSessions } from '../../test-support/agent-session-rows'
import { issueRowFixture } from '../../test-support/issue-row'
import { openTestStore } from '../../test-support/open-test-store'

const M1 = asMachineId('machine-one')
const M2 = asMachineId('machine-two')
const ISSUE = asIssueId('iss_worktree')
const CWD = '/repo/.worktrees/task/src'
const LOCAL = asSessionId('local-worker')
const FOREIGN = asSessionId('foreign-worker')
const ATTACHED = asSessionId('attached-worker')
const SHARED = asSessionId('shared-path-worker')
const NESTED = asSessionId('nested-path-worker')
const UNHOMED = asSessionId('unhomed-path-worker')
const SHARED_ISSUE = asIssueId('iss_shared_two')
const NESTED_ISSUE = asIssueId('iss_nested_two')

let registry: SessionRegistry

beforeAll(async () => {
  const store = await openTestStore(':memory:', M1)
  await store.machines.upsertMachine({
    id: M2,
    name: 'Second machine',
    hostname: 'machine-two.example.com',
    tokenHash: 'test-token-hash',
    ownerUserId: firstAdminMemberId(),
    assignment: { server: false, agentExecution: true },
  })
  await store.repos.addRepo('/repo', M1)
  await store.repos.addRepo('/repo', M2)
  for (const [seq, issue] of [
    { id: ISSUE, machineId: M1, worktreePath: '/repo/.worktrees/task' },
    { id: 'iss_shared_one', machineId: M1, worktreePath: '/repo/.worktrees/shared' },
    { id: SHARED_ISSUE, machineId: M2, worktreePath: '/repo/.worktrees/shared' },
    { id: 'iss_nested_one', machineId: M1, worktreePath: '/repo/.worktrees/nested/src' },
    { id: NESTED_ISSUE, machineId: M2, worktreePath: '/repo/.worktrees/nested' },
    { id: 'iss_unhomed', machineId: null, worktreePath: '/repo/.worktrees/unhomed' },
  ].entries()) {
    await store.issues.upsertIssue(
      fixtureWriteScope(),
      issueRowFixture({
        ...issue,
        seq: seq + 1,
        repoId: undefined,
        parentId: null,
        ownerUserId: firstAdminMemberId(),
      }),
    )
  }
  await seedAgentSessions(store, [LOCAL], firstAdminMemberId(), { machineId: M1 })
  await seedAgentSessions(
    store,
    [FOREIGN, ATTACHED, SHARED, NESTED, UNHOMED],
    firstAdminMemberId(),
    { machineId: M2 },
  )
  for (const [id, cwd] of [
    [LOCAL, CWD],
    [FOREIGN, CWD],
    [ATTACHED, CWD],
    [SHARED, '/repo/.worktrees/shared/src'],
    [NESTED, '/repo/.worktrees/nested/src'],
    [UNHOMED, '/repo/.worktrees/unhomed/src'],
  ] as const) {
    await store.sessions.updateColumns(fixtureWriteScope(), id, { cwd })
  }
  await store.sessions.updateColumns(fixtureWriteScope(), ATTACHED, { issueId: ISSUE })
  registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
})

afterAll(async () => {
  await registry?.dispose()
})

describe.each(['machine', 'api'] as const)('%s session principals', (process) => {
  const principals = () =>
    process === 'machine' ? registry.live.sessions : registry.services.sessionPrincipals

  it('does not scope an unattached session on M2 to a worktree recorded on M1', async () => {
    const capability = await principals().capabilityForSession(FOREIGN, M2, registry.workspaceId)
    expect(capability).toEqual({
      workspaceId: registry.workspaceId,
      role: 'worker',
      scope: { kind: 'none' },
      actorSessionId: FOREIGN,
      onBehalfOf: firstAdminMemberId(),
    })
  })

  it('scopes an unattached session to a containing worktree on its own machine', async () => {
    const capability = await principals().capabilityForSession(LOCAL, M1, registry.workspaceId)
    expect(capability.scope).toEqual({ kind: 'subtree', rootId: ISSUE })
  })

  it('uses the durable session machine for trusted calls without a sender binding', async () => {
    expect((await principals().capabilityForSession(FOREIGN)).scope).toEqual({ kind: 'none' })
    expect((await principals().capabilityForSession(LOCAL)).scope).toEqual({
      kind: 'subtree',
      rootId: ISSUE,
    })
  })

  it('preserves explicit attachment even when the worktree is on another machine', async () => {
    const capability = await principals().capabilityForSession(ATTACHED, M2)
    expect(capability.scope).toEqual({ kind: 'subtree', rootId: ISSUE })
  })

  it('selects the same-machine owner when two machines have the identical worktree path', async () => {
    const capability = await principals().capabilityForSession(SHARED, M2)
    expect(capability.scope).toEqual({ kind: 'subtree', rootId: SHARED_ISSUE })
  })

  it('ignores a deeper worktree on another machine before choosing the local owner', async () => {
    const capability = await principals().capabilityForSession(NESTED, M2)
    expect(capability.scope).toEqual({ kind: 'subtree', rootId: NESTED_ISSUE })
  })

  it('does not derive authority from a worktree with no recorded machine', async () => {
    const capability = await principals().capabilityForSession(UNHOMED, M2)
    expect(capability.scope).toEqual({ kind: 'none' })
  })
})
