/**
 * WHAT HAPPENS TO A FRAME FOR A MACHINE WITH NO LINK HERE (POD-8023).
 *
 * One entry per control frame type, so a new frame type without one fails
 * typecheck. `MachinesService.deliverControl` reads it once it has found no
 * daemon link in this process:
 *
 * - `refuse`: nothing is sent and nothing is kept; the send throws
 *   `RefusedSendError`. Every frame with a request id, the approved action, and
 *   everything that was refused already. A request that ran when the machine came
 *   back, long after its caller was told it failed, is the bug this table ends.
 * - `drop`: nothing is sent, silently. An answer to something the machine sent,
 *   which the machine sends again after a connect, or a watch or ask the server
 *   restates on a connect. Each entry names what repeats it.
 * - `queue`: kept in `pendingByMachine` and sent when a daemon attaches. Only the
 *   frames listed under it, each with the work that deletes it.
 */

import type { ControlMessage } from '@podium/protocol/daemon'

export type OfflineFrameRule = 'refuse' | 'drop' | 'queue'

export const OFFLINE_FRAME_RULES: Readonly<Record<ControlMessage['type'], OfflineFrameRule>> = {
  // ---- queue: the whole remaining use of the offline queue ----
  // Session lifecycle frames. Deleted by the session lifecycle machine commands
  // (POD-7758 and its siblings).
  spawn: 'queue',
  reattach: 'queue',
  kill: 'queue',
  sessionBindingRetire: 'queue',
  // A secret-carrying refresh is refused all the same (`carriesAccessSecret`).
  sessionAccessRefresh: 'queue',
  // Small settings. Deleted by inventory group I (POD-7996).
  sessionPriority: 'queue',
  // Ends a headless turn's journal on the machine. Nothing sends it again after a
  // connect, and the daemon checks the turn's identity, so a late copy is safe.
  // Deleted with the legacy headless frames (POD-4279).
  headlessTurnAck: 'queue',
  // The update path, the one path kept as it is: a supervisor or the in-process
  // participant takes it first, and a granted machine is not granted again.
  updateGrant: 'queue',

  // ---- drop: repeated after a connect ----
  // The daemon's runtime-event outbox replays every unacknowledged event on a new link.
  runtimeEventAck: 'drop',
  // The daemon's queue-drain outbox replays every unacknowledged report on a new link.
  runtimeQueueDrainAbandonedAck: 'drop',
  // The daemon replays its pending identity receipts after every connect.
  sessionResumeRefAck: 'drop',
  sessionResumeRefConflict: 'drop',
  // The daemon offers its open sign-in links again after every connect.
  sessionOpenUrlDismiss: 'drop',
  // The daemon closes a sign-in listener at its own deadline; a restarted daemon has none.
  oauthLoopbackCancel: 'drop',
  // The daemon ends the agent's waiting call at its own timeout; an answer queued for
  // a restarted daemon could meet a new call under a reused id.
  agentRelayResult: 'drop',
  // Restated by the session's next bind (`resetWatchLevel`).
  runtimeWatch: 'drop',
  // Every held topic key is demanded again when the machine attaches; the daemon
  // drops its watches when a link goes.
  topicWatch: 'drop',
  // The daemon reports its inventory on every connect.
  inventoryRequest: 'drop',
  // The next bind resets the forwarded size and sends the viewer's size again.
  resize: 'drop',
  // A lost picture ask is reopened by the link's detach and the next bind.
  redraw: 'drop',
  // Typed terminal bytes are never typed later.
  input: 'drop',
  // Sent only over a live link that took settings; the settings handshake on every
  // connect sends what the daemon lacks.
  machineSettingSet: 'drop',
  machineSettingDrop: 'drop',
  machineSettingsConfirm: 'drop',

  // The daemon's runner aborts every query when its link ends; there is nothing to cancel.
  machineQueryCancel: 'drop',

  // ---- refuse ----
  approvalExecRequest: 'refuse',
  // A machine query to a machine with no link is refused at once (POD-8022); its caller asks again.
  machineQuery: 'refuse',
  // The caller tells the person the sign-in step failed, and they can try again.
  sessionOpenUrlCallback: 'refuse',
  // The daemon asks again after its reconnect.
  sessionStartMaterial: 'refuse',
  // No server code sends these.
  stealWriter: 'refuse',
  headlessTurnRequest: 'refuse',
  headlessInterrupt: 'refuse',
  headlessBind: 'refuse',
  // Machine commands live in the database; the daemon's next mark sends what is missing.
  machineCommand: 'refuse',
  machineCommandCancel: 'refuse',
  machineCommandsResume: 'refuse',
  // Machine report answers belong to a live link's handshake or batch.
  machineReportsResume: 'refuse',
  machineReportsSaved: 'refuse',
  machineSessionsHeldRequest: 'refuse',
  // Requests: each carries a request id its caller waits on.
  credentialExportRequest: 'refuse',
  credentialInstallRequest: 'refuse',
  oauthLoopbackRequest: 'refuse',
  githubCliRequest: 'refuse',
  repoOpRequest: 'refuse',
  harnessExecRequest: 'refuse',
  handoffExportRequest: 'refuse',
  handoffChunkReadRequest: 'refuse',
  handoffImportChunk: 'refuse',
  handoffImportRequest: 'refuse',
  handoffBindingFinalizeRequest: 'refuse',
  workspaceExportRequest: 'refuse',
  workspaceImportRequest: 'refuse',
  workspaceCleanRequest: 'refuse',
  usageRequest: 'refuse',
  agentQuotaRequest: 'refuse',
  quotaHistoryRequest: 'refuse',
  modelProbeRequest: 'refuse',
  devArtifactProbeRequest: 'refuse',
  imageUploadRequest: 'refuse',
  transcriptMirrorRead: 'refuse',
  scanRequest: 'refuse',
  scanReposRequest: 'refuse',
  browseDirsRequest: 'refuse',
  dirOpRequest: 'refuse',
  memoryBreakdownRequest: 'refuse',
  reclaimDiskEstimateRequest: 'refuse',
  transcriptRead: 'refuse',
  fileReadRequest: 'refuse',
  fileAssetRequest: 'refuse',
  fileWriteRequest: 'refuse',
  dirListRequest: 'refuse',
  serverTransferPrepareRequest: 'refuse',
  serverTransferChunkRequest: 'refuse',
  serverTransferValidateRequest: 'refuse',
  serverTransferPromoteRequest: 'refuse',
  serverTransferAbortRequest: 'refuse',
  serverTransferAcknowledgeRequest: 'refuse',
  serverTransferInspectRequest: 'refuse',
  serverEndpointProbeRequest: 'refuse',
  serverEndpointCommitRequest: 'refuse',
  serverEndpointResumeRequest: 'refuse',
  shippingJobRequest: 'refuse',
  shippingEvidenceRequest: 'refuse',
  shippingRepairApplyRequest: 'refuse',
  runtimeStageAttachmentRequest: 'refuse',
  runtimeSendRequest: 'refuse',
  // The durable inbox keeps the row and forwards it again on the next bind.
  runtimeDurableSendRequest: 'refuse',
  runtimeInterruptRequest: 'refuse',
  runtimeAnswerRequest: 'refuse',
  runtimeLifecycleRequest: 'refuse',
  runtimeSnapshotRequest: 'refuse',
  runtimeHistoryRequest: 'refuse',
  runtimeConfigureRequest: 'refuse',
  runtimeCompactRequest: 'refuse',
  runtimeContextReadRequest: 'refuse',
  runtimeContextReadCancel: 'refuse',
  codexCompleteRequest: 'refuse',
  homeEnsureRequest: 'refuse',
  homeRemoveRequest: 'refuse',
  credentialRemoveRequest: 'refuse',
  conversationPrepareRequest: 'refuse',
  transcriptPathsRequest: 'refuse',
  transcriptContextRequest: 'refuse',
  harnessInstallRequest: 'refuse',
  harnessCheckRequest: 'refuse',
  harnessBackRequest: 'refuse',
  harnessPauseRequest: 'refuse',
  harnessResumeRequest: 'refuse',
  harnessTakeSettingsRequest: 'refuse',
  harnessRemoveChangesRequest: 'refuse',
  harnessChangesRequest: 'refuse',
  harnessRemoveRequest: 'refuse',
  harnessHomeInfoRequest: 'refuse',
  harnessHomeRemoveRequest: 'refuse',
  harnessCancelInstallRequest: 'refuse',
  machineUninstallRequest: 'refuse',
  gitStateProbeRequest: 'refuse',
  desktopRequest: 'refuse',
  desktopHomeRequest: 'refuse',
}
