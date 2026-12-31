import { mkdir, rm, stat } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import {
  type AgentManifest,
  agentLaunchCommand,
  buildMachineInventory,
  buildResolvedInventory,
  declaredValue,
  harnessAccount,
  harnessDetectLogin,
  harnessInstallationFor,
  harnessInterrupt,
  harnessLoginReadEnv,
  harnessRoots,
  harnessSupportsHandoff,
  launchPosture,
  manifestFor,
} from '@podium/harness'
import type {
  DaemonClaudeSdkRuntime,
  DaemonCodexRuntime,
  DaemonGrokRuntime,
  DaemonOpencodeRuntime,
} from '@podium/harness/driver/host'
import {
  AGENT_RELAY_ENDPOINT,
  type AskUserGate,
  askUserHookResponse,
  assertNativeHeadlessAccount,
  boundaryHookResponse,
  CLAUDE_SDK_DRIVER_ID,
  type ClaudeEngineJournalEntry,
  CODEX_APP_SERVER_DRIVER_ID,
  type CodexJournalEntry,
  claudeEngineFacts,
  claudeSdkHarnessKind,
  codexEngineFacts,
  codexHarnessKind,
  createClaudeEngineHost,
  createClaudeSdkSessionRuntime,
  createCodexEngineHost,
  createCodexSessionRuntime,
  createGrokEngineHost,
  createGrokSessionRuntime,
  createHeadlessRuntime,
  createMailContinuation,
  createOpencode2Client,
  createOpencodeEngineHost,
  createOpencodeSessionRuntime,
  createTerminalRuntime,
  DriverRefusalError,
  describePortConflict,
  GROK_ACP_DRIVER_ID,
  type GrokAcpJournalEntry,
  grokEngineFacts,
  grokHarnessKind,
  type HeadlessRuntime,
  HOOK_INGEST_ENDPOINT,
  type OpencodeJournalEntry,
  opencode2Flavor,
  opencodeFlavor,
  opencodeHarnessKind,
  type ServerSessionFramePorts,
  type SessionDriverSlots,
  type SessionFactsPort,
  startHookIngest,
  type TerminalRuntime,
} from '@podium/harness/driver/host'
import {
  defaultHarnessesDir,
  managedInstallsReader,
  waitForSandboxSetup,
} from '@podium/harness/inventory'
import { createLogger, resolveLevel, setNamespaceFloor } from '@podium/logger'
import {
  type AgentKind,
  asMachineId,
  asSessionId,
  asUserId,
  isMachinePathWithinRoot,
  type MachineId,
  type SessionId,
  stillAtWork,
} from '@podium/model'
import {
  createDurableProcess,
  durableProcessFor,
  isHostAvailable,
  sweepStaleDurableBindTemps,
} from '@podium/process/durable'
import type {
  BindingConfirmations,
  BuiltinHarnessKind,
  DaemonPtyInputMetadata,
  DaemonPtyOutputBatch,
  PeerBuild,
} from '@podium/protocol'
import type { ControlMessage, DaemonMessage } from '@podium/protocol/daemon'
import {
  loadConfig,
  resolveAgentHomeDir,
  resolveAgentRelayPort,
  resolveHookPort,
  resolveProfileOnStall,
  resolveProfileStallMs,
  stateDir,
} from '@podium/runtime/config'
import { durableSessionLabel } from '@podium/runtime/instance'
import { legacyRollbackRefusal } from '@podium/runtime/legacy-daemon-update'
import { installDaemonLogForwarding } from '@podium/runtime/log-forward'
import {
  addLoopAccounting,
  type LoopAccountingHandle,
  startLoopAccounting,
} from '@podium/runtime/loop-accounting'
import { createLoopMinuteSink, type LoopMinuteFileSink } from '@podium/runtime/loop-minute-sink'
import { atLeast, loopProfileLevel, reportLoopProfileWarning } from '@podium/runtime/loop-profile'
import {
  createProfileCapture,
  type LoopProfileCapture,
  takeProfileRequest,
} from '@podium/runtime/loop-profile-capture'
import {
  SUPERVISOR_MACHINE_ID_ENV,
  SUPERVISOR_MACHINE_TOKEN_ENV,
  SUPERVISOR_UPDATE_PUBKEY_ENV,
} from '@podium/runtime/machine-supervisor'
import { requestMachineUpdate } from '@podium/runtime/machine-update-control'
import {
  daemonDatabasePath,
  readAppliedMigrations,
  readDaemonAppliedMigrations,
} from '@podium/runtime/migration-ledger'
import { requestParentHandover, requestParentSwap } from '@podium/runtime/parent-control'
import { PARENT_HAS_SERVER_ENV } from '@podium/runtime/parent-process'
import { fetchArtifact, PODIUM_UPDATE_PUBKEY } from '@podium/runtime/update-delivery'
import { gitCredentialSocketPath } from '@podium/runtime/user-socket'
import type { RawData } from 'ws'
import { type ProvisionedAccountHomeSource, provisionedAccountHome } from './account-home'
import { createAgentRelayHub, startAgentRelayServer } from './agent-relay'
import type { AgentStateOwner } from './agent-state'
import { AgentDetails } from './agent-state/detail'
import { createBindingReaper } from './binding-reaper'
import { BindingStore } from './binding-store'
import { createBrowserOpenManager } from './browser-open'
import { deliveryCaps } from './build-report'
import { type ChatBodyCapture, createChatBodyCapture } from './chat-bodies/capture'
import { captureFrameBodies } from './chat-bodies/frames'
import { ChatBodySpool } from './chat-bodies/spool'
import { ChatBodyUploader } from './chat-bodies/uploader'
import { ChatHistoryBackfill } from './chat-history/backfill'
import { ChatHistoryCalls } from './chat-history/calls'
import { TranscriptCopies } from './chat-history/copies'
import { OlderPages } from './chat-history/older-pages'
import type { ChatHold } from './chat-hold'
import { createCloudSleep } from './cloud-sleep'
import { type AccessMarker, SessionAccessStore } from './control/access'
import type { DaemonContext, DurableBackend } from './control/context'
import { credentialPorts } from './control/credentials'
import { readMemoryBreakdown } from './control/discovery'
import { exportCwd } from './control/handoff'
import {
  type InventoryReports,
  probeModelCatalog,
  refreshInventory,
  reportInventory,
  startInventoryRefresh,
} from './control/inventory'
import {
  forwardPicture,
  onSessionSize,
  picturesActive,
  recoverHeldSession,
  relayClientFrame,
  reportLaunchTerms,
  retireDeletedSession,
  sendBind,
  sessionProcessEnv,
  startSessionProcess,
  stopSessionProcess,
} from './control/session'
import { headlessTurnChildEnv } from './control/session-env'
import { addressOf, sourceForRead, transcriptAnnotations } from './control/transcripts'
import {
  createSchemaGate,
  refuseConvergence,
  releaseCarriesNewMigrations,
  restartAfterGrant,
} from './convergence'
import type { DaemonOptions } from './daemon-options'
import type { HeldSessionStore, ObservationCheckpointStore, SessionRecordStore } from './db'
import { DesktopManager } from './desktop/manager'
import { createDiscoveryLoop, DEFAULT_DISCOVERY_SCAN_INTERVAL_MS } from './discovery-loop'
import { noDurableBackendDiagnostic, selectDurableBackend } from './durable-backend'
import { createFrameGuard, type FrameGuard } from './frame-guards'
import { createFrameSink } from './frame-sink'
import { createGrantRunner } from './grant-apply'
import { exportConversationViaDriver } from './handoff-driver-bridge'
import { stageDirFor, sweepHandoffStage, transcriptExpectedAt } from './handoff-package'
import { managementQuotaFetcher, resolveManagementAccount } from './harness-management.js'
import { DaemonHarnessRuntime } from './harness-runtime'
import { withHarnessVersionReporting } from './harness-version-reporting'
import { HeldSessions } from './held-sessions'
import { createHibernation, type Hibernation } from './hibernation'
import { endSessionProcess } from './hibernation/end-process'
import { probeCodexLaunchHookTrust } from './homes/codex-hook-probe'
import { CodexHookTrust } from './homes/codex-hook-trust'
import {
  conversationGone,
  conversationHomes,
  conversationOnDisk,
  placeConversationHere,
} from './homes/conversation'
import { snapshotHomeFacts } from './homes/own-login'
import { PodiumHomes, personFolderOf } from './homes/podium-home'
import { homeQuotaReader } from './homes/probes'
import { HomeRegistry, homeDiscoveryRoots } from './homes/registry'
import { homeExecutable, stopHome, systemProcessPorts } from './homes/stop'
import { createHostDiskSampler, sampleHostLoad, sampleHostMemory } from './host-metrics'
import { loadIdentity } from './identity'
import { registerHarnessCommandKinds } from './installs/commands'
import { HarnessInstalls } from './installs/service'
import { HarnessUpdater } from './installs/updater'
import type { DaemonInstanceBootstrap } from './instance-bootstrap'
import { registerLogLevelSetting } from './log-level-setting'
import { dumpLoopTotals, reportLongTick, startLoopAttribution } from './loop-attribution'
import { ChatgptCallbackRelay, chatgptListenCommand } from './machine-commands/chatgpt-listen'
import { registerHomeEnsureCommandKind } from './machine-commands/home-ensure'
import type { CommandKinds } from './machine-commands/kinds'
import { projectHookCommand } from './machine-commands/project-hooks'
import { registerRemovalCommandKinds } from './machine-commands/removals'
import type { MachineCommandRunner } from './machine-commands/runner'
import { podiumCommand } from './machine-commands/uninstall'
import { uploadPlaceCommand } from './machine-commands/upload-place'
import { MachineModels } from './machine-models'
import { MachineQueryRunner, machineQueryKinds } from './machine-queries'
import type { MachineReportSender } from './machine-reports'
import {
  composeMailContext,
  composeResponders,
  createAckReminderInjector,
  createMailInjector,
} from './mail-injector'
import { attributeMemory, snapshotProcesses } from './memory-breakdown'
import { OutputScheduler } from './output-scheduler'
import { readPendingGrant, writePendingGrant } from './pending-grant'
import { type PortableStateControl, PortableStateFence } from './portable-state-fence'
import { MachineQuotaReporting } from './quota-reporting'
import { createReattachGates } from './reattach-gates'
import { reconcilePendingUpdate } from './reconcile-pending-update'
import { createRecoveryReadiness } from './recovery-readiness'
import { isWorktreeOfSessionRepository } from './repo-root-check'
import { sessionAnswerCommand } from './runtime/answer-command'
import { stageRuntimeAttachment } from './runtime/attachment-staging'
import {
  sessionCustodyCommand,
  sessionDeliverCommand,
  sessionRetractCommand,
} from './runtime/deliver-command'
import { driverTiming } from './runtime/driver-timing'
import { sendRuntimeTurn } from './runtime/handlers'
import { handoffCommandKinds } from './runtime/handoff-commands'
import {
  daemonRuntimeHost,
  dialEngineSocket,
  engineClientTerminals,
  engineEnvBuilder,
  engineSocketRoot,
} from './runtime/host'
import { createDaemonMachineRuntime, type DaemonMachineRuntime } from './runtime/machine-runtime'
import type { ClientTerminalKind } from './runtime/opencode-attach'
import { createClientTerminalsFor } from './runtime/opencode-attach'
import { createRowTurns } from './runtime/row-turns'
import { createScopeMonitor } from './runtime/scope-monitor'
import { beginServerDriverReap, type ServerReapIo } from './runtime/server-reap'
import { SERVER_GRACEFUL_EXIT_MS } from './runtime/server-teardown-budget'
import { sessionInterruptCommand } from './runtime/session-interrupt-command'
import { createSessionItemFlow } from './runtime/session-item-flow'
import { sessionCompactCommand, sessionConfigureCommand } from './runtime/session-model-commands'
import { sessionParkCommand } from './runtime/session-park-command'
import { sessionRemoveCommand } from './runtime/session-remove-command'
import { sessionRunCommand } from './runtime/session-run-command'
import { SessionStartMaterialClient } from './runtime/session-start-material'
import { createSessionWorkMonitor } from './runtime/session-work'
import {
  codexAppServerVersionProbe,
  grokAcpVersionProbe,
  opencode2VersionProbe,
  opencodeVersionProbe,
} from './runtime/version-probe'
import { ensureWorkFolder } from './runtime/work-folder'
import { worktreeEnsureCommand } from './runtime/worktree-ensure-command'
import { worktreeFreeCommand } from './runtime/worktree-free-command'
import { worktreeRemoveCommand } from './runtime/worktree-remove-command'
import { SandboxGitCalls } from './sandbox-git/calls'
import { SandboxGit, useSandboxGit } from './sandbox-git/sandbox-git'
import { sandboxRestoreKind } from './sandbox-work/restore'
import { createSandboxSave } from './sandbox-work/save'
import { createSessionClientScope } from './session/clients.js'
import { driverSlotsOver } from './session/driver-slots.js'
import { createSessionEngineScope } from './session/engines.js'
import { createEngineJournal, inMemorySessionRecords } from './session/journal.js'
import { importLegacySessionRecordFiles } from './session/legacy-record-files.js'
import { SessionRegistry } from './session/registry.js'
import {
  activityAfterSend,
  activityBeforeSend,
  createSessionActivityKeeper,
  type SessionActivityKeeper,
} from './session-activity'
import { SessionBinding } from './session-binding'
import type { SessionContextUse } from './session-context-use'
import { createSessionFacts, type SessionFactsDeps } from './session-facts'
import {
  driverHarnessContextFrom,
  engineSessionHarnessContext,
  machineHomeFacts,
  sessionHomeSide,
} from './session-harness-context'
import { dropInstallsOfLostSessions, ledgerSessionInstalls } from './session-installs'
import { createSessionObservers } from './session-observers'
import { launchFoldersFor, podiumGrantsFor } from './session-posture'
import { storedSessionPosture, useSessionPostureRecords } from './session-posture-store'
import { sessionModelSize, terminalScreenFor } from './session-screens'
import { createSessionTitles, type SessionTitlesDeps } from './session-titles'
import { sessionUploadsDir, sweepUploads, UPLOADS_GC_INTERVAL_MS } from './session-uploads'
import { writeHeadedInput } from './terminal/headed-input.js'
import { registerCheckoutWatch } from './topics/checkout-watch'
import { createHostMetricsSampling, hostMetricsFrame } from './topics/host-metrics-sampling'
import { registerProcessesWatch } from './topics/processes-watch'
import { TopicWatchRegistry } from './topics/watch-registry'
import { restartAsServer, retireTargetDaemonAfterAcknowledgement } from './transfer-lifecycle'
import { swapHeadlessBundle } from './update-install'
import { DiscoveryWorkerClient } from './worker-client'
import {
  createCwdResolver,
  createSessionCwdTracker,
  type SessionCwdValues,
} from './worktree-resolve'

const log = createLogger('daemon:host')
/**
 * THE UPDATE PATH'S OWN NAMESPACE (POD-3224).
 *
 * `daemon:host` is the busiest namespace this process has, and the update lines
 * are the ones an operator wants forwarded to the coordinator without asking.
 * Splitting them out is what lets `daemon:update` carry an `info` floor —
 * so the phases of a delivery reach the coordinator even when the socket that
 * would have reported them is the thing the update took away — while the rest of
 * the daemon keeps the `warn`+ steady stream it has always had.
 */
const updateLog = createLogger('daemon:update')

const DEFAULT_HOST_METRICS_INTERVAL_MS = 5_000

export interface DaemonHostRuntime {
  readonly machineId: MachineId
  readonly identity: { token?: string; updatePubkey?: string }
  readonly backend: DurableBackend
  readonly frameGuard: FrameGuard
  readonly hookPort: number
  readonly hookSocketPath?: string
  readonly agentRelayPort: number
  /** Source-transfer seam: pause/drain daemon portable writers, or resume after safe abort. */
  readonly portableState: PortableStateControl
  bindingSessionIds(): Promise<readonly string[]>
  connected(
    legacyBindingOwners?: Readonly<Record<string, string>>,
    bindingConfirmations?: BindingConfirmations,
  ): { convergedVersion?: string }
  /** The server link ended (see `DaemonConnectionDeps.onLinkLost`). */
  linkLost(): void
  /** The text still being written, sent again once a new link replayed the outbox
   *  (`onRuntimeEventsReplayed`, POD-9051). */
  resendInProgress(): void
  /** Finished chat items wait for a newer server (`onItemsHeld`): the machine's state says so. */
  itemsHeld(holding: boolean): void
  /**
   * Pick every held session up again (POD-7684): once, at daemon start, with or without a link.
   * Resolves when every recovery has settled.
   */
  recoverHeldSessions(): Promise<void>
  receive(raw: RawData): void
  receiveBinaryInput(metadata: DaemonPtyInputMetadata, payload: Uint8Array): void
  close(opts?: { reapSessions?: boolean }): Promise<void>
}

type CloseAgentRuntime = Pick<
  DaemonMachineRuntime,
  'registeredBindings' | 'serverHandleFor' | 'journalledServerProcess' | 'dispose'
>

/**
 * Full harness shutdown is the one daemon close mode that owns server-family
 * children too. Snapshot the bindings while the handles still exist, then let
 * the common measured reaper terminate each server family before the runtime
 * maps are disposed. Retirement is intentional: a throwaway harness session
 * must not leave its credentialed journal address behind.
 *
 * The optional I/O seam keeps the call site regression deterministic without
 * changing the production reaper, whose default measures real pids and scopes.
 */
export async function reapServerSessionsOnClose(
  ctx: DaemonContext,
  agentRuntime: Pick<DaemonMachineRuntime, 'registeredBindings'> | undefined,
  io?: ServerReapIo,
): Promise<void> {
  await Promise.all(
    (agentRuntime?.registeredBindings() ?? [])
      .filter((binding) => binding.family === 'server')
      .map((binding) => beginServerDriverReap(ctx, binding.sessionId, { retire: true }, io)),
  )
}

