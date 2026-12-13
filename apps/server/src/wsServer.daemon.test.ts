import { createHash } from 'node:crypto'
import { asMachineId, asSessionId, asUserId, firstAdminMemberId } from '@podium/model'
import { DAEMON_WIRE_VERSION } from '@podium/protocol'
import { CAP_MACHINE_REPORTS_V1 } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { PairingManager } from './hub/pairing'
import { wireDaemonSocket } from './live/gateway/daemon-socket'
import { SessionRegistry } from './live/relay'
import { captureLogs } from './test-support/capture-logs'
import { settleLocalRefresh } from './test-support/local-refresh'
import { openTestStore } from './test-support/open-test-store'

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')

/**
 * The gateway is handed a MACHINE PRINCIPAL, not a machine id (POD-389). Asserting
 * the shape — not just the id — is what keeps a future change from quietly
 * substituting a payload-derived value or an ambient operator identity on the
 * daemon path.
 */
const machinePrincipal = (machine: string) =>
  expect.objectContaining({
    kind: 'machine',
    machine,
    device: expect.stringMatching(/^daemon-\d+$/),
  })

/** Minimal `ws` socket double: records sent frames, lets tests drive `message`/`close`. */
function fakeWs() {
  const sent: string[] = []
  const handlers: Record<string, Array<(...a: unknown[]) => void>> = {}
  return {
    sent,
    readyState: 1,
    terminate: vi.fn(),
    send: (s: string) => sent.push(s),
    on: (ev: string, cb: (...a: unknown[]) => void) => {
      const listeners = handlers[ev] ?? []
      listeners.push(cb)
      handlers[ev] = listeners
    },
    emit: async (ev: string, ...a: unknown[]) => {
      for (const handler of handlers[ev] ?? []) await handler(...a)
    },
  }
}

const frame = (value: unknown): string => JSON.stringify(value)

/**
 * NEVER LOGGED (credential management §8; POD-6906 S2). A daemon frame that can
 * carry a login file is named by its type only when it is dropped, never by a
 * parse error that may quote its fields. First in the file: the drop warning is
 * throttled per process, so no earlier drop may swallow it.
 */
describe('a dropped daemon frame that can carry a login file', () => {
  it('is logged by its type only', async () => {
    const store = await openTestStore(':memory:')
    await store.machines.upsertMachine({
      id: 'm-login',
      name: 'box',
      hostname: 'box',
      tokenHash: sha256('tok'),
      ownerUserId: firstAdminMemberId(),
    })
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm-login', token: 'tok', hostname: 'box' }),
    )
    expect(ws.sent.some((s) => s.includes('helloOk'))).toBe(true)
    /** Obviously fake. A schema error for a bad enum quotes the value it got. */
    const planted = 'FAKE-planted-login-file-7043'
    const logs = captureLogs()
    try {
      await ws.emit(
        'message',
        // A machine query answer carries the login file of `login.export` (POD-8027).
        frame({
          type: 'machineQueryAnswer',
          id: '00000000-0000-4000-8000-000000007043',
          ok: false,
          reason: planted,
          answer: { bundles: [{ kind: 'codex', contentBase64: planted }], unavailable: [] },
        }),
      )
      const drops = logs.at('warn').filter((r) => r.msg === 'dropped a malformed frame')
      expect(drops).toEqual([
        expect.objectContaining({ kind: 'daemon', frameType: 'machineQueryAnswer' }),
      ])
      expect(drops[0]).not.toHaveProperty('err')
      expect(logs.text()).not.toContain(planted)
    } finally {
      logs.restore()
    }
  })
})

