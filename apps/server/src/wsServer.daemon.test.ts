import { createHash } from 'node:crypto'
import { asMachineId, asSessionId, firstAdminMemberId } from '@podium/model'
import { DAEMON_WIRE_VERSION, MIN_DAEMON_WIRE_VERSION } from '@podium/protocol'
import { CAP_MACHINE_COMMANDS_V1, CAP_MACHINE_REPORTS_V1 } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { PairingManager } from './hub/pairing'
import { wireDaemonSocket } from './live/gateway/daemon-socket'
import { SessionRegistry } from './live/relay'
import { createInterruptCommand } from './modules/sessions/interrupt-command'
import { captureLogs } from './test-support/capture-logs'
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

it.each([
  ['wire-3', { v: 3 }, 3],
  ['wire-4 (production)', { v: 4, vmin: 3 }, 4],
] as const)('server-first self-hosted rollout admits a %s daemon and delivers its update grant', async (_name, offer, agreed) => {
  const store = await openTestStore(':memory:')
  const machineId = asMachineId('rollout-machine')
  await store.machines.upsertMachine({
    id: machineId,
    name: 'box',
    hostname: 'box',
    tokenHash: sha256('rollout-token'),
    ownerUserId: firstAdminMemberId(),
  })
  await store.machines.setUpdateChannel(machineId, 'dev')
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  const ws = fakeWs()
  try {
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit(
      'message',
      frame({
        type: 'peerHello',
        ...offer,
        peerRole: 'machine',
        caps: ['update.delivery.feed'],
        credential: { kind: 'machineToken', token: 'rollout-token', machineHint: machineId },
        claims: { machineId, hostname: 'box' },
        build: { appVersion: '0.4.1-dev.22+aaaaaaa', installKind: 'installed' },
      }),
    )
    await vi.waitFor(() => expect(reg.live.machines.linkedHere(machineId)).toBe(true))
    expect(JSON.parse(ws.sent[0] ?? '{}')).toMatchObject({ type: 'peerHelloOk', v: agreed })
    const target = {
      version: '0.4.1-dev.23+bbbbbbb',
      critical: true,
      trust: 'instance' as const,
      daemonWire: { min: MIN_DAEMON_WIRE_VERSION, max: DAEMON_WIRE_VERSION },
      artifacts: { headless: { delivery: 'feed' as const, platforms: {} } },
    }
    await reg.live.updates.targets.setTarget('dev', target)
    expect(
      await reg.live.updates.authorizeMachine(machineId, {
        initiator: { kind: 'operation', step: 'machines' },
        eligibility: 'the operator approved the server-first self-hosted update',
      }),
    ).toMatchObject({ result: 'granted' })
    expect(ws.sent.map((raw) => JSON.parse(raw))).toContainEqual(
      expect.objectContaining({ type: 'updateGrant', target }),
    )
  } finally {
    await ws.emit('close')
    await reg.dispose()
    await store.close()
  }
})

// POD-9224: such a server announces no machine on the bus, so its open move was never asked about.
it('a paused server asks about its open move when a machine links, without holding its frames', async () => {
  const store = await openTestStore(':memory:')
  const machineId = asMachineId('new-server-machine')
  await store.machines.upsertMachine({
    id: machineId,
    name: 'box',
    hostname: 'box',
    tokenHash: sha256('move-token'),
    ownerUserId: firstAdminMemberId(),
  })
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  const fence = vi.spyOn(store, 'transferFenceActive', 'get').mockReturnValue(true)
  // Its answers arrive on this socket: a link that waited for the check would never end.
  const machineConnected = vi.fn(() => new Promise<void>(() => {}))
  Object.defineProperty(reg.live, 'serverTransfer', {
    value: { machineConnected },
    configurable: true,
  })
  const ws = fakeWs()
  try {
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit(
      'message',
      frame({
        type: 'peerHello',
        v: DAEMON_WIRE_VERSION,
        vmin: MIN_DAEMON_WIRE_VERSION,
        peerRole: 'machine',
        caps: [],
        credential: { kind: 'machineToken', token: 'move-token', machineHint: machineId },
        claims: { machineId, hostname: 'box' },
      }),
    )
    await vi.waitFor(() => expect(machineConnected).toHaveBeenCalledWith(machineId))
    expect(reg.live.machines.linkedHere(machineId)).toBe(true)
  } finally {
    fence.mockRestore()
    await ws.emit('close')
    await reg.dispose()
    await store.close()
  }
})

