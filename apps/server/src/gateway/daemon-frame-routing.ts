/**
 * THE DAEMON MUX'S ROUTING TABLE — which FEATURE PORT owns each inbound daemon
 * frame (POD-389, under POD-317's gateway).
 *
 * The gateway owns no feature logic. What it owns is this table: a total,
 * compile-checked map from `DaemonMessage['type']` to the feature port(s) that
 * handle it. Adding a daemon frame without naming its owner is a compile error
 * here, exactly as failing to classify it is a compile error in
 * `messages/message-class.ts`.
 *
 * THE PLANE IS NOT RE-DERIVED HERE. ADR 7's inventory (`DAEMON_PLANE_CLASS`) is
 * the single classification source; this module READS it and refuses anything it
 * cannot classify (`planeClassOf` returning null ⇒ the mux drops the frame).
 * POD-317's "no local reclassification" rule is why the plane never appears as a
 * literal in this file.
 */

import { DAEMON_PLANE_CLASS, type PlaneClass } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'

/**
 * The feature ports the daemon edge routes to. Each is owned by a module; the
 * gateway holds only the reference and the table below.
 */
export const DAEMON_PORT_IDS = [
  'sessions',
  'machines',
  'hosts',
  'conversations',
  'rpc',
  'headless',
  'agentRelay',
  'approvals',
  'updates',
  'logs',
  'topics',
  'machineSettings',
  'machineCommands',
  'machineReports',
  'machineQueries',
] as const
export type DaemonPortId = (typeof DAEMON_PORT_IDS)[number]

/**
 * Frame → owning port(s), TOTAL over `DaemonMessage`. A frame with two entries
 * is fanned out in array order (only `scanResult`, which is both a conversation
 * discovery and an RPC reply — that dual ownership predates this extraction and
 * is preserved deliberately rather than silently collapsed).
 */
