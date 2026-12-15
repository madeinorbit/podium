/**
 * PODIUM SUPPORT ACCESS (POD-8549): a staff account in a customer's workspace only through a
 * grant, as a reader, on the audit trail, until the grant expires or an admin ends it.
 *
 * The census: every tRPC procedure, `sync.submit` command, machine command kind and member entry
 * point of the edge has an explicit support rule, and a procedure without one is refused. Then a
 * workspace on the test store's engine (SQLite, and Postgres in the `server-store-pg` lane) with
 * Ada its admin and Sam a staff account: what a grant lets Sam do and what it refuses, one test
 * per refusal, its expiry, its end, the trail, the People routes, and the operator's break-glass
 * route, which does not exist without its setting.
 */
import type { IssuedSignIn } from '@podium/identity'
import { firstAdminMemberId, type UserId } from '@podium/model'
import { MACHINE_COMMAND_KINDS } from '@podium/protocol/daemon'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { registerAdminRoutes, type SecurityEvent } from './admin-routes'
import { SYNC_REGISTRATIONS } from './api-surface'
import { type DataEventMap, DataEvents } from './data-events'
import type { ClientPrincipal } from './gateway/client-principal'
import type { MemberResolution } from './identity/member-of-request'
import { SessionRegistry } from './live/relay'
import { registerMemberRoutes } from './member-routes'
import {
  controlSubjectFromClient,
  controlSubjectFromCommand,
  mayDrive,
  mayWatch,
} from './modules/sessions/session-control-policy'
import { registerOperatorRoutes } from './operator-routes'
import { appRouter } from './router'
import type { SessionStore } from './store'
import {
  SUPPORT_COMMAND_RULES,
  SUPPORT_EDGE_RULES,
  SUPPORT_MACHINE_COMMAND_RULES,
  SUPPORT_PROCEDURE_RULES,
  supportAccessOf,
  supportEdgeAdmits,
  supportMayCall,
  supportMayRunMachineCommand,
  supportMaySubmit,
  supportStaffOf,
} from './support-access'
import { operatorSupportGrants } from './support-break-glass'
import { openTestStore } from './test-support/open-test-store'
import { requestPartsOf } from './test-support/request-parts'
import { cookieOf, openTestIdentity, type TestIdentity } from './test-support/test-identity'
import { WORKSPACE_ENTRY_POINTS } from './workspace-edge'

const HOUR = 3_600_000
const SAM = { name: 'Sam', email: 'sam@podium.example', password: 'sam lantern meadow copper' }

// ---------------------------------------------------------------------------------------------
// The census
// ---------------------------------------------------------------------------------------------

