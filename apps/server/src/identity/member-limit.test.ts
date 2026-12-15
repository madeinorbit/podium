/**
 * A PLAN'S MEMBER LIMIT (POD-8439), on the identity core a server builds on its own store.
 *
 * Seats are memberships that are `active` or `invited`. An invitation that adds one, and
 * enabling a disabled member, are refused with `plan-limit` once the plan's seats are taken;
 * re-inviting someone already invited takes none. The limit is read before the transaction
 * and compared inside it, under the workspace's revision row on Postgres and the one writer
 * on SQLite, so two invitations racing for the last seat never both win.
 *
 * Runs on both engines (the store's engine switch, POD-6980).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { MembershipRefused, type WorkspaceIdentity } from '@podium/identity'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../store'
import { detachedMembersIdentity } from '../test-support/detached-members-identity'
import { openTestStore } from '../test-support/open-test-store'
import { clonePgTestDatabase, testStoreEngine } from '../test-support/pg-test-database'
import { openServerIdentity } from './server-identity'

const HOST = { system: 'host' } as const

const opened: { store: SessionStore; identity: WorkspaceIdentity }[] = []
const directories: string[] = []
afterEach(async () => {
  for (const { store, identity } of opened.splice(0).reverse()) {
    identity.release()
    await store.close()
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function databaseFile(): string {
  const directory = mkdtempSync(join(tmpdir(), 'podium-member-limit-'))
  directories.push(directory)
  return join(directory, 'podium.db')
}

async function open(
  memberLimit?: () => Promise<number | null>,
  path: string = databaseFile(),
): Promise<{ store: SessionStore; identity: WorkspaceIdentity }> {
  const store = await openTestStore(path)
  const { workspace: identity } = await openServerIdentity(store, {
    ...(memberLimit ? { memberLimit } : {}),
  })
  opened.push({ store, identity })
  return { store, identity }
}

/** The seats taken: memberships that are active or invited. */
async function seats(identity: WorkspaceIdentity): Promise<number> {
  return (await identity.memberships.list()).filter(
    (m) => m.status === 'active' || m.status === 'invited',
  ).length
}

/** Invites and accepts: an active member with an account. */
async function addMember(identity: WorkspaceIdentity, name: string): Promise<string> {
  const email = `${name}@example.com`
  const { invitation } = await identity.memberships.invite({ actor: HOST, role: 'member', email })
  const accepted = await identity.memberships.accept({
    token: invitation.token,
    account: { kind: 'new', name, email, password: `${name} correct horse battery` },
  })
  return accepted.memberId
}

async function refusal(run: () => Promise<unknown>): Promise<MembershipRefused> {
  const error = await run().then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(error).toBeInstanceOf(MembershipRefused)
  return error as MembershipRefused
}

/** Resolves for every caller once `parties` have arrived, or after a bounded wait. */
function barrier(parties: number): () => Promise<void> {
  let arrived = 0
  let release!: () => void
  const all = new Promise<void>((resolve) => {
    release = resolve
  })
  return async () => {
    if (++arrived >= parties) release()
    await Promise.race([all, delay(5_000)])
  }
}

