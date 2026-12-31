/**
 * THE SERVICES A REQUEST MAY REACH (design "API without session objects", POD-8105, section
 * 3.1). Database only: every member reads and writes rows, creates a machine command or asks a
 * machine query, and none holds a session object, a daemon link or an `EventBus`.
 *
 * POD-8185 created this file as a ROOT of the api import walk (`scripts/api-boundary.ts`):
 * nothing it reaches may reach `live/`, and no constructor of a member may take an `EventBus`.
 * POD-8186 added the first members and put them on the data composition (`services`). POD-8187
 * builds every member here: the registry takes them from its data composition and builds none.
 *
 * ONE SET PER WORKSPACE AND PROCESS, built by `composeData` on the data composition's ledger
 * (never a second `composeLedger` on the same store). A machine process's live composition takes
 * the same set: its registry registers the families it still serves on `syncWrite` and dedupes
 * through `mutations`, so a registration written against these services runs the same in an api
 * process and on the machine process's relay arm.
 *
 * NO MEMBER REACHES THE LIVE PART (POD-8190): each reads and writes rows, asks a machine through
 * its link holder or stores a machine command. A process with the `machine` role tells the
 * services only which machine links it holds (`sessionRecordLive`, `machineQueries.bindLive`).
 */

import { randomUUID } from 'node:crypto'
import type { BlobStore } from '@podium/blob-store'
import { type HumanCeiling, workflowAssignInput } from '@podium/commands'
import { createLogger } from '@podium/logger'
import {
  type AgentKind,
  asIssueId,
  asMachineId,
  asMutationId,
  asSessionId,
  asUserId,
  type EffectTarget,
  firstAdminMemberId,
  type MachineId,
  mintDeviceId,
  type SessionId,
  type UpdateChannel,
  type UserId,
} from '@podium/model'
import type { WriteReceipt } from '@podium/protocol'
import { formatIssueRef, MACHINE_QUERY_KINDS } from '@podium/protocol'
import { gitProbeTargetToWire } from '@podium/protocol/daemon'
import { resolveSpawnDefaults } from '@podium/runtime'
import { type LedgerWriter, MutationLedger, type WriteScope } from '@podium/sync'
import { TRPCError } from '@trpc/server'
import { IssueAttachOrchestrator } from './application/issue-attach-orchestrator'
import { capabilityPrincipalResolver } from './capability-principal'
import type { CloudRuntimeProvider } from './cloud-runtime'
import { codexAuthorizerFor } from './codex-machine'
import {
  type CommandPrincipal,
  onBehalfOfUser,
  systemPrincipal,
  userCommandPrincipal,
} from './command-principal'
import type { DataEvents } from './data-events'
import { isFeatureEnabled } from './features'
import type { FeedPosition } from './gateway/feed-position'
import type { MemberCredentials } from './identity/member-credentials'
import { mayReachPrivate } from './issue-authz'
import type { LedgerComposition } from './ledger-composition'
import type { NotLive } from './live-part'
import {
  checkMachineUse,
  checkMachineVerb,
  machineCustodian,
  ownershipSnapshotFromMachines,
} from './machine-access'
import { resolveLaunchSelection } from './model-validation'
import { AgentProfileService } from './modules/agent-profiles/service'
import { ApprovalService } from './modules/approvals/service'
import { bindReplyCheck } from './modules/assistant-connections/hand-over-check'
import { AssistantAlertService } from './modules/assistant-connections/notify-service'
import {
  connectionReplyCheck,
  replyMessageDecision,
} from './modules/assistant-connections/reply-check'
import { AssistantConnectionService } from './modules/assistant-connections/service'
import type { SignInStatesOf } from './modules/assistant-connections/sign-ins'
import { placeAutomation } from './modules/automations/placement'
import { automationPromptSender, recordAutomationLaunchPrompt } from './modules/automations/prompt'
import { AutomationsService } from './modules/automations/service'
import { OlderOnMachineReads } from './modules/chat-history/older-on-machine'
import { scanCheckouts } from './modules/checkouts/query'
import { CloudMachineService } from './modules/cloud/machines'
import { SandboxPlacement } from './modules/cloud/placement'
import { type CloudSettingsRead, cloudSettings } from './modules/cloud/settings'
import { ConcertmasterRefusal, ConcertmasterService } from './modules/concertmaster/service'
import { CostService } from './modules/cost/service'
import {
  type ChatgptGrantRevoker,
  revokeChatgptGrant,
} from './modules/credentials/chatgpt-plan/keeper'
import type { FetchLike } from './modules/credentials/chatgpt-plan/openai'
import {
  type ChatgptSignInFlow,
  composeChatgptSignIn,
} from './modules/credentials/chatgpt-plan/service'
import { credentialIdForRef } from './modules/credentials/credential-ref'
import { DurableStops } from './modules/credentials/durable-stops'
import { CredentialHealth, type RequestCredentialHealth } from './modules/credentials/health'
import { NativeLoginService } from './modules/credentials/native-login'
import { Placements } from './modules/credentials/placements'
import { type CredentialRenewal, composeCredentialRenewal } from './modules/credentials/renewal'
import { DESKTOP_FRAME_READ } from './modules/desktop/live-control'
import { DesktopService, desktopPersonKey } from './modules/desktop/service'
import { awaitEffectSettled } from './modules/effects/await'
import { withDeclaredPublication } from './modules/effects/declared-kinds'
import { effectKinds } from './modules/effects/kind-table'
import { type EffectKindContext, effectDeadlineAt } from './modules/effects/kinds'
import { effectPublication, SERVED_EFFECT_KINDS } from './modules/effects/published-input'
import {
  type CommandRecordReadDeps,
  type CommandRecordReply,
  type EffectsListInput,
  type EffectsWaitInput,
  listCommandRecords,
  waitForRecord,
} from './modules/effects/queries'
import { registerEffectCommands } from './modules/effects/sync-write'
import { assetRootMachine, listMachineDir, readAssetSlice } from './modules/files/asset-query'
import { blobDeletionsFor } from './modules/files/delete-blobs-later'
import { storedByteUploads } from './modules/files/stored-bytes'
import { WriteFunnel } from './modules/funnel'
import { createGitReader, resolveGitMachine } from './modules/git/read'
import { HostsService } from './modules/hosts/service'
import { answerMachineOf, orderAnswerCommand } from './modules/interactions/answer-command'
import { InteractionService } from './modules/interactions/service'
import { storedSessionDeps } from './modules/interactions/stored-session'
import { IssueSessionRows } from './modules/issue-session-rows'
import { DurableIssueAccessIndex } from './modules/issues/access-index'
import { issueArtifactEffectPort } from './modules/issues/artifact-effects'
import { IssueArtifactStore } from './modules/issues/artifact-store'
import { IssueAuthorityArbitration } from './modules/issues/authority-arbitration'
import { IssueCommandDispatcher } from './modules/issues/dispatcher'
import { issueGitEffectPort } from './modules/issues/git-effects'
import { readIssues } from './modules/issues/issue-reader'
import { PendingUploadStore } from './modules/issues/pending-uploads'
import { type ReassignmentFacts, reassignmentNotices } from './modules/issues/reassign-notice'
import { defaultParentBranch } from './modules/issues/service/creation'
import { IssueService } from './modules/issues/service/index'
import { issueWorkEffectPort } from './modules/issues/work-effects'
import { LayoutService } from './modules/layout/service'
import { SavedReadings } from './modules/live-readings/saved-readings'
import { LockCommandDispatcher } from './modules/lock/registry'
import { LockService } from './modules/lock/service'
import { FleetLogLevelDirector } from './modules/logs/fleet-director'
import { ClientLogLevels } from './modules/logs/level-director'
import type { LogIngestService } from './modules/logs/service'
import { WorkspaceLogIngest } from './modules/logs/service'
import { endCommandsOfDeletedMachine } from './modules/machine-commands'
import { nudgeMachine } from './modules/machine-nudges'
import { LinkProbe } from './modules/machine-queries/link-probe'
import type { LinkHolderPipe } from './modules/machine-queries/pipe'
import { isMachineQueryRefused } from './modules/machine-queries/refusal'
import type { MachineQueryService } from './modules/machine-queries/service'
import {
  memberMachineQueriesFromStore,
  memberMayUseMachine,
} from './modules/machine-queries/stored-access'
import { MACHINE_SETTINGS_NUDGE } from './modules/machine-settings/service'
import {
  adoptMachine,
  type MachineWriteHost,
  mintClientRegistrationCode,
  transferMachineOwnership,
} from './modules/machines/enrollment'
import { HostSetup } from './modules/machines/host-setup'
import { LoginPropagationService } from './modules/machines/login-propagation'
import { MachineRows } from './modules/machines/machine-rows'
import { repoHostRefusal } from './modules/machines/repo-host'
import type { MachinesService, PairingCodes } from './modules/machines/service'
import { supersedeMachine } from './modules/machines/supersession'
import * as machineWriteRows from './modules/machines/writes'
import type { TranscriptLakeStorage } from './modules/memory/lake'
import { MemoryService, transcriptLakeReadsOf } from './modules/memory/service'
import { readMessageRecords } from './modules/message-feed/records'
import { MessageContextRegistry } from './modules/messages/context-providers'
import { MessageGate } from './modules/messages/gate'
import {
  type PrincipalMailPolicyPorts,
  principalMailPolicy,
} from './modules/messages/handlers/context'
import { MailRefusal } from './modules/messages/refusal'
import { MessageDeliveryService } from './modules/messages/service'
import { makeSpawnOnWake } from './modules/messages/spawn'
import type { MessageWriter } from './modules/messages/writer'
import { NoticeService } from './modules/notices/emit'
import { CommentMentions } from './modules/notices/mentions'
import { NotificationDelivery, type NotificationPushers } from './modules/notify/delivery'
import { DEFAULT_NOTIFICATION_PUSHERS } from './modules/notify/service'
import { MemoryPrompt } from './modules/person-memory/prompt'
import { PersonMemoryService } from './modules/person-memory/service'
import { memorySettingsOf } from './modules/person-memory/settings'
import { registerRecordCommands } from './modules/records/register'
import {
  registerSessionLifecycleRecord,
  SessionRecordLiveSlot,
} from './modules/records/session-lifecycle-record'
import { registerSessionUserStateRecord } from './modules/records/session-user-state-record'
import { findRepoOnMachine } from './modules/repos/identity'
import {
  readSessionActivityHistory,
  type SessionActivityHistoryResult,
} from './modules/sessions/activity-history'
import { createdByForBinding } from './modules/sessions/command-plane'
import {
  type AgentConcurrencyHistoryResult,
  readAgentConcurrencyHistory,
} from './modules/sessions/concurrency-history'
import { SessionContextReads } from './modules/sessions/context-reads'
import { SYSTEM_INBOX_PRINCIPAL } from './modules/sessions/inbox'
import { createSpawnLaunchInUnit, spawnThroughLaunchRecord } from './modules/sessions/launch-submit'
import { LifecycleWishes } from './modules/sessions/lifecycle-wish'
import { registerOfferCommands } from './modules/sessions/offer-sync-write'
import { queuedMessagePosition } from './modules/sessions/queued-row'
import { SessionReadToolkit } from './modules/sessions/read-toolkit'
import { SessionRecords } from './modules/sessions/records'
import { readSessionRefs } from './modules/sessions/refs'
import { registerRename } from './modules/sessions/rename-target-path'
import { serverSessionSpawn } from './modules/sessions/server-spawn'
import type { Session } from './modules/sessions/session'
import { registerSessionColumnCommands } from './modules/sessions/session-column-sync-write'
import { SessionColumnWrites } from './modules/sessions/session-column-writes'
import { killSessionRows } from './modules/sessions/session-kill'
import { SESSION_LAUNCH_KIND } from './modules/sessions/session-launch-kind'
import { SessionPrincipals } from './modules/sessions/session-principals'
import { isRunningStatus } from './modules/sessions/session-record'
import { SessionRowReads } from './modules/sessions/session-row-reads'
import { SessionRows } from './modules/sessions/session-rows'
import { requestedTerminalDriver } from './modules/sessions/session-start'
import { sessionStatePrincipalFor } from './modules/sessions/session-state/registry'
import { SessionUserState } from './modules/sessions/session-user-state'
import { registerSessionUserStateCommands } from './modules/sessions/session-user-state-sync-write'
import {
  type CredentialSwitcher,
  switchSessionCredential,
} from './modules/sessions/switch-credential'
import { registerSessionTitle } from './modules/sessions/title-sync-write'
import { conversationReader } from './modules/sessions/transcript-conversation'
import { SessionTranscripts, storedTranscriptReader } from './modules/sessions/transcript-read'
import { SessionTranscriptReads } from './modules/sessions/transcript-reads'
import {
  recordInboxSendOnRows,
  retractTurnOnRows,
  sendTurnOnRows,
  type TurnRowParts,
  withdrawReadTurnOnRows,
} from './modules/sessions/turn-rows'
import { type ShellImageUploads, shellImageUploads } from './modules/sessions/upload-submit'
import { SettingsService } from './modules/settings/service'
import { DockShellService } from './modules/shells/service'
import { SyncWriteEntry } from './modules/sync-write/entry'
import { registerFamilyCommands } from './modules/sync-write/family-commands'
import { legacyMutationFallback } from './modules/sync-write/legacy-receipt'
import { registerOutboxCommands } from './modules/sync-write/outbox-commands'
import { SyncWriteRegistry } from './modules/sync-write/registry'
import type { ChannelTargets } from './modules/updates/channel-targets'
import { WorkflowService } from './modules/workflows/service'
import { asSystemWrite } from './plain-command-scope'
import type { WorkspaceLimitsOf } from './plan-limits'
import { ownedSessionIds } from './private-resources'
import { MachineRepoDiscovery } from './repo-discovery'
import { inferRepoFromRoots, RepoRegistry } from './repo-registry'
import { savedReadingName } from './saved-reading-name'
import type { ServerCapabilities } from './server-mode'
import { soleMemberFor } from './sole-member'
import { STEWARD_EVENT_LIMIT, StewardService, stewardNoticeSender } from './steward'
import type { SessionStore } from './store'
import type { EffectRow } from './store/effects'
import { spanOpen } from './store/executor/executor'
import type { SettingsAuditRow } from './store/settings-audit'
import { systemIssueNoticeInTransaction } from './system-notices'
import { workspaceFetch } from './workspace-fetch'

