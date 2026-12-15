import { createHash } from 'node:crypto'
import { asMachineId, firstAdminMemberId } from '@podium/model'
import {
  DAEMON_WIRE_VERSION,
  type MachineChallenge,
  machineHelloTranscript,
  machineRotationTranscript,
} from '@podium/protocol'
import { machinePublicKeyWire, signWithMachine } from '@podium/runtime/machine-credential'
import { mintSigningKeyPair } from '@podium/runtime/signing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NativeServerWebSocket } from '../../gateway/native-socket'
import { MAX_PENDING_DAEMONS_PER_WORKSPACE } from '../../gateway/pending-daemon-admissions'
import type { SessionStore } from '../../store'
import { openTestStore } from '../../test-support/open-test-store'
import { bindToRegistry, registryHosts } from '../../test-support/ws-binding'
import { HostRefusal } from '../../workspace-host'
import { SessionRegistry } from '../relay'
import { attachWebSockets, type WsHandle } from './ws-server'

const MACHINE = asMachineId('admission-machine')
const TOKEN = 'admission-token'
const hello = (credential: unknown) =>
  JSON.stringify({
    type: 'peerHello',
    v: DAEMON_WIRE_VERSION,
    peerRole: 'machine',
    caps: [],
    credential,
    claims: { machineId: MACHINE, hostname: 'box' },
  })

type SocketData = WsHandle['websocket']['data']
type TestLink = {
  native: NativeServerWebSocket<SocketData>
  sent: Record<string, unknown>[]
  send(raw: string): void
}
let store: SessionStore | undefined
let registry: SessionRegistry | undefined
let handle: WsHandle | undefined

afterEach(async () => {
  await handle?.close()
  await registry?.dispose()
  await store?.close()
  handle = registry = store = undefined
  vi.restoreAllMocks()
})

async function start(options: { keypair?: boolean; daemonLinks?: number } = {}) {
  store = await openTestStore(':memory:')
  const key = mintSigningKeyPair()
  await store.machines.enrollMachine({
    id: MACHINE,
    name: 'box',
    hostname: 'box',
    tokenHash: options.keypair ? '' : createHash('sha256').update(TOKEN).digest('hex'),
    ownerUserId: firstAdminMemberId(),
    podiumManaged: true,
    assignment: { server: false, agentExecution: true },
    assignmentEvidence: { version: 1, source: 'test', requestId: 'admission-test' },
    ...(options.keypair
      ? { credentialKind: 'ed25519' as const, publicKey: machinePublicKeyWire(key) }
      : {}),
  })
  registry = await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    installationId: 'admission-installation',
  })
  const hosts = registryHosts(registry)
  const acquireLive = hosts.live.acquire.bind(hosts.live)
  const liveAcquire = vi.spyOn(hosts.live, 'acquire')
  const dataAcquire = vi.spyOn(hosts.data, 'acquire')
  const refusal = vi.fn()
  handle = attachWebSockets(
    hosts,
    { bindWorkspace: bindToRegistry(registry) },
    {
      installationId: 'admission-installation',
      timers: { setInterval: () => 0, clearInterval: () => {} },
      limits: { clientSockets: 2, daemonLinks: options.daemonLinks ?? 2 },
      admission: { record: refusal },
    },
  )
  const ws = handle
  const sockets = hosts.live.loaded(store.workspaceId)!.sockets
  const daemons = sockets.daemons
  const nativeServer = { port: 0, stop() {}, upgrade: vi.fn(() => true) }
  async function dial(
    path: string,
    address = '192.0.2.1',
  ): Promise<TestLink | { response: Response }> {
    const sent: Record<string, unknown>[] = []
    let data: SocketData | undefined
    const result = await ws.handleRequest(new Request(`https://podium.example${path}`), {
      ...nativeServer,
      requestIP: () => ({ address }),
      upgrade(_request, options) {
        data = options.data
        return nativeServer.upgrade()
      },
    })
    if (result === null) throw new Error('not a socket path')
    if (result !== undefined) return { response: result }
    if (!data) throw new Error('socket was not upgraded')
    const native: NativeServerWebSocket<SocketData> = {
      data,
      readyState: 1,
      getBufferedAmount: () => 0,
      sendText(raw) {
        sent.push(JSON.parse(raw))
        return raw.length
      },
      sendBinary: () => 1,
      ping: () => 1,
      close: vi.fn((code, reason) => ws.websocket.close(native, code, reason)),
      terminate: vi.fn(() => ws.websocket.close(native, 1006, 'terminated')),
    }
    ws.websocket.open(native)
    return { native, sent, send: (raw: string) => ws.websocket.message(native, raw) } as const
  }
  async function open(path: string, address?: string): Promise<TestLink> {
    const result = await dial(path, address)
    if ('response' in result)
      throw new Error(`unexpected upgrade refusal: ${result.response.status}`)
    return result
  }
  const prove = (
    link: Awaited<ReturnType<typeof open>>,
    challenge: MachineChallenge,
    valid = true,
  ) =>
    link.send(
      hello({
        kind: 'machineKey',
        machineHint: MACHINE,
        proof: {
          nonce: challenge.nonce,
          installationId: challenge.installationId,
          connectionId: challenge.connectionId,
          signature: signWithMachine(
            valid ? key : mintSigningKeyPair(),
            machineHelloTranscript(challenge),
          ),
        },
      }),
    )
  return {
    dial,
    open,
    prove,
    key,
    sockets,
    daemons,
    liveAcquire,
    dataAcquire,
    refusal,
    nativeServer,
    acquireLive,
  }
}

