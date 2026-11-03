/**
 * Assistant connections (POD-6313, design §2.1), end to end over the issue
 * command dispatcher every transport uses: the connection service mints the
 * principal, and the ordinary issue commands run under it.
 *
 * The cases are the acceptance list of POD-6313, one `describe` each, plus the
 * design's three open checks: (a) a task may live in another repo than its home
 * issue, (b) the home issue is not auto-archived while the connection is
 * active, (c) the home issue has no coordinator, so its tasks' asks reach the
 * person.
 */

import {
  asIssueId,
  asSessionId,
  type Capability,
  firstAdminMemberId,
  newAssistantConnectionId,
  newMemberId,
  type UserId,
} from '@podium/model'
import { normalizeSettings } from '@podium/runtime'
import { MutationLedger } from '@podium/sync'
import { describe, expect, it, vi } from 'vitest'
import type { ConnectionCommandPrincipal } from '../../command-principal'
import { openTestStore } from '../../test-support/open-test-store'
import { sessionReadPorts } from '../../test-support/session-facts'
import type { IssueCaller } from '../issues/command-ctx'
import { IssueCommandDispatcher } from '../issues/dispatcher'
import { type IssueDeps, IssueService } from '../issues/service'
import { issueTestPlumbing } from '../issues/service/test-plumbing'
import { AssistantConnectionService } from './service'

const NOW = '2026-06-30T00:00:00.000Z'
const DAY_MS = 24 * 60 * 60 * 1000

async function harness() {
  const store = await openTestStore(':memory:')
  await store.repos.addRepo('/r', store.hostMachineId)
  await store.repos.addRepo('/r2', store.hostMachineId)
  const spawnSession = vi.fn<IssueDeps['spawnSession']>(async () => ({
    sessionId: asSessionId('ses_spawned'),
    machine: 'machine-under-test',
  }))
  const deps: IssueDeps = {
    store,
    ...sessionReadPorts(() => []),
    getSettings: async () =>
      normalizeSettings({
        gitWorkflow: {
          defaultParentBranch: '',
          mergeStyle: 'ff-only',
          autoRebaseBeforeMerge: true,
        },
        sessionDefaults: { agent: 'claude-code' },
      }),
    spawnSession,
    repoOp: vi.fn(async () => ({ ok: true, output: '' })),
    resolveMachine: vi.fn(async () => store.hostMachineId),
    ...issueTestPlumbing(),
    now: () => NOW,
  }
  const svc = await IssueService.create(deps)
  const notUsed = async (): Promise<never> => {
    throw new Error('not used')
  }
  const dispatcher = new IssueCommandDispatcher({
    issues: svc,
    shipping: {
      enqueueCurrent: notUsed,
      resolveHold: notUsed,
      cancel: notUsed,
      deliveryReceipt: () => {
        throw new Error('not used')
      },
    },
    arbitration: { run: (_input, operation) => operation() },
    deleteIssue: () => undefined,
    attachSession: async (_caller, input) => await svc.attention.attachSession(input),
    restoreIssue: () => undefined,
    mutations: new MutationLedger(
      { getAppliedMutation: () => undefined, recordAppliedMutation: () => {} },
      () => 0,
    ),
    sessionById: async () => undefined,
    listSessionsForIssue: async () => [],
    repoPaths: () => ['/r', '/r2'],
    inferRepoFromPath: () => undefined,
  })
  const connections = new AssistantConnectionService({
    store,
    issues: svc,
    defaultHomeRepoPath: async () => (await store.repos.listRepoPaths())[0],
    now: () => NOW,
  })
  const admin = firstAdminMemberId()
  /** Run one issue command as this caller, over the shared dispatcher path. */
  const call = async (caller: IssueCaller, proc: string, input: unknown): Promise<any> => {
    const result = await dispatcher.dispatch(caller, 'issues', proc, input)
    if (result === undefined) throw new Error(`no such proc ${proc}`)
    return result
  }
  /** The live principal of a connection, or fail the test with its refusal. */
  const principalOf = async (id: Parameters<AssistantConnectionService['resolvePrincipal']>[0]) => {
    const resolved = await connections.resolvePrincipal(id)
    if (!resolved.ok) throw new Error(`refused: ${resolved.reason}`)
    return resolved.principal
  }
  const as = (
    principal: ConnectionCommandPrincipal,
    extra: Partial<IssueCaller> = {},
  ): IssueCaller => ({
    capability: principal.capability,
    principal,
    ...extra,
  })
  const operator: IssueCaller = {
    capability: { role: 'admin', scope: { kind: 'all' }, actorUser: admin, onBehalfOf: admin },
  }
  return { store, svc, spawnSession, connections, admin, call, principalOf, as, operator }
}

