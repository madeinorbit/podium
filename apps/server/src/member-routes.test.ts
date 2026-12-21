import { createIdentityCore, type WorkspaceIdentity } from '@podium/identity'
import { asUserId, firstAdminMemberId, newMemberId } from '@podium/model'
import { hashPassword, verifyPasswordHash } from '@podium/runtime/auth-store'
import { Hono } from 'hono'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createMemberOfRequest, type MemberOfRequest } from './identity/member-of-request'
import { openServerIdentity } from './identity/server-identity'
import { REAUTH_REQUIRED, registerMemberRoutes } from './member-routes'
import type { SessionStore } from './store'
import { memberFacts } from './store/fixtures/test-support'
import type { SupportStaffOf } from './support-access'
import { openTestStore } from './test-support/open-test-store'
import {
  cookieOf,
  httpsFacts,
  openTestIdentity,
  type TestIdentity,
} from './test-support/test-identity'

let store: SessionStore
let identity: TestIdentity
beforeEach(async () => {
  store = await openTestStore(':memory:')
  identity = await openTestIdentity(store)
})
afterEach(async () => {
  await store.close()
})
function app(
  options: {
    admin?: boolean
    workspace?: WorkspaceIdentity
    memberOfRequest?: MemberOfRequest
    supportStaff?: SupportStaffOf
  } = {},
) {
  const hono = new Hono()
  registerMemberRoutes(hono, () => ({
    users: store.users,
    identity: options.workspace ?? identity.workspace,
    memberOfRequest: options.memberOfRequest,
    supportStaff: options.supportStaff,
    resolveUserId: async () => (options.admin ? firstAdminMemberId() : undefined),
    appUrl: () => 'https://workspace.example/',
  }))
  return hono
}
function post(hono: Hono, action: string, body: unknown, origin?: string, cookie?: string) {
  return hono.request(`https://workspace.example/auth/members/${action}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(origin ? { origin } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  })
}

async function hostedAdmin(ageMs: number | null = 11 * 60_000) {
  const now = new Date()
  const core = await createIdentityCore({
    database: store.identityDatabase(),
    secret: 'test-secret-at-least-thirty-two-characters',
    accounts: 'shared',
    loginMethods: { password: true },
    mail: null,
    selfSignUp: false,
    hosts: {
      kind: 'fixed',
      authUrl: 'https://workspace.example',
      appOrigin: 'https://accounts.example',
    },
    sameMachine: null,
    rateLimit: { storage: 'memory' },
    newMemberId,
    now: () => now,
  })
  const workspace = core.workspace('local', { rows: store.users.memberRows, sameDatabase: true })
  try {
    const accountId = (await store.users.get(firstAdminMemberId()))?.accountId
    if (!accountId) throw new Error('Expected an admin account')
    await memberFacts(store).verifyAccountEmail(accountId)
    const bob = await identity.addMember({
      name: 'Bob',
      email: 'bob@example.com',
      password: 'bob-password',
    })
    const issued = await core.deviceSignIns.create(
      accountId,
      { kind: 'browser' },
      'cookie',
      httpsFacts(),
      undefined,
      { authenticatedAt: ageMs === null ? null : new Date(now.getTime() - ageMs) },
    )
    const memberOfRequest = createMemberOfRequest({
      workspaceId: store.workspaceId,
      identity: workspace,
      users: store.users,
      trustedProxyHops: 0,
      hostMachine: null,
    })
    const hono = app({
      admin: true,
      workspace,
      memberOfRequest,
      supportStaff: async () => [{ accountId: 'support-account', label: 'Podium support' }],
    })
    return { core, workspace, bob, accountId, issued, hono }
  } catch (error) {
    workspace.release()
    throw error
  }
}

test('hosted passwordless admin needs a fresh sign-in to change a role', async () => {
  const { workspace, bob, issued, hono } = await hostedAdmin()
  try {
    const before = await workspace.memberships.list()
    const response = await post(
      hono,
      'role',
      { id: bob, role: 'admin' },
      undefined,
      cookieOf(issued),
    )
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({
      error: 'Sign in again to confirm this change',
      code: REAUTH_REQUIRED,
    })
    expect(await workspace.memberships.list()).toEqual(before)
  } finally {
    workspace.release()
  }
})

test.each([
  'remove',
  'disable',
  'enable',
  'recovery',
  'invite',
  'support/grant',
])('hosted passwordless admin needs a fresh sign-in for %s', async (action) => {
  const { workspace, core, bob, issued, hono } = await hostedAdmin()
  try {
    if (action === 'enable')
      await workspace.memberships.disable({
        actor: { memberId: firstAdminMemberId() },
        memberId: bob,
      })
    const before = await workspace.memberships.list()
    const codes = vi.spyOn(core.codes, 'issue')
    const body =
      action === 'invite'
        ? { email: 'carol@example.com', role: 'admin' }
        : action === 'support/grant'
          ? { hours: 4 }
          : { id: bob }
    const response = await post(hono, action, body, undefined, cookieOf(issued))
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: REAUTH_REQUIRED })
    expect(await workspace.memberships.list()).toEqual(before)
    expect(await workspace.memberships.supportGrants()).toEqual([])
    expect(codes).not.toHaveBeenCalled()
  } finally {
    workspace.release()
  }
})

test.each([
  { ageMs: 0, status: 200 },
  { ageMs: 10 * 60_000 - 1, status: 200 },
  { ageMs: 10 * 60_000, status: 403 },
  { ageMs: null, status: 403 },
])('hosted admin authentication age $ageMs yields $status', async ({ ageMs, status }) => {
  const { workspace, bob, issued, hono } = await hostedAdmin(ageMs)
  try {
    const response = await post(
      hono,
      'role',
      { id: bob, role: 'admin' },
      undefined,
      cookieOf(issued),
    )
    expect(response.status).toBe(status)
    const target = (await workspace.memberships.list()).find((m) => m.memberId === bob)
    expect(target?.role).toBe(status === 200 ? 'admin' : 'member')
    if (status === 403) expect(await response.json()).toMatchObject({ code: REAUTH_REQUIRED })
  } finally {
    workspace.release()
  }
})

test('hosted passwordless confirmation fails closed without a resolved sign-in', async () => {
  const { workspace, core, bob, issued, hono } = await hostedAdmin(0)
  try {
    const body = { id: bob, role: 'admin', current: 'arbitrary-password' }
    const noResolver = app({ admin: true, workspace })
    for (const response of [
      await post(noResolver, 'role', body, undefined, cookieOf(issued)),
      await post(hono, 'role', body),
    ]) {
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ code: REAUTH_REQUIRED })
    }
    await core.deviceSignIns.revoke(issued.deviceSignInId)
    expect((await post(hono, 'role', body, undefined, cookieOf(issued))).status).toBe(403)
    expect((await workspace.memberships.list()).find((m) => m.memberId === bob)?.role).toBe(
      'member',
    )
  } finally {
    workspace.release()
  }
})

test('hosted password admins still confirm with their current password', async () => {
  const { workspace, core, accountId, bob, issued, hono } = await hostedAdmin()
  try {
    await core.accounts.setPassword(accountId, 'admin-password')
    for (const current of [undefined, 'wrong-password']) {
      const response = await post(
        hono,
        'role',
        { id: bob, role: 'admin', current },
        undefined,
        cookieOf(issued),
      )
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({
        error: 'Confirm with your current password',
        code: REAUTH_REQUIRED,
      })
    }
    const response = await post(
      hono,
      'role',
      { id: bob, role: 'admin', current: 'admin-password' },
      undefined,
      cookieOf(issued),
    )
    expect(response.status).toBe(200)
  } finally {
    workspace.release()
  }
})

test('ordinary hosted invitations do not need admin re-confirmation', async () => {
  const { workspace, issued, hono } = await hostedAdmin()
  try {
    const response = await post(
      hono,
      'invite',
      { email: 'carol@example.com', role: 'member' },
      undefined,
      cookieOf(issued),
    )
    expect(response.status).toBe(200)
  } finally {
    workspace.release()
  }
})

test.each([
  false,
  true,
])('replacing an invitation revokes the old token in the create request (hosted %s)', async (hosted) => {
  const fixture = hosted ? await hostedAdmin() : undefined
  const hono = fixture?.hono ?? app({ admin: true })
  try {
    const created = await post(hono, 'invite', { email: 'pending@example.com' })
    expect(created.status).toBe(200)
    const { invite: original } = await created.json()
    const listed = await (await hono.request('https://workspace.example/auth/members/list')).json()
    expect(listed.invites).toContainEqual(
      expect.objectContaining({ id: original.id, memberId: original.memberId }),
    )
    const replacement = await post(hono, 'invite', {
      memberId: original.memberId,
      email: original.email,
      role: original.role,
    })
    expect(replacement.status).toBe(200)
    const { invite: fresh } = await replacement.json()
    expect(fresh.memberId).toBe(original.memberId)
    expect(fresh.id).not.toBe(original.id)
    expect((await post(hono, 'inspect', { token: original.token })).status).toBe(400)
    expect((await post(hono, 'inspect', { token: fresh.token })).status).toBe(200)
    const after = await (await hono.request('https://workspace.example/auth/members/list')).json()
    expect(after.invites).toEqual([
      expect.objectContaining({ id: fresh.id, memberId: original.memberId }),
    ])
    expect(after.members).toHaveLength(listed.members.length)
    // This is the redundant request that made the UI report a failed replacement.
    const redundant = await post(hono, 'revoke', { id: original.id })
    expect(redundant.status).toBe(400)
    expect(await redundant.json()).toMatchObject({ code: 'invitation-invalid' })
    expect((await post(hono, 'inspect', { token: fresh.token })).status).toBe(200)
    // The explicit Revoke action still invalidates the current invitation.
    expect((await post(hono, 'revoke', { id: fresh.id })).status).toBe(200)
    expect((await post(hono, 'inspect', { token: fresh.token })).status).toBe(400)
  } finally {
    fixture?.workspace.release()
  }
})

test('admin creates a copyable link; unauthenticated invitee completes and cannot reuse it', async () => {
  const hono = app({ admin: true })
  const created = await post(hono, 'invite', { email: 'anna@example.com' })
  expect(created.status).toBe(200)
  const { invite, url } = await created.json()
  expect(url).toBe(`https://workspace.example/#invite=${invite.token}`)
  const body = {
    token: invite.token,
    email: 'anna@example.com',
    displayName: 'Anna',
    password: 'password123',
  }
  expect((await post(app(), 'inspect', { token: body.token })).status).toBe(200)
  const completed = await post(app(), 'complete', body)
  expect(completed.status).toBe(200)
  const { userId } = await completed.json()
  expect(await store.users.byEmail(body.email)).toMatchObject({ id: userId })
  expect((await post(app(), 'complete', body)).status).toBe(400)
  expect((await post(hono, 'remove', { id: userId })).status).toBe(200)
  expect(await store.users.get(asUserId(userId))).toBeUndefined()
})

