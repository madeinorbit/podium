import { asUserId, type SessionId, type UserId } from '@podium/model'
import type { TerminalInputReceipt } from '@podium/protocol'
import {
  CAP_TERMINAL_INPUT_BINARY_V1,
  CAP_TERMINAL_OUTPUT_BINARY_V1,
  type DraftEditMessage,
} from '@podium/protocol'
import { userCommandPrincipal } from '../../command-principal'
import type { BrowserOpenGateway } from '../../gateway/browser-open'
import type { SessionsClientFrame } from '../../gateway/client-frame-routing'
import type { ClientPrincipal } from '../../gateway/client-principal'
import { feedPrincipalOf } from '../../gateway/client-principal'
import type { ClientConn } from '../../gateway/client-registry'
import { mayReachPrivate } from '../../issue-authz'
import { withOperation } from '../../store/executor/operation-scope'
import { perfPrincipal } from '../perf/principal'
import { perf } from '../perf/registry'
import type { SessionInbox } from './inbox'
import type { SessionResidency } from './residency'
import type { Session } from './session'
import {
  contextFromOwnership,
  controlSubjectFromClient,
  mayDrive,
  mayWatch,
  type SessionControlContext,
} from './session-control-policy'
import { sessionStatePrincipalFor } from './session-state/registry'
import type { SessionStateService } from './session-state/service'
import type { TranscriptFollows } from './transcript-follows'

export interface SessionClientControlPorts {
  sessions: ReadonlyMap<SessionId, Session>
  /**
   * Which parked sessions stay in memory (POD-6160 D2f). A frame that opens a
   * view or edits a draft holds its session while it is handled; the view then
   * keeps it (`viewed`), and a view closing lets it go. Absent in unit
   * fixtures whose map is all there is.
   */
  residency?: Pick<SessionResidency, 'acquire' | 'release' | 'tryEvict'>
  /** The follow list (POD-9057): `transcriptSubscribe` follows a conversation from a rev of
   *  the item store, without loading the session. */
  follows: Pick<TranscriptFollows, 'follow' | 'unfollow'>
  /** A restored parked session's transcript, replayed before a viewer sees it. */
  ensureTranscript?(session: Session): Promise<void>
  state: SessionStateService
  inbox: SessionInbox
  browserOpen: BrowserOpenGateway
  mutate(sessionId: SessionId, change: (session: Session) => void, issueRelevant?: boolean): void
  /**
   * R5: whether the session printed before, from the saved activity's last output (POD-8050).
   * Absent in unit fixtures: never.
   */
  outputSeen?(sessionId: SessionId): Promise<boolean>
  broadcastSessions(): void
  pushPriorities(): void
  /** Only a visible, authorized terminal can power on a sandbox. */
  onNativeViewOpened?(session: Session): Promise<void>
  /** `client` is the sending connection: its id and the workspace whose gateway
   *  admitted it, which the draft's principal names (POD-7483). */
  setDraft(
    principal: ClientPrincipal,
    client: Pick<ClientConn, 'id' | 'workspaceId'>,
    sessionId: SessionId,
    text: string,
  ): Promise<void>
  /** A versioned draft edit from `client`, refused unless that connection's
   *  person may read the session (POD-7561); same principal as `setDraft`. */
  editDraft(
    principal: ClientPrincipal,
    client: Pick<ClientConn, 'id' | 'workspaceId'>,
    message: DraftEditMessage,
  ): Promise<void>
  /**
   * Session owner (from store). Undefined ⇒ session does not exist
   * (or is invisible — same answer per the consistent-error rule).
   *
   * REQUIRED, and that is the point (POD-333). It and `machineUseFor` were
   * optional, with `if (!this.ports.sessionOwner) return true` and
   * `?? 'granted'` behind them — convenience for unit fixtures that had no
   * machine table, and a gate that fails OPEN for anyone who forgets to wire it.
   * Production wired both, so nothing was exposed; but "the check is skipped
   * when a dependency is missing" is the shape docs/multi-user-readiness.md
   * §3.1.4 M4/M5 rules out, and an optional authorization port is one refactor
   * away from being an unwired one. A fixture that does not care now says so
   * explicitly — see the test helpers in session-control-identity.test.ts.
   */
  sessionOwner(sessionId: SessionId): Promise<{ owner: UserId } | undefined>
  /**
   * Machine `use` for this principal on the session's host. REQUIRED — see
   * `sessionOwner` above. `MachineUseDecision` deliberately has no `'unknown'`
   * member (packages/model), and an optional port with a permissive default was
   * that member by another route.
   */
  machineUseFor(
    principal: ClientPrincipal,
    sessionId: SessionId,
  ): Promise<SessionControlContext['machineUse']>
  /** Join/leave session presence room with PTY attach (POD-1081 §5). */
  sessionRoomJoin?(client: ClientConn, sessionId: SessionId): Promise<boolean>
  sessionRoomLeave?(client: ClientConn, sessionId: SessionId): void
  /**
   * Answer a client's explicit tab-close release (POD-4435). The shell
   * lifetime policy owns the decision; this port is the trigger's entry.
   */
  onTabRelease(sessionId: SessionId, reporterClientId: string): void | Promise<void>
}

