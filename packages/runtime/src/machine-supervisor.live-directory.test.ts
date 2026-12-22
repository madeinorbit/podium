/**
 * THE MACHINE LINK ASKS THE LIVE DIRECTORY (POD-9105 sections 6 and 11; POD-9107).
 *
 * The supervisor's `/machine` dial resolves first, with this machine's own proof, and follows the
 * wait/avoid table. The directory is a stub; the socket is a stub that records where it went.
 */
import { mkdtempSync, rmSync } from 'node:fs'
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
import { createMachineCredential } from './machine-credential'
import {
  createMachineSupervisorConnection,
  loadSupervisorState,
  saveSupervisorState,
} from './machine-supervisor'
import type { LiveAsk, LiveResolution, LiveTarget } from './workspace-target'

const dirs: string[] = []
afterEach(() => {
  vi.unstubAllGlobals()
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
