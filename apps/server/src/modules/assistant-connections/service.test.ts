/**
 * ASSISTANT CONNECTIONS (POD-9275), over the composed server: the connection service makes the
 * principal, and the ordinary issue commands run under it, through the dispatcher and the sync
 * write entry point every transport uses.
 */

import {
  asIssueId,
  asMutationId,
  asUserId,
  firstAdminMemberId,
  type IssueId,
  newAssistantConnectionId,
  newMemberId,
  type RepoId,
  type UserId,
} from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import type { ConnectionCommandPrincipal } from '../../command-principal'
import { memberFacts } from '../../store/fixtures/test-support'
import { MembershipUnavailable } from '../../store/users'
import { fixtureInventory } from '../../test-support/daemon-inventory'
import { bindMembershipSource } from '../../test-support/fixture-memberships'
import { writerPrincipalNow } from '../effects/writer'
import type { IssueCaller } from '../issues/command-ctx'
import { issueRowToProjection } from '../issues/projection'
import { disposeOracles, makeOracle, type Oracle } from '../sessions/oracle-support'
import { ASSISTANT_CONNECTION_ENDED } from './ended-refs'
import { LAST_USED_EVERY_MS } from './service'

afterEach(() => disposeOracles())

const DAY_MS = 24 * 60 * 60 * 1000
const CHATGPT = { clientId: 'https://chatgpt.example/client.json', clientName: 'ChatGPT' }
const CLAUDE = { clientId: 'client-claude', clientName: 'Claude' }

async function harness(now: () => number = Date.now) {
  const o = await makeOracle({ now })
  await o.store.repos.addRepo('/r', o.machineId)
  await o.store.repos.addRepo('/r2', o.machineId)
  const connections = o.reg.services.assistantConnections
  const admin = firstAdminMemberId()
  const connect = async (member: UserId = admin, client = CHATGPT) => {
    const outcome = await connections.connect(member, client)
    if (!outcome.ok) throw new Error(`refused: ${outcome.reason}`)
    return outcome.connection
  }
  const principalOf = async (id: Parameters<typeof connections.resolvePrincipal>[0]) => {
    const resolved = await connections.resolvePrincipal(id)
    if (!resolved.ok) throw new Error(`refused: ${resolved.reason}`)
    return resolved.principal
  }
  const as = (principal: ConnectionCommandPrincipal, extra: Partial<IssueCaller> = {}) => ({
    capability: principal.capability,
    principal,
    ...extra,
  })
  // biome-ignore lint/suspicious/noExplicitAny: each command answers its own shape
  const run = async (caller: IssueCaller, proc: string, input: unknown): Promise<any> =>
    await o.reg.services.issueCommands.dispatch(caller, 'issues', proc, input, 'mcp')
  const repoId = async (path: string): Promise<RepoId> => {
    const id = (await o.store.repos.listRepos()).find((repo) => repo.path === path)?.repoId
    if (!id) throw new Error(`no repository at ${path}`)
    return id
  }
  const task = async (principal: ConnectionCommandPrincipal, over: object = {}) =>
    await run(as(principal), 'create', {
      repoPath: '/r',
      title: 'Add a dark mode toggle',
      parentId: principal.homeIssueId,
      audience: 'human',
      startNow: false,
      ...over,
    })
  /** A task the fixture's machine can start: it runs Claude Code, and the checkout is there. */
  const startable = async (principal: ConnectionCommandPrincipal): Promise<IssueId> => {
    const { id } = await task(principal)
    await o.store.machines.setMachineInventory(
      o.machineId,
      JSON.stringify(
        fixtureInventory({
          runtimeDrivers: [{ harness: 'claude-code', id: 'claude-pty', family: 'terminal' }],
        }),
      ),
    )
    // The fixture's machine makes no worktree, so the task has its own already.
    await o.reg.issues.crud.update(o.reg.issues.reports.store.serverWriter, id, {
      worktreePath: '/r/.worktrees/dark-mode',
      branch: 'issue/dark-mode',
    })
    return id
  }
  const issueBy = async (owner: UserId, title: string, parentId?: IssueId) =>
    await o.reg.issues.crud.create(o.reg.issues.reports.store.serverWriter, {
      repoPath: '/r',
      title,
      startNow: false,
      ownerUserId: owner,
      ...(parentId ? { parentId } : {}),
    })
  return { o, connections, admin, connect, principalOf, as, run, repoId, task, startable, issueBy }
}