describe('daemon socket admission', () => {
  it.each([
    '/daemon',
    '/machine',
  ])('%s refuses unknown credentials without consuming authenticated machine links', async (path) => {
    const { open, daemons, liveAcquire, refusal } = await start()
    const attackers = []
    for (let i = 0; i < 2; i++) {
      const link = await open(path)
      link.send(hello({ kind: 'unknown' }))
      attackers.push(link)
      await vi.waitFor(() =>
        expect(link.native.data.closed || link.native.data.admission === undefined).toBe(true),
      )
    }
    const valid = await open(path)
    valid.send(hello({ kind: 'machineToken', machineHint: MACHINE, token: TOKEN }))
    await vi.waitFor(() =>
      expect(valid.native.data.closed || valid.sent.some((f) => f.type === 'peerHelloOk')).toBe(
        true,
      ),
    )
    expect(valid.native.close).not.toHaveBeenCalled()
    expect(valid.sent).toContainEqual(expect.objectContaining({ type: 'peerHelloOk' }))
    for (const link of attackers)
      expect(link.native.close).toHaveBeenCalledWith(1008, 'handshake refused')
    expect(refusal).toHaveBeenCalledTimes(2)
    expect(liveAcquire).toHaveBeenCalledTimes(1)
    expect(daemons.size).toBe(1)
    valid.native.close()
  })
})

