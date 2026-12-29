import { addSink } from '@podium/logger'
import { asMachineId, asSessionId } from '@podium/model'
import {
  CAP_TERMINAL_INPUT_BINARY_V1,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
  CLIENT_WIRE_VERSION,
  ClientPtyInputMetadata,
  decodeBinaryEnvelope,
  encode,
  encodeBinaryEnvelope,
  type FeedBootstrapMessage,
  type FeedDeltaMessage,
  HelloMessage,
  MIN_CLIENT_WIRE_VERSION,
  type ServerMessage,
  TerminalInputReceipts,
  versionSupport,
} from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { parseServerOrigin, resolveServerConfig } from '../transport'
import { SocketHub, type WebSocketLike } from './socket-hub'

class FakeSocket implements WebSocketLike {
  sent: string[] = []
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.onclose?.({})
  }
  error(): void {
    this.onerror?.({})
  }
  open(): void {
    this.onopen?.({})
  }
  recv(msg: ServerMessage): void {
    this.onmessage?.({ data: encode(msg) })
  }
  parsed(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>)
  }
}

class BrowserSocket extends FakeSocket {
  binaryType: 'blob' | 'arraybuffer' = 'blob'
  closeCalls = 0
  override close(): void {
    this.closeCalls += 1
  }
  recvBinary(bytes: Uint8Array): void {
    const data = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer
    this.onmessage?.({ data })
  }
}

class BinaryInputSocket extends FakeSocket {
  binaryType: 'blob' | 'arraybuffer' = 'blob'
  binarySent: Uint8Array[] = []
  sendBinary(data: Uint8Array): void {
    this.binarySent.push(data.slice())
  }
}

class NonBinarySocket extends FakeSocket {
  closeCalls = 0
  override close(): void {
    this.closeCalls += 1
  }
}

function setup() {
  const sock = new FakeSocket()
  const hub = new SocketHub({
    url: 'ws://x',
    makeSocket: () => sock,
  })
  return { sock, hub }
}
const b64 = (s: string): string => btoa(s)
const b64Bytes = (...bytes: number[]): string => btoa(String.fromCharCode(...bytes))
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s)
const inputAttached = (socket: FakeSocket, controllerId = 'c0') =>
  socket.recv({
    type: 'attached',
    sessionId: asSessionId('s1'),
    controllerId,
    geometry: { cols: 80, rows: 24 },
    epoch: 1,
  })
const acceptInputs = (socket: FakeSocket | BinaryInputSocket) => {
  const messages =
    socket instanceof BinaryInputSocket
      ? socket.binarySent.map(
          (frame) => decodeBinaryEnvelope(frame, ClientPtyInputMetadata).metadata,
        )
      : socket.parsed().filter((msg) => msg.type === 'input')
  for (const msg of messages)
    socket.recv({
      type: 'terminalInputResult',
      sessionId: asSessionId('s1'),
      input: msg.input as { stream: string; seq: number },
      outcome: 'accepted',
    })
}