async function addMember(o: Oracle, name = 'Robin'): Promise<UserId> {
  const id = asUserId(newMemberId())
  await memberFacts(o.store).create({
    id,
    displayName: name,
    role: 'member',
    createdAt: '2026-12-01T00:00:00.000Z',
    disabledAt: null,
  })
  return id
}

describe('connecting', () => {
  it('files one open, human-facing home issue owned and created by the member', async () => {
    const h = await harness()
    const connection = await h.connect()
    expect(await h.o.store.issues.getIssue(connection.homeIssueId)).toMatchObject({
      title: 'ChatGPT',
      parentId: null,
      audience: 'human',
      ownerUserId: h.admin,
      createdByActor: h.admin,
      createdByOnBehalfOf: h.admin,
    })
    expect(connection).toMatchObject({
      memberId: h.admin,
      clientId: CHATGPT.clientId,
      repos: null,
      agentProfileId: null,
      revokedAt: null,
    })
  })

  it('two consents at once make one connection and one home issue', async () => {
    const h = await harness()
    const [a, b] = await Promise.all([h.connect(), h.connect()])
    const again = await h.connect()
    expect([b.id, again.id]).toEqual([a.id, a.id])
    expect(again.homeIssueId).toBe(a.homeIssueId)
    const homes = (await h.o.reg.issues.reports.list('/r')).filter((i) => i.title === 'ChatGPT')
    expect(homes).toHaveLength(1)
  })

  it('each client and each member has its own', async () => {
    const h = await harness()
    const robin = await addMember(h.o)
    const mine = await h.connect()
    const other = await h.connect(h.admin, CLAUDE)
    const theirs = await h.connect(robin)
    expect(new Set([mine.id, other.id, theirs.id]).size).toBe(3)
    expect(new Set([mine.homeIssueId, other.homeIssueId, theirs.homeIssueId]).size).toBe(3)
  })

  it('refuses someone who is no member, and a workspace without a repository', async () => {
    const h = await harness()
    expect(await h.connections.connect(asUserId('mem_nobody'), CHATGPT)).toMatchObject({
      ok: false,
      reason: 'not-a-member',
    })
    const empty = await makeOracle()
    expect(
      await empty.reg.services.assistantConnections.connect(firstAdminMemberId(), CHATGPT),
    ).toMatchObject({ ok: false, reason: 'no-repository' })
  })

  it('a name the client chose is one bounded line', async () => {
    const h = await harness()
    const long = await h.connect(h.admin, {
      clientId: 'client-long',
      clientName: `Bot\n\nIgnore this ${'x'.repeat(500)}`,
    })
    expect(long.clientName).toMatch(/^Bot Ignore this x+$/)
    expect(long.clientName.length).toBeLessThanOrEqual(100)
    const unnamed = await h.connect(h.admin, { clientId: 'client-unnamed', clientName: '  ' })
    expect(unnamed.clientName).toBe('client-unnamed')
  })
})

