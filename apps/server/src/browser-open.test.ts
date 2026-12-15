import {
  type Attribution,
  actorUser,
  asMachineId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  type SessionId,
} from '@podium/model'
import {
  MAX_BROWSER_OPEN_REQUEST_ID_LENGTH,
  MAX_BROWSER_OPEN_TTL_MS,
  MAX_BROWSER_OPEN_URL_LENGTH,
  MAX_PENDING_BROWSER_OPENS,
  MAX_PENDING_BROWSER_OPENS_PER_SESSION,
  type ServerMessage,
} from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserOpenGateway, type BrowserOpenGatewayDeps } from './gateway/browser-open'
import type { ClientConn } from './gateway/client-registry'
import { SessionRegistry } from './live/relay'
import { attachTestClient } from './test-support/client-transport'
import { attachDaemonWithInventory, fixtureInventory } from './test-support/daemon-inventory'
import { openTestStore } from './test-support/open-test-store'
import { runStarted } from './test-support/session-run'

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.dispose()
})

async function setup() {
  const store = await openTestStore(':memory:')
  await store.machines.upsertMachine({
    id: 'm1',
    name: 'one',
    hostname: 'one',
    tokenHash: 'x',
    ownerUserId: firstAdminMemberId(),
    // A daemon machine that may run agents (34aa06cf2).
    assignment: { server: false, agentExecution: true },
  })
  await store.machines.upsertMachine({
    id: 'm2',
    name: 'two',
    hostname: 'two',
    tokenHash: 'y',
    ownerUserId: firstAdminMemberId(),
    // A daemon machine that may run agents (34aa06cf2).
    assignment: { server: false, agentExecution: true },
  })
  const inventory = fixtureInventory({
    agents: [{ kind: 'codex', installed: true, login: { state: 'in' } }],
  })
  await store.machines.setMachineInventory('m1', JSON.stringify(inventory))
  await store.machines.setMachineInventory('m2', JSON.stringify(inventory))
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(registry)
  const m1: ControlMessage[] = []
  const m2: ControlMessage[] = []
  await attachDaemonWithInventory(registry, 'm1', (message) => m1.push(message), inventory)
  await attachDaemonWithInventory(registry, 'm2', (message) => m2.push(message), inventory)
  const sessionId = (
    await registry.live.sessions.createSession({
      agentKind: 'codex',
      cwd: '/repo',
      machineId: asMachineId('m1'),
    })
  ).sessionId
  await runStarted(registry, sessionId)
  m1.length = 0
  m2.length = 0
  return { registry, store, sessionId, m1, m2 }
}

function request(sessionId: SessionId, requestId: string) {
  return {
    type: 'sessionOpenUrl' as const,
    sessionId,
    requestId,
    url: 'https://auth.example/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fcallback',
    callbackTarget: { host: 'localhost' as const, port: 1455, path: '/callback' },
    expiresAt: Date.now() + 60_000,
  }
}

const RESOLVER = {
  actor: actorUser(firstAdminMemberId()),
  onBehalfOf: firstAdminMemberId(),
} satisfies Attribution
const SPOOFED_RESOLVER = {
  actor: actorUser(asUserId('user:attacker')),
  onBehalfOf: asUserId('user:attacker'),
} satisfies Attribution

