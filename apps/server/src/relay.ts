import './modules/checkouts/setting'
import './modules/git/queries'
import './modules/checkouts/query'
import { randomUUID } from 'node:crypto'
import type { BlobStore } from '@podium/blob-store'
import { LocalBlobStorage } from '@podium/blob-store/local'
import { ISSUE_SYSTEM_POINTER } from '@podium/harness/metadata'
import type { OneTimeCodeOperations } from '@podium/identity'
import type {
  Attribution,
  EffectTarget,
  IssueId,
  MachineId,
  MessageHeld,
  NotInConversationCause,
  SessionId,
  UpdateChannel,
  UserId,
  WorkspaceId,
} from '@podium/model'
import {
  asIssueId,
  asMachineId,
  asSessionId,
  asUserId,
  formatAgentError,
  machinePathBasename,
  machinePathsEqual,
  spawnedByParentSessionId,
} from '@podium/model'
import type {
  LocalPortableStateControl,
  ServerMessage,
  UpdateKeyRotation,
  VisibilityResolver,
  WriteReceipt,
} from '@podium/protocol'
import {
  asSubscriberId,
  CAP_CHECKOUT_CHANGED_V1,
  CAP_DESKTOP_STREAM_V1,
  CAP_DESKTOP_V1,
  CAP_MACHINE_PROCESSES_V1,
  CAP_MACHINE_QUERIES_V1,
  CAP_TOPICS_V1,
  type DesktopTopicPublish,
  type HostMemoryBreakdown,
  MACHINE_QUERY_KINDS,
  parseCheckoutTopicId,
  platformTargetFor,
  SubscriptionRegistry,
} from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  DAEMON_LOG_LEVEL_SETTING_KEY,
  GIT_WATCHED_REFS_SETTING_KEY,
  HIBERNATION_SESSION_SETTING_KEY,
  HIBERNATION_SETTING_KEY,
  type MessageFailedCause,
  type QueueDrainAbandonedReason,
  type RuntimeAttachmentRef,
} from '@podium/protocol/daemon'
import { durableSessionLabel } from '@podium/runtime/instance'
import { stateDir } from '@podium/runtime/local-machine'
import {
  kernelVisibilityResolver,
  type Ledger,
  type LedgerWriter,
  type MutationLedger,
  type WriteScope,
} from '@podium/sync'
import { type ApiPortGroups, releaseApiPorts } from './api-ports'
import { type ApiServices, composeApiServices } from './api-services'
import { IssueAttachOrchestrator } from './application/issue-attach-orchestrator'
import { bootStage } from './boot-timing'
import { serverBuildVersion } from './build-version'
import { capabilityPrincipalResolver } from './capability-principal'
import { codexAuthorizerFor } from './codex-machine'
import {
  attributionOf,
  onBehalfOfUser,
  systemPrincipal,
  userCommandPrincipal,
} from './command-principal'
import { LifecyclePort } from './composition/lifecycle-port'
import { composeReactions, REACTIONS, type ReactionDefinition } from './composition/reactions'
import { DataEvents } from './data-events'
import { getFeatureStates, isFeatureEnabled, serverFeatureFacts } from './features'
import { ActivityFeed } from './gateway/activity-feed'
import { activityFeedSources } from './gateway/activity-feed-sources'
import { ClientRegistry } from './gateway/client-registry'
import { DaemonLinks } from './gateway/daemon-link-kind'
import type { FeedPosition } from './gateway/feed-position'
import { MemberAccessFollower } from './gateway/member-access-follower'
import { PresenceRouting } from './gateway/presence-routing'
import { createDaemonTopicIngress } from './gateway/topic-ingress'
import { daemonTopicProducer, type TopicProducers, TopicRouting } from './gateway/topic-routing'
import type { MemberCredentials } from './identity/member-credentials'
import { type BuildInstallationServices, buildInstallationServices } from './installation-services'
import { composeWorkspaceLedger, type WorkspaceLedger } from './ledger-composition'
import { ClientMux } from './live/gateway/client-mux'
import { DaemonMux } from './live/gateway/daemon-mux'
import { HostMetrics } from './live/host-metrics'
import { SettingsFollower } from './live/settings-follower'
import { checkMachineUse, checkMachineVerb, ownershipSnapshotFromMachines } from './machine-access'
import type { AgentProfileService } from './modules/agent-profiles/service'
import type { ApprovalService } from './modules/approvals/service'
import type { AutomationsService } from './modules/automations/service'
import { EventBus, type EventMap } from './modules/bus'
import { scanCheckouts } from './modules/checkouts/query'
import { CheckoutsService } from './modules/checkouts/service'
import { ConcertmasterAttention } from './modules/concertmaster/attention'
import { MurmurLabelTopic } from './modules/concertmaster/labels/murmur-labels'
import { ConcertmasterRefusal, ConcertmasterService } from './modules/concertmaster/service'
import { CostService } from './modules/cost/service'
import type { AttachAccessDeps } from './modules/credentials/attach-access'
import {
  type ChatgptPlanService,
  composeChatgptPlan,
} from './modules/credentials/chatgpt-plan/service'
import {
  PlanSessionRenewal,
  realTimer,
  SESSION_TOKEN_MIN_LEFT_MS,
} from './modules/credentials/chatgpt-plan/session-renewal'
import { DurableStops } from './modules/credentials/durable-stops'
import { recordFoundLogins } from './modules/credentials/found-logins'
import {
  CREDENTIAL_TURN_BOUNDARY,
  type FetchLike as CredentialFetch,
  CredentialHealth,
  classifyCredentialFailure,
  standingOf,
} from './modules/credentials/health'
import {
  NATIVE_LOGIN_REPORT_NUDGE,
  NativeLoginService,
  nativeLoginInventoryReported,
  nativeLoginTerminalExited,
} from './modules/credentials/native-login'
import { Placements } from './modules/credentials/placements'
import { judgeSessionAccess } from './modules/credentials/session-judgment'
import {
  SIGN_IN_REPORT_NUDGE,
  signInInventoryReported,
  signInTerminalExited,
} from './modules/credentials/sign-in-attempts'
import { ownerLeftFlagText, withdrawnFlagText } from './modules/credentials/stop-flags'
import { DaemonRequestBroker } from './modules/daemon-request'
import { DesktopService, desktopPersonKey } from './modules/desktop/service'
import { DesktopTopic } from './modules/desktop/topic'
import { awaitEffectSettled } from './modules/effects/await'
import { type EffectExecutorRegistry, effectDeadlineAt } from './modules/effects/registry'
import { EffectsRunner } from './modules/effects/runner'
import { registerDiscoveryEffects } from './modules/fleet/discovery-effects'
import { registerServerMoveEffect } from './modules/fleet/server-move-effect'
import { registerMachineUpdateEffect } from './modules/fleet/update-effect'
import type { WriteFunnel } from './modules/funnel'
import { createGitReader, type GitReader, resolveGitMachine } from './modules/git/read'
import { ParkingFacts, type ParkingFactsSession } from './modules/hibernation/parking-facts'
import { memoryBreakdownRoots } from './modules/hosts/memory-roots'
import { MachineProcessesTopic } from './modules/hosts/processes-topic'
import { HOST_COMMANDS_TRPC, type HostState } from './modules/hosts/registry'
import type { HostsService, MemoryBreakdown } from './modules/hosts/service'
import {
  type CompleteInput,
  type CompleteResult,
  complete,
  InferenceNotConfigured,
} from './modules/inference/complete'
import { onMachineTransport } from './modules/inference/on-machine'
import { registerSessionAnswerEffect } from './modules/interactions/answer-effect'
import { deliverToNativeMenu } from './modules/interactions/native-menu-delivery'
import type { InteractionService } from './modules/interactions/service'
import { interactionFingerprint } from './modules/interactions/synthesis'
import { IssueSessionLifecycle } from './modules/issue-session-lifecycle'
import { DurableIssueAccessIndex } from './modules/issues/access-index'
import { registerIssueArtifactEffects } from './modules/issues/artifact-effects'
import type { IssueArtifactStore } from './modules/issues/artifact-store'
import type { IssueCommandDispatcher } from './modules/issues/dispatcher'
import { registerIssueGitEffects } from './modules/issues/git-effects'
import './modules/fleet/dir-browse'
import './modules/files/machine-queries'
import './modules/machines/refresh-query'
import './modules/machines/small-queries'
import './modules/machines/login-queries'
import './modules/hibernation/settings'
import { SessionLifecycleController } from './live/lifecycle-controller'
import { countLiveConstruction, liveConstructions } from './live/live-census'
import { SessionFollower } from './live/session-follower'
import { deliverAnswerToSession } from './modules/interactions/answer-delivery'
import { GitRefWatch } from './modules/issues/git-ref-watch'
import { GitRefWatchRefresh } from './modules/issues/git-ref-watch-refresh'
import type { PendingUploadStore } from './modules/issues/pending-uploads'
import { makeAgentRelayDispatch } from './modules/issues/relay-dispatch'
import { AgentRelayGate } from './modules/issues/relay-gate'
import type { IssueService } from './modules/issues/service'
import { IssueRefusal } from './modules/issues/service/refusal'
import { seatText } from './modules/issues/service/seat'
import { registerIssueStartEffect } from './modules/issues/start-effect'
import { finishSelfStop, registerIssueWorkEffects } from './modules/issues/work-effects'
import type { LayoutService } from './modules/layout/service'
import { SavedReadings } from './modules/live-readings'
import { localRefreshOf } from './modules/local-refresh'
import type { LockCommandDispatcher } from './modules/lock/registry'
import type { LockService } from './modules/lock/service'
import { FleetLogLevelDirector } from './modules/logs/fleet-director'
import type { WorkspaceFleetLogs } from './modules/logs/fleet-store'
import { ClientLogLevelDirector } from './modules/logs/level-director'
import type { WorkspaceLogIngest } from './modules/logs/service'
import {
  answerCommandFileRead,
  answerCommandFileWrite,
  cancelMachineCommand,
  commandEndedContext,
  MachineCommandService,
} from './modules/machine-commands'
import { MachineNudges, nudgeMachine } from './modules/machine-nudges'
import { MachineQueryRefused, MachineQueryService } from './modules/machine-queries'
import { LinkRows } from './modules/machine-queries/link-rows'
import type { LinkHolderPipe } from './modules/machine-queries/pipe'
import {
  type MachineReportPorts,
  MachineReportService,
  machineReportKinds,
} from './modules/machine-reports'
import { MACHINE_SETTINGS_NUDGE, MachineSettingsService } from './modules/machine-settings'
import { MachineConditionTopic } from './modules/machines/condition-topic'
import { LoginPropagationService } from './modules/machines/login-propagation'
import { type MachineRecordsDeps, storeCheckoutReach } from './modules/machines/records'
import { DaemonRpcService } from './modules/machines/rpc'
import { MachinesService, type PairingCodes } from './modules/machines/service'
import type { TranscriptLakeStorage } from './modules/memory/lake'
import { type MemoryService, transcriptLakeOf } from './modules/memory/service'
import type { MessageGate } from './modules/messages/gate'
import { QueuedMessageApply } from './modules/messages/queued-apply'
import { MailRefusal } from './modules/messages/refusal'
import type { MessageDeliveryService } from './modules/messages/service'
import type { MessageWriter } from './modules/messages/writer'
import type { NoticeService } from './modules/notices/emit'
import {
  DEFAULT_NOTIFICATION_PUSHERS,
  type NotificationPushers,
  NotifyService,
  type SessionNoticeInfo,
} from './modules/notify/service'
import { createOperations, type OperationsModule } from './modules/operations'
import { LIFECYCLE_EXCLUSION_GROUP } from './modules/operations/lifecycle'
import { type PerfRegistry, perf } from './modules/perf/registry'
import type { MemoryPrompt } from './modules/person-memory/prompt'
import type { PersonMemoryService } from './modules/person-memory/service'
import { AccountQuotaTopic, AccountUsageTopic } from './modules/quota-history/quota-topic'
import { QuotaReports } from './modules/quota-history/reports'
import { sessionRecordLiveFor } from './modules/records/session-record-live'
import { PortableStateFence } from './modules/server-transfer/portable-fence'
import type { ServerTransferService } from './modules/server-transfer/service'
import { accessStopOf, registerAccessStopHandlers } from './modules/sessions/access-stop-command'
import { AccessStopHolds } from './modules/sessions/access-stop-holds'
import { endStartWait } from './modules/sessions/clone-start'
import { ensureDeliverCommands } from './modules/sessions/deliver-command'
import { SessionInstructionRegistry } from './modules/sessions/instructions'
import { credentialNamedBy } from './modules/sessions/launch-config'
import { SessionLifecycle } from './modules/sessions/lifecycle'
import {
  type LifecycleWishes,
  NO_LONGER_ALLOWED,
  snapshotOf,
} from './modules/sessions/lifecycle-wish'
import type { SessionLiveKind, SessionLiveTopics } from './modules/sessions/live-topics'
import { registerParkHandOver } from './modules/sessions/park-command'
import { runtimeEventSetAsideNotice } from './modules/sessions/projection-failure'
import { scheduleQueuedInputRetry } from './modules/sessions/queued-input-retry'
import { SessionReadToolkit } from './modules/sessions/read-toolkit'
import { readSessionRefs } from './modules/sessions/refs'
import { registerSessionRunHandlers } from './modules/sessions/run-command'
import { registerSessionRunFollowUps } from './modules/sessions/run-end'
import type { Session } from './modules/sessions/session'
import { registerSessionHandoffEffect } from './modules/sessions/session-handoff-effect'
import { registerSessionInterruptEffect } from './modules/sessions/session-interrupt-effect'
import {
  refuseUnplaceable,
  registerSessionLaunchEffect,
  settledSpawnLaunch,
} from './modules/sessions/session-launch-effect'
import { SESSION_LIFECYCLE_NUDGE } from './modules/sessions/session-rows'
import { SessionToolTokens } from './modules/sessions/session-tool-tokens'
import { CredentialSwitcher, type SwitchSession } from './modules/sessions/switch-credential'
import { SessionToolMountRegistry } from './modules/sessions/tool-mounts'
import { shellImageUploads } from './modules/sessions/upload-submit'
import { bridgeConfigChanged, type SettingsService } from './modules/settings/service'
import { type DockShellService, resolveSampledShellOwners } from './modules/shells/service'
import type { SyncWriteEntry } from './modules/sync-write/entry'
import { GRANT_EVENT_KIND } from './modules/updates/grant-cause'
import { createUpdateFleetBridge, exclusiveUpdateVersion } from './modules/updates/operation'
import { updateOperationObserver } from './modules/updates/operation-observer'
import type { UpdateReconciler } from './modules/updates/reconciler'
import { type ChannelFeed, resolveReleaseTarget } from './modules/updates/release-target'
import type { ServerPlacement } from './modules/updates/service'
import { UpdatesService } from './modules/updates/service'
import { registerUpdateEffect, type UpdateEffects } from './modules/updates/update-effect'
import { readUsageSummary } from './modules/usage-summary'
import type { WorkflowService } from './modules/workflows/service'
import { asSystemWrite } from './plain-command-scope'
import { privateResourceAccess } from './private-resources'
import { openProcessLogWriters, type ProcessLogWriters } from './process-log-writers'
import { MachineRepoDiscovery } from './repo-discovery'
import { RepoRegistry } from './repo-registry'
import { SELF_HOSTED_CAPABILITIES, type ServerCapabilities } from './server-mode'
import { STEWARD_EVENT_LIMIT, StewardService, stewardNoticeSender } from './steward'
import { SessionStore } from './store'
import type { EffectRow, EffectsRepository } from './store/effects'
import { afterCommit } from './store/executor/executor'
import { NotificationArbiter } from './store/notification-facts'
import type { SyncDeltaPorts } from './sync/route-support'
import { autoContinueSender } from './system-notices'
import { workspaceFeedPosition } from './workspace-composition'
import { selfCallUrl } from './workspace-edge'
import type { WriteContexts } from './write-contexts'

export type { ScanReposResult } from './modules/checkouts/query'
// result shapes from './relay'.
export type { OpResult } from './modules/machines/rpc'

import { createLogger } from '@podium/logger'

const log = createLogger('server:relay')
const repoDiscoveryLog = createLogger('server:repo-discovery')

export type { MemoryBreakdown }

/**
 * The durable state the composition itself needs, read by
 * {@link SessionRegistry.create} before the graph exists (POD-3256).
 *
 * It holds only what cannot wait for {@link SessionRegistry.hydrate}. No
 * settings are held here: the daemon-link policy and feature policy read the
 * store at each use (POD-7484).
 */
/** What the registry builds on: the data composition's parts, or its own when built alone. */
type RegistryData = WorkspaceLedger & {
  readonly serving: FeedPosition
  readonly services: ApiServices
  /** The api services' open ports, which this registry binds to its live parts (POD-8187). */
  readonly ports: ApiPortGroups
  /** The data composition's data-level notifications (`data-events.ts`). */
  readonly events: DataEvents
  /** The workspace's user files and the fence over them. */
  readonly files: BlobStore
  readonly fence: PortableStateFence
  /** The log writers this registry opened because it was given none; closed at its dispose. */
  readonly ownLogWriters: ProcessLogWriters | undefined
  readonly logWriters: ProcessLogWriters
}

interface SessionRegistryBoot {
  readonly updateRecovery: Awaited<ReturnType<SessionStore['updateRecovery']['read']>>
}

interface SessionRegistryOptions {
  /**
   * HOW THIS PROCESS WRITES THE WORKSPACE'S RECORDS (POD-8101): the data composition's ledger
   * composition and effect executor registry (`workspace-composition.ts`), built before the
   * identity opens. The registry composes no ledger of its own: its writes, subscribers and
   * effect families sit on this one. Absent (a registry built alone, as tests and scripts
   * build one): it composes the same pair for its store (`composeWorkspaceLedger`).
   */
  data?: WorkspaceLedger & {
    /**
     * Where the workspace's feed stands (POD-8102): the data composition's one position, which
     * `/sync` answers from. The registry stamps its frames from the same one. Absent (a
     * registry built alone): it builds its own.
     */
    readonly syncServing?: { readonly serving: FeedPosition }
    /**
     * THE WORKSPACE'S API SERVICES (POD-8186): the data composition's. The registry registers
     * the sync families it still serves on their `syncWrite` and dedupes through their
     * `mutations`, so the relay arm and every api process share one entry and one ledger.
     * Absent (a registry built alone): it composes them for its store.
     */
    readonly services?: ApiServices
    /** The ports of {@link services}: given with them, or neither. */
    readonly ports?: ApiPortGroups
    /** The data composition's data-level notifications; absent, the registry makes its own. */
    readonly events?: DataEvents
  }
  /**
   * THE INSTALLATION'S SERVICES (POD-8148, installation-services.ts): the server move, the
   * update reconciler and their operation kinds, built by the installation on this
   * registry's parts. `null`: none, as on a server without its own machine; the
   * `server.update` and `server.move` effects then fail with `not_available_on_this_server`.
   * Absent (a registry built alone, as tests and scripts build one): built as a self-hosted
   * install builds them, when its capabilities have a host machine.
   */
  installation?: BuildInstallationServices | null
  /**
   * THE PROCESS'S LOG WRITERS (POD-8148, process-log-writers.ts): the client log ingestion,
   * the fleet log store and the mobile versions file, one of each per process, which the
   * process closes. Absent (a registry built alone): the registry opens its own and closes
   * them when it is disposed.
   */
  logWriters?: ProcessLogWriters
  serverPlacement?: ServerPlacement
  /**
   * This process's pipe to the other server processes and the random id it took at its start
   * (POD-8030): a machine query without a link here is passed to the link holder over it, and
   * while it listens a daemon that attaches here is recorded in `machine_links`. Absent: no relay.
   */
  machineQueryPipe?: { readonly holder: string; readonly pipe: LinkHolderPipe }
  /** What this server's mode allows (server-mode.ts). Absent: a self-hosted install. */
  capabilities?: ServerCapabilities
  /** Boot-resolved deployment identity; every composition root names it explicitly. */
  instanceId: string
  /**
   * The server target app label for derived machine version state. The real
   * composition root supplies the baked app version; fixtures may omit it.
   */
  targetVersion?: () => string | undefined
  /**
   * Where an agent reaches this deployment's own `/mcp` route (POD-7901, `server-mcp-url.ts`),
   * asked at every start: the same answer in a process that does not serve the API. Undefined:
   * this process knows none, and a tool mount of the route is left out. Hosted mode adds the
   * workspace here. Absent: none.
   */
  serverMcpUrl?: () => string | undefined
  /** Public half of this server's update-signing key, sent on every successful machine hello. */
  updatePubkey?: () => string
  /** Signed transition path to the current update key. */
  updateKeyRotations?: () => readonly UpdateKeyRotation[]
  /**
   * Is this server's own binary the deployment's to replace rather than the
   * updater's? (PDM-26, `updateScope: 'fleet-only'`.) Stated by the composition
   * root, which is the only place that reads the deployment's environment.
   * Absent means `all` — every self-hosted install.
   */
  coordinatorExcluded?: () => boolean
  /**
   * This installation's own `dev` feed — address, origin fence, trust root and
   * machine credential. Read PER RESOLVE, because a Settings write to Public URL
   * or a remote machine joining the fleet both change the answer.
   *
   * Absent (an installed server, or a source server that cannot name an address
   * its fleet could reach) means there is no dev feed to pull.
   */
  devChannelFeed?: () => ChannelFeed | undefined
  now?: () => number
  /**
   * The mail gate's BOUNDED-WAIT seam (`MessageGateDeps.awaitPollMs`/`sleep`),
   * which `awaitAgent` and `ask` accept but nothing above them could reach.
   * Absent — every production boot and nearly every test — means real timers
   * and the shipped poll interval. A send never waits on it [POD-4661].
   */
  mailAwait?: { pollMs?: number; sleep?(ms: number): Promise<void> }
  /**
   * How long past a stop's record deadline the server waits for its machine command's result
   * (POD-7675). Production policy is five seconds; a test that drives the
   * last bound shortens it rather than waiting.
   */
  sessionInterruptGraceMs?: number
  /** Where the transcript lake keeps its parts (POD-6963 design 2.3): the workspace's
   *  `files` handle and its id. Opt-in: when unset (the default — every existing
   *  test), NO mirror traffic is produced. */
  transcriptLake?: TranscriptLakeStorage
  /**
   * This workspace's user files (POD-6963 design 2.1): the handle the
   * composition root built with `forWorkspace`, on the state directory or on a
   * bucket: the artifact, composer-upload and lake owners' files (POD-7052,
   * POD-7054, POD-7055). Absent in tests: the artifact and composer-upload
   * stores then keep their files under the state directory, as a self-hosted
   * server does.
   */
  files?: BlobStore
  backgroundFileWork?: { pause(): Promise<void>; resume(): void }
  portableStateFence?: PortableStateFence
  /** Live model-list probe (grok/cursor/opencode `models`). Injected in tests so the
   *  catalog never shells out; defaults to the real CLI probe. */
  /** Inbound daemon pairing codes — a HUB-role capability injected from server
   *  assembly (core never imports hub/pairing; see roles.ts). Absent = pairing
   *  disabled: mint throws, `pair` handshakes are rejected, `hello` unaffected. */
  installationId?: string
  pairing?: PairingCodes
  /**
   * A member's password and address, through their account of the identity
   * package (POD-6746). Absent, which is a registry assembled without an
   * identity core (most tests): every password write refuses.
   */
  memberCredentials?: MemberCredentials
  /**
   * Device claims are included in the last portable snapshot of a server move.
   * Read when a move uses them: the server opens its identity after the
   * registry (POD-6939).
   */
  clientRelocationCodes?: () => OneTimeCodeOperations
  /** Opt-in server-move test evidence, injected by the composition root. */
  afterServerMoveJournalCommitted?: () => void
  /** Reaction contracts to publish on the module seam. Defaults to the registry;
   *  injected only so the runtime refusal of an invalid principal is observable
   *  (POD-1470). Whatever is passed goes through the same totality check the
   *  registry does — a widened system writeScope fails construction. */
  reactions?: readonly unknown[]
  /** Compose read/recovery surfaces without running ordinary boot writers. */
  recoveryOnly?: boolean
  /** Run durable hydration on a fenced rehearsal copy without background dispatch. */
  rehearseBoot?: boolean
  /**
   * Whether this registry runs its workspace's loops (POD-8102, design 2.6): the effect runner
   * and its sweep, the machine nudges and machine commands, the sweeps, the operations cleanup
   * and the recovery pass. Every one needs a daemon link or
   * the session objects in memory, so they run where the workspace is live: in a process with
   * the `machine` role. Absent: on.
   */
  liveLoops?: boolean
  /** The effect runner, one of the loops; `false` keeps it stopped (a test's own runs). */
  effectsRunner?: boolean
  /**
   * The holds this registry's own work takes on its workspace (POD-8102, design 3.5): an
   * effect run holds it until it settles (`undefined`: the workspace is closing here, the run
   * waits for the next holder), the recovery pass for its run. Absent (a registry built
   * alone): its work holds nothing.
   */
  holds?: {
    effect(): Promise<(() => void) | undefined>
    recovery(): Promise<(() => void) | undefined>
  }
  /** Which parked sessions stay in memory (POD-6160 D2f); absent keeps them all. */
  sessionResidency?: { evictParked?: boolean; sweepIntervalMs?: number }
  /** Whether this server runs the hub role (`roles.ts`). Absent = hub, as a tRPC
   *  context with no role is: the fleet's hub-only writes on `sync.submit` are
   *  refused when it is false, as their routes 404 (POD-6417). */
  servesHub?: boolean
  /** The provider calls that verify a pasted credential (credential management
   *  §7). Tests pass a fake provider; absent, the global `fetch`. */
  credentialProviderFetch?: CredentialFetch
}

