import { createHash } from 'node:crypto'
import { asMachineId, asSessionId, asUserId, firstAdminMemberId } from '@podium/model'
import { CAP_MACHINE_COMMANDS_V1 } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { wireDaemonSocket } from './gateway/daemon-socket'
import { PairingManager } from './hub/pairing'
import { SessionRegistry } from './relay'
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
      ;(handlers[ev] ??= []).push(cb)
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
        frame({
          type: 'credentialExportResult',
          requestId: 'rpc-cred-export-1',
          bundles: [{ kind: planted, contentBase64: planted }],
          unavailable: [],
        }),
      )
      const drops = logs.at('warn').filter((r) => r.msg === 'dropped a malformed frame')
      expect(drops).toEqual([
        expect.objectContaining({ kind: 'daemon', frameType: 'credentialExportResult' }),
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
      pairing: new PairingManager(),
    })
    const attach = vi.spyOn(reg.gateway, 'attachDaemon')
    const code = reg.modules.machines.mintPairingCode()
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
        attached: reg.modules.machines.hasDaemon(asMachineId('m1')),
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

// POD-7994: `machine.disconnected` also fires when the machine's parent supervisor socket closes.
// The daemon's command link used to be forgotten then, while its socket stayed up; only a
// reconnect states the mark again, so every machine command for the machine waited unsent.
describe('the machine command link', () => {
  it('outlives a disconnect announced while the daemon stays attached, and ends with the daemon', async () => {
    const store = await openTestStore(':memory:')
    await store.machines.upsertMachine({
      id: 'm1',
      name: 'h',
      hostname: 'h',
      tokenHash: sha256('tok'),
      ownerUserId: firstAdminMemberId(),
    })
    const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    const machineId = asMachineId('m1')
    const transport = { send: vi.fn(), sendInput: vi.fn() }
    await reg.gateway.attachDaemon(machineId, transport as never, [CAP_MACHINE_COMMANDS_V1])
    await reg.gateway.routeDaemonFrame(machineId, {
      type: 'machineCommandsReceived',
      databaseId: 'db-1',
      epoch: 0,
      mark: 0,
    })
    await reg.machineCommands.settled()
    expect(reg.machineCommands.linkDatabaseId(machineId)).toBe('db-1')

    // What a parent supervisor's socket closing announces; the daemon is still attached.
    reg.bus.emit('machine.disconnected', { machineId })
    expect(reg.machineCommands.linkDatabaseId(machineId)).toBe('db-1')

    // The daemon's own detach ends the link.
    reg.gateway.detachDaemon(machineId, transport as never)
    expect(reg.machineCommands.linkDatabaseId(machineId)).toBeUndefined()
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
    await reg.modules.machines.revokeMachine(id)
    expect(ws.terminate).toHaveBeenCalledOnce()
    await ws.emit(
      'message',
      frame({ type: 'inventoryReport', inventory: { os: 'linux', arch: 'x64', agents: [] } }),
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
