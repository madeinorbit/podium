/**
 * REATTACH-STORM VERIFICATION (POD-391 AC 1: "/health stays responsive under storm").
 *
 * This is the verification half of the per-plane policy work, and it is not
 * hypothetical: the redeploy watchdog-kill incident (see
 * `relay.bind-storm.test.ts`) was a daemon reattach replaying one `bind` per
 * surviving session, whose broadcast pipeline burned 21–27s of CPU inside a 30s
 * systemd watchdog window. `relay.bind-storm.test.ts` pins the pipeline fixes at
 * the REGISTRY level, against a plain function sink. This file pins the property
 * one layer out, where the incident was actually observed: a REAL server, a real
 * HTTP surface, real `/client` and `/feed` WebSockets (the request socket and, on the Sync
 * child, the saved-data socket) receiving the fan-out, and the storm driven through the real
 * gateway.
 *
 * ---------------------------------------------------------------------------
 * WHY THERE IS NO TIMING ASSERTION HERE
 * ---------------------------------------------------------------------------
 * The obvious test — "assert /health answered within N ms" — measures the HOST,
 * not the code, and this repo's lanes run under heavy parallel load where such a
 * bound flakes without the product ever changing. The regression being guarded is
 * not "slow"; it is "the event loop does not come back", which is what the
 * watchdog killed the process for. So the assertion is LIVENESS: every probe
 * issued during the storm resolves, and resolves with the right body. A blocked
 * loop fails it by exhausting the (generous, watchdog-scale) test timeout rather
 * than by missing a millisecond budget. Nothing here sleeps.
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS FILE DOES *NOT* COVER — read before treating it as cap coverage
 * ---------------------------------------------------------------------------
 * It does not exercise the 16 MB budget's binding arm, and it cannot. Measured,
 * not assumed: mutating the client cap to **0** leaves both tests below GREEN,
 * because a loopback socket drains synchronously and its `bufferedAmount` never
 * leaves 0 — so `bufferedAmount > limit` stays false however low the limit goes.
 * The assertion is not vacuous (mutating the cap to **-1**, where every send
 * exceeds, DOES fail it), but its real content is "a healthy recipient is neither
 * reaped nor starved during a storm", not "the cap is 16 MB".
 *
 * The cap's arms are pinned where they can be forced exactly — `wsServer.test.ts`,
 * against a socket double whose `bufferedAmount` the test sets: at the budget
 * (sends), one byte over (terminates), not-OPEN and over (dropped, not
 * terminated), and on both of the client plane's outbound doors.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId, type MachineId } from '@podium/model'
import {
  CAP_MACHINE_QUERIES_V1,
  CAP_METADATA_DELTA,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
  CLIENT_WIRE_VERSION,
  decodeBinaryEnvelope,
  type FeedChange,
  PtyOutputBinaryMetadata,
  type ServerMessage,
} from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { startServer } from '../server'
import { attachHostDaemon } from '../test-support/host-daemon'
import { liveDial } from '../test-support/live-dial'

const SESSIONS = 40
const ROUNDS = 6
const CLIENTS = 3
/** Watchdog-scale, not latency-scale: this bounds "the loop never came back". */
const STORM_TIMEOUT_MS = 30_000

const geometry = { cols: 80, rows: 24 }

const priorStateDir = process.env.PODIUM_STATE_DIR!

