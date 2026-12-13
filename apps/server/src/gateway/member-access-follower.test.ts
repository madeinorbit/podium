/**
 * The member-access follower [POD-7288]: a change of a member's access made on any process
 * reaches that member's sockets on this one. Fakes for the connections and the row read; a
 * real `WakeUpHub` over the in-process transport for the single-process path. The cross-process
 * cases on Postgres are in `sync-delivery.core-process.bun.test.ts`.
 */

import { asUserId, asWorkspaceId, type UserId, type UserRole } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MemberAccessChange } from '../store/users'
import { inProcessWakeUpTransport, WakeUpHub } from '../store/workspace-wake-up'
import type { ClientConn } from './client-registry'
import { MemberAccessFollower, type MemberAccessRow, NO_ROW } from './member-access-follower'

const WORKSPACE = asWorkspaceId('ws-follower')
const OTHER_WORKSPACE = asWorkspaceId('ws-other')
const BOB = asUserId('bob')
const CAROL = asUserId('carol')

interface Fixture {
  hub: WakeUpHub
  follower: MemberAccessFollower
  conns: ClientConn[]
  rows: Map<UserId, MemberAccessRow>
  reads: UserId[][]
  applied: MemberAccessChange[]
  connect(user: UserId, role: UserRole): ClientConn
  settle(): Promise<void>
}

const fixtures: Fixture[] = []
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.follower.close()
    await fixture.hub.close()
  }
})

function fixture(options: { pollMs?: number } = {}): Fixture {
  const hub = new WakeUpHub({
    transport: inProcessWakeUpTransport(),
    read: async () => ({ heads: new Map(), nudges: [] }),
    pollIntervalMs: 0,
  })
  const conns: ClientConn[] = []
  const rows = new Map<UserId, MemberAccessRow>()
  const reads: UserId[][] = []
  const applied: MemberAccessChange[] = []
  const follower = new MemberAccessFollower({
    workspaceId: WORKSPACE,
    wakeUps: hub,
    connections: () => conns,
    readAccess: async (ids) => {
      reads.push([...ids])
      const found = new Map<UserId, MemberAccessRow>()
      for (const id of ids) {
        const row = rows.get(id)
        if (row !== undefined) found.set(id, row)
      }
      return found
    },
    // What the client frame router's `applyAccessChange` does to the connections, in short.
    apply: (change) => {
      applied.push(change)
      for (const conn of [...conns]) {
        if (conn.principal.user !== change.memberId) continue
        if (change.role === null) conns.splice(conns.indexOf(conn), 1)
        else {
          conn.principal = { ...conn.principal, role: change.role }
          conn.authzGeneration = change.generation
        }
      }
    },
    pollMs: options.pollMs ?? 0,
  })
  follower.start()
  let next = 0
  const made: Fixture = {
    hub,
    follower,
    conns,
    rows,
    reads,
    applied,
    connect(user, role) {
      const conn = {
        id: `c${++next}`,
        principal: { user, role },
        workspaceId: WORKSPACE,
      } as unknown as ClientConn
      conns.push(conn)
      follower.admitted(conn)
      return conn
    },
    async settle() {
      await hub.settled()
      await new Promise<void>((resolve) => setImmediate(resolve))
      await follower.settled()
    },
  }
  fixtures.push(made)
  return made
}

