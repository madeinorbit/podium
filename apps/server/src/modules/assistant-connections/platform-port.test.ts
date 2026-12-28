/**
 * WHAT THE PLATFORM'S SIGN-IN SERVER AND THE ENDPOINT ASK (POD-9275): two workspaces over one
 * database with the same member id, the same client and different accounts, reached through the
 * port as the hosted plugin reaches them.
 */
import { applyMembership } from '@podium/identity'
import {
  asMachineId,
  asUserId,
  asWorkspaceId,
  newAssistantConnectionId,
  type WorkspaceId,
} from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { composeWorkspaceLedger } from '../../ledger-composition'
import type { SessionStore } from '../../store'
import { MembershipUnavailable, memberRowsAsMemberships } from '../../store/users'
import { runJobNow } from '../../test-support/jobs'
import { openWorkspaceStores } from '../../test-support/workspace-stores'
import type { DataComposition } from '../../workspace-composition'
import { HostRefusal, type HostRefusalCode } from '../../workspace-host'
import { createJobKinds } from '../jobs/kinds'
import { bindAssistantConnectionEnded, defineConnectionEndedJob } from './ended-job'
import { ASSISTANT_CONNECTION_ENDED } from './ended-refs'
import { pluginAssistantConnections, principalOfToken } from './platform-port'
import { AssistantConnectionService } from './service'

const A = asWorkspaceId('ws_assistants_a')
const B = asWorkspaceId('ws_assistants_b')
/** The same person's id in both workspaces, under a different account in each. */
const MEMBER = asUserId('mem_robin')
const CLIENT = { clientId: 'https://assistant.example/client.json', clientName: 'ChatGPT' }

const opened: SessionStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
})

const setMembership = async (
  store: SessionStore,
  account: string | null,
  version: number,
  status: 'active' | 'disabled',
) =>
  await store.transact(
    async () =>
      await applyMembership(store.users.memberRows, {
        memberId: MEMBER,
        version,
        authorizationVersion: 0,
        status,
        role: 'admin',
        accountId: account,
        profile: { name: 'Robin', email: null, image: null },
        actor: { system: 'upgrade' },
      }),
  )

/** The workspace's rows, before either store captures changes. */
async function seed(store: SessionStore, account: string | null): Promise<void> {
  await setMembership(store, account, 1, 'active')
  const machineId = asMachineId('machine-assistants')
  await store.machines.upsertMachine({
    id: machineId,
    name: 'Machine',
    hostname: 'machine.invalid',
    tokenHash: 'hash-machine',
    ownerUserId: MEMBER,
  })
  await store.repos.addRepo('/r', machineId)
}

/** One workspace as a process holds it, with the memberships its identity would answer. */
async function workspace(store: SessionStore, account: string) {
  await store.attachChangeLog()
  const memberships = new Map<string, string>([[MEMBER, account]])
  const source = { unavailable: false }
  store.users.setMemberships({
    ...memberRowsAsMemberships(store.users),
    accountOfActiveMember: async (id) => {
      if (source.unavailable) throw new Error('the platform database is busy')
      return memberships.get(id)
    },
    activeMemberOfAccount: async (accountId) => {
      if (source.unavailable) throw new Error('the platform database is busy')
      return [...memberships].find(([, account]) => account === accountId)?.[0]
    },
  })
  const catchUp = vi.fn(async () => ({ applied: 0 }))
  // The members' and machines' rows are synced: their writes need the change log.
  composeWorkspaceLedger(store, { now: Date.now })
  const services = {
    assistantConnections: new AssistantConnectionService({
      store,
      now: Date.now,
    }),
  }
  const data = {
    store,
    services,
    identity: {
      workspace: { catchUp },
    },
  } as unknown as DataComposition
  return {
    data,
    member: MEMBER,
    memberships,
    source,
    catchUp,
    services,
    setMembership: async (version: number, status: 'active' | 'disabled') =>
      await setMembership(store, account, version, status),
  }
}

