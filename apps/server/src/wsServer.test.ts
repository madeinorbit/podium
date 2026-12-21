import { CAP_SYNC_HTTP_V1, CLIENT_WIRE_VERSION, encode } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import {
  CLIENT_PLANE_LIVENESS,
  DAEMON_PLANE_LIVENESS,
  definePlaneLiveness,
  type HeartbeatSocket,
  type SweepTimers,
  sweepPlaneLiveness,
} from './gateway/plane-liveness'
import {
  safeSend,
  safeSendBinary,
  safeSendEncoded,
  shouldCompressWebSocketFrame,
  WS_COMPRESSION_MAX_BYTES,
  WS_COMPRESSION_MIN_BYTES,
} from './gateway/ws-send'
import { attachWebSockets } from './live/gateway/ws-server'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { captureLogs } from './test-support/capture-logs'
import { noUpgradeExpected } from './test-support/ws-binding'

function fakeSocket(readyState = 1) {
  return { readyState, ping: vi.fn(), terminate: vi.fn() }
}

function fakeSendSocket(over: { readyState?: number; bufferedAmount?: number } = {}) {
  return {
    readyState: over.readyState ?? 1,
    bufferedAmount: over.bufferedAmount ?? 0,
    send: vi.fn<(data: string, compress?: boolean) => number>(() => 1),
    sendBinary: vi.fn<(data: Uint8Array, compress?: boolean) => number>(() => 1),
    terminate: vi.fn<() => void>(),
  }
}

describe('websocket compression eligibility', () => {
  it('skips tiny frames and compresses large JSON', () => {
    expect(shouldCompressWebSocketFrame('x'.repeat(WS_COMPRESSION_MIN_BYTES - 1))).toBe(false)
    expect(shouldCompressWebSocketFrame('x'.repeat(WS_COMPRESSION_MIN_BYTES))).toBe(true)
  })

  it('uses binary byte length for the existing compression thresholds', () => {
    expect(shouldCompressWebSocketFrame(new Uint8Array(WS_COMPRESSION_MIN_BYTES - 1))).toBe(false)
    expect(shouldCompressWebSocketFrame(new Uint8Array(WS_COMPRESSION_MIN_BYTES))).toBe(true)
    expect(shouldCompressWebSocketFrame(new Uint8Array(WS_COMPRESSION_MAX_BYTES + 1))).toBe(false)
  })

  it('keeps reconnect bootstraps and multi-megabyte work off the event loop', () => {
    const eligible = 'x'.repeat(WS_COMPRESSION_MAX_BYTES)
    expect(shouldCompressWebSocketFrame(eligible)).toBe(true)
    expect(shouldCompressWebSocketFrame(`${eligible}x`)).toBe(false)
  })
})

