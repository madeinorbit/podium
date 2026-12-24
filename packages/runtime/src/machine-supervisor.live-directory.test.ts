/**
 * THE MACHINE LINK ASKS THE LIVE DIRECTORY (POD-9105 sections 6 and 11; POD-9107).
 *
 * The supervisor's `/machine` dial resolves first, with this machine's own proof, and follows the
 * wait/avoid table. The directory is a stub; the socket is a stub that records where it went.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DAEMON_WIRE_VERSION,
  MACHINE_PROOF_HEADER,
  MIN_DAEMON_WIRE_VERSION,
  parseMachineProof,
  WORKSPACE_HELD_ELSEWHERE_CLOSE,
} from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadConfig, saveConfig } from './config'
import { readConnectivityForTest } from './connectivity'
import { createMachineCredential, machinePublicKeyWire } from './machine-credential'
import {
  createMachineSupervisorConnection,
  loadSupervisorState,
  saveSupervisorState,
} from './machine-supervisor'
import {
  type MachineUpdateAdapter,
  MachineUpdateExecutor,
  RETRY_FAILED_GRANT_MS,
} from './machine-update'
import { mintUpdateSigningKey, signMoveStatement } from './update-signing-key'
import type { LiveAsk, LiveResolution, LiveTarget } from './workspace-target'

const dirs: string[] = []
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

class Socket extends EventTarget {
  static OPEN = 1
  static all: Socket[] = []
  readyState = 0
  constructor(readonly url: string) {
    super()
    Socket.all.push(this)
  }
  send() {}
  close() {}
  receive(frame: object) {
    this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(frame) }))
  }
  end(code: number, opened: boolean) {
    if (opened) this.dispatchEvent(new Event('open'))
    this.readyState = 3
    this.dispatchEvent(Object.assign(new Event('close'), { code, reason: '' }))
  }
}

const target = (slot: string, n: number, base = `https://podium.example/live/${slot}`) =>
  ({ workspaceId: 'ws_1', slot, base, token: `tok${n}`, expiresInMs: 60_000 }) as LiveTarget

function supervisor(
  answers: LiveResolution[],
  serverUrl = 'wss://podium.example',
  workspaceId?: string,
) {
  vi.useFakeTimers()
  Socket.all = []
  vi.stubGlobal('WebSocket', Socket)
  const dir = mkdtempSync(join(tmpdir(), 'podium-supervisor-live-'))
  dirs.push(dir)
  const state = loadSupervisorState(dir)
  state.token = 'machine-token'
  saveSupervisorState(dir, state)
  const asks: Array<{ ask: LiveAsk; proof: Record<string, string> }> = []
  const service = {
    policy: 'disabled' as const,
    state: 'stopped' as const,
    observedAt: new Date().toISOString(),
  }
  const onGrant = vi.fn()
  const connection = createMachineSupervisorConnection({
    stateDir: dir,
    state,
    serverUrl,
    ...(workspaceId ? { workspaceId } : {}),
    build: { appVersion: 'test' },
    deliveryCaps: [],
    report: () => ({ server: service, agentExecution: service }),
    onGrant,
    liveDirectory: async (ask, proof) => {
      asks.push({ ask, proof })
      const answer = answers.shift()
      if (!answer) throw new Error('the directory was asked more often than scripted')
      return answer
    },
  })
  return { connection, asks, onGrant, machineId: state.machineId }
}

describe('the machine link asks the live directory before every dial', () => {
  it('dials the answer base with the token, proving itself with its credential', async () => {
    const { connection, asks, machineId } = supervisor([{ ok: true, target: target('m1', 1) }])
    try {
      connection.start()
      expect(Socket.all).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(0)
      expect(asks[0]?.ask).toEqual({
        serverUrl: 'wss://podium.example',
        use: 'machine',
        wire: { v: DAEMON_WIRE_VERSION, vmin: MIN_DAEMON_WIRE_VERSION },
      })
      expect(parseMachineProof(asks[0]?.proof[MACHINE_PROOF_HEADER] ?? null)).toEqual({
        kind: 'token',
        machineId,
        token: 'machine-token',
      })
      expect(Socket.all[0]?.url).toBe('wss://podium.example/live/m1/machine?workspace=ws_1&t=tok1')
    } finally {
      connection.close()
    }
  })

  it('acceptance 2: refused 4504, it asks again at once and reaches the holder', async () => {
    const { connection, asks } = supervisor([
      { ok: true, target: target('m1', 1) },
      { ok: true, target: target('m2', 2) },
    ])
    try {
      connection.start()
      await vi.advanceTimersByTimeAsync(0)
      Socket.all[0]?.end(WORKSPACE_HELD_ELSEWHERE_CLOSE.code, true)
      await vi.advanceTimersByTimeAsync(0)
      expect(asks).toHaveLength(2)
      expect(asks[1]?.ask.avoid).toBeUndefined()
      expect(Socket.all[1]?.url).toContain('/live/m2/machine')
    } finally {
      connection.close()
    }
  })

  it('a dial that fails before open avoids that slot on the next ask, after a backoff', async () => {
    const { connection, asks } = supervisor([
      { ok: true, target: target('m1', 1) },
      { ok: true, target: target('m2', 2) },
    ])
    try {
      connection.start()
      await vi.advanceTimersByTimeAsync(0)
      Socket.all[0]?.end(1006, false)
      await vi.advanceTimersByTimeAsync(0)
      expect(asks).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(500)
      expect(asks[1]?.ask.avoid).toBe('m1')
    } finally {
      connection.close()
    }
  })

  it('a fresh pairing code follows a directory refusal of its not-yet-enrolled machine key', async () => {
    vi.useFakeTimers()
    Socket.all = []
    vi.stubGlobal('WebSocket', Socket)
    const dir = mkdtempSync(join(tmpdir(), 'podium-supervisor-pair-'))
    dirs.push(dir)
    const state = loadSupervisorState(dir)
    createMachineCredential(dir)
    const asks: Array<{ ask: LiveAsk; proof: Record<string, string> }> = []
    const service = {
      policy: 'disabled' as const,
      state: 'stopped' as const,
      observedAt: new Date().toISOString(),
    }
    const connection = createMachineSupervisorConnection({
      stateDir: dir,
      state,
      serverUrl: 'wss://podium.example',
      pairCode: 'PAIR-CODE',
      build: { appVersion: 'test' },
      deliveryCaps: [],
      report: () => ({ server: service, agentExecution: service }),
      onGrant: () => {},
      liveDirectory: async (ask, proof) => {
        asks.push({ ask, proof })
        return asks.length === 1
          ? { ok: false, refusal: 'not-found', status: 404, error: 'workspace_not_found' }
          : { ok: true, target: target('m1', 1) }
      },
    })
    try {
      connection.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(asks).toHaveLength(2)
      expect(parseMachineProof(asks[0]?.proof[MACHINE_PROOF_HEADER] ?? null)?.kind).toBe('key')
      expect(parseMachineProof(asks[1]?.proof[MACHINE_PROOF_HEADER] ?? null)).toEqual({
        kind: 'pair',
        machineId: state.machineId,
        pairCode: 'PAIR-CODE',
      })
      expect(Socket.all[0]?.url).toContain('/live/m1/machine')
    } finally {
      connection.close()
    }
  })

  describe('a machine with a key', () => {
    const NOT_FOUND = {
      ok: false,
      refusal: 'not-found',
      status: 404,
      error: 'workspace_not_found',
    } as const
    const removed: LiveResolution = {
      ...NOT_FOUND,
      body: { error: 'workspace_not_found', machine: 'removed' },
    }

    function keyed(answers: LiveResolution[], pairCode?: string, enrolled = true) {
      vi.useFakeTimers()
      Socket.all = []
      vi.stubGlobal('WebSocket', Socket)
      const dir = mkdtempSync(join(tmpdir(), 'podium-supervisor-key-'))
      dirs.push(dir)
      const state = loadSupervisorState(dir)
      const publicKey = machinePublicKeyWire(createMachineCredential(dir))
      if (enrolled) {
        state.enrolledPublicKey = publicKey
        state.registration = { state: 'enrolled', serverUrl: 'wss://podium.example' }
      }
      saveSupervisorState(dir, state)
      const keyFile = readFileSync(join(dir, 'machine.key'), 'utf8')
      const proofs: Array<string | undefined> = []
      const onPaired = vi.fn()
      const service = {
        policy: 'disabled' as const,
        state: 'stopped' as const,
        observedAt: new Date().toISOString(),
      }
      const connection = createMachineSupervisorConnection({
        stateDir: dir,
        state,
        serverUrl: 'wss://podium.example',
        ...(pairCode ? { pairCode } : {}),
        onPaired,
        build: { appVersion: 'test' },
        deliveryCaps: [],
        report: () => ({ server: service, agentExecution: service }),
        onGrant: () => {},
        liveDirectory: async (_ask, proof) => {
          proofs.push(parseMachineProof(proof[MACHINE_PROOF_HEADER] ?? null)?.kind)
          const answer = answers.shift()
          if (!answer) throw new Error('the directory was asked more often than scripted')
          return answer
        },
      })
      const keyKept = () => readFileSync(join(dir, 'machine.key'), 'utf8') === keyFile
      return { connection, dir, proofs, onPaired, publicKey, keyKept }
    }

    it('is told it was removed: it stops, keeps its key and asks to be let in again', async () => {
      const { connection, dir, proofs, publicKey, keyKept } = keyed([removed])
      try {
        connection.start()
        await vi.advanceTimersByTimeAsync(60_000)
        expect(proofs).toEqual(['key'])
        expect(await connection.waitUntilConnected(null)).toBe(false)
        expect(connection.linkState()).toMatchObject({
          accepted: false,
          refused: expect.stringContaining('removed'),
        })
        expect(loadSupervisorState(dir)).toMatchObject({
          enrolledPublicKey: publicKey,
          registration: { state: 'rejected', recovery: { publicKey } },
        })
        expect(readConnectivityForTest(dir)?.state).toBe('unauthorized')
        expect(keyKept()).toBe(true)
      } finally {
        connection.close()
      }
    })

    it('keeps asking when the directory only knows no such workspace', async () => {
      const { connection, dir, proofs, publicKey, keyKept } = keyed([
        NOT_FOUND,
        { ok: true, target: target('m1', 1) },
      ])
      try {
        connection.start()
        await vi.advanceTimersByTimeAsync(1_000)
        expect(proofs).toEqual(['key', 'key'])
        expect(Socket.all).toHaveLength(1)
        expect(loadSupervisorState(dir)).toMatchObject({
          enrolledPublicKey: publicKey,
          registration: { state: 'enrolled' },
        })
        expect(keyKept()).toBe(true)
      } finally {
        connection.close()
      }
    })

    it('whose key no server ever accepted: it asks to be let in, and keeps asking', async () => {
      const { connection, dir, proofs, publicKey, keyKept } = keyed(
        [NOT_FOUND, { ok: true, target: target('m1', 1) }],
        undefined,
        false,
      )
      try {
        connection.start()
        await vi.advanceTimersByTimeAsync(0)
        expect(loadSupervisorState(dir).registration).toMatchObject({
          state: 'rejected',
          recovery: { publicKey },
        })
        await vi.advanceTimersByTimeAsync(1_000)
        expect(proofs).toEqual(['key', 'key'])
        expect(Socket.all).toHaveLength(1)
        expect(keyKept()).toBe(true)
      } finally {
        connection.close()
      }
    })

    it('joins again with a new code after it was removed', async () => {
      const { connection, proofs } = keyed(
        [removed, { ok: true, target: target('m1', 1) }],
        'NEW-CODE',
      )
      try {
        connection.start()
        await vi.advanceTimersByTimeAsync(0)
        expect(proofs).toEqual(['key', 'pair'])
        expect(Socket.all).toHaveLength(1)
      } finally {
        connection.close()
      }
    })

    it('a pairing whose answer was lost comes back with its key before the used code', async () => {
      const { connection, dir, proofs, onPaired, publicKey, keyKept } = keyed(
        [removed, { ok: true, target: target('m1', 1) }, { ok: true, target: target('m1', 2) }],
        'NEW-CODE',
      )
      try {
        connection.start()
        await vi.advanceTimersByTimeAsync(0)
        // The server enrolled the key, and the link broke before its answer.
        Socket.all[0]?.end(1006, true)
        await vi.advanceTimersByTimeAsync(1_000)
        expect(proofs).toEqual(['key', 'pair', 'key'])
        const socket = Socket.all[1]!
        const sent: Array<{ v: number }> = []
        socket.send = ((raw: string) => {
          sent.push(JSON.parse(raw))
        }) as typeof socket.send
        socket.dispatchEvent(new Event('open'))
        socket.receive({
          type: 'machineChallenge',
          machineId: loadSupervisorState(dir).machineId,
          installationId: 'installation',
          connectionId: 'connection',
          nonce: 'nonce',
          expiresAtMs: Date.now() + 60_000,
        })
        socket.receive({ type: 'peerHelloOk', v: sent[0]?.v, caps: [] })
        expect(connection.linkState()).toEqual({ accepted: true })
        expect(onPaired).toHaveBeenCalledTimes(1)
        expect(loadSupervisorState(dir)).toMatchObject({
          enrolledPublicKey: publicKey,
          registration: { state: 'enrolled' },
        })
        expect(keyKept()).toBe(true)
      } finally {
        connection.close()
      }
    })

    it('removed after it joined with a code: it asks again without the spent code', async () => {
      const { connection, dir, proofs, onPaired, publicKey } = keyed(
        [removed, { ok: true, target: target('m1', 1) }, removed],
        'NEW-CODE',
      )
      try {
        connection.start()
        await vi.advanceTimersByTimeAsync(0)
        const socket = Socket.all[0]!
        const sent: Array<{ v: number }> = []
        socket.send = ((raw: string) => {
          sent.push(JSON.parse(raw))
        }) as typeof socket.send
        socket.dispatchEvent(new Event('open'))
        socket.receive({
          type: 'peerHelloOk',
          v: sent[0]?.v,
          caps: [],
          enrolledPublicKey: publicKey,
        })
        expect(connection.linkState()).toEqual({ accepted: true })
        expect(onPaired).toHaveBeenCalledTimes(1)
        // The server ends the link of a machine it removes.
        socket.end(1006, false)
        await vi.advanceTimersByTimeAsync(60_000)
        expect(proofs).toEqual(['key', 'pair', 'key'])
        // No code in the request: the shell compares it with the config, where it is consumed.
        expect(loadSupervisorState(dir).registration).toEqual({
          serverUrl: 'wss://podium.example',
          state: 'rejected',
          recovery: { publicKey },
        })
      } finally {
        connection.close()
      }
    })

    it('a used or unknown code is refused once the key is refused too', async () => {
      const { connection, dir, proofs, keyKept } = keyed([removed, NOT_FOUND], 'OLD-CODE')
      try {
        connection.start()
        await vi.advanceTimersByTimeAsync(60_000)
        expect(proofs).toEqual(['key', 'pair'])
        expect(connection.linkState()).toMatchObject({
          refused: 'peerHelloRejected: invalid or expired code',
        })
        expect(loadSupervisorState(dir).registration?.state).toBe('rejected')
        expect(keyKept()).toBe(true)
      } finally {
        connection.close()
      }
    })
  })

  it('acceptance 10: a self-hosted server answers its own origin', async () => {
    const { connection } = supervisor(
      [{ ok: true, target: target('local', 1, 'http://box.example:7777') }],
      'ws://box.example:7777',
    )
    try {
      connection.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(Socket.all[0]?.url).toBe('ws://box.example:7777/machine?workspace=ws_1&t=tok1')
    } finally {
      connection.close()
    }
  })

  it('an unreachable directory backs off and asks again; nothing is dialled meanwhile', async () => {
    const { connection, asks } = supervisor([
      { ok: false, refusal: 'unavailable', error: 'ECONNREFUSED' },
      { ok: true, target: target('m1', 1) },
    ])
    try {
      connection.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(Socket.all).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(500)
      expect(asks).toHaveLength(2)
      expect(Socket.all).toHaveLength(1)
    } finally {
      connection.close()
    }
  })

  it('a self-hosted server from before the directory gets the plain dial, until it has one', async () => {
    const { connection, asks } = supervisor(
      [
        { ok: false, refusal: 'server-too-old', status: 404 },
        { ok: true, target: target('local', 1, 'http://box.example:7777') },
      ],
      'ws://box.example:7777',
    )
    try {
      connection.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(Socket.all.map((socket) => socket.url)).toEqual(['ws://box.example:7777/machine'])
      Socket.all[0]?.dispatchEvent(new Event('open'))
      Socket.all[0]?.receive({ type: 'peerHelloOk', v: 4, caps: [] })
      expect(await connection.waitUntilConnected(0)).toBe(true)
      // The server restarts into the release that has the directory.
      Socket.all[0]?.end(1006, false)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(asks).toHaveLength(2)
      expect(asks[1]?.ask.avoid).toBeUndefined()
      expect(Socket.all[1]?.url).toBe('ws://box.example:7777/machine?workspace=ws_1&t=tok1')
    } finally {
      connection.close()
    }
  })

  it('a hosted server without the directory: no plain dial, asked again after a minute', async () => {
    const { connection, asks } = supervisor(
      [
        { ok: false, refusal: 'server-too-old', status: 404 },
        { ok: true, target: target('m1', 1) },
      ],
      'wss://podium.example',
      'ws_1',
    )
    try {
      connection.start()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(59_000)
      expect(asks).toHaveLength(1)
      expect(Socket.all).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(asks).toHaveLength(2)
      expect(Socket.all).toHaveLength(1)
    } finally {
      connection.close()
    }
  })

  it('below the floor, the grant in the directory answer goes where the link frame would', async () => {
    const grant = {
      type: 'updateGrant' as const,
      grantId: 'grant-1',
      target: { version: '0.4.2', critical: false, artifacts: {} },
    }
    const { connection, onGrant } = supervisor([
      {
        ok: false,
        refusal: 'update-required',
        status: 426,
        error: 'daemon_update_required',
        body: { error: 'daemon_update_required', updateGrant: grant },
      },
    ])
    try {
      connection.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(Socket.all).toHaveLength(0)
      expect(onGrant).toHaveBeenCalledTimes(1)
      const [message, authority] = onGrant.mock.calls[0] ?? []
      expect(message).toEqual(grant)
      expect(authority).toMatchObject({ kind: 'coordinator', serverUrl: 'wss://podium.example' })
      expect(authority.isCurrent()).toBe(true)
      connection.close()
      expect(authority.isCurrent()).toBe(false)
    } finally {
      connection.close()
    }
  })

  /** What a successor's daemon waits for (POD-9188). */
  it('says whether a server ever accepted this machine, and else what the last try met', async () => {
    const { connection } = supervisor([
      { ok: false, refusal: 'unavailable', error: 'connect ECONNREFUSED' },
      { ok: true, target: target('m1', 1) },
      { ok: true, target: target('m1', 2) },
    ])
    try {
      expect(connection.linkState()).toEqual({ accepted: false })
      connection.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(connection.linkState()).toEqual({
        accepted: false,
        waiting: expect.stringContaining('connect ECONNREFUSED'),
      })
      await vi.advanceTimersByTimeAsync(2_000)
      const socket = Socket.all[0]!
      let hello: { v: number } | undefined
      socket.send = ((raw: string) => {
        hello = JSON.parse(raw)
      }) as typeof socket.send
      socket.readyState = 1
      socket.dispatchEvent(new Event('open'))
      expect(connection.linkState().accepted, 'an open socket is not an accepted hello').toBe(false)
      socket.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({ type: 'peerHelloOk', v: hello?.v, caps: [] }),
        }),
      )
      expect(connection.linkState()).toEqual({ accepted: true })
      // A link that drops afterwards has still proved the new version can reach its server.
      socket.end(1006, false)
      expect(connection.linkState().accepted).toBe(true)
    } finally {
      connection.close()
    }
  })

  it('names a refusal apart from a server that is away', async () => {
    const { connection } = supervisor([{ ok: true, target: target('m1', 1) }])
    try {
      connection.start()
      await vi.advanceTimersByTimeAsync(0)
      const socket = Socket.all[0]!
      socket.dispatchEvent(new Event('open'))
      socket.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'peerHelloRejected',
            reason: 'unsupported-version',
            message: 'too new',
          }),
        }),
      )
      expect(connection.linkState()).toEqual({
        accepted: false,
        refused: expect.stringContaining('too new'),
      })
    } finally {
      connection.close()
    }
  })
})