describe('SocketHub', () => {
  it('asks /client for the cap and the wire version, never with a feed position (POD-7768)', () => {
    const socket = new FakeSocket()
    const makeSocket = vi.fn((_url: string) => socket)
    const hub = new SocketHub({ url: 'ws://x/client', makeSocket, feedSubscription: true })
    hub.connect()
    expect(new URL(makeSocket.mock.calls[0]![0]!).searchParams.getAll('cap')).toEqual([
      'sync.http.v1',
    ])
    socket.open()
    const hello = socket.parsed().find((msg) => msg.type === 'hello')
    expect(hello?.caps).toContain('sync.http.v1')
    expect(hello).toMatchObject({
      wireVersion: CLIENT_WIRE_VERSION,
      wireVersionMin: MIN_CLIENT_WIRE_VERSION,
    })
    expect(hello).not.toHaveProperty('feedCursor')
    hub.dispose()
  })

  it('drops a saved-data frame arriving on /client unparsed and unapplied (POD-7768)', () => {
    const { sock, hub } = setup()
    const skews: unknown[] = []
    hub.on('wireSkew', (skew) => skews.push(skew))
    hub.connect()
    sock.open()
    for (const type of ['feedDelta', 'feedRescope', 'feedResyncRequired', 'feedResume']) {
      // Not even valid frames: were they parsed, each would count as refused.
      sock.onmessage?.({ data: JSON.stringify({ type, garbage: true }) })
    }
    sock.recv({
      type: 'feedDelta',
      feedId: 'f',
      epoch: 'e',
      fromSeq: 0,
      seq: 1,
      minAvailableSeq: 0,
      changes: [],
    })
    expect(skews).toEqual([])
    expect(hub.wireSkew()).toBeNull()
    expect(hub.connected).toBe(true)
    hub.dispose()
  })

  it('sends hello on open, carrying the transport bootstrap viewport the wire requires', () => {
    // POD-3239: the viewport field is no longer a hub OPTION — nothing supplies
    // one and no session is born at it. It stays on the frame because the
    // handshake schema requires it and no server code reads it.
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    // Every hub speaks topics (ADR 7 Amendment 2), so `caps` is always present.
    expect(sock.parsed()).toContainEqual({
      type: 'hello',
      clientId: '',
      viewport: { cols: 80, rows: 24, dpr: 1 },
      caps: ['topics.v1', 'sync.http.v1'],
      wireVersion: CLIENT_WIRE_VERSION,
      wireVersionMin: MIN_CLIENT_WIRE_VERSION,
    })
  })

  it('selects ArrayBuffer mode, advertises binary output, and routes exact bytes', () => {
    const sock = new BrowserSocket()
    const hub = new SocketHub({
      url: 'ws://x',
      makeSocket: () => sock,
    })
    const frames: Uint8Array[] = []
    hub.attach(asSessionId('s1'), { onFrame: (bytes) => frames.push(bytes) })
    hub.connect()
    expect(sock.binaryType).toBe('arraybuffer')
    sock.open()
    expect(sock.parsed().find((message) => message.type === 'hello')).toMatchObject({
      caps: expect.arrayContaining([CAP_TERMINAL_OUTPUT_BINARY_V1, CAP_TERMINAL_INPUT_BINARY_V1]),
    })

    const payload = Uint8Array.of(0x00, 0xff, 0xe2, 0x82)
    sock.recvBinary(
      encodeBinaryEnvelope(
        { v: 1, type: 'ptyOutput', sessionId: asSessionId('s1'), seq: 4, epoch: 2 },
        payload,
      ),
    )
    expect(frames).toEqual([payload])
    expect(hub.attach(asSessionId('s1')).state()).toMatchObject({ epoch: 2 })
    expect(hub.attach(asSessionId('s1')).state()).not.toHaveProperty('lastSeq')
    expect(sock.closeCalls).toBe(0)
  })

  it('advertises binary input and sends exact UTF-8 bytes after welcome acknowledgement', () => {
    const sock = new BinaryInputSocket()
    const hub = new SocketHub({
      url: 'ws://x',
      makeSocket: () => sock,
    })
    const conn = hub.attach(asSessionId('s1'))
    hub.connect()
    sock.open()
    expect(sock.parsed().find((message) => message.type === 'hello')).toMatchObject({
      caps: expect.arrayContaining([CAP_TERMINAL_INPUT_BINARY_V1]),
    })

    const beforeAck = '\u001b[200~é'
    conn.sendInput(beforeAck)
    expect(sock.binarySent).toHaveLength(0)
    expect(sock.parsed().some((message) => message.type === 'input')).toBe(false)

    // Input acknowledgement is independent of output: this welcome grants only
    // input, yet the client must switch the input path to the binary envelope.
    sock.recv({
      type: 'welcome',
      kindTokens: {},
      clientId: 'c0',
      caps: [CAP_TERMINAL_INPUT_BINARY_V1],
    })
    inputAttached(sock)
    const inputs = [beforeAck, '\u0000\u001b[200~é💩', 'paste\nblock', '\r']
    acceptInputs(sock)
    for (const input of inputs.slice(1)) {
      conn.sendInput(input)
      acceptInputs(sock)
    }

    expect(sock.binarySent).toHaveLength(inputs.length)
    const decoded = sock.binarySent.map((frame) =>
      decodeBinaryEnvelope(frame, ClientPtyInputMetadata),
    )
    expect(decoded.map(({ metadata }) => metadata)).toEqual(
      inputs.map(() => ({ v: 1, type: 'ptyInput', sessionId: 's1', input: expect.any(Object) })),
    )
    expect(decoded.map(({ payload }) => Array.from(payload))).toEqual(
      inputs.map((input) => Array.from(utf8(input))),
    )
  })

  it('keeps receipts in JSON/base64 input when binary transport is unavailable', () => {
    const sock = new BinaryInputSocket()
    const hub = new SocketHub({
      url: 'ws://x',
      makeSocket: () => sock,
    })
    const conn = hub.attach(asSessionId('s1'))
    hub.connect()
    sock.open()
    sock.recv({ type: 'welcome', kindTokens: {}, clientId: 'c0' })

    inputAttached(sock)
    const input = '\u001b[1;5Dé'
    conn.sendInput(input)
    expect(sock.binarySent).toHaveLength(0)
    expect(sock.parsed()).toContainEqual({
      type: 'input',
      sessionId: 's1',
      data: b64Bytes(...utf8(input)),
      input: expect.any(Object),
    })
  })

  it('drops a valid binary frame for a detached session without closing', () => {
    const sock = new BrowserSocket()
    const hub = new SocketHub({
      url: 'ws://x',
      makeSocket: () => sock,
    })
    hub.connect()
    sock.open()
    sock.recvBinary(
      encodeBinaryEnvelope(
        { v: 1, type: 'ptyOutput', sessionId: asSessionId('ghost'), seq: 0, epoch: 0 },
        Uint8Array.of(1),
      ),
    )
    expect(sock.closeCalls).toBe(0)
  })

  it('closes only the receiving connection for malformed or unnegotiated binary', () => {
    const malformed = new BrowserSocket()
    const replacement = new BrowserSocket()
    let socketIndex = 0
    const malformedHub = new SocketHub({
      url: 'ws://x',
      makeSocket: () => (socketIndex++ === 0 ? malformed : replacement),
    })
    const frames: Uint8Array[] = []
    const conn = malformedHub.attach(asSessionId('s1'), {
      onFrame: (bytes) => frames.push(bytes),
    })
    malformedHub.connect()
    malformed.open()
    malformed.recvBinary(Uint8Array.of(0, 1))
    expect(malformed.closeCalls).toBe(1)
    expect(malformedHub.wireSkew()?.refusedFrames).toBe(1)
    // Browser close is asynchronous. Once the connection violates the wire,
    // racing binary and legacy frames must remain inert until onclose arrives.
    malformed.recvBinary(
      encodeBinaryEnvelope(
        { v: 1, type: 'ptyOutput', sessionId: asSessionId('s1'), seq: 0, epoch: 0 },
        Uint8Array.of(7),
      ),
    )
    malformed.recv({
      type: 'outputFrame',
      sessionId: asSessionId('s1'),
      seq: 0,
      epoch: 0,
      data: b64Bytes(8),
    })
    expect(frames).toEqual([])
    expect(malformed.closeCalls).toBe(1)
    conn.requestControl()
    malformed.onclose?.({})
    malformedHub.connectNow()
    replacement.open()
    expect(replacement.parsed()).toContainEqual({ type: 'requestControl', sessionId: 's1' })

    const unnegotiated = new NonBinarySocket()
    const legacyHub = new SocketHub({
      url: 'ws://x',
      makeSocket: () => unnegotiated,
    })
    legacyHub.connect()
    unnegotiated.open()
    unnegotiated.onmessage?.({ data: new ArrayBuffer(4) })
    expect(unnegotiated.closeCalls).toBe(1)
  })

  it('captures the server-assigned clientId from welcome', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    sock.recv({ type: 'welcome', kindTokens: {}, clientId: 'c0' })
    expect(hub.clientId).toBe('c0')
  })

  it('quarantines a poisoned host in a batch and still exposes the rest (lenient route)', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    const memory = { totalBytes: 1024, availableBytes: 512, swapTotalBytes: 0, swapFreeBytes: 0 }
    const good = { hostname: 'h1', sampledAt: '2026-06-03T00:00:00.000Z', memory }
    // A negative byte count: the schema refuses it (out-of-range poison).
    const bad = { ...good, hostname: 'bad', memory: { ...memory, availableBytes: -1 } }
    // A real sink, not a console spy: the diagnostic travels as a record now.
    // No `minLevel`, so it follows the namespace level as production sinks do —
    // which is what keeps "the drop is observable" a claim about what a real
    // deployment shows, not about what a test happened to turn on.
    const captured: { level: string }[] = []
    const restore = addSink({ name: 'hub-test-capture', write: (r) => captured.push(r) })
    // Raw frame (bypasses the typed encode) carrying one poisoned element.
    sock.onmessage?.({ data: JSON.stringify({ type: 'hostMetricsChanged', hosts: [good, bad] }) })
    // The whole list is NOT dropped — the good host survives, the bad one is gone…
    expect(hub.wireSkew()?.quarantined).toBe(1)
    // …and the drop is observable, not silent.
    expect(captured.filter((r) => r.level === 'warn').length).toBeGreaterThan(0)
    restore()
  })

  it('attach sends an attach message and returns a SessionConnection', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    const conn = hub.attach(asSessionId('s1'))
    expect(conn.sessionId).toBe('s1')
    expect(sock.parsed()).toContainEqual({ type: 'attach', sessionId: 's1' })
  })

  it('queues a control send issued before open (slow connect) and flushes on open, no throw', () => {
    // A real browser WebSocket throws InvalidStateError when send() is called in the
    // CONNECTING state. This only surfaces over a high-latency link (a tunnel), where
    // an eager requestControl on mount fires before onopen. Regression for that crash.
    class ConnectingSocket extends FakeSocket {
      private opened = false
      override send(data: string): void {
        if (!this.opened) {
          throw Object.assign(new Error('Still in CONNECTING state'), { name: 'InvalidStateError' })
        }
        super.send(data)
      }
      override open(): void {
        this.opened = true
        super.open()
      }
    }
    const sock = new ConnectingSocket()
    const hub = new SocketHub({
      url: 'ws://x',
      makeSocket: () => sock,
    })
    hub.connect()
    const conn = hub.attach(asSessionId('s1'))
    // Fired before the socket opens — must NOT throw (previously crashed the connection).
    expect(() => conn.requestControl()).not.toThrow()
    expect(sock.sent).toHaveLength(0) // nothing sent while still connecting
    sock.open()
    // Flushed after open (and after the re-attach), in order.
    expect(sock.parsed()).toContainEqual({ type: 'requestControl', sessionId: 's1' })
  })

  it('re-sends attach for existing connections on reconnect (open)', () => {
    const { sock, hub } = setup()
    hub.attach(asSessionId('s1')) // attached before connect
    hub.connect()
    sock.open()
    expect(sock.parsed().filter((m) => m.type === 'attach')).toContainEqual({
      type: 'attach',
      sessionId: 's1',
    })
  })

  it('routes frames to the matching session only (isolation)', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    sock.recv({ type: 'welcome', kindTokens: {}, clientId: 'c0' })
    const f1: Uint8Array[] = []
    const f2: Uint8Array[] = []
    hub.attach(asSessionId('s1'), { onFrame: (t) => f1.push(t) })
    hub.attach(asSessionId('s2'), { onFrame: (t) => f2.push(t) })
    sock.recv({
      type: 'outputFrame',
      sessionId: asSessionId('s1'),
      seq: 0,
      epoch: 0,
      data: b64('one'),
    })
    sock.recv({
      type: 'outputFrame',
      sessionId: asSessionId('s2'),
      seq: 0,
      epoch: 0,
      data: b64('two'),
    })
    expect(f1).toEqual([utf8('one')])
    expect(f2).toEqual([utf8('two')])
  })

  it('drops session-scoped messages for unknown sessions without throwing', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    expect(() =>
      sock.recv({
        type: 'outputFrame',
        sessionId: asSessionId('ghost'),
        seq: 0,
        epoch: 0,
        data: b64('x'),
      }),
    ).not.toThrow()
  })

  it('notifies connection errors so the app can render a fallback', () => {
    const sock = new FakeSocket()
    const errors: string[] = []
    const hub = new SocketHub({
      url: 'ws://x',
      makeSocket: () => sock,
      onError: (message) => errors.push(message),
    })
    hub.connect()
    sock.error()
    expect(errors).toEqual(['WebSocket connection failed'])
  })

  it('does not report an intentional dispose before the socket opens as a connection error', () => {
    const sock = new FakeSocket()
    const errors: string[] = []
    const hub = new SocketHub({
      url: 'ws://x',
      makeSocket: () => sock,
      onError: (message) => errors.push(message),
    })
    hub.connect()
    hub.dispose()
    expect(errors).toEqual([])
  })
})