describe('every procedure, command and entry point has an explicit support rule', () => {
  const procedures = Object.entries(
    appRouter._def.procedures as unknown as Record<string, { _def: { type: string } }>,
  )

  it('every tRPC procedure has a rule, and no rule names a procedure that does not exist', () => {
    const missing = procedures.filter(([path]) => !SUPPORT_PROCEDURE_RULES.has(path))
    expect(missing.map(([path]) => path)).toEqual([])
    const served = new Set(procedures.map(([path]) => path))
    expect([...SUPPORT_PROCEDURE_RULES.keys()].filter((path) => !served.has(path))).toEqual([])
    // The census is the router's: a router that served nothing would pass it.
    expect(procedures.length).toBeGreaterThan(200)
  })

  it('no mutation is readable, sync.submit included', () => {
    const readableWrites = procedures.filter(
      ([path, procedure]) =>
        procedure._def.type === 'mutation' &&
        (SUPPORT_PROCEDURE_RULES.get(path) === 'read' || supportMayCall(path, 'mutation')),
    )
    expect(readableWrites.map(([path]) => path)).toEqual([])
    expect(supportMayCall('sync.submit', 'mutation')).toBe(false)
  })

  it('a procedure without a rule is refused (default deny)', () => {
    expect(supportMayCall('planted.newQuery', 'query')).toBe(false)
    expect(supportMayCall('issues.list', 'query')).toBe(true)
  })

  it('the queries that read a credential or a secret are refused', () => {
    for (const path of [
      'credentials.list',
      'credentials.signInStatus',
      'credentials.chatgptSignInStatus',
      'credentials.serverAiStatus',
      'settings.secretPresence',
      'vault.status',
    ]) {
      expect([path, SUPPORT_PROCEDURE_RULES.get(path)]).toEqual([path, 'deny'])
    }
  })

  it('every sync.submit command has a rule, and every one refuses', () => {
    expect(SYNC_REGISTRATIONS.filter((name) => !SUPPORT_COMMAND_RULES.has(name))).toEqual([])
    const registered = new Set(SYNC_REGISTRATIONS)
    expect([...SUPPORT_COMMAND_RULES.keys()].filter((name) => !registered.has(name))).toEqual([])
    expect(SYNC_REGISTRATIONS.filter((name) => supportMaySubmit(name))).toEqual([])
    expect(supportMaySubmit('planted.command')).toBe(false)
    expect(SYNC_REGISTRATIONS.length).toBeGreaterThan(100)
  })

  it('every machine command kind has a rule, and every one refuses', () => {
    expect(Object.keys(SUPPORT_MACHINE_COMMAND_RULES).sort()).toEqual(
      [...MACHINE_COMMAND_KINDS].sort(),
    )
    expect(MACHINE_COMMAND_KINDS.filter((kind) => supportMayRunMachineCommand(kind))).toEqual([])
    expect(supportMayRunMachineCommand('planted.kind')).toBe(false)
  })

  it('every member entry point of the edge has a rule, and an unlisted path is refused', () => {
    const bound = WORKSPACE_ENTRY_POINTS.filter(
      (entry) => entry.binding === 'member' || entry.binding === 'signed-in',
    )
    expect(bound.filter((entry) => !SUPPORT_EDGE_RULES.has(entry.path)).map((e) => e.path)).toEqual(
      [],
    )
    expect(supportEdgeAdmits('/plugin/route', 'GET', false, '/plugin/route')).toBe(false)
    // Reads: GET, and the one POST that is a read.
    expect(supportEdgeAdmits('/sync/', 'GET', false, '/sync/bootstrap')).toBe(true)
    expect(supportEdgeAdmits('/sync/', 'POST', false, '/sync/collections')).toBe(true)
    expect(supportEdgeAdmits('/sync/', 'POST', false, '/sync/other')).toBe(false)
    expect(supportEdgeAdmits('/files/', 'POST', false, '/files/upload')).toBe(false)
    // The admin area and pairing a phone are refused; the sockets only as sockets.
    expect(supportEdgeAdmits('/auth/admin/', 'GET', false, '/auth/admin/audit')).toBe(false)
    expect(
      supportEdgeAdmits('/auth/mobile-pair/start', 'POST', false, '/auth/mobile-pair/start'),
    ).toBe(false)
    expect(supportEdgeAdmits('/desktop-stream/', 'GET', true, '/desktop-stream/x')).toBe(false)
    expect(supportEdgeAdmits('/client', 'GET', true, '/client')).toBe(true)
    expect(supportEdgeAdmits('/trpc/', 'POST', false, '/trpc/issues.list')).toBe(true)
  })
})

// ---------------------------------------------------------------------------------------------
// A workspace with a grant
// ---------------------------------------------------------------------------------------------

let store: SessionStore
let registry: SessionRegistry
let identity: TestIdentity
let ahead = 0
let staffAccountId: string
const admin = (): UserId => firstAdminMemberId()

beforeEach(async () => {
  ahead = 0
  store = await openTestStore(':memory:')
  registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  identity = await openTestIdentity(store, { now: () => new Date(Date.now() + ahead) })
  const staff = await identity.workspace.core.accounts.create(SAM)
  staffAccountId = staff.id
})
afterEach(async () => {
  await registry.dispose()
})