const log = createLogger('server:api-services')
const repoDiscoveryLog = createLogger('server:repo-discovery')

/** One-shot effect records, as a request creates and reads them; the runner is the machine's. */
/** The machine writes a request makes, from rows (POD-8188; `modules/machines/writes.ts`). */
export interface ApiMachineWrites {
  shareMachine: MachinesService['shareMachine']
  unshareMachine: MachinesService['unshareMachine']
  transferMachineOwnership: MachinesService['transferMachineOwnership']
  adoptMachine: MachinesService['adoptMachine']
  supersedeMachine: MachinesService['supersedeMachine']
  revokeMachine(
    id: MachineId,
    opts?: { attribution?: Pick<SettingsAuditRow, 'actorKind' | 'actorId' | 'onBehalfOf'> },
  ): Promise<void>
  changeAssignment: MachinesService['changeAssignment']
  renameMachine: MachinesService['renameMachine']
  setUpdateChannel: MachinesService['setUpdateChannel']
  mintPairingCode: MachinesService['mintPairingCode']
  mintReplacementPairingCode: MachinesService['mintReplacementPairingCode']
  mintClientRegistrationCode: MachinesService['mintClientRegistrationCode']
  ownerAuthzGeneration: MachinesService['ownerAuthzGeneration']
  /** The workspace's pairing codes, when this process serves the hub role; the live composition's too. */
  readonly pairing: PairingCodes | undefined
}

/** The fleet's machines as a request reads and writes them: rows only (POD-8162, POD-8188). */
export type ApiMachines = MachineRows & ApiMachineWrites

export interface ApiEffects {
  /** One record as the Authority holds it now, tombstones included. */
  get(id: string): Promise<EffectRow | undefined>
  awaitSettled(
    id: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): ReturnType<typeof awaitEffectSettled>
  /** One kind's newest record on a target that is still running, or that succeeded. */
  newestOnTarget: SessionStore['effects']['newestOnTarget']
  /** A record a write creates in its OWN unit of work, attributed to whoever it names. */
  createInUnit(writer: Pick<LedgerWriter, 'commit'>, effect: NewEffectInUnit): Promise<EffectRow>
  /** A machine command's record, as the command line app reads it (POD-8015), from rows. */
  readonly commandRecords: {
    wait(
      principal: CommandPrincipal,
      input: EffectsWaitInput,
      signal?: AbortSignal,
    ): Promise<CommandRecordReply>
    list(principal: CommandPrincipal, input: EffectsListInput): Promise<CommandRecordReply[]>
  }
}

export interface NewEffectInUnit {
  readonly id: string
  readonly kind: string
  readonly target: EffectTarget
  readonly input: unknown
  readonly createdBy: UserId | null
  readonly actor: string
}

/**
 * A machine query, a live control action or a holder read, over this process's link when it has
 * one, else relayed (POD-8030, POD-8123).
 */
export interface ApiMachineQueries extends Pick<MachineQueryService, 'ask' | 'act' | 'readHolder'> {
  /** The machine process's own service, which holds its links (its live composition). */
  bindLive(live: Pick<MachineQueryService, 'ask' | 'act' | 'readHolder'>): void
  release(): void
}

/**
 * The fleet's working-agent count and each session's phases over time (POD-8408): the saved
 * events, read in any process. The machine process records them.
 */
export interface SessionHistoryReads {
  concurrency(): Promise<AgentConcurrencyHistoryResult>
  phases(sessionIds: readonly SessionId[]): Promise<SessionActivityHistoryResult>
}

/** The update coordinator's re-read of the update target: the self-hosted server's channel targets. */
export interface ApiUpdateTarget {
  refreshTarget(channel: UpdateChannel): Promise<unknown>
}

/**
 * THE API SERVICES' MEMBERS, before the brand. Each is built from rows (`composeApiServices`); no
 * member is a live part (`live-part.ts`).
 */
export interface ApiServiceMembers {
  /** A request's session writes, one statement each (POD-8153). */
  readonly sessionRows: SessionRows
  /**
   * A session's archive, work state, Concertmaster mark, issue and offer, by row in a command's
   * writer (POD-8156): what the registrations, the issue service and the dock write through.
   */
  readonly sessionColumns: SessionColumnWrites
  /** An issue's sessions by row (POD-8156): a close's stop, a stop, a delete, a restore. */
  readonly issueSessions: IssueSessionRows
  /**
   * The durable session records, from rows only: an api process holds no session object, and
   * a machine process's request path reads the row as an api process does.
   */
  readonly sessionRecords: SessionRowReads
  /** `sessions.status` and `resolve`, and the agents' session reads, from rows (POD-8162). */
  readonly readToolkit: SessionReadToolkit
  /**
   * A person's read marks and snoozes, by row (POD-8157): no session object and no write turn,
   * since they are not columns of the session row. The machine process's own writes (new
   * output re-arms unread, an ended turn clears the snoozes) use it too.
   */
  readonly sessionUserState: SessionUserState
  /**
   * A session's lifecycle wish through `records.session.edit`, and the old routes' answer read
   * from the row (POD-8158): stop, hibernate and resume from any process.
   */
  readonly lifecycleWishes: LifecycleWishes
  /**
   * Whether this process holds a machine's daemon link (POD-8158): installed by a process with the
   * machine role; empty elsewhere, where the `machine_links` row answers.
   */
  readonly sessionRecordLive: SessionRecordLiveSlot
  /** Whether a machine's link row is still true, asked of the holder it names (POD-8158). */
  readonly linkProbe: LinkProbe
  /** Who a capability is and who owns a session, from rows (POD-8187). */
  readonly sessionPrincipals: SessionPrincipals
  /** THE workspace's one dedup ledger (POD-382): a second would be a second in-flight map. */
  readonly mutations: MutationLedger
  /** The sync write entry point (ADR 12 D2) and its registry of registrations. */
  readonly syncWrite: SyncWriteEntry
  /** The fleet's machines as a request reads them: rows, and `machine_links` (POD-8162). */
  readonly machines: ApiMachines
  /** Asking a machine (POD-8022): over this process's link, else through its link holder. */
  readonly machineQueries: ApiMachineQueries
  /** A Concertmaster's desktop (POD-7526): checks on rows, actions as live control (POD-8123). */
  readonly desktop: DesktopService
  readonly settings: SettingsService
  readonly layout: LayoutService
  readonly notices: NoticeService
  readonly agentProfiles: AgentProfileService
  /** The outside assistants members connected, and the principal each acts as (POD-9275): rows. */
  readonly assistantConnections: AssistantConnectionService
  /** Where a connected assistant is told about its tasks (POD-9406). */
  readonly assistantAlerts: AssistantAlertService
  readonly personMemory: PersonMemoryService
  /** The workspace's cloud machines: the commands' rows and jobs, and capabilities (POD-8516). */
  readonly cloudMachines: CloudMachineService
  readonly cloudSettings: CloudSettingsRead
  /** Which sandbox a start in the cloud uses (POD-9344). */
  readonly sandboxes: SandboxPlacement
  readonly memoryPrompt: MemoryPrompt
  readonly memory: MemoryService
  /**
   * A session's conversation for a person (POD-8163, POD-9056): pages of the store's items,
   * never the machine. The chat view and the read toolkit.
   */
  readonly transcripts: SessionTranscripts
  /** `sessions.read` and `sessions.recap`: another reader's window and recap of a transcript. */
  readonly transcriptReads: SessionTranscriptReads
  /** A live session's context from its driver, the `session.context-read` query (POD-8163). */
  readonly contextReads: SessionContextReads
  /** `sessions.concurrencyHistory` and `sessions.activityHistory`: saved events (POD-8408). */
  readonly sessionHistory: SessionHistoryReads
  readonly costs: CostService
  /** Host health requests (the reclaim estimate); the live samples are the machine's. */
  readonly hosts: HostsService
  readonly logs: WorkspaceLogIngest
  /** `logs.setLevel`: the saved client log level, and the socket holders' answers (POD-8164). */
  readonly clientLogLevels: ClientLogLevels
  /** `logs.setDaemonLevel`: a machine setting, nudged to the link holder (POD-8164). */
  readonly fleetLogLevels: FleetLogLevelDirector
  readonly issueArtifacts: IssueArtifactStore
  readonly pendingUploads: PendingUploadStore
  /**
   * Signing in with ChatGPT (POD-8189): the attempt, its machine's `chatgpt.listen`, the paste
   * and the status, from rows; the machine process applies a relayed return through it.
   */
  readonly chatgptSignIn: ChatgptSignInFlow
  /**
   * What follows a renewal (POD-8361): its notices resolve and each running session on it gets
   * one `session.run` restart, from rows; the machine process hands the restarts over.
   */
  readonly credentialRenewal: CredentialRenewal
  /**
   * A credential's provider check, removal everywhere, retried placement removal and share
   * notices, as a request makes them (POD-8190): rows, the provider's own HTTP check and each
   * placement's removal as a machine command. The machine process's health service adds what a
   * running session does.
   */
  readonly credentialHealth: RequestCredentialHealth
  /** OpenAI's revocation of a removed ChatGPT sign-in (§11): its stored grant and one call. */
  readonly chatgptRevoker: ChatgptGrantRevoker
  /**
   * A member's login on one of their machines (POD-8117): the terminal's rows, its first
   * `session.run` and the attempt row, in one transaction, from the machine rows.
   */
  readonly nativeLogin: NativeLoginService
  /** A login copied to a member's machines (POD-8027): one login copy job per machine, rows only. */
  readonly loginPropagation: Pick<LoginPropagationService, 'schedule'>
  readonly shellImageUploads: ShellImageUploads
  readonly issues: IssueService
  /**
   * The registered repositories (`repos.*`, POD-8196): rows, the `checkout.scan` and `git.read`
   * queries, and the machines' ports for a request that names no machine.
   */
  readonly repos: RepoRegistry
  /** Shared by a person's scan and the background worker's connect scan. */
  readonly repoDiscovery: MachineRepoDiscovery
  /** Process one event window under the workspace's steward job hold. */
  /** One steward poll; the event id it consumed through, for the job's finish to advance to. */
  runStewardTick(): Promise<number | undefined>
  /** The write funnel the issue and message writes run through. */
  readonly funnel: WriteFunnel
  readonly issueArbitration: IssueAuthorityArbitration
  readonly issueCommands: IssueCommandDispatcher
  readonly messages: MessageDeliveryService
  readonly messageGate: MessageGate
  /**
   * The Concertmaster's writes and a teammate's check, on rows: the person's (`assign`,
   * `respond`, POD-8161) and the agent's (`say`, `ack`, `ask`, `update`, `resolve`, `retract`,
   * POD-8408). An opened ask's inbox notice is a worker reaction on its row (`ask-attention.ts`).
   */
  readonly concertmaster: Pick<
    ConcertmasterService,
    | 'assign'
    | 'respond'
    | 'teammate'
    | 'say'
    | 'ack'
    | 'ask'
    | 'update'
    | 'resolve'
    | 'retract'
    // A fact's receipt and its undo, on the Concertmaster's rows (POD-8190).
    | 'remembered'
    | 'undoRemembered'
  >
  /** The mail policy: the delivery's apply-time check and the gate's ceiling, one object. */
  readonly mailPolicy: PrincipalMailPolicyPorts
  readonly locks: LockService
  readonly lockCommands: LockCommandDispatcher
  readonly workflows: WorkflowService
  readonly automations: AutomationsService
  readonly approvals: ApprovalService
  readonly interactions: InteractionService
  readonly dockShells: DockShellService
  readonly effects: ApiEffects
  /**
   * `sessions.switchCredential` on rows (POD-8118, POD-8161): the credential, the conversation's
   * move and the restart in one transaction; the machine process runs the restart.
   */
  readonly credentialSwitch: Pick<CredentialSwitcher, 'switchCredential'>
  /** The request half of the host machine's setup (POD-8187). */
  readonly hostSetup: HostSetup
  /**
   * The fleet's update target: the self-hosted server's channel targets, which it reads from rows;
   * only the self-hosted server runs updates (POD-8160 option c; POD-8408).
   */
  readonly updateTarget: ApiUpdateTarget
}

/**
 * The api services: every member refuses a live part (`NotLive`), so a `LiveServices` member
 * (`live/live-services.ts`) assigned to one does not compile (`live/live-services.type-test.ts`).
 */
export type ApiServices = {
  readonly [K in keyof ApiServiceMembers]: NotLive<ApiServiceMembers[K]>
}