export const DAEMON_FRAME_PORTS = {
  // ---- session-owned: session-keyed runtime, lifecycle and host callbacks ----
  driverSelected: ['sessions'],
  bind: ['sessions'],
  geometryApplied: ['sessions'],
  agentFrame: ['sessions'],
  agentFrameBatch: ['sessions'],
  agentExit: ['sessions'],
  spawnError: ['sessions'],
  reattachFailed: ['sessions'],
  sessionKillResult: ['sessions'],
  // The sessions a daemon holds and the durable end of one (POD-7684).
  machineSessionsHeld: ['sessions'],
  transcriptDelta: ['sessions'],
  agentContext: ['sessions'],
  sessionResumeRef: ['sessions'],
  sessionCwd: ['sessions'],
  sessionGitActivity: ['sessions'],
  sessionOpenUrl: ['sessions'],
  sessionOpenUrlResult: ['sessions'],
  // AGENT RUNTIME CONTRACT (POD-1761 W3): the causal event stream a flagged
  // session's driver produces. Session-owned like every other per-session
  // observation, and attributed to the machine that sent it.
  runtimeEvent: ['sessions'],
  runtimeFineEvent: ['sessions'],
  /**
   * THE TURNS A QUEUE NEVER TYPED (POD-2132, POD-2202). Session-owned, and the
   * ownership check matters more here than for a read-only observation: acting on
   * this frame dead-letters durable rows, so only the machine that holds the
   * session may report that its queue gave up on them.
   */
  runtimeQueueDrainAbandoned: ['sessions'],
  /**
   * THE PROTOCOL ASK (POD-2023). Session-owned like every other per-session
   * observation: it names a session, it is attributed to the machine that sent
   * it, and it is the ingress by which a server-family driver's `permission` and
   * `question` asks reach the interactions aggregate. W1 held it out of the
   * union because it had no producer; W5 is the producer.
   */
  runtimeInteractionAsked: ['sessions'],

  // ---- machine-owned ----
  inventoryReport: ['machines'],
  machineDiagnostic: ['machines'],
  machineHarnessVersion: ['machines'],
  updateStatus: ['updates'],

  // ---- fleet daemon log capture (POD-3156) ----
  daemonLogBatch: ['logs'],

  // ---- host-owned ----
  hostMetrics: ['hosts', 'machines'],
  memoryBreakdownResult: ['hosts'],
  reclaimDiskEstimateResult: ['hosts'],

  // ---- conversation-owned ----
  conversationsChanged: ['conversations'],
  transcriptMirrorResult: ['conversations'],
  scanResult: ['conversations', 'rpc'],

  // ---- RPC replies, settled by the generic correlator (POD-318) ----
  scanReposResult: ['rpc'],
  transcriptPathsResult: ['rpc'],
  dirOpResult: ['rpc'],
  githubCliResult: ['rpc'],
  repoOpResult: ['rpc'],
  gitStateProbeResult: ['rpc'],
  harnessExecResult: ['rpc'],
  usageResult: ['rpc'],
  agentQuotaResult: ['rpc'],
  quotaHistoryResult: ['rpc'],
  modelProbeResult: ['rpc'],
  devArtifactProbeResult: ['rpc'],
  codexCompleteResult: ['rpc'],
  imageUploadResult: ['rpc'],
  transcriptReadResult: ['rpc'],
  fileReadResult: ['rpc'],
  fileWriteResult: ['rpc'],
  fileAssetResult: ['rpc'],
  dirListResult: ['rpc'],
  handoffExportResult: ['rpc'],
  handoffChunkReadResult: ['rpc'],
  handoffImportChunkResult: ['rpc'],
  handoffImportResult: ['rpc'],
  handoffBindingFinalizeResult: ['rpc'],
  workspaceExportResult: ['rpc'],
  workspaceImportResult: ['rpc'],
  workspaceCleanResult: ['rpc'],
  credentialExportResult: ['rpc'],
  credentialInstallResult: ['rpc'],
  // Sign in with ChatGPT (credential management §11): the listener's answer, and
  // the callback it relays, which goes to the listener the rpc module opened.
  oauthLoopbackResult: ['rpc'],
  oauthLoopbackCallback: ['rpc'],
  homeEnsureResult: ['rpc'],
  harnessHomeInfoResult: ['rpc'],
  harnessHomeRemoveResult: ['rpc'],
  harnessInstallResult: ['rpc'],
  harnessCheckResult: ['rpc'],
  harnessBackResult: ['rpc'],
  harnessPauseResult: ['rpc'],
  harnessResumeResult: ['rpc'],
  harnessTakeSettingsResult: ['rpc'],
  harnessRemoveChangesResult: ['rpc'],
  harnessChangesResult: ['rpc'],
  harnessRemoveResult: ['rpc'],
  harnessCancelInstallResult: ['rpc'],
  desktopResult: ['rpc'],
  desktopHomeResult: ['rpc'],
  conversationPrepareResult: ['rpc'],
  machineUninstallResult: ['rpc'],
  homeRemoveResult: ['rpc'],
  credentialRemoveResult: ['rpc'],
  serverTransferResult: ['rpc'],
  serverEndpointResult: ['rpc'],
  shippingJobResult: ['rpc'],
  shippingEvidenceResult: ['rpc'],
  shippingRepairApplyResult: ['rpc'],
  // AGENT RUNTIME CONTRACT (POD-1761 W3). Six runtime request flows; their
  // correlated receipts settle by `requestId` through the one correlator. The
  // interrupt flow completes through the event stream rather than a receipt.
  runtimeStageAttachmentResult: ['rpc'],
  runtimeSendResult: ['rpc'],
  runtimeLifecycleResult: ['rpc'],
  runtimeConfigureResult: ['rpc'],
  runtimeAnswerResult: ['rpc'],
  /** The correlated reply to a snapshot request — the observation bootstrap a
   *  server re-reads after a stream gap (POD-2023). Same correlator, no new
   *  port. */
  runtimeSnapshotResult: ['rpc'],
  runtimeContextReadResult: ['rpc'],
  runtimeHistoryResult: ['rpc'],

  // ---- headless-owned ----
  headlessTurnEvent: ['headless'],
  headlessTurnResult: ['headless'],
  headlessBindResult: ['headless'],

  // ---- approvals ----
  approvalExecResult: ['approvals'],

  // ---- THE AGENT COMMAND RELAY, and nothing else (ADR 7 D2 / ADR 5 D7) ----
  agentRelayRequest: ['agentRelay'],

  // ---- topics (ADR 7 Amendment 2 D21): a daemon-produced value, by key ----
  topicPublish: ['topics'],

  // Settings held by the daemon (POD-7689): the daemon's held list, after every connect and
  // after every apply. Filed by machine, from the authenticated transport.
  machineSettingsHeld: ['machineSettings'],
  // ---- machine commands (POD-7688): the daemon's mark and its command reports ----
  machineCommandsReceived: ['machineCommands'],
  // The start material of a `session.run` command (POD-7680): a server call, by machine.
  sessionStartMaterialRequest: ['machineCommands'],
  // ---- machine reports (POD-7725): every report a machine makes, and its handshake ----
  machineReportsState: ['machineReports'],
  machineReports: ['machineReports'],
  // ---- machine queries (POD-8022): the one answer of every kind, by the transport's machine ----
  machineQueryAnswer: ['machineQueries'],
} as const satisfies Record<DaemonMessage['type'], readonly [DaemonPortId, ...DaemonPortId[]]>

