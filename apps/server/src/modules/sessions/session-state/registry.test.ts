import { soleHumanSessionStatePrincipal } from '../../../test-support/session-state-principal'
/**
 * MULTI-USER PROPERTIES of the session-state command envelope (POD-380).
 *
 * These are the assertions POD-379's oracle structurally CANNOT make. The oracle
 * drives the tRPC surface, and that surface has exactly one principal today (one
 * shared password ⇒ `OPERATOR`, and `client_sessions` has no user column — §3.2).
 * So the oracle can prove behaviour is preserved; it cannot prove two people do
 * not see each other's state, because it cannot produce a second person.
 *
 * This file tests the ENFORCEMENT POINT directly — `SessionStateRegistry.execute` —
 * where a principal is an argument. That is not a workaround for a missing
 * feature: `SessionStateRegistry` is where the policy is decided at runtime, so it is
 * the thing that actually has to hold when POD-1075 mints real users.
 *
 * WHAT WOULD MAKE THESE VACUOUS, and how each is guarded: a test that only ever
 * shows refusals passes against an envelope wired shut. Every denial assertion
 * here is paired with the corresponding ALLOW using the same fixture, so the
 * envelope has to discriminate rather than merely refuse.
 */

import {
  asSessionId,
  asUserId,
  asWorkspaceId,
  firstAdminMemberId,
  type SessionId,
  type WorkspaceId,
} from '@podium/model'
import { CLIENT_WIRE_VERSION } from '@podium/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { userCommandPrincipal } from '../../../command-principal'
import { userClientPrincipal } from '../../../gateway/client-principal'
import type { ClientConn } from '../../../gateway/client-registry'
import { SessionRegistry } from '../../../relay'
import { SELF_HOSTED_WORKSPACE_ID } from '../../../self-hosted-workspace'
import { memberFacts } from '../../../store/fixtures/test-support'
import { OPERATOR } from '../../../test-support/capabilities'
import { attachHostDaemon, grantMachineUse } from '../../../test-support/host-daemon'
import { openTestStore } from '../../../test-support/open-test-store'
import { sessionColumnDeps } from '../session-column-sync-write'
import { type SessionStatePrincipal, SessionStateRegistry } from './registry'

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
})

const ALICE = asUserId('user:alice')
const BOB = asUserId('user:bob')

async function fixture() {
  const store = await openTestStore(':memory:')
  // Session owners are active workspace members, as they are at the transport.
  for (const id of [ALICE, BOB]) {
    await memberFacts(store).create({
      id,
      displayName: id,
      role: 'member',
      createdAt: new Date().toISOString(),
      disabledAt: null,
    })
    // Each starts a session on the host machine, which the first admin owns (POD-7758).
    await grantMachineUse(store, store.hostMachine!.id, id)
  }
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  await attachHostDaemon(reg, () => {})
  const sessionState = new SessionStateRegistry(
    {
      ...sessionColumnDeps(reg.services),
      state: reg.modules.sessions.state,
      userState: reg.modules.sessions.userState,
      mutations: reg.modules.mutations,
    },
    reg.modules.sessions.serverWriter,
  )
  /**
   * A principal for an arbitrary user. `capability.scope` is `owned`/`self` for
   * that user — NOT `OPERATOR`. Using OPERATOR here would make every assertion
   * vacuous: `scope: 'all'` short-circuits authorize() before the target is read,
   * so an isolation test built on it would pass no matter what the policy said.
   */
  const asUser = (userId: string, scope: 'owned' | 'self'): SessionStatePrincipal => ({
    workspaceId: store.workspaceId,
    userId: asUserId(userId),
    capability: {
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: scope, userId: asUserId(userId) },
    },
    onBehalfOf: asUserId(userId),
    humanDirect: true,
  })
  /** The person themselves, with the capability production mints for them:
   *  their OWN member scope (design §4.1, POD-6288). The shared `OPERATOR`
   *  fixture names the first admin, so it is nobody else's capability. */
  const asVisibleUser = (userId: string): SessionStatePrincipal => ({
    workspaceId: store.workspaceId,
    userId: asUserId(userId),
    capability: userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, asUserId(userId), 'admin')
      .capability,
    onBehalfOf: asUserId(userId),
    humanDirect: true,
  })
  /** A session, the given member's (POD-6283: sessions are private, so two
   *  principals never share one; each per-user test gives each its own). */
  const session = async (ownerUserId: string = firstAdminMemberId()) =>
    await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/p',
      ownerUserId: asUserId(ownerUserId),
    })
  return { store, reg, sessionState, asUser, asVisibleUser, session }
}