/** What the services are built on: the data composition's store, ledger and feed position. */
export interface ApiServiceParts {
  readonly store: SessionStore
  readonly ledger: LedgerComposition
  /** Where the workspace's feed stands: the write receipt's identity. */
  readonly serving: FeedPosition
  readonly now: () => number
  /** Whether this process serves the hub's writes (`process.role.hub`). */
  readonly servesHub: boolean
  /** The data composition's data-level notifications: a stored crash, a created issue. */
  readonly events: DataEvents
  /** The workspace's user files (artifacts, pending uploads, the transcript lake's parts). */
  readonly files: BlobStore
  /** Where the transcript lake keeps its parts; absent when the lake is off (POD-8163). */
  readonly transcriptLake?: TranscriptLakeStorage
  readonly capabilities: ServerCapabilities
  /** The process's client log ingestion: one per process, whatever number of workspaces. */
  readonly logIngest: LogIngestService
  readonly notificationPushers?: NotificationPushers
  /** This process's pipe to the link holders (POD-8030), for a query without a link here. */
  readonly machineQueryPipe?: {
    readonly holder: string
    readonly pipe: Pick<LinkHolderPipe, 'call' | 'privateTo' | 'holds'>
  }
  /** The server's own install, or null when it has no machine. */
  readonly hostMachine: SessionStore['hostMachine']
  /** The installation's id, which a host setup enrollment names; undefined: setup refuses. */
  readonly installationId: () => Promise<string | undefined>
  /** The hub's pairing codes for this workspace (`ServerProcess.pairingCodes`); absent: none. */
  readonly pairingCodes?: (
    store: Pick<SessionStore, 'machinePairingCodes' | 'workspaceId' | 'database'>,
    installationId: () => Promise<string | undefined>,
  ) => PairingCodes
  readonly memberCredentials?: MemberCredentials
  /** What the workspace's plan allows (POD-8439), asked at each check; absent: no limit. */
  readonly workspaceLimits?: WorkspaceLimitsOf
  /** Until when connected assistants stay signed in (POD-9279); absent: nobody can say. */
  readonly assistantSignIns?: SignInStatesOf
  /** The cloud control plane (POD-8516); absent or not `configured`: no cloud machines. */
  readonly cloud?: Pick<CloudRuntimeProvider, 'configured'> &
    Partial<Pick<CloudRuntimeProvider, 'capabilities'>>
  readonly githubApp?: boolean
  /** OpenAI's endpoints for the ChatGPT sign-in (tests pass a fake); absent: the global `fetch`. */
  readonly credentialProviderFetch?: FetchLike
  /** Bounded-wait seams of `podium mail` (tests). */
  readonly mailAwait?: { readonly pollMs?: number; readonly sleep?: (ms: number) => Promise<void> }
  /**
   * The process's update targets (POD-8192): `setup.setChannel` refreshes the fleet channel's
   * where the rollout runs, a self-hosted server, which holds them in its one process (POD-8160,
   * option c). Absent: nothing is refreshed.
   */
  readonly channelTargets?: Pick<ChannelTargets, 'refreshTarget'>
}

/** The registrations written against {@link ApiServices}: served by every process. */
export const API_SYNC_REGISTRATIONS = [
  'sessions.rename',
  'sessions.title',
  // A person's read mark and snooze, by row (POD-8157).
  'sessions.markRead',
  'sessions.markUnread',
  'snoozes.set',
  'snoozes.clear',
  'records.sessionUserState.edit',
  'records.sessionUserState.remove',
  // A session's lifecycle wish, by row (POD-8158); its remove (kill) too (POD-8066, POD-8190).
  'records.session.edit',
  'records.session.remove',
  // A session's columns, by row (POD-8156).
  'sessions.setArchived',
  'sessions.setWorkState',
  'sessions.setIssueId',
  'sessions.dismissOffer',
  // The agent's action offer, by row (POD-8156).
  'offer.set',
  'offer.clear',
] as const

/** No session is resident where these services read: the records come from rows. */
const NO_RESIDENT_SESSIONS: ReadonlyMap<SessionId, Session> = new Map<SessionId, Session>()

/**
 * Build a workspace's api services. The solo-install receipt boundary (`legacy-receipt.ts`) is
 * read once here, as the registry read it at its boot.
 */
