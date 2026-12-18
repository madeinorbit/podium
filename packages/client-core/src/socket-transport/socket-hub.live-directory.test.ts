/**
 * THE CLIENT APP HALF OF THE LIVE DIRECTORY (POD-9105, design sections 6 and 11; POD-9107).
 *
 * The directory is stubbed: each test scripts its answers and reads what the hub asked. Covered:
 * resolve before every dial, the dial address, the wait/avoid table, the feed socket's id, and
 * the client halves of acceptance 2 (two first dials, one refused 4504), 4 (a deploy that
 * replaces the holder) and 10 (self-hosted answers its own origin).
 */
import { asSessionId } from '@podium/model'
import type { LiveAsk, LiveResolution, LiveTarget } from '@podium/runtime/workspace-target'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SERVER_TOO_OLD_COPY } from '../live-connection/workspace-close'
import { connectionStateOf } from '../runtime-root/connection/connection-service'
import type { CompanionSocket } from './socket-hub'
import { SocketHub, type WebSocketLike } from './socket-hub'

class FakeSocket implements WebSocketLike {
  sent: string[] = []
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  constructor(readonly url: string) {}
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.onclose?.({ code: 1000, reason: '', wasClean: true })
  }
  open(): void {
    this.onopen?.({})
  }
  /** The server, or the path, ends the socket. */
  end(code: number, reason = ''): void {
    this.onclose?.({ code, reason, wasClean: code !== 1006 })
  }
  frames(): { type: string; sessionId?: string }[] {
    return this.sent.map((raw) => JSON.parse(raw))
  }
}

const target = (slot: string, n: number, base = `https://podium.example/live/${slot}`) =>
  ({ workspaceId: 'ws_1', slot, base, token: `tok${n}`, expiresInMs: 60_000 }) as LiveTarget

/** A directory that answers from a script and records every question. */
function directory(answers: LiveResolution[]) {
  const asks: LiveAsk[] = []
  const resolveLive = vi.fn(async (ask: LiveAsk): Promise<LiveResolution> => {
    asks.push(ask)
    const answer = answers.shift()
    if (!answer) throw new Error('the directory was asked more often than scripted')
    return answer
  })
  return { asks, resolveLive }
}

function setup(
  answers: LiveResolution[],
  url = 'wss://podium.example/client?v=9&workspace=acme',
  companion?: CompanionSocket,
) {
  const sockets: FakeSocket[] = []
  const dir = directory(answers)
  const hub = new SocketHub({
    url,
    makeSocket: (dialled) => {
      const socket = new FakeSocket(dialled)
      sockets.push(socket)
      return socket
    },
    resolveLive: dir.resolveLive,
    random: () => 0.5,
    ...(companion ? { companion: () => companion } : {}),
  })
  return { hub, sockets, ...dir }
}

