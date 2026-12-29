import { z } from 'zod'
import { TopicWatchMessage } from '../planes/topics'
import { SessionOpenUrlCallbackMessage, SessionOpenUrlDismissMessage } from './browser-open'
import {
  ChatHistoryListMessage,
  ChatHistoryResultSavedMessage,
  MachineUploadTokenMessage,
} from './chat-history'
import { GitCredentialMessage, GitIdentityMessage } from './git-credential'
import { AgentRelayResultMessage } from './issues'
import {
  MachineCommandFileDataMessage,
  MachineCommandFileWrittenMessage,
} from './machine-command-files'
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
import { OauthLoopbackCallbackAckMessage } from './oauth-loopback'
import {
  RuntimeEventAckMessage,
  RuntimeQueueDrainAbandonedAckMessage,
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
  InputMessage,
  KillMessage,
  ReattachMessage,
  RedrawMessage,
  ResizeMessage,
  SessionPriorityMessage,
  SessionResumeRefAckMessage,
  SessionResumeRefConflictMessage,
  SpawnMessage,
} from './terminal'
import { UpdateGrantMessage } from './update'

// ---- Server -> daemon control frames ----
export const ControlMessage = z.discriminatedUnion('type', [
  OauthLoopbackCallbackAckMessage,
  AgentRelayResultMessage,
  UpdateGrantMessage,
  SpawnMessage,
  ReattachMessage,
  KillMessage,
  SessionResumeRefAckMessage,
  SessionResumeRefConflictMessage,
  SessionPriorityMessage,
  InputMessage,
  ResizeMessage,
  RedrawMessage,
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
  // The Agent Runtime contract's acknowledgements (POD-1761 W3). A turn reaches a
  // driver only as a `session.deliver` machine command (POD-8062, POD-8079).
  RuntimeQueueDrainAbandonedAckMessage,
  RuntimeEventAckMessage,
  /** The desired watch level for a session's live observation (POD-2293).
   *  Uncorrelated: it carries a state, not an increment — see the frame. */
  RuntimeWatchMessage,
  /** Topic demand, a desired state (ADR 7 Amendment 2 D21). Appended at the
   *  END for index stability; sent only to a daemon that accepted topics.v1. */
  TopicWatchMessage,
  /** A live session's access, sent again after a reconnect (credential
   *  management §8). Appended at the END for index stability; sent only to a
   *  daemon that accepted `CAP_SESSION_ACCESS`. */
  SessionAccessRefreshMessage,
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
  /** The answer to the daemon's `sessionStartMaterialRequest` server call (POD-7680): the
   *  secret and the instructions of a `session.run` command's process start. Appended at the
   *  END for index stability; carries a secret (listed below). */
  SessionStartMaterialMessage,
  /** Machine queries (POD-8022): the two generic frames of every kind. Appended at the END for
   *  index stability; sent only to a daemon that accepted `CAP_MACHINE_QUERIES_V1`, never
   *  queued. */
  MachineQueryMessage,
  MachineQueryCancelMessage,
  /** The answer to the daemon's `machineCommandFileRead` (POD-8060): a chunk of a command's
   *  file, or why not. Appended at the END for index stability; never queued. */
  MachineCommandFileDataMessage,
  MachineCommandFileWrittenMessage,
  /** The answers to the daemon's history backfill calls (POD-9060): an upload token, a page of
   *  sessions and the word that a result is saved. Appended at the END for index stability;
   *  each answers a call the daemon made, never queued. The token is a secret (listed below). */
  MachineUploadTokenMessage,
  ChatHistoryListMessage,
  ChatHistoryResultSavedMessage,
  /** The answers to a cloud sandbox's git calls (POD-9341). Appended at the END for index
   *  stability; each answers a call the daemon made, never queued. The login is a secret (listed
   *  below). */
  GitCredentialMessage,
  GitIdentityMessage,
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
  'sessionAccessRefresh',
  'sessionStartMaterial',
] as const satisfies readonly ControlMessage['type'][])

/** Can a control frame of this type carry a session's access? */
export function carriesAccess(type: string): boolean {
  return (ACCESS_CARRYING_CONTROL_TYPES as ReadonlySet<string>).has(type)
}

/**
 * EVERY FRAME THAT CAN CARRY A SECRET, `access` or not (credential management
 * §7 and §8): the access carriers, the server-transfer validate frame, whose
 * vault keys carry the workspace and install data keys, and the machine query, whose `request`
 * holds a harness's login file when its kind is `login.install` (a secret kind,
 * POD-8027). Such a frame is named by its type only in a log, a trace or a
 * dropped-frame warning. Pinned against the union's shapes by
 * `session-access.test.ts`. The daemon's half is `SECRET_CARRYING_DAEMON_TYPES`
 * in `./daemon`.
 */
export const SECRET_CARRYING_CONTROL_TYPES: ReadonlySet<ControlMessage['type']> = new Set([
  ...ACCESS_CARRYING_CONTROL_TYPES,
  'serverTransferValidateRequest',
  'machineQuery',
  // The upload route's bearer token (POD-9060).
  'machineUploadToken',
  // A git login for a cloud sandbox (POD-9341).
  'gitCredential',
] as const satisfies readonly ControlMessage['type'][])

/** Can a control frame of this type carry a secret? Log it by type only. */
export function carriesSecret(type: string): boolean {
  return (SECRET_CARRYING_CONTROL_TYPES as ReadonlySet<string>).has(type)
}
