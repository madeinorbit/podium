/**
 * THE DAEMON SOCKET MUX (POD-389, under POD-317's gateway).
 *
 * `attachDaemon`, `detachDaemon` and `onDaemonMessageFrom` used to be methods on
 * the SESSIONS SERVICE, which meant one feature owned the multiplexer for every
 * other feature's traffic: host metrics, repo scans, credential relays and RPC
 * replies all entered the system through a giant switch inside session code.
 * They live here now. The sessions service keeps lifecycle, inbox and presence
 * and has no socket.
 *
 * WHAT THIS MODULE OWNS: the connection lifecycle, the machine principal, and
 * the routing table. Nothing else. Every case body moved to the feature that
 * owns it; the gateway calls a port and stops.
 *
 * ---------------------------------------------------------------------------
 * THE PRINCIPAL, AND WHY IT IS AN OBJECT
 * ---------------------------------------------------------------------------
 * A daemon connection is a MACHINE PRINCIPAL (`docs/multi-user-readiness.md`
 * §3.1.4: machines are owned compute, with see / use / manage as separate verbs
 * and `use` a CODE-EXECUTION boundary). Every routed frame carries one, so a
 * feature port can enforce those verbs once ownership lands (POD-1079).
 *
 * The principal comes from the AUTHENTICATED TRANSPORT ONLY — ADR 3 D7, ADR 5
 * D5, resolved by the strategy modules POD-388 landed and handed to
 * {@link DaemonMux.attachDaemon} by `daemon-socket.ts`. It is NEVER read out of
 * a frame body. No `DaemonMessage` even has a machine field today, and
 * `daemon-mux.test.ts` pins that an injected one is inert.
 *
 * `DaemonPeer` also admits a bare machine id. That is the IN-PROCESS form used
 * by the all-in-one local daemon link and by the test harness, and it can only
 * ever become a MACHINE principal — there is deliberately no path here through
 * which a user or operator identity could reach the daemon path, which is the
 * multi-user hole this extraction had to avoid. The socket path cannot use it:
 * `daemon-socket.ts` holds a `MachinePrincipal` and passes that object through.
 *
 * ---------------------------------------------------------------------------
 * WRITER CLASS
 * ---------------------------------------------------------------------------
 * ADR 1's permitted-writers column has FOUR classes — operator, agent-session,
 * DAEMON and SYSTEM — and ADR 9 carries the same taxonomy. A daemon-observed
 * runtime field (status, exitCode, epoch, geometry, resumable/resume,
 * transcriptAvailable, busy, agentState, agentColor, clientCount, activity
 * timestamps) is a single-writer OBSERVATION stream whose source is the daemon.
 * So the mux attributes those writes to the machine principal it resolved: not
 * to a person, and not to the system class. Server-side automations that fold or
 * derive from them (boot reconcile, expiry, the steward) are the SYSTEM class of
 * §3.1.6 S5 and are not delegated — neither carries an on-behalf-of, and
 * `attributionOf(machinePrincipal).onBehalfOf` is `null` by construction.
 */

import { createLogger } from '@podium/logger'
import { asMachineId, type MachineId, type WorkspaceId } from '@podium/model'
import type { DaemonPtyOutputBatch, MachinePrincipal } from '@podium/protocol'
import { asCapabilityRef, asDeviceId } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { withOperation } from '../store/executor/operation-scope'
import {
  type DaemonPortId,
  daemonPlaneClassFor,
  daemonPortsFor,
  type RpcDaemonFrame,
  type SessionsDaemonFrame,
} from './daemon-frame-routing'
import type { DaemonControlPeer, DaemonFeaturePorts, DaemonFrame } from './daemon-ports'

const log = createLogger('server:gateway')

/**
 * Either a resolved transport principal (the socket path) or a bare machine id
 * (the in-process link and the test harness). See the header: a string can only
 * become a machine principal.
 */
export type DaemonPeer = MachinePrincipal | string

/**
 * The in-process machine principal. `device` names the BINDING, not an identity
 * (ADR 3 Amendment 1 D14.1), and `in-process` is the honest name for a link with
 * no socket. Nothing here can produce a user, agent or system principal.
 */
