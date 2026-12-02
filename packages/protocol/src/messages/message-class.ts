import { type PlaneClass, SYNC_CLASS_OF_PLANE_CLASS, type SyncClassOf } from '../planes/plane'
import type { ClientMessage } from './client'
import type { ControlMessage } from './control'
import type { DaemonMessage } from './daemon'
import type { ServerMessage } from './server'

/**
 * THE defining classification source for the wire — now in ADR 7's plane·class
 * vocabulary (`docs/adr/0007-plane-inventory.md` D1, D6; Amendment 1 D16).
 *
 * Every `*_PLANE_CLASS` table below is a `satisfies Record<Union['type'],
 * PlaneClass>` — TOTAL over its union, so adding a message type without
 * classifying it is a compile error. Each message type maps to EXACTLY ONE
 * plane·class; a semantic field may still appear on frames of two different
 * classes (ADR 7 D3/D4/D5's dual delivery), which is a property of fields, not
 * of message types.
 *
 * The three planes:
 *
 * - `control.entity` — entity truth a reconnecting replica must recover
 *   (session/issue/conversation snapshots + deltas, drafts). Funnel-only (oplog
 *   append before fan-out) so `sync.changesSince` never has a hole; routed
 *   per principal under the scoped feed (ADR 2 Amendment 1 D12, ADR 7
 *   Amendment 1 D15).
 * - `control.command` — directed request/reply with a correlated requestId,
 *   requiring a live path unless the command is offline-class (ADR 3 D4).
 *   COMMAND IS A CLASS ON THE CONTROL PORT, NOT A FOURTH PLANE (D1).
 * - `control.handshake` — pre-auth, once per connection (ADR 5); the frames
 *   live in `daemon-handshake.ts` and are classified in `planes/inventory.ts`,
 *   outside the four post-auth unions.
 * - `stream.live` — genuinely ephemeral / connection-scoped / hot frames.
 *   Loss on disconnect is fine: the durable truth either does not exist or
 *   arrives via a later entity snapshot/delta. Never healed, blank offline.
 * - `bulk.bulk` — the transcript/blob channel: large, paged, lazily synced on
 *   its own channel; never fanned out or oplog-replayed as entity rows.
 *
 * The legacy four-label `MessageSyncClass` vocabulary is DERIVED from these
 * tables through ADR 7 D1's bridge (`durable`→`control.entity`,
 * `command`→`control.command`, `live`→`stream.live`, `bulk`→`bulk.bulk`) for the
 * one migration window ADR 7's "Costs" section allows. Do not add a classifi-
 * cation to a legacy table: it is a projection, not a source.
 */
export const MESSAGE_SYNC_CLASSES = ['durable', 'live', 'command', 'bulk'] as const
export type MessageSyncClass = (typeof MESSAGE_SYNC_CLASSES)[number]

