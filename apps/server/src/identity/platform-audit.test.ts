/**
 * MEMBERSHIP CHANGES MADE IN THE PLATFORM, ON THE WORKSPACE'S TRAIL (POD-8457, acceptance 2).
 *
 * Two identity cores on one membership database stand for two processes: the platform,
 * which changes memberships, and the workspace's server, whose catch-up applies them to the
 * member rows. The server's core never saw the platform's actors in memory, so what the
 * trail says comes from the change's own event row.
 */
import { createIdentityCore, type IdentityDatabase } from '@podium/identity'
import { newMemberId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { projectSecurityEvent } from '../admin-routes'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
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