export const inProcessMachinePrincipal = (machineId: MachineId): MachinePrincipal => ({
  kind: 'machine',
  machine: asMachineId(machineId),
  device: asDeviceId(`in-process:${machineId}`),
  capability: asCapabilityRef(`cap:machine:${machineId}`),
})

const principalOf = (peer: DaemonPeer): MachinePrincipal =>
  typeof peer === 'string' ? inProcessMachinePrincipal(asMachineId(peer)) : peer

/**
 * Per-frame dispatch, TOTAL over `DaemonMessage` by construction: the value is a
 * function per type, and `satisfies` makes a missing type a compile error. There
 * is no string-built method name and no `any` — a reviewer can read the owner of
 * every frame off one table.
 */
type Dispatcher = {
  [K in DaemonMessage['type']]: (
    ports: DaemonFeaturePorts,
    principal: MachinePrincipal,
    msg: DaemonFrame<K>,
    /** The workspace the frame's socket was bound to; undefined for the
     *  in-process link and test harnesses, which are the registry's own. */
    boundWorkspace: WorkspaceId | undefined,
  ) => void | Promise<void>
}

const toSessions = (
  ports: DaemonFeaturePorts,
  principal: MachinePrincipal,
  msg: SessionsDaemonFrame,
): void => ports.sessions.onSessionDaemonFrame(principal, msg)

/** Every request-correlated reply, to the one correlator, with its answerer. */
const toRpc = (ports: DaemonFeaturePorts, principal: MachinePrincipal, msg: RpcDaemonFrame): void =>
  ports.rpc.settleDaemonReply(principal.machine, msg)