async function harness(rowAccountA: string | null = 'acct_a') {
  const [storeA, storeB] = await openWorkspaceStores([A, B], { path: ':memory:' })
  opened.push(storeA)
  await seed(storeA, rowAccountA)
  await seed(storeB, 'acct_b')
  const a = await workspace(storeA, 'acct_a')
  const b = await workspace(storeB, 'acct_b')
  const refusals = new Map<WorkspaceId, HostRefusalCode>()
  const holds = { open: 0 }
  const port = pluginAssistantConnections({
    acquire: async (id) => {
      const code = refusals.get(id)
      if (code) throw new HostRefusal(code, id)
      const found = [a, b].find((each) => each.data.store.workspaceId === id)
      if (!found) throw new HostRefusal('workspace_not_served', id)
      holds.open += 1
      return {
        workspace: found.data,
        release: () => {
          holds.open -= 1
        },
      }
    },
  })
  const connect = async (workspaceId: WorkspaceId, accountId: string) => {
    const outcome = await port.connect({ workspaceId, accountId, ...CLIENT })
    if (!outcome.ok) throw new Error(`refused: ${outcome.reason}`)
    return outcome.connectionId
  }
  const live = async (workspaceId: WorkspaceId, connectionId: string, accountId: string) =>
    await port.isLive({ workspaceId, connectionId, accountId, clientId: CLIENT.clientId })
  return { a, b, port, connect, live, refusals, holds }
}

