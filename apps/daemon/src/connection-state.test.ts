import { createPrivateKey, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addSink, createRingBufferSink } from '@podium/logger'
import { asMachineId, asSessionId } from '@podium/model'
import {
  CAP_TERMINAL_INPUT_BINARY_V1,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
  CAP_TERMINAL_PICTURE_V1,
  DAEMON_WIRE_VERSION,
  DaemonPtyOutputMetadata,
  decodeBinaryEnvelope,
  encodeBinaryEnvelope,
  MIN_DAEMON_WIRE_VERSION,
  negotiateVersion,
  type PeerHello,
  type PeerHelloReply,
  SERVICE_RESTART_CLOSE,
  WORKSPACE_DELETED_CLOSE,
  WORKSPACE_HELD_ELSEWHERE_CLOSE,
  WORKSPACE_MACHINE_LIMIT_CLOSE,
  WORKSPACE_MOVED_CLOSE,
  WORKSPACE_RATE_LIMITED_CLOSE,
  WORKSPACE_SUSPENDED_CLOSE,
} from '@podium/protocol'
import {
  CAP_CHAT_HISTORY_PROBLEM_V1,
  CAP_CONTEXT_OBSERVATION_V1,
  CAP_DELIVERY_ACCEPTED,
  CAP_DELIVERY_NOT_IN_CONVERSATION,
  type DaemonMessage,
} from '@podium/protocol/daemon'
import vectors from '@podium/protocol/server-locate-vectors'
import { loadConfig, saveConfig } from '@podium/runtime/config'
import { readConnectivityForTest, writeConnectivity } from '@podium/runtime/connectivity'
import { readDaemonHealth, writeDaemonHealth } from '@podium/runtime/daemon-health'
import { LINK_PING_INTERVAL_MS } from '@podium/runtime/link-heartbeat'
import { ParentProcess } from '@podium/runtime/parent-process'
import { removeRecord, writeRecord } from '@podium/runtime/run-registry'
import { developmentSourceVersion } from '@podium/runtime/source-version'
import { openDatabase } from '@podium/runtime/sqlite'
import {
  instanceInstallSecrets,
  readOrCreateUpdateSigningKey,
  rotateUpdateSigningKey,
} from '@podium/runtime/update-signing-key'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RawData } from 'ws'
import { buildReport } from './build-report'
import { ChatHold } from './chat-hold'
import {
  createDaemonConnection as createConnection,
  type DaemonConnectionDeps,
  describeSocketError,
} from './connection-state'
import type { DaemonOptions, ReconnectTimers } from './daemon-options'
import { releaseTestReportStores, testReportStore } from './fixtures/report-store'
import { loadIdentity } from './identity'
import { createQueueDrainOutbox } from './queue-drain-outbox'
import { createRuntimeEventOutbox, type DurableRuntimeEvent } from './runtime-event-outbox'

const roots: string[] = []
const MACHINE_ID = asMachineId('11111111-1111-4111-8111-111111111111')
afterEach(() => {
  releaseTestReportStores()
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const temp = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'podium-connection-state-'))
  roots.push(root)
  return root
}

const ok: PeerHelloReply = { type: 'peerHelloOk', v: DAEMON_WIRE_VERSION, caps: [], name: 'box' }

/** What a scripted server answers a daemon's hello with, and what it does with its frames. */
type TestAttachment =
  | { readonly established: false; readonly reply: PeerHelloReply }
  | {
      readonly established: true
      readonly reply: PeerHelloReply
      readonly machineId: string
      deliver(msg: DaemonMessage): void
      deliverOutput(batch: unknown): void
      close(): void
    }

/** A scripted server behind `/daemon`: it answers the first hello; a throw drops the socket. */
interface TestServer {
  attach(args: { hello: PeerHello }): Promise<TestAttachment>
}

type TestOptions = DaemonOptions & { testServer?: TestServer }

/**
 * The daemon's one transport (POD-8168: no in-process link) in front of a scripted server: a
 * socket that opens at once, hands the first text frame (the hello) to the server, answers with
 * its reply, and passes the frames after it, decoded, to the server's `deliver` and
 * `deliverOutput`.
 */
function scriptedServerSocket(server: TestServer): {
  openSocket: () => FakeSocket
  sendApplicationFrame: (socket: unknown, msg: DaemonMessage) => boolean
} {
  let attachment: Extract<TestAttachment, { established: true }> | undefined
  return {
    openSocket: () => {
      attachment = undefined
      const socket = new FakeSocket()
      let helloSeen = false
      const send = socket.send.bind(socket)
      socket.send = (data: string | Uint8Array) => {
        send(data)
        if (typeof data !== 'string') {
          const decoded = decodeBinaryEnvelope(data, DaemonPtyOutputMetadata)
          const meta = decoded.metadata as Record<string, unknown>
          const { v: _v, ...rest } = meta
          attachment?.deliverOutput({ ...rest, bytes: decoded.payload })
          return
        }
        if (helloSeen) return
        helloSeen = true
        void server.attach({ hello: JSON.parse(data) as PeerHello }).then(
          (answer) => {
            if (answer.established) attachment = answer
            socket.message(answer.reply)
          },
          () => socket.emit('close', 1006),
        )
      }
      const close = socket.close.bind(socket)
      socket.close = () => {
        attachment?.close()
        attachment = undefined
        close()
      }
      queueMicrotask(() => socket.emit('open'))
      return socket
    },
    sendApplicationFrame: (_socket, msg) => {
      attachment?.deliver(msg)
      return true
    },
  }
}

/** Every connection of these tests: one with a scripted server reaches it over its socket. */
function createDaemonConnection(
  deps: Parameters<typeof createConnection>[0] & { options: TestOptions },
): ReturnType<typeof createConnection> {
  const server = deps.options.testServer
  return createConnection(server ? { ...deps, ...scriptedServerSocket(server) } : deps)
}

function localOptions(
  capture: (hello: PeerHello) => void,
  extra: Partial<TestOptions> = {},
): TestOptions {
  return {
    serverUrl: 'ws://unused',
    identityDir: temp(),
    testServer: {
      attach: async ({ hello }) => {
        capture(hello)
        return {
          established: true,
          reply: ok,
          machineId: MACHINE_ID,
          deliver: vi.fn(),
          deliverOutput: vi.fn(),
          close: vi.fn(),
        }
      },
    },
    ...extra,
  }
}

function connection(
  options: TestOptions,
  identity: { token?: string; updatePubkey?: string } = {},
) {
  return createDaemonConnection({
    options,
    build: buildReport(process.env, undefined),
    machineId: MACHINE_ID,
    identity,
    receiveApplicationFrame: vi.fn(),
    sendApplicationFrame: vi.fn(() => true),
    queueDrainOutbox: createQueueDrainOutbox(testReportStore(temp())),
    runtimeEventOutbox: createRuntimeEventOutbox(testReportStore(temp())),
    onConnected: vi.fn(),
    onTerminal: vi.fn(),
  })
}

it('daemon-first self-hosted rollout links a current daemon to an old wire-3 server', async () => {
  let offered: PeerHello | undefined
  const options = localOptions(() => {}, { machineToken: 'retained-token' })
  options.testServer = {
    attach: async ({ hello }) => {
      offered = hello
      const result = negotiateVersion(
        { min: hello.vmin ?? hello.v, max: hello.v },
        { wire: 3, min: 3 },
      )
      if (!result.ok) return { established: false, reply: result.rejection }
      return {
        established: true,
        reply: { ...ok, v: result.agreed },
        machineId: MACHINE_ID,
        deliver: vi.fn(),
        deliverOutput: vi.fn(),
        close: vi.fn(),
      }
    },
  }
  const state = connection(options, { token: 'retained-token' })
  try {
    await state.start()
    expect(offered).toMatchObject({ v: DAEMON_WIRE_VERSION, vmin: MIN_DAEMON_WIRE_VERSION })
    expect(state.state).toBe('connected')
  } finally {
    await state.close()
  }
})

describe('startup admission ownership', () => {
  it.each([
    false,
    true,
  ])('commits before application work and fences a losing claim (%s)', async (lose) => {
    const order: string[] = []
    const identity = { token: 'retained-token' }
    const receive = vi.fn()
    const options = localOptions(() => {}, {
      machineToken: 'retained-token',
      onAdmitted: () => {
        order.push('commit')
        if (lose) throw new Error('lost ownership election')
      },
    })
    const state = createDaemonConnection({
      options,
      build: buildReport(process.env, undefined),
      machineId: MACHINE_ID,
      identity,
      receiveApplicationFrame: receive,
      sendApplicationFrame: vi.fn(() => true),
      queueDrainOutbox: createQueueDrainOutbox(testReportStore(temp())),
      runtimeEventOutbox: createRuntimeEventOutbox(testReportStore(temp())),
      onConnected: () => {
        order.push('application')
      },
      onTerminal: vi.fn(),
    })
    try {
      if (lose) {
        await expect(state.start()).rejects.toThrow(/lost ownership election/)
        expect(state.state).toBe('blocked')
        expect(order).toEqual(['commit'])
        expect(receive).not.toHaveBeenCalled()
        expect(identity.token).toBe('retained-token')
      } else {
        await state.start()
        expect(order).toEqual(['commit', 'application'])
        expect(state.state).toBe('connected')
      }
    } finally {
      await state.close()
    }
  })

  it('does not commit startup migrations when the server update-key pin refuses admission', async () => {
    const admitted = vi.fn()
    const options = localOptions(() => {}, { machineToken: 'retained-token', onAdmitted: admitted })
    options.testServer = {
      attach: async () => ({
        established: true,
        reply: { ...ok, updatePubkey: 'new-server-key' },
        machineId: MACHINE_ID,
        deliver: vi.fn(),
        deliverOutput: vi.fn(),
        close: vi.fn(),
      }),
    }
    const state = connection(options, { token: 'retained-token', updatePubkey: 'old-server-key' })
    try {
      await expect(state.start()).rejects.toThrow(/publisher update key was replaced/)
      expect(admitted).not.toHaveBeenCalled()
      expect(state.state).toBe('blocked')
    } finally {
      await state.close()
    }
  })
})