/** One-shot effects as data (ADR 12 D5 E2, POD-6357): where a kind registers
 *  its executor, and how an old route waits for a record to settle. */
export interface EffectsModule {
  readonly executors: EffectExecutorRegistry
  readonly runner: EffectsRunner
  /** One record as the Authority holds it now, tombstones included. */
  get(id: string): Promise<EffectRow | undefined>
  awaitSettled(
    id: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): ReturnType<typeof awaitEffectSettled>
  /** One kind's newest record on a target that is still running, or that succeeded. */
  newestOnTarget: EffectsRepository['newestOnTarget']
  /**
   * A record the server itself asks for (the connect-scan job, POD-6396):
   * no caller, so no `sync.submit`; the kind's schema and deadline still apply,
   * and the trigger runs it after the commit like any other.
   */
  createAsSystem(effect: {
    readonly id: string
    readonly kind: string
    readonly target: EffectTarget
    readonly input: unknown
    readonly job: string
  }): Promise<EffectRow>
  /**
   * A record a write creates in its OWN unit of work, attributed to whoever the
   * write names (an approval's `approval.execute`, POD-6415). Only inside a
   * unit: the record commits or rolls back with the write.
   */
  createInUnit(writer: Pick<LedgerWriter, 'commit'>, effect: NewEffectInUnit): Promise<EffectRow>
}

interface NewEffectInUnit {
  readonly id: string
  readonly kind: string
  readonly target: EffectTarget
  readonly input: unknown
  readonly createdBy: UserId | null
  readonly actor: string
}

export interface RegistryModules {
  /** The workspace these modules serve: their store's. A principal made from
   *  them names it (POD-7483). */
  readonly workspaceId: WorkspaceId
  bus: EventBus
  funnel: WriteFunnel
  sessions: SessionLifecycle
  /**
   * Saved readings (POD-8050): the last-known value of each live reading the server keeps,
   * read and delivered as live, last known or never. Optional for a module set assembled by
   * hand, which serves no saved reading.
   */
  savedReadings?: SavedReadings
  machines: MachinesService
  /** Each machine's checkouts as synced records (POD-6644). */
  checkouts: CheckoutsService
  updates: UpdatesService
  /**
   * Durable long-running operations (POD-2097) — the generic engine plus its
   * kind registry. The registry is named here, not hidden behind the engine, so
   * that a feature registering a new kind does it in a diff a reviewer sees.
   */
  operations: OperationsModule
  /**
   * One-shot effects (POD-6357). OPTIONAL for the reason `updatesReconciler`
   * gives: a module set assembled by hand without it serves no effect kinds.
   */
  effects?: EffectsModule
  /**
   * Background convergence for machines that were asleep when an update ran
   * (POD-2105, spec §3.6). OPTIONAL because it is pure choreography: a registry
   * assembled without it (every fixture that builds a module set by hand) is a
   * server that simply does not converge stragglers, not a broken one.
   */
  updatesReconciler?: UpdateReconciler
  /**
   * TELLING A RUNNING OPERATION THAT THE FLEET MOVED (POD-2741).
   *
   * The daemon path already does this: `onUpdateStatus` in this file calls the
   * service and then this, because "the same frame is the running operation's
   * progress event". The COORDINATOR's own participant reports through
   * `startLocalUpdateParticipant`, which is handed a bare `updates` service and
   * therefore updated the service and told the operation nothing — so the
   * coordinator could refuse a target in 264 ms while its place in the wave sat
   * at `granted` until the step spent its whole silence budget. Exposed so the
   * composition root can give the local participant the same seam.
   *
   * OPTIONAL for the same reason as the reconciler above: a hand-built module
   * set without it is a server whose operations do not learn from local status,
   * not a broken one.
   */
  updateFleetBridge?: { onFleetChanged(): Promise<void> }
  rpc: DaemonRpcService
  /** Asking a machine (POD-8022): the one door, `ask`, for server code and the tRPC query. */
  machineQueries: MachineQueryService
  readRepo: GitReader
  costs: CostService
  /** Credential verification, attention, expiry, renewal and removal (§7, §8; Task 13). */
  credentialHealth: CredentialHealth
  /** `sessions.switchCredential` (§9; Task 11). */
  credentialSwitch: CredentialSwitcher
  /** Sign in with ChatGPT, and the keeper of those sign-ins (§11; Task 14). */
  chatgptPlan: ChatgptPlanService
  /**
   * The server move (POD-8148): the installation's, so OPTIONAL. Present only on a server with
   * its own machine, whose installation built it on this registry's parts.
   */
  serverTransfer?: ServerTransferService
  loginPropagation: LoginPropagationService
  nativeLogin: NativeLoginService
  memory: MemoryService
  /** Host health a request asks for (the reclaim estimate): the api service's. */
  hosts: HostsService
  /** The host samples daemons push over this process's links (POD-8187 split them off). */
  hostMetrics: HostMetrics
  settings: SettingsService
  /** Per-user sidebar/tab layout (POD-1350) — store + feed publish behind one service. */
  layout: LayoutService
  /**
   * THE SYNC WRITE ENTRY POINT (ADR 12 D2, POD-6273): every write to synced data
   * from a transport goes through `syncWrite.submit`. Families register their
   * commands on `syncWrite.registry`.
   */
  syncWrite: SyncWriteEntry
  /** A session's lifecycle wish, by row (POD-8158): the api services' own. */
  lifecycleWishes: LifecycleWishes
  shellImageUploads: ReturnType<typeof shellImageUploads>
  /** Server-owned dock-shell mapping (POD-4436) — per user, per worktree → shell session. */
  dockShells: DockShellService
  /** Per-user event-stream read positions (POD-1380) — same shape, monotonic merge. */

  issueSessionLifecycle: IssueSessionLifecycle
  /** Makes each session's desired state true (ADR 12 D5 E1, POD-6356). */
  sessionLifecycleController: SessionLifecycleController
  /**
   * Settings held by the daemon (POD-7689): a feature calls `changed` after the commit that
   * changed its setting's value. Optional only for module sets assembled by hand.
   */
  machineSettings?: MachineSettingsService
  /** The `session.launch` effect kind's handle (POD-6398); absent in hand-built sets. */
  sessionLaunches?: { errorOf(effectId: string): unknown }
  /** Software update as an effect record, and the ports it runs with (POD-6358). */
  updateEffects?: UpdateEffects
  notify: NotifyService
  /** Each person's notice inbox (POD-6881, credential management spec §13). */
  notices: NoticeService
  /**
   * Concertmaster sessions' curated conversations and the mark (POD-7211).
   * OPTIONAL for the reason `effects` gives: a module set assembled by hand
   * without it is a server with no Concertmasters, not a broken one.
   */
  concertmaster?: ConcertmasterService
  /** Concertmaster desktops (POD-7526); optional for the reason `concertmaster` gives. */
  desktop?: DesktopService
  /**
   * Facts about each person (POD-7745): write, forget, recall, the memory section's
   * read and the Memory screen's edits. Optional for the reason `concertmaster` gives.
   */
  personMemory?: PersonMemoryService
  /**
   * The memory section of the prompt (POD-7747): what the launch instructions,
   * `prime` and the Concertmaster's marking message carry. Optional for the
   * reason `concertmaster` gives.
   */
  memoryPrompt?: MemoryPrompt
  issues: IssueService
  /** Named agent setups (POD-6107): the library and the launch resolver. */
  agentProfiles: AgentProfileService
  issueCommands: IssueCommandDispatcher
  approvals: ApprovalService
  /** The PendingInteraction aggregate (POD-2020) — every blocking ask, durable
   *  and answerable from any surface. */
  interactions: InteractionService
  workflows: WorkflowService
  /** Advisory named lease locks. */
  locks: LockService
  lockCommands: LockCommandDispatcher
  /** Scheduled automations (#470) — the Automations tab's cron half. */
  automations: AutomationsService
  /** Unified agent messaging (#237). */
  messages: MessageDeliveryService
  /** `podium mail` command surface over the substrate (#237). */
  messageGate: MessageGate
  /** Read toolkit tiers 1–2 — session status/read (#237). */
  readToolkit: SessionReadToolkit
  /** Permanent artifact snapshot store (#441). */
  issueArtifacts: IssueArtifactStore
  /** Composer uploads awaiting the send that claims them (POD-2148). */
  pendingUploads: PendingUploadStore
  /** Total operational contract for every semantically asynchronous reaction. */
  reactions: readonly ReactionDefinition[]
  /** Switch-latency perf registry [POD-701] — the process-level singleton,
   *  exposed here so router procs reach it through the module seam. */
  perf: PerfRegistry
  /** Client log + crash ingestion (chunk 3 of the logging strategy) — the
   *  door behind `logs.forward` / `logs.crash` to the process's one service (POD-8148). */
  logs: WorkspaceLogIngest
  /** The operator's runtime log-level control over connected clients — the
   *  service behind `logs.setLevel` (POD-1920). Holds no state: it selects
   *  connections and pushes a frame. */
  clientLogLevels: ClientLogLevelDirector
  /** Where a raised REMOTE DAEMON's records land (POD-3156). A separate store
   *  from `logs` above, deliberately — see `modules/logs/fleet-store.ts`. This
   *  workspace's door to the process's one store, which names it (POD-8104). */
  fleetLogs: WorkspaceFleetLogs
  /** Saved daemon verbosity with an absolute expiry. Machine settings own delivery and repair. */
  fleetLogLevels: FleetLogLevelDirector
  /** Framework idempotency (POD-382) — the ONE mutationId dedup, exposed on the
   *  module seam so a transport wires the framework's implementation rather than
   *  reaching into a service for it. */
  mutations: MutationLedger
  /** Tool mount providers (POD-7776): MCP servers a session's agent starts with, resolved beside
   *  the instructions at every start and resume. A feature registers its provider here. */
  sessionToolMounts: SessionToolMountRegistry
  /** Each session's tool token (POD-7776): made for a provider, resolved by the `/mcp` route. */
  sessionToolTokens: SessionToolTokens
}

/** Projection of a Session to the fields an attention notice needs. */
function noticeInfo(
  session: Pick<Session, 'sessionId' | 'status' | 'name' | 'title' | 'cwd' | 'agentKind'>,
): SessionNoticeInfo {
  return {
    sessionId: session.sessionId,
    status: session.status,
    ...(session.name ? { name: session.name } : {}),
    ...(session.title ? { title: session.title } : {}),
    cwd: session.cwd,
    agentKind: session.agentKind,
  }
}

/**
 * THE SETTINGS OF A READ THAT NAMES NOBODY: instance-tier policy (git workflow,
 * worktree GC, the issue assistant's switch) and a notice with no recipient.
 * Read as the first admin's, the member this build reads such settings for,
 * while there is one. With no active admin (the only one disabled) it is the
 * instance's own settings, so the read does not fail and stop that work
 * (POD-7597). Only the instance-tier keys are the same for every member: a
 * personal setting read here (`roles.coding`, for one) is the first admin's,
 * or the default with no admin, never the member the work is for. A caller
 * that needs a person's setting names that person.
 */
export async function settingsOfNobodyNamed(
  store: Pick<SessionStore, 'users' | 'settings'>,
): Promise<import('@podium/runtime').PodiumSettings> {
  const admin = await store.users.earliestAdmin()
  return admin
    ? await store.settings.getSettingsFor(asUserId(admin.id))
    : await store.settings.getSettings()
}

/** What the parking facts read off a resident session (POD-7681). */
function parkingFactsView(session: Session): ParkingFactsSession {
  const parent = spawnedByParentSessionId(session.spawnedBy)
  return {
    sessionId: session.sessionId,
    machineId: session.machineId,
    status: session.status,
    agentKind: session.agentKind,
    ...(session.issueId ? { issueId: session.issueId } : {}),
    ...(parent ? { parentSessionId: parent } : {}),
  }
}

/**
 * The server's composition root (issue #13 Phase 2 → #191). The constructor IS
 * the composition: it builds the module graph in dependency order
 * (bus → machines/rpc → settings/notify/hosts → issue wire plumbing → sessions →
 * conversations → issues → commands), wires the cross-module bus subscriptions,
 * runs the module boot hooks, and exposes the graph as the typed `modules` set.
 * There is NO delegating facade here any more: callers hold `modules.<svc>`
 * (or the store's aggregate repositories) directly.
 */
export class SessionRegistry {
  /** The log writers this registry opened itself, when it was built alone (POD-8148). */
  private readonly ownLogWriters: ProcessLogWriters | undefined
  /** The reactions to the preference records (POD-8187). */
  private readonly settingsFollower: SettingsFollower
  /** The api services' ports this registry bound (POD-8187); released at dispose. */
  private readonly apiPorts: ApiPortGroups
  /** The data composition's data-level notifications (a stored crash, a created issue). */
  readonly dataEvents: DataEvents
  /** The workspace this registry serves: its store's. Every principal made
   *  for a call into this registry names it (POD-7483). */
  get workspaceId(): WorkspaceId {
    return this.store.workspaceId
  }
  /** Topics on the stream plane (ADR 7 Amendment 2), over the gateway's one registry. */
  topics!: TopicRouting
  /** Each connected daemon's link and its kind (credential management §8). */
  readonly daemonLinks: DaemonLinks

  readonly recoveryOnly: boolean
  /** This registry runs its workspace's loops (the `machine` role); see the option. */
  readonly liveLoops: boolean
  private readonly effectsRunnerOn: boolean
  /**
   * HOW MANY REGISTRIES THIS PROCESS HAS BUILT since it started (POD-8102): `/version` reports
   * it, so a test in another process sees that an `api` process built none. The live census's
   * `SessionRegistry` key (`live/live-census.ts`, POD-8185), not a counter of its own.
   */
  static get constructed(): number {
    return liveConstructions().SessionRegistry
  }
  /**
   * A TEST'S FAILING LOAD (POD-8102): an error for `hydrate` to throw at its end for this
   * workspace, or undefined. Read only under NODE_ENV=test.
   */
  static hydrateFaultForTests: ((workspaceId: WorkspaceId) => Error | undefined) | undefined
  /** Recovery passes this registry ran (POD-8102): a clean reload runs none. */
  recoveryPasses = 0
  /** The sessions this registry holds in memory (POD-8104: the operator's count). */
  private residentSessions: ReadonlyMap<SessionId, Session> = new Map()
  sessionsInMemory(): number {
    return this.residentSessions.size
  }
  private recovering: Promise<void> | undefined
  /** Installation capabilities derived once by the server composition root. */
  readonly capabilities: ServerCapabilities
  /** See {@link SessionRegistryOptions.memberCredentials}. */
  readonly memberCredentials: MemberCredentials | undefined
  /** Typed in-process event bus — modules subscribe here (issue #13 Phase 2). */
  readonly bus = new EventBus()
  /** Typed accessor to the composed services — the one seam callers use. */
  readonly modules: RegistryModules
  /**
   * Tiered per-machine repo discovery (POD-787). Built here, not
   * at the server's composition, because the `machine.scan` effect runs it and
   * the effect kinds must be registered before the boot sweep (POD-6396).
   */
  readonly repoDiscovery: MachineRepoDiscovery
  /**
   * THE GATEWAY's daemon socket mux (POD-389). `attachDaemon`, `detachDaemon` and
   * `routeDaemonFrame` live here, not on the sessions service: a daemon
   * connection is a MACHINE principal whose frames belong to many features, and
   * the sessions service is one of them.
   */
  readonly gateway: DaemonMux
  /**
   * THE GATEWAY's client socket mux (POD-390). `attachClient`, `detachClient`
   * and `routeClientFrame` live here, not on the sessions service: a client
   * connection is a transport-authenticated principal whose frames and whose
   * fan-out belong to the gateway plane, and the sessions service is one of the
   * features that delivers through it. Named separately from {@link gateway}
   * (the daemon mux) rather than renaming POD-389's field across the tree;
   * POD-391 owns whether the two become one object.
   */
  readonly clientGateway: ClientMux
  /** The issue tracker, aliased for ergonomics (≡ modules.issues). */
  readonly issues: IssueService
  /** In-process issue command surface (≡ modules.issueCommands) — the registry
   *  dispatcher serving the daemon relay + MCP with router-equal authz. */
  readonly issueCommands: IssueCommandDispatcher

  /** Steward trigger queue over the event log; polls only while settings-enabled. */
  private readonly steward: StewardService
  /** The `account.quota` and `account.usage` producers (POD-5798). */
  private readonly accountQuota: AccountQuotaTopic
  private readonly accountUsage: AccountUsageTopic
  /** Durable change-log owner, retained so shutdown cancels maintenance slices. */
  readonly syncDelta: SyncDeltaPorts
  /**
   * The workspace's api services (POD-8186): the data composition's, or the ones this registry
   * composed when built alone. A request context without a data composition (tests, the
   * in-process MCP caller) reaches them here.
   */
  readonly services: ApiServices
  private readonly ledger: Ledger
  /** The write contexts over {@link ledger} (ADR 12 D9): the only source of a
   *  write scope in the process. */
  private readonly writes: WriteContexts
  private machineRecordsDeps!: () => MachineRecordsDeps & {
    reach: NonNullable<MachineRecordsDeps['reach']>
  }
  /** Each machine's checkouts as synced records (POD-6644). */
  private checkouts!: CheckoutsService
  /** Curated issue-event window, resolved during async registry hydration. */
  /** Open interaction set, resolved during async registry hydration. */
  /** People's chat messages on the feed, resolved during async registry hydration. */
  /** Stops the delivery eligibility's local refresh (POD-7843). */
  private offEligibilityRefresh: (() => void) | undefined
  /** Stops the parking facts' local refresh after saved routing changes. */
  private offParkingFactsRefresh: (() => void) | undefined
  /** The input holds of open access stops, in this process (POD-7880). */
  private accessStopHolds: AccessStopHolds | undefined
  private readonly offMemoryRefreshes: (() => void)[] = []
  private readonly refreshTrustedNetworks: () => Promise<void>
  private readonly effectsRunner: EffectsRunner
  /** Machine commands (POD-7688): the hand-over, the reports and the sweep. */
  readonly machineCommands: MachineCommandService
  /** The branches the daemons watch, and the refreshes a moved one starts (POD-7677). */
  private readonly gitRefWatchRefresh: GitRefWatchRefresh
  /** Installs what other processes write into the resident sessions (POD-8153). */
  readonly sessionFollower: SessionFollower
  readonly gitRefWatch: GitRefWatch
  /** The parking facts of each running session, the daemons' `hibernation-session` (POD-7681). */
  readonly parkingFacts: ParkingFacts
  /** Machine reports (POD-7725): the handshake and the batches of every machine's reports. */
  readonly machineReports: MachineReportService<MachineReportPorts>
  /** Nudges for the process holding a machine's socket (POD-7688). */
  readonly machineNudges: MachineNudges
  /** This process's rows of `machine_links`, for the machine query relay (POD-8030). */
  private readonly machineLinkRows: LinkRows
  /** A member's access change, made on any process, reaches their sockets here (POD-7288). */
  readonly memberAccess: MemberAccessFollower
  private readonly store: SessionStore
  private readonly now: () => number
  private localDaemonPortableState: LocalPortableStateControl | undefined
  private unsubscribeAccessChanges: (() => void) | undefined
  private uninstallSessionRecordLive: (() => void) | undefined
  /** Disposer for the runtime's config-write seam bridged onto the bus (POD-3840). */
  private readonly configChangedBridge: () => void

  private stopping = false
  private disposal: Promise<void> | undefined
  private readonly backgroundTasks = new Set<Promise<void>>()
  private readonly holds: SessionRegistryOptions['holds']
  /**
   * THE DETACH WORK OF EVERY DAEMON AND MACHINE LINK STILL OPEN (POD-8102, design 3.6): each
   * link adds its own and removes it when it ran. The live composition's close runs them with
   * the sockets still open.
   */
  readonly openDaemonLinks = new Set<() => void | Promise<void>>()

  /** Run the detach work of every link still open; see {@link openDaemonLinks}. */
  async detachOpenDaemonLinks(): Promise<void> {
    await Promise.allSettled([...this.openDaemonLinks].map(async (detach) => await detach()))
  }

  /** Owned work starts after hydration and drains before its services close. */
  private startBackground(failure: string, work: () => Promise<unknown>): void {
    if (this.stopping) return
    const task = Promise.resolve()
      .then(async () => {
        if (!this.stopping) await work()
      })
      .catch((err: unknown) => log.warn(failure, { err }))
      .finally(() => this.backgroundTasks.delete(task))
    this.backgroundTasks.add(task)
  }

  /**
   * THE BOOT STEPS, in the order the constructor ran them.
   *
   * Each line used to sit inside a constructor — this one's, or one of the
   * services it builds — and each is a store call, so none of them may stay
   * there (POD-3256). They run after the graph exists and before the server
   * listens, which is where they always effectively ran: the durable seeds
   * below only have to beat the first client asking for a cursor.
   *
   * Correctness seeds are awaited here. Recoverable history passes start as
   * owned background work after hydration and drain before disposal.
   */
  private async hydrate(rehearseBoot = false): Promise<void> {
    await this.gitRefWatchRefresh.start()
    await this.accessStopHolds?.start()
    // THE SESSION FOLLOWER REGISTERS BEFORE THE RESIDENT SESSIONS ARE READ (POD-8153): the feed
    // settles on the log head first, so a commit between that head and the row reads below is
    // told to the follower and read again (`live/session-follower.ts`, THE ORDER AT LOAD).
    if (!this.recoveryOnly || rehearseBoot) this.sessionFollower.start()
    await localRefreshOf(this.store).settled()
    await this.settingsFollower.load()
    await this.refreshTrustedNetworks()
    let stageStarted = performance.now()
    // Session rows must be restored before issue and message recovery
    // can inspect their targets. Recovery-only serves operations, history, action
    // and health, so it neither needs nor may run session restoration's writers.
    if (!this.recoveryOnly || rehearseBoot) {
      await this.modules.sessions.loadFromStore()
      this.sessionFollower.bind(this.modules.sessions.repository)
      this.modules.sessions.residency.followWith(this.sessionFollower)
    }
    bootStage('sessions recovery', stageStarted)
    stageStarted = performance.now()
    // Bootstrap streams model tables. Migrations invalidate the kinds they
    // rewrite with sync_kind generations. Only the session passes still rebuild
    // log records; their source-write replacement belongs to POD-6789.
    await this.modules.machines.storeRecordChannel()
    // Historical evidence and copied approvals are repaired by the
    // sync-without-boot-reconcile migration, which bumps their kind generations.
    bootStage('feeds memory automations', stageStarted)
    stageStarted = performance.now()
    // No walk of waiting messages at start (POD-7917): every waiting row with something to try
    // has its target's delivery job in the jobs table, and the runner takes the due ones after
    // a restart. Mail that waits for its recipient has none (POD-7974); the rows an older
    // version kept for it were dropped once by a migration (POD-8103).
    // A fresh install can hold model rows before its first append; a load at
    // head 0 cannot carry them (seq 0 is the cold-start cursor, ADR 2 D12).
    if (!this.recoveryOnly && !rehearseBoot) await this.store.sync.raiseEmptyHead()
    // POD-7585: the access moves of changes whose delivery pass never ran (an
    // exit between commit and pass) are replayed from the recorded-through
    // mark before the feed answers a refused resume from them. A process that
    // takes over a workspace's writes calls the same method. On a failure a
    // refusal answers as moved until the next pass retries it.
    if (!this.recoveryOnly && !rehearseBoot) {
      await this.ledger.authority.catchUpAccessMoves().catch(() => undefined)
    }
    // The effect trigger (POD-6357), the machine nudges and the machine commands (POD-7688):
    // a load starts their subscriptions. The effect runner's first sweep runs after the load
    // as owned work ({@link startLoops}); the recovery of what a holder left running is not
    // part of a load (POD-8102, design 3.3).
    if (!this.recoveryOnly && !rehearseBoot && this.liveLoops) {
      if (this.effectsRunnerOn) this.effectsRunner.start({ firstSweep: false })
      this.machineNudges.start()
      this.machineCommands.start()
    }
    // A test's load that fails half way (POD-8102, acceptance 6): after every timer and
    // subscription above started. Only under NODE_ENV=test.
    const fault =
      process.env.NODE_ENV === 'test'
        ? SessionRegistry.hydrateFaultForTests?.(this.store.workspaceId)
        : undefined
    if (fault) throw fault
  }

  /** The loops' work that runs after the load: the effect runner's first sweep. */
  private startLoops(rehearseBoot: boolean): void {
    if (this.recoveryOnly || rehearseBoot || !this.liveLoops || !this.effectsRunnerOn) return
    this.startBackground('the first effect sweep after the load failed', () =>
      this.effectsRunner.sweep(),
    )
  }

  /**
   * THE RECOVERY PASS (POD-8102, design 3.3): repair what a holder of this workspace left when
   * it ended without closing it. The effects left `running` with no live run here go to their
   * executors' `recover`, which checks the world; the board projection drains through its cursor. It runs only on evidence: once when
   * a self-hosted server starts, and when this registry's own effect sweep reads a record left
   * running. One pass at a time; a pass asked for during one joins it. It holds the workspace
   * for its run.
   */
  async runRecovery(): Promise<void> {
    if (this.recoveryOnly || !this.liveLoops || this.stopping) return
    if (this.recovering !== undefined) return await this.recovering
    const pass = (async () => {
      const release = this.holds === undefined ? () => {} : await this.holds.recovery()
      if (release === undefined) return
      try {
        this.recoveryPasses += 1
        log.info('recovery pass', { workspaceId: this.store.workspaceId })
        await this.effectsRunner.recoverLeftRunning()
        await this.modules.sessions.runtimeGateway
          .replayBoardProjection()
          .catch((err: unknown) =>
            log.warn('runtime board replay paused before cursor advance', { err }),
          )
      } finally {
        release()
      }
    })()
    this.recovering = pass
    try {
      await pass
    } finally {
      this.recovering = undefined
    }
  }

