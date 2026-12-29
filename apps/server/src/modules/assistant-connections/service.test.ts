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
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import type { ConnectionCommandPrincipal } from '../../command-principal'
import { DRIZZLE_MIGRATIONS } from '../../migrations/drizzle-manifest.generated'
import { PG_MIGRATIONS } from '../../migrations/pg/manifest.generated'
import { memberFacts } from '../../store/fixtures/test-support'
import { MembershipUnavailable } from '../../store/users'
import { fixtureInventory } from '../../test-support/daemon-inventory'
import { bindMembershipSource } from '../../test-support/fixture-memberships'
import { runJobNow } from '../../test-support/jobs'
import { testStoreEngine } from '../../test-support/pg-test-database'
import { writerPrincipalNow } from '../effects/writer'
import type { IssueCaller } from '../issues/command-ctx'
import { issueRowToProjection } from '../issues/projection'
import { createJobKinds } from '../jobs/kinds'
import { disposeOracles, makeOracle, type Oracle } from '../sessions/oracle-support'
import { ASSISTANT_CONNECTION_ENDED } from './ended-refs'
import { LIFT_HOME_TASKS } from './legacy-home'
import { defineLiftHomeTasksJob } from './legacy-home-job'
import { type AssistantConnectionService, LAST_USED_EVERY_MS } from './service'

afterEach(() => disposeOracles())

type Client = Parameters<AssistantConnectionService['connect']>[1]
const CHATGPT = {
  clientId: 'https://chatgpt.example/client.json',
  clientName: 'ChatGPT',
  allTasks: true,
}
const CLAUDE = { clientId: 'client-claude', clientName: 'Claude', allTasks: true }
/** Connected under the question of before POD-9313. */
const NARROW = { clientId: 'client-narrow', clientName: 'Narrow' }