/**
 * The supervisor's half of POD-9199: the same rule as the daemon's link, with this link's own
 * probe. The config is the machine's, so the address and workspace are read again at every dial.
 */
describe('a machine that was offline during a move to Podium Cloud follows it', () => {
  const CLOUD = 'https://cloud.example'
  const key = mintUpdateSigningKey()
  const statement = signMoveStatement(key, {
    kind: 'hosted',
    movedTo: CLOUD,
    workspaceId: 'ws_hosted',
    at: '2026-12-22T09:00:00.000Z',
  })
  const moved = (body: Record<string, unknown> = {}): LiveResolution => ({
    ok: false,
    refusal: 'unavailable',
    status: 410,
    error: 'workspace-moved',
    body: {
      error: 'workspace-moved',
      movedTo: CLOUD,
      appUrl: 'https://app.example',
      workspaceId: 'ws_hosted',
      statement,
      ...body,
    },
  })
  const hosted = (n: number): LiveResolution => ({
    ok: true,
    target: { ...target('h1', n, `${CLOUD}/live/h1`), workspaceId: 'ws_hosted' },
  })
  const accept = (socket: Socket | undefined) => {
    socket?.dispatchEvent(new Event('open'))
    socket?.receive({ type: 'peerHelloOk', v: DAEMON_WIRE_VERSION, caps: [] })
  }

  function machine(
    answers: LiveResolution[],
    pin: string | undefined = key.publicKey,
    mode: 'daemon' | 'supervisor' = 'daemon',
  ) {
    const dir = mkdtempSync(join(tmpdir(), 'podium-supervisor-moved-'))
    dirs.push(dir)
    vi.stubEnv('PODIUM_STATE_DIR', dir)
    saveConfig({ mode, serverUrl: 'ws://old.example:7777' })
    const state = loadSupervisorState(dir)
    state.token = 'machine-token'
    if (pin) state.updatePubkey = pin
    saveSupervisorState(dir, state)
    return start(dir, answers)
  }

  /** The supervisor's process on a machine that has its config and credential. */
  function start(dir: string, answers: LiveResolution[]) {
    vi.useFakeTimers()
    Socket.all = []
    vi.stubGlobal('WebSocket', Socket)
    const state = loadSupervisorState(dir)
    const asks: LiveAsk[] = []
    const onGrant = vi.fn()
    const service = {
      policy: 'disabled' as const,
      state: 'stopped' as const,
      observedAt: new Date().toISOString(),
    }
    const connection = createMachineSupervisorConnection({
      stateDir: dir,
      state,
      serverUrl: () => loadConfig().serverUrl ?? '',
      workspaceId: () => loadConfig().workspaceId,
      build: { appVersion: 'test' },
      deliveryCaps: [],
      report: () => ({ server: service, agentExecution: service }),
      onGrant,
      liveDirectory: async (ask) => {
        asks.push(ask)
        const answer = answers.shift()
        if (!answer) throw new Error('the directory was asked more often than scripted')
        return answer
      },
    })
    return { connection, asks, onGrant, dir }
  }

  it.each([
    'daemon',
    'supervisor',
  ] as const)('proves itself at the new server, writes it and links there (mode %s)', async (mode) => {
    const { connection, asks } = machine([moved(), hosted(1), hosted(2)], key.publicKey, mode)
    try {
      connection.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(asks[1]).toMatchObject({
        serverUrl: 'wss://cloud.example',
        use: 'machine',
        workspace: 'ws_hosted',
      })
      expect(loadConfig().serverUrl).toBe('ws://old.example:7777')
      accept(Socket.all[0])
      await vi.advanceTimersByTimeAsync(0)
      expect(loadConfig()).toMatchObject({
        mode,
        serverUrl: 'wss://cloud.example',
        workspaceId: 'ws_hosted',
      })
      expect(Socket.all[1]?.url).toBe(
        'wss://cloud.example/live/h1/machine?workspace=ws_hosted&t=tok2',
      )
      accept(Socket.all[1])
      expect(connection.linkState()).toEqual({ accepted: true })
    } finally {
      connection.close()
    }
  })

  it.each([
    ['no statement', { statement: undefined }, key.publicKey, /no signed statement/],
    ['another key', {}, mintUpdateSigningKey().publicKey, /not signed by the update key/],
    ['no pinned key', {}, '', /has no update key/],
    ['another workspace in the answer', { workspaceId: 'ws_evil' }, key.publicKey, /differ/],
  ])('refuses %s: keeps the old address, says why, and asks again', async (_name, body, pin, reason) => {
    const { connection, asks } = machine([moved(body), moved(body)], pin)
    try {
      connection.start()
      await vi.advanceTimersByTimeAsync(0)
      const link = connection.linkState()
      expect(link.accepted).toBe(false)
      expect('waiting' in link ? link.waiting : undefined).toMatch(reason)
      await vi.advanceTimersByTimeAsync(500)
      expect(asks.map((ask) => ask.serverUrl)).toEqual([
        'ws://old.example:7777',
        'ws://old.example:7777',
      ])
      expect(Socket.all).toHaveLength(0)
      expect(loadConfig()).toMatchObject({ serverUrl: 'ws://old.example:7777' })
      expect(loadConfig().workspaceId).toBeUndefined()
    } finally {
      connection.close()
    }
  })

  it('refuses a new server that rejects its credential, and keeps its own registration', async () => {
    const { connection, dir } = machine([moved(), hosted(1), moved(), hosted(2), hosted(3)])
    try {
      const before = loadSupervisorState(dir)
      connection.start()
      await vi.advanceTimersByTimeAsync(0)
      Socket.all[0]?.dispatchEvent(new Event('open'))
      Socket.all[0]?.receive({ type: 'peerHelloRejected', reason: 'auth-failed' })
      await vi.advanceTimersByTimeAsync(0)
      expect(loadConfig()).toMatchObject({ serverUrl: 'ws://old.example:7777' })
      expect(loadSupervisorState(dir)).toEqual(before)
      await vi.advanceTimersByTimeAsync(500)
      accept(Socket.all[1])
      await vi.advanceTimersByTimeAsync(0)
      expect(loadConfig()).toMatchObject({ serverUrl: 'wss://cloud.example' })
    } finally {
      connection.close()
    }
  })

  it('below the new server floor it takes that server’s update grant, and has not moved yet', async () => {
    const grant = {
      type: 'updateGrant' as const,
      grantId: 'grant-1',
      target: { version: '0.4.2', critical: false, artifacts: {} },
    }
    const { connection, onGrant } = machine([
      moved(),
      {
        ok: false,
        refusal: 'update-required',
        status: 426,
        error: 'daemon_update_required',
        body: { error: 'daemon_update_required', updateGrant: grant },
      },
    ])
    try {
      connection.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(onGrant).toHaveBeenCalledTimes(1)
      const [message, authority] = onGrant.mock.calls[0] ?? []
      expect(message).toEqual(grant)
      expect(authority).toMatchObject({ kind: 'coordinator', serverUrl: 'wss://cloud.example' })
      expect(authority.isCurrent()).toBe(true)
      expect(loadConfig()).toMatchObject({ serverUrl: 'ws://old.example:7777' })
    } finally {
      connection.close()
    }
  })

  it.each([
    'daemon',
    'supervisor',
  ] as const)('follows a move to an own machine over plain http (mode %s)', async (mode) => {
    const to = 'http://192.0.2.10:18787'
    const own: LiveResolution = {
      ok: false,
      refusal: 'unavailable',
      status: 410,
      error: 'server-moved',
      body: {
        error: 'server-moved',
        movedTo: to,
        statement: signMoveStatement(key, {
          kind: 'machine',
          movedTo: to,
          at: '2026-12-22T09:00:00.000Z',
        }),
      },
    }
    const there = (n: number): LiveResolution => ({ ok: true, target: target('local', n, to) })
    const { connection, asks } = machine([own, there(1), there(2)], key.publicKey, mode)
    try {
      connection.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(asks[1]).toMatchObject({ serverUrl: 'ws://192.0.2.10:18787', use: 'machine' })
      expect(asks[1]?.workspace).toBeUndefined()
      accept(Socket.all[0])
      await vi.advanceTimersByTimeAsync(0)
      expect(loadConfig()).toMatchObject({ mode, serverUrl: 'ws://192.0.2.10:18787' })
      accept(Socket.all[1])
      expect(connection.linkState()).toEqual({ accepted: true })
    } finally {
      connection.close()
    }
  })

  it('does not write over an address set by hand while the new server was asked', async () => {
    const { connection } = machine([
      moved(),
      hosted(1),
      { ok: false, refusal: 'unavailable', error: 'ECONNREFUSED' },
    ])
    try {
      connection.start()
      await vi.advanceTimersByTimeAsync(0)
      saveConfig({ mode: 'daemon', serverUrl: 'wss://by-hand.example' })
      accept(Socket.all[0])
      await vi.advanceTimersByTimeAsync(0)
      expect(loadConfig().serverUrl).toBe('wss://by-hand.example')
    } finally {
      connection.close()
    }
  })

  /**
   * BELOW THE NEW SERVER'S FLOOR (POD-9199): the machine takes the update first and follows after
   * it. The update restarts the machine's processes, so what holds across it is on disk: the old
   * address, and the update's own journal.
   */
  describe('and is updated on the way', () => {
    const grant = {
      type: 'updateGrant' as const,
      grantId: 'grant-1',
      issuedAt: 1,
      target: { version: '2.0.0', critical: false, artifacts: {} },
    }
    const tooOld: LiveResolution = {
      ok: false,
      refusal: 'update-required',
      status: 426,
      error: 'daemon_update_required',
      body: { error: 'daemon_update_required', updateGrant: grant },
    }
    const OLD = { version: '1.0.0', digest: 'old' }
    const NEW = { version: '2.0.0', digest: 'new' }
    /** The machine's processes as release `running`: the link and the update executor. */
    const boot = (
      dir: string,
      running: typeof OLD,
      answers: LiveResolution[],
      prepare: MachineUpdateAdapter['prepare'] = async () => ({ digest: NEW.digest }),
    ) => {
      const restart = vi.fn(async () => 'handover-pending' as const)
      const executor = new MachineUpdateExecutor({
        runtimeDir: join(dir, 'runtime'),
        report: () => {},
        adapter: {
          runningVersion: () => running.version,
          runningDigest: () => running.digest,
          prepare,
          activate: async () => {},
          restart,
          discard: async () => {},
        },
      })
      const link = start(dir, answers)
      link.onGrant.mockImplementation((message, authority) => {
        void executor.accept(message, true, false, authority)
      })
      return { ...link, executor, restart }
    }
    const stopped = () => {
      const { dir, connection } = machine([])
      connection.close()
      return dir
    }
    const unmoved = () => expect(loadConfig()).toMatchObject({ serverUrl: 'ws://old.example:7777' })

    it('keeps the old address through the restart, and the new version follows', async () => {
      const dir = stopped()
      const before = boot(dir, OLD, [moved(), tooOld])
      before.connection.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(before.restart).toHaveBeenCalledTimes(1)
      expect(before.executor.snapshot()?.phase).toBe('restarting')
      unmoved()
      before.connection.close()

      const after = boot(dir, NEW, [moved(), hosted(1), hosted(2)])
      try {
        after.connection.start()
        await vi.advanceTimersByTimeAsync(0)
        accept(Socket.all[0])
        await vi.advanceTimersByTimeAsync(0)
        accept(Socket.all[1])
        expect(after.connection.linkState()).toEqual({ accepted: true })
        expect(loadConfig()).toMatchObject({ serverUrl: 'wss://cloud.example' })
        await after.executor.confirmBoot(true)
        expect(after.executor.snapshot()?.phase).toBe('current')
      } finally {
        after.connection.close()
      }
    })

    it('a failed download is tried again an hour later, on the same grant', async () => {
      const dir = stopped()
      const prepare = vi
        .fn<MachineUpdateAdapter['prepare']>()
        .mockRejectedValueOnce(new Error('download stalled'))
        .mockResolvedValue({ digest: NEW.digest })
      const answers = Array.from({ length: 200 }, (_, i) => (i % 2 === 0 ? moved() : tooOld))
      const link = boot(dir, OLD, answers, prepare)
      try {
        link.connection.start()
        await vi.advanceTimersByTimeAsync(0)
        expect(link.executor.snapshot()).toMatchObject({
          phase: 'rejected',
          detail: 'download stalled',
        })
        // It goes on asking, a minute apart, and does not download at each of those.
        const asked = link.asks.length
        await vi.advanceTimersByTimeAsync(RETRY_FAILED_GRANT_MS / 2)
        expect(link.asks.length).toBeGreaterThan(asked + 20)
        expect(prepare).toHaveBeenCalledTimes(1)
        unmoved()
        await vi.advanceTimersByTimeAsync(RETRY_FAILED_GRANT_MS / 2 + 60_000)
        expect(prepare).toHaveBeenCalledTimes(2)
        expect(link.restart).toHaveBeenCalledTimes(1)
      } finally {
        link.connection.close()
      }
    })

    it('an update that was rolled back leaves the old version asking, and it is tried again', async () => {
      const dir = stopped()
      const before = boot(dir, OLD, [moved(), tooOld])
      before.connection.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(before.executor.snapshot()?.phase).toBe('restarting')
      // The new version did not come up; the old one took the machine back and said so.
      before.executor.reportFailure({ reasonCode: 'handover-timeout', detail: 'rolled back' })
      before.connection.close()

      const answers = Array.from({ length: 200 }, (_, i) => (i % 2 === 0 ? moved() : tooOld))
      const after = boot(dir, OLD, answers)
      try {
        after.connection.start()
        await vi.advanceTimersByTimeAsync(0)
        expect(after.executor.snapshot()?.phase).toBe('stuck')
        expect(after.restart).not.toHaveBeenCalled()
        unmoved()
        await vi.advanceTimersByTimeAsync(RETRY_FAILED_GRANT_MS + 60_000)
        expect(after.restart).toHaveBeenCalledTimes(1)
        expect(after.executor.snapshot()?.phase).toBe('restarting')
        unmoved()
      } finally {
        after.connection.close()
      }
    })
  })
})
