import { CLIENT_WIRE_VERSION } from '@podium/protocol'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
/**
 * SIZING PLAN ASSUMPTION TESTS — server half (POD-3235, spec artifact SPEC-0b.md rev 2).
 *
 * Every factual claim the terminal-sizing plan (POD-3190) makes about TODAY's
 * server code, executed rather than read. Three reviews of that plan changed no
 * model rule and still found ~20 errors in its DESCRIPTION of this code, all of
 * them from reading — so each claim gets a test that runs against the real
 * classes, and stage 1 (POD-3239) deletes the machinery only with these green.
 *
 * These are CHARACTERIZATION tests: they pin what the code does now, including
 * the parts stage 1 intends to change. When stage 1 changes a behaviour it
 * rewrites the matching claim in the same commit — see SPEC-1.md's acceptance.
 */

import {
  asMachineId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  type Geometry,
  type SessionId,
  SessionMeta,
} from '@podium/model'
import { type ServerMessage, SessionTerminalStatePayload } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClientPrincipal } from '../../gateway/client-principal'
import { userClientPrincipal } from '../../gateway/client-principal'
import type { ClientConn } from '../../gateway/client-registry'
import { SessionRegistry } from '../../relay'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { runStarted } from '../../test-support/session-run'
import { SessionClientControl } from './client-control'
import { SessionInbox } from './inbox'
import type { Session } from './session'
import { Session as SessionClass } from './session'
import { DEFAULT_GEOMETRY } from './session-shared'
import { SessionTerminal } from './terminal'

const SESSION = asSessionId('s-sizing')
const MACHINE = asMachineId('m-sizing')
const OWNER = asUserId(firstAdminMemberId())
const GEO: Geometry = { cols: 80, rows: 24 }

type Sent = ClientConn & { sent: ServerMessage[]; principal: ClientPrincipal }

function makeClient(id: string): Sent {
  const sent: ServerMessage[] = []
  return {
    id,
    principal: userClientPrincipal(id, OWNER, 'admin'),
    send: (m: ServerMessage) => sent.push(m),
    workspaceId: SELF_HOSTED_WORKSPACE_ID,
    viewports: new Map(),
    attached: new Set(),
    caps: new Set(),
    wireVersion: CLIENT_WIRE_VERSION,
    transcriptSubs: new Set(),
    visible: true,
    viewVisible: new Set(),
    focused: null,
    viewModes: {},
    sent,
  }
}

/** The real SessionTerminal over a recording daemon channel. */
function makeTerminal(geometry: Geometry = GEO): {
  terminal: SessionTerminal
  toDaemon: ControlMessage[]
} {
  const toDaemon: ControlMessage[] = []
  const terminal = new SessionTerminal({
    sessionId: SESSION,
    agentKind: 'claude-code',
    geometry: { ...geometry },
    toDaemon: (m) => toDaemon.push(m),
  })
  return { terminal, toDaemon }
}

/** A client that is attached, has this session visible in native mode, and is controller. */
function controllerOf(terminal: SessionTerminal, id = 'c1'): Sent {
  const client = makeClient(id)
  client.viewVisible.add(SESSION)
  client.viewModes = { [SESSION]: 'native' }
  terminal.attachClient(client)
  expect(terminal.controllerId).toBe(client.id)
  return client
}

const geometryFrames = (client: Sent) =>
  client.sent.filter(
    (m): m is Extract<ServerMessage, { type: 'geometry' }> => m.type === 'geometry',
  )
const resizesTo = (toDaemon: ControlMessage[]) =>
  toDaemon
    .filter((m): m is Extract<ControlMessage, { type: 'resize' }> => m.type === 'resize')
    .map((m) => ({ cols: m.cols, rows: m.rows }))
const redraws = (toDaemon: ControlMessage[]) => toDaemon.filter((m) => m.type === 'redraw')

/** The registry exposes its live Session map only internally; the sizing claims
 *  need the real object, not the published row. */
interface InternalRegistry {
  modules: { sessions: { sessions: Map<string, Session> } }
}

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const r of registries.splice(0)) await r.dispose()
})