/** Ada lets Sam in for `hours`; answers the grant's id. */
async function grant(hours = 4): Promise<string> {
  const opened = await identity.workspace.memberships.grantSupport({
    actor: { memberId: admin() },
    accountId: staffAccountId,
    hours,
    kind: 'consent',
  })
  return opened.memberId
}

async function samSignsIn(): Promise<IssuedSignIn> {
  return await identity.signIn({ email: SAM.email, password: SAM.password })
}

async function resolve(signIn: IssuedSignIn): Promise<MemberResolution> {
  return await identity.memberOfRequest(
    new Request('https://podium.test/trpc/issues.list', { headers: { cookie: cookieOf(signIn) } }),
  )
}

/** A tRPC caller as the server builds one for this request (`server.ts` createContext). */
function callerOf(resolution: MemberResolution) {
  if (resolution.kind !== 'member') throw new Error(`not a member: ${resolution.kind}`)
  return appRouter.createCaller({
    ...requestPartsOf(registry),
    repos: {} as never,
    principal: resolution.principal,
    capability: resolution.principal.capability,
    supportAccess: supportAccessOf(resolution, store.settingsAudit),
  })
}

/** Sam, signed in under a fresh grant: his resolution and his caller. */
async function samUnderGrant() {
  const grantId = await grant()
  const resolution = await resolve(await samSignsIn())
  return { grantId, resolution, call: callerOf(resolution) }
}

/** The support requests on the trail: `[route, outcome, grant]`. */
async function trail(): Promise<[string, string, string][]> {
  return (await store.settingsAudit.list(10_000))
    .filter((row) => row.command === 'support.access')
    .flatMap((row) => {
      const detail = row.detail as { action?: string; route?: string; grantId?: string } | null
      return detail?.action === 'request'
        ? [[detail.route ?? '', row.outcome, detail.grantId ?? ''] as [string, string, string]]
        : []
    })
}

const FORBIDDEN = /Podium support can only read this workspace/