describe('the platform port', () => {
  it('keeps two workspaces apart, for one person and one client', async () => {
    const h = await harness()
    const inA = await h.connect(A, 'acct_a')
    const inB = await h.connect(B, 'acct_b')
    expect(inB).not.toBe(inA)
    expect(await h.connect(A, 'acct_a')).toBe(inA)
    expect(await h.live(A, inA, 'acct_a')).toBe(true)
    expect(await h.live(B, inB, 'acct_b')).toBe(true)
    // One workspace's connection is nothing in the other, whoever asks.
    for (const account of ['acct_a', 'acct_b']) {
      expect(await h.live(B, inA, account)).toBe(false)
      expect(await h.live(A, inB, account)).toBe(false)
    }
    await h.a.services.assistantConnections.revoke(h.a.member, inA)
    expect(await h.live(A, inA, 'acct_a')).toBe(false)
    expect(await h.live(B, inB, 'acct_b')).toBe(true)
    expect(h.holds.open).toBe(0)
  })

  it('reaches all of the person’s tasks only when the consent page said so', async () => {
    const h = await harness()
    const reachOf = async (allTasks?: boolean) => {
      const clientId = `client-${allTasks}`
      const claims = { workspaceId: A, accountId: 'acct_a', clientId, clientName: 'C' }
      const made = await h.port.connect({
        ...claims,
        ...(allTasks === undefined ? {} : { allTasks }),
      })
      if (!made.ok) throw new Error(made.reason)
      return (await h.a.services.assistantConnections.get(made.connectionId))?.allTasks
    }
    expect([await reachOf(), await reachOf(false), await reachOf(true)]).toEqual([
      false,
      false,
      true,
    ])
  })

  it('carries the name the person gave it on the consent page', async () => {
    const h = await harness()
    const client = {
      workspaceId: A,
      accountId: 'acct_a',
      clientId: 'client-n',
      clientName: 'Cursor',
    }
    const made = await h.port.connect({ ...client, name: 'Grok bot' })
    if (!made.ok) throw new Error(made.reason)
    expect(await h.port.connect(client)).toEqual(made)
    expect(await h.a.services.assistantConnections.get(made.connectionId)).toMatchObject({
      clientName: 'Cursor',
      nickname: 'Grok bot',
    })
  })

  it('current: a live connection’s name and reach, before anyone allows anything', async () => {
    const h = await harness()
    const claims = { workspaceId: A, accountId: 'acct_a', clientId: 'client-c' }
    const now = async (over: object = {}) => await h.port.current({ ...claims, ...over })
    expect(await now()).toBeUndefined()
    expect(await h.a.services.assistantConnections.list(h.a.member)).toEqual([])
    const allow = { ...claims, clientName: 'Cursor' }
    const made = await h.port.connect(allow)
    if (!made.ok) throw new Error(made.reason)
    expect(await now()).toEqual({ name: 'Cursor', allTasks: false })
    // What the person allows is what holds from then on; nothing said keeps it.
    expect(await h.port.connect({ ...allow, name: 'Grok bot', allTasks: true })).toEqual(made)
    expect(await h.port.connect(allow)).toEqual(made)
    expect(await now()).toEqual({ name: 'Grok bot', allTasks: true })
    await h.port.connect({ ...allow, allTasks: false })
    expect(await now()).toEqual({ name: 'Grok bot', allTasks: false })

    expect(await now({ accountId: 'acct_nobody' })).toBeUndefined()
    h.a.source.unavailable = true
    await expect(now()).rejects.toThrow()
    h.a.source.unavailable = false
    h.refusals.set(A, 'workspace_suspended')
    await expect(now()).rejects.toMatchObject({ code: 'workspace_suspended' })
    h.refusals.set(A, 'workspace_deleted')
    expect(await now()).toBeUndefined()
    h.refusals.delete(A)
    await h.a.services.assistantConnections.revoke(h.a.member, made.connectionId)
    expect(await now()).toBeUndefined()
    expect(h.holds.open).toBe(0)
  })

  it('takes the account, never the member id, and makes nobody a member', async () => {
    const h = await harness()
    const before = (await h.a.data.store.users.listIncludingDisabled()).length
    for (const accountId of [h.a.member, 'acct_b', 'acct_stranger']) {
      expect(await h.port.connect({ workspaceId: A, accountId, ...CLIENT })).toMatchObject({
        ok: false,
        reason: 'not-a-member',
      })
    }
    expect((await h.a.data.store.users.listIncludingDisabled()).length).toBe(before)
    expect(await h.a.services.assistantConnections.list(h.a.member)).toEqual([])
  })

  it('applies a membership of a moment ago before it refuses', async () => {
    const h = await harness()
    await h.a.setMembership(2, 'disabled')
    h.a.catchUp.mockImplementationOnce(async () => {
      await h.a.setMembership(3, 'active')
      return { applied: 1 }
    })
    expect(await h.port.connect({ workspaceId: A, accountId: 'acct_a', ...CLIENT })).toMatchObject({
      ok: true,
    })
  })

  it('serves a member of a moved workspace, whose member row names no account', async () => {
    const h = await harness(null)
    expect((await h.a.data.store.users.get(MEMBER))?.accountId).toBeNull()
    const id = await h.connect(A, 'acct_a')
    expect(await h.live(A, id, 'acct_a')).toBe(true)
    const claims = { connectionId: id, accountId: 'acct_a', clientId: CLIENT.clientId }
    expect(await principalOfToken(h.a.data, claims)).toMatchObject({
      ok: true,
      principal: { onBehalfOf: MEMBER },
    })
    // Only the member's own account.
    expect(
      await h.port.connect({ workspaceId: A, accountId: 'acct_stranger', ...CLIENT }),
    ).toMatchObject({ ok: false, reason: 'not-a-member' })
    expect(await h.live(A, id, 'acct_stranger')).toBe(false)
    expect(
      await principalOfToken(h.a.data, { ...claims, accountId: 'acct_stranger' }),
    ).toMatchObject({ ok: false })
    h.a.source.unavailable = true
    await expect(
      h.port.connect({ workspaceId: A, accountId: 'acct_a', ...CLIENT }),
    ).rejects.toBeInstanceOf(MembershipUnavailable)
  })

  it('refuses a support grant', async () => {
    const h = await harness()
    await h.a.data.store.transact(
      async () =>
        await applyMembership(h.a.data.store.users.memberRows, {
          memberId: 'mem_support',
          version: 2,
          authorizationVersion: 0,
          status: 'active',
          role: 'support',
          accountId: 'acct_support',
          profile: { name: 'Support', email: null, image: null },
          actor: { system: 'operator' },
        }),
    )
    h.a.memberships.set('mem_support', 'acct_support')
    expect(
      await h.port.connect({ workspaceId: A, accountId: 'acct_support', ...CLIENT }),
    ).toMatchObject({ ok: false, reason: 'not-a-member' })
  })

  it('a membership that ended stops it before the member row follows', async () => {
    const h = await harness()
    const id = await h.connect(A, 'acct_a')
    h.a.memberships.delete(h.a.member)
    expect(await h.live(A, id, 'acct_a')).toBe(false)
    expect(
      await principalOfToken(h.a.data, {
        connectionId: id,
        accountId: 'acct_a',
        clientId: CLIENT.clientId,
      }),
    ).toMatchObject({ ok: false })
  })

  it('memberships that cannot be read are no answer: it throws, and no token is refused', async () => {
    const h = await harness()
    const id = await h.connect(A, 'acct_a')
    const claims = { connectionId: id, accountId: 'acct_a', clientId: CLIENT.clientId }
    h.a.source.unavailable = true
    await expect(h.live(A, id, 'acct_a')).rejects.toBeInstanceOf(MembershipUnavailable)
    await expect(principalOfToken(h.a.data, claims)).rejects.toBeInstanceOf(MembershipUnavailable)
    h.a.source.unavailable = false
    expect(await h.live(A, id, 'acct_a')).toBe(true)
    expect(await principalOfToken(h.a.data, claims)).toMatchObject({ ok: true })
  })

  it('answers no for a deleted workspace, and throws for one it cannot load now', async () => {
    const h = await harness()
    const id = await h.connect(A, 'acct_a')
    const unavailable = { ok: false, reason: 'workspace-unavailable' }
    const ask = () => h.port.connect({ workspaceId: A, accountId: 'acct_a', ...CLIENT })
    expect(await h.live(asWorkspaceId('ws_never'), id, 'acct_a')).toBe(false)
    h.refusals.set(A, 'workspace_deleted')
    expect(await h.live(A, id, 'acct_a')).toBe(false)
    expect(await ask()).toMatchObject(unavailable)
    // A suspension is lifted again: the tokens must survive it.
    h.refusals.set(A, 'workspace_suspended')
    await expect(h.live(A, id, 'acct_a')).rejects.toBeInstanceOf(HostRefusal)
    expect(await ask()).toMatchObject(unavailable)
    h.refusals.set(A, 'workspace_loading')
    await expect(h.live(A, id, 'acct_a')).rejects.toBeInstanceOf(HostRefusal)
    await expect(ask()).rejects.toBeInstanceOf(HostRefusal)
  })
})