describe.each(['/daemon', '/machine'])('%s full handshake', (path) => {
  it.each([
    'workspace_held_elsewhere',
    'holder_not_answering',
  ] as const)('names the holder on %s only after the machine proves its key', async (reason) => {
    const { open, prove, liveAcquire } = await start({ keypair: true })
    const holder = 'c0a49a66-1022-4c98-9fef-cdfac7e6fb7a'
    const closeReason = JSON.stringify({ reason, holder })
    liveAcquire.mockRejectedValue(
      new HostRefusal('workspace_held_elsewhere', store!.workspaceId, {
        heldElsewhere: { reason, holder },
      }),
    )
    const link = await open(path)
    link.send(hello({ kind: 'machineKey', machineHint: MACHINE }))
    await vi.waitFor(() => expect(link.sent[0]?.type).toBe('machineChallenge'))
    expect(liveAcquire).not.toHaveBeenCalled()
    expect(link.native.close).not.toHaveBeenCalled()
    prove(link, link.sent[0] as unknown as MachineChallenge)
    await vi.waitFor(() => expect(link.native.close).toHaveBeenCalledWith(4504, closeReason))
    expect(Buffer.byteLength(closeReason)).toBeLessThanOrEqual(123)
    expect(link.sent.some((frame) => frame.type === 'peerHelloOk')).toBe(false)
  })

  it('refuses a wrong key before any live hold and reuses a valid challenge without another round trip', async () => {
    const { open, prove, liveAcquire, refusal, daemons } = await start({ keypair: true })
    const bad = await open(path)
    bad.send(hello({ kind: 'machineKey', machineHint: MACHINE }))
    await vi.waitFor(() => expect(bad.sent[0]?.type).toBe('machineChallenge'))
    expect(liveAcquire).not.toHaveBeenCalled()
    prove(bad, bad.sent[0] as unknown as MachineChallenge, false)
    await vi.waitFor(() => expect(bad.native.close).toHaveBeenCalledWith(1008, 'handshake refused'))
    expect(liveAcquire).not.toHaveBeenCalled()
    expect(refusal).toHaveBeenCalledTimes(1)
    expect(daemons.size).toBe(0)
    expect(bad.native.data.dataHold).toBeUndefined()

    const good = await open(path, '192.0.2.2')
    good.send(hello({ kind: 'machineKey', machineHint: MACHINE }))
    await vi.waitFor(() => expect(good.sent[0]?.type).toBe('machineChallenge'))
    expect(liveAcquire).not.toHaveBeenCalled()
    prove(good, good.sent[0] as unknown as MachineChallenge)
    await vi.waitFor(() => expect(good.sent.some((f) => f.type === 'peerHelloOk')).toBe(true))
    expect(liveAcquire).toHaveBeenCalledTimes(1)
    expect(good.sent.filter((f) => f.type === 'machineChallenge')).toHaveLength(1)
    expect(daemons.size).toBe(1)
    good.native.close()
  })

  it('does not acquire live state if a socket closes during its read-only proof check', async () => {
    const { open, prove, liveAcquire, refusal } = await start({ keypair: true })
    let release!: () => void
    const waiting = new Promise<void>((resolve) => {
      release = resolve
    })
    const verify = store!.machines.verifyMachineSignature.bind(store!.machines)
    const proof = vi
      .spyOn(store!.machines, 'verifyMachineSignature')
      .mockImplementation(async (...args) => {
        await waiting
        return verify(...args)
      })
    const link = await open(path)
    link.send(hello({ kind: 'machineKey', machineHint: MACHINE }))
    await vi.waitFor(() => expect(link.sent[0]?.type).toBe('machineChallenge'))
    prove(link, link.sent[0] as unknown as MachineChallenge)
    await vi.waitFor(() => expect(proof).toHaveBeenCalled())
    link.native.close()
    release()
    await vi.waitFor(() => expect(proof).toHaveResolved())
    expect(liveAcquire).not.toHaveBeenCalled()
    expect(refusal).not.toHaveBeenCalled()
    expect(link.native.data.dataHold).toBeUndefined()
  })

  it.each([
    true,
    false,
  ])('proves rotation read-only, then replaces the key live (existing key: %s)', async (keypair) => {
    const { open, key, liveAcquire, acquireLive } = await start({ keypair })
    const next = mintSigningKeyPair()
    const publicKey = machinePublicKeyWire(next)
    const rotate = vi.spyOn(store!.machines, 'rotateCredential')
    liveAcquire.mockImplementation(async (...args) => {
      expect(rotate).not.toHaveBeenCalled()
      return acquireLive(...args)
    })
    const link = await open(path)
    link.send(hello({ kind: 'machineKey', machineHint: MACHINE }))
    await vi.waitFor(() => expect(link.sent[0]?.type).toBe('machineChallenge'))
    const challenge = link.sent[0] as unknown as MachineChallenge
    const transcript = machineRotationTranscript(challenge, publicKey, publicKey)
    link.send(
      hello({
        kind: 'machineKey',
        machineHint: MACHINE,
        proof: {
          nonce: challenge.nonce,
          installationId: challenge.installationId,
          connectionId: challenge.connectionId,
          signature: signWithMachine(next, machineHelloTranscript(challenge)),
        },
        rotation: {
          newKeyId: publicKey,
          newPublicKey: publicKey,
          newSignature: signWithMachine(next, transcript),
          previous: keypair
            ? {
                kind: 'ed25519',
                publicKey: machinePublicKeyWire(key),
                signature: signWithMachine(key, transcript),
              }
            : { kind: 'bearer-hash', token: TOKEN },
        },
      }),
    )
    await vi.waitFor(() =>
      expect(link.native.data.closed || link.sent.some((f) => f.type === 'peerHelloOk')).toBe(true),
    )
    expect(link.sent.map((f) => f.type)).toContain('peerHelloOk')
    expect(liveAcquire).toHaveBeenCalledTimes(1)
    expect(rotate).toHaveBeenCalledTimes(1)
    expect(await store!.machines.credentialIncarnation(MACHINE)).toBe(publicKey)
    expect(link.sent.filter((f) => f.type === 'machineChallenge')).toHaveLength(1)
    link.native.close()
  })

  it('keeps abandoned key challenges out of authenticated capacity and closes a refused proof', async () => {
    const { open, prove, daemons, refusal, liveAcquire } = await start({
      keypair: true,
      daemonLinks: 1,
    })
    const challenges = []
    for (let i = 0; i < 2; i++) {
      const link = await open(path)
      link.send(hello({ kind: 'machineKey', machineHint: MACHINE }))
      await vi.waitFor(() => expect(link.sent[0]?.type).toBe('machineChallenge'))
      challenges.push(link)
    }
    expect(daemons.size).toBe(0)
    expect(liveAcquire).not.toHaveBeenCalled()
    const valid = await open(path)
    valid.send(hello({ kind: 'machineKey', machineHint: MACHINE }))
    await vi.waitFor(() => expect(valid.sent[0]?.type).toBe('machineChallenge'))
    prove(valid, valid.sent[0] as unknown as MachineChallenge)
    await vi.waitFor(() => expect(valid.sent.some((f) => f.type === 'peerHelloOk')).toBe(true))
    expect(daemons.size).toBe(1)
    const bad = challenges[0]!
    prove(bad, bad.sent[0] as unknown as MachineChallenge, false)
    await vi.waitFor(() => expect(bad.native.close).toHaveBeenCalledWith(1008, 'handshake refused'))
    expect(refusal).toHaveBeenCalledTimes(1)
    expect(daemons.size).toBe(1)
    valid.native.close()
    challenges[1]!.native.close()
  })

  it('closes and records a frame ignored by the full handshake', async () => {
    const { open, refusal, daemons } = await start({ keypair: true })
    const link = await open(path)
    link.send(hello({ kind: 'machineKey', machineHint: MACHINE }))
    await vi.waitFor(() => expect(link.sent[0]?.type).toBe('machineChallenge'))
    link.send(JSON.stringify({ type: 'ping' }))
    await vi.waitFor(() =>
      expect(link.native.close).toHaveBeenCalledWith(1008, 'handshake refused'),
    )
    expect(refusal).toHaveBeenCalledTimes(1)
    expect(daemons.size).toBe(0)
  })

  it('reveals a draining workspace only after its pending machine proves its key', async () => {
    const { open, prove, sockets, liveAcquire } = await start({ keypair: true })
    const link = await open(path)
    link.send(hello({ kind: 'machineKey', machineHint: MACHINE }))
    await vi.waitFor(() => expect(link.sent[0]?.type).toBe('machineChallenge'))
    expect(sockets.pendingDaemons.size).toBe(0)
    expect(liveAcquire).not.toHaveBeenCalled()
    sockets.endSockets('deleted')
    expect(link.native.close).not.toHaveBeenCalled()
    prove(link, link.sent[0] as unknown as MachineChallenge)
    await vi.waitFor(() => expect(link.native.close).toHaveBeenCalledWith(4503, 'workspace_moved'))
    expect(sockets.pendingDaemons.size).toBe(0)
    expect(sockets.counts().daemons).toBe(0)
  })

  it('records a credential refused after the early read-only check', async () => {
    const { open, refusal, daemons } = await start()
    vi.spyOn(registry!.live.machines, 'authenticateDaemon').mockResolvedValue({
      ok: false,
      reason: 'denied',
    })
    const link = await open(path)
    link.send(hello({ kind: 'machineToken', machineHint: MACHINE, token: TOKEN }))
    await vi.waitFor(() =>
      expect(link.native.close).toHaveBeenCalledWith(1008, 'handshake refused'),
    )
    expect(refusal).toHaveBeenCalledTimes(1)
    expect(daemons.size).toBe(0)
  })

  it('checks authenticated capacity atomically when concurrent handshakes finish', async () => {
    const { open, daemons, refusal } = await start({ daemonLinks: 1 })
    let release!: () => void
    const waiting = new Promise<void>((resolve) => {
      release = resolve
    })
    const machines = registry!.live.machines
    const authenticate = machines.authenticateDaemon.bind(machines)
    let reached = 0
    vi.spyOn(machines, 'authenticateDaemon').mockImplementation(async (...args) => {
      reached += 1
      await waiting
      return authenticate(...args)
    })
    const links = [await open(path), await open(path)]
    for (const link of links)
      link.send(hello({ kind: 'machineToken', machineHint: MACHINE, token: TOKEN }))
    await vi.waitFor(() => expect(reached).toBe(2))
    expect(daemons.size).toBe(0)
    release()
    await vi.waitFor(() => expect(links.filter((l) => l.native.data.closed).length).toBe(1))
    expect(links.flatMap((l) => l.sent).filter((f) => f.type === 'peerHelloOk')).toHaveLength(1)
    expect(daemons.size).toBe(1)
    expect(refusal).not.toHaveBeenCalled()
    for (const link of links) if (!link.native.data.closed) link.native.close()
  })

  it('does not attach a socket that closed while authentication was pending', async () => {
    const { open, daemons } = await start()
    let release!: () => void
    const waiting = new Promise<void>((resolve) => {
      release = resolve
    })
    const machines = registry!.live.machines
    const authenticate = machines.authenticateDaemon.bind(machines)
    let reached = false
    vi.spyOn(machines, 'authenticateDaemon').mockImplementation(async (...args) => {
      reached = true
      await waiting
      return authenticate(...args)
    })
    const link = await open(path)
    link.send(hello({ kind: 'machineToken', machineHint: MACHINE, token: TOKEN }))
    await vi.waitFor(() => expect(reached).toBe(true))
    link.native.close()
    release()
    // Await the authenticator's continuation, including the transport's failed fence.
    await vi.waitFor(() => expect(machines.authenticateDaemon).toHaveResolved())
    expect(daemons.size).toBe(0)
    expect(link.sent).toEqual([])
  })
})