/** Server→client. Entity frames may ONLY be produced by the write funnel. */
export const SERVER_PLANE_CLASS = {
  // WIRE v1 (pre-cutover) oplog batch. Still classified because the frame still
  // EXISTS — but after POD-308 nothing in the server produces it except the
  // legacy v1 edge adapter, and it leaves with that adapter. Its covered range
  // (`fromExclusive`) is OPTIONAL, which is why it could not become the scoped
  // feed's frame: see `./feed.ts`.
  metadataDelta: 'control.entity',

  // WIRE v2 (POD-308) — the scoped feed on the wire. All of them are
  // control.entity and none may ever be stream: a lost rescope or a lost
  // watermark is a permanent invisible gap, which is the failure ADR 2 D2
  // documents and ADR 7 Amendment 1 D16.3 classifies against.
  feedDelta: 'control.entity',
  feedRescope: 'control.entity',
  feedResyncRequired: 'control.entity',
  // POD-2061's resume grant. Connection-scoped like `welcome`, and classified
  // with the feed family rather than with it: it is the frame that stands in the
  // BOOTSTRAP's place on a resumed connection, so it is ordered against the
  // deltas of the same connection and dropped under load only if a bootstrap
  // would be — which is never.
  feedResume: 'control.entity',

  // Connection-scoped handshake/keepalive frames (single client, not fan-out).
  welcome: 'stream.live',
  attached: 'stream.live',
  // POD-1081: attach/requestControl refusal (unauthorized vs unreachable). Live
  // and connection-scoped — not durable, not fan-out.
  terminalOutcome: 'stream.live',
  pong: 'stream.live',

  // Ephemeral per-session streams: the durable truth lands in the next
  // sync feed / transcript lake read; these only keep open views hot.
  outputFrame: 'stream.live',
  transcriptDelta: 'stream.live',
  controllerChanged: 'stream.live',
  geometry: 'stream.live',
  agentExit: 'stream.live',
  // ADR 7 D5: keystroke volume; durable recovery via the entity path.
  sessionDraftChanged: 'stream.live',
  headlessActivity: 'stream.live',
  /**
   * The in-progress half of a turn (POD-2293). `stream.live` by the same
   * argument as `transcriptDelta` and more strongly: this frame is a SNAPSHOT of
   * a preview, so a dropped one is corrected by the next and the last one is
   * superseded by durable items on the transcript plane. Nothing is lost when
   * every frame is lost — the reply still lands, it simply lands whole.
   */
  turnPreview: 'stream.live',

  // Advisory broadcasts re-served in full on attach — not (yet) oplog entities.
  // (`machinesChanged` was promoted to the `machine`/`machineAccess` records and
  // `worktreesChanged` to `checkout`, POD-6644.)
  hostMetricsChanged: 'stream.live',
  attentionEvent: 'stream.live',
  // Browser-open family (ADR 7 D8).
  sessionOpenUrl: 'stream.live',
  sessionOpenUrlResult: 'stream.live',
  // ADR 7 Amendment 1 D16.2. A room dies with the connection; snapshots,
  // deltas and the deliberately non-distinguishing close frame are all live.
  presenceRoomState: 'stream.live',
  presenceRoomDelta: 'stream.live',
  presenceRoomClosed: 'stream.live',
  // TOPICS (ADR 7 Amendment 2 D23): stream · live in both directions, like rooms.
  // A topic subscription dies with the connection and is re-asked on reconnect.
  topicSnapshot: 'stream.live',
  topicUpdate: 'stream.live',
  topicEvent: 'stream.live',
  topicClosed: 'stream.live',
  // Operator log-level control (POD-1920). LIVE, and the classification is the
  // feature's safety property rather than a formality: a raise is scoped to the
  // connection it lands on and must NEVER be queued or replayed. Delivered to a
  // client that reconnected an hour later, it is precisely the "stuck at debug
  // with nobody watching" state the TTL exists to prevent.
  setLogLevel: 'stream.live',
  // One-shot, connection-scoped endpoint handoff. Durable URL state lives at the peer.
  serverRelocation: 'stream.live',
} as const satisfies Record<ServerMessage['type'], 'control.entity' | 'stream.live'>

/**
 * Browser→server. Command frames need a live server (and, for attach/input/
 * resize, a live daemon); the draft writes are the durable-synced entity writes
 * on this union (ADR 7 D5); the rest are connection-scoped or bulk-channel.
 */
export const CLIENT_PLANE_CLASS = {
  hello: 'control.command',
  attach: 'control.command',
  detach: 'control.command',
  input: 'control.command',
  resize: 'control.command',
  requestControl: 'control.command',
  // POD-3239: the one message a viewer sends about size. Same class as the two
  // frames it replaces — it asks the server to mutate control/geometry, and a
  // lost one must be retried by the viewer's next ask, not silently tolerated.
  viewportRequest: 'control.command',
  redrawRequest: 'control.command',
  // POD-4435: the client's tab-close report. A command: it asks the server to
  // run the shell lifetime policy for the session, and a lost one is simply a
  // missed release (the reaper's unheld grace still applies) — never retried.
  tabRelease: 'control.command',
  ping: 'stream.live',
  // Today's anonymous page-visibility bit. ADR 7 Amendment 1 D9.5: it maps
  // FORWARD as a reserved field on the identity-carrying presence record and is
  // retained as a compatibility alias through the POD-308 window, then deleted.
  // It must not survive as a parallel frame beside room presence.
  presence: 'stream.live',
  viewState: 'stream.live',
  transcriptSubscribe: 'bulk.bulk',
  transcriptUnsubscribe: 'bulk.bulk',
  setSessionDraft: 'control.entity',
  // Draft Sync v2 (POD-859): the versioned sibling of setSessionDraft — same
  // durable+synced draft entity, just with optimistic-concurrency baseRev.
  draftEdit: 'control.entity',
  sessionOpenUrlCallback: 'control.command',
  sessionOpenUrlDismiss: 'control.command',
  // ADR 7 Amendment 1 D16.1. Rooms are subscriptions inside stream, not a
  // fourth plane and not command RPCs even when a subscribe carries a token.
  presenceSubscribe: 'stream.live',
  presenceUnsubscribe: 'stream.live',
  presenceUpdate: 'stream.live',
  topicSubscribe: 'stream.live',
  topicUnsubscribe: 'stream.live',
} as const satisfies Record<ClientMessage['type'], PlaneClass>