test('management requires admin and refuses cross-origin mutations', async () => {
  expect((await app().request('https://workspace.example/auth/members/list')).status).toBe(403)
  for (const action of ['invite', 'revoke', 'remove', 'role', 'disable', 'enable', 'recovery'])
    expect((await post(app(), action, {})).status).toBe(403)
  expect((await post(app({ admin: true }), 'invite', {}, 'https://evil.example')).status).toBe(403)
})

test('member list reports whether the acting admin account has a password', async () => {
  const hono = app({ admin: true })
  const read = async () =>
    (await hono.request('https://workspace.example/auth/members/list')).json()
  expect(await read()).toMatchObject({ hasOwnCredential: false })
  await identity.addMember({ name: 'Anna', email: 'anna@example.com', password: 'anna-password' })
  expect(await read()).toMatchObject({ hasOwnCredential: false })
  await identity.credentials.setPassword(firstAdminMemberId(), 'admin-password')
  expect(await read()).toMatchObject({ hasOwnCredential: true })
})

test('public completion refuses forged account ids and tokenless trusted claims', async () => {
  const invite = await (await post(app({ admin: true }), 'invite', {})).json()
  const before = await store.users.get(firstAdminMemberId())
  for (const body of [
    { token: invite.invite.token, accountId: 'acct_attacker' },
    { preAuthorizedMemberId: firstAdminMemberId(), accountId: 'acct_attacker' },
  ])
    expect((await post(app(), 'complete', body)).status).toBe(400)
  expect((await store.users.get(firstAdminMemberId()))?.accountId).toBe(before?.accountId)
})

