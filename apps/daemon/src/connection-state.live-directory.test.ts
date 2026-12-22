/**
 * THE DAEMON HALF OF THE LIVE DIRECTORY (POD-9105, design sections 6 and 11; POD-9107).
 *
 * The directory is stubbed: each test scripts its answers and reads what the link asked. Covered:
 * resolve before every dial, the dial address, the wait/avoid table, and the daemon halves of
 * acceptance 2 (refused 4504), 4 (a deploy that replaces the holder) and 10 (self-hosted).
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addSink, createRingBufferSink } from '@podium/logger'
import { asMachineId, asSessionId } from '@podium/model'
import {
  CONNECT_TOKEN_INVALID,
  DAEMON_WIRE_VERSION,
  MIN_DAEMON_WIRE_VERSION,
  type PeerHelloReply,
  WORKSPACE_HELD_ELSEWHERE_CLOSE,
  WORKSPACE_MOVED_CLOSE,
} from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { loadConfig, saveConfig } from '@podium/runtime/config'
import { applyServerMoveToWorkspace } from '@podium/runtime/setup'
import { mintUpdateSigningKey, signMoveStatement } from '@podium/runtime/update-signing-key'
import type { LiveAsk, LiveResolution, LiveTarget } from '@podium/runtime/workspace-target'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RawData } from 'ws'
import { buildReport } from './build-report'
import { createDaemonConnection } from './connection-state'
import type { ReconnectTimers } from './daemon-options'
import { releaseTestReportStores, testReportStore } from './fixtures/report-store'
import { createQueueDrainOutbox } from './queue-drain-outbox'
import { createRuntimeEventOutbox } from './runtime-event-outbox'

const roots: string[] = []
afterEach(() => {
  releaseTestReportStores()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const temp = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'podium-live-directory-'))
  roots.push(root)
  return root
}

const WIRE = { v: DAEMON_WIRE_VERSION, vmin: MIN_DAEMON_WIRE_VERSION }

const ok: PeerHelloReply = { type: 'peerHelloOk', v: DAEMON_WIRE_VERSION, caps: [], name: 'box' }

class FakeSocket extends EventEmitter {
  readyState = 1
  sent: string[] = []
  constructor(readonly url: string) {
    super()
  }
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.finish()
  }
  terminate(): void {
    this.finish()
  }
  private finish(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.emit('close')
  }
  message(value: PeerHelloReply): void {
    this.emit('message', Buffer.from(JSON.stringify(value)) as RawData)
  }
  /** A refused upgrade, as Node `ws` reports it. */
  refuse(statusCode: number, error?: string): void {
    const response = Object.assign(new EventEmitter(), { statusCode, setEncoding: vi.fn() })
    this.emit('unexpected-response', {}, response)
    if (error !== undefined) response.emit('data', JSON.stringify({ error }))
    response.emit('end')
  }
}

type Timer = { fn: () => void; ms: number; cleared: boolean }
function timerHarness() {
  const scheduled: Timer[] = []
  const timers: ReconnectTimers = {
    setTimeout: (fn: () => void, ms: number) => {
      const timer = { fn, ms, cleared: false }
      scheduled.push(timer)
      return timer
    },
    clearTimeout: (handle: unknown) => {
      ;(handle as Timer).cleared = true
    },
  }
  // The link's own open and acknowledgement deadlines are 10 s; a redial is shorter.
  const redial = (): Timer | undefined =>
    scheduled.find((timer) => !timer.cleared && timer.ms < 10_000)
  const runRedial = (ms?: number): number => {
    const timer =
      ms === undefined
        ? redial()
        : scheduled.find((candidate) => !candidate.cleared && candidate.ms === ms)
    if (!timer) throw new Error('no redial is armed')
    timer.cleared = true
    timer.fn()
    return timer.ms
  }
  return { timers, redial, runRedial }
}

const target = (slot: string, n: number, base = `http://server/live/${slot}`): LiveTarget => ({
  workspaceId: 'ws_1',
  slot,
  base,
  token: `tok${n}`,
  expiresInMs: 60_000,
})

