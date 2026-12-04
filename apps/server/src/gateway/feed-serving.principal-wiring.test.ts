/**
 * WHICH USER A FEED IS SCOPED FOR — the wiring, not the function (POD-1497).
 *
 * ---------------------------------------------------------------------------
 * WHY THIS FILE EXISTS WHEN SCOPING IS ALREADY TESTED
 * ---------------------------------------------------------------------------
 *
 * `authority.scoped.test.ts`, `modules/read-position/feed.test.ts` and
 * `modules/layout/feed.test.ts` all exercise the scoping DECISION, and they do it
 * well. Every one of them calls `authority.bootstrap(principalFor(ALICE))` — the
 * principal arrives as an ARGUMENT the test wrote. Such a suite passes with full
 * marks against a server that derives the scope from a frame payload, because the
 * derivation never runs in it: hand the function the wrong user and it will scope
 * correctly, for the wrong person, and report green.
 *
 * The other half was equally uncovered from the other side. `feed-serving.test.ts`
 * drives the real `FeedServing` over a real `Authority`, but every case in it uses
 * `DEVICE_GRADE_PRINCIPAL` — the single "everyone" principal — under `Ledger`'s
 * default `DeviceGradeUnscopedPolicy`, whose `mayDeliver` is `return true`. So the
 * serving path had real wiring and no scope, and the scoping suites had a real
 * scope and no wiring. Nothing crossed the two.
 *
 * This file crosses them. The chain under test is the one the Sync process builds for a
 * client app's `/feed` socket (`sync-process.ts`; `/client` carries no saved data since
 * POD-7769):
 *
 *   authenticated socket  →  the principal its sign-in names (`userClientPrincipal`)
 *                         →  FeedServing.renegotiate
 *                         →  Authority + GrantEdgeVisibilityPolicy
 *                         →  frames on THAT socket
 *
 * Nothing in it is a stand-in for a decision: `FeedServing`, `Ledger`/`Authority` and
 * `GrantEdgeVisibilityPolicy` are the shipped classes. What is injected is what the server
 * also injects — the `VisibilityStatePort` holding the ownership tables — and the store.
 *
 * ---------------------------------------------------------------------------
 * A ROW YOU CANNOT SEE IS NOT DELETED, AND THE ASSERTIONS SAY SO
 * ---------------------------------------------------------------------------
 *
 * `changes.length === 0` cannot tell "Bob may not see Alice's issue" from "the
 * issue was deleted" from "the server never evaluated that seq". Those are three
 * different bugs and only the middle one is benign. So the assertions here are on
 * the DISCRIMINATED SHAPE:
 *
 *   present      a `feedDelta` carrying `{ op: 'upsert', entityId }`
 *   not-visible  a CERTIFIED frame whose `(fromSeq, seq]` COVERS that seq and
 *                whose `changes` name someone else's row — a watermark (D13)
 *   removed      a change row with `op: 'remove'`
 *
 * `a genuine removal still reaches its owner as op:'remove'` is the control that
 * makes the not-visible assertions mean something: it proves this harness CAN
 * produce the removed shape, so "Bob got no remove" is a fact about the product
 * rather than about an instrument that could never have said it.
 */

import { asUserId, firstAdminMemberId, type UserId } from '@podium/model'
import { CLIENT_WIRE_VERSION, type ServerMessage } from '@podium/protocol'
import {
  GrantEdgeVisibilityPolicy,
  NoDelegationsGranted,
  type VisibilityStatePort,
} from '@podium/sync'
import { testLedgerWriter } from '@podium/sync/testing'
import { describe, expect, it, vi } from 'vitest'
import { type ClientPrincipal, userClientPrincipal } from './client-principal'
import { feedTestPlumbing } from './feed-test-plumbing'

const ALICE = asUserId('user-alice')
const BOB = asUserId('user-bob')

/**
 * `relay.ts`'s issue rule, over tables this test owns: owner, or an explicit read
 * grant. The CLASS is the shipped `GrantEdgeVisibilityPolicy`; only the tables it
 * reads are local, exactly as production injects its own reading the SQLite store.
 */
function issueOwnershipPolicy(owners: Map<string, UserId>, grants: Map<string, UserId[]>) {
  const port: VisibilityStatePort = {
    classOf: (entity) => (entity === 'issueProjection' ? 'personal' : null),
    mayRead: (user, ref) => {
      if (ref.entity !== 'issueProjection') return false
      if (owners.get(ref.entityId) === user) return true
      return (grants.get(ref.entityId) ?? []).includes(user as UserId)
    },
    keyedUserOf: () => null,
  }
  return new GrantEdgeVisibilityPolicy(port, new NoDelegationsGranted())
}

interface Socket {
  readonly id: string
  readonly principal: ClientPrincipal
  readonly received: ServerMessage[]
}

/**
 * The serving edge as a Sync process holds it, with per-connection sockets so a frame
 * that reached the WRONG person is observable rather than merely absent.
 */