// ---------------------------------------------------------------------------
// AC: two principals do not observe each other's per-user values
// ---------------------------------------------------------------------------

describe('per-user state is isolated between principals', () => {
  it('two principals snooze their own sessions and each reads only its own value', async () => {
    const { store, sessionState, asVisibleUser, session } = await fixture()
    const mine = (await session(ALICE)).sessionId
    const theirs = (await session(BOB)).sessionId
    const until = new Date(Date.now() + 60_000).toISOString()
    const other = new Date(Date.now() + 120_000).toISOString()

    expect(
      (await sessionState.execute('snoozes.set', { sessionId: mine, until }, asVisibleUser(ALICE)))
        .outcome,
    ).toBe('applied')
    expect(
      (
        await sessionState.execute(
          'snoozes.set',
          { sessionId: theirs, until: other },
          asVisibleUser(BOB),
        )
      ).outcome,
    ).toBe('applied')
    // Sessions are private (POD-6283): nobody snoozes another person's session.
    expect(
      (
        await sessionState.execute(
          'snoozes.set',
          { sessionId: mine, until: other },
          asVisibleUser(BOB),
        )
      ).outcome,
    ).toBe('denied')

    expect(await store.sessions.listSnoozes(ALICE)).toEqual({ [mine]: until })
    expect(await store.sessions.listSnoozes(BOB)).toEqual({ [theirs]: other })
  })

  it("one principal's CLEAR does not un-snooze the other", async () => {
    // The sharper case: a delete keyed too loosely would take both rows out, and
    // the set-only test above would not notice.
    const { store, sessionState, asVisibleUser, session } = await fixture()
    const mine = (await session(ALICE)).sessionId
    const theirs = (await session(BOB)).sessionId
    await sessionState.execute(
      'snoozes.set',
      { sessionId: mine, until: null },
      asVisibleUser(ALICE),
    )
    await sessionState.execute(
      'snoozes.set',
      { sessionId: theirs, until: null },
      asVisibleUser(BOB),
    )

    await sessionState.execute('snoozes.clear', { sessionId: mine }, asVisibleUser(ALICE))
    // Clearing another person's session is refused and changes nothing.
    await sessionState.execute('snoozes.clear', { sessionId: theirs }, asVisibleUser(ALICE))

    expect(await store.sessions.listSnoozes(ALICE)).toEqual({})
    expect(await store.sessions.listSnoozes(BOB)).toEqual({ [theirs]: null })
  })
})

// ---------------------------------------------------------------------------
// AC: a principal cannot write another principal's per-user row
// ---------------------------------------------------------------------------

