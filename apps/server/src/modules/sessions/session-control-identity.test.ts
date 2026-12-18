import { CLIENT_WIRE_VERSION } from '@podium/protocol'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
/**
 * POD-1081 integration-shaped tests over SessionClientControl:
 * attach visibility + machine use, take-control policy, agent revoke at apply.
 */

import {
  asMachineId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  type SessionId,
  type UserId,
} from '@podium/model'
import type { ServerMessage } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import type { ClientPrincipal } from '../../gateway/client-principal'
import { userClientPrincipal } from '../../gateway/client-principal'
import type { ClientConn } from '../../gateway/client-registry'
import { operationLoader } from '../../store/executor/operation-loader'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { SessionClientControl } from './client-control'
import type { SessionInbox } from './inbox'
import type { Session } from './session'
import { Session as SessionClass } from './session'

const geo = { cols: 80, rows: 24 }
const MACHINE = asMachineId('m-home')
const SESSION = asSessionId('s-shared')
const OWNER = asUserId(firstAdminMemberId())
const ALICE = asUserId('user:alice')

function makeSession(toDaemon: (m: ControlMessage) => void = vi.fn()): Session {
  return new SessionClass({
    sessionId: SESSION,
    durableLabel: 'podium-s-shared',
    agentKind: 'claude-code',
    cwd: '/w',
    title: 'w',
    origin: { kind: 'spawn' },
    createdAt: '2026-06-03T00:00:00.000Z',
    geometry: geo,
    machineId: MACHINE,
    ownerUserId: OWNER,
    toDaemon,
  })
}