/**
 * Server→daemon. Almost everything is a command RPC (spawn/kill/attach, resize,
 * file ops, harness exec); the transcript reads are the bulk channel. The
 * structured file RPCs stay command class: they are correlated request/reply, not
 * a standing paged channel (ADR 7 D6.3).
 */
export const CONTROL_PLANE_CLASS = {
  credentialExportRequest: 'control.command',
  credentialInstallRequest: 'control.command',
  oauthLoopbackRequest: 'control.command',
  oauthLoopbackCancel: 'control.command',
  credentialRemoveRequest: 'control.command',
  homeEnsureRequest: 'control.command',
  harnessHomeInfoRequest: 'control.command',
  harnessHomeRemoveRequest: 'control.command',
  harnessInstallRequest: 'control.command',
  harnessCheckRequest: 'control.command',
  harnessBackRequest: 'control.command',
  harnessPauseRequest: 'control.command',
  harnessResumeRequest: 'control.command',
  harnessTakeSettingsRequest: 'control.command',
  harnessRemoveChangesRequest: 'control.command',
  harnessChangesRequest: 'control.command',
  harnessRemoveRequest: 'control.command',
  harnessCancelInstallRequest: 'control.command',
  homeRemoveRequest: 'control.command',
  conversationPrepareRequest: 'control.command',
  machineUninstallRequest: 'control.command',
  repoOpRequest: 'control.command',
  // Handoff family (ADR 7 D7): bulk MECHANICS on the chunk frames, command
  // CLASS throughout — one correlated export/import state machine.
  handoffExportRequest: 'control.command',
  handoffChunkReadRequest: 'control.command',
  handoffImportChunk: 'control.command',
  handoffImportRequest: 'control.command',
  handoffBindingFinalizeRequest: 'control.command',
  workspaceExportRequest: 'control.command',
  workspaceImportRequest: 'control.command',
  workspaceCleanRequest: 'control.command',
  // AGENT RELAY ONLY (ADR 7 D2 / port-rule.ts).
  agentRelayResult: 'control.command',
  harnessExecRequest: 'control.command',
  headlessTurnRequest: 'control.command',
  headlessInterrupt: 'control.command',
  headlessTurnAck: 'control.command',
  headlessBind: 'control.command',
  usageRequest: 'control.command',
  agentQuotaRequest: 'control.command',
  quotaHistoryRequest: 'control.command',
  modelProbeRequest: 'control.command',
  imageUploadRequest: 'control.command',
  spawn: 'control.command',
  // A live session's access after a reconnect (credential management §8).
  sessionAccessRefresh: 'control.command',
  reattach: 'control.command',
  kill: 'control.command',
  // Deliberate writer-lease takeover (POD-4434): one frame that changes what
  // the daemon does, and it carries no records.
  stealWriter: 'control.command',
  sessionBindingRetire: 'control.command',
  sessionResumeRefAck: 'control.command',
  sessionResumeRefConflict: 'control.command',
  transcriptMirrorRead: 'bulk.bulk',
  transcriptPathsRequest: 'control.command',
  transcriptContextRequest: 'control.command',
  sessionPriority: 'control.command',
  // POD-4524: the server's attach-TUI warm-park verdict. A command: it asks the
  // daemon to close one session's client terminal, and a lost one is simply a
  // missed evaluation for that unwatched window (the server sends once per
  // window and re-arms only when the session is watched again; the pressure
  // sweep and session teardown still reclaim) — never retried.
  closeClientTerminal: 'control.command',
  reclaimAttachments: 'control.command',
  scanRequest: 'control.command',
  scanReposRequest: 'control.command',
  browseDirsRequest: 'control.command',
  dirOpRequest: 'control.command',
  githubCliRequest: 'control.command',
  input: 'control.command',
  resize: 'control.command',
  redraw: 'control.command',
  memoryBreakdownRequest: 'control.command',
  reclaimDiskEstimateRequest: 'control.command',
  inventoryRequest: 'control.command',
  devArtifactProbeRequest: 'control.command',
  updateGrant: 'control.command',
  transcriptRead: 'bulk.bulk',
  fileReadRequest: 'control.command',
  fileAssetRequest: 'control.command',
  fileWriteRequest: 'control.command',
  dirListRequest: 'control.command',
  approvalExecRequest: 'control.command',
  sessionOpenUrlCallback: 'control.command',
  sessionOpenUrlDismiss: 'control.command',
  serverTransferPrepareRequest: 'control.command',
  serverTransferChunkRequest: 'control.command',
  serverTransferValidateRequest: 'control.command',
  serverTransferPromoteRequest: 'control.command',
  serverTransferAbortRequest: 'control.command',
  serverTransferInspectRequest: 'control.command',
  serverEndpointProbeRequest: 'control.command',
  serverEndpointCommitRequest: 'control.command',
  serverEndpointResumeRequest: 'control.command',
  serverTransferAcknowledgeRequest: 'control.command',
  shippingJobRequest: 'control.command',
  shippingEvidenceRequest: 'control.command',
  shippingRepairApplyRequest: 'control.command',
  // AGENT RUNTIME CONTRACT (POD-1761 W3). Correlated request/reply over a live
  // path, exactly like `spawn` and every other session verb — see the argument
  // in `./runtime.ts`'s header.
  runtimeStageAttachmentRequest: 'control.command',
  runtimeSendRequest: 'control.command',
  runtimeDurableSendRequest: 'control.command',
  runtimeInterruptRequest: 'control.command',
  runtimeAnswerRequest: 'control.command',
  runtimeLifecycleRequest: 'control.command',
  /** Sticky model/effort on a running session (POD-3081). A correlated
   *  request/reply like every other session verb: a lost one is a failed RPC the
   *  caller already handles, and it is safe to repeat — configuring a session to
   *  the model it is already on is a no-op. */
  runtimeConfigureRequest: 'control.command',
  // Receipt for a durable-synced daemon report. It is safe to repeat and only
  // retires the daemon outbox record whose reportId it names.
  runtimeQueueDrainAbandonedAck: 'control.command',
  runtimeEventAck: 'control.command',
  /** The observation bootstrap request (POD-2023) — a correlated round-trip
   *  like every other session verb, so the same class for the same reason: a
   *  lost one is a failed RPC the caller already handles. */
  runtimeSnapshotRequest: 'control.command',
  runtimeContextReadRequest: 'control.command',
  runtimeContextReadCancel: 'control.command',
  runtimeCompactRequest: 'control.command',
  runtimeHistoryRequest: 'control.command',
  /**
   * The desired watch level (POD-2293). `control.command` like every other
   * session verb, though it correlates no reply: it is a command about a
   * session's live observation, and a lost one is corrected by the next because
   * the frame carries a desired STATE rather than an increment. What it must not
   * be is `stream.live` — the daemon acts on it, and a plane whose contract is
   * "drop freely" is the wrong promise for a frame that changes what a driver
   * does.
   */
  runtimeWatch: 'control.command',
  // FLEET DAEMON LOG CAPTURE (POD-3156). A command, not a stream: it is one
  // frame that changes what the daemon does, and it carries no records.
  setDaemonLogLevel: 'control.command',
  // SERVER-SIDE LLM OVER A CATALOG CODEX LOGIN (POD-4750). A correlated
  // request/reply like every other daemon verb: a lost one is a failed RPC
  // the caller already handles.
  codexCompleteRequest: 'control.command',
  // Topic demand (ADR 7 Amendment 2 D21): a desired state the daemon ACTS on,
  // so control · command for the same reason as runtimeWatch above.
  topicWatch: 'control.command',
  // SETTINGS HELD BY THE DAEMON (POD-7689). Each carries what should be true (a whole value, a
  // removal, the server's receipt) and the daemon acts on it, so control · command like
  // topicWatch. A lost one is repaired by the held list after the next connect.
  machineSettingSet: 'control.command',
  machineSettingDrop: 'control.command',
  machineSettingsConfirm: 'control.command',
  // MACHINE COMMANDS (POD-7688). The command, its cancel and the epoch change are acted on by
  // the daemon, so control · command like runtimeWatch; none of them needs a live path to be
  // kept, because each is read again from the server's database and sent after every connect.
  // The report confirmation retires one stored report, like runtimeEventAck.
  machineCommand: 'control.command',
  machineCommandCancel: 'control.command',
  machineCommandsResume: 'control.command',
  daemonReportConfirmed: 'control.command',
  // THE SESSIONS A DAEMON HOLDS (POD-7684). A request the daemon answers once; never queued,
  // because the next connect asks again: control · command, like machineSettingSet.
  machineSessionsHeldRequest: 'control.command',
} as const satisfies Record<ControlMessage['type'], PlaneClass>

