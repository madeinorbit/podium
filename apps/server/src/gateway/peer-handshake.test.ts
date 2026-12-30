import { mintSigningKeyPair, publicKeyWire } from '@podium/runtime/signing'
import { acceptsUpdateKeyRotation } from '@podium/runtime/update-key-trust'
import { mintUpdateSigningKey, signUpdateKeyRotation } from '@podium/runtime/update-signing-key'
import { sql } from 'drizzle-orm'
import { memberFacts } from '../store/fixtures/test-support'
import { MOVE_ROTATION_KEY } from '../store/workspace-package'
import { seedSessionRow } from '../test-support/session-row-seed'
import { storeSql } from '../test-support/store-sql'
/**
 * THE GATEWAY END, THROUGH THE REAL SOCKET PATH. `wsServer.daemon.test.ts` already
 * pins today's daemon behaviour and still passes unchanged over the new framing;
 * this file adds what the framing brought: order enforcement on a live connection,
 * the envelope hello beside the legacy frames, payload-inert identity at the real
 * `MachinesService`, and the machine principal's owner-less fail-closed posture.
 */

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, asSessionId, asUserId, firstAdminMemberId } from '@podium/model'
import {
  BINARY_ENVELOPE_MAX_MESSAGE_BYTES,
  CAP_SESSION_ACCESS,
  CAP_TERMINAL_INPUT_BINARY_V1,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
  CAP_TERMINAL_PICTURE_V1,
  createHandshakeDialer,
  DAEMON_WIRE_VERSION,
  DaemonPtyInputMetadata,
  type DaemonPtyOutputMetadata,
  decodeBinaryEnvelope,
  encodeBinaryEnvelope,
  machineUseAllowed,
  type UpdateKeyRotation,
} from '@podium/protocol'
import { CAP_CHAT_HISTORY_PROBLEM_V1, CAP_DELIVERY_ACCEPTED } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { mintPairingToken, openEnrollmentLedger } from '../enrollment-ledger'
import { PairingManager } from '../hub/pairing'
import { wireDaemonSocket } from '../live/gateway/daemon-socket'
import { SessionRegistry } from '../live/relay'
import { MachinesService } from '../modules/machines/service'
import { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'
import {
  createMachineDirectory,
  type MachineAuthenticator,
  type ResolvedMachineAuthenticator,
} from './machine-directory'
import {
  createDaemonAcceptor,
  createMachineSupervisorAcceptor,
  receiveDaemonFrame,
} from './peer-handshake'

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')

/**
 * THE SPLIT IS A SAFETY PROPERTY, SO THE COMPILER GUARDS IT (POD-3469).
 *
 * The protocol acceptor is SYNCHRONOUS and decides admission with `if (machine)`
 * on the directory's answer. A promise is always truthy, so if the async
 * authenticator could ever satisfy the resolved slot, that `if` would admit
 * every caller. The whole probe/replay design exists to keep those two apart:
 * `MachineAuthenticator` is awaited once, before the acceptor is entered, and
 * only `ResolvedMachineAuthenticator` is handed to the acceptor.
 *
 * This line fails the TYPECHECK, not a test run, if that ever collapses — if the
 * assignment becomes legal the directive reports as unused. It is deliberately
 * an assertion about the types alone, because a merge that quietly widened the
 * resolved interface would leave every runtime test passing.
 */
// @ts-expect-error an async authenticator must never satisfy the resolved slot
const RESOLVED_SLOT_REFUSES_ASYNC: ResolvedMachineAuthenticator = {} as MachineAuthenticator
void RESOLVED_SLOT_REFUSES_ASYNC

const handshakeTmpDirs: string[] = []
const handshakeTmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-verify-only-'))
  handshakeTmpDirs.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of handshakeTmpDirs) rmSync(dir, { recursive: true, force: true })
})

function fakeWs() {
  const binarySent: Uint8Array[] = []
  const sent: string[] = []
  const handlers: Record<string, Array<(...a: unknown[]) => void>> = {}
  return {
    binarySent,
    sent,
    readyState: 1,
    bufferedAmount: 0,
    sendBinary: (bytes: Uint8Array) => binarySent.push(bytes.slice()),
    send: (s: string) => sent.push(s),
    terminate: vi.fn(),
    on: (ev: string, cb: (...a: unknown[]) => void) => {
      ;(handlers[ev] ??= []).push(cb)
    },
    emit: async (ev: string, ...a: unknown[]) => {
      for (const handler of handlers[ev] ?? []) await handler(...a)
    },
  }
}

const registryWithMachine = async (
  id = 'm1',
  token = 'tok',
  updatePubkey?: string,
  seed?: (store: SessionStore) => Promise<unknown>,
) => {
  const store = await openTestStore(':memory:')
  await seed?.(store)
  await store.machines.upsertMachine({
    id,
    name: 'box',
    hostname: 'box',
    tokenHash: sha256(token),
    ownerUserId: firstAdminMemberId(),
  })
  return await SessionRegistry.create(store, undefined, {
    instanceId: 'default',
    ...(updatePubkey === undefined ? {} : { updatePubkey: () => updatePubkey }),
  })
}

/** The row a hosted import writes for a workspace moved in from a server with its own key. */
const seedMoveRotation = (rotation: UpdateKeyRotation) => async (store: SessionStore) =>
  await storeSql(store, 'sqlite').run(
    sql`INSERT INTO workspace_meta (workspace_id, key, value) VALUES (${store.workspaceId}, ${MOVE_ROTATION_KEY}, ${JSON.stringify(rotation)})`,
  )

interface EnrollmentHandshakeWorldOptions {
  readonly queryOnly?: boolean
  readonly row?: boolean
  readonly revoked?: boolean
  readonly ownerUserId?: string
}