  private requestRecovery(): void {
    this.startBackground('recovery pass failed', () => this.runRecovery())
  }

  /**
   * BUILD THE SERVER — the entry point, because composing the graph is not the
   * whole of booting it (POD-3256).
   *
   * The boot facts must exist before the graph is built. Recovery uses
   * the constructed services, so {@link hydrate} runs afterward. The store
   * establishes machine identity before either set of readers (POD-318).
   */
  static async create(
    store: SessionStore | undefined,
    notificationPushers: NotificationPushers | undefined,
    options: SessionRegistryOptions,
  ): Promise<SessionRegistry> {
    const resolvedStore = store ?? (await SessionStore.open(':memory:'))
    // The registry's Ledger reads the store's change capture (POD-6920).
    await resolvedStore.attachChangeLog()
    // WHAT THE DATA COMPOSITION BUILT (POD-8101, POD-8102, POD-8186): its ledger, feed
    // position and api services. A registry built alone (tests, scripts) composes the same for
    // its store, once, here.
    const now = options.now ?? Date.now
    const ledgerPart = options.data ?? composeWorkspaceLedger(resolvedStore, { now })
    const serving =
      options.data?.syncServing?.serving ??
      workspaceFeedPosition(resolvedStore, ledgerPart.ledger.ledger.authority, now)
    const events = options.data?.events ?? new DataEvents()
    // A registry built alone opens the process's log writers itself, and closes them.
    const ownLogWriters = options.logWriters ? undefined : openProcessLogWriters()
    const logWriters = options.logWriters ?? (ownLogWriters as ProcessLogWriters)
    const fence = options.portableStateFence ?? new PortableStateFence()
    // The workspace's blob store (POD-7054): artifacts, pending uploads, the lake's parts.
    const files =
      options.files ??
      new LocalBlobStorage({ stateDir: stateDir(), fence }).forWorkspace(resolvedStore.workspaceId)
    const given = options.data?.services
    const givenPorts = options.data?.ports
    if ((given === undefined) !== (givenPorts === undefined)) {
      throw new Error('a registry takes the api services with their ports, or neither')
    }
    const composed =
      given !== undefined && givenPorts !== undefined
        ? { services: given, ports: givenPorts }
        : await composeApiServices({
            store: resolvedStore,
            ledger: ledgerPart.ledger,
            effectExecutors: ledgerPart.effectExecutors,
            serving,
            now,
            events,
            files,
            capabilities: options.capabilities ?? SELF_HOSTED_CAPABILITIES,
            logIngest: logWriters.logs,
            ...(options.machineQueryPipe ? { machineQueryPipe: options.machineQueryPipe } : {}),
            hostMachine: resolvedStore.hostMachine,
            servesHub: options.servesHub !== false,
            installationId: async () => options.installationId,
            ...(options.memberCredentials ? { memberCredentials: options.memberCredentials } : {}),
            ...(options.mailAwait ? { mailAwait: options.mailAwait } : {}),
          })
    const data: RegistryData = {
      ...ledgerPart,
      serving,
      events,
      files,
      fence,
      ownLogWriters,
      logWriters,
      ...composed,
    }
    const registry = new SessionRegistry(resolvedStore, notificationPushers, options, data, {
      updateRecovery: await resolvedStore.updateRecovery.read(),
    })
    countLiveConstruction('SessionRegistry')
    // A LOAD THAT FAILS HALF WAY LEAVES NOTHING (POD-8102, design 3.5): timers and wake-up
    // subscriptions already run when `hydrate` throws, and nobody else holds the registry.
    try {
      await registry.hydrate(options.rehearseBoot)
    } catch (error) {
      await registry
        .dispose()
        .catch((disposeError: unknown) =>
          log.error('disposing a registry whose load failed failed', { err: disposeError }),
        )
      throw error
    }
    registry.startLoops(options.rehearseBoot === true)
    return registry
  }