/** A session's size as a client learns it: the `session.terminalState` topic (POD-6764). */
const terminalState = async (reg: SessionRegistry, sessionId: SessionId) =>
  await reg.modules.sessions.liveTopics.snapshot('session.terminalState', sessionId)

async function registryFor(): Promise<{ reg: SessionRegistry; daemon: ControlMessage[] }> {
  const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
  registries.push(reg)
  const daemon: ControlMessage[] = []
  await attachHostDaemon(reg, (m) => daemon.push(m))
  return { reg, daemon }
}
const spawns = (daemon: ControlMessage[]) =>
  daemon.filter((m): m is Extract<ControlMessage, { type: 'spawn' }> => m.type === 'spawn')

// ---------------------------------------------------------------------------
// C3 (server half)
// ---------------------------------------------------------------------------

describe('C3: attach keeps the screen and never automatically redraws (SPEC v4 B3)', () => {
  it('a fresh attach carries the current geometry without a redraw', () => {
    const { terminal, toDaemon } = makeTerminal({ cols: 120, rows: 40 })
    const client = makeClient('c-fresh')
    terminal.attachClient(client)
    expect(client.sent.find((m) => m.type === 'attached')).toMatchObject({
      geometry: { cols: 120, rows: 40 },
      resumed: true,
    })
    expect(redraws(toDaemon)).toEqual([])
  })

  it('output before attach does not trigger a redraw or a replay', () => {
    const { terminal, toDaemon } = makeTerminal()
    terminal.setPictures(false)
    terminal.onFrame(Buffer.from('hello').toString('base64'))
    const client = makeClient('c-live')
    terminal.attachClient(client)
    expect(client.sent.find((m) => m.type === 'attached')).toMatchObject({ resumed: true })
    expect(client.sent.filter((m) => m.type === 'outputFrame')).toEqual([])
    expect(redraws(toDaemon)).toEqual([])
  })

  it('an attach before the first bind waits without a redraw', () => {
    const { terminal, toDaemon } = makeTerminal()
    const client = makeClient('c-waiting')
    terminal.attachClient(client)
    terminal.acceptOutput(Buffer.from('before bind'), 1)
    expect(client.sent.filter((m) => m.type === 'outputFrame')).toEqual([])
    expect(redraws(toDaemon)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// C4
// ---------------------------------------------------------------------------

describe('C4 (REWRITTEN for POD-3239 B6): a refused request still records its viewport — and is now COUNTED, not silent', () => {
  it('a non-controller resize records the viewport and then refuses: no daemon resize, no broadcast — and the refusal is counted', () => {
    const { terminal, toDaemon } = makeTerminal()
    const controller = controllerOf(terminal, 'c-controller')
    const spectator = makeClient('c-spectator')
    spectator.viewVisible.add(SESSION)
    terminal.attachClient(spectator)
    toDaemon.length = 0
    controller.sent.length = 0
    spectator.sent.length = 0

    terminal.handleResize(spectator.id, 200, 60)

    // The DROP is not total — the viewport IS recorded before the gate returns.
    expect(spectator.viewports.get(SESSION)).toEqual({ cols: 200, rows: 60 })
    expect(terminal.geometry).toEqual(GEO)
    expect(resizesTo(toDaemon)).toEqual([])
    expect(geometryFrames(controller)).toEqual([])
    expect(geometryFrames(spectator)).toEqual([])
    // Still nothing on the wire tells the CLIENT its request went nowhere — the
    // model does not add a refusal frame — but the drop is no longer invisible
    // to the operator: the session counts it (POD-3239 B6, the "silent request
    // drops: yes → counted" row of MODEL.md's table).
    expect(spectator.sent).toEqual([])
    expect(terminal.requestsGated).toBe(1)

    // ARMING CHECK — the controller's resize on the same fixture DOES reach the
    // daemon, and does NOT move the counter. It broadcasts nothing: a forward
    // never writes the copy, the daemon's report does (POD-4771).
    controller.viewVisible.add(SESSION)
    terminal.handleResize(controller.id, 100, 32)
    expect(resizesTo(toDaemon)).toEqual([{ cols: 100, rows: 32 }])
    expect(geometryFrames(spectator)).toEqual([])
    expect(terminal.requestsGated).toBe(1)
  })

  it('the CONTROLLER is dropped just as silently when the session is not in its viewVisible', () => {
    const { terminal, toDaemon } = makeTerminal()
    const client = makeClient('c-hidden')
    terminal.attachClient(client) // controller by first-attach, but nothing visible
    expect(terminal.controllerId).toBe(client.id)
    toDaemon.length = 0
    client.sent.length = 0

    terminal.handleResize(client.id, 200, 60)

    expect(client.viewports.get(SESSION)).toEqual({ cols: 200, rows: 60 })
    expect(terminal.geometry).toEqual(GEO)
    expect(resizesTo(toDaemon)).toEqual([])
    expect(client.sent).toEqual([])
    expect(terminal.requestsGated).toBe(1)
  })

  it('an UNATTACHED client id is dropped and records nothing at all — and is not counted either', () => {
    const { terminal, toDaemon } = makeTerminal()
    terminal.handleResize('c-nobody', 200, 60)
    expect(terminal.geometry).toEqual(GEO)
    expect(resizesTo(toDaemon)).toEqual([])
    // Deliberately NOT counted: there is no viewer here to have been refused.
    // The counter measures refusals of real renderers, and folding in frames
    // from connections that are not attached would make it unreadable.
    expect(terminal.requestsGated).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// C5
// ---------------------------------------------------------------------------

describe('C5: viewState deletes the viewport when a session leaves visible-and-native; reconcileActiveRenderer then refuses to promote', () => {
  function makeSession(): Session {
    return new SessionClass({
      sessionId: SESSION,
      durableLabel: 'podium-s-sizing',
      agentKind: 'claude-code',
      cwd: '/w',
      title: 'w',
      origin: { kind: 'spawn' },
      createdAt: '2026-06-03T00:00:00.000Z',
      geometry: GEO,
      machineId: MACHINE,
      ownerUserId: OWNER,
      toDaemon: vi.fn(),
    })
  }

  /**
   * The REAL SessionInbox — `reconcileActiveRenderer` reads only `getSession`
   * and `authorizeDrive`, and the refusal under test is its own `viewports.has`
   * guard, which a hand-written mirror in a fixture would silently drop.
   */
  function realInbox(session: Session): SessionInbox {
    return new SessionInbox({
      getSession: (id: SessionId) => (id === SESSION ? session : undefined),
      authorizeDrive: async () => true,
    } as never)
  }

  function control(session: Session, inbox: SessionInbox): SessionClientControl {
    return new SessionClientControl({
      sessions: new Map([[SESSION, session]]),
      state: { replayDrafts: vi.fn(), handleDraftEdit: vi.fn() } as never,
      inbox,
      machinesForPrincipal: () => [],
      browserOpen: { submitCallback: vi.fn(), dismiss: vi.fn() } as never,
      mutate: (_id: SessionId, change: (s: Session) => void) => change(session),
      broadcastSessions: vi.fn(),
      pushPriorities: vi.fn(),
      setDraft: vi.fn(),
      editDraft: vi.fn(),
      sessionOwner: async () => ({ owner: OWNER, grants: [] }),
      machineUseFor: async () => 'granted' as const,
    } as never)
  }

  it('leaving VISIBLE deletes the viewport', async () => {
    const session = makeSession()
    const ctl = control(session, realInbox(session))
    const client = makeClient('c-view')
    await ctl.onFrame(client.principal, client, { type: 'attach', sessionId: SESSION })
    await ctl.onFrame(client.principal, client, {
      type: 'viewState',
      visible: [SESSION],
      focused: SESSION,
      modes: { [SESSION]: 'native' },
    })
    client.viewports.set(SESSION, { cols: 150, rows: 50 })

    await ctl.onFrame(client.principal, client, { type: 'viewState', visible: [], focused: null })
    expect(client.viewports.has(SESSION)).toBe(false)
  })

  it('staying visible but switching OFF native (chat) also deletes the viewport', async () => {
    const session = makeSession()
    const ctl = control(session, realInbox(session))
    const client = makeClient('c-chat')
    await ctl.onFrame(client.principal, client, { type: 'attach', sessionId: SESSION })
    await ctl.onFrame(client.principal, client, {
      type: 'viewState',
      visible: [SESSION],
      focused: SESSION,
      modes: { [SESSION]: 'native' },
    })
    client.viewports.set(SESSION, { cols: 150, rows: 50 })

    await ctl.onFrame(client.principal, client, {
      type: 'viewState',
      visible: [SESSION],
      focused: SESSION,
      modes: { [SESSION]: 'chat' },
    })
    expect(client.viewports.has(SESSION)).toBe(false)
  })

  it('reconcileActiveRenderer refuses to promote a sole renderer whose viewport was just deleted', async () => {
    const session = makeSession()
    const inbox = realInbox(session)
    const ctl = control(session, inbox)

    // Two natives: the desktop holds control, the phone renders too.
    const desktop = makeClient('c-desktop')
    const phone = makeClient('c-phone')
    for (const c of [desktop, phone]) {
      await ctl.onFrame(c.principal, c, { type: 'attach', sessionId: SESSION })
      await ctl.onFrame(c.principal, c, {
        type: 'viewState',
        visible: [SESSION],
        focused: SESSION,
        modes: { [SESSION]: 'native' },
      })
    }
    expect(session.terminal.controllerId).toBe('c-desktop')

    // The phone HAS a viewport, so it would be promotable...
    phone.viewports.set(SESSION, { cols: 62, rows: 36 })
    // ...but its own viewState (going to chat, then back to native) deletes it.
    await ctl.onFrame(phone.principal, phone, {
      type: 'viewState',
      visible: [SESSION],
      focused: SESSION,
      modes: { [SESSION]: 'chat' },
    })
    expect(phone.viewports.has(SESSION)).toBe(false)
    await ctl.onFrame(phone.principal, phone, {
      type: 'viewState',
      visible: [SESSION],
      focused: SESSION,
      modes: { [SESSION]: 'native' },
    })

    // The desktop leaves native. The phone is now the SOLE native renderer —
    // and is refused, because it has no recorded viewport.
    await ctl.onFrame(desktop.principal, desktop, {
      type: 'viewState',
      visible: [SESSION],
      focused: SESSION,
      modes: { [SESSION]: 'chat' },
    })
    expect(session.terminal.activeNativeRenderers().map((c) => c.id)).toEqual(['c-phone'])
    expect(await inbox.reconcileActiveRenderer(SESSION)).toBe(false)
    expect(session.terminal.controllerId).toBe('c-desktop')

    // With a viewport it promotes — proving the refusal above is the viewport
    // guard and not some other precondition.
    phone.viewports.set(SESSION, { cols: 62, rows: 36 })
    expect(await inbox.reconcileActiveRenderer(SESSION)).toBe(true)
    expect(session.terminal.controllerId).toBe('c-phone')
  })
})

// ---------------------------------------------------------------------------
// C6 (REWRITTEN for POD-3239 B6)
// ---------------------------------------------------------------------------

describe('C6: the daemon report is a writer of the copy — it writes and announces only a change (POD-4771 rule 3)', () => {
  /** Two attached clients and NO controller — `revokeController` is the only
   *  transition that reaches that state without emptying the client set, which
   *  matters: a fixture with nobody attached could not tell "broadcasts nothing"
   *  from "there was nobody to broadcast to". */
  function uncontrolledWithWatchers(): {
    terminal: SessionTerminal
    toDaemon: ControlMessage[]
    watchers: Sent[]
  } {
    const { terminal, toDaemon } = makeTerminal()
    const a = controllerOf(terminal, 'c-a')
    const b = makeClient('c-b')
    b.viewVisible.add(SESSION)
    b.viewModes = { [SESSION]: 'native' }
    terminal.attachClient(b)
    terminal.revokeController()
    expect(terminal.controllerId).toBeNull()
    expect(terminal.clientCount).toBe(2)
    a.sent.length = 0
    b.sent.length = 0
    toDaemon.length = 0
    return { terminal, toDaemon, watchers: [a, b] }
  }

  /**
   * THE CLAIM THIS REPLACES. `adoptGeometryIfUncontrolled` moved W only when
   * nobody held control, bumped the revision, and told NOBODY — so a spectator
   * kept rendering a grid the pty had already left, and a controlled session
   * ignored the daemon outright. Both halves are gone: a report is a report.
   */
  it('uncontrolled: the report moves the copy and IS broadcast', () => {
    const { terminal, toDaemon, watchers } = uncontrolledWithWatchers()

    terminal.applyDaemonGeometry({ cols: 120, rows: 40 })

    expect(terminal.geometry).toEqual({ cols: 120, rows: 40 })
    for (const w of watchers) {
      expect(geometryFrames(w)).toEqual([
        { type: 'geometry', sessionId: SESSION, cols: 120, rows: 40 },
      ])
    }
    // A report is not a request: nothing goes back DOWN to the daemon.
    expect(resizesTo(toDaemon)).toEqual([])
  })

  it('WITH a controller it still writes — control does not own the size any more', () => {
    const { terminal } = makeTerminal()
    const owner = controllerOf(terminal, 'c-owner')
    owner.sent.length = 0

    terminal.applyDaemonGeometry({ cols: 200, rows: 60 })

    expect(terminal.geometry).toEqual({ cols: 200, rows: 60 })
    expect(geometryFrames(owner).length).toBe(1)
  })

  it('an EQUAL report writes nothing and announces nothing', () => {
    const { terminal, watchers } = uncontrolledWithWatchers()

    expect(terminal.applyDaemonGeometry({ ...GEO })).toBe(false)

    expect(terminal.geometry).toEqual(GEO)
    for (const w of watchers) expect(geometryFrames(w)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// C13
// ---------------------------------------------------------------------------

describe('C13 (REWRITTEN for POD-4771): a statement at the size last asked for is not a resize at all', () => {
  it('same-size statement after the bind: nothing pushed to the daemon, nothing broadcast', () => {
    // WHAT CHANGED. The old path pushed the winsize down and broadcast a frame
    // whatever the numbers said, so a claim at an unchanged size cost a SIGWINCH
    // and a TUI repaint for no change — half of 0a's observed double resize.
    // Rule 4 makes reveal ALWAYS send its claim, which would have made that cost
    // routine, so the server forwards only a box that differs from the size it
    // last asked for — which the daemon's bind sets to the size the pty has.
    const { terminal, toDaemon } = makeTerminal()
    terminal.bind({ ...GEO })
    const controller = controllerOf(terminal, 'c-same')
    const spectator = makeClient('c-same-spectator')
    terminal.attachClient(spectator)
    toDaemon.length = 0
    controller.sent.length = 0
    spectator.sent.length = 0

    terminal.handleResize(controller.id, GEO.cols, GEO.rows) // exactly the current size

    expect(resizesTo(toDaemon)).toEqual([])
    expect(geometryFrames(spectator)).toEqual([])
    // It was not REFUSED either — it was accepted and found to be a no-op.
    expect(terminal.requestsGated).toBe(0)
    // The measurement is still on file, which is what sole-renderer promotion needs.
    expect(controller.viewports.get(SESSION)).toEqual({ cols: 80, rows: 24 })
  })

  it('ARMED: a DIFFERENT size does reach the daemon, so the silence above is the same-size rule', () => {
    const { terminal, toDaemon } = makeTerminal()
    terminal.bind({ ...GEO })
    const controller = controllerOf(terminal, 'c-diff')
    toDaemon.length = 0
    terminal.handleResize(controller.id, 120, 40)
    expect(resizesTo(toDaemon)).toEqual([{ cols: 120, rows: 40 }])
    // Forwarded only: the copy waits for the daemon's report.
    expect(terminal.geometry).toEqual(GEO)
  })
})

// ---------------------------------------------------------------------------
// C15
// ---------------------------------------------------------------------------

describe('C15: spawn hardcodes DEFAULT_GEOMETRY, create() accepts no geometry, wake uses the stored one', () => {
  it('DEFAULT_GEOMETRY is 80x24 and is what a spawn frame and the terminal state both carry', async () => {
    expect(DEFAULT_GEOMETRY).toEqual({ cols: 80, rows: 24 })
    const { reg, daemon } = await registryFor()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)

    expect(spawns(daemon).at(-1)?.geometry).toEqual({ cols: 80, rows: 24 })
    expect(await terminalState(reg, sessionId)).toMatchObject({ geometry: { cols: 80, rows: 24 } })
  })

  it('create() has no geometry parameter: an extra key is not read, and the spawn is still 80x24', async () => {
    const { reg, daemon } = await registryFor()
    const input = { agentKind: 'shell' as const, cwd: '/w' }
    // @ts-expect-error — the claim: SessionStart.create accepts NO geometry. If a
    // geometry input is ever added this line stops erroring and typecheck fails,
    // which is the point.
    input.geometry = { cols: 200, rows: 60 }
    const { sessionId } = await reg.modules.sessions.createSession(input)
    await runStarted(reg, sessionId)

    expect(spawns(daemon).at(-1)?.geometry).toEqual({ cols: 80, rows: 24 })
    expect(await terminalState(reg, sessionId)).toMatchObject({ geometry: { cols: 80, rows: 24 } })
  })

  it('wake carries the STORED geometry, not the default', async () => {
    const { reg, daemon } = await registryFor()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    // A resurrect only respawns a session it can resume; without the ref it
    // reports ok and sends the daemon nothing.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'claude-session', value: 'abc-123' },
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/w',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })
    const session = (reg as unknown as InternalRegistry).modules.sessions.sessions.get(sessionId)
    expect(session).toBeDefined()

    // Move the server's copy the way it really moves: the daemon reports it.
    session?.terminal.applyDaemonGeometry({ cols: 132, rows: 43 })
    expect(session?.terminal.geometry).toEqual({ cols: 132, rows: 43 })

    await reg.modules.sessions.hibernateSession({ sessionId })
    daemon.length = 0
    expect(await reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })).toMatchObject({
      ok: true,
    })
    await runStarted(reg, sessionId)

    // The stored grid, NOT DEFAULT_GEOMETRY — the one spawn path that carries a
    // viewer-derived size, and it carries it from the server's cache.
    expect(spawns(daemon).at(-1)?.geometry).toEqual({ cols: 132, rows: 43 })
  })
})

// ---------------------------------------------------------------------------
// C10 (server + wire half; the "nobody reads it" half is in terminal-client)
// ---------------------------------------------------------------------------

describe('C10: the terminal state topic carries the server size to the client; the record has none (POD-6764)', () => {
  it('the record carries no geometry, and the topic value REFUSES to go without one', async () => {
    const { reg } = await registryFor()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    const row = (await reg.modules.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === sessionId,
    )
    expect(row).toBeDefined()
    expect(SessionMeta.safeParse(row).success).toBe(true)
    expect(row).not.toHaveProperty('geometry')

    const value = await terminalState(reg, sessionId)
    expect(SessionTerminalStatePayload.safeParse(value).success).toBe(true)
    const { geometry: _dropped, ...withoutGeometry } = value as SessionTerminalStatePayload
    const refused = SessionTerminalStatePayload.safeParse(withoutGeometry)
    expect(refused.success).toBe(false)
    expect(refused.error?.issues.some((i) => i.path.join('.') === 'geometry')).toBe(true)
  })

  it('the topic value tracks the terminal geometry, so the value the panel reads is the server W', async () => {
    const { reg } = await registryFor()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/w',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })
    const session = (reg as unknown as InternalRegistry).modules.sessions.sessions.get(sessionId)
    session?.terminal.applyDaemonGeometry({ cols: 132, rows: 43 })

    expect(await terminalState(reg, sessionId)).toMatchObject({ geometry: { cols: 132, rows: 43 } })
  })
})

// ---------------------------------------------------------------------------
// POD-3279: a bind that carries NO geometry
// ---------------------------------------------------------------------------

/**
 * STAGE 3 OF THE SIZING REBUILD. `BindMessage.geometry` is optional now, and its
 * absence is a statement: "I attached, I applied nothing, W is unknown to me."
 * Before this the reattach bind carried `msg.geometry` — the size the SERVER had
 * just told the daemon — so the server read its own belief back as a daemon
 * report and flipped `geometryState` from `unknown` to `current` on a reconnect
 * that had confirmed nothing.
 *
 * The rendered grid is deliberately unchanged by all of this (MODEL rule 6):
 * last-known still renders, because inside this system only a daemon can have
 * moved it. What changes is whether the row CLAIMS the number is confirmed.
 */
describe('POD-3279: a bind without geometry keeps the copy and announces nothing', () => {
  /** A live session on the host daemon, bound once at 132x43 and watched. */
  async function boundSession(): Promise<{
    reg: SessionRegistry
    daemon: ControlMessage[]
    sessionId: SessionId
    session: Session
    watcher: Sent
  }> {
    const { reg, daemon } = await registryFor()
    const { sessionId } = await reg.modules.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
    })
    await runStarted(reg, sessionId)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/w',
      agentKind: 'claude-code',
      geometry: { cols: 132, rows: 43 },
    })
    const session = (reg as unknown as InternalRegistry).modules.sessions.sessions.get(
      sessionId,
    ) as Session
    const watcher = makeClient('c-watch')
    watcher.viewVisible.add(sessionId)
    watcher.viewModes = { [sessionId]: 'native' }
    session.terminal.attachClient(watcher)
    watcher.sent.length = 0
    daemon.length = 0
    return { reg, daemon, sessionId, session, watcher }
  }

  const bareBind = (
    sessionId: SessionId,
  ): Extract<import('@podium/protocol/daemon').DaemonMessage, { type: 'bind' }> => ({
    type: 'bind',
    sessionId,
    cmd: `podium-host attach /run/hosts/podium-${sessionId}.sock`,
    cwd: '/w',
    agentKind: 'claude-code',
  })

  it('after a detach, a bare bind keeps the copy — same grid, no frame', async () => {
    const { reg, sessionId, session, watcher } = await boundSession()

    // The daemon holding the bridge went away.
    reg.gateway.detachDaemon(reg.sessionStore.hostMachine!.id)
    expect(session.status).toBe('live')
    watcher.sent.length = 0

    const send: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => send.push(m))
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bareBind(sessionId))

    // The session is bound again — the bind is still proof the agent is there.
    expect(session.status).toBe('live')
    // Nothing reported a size, so the last-known copy stands and nothing moved.
    expect(session.terminal.geometry).toEqual({ cols: 132, rows: 43 })
    expect(geometryFrames(watcher)).toEqual([])
  })

  it('ARMED: the same bind WITH a geometry reports, so the silence above is the absence', async () => {
    const { reg, sessionId, session, watcher } = await boundSession()
    reg.gateway.detachDaemon(reg.sessionStore.hostMachine!.id)
    watcher.sent.length = 0

    await attachHostDaemon(reg, () => {})
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      ...bareBind(sessionId),
      geometry: { cols: 200, rows: 60 },
    })

    expect(session.terminal.geometry).toEqual({ cols: 200, rows: 60 })
    expect(geometryFrames(watcher)).toEqual([{ type: 'geometry', sessionId, cols: 200, rows: 60 }])
  })

  it('the terminal state carries the last-known copy after a bare bind', async () => {
    const { reg, sessionId } = await boundSession()
    reg.gateway.detachDaemon(reg.sessionStore.hostMachine!.id)
    await attachHostDaemon(reg, () => {})
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bareBind(sessionId))

    expect(await terminalState(reg, sessionId)).toMatchObject({ geometry: { cols: 132, rows: 43 } })
  })
})
