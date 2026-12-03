import { attachTestClient } from '../../test-support/client-transport'
import { messageTestWriter, messageTestWriters } from '../../test-support/message-writer'
/**
 * SessionService decomposition oracle (POD-392).
 *
 * The earlier session-write oracle pins lifecycle and inbox commands. This file
 * adds the current-head seams that arrived later and a real two-account fixture.
 * Provisional assertions are evidence about an open decision or a known gap,
 * never a demand that the extracted modules preserve the gap.
 */

import {
  type Attribution,
  actorUser,
  asAccountId,
  asMachineId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { ServerMessage } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentCommandPrincipal } from '../../command-principal'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { memberFacts } from '../../store/fixtures/test-support'
import { attachHostDaemon, grantMachineUse } from '../../test-support/host-daemon'
import { reportToServer } from '../../test-support/machine-reports'
import { runStarted, started } from '../../test-support/session-run'
import { sealCredentialSecret } from '../credentials/vault'
import { mailHarness } from '../messages/characterization-support'
import {
  disposeOracles,
  MUST_NOT_CHANGE,
  makeOracle,
  messageOf,
  provisional,
} from './oracle-support'
import { type SessionStatePrincipal, SessionStateRegistry } from './session-state/registry'

afterEach(() => disposeOracles())

const ALICE = asUserId('user:alice')
const BOB = asUserId('user:bob')
const ALICE_SESSION = asSessionId('10000000-0000-4000-8000-000000000001')
const BOB_SESSION = asSessionId('20000000-0000-4000-8000-000000000002')

async function seedUser(
  store: Awaited<ReturnType<typeof makeOracle>>['store'],
  id: UserId,
  displayName: string,
): Promise<void> {
  await memberFacts(store).create({
    id,
    displayName,
    role: 'member',
    createdAt: '2026-08-01T00:00:00.000Z',
    disabledAt: null,
  })
}

function delegatedAgent(sessionId: SessionId, onBehalfOf: UserId): AgentCommandPrincipal {
  return {
    kind: 'agent',
    workspaceId: SELF_HOSTED_WORKSPACE_ID,
    agentSessionId: sessionId,
    onBehalfOf,
    // A persisted unscoped delegation, held to its own human's member rights
    // (design §2.3, §4.1; POD-6288). It names its human, not the first admin.
    capability: {
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'admin',
      scope: { kind: 'all' },
      actorSessionId: sessionId,
      onBehalfOf,
    },
    chain: [],
  }
}

function sessionStatePrincipal(agent: AgentCommandPrincipal): SessionStatePrincipal {
  return {
    workspaceId: agent.workspaceId,
    userId: agent.onBehalfOf,
    capability: agent.capability,
    actorSessionId: agent.agentSessionId,
    onBehalfOf: agent.onBehalfOf,
    humanDirect: false,
  }
}

/**
 * The member's own OpenAI connection, sent to the host and selected for coding.
 * The host is the first admin's machine, so its native logins are the admin's:
 * Alice's and Bob's codex runs there use only their own connection, which each
 * sent to it (design §2.4, §2.5; POD-6300).
 */
async function ownConnectionOnHost(
  store: Awaited<ReturnType<typeof makeOracle>>['store'],
  owner: UserId,
): Promise<void> {
  const id = asAccountId('managed:openai')
  // The credential the one-time move made of this connection, and its send.
  const credential = await store.credentials.insert({
    ownerUserId: owner,
    label: 'OpenAI',
    type: 'openai.api-key',
    legacyKey: id,
  })
  expect(await sealCredentialSecret(store, credential, `sk-${owner}`, 0)).toBe(1)
  await store.credentials.allowMachine(credential.id, store.hostMachine!.id, owner)
  const settings = await store.settings.getSettingsFor(owner)
  await store.settings.setSettingsFor(
    owner,
    {
      ...settings,
      roles: { ...settings.roles, coding: { ...settings.roles.coding, accountId: id } },
    },
    '2026-11-04T00:00:00.000Z',
  )
}