describe('per-user writes are SELF-SCOPED', () => {
  it('a userId in the PAYLOAD is inert — it cannot redirect the write (ADR 3 D7)', async () => {
    const { store, sessionState, asVisibleUser, session } = await fixture()
    const { sessionId } = await session(ALICE)

    // The strongest form of the self-scoping property: the attack does not fail,
    // it is not expressible. The row lands on ALICE regardless of the payload.
    const result = await sessionState.execute(
      'snoozes.set',
      { sessionId, until: null, userId: BOB, onBehalfOf: BOB },
      asVisibleUser(ALICE),
    )

    expect(result.outcome).toBe('applied')
    expect(await store.sessions.listSnoozes(ALICE)).toEqual({ [sessionId]: null })
    expect(await store.sessions.listSnoozes(BOB)).toEqual({})
  })

  it('a principal whose capability names ANOTHER user is denied, and the same call as itself is allowed', async () => {
    const { store, sessionState, session } = await fixture()
    const { sessionId } = await session(ALICE)
    // A forged/stale principal: identity says alice, capability is scoped to bob.
    // authorize() compares the target row's user against the CAPABILITY's user, so
    // the mismatch is caught rather than trusted.
    const mismatched: SessionStatePrincipal = {
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      userId: ALICE,
      capability: {
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        role: 'worker',
        scope: { kind: 'self', userId: asUserId(BOB) },
      },
      onBehalfOf: ALICE,
      humanDirect: true,
    }

    expect(
      (await sessionState.execute('snoozes.set', { sessionId, until: null }, mismatched)).outcome,
    ).toBe('denied')
    expect(await store.sessions.listSnoozes(ALICE)).toEqual({})
    expect(await store.sessions.listSnoozes(BOB)).toEqual({})

    // THE COUNTERFACTUAL: the identical call with a coherent principal applies. So
    // the denial above is the scope check talking, not a broken fixture.
    const coherent: SessionStatePrincipal = {
      ...mismatched,
      capability: userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, ALICE, 'admin').capability,
    }
    expect(
      (await sessionState.execute('snoozes.set', { sessionId, until: null }, coherent)).outcome,
    ).toBe('applied')
    expect(await store.sessions.listSnoozes(ALICE)).toEqual({ [sessionId]: null })
  })

  it('an owner-or-grant capability cannot make a per-user write at all', async () => {
    // §3.3 / ADR 9 D3 rule 4: per-user state is non-grantable. Being the session's
    // OWNER does not let you set somebody's read state on it — or your own through
    // an ownership capability.
    const { store, sessionState, asUser, session } = await fixture()
    const { sessionId } = await session()

    expect(
      (
        await sessionState.execute(
          'snoozes.set',
          { sessionId, until: null },
          asUser(ALICE, 'owned'),
        )
      ).outcome,
    ).toBe('denied')
    expect(await store.sessions.listSnoozes(ALICE)).toEqual({})
  })
  it('an invisible session read is identical to a nonexistent-session read', async () => {
    const { reg, asUser, session } = await fixture()
    const { sessionId } = await session()
    const stranger = asUser(BOB, 'self')
    const missing = asSessionId('00000000-0000-4000-8000-000000000000')

    expect(await reg.modules.sessions.userState.readOverlay(stranger, sessionId)).toEqual(
      await reg.modules.sessions.userState.readOverlay(stranger, missing),
    )
    expect(await reg.modules.sessions.userState.readOverlay(stranger, sessionId)).toEqual({
      kind: 'absent',
    })
  })
})

// ---------------------------------------------------------------------------
// AC: owner-or-grant on the shared session writes; denial == not-found
// ---------------------------------------------------------------------------

describe('owner-or-grant policy on the shared session writes', () => {
  const SHARED = [
    'sessions.setArchived',
    'sessions.setWorkState',
    'sessions.setIssueId',
    'sessions.dismissOffer',
  ]

  const inputFor = (name: string, sessionId: SessionId) => {
    switch (name) {
      case 'sessions.setArchived':
        return { sessionId, archived: true }
      case 'sessions.setWorkState':
        return { sessionId, workState: 'testing' as const }
      case 'sessions.dismissOffer':
        return { sessionId, offerCreatedAt: '2026-01-01T00:00:00.000Z' }
      default:
        return { sessionId, issueId: null }
    }
  }

  it.each(SHARED)('%s: the OWNER is allowed', async (name) => {
    const { sessionState, session } = await fixture()
    const { sessionId } = await session()
    // Sessions are owned by firstAdminMemberId() until POD-1075 (SessionLifecycle.sessionOwner).
    const owner: SessionStatePrincipal = {
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      userId: firstAdminMemberId(),
      capability: {
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        role: 'worker',
        scope: { kind: 'owned', userId: firstAdminMemberId() },
      },
      onBehalfOf: firstAdminMemberId(),
      humanDirect: true,
    }

    expect((await sessionState.execute(name, inputFor(name, sessionId), owner)).outcome).toBe(
      'applied',
    )
  })

  it.each(SHARED)('%s: a principal without owner or grant is DENIED', async (name) => {
    const { sessionState, asUser, session } = await fixture()
    const { sessionId } = await session()

    expect(
      (await sessionState.execute(name, inputFor(name, sessionId), asUser(BOB, 'owned'))).outcome,
    ).toBe('denied')
  })

  it('the denial is INDISTINGUISHABLE from not-found (§3.1.5)', async () => {
    const { sessionState, asUser, session } = await fixture()
    const { sessionId } = await session()
    const stranger = asUser(BOB, 'owned')

    const denied = await sessionState.execute(
      'sessions.setArchived',
      { sessionId, archived: true },
      stranger,
    )
    const missing = await sessionState.execute(
      'sessions.setArchived',
      { sessionId: asSessionId('00000000-0000-4000-8000-000000000000'), archived: true },
      stranger,
    )

    // Same outcome AND same returned value. Compared to each other rather than each
    // pinned separately, because the property IS the equality — that is what stops
    // the command surface being an existence oracle.
    expect(denied).toEqual(missing)
    expect(denied.value).toBeUndefined()

    // And the counterfactual, so "everything looks the same" is not just the
    // envelope refusing uniformly: the OWNER gets a DIFFERENT outcome for the
    // session that exists, and the SAME not-found for the one that does not.
    const owner = soleHumanSessionStatePrincipal(OPERATOR)
    expect(
      (await sessionState.execute('sessions.setArchived', { sessionId, archived: true }, owner))
        .outcome,
    ).toBe('applied')
  })

  it('a session that does not exist denies even the OPERATOR — absence is not a permission question', async () => {
    const { sessionState } = await fixture()
    expect(
      (
        await sessionState.execute(
          'sessions.setArchived',
          { sessionId: asSessionId('nope'), archived: true },
          soleHumanSessionStatePrincipal(OPERATOR),
        )
      ).outcome,
    ).toBe('denied')
  })
})

