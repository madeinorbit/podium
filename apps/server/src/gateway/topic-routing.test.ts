import { asMachineId, asSessionId, asUserId } from '@podium/model'
import {
  asSubscriberId,
  checkoutTopicId,
  parseCheckoutTopicId,
  type ServerMessage,
  SubscriptionRegistry,
  TOPIC_KEYS_PER_CONNECTION_MAX,
  type TopicPayload,
  topicKey,
  topicRoutingKey,
  type VisibilityResolver,
} from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import { userClientPrincipal } from './client-principal'
import { type ClientConn, ClientRegistry } from './client-registry'
import { createDaemonTopicIngress } from './topic-ingress'
import {
  daemonTopicProducer,
  type TopicProducers,
  TopicRouting,
  type TopicRoutingDeps,
} from './topic-routing'

const M1 = asMachineId('m-1')
const M2 = asMachineId('m-2')

function fixture(
  use = true,
  canSee: VisibilityResolver['canSee'] = () => true,
  prepareVisibility: TopicRoutingDeps['prepareVisibility'] = async () => ({ canSee }),
) {
  const subscriptions = new SubscriptionRegistry()
  const clients = new ClientRegistry()
  const watches: Array<{ machineId: string; key: string; on: boolean }> = []
  const producers: TopicProducers = {
    'machine.condition': { snapshot: () => ({ online: true, since: null }) },
    'machine.metrics': daemonTopicProducer({
      kind: 'machine.metrics',
      machineOf: (id) => asMachineId(id),
      supportsTopics: () => true,
      send: (machineId, frame) => watches.push({ machineId, key: frame.key, on: frame.on }),
    }),
    'account.quota': {},
    'account.usage': {},
    'account.events': {},
    'checkout.changed': {},
    'machine.processes': {},
    'session.terminalState': {},
    'session.condition': {},
    'session.activity': {},
    'session.contextUse': {},
    'session.agentState': {},
    'session.agentDetail': {},
    'session.desktop': {},
    'session.murmurLabel': {},
  }
  const topics = new TopicRouting({
    subscriptions,
    clients,
    prepareVisibility,
    prepareMachineUse: async () => ({ canSee: () => use }),
    producers,
    epoch: 'test',
  })
  const conn = (id: string): { conn: ClientConn; sent: ServerMessage[] } => {
    const sent: ServerMessage[] = []
    const c = {
      id,
      principal: userClientPrincipal(id, asUserId('u-1'), 'admin'),
      send: (msg: ServerMessage) => sent.push(msg),
      sendStream: (msg: ServerMessage) => {
        sent.push(msg)
        return true
      },
    } as unknown as ClientConn
    clients.add(c)
    return { conn: c, sent }
  }
  return { subscriptions, clients, topics, producers, watches, conn }
}

