/** Settings → assistants (POD-9275): the served procedures, over the composed server. */
import { asRepoId, firstAdminMemberId, newAssistantConnectionId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { coarselyPermitted } from '../front-door'
import { plainCommands } from '../plain-command/commands'
import { disposeOracles, makeOracle } from '../sessions/oracle-support'
import { humanOnly } from './registry'

afterEach(() => disposeOracles())

async function harness() {
  const o = await makeOracle()
  await o.store.repos.addRepo('/work/podium', o.machineId)
  const outcome = await o.reg.services.assistantConnections.connect(firstAdminMemberId(), {
    clientId: 'client-chatgpt',
    clientName: 'ChatGPT',
  })
  if (!outcome.ok) throw new Error(outcome.reason)
  return { o, api: o.call.assistantConnections, connection: outcome.connection }
}

describe('assistantConnections', () => {
  it('list answers the caller’s live connections and the repositories by name', async () => {
    const h = await harness()
    const { connections, repos } = await h.api.list()
    expect(connections).toEqual([
      {
        id: h.connection.id,
        clientId: 'client-chatgpt',
        name: 'ChatGPT',
        clientName: 'ChatGPT',
        repos: null,
        agentProfileId: null,
        defaults: { machine: null, agent: null, model: null, effort: null },
        createdAt: h.connection.createdAt,
        lastUsedAt: null,
        allTasks: false,
        paused: false,
        // No platform answers for sign-ins here.
        signIn: { state: 'unknown' },
      },
    ])
    expect(repos).toEqual([{ id: expect.any(String), name: 'podium' }])
  })

  it('update stores a known repository and refuses one it does not know', async () => {
    const h = await harness()
    const [repo] = (await h.api.list()).repos
    if (!repo) throw new Error('no repository')
    expect(await h.api.update({ id: h.connection.id, repos: [repo.id] })).toMatchObject({
      repos: [repo.id],
    })
    await expect(
      h.api.update({ id: h.connection.id, repos: [asRepoId('repo_unknown')] }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(
      h.api.update({ id: h.connection.id, repos: null, agentProfile: 'no-such-profile' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    // The refused call changed neither field.
    expect((await h.api.list()).connections[0]).toMatchObject({ repos: [repo.id] })
  })

  it('update widens the reach and pauses, and keeps what it does not name', async () => {
    const h = await harness()
    const { id } = h.connection
    expect(await h.api.update({ id, allTasks: true })).toMatchObject({
      allTasks: true,
      paused: false,
    })
    expect(await h.api.update({ id, paused: true })).toMatchObject({ allTasks: true, paused: true })
    expect((await h.api.list()).connections[0]).toMatchObject({ allTasks: true, paused: true })
  })

  it('update names it, and the registered name stays beside it', async () => {
    const h = await harness()
    const { id } = h.connection
    expect(await h.api.update({ id, name: 'Grok bot' })).toMatchObject({
      name: 'Grok bot',
      clientName: 'ChatGPT',
    })
    expect((await h.api.list()).connections[0]).toMatchObject({ name: 'Grok bot' })
    expect(await h.api.names({ ids: [id] })).toEqual([{ id, name: 'Grok bot' }])
    expect(await h.api.update({ id, name: null })).toMatchObject({ name: 'ChatGPT' })
  })

  it('update remembers what tasks run with, checks it, and forgets it', async () => {
    const h = await harness()
    const { id } = h.connection
    const [machine] = await h.api.choices()
    if (!machine) throw new Error('no machine')
    const remembered = { machine: { id: machine.id, name: machine.name }, agent: null }
    expect(await h.api.update({ id, defaults: { machine: machine.id } })).toMatchObject({
      defaults: remembered,
    })
    await expect(
      h.api.update({ id, defaults: { machine: 'no-such-machine' } }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect((await h.api.list()).connections[0]).toMatchObject({ defaults: remembered })
    expect(await h.api.update({ id, defaults: null })).toMatchObject({
      defaults: { machine: null, agent: null, model: null, effort: null },
    })
  })

  it('names tells what an assistant is called, also after its connection ended', async () => {
    const h = await harness()
    const ids = [h.connection.id, newAssistantConnectionId()]
    const named = [{ id: h.connection.id, name: 'ChatGPT' }]
    expect(await h.api.names({ ids })).toEqual(named)
    await h.api.revoke({ id: h.connection.id })
    expect(await h.api.names({ ids })).toEqual(named)
    expect(await h.api.names({ ids: [] })).toEqual([])
  })

  it('revoke ends it; a second revoke finds nothing', async () => {
    const h = await harness()
    expect(await h.api.revoke({ id: h.connection.id })).toMatchObject({
      id: h.connection.id,
      revokedAt: expect.any(String),
    })
    expect((await h.api.list()).connections).toEqual([])
    await expect(h.api.revoke({ id: h.connection.id })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('neither an agent nor an assistant manages connections', async () => {
    const h = await harness()
    const resolved = await h.o.reg.services.assistantConnections.resolvePrincipal(h.connection.id)
    if (!resolved.ok) throw new Error(resolved.reason)
    for (const name of ['assistantConnections.update', 'assistantConnections.revoke']) {
      const command = plainCommands().lookup(name)
      if (!command) throw new Error(`${name} is not registered`)
      expect(
        coarselyPermitted(command.door, resolved.principal, 'trpc', h.o.store.workspaceId),
      ).toBe(false)
    }
    expect(humanOnly({ kind: 'agent' } as never, {})).toBe(false)
    expect(humanOnly(h.o.principal, {})).toBe(true)
  })
})
