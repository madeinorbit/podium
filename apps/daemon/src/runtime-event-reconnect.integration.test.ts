import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InProgressText, type TextDelta } from '@podium/harness/driver/host'
import { asSessionId, type MachineId, type SessionId } from '@podium/model'
import type { TurnPreviewMessage } from '@podium/protocol'
import { DAEMON_WIRE_VERSION, type PeerHelloReply } from '@podium/protocol'
import {
  CAP_CONTEXT_OBSERVATION_V1,
  type ControlMessage,
  type DaemonMessage,
  parseControlMessage,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RawData } from 'ws'
import type { DaemonControlPeer } from '../../server/src/gateway/daemon-ports'
import { SessionRegistry } from '../../server/src/live/relay'
import { bindFixtureMemberships } from '../../server/src/test-support/fixture-memberships'
import { assignHostMachine, attachCommandDaemon } from '../../server/src/test-support/host-daemon'
import { runStarted } from '../../server/src/test-support/session-run'
import { buildReport } from './build-report'
import { createDaemonConnection, type DaemonConnection } from './connection-state'
import { releaseTestReportStores, testReportStore } from './fixtures/report-store'
import { createQueueDrainOutbox } from './queue-drain-outbox'
import { createRuntimeEventOutbox } from './runtime-event-outbox'

const roots: string[] = []
const helloOk: PeerHelloReply = {
  type: 'peerHelloOk',
  v: DAEMON_WIRE_VERSION,
  caps: [CAP_CONTEXT_OBSERVATION_V1],
  name: 'test-machine',
}

const temp = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'podium-runtime-event-reconnect-'))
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