describe('daemon connection credential state machine', () => {
  it.each([
    [
      'explicit stage-one bearer',
      { machineToken: 'local-secret' },
      {},
      { kind: 'machineToken', token: 'local-secret', machineHint: MACHINE_ID },
    ],
    [
      'machine token',
      {},
      { token: 'machine-token' },
      { kind: 'machineToken', token: 'machine-token', machineHint: MACHINE_ID },
    ],
  ] as const)('uses the shared handshake for the %s credential', async (_name, opts, identity, expected) => {
    let hello: PeerHello | undefined
    const state = connection(
      localOptions((value) => (hello = value), opts),
      { ...identity },
    )
    await state.start()
    expect(hello?.caps).toContain(CAP_TERMINAL_OUTPUT_BINARY_V1)
    expect(hello?.caps).toContain(CAP_TERMINAL_PICTURE_V1)
    expect(hello).toMatchObject({
      type: 'peerHello',
      peerRole: 'machine',
      credential: expected,
      claims: { machineId: MACHINE_ID },
    })
    expect(state.state).toBe('connected')
    expect(hello?.build?.appVersion).toBe(buildReport(process.env, undefined).appVersion)
    expect(hello?.build?.wireSchemaDigest).toBeTypeOf('string')
    expect(hello?.build?.installKind).toBeTypeOf('string')
    if (hello?.build?.installKind === 'source') {
      // A source daemon offers NO delivery: it has no install directory, so a
      // verified bundle is bytes it would have nowhere to put (spec §1).
      expect(hello.caps).not.toContain('update.delivery.feed')
    } else {
      expect(hello?.caps).toEqual(expect.arrayContaining(['update.delivery.feed']))
    }
    await state.close()
  })

  it('is session-only when the sibling server owns the parent update participant', async () => {
    let hello: PeerHello | undefined
    const build = {
      ...buildReport(process.env, undefined),
      installKind: 'installed' as const,
    }
    const state = createDaemonConnection({
      options: localOptions((value) => (hello = value), { machineToken: 'local-secret' }),
      build,
      reportUpdateIdentity: false,
      machineId: MACHINE_ID,
      identity: {},
      receiveApplicationFrame: vi.fn(),
      sendApplicationFrame: vi.fn(),
      onConnected: vi.fn(),
      onTerminal: vi.fn(),
      queueDrainOutbox: createQueueDrainOutbox(testReportStore(temp())),
      runtimeEventOutbox: createRuntimeEventOutbox(testReportStore(temp())),
    })

    await state.start()

    expect(hello?.build).toBeUndefined()
    expect(hello?.caps).not.toContain('update.delivery.feed')
    await state.close()
  })

  it.each([
    {},
    { identityReadOnly: true },
    { machineToken: 'local-secret' },
  ])('publishes role health independently of machine presence (%j)', async (extra) => {
    const options = localOptions(() => {}, extra)
    vi.stubEnv('PODIUM_STATE_DIR', options.identityDir!)
    writeRecord({ role: 'daemon', pid: process.pid, startedAt: new Date().toISOString() })
    // Construct only: use the actual default probe without spawning a parent or role.
    const parent = new ParentProcess({ port: 1, children: ['daemon'], env: {} })
    const probe = () => parent['deps'].probeDaemonHealth()
    const machinePresence = writeConnectivity(
      { state: 'connected', processId: 1, appVersion: 'supervisor' },
      options.identityDir,
    )
    const build = { ...buildReport(process.env, undefined), appVersion: '2.0.0' }
    const state = createDaemonConnection({
      options,
      build,
      machineId: MACHINE_ID,
      identity: { token: 'token' },
      receiveApplicationFrame: vi.fn(),
      sendApplicationFrame: vi.fn(),
      onConnected: () => ({ convergedVersion: '2.0.0' }),
      onTerminal: vi.fn(),
      queueDrainOutbox: createQueueDrainOutbox(testReportStore(temp())),
      runtimeEventOutbox: createRuntimeEventOutbox(testReportStore(temp())),
    })

    await state.start()
    expect(readDaemonHealth(options.identityDir)).toMatchObject({
      state: 'connected',
      processId: process.pid,
      appVersion: '2.0.0',
      convergedVersion: '2.0.0',
    })
    expect(await probe()).toEqual({
      connected: true,
      appVersion: '2.0.0',
      convergedVersion: '2.0.0',
    })
    if (options.identityReadOnly || options.machineToken) {
      expect(readConnectivityForTest(options.identityDir)).toEqual(machinePresence)
    } else {
      expect(readConnectivityForTest(options.identityDir)?.processId).toBe(process.pid)
    }
    await state.close()
    expect(readDaemonHealth(options.identityDir)?.state).toBe('disconnected')
    expect((await probe()).connected).toBe(false)
    if (options.identityReadOnly || options.machineToken) {
      expect(readConnectivityForTest(options.identityDir)).toEqual(machinePresence)
    }
    const next = connection(options, { token: 'token' })
    await next.start()
    expect(readDaemonHealth(options.identityDir)?.convergedVersion).toBeUndefined()
    await next.close()
  })

  it('refuses missing, corrupt, mismatched and dead daemon witnesses in the default probe', async () => {
    const dir = temp()
    vi.stubEnv('PODIUM_STATE_DIR', dir)
    const parent = new ParentProcess({ port: 1, children: ['daemon'], env: {} })
    const probe = () => parent['deps'].probeDaemonHealth()
    const down = { connected: false, appVersion: null, convergedVersion: null }
    const witness = {
      state: 'connected' as const,
      processId: process.pid,
      appVersion: '2.0.0',
      convergedVersion: '2.0.0',
    }
    const record = (pid: number) =>
      writeRecord({
        role: 'daemon',
        pid,
        startedAt: new Date().toISOString(),
      })
    record(process.pid)
    // Even matching legacy machine presence cannot substitute for role health.
    writeConnectivity(witness, dir)
    expect(await probe()).toEqual(down)
    writeFileSync(join(dir, 'run', 'daemon-health.json'), '{invalid')
    expect(await probe()).toEqual(down)
    writeDaemonHealth({ ...witness, processId: undefined }, dir)
    expect(await probe()).toEqual(down)
    // This positive PID is beyond supported OS PID ranges; no child is spawned.
    const deadPid = 2_147_483_647
    writeDaemonHealth({ ...witness, processId: deadPid }, dir)
    expect(await probe()).toEqual(down)
    record(deadPid)
    expect(await probe()).toEqual(down)
    writeDaemonHealth(witness, dir)
    removeRecord('daemon')
    expect(await probe()).toEqual(down)
    record(process.pid)
    for (const state of [
      'connecting',
      'awaiting-ack',
      'disconnected',
      'unauthorized',
      'blocked',
    ] as const) {
      writeDaemonHealth({ ...witness, state }, dir)
      expect((await probe()).connected).toBe(false)
    }
  })

  it('pins the server key on first bootstrap and refuses later rotation', async () => {
    const firstOptions = localOptions(() => {}, { machineToken: 'local-secret' })
    const identityDir = firstOptions.identityDir as string
    firstOptions.testServer = {
      attach: async () => ({
        established: true,
        reply: { ...ok, updatePubkey: 'server-key-1' },
        machineId: MACHINE_ID,
        deliver: vi.fn(),
        deliverOutput: vi.fn(),
        close: vi.fn(),
      }),
    }

    const first = connection(firstOptions)
    await first.start()
    expect(loadIdentity({ dir: identityDir }).updatePubkey).toBe('server-key-1')
    await first.close()

    const secondOptions = localOptions(() => {}, { machineToken: 'local-secret', identityDir })
    secondOptions.testServer = {
      attach: async () => ({
        established: true,
        reply: { ...ok, updatePubkey: 'server-key-2' },
        machineId: MACHINE_ID,
        deliver: vi.fn(),
        deliverOutput: vi.fn(),
        close: vi.fn(),
      }),
    }
    const second = connection(secondOptions, loadIdentity({ dir: identityDir }))
    await expect(second.start()).rejects.toThrow(/publisher update key was replaced/i)
    expect(second.state).toBe('blocked')
    expect(loadIdentity({ dir: identityDir }).updatePubkey).toBe('server-key-1')
  })

  it('pins the update key for an existing bearer and leaves it unchanged on reconnect', async () => {
    const firstOptions = localOptions(() => {}, { machineToken: 'stage-one-token' })
    const identityDir = firstOptions.identityDir as string
    firstOptions.testServer = {
      attach: async () => ({
        established: true,
        reply: {
          ...ok,
          issuedToken: 'token-1',
          updatePubkey: 'server-key-1',
        },
        machineId: MACHINE_ID,
        deliver: vi.fn(),
        deliverOutput: vi.fn(),
        close: vi.fn(),
      }),
    }

    const first = connection(firstOptions)
    await first.start()
    expect(loadIdentity({ dir: identityDir })).toMatchObject({
      token: 'token-1',
      updatePubkey: 'server-key-1',
    })
    await first.close()

    const secondOptions = localOptions(() => {}, { identityDir })
    const second = connection(secondOptions, loadIdentity({ dir: identityDir }))
    await second.start()

    expect(loadIdentity({ dir: identityDir }).updatePubkey).toBe('server-key-1')
    await second.close()
  })

  it('learns the key for a daemon paired before the pin existed', async () => {
    // Upgrade path: the identity file carries a token but no updatePubkey, because
    // it was written before the pin shipped. An absent pin is not a changed key —
    // blocking here would brick every daemon enrolled before the guard.
    const options = localOptions(() => {}, { identityDir: temp() })
    const identityDir = options.identityDir as string
    options.testServer = {
      attach: async () => ({
        established: true,
        reply: { ...ok, updatePubkey: 'server-key-1' },
        machineId: MACHINE_ID,
        deliver: vi.fn(),
        deliverOutput: vi.fn(),
        close: vi.fn(),
      }),
    }

    const state = connection(options, { token: 'token-from-before-the-guard' })
    await state.start()

    expect(state.state).toBe('connected')
    expect(loadIdentity({ dir: identityDir }).updatePubkey).toBe('server-key-1')
    await state.close()
  })

  it('accepts a changed key only through a valid old-key-signed rotation', async () => {
    const signingDir = openDatabase(':memory:')
    signingDir.exec(
      'CREATE TABLE server_secrets (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)',
    )
    signingDir.exec(
      'CREATE TABLE install_vault_key (id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1), key_id TEXT NOT NULL, wrapped_data_key TEXT NOT NULL, created_at TEXT NOT NULL)',
    )
    const original = readOrCreateUpdateSigningKey(signingDir, { secrets: instanceInstallSecrets })
    const firstOptions = localOptions(() => {}, { machineToken: 'stage-one-token' })
    const identityDir = firstOptions.identityDir as string
    firstOptions.testServer = {
      attach: async () => ({
        established: true,
        reply: { ...ok, issuedToken: 'token-1', updatePubkey: original.publicKey },
        machineId: MACHINE_ID,
        deliver: vi.fn(),
        deliverOutput: vi.fn(),
        close: vi.fn(),
      }),
    }

    const first = connection(firstOptions)
    await first.start()
    await first.close()

    const rotated = rotateUpdateSigningKey(signingDir, { secrets: instanceInstallSecrets })
    signingDir.close()
    const secondOptions = localOptions(() => {}, { identityDir })
    secondOptions.testServer = {
      attach: async () => ({
        established: true,
        reply: {
          ...ok,
          updatePubkey: rotated.publicKey,
          updateKeyRotations: rotated.rotations,
        },
        machineId: MACHINE_ID,
        deliver: vi.fn(),
        deliverOutput: vi.fn(),
        close: vi.fn(),
      }),
    }

    const second = connection(secondOptions, loadIdentity({ dir: identityDir }))
    await second.start()
    expect(second.state).toBe('connected')
    expect(loadIdentity({ dir: identityDir }).updatePubkey).toBe(rotated.publicKey)
    await second.close()
  })

  it('refuses a changed server key on ordinary reconnect', async () => {
    const firstOptions = localOptions(() => {}, { machineToken: 'stage-one-token' })
    const identityDir = firstOptions.identityDir as string
    firstOptions.testServer = {
      attach: async () => ({
        established: true,
        reply: {
          ...ok,
          issuedToken: 'token-1',
          updatePubkey: 'server-key-1',
        },
        machineId: MACHINE_ID,
        deliver: vi.fn(),
        deliverOutput: vi.fn(),
        close: vi.fn(),
      }),
    }

    const first = connection(firstOptions)
    await first.start()
    await first.close()

    const secondOptions = localOptions(() => {}, { identityDir })
    secondOptions.testServer = {
      attach: async () => ({
        established: true,
        reply: { ...ok, updatePubkey: 'server-key-2' },
        machineId: MACHINE_ID,
        deliver: vi.fn(),
        deliverOutput: vi.fn(),
        close: vi.fn(),
      }),
    }

    const second = connection(secondOptions, loadIdentity({ dir: identityDir }))
    await expect(second.start()).rejects.toThrow(/publisher update key was replaced/i)
    expect(second.state).toBe('blocked')
    expect(loadIdentity({ dir: identityDir }).updatePubkey).toBe('server-key-1')
  })

  it('classifies authorization denial as terminal and never enters reconnect backoff', async () => {
    const setTimeout = vi.fn()
    const timers: ReconnectTimers = { setTimeout, clearTimeout: vi.fn() }
    const options = localOptions(() => {}, { machineToken: 'bad', reconnectTimers: timers })
    options.testServer = {
      attach: async () => ({
        established: false,
        reply: { type: 'peerHelloRejected', reason: 'auth-failed', message: 'denied' },
      }),
    }
    const state = connection(options)
    await expect(state.start()).rejects.toThrow(/denied/)
    expect(state.state).toBe('unauthorized')
    // Only the socket's open and hello deadlines (10 s each, cleared with the socket): no
    // reconnect backoff is armed.
    expect(setTimeout.mock.calls.map((call) => call[1])).toEqual([10_000, 10_000])
  })
})

describe('the machine’s own heartbeat (POD-9625)', () => {
  async function linked() {
    const clock = timerHarness()
    const sockets = [new PingingSocket(), new PingingSocket()]
    const first = sockets[0] as PingingSocket
    const { state } = remoteConnection(sockets, clock.timers)
    const started = state.start()
    first.emit('open')
    first.message(ok)
    await started
    return { clock, first, state }
  }

  it('ends a link the server went silent on, and goes to redial', async () => {
    const { clock, first, state } = await linked()
    for (let n = 0; n < 3; n++) clock.runNext(LINK_PING_INTERVAL_MS)
    expect(first.pings).toBe(3)
    expect(first.terminateCalls).toBe(0)
    clock.runNext(LINK_PING_INTERVAL_MS)
    expect(first.terminateCalls).toBe(1)
    expect(state.state).toBe('backoff')
    expect(clock.next(LINK_PING_INTERVAL_MS)).toBeUndefined()
    await state.close()
  })

  it('keeps a link that answers, and stops with its socket', async () => {
    const { clock, first, state } = await linked()
    for (let n = 0; n < 12; n++) {
      clock.runNext(LINK_PING_INTERVAL_MS)
      if (n % 3 === 2) first.emit('pong')
    }
    expect(first.terminateCalls).toBe(0)
    first.finishClose()
    expect(clock.next(LINK_PING_INTERVAL_MS)).toBeUndefined()
    await state.close()
  })
})

class FakeSocket extends EventEmitter {
  readyState = 1
  sent: Array<string | Uint8Array> = []
  closeImmediately = true
  closeCalls = 0
  terminateCalls = 0
  constructor(closeImmediately = true) {
    super()
    this.closeImmediately = closeImmediately
  }
  send(data: string | Uint8Array): void {
    this.sent.push(data)
  }
  close(): void {
    this.closeCalls += 1
    this.readyState = 2
    if (this.closeImmediately) this.finishClose()
  }
  finishClose(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit('close')
  }
  terminate(): void {
    this.terminateCalls += 1
    this.finishClose()
  }
  message(value: PeerHelloReply): void {
    this.emit('message', Buffer.from(JSON.stringify(value)) as RawData)
  }
  binary(data: Uint8Array): void {
    this.emit('message', data as RawData, true)
  }
}

class PingingSocket extends FakeSocket {
  pings = 0
  ping(): void {
    this.pings += 1
  }
}

interface ScheduledTimer {
  readonly fn: () => void
  readonly ms: number
  cleared: boolean
}

function timerHarness() {
  const scheduled: ScheduledTimer[] = []
  const timers: ReconnectTimers = {
    setTimeout: vi.fn((fn: () => void, ms: number) => {
      const timer = { fn, ms, cleared: false }
      scheduled.push(timer)
      return timer
    }),
    clearTimeout: vi.fn((handle: unknown) => {
      ;(handle as ScheduledTimer).cleared = true
    }),
  }
  const next = (ms: number): ScheduledTimer | undefined =>
    scheduled.find((timer) => timer.ms === ms && !timer.cleared)
  const runNext = (ms: number): void => {
    const timer = next(ms)
    if (!timer) throw new Error(`no pending ${ms}ms timer`)
    timer.cleared = true
    timer.fn()
  }
  const pending = (): ScheduledTimer[] => scheduled.filter((timer) => !timer.cleared)
  return { timers, next, runNext, pending }
}

function remoteConnection(
  sockets: FakeSocket[],
  timers: ReconnectTimers,
  identityDir = temp(),
  random = Math.random,
  extra: { workspaceId?: string; now?: () => number; reportDir?: string } = {},
) {
  let socketIndex = 0
  const onConnected = vi.fn()
  const onTerminal = vi.fn()
  const onLinkLost = vi.fn()
  const onRuntimeEventsReplayed = vi.fn()
  const store = testReportStore(extra.reportDir ?? temp())
  const queueDrainOutbox = createQueueDrainOutbox(store)
  const runtimeEventOutbox = createRuntimeEventOutbox(store)
  const sendApplicationFrame = vi.fn(() => true)
  const state = createDaemonConnection({
    options: {
      serverUrl: 'ws://server',
      identityDir,
      reconnectTimers: timers,
      workspaceId: extra.workspaceId,
    },
    build: buildReport(process.env, undefined),
    machineId: MACHINE_ID,
    identity: { token: 'token' },
    receiveApplicationFrame: vi.fn(),
    sendApplicationFrame,
    queueDrainOutbox,
    runtimeEventOutbox,
    onConnected,
    onTerminal,
    onLinkLost,
    onRuntimeEventsReplayed,
    random,
    now: extra.now,
    openSocket: () => {
      const active = sockets[socketIndex++]
      if (!active) throw new Error('test exhausted its fake sockets')
      return active
    },
  })
  return {
    state,
    onConnected,
    onTerminal,
    onLinkLost,
    onRuntimeEventsReplayed,
    sendApplicationFrame,
    queueDrainOutbox,
    runtimeEventOutbox,
  }
}