/**
 * Daemon→server. PTY/agent-runtime streams are stream·live (mirroring the
 * ServerMessage classification for the same shared types — agentExit,
 * transcriptDelta); RPC replies are control·command; transcript paging/mirroring
 * is bulk; conversationsChanged is control·entity (the daemon's discovery push
 * feeds the same durable conversation registry).
 */
export const DAEMON_PLANE_CLASS = {
  credentialExportResult: 'control.command',
  credentialInstallResult: 'control.command',
  oauthLoopbackResult: 'control.command',
  oauthLoopbackCallback: 'control.command',
  credentialRemoveResult: 'control.command',
  homeEnsureResult: 'control.command',
  harnessHomeInfoResult: 'control.command',
  harnessHomeRemoveResult: 'control.command',
  harnessInstallResult: 'control.command',
  harnessCheckResult: 'control.command',
  harnessBackResult: 'control.command',
  harnessPauseResult: 'control.command',
  harnessResumeResult: 'control.command',
  harnessTakeSettingsResult: 'control.command',
  harnessRemoveChangesResult: 'control.command',
  harnessChangesResult: 'control.command',
  harnessRemoveResult: 'control.command',
  harnessCancelInstallResult: 'control.command',
  homeRemoveResult: 'control.command',
  conversationPrepareResult: 'control.command',
  machineUninstallResult: 'control.command',
  repoOpResult: 'control.command',
  handoffExportResult: 'control.command',
  handoffChunkReadResult: 'control.command',
  handoffImportChunkResult: 'control.command',
  handoffImportResult: 'control.command',
  handoffBindingFinalizeResult: 'control.command',
  workspaceExportResult: 'control.command',
  workspaceImportResult: 'control.command',
  workspaceCleanResult: 'control.command',
  // AGENT RELAY ONLY (ADR 7 D2 / port-rule.ts).
  agentRelayRequest: 'control.command',
  harnessExecResult: 'control.command',
  headlessTurnEvent: 'control.command',
  headlessTurnResult: 'control.command',
  headlessBindResult: 'control.command',
  usageResult: 'control.command',
  agentQuotaResult: 'control.command',
  quotaHistoryResult: 'control.command',
  modelProbeResult: 'control.command',
  imageUploadResult: 'control.command',
  // Pairs with sessionResumeRefAck — host channel (ADR 7 D2).
  sessionResumeRef: 'control.command',
  sessionCwd: 'control.command',
  sessionGitActivity: 'control.command',
  devArtifactProbeResult: 'control.command',
  updateStatus: 'control.command',
  inventoryReport: 'control.command',
  // Host-local configuration warning, durably routed to the machine owner/admins.
  machineDiagnostic: 'control.command',
  machineHarnessVersion: 'control.command',
  // The driver decision, ahead of the launch it describes (POD-2290). Same
  // class as the `bind` that supersedes it: a lost one costs a client the early
  // answer and nothing else, because `bind` carries the same fact behind it.
  driverSelected: 'stream.live',
  bind: 'stream.live',
  // POD-3239: the daemon's report of the grid it applied. Same class as `bind`,
  // the other geometry report, and for the same reason: it is an observation of
  // what the pty now IS, ordered with the output stream it precedes.
  geometryApplied: 'stream.live',
  agentFrame: 'stream.live',
  agentFrameBatch: 'stream.live',
  agentExit: 'stream.live',
  spawnError: 'control.command',
  reattachFailed: 'control.command',
  sessionKillResult: 'control.command',
  title: 'stream.live',
  agentObserverLiveConfirmation: 'stream.live',
  agentColor: 'stream.live',
  // Harness-reported context-window usage (POD-1262): a runtime observation on the
  // same stream as agentState/agentModel, not a durable fact about the session.
  agentContext: 'stream.live',
  agentModel: 'stream.live',
  agentMode: 'stream.live',
  scanResult: 'control.command',
  conversationsChanged: 'control.entity',
  scanReposResult: 'control.command',
  browseDirsResult: 'control.command',
  dirOpResult: 'control.command',
  githubCliResult: 'control.command',
  transcriptMirrorResult: 'bulk.bulk',
  transcriptPathsResult: 'control.command',
  hostMetrics: 'stream.live',
  memoryBreakdownResult: 'control.command',
  reclaimDiskEstimateResult: 'control.command',
  transcriptDelta: 'stream.live',
  transcriptReadResult: 'bulk.bulk',
  fileReadResult: 'control.command',
  fileAssetResult: 'control.command',
  fileWriteResult: 'control.command',
  dirListResult: 'control.command',
  approvalExecResult: 'control.command',
  sessionOpenUrl: 'stream.live',
  sessionOpenUrlResult: 'stream.live',
  serverTransferResult: 'control.command',
  serverEndpointResult: 'control.command',
  shippingJobResult: 'control.command',
  shippingEvidenceResult: 'control.command',
  shippingRepairApplyResult: 'control.command',
  // Agent Runtime receipts are correlated replies. Coarse events are retained
  // until their durable server commit; fine token deltas have a separate live frame.
  runtimeStageAttachmentResult: 'control.command',
  runtimeSendResult: 'control.command',
  // A dropped report would leave durable sender state claiming only `queued`,
  // so this correction is entity truth rather than a lossy live-stream hint.
  runtimeQueueDrainAbandoned: 'control.entity',
  runtimeLifecycleResult: 'control.command',
  runtimeConfigureResult: 'control.command',
  runtimeAnswerResult: 'control.command',
  /**
   * DURABLE-SYNCED, and W1's argument for it is now backed by a durable row
   * (POD-2023). "A blocking ask nobody recovers is exactly the stuck session §4
   * exists to abolish" — the aggregate W2 landed is where the row lives, and
   * this frame is how a protocol driver's ask reaches it. A dropped one would
   * leave a session blocked with nothing on any surface saying so, which is the
   * failure mode `stream.live` tolerates and this one must not.
   */
  runtimeInteractionAsked: 'control.entity',
  /** The correlated reply to a snapshot request — the same class as every other
   *  session verb's reply, for the same reason: a lost one is a failed RPC the
   *  caller already has to handle. */
  runtimeSnapshotResult: 'control.command',
  runtimeContextReadResult: 'control.command',
  runtimeHistoryResult: 'control.command',
  runtimeEvent: 'control.entity',
  runtimeFineEvent: 'stream.live',
  // FLEET DAEMON LOG CAPTURE (POD-3156). `control.command` rather than
  // `stream.live` deliberately: these records are RELIABLE-OR-COUNTED, never
  // lossy-under-pressure. The daemon's own bounded queue decides what is
  // dropped and says how many on the next batch, so a transport that silently
  // shed frames would put a second, invisible drop point behind the counted one.
  daemonLogBatch: 'control.command',
  // SERVER-SIDE LLM OVER A CATALOG CODEX LOGIN (POD-4750). The correlated
  // reply to a codexCompleteRequest — the same class for the same reason as
  // every other verb's reply.
  codexCompleteResult: 'control.command',
  // A daemon-produced topic value (ADR 7 Amendment 2 D21): live like hostMetrics,
  // which it replaces on a topics.v1 link; a lost one is superseded by the next.
  topicPublish: 'stream.live',
  // WHAT A HARNESS SAID IT AUTHENTICATED WITH (credential management §9, epic
  // Task 10). An entity fact, not a hint: a dropped one would leave a session
  // on the wrong login looking as if nothing were wrong.
  sessionAuth: 'control.entity',
  // SETTINGS HELD BY THE DAEMON (POD-7689). The acted-on revisions are durable facts the
  // server stores, as sessionAuth is; a lost list is sent again after the next connect.
  machineSettingsHeld: 'control.entity',
  // MACHINE COMMANDS (POD-7688). The mark is restated after every connect and every stored
  // command, so a lost one costs nothing: control · command. The started and result reports
  // wait in the daemon's database until the server confirms them, and a lost one would leave a
  // command's state wrong on the server: control · entity, like runtimeEvent.
  machineCommandsReceived: 'control.command',
  machineCommandStarted: 'control.entity',
  machineCommandResult: 'control.entity',
  // THE AGENT STATE THE DAEMON OWNS (POD-7682). A whole value that waits in the daemon's
  // database until the server confirms it, so a lost one is sent again: control · entity, like
  // runtimeEvent. It replaces the live agentState frame and the state change events.
  sessionAgentState: 'control.entity',
  // The observer's accepted checkpoint (POD-7682): a durable value like sessionAgentState.
  // It replaces the agentObservation stream and its agentObservationAck.
  sessionObservationCheckpoint: 'control.entity',
  // The agent replaced its provider session (POD-7682): a durable event that waits in the
  // daemon's database until confirmed. It replaces agentObservationRebind and its ack.
  sessionProviderRebound: 'control.entity',
  // THE SESSIONS A DAEMON HOLDS (POD-7684). The answer to one request; a lost one is asked again
  // after the next connect, so control · command, like the census it replaces. The end of a held
  // session waits in the daemon's database until the server confirms it, and a lost one would
  // leave a row reading running over a dead process: control · entity, like runtimeEvent.
  machineSessionsHeld: 'control.command',
  sessionEnded: 'control.entity',
} as const satisfies Record<DaemonMessage['type'], PlaneClass>