async function twoUserOracle() {
  const o = await makeOracle()
  await seedUser(o.store, ALICE, 'Alice')
  await seedUser(o.store, BOB, 'Bob')
  await ownConnectionOnHost(o.store, ALICE)
  await ownConnectionOnHost(o.store, BOB)
  // Each starts a session on the host for themself: they use it (POD-7758).
  await grantMachineUse(o.store, o.store.hostMachine!.id, ALICE)
  await grantMachineUse(o.store, o.store.hostMachine!.id, BOB)
  const alice = await o.reg.modules.sessions.createSession({
    sessionId: ALICE_SESSION,
    agentKind: 'codex',
    cwd: '/work/alice',
    binding: { principal: { kind: 'user', userId: ALICE } },
  })
  await runStarted(o.reg, alice.sessionId)
  const bob = await o.reg.modules.sessions.createSession({
    sessionId: BOB_SESSION,
    agentKind: 'codex',
    cwd: '/work/bob',
    binding: { principal: { kind: 'user', userId: BOB } },
  })
  await runStarted(o.reg, bob.sessionId)
  const agents = {
    alice: delegatedAgent(alice.sessionId, ALICE),
    bob: delegatedAgent(bob.sessionId, BOB),
  }
  const sessionState = new SessionStateRegistry(
    {
      sessions: o.reg.modules.sessions,
      state: o.reg.modules.sessions.state,

      mutations: o.reg.modules.mutations,
    },
    o.reg.modules.sessions.serverWriter,
  )
  return { o, alice, bob, agents, sessionState }
}

describe('oracle: two-user SessionService fixture', () => {
  it(`${MUST_NOT_CHANGE}: contains two accounts, one session each, and one delegated agent principal per human`, async () => {
    const f = await twoUserOracle()
    expect(await f.o.store.users.get(ALICE)).toMatchObject({ id: ALICE, displayName: 'Alice' })
    expect(await f.o.store.users.get(BOB)).toMatchObject({ id: BOB, displayName: 'Bob' })
    expect(f.agents.alice).toMatchObject({
      agentSessionId: ALICE_SESSION,
      onBehalfOf: ALICE,
    })
    expect(f.agents.bob).toMatchObject({
      agentSessionId: BOB_SESSION,
      onBehalfOf: BOB,
    })
    const spawns = f.o.daemon.filter(
      (message): message is Extract<ControlMessage, { type: 'spawn' }> => message.type === 'spawn',
    )
    expect(spawns.map((message) => message.binding?.principal)).toEqual([
      { kind: 'user', userId: ALICE },
      { kind: 'user', userId: BOB },
    ])
  })

  it(`${MUST_NOT_CHANGE}: binding-owned sessions persist each human owner and remain private to the other viewer`, async () => {
    const f = await twoUserOracle()
    // The owner is the whole answer: session grants are inert (design §4.1,
    // a30edff62f), so no grant list is read or returned.
    expect(await f.o.reg.modules.sessions.sessionOwner(f.alice.sessionId)).toEqual({ owner: ALICE })
    expect(await f.o.reg.modules.sessions.sessionOwner(f.bob.sessionId)).toEqual({ owner: BOB })
    const narrowBob: SessionStatePrincipal = {
      ...sessionStatePrincipal(f.agents.bob),
      capability: {
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        role: 'worker',
        scope: { kind: 'self', userId: BOB },
      },
    }
    expect(
      (await f.o.reg.modules.sessions.listSessions(narrowBob, 'rpc'))
        .map((session) => session.sessionId)
        .sort(),
    ).toEqual([f.bob.sessionId])
  })
})