describe('a plan member limit', () => {
  it('refuses an invitation at the limit with plan-limit, naming the seats', async () => {
    let limit = 0
    const { identity } = await open(async () => limit)
    limit = (await seats(identity)) + 1
    await identity.memberships.invite({ actor: HOST, role: 'member', email: 'one@example.com' })
    const refused = await refusal(() =>
      identity.memberships.invite({ actor: HOST, role: 'member', email: 'two@example.com' }),
    )
    expect(refused.code).toBe('plan-limit')
    expect(refused.seats).toEqual({ allowed: limit, current: limit })
    expect(refused.message).toBe(`This workspace's plan allows ${limit} members.`)
    expect(await seats(identity)).toBe(limit)
  })

  it('re-inviting a member who is already invited takes no second seat', async () => {
    let limit = 0
    const { identity } = await open(async () => limit)
    limit = (await seats(identity)) + 1
    const first = await identity.memberships.invite({
      actor: HOST,
      role: 'member',
      email: 'again@example.com',
    })
    const again = await identity.memberships.invite({
      actor: HOST,
      role: 'member',
      email: 'again@example.com',
      memberId: first.membership.memberId,
    })
    expect(again.membership.status).toBe('invited')
    expect(again.invitation.token).not.toBe(first.invitation.token)
    expect(await seats(identity)).toBe(limit)
  })

  it('a returning member takes a seat under a fresh identity', async () => {
    let limit: number | null = null
    const { identity } = await open(async () => limit)
    const bob = await addMember(identity, 'bob')
    await identity.memberships.remove({ actor: HOST, memberId: bob })
    limit = await seats(identity)
    const refused = await refusal(() =>
      identity.memberships.invite({
        actor: HOST,
        role: 'member',
        email: 'bob@example.com',
      }),
    )
    expect(refused.code).toBe('plan-limit')
    limit = (await seats(identity)) + 1
    const back = await identity.memberships.invite({
      actor: HOST,
      role: 'member',
      email: 'bob@example.com',
    })
    expect(back.membership.status).toBe('invited')
    expect(back.membership.memberId).not.toBe(bob)
    expect((await identity.memberships.list()).find((m) => m.memberId === bob)?.status).toBe(
      'removed',
    )
    expect(await seats(identity)).toBe(limit)
  })

  it('enabling a disabled member is refused when the seats are taken in the meantime', async () => {
    let limit: number | null = null
    const { identity } = await open(async () => limit)
    const bob = await addMember(identity, 'bob')
    await identity.memberships.disable({ actor: HOST, memberId: bob })
    // Bob's seat is free while he is disabled: someone else takes it.
    limit = (await seats(identity)) + 1
    await identity.memberships.invite({ actor: HOST, role: 'member', email: 'carol@example.com' })
    const refused = await refusal(() => identity.memberships.enable({ actor: HOST, memberId: bob }))
    expect(refused.code).toBe('plan-limit')
    expect((await identity.memberships.list()).find((m) => m.memberId === bob)?.status).toBe(
      'disabled',
    )
    limit += 1
    await identity.memberships.enable({ actor: HOST, memberId: bob })
    expect((await identity.memberships.list()).find((m) => m.memberId === bob)?.status).toBe(
      'active',
    )
  })

  it('a limit that cannot be read refuses a new seat with limits-unavailable, and only a new one', async () => {
    let failing = false
    const { identity } = await open(async () => {
      if (failing) throw new Error('the plan catalog is down')
      return null
    })
    const invited = await identity.memberships.invite({
      actor: HOST,
      role: 'member',
      email: 'dana@example.com',
    })
    failing = true
    const refused = await refusal(() =>
      identity.memberships.invite({ actor: HOST, role: 'member', email: 'eve@example.com' }),
    )
    expect(refused.code).toBe('limits-unavailable')
    // A fresh link for someone already invited takes no seat, so it needs no limit.
    await identity.memberships.invite({
      actor: HOST,
      role: 'member',
      email: 'dana@example.com',
      memberId: invited.membership.memberId,
    })
  })

  it('without a member limit nothing is counted', async () => {
    const { identity } = await open()
    const before = await seats(identity)
    for (const name of ['f', 'g', 'h', 'i'])
      await identity.memberships.invite({
        actor: HOST,
        role: 'member',
        email: `${name}@example.com`,
      })
    expect(await seats(identity)).toBe(before + 4)
  })

  it('of two invitations racing for the last seat on the server store, exactly one is given', async () => {
    const path = databaseFile()
    let limit = 0
    // Both invitations read the limit, then both open their transactions at once.
    const together = barrier(2)
    const limitOf = async () => {
      await together()
      return limit
    }
    const first = await open(limitOf, path)
    // On Postgres a second store is a second connection pool over the same database: two
    // processes. SQLite has one writer per file; one store stands for it.
    const second = testStoreEngine() === 'pg' ? await open(limitOf, path) : first
    limit = (await seats(first.identity)) + 1
    const results = await Promise.allSettled([
      first.identity.memberships.invite({ actor: HOST, role: 'member', email: 'p@example.com' }),
      second.identity.memberships.invite({ actor: HOST, role: 'member', email: 'q@example.com' }),
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult
    expect(rejected.reason).toBeInstanceOf(MembershipRefused)
    expect((rejected.reason as MembershipRefused).code).toBe('plan-limit')
    expect(await seats(first.identity)).toBe(limit)
  })

  // A hosted identity lives in its own Postgres database, outside the server store's workspace
  // write lock: there the workspace's revision row, taken first by `change()`, is all that
  // orders two processes' membership writes.
  it.runIf(testStoreEngine() === 'pg')(
    'on a hosted identity database, two processes racing for the last seat: exactly one is given',
    async () => {
      const database = await clonePgTestDatabase()
      const workspaceId = 'ws_member_limit_race'
      const together = barrier(2)
      const memberLimit = async () => {
        await together()
        return 1
      }
      // Two cores, each with its own connection: two processes.
      const first = await detachedMembersIdentity(database.url, undefined, memberLimit)
      const second = await detachedMembersIdentity(database.url, undefined, memberLimit)
      const a = first.core.workspace(workspaceId)
      const b = second.core.workspace(workspaceId)
      try {
        const results = await Promise.allSettled([
          a.memberships.invite({ actor: HOST, role: 'member', email: 'r@example.com' }),
          b.memberships.invite({ actor: HOST, role: 'member', email: 's@example.com' }),
        ])
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
        const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult
        expect((rejected.reason as MembershipRefused).code).toBe('plan-limit')
        expect(await seats(a)).toBe(1)
      } finally {
        a.release()
        b.release()
        await first.close()
        await second.close()
      }
    },
  )
})