function link(
  answers: LiveResolution[],
  options: {
    workspaceId?: string
    random?: () => number
    reportDir?: string
    updatePubkey?: string
    locatorFetch?: typeof fetch
  } = {},
) {
  const harness = timerHarness()
  const sockets: FakeSocket[] = []
  const asks: LiveAsk[] = []
  const store = testReportStore(options.reportDir ?? temp())
  const runtimeEventOutbox = createRuntimeEventOutbox(store)
  const sent: DaemonMessage[] = []
  const onItemsHeld = vi.fn()
  const onConnected = vi.fn()
  const receiveApplicationFrame = vi.fn()
  const state = createDaemonConnection({
    options: {
      serverUrl: 'ws://server',
      identityDir: temp(),
      reconnectTimers: harness.timers,
      ...(options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId }),
    },
    build: buildReport(process.env, undefined),
    machineId: asMachineId('11111111-1111-4111-8111-111111111111'),
    identity: {
      token: 'token',
      ...(options.updatePubkey === undefined ? {} : { updatePubkey: options.updatePubkey }),
    },
    receiveApplicationFrame,
    sendApplicationFrame: (_socket, message) => {
      sent.push(message)
      return true
    },
    queueDrainOutbox: createQueueDrainOutbox(store),
    runtimeEventOutbox,
    onItemsHeld,
    onConnected,
    onTerminal: vi.fn(),
    random: options.random ?? (() => 0.25),
    ...(options.locatorFetch === undefined ? {} : { locatorFetch: options.locatorFetch }),
    openSocket: (url) => {
      const socket = new FakeSocket(url)
      sockets.push(socket)
      return socket as never
    },
    resolveLive: async (ask) => {
      asks.push(ask)
      const answer = answers.shift()
      if (!answer) throw new Error('the directory was asked more often than scripted')
      return answer
    },
  })
  return {
    state,
    sockets,
    asks,
    onConnected,
    receiveApplicationFrame,
    runtimeEventOutbox,
    sent,
    onItemsHeld,
    ...harness,
  }
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe('the daemon asks the live directory before every dial', () => {
  it('dials the answer base with the id and the token, and never reuses one', async () => {
    const { state, sockets, asks, runRedial } = link(
      [
        { ok: true, target: target('m1', 1) },
        { ok: true, target: target('m1', 2) },
      ],
      { workspaceId: 'ws_1' },
    )
    try {
      void state.start()
      expect(sockets).toHaveLength(0)
      await settle()
      expect(asks).toEqual([
        { serverUrl: 'ws://server', use: 'daemon', workspace: 'ws_1', wire: WIRE },
      ])
      expect(sockets[0]?.url).toBe('ws://server/live/m1/daemon?workspace=ws_1&t=tok1')
      sockets[0]?.emit('open')
      await settle()
      sockets[0]?.message(ok)
      expect(state.state).toBe('connected')
      sockets[0]?.emit('close', 1006)
      runRedial()
      await settle()
      expect(asks).toHaveLength(2)
      expect(asks[1]?.avoid).toBeUndefined()
      expect(sockets[1]?.url).toContain('t=tok2')
    } finally {
      await state.close()
    }
  })

  it('acceptance 2: refused 4504, it is on the holder within two resolves', async () => {
    const { state, sockets, asks, runRedial, onConnected } = link(
      [
        { ok: true, target: target('m1', 1) },
        { ok: true, target: target('m2', 2) },
      ],
      { workspaceId: 'ws_1' },
    )
    try {
      void state.start()
      await settle()
      sockets[0]?.emit('open')
      await settle()
      sockets[0]?.emit('close', WORKSPACE_HELD_ELSEWHERE_CLOSE.code)
      expect(runRedial()).toBe(0)
      await settle()
      expect(asks[1]?.avoid).toBeUndefined()
      expect(sockets[1]?.url).toContain('/live/m2/daemon')
      sockets[1]?.emit('open')
      await settle()
      sockets[1]?.message(ok)
      expect(state.state).toBe('connected')
      expect(onConnected).toHaveBeenCalledTimes(1)
    } finally {
      await state.close()
    }
  })

  it('a dial that fails before its socket opens avoids that slot, after the ordinary backoff', async () => {
    const { state, sockets, asks, runRedial } = link(
      [
        { ok: true, target: target('m1', 1) },
        { ok: true, target: target('m2', 2) },
        { ok: true, target: target('m3', 3) },
      ],
      { workspaceId: 'ws_1' },
    )
    try {
      void state.start()
      await settle()
      sockets[0]?.emit('close', 1006)
      expect(runRedial()).toBeGreaterThan(0)
      await settle()
      expect(asks[1]?.avoid).toBe('m1')
      // A 502 from the front ends the attempt at once and avoids the slot too.
      sockets[1]?.refuse(502)
      expect(runRedial()).toBeGreaterThan(0)
      await settle()
      expect(asks[2]?.avoid).toBe('m2')
      expect(sockets[2]?.url).toContain('/live/m3/daemon')
    } finally {
      await state.close()
    }
  })

  it('a refused token redials at once once, then backs off, without avoid', async () => {
    const answers = [1, 2, 3].map((n) => ({ ok: true as const, target: target('m1', n) }))
    const { state, sockets, asks, runRedial } = link(answers, { workspaceId: 'ws_1' })
    try {
      void state.start()
      await settle()
      sockets[0]?.refuse(401, CONNECT_TOKEN_INVALID)
      expect(runRedial()).toBe(0)
      await settle()
      expect(asks[1]?.avoid).toBeUndefined()
      sockets[1]?.refuse(401, CONNECT_TOKEN_INVALID)
      expect(runRedial()).toBeGreaterThan(0)
      await settle()
      expect(asks[2]?.avoid).toBeUndefined()
    } finally {
      await state.close()
    }
  })

  it('acceptance 4: a deploy moves the holder; it spreads, asks again and connects again', async () => {
    const { state, sockets, asks, runRedial, onConnected } = link(
      [
        { ok: true, target: target('m1', 1) },
        { ok: true, target: target('m3', 2) },
      ],
      { workspaceId: 'ws_1', random: () => 0.25 },
    )
    try {
      void state.start()
      await settle()
      sockets[0]?.emit('open')
      await settle()
      sockets[0]?.message(ok)
      sockets[0]?.emit('close', WORKSPACE_MOVED_CLOSE.code, Buffer.from('workspace_moved'))
      // 0.25 of the 2 s spread.
      expect(runRedial()).toBe(500)
      await settle()
      expect(asks[1]?.avoid).toBeUndefined()
      expect(sockets[1]?.url).toContain('/live/m3/daemon')
      sockets[1]?.emit('open')
      await settle()
      sockets[1]?.message(ok)
      // Resume is today's reconnect: the link is established again and the host told so.
      expect(state.state).toBe('connected')
      expect(onConnected).toHaveBeenCalledTimes(2)
    } finally {
      await state.close()
    }
  })

  it('4503 workspace_loading takes the ordinary backoff', async () => {
    const { state, sockets, runRedial } = link(
      [
        { ok: true, target: target('m1', 1) },
        { ok: true, target: target('m1', 2) },
      ],
      { workspaceId: 'ws_1', random: () => 0 },
    )
    try {
      void state.start()
      await settle()
      sockets[0]?.emit('open')
      await settle()
      sockets[0]?.emit('close', WORKSPACE_MOVED_CLOSE.code, Buffer.from('workspace_loading'))
      expect(runRedial()).toBe(500)
    } finally {
      await state.close()
    }
  })

  it('acceptance 10: a self-hosted server answers its own origin; the dial has no slot path', async () => {
    const { state, sockets, asks } = link([
      { ok: true, target: target('local', 1, 'http://server') },
    ])
    try {
      void state.start()
      await settle()
      expect(asks).toEqual([{ serverUrl: 'ws://server', use: 'daemon', wire: WIRE }])
      expect(sockets[0]?.url).toBe('ws://server/daemon?workspace=ws_1&t=tok1')
    } finally {
      await state.close()
    }
  })

  it('the directory saying the workspace was deleted ends the link as its close would', async () => {
    const { state, sockets, redial } = link(
      [{ ok: false, refusal: 'deleted', status: 410, error: 'workspace_deleted' }],
      { workspaceId: 'ws_1' },
    )
    try {
      void state.start()
      await settle()
      expect(sockets).toHaveLength(0)
      expect(state.state).toBe('deleted')
      expect(redial()).toBeUndefined()
    } finally {
      await state.close()
    }
  })

  it('an unreachable directory backs off and asks again', async () => {
    const { state, sockets, asks, runRedial } = link(
      [
        { ok: false, refusal: 'unavailable', error: 'ECONNREFUSED' },
        { ok: true, target: target('m1', 1) },
      ],
      { workspaceId: 'ws_1' },
    )
    try {
      void state.start()
      await settle()
      expect(sockets).toHaveLength(0)
      expect(state.state).toBe('backoff')
      expect(runRedial()).toBeGreaterThan(0)
      await settle()
      expect(asks).toHaveLength(2)
      expect(sockets).toHaveLength(1)
    } finally {
      await state.close()
    }
  })

  it("the desktop stream's attach asks the directory for its own use", async () => {
    const { state, asks } = link(
      [
        { ok: true, target: target('m1', 1) },
        { ok: true, target: target('m1', 2) },
      ],
      { workspaceId: 'ws_1' },
    )
    try {
      void state.start()
      await settle()
      const url = await state.liveEndpoint('/desktop-stream/attach', 'desktop-stream')
      expect(asks[1]).toEqual({
        serverUrl: 'ws://server',
        use: 'desktop-stream',
        workspace: 'ws_1',
        wire: WIRE,
      })
      expect(url).toBe('ws://server/live/m1/desktop-stream/attach?workspace=ws_1&t=tok2')
    } finally {
      await state.close()
    }
  })

  it('acceptance 9: below the floor, the grant in the directory answer goes to the host as the link frame', async () => {
    const grant = {
      type: 'updateGrant' as const,
      grantId: 'grant-1',
      target: { version: '0.4.2', critical: false, artifacts: {} },
    }
    const { state, sockets, receiveApplicationFrame, redial } = link(
      [
        {
          ok: false,
          refusal: 'update-required',
          status: 426,
          error: 'daemon_update_required',
          body: { error: 'daemon_update_required', updateGrant: grant },
        },
      ],
      { workspaceId: 'ws_1' },
    )
    try {
      void state.start()
      await settle()
      expect(sockets).toHaveLength(0)
      expect(receiveApplicationFrame).toHaveBeenCalledTimes(1)
      const frame = receiveApplicationFrame.mock.calls[0]?.[0] as Buffer
      expect(JSON.parse(frame.toString())).toEqual(grant)
      // No live link opens; the link asks again later, by when the update has restarted it.
      expect(state.state).toBe('backoff')
      expect(redial()?.ms).toBeGreaterThan(0)
    } finally {
      await state.close()
    }
  })

  it('below the floor with no grant, nothing reaches the host and the link backs off', async () => {
    const { state, receiveApplicationFrame } = link(
      [{ ok: false, refusal: 'update-required', status: 426, body: { error: 'x' } }],
      { workspaceId: 'ws_1' },
    )
    try {
      void state.start()
      await settle()
      expect(receiveApplicationFrame).not.toHaveBeenCalled()
      expect(state.state).toBe('backoff')
    } finally {
      await state.close()
    }
  })

  it('a self-hosted server from before the directory gets the plain dial, until it has one', async () => {
    const { state, sockets, asks, runRedial, onConnected } = link([
      { ok: false, refusal: 'server-too-old', status: 404 },
      { ok: true, target: target('local', 1, 'http://server') },
    ])
    try {
      void state.start()
      await settle()
      expect(sockets.map((socket) => socket.url)).toEqual(['ws://server/daemon'])
      sockets[0]?.emit('open')
      await settle()
      sockets[0]?.message({ ...ok, v: 4 })
      expect(state.state).toBe('connected')
      // The server restarts into the release that has the directory: the ordinary first redial
      // finds it, with the same daemon and no minute's wait.
      sockets[0]?.emit('close', 1006)
      expect(runRedial()).toBeLessThan(2_000)
      await settle()
      expect(asks).toHaveLength(2)
      expect(asks[1]?.avoid).toBeUndefined()
      expect(sockets[1]?.url).toBe('ws://server/daemon?workspace=ws_1&t=tok1')
      sockets[1]?.emit('open')
      await settle()
      sockets[1]?.message(ok)
      expect(state.state).toBe('connected')
      expect(onConnected).toHaveBeenCalledTimes(2)
    } finally {
      await state.close()
    }
  })

  it("the desktop stream's attach to a server from before the directory is the plain address", async () => {
    const { state } = link([
      { ok: false, refusal: 'server-too-old', status: 404 },
      { ok: false, refusal: 'server-too-old', status: 404 },
    ])
    try {
      void state.start()
      await settle()
      expect(await state.liveEndpoint('/desktop-stream/attach', 'desktop-stream')).toBe(
        'ws://server/desktop-stream/attach',
      )
    } finally {
      await state.close()
    }
  })

  it('a hosted server without the directory: no plain dial, asked again every minute', async () => {
    const { state, sockets, asks, redial, runRedial } = link(
      [
        { ok: false, refusal: 'server-too-old', status: 404 },
        { ok: true, target: target('local', 1, 'http://server') },
      ],
      { workspaceId: 'ws_1' },
    )
    try {
      void state.start()
      await settle()
      expect(sockets).toHaveLength(0)
      expect(state.state).toBe('backoff')
      expect(redial()).toBeUndefined()
      expect(runMinute()).toBe(60_000)
      await settle()
      expect(asks).toHaveLength(2)
      expect(sockets[0]?.url).toBe('ws://server/daemon?workspace=ws_1&t=tok1')
    } finally {
      await state.close()
    }
    function runMinute(): number {
      return runRedial(60_000)
    }
  })
})

