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
import { asMachineId } from '@podium/model'
import {
  CONNECT_TOKEN_INVALID,
  DAEMON_WIRE_VERSION,
  MIN_DAEMON_WIRE_VERSION,
  type PeerHelloReply,
  WORKSPACE_HELD_ELSEWHERE_CLOSE,
  WORKSPACE_MOVED_CLOSE,
} from '@podium/protocol'
import { loadConfig, saveConfig } from '@podium/runtime/config'
import type { LiveAsk, LiveResolution, LiveTarget } from '@podium/runtime/workspace-target'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
  options: { workspaceId?: string; random?: () => number } = {},
) {
  const harness = timerHarness()
  const sockets: FakeSocket[] = []
  const asks: LiveAsk[] = []
  const store = testReportStore(temp())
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
    identity: { token: 'token' },
    receiveApplicationFrame,
    sendApplicationFrame: vi.fn(() => true),
    queueDrainOutbox: createQueueDrainOutbox(store),
    runtimeEventOutbox: createRuntimeEventOutbox(store),
    onConnected,
    onTerminal: vi.fn(),
    random: options.random ?? (() => 0.25),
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
  return { state, sockets, asks, onConnected, receiveApplicationFrame, ...harness }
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