const enrollmentHandshakeWorld = async (options: EnrollmentHandshakeWorldOptions = {}) => {
  const stateRoot = handshakeTmp()
  const dbPath = join(stateRoot, 'podium.db')
  // A seeding fixture: rows written below the commit layer (POD-6920).
  const seeded = await SessionStore.open(dbPath, undefined, { changeCapture: 'whenLogAttaches' })
  const hostMachineId = seeded.hostMachine!.id
  const machineId = asMachineId('remote-machine')
  const enrollment = openEnrollmentLedger(stateRoot)
  const token = mintPairingToken(enrollment.pairingRoot, { machineId, serial: 1 })
  enrollment.appendEnroll({
    id: 'enroll-remote',
    machineId,
    serial: 1,
    ownerUserId: asUserId(options.ownerUserId ?? 'user:sole'),
    at: '2026-08-18T00:00:00.000Z',
  })
  if (options.revoked) {
    enrollment.appendRevoke({
      id: 'revoke-remote',
      machineId,
      serial: 1,
      by: null,
      at: '2026-08-18T00:01:00.000Z',
    })
  }
  if (options.row !== false) {
    await seeded.machines.upsertMachine({
      id: machineId,
      name: 'Durable machine',
      hostname: 'stored.local',
      tokenHash: sha256(token),
      ownerUserId: firstAdminMemberId(),
    })
  }
  // Revocation is retained in the authoritative database row.
  if (options.revoked) await seeded.machines.revokeMachine(machineId)
  await seeded.close()

  // No change log is wired in this world (no registry), so nothing drains a
  // capture: the store captures only once a log attaches (POD-6920).
  const store = await SessionStore.open(
    dbPath,
    { id: hostMachineId },
    {
      queryOnly: options.queryOnly ?? true,
      changeCapture: 'whenLogAttaches',
    },
  )
  const pairing = new PairingManager({ store, installationId: 'installation-test' })
  const machines = new MachinesService({
    instanceId: 'verify-only-test',
    installationId: 'installation-test',
    store,
    hostMachine: { id: hostMachineId },
    pairing,
    userExists: async (id) => (await store.users.get(id)) !== undefined,
  })
  return { dbPath, enrollment, hostMachineId, machineId, machines, pairing, store, token }
}

const receiveHello = (
  machines: MachinesService,
  machineId: string,
  token: string,
  verifyOnly: boolean,
) =>
  receiveDaemonFrame(
    createDaemonAcceptor({ machines, connectionId: 'verify-only-test', verifyOnly }),
    JSON.stringify({ type: 'hello', machineId, token, hostname: 'observed.local' }),
  )

const frame = (o: unknown): string => JSON.stringify(o)
const binaryFrame = (metadata: unknown, payload = new Uint8Array()): Buffer => {
  const metadataBytes = Buffer.from(JSON.stringify(metadata))
  const result = Buffer.alloc(4 + metadataBytes.byteLength + payload.byteLength)
  result.writeUInt32BE(metadataBytes.byteLength, 0)
  metadataBytes.copy(result, 4)
  result.set(payload, 4 + metadataBytes.byteLength)
  return result
}

const authenticatedSocket = async (caps: string[]) => {
  const reg = await registryWithMachine()
  const ws = fakeWs()
  wireDaemonSocket(ws as never, reg, reg.workspaceId)
  await ws.emit(
    'message',
    frame({
      type: 'peerHello',
      v: DAEMON_WIRE_VERSION,
      caps,
      credential: { kind: 'machineToken', token: 'tok', machineHint: 'm1' },
    }),
  )
  return { reg, ws }
}

it('refuses wire-3 hosted first frames before auth when the URL has no version', async () => {
  const authenticateDaemon = vi.fn(async () => ({ ok: false as const, reason: 'unused' }))
  for (const create of [createDaemonAcceptor, createMachineSupervisorAcceptor]) {
    const outcome = await receiveDaemonFrame(
      create({
        mode: 'hosted',
        machines: { authenticateDaemon },
        connectionId: 'hosted-wire-floor',
      }),
      frame({
        type: 'peerHello',
        v: 3,
        peerRole: 'machine',
        caps: [],
        credential: { kind: 'machineToken', token: 'unused' },
      }),
    )
    expect(outcome).toMatchObject({
      kind: 'rejected',
      reply: {
        type: 'peerHelloRejected',
        reason: 'unsupported-version',
        support: { wire: DAEMON_WIRE_VERSION, min: DAEMON_WIRE_VERSION },
      },
    })
  }
  expect(authenticateDaemon).not.toHaveBeenCalled()
})

