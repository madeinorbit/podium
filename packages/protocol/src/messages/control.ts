import { z } from 'zod'
import { TopicWatchMessage } from '../planes/topics'
import { ApprovalExecRequestMessage } from './approvals'
import { SessionOpenUrlCallbackMessage, SessionOpenUrlDismissMessage } from './browser-open'
import { CodexCompleteRequestMessage } from './codex'
import { ConversationPrepareRequestMessage } from './conversation'
import { CredentialExportRequestMessage, CredentialInstallRequestMessage } from './credentials'
import { DesktopHomeRequestMessage, DesktopRequestMessage } from './desktop'
import {
  DirOpRequestMessage,
  RepoOpRequestMessage,
  ScanReposRequestMessage,
  ScanRequestMessage,
} from './discovery'
import {
  DirListRequestMessage,
  FileAssetRequestMessage,
  FileReadRequestMessage,
  FileWriteRequestMessage,
  ImageUploadRequestMessage,
} from './files'
import { GitStateProbeRequestMessage } from './git-watch'
import { GitHubCliRequestMessage } from './github'
import {
  HandoffBindingFinalizeRequestMessage,
  HandoffChunkReadRequestMessage,
  HandoffExportRequestMessage,
  HandoffImportChunkMessage,
  HandoffImportRequestMessage,
} from './handoff'
import { HarnessExecRequestMessage } from './harness'
import {
  HeadlessBindMessage,
  HeadlessInterruptMessage,
  HeadlessTurnAckMessage,
  HeadlessTurnRequestMessage,
} from './headless'
import {
  CredentialRemoveRequestMessage,
  HomeEnsureRequestMessage,
  HomeRemoveRequestMessage,
} from './homes'
import {
  AgentQuotaRequestMessage,
  MemoryBreakdownRequestMessage,
  QuotaHistoryRequestMessage,
  ReclaimDiskEstimateRequestMessage,
  UsageRequestMessage,
} from './host'
import {
  HarnessBackRequestMessage,
  HarnessCancelInstallRequestMessage,
  HarnessChangesRequestMessage,
  HarnessCheckRequestMessage,
  HarnessHomeInfoRequestMessage,
  HarnessHomeRemoveRequestMessage,
  HarnessInstallRequestMessage,
  HarnessPauseRequestMessage,
  HarnessRemoveChangesRequestMessage,
  HarnessRemoveRequestMessage,
  HarnessResumeRequestMessage,
  HarnessTakeSettingsRequestMessage,
} from './installs'
import { InventoryRequestMessage, ModelProbeRequestMessage } from './inventory'
import { AgentRelayResultMessage } from './issues'
import {
  MachineCommandCancelMessage,
  MachineCommandMessage,
  MachineCommandsResumeMessage,
} from './machine-commands'
import { MachineQueryCancelMessage, MachineQueryMessage } from './machine-queries'
import { MachineReportsResumeMessage, MachineReportsSavedMessage } from './machine-reports'
import { MachineSessionsHeldRequestMessage } from './machine-sessions-held'
import {
  MachineSettingDropMessage,
  MachineSettingSetMessage,
  MachineSettingsConfirmMessage,
} from './machine-settings'
import { OauthLoopbackCancelMessage, OauthLoopbackRequestMessage } from './oauth-loopback'
import {
  RuntimeAnswerRequestMessage,
  RuntimeCompactRequestMessage,
  RuntimeConfigureRequestMessage,
  RuntimeContextReadCancelMessage,
  RuntimeContextReadRequestMessage,
  RuntimeDurableSendRequestMessage,
  RuntimeEventAckMessage,
  RuntimeHistoryRequestMessage,
  RuntimeInterruptRequestMessage,
  RuntimeLifecycleRequestMessage,
  RuntimeQueueDrainAbandonedAckMessage,
  RuntimeSendRequestMessage,
  RuntimeSnapshotRequestMessage,
  RuntimeStageAttachmentRequestMessage,
  RuntimeWatchMessage,
} from './runtime'
import {
  ServerEndpointCommitRequestMessage,
  ServerEndpointProbeRequestMessage,
  ServerEndpointResumeRequestMessage,
  ServerTransferAbortRequestMessage,
  ServerTransferAcknowledgeRequestMessage,
  ServerTransferChunkRequestMessage,
  ServerTransferInspectRequestMessage,
  ServerTransferPrepareRequestMessage,
  ServerTransferPromoteRequestMessage,
  ServerTransferValidateRequestMessage,
} from './server-transfer'
import { SessionAccessRefreshMessage } from './session-access'
import { SessionStartMaterialMessage } from './session-run'
import {
  ShippingEvidenceRequestMessage,
  ShippingJobRequestMessage,
  ShippingRepairApplyRequestMessage,
} from './shipping'
import {
  InputMessage,
  KillMessage,
  ReattachMessage,
  RedrawMessage,
  ResizeMessage,
  SessionBindingRetireMessage,
  SessionPriorityMessage,
  SessionResumeRefAckMessage,
  SessionResumeRefConflictMessage,
  SpawnMessage,
  StealWriterMessage,
} from './terminal'
import {
  TranscriptContextRequestMessage,
  TranscriptMirrorReadMessage,
  TranscriptPathsRequestMessage,
  TranscriptReadRequestMessage,
} from './transcript'
import { MachineUninstallRequestMessage } from './uninstall'
import { DevArtifactProbeRequestMessage, UpdateGrantMessage } from './update'
import {
  WorkspaceCleanRequestMessage,
  WorkspaceExportRequestMessage,
  WorkspaceImportRequestMessage,
} from './workspace'