async function harness(now: () => number = Date.now) {
  const o = await makeOracle({ now })
  await o.store.repos.addRepo('/r', o.machineId)
  await o.store.repos.addRepo('/r2', o.machineId)
  const connections = o.reg.services.assistantConnections
  const admin = firstAdminMemberId()
  const connect = async (member: UserId = admin, client: Client = CHATGPT) => {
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
  it('files no issue and needs no repository', async () => {
    const o = await makeOracle()
    const admin = firstAdminMemberId()
    const { assistantConnections } = o.reg.services
    const outcome = await assistantConnections.connect(admin, CHATGPT)
    if (!outcome.ok) throw new Error(outcome.reason)
    expect(outcome.connection).toMatchObject({
      memberId: admin,
      clientId: CHATGPT.clientId,
      repos: null,
      agentProfileId: null,
      revokedAt: null,
      pausedAt: null,
    })
    expect(await o.reg.issues.reports.list()).toEqual([])
    expect((await assistantConnections.resolvePrincipal(outcome.connection.id)).ok).toBe(true)
  })

  it('two consents at once make one connection', async () => {
    const h = await harness()
    const [a, b] = await Promise.all([h.connect(), h.connect()])
    const again = await h.connect()
    expect([b.id, again.id]).toEqual([a.id, a.id])
    expect(await h.connections.list(h.admin)).toHaveLength(1)
  })

  it('each client and each member has its own', async () => {
    const h = await harness()
    const robin = await addMember(h.o)
    const mine = await h.connect()
    const other = await h.connect(h.admin, CLAUDE)
    const theirs = await h.connect(robin)
    expect(new Set([mine.id, other.id, theirs.id]).size).toBe(3)
  })

  it('refuses someone who is no member', async () => {
    const h = await harness()
    expect(await h.connections.connect(asUserId('mem_nobody'), CHATGPT)).toMatchObject({
      ok: false,
      reason: 'not-a-member',
    })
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

  it('its person’s name for it is what it is called; the registered one stays', async () => {
    const h = await harness()
    const { id } = await h.connect(h.admin, {
      ...CHATGPT,
      clientName: 'Cursor',
      name: ' Grok\nbot ',
    })
    const named = async () => (await h.connections.namesOf([id])).get(id)
    expect(await named()).toBe('Grok bot')
    expect(await h.connections.get(id)).toMatchObject({
      clientName: 'Cursor',
      nickname: 'Grok bot',
    })
    // Signing in again keeps it, unless the consent page gave another.
    await h.connect()
    expect(await named()).toBe('Grok bot')
    await h.connect(h.admin, { ...CHATGPT, name: 'Phone bot' })
    expect(await named()).toBe('Phone bot')
    await h.connections.updatePolicy(h.admin, id, { paused: true })
    expect(await h.connections.resolvePrincipal(id)).toMatchObject({
      message: expect.stringMatching(/^Phone bot is paused/),
    })
    // Blank, or the registered name typed again, is no name of its own.
    for (const name of ['  ', 'Cursor', null]) {
      await h.connections.updatePolicy(h.admin, id, { name: 'Phone bot' })
      expect((await h.connections.updatePolicy(h.admin, id, { name })).nickname).toBeNull()
      expect(await named()).toBe('Cursor')
    }
  })
})

describe('who may act now', () => {
  it('a live connection acts as an agent of its member, and by itself reaches nothing', async () => {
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
        scope: { kind: 'none' },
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

  it('its member pauses and resumes it; the tokens stay good and a new sign-in is no switch', async () => {
    const h = await harness()
    const connection = await h.connect()
    const pause = async (paused: boolean) =>
      await h.connections.updatePolicy(h.admin, connection.id, { paused })
    const { pausedAt } = await pause(true)
    const paused = await h.connections.resolvePrincipal(connection.id)
    expect(paused).toMatchObject({ ok: false, reason: 'paused' })
    expect(paused.ok === false && paused.message).toMatch(/ChatGPT is paused.*Resume it/)
    // Paused is not revoked, and pausing again keeps the first date.
    const claims = { member: h.admin, clientId: CHATGPT.clientId }
    expect(await h.connections.isLive({ id: connection.id, ...claims })).toBe(true)
    expect((await pause(true)).pausedAt).toBe(pausedAt)
    expect(await h.connect()).toMatchObject({ id: connection.id, pausedAt })
    // Another change of its policy leaves the switch alone.
    await h.connections.updatePolicy(h.admin, connection.id, { repos: null })
    expect((await h.connections.resolvePrincipal(connection.id)).ok).toBe(false)
    await pause(false)
    expect((await h.connections.resolvePrincipal(connection.id)).ok).toBe(true)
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
  it('files a top-level task in the repository it names, as itself, for its member', async () => {
    const h = await harness()
    const robin = await addMember(h.o)
    const connection = await h.connect(robin)
    const task = await h.task(await h.principalOf(connection.id), { repoPath: '/r2' })
    expect(await h.o.store.issues.getIssue(task.id)).toMatchObject({
      parentId: null,
      repoPath: '/r2',
      stage: 'backlog',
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

  it('a top-level task is no proposal and starts at once when asked to', async () => {
    const h = await harness()
    const principal = await h.principalOf((await h.connect()).id)
    const task = await h.task(principal, { audience: 'agent', startNow: true })
    expect(await h.o.store.effects.get(task.effectId)).toMatchObject({ kind: 'issue.begin' })
    // For its person, whatever the call says.
    expect(await h.o.store.issues.getIssue(task.id)).toMatchObject({ audience: 'human' })
    const sub = await h.task(principal, { parentId: task.id })
    expect(await h.o.store.issues.getIssue(sub.id)).toMatchObject({ parentId: task.id })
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
    expect(await h.o.store.issues.getIssue(b.id)).toMatchObject({
      createdByActor: `connection:${two.connectionId}`,
    })
  })
})

describe('nothing else', () => {
  /** What an assistant may ask of one task, reads and writes. */
  const ON_A_TASK = (id: string) =>
    [
      ['get', { id }],
      ['comments', { id }],
      ['deck', { id }],
      ['tree', { id }],
      ['children', { id }],
      ['start', { id }],
      ['stop', { id }],
      ['addComment', { id, body: 'x' }],
      ['close', { id, reason: 'done' }],
      ['create', { repoPath: '/r', title: 'child', parentId: id }],
    ] as const
  const refusedAll = async (
    h: Awaited<ReturnType<typeof harness>>,
    principal: ConnectionCommandPrincipal,
    id: string,
    words: RegExp,
  ) => {
    for (const caller of [h.as(principal), h.as(principal, { overrideScope: true })])
      for (const [proc, input] of ON_A_TASK(id))
        await expect(h.run(caller, proc, input), proc).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: expect.stringMatching(words),
        })
  }

  it('reads and steers its person’s tasks, whoever filed them', async () => {
    const h = await harness()
    const principal = await h.principalOf((await h.connect()).id)
    const theirs = await h.issueBy(h.admin, 'Filed by the person')
    const others = await h.task(await h.principalOf((await h.connect(h.admin, CLAUDE)).id))
    for (const { id } of [theirs, others]) {
      expect((await h.run(h.as(principal), 'get', { id })).id).toBe(id)
      await h.run(h.as(principal), 'close', { id, reason: 'done' })
      expect(await h.o.store.issues.getIssue(id)).toMatchObject({ closedReason: 'done' })
    }
  })

  it('a project taken off the list is refused for reads and writes, as an unknown task is', async () => {
    const h = await harness()
    const connection = await h.connect()
    const elsewhere = await h.o.call.issues.create({
      repoPath: '/r2',
      title: 'Elsewhere',
      startNow: false,
    })
    const update = async (repos: readonly RepoId[] | null) =>
      await h.connections.updatePolicy(h.admin, connection.id, { repos })
    await update([await h.repoId('/r')])
    const principal = await h.principalOf(connection.id)
    await refusedAll(h, principal, elsewhere.id, /^issue "iss_[^"]+" is not one of the tasks/)
    await refusedAll(h, principal, 'iss_none', /^issue "iss_none" is not one of the tasks/)
    expect(await h.o.store.issues.getIssue(elsewhere.id)).toMatchObject({ closedReason: null })
    // Moved into an allowed project's tree, it is still in its own project.
    const mission = await h.issueBy(h.admin, 'Mission')
    await h.o.call.issues.reparent({ id: elsewhere.id, parentId: mission.id })
    await refusedAll(h, principal, elsewhere.id, /not one of the tasks/)
    await update(null)
    const wide = await h.principalOf(connection.id)
    expect((await h.run(h.as(wide), 'get', { id: elsewhere.id })).id).toBe(elsewhere.id)
  })

  it('without its person’s word it uses only the tasks it started, wherever they are', async () => {
    const h = await harness()
    const robin = await addMember(h.o)
    const narrow = await h.connect(h.admin, NARROW)
    expect(narrow.allTasks).toBe(false)
    const principal = await h.principalOf(narrow.id)
    const own = await h.task(principal)
    const outside = [
      await h.issueBy(h.admin, 'The person’s'),
      await h.issueBy(h.admin, 'The person’s, under it', own.id),
      await h.task(await h.principalOf((await h.connect(h.admin, CLAUDE)).id)),
      await h.task(await h.principalOf((await h.connect(robin)).id)),
    ]
    for (const { id } of outside)
      await refusedAll(h, principal, id, /is not one of this assistant's tasks/)
    // A task its person moves stays its own.
    await h.o.call.issues.reparent({ id: own.id, parentId: outside[0]?.id ?? null })
    expect((await h.run(h.as(principal), 'get', { id: own.id })).id).toBe(own.id)

    // Signing in again widens nothing; the person's choice does, in Settings or at the consent.
    expect((await h.connect(h.admin, NARROW)).allTasks).toBe(false)
    expect((await h.connect(h.admin, { ...NARROW, allTasks: true })).allTasks).toBe(true)
    expect((await h.connect(h.admin, NARROW)).allTasks).toBe(true)
    expect(await h.connect(h.admin, { ...NARROW, allTasks: false })).toMatchObject({
      id: narrow.id,
      allTasks: false,
    })
    await h.connections.updatePolicy(h.admin, narrow.id, { allTasks: true })
    const wide = await h.principalOf(narrow.id)
    for (const { id } of outside) expect((await h.run(h.as(wide), 'get', { id })).id).toBe(id)
    await h.connections.updatePolicy(h.admin, narrow.id, { allTasks: false })
    await refusedAll(h, await h.principalOf(narrow.id), outside[0]?.id ?? '', /this assistant's/)
  })

  it('a deleted task is gone for it too', async () => {
    const h = await harness()
    const principal = await h.principalOf((await h.connect()).id)
    const own = await h.task(principal)
    const theirs = await h.issueBy(h.admin, 'Theirs')
    for (const { id } of [own, theirs]) {
      await h.o.call.issues.delete({ id })
      await refusedAll(h, principal, id, /not one of the tasks/)
    }
  })

  it('board-wide reads are not on its list', async () => {
    const h = await harness()
    const principal = await h.principalOf((await h.connect()).id)
    for (const [proc, input] of [
      ['list', {}],
      ['search', { query: 'Not' }],
      ['events', { since: 0 }],
    ] as const) {
      await expect(h.run(h.as(principal), proc, input)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    }
  })

  it('who created a task is the server’s word, whatever the call says', async () => {
    const h = await harness()
    const principal = await h.principalOf((await h.connect(h.admin, NARROW)).id)
    const actor = `connection:${principal.connectionId}`
    const forged = await h.o.call.issues.create({
      repoPath: '/r',
      title: 'Forged',
      startNow: false,
      createdByActor: actor,
      actor,
    } as never)
    expect((await h.o.store.issues.getIssue(forged.id))?.createdByActor).toBe(h.admin)
    await expect(h.run(h.as(principal), 'get', { id: forged.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
  })

  it('a bare number two repositories have is refused without saying where it exists', async () => {
    const h = await harness()
    const principal = await h.principalOf((await h.connect()).id)
    await h.issueBy(h.admin, 'Number one here')
    await h.o.call.issues.create({ repoPath: '/r2', title: 'And there', startNow: false })
    await expect(h.run(h.as(principal), 'get', { id: '1' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringMatching(/^issue "1" is not one of the tasks/),
    })
  })

  it('uses only the commands on its list, even on its own task', async () => {
    const h = await harness()
    const principal = await h.principalOf((await h.connect()).id)
    const task = await h.task(principal)
    for (const [proc, input] of [
      // Its edits are the fields of `update_task`; the rest of the patch is not reached.
      ['update', { id: task.id, patch: { title: 'renamed', archived: true } }],
      ['action', { id: task.id, kind: 'merge' }],
      ['reparent', { id: task.id, parentId: null }],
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
    const principal = await h.principalOf((await h.connect(h.admin, NARROW)).id)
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
        kind: 'issue.rebase',
        target: { kind: 'issue', id: (await h.task(principal)).id },
        input: {},
      }),
    ).toMatchObject(refused)
  })

  it('a principal of another workspace is refused by its member’s half too', async () => {
    const h = await harness()
    const principal = await h.principalOf((await h.connect()).id)
    const { id } = await h.task(principal)
    const foreign = {
      ...principal,
      memberCapability: { ...principal.memberCapability, workspaceId: 'ws_other' as never },
    }
    await expect(h.run(h.as(foreign), 'get', { id })).rejects.toMatchObject({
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
    expect((await h.task(principal)).id).toBeDefined()
    await expect(h.task(principal, { repoPath: '/r2' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'repo "r2" is not one this assistant may use',
    })
    await expect(
      h.run(h.as(principal), 'close', { id: elsewhere.id, reason: 'done' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    // Its own words for a task it started: its person can put the repository back.
    await expect(h.run(h.as(principal), 'get', { id: elsewhere.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'repo "r2" is not one this assistant may use',
    })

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
      nickname: null,
      defaults: { machineId: null, agent: null, model: null, effort: null },
      repos: [{ not: 'an id' } as never],
      agentProfileId: null,
      allTasks: false,
      pausedAt: null,
    })
    expect((await h.connections.get(connection.id))?.repos).toEqual([])
  })
})

describe('work that runs later', () => {
  it('a stored record of a paused or ended connection runs as nobody, never as its member', async () => {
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
    await h.connections.updatePolicy(h.admin, connection.id, { paused: true })
    expect(await writer()).toBeUndefined()
    await h.connections.updatePolicy(h.admin, connection.id, { paused: false })
    expect(await writer()).toBeDefined()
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
      h.connections.updatePolicy(robin, id, { paused: true }),
      h.connections.updatePolicy(robin, id, { allTasks: true }),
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

describe('a connection made before POD-9313, with a home issue', () => {
  /** What the build before left: the home in `/r`, the tasks under it, one in `/r2`. */
  const madeBefore = async () => {
    const h = await harness()
    const connection = await h.connect()
    const home = await h.issueBy(h.admin, 'ChatGPT')
    const homeId = asIssueId(home.id)
    const assistants = h.o.store.assistantConnections
    const old = {
      ...connection,
      id: newAssistantConnectionId(),
      clientId: 'old',
      allTasks: false,
      legacyHome: homeId,
    }
    await assistants.insert(old)
    const file = async (repoPath: string) =>
      asIssueId(
        (
          await h.o.reg.issues.crud.create(h.o.reg.issues.reports.store.serverWriter, {
            repoPath,
            title: `In ${repoPath}`,
            startNow: false,
            parentId: homeId,
            ownerUserId: h.admin,
            createdByActor: `connection:${old.id}`,
            createdByOnBehalfOf: h.admin,
          })
        ).id,
      )
    const tasks = [await file('/r'), await file('/r2')] as const
    const kinds = createJobKinds()
    defineLiftHomeTasksJob(kinds)
    /** As the migration schedules it: its own SQL, on this engine. */
    const schedule = async () => {
      const migration = (testStoreEngine() === 'pg' ? PG_MIGRATIONS : DRIZZLE_MIGRATIONS).find(
        (entry) => entry.name.endsWith('_assistant-tasks-top-level'),
      )
      const text = migration?.sql ?? ''
      await h.o.store.database.queries.rootDb.run(
        sql.raw(text.slice(text.indexOf('INSERT INTO jobs'))),
      )
    }
    const job = async () =>
      await h.o.store.database.jobs.get(h.o.store.workspaceId, LIFT_HOME_TASKS.kind, '')
    const lift = async () => {
      for (let runs = 0; (await job()) !== undefined; runs++) {
        if (runs > 5) throw new Error('the job does not end')
        await runJobNow(h.o.store.database, kinds, {
          kind: LIFT_HOME_TASKS.kind,
          workspace: h.o.store.workspaceId,
          key: '',
          services: async () => h.o.reg.services,
        })
      }
    }
    const issue = async (id: IssueId) => await h.o.store.issues.getIssue(id)
    return {
      ...h,
      old,
      homeId,
      tasks,
      schedule,
      job,
      lift,
      issue,
      row: () => assistants.get(old.id),
    }
  }

  it('its tasks go to the top level of their own projects, once, and stay its own', async () => {
    const h = await madeBefore()
    await h.schedule()
    expect((await h.job())?.dueAt).toBeGreaterThan(Date.now() + 10 * 60_000)
    await h.lift()
    for (const [at, id] of h.tasks.entries()) {
      expect(await h.issue(id)).toMatchObject({ parentId: null, repoPath: ['/r', '/r2'][at] })
      expect((await h.run(h.as(await h.principalOf(h.old.id)), 'get', { id })).id).toBe(id)
    }
    expect(await h.issue(h.homeId)).toMatchObject({ closedReason: 'cancelled' })
    expect(await h.row()).toMatchObject({ legacyHome: null, pausedAt: null })
    // A second run touches nothing, also not a task its person files under another one since.
    await h.o.call.issues.reparent({ id: h.tasks[1], parentId: h.tasks[0] })
    await h.schedule()
    await h.lift()
    expect(await h.issue(h.tasks[1])).toMatchObject({ parentId: h.tasks[0] })
  })

  for (const [how, end] of [
    ['closed', async (h, id) => await h.o.call.issues.close({ id, reason: 'done' })],
    ['archived', async (h, id) => await h.o.call.issues.archive({ id })],
    ['deleted', async (h, id) => await h.o.call.issues.delete({ id })],
  ] as ReadonlyArray<
    readonly [string, (h: Awaited<ReturnType<typeof madeBefore>>, id: IssueId) => Promise<unknown>]
  >) {
    it(`a ${how} home pauses it until it is lifted, and is its pause afterwards`, async () => {
      const h = await madeBefore()
      await end(h, h.homeId)
      const reason = async () => {
        const resolved = await h.connections.resolvePrincipal(h.old.id)
        return resolved.ok ? undefined : resolved.reason
      }
      expect(await reason()).toBe('paused')
      await h.schedule()
      await h.lift()
      expect(await reason()).toBe('paused')
      expect(await h.row()).toMatchObject({ legacyHome: null, pausedAt: expect.any(String) })
      await h.connections.updatePolicy(h.admin, h.old.id, { paused: false })
      expect(await reason()).toBeUndefined()
    })
  }
})
