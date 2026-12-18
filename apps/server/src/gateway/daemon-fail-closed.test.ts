/**
 * FAIL CLOSED ON THE `/daemon` EDGE (POD-389 AC 7).
 *
 * An unpaired, unrecognised or REVOKED daemon is rejected — not admitted with
 * reduced trust — and a rejected socket stays rejected: nothing it says
 * afterwards reaches a feature port. The local daemon is checked against the
 * SAME bar as a remote one, because the all-in-one deployment (§3.1.4 M4) is the
 * sharpest case: when the server runs on someone's Mac the local daemon IS that
 * Mac, and `use` is a code-execution boundary.
 *
 * Every assertion here is a NEGATIVE one, so the suite opens by proving the
 * instrument can say YES: a good hello on the same fixture must attach and route.
 */

import { createHash } from 'node:crypto'
import { asMachineId, asSessionId, firstAdminMemberId, type MachineId } from '@podium/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { wireDaemonSocket } from '../live/gateway/daemon-socket'
import { SessionRegistry } from '../live/relay'
import { openTestStore } from '../test-support/open-test-store'
import { DEFAULT_WORKSPACE_RATES, WorkspaceRateLimiter } from '../workspace-rates'
import { DaemonFrameMeter } from './daemon-frame-meter'

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')

function fakeWs() {
  const sent: string[] = []
  const handlers: Record<string, Array<(...a: unknown[]) => void>> = {}
  return {
    sent,
    readyState: 1,
    send: (s: string) => sent.push(s),
    on: (ev: string, cb: (...a: unknown[]) => void) => {
      const listeners = handlers[ev] ?? []
      listeners.push(cb)
      handlers[ev] = listeners
    },
    emit: async (ev: string, ...a: unknown[]) => {
      for (const handler of handlers[ev] ?? []) await handler(...a)
    },
    /**
     * Deliver WITHOUT awaiting, which is what the socket does when two frames
     * arrive in one read. `emit` above awaits each handler and therefore makes
     * every delivery sequential — it cannot express two frames in flight at once.
     */
    emitConcurrently: (ev: string, ...a: unknown[]): unknown[] =>
      (handlers[ev] ?? []).map((handler) => handler(...a)),
  }
}

const frame = (v: unknown): string => JSON.stringify(v)

const A_ROUTABLE_FRAME = {
  type: 'bind',
  sessionId: asSessionId('s1'),
  cmd: 'claude',
  cwd: '/tmp',
  agentKind: 'claude-code',
  geometry: { cols: 80, rows: 24 },
}

/** A registry with `machines` rows and spies on the gateway's two entry points. */
async function harness(machines: { id: string; token: string }[], hostMachineId?: MachineId) {
  const store = await openTestStore(':memory:', hostMachineId)
  for (const m of machines) {
    await store.machines.upsertMachine({
      id: m.id,
      name: m.id,
      hostname: m.id,
      tokenHash: sha256(m.token),
      ownerUserId: firstAdminMemberId(),
    })
  }
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  const attach = vi.spyOn(reg.gateway, 'attachDaemon')
  const route = vi.spyOn(reg.gateway, 'routeDaemonFrame').mockResolvedValue(undefined)
  const ws = fakeWs()
  wireDaemonSocket(ws as never, reg, reg.workspaceId)
  return { store, reg, ws, attach, route }
}

describe('the instrument', () => {
  it('attaches and routes for a daemon that IS recognised', async () => {
    // Without this, every refusal below could be a socket that routes nothing at
    // all — a refusal-only suite that would pass against a broken wiring.
    const h = await harness([{ id: 'm1', token: 'tok' }])
    await h.ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm1', token: 'tok', hostname: 'm1' }),
    )
    expect(h.attach).toHaveBeenCalledTimes(1)
    await h.ws.emit('message', frame(A_ROUTABLE_FRAME))
    expect(h.route).toHaveBeenCalledTimes(1)
  })
})

