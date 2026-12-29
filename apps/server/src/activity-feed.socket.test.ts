/**
 * THE ACTIVITY FEED OVER REAL SOCKETS (POD-8049): the two-member instance (a real server, real
 * logins, a fake daemon on each machine), and a `/client` WebSocket per member with that
 * member's own cookie, as a client app opens it.
 *
 * - Each member's subscribe is answered with a snapshot of the running sessions THEY may see:
 *   Alice's own, never Bob's, and the other way round (acceptance 1; sessions are private to
 *   whoever started them, MU-07).
 * - A session Alice starts afterwards reaches her feed as an update with its entry; when she
 *   kills it, the next update removes it (acceptance 3). Bob is sent neither.
 */
import {
  type AgentState,
  SessionAgentStateLive,
  type SessionId,
  savedOfAgentState,
} from '@podium/model'
import { CLIENT_WIRE_VERSION, type ServerMessage } from '@podium/protocol'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { liveDial } from './test-support/live-dial'
import { reportToServer } from './test-support/machine-reports'
import { startTwoMemberInstance, type TwoMemberInstance } from './test-support/two-member-instance'

type FeedFrame = Extract<ServerMessage, { type: `activityFeed${string}` }>

let f: TwoMemberInstance
beforeAll(async () => {
  f = await startTwoMemberInstance()
}, 60_000)
afterAll(async () => {
  await f?.close()
})

/** A request socket of the current build with this cookie, welcomed; its feed frames. */
async function connect(cookie: string) {
  const frames: FeedFrame[] = []
  const url = new URL('/client?cap=sync.http.v1', f.origin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const ws = new WebSocket(liveDial(url), { headers: { Cookie: cookie } })
  let welcomed: () => void = () => {}
  const welcome = new Promise<void>((resolve) => {
    welcomed = resolve
  })
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString()) as ServerMessage
    if (msg.type === 'welcome') welcomed()
    if (msg.type.startsWith('activityFeed')) frames.push(msg as FeedFrame)
  })
  await new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve())
    ws.on('error', reject)
  })
  ws.send(
    JSON.stringify({
      type: 'hello',
      clientId: '',
      viewport: { cols: 80, rows: 24, dpr: 1 },
      caps: ['sync.http.v1'],
      wireVersion: CLIENT_WIRE_VERSION,
    }),
  )
  await welcome
  return {
    ws,
    frames,
    async next(pred: (frame: FeedFrame) => boolean, waitMs = 10_000): Promise<FeedFrame> {
      const deadline = Date.now() + waitMs
      for (;;) {
        const found = frames.find(pred)
        if (found) return found
        if (Date.now() > deadline) {
          throw new Error(`no matching feed frame in ${JSON.stringify(frames)}`)
        }
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    },
  }
}

const idsOf = (frame: FeedFrame): string[] =>
  frame.type === 'activityFeedSnapshot' ? frame.entries.map((entry) => entry.id) : []

describe('the activity feed over real sockets (POD-8049)', () => {
  it('sends the owner the live state without request content and keeps it when the machine goes offline', async () => {
    const alice = await connect((await f.as('alice')).cookie)
    const bob = await connect((await f.as('bob')).cookie)
    try {
      for (const socket of [alice, bob]) {
        socket.ws.send(JSON.stringify({ type: 'activityFeedSubscribe' }))
        await socket.next((frame) => frame.type === 'activityFeedSnapshot')
      }
      const sessionId = f.sessions.alice
      const observedAt = new Date().toISOString()
      const state: AgentState = {
        state: 'blocked',
        since: observedAt,
        need: {
          kind: 'permission',
          summary: 'Private request',
          ask: { toolName: 'Bash', detail: 'private command' },
        },
      }
      const agent = SessionAgentStateLive.parse(savedOfAgentState(state, observedAt))
      expect(
        await reportToServer(f.handle.registry, f.machines.alice, 'sessionAgentState', {
          sessionId,
          observedAt,
          state,
        }),
      ).toBeUndefined()
      const received = async (live: boolean) => {
        const frame = await alice.next(
          (frame) =>
            frame.type === 'activityFeedUpdate' &&
            frame.changed.some(
              (entry) =>
                entry.id === sessionId && entry.live === live && entry.agent?.state === 'blocked',
            ),
        )
        if (frame.type !== 'activityFeedUpdate') throw new Error('expected an update')
        expect(frame.changed.find((entry) => entry.id === sessionId)?.agent).toEqual(agent)
      }
      await received(true)
      await f.reconnectDaemon(f.machines.alice, () => received(false))
      for (const frame of bob.frames) {
        expect(idsOf(frame)).not.toContain(sessionId)
        if (frame.type === 'activityFeedUpdate') {
          expect(frame.changed.map((entry) => entry.id)).not.toContain(sessionId)
        }
      }
    } finally {
      alice.ws.close()
      bob.ws.close()
    }
  }, 60_000)

  it('answers each member with their own running sessions, then sends a start and a stop', async () => {
    const alice = await f.as('alice')
    const bob = await f.as('bob')
    const aliceSocket = await connect(alice.cookie)
    const bobSocket = await connect(bob.cookie)
    aliceSocket.ws.send(JSON.stringify({ type: 'activityFeedSubscribe' }))
    bobSocket.ws.send(JSON.stringify({ type: 'activityFeedSubscribe' }))

    const aliceSnapshot = await aliceSocket.next((frame) => frame.type === 'activityFeedSnapshot')
    const bobSnapshot = await bobSocket.next((frame) => frame.type === 'activityFeedSnapshot')
    expect(idsOf(aliceSnapshot)).toContain(f.sessions.alice)
    expect(idsOf(aliceSnapshot)).not.toContain(f.sessions.bob)
    expect(idsOf(bobSnapshot)).toContain(f.sessions.bob)
    expect(idsOf(bobSnapshot)).not.toContain(f.sessions.alice)

    const { sessionId } = (await alice.trpc.sessions.create.mutate({
      agentKind: 'shell',
      cwd: '/repo',
      machineId: f.machines.alice,
    })) as { sessionId: SessionId }
    const started = await aliceSocket.next(
      (frame) =>
        frame.type === 'activityFeedUpdate' &&
        frame.changed.some((entry) => entry.id === sessionId),
    )
    if (started.type !== 'activityFeedUpdate' || aliceSnapshot.type !== 'activityFeedSnapshot') {
      throw new Error('unexpected frames')
    }
    expect(started.position.epoch).toBe(aliceSnapshot.position.epoch)
    expect(started.position.seq).toBeGreaterThan(aliceSnapshot.position.seq)
    expect(started.changed.find((entry) => entry.id === sessionId)?.agent).toBeNull()

    await alice.trpc.sessions.kill.mutate({ sessionId })
    await aliceSocket.next(
      (frame) => frame.type === 'activityFeedUpdate' && frame.removed.includes(sessionId),
    )
    // Bob was sent nothing about it.
    const bobNamed = bobSocket.frames.flatMap((frame) =>
      frame.type === 'activityFeedUpdate'
        ? [...frame.changed.map((entry) => entry.id), ...frame.removed]
        : [],
    )
    expect(bobNamed).not.toContain(sessionId)

    aliceSocket.ws.close()
    bobSocket.ws.close()
  }, 60_000)
})
