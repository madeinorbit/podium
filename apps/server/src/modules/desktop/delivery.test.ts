/**
 * A REAL SCREEN THROUGH THE REAL CLIENT SEND QUEUE (POD-7702).
 *
 * The Concertmaster desktop froze and lost its takeover because each topic
 * value carried the whole screen as base64 PNG: a 1280 x 800 page (218 to 294
 * KB of PNG) is charged two bytes per JSON character against the socket's
 * 256 KiB lossy budget, so every value was refused, even on an idle socket, and
 * the router closed the topic after its retries, which stopped the daemon's
 * watch and ended the takeover.
 *
 * These run the production pieces end to end on the server: the daemon ingress
 * with the kind's publish schema, the desktop producer, the topic router and
 * the client plane's OrderedClientSend with its real limits. Only the socket is
 * a stand-in, which records what it is handed and can report a backlog.
 */

import { asMachineId, asSessionId, asUserId } from '@podium/model'
import {
  type DesktopTopicPublish,
  type ServerMessage,
  SubscriptionRegistry,
  topicKey,
} from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import { userClientPrincipal } from '../../gateway/client-principal'
import { type ClientConn, ClientRegistry } from '../../gateway/client-registry'
import { OrderedClientSend } from '../../gateway/ordered-client-send'
import { CLIENT_PLANE_LIVENESS } from '../../gateway/plane-liveness'
import { createDaemonTopicIngress } from '../../gateway/topic-ingress'
import {
  TOPIC_RESEND_LIMIT,
  type TopicProducers,
  TopicRouting,
  type TopicTimers,
} from '../../gateway/topic-routing'
import type { SendSocket } from '../../gateway/ws-send'
import { DesktopService } from './service'
import { DesktopTopic } from './topic'

const SESSION = asSessionId('s-desktop-delivery')
const MACHINE = asMachineId('m-desktop-delivery')
const KEY = topicKey('session.desktop', SESSION)
/** The settled onAI sign-in page measured for POD-7702: 294,044 bytes of PNG. */
const SETTLED_PNG_BYTES = 294_044

const pngOf = (bytes: number, fill: number): string => Buffer.alloc(bytes, fill).toString('base64')

/** A socket that takes every write unless the test says it is backed up. */
function socket() {
  const written: ServerMessage[] = []
  const ws: SendSocket = {
    readyState: 1,
    bufferedAmount: 0,
    send: (data) => {
      written.push(JSON.parse(data) as ServerMessage)
      return data.length
    },
    terminate: vi.fn(),
    onDrain: () => () => {},
  }
  return { ws, written }
}

/** Timers the test fires by hand: the router's resend and rate timers. */
function manualTimers(): TopicTimers & { fire(): void } {
  let pending: Array<() => void> = []
  return {
    setTimeout: (fn) => {
      pending.push(fn)
      return fn
    },
    clearTimeout: (handle) => {
      pending = pending.filter((fn) => fn !== handle)
    },
    fire: () => {
      const due = pending
      pending = []
      for (const fn of due) fn()
    },
  }
}

function world() {
  const subscriptions = new SubscriptionRegistry()
  const clients = new ClientRegistry()
  const watches: boolean[] = []
  let clock = 0
  const timers = manualTimers()
  let topics: TopicRouting | undefined
  const desktopTopic = new DesktopTopic({
    machineOf: () => MACHINE,
    online: () => true,
    send: (_machine, frame) => watches.push(frame.on),
    publish: (id, value) => topics?.publish('session.desktop', id, value),
  })
  const producers: TopicProducers = {
    'machine.condition': {},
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
    'session.desktop': desktopTopic,
    'session.murmurLabel': {},
  }
  topics = new TopicRouting({
    subscriptions,
    clients,
    prepareVisibility: async () => ({ canSee: () => true }),
    producers,
    epoch: 'delivery',
    now: () => clock,
    timers,
  })
  const ingress = createDaemonTopicIngress({
    producers,
    sinks: {
      'session.agentDetail': () => {},
      'session.desktop': (_machine, payload, id) =>
        desktopTopic.receive(id, payload as DesktopTopicPublish),
      'checkout.changed': () => {},
      'machine.metrics': () => {},
      'machine.processes': () => {},
    },
  })
  const { ws, written } = socket()
  const sink = new OrderedClientSend(ws, CLIENT_PLANE_LIVENESS)
  const conn = {
    id: 'viewer',
    principal: userClientPrincipal('viewer', asUserId('u-1'), 'member'),
    send: sink.send,
    sendStream: sink.sendLossy,
  } as unknown as ClientConn
  clients.add(conn)
  const service = new DesktopService({
    enabled: () => true,
    isConcertmaster: async () => true,
    live: async (sessionId) => ({ sessionId, machineId: MACHINE }),
    act: async () => ({ status: 'answered', answer: { ok: true, desktop: { state: 'live' } } }),
    // The link holder's answer to `desktop.frame` is its topic's picture (POD-8123).
    picture: async (session) => desktopTopic.frame(session.sessionId),
  })
  /** The daemon publishes, past the rate interval, and the router flushes. */
  const daemonPublishes = async (payload: DesktopTopicPublish): Promise<void> => {
    clock += 1_000
    ingress.onTopicPublish(MACHINE, { type: 'topicPublish', key: KEY, payload })
    await Promise.resolve()
    topics?.flushNow()
  }
  const subscribe = async (): Promise<void> =>
    await topics?.route(conn, { type: 'topicSubscribe', key: KEY })
  const values = () =>
    written.filter(
      (msg): msg is Extract<ServerMessage, { type: 'topicSnapshot' | 'topicUpdate' }> =>
        msg.type === 'topicSnapshot' || msg.type === 'topicUpdate',
    )
  return { ws, written, sink, watches, timers, service, daemonPublishes, subscribe, values }
}