describe('a daemon that cannot prove who it is', () => {
  it('rejects an UNPAIRED machine and admits nothing', async () => {
    const h = await harness([])
    await h.ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'ghost', token: 'whatever', hostname: 'ghost' }),
    )
    expect(h.attach).not.toHaveBeenCalled()
    expect(h.ws.sent.some((s) => s.includes('helloRejected'))).toBe(true)
  })

  it('rejects a REVOKED credential — the machine row alone is not admission', async () => {
    // Rotating the token is revocation of the old one. The machine still exists,
    // is still named, and is still in the fleet; a daemon holding the previous
    // secret must get nothing, not a degraded session.
    const h = await harness([{ id: 'm1', token: 'old' }])
    await h.store.machines.upsertMachine({
      id: 'm1',
      name: 'm1',
      hostname: 'm1',
      tokenHash: sha256('rotated'),
      ownerUserId: firstAdminMemberId(),
    })
    await h.ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm1', token: 'old', hostname: 'm1' }),
    )
    expect(h.attach).not.toHaveBeenCalled()
    expect(h.ws.sent.some((s) => s.includes('helloRejected'))).toBe(true)
  })

  it('rejects a valid token presented under ANOTHER machine id, rather than rebinding', async () => {
    const h = await harness([
      { id: 'm1', token: 'tok1' },
      { id: 'm2', token: 'tok2' },
    ])
    await h.ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm2', token: 'tok1', hostname: 'm2' }),
    )
    expect(h.attach).not.toHaveBeenCalled()
  })

  it('keeps a REJECTED socket rejected: later frames reach no feature port', async () => {
    const h = await harness([{ id: 'm1', token: 'tok' }])
    await h.ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm1', token: 'wrong', hostname: 'm1' }),
    )
    expect(h.attach).not.toHaveBeenCalled()
    // A retry with the CORRECT token on the same socket must not succeed — a
    // socket that can retry into a usable connection is an oracle for guessing.
    await h.ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm1', token: 'tok', hostname: 'm1' }),
    )
    expect(h.attach).not.toHaveBeenCalled()
    // And application traffic never routes.
    await h.ws.emit('message', frame(A_ROUTABLE_FRAME))
    expect(h.route).not.toHaveBeenCalled()
  })

  it('drops pre-auth application traffic without creating a principal', async () => {
    const h = await harness([{ id: 'm1', token: 'tok' }])
    await h.ws.emit('message', frame(A_ROUTABLE_FRAME))
    expect(h.route).not.toHaveBeenCalled()
    expect(h.attach).not.toHaveBeenCalled()
    // Closing an unattached socket must not detach a machine that may have a
    // healthy daemon on another socket.
    const detach = vi.spyOn(h.reg.gateway, 'detachDaemon')
    await h.ws.emit('close')
    expect(detach).not.toHaveBeenCalled()
  })
})

describe('the local socket confers no more than a remote pairing', () => {
  it('refuses the local machine with a bad credential, exactly as it refuses a remote', async () => {
    // M4, the all-in-one case: the local daemon has no bootstrap special case.
    const hostMachineId = asMachineId('test-host')
    const local = await harness([{ id: hostMachineId, token: 'sekret' }], hostMachineId)
    await local.ws.emit(
      'message',
      frame({ type: 'hello', machineId: hostMachineId, token: 'wrong', hostname: 'thishost' }),
    )
    const remote = await harness([{ id: 'm1', token: 'sekret' }])
    await remote.ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm1', token: 'wrong', hostname: 'box' }),
    )
    expect(local.attach).not.toHaveBeenCalled()
    expect(remote.attach).not.toHaveBeenCalled()
    expect(local.ws.sent.map((s) => JSON.parse(s).type)).toEqual(
      remote.ws.sent.map((s) => JSON.parse(s).type),
    )
  })

  it('gives the local machine the same principal SHAPE a remote one gets', async () => {
    // Same kind, same capability form, a per-connection device: nothing about
    // being local widens what the principal carries.
    const hostMachineId = asMachineId('test-host')
    const local = await harness([{ id: hostMachineId, token: 'sekret' }], hostMachineId)
    await local.ws.emit(
      'message',
      frame({ type: 'hello', machineId: hostMachineId, token: 'sekret', hostname: 'thishost' }),
    )
    const remote = await harness([{ id: 'm1', token: 'tok' }])
    await remote.ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm1', token: 'tok', hostname: 'b' }),
    )

    const localPrincipal = local.attach.mock.calls[0]?.[0] as Record<string, string>
    const remotePrincipal = remote.attach.mock.calls[0]?.[0] as Record<string, string>
    expect(Object.keys(localPrincipal).sort()).toEqual(Object.keys(remotePrincipal).sort())
    expect(localPrincipal.kind).toBe('machine')
    expect(remotePrincipal.kind).toBe('machine')
    expect(localPrincipal.capability).toBe(`cap:machine:${hostMachineId}`)
    expect(remotePrincipal.capability).toBe('cap:machine:m1')
    expect(localPrincipal.device).toMatch(/^daemon-\d+$/)
  })
})

