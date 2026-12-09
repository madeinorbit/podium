import { ResumeRef, SessionIdField } from '@podium/model'
import { z } from 'zod'
import { TopicPublishMessage } from '../planes/topics'
import { ApprovalExecResultMessage } from './approvals'
import { SessionOpenUrlMessage, SessionOpenUrlResultMessage } from './browser-open'
import { CodexCompleteResultMessage } from './codex'
import { ConversationPrepareResultMessage } from './conversation'
import { CredentialExportResultMessage, CredentialInstallResultMessage } from './credentials'
import { DesktopHomeResultMessage, DesktopResultMessage } from './desktop'
import {
  ConversationsChangedMessage,
  DirOpResultMessage,
  RepoOpResultMessage,
  ScanReposResultMessage,
  ScanResultMessage,
} from './discovery'
import {
  DirListResultMessage,
  FileAssetResultMessage,
  FileReadResultMessage,
  FileWriteResultMessage,
  ImageUploadResultMessage,
} from './files'
import { DaemonLogBatchMessage } from './fleet-logs'
import { GitStateProbeResultMessage } from './git-watch'
import { GitHubCliResultMessage } from './github'
import {
  HandoffBindingFinalizeResultMessage,
  HandoffChunkReadResultMessage,
  HandoffExportResultMessage,
  HandoffImportChunkResultMessage,
  HandoffImportResultMessage,
} from './handoff'
import { HarnessExecResultMessage } from './harness'
import {
  HeadlessBindResultMessage,
  HeadlessTurnEventMessage,
  HeadlessTurnResultMessage,
} from './headless'
import {
  CredentialRemoveResultMessage,
  HomeEnsureResultMessage,
  HomeRemoveResultMessage,
} from './homes'
import {
  AgentQuotaResultMessage,
  HostMetricsMessage,
  MachineDiagnosticMessage,
  MachineHarnessVersionMessage,
  MemoryBreakdownResultMessage,
  QuotaHistoryResultMessage,
  ReclaimDiskEstimateResultMessage,
  UsageResultMessage,
} from './host'
import {
  HarnessBackResultMessage,
  HarnessCancelInstallResultMessage,
  HarnessChangesResultMessage,
  HarnessCheckResultMessage,
  HarnessHomeInfoResultMessage,
  HarnessHomeRemoveResultMessage,
  HarnessInstallResultMessage,
  HarnessPauseResultMessage,
  HarnessRemoveChangesResultMessage,
  HarnessRemoveResultMessage,
  HarnessResumeResultMessage,
  HarnessTakeSettingsResultMessage,
} from './installs'
import { InventoryReportMessage, ModelProbeResultMessage } from './inventory'
import { AgentRelayRequestMessage } from './issues'
import { MachineCommandsReceivedMessage } from './machine-commands'
import { MachineQueryAnswerMessage } from './machine-queries'
import { MachineReportsMessage, MachineReportsStateMessage } from './machine-reports'
import { MachineSessionsHeldMessage } from './machine-sessions-held'
import { MachineSettingsHeldMessage } from './machine-settings'
import { NativeBindingReceipt } from './native-binding'
import { OauthLoopbackCallbackMessage, OauthLoopbackResultMessage } from './oauth-loopback'
import {
  RuntimeAnswerResultMessage,
  RuntimeConfigureResultMessage,
  RuntimeContextReadResultMessage,
  RuntimeEventMessage,
  RuntimeFineEventMessage,
  RuntimeHistoryResultMessage,
  RuntimeInteractionAskedMessage,
  RuntimeLifecycleResultMessage,
  RuntimeQueueDrainAbandonedMessage,
  RuntimeSendResultMessage,
  RuntimeSnapshotResultMessage,
  RuntimeStageAttachmentResultMessage,
} from './runtime'
import { ServerEndpointResultMessage, ServerTransferResultMessage } from './server-transfer'
import { SessionStartMaterialRequestMessage } from './session-run'
import {
  ShippingEvidenceResultMessage,
  ShippingJobResultMessage,
  ShippingRepairApplyResultMessage,
} from './shipping'
import {
  AgentContextMessage,
  AgentExitMessage,
  AgentFrameBatchMessage,
  AgentFrameMessage,
  BindMessage,
  DriverSelectedMessage,
  GeometryAppliedMessage,
  ReattachFailedMessage,
  SessionKillResultMessage,
  SpawnErrorMessage,
} from './terminal'
import {
  TranscriptDeltaMessage,
  TranscriptMirrorResultMessage,
  TranscriptPathsResultMessage,
  TranscriptReadResultMessage,
} from './transcript'
import { MachineUninstallResultMessage } from './uninstall'
import { DevArtifactProbeResultMessage, UpdateStatusMessage } from './update'
import {
  WorkspaceCleanResultMessage,
  WorkspaceExportResultMessage,
  WorkspaceImportResultMessage,
} from './workspace'