describe('the daemon socket speaks the permanent envelope', () => {
  it('refuses retired shared-secret hello before consulting machine credentials', async () => {
    const authenticateDaemon = vi.fn()
    const outcome = await receiveDaemonFrame(
      createDaemonAcceptor({ machines: { authenticateDaemon }, connectionId: 'retired-secret' }),
      frame({
        type: 'peerHello',
        v: DAEMON_WIRE_VERSION,
        caps: [],
        credential: { kind: 'daemonSecret', secret: 'former-host-secret' },
      }),
    )
    expect(outcome).toMatchObject({ kind: 'rejected' })
    expect(authenticateDaemon).not.toHaveBeenCalled()
  })

  it('retains offered and actually accepted daemon capabilities separately', async () => {
    const reg = await registryWithMachine()
    const hello = (caps: string[]) =>
      frame({
        type: 'peerHello',
        v: DAEMON_WIRE_VERSION,
        caps,
        credential: { kind: 'machineToken', token: 'tok', machineHint: 'm1' },
      })
    const negotiated = await receiveDaemonFrame(
      createDaemonAcceptor({
        machines: reg.live.machines,
        connectionId: 'caps-negotiated',
      }),
      hello([CAP_TERMINAL_OUTPUT_BINARY_V1, CAP_SESSION_ACCESS, 'future.daemon.cap']),
    )
    expect(negotiated).toMatchObject({
      kind: 'established',
      offeredCaps: [CAP_TERMINAL_OUTPUT_BINARY_V1, CAP_SESSION_ACCESS, 'future.daemon.cap'],
      acceptedCaps: [CAP_TERMINAL_OUTPUT_BINARY_V1, CAP_SESSION_ACCESS],
      reply: { caps: [CAP_TERMINAL_OUTPUT_BINARY_V1, CAP_SESSION_ACCESS] },
    })

    const unoffered = await receiveDaemonFrame(
      createDaemonAcceptor({
        machines: reg.live.machines,
        connectionId: 'caps-unoffered',
      }),
      hello([]),
    )
    expect(unoffered).toMatchObject({
      kind: 'established',
      offeredCaps: [],
      acceptedCaps: [],
      reply: { caps: [] },
    })
  })

  it.each([
    ['report `accepted` (POD-4886)', CAP_DELIVERY_ACCEPTED],
    ['report why a history cannot be copied (POD-9195)', CAP_CHAT_HISTORY_PROBLEM_V1],
  ])('accepts the capability with which a daemon may %s', async (_what, cap) => {
    const reg = await registryWithMachine()
    const negotiated = await receiveDaemonFrame(
      createDaemonAcceptor({ machines: reg.live.machines, connectionId: 'caps-accepted' }),
      frame({
        type: 'peerHello',
        v: DAEMON_WIRE_VERSION,
        caps: [cap],
        credential: { kind: 'machineToken', token: 'tok', machineHint: 'm1' },
      }),
    )
    expect(negotiated).toMatchObject({
      kind: 'established',
      acceptedCaps: [cap],
      reply: { caps: [cap] },
    })
  })

  it.each([
    {
      caps: ['terminal.picture.v1', CAP_TERMINAL_OUTPUT_BINARY_V1],
      accepted: ['terminal.picture.v1', CAP_TERMINAL_OUTPUT_BINARY_V1],
    },
    { caps: ['terminal.picture.v1'], accepted: [] },
    { caps: [CAP_TERMINAL_OUTPUT_BINARY_V1], accepted: [CAP_TERMINAL_OUTPUT_BINARY_V1] },
    {
      caps: ['terminal.picture.v1', CAP_TERMINAL_INPUT_BINARY_V1],
      accepted: [CAP_TERMINAL_INPUT_BINARY_V1],
    },
    { caps: [], accepted: [] },
  ])('negotiates pictures only with binary output: %j', async ({ caps, accepted }) => {
    const { reg, ws } = await authenticatedSocket(caps)
    try {
      expect(JSON.parse(ws.sent[0] ?? '')).toMatchObject({ type: 'peerHelloOk', caps: accepted })
      expect(ws.terminate).not.toHaveBeenCalled()
    } finally {
      await reg.dispose()
      await reg.sessionStore.close()
    }
  })

  it.each([
    'reset',
    'cut',
  ])('routes a %s picture as a picture item, in order, never as data (POD-4912)', async (reason) => {
    const { reg, ws } = await authenticatedSocket([
      CAP_TERMINAL_OUTPUT_BINARY_V1,
      CAP_TERMINAL_PICTURE_V1,
    ])
    const route = vi.spyOn(reg.gateway, 'routeDaemonOutput').mockImplementation(() => {})
    try {
      await ws.emit(
        'message',
        binaryFrame(
          { v: 1, type: 'ptyPicture', sessionId: 'session-picture', reason, cols: 120, rows: 40 },
          Uint8Array.of(0x1b, 0x63),
        ),
        true,
      )
      expect(ws.terminate).not.toHaveBeenCalled()
      expect(route).toHaveBeenCalledTimes(1)
      const [, batch] = route.mock.calls[0] ?? []
      expect(batch).toMatchObject({
        type: 'ptyPicture',
        sessionId: 'session-picture',
        reason,
        cols: 120,
        rows: 40,
      })
      expect(batch && [...batch.bytes]).toEqual([0x1b, 0x63])
      expect(batch).not.toHaveProperty('sourceFrames')
    } finally {
      await reg.dispose()
      await reg.sessionStore.close()
    }
  })

  // LEGACY(remove-after: 2027-03): a daemon before POD-9264 still sends it.
  it('ignores the last screen of an unwatched end: nothing is routed and the link stays', async () => {
    const { reg, ws } = await authenticatedSocket([
      CAP_TERMINAL_OUTPUT_BINARY_V1,
      CAP_TERMINAL_PICTURE_V1,
    ])
    const route = vi.spyOn(reg.gateway, 'routeDaemonOutput').mockImplementation(() => {})
    try {
      const metadata = { v: 1, type: 'ptyPicture', sessionId: 's', cols: 120, rows: 40 } as const
      await ws.emit('message', binaryFrame({ ...metadata, reason: 'end' }, Uint8Array.of(1)), true)
      expect(ws.terminate).not.toHaveBeenCalled()
      expect(route).not.toHaveBeenCalled()
      await ws.emit('message', binaryFrame({ ...metadata, reason: 'cut' }, Uint8Array.of(1)), true)
      expect(route).toHaveBeenCalledTimes(1)
    } finally {
      await reg.dispose()
      await reg.sessionStore.close()
    }
  })

  it('authenticates an envelope hello carrying a machine token', async () => {
    const reg = await registryWithMachine()
    const attach = vi.spyOn(reg.gateway, 'attachDaemon')
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit(
      'message',
      frame({
        type: 'peerHello',
        v: DAEMON_WIRE_VERSION,
        caps: [],
        credential: { kind: 'machineToken', token: 'tok', machineHint: 'm1' },
        claims: { hostname: 'box' },
      }),
    )
    expect(attach).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'machine', machine: 'm1' }),
      expect.objectContaining({ send: expect.any(Function), sendInput: expect.any(Function) }),
      [],
    )
    // The envelope peer gets the envelope reply, and it names the id the SERVER
    // resolved rather than anything the peer claimed.
    const reply = ws.sent.map((s) => JSON.parse(s) as { type: string; assignedId?: string })
    expect(reply[0]).toMatchObject({ type: 'peerHelloOk', assignedId: 'm1' })
  })

  it('routes negotiated native binary output with exact bytes and source frames', async () => {
    const reg = await registryWithMachine()
    const route = vi.spyOn(reg.gateway, 'routeDaemonOutput').mockImplementation(() => {})
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit(
      'message',
      frame({
        type: 'peerHello',
        v: DAEMON_WIRE_VERSION,
        caps: [CAP_TERMINAL_OUTPUT_BINARY_V1],
        credential: { kind: 'machineToken', token: 'tok', machineHint: 'm1' },
      }),
    )
    const payload = Uint8Array.of(0x00, 0xff, 0xe2, 0x82, 0x1b)
    const metadata: DaemonPtyOutputMetadata = {
      v: 1,
      type: 'ptyOutput',
      sessionId: asSessionId('binary-session'),
      sourceFrames: 3,
    }
    const encoded = encodeBinaryEnvelope(metadata, payload)
    await ws.emit('message', Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength))
    expect(route).toHaveBeenCalledOnce()
    const batch = route.mock.calls[0]![1]
    expect(batch).toMatchObject({ sessionId: 'binary-session', sourceFrames: 3 })
    expect(batch.bytes).toEqual(payload)
    expect(ws.terminate).not.toHaveBeenCalled()
  })

  it('serves exact binary PTY input only after the daemon negotiates it', async () => {
    const reg = await registryWithMachine()
    const attach = vi.spyOn(reg.gateway, 'attachDaemon')
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit(
      'message',
      frame({
        type: 'peerHello',
        v: DAEMON_WIRE_VERSION,
        caps: [CAP_TERMINAL_INPUT_BINARY_V1],
        credential: { kind: 'machineToken', token: 'tok', machineHint: 'm1' },
      }),
    )
    const transport = attach.mock.calls[0]?.[1] as {
      sendInput(input: import('@podium/protocol').DaemonPtyInputBatch): void
    }
    const payload = Uint8Array.of(0, 0xff, 0x1b, 0x0d)
    const input = { stream: 's1', seq: 1, clientId: 'browser-1' }
    transport.sendInput({
      sessionId: asSessionId('s1'),
      inputOrigin: 'human',
      input,
      bytes: payload,
    })
    expect(ws.binarySent).toHaveLength(1)
    const framed = ws.binarySent[0]
    expect(framed).toBeDefined()
    if (!framed) throw new Error('expected one binary PTY input frame')
    const decoded = decodeBinaryEnvelope(framed, DaemonPtyInputMetadata)
    expect(decoded.metadata).toMatchObject({
      sessionId: 's1',
      inputOrigin: 'human',
      input,
    })
    expect(decoded.payload).toEqual(payload)
    expect(ws.sent.filter((value) => value.includes('"type":"input"'))).toHaveLength(0)
  })

  it('terminates pre-auth binary locally while another daemon remains routable', async () => {
    const reg = await registryWithMachine()
    const route = vi.spyOn(reg.gateway, 'routeDaemonFrame').mockResolvedValue(undefined)
    const bad = fakeWs()
    const healthy = fakeWs()
    wireDaemonSocket(bad as never, reg, reg.workspaceId)
    wireDaemonSocket(healthy as never, reg, reg.workspaceId)
    await bad.emit('message', Buffer.from([0, 0, 0, 0]))
    expect(bad.terminate).toHaveBeenCalledOnce()
    await healthy.emit(
      'message',
      frame({
        type: 'hello',
        machineId: 'm1',
        token: 'tok',
        hostname: 'box',
      }),
    )
    await healthy.emit('message', frame({ type: 'agentExit', sessionId: 'session-1', code: 0 }))
    expect(route).toHaveBeenCalledOnce()
    expect(healthy.terminate).not.toHaveBeenCalled()
  })

  it('bounds the unauthenticated queue to one frame behind credential preparation', async () => {
    const reg = await registryWithMachine()
    const attach = vi.spyOn(reg.gateway, 'attachDaemon')
    const authenticate = reg.live.machines.authenticateDaemon.bind(reg.live.machines)
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.spyOn(reg.live.machines, 'authenticateDaemon').mockImplementation(async (request) => {
      await blocked
      return await authenticate(request)
    })
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)

    const credentialFrame = ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm1', token: 'tok', hostname: 'box' }),
    )
    const queuedFrame = ws.emit(
      'message',
      frame({ type: 'agentExit', sessionId: 'session-1', code: 0 }),
    )
    await ws.emit('message', frame({ type: 'agentExit', sessionId: 'session-2', code: 0 }))

    expect(ws.terminate).toHaveBeenCalledOnce()
    release()
    await Promise.all([credentialFrame, queuedFrame])
    expect(attach).not.toHaveBeenCalled()
  })

  it('terminates binary output after a handshake that did not negotiate it', async () => {
    const { reg, ws } = await authenticatedSocket([])
    const route = vi.spyOn(reg.gateway, 'routeDaemonFrame').mockResolvedValue(undefined)
    const binary = binaryFrame({ v: 1, type: 'ptyOutput', sessionId: 's1', sourceFrames: 1 })
    await ws.emit('message', binary)
    await ws.emit('message', frame({ type: 'agentExit', sessionId: 'session-1', code: 0 }))
    expect(ws.terminate).toHaveBeenCalledOnce()
    expect(route).not.toHaveBeenCalled()
  })

  it.each([
    ['truncated', Buffer.from([0, 0, 0])],
    ['wrong plane', binaryFrame({ v: 1, type: 'ptyOutput', sessionId: 's1', seq: 1, epoch: 0 })],
    [
      'unsupported version',
      binaryFrame({ v: 2, type: 'ptyOutput', sessionId: 's1', sourceFrames: 1 }),
    ],
    [
      'nonpositive source frames',
      binaryFrame({ v: 1, type: 'ptyOutput', sessionId: 's1', sourceFrames: 0 }),
    ],
    [
      'unsafe source frames',
      binaryFrame({
        v: 1,
        type: 'ptyOutput',
        sessionId: 's1',
        sourceFrames: Number.MAX_SAFE_INTEGER,
      }),
    ],
    ['oversized', Buffer.allocUnsafe(BINARY_ENVELOPE_MAX_MESSAGE_BYTES + 1)],
  ])('terminates negotiated %s binary output', async (_name, binary) => {
    const { ws } = await authenticatedSocket([CAP_TERMINAL_OUTPUT_BINARY_V1])
    await ws.emit('message', binary)
    expect(ws.terminate).toHaveBeenCalledOnce()
  })

  it('keeps an old daemon on one canonical legacy decode', async () => {
    const { reg, ws } = await authenticatedSocket([])
    const routeOutput = vi.spyOn(reg.gateway, 'routeDaemonOutput').mockImplementation(() => {})
    const routeFrame = vi.spyOn(reg.gateway, 'routeDaemonFrame').mockResolvedValue(undefined)
    await ws.emit(
      'message',
      frame({ type: 'agentFrameBatch', sessionId: 'legacy', frames: ['AP8=', ''] }),
    )
    expect(routeOutput).toHaveBeenCalledOnce()
    const batch = routeOutput.mock.calls[0]![1]
    expect(batch).toMatchObject({ sessionId: 'legacy', sourceFrames: 2 })
    // The BYTES, not the constructor. `decodeLegacyOutput` builds this with
    // `Buffer.from`, and a Buffer is a Uint8Array subclass that `toEqual`
    // nonetheless refuses to match — which is why the two assertions below had
    // never once run (POD-3368).
    expect(Uint8Array.from(batch.bytes)).toEqual(Uint8Array.of(0x00, 0xff))
    expect(routeFrame).not.toHaveBeenCalled()
    expect(ws.terminate).not.toHaveBeenCalled()
  })

  it('publishes the current server key on an ordinary reconnect', async () => {
    const reg = await registryWithMachine('m1', 'tok', 'server-key-1')
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit(
      'message',
      frame({
        type: 'peerHello',
        v: DAEMON_WIRE_VERSION,
        caps: [],
        credential: { kind: 'machineToken', token: 'tok', machineHint: 'm1' },
        claims: { hostname: 'box' },
      }),
    )
    expect(JSON.parse(ws.sent[0] ?? '{}')).toMatchObject({
      type: 'peerHelloOk',
      updatePubkey: 'server-key-1',
    })
  })

  it('serves a moved-in workspace its move rotation, so a machine offline through the move follows (POD-9045)', async () => {
    const sourceKey = mintUpdateSigningKey()
    const hostedKey = mintUpdateSigningKey()
    // What the import stored when the workspace opened here.
    const move = signUpdateKeyRotation(sourceKey, hostedKey.publicKey)
    const reg = await registryWithMachine('m1', 'tok', hostedKey.publicKey, seedMoveRotation(move))
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit(
      'message',
      frame({
        type: 'peerHello',
        v: DAEMON_WIRE_VERSION,
        caps: [],
        credential: { kind: 'machineToken', token: 'tok', machineHint: 'm1' },
        claims: { hostname: 'box' },
      }),
    )
    const reply = JSON.parse(ws.sent[0] ?? '{}') as {
      type: string
      updatePubkey: string
      updateKeyRotations: UpdateKeyRotation[]
    }
    expect(reply).toMatchObject({ type: 'peerHelloOk', updatePubkey: hostedKey.publicKey })
    expect(reply.updateKeyRotations).toEqual([move])
    // The machine's own rule takes it: pinned to the source's key, it reaches the hosted key.
    expect(
      acceptsUpdateKeyRotation(sourceKey.publicKey, reply.updatePubkey, reply.updateKeyRotations),
    ).toBe(true)
    // A machine pinned to any other key stays blocked.
    expect(
      acceptsUpdateKeyRotation(
        mintUpdateSigningKey().publicKey,
        reply.updatePubkey,
        reply.updateKeyRotations,
      ),
    ).toBe(false)
  })

  it('serves no move rotation where the server publishes no update key (POD-9045)', async () => {
    const sourceKey = mintUpdateSigningKey()
    const reg = await registryWithMachine(
      'm1',
      'tok',
      undefined,
      seedMoveRotation(signUpdateKeyRotation(sourceKey, mintUpdateSigningKey().publicKey)),
    )
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit(
      'message',
      frame({
        type: 'peerHello',
        v: DAEMON_WIRE_VERSION,
        caps: [],
        credential: { kind: 'machineToken', token: 'tok', machineHint: 'm1' },
        claims: { hostname: 'box' },
      }),
    )
    const reply = JSON.parse(ws.sent[0] ?? '{}') as Record<string, unknown>
    expect(reply.type).toBe('peerHelloOk')
    expect(reply).not.toHaveProperty('updatePubkey')
    expect(reply).not.toHaveProperty('updateKeyRotations')
  })

  it('refuses an envelope hello on an unsupported wire version, before auth', async () => {
    const reg = await registryWithMachine()
    const attach = vi.spyOn(reg.gateway, 'attachDaemon')
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit(
      'message',
      frame({
        type: 'peerHello',
        v: DAEMON_WIRE_VERSION + 9,
        caps: [],
        credential: { kind: 'machineToken', token: 'tok', machineHint: 'm1' },
      }),
    )
    expect(attach).not.toHaveBeenCalled()
    expect(ws.sent.map((s) => JSON.parse(s) as { reason?: string })[0]).toMatchObject({
      reason: 'unsupported-version',
    })
  })

  it('refuses a hello that claims the system role; no transport reaches system (POD-6286)', async () => {
    const reg = await registryWithMachine()
    const attach = vi.spyOn(reg.gateway, 'attachDaemon')
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit(
      'message',
      frame({
        type: 'peerHello',
        v: DAEMON_WIRE_VERSION,
        peerRole: 'system',
        caps: [],
        credential: { kind: 'machineToken', token: 'tok', machineHint: 'm1' },
      }),
    )
    expect(attach).not.toHaveBeenCalled()
    expect(JSON.parse(ws.sent[0] ?? '{}')).not.toMatchObject({ type: 'peerHelloOk' })
  })

  it('a system capability token grants nothing: the peer is an ordinary machine (POD-6286)', async () => {
    const reg = await registryWithMachine()
    const attach = vi.spyOn(reg.gateway, 'attachDaemon')
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit(
      'message',
      frame({
        type: 'peerHello',
        v: DAEMON_WIRE_VERSION,
        caps: ['peerRole:system', 'system'],
        credential: { kind: 'machineToken', token: 'tok', machineHint: 'm1' },
      }),
    )
    expect(attach).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'machine', machine: 'm1' }),
      expect.anything(),
      [],
    )
  })

  it('ignores reserved node capabilities without granting anything (ADR 5 D4.4)', async () => {
    const reg = await registryWithMachine()
    const attach = vi.spyOn(reg.gateway, 'attachDaemon')
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit(
      'message',
      frame({
        type: 'peerHello',
        v: DAEMON_WIRE_VERSION,
        caps: ['peerRole:node', 'upstream.push', 'feed.f1'],
        feedId: 'feed-f1',
        credential: { kind: 'machineToken', token: 'tok', machineHint: 'm1' },
      }),
    )
    // Attached as an ordinary machine; no elevation, and no accepted caps.
    expect(attach).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'machine', machine: 'm1' }),
      expect.objectContaining({ send: expect.any(Function), sendInput: expect.any(Function) }),
      [],
    )
    expect(JSON.parse(ws.sent[0] ?? '{}')).toMatchObject({ type: 'peerHelloOk', caps: [] })
  })
})