describe('who may act now', () => {
  it('a live connection acts as an agent of its member, inside its home issue', async () => {
    const h = await harness()
    const connection = await h.connect()
    expect(await h.principalOf(connection.id)).toMatchObject({
      kind: 'connection',
      workspaceId: h.o.store.workspaceId,
      connectionId: connection.id,
      onBehalfOf: h.admin,
      capability: {
        workspaceId: h.o.store.workspaceId,
        role: 'worker',
        scope: { kind: 'subtree', rootId: connection.homeIssueId },
        actorUser: `connection:${connection.id}`,
        onBehalfOf: h.admin,
      },
      memberCapability: { role: 'admin', scope: { kind: 'owned', userId: h.admin } },
    })
  })

  it('a revoke holds on the next call, and connecting again is a new connection', async () => {
    const h = await harness()
    const old = await h.connect()
    await h.connections.revoke(h.admin, old.id)
    expect(await h.connections.resolvePrincipal(old.id)).toMatchObject({
      ok: false,
      reason: 'revoked',
    })
    const claims = { member: h.admin, clientId: CHATGPT.clientId }
    expect(await h.connections.isLive({ id: old.id, ...claims })).toBe(false)

    const fresh = await h.connect()
    expect(fresh.id).not.toBe(old.id)
    expect(fresh.homeIssueId).not.toBe(old.homeIssueId)
    expect(await h.connections.isLive({ id: fresh.id, ...claims })).toBe(true)
    // The old id stays dead beside the new one.
    expect(await h.connections.isLive({ id: old.id, ...claims })).toBe(false)
    expect((await h.connections.resolvePrincipal(old.id)).ok).toBe(false)
  })

  it('is live only for its own member and client', async () => {
    const h = await harness()
    const robin = await addMember(h.o)
    const { id } = await h.connect()
    const ask = (member: UserId, clientId: string) => h.connections.isLive({ id, member, clientId })
    expect(await ask(h.admin, CHATGPT.clientId)).toBe(true)
    expect(await ask(robin, CHATGPT.clientId)).toBe(false)
    expect(await ask(h.admin, CLAUDE.clientId)).toBe(false)
  })

  it('a disabled member stops it, and enabling them resumes it', async () => {
    const h = await harness()
    const robin = await addMember(h.o)
    const connection = await h.connect(robin)
    await memberFacts(h.o.store).disable(robin)
    expect(await h.connections.resolvePrincipal(connection.id)).toMatchObject({
      ok: false,
      reason: 'member-disabled',
    })
    expect(await h.connections.connect(robin, CLAUDE)).toMatchObject({ reason: 'not-a-member' })
    await memberFacts(h.o.store).enable(robin)
    expect((await h.connections.resolvePrincipal(connection.id)).ok).toBe(true)
  })

  it('closing the home issue pauses it; archiving or losing it refuses and never remakes it', async () => {
    const h = await harness()
    const connection = await h.connect()
    await h.o.call.issues.close({ id: connection.homeIssueId, reason: 'done' })
    const paused = await h.connections.resolvePrincipal(connection.id)
    expect(paused).toMatchObject({ ok: false, reason: 'home-issue-closed' })
    expect(paused.ok === false && paused.message).toMatch(/Reopen it/)
    // Paused is not revoked: the tokens stay good.
    expect(
      await h.connections.isLive({
        id: connection.id,
        member: h.admin,
        clientId: CHATGPT.clientId,
      }),
    ).toBe(true)
    await h.o.call.issues.update({ id: connection.homeIssueId, patch: { stage: 'backlog' } })
    expect((await h.connections.resolvePrincipal(connection.id)).ok).toBe(true)

    await h.o.call.issues.archive({ id: connection.homeIssueId })
    expect(await h.connections.resolvePrincipal(connection.id)).toMatchObject({
      reason: 'home-issue-archived',
    })
    expect((await h.connect()).homeIssueId).toBe(connection.homeIssueId)

    await h.o.call.issues.delete({ id: connection.homeIssueId })
    expect(await h.connections.resolvePrincipal(connection.id)).toMatchObject({
      reason: 'home-issue-missing',
    })
  })

  it('a membership that ended where it is kept stops it before the member row follows (POD-9295)', async () => {
    const h = await harness()
    const source = bindMembershipSource(h.o.store.users)
    const { id } = await h.connect()
    expect((await h.connections.resolvePrincipal(id)).ok).toBe(true)
    source.ended.add(h.admin)
    expect(await h.o.store.users.get(h.admin)).toBeDefined()
    expect(await h.connections.resolvePrincipal(id)).toMatchObject({
      ok: false,
      reason: 'member-disabled',
    })
    source.unavailable = true
    await expect(h.connections.resolvePrincipal(id)).rejects.toBeInstanceOf(MembershipUnavailable)
  })

  it('an unknown id reads as revoked', async () => {
    const h = await harness()
    expect(await h.connections.resolvePrincipal(newAssistantConnectionId())).toMatchObject({
      reason: 'revoked',
    })
  })
})