  /**
   * Composition only — no store call reaches this body. {@link SessionRegistry.create}
   * is the entry point.
   */
  private constructor(
    store: SessionStore,
    notificationPushers: NotificationPushers | undefined,
    options: SessionRegistryOptions,
    data: RegistryData,
    boot: SessionRegistryBoot,
  ) {
    // Validated BEFORE anything is constructed: an invalid reaction principal — a
    // system reaction widening its writeScope — must refuse the assembly outright
    // rather than surface after services and timers exist (POD-1470).
    const reactions = composeReactions(options.reactions ?? REACTIONS)
    this.store = store
    notificationPushers ??= DEFAULT_NOTIFICATION_PUSHERS
    const { instanceId } = options
    const recoveryOnly = options.recoveryOnly === true
    // A boot that only recovers or rehearses runs no background work and no
    // activity flush; a process without the `worker` role (POD-7332) runs no
    // background work but flushes the activity its own sockets report.
    const bootOnly = recoveryOnly || options.rehearseBoot === true
    this.liveLoops = options.liveLoops !== false
    this.effectsRunnerOn = options.effectsRunner !== false
    this.holds = options.holds
    const backgroundDisabled = bootOnly || !this.liveLoops
    this.recoveryOnly = recoveryOnly
    this.capabilities = options.capabilities ?? SELF_HOSTED_CAPABILITIES
    this.memberCredentials = options.memberCredentials
    this.now = options.now ?? Date.now
    const portableStateFence = data.fence
    const featureEnabled = async (id: Parameters<typeof isFeatureEnabled>[0]) =>
      isFeatureEnabled(id, await this.store.settings.getSettings())
    // Delegation is resolved from durable session ownership on every apply. This
    // lookup is available before feature construction and never snapshots rights.
    const principalForCapability = capabilityPrincipalResolver(
      this.store.workspaceId,
      this.store.sessions,
      this.store.users,
    )
    const workflowCallerForCapability = async (
      capability: import('@podium/model').Capability,
      overrideScope?: boolean,
    ): Promise<import('./modules/workflows/service').WorkflowCaller> => {
      const principal = await principalForCapability(capability)
      const human = onBehalfOfUser(principal)
      const role = human === null ? undefined : await this.store.users.roleOf(human)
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
    /**
     * FRAMEWORK IDEMPOTENCY, ONE INSTANCE (POD-382). Every command envelope that
     * honours a `mutationId` — the session session-state class, the session command
     * plane and the issue registry — dedupes through THIS object. It replaces
     * `SessionLifecycle.withMutation`, whose per-proc wrapper form was a per-proc
     * chance to forget (POD-379's idempotency oracle exists because of it) and
     * which made the issue family reach the session service for a property that
     * belongs to neither.
     *
     * The api services' (POD-8186): one per workspace and process, built with the data
     * composition. Its unit is this workspace's write transaction: `apply` reads the receipt
     * inside it, under the workspace write lock, so the order of two deliveries comes from
     * the database and not from this process (POD-8100).
     */
    const mutations = data.services.mutations
    // THE PROCESS'S LOG WRITERS (POD-8148): one of each per process, whatever number of
    // workspaces it holds. A registry built alone opens its own and closes them at dispose.
    this.ownLogWriters = data.ownLogWriters
    this.dataEvents = data.events
    const logWriters = data.logWriters
    // Client log + crash ingestion (chunk 3 of the logging strategy), through this
    // workspace's door: it names the workspace on each call, and a crash its clients report
    // reaches this registry's bus only.
    const logs = data.services.logs
    const sessionInstructions = new SessionInstructionRegistry()
    // TOOL MOUNTS (POD-7776): resolved where the instructions are, for every start and resume.
    const sessionToolTokens = new SessionToolTokens(
      { sessionToolTokens: this.store.sessionToolTokens, secrets: this.store.secrets },
      this.now,
    )
    const sessionToolMounts = new SessionToolMountRegistry({
      sessionToolToken: async ({ sessionId }) => await sessionToolTokens.tokenFor(sessionId),
      serverMcpUrl: () => {
        const url = options.serverMcpUrl?.()
        return url ? selfCallUrl(url, this.capabilities.mode, this.store.workspaceId) : undefined
      },
    })
    const liveSessions = new Map<SessionId, Session>()
    this.residentSessions = liveSessions
    // THE CLIENT CONNECTION SET, built before the sessions service that reads it:
    // the gateway owns it (POD-390), and the mux below is what mutates it.
    const clientRegistry = new ClientRegistry()
    // The operator's log-level valve over that same connection set (POD-1920).
    // Stateless: it selects connections and delivers a frame, so a client that
    // reconnects is back at its own default with nothing to clean up.
    const clientLogLevels = new ClientLogLevelDirector(clientRegistry)
    // FLEET DAEMON LOG CAPTURE (POD-3156, POD-3184): the process's store (POD-8148), through
    // this workspace's door, which files its machines in its own folder (POD-8104).
    const fleetLogs = logWriters.fleetLogs.forWorkspace(this.store.workspaceId)

    const issueAccess = new DurableIssueAccessIndex(
      this.store.issues,
      this.store.grants,
      this.store.repos,
    )
    let updates: UpdatesService | undefined
    /**
     * `Promise<void>`, not `void` — the same tightening `UpdatesDeps.onTargetChanged`
     * just had (rule 52b). The bridge handler assigned to this slot has been
     * async for as long as the slot has been declared `void`, and a `void` slot
     * accepts a promise-returning function silently, so widening the port alone
     * would have left the promise dropped one level further out and the awaits
     * at the service's call sites awaiting nothing.
     */
    let targetChanged: ((channel: UpdateChannel) => Promise<void>) | undefined
    // The condition topic is composed below the machines service (POD-6644).
    let machineConditionChanged: ((machineId: MachineId) => void) | undefined
    // The request broker is built after the machines service; a closed link reaches it here.
    let machineLinkClosed: ((machineId: MachineId) => void) | undefined
    // WHAT KIND OF CONNECTION EACH DAEMON IS ON (credential management §8).
    // Judged from the facts recorded at accept and this workspace's trusted
    // networks read from the store at each judgement (POD-7484), so an admin's
    // change applies to the next send without a restart or a reconnect.
    this.daemonLinks = new DaemonLinks({
      trustedNetworks: async () =>
        (await this.store.settings.getSettings()).daemonLink.trustedNetworks,
      kindChanged: (machineId) => machineConditionChanged?.(machineId),
    })
    // Last applied, never a settings source: every refresh reads the current row.
    let appliedNetworks: readonly string[] | undefined
    this.refreshTrustedNetworks = async () => {
      const now = (await this.store.settings.getSettings()).daemonLink.trustedNetworks
      if (
        appliedNetworks?.length === now.length &&
        now.every((range, i) => range === appliedNetworks?.[i])
      )
        return
      const loaded = appliedNetworks !== undefined
      appliedNetworks = now
      if (loaded) this.daemonLinks.settingsChanged()
    }
    // The held repo list follows saved repo records through the git watch refresh (POD-7849).
    this.offMemoryRefreshes.push(
      localRefreshOf(this.store).on(['instancePreferences'], this.refreshTrustedNetworks),
    )
    // Forward-declared for the same reason `updates` is: the update SERVICE has
    // to be able to ask whether a durable operation holds the lifecycle group
    // (single-flight's other half, P6), and the operations module is composed
    // further down, after everything it announces changes to.
    let operations: OperationsModule | undefined
    // The inbox pushes through notify, which needs sessions and machines. Install notices
    // run after composition; bind the inbox once it is built below.
    const machineNotices = new LifecyclePort<Pick<NoticeService, 'emitNotice' | 'resolveNotices'>>(
      'machine install notices',
    )
    // Machine callbacks run after the command service is composed with the sessions below.
    const machineCommandLifecycle = new LifecyclePort<
      Pick<MachineCommandService, 'onMachineDeleted' | 'mayUseMachine'>
    >('machine command lifecycle')
    const machines = new MachinesService({
      // POD-7688: a revoked machine's commands end in the revoking transaction.
      onMachineRevoked: async (machineId) =>
        await machineCommandLifecycle.read().onMachineDeleted(machineId),
      compareMachineRecords: async (write, writer) =>
        await this.store.grants.machineRecordWrites.compare(write, writer),
      daemonLinkKind: (machineId) => this.daemonLinks.daemonLinkKind(machineId),
      conditionChanged: (machineId) => machineConditionChanged?.(machineId),
      linkClosed: (machineId) => machineLinkClosed?.(machineId),
      instanceId,
      ...(options.updatePubkey ? { updatePubkey: options.updatePubkey } : {}),
      ...(options.updateKeyRotations ? { updateKeyRotations: options.updateKeyRotations } : {}),
      store: this.store,
      recoveryOnly,
      // BY CHANNEL (POD-3858). `listMachines` resolves each machine's channel in
      // order to report it; asking the authority per machine made it resolve the
      // same channel again, twice, and each resolution read the config file.
      channelTarget: (channel) => {
        if (!updates) {
          const version = options.targetVersion?.()
          return version === undefined ? {} : { version }
        }
        const version = updates.targetVersionForChannel(channel)
        const unavailableReason = updates.targetUnavailableReasonForChannel(channel)
        return {
          ...(version === undefined ? {} : { version }),
          ...(unavailableReason === undefined ? {} : { unavailableReason }),
        }
      },
      // POD-1882: read per call, not captured — Settings → Updates writes the fleet
      // default into the settings store, and an unpinned machine must follow the CURRENT
      // value rather than whatever it was when this server booted.
      fleetUpdateChannel: () => this.store.settings.resolve('updateChannel').value,
      // ONE READER of `<stateDir>/machine.id`: the composition root passes the id to
      // the store, and every consumer takes the store's copy. A second `readOrCreate*`
      // call anywhere in the process would be a second opinion about who this host is.
      hostMachine: this.store.hostMachine,
      bus: this.bus,
      ...(options.pairing ? { pairing: options.pairing } : {}),
      ...(options.installationId ? { installationId: options.installationId } : {}),
      // Custody transitions require an existing recipient in the member directory.
      userExists: async (userId) => (await this.store.users.get(userId)) !== undefined,
      // A daemon coming back gets nothing queued on behalf of an owner who can
      // no longer act, or whose authority changed after it was queued (POD-6293).
      fenceQueuedDelivery: async (sessionId, queuedAtMs) => {
        const owner = (await this.store.sessions.getSession(sessionId))?.ownerUserId
        if (!owner) return false
        return (
          !(await this.store.users.get(owner)) ||
          (await this.store.users.queuedBeforeAuthorityChange(owner, queuedAtMs))
        )
      },
      // Managed-install notices (managed installs §8) go through this workspace's
      // inbox service (POD-6881); a notice is the server's own write.
      installNotices: {
        machine: async (machineId) => {
          const record = await this.store.machines.getMachine(machineId)
          if (!record) return undefined
          return { name: record.name, custodian: await this.store.machines.custodian(machineId) }
        },
        emit: async (notice) =>
          await asSystemWrite(async () => await machineNotices.read().emitNotice(notice)),
        resolve: async (key) =>
          await asSystemWrite(async () => await machineNotices.read().resolveNotices(key)),
        now: () => this.now(),
      },
    })
    this.machineRecordsDeps = (): MachineRecordsDeps & {
      reach: NonNullable<MachineRecordsDeps['reach']>
    } => ({
      workspaceId: this.store.workspaceId,
      facts: async (ids) => await machines.recordFacts(ids),
      // The grant edges themselves, in one read through the operation's loader.
      grants: async (ids) => await this.store.grants.loadForResources('machine', ids),
      members: async () => await this.store.users.recordMembers(),
      // Each member's checkout reach, recorded with their access row in one
      // transaction: the feed evicts exactly what a member lost (POD-6644).
      reach: storeCheckoutReach(this.store, () => this.now()),
    })
    // AGENT PROFILES (POD-6107). Composed right after machines because the launch
    // resolver asks the machine service which candidate harness can run where.
    const agentProfiles = data.services.agentProfiles
    // Machine rows come from explicit setup or pairing. A server without its
    // own install has no host row to provision.
    // Setting callbacks run after the machine settings service is composed with its nudges.
    const machineSettingsChanges = new LifecyclePort<Pick<MachineSettingsService, 'changed'>>(
      'machine settings changes',
    )
    const fleetLogLevels = new FleetLogLevelDirector({
      store: this.store,
      settingChanged: async (machineId) =>
        await machineSettingsChanges
          .read()
          .changed('machine', machineId, DAEMON_LOG_LEVEL_SETTING_KEY),
      drops: fleetLogs,
      now: this.now,
    })
    const updatesService = new UpdatesService({
      recovery: {
        read: () => boot.updateRecovery,
        write: async (snapshot) => await this.store.updateRecovery.write(snapshot),
      },
      recoveryOnly,
      machines: async () =>
        (await machines.listMachines())
          .filter((machine) => !machine.revokedAt)
          .map((machine) => ({
            id: machine.id,
            name: machine.name,
            // Already the RESOLVED channel (pin, else fleet default) — see
            // MachinesService.listMachines. No fallback literal here: the service
            // resolves an absent channel through the SAME helper (POD-2100), and a
            // second literal is exactly how the two paths disagreed.
            channel: machine.updateChannel,
            version: machine.appVersion ?? 'unreported',
            state: 'current',
            online: machine.online,
            busy: false,
            // THIS SERVER'S OWN HOST (POD-3170), so the planner can grant it last
            // rather than restarting itself out from under a fleet mid-delivery.
            // The host machine is the right answer in every topology: when a
            // local participant owns it the parent hands over, and when the
            // machine's own daemon owns it the process being replaced is this
            // all-in-one. Both take this server with them.
            ...(machine.id === machines.hostMachine?.id ? { coordinator: true } : {}),
            // Explicit source checkouts are visible machines, but they are not
            // package rollout targets. Unknown stays absent and therefore fails
            // toward visibility for older daemons.
            ...(machine.installKind ? { installKind: machine.installKind } : {}),
            // How this machine can take delivery, as its daemon reported. Without
            // it the wave grants updates a machine has already said it cannot
            // use, and the fleet learns by failing (POD-2004).
            ...(machine.deliveryCaps ? { deliveryCaps: machine.deliveryCaps } : {}),
            ...(machine.presenceSource ? { presenceSource: machine.presenceSource } : {}),
            ...(machine.services?.crashOwner === 'desktop'
              ? { deliveryUnavailableReason: 'managed by Desktop updater' }
              : {}),
            // WHICH BYTES IT COULD RUN (POD-2783), in the release manifest's own
            // vocabulary, through the SAME function the mint keys the manifest by
            // — so "the platforms this release contains" and "this machine's
            // platform" cannot be two spellings of one fact. Absent until the
            // daemon reports an inventory, and absent means eligible; a fleet
            // that fell back to the publishing host's platform here would answer
            // the join-late question with a guess about the very machine it is
            // about.
            ...(machine.inventory
              ? { platform: platformTargetFor(machine.inventory.os, machine.inventory.arch) }
              : {}),
          })),
      channelFor: async (machineId) => await machines.updateChannel(machineId),
      send: (machineId, message) => machines.toMachine(machineId, message),
      now: this.now,
      ...(options.coordinatorExcluded ? { coordinatorExcluded: options.coordinatorExcluded } : {}),
      ...(options.updatePubkey ? { updatePubkey: options.updatePubkey } : {}),
      nextGrantId: () => randomUUID(),
      // EVERY channel through one resolver (spec §1). `dev` needs this
      // installation's own feed descriptor, which only the composition root can
      // state; without one the resolver refuses `dev` by name rather than
      // resolving something else.
      feedPollingEnabled: () => this.store.settings.resolve('updateFeedPolling').value,
      resolveTarget: async (channel, previous) =>
        await resolveReleaseTarget(channel, {
          ...(previous ? { previous } : {}),
          ...(channel === 'dev' ? { feed: options.devChannelFeed?.() } : {}),
        }),
      // `dev` on a source host is the one channel this server both PUBLISHES
      // into and PULLS from, so a refresh must not walk its own newer identity
      // back to the last release. Asked per call, because a server becomes a
      // publisher (or stops being one) only across a restart but the fleet's
      // registration does not.
      locallyPublished: (channel) => channel === 'dev' && options.devChannelFeed?.() !== undefined,
      concurrency: 3,
      // Read per call for the same reason `MachinesService` reads it per call:
      // Settings → Updates writes the fleet default into the settings store, and an
      // unpinned machine must follow the CURRENT value (POD-1882).
      fleetChannel: () => this.store.settings.resolve('updateChannel').value,
      // Read per call: a version published while an update is running is queued
      // as `nextTarget` instead of mutating the running wave (POD-2098, §3.2).
      exclusiveOperationActive: async () =>
        (await operations?.engine.active(LIFECYCLE_EXCLUSION_GROUP)) !== undefined,
      // …and WHICH version that operation is delivering, so an operation adopted
      // across a restart can still be handed the package it resumed waiting for
      // (POD-2228). This process has no memory of having published it.
      approvedTarget: async (channel) => await this.store.operations.approvedTarget(channel),
      exclusiveOperationVersion: async (channel) =>
        exclusiveUpdateVersion(await operations?.engine.active(LIFECYCLE_EXCLUSION_GROUP), channel),
      onTargetChanged: async (channel) => await targetChanged?.(channel),
      /**
       * WHY EVERY GRANT WENT OUT, WHERE IT SURVIVES THE PROCESS (POD-2907).
       *
       * The durable event log, not the process log: a grant to this host's own
       * machine ends this process, and the answer to "what authorized that"
       * must not depend on the log level somebody was running.
       */
      recordGrant: async (record) => {
        await this.store.events.appendEvent({
          ts: new Date(record.at).toISOString(),
          kind: GRANT_EVENT_KIND,
          subject: record.machineId,
          payload: record,
        })
      },
    })
    updates = updatesService
    const requestBroker = new DaemonRequestBroker({
      toMachine: (machineId, msg) => machines.toMachine(machineId, msg),
      defaultMachine: async () => await machines.defaultMachine(),
      // A link in THIS process (POD-8023): a request made in a process that does not
      // hold the machine's link is refused like an offline one.
      linked: (machineId) => machines.hasDaemon(machineId),
    })
    machineLinkClosed = (machineId) => requestBroker.linkClosed(machineId)
    // config.json writes made by THIS process, published beside settings.changed.
    // Held so shutdown detaches it: the seam is a MODULE-level subscriber list in
    // @podium/runtime, so a relay that came and went without unsubscribing would
    // leave a listener holding a dead bus — visible in tests, which build several.
    this.configChangedBridge = bridgeConfigChanged(this.bus)
    // Issue wire plumbing (modules/issues). Constructed BEFORE loadFromStore: the
    // deps are lazy closures (allWire guards the not-yet-assigned IssueService),
    // and broadcasts triggered during load must find the publisher in place.
    // The write-seam change log (#255/#256/#257): issue, session
    // AND conversation writes append their change rows ATOMICALLY with the
    // entity write (one transact span on the shared connection). One changes
    // table + one seq sequence — changesSince consumers see one unified feed.
    // HOW THIS PROCESS WRITES RECORDS (POD-7755): the records, feed visibility,
    // the Ledger, the write contexts, the hooks on the store's write funnels and
    // the command-ended settlers, built by the one composition every process that
    // writes records uses (the background worker's too). The data composition
    // built it before the identity opened (POD-8101); the relay adds the
    // subscribers and the serving edge on top of it. The effect kinds this
    // server serves register on its executor registry further down: the effect
    // record's builder reads it.
    const { ledger: composition, effectExecutors } = data
    this.services = data.services
    const { visibility, ledger, writes } = composition
    this.ledger = ledger
    this.writes = writes
    const settings = data.services.settings
    const issueArbitration = data.services.issueArbitration
    // THE write funnel (modules/funnel): authorize → repo write → change append →
    // broadcast. Bridges this process's ledger appends onto the bus. Saved data reaches a
    // client app only from a Sync process, which follows the log (POD-7769).
    const subscriptions = new SubscriptionRegistry()
    // THE KERNEL'S OWN SEAM (POD-1196), not a hand-written bridge.
    //
    // This used to translate a protocol Principal into a second principal type
    // and open with `if (principal.kind !== 'user') return false` — refusing
    // EVERY agent, because the kernel's principal had nowhere to put a delegated
    // scope. One principal type and a delegation port remove both the
    // translation and the refusal.
    //
    // The entity-kind narrowing stays: it is a fact about what rooms address,
    // not a refusal of a principal.
    const prepareRoomVisibility = async (
      rooms: readonly import('@podium/protocol').RoomRef[],
    ): Promise<VisibilityResolver> => {
      const prepared = await visibility.forBatch(
        rooms.map((room) => ({
          entity: room.kind === 'issue' ? ('issueProjection' as const) : room.kind,
          entityId: room.id,
        })),
      )
      const resolver = kernelVisibilityResolver(prepared)
      return {
        canSee: (principal, ref) =>
          (ref.kind === 'session' || ref.kind === 'issue') && resolver.canSee(principal, ref),
      }
    }
    const presence = new PresenceRouting({
      subscriptions,
      clients: clientRegistry,
      prepareVisibility: prepareRoomVisibility,
      now: this.now,
      windowVisibility: async (conn, visible, windowId) => {
        if (conn.principal.kind !== 'user') return false
        return await this.store.database.memberWindowPresence.update(
          this.store.workspaceId,
          conn.principal.user,
          windowId,
          visible,
        )
      },
    })
    // TOPICS (ADR 7 Amendment 2, POD-5800): the SAME registry, a second router.
    // The metrics producer's snapshot reads the hosts service, which is built
    // further down; the box is filled before any socket can subscribe.
    const topicLate: {
      hosts?: HostMetrics
      quota?: AccountQuotaTopic
      usage?: AccountUsageTopic
      sessionLive?: SessionLiveTopics
      /** Podium's own model calls, on the composition's credential deps (built below). */
      complete?: (input: CompleteInput) => Promise<CompleteResult>
    } = {}
    // POD-6764: a session's live readings. The producers live in the sessions
    // module, which is built further down.
    const sessionLiveProducer = (kind: SessionLiveKind) => ({
      start: (id: string) => topicLate.sessionLive?.start(kind, asSessionId(id)),
      stop: (id: string) => topicLate.sessionLive?.stop(kind, asSessionId(id)),
      snapshot: (id: string) => topicLate.sessionLive?.snapshot(kind, asSessionId(id)),
    })
    const machineConditions = new MachineConditionTopic({
      condition: (machineId) => machines.condition(machineId),
      linkKind: (machineId) => this.daemonLinks.daemonLinkKind(machineId),
      now: () => this.now(),
      publish: (machineId, value) =>
        this.bus.emit('machine.conditionChanged', { machineId, value }),
    })
    machineConditionChanged = (machineId) => machineConditions.changed(machineId)
    const processTopic = new MachineProcessesTopic({
      supports: (id) => machines.daemonSupports(id, CAP_MACHINE_PROCESSES_V1),
      send: (id, frame) => machines.toMachine(id, frame),
      publish: (id, value) => this.bus.emit('machine.processesChanged', { id, value }),
      onError: (err) => log.warn('process topic failed', { err }),
    })
    // The desktop picture and murmur labels publish through topic routing, composed further down.
    const topicPublish = new LifecyclePort<Pick<TopicRouting, 'publish'>>('session topic routing')
    // SAVED READINGS (POD-8050): the last-known value of a live reading, outside the change log.
    // A value is live while its machine is linked: its `machine_links` row (POD-8030), read with
    // the value, or this process's own daemon link, which its own row trails by a moment.
    const savedReadings = new SavedReadings({
      repository: this.store.savedReadings,
      links: {
        linkedHere: (machineId) => machines.hasDaemon(machineId),
        holder: options.machineQueryPipe?.holder,
      },
      publish: (topic, id, value) => topicPublish.read().publish(topic, id, value),
      // A saved value reaches the watchers of every process through the workspace wake-up.
      signal: {
        announce: (names) =>
          this.store.database.wakeUps.publishSavedReadings(this.store.workspaceId, names),
        listen: (listener) =>
          this.store.database.wakeUps.subscribeSavedReadings(this.store.workspaceId, listener),
        listenLinks: (listener) =>
          this.store.database.wakeUps.subscribeMachineLinks(this.store.workspaceId, (ids) =>
            listener(ids?.map(asMachineId)),
          ),
      },
    })
    this.offMemoryRefreshes.push(() => savedReadings.dispose())
    const desktopTopic = new DesktopTopic({
      machineOf: (id) => liveSessions.get(asSessionId(id))?.machineId,
      online: (machineId) => machines.hasDaemon(machineId),
      supports: (machineId) => machines.daemonSupports(machineId, CAP_DESKTOP_V1),
      send: (machineId, frame) => machines.toMachine(machineId, frame),
      publish: (id, value) => topicPublish.read().publish('session.desktop', id, value),
    })
    // A Concertmaster's activity labels (POD-7528): written by the session
    // person's background model for the call in flight, only while someone
    // has the chat open.
    const murmurLabels = new MurmurLabelTopic({
      actor: async (sessionId) => {
        if (!(await featureEnabled('concertmaster'))) return null
        const row = await this.store.sessions.getSession(sessionId)
        if (!row || row.concertmaster !== true || row.deletedAt || !row.ownerUserId) return null
        const owner = asUserId(row.ownerUserId)
        const settings = await this.store.settings.getSettingsFor(owner)
        return settings.concertmaster.activityLabels ? owner : null
      },
      transcript: (sessionId) => liveSessions.get(sessionId)?.terminal.transcriptItems(),
      conversation: async (sessionId) =>
        (await this.store.concertmaster.tail(sessionId, 8)).map((entry) => ({
          kind: entry.kind,
          body: entry.body,
        })),
      complete: async (input) => {
        const run = topicLate.complete
        if (!run) throw new InferenceNotConfigured('model calls are not wired yet')
        return await run(input)
      },
      publish: (id, value) => topicPublish.read().publish('session.murmurLabel', id, value),
      now: () => this.now(),
    })
    this.bus.on('transcript.delta', ({ sessionId }) => murmurLabels.transcriptChanged(sessionId))
    const topicProducers: TopicProducers = {
      'machine.condition': { snapshot: (id) => machineConditions.snapshot(asMachineId(id)) },
      'machine.metrics': daemonTopicProducer({
        kind: 'machine.metrics',
        machineOf: (id) => asMachineId(id),
        supportsTopics: (machineId) => machines.daemonSupports(machineId, CAP_TOPICS_V1),
        send: (machineId, frame) => machines.toMachine(machineId, frame),
        snapshot: (id) => topicLate.hosts?.latestFor(asMachineId(id)),
      }),
      'checkout.changed': daemonTopicProducer({
        kind: 'checkout.changed',
        machineOf: (id) => parseCheckoutTopicId(id)?.machineId,
        supportsTopics: (id) => machines.daemonSupports(id, CAP_CHECKOUT_CHANGED_V1),
        send: (id, frame) => machines.toMachine(id, frame),
        snapshot: () => null,
      }),
      'machine.processes': processTopic,
      // POD-5798: the sampler is built further down; its holders start the live passes.
      'account.quota': {
        start: (id) => topicLate.quota?.start(asUserId(id)),
        stop: (id) => topicLate.quota?.stop(asUserId(id)),
        snapshot: (id) => topicLate.quota?.snapshot(asUserId(id)),
      },
      'account.usage': {
        start: (id) => topicLate.usage?.start(asUserId(id)),
        stop: (id) => topicLate.usage?.stop(asUserId(id)),
        snapshot: (id) => topicLate.usage?.snapshot(asUserId(id)),
      },
      'session.terminalState': sessionLiveProducer('session.terminalState'),
      'session.condition': sessionLiveProducer('session.condition'),
      // A saved reading (POD-8050): its last-known value, live or last known.
      'session.activity': savedReadings.producer('session.activity'),
      'session.contextUse': savedReadings.producer('session.contextUse'),
      // A Concertmaster's desktop (POD-7526): produced by the live session's
      // machine while someone watches.
      'session.desktop': desktopTopic,
      'session.murmurLabel': murmurLabels,
      'account.events': {},
    }
    const topics: TopicRouting = new TopicRouting({
      subscriptions,
      clients: clientRegistry,
      prepareVisibility: async (entities) =>
        kernelVisibilityResolver(
          await visibility.forBatch(
            entities.map((entity) => ({
              entity: entity.kind as 'machine' | 'session',
              entityId: entity.id,
            })),
          ),
        ),
      prepareMachineUse: async () => {
        const ownership = await ownershipSnapshotFromMachines(machines)
        return {
          canSee: (principal, ref) =>
            principal.kind === 'user' &&
            'role' in principal &&
            checkMachineUse(
              userCommandPrincipal(
                this.store.workspaceId,
                asUserId(principal.user),
                principal.role as import('@podium/model').UserRole,
              ),
              asMachineId(ref.id),
              ownership,
            ) === undefined,
        }
      },
      producers: topicProducers,
      now: this.now,
    })
    topicPublish.install(topics)
    this.bus.on('machine.conditionChanged', ({ machineId, value }) => {
      topics.publish('machine.condition', machineId, value)
      // The link went down or came back here: every held saved reading of the machine, again.
      // (Another process's link change arrives as the `machine-link` wake-up its rows announce.)
      void savedReadings.machineLinkChanged([machineId])
    })
    this.bus.on('machine.processesChanged', ({ id, value }) =>
      topics.publish('machine.processes', id, value),
    )
    this.topics = topics
    // THE ACTIVITY FEED (POD-8049): the activity time and busy flag of every running session a
    // subscriber may see, on the same registry. Every send reads the table (one statement through
    // the saved readings); what moves an id into a batch arrives on signals every process hears.
    const activityFeed = new ActivityFeed({
      subscriptions,
      clients: clientRegistry,
      read: async (sessionIds) => await savedReadings.readRunningActivity(sessionIds),
      prepareVisibility: async (sessionIds) => {
        const resolver = kernelVisibilityResolver(
          await visibility.forBatch(
            sessionIds.map((id) => ({ entity: 'session' as const, entityId: id })),
          ),
        )
        return (principal, id) => resolver.canSee(principal, { kind: 'session', id }) === true
      },
      listen: activityFeedSources(this.store),
    })
    // This process's link to a machine went down or came back.
    this.bus.on('machine.conditionChanged', ({ machineId }) => {
      activityFeed.inputs.machinesChanged([machineId])
    })
    // Every account notice a connection holds the topic for goes on it (D26).
    clientRegistry.routeAccountEvents((conn, msg) => {
      const reached = topics.emit(
        'account.events',
        conn.principal.user,
        msg,
        (subscriberId) => String(subscriberId) === conn.id,
      )
      return reached.size > 0
    })
    this.bus.on('machine.connected', ({ machineId }) => {
      machineConditions.changed(machineId)
      // The generic resetWatchLevel: the new daemon process gets every key of
      // its machine that is still held (D21).
      topics.machineAttached(machineId)
    })
    this.bus.on('machine.disconnected', ({ machineId }) => {
      machineConditions.changed(machineId)
      processTopic.unavailable(machineId)
    })
    // WHERE THE FEED STANDS, WITHOUT A SOCKET (POD-7766, design 9): the HTTP catch-up, the
    // write receipt and the live feed answer identity, floor and access moves from one unit.
    const feedPosition = data.serving
    this.syncDelta = { authority: ledger.authority, serving: feedPosition }

    const funnel = data.services.funnel
    const installedIssueProjection = async (issueId: string) =>
      (await ledger.authority.installedValues('issueProjection', [issueId])).get(issueId) as
        | { id: string; parentId?: string | null }
        | undefined
    const memory = data.services.memory
    // THE TRANSCRIPT LAKE (PDM-26), this process's: its mirror follows the daemons' transcripts
    // over the links here, with paced loops, so the api services reach it by a port (POD-8187).
    const transcriptLake = transcriptLakeOf(
      { store: this.store, now: () => this.now(), daemonRequest: requestBroker },
      options.transcriptLake ? { transcriptLake: options.transcriptLake } : {},
    )
    const checkoutWrites = new LifecyclePort<
      Pick<IssueService['reports']['store'], 'commitRepoWrite'>
    >('checkout repo writes')
    const checkouts = new CheckoutsService({
      store: this.store,
      writer: () => ({
        commit: async (op) =>
          await asSystemWrite(async () => await this.writes.system('checkouts.report').commit(op)),
      }),
      // Origin and checkout writes join the report batch transaction.
      commitRepoWrite: async (write) => {
        await asSystemWrite(
          async () =>
            await checkoutWrites
              .read()
              .commitRepoWrite(this.writes.system('checkouts.report'), write),
        )
      },
      now: () => new Date(this.now()).toISOString(),
    })
    this.checkouts = checkouts
    const rpcSessions = new LifecyclePort<Pick<SessionLifecycle, 'residency' | 'repository'>>(
      'RPC session readers',
    )
    const chatgptCallbacks = new LifecyclePort<Pick<ChatgptPlanService, 'onOauthLoopbackCallback'>>(
      'ChatGPT loopback callbacks',
    )
    const rpc = new DaemonRpcService({
      broker: requestBroker,
      onOauthLoopbackCallback: async (machineId, requestId, callback) =>
        await chatgptCallbacks.read().onOauthLoopbackCallback(machineId, requestId, callback),
      memory,
      toMachine: (machineId, msg) => machines.toMachine(machineId, msg),
      serverPlacement: options.serverPlacement,
      defaultMachine: async () => await machines.defaultMachine(),
      resolveMachine: async (requested, cwd) => await machines.resolveMachine(requested, cwd),
      hasDaemon: (machineId) => machines.hasDaemon(machineId),
      daemonSupports: (machineId, capability) => machines.daemonSupports(machineId, capability),
      machineName: async (id) => await machines.machineName(id),
      machineNames: async (ids) => await machines.machineNames(ids),
      onlineMachineIds: () => machines.onlineMachineIds(),
      repoPaths: async (machineId) => await this.store.repos.listRepoPaths(machineId),
      worktreeCheckouts: async (machineId) =>
        (await this.store.checkouts.ofMachine(machineId)).filter((row) => row.kind === 'worktree'),
      // A parked session is restored from its row for the read (POD-6160 D2f);
      // the view closes over the object, which stays readable if it is evicted.
      getSession: async (sessionId) => {
        const session =
          liveSessions.get(sessionId) ??
          (await rpcSessions.read().residency.ensure(sessionId, 'rpc'))
        session?.freshenDurable()
        // A restored parked session's transcript is replayed for its reader (POD-6160).
        if (session) await rpcSessions.read().repository.ensureTranscript(session)
        return session
          ? {
              id: session.sessionId,
              cwd: session.cwd,
              machineId: session.machineId,
              agentKind: session.agentKind,
              resume: session.resume,
              transcriptItems: () => session.terminal.transcriptItems(),
              runtimeTranscriptItems: () => session.terminal.runtimeTranscriptItems(),
              driverId: session.driverId,
              status: session.status,
            }
          : undefined
      },
    })
    // The member, with today's role and grants, holds `use` (or `manage`) of the machine (ADR 3
    // D8). Machine commands recheck it at the hand-over; a machine query kind may check `use` in
    // `mayAsk`.
    const mayHoldMachine =
      (verb: 'use' | 'manage') =>
      async (member: UserId, machineId: MachineId): Promise<boolean> => {
        const user = await this.store.users.get(member)
        if (!user || user.disabledAt) return false
        const ownership = await ownershipSnapshotFromMachines(machines)
        return (
          checkMachineVerb(
            userCommandPrincipal(this.store.workspaceId, member, user.role),
            machineId,
            ownership,
            verb,
          ) === undefined
        )
      }
    const mayUseMachine = mayHoldMachine('use')
    const mayManageMachine = mayHoldMachine('manage')
    // MACHINE QUERIES (POD-8022): asked over this process's own link of a daemon that accepted
    // machine.queries.v1 and never queued; nothing of a query is saved. Composed beside the RPC
    // service because the session workspace asks one too. Without a link here the query is passed
    // to the server process that holds it (the relay, POD-8030): `machine_links` names it.
    const machineQueryLink = (machineId: MachineId): boolean =>
      machines.hasDaemon(machineId) && machines.daemonSupports(machineId, CAP_MACHINE_QUERIES_V1)
    const relayPipe = options.machineQueryPipe
    const machineQueries = new MachineQueryService({
      store: this.store,
      link: (machineId) => machines.daemonLink(machineId),
      linkSupports: machineQueryLink,
      linkOffers: (machineId, capability) =>
        machines.hasDaemon(machineId) && machines.daemonSupports(machineId, capability),
      send: (machineId, message) => {
        if (!machineQueryLink(machineId)) return false
        try {
          void machines.toMachine(machineId, message).catch(() => undefined)
          return true
        } catch {
          return false
        }
      },
      links: this.store.machineLinks,
      relay:
        relayPipe === undefined
          ? undefined
          : { holder: relayPipe.holder, workspaceId: this.store.workspaceId, pipe: relayPipe.pipe },
      // A secret kind crosses only a link a login file may cross, judged now.
      secretLinkUnsafe: async (machineId) => await machines.loginLinkUnsafe(machineId),
      mayManageMachine: async (member, machineId) => {
        const user = await this.store.users.get(member)
        if (!user || user.disabledAt) return false
        return (
          checkMachineVerb(
            userCommandPrincipal(this.store.workspaceId, member, user.role),
            machineId,
            await ownershipSnapshotFromMachines(machines),
            'manage',
          ) === undefined
        )
      },
      access: { machines, mayUseMachine },
    })
    // THE LINK HOLDER'S ROWS (POD-8030): written when a daemon attaches here, deleted when its
    // link ends here; only while this process's pipe listens (the `machine` role).
    const machineLinkRows = new LinkRows({
      links: this.store.machineLinks,
      holder: relayPipe?.holder ?? '',
      address: () => relayPipe?.pipe.address,
      linked: (machineId) => machines.hasDaemon(machineId),
      // Every process judges its saved readings of these machines again (POD-8050).
      written: (machineIds) =>
        this.store.database.wakeUps.publishMachineLinks(this.store.workspaceId, machineIds),
    })
    this.machineLinkRows = machineLinkRows
    machines.onLinkStarted((machineId) => machineLinkRows.attached(machineId))
    machines.onLinkEnded((machineId, link) => {
      machineQueries.linkEnded(machineId, link)
      machineLinkRows.ended(machineId)
    })
    const readRepo = createGitReader(machineQueries, (cwd) => resolveGitMachine(this.store, cwd))
    const loginPropagation = new LoginPropagationService({
      store: this.store,
      linked: (machineId) => machines.hasDaemon(machineId),
      now: () => this.now(),
    })

    // The mail policy (the delivery's apply-time check and the gate's ceiling): the api
    // services', from rows (POD-8187).
    const mail = data.services.mailPolicy
    // The sessions module (core lifecycle + data planes). Its issue-shaped deps
    // are lazy closures — issues/conversations are assigned below, and are only
    // ever invoked after construction completes.
    const queuedApplyHooks: {
      wakeUnavailable?: (sessionId: SessionId, reason: string) => Promise<void>
      handingOn?: (
        writer: MessageWriter,
        messageId: string,
        sessionId: SessionId,
      ) => Promise<boolean>
      spawnPrompt?: (
        writer: MessageWriter,
        input: {
          parentSessionId: SessionId
          sessionId: SessionId
          text: string
          attachments?: readonly RuntimeAttachmentRef[]
        },
      ) => Promise<string>
      ownerPrompt?: (
        writer: MessageWriter,
        input: {
          sessionId: SessionId
          text: string
          attribution: Attribution
          attachments?: readonly RuntimeAttachmentRef[]
        },
      ) => Promise<string>
      continueSession?: (
        writer: MessageWriter,
        input: {
          sessionId: SessionId
          erroredTurn: string
        },
      ) => Promise<{ ok: boolean; reason?: string }>
      applied?: (messageId: string, sessionId: SessionId) => Promise<void>
      provenLate?: (messageId: string, sessionId: SessionId) => Promise<void>
      idMatched?: (
        messageId: string,
        sessionId: SessionId,
        proof: {
          transcriptItem: import('@podium/model').TranscriptItemRef
          harnessRef: import('@podium/model').HarnessRef
        },
      ) => Promise<void>
      disprovenLate?: (
        messageId: string,
        sessionId: SessionId,
        reason: string,
        cause: NotInConversationCause,
      ) => Promise<void>
      accepted?: (messageId: string, sessionId: SessionId, held: MessageHeld) => Promise<void>
      injected?: (messageId: string, sessionId: SessionId) => Promise<void>
      unconfirmed?: (messageId: string, sessionId: SessionId, reason: string) => Promise<void>
      rejected?: (messageId: string, reason: string, cause?: MessageFailedCause) => Promise<void>
      abandoned?: (input: {
        sessionId: SessionId
        turnIds: readonly string[]
        reason: QueueDrainAbandonedReason
      }) => Promise<void>
      interrupted?: (messageId: string) => Promise<void>
      typing?: (messageId: string, sessionId: SessionId) => Promise<void>
      interruptedPending?: (sessionId: SessionId, messageId?: string) => Promise<void>
      sessionsRemoved?: (
        scope: WriteScope,
        sessionIds: readonly SessionId[],
        opts?: { endedIssueId?: IssueId; notifyOwnersPrompt?: boolean },
      ) => Promise<void>
    } = {}
    const queuedMessageApply = new QueuedMessageApply({
      messages: this.store.messages,
      writer: writes.system('messages.daemon'),
      authorize: mail.authorizeAtApply,
      applied: async (messageId, sessionId) => {
        const completion: Promise<void> | undefined = queuedApplyHooks.applied?.(
          messageId,
          sessionId,
        )
        await completion
      },
      injected: async (messageId, sessionId) => {
        const completion: Promise<void> | undefined = queuedApplyHooks.injected?.(
          messageId,
          sessionId,
        )
        await completion
      },
      unconfirmed: async (messageId, sessionId, reason) => {
        const completion: Promise<void> | undefined = queuedApplyHooks.unconfirmed?.(
          messageId,
          sessionId,
          reason,
        )
        await completion
      },
      rejected: async (messageId, reason, cause) => {
        const completion: Promise<void> | undefined = queuedApplyHooks.rejected?.(
          messageId,
          reason,
          cause,
        )
        await completion
      },
    })
    // A ChatGPT plan's session token (epic Task 15). Late-bound: the keeper and
    // credential health are composed further down.
    let issueSessionToken: AttachAccessDeps['issueToken'] | undefined
    // Credential health, for what a refused refresh does to a running session
    // and for the input hold while its stop waits (POD-7591). Late-bound too.
    let credentialStops:
      | Pick<
          CredentialHealth,
          'accessWithdrawn' | 'holdsInput' | 'hold' | 'holdFor' | 'releaseHold'
        >
      | undefined
    const issueUploads = new LifecyclePort<Pick<IssueService['crud'], 'chatUploadOwner'>>(
      'session issue uploads',
    )
    const sessionIssues = new LifecyclePort<
      Pick<
        IssueSessionLifecycle,
        'draftForStart' | 'discardUnlaunchedDraft' | 'recordParticipation'
      >
    >('session issue workflows')
    const sessionsSvc = new SessionLifecycle({
      savedReadings,
      issueToken: async (credentialId, to) => {
        if (!issueSessionToken) throw new Error('the ChatGPT plan keeper is not wired yet')
        return await issueSessionToken(credentialId, to)
      },
      durableLabelFor: (sessionId) => durableSessionLabel(sessionId, instanceId),
      ...(options.sessionResidency ? { residency: options.sessionResidency } : {}),
      store: this.store,
      // A person's read marks and snoozes, by row: the api services' (POD-8157).
      userState: data.services.sessionUserState,
      now: () => this.now(),
      bus: this.bus,
      daemonLinkKind: (machineId) => this.daemonLinks.daemonLinkKind(machineId),
      authorizeQueuedMessage: (messageId) => queuedMessageApply.authorize(messageId),
      onWakeUnavailable: async (sessionId, reason) =>
        await queuedApplyHooks.wakeUnavailable?.(sessionId, reason),
      credentialAccessRefused: async (sessionId, credentialId, refusal) => {
        await credentialStops?.accessWithdrawn(sessionId, credentialId, refusal)
      },
      credentialInputHeld: (sessionId, credentialId) =>
        credentialStops?.holdsInput(sessionId, credentialId) ?? false,
      // The machine command service is composed further down (POD-7957); read it through its port.
      handOffQueuedMessage: async (writer, messageId, sessionId) =>
        (await queuedApplyHooks.handingOn?.(writer, messageId, sessionId)) ?? true,
      recordSpawnPrompt: async (writer, input) => {
        if (!queuedApplyHooks.spawnPrompt) throw new Error('the message ledger is not wired yet')
        return await queuedApplyHooks.spawnPrompt(writer, input)
      },
      recordOwnerPrompt: async (writer, input) => {
        if (!queuedApplyHooks.ownerPrompt) throw new Error('the message ledger is not wired yet')
        return await queuedApplyHooks.ownerPrompt(writer, input)
      },
      // Claimed chat uploads, staged at delivery (POD-2148). Lazy: `issues` is
      // composed below and only read once a row is forwarded.
      chatUploads: {
        owner: async (issueId, uploadId) =>
          await issueUploads.read().chatUploadOwner(issueId, uploadId),
      },
      // Auto-continue is a message (POD-4846).
      sendContinue: async (writer, input) => {
        if (!queuedApplyHooks.continueSession)
          throw new Error('the message ledger is not wired yet')
        return await queuedApplyHooks.continueSession(writer, input)
      },
      // Refuses rather than stranding: a removal that cannot end its messages
      // must not commit (POD-4816).
      failMessagesToRemovedSessions: async (scope, sessionIds, opts) => {
        if (!queuedApplyHooks.sessionsRemoved)
          throw new Error('the message ledger is not wired yet')
        await queuedApplyHooks.sessionsRemoved(scope, sessionIds, opts)
      },
      rejectQueuedMessage: async (messageId, reason, cause) =>
        await queuedMessageApply.reject(messageId, reason, cause),
      confirmQueuedMessageApplied: (messageId, sessionId) =>
        queuedMessageApply.applied(messageId, sessionId),
      confirmQueuedMessageLate: async (messageId, sessionId) => {
        const completion: Promise<void> | undefined = queuedApplyHooks.provenLate?.(
          messageId,
          sessionId,
        )
        await completion
      },
      failQueuedMessageLate: async (messageId, sessionId, reason, cause) => {
        const completion: Promise<void> | undefined = queuedApplyHooks.disprovenLate?.(
          messageId,
          sessionId,
          reason,
          cause,
        )
        await completion
      },
      noteQueuedMessageAccepted: async (messageId, sessionId, held) => {
        const completion: Promise<void> | undefined = queuedApplyHooks.accepted?.(
          messageId,
          sessionId,
          held,
        )
        await completion
      },
      queuedMessageHeld: (messageId) => queuedMessageApply.held(messageId),
      nameQueuedMessageEntry: (messageId, sessionId, transcriptItem) =>
        queuedMessageApply.named(messageId, sessionId, transcriptItem),
      reportQueuedMessageIdMatch: async (messageId, sessionId, proof) =>
        await queuedApplyHooks.idMatched?.(messageId, sessionId, proof),
      keepQueuedMessageHarnessIds: (messageId, sessionId, harnessRef) =>
        queuedMessageApply.harnessIds(messageId, sessionId, harnessRef),
      noteQueuedMessageInjected: (messageId, sessionId) =>
        queuedMessageApply.injected(messageId, sessionId),
      noteQueuedMessageUnconfirmed: (messageId, sessionId, reason) =>
        queuedMessageApply.unconfirmed(messageId, sessionId, reason),
      queueDrainAbandoned: async (input) => {
        const completion: Promise<void> | undefined = queuedApplyHooks.abandoned?.(input)
        await completion
      },
      interruptQueuedMessage: async (messageId) => {
        const completion: Promise<void> | undefined = queuedApplyHooks.interrupted?.(messageId)
        await completion
      },
      noteQueuedMessageTyping: async (messageId, sessionId) => {
        const completion: Promise<void> | undefined = queuedApplyHooks.typing?.(
          messageId,
          sessionId,
        )
        await completion
      },
      interruptPendingMessage: async (sessionId, messageId) => {
        const retraction: Promise<void> | undefined = queuedApplyHooks.interruptedPending?.(
          sessionId,
          messageId,
        )
        await retraction
      },
      sessions: liveSessions,
      funnel,
      clients: clientRegistry,
      subscriptions,
      // Session writes commit through the writer of whoever asked (ADR 12 D9,
      // POD-6601): a command's own, or one of these named origins. The boot
      // writer also reads the installed snapshot (its prior personal rows).
      writers: {
        daemon: writes.system('sessions.daemon'),
        lifecycle: writes.system('sessions.lifecycle'),
        live: writes.system('sessions.live'),
        boot: writes.system('boot.reconcile'),
      },
      machines,
      rpc,
      machineQueries,
      readRepo,
      memory,
      issueAccess,
      installedIssueProjection,
      instructionsForStart: async (input) => {
        const prepared = await sessionInstructions.prepare(input)
        // A start that names no owner (none does today) gets no mounts: a provider needs it.
        const toolMounts = input.ownerUserId
          ? await sessionToolMounts.mountsFor({ ...input, ownerUserId: input.ownerUserId })
          : []
        return toolMounts.length ? { ...prepared, toolMounts } : prepared
      },
      agentLaunch: async (input) => await agentProfiles.launch(input),
      // Installed at the existing issue/session workflow boundary before hydration.
      draftForStart: async (_writer, input) =>
        (await this.store.repos.machineHasRootContaining(input.cwd, input.machineId))
          ? await sessionIssues.read().draftForStart(writes.system('sessions.lifecycle'), input)
          : undefined,
      discardUnlaunchedDraft: async (_writer, issueId) =>
        await sessionIssues.read().discardUnlaunchedDraft(issueId),
      recordIssueParticipation: async (writer, issueId, userId, via) =>
        await sessionIssues.read().recordParticipation(writer, issueId, userId, via),
      // The hand-over's own decision (POD-7758), read when a start is asked for.
      ownerMayUseMachine: async (owner, machineId) =>
        await machineCommandLifecycle.read().mayUseMachine(owner, machineId),
      // POD-1081: attach owns frame delivery; presence rooms own who-is-watching
      // (a client counts the room's members, POD-6764: no client count on the
      // record). PTY attach auto-joins the room so the two stay one mechanism.
      publishSessionLive: (kind, sessionId, value) => topics.publish(kind, sessionId, value),
      sessionRoomJoin: (client, sessionId) =>
        presence.ensureJoined(client, { kind: 'session', id: sessionId }),
      sessionRoomLeave: (client, sessionId) =>
        presence.ensureLeft(client, { kind: 'session', id: sessionId }),
    })
    topicLate.sessionLive = sessionsSvc.liveTopics
    rpcSessions.install(sessionsSvc)
    const requestRefresh = async (machineId: MachineId, member: UserId): Promise<void> => {
      await machineQueries.ask(
        MACHINE_QUERY_KINDS.machineRefresh,
        machineId,
        { what: ['inventory'] },
        { member },
      )
    }
    const nativeLogin = new NativeLoginService({
      store: this.store,
      ledger: composition,
      machines,
      now: () => this.now(),
      // The USER read is hoisted once per candidate scan (rule 18). The
      // returned machine checks read grants through NativeLoginService's
      // per-start lease, so one login answer uses one snapshot and the next
      // start re-reads (rule 46). The rule itself is stated once in
      // `codex-machine.ts` so login starts and Codex server-AI use cannot
      // drift into two answers about who may use which machine.
      authorizerFor: async (ownerUserId) =>
        await codexAuthorizerFor(
          { workspaceId: this.store.workspaceId, users: this.store.users, machines },
          ownerUserId,
          'start login',
        ),
      cwdForMachine: async (machineId) =>
        (await this.store.repos.listRepoPaths(machineId))[0] ?? '/',
      custodianOf: async (machineId) => await this.store.machines.custodian(machineId),
    })
    // ADDING A SUBSCRIPTION ON A MACHINE (credential management §6 way 2; POD-8117): the
    // attempt is a row moved on by machine commands and reports (`sign-in-attempts.ts`). This
    // process holds the machines' links, so it hears a sign-in terminal's exit and the nudge
    // an exit 0 writes to ask the machine for its inventory (registered with the nudges below).
    this.bus.on('session.exited', async ({ sessionId, code }) => {
      await signInTerminalExited(commandEndedContext(this.store), sessionId, code, this.now())
      await nativeLoginTerminalExited(this.store, sessionId, code, this.now())
    })
    this.bus.on('machine.metadataChanged', async ({ machineId, inventory }) => {
      if (!inventory) return
      const machine = await this.store.machines.getMachine(machineId)
      // Logins the person made on the machine become credentials (§6 way 3).
      await recordFoundLogins(
        { store: this.store, now: () => this.now() },
        machineId,
        machine?.inventory,
      )
    })

    // THE PARKING FACTS THE DAEMONS' HIBERNATION READS (POD-7681; ADR 15 D1): each running
    // session's `hibernation-session` setting, worked out again where a fact can change and sent
    // only when it changed. The policy itself is the machine setting `hibernation`.
    const parkingFacts = new ParkingFacts({
      store: this.store,
      sessions: () => [...liveSessions.values()].map(parkingFactsView),
      session: (sessionId) => {
        const session = liveSessions.get(sessionId)
        return session ? parkingFactsView(session) : undefined
      },
      heldByDevice: (sessionId) => sessionsSvc.state.isHeld(sessionId),
      shellOwners: async (shells) =>
        await resolveSampledShellOwners(
          {
            worktreesForSessions: (ids) => this.store.dockShells.worktreesForSessions(ids),
            issuesForCwds: (cwds) => issueAccess.issuesForCwds(cwds),
          },
          shells,
        ),
      closedIssues: async (ids) => await this.store.issues.closedIssueIdsAmong(ids),
      settingChanged: async (sessionId) =>
        await machineSettingsChanges
          .read()
          .changed('session', sessionId, HIBERNATION_SESSION_SETTING_KEY),
    })
    this.parkingFacts = parkingFacts
    const refreshAfterCommit = (label: string, refresh: () => Promise<void>): void => {
      afterCommit(async () => {
        await refresh().catch((err: unknown) => {
          log.warn('could not refresh parking facts', { label, err })
        })
      }, label)
    }
    this.bus.on('session.statusChanged', ({ sessionId }) =>
      refreshAfterCommit('parking-facts-status', () => parkingFacts.statusChanged(sessionId)),
    )
    // A kill or a retire removes the row without a status change; the exit fires once it is
    // gone, so its facts are dropped.
    this.bus.on('session.exited', ({ sessionId }) =>
      refreshAfterCommit('parking-facts-exited', () => parkingFacts.statusChanged(sessionId)),
    )
    this.bus.on('session.heldChanged', ({ sessionId }) => {
      void parkingFacts.refresh([sessionId])
    })
    // Saved routing facts follow the session and issue records, whichever process wrote them: a
    // close or reopen is an issue projection change (POD-8187 deleted its bus twin).
    // An automation's schedule decides when a parked session is due (POD-8187: the automation
    // records, whichever process wrote them, replaced the service's `onScheduleChanged` hook).
    this.offParkingFactsRefresh = localRefreshOf(this.store).on(
      ['session', 'issueProjection', 'automation'],
      async (change) => {
        if ('all' in change || change.kind === 'automation') {
          await parkingFacts.refreshAll()
        } else if (change.kind === 'session') {
          await parkingFacts.refresh(change.ids.map(asSessionId))
        } else {
          for (const id of change.ids) await parkingFacts.refreshIssue(asIssueId(id))
        }
      },
    )
    // HOST HEALTH (POD-7681): the samples people watch, this process's (they arrive over its
    // links); the reclaim estimate a request asks for is the api service's. Which idle sessions
    // to park is each daemon's own decision; its sample carries `idleCapUnmet`.
    const hosts = data.services.hosts
    const hostMetrics = new HostMetrics(
      {
        clients: () => clientRegistry.values(),
        publishMetrics: (machineId, sample) => topics.publish('machine.metrics', machineId, sample),
        machineName: async (id) => await machines.machineName(id),
      },
      this.bus,
    )
    topicLate.hosts = hostMetrics
    this.bus.on('session.openUrl', (request) => sessionsSvc.onOpenUrl(request))
    // Session-bound lock auto-release: a finished/exited session
    const notify = new NotifyService(
      {
        // RESOLVED FOR ONE PERSON (POD-1213). These reads include personal
        // preferences, which no longer live on the instance blob — an unresolved
        // read would see the model's defaults instead of the operator's choices.
        // A notice names its recipient; one that names nobody reads
        // `settingsOfNobodyNamed` (POD-7597).
        getSettings: async (ownerUserId?: import('@podium/model').UserId) =>
          ownerUserId
            ? await this.store.settings.getSettingsFor(ownerUserId)
            : await settingsOfNobodyNamed(this.store),
        // Grouped with the other phase listeners' appends of the same state
        // change: one commit, not one per row (POD-6233).
        appendEvent: async (e) => {
          await this.store.events.appendEventGrouped(e)
        },
        now: () => this.now(),
        // Attention is an account notice: on the account.events topic when the
        // connection holds it, else the pre-topics frame (ADR 7 Amendment 2 D26).
        clients: (ownerUserId) =>
          [...clientRegistry.values()]
            .filter((client) => ownerUserId === undefined || client.principal.user === ownerUserId)
            .map((client) => ({
              send: (msg: ServerMessage) => {
                if (msg.type === 'attentionEvent') clientRegistry.deliverAccountEvent(client, msg)
                else clientRegistry.deliver(client, msg)
              },
              get visible() {
                return client.visible
              },
            })),
        // A prompt-failed notice can name an exited session (POD-6160): its
        // facts are read from the database when it is not resident.
        sessionInfo: async (sessionId) => {
          const s =
            sessionsSvc.sessions.get(sessionId) ??
            (await sessionsSvc.readSessionFactsById(sessionId))
          return s ? noticeInfo(s) : undefined
        },
        // The not-exited sessions, running or hibernated (POD-6160): a stopped
        // session's last state is not replayed, as the live path above already
        // suppresses notices for stopped sessions.
        sessionStates: async () =>
          (await sessionsSvc.readSessionFactsWithStatuses(['starting', 'live', 'hibernated'])).map(
            (s) => ({
              info: noticeInfo(s),
              state: s.agentState,
              ownerUserId: s.ownerUserId,
            }),
          ),
      },
      notificationPushers,
      this.bus,
    )
    // THE MACHINE PROCESS FOLLOWS THE PREFERENCE RECORDS (POD-8187): a settings write in any
    // process tells nobody; the hibernation push (POD-7681) and the replay to a member's new
    // notification target react to the committed record here, once each.
    this.settingsFollower = new SettingsFollower({
      store: this.store,
      hibernationChanged: async () => {
        for (const machineId of await this.store.machines.recordIds()) {
          await machineSettingsChanges.read().changed('machine', machineId, HIBERNATION_SETTING_KEY)
        }
      },
      notificationsChanged: async (previous, next, member) =>
        await notify.notifyAttentionForNewExternalTargets(previous, next, member),
    })
    // THE NOTICE INBOX (POD-6881, spec §13): the one way into a person's inbox,
    // Its insert-only reaction queues pushes in the same transaction for the worker.
    const notices = data.services.notices
    machineNotices.install(notices)
    // releases its held locks and leaves every wait queue (the queue advances
    // with a grant-notification mail). Best-effort — the lazy expiry sweep is
    // the backstop if this listener ever misses a death.
    // Boot session hydration runs in `hydrate`, not here: it is async now and a
    // constructor cannot await it. Its recovery-only guard moved with it.
    // Constructed AFTER loadFromStore (same slot the inline mirror construction held).
    // Permanent artifact snapshots (#441): the server pulls bytes
    // from the owning daemon at artifact-add time into <state-dir>/artifacts and
    // serves them locally via /files/artifact (registered in server.ts).
    // On the workspace's blob store since POD-7054: keys under `artifacts/`,
    // today's paths on a self-hosted disk; CLI upload state in `artifact_uploads`.
    const workspaceFiles = data.files
    const issueArtifacts = data.services.issueArtifacts
    // Files picked in a composer, held until a send or create claims them into
    // an issue (POD-2148). On the same blob store since POD-7055: bytes under
    // `pending-uploads/`, records in `pending_uploads`; a claim copies the file
    // into the artifact store.
    const pendingUploads = data.services.pendingUploads

    // Sign in with ChatGPT and its keeper (§11). DEFERRED READ: health is built below.
    const planHealth = new LifecyclePort<Pick<CredentialHealth, 'noteFailure' | 'afterRenew'>>(
      'credential plan health',
    )
    const chatgptPlan = composeChatgptPlan({
      store: this.store,
      now: () => this.now(),
      fetch: options.credentialProviderFetch,
      health: {
        afterRenew: async (record, verdict) => await planHealth.read().afterRenew(record, verdict),
      },
      machines,
      rpc,
    })
    chatgptCallbacks.install(chatgptPlan)

    // Podium's own model calls (credential management §9). A ChatGPT login's
    // calls run on the machine whose Codex home holds it (POD-4750): that
    // machine's daemon performs the Responses call, so the login never leaves
    // it and never crosses this interface. The call is the machine query
    // `codex.complete` (POD-8028), asked here or through the link holder.
    const onMachine = onMachineTransport({
      store: this.store,
      queries: machineQueries,
      linked: (id) => machines.hasDaemon(id),
    })
    // Podium's own model calls outside the issue service (activity labels, POD-7528).
    topicLate.complete = async (input) =>
      await complete(
        {
          store: this.store,
          onMachine,
          chatgptPlan: chatgptPlan.keeper,
          onCredentialFailure: async (failure) => await planHealth.read().noteFailure(failure),
        },
        input,
      )

    const issues = data.services.issues
    // THE BRANCHES THE DAEMONS WATCH (POD-7677; ADR 15 D2, D6): no server timer asks a machine
    // about branches. Each machine holds the refs to watch as its `git-watched-refs` setting and
    // reports a moved tip; this refreshes the issues watching it.
    const gitRefWatch = new GitRefWatch({
      store: this.store,
      refresh: async (id) => await issues.gitWorkflow.refreshGitState(id),
      settingChanged: async (machineId) =>
        await machineSettingsChanges
          .read()
          .changed('machine', machineId, GIT_WATCHED_REFS_SETTING_KEY),
    })
    this.gitRefWatch = gitRefWatch
    this.sessionFollower = new SessionFollower({
      feed: localRefreshOf(this.store),
      resident: (sessionId) => sessionsSvc.sessions.has(sessionId),
      residentIds: () => sessionsSvc.sessions.keys(),
      reactions: {
        drop: (session) => sessionsSvc.repository.evictResident(session),
        // A delete written by rows only, in any process (POD-8066): this process's resident
        // copy goes, then its parking facts (and its parent's, whose child stopped running) are
        // worked out again; the facts read the resident copies.
        remove: async (session) => {
          const parent = parkingFactsView(session).parentSessionId
          await sessionsSvc.tearDownDeleted(session)
          await this.parkingFacts.refresh(
            parent ? [session.sessionId, parent] : [session.sessionId],
          )
        },
      },
    })
    this.gitRefWatchRefresh = new GitRefWatchRefresh({
      readDefaultBase: async () =>
        (await this.store.settings.getSettings()).gitWorkflow.defaultParentBranch,
      invalidateRepos: async () => await this.store.repos.invalidateRegistry(),
      localRefresh: localRefreshOf(this.store),
      watch: gitRefWatch,
      connectedHere: () => machines.onlineMachineIds(),
    })
    const applySessionDerived = async (event: EventMap['issue.sessionDerived']): Promise<void> => {
      switch (event.kind) {
        case 'activity':
          await issues.gitWorkflow.onSessionActivity(event.sessionId)
          break
        case 'attention':
          await issues.gitWorkflow.onSessionAttention(event.sessionId)
          break
        case 'turnEnd':
          await issues.gitWorkflow.onSessionTurnEnd(event.sessionId)
          break
        case 'adoptWorktree': {
          // IN THE `sessionCwd` REPORT'S TRANSACTION (POD-8004): the adoption commits with the
          // report or not at all, and is guarded, so a report applied again adopts nothing.
          const issue = await issueAccess.getMeta(event.issueId)
          const folder = event.folder
          if (!issue || issue.archived || issue.worktreePath !== null || folder.kind !== 'worktree')
            break
          if (folder.repoRoot !== undefined && !machinePathsEqual(folder.repoRoot, issue.repoPath))
            break
          if (await issueAccess.isIssueWorktree(folder.cwd)) break
          // A daemon's worktree report: the server's own issue write.
          try {
            await issues.crud.update(writes.system('issues.server'), issue.id, {
              worktreePath: folder.cwd,
              machineId: event.machineId,
              ...(folder.branch ? { branch: folder.branch } : {}),
            })
          } catch (err) {
            // Refused before anything was written: the folder is still saved, nothing adopted.
            if (!(err instanceof IssueRefusal)) throw err
            log.info('worktree not adopted', { issueId: issue.id, reason: err.message })
          }
          break
        }
      }
    }
    this.offMemoryRefreshes.push(
      localRefreshOf(this.store).on(
        ['session'],
        async (change) => await issues.gitWorkflow.refreshSessionActivity(change),
      ),
    )
    const applyRuntimeDerived = async (event: EventMap['issue.runtimeDerived']): Promise<void> => {
      switch (event.kind) {
        case 'gitActivity':
          await issues.gitWorkflow.projectSessionGitActivity(event.sessionId, {
            ...(event.commits ? { commits: event.commits } : {}),
            ...(event.touched ? { touched: event.touched } : {}),
          })
          break
        case 'attention':
          await issues.gitWorkflow.onSessionAttention(event.sessionId)
          break
        case 'turnEnd':
          await issues.gitWorkflow.projectSessionTurnEnd(event.sessionId)
          break
      }
    }
    this.bus.on('issue.sessionDerived', applySessionDerived)
    this.bus.on('issue.runtimeDerived', applyRuntimeDerived)
    checkoutWrites.install(issues.reports.store)
    issueUploads.install(issues.crud)
    const issueSessionLifecycle = new IssueSessionLifecycle({
      workspaceId: this.store.workspaceId,
      store: this.store,
      issues,
      sessions: sessionsSvc,
      ledger: issueArbitration.ledger,
      arbitrate: (writer) => issueArbitration.wrap(writer),
    })
    sessionIssues.install(issueSessionLifecycle)

    // CREDENTIAL HEALTH (credential management §7, §8; Task 13). What a
    // rejected, expiring, renewed or removed credential does to its sessions,
    // its notices and the machines that hold a copy. The interaction aggregate
    // that flags a session is built later: a DEFERRED READ, on the terms of the
    // interaction sinks below.
    let interactionsRef: InteractionService | undefined
    // Removing what Podium placed on a machine is a machine command, made with its
    // `removal-pending` row; it waits for an offline machine (POD-8075).
    const credentialPlacements = new Placements({ store: this.store, now: () => this.now() })
    const credentialRestarts = new LifecyclePort<
      Pick<CredentialSwitcher, 'restartWithResume' | 'restartEnded'>
    >('credential restart workflow')
    // THE FLAG ON A SESSION THAT IS BEING STOPPED (POD-7591, POD-7594; `stop-flags.ts`).
    const raiseStopFlag = async (sessionId: SessionId, prompt: string): Promise<void> => {
      const spec = {
        kind: 'recovery' as const,
        payload: {
          v: 1 as const,
          reason: 'unknown' as const,
          prompt,
          offered: ['abandon' as const],
        },
      }
      await asSystemWrite(
        async () =>
          await interactionsRef?.ask({
            interaction: {
              ...spec,
              sessionId,
              source: 'protocol',
              answerable: 'keystroke-emulated',
              askedAt: new Date(this.now()).toISOString(),
              fingerprint: interactionFingerprint(sessionId, spec),
            },
          }),
      )
    }
    // The saved stops of an access change (POD-7880): a credential's, here; a member's, on a worker.
    const durableStops = new DurableStops({ store: this.store, now: () => this.now() })
    // Every process holds the input of a session with an open access stop, whoever saved it.
    this.accessStopHolds = new AccessStopHolds({
      store: this.store,
      released: (sessionId) => {
        void sessionsSvc.inbox.drain(sessionId).catch((err: unknown) => {
          log.warn('could not deliver input an access stop held', { sessionId, err })
        })
      },
    })
    const credentialHealth = new CredentialHealth({
      store: this.store,
      placements: credentialPlacements,
      durableStops,
      durableHolds: this.accessStopHolds,
      // The inbox (POD-6881). A notice is a synced record and renew, remove and
      // share are plain commands: the notice is the server's own write.
      notices: {
        emit: async (notice) => await asSystemWrite(async () => await notices.emitNotice(notice)),
        resolve: async (key) => await asSystemWrite(async () => await notices.resolveNotices(key)),
      },
      now: () => this.now(),
      ...(options.credentialProviderFetch ? { fetch: options.credentialProviderFetch } : {}),
      sessions: {
        liveSessionIds: (credentialId) =>
          this.store.sessions.liveSessionIdsOnCredential(credentialId),
        // From the session's facts, not the projected view: the status and phase
        // are all this needs. (The view once answered nothing with no active
        // admin, so with the only admin disabled none was stopped: POD-7594's
        // sole-admin trace, fixed in the view by POD-7597.)
        standing: async (sessionId) => {
          const session = await sessionsSvc.readSessionFactsById(sessionId)
          return session ? standingOf(session) : 'not-running'
        },
        // Stop the harness between turns and start it again under the same
        // session with its conversation resumed; the start material resolves the
        // credential afresh and so delivers the renewed secret. These are the
        // server's own session writes, which a renew or remove (plain commands)
        // set off: `asSystemWrite` is the sanctioned way out of that scope.
        // ONE restart path, the switch's (§9, epic Task 11): one `session.run`
        // command the daemon runs from stop to start (POD-7759); for a switch it
        // carries the conversation's move. Each session write inside is the
        // server's (`asSystemWrite`, below).
        restartWithResume: async (sessionId) =>
          await credentialRestarts.read().restartWithResume(sessionId),
        // A login switch saved on the row by any process (POD-8118): read from the row.
        conversationMovePending: async (sessionId) => {
          const row = await this.store.sessions.getSession(sessionId)
          return (
            row !== undefined && !row.deletedAt && row.pendingConversationMoveJson !== undefined
          )
        },
        // Judged as a launch is, from the durable row: no secret is read
        // (POD-7591). The credential and driver are the ones a revival reads.
        accessOf: async (sessionId) => {
          const row = await this.store.sessions.getSession(sessionId)
          return row ? await judgeSessionAccess(this.store, row) : { ok: true }
        },
        // A hold that ended without a stop: what it kept queued goes out now,
        // not at the next sweep.
        inputReleased: (sessionId) => {
          void sessionsSvc.inbox.drain(sessionId).catch((err: unknown) => {
            log.warn('could not deliver held input', { sessionId, err })
          })
        },
      },
    })
    planHealth.install(credentialHealth)
    credentialStops = credentialHealth
    // AN ACCESS STOP ON THIS PROCESS'S MACHINES (POD-7880): its flag once it is handed over, and
    // the row parked once the daemon ended the process.
    registerParkHandOver(this.store, async (command) => {
      const stop = accessStopOf(command)
      if (!stop) return
      if ('member' in stop.for) {
        const state = await this.store.users.accessState(stop.for.member)
        if (state === 'active') return
        await raiseStopFlag(stop.sessionId, ownerLeftFlagText(state, stop.mode))
        return
      }
      // The refusal came with the stop: it was judged once, where the stop was saved. A read
      // that fails still flags the session, under a plain name (POD-7591 review N-a).
      let credential: { label: string; status: string } | null | undefined
      try {
        credential = await this.store.credentials.get(stop.for.credential)
      } catch (err) {
        log.warn('could not read a withdrawn credential for its label', {
          err,
          sessionId: stop.sessionId,
        })
      }
      const label = credential?.label ?? 'its credential'
      const refusal = stop.for.refusal ?? (credential?.status === 'revoked' ? 'revoked' : undefined)
      if (refusal) {
        await raiseStopFlag(stop.sessionId, withdrawnFlagText(label, refusal, stop.mode))
        return
      }
      // A stop saved with no refusal: judged once here.
      const row = await this.store.sessions.getSession(stop.sessionId)
      const access = row ? await judgeSessionAccess(this.store, row) : { ok: true as const }
      if (access.ok) return
      await raiseStopFlag(stop.sessionId, withdrawnFlagText(label, access.refusal, stop.mode))
    })
    registerAccessStopHandlers(this.store, {
      stopped: async (stop) => {
        // The process ended and the row parks; the worktree stays as it is (a dirty tree must
        // not refuse this stop, nor a clean one be freed).
        const stopped = await asSystemWrite(
          async () =>
            await issueSessionLifecycle.stopSession({
              sessionId: stop.sessionId,
              keepWorktree: true,
              notifyOwner: true,
              processEnded: true,
            }),
        )
        if (!stopped.ok && stopped.reason !== 'unknown session') {
          log.warn('the row of a stopped session was not parked', {
            sessionId: stop.sessionId,
            reason: stopped.reason,
          })
        }
      },
    })
    // SWITCHING A SESSION TO ANOTHER CREDENTIAL (§9, epic Task 11). The switch itself is rows
    // only (POD-8118); what follows a restart (a hand-off) runs here, in the machine process.
    // Each session write is the server's (`asSystemWrite`), as the credential health restarts
    // above are.
    const switchView = (session: Session): SwitchSession => {
      const driverId = session.lifecycleDriverRequest()
      return {
        sessionId: session.sessionId,
        agentKind: session.agentKind,
        machineId: session.machineId,
        ownerUserId: session.ownerUserId,
        credentialId: session.credentialId ?? null,
        cwd: session.cwd,
        status: session.status,
        ...(session.resume ? { resume: session.resume } : {}),
        ...(driverId ? { driverId } : {}),
        ...(session.issueId ? { issueId: session.issueId } : {}),
        ...(session.title ? { title: session.title } : {}),
      }
    }
    const credentialSwitch = new CredentialSwitcher({
      store: this.store,
      writer: writes.system('sessions.lifecycle'),
      restarts: credentialHealth,
      sessions: {
        read: async (sessionId) =>
          await sessionsSvc.residency.withSession(sessionId, 'sessions.switchCredential', (s) =>
            s ? switchView(s) : undefined,
          ),
        standing: async (sessionId) => await credentialHealth.sessions.standing(sessionId),
        // THE RESTART (POD-7759): one `session.run` command whose daemon stops the old process
        // and starts the new one; nothing here parks it or waits for it.
        restart: async (sessionId) =>
          await asSystemWrite(async () => {
            const asked = await issueSessionLifecycle.resurrectSession({
              sessionId,
              replace: true,
            })
            return asked.ok && asked.requested
              ? { ok: true }
              : { ok: false, reason: asked.reason ?? 'the restart was not asked for' }
          }),
        stop: async (sessionId) => {
          await asSystemWrite(async () => await issueSessionLifecycle.stopSession({ sessionId }))
        },
        transcriptTail: async (sessionId, limit) =>
          (
            await rpc.readTranscript(
              { sessionId, direction: 'before', limit },
              { kind: 'system', id: 'credential-switch' },
            )
          ).items.flatMap((item) =>
            (item.role === 'user' || item.role === 'assistant') && item.text
              ? [{ role: item.role, text: item.text }]
              : [],
          ),
        startHandoff: async ({ from, credentialId, prompt }) =>
          await asSystemWrite(
            async () =>
              (
                await sessionsSvc.createSession({
                  ownerUserId: from.ownerUserId,
                  agentKind: from.agentKind,
                  cwd: from.cwd,
                  machineId: from.machineId,
                  ...(from.issueId ? { issueId: from.issueId } : {}),
                  ...(from.title ? { title: from.title } : {}),
                  initialPrompt: prompt,
                  credentialId,
                })
              ).sessionId,
          ),
      },
    })
    // CODEX ON A CHATGPT PLAN (§11 "Codex"; epic Task 15). A session gets a token
    // with at least SESSION_TOKEN_MIN_LEFT_MS left, and restarts with resume at a
    // turn boundary before the one its engine holds runs low.
    credentialRestarts.install(credentialSwitch)
    const planRenewal = new PlanSessionRenewal({
      now: () => this.now(),
      setTimer: realTimer(() => this.now()),
      restartAtTurnBoundary: async (sessionId) =>
        await credentialHealth.restartAtTurnBoundary(sessionId),
      onError: (err, sessionId) =>
        log.warn('could not restart a ChatGPT plan session for a fresh token', { err, sessionId }),
    })
    issueSessionToken = async (credentialId, to) => {
      const issued = await chatgptPlan.keeper.issue(credentialId, {
        minLeftMs: SESSION_TOKEN_MIN_LEFT_MS,
      })
      if (to.sessionId) {
        planRenewal.delivered(to.sessionId, issued.expiresAt, to.refresh ? 'refresh' : 'start')
      }
      return { secret: issued.token, expiresAt: issued.expiresAt }
    }
    // No forget on exit: a restart is a hibernate then a revival, and an exit
    // event arriving after the revival's delivery would erase the deadline that
    // delivery set. A deadline for a session that is not running does nothing.

    // THE SESSION LIFECYCLE CONTROLLER (ADR 12 D5 E1, POD-6356; POD-8158): makes a
    // session's desired state true through the daemon channel, on the machine's
    // `session-lifecycle` nudge (raised by the wish in any process; the hub's
    // handler is registered with the hub below) and whenever the machine attaches.
    // Counted here, not in its class (the census counts where relay.ts builds).
    countLiveConstruction('SessionLifecycleController')
    const sessionLifecycleController = new SessionLifecycleController({
      // From the ROW (POD-8158): a nudge may arrive before this process has seen its wish.
      read: async (sessionId) => snapshotOf(await this.store.sessions.getSession(sessionId)),
      pending: async (machineId) => await this.store.sessions.lifecyclePending(machineId),
      connected: (machineId) => machines.hasDaemon(machineId),
      // The wish's author names the stop in the freed worktree's audit trail (POD-1344).
      stop: async (sessionId, force, author) =>
        await issueSessionLifecycle.stopSession({
          sessionId,
          ...(force ? { force: true } : {}),
          ...(author ? { askedBy: author } : {}),
        }),
      hibernate: async (sessionId) => await sessionsSvc.hibernateSession({ sessionId }),
      // RUNNING IS ONE `session.run` COMMAND (POD-7680): created whether the machine is online
      // or not; the writer's `use` is checked when it is handed over (the kind's `recheck`,
      // and the agent's delegation in `prepare`).
      run: async ({ sessionId, lifecycle }) => {
        if (lifecycle.byUser === null) return { ok: false, reason: NO_LONGER_ALLOWED }
        return await issueSessionLifecycle.resurrectSession({
          sessionId,
          origin: 'desired-state',
          revision: lifecycle.revision,
          onBehalfOf: lifecycle.byUser,
          whenNotParked: 'run',
        })
      },
      openRun: async (sessionId) => await sessionsSvc.sessionRun.openRun(sessionId),
      cancelRun: async (id) => {
        await cancelMachineCommand(this.store, id)
      },
      // Read first: a start that waits on nothing opens no commit.
      endStartWait: async (sessionId) =>
        !!(await this.store.sessions.getSession(sessionId))?.startWaitsOn &&
        (
          await writes.system('sessions.lifecycle').commit({
            write: async (scope) => await endStartWait(this.store, scope, sessionId),
          })
        ).result,
      acknowledge: async (sessionId, ack) => {
        await sessionsSvc.acknowledgeDesiredState(
          writes.system('sessions.lifecycle'),
          sessionId,
          ack,
        )
      },
    })
    // The server's half of a run (POD-7680): the hand-over's setup and the end's settle, for
    // this process's store; the issue workflow and the reactions it needs.
    sessionsSvc.sessionRun.bindIssues(issueSessionLifecycle.sessionWorkflow())
    sessionsSvc.sessionRun.bindReactions({
      reconcile: (sessionId) => {
        sessionLifecycleController.reconcile(sessionId).catch((err) => {
          log.warn('session lifecycle reconcile after a run failed', { sessionId, err })
        })
      },
      wakeUnavailable: async (sessionId, reason) =>
        await messagesSvc.onWakeUnavailable(sessionId, reason),
      woke: async (sessionId) => await sessionsSvc.inbox.drain(sessionId),
      // A failed first start's row and its event were written by the run's end (POD-8068); the
      // in-process listeners of an exit (sign-in attempts, parking facts) are told here.
      startEnded: async (sessionId) => {
        this.bus.emit('session.exited', { sessionId, code: -1 })
      },
      // A new session's first run reached its machine (POD-8068): telemetry counts it, and a
      // login it needs on that machine is propagated.
      startHandedOver: ({ sessionId, agentKind, issueId, machineId, ownerUserId }) => {
        this.bus.emit('session.startHandedOver', {
          sessionId,
          agentKind,
          ...(issueId ? { issueId } : {}),
        })
        void Promise.resolve(
          loginPropagation.trigger({
            targetMachineId: machineId,
            agentKind,
            principalUserId: ownerUserId,
          }),
        ).catch((err: unknown) => log.warn('login propagation after a start failed', { err }))
      },
      // A restart's end (POD-7759): the credential switch's follow-up, from the stored command.
      restartEnded: async (ended) =>
        await asSystemWrite(async () => await credentialRestarts.read().restartEnded(ended)),
      // The agent that wrote a `running` wish narrows its writer's `use` (ADR 12 D5).
      delegationAllows: async (sessionId, machineId) => {
        const lifecycle = (await sessionsSvc.desiredStateOf(sessionId))?.lifecycle
        if (!lifecycle?.byAgent) return true
        const ownership = await ownershipSnapshotFromMachines(machines)
        const delegated = ownership.delegatedMachines?.(lifecycle.byAgent)
        return delegated === undefined || delegated.has(machineId)
      },
    })
    registerSessionRunHandlers(this.store, {
      handOver: async (command) => await sessionsSvc.sessionRun.handOver(command),
    })
    // What follows a run's end in this process, after the commit that wrote its columns.
    registerSessionRunFollowUps(this.store, {
      ended: async (ended) => await sessionsSvc.sessionRun.followUp(ended),
    })
    this.bus.on('machine.connected', ({ machineId }) =>
      sessionLifecycleController.reconcileMachine(machineId).catch((err) => {
        log.warn('session lifecycle reconcile on reconnect failed', { machineId, err })
      }),
    )

    // The `session.listChanged` republish tail is GONE (POD-1574). It re-derived
    // every issue's payload whenever the session list moved, gated by a dirty
    // check that no writer ever advanced. Neither `IssueProjection` (POD-797 removed
    // `sessions`/`sessionSummary`/`unread`) nor `IssueProjection` (never had one)
    // carries a session-derived field, so the tail had nothing to reconcile — and
    // the one time the gate did open, boot reconciliation had already published
    // the same rows (modules/issues/service/index.ts).
    // Unified messaging (#237), the locks and the mail commands: the api services' (POD-8187).
    const messagesSvc = data.services.messages
    const locks = data.services.locks
    const lockCommands = data.services.lockCommands
    // Facts about each person (POD-7745), and the memory section of the prompt
    // built from them (POD-7747): the launch instructions, `prime` and the
    // Concertmaster's marking message all read the one text.
    const personMemory = data.services.personMemory
    // The Concertmaster's attention reads its mark; the Concertmaster is built below.
    const concertmasterMark = new LifecyclePort<Pick<ConcertmasterService, 'isConcertmaster'>>(
      'concertmaster mark',
    )
    const memoryPrompt = data.services.memoryPrompt
    // A Concertmaster raises its person's attention (POD-7536) through the one
    // attention path: an ask opened, and a turn that ended with a say.
    const resultFacts = new NotificationArbiter(this.store.notificationFacts, () =>
      new Date(this.now()).toISOString(),
    )
    const concertmasterAttention = new ConcertmasterAttention({
      isConcertmaster: async (sessionId) =>
        await concertmasterMark.read().isConcertmaster(sessionId),
      session: async (sessionId) => {
        const row = await this.store.sessions.getSession(sessionId)
        if (row === undefined) return undefined
        return {
          ...(row.ownerUserId ? { ownerUserId: row.ownerUserId } : {}),
          name: row.name || row.title || machinePathBasename(row.cwd) || 'Concertmaster',
        }
      },
      latestSay: async (sessionId) => await this.store.concertmaster.latestSay(sessionId),
      claim: async (factKey, target, ttlMs) =>
        await asSystemWrite(async () => await resultFacts.claim(factKey, target, { ttlMs })),
      raise: (notice) => this.bus.emit('attention.raised', notice),
      now: () => this.now(),
    })
    // THE CONCERTMASTER (POD-7211): the mark on a session, and the curated
    // conversation its person reads instead of the transcript. Behind the
    // `concertmaster` feature, read on every call.
    const concertmaster = new ConcertmasterService({
      entries: this.store.concertmaster,
      enabled: () => featureEnabled('concertmaster'),
      now: () => this.now(),
      mint: () => randomUUID().slice(0, 8),
      session: async (sessionId) => {
        const row = await this.store.sessions.getSession(sessionId)
        return row === undefined
          ? undefined
          : {
              concertmaster: row.concertmaster === true,
              agentKind: row.agentKind,
              deleted: Boolean(row.deletedAt),
            }
      },
      setMark: async (writer, sessionId, on) =>
        await sessionsSvc.setConcertmaster(writer, { sessionId, concertmaster: on }),
      send: async (writer, from, input) => await messagesSvc.send(writer, from, input),
      message: async (id) => await messagesSvc.message(id),
      asked: async (sessionId, ask) => await concertmasterAttention.asked(sessionId, ask),
      // Its person's zone (POD-7719): the owner's own preference row, never the
      // instance blob's (an instance has no time zone of its own).
      timeZone: async (sessionId) => {
        const owner = (await this.store.sessions.getSession(sessionId))?.ownerUserId
        if (!owner) return undefined
        const zone = await this.store.settings.preferenceFor(asUserId(owner), 'timeZone')
        return typeof zone === 'string' ? zone : undefined
      },
      memory: async (sessionId) => await memoryPrompt.forMarkedSession(sessionId),
      memoryOfCreator: async (creatorSessionId) => await memoryPrompt.forPersonOf(creatorSessionId),
    })
    concertmasterMark.install(concertmaster)
    this.bus.on(
      'session.stateChanged',
      async (event) => await concertmasterAttention.stateChanged(event),
    )
    // A Concertmaster's desktop (POD-7526): who may act on it, routed to the
    // live session's machine.
    const desktop = new DesktopService({
      enabled: () => featureEnabled('concertmaster'),
      isConcertmaster: async (sessionId) => await concertmaster.isConcertmaster(sessionId),
      live: (sessionId) => {
        const session = liveSessions.get(sessionId)
        return session
          ? {
              sessionId: session.sessionId,
              machineId: session.machineId,
              cwd: session.cwd,
              person: desktopPersonKey(session.ownerUserId),
            }
          : undefined
      },
      supports: (machineId) => machines.daemonSupports(machineId, CAP_DESKTOP_V1),
      run: async (session, action) => await rpc.desktop(session, action),
      picture: (sessionId) => desktopTopic.frame(sessionId),
      supportsStream: (machineId) => machines.daemonSupports(machineId, CAP_DESKTOP_STREAM_V1),
    })
    queuedApplyHooks.spawnPrompt = async (writer, input) =>
      await messagesSvc.recordSpawnPrompt(writer, input)
    queuedApplyHooks.continueSession = autoContinueSender(messagesSvc)
    queuedApplyHooks.ownerPrompt = async (writer, input) =>
      await messagesSvc.recordOwnerPrompt(writer, input)
    queuedApplyHooks.sessionsRemoved = async (scope, sessionIds, opts) =>
      await messagesSvc.failMessagesToRemovedSessions(scope, sessionIds, opts)
    queuedApplyHooks.handingOn = async (writer, messageId, sessionId) =>
      await messagesSvc.onQueuedInputHandingOn(writer, messageId, sessionId)
    queuedApplyHooks.wakeUnavailable = async (sessionId, reason) =>
      await messagesSvc.onWakeUnavailable(sessionId, reason)
    queuedApplyHooks.applied = async (messageId, sessionId) =>
      await messagesSvc.onQueuedInputApplied(messageId, sessionId)
    queuedApplyHooks.provenLate = async (messageId, sessionId) =>
      await messagesSvc.onQueuedInputProvenLate(messageId, sessionId)
    queuedApplyHooks.idMatched = async (messageId, sessionId, proof) =>
      await messagesSvc.onQueuedInputIdMatched(messageId, sessionId, proof)
    queuedApplyHooks.disprovenLate = async (messageId, sessionId, reason, cause) =>
      await messagesSvc.onQueuedInputDisprovenLate(messageId, sessionId, reason, cause)
    queuedApplyHooks.accepted = async (messageId, sessionId, held) =>
      await messagesSvc.onQueuedInputAccepted(messageId, sessionId, held)
    queuedApplyHooks.injected = async (messageId, sessionId) =>
      await messagesSvc.onQueuedInputInjected(messageId, sessionId)
    queuedApplyHooks.unconfirmed = async (messageId, sessionId, reason) =>
      await messagesSvc.onQueuedInputUnknown(messageId, sessionId, reason)
    queuedApplyHooks.rejected = async (messageId, reason, cause) =>
      await messagesSvc.rejectQueuedInput(messageId, reason, cause)
    queuedApplyHooks.abandoned = async ({ sessionId, turnIds, reason }) =>
      await messagesSvc.onQueueDrainAbandoned(sessionId, turnIds, reason)
    // A live busy send can be in the message ledger without a SessionInbox row.
    // The exit event is the real boundary that hands that row to the durable FIFO.
    // The session inbox withdrew the row on the daemon's word (or no daemon
    // ever had it): the one way a queued message becomes cancelled (POD-4776).
    queuedApplyHooks.interrupted = async (messageId) =>
      await messagesSvc.onQueuedInputWithdrawn(messageId)
    queuedApplyHooks.typing = async (messageId, sessionId) =>
      await messagesSvc.onQueuedInputTyping(messageId, sessionId)
    queuedApplyHooks.interruptedPending = async (sessionId, messageId) => {
      try {
        await messagesSvc.cancelPendingOperatorMessage(
          writes.system('messages.delivery'),
          sessionId,
          messageId,
        )
      } catch (error) {
        // A concurrent boundary delivery or retraction can win the guarded
        // cancellation. Storage and notification failures must reach the caller.
        if (!(error instanceof Error) || error.message !== 'message is no longer queued') {
          throw error
        }
      }
    }
    // DELIVERY ELIGIBILITY FOLLOWS EVERY SAVED SESSION OR ISSUE CHANGE, WHICHEVER PROCESS
    // SAVED IT (POD-7843, a local refresh): the feed reads which records changed after the
    // workspace wake-up and this re-reads them. Session changes cover bind/live, resume-ref,
    // attachment/CWD and draft changes; issue changes cover worktree/archive/close and machine
    // placement; subscription changes cover a subscription to a task's mail (POD-7974). A target
    // whose mail waits for its recipient has no due job: one of these changes re-arms it. Each
    // pass makes ONE call per kind, and the targets with a waiting message get
    // their delivery job, due now (POD-7917): every serving process hears the same change, and
    // the job key makes it one row. A queued-input insert also changes its session record: the
    // process holding that machine's daemon drains the durable inbox, even when another process
    // already dispatched the mail.
    //
    // When the feed lost track (`all`), every target with a waiting message gets its delivery
    // job, due now, and the queued input retry is due now (POD-7916): they re-check waiting
    // messages and re-arm already queued inputs.
    //
    // A PASS THAT ENDED EARLY ON A RUNNING SESSION schedules the queued input retry a minute
    // ahead (POD-7916, design POD-7834 D10): nothing about an idle session may change to start
    // the pass again. One upsert, and only for a running session whose queue still holds a row;
    // an empty queue costs nothing beyond the pass's own read.
    const retryQueuedInputLater = async () => await scheduleQueuedInputRetry(this.store)
    this.offEligibilityRefresh = localRefreshOf(this.store).on(
      ['session', 'issueProjection', 'subscription'],
      async (change) => {
        if ('all' in change) {
          if (change.kind === 'session') {
            log.info(
              'the local refresh lost track of the change log; delivery jobs and queued input retry due now',
            )
            await this.store.messages.scheduleEveryWaitingTarget()
            await scheduleQueuedInputRetry(this.store, 0)
          }
          return
        }
        if (change.kind === 'issueProjection') {
          await messagesSvc.onIssuesEligibilityChanged(change.ids)
          return
        }
        // A subscription to a task's mail can end a hold for other people's sessions (POD-7974).
        if (change.kind === 'subscription') {
          await messagesSvc.onSubscriptionsEligibilityChanged(change.ids)
          return
        }
        // One read for the pass's sessions; a session no longer there is read by the service.
        const ids = change.ids.map(asSessionId)
        const found = new Map(
          (await sessionsSvc.sessionsById(ids)).map((session) => [session.sessionId, session]),
        )
        await messagesSvc.onSessionsEligibilityChanged(
          ids.map((sessionId) => {
            const session = found.get(sessionId)
            return session ? { sessionId, session } : { sessionId }
          }),
        )
        // The process that holds the machine asks for each changed session's next delivery
        // (POD-8062; rows only) or drains a shell's rows onto its terminal.
        for (const id of ids) {
          const session = found.get(id)
          if (!session?.machineId || !machines.hasDaemon(session.machineId)) continue
          if (session.agentKind === 'shell')
            await sessionsSvc.inbox.drain(id, { onEarlyEnd: retryQueuedInputLater })
          else await ensureDeliverCommands(this.store, id)
        }
      },
    )
    const workflows = data.services.workflows
    sessionInstructions.register({
      source: 'podium:issues',
      prepare: async () => ({ content: ISSUE_SYSTEM_POINTER }),
    })
    // The seat (POD-6108, D5): whether this session talks to the user or asks a
    // coordinator. Fixed at spawn like every source; `prime` carries the current
    // line when a coordinator appears later.
    sessionInstructions.register({
      source: 'podium:seat',
      prepare: async ({ sessionId, issueId }) =>
        issueId ? { content: seatText(await issues.reports.seatFor(sessionId, issueId)) } : null,
    })
    sessionInstructions.register({
      source: 'podium:workflow',
      prepare: async ({ sessionId, cwd, issueId, workflowRevisionId, existingOnly }) => {
        if (!(await featureEnabled('workflows'))) return null
        const prepared = existingOnly
          ? await workflows.prepareExistingSession({
              sessionId,
              ...(issueId ? { issueId } : {}),
            })
          : await workflows.prepareStart({
              sessionId,
              cwd,
              ...(issueId ? { issueId } : {}),
              ...(workflowRevisionId ? { explicitRevisionId: workflowRevisionId } : {}),
            })
        if (!prepared) return null
        return {
          content: prepared.prompt,
          ...(!existingOnly
            ? {
                afterSpawn: async () => {
                  await workflows.startRun({
                    sessionId,
                    onBehalfOf: (await sessionsSvc.sessionOwner(sessionId))?.owner ?? null,
                    cwd,
                    ...(issueId ? { issueId } : {}),
                    revisionId: prepared.revision.id,
                  })
                },
              }
            : {}),
        }
      },
    })
    // A Concertmaster's rules (POD-7211), for a marked session that is started
    // again. A session is marked after it exists, so a first start has none; the
    // mark itself briefs the running agent, and `prime` carries the rules too.
    // A teammate born marked (POD-7720) has them in its first prompt: its row is
    // written after these are prepared.
    sessionInstructions.register({
      source: 'podium:concertmaster',
      prepare: async ({ sessionId }) => {
        const rules = await concertmaster.rulesFor(sessionId)
        return rules === null ? null : { content: rules }
      },
    })
    // The memory section (POD-7747, design §7.1): what the session knows about its
    // person, read for the session's own owner. Before `podium:profile`, so the
    // profile's instructions still layer last. Phase 1: Concertmasters only.
    sessionInstructions.register({
      source: 'podium:memory',
      prepare: async ({ sessionId }) => {
        const content = await memoryPrompt.forSession(sessionId)
        return content ? { content } : null
      },
    })
    // LAST, so it layers after the issue rules and seat text (flight deck D4):
    // the registry keeps registration order.
    sessionInstructions.register({
      source: 'podium:profile',
      prepare: async ({ agentProfileId }) => {
        const content = await agentProfiles.instructionsFor(agentProfileId)
        return content ? { content } : null
      },
    })
    const messageGate = data.services.messageGate
    const readToolkit = new SessionReadToolkit({
      // Select on facts, wire only the survivors [POD-3857]; every selection is
      // a narrow read of the sessions it can name (POD-6160).
      readSessionFactsByIds: async (ids) => await sessionsSvc.readSessionFactsByIds(ids),
      readSessionFactsByIdPrefix: async (prefix) =>
        await sessionsSvc.readSessionFactsByIdPrefix(prefix),
      readSessionFactsByBirthRef: async (ref) => await sessionsSvc.readSessionFactsByBirthRef(ref),
      readSessionFactsByIssue: async (worktreePath, issueId) =>
        await sessionsSvc.readSessionFactsByIssue(worktreePath, issueId),
      readSessionFactsSpawnedBy: async (parentIds) =>
        await sessionsSvc.readSessionFactsSpawnedBy(parentIds),
      liveBusy: async (sessionIds) => {
        const readings = await savedReadings.readSavedReadings('session.activity', sessionIds)
        return new Set(
          [...readings]
            .filter(([, reading]) => reading.state === 'live' && reading.value.busy)
            .map(([id]) => asSessionId(id)),
        )
      },
      sessionById: async (sessionId) => await sessionsSvc.sessionById(sessionId),
      sessionsById: async (sessionIds) => await sessionsSvc.sessionsById(sessionIds),
      issues,
      messages: messagesSvc,
      sessionRefs: async (sessions) => await readSessionRefs(this.store, sessions),
      machineName: async (machineId) => await machines.machineName(machineId),
      machineOnline: (machineId) => machines.hasDaemon(machineId),
      events: this.store.events,
      // Tier-3 recap watermarks persist per (reader, target).
      watermarks: this.store.readWatermarks,
      readRepo: async (op, cwd, machineId) => await readRepo(op, cwd, undefined, machineId),
      readTranscript: async (input) =>
        await rpc.readTranscript(input, {
          kind: 'system',
          id: 'session-read-toolkit',
        }),
      now: () => new Date(this.now()).toISOString(),
    })

    const issueAttach = new IssueAttachOrchestrator({
      transact: async (work) => await this.store.transact(work),
      attention: issues.attention,
    })

    // Scheduled automations (#470). The spawn goes straight to
    // SessionLifecycle.createSession with its own provenance tag (the tRPC
    // `sessions.create` proc stamps spawnedBy 'user'), and the prompt rides the
    // durable outbox — see AutomationsService.spawn for why not initialPrompt.
    // A session still occupying the machine (anything but exited/hibernated)
    // makes the next occurrence a skipped_overlap rather than a pile-up.
    const automationService = data.services.automations
    // Approval broker (#410): agent-requested management ops.
    // An approval is an effect record with a human gate (POD-6674): its executor
    // registers below with the other effect kinds.
    const approvals = data.services.approvals
    const issueCommands = data.services.issueCommands
    this.issues = issues
    this.issueCommands = issueCommands
    // Layout service is composed here (not reached from tRPC via sessionStore) so
    // the transport only names familyState(ctx).modules.layout — router-triple-access.
    const layout = data.services.layout
    // ONE-SHOT EFFECTS AS DATA (ADR 12 D5 E2, POD-6357). Every write to the
    // effects table reaches the feed inside its own transaction; the runner is
    // the local refresh trigger and the recovery sweep. Kinds register their
    // executors on `modules.effects.executors`.
    this.effectsRunner = new EffectsRunner({
      repo: this.store.effects,
      localRefresh: localRefreshOf(this.store),
      writer: writes.system('effects.runner'),
      registry: effectExecutors,
      now: this.now,
      ...(options.holds === undefined
        ? {}
        : {
            holdRun: (
              (holds) => () =>
                holds.effect()
            )(options.holds),
          }),
      onLeftRunning: () => this.requestRecovery(),
    })
    /**
     * Write one effect record, in the caller's unit of work when one is open:
     * the kind's schema and deadline apply, and the trigger runs it after the
     * commit (never for a rollback). For the server's own records and for a sync
     * command whose handler asks for an effect as part of its write (a dock
     * shell's start, POD-6419), attributed to whoever the caller names. Written
     * through `writer` (ADR 12 D9): the command's own, or a declared origin's.
     */
    const createEffectInUnit = async (
      writer: Pick<LedgerWriter, 'commit'>,
      effect: {
        readonly id: string
        readonly kind: string
        readonly target: EffectTarget
        readonly input: unknown
        readonly createdBy: UserId | null
        readonly actor: string
      },
    ) => {
      const executor = effectExecutors.get(effect.kind)
      if (executor === undefined) throw new Error(`effects: no executor for ${effect.kind}`)
      const now = this.now()
      const insert = async (scope: WriteScope) =>
        await this.store.effects.insert(
          scope,
          {
            id: effect.id,
            kind: effect.kind,
            target: effect.target,
            input: executor.input.parse(effect.input),
            deadlineAt: effectDeadlineAt(now, executor.deadlineMs),
            createdBy: effect.createdBy,
            actor: effect.actor,
          },
          now,
        )
      return (await writer.commit({ write: insert })).result
    }
    // THE SYNC WRITE ENTRY POINT (ADR 12 D2, POD-6273): the api services' (POD-8186), with the
    // registrations every process serves. The families this registry still serves register on
    // its registry below, so the relay arm and tRPC reach one entry.
    const syncWrite = data.services.syncWrite
    // Same composition seam for the read-cursor family (POD-1380).

    // Server-owned dock-shell mapping (POD-4436): per user, per worktree →
    // shell session, so the same dock shell opens on every device. Its write
    // runs on the sync write entry point (POD-6419): the shell's start is a
    // `session.launch` effect record created in that write, and the spawn runs
    // after the commit. A mapped shell whose start is still pending or running
    // is live: its row is born when the start succeeds.
    const dockShells = data.services.dockShells

    /**
     * DURABLE OPERATIONS (POD-2097/POD-2098). The kinds this binary knows, `update` and
     * `server-move`, are the installation's (POD-8148): its services register them below.
     */
    // Declared before the engine it reads and after the service it drives, which
    // is the only order the cycle allows: the engine's `onChanged` has to be
    // able to reach the reconciler, and the reconciler has to be able to ask the
    // engine whether an operation is active. Both reads are lazy, so neither
    // half captures the other's construction moment.
    const updateReconciliation = new LifecyclePort<{
      readonly reconciler:
        | Pick<UpdateReconciler, 'onOperationStarted' | 'onOperationSettled'>
        | undefined
    }>('update transition reconciliation')
    const operationsModule = createOperations({
      store: this.store.operations,
      startCleanupWorker: !backgroundDisabled,
      onChanged: updateOperationObserver(
        updatesService,
        () => updateReconciliation.read().reconciler,
      ),
    })
    operations = operationsModule
    /**
     * THE INSTALLATION'S SERVICES (POD-8148, installation-services.ts): the server move, the
     * standing update reconciliation and the `update` / `server-move` operation kinds. Built
     * by the installation on this workspace's parts, here, where the engine exists and before
     * the boot recovery runs: a record or an operation adopted at boot finds its kind. None on
     * a server without its own machine.
     */
    const buildInstallation =
      options.installation === undefined
        ? this.capabilities.hostMachine
          ? buildInstallationServices
          : null
        : options.installation
    const installation = buildInstallation?.({
      store: this.store,
      instanceId: options.instanceId,
      targetVersion: options.targetVersion,
      feedIdentity: async () => await feedPosition.identity(),
      machines,
      rpc,
      daemonLinks: this.daemonLinks,
      clients: clientRegistry,
      clientRelocationCodes: options.clientRelocationCodes,
      memory,
      localDaemonPortableState: () => this.localDaemonPortableState,
      backgroundFileWork: options.backgroundFileWork,
      portableStateFence,
      afterServerMoveJournalCommitted: options.afterServerMoveJournalCommitted,
      updates: updatesService,
      operations: operationsModule,
    })
    updateReconciliation.install({ reconciler: installation?.updatesReconciler })
    /**
     * The wave's own events are the operation's heartbeat (§3.3). Wired to the
     * daemon frames and the connection edges rather than to a poll, so a step's
     * liveness is a fact about the fleet and not about who happens to be
     * watching the panel.
     */
    const updateFleetBridge = createUpdateFleetBridge({
      engine: operationsModule.engine,
      updates: updatesService,
    })
    // A PUBLISH, A RE-RESOLVE OR A WITHDRAWAL, all three (POD-3040). It does the
    // ordinary fleet pass and, before it, corrects any deferred promise the
    // moved target has just falsified — including one left by an update that
    // already finished, which is what an all-offline fleet always leaves.
    targetChanged = async () => {
      await updateFleetBridge.onTargetChanged()
    }
    this.bus.on('machine.connected', ({ machineId }) => {
      // The daemon's hello — and therefore the version it just booted with — is
      // already recorded by the time this fires: `recordHelloBuild` precedes
      // `attachDaemon` in the handshake, and `attachDaemon` is what emits this.
      // Independent: the bridge projects the active operation; the reconciler
      // checks operationActive before granting and keeps its queue paused while
      // that operation owns the fleet. EventBus.emit observes this promise but
      // deliberately does not wait for either task (rule 51 case 3).
      return Promise.all([
        updateFleetBridge.onFleetChanged(),
        installation?.updatesReconciler.onMachineConnected(machineId),
      ])
    })
    this.bus.on('machine.disconnected', () => updateFleetBridge.onFleetChanged())

    /**
     * THE PendingInteraction AGGREGATE (POD-2020, spec §4).
     *
     * Composed HERE, after `sessionsSvc` and `rpc`, because answering routes
     * through the existing delivery gate and synthesis reads the transcript
     * tail. Its two inputs are BUS SUBSCRIPTIONS, not calls from anywhere:
     * nothing in the existing state-change or session-exit paths knows this
     * module exists, which is what makes "the aggregate observes; existing UI
     * behavior is unchanged" structural rather than careful.
     */
    const interactions = data.services.interactions
    interactionsRef = interactions
    /**
     * THE PROTOCOL ASK INGRESS, BOUND (POD-2023).
     *
     * A server-family driver's asks arrive as `runtimeInteractionAsked` frames
     * and land in the aggregate with the DRIVER's own id, `source: 'protocol'`
     * and `answerable: 'structured'` — the fields the driver already set,
     * carried rather than re-derived. Nothing here synthesizes: a protocol ask
     * has a real request id, which is the identity `hasReliableIdentity`
     * branches on when it decides whether to dedupe by fingerprint.
     */
    sessionsSvc.interactionAnswer = (input) => interactions.answerChoices(input)
    sessionsSvc.pendingQuestion = async (sessionId) =>
      (await interactions.listOpen(sessionId)).find((row) => row.kind === 'question') ?? null
    sessionsSvc.interactionAsk = (msg) => {
      // LOGGED, NOT SWALLOWED (POD-2023 review, 7.2). This frame is classified
      // `control.entity` on the argument that "a dropped one would leave a
      // session blocked with nothing on any surface saying so" — so a write that
      // REJECTS is exactly the case the classification is about, and dropping it
      // into an unhandled rejection would make the aggregate's own failure the
      // one thing nobody is told about.
      void interactions
        .ask({ interaction: { ...msg.interaction, sessionId: msg.sessionId } })
        .catch((err: unknown) => {
          log.error('protocol interaction ask failed to reach the aggregate', {
            err,
            sessionId: msg.sessionId,
            kind: msg.interaction.kind,
          })
        })
    }
    /**
     * THE FAILURE SINK, BOUND (POD-2414).
     *
     * Every coarse turn boundary the runtime event gate commits reaches the
     * aggregate: a `needs-human` failure opens an ask, and a turn that starts or
     * completes closes the stale login/recovery row it left behind. AWAITED by
     * the gate's projector — its durable cursor does not advance until this
     * resolves — which is what makes a failure survive a crash between the
     * event's commit and its materialization.
     *
     * The provider hint is the session's own harness, so a `login` ask names the
     * credential a person actually has to refresh instead of echoing a failure
     * reason back at them.
     */
    sessionsSvc.interactionTurn = async (msg) => {
      const provider = (await sessionsSvc.sessionById(msg.sessionId))?.agentKind
      return await interactions.onTurnEvent({
        sessionId: msg.sessionId,
        ev: msg.ev,
        at: msg.at,
        ...(provider ? { provider } : {}),
      })
    }
    /**
     * THE RESOLUTION SINK, BOUND (POD-2414). A protocol ask answered inside the
     * harness's own UI retires here; without it the aggregate could only ever
     * open one of those rows.
     */
    sessionsSvc.interactionResolved = async (msg) => {
      await interactions.onInteractionResolved(msg)
    }
    /**
     * A RUNTIME EVENT THE BOARD PROJECTION SET ASIDE (POD-7763), told to the
     * person the session's machine runs for (its owner when the machine has
     * nobody), as the server's own write. The notice's key makes a repeat a
     * no-op.
     */
    sessionsSvc.runtimeProjectionParked = async (parked) => {
      const session = await this.store.sessions.loadSession(parked.sessionId)
      if (!session) return
      const recipient =
        (await this.store.machines.custodian(session.machineId)) ?? session.ownerUserId
      if (!recipient) return
      await asSystemWrite(
        async () => await notices.emitNotice(runtimeEventSetAsideNotice(parked, recipient)),
      )
    }
    // Retain the interaction reaction in the frame's operation, including its async reads and writes.
    this.bus.on('session.stateChanged', async (e) => {
      await interactions.onStateChanged({ sessionId: e.sessionId, prev: e.prev, next: e.next })
    })
    // CREDENTIAL HEALTH ON THE SESSION STREAM (§7, §8). An error that names the
    // credential (a rejection, a limit) is noted; a turn boundary runs a restart
    // or stop that was waiting for it.
    this.bus.on('session.stateChanged', ({ sessionId, prev, next, ownerUserId }) => {
      const boundary = CREDENTIAL_TURN_BOUNDARY.has(next.phase)
      const enteredError = next.phase === 'errored' && next.error && prev?.phase !== 'errored'
      if (!(boundary && !CREDENTIAL_TURN_BOUNDARY.has(prev?.phase ?? 'unknown')) && !enteredError) {
        return
      }
      void (async () => {
        // Facts, not the projected view: the credential is all this needs.
        const session = await sessionsSvc.readSessionFactsById(sessionId)
        const credentialId = session ? credentialNamedBy(session) : null
        if (enteredError && next.error && credentialId) {
          const failure = classifyCredentialFailure({ errorClass: next.error.class })
          if (failure !== 'other') {
            await credentialHealth.noteFailure({
              credentialId,
              failure,
              reason: formatAgentError(next.error),
              ...(ownerUserId ? { actorUserId: ownerUserId } : {}),
              sessionId,
            })
          }
        }
        if (boundary) await credentialHealth.onTurnBoundary(sessionId, credentialId)
      })().catch((err: unknown) => {
        log.warn('credential health on a session state change failed', { sessionId, err })
      })
    })
    this.modules = {
      workspaceId: this.store.workspaceId,
      effects: {
        executors: effectExecutors,
        runner: this.effectsRunner,
        get: async (id) => await this.store.effects.get(id),
        awaitSettled: async (id, timeoutMs, signal) =>
          await awaitEffectSettled(
            { repo: this.store.effects, localRefresh: localRefreshOf(this.store) },
            id,
            timeoutMs,
            signal,
          ),
        newestOnTarget: async (kind, target, phase) =>
          await this.store.effects.newestOnTarget(kind, target, phase),
        createAsSystem: async (effect) =>
          await createEffectInUnit(writes.system('effects.system'), {
            ...effect,
            createdBy: null,
            actor: attributionOf(systemPrincipal(this.store.workspaceId, effect.job)).actor,
          }),
        createInUnit: async (writer, effect) => await createEffectInUnit(writer, effect),
      },
      bus: this.bus,
      funnel,
      sessions: sessionsSvc,
      savedReadings,
      machines,
      checkouts: this.checkouts,
      updates: updatesService,
      operations: operationsModule,
      ...(installation ? { updatesReconciler: installation.updatesReconciler } : {}),
      updateFleetBridge,
      rpc,
      machineQueries,
      readRepo,
      costs: new CostService(this.store, machineQueries),
      credentialHealth,
      credentialSwitch,
      chatgptPlan,
      ...(installation ? { serverTransfer: installation.serverTransfer } : {}),
      loginPropagation,
      nativeLogin,
      memory,
      hosts,
      hostMetrics,
      settings,
      layout,
      syncWrite,
      lifecycleWishes: this.services.lifecycleWishes,
      shellImageUploads: shellImageUploads({
        store: this.store,
        submit: async (principal, input) =>
          await syncWrite.submitDetailed(input, principal, 'trpc'),
      }),
      dockShells,

      reactions,
      notify,
      notices,
      concertmaster,
      personMemory,
      memoryPrompt,
      desktop,
      issues,
      agentProfiles,
      issueSessionLifecycle,
      sessionLifecycleController,
      issueCommands,
      approvals,
      interactions,
      workflows,
      locks,
      lockCommands,
      messages: messagesSvc,
      messageGate,
      readToolkit,
      issueArtifacts,
      pendingUploads,
      automations: automationService,
      perf,
      logs,
      sessionToolMounts,
      sessionToolTokens,
      clientLogLevels,
      fleetLogs,
      fleetLogLevels,
      mutations,
    }
    // THE API SERVICES' PORTS, BOUND TO THIS PROCESS'S LIVE PARTS (POD-8187; `api-ports.ts`).
    // Each closure is the one this registry built its services with before; each owner in the
    // port table replaces a group with rows and removes it here. Released at dispose.
    const ports = data.ports
    this.apiPorts = ports
    data.services.machineQueries.bindLive(machineQueries)
    ports.sessionFacts.bind(sessionsSvc)
    ports.sessionWrites.bind({
      setSessionIssueId: (writer, sessionId, issueId) =>
        sessionsSvc.setSessionIssueId(writer, sessionId, issueId),
      setArchived: (writer, input) => sessionsSvc.setArchived(writer, input),
      clearOffer: (writer, sessionId) => sessionsSvc.clearOffer(writer, sessionId),
      archiveSession: (writer, sessionId) => sessionsSvc.state.setArchived(writer, sessionId, true),
    })
    ports.sessionRuns.bind({
      createSession: (input) => sessionsSvc.createSession(input),
      launchCredential: (ref, owner) => sessionsSvc.launchCredential(ref, owner),
      isAgentDriven: (sessionId) => sessionsSvc.receiptSender.onContract(sessionId),
      findRepoOnMachine: async (repoPath, machineId) =>
        await sessionsSvc.workspace.findRepoOnMachine(repoPath, machineId),
      // A Concertmaster's lasting teammate (POD-7720): checked and briefed by the Concertmaster
      // service, refused in the mail command's own words.
      concertmasterTeammate: async (creatorSessionId, input) => {
        try {
          return await concertmaster.teammate(creatorSessionId, input)
        } catch (error) {
          if (error instanceof ConcertmasterRefusal) {
            throw new MailRefusal(error.kind, error.message)
          }
          throw error
        }
      },
      refuseUnplaceable: async (principal, input) =>
        await refuseUnplaceable(this.modules, principal, input),
      settledSpawnLaunch: async (effectId) => await settledSpawnLaunch(this.modules, effectId),
    })
    ports.sessionInbox.bind(sessionsSvc)
    ports.machineLinks.bind(machines)
    ports.daemonRpc.bind(rpc)
    ports.transcriptLake.bind(transcriptLake)
    ports.answers.bind({
      deliver: async (input) =>
        await deliverAnswerToSession(
          {
            getSession: async (id) => await sessionsSvc.sessionById(id),
            sessions: sessionsSvc,
            messages: messagesSvc,
            writer: writes.system('messages.server'),
            rpc: {
              readTranscript: async (readInput) =>
                await rpc.readTranscript(readInput, { kind: 'system', id: 'interaction-answer' }),
            },
          },
          input,
        ),
      // THE SCREEN-READ MENU'S ANSWER ROUTE (POD-2414): a dialog the CLI draws itself has no
      // AskUserQuestion in the transcript; the keystroke path is the same.
      deliverNativeMenu: async (input) => {
        const state = (await sessionsSvc.sessionById(input.sessionId))?.agentState
        return deliverToNativeMenu(
          {
            getState: () => state,
            // An answer run after its record committed: the server's own.
            answer: (answerInput) =>
              sessionsSvc.answerAskUserQuestion({
                ...answerInput,
                writer: sessionsSvc.serverWriter,
              }),
          },
          input,
        )
      },
      // THE INTERNAL LIVE SESSION, not `sessionById`: the public projection omits
      // `hasBoundDriver` (POD-3739).
      contractRouted: async (sessionId) =>
        sessionsSvc.sessions.get(sessionId)?.hasBoundDriver === true,
      // STRUCTURED DELIVERY (POD-2023): the reply over the driver's own protocol.
      deliverStructured: async (input) =>
        await sessionsSvc.inbox.deliverInteractionAnswer(
          { ...input, writer: sessionsSvc.serverWriter },
          () =>
            sessionsSvc.runtimeGateway.answer({
              sessionId: input.sessionId,
              interactionId: input.interactionId,
              principal: { kind: input.principal.kind, ref: input.principal.principalRef },
              answer: input.answer as unknown as Record<string, unknown>,
            }),
        ),
      // Tray answer delivery (issue #53): the shared answer_question matching path, with text
      // fallback (POD-4846). The caller's reach was checked from rows before this.
      answerSessionQuestion: async (writer, sessionId, answer, caller) => {
        const r = await deliverAnswerToSession(
          {
            getSession: async (id) => await sessionsSvc.sessionById(id),
            sessions: sessionsSvc,
            messages: messagesSvc,
            writer,
            rpc: {
              readTranscript: async (input) =>
                await rpc.readTranscript(input, { kind: 'system', id: 'issue-answer-delivery' }),
            },
          },
          {
            sessionId,
            answer,
            principal: await sessionsSvc.inboxPrincipalForCapability(caller.capability),
            textFallback: true,
          },
        )
        return r.ok ? { ok: true, via: r.via } : r
      },
    })
    ports.issueSessions.bind({
      onIssueClosed: async (input) => await issueSessionLifecycle.stopClosedIssue(input),
      deleteIssue: async (writer, id, by) =>
        await issueSessionLifecycle.deleteIssue(writer, id, by),
      restoreIssue: async (writer, id) => await issueSessionLifecycle.restoreIssue(writer, id),
      stopIssueSessions: async (input) => await issueSessionLifecycle.stopIssue(input),
      attachSession: async (caller, input) => await issueAttach.execute(caller, input),
    })
    ports.modelCalls.bind({
      complete: async (input) =>
        await complete(
          {
            store: this.store,
            onMachine,
            chatgptPlan: chatgptPlan.keeper,
            // A provider that rejects the credential, or reports a limit (§7).
            onCredentialFailure: async (failure) => await planHealth.read().noteFailure(failure),
          },
          input,
        ),
    })
    ports.updateTarget.bind({
      refreshTarget: async (channel) => await updatesService.refreshTarget(channel),
    })
    ports.effectKinds.bind({ executor: (kind) => effectExecutors.get(kind) })
    // THE SYNCED WRITES are the api services' registrations (POD-8187); a family that still
    // reads the registry's services reaches them through this port.
    const fleetRepos = new RepoRegistry(this, this.store)
    ports.registry.bind({ modules: () => this.modules, fleetRepos: () => fleetRepos })
    const processReadState: HostState = { hosts, issues }
    processTopic.installReaders({
      roots: (id) => memoryBreakdownRoots(this.store, id),
      reclaim: (id) =>
        HOST_COMMANDS_TRPC.reclaimInventory.handler(processReadState, { machineId: id }),
      fallback: (id) => machineQueries.ask(MACHINE_QUERY_KINDS.hostMemoryBreakdown, id, {}),
    })
    // `records.session.*` is the api services' (POD-8158); what it still does through this
    // registry (archived, work state, kill) is installed for as long as the registry lives.
    this.uninstallSessionRecordLive = data.services.sessionRecordLive.install(
      sessionRecordLiveFor(
        () => this.modules,
        (machineId) => this.modules.machines.hasDaemon(machineId),
      ),
    )
    // The effect kinds (POD-6394..6396): each family registers its executors.
    registerIssueGitEffects({ modules: () => this.modules })
    // The issue commands that act on machines (POD-6414).
    registerIssueWorkEffects({ modules: () => this.modules, users: this.store.users })
    // Adding, publishing and removing an issue's artifacts (POD-6420).
    registerIssueArtifactEffects({ modules: () => this.modules, users: this.store.users })
    // Filing a task and starting its first agent at once (POD-6410).
    registerIssueStartEffect({ modules: () => this.modules, users: this.store.users })
    // Starting a session is an effect record too (POD-6398).
    this.modules.sessionLaunches = registerSessionLaunchEffect({
      modules: () => this.modules,
      users: this.store.users,
    })
    // Stop names the turn it is for, and is a machine command whose end ends it (POD-7675).
    registerSessionInterruptEffect({
      localRefresh: localRefreshOf(this.store),
      modules: () => this.modules,
      now: this.now,
      store: this.store,
      ...(options.sessionInterruptGraceMs !== undefined
        ? { graceMs: options.sessionInterruptGraceMs }
        : {}),
    })
    // An agent's approval request is an effect record with a human gate (POD-6674).
    effectExecutors.register(approvals.executor())
    // Answering an agent's question, every way Podium answers (POD-6415).
    registerSessionAnswerEffect({
      modules: () => this.modules,
      users: this.store.users,
      deliverMenuText: async ({ sessionId, answer, principal }) => {
        const r = await deliverAnswerToSession(
          {
            getSession: async (id) => await sessionsSvc.sessionById(id),
            sessions: sessionsSvc,
            messages: messagesSvc,
            writer: this.writes.system('messages.server'),
            rpc: {
              readTranscript: async (input) =>
                await rpc.readTranscript(input, { kind: 'system', id: 'answer-delivery' }),
            },
          },
          { sessionId, answer, principal },
        )
        if (!r.ok) return r
        if (r.via !== 'menu') return { ok: false, message: 'failed: unexpected delivery path' }
        return { ok: true, choices: r.choices, ...(r.note ? { note: r.note } : {}) }
      },
    })
    // Moving a session to another machine (POD-6422).
    registerSessionHandoffEffect({
      modules: () => this.modules,
      users: this.store.users,
      store: this.store,
    })
    // Software update and server move start from effect records; the
    // Operations engine is their executor (ADR 12 D5 E3, POD-6358).
    this.modules.updateEffects = registerUpdateEffect({
      executors: effectExecutors,
      runner: this.effectsRunner,
      engine: operationsModule.engine,
      hostMachine: this.store.hostMachine,
      installed: installation !== undefined,
    })
    registerServerMoveEffect({
      executors: effectExecutors,
      engine: operationsModule.engine,
      modules: () => this.modules,
      roleOf: async (userId) => await this.store.users.roleOf(userId),
    })
    // Scans and clones on a machine (POD-6396).
    this.repoDiscovery = new MachineRepoDiscovery({
      listRepos: async () => await this.store.repos.listRepos(),
      // Through the registry's write funnel: a discovered or healed repo's
      // record commits with its row. Bare writes left it off the feed until
      // the next boot reconcile (POD-6769's finding).
      addRepo: async (path, machineId, originUrl) => {
        await this.commitServerRepoWrite(
          async () => await this.store.repos.addRepo(path, machineId, originUrl),
        )
      },
      removeRepo: async (path, machineId) =>
        await this.commitServerRepoWrite(
          async () => await this.store.repos.removeRepo(path, machineId),
        ),
      // Liveness probed on the MACHINE (POD-1498), never inferred from scan coverage:
      // the `dir.browse` query answers from that daemon's own filesystem, and a
      // directory that is gone is a `failed` answer. Any other refusal is a failure to
      // answer, thrown, which the caller treats as "cannot tell" and declines to heal.
      pathExists: async (path, machineId) => {
        try {
          await this.modules.machineQueries.ask(MACHINE_QUERY_KINDS.dirBrowse, machineId, { path })
          return true
        } catch (error) {
          if (error instanceof MachineQueryRefused && error.reason === 'failed') return false
          throw error
        }
      },
      scanRepos: async (roots, opts, machineId) =>
        await scanCheckouts(this.modules.machineQueries, machineId, { roots, ...opts }),
      machineNames: async (ids) => await this.modules.machines.machineNames(ids),
      log: (message) => repoDiscoveryLog.info(message),
    })
    registerDiscoveryEffects({
      modules: () => this.modules,
      discovery: this.repoDiscovery,
    })
    // A machine's update (POD-6417).
    registerMachineUpdateEffect({
      modules: () => this.modules,
      roleOf: async (userId) => await this.store.users.roleOf(userId),
      servesHub: () => options.servesHub !== false,
    })
    const agentRelayGate = new AgentRelayGate({
      // issues/repos ops run through the registry dispatcher (guard + schema +
      // handler, router-equal); the sessions slice exposes ONLY real-turn
      // delivery (sendText/resumeAndSend/continue — never spawn/kill/archive or
      // raw PTY input), scope-gated
      // against the TARGET session's issue exactly like an issue write
      // (RELAY_ALLOWED lists the exposed procedures).
      dispatch: makeAgentRelayDispatch({
        quotaFor: async (user) =>
          await this.store.quotaHistory.readings(await this.store.machines.custodyMachineIds(user)),
        workspaceId: this.store.workspaceId,
        approvals,
        featureStates: async () => getFeatureStates(await this.store.settings.getSettings()),
        featureEnabled,
        issueCommands,
        issues,
        listRepos: async () => await this.store.repos.listRepos(),
        lockCommands,
        messageGate,
        // A getter, not `this.modules`: the field is filled just above and the
        // arm only runs per request, long after — but the arm is BUILT here, so
        // it must not capture the value.
        modules: () => this.modules,
        services: data.services,
        readToolkit,
        sessionsSvc,
        store: this.store,
        workflowCallerForCapability,
        workflows,
      }),
      capabilityForSession: (sessionId, machineId, bound) =>
        sessionsSvc.capabilityForSession(sessionId, machineId, bound),
      toMachine: (machineId, msg) => machines.toMachine(machineId, msg),
      // Self-stop kill only after agentRelayResult is on the wire.
      // POD-3989: graceful lifecycle(stop) first, kill frame as escalation.
      afterSuccessfulReply: (msg, result) => {
        if (!result || typeof result !== 'object') return
        if ((result as { deferredKill?: boolean }).deferredKill !== true) return
        if (!(msg.router === 'sessions' || msg.router === 'issues') || msg.proc !== 'stop') return
        // `issues.stop` as an effect record (POD-6414) left the caller's own
        // session running: its `desired: stopped` now, as itself.
        const self = result as { selfStopPending?: boolean; force?: boolean }
        if (msg.router === 'issues' && self.selfStopPending === true) {
          void finishSelfStop(this.modules, msg.sessionId, self.force === true).catch(() => {})
          return
        }
        // `sessions.stop` of its own session (POD-8158 D): the wish was written under the
        // controller's self-stop mark; the reply is out, so it is stopped now.
        void this.modules.sessionLifecycleController
          .finishSelfStop(msg.sessionId)
          .catch((err: unknown) => log.warn('a self-stop could not be finished', { err }))
      },
    })
    // The durable queued-row pass runs in `hydrate`. Called here it
    // was never awaited, so it raced the rest of boot AND the catch below it was
    // dead -- an unawaited rejection cannot be caught by the try that started it.
    this.steward = new StewardService({
      writer: this.writes.system('steward'),
      principal: systemPrincipal(this.store.workspaceId, 'steward'),
      store: this.store.events,
      facts: this.store.notificationFacts,
      messages: this.store.messages,
      issues,
      // The cheap fleet read [POD-3857]: the steward nudges running sessions
      // from facts and looks parked ones up by id (POD-6160).
      runningSessionFacts: () => sessionsSvc.runningSessionFacts(),
      readSessionFactsByIds: async (sessionIds) =>
        await sessionsSvc.readSessionFactsByIds(sessionIds),
      // The by-id read [POD-1646]: one session, not the full pass.
      sessionById: async (sessionId) => await sessionsSvc.sessionById(sessionId),
      sessionOwner: async (sessionId) => (await sessionsSvc.sessionOwner(sessionId))?.owner,
      // The steward's notices are messages from `system:steward` (POD-4846):
      // stored under their derived id, enveloped, delivered and followed like
      // mail. Wake notices resurrect a parked session through the mail wake path.
      sendNotice: stewardNoticeSender(messagesSvc, this.writes.system('steward')),
      // The `notify` switch's external push (#470) — injected, not
      // imported, so the steward's unit tests never touch ntfy.
      notify: (ownerUserId, notice) => notify.notifyExternal(notice, ownerUserId),
      getSettings: async () => await this.store.settings.getSettings(),
      // Deterministic ack fallback (#237): stitch issue
      // stage + last commit (best-effort daemon git) into the system notice.
      messaging: {
        ackFallback: (sessionId, outcome, notificationFact) =>
          void (async () => {
            if ((await messagesSvc.settleNotifiable(sessionId)).length === 0) return
            const meta = await sessionsSvc.sessionById(sessionId)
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
            await messagesSvc.systemAckFallback(this.writes.system('steward'), sessionId, {
              outcome,
              notificationFact,
              ...(issue ? { issueSeq: issue.seq, issueStage: issue.stage } : {}),
              ...(lastCommit ? { lastCommit } : {}),
              // #285 pass-through: a worker that settles without reporting its
              // assigned workflow step gets that flagged in the settle notice.
              ...(meta?.workflowStepId ? { workflowStepId: meta.workflowStepId } : {}),
            })
          })().catch(() => {}),
      },
    })
    // Steward deadlines are saved jobs; no registry timer polls them.
    // this.steward.start()
    // Transcript-echo confirmation (#834) [POD-834 §04d]: a message the substrate
    // typed into a PTY reappears as a user turn carrying its `[podium message
    // <id>]` frame — seeing that echo is what flips the ledger queued → delivered
    // (an honest "the agent has it", never the old enqueue-time lie).
    this.bus.on('transcript.delta', async ({ sessionId, items, reset }) => {
      // A reset can replay an old interrupt marker while a new prompt is queued.
      // Only a fresh tail event is evidence about the current delivery.
      if (reset !== true) await sessionsSvc.inbox.onTranscriptDelta(sessionId, items)
      await messagesSvc.onTranscriptDelta(sessionId, items)
    })
    const quotaReports = new QuotaReports(this.store)
    this.accountQuota = new AccountQuotaTopic({
      readQuota: (user) => quotaReports.forUser(user),
      refresh: localRefreshOf(this.store),
      publish: (user, value) => topics.publish('account.quota', user, value),
    })
    this.accountUsage = new AccountUsageTopic({
      readUsage: async (user) => {
        const role = await this.store.users.roleOf(user)
        if (!role) return null
        try {
          return await readUsageSummary({
            rpc: this.modules.rpc,
            store: this.store,
            privateAccess: privateResourceAccess(
              {
                sessionOwnerUserId: async (sessionId) =>
                  (await this.store.sessions.getSession(sessionId))?.ownerUserId,
                machines: this.modules.machines,
              },
              userCommandPrincipal(this.store.workspaceId, user, role),
            ),
            userId: user,
          })
        } catch (err) {
          log.debug('account usage read failed', { err })
          return null
        }
      },
      publish: (user, value) => topics.publish('account.usage', user, value),
    })
    topicLate.quota = this.accountQuota
    topicLate.usage = this.accountUsage

    // THE GATEWAY (POD-317 / POD-389). The daemon socket mux is composed HERE,
    // over the feature ports, so no feature module owns another feature's
    // traffic. `agentRelay` is its own port and receives exactly the two relay
    // frames — the host-edge separation of ADR 7 D2 / ADR 5 D7 survives the fact
    // that both surfaces arrive on the same socket.
    // The CLIENT plane's mux. Every client frame is session-owned today except
    // `ping`, which the mux answers itself — see gateway/client-frame-routing.ts.
    // The mobile client versions seen: the process's one file (POD-8148).
    const mobileVersions = logWriters.mobileVersions
    // A MEMBER'S ACCESS CHANGED ON ANOTHER PROCESS (POD-7288): the store's signal and a poll
    // read the member's row again for every member with a socket here.
    const memberClientGateway = new LifecyclePort<Pick<ClientMux, 'applyAccessChange'>>(
      'member access client gateway',
    )
    // The live part's follower (live census); the Sync process builds one of its own.
    countLiveConstruction('MemberAccessFollower')
    this.memberAccess = new MemberAccessFollower({
      workspaceId: this.store.workspaceId,
      wakeUps: this.store.database.wakeUps,
      connections: () => clientRegistry.values(),
      readAccess: (ids) => this.store.users.accessOf(ids),
      apply: (change) => {
        memberClientGateway.read().applyAccessChange(change)
      },
      // A share withdrawn by a write on another process (POD-7766): this member's rooms and
      // topics here are asked again, on the writer's signal or, when it was lost, the poll.
      revalidateVisibility: async (memberId) => {
        const subscriberIds = [...clientRegistry.values()]
          .filter((conn) => conn.principal.user === memberId)
          .map((conn) => asSubscriberId(conn.id))
        if (subscriberIds.length === 0) return
        await presence.revalidateSubscribers(subscriberIds)
        await topics.revalidateSubscribers(subscriberIds)
        await activityFeed.revalidateSubscribers(subscriberIds)
      },
      readLastAccessMoves: (ids) => this.store.sync.readLastAccessMoves(ids),
    })
    this.clientGateway = new ClientMux({
      admitted: (conn) => this.memberAccess.admitted(conn),
      mobileVersions,
      registry: clientRegistry,
      workspaceId: this.store.workspaceId,
      ports: { sessions: sessionsSvc },
      presence,
      topics,
      activityFeed,
      serverBuild: () => serverBuildVersion(),
      serverFeatures: () => serverFeatureFacts(),
      now: () => this.now(),
      // This task is independent of session replay and feed admission
      // (POD-3509). Approvals reach a client on the feed (POD-6674).
      bootstrap: async (client): Promise<void> => {
        hostMetrics.snapshotFor(client.send)
      },
    })
    memberClientGateway.install(this.clientGateway)
    // ACCESS CHANGES TAKE EFFECT AT THEIR COMMIT (POD-6293). A disable or removal
    // closes the member's open connections; a role change rescopes them and
    // rewrites their machine access rows. On other processes the member-access
    // follower applies the same change. Sign-out-everywhere is not an access
    // change: it ends the device sign-ins, and the member-access signal it sends
    // makes every process recheck those sockets at once (POD-7288).
    const accessChangeSubscriptions = [
      this.store.users.onAccessChange((change) => {
        this.clientGateway.applyAccessChange(change)
      }),
    ]
    this.unsubscribeAccessChanges = () => {
      for (const unsubscribe of accessChangeSubscriptions) unsubscribe()
    }
    this.memberAccess.start()
    // NUDGES (POD-7688): a write on any process reaches the process holding a machine's socket.
    // Counted here, not in its class: the data composition loads the class for its create half.
    countLiveConstruction('MachineNudges')
    const machineNudges = new MachineNudges({
      store: this.store,
      connectedHere: () => machines.onlineMachineIds(),
    })
    this.machineNudges = machineNudges
    // SETTINGS HELD BY THE DAEMON (POD-7689). Sends only over a link of this process that
    // accepted machine.settings.v1, and never queues: the daemon's held list after its next
    // connect repairs whatever did not arrive.
    const machineSettings = new MachineSettingsService({
      store: this.store,
      link: {
        connected: (machineId) => machines.hasDaemon(machineId),
        supports: (machineId, cap) => machines.daemonSupports(machineId, cap),
        send: (machineId, frame) => {
          if (!machines.hasDaemon(machineId)) return
          void machines.toMachine(machineId, frame).catch((err: unknown) => {
            log.warn('a settings frame was not sent', { machineId, type: frame.type, err })
          })
        },
      },
      // A daemon on another process (POD-7688): that process delivers the change.
      nudge: async (machineId) => await nudgeMachine(this.store, machineId, MACHINE_SETTINGS_NUDGE),
    })
    machineSettingsChanges.install(machineSettings)
    machineNudges.on(MACHINE_SETTINGS_NUDGE, (machineId) =>
      machineSettings.deliverCurrent(machineId),
    )
    // A LIFECYCLE WISH, written in any process (POD-8158): the machine's pending sessions, from
    // the rows. The only trigger besides the machine's attach.
    machineNudges.on(SESSION_LIFECYCLE_NUDGE, async (machineId) => {
      await this.modules.sessionLifecycleController.reconcileMachine(machineId)
    })
    // A sign-in or a native login whose terminal exited 0 waits for the machine's inventory
    // (POD-8117): asked for here, where the machine's link is, as each waiting attempt's person.
    machineNudges.on(SIGN_IN_REPORT_NUDGE, async (machineId) => {
      for (const attempt of await this.store.credentialSignInAttempts.waitingForReport(machineId)) {
        await requestRefresh(machineId, attempt.userId).catch((err: unknown) => {
          log.info('a sign-in could not ask its machine for the inventory', { machineId, err })
        })
      }
    })
    machineNudges.on(NATIVE_LOGIN_REPORT_NUDGE, async (machineId) => {
      for (const attempt of await this.store.nativeLogins.refreshingOnMachine(machineId)) {
        await requestRefresh(machineId, attempt.userId).catch(async (error: unknown) => {
          await this.store.nativeLogins.moveAttempt({
            userId: attempt.userId,
            harness: attempt.harness,
            sessionId: attempt.sessionId,
            from: 'refreshing',
            to: 'failed',
            error: error instanceof Error ? error.message : String(error),
            now: this.now(),
          })
        })
      }
    })
    this.modules.machineSettings = machineSettings
    // MACHINE COMMANDS (POD-7688; ADR 15 D5). Sent only over this process's own socket of a
    // daemon that accepted machine.commands.v1, and never queued: the database holds every
    // command, and the next mark sends what is missing.
    const machineCommandLink = (machineId: MachineId): boolean =>
      machines.hasDaemon(machineId) && machines.daemonSupports(machineId, CAP_MACHINE_COMMANDS_V1)
    this.machineCommands = new MachineCommandService({
      store: this.store,
      nudges: machineNudges,
      linkSupports: machineCommandLink,
      // A run's hand-over writes its session: that session's write turn comes before the lease.
      holdWrites: (sessionIds, fn) =>
        sessionsSvc.repository.holdSessionWrites(sessionIds as SessionId[], fn),
      send: (machineId, message) => {
        if (!machineCommandLink(machineId)) return false
        try {
          void machines.toMachine(machineId, message).catch(() => undefined)
          return true
        } catch {
          return false
        }
      },
      // The member, with today's role and grants, must still hold the kind's verb (ADR 3 D8 at
      // the hand-over, ADR 15 "permission at hand-over"; `manage` for POD-8074's kinds).
      mayUseMachine,
      mayManageMachine,
    })
    machineCommandLifecycle.install(this.machineCommands)
    // MACHINE REPORTS (POD-7725; ADR 15 D4, D6): everything a machine reports, saved through
    // one mechanism. Answered only over this process's own socket of a daemon that accepted
    // machine.reports.v1; an answer that cannot go is asked for again after the next connect.
    this.machineReports = new MachineReportService<MachineReportPorts>({
      store: this.store,
      kinds: machineReportKinds(),
      ports: {
        sessions: sessionsSvc.machineReports,
        machineCommands: this.machineCommands,
        gitRefs: this.gitRefWatch,
        memory,
        quota: quotaReports,
        checkouts,
        machines,
        savedReadings,
        signIns: {
          inventoryReported: async (machineId, inventory, now) => {
            await signInInventoryReported(
              commandEndedContext(this.store),
              machineId,
              inventory,
              now,
            )
            await nativeLoginInventoryReported(this.store, machineId, inventory, now)
          },
        },
      },
      sessions: sessionsSvc.machineReports,
      send: (machineId, message) => {
        if (!machines.hasDaemon(machineId)) return
        try {
          void machines.toMachine(machineId, message).catch(() => undefined)
        } catch {
          // Refused: no report link. The daemon asks again after its next connect.
        }
      },
    })
    this.bus.on('machine.disconnected', ({ machineId }) => {
      this.machineCommands.onDisconnected(machineId)
      this.machineReports.onDisconnected(machineId)
      machineNudges.forget(machineId)
    })
    this.gateway = new DaemonMux({
      bus: this.bus,
      ports: {
        sessions: sessionsSvc,
        machines,
        hosts: hostMetrics,
        conversations: memory,
        rpc,
        agentRelay: {
          // The frame's operation owns every awaited phase of its relay and policy memo.
          run: (machineId, msg, bound) => agentRelayGate.run(machineId, msg, bound),
        },
        // FLEET DAEMON LOG CAPTURE (POD-3156). The machine comes from the mux's
        // authenticated principal, never from the frame — which carries no
        // machine field for it to disagree with.
        logs: {
          onDaemonLogBatch: (machineId, msg) => {
            fleetLogs.append(machineId, {
              records: msg.records,
              ...(msg.dropped !== undefined ? { dropped: msg.dropped } : {}),
              ...(msg.v !== undefined ? { v: msg.v } : {}),
            })
          },
        },
        updates: {
          onUpdateStatus: async (machineId, msg) => {
            await updatesService.onStatus(machineId, msg)
            // …and the same frame is the running operation's progress event.
            // The service still owns convergence; the operation only learns.
            updateFleetBridge.onFleetChanged()
          },
        },
        // TOPICS (ADR 7 Amendment 2 D21). A topics.v1 daemon publishes its host
        // sample on machine.metrics:<self>; on the server it means exactly what
        // the pre-topics hostMetrics frame means (pressure sweep, readiness), and
        // the hosts service hands it on to the topic.
        machineSettings: {
          onHeld: async (machineId, msg) => await machineSettings.onHeld(machineId, msg),
        },
        machineCommands: {
          onCommandsReceived: (machineId, msg) =>
            void this.machineCommands.onCommandsReceived(machineId, msg),
          // A run's start material (POD-7680): the secret and the instructions, never stored.
          // Returned, so a routed frame settles once it is answered.
          onStartMaterialRequest: async (machineId, msg) => {
            await sessionsSvc.sessionRun.startMaterial(machineId, msg).catch((err) => {
              log.warn('a start material request failed', { machineId, err })
            })
          },
          // A chunk of a running command's file (POD-8060), read from the database and the
          // workspace's file storage; nothing is held between two frames. Returned, so a routed
          // frame settles once it is answered. An answer that cannot go is asked for again after
          // the next connect.
          onCommandFileWrite: async (machineId, msg) => {
            try {
              const answer = await answerCommandFileWrite(
                { store: this.store, files: workspaceFiles },
                machineId,
                msg,
              )
              await machines.toMachine(machineId, answer)
            } catch (err) {
              log.warn('a command file write was not answered', { machineId, err })
            }
          },
          onCommandFileRead: async (machineId, msg) => {
            try {
              const answer = await answerCommandFileRead(
                { store: this.store, files: workspaceFiles },
                machineId,
                msg,
              )
              await machines.toMachine(machineId, answer)
            } catch (err) {
              log.warn('a command file read was not answered', { machineId, err })
            }
          },
        },
        machineQueries: {
          onAnswer: (machineId, msg) => this.modules.machineQueries.onAnswer(machineId, msg),
        },
        machineReports: {
          // Returned, so a routed frame settles once it is handled (production does not wait).
          onState: (machineId, msg) => this.machineReports.onState(machineId, msg),
          onBatch: (machineId, msg) => this.machineReports.onBatch(machineId, msg),
        },
        topics: createDaemonTopicIngress({
          producers: topicProducers,
          sinks: {
            'checkout.changed': (_machine, payload, id) =>
              topics.publish('checkout.changed', id, payload),
            'machine.processes': (_machine, payload, id) =>
              processTopic.receive(id, payload as HostMemoryBreakdown),
            'session.desktop': (_machine, payload, id) =>
              desktopTopic.receive(id, payload as DesktopTopicPublish),
            'machine.metrics': (machineId, payload) => {
              const sample = payload as import('@podium/model').HostMetricsWire
              void Promise.resolve(hostMetrics.onHostMetrics(machineId, sample)).catch(
                (err: unknown) => {
                  log.warn('host metrics sample failed', { machineId, err })
                },
              )
              machines.recordDaemonReadiness(machineId, sample.daemonReadiness)
            },
          },
        }),
      },
    })
  }

  get sessionStore(): SessionStore {
    return this.store
  }

  /** Write-seam ledger — layout (and other non-session modules) capture entity rows here. */
  get changeLedger(): Ledger {
    return this.ledger
  }

  /**
   * THE RECEIPT, read now (ADR 12 D2 step 8, POD-6273): the persisted feed
   * identity and the change-log head. The entry point reads it after the call's
   * commit, so the head covers every row the call wrote, and a no-op that wrote
   * none (plan Decision 1).
   */
  async writeReceiptNow(): Promise<WriteReceipt> {
    const identity = await this.syncDelta.serving.identity()
    return { feedId: identity.feedId, epoch: identity.epoch, seq: await this.ledger.cursor() }
  }

  /** Register the daemon-local upload fence for the all-in-one process. */
  attachLocalDaemonPortableState(control: LocalPortableStateControl): void {
    this.localDaemonPortableState = control
  }

  /**
   * A repo registry write the server makes by itself (a scan's discovery, a
   * handoff's clone), in one commit with the logical repos' records (POD-6770).
   */
  private async commitServerRepoWrite<T>(write: () => Promise<T>): Promise<T> {
    return await asSystemWrite(
      async () =>
        await this.modules.issues.reports.store.commitRepoWrite(
          this.writes.system('repos.registry'),
          write,
        ),
    )
  }

  /** All callers await one shutdown, even after its live ports have been released. */
  dispose(): Promise<void> {
    this.disposal ??= this.disposeOnce()
    return this.disposal
  }

  private async disposeOnce(): Promise<void> {
    this.stopping = true
    await Promise.allSettled(this.backgroundTasks)
    this.unsubscribeAccessChanges?.()
    this.uninstallSessionRecordLive?.()
    await this.memberAccess.close()
    // FIRST, and before store.close() further down the shutdown's persist list:
    // the memory service owns paced loops (transcript mirror + FTS indexer) that
    // keep writing to the store on later turns. Left running they woke after the
    // handle closed and logged their own failure, so a clean stop was
    // indistinguishable from a broken one (POD-1390).
    this.modules.memory.dispose()
    // Effect runs write their outcome to the store this shutdown closes.
    await this.effectsRunner.stop()
    // The executors close over this registry's modules; the executor registry may be the data
    // composition's, which a later live load of the workspace registers on again (POD-8102).
    this.modules.effects?.executors.clear()
    await this.machineCommands.close()
    this.modules.machineQueries.close()
    // A clean stop deletes this process's rows of `machine_links` before the store closes.
    await this.machineLinkRows.stop()
    await this.machineNudges.close()
    this.accountQuota.dispose()
    this.accountUsage.dispose()
    this.offEligibilityRefresh?.()
    this.offParkingFactsRefresh?.()
    this.accessStopHolds?.stop()
    for (const off of this.offMemoryRefreshes) off()
    await this.gitRefWatchRefresh.close()
    this.sessionFollower.close()
    this.settingsFollower.close()
    // The api services' ports are open again: the live parts they reached are gone.
    releaseApiPorts(this.apiPorts)
    this.services.machineQueries.release()
    await localRefreshOf(this.store).settled()
    this.modules.machines.dispose()
    // Also drains any coalesced session broadcast + pending delta batch (the
    // durable change log is already complete — commits happen at persist time).
    this.configChangedBridge()
    await this.modules.sessions.dispose()
    // POD-7585: last, once nothing else commits: the next start has no tail to replay.
    await this.ledger.authority.flushAccessMoves()
    // The log writers of a registry built alone; a process closes its own (POD-8148).
    await this.ownLogWriters?.close()
  }

  /** One bounded steward job with
   * deliveries-before-cursor-advance. First ownership seeds past the source
   * topology's intentionally dark history. */
  async runStewardTick(): Promise<void> {
    return await this.steward.tick({ owner: 'job', limit: STEWARD_EVENT_LIMIT })
  }
}
