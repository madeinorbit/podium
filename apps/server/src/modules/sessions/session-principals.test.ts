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
  await store.issues.upsertIssue(
    fixtureWriteScope(),
    issueRowFixture({
      id: ISSUE,
      repoId: undefined,
      parentId: null,
      machineId: M1,
      ownerUserId: firstAdminMemberId(),
      worktreePath: '/repo/.worktrees/task',
    }),
  )
  await seedAgentSessions(store, [LOCAL], firstAdminMemberId(), { machineId: M1 })
  await seedAgentSessions(store, [FOREIGN], firstAdminMemberId(), { machineId: M2 })
  for (const id of [LOCAL, FOREIGN]) {
    await store.sessions.updateColumns(fixtureWriteScope(), id, { cwd: CWD })
  }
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
})