describe('a verified token', () => {
  it('runs as its connection, only with its own account and client', async () => {
    const h = await harness()
    const connectionId = await h.connect(A, 'acct_a')
    const claims = { connectionId, accountId: 'acct_a', clientId: CLIENT.clientId }
    expect(await principalOfToken(h.a.data, claims)).toMatchObject({
      ok: true,
      principal: { kind: 'connection', connectionId, workspaceId: A, onBehalfOf: h.a.member },
    })
    for (const wrong of [
      { ...claims, accountId: 'acct_b' },
      { ...claims, clientId: 'another-client' },
      { ...claims, connectionId: newAssistantConnectionId() },
      { ...claims, connectionId: 'not-an-id' },
    ]) {
      expect(await principalOfToken(h.a.data, wrong)).toMatchObject({
        ok: false,
        reason: 'revoked',
      })
    }
    expect(await principalOfToken(h.b.data, claims)).toMatchObject({ ok: false })
  })
})

describe('the end of a connection reaches the platform', () => {
  it('calls the plugin with the workspace and the id, again after a failure', async () => {
    const h = await harness()
    const id = await h.connect(A, 'acct_a')
    const { store } = h.a.data
    const kinds = createJobKinds()
    defineConnectionEndedJob(kinds)
    const target = { kind: ASSISTANT_CONNECTION_ENDED.kind, workspace: A, key: id }
    const told = vi.fn(async (_ended: unknown): Promise<void> => undefined)
    bindAssistantConnectionEnded(store.database, {
      plugins: [{ name: 'silent' }, { name: 'platform', onAssistantConnectionEnded: told }],
    })

    await h.a.services.assistantConnections.revoke(h.a.member, id)
    expect(await store.database.jobs.ofKind(B, ASSISTANT_CONNECTION_ENDED.kind)).toEqual([])
    told.mockRejectedValueOnce(new Error('the platform is away'))
    await runJobNow(store.database, kinds, target)
    expect(await store.database.jobs.get(A, target.kind, id)).toBeDefined()
    await runJobNow(store.database, kinds, target)
    expect(told).toHaveBeenCalledTimes(2)
    expect(told).toHaveBeenLastCalledWith({ workspaceId: A, connectionId: id })
    expect(await store.database.jobs.get(A, target.kind, id)).toBeUndefined()
  })
})