it('bounds silent sockets before acquiring data and returns their pending places on close', async () => {
  const { open, dial, dataAcquire } = await start()
  const links = []
  for (let i = 0; i < MAX_PENDING_DAEMONS_PER_WORKSPACE; i++) links.push(await open('/daemon'))
  expect(dataAcquire).toHaveBeenCalledTimes(MAX_PENDING_DAEMONS_PER_WORKSPACE)
  const overflow = await dial('/machine', '192.0.2.2')
  expect('response' in overflow && overflow.response.status).toBe(429)
  expect(dataAcquire).toHaveBeenCalledTimes(MAX_PENDING_DAEMONS_PER_WORKSPACE)
  links[0]!.native.close()
  links[0]!.native.close()
  const replacement = await open('/machine')
  const stillFull = await dial('/daemon')
  expect('response' in stillFull && stillFull.response.status).toBe(429)
  replacement.native.close()
  for (const link of links.slice(1)) link.native.close()
})

it('returns pending reservations after failed upgrades and failed composition loads', async () => {
  const { open, dial, dataAcquire, nativeServer } = await start()
  nativeServer.upgrade.mockReturnValue(false)
  for (let i = 0; i < MAX_PENDING_DAEMONS_PER_WORKSPACE + 1; i++) {
    const refused = await dial('/daemon')
    expect('response' in refused && refused.response.status).toBe(400)
  }
  nativeServer.upgrade.mockReturnValue(true)
  dataAcquire.mockRejectedValueOnce(new Error('load failed'))
  const failedLoad = await dial('/daemon')
  expect('response' in failedLoad && failedLoad.response.status).toBe(503)
  const links = []
  for (let i = 0; i < MAX_PENDING_DAEMONS_PER_WORKSPACE; i++) links.push(await open('/daemon'))
  for (const link of links) link.native.close()
})