test.each([
  false,
  true,
])('configured invitation destinations survive unavailable mail (mail configured: %s)', async (withMail) => {
  let fails = true
  const send = vi.fn(async () => {
    if (fails) throw new Error('offline')
  })
  const core = await createIdentityCore({
    database: store.identityDatabase(),
    secret: 'test-secret-at-least-thirty-two-characters',
    accounts: 'shared',
    loginMethods: { password: true },
    mail: withMail ? { send } : null,
    selfSignUp: false,
    hosts: {
      kind: 'fixed',
      authUrl: 'https://workspace.example',
      appOrigin: 'https://accounts.example',
    },
    sameMachine: null,
    rateLimit: { storage: 'memory' },
    newMemberId,
    passwordHashing: {
      hash: hashPassword,
      verify: ({ password, hash }) => verifyPasswordHash(password, hash),
    },
    invitationUrl: (token, workspaceId) =>
      `https://accounts.example/workspace-invitation?workspace=${encodeURIComponent(workspaceId)}#${token}`,
  })
  const workspace = core.workspace('local', { rows: store.users.memberRows, sameDatabase: true })
  // With shared accounts only an admin whose address is verified may invite.
  // Local setup made this admin without a verified address; a shared-account
  // edition would have verified it.
  const adminAccount = (await store.users.get(firstAdminMemberId()))?.accountId
  if (!adminAccount) throw new Error('Expected a local admin')
  await memberFacts(store).verifyAccountEmail(adminAccount)
  const hono = app({ admin: true, workspace })
  const before = await workspace.memberships.list()
  const unnamed = await post(hono, 'invite', {})
  expect(unnamed.status).toBe(400)
  expect(await unnamed.json()).toEqual({
    error: 'Enter the email address of the account you want to invite.',
  })
  expect(await workspace.memberships.list()).toEqual(before)
  const result = await (await post(hono, 'invite', { email: 'anna@example.com' })).json()
  const link = new URL(result.url)
  expect(link.origin).toBe('https://accounts.example')
  expect(link.pathname).toBe('/workspace-invitation')
  expect(link.searchParams.get('workspace')).toBe(workspace.workspaceId)
  expect(link.hash).toBe(`#${result.invite.token}`)
  expect(link.search).not.toContain(result.invite.token)
  if (withMail)
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'anna@example.com',
        text: expect.stringContaining(result.url),
      }),
    )
  else expect(send).not.toHaveBeenCalled()
  expect(result.mailSent).toBe(false)
  expect((await post(hono, 'revoke', { id: result.invite.id })).status).toBe(200)
  expect((await post(hono, 'inspect', { token: result.invite.token })).status).toBe(400)
  fails = false
  const delivered = await (await post(hono, 'invite', { email: 'bob@example.com' })).json()
  expect(delivered.mailSent).toBe(withMail)
  if (withMail)
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        to: 'bob@example.com',
        text: expect.stringContaining(delivered.url),
      }),
    )
  const local = await (
    await post(app({ admin: true }), 'invite', { email: 'local@example.com' })
  ).json()
  expect(local.mailSent).toBe(false)
  expect(local.url).toBe(`https://workspace.example/#invite=${local.invite.token}`)
  workspace.release()
})

