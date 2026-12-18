/**
 * OPEN, THEN FOLLOW (POD-9056 acceptance 5). Today's client engine, unchanged: `TranscriptLog`
 * on the production SocketHub, over the server's client socket, on a running session. The
 * first page is the store's (`sessions.transcriptRead`); following takes the session's live
 * items after the page's newest item, by its native cursor. Every item shows once: those stored
 * before the open, the one that arrives while the page is read, and those after.
 */
import { TranscriptLog } from '@podium/client-core/conversation'
import { SocketHub, type WebSocketLike } from '@podium/client-core/socket-transport'
import { firstAdminMemberId, type SessionId, type TranscriptItem } from '@podium/model'
import {
  CAP_MACHINE_QUERIES_V1,
  CAP_SESSION_ACCESS,
  type ClientMessage,
  encode,
  type ServerMessage,
} from '@podium/protocol'
import type { RuntimeEvent } from '@podium/protocol/daemon'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionRegistry } from './live/relay'
import { attachTestClient } from './test-support/client-transport'
import { attachCommandDaemon } from './test-support/host-daemon'
import { openTestStore } from './test-support/open-test-store'
import { started } from './test-support/session-run'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** The client's socket, in process: its frames go to the server's client gateway. */
class Socket implements WebSocketLike {
  binaryType: 'blob' | 'arraybuffer' = 'arraybuffer'
  bufferedAmount = 0
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  constructor(private readonly receive: (msg: ClientMessage) => void) {}
  send(data: string | Uint8Array): void {
    if (typeof data === 'string') this.receive(JSON.parse(data) as ClientMessage)
  }
  close(): void {}
  deliver(msg: ServerMessage): void {
    this.onmessage?.({ data: encode(msg) })
  }
}

const at = (n: number) => new Date(Date.UTC(2026, 11, 18, 10, 0, n)).toISOString()
const item = (n: number): TranscriptItem => ({
  id: `item-${n}`,
  cursor: `native-${n}`,
  role: n % 2 === 0 ? 'user' : 'assistant',
  text: `item ${n}`,
  ts: at(n),
})
const itemEvent = (n: number): RuntimeEvent => ({
  t: 'item',
  item: { kind: 'complete', item: item(n) },
  at: at(n),
  provenance: 'live',
  cursor: { segmentId: 'open-follow', components: { seq: n + 1 } },
  observerGeneration: 1,
  turnEpoch: 1,
})

it('open-then-follow on a running session shows every item once', async () => {
  const store = await openTestStore(':memory:')
  const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  cleanups.push(async () => {
    await registry.dispose()
    await store.close()
  })
  const machineId = store.hostMachine!.id
  await store.machines.upsertMachine({
    id: machineId,
    name: 'Host',
    hostname: 'test',
    tokenHash: 'test',
    ownerUserId: firstAdminMemberId(),
    assignment: { server: true, agentExecution: true },
  })
  await attachCommandDaemon(registry, machineId, () => {}, [
    CAP_SESSION_ACCESS,
    CAP_MACHINE_QUERIES_V1,
  ])
  const { sessionId } = await started(
    registry,
    registry.live.sessions.createSession({ agentKind: 'codex', cwd: '/project' }),
  )
  await registry.gateway.routeDaemonFrame(machineId, {
    type: 'bind',
    sessionId,
    cmd: 'codex',
    cwd: '/project',
    agentKind: 'codex',
    geometry: { cols: 80, rows: 24 },
  })
  let next = 1
  const arrive = async (count: number) => {
    for (let n = 0; n < count; n++, next++) {
      await registry.gateway.routeDaemonFrame(machineId, {
        type: 'runtimeEvent',
        sessionId,
        deliveryId: `open-follow-${next}`,
        event: itemEvent(next),
      })
    }
  }
  // The running session already holds 30 items.
  await arrive(30)

  // The client: the production hub over the server's client socket.
  let socket!: Socket
  let clientId = ''
  const hub = new SocketHub({
    url: 'ws://open-follow.test',
    makeSocket: () => {
      socket = new Socket((msg) => {
        void registry.clientGateway.routeClientFrame(clientId, msg)
      })
      return socket
    },
  })
  cleanups.push(() => hub.dispose())
  hub.connect()
  clientId = attachTestClient(registry.clientGateway, (msg) => socket.deliver(msg))
  socket.onopen?.({})
  socket.deliver({ type: 'welcome', kindTokens: {}, clientId } as ServerMessage)

  // One item arrives while the first page is being read.
  const reader = { kind: 'user' as const, id: firstAdminMemberId() }
  let duringRead: Promise<void> | undefined
  const log = new TranscriptLog({
    sessionId: sessionId as SessionId,
    source: {
      read: async (request) => {
        const page = await registry.services.transcripts.read(request, reader)
        duringRead ??= arrive(1)
        await duringRead
        return page
      },
      subscribe: (id, since, listener) => hub.subscribeTranscript(id, since, listener),
    },
  })
  cleanups.push(() => log.dispose())
  await log.start()
  // Then 20 more while the chat is open.
  await arrive(20)

  const expected = Array.from({ length: 51 }, (_, n) => `item-${n + 1}`)
  await vi.waitFor(() => expect(log.items.map((entry) => entry.id)).toEqual(expected))
})