describe('SessionConnection (hub-backed)', () => {
  it('computes role from the hub clientId vs the session controllerId', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    sock.recv({ type: 'welcome', kindTokens: {}, clientId: 'c0' })
    const conn = hub.attach(asSessionId('s1'))
    sock.recv({
      type: 'attached',
      sessionId: asSessionId('s1'),
      controllerId: 'c0',
      geometry: { cols: 90, rows: 30 },
      epoch: 0,
    })
    expect(conn.state()).toMatchObject({
      role: 'controller',
      cols: 90,
      rows: 30,
      controllerId: 'c0',
    })
    sock.recv({
      type: 'controllerChanged',
      sessionId: asSessionId('s1'),
      controllerId: 'c9',
      geometry: { cols: 90, rows: 30 },
    })
    expect(conn.state().role).toBe('spectator')
  })

  it('tags input/viewportRequest/requestControl/redraw with the sessionId', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    sock.recv({ type: 'welcome', kindTokens: {}, clientId: 'c0' })
    const conn = hub.attach(asSessionId('s1'))
    inputAttached(sock)
    conn.sendInput('x')
    conn.sendViewportRequest({
      geometry: { cols: 120, rows: 40 },
      visible: true,
      mode: 'native',
      claimControl: false,
    })
    conn.requestControl()
    conn.redraw()
    const sent = sock.parsed()
    expect(sent).toContainEqual({
      type: 'input',
      sessionId: 's1',
      data: b64('x'),
      input: expect.any(Object),
    })
    // No `seq`: one ordered socket needs no watermark (POD-3190 rev 3).
    expect(sent).toContainEqual({
      type: 'viewportRequest',
      sessionId: 's1',
      geometry: { cols: 120, rows: 40 },
      visible: true,
      mode: 'native',
      claimControl: false,
    })
    // The viewport request does not change the last grid acknowledged by the server.
    expect(conn.state()).toMatchObject({ cols: 80, rows: 24 })
    expect(sent).toContainEqual({ type: 'requestControl', sessionId: 's1' })
    expect(sent).toContainEqual({ type: 'redrawRequest', sessionId: 's1' })
  })

  it('a claim moves nothing locally; the controllerChanged and geometry frames do', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    sock.recv({ type: 'welcome', kindTokens: {}, clientId: 'c0' })
    const conn = hub.attach(asSessionId('s1'))
    sock.recv({
      type: 'attached',
      sessionId: asSessionId('s1'),
      controllerId: 'c9',
      geometry: { cols: 103, rows: 28 },
      epoch: 0,
    })

    conn.sendViewportRequest({
      geometry: { cols: 62, rows: 36 },
      visible: true,
      mode: 'native',
      claimControl: true,
    })
    expect(conn.state()).toMatchObject({ role: 'spectator', cols: 103, rows: 28 })

    sock.recv({
      type: 'controllerChanged',
      sessionId: asSessionId('s1'),
      controllerId: 'c0',
      geometry: { cols: 103, rows: 28 },
    })
    expect(conn.state()).toMatchObject({ role: 'controller', cols: 103, rows: 28 })
    sock.recv({ type: 'geometry', sessionId: asSessionId('s1'), cols: 62, rows: 36 })
    expect(conn.state()).toMatchObject({ role: 'controller', cols: 62, rows: 36 })
  })

  it('fires onAttached once when the server confirms the attach (no output required)', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    sock.recv({ type: 'welcome', kindTokens: {}, clientId: 'c0' })
    const onAttached = vi.fn()
    hub.attach(asSessionId('s1'), { onAttached })
    expect(onAttached).not.toHaveBeenCalled()
    sock.recv({
      type: 'attached',
      sessionId: asSessionId('s1'),
      controllerId: 'c0',
      geometry: { cols: 80, rows: 24 },
      epoch: 0,
    })
    expect(onAttached).toHaveBeenCalledTimes(1)
  })

  // POD-385: a blank screen alone cannot say whether the child has printed
  // nothing yet or whether we simply don't hold its replay, so the attach
  // carries the server's durable answer and the first frame latches it.
  describe('outputSeen', () => {
    const attach = (sock: FakeSocket, outputSeen?: boolean): void => {
      sock.recv({
        type: 'attached',
        sessionId: asSessionId('s1'),
        controllerId: 'c0',
        geometry: { cols: 80, rows: 24 },
        epoch: 0,
        ...(outputSeen === undefined ? {} : { outputSeen }),
      })
    }

    it('is true before any attach, so nothing claims silence on no evidence', () => {
      const { sock, hub } = setup()
      hub.connect()
      sock.open()
      expect(hub.attach(asSessionId('s1')).state().outputSeen).toBe(true)
    })

    it('is false while the attach reports a PTY that has never produced output', () => {
      const { sock, hub } = setup()
      hub.connect()
      sock.open()
      const conn = hub.attach(asSessionId('s1'))
      attach(sock, false)
      expect(conn.state().outputSeen).toBe(false)
    })

    it('latches true on the first non-empty frame', () => {
      const { sock, hub } = setup()
      hub.connect()
      sock.open()
      const states: boolean[] = []
      const conn = hub.attach(asSessionId('s1'), { onState: (s) => states.push(s.outputSeen) })
      attach(sock, false)
      sock.recv({
        type: 'outputFrame',
        sessionId: asSessionId('s1'),
        seq: 0,
        epoch: 0,
        data: b64(''),
      })
      expect(conn.state().outputSeen).toBe(false) // an empty frame said nothing
      sock.recv({
        type: 'outputFrame',
        sessionId: asSessionId('s1'),
        seq: 1,
        epoch: 0,
        data: b64('$ '),
      })
      expect(conn.state().outputSeen).toBe(true)
      // The state published WITH the first real frame already says so — a panel
      // clearing its waiting affordance on the state must not see one more
      // "silent" snapshot after the PTY has spoken.
      expect(states.at(-1)).toBe(true)
    })

    // A resize is answered with a picture of the screen, drawn as terminal bytes.
    // Of a PTY that has printed nothing it is a picture of an empty grid.
    describe('a frame counts by what it draws', () => {
      const seenAfter = (...frames: (string | Uint8Array)[]): boolean => {
        const { sock, hub } = setup()
        hub.connect()
        sock.open()
        const conn = hub.attach(asSessionId('s1'))
        attach(sock, false)
        frames.forEach((frame, seq) => {
          const bytes = typeof frame === 'string' ? new TextEncoder().encode(frame) : frame
          conn._ingestBinaryOutput({ epoch: 0, seq } as never, bytes)
        })
        return conn.state().outputSeen
      }
      const emptyGrid = `\x1bc\x1b[!p\x1b[?25h\x1b]0;claude\x07\x1b]2;title\x1b\\\x1b(B\x1b[0m\x1b[39;49m\x1b[2J\x1b[H${`${' '.repeat(68)}\r\n`.repeat(43)}\x1b[1;1H`

      it.each([
        ['an empty grid with a title, clears and cursor moves', emptyGrid],
        [
          'a foreground colour over blank cells',
          '\x1b[31m   \x1b[38;5;44m  \x1b[38;2;7;41;100m  \x1b[0m',
        ],
        ['a device control string', '\x1bP1$r0m\x1b\\'],
      ])('%s is no output', (_name, frame) => {
        expect(seenAfter(frame)).toBe(false)
      })

      it.each([
        ['text in the picture', `${emptyGrid}$ `],
        ['text outside latin1', '\x1b[H日本'],
        ['a drawn frame', '\x1b[H┌──┐'],
        ['a coloured blank area', '\x1b[1;44m   \x1b[0m'],
        ['a 256-colour background after a foreground', '\x1b[38;5;7;48;5;236m\x1b[K'],
        ['a background with colon parameters', '\x1b[48:2::20:30:40m '],
        ['reverse video', '\x1b[7m  \x1b[27m'],
      ])('%s is output', (_name, frame) => {
        expect(seenAfter(frame)).toBe(true)
      })

      it('sees text wherever the frames cut a control sequence', () => {
        const whole = new TextEncoder().encode('\x1b]0;t\x07\x1b[31mhi\x1bP1$r0m\x1b\\')
        for (let cut = 0; cut <= whole.length; cut++) {
          expect(seenAfter(whole.slice(0, cut), whole.slice(cut)), `cut at ${cut}`).toBe(true)
        }
      })

      it('reads no more frames once output was seen', () => {
        const { sock, hub } = setup()
        hub.connect()
        sock.open()
        const conn = hub.attach(asSessionId('s1'))
        attach(sock, false)
        conn._ingestBinaryOutput({ epoch: 0, seq: 0 } as never, new TextEncoder().encode('$ '))
        const later = new TextEncoder().encode('more')
        const read = vi.fn(Uint8Array.prototype[Symbol.iterator])
        Object.defineProperty(later, Symbol.iterator, { value: read })
        conn._ingestBinaryOutput({ epoch: 0, seq: 1 } as never, later)
        expect(read).not.toHaveBeenCalled()
      })
    })

    it('assumes output against a server too old to report it', () => {
      const { sock, hub } = setup()
      hub.connect()
      sock.open()
      const conn = hub.attach(asSessionId('s1'))
      attach(sock, undefined)
      expect(conn.state().outputSeen).toBe(true)
    })

    it('never un-sees output a later attach forgot', () => {
      const { sock, hub } = setup()
      hub.connect()
      sock.open()
      const conn = hub.attach(asSessionId('s1'))
      attach(sock, true)
      sock.recv({
        type: 'outputFrame',
        sessionId: asSessionId('s1'),
        seq: 0,
        epoch: 0,
        data: b64('hi'),
      })
      attach(sock, false)
      expect(conn.state().outputSeen).toBe(true)
    })
  })

  it('publishes the epoch and decoded bytes without retaining a stream position', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    const frames: Uint8Array[] = []
    let stateAtCallback: { epoch: number } | undefined
    const conn = hub.attach(asSessionId('s1'), {
      onFrame: (bytes) => {
        frames.push(bytes)
        stateAtCallback = conn.state()
      },
    })
    sock.recv({
      type: 'outputFrame',
      sessionId: asSessionId('s1'),
      seq: 5,
      epoch: 2,
      data: b64('hello'),
    })
    expect(frames).toEqual([utf8('hello')])
    expect(stateAtCallback).toMatchObject({ epoch: 2 })
    expect(conn.state()).not.toHaveProperty('lastSeq')
    expect(conn).not.toHaveProperty('resumeCursor')
  })

  it('forwards a picture and its tail in arrival order regardless of seq or epoch', () => {
    const { sock, hub } = setup()
    const onFrame = vi.fn()
    const onReset = vi.fn()
    hub.attach(asSessionId('s1'), { onFrame, onReset })
    hub.connect()
    sock.open()
    const frames = [
      { seq: 50, epoch: 4, data: 'old screen' },
      { seq: 3, epoch: 5, data: '\x1bcnew screen' },
      { seq: 3, epoch: 5, data: 'tail' },
    ]
    try {
      for (const frame of frames) {
        sock.recv({
          type: 'outputFrame',
          sessionId: asSessionId('s1'),
          ...frame,
          data: b64(frame.data),
        })
      }
      expect(onFrame.mock.calls.map(([bytes]) => bytes)).toEqual(frames.map((f) => utf8(f.data)))
      expect(onReset).not.toHaveBeenCalled()
    } finally {
      hub.dispose()
    }
  })

  it('preserves UTF-8 bytes split across output frames', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    const frames: Uint8Array[] = []
    hub.attach(asSessionId('s1'), { onFrame: (bytes) => frames.push(bytes) })

    sock.recv({
      type: 'outputFrame',
      sessionId: asSessionId('s1'),
      seq: 1,
      epoch: 0,
      data: b64Bytes(0xe2, 0x82),
    })
    sock.recv({
      type: 'outputFrame',
      sessionId: asSessionId('s1'),
      seq: 2,
      epoch: 0,
      data: b64Bytes(0xac),
    })

    expect(frames).toEqual([Uint8Array.of(0xe2, 0x82), Uint8Array.of(0xac)])
  })

  it('applies geometry updates', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    const conn = hub.attach(asSessionId('s1'))
    sock.recv({ type: 'geometry', sessionId: asSessionId('s1'), cols: 111, rows: 41 })
    expect(conn.state()).toMatchObject({ cols: 111, rows: 41 })
  })

  it('every geometry frame moves the grid: frames arrive in order, so there is no revision fence', () => {
    // POD-3190 rev 3 deleted `geometryRevision`. An older peer may still send
    // it; it is read by nothing, so a lower one no longer freezes the grid.
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    const conn = hub.attach(asSessionId('s1'))
    sock.recv({
      type: 'geometry',
      sessionId: asSessionId('s1'),
      cols: 100,
      rows: 30,
      geometryRevision: 2,
    })
    sock.recv({
      type: 'geometry',
      sessionId: asSessionId('s1'),
      cols: 80,
      rows: 24,
      geometryRevision: 1,
    })
    expect(conn.state()).toMatchObject({ cols: 80, rows: 24 })
  })

  it('handles agentExit without throwing and still emits state', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    const states: string[] = []
    hub.attach(asSessionId('s1'), { onState: (s) => states.push(s.role) })
    expect(() =>
      sock.recv({ type: 'agentExit', sessionId: asSessionId('s1'), code: 0 }),
    ).not.toThrow()
    expect(states.length).toBeGreaterThan(0)
  })

  it('re-attach updates callbacks without sending a second attach', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    hub.attach(asSessionId('s1'))
    const before = sock.parsed().filter((m) => m.type === 'attach' && m.sessionId === 's1').length
    const frames: Uint8Array[] = []
    hub.attach(asSessionId('s1'), { onFrame: (t) => frames.push(t) })
    const after = sock.parsed().filter((m) => m.type === 'attach' && m.sessionId === 's1').length
    expect(after).toBe(before) // no duplicate attach
    sock.recv({
      type: 'outputFrame',
      sessionId: asSessionId('s1'),
      seq: 0,
      epoch: 0,
      data: btoa('hi'),
    })
    expect(frames).toEqual([utf8('hi')])
  })
})