describe('TopicRouting', () => {
  it('answers an unknown kind with unsupported and registers nothing', async () => {
    const f = fixture()
    const { conn, sent } = f.conn('c1')
    await f.topics.route(conn, { type: 'topicSubscribe', key: 'future.kind:x' as never })
    expect(sent).toEqual([{ type: 'topicClosed', key: 'future.kind:x', reason: 'unsupported' }])
    expect(f.subscriptions.keyCount).toBe(0)
  })

  it('refuses an id its kind cannot carry, like a missing key', async () => {
    const f = fixture()
    const { conn, sent } = f.conn('c1')
    await f.topics.route(conn, {
      type: 'topicSubscribe',
      key: topicKey('machine.metrics', 'local'),
    })
    expect(sent).toEqual([
      { type: 'topicClosed', key: topicKey('machine.metrics', 'local'), reason: 'refused' },
    ])
  })

  it('keeps operational checkout/process readings behind use even when metrics are visible', async () => {
    const f = fixture(false)
    const { conn, sent } = f.conn('see-only')
    await f.topics.route(conn, { type: 'topicSubscribe', key: topicKey('machine.metrics', M1) })
    for (const key of [
      topicKey('checkout.changed', checkoutTopicId(M1, '/repo')),
      topicKey('machine.processes', M1),
    ]) {
      await f.topics.route(conn, { type: 'topicSubscribe', key })
      expect(sent).toContainEqual({ type: 'topicClosed', key, reason: 'refused' })
    }
    expect(sent).toContainEqual(
      expect.objectContaining({ type: 'topicSnapshot', key: topicKey('machine.metrics', M1) }),
    )
  })

  it(`holds at most ${TOPIC_KEYS_PER_CONNECTION_MAX} keys per connection`, async () => {
    const f = fixture()
    const { conn, sent } = f.conn('c1')
    for (let i = 0; i < TOPIC_KEYS_PER_CONNECTION_MAX; i++) {
      await f.topics.route(conn, {
        type: 'topicSubscribe',
        key: topicKey('machine.condition', `m-${i}`),
      })
    }
    sent.length = 0
    const over = topicKey('machine.condition', 'm-over')
    await f.topics.route(conn, { type: 'topicSubscribe', key: over })
    expect(sent).toEqual([{ type: 'topicClosed', key: over, reason: 'refused' }])
    // A key already held is still re-snapshotted, not refused.
    await f.topics.route(conn, {
      type: 'topicSubscribe',
      key: topicKey('machine.condition', 'm-0'),
    })
    expect(sent.at(-1)).toMatchObject({
      type: 'topicSnapshot',
      key: topicKey('machine.condition', 'm-0'),
    })
  })

  it('demand follows zero-crossings only, and an internal holder counts like a client', async () => {
    const f = fixture()
    const a = f.conn('a')
    const b = f.conn('b')
    const key = topicKey('machine.metrics', M1)
    await f.topics.route(a.conn, { type: 'topicSubscribe', key })
    await f.topics.route(b.conn, { type: 'topicSubscribe', key })
    f.topics.hold('sweep', 'machine.metrics', M1)
    expect(f.watches).toEqual([{ machineId: M1, key, on: true }])
    f.topics.disconnect(a.conn)
    await f.topics.route(b.conn, { type: 'topicUnsubscribe', key })
    expect(f.watches).toHaveLength(1)
    f.topics.release('sweep', 'machine.metrics', M1)
    expect(f.watches.at(-1)).toEqual({ machineId: M1, key, on: false })
    expect(
      f.subscriptions.subscribers(topicRoutingKey({ kind: 'machine.metrics', id: M1 })),
    ).toEqual([])
  })

  it('re-sends demand on reattach for exactly the held keys of that machine', async () => {
    const f = fixture()
    const { conn } = f.conn('c1')
    await f.topics.route(conn, { type: 'topicSubscribe', key: topicKey('machine.metrics', M1) })
    await f.topics.route(conn, { type: 'topicSubscribe', key: topicKey('machine.metrics', M2) })
    f.watches.length = 0
    f.topics.machineAttached(M1)
    expect(f.watches).toEqual([{ machineId: M1, key: topicKey('machine.metrics', M1), on: true }])
  })

  it('drops publishes for a key nobody holds, and frames for internal holders never reach a socket', async () => {
    const f = fixture()
    const deliverStream = vi.spyOn(f.clients, 'deliverStream')
    f.topics.publish('machine.condition', M1, { online: false, since: null })
    f.topics.hold('sweep', 'machine.condition', M1)
    f.topics.publish('machine.condition', M1, { online: false, since: null })
    f.topics.flushNow()
    expect(deliverStream).not.toHaveBeenCalled()
  })

  it('a snapshot read from storage goes out when the read settles, and never older than an update sent meanwhile (POD-6764)', async () => {
    const f = fixture()
    const SESSION = 's-1'
    const key = topicKey('session.terminalState', SESSION)
    // A producer whose value is a row read: each read answers what is stored then.
    let stored = { controller: null, geometry: { cols: 80, rows: 24 } }
    const reads: Array<() => void> = []
    ;(f.producers as { 'session.terminalState': object })['session.terminalState'] = {
      snapshot: () =>
        new Promise((resolve) => {
          const value = stored
          reads.push(() => resolve(value))
        }),
    }
    const a = f.conn('a')
    await f.topics.route(a.conn, { type: 'topicSubscribe', key })
    // Nothing is sent before the read answers.
    expect(a.sent).toEqual([])

    // A newer value is published while the first read is still out.
    stored = { controller: null, geometry: { cols: 132, rows: 43 } }
    f.topics.publish('session.terminalState', SESSION, stored)
    f.topics.flushNow()
    reads.shift()?.()
    await new Promise((resolve) => setImmediate(resolve))
    // The stale read is not sent: the snapshot is taken again.
    expect(a.sent.filter((m) => m.type === 'topicSnapshot')).toEqual([])
    reads.shift()?.()
    await new Promise((resolve) => setImmediate(resolve))
    const snapshot = a.sent.find((m) => m.type === 'topicSnapshot')
    expect(snapshot).toMatchObject({
      key,
      position: { seq: 1 },
      payload: { geometry: { cols: 132, rows: 43 } },
    })

    // A subscriber that left while its read was out is sent nothing.
    const b = f.conn('b')
    await f.topics.route(b.conn, { type: 'topicSubscribe', key })
    await f.topics.route(b.conn, { type: 'topicUnsubscribe', key })
    reads.shift()?.()
    await new Promise((resolve) => setImmediate(resolve))
    expect(b.sent).toEqual([])
  })
})