describe('daemon socket auth', () => {
  it('ignores a pre-auth non-handshake frame, then attaches on a valid hello', async () => {
    const store = await openTestStore(':memory:')
    await store.machines.upsertMachine({
      id: 'm1',
      name: 'box',
      hostname: 'box',
      tokenHash: sha256('tok'),
      ownerUserId: firstAdminMemberId(),
    })
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const attach = vi.spyOn(reg.gateway, 'attachDaemon')
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)

    // First frame is junk (not a handshake) → ignored, no attach.
    await ws.emit('message', frame({ type: 'input', sessionId: asSessionId('s'), data: '' }))
    expect(attach).not.toHaveBeenCalled()

    // A valid hello whose token is in the store → attach + helloOk.
    await ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm1', token: 'tok', hostname: 'box' }),
    )
    expect(attach).toHaveBeenCalledWith(
      machinePrincipal('m1'),
      expect.objectContaining({ send: expect.any(Function), sendInput: expect.any(Function) }),
      // POD-3239: the caps THIS socket negotiated travel with the attach, so the
      // machine registry's answer to "can this daemon do X" is the live one.
      expect.any(Array),
    )
    expect(ws.sent.some((s) => s.includes('helloOk'))).toBe(true)
  })

  it('the pre-registered local machine authenticates via the normal hello + routes control', async () => {
    const store = await openTestStore(':memory:')
    // The local machine is a normal registered machine: the server provisioned it at
    // startup (ensureHostMachine) with a server-owned credential. Its same-host daemon
    // then authenticates through the same hello path as any remote — no special case.
    await store.machines.upsertMachine({
      id: 'local',
      name: 'thishost',
      hostname: 'thishost',
      tokenHash: sha256('sekret'),
      ownerUserId: firstAdminMemberId(),
    })
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const attach = vi.spyOn(reg.gateway, 'attachDaemon')
    const onMsg = vi.spyOn(reg.gateway, 'routeDaemonFrame')
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)

    await ws.emit(
      'message',
      frame({
        type: 'hello',
        machineId: 'local',
        token: 'sekret',
        hostname: 'thishost',
      }),
    )
    expect(attach).toHaveBeenCalledWith(
      machinePrincipal('local'),
      expect.objectContaining({ send: expect.any(Function), sendInput: expect.any(Function) }),
      // POD-3239: the caps THIS socket negotiated travel with the attach, so the
      // machine registry's answer to "can this daemon do X" is the live one.
      expect.any(Array),
    )
    expect(ws.sent.some((s) => s.includes('helloOk'))).toBe(true)

    // A subsequent (post-auth) frame routes through the gateway mux under the
    // principal the TRANSPORT resolved — the frame body never names a machine.
    await ws.emit(
      'message',
      frame({
        type: 'bind',
        sessionId: asSessionId('s1'),
        cmd: 'claude',
        cwd: '/tmp',
        agentKind: 'claude-code',
        geometry: { cols: 80, rows: 24 },
      }),
    )
    expect(onMsg).toHaveBeenCalledWith(
      machinePrincipal('local'),
      expect.objectContaining({ type: 'bind', sessionId: asSessionId('s1') }),
      reg.workspaceId,
    )

    // PAYLOAD IDENTITY IS INERT (ADR 3 D7). The same frame carrying a hostile
    // `machineId` routes under the SAME transport principal: the claim is not
    // read, not merged, and not even representable in the routed argument.
    onMsg.mockClear()
    await ws.emit(
      'message',
      frame({
        type: 'bind',
        sessionId: asSessionId('s2'),
        cmd: 'claude',
        cwd: '/tmp',
        agentKind: 'claude-code',
        geometry: { cols: 80, rows: 24 },
        machineId: 'attacker',
      }),
    )
    expect(onMsg).toHaveBeenCalledWith(
      machinePrincipal('local'),
      expect.objectContaining({ type: 'bind', sessionId: asSessionId('s2') }),
      reg.workspaceId,
    )
    expect(onMsg.mock.calls[0]?.[0]).not.toBe('attacker')
  })

  it('rejects an unknown hello with helloRejected and does not attach', async () => {
    const store = await openTestStore(':memory:')
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const attach = vi.spyOn(reg.gateway, 'attachDaemon')
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)

    await ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'ghost', token: 'nope', hostname: 'box' }),
    )
    expect(attach).not.toHaveBeenCalled()
    expect(ws.sent.some((s) => s.includes('helloRejected'))).toBe(true)
  })

  it('an old daemon pair frame is refused without issuing a new bearer credential', async () => {
    const store = await openTestStore(':memory:')
    // Pairing is a hub-role capability, injected the way server assembly does it.
    const reg = await SessionRegistry.create(store, undefined, {
      instanceId: 'default',
      pairing: new PairingManager({ store }),
    })
    const attach = vi.spyOn(reg.gateway, 'attachDaemon')
    const code = await reg.live.machines.mintPairingCode()
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)

    await ws.emit(
      'message',
      frame({
        type: 'pair',
        code,
        machineId: 'mNew',
        hostname: 'newbox',
        name: 'newbox',
      }),
    )
    expect(ws.sent.map((s) => JSON.parse(s))).toContainEqual(
      expect.objectContaining({ type: 'pairRejected' }),
    )
    expect(attach).not.toHaveBeenCalled()
    expect(await store.machines.getMachine('mNew')).toBeUndefined()
  })

  it('detaches the machine on close', async () => {
    const store = await openTestStore(':memory:')
    await store.machines.upsertMachine({
      id: 'm1',
      name: 'h',
      hostname: 'h',
      tokenHash: sha256('tok'),
      ownerUserId: firstAdminMemberId(),
    })
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const attach = vi.spyOn(reg.gateway, 'attachDaemon')
    const detach = vi.spyOn(reg.gateway, 'detachDaemon')
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit('message', frame({ type: 'hello', machineId: 'm1', token: 'tok', hostname: 'h' }))
    await ws.emit('close')
    // Close detaches against THIS socket's transport, so a superseded socket's late
    // close can't evict a daemon that has already reconnected. Pin the identity:
    // the object handed to detach must be the one this socket attached with.
    expect(detach).toHaveBeenCalledWith(machinePrincipal('m1'), expect.anything())
    // toHaveBeenCalledWith compares structurally, so identity needs its own check.
    expect(detach.mock.calls[0]?.[1]).toBe(attach.mock.calls[0]?.[1])
  })

  it('does not detach when the socket closes before it ever attached', async () => {
    const store = await openTestStore(':memory:')
    await store.machines.upsertMachine({
      id: 'm1',
      name: 'h',
      hostname: 'h',
      tokenHash: sha256('tok'),
      ownerUserId: firstAdminMemberId(),
    })
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const detach = vi.spyOn(reg.gateway, 'detachDaemon')
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    // A failed handshake (bad token) never attaches — closing must not detach the
    // machine, which may well have a healthy daemon on another socket.
    await ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm1', token: 'wrong', hostname: 'h' }),
    )
    await ws.emit('close')
    expect(detach).not.toHaveBeenCalled()
  })
})