describe('coarse runtime events across a daemon disconnect', () => {
  it('retains a disconnected coarse event, replays it after reconnect, and retires it on commit ack', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    bindFixtureMemberships(registry.sessionStore.users)
    await assignHostMachine(registry.sessionStore)
    const machineId: MachineId = registry.sessionStore.hostMachine!.id
    const runtimeOutbox = createRuntimeEventOutbox(testReportStore(temp()))
    const sockets = [new FakeSocket(), new FakeSocket(), new FakeSocket()]
    const receipts: Array<{
      deliveryId: string
      outcome: 'committed' | 'rejected'
      rejectionReason?: string
    }> = []
    let socketIndex = 0
    let activeSocket: FakeSocket | undefined
    let retry: (() => void) | undefined
    let serverSend: DaemonControlPeer | undefined
    let attachment: Promise<DaemonControlPeer> | undefined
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
        queueDrainOutbox: createQueueDrainOutbox(testReportStore(temp())),
        runtimeEventOutbox: runtimeOutbox,
        receiveApplicationFrame: (raw) => {
          const message = parseControlMessage(raw.toString())
          if (message.type === 'runtimeEventAck') {
            receipts.push({
              deliveryId: message.deliveryId,
              outcome: message.outcome,
              ...(message.rejectionReason ? { rejectionReason: message.rejectionReason } : {}),
            })
            connection?.acknowledgeRuntimeEvent(message.deliveryId)
          }
        },
        sendApplicationFrame: (_socket, message) => {
          const ready = attachment ?? Promise.reject(new Error('no daemon attachment'))
          track(ready.then(() => registry.gateway.routeDaemonFrame(machineId, message)))
          return true
        },
        onConnected: () => {
          const socket = activeSocket
          if (!socket) throw new Error('connected without an active socket')
          // The link runs machine commands (POD-7758): a session's first start is a session.run,
          // and its hand-over fences the observation lease the context events below carry.
          // Production has the new socket attached before helloOk replays the outbox; this
          // fixture attaches it here, so frames wait for the attachment before they route.
          attachment = attachCommandDaemon(registry, machineId, (message) =>
            socket.message(message),
          )
          track(
            attachment.then((attached) => {
              serverSend = attached
            }),
          )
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
        agentKind: 'codex',
        cwd: '/repo',
      })
      // The fixture runner hands the run over and starts the process; the bind is this test's.
      await runStarted(registry, sessionId)
      track(
        registry.gateway.routeDaemonFrame(machineId, {
          type: 'bind',
          sessionId,
          cmd: 'codex app-server',
          cwd: '/repo',
          agentKind: 'codex',
          geometry: { cols: 80, rows: 24 },
          driverId: 'codex-app-server',
        }),
      )
      await settled()
      const at = new Date(
        Date.parse((await registry.live.sessions.sessionById(sessionId))?.finalActivityAt ?? '') +
          1_000,
      ).toISOString()

      connection.send({
        type: 'runtimeEvent',
        deliveryId: 'bootstrap-1',
        sessionId,
        event: {
          t: 'turn',
          ev: { ev: 'started', turnEpoch: 1, origin: 'human' },
          at: (await registry.live.sessions.sessionById(sessionId))?.finalActivityAt ?? at,
          provenance: 'bootstrap',
          cursor: { segmentId: 'segment', components: { seq: 1 } },
          observerGeneration: 1,
          turnEpoch: 1,
        },
      })
      await settled()
      expect(runtimeOutbox.pending()).toEqual([])

      const lease = await registry.sessionStore.observationCheckpoints.get(sessionId)
      if (!lease) throw new Error('No observation lease for context transport')
      const contextEvent = (
        id: string,
        seq: number,
        percent: number,
      ): import('@podium/protocol/daemon').RuntimeEvent => ({
        t: 'metadata',
        change: {
          kind: 'context-observation',
          context: {
            version: 1,
            status: 'available',
            sample: {
              id,
              at,
              bindingVersion: lease.bindingVersion,
              observerGeneration: lease.observationGeneration,
              contextRevision: 1,
              turnEpoch: 1,
            },
            occupancy: {
              basis: 'current-context',
              percent: { value: percent, accuracy: 'reported', source: 'invented transport' },
            },
          },
        },
        at,
        provenance: 'live',
        cursor: { segmentId: 'invented-context', components: { seq } },
        observerGeneration: lease.observationGeneration,
        turnEpoch: 1,
      })
      connection.send({
        type: 'runtimeEvent',
        deliveryId: 'context-before-disconnect',
        sessionId,
        event: contextEvent('before-disconnect', 10, 10),
      })
      await settled()
      expect(
        await registry.live.sessions.liveTopics.snapshot('session.condition', sessionId),
      ).toMatchObject({
        context: { status: 'available', sample: { id: 'before-disconnect', at } },
        contextUsagePercent: 10,
      })
      expect(await registry.sessionStore.events.listRuntimeEvents(sessionId)).toHaveLength(1)
      if (serverSend) registry.gateway.detachDaemon(machineId, serverSend)
      sockets[0]?.close()
      expect(
        await registry.live.sessions.liveTopics.snapshot('session.condition', sessionId),
      ).toMatchObject({
        context: { status: 'stale', sample: { id: 'before-disconnect', at } },
      })
      connection.send({
        type: 'runtimeEvent',
        deliveryId: 'context-after-disconnect',
        sessionId,
        event: contextEvent('after-disconnect', 11, 20),
      })
      connection.send({
        type: 'runtimeEvent',
        deliveryId: 'coarse-1',
        sessionId,
        event: {
          t: 'item',
          item: {
            kind: 'complete',
            item: {
              id: 'coarse-1',
              role: 'system',
              text: 'retained across the disconnect',
              ts: at,
            },
          },
          at,
          provenance: 'live',
          cursor: { segmentId: 'segment', components: { seq: 2 } },
          observerGeneration: 1,
          turnEpoch: 1,
        },
      })
      connection.send({
        type: 'runtimeFineEvent',
        sessionId,
        event: {
          t: 'item',
          item: { kind: 'delta', itemId: 'fine-1', offset: 0, textDelta: 'lost-live-token' },
          at,
          provenance: 'live',
          cursor: { segmentId: 'segment', components: { seq: 2 } },
          observerGeneration: 1,
          turnEpoch: 1,
        },
      })
      expect(runtimeOutbox.pending()).toHaveLength(2)
      expect(await registry.sessionStore.events.listRuntimeEvents(sessionId)).toHaveLength(1)

      if (!retry) throw new Error('disconnect did not schedule reconnect')
      retry()
      sockets[1]?.emit('open')
      sockets[1]?.message(helloOk)
      await settled()

      expect(await registry.sessionStore.events.listRuntimeEvents(sessionId)).toHaveLength(2)
      expect(
        await registry.live.sessions.liveTopics.snapshot('session.condition', sessionId),
      ).toMatchObject({
        context: { status: 'available', sample: { id: 'after-disconnect', at } },
        contextUsagePercent: 20,
      })
      expect(runtimeOutbox.pending()).toEqual([])

      if (serverSend) registry.gateway.detachDaemon(machineId, serverSend)
      sockets[1]?.close()
      connection.send({
        type: 'runtimeEvent',
        deliveryId: 'rejected-generation',
        sessionId,
        event: {
          t: 'turn',
          ev: { ev: 'started', turnEpoch: 1, origin: 'human' },
          at,
          provenance: 'live',
          cursor: { segmentId: 'segment', components: { seq: 3 } },
          observerGeneration: 0,
          turnEpoch: 1,
        },
      })
      // A purged session has no ownership row and is therefore the same poison
      // delivery shape as an unknown session after restart.
      connection.send({
        type: 'runtimeEvent',
        deliveryId: 'rejected-purged-session',
        sessionId: asSessionId('purged-session'),
        event: {
          t: 'turn',
          ev: { ev: 'started', turnEpoch: 1, origin: 'human' },
          at,
          provenance: 'bootstrap',
          cursor: { segmentId: 'purged-segment', components: { seq: 1 } },
          observerGeneration: 1,
          turnEpoch: 1,
        },
      })
      expect(runtimeOutbox.pending()).toHaveLength(2)

      if (!retry) throw new Error('second disconnect did not schedule reconnect')
      retry()
      sockets[2]?.emit('open')
      sockets[2]?.message(helloOk)
      await settled()

      expect(runtimeOutbox.pending()).toEqual([])
      expect(await registry.sessionStore.events.listRuntimeEvents(sessionId)).toHaveLength(2)
      // Replay sends both pending deliveries in one turn; production send does
      // not wait, so the two handlers finish in completion order, not enqueue
      // order. Pin the pair, not the race.
      expect(
        receipts.slice(-2).toSorted((a, b) => a.deliveryId.localeCompare(b.deliveryId)),
      ).toEqual([
        {
          deliveryId: 'rejected-generation',
          outcome: 'rejected',
          rejectionReason: 'stale-observer-generation',
        },
        {
          deliveryId: 'rejected-purged-session',
          outcome: 'rejected',
          rejectionReason: 'unknown-session',
        },
      ])
      // A stopped session's late bootstrap must retire from the outbox
      // without restoring and immediately evicting its runtime (POD-6713).
      // A state event is the daemon's since POD-7682: the server refuses it
      // before it looks the session up.
      await registry.gateway.routeDaemonFrame(machineId, { type: 'agentExit', sessionId, code: 0 })
      await settled()
      registry.live.sessions.residency.sweep()
      expect(registry.live.sessions.sessions.has(sessionId)).toBe(false)
      const materialize = vi.spyOn(registry.live.sessions.residency, 'acquire')
      connection.send({
        type: 'runtimeEvent',
        deliveryId: 'stopped-bootstrap',
        sessionId,
        event: {
          t: 'state',
          change: { kind: 'activity' },
          at,
          provenance: 'bootstrap',
          cursor: { segmentId: 'segment', components: { seq: 4 } },
          observerGeneration: 3,
          turnEpoch: 1,
        },
      })
      await settled()
      expect(runtimeOutbox.pending()).toEqual([])
      expect(materialize).not.toHaveBeenCalled()
      expect(receipts.at(-1)).toEqual({
        deliveryId: 'stopped-bootstrap',
        outcome: 'rejected',
        rejectionReason: 'state-owned-by-daemon',
      })
      expect(await registry.sessionStore.events.listRuntimeEvents(sessionId)).toHaveLength(2)
    } finally {
      if (serverSend) registry.gateway.detachDaemon(machineId, serverSend)
      await connection?.close()
      await registry.dispose()
    }
  })
})