export async function reapServerSessionsBeforeDispose(
  reaps: Promise<void> | undefined,
  dispose: () => void,
): Promise<void> {
  try {
    await reaps
  } finally {
    // Disposal is not optional when a binding snapshot or one child reap
    // rejects. The host close path must still release the runtime maps before
    // it moves on to observers, composer state, and durable PTY reaps.
    dispose()
  }
}
/**
 * Keep the synchronous spawn gate on the exact home inventory uses.
 *
 * `credentialHome`, NOT the ambient one (POD-2692). This gate used to read the
 * right home and then let the daemon's own environment move it: `harnessDetectLogin`
 * falls back to `process.env` for a harness whose state root is selected by
 * `CODEX_HOME`/`GROK_HOME`, so an ambient selector pointed the gate at the
 * operator's harness state while the session it was gating ran under the
 * instance's. `harnessLoginReadEnv` composes the environment the CHILD gets, so
 * the gate now answers about the account that child will actually run as.
 */
function daemonHarnessLoginContext(
  homeDir: string | undefined,
  credentialHome: string,
): Pick<DaemonContext, 'homeDir' | 'harnessLoginState'> {
  return {
    homeDir,
    harnessLoginState: (agentKind) =>
      agentKind === 'shell'
        ? undefined
        : harnessDetectLogin(
            agentKind,
            credentialHome,
            harnessLoginReadEnv(agentKind, credentialHome, process.env),
          )?.state,
  }
}

/**
 * Construct the host-control runtime independently of the server connection.
 * Every handler consumes the explicit DaemonContext (including SessionBinding);
 * reconnecting swaps only the `send` port and never reconstructs host services.
 */