// ---------------------------------------------------------------------------
// AC: offline-drain re-authorization (ADR 3 D8, §3.1.3 A1)
// ---------------------------------------------------------------------------

describe('a queued write drained AFTER the caller lost the session is rejected at apply time', () => {
  /**
   * The scenario D8 was designed for, and the one §3.1.3 A1 makes non-theoretical:
   * the session-state writes are offline-eligible, so a rename can sit in the client
   * Outbox for hours. When it drains, the principal's rights must be resolved
   * AGAIN — not read from a capability frozen when the write was authored.
   *
   * Sessions are private (POD-6283), so the only right on one is being its owner.
   * Modelled by moving the stored owner between two applies of the SAME envelope
   * call, because that is exactly what a drain is: the same envelope, later.
   */
  async function grantableFixture() {
    const base = await fixture()
    let owner: string = BOB
    // Override the owner lookup so the owner is a LIVE read, which is the
    // property under test. A snapshot would make this test pass trivially.
    const sessions = base.reg.services.sessionPrincipals as unknown as {
      sessionOwner: (id: string) => Promise<{ owner: string } | undefined>
    }
    const realOwner = sessions.sessionOwner.bind(sessions)
    sessions.sessionOwner = async (id: string) => ((await realOwner(id)) ? { owner } : undefined)
    return { ...base, revoke: () => (owner = firstAdminMemberId()) }
  }

  it('the SAME queued write applies while granted and is rejected after revocation', async () => {
    const { sessionState, asUser, session, revoke, reg } = await grantableFixture()
    const { sessionId } = await session()
    const grantee = asUser(BOB, 'owned')
    const workState = async () =>
      (await reg.modules.sessions.listSessions(undefined, 'rpc'))[0]?.workState

    // Drain #1, still the owner: applied. This is the arm that proves the fixture
    // can say YES — without it, the rejection below would prove nothing.
    const queued = { sessionId, workState: 'testing', mutationId: 'm-offline-1' }
    expect((await sessionState.execute('sessions.setWorkState', queued, grantee)).outcome).toBe(
      'applied',
    )
    expect(await workState()).toBe('testing')

    revoke()

    // Drain #2 — a DIFFERENT queued write, authored before the revocation, draining
    // after it. Rejected at apply time.
    const laterQueued = { sessionId, workState: null, mutationId: 'm-offline-2' }
    expect(
      (await sessionState.execute('sessions.setWorkState', laterQueued, grantee)).outcome,
    ).toBe('denied')
    expect(await workState()).toBe('testing')
  })

  it('a REPLAY of an already-applied write is re-authorized, not served from the dedup cache', async () => {
    // The order-of-operations assertion. If idempotency ran before authorization,
    // this replay would return the cached result and read as a success — the dedup
    // cache would have laundered a write the principal may no longer make.
    const { sessionState, asUser, session, revoke } = await grantableFixture()
    const { sessionId } = await session()
    const grantee = asUser(BOB, 'owned')
    const write = { sessionId, archived: true, mutationId: 'm-replay' }

    expect((await sessionState.execute('sessions.setArchived', write, grantee)).outcome).toBe(
      'applied',
    )
    // Replay while STILL granted: served from the cache, as idempotency requires.
    expect((await sessionState.execute('sessions.setArchived', write, grantee)).outcome).toBe(
      'replayed',
    )

    revoke()

    expect((await sessionState.execute('sessions.setArchived', write, grantee)).outcome).toBe(
      'denied',
    )
  })
})