describe('a move to Podium Cloud switches the workspace the daemon serves', () => {
  it('names the hosted workspace after the endpoint commit, without a restart (POD-9045)', async () => {
    // The box joined a self-hosted server: no workspace in its config or its start.
    vi.stubEnv('PODIUM_STATE_DIR', temp())
    saveConfig({ mode: 'daemon', serverUrl: 'ws://server' })
    const { state, sockets, asks } = link([
      { ok: true, target: target('m1', 1) },
      {
        ok: true,
        target: { ...target('h1', 2, 'https://cloud.example/live/h1'), workspaceId: 'ws_hosted' },
      },
    ])
    try {
      void state.start()
      await settle()
      sockets[0]?.emit('open')
      await settle()
      sockets[0]?.message(ok)
      expect(state.state).toBe('connected')
      expect(state.workspaceId).toBeUndefined()

      state.quiesceEndpoint('tr_1')
      const committed = state.prepareEndpointCommit('tr_1', 'https://cloud.example', 'ws_hosted')
      await settle()
      // The promoted address is proven with the hosted workspace's own directory answer.
      expect(asks[1]).toMatchObject({ workspace: 'ws_hosted', use: 'daemon' })
      sockets[1]?.emit('open')
      await settle()
      sockets[1]?.message(ok)
      await committed

      expect(state.workspaceId).toBe('ws_hosted')
      expect(loadConfig()).toMatchObject({ workspaceId: 'ws_hosted' })
    } finally {
      await state.close()
      vi.unstubAllEnvs()
    }
  })
})