// The daemon learned how to resume this session later (e.g. the Claude session
// uuid from its transcript path). Unlocks hibernate→resume for spawned sessions.
export const SessionResumeRefMessage = z.object({
  type: z.literal('sessionResumeRef'),
  sessionId: SessionIdField,
  resume: ResumeRef,
  // Exact = native hook, known resume, or a legacy embedded Podium launch marker.
  // Heuristic/absent = cwd/time inference from an older daemon. Optional keeps
  // rolling upgrades wire-compatible.
  confidence: z.enum(['exact', 'heuristic']).optional(),
  // Discovery belongs to this observer incarnation, when supplied by the host.
  observerGeneration: z.number().int().nonnegative().optional(),
  bindingVersion: z.number().int().nonnegative().optional(),
  // Retained native-hook evidence is removed only after this is persisted.
  ackRequested: z.boolean().optional(),
  receipt: NativeBindingReceipt.optional(),
})

// daemon -> server: the agent's live working directory changed (read from the
// `cwd` every Claude hook payload carries — it follows EnterWorktree and plain
// `cd`). The server restamps the session's cwd so the sidebar re-groups it under
// the worktree it actually moved into, instead of pinning it to the launch dir.
export const SessionCwdMessage = z.object({
  type: z.literal('sessionCwd'),
  sessionId: SessionIdField,
  cwd: z.string(),
  // True when the agent DECLARED this worktree (`podium worktree`), as opposed to
  // hook-observed cd wandering. Its weight is on the DAEMON side: a declaration
  // always sends, bypassing the dedup that would swallow a re-declaration of the
  // root the session already sits in. The server does not gate adoption on it —
  // `kind` and the issue guards decide that (POD-665).
  explicit: z.boolean().optional(),
  // What `cwd` IS, classified by git on the daemon (the only side that can run it):
  // the repo's main checkout, a linked worktree, or outside git entirely. Only a
  // linked worktree may be adopted as an issue's workspace — main
  // never is. Optional because an older daemon cannot send it; such a daemon simply
  // does not adopt (no path test can stand in for git here — worktrees live inside
  // the repo dir), and self-heals when its binary updates.
  kind: z.enum(['main', 'worktree', 'none']).optional(),
  // The branch checked out in `cwd`, resolved fresh at send time; absent when
  // detached or when `cwd` is no worktree. Lets the server stamp branch AND
  // worktree together when it adopts (POD-664: the harness makes its own worktree,
  // leaving the issue with neither).
  branch: z.string().optional(),
  // The primary checkout of the repo `cwd` belongs to — an issue's `repoPath`. The
  // server matches it before adopting, so a session that steps into some OTHER
  // repo's worktree can't hand that worktree to this issue.
  repoRoot: z.string().optional(),
})
export type SessionCwdMessage = z.infer<typeof SessionCwdMessage>

// daemon -> server: git activity attributed to ONE session [POD-98] — commit
// shas from the HEAD delta the hook ingest measured around the session's own
// tool call, and/or files its edit tools touched. An empty message (SessionStart
// baseline) still REGISTERS the session as attribution-capable: its issue's
// git-state probes leave disclosed fallback mode.
export const SessionGitActivityMessage = z.object({
  type: z.literal('sessionGitActivity'),
  sessionId: SessionIdField,
  commits: z.array(z.string()).optional(),
  touched: z.array(z.string()).optional(),
})
export type SessionGitActivityMessage = z.infer<typeof SessionGitActivityMessage>