describe('the member-access follower', () => {
  it('reads a member only where it holds their socket, and remembers the generation at admission', async () => {
    const t = fixture()
    t.rows.set(BOB, { generation: 3, role: 'member' })
    const bob = t.connect(BOB, 'member')
    await t.settle()
    expect(t.reads).toEqual([[BOB]])
    expect(bob.authzGeneration).toBe(3)

    // Carol has no socket here: her signal costs nothing.
    t.hub.publishMemberAccess(WORKSPACE, CAROL)
    // Nor does a signal of another workspace.
    t.hub.publishMemberAccess(OTHER_WORKSPACE, BOB)
    await t.settle()
    expect(t.reads).toEqual([[BOB]])
    expect(t.applied).toEqual([])
  })

  it('applies nothing at admission, even when the row lags the identity the socket was admitted on', async () => {
    const t = fixture()
    // No row yet (a hosted catch-up has not written it), and a row that still holds an older role.
    const bob = t.connect(BOB, 'member')
    t.rows.set(CAROL, { generation: 1, role: 'member' })
    const carol = t.connect(CAROL, 'admin')
    await t.settle()
    expect(t.applied).toEqual([])
    expect(bob.authzGeneration).toBe(NO_ROW)
    expect(carol.authzGeneration).toBe(1)
    expect(t.conns).toHaveLength(2)

    // The catch-up writes the rows: generations move, and the rows' roles become the sockets'.
    t.rows.set(BOB, { generation: 0, role: 'member' })
    t.rows.set(CAROL, { generation: 2, role: 'admin' })
    t.follower.check()
    await t.settle()
    expect(t.applied.map((change) => [change.memberId, change.effect, change.role])).toEqual([
      [BOB, 'rescoped', 'member'],
      [CAROL, 'rescoped', 'admin'],
    ])
    expect(t.conns.map((conn) => conn.principal.role)).toEqual(['member', 'admin'])
  })

  it("a signal applies a moved generation: the row's role to every socket of the member", async () => {
    const t = fixture()
    t.rows.set(BOB, { generation: 1, role: 'member' })
    t.connect(BOB, 'member')
    t.connect(BOB, 'member')
    await t.settle()

    t.rows.set(BOB, { generation: 2, role: 'admin' })
    t.hub.publishMemberAccess(WORKSPACE, BOB)
    await t.settle()
    expect(t.applied).toEqual([
      { memberId: BOB, generation: 2, reason: 'role', effect: 'rescoped', role: 'admin' },
    ])
    expect(t.conns.map((conn) => [conn.principal.role, conn.authzGeneration])).toEqual([
      ['admin', 2],
      ['admin', 2],
    ])

    // The same row again (this process's own change, a repeated signal): nothing.
    t.hub.publishMemberAccess(WORKSPACE, BOB)
    await t.settle()
    expect(t.applied).toHaveLength(1)
  })

  it('closes the sockets of a member disabled, or whose row is gone; ignores an older row', async () => {
    const t = fixture()
    t.rows.set(BOB, { generation: 4, role: 'member' })
    t.rows.set(CAROL, { generation: 1, role: 'member' })
    t.connect(BOB, 'member')
    t.connect(CAROL, 'member')
    await t.settle()

    // An older row than the socket holds: a read that lost a race. Nothing.
    t.rows.set(BOB, { generation: 3, role: null })
    t.hub.publishMemberAccess(WORKSPACE, BOB)
    await t.settle()
    expect(t.applied).toEqual([])

    t.rows.set(BOB, { generation: 5, role: null })
    t.rows.delete(CAROL)
    t.hub.publishMemberAccess(WORKSPACE, BOB)
    t.hub.publishMemberAccess(WORKSPACE, CAROL)
    await t.settle()
    expect(t.applied.map((change) => [change.memberId, change.reason, change.effect])).toEqual([
      [BOB, 'disabled', 'revoked'],
      [CAROL, 'removed', 'revoked'],
    ])
    expect(t.conns).toEqual([])
  })

  it('reads every member it holds in ONE statement when the transport reconnects or the poll runs', async () => {
    const t = fixture()
    t.rows.set(BOB, { generation: 1, role: 'member' })
    t.rows.set(CAROL, { generation: 1, role: 'member' })
    t.connect(BOB, 'member')
    t.connect(CAROL, 'member')
    await t.settle()
    t.reads.length = 0

    // What the hub asks when its transport (re)connects, and the poll: no member, so all.
    t.follower.check()
    await t.settle()
    expect(t.reads).toEqual([[BOB, CAROL]])

    // With no socket, the poll reads nothing.
    t.conns.length = 0
    t.reads.length = 0
    t.follower.check()
    await t.settle()
    expect(t.reads).toEqual([])
  })

  it('a signal rechecks the sockets of a held member after applying the row; admission and the poll do not', async () => {
    const t = fixture()
    const rechecked: [UserId, UserRole[]][] = []
    t.follower.recheckSockets = (member) =>
      rechecked.push([
        member,
        t.conns.filter((conn) => conn.principal.user === member).map((conn) => conn.principal.role),
      ])
    t.rows.set(BOB, { generation: 1, role: 'member' })
    t.connect(BOB, 'member')
    await t.settle()
    t.follower.check()
    await t.settle()
    expect(rechecked).toEqual([])

    // Sign-out-everywhere: a signal and no row change. The sockets are rechecked.
    t.hub.publishMemberAccess(WORKSPACE, BOB)
    // A member with no socket here is not.
    t.hub.publishMemberAccess(WORKSPACE, CAROL)
    await t.settle()
    expect(rechecked).toEqual([[BOB, ['member']]])
    expect(t.follower.rechecks).toBe(1)

    // A role change: the recheck sees the new role, so the heartbeat's check holds it to that.
    t.rows.set(BOB, { generation: 2, role: 'admin' })
    t.hub.publishMemberAccess(WORKSPACE, BOB)
    await t.settle()
    expect(rechecked.at(-1)).toEqual([BOB, ['admin']])
  })

  it('polls at its period until told to stop', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const t = fixture({ pollMs: 1_000 })
      t.rows.set(BOB, { generation: 1, role: 'member' })
      t.connect(BOB, 'member')
      await t.settle()
      t.rows.set(BOB, { generation: 2, role: null })
      vi.advanceTimersByTime(1_000)
      await t.settle()
      expect(t.applied.map((change) => change.effect)).toEqual(['revoked'])

      t.follower.stopPolling()
      t.rows.set(CAROL, { generation: 1, role: 'member' })
      t.connect(CAROL, 'member')
      await t.settle()
      const reads = t.reads.length
      vi.advanceTimersByTime(5_000)
      await t.settle()
      expect(t.reads).toHaveLength(reads)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the visibility re-check across processes (POD-7766, design 10)', () => {
  function visibilityFixture(pollMs: number) {
    const hub = new WakeUpHub({
      transport: inProcessWakeUpTransport(),
      read: async () => ({ heads: new Map(), nudges: [] }),
      pollIntervalMs: 0,
    })
    const held: { principal: { user: UserId } }[] = [{ principal: { user: BOB } }]
    const lastMoves = new Map<string, number>([[BOB, 5]])
    const moveReads: (readonly UserId[])[] = []
    const revalidated: UserId[] = []
    const follower = new MemberAccessFollower({
      workspaceId: WORKSPACE,
      wakeUps: hub,
      connections: () => held,
      readAccess: async () => new Map(),
      apply: () => {},
      pollMs,
      revalidateVisibility: (member) => {
        revalidated.push(member)
      },
      readLastAccessMoves: async (ids) => {
        moveReads.push([...ids])
        return new Map([...lastMoves].filter(([id]) => ids.includes(asUserId(id))))
      },
    })
    follower.start()
    fixtures.push({ hub, follower } as unknown as Fixture)
    return { hub, follower, held, lastMoves, moveReads, revalidated }
  }

  it("re-checks the named member's rooms and topics on the writer's signal", async () => {
    const f = visibilityFixture(0)
    f.hub.publishVisibility(WORKSPACE, BOB)
    f.hub.publishVisibility(WORKSPACE, CAROL)
    f.hub.publishVisibility(OTHER_WORKSPACE, BOB)
    await vi.waitFor(() => expect(f.revalidated).toEqual([BOB]))
    // A member with no socket here, and another workspace's signal, re-check nothing.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(f.revalidated).toEqual([BOB])
    expect(f.follower.visibilityRechecks).toBe(1)
  })

  it('heals a lost signal at the poll: one read for every held member, a re-check where the move rose', async () => {
    const f = visibilityFixture(20)
    f.held.push({ principal: { user: CAROL } })
    // The first poll re-checks a member with a recorded move (it cannot tell whether the move
    // came after their first socket here), and only records a member with none.
    await vi.waitFor(() => expect(f.revalidated).toEqual([BOB]))
    await vi.waitFor(() => expect(f.moveReads.length).toBeGreaterThan(1))
    expect(f.revalidated).toEqual([BOB])
    // A share withdrawn on another process; its signal never arrived here.
    f.lastMoves.set(BOB, 9)
    await vi.waitFor(() => expect(f.revalidated).toEqual([BOB, BOB]))
    // ONE statement per poll for all members held here, never one per member.
    for (const read of f.moveReads) expect([...read].sort()).toEqual([BOB, CAROL].sort())
  })
})
