import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asUserId, type MachineId, SOLE_USER_ID } from '@podium/model'
import { DAEMON_WIRE_VERSION, type PeerHelloReply } from '@podium/protocol'

/**
 * The owner the legacy-binding migration stamps: the RETIRED LITERAL, matching
 * what `host-runtime.ts` passes (A2). The rows this path recovers were written
 * when the one human on the instance WAS `'user:sole'` — frozen history, and the
 * daemon is a separate process with no database to resolve a member from.
 */
const SINGLE_OPERATOR = asUserId(SOLE_USER_ID)

import { type ControlMessage, parseControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RawData } from 'ws'
import { SessionRegistry } from '../../server/src/live/relay'
import { bindFixtureMemberships } from '../../server/src/test-support/fixture-memberships'
import { assignHostMachine } from '../../server/src/test-support/host-daemon'
import { buildReport } from './build-report'
import { createDaemonConnection, type DaemonConnection } from './connection-state'
import type { DaemonContext } from './control/context'
import { dispatchControlMessage } from './control/registry'
import { releaseTestReportStores, testReportStore } from './fixtures/report-store'
import { createQueueDrainOutbox } from './queue-drain-outbox'
import { daemonRuntimeHost } from './runtime/host'
import { createRuntimeEventOutbox } from './runtime-event-outbox'

const roots: string[] = []
const helloOk: PeerHelloReply = {
  type: 'peerHelloOk',
  v: DAEMON_WIRE_VERSION,
  caps: [],
  name: 'test-machine',
}

const temp = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'podium-queue-drain-reconnect-'))
  roots.push(root)
  return root
}

