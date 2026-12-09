/**
 * THE FEATURE PORTS THE DAEMON MUX ROUTES TO (POD-389).
 *
 * Each interface is the narrow slice of ONE feature module the gateway is
 * allowed to reach. They are declared here — not imported from the services —
 * so the dependency points the right way: the gateway names what it needs, and
 * a feature satisfies it structurally. Nothing here interprets a frame; every
 * method body lives in the owning module.
 *
 * WHERE THE MACHINE PRINCIPAL APPEARS: on every method whose frame is
 * machine-adjacent under `docs/multi-user-readiness.md` §3.1.1, and on the
 * sessions port's whole surface (a daemon-observed session write is attributed
 * to the MACHINE, ADR 1's daemon writer class — never to a person).
 *
 * IT APPEARS ON THE REQUEST-CORRELATED REPLIES TOO, since POD-318. Those methods
 * used to take the message alone, which is exactly why `MACHINE_SCOPE_CARRIER`
 * could only RECORD the request-correlated claim instead of enforcing it: the
 * settle path never learned who answered. Every reply port below now takes the
 * answering machine id as its first argument, and the correlator refuses a reply
 * from a machine other than the one the request was sent to (POD-1175).
 */

import type {
  ConversationDiagnosticWire,
  ConversationDiscoveryWire,
  MachineId,
  SessionId,
  WorkspaceId,
} from '@podium/model'
import type { DaemonPtyInputBatch, DaemonPtyOutputBatch, MachinePrincipal } from '@podium/protocol'
import type { ControlMessage, DaemonMessage } from '@podium/protocol/daemon'
import type { RpcDaemonFrame, SessionsDaemonFrame } from './daemon-frame-routing'

/** A frame of a given type. */
export type DaemonFrame<T extends DaemonMessage['type']> = Extract<DaemonMessage, { type: T }>

/** Outbound control-message sink for one daemon socket (`Send<ControlMessage>`). */
export type ControlSend = (msg: ControlMessage) => void

/** One daemon connection's reliable control and canonical PTY-input sinks. */
export interface DaemonControlTransport {
  send: ControlSend
  sendInput(input: DaemonPtyInputBatch): void
}
export type DaemonControlPeer = ControlSend | DaemonControlTransport

/**
 * Outbound session-inbox leg of the daemon gateway.
 *
 * This is transport only: the caller has already authorized the command at the
 * command boundary, and a durable queued input is authorized again immediately
 * before this port is called. The port deliberately carries neither a
 * capability nor an authorization result, so it cannot cache either one (ADR 3
 * D8/D16; POD-394).
 */
export interface SessionInputGatewayPort {
  /** The daemon connection and this session's PTY bind both exist now. */
  canSendInput(sessionId: SessionId): boolean
  sendInput(machineId: MachineId, input: DaemonPtyInputBatch): void
}

/**
 * SESSIONS. Lifecycle, inbox and presence stay here; the socket does not. The
 * two lifecycle hooks are what `attachDaemon`/`detachDaemon` used to do inline,
 * minus the machine bookkeeping and the bus emits the gateway now orchestrates.
 */
export interface SessionsDaemonPort {
  /** This machine's daemon just became reachable: drain, park, re-probe, re-bind. */
  onMachineAttached(principal: MachinePrincipal): Promise<void>
  /** Its daemon went away: this machine's live sessions await a daemon rebind. */
  onMachineDetached(principal: MachinePrincipal): void
  /** One session-owned frame, attributed to the machine that sent it. */
  onSessionDaemonFrame(principal: MachinePrincipal, msg: SessionsDaemonFrame): void
  /** One raw PTY-output batch, attributed to the machine that sent it. */
  onSessionDaemonOutput(principal: MachinePrincipal, batch: DaemonPtyOutputBatch): void
}