const DISPATCH: Dispatcher = {
  // ---- sessions ----
  driverSelected: toSessions,
  bind: toSessions,
  geometryApplied: toSessions,
  agentFrame: toSessions,
  agentFrameBatch: toSessions,
  agentExit: toSessions,
  spawnError: toSessions,
  reattachFailed: toSessions,
  sessionKillResult: toSessions,
  // POD-7684: the sessions the daemon holds.
  machineSessionsHeld: toSessions,
  transcriptDelta: toSessions,
  agentContext: toSessions,
  sessionResumeRef: toSessions,
  sessionCwd: toSessions,
  sessionGitActivity: toSessions,
  sessionOpenUrl: toSessions,
  sessionOpenUrlResult: toSessions,
  // AGENT RUNTIME CONTRACT (POD-1761 W3) — the driver's causal stream.
  runtimeEvent: toSessions,
  runtimeFineEvent: toSessions,
  runtimeQueueDrainAbandoned: toSessions,
  /** POD-2023 — a protocol driver's ask, on its way to the interactions
   *  aggregate. `toSessions` because the sessions feature owns the per-session
   *  fan-out and already holds the interaction service. */
  runtimeInteractionAsked: toSessions,

  // ---- machines: the machine's own reported inventory, scoped by principal ----
  inventoryReport: (ports, principal, msg) =>
    ports.machines.recordInventory(principal.machine, msg.inventory, msg.descriptors),
  machineHarnessVersion: (ports, principal, msg) =>
    ports.machines.recordHarnessVersion(principal.machine, msg),
  machineDiagnostic: (ports, principal, msg) =>
    ports.machines.recordDiagnostic(principal.machine, msg),
  updateStatus: (ports, principal, msg) => ports.updates.onUpdateStatus(principal.machine, msg),

  // ---- hosts: a per-machine fact, so the machine rides the delivery path ----
  hostMetrics: (ports, principal, msg) => {
    const { type: _type, ...sample } = msg
    const result = ports.hosts.onHostMetrics(principal.machine, sample)
    ports.machines.recordDaemonReadiness(principal.machine, msg.daemonReadiness)
    return result
  },
  memoryBreakdownResult: (ports, principal, msg) =>
    ports.hosts.onMemoryBreakdownResult(principal.machine, msg),
  reclaimDiskEstimateResult: (ports, principal, msg) =>
    ports.hosts.onReclaimDiskEstimateResult(principal.machine, msg),

  // ---- conversations: discovery is per-machine ----
  conversationsChanged: (ports, principal, msg) =>
    ports.conversations.onDiscovery(
      principal.machine,
      msg.conversations,
      msg.diagnostics,
      msg.removed,
    ),
  transcriptMirrorResult: (ports, principal, msg) =>
    ports.conversations.onTranscriptMirrorResult(principal.machine, msg),
  // Dual ownership, preserved from the pre-extraction switch: a scan is BOTH a
  // conversation discovery and the reply to an RPC. Order matters and is the
  // table's, not a send site's.
  scanResult: (ports, principal, msg) => {
    const discovered = ports.conversations.onDiscovery(
      principal.machine,
      msg.conversations,
      msg.diagnostics,
      msg.removed,
    )
    ports.rpc.settleDaemonReply(principal.machine, msg)
    return discovered
  },

  // ---- RPC replies: ONE correlator, and it is told WHO answered ----
  //
  // Twenty-three near-identical `(ports, _p, msg) => ports.rpc.onXResult(msg)`
  // lines used to sit here, one per consumer-owned pending map. They were the
  // gateway-side half of a correlator spread across a dozen files. There is one
  // correlator now (`modules/daemon-request.ts`), so there is one line per frame
  // and every one of them carries `principal.machine` — the answering machine,
  // resolved from the AUTHENTICATED TRANSPORT, which the correlator checks
  // against the machine the request was sent to (POD-1175).
  scanReposResult: toRpc,
  transcriptPathsResult: toRpc,
  dirOpResult: toRpc,
  githubCliResult: toRpc,
  repoOpResult: toRpc,
  harnessExecResult: toRpc,
  usageResult: toRpc,
  agentQuotaResult: toRpc,
  quotaHistoryResult: toRpc,
  modelProbeResult: toRpc,
  devArtifactProbeResult: toRpc,
  gitStateProbeResult: toRpc,
  // SERVER-SIDE LLM OVER A CATALOG CODEX LOGIN (POD-4750) — a correlated
  // reply like every other daemon verb: one correlator, told who answered.
  codexCompleteResult: toRpc,
  imageUploadResult: toRpc,
  transcriptReadResult: toRpc,
  fileReadResult: toRpc,
  fileWriteResult: toRpc,
  fileAssetResult: toRpc,
  dirListResult: toRpc,
  handoffExportResult: toRpc,
  handoffChunkReadResult: toRpc,
  handoffImportChunkResult: toRpc,
  handoffImportResult: toRpc,
  handoffBindingFinalizeResult: toRpc,
  workspaceExportResult: toRpc,
  workspaceImportResult: toRpc,
  workspaceCleanResult: toRpc,
  credentialExportResult: toRpc,
  credentialInstallResult: toRpc,
  oauthLoopbackResult: toRpc,
  oauthLoopbackCallback: toRpc,
  homeEnsureResult: toRpc,
  harnessHomeInfoResult: toRpc,
  harnessHomeRemoveResult: toRpc,
  harnessInstallResult: toRpc,
  harnessCheckResult: toRpc,
  harnessBackResult: toRpc,
  harnessPauseResult: toRpc,
  harnessResumeResult: toRpc,
  harnessTakeSettingsResult: toRpc,
  harnessRemoveChangesResult: toRpc,
  harnessChangesResult: toRpc,
  harnessRemoveResult: toRpc,
  harnessCancelInstallResult: toRpc,
  desktopResult: toRpc,
  desktopHomeResult: toRpc,
  conversationPrepareResult: toRpc,
  machineUninstallResult: toRpc,
  homeRemoveResult: toRpc,
  credentialRemoveResult: toRpc,

  serverTransferResult: toRpc,
  serverEndpointResult: toRpc,
  shippingJobResult: toRpc,
  shippingEvidenceResult: toRpc,
  shippingRepairApplyResult: toRpc,
  // AGENT RUNTIME CONTRACT (POD-1761 W3) — six request flows, one
  // correlator; interrupt completes through the event stream, not a receipt.
  runtimeStageAttachmentResult: toRpc,
  runtimeSendResult: toRpc,
  runtimeLifecycleResult: toRpc,
  runtimeConfigureResult: toRpc,
  runtimeAnswerResult: toRpc,
  runtimeSnapshotResult: toRpc,
  runtimeContextReadResult: toRpc,
  runtimeHistoryResult: toRpc,
  // ---- headless ----
  headlessTurnEvent: (ports, _p, msg) => ports.headless.onTurnEvent(msg),
  headlessTurnResult: (ports, _p, msg) => ports.headless.onTurnResult(msg),
  headlessBindResult: (ports, _p, msg) => ports.headless.onBindResult(msg),

  // ---- fleet daemon logs: filed under the AUTHENTICATED machine (POD-3156) ----
  daemonLogBatch: (ports, principal, msg) => ports.logs.onDaemonLogBatch(principal.machine, msg),

  // ---- approvals ----
  approvalExecResult: (ports, _p, msg) => ports.approvals.onExecResult(msg),

  // ---- THE AGENT COMMAND RELAY. Its own port; nothing else reaches it. ----
  // The socket's bound workspace goes with it (POD-7558): the relay stamps the
  // caller's capability from the binding, not from the store that receives it.
  agentRelayRequest: (ports, principal, msg, bound) =>
    ports.agentRelay.run(principal.machine, msg, bound),

  // ---- topics: a daemon-produced value, checked against THIS machine ----
  topicPublish: (ports, principal, msg) => ports.topics.onTopicPublish(principal.machine, msg),
  // ---- settings held by the daemon (POD-7689), filed by the transport's machine ----
  machineSettingsHeld: (ports, principal, msg) =>
    ports.machineSettings.onHeld(principal.machine, msg),

  // ---- machine commands (POD-7688): filed under the AUTHENTICATED machine ----
  machineCommandsReceived: (ports, principal, msg) =>
    ports.machineCommands.onCommandsReceived(principal.machine, msg),
  sessionStartMaterialRequest: (ports, principal, msg) =>
    ports.machineCommands.onStartMaterialRequest(principal.machine, msg),

  // ---- machine reports (POD-7725): filed under the AUTHENTICATED machine ----
  machineReportsState: (ports, principal, msg) =>
    ports.machineReports.onState(principal.machine, msg),
  machineReports: (ports, principal, msg) => ports.machineReports.onBatch(principal.machine, msg),

  // ---- machine queries (POD-8022): matched to the query sent to the AUTHENTICATED machine ----
  machineQueryAnswer: (ports, principal, msg) =>
    ports.machineQueries.onAnswer(principal.machine, msg),
}

