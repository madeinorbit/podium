/**
 * VIEWER CATCH-UP THROUGH A REAL SERVER (POD-4912, SPEC v4 B2 done-when).
 *
 * A real server, real `/client` websockets and the real session write chain;
 * the daemon is played through the gateway's own routing seams, so the order
 * of every frame is the test's to choose. That is what the N2 regression needs
 * (POD-3190 artifact 53, H1): after a server restart the reset picture that
 * follows a bind can be routed BEFORE the bind's durable write has applied the
 * session's geometry, because that write queues behind every earlier write of
 * the session. The viewer that reattached before the bind must still end up
 * with the picture — an idle agent prints nothing that would repaint it.
 *
 * THE DAEMON HERE KEEPS THE DAEMON'S RULES (POD-7760): it sends a session's
 * output only while the last `sessionPriority` said `attached: true`, and it
 * answers a `redraw` with `replayRequired` with a picture of the session's
 * current screen only for a watched session that has a terminal. `print` is a
 * program printing: the screen always moves, the link carries it only when
 * watched.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asMachineId,
  asSessionId,
  firstAdminMemberId,
  type MachineId,
  type SessionId,
} from '@podium/model'
import {
  CAP_REPO_ROOT_CHECK,
  CAP_SESSION_ACCESS,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
  CLIENT_WIRE_VERSION,
  decodeBinaryEnvelope,
  PtyOutputBinaryMetadata,
  type ServerMessage,
} from '@podium/protocol'
import {
  CAP_MACHINE_REPORTS_V1,
  CAP_MACHINE_SESSIONS_HELD_V1,
  type ControlMessage,
} from '@podium/protocol/daemon'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { startServer } from '../server'
import { loginTestClient } from '../test-support/client-auth'
import { followed } from '../test-support/followed-fields'
import { attachHostDaemon } from '../test-support/host-daemon'
import { liveDial } from '../test-support/live-dial'
import { IN_PROCESS_DAEMON_LINK } from './daemon-link-kind'

const priorStateDir = process.env.PODIUM_STATE_DIR
const CLIENT_PASSWORD = 'picture-catchup-client-password'

type Handle = Awaited<ReturnType<typeof startServer>>

interface Viewer {
  ws: WebSocket
  /** Every PTY payload this viewer received, in order. */
  payloads: string[]
  json: ServerMessage[]
  text(): string
}

async function connectViewer(
  port: number,
  cookieHeader: string,
  sessionId: SessionId,
): Promise<Viewer> {
  const ws = new WebSocket(liveDial(`ws://127.0.0.1:${port}/client?cap=sync.http.v1`), {
    headers: { Cookie: cookieHeader },
  })
  const payloads: string[] = []
  const json: ServerMessage[] = []
  ws.on('message', (raw, isBinary) => {
    if (isBinary) {
      const decoded = decodeBinaryEnvelope(new Uint8Array(raw as Buffer), PtyOutputBinaryMetadata)
      if (decoded.metadata.sessionId === sessionId)
        payloads.push(Buffer.from(decoded.payload).toString('latin1'))
      return
    }
    json.push(JSON.parse(raw.toString()) as ServerMessage)
  })
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  ws.send(
    JSON.stringify({
      type: 'hello',
      clientId: '',
      viewport: { cols: 80, rows: 24, dpr: 1 },
      caps: [CAP_TERMINAL_OUTPUT_BINARY_V1, 'sync.http.v1'],
      wireVersion: CLIENT_WIRE_VERSION,
    }),
  )
  // The attach is routed once the hello has been answered.
  await until(() => json.some((m) => m.type === 'welcome'))
  ws.send(JSON.stringify({ type: 'attach', sessionId }))
  await until(
    () => json.some((m) => m.type === 'attached' && m.sessionId === sessionId),
    10_000,
    () =>
      `no attached; got ${JSON.stringify(json.map((m) => ('outcome' in m ? `${m.type}:${m.outcome}` : m.type)))}`,
  )
  return { ws, payloads, json, text: () => payloads.join('') }
}