describe('SocketHub reconnect + heartbeat', () => {
  function multiSetup() {
    const sockets: FakeSocket[] = []
    const errors: string[] = []
    const hub = new SocketHub({
      url: 'ws://x',
      makeSocket: () => {
        const s = new FakeSocket()
        sockets.push(s)
        return s
      },
      onError: (m) => errors.push(m),
    })
    return { sockets, hub, errors }
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('wake tears down a live socket and dials immediately, without waiting for backoff', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    hub.attach(asSessionId('s1'))
    expect(sockets).toHaveLength(1)
    hub.wake()
    expect(hub.connected).toBe(false)
    expect(sockets).toHaveLength(2)
    sockets[1]?.open()
    expect(hub.connected).toBe(true)
    expect(sockets[1]?.parsed()).toContainEqual({ type: 'attach', sessionId: 's1' })
    // Backoff is 500ms; stay under the 10s heartbeat so this does not also
    // measure a later force-close.
    vi.advanceTimersByTime(2_000)
    expect(sockets).toHaveLength(2)
  })

  it('wake connects when nothing is open yet', () => {
    const { sockets, hub } = multiSetup()
    hub.wake()
    expect(sockets).toHaveLength(1)
  })

  it('reconnects after an unintentional close and re-attaches sessions', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    hub.attach(asSessionId('s1'))
    sockets[0]?.close() // backend died / proxy dropped the socket
    expect(hub.connected).toBe(false)
    vi.advanceTimersByTime(30_000)
    expect(sockets.length).toBe(2)
    sockets[1]?.open()
    expect(hub.connected).toBe(true)
    expect(sockets[1]?.parsed()).toContainEqual({ type: 'attach', sessionId: 's1' })
  })

  it('retries when the initial connection closes before opening', () => {
    vi.useFakeTimers()
    const { sockets, hub, errors } = multiSetup()
    hub.connect()
    sockets[0]?.close()
    expect(errors).toEqual(['WebSocket connection closed before connecting'])
    vi.advanceTimersByTime(30_000)
    expect(sockets).toHaveLength(2)
  })

  it('keeps retrying with backoff until the server is back', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    sockets[0]?.close()
    // Each failed attempt (close without open) schedules another try.
    for (let i = 0; i < 4; i += 1) {
      vi.advanceTimersByTime(60_000)
      sockets.at(-1)?.close()
    }
    vi.advanceTimersByTime(60_000)
    expect(sockets.length).toBeGreaterThanOrEqual(5)
    sockets.at(-1)?.open()
    expect(hub.connected).toBe(true)
  })

  it('does not reconnect after an intentional dispose', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    hub.dispose()
    vi.advanceTimersByTime(120_000)
    expect(sockets.length).toBe(1)
  })

  it('detects a silent half-open connection via heartbeat and reconnects', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    // The first ping goes out immediately on open (it doubles as the latency probe).
    expect(sockets[0]?.parsed()).toContainEqual({ type: 'ping' })
    // No pong arrives: the connection is declared dead and a reconnect scheduled.
    vi.advanceTimersByTime(10_000)
    expect(hub.connected).toBe(false)
    vi.advanceTimersByTime(30_000)
    expect(sockets.length).toBe(2)
  })

  it('pong replies keep a live connection open', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    sockets[0]?.recv({ type: 'pong' }) // answer the on-open ping
    // Advance exactly one heartbeat interval at a time and answer each ping
    // immediately, the way a live server would.
    for (let i = 0; i < 5; i += 1) {
      vi.advanceTimersByTime(2_500)
      sockets[0]?.recv({ type: 'pong' })
    }
    expect(hub.connected).toBe(true)
    expect(sockets.length).toBe(1)
  })

  it('does not report a fatal error for drops after a successful open', () => {
    vi.useFakeTimers()
    const { sockets, hub, errors } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    sockets[0]?.close()
    vi.advanceTimersByTime(60_000)
    sockets.at(-1)?.close() // the retry failing silently is also not fatal
    expect(errors).toEqual([])
  })
})

