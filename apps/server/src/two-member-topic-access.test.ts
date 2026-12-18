/**
 * A MEMBER'S LIVE TOPICS FOLLOW THEIR ACCESS (POD-6947), ACROSS TWO SOCKETS (POD-7768).
 *
 * Bob holds `machine.processes` (a `machine.use` kind) for machines Alice
 * holds custody of, on a production SocketHub over the real `/client` socket
 * and a production FeedSocket over the real `/feed` socket, with the production
 * feed sink in front of it. The server is two processes: the main one, and its
 * Sync child that `/feed` is relayed to (POD-7767). Alice gives and takes
 * `use`, and a machine's custody goes. A grant re-admits a key the server
 * refused: the feed socket says the access moved, and the request socket asks
 * again. Losing `use` closes the key `revoked` on the request socket. The
 * server keeps no refusals: the client asks again, and the server decides as it
 * always does.
 *
 * The two sockets' frames can arrive in either order. The forced-order cases
 * hold one socket’s incoming frames until the other socket’s frame was taken,
 * and check the same end state both ways.
 *
 * Each case uses its own machine, so the cases do not depend on their order.
 */

import { FeedSink } from '@podium/client-core/replica/feed'
import {
  FeedSocket,
  feedSocketUrl,
  SocketHub,
  type TopicState,
  type WebSocketLike,
} from '@podium/client-core/socket-transport'
import { asMachineId, type MachineId } from '@podium/model'
import { CLIENT_WIRE_VERSION } from '@podium/protocol'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { liveDial } from './test-support/live-dial'
import { startTwoMemberInstance, type TwoMemberInstance } from './test-support/two-member-instance'

/** No checkouts: nothing but the access row moves when `use` is given or taken. */
const GRANTED = asMachineId('machine-granted-later')
const TAKEN = asMachineId('machine-use-taken')
/** Alice's custody of it ends while Bob holds `use`: his grant becomes inert. */
const RELEASED = asMachineId('machine-custody-released')
/** One machine per forced order (POD-7768). */
const GRANTED_FEED_FIRST = asMachineId('machine-granted-feed-first')
const GRANTED_CLIENT_FIRST = asMachineId('machine-granted-client-first')
const TAKEN_FEED_FIRST = asMachineId('machine-taken-feed-first')
const TAKEN_CLIENT_FIRST = asMachineId('machine-taken-client-first')
const MACHINES = [
  GRANTED,
  TAKEN,
  RELEASED,
  GRANTED_FEED_FIRST,
  GRANTED_CLIENT_FIRST,
  TAKEN_FEED_FIRST,
  TAKEN_CLIENT_FIRST,
]

type Path = 'client' | 'feed'

/** Holds one socket’s incoming frames while a case forces an order. */
class Gate {
  private held: (() => void)[] | null = null
  pass(deliver: () => void): void {
    if (this.held) this.held.push(deliver)
    else deliver()
  }
  hold(): void {
    this.held = []
  }
  release(): void {
    const held = this.held ?? []
    this.held = null
    for (const deliver of held) deliver()
  }
}

let f: TwoMemberInstance
let hub: SocketHub
let feedSocket: FeedSocket | undefined
const sockets: Record<Path, number> = { client: 0, feed: 0 }
const gates: Record<Path, Gate> = { client: new Gate(), feed: new Gate() }
/** Access moves the feed sink announced: each is a feed frame the client took. */
let accessMoves = 0