// ---- Derived legacy vocabulary (ADR 7 D1 bridge; one migration window) ------

type SyncClassTable<T extends Record<string, PlaneClass>> = {
  [K in keyof T]: SyncClassOf<T[K]>
}

const toSyncClasses = <T extends Record<string, PlaneClass>>(table: T): SyncClassTable<T> =>
  Object.fromEntries(
    Object.entries(table).map(([type, planeClass]) => [
      type,
      SYNC_CLASS_OF_PLANE_CLASS[planeClass],
    ]),
  ) as SyncClassTable<T>

/** @deprecated Derived from {@link SERVER_PLANE_CLASS}; classify there. */
export const SERVER_MESSAGE_CLASS = toSyncClasses(SERVER_PLANE_CLASS) satisfies Record<
  ServerMessage['type'],
  'durable' | 'live'
>

/** @deprecated Derived from {@link CLIENT_PLANE_CLASS}; classify there. */
export const CLIENT_MESSAGE_CLASS = toSyncClasses(CLIENT_PLANE_CLASS) satisfies Record<
  ClientMessage['type'],
  MessageSyncClass
>

/** @deprecated Derived from {@link CONTROL_PLANE_CLASS}; classify there. */
export const CONTROL_MESSAGE_CLASS = toSyncClasses(CONTROL_PLANE_CLASS) satisfies Record<
  ControlMessage['type'],
  MessageSyncClass
>

/** @deprecated Derived from {@link DAEMON_PLANE_CLASS}; classify there. */
export const DAEMON_MESSAGE_CLASS = toSyncClasses(DAEMON_PLANE_CLASS) satisfies Record<
  DaemonMessage['type'],
  MessageSyncClass
>

/**
 * The message types a raw (non-funnel) send may carry: exactly the stream-plane
 * ones. Under ADR 7 Amendment 1 D15 the recipient set is a NAMED ROUTING SET,
 * so "raw" here means "not funnelled", never "to every connected client".
 */
export type LiveMessageType = {
  [K in keyof typeof SERVER_PLANE_CLASS]: (typeof SERVER_PLANE_CLASS)[K] extends 'stream.live'
    ? K
    : never
}[keyof typeof SERVER_PLANE_CLASS]

/** A ServerMessage on the stream plane — the ONLY shape the raw client fan-out
 *  helpers accept. Control-plane messages fail this type. */
export type LiveServerMessage = Extract<ServerMessage, { type: LiveMessageType }>