describe('connection health', () => {
  function multiSetup() {
    const sockets: FakeSocket[] = []
    const hub = new SocketHub({
      url: 'ws://x',
      makeSocket: () => {
        const s = new FakeSocket()
        sockets.push(s)
        return s
      },
    })
    return { sockets, hub }
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('starts ok with no measurement', () => {
    const { hub } = multiSetup()
    expect(hub.connectionHealth()).toMatchObject({ status: 'ok', rttMs: null })
  })

  it('measures rtt from the ping/pong round-trip and stays ok when fast', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open() // ping sent immediately
    vi.advanceTimersByTime(80)
    sockets[0]?.recv({ type: 'pong' })
    expect(hub.connectionHealth()).toMatchObject({ status: 'ok', rttMs: 80 })
  })

  it('degrades on a slow pong and recovers on a fast one', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    vi.advanceTimersByTime(600)
    sockets[0]?.recv({ type: 'pong' })
    expect(hub.connectionHealth()).toMatchObject({ status: 'degraded', rttMs: 600 })
    vi.advanceTimersByTime(1_900) // land exactly on the next heartbeat ping (t=2.5s)
    sockets[0]?.recv({ type: 'pong' }) // answered instantly
    expect(hub.connectionHealth()).toMatchObject({ status: 'ok', rttMs: 0 })
  })

  it('degrades while a ping goes unanswered, then reports down', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open() // ping at t=0, never answered
    vi.advanceTimersByTime(1_500)
    expect(hub.connectionHealth().status).toBe('degraded')
    vi.advanceTimersByTime(3_500) // t=5s since the ping
    expect(hub.connectionHealth().status).toBe('down')
  })

  it('reports down while disconnected and recovers after a reconnect pong', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    sockets[0]?.recv({ type: 'pong' })
    expect(hub.connectionHealth().status).toBe('ok')
    sockets[0]?.close()
    expect(hub.connectionHealth().status).toBe('down')
    vi.advanceTimersByTime(30_000)
    const next = sockets.at(-1)
    expect(next).not.toBe(sockets[0])
    next?.open()
    next?.recv({ type: 'pong' })
    expect(hub.connectionHealth()).toMatchObject({ status: 'ok', rttMs: 0 })
  })

  it('notifies observers on exact connection boundaries and health changes', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    const seen: Array<{ status: string; rttMs: number | null }> = []
    hub.onConnectionHealth((h) => seen.push(h))
    hub.connect()
    sockets[0]?.open()
    sockets[0]?.recv({ type: 'pong' }) // rtt 0
    vi.advanceTimersByTime(2_500)
    sockets[0]?.recv({ type: 'pong' }) // rtt 0 again — no change, no emit
    expect(seen.map(({ status, rttMs }) => ({ status, rttMs }))).toEqual([
      { status: 'ok', rttMs: null },
      // The label is unchanged, but consumers can now read `hub.connected`
      // against the exact open boundary instead of treating initial `ok` as a
      // live socket during an offline cold start.
      { status: 'ok', rttMs: null },
      { status: 'ok', rttMs: 0 },
    ])
  })

  it('keeps `since` pinned to the status transition, not later re-evaluations', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open() // ping at t=0, never answered
    vi.advanceTimersByTime(1_500)
    const degradedAt = hub.connectionHealth().since
    expect(hub.connectionHealth().status).toBe('degraded')
    vi.advanceTimersByTime(1_000) // still degraded — same transition keeps its timestamp
    expect(hub.connectionHealth().since).toBe(degradedAt)
    vi.advanceTimersByTime(2_500) // crosses the down threshold → new transition
    expect(hub.connectionHealth().status).toBe('down')
    expect(hub.connectionHealth().since).toBeGreaterThan(degradedAt)
  })
})

describe('reattach + offline input queue', () => {
  function multiSetup() {
    const sockets: FakeSocket[] = []
    const hub = new SocketHub({
      url: 'ws://x',
      makeSocket: () => {
        const s = new FakeSocket()
        sockets.push(s)
        return s
      },
    })
    return { sockets, hub }
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('echoes 85 keys within 1.5 s over a 250 ms terminal round trip', () => {
    vi.useFakeTimers()
    const sock = new BinaryInputSocket()
    const hub = new SocketHub({ url: 'ws://x', makeSocket: () => sock })
    const id = asSessionId('s1')
    const decoder = new TextDecoder()
    let visible = ''
    const conn = hub.attach(id, {
      onFrame: (bytes) => {
        visible += decoder.decode(bytes)
      },
    })
    hub.connect()
    sock.open()
    sock.recv({
      type: 'welcome',
      kindTokens: {},
      clientId: 'c0',
      caps: [CAP_TERMINAL_INPUT_BINARY_V1],
    })
    inputAttached(sock)

    // The server forwards to a distant daemon. Only a native write echoes bytes,
    // and both the output and the receipt travel the return leg.
    const daemon = new TerminalInputReceipts()
    let seq = 0
    sock.sendBinary = (frame) => {
      const { metadata, payload } = decodeBinaryEnvelope(frame, ClientPtyInputMetadata)
      const { sessionId, input } = metadata
      setTimeout(() => {
        const outcome = daemon.receive(input, () => {
          const data = b64Bytes(...payload)
          setTimeout(() => {
            sock.recv({ type: 'outputFrame', sessionId, epoch: 1, seq: ++seq, data })
          }, 125)
          return true
        })
        setTimeout(() => sock.recv({ type: 'terminalInputResult', sessionId, input, outcome }), 125)
      }, 125)
    }

    const typed = '0123456789abcdef '.repeat(5)
    for (const key of typed) {
      conn.sendInput(key)
      vi.advanceTimersByTime(8)
    }
    vi.advanceTimersByTime(1500 - typed.length * 8)
    hub.dispose()
    expect(visible).toBe(typed)
  })

  it('re-attaches without a stream cursor after rendering frames', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    hub.attach(asSessionId('s1'))
    sockets[0]?.recv({
      type: 'outputFrame',
      sessionId: asSessionId('s1'),
      seq: 4,
      epoch: 0,
      data: b64('x'),
    })
    sockets[0]?.close()
    vi.advanceTimersByTime(30_000)
    sockets[1]?.open()
    expect(sockets[1]?.parsed()).toContainEqual({ type: 'attach', sessionId: 's1' })
    expect(sockets[1]?.parsed().some((m) => m.type === 'attach' && 'sinceSeq' in m)).toBe(false)
    hub.dispose()
  })

  it('re-attaches without a stream cursor before receiving any output', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    hub.attach(asSessionId('s1')) // no frames received
    sockets[0]?.close()
    vi.advanceTimersByTime(30_000)
    sockets[1]?.open()
    expect(sockets[1]?.parsed()).toContainEqual({ type: 'attach', sessionId: 's1' })
    expect(sockets[1]?.parsed().some((m) => m.type === 'attach' && 'sinceSeq' in m)).toBe(false)
  })

  it('queues input typed while disconnected and flushes it in order on reconnect', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    const conn = hub.attach(asSessionId('s1'))
    sockets[0]?.close() // the socket drops
    conn.sendInput('a')
    conn.sendInput('b')
    // Nothing was written to the dead socket.
    expect(sockets[0]?.parsed().some((m) => m.type === 'input')).toBe(false)
    vi.advanceTimersByTime(30_000)
    sockets[1]?.open()
    expect(sockets[1]?.parsed().some((m) => m.type === 'input')).toBe(false)
    sockets[1]?.recv({ type: 'welcome', kindTokens: {}, clientId: 'c1' })
    inputAttached(sockets[1]!, 'c1')
    acceptInputs(sockets[1]!)
    const inputs = sockets[1]?.parsed().filter((m) => m.type === 'input')
    expect(inputs).toEqual([
      { type: 'input', sessionId: 's1', data: b64('a'), input: expect.any(Object) },
      { type: 'input', sessionId: 's1', data: b64('b'), input: expect.any(Object) },
    ])
  })

  it('does not replay queued input after an intentional dispose', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    const conn = hub.attach(asSessionId('s1'))
    sockets[0]?.close()
    conn.sendInput('x')
    hub.dispose() // user closed the tab / tore down the hub
    hub.connect() // a brand-new session later
    sockets.at(-1)?.open()
    expect(
      sockets
        .at(-1)
        ?.parsed()
        .some((m) => m.type === 'input'),
    ).toBe(false)
  })

  it('keeps the old-server resumed:false reset before state, attach, and output', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    let resets = 0
    const events: string[] = []
    hub.attach(asSessionId('s1'), {
      onReset: () => {
        resets += 1
        events.push('reset')
      },
      onState: () => events.push('state'),
      onAttached: () => events.push('attached'),
      onFrame: () => events.push('frame'),
    })
    sock.recv({
      type: 'attached',
      sessionId: asSessionId('s1'),
      controllerId: 'c0',
      geometry: { cols: 80, rows: 24 },
      epoch: 0,
      resumed: false,
    })
    expect(resets).toBe(1)
    expect(events).toEqual(['reset', 'state', 'attached'])
    sock.recv({
      type: 'attached',
      sessionId: asSessionId('s1'),
      controllerId: 'c0',
      geometry: { cols: 80, rows: 24 },
      epoch: 0,
      resumed: true,
    })
    expect(resets).toBe(1)
    sock.recv({
      type: 'outputFrame',
      sessionId: asSessionId('s1'),
      seq: 0,
      epoch: 1,
      data: b64('\x1bcpicture'),
    })
    expect(resets).toBe(1)
    expect(events.at(-1)).toBe('frame')
    hub.dispose()
  })
})