/** Client control-plane adapter; transport framing remains in live/gateway/client-mux. */
/** Frames that open a view of one session: it is held resident while they are
 *  handled (POD-6160 D2f). A draft frame is not one (POD-8153): the draft is
 *  its row's, written by row, and each draft path authorizes itself (the
 *  `sessions.setDraft` envelope, `SessionStateService.handleDraftEdit`). Nor is
 *  `transcriptSubscribe` (POD-9057): a follow reads the item store. */
const HOLDING_FRAMES: ReadonlySet<string> = new Set(['attach'])
/** Frames that close a view: the session may leave memory after them. */
const RELEASING_FRAMES: ReadonlySet<string> = new Set(['detach'])

export class SessionClientControl {
  constructor(private readonly ports: SessionClientControlPorts) {}

  async onAttached(principal: ClientPrincipal, client: ClientConn): Promise<void> {
    await this.ports.state.replayDrafts(
      sessionStatePrincipalFor(
        // The connection's own workspace, set by the gateway that admitted it
        // (POD-7483): the replay is checked against the store's.
        userCommandPrincipal(
          client.workspaceId,
          asUserId(client.principal.user),
          client.principal.role,
        ),
        client.id,
      ),
      client.send,
    )
  }

  async onDetached(_principal: ClientPrincipal, client: ClientConn): Promise<void> {
    for (const sessionId of client.attached) {
      this.ports.mutate(
        sessionId,
        (session) => {
          session.terminal.detachClient(client.id)
        },
        false,
      )
      await this.ports.inbox.reconcileActiveRenderer(sessionId)
      this.ports.sessionRoomLeave?.(client, sessionId)
    }
    for (const sessionId of client.transcriptSubs) this.ports.follows.unfollow(client.id, sessionId)
    client.transcriptSubs.clear()
    this.ports.pushPriorities()
    this.ports.broadcastSessions()
  }

  async onInputBytes(
    principal: ClientPrincipal,
    client: ClientConn,
    sessionId: SessionId,
    bytes: Uint8Array,
    input: TerminalInputReceipt,
  ): Promise<void> {
    await this.ports.inbox.handleControllerInputBytes(principal, client, sessionId, bytes, input)
  }

  onFrame(
    principal: ClientPrincipal,
    client: ClientConn,
    message: SessionsClientFrame,
  ): Promise<void> {
    if (message.type !== 'draftEdit' && message.type !== 'setSessionDraft') {
      return this.runFrame(principal, client, message)
    }
    // Socket dispatch does not await handlers. Queue before any authorization
    // read so an older edit cannot overtake the same connection's newer text.
    const operation = (client.draftFrameTail ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.runFrame(principal, client, message))
    client.draftFrameTail = operation
    return operation.finally(() => {
      if (client.draftFrameTail === operation) delete client.draftFrameTail
    })
  }