// ---- Daemon -> server ----
export const DaemonMessage = z.discriminatedUnion('type', [
  RepoOpResultMessage,
  CredentialExportResultMessage,
  CredentialInstallResultMessage,
  OauthLoopbackResultMessage,
  OauthLoopbackCallbackMessage,
  GitHubCliResultMessage,
  AgentRelayRequestMessage,
  ApprovalExecResultMessage,
  HarnessExecResultMessage,
  HandoffExportResultMessage,
  HandoffChunkReadResultMessage,
  HandoffImportChunkResultMessage,
  HandoffImportResultMessage,
  HandoffBindingFinalizeResultMessage,
  WorkspaceExportResultMessage,
  WorkspaceImportResultMessage,
  WorkspaceCleanResultMessage,
  HeadlessTurnEventMessage,
  HeadlessTurnResultMessage,
  HeadlessBindResultMessage,
  UsageResultMessage,
  AgentQuotaResultMessage,
  QuotaHistoryResultMessage,
  ImageUploadResultMessage,
  SessionResumeRefMessage,
  SessionCwdMessage,
  SessionGitActivityMessage,
  InventoryReportMessage,
  DevArtifactProbeResultMessage,
  UpdateStatusMessage,
  ModelProbeResultMessage,
  BindMessage,
  GeometryAppliedMessage,
  DriverSelectedMessage,
  AgentFrameMessage,
  AgentFrameBatchMessage,
  AgentExitMessage,
  SpawnErrorMessage,
  ReattachFailedMessage,
  SessionKillResultMessage,
  AgentContextMessage,
  ScanResultMessage,
  ConversationsChangedMessage,
  ScanReposResultMessage,
  DirOpResultMessage,
  TranscriptMirrorResultMessage,
  HostMetricsMessage,
  MachineDiagnosticMessage,
  MachineHarnessVersionMessage,
  MemoryBreakdownResultMessage,
  ReclaimDiskEstimateResultMessage,
  TranscriptDeltaMessage,
  TranscriptReadResultMessage,
  FileReadResultMessage,
  FileAssetResultMessage,
  FileWriteResultMessage,
  DirListResultMessage,
  SessionOpenUrlMessage,
  SessionOpenUrlResultMessage,
  ServerTransferResultMessage,
  ServerEndpointResultMessage,
  ShippingJobResultMessage,
  ShippingEvidenceResultMessage,
  ShippingRepairApplyResultMessage,
  // The Agent Runtime contract's six request flows and read/receipt path
  // (POD-1761 W3). Correlated `*Result` frames settle through the one RPC
  // correlator by `requestId`; interrupt completes through the event stream.
  // Coarse runtime events are acknowledged entity deliveries; fine deltas are live.
  RuntimeStageAttachmentResultMessage,
  RuntimeSendResultMessage,
  RuntimeQueueDrainAbandonedMessage,
  RuntimeLifecycleResultMessage,
  RuntimeAnswerResultMessage,
  // POD-2023 (W5) gives both of these a producer, which is what W1's rule asked
  // for before they could join the union: the opencode driver's protocol asks
  // reach the interactions aggregate through `runtimeInteractionAsked`, and a
  // server holding a stream gap re-bootstraps through `runtimeSnapshotResult`.
  RuntimeInteractionAskedMessage,
  RuntimeSnapshotResultMessage,
  RuntimeHistoryResultMessage,
  RuntimeEventMessage,
  RuntimeFineEventMessage,
  /** The outcome of a sticky configure (POD-3081), appended at the END so the
   *  golden corpus's index-sampled arms stay byte-identical. */
  RuntimeConfigureResultMessage,
  DaemonLogBatchMessage,
  /** The outcome of a server-side LLM turn on this machine's Codex login
   *  (POD-4750), appended at the END so the golden corpus's index-sampled
   *  arms stay byte-identical. */
  CodexCompleteResultMessage,
  /** A daemon-produced topic value (ADR 7 Amendment 2 D21), appended at the END
   *  so the golden corpus's index-sampled arms stay byte-identical. */
  TopicPublishMessage,
  /** What a harness says it authenticated with after it started (credential
   *  management §9, epic Task 10), appended at the END so the golden corpus's
   *  index-sampled arms stay byte-identical. */
  /** Replies to the harness-home requests (credential management §10, epic
   *  Task 8), appended at the END for index stability. */
  HomeEnsureResultMessage,
  HomeRemoveResultMessage,
  CredentialRemoveResultMessage,
  /** Reply to `conversationPrepareRequest` (credential management §9, epic
   *  Task 11), appended at the END for index stability. */
  ConversationPrepareResultMessage,
  /** Reply to the capability-gated transcript presence batch. Appended for index stability. */
  TranscriptPathsResultMessage,
  HarnessInstallResultMessage,
  HarnessCheckResultMessage,
  HarnessBackResultMessage,
  HarnessPauseResultMessage,
  HarnessResumeResultMessage,
  HarnessTakeSettingsResultMessage,
  HarnessRemoveChangesResultMessage,
  HarnessChangesResultMessage,
  HarnessRemoveResultMessage,
  HarnessHomeInfoResultMessage,
  HarnessHomeRemoveResultMessage,
  /** Reply to `machineUninstallRequest` (managed installs §12 item 14),
   *  appended at the END for index stability. */
  MachineUninstallResultMessage,
  RuntimeContextReadResultMessage,
  /** Reply to `harnessCancelInstallRequest` (POD-7471), appended at the END for index stability. */
  HarnessCancelInstallResultMessage,
  /** Settings held by the daemon (POD-7689). Appended at the END for index stability; sent
   *  only on a link that accepted `machine.settings.v1`. */
  MachineSettingsHeldMessage,
  /** Machine commands (POD-7688), appended at the END for index stability; sent only to a
   *  server that accepted `CAP_MACHINE_COMMANDS_V1`. Its reports are machine reports. */
  MachineCommandsReceivedMessage,
  /** The sessions this daemon holds (POD-7684), the answer to `machineSessionsHeldRequest`; it
   *  replaces `durableSessionCensus`. Appended at the END. */
  MachineSessionsHeldMessage,
  /** Machine reports (POD-7725): the daemon's handshake and its batches of reports, which carry
   *  the agent state, checkpoint and rebind reports (POD-7682), the end of a held session
   *  (POD-7684) and the machine command reports (POD-7688). Appended at the END; sent only to a
   *  server that accepted `CAP_MACHINE_REPORTS_V1`. */
  MachineReportsStateMessage,
  MachineReportsMessage,
  /** The answer to `gitStateProbeRequest` (POD-7677), appended at the END for index stability. */
  GitStateProbeResultMessage,
  /** A server call of a `session.run` command (POD-7680): the start material, asked at process
   *  start. Appended at the END for index stability. */
  SessionStartMaterialRequestMessage,
  /** Reply to `desktopRequest` (POD-7526), appended at the END for index stability. */
  DesktopResultMessage,
  /** Reply to `desktopHomeRequest` (POD-7732), appended at the END for index stability. */
  DesktopHomeResultMessage,
  /** The one answer to a machine query (POD-8022), appended at the END for index stability; sent
   *  only to a server that accepted `CAP_MACHINE_QUERIES_V1`. */
  MachineQueryAnswerMessage,
])
export type DaemonMessage = z.infer<typeof DaemonMessage>

/**
 * THE DAEMON FRAMES THAT CAN CARRY A SECRET (credential management §8, "Never
 * logged"): the login-file export, whose `bundles` hold a harness's login file.
 * The twin of `SECRET_CARRYING_CONTROL_TYPES` for the other direction. Such a
 * frame is named by its type only in a log or a dropped-frame warning. Pinned
 * against the union's shapes by `session-access.test.ts`.
 */
export const SECRET_CARRYING_DAEMON_TYPES: ReadonlySet<DaemonMessage['type']> = new Set([
  'credentialExportResult',
] as const satisfies readonly DaemonMessage['type'][])

/** Can a daemon frame of this type carry a secret? Log it by type only. */
export function daemonFrameCarriesSecret(type: string): boolean {
  return (SECRET_CARRYING_DAEMON_TYPES as ReadonlySet<string>).has(type)
}