describe('native websocket upgrade compatibility', () => {
  it('carries the native close and whether the daemon heartbeat ended the link (POD-7994)', async () => {
    const scheduled: Array<{ fn: () => void; ms: number }> = []
    const socket = { ...fakeSocket(), helloComplete: vi.fn(), emit: vi.fn() }
    const live = {
      sockets: { daemons: new Set([socket]), clients: new Set(), terminateAll() {} },
    }
    const hosts = {
      live: { loadedIds: () => [SELF_HOSTED_WORKSPACE_ID], loaded: () => live },
    } as unknown as Parameters<typeof attachWebSockets>[0]
    const handle = attachWebSockets(
      hosts,
      { bindWorkspace: noUpgradeExpected },
      {
        timers: {
          setInterval: (fn, ms) => {
            scheduled.push({ fn, ms })
            return scheduled.length
          },
          clearInterval() {},
        },
      },
    )
    const native = {
      data: { kind: 'machine', workspaceId: SELF_HOSTED_WORKSPACE_ID, socket },
    } as unknown as Parameters<NonNullable<typeof handle.websocket.close>>[0]
    try {
      handle.websocket.close?.(native, 1000, 'peer ended')
      expect(socket.emit).toHaveBeenLastCalledWith('close', {
        code: 1000,
        reason: 'peer ended',
        heartbeat: false,
      })
      socket.terminate.mockImplementation(() => handle.websocket.close?.(native, 1006, ''))
      const daemonSweep = scheduled.find(
        ({ ms }) => ms === DAEMON_PLANE_LIVENESS.heartbeatIntervalMs,
      )
      expect(daemonSweep).toBeDefined()
      daemonSweep?.fn()
      expect(socket.emit).toHaveBeenLastCalledWith('close', {
        code: 1006,
        reason: '',
        heartbeat: true,
      })
    } finally {
      await handle.close()
    }
  })

  it('keeps the client surface open when optional auth resolvers are absent', async () => {
    const scheduled: Array<{ fn: () => void; ms: number }> = []
    const timers: SweepTimers = {
      setInterval: (fn, ms) => {
        scheduled.push({ fn, ms })
        return scheduled.length - 1
      },
      clearInterval: () => {},
    }
    // The upgrade holds the bound workspace's data and live compositions (POD-8102).
    const hold = { workspace: {}, release: () => {} }
    const hosts = {
      data: { acquire: async () => hold },
      live: {
        acquire: async () => hold,
        loaded: () => undefined,
        loadedIds: () => [],
        permanent: () => false,
      },
    } as unknown as Parameters<typeof attachWebSockets>[0]
    const handle = attachWebSockets(
      hosts,
      { bindWorkspace: async () => ({ workspaceId: SELF_HOSTED_WORKSPACE_ID }) },
      { timers },
    )
    const upgrade = vi.fn(() => true)
    const endpoint = new URL('http://127.0.0.1/client')
    endpoint.searchParams.set('v', String(CLIENT_WIRE_VERSION))
    endpoint.searchParams.set('cap', CAP_SYNC_HTTP_V1)

    expect(
      await handle.handleRequest(new Request(endpoint), {
        upgrade,
      } as unknown as Parameters<typeof handle.handleRequest>[1]),
    ).toBeUndefined()
    expect(upgrade).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ data: expect.objectContaining({ kind: 'client' }) }),
    )
    await handle.close()
  })
})

describe('safeSend', () => {
  const msg = { type: 'pong' } as const
  const LIMIT = 1000

  it('encodes and sends when the socket is OPEN and under the buffer limit', () => {
    const ws = fakeSendSocket({ bufferedAmount: 10 })
    safeSend(ws, msg, LIMIT)
    expect(ws.send).toHaveBeenCalledOnce()
    expect(ws.send).toHaveBeenCalledWith(encode(msg), false)
    expect(ws.terminate).not.toHaveBeenCalled()
  })

  it('sends already-prepared publication bytes without encoding them again', () => {
    const ws = fakeSendSocket()
    const bytes = '{"type":"sessionsChanged","sessions":[]}'
    safeSendEncoded(ws, bytes, LIMIT)
    expect(ws.send).toHaveBeenCalledWith(bytes, false)
  })

  it('terminates (does not send) a slow socket whose send buffer exceeds the limit', () => {
    const ws = fakeSendSocket({ bufferedAmount: LIMIT + 1 })
    safeSend(ws, msg, LIMIT)
    expect(ws.send).not.toHaveBeenCalled()
    expect(ws.terminate).toHaveBeenCalledOnce()
  })

  it('says why it ended an over-budget socket, and on which plane (POD-9010)', () => {
    // The ending was silent: a daemon link cut this way left only "daemon detached".
    const logs = captureLogs()
    try {
      const ws = fakeSendSocket({ bufferedAmount: LIMIT + 1 })
      safeSend(ws, msg, LIMIT, 'daemon')
      safeSendBinary(fakeSendSocket({ bufferedAmount: LIMIT + 5 }), new Uint8Array(7), LIMIT)
      const lines = logs
        .at('warn')
        .filter((r) => r.msg === 'ended a socket: more than its send budget was waiting')
      expect(lines).toHaveLength(2)
      expect(lines[0]).toMatchObject({
        peer: 'daemon',
        bufferedBytes: LIMIT + 1,
        limitBytes: LIMIT,
        nextFrameBytes: encode(msg).length,
      })
      expect(lines[1]).toMatchObject({ bufferedBytes: LIMIT + 5, nextFrameBytes: 7 })
    } finally {
      logs.restore()
    }
  })

  it('a socket buffered at EXACTLY the limit still receives (the cap is >, not >=)', () => {
    // What starves when this arm binds is a live recipient, so the boundary has to
    // be pinned from BOTH sides: the `LIMIT + 1` case above alone is satisfied by
    // any off-by-one, and `>=` would reap a client that is exactly at budget.
    const ws = fakeSendSocket({ bufferedAmount: LIMIT })
    safeSend(ws, msg, LIMIT)
    expect(ws.send).toHaveBeenCalledOnce()
    expect(ws.terminate).not.toHaveBeenCalled()
  })

  it('does nothing for a socket that is not OPEN', () => {
    const ws = fakeSendSocket({ readyState: 0 /* CONNECTING */ })
    safeSend(ws, msg, LIMIT)
    expect(ws.send).not.toHaveBeenCalled()
    expect(ws.terminate).not.toHaveBeenCalled()
  })

  it('a not-OPEN socket over the limit is dropped, NOT terminated (readyState gates first)', () => {
    // Forces the readyState arm specifically. A socket that is merely closed and a
    // socket that is closed AND over budget must take the same path — otherwise
    // "over the limit" would re-terminate an already-closing socket on every
    // queued frame during a storm, which is the arm that turns a reattach burst
    // into a terminate burst. A test using only an OPEN over-limit socket proves
    // nothing about the ordering of the two conditions.
    const ws = fakeSendSocket({ readyState: 2 /* CLOSING */, bufferedAmount: LIMIT * 10 })
    safeSend(ws, msg, LIMIT)
    expect(ws.send).not.toHaveBeenCalled()
    expect(ws.terminate).not.toHaveBeenCalled()
  })

  it('swallows a throwing send (socket died mid-send) without rethrowing or terminating', () => {
    const ws = fakeSendSocket()
    ws.send.mockImplementation(() => {
      throw new Error('WebSocket is not open')
    })
    expect(() => safeSend(ws, msg, LIMIT)).not.toThrow()
    expect(ws.terminate).not.toHaveBeenCalled()
  })
})