// ---------------------------------------------------------------------------
// The envelope's own gates
// ---------------------------------------------------------------------------

describe('the envelope refuses before it reads anything', () => {
  it('a transport the contract does not declare is refused — and the declared one is not', async () => {
    const { sessionState, session } = await fixture()
    const { sessionId } = await session()
    const owner = soleHumanSessionStatePrincipal(OPERATOR)
    const input = { sessionId, archived: true }

    // POD-379 pinned that session-state writes have NO agent path. The contracts declare
    // only 'trpc', so the relay is refused by the exposure gate rather than by an
    // allowlist that could drift from the contract.
    const outcome = async (transport: 'relay' | 'cli' | 'trpc') =>
      (await sessionState.execute('sessions.setArchived', input, owner, transport)).outcome
    expect(await outcome('relay')).toBe('not-exposed')
    expect(await outcome('cli')).toBe('not-exposed')
    expect(await outcome('trpc')).toBe('applied')
  })

  it('the composer draft is WS-only — not reachable over tRPC', async () => {
    const { sessionState, session } = await fixture()
    const { sessionId } = await session()
    const owner = soleHumanSessionStatePrincipal(OPERATOR)
    const input = { sessionId, edit: { kind: 'replace', text: 'typing' } }

    expect((await sessionState.execute('sessions.setDraft', input, owner, 'trpc')).outcome).toBe(
      'not-exposed',
    )
    expect((await sessionState.execute('sessions.setDraft', input, owner, 'ws')).outcome).toBe(
      'applied',
    )
  })

  it('a caller of another workspace is denied, and is replayed no draft (POD-7483)', async () => {
    const { reg, sessionState, session } = await fixture()
    const { sessionId } = await session()
    const owner = soleHumanSessionStatePrincipal(OPERATOR)
    const elsewhere = { ...owner, workspaceId: asWorkspaceId('ws_elsewhere') }
    const write = (text: string) => ({ sessionId, edit: { kind: 'replace', text } })

    expect(
      (await sessionState.execute('sessions.setDraft', write('foreign'), elsewhere, 'ws')).outcome,
    ).toBe('denied')
    expect(
      (await sessionState.execute('sessions.setDraft', write('mine'), owner, 'ws')).outcome,
    ).toBe('applied')
    const replayed = async (principal: typeof owner) => {
      const sent: unknown[] = []
      await reg.modules.sessions.state.replayDrafts(principal, (message) => sent.push(message))
      return sent
    }
    expect(await replayed(elsewhere)).toEqual([])
    expect(JSON.stringify(await replayed(owner))).toContain('mine')
  })

  it("the /client socket stamps the connection's workspace on drafts and replay (POD-7483)", async () => {
    const { reg, session } = await fixture()
    const { sessionId } = await session()
    const control = reg.modules.sessions.clientControl
    const client = (id: string, workspaceId: WorkspaceId) => {
      const sent: unknown[] = []
      const principal = userClientPrincipal(id, firstAdminMemberId(), 'admin')
      const conn = {
        id,
        principal,
        send: (message: unknown) => sent.push(message),
        workspaceId,
        viewports: new Map(),
        attached: new Set(),
        caps: new Set(),
        wireVersion: CLIENT_WIRE_VERSION,
        transcriptSubs: new Set(),
        visible: true,
        viewVisible: new Set(),
        focused: null,
        viewModes: {},
      } as unknown as ClientConn
      return { principal, conn, sent }
    }
    const own = client('c-own', SELF_HOSTED_WORKSPACE_ID)
    const foreign = client('c-foreign', asWorkspaceId('ws_elsewhere'))
    const draft = (text: string) => ({ type: 'setSessionDraft' as const, sessionId, text })

    // A connection another workspace's gateway admitted writes nothing here...
    await control.onFrame(foreign.principal, foreign.conn, draft('from elsewhere'))
    await control.onFrame(own.principal, own.conn, draft('typed here'))
    // ...and is replayed nothing on attach, while this workspace's client is.
    await control.onAttached(foreign.principal, foreign.conn)
    await control.onAttached(own.principal, own.conn)
    expect(foreign.sent).toEqual([])
    const replayed = JSON.stringify(own.sent)
    expect(replayed).toContain('typed here')
    expect(replayed).not.toContain('from elsewhere')
  })

  it('an unknown or prototype-chain command name is refused', async () => {
    const { sessionState } = await fixture()
    const owner = soleHumanSessionStatePrincipal(OPERATOR)
    for (const name of ['sessions.nope', 'toString', 'constructor', '__proto__']) {
      expect((await sessionState.execute(name, {}, owner)).outcome).toBe('not-exposed')
    }
  })

  it('invalid input is reported as invalid, not silently no-opped', async () => {
    const { sessionState, session } = await fixture()
    const { sessionId } = await session()
    const owner = soleHumanSessionStatePrincipal(OPERATOR)

    expect((await sessionState.execute('sessions.setArchived', { sessionId }, owner)).outcome).toBe(
      'invalid-input',
    )
    expect(
      (await sessionState.execute('sessions.setArchived', { sessionId, archived: 'yes' }, owner))
        .outcome,
    ).toBe('invalid-input')
  })
})