describe('oracle: durable per-user session state (not live co-presence)', () => {
  it(`${MUST_NOT_CHANGE}: snooze is isolated for both users, and payload identity is inert (pins and tab orders: user-records.test.ts)`, async () => {
    const f = await twoUserOracle()
    const alice = sessionStatePrincipal(f.agents.alice)
    const bob = sessionStatePrincipal(f.agents.bob)
    const aliceUntil = '2099-08-01T01:00:00.000Z'
    const bobUntil = '2099-08-01T02:00:00.000Z'
    await f.sessionState.execute(
      'snoozes.set',
      {
        sessionId: f.alice.sessionId,
        until: aliceUntil,
        userId: BOB,
        actor: BOB_SESSION,
        onBehalfOf: BOB,
      },
      alice,
    )
    // Sessions are private (design §2.3, POD-6283): Bob's agent cannot snooze
    // Alice's session, and snoozes his own.
    expect(
      (
        await f.sessionState.execute(
          'snoozes.set',
          { sessionId: f.alice.sessionId, until: bobUntil },
          bob,
        )
      ).outcome,
    ).toBe('denied')
    await f.sessionState.execute(
      'snoozes.set',
      { sessionId: f.bob.sessionId, until: bobUntil },
      bob,
    )
    expect(await f.o.store.sessions.listSnoozes(ALICE)).toEqual({
      [f.alice.sessionId]: aliceUntil,
    })
    expect(await f.o.store.sessions.listSnoozes(BOB)).toEqual({
      [f.bob.sessionId]: bobUntil,
    })
  })

  it(`${MUST_NOT_CHANGE}: readAt is keyed by the on-behalf-of human and one viewer cannot clear another viewer's marker`, async () => {
    const f = await twoUserOracle()
    await f.sessionState.execute(
      'sessions.markRead',
      { sessionId: f.alice.sessionId },
      sessionStatePrincipal(f.agents.alice),
    )
    expect((await f.o.store.sessions.listReadAt(ALICE))[f.alice.sessionId]).toEqual(
      expect.any(String),
    )
    expect(await f.o.store.sessions.listReadAt(BOB)).toEqual({})
    expect(await f.o.store.sessions.listReadAt(firstAdminMemberId())).toEqual({})
    await f.sessionState.execute(
      'sessions.markUnread',
      { sessionId: f.alice.sessionId },
      sessionStatePrincipal(f.agents.bob),
    )
    expect((await f.o.store.sessions.listReadAt(ALICE))[f.alice.sessionId]).toEqual(
      expect.any(String),
    )
    expect(await f.o.store.sessions.listReadAt(BOB)).toEqual({})
    expect(await f.o.store.sessions.listReadAt(firstAdminMemberId())).toEqual({})
  })
})

describe('oracle: activity flush and cumulative compute', () => {
  // POD-7682 changed the last clause on purpose: it was "and daemon counter resets accumulate".
  // The daemon owns the working time total and carries it across its own restarts; the server
  // stores the total it is told.
  it(`${MUST_NOT_CHANGE}: frames write nothing, the daemon's activity report writes once, the same report again writes nothing, and the working time total is the daemon's`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/work',
    })
    await runStarted(o.reg, sessionId)
    await o.reg.gateway.routeDaemonFrame(o.reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/work',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })
    const writes = vi.spyOn(o.store.sessions, 'upsertSession')
    for (let seq = 0; seq < 3; seq++) {
      await o.reg.gateway.routeDaemonFrame(o.reg.sessionStore.hostMachine!.id, {
        type: 'agentFrame',
        sessionId,
        seq,
        data: 'eA==',
      })
    }
    // The server counts no output since POD-7679: frames write nothing, even at the flush.
    await o.reg.modules.sessions.flushActivity()
    expect(writes).not.toHaveBeenCalled()
    // The daemon's activity report is what moves the row: one write.
    const activity = {
      sessionId,
      active: true,
      busy: false,
      lastInputAt: null,
      lastHumanInputAt: null,
      lastOutputAt: '2999-01-01T00:00:01.000Z',
    }
    await reportToServer(o.reg, o.reg.sessionStore.hostMachine!.id, 'sessionActivity', activity)
    await o.reg.modules.sessions.flushActivity()
    expect(writes).toHaveBeenCalledTimes(1)
    expect(
      (await o.store.sessions.loadSessions()).find((row) => row.id === sessionId)?.lastOutputAt,
    ).toBe('2999-01-01T00:00:01.000Z')
    writes.mockClear()
    await reportToServer(o.reg, o.reg.sessionStore.hostMachine!.id, 'sessionActivity', activity)
    await o.reg.modules.sessions.flushActivity()
    expect(writes).not.toHaveBeenCalled()

    const state = (phase: 'working' | 'idle', workingMsTotal: number, since: string) => ({
      phase,
      since,
      workingMsTotal,
      nativeSubagentCount: 0,
      ...(phase === 'idle' ? { idle: { kind: 'done' as const } } : {}),
    })
    for (const next of [
      state('working', 0, '2026-08-01T00:00:00.000Z'),
      state('idle', 5_000, '2026-08-01T00:00:05.000Z'),
      state('working', 5_000, '2026-08-01T00:01:00.000Z'),
      state('idle', 7_000, '2026-08-01T00:01:02.000Z'),
    ]) {
      await reportToServer(o.reg, o.reg.sessionStore.hostMachine!.id, 'sessionAgentState', {
        sessionId,
        state: next,
      })
    }
    expect(
      (await o.store.sessions.loadSessions()).find((row) => row.id === sessionId)?.workingMsTotal,
    ).toBe(7_000)
    expect((await o.meta(sessionId)).agentState?.workingMsTotal).toBe(7_000)
  })
})