describe('daemon topic ingress', () => {
  it('authenticates the machine embedded in a checkout key and preserves its complete address at the sink', () => {
    const f = fixture()
    const sink = vi.fn()
    const ingress = createDaemonTopicIngress({
      producers: {
        ...f.producers,
        'checkout.changed': { machineOf: (id) => parseCheckoutTopicId(id)?.machineId },
      },
      sinks: {
        'machine.metrics': vi.fn(),
        'machine.processes': vi.fn(),
        'checkout.changed': sink,
        'session.agentDetail': vi.fn(),
        'session.desktop': vi.fn(),
      },
    })
    const id = checkoutTopicId(M1, '/repo')
    ingress.onTopicPublish(M2, {
      type: 'topicPublish',
      key: topicKey('checkout.changed', id),
      payload: null,
    })
    expect(sink).not.toHaveBeenCalled()
    ingress.onTopicPublish(M1, {
      type: 'topicPublish',
      key: topicKey('checkout.changed', id),
      payload: null,
    })
    expect(sink).toHaveBeenCalledExactlyOnceWith(M1, null, id)
  })

  it('refuses a key that belongs to another machine and a payload that does not match', () => {
    const f = fixture()
    const sink = vi.fn()
    const ingress = createDaemonTopicIngress({
      producers: f.producers,
      sinks: {
        'machine.metrics': sink,
        'checkout.changed': vi.fn(),
        'session.agentDetail': vi.fn(),
        'machine.processes': vi.fn(),
        'session.desktop': vi.fn(),
      },
    })
    const sample = {
      hostname: 'h',
      sampledAt: '2026-11-08T00:00:00.000Z',
      memory: { totalBytes: 2, availableBytes: 1, swapTotalBytes: 0, swapFreeBytes: 0 },
    }
    ingress.onTopicPublish(M1, {
      type: 'topicPublish',
      key: topicKey('machine.metrics', M2),
      payload: sample,
    })
    ingress.onTopicPublish(M1, {
      type: 'topicPublish',
      key: topicKey('machine.metrics', M1),
      payload: { no: 1 },
    })
    ingress.onTopicPublish(M1, {
      type: 'topicPublish',
      key: topicKey('machine.condition', M1),
      payload: { online: true, since: null },
    })
    expect(sink).not.toHaveBeenCalled()
    ingress.onTopicPublish(M1, {
      type: 'topicPublish',
      key: topicKey('machine.metrics', M1),
      payload: sample,
    })
    expect(sink).toHaveBeenCalledWith(M1, sample, M1)
  })
})

describe('revocation', () => {
  it('closes with revoked and stops the producer when the last viewer loses sight', async () => {
    const subscriptions = new SubscriptionRegistry()
    const clients = new ClientRegistry()
    let visible = true
    const stop = vi.fn()
    const topics = new TopicRouting({
      subscriptions,
      clients,
      prepareVisibility: async () => ({ canSee: () => visible }),
      producers: {
        'machine.condition': { snapshot: () => ({ online: true, since: null }), stop },
        'machine.metrics': {},
        'account.quota': {},
        'account.usage': {},
        'account.events': {},
        'checkout.changed': {},
        'machine.processes': {},
        'session.terminalState': {},
        'session.condition': {},
        'session.activity': {},
        'session.contextUse': {},
        'session.agentState': {},
        'session.agentDetail': {},
        'session.desktop': {},
        'session.murmurLabel': {},
      },
    })
    const sent: ServerMessage[] = []
    const conn = {
      id: 'c1',
      principal: userClientPrincipal('c1', asUserId('u-1'), 'admin'),
      send: (msg: ServerMessage) => sent.push(msg),
      sendStream: (msg: ServerMessage) => sent.push(msg) > 0,
    } as unknown as ClientConn
    clients.add(conn)
    const key = topicKey('machine.condition', M1)
    await topics.route(conn, { type: 'topicSubscribe', key })
    visible = false
    await topics.revalidateSubscribers([asSubscriberId('c1')])
    expect(sent.at(-1)).toEqual({ type: 'topicClosed', key, reason: 'revoked' })
    expect(stop).toHaveBeenCalledWith(M1)
    expect(subscriptions.keyCount).toBe(0)
  })
})