/** The session-owned subset, as a type — the sessions port's frame argument. */
export type SessionsDaemonFrameType = {
  [K in keyof typeof DAEMON_FRAME_PORTS]: (typeof DAEMON_FRAME_PORTS)[K] extends readonly [
    'sessions',
  ]
    ? K
    : never
}[keyof typeof DAEMON_FRAME_PORTS]

export type SessionsDaemonFrame = Extract<DaemonMessage, { type: SessionsDaemonFrameType }>

/**
 * The RPC-owned subset, as a type — DERIVED from the table above rather than
 * restated, so the correlator's fan-in stays total over exactly the frames the
 * gateway routes to it. This is MEMBERSHIP, not sole ownership: `scanResult` is
 * both a conversation discovery and an RPC reply, and belongs in both.
 */
export type RpcDaemonFrameType = {
  [K in keyof typeof DAEMON_FRAME_PORTS]: 'rpc' extends (typeof DAEMON_FRAME_PORTS)[K][number]
    ? K
    : never
}[keyof typeof DAEMON_FRAME_PORTS]

export type RpcDaemonFrame = Extract<DaemonMessage, { type: RpcDaemonFrameType }>

/**
 * HOW A MACHINE-ADJACENT FRAME CARRIES ITS MACHINE SCOPE.
 *
 * `docs/multi-user-readiness.md` §3.1.1: every per-machine fact — repos and
 * prefixes, worktrees, harness and model inventory, host metrics — inherits that
 * machine's scoping and carries no visibility of its own. The mux is where those
 * facts enter the system, so a frame routed without its machine identity becomes
 * an unscopable projection downstream.
 *
 * This is an AUDIT, not an assumption: every machine-adjacent frame is listed
 * with the mechanism that carries its scope, and `daemon-mux.test.ts` fails if a
 * frame here is routed to a port method that receives neither.
 *
 * - `principal` — the port method takes the resolved machine principal (or its
 *   machine id) as an argument. Scope is carried on the delivery path.
 * - `request-correlated` — the frame is a reply the server itself asked a NAMED
 *   machine for; the scope was fixed when the request was sent, and the ANSWERER
 *   is checked against it before the request settles.
 *
 * THE GAP THIS USED TO RECORD IS CLOSED (POD-1175, by POD-318). The
 * `request-correlated` rows settled in pending maps keyed by `requestId` ALONE,
 * so the claim above was an assertion nothing enforced: machine B's reply could
 * settle a request sent to machine A. The maps are gone; every correlated reply
 * now settles through `modules/daemon-request.ts`, which is handed
 * `principal.machine` on the delivery path and REFUSES an answer from any
 * machine other than the one the request was sent to (the request is left to
 * time out). The gateway still re-creates no correlator of its own — it only
 * carries the principal to the one that exists.
 */