afterEach(() => {
  releaseTestReportStores()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

class FakeSocket extends EventEmitter {
  readyState = 1
  private receiving = false
  private readonly pending: Array<ControlMessage | PeerHelloReply> = []

  send(_data: string): void {}

  terminate(): void {
    this.close()
  }

  close(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit('close')
  }

  message(value: ControlMessage | PeerHelloReply): void {
    if (this.receiving) {
      this.pending.push(value)
      return
    }
    this.receiving = true
    try {
      this.emit('message', Buffer.from(JSON.stringify(value)) as RawData)
    } finally {
      this.receiving = false
    }
    for (const queued of this.pending.splice(0)) this.message(queued)
  }
}

describe('queue-drain abandonment across a daemon disconnect', () => {
  /**
   * A teardown report written while the socket is down is replayed on the next
   * connection until the server acknowledges it. What the report names is the
   * message's durable row (its turn id is the row id, the message id), and a
   * report naming a durable row discards the daemon's custody, not the work
   * (POD-4795): the row stays queued for the next owner. This used to pin the
   * row ending `failed`, from when a send the daemon held was a direct turn.
   */
  it('replays after reconnect until acknowledged, and the durable row stays queued', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    bindFixtureMemberships(registry.sessionStore.users)
    const machineId: MachineId = registry.sessionStore.hostMachine!.id
    // The host machine must be enrolled for agent execution, or no session can
    // be placed on it ("no assigned and available daemon").
    await assignHostMachine(registry.sessionStore)
    const outbox = createQueueDrainOutbox(testReportStore(temp()))
    const sockets = [new FakeSocket(), new FakeSocket()]
    let socketIndex = 0
    let activeSocket: FakeSocket | undefined
    let retry: (() => void) | undefined
    let serverSend: ((message: ControlMessage) => void) | undefined
    let connection: DaemonConnection | undefined
    const pendingWork: Promise<unknown>[] = []
    const track = (work: Promise<unknown>): void => {
      pendingWork.push(work)
    }
    // Production send is synchronous: it puts the frame on the wire and returns.
    // The fixture *is* the server, so capture attach/route completions here and
    // await them before observing durable effects — do not await inside send.
    const settled = async (): Promise<void> => {
      while (pendingWork.length > 0) {
        await Promise.all(pendingWork.splice(0))
      }
    }

    try {
      connection = createDaemonConnection({
        options: {
          serverUrl: 'ws://server',
          identityDir: temp(),
          reconnectTimers: {
            setTimeout: (fn) => {
              retry = fn
              return fn
            },
            clearTimeout: vi.fn(),
          },
        },
        build: buildReport(process.env, undefined),
        machineId,
        identity: { token: 'machine-token' },
        queueDrainOutbox: outbox,
        runtimeEventOutbox: createRuntimeEventOutbox(testReportStore(temp())),
        receiveApplicationFrame: (raw) => {
          const message = parseControlMessage(raw.toString())
          if (message.type === 'runtimeQueueDrainAbandonedAck') {
            dispatchControlMessage(
              {
                acknowledgeQueueDrainReport: (reportId) =>
                  connection?.acknowledgeQueueDrainReport(reportId),
              } as DaemonContext,
              message,
            )
          }
        },
        sendApplicationFrame: (_socket, message) => {
          track(registry.gateway.routeDaemonFrame(machineId, message))
          return true
        },
        onConnected: () => {
          const socket = activeSocket
          if (!socket) throw new Error('connected without an active socket')
          serverSend = (message) => socket.message(message)
          track(registry.gateway.attachDaemon(machineId, serverSend))
        },
        onTerminal: vi.fn(),
        openSocket: () => {
          const socket = sockets[socketIndex++]
          if (!socket) throw new Error('unexpected reconnect')
          activeSocket = socket
          return socket
        },
      })

      const started = connection.start()
      sockets[0]?.emit('open')
      sockets[0]?.message(helloOk)
      await started
      await settled()

      const { sessionId } = await registry.live.sessions.createSession({
        agentKind: 'claude-code',
        cwd: '/repo',
      })
      track(
        registry.gateway.routeDaemonFrame(machineId, {
          type: 'bind',
          sessionId,
          cmd: 'claude',
          cwd: '/repo',
          agentKind: 'claude-code',
          geometry: { cols: 80, rows: 24 },
        }),
      )
      await settled()
      const sent = await registry.services.messages.send(
        registry.live.sessions.serverWriter,
        {
          kind: 'system',
          name: 'test-mail',
          attribution: {
            actor: { kind: 'system', job: 'test-mail' },
            onBehalfOf: null,
          },
        },
        {
          to: { kind: 'session', id: sessionId },
          body: 'lost while the daemon socket is down',
          urgency: 'next-turn',
        },
      )
      // Handed on as a durable row the daemon holds in custody.
      expect(sent.message.deliveryStatus).toBe('dispatched')

      if (serverSend) registry.gateway.detachDaemon(machineId, serverSend)
      sockets[0]?.close()
      // Abandonment goes out on the daemon's own full send (`ctx.send`), never
      // through the driver's narrowed port (POD-4785).
      daemonRuntimeHost(
        {
          send: (message: unknown) => connection?.send(message as never),
        } as unknown as DaemonContext,
        () => {},
      ).onDrainAbandoned?.({
        sessionId,
        turns: [{ id: sent.message.id, text: sent.message.body, origin: 'mail' }],
        reason: 'teardown',
      })
      expect(outbox.pending()).toHaveLength(1)
      expect(
        (await registry.sessionStore.messages.getMessage(sent.message.id))?.deliveryStatus,
      ).toBe('dispatched')

      if (!retry) throw new Error('disconnect did not schedule reconnect')
      retry()
      sockets[1]?.emit('open')
      sockets[1]?.message(helloOk)
      await settled()

      // The replay reached the server and was acknowledged, so the outbox is
      // empty; the durable row is untouched and still queued.
      expect(outbox.pending()).toEqual([])
      expect(await registry.sessionStore.messages.getMessage(sent.message.id)).toMatchObject({
        deliveryStatus: 'dispatched',
        deadLetteredAt: null,
      })
      expect(await registry.live.sessions.hasQueuedMessage(sessionId, sent.message.id)).toBe(true)
    } finally {
      if (serverSend) registry.gateway.detachDaemon(machineId, serverSend)
      await connection?.close()
      await registry.dispose()
    }
  })
})