type Harness = Awaited<ReturnType<typeof harness>>

/** A second, non-admin member of the instance. */
async function addMember(h: Harness): Promise<UserId> {
  const id = newMemberId()
  await h.store.users.create(
    { id, displayName: 'Robin', role: 'member', createdAt: NOW, disabledAt: null },
    'hash',
  )
  return id as unknown as UserId
}

describe('getOrCreate (acceptance 5)', () => {
  it('files one human-facing home issue for the client, owned and created by the member', async () => {
    const h = await harness()
    const connection = await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')
    const home = (await h.store.issues.getIssue(connection.homeIssueId))!
    expect(home).toMatchObject({
      title: 'ChatGPT',
      stage: 'backlog',
      parentId: null,
      audience: 'human',
      origin: 'human',
      ownerUserId: h.admin,
      createdByActor: h.admin,
      createdByOnBehalfOf: h.admin,
      repoPath: '/r',
    })
    expect(home.description).toContain('Tasks sent from ChatGPT')
    expect(connection).toMatchObject({
      memberId: h.admin,
      clientId: 'client-chatgpt',
      clientName: 'ChatGPT',
      repos: null,
      agentProfileId: null,
      revokedAt: null,
    })
  })

  it('is idempotent: a second call, and two at once, return the same connection and home issue', async () => {
    const h = await harness()
    const [a, b] = await Promise.all([
      h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT'),
      h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT'),
    ])
    const c = await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')
    expect(b.id).toBe(a.id)
    expect(c.id).toBe(a.id)
    expect(c.homeIssueId).toBe(a.homeIssueId)
    const homes = (await h.svc.reports.list('/r')).filter((issue) => issue.title === 'ChatGPT')
    expect(homes).toHaveLength(1)
    expect(await h.connections.listForMember(h.admin)).toHaveLength(1)
  })

  it('a different client gets its own connection and home issue', async () => {
    const h = await harness()
    const chatgpt = await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')
    const claude = await h.connections.getOrCreate(h.admin, 'client-claude', 'Claude')
    expect(claude.id).not.toBe(chatgpt.id)
    expect(claude.homeIssueId).not.toBe(chatgpt.homeIssueId)
  })
})

describe('a connection starts its own tasks (acceptance 1)', () => {
  it('creates a sub-issue under its home issue with start requested: not a proposal, and it starts', async () => {
    const h = await harness()
    const connection = await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')
    const principal = await h.principalOf(connection.id)
    const task = await h.call(h.as(principal), 'create', {
      repoPath: '/r',
      title: 'Add a dark mode toggle',
      description: 'The assistant’s summary.',
      parentId: connection.homeIssueId,
      audience: 'human',
      startNow: true,
    })
    expect(task.stage).toBe('in_progress')
    expect(task.parentId).toBe(connection.homeIssueId)
    expect(task.audience).toBe('human')
    // Started exactly as an agent's sub-issue is, with the connection as the spawner.
    expect(h.spawnSession).toHaveBeenCalledTimes(1)
    expect(h.spawnSession).toHaveBeenCalledWith(
      expect.objectContaining({ issueId: task.id, spawnedBy: `connection:${connection.id}` }),
    )
  })

  it('takes the same path an agent session bound to the home issue takes', async () => {
    const h = await harness()
    const connection = await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')
    const agent: Capability = {
      role: 'worker',
      scope: { kind: 'subtree', rootId: connection.homeIssueId },
      actorSessionId: asSessionId('ses_agent'),
      onBehalfOf: h.admin,
    }
    const byAgent = await h.call({ capability: agent }, 'create', {
      repoPath: '/r',
      title: 'agent task',
      parentId: connection.homeIssueId,
      audience: 'human',
      startNow: true,
    })
    const byConnection = await h.call(h.as(await h.principalOf(connection.id)), 'create', {
      repoPath: '/r',
      title: 'connection task',
      parentId: connection.homeIssueId,
      audience: 'human',
      startNow: true,
    })
    for (const field of ['stage', 'parentId', 'audience', 'origin'] as const) {
      expect(byConnection[field]).toEqual(byAgent[field])
    }
    expect(h.spawnSession).toHaveBeenCalledTimes(2)
  })

  it('open check (a): a task may live in another repo than its home issue', async () => {
    const h = await harness()
    const connection = await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')
    const task = await h.call(h.as(await h.principalOf(connection.id)), 'create', {
      repoPath: '/r2',
      title: 'work in the other repo',
      parentId: connection.homeIssueId,
      audience: 'human',
      startNow: false,
    })
    const row = (await h.store.issues.getIssue(task.id))!
    expect(row.repoPath).toBe('/r2')
    expect(row.parentId).toBe(connection.homeIssueId)
    expect((await h.store.issues.getIssue(connection.homeIssueId))!.repoPath).toBe('/r')
    // And the home issue's deck lists it with its siblings.
    const deck = await h.call(h.as(await h.principalOf(connection.id)), 'deck', {
      id: connection.homeIssueId,
    })
    expect(JSON.stringify(deck)).toContain(task.id)
  })

  it('open check (c): filing tasks seats no coordinator on the home issue, so their asks reach the person', async () => {
    const h = await harness()
    const connection = await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')
    await h.call(h.as(await h.principalOf(connection.id)), 'create', {
      repoPath: '/r',
      title: 'task',
      parentId: connection.homeIssueId,
      audience: 'human',
      startNow: true,
    })
    expect(
      (await h.store.issues.getIssue(connection.homeIssueId))!.coordinatorSessionId ?? null,
    ).toBeNull()
  })
})

