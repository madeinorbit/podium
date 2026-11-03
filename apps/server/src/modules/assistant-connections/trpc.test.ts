/**
 * Settings → Assistants procedures (POD-6317) over the real router: the
 * `assistantConnections` family as a browser calls it, for two members.
 *
 * Every refusal has its counterfactual: the same call succeeding for the
 * member who owns the connection, so a gate that refused everyone would fail.
 */

import { firstAdminMemberId, newMemberId, type UserId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { SuperagentService } from '../../modules/superagent'
import { SessionRegistry } from '../../relay'
import { RepoRegistry } from '../../repo-registry'
import { appRouter } from '../../router'

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.dispose()
})

async function harness() {
  const registry = await SessionRegistry.create(undefined, undefined, {
    instanceId: 'assistant-connections-trpc-test',
  })
  registries.push(registry)
  const store = registry.sessionStore
  await store.repos.addRepo('/repo/one', store.hostMachineId)
  await store.repos.addRepo('/repo/two', store.hostMachineId)
  const repos = new RepoRegistry(registry, store)
  const superagent = await SuperagentService.create(registry.modules, repos, store)
  const robin = newMemberId() as unknown as UserId
  await store.users.create(
    {
      id: robin,
      displayName: 'Robin',
      role: 'member',
      createdAt: '2026-11-03T00:00:00.000Z',
      disabledAt: null,
    },
    'hash',
  )
  const admin = firstAdminMemberId()
  const callerFor = (user: UserId, role: 'admin' | 'member', actorSessionId?: string) => {
    const principal = userCommandPrincipal(user, role)
    return appRouter.createCaller({
      registry,
      repos,
      superagent,
      capability: actorSessionId
        ? { ...principal.capability, actorSessionId }
        : principal.capability,
      principal,
    } as Parameters<typeof appRouter.createCaller>[0])
  }
  const connections = registry.modules.assistantConnections
  return {
    registry,
    connections,
    admin,
    robin,
    asAdmin: callerFor(admin, 'admin'),
    asRobin: callerFor(robin, 'member'),
    callerFor,
  }
}

describe('assistantConnections.list', () => {
  it('lists only the caller’s own active connections, with the repos an allowlist may name', async () => {
    const h = await harness()
    const mine = await h.connections.getOrCreate(h.robin, 'client-chatgpt', 'ChatGPT')
    const theirs = await h.connections.getOrCreate(h.admin, 'client-claude', 'Claude')

    const robinList = await h.asRobin.assistantConnections.list()
    expect(robinList.connections.map((c) => c.id)).toEqual([mine.id])
    expect(robinList.connections[0]).toMatchObject({
      clientName: 'ChatGPT',
      homeIssueId: mine.homeIssueId,
      repos: null,
      agentProfileId: null,
      lastUsedAt: null,
    })
    expect([...robinList.repoPaths].sort()).toEqual(['/repo/one', '/repo/two'])

    const adminList = await h.asAdmin.assistantConnections.list()
    expect(adminList.connections.map((c) => c.id)).toEqual([theirs.id])
  })

  it('leaves out a revoked connection', async () => {
    const h = await harness()
    const mine = await h.connections.getOrCreate(h.robin, 'client-chatgpt', 'ChatGPT')
    await h.asRobin.assistantConnections.revoke({ id: mine.id })
    expect((await h.asRobin.assistantConnections.list()).connections).toEqual([])
  })
})