export const MACHINE_SCOPE_CARRIER = {
  runtimeContextReadResult: 'request-correlated',
  inventoryReport: 'principal',
  machineDiagnostic: 'principal',
  machineHarnessVersion: 'principal',
  updateStatus: 'principal',
  // Filed UNDER the machine, so the machine had better not come from the frame.
  daemonLogBatch: 'principal',
  hostMetrics: 'principal',
  // The key names a machine-produced topic; the port checks it against THIS machine.
  topicPublish: 'principal',
  machineSettingsHeld: 'principal',
  memoryBreakdownResult: 'request-correlated',
  reclaimDiskEstimateResult: 'request-correlated',
  scanResult: 'principal',
  conversationsChanged: 'principal',
  scanReposResult: 'request-correlated',
  transcriptPathsResult: 'request-correlated',
  dirOpResult: 'request-correlated',
  desktopResult: 'request-correlated',
  desktopHomeResult: 'request-correlated',
  githubCliResult: 'request-correlated',
  devArtifactProbeResult: 'request-correlated',
  gitStateProbeResult: 'request-correlated',
  repoOpResult: 'request-correlated',
  transcriptMirrorResult: 'request-correlated',
  shippingJobResult: 'request-correlated',
  shippingEvidenceResult: 'request-correlated',
  shippingRepairApplyResult: 'request-correlated',
  serverEndpointResult: 'request-correlated',
  // A command is read and written only under the AUTHENTICATED machine: a mark or a report
  // never names its machine, so one machine cannot move another's commands.
  machineCommandsReceived: 'principal',
  // Answered only for a command of the AUTHENTICATED machine (POD-7680).
  sessionStartMaterialRequest: 'principal',
  // A machine report is filed under the AUTHENTICATED machine (POD-7725): a batch never names
  // its machine, and a session report is checked against it.
  machineReportsState: 'principal',
  machineReports: 'principal',
  // Settles only the query sent to the ANSWERING machine on the link it went out on (POD-1175).
  machineQueryAnswer: 'request-correlated',
} as const satisfies Partial<Record<DaemonMessage['type'], 'principal' | 'request-correlated'>>

export type MachineAdjacentFrameType = keyof typeof MACHINE_SCOPE_CARRIER

/** Machine-adjacent frames whose scope rides the DELIVERY path, not a request. */
export const PRINCIPAL_SCOPED_FRAMES = Object.entries(MACHINE_SCOPE_CARRIER)
  .filter(([, carrier]) => carrier === 'principal')
  .map(([type]) => type) as MachineAdjacentFrameType[]

/**
 * Machine-adjacent frames that are REPLIES to a request the server sent.
 *
 * These also have to reach their port with the answering machine, or the
 * correlator has nothing to compare the target against and the
 * `request-correlated` claim goes back to being unenforceable. `daemon-mux.test.ts`
 * audits every row here, so dropping the principal from one of these dispatch
 * lines — the exact shape the code had before POD-318 — fails the mux's suite.
 */
export const REQUEST_CORRELATED_FRAMES = Object.entries(MACHINE_SCOPE_CARRIER)
  .filter(([, carrier]) => carrier === 'request-correlated')
  .map(([type]) => type) as MachineAdjacentFrameType[]

/**
 * Which port(s) own a frame, or `null` when the type is unknown. A null answer
 * means REFUSE — the gateway never guesses an owner, exactly as it never guesses
 * a plane.
 */
export const daemonPortsFor = (type: string): readonly DaemonPortId[] | null => {
  const table: Record<string, readonly DaemonPortId[]> = DAEMON_FRAME_PORTS
  return table[type] ?? null
}

/** The frame's ADR 7 plane·class, read from the inventory. Never re-derived. */
export const daemonPlaneClassFor = (type: string): PlaneClass | null => {
  const table: Record<string, PlaneClass> = DAEMON_PLANE_CLASS
  return table[type] ?? null
}