const mayDrive = async () => true

describe('the desktop through the real client send queue (POD-7702)', () => {
  it('a real screen as one topic value is refused even on an idle socket: the old shape', () => {
    const { sink } = world()
    const oldShape = {
      type: 'topicUpdate' as const,
      key: KEY,
      position: { epoch: 'e', seq: 1 },
      payload: {
        state: 'live',
        frame: { seq: 1, width: 1280, height: 800, png: pngOf(SETTLED_PNG_BYTES, 7) },
      },
    }
    expect(sink.sendLossy(oldShape as ServerMessage)).toBe(false)
  })

  it('keeps delivering state and the picture number while the screen is large, and serves the picture', async () => {
    const w = world()
    await w.subscribe()
    const loading = pngOf(218_587, 1)
    const settled = pngOf(SETTLED_PNG_BYTES, 2)
    const live = { state: 'live' as const, width: 1280, height: 800, revision: 10 }
    await w.daemonPublishes({ ...live, frame: { seq: 1, width: 1280, height: 800, png: loading } })
    await w.daemonPublishes({ ...live, frame: { seq: 2, width: 1280, height: 800, png: settled } })
    // The person takes over: the state changes, the picture does not.
    await w.daemonPublishes({
      ...live,
      takenOver: true,
      revision: 11,
      frame: { seq: 2, width: 1280, height: 800, png: settled },
    })

    expect(w.written.some((msg) => msg.type === 'topicClosed')).toBe(false)
    expect(w.watches).toEqual([true])
    const updates = w.values().filter((msg) => msg.type === 'topicUpdate')
    expect(updates.map((msg) => msg.payload)).toEqual([
      { ...live, frame: { seq: 1, width: 1280, height: 800 } },
      { ...live, frame: { seq: 2, width: 1280, height: 800 } },
      { ...live, takenOver: true, revision: 11, frame: { seq: 2, width: 1280, height: 800 } },
    ])
    for (const msg of updates) expect(JSON.stringify(msg).length).toBeLessThan(400)

    const picture = await w.service.frame(SESSION, mayDrive)
    expect(picture).toMatchObject({ seq: 2, width: 1280, height: 800 })
    expect(picture?.png).toBe(settled)
  })

  it('a value lost to a backed-up socket is re-sent as the newest, and the watch never stops', async () => {
    const w = world()
    await w.subscribe()
    const png = pngOf(SETTLED_PNG_BYTES, 3)
    const live = { state: 'live' as const, width: 1280, height: 800 }
    await w.daemonPublishes({
      ...live,
      revision: 1,
      frame: { seq: 1, width: 1280, height: 800, png },
    })
    // The socket backs up past the lossy budget: the takeover's value is refused.
    w.ws.bufferedAmount = CLIENT_PLANE_LIVENESS.lossySendBufferLimitBytes + 1
    const before = w.values().length
    await w.daemonPublishes({
      ...live,
      takenOver: true,
      revision: 2,
      frame: { seq: 1, width: 1280, height: 800, png },
    })
    expect(w.values()).toHaveLength(before)
    // It drains, and the retry carries the newest value.
    w.ws.bufferedAmount = 0
    w.timers.fire()
    const resent = w.values().at(-1)
    expect(resent?.type).toBe('topicSnapshot')
    expect(resent?.payload).toMatchObject({ takenOver: true, revision: 2, frame: { seq: 1 } })
    expect(w.watches).toEqual([true])
  })

  it('a socket that stays backed up closes the topic as transient; the re-ask resumes it with the picture', async () => {
    const w = world()
    await w.subscribe()
    const png = pngOf(SETTLED_PNG_BYTES, 4)
    const taken = {
      state: 'live' as const,
      width: 1280,
      height: 800,
      takenOver: true,
      revision: 3,
      frame: { seq: 5, width: 1280, height: 800, png },
    }
    w.ws.bufferedAmount = CLIENT_PLANE_LIVENESS.lossySendBufferLimitBytes + 1
    await w.daemonPublishes(taken)
    for (let i = 0; i < TOPIC_RESEND_LIMIT; i += 1) w.timers.fire()
    expect(w.written.at(-1)).toEqual({ type: 'topicClosed', key: KEY, reason: 'transient' })
    // The last viewer left: the daemon is told to stop watching (its takeover
    // outlives this gap, DesktopManager's TAKEOVER_GRACE_MS).
    expect(w.watches).toEqual([true, false])

    // The socket recovers; the client's heartbeat asks again.
    w.ws.bufferedAmount = 0
    await w.subscribe()
    expect(w.watches).toEqual([true, false, true])
    await w.daemonPublishes(taken)
    expect(w.values().at(-1)?.payload).toEqual({
      ...taken,
      frame: { seq: 5, width: 1280, height: 800 },
    })
    expect((await w.service.frame(SESSION, mayDrive))?.png).toBe(png)
  })
})