describe('remote browser-open routing', () => {
  it('refuses unsafe daemon URLs before delivery or replay', async () => {
    const { registry, sessionId } = await setup()
    const messages: ServerMessage[] = []
    const clientId = attachTestClient(registry.clientGateway, (message) => messages.push(message))
    await registry.clientGateway.routeClientFrame(clientId, {
      type: 'presenceSubscribe',
      room: { kind: 'session', id: sessionId },
    })
    messages.length = 0
    await registry.gateway.routeDaemonFrame('m1', {
      ...request(sessionId, 'unsafe'),
      url: 'vscode://extensions/install',
    })
    expect(messages).not.toContainEqual(expect.objectContaining({ type: 'sessionOpenUrl' }))

    const replay: ServerMessage[] = []
    const otherClient = attachTestClient(registry.clientGateway, (message) => replay.push(message))
    await registry.clientGateway.routeClientFrame(otherClient, {
      type: 'presenceSubscribe',
      room: { kind: 'session', id: sessionId },
    })
    expect(replay).not.toContainEqual(expect.objectContaining({ type: 'sessionOpenUrl' }))
  })

  it('routes the open/result family only through session-room subscriptions', async () => {
    const { registry, sessionId } = await setup()
    const first: ServerMessage[] = []
    const second: ServerMessage[] = []
    const c0 = attachTestClient(registry.clientGateway, (message) => first.push(message))
    const c1 = attachTestClient(registry.clientGateway, (message) => second.push(message))
    first.length = 0
    second.length = 0

    await registry.gateway.routeDaemonFrame('m1', request(sessionId, 'open-parked'))
    expect(first).not.toContainEqual(expect.objectContaining({ type: 'sessionOpenUrl' }))
    expect(second).not.toContainEqual(expect.objectContaining({ type: 'sessionOpenUrl' }))

    await registry.clientGateway.routeClientFrame(c0, {
      type: 'presenceSubscribe',
      room: { kind: 'session', id: sessionId },
    })
    expect(first).toContainEqual(
      expect.objectContaining({ type: 'sessionOpenUrl', requestId: 'open-parked' }),
    )
    expect(second).not.toContainEqual(
      expect.objectContaining({ type: 'sessionOpenUrl', requestId: 'open-parked' }),
    )

    await registry.clientGateway.routeClientFrame(c1, {
      type: 'presenceSubscribe',
      room: { kind: 'session', id: sessionId },
    })
    first.length = 0
    second.length = 0
    await registry.gateway.routeDaemonFrame('m1', {
      type: 'sessionOpenUrlResult',
      sessionId,
      requestId: 'open-parked',
      status: 'failed',
    })
    expect(first).toContainEqual(
      expect.objectContaining({ type: 'sessionOpenUrlResult', requestId: 'open-parked' }),
    )
    expect(second).toContainEqual(
      expect.objectContaining({ type: 'sessionOpenUrlResult', requestId: 'open-parked' }),
    )

    await registry.clientGateway.routeClientFrame(c0, {
      type: 'presenceUnsubscribe',
      room: { kind: 'session', id: sessionId },
    })
    first.length = 0
    second.length = 0
    await registry.gateway.routeDaemonFrame('m1', request(sessionId, 'open-room-only'))
    expect(first).not.toContainEqual(
      expect.objectContaining({ type: 'sessionOpenUrl', requestId: 'open-room-only' }),
    )
    expect(second).toContainEqual(
      expect.objectContaining({ type: 'sessionOpenUrl', requestId: 'open-room-only' }),
    )
  })

  it('delivers only to clients whose scoped world may see the session', async () => {
    const { registry, store, sessionId } = await setup()
    await store.grants.upsert({
      resourceKind: 'session',
      resourceId: sessionId,
      grantee: 'user:grantee',
      verb: 'read',
      owner: firstAdminMemberId(),
      visibility: 'personal',
      createdAt: '2026-08-02T00:00:00.000Z',
      actorKind: 'user',
      actorId: firstAdminMemberId(),
      onBehalfOf: firstAdminMemberId(),
    })
    const owner: ServerMessage[] = []
    const grantee: ServerMessage[] = []
    const unrelated: ServerMessage[] = []
    const ownerId = attachTestClient(registry.clientGateway, {
      send: (message) => owner.push(message),
      userId: firstAdminMemberId(),
      userRole: 'member',
    })
    const granteeId = attachTestClient(registry.clientGateway, {
      send: (message) => grantee.push(message),
      userId: asUserId('user:grantee'),
      userRole: 'member',
    })
    const unrelatedId = attachTestClient(registry.clientGateway, {
      send: (message) => unrelated.push(message),
      userId: asUserId('user:unrelated'),
      userRole: 'member',
    })
    owner.length = 0
    grantee.length = 0
    unrelated.length = 0

    for (const clientId of [ownerId, granteeId, unrelatedId]) {
      await registry.clientGateway.routeClientFrame(clientId, {
        type: 'presenceSubscribe',
        room: { kind: 'session', id: sessionId },
      })
    }
    owner.length = 0
    grantee.length = 0
    unrelated.length = 0

    await registry.gateway.routeDaemonFrame('m1', request(sessionId, 'open-scoped'))

    expect(owner).toContainEqual(
      expect.objectContaining({ type: 'sessionOpenUrl', requestId: 'open-scoped' }),
    )
    // A legacy session grant reaches nobody (POD-6283): only the owner is asked.
    expect(grantee).not.toContainEqual(
      expect.objectContaining({ type: 'sessionOpenUrl', requestId: 'open-scoped' }),
    )
    expect(unrelated).not.toContainEqual(
      expect.objectContaining({ type: 'sessionOpenUrl', requestId: 'open-scoped' }),
    )
  })

  it('parks an intent until the next successful session-room join', async () => {
    const { registry, sessionId } = await setup()
    await registry.gateway.routeDaemonFrame('m1', request(sessionId, 'open-parked'))

    const messages: ServerMessage[] = []
    const clientId = attachTestClient(registry.clientGateway, (message) => messages.push(message))
    expect(messages).not.toContainEqual(expect.objectContaining({ type: 'sessionOpenUrl' }))

    await registry.clientGateway.routeClientFrame(clientId, {
      type: 'presenceSubscribe',
      room: { kind: 'session', id: sessionId },
    })
    expect(messages).toContainEqual(
      expect.objectContaining({ type: 'sessionOpenUrl', requestId: 'open-parked' }),
    )
  })

  it('routes to the owning daemon and stamps resolver identity from the transport', async () => {
    const { registry, sessionId, m1, m2 } = await setup()
    const messages: ServerMessage[] = []
    const clientId = attachTestClient(registry.clientGateway, (message) => messages.push(message))
    await registry.clientGateway.routeClientFrame(clientId, {
      type: 'presenceSubscribe',
      room: { kind: 'session', id: sessionId },
    })
    messages.length = 0
    await registry.gateway.routeDaemonFrame('m1', request(sessionId, 'open-callback'))

    await registry.clientGateway.routeClientFrame(clientId, {
      type: 'sessionOpenUrlCallback',
      sessionId,
      requestId: 'open-callback',
      url: 'http://localhost:1455/callback?code=x',
      resolvedBy: SPOOFED_RESOLVER,
    })
    expect(m1).toContainEqual({
      type: 'sessionOpenUrlCallback',
      sessionId,
      requestId: 'open-callback',
      url: 'http://localhost:1455/callback?code=x',
      resolvedBy: RESOLVER,
    })
    expect(m2).toHaveLength(0)

    await registry.gateway.routeDaemonFrame('m1', {
      type: 'sessionOpenUrlResult',
      sessionId,
      requestId: 'open-callback',
      status: 'completed',
      resolvedBy: SPOOFED_RESOLVER,
    })
    expect(messages).toContainEqual({
      type: 'sessionOpenUrlResult',
      sessionId,
      requestId: 'open-callback',
      status: 'completed',
      resolvedBy: RESOLVER,
    })

    await registry.gateway.routeDaemonFrame('m1', request(sessionId, 'open-dismiss'))
    await registry.clientGateway.routeClientFrame(clientId, {
      type: 'sessionOpenUrlDismiss',
      sessionId,
      requestId: 'open-dismiss',
      resolvedBy: SPOOFED_RESOLVER,
    })
    expect(m1).toContainEqual({
      type: 'sessionOpenUrlDismiss',
      sessionId,
      requestId: 'open-dismiss',
      resolvedBy: RESOLVER,
    })
    expect(messages).toContainEqual({
      type: 'sessionOpenUrlResult',
      sessionId,
      requestId: 'open-dismiss',
      status: 'dismissed',
      resolvedBy: RESOLVER,
    })
  })

  it('a sign-in callback for an offline machine fails at once and is never sent later (POD-8023)', async () => {
    const { registry, sessionId, m1 } = await setup()
    const messages: ServerMessage[] = []
    const clientId = attachTestClient(registry.clientGateway, (message) => messages.push(message))
    await registry.clientGateway.routeClientFrame(clientId, {
      type: 'presenceSubscribe',
      room: { kind: 'session', id: sessionId },
    })
    await registry.gateway.routeDaemonFrame('m1', request(sessionId, 'open-offline'))
    registry.gateway.detachDaemon('m1')
    messages.length = 0

    await registry.clientGateway.routeClientFrame(clientId, {
      type: 'sessionOpenUrlCallback',
      sessionId,
      requestId: 'open-offline',
      url: 'http://localhost:1455/callback?code=x',
    })
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: 'sessionOpenUrlResult',
        requestId: 'open-offline',
        status: 'failed',
        error: expect.stringContaining('offline'),
      }),
    )

    const after: ControlMessage[] = []
    await attachDaemonWithInventory(
      registry,
      'm1',
      (message) => after.push(message),
      fixtureInventory({ agents: [{ kind: 'codex', installed: true, login: { state: 'in' } }] }),
    )
    expect([...m1, ...after].filter((m) => m.type === 'sessionOpenUrlCallback')).toEqual([])
  })

  it('lets the owner dismiss from outside the session room, and only the owner', async () => {
    // The pending-login card is shell-wide, but the session room is joined only
    // while that session's agent panel is open. A dismiss from anywhere else
    // must still revoke, or the X does nothing and the request is re-offered on
    // the next room join.
    const { registry, sessionId, m1 } = await setup()
    await registry.gateway.routeDaemonFrame('m1', request(sessionId, 'open-elsewhere'))

    const unrelated: ServerMessage[] = []
    const unrelatedId = attachTestClient(registry.clientGateway, {
      send: (message) => unrelated.push(message),
      userId: asUserId('user:unrelated'),
      userRole: 'member',
    })
    await registry.clientGateway.routeClientFrame(unrelatedId, {
      type: 'sessionOpenUrlDismiss',
      sessionId,
      requestId: 'open-elsewhere',
    })
    expect(m1).not.toContainEqual(expect.objectContaining({ type: 'sessionOpenUrlDismiss' }))
    expect(unrelated).not.toContainEqual(
      expect.objectContaining({ type: 'sessionOpenUrlResult', requestId: 'open-elsewhere' }),
    )

    const messages: ServerMessage[] = []
    const clientId = attachTestClient(registry.clientGateway, (message) => messages.push(message))
    messages.length = 0
    await registry.clientGateway.routeClientFrame(clientId, {
      type: 'sessionOpenUrlDismiss',
      sessionId,
      requestId: 'open-elsewhere',
    })
    expect(m1).toContainEqual({
      type: 'sessionOpenUrlDismiss',
      sessionId,
      requestId: 'open-elsewhere',
      resolvedBy: RESOLVER,
    })
    expect(messages).toContainEqual({
      type: 'sessionOpenUrlResult',
      sessionId,
      requestId: 'open-elsewhere',
      status: 'dismissed',
      resolvedBy: RESOLVER,
    })

    messages.length = 0
    await registry.clientGateway.routeClientFrame(clientId, {
      type: 'presenceSubscribe',
      room: { kind: 'session', id: sessionId },
    })
    expect(messages).not.toContainEqual(
      expect.objectContaining({ type: 'sessionOpenUrl', requestId: 'open-elsewhere' }),
    )
  })

  it('drops open intents forged by a daemon that does not own the session', async () => {
    const { registry, sessionId } = await setup()
    const messages: ServerMessage[] = []
    const clientId = attachTestClient(registry.clientGateway, (message) => messages.push(message))
    await registry.clientGateway.routeClientFrame(clientId, {
      type: 'presenceSubscribe',
      room: { kind: 'session', id: sessionId },
    })
    messages.length = 0

    await registry.gateway.routeDaemonFrame('m2', request(sessionId, 'open-forged'))
    expect(messages).not.toContainEqual(expect.objectContaining({ type: 'sessionOpenUrl' }))
  })
})