it.each([
  WORKSPACE_MOVED_CLOSE,
  WORKSPACE_HELD_ELSEWHERE_CLOSE,
])('redials a workspace move ($code) within 500 ms with one info line', async (close) => {
  const harness = timerHarness()
  const sockets = [new FakeSocket(), new FakeSocket()]
  const { state } = remoteConnection(sockets, harness.timers)
  const sink = createRingBufferSink()
  const removeSink = addSink(sink)
  try {
    void state.start()
    sockets[0]!.emit('close', close.code)
    const retry = harness.pending()[0]!
    expect(retry.ms).toBeGreaterThanOrEqual(0)
    expect(retry.ms).toBeLessThanOrEqual(500)
    expect(state.state).toBe('backoff')
    const lines = sink.snapshot().filter((record) => record.code === close.code)
    expect(lines).toEqual([expect.objectContaining({ level: 'info', code: close.code })])
    harness.runNext(retry.ms)
    expect(state.state).toBe('connecting')
    sockets[1]!.emit('open')
    expect(sockets[1]!.sent).toHaveLength(1)
  } finally {
    await state.close()
    removeSink()
  }
})

it.each([
  [403, 'workspace_suspended', 'suspended'],
  [410, 'workspace_deleted', 'deleted'],
  [403, 'plan_limit_reached', 'backoff'],
] as const)('handles HTTP %s %s during a Node ws upgrade', async (statusCode, error, expected) => {
  const harness = timerHarness()
  const socket = new FakeSocket()
  const { state, onTerminal } = remoteConnection([socket], harness.timers)
  try {
    void state.start()
    const response = Object.assign(new EventEmitter(), { statusCode, setEncoding: vi.fn() })
    socket.emit('unexpected-response', {}, response)
    response.emit('data', '{"error":')
    response.emit('data', JSON.stringify(error) + '}')
    response.emit('end')
    expect(state.state).toBe(expected)
    if (expected === 'suspended') expect(harness.pending().map((t) => t.ms)).toEqual([600_000])
    if (expected === 'deleted') expect(harness.pending()).toEqual([])
    expect(onTerminal).not.toHaveBeenCalled()
  } finally {
    await state.close()
  }
})

it('waits ten minutes per suspended dial and drains both outboxes after admission', async () => {
  const harness = timerHarness()
  const sockets = [new FakeSocket(), new FakeSocket(), new FakeSocket()]
  const dir = temp()
  const { state, onTerminal, sendApplicationFrame, queueDrainOutbox, runtimeEventOutbox } =
    remoteConnection(sockets, harness.timers, dir)
  const sink = createRingBufferSink()
  const removeSink = addSink(sink)
  try {
    void state.start()
    sockets[0]!.emit('open')
    sockets[0]!.message(ok)
    sockets[0]!.emit('close', WORKSPACE_SUSPENDED_CLOSE.code)
    const report: DaemonMessage = {
      type: 'runtimeQueueDrainAbandoned',
      reportId: 'report-1',
      sessionId: asSessionId('session-1'),
      turnIds: ['message-1'],
      reason: 'never-live',
    }
    const event = retainedEvent('during-suspension')
    state.send(report)
    state.send(event)
    expect(queueDrainOutbox.pending()).toEqual([report])
    expect(runtimeEventOutbox.pending()).toEqual([event])
    expect(sendApplicationFrame).not.toHaveBeenCalled()
    for (const index of [1, 2]) {
      expect(state.state).toBe('suspended')
      expect(readConnectivityForTest(dir)?.state).toBe('suspended')
      expect(harness.pending().map((t) => t.ms)).toEqual([600_000])
      harness.runNext(600_000)
      sockets[index]!.emit('open')
      if (index === 1) sockets[index]!.emit('close', WORKSPACE_SUSPENDED_CLOSE.code)
    }
    expect(sink.snapshot().filter((r) => r.code === WORKSPACE_SUSPENDED_CLOSE.code)).toHaveLength(1)
    sockets[2]!.message(ok)
    expect(state.state).toBe('connected')
    expect(sendApplicationFrame).toHaveBeenCalledWith(sockets[2], report)
    expect(sendApplicationFrame).toHaveBeenCalledWith(sockets[2], event)
    state.acknowledgeQueueDrainReport('report-1')
    state.acknowledgeRuntimeEvent('during-suspension')
    expect(queueDrainOutbox.pending()).toEqual([])
    expect(runtimeEventOutbox.pending()).toEqual([])
    expect(onTerminal).not.toHaveBeenCalled()
  } finally {
    await state.close()
    removeSink()
  }
})

it.each([
  'close',
  'http',
] as const)('drops both outboxes on deletion via %s without stopping sessions or touching worktrees', async (signal) => {
  const harness = timerHarness()
  const socket = new FakeSocket()
  const dir = temp()
  const { state, onTerminal, queueDrainOutbox, runtimeEventOutbox } = remoteConnection(
    [socket],
    harness.timers,
    dir,
  )
  const worktree = temp()
  writeFileSync(join(worktree, 'running-agent.txt'), 'unsaved work')
  try {
    void state.start()
    state.send(retainedEvent('drop-event'))
    state.send(drainReport('drop-report'))
    const journal = runtimeEventOutbox.deliveryJournal(asSessionId('running-agent'))
    journal.store('active-row')
    journal.start('active-row')
    if (signal === 'close') socket.emit('close', WORKSPACE_DELETED_CLOSE.code)
    else httpAnswer(socket, 410, 'workspace_deleted')
    state.send(retainedEvent('later'))
    // The host can enqueue just before connection.send; the outbox itself is sealed.
    runtimeEventOutbox.enqueue(retainedEvent('late-host-event'))
    queueDrainOutbox.enqueue(drainReport('late-host-report'))
    expect(runtimeEventOutbox.pending()).toEqual([])
    expect(queueDrainOutbox.pending()).toEqual([])
    expect(journal.read('active-row')).toMatchObject({ typingStarted: true })
    expect(state.state).toBe('deleted')
    expect(readConnectivityForTest(dir)?.state).toBe('deleted')
    expect(readDaemonHealth(dir)?.state).toBe('deleted')
    expect(onTerminal).not.toHaveBeenCalled()
    expect(harness.pending()).toEqual([])
    expect(readdirSync(worktree)).toEqual(['running-agent.txt'])
    expect(readFileSync(join(worktree, 'running-agent.txt'), 'utf8')).toBe('unsaved work')
  } finally {
    await state.close()
  }
})

function drainReport(reportId: string) {
  return {
    type: 'runtimeQueueDrainAbandoned' as const,
    reportId,
    sessionId: asSessionId('running-agent'),
    turnIds: ['turn-1'],
    reason: 'never-live' as const,
  }
}

function httpAnswer(socket: FakeSocket, statusCode = 404, error = 'workspace_not_found') {
  const response = Object.assign(new EventEmitter(), { statusCode, setEncoding: vi.fn() })
  socket.emit('unexpected-response', {}, response)
  response.emit('data', JSON.stringify({ error }))
  response.emit('end')
}

it('keeps prior-version admission evidence when the first upgraded daemon starts after the purge', async () => {
  let now = 1_000
  const dir = temp()
  writeConnectivity(
    { state: 'disconnected', serverUrl: 'ws://server', lastHelloOkAt: new Date(0).toISOString() },
    dir,
  )
  const timers = timerHarness()
  const sockets = [new FakeSocket(), new FakeSocket()]
  const link = remoteConnection(sockets, timers.timers, dir, Math.random, {
    workspaceId: 'ws-a',
    now: () => now,
  })
  try {
    void link.state.start()
    link.state.send(retainedEvent('old-version-event'))
    httpAnswer(sockets[0]!)
    expect(link.runtimeEventOutbox.pending()).toHaveLength(1)
    now += 24 * 60 * 60_000
    timers.runNext(timers.pending()[0]!.ms)
    httpAnswer(sockets[1]!)
    expect(link.state.state).toBe('deleted')
    expect(link.runtimeEventOutbox.pending()).toEqual([])
    expect(link.onTerminal).not.toHaveBeenCalled()
  } finally {
    await link.state.close()
  }
})

it("a gone link's outboxes are dropped after 24 hours and other links keep theirs", async () => {
  let now = 1_000
  const harness = timerHarness()
  const sockets = Array.from({ length: 4 }, () => new FakeSocket())
  const dir = temp()
  const reportDir = temp()
  const a = remoteConnection(sockets, harness.timers, dir, Math.random, {
    workspaceId: 'ws-a',
    now: () => now,
    reportDir,
  })
  const otherTimers = timerHarness()
  const otherSocket = new FakeSocket()
  const b = remoteConnection([otherSocket], otherTimers.timers, temp(), Math.random, {
    workspaceId: 'ws-b',
  })
  const worktree = temp()
  writeFileSync(join(worktree, 'running-agent.txt'), 'keep my work')
  try {
    for (const [link, socket] of [
      [a, sockets[0]!],
      [b, otherSocket],
    ] as const) {
      void link.state.start()
      socket.emit('open')
      socket.message(ok)
      link.state.send(retainedEvent(link === a ? 'event-a' : 'event-b'))
      link.state.send(drainReport(link === a ? 'report-a' : 'report-b'))
    }
    const journal = a.runtimeEventOutbox.deliveryJournal(asSessionId('running-agent'))
    journal.store('active-row')
    journal.start('active-row')
    sockets[0]!.emit('close', 1006)
    for (const [index, hours] of [
      [1, 0],
      [2, 23],
      [3, 24],
    ] as const) {
      now = 1_000 + hours * 60 * 60_000
      harness.runNext(harness.pending()[0]!.ms)
      httpAnswer(sockets[index]!)
      if (hours < 24) {
        expect(a.state.state).toBe('backoff')
        expect(a.runtimeEventOutbox.pending()).toHaveLength(1)
        expect(a.queueDrainOutbox.pending()).toHaveLength(1)
      }
    }
    expect(a.state.state).toBe('deleted')
    expect(readConnectivityForTest(dir)?.state).toBe('deleted')
    expect(readDaemonHealth(dir)?.state).toBe('deleted')
    expect(a.runtimeEventOutbox.pending()).toEqual([])
    expect(a.queueDrainOutbox.pending()).toEqual([])
    expect(harness.pending()).toEqual([])
    expect(b.state.state).toBe('connected')
    expect(b.runtimeEventOutbox.pending().map((event) => event.deliveryId)).toEqual(['event-b'])
    expect(b.queueDrainOutbox.pending().map((report) => report.reportId)).toEqual(['report-b'])
    expect(a.onTerminal).not.toHaveBeenCalled()
    expect(b.onTerminal).not.toHaveBeenCalled()
    expect(journal.read('active-row')).toMatchObject({ typingStarted: true })
    expect(readdirSync(worktree)).toEqual(['running-agent.txt'])
    expect(readFileSync(join(worktree, 'running-agent.txt'), 'utf8')).toBe('keep my work')
    await a.state.close()
    // Restarting the process cannot revive a durably deleted link.
    const restarted = remoteConnection([], timerHarness().timers, dir, Math.random, {
      workspaceId: 'ws-a',
      reportDir,
    })
    await restarted.state.start()
    expect(restarted.state.state).toBe('deleted')
    await restarted.state.close()
  } finally {
    await a.state.close()
    await b.state.close()
  }
})

it('jitters each 1012 redial over two seconds without changing ordinary backoff', async () => {
  const harness = timerHarness()
  const sockets = Array.from({ length: 4 }, () => new FakeSocket())
  const random = vi
    .fn(() => 0.9999)
    .mockReturnValueOnce(0)
    .mockReturnValueOnce(0.75)
  const { state } = remoteConnection(sockets, harness.timers, temp(), random)
  try {
    void state.start()
    for (const [index, delay] of [0, 1500, 1999].entries()) {
      sockets[index]?.emit('close', SERVICE_RESTART_CLOSE.code)
      expect(harness.pending().map((timer) => timer.ms)).toEqual([delay])
      expect(state.state).toBe('backoff')
      harness.runNext(delay)
      expect(state.state).toBe('connecting')
    }
    expect(random).toHaveBeenCalledTimes(3)
    sockets[3]?.emit('close', 1006)
    expect(harness.pending().map((timer) => timer.ms)).toEqual([500])
  } finally {
    await state.close()
  }
})

it('warns on 4430 and backs off from 500 ms to a 60 second cap', async () => {
  const harness = timerHarness()
  const delays = [500, 1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]
  const sockets = Array.from({ length: delays.length + 1 }, () => new FakeSocket())
  const { state } = remoteConnection(sockets, harness.timers)
  const sink = createRingBufferSink()
  const removeSink = addSink(sink)
  try {
    void state.start()
    for (const [i, delay] of delays.entries()) {
      sockets[i]!.emit('close', WORKSPACE_MACHINE_LIMIT_CLOSE.code)
      expect(harness.pending().map((timer) => timer.ms)).toEqual([delay])
      harness.runNext(delay)
      expect(state.state).toBe('connecting')
    }
    expect(
      sink.snapshot().filter((record) => record.code === WORKSPACE_MACHINE_LIMIT_CLOSE.code),
    ).toEqual(
      delays.map((delay) =>
        expect.objectContaining({
          level: 'warn',
          msg: 'the server refused this machine: the workspace has too many machines connected',
          retryBackoffMs: delay,
        }),
      ),
    )
    // An ordinary socket loss retains the existing five-second cap.
    sockets.at(-1)!.emit('close', 1006)
    expect(harness.pending().map((timer) => timer.ms)).toEqual([5000])
  } finally {
    await state.close()
    removeSink()
  }
})

it('backs off a link closed for its budget (4431) from 5 s to a minute, and starts over after a steady link (POD-8714)', async () => {
  const harness = timerHarness()
  let now = 1_000_000
  const delays = [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]
  const sockets = Array.from({ length: delays.length + 2 }, () => new FakeSocket())
  const { state } = remoteConnection(sockets, harness.timers, temp(), Math.random, {
    now: () => now,
  })
  const sink = createRingBufferSink()
  const removeSink = addSink(sink)
  /** Run the reconnect timer: the last one armed with that wait. */
  const redial = (ms: number) => {
    const timer = harness
      .pending()
      .filter((pending) => pending.ms === ms)
      .at(-1)
    if (!timer) throw new Error(`no pending ${ms}ms timer`)
    timer.cleared = true
    timer.fn()
  }
  const closesFor = () =>
    sink
      .snapshot()
      .filter((record) => record.code === WORKSPACE_RATE_LIMITED_CLOSE.code)
      .map((record) => record.retryBackoffMs)
  try {
    void state.start()
    // An honest link the server keeps closing after 30 s over its budget: each wait is longer.
    for (const [i, delay] of delays.entries()) {
      sockets[i]!.emit('open')
      sockets[i]!.message(ok)
      expect(state.state).toBe('connected')
      now += 30_000
      sockets[i]!.emit('close', WORKSPACE_RATE_LIMITED_CLOSE.code)
      expect(closesFor().at(-1)).toBe(delay)
      redial(delay)
    }
    expect(closesFor()).toEqual(delays)
    // A link that then stays up two minutes is steady: the next close waits 5 s again.
    const steady = sockets[delays.length]!
    steady.emit('open')
    steady.message(ok)
    now += 120_000
    steady.emit('close', WORKSPACE_RATE_LIMITED_CLOSE.code)
    expect(closesFor().at(-1)).toBe(5_000)
  } finally {
    await state.close()
    removeSink()
  }
})