describe('assistantConnections.update', () => {
  it('persists the repo allowlist and the agent profile, and resets both to the defaults', async () => {
    const h = await harness()
    const mine = await h.connections.getOrCreate(h.robin, 'client-chatgpt', 'ChatGPT')
    const profile = await h.registry.modules.agentProfiles.create(
      { userId: h.admin, actorSessionId: null },
      { name: 'reviewer', description: '', candidates: [], instructions: '' },
    )

    const updated = await h.asRobin.assistantConnections.update({
      id: mine.id,
      repos: ['/repo/two'],
      agentProfile: 'reviewer',
    })
    expect(updated).toMatchObject({ repos: ['/repo/two'], agentProfileId: profile.id })
    // Persisted: the row the next assistant call reads, not just the answer.
    expect(await h.connections.get(mine.id)).toMatchObject({
      repos: ['/repo/two'],
      agentProfileId: profile.id,
    })
    const resolved = await h.connections.resolvePrincipal(mine.id)
    expect(resolved.ok && resolved.principal).toMatchObject({
      repos: ['/repo/two'],
      agentProfileId: profile.id,
    })

    // Omitting a field keeps it.
    await h.asRobin.assistantConnections.update({ id: mine.id, repos: ['/repo/one'] })
    expect(await h.connections.get(mine.id)).toMatchObject({
      repos: ['/repo/one'],
      agentProfileId: profile.id,
    })

    // null = every repo / the member's default.
    await h.asRobin.assistantConnections.update({ id: mine.id, repos: null, agentProfile: null })
    expect(await h.connections.get(mine.id)).toMatchObject({ repos: null, agentProfileId: null })
  })

  it('refuses a repo that is not registered and a profile that does not exist, changing nothing', async () => {
    const h = await harness()
    const mine = await h.connections.getOrCreate(h.robin, 'client-chatgpt', 'ChatGPT')
    await expect(
      h.asRobin.assistantConnections.update({ id: mine.id, repos: ['/elsewhere'] }),
    ).rejects.toThrow(/Not a registered repo: \/elsewhere/)
    await expect(
      h.asRobin.assistantConnections.update({
        id: mine.id,
        repos: ['/repo/one'],
        agentProfile: 'nobody',
      }),
    ).rejects.toThrow(/No agent profile "nobody"/)
    expect(await h.connections.get(mine.id)).toMatchObject({ repos: null, agentProfileId: null })
  })
})

describe('assistantConnections.revoke', () => {
  it('sets revokedAt, and the connection’s next resolvePrincipal is refused', async () => {
    const h = await harness()
    const mine = await h.connections.getOrCreate(h.robin, 'client-chatgpt', 'ChatGPT')
    expect((await h.connections.resolvePrincipal(mine.id)).ok).toBe(true)

    const revoked = await h.asRobin.assistantConnections.revoke({ id: mine.id })
    expect(revoked.revokedAt).toEqual(expect.any(String))
    expect((await h.connections.get(mine.id))?.revokedAt).toBe(revoked.revokedAt)
    expect(await h.connections.resolvePrincipal(mine.id)).toMatchObject({
      ok: false,
      reason: 'revoked',
    })
  })
})

describe('another member’s connection', () => {
  it('cannot be read, updated or revoked, and fails as an unknown id', async () => {
    const h = await harness()
    const theirs = await h.connections.getOrCreate(h.admin, 'client-claude', 'Claude')

    // Read: not in Robin's list.
    expect((await h.asRobin.assistantConnections.list()).connections).toEqual([])
    // Update and revoke: refused exactly as an id that does not exist.
    await expect(
      h.asRobin.assistantConnections.update({ id: theirs.id, repos: ['/repo/one'] }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(h.asRobin.assistantConnections.update({ id: theirs.id })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    await expect(h.asRobin.assistantConnections.revoke({ id: theirs.id })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    // Nothing changed, and the owner can still use it.
    expect(await h.connections.get(theirs.id)).toMatchObject({ repos: null, revokedAt: null })
    expect((await h.connections.resolvePrincipal(theirs.id)).ok).toBe(true)

    // Counterfactual: the owner's own calls succeed. An admin role does not
    // reach Robin's connection either — ownership, not role, decides.
    await expect(
      h.asAdmin.assistantConnections.update({ id: theirs.id, repos: ['/repo/one'] }),
    ).resolves.toMatchObject({ repos: ['/repo/one'] })
    const robins = await h.connections.getOrCreate(h.robin, 'client-chatgpt', 'ChatGPT')
    await expect(h.asAdmin.assistantConnections.revoke({ id: robins.id })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
  })

  it('an agent session acting for the member is refused; the member is not', async () => {
    const h = await harness()
    const mine = await h.connections.getOrCreate(h.robin, 'client-chatgpt', 'ChatGPT')
    const agent = h.callerFor(h.robin, 'member', 'ses_agent')
    await expect(
      agent.assistantConnections.update({ id: mine.id, repos: null }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(agent.assistantConnections.revoke({ id: mine.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    expect((await h.connections.get(mine.id))?.revokedAt).toBeNull()
    await expect(h.asRobin.assistantConnections.revoke({ id: mine.id })).resolves.toBeTruthy()
  })
})
