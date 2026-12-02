/**
 * Session client / daemon presence plane (POD-1396).
 * Attach, reclaim, detach, reattach, open-url, client frames.
 * Dispose: none.
 */

import { createLogger } from '@podium/logger'
import type { MachineId, SessionId, WorkspaceId } from '@podium/model'
import type {
  LiveServerMessage,
  MachinePrincipal,
  RoomRef,
  SessionOpenUrlMessage,
} from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { systemPrincipal } from '../../command-principal'
import type { SessionsClientFrame } from '../../gateway/client-frame-routing'
import type { ClientPrincipal } from '../../gateway/client-principal'
import type { ClientConn } from '../../gateway/client-registry'
import { machineUseDecision, ownershipSnapshotFromMachines } from '../../machine-access'
import type { ObservationLeaseRecord } from '../../store/types'
import type { DaemonRpcService } from '../machines/rpc'
import type { MachinesService } from '../machines/service'
import { authorReattachBinding } from './binding-mint'
import type { SessionMachineReconciler } from './machine-reconciler'
import type { Session } from './session'
import type { SessionTerminalProof } from './terminal-proof'

const log = createLogger('server:sessions')

export interface SessionClientPlanePorts {
  /** The workspace of these sessions and machines (POD-7483). */
  workspaceId: WorkspaceId
  browserOpen: any
  clientControl: import('./client-control').SessionClientControl
  clients: any
  headless: any
  machineReconciler: SessionMachineReconciler
  machines: Pick<MachinesService, 'ownershipRows' | 'grantsForMachine' | 'toMachine'>
  repository: any
  rpc: Pick<DaemonRpcService, 'transcriptPathHint'>
  state: any
  terminalProof: Pick<SessionTerminalProof, 'fence' | 'fenceMany'>
}

export class SessionClientPlane {
  constructor(private readonly ports: SessionClientPlanePorts) {}

  /**
   * A machine's daemon became reachable / went away — the SESSION half of
   * attach/detach. Delegated to {@link SessionMachineReconciler}; the gateway
   * (`gateway/daemon-mux.ts`) owns the transport half and calls these.
   */
  onMachineAttached(principal: MachinePrincipal): Promise<void> {
    return this.ports.machineReconciler.onAttached(principal)
  }

  onMachineDetached(principal: MachinePrincipal): void {
    this.ports.machineReconciler.onDetached(principal)
  }

  /**
   * The reattach control message for one survivor session.
   *
   * Resolve the repository-backed ownership before constructing the probe.
   */
  async reattachMessageFor(session: Session, machineId: MachineId): Promise<ControlMessage> {
    const observationLease = await this.ports.terminalProof.fence(session)
    return await this.reattachMessageOf(
      session,
      machineId,
      observationLease,
      await this.recoveryMachineAccess(machineId),
    )
  }

  /**
   * {@link reattachMessageFor} for a set of one machine's survivors (POD-7574):
   * their fences in one transaction and the machine's ownership read once, where
   * one at a time each probe was a fence commit and a read of every machine and
   * its grants. A session whose fence failed (another provider holds its lease,
   * where {@link reattachMessageFor} throws) has no message, and is logged.
   */
  async reattachMessagesFor(
    sessions: readonly Session[],
    machineId: MachineId,
  ): Promise<ReadonlyMap<Session['sessionId'], ControlMessage>> {
    const { leases, failed } = await this.ports.terminalProof.fenceMany(sessions)
    const machineAccess = await this.recoveryMachineAccess(machineId)
    const messages = new Map<Session['sessionId'], ControlMessage>()
    for (const session of sessions) {
      if (failed.has(session.sessionId)) {
        log.warn('reattach probe not sent: another provider holds the observation lease', {
          sessionId: session.sessionId,
          machineId,
        })
        continue
      }
      messages.set(
        session.sessionId,
        await this.reattachMessageOf(
          session,
          machineId,
          leases.get(session.sessionId),
          machineAccess,
        ),
      )
    }
    return messages
  }

  /** Whether the system's rebind may use this machine, from its ownership now. */
  private async recoveryMachineAccess(machineId: MachineId): Promise<'allowed' | 'denied'> {
    return machineUseDecision(
      systemPrincipal(this.ports.workspaceId, 'session-rebind'),
      machineId,
      await ownershipSnapshotFromMachines(this.ports.machines),
    ) === 'granted'
      ? 'allowed'
      : 'denied'
  }