/** Bus emits the mux owns (machine reachability is a gateway fact, not a session one). */
export interface DaemonMuxBus {
  emit(event: 'machine.connected', payload: { machineId: MachineId }): void
  emit(event: 'machine.disconnected', payload: { machineId: MachineId }): void
}

export interface DaemonMuxDeps {
  readonly ports: DaemonFeaturePorts
  readonly bus: DaemonMuxBus
}

export class DaemonMux {
  constructor(private readonly deps: DaemonMuxDeps) {}

  /**
   * A daemon proved its identity and is now reachable.
   *
   * The ORDER below is load-bearing: socket registration, then the queued flush,
   * then the request for the sessions the daemon holds, then the sessions port's
   * own attach work (drain / lake sweep / priorities / park / headless binds), then
   * the machine broadcast, then the bus. `attachDaemon` synchronously flushes buffered control frames, so the
   * caller must already have sent its handshake reply — see `daemon-socket.ts`.
   *
   * A placeholder-adoption step used to sit between registration and the flush,
   * fired only when the attaching machine was the hard-coded local one. It is gone
   * with the placeholder: rows are written under a real machine id from boot, so an
   * attaching daemon has nothing to claim — it just becomes reachable.
   */
  async attachDaemon(
    peer: DaemonPeer,
    transport: DaemonControlPeer,
    caps?: readonly string[],
  ): Promise<void> {
    const principal = principalOf(peer)
    const machineId = principal.machine
    const { machines, sessions } = this.deps.ports
    // `caps` is what THIS socket negotiated (POD-3239). It travels with the
    // attach because that is the moment the answer changes, and it is the live
    // socket's answer — an in-process link and an older daemon both legitimately
    // arrive with none.
    // AWAITED: attach writes this machine's daemon COMPONENT, and every
    // capability guard reads that row. Dropped, attachDaemon resolves before the
    // component exists, so the next call decides the machine runs no daemon --
    // and the write lands after the store's scheduler starts draining.
    await machines.attach(machineId, transport, caps)
    // SAY THAT IT HAPPENED (POD-1585). Attach/detach ran silently, so a server
    // log with no daemon line looked identical whether the fleet was healthy or
    // no daemon had ever arrived — an instrument that cannot say NO. That silence
    // was read as proof a daemon never registered, and working server code was
    // filed as a pre-merge blocker on it. This is the exact transition the UI's
    // `online` dot reads (a live socket in this mux), so the log and the dot now
    // have one shared cause; logging here rather than at the socket also covers
    // the in-process link, and keeps the superseded-socket guard below authoritative.
    log.info('daemon attached — the machine is now online', { machineId })
    await machines.flushQueued(machineId)
    // THE ONE QUESTION AFTER A CONNECT (POD-7684): which sessions the daemon holds. Behind the
    // queued frames on the same ordered link, so the answer covers every start sent before.
    machines.requestSessionsHeld(machineId)
    await sessions.onMachineAttached(principal)
    this.deps.bus.emit('machine.connected', { machineId })
  }