describe('handshake order at the real gateway', () => {
  it('refuses a second handshake on a live connection instead of re-authenticating', async () => {
    const reg = await registryWithMachine()
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm1', token: 'tok', hostname: 'box' }),
    )
    expect(ws.sent.some((s) => s.includes('helloOk'))).toBe(true)

    const before = ws.sent.length
    await ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm1', token: 'tok', hostname: 'box' }),
    )
    const after = ws.sent.slice(before).map((s) => JSON.parse(s) as { type: string })
    // A rejection, not a second helloOk — a live connection's principal is fixed.
    expect(after.some((m) => m.type === 'helloRejected')).toBe(true)
  })

  it('a rejected socket stays rejected: the peer cannot retry into an attach', async () => {
    const reg = await registryWithMachine()
    const attach = vi.spyOn(reg.gateway, 'attachDaemon')
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    // Wrong token first …
    await ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm1', token: 'nope', hostname: 'box' }),
    )
    expect(ws.sent.some((s) => s.includes('helloRejected'))).toBe(true)
    // … then the right one on the SAME socket. The daemon treats a rejection as
    // terminal (daemon.ts blocks, no reconnect loop) and so does the gateway.
    await ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm1', token: 'tok', hostname: 'box' }),
    )
    expect(attach).not.toHaveBeenCalled()
  })

  it('still routes ordinary control traffic after the handshake', async () => {
    const reg = await registryWithMachine()
    const onMsg = vi.spyOn(reg.gateway, 'routeDaemonFrame').mockResolvedValue(undefined)
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm1', token: 'tok', hostname: 'box' }),
    )
    await ws.emit('message', frame({ type: 'agentExit', sessionId: asSessionId('s1'), code: 0 }))
    expect(onMsg).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'machine', machine: 'm1' }),
      expect.objectContaining({ type: 'agentExit' }),
      // The socket's bound workspace travels with every frame (POD-7558).
      reg.workspaceId,
    )
  })
})