describe('browser-open gateway admission', () => {
  const gateways: BrowserOpenGateway[] = []

  afterEach(() => {
    for (const gateway of gateways.splice(0)) gateway.dispose()
    vi.useRealTimers()
  })

  function admission() {
    vi.useFakeTimers()
    const deliver = vi.fn()
    const toMachine = vi.fn()
    const gateway = new BrowserOpenGateway({
      now: () => Date.now(),
      clients: { deliverAccountEvent: deliver } as unknown as BrowserOpenGatewayDeps['clients'],
      subscriptions: {
        has: () => true,
        subscribers: () => [],
      } as unknown as BrowserOpenGatewayDeps['subscriptions'],
      session: () => ({ machineId: asMachineId('m1') }),
      sessionOwner: async () => ({ owner: firstAdminMemberId() }),
      toMachine,
    })
    gateways.push(gateway)
    const replay = () => {
      deliver.mockClear()
      gateway.replayPending({ id: 'c1' } as ClientConn)
      return deliver.mock.calls.map((call) => call[1])
    }
    return { gateway, replay, toMachine }
  }

  it.each([
    ['custom scheme', { url: 'vscode://extensions/install' }],
    ['script scheme', { url: 'javascript:alert(1)' }],
    ['oversized URL', { url: `https://auth.example/${'a'.repeat(MAX_BROWSER_OPEN_URL_LENGTH)}` }],
    ['oversized ID', { requestId: 'a'.repeat(MAX_BROWSER_OPEN_REQUEST_ID_LENGTH + 1) }],
    [
      'oversized callback path',
      {
        callbackTarget: {
          host: 'localhost',
          port: 1455,
          path: `/${'a'.repeat(MAX_BROWSER_OPEN_URL_LENGTH)}`,
        },
      },
    ],
    ['infinite deadline', { expiresAt: Number.POSITIVE_INFINITY }],
    ['invalid deadline', { expiresAt: Number.NaN }],
    ['expired deadline', { expiresAt: 1 }],
  ] as const)('does not retain an internal request with %s', (_label, fields) => {
    const { gateway, replay } = admission()
    gateway.onOpenUrl({ ...request(asSessionId('s1'), 'open-1'), ...fields })
    expect(replay()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('bounds each session without excluding another session and recovers after completion', () => {
    const { gateway, replay } = admission()
    const sessionId = asSessionId('s1')
    for (let i = 0; i <= MAX_PENDING_BROWSER_OPENS_PER_SESSION; i++) {
      gateway.onOpenUrl(request(sessionId, `open-${i}`))
    }
    expect(replay()).toHaveLength(MAX_PENDING_BROWSER_OPENS_PER_SESSION)
    expect(vi.getTimerCount()).toBe(MAX_PENDING_BROWSER_OPENS_PER_SESSION)
    gateway.onOpenUrl(request(asSessionId('s2'), 'other-session'))
    expect(replay()).toHaveLength(MAX_PENDING_BROWSER_OPENS_PER_SESSION + 1)

    gateway.onOpenUrlResult(asMachineId('m1'), {
      type: 'sessionOpenUrlResult',
      sessionId,
      requestId: 'open-0',
      status: 'completed',
    })
    gateway.onOpenUrl(request(sessionId, 'replacement'))
    expect(replay()).toContainEqual(expect.objectContaining({ requestId: 'replacement' }))
    expect(vi.getTimerCount()).toBe(MAX_PENDING_BROWSER_OPENS_PER_SESSION + 1)
  })

  it('bounds workspace requests and timers across daemon-chosen session and request IDs', () => {
    const { gateway, replay } = admission()
    for (let i = 0; i <= MAX_PENDING_BROWSER_OPENS; i++) {
      gateway.onOpenUrl(request(asSessionId(`s${i}`), `open-${i}`))
    }
    expect(replay()).toHaveLength(MAX_PENDING_BROWSER_OPENS)
    expect(vi.getTimerCount()).toBe(MAX_PENDING_BROWSER_OPENS)
    gateway.dispose()
    expect(replay()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clamps a far-future deadline without overflowing the timer or refreshing on replay', () => {
    const { gateway, replay, toMachine } = admission()
    const pending = { ...request(asSessionId('s1'), 'open-1'), expiresAt: Date.now() + 2 ** 32 }
    gateway.onOpenUrl(pending)
    expect(replay()).toEqual([{ ...pending, expiresAt: Date.now() + MAX_BROWSER_OPEN_TTL_MS }])
    vi.advanceTimersByTime(MAX_BROWSER_OPEN_TTL_MS - 1)
    gateway.onOpenUrl(pending)
    expect(replay()).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(1)
    expect(replay()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
    expect(toMachine).toHaveBeenCalledWith(
      asMachineId('m1'),
      expect.objectContaining({
        type: 'sessionOpenUrlDismiss',
        requestId: 'open-1',
      }),
    )
  })
})
