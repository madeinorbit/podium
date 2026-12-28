/**
 * What the server hands a hosted composition root through the identity seam
 * (POD-6746; docs/design/people-and-sign-in.md, section 3).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createIdentityCore, type MemberWrite } from '@podium/identity'
import { asUserId, firstAdminMemberId, newMemberId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import {
  type IdentitySeam,
  identitySeamDeps,
  openServerIdentity,
  workerMemberships,
} from './server-identity'

describe('the identity seam', () => {
  let dir: string
  let store: SessionStore

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'podium-identity-seam-'))
    store = await openTestStore(join(dir, 'podium.db'))
  })

  afterEach(async () => {
    await store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const member = (change: Partial<MemberWrite> & { memberId: string }): MemberWrite => ({
    version: 1,
    state: 'active',
    role: 'member',
    accountId: null,
    profile: { name: change.memberId, image: null, email: `${change.memberId}@example.test` },
    actor: { system: 'organisation' },
    ...change,
  })

  it('lists every member row, disabled ones included, earliest first, without names or addresses', async () => {
    const deps = identitySeamDeps(store)
    const first = await firstAdminMemberId(store)
    const second = newMemberId()
    const third = newMemberId()
    // Written in the opposite order of their ids' sort where it can matter:
    // the order asserted below is creation, not id.
    await new Promise((resolve) => setTimeout(resolve, 5))
    await deps.memberRows.write(member({ memberId: second, role: 'admin', accountId: 'acct-2' }))
    await new Promise((resolve) => setTimeout(resolve, 5))
    await deps.memberRows.write(member({ memberId: third, accountId: 'acct-3' }))
    await deps.memberRows.write(
      member({
        memberId: second,
        version: 2,
        state: 'disabled',
        role: 'admin',
        accountId: 'acct-2',
      }),
    )

    expect(await deps.existingMembers()).toEqual([
      { memberId: first, role: 'admin', disabled: false, accountId: null },
      { memberId: second, role: 'admin', disabled: true, accountId: 'acct-2' },
      { memberId: third, role: 'member', disabled: false, accountId: 'acct-3' },
    ])
  })

  // POD-8457 regression: the seam spread the store's member rows into a copy, so a
  // write that stood in for the store's later was never reached by the catch-up.
  it("follows the store's member rows at each call, not a copy taken when the seam is made", async () => {
    const deps = identitySeamDeps(store)
    const original = store.users.memberRows.write
    const refused = new Error('simulated apply failure')
    store.users.memberRows.write = async () => {
      throw refused
    }
    try {
      await expect(deps.memberRows.write(member({ memberId: newMemberId() }))).rejects.toBe(refused)
    } finally {
      store.users.memberRows.write = original
    }
    const memberId = newMemberId()
    await deps.memberRows.write(member({ memberId, accountId: 'acct-seam' }))
    expect(await deps.memberRows.exists?.(memberId)).toBe(true)
    expect(await deps.memberRows.exists?.(newMemberId())).toBe(false)
  })

  it('says when the workspace database may not be written', () => {
    expect(identitySeamDeps(store).recoveryOnly).toBe(false)
    expect(identitySeamDeps(store, { recoveryOnly: true }).recoveryOnly).toBe(true)
  })

  it('keeps the applied membership version in the workspace database', async () => {
    const deps = identitySeamDeps(store)
    expect(await deps.appliedCursor.read()).toBe(0)
    await deps.appliedCursor.write(7)
    expect(await deps.appliedCursor.read()).toBe(7)
    // Another view of the same store reads the same number: it is not held in memory.
    expect(await identitySeamDeps(store).appliedCursor.read()).toBe(7)
    await deps.appliedCursor.write(8)
    expect(await store.settings.appliedMembershipVersion()).toBe(8)
  })

  async function coreOnStore(source = store) {
    return await createIdentityCore({
      database: source.identityDatabase(),
      secret: 'test-identity-binding-secret-with-no-production-use',
      loginMethods: { password: true },
      mail: null,
      selfSignUp: false,
      accounts: 'local',
      hosts: { kind: 'self-hosted' },
      sameMachine: null,
      rateLimit: { storage: 'memory' },
      newMemberId,
    })
  }

  it('uses the hosted roster for both server and worker when member rows live elsewhere', async () => {
    const pending = await firstAdminMemberId(store)
    const platform = await openTestStore(':memory:')
    try {
      const core = await coreOnStore(platform)
      const seam: IdentitySeam = (deps) =>
        core.workspace(store.workspaceId, {
          sameDatabase: false,
          rows: deps.memberRows,
          cursor: deps.appliedCursor,
        })
      const { workspace } = await openServerIdentity(store, { seam })
      try {
        const owner = await workspace.memberships.adopt({
          by: 'setup',
          role: 'admin',
          status: 'active',
          account: { kind: 'new', name: 'Owner' },
        })
        await workspace.memberships.invite({
          actor: { memberId: owner.memberId },
          memberId: pending,
          role: 'admin',
        })
        await workspace.catchUp()
        expect(await store.users.list()).toHaveLength(2)
        const sole = { id: owner.memberId, role: 'admin' }
        expect(await store.users.soleActiveMember()).toEqual(sole)
        expect(await store.users.hasSeveralActiveMembers()).toBe(false)
        const worker = workerMemberships(store, seam)
        expect(await worker.firstTwoActiveMembers()).toEqual([sole])
        // The invited member has a row here and no active membership there (POD-9295).
        expect(await worker.accountOfActiveMember(pending)).toBeUndefined()
        const account = await worker.accountOfActiveMember(owner.memberId)
        expect(account).toBeDefined()
        expect(await store.users.accountOfActiveMember(asUserId(owner.memberId))).toBe(account)
      } finally {
        workspace.release()
      }
    } finally {
      await platform.close()
    }
  })

  // POD-9311: the import kept the source's version on the row, so the platform's first change,
  // the one that names the account, looked old.
  it('links a moved member whose row names no account, once', async () => {
    const owner = await firstAdminMemberId(store)
    const invited = newMemberId()
    const deps = identitySeamDeps(store)
    await deps.memberRows.write(member({ memberId: owner, version: 5, role: 'admin' }))
    await deps.memberRows.write(member({ memberId: invited, version: 4 }))
    const platform = await openTestStore(':memory:')
    try {
      const core = await coreOnStore(platform)
      const elsewhere = core.workspace(store.workspaceId)
      const adopted = await elsewhere.memberships.adopt({
        by: 'organisation',
        memberId: owner,
        role: 'admin',
        status: 'active',
        account: { kind: 'new', name: 'Robin' },
      })
      const accountId = adopted.account?.id as string
      const write = vi.spyOn(store.users.memberRows, 'write')
      const { workspace } = await openServerIdentity(store, {
        seam: (given) =>
          core.workspace(store.workspaceId, {
            sameDatabase: false,
            rows: given.memberRows,
            cursor: given.appliedCursor,
          }),
      })
      try {
        const links = () => write.mock.calls.filter(([change]) => change.relink)
        expect(links().map(([change]) => change.memberId)).toEqual([owner])
        expect(await store.users.get(owner)).toMatchObject({ accountId, displayName: 'Robin' })
        expect((await store.users.activeMemberOfAccount(accountId))?.id).toBe(owner)
        // Only an active membership links: the invited member's row stays as it was.
        await workspace.memberships.invite({
          actor: { memberId: owner },
          memberId: invited,
          role: 'member',
        })
        expect((await store.users.get(asUserId(invited)))?.accountId).toBeNull()

        expect(await workspace.catchUp()).toEqual({ applied: 0 })
        expect(links()).toHaveLength(1)
        // The row follows the platform's versions from here on.
        await core.accounts.updateProfile(accountId, { name: 'Robin Renamed' })
        await workspace.catchUp()
        expect(await store.users.get(owner)).toMatchObject({ displayName: 'Robin Renamed' })
        expect(links()).toHaveLength(1)
      } finally {
        workspace.release()
      }
    } finally {
      await platform.close()
    }
  })

  it('links no row that ended or already names an account', async () => {
    const { memberRows } = identitySeamDeps(store)
    const disabled = newMemberId()
    const linked = newMemberId()
    await memberRows.write(member({ memberId: disabled, version: 1 }))
    await memberRows.write(member({ memberId: disabled, version: 2, state: 'disabled' }))
    await memberRows.write(member({ memberId: linked, accountId: 'acct-own' }))
    expect(await memberRows.unlinked?.()).toEqual([await firstAdminMemberId(store)])
    for (const memberId of [disabled, linked])
      await memberRows.write(member({ memberId, accountId: 'acct-late', relink: true }))
    const rows = new Map((await store.users.listIncludingDisabled()).map((row) => [row.id, row]))
    expect(rows.get(disabled)).toMatchObject({ accountId: null })
    expect(rows.get(disabled)?.disabledAt).not.toBeNull()
    expect(rows.get(linked)?.accountId).toBe('acct-own')
  })

  it('keeps overlapping binding holds until the last release and ignores a repeated old release', async () => {
    const core = await coreOnStore()
    const firstWrite = vi.fn(async (_write: MemberWrite) => {})
    const nextWrite = vi.fn(async (_write: MemberWrite) => {})
    const first = core.workspace(store.workspaceId, {
      rows: { write: firstWrite },
      sameDatabase: true,
    })
    const overlapping = core.workspace(store.workspaceId, {
      rows: { write: firstWrite },
      sameDatabase: true,
    })
    first.release()
    const member = await overlapping.memberships.adopt({
      by: 'setup',
      role: 'admin',
      status: 'active',
      account: { kind: 'new', name: 'Binding member' },
    })
    expect(firstWrite).toHaveBeenCalledTimes(1)
    overlapping.release()
    const next = core.workspace(store.workspaceId, {
      rows: { write: nextWrite },
      sameDatabase: true,
    })
    first.release()
    overlapping.release()
    try {
      if (!member.account) throw new Error('an active member needs an account')
      await core.accounts.updateProfile(member.account.id, { name: 'New binding' })
      expect(firstWrite).toHaveBeenCalledTimes(1)
      expect(nextWrite).toHaveBeenCalledTimes(1)
    } finally {
      next.release()
    }
  })

  it('releases a seam binding when its opening catch-up fails', async () => {
    const core = await coreOnStore()
    const workspace = core.workspace(store.workspaceId, {
      rows: store.users.memberRows,
      sameDatabase: false,
      cursor: identitySeamDeps(store).appliedCursor,
    })
    const release = vi.spyOn(workspace, 'release')
    vi.spyOn(workspace, 'catchUp').mockRejectedValue(new Error('catch-up unavailable'))
    await expect(openServerIdentity(store, { seam: () => workspace })).rejects.toThrow(
      'catch-up unavailable',
    )
    expect(release).toHaveBeenCalledOnce()
  })

  it('a platform handle never captures a load, even while the handle remains alive', async () => {
    const core = await coreOnStore()
    const elsewhere = core.workspace(store.workspaceId)
    const member = await elsewhere.memberships.adopt({
      by: 'setup',
      role: 'admin',
      status: 'active',
      account: { kind: 'new', name: 'Platform member' },
    })
    const loaded = await openServerIdentity(store, {
      seam: (deps) =>
        core.workspace(store.workspaceId, {
          sameDatabase: false,
          rows: deps.memberRows,
          cursor: deps.appliedCursor,
        }),
    })
    try {
      elsewhere.release()
      expect(await store.users.get(member.memberId as never)).toMatchObject({
        displayName: 'Platform member',
      })
      expect(await store.settings.appliedMembershipVersion()).toBe(1)
      if (!member.account) throw new Error('an active member needs an account')
      await core.accounts.updateProfile(member.account.id, { name: 'Changed while loaded' })
      await loaded.workspace.catchUp()
      expect(await store.users.get(member.memberId as never)).toMatchObject({
        displayName: 'Changed while loaded',
      })
    } finally {
      loaded.workspace.release()
    }
  })
})