describe('recovery-only daemon handshake verification', () => {
  it('accepts an existing unrevoked token without touching its row', async () => {
    const world = await enrollmentHandshakeWorld()
    const touch = vi.spyOn(world.store.machines, 'touchMachine')
    try {
      expect(await receiveHello(world.machines, world.machineId, world.token, true)).toMatchObject({
        kind: 'established',
        machineId: world.machineId,
        name: 'Durable machine',
      })
      expect(touch).not.toHaveBeenCalled()
      expect((await world.store.machines.getMachine(world.machineId))?.hostname).toBe(
        'stored.local',
      )
    } finally {
      await world.store.close()
    }
  })

  it.each([
    {
      verdict: 'revoked token',
      setup: async () => {
        const world = await enrollmentHandshakeWorld({ revoked: true })
        return { world, token: world.token }
      },
    },
    {
      verdict: 'invalid token',
      setup: async () => {
        const world = await enrollmentHandshakeWorld()
        return { world, token: 'invalid-token' }
      },
    },
    {
      verdict: 'missing row',
      setup: async () => {
        const world = await enrollmentHandshakeWorld({ row: false })
        return { world, token: world.token }
      },
    },
  ])('rejects a $verdict without writing', async ({ setup }) => {
    const { world, token } = await setup()
    const touch = vi.spyOn(world.store.machines, 'touchMachine')
    try {
      expect((await receiveHello(world.machines, world.machineId, token, true)).kind).toBe(
        'rejected',
      )
      expect(touch).not.toHaveBeenCalled()
    } finally {
      await world.store.close()
    }
  })

  it('missing peer row requires re-pairing without recovering its ledger owner', async () => {
    const world = await enrollmentHandshakeWorld({
      queryOnly: false,
      row: false,
      ownerUserId: 'user:deleted',
    })
    try {
      expect(await world.store.users.get(asUserId('user:deleted'))).toBeUndefined()
      expect((await receiveHello(world.machines, world.machineId, world.token, false)).kind).toBe(
        'rejected',
      )
      expect(await world.store.machines.getMachine(world.machineId)).toBeUndefined()
    } finally {
      await world.store.close()
    }
  })

  it('rejects pairing before consuming its code', async () => {
    const world = await enrollmentHandshakeWorld({ queryOnly: false })
    if (!(await world.store.users.get(firstAdminMemberId())))
      await memberFacts(world.store).create(
        {
          id: firstAdminMemberId(),
          displayName: 'Pairer',
          role: 'admin',
          createdAt: new Date().toISOString(),
          disabledAt: null,
        },
        'hash',
      )
    const code = await world.machines.mintPairingCode({ ownerUserId: firstAdminMemberId() })
    const machineId = asMachineId('new-machine')
    try {
      const outcome = receiveDaemonFrame(
        createDaemonAcceptor({
          machines: world.machines,
          connectionId: 'verify-only-pair',
          verifyOnly: true,
        }),
        JSON.stringify({ type: 'pair', code, machineId, hostname: 'new.local' }),
      )
      expect((await outcome).kind).toBe('rejected')
      expect(await world.store.machines.getMachine(machineId)).toBeUndefined()
      expect(
        await world.machines.authenticateDaemon({
          type: 'pair',
          publicKey: publicKeyWire(mintSigningKeyPair()),
          code,
          machineId,
          hostname: 'new.local',
        }),
      ).toMatchObject({ ok: true, machineId })
    } finally {
      await world.store.close()
    }
  })

  it('keeps ordinary handshake touch and committed cache updates', async () => {
    const world = await enrollmentHandshakeWorld({ queryOnly: false })
    const touch = vi.spyOn(world.store.machines, 'touchMachine')
    await world.machines.listMachines()
    try {
      expect((await receiveHello(world.machines, world.machineId, world.token, false)).kind).toBe(
        'established',
      )
      expect(touch).toHaveBeenCalledWith(world.machineId, 'observed.local')
      expect(
        (await world.machines.listMachines()).find((row) => row.id === world.machineId)?.hostname,
      ).toBe('observed.local')
      expect((await world.store.machines.getMachine(world.machineId))?.hostname).toBe(
        'observed.local',
      )
    } finally {
      await world.store.close()
    }
  })
})