  /**
   * That daemon's socket closed. `send` identifies WHICH socket: a superseded
   * socket's late close must not evict the live registration, nor mark this
   * machine's sessions as awaiting a rebind behind the daemon's back.
   *
   * `machine.disconnected` is emitted BEFORE the session sweep, preserving the
   * pre-module ordering (the hosts module drops this machine's health sample and
   * rebroadcasts where the inline delete used to sit).
   */
  detachDaemon(peer: DaemonPeer, transport?: DaemonControlPeer): void {
    const principal = principalOf(peer)
    const machineId = principal.machine
    const { machines, sessions } = this.deps.ports
    // Below the supersede guard on purpose: a stale socket's late close is not a
    // machine going offline, and logging it as one would recreate the confusion
    // the attach line above exists to end.
    if (!machines.detach(machineId, transport)) return
    log.info('daemon detached — the machine is now offline', { machineId })
    this.deps.bus.emit('machine.disconnected', { machineId })
    sessions.onMachineDetached(principal)
  }

  routeDaemonOutput(peer: DaemonPeer, batch: DaemonPtyOutputBatch): void {
    const principal = principalOf(peer)
    this.deps.ports.sessions.onSessionDaemonOutput(principal, batch)
  }

  /**
   * Route ONE inbound daemon frame to the feature port that owns it.
   *
   * An unknown type is DROPPED, never guessed at: a gateway that cannot classify
   * a frame must refuse it (POD-317's no-local-reclassification rule). Both
   * lookups have to answer — the ADR 7 plane inventory AND the owner table — so
   * a frame classified in one and forgotten in the other cannot slip through as
   * a default.
   */
  routeDaemonFrame(
    peer: DaemonPeer,
    msg: DaemonMessage,
    /** The socket's bound workspace (POD-7558); absent for the in-process link. */
    boundWorkspace?: WorkspaceId,
  ): Promise<void> {
    const principal = principalOf(peer)
    if (daemonPlaneClassFor(msg.type) === null || daemonPortsFor(msg.type) === null) {
      log.warn('refused an unclassified daemon frame', { frameType: msg.type })
      return Promise.resolve()
    }
    const dispatch = DISPATCH[msg.type] as (
      ports: DaemonFeaturePorts,
      principal: MachinePrincipal,
      msg: DaemonMessage,
      boundWorkspace: WorkspaceId | undefined,
    ) => void | Promise<void>
    // Production ingress deliberately does not wait. Return the catch-handled
    // completion so tests can observe handler effects without timers or polling.
    // One frame is one operation: memos that opt in (the grants loader) answer
    // a row once for all its phases, before, inside and after its write spans
    // (POD-6189, `store/executor/operation-scope.ts`).
    const routed = Promise.resolve(
      withOperation(() => dispatch(this.deps.ports, principal, msg, boundWorkspace)),
    )
    return routed.catch((err: unknown) => {
      log.error('a daemon frame handler failed', { frameType: msg.type, err })
    })
  }

  /** Which port(s) own a frame type — exposed for the routing audit. */
  static portsFor(type: string): readonly DaemonPortId[] | null {
    return daemonPortsFor(type)
  }
}