/**
 * ADMISSION IS ONE-AT-A-TIME, EVEN WHEN THE FRAMES ARE NOT (POD-3469).
 *
 * Authenticating a hello is asynchronous — it reads the machines table — so the
 * acceptor's "second hello on an established connection" refusal cannot help
 * here: that state is only reached AFTER the credential lookup resolves. Two
 * hellos delivered in the same tick would both pass the guard while the first
 * lookup is still in flight, and the socket would attach the daemon twice.
 *
 * The socket closes that window by serializing pre-auth frames onto one chain,
 * so the acceptor sees them strictly in order. The existing refusal test sends
 * its second hello AFTER awaiting the first, so it is sequential by construction
 * and cannot observe this; that is why this case is written separately.
 */
describe('two hello frames arriving in one tick', () => {
  it('attaches the daemon exactly once', async () => {
    const h = await harness([{ id: 'm1', token: 'tok' }])
    const hello = frame({ type: 'hello', machineId: 'm1', token: 'tok', hostname: 'm1' })

    await Promise.all([
      ...h.ws.emitConcurrently('message', hello),
      ...h.ws.emitConcurrently('message', hello),
    ])

    expect(h.attach).toHaveBeenCalledTimes(1)
  })
})

describe('open agent relay calls on one daemon link', () => {
  let h: Awaited<ReturnType<typeof harness>>
  let pending: ReturnType<typeof deferred>
  function deferred() {
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
      resolve = done
    })
    return { promise, resolve }
  }
  const relay = (requestId: string, input?: unknown) =>
    frame({
      type: 'agentRelayRequest',
      requestId,
      sessionId: asSessionId('s1'),
      router: 'lock',
      proc: 'acquire',
      input,
    })
  const results = (ws = h.ws) =>
    ws.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === 'agentRelayResult')
  const fill = async (count: number) => {
    const deliveries: unknown[] = []
    for (let n = 0; n < count; n++)
      deliveries.push(...h.ws.emitConcurrently('message', relay(`relay-${n}`)))
    await Promise.all(deliveries)
  }

  beforeEach(async () => {
    h = await harness([
      { id: 'm1', token: 'tok' },
      { id: 'm2', token: 'other' },
    ])
    await h.ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm1', token: 'tok', hostname: 'box' }),
    )
    pending = deferred()
    h.route.mockReturnValue(pending.promise)
  })

  afterEach(async () => {
    pending.resolve()
    await h.reg.dispose()
    await h.store.close()
    vi.restoreAllMocks()
  })

  it('refuses excess relay calls before starting their handlers', async () => {
    // These handlers may wait minutes for frames that arrive later on THIS link. A frame
    // rate alone still admits arbitrarily many of them while earlier calls remain open.
    await fill(65)
    expect(h.route).toHaveBeenCalledTimes(64)
    expect(results()).toEqual([
      {
        type: 'agentRelayResult',
        requestId: 'relay-64',
        ok: false,
        error: 'too many open agent relay calls on this connection',
      },
    ])
    await h.ws.emit('message', relay('still-full'))
    expect(h.route).toHaveBeenCalledTimes(64)
    expect(results().map((m) => m.requestId)).toEqual(['relay-64', 'still-full'])
  })

  it('lets later frames through the frame meter to complete a full set of open relays', async () => {
    h.route.mockImplementation((_principal, message) => {
      if (message.type === 'agentRelayRequest') return pending.promise
      pending.resolve()
      return Promise.resolve()
    })
    const limiter = new WorkspaceRateLimiter({ rates: DEFAULT_WORKSPACE_RATES, now: () => 0 })
    const overflow = vi.fn()
    const meter = new DaemonFrameMeter({
      limiter,
      ledger: limiter.links,
      workspaceId: h.reg.workspaceId,
      timers: { setTimeout, clearTimeout: (handle) => clearTimeout(handle as never) },
      elapsed: () => 0,
      handle: (raw) => h.ws.emit('message', raw),
      overflow,
    })
    try {
      for (let n = 0; n < 64; n++) meter.offer(relay(`relay-${n}`))
      // The relay handlers are all still waiting, but do not hold frame-meter slots.
      await vi.waitFor(() => expect(meter.inFlightFrames).toBe(0))
      expect(h.route).toHaveBeenCalledTimes(64)
      meter.offer(frame(A_ROUTABLE_FRAME))
      await pending.promise
      await h.ws.emit('message', relay('after-completion'))
      expect(h.route).toHaveBeenCalledTimes(66)
      expect(results()).toEqual([])
      expect(overflow).not.toHaveBeenCalled()
    } finally {
      meter.dispose()
    }
  })

  it.each([
    'resolve',
    'reject',
    'throw',
  ] as const)('reclaims a relay slot after %s', async (end) => {
    await fill(63)
    h.route.mockImplementationOnce(() => {
      if (end === 'throw') throw new Error('test handler failed before returning')
      return end === 'reject' ? Promise.reject(new Error('test handler failed')) : Promise.resolve()
    })
    await h.ws.emit('message', relay('ending'))
    await h.ws.emit('message', relay('replacement'))
    expect(h.route).toHaveBeenCalledTimes(65)
    await h.ws.emit('message', relay('full-again'))
    expect(h.route).toHaveBeenCalledTimes(65)
    expect(results().map((m) => m.requestId)).toEqual(['full-again'])
  })

  it('bounds retained request bytes after inflate using UTF-8 bytes and reclaims them on settle', async () => {
    const input = 'é'.repeat(4 * 1024 * 1024)
    // Each request is just over 8 MiB in UTF-8; two are under 16 MiB in JS characters.
    await h.ws.emit('message', relay('large-1', input))
    await h.ws.emit('message', relay('large-2', input))
    expect(h.route).toHaveBeenCalledTimes(1)
    expect(results()).toEqual([expect.objectContaining({ requestId: 'large-2', ok: false })])
    pending.resolve()
    await pending.promise
    await h.ws.emit('message', relay('large-3', input))
    expect(h.route).toHaveBeenCalledTimes(2)
    expect(results()).toHaveLength(1)
  })

  it('gives another link its own relay capacity', async () => {
    await fill(65)
    const other = fakeWs()
    wireDaemonSocket(other as never, h.reg, h.reg.workspaceId)
    await other.emit(
      'message',
      frame({ type: 'hello', machineId: 'm2', token: 'other', hostname: 'other-box' }),
    )
    await other.emit('message', relay('other-link'))
    expect(h.route).toHaveBeenCalledTimes(65)
    expect(results(other)).toEqual([])
    expect(results()).toHaveLength(1)
  })
})