describe('conversation follows (POD-9057)', () => {
  const item = (id: string, seq: number, rev = seq): import('@podium/model').TranscriptItem => ({
    id,
    cursor: `c${seq}`,
    role: 'assistant' as const,
    text: id,
    seq,
    rev,
  })
  type Event = import('../transcript/contracts').TranscriptFollowEvent

  function reconnecting() {
    vi.useFakeTimers()
    const sockets: FakeSocket[] = []
    const hub = new SocketHub({
      url: 'ws://x',
      makeSocket: () => {
        const s = new FakeSocket()
        sockets.push(s)
        return s
      },
    })
    hub.connect()
    sockets[0]?.open()
    return { hub, sockets }
  }

  it('follows from the rev the observer holds and does not call it with items synchronously', () => {
    const { hub, sock } = setup()
    hub.connect()
    sock.open()
    const events: Event[] = []
    hub.followTranscript(
      asSessionId('s1'),
      () => 12,
      (event) => events.push(event),
    )
    expect(events).toEqual([{ kind: 'subscribing' }])
    expect(sock.parsed()).toContainEqual({
      type: 'transcriptSubscribe',
      sessionId: 's1',
      fromRev: 12,
    })
  })

  it('forwards items, following and reread as follow events', () => {
    const { hub, sock } = setup()
    hub.connect()
    sock.open()
    const events: Event[] = []
    hub.followTranscript(
      asSessionId('s1'),
      () => 0,
      (event) => events.push(event),
    )
    sock.recv({ type: 'transcriptItems', sessionId: asSessionId('s1'), items: [item('a', 1)] })
    sock.recv({ type: 'transcriptFollowing', sessionId: asSessionId('s1'), rev: 1 })
    sock.recv({ type: 'transcriptItems', sessionId: asSessionId('s1'), items: [item('b', 2)] })
    sock.recv({ type: 'transcriptReread', sessionId: asSessionId('s1') })
    // Another session's frames are not this observer's.
    sock.recv({ type: 'transcriptItems', sessionId: asSessionId('s2'), items: [item('x', 1)] })
    expect(events).toEqual([
      { kind: 'subscribing' },
      { kind: 'items', items: [item('a', 1)] },
      { kind: 'following', rev: 1 },
      { kind: 'items', items: [item('b', 2)] },
      { kind: 'reread' },
    ])
  })

  it('follows again from the held rev on reconnect, and tells the observer first', () => {
    const { hub, sockets } = reconnecting()
    let held = 3
    const events: Event[] = []
    hub.followTranscript(
      asSessionId('s1'),
      () => held,
      (event) => events.push(event),
    )
    held = 9
    sockets[0]?.close()
    vi.advanceTimersByTime(30_000)
    sockets[1]?.open()
    expect(sockets[1]?.parsed()).toContainEqual({
      type: 'transcriptSubscribe',
      sessionId: 's1',
      fromRev: 9,
    })
    expect(events).toEqual([{ kind: 'subscribing' }, { kind: 'subscribing' }])
    vi.useRealTimers()
  })

  it('a refollow sends one follow from the held rev', () => {
    const { hub, sock } = setup()
    hub.connect()
    sock.open()
    let held = 4
    const follow = hub.followTranscript(
      asSessionId('s1'),
      () => held,
      () => {},
    )
    held = 7
    follow.refollow()
    expect(sock.parsed().filter((m) => m.type === 'transcriptSubscribe')).toEqual([
      { type: 'transcriptSubscribe', sessionId: 's1', fromRev: 4 },
      { type: 'transcriptSubscribe', sessionId: 's1', fromRev: 7 },
    ])
  })

  // POD-1132: the agent panel follows at mount; the chat joins once its page is read. The joiner
  // needs the catch-up from its own rev, so the connection follows from the lowest rev held.
  it('a later observer follows again from the lowest rev any observer holds', () => {
    const { hub, sock } = setup()
    hub.connect()
    sock.open()
    hub.followTranscript(
      asSessionId('s1'),
      () => 20,
      () => {},
    )
    hub.followTranscript(
      asSessionId('s1'),
      () => 7,
      () => {},
    )
    expect(sock.parsed().filter((m) => m.type === 'transcriptSubscribe')).toEqual([
      { type: 'transcriptSubscribe', sessionId: 's1', fromRev: 20 },
      { type: 'transcriptSubscribe', sessionId: 's1', fromRev: 7 },
    ])
  })

  it('nothing is sent while disconnected; the follow goes out when the socket opens', () => {
    const { hub, sock } = setup()
    hub.connect()
    hub.followTranscript(
      asSessionId('s1'),
      () => 5,
      () => {},
    )
    expect(sock.parsed().filter((m) => m.type === 'transcriptSubscribe')).toEqual([])
    sock.open()
    expect(sock.parsed()).toContainEqual({
      type: 'transcriptSubscribe',
      sessionId: 's1',
      fromRev: 5,
    })
  })

  it('ignores frames for a closed follow and unsubscribes when the last observer leaves', () => {
    const { hub, sock } = setup()
    hub.connect()
    sock.open()
    const events: Event[] = []
    const follow = hub.followTranscript(
      asSessionId('s1'),
      () => 0,
      (event) => events.push(event),
    )
    follow.close()
    follow.close()
    expect(sock.parsed().filter((m) => m.type === 'transcriptUnsubscribe')).toEqual([
      { type: 'transcriptUnsubscribe', sessionId: 's1' },
    ])
    sock.recv({ type: 'transcriptItems', sessionId: asSessionId('s1'), items: [item('a', 1)] })
    expect(events).toEqual([{ kind: 'subscribing' }])
  })
})

