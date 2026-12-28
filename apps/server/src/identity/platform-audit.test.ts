/**
 * MEMBERSHIP CHANGES MADE IN THE PLATFORM, ON THE WORKSPACE'S TRAIL (POD-8457, acceptance 2).
 *
 * Two identity cores on one membership database stand for two processes: the platform,
 * which changes memberships, and the workspace's server, whose catch-up applies them to the
 * member rows. The server's core never saw the platform's actors in memory, so what the
 * trail says comes from the change's own event row.
 */
import { createIdentityCore, type IdentityDatabase } from '@podium/identity'
import { asUserId, newMemberId } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { projectSecurityEvent } from '../admin-routes'
// Every process that runs identity jobs has loaded this at boot (`background-worker.ts`,
// `server.ts`), so the job runner's own lazy import of it is instant there. Loaded here for the
// same reason: its first load takes about 5 seconds on a slow machine, and inside the suspended
// workspace's test it would count against the wait for a job that takes about 0.1 (POD-9257).
import '../ledger-composition'
import { scheduleJob } from '../modules/jobs/schedule'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import { IDENTITY_MEMBERSHIP_CATCH_UP } from './change-notice-refs'
import { identityJobRunner } from './identity-changes'
import { identitySeamDeps } from './server-identity'

describe('platform membership changes on the audit trail', () => {
  const stores: SessionStore[] = []
  afterEach(async () => {
    for (const s of stores.splice(0)) await s.close()
  })

  const core = async (database: IdentityDatabase) =>
    await createIdentityCore({
      database,
      secret: 'test-platform-audit-secret-with-no-production-use',
      loginMethods: { password: true },
      mail: null,
      selfSignUp: false,
      accounts: 'local',
      hosts: { kind: 'self-hosted' },
      sameMachine: null,
      rateLimit: { storage: 'memory' },
      newMemberId,
    })

  async function deletionFixture() {
    const identityStore = await openTestStore(':memory:')
    const workspaces = await openWorkspaceStores(['ws_first', 'ws_second'], { path: ':memory:' })
    stores.push(identityStore, workspaces[0])
    // A separate identity database has no single workspace's local expiry jobs.
    const database = identityStore.identityDatabase()
    delete database.expiryCreated
    const platform = await core(database)
    const worker = await core(database)
    const bind = (app: SessionStore) => {
      const deps = identitySeamDeps(app)
      return worker.workspace(app.workspaceId, {
        sameDatabase: false,
        rows: deps.memberRows,
        cursor: deps.appliedCursor,
      })
    }
    const people = []
    let accountId = ''
    for (const app of workspaces) {
      const ops = platform.workspace(app.workspaceId).memberships
      const admin = await ops.adopt({
        by: 'setup',
        role: 'admin',
        status: 'active',
        account: { kind: 'new', name: 'Ada' },
      })
      const invitation = await ops.invite({ actor: { memberId: admin.memberId }, role: 'member' })
      const accepted = await ops.accept({
        token: invitation.invitation.token,
        account: accountId
          ? { kind: 'existing', accountId }
          : { kind: 'new', name: 'Bob', email: 'bob@example.com' },
      })
      if (!accountId)
        await platform.accounts.updateProfile(accepted.accountId, {
          image: 'https://example.com/avatar',
        })
      accountId = accepted.accountId
      const binding = bind(app)
      await binding.catchUp()
      binding.release()
      const bob = asUserId(accepted.memberId)
      const ada = asUserId(admin.memberId)
      await app.users.writeProfile(bob, 'Bob at work', 'https://example.com/avatar')
      const row = async () => (await app.users.listIncludingDisabled()).find((r) => r.id === bob)
      expect(await row()).toMatchObject({
        accountId,
        email: 'bob@example.com',
        avatar: 'https://example.com/avatar',
      })
      people.push({ app, ada, bob, row })
    }
    const end = async (by: 'organisation' | 'account-deleted' = 'account-deleted') =>
      platform
        .workspace(workspaces[0].workspaceId)
        .memberships.endForAccount({ accountId, workspaceIds: 'all', by })
    const apply = async () => {
      for (const app of workspaces) {
        const binding = bind(app)
        await binding.catchUp()
        binding.release()
      }
    }
    return { people, end, apply, bind }
  }

  const scrubbed = { displayName: 'Bob at work', email: null, accountId: null, avatar: null }

  it('account deletion scrubs the member row in every workspace', async () => {
    const { people, end, apply } = await deletionFixture()
    await end()
    await apply()
    for (const { row } of people) expect(await row()).toMatchObject(scrubbed)
  })

  it('account deletion also scrubs former memberships', async () => {
    const { people, end, apply } = await deletionFixture()
    await end('organisation')
    await apply()
    for (const { row } of people) expect((await row())?.avatar).toBeTruthy()
    await end()
    await apply()
    for (const { row } of people) expect((await row())?.avatar).toBeNull()
  })

  it("private rows of the deleted member are gone, a colleague's remain", async () => {
    const { people, end, apply } = await deletionFixture()
    const at = new Date().toISOString()
    for (const { app, ada, bob } of people) {
      for (const id of [ada, bob]) {
        await app.database.memberWindowPresence.update(app.workspaceId, id, 'window', true)
        await app.notices.open({
          id,
          recipientUserId: id,
          kind: 'mention',
          subjectKind: 'issue',
          subjectId: 'issue',
          title: 'notice',
          dedupeKey: 'key',
          createdAt: at,
        })
        await app.personMemory.write(async () => {
          for (const scope of ['user', 'agent', 'shared']) {
            const factId = id + scope
            await app.personMemory.insertFact({
              id: factId,
              ownerUserId: id,
              scope,
              botId: scope === 'agent' ? 'bot' : '',
              tier: 'profile',
              text: scope,
              normalized: scope,
              saidByPerson: true,
              learnedBySessionId: null,
              learnedByName: null,
              createdAt: at,
              halfLifeMs: null,
              reinforcedAtMs: Date.now(),
              fadesAtMs: null,
              pinned: false,
            })
            await app.personMemory.addEvidence({
              id: factId,
              factId,
              kind: 'write',
              at,
              atMs: Date.now(),
              sessionId: null,
              messageId: null,
              saidByPerson: true,
            })
          }
        })
      }
    }
    await end()
    await apply()
    for (const { app, ada, bob } of people) {
      for (const id of [ada, bob]) {
        expect(await app.database.memberWindowPresence.isVisible(app.workspaceId, id)).toBe(
          id === ada,
        )
        expect(await app.notices.countUnread(id)).toBe(id === ada ? 1 : 0)
        const ids = ['agent', 'shared', 'user'].map((scope) => id + scope)
        const expected = id === ada ? ids : [`${id}shared`]
        expect((await app.personMemory.factsByIds(ids)).map((r) => r.id).sort()).toEqual(expected)
        expect((await app.personMemory.evidenceOf(id)).map((r) => r.factId).sort()).toEqual(
          expected,
        )
      }
    }
  })

  it('account deletion scrubs the member row in a suspended workspace at once', async () => {
    const { people, end, bind } = await deletionFixture()
    const person = people[0]
    if (!person) throw new Error('Missing workspace member')
    const { app, row } = person
    const { database, workspaceId } = app
    await database.workspaceLifecycle.provision(workspaceId)
    await database.workspaceLifecycle.suspend(workspaceId, {
      kind: 'billing',
      level: 'suspended',
      reason: 'test',
      by: 'test',
    })
    await end()
    const runs: number[] = []
    const runner = identityJobRunner({
      onRun: (result) => {
        if (result.kind === IDENTITY_MEMBERSHIP_CATCH_UP.kind) runs.push(result.attempt)
      },
      database,
      workspaceStore: async () => {
        throw new Error('ordinary workspace load during suspension')
      },
      identityOf: async (_, store) => {
        const identity = bind(store)
        return { identity, release: () => identity.release() }
      },
    })
    try {
      await scheduleJob(database, IDENTITY_MEMBERSHIP_CATCH_UP, { workspaceId, payload: undefined })
      runner.start()
      await vi.waitFor(() => expect(runs).toEqual([1]), { timeout: 5000 })
      expect(await row()).toMatchObject(scrubbed)
      expect((await database.workspaceLifecycle.stateOf(workspaceId)).level).toBe('suspended')
    } finally {
      await runner.close(5000)
    }
  }, 15000)

  let store: SessionStore

  /**
   * The membership database and the workspace's own database apart, as on hosted: the
   * platform's core changes memberships, and the workspace's core applies them.
   */
  async function twoProcesses() {
    const identityStore = await openTestStore(':memory:')
    store = await openTestStore(':memory:')
    stores.push(identityStore, store)
    const platform = (await core(identityStore.identityDatabase())).workspace(store.workspaceId, {
      rows: { write: async () => {} },
      cursor: { read: async () => 0, write: async () => {} },
      sameDatabase: false,
    })
    const deps = identitySeamDeps(store)
    const server = (await core(identityStore.identityDatabase())).workspace(store.workspaceId, {
      sameDatabase: false,
      rows: deps.memberRows,
      cursor: deps.appliedCursor,
    })
    // The workspace's first admin, as set-up makes it; Bob is invited by her and accepts.
    const admin = await platform.memberships.adopt({
      by: 'setup',
      role: 'admin',
      status: 'active',
      account: { kind: 'new', name: 'Ada' },
    })
    if (!admin.account) throw new Error('an active member needs an account')
    const ada = { memberId: admin.memberId, accountId: admin.account.id }
    const issued = await platform.memberships.invite({
      actor: { memberId: ada.memberId },
      role: 'member',
    })
    const accepted = await platform.memberships.accept({
      token: issued.invitation.token,
      account: { kind: 'new', name: 'Bob' },
    })
    const bob = { memberId: accepted.memberId, accountId: accepted.accountId }
    await server.catchUp()
    const trail = async () =>
      (await store.settingsAudit.list(10_000)).filter((row) =>
        [ada.memberId, bob.memberId].includes(
          (row.detail as { memberId?: string } | null)?.memberId ?? '',
        ),
      )
    return { platform, server, ada, bob, trail, issued }
  }

  it('a removal in the platform is one row, by the platform, with no human (acceptance 2)', async () => {
    const { platform, server, bob, trail } = await twoProcesses()
    try {
      await platform.memberships.endForAccount({
        accountId: bob.accountId,
        workspaceIds: [store.workspaceId],
        by: 'organisation',
      })
      await server.catchUp()
      // A second run applies nothing and records nothing.
      await server.catchUp()
      const removals = (await trail()).filter((row) => row.command === 'members.remove')
      expect(removals).toEqual([
        expect.objectContaining({
          outcome: 'applied',
          actorKind: 'platform',
          actorId: 'organisation',
          onBehalfOf: null,
          detail: { memberId: bob.memberId },
        }),
      ])
      const projected = projectSecurityEvent(
        { id: 1, ...removals[0]! },
        { members: new Map([[bob.memberId, 'Bob']]), machines: new Map() },
      )
      expect(projected.actor).toMatchObject({ kind: 'platform', id: 'organisation' })
      expect(projected.onBehalfOf).toBeNull()
      expect(projected.target).toMatchObject({ kind: 'member', id: bob.memberId })
    } finally {
      platform.release()
      server.release()
    }
  })

  it('an account deleted in the platform is named as such', async () => {
    const { platform, server, bob, trail } = await twoProcesses()
    try {
      await platform.memberships.endForAccount({
        accountId: bob.accountId,
        workspaceIds: 'all',
        by: 'account-deleted',
      })
      await server.catchUp()
      expect((await trail()).filter((row) => row.command === 'members.remove')).toEqual([
        expect.objectContaining({ actorKind: 'platform', actorId: 'account-deleted' }),
      ])
    } finally {
      platform.release()
      server.release()
    }
  })

  it("an admin's changes made through the platform name the admin, and an invitation is noted once", async () => {
    const { platform, server, ada, bob, trail, issued } = await twoProcesses()
    try {
      await platform.memberships.setRole({
        actor: { memberId: ada.memberId },
        memberId: bob.memberId,
        role: 'admin',
      })
      await server.catchUp()
      await server.catchUp()
      const rows = await trail()
      expect(rows.filter((row) => row.command === 'members.setRole')).toEqual([
        expect.objectContaining({
          actorKind: 'user',
          actorId: ada.memberId,
          onBehalfOf: ada.memberId,
          detail: { memberId: bob.memberId, from: 'member', to: 'admin' },
        }),
      ])
      // Made in the platform, applied here: one row, naming who invited, never the token.
      expect(rows.filter((row) => row.command === 'members.invite')).toEqual([
        expect.objectContaining({
          actorKind: 'user',
          actorId: ada.memberId,
          detail: { memberId: bob.memberId, role: 'member' },
        }),
      ])
      expect(JSON.stringify(await store.settingsAudit.list(10_000))).not.toContain(
        issued.invitation.token,
      )
      // Set-up made the admin; Bob's acceptance is his own.
      expect(rows.filter((row) => row.command === 'members.join')).toEqual([
        expect.objectContaining({
          actorKind: 'system',
          detail: { memberId: ada.memberId, role: 'admin' },
        }),
        expect.objectContaining({
          actorKind: 'user',
          actorId: bob.memberId,
          detail: { memberId: bob.memberId, role: 'member' },
        }),
      ])
    } finally {
      platform.release()
      server.release()
    }
  })
})