describe('the composer draft rejects a stale revision instead of overwriting', () => {
  /**
   * Every accepted draft edit gets a REVISION (POD-2045), so the guard has
   * something to compare. The first test checks that a revision exists before
   * the stale test relies on it — the "prove the instrument can say YES first"
   * rule.
   */
  async function draftFixture() {
    const store = await openTestStore(':memory:')
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(reg)
    await attachHostDaemon(reg, () => {})
    const sessionState = new SessionStateRegistry(
      {
        ...sessionColumnDeps(reg.services),
        state: reg.modules.sessions.state,
        userState: reg.modules.sessions.userState,
        mutations: reg.modules.mutations,
      },
      reg.modules.sessions.serverWriter,
    )
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/p',
    })
    const svc = reg.modules.sessions as unknown as {
      draftRevision: (id: string) => Promise<number | undefined>
    }
    return { sessionState, sessionId, svc, owner: soleHumanSessionStatePrincipal(OPERATOR) }
  }

  const edit = (text: string) => ({ kind: 'replace' as const, text })

  it('an unconditional edit (no baseRevision) applies — today’s behaviour, unchanged', async () => {
    const { sessionState, sessionId, owner, svc } = await draftFixture()

    expect(
      (
        await sessionState.execute(
          'sessions.setDraft',
          { sessionId, edit: edit('half typed') },
          owner,
          'ws',
        )
      ).outcome,
    ).toBe('applied')
    // The instrument check: a revision now EXISTS, so the stale test below has
    // something real to be stale against.
    expect(typeof (await svc.draftRevision(sessionId))).toBe('number')
  })

  it('an edit at the CURRENT revision applies, and one at a STALE revision is rejected', async () => {
    const { sessionState, sessionId, owner, svc } = await draftFixture()
    await sessionState.execute(
      'sessions.setDraft',
      { sessionId, edit: edit('first writer') },
      owner,
      'ws',
    )
    const revision = await svc.draftRevision(sessionId)
    expect(revision).toBeGreaterThan(0)

    // Fresh: accepted.
    const fresh = await sessionState.execute(
      'sessions.setDraft',
      { sessionId, baseRevision: revision, edit: edit('same writer continues') },
      owner,
      'ws',
    )
    expect(fresh.outcome).toBe('applied')
    expect(fresh.value).toBeUndefined()

    // STALE: a second writer composing against an older revision. Rejected with a
    // reason the author can see — NOT silently applied over the first writer's text,
    // which is the one promise the op-stream reservation makes today (§3.3/§4).
    const staleAt = await svc.draftRevision(sessionId)
    expect(staleAt).toBeGreaterThan(0)
    const stale = await sessionState.execute(
      'sessions.setDraft',
      { sessionId, baseRevision: (staleAt as number) - 1, edit: edit('CLOBBER') },
      owner,
      'ws',
    )
    expect(stale.outcome).toBe('applied') // the command ran; its EDIT was refused
    expect(stale.value).toMatchObject({ ok: false, reason: 'stale-revision' })
    // The refusal is the point: the clobbering text never reached the document.
    expect(await svc.draftRevision(sessionId)).toBe(staleAt)
  })
})