describe('view state', () => {
  function multiSetup() {
    const sockets: FakeSocket[] = []
    const hub = new SocketHub({
      url: 'ws://x',
      makeSocket: () => {
        const s = new FakeSocket()
        sockets.push(s)
        return s
      },
    })
    return { sockets, hub }
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('sends viewState when connected', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    hub.setViewState([asSessionId('s1')], asSessionId('s1'))
    expect(sock.parsed()).toContainEqual({ type: 'viewState', visible: ['s1'], focused: 's1' })
  })

  it('does not send while disconnected but stores it for (re)connect', () => {
    const { sock, hub } = setup()
    hub.setViewState([asSessionId('s1')], asSessionId('s1')) // before connect
    expect(sock.parsed()).not.toContainEqual(expect.objectContaining({ type: 'viewState' }))
    hub.connect()
    sock.open()
    expect(sock.parsed()).toContainEqual({ type: 'viewState', visible: ['s1'], focused: 's1' })
  })

  it('includes the rendered-mode map when modes is provided', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    hub.setViewState([asSessionId('s1'), asSessionId('s2')], asSessionId('s1'), {
      s1: 'native',
      s2: 'chat',
    })
    expect(sock.parsed()).toContainEqual({
      type: 'viewState',
      visible: ['s1', 's2'],
      focused: 's1',
      modes: { s1: 'native', s2: 'chat' },
    })
  })

  it('merges a live renderer lease over layout reports and releases it independently', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    hub.setViewState([asSessionId('s1')], asSessionId('s1'), { s1: 'chat' })

    const release = hub.registerRenderedSession(asSessionId('s1'), {
      mode: 'native',
      focused: true,
    })
    expect(sock.parsed().at(-1)).toEqual({
      type: 'viewState',
      visible: ['s1'],
      focused: 's1',
      modes: { s1: 'native' },
    })

    // A later desktop-layout reaction cannot erase the mobile route's lease.
    hub.setViewState([], null)
    expect(sock.parsed().at(-1)).toEqual({
      type: 'viewState',
      visible: ['s1'],
      focused: 's1',
      modes: { s1: 'native' },
    })

    release()
    expect(sock.parsed().at(-1)).toEqual({ type: 'viewState', visible: [], focused: null })
  })

  it('re-asserts the last view state (with modes) on reconnect', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    hub.setViewState([asSessionId('s1')], asSessionId('s1'), { s1: 'chat' })
    sockets[0]?.close()
    vi.advanceTimersByTime(30_000)
    expect(sockets.length).toBe(2)
    sockets[1]?.open()
    expect(sockets[1]?.parsed()).toContainEqual({
      type: 'viewState',
      visible: ['s1'],
      focused: 's1',
      modes: { s1: 'chat' },
    })
  })

  it('re-asserts the last view state on reconnect', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    hub.setViewState([asSessionId('s1'), asSessionId('s2')], asSessionId('s2'))
    sockets[0]?.close() // backend died / proxy dropped the socket
    vi.advanceTimersByTime(30_000)
    expect(sockets.length).toBe(2)
    sockets[1]?.open()
    expect(sockets[1]?.parsed()).toContainEqual({
      type: 'viewState',
      visible: ['s1', 's2'],
      focused: 's2',
    })
  })

  it('reports a tab release when connected', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    hub.reportTabRelease(asSessionId('s1'))
    expect(sock.parsed()).toContainEqual({ type: 'tabRelease', sessionId: 's1' })
  })

  it('drops a tab release while offline and never replays it on reconnect', () => {
    // A release is an edge, not state: replaying it after a reconnect could
    // kill a shell the operator reopened while offline (POD-4435).
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.reportTabRelease(asSessionId('s1')) // before connect
    hub.connect()
    sockets[0]?.open()
    expect(sockets[0]?.parsed()).not.toContainEqual(expect.objectContaining({ type: 'tabRelease' }))
    sockets[0]?.close()
    vi.advanceTimersByTime(30_000)
    expect(sockets.length).toBe(2)
    sockets[1]?.open()
    expect(sockets[1]?.parsed()).not.toContainEqual(expect.objectContaining({ type: 'tabRelease' }))
  })
})

/** POD-2060: a fleet that lost the same server in the same second must not come
 *  back in lockstep, backoff must reset on evidence of a WORKING server rather
 *  than on TCP open, and out-of-band evidence that the network is back must skip
 *  the remaining wait. */
describe('SocketHub reconnect jitter and connectNow', () => {
  function multiSetup() {
    const sockets: FakeSocket[] = []
    const hub = new SocketHub({
      url: 'ws://x',
      makeSocket: () => {
        const s = new FakeSocket()
        sockets.push(s)
        return s
      },
    })
    return { sockets, hub }
  }

  /** The delay the hub armed its reconnect timer with, taken from the only
   *  timeout scheduled while the socket closes (the heartbeat is stopped first). */
  function scheduledDelay(
    spy: { mockClear: () => void; mock: { calls: unknown[][] } },
    close: () => void,
  ): number {
    spy.mockClear()
    close()
    const delays = spy.mock.calls.map((c: unknown[]) => Number(c[1]))
    expect(delays).toHaveLength(1)
    return delays[0] as number
  }

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('jitters every reconnect delay into [base/2, base) while the base still doubles', () => {
    vi.useFakeTimers()
    const spy = vi.spyOn(globalThis, 'setTimeout')
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open() // the one connection that gets to open; it sends nothing

    let base = 500
    for (let i = 0; i < 8; i += 1) {
      const delay = scheduledDelay(spy, () => sockets.at(-1)?.close())
      expect(delay).toBeGreaterThanOrEqual(base / 2)
      expect(delay).toBeLessThan(base)
      const before = sockets.length
      vi.advanceTimersByTime(delay)
      expect(sockets.length).toBe(before + 1)
      base = Math.min(base * 2, 10_000)
    }
  })

  it('fires at the jittered time, not at the undivided base delay', () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    sockets[0]?.close()
    vi.advanceTimersByTime(249)
    expect(sockets).toHaveLength(1)
    vi.advanceTimersByTime(1) // base 500, random 0 → 250ms
    expect(sockets).toHaveLength(2)
  })

  it('keeps growing the backoff for a server that accepts then drops without traffic', () => {
    vi.useFakeTimers()
    const spy = vi.spyOn(globalThis, 'setTimeout')
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()

    // An accept-then-drop server (auth bounce, half-deployed proxy): every cycle
    // opens, says nothing, and closes. Resetting on TCP open would peg this at 500ms.
    let base = 500
    for (let i = 0; i < 4; i += 1) {
      const delay = scheduledDelay(spy, () => sockets.at(-1)?.close())
      expect(delay).toBeGreaterThanOrEqual(base / 2)
      expect(delay).toBeLessThan(base)
      vi.advanceTimersByTime(delay)
      sockets.at(-1)?.open()
      base = Math.min(base * 2, 10_000)
    }
    expect(base).toBe(8_000)
  })

  it('retries a lost working link promptly, then backs off even if each dial opens', () => {
    vi.useFakeTimers()
    const spy = vi.spyOn(globalThis, 'setTimeout')
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    sockets[0]?.recv({ type: 'welcome', kindTokens: {}, clientId: 'c0' })

    for (const base of [500, 750, 750, 750, 750, 750, 750, 1500, 3000, 6000, 10_000]) {
      const delay = scheduledDelay(spy, () => sockets.at(-1)?.onclose?.({ code: 1006 }))
      expect(delay).toBeGreaterThanOrEqual(base / 2)
      expect(delay).toBeLessThan(base)
      vi.advanceTimersByTime(delay)
      sockets.at(-1)?.open()
    }
    hub.dispose()
  })

  it('resets the backoff on the first inbound message of a connection', () => {
    vi.useFakeTimers()
    const spy = vi.spyOn(globalThis, 'setTimeout')
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    const first = scheduledDelay(spy, () => sockets[0]?.close())
    vi.advanceTimersByTime(first)

    sockets[1]?.open()
    sockets[1]?.recv({ type: 'welcome', kindTokens: {}, clientId: 'c0' }) // the server is really there
    const second = scheduledDelay(spy, () => sockets[1]?.close())
    // Back to the floor's jitter window rather than the doubled one.
    expect(second).toBeGreaterThanOrEqual(250)
    expect(second).toBeLessThan(500)
  })

  it('connectNow skips the pending backoff and connects once', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    sockets[0]?.close()
    expect(sockets).toHaveLength(1)

    hub.connectNow()
    expect(sockets).toHaveLength(2)
    // The pending timer was cleared, so nothing opens a second socket later.
    vi.advanceTimersByTime(30_000)
    expect(sockets).toHaveLength(2)
  })

  it('connectNow resets the backoff so a later drop retries from the floor', () => {
    vi.useFakeTimers()
    const spy = vi.spyOn(globalThis, 'setTimeout')
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    const first = scheduledDelay(spy, () => sockets[0]?.close())
    vi.advanceTimersByTime(first)
    sockets[1]?.close() // still down: base is now 2000
    hub.connectNow()

    const next = scheduledDelay(spy, () => sockets.at(-1)?.close())
    expect(next).toBeGreaterThanOrEqual(250)
    expect(next).toBeLessThan(500)
  })

  it('connectNow does not open a second socket while one is connecting or open', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect() // CONNECTING: the socket exists but has not opened
    hub.connectNow()
    expect(sockets).toHaveLength(1)
    sockets[0]?.open()
    hub.connectNow()
    expect(sockets).toHaveLength(1)
  })

  it('connectNow is a no-op after dispose', () => {
    vi.useFakeTimers()
    const { sockets, hub } = multiSetup()
    hub.connect()
    sockets[0]?.open()
    hub.dispose()
    hub.connectNow()
    expect(sockets).toHaveLength(1)
    vi.advanceTimersByTime(30_000)
    expect(sockets).toHaveLength(1)
  })
})