describe('text in progress across a daemon disconnect (POD-9051)', () => {
  it('shows the whole text written so far once the link is back, never one with its middle missing', async () => {
    const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    bindFixtureMemberships(registry.sessionStore.users)
    await assignHostMachine(registry.sessionStore)
    const machineId: MachineId = registry.sessionStore.hostMachine!.id
    const sockets = [new FakeSocket(), new FakeSocket()]
    let socketIndex = 0
    let activeSocket: FakeSocket | undefined
    let retry: (() => void) | undefined
    let serverSend: DaemonControlPeer | undefined
    let connection: DaemonConnection | undefined
    const pendingWork: Promise<unknown>[] = []
    const track = (work: Promise<unknown>): void => {
      pendingWork.push(work)
    }
    const settled = async (): Promise<void> => {
      while (pendingWork.length > 0) await Promise.all(pendingWork.splice(0))
    }
    // The driver's side: the text of its open item, kept as every streaming
    // family keeps it, sent as offset fragments and resent as a snapshot.
    const text = new InProgressText()
    let sessionId: SessionId | undefined
    let seq = 10
    const fine = (delta: TextDelta): DaemonMessage => ({
      type: 'runtimeFineEvent',
      sessionId: sessionId!,
      event: {
        t: 'item',
        item: delta,
        at: new Date().toISOString(),
        provenance: 'live',
        cursor: { segmentId: 'segment', components: { seq: ++seq } },
        observerGeneration: 1,
        turnEpoch: 1,
      },
    })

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
        queueDrainOutbox: createQueueDrainOutbox(testReportStore(temp())),
        runtimeEventOutbox: createRuntimeEventOutbox(testReportStore(temp())),
        receiveApplicationFrame: (raw) => {
          const message = parseControlMessage(raw.toString())
          if (message.type === 'runtimeEventAck') {
            connection?.acknowledgeRuntimeEvent(message.deliveryId)
          }
        },
        sendApplicationFrame: (_socket, message) => {
          track(registry.gateway.routeDaemonFrame(machineId, message))
          return true
        },
        onConnected: () => {
          const socket = activeSocket
          if (!socket) throw new Error('connected without an active socket')
          track(
            attachCommandDaemon(registry, machineId, (message) => socket.message(message)).then(
              (attached) => {
                serverSend = attached
              },
            ),
          )
        },
        // What the host does on a new link: every fine-watched session resends.
        onRuntimeEventsReplayed: () => {
          for (const snapshot of text.snapshots()) connection?.send(fine(snapshot))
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

      sessionId = (await registry.live.sessions.createSession({ agentKind: 'codex', cwd: '/repo' }))
        .sessionId
      await runStarted(registry, sessionId)
      track(
        registry.gateway.routeDaemonFrame(machineId, {
          type: 'bind',
          sessionId,
          cmd: 'codex app-server',
          cwd: '/repo',
          agentKind: 'codex',
          geometry: { cols: 80, rows: 24 },
          driverId: 'codex-app-server',
        }),
      )
      await settled()
      connection.send({
        type: 'runtimeEvent',
        deliveryId: 'turn-1',
        sessionId,
        event: {
          t: 'turn',
          ev: { ev: 'started', turnEpoch: 1, origin: 'human' },
          at: (await registry.live.sessions.sessionById(sessionId))?.finalActivityAt ?? '',
          provenance: 'bootstrap',
          cursor: { segmentId: 'segment', components: { seq: 1 } },
          observerGeneration: 1,
          turnEpoch: 1,
        },
      })
      await settled()

      const frames: TurnPreviewMessage[] = []
      const follows = registry.live.sessions.transcriptFollows
      const publish = follows.publishPreview.bind(follows)
      vi.spyOn(follows, 'publishPreview').mockImplementation((id, frame) => {
        frames.push(frame)
        publish(id, frame)
      })
      const rowText = (): string | undefined => {
        const row = frames.at(-1)?.items[0]
        return row?.kind === 'text' ? row.text : undefined
      }
      const coalesced = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 150))

      connection.send(fine(text.append('msg-1', 'The answer ')))
      connection.send(fine(text.append('msg-1', 'begins ')))
      await settled()
      await coalesced()
      expect(rowText()).toBe('The answer begins ')

      if (serverSend) registry.gateway.detachDaemon(machineId, serverSend)
      sockets[0]?.close()
      // Written while no link is up: these fragments are gone for good.
      connection.send(fine(text.append('msg-1', 'and its middle ')))
      connection.send(fine(text.append('msg-1', 'goes on ')))

      if (!retry) throw new Error('disconnect did not schedule reconnect')
      retry()
      sockets[1]?.emit('open')
      sockets[1]?.message(helloOk)
      await settled()
      connection.send(fine(text.append('msg-1', 'to the end.')))
      await settled()
      await coalesced()

      expect(rowText()).toBe('The answer begins and its middle goes on to the end.')
      // And no frame ever showed the text with its middle missing.
      for (const frame of frames) {
        const row = frame.items[0]
        if (row?.kind !== 'text') continue
        expect('The answer begins and its middle goes on to the end.'.startsWith(row.text)).toBe(
          true,
        )
      }
    } finally {
      if (serverSend) registry.gateway.detachDaemon(machineId, serverSend)
      await connection?.close()
      await registry.dispose()
    }
  })
})
