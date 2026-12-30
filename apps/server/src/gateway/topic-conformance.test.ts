/**
 * The D25 conformance suite, run for every declared topic kind, plus the
 * POD-5800 acceptance checks that need the whole chain (client hub, server
 * routing, fake daemon). The harness is `test-support/topic-conformance.ts`.
 */

import {
  CAP_TOPICS_V1,
  checkoutTopicId,
  TOPIC_KIND_NAMES,
  type TopicKind,
  topicKey,
} from '@podium/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createTopicWorld,
  describeTopicConformance,
  holdTopic,
  MACHINE,
  OTHER_MACHINE,
  OTHER_SESSION,
  OTHER_USER,
  SAMPLE_INTERVAL_MS,
  SESSION,
  settle,
  type TopicConformanceCase,
  type TopicWorld,
  USER,
} from '../test-support/topic-conformance'
import { userClientPrincipal } from './client-principal'
import type { ClientConn } from './client-registry'

const VALUE_CASES = [
  {
    kind: 'session.agentDetail',
    id: SESSION,
    hiddenId: OTHER_SESSION,
    revocable: true,
    prepare: async (world) => await world.attachDaemon(),
    produce: async (world) => {
      world.daemon.sample()
      await settle()
    },
    describeValue: (value) => value.line ?? '',
  } satisfies TopicConformanceCase<'session.agentDetail'>,
  {
    kind: 'session.contextUse',
    id: SESSION,
    hiddenId: OTHER_SESSION,
    revocable: true,
    prepare: async (world) => {
      await world.attachDaemon()
      await world.activity.produce()
    },
    produce: async (world) => {
      await world.activity.produce()
      await settle()
    },
    describeValue: (value) => `${value.percent}@${value.measuredAt}`,
  } satisfies TopicConformanceCase<'session.contextUse'>,
  {
    kind: 'session.agentState',
    id: SESSION,
    hiddenId: OTHER_SESSION,
    revocable: true,
    prepare: async (world) => {
      await world.attachDaemon()
      await world.activity.produce()
    },
    produce: async (world) => {
      await world.activity.produce()
      await settle()
    },
    describeValue: (value) => `${value.state}@${value.since}`,
  } satisfies TopicConformanceCase<'session.agentState'>,
  {
    kind: 'checkout.changed',
    id: checkoutTopicId(MACHINE, '/checkout'),
    hiddenId: checkoutTopicId(OTHER_MACHINE, '/checkout'),
    revocable: true,
    prepare: async (world) => await world.attachDaemon(),
    produce: async (world) => {
      world.daemon.sample()
      await settle()
    },
    describeValue: () => 'changed',
  } satisfies TopicConformanceCase<'checkout.changed'>,
  {
    kind: 'machine.processes',
    id: MACHINE,
    hiddenId: OTHER_MACHINE,
    revocable: true,
    prepare: async (world) => await world.attachDaemon(),
    produce: async (world) => {
      world.daemon.sample()
      await settle()
    },
    describeValue: (value) => value.breakdown.sampledAt,
  } satisfies TopicConformanceCase<'machine.processes'>,
  {
    kind: 'machine.metrics',
    id: MACHINE,
    hiddenId: OTHER_MACHINE,
    revocable: true,
    prepare: async (world) => await world.attachDaemon(),
    produce: async (world) => {
      world.daemon.sample()
      await settle()
    },
    describeValue: (value) => value.sampledAt,
  } satisfies TopicConformanceCase<'machine.metrics'>,
  {
    kind: 'machine.condition',
    id: MACHINE,
    hiddenId: OTHER_MACHINE,
    revocable: true,
    prepare: async (world) => await world.attachDaemon(),
    produce: async (world) => {
      await world.detachDaemon()
      await world.attachDaemon()
    },
    describeValue: (value) => `${value.online}@${value.since}`,
  } satisfies TopicConformanceCase<'machine.condition'>,
  {
    // POD-5798: saved plan quota and the separate usage harvest. The account is
    // the principal's own, so a grant change cannot revoke it.
    kind: 'account.quota',
    id: USER,
    hiddenId: OTHER_USER,
    revocable: false,
    prepare: async () => {},
    produce: async (world) => {
      await world.quota.produce()
      await settle()
    },
    describeValue: (value) =>
      value.machines.map((m) => m.agents.map((a) => a.windows[0]?.usedPercent).join()).join(),
  } satisfies TopicConformanceCase<'account.quota'>,
  {
    // POD-5798: token usage, harvested only while a usage reader holds it.
    kind: 'account.usage',
    id: USER,
    hiddenId: OTHER_USER,
    revocable: false,
    prepare: async () => {},
    produce: async (world) => {
      await world.usage.produce()
      await settle()
    },
    describeValue: (value) => value?.sampledAt ?? 'none',
  } satisfies TopicConformanceCase<'account.usage'>,
  {
    // POD-6764: who controls a session's terminal, and at what size.
    kind: 'session.terminalState',
    id: SESSION,
    hiddenId: OTHER_SESSION,
    revocable: true,
    prepare: async () => {},
    produce: async (world) => {
      await world.session.produce('session.terminalState')
      await settle()
    },
    describeValue: (value) => `${value.controller}@${value.geometry.cols}x${value.geometry.rows}`,
  } satisfies TopicConformanceCase<'session.terminalState'>,
  {
    // POD-6764: gated requests and context use.
    kind: 'session.condition',
    id: SESSION,
    hiddenId: OTHER_SESSION,
    revocable: true,
    prepare: async () => {},
    produce: async (world) => {
      await world.session.produce('session.condition')
      await settle()
    },
    describeValue: (value) => `${value.requestsGated}/${value.contextUsagePercent}`,
  } satisfies TopicConformanceCase<'session.condition'>,
  {
    // POD-8050: the saved reading of the session's terminal activity, live while its machine is.
    kind: 'session.activity',
    id: SESSION,
    hiddenId: OTHER_SESSION,
    revocable: true,
    prepare: async (world) => {
      await world.attachDaemon()
      await world.activity.produce()
    },
    produce: async (world) => {
      await world.activity.produce()
      await settle()
    },
    describeValue: (value) => `${value.busy}/${value.lastInputAt}`,
  } satisfies TopicConformanceCase<'session.activity'>,
  {
    // POD-7526: a Concertmaster's desktop, sampled by the session's machine.
    kind: 'session.desktop',
    id: SESSION,
    hiddenId: OTHER_SESSION,
    revocable: true,
    prepare: async (world) => await world.attachDaemon(),
    produce: async (world) => {
      world.daemon.sample()
      await settle()
    },
    describeValue: (value) => (value.frame ? `frame-${value.frame.seq}` : value.state),
  } satisfies TopicConformanceCase<'session.desktop'>,
  {
    // POD-7528: a Concertmaster's activity label for the call in flight.
    kind: 'session.murmurLabel',
    id: SESSION,
    hiddenId: OTHER_SESSION,
    revocable: true,
    prepare: async () => {},
    produce: async (world) => {
      await world.murmur.produce()
      await settle()
    },
    describeValue: (value) => value?.label ?? 'none',
  } satisfies TopicConformanceCase<'session.murmurLabel'>,
] as const