test('without a configured URL, desktop requests get an HTTP invite link', async () => {
  const hono = new Hono()
  registerMemberRoutes(hono, () => ({
    users: store.users,
    identity: identity.workspace,
    resolveUserId: async () => firstAdminMemberId(),
    appUrl: () => undefined,
  }))
  const response = await post(hono, 'invite', {}, 'tauri://localhost')
  expect(response.status).toBe(200)
  expect((await response.json()).url).toMatch(/^https:\/\/workspace.example\/#invite=/)
})

test('members read active names and roles; only the admin list carries emails', async () => {
  const bob = await identity.addMember({
    name: 'Bob',
    email: 'bob@example.com',
    password: 'bob-password',
  })
  const carol = await identity.addMember({ name: 'Carol', email: 'carol@example.com' })
  await identity.workspace.memberships.disable({
    actor: { memberId: firstAdminMemberId() },
    memberId: carol,
  })
  const read = async (actor: string | undefined, action = 'directory') => {
    const hono = new Hono()
    registerMemberRoutes(hono, () => ({
      users: store.users,
      identity: identity.workspace,
      resolveUserId: async () => (actor ? asUserId(actor) : undefined),
      appUrl: () => undefined,
    }))
    return hono.request(`https://workspace.example/auth/members/${action}`)
  }
  const asBob = await (await read(bob)).json()
  expect(asBob.currentMemberId).toBe(bob)
  expect(asBob.members).toContainEqual({ id: bob, displayName: 'Bob', role: 'member' })
  expect(asBob.members.some((m: { id: string }) => m.id === carol)).toBe(false)
  expect((await (await read(firstAdminMemberId())).json()).members).toEqual(asBob.members)
  expect(Object.keys(asBob).sort()).toEqual(['currentMemberId', 'members'])
  expect((await read(bob, 'list')).status).toBe(403)
  expect((await (await read(firstAdminMemberId(), 'list')).json()).members).toContainEqual(
    expect.objectContaining({ id: bob, email: 'bob@example.com' }),
  )
  expect((await read(undefined)).status).toBe(401)
  expect((await read(carol)).status).toBe(401)
})

test('the directory leaves out a moved member whose invitation is not yet accepted (POD-9147)', async () => {
  // A server move brings every member row along; each person other than the importer is a
  // pending invitation bound to their member id until they accept. Their row is not disabled,
  // but they are not an active member yet: the directory and the admin list must agree, or a
  // client's member count flips between them (the personal Work list turns on and off).
  const moved = 'mem_moved'
  await memberFacts(store).create({
    id: moved,
    displayName: 'Moved',
    role: 'member',
    createdAt: '2026-01-01T00:00:00.000Z',
    disabledAt: null,
  })
  await identity.workspace.memberships.invite({
    actor: { memberId: firstAdminMemberId() },
    role: 'member',
    memberId: moved,
    email: 'moved@example.com',
  })
  const read = async (action: string) => {
    const hono = new Hono()
    registerMemberRoutes(hono, () => ({
      users: store.users,
      identity: identity.workspace,
      resolveUserId: async () => firstAdminMemberId(),
      appUrl: () => undefined,
    }))
    return await (await hono.request(`https://workspace.example/auth/members/${action}`)).json()
  }
  const list = await read('list')
  expect(list.members).toContainEqual(expect.objectContaining({ id: moved, status: 'invited' }))
  const active = list.members
    .filter((m: { status: string }) => m.status === 'active')
    .map((m: { id: string }) => m.id)
  const directory = (await read('directory')).members.map((m: { id: string }) => m.id)
  expect(directory).not.toContain(moved)
  expect([...directory].sort()).toEqual([...active].sort())
})

test('capabilities offer admin links for local password reset', () => {
  expect(identity.workspace.core.capabilities()).toMatchObject({
    selfSignUp: false,
    passwordReset: 'admin-link',
    invitationDelivery: 'link',
  })
})

test.each([
  false,
  true,
])('shared accounts without mail refuse admin recovery (admin has password: %s)', async (hasAdminPassword) => {
  const bob = await identity.addMember({
    name: 'Bob',
    email: 'bob@example.com',
    password: 'bob-password',
  })
  if (hasAdminPassword)
    await identity.credentials.setPassword(firstAdminMemberId(), 'admin-password')
  const core = await createIdentityCore({
    database: store.identityDatabase(),
    secret: 'test-secret-at-least-thirty-two-characters',
    accounts: 'shared',
    loginMethods: { password: true },
    mail: null,
    selfSignUp: false,
    hosts: { kind: 'self-hosted' },
    sameMachine: null,
    rateLimit: { storage: 'memory' },
    newMemberId,
    passwordHashing: {
      hash: hashPassword,
      verify: ({ password, hash }) => verifyPasswordHash(password, hash),
    },
  })
  const workspace = core.workspace('local', { rows: store.users.memberRows, sameDatabase: true })
  try {
    const issue = vi.spyOn(core.codes, 'issue')
    const hono = app({ admin: true, workspace })
    const response = await post(hono, 'recovery', {
      id: bob,
      ...(hasAdminPassword ? { current: 'admin-password' } : {}),
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'not-allowed' })
    expect(issue).not.toHaveBeenCalled()
    expect(await identity.credentials.verifyPassword(bob, 'bob-password')).toBe(true)
  } finally {
    workspace.release()
  }
})

test('an invite cannot reset an active member with a password; that takes a recovery code', async () => {
  const bob = await identity.addMember({
    name: 'Bob',
    email: 'bob@example.com',
    password: 'bob-password',
  })
  const hono = app({ admin: true })
  expect((await post(hono, 'invite', { memberId: bob })).status).toBe(403)
  expect((await post(hono, 'recovery', { id: bob })).status).toBe(200)
})

test('an invitation past the plan member limit answers 403 plan_limit_reached with the upgrade link', async () => {
  const limited = await openTestStore(':memory:')
  try {
    let seats: number | null = null
    const { workspace } = await openServerIdentity(limited, { memberLimit: async () => seats })
    seats = (await workspace.memberships.list()).filter(
      (m) => m.status === 'active' || m.status === 'invited',
    ).length
    const hono = new Hono()
    registerMemberRoutes(hono, () => ({
      users: limited.users,
      identity: workspace,
      resolveUserId: async () => firstAdminMemberId(),
      appUrl: () => 'https://workspace.example/',
      workspaceLimits: async () => ({
        members: seats ?? 0,
        upgradeUrl: 'https://plans.example/up',
      }),
    }))
    const refused = await post(hono, 'invite', { email: 'over@example.com' })
    expect(refused.status).toBe(403)
    expect(await refused.json()).toEqual({
      error: `This workspace's plan allows ${seats} ${seats === 1 ? 'member' : 'members'}.`,
      code: 'plan_limit_reached',
      limit: 'members',
      allowed: seats,
      current: seats,
      upgradeUrl: 'https://plans.example/up',
    })
    workspace.release()
  } finally {
    await limited.close()
  }
})

test('an invitation whose plan limits cannot be read answers 503 limits_unavailable', async () => {
  const limited = await openTestStore(':memory:')
  try {
    const { workspace } = await openServerIdentity(limited, {
      memberLimit: async () => {
        throw new Error('the plan catalog is down')
      },
    })
    const hono = new Hono()
    registerMemberRoutes(hono, () => ({
      users: limited.users,
      identity: workspace,
      resolveUserId: async () => firstAdminMemberId(),
      appUrl: () => 'https://workspace.example/',
    }))
    const refused = await post(hono, 'invite', { email: 'later@example.com' })
    expect(refused.status).toBe(503)
    expect(await refused.json()).toMatchObject({ code: 'limits_unavailable' })
    workspace.release()
  } finally {
    await limited.close()
  }
})