  private runFrame(
    principal: ClientPrincipal,
    client: ClientConn,
    message: SessionsClientFrame,
  ): Promise<void> {
    // The access check and a parked session's restore share its row through
    // the operation loader. Denied frames never acquire a lease or replay.
    return withOperation(async () => {
      const leased = HOLDING_FRAMES.has(message.type)
        ? (message as { sessionId?: SessionId }).sessionId
        : undefined
      if (leased) {
        const allowed =
          message.type === 'attach'
            ? await this.authorizeAttach(principal, leased)
            : await this.mayRead(principal, leased)
        if (!allowed) {
          if (message.type === 'attach') {
            client.send({ type: 'terminalOutcome', sessionId: leased, outcome: 'unauthorized' })
          }
          return
        }
      }
      const held =
        leased && this.ports.residency
          ? await this.ports.residency.acquire(leased, `client.${message.type}`)
          : undefined
      try {
        if (held && message.type === 'attach') await this.ports.ensureTranscript?.(held)
        await this.handleFrame(principal, client, message)
      } finally {
        if (held && leased) this.ports.residency?.release(leased)
      }
      // A view that closed may have been the last thing using a parked session.
      if (RELEASING_FRAMES.has(message.type)) {
        this.ports.residency?.tryEvict((message as { sessionId: SessionId }).sessionId)
      }
    })
  }