for (const c of VALUE_CASES) describeTopicConformance(c as TopicConformanceCase<TopicKind>)

describe('topic conformance: account.quota acceptance (POD-5798)', () => {
  let world: TopicWorld
  beforeEach(async () => {
    vi.useFakeTimers()
    world = await createTopicWorld()
  })
  afterEach(() => {
    world.dispose()
    vi.useRealTimers()
  })

  it('a quota change reaches the holder within the rate; held quota has no sampling timer', async () => {
    const client = await world.client()
    const key = topicKey('account.quota', USER)
    const held = holdTopic(client, 'account.quota', USER)
    await settle()
    // The first holder starts a live pass at once: the value follows the snapshot.
    const first = held.states.at(-1)
    expect(first?.status).toBe('value')
    const updates = client.frames('topicUpdate', key).length
    await vi.advanceTimersByTimeAsync(1_000)
    await world.quota.produce()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(client.frames('topicUpdate', key).length).toBe(updates + 1)
    // Only the machines in this account's custody.
    const last = held.states.at(-1)
    expect(last?.status === 'value' && last.value.machines.map((m) => m.machineId)).toEqual([
      MACHINE,
    ])
    // Holding quota harvests no usage: that is its own key.
    expect(world.usage.harvests).toBe(0)

    // Saved quota does no work just because a client app stays open.
    const samplesHeld = world.quota.samples
    await vi.advanceTimersByTimeAsync(60_000)
    expect(world.quota.samples).toBe(samplesHeld)

    held.release()
    await settle()
    expect(world.quota.topic.holders).toBe(0)
    const samplesReleased = world.quota.samples
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(world.quota.samples).toBe(samplesReleased)
  })

  it('harvests usage only while a usage reader holds account.usage', async () => {
    const client = await world.client()
    holdTopic(client, 'account.quota', USER)
    await settle()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    // App-lifetime quota, no usage reader mounted: no harvest at all.
    expect(world.usage.harvests).toBe(0)
    const usage = holdTopic(client, 'account.usage', USER)
    await settle()
    expect(world.usage.harvests).toBe(1)
    expect(usage.states.at(-1)).toMatchObject({
      status: 'value',
      value: { hostname: 'conformance.local' },
    })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(world.usage.harvests).toBe(2)
    usage.release()
    await settle()
    const released = world.usage.harvests
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(world.usage.harvests).toBe(released)
  })

  it('an identical reading is not sent again', async () => {
    const client = await world.client()
    const key = topicKey('account.quota', USER)
    holdTopic(client, 'account.quota', USER)
    await settle()
    await vi.advanceTimersByTimeAsync(1_000)
    const updates = client.frames('topicUpdate', key).length
    await world.quota.topic.pass()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(client.frames('topicUpdate', key).length).toBe(updates)
  })
})