/**
 * THE FIRST FRAMES AFTER THE HANDSHAKE REPLY (POD-8655). The reply goes out before the attach,
 * and an attach with frames queued for the machine judges them first (POD-6293), with the
 * machine not yet linked here. A daemon answers the reply at once with its report handshake;
 * handled in that gap, the server's answer (`machineReportsResume`) was dropped for want of a
 * link, and the machine's reports never started.
 */
describe('a daemon frame that arrives while the attach judges queued frames', () => {
  it('is handled once the machine is linked, so the report handshake is answered', async () => {
    const store = await openTestStore(':memory:')
    await store.machines.upsertMachine({
      id: 'm-fenced',
      name: 'box',
      hostname: 'box',
      tokenHash: sha256('tok'),
      ownerUserId: firstAdminMemberId(),
    })
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const machineId = asMachineId('m-fenced')
    const machines = reg.live.machines
    // A priority queued while the machine was away: the attach must judge it.
    await machines.toMachine(machineId, {
      type: 'sessionPriority',
      sessionId: asSessionId('s-queued'),
      priority: 0,
      nativeView: false,
      attached: false,
    })
    // The judgement is held until the test lets it go, so the gap is not a matter of timing.
    let releaseFence!: () => void
    const fenceHeld = new Promise<void>((resolve) => {
      releaseFence = resolve
    })
    const judge = machines.fenceQueued.bind(machines)
    const fence = vi.spyOn(machines, 'fenceQueued').mockImplementation(async (id) => {
      await fenceHeld
      return await judge(id)
    })
    // Whether the machine was linked here when each frame reached the gateway.
    const linkedAtRoute: Array<{ type: string; linked: boolean }> = []
    const route = reg.gateway.routeDaemonFrame.bind(reg.gateway)
    vi.spyOn(reg.gateway, 'routeDaemonFrame').mockImplementation((peer, message, workspace) => {
      linkedAtRoute.push({ type: message.type, linked: machines.linkedHere(machineId) })
      return route(peer, message, workspace)
    })
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)

    const hello = ws.emit(
      'message',
      frame({
        type: 'peerHello',
        v: DAEMON_WIRE_VERSION,
        peerRole: 'machine',
        caps: [CAP_MACHINE_REPORTS_V1],
        credential: { kind: 'machineToken', token: 'tok', machineHint: 'm-fenced' },
        claims: { machineId: 'm-fenced', hostname: 'box' },
      }),
    )
    await vi.waitFor(() => expect(fence).toHaveBeenCalled())
    expect(ws.sent[0]).toContain('peerHelloOk')
    expect(machines.linkedHere(machineId)).toBe(false)

    const state = ws.emit(
      'message',
      frame({
        type: 'machineReportsState',
        databaseId: 'fenced-daemon-database',
        epoch: 0,
        issued: 0,
        confirmed: 0,
        waiting: 0,
      }),
    )
    releaseFence()
    await Promise.all([hello, state])

    expect(linkedAtRoute).toEqual([{ type: 'machineReportsState', linked: true }])
    await vi.waitFor(() =>
      expect(ws.sent.filter((sent) => sent.includes('machineReportsResume'))).toHaveLength(1),
    )
  })
})

describe('revoked daemon connection', () => {
  it('terminates the old socket and refuses its subsequent frames and hello', async () => {
    const store = await openTestStore(':memory:')
    const id = asMachineId('revoked-daemon')
    await store.machines.upsertMachine({
      id,
      name: 'box',
      hostname: 'box',
      tokenHash: sha256('old-token'),
      ownerUserId: firstAdminMemberId(),
    })
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit(
      'message',
      frame({ type: 'hello', machineId: id, token: 'old-token', hostname: 'box' }),
    )
    expect(ws.sent.some((s) => s.includes('helloOk'))).toBe(true)
    const route = vi.spyOn(reg.gateway, 'routeDaemonFrame')
    await reg.live.machines.revokeMachine(id)
    await settleLocalRefresh(store)
    expect(ws.terminate).toHaveBeenCalledOnce()
    await ws.emit(
      'message',
      frame({
        type: 'machineQueryAnswer',
        id: 'a0a00000-0000-4000-8000-000000000001',
        ok: true,
        answer: { byAgent: {} },
      }),
    )
    expect(route).not.toHaveBeenCalled()
    const retry = fakeWs()
    wireDaemonSocket(retry as never, reg, reg.workspaceId)
    await retry.emit(
      'message',
      frame({ type: 'hello', machineId: id, token: 'old-token', hostname: 'box' }),
    )
    expect(retry.sent.some((s) => s.includes('helloRejected'))).toBe(true)
    await ws.emit('close')
  })
})