describe('payload identity is inert at the real MachinesService', () => {
  it('a valid token presented under another machine id is refused, not rebound', async () => {
    const reg = await registryWithMachine('m1', 'tok')
    await reg.live.machines.listMachines() // warm the cache; irrelevant to the assertion
    const attach = vi.spyOn(reg.gateway, 'attachDaemon')
    const ws = fakeWs()
    wireDaemonSocket(ws as never, reg, reg.workspaceId)
    await ws.emit(
      'message',
      frame({ type: 'hello', machineId: 'm-someone-elses', token: 'tok', hostname: 'evil' }),
    )
    expect(attach).not.toHaveBeenCalled()
    expect(ws.sent.some((s) => s.includes('helloRejected'))).toBe(true)
  })

  it('a token with no machine hint fails closed rather than scanning', async () => {
    const reg = await registryWithMachine()
    const directory = createMachineDirectory(reg.live.machines)
    expect(await directory.verifyMachineToken('tok')).toBeNull()
  })

  it('pairing passes the peer name through and records a public key once', async () => {
    const store = await openTestStore(':memory:')
    const pairing = new PairingManager({ store, installationId: 'installation-test' })
    const reg = await SessionRegistry.create(store, undefined, {
      instanceId: 'default',
      installationId: 'installation-test',
      pairing,
      updatePubkey: () => 'server-key-1',
    })
    const owner = asUserId('keypair-owner')
    await memberFacts(store).create(
      {
        id: owner,
        displayName: 'Pairer',
        role: 'member',
        createdAt: new Date().toISOString(),
        disabledAt: null,
      },
      'hash',
    )
    const code = await pairing.mint({ ownerUserId: owner })
    const directory = createMachineDirectory(reg.live.machines)
    const paired = await directory.redeemPairCode(code, {
      publicKey: publicKeyWire(mintSigningKeyPair()),
      machineId: asMachineId('m-new'),
      name: 'New Box',
      hostname: 'new.local',
    })
    expect(paired).toMatchObject({ machine: 'm-new', name: 'New Box' })
    expect(paired).toMatchObject({
      enrolledPublicKey: expect.any(String),
      updatePubkey: 'server-key-1',
    })
    // Single use.
    expect(await directory.redeemPairCode(code, { machineId: asMachineId('m-new') })).toBeNull()
  })

  /**
   * POD-1125: a pair code is permission to ADD a machine, not to take over one.
   *
   * TWO existing machines are seeded so the fixture can fail in either direction:
   * without a second row, "refuses rebind" is vacuous (nothing to steal). One is
   * owned and one is unowned so a guard that only protects rows with an
   * ownerUserId still fails (that weaker guard was a silent mutant). The
   * attacker is a third principal. Measured quantities: exact refuse reason on
   * BOTH victims, both victim tokens still verify, neither row is renamed, and
   * the same code still admits a NEW machineId (allowance branch).
   */
  it('a pair code cannot rebind an existing machine id', async () => {
    const store = await openTestStore(':memory:')
    await store.machines.upsertMachine({
      id: 'admin-laptop',
      name: 'Admin Laptop',
      hostname: 'admin.local',
      tokenHash: sha256('admin-tok'),
      ownerUserId: asUserId('user:admin'),
    })
    // Unowned but still registered — existence, not ownership, is the rule.
    await store.machines.upsertMachine({
      id: 'unowned-box',
      name: 'Unowned Box',
      hostname: 'unowned.local',
      tokenHash: sha256('unowned-tok'),
      ownerUserId: null,
    })
    const pairing = new PairingManager({ store, installationId: 'installation-test' })
    const reg = await SessionRegistry.create(store, undefined, {
      instanceId: 'default',
      installationId: 'installation-test',
      pairing,
    })
    const machines = reg.live.machines
    // Mint via the service so ownerUserId is stamped (hub PairingGrant is a narrower type).
    await memberFacts(store).create(
      {
        id: 'user:attacker',
        displayName: 'Pairer',
        role: 'member',
        createdAt: new Date().toISOString(),
        disabledAt: null,
      },
      'hash',
    )
    const code = await machines.mintPairingCode({ ownerUserId: asUserId('user:attacker') })

    // SECOND machine (attacker) attempts rebind under admin-laptop's id.
    const attackOwned = await machines.authenticateDaemon({
      type: 'pair',
      publicKey: publicKeyWire(mintSigningKeyPair()),
      code,
      machineId: asMachineId('admin-laptop'),
      hostname: 'evil.local',
      name: 'Attacker Box',
    })
    expect(attackOwned).toEqual({ ok: false, reason: 'machine id already registered' })

    // Same code, second victim: unowned existing row must refuse too.
    const attackUnowned = await machines.authenticateDaemon({
      type: 'pair',
      publicKey: publicKeyWire(mintSigningKeyPair()),
      code,
      machineId: asMachineId('unowned-box'),
      hostname: 'evil.local',
      name: 'Attacker Box',
    })
    expect(attackUnowned).toEqual({ ok: false, reason: 'machine id already registered' })

    // Both pre-existing credentials still verify — rebind would kill their tokens.
    expect(
      await machines.authenticateDaemon({
        type: 'hello',
        machineId: asMachineId('admin-laptop'),
        token: 'admin-tok',
        hostname: 'admin.local',
      }),
    ).toMatchObject({ ok: true, machineId: 'admin-laptop' })
    expect(
      await machines.authenticateDaemon({
        type: 'hello',
        machineId: asMachineId('unowned-box'),
        token: 'unowned-tok',
        hostname: 'unowned.local',
      }),
    ).toMatchObject({ ok: true, machineId: 'unowned-box' })

    // Rows not renamed and ownership not transferred (null stays null).
    expect(await store.machines.getMachine('admin-laptop')).toMatchObject({
      name: 'Admin Laptop',
    })
    expect(await store.machines.custodian('admin-laptop')).toBe('user:admin')
    expect(await store.machines.getMachine('unowned-box')).toMatchObject({
      name: 'Unowned Box',
    })
    expect(await store.machines.custodian('unowned-box')).toBeNull()

    // Collision refused BEFORE redeem, so the same code still admits a NEW id
    // (the allowance branch — without it the guard could be "refuse all pairs").
    const directory = createMachineDirectory(machines)
    const paired = await directory.redeemPairCode(code, {
      publicKey: publicKeyWire(mintSigningKeyPair()),
      machineId: asMachineId('attacker-fresh'),
      name: 'Attacker Box',
      hostname: 'evil.local',
    })
    expect(paired).toMatchObject({ machine: 'attacker-fresh', name: 'Attacker Box' })
    expect(paired?.enrolledPublicKey).toBeTruthy()
    expect(await store.machines.custodian('attacker-fresh')).toBe('user:attacker')
  })
})