/**
 * A machine that was offline while its server moved to Podium Cloud (POD-9199): the old address
 * answers `workspace-moved` with the move statement the old server signed. The daemon follows only
 * a statement its own pinned update key signed, and only once the new server took its credential.
 */
describe('a machine that was offline during a move to Podium Cloud follows it', () => {
  /** Following asks the directory, proves and writes: more steps than one dial's. */
  const settle = async () => await new Promise<void>((resolve) => setTimeout(resolve, 0))
  const CLOUD = 'https://cloud.example'
  const key = mintUpdateSigningKey()
  const facts = {
    kind: 'hosted' as const,
    movedTo: CLOUD,
    workspaceId: 'ws_hosted',
    at: '2026-12-22T09:00:00.000Z',
  }
  const statement = signMoveStatement(key, facts)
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
  const turn: DaemonMessage = {
    type: 'runtimeEvent',
    deliveryId: 'kept',
    sessionId: asSessionId('s1'),
    event: {
      at: '2026-12-22T09:00:00.000Z',
      provenance: 'live',
      observerGeneration: 1,
      turnEpoch: 1,
      cursor: { segmentId: 'segment', components: { seq: 1 } },
      t: 'turn',
      ev: { ev: 'completed', turnEpoch: 1, verdict: 'done' },
    },
  }
  const warnings = () => {
    const sink = createRingBufferSink()
    const remove = addSink(sink)
    return {
      remove,
      refusals: () =>
        sink
          .snapshot()
          .filter((record) => record.level === 'warn' && /says the server moved/.test(record.msg))
          .map((record) => String((record as { reason?: unknown }).reason)),
    }
  }
  beforeEach(() => {
    vi.stubEnv('PODIUM_STATE_DIR', temp())
    saveConfig({ mode: 'daemon', serverUrl: 'ws://server' })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('proves itself at the new server, writes it, and sends there what it kept', async () => {
    const l = link([moved(), hosted(1), hosted(2)], { updatePubkey: key.publicKey })
    try {
      l.state.send(turn)
      void l.state.start()
      await settle()
      expect(l.asks[1]).toMatchObject({ serverUrl: 'wss://cloud.example', workspace: 'ws_hosted' })
      // Nothing is written before the new server took this machine's credential.
      expect(loadConfig().serverUrl).toBe('ws://server')
      l.sockets[0]?.emit('open')
      await settle()
      l.sockets[0]?.message(ok)
      await settle()
      expect(loadConfig()).toMatchObject({
        serverUrl: 'wss://cloud.example',
        workspaceId: 'ws_hosted',
      })
      expect(l.state.workspaceId).toBe('ws_hosted')
      expect(l.sockets[1]?.url).toBe(
        'wss://cloud.example/live/h1/daemon?workspace=ws_hosted&t=tok2',
      )
      l.sockets[1]?.emit('open')
      await settle()
      l.sockets[1]?.message(ok)
      expect(l.state.state).toBe('connected')
      expect(l.state.serverUrl).toBe('wss://cloud.example')
      expect(l.sent).toEqual([turn])
    } finally {
      await l.state.close()
    }
  })

  const plain = signMoveStatement(key, { ...facts, movedTo: 'http://cloud.example' })
  it.each([
    ['no statement', { statement: undefined }, key.publicKey, /no signed statement/],
    ['another key', {}, mintUpdateSigningKey().publicKey, /not signed by the update key/],
    ['no pinned key', {}, undefined, /has no update key/],
    ['another address in the answer', { movedTo: 'https://evil.example' }, key.publicKey, /differ/],
    ['another workspace in the answer', { workspaceId: 'ws_evil' }, key.publicKey, /differ/],
    [
      'a changed statement',
      {
        movedTo: 'https://evil.example',
        statement: { ...statement, movedTo: 'https://evil.example' },
      },
      key.publicKey,
      /not signed by the update key/,
    ],
    [
      'a plain address',
      { movedTo: 'http://cloud.example', statement: plain },
      key.publicKey,
      /https/,
    ],
  ])('refuses %s: keeps the old address, says why once, and asks again', async (_name, body, pin, reason) => {
    const log = warnings()
    const l = link([moved(body), moved(body)], pin === undefined ? {} : { updatePubkey: pin })
    try {
      void l.state.start()
      await settle()
      expect(l.sockets).toHaveLength(0)
      expect(l.state.state).toBe('backoff')
      const first = l.runRedial()
      expect(first).toBeGreaterThan(0)
      await settle()
      expect(l.asks.map((ask) => ask.serverUrl)).toEqual(['ws://server', 'ws://server'])
      expect(l.redial()?.ms).toBeGreaterThan(first)
      expect(loadConfig()).toMatchObject({ serverUrl: 'ws://server' })
      expect(loadConfig().workspaceId).toBeUndefined()
      expect(log.refusals()).toHaveLength(1)
      expect(log.refusals()[0]).toMatch(reason)
    } finally {
      log.remove()
      await l.state.close()
    }
  })

  it('refuses while the new server does not take its credential, and follows once it does', async () => {
    const log = warnings()
    const notFound: LiveResolution = {
      ok: false,
      refusal: 'not-found',
      status: 404,
      error: 'workspace_not_found',
    }
    const l = link([moved(), notFound, moved(), hosted(1), hosted(2)], {
      updatePubkey: key.publicKey,
    })
    try {
      void l.state.start()
      await settle()
      expect(l.state.state).toBe('backoff')
      expect(loadConfig()).toMatchObject({ serverUrl: 'ws://server' })
      expect(log.refusals()).toHaveLength(1)
      expect(log.refusals()[0]).toMatch(/did not accept this machine/)
      l.runRedial()
      await settle()
      l.sockets[0]?.emit('open')
      await settle()
      l.sockets[0]?.message(ok)
      await settle()
      expect(loadConfig()).toMatchObject({ serverUrl: 'wss://cloud.example' })
    } finally {
      log.remove()
      await l.state.close()
    }
  })

  it('below the new server floor it takes the update grant, and does not move before it is updated', async () => {
    const grant = {
      type: 'updateGrant' as const,
      grantId: 'grant-1',
      target: { version: '0.4.2', critical: false, artifacts: {} },
    }
    const log = warnings()
    const l = link(
      [
        moved(),
        {
          ok: false,
          refusal: 'update-required',
          status: 426,
          error: 'daemon_update_required',
          body: { error: 'daemon_update_required', updateGrant: grant },
        },
      ],
      { updatePubkey: key.publicKey },
    )
    try {
      void l.state.start()
      await settle()
      const frame = l.receiveApplicationFrame.mock.calls[0]?.[0] as Buffer
      expect(JSON.parse(frame.toString())).toEqual(grant)
      expect(loadConfig()).toMatchObject({ serverUrl: 'ws://server' })
      expect(log.refusals()[0]).toMatch(/too old/)
    } finally {
      log.remove()
      await l.state.close()
    }
  })

  /** The answer of an old address after a move to an own machine: another kind, no workspace. */
  const ownMoved = (to: string, body: Record<string, unknown> = {}): LiveResolution => ({
    ok: false,
    refusal: 'unavailable',
    status: 410,
    error: 'server-moved',
    body: {
      error: 'server-moved',
      movedTo: to,
      statement: signMoveStatement(key, { kind: 'machine', movedTo: to, at: facts.at }),
      ...body,
    },
  })
  const at = (n: number, base: string): LiveResolution => ({
    ok: true,
    target: target('local', n, base),
  })

  it('follows a move to an own machine too, over plain http, and names no workspace', async () => {
    const l = link(
      [ownMoved('http://new:7777'), at(1, 'http://new:7777'), at(2, 'http://new:7777')],
      { updatePubkey: key.publicKey },
    )
    try {
      l.state.send(turn)
      void l.state.start()
      await settle()
      l.sockets[0]?.emit('open')
      await settle()
      l.sockets[0]?.message(ok)
      await settle()
      expect(loadConfig()).toMatchObject({ mode: 'daemon', serverUrl: 'ws://new:7777' })
      expect(loadConfig().workspaceId).toBeUndefined()
      expect(loadConfig().desktopMoveSource).toBeUndefined()
      l.sockets[1]?.emit('open')
      await settle()
      l.sockets[1]?.message(ok)
      expect(l.state.state).toBe('connected')
      expect(l.sent).toEqual([turn])
    } finally {
      await l.state.close()
    }
  })

  it('follows a server that moved twice, through both old addresses', async () => {
    const l = link([ownMoved('http://second:7777'), moved(), hosted(1), hosted(2)], {
      updatePubkey: key.publicKey,
    })
    try {
      void l.state.start()
      await settle()
      expect(l.asks.map((ask) => ask.serverUrl)).toEqual([
        'ws://server',
        'ws://second:7777',
        'wss://cloud.example',
      ])
      l.sockets[0]?.emit('open')
      await settle()
      l.sockets[0]?.message(ok)
      await settle()
      expect(loadConfig()).toMatchObject({
        serverUrl: 'wss://cloud.example',
        workspaceId: 'ws_hosted',
      })
    } finally {
      await l.state.close()
    }
  })

  it.each([
    ['a hosted statement in an own-machine answer', ownMoved(CLOUD, { statement }), /differ/],
    [
      'an own-machine statement in a hosted answer',
      moved({
        statement: signMoveStatement(key, { kind: 'machine', movedTo: CLOUD, at: facts.at }),
      }),
      /differ/,
    ],
    ['an old address that names itself', ownMoved('http://server'), /leads back/],
  ])('refuses %s', async (_name, answer, reason) => {
    const log = warnings()
    const l = link([answer], { updatePubkey: key.publicKey })
    try {
      void l.state.start()
      await settle()
      expect(l.sockets).toHaveLength(0)
      expect(loadConfig()).toMatchObject({ serverUrl: 'ws://server' })
      expect(log.refusals()[0]).toMatch(reason)
    } finally {
      log.remove()
      await l.state.close()
    }
  })

  /** Podium Connect stays the other way to the new server: either may win, neither undoes it. */
  describe('beside Podium Connect', () => {
    const identity = {
      installationId: `pdm_${'a'.repeat(43)}`,
      installationPublicKey: `ed25519:${'b'.repeat(43)}`,
    }
    /** Connect names `url`, whose `/version` states this installation. */
    const calls: string[] = []
    const connect = (url: string, held?: Promise<void>) =>
      (async (input: RequestInfo | URL) => {
        const asked = String(input)
        calls.push(asked)
        if (asked.includes('/v1/installations/')) {
          await held
          return Response.json({
            generation: 1,
            issuedAt: facts.at,
            expiresAt: null,
            endpoints: [{ url, priority: 1 }],
          })
        }
        return asked === `${url}/version`
          ? Response.json(identity)
          : new Response('', { status: 404 })
      }) as typeof fetch
    beforeEach(() => {
      saveConfig({ mode: 'daemon', serverUrl: 'ws://server', ...identity })
      // The found server is asked where its app lives: no network here.
      vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        calls.push(`app address: ${String(input)}`)
        throw new Error('no network')
      })
    })
    afterEach(() => {
      vi.unstubAllGlobals()
      calls.length = 0
    })

    it('Connect finds the server when the notice cannot be followed', async () => {
      const found: LiveResolution = { ok: false, refusal: 'unavailable', error: 'ECONNREFUSED' }
      const l = link([ownMoved('http://new:7777', { statement: undefined }), found, found, found], {
        updatePubkey: key.publicKey,
        locatorFetch: connect('https://found.example'),
      })
      try {
        void l.state.start()
        await vi.waitFor(() => expect(loadConfig().serverUrl).toBe('wss://found.example'))
        await vi.waitFor(() => expect(l.asks.at(-1)?.serverUrl).toBe('wss://found.example'))
      } finally {
        await l.state.close()
      }
    })

    it('a late answer of Connect does not undo the move the machine followed', async () => {
      let release: () => void = () => {}
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const l = link(
        [
          { ok: false, refusal: 'unavailable', error: 'ECONNREFUSED' },
          ownMoved('http://new:7777'),
          at(1, 'http://new:7777'),
          at(2, 'http://new:7777'),
        ],
        { updatePubkey: key.publicKey, locatorFetch: connect('https://stale.example', held) },
      )
      try {
        void l.state.start()
        await settle()
        l.runRedial()
        await settle()
        l.sockets[0]?.emit('open')
        await settle()
        l.sockets[0]?.message(ok)
        await settle()
        expect(loadConfig().serverUrl).toBe('ws://new:7777')
        release()
        // Connect's server passed its check and was about to be written.
        await vi.waitFor(() => expect(calls.at(-1)).toMatch(/^app address: https:..stale.example/))
        for (let i = 0; i < 5; i++) await settle()
        expect(loadConfig().serverUrl).toBe('ws://new:7777')
        expect(l.state.serverUrl).toBe('ws://new:7777')
      } finally {
        await l.state.close()
      }
    })
  })

  it('takes the address its supervisor wrote, without a statement of its own', async () => {
    const l = link([{ ok: false, refusal: 'unavailable', error: 'ECONNREFUSED' }, hosted(1)], {
      updatePubkey: key.publicKey,
    })
    try {
      void l.state.start()
      await settle()
      applyServerMoveToWorkspace(CLOUD, 'ws_hosted')
      l.runRedial()
      await settle()
      expect(l.asks[1]).toMatchObject({ serverUrl: 'wss://cloud.example', workspace: 'ws_hosted' })
      expect(l.state.workspaceId).toBe('ws_hosted')
    } finally {
      await l.state.close()
    }
  })

  it('leaves an address written with a new pairing to the restart that spends its code', async () => {
    const l = link([{ ok: false, refusal: 'unavailable', error: 'ECONNREFUSED' }, moved()], {
      updatePubkey: key.publicKey,
    })
    try {
      void l.state.start()
      await settle()
      saveConfig({ mode: 'daemon', serverUrl: 'wss://other.example', pairCode: 'code' })
      l.runRedial()
      await settle()
      // It still dials the address it started with, and a move named there writes nothing over it.
      expect(l.asks.map((ask) => ask.serverUrl)).toEqual(['ws://server', 'ws://server'])
      expect(loadConfig()).toMatchObject({ serverUrl: 'wss://other.example', pairCode: 'code' })
    } finally {
      await l.state.close()
    }
  })
})