describe('a daemon reattach storm', () => {
  let stateDir: string
  let handle: Awaited<ReturnType<typeof startServer>>
  let machineId: MachineId
  let sessionIds: string[]

  beforeAll(async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'podium-reattach-storm-'))
    // The data plane is intentionally withheld on an unconfigured instance. Seed the
    // minimal all-in-one config before boot so these real sockets exercise the gateway.
    writeFileSync(
      join(stateDir, 'config.json'),
      JSON.stringify({ configVersion: 2, mode: 'all-in-one', persistence: 'systemd' }),
    )
    process.env.PODIUM_STATE_DIR = stateDir
    // The Sync child serves `/feed`, as a self-hosted server's does (POD-7769: the main
    // process serves no saved data); a test runner turns it off unless asked.
    handle = await startServer({
      apiAndMachineInOneProcessForTests: true,
      skipSyncWorkerForTests: true,
      port: 0,
      syncChild: 'child',
    })
    while (handle.syncChild?.status().ready !== true) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    machineId = handle.registry.live.machines.hostMachine!.id
    // A session can only be created on an ONLINE machine, so the host has to be
    // attached before the fixture exists. This sink is superseded by the storm's
    // first round, which is exactly the reattach shape under test.
    await attachHostDaemon(handle.registry)
    sessionIds = await Promise.all(
      Array.from(
        { length: SESSIONS },
        async (_, i) =>
          (
            await handle.registry.live.sessions.createSession({
              agentKind: 'shell',
              cwd: `/repo/w${i}`,
              machineId,
            })
          ).sessionId,
      ),
    )
    handle.registry.live.sessions.flushBroadcasts()
  })

  afterAll(async () => {
    await handle?.close()
    process.env.PODIUM_STATE_DIR = priorStateDir
    rmSync(stateDir, { recursive: true, force: true })
  })

  /**
   * Connect a real client app, its request socket (`/client`) and its saved-data socket (`/feed`,
   * on the Sync child since POD-7769), and collect both sockets' frames. Resolves once the feed
   * is admitted.
   */
  async function connectClient(port: number) {
    const frames: ServerMessage[] = []
    const sessions = new Map<string, { status?: string }>()
    const apply = (changes: readonly FeedChange[]) => {
      for (const change of changes) {
        if (change.entity !== 'session') continue
        if (change.op === 'upsert' && change.value) sessions.set(change.entityId, change.value)
        else sessions.delete(change.entityId)
      }
    }
    const closedWith = new Map<WebSocket, number>()
    const open = async (path: '/client' | '/feed') => {
      const socket = new WebSocket(
        liveDial(`ws://127.0.0.1:${port}${path}?v=${CLIENT_WIRE_VERSION}&cap=sync.http.v1`),
      )
      socket.on('message', (raw) => {
        const message = JSON.parse(raw.toString()) as ServerMessage
        frames.push(message)
        if (message.type === 'feedDelta') apply(message.changes)
      })
      socket.on('close', (code) => {
        closedWith.set(socket, code)
      })
      await new Promise<void>((resolve, reject) => {
        socket.on('open', () => resolve())
        socket.on('error', reject)
      })
      socket.send(
        JSON.stringify({
          type: 'hello',
          clientId: '',
          viewport: { cols: 80, rows: 24, dpr: 1 },
          caps: [CAP_METADATA_DELTA, 'sync.http.v1'],
          wireVersion: CLIENT_WIRE_VERSION,
        }),
      )
      return socket
    }
    const ws = await open('/client')
    const feed = await open('/feed')
    await new Promise<void>((resolve, reject) => {
      const onMessage = (raw: import('ws').RawData): void => {
        const message = JSON.parse(raw.toString()) as ServerMessage
        if (message.type !== 'feedResume') return
        feed.off('message', onMessage)
        resolve()
      }
      feed.on('message', onMessage)
      feed.on('error', reject)
    })
    // This fixture owns the in-process gateway, with worker threads suppressed.
    // Seed the consumer from the same scoped session query as the HTTP list;
    // real worker bootstrapping has its own socket/HTTP integration fixture.
    for (const row of await handle.registry.live.sessions.listSessions(undefined, 'rpc')) {
      sessions.set(row.sessionId, row)
    }
    return {
      ws,
      feed,
      frames,
      sessions,
      /** The first close code of either socket; undefined while both are open. */
      closed: () => closedWith.get(ws) ?? closedWith.get(feed),
      /** Event-driven wait on either socket — no polling interval, no fixed sleep. */
      nextMatching(pred: (m: ServerMessage) => boolean): Promise<ServerMessage> {
        const already = frames.find(pred)
        if (already) return Promise.resolve(already)
        return new Promise((resolve) => {
          const onMessage = (raw: import('ws').RawData) => {
            const msg = JSON.parse(raw.toString()) as ServerMessage
            if (!pred(msg)) return
            ws.off('message', onMessage)
            feed.off('message', onMessage)
            resolve(msg)
          }
          ws.on('message', onMessage)
          feed.on('message', onMessage)
        })
      },
    }
  }

  it('sends negotiated PTY output through Bun as a binary WebSocket message', async () => {
    const ws = new WebSocket(
      liveDial(`ws://127.0.0.1:${handle.port}/client?v=${CLIENT_WIRE_VERSION}&cap=sync.http.v1`),
    )
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })

    const sessionId = asSessionId(sessionIds[0]!)
    await handle.registry.gateway.routeDaemonFrame(machineId, {
      type: 'bind',
      sessionId,
      cmd: 'sh',
      cwd: '/repo/w0',
      agentKind: 'shell',
      geometry,
    })
    const attached = new Promise<void>((resolve, reject) => {
      const onMessage = (raw: import('ws').RawData, isBinary: boolean): void => {
        if (isBinary) return
        try {
          const message = JSON.parse(raw.toString()) as ServerMessage
          if (message.type !== 'attached' || message.sessionId !== sessionId) return
          ws.off('message', onMessage)
          resolve()
        } catch (error) {
          reject(error)
        }
      }
      ws.on('message', onMessage)
    })
    ws.send(
      JSON.stringify({
        type: 'hello',
        clientId: '',
        viewport: { cols: 80, rows: 24, dpr: 1 },
        caps: [CAP_TERMINAL_OUTPUT_BINARY_V1, 'sync.http.v1'],
        wireVersion: CLIENT_WIRE_VERSION,
      }),
    )
    ws.send(JSON.stringify({ type: 'attach', sessionId }))
    await attached

    const binary = new Promise<Uint8Array>((resolve) => {
      const onMessage = (raw: import('ws').RawData, isBinary: boolean): void => {
        if (!isBinary) return
        ws.off('message', onMessage)
        resolve(new Uint8Array(raw as Buffer))
      }
      ws.on('message', onMessage)
    })
    const payload = Buffer.from([0x00, 0xff, 0xe2, 0x82])
    await handle.registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentFrame',
      sessionId,
      seq: 0,
      data: payload.toString('base64'),
    })

    const decoded = decodeBinaryEnvelope(await binary, PtyOutputBinaryMetadata)
    expect(decoded.metadata).toMatchObject({
      type: 'ptyOutput',
      sessionId,
      seq: 0,
      epoch: 0,
    })
    expect(Buffer.from(decoded.payload)).toEqual(payload)
    ws.close()
  })

  it('closes only a client connection that sends unnegotiated binary', async () => {
    const ws = new WebSocket(
      liveDial(`ws://127.0.0.1:${handle.port}/client?v=${CLIENT_WIRE_VERSION}&cap=sync.http.v1`),
    )
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })
    const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()))
    ws.send(Buffer.from([0, 0, 0, 0]))
    await closed
    expect(await fetch('http://127.0.0.1:' + handle.port + '/health').then((r) => r.text())).toBe(
      'ok',
    )
  })

  it(
    'keeps /health answering, and keeps every client socket alive and fed',
    async () => {
      const clients = await Promise.all(
        Array.from({ length: CLIENTS }, () => connectClient(handle.port)),
      )
      try {
        const room = { kind: 'session' as const, id: asSessionId(sessionIds[0] as string) }
        for (const client of clients) {
          client.ws.send(JSON.stringify({ type: 'presenceSubscribe', room }))
        }
        await Promise.all(
          clients.map((client) =>
            client.nextMatching(
              (message) => message.type === 'presenceRoomState' && message.room.id === room.id,
            ),
          ),
        )

        const health = `http://127.0.0.1:${handle.port}/health`
        const probes: Promise<string>[] = []

        // THE STORM. Each round is a full reattach: the old socket's sink is
        // detached, a new one attaches, and every surviving session replays its
        // `bind` — the exact shape that pinned the loop in the incident. A `/health`
        // probe is issued per round WITHOUT awaiting it, so the probes are genuinely
        // in flight while the storm runs rather than neatly between rounds.
        let send: ((msg: ControlMessage) => void) | undefined
        for (let round = 0; round < ROUNDS; round++) {
          if (send) handle.registry.gateway.detachDaemon(machineId, send)
          const current: (msg: ControlMessage) => void = () => {}
          await handle.registry.gateway.attachDaemon(machineId, current)
          send = current
          probes.push(fetch(health).then((r) => r.text()))
          for (const [i, sessionId] of sessionIds.entries()) {
            await handle.registry.gateway.routeDaemonFrame(machineId, {
              type: 'bind',
              sessionId: asSessionId(sessionId),
              cmd: 'sh',
              cwd: `/repo/w${i}`,
              agentKind: 'shell',
              geometry,
            })
          }
          // A populated room publishes full cursor state at a real 50Hz cadence.
          // These frames share the client socket with the durable reattach feed,
          // but use the lower lossy stream budget.
          for (let tick = 0; tick < 6; tick += 1) {
            for (const client of clients) {
              client.ws.send(
                JSON.stringify({
                  type: 'presenceUpdate',
                  room,
                  payload: { cursor: round * 6 + tick },
                }),
              )
            }
            await new Promise((resolve) => setTimeout(resolve, 20))
          }

          // Yield to the loop between rounds so the probes above can actually be
          // served — a storm that never yields is a different (and unshipped) bug.
          await Promise.resolve()
        }
        handle.registry.live.sessions.flushBroadcasts()

        // AC 1: /health stayed responsive. Every probe issued mid-storm resolved,
        // and resolved with the real body — a 500 or an empty response would satisfy
        // "it answered" while proving the surface was broken.
        const answers = await Promise.all(probes)
        expect(answers).toHaveLength(ROUNDS)
        expect(answers.every((a) => a === 'ok')).toBe(true)
        // The surface is still healthy AFTER the storm, not merely during it.
        expect(await fetch(health).then((r) => r.text())).toBe('ok')

        // WHAT MUST NOT STARVE: the client plane's 16 MB budget terminates a socket
        // that is not draining. A healthy loopback client under a full storm is
        // nowhere near it, so if any of these were reaped, the cap (or the sweep)
        // is binding on live recipients — the failure mode the budget exists to
        // avoid, not to cause.
        for (const client of clients) {
          expect(client.closed(), 'a healthy client was reaped during the storm').toBeUndefined()
          expect(client.ws.readyState).toBe(WebSocket.OPEN)
          expect(client.feed.readyState).toBe(WebSocket.OPEN)
        }

        // …and the fan-out actually reached them. "Socket still open" alone would
        // pass for a client that received nothing, which is starvation by another
        // name. Every client must see the storm's settled state: all sessions live.
        //
        // Grade the accumulated consumer state: unchanged sessions may have
        // arrived in the bootstrap or in an earlier batch during the storm.
        for (const client of clients) {
          const complete = () =>
            sessionIds.every((id) => client.sessions.get(id)?.status === 'live')
          await client.nextMatching((message) => message.type === 'feedDelta' && complete())
          expect([...client.sessions.keys()].sort()).toEqual([...sessionIds].sort())
          expect(complete(), 'the client did not converge after the storm').toBe(true)
        }
        for (const client of clients) {
          expect(
            client.frames.some(
              (message) => message.type === 'presenceRoomDelta' && message.room.id === room.id,
            ),
            'a populated room was starved during the storm',
          ).toBe(true)
        }
      } finally {
        for (const client of clients) {
          client.ws.close()
          client.feed.close()
        }
      }
    },
    STORM_TIMEOUT_MS,
  )

  it('a superseded socket s late close does not evict the reattached daemon', async () => {
    // The reattach half of the storm, isolated — and the point at which THIS
    // issue's two halves meet. `MachinesService.detach` documents the ordering
    // exactly: "the keepalive sweep terminates a wedged socket a beat AFTER the
    // new one has attached", so the dead socket's `close` lands after the
    // reconnect. That is the daemon plane's 10s sweep, and if the sink identity
    // were not checked the sweep's own reaping would leave the machine
    // permanently unroutable while its daemon sits happily connected.
    const machines = handle.registry.live.machines
    const stale: ControlMessage[] = []
    const fresh: ControlMessage[] = []
    const staleSend = (msg: ControlMessage): void => void stale.push(msg)
    const freshSend = (msg: ControlMessage): void => void fresh.push(msg)

    // Both links take machine queries: the cancel below is refused on a link that does not
    // (POD-8022), which would say nothing about which socket holds the slot.
    await handle.registry.gateway.attachDaemon(machineId, staleSend, [CAP_MACHINE_QUERIES_V1])
    // reconnect wins the slot
    await handle.registry.gateway.attachDaemon(machineId, freshSend, [CAP_MACHINE_QUERIES_V1])
    handle.registry.gateway.detachDaemon(machineId, staleSend) // …then the late close arrives
    expect(machines.linkedHere(machineId)).toBe(true)

    // Routed to the LIVE socket, and the counterfactual: the superseded sink must
    // receive nothing. Asserting only "fresh got it" would pass for a fan-out to
    // both, which is a different bug (a detached daemon still being written to).
    stale.length = 0
    fresh.length = 0
    machines.toMachine(machineId, {
      type: 'machineQueryCancel',
      id: 'a0a00000-0000-4000-8000-000000000001',
    })
    expect(fresh).toEqual([
      { type: 'machineQueryCancel', id: 'a0a00000-0000-4000-8000-000000000001' },
    ])
    expect(stale).toEqual([])

    // The instrument must be able to say YES: a close from the CURRENT socket
    // does detach. Without this, "linkedHere stayed true" is equally satisfied by
    // a detach path that never removes anything.
    handle.registry.gateway.detachDaemon(machineId, freshSend)
    expect(machines.linkedHere(machineId)).toBe(false)
  })
})