describe('sweepPlaneLiveness', () => {
  it('pings a live (alive-marked) socket and clears its mark', () => {
    const ws = fakeSocket()
    const alive = new WeakSet<HeartbeatSocket>([ws])
    sweepPlaneLiveness([ws], alive)
    expect(ws.ping).toHaveBeenCalledOnce()
    expect(ws.terminate).not.toHaveBeenCalled()
    expect(alive.has(ws)).toBe(false) // mark cleared — must pong again to survive next sweep
  })

  it('terminates a socket that did not pong since the previous sweep', () => {
    const ws = fakeSocket()
    const alive = new WeakSet<HeartbeatSocket>([ws])
    sweepPlaneLiveness([ws], alive) // pings, clears mark
    sweepPlaneLiveness([ws], alive) // no pong arrived → reaped
    expect(ws.terminate).toHaveBeenCalledOnce()
  })

  it('names each reaped socket to onReap before terminating it, and only those', () => {
    // The close a reap causes must be able to say the heartbeat ended it (POD-7994).
    const silent = fakeSocket()
    const live = fakeSocket()
    const alive = new WeakSet<HeartbeatSocket>([live])
    const reaped: HeartbeatSocket[] = []
    sweepPlaneLiveness([silent, live], alive, (socket) => {
      expect(silent.terminate).not.toHaveBeenCalled()
      reaped.push(socket)
    })
    expect(reaped).toEqual([silent])
    expect(silent.terminate).toHaveBeenCalledOnce()
  })

  it('a socket that pongs between sweeps survives', () => {
    const ws = fakeSocket()
    const alive = new WeakSet<HeartbeatSocket>([ws])
    sweepPlaneLiveness([ws], alive) // clears mark
    alive.add(ws) // pong handler re-marks it
    sweepPlaneLiveness([ws], alive)
    expect(ws.terminate).not.toHaveBeenCalled()
    expect(ws.ping).toHaveBeenCalledTimes(2)
  })

  it('does not ping a socket that is not OPEN', () => {
    const ws = fakeSocket(0 /* CONNECTING */)
    const alive = new WeakSet<HeartbeatSocket>([ws])
    sweepPlaneLiveness([ws], alive)
    expect(ws.ping).not.toHaveBeenCalled()
    expect(ws.terminate).not.toHaveBeenCalled()
  })

  it('a ping that throws (socket vanished mid-sweep) does not abort the sweep', () => {
    const bad = fakeSocket()
    bad.ping.mockImplementation(() => {
      throw new Error('WebSocket is not open')
    })
    const good = fakeSocket()
    const alive = new WeakSet<HeartbeatSocket>([bad, good])
    expect(() => sweepPlaneLiveness([bad, good], alive)).not.toThrow()
    expect(good.ping).toHaveBeenCalledOnce()
  })

  it('a socket that keeps ponging is never reaped, however many sweeps run', () => {
    // The starvation direction of the reaping rule: two sweeps is the DEADLINE for
    // a silent socket, not a lifetime for a talking one. Without this, a mutant
    // that reaps on a counter rather than on the liveness mark passes every case
    // above (each of which runs at most two sweeps).
    const ws = fakeSocket()
    const alive = new WeakSet<HeartbeatSocket>([ws])
    for (let i = 0; i < 10; i++) {
      sweepPlaneLiveness([ws], alive)
      alive.add(ws) // pong handler re-marks it between sweeps
    }
    expect(ws.terminate).not.toHaveBeenCalled()
    expect(ws.ping).toHaveBeenCalledTimes(10)
  })
})