function remoteHarness() {
  const socket = new FakeSocket()
  const sendApplicationFrame = vi.fn()
  const receiveApplicationFrame = vi.fn()
  const receiveBinaryInput = vi.fn()
  const state = createDaemonConnection({
    options: { serverUrl: 'ws://server', identityDir: temp() },
    build: buildReport(process.env, undefined),
    machineId: MACHINE_ID,
    identity: { token: 'token' },
    receiveApplicationFrame,
    receiveBinaryInput,
    sendApplicationFrame,
    queueDrainOutbox: createQueueDrainOutbox(testReportStore(temp())),
    runtimeEventOutbox: createRuntimeEventOutbox(testReportStore(temp())),
    onConnected: vi.fn(),
    onTerminal: vi.fn(),
    openSocket: () => socket,
  })
  return { socket, sendApplicationFrame, receiveApplicationFrame, receiveBinaryInput, state }
}

it('drops typed output while the daemon connection is disconnected', async () => {
  const h = remoteHarness()
  h.state.sendOutput({
    sessionId: asSessionId('session-a'),
    sourceFrames: 1,
    bytes: Uint8Array.from([0xff]),
  })
  expect(h.sendApplicationFrame).not.toHaveBeenCalled()
  await h.state.close()
})

it('converts remote typed output to one legacy payload without changing JSON sends', async () => {
  const h = remoteHarness()
  const started = h.state.start()
  h.socket.emit('open')
  h.socket.message(ok)
  await started

  const outputBytes = Uint8Array.from([0x00, 0xff, 0x80])
  h.state.sendOutput({
    sessionId: asSessionId('session-a'),
    sourceFrames: 3,
    bytes: outputBytes,
  })
  expect(h.sendApplicationFrame).toHaveBeenNthCalledWith(1, h.socket, {
    type: 'agentFrameBatch',
    sessionId: 'session-a',
    frames: ['AP+A', '', ''],
  })

  const diagnostic = {
    type: 'spawnError',
    sessionId: asSessionId('still-json'),
    message: 'The ordinary sender stays unchanged.',
  } as const
  h.state.send(diagnostic)
  expect(h.sendApplicationFrame).toHaveBeenNthCalledWith(2, h.socket, diagnostic)
  expect(h.sendApplicationFrame.mock.calls[1]![1]).toBe(diagnostic)

  expect(() =>
    h.state.sendOutput({
      sessionId: asSessionId('session-a'),
      sourceFrames: 0,
      bytes: new Uint8Array(),
    }),
  ).toThrow(/sourceFrames in/)
  expect(() =>
    h.state.sendOutput({
      sessionId: asSessionId('session-a'),
      sourceFrames: Number.MAX_SAFE_INTEGER,
      bytes: new Uint8Array(),
    }),
  ).toThrow(/sourceFrames in/)
  await h.state.close()
})

it('sends exact binary output only when the remote handshake accepts it', async () => {
  const h = remoteHarness()
  const started = h.state.start()
  h.socket.emit('open')
  h.socket.message({
    ...ok,
    caps: [CAP_TERMINAL_OUTPUT_BINARY_V1],
  })
  await started

  const bytes = Uint8Array.of(0x00, 0xff, 0xe2, 0x82, 0x1b)
  h.state.sendOutput({
    sessionId: asSessionId('session-binary'),
    sourceFrames: 4,
    bytes,
  })

  const frame = h.socket.sent[1]
  expect(frame).toBeInstanceOf(Uint8Array)
  const decoded = decodeBinaryEnvelope(frame as Uint8Array, DaemonPtyOutputMetadata)
  expect(decoded.metadata).toMatchObject({
    sessionId: 'session-binary',
    sourceFrames: 4,
  })
  expect(decoded.payload).toEqual(bytes)
  expect(h.sendApplicationFrame).not.toHaveBeenCalled()
  await h.state.close()
})

const pictureBatch = {
  type: 'ptyPicture' as const,
  sessionId: asSessionId('session-picture'),
  reason: 'reset' as const,
  cols: 120,
  rows: 40,
  bytes: Uint8Array.of(0x1b, 0x63),
}

it.each([
  { caps: [] },
  { caps: [CAP_TERMINAL_OUTPUT_BINARY_V1] },
])('never sends a picture item to a server without terminal.picture.v1 (%j) (N8)', async ({
  caps,
}) => {
  const h = remoteHarness()
  const started = h.state.start()
  h.socket.emit('open')
  h.socket.message({ ...ok, caps })
  await started
  try {
    expect(h.state.acceptsPictures()).toBe(false)
    const sent = h.socket.sent.length
    h.state.sendOutput(pictureBatch)
    expect(h.socket.sent).toHaveLength(sent)
    expect(h.sendApplicationFrame).not.toHaveBeenCalled()
  } finally {
    await h.state.close()
  }
})

it('sends a picture as one binary ptyPicture envelope once the server accepts terminal.picture.v1', async () => {
  const h = remoteHarness()
  const started = h.state.start()
  h.socket.emit('open')
  h.socket.message({ ...ok, caps: [CAP_TERMINAL_OUTPUT_BINARY_V1, CAP_TERMINAL_PICTURE_V1] })
  await started
  try {
    expect(h.state.acceptsPictures()).toBe(true)
    const sent = h.socket.sent.length
    h.state.sendOutput(pictureBatch)
    expect(h.socket.sent).toHaveLength(sent + 1)
    const frame = h.socket.sent.at(-1)
    if (typeof frame === 'string' || frame === undefined) throw new Error('expected a binary frame')
    const decoded = decodeBinaryEnvelope(Buffer.from(frame), DaemonPtyOutputMetadata)
    expect(decoded.metadata).toEqual({
      v: 1,
      type: 'ptyPicture',
      sessionId: 'session-picture',
      reason: 'reset',
      cols: 120,
      rows: 40,
    })
    expect([...decoded.payload]).toEqual([0x1b, 0x63])
    expect(h.sendApplicationFrame).not.toHaveBeenCalled()
  } finally {
    await h.state.close()
  }
})

it('receives exact binary PTY input only when the remote handshake accepts it', async () => {
  const h = remoteHarness()
  const started = h.state.start()
  h.socket.emit('open')
  h.socket.message({
    ...ok,
    caps: [CAP_TERMINAL_INPUT_BINARY_V1],
  })
  await started

  const bytes = Uint8Array.of(0x00, 0xff, 0xc3, 0x28, 0x1b)
  const frame = encodeBinaryEnvelope(
    {
      v: 1,
      type: 'ptyInput',
      sessionId: asSessionId('session-binary'),
      inputOrigin: 'human',
      input: { stream: 'fixture', seq: 1, clientId: 'fixture-connection' },
    },
    bytes,
  )
  h.socket.binary(frame)

  expect(h.receiveBinaryInput).toHaveBeenCalledTimes(1)
  expect(h.receiveBinaryInput.mock.calls[0]?.[0]).toMatchObject({
    sessionId: 'session-binary',
    inputOrigin: 'human',
    input: { stream: 'fixture', seq: 1, clientId: 'fixture-connection' },
  })
  expect(h.receiveBinaryInput.mock.calls[0]?.[1]).toEqual(bytes)
  await h.state.close()
})

it('closes only the connection for unnegotiated binary PTY input', async () => {
  const h = remoteHarness()
  const started = h.state.start()
  h.socket.emit('open')
  h.socket.message({ ...ok, caps: [] })
  await started
  const frame = encodeBinaryEnvelope(
    {
      v: 1,
      type: 'ptyInput',
      sessionId: asSessionId('session-binary'),
      inputOrigin: 'human',
      input: { stream: 'fixture', seq: 1, clientId: 'fixture-connection' },
    },
    Uint8Array.of(0x61),
  )
  h.socket.binary(frame)
  expect(h.socket.readyState).toBe(3)
  expect(h.receiveBinaryInput).not.toHaveBeenCalled()
})

it('closes only the connection for malformed negotiated binary PTY input', async () => {
  const h = remoteHarness()
  const started = h.state.start()
  h.socket.emit('open')
  h.socket.message({
    ...ok,
    caps: [CAP_TERMINAL_INPUT_BINARY_V1],
  })
  await started
  h.socket.binary(Uint8Array.of(0, 0, 0))
  expect(h.socket.readyState).toBe(3)
  expect(h.receiveBinaryInput).not.toHaveBeenCalled()
})