  private async reattachMessageOf(
    session: Session,
    machineId: MachineId,
    observationLease: ObservationLeaseRecord | undefined,
    recoveryMachineAccess: 'allowed' | 'denied',
  ): Promise<ControlMessage> {
    const transcriptHint = await this.ports.rpc.transcriptPathHint(
      { kind: 'system', id: 'session-attach' },
      {
        id: session.sessionId,
        machineId: session.machineId,
        ...(session.resume ? { resume: session.resume } : {}),
      },
    )

    const requestedGeneration = observationLease?.observationGeneration ?? 1
    const driverRequest = session.reattachDriverRequest()
    return {
      type: 'reattach',
      sessionId: session.sessionId,
      durableLabel: session.durableLabel,
      agentKind: session.agentKind,
      cwd: session.cwd,
      ...(session.headless || driverRequest === 'headless'
        ? {
            model: session.requestedModel ?? session.model,
            effort: session.requestedEffort ?? session.effort,
          }
        : {}),
      // LAST-KNOWN, AND NAMED AS SUCH (POD-3279). The daemon builds its headless
      // screens against this; it never puts the pty at it, and it never reports
      // it back on `bind`. What this server knows W to be is not evidence about
      // the size a surviving agent has actually been running at.
      lastKnownGeometry: session.terminal.geometry,
      // The working time total the daemon reported last (POD-7682): a daemon that holds no
      // state for this session starts its own from it.
      ...(session.workingMsTotal !== undefined ? { workingMsTotal: session.workingMsTotal } : {}),
      binding: authorReattachBinding({
        sessionId: session.sessionId,
        ...(session.delegation ? { delegation: session.delegation } : {}),
        ownerUserId: session.ownerUserId,
        ...(session.issueId ? { issueId: session.issueId } : {}),
        observationGeneration: requestedGeneration,
        machineAccess: recoveryMachineAccess,
      }),
      ...(observationLease
        ? {
            observationGeneration: observationLease.observationGeneration,
            observationBindingVersion: observationLease.bindingVersion,
            observationProviderSessionId: observationLease.providerSessionId,
            ...(observationLease.checkpoint
              ? { observationCheckpoint: observationLease.checkpoint }
              : {}),
          }
        : {}),
      ...(session.resume ? { resume: session.resume } : {}),
      // THE DRIVER THIS SESSION REBINDS TO (POD-4426). The selected-driver
      // expectation: a server/embedded/headless id routes to the adopt paths, a
      // terminal id must canonically match the harness profile. The old
      // degraded-preference echo is gone on purpose: with one field, a degraded
      // row (selected terminal, preference server) must send the terminal
      // selected id, or the daemon's no-journal refusal fires. The preference
      // stays persisted in requested_driver_id at spawn; the daemon echoes what
      // it receives on bind.
      ...(driverRequest ? { requestedDriverId: driverRequest } : {}),
      ...(transcriptHint ?? {}),
      // Spawn-time floor for observer-based harnesses (codex): lets a reattached
      // observer discover a lazily-created rollout it never saw before the restart.
      ...(Number.isFinite(Date.parse(session.createdAt))
        ? { createdAtMs: Date.parse(session.createdAt) }
        : {}),
    } as ControlMessage
  }

  /**
   * Re-establish a headless session's daemon-side transcript tail.
   *
   * DELIBERATELY NOT AWAITED, exactly as before the move. It is re-issued on
   * every daemon connect, so a missed bind self-heals on the next attach; making
   * it awaited here would serialise the rebind loop behind daemon round-trips.
   */
  rebindHeadless(session: Session): void {
    if (!session.resume?.value) return
    void this.ports.headless
      .headlessBind({
        sessionId: session.sessionId,
        agentKind: session.agentKind,
        cwd: session.cwd,
        resumeValue: session.resume.value,
      })
      .then((r: { ok: boolean; error?: string }) => {
        if (!r.ok) {
          log.warn('headless bind failed', {
            sessionId: session.sessionId,
            reason: r.error ?? 'unknown',
          })
        }
      })
  }