describe('a support member under a grant', () => {
  it('resolves as a support member: a reader, marked support', async () => {
    const { grantId, resolution } = await samUnderGrant()
    expect(resolution.kind).toBe('member')
    if (resolution.kind !== 'member') return
    expect(resolution.memberId).toBe(grantId)
    expect(resolution.role).toBe('support')
    expect(resolution.principal.support).toBe(true)
    expect(resolution.principal.capability.role).toBe('viewer')
  })

  it('reads issues and transcripts, and each read is on the trail', async () => {
    const { grantId, call } = await samUnderGrant()
    await expect(call.issues.list({})).resolves.toBeDefined()
    // A session that does not exist: the read is let through, and answers about the session.
    const transcript = await call.sessions.transcriptRead({ sessionId: 'sess_none' } as never).then(
      () => 'answered',
      (error: Error) => error.message,
    )
    expect(transcript).not.toMatch(FORBIDDEN)
    expect(await trail()).toEqual([
      ['trpc issues.list', 'applied', grantId],
      ['trpc sessions.transcriptRead', 'applied', grantId],
    ])
  })

  it('is refused a credential read', async () => {
    const { grantId, call } = await samUnderGrant()
    await expect(call.credentials.list({} as never)).rejects.toThrow(FORBIDDEN)
    await expect(call.settings.secretPresence({} as never)).rejects.toThrow(FORBIDDEN)
    expect(await trail()).toEqual([
      ['trpc credentials.list', 'refused', grantId],
      ['trpc settings.secretPresence', 'refused', grantId],
    ])
  })

  it('is refused terminal input, even to a session of its own', async () => {
    const { resolution } = await samUnderGrant()
    if (resolution.kind !== 'member') throw new Error('not a member')
    const own = { owner: resolution.memberId, machineUse: 'granted' as const }
    // The client socket's subject (`client-control.ts`) and the command's.
    // The client socket's principal: the member and the role its sign-in resolved to.
    const socketPrincipal = (role: ClientPrincipal['role']): ClientPrincipal => ({
      kind: 'user',
      user: resolution.memberId,
      device: 'device-of-sam' as ClientPrincipal['device'],
      capability: 'cap-of-sam' as ClientPrincipal['capability'],
      role,
    })
    const client = controlSubjectFromClient(socketPrincipal(resolution.role))
    expect(mayDrive(client, own)).toBe('unauthorized')
    expect(mayWatch(client, own)).toBe('unauthorized')
    expect(mayDrive(controlSubjectFromCommand(resolution.principal), own)).toBe('unauthorized')
    // Control: the same session's owner as a member drives it.
    const member = controlSubjectFromClient(socketPrincipal('member'))
    expect(mayDrive(member, own)).toBe(true)
  })

  it('is refused sending into a session', async () => {
    const { grantId, call } = await samUnderGrant()
    await expect(
      call.sync.submit({ command: 'sessions.sendText', input: {} } as never),
    ).rejects.toThrow(FORBIDDEN)
    expect(supportMaySubmit('sessions.sendText')).toBe(false)
    expect(supportMaySubmit('sessions.resumeAndSend')).toBe(false)
    expect(await trail()).toEqual([['trpc sync.submit', 'refused', grantId]])
  })

  it('is refused running a command on a machine', async () => {
    const { grantId, call } = await samUnderGrant()
    await expect(call.machines.applyUpdate({} as never)).rejects.toThrow(FORBIDDEN)
    expect(await trail()).toEqual([['trpc machines.applyUpdate', 'refused', grantId]])
  })

  it('is refused a settings write', async () => {
    const { grantId, call } = await samUnderGrant()
    await expect(call.settings.setSecret({} as never)).rejects.toThrow(FORBIDDEN)
    expect(await trail()).toEqual([['trpc settings.setSecret', 'refused', grantId]])
  })

  it('is refused a change to the members', async () => {
    const { grantId } = await samUnderGrant()
    const hono = new Hono()
    registerMemberRoutes(hono, () => ({
      users: store.users,
      identity: identity.workspace,
      resolveUserId: async () => grantId as UserId,
      appUrl: () => 'https://podium.test/',
    }))
    const invited = await hono.request('https://podium.test/auth/members/invite', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'eve@example.com' }),
    })
    expect(invited.status).toBe(403)
    // The memberships refuse it too, whoever asks.
    await expect(
      identity.workspace.memberships.invite({ actor: { memberId: grantId }, role: 'member' }),
    ).rejects.toThrow()
  })

  it('is refused once the grant has expired, with nothing having run', async () => {
    const { call } = await samUnderGrant()
    await expect(call.issues.list({})).resolves.toBeDefined()
    const signIn = await samSignsIn()
    ahead = 4 * HOUR + 1_000
    const after = await resolve(signIn)
    expect(after.kind).toBe('not-a-member')
  })

  it("ending the grant revokes Sam's access, which closes his sockets", async () => {
    const grantId = await grant()
    const signIn = await samSignsIn()
    expect((await resolve(signIn)).kind).toBe('member')
    const changes: { memberId: string; effect: string }[] = []
    const stop = store.users.onAccessChange((change) => {
      changes.push({ memberId: change.memberId, effect: change.effect })
    })
    try {
      await identity.workspace.memberships.endSupport({
        actor: { memberId: admin() },
        memberId: grantId,
      })
    } finally {
      stop()
    }
    // The revocation path every process's sockets close on (POD-8449).
    expect(changes).toEqual([{ memberId: grantId, effect: 'revoked' }])
    expect((await resolve(signIn)).kind).toBe('not-a-member')
  })
})

// ---------------------------------------------------------------------------------------------
// The admin's audit page
// ---------------------------------------------------------------------------------------------