/**
 * PER-PLANE POLICY (POD-391). The plane applies its own budget and its own
 * cadence; no caller passes either. These tests exist because the two shipped
 * planes share a cap VALUE (16 MB), so an implementation that hard-codes the
 * value and one that reads the policy are indistinguishable from the shipped
 * constants alone — every wiring assertion below therefore runs against a
 * synthetic policy whose numbers are nothing like the shipped ones.
 */
describe('plane liveness policy', () => {
  /** A `SweepTimers` double: records what was scheduled, lets the test fire it. */
  function fakeTimers() {
    const scheduled: { fn: () => void; ms: number; cleared: boolean }[] = []
    const timers: SweepTimers = {
      setInterval: (fn, ms) => {
        scheduled.push({ fn, ms, cleared: false })
        return scheduled.length - 1
      },
      clearInterval: (handle) => {
        const entry = scheduled[handle as number]
        if (entry) entry.cleared = true
      },
    }
    return { scheduled, timers }
  }

  describe('the shipped values (ADR 7 Am. 1 D11.6 freezes both cadences)', () => {
    it('the client plane sweeps at 15s with a 16 MB budget', () => {
      expect(CLIENT_PLANE_LIVENESS.peer).toBe('client')
      expect(CLIENT_PLANE_LIVENESS.heartbeatIntervalMs).toBe(15_000)
      expect(CLIENT_PLANE_LIVENESS.sendBufferLimitBytes).toBe(16 * 1024 * 1024)
      expect(CLIENT_PLANE_LIVENESS.lossySendBufferLimitBytes).toBe(256 * 1024)
    })

    it('the daemon plane sweeps at 10s with a 16 MB budget', () => {
      expect(DAEMON_PLANE_LIVENESS.peer).toBe('daemon')
      expect(DAEMON_PLANE_LIVENESS.heartbeatIntervalMs).toBe(10_000)
      expect(DAEMON_PLANE_LIVENESS.sendBufferLimitBytes).toBe(16 * 1024 * 1024)
    })

    it('the daemon link is swept STRICTLY more often than the client link', () => {
      // The asymmetry itself, stated as a property rather than as two literals: a
      // wedged daemon is silent and total (no `close`, no self-heal), a departed
      // browser reconnects on its own. Equalising the two cadences would pass both
      // tests above only by changing a literal each reviewer would see; this fails
      // on any change that erases the ordering.
      expect(DAEMON_PLANE_LIVENESS.heartbeatIntervalMs).toBeLessThan(
        CLIENT_PLANE_LIVENESS.heartbeatIntervalMs,
      )
    })
  })

  describe('sink() — the budget binds from the policy, not from the call site', () => {
    const tiny = definePlaneLiveness({
      peer: 'client',
      heartbeatIntervalMs: 1,
      sendBufferLimitBytes: 100,
      lossySendBufferLimitBytes: 10,
    })

    it('sends through a socket under THIS policy s budget', () => {
      const ws = fakeSendSocket({ bufferedAmount: 100 })
      tiny.sink(ws).send({ type: 'pong' })
      expect(ws.send).toHaveBeenCalledOnce()
      expect(ws.terminate).not.toHaveBeenCalled()
    })

    it('terminates a socket over THIS policy s budget — far below the shipped 16 MB', () => {
      // 101 bytes is ~6 orders of magnitude under the shipped cap. A `sink()` that
      // hard-coded 16 MB (or read the other plane's constant) would send here.
      const ws = fakeSendSocket({ bufferedAmount: 101 })
      tiny.sink(ws).send({ type: 'pong' })
      expect(ws.send).not.toHaveBeenCalled()
      expect(ws.terminate).toHaveBeenCalledOnce()
    })

    it('drops stream frames over the lower budget without terminating control', () => {
      const ws = fakeSendSocket({ bufferedAmount: 11 })
      const sink = tiny.sink(ws)
      expect(sink.sendLossy({ type: 'pong' })).toBe(false)
      expect(ws.send).not.toHaveBeenCalled()
      expect(ws.terminate).not.toHaveBeenCalled()

      // The same socket remains below the control budget and stays usable.
      sink.send({ type: 'pong' })
      expect(ws.send).toHaveBeenCalledOnce()
      expect(ws.terminate).not.toHaveBeenCalled()
    })

    it('applies the same control and lossy budgets to binary frames', () => {
      const atStreamBudget = fakeSendSocket({ bufferedAmount: 10 })
      const streamSink = tiny.sink(atStreamBudget)
      expect(streamSink.sendBinaryLossy(Uint8Array.of(1, 2, 3))).toBe(true)
      expect(atStreamBudget.sendBinary).toHaveBeenCalledWith(Uint8Array.of(1, 2, 3), false)

      const overStreamBudget = fakeSendSocket({ bufferedAmount: 11 })
      const overSink = tiny.sink(overStreamBudget)
      expect(overSink.sendBinaryLossy(Uint8Array.of(4))).toBe(false)
      expect(overStreamBudget.terminate).not.toHaveBeenCalled()
      overSink.sendBinary(Uint8Array.of(5))
      expect(overStreamBudget.sendBinary).toHaveBeenCalledOnce()
    })

    it('sends stream frames at the lower budget boundary', () => {
      const ws = fakeSendSocket({ bufferedAmount: 10 })
      expect(tiny.sink(ws).sendLossy({ type: 'pong' })).toBe(true)
      expect(ws.send).toHaveBeenCalledOnce()
      expect(ws.terminate).not.toHaveBeenCalled()
    })

    it('the two shipped planes hand out sinks that each carry their own peer s budget', () => {
      // Both are 16 MB today, so this cannot distinguish them by value — it pins
      // that each policy is independently usable and neither delegates to a shared
      // mutable limit. The value-distinguishing case is the synthetic policy above.
      for (const policy of [CLIENT_PLANE_LIVENESS, DAEMON_PLANE_LIVENESS]) {
        const over = fakeSendSocket({ bufferedAmount: policy.sendBufferLimitBytes + 1 })
        const under = fakeSendSocket({ bufferedAmount: policy.sendBufferLimitBytes })
        policy.sink(over).send({ type: 'pong' })
        policy.sink(under).send({ type: 'pong' })
        expect(over.terminate, `${policy.peer} over budget`).toHaveBeenCalledOnce()
        expect(under.send, `${policy.peer} at budget`).toHaveBeenCalledOnce()
      }
    })
  })

  describe('startHeartbeat() — the cadence binds from the policy, on an injected clock', () => {
    it('schedules the sweep at THIS policy s interval', () => {
      const { scheduled, timers } = fakeTimers()
      definePlaneLiveness({
        peer: 'daemon',
        heartbeatIntervalMs: 777,
        sendBufferLimitBytes: 1,
      }).startHeartbeat([], new WeakSet(), timers)
      expect(scheduled).toHaveLength(1)
      expect(scheduled[0]?.ms).toBe(777)
    })

    it('each shipped plane schedules at its own cadence, not the other s', () => {
      // The regression this replaces: `ws-server.ts` used to build both intervals
      // itself, so pairing the client socket set with the daemon interval (or vice
      // versa) compiled, type-checked and passed every test in the repo.
      const { scheduled, timers } = fakeTimers()
      CLIENT_PLANE_LIVENESS.startHeartbeat([], new WeakSet(), timers)
      DAEMON_PLANE_LIVENESS.startHeartbeat([], new WeakSet(), timers)
      expect(scheduled.map((s) => s.ms)).toEqual([15_000, 10_000])
    })

    it('a tick sweeps the live set — including sockets added AFTER it started', () => {
      // `wss.clients` is mutated by the ws layer as peers connect; a heartbeat that
      // snapshotted the set at start would never sweep a socket that connected
      // afterwards, which under a reattach storm is EVERY socket.
      const { scheduled, timers } = fakeTimers()
      const sockets = new Set<HeartbeatSocket>()
      const alive = new WeakSet<HeartbeatSocket>()
      CLIENT_PLANE_LIVENESS.startHeartbeat(sockets, alive, timers)

      const late = fakeSocket()
      sockets.add(late)
      alive.add(late)
      scheduled[0]?.fn() // marked alive → pinged, mark cleared
      expect(late.ping).toHaveBeenCalledOnce()
      expect(late.terminate).not.toHaveBeenCalled()
      scheduled[0]?.fn() // no pong arrived → reaped, two sweeps after joining
      expect(late.terminate).toHaveBeenCalledOnce()
    })

    it('stop() clears its OWN timer and leaves the other plane s running', () => {
      const { scheduled, timers } = fakeTimers()
      const client = CLIENT_PLANE_LIVENESS.startHeartbeat([], new WeakSet(), timers)
      DAEMON_PLANE_LIVENESS.startHeartbeat([], new WeakSet(), timers)
      client.stop()
      expect(scheduled.map((s) => s.cleared)).toEqual([true, false])
    })
  })

  describe('the gateway wires each socket set to its own plane', () => {
    // The one thing the policy objects cannot enforce for themselves: which
    // SOCKET SET each is handed. Mutating `attachWebSockets` to pair the CLIENT
    // set with the DAEMON plane's policy compiled and survived 45 tests across
    // four suites — the interval travels with the policy, so that mutant silently
    // swept browsers on the daemon's 10s cadence. It is caught here by cadence:
    // the mutant schedules [10_000, 10_000], not [15_000, 10_000].
    //
    // No real HTTP server: `attachWebSockets` only registers an `upgrade`
    // listener, and both `WebSocketServer`s are `noServer`. So this stays in the
    // unit lane, with an injected clock and nothing to bind or tear down.
    // No workspace is loaded: close() walks the loaded compositions (POD-8102).
    const unusedRegistry = {
      live: { loadedIds: () => [], loaded: () => undefined },
    } as unknown as Parameters<typeof attachWebSockets>[0]

    it('schedules the client sweep at 15s and the daemon sweep at 10s', async () => {
      const { scheduled, timers } = fakeTimers()
      const handle = attachWebSockets(
        unusedRegistry,
        { bindWorkspace: noUpgradeExpected },
        { timers },
      )
      expect(scheduled.map((s) => s.ms)).toEqual([15_000, 10_000])
      void (await handle.close())
    })

    it('close() stops BOTH sweeps', async () => {
      // A leaked sweep keeps terminating sockets on a gateway that is shutting
      // down, and (before `unref`) would hold the process open.
      const { scheduled, timers } = fakeTimers()
      const handle = attachWebSockets(
        unusedRegistry,
        { bindWorkspace: noUpgradeExpected },
        { timers },
      )
      void (await handle.close())
      expect(scheduled.map((s) => s.cleared)).toEqual([true, true])
    })
  })
})