/**
 * A server from before wire 5 confirms a finished chat item but stores it without the parts it
 * does not know (a tool's output, a picture's place, thinking), and the confirmation would delete
 * the only full copy (POD-9187). So the daemon keeps finished items until the server is newer.
 */
describe('finished chat items and a server that would shorten them', () => {
  const session = asSessionId('s1')
  const envelope = (seq: number) => ({
    at: '2026-12-22T09:00:00.000Z',
    provenance: 'live' as const,
    observerGeneration: 1,
    turnEpoch: 1,
    cursor: { segmentId: 'segment', components: { seq } },
  })
  const item = (deliveryId: string, seq: number): DaemonMessage => ({
    type: 'runtimeEvent',
    deliveryId,
    sessionId: session,
    event: {
      ...envelope(seq),
      t: 'item',
      item: { kind: 'complete', item: { id: deliveryId, role: 'assistant', text: deliveryId } },
    },
  })
  const turn = (deliveryId: string, seq: number): DaemonMessage => ({
    type: 'runtimeEvent',
    deliveryId,
    sessionId: session,
    event: { ...envelope(seq), t: 'turn', ev: { ev: 'completed', turnEpoch: 1, verdict: 'done' } },
  })
  const fragment = (itemId: string, thinking?: { startedAt: string }): DaemonMessage => ({
    type: 'runtimeFineEvent',
    sessionId: session,
    event: {
      ...envelope(9),
      t: 'item',
      item: { kind: 'delta', itemId, offset: 0, textDelta: 'x', ...(thinking ? { thinking } : {}) },
    },
  })
  const thought = fragment('thought', { startedAt: '2026-12-22T09:00:00.000Z' })
  const ids = (messages: readonly DaemonMessage[]) =>
    messages.map((message) => (message as { deliveryId?: string }).deliveryId)
  const connect = async (l: ReturnType<typeof link>, index: number, v: number) => {
    await settle()
    l.sockets[index]?.emit('open')
    await settle()
    l.sockets[index]?.message({ ...ok, v })
    expect(l.state.state).toBe('connected')
  }
  const tooOld: LiveResolution = { ok: false, refusal: 'server-too-old', status: 404 }
  const found = (n: number): LiveResolution => ({
    ok: true,
    target: target('local', n, 'http://server'),
  })

  it('keeps them below wire 5, sends the rest, and sends them in order to the updated server', async () => {
    const sink = createRingBufferSink()
    const removeSink = addSink(sink)
    const l = link([tooOld, tooOld, found(1)])
    // An installed machine keeps warnings and errors in its log, nothing below.
    const held = () =>
      sink
        .snapshot()
        .filter((record) => record.level === 'warn' && /finished chat items/.test(record.msg))
    try {
      void l.state.start()
      await connect(l, 0, 4)
      expect(l.onItemsHeld).not.toHaveBeenCalled()
      l.state.send(item('a', 1))
      l.state.send(turn('t', 2))
      l.state.send(item('b', 3))
      expect(ids(l.sent)).toEqual(['t'])
      expect(l.onItemsHeld.mock.calls).toEqual([[true]])
      expect(held()).toHaveLength(1)
      l.state.acknowledgeRuntimeEvent('t')

      // The old server drops the link and comes back unchanged: still held, not said again.
      l.sockets[0]?.emit('close', 1006)
      l.runRedial()
      await connect(l, 1, 4)
      expect(ids(l.sent)).toEqual(['t'])
      expect(held()).toHaveLength(1)

      l.sockets[1]?.emit('close', 1006)
      l.runRedial()
      await connect(l, 2, DAEMON_WIRE_VERSION)
      expect(ids(l.sent)).toEqual(['t', 'a', 'b'])
      expect(l.sent[1]).toEqual(item('a', 1))
      expect(l.onItemsHeld.mock.calls).toEqual([[true], [false]])
      expect(held()).toHaveLength(2)
      expect(held()[1]).toMatchObject({ count: 2 })
      l.state.acknowledgeRuntimeEvent('a')
      l.state.acknowledgeRuntimeEvent('b')
      expect(l.runtimeEventOutbox.pendingCount).toBe(0)
    } finally {
      removeSink()
      await l.state.close()
    }
  })

  it('does not read the held backlog again on a timer', async () => {
    const l = link([tooOld])
    try {
      void l.state.start()
      await connect(l, 0, 4)
      l.state.send(item('a', 1))
      expect(l.redial()).toBeUndefined()
      l.state.send(turn('t', 2))
      expect(l.redial()).toBeDefined()
      l.state.acknowledgeRuntimeEvent('t')
      expect(l.redial()).toBeUndefined()
    } finally {
      await l.state.close()
    }
  })

  it('keeps them across a daemon restart', async () => {
    const reportDir = temp()
    const before = link([tooOld], { reportDir })
    void before.state.start()
    await connect(before, 0, 4)
    before.state.send(item('a', 1))
    before.state.send(item('b', 2))
    await before.state.close()
    releaseTestReportStores()

    const after = link([tooOld, found(1)], { reportDir })
    try {
      void after.state.start()
      await connect(after, 0, 4)
      expect(after.sent).toEqual([])
      expect(after.onItemsHeld.mock.calls).toEqual([[true]])
      after.state.send(item('c', 3))
      after.sockets[0]?.emit('close', 1006)
      after.runRedial()
      await connect(after, 1, 5)
      expect(ids(after.sent)).toEqual(['a', 'b', 'c'])
    } finally {
      await after.state.close()
    }
  })

  it('never sends such a server live thinking, which it would show as the reply', async () => {
    const l = link([tooOld, found(1)])
    try {
      void l.state.start()
      await connect(l, 0, 4)
      l.state.send(fragment('text'))
      l.state.send(thought)
      expect(l.sent).toEqual([fragment('text')])
      l.sockets[0]?.emit('close', 1006)
      l.runRedial()
      await connect(l, 1, 5)
      l.state.send(thought)
      expect(l.sent).toHaveLength(2)
    } finally {
      await l.state.close()
    }
  })
})