function makeClient(
  id: string,
  user: UserId = OWNER,
  role: 'admin' | 'member' = 'admin',
): ClientConn & { sent: ServerMessage[]; principal: ClientPrincipal } {
  const sent: ServerMessage[] = []
  return {
    id,
    principal: userClientPrincipal(id, user, role),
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

function control(opts: {
  session: Session
  owner?: { owner: UserId; grants?: string[] } | undefined
  machineUse?: 'granted' | 'denied' | 'absent'
  occupancy?: number
}): SessionClientControl {
  const sessions = new Map<SessionId, Session>([[SESSION, opts.session]])
  // Built first so inbox can close over authorizeDrive after construction.
  let ctl!: SessionClientControl
  const inbox = {
    handleControllerInput: vi.fn(),
    requestControl: async (
      principal: ClientPrincipal,
      client: ClientConn,
      sessionId: SessionId,
      geometry?: { cols: number; rows: number },
    ) => {
      // Mirror production: policy gate then transfer.
      if (!(await ctl.authorizeDrive(principal, sessionId))) {
        client.send({ type: 'terminalOutcome', sessionId, outcome: 'unauthorized' })
        return
      }
      opts.session.terminal.requestControl(client.id, geometry)
    },
    reconcileActiveRenderer: async (sessionId: SessionId) => {
      const [sole, second] = opts.session.terminal.activeNativeRenderers()
      if (!sole || second || !(await ctl.authorizeDrive(sole.principal, sessionId))) return
      opts.session.terminal.requestControl(sole.id)
    },
    handleResize: vi.fn(),
    reconcileGeometry: vi.fn(),
  } as unknown as SessionInbox

  ctl = new SessionClientControl({
    sessions,
    publication: { schedule: vi.fn(), prioritize: vi.fn() } as never,
    state: { replayDrafts: vi.fn(), handleDraftEdit: vi.fn() } as never,
    inbox,
    browserOpen: { submitCallback: vi.fn(), dismiss: vi.fn() } as never,
    mutate: (_id: SessionId, change: (s: Session) => void) => change(opts.session),
    broadcastSessions: vi.fn(),
    pushPriorities: vi.fn(),
    setDraft: vi.fn(),
    editDraft: vi.fn(),
    // Both authorization ports are REQUIRED (POD-333). A fixture that omitted
    // `sessionOwner` used to get an OPEN attach; now it must say who the owner
    // is, and `owner: undefined` means "absent or invisible" — which denies,
    // rather than skipping the check.
    sessionOwner: async () => opts.owner,
    machineUseFor: async () => opts.machineUse ?? 'granted',
    sessionOccupancyCount: () => opts.occupancy,
    follows: { follow: vi.fn(async () => {}), unfollow: vi.fn() },
  } as never)
  return ctl
}

describe('POD-1081 attach + take-control policy', () => {
  it('FAILS CLOSED when no owner can be resolved — even for the admin (POD-333)', async () => {
    // The half-migration this replaced: `sessionOwner` and `machineUseFor` were
    // OPTIONAL ports, and an unwired `sessionOwner` returned `true` from
    // authorizeAttach outright while `machineUseFor` defaulted to `'granted'`.
    // Production wired both, so nothing was exposed — but a gate that is skipped
    // when a dependency is missing is one refactor from being an unwired gate,
    // and docs/multi-user-readiness.md §3.1.4 M4 requires the opposite default.
    //
    // Both ports are required now (a fixture that omits one is a TYPE error:
    // TS2739, which is how the last fixture in this file was found). This pins
    // the RUNTIME half: an owner that cannot be resolved denies, and it denies
    // the instance admin too — "unknown owner, but you're an admin" is exactly
    // the operator-fallback being deleted.
    const session = makeSession()
    const ctl = control({ session, owner: undefined, machineUse: 'granted' })
    const admin = makeClient('c-admin', OWNER, 'admin')
    await ctl.onFrame(admin.principal, admin, { type: 'attach', sessionId: SESSION })
    expect(admin.sent).toContainEqual({
      type: 'terminalOutcome',
      sessionId: SESSION,
      outcome: 'unauthorized',
    })
    expect(session.terminal.clientCount).toBe(0)
  })

  it('denies DRIVE with an unresolvable owner, so requestControl cannot bypass attach', async () => {
    const session = makeSession()
    const ctl = control({ session, owner: undefined, machineUse: 'granted' })
    const admin = makeClient('c-admin2', OWNER, 'admin')
    expect(await ctl.authorizeDrive(admin.principal, SESSION)).toBe(false)
  })

  it('denies attach when the principal cannot see the session', async () => {
    const session = makeSession()
    const ctl = control({
      session,
      owner: { owner: OWNER, grants: [] }, // alice not on the list
      machineUse: 'granted',
    })
    const alice = makeClient('c-alice', ALICE, 'member')
    await ctl.onFrame(alice.principal, alice, { type: 'attach', sessionId: SESSION })
    expect(alice.sent).toContainEqual({
      type: 'terminalOutcome',
      sessionId: SESSION,
      outcome: 'unauthorized',
    })
    expect(session.terminal.clientCount).toBe(0)
  })

  it('denies attach when session is shared but machine use is refused', async () => {
    // THE back-door test: session grant alone must not open a PTY.
    const session = makeSession()
    const ctl = control({
      session,
      owner: { owner: OWNER, grants: [ALICE] },
      machineUse: 'denied',
    })
    const alice = makeClient('c-alice', ALICE, 'member')
    await ctl.onFrame(alice.principal, alice, { type: 'attach', sessionId: SESSION })
    expect(alice.sent).toContainEqual({
      type: 'terminalOutcome',
      sessionId: SESSION,
      outcome: 'unauthorized',
    })
    expect(session.terminal.clientCount).toBe(0)
  })

  it('returns a typed reason instead of attaching a Claude SDK Native view', async () => {
    const session = makeSession()
    session.driverId = 'claude-sdk'
    session.attachKinds = []
    const ctl = control({
      session,
      owner: { owner: OWNER, grants: [] },
      machineUse: 'granted',
    })
    const owner = makeClient('c-owner-native-gap', OWNER, 'admin')

    await ctl.onFrame(owner.principal, owner, { type: 'attach', sessionId: SESSION })

    expect(owner.sent).toContainEqual({
      type: 'terminalOutcome',
      sessionId: SESSION,
      outcome: 'unsupported',
      detail: "Runtime driver 'claude-sdk' does not support a Native view",
    })
    expect(owner.attached).not.toContain(SESSION)
    expect(session.terminal.clientCount).toBe(0)
  })

  it('refuses attach to a legacy grantee and to an admin who is not the owner (POD-6283)', async () => {
    const session = makeSession()
    const ctl = control({
      session,
      // A legacy grant on the session: kept, and read as nothing.
      owner: { owner: ALICE, grants: [OWNER] },
      machineUse: 'granted',
    })
    // OWNER is an admin here and holds the old grant: neither reaches Alice's session.
    const admin = makeClient('c-admin', OWNER, 'admin')
    await ctl.onFrame(admin.principal, admin, { type: 'attach', sessionId: SESSION })
    expect(admin.sent).toContainEqual({
      type: 'terminalOutcome',
      sessionId: SESSION,
      outcome: 'unauthorized',
    })
    expect(admin.attached).not.toContain(SESSION)
    expect(session.terminal.clientCount).toBe(0)

    // The counterfactual: the owner attaches and holds control.
    const alice = makeClient('c-alice', ALICE, 'member')
    await ctl.onFrame(alice.principal, alice, { type: 'attach', sessionId: SESSION })
    expect(session.terminal.controllerId).toBe('c-alice')
    expect(session.terminal.controllerIdentity).toEqual({ kind: 'user', user: ALICE })
  })

  it('refuses a transcript subscription to anyone but the owner (POD-6283)', async () => {
    const session = makeSession()
    const ctl = control({ session, owner: { owner: OWNER }, machineUse: 'granted' })
    const alice = makeClient('c-alice', ALICE, 'admin')
    const follow = { type: 'transcriptSubscribe', sessionId: SESSION, fromRev: 0 } as const
    await ctl.onFrame(alice.principal, alice, follow)
    expect(alice.transcriptSubs.has(SESSION)).toBe(false)
    const owner = makeClient('c-owner', OWNER, 'member')
    await ctl.onFrame(owner.principal, owner, follow)
    expect(owner.transcriptSubs.has(SESSION)).toBe(true)
  })

  it('refuses requestControl when the principal may only watch', async () => {
    const session = makeSession()
    // Owner attaches first and holds control.
    const owner = makeClient('c-owner', OWNER, 'admin')
    session.terminal.attachClient(owner)

    const ctl = control({
      session,
      // Alice can watch (on grants) but driveGrantees empty via authorizeDrive
      // which uses the same grants list for both — simulate read-only by denying
      // drive at the machine layer while still... actually authorizeDrive uses
      // the same grants for watch and drive when not split. Use a custom gate:
      owner: { owner: OWNER, grants: [] }, // alice not grantee → no drive
      machineUse: 'granted',
    })
    // Attach alice as spectator via direct terminal (already past attach gate).
    const alice = makeClient('c-alice', ALICE, 'member')
    session.terminal.attachClient(alice)
    alice.sent.length = 0

    await ctl.onFrame(alice.principal, alice, { type: 'requestControl', sessionId: SESSION })
    expect(alice.sent).toContainEqual({
      type: 'terminalOutcome',
      sessionId: SESSION,
      outcome: 'unauthorized',
    })
    expect(session.terminal.controllerId).toBe('c-owner')
  })

  it('preempts control for the owner’s other device and broadcasts identity', async () => {
    const toDaemon: ControlMessage[] = []
    const session = makeSession((m) => toDaemon.push(m))
    const desktop = makeClient('c-desktop', OWNER, 'admin')
    session.terminal.attachClient(desktop)

    const ctl = control({ session, owner: { owner: OWNER }, machineUse: 'granted' })
    const phone = makeClient('c-phone', OWNER, 'admin')
    session.terminal.attachClient(phone)
    phone.viewVisible = new Set([SESSION])
    desktop.sent.length = 0
    phone.sent.length = 0

    await ctl.onFrame(phone.principal, phone, {
      type: 'requestControl',
      sessionId: SESSION,
      geometry: { cols: 62, rows: 36 },
    })
    expect(session.terminal.controllerId).toBe('c-phone')
    expect(session.terminal.controllerIdentity).toEqual({ kind: 'user', user: OWNER })
    // The claim's box is forwarded; the copy waits for the daemon's report.
    expect(toDaemon).toContainEqual({ type: 'resize', sessionId: SESSION, cols: 62, rows: 36 })
    expect(desktop.sent).toContainEqual(
      expect.objectContaining({
        type: 'controllerChanged',
        controllerId: 'c-phone',
        controllerIdentity: { kind: 'user', user: OWNER },
      }),
    )
  })

  it('auto-controls only for the sole active native renderer, not a chat-only peer', async () => {
    const session = makeSession()
    const ctl = control({
      session,
      owner: { owner: OWNER, grants: [] },
      machineUse: 'granted',
    })
    const desktop = makeClient('c-desktop', OWNER, 'admin')
    const phone = makeClient('c-phone', OWNER, 'admin')
    await ctl.onFrame(desktop.principal, desktop, { type: 'attach', sessionId: SESSION })
    await ctl.onFrame(phone.principal, phone, { type: 'attach', sessionId: SESSION })

    await ctl.onFrame(desktop.principal, desktop, {
      type: 'viewState',
      visible: [SESSION],
      focused: SESSION,
      modes: { [SESSION]: 'native' },
    })
    await ctl.onFrame(phone.principal, phone, {
      type: 'viewState',
      visible: [SESSION],
      focused: SESSION,
      modes: { [SESSION]: 'native' },
    })
    expect(session.terminal.controllerId).toBe('c-desktop')
    phone.viewports.set(SESSION, { cols: 62, rows: 36 })

    // The same person's desktop remains in the session room but switches to
    // structured Chat. Only the phone consumes native geometry, so it becomes
    // controller automatically.
    await ctl.onFrame(desktop.principal, desktop, {
      type: 'viewState',
      visible: [SESSION],
      focused: SESSION,
      modes: { [SESSION]: 'chat' },
    })
    expect(session.terminal.controllerId).toBe('c-phone')
  })
})

describe('holding frames authorize before restoring a parked session', () => {
  const frames = [
    { type: 'attach', sessionId: SESSION },
    { type: 'transcriptSubscribe', sessionId: SESSION, fromRev: 0 },
  ] as const

  function parked(machineUse: 'granted' | 'denied' = 'granted') {
    const session = makeSession()
    const sessions = new Map<SessionId, Session>()
    const readRows = vi.fn(
      async (ids: readonly SessionId[]) =>
        new Map(ids.filter((id) => id === SESSION).map((id) => [id, { owner: OWNER }])),
    )
    const rows = operationLoader(readRows, { perOperation: true })
    const acquire = vi.fn(async (id: SessionId) => {
      if (!(await rows.load(id))) return undefined
      sessions.set(id, session)
      return session
    })
    const release = vi.fn((id: SessionId) => sessions.delete(id))
    const ensureTranscript = vi.fn(async () => {})
    const setDraft = vi.fn(),
      editDraft = vi.fn()
    const follows = { follow: vi.fn(async () => {}), unfollow: vi.fn() }
    const ctl = new SessionClientControl({
      sessions,
      residency: { acquire, release, tryEvict: vi.fn() },
      ensureTranscript,
      state: { replayDrafts: vi.fn() } as never,
      inbox: { reconcileActiveRenderer: vi.fn() } as unknown as SessionInbox,
      browserOpen: {} as never,
      mutate: (_id, change) => change(session),
      broadcastSessions: vi.fn(),
      pushPriorities: vi.fn(),
      setDraft,
      editDraft,
      sessionOwner: async (id) => (sessions.has(id) ? { owner: OWNER } : await rows.load(id)),
      machineUseFor: async () => machineUse,
      onTabRelease: vi.fn(),
      follows,
    })
    return {
      ctl,
      follows,
      session,
      sessions,
      readRows,
      acquire,
      release,
      ensureTranscript,
      setDraft,
      editDraft,
    }
  }

  it.each(frames)('refuses another member before $type can restore anything', async (frame) => {
    const w = parked()
    const member = makeClient('member', ALICE, 'member')
    await w.ctl.onFrame(member.principal, member, frame)
    expect(w.acquire).not.toHaveBeenCalled()
    expect(w.release).not.toHaveBeenCalled()
    expect(w.ensureTranscript).not.toHaveBeenCalled()
    expect(w.setDraft).not.toHaveBeenCalled()
    expect(w.editDraft).not.toHaveBeenCalled()
    expect(w.sessions.size).toBe(0)
    expect(member.attached.size).toBe(0)
    expect(member.transcriptSubs.size).toBe(0)
    expect(member.sent).toEqual(
      frame.type === 'attach'
        ? [{ type: 'terminalOutcome', sessionId: SESSION, outcome: 'unauthorized' }]
        : [],
    )
  })

  it('refuses an owner’s attach before restoring when machine use is denied', async () => {
    const w = parked('denied')
    const owner = makeClient('owner')
    await w.ctl.onFrame(owner.principal, owner, frames[0])
    expect(w.acquire).not.toHaveBeenCalled()
    expect(w.ensureTranscript).not.toHaveBeenCalled()
    expect(owner.sent).toEqual([
      { type: 'terminalOutcome', sessionId: SESSION, outcome: 'unauthorized' },
    ])
  })

  it.each(
    frames,
  )('gives absent and private sessions the same $type refusal without a lease', async (frame) => {
    const w = parked()
    const member = makeClient('member', ALICE, 'member')
    await w.ctl.onFrame(member.principal, member, frame)
    const denied = member.sent.splice(0)
    const absent = asSessionId('missing')
    await w.ctl.onFrame(member.principal, member, { ...frame, sessionId: absent })
    expect(member.sent).toEqual(denied.map((m) => ({ ...m, sessionId: absent })))
    expect(w.acquire).not.toHaveBeenCalled()
    expect(w.ensureTranscript).not.toHaveBeenCalled()
  })

  it('admits the owner to attach with one row read for authorization and restore', async () => {
    const w = parked()
    const owner = makeClient('owner')
    await w.ctl.onFrame(owner.principal, owner, frames[0])
    expect(w.readRows).toHaveBeenCalledTimes(1)
    expect(w.acquire).toHaveBeenCalledExactlyOnceWith(SESSION, 'client.attach')
    expect(w.release).toHaveBeenCalledExactlyOnceWith(SESSION)
    expect(w.ensureTranscript).toHaveBeenCalledExactlyOnceWith(w.session)
    expect(owner.attached).toContain(SESSION)
  })

  it('follows for the owner from the store without restoring the session (POD-9057)', async () => {
    const w = parked()
    const owner = makeClient('owner')
    await w.ctl.onFrame(owner.principal, owner, frames[1])
    expect(w.readRows).toHaveBeenCalledTimes(1)
    expect(w.acquire).not.toHaveBeenCalled()
    expect(w.ensureTranscript).not.toHaveBeenCalled()
    expect(w.sessions.size).toBe(0)
    expect(w.follows.follow).toHaveBeenCalledExactlyOnceWith(owner, SESSION, 0)
    expect(owner.transcriptSubs).toContain(SESSION)
    await w.ctl.onFrame(owner.principal, owner, {
      type: 'transcriptUnsubscribe',
      sessionId: SESSION,
    })
    expect(w.follows.unfollow).toHaveBeenCalledExactlyOnceWith(owner.id, SESSION)
    expect(owner.transcriptSubs).not.toContain(SESSION)
  })

  it.each([
    OWNER,
    ALICE,
  ])('forwards draft rows as %s without acquiring a resident session', async (user) => {
    // POD-8153: draft-row services own authorization. This adapter must preserve
    // the caller for both principals; registry and draft-replay exercise the gates.
    const w = parked()
    const client = makeClient('draft-sender', user, 'member')
    await w.ctl.onFrame(client.principal, client, {
      type: 'setSessionDraft',
      sessionId: SESSION,
      text: 'draft',
    })
    expect(w.setDraft).toHaveBeenCalledExactlyOnceWith(client.principal, client, SESSION, 'draft')
    const edit = { type: 'draftEdit', sessionId: SESSION, baseRev: 0, text: 'new draft' } as const
    await w.ctl.onFrame(client.principal, client, edit)
    expect(w.editDraft).toHaveBeenCalledExactlyOnceWith(client.principal, client, edit)
    expect(w.readRows).not.toHaveBeenCalled()
    expect(w.acquire).not.toHaveBeenCalled()
    expect(w.release).not.toHaveBeenCalled()
    expect(w.ensureTranscript).not.toHaveBeenCalled()
    expect(w.sessions.size).toBe(0)
  })

  it('releases the authorized lease even if transcript replay fails', async () => {
    const w = parked()
    const owner = makeClient('owner')
    w.ensureTranscript.mockRejectedValueOnce(new Error('replay failed'))
    await expect(w.ctl.onFrame(owner.principal, owner, frames[0])).rejects.toThrow('replay failed')
    expect(w.release).toHaveBeenCalledExactlyOnceWith(SESSION)
  })
})

describe('POD-1081 two-principal identity (not "the only connection")', () => {
  it('records the DRIVER socket, and a second person can never become it (POD-6283)', async () => {
    // Vacuity trap: a fixture with one socket cannot tell "records driver" from
    // "records the only connection" (POD-1424 class). Two sockets of the owner,
    // and a second person who is refused.
    const session = makeSession()
    const ctl = control({ session, owner: { owner: OWNER }, machineUse: 'granted' })
    const desktop = makeClient('c-desktop', OWNER, 'admin')
    const phone = makeClient('c-phone', OWNER, 'admin')
    const alice = makeClient('c-alice', ALICE, 'admin')

    await ctl.onFrame(desktop.principal, desktop, { type: 'attach', sessionId: SESSION })
    expect(session.terminal.controllerId).toBe('c-desktop')
    await ctl.onFrame(phone.principal, phone, { type: 'attach', sessionId: SESSION })
    expect(session.terminal.controllerId).toBe('c-desktop')

    // Another person, admin or not, attaches nothing and takes nothing.
    await ctl.onFrame(alice.principal, alice, { type: 'attach', sessionId: SESSION })
    await ctl.onFrame(alice.principal, alice, { type: 'requestControl', sessionId: SESSION })
    expect(session.terminal.controllerId).toBe('c-desktop')
    expect(session.terminal.controllerIdentity).toEqual({ kind: 'user', user: OWNER })

    // The phone takes control — the controller MUST flip to it.
    desktop.sent.length = 0
    await ctl.onFrame(phone.principal, phone, { type: 'requestControl', sessionId: SESSION })
    expect(session.terminal.controllerId).toBe('c-phone')
    expect(desktop.sent).toContainEqual(
      expect.objectContaining({ type: 'controllerChanged', controllerId: 'c-phone' }),
    )
  })

  it('two claimants: second preemption wins; first observes controllerChanged', async () => {
    const session = makeSession()
    const ctl = control({ session, owner: { owner: OWNER }, machineUse: 'granted' })
    const desktop = makeClient('c-desktop', OWNER, 'admin')
    const phone = makeClient('c-phone', OWNER, 'admin')
    await ctl.onFrame(desktop.principal, desktop, { type: 'attach', sessionId: SESSION })
    await ctl.onFrame(phone.principal, phone, { type: 'attach', sessionId: SESSION })

    // Race: both request control. Last apply wins (preemption); both see the outcome.
    desktop.sent.length = 0
    phone.sent.length = 0
    await ctl.onFrame(phone.principal, phone, { type: 'requestControl', sessionId: SESSION })
    expect(session.terminal.controllerId).toBe('c-phone')
    await ctl.onFrame(desktop.principal, desktop, { type: 'requestControl', sessionId: SESSION })
    expect(session.terminal.controllerId).toBe('c-desktop')
    // The phone (previous driver) observed the reclamation.
    expect(phone.sent).toContainEqual(
      expect.objectContaining({ type: 'controllerChanged', controllerId: 'c-desktop' }),
    )
  })

  it('payload attribution is inert — transport principal wins (ADR 3 D7)', async () => {
    const session = makeSession()
    const owner = makeClient('c-owner', OWNER, 'admin')
    session.terminal.attachClient(owner)

    const handleControllerInputBytes = vi.fn(
      (principal: ClientPrincipal, client: ClientConn, sessionId: SessionId, bytes: Uint8Array) => {
        // Production SessionInbox stamps from principal, never from a frame field.
        session.terminal.handleInputBytes(client.id, bytes, {
          actor: { kind: 'user', id: principal.user },
          onBehalfOf: principal.user,
        })
      },
    )
    const ctl = new SessionClientControl({
      sessions: new Map([[SESSION, session]]),
      follows: { follow: vi.fn(), unfollow: vi.fn() },
      state: { replayDrafts: vi.fn(), handleDraftEdit: vi.fn() } as never,
      inbox: {
        handleControllerInputBytes,
        requestControl: vi.fn(),
        reconcileActiveRenderer: vi.fn(),
        handleResize: vi.fn(),
        reconcileGeometry: vi.fn(),
      } as unknown as SessionInbox,
      browserOpen: { submitCallback: vi.fn(), dismiss: vi.fn() } as never,
      mutate: (_id, change) => change(session),
      broadcastSessions: vi.fn(),
      pushPriorities: vi.fn(),
      setDraft: vi.fn(),
      editDraft: vi.fn(),
      sessionOwner: async () => ({ owner: OWNER, grants: [] }),
      machineUseFor: async () => 'granted',
      onTabRelease: vi.fn(),
    })

    // Payload attribution must not travel with the required receipt argument.
    await ctl.onFrame(owner.principal, owner, {
      type: 'input',
      input: { stream: 'fixture', seq: 1 },
      sessionId: SESSION,
      data: 'eA==',
      attribution: {
        actor: { kind: 'user', id: ALICE },
        onBehalfOf: ALICE,
      },
    } as never)

    expect(handleControllerInputBytes).toHaveBeenCalledTimes(1)
    expect(handleControllerInputBytes).toHaveBeenCalledWith(
      owner.principal,
      owner,
      SESSION,
      Buffer.from('eA==', 'base64'),
      { stream: 'fixture', seq: 1 },
    )
    // The fifth argument is a receipt, never payload attribution.
    expect(handleControllerInputBytes.mock.calls[0]).toHaveLength(5)
    expect(session.terminal.lastInputAttribution).toEqual({
      actor: { kind: 'user', id: OWNER },
      onBehalfOf: OWNER,
    })
    expect(session.terminal.lastInputAttribution?.onBehalfOf).not.toBe(ALICE)
  })

  it('identity survives connection reassign (reattach of the same principal)', () => {
    const session = makeSession()
    const first = makeClient('c-old', OWNER, 'admin')
    session.terminal.attachClient(first)
    expect(session.terminal.controllerIdentity).toEqual({ kind: 'user', user: OWNER })
    // Production reclaim: new socket attaches, then reassignController maps the
    // old controller id onto the new connection. Identity remains the person.
    const next = makeClient('c-new', OWNER, 'admin')
    session.terminal.attachClient(next)
    session.terminal.reassignController('c-old', 'c-new')
    expect(session.terminal.controllerId).toBe('c-new')
    expect(session.terminal.controllerIdentity).toEqual({ kind: 'user', user: OWNER })
  })
})

describe('POD-1081 agent control drops at next apply (no reaper)', () => {
  it('revokes control when a previously-authorized principal applies after rights loss', async () => {
    const session = makeSession()
    const owner = makeClient('c-owner', OWNER, 'admin')
    session.terminal.attachClient(owner)
    expect(session.terminal.controllerId).toBe('c-owner')

    // Simulate rights revocation: authorizeDrive starts returning false.
    let allowed = true
    const inbox = {
      handleControllerInputBytes: (
        principal: ClientPrincipal,
        client: ClientConn,
        sessionId: SessionId,
        bytes: Uint8Array,
      ) => {
        if (!allowed) {
          if (session.terminal.controllerId === client.id) session.terminal.revokeController()
          return
        }
        session.terminal.handleInputBytes(client.id, bytes, {
          actor: { kind: 'user', id: principal.user },
          onBehalfOf: principal.user,
        })
      },
      requestControl: vi.fn(),
      reconcileActiveRenderer: vi.fn(),
      handleResize: vi.fn(),
      reconcileGeometry: vi.fn(),
    } as unknown as SessionInbox

    const ctl = new SessionClientControl({
      sessions: new Map([[SESSION, session]]),
      follows: { follow: vi.fn(), unfollow: vi.fn() },
      state: { replayDrafts: vi.fn(), handleDraftEdit: vi.fn() } as never,
      inbox,
      browserOpen: { submitCallback: vi.fn(), dismiss: vi.fn() } as never,
      mutate: (_id, change) => change(session),
      broadcastSessions: vi.fn(),
      pushPriorities: vi.fn(),
      setDraft: vi.fn(),
      editDraft: vi.fn(),
      // Stated, not defaulted (POD-333): this case is about input attribution
      // after a revoke, so it grants both — but it has to SAY so.
      sessionOwner: async () => ({ owner: OWNER, grants: [] }),
      machineUseFor: async () => 'granted',
      onTabRelease: vi.fn(),
    })

    // Still authorized — input lands.
    await ctl.onFrame(owner.principal, owner, {
      type: 'input',
      input: { stream: 'fixture', seq: 1 },
      sessionId: SESSION,
      data: 'eA==',
    })
    expect(session.terminal.lastInputAttribution).not.toBeNull()

    // Rights revoked. Next apply drops control with no reaper.
    allowed = false
    owner.sent.length = 0
    await ctl.onFrame(owner.principal, owner, {
      type: 'input',
      input: { stream: 'fixture', seq: 1 },
      sessionId: SESSION,
      data: 'eA==',
    })
    expect(session.terminal.controllerId).toBeNull()
    expect(session.terminal.controllerIdentity).toBeNull()
    expect(owner.sent).toContainEqual(
      expect.objectContaining({ type: 'controllerChanged', controllerId: null }),
    )
  })
})

it('attaches, transfers control, and delivers input through the real async ownership wiring', async () => {
  const { SessionRegistry } = await import('../../live/relay')
  const { attachTestClient } = await import('../../test-support/client-transport')
  const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
  const daemon: import('@podium/protocol/daemon').ControlMessage[] = []
  try {
    await attachHostDaemon(reg, (message) => daemon.push(message))
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'shell',
      cwd: '/tmp',
    })
    const first: ServerMessage[] = []
    const second: ServerMessage[] = []
    const firstId = attachTestClient(reg.clientGateway, (message) => first.push(message))
    const secondId = attachTestClient(reg.clientGateway, (message) => second.push(message))
    await reg.clientGateway.routeClientFrame(firstId, { type: 'attach', sessionId })
    expect(first).toContainEqual(
      expect.objectContaining({ type: 'attached', sessionId, controllerId: firstId }),
    )
    await reg.clientGateway.routeClientFrame(secondId, { type: 'attach', sessionId })
    await reg.clientGateway.routeClientFrame(secondId, { type: 'requestControl', sessionId })
    daemon.length = 0
    await reg.clientGateway.routeClientFrame(secondId, {
      type: 'input',
      input: { stream: 'fixture', seq: 1 },
      sessionId,
      data: Buffer.from('echo ready\r').toString('base64'),
    })
    expect(daemon).toContainEqual(
      expect.objectContaining({
        type: 'input',
        input: { stream: 'fixture', seq: 1, clientId: secondId },
        sessionId,
        data: Buffer.from('echo ready\r').toString('base64'),
      }),
    )
    expect([...first, ...second]).not.toContainEqual(
      expect.objectContaining({ type: 'terminalOutcome', outcome: 'unauthorized' }),
    )
  } finally {
    reg.dispose()
  }
})

it('stamps receipt routing from the controlling connection and explicitly refuses a spectator', () => {
  const daemon = vi.fn()
  const session = makeSession(daemon)
  const owner = makeClient('authenticated-connection')
  const spectator = makeClient('spectator')
  session.terminal.attachClient(owner)
  session.terminal.attachClient(spectator)
  const receipt = { stream: 'device', seq: 1, clientId: 'forged-connection' }
  session.terminal.handleInputBytes(owner.id, Buffer.from('once\r'), undefined, receipt)
  expect(daemon).toHaveBeenCalledWith(
    expect.objectContaining({ input: { stream: 'device', seq: 1, clientId: owner.id } }),
  )
  daemon.mockClear()
  session.terminal.handleInputBytes(spectator.id, Buffer.from('never\r'), undefined, receipt)
  expect(daemon).not.toHaveBeenCalled()
  expect(spectator.sent).toContainEqual(
    expect.objectContaining({ type: 'terminalInputResult', outcome: 'rejected' }),
  )
})