describe('GET /auth/admin/audit', () => {
  it("returns the grant's requests with the actor and the grant id", async () => {
    const { grantId, call } = await samUnderGrant()
    await call.issues.list({})
    await expect(call.credentials.list({} as never)).rejects.toThrow(FORBIDDEN)
    const app = new Hono()
    registerAdminRoutes(app, () => ({
      users: store.users,
      settings: store.settings,
      sessions: store.sessions,
      identity: identity.workspace,
      audit: store.settingsAudit,
      machineNames: async () => new Map(),
      resolveUserId: async () => admin(),
      loginRequired: async () => true,
    }))
    const response = await app.request('http://podium.test/auth/admin/audit?kind=support')
    expect(response.status).toBe(200)
    const { events } = (await response.json()) as { events: SecurityEvent[] }
    const requests = events
      .filter((event) => event.facts.action === 'request')
      .map((event) => [event.result, event.actor.name, event.facts.grant, event.facts.route])
    expect(requests).toEqual([
      ['refused', 'Podium support', grantId, 'trpc credentials.list'],
      ['applied', 'Podium support', grantId, 'trpc issues.list'],
    ])
    expect(events.every((event) => event.actor.id === `support:${staffAccountId}`)).toBe(true)
  })
})

// ---------------------------------------------------------------------------------------------
// The People screen's routes
// ---------------------------------------------------------------------------------------------