async function gateway(owners: Map<string, UserId>, grants: Map<string, UserId[]> = new Map()) {
  let authorizationRevision = 0
  const plumbing = await feedTestPlumbing({
    visibility: issueOwnershipPolicy(owners, grants),
    authorizationRevision: () => authorizationRevision,
  })
  const sockets: Socket[] = []
  const live = new Set<string>()
  let minted = 0
  /** A `/feed` socket signed in AS someone: its principal is its sign-in's, never a frame's. */
  const signIn = async (user: UserId): Promise<Socket> => {
    minted += 1
    const id = `socket-${minted}`
    const received: ServerMessage[] = []
    const principal = userClientPrincipal(id, user, 'admin')
    const refusal = plumbing.serving.renegotiate(
      {
        id,
        wireVersion: CLIENT_WIRE_VERSION,
        acceptsDelta: true,
        syncHttp: true,
        send: (msg) => received.push(msg),
      },
      principal,
      principal,
    )
    if (refusal !== null) throw new Error('admission refused')
    await plumbing.serving.admissionSettled()
    const socket = { id, principal, received }
    sockets.push(socket)
    live.add(id)
    return socket
  }

  return {
    plumbing,
    live,
    signIn,
    sockets,
    detach: (socket: Socket) => {
      live.delete(socket.id)
      plumbing.serving.detach(socket.id)
    },
    changeVisibility: (change: () => void) => {
      change()
      authorizationRevision += 1
    },
  }
}

const commitIssue = (
  plumbing: Awaited<ReturnType<typeof feedTestPlumbing>>,
  id: string,
  value: unknown,
  op: 'upsert' | 'remove' = 'upsert',
) =>
  testLedgerWriter(plumbing.ledger).commit(
    plumbing.ledger.modelOperation({
      write: async () => {},
      rows: () => [{ entity: 'issueProjection', id, op, ...(op === 'upsert' ? { value } : {}) }],
    }),
  )

/** Wait for admission and for every live socket to certify the committed head.
 * A single microtask cannot drain the asynchronous store reads and fan-out.
 * Observe frames, including empty watermarks, so absence assertions run only
 * after the peer has actually evaluated the range under test.
 */
async function settle(g: Awaited<ReturnType<typeof gateway>>) {
  await g.plumbing.serving.admissionSettled()
  const head = await g.plumbing.authority.cursor()
  await vi.waitFor(() => {
    for (const socket of g.sockets) {
      if (!g.live.has(socket.id)) continue
      expect(
        socket.received.some(
          (frame) =>
            (frame.type === 'feedDelta' || frame.type === 'feedResume') && frame.seq >= head,
        ),
      ).toBe(true)
    }
  })
}

/** Every change row this socket was ever sent, across bootstrap and delta frames. */
function changesOn(socket: Socket): { seq: number; entityId: string; op: string }[] {
  return socket.received.flatMap((msg) =>
    msg.type === 'feedDelta'
      ? (msg.changes as { seq: number; entityId: string; op: string }[])
      : [],
  )
}

const leakedTo = (socket: Socket, entityId: string): boolean =>
  socket.received.some((msg) => JSON.stringify(msg).includes(entityId))

/** Certified frames only — the shapes that carry a `(fromSeq, seq]` claim. */
function certifiedFrames(socket: Socket) {
  return socket.received.filter(
    (msg): msg is Extract<ServerMessage, { type: 'feedDelta' }> => msg.type === 'feedDelta',
  )
}

/** Did this socket receive a CERTIFIED range covering `seq` that stayed silent
 *  about `entityId`? That is "evaluated, and not yours" — D13's watermark. */
const coveredButUnnamed = (socket: Socket, seq: number, entityId: string): boolean =>
  certifiedFrames(socket).some(
    (frame) =>
      frame.fromSeq < seq &&
      seq <= frame.seq &&
      !frame.changes.some((change) => change.entityId === entityId),
  )