/** MACHINES. Socket bookkeeping plus the machine's own reported inventory. */
export interface MachinesDaemonPort {
  /** `caps` is this SOCKET's negotiated capability set (POD-3239). Live, not
   *  durable: a machine that reconnects with an older daemon must lose the
   *  capability the previous one had, and a persisted list could not do that. */
  attach(
    machineId: MachineId,
    transport: DaemonControlPeer,
    caps?: readonly string[],
  ): Promise<void>
  detach(machineId: MachineId, transport?: DaemonControlPeer): boolean
  flushQueued(machineId: MachineId): void | Promise<void>
  /** Ask the daemon once for the sessions it holds, after the queued flush (POD-7684). */
  requestSessionsHeld(machineId: MachineId): void
  /** Write a machine's synced records after a write that may have moved them
   *  (POD-6644). A socket attach cannot yield, so it schedules this and the
   *  service logs any rejection (rule 51b). */
  recordDaemonReadiness(
    machineId: MachineId,
    readiness: DaemonFrame<'hostMetrics'>['daemonReadiness'],
  ): void
  recordInventory(
    machineId: MachineId,
    inventory: DaemonFrame<'inventoryReport'>['inventory'],
    descriptors?: DaemonFrame<'inventoryReport'>['descriptors'],
  ): Promise<void>
  recordHarnessVersion(
    machineId: MachineId,
    report: DaemonFrame<'machineHarnessVersion'>,
  ): Promise<void>
  recordDiagnostic(machineId: MachineId, diagnostic: DaemonFrame<'machineDiagnostic'>): void
}

/**
 * FLEET DAEMON LOGS (POD-3156). A batch of one daemon's own records.
 *
 * The machine is an ARGUMENT, from the authenticated transport, and there is
 * deliberately no machine field on the frame for it to disagree with: these
 * records are FILED by machine, so a payload-supplied identity would be a
 * caller naming the file it writes into.
 */
export interface LogsDaemonPort {
  onDaemonLogBatch(machineId: MachineId, msg: DaemonFrame<'daemonLogBatch'>): void
}

/** UPDATES. Status is scoped by the authenticated daemon transport. */
export interface UpdatesDaemonPort {
  onUpdateStatus(machineId: MachineId, message: DaemonFrame<'updateStatus'>): void
}

/** HOSTS. Health samples are per-machine facts and are scoped by the principal;
 *  so is the memory-breakdown reply, which the correlator checks the sender of. */
export interface HostsDaemonPort {
  onHostMetrics(machineId: MachineId, sample: Omit<DaemonFrame<'hostMetrics'>, 'type'>): void
  onMemoryBreakdownResult(machineId: MachineId, msg: DaemonFrame<'memoryBreakdownResult'>): void
  onReclaimDiskEstimateResult(
    machineId: MachineId,
    msg: DaemonFrame<'reclaimDiskEstimateResult'>,
  ): void
}

/** CONVERSATIONS. Discovery is per-machine; the mirror read is request-correlated
 *  and settles through the same correlator, so it takes the answering machine. */
export interface ConversationsDaemonPort {
  onDiscovery(
    machineId: MachineId,
    conversations: ConversationDiscoveryWire[],
    diagnostics: ConversationDiagnosticWire[],
    removed?: string[],
  ): void | Promise<void>
  onTranscriptMirrorResult(machineId: MachineId, msg: DaemonFrame<'transcriptMirrorResult'>): void
  triggerLakeSweep(machineId: MachineId): void
}

/**
 * RPC REPLIES — ONE METHOD, because there is one correlator (POD-318).
 *
 * This used to be twenty-three hand-paired `on*Result` methods, each mirroring a
 * consumer-owned pending map. The maps are gone, so the pairing has nothing left
 * to mirror: a correlated reply is settled by `requestId`, and which frame
 * carried it is the OWNING MODULE's business, not the gateway's. The frame union
 * is derived from `DAEMON_FRAME_PORTS`, so a new reply frame routed to `rpc`
 * arrives here without touching this interface — and the module's own settle
 * table is a compile error until it handles it.
 *
 * `machineId` is the ANSWERING machine, from the authenticated transport. It is
 * the whole reason this port changed shape: without it the correlator cannot
 * tell a reply to your request from a reply to someone else's (POD-1175).
 */