function peopleRoutes(options: { staff?: boolean } = {}) {
  const hono = new Hono()
  const supportStaff = options.staff
    ? supportStaffOf([
        { supportStaff: async () => [{ accountId: staffAccountId, label: 'Podium support' }] },
      ])
    : undefined
  registerMemberRoutes(hono, () => ({
    users: store.users,
    identity: identity.workspace,
    resolveUserId: async () => admin(),
    appUrl: () => 'https://podium.test/',
    ...(supportStaff ? { supportStaff } : {}),
    appendAudit: (row) => store.settingsAudit.append(row),
  }))
  const post = (action: string, body: unknown) =>
    hono.request(`https://podium.test/auth/members/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const read = async () => await hono.request('https://podium.test/auth/members/support')
  return { post, read }
}

describe('the People screen: letting Podium support in', () => {
  it('self-hosted (no staff list): the support routes do not exist and no grant is made', async () => {
    const { post, read } = peopleRoutes()
    expect((await read()).status).toBe(404)
    expect((await post('support/grant', { hours: 4 })).status).toBe(404)
    expect((await post('support/end', { id: 'mem_x' })).status).toBe(404)
    expect(await identity.workspace.memberships.supportGrants()).toEqual([])
  })

  it('an admin lets support in for 4, 24 or 72 hours and ends it at once; both on the trail', async () => {
    const { post, read } = peopleRoutes({ staff: true })
    const before = (await (await read()).json()) as {
      staff: unknown[]
      hours: number[]
      grants: unknown[]
    }
    expect(before.hours).toEqual([4, 24, 72])
    expect(before.staff).toEqual([{ accountId: staffAccountId, label: 'Podium support' }])
    expect(before.grants).toEqual([])
    expect((await post('support/grant', { hours: 5 })).status).toBe(400)
    // One staff account: nothing to choose.
    const opened = await post('support/grant', { hours: 24 })
    expect(opened.status).toBe(200)
    const { grant: made } = (await opened.json()) as {
      grant: { id: string; expiresAt: string; grantedBy: { kind: string; id: string } }
    }
    expect(made.grantedBy).toMatchObject({ kind: 'member', id: admin() })
    const listed = (await (await read()).json()) as { grants: { id: string; expiresAt: string }[] }
    expect(listed.grants.map((g) => [g.id, g.expiresAt])).toEqual([[made.id, made.expiresAt]])
    expect((await post('support/end', { id: made.id })).status).toBe(200)
    expect(((await (await read()).json()) as { grants: unknown[] }).grants).toEqual([])
    const actions = (await store.settingsAudit.list(10_000))
      .filter((row) => row.command === 'support.access')
      .map((row) => [
        (row.detail as { action: string }).action,
        (row.detail as { grantId: string }).grantId,
      ])
    expect(actions).toEqual([
      ['opened', made.id],
      ['closed', made.id],
    ])
  })
})

// ---------------------------------------------------------------------------------------------
// Break-glass
// ---------------------------------------------------------------------------------------------

const TOKEN = 'support-break-glass-test-token'

function operatorApp(env: Record<string, string | undefined>, events: DataEvents) {
  const hono = new Hono()
  const host = {
    acquire: async () => ({
      workspace: { identity: { workspace: identity.workspace }, store, events },
      release: () => {},
    }),
  }
  const staff = supportStaffOf([
    { supportStaff: async () => [{ accountId: staffAccountId, label: 'Podium support' }] },
  ])
  registerOperatorRoutes(hono, {
    tokens: [{ id: 'op_1', token: TOKEN }],
    holderId: 'holder-1',
    hosts: {
      data: { figures: () => [], drain: async () => {} },
      live: { figures: () => [], drain: async () => {}, liveFigures: () => undefined },
    },
    lifecycle: {} as never,
    supportGrants: operatorSupportGrants(env, host as never, staff),
  })
  const post = (body: unknown) =>
    hono.request(`http://podium.test/operator/workspaces/${store.workspaceId}/support-grants`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  return { post }
}

describe('break-glass support access', () => {
  const request = (hours: number) => ({
    staffAccountId: '',
    hours,
    reason: 'Ticket 42: the workspace does not load',
    operatorId: 'forged-operator',
  })

  it('without PODIUM_SUPPORT_BREAK_GLASS the route answers 404', async () => {
    for (const env of [{}, { PODIUM_SUPPORT_BREAK_GLASS: '0' }]) {
      const { post } = operatorApp(env, new DataEvents())
      const answer = await post({ ...request(4), staffAccountId })
      expect(answer.status).toBe(404)
    }
    expect(await identity.workspace.memberships.supportGrants()).toEqual([])
  })

  it('with it, opens a grant of at most 4 hours with a reason, audited and announced', async () => {
    const events = new DataEvents()
    const heard: DataEventMap['support.break-glass'][] = []
    events.on('support.break-glass', (payload) => void heard.push(payload))
    const { post } = operatorApp({ PODIUM_SUPPORT_BREAK_GLASS: '1' }, events)
    expect((await post({ ...request(5), staffAccountId })).status).toBe(400)
    expect((await post({ ...request(4), staffAccountId, reason: ' ' })).status).toBe(400)
    expect((await post({ ...request(4), staffAccountId: 'acct_not_staff' })).status).toBe(400)
    const opened = await post({ ...request(4), staffAccountId })
    expect(opened.status).toBe(200)
    const { grant: made } = (await opened.json()) as { grant: { id: string; grantedBy: string } }
    expect(made.grantedBy).toBe('operator:op_1')
    const [listed] = await identity.workspace.memberships.supportGrants()
    expect(listed?.reason).toBe('Ticket 42: the workspace does not load')
    const length = (listed?.expiresAt.getTime() ?? 0) - (listed?.createdAt.getTime() ?? 0)
    // Its creation and its expiry are stamped by two writes of one transaction.
    expect(Math.abs(length - 4 * HOUR)).toBeLessThan(1_000)
    const opening = (await store.settingsAudit.list(10_000)).find(
      (row) => row.command === 'support.access',
    )
    expect(opening?.actorId).toBe('operator:op_1')
    expect(opening?.detail).toMatchObject({ action: 'opened', grantId: made.id })
    await expect.poll(() => heard.length).toBe(1)
    expect(heard[0]).toMatchObject({ grantId: made.id, staffAccountId, operatorId: 'op_1' })
    // A second one while it runs is refused.
    expect((await post({ ...request(1), staffAccountId })).status).toBe(409)
  })
})