  private async handleFrame(
    principal: ClientPrincipal,
    client: ClientConn,
    message: SessionsClientFrame,
  ): Promise<void> {
    const id = client.id
    switch (message.type) {
      case 'hello':
        if (message.caps) client.caps = new Set(message.caps)
        perf.record(
          'phase',
          client.caps.has(CAP_TERMINAL_OUTPUT_BINARY_V1)
            ? 'terminal.output.capability.binary'
            : 'terminal.output.capability.base64',
          0,
          perfPrincipal(client.workspaceId, feedPrincipalOf(client.principal)),
        )
        // The client's self-description, kept so an operator can address this
        perf.record(
          'phase',
          client.caps.has(CAP_TERMINAL_INPUT_BINARY_V1)
            ? 'terminal.input.client.capability.binary'
            : 'terminal.input.client.capability.base64',
          0,
          perfPrincipal(client.workspaceId, feedPrincipalOf(client.principal)),
        )
        // connection by the same role/machine it files its log records under
        // (POD-1920). Stored, never consulted for authorization.
        if (message.origin) client.origin = message.origin
        break
      case 'attach': {
        const startedAt = performance.now()
        const session = this.ports.sessions.get(message.sessionId)
        // Visibility + machine use both gate attach (POD-1081 §4). Absent session
        // and denied rights share the same unauthorized outcome — no existence
        // oracle (ADR 3 Amendment 1 D20).
        const [allowed, outputSeen] = await Promise.all([
          this.authorizeAttach(principal, message.sessionId),
          session && this.ports.outputSeen ? this.ports.outputSeen(message.sessionId) : false,
        ])
        if (!allowed || !session || this.ports.sessions.get(message.sessionId) !== session) {
          client.send({
            type: 'terminalOutcome',
            sessionId: message.sessionId,
            outcome: 'unauthorized',
          })
          break
        }
        if (session.attachKinds?.length === 0) {
          const driver = session.driverId ?? session.selectedDriverId ?? 'bound runtime'
          client.send({
            type: 'terminalOutcome',
            sessionId: message.sessionId,
            outcome: 'unsupported',
            detail: `Runtime driver '${driver}' does not support a Native view`,
          })
          break
        }
        if (
          client.viewVisible.has(message.sessionId) &&
          (client.viewModes[message.sessionId] ?? 'native') === 'native'
        )
          await this.ports.onNativeViewOpened?.(session)
        client.attached.add(message.sessionId)
        // WATCHED FIRST (POD-7760): the daemon learns that a device has the
        // terminal attached before the attach below can ask it for a picture,
        // so on the one ordered link the picture is followed by live output.
        this.ports.pushPriorities()
        this.ports.mutate(
          message.sessionId,
          (current) => {
            current.terminal.attachClient(client, outputSeen)
          },
          false,
        )
        await this.ports.inbox.reconcileActiveRenderer(message.sessionId)
        // Watching a terminal is room membership — clientCount derives from it.
        await this.ports.sessionRoomJoin?.(client, message.sessionId)
        this.ports.broadcastSessions()
        this.ports.pushPriorities()
        perf.record(
          'phase',
          'ws.attach',
          performance.now() - startedAt,
          perfPrincipal(client.workspaceId, feedPrincipalOf(client.principal)),
        )
        break
      }
      case 'detach': {
        const startedAt = performance.now()
        client.attached.delete(message.sessionId)
        this.ports.mutate(
          message.sessionId,
          (session) => {
            session.terminal.detachClient(id)
          },
          false,
        )
        await this.ports.inbox.reconcileActiveRenderer(message.sessionId)
        this.ports.sessionRoomLeave?.(client, message.sessionId)
        this.ports.broadcastSessions()
        this.ports.pushPriorities()
        perf.record(
          'phase',
          'ws.detach',
          performance.now() - startedAt,
          perfPrincipal(client.workspaceId, feedPrincipalOf(client.principal)),
        )
        break
      }
      case 'input':
        await this.onInputBytes(
          principal,
          client,
          message.sessionId,
          Buffer.from(message.data, 'base64'),
          message.input,
        )
        break
      case 'resize':
        {
          const controllerChanged = await this.ports.inbox.handleResize(
            principal,
            client,
            message.sessionId,
            message.cols,
            message.rows,
          )
          this.ports.mutate(message.sessionId, () => {})
          if (controllerChanged) this.ports.broadcastSessions()
        }
        break
      case 'requestControl':
        await this.ports.inbox.requestControl(
          principal,
          client,
          message.sessionId,
          message.geometry,
        )
        this.ports.mutate(message.sessionId, () => {}, false)
        this.ports.broadcastSessions()
        break
      case 'viewportRequest':
        {
          // A VIEWPORT STATEMENT (POD-3239 B4/B6, POD-4771): recorded, then
          // reconciled — `SessionTerminal.handleViewportRequest`.
          const controllerChanged = await this.ports.inbox.handleViewportRequest(
            principal,
            client,
            message.sessionId,
            message,
          )
          this.ports.mutate(message.sessionId, () => {})
          if (controllerChanged) this.ports.broadcastSessions()
        }
        break
      case 'redrawRequest':
        // The user's redraw button (POD-4912): the requester is served the
        // picture again; only the controller's also reaches the program.
        this.ports.sessions.get(message.sessionId)?.terminal.redrawRequest(id)
        break
      case 'tabRelease': {
        // THE TAB-CLOSE RELEASE (POD-4435): the reporting client closed its
        // last tab for this session. Gated exactly like an attach — visibility
        // plus machine use, same consistent-error silence — so a client cannot
        // spend another principal's untouched shell. A disconnect never lands
        // here (no frame is sent), which is what distinguishes a tab close
        // from a network blip. Unknown and denied share the same silence: the
        // sender learns nothing either way.
        const session = this.ports.sessions.get(message.sessionId)
        if (
          (await this.authorizeAttach(principal, message.sessionId)) &&
          session &&
          this.ports.sessions.get(message.sessionId) === session
        ) {
          await this.ports.onTabRelease(message.sessionId, id)
        }
        break
      }
      case 'transcriptSubscribe':
        // Reading a session's transcript is reading the session: its owner only
        // (design §2.3, POD-6283). Unknown and denied share one silence.
        if (!(await this.mayRead(principal, message.sessionId))) break
        client.transcriptSubs.add(message.sessionId)
        await this.ports.follows.follow(client, message.sessionId, message.fromRev)
        break
      case 'transcriptUnsubscribe':
        client.transcriptSubs.delete(message.sessionId)
        this.ports.follows.unfollow(id, message.sessionId)
        break
      case 'viewState': {
        const affected = new Set([...client.viewVisible, ...message.visible])
        const previouslyVisible = client.viewVisible
        const previousModes = client.viewModes
        let controllerChanged = false
        client.viewVisible = new Set(message.visible)
        client.focused = message.focused
        client.viewModes = message.modes ?? {}
        for (const sessionId of previouslyVisible) {
          if (
            !client.viewVisible.has(sessionId) ||
            (client.viewModes[sessionId] ?? 'native') !== 'native'
          ) {
            client.viewports.delete(sessionId)
          }
        }
        for (const sessionId of affected) {
          const session = this.ports.sessions.get(sessionId)
          if (!session) continue
          // The view can follow the attach or switch from chat to native.
          // An untrusted viewState alone never gives permission to wake.
          if (
            client.attached.has(sessionId) &&
            client.viewVisible.has(sessionId) &&
            (client.viewModes[sessionId] ?? 'native') === 'native' &&
            (!previouslyVisible.has(sessionId) ||
              (previousModes[sessionId] ?? 'native') !== 'native') &&
            (await this.authorizeAttach(principal, sessionId))
          )
            await this.ports.onNativeViewOpened?.(session)
          controllerChanged =
            (await this.ports.inbox.reconcileActiveRenderer(sessionId)) || controllerChanged
          this.ports.mutate(sessionId, () => {
            this.ports.inbox.reconcileGeometry(sessionId)
          })
        }
        if (controllerChanged) this.ports.broadcastSessions()
        this.ports.pushPriorities()
        break
      }
      case 'setSessionDraft':
        await this.ports.setDraft(principal, client, message.sessionId, message.text)
        break
      case 'draftEdit':
        await this.ports.editDraft(principal, client, message)
        break
      case 'sessionOpenUrlCallback':
        await this.ports.browserOpen.submitCallback(client, message)
        break
      case 'sessionOpenUrlDismiss':
        await this.ports.browserOpen.dismiss(client, message)
        break
    }
  }