/** The event style has no value to coalesce or go unknown; its own cases. */
const EVENT_KINDS: readonly TopicKind[] = ['account.events']

describe('topic conformance: totality (D17)', () => {
  it('every declared kind has a conformance run', () => {
    const covered = new Set<TopicKind>([...VALUE_CASES.map((c) => c.kind), ...EVENT_KINDS])
    expect([...covered].sort()).toEqual([...TOPIC_KIND_NAMES].sort())
  })
})

describe('topic conformance: account.events (event style)', () => {
  let world: TopicWorld
  beforeEach(async () => {
    vi.useFakeTimers()
    world = await createTopicWorld()
  })
  afterEach(() => {
    world.dispose()
    vi.useRealTimers()
  })

  it('a topics client holds its own account.events after welcome and gets a snapshot ack', async () => {
    const client = await world.client()
    await settle()
    const key = topicKey('account.events', USER)
    expect(client.frames('topicSnapshot', key)).toHaveLength(1)
    expect(world.subscriptions.subscribers(`topic:account.events:${USER}` as never)).toHaveLength(1)
  })

  it('a notice reaches the holder on the topic, through the handler of the frame it replaces', async () => {
    const client = await world.client()
    await settle()
    const attention = vi.fn()
    client.hub.on('attention', attention)
    const conn = client.conn()!
    world.clients.deliverAccountEvent(conn, {
      type: 'attentionEvent',
      sessionId: 's-1' as never,
      title: 'Needs you',
      body: 'Waiting',
    })
    expect(client.frames('topicEvent', topicKey('account.events', USER))).toHaveLength(1)
    expect(client.frames('attentionEvent')).toHaveLength(0)
    await settle()
    expect(attention).toHaveBeenCalledWith({
      sessionId: 's-1',
      title: 'Needs you',
      body: 'Waiting',
    })
  })

  it('a connection that does not hold the key gets the pre-topics frame (fallback)', async () => {
    const sent: unknown[] = []
    const legacy = {
      id: 'legacy',
      principal: userClientPrincipal('legacy', USER, 'admin'),
      send: (msg: unknown) => sent.push(msg),
    } as unknown as ClientConn
    world.clients.add(legacy)
    world.clients.deliverAccountEvent(legacy, { type: 'setLogLevel', level: 'debug' })
    expect(sent).toEqual([{ type: 'setLogLevel', level: 'debug' }])
  })

  it("refuses another account's events like a missing key", async () => {
    const client = await world.client()
    const other = holdTopic(client, 'account.events', OTHER_USER)
    await settle()
    expect(other.states.at(-1)).toMatchObject({ status: 'closed', reason: 'refused' })
    expect(
      world.subscriptions.subscribers(`topic:account.events:${OTHER_USER}` as never),
    ).toHaveLength(0)
  })
})