beforeAll(async () => {
  f = await startTwoMemberInstance({ syncChild: true })
  for (const id of MACHINES) {
    await f.handle.registry.sessionStore.machines.upsertMachine({
      id,
      name: id,
      hostname: id,
      tokenHash: `${id}-token`,
      ownerUserId: f.members.alice.id,
      assignment: { server: false, agentExecution: true },
    })
  }
  const { cookie } = await f.as('bob')
  // The production sink, over a replica that only takes frames: what it
  // decides about an access move is the code under test.
  const replica = {
    posture: 'live',
    cursor: null,
    connect: () => {},
    transportDisconnected: () => {},
    requestRebootstrap: () => {},
    observeKindTokens: () => {},
    receive: () => {},
  }
  const sink = new FeedSink({ replica: replica as never })
  sink.onAccessMoved(() => {
    accessMoves += 1
  })
  /** The real socket, with the case's gate between the network and the client. */
  const makeSocket = (url: string): WebSocketLike => {
    const path: Path = new URL(url).pathname === '/feed' ? 'feed' : 'client'
    sockets[path] += 1
    const ws = new WebSocket(liveDial(url), { headers: { cookie } })
    const socket: WebSocketLike = {
      get binaryType() {
        return ws.binaryType === 'arraybuffer' ? 'arraybuffer' : 'blob'
      },
      set binaryType(type) {
        if (type === 'arraybuffer') ws.binaryType = 'arraybuffer'
      },
      get bufferedAmount() {
        return ws.bufferedAmount
      },
      send: (data) => ws.send(data),
      close: () => ws.close(),
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
    }
    ws.onopen = (ev) => socket.onopen?.(ev)
    ws.onerror = (ev) => socket.onerror?.(ev)
    ws.onclose = (ev) => {
      frames.push(`${path} close ${ev.code} ${ev.reason}`)
      socket.onclose?.(ev)
    }
    ws.onmessage = (ev) => {
      frames.push(`${path} ${String(ev.data).slice(0, 160)}`)
      gates[path].pass(() => socket.onmessage?.({ data: ev.data }))
    }
    return socket
  }
  const url = `${f.origin.replace(/^http/, 'ws')}/client?v=${CLIENT_WIRE_VERSION}`
  hub = new SocketHub({
    url,
    feedSubscription: true,
    onAccessMoved: (listener) => sink.onAccessMoved(listener),
    makeSocket,
    companion: (reports) => {
      feedSocket = new FeedSocket({
        url: feedSocketUrl(url),
        sink,
        makeSocket,
        onLink: reports.link,
        onSkew: reports.skew,
      })
      return feedSocket
    },
  })
  hub.connect()
  const deadline = Date.now() + 10_000
  while (!hub.connected || feedSocket?.connected !== true) {
    if (Date.now() > deadline) throw new Error(`Bob’s sockets never opened: ${dump()}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}, 120_000)

afterAll(async () => {
  hub?.dispose()
  await f?.close()
})

// biome-ignore lint/suspicious/noExplicitAny: tRPC procedures addressed by one loose handle
const alice = async (): Promise<any> => (await f.as('alice')).trpc

/** Hold the machine's processes as Bob, recording every state the holder hears. */
function hold(machine: MachineId): TopicState[] {
  const states: TopicState[] = []
  hub.subscribeTopic('machine.processes', machine, { onState: (state) => states.push(state) })
  return states
}

const frames: string[] = []
const dump = (): string =>
  JSON.stringify({
    connected: hub.connected,
    feedConnected: feedSocket?.connected,
    sockets,
    accessMoves,
    health: hub.connectionHealth(),
    frames: frames.slice(-12),
  })
async function until(pred: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!pred()) {
    if (Date.now() > deadline) {
      throw new Error(
        `timed out: ${dump()} ${JSON.stringify(
          MACHINES.map((m) => hub.topicState('machine.processes', m)),
        )}`,
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
const status = (machine: MachineId) => hub.topicState('machine.processes', machine)?.status
/** Admitted: the server answered with a snapshot (a value, or an honest unknown). */
const admitted = (machine: MachineId) => ['value', 'unknown'].includes(status(machine) ?? '')
const heard = (states: readonly TopicState[], reason: string) =>
  states.some((state) => state.status === 'closed' && state.reason === reason)

const shareUse = async (machine: MachineId) =>
  await (await alice()).machines.share.mutate({
    id: machine,
    grantee: f.members.bob.id,
    verb: 'use',
    acknowledgeSharedMachine: true,
  })

describe('live topics follow the member’s access, told on the feed socket', () => {
  it('a use grant re-admits a key the server refused', async () => {
    const states = hold(GRANTED)
    await until(() => heard(states, 'refused'))
    await shareUse(GRANTED)
    await until(() => admitted(GRANTED))
    expect(sockets).toEqual({ client: 1, feed: 1 })
  })

  it('taking use away on a machine with no checkouts closes the key revoked', async () => {
    await shareUse(TAKEN)
    const states = hold(TAKEN)
    await until(() => admitted(TAKEN))
    await (await alice()).machines.unshare.mutate({
      id: TAKEN,
      grantee: f.members.bob.id,
      verb: 'use',
    })
    await until(() => heard(states, 'revoked'))
    // Asked once more on the same access move, it stays closed: not admitted.
    expect(status(TAKEN)).toBe('closed')
    expect(sockets).toEqual({ client: 1, feed: 1 })
  })

  it('custody released while the member holds use closes the key revoked', async () => {
    await shareUse(RELEASED)
    const states = hold(RELEASED)
    await until(() => admitted(RELEASED))
    await f.handle.registry.sessionStore.machines.setMachineOwner(RELEASED, null)
    await until(() => heard(states, 'revoked'))
    expect(status(RELEASED)).toBe('closed')
    expect(sockets).toEqual({ client: 1, feed: 1 })
  })
})

const unshareUse = async (machine: MachineId) =>
  await (await alice()).machines.unshare.mutate({
    id: machine,
    grantee: f.members.bob.id,
    verb: 'use',
  })

/** Let the network deliver while one socket is held: what arrives meanwhile is ordered first. */
const settle = async (ms = 400) => await new Promise((resolve) => setTimeout(resolve, ms))

describe('either socket’s frame first, the same end state (POD-7768)', () => {
  it('a grant, the feed socket’s access move first: re-admitted once the request socket answers', async () => {
    const states = hold(GRANTED_FEED_FIRST)
    await until(() => heard(states, 'refused'))
    const before = accessMoves
    gates.client.hold()
    try {
      await shareUse(GRANTED_FEED_FIRST)
      await until(() => accessMoves > before)
      expect(status(GRANTED_FEED_FIRST)).toBe('closed')
    } finally {
      gates.client.release()
    }
    await until(() => admitted(GRANTED_FEED_FIRST))
    expect(sockets).toEqual({ client: 1, feed: 1 })
  })

  it('a grant, the request socket’s frames first: still refused until the feed socket tells, then re-admitted', async () => {
    const states = hold(GRANTED_CLIENT_FIRST)
    await until(() => heard(states, 'refused'))
    const before = accessMoves
    gates.feed.hold()
    try {
      await shareUse(GRANTED_CLIENT_FIRST)
      await settle()
      // Nothing on the request socket admits it: the access move is the feed socket’s.
      expect(accessMoves).toBe(before)
      expect(status(GRANTED_CLIENT_FIRST)).toBe('closed')
    } finally {
      gates.feed.release()
    }
    await until(() => accessMoves > before)
    await until(() => admitted(GRANTED_CLIENT_FIRST))
    expect(sockets).toEqual({ client: 1, feed: 1 })
  })

  it('a withdrawal, the feed socket’s access move first: closed revoked when the request socket’s close lands', async () => {
    await shareUse(TAKEN_FEED_FIRST)
    const states = hold(TAKEN_FEED_FIRST)
    await until(() => admitted(TAKEN_FEED_FIRST))
    const before = accessMoves
    gates.client.hold()
    try {
      await unshareUse(TAKEN_FEED_FIRST)
      await until(() => accessMoves > before)
      // The access move alone asks nothing again for a key that is still open.
      expect(admitted(TAKEN_FEED_FIRST)).toBe(true)
    } finally {
      gates.client.release()
    }
    await until(() => heard(states, 'revoked'))
    await settle()
    expect(status(TAKEN_FEED_FIRST)).toBe('closed')
    expect(sockets).toEqual({ client: 1, feed: 1 })
  })

  it('a withdrawal, the request socket’s close first: the late access move asks again and it stays closed', async () => {
    await shareUse(TAKEN_CLIENT_FIRST)
    const states = hold(TAKEN_CLIENT_FIRST)
    await until(() => admitted(TAKEN_CLIENT_FIRST))
    const before = accessMoves
    gates.feed.hold()
    try {
      await unshareUse(TAKEN_CLIENT_FIRST)
      await until(() => heard(states, 'revoked'))
      expect(accessMoves).toBe(before)
    } finally {
      gates.feed.release()
    }
    await until(() => accessMoves > before)
    await settle()
    expect(status(TAKEN_CLIENT_FIRST)).toBe('closed')
    expect(admitted(TAKEN_CLIENT_FIRST)).toBe(false)
    expect(sockets).toEqual({ client: 1, feed: 1 })
  })
})