async function until(
  pred: () => boolean,
  timeoutMs = 10_000,
  why: () => string = () => 'timed out waiting',
): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(why())
    await new Promise((r) => setTimeout(r, 10))
  }
}

const picture = (sessionId: SessionId, text: string, cols: number, rows: number) => ({
  type: 'ptyPicture' as const,
  sessionId,
  reason: 'reset' as const,
  cols,
  rows,
  bytes: Buffer.from(text, 'latin1'),
})
const data = (sessionId: SessionId, text: string) => ({
  sessionId,
  sourceFrames: 1,
  bytes: Buffer.from(text, 'latin1'),
})

describe('viewer catch-up through a real server', () => {
  let stateDir: string
  let handle: Handle
  let machineId: MachineId
  let cookieHeader: string
  let originalPassword: string | undefined
  const toDaemon: ControlMessage[] = []
  /** The daemon's side: what each session's screen shows, and who is watched. */
  const screens = new Map<SessionId, string>()
  const watched = new Set<SessionId>()
  /** Sessions with a terminal on the daemon (a bind or birth was sent). */
  const terminals = new Set<SessionId>()
  /** Off: the test plays the host's pictures itself. */
  let autoAnswer = true

  function daemonReceives(msg: ControlMessage): void {
    toDaemon.push(msg)
    if (msg.type === 'sessionPriority') {
      if (msg.attached) watched.add(msg.sessionId)
      else watched.delete(msg.sessionId)
    }
    if (msg.type === 'redraw' && msg.replayRequired) {
      const sid = msg.sessionId
      if (!autoAnswer || !watched.has(sid) || !terminals.has(sid)) return
      // The host answers in its place in the stream, after the frame that asked.
      queueMicrotask(() => {
        handle.registry.gateway.routeDaemonOutput(
          machineId,
          picture(sid, `\x1bc<${screens.get(sid) ?? ''}>`, 80, 24),
        )
      })
    }
  }

  /** The program prints: its screen moves; the link carries it only while watched. */
  function print(sid: SessionId, text: string): void {
    screens.set(sid, (screens.get(sid) ?? '') + text)
    if (watched.has(sid)) handle.registry.gateway.routeDaemonOutput(machineId, data(sid, text))
  }

  const linkOrder = (sid: SessionId) =>
    toDaemon
      .filter((m) => 'sessionId' in m && m.sessionId === sid)
      .filter((m) => m.type === 'sessionPriority' || m.type === 'redraw')
      .map((m) =>
        m.type === 'sessionPriority'
          ? `priority:${m.attached ? 'attached' : 'not-attached'}`
          : `redraw${m.replayRequired ? ':ask' : ''}${m.hard ? ':hard' : ''}`,
      )

  const bind = (sessionId: SessionId, cols: number, rows: number) => {
    terminals.add(sessionId)
    return handle.registry.gateway.routeDaemonFrame(machineId, {
      type: 'bind',
      sessionId,
      cmd: 'shell',
      cwd: '/repo',
      agentKind: 'shell',
      geometry: { cols, rows },
      pictures: true,
    })
  }

  async function boot(): Promise<void> {
    handle = await startServer({
      apiAndMachineInOneProcessForTests: true,
      skipSyncWorkerForTests: true,
      port: 0,
    })
    machineId = handle.registry.live.machines.hostMachine!.id
    cookieHeader = (
      await loginTestClient({
        origin: `http://127.0.0.1:${handle.port}`,
        password: CLIENT_PASSWORD,
      })
    ).cookieHeader
    await attachHostDaemon(handle.registry, daemonReceives, { linkRows: 'process' })
  }

  beforeAll(async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'podium-picture-catchup-'))
    writeFileSync(
      join(stateDir, 'config.json'),
      JSON.stringify({ configVersion: 2, mode: 'all-in-one', persistence: 'systemd' }),
    )
    process.env.PODIUM_STATE_DIR = stateDir
    originalPassword = process.env.PODIUM_PASSWORD
    process.env.PODIUM_PASSWORD = CLIENT_PASSWORD
    await boot()
  })

  afterAll(async () => {
    await handle?.close()
    if (priorStateDir === undefined) delete process.env.PODIUM_STATE_DIR
    else process.env.PODIUM_STATE_DIR = priorStateDir
    if (originalPassword === undefined) delete process.env.PODIUM_PASSWORD
    else process.env.PODIUM_PASSWORD = originalPassword
    rmSync(stateDir, { recursive: true, force: true })
  })

  async function shellSession(): Promise<SessionId> {
    const { sessionId } = await handle.registry.live.sessions.createSession({
      agentKind: 'shell',
      cwd: '/repo',
      machineId,
    })
    return asSessionId(sessionId)
  }

  it('opening a session nobody watched: attached, then one ask, then the picture and live output', async () => {
    const sid = await shellSession()
    await bind(sid, 80, 24)
    print(sid, 'printed while nobody watched')
    expect(linkOrder(sid)).not.toContain('priority:attached')
    const viewer = await connectViewer(handle.port, cookieHeader, sid)
    // On the one ordered link: the daemon learns the session is watched, then is asked.
    expect(linkOrder(sid).filter((item) => item !== 'priority:not-attached')).toEqual([
      'priority:attached',
      'redraw:ask',
    ])
    await until(() => viewer.text().length > 0)
    // A byte printed between the picture and the first live frame: once, in order.
    print(sid, '|between')
    print(sid, '|live')
    await until(() => viewer.text().endsWith('|live'))
    expect(viewer.text()).toBe('\x1bc<printed while nobody watched>|between|live')
    expect(viewer.json.find((m) => m.type === 'attached')).toMatchObject({ resumed: true })
    viewer.ws.close()
    await until(() => linkOrder(sid).at(-1) === 'priority:not-attached')
  })

  it('a second device of a watched session is served from the cache and asks nothing', async () => {
    const sid = await shellSession()
    await bind(sid, 80, 24)
    print(sid, 'screen')
    const first = await connectViewer(handle.port, cookieHeader, sid)
    await until(() => first.text() === '\x1bc<screen>')
    print(sid, '+tail')
    const second = await connectViewer(handle.port, cookieHeader, sid)
    await until(() => second.text() === '\x1bc<screen>+tail')
    expect(linkOrder(sid).filter((item) => item === 'redraw:ask')).toHaveLength(1)
    first.ws.close()
    second.ws.close()
  })

  it('a session that printed while nobody watched shows its current screen, not an old one', async () => {
    const sid = await shellSession()
    await bind(sid, 80, 24)
    print(sid, 'one')
    const first = await connectViewer(handle.port, cookieHeader, sid)
    await until(() => first.text() === '\x1bc<one>')
    first.ws.close()
    await until(() => linkOrder(sid).at(-1) === 'priority:not-attached')
    print(sid, ' two')
    const later = await connectViewer(handle.port, cookieHeader, sid)
    await until(() => later.text().length > 0)
    expect(later.text()).toBe('\x1bc<one two>')
    later.ws.close()
  })

  it('a terminal born while a device is attached: one ask at the birth, then its first output', async () => {
    const sid = await shellSession()
    // The device opens the session before its program has a terminal.
    const viewer = await connectViewer(handle.port, cookieHeader, sid)
    expect(linkOrder(sid)).not.toContain('redraw:ask')
    terminals.add(sid)
    await handle.registry.gateway.routeDaemonFrame(machineId, {
      type: 'geometryApplied',
      sessionId: sid,
      geometry: { cols: 80, rows: 24 },
      cause: 'request',
      birth: true,
      pictures: true,
    })
    expect(linkOrder(sid).slice(-2)).toEqual(['priority:attached', 'redraw:ask'])
    await until(() => viewer.text() === '\x1bc<>')
    print(sid, 'first output')
    await until(() => viewer.text() === '\x1bc<>first output')
    viewer.ws.close()
  })

  it.each([
    'a park and a wake',
    'a restart of the session',
  ])('after %s the device that stayed attached gets a picture and live output by itself', async () => {
    const sid = await shellSession()
    await bind(sid, 80, 24)
    print(sid, 'before')
    const viewer = await connectViewer(handle.port, cookieHeader, sid)
    await until(() => viewer.text() === '\x1bc<before>')
    // The terminal goes away with the program; the daemon forgets the watch with it.
    terminals.delete(sid)
    watched.delete(sid)
    screens.set(sid, '')
    const asksBefore = linkOrder(sid).filter((item) => item === 'redraw:ask').length
    // The new terminal binds: the server states the watch again, then asks.
    await bind(sid, 80, 24)
    expect(linkOrder(sid).slice(-2)).toEqual(['priority:attached', 'redraw:ask'])
    expect(linkOrder(sid).filter((item) => item === 'redraw:ask')).toHaveLength(asksBefore + 1)
    await until(() => viewer.text().endsWith('\x1bc<>'))
    print(sid, 'again')
    await until(() => viewer.text().endsWith('\x1bc<>again'))
    viewer.ws.close()
  })

  it('after a move to another machine, that machine is told the watch at its bind, then asked', async () => {
    const sid = await shellSession()
    await bind(sid, 80, 24)
    print(sid, 'on the first machine')
    const viewer = await connectViewer(handle.port, cookieHeader, sid)
    await until(() => viewer.text() === '\x1bc<on the first machine>')
    const other = asMachineId('machine-moved-to')
    const store = handle.registry.sessionStore
    await store.machines.upsertMachine({
      id: other,
      name: 'Other',
      hostname: 'other',
      tokenHash: 'other',
      ownerUserId: await firstAdminMemberId(store),
      assignment: { server: false, agentExecution: true },
    })
    const onOther: ControlMessage[] = []
    const otherPeer = (m: ControlMessage) => {
      onOther.push(m)
    }
    handle.registry.daemonLinks.connected(other, IN_PROCESS_DAEMON_LINK, otherPeer)
    await handle.registry.gateway.attachDaemon(other, otherPeer, [
      CAP_SESSION_ACCESS,
      CAP_REPO_ROOT_CHECK,
      CAP_MACHINE_SESSIONS_HELD_V1,
      CAP_MACHINE_REPORTS_V1,
    ])
    // The session now runs on the other machine; its new terminal binds there.
    const session = handle.registry.live.sessions.sessions.get(sid)
    if (!session) throw new Error('no session')
    followed(session).machineId = other
    onOther.length = 0
    await handle.registry.gateway.routeDaemonFrame(other, {
      type: 'bind',
      sessionId: sid,
      cmd: 'shell',
      cwd: '/repo',
      agentKind: 'shell',
      geometry: { cols: 80, rows: 24 },
      pictures: true,
    })
    const told = onOther.filter(
      (m) => (m.type === 'sessionPriority' || m.type === 'redraw') && m.sessionId === sid,
    )
    expect(told).toEqual([
      expect.objectContaining({ type: 'sessionPriority', sessionId: sid, attached: true }),
      { type: 'redraw', sessionId: sid, replayRequired: true },
    ])
    // That machine's host answers; the device is served without doing anything.
    handle.registry.gateway.routeDaemonOutput(other, picture(sid, '\x1bc<moved>', 80, 24))
    handle.registry.gateway.routeDaemonOutput(other, data(sid, '+live'))
    await until(() => viewer.text().endsWith('\x1bc<moved>+live'))
    viewer.ws.close()
    handle.registry.gateway.detachDaemon(other)
  })

  it('link back: devices that stayed attached are served one fresh picture after the bind', async () => {
    const sid = await shellSession()
    await bind(sid, 80, 24)
    print(sid, 'up')
    const viewer = await connectViewer(handle.port, cookieHeader, sid)
    await until(() => viewer.text() === '\x1bc<up>')
    handle.registry.gateway.detachDaemon(machineId)
    watched.clear()
    terminals.clear()
    print(sid, ' while down')
    await attachHostDaemon(handle.registry, daemonReceives, { linkRows: 'process' })
    // The machine came back: it is told the watch at the connect, then the bind asks once.
    expect(watched.has(sid)).toBe(true)
    await bind(sid, 80, 24)
    await until(() => viewer.text() === '\x1bc<up>\x1bc<up while down>')
    viewer.ws.close()
  })

  it('a controller change leaves no viewer blank', async () => {
    const sid = await shellSession()
    await bind(sid, 80, 24)
    print(sid, 'P')
    const a = await connectViewer(handle.port, cookieHeader, sid)
    const b = await connectViewer(handle.port, cookieHeader, sid)
    await until(() => a.text() === '\x1bc<P>' && b.text() === '\x1bc<P>')
    b.ws.send(JSON.stringify({ type: 'requestControl', sessionId: sid }))
    // The epoch changed: both are owed and served again, instead of a blank clear.
    await until(() => a.text() === '\x1bc<P>\x1bc<P>' && b.text() === '\x1bc<P>\x1bc<P>')
    a.ws.close()
    b.ws.close()
  })

  it("a spectator's redraw asks for a picture and never reaches the program", async () => {
    const sid = await shellSession()
    await bind(sid, 80, 24)
    print(sid, 'P')
    const controller = await connectViewer(handle.port, cookieHeader, sid)
    await until(() => controller.text() === '\x1bc<P>')
    const spectator = await connectViewer(handle.port, cookieHeader, sid)
    await until(() => spectator.text() === '\x1bc<P>')
    const redrawsOf = () => toDaemon.filter((m) => m.type === 'redraw' && m.sessionId === sid)
    const before = redrawsOf().length
    spectator.ws.send(JSON.stringify({ type: 'redrawRequest', sessionId: sid }))
    await until(() => redrawsOf().length > before)
    expect(redrawsOf().at(-1)).toEqual({ type: 'redraw', sessionId: sid, replayRequired: true })
    await until(() => spectator.text() === '\x1bc<P>\x1bc<P>\x1bc<P>')
    const afterSpectator = redrawsOf().length
    controller.ws.send(JSON.stringify({ type: 'redrawRequest', sessionId: sid }))
    await until(() => redrawsOf().length > afterSpectator)
    expect(redrawsOf().at(-1)).toEqual({
      type: 'redraw',
      sessionId: sid,
      replayRequired: true,
      hard: true,
    })
    controller.ws.close()
    spectator.ws.close()
  })

  it('N2: after a server restart an idle agent is not blank, even with its bind held in the write chain', async () => {
    const sid = await shellSession()
    await bind(sid, 80, 24)

    // The server restarts. Its sessions come back from the database with no
    // picture, no pictures flag and no viewers.
    await handle.close()
    toDaemon.length = 0
    await boot()
    // The host's picture below is played by hand, at the size the pty has now.
    autoAnswer = false
    const viewer = await connectViewer(handle.port, cookieHeader, sid)

    // The daemon rebinds at a new size (the pty was resized while the server
    // was down) and, right behind the bind on the same ordered link, the host's
    // reset picture arrives. The bind's durable write is held behind an earlier
    // write of this session, as a reattach storm holds it.
    const session = handle.registry.live.sessions.sessions.get(sid)
    if (!session) throw new Error('session did not come back')
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const blocker = handle.registry.live.sessions.repository.persist(
      handle.registry.live.sessions.serverWriter,
      session,
      () => held,
    )
    const bound = bind(sid, 100, 30)
    handle.registry.gateway.routeDaemonOutput(
      machineId,
      picture(sid, '\x1bc<IDLE AGENT SCREEN>', 100, 30),
    )
    await new Promise((r) => setTimeout(r, 50))
    // Not servable yet: the picture is 100x30 and the session still says 80x24.
    expect(viewer.text()).not.toContain('<IDLE AGENT SCREEN>')
    release()
    await blocker
    await bound
    // The bind's geometry lands, and that alone serves the owed viewer.
    await until(() => viewer.text().includes('<IDLE AGENT SCREEN>'))
    expect(viewer.text().endsWith('\x1bc<IDLE AGENT SCREEN>')).toBe(true)
    viewer.ws.close()
  })
})