export async function composeApiServices(parts: ApiServiceParts): Promise<ApiServices> {
  const { store, ledger, serving, now } = parts
  const writes = ledger.writes
  // Whether a machine's link row is still true, asked of the holder it names (POD-8158), and
  // before a machine list, of every other holder (POD-8162).
  const linkProbe = new LinkProbe({
    links: store.machineLinks,
    workspaceId: store.workspaceId,
    ...(parts.machineQueryPipe === undefined
      ? {}
      : { relay: { holder: parts.machineQueryPipe.holder, pipe: parts.machineQueryPipe.pipe } }),
  })
  // The machine writes (POD-8188): rows and the store's hooks, no daemon link.
  const pairing = parts.pairingCodes?.(store, parts.installationId)
  const machineWrites: MachineWriteHost = {
    deps: {
      store,
      userExists: async (userId) => (await store.users.get(userId)) !== undefined,
      compareMachineRecords: async (write, writer) =>
        await store.grants.machineRecordWrites.compare(write, writer),
      ...(pairing ? { pairing } : {}),
      ...(parts.workspaceLimits ? { workspaceLimits: parts.workspaceLimits } : {}),
    },
  }
  // The fleet's machines from rows (POD-8162): `machine_links` for who is connected; and
  // their writes, from rows (POD-8188).
  const machineRows = new MachineRows({
    store,
    hostMachine: parts.hostMachine,
    fleetUpdateChannel: async () => (await store.settings.resolve('updateChannel')).value,
    linkProbe,
  })
  const machineWriteAnswers: ApiMachineWrites = {
    shareMachine: async (id, grantee, verb, attribution) =>
      await machineWriteRows.shareMachine(machineWrites, id, grantee, verb, attribution),
    unshareMachine: async (id, grantee, verb, owner, context) =>
      await machineWriteRows.unshareMachine(machineWrites, id, grantee, verb, owner, context),
    transferMachineOwnership: async (id, newOwner, actor, context) =>
      await transferMachineOwnership(machineWrites, id, newOwner, actor, context),
    adoptMachine: async (id, newOwner, actor, context) =>
      await adoptMachine(machineWrites, id, newOwner, actor, context),
    supersedeMachine: async (id, replacementId, actor, context) =>
      await supersedeMachine(machineWrites, id, replacementId, actor, context),
    // A revoked machine's commands end in the revoking transaction (POD-7688), from the rows;
    // its connections close in the process that holds them, on the local refresh of its row.
    revokeMachine: async (id, opts = {}) =>
      await machineWriteRows.revokeMachine(machineWrites, id, {
        ...(opts.attribution ? { attribution: opts.attribution } : {}),
        onRevoked: async (machineId) => await endCommandsOfDeletedMachine(store, machineId, now()),
      }),
    changeAssignment: async (id, assignment, requestId) =>
      await machineWriteRows.changeAssignment(machineWrites, id, assignment, requestId),
    renameMachine: async (id, name, writer) =>
      await machineWriteRows.renameMachine(machineWrites, id, name, writer),
    setUpdateChannel: async (id, channel, writer) =>
      await machineWriteRows.setUpdateChannel(machineWrites, id, channel, writer),
    mintPairingCode: async (grant) => await machineWriteRows.mintPairingCode(machineWrites, grant),
    mintReplacementPairingCode: async (id, grant, byAdmin) =>
      await machineWriteRows.mintReplacementPairingCode(machineWrites, id, grant, byAdmin),
    mintClientRegistrationCode: async (request, actor) =>
      await mintClientRegistrationCode(machineWrites, request, actor),
    ownerAuthzGeneration: async (owner) =>
      await machineWriteRows.ownerAuthzGeneration(machineWrites, owner),
    pairing,
  }
  const machines: ApiMachines = Object.assign(machineRows, machineWriteAnswers)
  const legacyReceiptOwner = await store.settings.retiredSoloMemberId()
  const legacyReceiptCutoff = await store.settings.legacyMutationReceiptCutoff(now())
  // Its unit is this workspace's write transaction: `apply` reads the receipt inside it, under
  // the workspace write lock, so the order of two deliveries comes from the database and not
  // from a process (POD-8100).
  const mutations = new MutationLedger(store.sync, now, async (fn) => await store.transact(fn))
  const syncWrite = new SyncWriteEntry({
    workspaceId: store.workspaceId,
    registry: new SyncWriteRegistry(),
    mutations,
    legacyFallback: (id, human) =>
      legacyMutationFallback(id, human, { owner: legacyReceiptOwner, before: legacyReceiptCutoff }),
    unitOfWork: async (fn) => await store.transact(fn),
    afterCommit: (step, label) => store.effect(step, label),
    spanOpen,
    writer: (mutationId) => ledger.writes.sync(mutationId),
    // THE RECEIPT (ADR 12 D2 step 8): the persisted feed identity and the change-log head, read
    // after the call's commit, so the head covers every row the call wrote.
    receipt: async (): Promise<WriteReceipt> => {
      const identity = await serving.identity()
      return { feedId: identity.feedId, epoch: identity.epoch, seq: await ledger.ledger.cursor() }
    },
  })
  const featureEnabled = async (id: Parameters<typeof isFeatureEnabled>[0]) =>
    isFeatureEnabled(id, await store.settings.getSettings())
  // A Concertmaster is a marked session's row, behind the `concertmaster` feature: the check
  // `ConcertmasterService.isConcertmaster` makes, from the row (POD-8187).
  const isConcertmaster = async (sessionId: SessionId): Promise<boolean> =>
    (await featureEnabled('concertmaster')) &&
    (await store.sessions.getSession(sessionId))?.concertmaster === true
  const records = new SessionRecords({ store, sessions: NO_RESIDENT_SESSIONS })
  // The saved readings (POD-8050), read only: no process's own link is consulted; a value is
  // live while its machine's `machine_links` row names a holder.
  const savedReadings = new SavedReadings({
    repository: store.savedReadings,
    links: { linkedHere: () => false, holder: undefined },
    publish: () => {},
  })
  // THE session reads of request code (POD-8162): rows, satellites and saved readings only.
  const sessionRecords = new SessionRowReads({
    records,
    store,
    // Read-only: no process's own link is consulted, a value is live while its machine's
    // `machine_links` row names a holder.
    readings: savedReadings,
  })
  const sessionRows = new SessionRows(store)
  // A session's columns by row (POD-8156). The participant record and the mail a park fails are
  // the issue and message services', built below.
  const sessionColumns = new SessionColumnWrites({
    rows: sessionRows,
    park: {
      store,
      now,
      failMessagesToRemovedSessions: async (scope, sessionIds, opts) =>
        await messages.failMessagesToRemovedSessions(scope, sessionIds, opts),
    },
    recordParticipation: async (writer, issueId, user, via) =>
      await issues.attention.recordParticipation(writer, issueId, user, via),
  })
  // WHO A CAPABILITY IS, FROM ROWS (POD-8187): the checks the registry's sessions run, with no
  // session resident, so every answer is the parked session's.
  const issueAccess = new DurableIssueAccessIndex(store.issues, store.grants, store.repos)
  const sessionPrincipals = new SessionPrincipals({
    store,
    records,
    residents: NO_RESIDENT_SESSIONS,
    issueForCwd: async ({ cwd, machineId }) => await issueAccess.issueForCwd(cwd, machineId),
  })
  // A trusted read for a person (`SessionView.principalForTrustedUser`): their role, from rows.
  const principalForTrustedUser = async (userId: UserId) => {
    const role = await store.users.roleOf(userId)
    if (!role)
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: `refused: no active account for session-state user ${userId}`,
      })
    return userCommandPrincipal(store.workspaceId, userId, role)
  }
  const sessionReaderFor = async (userId: UserId) =>
    sessionStatePrincipalFor(await principalForTrustedUser(userId))
  const principalForCapability = capabilityPrincipalResolver(
    store.workspaceId,
    store.sessions,
    store.users,
  )
  const workflowCallerForCapability = async (
    capability: import('@podium/model').Capability,
    overrideScope?: boolean,
  ): Promise<import('./modules/workflows/service').WorkflowCaller> => {
    const principal = await principalForCapability(capability)
    const human = onBehalfOfUser(principal)
    const role = human === null ? undefined : await store.users.roleOf(human)
    return {
      actor: capability.actorSessionId
        ? { kind: 'session', id: capability.actorSessionId }
        : { kind: 'operator', id: null },
      capability,
      principal,
      onBehalfOf: human,
      ...(role === 'admin' ? { protectedWrite: true } : {}),
      ...(overrideScope ? { overrideScope: true } : {}),
    }
  }
  const machineOwnership = async () => await ownershipSnapshotFromMachines(machines)

  // ---- machine queries: this process's link when it holds one, else its link holder ----
  // API requests ask for members too: check their stored access before relaying.
  const relayedQueries = memberMachineQueriesFromStore(store, parts.machineQueryPipe)
  let liveQueries: Pick<MachineQueryService, 'ask' | 'act' | 'readHolder'> | undefined
  const machineQueries: ApiMachineQueries = {
    ask: ((...args: Parameters<MachineQueryService['ask']>) =>
      (liveQueries ?? relayedQueries).ask(...args)) as MachineQueryService['ask'],
    act: ((...args: Parameters<MachineQueryService['act']>) =>
      (liveQueries ?? relayedQueries).act(...args)) as MachineQueryService['act'],
    readHolder: ((...args: Parameters<MachineQueryService['readHolder']>) =>
      (liveQueries ?? relayedQueries).readHolder(...args)) as MachineQueryService['readHolder'],
    bindLive: (live) => {
      liveQueries = live
    },
    release: () => {
      liveQueries = undefined
    },
  }

  // ---- the members that read and write rows only ----
  const settings = new SettingsService(store.settings, store.secrets, {
    // The append-only settings trail (POD-421).
    audit: { repo: store.settingsAudit, now: () => new Date(now()).toISOString() },
    now,
  })
  const layout = new LayoutService({ layout: store.layout })
  // THE NOTICE INBOX (POD-6881, spec §13): the one way into a person's inbox.
  const notices = new NoticeService({
    notices: store.notices,
    now: () => new Date(now()).toISOString(),
  })
  // WHAT FOLLOWS A RENEWAL (POD-8361): rows only. The notices it resolves are the server's own
  // writes, set off by a plain command (a renew, a ChatGPT sign-in again).
  const credentialRenewal = composeCredentialRenewal({
    store,
    now,
    notices: {
      resolve: async (key) => await asSystemWrite(async () => await notices.resolveNotices(key)),
    },
  })
  // A CREDENTIAL AS A REQUEST CHANGES IT (POD-8190): rows, the provider's check and machine
  // commands. Its notices are the server's own writes, set off by a plain command; no session
  // port: what a running session does is the machine process's health service.
  const providerFetch: FetchLike =
    parts.credentialProviderFetch ?? workspaceFetch(parts.capabilities.mode)
  const credentialHealth: RequestCredentialHealth = new CredentialHealth({
    store,
    placements: new Placements({ store, now }),
    durableStops: new DurableStops({ store, now }),
    notices: {
      emit: async (notice) => await asSystemWrite(async () => await notices.emitNotice(notice)),
      resolve: async (key) => await asSystemWrite(async () => await notices.resolveNotices(key)),
    },
    now,
    fetch: providerFetch,
  })
  const personMemory = new PersonMemoryService({
    facts: store.personMemory,
    sessions: store.sessions,
    now,
    // The person's memory switch and budget (POD-7746): personal over instance.
    settingsOf: async (owner) => await memorySettingsOf(store.settings, owner),
  })
  const cloudMachines = new CloudMachineService({
    store,
    cloudConfigured: parts.cloud?.configured === true,
    offers: parts.cloud?.capabilities,
    hosted: parts.capabilities.mode === 'hosted',
    workspaceLimits: parts.workspaceLimits,
    now,
  })
  const sandboxes = new SandboxPlacement({ store, cloudMachines })
  const memoryPrompt = new MemoryPrompt({
    memory: personMemory,
    isConcertmaster,
    settings: async (owner) => await memorySettingsOf(store.settings, owner),
  })
  const agentProfiles = new AgentProfileService({
    store: store.agentProfiles,
    now: () => new Date(now()).toISOString(),
    listMachines: async () => await machines.listMachines(),
    machineNames: async () =>
      new Map((await store.machines.listMachines()).map((m) => [m.id as string, m.name])),
    requireRunnable: async ({ machineId, cwd, agentKind }) => {
      await machines.resolveMachineForAgent(machineId ?? undefined, cwd, agentKind as AgentKind)
    },
    roleOf: async (userId) => await store.users.roleOf(userId),
  })
  const assistantConnections = new AssistantConnectionService({
    store,
    now,
    ...(parts.assistantSignIns ? { signIns: parts.assistantSignIns } : {}),
  })
  // The transcript lake's reads, rows and parts, in every process (POD-8163); its mirror is the
  // machine process's.
  const lakeReads = transcriptLakeReadsOf(store, parts.transcriptLake)
  const memory = new MemoryService({
    store,
    now,
    ledger: writes.system('conversations.discovery'),
    lake: lakeReads,
  })
  // ---- a session's conversation, from the store (POD-9056); its context, asked of its machine
  // Whether this process holds a machine's link: installed by a machine process (POD-8158).
  const sessionRecordLive = new SessionRecordLiveSlot()
  const transcripts = new SessionTranscripts({
    store,
    canReadSession: async (reader, sessionId) => await memory.canReadSession(reader, sessionId),
    older: new OlderOnMachineReads({ store, files: parts.files, queries: machineQueries }),
  })
  const transcriptReads = new SessionTranscriptReads({
    sessions: store.sessions,
    events: store.events,
    watermarks: store.readWatermarks,
    transcripts,
    now: () => new Date(now()).toISOString(),
  })
  const contextReads = new SessionContextReads({ store, queries: machineQueries })
  const costs = new CostService(store, machineQueries)
  const sessionHistory: SessionHistoryReads = {
    concurrency: async () => await readAgentConcurrencyHistory(store.events, now()),
    phases: async (sessionIds) => await readSessionActivityHistory(store.events, sessionIds, now()),
  }
  const hosts = new HostsService({ queries: machineQueries })
  // A stored client crash is a data event (for a plugin's analytics, `installation.ts`).
  const logs = new WorkspaceLogIngest(parts.logIngest, store.workspaceId, (event) =>
    parts.events.emit('client.crashed', event),
  )
  const clientLogLevels = new ClientLogLevels(store)
  const fleetLogLevels = new FleetLogLevelDirector({
    store,
    settingChanged: async (machineId) =>
      await nudgeMachine(store, machineId, MACHINE_SETTINGS_NUDGE),
  })
  const uploadBytes = storedByteUploads(
    store.workspaceId,
    store.database.workspaceLifecycle,
    parts.workspaceLimits,
  )
  const issueArtifacts = new IssueArtifactStore({
    uploadBytes,
    files: parts.files,
    deletions: blobDeletionsFor(store, parts.files),
    uploads: store.artifactUploads,
    rpc: {
      // A machine query from rows (POD-8194): the root's machine when the snapshot names none.
      readSlice: async (target, offset, length) => {
        const machineId = target.machineId ?? (await assetRootMachine(store, target.root))
        if (machineId === undefined) {
          return { ok: false, error: 'root is not a known repository path' }
        }
        return await readAssetSlice(
          { queries: machineQueries, store },
          { machineId, root: target.root, path: target.path },
          offset,
          length,
        )
      },
      // The snapshot's folder walk asks `file.list` the same way (POD-8079).
      listDir: async (input) => {
        const path = input.path ?? input.root
        const machineId = input.machineId ?? (await assetRootMachine(store, input.root))
        if (machineId === undefined) {
          return { ok: false, path, entries: [], error: 'root is not a known repository path' }
        }
        return await listMachineDir(
          { queries: machineQueries, store },
          { machineId, root: input.root, path },
        )
      },
    },
  })
  const pendingUploads = new PendingUploadStore({
    uploadBytes,
    files: parts.files,
    deletions: blobDeletionsFor(store, parts.files),
    records: store.pendingUploads,
  })
  const hostSetup = new HostSetup({
    store,
    hostMachine: parts.hostMachine,
    installationId: parts.installationId,
    ...(parts.memberCredentials ? { memberCredentials: parts.memberCredentials } : {}),
  })

  // ---- effects: created and read here, run by the machine process ----
  // An effect kind's request half: the static table (POD-8161), the same in every process. No
  // executor is read here; the machine process's runner runs the record.
  const kindContext = (): EffectKindContext => ({
    store,
    services: servicesNow(),
    servesHub: parts.servesHub,
  })
  const published = withDeclaredPublication(effectPublication(SERVED_EFFECT_KINDS))
  const createEffectInUnit = async (
    writer: Pick<LedgerWriter, 'commit'>,
    effect: NewEffectInUnit,
  ): Promise<EffectRow> => {
    const kind = effectKinds.get(effect.kind)
    if (kind === undefined) throw new Error(`effects: no effect kind ${effect.kind}`)
    const at = now()
    const insert = async (scope: WriteScope) =>
      await store.effects.insert(
        scope,
        {
          id: effect.id,
          kind: effect.kind,
          target: effect.target,
          input: kind.input.parse(effect.input),
          deadlineAt: effectDeadlineAt(at, kind.deadlineMs),
          createdBy: effect.createdBy,
          actor: effect.actor,
        },
        at,
      )
    return (await writer.commit({ write: insert })).result
  }
  const effects: ApiEffects = {
    get: async (id) => await store.effects.get(id),
    awaitSettled: async (id, timeoutMs, signal) =>
      await awaitEffectSettled(
        {
          repo: store.effects,
          localRefresh: (await import('./modules/local-refresh')).localRefreshOf(store),
        },
        id,
        timeoutMs,
        signal,
      ),
    newestOnTarget: async (kind, target, phase) =>
      await store.effects.newestOnTarget(kind, target, phase),
    createInUnit: async (writer, effect) => await createEffectInUnit(writer, effect),
    // A record's target is resolved from rows: the kind's request half reads the api services.
    commandRecords: {
      wait: async (principal, input, signal) =>
        await waitForRecord(commandRecordDeps(), principal, input, signal),
      list: async (principal, input) =>
        await listCommandRecords(commandRecordDeps(), principal, input),
    },
  }
  const commandRecordDeps = (): CommandRecordReadDeps => ({
    store,
    services: () => services,
    published,
    effectKinds,
    kindContext,
  })

  // ---- issues ----
  // THE write funnel (modules/funnel): authorize → repo write → change append.
  const funnel = new WriteFunnel({
    workspaceId: store.workspaceId,
    authority: ledger.ledger.authority,
  })
  const issueArbitration = new IssueAuthorityArbitration(writes.system('issues.server'))
  const readRepo = createGitReader(machineQueries, (cwd) => resolveGitMachine(store, cwd))
  // Late-bound: the messages service is composed below.
  type NoticeReassignment = (writer: MessageWriter, facts: ReassignmentFacts) => Promise<void>
  let noticeReassignment: NoticeReassignment | undefined
  const issues = IssueService.compose({
    store,
    // MENTIONS IN COMMENTS (POD-6881): matched against the active members.
    commentMentions: new CommentMentions({
      activeMembers: async () =>
        (await store.users.list()).map((user) => ({
          id: asUserId(user.id),
          displayName: user.displayName,
        })),
      readersOf: async (_issueId, users) => [...users],
      emitNotice: async (i) => await notices.emitNotice(i),
      resolveNotices: async (key) => await notices.resolveNotices(key),
    }),
    artifacts: issueArtifacts,
    pendingUploads,
    // The issue service's session reads, from rows (POD-8162).
    readSessionFacts: async () => await sessionRecords.facts(),
    readSessionSeatFacts: async (query) => await sessionRecords.seatFacts(query),
    readSessionFactsById: async (sessionId) => await sessionRecords.factsById(sessionId),
    readSessionFactsByIssue: async (worktreePath, issueId) =>
      await sessionRecords.factsByIssue(worktreePath, issueId),
    readSessionFactsByIssues: async (list) => await sessionRecords.factsByIssues(list),
    sessionById: async (sessionId) => await sessionRecords.byId(sessionId),
    // A read handed to a person carries only the sessions THEY may read (POD-6285); the
    // reader's principal is a row read (POD-8187).
    listSessionsForIssue: async (worktreePath, issueId, forUser) =>
      await sessionRecords.listForIssue(
        worktreePath,
        issueId,
        forUser ? await sessionReaderFor(forUser) : undefined,
      ),
    sessionsById: async (sessionIds, forUser) =>
      await sessionRecords.byIds(sessionIds, forUser ? await sessionReaderFor(forUser) : undefined),
    machineName: async (machineId) =>
      (await store.machines.getMachine(machineId))?.name ?? machineId,
    connectedMachines: async () => await machines.connectedSet(),
    sandboxes,
    getSettings: async (forUser) =>
      forUser ? await store.settings.getSettingsFor(forUser) : await store.settings.getSettings(),
    // AN ISSUE'S SESSION IS A LAUNCH RECORD (POD-8400), written in the start's or add-session's
    // own transaction with the issue: the machine process runs it, in no process the request.
    spawnSession: async (o) => {
      if (o.model === undefined || o.effort === undefined || o.machineId === undefined)
        throw new Error('an issue session names its machine, model and effort')
      // The start refuses, with the issue untouched, a machine that runs no terminal for the
      // agent: the launch would fail on it (the machine row, as the launch reads it).
      if (o.agentKind && o.agentKind !== 'shell')
        await requestedTerminalDriver(store, o.machineId, o.agentKind as AgentKind)
      const spawned = await spawnThroughLaunchRecord(effects, writes.system('issues.server'), {
        ...(o.sessionId ? { sessionId: o.sessionId } : {}),
        ownerUserId: o.ownerUserId ?? (await soleMemberFor(store.users, 'an issue session')),
        cwd: o.cwd,
        ...(o.agentKind ? { agentKind: o.agentKind } : {}),
        ...(o.issueId ? { issueId: o.issueId } : {}),
        model: o.model,
        effort: o.effort,
        ...(o.forceUnknownModel ? { forceUnknownModel: true } : {}),
        ...(o.initialPrompt ? { initialPrompt: o.initialPrompt } : {}),
        ...(o.attachments?.length ? { attachments: o.attachments } : {}),
        ...(o.spawnedBy ? { spawnedBy: o.spawnedBy } : {}),
        machineId: o.machineId,
        ...(o.agentProfileId ? { agentProfileId: o.agentProfileId } : {}),
        ...(o.credentialId !== undefined ? { credentialId: o.credentialId } : {}),
        issueSession: {
          // The issue resolved both, a deliberate `auto` included.
          launchSelection: {
            model: o.model,
            effort: o.effort,
            forced: o.forceUnknownModel === true,
          },
          ...(o.workFolder ? { workFolder: o.workFolder } : {}),
          ...(o.issueWorktree ? { issueWorktree: o.issueWorktree } : {}),
          ...(o.clone ? { clone: { ...o.clone, cwdSuffix: [...o.clone.cwdSuffix] } } : {}),
          ...(o.transfer
            ? { transfer: { ...o.transfer, candidates: [...o.transfer.candidates] } }
            : {}),
          ...(o.ownBranch ? { ownBranch: o.ownBranch } : {}),
        },
      })
      return {
        sessionId: spawned.sessionId,
        machine: (await store.machines.getMachine(o.machineId))?.name ?? o.machineId,
      }
    },
    agentProfiles,
    // One machine query answers an issue's whole git state (POD-7677).
    gitState: async (target, machineId, at) => {
      const answer = await machineQueries.ask(
        MACHINE_QUERY_KINDS.gitState,
        machineId ?? (await resolveGitMachine(store, target.cwd)),
        { target: gitProbeTargetToWire(target), now: at },
      )
      if (!answer.ok || !answer.state)
        throw new Error(answer.error ?? 'The machine could not read the git state.')
      return answer.state
    },
    readRepo,
    resolveMachine: async (requested, cwd) => {
      try {
        return await machines.resolveMachine(requested, cwd)
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'PRECONDITION_FAILED')
          return undefined
        throw error
      }
    },
    requireIssueHomeMachine: async (machineId) =>
      await machines.requireRepoHostStructure(machineId),
    findRepoOnMachine: async (repoPath, machineId) =>
      await findRepoOnMachine(store.repos, repoPath, machineId),
    // An issue's member sessions from their rows (POD-8156): no session object in any process.
    issueMemberRows: async (worktreePath, issueId) =>
      (await records.issueMembers(worktreePath, issueId, 'issueMemberRows')).map((record) => {
        const actsFor = record.delegation?.onBehalfOf ?? record.createdBy?.onBehalfOf
        return {
          sessionId: record.sessionId,
          ...(record.issueId ? { issueId: record.issueId } : {}),
          status: record.status,
          archived: record.archived === true,
          hasOffer: record.offer !== undefined,
          ...(actsFor ? { actsFor } : {}),
        }
      }),
    // A session's issue is a request column: its row is the truth (POD-8156).
    readSessionIssueId: async (sessionId) => {
      const row = await store.sessions.getSession(sessionId)
      return row && !row.deletedAt ? (row.issueId ?? null) : null
    },
    // A session's columns by row, in the issue write's transaction (POD-8156).
    setSessionIssueId: async (writer, sessionId, issueId) =>
      await sessionColumns.setIssue(writer, sessionId, issueId),
    setSessionArchived: async (writer, sessionId, archived) => {
      await sessionColumns.setArchived(writer, sessionId, archived)
    },
    // An archived issue's stopped sessions take no more mail (POD-9031).
    endIssueMail: async (writer, issueId) => await issueSessionRows.endIssueMail(writer, issueId),
    clearSessionOffer: async (writer, sessionId) =>
      await sessionColumns.clearOffer(writer, sessionId),
    // A worktree the server created or removed (an issue start, a handoff import, POD-821) asks
    // the machine to look now: a machine query, through this process's link or its holder.
    onWorktreesChanged: (_repoPath, machineId) => {
      void (async () => {
        const id = machineId ? asMachineId(machineId) : await machines.defaultMachine()
        await machineQueries.ask(MACHINE_QUERY_KINDS.machineRefresh, id, { what: ['checkouts'] })
      })().catch((err: unknown) => log.warn('checkout refresh failed', { err }))
    },
    funnel,
    ledger: issueArbitration.ledger,
    // A command's own writer gets the same revision arbitration (POD-6594).
    arbitrate: (writer) => issueArbitration.wrap(writer),
    // A created issue is a data event (for a plugin's analytics, `installation.ts`).
    onIssueCreated: (event) => parts.events.emit('issue.created', event),
    // A closed issue parks the closer's sessions, by row in the close's transaction (POD-8156).
    onIssueClosed: async ({ writer, ...input }) =>
      await issueSessionRows.stopClosedIssue(writer, input),
    // Save the notices with the reassignment. A failed notice rolls back only its savepoint.
    onIssueReassigned: async (writer, facts_) => {
      try {
        await store.transact(async () => await noticeReassignment?.(writer, facts_))
      } catch (err) {
        log.warn('reassignment notices failed', { err, issueId: facts_.issueId })
      }
    },
  })

  // ---- the repository registry (POD-8196): rows, the machine queries and the machine ports ----
  const repos = new RepoRegistry({
    store,
    repoWrites: issues.reports.store,
    machineQueries,
    readRepo,
    machines,
  })

  // A discovered or healed repo and its record commit together (POD-6769).
  const commitRepo = async <T>(write: () => Promise<T>) =>
    await asSystemWrite(
      async () =>
        await issues.reports.store.commitRepoWrite(writes.system('repos.registry'), write),
    )
  const repoDiscovery = new MachineRepoDiscovery({
    listRepos: async () => await store.repos.listRepos(),
    addRepo: async (path, machineId, originUrl) => {
      await commitRepo(async () => await store.repos.addRepo(path, machineId, originUrl))
    },
    removeRepo: async (path, machineId) =>
      await commitRepo(async () => await store.repos.removeRepo(path, machineId)),
    // A missing directory can heal a move (POD-1498). A lost link cannot.
    pathExists: async (path, machineId, signal) => {
      try {
        await machineQueries.ask(
          MACHINE_QUERY_KINDS.dirBrowse,
          machineId,
          { path },
          signal ? { signal } : undefined,
        )
        return true
      } catch (error) {
        if (isMachineQueryRefused(error) && error.reason === 'failed') return false
        throw error
      }
    },
    scanRepos: async (roots, opts, machineId, signal) =>
      await scanCheckouts(
        machineQueries,
        machineId,
        { roots, ...opts },
        signal ? { signal } : undefined,
      ),
    machineNames: async (ids) => await machines.machineNames(ids),
    log: (message) => repoDiscoveryLog.info(message),
  })

  // ---- the mail policy, one object for the delivery and the gate ----
  const liveSessionOwner = async (sessionId: SessionId) =>
    (await sessionRecords.ownershipOf(sessionId, 'mailSessionRef'))?.ownerUserId
  const mailCeiling = (principal: CommandPrincipal): HumanCeiling => {
    const userId = onBehalfOfUser(principal)
    return {
      canSee: async (ref) => {
        if (principal.kind === 'system') return true
        if (userId === null) return false
        if (ref.kind === 'issue')
          return ledger.feedVisibility.mayReadIssue(userId, asIssueId(ref.id))
        if (ref.kind === 'session') {
          return mayReachPrivate(userId, {
            id: ref.id,
            owner: await liveSessionOwner(asSessionId(ref.id)),
          })
        }
        return false
      },
    }
  }
  // A reply an outside assistant sent, asked again wherever it is delivered (POD-9278).
  const replyCheck = connectionReplyCheck({ connections: assistantConnections, issues, store })
  bindReplyCheck(store, replyCheck)
  const mailPolicy = principalMailPolicy({
    connectionAtApply: async (message) => await replyMessageDecision(replyCheck, message),
    principalForCapability,
    principalForMessage: async (message) => {
      // A system row is re-checked by the delivery job itself (POD-7483 review F8).
      if (message.fromKind === 'system')
        return systemPrincipal(store.workspaceId, 'message-delivery')
      if (message.fromSession) {
        try {
          return await principalForCapability(
            await sessionPrincipals.capabilityForSession(message.fromSession),
          )
        } catch {
          return undefined
        }
      }
      if (!message.attribution?.onBehalfOf) return undefined
      const userId = asUserId(message.attribution?.onBehalfOf)
      const role = await store.users.roleOf(userId)
      return role ? userCommandPrincipal(store.workspaceId, userId, role) : undefined
    },
    ceilingFor: (principal) => mailCeiling(principal),
    policyFor: async (principal) => {
      const ownership = await machineOwnership()
      const connected = await machines.connectedSet()
      return {
        ceiling: mailCeiling(principal),
        machines: {
          // Rule 46: every grant-dependent machine check reads through the pass's snapshot.
          mayUse: (machineId) =>
            principal.kind === 'system' ||
            checkMachineUse(principal, machineId, ownership) === undefined,
          isReachable: (machineId) => connected.has(machineId),
        },
      }
    },
  })

  // ---- messages ----
  // A session's turn, on rows (POD-8372, POD-8383). Late-bound: the hand-off is the messages
  // service's own, composed next.
  const turns: TurnRowParts = {
    store,
    columns: sessionColumns,
    handingOn: async (writer, messageId, sessionId) =>
      await messages.onQueuedInputHandingOn(writer, messageId, sessionId),
    chatUploadOwner: async (issueId, uploadId) =>
      await issues.crud.chatUploadOwner(issueId, uploadId),
    // A parked agent's wake (POD-8383): the sender check the machine's `SessionAuthz` makes, on
    // rows, and the senders told when it cannot happen.
    authz: {
      principals: sessionPrincipals,
      records,
      issueAccess,
      sessionById: async (sessionId) => await sessionRecords.byId(sessionId),
      machines,
      store,
    },
    onWakeUnavailable: async (sessionId, reason) =>
      await messages.onWakeUnavailable(sessionId, reason),
    now,
  }
  const messages: MessageDeliveryService = new MessageDeliveryService({
    soleActiveMember: async () => {
      const sole = await store.users.soleActiveMember()
      return sole ? asUserId(sole.id) : undefined
    },
    // RECOVERY: rows stored before per-message attribution were the first admin's.
    legacyRowOwner: () => firstAdminMemberId(store),
    authorizeAtApply: mailPolicy.authorizeAtApply,
    placementAtWake: mailPolicy.placementAtWake,
    messageContext: new MessageContextRegistry(),
    messages: store.messages,
    notificationFacts: store.notificationFacts,
    events: store.events,
    transact: store.transact.bind(store),
    issues,
    sessions: {
      sessionById: async (sessionId) => await sessionRecords.byId(sessionId),
      listSessionsForIssue: async (worktreePath, issueId) =>
        await sessionRecords.listForIssue(worktreePath, issueId),
      readSessionFactsByIssue: async (worktreePath, issueId) =>
        await sessionRecords.factsByIssue(worktreePath, issueId),
      readSessionFactsByWorktree: async (worktreePath) =>
        await sessionRecords.factsByWorktree(worktreePath),
      // A queued message taken back, from its rows (POD-8408): withdrawn here while no machine
      // holds it, else a `session.retract` asks the machine (POD-8062).
      retractQueuedMessage: async (sessionId, sourceMessageId, writer) =>
        await retractTurnOnRows(
          {
            store,
            now,
            withdrawn: async (messageId) =>
              await messages.onQueuedInputWithdrawn(messageId, writer),
          },
          sessionId,
          sourceMessageId,
        ),
      // A message read in the inbox takes its queued copy with it (POD-9031).
      withdrawReadMessage: async (sessionId, sourceMessageId) =>
        await withdrawReadTurnOnRows({ store, now }, sessionId, sourceMessageId),
      // The queue's rows, read in any process (POD-8372).
      queuedMessagePosition: async (sessionId, sourceMessageId) =>
        await queuedMessagePosition(store.sync, sessionId, sourceMessageId),
      hasQueuedMessage: async (sessionId, sourceMessageId) =>
        (await queuedMessagePosition(store.sync, sessionId, sourceMessageId)) !== undefined,
      // Every turn is a queued row and its `session.deliver`, from the row (POD-8372), a parked
      // session's with the `session.run` that wakes it, a shell's typed into its terminal by the
      // machine (POD-8383). The plain verbs are the same send with no receipt to reconcile.
      admitTurn: async (via, input, onReceipt) =>
        await sendTurnOnRows(turns, via, input, onReceipt),
      receiptSend: async (via, input, onReceipt) =>
        await sendTurnOnRows(turns, via, input, onReceipt),
      sendText: async (input) => await sendTurnOnRows(turns, 'now', input),
      queueText: async (input) => await sendTurnOnRows(turns, 'queue', input),
      interruptText: async (input) => await sendTurnOnRows(turns, 'interrupt', input),
    },
    mirrorIssueMail: async (row) =>
      await funnel.run({ write: async () => await store.issues.addIssueMessage(row) }),
    // The READING session's owner marks it read (POD-6291), never the first admin.
    mirrorMarkIssueMailRead: async (issueId, ids, reader) =>
      await funnel.run({
        write: async () =>
          await store.issues.markIssueMessagesRead(
            reader ? ((await store.sessions.getSession(reader))?.ownerUserId ?? null) : null,
            issueId,
            ids,
            new Date().toISOString(),
          ),
      }),
    writers: {
      daemon: writes.system('messages.daemon'),
      delivery: writes.system('messages.delivery'),
    },
    // A wake's spawn is a `session.launch` record on rows (POD-8388): any process creates it.
    spawnOnWake: makeSpawnOnWake({
      issues,
      launch: async (writer, spawn) => await spawnThroughLaunchRecord(effects, writer, spawn),
    }),
    // Cross-machine provenance [POD-658]: the sender's machine, from its row.
    machineName: async (id) => (await store.machines.getMachine(id))?.name ?? id,
    programVersion: async (sessionId, program) => {
      const session = await sessionRecords.factsById(sessionId)
      if (!session) return undefined
      const machine = await store.machines.getMachine(session.machineId)
      return machine?.harnessVersions?.find((report) => report.harness === program)?.version
    },
    now: () => new Date(now()).toISOString(),
  })
  // Both people hear about a reassignment in their own inbox (POD-6287).
  noticeReassignment = async (writer, reassignment) => {
    const names = new Map<UserId, string>()
    for (const id of [reassignment.from, reassignment.to, reassignment.by]) {
      names.set(id, (await store.users.get(id))?.displayName ?? id)
    }
    for (const notice of reassignmentNotices(reassignment, (id) => names.get(id) ?? id)) {
      try {
        await store.transact(
          async () => await messages.sendInTransaction(writer, notice.sender, notice.input),
        )
      } catch (err) {
        log.warn('reassignment notice not delivered', {
          err,
          issueId: reassignment.issueId,
          recipient: notice.recipient,
        })
      }
    }
  }

  // ---- locks ----
  // A lock holder's session, running or parked: its row (POD-8187: no session is resident here).
  const lockSessionRow = async (sessionId: string) =>
    await sessionRecords.ownershipOf(asSessionId(sessionId), 'lock')
  const sessionWorkspace = async (sessionId: SessionId): Promise<string | null> => {
    // LockSessionKey may be a sentinel; miss → null (no co-location key).
    const s = await lockSessionRow(sessionId)
    if (!s || s.status === 'exited' || !s.cwd) return null
    return s.cwd
  }
  const locks = new LockService({
    locks: store.locks,
    transact: async (fn) => await store.transact(fn),
    // NOT THROUGH THE AUTHORITY (POD-6419): a lease is server-local and publishes no change.
    funnel: {
      run: async (op) => {
        await op.authorize?.()
        return await op.write()
      },
    },
    now,
    resolveRepoId: async (repoPath) => await store.repos.resolveRepoIdForPath(repoPath),
    // HOLDER liveness: does the row still exist? A hibernated holder keeps its lease.
    sessionAlive: async (sessionId) => {
      const s = await lockSessionRow(sessionId)
      return !!s && s.status !== 'exited'
    },
    // WAITER liveness: can it take a grant? Its row's status, read in the lock's transaction
    // (POD-8187): the machine process writes a session's status to its row.
    sessionRunning: async (sessionId) => {
      const s = await lockSessionRow(sessionId)
      return !!s && s.status !== 'exited' && s.status !== 'hibernated'
    },
    sessionWorkspace,
    // Grant/steal notices are messages to the holder's issue (POD-4846); best-effort.
    sendMail: async (issueId, from, body) => {
      try {
        await store.transact(
          async () =>
            await asSystemWrite(
              async () =>
                await systemIssueNoticeInTransaction(
                  messages,
                  writes.system('messages.server'),
                  from,
                )(issueId, body),
            ),
        )
      } catch {}
    },
    appendEvent: async (e) => {
      await store.events.appendEvent(e)
    },
  })
  const lockCommands = new LockCommandDispatcher({
    workspaceId: store.workspaceId,
    locks,
    issues,
    sessionWorkspace,
    operatorLocks: parts.capabilities.operatorLocks,
  })

  // ---- workflows ----
  const workflowSession = async (sessionId: SessionId) => {
    const s = await sessionRecords.ownershipOf(sessionId, 'workflows')
    return s
      ? {
          sessionId: s.sessionId,
          cwd: s.cwd,
          ...(s.issueId ? { issueId: s.issueId } : {}),
          agentKind: s.agentKind,
          machineId: s.machineId,
          status: s.status,
        }
      : undefined
  }
  const workflows = new WorkflowService(
    {
      store: store.workflows,
      now: () => new Date(now()).toISOString(),
      sessionReach: (caller) => ({
        reachable: async (ids) =>
          await ownedSessionIds(
            store.sessions,
            caller.principal ? onBehalfOfUser(caller.principal) : null,
            ids,
          ),
      }),
      readableTaskRefs: async (caller, refs) => {
        const unique = [...new Set(refs)]
        if (unique.length === 0) return new Set()
        const [issues, sessions] = await Promise.all([
          store.issues.getIssues(unique),
          ownedSessionIds(
            store.sessions,
            caller.principal ? onBehalfOfUser(caller.principal) : null,
            unique.map(asSessionId),
          ),
        ])
        return new Set([...issues.keys(), ...sessions])
      },
      // The caller's own session, from its row (POD-8187): a calling agent runs, so its row's
      // status is not exited; the check reads the row as it reads a parked session.
      session: async (sessionId) => {
        const s = await workflowSession(sessionId)
        if (!s || s.status === 'exited' || s.status === 'hibernated') return undefined
        const { status: _status, ...info } = s
        return info
      },
      // Any session, running or parked (POD-6160).
      readSession: async (sessionId) => {
        const s = await workflowSession(sessionId)
        if (!s) return undefined
        const { status: _status, ...info } = s
        return info
      },
      issue: async (issueId) => {
        const issue = await issues.reports?.getMeta(issueId)
        return issue ? { worktreePath: issue.worktreePath } : undefined
      },
      repoIdForPath: async (path) => await store.repos.resolveRepoIdForPath(path),
      agentProfile: async (ref) => await agentProfiles.find(ref),
      changes: writes.system('feed.workflows'),
      // Saved in the checkpoint's transaction, in a savepoint of its own (POD-8188): a notice
      // that cannot be saved is logged and leaves the checkpoint applied, as before. Inside a
      // command it is the command's write, on its writer; the server's own only outside one.
      notifyCoordinator: async (sessionId, text, writer) => {
        try {
          await store.transact(
            async () =>
              await messages.sendInTransaction(
                writer ?? writes.system('messages.server'),
                { kind: 'system', name: 'workflow' },
                {
                  to: { kind: 'session', id: sessionId },
                  body: text,
                  kind: 'notification',
                  urgency: 'fyi',
                  lifecycle: 'wait',
                },
              ),
          )
        } catch (err) {
          log.warn('workflow coordinator notice not saved', { err, sessionId })
        }
      },
    },
    {
      // RESOLVED IN FRONT OF THE DECISION, NOT INSIDE IT (POD-3221 ruling on rule 51 case 2):
      // durable reads, handed back as a plain synchronous view; absence is denial.
      resolveOwnership: async (entities) => {
        const owners = new Map<string, string | null>()
        const grants = new Set<string>()
        const key = (entity: { kind: string; id: string }) => `${entity.kind}\u0000${entity.id}`
        for (const entity of entities) {
          const entityKey = key(entity)
          if (owners.has(entityKey)) continue
          owners.set(entityKey, await store.workflows.ownerOf(entity.kind, entity.id))
          for (const grant of await store.grants.loadForResource(entity.kind, entity.id)) {
            grants.add(`${grant.grantee}\u0000${entityKey}\u0000${grant.verb}`)
          }
        }
        return {
          ownerOf: (entity) => owners.get(key(entity)) ?? null,
          hasGrant: (user, entity, verb) => grants.has(`${user}\u0000${key(entity)}\u0000${verb}`),
        }
      },
      machinesFor: async (workflowPrincipal) => {
        let principal: CommandPrincipal | undefined
        if (workflowPrincipal.onBehalfOf === null) {
          const connected = await machines.connectedSet()
          return {
            mayUse: () => false,
            isReachable: (machineId: MachineId) => connected.has(machineId),
          }
        }
        if (workflowPrincipal.actor.startsWith('session:')) {
          const sessionId = asSessionId(workflowPrincipal.actor.slice('session:'.length))
          try {
            principal = await principalForCapability(
              await sessionPrincipals.capabilityForSession(sessionId),
            )
          } catch {
            principal = undefined
          }
        } else {
          const userId = asUserId(workflowPrincipal.onBehalfOf)
          const role = await store.users.roleOf(userId)
          principal = role ? userCommandPrincipal(store.workspaceId, userId, role) : undefined
        }
        const ownership = await machineOwnership()
        const connected = await machines.connectedSet()
        return {
          mayUse: (machineId: MachineId) =>
            principal !== undefined &&
            checkMachineUse(principal, machineId, ownership) === undefined,
          isReachable: (machineId: MachineId) => connected.has(machineId),
        }
      },
      ledger: {
        recall: async (key) => await store.sync.getAppliedMutation(asMutationId(key)),
        record: async (key, result) =>
          await store.sync.recordAppliedMutation(asMutationId(key), 'workflows', result, now()),
      },
    },
  )

  // ---- the session read toolkit (`sessions.status`, `resolve`, the agents' reads) ----
  // Rows only (POD-8162): select on facts, wire only the survivors [POD-3857].
  const readToolkit = new SessionReadToolkit({
    readSessionFactsByIds: async (ids) => await sessionRecords.factsByIds(ids),
    readSessionFactsByIdPrefix: async (prefix) => await sessionRecords.factsByIdPrefix(prefix),
    readSessionFactsByBirthRef: async (ref) => await sessionRecords.factsByBirthRef(ref),
    readSessionFactsByIssue: async (worktreePath, issueId) =>
      await sessionRecords.factsByIssue(worktreePath, issueId),
    readSessionFactsSpawnedBy: async (parentIds) => await sessionRecords.factsSpawnedBy(parentIds),
    liveBusy: async (sessionIds) => {
      const readings = await savedReadings.readSavedReadings('session.activity', sessionIds)
      return new Set(
        [...readings]
          .filter(([, reading]) => reading.state === 'live' && reading.value.busy)
          .map(([id]) => asSessionId(id)),
      )
    },
    sessionById: async (sessionId) => await sessionRecords.byId(sessionId),
    sessionsById: async (sessionIds) => await sessionRecords.byIds(sessionIds),
    issues,
    messages,
    sessionRefs: async (sessions) => await readSessionRefs(store, sessions),
    machineName: async (machineId) => await machines.machineName(machineId),
    connectedMachines: async () => await machines.connectedSet(),
    events: store.events,
    readRepo: async (op, cwd, machineId) => await readRepo(op, cwd, undefined, machineId),
    now: () => new Date(now()).toISOString(),
  })

  // ---- the mail command surface ----
  // Its writes and spawn records go through these services (POD-8187): read per call, because
  // the services object is assembled below.
  let assembled: ApiServices | undefined
  const servicesNow = (): ApiServices => {
    if (assembled === undefined) throw new Error('the api services are not assembled yet')
    return assembled
  }
  // ---- the Concertmaster (POD-7211), on rows (POD-8161) ----
  // A person's mark and response, and a teammate's check: rows and a message, in any process.
  // An agent's own conversation writes (`say`, `ask`, ...) are still the machine process's
  // (POD-8062): an opened ask raises its person's attention there (`asked`).
  const concertmasterSession = async (sessionId: SessionId) => {
    const row = await store.sessions.getSession(sessionId)
    return row === undefined
      ? undefined
      : {
          concertmaster: row.concertmaster === true,
          agentKind: row.agentKind,
          deleted: Boolean(row.deletedAt),
        }
  }
  // ---- a Concertmaster's desktop (POD-7526), from rows (POD-8123) ----
  // Who may act is read from rows here; the action is the live control kind `desktop.act`, sent
  // once over this process's link or the relay; the picture is the link holder's `desktop.frame`.
  const desktop = new DesktopService({
    enabled: async () => await featureEnabled('concertmaster'),
    isConcertmaster: async (sessionId) =>
      (await store.sessions.getSession(sessionId))?.concertmaster === true,
    live: async (sessionId) => {
      const row = await store.sessions.getSession(sessionId)
      if (!row || row.deletedAt || (row.status !== 'live' && row.status !== 'starting')) {
        return undefined
      }
      return {
        sessionId,
        machineId: row.machineId,
        ...(row.cwd ? { cwd: row.cwd } : {}),
        ...(row.ownerUserId ? { person: desktopPersonKey(row.ownerUserId) } : {}),
      }
    },
    act: async (machineId, request) =>
      await machineQueries.act(MACHINE_QUERY_KINDS.desktopAct, machineId, request),
    picture: async (session) => {
      try {
        const { frame } = await machineQueries.readHolder(DESKTOP_FRAME_READ, session.machineId, {
          sessionId: session.sessionId,
        })
        return frame ?? undefined
      } catch (error) {
        if (isMachineQueryRefused(error)) return undefined
        throw error
      }
    },
  })
  const concertmaster = new ConcertmasterService({
    entries: store.concertmaster,
    enabled: async () => await featureEnabled('concertmaster'),
    now,
    mint: () => randomUUID().slice(0, 8),
    session: concertmasterSession,
    setMark: async (writer, sessionId, on) =>
      await sessionColumns.setConcertmaster(writer, sessionId, on),
    send: async (writer, from, input) => await messages.send(writer, from, input),
    message: async (id) => await messages.message(id),
    // Its person's zone (POD-7719): the owner's own preference row.
    timeZone: async (sessionId) => {
      const owner = (await store.sessions.getSession(sessionId))?.ownerUserId
      if (!owner) return undefined
      const zone = await store.settings.preferenceFor(asUserId(owner), 'timeZone')
      return typeof zone === 'string' ? zone : undefined
    },
    memory: async (sessionId) => await memoryPrompt.forMarkedSession(sessionId),
    memoryOfCreator: async (sessionId) => await memoryPrompt.forPersonOf(sessionId),
  })
  const messageGate = new MessageGate(
    {
      workspaceId: store.workspaceId,
      messages,
      issues,
      sessionById: async (sessionId) => await sessionRecords.byId(sessionId),
      principalFor: async (capability) => await sessionPrincipals.principalFor(capability),
      connectedMachines: async () => await machines.connectedSet(),
      isSandbox: async (machineId) => await sandboxes.isSandbox(machineId),
      // A session's mail is its own owner's (POD-6284): the row, not its task.
      sessionOwnerUserId: async (sessionId) =>
        (await store.sessions.getSession(sessionId))?.ownerUserId,
      messageRecords: async (userId, ids, transcriptSessionId) =>
        await readMessageRecords(
          { messages: store.messages, sessions: store.sessions, queued: store.sync },
          userId,
          ids,
          transcriptSessionId,
        ),
      mutations,
      // The credential a spawn names, for its owner (POD-8161: rows).
      launchCredential: async (ref, owner) =>
        await credentialIdForRef(store, { ref, actingUserId: owner }),
      // A spawn outside the entry point is the same record (POD-8161): the machine process runs it.
      spawnSession: async (o) =>
        await spawnThroughLaunchRecord(effects, writes.system('messages.server'), o),
      // A Concertmaster's lasting teammate (POD-7720), checked and briefed from rows (POD-8161),
      // refused in the mail command's own words.
      concertmasterTeammate: async (creatorSessionId, input) => {
        try {
          return await concertmaster.teammate(creatorSessionId, input)
        } catch (error) {
          if (error instanceof ConcertmasterRefusal)
            throw new MailRefusal(error.kind, error.message)
          throw error
        }
      },
      findAgentProfile: async (ref) => await agentProfiles.find(ref),
      resolveWorkflowStepLaunch: async ({ caller, cwd, ...step }) => {
        const pinned = await workflows.agentProfileForStep({
          ...step,
          ...(caller
            ? {
                caller: await workflowCallerForCapability(caller.capability, caller.overrideScope),
              }
            : {}),
        })
        if (!pinned) return null
        const launch = await agentProfiles.launch({ profileId: pinned.id, pinned, fields: {}, cwd })
        return {
          profile: { id: pinned.id, name: pinned.name },
          agentKind: launch.agentKind,
          model: launch.model,
          effort: launch.effort,
          machineId: launch.machineId,
        }
      },
      // mail.spawnAgent --new: inside the mail command, with its writer.
      createIssue: async (writer, o) => await issues.crud.create(writer, { ...o, startNow: false }),
      appendEvent: async (e) => {
        await store.events.appendEvent(e)
      },
      now: () => new Date(now()).toISOString(),
      ...(parts.mailAwait?.pollMs !== undefined ? { awaitPollMs: parts.mailAwait.pollMs } : {}),
      ...(parts.mailAwait?.sleep ? { sleep: parts.mailAwait.sleep } : {}),
      // `awaitAgent` re-reads its rows at each change of the workspace's log, from any process
      // (POD-8164).
      changes: (listener) => store.database.wakeUps.subscribe(store.workspaceId, listener),
      sessionNow: async (sessionId) => (await savedReadings.sessionNow([sessionId])).get(sessionId),
      agentStateChanged: (sessionId, listener) => {
        const name = savedReadingName('session.agentState', sessionId)
        return store.database.wakeUps.subscribeSavedReadings(store.workspaceId, (names) => {
          // No names: the transport reconnected, and any value may have changed.
          if (names === undefined || names.includes(name)) listener()
        })
      },
      // Parent-await consume-on-ack (POD-917/POD-923).
      retireNotificationFact: async (factKey, target) => {
        await store.notificationFacts.retire(factKey, target, new Date(now()).toISOString())
      },
      // The mail writes go through the sync write entry point (POD-6525).
      syncWrite: () => syncWrite,
      // An agent's spawn is a `session.launch` record its write creates (POD-6525).
      spawnRecord: {
        create: async (writer, principal, launch) =>
          await createSpawnLaunchInUnit(effects, writer, principal, launch),
      },
    },
    mailPolicy.gateOptions,
  )

  // ---- automations ----
  const automations = new AutomationsService({
    store: store.automations,
    place: (principal, path, kind) => placeAutomation(store, machines, principal, path, kind),
    transact: (write) => store.transact(write),
    ledger: writes.system('automations.schedule'),
    // Save the first run now, even when nobody holds the machine's link. Its first turn
    // uses the same message hand-on as any other spawn, in the start's commit.
    spawnSession: async ({ prompt, ...o }) => {
      const sessionId = asSessionId(randomUUID())
      const spawner = serverSessionSpawn(store, ledger, o.machineId, {
        now,
        ownerMayUseMachine: (owner, machineId) => memberMayUseMachine(store, owner, machineId),
        recordIssueParticipation: (writer, issueId, user, via) =>
          issues.attention.recordParticipation(writer, issueId, user, via),
      })
      return await spawner.spawn({
        ...o,
        sessionId,
        origin: { kind: 'spawn' },
        bindingMachineAccess: 'allowed',
        createdBy: createdByForBinding({ kind: 'user', userId: o.ownerUserId }, o.ownerUserId),
        ...(o.agentKind === 'shell'
          ? {}
          : {
              requestedDriverId: await requestedTerminalDriver(store, o.machineId, o.agentKind),
            }),
        withStart: async () => {
          const messageId = await recordAutomationLaunchPrompt(
            { messages, writer: writes.system('automations.schedule') },
            { ...prompt, ownerUserId: o.ownerUserId, sessionId },
          )
          const refused = await messages.handOnToSpawned(messageId, sessionId)
          if (refused !== undefined) throw new Error(refused)
        },
      })
    },
    deliverPrompt: automationPromptSender({
      messages,
      writer: writes.system('automations.schedule'),
      sessionById: async (sessionId) => await sessionRecords.byId(sessionId),
    }),
    createIssue: async (o) => {
      // The occurrence is one database transaction. Use the saved branch defaults here
      // so issue creation never probes a repository while holding the workspace write.
      const repoId = await store.repos.resolveIssueRepoId(o.repoPath, o.machineId)
      const issue = await issues.crud.create(writes.system('automations.schedule'), {
        ...o,
        parentBranch: await defaultParentBranch({ store }, repoId, o.repoPath, o.machineId),
        startNow: false,
        origin: 'agent',
        audience: 'human',
      })
      await issues.crud.update(writes.system('automations.schedule'), issue.id, {
        stage: 'in_progress',
      })
      return { id: issue.id }
    },
    liveSessionIds: async (previous) => {
      if (!previous) return new Set((await sessionRecords.factsOfRunning()).map((s) => s.sessionId))
      const row = await store.sessions.getSession(previous)
      return new Set(row && !row.deletedAt && isRunningStatus(row.status) ? [previous] : [])
    },
    principalForOwner: async (ownerUserId) => {
      const role = await store.users.roleOf(ownerUserId)
      return role ? userCommandPrincipal(store.workspaceId, ownerUserId, role) : undefined
    },
    mayResume: async (principal, sessionId) => {
      const session = await store.sessions.getSession(sessionId)
      return (
        !!session &&
        !session.deletedAt &&
        checkMachineUse(principal, session.machineId, await machineOwnership()) === undefined
      )
    },
    // An automation runs only into its owner's own sessions (POD-6284).
    sessionOwnerUserId: async (sessionId) =>
      (await store.sessions.getSession(sessionId))?.ownerUserId,
    now: () => new Date(now()),
  })

  // ---- approvals ----
  const approvals = new ApprovalService({
    effects: store.effects,
    store,
    nowMs: now,
    sessionOwnerUserId: async (sessionId) =>
      (await store.sessions.getSession(sessionId))?.ownerUserId,
    personActive: async (userId) => {
      const user = await store.users.get(userId)
      return user !== undefined && user !== null && !user.disabledAt
    },
    opPermission: {
      machineVerb: async (principal, machineId, verb) =>
        checkMachineVerb(principal, machineId, await machineOwnership(), verb) === undefined,
      workflowWrite: async (principal, revisionId) =>
        principal.kind !== 'system' &&
        (await workflows.targetRefusal(
          await workflowCallerForCapability(principal.capability),
          'publish',
          { revisionId },
        )) === undefined,
      sessionOwner: async (sessionId) => (await store.sessions.getSession(sessionId))?.ownerUserId,
    },
    personPrincipal: async (userId) => {
      const user = await store.users.get(userId)
      if (!user || user.disabledAt) return undefined
      return userCommandPrincipal(store.workspaceId, asUserId(user.id), user.role)
    },
    activeAdmins: async () =>
      [...(await store.users.activeAdminIds())].map((id) =>
        userCommandPrincipal(store.workspaceId, asUserId(id), 'admin'),
      ),
    sessionIssueId: async (sessionId) => {
      const s = await sessionRecords.byId(sessionId)
      return s ? (s.issueId ?? (await issues.reports.issueForCwd(s.cwd))) : null
    },
    issueInfo: async (issueId) => {
      const row = await issues.reports.getMeta(issueId)
      if (!row) return null
      const prefix = await store.repos.prefixForPath(row.repoPath)
      return {
        seq: row.seq,
        title: row.title,
        displayRef: prefix ? formatIssueRef(prefix, row.seq) : `#${row.seq}`,
      }
    },
    machineName: async (machineId) => (await store.machines.getMachine(machineId))?.name,
    notifyIssue: async (issueId, body, writer = writes.system('messages.server')) => {
      await store.transact(
        async () =>
          await systemIssueNoticeInTransaction(messages, writer, 'approval-broker')(issueId, body),
      )
    },
    executeServerOp: async (op, sessionId) => {
      const caller = await workflowCallerForCapability(
        await sessionPrincipals.capabilityForSession(sessionId),
      )
      if (op.kind === 'workflow-publish') {
        const revision = await workflows.execute(
          caller,
          'publish',
          { revisionId: op.revisionId },
          { writer: writes.system('approvals.execute') },
        )
        return `published workflow revision ${revision.id}`
      }
      if (op.kind === 'workflow-set-default') {
        const binding = await workflows.assign(
          caller,
          workflowAssignInput.parse({
            targetKind: op.targetKind,
            targetId: op.targetId,
            revisionId: op.revisionId,
          }),
          writes.system('approvals.execute'),
        )
        return `set ${binding.targetKind} workflow default to revision ${binding.revisionId}`
      }
      if (op.kind === 'automation-schedule') {
        const existingSessionId =
          op.target.kind === 'current'
            ? sessionId
            : op.target.kind === 'session'
              ? op.target.sessionId
              : null
        const existing =
          existingSessionId === null ? null : await sessionRecords.byId(existingSessionId)
        if (existingSessionId !== null && !existing) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: `unknown target session: ${existingSessionId}`,
          })
        }
        const fresh = op.target.kind === 'fresh' ? op.target : null
        const principal = await sessionPrincipals.principalFor(
          await sessionPrincipals.capabilityForSession(sessionId),
        )
        const settingsFor = await store.settings.getSettingsFor(
          onBehalfOfUser(principal) ?? (await soleMemberFor(store.users, 'a scheduled automation')),
        )
        const spawnDefaults = resolveSpawnDefaults(settingsFor, {
          agentKind: existing?.agentKind ?? fresh?.agentKind,
        })
        const selection = resolveLaunchSelection({
          agentKind: spawnDefaults.agentKind,
          explicit: { model: fresh?.model ?? 'auto', effort: fresh?.effort ?? 'auto' },
          settings: settingsFor,
          catalog: null,
        })
        const scheduled = await automations.create(
          writes.system('approvals.execute'),
          {
            name: op.name,
            scheduleKind: 'once',
            cron: null,
            runAt: op.runAt,
            targetSessionId: existingSessionId,
            repoPath: existing?.cwd ?? fresh?.repoPath ?? null,
            agentKind: spawnDefaults.agentKind,
            model: fresh?.model === 'auto' ? 'auto' : selection.model,
            effort: fresh?.effort === 'auto' ? 'auto' : selection.effort,
            prompt: op.prompt,
            enabled: true,
            sessionMode: existingSessionId === null ? 'fresh' : 'resume',
          },
          principal,
        )
        return `scheduled one-off automation ${scheduled.id} for ${scheduled.runAt}`
      }
      return null
    },
    logEvent: async (kind, issueId, payload) => {
      try {
        await store.events.appendEvent({
          ts: new Date().toISOString(),
          kind,
          subject: issueId ?? 'approvals',
          payload,
        })
      } catch {}
    },
  })

  // ---- an issue's sessions, by row (POD-8156) ----
  const issueSessionRows = new IssueSessionRows({
    workspaceId: store.workspaceId,
    store,
    issues,
    records,
    now,
    failMessagesToRemovedSessions: async (scope, sessionIds, opts) =>
      await messages.failMessagesToRemovedSessions(scope, sessionIds, opts),
    // The mail of an ended issue's stopped sessions (POD-9031).
    endMailOfStoppedSessions: async (scope, sessionIds, end, leftToMachine, mayHaveArrived) =>
      await messages.endMailOfStoppedSessions(
        scope,
        sessionIds,
        end,
        leftToMachine,
        mayHaveArrived,
      ),
    arbitrate: (writer) => issueArbitration.wrap(writer),
  })
  // One transaction around an attach: the new issue, its edge, the session's row, the cleanup.
  const issueAttach = new IssueAttachOrchestrator({
    transact: async (work) => await store.transact(work),
    ownerOf: async (id) => (await records.ownershipOf(id, 'issue-attach'))?.ownerUserId,
    attention: issues.attention,
  })

  // ---- the issue command dispatcher ----
  const issueCommands = new IssueCommandDispatcher({
    workspaceId: store.workspaceId,
    // An effect record's run writes as the issue service's own work (POD-6603).
    effectRunWriter: writes.system('issues.server'),
    // Git actions, work and artifacts as effect records, through these services (POD-8187).
    gitEffects: issueGitEffectPort({ services: servicesNow }),
    syncWrite: () => syncWrite,
    workEffects: issueWorkEffectPort({ services: servicesNow, store }),
    artifactEffects: issueArtifactEffectPort({
      services: servicesNow,
      record: async (id) => await store.effects.get(id),
    }),
    arbitration: issueArbitration,
    // The issue's sessions by row (POD-8156): attach, delete, restore and stop.
    attachSession: async (caller, input) => await issueAttach.execute(caller, input),
    issues,
    deleteIssue: async (writer, id, by) => await issueSessionRows.deleteIssue(writer, id, by),
    restoreIssue: async (writer, id) => await issueSessionRows.restoreIssue(writer, id),
    mutations,
    sessionById: async (sessionId) => await sessionRecords.byId(sessionId),
    // Relayed and MCP capabilities, resolved in this store (POD-7558), from rows (POD-8187).
    principalFor: async (capability) => await sessionPrincipals.principalFor(capability),
    connectedMachines: async () => await machines.connectedSet(),
    listSessionsForIssue: async (worktreePath, issueId, forUser) =>
      await sessionRecords.listForIssue(
        worktreePath,
        issueId,
        forUser ? await sessionReaderFor(forUser) : undefined,
      ),
    executionFacts: {
      rows: async (ids) => await readIssues(store.issues, ids),
      store: { grants: store.grants, sessions: store.sessions, savedReadings: store.savedReadings },
    },
    mailVisibleIds: async (capability, ids) => await messageGate.visibleMailIds(capability, ids),
    // Starting work in a task's worktree needs `use` there (POD-6296, Q4).
    machineStanding: async (principal, machineId) => {
      const ownership = await machineOwnership()
      const row = ownership.rowFor(machineId)
      return {
        use: checkMachineUse(principal, machineId, ownership) === undefined,
        custodian: row ? machineCustodian(row.grants) : null,
        name: row?.name || machineId,
      }
    },
    repoPaths: async () => await store.repos.listRepoPaths(),
    inferRepoFromPath: async (path) => inferRepoFromRoots(await store.repos.listRepoPaths(), path),
    sendMessage: async (writer, from, input) => await messages.send(writer, from, input),
    mailHandOnOf: async (messageId) => await messages.handOnOf(messageId),
    // Answering an agent's question is driving it (design §2.3, POD-6283): only the session's
    // own human may, read from rows (POD-8187). The delivery is the live session's: the
    // `session.answer` record's run hands it over (`forEffectRun`, POD-8167).
    mayAnswerSession: async (caller, sessionId) =>
      await sessionPrincipals.mayReachSession(caller.capability, sessionId),
    isConcertmaster,
    stopIssueSessions: async (writer, input) => await issueSessionRows.stopIssue(writer, input),
  })

  // ---- interactions ----
  const interactions = new InteractionService({
    store: store.interactions,
    // A sign-in ask on a session that runs on a credential names it (§7).
    loginProviderForSession: async (sessionId) => {
      const credentialId = (await sessionRecords.byId(sessionId))?.credentialId
      if (!credentialId) return undefined
      const label = (await store.credentials.get(credentialId))?.label
      return label ? `The credential "${label}"` : undefined
    },
    // The session's row, read first in the write transaction that decides (POD-8108).
    ...storedSessionDeps(store),
    now: () => new Date(now()).toISOString(),
    driverFamilyForSession: async (sessionId) =>
      (await sessionRecords.byId(sessionId))?.driverFamily,
    causalFailuresOwned: async (sessionId) => {
      const checkpoint = await store.events.runtimeEventCheckpoint(sessionId)
      // A failed turn is a closed one: an open turn owns no failure, though one of the daemon
      // before it may stand in the log under the same number (POD-9567).
      if (!checkpoint || checkpoint.closedTurnEpoch !== checkpoint.turnEpoch) return false
      return await store.events.hasCausalTurnFailure(sessionId, checkpoint.turnEpoch)
    },
    // The store's own items, past recorded thinking (POD-9052, POD-9056).
    readTranscript: conversationReader(storedTranscriptReader(store.chatItems)),
    policyPrincipal: () => SYSTEM_INBOX_PRINCIPAL,
    // A driver's answer is the machine command `session.answer`, created with the claim
    // (POD-8064): rows only, so this process serves it whoever holds the machine's link.
    transact: async (work) => await store.transact(work),
    driverAnswers: {
      machineOf: async (sessionId) => await answerMachineOf(store, sessionId),
      order: async (input) => {
        const sessionId = input.row.sessionId
        await orderAnswerCommand(store, { ...input, now: now() })
        // What a send into the session writes: a PERSON answering moves past its offer.
        await recordInboxSendOnRows(turns, writes.system('interactions.answer'), sessionId, {
          attribution: input.principal.attribution,
          kind: 'answer',
          clearOffer: input.principal.kind === 'user',
        })
      },
    },
  })

  // ---- the dock's shells ----
  const dockShells = new DockShellService({
    dockShells: store.dockShells,
    sessions: {
      sessionById: async (sessionId) => {
        const view = await sessionRecords.byId(sessionId)
        if (view !== undefined) return view
        const launch = await store.effects.newestOnTarget(
          SESSION_LAUNCH_KIND,
          { kind: 'session', id: sessionId },
          'active',
        )
        return launch === undefined
          ? undefined
          : { sessionId, agentKind: 'shell', archived: false, status: 'starting' }
      },
      createShell: async ({ writer, sessionId, cwd, ownerUserId, machineId, actor }) => {
        await createEffectInUnit(writer, {
          id: mintDeviceId('eff_'),
          kind: SESSION_LAUNCH_KIND,
          target: { kind: 'session', id: sessionId },
          input: { agentKind: 'shell', cwd, ...(machineId ? { machineId } : {}) },
          createdBy: ownerUserId,
          actor: actor ?? ownerUserId,
        })
        return { sessionId }
      },
      // The replaced shell's archive, by row in the claim's transaction (POD-8156).
      archiveSession: async (writer, sessionId) => {
        await sessionColumns.setArchived(writer, sessionId, true)
      },
    },
  })

  const services: ApiServiceMembers = {
    sessionRows,
    sessionColumns,
    issueSessions: issueSessionRows,
    sessionRecords,
    readToolkit,
    sessionUserState: new SessionUserState({ store, now }),
    lifecycleWishes: new LifecycleWishes({
      store,
      syncWrite,
      linkProbe,
      linkedHere: (machineId) => sessionRecordLive.linkedHere(machineId),
    }),
    sessionRecordLive,
    linkProbe,
    sessionPrincipals,
    mutations,
    syncWrite,
    // A machine's name is its row's; every other answer reads the daemon links.
    machines,
    machineQueries,
    desktop,
    transcripts,
    transcriptReads,
    contextReads,
    sessionHistory,
    settings,
    layout,
    notices,
    agentProfiles,
    assistantConnections,
    assistantAlerts: new AssistantAlertService(store),
    personMemory,
    cloudMachines,
    cloudSettings: (user) =>
      cloudSettings(
        {
          cloud: parts.cloud,
          githubApp: parts.githubApp ?? false,
          workspaceLimits: parts.workspaceLimits,
          isAdmin: async (id) => (await store.users.roleOf(id)) === 'admin',
        },
        user,
      ),
    sandboxes,
    memoryPrompt,
    memory,
    costs,
    hosts,
    logs,
    clientLogLevels,
    fleetLogLevels,
    issueArtifacts,
    pendingUploads,
    shellImageUploads: shellImageUploads({
      store,
      submit: async (principal, input) => await syncWrite.submitDetailed(input, principal, 'trpc'),
    }),
    issues,
    repos,
    repoDiscovery,
    runStewardTick: async () => {
      // Read the running fleet at most once in this event window. The next
      // window takes a fresh snapshot, even in a long-lived data composition.
      let running: ReturnType<typeof sessionRecords.factsOfRunning> | undefined
      const writer = writes.system('steward')
      const steward = new StewardService({
        writer,
        principal: systemPrincipal(store.workspaceId, 'steward'),
        store: store.events,
        facts: store.notificationFacts,
        messages: store.messages,
        issues,
        readRunningFacts: () => (running ??= sessionRecords.factsOfRunning()),
        readSessionFactsByIds: async (ids) => await sessionRecords.factsByIds(ids),
        sessionById: async (id) => await sessionRecords.byId(id),
        sessionOwner: liveSessionOwner,
        sendNotice: stewardNoticeSender(messages, writer),
        notify: async (ownerUserId, notice) => {
          const delivery = new NotificationDelivery(
            { getSettings: () => store.settings.getSettingsFor(ownerUserId) },
            parts.notificationPushers ?? DEFAULT_NOTIFICATION_PUSHERS,
          )
          await delivery.notifyExternal(notice, ownerUserId)
        },
        getSettings: async () => await store.settings.getSettings(),
        messaging: {
          // Finish the fallback before advancing the cursor and releasing the store.
          ackFallback: async (sessionId, outcome, notificationFact) => {
            if ((await messages.settleNotifiable(sessionId)).length === 0) return
            const meta = await sessionRecords.byId(sessionId)
            const issueId = meta
              ? (meta.issueId ?? (await issues.reports.issueForCwd(meta.cwd)))
              : null
            const issue = issueId ? await issues.reports.getMeta(issueId) : null
            let lastCommit: string | undefined
            if (meta) {
              try {
                const r = await readRepo('log', meta.cwd, undefined, meta.machineId)
                if (r.ok) lastCommit = r.output.split('\n')[0]
              } catch {}
            }
            await messages.systemAckFallback(writer, sessionId, {
              outcome,
              notificationFact,
              ...(issue ? { issueSeq: issue.seq, issueStage: issue.stage } : {}),
              ...(lastCommit ? { lastCommit } : {}),
              ...(meta?.workflowStepId ? { workflowStepId: meta.workflowStepId } : {}),
            })
          },
        },
      })
      return await steward.tick({ owner: 'job', limit: STEWARD_EVENT_LIMIT })
    },
    funnel,
    issueArbitration,
    issueCommands,
    messages,
    messageGate,
    concertmaster,
    mailPolicy,
    locks,
    lockCommands,
    workflows,
    automations,
    approvals,
    interactions,
    dockShells,
    effects,
    credentialSwitch: {
      switchCredential: async (input, actorUserId) =>
        await switchSessionCredential(
          { store, writer: writes.system('sessions.lifecycle') },
          input,
          actorUserId,
        ),
    },
    hostSetup,
    updateTarget: {
      // Only where the rollout runs: a self-hosted server (POD-8160, option c; POD-8408). A hosted
      // installation saves a channel (its workspace's, a machine's pin) and refreshes nothing.
      refreshTarget: async (channel) =>
        parts.capabilities.serverUpdates
          ? await parts.channelTargets?.refreshTarget(channel)
          : undefined,
    },
    credentialRenewal,
    credentialHealth,
    chatgptRevoker: {
      revoke: async (credentialId) => await revokeChatgptGrant(store, providerFetch, credentialId),
    },
    nativeLogin: new NativeLoginService({
      store,
      ledger,
      machines,
      now,
      // The rule `codex-machine.ts` states once, over the machine rows (rule 18, rule 46).
      authorizerFor: async (ownerUserId) =>
        await codexAuthorizerFor(
          { workspaceId: store.workspaceId, users: store.users, machines },
          ownerUserId,
          'start login',
        ),
      cwdForMachine: async (machineId) => (await store.repos.listRepoPaths(machineId))[0] ?? '/',
      custodianOf: async (machineId) => await store.machines.custodian(machineId),
    }),
    // A machine is online when a server process holds its link: `machine_links` (POD-8027).
    loginPropagation: new LoginPropagationService({ store, now }),
    chatgptSignIn: composeChatgptSignIn({
      store,
      now,
      fetch: providerFetch,
      // A sign-in again to an existing credential: the provider issued the tokens.
      afterRenew: async (record) =>
        await credentialRenewal.afterRenew(record, { providerChecked: true }),
    }),
  }
  assembled = services
  registerRename(syncWrite.registry, services)
  registerSessionTitle(syncWrite.registry, services)
  registerSessionUserStateCommands(syncWrite.registry, services)
  registerSessionUserStateRecord(syncWrite.registry, services)
  registerSessionLifecycleRecord(syncWrite.registry, {
    store,
    services,
    // Kill (POD-8066): rows and the saved `session.remove` command, in any process (POD-8190).
    kill: async (writer, sessionId) =>
      await killSessionRows(
        {
          store,
          now,
          failMessagesToRemovedSessions: async (scope, sessionIds, opts) =>
            await messages.failMessagesToRemovedSessions(scope, sessionIds, opts),
        },
        writer,
        { sessionId },
      ),
    linkProbe,
  })
  registerSessionColumnCommands(syncWrite.registry, services)
  registerOfferCommands(syncWrite.registry, { services: () => services, isConcertmaster })
  // EVERY SYNCED WRITE, FAMILY BY FAMILY (ADR 12 D2, POD-8187): registered here, so every
  // process that serves the workspace has them. A family reads the services and the rows only.
  const syncFamilyDeps = {
    services: () => services,
    store: () => store,
    roleOf: async (user: UserId) => await store.users.roleOf(user),
  }
  registerOutboxCommands(syncWrite.registry, syncFamilyDeps)
  registerFamilyCommands(syncWrite.registry, {
    ...syncFamilyDeps,
    fleet: {
      repos: () => services.repos,
      machines: () => services.machines,
      store: () => store,
      servesHub: () => parts.servesHub,
    },
  })
  // The generic create, edit and remove of every declared synced kind (ADR 12 D3, POD-6391).
  registerRecordCommands(syncWrite.registry, {
    store: () => store,
    services: () => services,
    kindContext,
  })
  registerEffectCommands(syncWrite.registry, {
    uploadBytes,
    repo: store.effects,
    effectKinds,
    kindContext,
    now: parts.now,
    store,
    services: () => services,
    // A request's staged command files (POD-8060) go to the workspace's file storage.
    files: parts.files,
  })
  return services
}