describe('oracle: priority pushes', () => {
  const priorities = (messages: ControlMessage[]) =>
    messages.filter(
      (message): message is Extract<ControlMessage, { type: 'sessionPriority' }> =>
        message.type === 'sessionPriority',
    )

  it(`${MUST_NOT_CHANGE}: focused is tier 0, visible is tier 1, unchanged view state sends no duplicate, and reconnect replays the map`, async () => {
    const o = await makeOracle()
    const first = (
      await started(
        o.reg,
        o.reg.modules.sessions.createSession({
          agentKind: 'claude-code',
          cwd: '/one',
        }),
      )
    ).sessionId
    await runStarted(o.reg, first)
    const second = (
      await started(
        o.reg,
        o.reg.modules.sessions.createSession({
          agentKind: 'claude-code',
          cwd: '/two',
        }),
      )
    ).sessionId
    await runStarted(o.reg, second)
    const clientId = attachTestClient(o.reg.clientGateway, () => {})
    o.daemon.length = 0

    const viewState = { type: 'viewState' as const, visible: [first, second], focused: second }
    await o.reg.clientGateway.routeClientFrame(clientId, viewState)
    expect(priorities(o.daemon)).toEqual(
      expect.arrayContaining([
        {
          type: 'sessionPriority',
          sessionId: first,
          priority: 1,
          nativeView: true,
          attached: false,
        },
        {
          type: 'sessionPriority',
          sessionId: second,
          priority: 0,
          nativeView: true,
          attached: false,
        },
      ]),
    )
    o.daemon.length = 0
    await o.reg.clientGateway.routeClientFrame(clientId, viewState)
    expect(priorities(o.daemon)).toEqual([])

    o.reg.gateway.detachDaemon(o.reg.sessionStore.hostMachine!.id)
    const reconnected: ControlMessage[] = []
    await attachHostDaemon(o.reg, (message) => reconnected.push(message))
    expect(priorities(reconnected)).toEqual(
      expect.arrayContaining([
        {
          type: 'sessionPriority',
          sessionId: first,
          priority: 1,
          nativeView: true,
          attached: false,
        },
        {
          type: 'sessionPriority',
          sessionId: second,
          priority: 0,
          nativeView: true,
          attached: false,
        },
      ]),
    )
  })
})