export interface RpcDaemonPort {
  settleDaemonReply(machineId: MachineId, msg: RpcDaemonFrame): void
}

/** HEADLESS turns. */
export interface HeadlessDaemonPort {
  onTurnEvent(msg: DaemonFrame<'headlessTurnEvent'>): void
  onTurnResult(msg: DaemonFrame<'headlessTurnResult'>): void
  onBindResult(msg: DaemonFrame<'headlessBindResult'>): void
}

/** APPROVALS. */
export interface ApprovalsDaemonPort {
  onExecResult(msg: DaemonFrame<'approvalExecResult'>): void
}

/**
 * THE AGENT COMMAND RELAY — its OWN port, never merged with the host edge.
 *
 * ADR 7 D2 / ADR 5 D7, restated by SP-fccf and SP-a43e: the relay
 * bakes session identity into its URL path, so a host callback routed through it
 * re-homes identity. The two surfaces arrive on the SAME SOCKET and this
 * extraction is exactly where they would be easiest to quietly merge — hence a
 * separate port with exactly one frame reaching it.
 */
export interface AgentRelayDaemonPort {
  /** `boundWorkspace` is the workspace the daemon's socket was bound to
   *  (POD-7558), absent for the in-process link. */
  run(
    machineId: MachineId,
    msg: DaemonFrame<'agentRelayRequest'>,
    boundWorkspace?: WorkspaceId,
  ): void | Promise<void>
}

/**
 * TOPICS (ADR 7 Amendment 2 D21). A daemon-produced value for one key. The
 * machine comes from the transport: a daemon may publish only keys its own
 * machine produces, and the port refuses any other.
 */
export interface TopicsDaemonPort {
  onTopicPublish(machineId: MachineId, msg: DaemonFrame<'topicPublish'>): void
}

/**
 * SETTINGS HELD BY THE DAEMON (POD-7689). The machine comes from the transport: a daemon reports
 * only the settings of its own machine and its sessions.
 */
export interface MachineSettingsDaemonPort {
  onHeld(machineId: MachineId, msg: DaemonFrame<'machineSettingsHeld'>): void | Promise<void>
}

/** Everything the mux is given. */
/** Machine commands (POD-7688): the daemon's mark, by machine. */
export interface MachineCommandsDaemonPort {
  onCommandsReceived(machineId: MachineId, msg: DaemonFrame<'machineCommandsReceived'>): void
  /** A server call of a `session.run` command (POD-7680): its start material, by machine. */
  onStartMaterialRequest(
    machineId: MachineId,
    msg: DaemonFrame<'sessionStartMaterialRequest'>,
  ): void | Promise<void>
}

/**
 * Machine reports (POD-7725): the daemon's report handshake and its batches, by machine. The
 * machine comes from the transport; a batch never names it.
 */
export interface MachineReportsDaemonPort {
  onState(machineId: MachineId, msg: DaemonFrame<'machineReportsState'>): void | Promise<void>
  onBatch(machineId: MachineId, msg: DaemonFrame<'machineReports'>): void | Promise<void>
}

/**
 * Machine queries (POD-8022): the one answer of every kind, by the transport's machine. The
 * service settles it only for a query sent to that machine on its current link.
 */
export interface MachineQueriesDaemonPort {
  onAnswer(machineId: MachineId, msg: DaemonFrame<'machineQueryAnswer'>): void
}

export interface DaemonFeaturePorts {
  sessions: SessionsDaemonPort
  machines: MachinesDaemonPort
  hosts: HostsDaemonPort
  conversations: ConversationsDaemonPort
  rpc: RpcDaemonPort
  headless: HeadlessDaemonPort
  approvals: ApprovalsDaemonPort
  agentRelay: AgentRelayDaemonPort
  updates: UpdatesDaemonPort
  logs: LogsDaemonPort
  topics: TopicsDaemonPort
  machineSettings: MachineSettingsDaemonPort
  machineCommands: MachineCommandsDaemonPort
  machineReports: MachineReportsDaemonPort
  machineQueries: MachineQueriesDaemonPort
}