  /**
   * Re-send a NEVER-BOUND headless session's establish frame (POD-4827
   * review 2) — the attach-time half the turn path must not do itself.
   *
   * DELIBERATELY NOT AWAITED, like `rebindHeadless` above: re-issued on
   * every daemon connect, so a missed establish self-heals on the next
   * attach. Bound sessions never reach here; the reconciler routes them to
   * the rebind arm instead.
   */
  reestablishHeadless(session: Session): void {
    if (!session.headless || session.resume?.value) return
    void this.ports.headless.reestablishHeadless(session.sessionId).catch((error: unknown) => {
      log.warn('headless re-establish failed', {
        sessionId: session.sessionId,
        reason: error instanceof Error ? error.message : String(error),
      })
    })
  }

  /** Route a control message to the daemon that owns `machineId` (modules/machines);
   *  queued if that machine is briefly offline. Kept as a property so Session
   *  toDaemon closures and every internal call site bind through one seam. */
  private readonly toMachine = (machineId: MachineId, msg: ControlMessage): Promise<void> =>
    this.ports.machines.toMachine(machineId, msg)

  /**
   * Recompute per-session output-relay priority across every client and push the
   * deltas to the daemon. computePriorities re-iterates its `clients` argument
   * ONCE PER SESSION, so a single-use iterator (this.ports.clients.values()) would
   * exhaust after the first session and read every later session as tier 3 —
   * materialize it to an array. Only CHANGED sessions are sent (diffed against
   * lastPriority) so a viewState/attach churn never re-floods the whole map.
   */

  /**
   * A machine's daemon became reachable / went away — the SESSION half of
   * attach/detach. Delegated to {@link SessionMachineReconciler}; the gateway
   * (`gateway/daemon-mux.ts`) owns the transport half and calls these.
   */

  // ---- the sessions FEATURE PORT for client frames (gateway/client-mux.ts) ----
  /**
   * A client connection was admitted: send it the world it is owed.
   *
   * This used to be the tail of attachClient, which also minted the id,
   * registered the socket and sent welcome. Those are the gateway now
   * (POD-390). Entity bootstrap belongs exclusively to FeedServing; this hook
   * replays only session draft state and the machine list.
   */
  async onClientAttached(principal: ClientPrincipal, client: ClientConn): Promise<void> {
    await this.ports.clientControl.onAttached(principal, client)
  }

  /** Feature-owned consequence of a successful stream-room join. */
  onRoomJoined(client: ClientConn, room: RoomRef): void {
    if (room.kind === 'session') this.ports.browserOpen.replayPending(client)
  }

  /** Authorization/view invalidation seam: the main authority changed one client world. */

  onClientReclaim(prior: ClientConn, next: ClientConn): void {
    this.ports.clientControl.reclaim(prior, next)
  }

  /**
   * A client connection is gone: sweep the session state it held.
   *
   * The gateway has ALREADY removed it from the connection set when this runs
   * (`client-mux.ts` explains why that ordering is behaviour-identical: every
   * read below is off the connection object or the per-session client maps, and
   * the two recomputes at the end always ran after the removal anyway).
   */
  onClientDetached(principal: ClientPrincipal, client: ClientConn): Promise<void> {
    return this.ports.clientControl.onDetached(principal, client)
  }
  /** Gateway/control-plane entrypoint for the typed session.openUrl event. */
  onOpenUrl(request: SessionOpenUrlMessage): void {
    this.ports.browserOpen.onOpenUrl(request)
  }

  /**
   * Reconnect reclaim: a freshly connected client (`next`) presents the id of its
   * previous socket (`priorId`). Move that stale client's controller roles onto
   * `next`, then evict it. Roles are transferred BEFORE eviction so detachClient's
   * "reassign to some other attached client" fallback doesn't hand control to a
   * third party (or drop it) in the window before `next` re-sends its attaches.
   * The client's own `attach` messages (which follow `hello`) then re-establish
   * PTY membership and resume the output stream.
   */
  /**
   * One SESSION-OWNED client frame, attributed to the connection it arrived on.
   *
   * This used to be `onClientMessage` — a switch over the WHOLE client union
   * reached by id lookup, which made the sessions service the multiplexer AND
   * the socket owner for the client plane. The mux is the gateway's now
   * (POD-390); what remains is the session-owned subset the routing table
   * assigns to this port, with `SessionsClientFrame` making that subset a
   * compile-checked type rather than a comment. `ping`/`pong` is no longer here:
   * a liveness echo is transport, and the gateway answers it.
   *
   * The principal is carried and not consulted: authorization on this plane is
   * the command envelope's (`sessions.setDraft` below routes through it), and a
   * device-grade principal has nothing to decide that today's single-user trust
   * model does not already settle. See `gateway/client-principal.ts`.
   */