describe("a connection's feed is scoped to the user its TRANSPORT authenticated", () => {
  it("Alice's issue reaches Alice as an upsert and Bob as a covered silence, not a removal", async () => {
    const owners = new Map([['issue-alice', ALICE]])
    const g = await gateway(owners)
    const alice = await g.signIn(ALICE)
    const bob = await g.signIn(BOB)

    await commitIssue(g.plumbing, 'issue-alice', { id: 'issue-alice', title: 'private' })
    await settle(g)
    const seq = await g.plumbing.authority.cursor()

    // PRESENT — the positive control. Without it every assertion below is
    // satisfied by a server that publishes nothing to anyone.
    const aliceRows = changesOn(alice).filter((c) => c.entityId === 'issue-alice')
    expect(aliceRows.map((c) => c.op)).toEqual(['upsert'])

    // NOT-VISIBLE, and the discrimination is the point: Bob's socket must carry
    // NO row for that entity in ANY op — a `remove` here would tell Bob the issue
    // was deleted, which is a different (and false) statement about the world.
    expect(changesOn(bob).filter((c) => c.entityId === 'issue-alice')).toEqual([])
    // ...in any WIRE SHAPE, including a v1 list. See `leakedTo`.
    expect(leakedTo(bob, 'issue-alice')).toBe(false)

    // ...and it is a SILENCE OVER AN EVALUATED RANGE, not a gap. Bob's cursor must
    // have advanced across Alice's seq; a range never certified is the invisible
    // permanent gap ADR 2 D2 names, and it is indistinguishable from this one if
    // the only assertion is a count.
    expect(coveredButUnnamed(bob, seq, 'issue-alice')).toBe(true)
  })

  it("a genuine removal still reaches its owner as op:'remove' — the shape is reachable", async () => {
    const owners = new Map([['issue-bob', BOB]])
    const g = await gateway(owners)
    const bob = await g.signIn(BOB)

    await commitIssue(g.plumbing, 'issue-bob', { id: 'issue-bob', title: 'mine' })
    await settle(g)
    await commitIssue(g.plumbing, 'issue-bob', undefined, 'remove')
    await settle(g)

    // The instrument CAN say "removed". So the previous case's "no remove reached
    // Bob" is a property of the product, not of a harness that cannot express one.
    expect(changesOn(bob).map((c) => c.op)).toEqual(['upsert', 'remove'])
  })

  it('a grant admits the second user — the filter is a filter, not a blanket refusal', async () => {
    const owners = new Map([['issue-shared', ALICE]])
    const grants = new Map([['issue-shared', [BOB]]])
    const g = await gateway(owners, grants)
    const alice = await g.signIn(ALICE)
    const bob = await g.signIn(BOB)

    await commitIssue(g.plumbing, 'issue-shared', { id: 'issue-shared', title: 'ours' })
    await settle(g)

    // Both, this time. A suite whose every scoped assertion is negative passes
    // against a server that delivers nothing at all to a second connection.
    expect(
      changesOn(alice)
        .filter((c) => c.entityId === 'issue-shared')
        .map((c) => c.op),
    ).toEqual(['upsert'])
    expect(
      changesOn(bob)
        .filter((c) => c.entityId === 'issue-shared')
        .map((c) => c.op),
    ).toEqual(['upsert'])
  })

  it('never reads or caches a pushed world across visibility changes', async () => {
    const owners = new Map([['issue-shared', ALICE]])
    const grants = new Map([['issue-shared', [BOB]]])
    const g = await gateway(owners, grants)
    await commitIssue(g.plumbing, 'issue-shared', { id: 'issue-shared', title: 'ours' })
    const head = await g.plumbing.authority.cursor()
    const bootstrap = vi.spyOn(g.plumbing.authority, 'bootstrap')
    for (const visible of [true, false, true]) {
      g.changeVisibility(() => grants.set('issue-shared', visible ? [BOB] : []))
      expect(await g.plumbing.authority.cursor()).toBe(head)
      const socket = await g.signIn(BOB)
      expect(socket.received.filter((m) => m.type === 'feedResume')).toHaveLength(1)
      expect(
        socket.received.filter((m) => ['feedBootstrap', 'issuesChanged'].includes(m.type)),
      ).toEqual([])
      expect(bootstrap).not.toHaveBeenCalled()
      // A fresh authority read (the HTTP producer's source) evaluates current grants.
      const world = await g.plumbing.authority.bootstrap(socket.principal)
      expect(world.changes.some((c) => c.entityId === 'issue-shared')).toBe(visible)
      bootstrap.mockClear()
      g.detach(socket)
    }
  })

  it('two devices of ONE person share the slice; a second person never joins it', async () => {
    const owners = new Map([['issue-alice', ALICE]])
    const g = await gateway(owners)
    const laptop = await g.signIn(ALICE)
    const phone = await g.signIn(ALICE)
    const bob = await g.signIn(BOB)

    await commitIssue(g.plumbing, 'issue-alice', { id: 'issue-alice', title: 'private' })
    await settle(g)

    // One authority subscription, two connections — the routing key is the user's and
    // deliberately drops the device half.
    expect(
      changesOn(laptop)
        .filter((c) => c.entityId === 'issue-alice')
        .map((c) => c.op),
    ).toEqual(['upsert'])
    expect(
      changesOn(phone)
        .filter((c) => c.entityId === 'issue-alice')
        .map((c) => c.op),
    ).toEqual(['upsert'])
    expect(changesOn(bob).filter((c) => c.entityId === 'issue-alice')).toEqual([])
    expect(leakedTo(bob, 'issue-alice')).toBe(false)
  })
})

describe('the single-user deployment is not tightened into an empty screen', () => {
  it('the only signed-in person still receives their own rows under the scoping policy', async () => {
    // TODAY'S DEPLOYMENT SHAPE. Almost every install has one account, and the
    // adjacent regression this guards against is the one POD-1497's brief names:
    // a tightening that reads an unevaluated permission as a denial blanks the
    // whole screen for the person who owns everything on it.
    const owners = new Map([['issue-only', firstAdminMemberId()]])
    const g = await gateway(owners)
    const solo = await g.signIn(firstAdminMemberId())

    await commitIssue(g.plumbing, 'issue-only', { id: 'issue-only', title: 'the only issue' })
    await settle(g)

    expect(
      changesOn(solo)
        .filter((c) => c.entityId === 'issue-only')
        .map((c) => c.op),
    ).toEqual(['upsert'])
  })
})