it('ignores every later frame while an invalid binary socket is closing', async () => {
  const h = remoteHarness()
  h.socket.closeImmediately = false
  const started = h.state.start()
  h.socket.emit('open')
  h.socket.message({
    ...ok,
    caps: [CAP_TERMINAL_INPUT_BINARY_V1],
  })
  await started

  h.socket.binary(Uint8Array.of(0, 0, 0))
  expect(h.socket.readyState).toBe(2)
  expect(h.socket.closeCalls).toBe(1)

  const valid = encodeBinaryEnvelope(
    {
      v: 1,
      type: 'ptyInput',
      sessionId: asSessionId('late'),
      inputOrigin: 'human',
      input: { stream: 'fixture', seq: 1, clientId: 'fixture-connection' },
    },
    Uint8Array.of(0x61),
  )
  h.socket.binary(valid)
  h.socket.emit(
    'message',
    Buffer.from(JSON.stringify({ type: 'redraw', sessionId: asSessionId('late') })) as RawData,
    false,
  )
  h.state.send({ type: 'spawnError', sessionId: asSessionId('late'), message: 'late' })

  expect(h.socket.closeCalls).toBe(1)
  expect(h.receiveBinaryInput).not.toHaveBeenCalled()
  expect(h.receiveApplicationFrame).not.toHaveBeenCalled()
  expect(h.sendApplicationFrame).not.toHaveBeenCalled()
  h.socket.finishClose()
})
it('clears accepted binary selection before a reconnect handshake', async () => {
  const sockets = [new FakeSocket(), new FakeSocket()]
  let socketIndex = 0
  let retry: (() => void) | undefined
  const sendApplicationFrame = vi.fn()
  const socketUrls: string[] = []
  const state = createDaemonConnection({
    options: {
      serverUrl: 'ws://server',
      workspaceId: 'ws_remote',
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
    machineId: MACHINE_ID,
    identity: { token: 'token' },
    receiveApplicationFrame: vi.fn(),
    sendApplicationFrame,
    queueDrainOutbox: createQueueDrainOutbox(testReportStore(temp())),
    runtimeEventOutbox: createRuntimeEventOutbox(testReportStore(temp())),
    onConnected: vi.fn(),
    onTerminal: vi.fn(),
    openSocket: (url) => {
      socketUrls.push(url)
      return sockets[socketIndex++] as FakeSocket
    },
  })

  const started = state.start()
  sockets[0]!.emit('open')
  sockets[0]!.message({ ...ok, caps: [CAP_TERMINAL_OUTPUT_BINARY_V1] })
  await started
  expect(socketUrls[0]).toBe('ws://server/daemon?workspace=ws_remote')
  state.sendOutput({
    sessionId: asSessionId('before-reconnect'),
    sourceFrames: 1,
    bytes: Uint8Array.of(0xff),
  })
  expect(sockets[0]!.sent[1]).toBeInstanceOf(Uint8Array)

  sockets[0]!.emit('close')
  retry?.()
  expect(socketUrls[1]).toBe('ws://server/daemon?workspace=ws_remote')
  sockets[1]!.emit('open')
  sockets[1]!.message(ok)
  state.sendOutput({
    sessionId: asSessionId('after-reconnect'),
    sourceFrames: 2,
    bytes: Uint8Array.of(0x00, 0xff),
  })
  expect(sendApplicationFrame).toHaveBeenCalledWith(sockets[1], {
    type: 'agentFrameBatch',
    sessionId: 'after-reconnect',
    frames: ['AP8=', ''],
  })
  expect(sockets[1]!.sent).toHaveLength(1)
  await state.close()
})

it.each([
  { caps: [CAP_TERMINAL_OUTPUT_BINARY_V1, CAP_TERMINAL_PICTURE_V1], delivered: true },
  { caps: [CAP_TERMINAL_OUTPUT_BINARY_V1], delivered: false },
])('hands a picture to the server only when it accepted pictures (%j)', async ({
  caps,
  delivered,
}) => {
  const deliverOutput = vi.fn()
  const options = localOptions(() => {}, { machineToken: 'local-secret' })
  options.testServer = {
    attach: async () => ({
      established: true,
      reply: { ...ok, caps },
      machineId: MACHINE_ID,
      deliver: vi.fn(),
      deliverOutput,
      close: vi.fn(),
    }),
  }
  const state = connection(options)
  await state.start()
  expect(state.acceptsPictures()).toBe(delivered)
  state.sendOutput(pictureBatch)
  expect(deliverOutput.mock.calls.map(([batch]) => batch)).toEqual(delivered ? [pictureBatch] : [])
  await state.close()
})

it('closes an open-stalled socket and enters reconnect backoff', async () => {
  const socket = new FakeSocket()
  const harness = timerHarness()
  const identityDir = temp()
  writeConnectivity(
    { state: 'disconnected', serverUrl: 'ws://server', retryBackoffMs: 5_000 },
    identityDir,
  )
  const { state } = remoteConnection([socket], harness.timers, identityDir)

  void state.start()

  expect(state.state).toBe('connecting')
  expect(readDaemonHealth(identityDir)).toMatchObject({
    state: 'connecting',
    processId: process.pid,
  })
  expect(readConnectivityForTest(identityDir)).toMatchObject({ state: 'connecting' })
  expect(readConnectivityForTest(identityDir)?.retryBackoffMs).toBeUndefined()

  harness.runNext(10_000)

  expect(socket.terminateCalls).toBe(1)
  expect(socket.closeCalls).toBe(0)
  expect(state.state).toBe('backoff')
  expect(readDaemonHealth(identityDir)?.state).toBe('disconnected')
  expect(readConnectivityForTest(identityDir)).toMatchObject({
    state: 'disconnected',
    retryBackoffMs: 500,
    lastError: 'WebSocket open timed out after 10000ms',
  })
  await state.close()
})

it('forcefully terminates an acknowledgement stall when graceful close emits nothing', async () => {
  const socket = new FakeSocket(false)
  const harness = timerHarness()
  const identityDir = temp()
  const { state } = remoteConnection([socket], harness.timers, identityDir)

  void state.start()
  socket.emit('open')

  expect(socket.sent).toHaveLength(1)
  expect(state.state).toBe('awaiting-ack')
  expect(readDaemonHealth(identityDir)?.state).toBe('awaiting-ack')
  expect(readConnectivityForTest(identityDir)).toMatchObject({ state: 'awaiting-ack' })
  expect(readConnectivityForTest(identityDir)?.retryBackoffMs).toBeUndefined()

  socket.close()
  expect(socket.closeCalls).toBe(1)
  expect(state.state).toBe('awaiting-ack')

  harness.runNext(10_000)

  expect(socket.terminateCalls).toBe(1)
  expect(state.state).toBe('backoff')
  expect(readConnectivityForTest(identityDir)?.lastError).toBe(
    'peerHello acknowledgement timed out after 10000ms',
  )
  await state.close()
})

it('ignores late events from a superseded socket generation', async () => {
  const sockets = [new FakeSocket(), new FakeSocket()]
  const harness = timerHarness()
  const { state, onTerminal } = remoteConnection(sockets, harness.timers)

  const started = state.start()
  harness.runNext(10_000)
  harness.runNext(500)

  sockets[0]?.emit('open')
  sockets[0]?.message({
    type: 'peerHelloRejected',
    reason: 'auth-failed',
    message: 'late denial',
  })
  sockets[0]?.emit('error', new Error('late error'))
  sockets[0]?.emit('close')

  expect(state.state).toBe('connecting')
  expect(sockets[0]?.sent).toHaveLength(0)
  expect(harness.next(500)).toBeUndefined()
  expect(onTerminal).not.toHaveBeenCalled()

  sockets[1]?.emit('open')
  sockets[1]?.message(ok)
  await started

  sockets[0]?.message({
    type: 'peerHelloRejected',
    reason: 'auth-failed',
    message: 'later denial',
  })
  sockets[0]?.emit('error', new Error('later error'))
  sockets[0]?.emit('close')

  expect(state.state).toBe('connected')
  expect(onTerminal).not.toHaveBeenCalled()
  await state.close()
})

it('clears handshake deadlines after progress and shutdown', async () => {
  const connectedSocket = new FakeSocket()
  const connectedHarness = timerHarness()
  const { state: connected } = remoteConnection([connectedSocket], connectedHarness.timers)

  const started = connected.start()
  const openDeadline = connectedHarness.next(10_000)
  connectedSocket.emit('open')
  expect(openDeadline?.cleared).toBe(true)

  const acknowledgementDeadline = connectedHarness.next(10_000)
  connectedSocket.message(ok)
  await started
  expect(acknowledgementDeadline?.cleared).toBe(true)
  expect(connectedHarness.next(10_000)).toBeUndefined()
  await connected.close()

  const openingSocket = new FakeSocket()
  const openingHarness = timerHarness()
  const { state: opening } = remoteConnection([openingSocket], openingHarness.timers)
  void opening.start()
  const shutdownDeadline = openingHarness.next(10_000)

  await opening.close()

  expect(shutdownDeadline?.cleared).toBe(true)
  expect(openingHarness.next(10_000)).toBeUndefined()
})

it('normally reconnects and resets truthful connectivity state', async () => {
  const sockets = [new FakeSocket(), new FakeSocket()]
  const harness = timerHarness()
  const identityDir = temp()
  const { state, onConnected } = remoteConnection(sockets, harness.timers, identityDir)

  const started = state.start()
  sockets[0]?.emit('open')
  sockets[0]?.message(ok)
  await started
  sockets[0]?.emit('close')

  expect(state.state).toBe('backoff')
  expect(readDaemonHealth(identityDir)?.state).toBe('disconnected')
  expect(readConnectivityForTest(identityDir)).toMatchObject({
    state: 'disconnected',
    retryBackoffMs: 500,
  })

  harness.runNext(500)

  expect(state.state).toBe('connecting')
  expect(readDaemonHealth(identityDir)).toMatchObject({
    state: 'connecting',
    processId: process.pid,
  })
  expect(readConnectivityForTest(identityDir)).toMatchObject({ state: 'connecting' })
  expect(readConnectivityForTest(identityDir)?.retryBackoffMs).toBeUndefined()

  sockets[1]?.emit('open')
  expect(readDaemonHealth(identityDir)?.state).toBe('awaiting-ack')
  expect(readConnectivityForTest(identityDir)).toMatchObject({ state: 'awaiting-ack' })
  sockets[1]?.message(ok)

  expect(state.state).toBe('connected')
  expect(onConnected).toHaveBeenCalledTimes(2)
  expect(harness.next(10_000)).toBeUndefined()
  await state.close()
})

it('reports each established link lost once, before the reconnect, and never a failed dial (D22)', async () => {
  const sockets = [new FakeSocket(), new FakeSocket(), new FakeSocket()]
  const harness = timerHarness()
  const { state, onConnected, onLinkLost } = remoteConnection(sockets, harness.timers)

  const started = state.start()
  sockets[0]?.emit('open')
  sockets[0]?.message(ok)
  await started
  expect(onLinkLost).not.toHaveBeenCalled()

  // The server goes away: the loss is reported at once, while still in backoff.
  sockets[0]?.emit('close')
  expect(state.state).toBe('backoff')
  expect(onLinkLost).toHaveBeenCalledTimes(1)

  // A dial that never reaches `connected` was never a link.
  harness.runNext(500)
  sockets[1]?.emit('open')
  sockets[1]?.emit('close')
  expect(onLinkLost).toHaveBeenCalledTimes(1)

  harness.runNext(1_000)
  sockets[2]?.emit('open')
  sockets[2]?.message(ok)
  expect(state.state).toBe('connected')
  expect(onConnected).toHaveBeenCalledTimes(2)
  expect(onLinkLost).toHaveBeenCalledTimes(1)

  // A deliberate close ends the link too, and only once.
  await state.close()
  expect(onLinkLost).toHaveBeenCalledTimes(2)
})

const retainedEvent = (deliveryId: string): DurableRuntimeEvent => ({
  type: 'runtimeEvent',
  deliveryId,
  sessionId: asSessionId('session-events'),
  event: {
    at: '2026-12-05T12:00:00.000Z',
    provenance: 'bootstrap',
    observerGeneration: 1,
    turnEpoch: 1,
    cursor: { segmentId: 'segment', components: { seq: 1 } },
    t: 'state',
    change: { kind: 'activity' },
  },
})

it('asks for the text in progress on every new link, right after the outbox replay (POD-9051)', async () => {
  const sockets = [new FakeSocket(), new FakeSocket()]
  const harness = timerHarness()
  const { state, onRuntimeEventsReplayed, sendApplicationFrame } = remoteConnection(
    sockets,
    harness.timers,
  )

  const started = state.start()
  sockets[0]?.emit('open')
  sockets[0]?.message(ok)
  await started
  expect(onRuntimeEventsReplayed).toHaveBeenCalledTimes(1)

  // Sent on the first link and never acknowledged: the next link replays it.
  state.send(retainedEvent('in-flight'))
  sockets[0]?.emit('close')
  // Written while no link is up: retained, replayed too.
  state.send(retainedEvent('while-down'))

  harness.runNext(500)
  sockets[1]?.emit('open')
  sockets[1]?.message(ok)
  expect(state.state).toBe('connected')
  expect(onRuntimeEventsReplayed).toHaveBeenCalledTimes(2)

  // The snapshots travel behind every replayed event, so a turn's start the
  // outage held back reaches the server before the text written in it.
  const resendOrder = onRuntimeEventsReplayed.mock.invocationCallOrder[1]!
  const replayOrders = sendApplicationFrame.mock.calls.flatMap((call, index) => {
    const [socket, message] = call as unknown as [
      unknown,
      { type?: string; deliveryId?: string } | undefined,
    ]
    return socket === sockets[1] && message?.type === 'runtimeEvent'
      ? [
          {
            deliveryId: message.deliveryId,
            order: sendApplicationFrame.mock.invocationCallOrder[index]!,
          },
        ]
      : []
  })
  expect(replayOrders.map((replay) => replay.deliveryId).sort()).toEqual([
    'in-flight',
    'while-down',
  ])
  for (const replay of replayOrders) expect(replay.order).toBeLessThan(resendOrder)
  await state.close()
})

it('keeps the daemon boot identity when the live source changes before reconnect', async () => {
  const sockets = [new FakeSocket(), new FakeSocket()]
  let socketIndex = 0
  let retry: (() => void) | undefined
  let head = 'AAAAAAAA1234567\n'
  const sourceVersion = () => developmentSourceVersion('/source', () => head)
  const build = buildReport({}, undefined, sourceVersion())

  const state = createDaemonConnection({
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
    build,
    machineId: MACHINE_ID,
    identity: { token: 'token' },
    receiveApplicationFrame: vi.fn(),
    sendApplicationFrame: vi.fn(() => true),
    queueDrainOutbox: createQueueDrainOutbox(testReportStore(temp())),
    runtimeEventOutbox: createRuntimeEventOutbox(testReportStore(temp())),
    onConnected: vi.fn(),
    onTerminal: vi.fn(),
    openSocket: () => sockets[socketIndex++] as FakeSocket,
  })

  try {
    const started = state.start()
    sockets[0]?.emit('open')
    sockets[0]?.message(ok)
    await started

    head = 'BBBBBBB1234567\n'
    expect(sourceVersion()).toBe('dev+bbbbbbb')
    sockets[0]?.emit('close')
    retry?.()
    sockets[1]?.emit('open')

    const firstHello = JSON.parse(String(sockets[0]?.sent[0] ?? '{}')) as PeerHello
    const secondHello = JSON.parse(String(sockets[1]?.sent[0] ?? '{}')) as PeerHello
    expect(firstHello.build?.appVersion).toBe('dev+aaaaaaa')
    expect(secondHello.build?.appVersion).toBe('dev+aaaaaaa')
  } finally {
    await state.close()
  }
})

it('repeats an abandonment report until the server acknowledges its durable correction', async () => {
  const socket = new FakeSocket()
  const outbox = createQueueDrainOutbox(testReportStore(temp()))
  const sent: DaemonMessage[] = []
  const retries: Array<() => void> = []
  const clearTimeout = vi.fn()
  const state = createDaemonConnection({
    options: {
      serverUrl: 'ws://server',
      identityDir: temp(),
      reconnectTimers: {
        setTimeout: (fn) => {
          retries.push(fn)
          return fn
        },
        clearTimeout,
      },
    },
    build: buildReport(process.env, undefined),
    machineId: MACHINE_ID,
    identity: { token: 'token' },
    receiveApplicationFrame: vi.fn(),
    sendApplicationFrame: (_socket, message) => {
      sent.push(message)
      return true
    },
    queueDrainOutbox: outbox,
    runtimeEventOutbox: createRuntimeEventOutbox(testReportStore(temp())),
    onConnected: vi.fn(),
    onTerminal: vi.fn(),
    openSocket: () => socket,
  })

  const started = state.start()
  socket.emit('open')
  socket.message(ok)
  await started

  state.send({
    type: 'runtimeQueueDrainAbandoned',
    reportId: 'report-1',
    sessionId: asSessionId('session-1'),
    turnIds: ['message-1'],
    reason: 'never-live',
  })
  expect(sent).toHaveLength(1)
  expect(outbox.pending()).toHaveLength(1)

  retries.at(-1)?.()
  expect(sent).toHaveLength(2)
  expect(sent[1]).toEqual(sent[0])

  state.acknowledgeQueueDrainReport('report-1')
  expect(outbox.pending()).toEqual([])
  expect(clearTimeout).toHaveBeenCalled()
  await state.close()
})

it('resends a runtime event after a daemon restart between its enqueue and its confirmation', async () => {
  // POD-7687: the waiting report is a row of the daemon database, so a restart (a new connection
  // on the same database) replays it on the next link, and its confirmation then retires it.
  const dir = temp()
  const event: Extract<DaemonMessage, { type: 'runtimeEvent' }> = {
    type: 'runtimeEvent',
    deliveryId: 'before-restart',
    sessionId: asSessionId('session-1'),
    event: {
      at: '2026-12-01T12:00:00.000Z',
      provenance: 'bootstrap',
      observerGeneration: 1,
      turnEpoch: 1,
      cursor: { segmentId: 'segment', components: { seq: 1 } },
      t: 'state',
      change: { kind: 'activity' },
    },
  }
  const run = async (
    onLink: (
      state: ReturnType<typeof createDaemonConnection>,
      sent: DaemonMessage[],
      outbox: ReturnType<typeof createRuntimeEventOutbox>,
    ) => void,
  ) => {
    const socket = new FakeSocket()
    const sent: DaemonMessage[] = []
    const store = testReportStore(dir)
    const outbox = createRuntimeEventOutbox(store)
    const state = createDaemonConnection({
      options: {
        serverUrl: 'ws://server',
        identityDir: temp(),
        reconnectTimers: { setTimeout: (fn) => fn, clearTimeout: vi.fn() },
      },
      build: buildReport(process.env, undefined),
      machineId: MACHINE_ID,
      identity: { token: 'token' },
      receiveApplicationFrame: vi.fn(),
      sendApplicationFrame: (_socket, message) => {
        sent.push(message)
        return true
      },
      queueDrainOutbox: createQueueDrainOutbox(store),
      runtimeEventOutbox: outbox,
      onConnected: vi.fn(),
      onTerminal: vi.fn(),
      openSocket: () => socket,
    })
    const started = state.start()
    socket.emit('open')
    socket.message(ok)
    await started
    onLink(state, sent, outbox)
    await state.close()
  }
  const runtimeIds = (sent: DaemonMessage[]) =>
    sent.flatMap((message) => (message.type === 'runtimeEvent' ? [message.deliveryId] : []))

  // The first daemon sends the event; the link ends before the server confirms it.
  await run((state, sent, outbox) => {
    state.send(event)
    expect(runtimeIds(sent)).toEqual(['before-restart'])
    expect(outbox.pendingCount).toBe(1)
  })
  // The restarted daemon sends it again on its first link, and the confirmation retires it.
  await run((state, sent, outbox) => {
    expect(runtimeIds(sent)).toEqual(['before-restart'])
    expect(sent.find((message) => message.type === 'runtimeEvent')).toEqual(event)
    state.acknowledgeRuntimeEvent('before-restart')
    expect(outbox.pendingCount).toBe(0)
  })
  // A third start has nothing left to send.
  await run((_state, sent, outbox) => {
    expect(runtimeIds(sent)).toEqual([])
    expect(outbox.pending()).toEqual([])
  })
})

describe('authenticated legacy owner handoff', () => {
  it('passes the parsed server map to host recovery', async () => {
    const owners = { 'legacy-session': 'mem_owner' }
    const onConnected = vi.fn()
    const options = localOptions(() => {}, { machineToken: 'local-secret' })
    options.testServer = {
      attach: async () => ({
        established: true,
        reply: { ...ok, legacyBindingOwners: owners },
        machineId: MACHINE_ID,
        deliver: vi.fn(),
        deliverOutput: vi.fn(),
        close: vi.fn(),
      }),
    }
    const conn = createDaemonConnection({
      options,
      build: buildReport(process.env, undefined),
      machineId: MACHINE_ID,
      identity: {},
      receiveApplicationFrame: vi.fn(),
      sendApplicationFrame: vi.fn(() => true),
      queueDrainOutbox: createQueueDrainOutbox(testReportStore(temp())),
      runtimeEventOutbox: createRuntimeEventOutbox(testReportStore(temp())),
      onConnected,
      onTerminal: vi.fn(),
    })
    try {
      await conn.start()
      expect(onConnected).toHaveBeenCalledWith(owners, undefined)
    } finally {
      await conn.close()
    }
  })
})

it('retries the entire inventory handshake after a lookup failure and delivers the per-id reply', async () => {
  const harness = timerHarness()
  const facts = {
    good: { owner: 'mem_owner', machineId: MACHINE_ID, closed: false },
    orphan: { owner: null, machineId: null, closed: false },
  }
  const hellos: PeerHello[] = []
  const inventory = vi.fn(async () => ['good', 'orphan'])
  const onConnected = vi.fn()
  const options = localOptions(() => {}, {
    machineToken: 'local-secret',
    reconnectTimers: harness.timers,
  })
  options.testServer = {
    attach: async ({ hello }) => {
      hellos.push(hello)
      if (hellos.length === 1) throw new Error('owner lookup unavailable')
      return {
        established: true,
        reply: { ...ok, bindingConfirmations: facts },
        machineId: MACHINE_ID,
        deliver: vi.fn(),
        deliverOutput: vi.fn(),
        close: vi.fn(),
      }
    },
  }
  const conn = createDaemonConnection({
    options,
    build: buildReport(process.env, undefined),
    machineId: MACHINE_ID,
    identity: {},
    bindingSessionIds: inventory,
    receiveApplicationFrame: vi.fn(),
    sendApplicationFrame: vi.fn(() => true),
    queueDrainOutbox: createQueueDrainOutbox(testReportStore(temp())),
    runtimeEventOutbox: createRuntimeEventOutbox(testReportStore(temp())),
    onConnected,
    onTerminal: vi.fn(),
  })
  const started = conn.start()
  await vi.waitFor(() => expect(conn.state).toBe('backoff'))
  harness.runNext(500)
  await started
  expect(inventory).toHaveBeenCalledTimes(2)
  expect(hellos.map((hello) => hello.bindingSessionIds)).toEqual([
    ['good', 'orphan'],
    ['good', 'orphan'],
  ])
  expect(onConnected).toHaveBeenCalledWith(undefined, facts)
  await conn.close()
})

it('retries the whole handshake when host recovery fails', async () => {
  const state = connection(localOptions(() => {}, { machineToken: 'local-secret' }))
  try {
    await state.start()
    expect(state.state).toBe('connected')
    state.retryHandshake()
    expect(state.state).toBe('backoff')
    state.retryHandshake()
    expect(state.state).toBe('backoff')
  } finally {
    await state.close()
  }
})

/**
 * POD-4261. The daemon logged "[object ErrorEvent]" for all 26 link losses
 * during the contract-mode outage, which is why it could not be diagnosed from
 * the logs. These pin the shapes a WebSocket actually hands us.
 */
describe('describeSocketError', () => {
  it('never returns the useless stringification of an ErrorEvent', () => {
    // The real shape from `ws`: not an Error, no useful toString.
    const errorEvent = { type: 'error', message: 'connect ECONNREFUSED 127.0.0.1:18787' }
    const described = describeSocketError(errorEvent)
    expect(described).not.toContain('[object')
    expect(described).toContain('ECONNREFUSED')
  })

  it('surfaces the nested cause and its errno code', () => {
    const nested = Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' })
    expect(describeSocketError({ type: 'error', error: nested })).toContain('ETIMEDOUT')
  })

  it('names the shape when an object explains nothing about itself', () => {
    // Must still not degrade to "[object Object]" — the whole defect.
    const described = describeSocketError({})
    expect(described).toContain('unreadable socket error')
  })

  it('keeps an ordinary Error message and code', () => {
    const err = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    expect(describeSocketError(err)).toBe('socket hang up (ECONNRESET)')
  })
})

it('forwards superseded observations live and replays only retained events after reconnect', async () => {
  const harness = timerHarness()
  const delivered: DaemonMessage[] = []
  const outbox = createRuntimeEventOutbox(testReportStore(temp()))
  const options = localOptions(() => {}, {
    machineToken: 'local-secret',
    reconnectTimers: harness.timers,
    testServer: {
      attach: async () => ({
        established: true,
        reply: ok,
        machineId: MACHINE_ID,
        deliver: (frame) => {
          delivered.push(frame)
        },
        deliverOutput: vi.fn(),
        close: vi.fn(),
      }),
    },
  })
  const conn = createDaemonConnection({
    options,
    build: buildReport(process.env, undefined),
    machineId: MACHINE_ID,
    identity: {},
    receiveApplicationFrame: vi.fn(),
    sendApplicationFrame: vi.fn(() => true),
    queueDrainOutbox: createQueueDrainOutbox(testReportStore(temp())),
    runtimeEventOutbox: outbox,
    onConnected: vi.fn(),
    onTerminal: vi.fn(),
  })
  const envelope = {
    at: '2026-09-18T12:00:00.000Z',
    provenance: 'live' as const,
    observerGeneration: 1,
    turnEpoch: 1,
    cursor: { segmentId: 'segment', components: { seq: 1 } },
  }
  const live: Extract<DaemonMessage, { type: 'runtimeEvent' }>[] = [
    {
      type: 'runtimeEvent',
      sessionId: asSessionId('s'),
      event: { ...envelope, t: 'state', change: { kind: 'activity' } },
    },
    {
      type: 'runtimeEvent',
      sessionId: asSessionId('s'),
      event: { ...envelope, t: 'state', change: { kind: 'activity' }, turnEpoch: 2 },
    },
  ]
  const bootstrap = {
    ...live[0]!,
    deliveryId: 'bootstrap',
    event: { ...live[0]!.event, provenance: 'bootstrap' as const },
  }
  const receipt = {
    type: 'runtimeEvent' as const,
    deliveryId: 'receipt',
    sessionId: asSessionId('s'),
    event: { ...envelope, t: 'delivery' as const, rowId: 'row', outcome: 'delivered' as const },
  }
  const legacy = { ...live[0]!, deliveryId: 'retained-before-upgrade' }
  try {
    // Loss while offline is intentional; durable/bootstrap frames still fsync.
    for (const frame of live) conn.send(frame)
    expect(outbox.pending()).toEqual([])
    expect(() => conn.send({ ...receipt, deliveryId: undefined })).toThrow('requires deliveryId')
    expect(() => conn.send({ ...bootstrap, deliveryId: undefined })).toThrow('requires deliveryId')
    conn.send(bootstrap)
    conn.send(receipt)
    conn.send(legacy)
    await conn.start()
    expect(delivered).toEqual([bootstrap, receipt, legacy])
    delivered.length = 0
    for (const frame of live) conn.send(frame)
    expect(delivered).toEqual(live)
    expect(outbox.pending()).toEqual([bootstrap, receipt, legacy])
    delivered.length = 0
    conn.retryHandshake()
    for (const frame of live) conn.send(frame)
    // The closed socket stopped the durable retry; the reconnect redials after its backoff.
    while (harness.next(500)) harness.runNext(500)
    await vi.waitFor(() => expect(conn.state).toBe('connected'))
    expect(delivered).toEqual([bootstrap, receipt, legacy])
    for (const frame of [bootstrap, receipt, legacy]) conn.acknowledgeRuntimeEvent(frame.deliveryId)
    expect(outbox.pending()).toEqual([])
    delivered.length = 0
    for (const frame of live) conn.send(frame)
    expect(delivered).toEqual(live)
    expect(outbox.pending()).toEqual([])
    expect(harness.next(500)).toBeUndefined()
  } finally {
    await conn.close()
    outbox.close()
  }
})

it('resends only overdue runtime events on a live link, backing off while acks lag', async () => {
  // The retry storm: every tick resent the WHOLE pending set, so a server whose
  // acks lagged by L received each event L/500ms times, fell further behind,
  // and the link dropped. A tick resends only events a full interval old.
  const harness = timerHarness()
  const delivered: DaemonMessage[] = []
  const outbox = createRuntimeEventOutbox(testReportStore(temp()))
  const options = localOptions(() => {}, {
    machineToken: 'local-secret',
    reconnectTimers: harness.timers,
    testServer: {
      attach: async () => ({
        established: true,
        reply: ok,
        machineId: MACHINE_ID,
        deliver: (frame) => {
          delivered.push(frame)
        },
        deliverOutput: vi.fn(),
        close: vi.fn(),
      }),
    },
  })
  const conn = createDaemonConnection({
    options,
    build: buildReport(process.env, undefined),
    machineId: MACHINE_ID,
    identity: {},
    receiveApplicationFrame: vi.fn(),
    sendApplicationFrame: vi.fn(() => true),
    queueDrainOutbox: createQueueDrainOutbox(testReportStore(temp())),
    runtimeEventOutbox: outbox,
    onConnected: vi.fn(),
    onTerminal: vi.fn(),
  })
  const event = (deliveryId: string): Extract<DaemonMessage, { type: 'runtimeEvent' }> => ({
    type: 'runtimeEvent',
    deliveryId,
    sessionId: asSessionId('s'),
    event: {
      at: '2026-11-17T12:00:00.000Z',
      provenance: 'bootstrap',
      observerGeneration: 1,
      turnEpoch: 1,
      cursor: { segmentId: 'segment', components: { seq: 1 } },
      t: 'state',
      change: { kind: 'activity' },
    },
  })
  const ids = () => delivered.map((frame) => (frame as { deliveryId?: string }).deliveryId)
  try {
    await conn.start()
    conn.send(event('a'))
    expect(ids()).toEqual(['a'])
    delivered.length = 0

    // First tick: 'a' has been on the wire less than one interval. Not resent.
    harness.runNext(500)
    conn.send(event('b'))
    expect(ids()).toEqual(['b'])
    delivered.length = 0

    // Second tick: 'a' went a full interval unacknowledged and is resent once;
    // 'b' is still fresh and is not.
    harness.runNext(500)
    expect(ids()).toEqual(['a'])
    delivered.length = 0

    // Resending backs the interval off instead of firing every 500ms.
    expect(harness.next(500)).toBeUndefined()
    harness.runNext(1_000)
    expect(ids()).toEqual(['b'])
    delivered.length = 0
    harness.runNext(2_000)
    expect(ids()).toEqual(['a'])
    delivered.length = 0

    // ACKs must not enumerate the backlog just to decide whether to retry.
    const pending = vi.spyOn(outbox, 'pending')
    conn.acknowledgeRuntimeEvent('unknown')
    expect(harness.next(4_000)).toBeDefined()
    conn.acknowledgeRuntimeEvent('a')
    expect(harness.next(4_000)).toBeDefined()
    conn.acknowledgeRuntimeEvent('a')
    expect(harness.next(4_000)).toBeDefined()
    // Draining the pending set stops the retry and resets the interval.
    conn.acknowledgeRuntimeEvent('b')
    expect(harness.next(4_000)).toBeUndefined()
    expect(pending).not.toHaveBeenCalled()
    pending.mockRestore()
    conn.send(event('c'))
    expect(harness.next(500)).toBeDefined()
  } finally {
    await conn.close()
    outbox.close()
  }
})

describe('podium connect locator rescue (POD-4533)', () => {
  // Real keys (the shared locate vectors), so a candidate can actually prove itself.
  const INSTALLATION_ID = vectors.server.installationId
  const INSTALLATION_KEY = vectors.server.installationPublicKey
  const OTHER_ID = vectors.other.installationId
  const OTHER_KEY = vectors.other.installationPublicKey
  const serverKey = createPrivateKey({
    key: Buffer.from(vectors.server.privateKeyPkcs8, 'base64'),
    format: 'der',
    type: 'pkcs8',
  })
  /** What a server that knows the locate proof answers, signing over its own origin. */
  const proofResponse = (origin: string, body: unknown) => {
    const { nonce } = JSON.parse(String(body)) as { nonce: string }
    const message = Buffer.concat([
      Buffer.from('podium-locate-v1\n'),
      Buffer.from(nonce, 'base64url'),
      Buffer.from(origin),
    ])
    return Response.json({
      installationId: INSTALLATION_ID,
      publicUrl: origin,
      signature: sign(null, message, serverKey).toString('base64url'),
    })
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  const flush = async (): Promise<void> => {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  }

  const locatorRecordBody = (endpoints: Array<{ url: string; priority: number }>) =>
    JSON.stringify({
      generation: 2,
      issuedAt: '2026-09-22T00:00:00.000Z',
      expiresAt: null,
      endpoints,
    })

  const versionBody = (installationId: string, installationPublicKey?: string) =>
    JSON.stringify({
      wireVersion: DAEMON_WIRE_VERSION,
      appVersion: 'dev',
      instanceId: 'default',
      installationId,
      ...(installationPublicKey ? { installationPublicKey } : {}),
    })

  function rescueHarness(opts: {
    recordEndpoints: Array<{ url: string; priority: number }>
    versions: Record<string, { installationId: string; installationPublicKey?: string }>
    identity?: { installationId: string; installationPublicKey: string }
    /** Origins that answer the locate proof. Any other server is older: 404. */
    provers?: string[]
    /** The box has already seen its server prove itself once (spec §6). */
    proofVerified?: boolean
    /** A parent owns the machine's identity, so no link state is written to machine.json. */
    identityReadOnly?: boolean
  }) {
    const stateRoot = temp()
    vi.stubEnv('PODIUM_STATE_DIR', stateRoot)
    saveConfig({
      mode: 'daemon',
      serverUrl: 'wss://old.example',
      ...(opts.identity ?? {}),
      ...(opts.proofVerified ? { connect: { locateProofVerified: true } } : {}),
    })
    const fetchCalls: string[] = []
    let recordEndpoints = opts.recordEndpoints
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      fetchCalls.push(url)
      if (url.includes('/v1/installations/'))
        return new Response(locatorRecordBody(recordEndpoints))
      if (url.endsWith('/.well-known/podium/locate')) {
        const origin = url.replace(/\/\.well-known\/podium\/locate$/, '')
        if (opts.provers?.includes(origin)) return proofResponse(origin, init?.body)
        return new Response('down', { status: opts.versions[origin] ? 404 : 500 })
      }
      const origin = url.replace(/\/version$/, '')
      const identity = opts.versions[origin]
      if (!identity) return new Response('down', { status: 500 })
      return new Response(versionBody(identity.installationId, identity.installationPublicKey))
    }) as unknown as typeof fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation(fetchImpl)
    const harness = timerHarness()
    const sockets: FakeSocket[] = []
    const socketUrls: string[] = []
    const onConnected = vi.fn()
    const state = createDaemonConnection({
      options: {
        serverUrl: 'wss://old.example',
        identityDir: temp(),
        reconnectTimers: harness.timers,
        ...(opts.identityReadOnly ? { identityReadOnly: true } : {}),
      },
      build: buildReport(process.env, undefined),
      machineId: MACHINE_ID,
      identity: { token: 'token' },
      receiveApplicationFrame: vi.fn(),
      sendApplicationFrame: vi.fn(() => true),
      queueDrainOutbox: createQueueDrainOutbox(testReportStore(temp())),
      runtimeEventOutbox: createRuntimeEventOutbox(testReportStore(temp())),
      onConnected,
      onTerminal: vi.fn(),
      openSocket: (url: string) => {
        socketUrls.push(url)
        const socket = new FakeSocket()
        sockets.push(socket)
        return socket
      },
      locatorFetch: fetchImpl,
      // No jitter: every wait is exactly its schedule entry, so counts are exact.
      random: () => 0.5,
    })
    const locatorReads = () => fetchCalls.filter((url) => url.includes('/v1/installations/'))
    const republish = (endpoints: Array<{ url: string; priority: number }>): void => {
      recordEndpoints = endpoints
    }
    return {
      state,
      onConnected,
      sockets,
      socketUrls,
      fetchCalls,
      locatorReads,
      republish,
      timers: harness,
    }
  }

  const dropSocket = (socket: FakeSocket): void => {
    socket.emit('error', new Error('ECONNREFUSED'))
    socket.finishClose()
  }

  /**
   * One reconnect tick of a server that stays dead: fire the single pending
   * backoff timer, fail the dial it makes. Returns the backoff that elapsed.
   * An ask starts its fetch inside the drop, so a tick without one has nothing
   * to wait for; most ticks of a long outage ask nothing.
   */
  const failNextDial = async (h: ReturnType<typeof rescueHarness>): Promise<number> => {
    const pending = h.timers.pending()
    expect(pending).toHaveLength(1)
    const timer = pending[0]!
    timer.cleared = true
    timer.fn()
    const asked = h.fetchCalls.length
    dropSocket(h.sockets.at(-1)!)
    if (h.fetchCalls.length > asked) await flush()
    return timer.ms
  }

  it('a dead server URL resolves, adopts the new URL through set-server, and reconnects', async () => {
    const h = rescueHarness({
      recordEndpoints: [{ url: 'https://new.example', priority: 100 }],
      versions: {
        'https://new.example': {
          installationId: INSTALLATION_ID,
          installationPublicKey: INSTALLATION_KEY,
        },
      },
      identity: { installationId: INSTALLATION_ID, installationPublicKey: INSTALLATION_KEY },
    })
    const started = h.state.start()
    expect(h.socketUrls).toEqual(['wss://old.example/daemon'])

    // The known URL fails on startup: the rescue runs instead of only backing off.
    dropSocket(h.sockets[0]!)
    await flush()

    // Adopted through the one write path, and redialled at once — no backoff wait.
    expect(loadConfig().serverUrl).toBe('wss://new.example')
    expect(loadConfig()).toMatchObject({
      installationId: INSTALLATION_ID,
      installationPublicKey: INSTALLATION_KEY,
    })
    expect(h.socketUrls).toEqual(['wss://old.example/daemon', 'wss://new.example/daemon'])
    expect(h.timers.next(500)).toBeUndefined()

    // The link itself returns on the new address: this is a reconnected daemon,
    // not a test that only saw resolve() get called.
    h.sockets[1]!.emit('open')
    h.sockets[1]!.message(ok)
    await started
    expect(h.state.state).toBe('connected')
    expect(h.onConnected).toHaveBeenCalled()
    expect(h.locatorReads()).toHaveLength(1)

    // A healthy link never re-resolves. Drop it: the next outage resolves once
    // more, finds the record still naming the live URL, and backs off as usual.
    h.sockets[1]!.finishClose()
    await flush()
    expect(h.locatorReads()).toHaveLength(2)
    expect(loadConfig().serverUrl).toBe('wss://new.example')
    h.timers.runNext(500)
    expect(h.socketUrls).toEqual([
      'wss://old.example/daemon',
      'wss://new.example/daemon',
      'wss://new.example/daemon',
    ])
    dropSocket(h.sockets[2]!)
    await flush()
    // Not one read per drop: the ask that opened this outage covers the next
    // failures until 2 s of backoff have passed (the schedule's first step).
    expect(h.locatorReads()).toHaveLength(2)
    expect(h.timers.next(1000)).toBeDefined()
    await h.state.close()
  })

  it('a box with no installation identity backs off exactly as today and phones nobody', async () => {
    // Would FAIL if resolution were mandatory: Connect is up and has an answer,
    // and a mandatory resolver would phone it (or refuse to dial at all).
    const h = rescueHarness({
      recordEndpoints: [{ url: 'https://new.example', priority: 100 }],
      versions: {
        'https://new.example': {
          installationId: INSTALLATION_ID,
          installationPublicKey: INSTALLATION_KEY,
        },
      },
    })
    void h.state.start()
    dropSocket(h.sockets[0]!)
    await flush()

    expect(h.fetchCalls).toEqual([])
    expect(loadConfig().serverUrl).toBe('wss://old.example')
    expect(h.socketUrls).toEqual(['wss://old.example/daemon'])
    expect(h.state.state).toBe('backoff')
    expect(h.timers.next(500)).toBeDefined()
    await h.state.close()
  })

  it('a resolved URL naming a different installation is refused', async () => {
    const h = rescueHarness({
      recordEndpoints: [{ url: 'https://impostor.example', priority: 100 }],
      versions: {
        'https://impostor.example': { installationId: OTHER_ID, installationPublicKey: OTHER_KEY },
      },
      identity: { installationId: INSTALLATION_ID, installationPublicKey: INSTALLATION_KEY },
    })
    void h.state.start()
    dropSocket(h.sockets[0]!)
    await flush()

    // Consulted once, adopted never: still dialling the configured URL.
    expect(h.locatorReads()).toHaveLength(1)
    expect(loadConfig().serverUrl).toBe('wss://old.example')
    expect(h.socketUrls).toEqual(['wss://old.example/daemon'])
    expect(h.state.state).toBe('backoff')
    expect(h.timers.next(500)).toBeDefined()
    await h.state.close()
  })

  it('a refused candidate is logged with its address and the reason (POD-3274)', async () => {
    const sink = createRingBufferSink()
    const dispose = addSink(sink)
    try {
      const h = rescueHarness({
        recordEndpoints: [
          { url: 'https://impostor.example', priority: 100 },
          { url: 'https://down.example', priority: 50 },
        ],
        versions: {
          'https://impostor.example': {
            installationId: OTHER_ID,
            installationPublicKey: OTHER_KEY,
          },
        },
        identity: { installationId: INSTALLATION_ID, installationPublicKey: INSTALLATION_KEY },
      })
      void h.state.start()
      dropSocket(h.sockets[0]!)
      await flush()
      const rejected = sink
        .snapshot()
        .filter(
          (record) =>
            record.msg === 'locator candidate rejected; keeping the configured server URL',
        )
      expect(rejected).toEqual([
        expect.objectContaining({
          level: 'warn',
          candidate: 'https://impostor.example',
          reason: `serves a different installation (${OTHER_ID})`,
        }),
        expect.objectContaining({
          level: 'warn',
          candidate: 'https://down.example',
          reason: 'locate proof answered HTTP 500',
        }),
      ])
      await h.state.close()
    } finally {
      dispose()
    }
  })

  it('a rotating tunnel: the record is stale at the drop, republished later, and adopted without a restart (POD-4646)', async () => {
    // THE ROTATING-TUNNEL SEQUENCE. The tunnel dies, the link drops, and the
    // record still names the url that just died — the replacement tunnel has
    // not printed its url yet. The first resolution skips the dead url and
    // answers nothing. The record is republished moments later. Before
    // POD-4646 the outage had spent its one attempt, 'established' could never
    // fire against a dead url, and the daemon stayed stranded until restart.
    const h = rescueHarness({
      recordEndpoints: [{ url: 'https://old.example', priority: 100 }],
      versions: {
        'https://old.example': {
          installationId: INSTALLATION_ID,
          installationPublicKey: INSTALLATION_KEY,
        },
        'https://new.example': {
          installationId: INSTALLATION_ID,
          installationPublicKey: INSTALLATION_KEY,
        },
      },
      identity: { installationId: INSTALLATION_ID, installationPublicKey: INSTALLATION_KEY },
    })
    const started = h.state.start()
    dropSocket(h.sockets[0]!)
    await flush()
    // t=0: consulted, found only the dead url, kept dialling it.
    expect(h.locatorReads()).toHaveLength(1)
    expect(loadConfig().serverUrl).toBe('wss://old.example')

    // A few seconds on, the new tunnel's url is published.
    let elapsedMs = await failNextDial(h)
    h.republish([{ url: 'https://new.example', priority: 100 }])

    // The same process, still in the same outage, picks it up.
    const budgetMs = 5 * 60_000
    while (loadConfig().serverUrl === 'wss://old.example' && elapsedMs < budgetMs) {
      elapsedMs += await failNextDial(h)
    }
    expect(loadConfig().serverUrl).toBe('wss://new.example')
    expect(h.socketUrls.at(-1)).toBe('wss://new.example/daemon')
    // Seconds, not the half-minute a fixed 30 s re-arm took (POD-3274): the
    // second ask comes once 2 s of backoff have passed — here 0.5 + 1 + 2 s.
    expect(elapsedMs).toBeLessThanOrEqual(3_500)
    expect(h.locatorReads()).toHaveLength(2)

    h.sockets.at(-1)!.emit('open')
    h.sockets.at(-1)!.message(ok)
    await started
    expect(h.state.state).toBe('connected')
    await h.state.close()
  })

  it('a rebooting server: an address published minutes into the outage is found within ~15 s (POD-3274)', async () => {
    // Measured on the lab before this: a 90 s reboot published at 105 s and the
    // joined machine came back at 137 s, because the backoff had stretched the
    // gap between asks. The steady window bounds the lag to about one ask.
    const h = rescueHarness({
      recordEndpoints: [{ url: 'https://old.example', priority: 100 }],
      versions: {
        'https://new.example': {
          installationId: INSTALLATION_ID,
          installationPublicKey: INSTALLATION_KEY,
        },
      },
      identity: { installationId: INSTALLATION_ID, installationPublicKey: INSTALLATION_KEY },
    })
    void h.state.start()
    dropSocket(h.sockets[0]!)
    await flush()
    let elapsedMs = 0
    while (elapsedMs < 105_000) elapsedMs += await failNextDial(h)
    h.republish([{ url: 'https://new.example', priority: 100 }])
    const publishedAt = elapsedMs
    while (loadConfig().serverUrl === 'wss://old.example' && elapsedMs < publishedAt + 120_000) {
      elapsedMs += await failNextDial(h)
    }
    expect(loadConfig().serverUrl).toBe('wss://new.example')
    // At most one 15 s ask interval, rounded up to the 5 s reconnect tick.
    expect(elapsedMs - publishedAt).toBeLessThanOrEqual(20_000)
    await h.state.close()
  })

  it('a healthy link performs zero resolutions over a long run (POD-4646)', async () => {
    // Fake the global clock BEFORE the link exists, so a poll armed at connect
    // time on the real timers would be advanced below, not escape the test.
    vi.useFakeTimers()
    try {
      const h = rescueHarness({
        recordEndpoints: [{ url: 'https://new.example', priority: 100 }],
        versions: {
          'https://new.example': {
            installationId: INSTALLATION_ID,
            installationPublicKey: INSTALLATION_KEY,
          },
        },
        identity: { installationId: INSTALLATION_ID, installationPublicKey: INSTALLATION_KEY },
      })
      const started = h.state.start()
      h.sockets[0]!.emit('open')
      h.sockets[0]!.message(ok)
      await started
      expect(h.state.state).toBe('connected')

      // An hour of wall clock, and every timer the connection armed, fired.
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      for (const timer of h.timers.pending()) {
        timer.cleared = true
        timer.fn()
      }
      await vi.advanceTimersByTimeAsync(1_000)

      expect(h.state.state).toBe('connected')
      expect(h.locatorReads()).toHaveLength(0)
      // Connect is never asked. The one call is the post-connect proof of the
      // CURRENT server, made once while the legacy check is still on (§6).
      expect(h.fetchCalls).toEqual(['https://old.example/.well-known/podium/locate'])
      await h.state.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('the re-arm is bounded: ~15 s through the first ten minutes, not once per tick (POD-4646, POD-3274)', async () => {
    const h = rescueHarness({
      // The record never moves on: every resolution finds only the dead url.
      recordEndpoints: [{ url: 'https://old.example', priority: 100 }],
      versions: {},
      identity: { installationId: INSTALLATION_ID, installationPublicKey: INSTALLATION_KEY },
      // Each of the 123 ticks reports its link state twice, and each report of machine
      // presence waits for the disk twice. This case is about the asks, not the reports.
      identityReadOnly: true,
    })
    void h.state.start()
    dropSocket(h.sockets[0]!)
    await flush()

    let elapsedMs = 0
    let ticks = 0
    while (elapsedMs < 10 * 60_000) {
      elapsedMs += await failNextDial(h)
      ticks += 1
    }
    // Backoff 0.5+1+2+4 s, then 5 s a tick: 123 reconnect ticks cover ten
    // minutes. Resolutions: one at the drop, then after 2, 4 and 8 s of backoff
    // (3.5, 7.5, 17.5 s), then every 15 s (every third 5 s tick) through the
    // ten-minute window — 43 in all. A rebooting server is found within about
    // one ask of publishing; after the window the asks slow to every 5 min.
    expect(ticks).toBe(123)
    expect(h.locatorReads()).toHaveLength(43)
    // Nothing was adopted and nothing probed the dead url it keeps skipping.
    expect(loadConfig().serverUrl).toBe('wss://old.example')
    expect(h.fetchCalls.filter((url) => url.endsWith('/version'))).toEqual([])
    await h.state.close()
  })

  it('once its server has proved itself, a candidate must prove too: /version alone is refused (POD-5921)', async () => {
    const h = rescueHarness({
      recordEndpoints: [{ url: 'https://new.example', priority: 100 }],
      // Names the right installation and key on /version, but cannot sign.
      versions: {
        'https://new.example': {
          installationId: INSTALLATION_ID,
          installationPublicKey: INSTALLATION_KEY,
        },
      },
      identity: { installationId: INSTALLATION_ID, installationPublicKey: INSTALLATION_KEY },
      proofVerified: true,
    })
    void h.state.start()
    dropSocket(h.sockets[0]!)
    await flush()
    expect(h.locatorReads()).toHaveLength(1)
    expect(loadConfig().serverUrl).toBe('wss://old.example')
    expect(h.fetchCalls.filter((url) => url.endsWith('/version'))).toEqual([])
    await h.state.close()
  })

  it('adopts a candidate that proves it holds the installation key (POD-5921)', async () => {
    const h = rescueHarness({
      recordEndpoints: [{ url: 'https://new.example', priority: 100 }],
      versions: {},
      provers: ['https://new.example'],
      identity: { installationId: INSTALLATION_ID, installationPublicKey: INSTALLATION_KEY },
      proofVerified: true,
    })
    void h.state.start()
    dropSocket(h.sockets[0]!)
    // The verifier is loaded on first use (a dynamic import), which can outlast a few ticks.
    await vi.waitFor(() => expect(loadConfig().serverUrl).toBe('wss://new.example'))
    expect(h.socketUrls.at(-1)).toBe('wss://new.example/daemon')
    await h.state.close()
  })

  it('records the first proof from its own server, then stops asking for it (POD-5921)', async () => {
    const h = rescueHarness({
      recordEndpoints: [{ url: 'https://old.example', priority: 100 }],
      versions: {},
      provers: ['https://old.example'],
      identity: { installationId: INSTALLATION_ID, installationPublicKey: INSTALLATION_KEY },
    })
    const started = h.state.start()
    h.sockets[0]!.emit('open')
    h.sockets[0]!.message(ok)
    await started
    await vi.waitFor(() => expect(loadConfig().connect?.locateProofVerified).toBe(true))
    const proofCalls = () =>
      h.fetchCalls.filter((url) => url.endsWith('/.well-known/podium/locate'))
    expect(proofCalls()).toHaveLength(1)
    // The next connection does not ask its server again.
    h.sockets[0]!.finishClose()
    await flush()
    h.timers.runNext(500)
    h.sockets.at(-1)!.emit('open')
    h.sockets.at(-1)!.message(ok)
    await flush()
    expect(h.state.state).toBe('connected')
    expect(proofCalls()).toHaveLength(1)
    await h.state.close()
  })
})

/**
 * ROLLING UPGRADE (POD-4886): `accepted` is a delivery outcome an older server
 * cannot parse — it refuses the whole frame. The daemon offers
 * CAP_DELIVERY_ACCEPTED and sends `accepted` only when the server accepted it;
 * otherwise it sends nothing for the hold, as before. Never retained: the
 * outbox journal is read at boot by whichever daemon build runs next.
 */
describe('the accepted outcome on the daemon link (POD-4886)', () => {
  /** The delivery outcomes a server before POD-4886 parses. */
  const OLD_SERVER_OUTCOMES = new Set(['delivered', 'failed', 'dropped'])
  const envelope = {
    at: '2026-09-30T12:00:00.000Z',
    provenance: 'live' as const,
    observerGeneration: 1,
    turnEpoch: 1,
    cursor: { segmentId: 'segment', components: { seq: 1 } },
  }
  const accepted: Extract<DaemonMessage, { type: 'runtimeEvent' }> = {
    type: 'runtimeEvent',
    sessionId: asSessionId('s'),
    event: { ...envelope, t: 'delivery', rowId: 'row', outcome: 'accepted', held: 'durable' },
  }
  const settled: Extract<DaemonMessage, { type: 'runtimeEvent' }> = {
    type: 'runtimeEvent',
    deliveryId: 'settled',
    sessionId: asSessionId('s'),
    event: { ...envelope, t: 'delivery', rowId: 'row', outcome: 'delivered' },
  }
  const link = (serverCaps: string[], chatHold?: DaemonConnectionDeps['chatHold']) => {
    const delivered: DaemonMessage[] = []
    let hello: PeerHello | undefined
    const outbox = createRuntimeEventOutbox(testReportStore(temp()))
    const options = localOptions(() => {}, {
      machineToken: 'local-secret',
      testServer: {
        attach: async ({ hello: offered }) => {
          hello = offered
          return {
            established: true,
            reply: { ...ok, caps: serverCaps },
            machineId: MACHINE_ID,
            deliver: (frame) => {
              delivered.push(frame)
            },
            deliverOutput: vi.fn(),
            close: vi.fn(),
          }
        },
      },
    })
    const conn = createDaemonConnection({
      options,
      build: buildReport(process.env, undefined),
      machineId: MACHINE_ID,
      identity: {},
      receiveApplicationFrame: vi.fn(),
      sendApplicationFrame: vi.fn(() => true),
      queueDrainOutbox: createQueueDrainOutbox(testReportStore(temp())),
      runtimeEventOutbox: outbox,
      ...(chatHold ? { chatHold } : {}),
      onConnected: vi.fn(),
      onTerminal: vi.fn(),
    })
    return { conn, delivered, outbox, hello: () => hello }
  }

  it('offers the capability in its hello', async () => {
    const l = link([])
    await l.conn.start()
    expect(l.hello()?.caps).toContain(CAP_DELIVERY_ACCEPTED)
    await l.conn.close()
  })

  it('says whether the server reads a history problem: offered always, true only once accepted (POD-9195)', async () => {
    const older = link([])
    await older.conn.start()
    expect(older.hello()?.caps).toContain(CAP_CHAT_HISTORY_PROBLEM_V1)
    expect(older.conn.acceptsChatHistoryProblems()).toBe(false)
    await older.conn.close()
    const l = link([CAP_CHAT_HISTORY_PROBLEM_V1])
    await l.conn.start()
    expect(l.conn.acceptsChatHistoryProblems()).toBe(true)
    await l.conn.close()
    expect(l.conn.acceptsChatHistoryProblems()).toBe(false)
  })

  it('keeps a chat’s messages off the link while the server is asked, then sends them in order (POD-9567)', async () => {
    const s = asSessionId('s')
    const item = (deliveryId: string): Extract<DaemonMessage, { type: 'runtimeEvent' }> => ({
      type: 'runtimeEvent',
      deliveryId,
      sessionId: s,
      event: {
        ...envelope,
        t: 'item',
        item: { kind: 'complete', item: { id: deliveryId, role: 'assistant', text: '' } },
      },
    })
    const hold = new ChatHold({
      checked: () => false,
      released: () => l.conn.sendReleasedEvents(),
      replaced: () => {},
    })
    const l = link([CAP_CHAT_HISTORY_PROBLEM_V1], hold)
    l.outbox.enqueue({ ...item('before-the-link'), deliveryId: 'before-the-link' })
    await l.conn.start()
    hold.ask(s)
    l.conn.send(item('live'))
    // Everything that is not a message of the chat goes at once.
    l.conn.send(settled)
    expect(l.delivered).toEqual([settled])
    hold.release(s)
    l.conn.send(item('right-after'))
    await vi.waitFor(() => expect(l.delivered).toHaveLength(4))
    expect(
      l.delivered.map((frame) => (frame.type === 'runtimeEvent' ? frame.deliveryId : frame.type)),
    ).toEqual(['settled', 'before-the-link', 'live', 'right-after'])
    await l.conn.close()
  })

  it('holds nothing for a server that never heard of the older-chats list (POD-9567)', async () => {
    const released = vi.fn()
    const hold = new ChatHold({ checked: () => false, released, replaced: () => {} })
    const l = link([], hold)
    const item = (deliveryId: string) => ({
      type: 'runtimeEvent' as const,
      deliveryId,
      sessionId: asSessionId('s'),
      event: {
        ...envelope,
        t: 'item' as const,
        item: {
          kind: 'complete' as const,
          item: { id: deliveryId, role: 'assistant' as const, text: '' },
        },
      },
    })
    l.outbox.enqueue(item('before-the-link'))
    await l.conn.start()
    hold.ask(asSessionId('s'))
    l.conn.send(item('live'))
    expect(
      l.delivered.map((frame) => (frame.type === 'runtimeEvent' ? frame.deliveryId : frame.type)),
    ).toEqual(['before-the-link', 'live'])
    expect(released).not.toHaveBeenCalled()
    await l.conn.close()
  })

  it('sends no accepted frame to a server that does not read it, and every frame it sends is one that server parses', async () => {
    const l = link([])
    await l.conn.start()
    l.conn.send(accepted)
    l.conn.send(settled)
    expect(l.delivered).toEqual([settled])
    for (const frame of l.delivered) {
      if (frame.type === 'runtimeEvent' && frame.event.t === 'delivery') {
        expect(OLD_SERVER_OUTCOMES.has(frame.event.outcome)).toBe(true)
      }
    }
    expect(l.outbox.pending()).toEqual([settled])
    await l.conn.close()
  })

  /**
   * A PROVEN "NO" (POD-4887): `failed` with a cause a server before POD-4887
   * would read as "never typed". Only a server that accepted
   * CAP_DELIVERY_NOT_IN_CONVERSATION hears it; any other hears `unconfirmed`,
   * its `unknown`. The outbox keeps the real cause for the next link.
   */
  const exited: Extract<DaemonMessage, { type: 'runtimeEvent' }> = {
    type: 'runtimeEvent',
    deliveryId: 'exited',
    sessionId: asSessionId('s'),
    event: {
      ...envelope,
      t: 'delivery',
      rowId: 'row-exited',
      outcome: 'failed',
      reason: 'the agent program exited without it',
      cause: 'agent-exited',
    },
  }

  it('offers the proven-no capability in its hello', async () => {
    const l = link([])
    await l.conn.start()
    expect(l.hello()?.caps).toContain(CAP_DELIVERY_NOT_IN_CONVERSATION)
    await l.conn.close()
  })

  it('tells a server that does not read a proven "no" it is unconfirmed, and keeps the cause', async () => {
    const l = link([CAP_DELIVERY_ACCEPTED])
    await l.conn.start()
    l.conn.send(exited)
    expect(l.delivered).toEqual([{ ...exited, event: { ...exited.event, cause: 'unconfirmed' } }])
    expect(l.outbox.pending()).toEqual([exited])
    await l.conn.close()
  })

  it('sends a proven "no" as it is to a server that accepted the capability', async () => {
    const l = link([CAP_DELIVERY_NOT_IN_CONVERSATION])
    await l.conn.start()
    l.conn.send(exited)
    expect(l.delivered).toEqual([exited])
    await l.conn.close()
  })

  it('sends it live to a server that accepted the capability, and never retains it', async () => {
    const l = link([CAP_DELIVERY_ACCEPTED])
    // Offline: lost, like every live observation — never written to the outbox.
    l.conn.send(accepted)
    expect(l.outbox.pending()).toEqual([])
    await l.conn.start()
    expect(l.delivered).toEqual([])
    l.conn.send(accepted)
    l.conn.send(settled)
    expect(l.delivered).toEqual([accepted, settled])
    expect(l.outbox.pending()).toEqual([settled])
    await l.conn.close()
  })
})

describe('normalized context metadata negotiation', () => {
  it.each([
    false,
    true,
  ])('sends context observations and explicit clears only to an admitted peer (%s)', async (admitted) => {
    const deliver = vi.fn()
    const runtimeEventOutbox = createRuntimeEventOutbox(testReportStore(temp()))
    const options = localOptions(() => {}, {
      testServer: {
        attach: async () => ({
          established: true,
          reply: { ...ok, caps: admitted ? [CAP_CONTEXT_OBSERVATION_V1] : [] },
          machineId: MACHINE_ID,
          deliver,
          deliverOutput: vi.fn(),
          close: vi.fn(),
        }),
      },
    })
    const state = createDaemonConnection({
      options,
      build: buildReport(process.env, undefined),
      machineId: MACHINE_ID,
      identity: { token: 'invented-context-token' },
      receiveApplicationFrame: vi.fn(),
      sendApplicationFrame: vi.fn(() => true),
      queueDrainOutbox: createQueueDrainOutbox(testReportStore(temp())),
      runtimeEventOutbox,
      onConnected: vi.fn(),
      onTerminal: vi.fn(),
    })
    const sessionId = asSessionId('invented-context-negotiation')
    const at = '2026-11-21T12:00:00.000Z'
    const frame: Extract<DaemonMessage, { type: 'runtimeEvent' }> = {
      type: 'runtimeEvent',
      sessionId,
      deliveryId: 'context-normalized',
      event: {
        t: 'metadata',
        change: {
          kind: 'context-observation',
          context: {
            version: 1,
            status: 'pending',
            revision: {
              bindingVersion: 1,
              observerGeneration: 1,
              turnEpoch: 0,
              contextRevision: 1,
            },
            reason: { code: 'reset', message: 'Invented explicit context clear' },
          },
        },
        at,
        provenance: 'live',
        observerGeneration: 1,
        turnEpoch: 0,
        cursor: { segmentId: 'invented-context-source', components: { seq: 1 } },
      },
    }
    try {
      // Retained while disconnected, then either negotiated or safely retired.
      state.send(frame)
      expect(runtimeEventOutbox.pending()).toHaveLength(1)
      await state.start()
      const normalized = () =>
        deliver.mock.calls.filter(
          ([message]) =>
            message?.type === 'runtimeEvent' &&
            message.event?.t === 'metadata' &&
            message.event.change.kind === 'context-observation',
        )
      expect(normalized()).toHaveLength(admitted ? 1 : 0)
      state.send({
        ...frame,
        deliveryId: 'context-next',
        event: {
          ...frame.event,
          cursor: { segmentId: 'invented-context-source', components: { seq: 2 } },
        },
      })
      expect(normalized()).toHaveLength(admitted ? 2 : 0)
      expect(runtimeEventOutbox.pending()).toHaveLength(admitted ? 2 : 0)
    } finally {
      await state.close()
      runtimeEventOutbox.close()
    }
  })
})