describe('oracle: queued sends re-authorize at drain', () => {
  it(`${MUST_NOT_CHANGE}: a send accepted before revocation dead-letters at drain and never reaches the target PTY`, async () => {
    let revoked = false
    const h = await mailHarness({
      authorizeAtApply: () =>
        revoked ? { ok: false, reason: 'sender no longer has access to the target' } : { ok: true },
    })
    try {
      const target = await h.createIssue({ title: 'target' })
      const sender = await h.createIssue({ title: 'sender' })
      h.put({ sessionId: asSessionId('sender-agent'), issueId: sender.id, phase: 'idle' })
      const sent = await h.svc.send(
        messageTestWriter(),
        { kind: 'agent', issueId: sender.id, sessionId: asSessionId('sender-agent') },
        { to: { kind: 'issue', id: target.id }, body: 'queued before revoke' },
      )
      expect(sent.disposition).toBe('held')

      revoked = true
      h.put({ sessionId: asSessionId('target-agent'), issueId: target.id, phase: 'idle' })
      await h.svc.sweep()

      expect((await h.svc.message(sent.message.id))?.deliveryStatus).toBe('failed')
      expect(h.pushes.filter((push) => push.sessionId === 'target-agent')).toEqual([])
      expect(
        (await h.svc.inbox([{ kind: 'session', id: 'sender-agent' }], { limit: 50 })).some(
          (message) => message.body.includes('sender no longer has access'),
        ),
      ).toBe(true)
    } finally {
      await h.store.close()
    }
  })
})

describe('oracle: native identity receipts', () => {
  it(`${MUST_NOT_CHANGE}: an exact Codex identity is persisted before the owner-scoped ack, and a Bob binding receives Bob`, async () => {
    const f = await twoUserOracle()
    f.o.daemon.length = 0

    await f.o.reg.gateway.routeDaemonFrame(f.o.reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId: f.bob.sessionId,
      resume: { kind: 'codex-thread', value: 'thread-bob' },
      confidence: 'exact',
      ackRequested: true,
    })

    expect((await f.o.meta(f.bob.sessionId)).resume).toEqual({
      kind: 'codex-thread',
      value: 'thread-bob',
    })
    expect(f.o.daemon).toContainEqual({
      type: 'sessionResumeRefAck',
      sessionId: f.bob.sessionId,
      resume: { kind: 'codex-thread', value: 'thread-bob' },
      ownerId: BOB,
    })
  })

  it(`${MUST_NOT_CHANGE}: two live exact claims remain visible, neither is redirected, and neither conflict is acked`, async () => {
    const f = await twoUserOracle()
    const shared = { kind: 'codex-thread', value: 'thread-shared' } as const

    await f.o.reg.gateway.routeDaemonFrame(f.o.reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId: f.alice.sessionId,
      resume: shared,
      confidence: 'exact',
      ackRequested: true,
    })
    f.o.daemon.length = 0

    await f.o.reg.gateway.routeDaemonFrame(f.o.reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId: f.bob.sessionId,
      resume: shared,
      confidence: 'exact',
      ackRequested: true,
    })

    expect((await f.o.meta(f.alice.sessionId)).resume).toEqual(shared)
    expect((await f.o.meta(f.bob.sessionId)).resume).toBeUndefined()
    expect(
      (await f.o.reg.modules.sessions.listSessions(undefined, 'rpc'))
        .map((session) => session.sessionId)
        .sort(),
    ).toEqual([f.alice.sessionId, f.bob.sessionId].sort())
    expect(f.o.daemon).not.toContainEqual(
      expect.objectContaining({ type: 'sessionResumeRefAck', sessionId: f.bob.sessionId }),
    )
    expect(f.o.daemon).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'sessionResumeRefConflict',
          sessionId: f.alice.sessionId,
          resume: shared,
          conflictingSessionIds: [f.bob.sessionId],
        }),
        expect.objectContaining({
          type: 'sessionResumeRefConflict',
          sessionId: f.bob.sessionId,
          resume: shared,
          conflictingSessionIds: [f.alice.sessionId],
        }),
      ]),
    )
  })
})