it('re-delivers an unacknowledged update grant after a link drop before any status', async () => {
  const store = await openTestStore(':memory:')
  const machineId = asMachineId('link-drop-machine')
  await store.machines.upsertMachine({
    id: machineId,
    name: 'box',
    hostname: 'box',
    tokenHash: sha256('link-drop-token'),
    ownerUserId: firstAdminMemberId(),
  })
  await store.machines.setUpdateChannel(machineId, 'dev')
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  const hello = (ws: ReturnType<typeof fakeWs>) =>
    ws.emit(
      'message',
      frame({
        type: 'peerHello',
        v: 4,
        vmin: 3,
        peerRole: 'machine',
        caps: ['update.delivery.feed'],
        credential: { kind: 'machineToken', token: 'link-drop-token', machineHint: machineId },
        claims: { machineId, hostname: 'box' },
        build: { appVersion: '0.4.1-dev.22+aaaaaaa', installKind: 'installed' },
      }),
    )
  const first = fakeWs()
  const second = fakeWs()
  try {
    wireDaemonSocket(first as never, reg, reg.workspaceId)
    await hello(first)
    await vi.waitFor(() => expect(reg.live.machines.linkedHere(machineId)).toBe(true))
    const target = {
      version: '0.4.1-dev.23+bbbbbbb',
      critical: true,
      trust: 'instance' as const,
      artifacts: { headless: { delivery: 'feed' as const, platforms: {} } },
    }
    await reg.live.updates.targets.setTarget('dev', target)
    expect(
      await reg.live.updates.authorizeMachine(machineId, {
        initiator: { kind: 'operator-apply' },
        eligibility: 'the operator approved this machine update',
      }),
    ).toMatchObject({ result: 'granted' })
    const firstGrant = first.sent
      .map((raw) => JSON.parse(raw))
      .find((message) => message.type === 'updateGrant')
    expect(firstGrant).toBeDefined()

    // The link drops before the daemon acknowledges the grant.
    await first.emit('close')
    await vi.waitFor(() => expect(reg.live.machines.linkedHere(machineId)).toBe(false))
    wireDaemonSocket(second as never, reg, reg.workspaceId)
    await hello(second)
    await vi.waitFor(() =>
      expect(
        second.sent
          .map((raw) => JSON.parse(raw))
          .filter((message) => message.type === 'updateGrant'),
      ).toEqual([firstGrant]),
    )
  } finally {
    await first.emit('close')
    await second.emit('close')
    await reg.dispose()
    await store.close()
  }
})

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
  it('closes a pre-auth non-handshake frame and cannot retry it into an authenticated socket', async () => {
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

    // A non-handshake before authentication closes the socket.
    await ws.emit('message', frame({ type: 'input', sessionId: asSessionId('s'), data: '' }))
    expect(attach).not.toHaveBeenCalled()

    expect(ws.terminate).toHaveBeenCalledOnce()
    // Even a valid credential cannot resurrect this socket.
    await ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm1', token: 'tok', hostname: 'box' }),
    )
    expect(attach).not.toHaveBeenCalled()
    expect(ws.sent).toEqual([])
    await ws.emit('close')
    await reg.dispose()
    await store.close()
  })

  it('the pre-registered local machine authenticates via the normal hello + routes control', async () => {
    const machineId = asMachineId('7d700000-0000-4000-8000-000000008663')
    const store = await openTestStore(':memory:', machineId)
    // An explicitly enrolled host authenticates through the same hello path as a remote
    // daemon. Use its actual host id for this legacy bearer fixture: 'local' is retired.
    await store.machines.upsertMachine({
      id: machineId,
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
        machineId,
        token: 'sekret',
        hostname: 'thishost',
      }),
    )
    expect(attach).toHaveBeenCalledWith(
      machinePrincipal(machineId),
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
      machinePrincipal(machineId),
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
      machinePrincipal(machineId),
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
  // POD-7994: the reply goes out before the attach, and a daemon answers it at once. A machine
  // command mark read while the registry did not hold the daemon yet was dropped, and the
  // machine's commands waited for the next reconnect.
  it('holds frames read during the attach until the daemon is attached, in order', async () => {
    const store = await openTestStore(':memory:')
    await store.machines.upsertMachine({
      id: 'm1',
      name: 'h',
      hostname: 'h',
      tokenHash: sha256('tok'),
      ownerUserId: firstAdminMemberId(),
    })
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const attachDaemon = reg.gateway.attachDaemon.bind(reg.gateway)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.spyOn(reg.gateway, 'attachDaemon').mockImplementation(async (...args) => {
      await gate
      await attachDaemon(...args)
    })
    const routed: Array<{ type: string; attached: boolean }> = []
    vi.spyOn(reg.gateway, 'routeDaemonFrame').mockImplementation(async (_principal, message) => {
      routed.push({
        type: message.type,
        attached: reg.live.machines.linkedHere(asMachineId('m1')),
      })
    })
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)

    const hello = ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm1', token: 'tok', hostname: 'h' }),
    )
    await vi.waitFor(() => expect(ws.sent.some((s) => s.includes('helloOk'))).toBe(true))
    const mark = ws.emit(
      'message',
      frame({ type: 'machineCommandsReceived', databaseId: 'db-1', epoch: 0, mark: 0 }),
    )
    const bind = ws.emit(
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
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(routed).toEqual([])

    release()
    await Promise.all([hello, mark, bind])
    expect(routed).toEqual([
      { type: 'machineCommandsReceived', attached: true },
      { type: 'bind', attached: true },
    ])

    // Once the held frames are out, a frame routes at once again.
    await ws.emit(
      'message',
      frame({ type: 'machineCommandsReceived', databaseId: 'db-1', epoch: 0, mark: 0 }),
    )
    expect(routed).toHaveLength(3)
    await ws.emit('close')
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

// POD-7994: a supervisor disconnect must not forget a daemon's machine command link.
describe('the machine command link', () => {
  it('outlives a disconnect announced while the daemon stays attached, and ends with the daemon', async () => {
    const store = await openTestStore(':memory:')
    const machineId = asMachineId('m-command-link')
    await store.machines.upsertMachine({
      id: machineId,
      name: 'box',
      hostname: 'box',
      tokenHash: sha256('tok'),
      ownerUserId: firstAdminMemberId(),
    })
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const transport = { send: vi.fn(), sendInput: vi.fn() }
    const attach = () => reg.gateway.attachDaemon(machineId, transport, [CAP_MACHINE_COMMANDS_V1])
    const mark = (received: number) =>
      reg.gateway.routeDaemonFrame(machineId, {
        type: 'machineCommandsReceived',
        databaseId: 'db-1',
        epoch: 0,
        mark: received,
      })
    const flush = async () => {
      await store.database.wakeUps.settled()
      await reg.machineNudges.settled()
      await reg.machineCommands.settled()
    }
    const create = () =>
      createInterruptCommand(store, { machineId, sessionId: asSessionId('s-command-link') })
    await attach()
    await mark(0)
    await flush()
    transport.send.mockClear()

    // What a parent supervisor's socket closing announces; the daemon is still attached.
    reg.bus.emit('machine.disconnected', { machineId })
    const first = await create()
    await vi.waitFor(async () => {
      await flush()
      expect(transport.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'machineCommand', id: first.id }),
      )
    })

    // A real daemon detach forgets the mark: a new socket cannot receive commands until
    // it states its own mark, even though its capabilities already allow them.
    reg.gateway.detachDaemon(machineId, transport)
    await attach()
    transport.send.mockClear()
    const second = await create()
    await flush()
    expect(transport.send.mock.calls.flat()).not.toContainEqual(
      expect.objectContaining({ type: 'machineCommand', id: second.id }),
    )
    await mark(first.seq)
    await flush()
    expect(transport.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'machineCommand', id: second.id }),
    )
    reg.gateway.detachDaemon(machineId, transport)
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
    // PostgreSQL receives the post-commit notification asynchronously: settling its
    // send does not mean the local refresh has received it. Observe the socket instead.
    await vi.waitFor(() => expect(ws.terminate).toHaveBeenCalledOnce())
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

/**
 * ONE PARSE, AND THE HANDLER'S PROMISE, PER FRAME (POD-8714). An established link's frame text is
 * parsed once (the legacy adapter, the acceptor's order check and the schema each parsed it before);
 * a large frame admitted by the type it led with must parse as that type; and the socket's listener
 * returns the handler's promise, so the socket plane holds the frame in flight until it settled.
 */
describe('an established daemon link (POD-8714)', () => {
  const answer = (id = 'a0a00000-0000-4000-8000-000000000001') =>
    frame({ type: 'machineQueryAnswer', id, ok: true, answer: { byAgent: {} } })

  async function established(machine: string) {
    const store = await openTestStore(':memory:')
    await store.machines.upsertMachine({
      id: machine,
      name: 'box',
      hostname: 'box',
      tokenHash: sha256('tok'),
      ownerUserId: firstAdminMemberId(),
    })
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const handlers: Array<(raw: string | Buffer) => unknown> = []
    const ws = fakeWs()
    const on = ws.on
    ws.on = (ev: string, cb: (...a: unknown[]) => void) => {
      if (ev === 'message') handlers.push(cb as (raw: string | Buffer) => unknown)
      on(ev, cb)
    }
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit(
      'message',
      frame({ type: 'hello', machineId: machine, token: 'tok', hostname: 'box' }),
    )
    expect(ws.sent.some((s) => s.includes('helloOk'))).toBe(true)
    await vi.waitFor(() => expect(handlers).toHaveLength(1))
    return { reg, ws, listener: handlers[0] as (raw: string | Buffer) => unknown }
  }

  it("parses a frame's text once", async () => {
    const { reg, ws } = await established('m-parse-once')
    const route = vi.spyOn(reg.gateway, 'routeDaemonFrame').mockResolvedValue(undefined)
    const parse = vi.spyOn(JSON, 'parse')
    try {
      await ws.emit('message', answer())
      expect(parse).toHaveBeenCalledTimes(1)
    } finally {
      parse.mockRestore()
    }
    expect(route).toHaveBeenCalledOnce()
    await ws.emit('close')
  })

  it('still refuses a second hello, and every frame after it', async () => {
    const { reg, ws } = await established('m-second-hello')
    const route = vi.spyOn(reg.gateway, 'routeDaemonFrame')
    await ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm-second-hello', token: 'tok', hostname: 'box' }),
    )
    expect(ws.sent.filter((s) => s.includes('Rejected'))).toHaveLength(1)
    await ws.emit('message', answer())
    expect(route).not.toHaveBeenCalled()
    expect(ws.sent.filter((s) => s.includes('Rejected'))).toHaveLength(2)
    await ws.emit('close')
  })

  it('routes a large frame of any type under the ceiling', async () => {
    const { reg, ws } = await established('m-large-frame')
    vi.spyOn(reg.gateway, 'routeDaemonFrame').mockResolvedValue(undefined)
    // JSON takes the last of two keys: this parses as a 2 MiB `transcriptDelta`, which passes.
    const twoTypes = `{"type":"machineQueryAnswer","type":"transcriptDelta","sessionId":"s","items":[],"pad":"${'x'.repeat(2 * 1024 * 1024)}"}`
    await ws.emit('message', twoTypes)
    expect(ws.terminate).not.toHaveBeenCalled()
    await ws.emit('close')
  })

  it("returns the handler's promise, settled when the handler settled", async () => {
    const { reg, ws, listener } = await established('m-in-flight')
    let finish!: () => void
    vi.spyOn(reg.gateway, 'routeDaemonFrame').mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve
      }),
    )
    const settled = listener(answer())
    expect(settled).toBeInstanceOf(Promise)
    let done = false
    void (settled as Promise<unknown>).then(() => {
      done = true
    })
    for (let i = 0; i < 5; i++) await Promise.resolve()
    expect(done).toBe(false)
    finish()
    await settled
    expect(done).toBe(true)
    await ws.emit('close')
  })

  it("does not hold an agent's command in flight: it may wait for later frames of its link", async () => {
    const { reg, ws, listener } = await established('m-relay')
    const route = vi
      .spyOn(reg.gateway, 'routeDaemonFrame')
      .mockReturnValue(new Promise<void>(() => {}))
    const settled = listener(
      frame({
        type: 'agentRelayRequest',
        requestId: 'r1',
        sessionId: 's1',
        router: 'issues',
        proc: 'show',
        input: {},
      }),
    )
    expect(route).toHaveBeenCalledOnce()
    // Settled although the command never ends.
    await expect(
      Promise.race([settled, new Promise((r) => setTimeout(() => r('pending'), 50))]),
    ).resolves.toBeUndefined()
    await ws.emit('close')
  })
})