describe('an old daemon’s retired runtime event (POD-9055)', () => {
  const envelope = {
    at: '2026-12-18T00:00:00.000Z',
    provenance: 'live',
    observerGeneration: 1,
    turnEpoch: 1,
  }
  it('acknowledges a transcript-reset and drops it; the daemon’s later events still arrive', async () => {
    const h = await harness([{ id: 'm1', token: 'tok' }])
    await h.ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm1', token: 'tok', hostname: 'm1' }),
    )
    expect(h.attach).toHaveBeenCalledTimes(1)
    // What a daemon at wire version 3 or 4 sends after a restart: its history as one reset.
    await h.ws.emit(
      'message',
      frame({
        type: 'runtimeEvent',
        sessionId: 's1',
        deliveryId: 'reset-1',
        event: {
          ...envelope,
          t: 'transcript-reset',
          items: [{ id: 'old', role: 'assistant', text: 'history' }],
          cursor: { segmentId: 'seg', components: { seq: 1 } },
        },
      }),
    )
    const acks = () =>
      h.ws.sent
        .map((s) => JSON.parse(s) as { type: string; deliveryId?: string; outcome?: string })
        .filter((m) => m.type === 'runtimeEventAck')
    // Acknowledged as delivered, so its outbox moves on (a frame that failed to parse would get
    // no ack and be resent forever); routed nowhere.
    expect(acks()).toEqual([
      { type: 'runtimeEventAck', deliveryId: 'reset-1', outcome: 'committed' },
    ])
    expect(h.route).not.toHaveBeenCalled()
    // The same daemon's next event, and its old `transcriptDelta`, still reach the gateway.
    await h.ws.emit(
      'message',
      frame({
        type: 'runtimeEvent',
        sessionId: 's1',
        deliveryId: 'item-2',
        event: {
          ...envelope,
          t: 'item',
          item: { kind: 'complete', item: { id: 'new', role: 'assistant', text: 'live' } },
          cursor: { segmentId: 'seg', components: { seq: 2 } },
        },
      }),
    )
    await h.ws.emit(
      'message',
      frame({ type: 'transcriptDelta', sessionId: 's1', items: [], reset: true }),
    )
    expect(h.route.mock.calls.map(([, message]) => message.type)).toEqual([
      'runtimeEvent',
      'transcriptDelta',
    ])
  })
})