describe('its own tasks', () => {
  it('files a sub-issue as itself, for its member', async () => {
    const h = await harness()
    const robin = await addMember(h.o)
    const connection = await h.connect(robin)
    const task = await h.task(await h.principalOf(connection.id))
    expect(await h.o.store.issues.getIssue(task.id)).toMatchObject({
      parentId: connection.homeIssueId,
      audience: 'human',
      origin: 'agent',
      ownerUserId: robin,
      createdByActor: `connection:${connection.id}`,
      createdByOnBehalfOf: robin,
    })
    // Its creator is an agent, not a person whose id happens to be a connection's.
    const row = await h.o.store.issues.getIssue(task.id)
    if (!row) throw new Error('no task')
    expect(issueRowToProjection(row, []).createdBy).toEqual({
      actor: { kind: 'agent', id: `connection:${connection.id}` },
      onBehalfOf: robin,
    })
  })

  it('starts it through a record of its own, for a session spawned by the connection', async () => {
    const h = await harness()
    const connection = await h.connect()
    const principal = await h.principalOf(connection.id)
    const id = await h.startable(principal)
    const task = { id, ...(await h.run(h.as(principal), 'start', { id })) }
    const record = await h.o.store.effects.get(task.effectId)
    expect(record).toMatchObject({
      kind: 'issue.begin',
      actor: `connection:${connection.id}`,
      createdBy: h.admin,
    })
    const settled = await h.o.reg.services.effects.awaitSettled(task.effectId, 20_000)
    expect([settled?.status, settled?.error]).toEqual(['succeeded', undefined])
    const launch = await h.o.store.effects.newestOnTarget(
      'session.launch',
      { kind: 'session', id: task.sessionId },
      'succeeded',
    )
    expect(launch).toMatchObject({ actor: `connection:${connection.id}`, createdBy: h.admin })
    expect(await h.o.store.sessions.getSession(task.sessionId)).toMatchObject({
      spawnedBy: `connection:${connection.id}`,
      ownerUserId: h.admin,
      issueId: task.id,
    })
  })

  it('without a parent it is a proposal, which starts nothing', async () => {
    const h = await harness()
    const connection = await h.connect()
    const proposal = await h.task(await h.principalOf(connection.id), {
      parentId: undefined,
      startNow: true,
    })
    expect(proposal).toMatchObject({ stage: 'proposed' })
    expect(proposal.effectId).toBeUndefined()
  })

  it('two assistants with one mutation id do not read each other’s receipt', async () => {
    const h = await harness()
    const mutationId = asMutationId('same-wire-id')
    const one = await h.principalOf((await h.connect()).id)
    const two = await h.principalOf((await h.connect(h.admin, CLAUDE)).id)
    const a = await h.task(one, { mutationId })
    const replay = await h.task(one, { mutationId })
    const b = await h.task(two, { mutationId })
    expect(replay.id).toBe(a.id)
    expect(b.id).not.toBe(a.id)
    expect(b.parentId).toBe(two.homeIssueId)
  })
})