describe('the machine principal carries owner and grants, and fails closed without them', () => {
  it('an existing machine row has no owner yet, so it grants `use` to nobody', async () => {
    const reg = await registryWithMachine()
    const directory = createMachineDirectory(reg.live.machines)
    const resolved = await directory.verifyMachineToken('tok', 'm1', { hostname: 'box' })
    expect(resolved).toMatchObject({ machine: 'm1', owner: null, grants: [] })
    // The all-in-one guard: authenticating to the server confers no execute on the
    // host machine, and an owner-less row confers it on nobody at all.
    expect(machineUseAllowed(resolved as NonNullable<typeof resolved>, null)).toBe(false)
  })
})

describe('legacy binding ownership handoff', () => {
  it('answers an inventory across machines without trusting identity claims', async () => {
    const store = await openTestStore(':memory:')
    const owner = asUserId((await store.users.earliestAdmin())!.id)
    expect(owner).not.toBe('user:sole')
    for (const machineId of ['m1', 'm2']) {
      await store.machines.upsertMachine({
        id: machineId,
        name: machineId,
        hostname: machineId,
        tokenHash: sha256('tok'),
        ownerUserId: owner,
      })
      await seedSessionRow(store, fixtureWriteScope(), {
        id: asSessionId(`legacy-${machineId}`),
        ownerUserId: owner,
        agentKind: 'codex',
        cwd: '/repo',
        title: 'legacy',
        name: null,
        archived: false,
        workState: null,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: null,
        resumeValue: null,
        status: 'hibernated',
        exitCode: null,
        durableLabel: `podium-legacy-${machineId}`,
        createdAt: '2026-07-01T00:00:00.000Z',
        finalActivityAt: '2026-07-01T00:00:00.000Z',
        lastResumedAt: null,
        spawnedBy: null,
        machineId: asMachineId(machineId),
        issueId: null,
      })
    }
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      const ws = fakeWs()
      wireDaemonSocket(ws as never, registry, registry.workspaceId)
      const dialer = createHandshakeDialer({
        credential: { kind: 'machineToken', token: 'tok', machineHint: 'm1' },
        claims: { machineId: 'm2' },
        bindingSessionIds: ['legacy-m1', 'legacy-m2', 'unknown'],
      })
      await ws.emit('message', frame(dialer.hello()))
      const step = dialer.receive(ws.sent[0]!)
      expect(step.action).toBe('established')
      if (step.action !== 'established') throw new Error('machine handshake failed')
      expect(step.bindingConfirmations).toEqual({
        'legacy-m1': { owner, machineId: 'm1', closed: false },
        'legacy-m2': { owner, machineId: 'm2', closed: false },
        unknown: { owner: null, machineId: null, closed: false },
      })
      const rejected = fakeWs()
      wireDaemonSocket(rejected as never, registry, registry.workspaceId)
      await rejected.emit(
        'message',
        frame({
          type: 'peerHello',
          v: DAEMON_WIRE_VERSION,
          caps: [],
          credential: { kind: 'machineToken', token: 'wrong', machineHint: 'm1' },
        }),
      )
      expect(rejected.sent.join('')).not.toContain('legacyBindingOwners')
    } finally {
      await registry.dispose()
      await store.close()
    }
  })
})