export async function createDaemonHostRuntime(args: {
  options: DaemonOptions
  instance: DaemonInstanceBootstrap
  build: PeerBuild
  installDir: string | undefined
  send: (message: DaemonMessage) => void
  serverUrl?: () => string
  /** The address of one live dial, asked of the server's live directory (POD-9105). */
  liveEndpoint?: (path: string, use: 'desktop-stream') => Promise<string>
  endpointHandoff: Pick<
    DaemonContext,
    | 'probeServerTransferCandidate'
    | 'quiesceServerEndpoint'
    | 'resumeServerEndpoint'
    | 'committedServerEndpoint'
    | 'prepareServerEndpointCommit'
    | 'activateServerEndpoint'
  >
  sendOutput: (batch: DaemonPtyOutputBatch) => void
  acknowledgeQueueDrainReport: (reportId: string) => void
  acknowledgeRuntimeEvent: (deliveryId: string) => void
  deliveryJournal?: SessionDriverSlots['deliveryJournal']
  /** Test-only runtime seam for exercising the returned host close contract.
   *  The factory form is handed the daemon's session registry, so a test can
   *  keep its handles where production does: on the session entries. */
  testAgentRuntime?: CloseAgentRuntime | ((sessions: SessionRegistry) => CloseAgentRuntime)
  /** Test-only server-child process effects; production uses real process probes. */
  testServerReapIo?: ServerReapIo
  /**
   * Whether the server link is up RIGHT NOW (POD-3156).
   *
   * `send` above cannot answer this: it drops silently when the socket is down
   * (`connection-state.ts`), so a caller that needs to know whether a frame went
   * out has to ask separately. The log forwarder is the one caller that does —
   * it keeps the batch when the answer is no, rather than losing the window an
   * operator raised the daemon to see.
   */
  isConnected: () => boolean
  /** Live items waiting in the runtime-event outbox: the history backfill uploads only at 0. */
  runtimeEventsPending?: () => number
  /** The server's HTTP address for a machine upload path; undefined with no server. */
  machineUploadUrl?: (path: string) => string | undefined
  /** The live link accepted terminal.picture.v1 (POD-4912). */
  picturesAccepted?: () => boolean
  /**
   * The live link accepted topics.v1 (ADR 7 Amendment 2): host metrics are then
   * sampled only while the server demands `machine.metrics:<self>`, and go out
   * as `topicPublish`. Absent or false keeps the pre-topics always-on sample.
   */
  topicsAccepted?: () => boolean
  /** The live link accepted chat-history.problem.v1 (POD-9195). */
  historyProblemsAccepted?: () => boolean
  /** The live link's server answers a cloud sandbox's git calls (POD-9341). */
  gitCallsAccepted?: () => boolean
  retryHandshake?: () => void
  /** Settings held by the daemon (POD-7689), when the daemon database is open. Features
   *  register their handlers on it through the context; the caller starts it. */
  machineSettings?: import('./settings').DaemonSettings
  /** The machine-command runner (POD-7688), built over the daemon database. */
  machineCommands?: MachineCommandRunner
  /**
   * The kinds that runner runs: the host registers the ones that need its sessions on them
   * (`session.interrupt`, POD-7675).
   */
  machineCommandKinds?: CommandKinds
  /** The one owner of each session's agent state (POD-7682). */
  agentState?: AgentStateOwner
  /** The one sender of machine reports (POD-7725). */
  machineReports?: MachineReportSender
  discoveryReports?: import('./db').DaemonReports
  /** The observer checkpoints in the daemon database (POD-7682). */
  observationCheckpoints?: ObservationCheckpointStore
  /** Each session's last finished item in the outbox (POD-9055). */
  itemPositions?: import('./db').ItemPositionStore
  /** A chat's new messages wait behind the ones the server is missing (POD-9567). */
  chatHold?: ChatHold
  /**
   * The `machineInventory` and `machineHarnessDescriptors` report kinds (POD-8005). Absent
   * (tests): a probe reports nothing.
   */
  inventoryValues?: Omit<InventoryReports, 'probed'>
  machineModelsReport?: import('./db').ReportValue<import('@podium/protocol').MachineModelsReport>
  quotaReports?: {
    db: import('./db').DaemonDatabase
    inventory: import('./db').DaemonReportKinds['machineInventory']
    reading: import('./db').DaemonReportKinds['machineQuota']
    history: import('./db').DaemonReportKinds['machineQuotaHistory']
  }
  refreshCheckouts?: () => Promise<boolean>
  /** The `sessionTitle` report kind (POD-7671). Absent (tests): titles are not reported. */
  sessionTitleReport?: SessionTitlesDeps['report']
  /**
   * The keeper of each session's terminal activity (POD-7679), built by the daemon beside the
   * last-active time that tells it the fine activity time (POD-8054). Absent (tests): one without
   * a report kind, so activity is not reported. The runtime closes it.
   */
  sessionActivity?: SessionActivityKeeper
  /** The `sessionAuth` value kind (POD-8003). Absent (tests): sign-in is not reported. */
  sessionAuthReport?: DaemonContext['sessionAuthReport']
  machineHarnessVersionReport?: DaemonContext['machineHarnessVersionReport']
  machineDiagnosticReport?: DaemonContext['machineDiagnosticReport']
  /** The `sessionCwd` value kind (POD-8004). Absent (tests): the folder is not reported. */
  sessionCwdReport?: SessionCwdValues
  /** The `sessionModel`, `sessionMode` and `sessionColor` kinds (POD-8002). Absent (tests): the
   *  three are not reported. */
  sessionFactReports?: SessionFactsDeps
  sessionContextUse?: Pick<SessionContextUse, 'drop' | 'retain'>
  /** The sessions this daemon holds (POD-7684). */
  heldSessionStore?: HeldSessionStore
  /** The sessions with a delivery waiting or being typed (POD-7681), from `delivery_records`. */
  deliveriesInFlight?: () => ReadonlySet<string>
  /**
   * The daemon database's session records (POD-7709): the engine bindings, the credential
   * markers and the postures. Absent (tests): kept in this process's memory only.
   */
  sessionRecords?: SessionRecordStore
}): Promise<DaemonHostRuntime> {
  if (process.env.PODIUM_REHEARSAL === '1')
    throw new Error('Daemon execution disabled during upgrade rehearsal')
  const { options: opts, instance, build, installDir, send: sendUpstream, sendOutput } = args
  // Which turn each typed message opened, for a Stop that names the message (POD-9602): heard
  // from the journal the drivers' delivery queues write and from the agent state owner.
  const rowTurns = createRowTurns({
    state: (sessionId) => args.agentState?.readAgent(sessionId),
    onStateChange: (listener) => args.agentState?.onChange(listener) ?? (() => undefined),
  })
  const storedJournal = args.deliveryJournal
  const driverJournal: typeof storedJournal =
    storedJournal && ((sessionId) => rowTurns.listening(sessionId, storedJournal(sessionId)))
  /**
   * THE AGENT RUNTIME CONTRACT'S TERMINAL DRIVER (POD-1761 W3), when the flag is
   * on for this daemon or for an individual session.
   *
   * Declared here, built after the context it needs, and TAPPED on the outbound
   * frame sink below — see `terminal-driver.ts`'s header for why that sink is the
   * driver's event source rather than a set of new observer callbacks.
   */
  let terminalRuntime: TerminalRuntime | undefined
  let claudeRuntime: DaemonClaudeSdkRuntime | undefined
  let opencodeRuntime: DaemonOpencodeRuntime | undefined
  let opencode2Runtime: DaemonOpencodeRuntime | undefined
  let codexRuntime: DaemonCodexRuntime | undefined
  let grokRuntime: DaemonGrokRuntime | undefined
  let headlessRuntime: HeadlessRuntime | undefined
  let agentRuntime: DaemonMachineRuntime | undefined
  /**
   * The context, once it exists, for the frame sink below. Declared here for the
   * same reason the four runtimes above are: `send` is built before the context
   * its own consumers need, and the assignment that closes the cycle is at the
   * bottom of the wiring, beside `ctx.agentRuntime`.
   *
   * THE SINK FAILS OPEN ACROSS THAT WINDOW — a frame sent before this is assigned
   * goes upstream untapped rather than throwing. That is safe today because the
   * only `await` in between is `buildMachineInventory` and no session is bound
   * yet, but it is safe by ARRANGEMENT, not by construction: anything that binds
   * or adopts a session above the assignment would silently lose the native-attach
   * re-arm for it. Keep the assignment as early as the wiring allows.
   */
  let context: DaemonContext | undefined
  /** The sessions this daemon holds (POD-7684), built once the context exists. */
  let heldSessions: HeldSessions | undefined
  /** The daemon's hibernation decider (POD-7681), built with the held sessions. */
  let hibernation: Hibernation | undefined
  let cloudSleep: ReturnType<typeof createCloudSleep> | undefined
  let forgetSleepListener: (() => void) | undefined
  /**
   * THE KEEPER OF EACH SESSION'S TERMINAL ACTIVITY (POD-7679, POD-8054): the input, output,
   * activity and submit times, active and busy; a flag or a submit set at once, moved times once a
   * minute. Built and seeded by the daemon before any frame passes.
   */
  const activity = args.sessionActivity ?? createSessionActivityKeeper()
  /** Each session's model, mode and colour, kept as report values (POD-8002). */
  const facts = createSessionFacts(args.sessionFactReports ?? {})
  /**
   * THE FOLDER EACH SESSION WORKS IN (POD-8004): the hook-reported folder resolved to its
   * checkout's root, kept as the session's `sessionCwd` report value, its one path to the server.
   * Seeded from the stored values, so a restart reports nothing for a session that did not move.
   * The terminal driver is told the root for its snapshot.
   */
  const sessionCwdTracker = createSessionCwdTracker({
    resolver: createCwdResolver(),
    ...(args.sessionCwdReport ? { values: args.sessionCwdReport } : {}),
    moved: (sessionId, cwd) => terminalRuntime?.observe({ type: 'terminalCwd', sessionId, cwd }),
  })
  /**
   * A SESSION THIS DAEMON NO LONGER HOLDS TAKES ITS REPORTED VALUES WITH IT: its activity
   * (POD-7679), its context use (POD-8046), its model, mode and colour (POD-8002), its
   * sign-in (POD-8003) and its folder (POD-8004). A report of any that already waits is still
   * sent. `retain` does the same for every session not held at start. Its agent state stays: a
   * resume here goes on from it. Only what the send gate holds of it is let go (POD-9448).
   */
  const sessionValues = {
    drop(sessionId: SessionId): void {
      args.agentState?.end(sessionId)
      activity.drop(sessionId)
      args.sessionContextUse?.drop(sessionId)
      facts.drop(sessionId)
      args.sessionAuthReport?.remove(sessionId)
      sessionCwdTracker.clear(sessionId)
    },
    retain(sessionIds: ReadonlySet<string>): void {
      activity.retain(sessionIds)
      args.sessionContextUse?.retain(sessionIds)
      facts.retain(sessionIds)
      args.sessionAuthReport?.retain(sessionIds)
      sessionCwdTracker.retain(sessionIds)
    },
  }
  /**
   * Every outbound daemon frame, past both observation taps.
   *
   * THE SINK ITSELF LIVES IN `frame-sink.ts`, with its own test, because the taps
   * it applies are load-bearing and an anonymous closure here was reachable only
   * by booting the daemon — see that file's header. The properties it keeps are
   * stated there: it must not recurse on the driver's own `runtimeEvent` output,
   * and it must cost nothing when nothing is listening.
   *
   * The ports are read PER FRAME rather than captured, because the runtime and
   * the context are both built below this line.
   */
  /** The first inventory probe after this start set its values (POD-8005). */
  let inventoryValuesSet = (_changed: boolean) => {}
  /** A session process of this daemon ended: arm the binding reaper (POD-7673). */
  let agentExited = () => {}
  const frameSink = createFrameSink({
    upstream: (frame) => {
      sendUpstream(frame)
    },
    runtime: () => agentRuntime,
    context: () => context,
    agentState: () => args.agentState,
    held: () => heldSessions,
  })
  // A long tool output's body (POD-9059): taken from its item before the item is stored or
  // sent, kept in the state folder until uploaded. Set once the session observers exist.
  let chatBodyCapture: ChatBodyCapture | undefined
  const send = (raw: DaemonMessage): void => {
    const message = captureFrameBodies(raw, chatBodyCapture)
    // Before the sink: a turn the daemon starts is input, and its activity value is numbered
    // before the agent state the sink stores for that turn (POD-7679).
    activityBeforeSend(activity, message)
    frameSink(message)
    if (message.type === 'agentExit') agentExited()
    if (message.type === 'bind') hibernation?.observe(message)
    // The session's process is gone: its activity and last-active values go with it.
    activityAfterSend(sessionValues, message)
  }
  const config = loadConfig()
  const launch = opts.launch ?? agentLaunchCommand
  const { backend, available: durableAvailable } = selectDurableBackend(opts)
  const durable = opts.durable ?? (backend === 'none' ? undefined : createDurableProcess())
  /**
   * NO DURABLE PROCESS, NO SESSIONS (POD-4617). The daemon still boots — so the
   * machine stays visible and inventory and credentials keep working — but
   * every spawn refuses (`launchSpawn`), and the machine carries the reason as
   * a saved diagnostic the app shows, even when it starts offline.
   */
  const backendDiagnostics = durable ? [] : [noDurableBackendDiagnostic()]
  /**
   * THE SERVER-FAMILY ENGINE DURABLE (POD-4433; added additively for the 2.1
   * lifecycle lane inheriting this file). Engines are never terminal sessions,
   * so they never follow the terminal `--backend`: this object always carries
   * the host adapter, which is what pty-less `spawnHeadless` needs. It
   * exists even on `backend=none` so server drivers keep working wherever
   * podium-host builds; where no host can be built their launch refuses loudly
   * instead of forking a child no restart could re-adopt.
   */
  const engineDurable = createDurableProcess()
  const identityStateDir = opts.identityDir ?? stateDir()
  const handedMachineId = process.env[SUPERVISOR_MACHINE_ID_ENV]
  const identity = handedMachineId
    ? {
        machineId: asMachineId(handedMachineId),
        ...(process.env[SUPERVISOR_MACHINE_TOKEN_ENV]
          ? { token: process.env[SUPERVISOR_MACHINE_TOKEN_ENV] }
          : {}),
        ...(process.env[SUPERVISOR_UPDATE_PUBKEY_ENV]
          ? { updatePubkey: process.env[SUPERVISOR_UPDATE_PUBKEY_ENV] }
          : {}),
      }
    : loadIdentity({ dir: identityStateDir })
  const machineId = opts.machineId ?? identity.machineId
  const portableStateFence = new PortableStateFence()
  await mkdir(instance.runtimeDir, { recursive: true })
  const bindingStore = await BindingStore.open({
    dir: join(instance.runtimeDir, 'session-bindings'),
  })
  const sessionBinding = new SessionBinding(bindingStore)
  const homeDir = opts.discovery?.homeDir ?? resolveAgentHomeDir(config)
  const configuredAccountHome = process.env.PODIUM_AGENT_HOME || config.agentHome
  const namedInstanceAccountHome =
    instance.instanceId !== 'default' ? resolveAgentHomeDir(config) : undefined
  const accountHomePath =
    configuredAccountHome ?? namedInstanceAccountHome ?? opts.discovery?.homeDir
  const accountHomeSource: ProvisionedAccountHomeSource | undefined = configuredAccountHome
    ? 'configured'
    : namedInstanceAccountHome
      ? 'named-instance'
      : opts.discovery?.homeDir
        ? 'test-override'
        : undefined
  if (accountHomePath) await mkdir(accountHomePath, { recursive: true, mode: 0o700 })
  const accountHome =
    accountHomePath && accountHomeSource
      ? provisionedAccountHome({
          path: accountHomePath,
          source: accountHomeSource,
          ambientHome: process.env.HOME || homedir(),
        })
      : undefined
  const machineHome = opts.discovery?.homeDir ?? process.env.HOME ?? homedir()
  /**
   * ONE HOME FOR EVERY LOGIN ANSWER (POD-2692). Named once here and handed to
   * both the inventory probe and the synchronous spawn gate below, so the two
   * cannot drift apart the way they did when each derived its own.
   */
  const credentialHome = accountHome?.path ?? homeDir ?? machineHome
  const harnessesDir = opts.harnessesDir ?? defaultHarnessesDir()
  // Made below, once the home registry exists; a wave that settles before
  // then is followed by the next one.
  let podiumHomes: PodiumHomes | undefined
  const harnessRuntime = opts.launch
    ? undefined
    : new DaemonHarnessRuntime({
        machineHome,
        credentialHome,
        // The install ledger, read on every inventory wave (managed installs
        // §7), so a release the CLI publishes appears without a restart.
        managedInstalls: managedInstallsReader(harnessesDir),
        // A managed install that appeared: its Podium home is made, filled
        // from the person's folder and linked from the sign-in folders (§4.3).
        onSettled: (snapshot) => {
          if (!podiumHomes || !snapshot.managed || snapshot.managed.size === 0) return
          podiumHomes
            .reconcile((harness) => snapshot.managed?.has(harness) ?? false)
            .catch((err: unknown) => log.warn('the Podium home could not be made ready', { err }))
        },
      })
  /**
   * UPDATE CHECKS (managed installs §5.5): a timer shortly after start, then
   * every six hours. Never awaited by the connection path. Each round reports
   * the inventory again, once the context exists.
   */
  const harnessUpdater = harnessRuntime
    ? new HarnessUpdater({
        harnessesDir,
        commandEnv: async () => (await harnessRuntime.current()).commandEnvironment.env,
        currentFailed: async (kind) =>
          harnessRuntime.settled()?.inventory.agents.find((agent) => agent.kind === kind)?.install
            ?.managed?.currentFailed?.release,
        report: () =>
          context ? reportInventory(context, { reprobe: true }) : harnessRuntime.reprobe(),
      })
    : undefined
  /**
   * WHICH INSTALL EACH SESSION RUNS (managed installs §6.2), in the same
   * ledger. The rows a previous daemon left are read now, before this one
   * starts any process: once recovery has found which of those sessions still
   * run, the others' rows are dropped (`dropStaleSessionInstalls` below).
   */
  // A daemon on the `launch` test seam runs no real install and records none
  // unless its test names a harnesses folder.
  const sessionInstalls =
    opts.launch && !opts.harnessesDir ? undefined : ledgerSessionInstalls(harnessesDir)
  let inheritedSessionInstalls: SessionId[] | undefined = sessionInstalls
    ?.list()
    .map((row) => row.sessionId)
  const replayPendingBindingReceipts = async (): Promise<number> => {
    let replayed = 0
    for (const owner of await bindingStore.ownersWithPendingReceipts()) {
      replayed += await bindingStore.replayPendingReceiptsForOwner(owner, send)
    }
    return replayed
  }

  // Entries start unlabelled; spawn/reattach/steal label them from the
  // authoritative frame. Nothing here mints a default (POD-4434).
  const sessions = new SessionRegistry()
  /** Keystrokes into a headed session's terminal, as a person at it would type. */
  const writeHeadedPty = (sessionId: SessionId, bytes: string): void =>
    writeHeadedInput(sessions, sessionId, bytes)

  const workerClient = opts.workerClient ?? new DiscoveryWorkerClient()
  // What this process measures about its own loop, at the level the parent
  // stated (loop profile levels design §3). The warning goes out at ANY level:
  // it says the environment asked for something this build does not accept.
  reportLoopProfileWarning(log)
  let loopAccounting: LoopAccountingHandle | undefined
  let stopLoopAttribution: (() => void) | undefined
  let dropLoopAccounting: (() => void) | undefined
  let loopMinuteSink: LoopMinuteFileSink | undefined
  let loopProfileCapture: LoopProfileCapture | undefined
  /** THE daemon's SIGUSR2 listener, held so `close` can remove it. */
  let onDumpSignal: (() => void) | undefined
  const perfDir = join(identityStateDir, 'perf')
  if (atLeast('accounting')) {
    loopMinuteSink = createLoopMinuteSink({
      dir: perfDir,
      component: 'daemon',
    })
    // CPU profiles are an `attribution` artifact (spec §8): below it nothing is
    // constructed, the sampler is never armed and its keep-clear timer never
    // exists. The daemon runs the SAME capture module as the server — a stall
    // here blocks session I/O for every agent on the machine, so it needs the
    // instrument at least as much.
    const capture = atLeast('attribution')
      ? createProfileCapture({
          component: 'daemon',
          level: loopProfileLevel,
          dir: perfDir,
          onKeepClearCost: (ms) => loopAccounting?.noteProfilerCost(ms),
        })
      : undefined
    loopProfileCapture = capture
    const profileStallMs = resolveProfileStallMs()
    // POD-3834: off unless this install asked for it — see the server's copy.
    const profileOnStall = resolveProfileOnStall(config)
    /** Arm a capture, and record it in the minute when the limiter refuses. */
    const requestProfile = (
      trigger: 'stall' | 'signal',
      seconds: number,
      context?: { stallMs?: number },
    ): void => {
      if (!capture) return
      void capture
        .request(trigger, seconds, {
          ...(context?.stallMs === undefined ? {} : { stallMs: context.stallMs }),
          ...(loopAccounting?.latestMinute() ? { minute: loopAccounting.latestMinute() } : {}),
        })
        .then((result) => {
          if (result.suppressed) {
            // `level` cannot happen here and `unavailable` is a property of the
            // runtime, not of this minute — only contention is worth counting.
            if (result.reason === 'running' || result.reason === 'rate-limited') {
              loopAccounting?.noteProfileSuppressed()
            }
            return
          }
          log.warn('loop profile captured', {
            path: result.path,
            trigger,
            seconds,
            traceCount: result.traceCount,
            bytes: result.bytes,
          })
        })
        .catch((err: unknown) => {
          log.warn('loop profile capture failed', {
            trigger,
            reason: err instanceof Error ? err.message : String(err),
          })
        })
    }
    loopAccounting = startLoopAccounting({
      component: 'daemon',
      level: loopProfileLevel,
      sink: loopMinuteSink,
      // The per-stall record is an ATTRIBUTION-level artifact: at `accounting`
      // the minute record already carries the stall counts and percentiles, and
      // the activity mix this reporter names is not being collected anyway.
      ...(atLeast('attribution')
        ? {
            onLongTick: (stall) => {
              reportLongTick(stall.durationMs, stall.classification, stall.utilizationPct)
              // Armed AFTER the stall, on the premise that stalls recur in
              // bursts, so the next one lands inside the window (spec §8).
              if (profileOnStall && stall.durationMs >= profileStallMs) {
                requestProfile('stall', 10, { stallMs: stall.durationMs })
              }
            },
          }
        : {}),
    })
    // THE daemon's SIGUSR2 — one listener for the whole process, held in a
    // local so `close` can take it off again.
    //
    // Both halves of the dump hang off this one registration: the profile
    // capture here, and the attribution totals POD-3817 adds beside it. A
    // second `process.on('SIGUSR2')` would not replace this one, it would run
    // alongside it, and the reader would have no way to tell which dump they
    // were looking at — so anything new goes INSIDE this callback.
    //
    // Removing it on close matters because a daemon can be started and stopped
    // repeatedly in one process (every integration test does): listeners would
    // otherwise accumulate past Node's warning threshold, and a signal after
    // close would call `requestProfile` on a capture that has already been
    // stopped. `podium perf profile daemon` leaves the duration in the request
    // file; a signal sent by hand gets 10 s.
    if (atLeast('attribution')) {
      onDumpSignal = () => {
        // The attribution totals go FIRST because they are synchronous: they are
        // in the journal the moment the signal lands, where the profile file
        // arrives a whole window later. A reader correlating the two should pair
        // them by the profile envelope's `startedAt`, not by adjacency.
        dumpLoopTotals()
        return requestProfile('signal', takeProfileRequest(perfDir))
      }
      process.on('SIGUSR2', onDumpSignal)
    }
    // POD-600's loop-stall classifier stays in loop-attribution.ts; boot merely
    // turns it on. Moving connection code must never absorb this instrumentation.
    if (atLeast('attribution')) {
      // The seams reach the accounting through a module-level registry, so
      // register here, BEFORE `startLoopAttribution` patches the schedulers and
      // before any subsystem schedules work — otherwise the daemon's first costs
      // are recorded under a name and billed to no bucket. REGISTERED, not
      // assigned: `all-in-one` hosts the server in this same PID and registers
      // its own handle, and both describe the one loop they share.
      dropLoopAccounting = addLoopAccounting(loopAccounting)
      stopLoopAttribution = startLoopAttribution()
    }
  }
  // Podium's harness homes (credential management §10). Removing one first
  // stops what runs in it: wired below once the engines exist.
  const homesRoot = opts.homesDir ?? join(stateDir(), 'homes')
  const settledCommandEnv = (): Record<string, string> =>
    Object.fromEntries(
      Object.entries(harnessRuntime?.settled()?.commandEnvironment.env ?? {}).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    )
  const codexHookTrust = new CodexHookTrust({
    root: homesRoot,
    probe: ({ installation, flags, probeHome }) =>
      probeCodexLaunchHookTrust({
        executable: installation.executable,
        env: { ...settledCommandEnv(), CODEX_HOME: probeHome },
        flags,
        cwd: probeHome,
      }),
    // The throwaway home: Codex's daemon there stopped, by the Codex the
    // probe ran, then deleted.
    cleanProbeHome: async (probeHome, installation) => {
      await stopHome(
        { homeId: 'probe', credentialId: 'probe', harness: codexHarnessKind, dir: probeHome },
        {
          ...systemProcessPorts,
          sessionsIn: () => [],
          stopSession: async () => undefined,
          codexExecutable: () => installation.executable,
          commandEnv: settledCommandEnv,
        },
      )
      await rm(probeHome, { recursive: true, force: true })
    },
  })
  /** What the last settled wave says of managed installs (§4.2), for callers
   *  with no snapshot in hand. */
  const settledHomeFacts = () => snapshotHomeFacts(harnessRuntime?.settled() ?? {})
  const homes = new HomeRegistry({
    root: homesRoot,
    beforeRemove: (home) =>
      stopHome(home, {
        ...systemProcessPorts,
        sessionsIn: (homeId) =>
          [...ctx.sessions.entries()]
            .filter(
              ([sessionId, session]) =>
                session.harnessContext?.harnessHome?.id === homeId ||
                ctx.access.homeIdOf(sessionId, settledHomeFacts()) === homeId,
            )
            .map(([sessionId]) => sessionId),
        // The daemon's own decision, not the server's kill: so it says the
        // process ended, the way an exit would, or the session reads live.
        stopSession: async (sessionId) => {
          await stopSessionProcess(ctx, { sessionId: sessionId as SessionId })
          ctx.send({ type: 'agentExit', sessionId: sessionId as SessionId, code: 143 })
        },
        // The Codex this home runs (managed installs §6.1): Podium's install
        // when there is one, else the person's.
        codexExecutable: (home) => homeExecutable(harnessRuntime?.settled(), home),
        commandEnv: settledCommandEnv,
      }),
  })
  const discoveryLoop = args.discoveryReports
    ? createDiscoveryLoop({
        workerClient,
        reports: args.discoveryReports,
        homeDir,
        // Every Podium home is scanned too (§10): its directory is that harness's root.
        extraRoots: () => homeDiscoveryRoots(homes.list()),
        cachePath: opts.discovery?.cachePath,
        background: opts.discovery?.background ?? true,
        intervalMs: opts.discovery?.scanIntervalMs ?? DEFAULT_DISCOVERY_SCAN_INTERVAL_MS,
      })
    : undefined
  discoveryLoop?.start()
  const gates = createReattachGates()
  // A native Claude login emits a terminal success line before its credential
  // store is necessarily observable by any portable file detector. Keep the
  // observer callback cheap and install the inventory reprobe once `ctx` exists.
  let requestAuthRefresh: (sessionId: SessionId) => void = () => {}
  // Late-bound: `ctx` is assembled below, but observer setup (spawn/reattach)
  // always runs after it. The session's one TerminalScreen model is created on
  // first use here, so production observers never construct a second emulator.
  let daemonCtx: DaemonContext | undefined
  // POD-7671: every terminal title, filtered and reported only when it changed; the report is
  // its one path (POD-8002).
  const titles = createSessionTitles({ report: args.sessionTitleReport })
  const agentDetails = new AgentDetails()
  const observers = createSessionObservers({
    agentDetails,
    sessionBinding,
    send,
    facts,
    onLook: (sessionId, signature) => hibernation?.look(sessionId, signature),
    titles,
    homeDir,
    // The session child's account (POD-6536): the credential home and the
    // settled command env, through the adapter's roots rule.
    accountFor: (kind) =>
      harnessAccount(kind, credentialHome, harnessRuntime?.settled()?.commandEnvironment.env ?? {}),
    transcriptRoot: join(identityStateDir, 'transcripts'),
    onTranscriptDirty: (path) => discoveryLoop?.markConversationDirty(path),
    cwdTracker: sessionCwdTracker,
    // Commits and touched files reach the server only on the driver's runtime event stream.
    onGitActivity: (activity) => terminalRuntime?.observe(activity),
    onState: (observation) => terminalRuntime?.observeState(observation),
    ...(args.agentState ? { agentState: args.agentState } : {}),
    // POD-7682: the observers accept their own observations against the checkpoints in the
    // daemon database and hand each one to the terminal driver in process.
    onObservation: (observation) =>
      terminalRuntime?.observe({ type: 'terminalObservation', observation }),
    ...(args.observationCheckpoints ? { checkpoints: args.observationCheckpoints } : {}),
    contextIdentity: (sessionId) =>
      terminalRuntime?.has(sessionId)
        ? terminalRuntime.contextIdentity(sessionId)
        : headlessRuntime?.contextIdentity(sessionId),
    onContextPayload: (sessionId, payload, causal) => {
      if (terminalRuntime?.has(sessionId))
        terminalRuntime.observeContextPayload(sessionId, payload, causal)
      else if (headlessRuntime?.handleFor(sessionId)?.binding.driver === 'headless')
        headlessRuntime.observeContextPayload(sessionId, payload, causal)
    },
    onContextLost: (sessionId) => {
      if (terminalRuntime?.has(sessionId)) terminalRuntime.loseContext(sessionId)
      else if (headlessRuntime?.handleFor(sessionId)?.binding.driver === 'headless')
        headlessRuntime.loseContext(sessionId)
    },
    onContextReset: (sessionId) => {
      if (terminalRuntime?.has(sessionId)) terminalRuntime.invalidateContext(sessionId)
      else if (headlessRuntime?.handleFor(sessionId)?.binding.driver === 'headless')
        headlessRuntime.invalidateContext(sessionId)
    },
    onAuthSignal: (sessionId) => requestAuthRefresh(sessionId),
    sharedScreenFor: (sessionId) =>
      daemonCtx ? terminalScreenFor(daemonCtx, sessionId).model : undefined,
    writeInput: writeHeadedPty,
    onExactCodexBinding: async (sessionId, nativeId) => {
      await sessionBinding.transition({
        event: 'hook-repin',
        transitionId: `repin:process:codex-thread:${nativeId}`,
        sessionId,
        evidenceSource: 'process-ownership-receipt',
        value: nativeId,
        nativeKind: 'codex-thread',
        observedAt: new Date().toISOString(),
        pendingServerAck: { nativeKind: 'codex-thread', value: nativeId },
      })
      if (!(await bindingStore.recordPendingCodexReceipt(sessionId, nativeId, 'process'))) {
        throw new Error(`Codex receipt ${sessionId} has no owned binding`)
      }
      await bindingStore.replayPendingReceiptForSession(sessionId, send)
    },
    tailSeedGate: gates.tailSeedGate,
  })

  const agentRelayHub = createAgentRelayHub(send)
  const browserOpen = createBrowserOpenManager(send, {
    classify: (sessionId, url) => {
      const manifest = observers.adapterFor(sessionId)
      const classify = manifest && declaredValue(manifest.classifyBrowserOpen)
      return classify?.(url)
    },
  })
  const primeSource = (sessionId: SessionId) =>
    agentRelayHub.relay({
      sessionId,
      router: 'issues',
      proc: 'prime',
      input: {},
    })
  const mailInjector = createMailInjector((sessionId) =>
    agentRelayHub.relay({
      sessionId,
      router: 'issues',
      proc: 'mailPending',
      input: {},
    }),
  )
  const ackReminder = createAckReminderInjector((sessionId) =>
    agentRelayHub.relay({
      sessionId,
      router: 'messages',
      proc: 'pendingReminders',
      input: {},
    }),
  )
  const mailContext = composeMailContext(mailInjector, ackReminder)
  // The seat (POD-6108, D5): a session below a coordinator may not ask the user.
  // The server words the refusal; every engine family and the terminal hooks
  // hand it to the model in place of the ask.
  const askUserGate: AskUserGate = async (sessionId) => {
    const seat = await agentRelayHub.relay({ sessionId, router: 'issues', proc: 'seat', input: {} })
    const refusal = seat.ok
      ? (seat.result as { askUserRefusal?: unknown } | undefined)?.askUserRefusal
      : undefined
    return typeof refusal === 'string' ? refusal : null
  }
  const respondTo = composeResponders(
    async (sessionId, payload, signal) =>
      askUserHookResponse(askUserGate, sessionId, payload, signal),
    async (sessionId, payload, signal) =>
      terminalRuntime?.respondToHook(sessionId, payload, signal) ?? null,
  )
  const ingest = await startHookIngest({
    port: opts.hooks?.port ?? resolveHookPort(config),
    ...(instance.hookSocketPath ? { socketPath: instance.hookSocketPath } : {}),
    // The driver's boundary context, answered over a terminal session's HTTP
    // hooks with the same codec the stream engine answers in band (POD-5814).
    boundaryContext: async (sessionId, payload, signal) => {
      const operation = terminalRuntime?.boundaryContextFor(sessionId)
      return operation ? boundaryHookResponse(operation, payload, signal) : null
    },
    respondTo,
    beforeAck: async (sessionId, payload) => {
      const fields =
        payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : undefined
      const nativeId = fields?.session_id ?? fields?.sessionId
      if (typeof nativeId !== 'string' || nativeId.length === 0) return
      const binding = await bindingStore.read(sessionId)
      if (!binding) throw new Error(`Native receipt ${sessionId} has no owned binding`)
      const nativeKind = manifestFor(binding.agentKind)?.resumeKind
      if (!nativeKind) return
      if (
        !(await bindingStore.recordPendingNativeReceipt(
          sessionId,
          { kind: nativeKind, value: nativeId },
          'native-hook',
        ))
      )
        throw new Error(`Native receipt ${sessionId} has no owned binding`)
      await bindingStore.replayPendingReceiptForSession(sessionId, send)
    },
    onPayload: (sessionId, payload) => {
      // THE DRIVER SEES THE RAW HOOK FIRST. A `UserPromptSubmit` is the causal
      // accept a terminal receipt anchors to, and waiting for it to become a
      // delivered, acked, fenced observation would report `unverified` for sends
      // the harness had already taken (POD-1761 W3). No-op when unflagged.
      agentRuntime?.onHookPayload(sessionId, payload)
      observers.onHookPayload(sessionId, payload)
    },
  })

  const agentRelay = await startAgentRelayServer({
    port: opts.agentRelay?.port ?? resolveAgentRelayPort(config),
    openUrl: (sessionId, url) => browserOpen.capture(sessionId, url),
    relay: async (request) => {
      if (request.router === 'session' && request.proc === 'setWorktree') {
        const path = (request.input as { path?: unknown } | null | undefined)?.path
        if (typeof path !== 'string' || !isAbsolute(path)) {
          return {
            ok: false,
            error: 'path must be an absolute directory path',
          }
        }
        const found = await stat(path).catch(() => null)
        if (!found?.isDirectory()) return { ok: false, error: `no such directory: ${path}` }
        const worktree = await sessionCwdTracker.setExplicit(request.sessionId, path)
        return { ok: true, result: { worktree } }
      }
      return agentRelayHub.relay(request)
    },
  })
  /**
   * A stable agent-facing port was taken, so the endpoint moved (POD-1229).
   *
   * Saved during boot, before any link exists. The report store retains them across a
   * daemon restart and sends them after the server resumes its report history.
   */
  const portConflicts = [
    ...(ingest.portConflict
      ? [describePortConflict(HOOK_INGEST_ENDPOINT, ingest.portConflict, instance.instanceId)]
      : []),
    ...(agentRelay.portConflict
      ? [describePortConflict(AGENT_RELAY_ENDPOINT, agentRelay.portConflict, instance.instanceId)]
      : []),
  ]
  for (const diagnostic of [...portConflicts, ...backendDiagnostics]) {
    args.machineDiagnosticReport?.set(diagnostic)
  }
  for (const diagnostic of portConflicts) {
    // Two audiences, deliberately. This line is for whoever is watching the
    // daemon's journal; the diagnostic below is for the person who only ever
    // sees the app and would otherwise be told their machine is offline.
    log.error(diagnostic.title, { code: diagnostic.code, detail: diagnostic.body })
  }
  if (ingest.socketConflict) {
    // Hooks still arrive on the loopback port; only the user-only socket is
    // missing, so this daemon carries on rather than never becoming ready
    // (POD-7877).
    log.warn('hook ingest socket is served by another process; hooks use the loopback port', {
      path: ingest.socketConflict.path,
      waitedMs: ingest.socketConflict.waitedMs,
    })
  }

  const outputScheduler = new OutputScheduler({ flush: sendOutput })

  const parentHasServer =
    process.env.PODIUM_UNDER_PARENT === '1' && process.env[PARENT_HAS_SERVER_ENV] === '1'

  /**
   * Read ONCE, at boot, because it is a fact about how this process was started
   * and cannot change while it runs — and because the operator deserves to see
   * it in the log of the terminal they are watching, not only in the browser.
   */
  const convergenceRefusal = refuseConvergence({
    exitStopsServer: opts.exitStopsServer ?? false,
    env: process.env,
  })
  if (convergenceRefusal) {
    log.warn(
      'this daemon shares its process with the podium server and nothing would restart it — ' +
        'updates will be refused here; stop podium and start it again to pick one up, or run ' +
        '`podium setup` to install it as a service that can update itself',
    )
  }

  /**
   * The OTHER refusal, and the one that has to be asked per target (POD-2213):
   * would the build we are about to swap in be able to open this machine's
   * database? Read fresh at every grant — this daemon outlives its own server's
   * migrations — and never at boot, where the answer would already be stale.
   *
   * AND THIS DAEMON'S OWN DATABASE (POD-7690): the build swapped in brings a daemon that must
   * open `runtime/daemon.db`, so its ledger is compared with the target's `daemonMigrations`
   * under the same rules. No daemon database here (the switch is off) means no check.
   */
  const readDaemonApplied = () =>
    readDaemonAppliedMigrations(daemonDatabasePath(instance.runtimeDir))
  const schemaGate = createSchemaGate({
    readApplied: () => readAppliedMigrations(),
    readDaemonApplied,
    currentVersion: build.appVersion ?? 'dev',
  })

  // One runner per daemon: overlapping grants are serialized here rather than
  // racing to swap the same binary.
  const grantRunner = createGrantRunner({
    currentVersion: () => build.appVersion ?? 'dev',
    caps: deliveryCaps(build),
    ...(process.env.PODIUM_UNDER_PARENT === '1'
      ? {
          installTarget: (
            target: import('@podium/protocol').UpdateTarget,
            publisherPubkey?: string,
          ) =>
            requestParentSwap({
              expectedVersion: target.version,
              target: target as unknown as Record<string, unknown>,
              ...(identity.updatePubkey ? { pinnedPubkey: identity.updatePubkey } : {}),
              ...(publisherPubkey ? { publisherPubkey } : {}),
            }),
        }
      : {}),
    fetchArtifact: (asset, trust, signal, onProgress, publisherPubkey) =>
      fetchArtifact(asset, {
        fetch: globalThis.fetch,
        // BOTH ROOTS ARE OFFERED; the TARGET picks. `pubkey` is the baked
        // release key, `pinnedPubkey` the one this daemon pinned when it paired
        // — and `trust`, stamped by the server's resolver from the channel, is
        // what decides between them. This daemon never infers it (spec §1).
        pubkey: PODIUM_UPDATE_PUBKEY,
        ...(identity.updatePubkey ? { pinnedPubkey: identity.updatePubkey } : {}),
        ...(publisherPubkey ? { publisherPubkey } : {}),
        ...(trust ? { trust } : {}),
        // Delivery decides WHEN there is news; `applyGrant` turns each one into
        // an `updateStatus` frame (POD-2101).
        ...(onProgress ? { onProgress } : {}),
        ...(signal ? { signal } : {}),
      }),
    swap: (bytes) => {
      if (!installDir) throw new Error('binary delivery requires an installed daemon')
      return swapHeadlessBundle(bytes, installDir)
    },
    legacyHealthGate: process.env.PODIUM_UNDER_PARENT !== '1',
    refuse: (target, grant) =>
      convergenceRefusal ??
      (process.env.PODIUM_UNDER_PARENT !== '1'
        ? legacyRollbackRefusal(
            readPendingGrant(instance.runtimeDir),
            target.version,
            grant.retryRollback,
            grant.grantId,
          )
        : undefined) ??
      schemaGate(target),
    releaseHadMigrations: (target) => {
      try {
        return releaseCarriesNewMigrations(target, readAppliedMigrations(), {
          applied: readDaemonApplied(),
        })
      } catch {
        // The gate immediately above already refuses an unreadable ledger.
        // Preserve unknown if the second read races with a filesystem failure.
        return undefined
      }
    },
    writePending: (pending) => writePendingGrant(instance.runtimeDir, pending),
    restart: async (expectedVersion, handover) =>
      await restartAfterGrant(expectedVersion, handover, {
        ...(opts.restartAfterUpdate ? { provided: opts.restartAfterUpdate } : {}),
        parentManaged: process.env.PODIUM_UNDER_PARENT === '1',
        requestHandover: (request) => requestParentHandover(request),
        exit: process.exit,
      }),
    /**
     * EVERY REPORT THIS MACHINE SENDS, AND WHETHER IT WENT (POD-3224, q13).
     *
     * `send` drops silently when the link is down, which is precisely what
     * happens while the coordinator is applying its own grant — so a wave that
     * "stopped hearing from a machine" and a machine that stopped reporting were
     * the same observation from the coordinator's side, and this side said
     * nothing at all. `debug`, because a download reports per progress frame;
     * the PHASE transitions are the `info` lines above.
     */
    report: (status) => {
      updateLog.debug('update status reported', {
        grantId: status.grantId,
        state: status.state,
        version: status.version,
        ...(status.percent !== undefined ? { percent: status.percent } : {}),
        ...(status.phaseDetail ? { phaseDetail: status.phaseDetail } : {}),
        ...(status.detail ? { detail: status.detail } : {}),
      })
      send(status)
    },
    // THE FLIGHT RECORDER FOR AN UPDATE (POD-3170). `send` drops when the link
    // is down, and a coordinator applying its own grant takes the link down —
    // so the phases of a lost delivery are only ever knowable from here.
    //
    // On its OWN namespace since POD-3224, so these reach the coordinator's
    // `logs/fleet/<workspace>/<machine>.ndjson` under the steady stream rather than only
    // under an operator's raise — which is the raise nobody thinks to make until
    // after the update they wanted to understand.
    log: (event, fields) => updateLog.info(event, fields),
    now: Date.now,
  })
  const applyUpdateGrant = (grant: Extract<ControlMessage, { type: 'updateGrant' }>) => {
    if (process.env.PODIUM_MACHINE_UPDATE_OWNER === 'supervisor')
      return requestMachineUpdate(instance.runtimeDir, '/grant', grant).then(() => undefined)
    if (!parentHasServer) return grantRunner.apply(grant)
    send({
      type: 'updateStatus',
      grantId: grant.grantId,
      targetVersion: grant.target.version,
      state: 'rejected',
      version: build.appVersion ?? 'dev',
      detail:
        'duplicate update route: this all-in-one daemon is session-only; ' +
        'the parent-backed local participant owns this machine',
    })
    return Promise.resolve()
  }

  /**
   * THE FLIGHT RECORDER STARTS BEFORE THE SERVER LINK DOES (POD-3156).
   *
   * Installed here rather than in `connected()` because its entire value is
   * having been running when the thing an operator later asks about happened —
   * a recorder armed at first connect is a recorder that missed every boot
   * problem there is. `warn`+ leaves the host continuously from this point on,
   * and an `error` takes the recorder's unsent tail with it; see
   * `@podium/runtime/log-forward` (POD-3184).
   *
   * `boot` is READ, not assumed: it is whatever this process's own logging
   * composition root settled on (env, defaults, supervision mode), so a reset
   * puts the daemon back where it started rather than at a level written down
   * here that could disagree with it.
   */
  /**
   * THE UPDATE PATH IS WORTH MORE THAN THIS DAEMON'S DEFAULT (POD-3224).
   *
   * A floor rather than a level: an operator raising this daemon to `debug`
   * still gets `debug` here, which a most-specific-wins override would have
   * capped at `info` at the exact moment they were asking.
   *
   * It lifts BOTH what the journal keeps and what the steady stream forwards
   * (`log-forward.ts` reads the same floor), so a delivery's phases —
   * accepted, download deciles, verified, swapped, restarting, and what the next
   * boot concluded — reach the coordinator's `logs/fleet/<workspace>/<machine>.ndjson`
   * without anybody having raised this machine first. That raise is the one
   * nobody thinks to make until after the update they wanted to understand.
   *
   * Bounded by the call sites: per-frame status reports and per-chunk download
   * progress are `debug` and stay local.
   */
  setNamespaceFloor('daemon:update', 'info')
  const logForwarding = installDaemonLogForwarding({
    boot: resolveLevel('daemon'),
    /**
     * THIS DAEMON MAY BE THE SERVER'S OWN PROCESS (POD-3184, POD-8168).
     *
     * It is the same fact the boot record reports as `topology: 'server-process'`,
     * read from the same option. There the steady stream would file a second
     * copy of records this process's own file sink has already written to this
     * machine's disk, so it is off — and a raise still forwards, which is what
     * makes an all-in-one install answer a raise with its whole process.
     */
    coResident: opts.inServerProcess === true,
    // The socket DROPS rather than queues when the link is down
    // (`connection-state.ts`), so this reports whether the frame went out and
    // the sink keeps the batch when it did not.
    send: (batch) => {
      if (!args.isConnected()) return false
      send({
        type: 'daemonLogBatch',
        records: batch.records,
        ...(batch.dropped !== undefined ? { dropped: batch.dropped } : {}),
        // The BUILD that wrote these records, on the batch: a daemon can
        // self-update under a live socket, and the records either side of that
        // came out of two different programs.
        ...(build.appVersion ? { v: build.appVersion } : {}),
      })
      return true
    },
  })

  // THE ONE WATCH REGISTRY (ADR 7 Amendment 2 D22). Producers register below.
  const topicWatches = new TopicWatchRegistry()
  agentDetails.register(topicWatches, send)
  // Concertmaster desktops (POD-7526): none at boot; each starts on demand.
  // Their processes carry the session's ownership stamps, so the session
  // reaper takes them with the session.
  const desktops = new DesktopManager({
    send,
    // Each person's desktop home lives here (POD-7732): `<stateDir>/desktop/<person>/`.
    stateDir: stateDir(),
    streamEndpoint: () => {
      if (args.liveEndpoint) return args.liveEndpoint('/desktop-stream/attach', 'desktop-stream')
      const endpoint = new URL('/desktop-stream/attach', args.serverUrl?.() ?? opts.serverUrl)
      endpoint.protocol =
        endpoint.protocol === 'https:' || endpoint.protocol === 'wss:' ? 'wss:' : 'ws:'
      const { workspaceId } = opts
      if (workspaceId) endpoint.searchParams.set('workspace', workspaceId)
      return endpoint.toString()
    },
    env: (sessionId) => ({
      PODIUM_SESSION_ID: sessionId,
      ...(instance.instanceUuid ? { PODIUM_INSTANCE_UUID: instance.instanceUuid } : {}),
    }),
  })
  desktops.registerTopic(topicWatches)
  registerCheckoutWatch({ machineId, watches: topicWatches, send })
  registerProcessesWatch({
    machineId,
    watches: topicWatches,
    send,
    read: (roots) => readMemoryBreakdown(ctx, roots),
    onError: (err) => log.warn('process topic sample failed', { err }),
  })
  // THE SESSION RECORDS (POD-7709): engine bindings, credential markers and postures, in the
  // daemon database. The files of a daemon before the update are taken in first, before any
  // record is read, so a session running across the update is still adopted.
  const sessionRecords = args.sessionRecords ?? inMemorySessionRecords()
  if (args.sessionRecords) importLegacySessionRecordFiles(args.sessionRecords, stateDir())
  useSessionPostureRecords(sessionRecords)
  const unregisterLogLevelSetting = args.machineSettings
    ? registerLogLevelSetting({
        settings: args.machineSettings,
        machineId: () => machineId,
        forwarding: logForwarding,
      })
    : undefined
  // The older messages of chats that are kept off the server, read here (POD-9520).
  const olderPages = new OlderPages({
    readSource: async (request) => await sourceForRead(ctx, addressOf(request)),
  })
  const ctx: DaemonContext = {
    send,
    topicWatches,
    activity,
    ...(args.machineSettings ? { machineSettings: args.machineSettings } : {}),
    ...(args.refreshCheckouts ? { refreshCheckouts: args.refreshCheckouts } : {}),
    // Secrets in memory; only "this session needs a credential" in the session records.
    access: new SessionAccessStore({
      markers: createEngineJournal<AccessMarker>({
        namespace: 'session-access',
        records: sessionRecords,
      }),
      // A recovery's process start waits for the credential (POD-7684): the list says so.
      onAwaiting: (sessionId) => heldSessions?.awaitingAccess(sessionId),
    }),
    homes,
    codexHookTrust,
    ...(sessionInstalls ? { sessionInstalls } : {}),
    ...(args.picturesAccepted ? { picturesAccepted: args.picturesAccepted } : {}),
    acknowledgeQueueDrainReport: args.acknowledgeQueueDrainReport,
    acknowledgeRuntimeEvent: args.acknowledgeRuntimeEvent,
    machineId,
    instanceId: instance.instanceId,
    durableLabelFor: (sessionId) => durableSessionLabel(sessionId, instance.instanceId),
    sessions,
    backend,
    ...(durable ? { durable } : {}),
    launch,
    ...(harnessRuntime ? { harnessRuntime } : {}),
    ...(harnessUpdater ? { harnessUpdater } : {}),
    settingsDir: instance.settingsDir,
    ...(accountHome ? { accountHome } : {}),
    // Inventory publishes this detector's result; selection reads the same fact
    // synchronously so a spawn racing the asynchronous inventory report cannot
    // start a headless server before a logout or Codex grace state reaches the
    // server cache.
    ...daemonHarnessLoginContext(homeDir, credentialHome),
    instanceUuid: instance.instanceUuid,
    outputScheduler,
    observers,
    sessionCwdTracker,
    reattachGate: gates.reattachGate,
    tailSeedGate: gates.tailSeedGate,
    // The socket this daemon actually serves, not the one it was configured
    // with: a session pointed at a socket another process holds posts into it.
    hookSocketPath: ingest.socketPath,
    bindingStore,
    sessionBinding,
    hookEndpointFor: (sessionId) => ingest.endpointFor(sessionId),
    agentRelayEndpointFor: (sessionId) => agentRelay.endpointFor(sessionId),
    agentRelayHub,
    browserOpen,
    desktops,
    workerClient,
    // The ACCOUNT's quota (POD-6534, F08): the credential home, with the
    // command env of the generation current at each fetch, so every harness's
    // credential is read from the folder its session child uses.
    quotaFetcher: managementQuotaFetcher({
      ...(accountHome ? { accountHome } : {}),
      homeDir: homeDir ?? machineHome,
      ...(harnessRuntime ? { harnessRuntime } : {}),
      // The machine's own login where it is the Podium home (POD-7496).
      homes,
    }),
    // Each Podium home's quota, read in that home (credential management §10).
    homeQuota: homeQuotaReader({
      homes: () => homes.list(),
      account: async () => {
        const account = await resolveManagementAccount({
          ...(accountHome ? { accountHome } : {}),
          homeDir: homeDir ?? machineHome,
          ...(harnessRuntime ? { harnessRuntime } : {}),
          homes,
        })
        return account
          ? {
              home: account.home,
              env: account.machineEnv,
              ...(account.snapshot ? { snapshot: account.snapshot } : {}),
              ...(account.ownLoginHomes ? { ownLoginHomes: account.ownLoginHomes } : {}),
            }
          : undefined
      },
    }),
    usageMemo: {},
    portableStateFence,
    ...(args.machineCommands ? { machineCommands: args.machineCommands } : {}),
    // Machine queries (POD-8022): answered from memory, ended with the link.
    machineQueries: new MachineQueryRunner({
      kinds: machineQueryKinds,
      send,
      context: () => ({
        homeDir: ctx.homeDir,
        ...(cloudSleep ? { cloudSleepCheck: cloudSleep.check } : {}),
        refreshInventory: (request, signal) => refreshInventory(ctx, request, signal),
        ...(args.refreshCheckouts ? { refreshCheckouts: args.refreshCheckouts } : {}),
        sessions: ctx.sessions,
        agentRuntime: ctx.agentRuntime,
        workerClient: ctx.workerClient,
        ...(ctx.harnessInstalls ? { harnessInstalls: ctx.harnessInstalls } : {}),
        ...(ctx.desktops ? { desktops: ctx.desktops } : {}),
        credentials: () => credentialPorts(ctx),
        managementAccount: async () => await resolveManagementAccount(ctx),
        archive: ctx,
        olderPages,
        usage: ctx,
      }),
    }),
    ...(args.agentState ? { agentState: args.agentState } : {}),
    ...(args.machineReports ? { machineReports: args.machineReports } : {}),
    ...(args.machineHarnessVersionReport
      ? { machineHarnessVersionReport: args.machineHarnessVersionReport }
      : {}),
    ...(args.machineDiagnosticReport
      ? { machineDiagnosticReport: args.machineDiagnosticReport }
      : {}),
    ...(args.sessionAuthReport ? { sessionAuthReport: args.sessionAuthReport } : {}),
    ...(args.inventoryValues
      ? {
          inventoryValues: {
            ...args.inventoryValues,
            probed: (changed) => inventoryValuesSet(changed),
          },
        }
      : {}),
    importServerMove: opts.importServerMove,
    restartAfterTransfer:
      opts.restartAfterTransfer ??
      (async (expected, report) => {
        await restartAsServer(report)
        return expected
      }),
    retireAfterTransfer: opts.retireAfterTransfer ?? retireTargetDaemonAfterAcknowledgement,
    ...args.endpointHandoff,
    applyUpdateGrant,
  }
  // Close the late-bound observer loop: observer setup from here on reads the
  // session's one TerminalScreen model.
  daemonCtx = ctx
  // Stopping a turn is a machine command this daemon judges and waits for (POD-7675).
  const agentStateOwner = args.agentState
  if (args.machineCommandKinds && agentStateOwner) {
    args.machineCommandKinds.register(
      'session.interrupt',
      sessionInterruptCommand({
        handle: (sessionId) => ctx.agentRuntime?.handleFor(sessionId),
        state: (sessionId) => agentStateOwner.readAgent(sessionId),
        onStateChange: (listener) => agentStateOwner.onChange(listener),
        rowTurns,
        shellAbort: async (sessionId) => {
          if ((await bindingStore.read(sessionId))?.agentKind !== 'shell') return undefined
          if (sessions.get(sessionId)?.terminal?.kind !== 'headed') return 'no-terminal'
          writeHeadedPty(sessionId, harnessInterrupt('shell').bytes)
          return 'typed'
        },
      }),
    )
  }
  // A running session's model change and its compaction are machine commands this daemon asks
  // its driver for (POD-8065).
  const sessionModelDeps = {
    handle: (sessionId: SessionId) => ctx.agentRuntime?.handleFor(sessionId),
    effective: (sessionId: SessionId) => {
      const declared = ctx.agentRuntime?.capabilitiesFor(sessionId)?.configure
      return declared?.supported ? declared.value.effective : undefined
    },
  }
  args.machineCommandKinds?.register('session.configure', sessionConfigureCommand(sessionModelDeps))
  args.machineCommandKinds?.register('session.compact', sessionCompactCommand(sessionModelDeps))
  // A queued message reaches its session as a machine command (POD-8062); so does its withdraw.
  if (args.machineCommandKinds) {
    const sessionHandle = (sessionId: SessionId) => ctx.agentRuntime?.handleFor(sessionId)
    args.machineCommandKinds.register(
      'session.deliver',
      sessionDeliverCommand({
        handle: sessionHandle,
        shell: async (sessionId) => {
          if ((await bindingStore.read(sessionId))?.agentKind !== 'shell') return undefined
          const terminal = sessions.get(sessionId)?.terminal
          if (terminal?.kind !== 'headed' || !terminal.live) return null
          return {
            write: (bytes, origin) => {
              ctx.heldSessions?.typed(sessionId)
              ctx.observers.recordInputOrigin(sessionId, origin)
              ctx.activity?.input(sessionId, origin, bytes)
              terminal.write(bytes)
            },
            waitingForAnswer: () => agentStateOwner?.current(sessionId)?.phase === 'needs_user',
          }
        },
        ...(agentStateOwner
          ? { onStateChange: (listener) => agentStateOwner.onChange((id) => listener(id)) }
          : {}),
        landUpload: (input) => stageRuntimeAttachment(input),
        send: (turn) => sendRuntimeTurn(ctx, turn),
      }),
    )
    args.machineCommandKinds.register(
      'session.retract',
      sessionRetractCommand({ handle: sessionHandle }),
    )
    // Which rows the session's delivery queue holds (POD-9031): a lost row goes again.
    const deliveryJournal = args.deliveryJournal
    args.machineCommandKinds.register(
      'session.custody',
      sessionCustodyCommand({
        handle: sessionHandle,
        ...(deliveryJournal ? { journal: (sessionId) => deliveryJournal(sessionId) } : {}),
        ...(agentStateOwner
          ? { onStateChange: (listener) => agentStateOwner.onChange((id) => listener(id)) }
          : {}),
      }),
    )
    // An answer to an agent's question reaches the session's driver as a machine command
    // (POD-8064).
    args.machineCommandKinds.register(
      'session.answer',
      sessionAnswerCommand({ handle: sessionHandle }),
    )
  }
  // The Podium home of each harness (managed installs §4.3): filled from the
  // person's own folder, read through the account the daemon manages.
  podiumHomes = new PodiumHomes({
    homes,
    personFolder: async (harness) => {
      const account = await resolveManagementAccount(ctx)
      return account
        ? personFolderOf(harness, { home: account.home, env: account.machineEnv })
        : undefined
    },
  })
  ctx.podiumHomes = podiumHomes
  if (harnessRuntime && harnessUpdater)
    ctx.harnessInstalls = new HarnessInstalls({
      runtime: harnessRuntime,
      updater: harnessUpdater,
      podiumHomes,
      homes,
      harnessesDir,
      report: () => reportInventory(ctx, { rebuild: true }),
      reportProgress: () => reportInventory(ctx, { settled: true }),
    })
  // Installing, checking and every other harness action a person asks for is a machine command
  // this daemon runs to its end (POD-8074).
  if (args.machineCommandKinds)
    registerHarnessCommandKinds(args.machineCommandKinds, { installs: () => ctx.harnessInstalls })
  // Removing a copied login, a home, and a person's browser sign-ins (POD-8075).
  if (args.machineCommandKinds)
    registerRemovalCommandKinds(args.machineCommandKinds, { context: () => ctx })
  // Making a sign-in's home (POD-8117).
  if (args.machineCommandKinds)
    registerHomeEnsureCommandKind(args.machineCommandKinds, { context: () => ctx })
  // A wave that settled before the service existed: catch up on it now.
  const settledAtStart = harnessRuntime?.settled()
  if (settledAtStart?.managed && settledAtStart.managed.size > 0) {
    podiumHomes
      .reconcile((harness) => settledAtStart.managed?.has(harness) ?? false)
      .catch((err: unknown) => log.warn('the Podium home could not be made ready', { err }))
  }
  /**
   * Client terminals (POD-2059), built here and put on the CONTEXT as well as
   * into the opencode host: `sessionPriority` (the viewer signal its idle clock
   * runs on) is a control frame about the machine, not about a driver, and the
   * daemon's hibernation decider (POD-7681) closes and reclaims through it.
   *
   * ABSENT WHEN THE DAEMON HAS NO DURABLE HOST, deliberately (POD-3917). A
   * `backend=none` daemon builds no terminal host at all rather than silently
   * substituting a bare pty — see `createClientTerminalsFor` for the reason. The
   * drivers refuse a Native attach with their per-machine wording, and the
   * metrics below report zero reclaimable attachments.
   */
  const clientTerminals = createClientTerminalsFor(
    // THE SESSION LAYER'S CLIENT HOLD (spec §5): the relay summons nothing
    // itself — it drives this scope, which owns the client durable. `undefined`
    // (backend=none) means no terminals at all, never a substituted backend.
    createSessionClientScope(ctx.durable, homeDir ? { homeDir } : undefined),
    {
      sessions,
      // The one size event (POD-4723): a client TUI's host stating its size is
      // reported and moves the model exactly as a headed pty's does.
      sizeEvent: (sessionId, size, birth, keepsScreen) =>
        onSessionSize(ctx, sessionId, size, birth, keepsScreen),
      // The client TUI's pictures take the headed path's one forwarder (POD-4912).
      picture: (streamId, picture, seed) =>
        forwardPicture(ctx, asSessionId(streamId), picture, seed),
      picturesAccepted: () => ctx.picturesAccepted?.() === true,
      /**
       * WHAT SIZE TO OPEN IT AT (POD-3809): the size the session's program last
       * had — its model's size, which only the host's size events move
       * (POD-4723). Nothing when it never had one: the client host's default.
       */
      birthGeometry: (sessionId) => sessionModelSize(ctx, sessionId),
      // One session-addressed relay for engine terminals and on-demand harness
      // client terminals. The latter intentionally returns the parent session id.
      frames: (streamId, frame) => relayClientFrame(ctx, asSessionId(streamId), frame),
      releaseStream: (streamId) => ctx.outputScheduler.remove(asSessionId(streamId)),
      // The client runs the SESSION'S installation over the session's env
      // (POD-6546): the context it holds, rebuilt from the inventory after a
      // restart. `homeDir` below is still the isolated credential home the
      // child's HOME is pinned to.
      harnessContext: (sessionId, target) =>
        engineSessionHarnessContext(
          ctx,
          sessionId,
          target.kind as BuiltinHarnessKind,
          target.driverId,
          (label) => sessionEngines.engineAlive(label),
        ),
      // THE CLIENT'S LAUNCH TERMS (POD-6858). The client attached to a
      // session runs on the posture the session was spawned on, as the daemon
      // recorded it. A client mounts no MCP of its own.
      launchPosture: async (sessionId, target, context) => ({
        posture: storedSessionPosture(sessionId),
        grants: podiumGrantsFor(
          { stateRoot: stateDir() },
          sessionId,
          { mcpServers: { supported: false, reason: 'a client terminal mounts no MCP' } },
          context,
        ),
        workdir: target.workdir,
        ...(await launchFoldersFor({
          settingsDir: ctx.settingsDir,
          sessionId,
          workdir: target.workdir,
        })),
      }),
      ...(homeDir ? { homeDir } : {}),
      instanceUuid: instance.instanceUuid,
      // The client's installation, recorded for its session (§6.2).
      ...(sessionInstalls ? { sessionInstalls } : {}),
      // The client terminal is a durable session like any other: it lives under
      // whichever host this daemon selected (SPEC-6) — the session-owned scope
      // above, handed to `createClientTerminalsFor` as one object, never rebuilt
      // here per backend.
    },
  )
  // Set only when the daemon has a durable host to build one on (POD-3917).
  if (clientTerminals) ctx.clientTerminals = clientTerminals

  /**
   * THE ONE CGROUP OBSERVER (POD-2413).
   *
   * Built before the runtimes and reading them lazily, because it is on both
   * sides of the same wiring cycle the terminal runtime documents below: every
   * driver host asks it for resource truth, and it asks the machine runtime
   * which sessions exist. Family-blind by construction — a binding carries a
   * scope unit whatever produced it, so one poller covers podium-hosts,
   * app-servers and ACP children alike.
   */
  const scopeMonitor = createScopeMonitor({
    subjects: () =>
      (agentRuntime?.registeredBindings() ?? []).map((binding) => ({
        sessionId: binding.sessionId,
        ...(binding.process.scopeUnit ? { scopeUnit: binding.process.scopeUnit } : {}),
        label: binding.process.key,
        ...(binding.process.pid !== undefined ? { pid: binding.process.pid } : {}),
      })),
    // The pre-cgroup answer, kept for every session that has no scope to read:
    // macOS, an unscoped fallback spawn, or a scope systemd already collected.
    fallbackMemoryBytes: ({ sessionId, label, pid }) =>
      attributeMemory(
        snapshotProcesses(),
        [{ sessionId, label, ...(pid !== undefined ? { pid } : {}) }],
        [],
        { selfPid: process.pid },
      ).agents.find((agent) => agent.sessionId === sessionId)?.bytes,
    onOomKill: ({ sessionId, scopeUnit }) => agentRuntime?.reportOomKill(sessionId, scopeUnit),
  })
  ctx.scopeMonitor = scopeMonitor

  const stageAttachment = (input: Parameters<typeof stageRuntimeAttachment>[0]) =>
    ctx.portableStateFence.run(() => stageRuntimeAttachment(input))

  // Built AFTER the context because the driver hosts need that context. The
  // single assignment at the end closes the wiring cycle: handlers reach every
  // family through `ctx.agentRuntime`, which reaches the daemon through `ctx`.
  const contractHost = {
    ...daemonRuntimeHost(ctx, send, stageAttachment),
    boundaryContext: mailContext.pendingContext,
    onInterruptRequested: (sessionId: SessionId) => observers.onInterruptRequested(sessionId),
  }
  terminalRuntime = createTerminalRuntime(
    contractHost,
    primeSource,
    driverSlotsOver(ctx.sessions, driverJournal),
  )
  // Engine-family facts (POD-4494, spec §4.1/§5): this composition root reads
  // the registry ONCE per harness and hands each family exactly the sections
  // it owns — the families never fetch an adapter by name. The kinds arrive
  // as the families' own values (never literals: the vendor lint counts
  // quoted harness names outside adapters/families). Every harness-shaped
  // value below (argv stems, scope tokens, strip lists, journal namespaces)
  // is read off the adapters through these, never restated here — this file
  // stays wiring-only (1.5).
  const engineSections = (
    kind: AgentKind,
  ): Pick<AgentManifest, 'kind' | 'runtime' | 'inventory'> => {
    const manifest = manifestFor(kind)
    if (!manifest) throw new Error(`no harness adapter for '${kind}'`)
    return { kind: manifest.kind, runtime: manifest.runtime, inventory: manifest.inventory }
  }
  const codexFacts = codexEngineFacts(engineSections(codexHarnessKind))
  const grokFacts = grokEngineFacts(engineSections(grokHarnessKind))
  const claudeFacts = claudeEngineFacts(engineSections(claudeSdkHarnessKind))
  const ocFacts = opencodeFlavor(engineSections(opencodeHarnessKind))
  const oc2Facts = opencode2Flavor(engineSections(opencodeHarnessKind))
  // The engine's durable owner (POD-4433): podium-host under the hood. All
  // four engine families drive the session layer's engine hold.
  /**
   * THE SESSION LAYER'S ENGINE HOLD (spec §4.8 steps 2–6): the
   * `EngineProcessOwner` the families consume, plus the journal
   * store. One instance over the daemon's engine durable, handed to the
   * families directly; the per-session entry owns the per-session policy
   * (`DaemonSession.bindFailed`, kept-engine record), not the process acts.
   * (For POD-4506: this edit touches nothing near the
   * native-client maps at ~1003-1005; their construction is unchanged.)
   */
  // Every engine family's child env, built over the one session process env
  // so each engine's `podium` CLI speaks as its own session (POD-5814).
  const buildEngineEnv = engineEnvBuilder((sessionId, agentKind) =>
    sessionProcessEnv(ctx, sessionId, agentKind),
  )
  const sessionEngines = createSessionEngineScope(engineDurable, {
    sessions: ctx.sessions,
    records: sessionRecords,
    socketRoot: engineSocketRoot,
    access: ctx.access,
    // Engines never follow the terminal `--backend`, so an explicit `none`
    // (which skips the boot probe) must not refuse them: probe lazily, the
    // same memoized resolve the host adapter itself runs at first spawn.
    hostAvailable: () => durableAvailable.host || isHostAvailable(),
    // A session engine's applied terms, to the server with its driver
    // decision (POD-6858 Task 11).
    onLaunchTerms: (sessionId, applied) => reportLaunchTerms(ctx, sessionId, applied),
    // Each start's installation, recorded for the session it serves (§6.2).
    ...(sessionInstalls ? { sessionInstalls } : {}),
  })
  /**
   * ENGINES READ THE SESSION'S CONTEXT (POD-6546), never a snapshot taken
   * when this daemon started. Launch takes argv[0] and the env base off the
   * spec's pinned context; `harnessContextFor` answers the launches that have
   * no spec (adopt, wake) with the context the session holds, or one rebuilt
   * from the current inventory. Version admission runs per installation: the
   * inventory's verified version, or the executable itself under the MACHINE
   * command environment of the current generation (design §3.3).
   */
  const engineContextFor = (kind: AgentKind, driverId: string) => (sessionId: SessionId) =>
    engineSessionHarnessContext(ctx, sessionId, kind as BuiltinHarnessKind, driverId, (label) =>
      sessionEngines.engineAlive(label),
    )
  /**
   * WHAT AN ENGINE STATES ITS LAUNCH TERMS FROM (POD-6858). Podium's grants
   * for a launch with no spec in hand (adopt, wake), over the same context
   * `engineContextFor` answers; such a launch mounts no MCP of its own. And
   * every engine launch's folders: its runtime folder and, for a worktree,
   * the main checkout.
   */
  const engineGrantsFor = (kind: AgentKind, driverId: string) => async (sessionId: SessionId) =>
    podiumGrantsFor(
      { stateRoot: stateDir() },
      sessionId,
      { mcpServers: { supported: false, reason: 'a launch with no spec in hand' } },
      await engineContextFor(kind, driverId)(sessionId),
    )
  const launchFolders = (sessionId: SessionId, workdir: string) =>
    launchFoldersFor({ settingsDir: ctx.settingsDir, sessionId, workdir })
  const machineCommandEnv = async (): Promise<Readonly<Record<string, string>>> =>
    harnessRuntime ? (await harnessRuntime.current()).commandEnvironment.env : {}
  // Session-frame ports shared by the four headless families: the frame sink,
  // the one bind builder, timing stages and the mail continuation. The
  // supervisor owns the wire; the families own the translation.
  const emitBind: ServerSessionFramePorts['emitBind'] = (input) => sendBind(ctx, input)
  const sessionReady: ServerSessionFramePorts['sessionReady'] = (binding) =>
    driverTiming.sessionReady(binding)
  const traceRuntimeEvent: ServerSessionFramePorts['traceRuntimeEvent'] = (binding, event) =>
    driverTiming.runtimeEvent(binding, event)
  const startMailContinuation: ServerSessionFramePorts['startMailContinuation'] = (
    handle,
    isCurrent,
  ) =>
    createMailContinuation(handle, mailContext.pendingContext, isCurrent, (error) =>
      log.warn('issue mail boundary delivery failed', {
        sessionId: handle.binding.sessionId,
        error,
      }),
    )
  const sessionFrames = {
    emitBind,
    sessionReady,
    traceRuntimeEvent,
    startMailContinuation,
    askUserGate,
    // The model, mode and thread title a driver reads, kept as report values (POD-8002).
    sessionFacts: {
      model: facts.model,
      mode: facts.mode,
      title: (sessionId, agentKind, title) => titles.seen(sessionId, agentKind, title, 'native'),
    } satisfies SessionFactsPort,
  }
  /**
   * THE CLAUDE STREAM ENGINE (POD-4499), composed like every other engine:
   * one long-lived `claude` stream-json child per session under podium-host,
   * owned by the session layer's engine hold. The session adapter translates
   * the contract onto it, and `machine-runtime` holds it in the server list
   * like every other server family (POD-4612): journal adopt, reap and bind
   * go through the same generic arms.
   */
  const claudeConversationGone = (input: {
    sessionId: SessionId
    workdir: string
    resumeValue: string
  }): Promise<string | undefined> =>
    conversationGone(ctx, {
      sessionId: input.sessionId,
      agentKind: claudeSdkHarnessKind,
      cwd: input.workdir,
      resume: { kind: 'claude-session', value: input.resumeValue },
    })
  const claudeEngine = createClaudeEngineHost({
    facts: claudeFacts,
    engines: sessionEngines.ownerFor<ClaudeEngineJournalEntry>(claudeFacts.journalNamespace),
    supervision: sessionEngines,
    buildEnv: buildEngineEnv,
    gracefulExitMs: SERVER_GRACEFUL_EXIT_MS,
    // The instance agent home the transcript reader already resolves against
    // (control/transcripts.ts sourceForRead), so the engine child writes its
    // JSONL where sessions.read looks for it (POD-3057).
    ...(homeDir ? { homeDir } : {}),
    harnessContextFor: engineContextFor(claudeSdkHarnessKind, CLAUDE_SDK_DRIVER_ID),
    podiumGrantsFor: engineGrantsFor(claudeSdkHarnessKind, CLAUDE_SDK_DRIVER_ID),
    launchFoldersFor: launchFolders,
    instanceUuid: instance.instanceUuid,
    // The issue prime, from the same source the terminal family primes from,
    // delivered in band at the engine's own boundaries (POD-5814).
    boundaryContextSource: primeSource,
    conversationGone: claudeConversationGone,
  })
  claudeRuntime = createClaudeSdkSessionRuntime({
    agentDetail: (id) => agentDetails.open(id),
    send,
    driverSlots: driverSlotsOver(ctx.sessions, driverJournal),
    ...sessionFrames,
    facts: claudeFacts,
    engine: claudeEngine,
    ...(args.agentState
      ? {
          agentState: {
            read: args.agentState.readAgent,
            report: args.agentState.report,
          },
        }
      : {}),
    stageAttachment,
    isSessionWorktree: (workdir, path) => isWorktreeOfSessionRepository(workdir, path),
    annotations: transcriptAnnotations(),
    transcript: {
      readHistory: contractHost.readHistory,
      archiveTranscript: contractHost.archiveTranscript,
      // The home the archive searches.
      expectedPath: (input) =>
        transcriptExpectedAt({ ...input, home: ctx.homeDir ?? process.env.HOME ?? '' }),
      readFileBytes: (path) => contractHost.readArchiveBytes(path),
    },
    conversationGone: claudeConversationGone,
  })
  /**
   * THE SERVER-FAMILY RUNTIME (POD-1761 W5), built the same way and for the same
   * reason: its host port is this context.
   *
   * UNCONDITIONAL, and it costs nothing. Constructing it allocates two maps; a
   * session only reaches it if its spawn explicitly asked for `opencode-server`,
   * and no `opencode serve` is started until then. Gating the CONSTRUCTION on a
   * flag would mean the flag had to be read before the context existed, which is
   * how the terminal path's own wiring cycle got its comment above.
   */
  const opencodeEngine = createOpencodeEngineHost({
    flavor: ocFacts,
    engines: sessionEngines.ownerFor<OpencodeJournalEntry>(ocFacts.journalNamespace),
    supervision: sessionEngines,
    resources: (subject) => scopeMonitor.resources(subject),
    stageAttachment,
    buildEnv: buildEngineEnv,
    gracefulExitMs: SERVER_GRACEFUL_EXIT_MS,
    checkVersion: async (installation) =>
      opencodeVersionProbe(installation, { env: await machineCommandEnv() }).then((verdict) =>
        verdict.drivable ? null : verdict.diagnostic,
      ),
    harnessContextFor: engineContextFor(ocFacts.harnessKind, ocFacts.driverId),
    podiumGrantsFor: engineGrantsFor(ocFacts.harnessKind, ocFacts.driverId),
    launchFoldersFor: launchFolders,
    /**
     * `attach()`'s client terminal (POD-2059), on the frames path this daemon
     * already runs. The stream id is the key, exactly as the engine variant's
     * endpoint uses the session id — one relay, two kinds of terminal.
     *
     * ABSENT ON A backend=none DAEMON (POD-3917): there is no terminal host
     * to hand over, and the opencode host answers a Native attach with its
     * per-machine refusal instead.
     */
    ...(clientTerminals ? { clientTerminals: engineClientTerminals(clientTerminals) } : {}),
    // The instance agent home: a server-driver child's HOME must be the
    // instance's, exactly as the PTY path's children get it (POD-2247).
    ...(homeDir ? { homeDir } : {}),
    instanceUuid: instance.instanceUuid,
  })
  opencodeRuntime = createOpencodeSessionRuntime({
    flavor: ocFacts,
    engine: opencodeEngine,
    driverSlots: driverSlotsOver(ctx.sessions, driverJournal),
    send,
    ...sessionFrames,
  })
  const opencodeEngine2 = createOpencodeEngineHost({
    flavor: oc2Facts,
    engines: sessionEngines.ownerFor<OpencodeJournalEntry>(oc2Facts.journalNamespace),
    supervision: sessionEngines,
    resources: (subject) => scopeMonitor.resources(subject),
    // Absent on a backend=none daemon (POD-3917): no terminal host, so the
    // opencode host refuses a Native attach with its per-machine wording.
    ...(clientTerminals ? { clientTerminals: engineClientTerminals(clientTerminals) } : {}),
    stageAttachment,
    buildEnv: buildEngineEnv,
    gracefulExitMs: SERVER_GRACEFUL_EXIT_MS,
    checkVersion: async (installation) =>
      opencode2VersionProbe(installation, { env: await machineCommandEnv() }).then((verdict) =>
        verdict.drivable ? null : verdict.diagnostic,
      ),
    harnessContextFor: engineContextFor(oc2Facts.harnessKind, oc2Facts.driverId),
    podiumGrantsFor: engineGrantsFor(oc2Facts.harnessKind, oc2Facts.driverId),
    launchFoldersFor: launchFolders,
    ...(homeDir ? { homeDir } : {}),
    instanceUuid: instance.instanceUuid,
    // V2 migrates the stable CLI's default database to an incompatible
    // schema: isolate only the database (supervisor layout) so both still
    // read the instance's shared credentials and configuration.
    flavorEnv: { OPENCODE_DB: join(stateDir(), 'opencode2.db') },
    makeClient: createOpencode2Client,
  })
  opencode2Runtime = createOpencodeSessionRuntime({
    flavor: oc2Facts,
    engine: opencodeEngine2,
    driverSlots: driverSlotsOver(ctx.sessions, driverJournal),
    send,
    ...sessionFrames,
  })
  /**
   * THE SECOND SERVER-FAMILY RUNTIME (POD-1761 W6), constructed on the same
   * terms and for the same reason as the first: it allocates two maps, and no
   * `codex app-server` child starts until a spawn explicitly asks for
   * `codex-app-server`.
   */
  const codexEngine = createCodexEngineHost({
    facts: codexFacts,
    engines: sessionEngines.ownerFor<CodexJournalEntry>(codexFacts.journalNamespace),
    supervision: sessionEngines,
    resources: (subject) => scopeMonitor.resources(subject),
    stageAttachment,
    buildEnv: buildEngineEnv,
    gracefulExitMs: SERVER_GRACEFUL_EXIT_MS,
    checkVersion: async (installation) =>
      codexAppServerVersionProbe(installation, { env: await machineCommandEnv() }),
    harnessContextFor: engineContextFor(codexFacts.harnessKind, CODEX_APP_SERVER_DRIVER_ID),
    podiumGrantsFor: engineGrantsFor(codexFacts.harnessKind, CODEX_APP_SERVER_DRIVER_ID),
    launchFoldersFor: launchFolders,
    dialSocket: sessionEngines.dialerFor(dialEngineSocket),
    // Omitted outright on a backend=none daemon (POD-3917): without a
    // terminal host the codex host reports it cannot host one, rather than
    // reaching a backend this daemon never selected.
    ...(clientTerminals
      ? {
          attachClient: async ({ sessionId, threadId, clientAddress, workdir }) => {
            try {
              return await clientTerminals.attach({
                sessionId,
                // The 0600 Unix listener the stock TUI dials directly; filesystem
                // permission is the authentication, so there is no secret with it.
                // The attach kind is the family's own token, read as a value.
                target: {
                  kind: codexFacts.attachKind as ClientTerminalKind,
                  conversation: threadId,
                  endpoint: { address: clientAddress },
                  workdir,
                },
              })
            } catch (err) {
              log.warn('could not host a Codex client terminal', { err, sessionId })
              return undefined
            }
          },
          detachClient: ({ sessionId }) =>
            clientTerminals.close(sessionId, codexFacts.attachKind as ClientTerminalKind),
        }
      : {}),
    // Same instance-home rule as the opencode host above (POD-2247).
    ...(homeDir ? { homeDir } : {}),
    instanceUuid: instance.instanceUuid,
  })
  codexRuntime = createCodexSessionRuntime({
    facts: codexFacts,
    engine: codexEngine,
    driverSlots: driverSlotsOver(ctx.sessions, driverJournal),
    send,
    ...sessionFrames,
  })
  const grokEngine = createGrokEngineHost({
    facts: grokFacts,
    traceFrames: process.env.PODIUM_GROK_ACP_TRACE === '1',
    engines: sessionEngines.ownerFor<GrokAcpJournalEntry>(grokFacts.journalNamespace),
    supervision: sessionEngines,
    resources: (subject) => scopeMonitor.resources(subject),
    buildEnv: buildEngineEnv,
    gracefulExitMs: SERVER_GRACEFUL_EXIT_MS,
    checkVersion: async (installation) =>
      grokAcpVersionProbe(installation, { env: await machineCommandEnv() }),
    harnessContextFor: engineContextFor(grokFacts.harnessKind, GROK_ACP_DRIVER_ID),
    podiumGrantsFor: engineGrantsFor(grokFacts.harnessKind, GROK_ACP_DRIVER_ID),
    launchFoldersFor: launchFolders,
    // Omitted outright on a backend=none daemon (POD-3917): same rule as the
    // codex host above — no terminal host, no attach arm.
    ...(clientTerminals
      ? {
          attachClient: async ({ sessionId, grokSessionId, workdir }) => {
            try {
              return await clientTerminals.attach({
                sessionId,
                // A stdio engine has nothing to address: the client comes back
                // through grok's own native store, so the endpoint is empty.
                // The attach kind is the family's own token, read as a value.
                target: {
                  kind: grokFacts.attachKind as ClientTerminalKind,
                  conversation: grokSessionId,
                  endpoint: {},
                  workdir,
                },
              })
            } catch (err) {
              log.warn('could not host a Grok client terminal', { err, sessionId })
              return undefined
            }
          },
        }
      : {}),
    // Same instance-home rule as the opencode host above (POD-2247).
    ...(homeDir ? { homeDir } : {}),
    instanceUuid: instance.instanceUuid,
  })
  grokRuntime = createGrokSessionRuntime({
    facts: grokFacts,
    engine: grokEngine,
    stageAttachment,
    driverSlots: driverSlotsOver(ctx.sessions, driverJournal),
    send,
    ...sessionFrames,
  })
  /**
   * THE HEADLESS RUNTIME (POD-4392): one-shot harness turns behind the
   * contract. Constructed unconditionally like the server-family runtimes —
   * it allocates maps, and nothing starts until a headless turn dispatches
   * through it. Every turn runs under podium-host through the session
   * layer's engine hold (POD-4614), the same door every engine uses.
   */
  headlessRuntime = createHeadlessRuntime(
    {
      send,
      stageAttachment,
      instrumentation: {
        settingsDir: ctx.settingsDir,
        endpointFor: (sessionId, callbackId) =>
          `${ingest.endpointFor(sessionId)}?invocation=${encodeURIComponent(callbackId)}`,
        listen: (sessionId, callbackId, receive) =>
          ingest.register(sessionId, receive, callbackId).dispose,
      },
      turnHarnessContext: ({ sessionId, agent, snapshot }) =>
        driverHarnessContextFrom(ctx, snapshot, agent as BuiltinHarnessKind, undefined, sessionId),
      snapshot: () =>
        harnessRuntime
          ? harnessRuntime.current()
          : buildResolvedInventory({
              ...(ctx.homeDir ? { machineHome: ctx.homeDir } : {}),
              ...(ctx.accountHome ? { credentialHome: ctx.accountHome.path } : {}),
            }),
      engines: () => sessionEngines,
      // ONE RECIPE (POD-6535): the turn's account context over this snapshot,
      // the same credential home every other session child runs under.
      turnChildEnv: ({
        agent,
        sessionId,
        specEnv,
        credentialEnv,
        snapshot,
        harnessContext,
        execEnv,
        envOverlay,
      }) => {
        const { env, strip } = headlessTurnChildEnv({
          // In the session's home when its credential names one (§10).
          context:
            harnessContext ??
            driverHarnessContextFrom(
              ctx,
              snapshot,
              agent as BuiltinHarnessKind,
              undefined,
              sessionId,
            ),
          ...(credentialEnv ? { credentialEnv } : {}),
          ...(specEnv ? { instanceEnv: specEnv } : {}),
          ...(execEnv ? { execEnv } : {}),
          ...(envOverlay ? { envOverlay } : {}),
        })
        return { env, stripEnv: strip }
      },
      // The turn's binary follows its home (managed installs §4.2), the same
      // side `turnChildEnv` above composes for. A home this machine does not
      // hold is refused there, with its own words.
      turnExecutable: ({ agent, sessionId, snapshot }) => {
        try {
          return harnessInstallationFor(
            snapshot,
            agent as BuiltinHarnessKind,
            sessionHomeSide(ctx, sessionId, agent, machineHomeFacts(ctx, snapshot)),
          )?.executable
        } catch {
          return undefined
        }
      },
      assertNativeAccount: (agent, accountId, inventory) =>
        assertNativeHeadlessAccount({
          agent,
          accountId,
          accountHome: ctx.accountHome,
          inventory,
        }),
      // What the instance decides for one turn: the relay pair and, for a
      // tool-less turn, the account home's own Claude config folder. HOME and
      // the command env are the context's (turnChildEnv above), never copied
      // in here, so nothing here can make an inherited key look chosen (F10).
      sessionEnv: ({ sessionId, agent, toolPolicyNone }) => ({
        ...sessionProcessEnv(ctx, sessionId, agent),
        // The account home's Claude folder by the adapter's roots rule over a
        // clean env: `<home>/.claude`, whatever the operator's selector says.
        ...(toolPolicyNone && ctx.accountHome
          ? {
              CLAUDE_CONFIG_DIR: harnessRoots(claudeSdkHarnessKind, ctx.accountHome.path, {}).state,
            }
          : {}),
      }),
      // WHAT ONE TURN STATES ITS LAUNCH TERMS FROM (POD-6858): the same account
      // context `turnChildEnv` composes over, the session's own grants with
      // the turn's MCP servers, and its launch folders.
      turnPosture: async ({ sessionId, agent, cwd, posture, mcpConfig, snapshot }) => {
        const context = driverHarnessContextFrom(
          ctx,
          snapshot,
          agent as BuiltinHarnessKind,
          undefined,
        )
        return launchPosture(
          {
            posture,
            grants: podiumGrantsFor(
              { stateRoot: stateDir() },
              sessionId,
              {
                mcpServers: mcpConfig
                  ? { supported: true, value: { transport: 'inline', config: mcpConfig } }
                  : { supported: false, reason: 'the turn mounts no MCP' },
              },
              context,
            ),
            workdir: cwd,
            context,
          },
          await launchFolders(sessionId, cwd),
        )
      },
      durableLabel: (sessionId) => ctx.durableLabelFor(sessionId),
      bindHeadlessSession: (sessionId, agentKind, cwd, resumeValue, invocation) =>
        ctx.observers.bindHeadlessSession(sessionId, agentKind, cwd, resumeValue, invocation),
      readHistory: async (session, range) => {
        const segmentId = `history:${session.sessionId}:${session.resume?.value ?? ''}`
        if (range.from && (range.from.segmentId !== segmentId || !range.from.pathHint)) {
          throw new DriverRefusalError(
            { reason: 'invalid_value', detail: 'foreign history cursor' },
            'transcript.history',
          )
        }
        const source = await sourceForRead(ctx, session)
        const slice = await source.readSlice({
          ...(range.from ? { anchor: range.from.pathHint } : {}),
          direction: range.direction ?? 'before',
          limit: range.limit,
        })
        const cursor = (anchor: string) => ({ segmentId, pathHint: anchor, components: {} })
        return {
          items: slice.items,
          ...(slice.head ? { head: cursor(slice.head) } : {}),
          ...(slice.tail ? { tail: cursor(slice.tail) } : {}),
          hasMore: slice.hasMore,
        }
      },
      archiveTranscript: contractHost.archiveTranscript,
      readFileBytes: contractHost.readArchiveBytes,
      now: () => Date.now(),
    },
    driverSlotsOver(ctx.sessions, driverJournal),
  )
  // The history backfill (POD-9060): after every connect, the sessions whose history from
  // before the item store is not on the server yet, uploaded in the background.
  const chatHistoryCalls = new ChatHistoryCalls({
    send,
    problemsAccepted: () => args.historyProblemsAccepted?.() === true,
  })
  ctx.chatHistoryCalls = chatHistoryCalls
  // Where each chat stands on the server, asked once a session (POD-9567).
  const { chatHold } = args
  const itemFlow = args.itemPositions
    ? createSessionItemFlow(
        args.itemPositions,
        chatHold && {
          // Granted by every server that knows the older-chats list, not by 0.4.0.
          answers: () => args.historyProblemsAccepted?.() === true,
          hold: chatHold,
          newestOf: (sessionId, signal) => chatHistoryCalls.newestOf(sessionId, signal),
        },
      )
    : undefined
  agentRuntime = createDaemonMachineRuntime({
    terminal: terminalRuntime,
    // One uniform shape per server family (1.5): the machine runtime never
    // branches on which family a session belongs to. The Claude stream engine
    // is one of them (POD-4612) — same journal-adopt, reap and bind arms.
    servers: [opencodeRuntime, opencode2Runtime, codexRuntime, grokRuntime, claudeRuntime],
    headless: headlessRuntime,
    ...(itemFlow ? { itemFlow } : {}),
    inventory: async () =>
      harnessRuntime
        ? (await harnessRuntime.current()).inventory
        : (await buildMachineInventory({ machineId, ...(homeDir ? { homeDir } : {}) })).inventory,
  })
  const closeAgentRuntime =
    typeof args.testAgentRuntime === 'function'
      ? args.testAgentRuntime(ctx.sessions)
      : (args.testAgentRuntime ?? agentRuntime)
  ctx.agentRuntime = closeAgentRuntime as DaemonMachineRuntime
  // Closes the cycle the `let context` declaration above describes. Nothing that
  // binds a session may move above this line — see that comment.
  context = ctx
  // Git in a cloud sandbox (POD-9341): idle until the server says this machine is one.
  const sandboxGitCalls = new SandboxGitCalls({
    send,
    accepted: () => args.gitCallsAccepted?.() === true,
  })
  ctx.sandboxGitCalls = sandboxGitCalls
  const sandboxGit =
    process.platform === 'win32'
      ? undefined
      : new SandboxGit({
          calls: sandboxGitCalls,
          folder: join(stateDir(), 'sandbox-git'),
          socketPath: gitCredentialSocketPath(),
          podium: podiumCommand(),
        })
  useSandboxGit(sandboxGit)
  const unregisterSandboxGit = args.machineSettings
    ? sandboxGit?.register(args.machineSettings, () => machineId)
    : undefined
  // Whether chats are copied up (POD-9520): the server's setting, on while there is none.
  const transcriptCopies = new TranscriptCopies(args.machineSettings, () => machineId)
  const chatHistory =
    args.runtimeEventsPending && args.machineUploadUrl
      ? new ChatHistoryBackfill({
          calls: chatHistoryCalls,
          readSource: (session) => sourceForRead(ctx, session),
          outboxPending: args.runtimeEventsPending,
          holdsRunning: (sessionId) => heldSessions?.holds(sessionId) ?? false,
          copies: () => transcriptCopies.on(),
          uploadUrl: args.machineUploadUrl,
          spoolRoot: join(stateDir(), 'chat-history-spool'),
        })
      : undefined
  // Long tool outputs (POD-9059): bodies wait in the state folder and go after their items.
  const chatBodySpool = new ChatBodySpool(join(stateDir(), 'chat-body-spool'))
  chatBodyCapture = createChatBodyCapture({
    spool: chatBodySpool,
    copies: () => transcriptCopies.on(),
    toolOutputDirOf: (sessionId) =>
      observers.toolOutputDirOf(sessionId) ??
      ctx.sessions.get(sessionId)?.harnessContext?.roots.toolOutput,
    transcriptPathOf: (sessionId) =>
      observers.transcriptPathOf(sessionId) ?? grokRuntime?.transcriptPathOf(sessionId),
    // Images (POD-9064) are read only from the session's own folders: where it works, where its
    // chat attachments are staged, and its harness's session folder (Grok keeps copies there).
    allowedFoldersOf: (sessionId) => {
      const transcript = observers.transcriptPathOf(sessionId)
      return [
        heldSessions?.holding(sessionId)?.cwd,
        sessionCwdTracker.rawCwd(sessionId),
        sessionUploadsDir(sessionId),
        transcript ? dirname(transcript) : undefined,
      ]
    },
  })
  const chatBodies =
    args.runtimeEventsPending && args.machineUploadUrl
      ? new ChatBodyUploader({
          spool: chatBodySpool,
          calls: chatHistoryCalls,
          outboxPending: args.runtimeEventsPending,
          uploadUrl: args.machineUploadUrl,
          linked: () => args.isConnected(),
          copies: () => transcriptCopies.on(),
        })
      : undefined
  transcriptCopies.onChange((on) => {
    if (!on) chatHistory?.stop()
    if (!args.isConnected()) return
    // Copies are on again: what stayed here goes up. Off: bodies that wait are reported lost.
    if (on) void chatHistory?.linkUp()
    void chatBodies?.linkUp()
  })
  if (args.heldSessionStore) {
    heldSessions = new HeldSessions({
      store: args.heldSessionStore,
      ...(args.observationCheckpoints ? { checkpoints: args.observationCheckpoints } : {}),
      bindingGeneration: async (sessionId) =>
        (await bindingStore.read(sessionId).catch(() => null))?.observationGeneration,
      durableLabels: async () => (await durable?.list()) ?? [],
      boundSessionIds: () => bindingStore.activeSessionIds(asMachineId(machineId)),
      alive: (sessionId) => sessionProcessAlive(sessionId),
      labelFor: (sessionId) => ctx.durableLabelFor(sessionId),
      access: ctx.access,
      recover: (msg) => recoverHeldSession(ctx, msg),
      picturesActive: (sessionId) => picturesActive(ctx, sessionId),
      send,
      finishParked: async (sessionId) => await hibernation?.finishParked(sessionId),
      // The last agent state goes before the end that follows it (POD-9448).
      ending: (sessionId) => args.agentState?.end(sessionId),
      // A session released by a stop, or parked or retired: its values go (POD-7679, POD-7678).
      gone: (sessionId) => sessionValues.drop(sessionId),
    })
    ctx.heldSessions = heldSessions
    // The values of sessions this daemon no longer holds are not reported again.
    sessionValues.retain(new Set(heldSessions.rows().map((row) => row.sessionId)))
    if (args.machineSettings) {
      const held = heldSessions
      hibernation = createHibernation({
        settings: args.machineSettings,
        machineId: () => machineId,
        held,
        activity,
        ...(args.agentState ? { agentState: args.agentState } : {}),
        checkpointOf: (sessionId) => args.observationCheckpoints?.read(sessionId)?.checkpoint,
        deliveriesInFlight: args.deliveriesInFlight ?? (() => new Set<string>()),
        heldDeliveries: (sessionId) => ctx.agentRuntime?.handleFor(sessionId)?.heldDeliveries?.(),
        sample: () => ({
          hostname: hostname(),
          memory: sampleHostMemory(),
          load: sampleHostLoad(),
          sessionsMemory: scopeMonitor.sessionsMemory(),
          reclaimableAttachments: clientTerminals?.reclaimable() ?? 0,
        }),
        endProcess: (sessionId) => endSessionProcess(ctx, sessionId),
        inputHeld: async (sessionId) =>
          (await terminalRuntime?.holdsUnsentSend(sessionId)) ?? false,
        resumable: (session) =>
          conversationOnDisk(ctx, { ...session, agentKind: session.agentKind as AgentKind }),
        ...(clientTerminals ? { clientTerminals } : {}),
      })
      ctx.hibernation = hibernation
      const { machineCommands, machineCommandKinds, discoveryReports, heldSessionStore } = args
      if (machineCommands && machineCommandKinds && discoveryReports) {
        const conversations = conversationHomes(ctx)
        const sessionWork = createSessionWorkMonitor(ctx.instanceUuid, harnessesDir)
        machineCommandKinds.register('sandbox.restore', sandboxRestoreKind({ conversations }))
        cloudSleep = createCloudSleep({
          machineId,
          settings: args.machineSettings,
          commands: machineCommandKinds,
          rows: () => heldSessionStore.list(),
          state: (id) => args.agentState?.readAgent(id),
          terminals: () =>
            [...ctx.sessions.entries()].flatMap(([id, session]) =>
              session.nativeRequested ? [id] : [],
            ),
          viewer: () => desktops.hasViewer() || ctx.agentRuntime?.hasPreviewViewer?.() === true,
          commandRunning: () => machineCommands.hasWork(),
          commandRevision: () => machineCommands.activityRevision,
          backgroundWork: () =>
            sessionWork(
              [...ctx.sessions.entries()].map(([sessionId, session]) => {
                const context = session.harnessContext
                return {
                  sessionId,
                  terminal: session.terminal?.pid,
                  engine: session.driver?.binding.process.pid,
                  harness: context && {
                    executable: context.installation.executable,
                    home: context.harnessHome?.dir ?? context.roots.state,
                  },
                }
              }),
            ),
          sessionBusy: async (id) => {
            const handle = ctx.agentRuntime?.handleFor(id)
            const deliveries = handle?.heldDeliveries?.()
            return Boolean(
              activity.current(id)?.busy ||
                (deliveries ? deliveries.length : args.deliveriesInFlight?.().has(id)) ||
                // A chat's open request ends with its program.
                (handle?.binding.driver === CLAUDE_SDK_DRIVER_ID &&
                  (await handle.interactions()).length > 0) ||
                (await terminalRuntime?.holdsUnsentSend(id)),
            )
          },
          report: (idle) => discoveryReports.kinds.idleSleepDue.report(idle),
          stop: () => held.stopForSleep((id, label) => endSessionProcess(ctx, id, label)),
          save: createSandboxSave({ stageDir: () => stageDirFor(homedir()), conversations }).save,
        })
        forgetSleepListener = args.agentState?.onChange((id, _runtime, replayed) => {
          if (replayed) return
          const state = args.agentState?.readAgent(id)
          if (state && stillAtWork(state)) cloudSleep?.reset()
        })
      }
    }
    // Making a parked session run again is one machine command this daemon runs (POD-7680).
    const startMaterial = new SessionStartMaterialClient({ send })
    ctx.sessionStartMaterial = startMaterial
    args.machineCommandKinds?.register(
      'cloud.projectSetup',
      projectHookCommand('setup', startMaterial, stateDir()),
    )
    args.machineCommandKinds?.register(
      'cloud.projectResume',
      projectHookCommand('resume', startMaterial, stateDir()),
    )
    // Listening for a ChatGPT sign-in's return (POD-8189): its relay waits for the server's
    // acknowledgement and sends again on every new link.
    const chatgptCallbacks = new ChatgptCallbackRelay({ send })
    ctx.chatgptCallbacks = chatgptCallbacks
    args.machineCommandKinds?.register(
      'chatgpt.listen',
      chatgptListenCommand({ relay: chatgptCallbacks }),
    )
    const held = heldSessions
    args.machineCommandKinds?.register(
      'session.run',
      sessionRunCommand({
        waitForSandboxSetup: (version, signal) =>
          waitForSandboxSetup(credentialPorts(ctx), version, signal),
        ensureWorkFolder: async (plan) => {
          const made = await ensureWorkFolder(plan)
          if (made.ok && made.created) await args.refreshCheckouts?.()
          return made
        },
        holding: (sessionId) => held.holding(sessionId),
        // The held facts as the bind stated them; the size and pictures are read now.
        restateBind: (sessionId, { geometry: _geometry, pictures: _pictures, ...facts }) =>
          sendBind(ctx, { sessionId, ...facts }),
        restateAgentState: (sessionId) => args.agentState?.restate(sessionId),
        onOutcome: (listener) => held.onOutcome(listener),
        onMissing: (id, check) => held.onMissing(id, check),
        placeConversation: (request) => placeConversationHere(ctx, request),
        conversationGone: (session) => conversationGone(ctx, session),
        startMaterial: (request, signal) => startMaterial.fetch(request, signal),
        start: (msg) => startSessionProcess(ctx, msg),
        // A restart (POD-7759): this daemon's own turn marker, and a park's way to end a process.
        inTurn: (sessionId) => {
          const phase = args.agentState?.current(sessionId)?.phase
          return phase === 'working' || phase === 'compacting'
        },
        alive: (sessionId, label) => sessionProcessAlive(sessionId, label),
        release: (sessionId) => held.release(sessionId),
        endProcess: (sessionId, durableLabel) => endSessionProcess(ctx, sessionId, durableLabel),
        sawTransition: async (sessionId, transitionId) =>
          (await bindingStore.read(sessionId))?.transitionHistory.some(
            (entry) => entry.transitionId === transitionId,
          ) ?? false,
      }),
    )
  }
  args.machineCommandKinds?.register(
    'upload.place',
    uploadPlaceCommand({ portableStateFence, stateRoot: stateDir }),
  )
  // A park the server stored is a machine command this daemon runs (POD-7756): stop holding the
  // session and end its process the way its own hibernation does.
  args.machineCommandKinds?.register(
    'session.park',
    sessionParkCommand({
      holds: (sessionId) => heldSessions?.holds(sessionId) ?? false,
      release: (sessionId) => heldSessions?.release(sessionId),
      alive: (sessionId) => sessionProcessAlive(sessionId),
      endProcess: (sessionId, durableLabel) => endSessionProcess(ctx, sessionId, durableLabel),
      // An access stop that lets the turn end (POD-7880) waits on this daemon's turn marker.
      state: (sessionId) => agentStateOwner?.readAgent(sessionId),
      onStateChange: (listener) => agentStateOwner?.onChange(listener) ?? (() => undefined),
    }),
  )
  // A deleted session's end is a machine command this daemon runs (POD-8066): stop holding the
  // session and end its process; a standalone delete also retires its binding.
  args.machineCommandKinds?.register(
    'session.remove',
    sessionRemoveCommand({
      holds: (sessionId) => heldSessions?.holds(sessionId) ?? false,
      release: (sessionId) => heldSessions?.release(sessionId),
      alive: (sessionId) => sessionProcessAlive(sessionId),
      endProcess: (sessionId, durableLabel) => endSessionProcess(ctx, sessionId, durableLabel),
      retire: (sessionId, durableLabel, retiredAt) =>
        retireDeletedSession(ctx, {
          sessionId,
          retiredAt,
          ...(durableLabel ? { durableLabel } : {}),
        }),
    }),
  )
  // A closed issue's worktree is freed by one machine command this daemon runs to its end
  // (POD-7674): its own checks, the sessions it holds, and git's removal.
  args.machineCommandKinds?.register(
    'worktree.free',
    worktreeFreeCommand({
      checkoutsChanged: args.refreshCheckouts,
      heldFolders: () => (heldSessions?.rows() ?? []).map((row) => row.cwd),
      runOpen: (sessionId) =>
        args.machineCommands?.hasOpen('session.run', `session:${sessionId}`) ?? false,
    }),
  )
  // Moving a session to another machine is five machine commands this daemon runs (POD-8072):
  // the export stops the session's process the way a park does, and every binding step goes
  // through this daemon's binding store.
  const handoff = handoffCommandKinds({
    machineId: ctx.machineId,
    ...(ctx.homeDir ? { homeDir: () => ctx.homeDir as string } : {}),
    stopSession: async (sessionId, durableLabel) => {
      const held = heldSessions?.holds(sessionId) ?? false
      const wasRunning = await sessionProcessAlive(sessionId).catch(() => false)
      heldSessions?.release(sessionId)
      const ended = await endSessionProcess(ctx, sessionId, durableLabel).catch(() => false)
      return ended || (!wasRunning && !held)
    },
    transition: (input) => ctx.sessionBinding.transition(input),
    readBinding: (sessionId) => ctx.sessionBinding.read(sessionId),
    adoptTransfer: (binding, input) => ctx.sessionBinding.adoptTransfer(binding, input),
    adoptObservations: (input) => ctx.sessionBinding.adoptObservations(input),
    targetClaimRefusal: (input) => ctx.bindingStore.targetClaimRefusal(input),
    exportConversation: (sessionId, expected) =>
      exportConversationViaDriver(ctx, sessionId, expected),
    archiveTranscript: contractHost.archiveTranscript,
    exportCwd: (sessionId, root) => exportCwd(ctx, sessionId, root),
    supportsHarness: (agentKind) => harnessSupportsHandoff(agentKind),
    ...(args.refreshCheckouts ? { refreshCheckouts: args.refreshCheckouts } : {}),
  })
  args.machineCommandKinds?.register('handoff.prepare', handoff.prepare)
  args.machineCommandKinds?.register('handoff.export', handoff.export)
  args.machineCommandKinds?.register('handoff.import', handoff.import)
  args.machineCommandKinds?.register('handoff.commit', handoff.commit)
  args.machineCommandKinds?.register('handoff.abort', handoff.abort)
  // An issue started while it has sessions gets its worktree by one machine command (POD-8068):
  // the work-folder function, nothing else.
  args.machineCommandKinds?.register(
    'worktree.ensure',
    worktreeEnsureCommand({ checkoutsChanged: args.refreshCheckouts }),
  )
  args.machineCommandKinds?.register(
    'issue.cleanup',
    worktreeRemoveCommand({
      checkoutsChanged: args.refreshCheckouts,
      heldFolders: () => (heldSessions?.rows() ?? []).map((row) => row.cwd),
      runOpen: (sessionId) =>
        args.machineCommands?.hasOpen('session.run', `session:${sessionId}`) ?? false,
      processInUse: async (sessionIds, worktreePath) => {
        if (
          snapshotProcesses().some(
            (process) => process.cwd && isMachinePathWithinRoot(worktreePath, process.cwd),
          )
        )
          return true
        for (const id of sessionIds) if (await sessionProcessAlive(id as SessionId)) return true
        return false
      },
    }),
  )
  if (opts.harnessUpdates !== false) harnessUpdater?.start()

  let pendingAuthReprobe: Promise<void> | undefined
  requestAuthRefresh = (_sessionId) => {
    if (pendingAuthReprobe) return
    pendingAuthReprobe = reportInventory(ctx, { reprobe: true }).finally(() => {
      pendingAuthReprobe = undefined
    })
  }
  const frameGuard = createFrameGuard(ctx)

  const metricsBackground = opts.metrics?.background ?? true
  const metricsIntervalMs = opts.metrics?.intervalMs ?? DEFAULT_HOST_METRICS_INTERVAL_MS
  let uploadsGcTimer: ReturnType<typeof setInterval> | undefined
  let kickedOff = false
  let disposed = false
  const hostDiskSample = createHostDiskSampler()
  const pushHostMetrics = (): void => {
    const sessionsMemory = scopeMonitor.sessionsMemory()
    // This daemon's last COMPLETE minute of event-loop accounting (loop-profile
    // design §7.1). Absent at level `off` (the handle is inert), and absent for
    // the first minute after boot — the record describes a closed minute, and
    // there is no honest partial one to send. This push is every 15 s, so the
    // same minute goes out up to four times; that is the intended shape, and the
    // server dedupes by `at`. See the field's comment on `HostMetricsWire`.
    const loop = loopAccounting?.latestMinute()
    const sample = {
      daemonReadiness: readiness.snapshot(),
      quarantinedBindings: bindingStore.quarantinedCount,
      hostname: hostname(),
      sampledAt: new Date().toISOString(),
      memory: sampleHostMemory(),
      load: sampleHostLoad(),
      disk: hostDiskSample(),
      // What this machine can give back WITHOUT parking a session (spec §5).
      // Always sent, including as 0 — which the server treats exactly as an
      // absent field, since both mean "nothing here to reclaim first". A
      // backend=none daemon holds no terminal host, so it always reports 0.
      reclaimableAttachments: clientTerminals?.reclaimable() ?? 0,
      // The idle sessions over the policy's target nothing could park, from this daemon's
      // own hibernation pass (POD-7681).
      ...(hibernation?.idleCapUnmet() !== undefined
        ? { idleCapUnmet: hibernation.idleCapUnmet() }
        : {}),
      // Whose pressure it is (POD-2413). Absent on a host with no cgroups, or
      // before any session has been scoped here — the server then reads only
      // the host-wide number, exactly as it did before this existed.
      ...(sessionsMemory ? { sessionsMemory } : {}),
      ...(loop ? { loop } : {}),
    }
    // ONE SAMPLE, TWO ENVELOPES. A topics.v1 link takes it as this machine's
    // machine.metrics value; an older server keeps the pre-topics frame.
    send(hostMetricsFrame(machineId, sample, args.topicsAccepted?.() === true))
  }

  // Host-metrics SAMPLING (ADR 7 Amendment 2 D22): on demand on a topics.v1
  // link, the pre-topics always-on timer otherwise. See host-metrics-sampling.ts.
  const metricsSampling = createHostMetricsSampling({
    machineId,
    intervalMs: metricsIntervalMs,
    background: metricsBackground,
    watches: topicWatches,
    push: pushHostMetrics,
  })

  const readiness = createRecoveryReadiness(() => pushHostMetrics())
  const machineModels = args.machineModelsReport
    ? new MachineModels({
        report: args.machineModelsReport,
        probe: (signal) => probeModelCatalog(ctx, signal),
      })
    : undefined
  if (machineModels) ctx.machineModels = machineModels
  inventoryValuesSet = (changed) => {
    readiness.inventoryValuesSet()
    machineModels?.inventoryProbed(changed)
  }
  // THE MACHINE WATCHES ITS OWN INVENTORY from its start, link or no link (POD-8005): a look that
  // finds nothing new costs the server nothing.
  const stopInventoryRefresh = startInventoryRefresh(ctx)
  const quotaReports = args.quotaReports
  const quotaReporting = quotaReports
    ? new MachineQuotaReporting({
        ...quotaReports,
        context: ctx,
        hasLogin: () => {
          const inventories = quotaReports.inventory.values()
          return [...inventories].some((inventory) =>
            inventory.agents.some(
              (agent) =>
                agent.login?.state === 'in' || agent.logins?.some((home) => home.state === 'in'),
            ),
          )
        },
        working: () =>
          [...ctx.sessions.entries()].some(
            ([id]) => args.agentState?.current(id)?.phase === 'working',
          ),
      })
    : undefined
  if (quotaReporting) {
    ctx.quotaReporting = quotaReporting
    quotaReporting.start()
  }
  let recoveryRetry: ReturnType<typeof setTimeout> | undefined
  const retryRecovery = (epoch: number): void => {
    if (epoch !== recoveryGeneration || disposed) return
    readiness.failed(epoch)
    if (recoveryRetry) clearTimeout(recoveryRetry)
    recoveryRetry = setTimeout(() => {
      recoveryRetry = undefined
      if (!disposed && epoch === recoveryGeneration) args.retryHandshake?.()
    }, 5_000)
    recoveryRetry.unref?.()
  }
  let recoveryGeneration = 0
  let bindingRecovery: Promise<void> | undefined
  let currentBindingFacts: BindingConfirmations | undefined
  /** Whether a process of session `id` still runs: its terminal, its
   *  driver's handle, its journalled server process, or its durable host. */
  const sessionProcessAlive = async (id: SessionId, label?: string): Promise<boolean> => {
    // A headless session's running turn answers through its driver
    // handle below, like every other contract session.
    if (sessions.get(id)?.terminal?.kind === 'headed') return true
    const handle = ctx.agentRuntime?.handleFor(id)
    if (handle && (await handle.health()).alive) return true
    const journal = ctx.agentRuntime?.journalledServerProcess(id)
    if (journal) {
      if (journal.identity.pid === undefined) return true
      try {
        process.kill(journal.identity.pid, 0)
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return true
      }
    }
    return (
      (await durable?.has(label ?? sessions.get(id)?.label ?? ctx.durableLabelFor(id))) ?? false
    )
  }
  bindingStore.setSourceProcessProbe(sessionProcessAlive)
  // Quarantined bindings are cleaned up on the daemon's own timer, link or no
  // link, watch or no watch (POD-7673). See binding-reaper.ts. A changed count
  // reaches the server through the readiness record, which sends on its own.
  const bindingReaper = createBindingReaper({
    quarantinedCount: () => bindingStore.quarantinedCount,
    clean: () => bindingStore.reapQuarantined(sessionProcessAlive, instance.codexReceiptDir),
    cleaned: () => readiness.quarantined(bindingStore.quarantinedCount),
    failed: (err) => log.warn('quarantined binding cleanup failed', { err }),
    ...(opts.bindingReapIntervalMs ? { intervalMs: opts.bindingReapIntervalMs } : {}),
  })
  const reapBindings = (): Promise<void> => bindingReaper.reap()
  agentExited = () => bindingReaper.arm()
  /** Once, after the first recovery: the rows the previous daemon left for
   *  sessions whose process did not survive are dropped (§6.2). */
  const dropStaleSessionInstalls = async (): Promise<void> => {
    const inherited = inheritedSessionInstalls
    if (!inherited || !sessionInstalls || disposed) return
    inheritedSessionInstalls = undefined
    await dropInstallsOfLostSessions(sessionInstalls, inherited, sessionProcessAlive)
  }

  const connected = (
    _owners?: Readonly<Record<string, string>>,
    facts?: BindingConfirmations,
  ): { convergedVersion?: string } => {
    currentBindingFacts = facts
    bindingStore.confirmInventory(machineId, facts)
    bindingReaper.arm()
    if (recoveryRetry) clearTimeout(recoveryRetry)
    recoveryRetry = undefined
    const recoveryEpoch = readiness.begin(bindingStore.quarantinedCount)
    recoveryGeneration = recoveryEpoch
    if (facts !== undefined) {
      bindingRecovery = (bindingRecovery ?? Promise.resolve())
        .then(() =>
          bindingStore.recoverLegacyState({
            dir: bindingStore.dir,
            legacyStateDir: identityStateDir,
            codexReceiptDir: instance.codexReceiptDir,
            legacyDelegationForSession: (id) =>
              !bindingStore.isQuarantined(id) ? currentBindingFacts?.[id]?.delegation : undefined,
          }),
        )
        .then(async () => {
          await reapBindings()
          // Only here, seconds after the server's read: the authorization is this
          // connect's (POD-7534). The binding reaper's timed passes never retire history.
          // A failed retirement keeps the record; it never fails recovery.
          if (!disposed)
            await bindingStore
              .retireHandoffHistory(sessionProcessAlive, instance.codexReceiptDir)
              .catch((err) => log.warn('handoff history retirement failed', { err }))
          await dropStaleSessionInstalls()
          pushHostMetrics()
          await replayPendingBindingReceipts()
          readiness.recovered(recoveryEpoch, bindingStore.quarantinedCount)
        })
        .catch((err) => {
          retryRecovery(recoveryEpoch)
          log.error('binding recovery failed', { err })
        })
    }
    if (facts === undefined) retryRecovery(recoveryEpoch)
    // A NEW LINK STARTS WITH NO DEMAND (D21/D22): the server re-sends topicWatch
    // for every key still held, so nothing keeps sampling for a viewer that left
    // while the link was down.
    metricsSampling.linkUp(args.topicsAccepted?.() === true)
    // A run's start that waits for its material asks again on the new link (POD-7680).
    ctx.sessionStartMaterial?.linkUp()
    // A relayed sign-in return the server has not acknowledged goes again (POD-8189).
    ctx.chatgptCallbacks?.linkUp()
    // The history backfill's open calls go again, and a pass starts if none runs (POD-9060).
    ctx.chatHistoryCalls?.linkUp()
    // Where the server is behind the machine in a chat, it is asked and told (POD-9567).
    itemFlow?.linkUp()
    // A git that waits for its login asks again, and the commit identity is read anew (POD-9341).
    sandboxGitCalls.linkUp()
    sandboxGit?.linkUp()
    void chatHistory?.linkUp()
    // Tool output bodies waiting since before this link go now (POD-9059).
    void chatBodies?.linkUp()
    startConnectedServices()
    pushHostMetrics()
    const convergedVersion = reconcilePendingUpdate({
      runtimeDir: instance.runtimeDir,
      appVersion: build.appVersion,
      env: process.env,
      parentHasServer,
      send,
      log: (message, fields) => updateLog.info(message, fields),
    })
    return convergedVersion ? { convergedVersion } : {}
  }

  /**
   * A LINK'S WATCHES DIE WITH IT (ADR 7 Amendment 2 D21/D22). Every topic
   * producer stops the moment the link goes, exactly as a daemon restart would
   * stop it: nobody can hear a sample while there is no server, and on reattach
   * the server re-sends `on` only for keys that still have subscribers. A viewer
   * that leaves during the outage therefore costs nothing, during it or after.
   *
   * The pre-topics always-on metrics timer is deliberately NOT stopped here: it
   * is not a watch, and it has always run through an outage (its frames drop
   * while no link is up). POD-6680 removes it with the older servers.
   */
  const linkLost = (): void => {
    topicWatches.reset()
    chatBodies?.linkDown()
    // The server ended every query of this link already (POD-8022).
    ctx.machineQueries.linkDown()
    desktops.disconnectStreams()
  }

  const startConnectedServices = (): void => {
    if (!kickedOff) {
      kickedOff = true
      scopeMonitor.start()
      uploadsGcTimer = setInterval(
        () => void sweepUploads(portableStateFence),
        UPLOADS_GC_INTERVAL_MS,
      )
      uploadsGcTimer.unref?.()
      void sweepHandoffStage({ ...(homeDir ? { homeDir } : {}) }).catch(() => undefined)
      // Leftover `.abduco-<pid>` bind probes (a create an older Podium killed)
      // inflate every abduco socket readdir the adoption path does. Sweep
      // before the reattach storm.
      sweepStaleDurableBindTemps()
    }
    void reportInventory(ctx)
    void replayPendingBindingReceipts().catch((error) =>
      log.warn('Codex identity receipt replay failed', { err: error }),
    )
    browserOpen.replay()
    // A raise survives a reconnect (the TTL is the daemon's, not the link's),
    // so whatever the sink held while the socket was down goes out now.
    logForwarding.flush()
  }

  const close = async (closeOpts?: { reapSessions?: boolean }): Promise<void> => {
    await bindingRecovery?.catch(() => {})
    if (disposed) return
    disposed = true
    bindingReaper.close()
    if (recoveryRetry) clearTimeout(recoveryRetry)
    observers.stopAllTails()
    await desktops.stopAll().catch(() => {})
    unregisterLogLevelSetting?.()
    logForwarding.dispose()
    await ingest.close()
    await agentRelay.close()
    discoveryLoop?.stop()
    scopeMonitor.dispose()
    metricsSampling.close()
    hibernation?.close()
    cloudSleep?.close()
    forgetSleepListener?.()
    transcriptCopies.close()
    olderPages.close()
    chatHistory?.close()
    unregisterSandboxGit?.()
    sandboxGitCalls.close()
    useSandboxGit(undefined)
    await sandboxGit?.close().catch(() => {})
    chatBodies?.close()
    activity.close()
    if (uploadsGcTimer) clearInterval(uploadsGcTimer)
    // Stop the probe and sample timers and release the minute file's fd. The
    // records are already on disk (the sink writes synchronously), so this
    // closes a descriptor rather than draining anything.
    loopAccounting?.stop()
    loopProfileCapture?.stop()
    if (onDumpSignal) {
      process.removeListener('SIGUSR2', onDumpSignal)
      onDumpSignal = undefined
    }
    // Unpatch the schedulers — a daemon that has closed must not leave a wrapper
    // on global setTimeout for the next one in this process to inherit.
    stopLoopAttribution?.()
    stopLoopAttribution = undefined
    // And unregister OUR accounting handle, so a stopped one cannot keep taking
    // costs into a ring nothing will flush. A co-hosted server's is not ours.
    dropLoopAccounting?.()
    dropLoopAccounting = undefined
    loopMinuteSink?.close()
    stopInventoryRefresh()
    machineModels?.close()
    quotaReporting?.close()
    harnessUpdater?.stop()
    workerClient.stop()
    outputScheduler.stop()
    const durableReaps: Promise<unknown>[] = []
    const reapSessions = closeOpts?.reapSessions ?? false
    // SERVER-FAMILY REAPS START BEFORE THE ENTRIES GO (POD-4610). Their handles
    // live on the session entries, and the loop below empties every slot: a
    // reap that began after it would find no binding and no handle to reap by.
    // Each reap reads its binding and handle synchronously as it starts, so the
    // teardown below cannot strand one; the settle is awaited where it was.
    const serverReaps = reapSessions
      ? reapServerSessionsOnClose(ctx, closeAgentRuntime, args.testServerReapIo)
      : undefined
    for (const [sessionId, owned] of ctx.sessions.entries()) {
      const label = owned.label ?? ctx.durableLabelFor(sessionId)
      owned.clear()
      if (reapSessions && durable) {
        durableReaps.push(durable.kill(label))
      }
    }
    ctx.sessions.clear()
    // The secrets go with the process; the markers stay, so the next daemon
    // waits for the server's refresh instead of starting bare.
    ctx.access.clearMemory()
    try {
      await reapServerSessionsBeforeDispose(serverReaps, () => {
        closeAgentRuntime?.dispose()
        if (closeAgentRuntime !== agentRuntime) agentRuntime?.dispose()
      })
    } catch (err) {
      // A failed binding snapshot or child reap must not abort the rest of
      // host teardown. The helper finally disposed runtimes; continue through
      // observer/composer disposal and awaited PTY reaps.
      log.warn('could not reap server sessions before host disposal', { err })
    }
    observers.disposeObservers()
    await Promise.all(durableReaps)
  }

  return {
    machineId,
    identity,
    backend,
    frameGuard,
    hookPort: ingest.port,
    ...(ingest.socketPath ? { hookSocketPath: ingest.socketPath } : {}),
    agentRelayPort: agentRelay.port,
    portableState: portableStateFence,
    connected,
    itemsHeld: readiness.itemsHeld,
    linkLost,
    resendInProgress: () => ctx.agentRuntime?.resendInProgress?.(),
    recoverHeldSessions: async () => {
      await heldSessions?.recoverAll()
    },
    bindingSessionIds: async () => {
      const ids = await bindingStore.inventory(instance.codexReceiptDir)
      bindingReaper.arm()
      return ids
    },
    receive: (raw) =>
      withHarnessVersionReporting(args.machineHarnessVersionReport, () => frameGuard.receive(raw)),
    receiveBinaryInput: (metadata, payload) => frameGuard.receiveBinaryInput(metadata, payload),
    close,
  }
}