  /**
   * Reconnect reclaim: a freshly connected client (`next`) presents the id of its
   * previous socket (`priorId`). Move that stale client's controller roles onto
   * `next`, then evict it. Roles are transferred BEFORE eviction so detachClient's
   * "reassign to some other attached client" fallback doesn't hand control to a
   * third party (or drop it) in the window before `next` re-sends its attaches.
   * The client's own `attach` messages (which follow `hello`) then re-establish
   * PTY membership and resume the output stream.
   */
  /**
   * One SESSION-OWNED client frame, attributed to the connection it arrived on.
   *
   * This used to be `onClientMessage` — a switch over the WHOLE client union
   * reached by id lookup, which made the sessions service the multiplexer AND
   * the socket owner for the client plane. The mux is the gateway's now
   * (POD-390); what remains is the session-owned subset the routing table
   * assigns to this port, with `SessionsClientFrame` making that subset a
   * compile-checked type rather than a comment. `ping`/`pong` is no longer here:
   * a liveness echo is transport, and the gateway answers it.
   *
   * The principal is carried and not consulted: authorization on this plane is
   * the command envelope's (`sessions.setDraft` below routes through it), and a
   * device-grade principal has nothing to decide that today's single-user trust
   * model does not already settle. See `gateway/client-principal.ts`.
   */
  onSessionClientFrame(
    principal: ClientPrincipal,
    client: ClientConn,
    message: SessionsClientFrame,
  ): Promise<void> {
    return this.ports.clientControl.onFrame(principal, client, message)
  }

  onSessionClientInput(
    principal: ClientPrincipal,
    client: ClientConn,
    sessionId: SessionId,
    bytes: Uint8Array,
  ): Promise<void> {
    return this.ports.clientControl.onInputBytes(principal, client, sessionId, bytes)
  }
  /** Hand an issue the worktree its session is actually working in.
   *  Two ways in: the agent DECLARES it (`podium worktree`), or the HARNESS makes its
   *  own worktree and the session's hooks start reporting from it (Claude's
   *  EnterWorktree — POD-664 left the worktree real on disk with the issue holding
   *  neither branch nor path). Podium adopts what the harness did rather than fighting
   *  it; branch and path are stamped together so the issue can never hold half of one.
   *
   *  Every guard earns its place — this stamps a path the AGENT chose, not one podium
   *  created: only a real linked worktree (a main checkout is never a workspace, and an
   *  issue claiming main would swallow every unattached session —), only
   *  in the issue's own repo, only when the issue owns no worktree yet, and never one
   *  another issue already owns (a `cd` into a sibling's workspace must not steal it).
   *
   *  Declaring (`podium worktree`) vs being observed makes no difference to the stamp:
   *  the guards below decide, and `explicit` only buys a send the daemon would otherwise
   *  dedup away. Both answer the same question — is the session working in a worktree
   *  its issue doesn't know about? */
  // ---- the sessions FEATURE PORT for daemon frames (gateway/daemon-mux.ts) ----
  /**
   * One SESSION-OWNED daemon frame, attributed to the machine that sent it.
   *
   * This used to be `onDaemonMessageFrom` — a switch over the WHOLE daemon union,
   * which made the sessions service the multiplexer for host metrics, repo scans,
   * credential relays, approvals, the agent relay and every RPC reply. The mux is
   * the gateway's now (POD-389); what remains is the session-keyed subset the
   * routing table assigns to this port, and `SessionsDaemonFrame` makes that
   * subset a compile-checked type rather than a comment.
   *
   * The frames are session-keyed and machine-agnostic in their LOOKUP, but the
   * machine still matters: several cases refuse a frame from a machine that does
   * not own the session (handoff leaves a stale daemon able to send late frames
   * for a session id now hosted elsewhere), and every write they make is a
   * daemon-class observation attributed to `principal`.
   */
}