describe('machine.processes session privacy', () => {
  it.each([
    'member',
    'admin',
  ] as const)('cuts snapshots and updates to the %s subscriber’s own sessions', async (role) => {
    const aliceId = asSessionId('process-alice')
    const bobId = asSessionId('process-bob')
    const missingId = asSessionId('process-missing')
    const f = fixture(
      true,
      (principal, ref) =>
        principal.kind === 'user' && ref.id === (principal.user === 'alice' ? aliceId : bobId),
    )
    const alice = f.conn('alice-conn')
    const bob = f.conn('bob-conn')
    alice.conn.principal = userClientPrincipal('alice-conn', asUserId('alice'), role)
    bob.conn.principal = userClientPrincipal('bob-conn', asUserId('bob'), role)
    const payload: TopicPayload<'machine.processes'> = {
      breakdown: {
        hostname: 'host',
        sampledAt: '2026-12-01T00:00:00.000Z',
        supported: true,
        memory: { totalBytes: 100, availableBytes: 10, swapTotalBytes: 0, swapFreeBytes: 0 },
        agents: [
          { sessionId: aliceId, bytes: 20, processCount: 1 },
          { sessionId: bobId, bytes: 30, processCount: 2 },
          { sessionId: missingId, bytes: 10, processCount: 1 },
        ],
        projects: [],
        otherBytes: 30,
      },
    }
    Object.assign(f.producers, { 'machine.processes': { snapshot: () => payload } })
    const key = topicKey('machine.processes', M1)
    const settle = async () => {
      for (let i = 0; i < 30; i++) await Promise.resolve()
    }
    const check = (sent: ServerMessage[], own: string, otherBytes: number) => {
      const frame = sent.at(-1)
      expect(frame).toHaveProperty('payload')
      const value = (frame as { payload: TopicPayload<'machine.processes'> }).payload
      expect(value.breakdown.agents.map((agent) => agent.sessionId)).toEqual([own])
      expect(value.breakdown.otherBytes).toBe(otherBytes)
      expect(payload.breakdown.agents).toHaveLength(3)
    }
    await f.topics.route(alice.conn, { type: 'topicSubscribe', key })
    await f.topics.route(bob.conn, { type: 'topicSubscribe', key })
    await settle()
    check(alice.sent, aliceId, 70)
    check(bob.sent, bobId, 60)
    f.topics.publish('machine.processes', M1, payload)
    f.topics.flushNow()
    await settle()
    check(alice.sent, aliceId, 70)
    check(bob.sent, bobId, 60)
    expect(alice.sent.at(-1)).toMatchObject({ type: 'topicUpdate' })
  })
  it.each([
    'failed read',
    'unsubscribe',
  ] as const)('never sends the unfiltered sample after %s', async (outcome) => {
    let resolve!: (value: VisibilityResolver) => void
    let reject!: (error: Error) => void
    const pending = new Promise<VisibilityResolver>((done, fail) => {
      resolve = done
      reject = fail
    })
    const f = fixture(
      true,
      () => true,
      () => pending,
    )
    const { conn, sent } = f.conn('waiting')
    const payload: TopicPayload<'machine.processes'> = {
      breakdown: {
        hostname: 'host',
        sampledAt: '2026-12-01T00:00:00.000Z',
        supported: false,
        memory: { totalBytes: 100, availableBytes: 50, swapTotalBytes: 0, swapFreeBytes: 0 },
        agents: [{ sessionId: asSessionId('private-session'), bytes: 30, processCount: 1 }],
        projects: [],
        otherBytes: 20,
      },
    }
    Object.assign(f.producers, { 'machine.processes': { snapshot: () => payload } })
    const key = topicKey('machine.processes', M1)
    await f.topics.route(conn, { type: 'topicSubscribe', key })
    expect(sent).toEqual([])
    if (outcome === 'unsubscribe') {
      await f.topics.route(conn, { type: 'topicUnsubscribe', key })
      resolve({ canSee: () => true })
    } else reject(new Error('owner read unavailable'))
    for (let i = 0; i < 30; i++) await Promise.resolve()
    if (outcome === 'unsubscribe') expect(sent).toEqual([])
    else expect(sent).toEqual([expect.objectContaining({ type: 'topicSnapshot' })])
    expect(JSON.stringify(sent)).not.toContain('private-session')
  })
})