// ---- Server -> daemon control frames ----
export const ControlMessage = z.discriminatedUnion('type', [
  ApprovalExecRequestMessage,
  CredentialExportRequestMessage,
  CredentialInstallRequestMessage,
  OauthLoopbackRequestMessage,
  OauthLoopbackCancelMessage,
  GitHubCliRequestMessage,
  RepoOpRequestMessage,
  AgentRelayResultMessage,
  HarnessExecRequestMessage,
  HandoffExportRequestMessage,
  HandoffChunkReadRequestMessage,
  HandoffImportChunkMessage,
  HandoffImportRequestMessage,
  HandoffBindingFinalizeRequestMessage,
  WorkspaceExportRequestMessage,
  WorkspaceImportRequestMessage,
  WorkspaceCleanRequestMessage,
  HeadlessTurnRequestMessage,
  HeadlessInterruptMessage,
  HeadlessTurnAckMessage,
  HeadlessBindMessage,
  UsageRequestMessage,
  AgentQuotaRequestMessage,
  QuotaHistoryRequestMessage,
  InventoryRequestMessage,
  ModelProbeRequestMessage,
  DevArtifactProbeRequestMessage,
  UpdateGrantMessage,
  ImageUploadRequestMessage,
  SpawnMessage,
  ReattachMessage,
  KillMessage,
  StealWriterMessage,
  SessionBindingRetireMessage,
  SessionResumeRefAckMessage,
  SessionResumeRefConflictMessage,
  TranscriptMirrorReadMessage,
  SessionPriorityMessage,
  ScanRequestMessage,
  ScanReposRequestMessage,
  DirOpRequestMessage,
  InputMessage,
  ResizeMessage,
  RedrawMessage,
  MemoryBreakdownRequestMessage,
  ReclaimDiskEstimateRequestMessage,
  TranscriptReadRequestMessage,
  FileReadRequestMessage,
  FileAssetRequestMessage,
  FileWriteRequestMessage,
  DirListRequestMessage,
  SessionOpenUrlCallbackMessage,
  SessionOpenUrlDismissMessage,
  ServerTransferPrepareRequestMessage,
  ServerTransferChunkRequestMessage,
  ServerTransferValidateRequestMessage,
  ServerTransferPromoteRequestMessage,
  ServerTransferAbortRequestMessage,
  ServerTransferAcknowledgeRequestMessage,
  ServerTransferInspectRequestMessage,
  ServerEndpointProbeRequestMessage,
  ServerEndpointCommitRequestMessage,
  ServerEndpointResumeRequestMessage,
  ShippingJobRequestMessage,
  ShippingEvidenceRequestMessage,
  ShippingRepairApplyRequestMessage,
  // The Agent Runtime contract's write path (POD-1761 W3). One correlated verb
  // per frame, reaching the flagged session's driver and nothing else — the
  // legacy `input`/`kill` frames above stay exactly as they are for every
  // unflagged session.
  RuntimeStageAttachmentRequestMessage,
  RuntimeSendRequestMessage,
  RuntimeInterruptRequestMessage,
  RuntimeAnswerRequestMessage,
  RuntimeLifecycleRequestMessage,
  RuntimeSnapshotRequestMessage,
  RuntimeHistoryRequestMessage,
  RuntimeQueueDrainAbandonedAckMessage,
  RuntimeEventAckMessage,
  /** The desired watch level for a session's live observation (POD-2293).
   *  Uncorrelated: it carries a state, not an increment — see the frame. */
  RuntimeWatchMessage,
  /** Sticky model/effort for a running session (POD-3081). Appended at the END
   *  of this union for the same reason it is appended at the end of
   *  `RuntimeCommandMessage`: the golden corpus samples arms by index. */
  RuntimeConfigureRequestMessage,
  RuntimeDurableSendRequestMessage,
  /** Server-side LLM over a catalog Codex login (POD-4750). Appended at the
   *  END for the same index-stability reason — an older daemon that does not
   *  know this frame is answered by the frame-guard's payload-rejection arm. */
  CodexCompleteRequestMessage,
  /** Topic demand, a desired state (ADR 7 Amendment 2 D21). Appended at the
   *  END for index stability; sent only to a daemon that accepted topics.v1. */
  TopicWatchMessage,
  /** A live session's access, sent again after a reconnect (credential
   *  management §8). Appended at the END for index stability; sent only to a
   *  daemon that accepted `CAP_SESSION_ACCESS`. */
  SessionAccessRefreshMessage,
  /** Harness homes (credential management §10, epic Task 8). Appended at the
   *  END for index stability; sent only to a daemon that accepted
   *  `CAP_HARNESS_HOMES`. */
  HomeEnsureRequestMessage,
  HomeRemoveRequestMessage,
  CredentialRemoveRequestMessage,
  /** Placing a conversation for another credential (credential management
   *  §9, epic Task 11). Appended at the END for index stability; sent only to
   *  a daemon that accepted `CAP_CONVERSATION_PREPARE`. */
  ConversationPrepareRequestMessage,
  /** Batched transcript presence, sent only with CAP_TRANSCRIPT_PATHS. Appended for index stability. */
  TranscriptPathsRequestMessage,
  HarnessInstallRequestMessage,
  HarnessCheckRequestMessage,
  HarnessBackRequestMessage,
  HarnessPauseRequestMessage,
  HarnessResumeRequestMessage,
  HarnessTakeSettingsRequestMessage,
  HarnessRemoveChangesRequestMessage,
  HarnessChangesRequestMessage,
  HarnessRemoveRequestMessage,
  HarnessHomeInfoRequestMessage,
  HarnessHomeRemoveRequestMessage,
  /** Uninstall Podium from the machine (managed installs §12 item 14).
   *  Appended at the END for index stability; sent only to a daemon that
   *  accepted `CAP_MACHINE_UNINSTALL`. */
  MachineUninstallRequestMessage,
  RuntimeContextReadRequestMessage,
  RuntimeContextReadCancelMessage,
  /** Stop a running harness install (POD-7471). Appended at the END for index
   *  stability; sent only to a daemon that accepted `CAP_HARNESS_INSTALL_CANCEL`. */
  HarnessCancelInstallRequestMessage,
  /** POD-7657, appended at the END for index stability. Compact: sent only
   *  with CAP_RUNTIME_COMPACT. Transcript context: only with
   *  CAP_TRANSCRIPT_CONTEXT. */
  RuntimeCompactRequestMessage,
  TranscriptContextRequestMessage,
  /** Settings held by the daemon (POD-7689). Appended at the END for index stability; sent
   *  only to a daemon that accepted `machine.settings.v1`. */
  MachineSettingSetMessage,
  MachineSettingDropMessage,
  MachineSettingsConfirmMessage,
  /** Machine commands (POD-7688). Appended at the END for index stability; sent only to a
   *  daemon that accepted `CAP_MACHINE_COMMANDS_V1`. */
  MachineCommandMessage,
  MachineCommandCancelMessage,
  MachineCommandsResumeMessage,
  /** The sessions a daemon holds (POD-7684). Appended at the END for index stability; sent once
   *  after every connect, only to a daemon that accepted `CAP_MACHINE_SESSIONS_HELD_V1`. */
  MachineSessionsHeldRequestMessage,
  /** Machine reports (POD-7725): the answer to the daemon's handshake, and the server's word that
   *  a batch is saved. Appended at the END; sent only to a daemon that accepted
   *  `CAP_MACHINE_REPORTS_V1`. */
  MachineReportsResumeMessage,
  MachineReportsSavedMessage,
  /** The whole git state of one checkout, asked in one machine query (POD-7677). Appended at the
   *  END for index stability. */
  GitStateProbeRequestMessage,
  /** The answer to the daemon's `sessionStartMaterialRequest` server call (POD-7680): the
   *  secret and the instructions of a `session.run` command's process start. Appended at the
   *  END for index stability; carries a secret (listed below). */
  SessionStartMaterialMessage,
  /** Run one action on a Concertmaster's desktop (POD-7526). Appended at the END
   *  for index stability; sent only to a daemon that accepted `CAP_DESKTOP_V1`. */
  DesktopRequestMessage,
  /** A person's browser sign-ins on this machine (POD-7732). Appended at the END
   *  for index stability; sent only to a daemon that accepted `CAP_DESKTOP_HOME_V1`. */
  DesktopHomeRequestMessage,
  /** Machine queries (POD-8022): the two generic frames of every kind. Appended at the END for
   *  index stability; sent only to a daemon that accepted `CAP_MACHINE_QUERIES_V1`, never
   *  queued. */
  MachineQueryMessage,
  MachineQueryCancelMessage,
])
export type ControlMessage = z.infer<typeof ControlMessage>