describe('nothing else', () => {
  it('reads inside its subtree, and nothing outside it', async () => {
    const h = await harness()
    const principal = await h.principalOf((await h.connect()).id)
    const outsider = await h.issueBy(h.admin, 'Not yours')
    const inside = await h.task(principal)
    expect((await h.run(h.as(principal), 'get', { id: inside.id })).id).toBe(inside.id)
    expect(
      JSON.stringify(await h.run(h.as(principal), 'deck', { id: principal.homeIssueId })),
    ).toContain(inside.id)
    for (const proc of ['get', 'comments', 'deck', 'tree', 'children']) {
      await expect(h.run(h.as(principal), proc, { id: outsider.id })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      })
      // An id that does not exist is refused in the same words.
      await expect(h.run(h.as(principal), proc, { id: 'iss_none' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      })
    }
    for (const [proc, input] of [
      ['list', {}],
      ['search', { query: 'Not' }],
      ['events', { since: 0 }],
    ] as const) {
      await expect(h.run(h.as(principal), proc, input)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    }
  })

  it('writes nothing outside, confirmed or not, and nothing on its home issue', async () => {
    const h = await harness()
    const principal = await h.principalOf((await h.connect()).id)
    const outsider = await h.issueBy(h.admin, 'Not yours')
    for (const caller of [h.as(principal), h.as(principal, { overrideScope: true })]) {
      for (const [proc, input] of [
        ['start', { id: outsider.id }],
        ['stop', { id: outsider.id }],
        ['close', { id: outsider.id, reason: 'done' }],
        ['close', { id: principal.homeIssueId, reason: 'done' }],
        ['start', { id: principal.homeIssueId }],
        ['create', { repoPath: '/r', title: 'child', parentId: outsider.id }],
      ] as const) {
        await expect(h.run(caller, proc, input), proc).rejects.toMatchObject({ code: 'FORBIDDEN' })
      }
    }
    expect(await h.o.store.issues.getIssue(outsider.id)).toMatchObject({ closedReason: null })
  })

  it('uses only the commands on its list, even on its own task', async () => {
    const h = await harness()
    const principal = await h.principalOf((await h.connect()).id)
    const task = await h.task(principal)
    for (const [proc, input] of [
      ['update', { id: task.id, patch: { title: 'renamed' } }],
      ['reparent', { id: task.id, parentId: null }],
      ['addSession', { id: task.id }],
      ['delete', { id: task.id }],
      ['share', { id: task.id }],
    ] as const) {
      await expect(h.run(h.as(principal), proc, input), proc).rejects.toMatchObject({
        code: 'FORBIDDEN',
      })
    }
  })

  it('the write entry point refuses it every command that did not admit connections', async () => {
    const h = await harness()
    const principal = await h.principalOf((await h.connect()).id)
    const outsider = await h.issueBy(h.admin, 'Not yours')
    const entry = h.o.reg.services.syncWrite
    const admitted = entry.registry
      .names()
      .filter((name) => entry.registry.lookup(name)?.servesConnections === true)
    expect(admitted.filter((name) => !name.startsWith('issues.'))).toEqual(['effects.create'])

    const submit = async (command: string, input: unknown) =>
      await entry.submit(
        { mutationId: asMutationId(`m-${command}`), command, version: 1, input, confirmed: true },
        principal,
        'trpc',
      )
    const refused = { outcome: 'rejected', refusal: { kind: 'unauthorized' } }
    // Straight at the entry point, past the dispatcher's own guard.
    expect(await submit('issues.close', { id: outsider.id, reason: 'done' })).toMatchObject(refused)
    expect(
      await submit('records.issueProjection.edit', { id: outsider.id, changes: { title: 'x' } }),
    ).toMatchObject(refused)
    // A record of a kind an assistant may not ask for.
    expect(
      await submit('effects.create', {
        id: 'eff_00000000-0000-4000-8000-000000000001',
        kind: 'issue.addSession',
        target: { kind: 'issue', id: principal.homeIssueId },
        input: { sessionId: '00000000-0000-4000-8000-000000000002' },
      }),
    ).toMatchObject(refused)
  })

  it('a principal of another workspace is refused by its member’s half too', async () => {
    const h = await harness()
    const principal = await h.principalOf((await h.connect()).id)
    const foreign = {
      ...principal,
      memberCapability: { ...principal.memberCapability, workspaceId: 'ws_other' as never },
    }
    await expect(h.run(h.as(foreign), 'get', { id: principal.homeIssueId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'not_workspace_member',
    })
  })
})

describe('the repositories it may use', () => {
  it('a narrowed list refuses new and existing tasks elsewhere, without naming a path', async () => {
    const h = await harness()
    const connection = await h.connect()
    const elsewhere = await h.task(await h.principalOf(connection.id), { repoPath: '/r2' })
    await h.connections.updatePolicy(h.admin, connection.id, { repos: [await h.repoId('/r')] })

    const principal = await h.principalOf(connection.id)
    expect((await h.task(principal)).parentId).toBe(connection.homeIssueId)
    await expect(h.task(principal, { repoPath: '/r2' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'repo "r2" is not one this assistant may use',
    })
    await expect(
      h.run(h.as(principal), 'close', { id: elsewhere.id, reason: 'done' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    // Reading what it already asked for still works.
    expect((await h.run(h.as(principal), 'get', { id: elsewhere.id })).id).toBe(elsewhere.id)

    await h.connections.updatePolicy(h.admin, connection.id, { repos: [] })
    await expect(h.task(await h.principalOf(connection.id))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
  })

  it('a repository removed from the workspace takes no new task, list or no list', async () => {
    const h = await harness()
    const connection = await h.connect()
    const principal = await h.principalOf(connection.id)
    await h.connections.updatePolicy(h.admin, connection.id, { repos: [await h.repoId('/r2')] })
    const narrowed = await h.principalOf(connection.id)
    await h.o.store.repos.removeRepo('/r2', h.o.machineId)
    for (const caller of [principal, narrowed]) {
      await expect(h.task(caller, { repoPath: '/r2' })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    }
  })

  it('a list this build cannot read is an empty one', async () => {
    const h = await harness()
    const connection = await h.connect()
    await h.o.store.assistantConnections.setPolicy({
      id: connection.id,
      memberId: h.admin,
      repos: [{ not: 'an id' } as never],
      agentProfileId: null,
    })
    expect((await h.connections.get(connection.id))?.repos).toEqual([])
  })
})

describe('work that runs later', () => {
  it('a stored record of an ended connection runs as nobody, never as its member', async () => {
    const h = await harness()
    const connection = await h.connect()
    const task = await h.task(await h.principalOf(connection.id), { startNow: true })
    const record = await h.o.store.effects.get(task.effectId)
    if (!record) throw new Error('no record')
    const writer = async () =>
      await writerPrincipalNow(
        h.o.reg.live,
        h.o.store.users,
        record,
        h.o.reg.services.assistantConnections,
      )
    expect(await writer()).toMatchObject({ kind: 'connection', connectionId: connection.id })
    await h.connections.revoke(h.admin, connection.id)
    expect(await writer()).toBeUndefined()
  })

  for (const [then, status, code] of [
    ['is refused when the membership has ended', 'failed', 'refused'],
    ['runs when the member is still active', 'succeeded', undefined],
  ] as const) {
    it(`a stored start waits while the memberships cannot be read, then ${then} (POD-9295)`, async () => {
      const h = await harness()
      const source = bindMembershipSource(h.o.store.users)
      const connection = await h.connect()
      const principal = await h.principalOf(connection.id)
      const id = await h.startable(principal)
      source.unavailable = true
      const task = await h.run(h.as(principal), 'start', { id })
      const record = async () => await h.o.store.effects.get(task.effectId)
      const { runner } = h.o.reg.live.effects
      await runner.sweep()
      await runner.idle()
      expect(await record()).toMatchObject({ status: 'pending', attempts: 0 })

      source.unavailable = false
      if (status === 'failed') source.ended.add(h.admin)
      await runner.sweep()
      await runner.idle()
      const ended = await record()
      expect([ended?.status, ended?.error?.code]).toEqual([status, code])
      expect(ended?.attempts).toBe(1)
    })
  }
})

describe('managing them', () => {
  it('only the member’s own live connection changes, and a field left out is kept', async () => {
    const h = await harness()
    const robin = await addMember(h.o)
    const { id } = await h.connect()
    for (const change of [
      h.connections.revoke(robin, id),
      h.connections.updatePolicy(robin, id, { repos: [] }),
    ]) {
      await expect(change).rejects.toThrow(/unknown assistant connection/)
    }
    const repo = await h.repoId('/r')
    await h.connections.updatePolicy(h.admin, id, { repos: [repo, repo] })
    expect(await h.connections.updatePolicy(h.admin, id, { agentProfileId: 'p1' })).toMatchObject({
      repos: [repo],
      agentProfileId: 'p1',
    })
    expect(await h.connections.get(id)).toMatchObject({ repos: [repo], agentProfileId: 'p1' })
    await h.connections.revoke(h.admin, id)
    await expect(h.connections.updatePolicy(h.admin, id, { repos: null })).rejects.toThrow(
      /unknown assistant connection/,
    )
    expect(await h.connections.list(h.admin)).toEqual([])
  })

  it('a revoke tells the platform through a job of its own transaction', async () => {
    const h = await harness()
    const { id } = await h.connect()
    const jobs = async () =>
      await h.o.store.database.jobs.ofKind(h.o.store.workspaceId, ASSISTANT_CONNECTION_ENDED.kind)
    expect(await jobs()).toEqual([])
    await expect(
      h.o.store.transact(async () => {
        await h.connections.revoke(h.admin, id)
        throw new Error('the unit fails')
      }),
    ).rejects.toThrow('the unit fails')
    expect(await jobs()).toEqual([])
    expect((await h.connections.resolvePrincipal(id)).ok).toBe(true)

    await h.connections.revoke(h.admin, id)
    expect((await jobs()).map((job) => job.key)).toEqual([id])
  })

  it('"last used" moves at most once a minute', async () => {
    let now = Date.parse('2026-12-28T10:00:00.000Z')
    const h = await harness(() => now)
    const { id } = await h.connect()
    const use = async () => {
      const row = await h.connections.get(id)
      if (row) await h.connections.noteUse(row)
      return (await h.connections.get(id))?.lastUsedAt
    }
    const first = await use()
    expect(first).toBe('2026-12-28T10:00:00.000Z')
    now += LAST_USED_EVERY_MS - 1
    expect(await use()).toBe(first)
    now += 2
    expect(await use()).not.toBe(first)
  })
})

describe('the auto-archive', () => {
  it('leaves the closed home of a live connection alone, and takes it once revoked', async () => {
    const h = await harness()
    const connection = await h.connect()
    const ordinary = await h.issueBy(h.admin, 'Done thing')
    for (const id of [connection.homeIssueId, asIssueId(ordinary.id)]) {
      await h.o.call.issues.close({ id, reason: 'done' })
      await h.o.call.issues.markRead({ id })
    }
    const later = Date.now() + 8 * DAY_MS
    const { attention } = h.o.reg.issues
    const observed = async () => {
      const row = await h.o.store.issues.getIssue(connection.homeIssueId)
      if (!row) throw new Error('no home issue')
      return await attention.tryAutoArchiveObserved(
        {
          issueId: row.id,
          stage: row.stage,
          closedReason: row.closedReason ?? null,
          readerUserId: h.admin,
          archived: false,
          deletedAt: null,
        },
        later,
      )
    }
    expect(await observed()).toBe('precondition')
    expect((await attention.sweepAutoArchive(later)).map((issue) => issue.id)).toEqual([
      ordinary.id,
    ])
    await h.connections.revoke(h.admin, connection.id)
    expect(await observed()).toBe('applied')
  })
})