/** Let the directory's promise settle (no timers move). */
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('the client app asks the live directory before every dial', () => {
  it('dials the answer base with the live path, today query, the id and the token', async () => {
    const { hub, sockets, asks } = setup([{ ok: true, target: target('m1', 1) }])
    hub.connect()
    expect(sockets).toHaveLength(0)
    await settle()
    expect(asks).toEqual([
      {
        serverUrl: 'wss://podium.example/client?v=9&workspace=acme',
        use: 'client',
        workspace: 'acme',
      },
    ])
    expect(sockets).toHaveLength(1)
    expect(sockets[0]?.url).toBe(
      'wss://podium.example/live/m1/client?v=9&workspace=ws_1&cap=sync.http.v1&t=tok1',
    )
    hub.dispose()
  })

  it('never reuses a token: a lost link asks again', async () => {
    const { hub, sockets, asks } = setup([
      { ok: true, target: target('m1', 1) },
      { ok: true, target: target('m1', 2) },
    ])
    hub.connect()
    await settle()
    sockets[0]?.open()
    sockets[0]?.end(1006)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(asks).toHaveLength(2)
    // The socket had opened: the lost link says nothing against its slot.
    expect(asks[1]?.avoid).toBeUndefined()
    expect(sockets[1]?.url).toContain('t=tok2')
    hub.dispose()
  })

  it('a dial that fails before its socket opens avoids that slot on the next ask', async () => {
    const { hub, sockets, asks } = setup([
      { ok: true, target: target('m1', 1) },
      { ok: true, target: target('m2', 2) },
    ])
    hub.connect()
    await settle()
    sockets[0]?.end(1006)
    // The ordinary backoff, not an at-once redial.
    await vi.advanceTimersByTimeAsync(200)
    expect(asks).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(asks[1]?.avoid).toBe('m1')
    expect(sockets[1]?.url).toContain('/live/m2/client')
    hub.dispose()
  })

  it('acceptance 2: refused 4504, the hub is on the holder within two resolves', async () => {
    const { hub, sockets, asks } = setup([
      { ok: true, target: target('m1', 1) },
      { ok: true, target: target('m2', 2) },
    ])
    hub.connect()
    await settle()
    sockets[0]?.open()
    sockets[0]?.end(4504, JSON.stringify({ reason: 'workspace_held_elsewhere', holder: 'h2' }))
    // No wait, and no avoid: the directory now names the holder.
    await vi.advanceTimersByTimeAsync(0)
    expect(asks).toHaveLength(2)
    expect(asks[1]?.avoid).toBeUndefined()
    expect(sockets[1]?.url).toContain('/live/m2/client')
    hub.dispose()
  })

  it('4504 redials at once twice in a row, then takes the ordinary backoff', async () => {
    const answers = [1, 2, 3, 4].map((n) => ({ ok: true as const, target: target('m1', n) }))
    const { hub, sockets, asks } = setup(answers)
    hub.connect()
    await settle()
    for (const n of [0, 1]) {
      sockets[n]?.open()
      sockets[n]?.end(4504)
      await vi.advanceTimersByTimeAsync(0)
      expect(asks).toHaveLength(n + 2)
    }
    sockets[2]?.open()
    sockets[2]?.end(4504)
    await vi.advanceTimersByTimeAsync(0)
    expect(asks).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(asks).toHaveLength(4)
    hub.dispose()
  })

  it('acceptance 4: a deploy moves the holder; the hub spreads, asks again and re-attaches', async () => {
    const { hub, sockets, asks } = setup([
      { ok: true, target: target('m1', 1) },
      { ok: true, target: target('m3', 2) },
    ])
    const sessionId = asSessionId('s1')
    hub.attach(sessionId)
    hub.connect()
    await settle()
    sockets[0]?.open()
    sockets[0]?.end(4503, 'workspace_moved')
    // random() = 0.5 of the 2 s spread: nothing before 1 s.
    await vi.advanceTimersByTimeAsync(999)
    expect(asks).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(asks).toHaveLength(2)
    expect(asks[1]?.avoid).toBeUndefined()
    expect(sockets[1]?.url).toContain('/live/m3/client')
    sockets[1]?.open()
    // Resume is today's reconnect: the new socket says hello and attaches the session again.
    expect(sockets[1]?.frames().map((f) => f.type)).toEqual(
      expect.arrayContaining(['hello', 'attach']),
    )
    expect(sockets[1]?.frames().find((f) => f.type === 'attach')?.sessionId).toBe('s1')
    hub.dispose()
  })

  it('4503 workspace_loading takes the ordinary backoff', async () => {
    const { hub, sockets, asks } = setup([
      { ok: true, target: target('m1', 1) },
      { ok: true, target: target('m1', 2) },
    ])
    hub.connect()
    await settle()
    sockets[0]?.open()
    sockets[0]?.end(4503, 'workspace_loading')
    await vi.advanceTimersByTimeAsync(0)
    expect(asks).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(asks).toHaveLength(2)
    expect(asks[1]?.avoid).toBeUndefined()
    hub.dispose()
  })

  it('acceptance 10: a self-hosted server answers its own origin; the dial has no slot path', async () => {
    const { hub, sockets, asks } = setup(
      [{ ok: true, target: target('local', 1, 'http://box.example:7777') }],
      'ws://box.example:7777/client?v=9',
    )
    hub.connect()
    await settle()
    expect(asks[0]).toEqual({ serverUrl: 'ws://box.example:7777/client?v=9', use: 'client' })
    expect(sockets[0]?.url).toBe(
      'ws://box.example:7777/client?v=9&cap=sync.http.v1&workspace=ws_1&t=tok1',
    )
    hub.dispose()
  })

  it('a deleted workspace ends the dialling, as its close would', async () => {
    const { hub, sockets, asks } = setup([
      { ok: false, refusal: 'deleted', status: 410, error: 'workspace_deleted' },
    ])
    const causes: unknown[] = []
    hub.on('link', (state, cause) => causes.push({ state, cause }))
    hub.connect()
    await settle()
    expect(sockets).toHaveLength(0)
    expect(causes).toEqual([
      { state: 'lost', cause: expect.objectContaining({ cause: 'close-event', code: 4410 }) },
    ])
    await vi.advanceTimersByTimeAsync(120_000)
    expect(asks).toHaveLength(1)
    hub.dispose()
  })

  it('an unreachable directory is a lost link with the ordinary backoff', async () => {
    const { hub, sockets, asks } = setup([
      { ok: false, refusal: 'unavailable', error: 'ECONNREFUSED' },
      { ok: true, target: target('m1', 1) },
    ])
    hub.connect()
    await settle()
    expect(sockets).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(asks).toHaveLength(2)
    expect(sockets).toHaveLength(1)
    hub.dispose()
  })

  it('honors a directory cooldown and resumes exponential backoff after a link loss', async () => {
    const { hub, sockets, asks } = setup([
      { ok: true, target: target('m1', 1) },
      { ok: false, refusal: 'unavailable', status: 503, retryAfterMs: 5000 },
      { ok: false, refusal: 'unavailable', error: 'ECONNREFUSED' },
      { ok: true, target: target('m1', 2) },
    ])
    hub.connect()
    await settle()
    sockets[0]?.open()
    sockets[0]?.onmessage?.({
      data: JSON.stringify({ type: 'welcome', kindTokens: {}, clientId: 'c0' }),
    })
    sockets[0]?.end(1006)
    await vi.advanceTimersToNextTimerAsync()
    expect(asks).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(4999)
    expect(asks).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(asks).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(749)
    expect(asks).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(751)
    expect(sockets).toHaveLength(2)
    hub.dispose()
  })

  it('an answer that arrives after a suspend opens nothing', async () => {
    let answer: (value: LiveResolution) => void = () => {}
    const sockets: FakeSocket[] = []
    const hub = new SocketHub({
      url: 'wss://podium.example/client?workspace=acme',
      makeSocket: (url) => {
        const socket = new FakeSocket(url)
        sockets.push(socket)
        return socket
      },
      resolveLive: () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    })
    hub.connect()
    hub.suspend()
    answer({ ok: true, target: target('m1', 1) })
    await settle()
    expect(sockets).toHaveLength(0)
    hub.dispose()
  })

  it('tells the feed socket the workspace id from the answer', async () => {
    const workspaceResolved = vi.fn()
    const companion: CompanionSocket = {
      connect: () => {},
      connectNow: () => {},
      wake: () => {},
      suspend: () => {},
      retarget: () => {},
      workspaceResolved,
      dispose: () => {},
    }
    const { hub } = setup([{ ok: true, target: target('m1', 1) }], undefined, companion)
    hub.connect()
    await settle()
    expect(workspaceResolved).toHaveBeenCalledWith('ws_1')
    hub.dispose()
  })

  it('a server older than the app is named, never a failed connection, and asked every minute', async () => {
    const sockets: FakeSocket[] = []
    const onError = vi.fn()
    const dir = directory([
      { ok: false, refusal: 'server-too-old', status: 404 },
      { ok: true, target: target('local', 1, 'https://box.example') },
    ])
    const hub = new SocketHub({
      url: 'wss://box.example/client?v=9',
      makeSocket: (dialled) => {
        const socket = new FakeSocket(dialled)
        sockets.push(socket)
        return socket
      },
      resolveLive: dir.resolveLive,
      random: () => 0.5,
      onError,
    })
    hub.connect()
    await settle()
    expect(onError).not.toHaveBeenCalled()
    expect(hub.connectionHealth().reason).toBe('server-too-old')
    expect(connectionStateOf(hub.connectionHealth(), hub.connected)).toBe('offline')
    expect(SERVER_TOO_OLD_COPY).toBe(
      'This server is older than this app. Update the server to connect.',
    )
    // No bare dial, and no ask before the minute is up.
    await vi.advanceTimersByTimeAsync(59_000)
    expect(dir.asks).toHaveLength(1)
    expect(sockets).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1_500)
    await settle()
    expect(dir.asks).toHaveLength(2)
    expect(sockets[0]?.url).toContain('wss://box.example/client')
    hub.dispose()
  })
})