it('sends client hello and web/mobile URLs that deployed integer-only gates accept', () => {
  // dev/mw HelloMessage uses a non-strict z.object and this integer field.
  const deployedHello = HelloMessage.omit({ wireVersionMin: true }).extend({
    wireVersion: z.number().int().positive().optional(),
  })
  const sent: string[] = []
  const socket: WebSocketLike = {
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      sent.push(data)
    },
    close() {},
  }
  const hub = new SocketHub({
    url: 'ws://compat.test/client',
    makeSocket: () => socket,
  })
  try {
    hub.connect()
    socket.onopen?.({})
    const hello = sent.map((raw) => JSON.parse(raw)).find((frame) => frame.type === 'hello')
    expect(hello).toMatchObject({
      wireVersion: CLIENT_WIRE_VERSION,
      wireVersionMin: MIN_CLIENT_WIRE_VERSION,
    })
    expect(deployedHello.parse(hello).wireVersion).toBe(CLIENT_WIRE_VERSION)
    expect(deployedHello.parse(hello)).not.toHaveProperty('wireVersionMin')
    const urls = [
      parseServerOrigin('https://compat.test')!.wsClientUrl,
      resolveServerConfig({
        protocol: 'https:',
        host: 'compat.test',
        origin: 'https://compat.test',
        search: '',
      }).wsClientUrl,
    ]
    for (const raw of urls) {
      const url = new URL(raw)
      expect(url.searchParams.get('v')).toBe(String(CLIENT_WIRE_VERSION))
      expect(url.searchParams.get('vmin')).toBe(String(MIN_CLIENT_WIRE_VERSION))
      expect(versionSupport(Number(url.searchParams.get('v')))).toBe('ok')
    }
  } finally {
    hub.dispose()
  }
})

it('keeps receipt input through reconnect until the new attached controller acknowledges it', () => {
  vi.useFakeTimers()
  const sockets: FakeSocket[] = []
  const hub = new SocketHub({
    url: 'ws://x',
    makeSocket: () => {
      const socket = new FakeSocket()
      sockets.push(socket)
      return socket
    },
  })
  const id = asSessionId('s1')
  const conn = hub.attach(id)
  hub.connect()
  sockets[0]!.open()
  const welcome = (socket: FakeSocket, clientId: string) =>
    socket.recv({
      type: 'welcome',
      kindTokens: {},
      clientId,
      caps: [],
    })
  const attached = (socket: FakeSocket, controllerId: string | null) =>
    socket.recv({
      type: 'attached',
      sessionId: id,
      controllerId,
      geometry: { cols: 80, rows: 24 },
      epoch: 1,
    })
  conn.sendInput('once\r')
  welcome(sockets[0]!, 'c0')
  expect(sockets[0]!.parsed().filter((msg) => msg.type === 'input')).toHaveLength(0)
  attached(sockets[0]!, 'c0')
  const first = sockets[0]!.parsed().find((msg) => msg.type === 'input')!
  sockets[0]!.close()
  vi.advanceTimersByTime(30_000)
  sockets[1]!.open()
  welcome(sockets[1]!, 'c1')
  expect(sockets[1]!.parsed().filter((msg) => msg.type === 'input')).toHaveLength(0)
  attached(sockets[1]!, null)
  expect(sockets[1]!.parsed()).toContainEqual({ type: 'requestControl', sessionId: id })
  expect(sockets[1]!.parsed().filter((msg) => msg.type === 'input')).toHaveLength(0)
  sockets[1]!.recv({
    type: 'controllerChanged',
    sessionId: id,
    controllerId: 'c1',
    geometry: { cols: 80, rows: 24 },
  })
  expect(sockets[1]!.parsed().find((msg) => msg.type === 'input')).toEqual(first)
  sockets[1]!.recv({
    type: 'terminalInputResult',
    sessionId: id,
    input: first.input as { stream: string; seq: number },
    outcome: 'accepted',
  })
  vi.advanceTimersByTime(1000)
  expect(sockets[1]!.parsed().filter((msg) => msg.type === 'input')).toHaveLength(1)
  hub.dispose()
})

/**
 * TYPING INTO A TERMINAL ANOTHER DEVICE CONTROLS (POD-9256).
 *
 * The mount claims control and types in the same tick. The hub used to judge the
 * input by the controller it still knew, dropped it and called the terminal
 * unreachable for good, while the server was granting the claim.
 */
describe('input typed behind a control claim (POD-9256)', () => {
  const id = asSessionId('s1')
  const geometry = { cols: 65, rows: 40 }
  const claim = { geometry, visible: true, mode: 'native' as const, claimControl: true }
  const inputs = (socket: FakeSocket) => socket.parsed().filter((msg) => msg.type === 'input')
  const control = (socket: FakeSocket, controllerId: string | null) =>
    socket.recv({ type: 'controllerChanged', sessionId: id, controllerId, geometry })
  const answer = (socket: FakeSocket, outcome: 'accepted' | 'rejected') =>
    socket.recv({
      type: 'terminalInputResult',
      sessionId: id,
      input: inputs(socket).at(-1)!.input as { stream: string; seq: number },
      outcome,
    })
  const spectating = () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    sock.recv({ type: 'welcome', kindTokens: {}, clientId: 'c0' })
    const outcomes: string[] = []
    const conn = hub.attach(id, { onOutcome: (outcome) => outcomes.push(outcome) })
    inputAttached(sock, 'other')
    return { sock, hub, conn, outcomes }
  }

  it.each([
    'viewportRequest',
    'requestControl',
  ] as const)('sends the input right behind a %s claim and never calls the terminal unreachable', (kind) => {
    const { sock, hub, conn, outcomes } = spectating()
    if (kind === 'viewportRequest') conn.sendViewportRequest(claim)
    else conn.requestControl()
    conn.sendInput('ls\r')
    const types = sock.parsed().map((msg) => msg.type)
    expect(types.indexOf('input')).toBeGreaterThan(types.indexOf(kind))
    control(sock, 'c0')
    answer(sock, 'accepted')
    expect(inputs(sock)).toHaveLength(1)
    expect(conn.state()).toMatchObject({ role: 'controller', outcome: null })
    expect(outcomes).toEqual([])
    hub.dispose()
  })

  it('keeps input typed before the attach is answered, and claims again behind it', () => {
    const { sock, hub } = setup()
    hub.connect()
    sock.open()
    sock.recv({ type: 'welcome', kindTokens: {}, clientId: 'c0' })
    const conn = hub.attach(id)
    conn.sendViewportRequest(claim)
    conn.sendInput('ls\r')
    expect(inputs(sock)).toHaveLength(0)
    inputAttached(sock, 'other')
    const types = sock.parsed().map((msg) => msg.type)
    expect(types.slice(-2)).toEqual(['requestControl', 'input'])
    expect(conn.state().outcome).toBeNull()
    hub.dispose()
  })

  it.each([
    'accepted',
    'rejected',
  ] as const)('drops waiting input when another device takes control before a late %s receipt', (outcome) => {
    const { sock, hub, conn } = spectating()
    conn.sendInput('x')
    expect(inputs(sock)).toHaveLength(0)
    expect(conn.state()).toMatchObject({ role: 'spectator', outcome: null })

    conn.requestControl()
    control(sock, 'c0')
    conn.sendInput('y')
    conn.sendInput('a')
    conn.sendInput('b')
    control(sock, 'other')
    answer(sock, outcome)
    expect(conn.state()).toMatchObject({ role: 'spectator', outcome: null })
    control(sock, 'c0')
    expect(inputs(sock)).toHaveLength(1)
    hub.dispose()
  })

  it('says so when the server refuses the claim and the input behind it', () => {
    const { sock, hub, conn, outcomes } = spectating()
    conn.sendViewportRequest(claim)
    conn.sendInput('x')
    answer(sock, 'rejected')
    expect(outcomes).toEqual(['unreachable'])
    expect(conn.state().outcome).toBe('unreachable')
    // The claim is spent: nothing more is sent on its strength.
    conn.sendInput('y')
    expect(inputs(sock)).toHaveLength(1)
    hub.dispose()
  })

  it.each([
    'output',
    'control',
    'an accepted input',
  ] as const)('a terminal that refused input is reachable again on %s', (proof) => {
    const { sock, hub, conn } = spectating()
    control(sock, 'c0')
    conn.sendInput('x')
    answer(sock, 'rejected')
    expect(conn.state().outcome).toBe('unreachable')
    if (proof === 'output')
      sock.recv({ type: 'outputFrame', sessionId: id, seq: 1, epoch: 1, data: b64('$ ') })
    else if (proof === 'control') control(sock, 'c0')
    else {
      conn.sendInput('y')
      answer(sock, 'accepted')
    }
    expect(conn.state().outcome).toBeNull()
    hub.dispose()
  })

  it.each([
    'unauthorized',
    'unsupported',
  ] as const)('output never clears the server refusal %s', (outcome) => {
    const { sock, hub, conn } = spectating()
    sock.recv({ type: 'terminalOutcome', sessionId: id, outcome })
    sock.recv({ type: 'outputFrame', sessionId: id, seq: 1, epoch: 1, data: b64('$ ') })
    control(sock, 'other')
    expect(conn.state().outcome).toBe(outcome)
    hub.dispose()
  })
})
