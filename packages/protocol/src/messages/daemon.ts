import { ResumeRef, SessionIdField } from '@podium/model'
import { z } from 'zod'
import { TopicPublishMessage } from '../planes/topics'
import { DaemonTerminalInputResultMessage } from '../terminal-input'
import { SessionOpenUrlMessage, SessionOpenUrlResultMessage } from './browser-open'
import {
  ChatHistoryListRequestMessage,
  ChatHistoryResultMessage,
  MachineUploadTokenRequestMessage,
} from './chat-history'
import { DaemonLogBatchMessage } from './fleet-logs'
import { GitCredentialRequestMessage, GitIdentityRequestMessage } from './git-credential'
import { HostMetricsMessage } from './host'
import { AgentRelayRequestMessage } from './issues'
import {
  MachineCommandFileReadMessage,
  MachineCommandFileWriteMessage,
} from './machine-command-files'
import { MachineCommandsReceivedMessage } from './machine-commands'
import { MachineQueryAnswerMessage } from './machine-queries'
import { MachineReportsMessage, MachineReportsStateMessage } from './machine-reports'
import { MachineSessionsHeldMessage } from './machine-sessions-held'
import { MachineSettingsHeldMessage } from './machine-settings'
import { NativeBindingReceipt } from './native-binding'
import { OauthLoopbackCallbackMessage } from './oauth-loopback'
import {
  RuntimeEventMessage,
  RuntimeFineEventMessage,
  RuntimeInteractionAskedMessage,
  RuntimeQueueDrainAbandonedMessage,
} from './runtime'
import { ServerEndpointResultMessage, ServerTransferResultMessage } from './server-transfer'
import { SessionStartMaterialRequestMessage } from './session-run'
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
import { TranscriptDeltaMessage } from './transcript'
import { UpdateStatusMessage } from './update'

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

// ---- Daemon -> server ----
export const DaemonMessage = z.discriminatedUnion('type', [
  DaemonTerminalInputResultMessage,
  OauthLoopbackCallbackMessage,
  AgentRelayRequestMessage,
  SessionResumeRefMessage,
  UpdateStatusMessage,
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
  HostMetricsMessage,
  TranscriptDeltaMessage,
  SessionOpenUrlMessage,
  SessionOpenUrlResultMessage,
  ServerTransferResultMessage,
  ServerEndpointResultMessage,
  // The Agent Runtime contract's receipt path (POD-1761 W3). Coarse runtime events
  // are acknowledged entity deliveries; fine deltas are live.
  RuntimeQueueDrainAbandonedMessage,
  // The driver's protocol asks reach the interactions aggregate here.
  RuntimeInteractionAskedMessage,
  RuntimeEventMessage,
  RuntimeFineEventMessage,
  DaemonLogBatchMessage,
  /** A daemon-produced topic value (ADR 7 Amendment 2 D21), appended at the END
   *  so the golden corpus's index-sampled arms stay byte-identical. */
  TopicPublishMessage,
  /** What a harness says it authenticated with after it started (credential
   *  management §9, epic Task 10), appended at the END so the golden corpus's
   *  index-sampled arms stay byte-identical. */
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
  /** A server call of a `session.run` command (POD-7680): the start material, asked at process
   *  start. Appended at the END for index stability. */
  SessionStartMaterialRequestMessage,
  /** The one answer to a machine query (POD-8022), appended at the END for index stability; sent
   *  only to a server that accepted `CAP_MACHINE_QUERIES_V1`. */
  MachineQueryAnswerMessage,
  /** A server call of a running machine command (POD-8060): a chunk of one of its files.
   *  Appended at the END for index stability. */
  MachineCommandFileReadMessage,
  MachineCommandFileWriteMessage,
  /** The history backfill's server calls (POD-9060): an upload token, a page of sessions whose
   *  history is not handled, and what became of one. Appended at the END for index stability. */
  MachineUploadTokenRequestMessage,
  ChatHistoryListRequestMessage,
  ChatHistoryResultMessage,
  /** Git in a cloud sandbox (POD-9341): a login for one address, and the commit identity.
   *  Appended at the END for index stability; sent only to a server that accepted
   *  `CAP_GIT_CREDENTIAL_V1`. */
  GitCredentialRequestMessage,
  GitIdentityRequestMessage,
])
export type DaemonMessage = z.infer<typeof DaemonMessage>

/**
 * THE DAEMON FRAMES THAT CAN CARRY A SECRET (credential management §8, "Never
 * logged"): the machine query answer, whose `answer` holds a harness's login
 * file when its kind is `login.export` (a secret kind, POD-8027). The twin of
 * `SECRET_CARRYING_CONTROL_TYPES` for the other direction. Such a frame is
 * named by its type only in a log or a dropped-frame warning. Pinned
 * against the union's shapes by `session-access.test.ts`.
 */
export const SECRET_CARRYING_DAEMON_TYPES: ReadonlySet<DaemonMessage['type']> = new Set([
  'machineQueryAnswer',
] as const satisfies readonly DaemonMessage['type'][])

/** Can a daemon frame of this type carry a secret? Log it by type only. */
export function daemonFrameCarriesSecret(type: string): boolean {
  return (SECRET_CARRYING_DAEMON_TYPES as ReadonlySet<string>).has(type)
}