  reclaim(prior: ClientConn, next: ClientConn): void {
    for (const sessionId of prior.attached) {
      this.ports.sessions.get(sessionId)?.terminal.reassignController(prior.id, next.id)
    }
  }

  /**
   * Attach requires session visibility AND machine `use`. Session share alone
   * must not open a PTY on a machine the principal cannot use.
   */
  private async authorizeAttach(
    principal: ClientPrincipal,
    sessionId: SessionId,
  ): Promise<boolean> {
    const owner = await this.ports.sessionOwner(sessionId)
    // No resolvable owner ⇒ denied. Not "unknown, probably fine": a session
    // whose owner cannot be resolved is indistinguishable from one that does not
    // exist, which is also the consistent-error rule (§3.1.5).
    if (!owner) return false
    const ctx = contextFromOwnership(owner, await this.ports.machineUseFor(principal, sessionId))
    return mayWatch(controlSubjectFromClient(principal), ctx) === true
  }

  /** Read rights on a session's content: its owner, nobody else (POD-6283). */
  private async mayRead(principal: ClientPrincipal, sessionId: SessionId): Promise<boolean> {
    const owner = await this.ports.sessionOwner(sessionId)
    return (
      owner !== undefined && mayReachPrivate(principal.user, { id: sessionId, owner: owner.owner })
    )
  }

  /** Drive rights for requestControl — the owner only (POD-6283) + machine use. */
  async authorizeDrive(principal: ClientPrincipal, sessionId: SessionId): Promise<boolean> {
    const owner = await this.ports.sessionOwner(sessionId)
    if (!owner) return false
    const ctx = contextFromOwnership(owner, await this.ports.machineUseFor(principal, sessionId))
    return mayDrive(controlSubjectFromClient(principal), ctx) === true
  }
}