describe('POD-5800 acceptance across the chain', () => {
  let world: TopicWorld
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    world?.dispose()
    vi.useRealTimers()
  })

  it('session.agentDetail drops even a pending update when the machine disconnects', async () => {
    world = await createTopicWorld()
    await world.attachDaemon()
    const held = holdTopic(await world.client(), 'session.agentDetail', SESSION)
    await settle()
    expect(held.states.at(-1)?.status).toBe('value')
    world.daemon.sample()
    await settle()
    await world.detachDaemon()
    await settle()
    expect(held.states.at(-1)?.status).toBe('unknown')
    await vi.advanceTimersByTimeAsync(2000)
    expect(held.states.at(-1)?.status).toBe('unknown')
    const next = holdTopic(await world.client(), 'session.agentDetail', SESSION)
    await settle()
    expect(next.states.at(-1)?.status).toBe('unknown')
  })

  it('with no subscriber a capable daemon sends no host-metric frames during a full sampling interval', async () => {
    world = await createTopicWorld()
    await world.attachDaemon()
    await world.client()
    const before = world.daemon.samples
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS * 3)
    expect(world.daemon.samples).toBe(before)
    expect(world.daemon.watches).toEqual([])
  })

  it('a daemon without topics keeps the old path, and topic subscribers are served from it', async () => {
    world = await createTopicWorld({ daemonTopics: false })
    await world.attachDaemon()
    const client = await world.client()
    const held = holdTopic(client, 'machine.metrics', MACHINE)
    await settle()
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS * 2)
    // No demand is sent to a daemon that cannot read it …
    expect(world.daemon.watches).toEqual([])
    // … it samples on its own, and the subscriber still gets the value.
    expect(world.daemon.samples).toBeGreaterThanOrEqual(2)
    expect(held.states.at(-1)?.status).toBe('value')
  })

  it('a client without topics.v1 still gets the hostMetricsChanged broadcast', async () => {
    world = await createTopicWorld({ daemonTopics: false })
    const sent: unknown[] = []
    world.clients.add({
      id: 'legacy-client',
      principal: userClientPrincipal('legacy-client', USER, 'admin'),
      send: (msg: unknown) => sent.push(msg),
      caps: new Set<string>(),
    } as unknown as ClientConn)
    await world.attachDaemon()
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS)
    expect(sent.some((msg) => (msg as { type: string }).type === 'hostMetricsChanged')).toBe(true)
    // A topics client in the same world never gets it.
    const client = await world.client()
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS)
    expect(client.frames('hostMetricsChanged')).toEqual([])
    expect(client.conn()?.caps.has(CAP_TOPICS_V1)).toBe(true)
  })

  it('a machine going offline or online reaches a subscribed client within 1 s', async () => {
    world = await createTopicWorld()
    await world.attachDaemon()
    const client = await world.client()
    const held = holdTopic(client, 'machine.condition', MACHINE)
    await settle()
    expect(held.states.at(-1)).toMatchObject({ status: 'value', value: { online: true } })
    await world.detachDaemon()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(held.states.at(-1)).toMatchObject({ status: 'value', value: { online: false } })
    // Right after: the rate rule holds the next change, but never past 1 s.
    await world.attachDaemon()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(held.states.at(-1)).toMatchObject({ status: 'value', value: { online: true } })
  })

  it('a freshly started client shows unknown until the snapshot, never a stale value', async () => {
    world = await createTopicWorld()
    await world.attachDaemon()
    const client = await world.client()
    const states: string[] = []
    client.hub.subscribeTopic('machine.condition', MACHINE, {
      onState: (state) => states.push(state.status),
    })
    expect(states).toEqual(['pending'])
    await settle()
    expect(states).toEqual(['pending', 'value'])
  })

  it('releasing topic keys first means presence forgetting the subscriber cannot strand a sampler', async () => {
    world = await createTopicWorld()
    await world.attachDaemon()
    const client = await world.client()
    holdTopic(client, 'machine.metrics', MACHINE)
    await settle()
    expect(world.daemon.watching).toBe(1)
    const conn = client.conn()!
    // The mux order: topics.disconnect, then presence's dropSubscriber.
    world.topics.disconnect(conn)
    world.subscriptions.dropSubscriber(conn.id as never)
    await settle()
    expect(world.daemon.watching).toBe(0)
  })
})