describe('a connection’s top-level create (acceptance 2)', () => {
  it('becomes a proposal and does not start', async () => {
    const h = await harness()
    const connection = await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')
    const proposal = await h.call(h.as(await h.principalOf(connection.id)), 'create', {
      repoPath: '/r',
      title: 'something found on the way',
      startNow: true,
    })
    expect(proposal.stage).toBe('proposed')
    expect(proposal.parentId ?? null).toBeNull()
    expect(h.spawnSession).not.toHaveBeenCalled()
  })
})

describe('outside the home issue’s subtree (acceptance 3)', () => {
  async function withOutsider() {
    const h = await harness()
    const connection = await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')
    const outsider = await h.svc.crud.create({
      repoPath: '/r',
      title: 'Not yours',
      startNow: false,
    })
    const principal = await h.principalOf(connection.id)
    return { ...h, connection, outsider, principal }
  }

  it('reads of an outside issue are refused; reads inside are allowed', async () => {
    const h = await withOutsider()
    await expect(h.call(h.as(h.principal), 'get', { id: h.outsider.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    await expect(
      h.call(h.as(h.principal), 'comments', { id: h.outsider.id }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    await expect(h.call(h.as(h.principal), 'deck', { id: h.outsider.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    const home = await h.call(h.as(h.principal), 'get', { id: h.connection.homeIssueId })
    expect(home.id).toBe(h.connection.homeIssueId)
  })

  it('the home issue itself is read-only: the connection changes only the tasks under it', async () => {
    const h = await withOutsider()
    for (const [proc, input] of [
      ['start', { id: h.connection.homeIssueId }],
      ['update', { id: h.connection.homeIssueId, title: 'renamed' }],
      ['close', { id: h.connection.homeIssueId }],
    ] as const) {
      await expect(h.call(h.as(h.principal), proc, input)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      })
    }
    const home = (await h.store.issues.getIssue(h.connection.homeIssueId))!
    expect(home).toMatchObject({ title: 'ChatGPT', stage: 'backlog' })
    expect(h.spawnSession).not.toHaveBeenCalled()
  })

  it('board-wide reads, which cannot be bounded to the subtree, are refused', async () => {
    const h = await withOutsider()
    for (const [proc, input] of [
      ['list', {}],
      ['search', { query: 'Not' }],
      ['events', { since: 0 }],
    ] as const) {
      await expect(h.call(h.as(h.principal), proc, input)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      })
    }
  })

  it('changes to an outside issue are refused, and --outside-scope does not override it', async () => {
    const h = await withOutsider()
    for (const caller of [h.as(h.principal), h.as(h.principal, { overrideScope: true })]) {
      await expect(
        h.call(caller, 'update', { id: h.outsider.id, title: 'renamed' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' })
      await expect(h.call(caller, 'start', { id: h.outsider.id })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      })
      await expect(
        h.call(caller, 'create', {
          repoPath: '/r',
          title: 'child of an outside issue',
          parentId: h.outsider.id,
          startNow: false,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    }
    expect((await h.store.issues.getIssue(h.outsider.id))!.title).toBe('Not yours')
    expect(h.spawnSession).not.toHaveBeenCalled()
  })

  it('the member’s current rights bound it too: a task the member cannot write is refused', async () => {
    const h = await harness()
    const robin = await addMember(h)
    const connection = await h.connections.getOrCreate(robin, 'client-chatgpt', 'ChatGPT')
    // An issue owned by someone else, put under Robin's home issue by the admin.
    const foreign = await h.svc.crud.create({
      repoPath: '/r',
      title: 'admin’s issue',
      startNow: false,
      ownerUserId: h.admin,
    })
    await h.svc.hierarchy.reparent(foreign.id, connection.homeIssueId)
    expect((await h.store.issues.getIssue(foreign.id))!.parentId).toBe(connection.homeIssueId)
    const principal = await h.principalOf(connection.id)
    // Inside the subtree, so only the member half of the intersection refuses it:
    // Robin owns neither the issue nor a grant on it.
    await expect(
      h.call(h.as(principal), 'update', { id: foreign.id, title: 'renamed' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect((await h.store.issues.getIssue(foreign.id))!.title).toBe('admin’s issue')
  })

  it('the repo allowlist narrows where tasks may be filed', async () => {
    const h = await harness()
    const connection = await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')
    await h.connections.updateRepos(h.admin, connection.id, ['/r'])
    const principal = await h.principalOf(connection.id)
    await expect(
      h.call(h.as(principal), 'create', {
        repoPath: '/r2',
        title: 'not allowed here',
        parentId: connection.homeIssueId,
        startNow: false,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    const allowed = await h.call(h.as(principal), 'create', {
      repoPath: '/r',
      title: 'allowed',
      parentId: connection.homeIssueId,
      startNow: false,
    })
    expect(allowed.parentId).toBe(connection.homeIssueId)
  })
})

describe('resolvePrincipal refusals (acceptance 4)', () => {
  it('resolves an active connection to ADR 9’s agent shape over its home issue', async () => {
    const h = await harness()
    const connection = await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')
    const principal = await h.principalOf(connection)
    expect(principal).toMatchObject({
      kind: 'connection',
      connectionId: connection.id,
      onBehalfOf: h.admin,
      homeIssueId: connection.homeIssueId,
      capability: {
        role: 'worker',
        scope: { kind: 'subtree', rootId: connection.homeIssueId },
        actorUser: `connection:${connection.id}`,
        onBehalfOf: h.admin,
      },
      memberCapability: { role: 'admin', scope: { kind: 'all' } },
    })
  })

  it('refuses a revoked connection', async () => {
    const h = await harness()
    const connection = await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')
    await h.connections.revoke(h.admin, connection.id)
    expect(await h.connections.resolvePrincipal(connection.id)).toMatchObject({
      ok: false,
      reason: 'revoked',
    })
    // A later connect makes a new connection, with a new home issue.
    const again = await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')
    expect(again.id).not.toBe(connection.id)
    expect(again.homeIssueId).not.toBe(connection.homeIssueId)
  })

  it('refuses when the member is disabled, and acts again once they are enabled', async () => {
    const h = await harness()
    const robin = await addMember(h)
    const connection = await h.connections.getOrCreate(robin, 'client-chatgpt', 'ChatGPT')
    await h.store.users.disable(robin, NOW)
    expect(await h.connections.resolvePrincipal(connection.id)).toMatchObject({
      ok: false,
      reason: 'member-disabled',
    })
    await h.store.users.enable(robin, NOW)
    expect((await h.connections.resolvePrincipal(connection.id)).ok).toBe(true)
  })

  it('a closed home issue pauses the connection; reopening it resumes', async () => {
    const h = await harness()
    const connection = await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')
    await h.svc.crud.close(connection.homeIssueId)
    const paused = await h.connections.resolvePrincipal(connection.id)
    expect(paused).toMatchObject({ ok: false, reason: 'home-issue-closed' })
    expect(paused.ok === false && paused.message).toMatch(/Reopen it/)
    await h.svc.crud.update(connection.homeIssueId, { stage: 'backlog', closedReason: null })
    expect((await h.connections.resolvePrincipal(connection.id)).ok).toBe(true)
  })

  it('refuses an archived home issue, telling the person to restore it, and never recreates it', async () => {
    const h = await harness()
    const connection = await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')
    await h.svc.attention.archive(connection.homeIssueId)
    const refused = await h.connections.resolvePrincipal(connection.id)
    expect(refused).toMatchObject({ ok: false, reason: 'home-issue-archived' })
    expect(refused.ok === false && refused.message).toMatch(/Unarchive/)
    expect(
      (await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')).homeIssueId,
    ).toBe(connection.homeIssueId)
  })

  it('refuses a home issue that does not exist', async () => {
    const h = await harness()
    const id = newAssistantConnectionId()
    await h.store.assistantConnections.insert({
      id,
      memberId: h.admin,
      clientId: 'client-gone',
      clientName: 'Grok',
      homeIssueId: asIssueId('iss_never-filed'),
      repos: null,
      agentProfileId: null,
      createdAt: NOW,
      lastUsedAt: null,
      revokedAt: null,
    })
    expect(await h.connections.resolvePrincipal(id)).toMatchObject({
      ok: false,
      reason: 'home-issue-missing',
    })
  })
})

describe('auto-archive (acceptance 6, open check b)', () => {
  const readAtMs = Date.parse(NOW)

  it('skips the closed, long-read home issue of an active connection; archives it once revoked', async () => {
    const h = await harness()
    const connection = await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')
    // Control arm: an ordinary closed issue, read as long ago, IS archived.
    const ordinary = await h.svc.crud.create({
      repoPath: '/r',
      title: 'Done thing',
      startNow: false,
    })
    for (const id of [connection.homeIssueId, ordinary.id]) {
      await h.svc.crud.close(id)
      await h.svc.crud.markIssueRead(id)
    }
    const first = await h.svc.attention.sweepAutoArchive(readAtMs + 8 * DAY_MS)
    expect(first.map((issue) => issue.id)).toEqual([ordinary.id])
    expect((await h.store.issues.getIssue(connection.homeIssueId))!.archived).toBe(false)

    await h.connections.revoke(h.admin, connection.id)
    const second = await h.svc.attention.sweepAutoArchive(readAtMs + 8 * DAY_MS)
    expect(second.map((issue) => issue.id)).toEqual([connection.homeIssueId])
  })

  it('the fenced janitor path refuses it too', async () => {
    const h = await harness()
    const connection = await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')
    await h.svc.crud.close(connection.homeIssueId)
    await h.svc.crud.markIssueRead(connection.homeIssueId)
    const row = (await h.store.issues.getIssue(connection.homeIssueId))!
    const outcome = await h.svc.attention.tryAutoArchiveObserved(
      {
        issueId: connection.homeIssueId,
        stage: row.stage,
        closedReason: row.closedReason ?? null,
        readerUserId: h.admin,
        archived: false,
        deletedAt: null,
      },
      readAtMs + 8 * DAY_MS,
    )
    expect(outcome).toBe('precondition')
  })
})

describe('attribution (acceptance 7)', () => {
  it('an issue the connection creates names connection:<id> as actor and the member it acts for', async () => {
    const h = await harness()
    const robin = await addMember(h)
    const connection = await h.connections.getOrCreate(robin, 'client-chatgpt', 'ChatGPT')
    const task = await h.call(h.as(await h.principalOf(connection.id)), 'create', {
      repoPath: '/r',
      title: 'task',
      parentId: connection.homeIssueId,
      audience: 'human',
      startNow: false,
    })
    const row = (await h.store.issues.getIssue(task.id))!
    expect(row).toMatchObject({
      createdByActor: `connection:${connection.id}`,
      createdByOnBehalfOf: robin,
      ownerUserId: robin,
      origin: 'agent',
    })
    // No session started it: the connection is not a session.
    expect(row.startedBySession ?? null).toBeNull()
  })
})

describe('management calls', () => {
  it('only the member’s own connection may be changed, and lastUsedAt is recorded', async () => {
    const h = await harness()
    const robin = await addMember(h)
    const connection = await h.connections.getOrCreate(h.admin, 'client-chatgpt', 'ChatGPT')
    await expect(h.connections.revoke(robin, connection.id)).rejects.toThrow(
      /unknown assistant connection/,
    )
    await expect(h.connections.updateRepos(robin, connection.id, ['/r'])).rejects.toThrow()
    expect(
      (await h.connections.updateProfile(h.admin, connection.id, 'prof_1')).agentProfileId,
    ).toBe('prof_1')
    expect(
      (await h.connections.updateRepos(h.admin, connection.id, [' /r ', '/r', ''])).repos,
    ).toEqual(['/r'])
    await h.connections.touchLastUsed(connection.id)
    expect((await h.connections.get(connection.id))!.lastUsedAt).toBe(NOW)
    expect((await h.principalOf(connection.id)).agentProfileId).toBe('prof_1')
  })
})