describe('oracle: browser-open forwarding', () => {
  it(`${MUST_NOT_CHANGE}: forwards an owning-daemon intent and stamps callback identity from the authenticated browser, never payload`, async () => {
    const o = await makeOracle()
    const { sessionId } = await o.reg.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/work',
    })
    await runStarted(o.reg, sessionId)
    const browser: ServerMessage[] = []
    const clientId = attachTestClient(o.reg.clientGateway, (message) => browser.push(message))
    await o.reg.clientGateway.routeClientFrame(clientId, {
      type: 'presenceSubscribe',
      room: { kind: 'session', id: sessionId },
    })
    await o.reg.gateway.attachDaemon('foreign', () => {})
    o.daemon.length = 0
    browser.length = 0

    await o.reg.gateway.routeDaemonFrame('foreign', {
      type: 'sessionOpenUrl',
      sessionId,
      requestId: 'forged-open',
      url: 'https://auth.example/forged',
      callbackTarget: { host: 'localhost', port: 1455, path: '/callback' },
      expiresAt: Date.now() + 60_000,
    })
    expect(browser).not.toContainEqual(
      expect.objectContaining({ type: 'sessionOpenUrl', requestId: 'forged-open' }),
    )

    await o.reg.gateway.routeDaemonFrame(o.reg.sessionStore.hostMachine!.id, {
      type: 'sessionOpenUrl',
      sessionId,
      requestId: 'open-1',
      url: 'https://auth.example/authorize',
      callbackTarget: { host: 'localhost', port: 1455, path: '/callback' },
      expiresAt: Date.now() + 60_000,
    })
    expect(browser).toContainEqual(
      expect.objectContaining({ type: 'sessionOpenUrl', requestId: 'open-1' }),
    )

    const forged = {
      actor: actorUser(asUserId('user:attacker')),
      onBehalfOf: asUserId('user:attacker'),
    } satisfies Attribution
    await o.reg.clientGateway.routeClientFrame(clientId, {
      type: 'sessionOpenUrlCallback',
      sessionId,
      requestId: 'open-1',
      url: 'http://localhost:1455/callback?code=x',
      resolvedBy: forged,
    })

    expect(o.daemon).toContainEqual({
      type: 'sessionOpenUrlCallback',
      sessionId,
      requestId: 'open-1',
      url: 'http://localhost:1455/callback?code=x',
      resolvedBy: {
        actor: actorUser(firstAdminMemberId()),
        onBehalfOf: firstAdminMemberId(),
      },
    })
    expect(o.daemon).not.toContainEqual(expect.objectContaining({ resolvedBy: forged }))
  })
})

describe('oracle: spawn placement fails closed', () => {
  it(`${MUST_NOT_CHANGE}: denied and offline are distinct, neither spawns, and the same online machine succeeds when use is allowed`, async () => {
    const o = await makeOracle({
      machineId: asMachineId('online'),
      offlineMachines: [{ id: asMachineId('offline'), name: 'Offline' }],
    })
    const sessions = async () =>
      (await o.reg.modules.sessions.listSessions(undefined, 'rpc')).length

    expect(
      await messageOf(() =>
        o.reg.modules.sessions.createSession({
          agentKind: 'claude-code',
          cwd: '/work',
          machineId: asMachineId('online'),
          use: () => 'denied',
        }),
      ),
    ).toBe("you do not have access to run agents on machine 'Fixture machine'")
    expect(await sessions()).toBe(0)

    expect(
      await messageOf(() =>
        o.reg.modules.sessions.createSession({
          agentKind: 'claude-code',
          cwd: '/work',
          machineId: asMachineId('offline'),
          use: () => 'granted',
        }),
      ),
    ).toBe("machine 'Offline' is offline")
    expect(await sessions()).toBe(0)

    // The fixture reports inventory asynchronously. The successful launch needs
    // that report persisted; on Postgres it can still be probing at this point.
    await o.reg.modules.machines.waitForInventory(o.machineId)
    expect(
      (
        await started(
          o.reg,
          o.reg.modules.sessions.createSession({
            agentKind: 'claude-code',
            cwd: '/work',
            machineId: asMachineId('online'),
            use: () => 'granted',
          }),
        )
      ).sessionId,
    ).toEqual(expect.any(String))
    expect(await sessions()).toBe(1)
  })
})