/**
 * THE FRAMES THAT CAN CARRY A SECRET (credential management §8, "Never
 * logged"): every control type whose shape has an `access` field. A logger, a
 * trace or a dropped-frame warning names only the type of such a frame, never
 * its fields or a parse error built from them. Pinned against the union's
 * shapes by `session-access.test.ts`, so a new carrier cannot be left out.
 */
export const ACCESS_CARRYING_CONTROL_TYPES: ReadonlySet<ControlMessage['type']> = new Set([
  'runtimeSendRequest',
  'runtimeDurableSendRequest',
  'sessionAccessRefresh',
  'sessionStartMaterial',
] as const satisfies readonly ControlMessage['type'][])

/** Can a control frame of this type carry a session's access? */
export function carriesAccess(type: string): boolean {
  return (ACCESS_CARRYING_CONTROL_TYPES as ReadonlySet<string>).has(type)
}

/**
 * EVERY FRAME THAT CAN CARRY A SECRET, `access` or not (credential management
 * §7 and §8): the access carriers, the server-transfer promote frame, whose
 * `vaultDataKey` is the vault's data key, and the login-file install, whose
 * `bundles` hold a harness's login file. Such a frame is named by its type only
 * in a log, a trace or a dropped-frame warning. Pinned against the union's
 * shapes by `session-access.test.ts`. The daemon's half is
 * `SECRET_CARRYING_DAEMON_TYPES` in `./daemon`.
 */
export const SECRET_CARRYING_CONTROL_TYPES: ReadonlySet<ControlMessage['type']> = new Set([
  ...ACCESS_CARRYING_CONTROL_TYPES,
  'serverTransferPromoteRequest',
  'credentialInstallRequest',
] as const satisfies readonly ControlMessage['type'][])

/** Can a control frame of this type carry a secret? Log it by type only. */
export function carriesSecret(type: string): boolean {
  return (SECRET_CARRYING_CONTROL_TYPES as ReadonlySet<string>).has(type)
}
