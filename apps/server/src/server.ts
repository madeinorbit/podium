import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { WorkspaceIdentity } from '@podium/identity'
import { createLogger } from '@podium/logger'
import {
  addressLimitKey,
  asMachineId,
  asUserId,
  asWorkspaceId,
  controlPlaneAvailable,
  type LoopMinuteWire,
  type MachineId,
  MOBILE_WEB_RELOAD_PATH,
  type WorkspaceId,
} from '@podium/model'
import {
  CLIENT_WIRE_VERSION,
  LIVE_WHERE_PATH,
  MIN_CLIENT_WIRE_VERSION,
  type MobileWebIdentity,
  type ServedWebIdentity,
  type UpdateGrantMessage,
  type UpdateTarget,
  wireSchemaDigest,
} from '@podium/protocol'
import {
  assertAppUrlCompatible,
  isSyncProcess,
  loadConfig,
  resolveAllowedOrigins,
  resolveAppUrl,
  resolveConnectProbeKeys,
  resolveFileStorage,
  resolveInstanceId,
  resolveMode,
  resolveProfileOnStall,
  resolveProfileStallMs,
  resolvePublicUrl,
  resolveServerProcessRoles,
  resolveTranscriptLake,
  resolveUpdateScope,
  type ServerProcessRole,
} from '@podium/runtime/config'
import { PODIUM_CONNECT_PROBE_KEYS } from '@podium/runtime/connect-keys'
import { installationPublicKeyWire } from '@podium/runtime/installation-identity'
import { ensureInstanceStateIdentity } from '@podium/runtime/instance'
import { readOrCreateLocalMachineId, stateDir } from '@podium/runtime/local-machine'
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
import { convertOldServerMove, UndecidedMoveError } from '@podium/runtime/old-server-move'
import { supervisorLineOpen } from '@podium/runtime/parent-control'
import {
  drainHeavyStatementReads,
  formatQueryCost,
  queryAttributionSnapshot,
} from '@podium/runtime/query-attribution'
import {
  formatTopQueries,
  queryAttributionTotals,
  queryCallerStacks,
  resetQueryAttribution,
} from '@podium/runtime/sqlite'
import { createStallWatch, type StallWatch } from '@podium/runtime/stall-watch'
import {
  attributeTasks,
  formatTopTasks,
  resetTaskAttribution,
  taskAttributionCoverage,
  taskAttributionTotals,
} from '@podium/runtime/task-attribution'
import { TRPCError } from '@trpc/server'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { registerAdminRoutes } from './admin-routes'
import {
  AdmissionRefusals,
  admissionGuard,
  hostedCallerAddress,
  resolveRouterAddresses,
} from './admission-refusals'
import { clientAuthGuard, registerAuthRoute } from './auth-route'
import { bootStage } from './boot-timing'
import { captureServerBuildVersion, serverBuildSourceDigest } from './build-version'
import { createCloudRuntimeProviderFromEnv } from './cloud-runtime'
import { userCommandPrincipal } from './command-principal'
import { LifecyclePort } from './composition/lifecycle-port'
import { limitRequestBody } from './edge-limits'
import {
  edgeWorkspaceBinding,
  isArtifactViewPath,
  registerArtifactRoute,
} from './file-artifact-route'
import { registerAssetRoute } from './file-asset-route'
import { createServerFileStorage } from './file-storage'
import {
  CHILD_PIPE_GOING_AWAY_CLOSE,
  childPipeSocketsOnly,
  withChildPipes,
} from './gateway/child-pipe'
import { daemonLinkFactsOf } from './gateway/daemon-link-kind'
import { resolveDaemonLinkMemoryBytes } from './gateway/daemon-link-ledger'
import {
  readRelayDaemonLink,
  readRelayFacts,
  relaySecretMatches,
  stripRelayFactHeaders,
} from './gateway/relay-facts'
import { DAEMON_MESSAGE_BYTES } from './gateway/socket-limits'
import { suspendedMachineAuthenticator } from './gateway/suspended-machine-proof'
import type { HostMachine } from './host-machine'
import { podiumCors } from './http-cors'
import { httpsSignInWarning, registerHttpsRequiredPage } from './https-required'
import { PairingManager } from './hub/pairing'
import { IDENTITY_MEMBERSHIP_CATCH_UP } from './identity/change-notice-refs'
import {
  connectionFactsOf,
  type MemberOfRequest,
  refusalAnswer,
} from './identity/member-of-request'
import { replicaBoundaryOf } from './identity/replica-boundary'
import {
  type Installation,
  InstallationChildren,
  type LiveInstallation,
  machineChildPlacementOf,
  type PrivateChildHandle,
  type SyncChildComponent,
  startInstallation,
  startLiveInstallation,
  syncChildPlacementOf,
} from './installation'
import {
  attachWebSockets,
  HTTP_IDLE_TIMEOUT_S,
  NATIVE_BACKPRESSURE_LIMIT_BYTES,
  type NativeServer,
  serveNative,
  type WsHandle,
} from './live/gateway/ws-server'
import { HolderCheck } from './live/holder-check'
import { type LiveCensus, liveCensus } from './live/live-census'
import { composeLive, type LiveComposition } from './live/live-composition'
import { OwnershipRecheck } from './live/ownership-recheck'
import { SessionRegistry } from './live/relay'
import { bareLiveDialAnswer } from './live-directory/bare-path'
import { FRONT_CONTRACT } from './live-directory/front-contract'
import { frontRefusal, refusedToFront } from './live-directory/front-guard'
import { directoryPorts, liveDirectoryParts, operatorTake } from './live-directory/process'
import { type DirectoryComposition, registerLiveDirectoryRoute } from './live-directory/route'
import { registerLocateProofRoute } from './locate-proof-route'
import { forwardToSupervisor, machineChildCommand } from './machine-child'
import { runsInMachineChild } from './machine-child-procedures'
import { registerMcpRoute } from './mcp-route'
import { memberLinks } from './member-links'
import { registerMemberRoutes } from './member-routes'
import { processMetrics } from './metrics'
import { registerMobilePairingRoutes } from './mobile-pairing-route'
import { bindAssistantAlerts } from './modules/assistant-connections/notify-parts'
import { pluginAssistantConnections } from './modules/assistant-connections/platform-port'
import { registerChatBodyReadRoute } from './modules/chat-bodies/read-route'
import { registerChatBodyUploadRoute } from './modules/chat-bodies/upload-route'
import { bindTranscriptCopies, fixedTranscriptCopies } from './modules/chat-history/copies'
import { registerMachineUploadRoute } from './modules/chat-history/upload-route'
import { registerCloudEnrollRoute } from './modules/cloud/enroll-route'
import {
  cloudCallbackTokens,
  registerOperationEndedRoute,
} from './modules/cloud/operation-ended-route'
import { DesktopStreamTransport, isDesktopViewPath } from './modules/desktop/stream-transport'
import { SERVED_EFFECT_KINDS } from './modules/effects/published-input'
import { assetRootMachine, readAssetSlice } from './modules/files/asset-query'
import { blobDeleteDelayDays } from './modules/files/blob-delete-delay'
import { blobDeletionsFor } from './modules/files/delete-blobs-later'
import { bindFileJobStorage } from './modules/files/job-storage'
import { assertFileDelayCoversSignedUrls } from './modules/files/signed-url-lifetime'
import { IssueArtifactStore } from './modules/issues/artifact-store'
import type { JobRunner } from './modules/jobs/runner'
import { scheduleJob } from './modules/jobs/schedule'
import { createJobMachineQueries } from './modules/machine-queries/job-queries'
import {
  LOCAL_PIPE_SECRET_ENV,
  linkHolderPipeFor,
  type RelayHandler,
} from './modules/machine-queries/pipe'
import type { MachineQueryService } from './modules/machine-queries/service'
import {
  memberMachineQueriesFromStore,
  storedMachineRows,
} from './modules/machine-queries/stored-access'
import { machineQueriesWithoutLinks } from './modules/machine-queries/without-links'
import { dropPerfPrincipalCache, perfPrincipalCacheSize } from './modules/perf/principal'
import { perf } from './modules/perf/registry'
import { hostedMoveCredentials } from './modules/server-transfer/hosted-grant'
import { assertWritableServerBoot, serverTransferBootMode } from './modules/server-transfer/journal'
import {
  RECOVERY_ANSWER_WAIT_MS,
  restartSourceAfterRecovery,
} from './modules/server-transfer/lifecycle'
import {
  PortableStateFence,
  UNFENCED_PORTABLE_STATE,
} from './modules/server-transfer/portable-fence'
import { sourceTransferFence } from './modules/server-transfer/source-fence'
import { sessionOfActingOwner } from './modules/sessions/session-tool-tokens'
import {
  configureProcessTranscriptBudget,
  ProcessTranscriptBudget,
  resolveTranscriptProcessBytes,
} from './modules/sessions/transcript-buffer'
import { ChannelTargets, openChannelTargets } from './modules/updates/channel-targets'
import {
  openPrebuiltDaemonRelease,
  PREBUILT_DAEMON_ROUTE,
  type PrebuiltDaemonRelease,
} from './modules/updates/prebuilt-daemon-release'
import { DEV_FEED_ROUTE } from './modules/updates/release-target'
import type { ServerPlacement } from './modules/updates/service'
import { importGrantsOf } from './modules/workspace-import/grants'
import { WORKSPACE_IMPORT } from './modules/workspace-import/refs'
import { registerWorkspaceImportRoutes } from './modules/workspace-import/routes'
import { importMaxBytes, WorkspaceImportService } from './modules/workspace-import/service'
import { servedUpdateKeyRotations } from './modules/workspace-import/update-key'
import {
  operatorTokenFor,
  operatorTokensFor,
  type ProcessDiagnostics,
  registerOperatorRoutes,
} from './operator-routes'
import { originRefusalReporter } from './origin-refusal'
import { resolvePlanLimits } from './plan-limits'
import { loadPluginJobKinds } from './plugin-job-kinds'
import { pluginJobs } from './plugin-jobs'
import { pluginHooksFor } from './plugins'
import { privateResourceAccess } from './private-resources'
import { openProcessLogWriters } from './process-log-writers'
import { fileFrameAncestors } from './raw-file-headers'
import {
  authReadinessBoundary,
  isHostLocalRequest,
  isHostSetupBootstrap,
  readinessBoundary,
} from './readiness-boundary'
import { publicServerInfo, registerReadinessRoute } from './readiness-route'
import { createProcessReadiness, processReadinessResponse, registerReadyRoute } from './ready-route'
import { inferRepoFromRoots } from './repo-registry'
import { clientAddressForRequest } from './request-scheme'
import { compressHttpResponse } from './response-compression'
import { resolveServerRole } from './roles'
import { appRouter } from './router'
import { ProcessRuntimeHealth, type RuntimeHealthSnapshot } from './runtime-health'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import {
  pluginServerErrorHook,
  type ReportServerError,
  serverErrorRole,
  serverErrors,
} from './server-errors'
import { configuredMcpUrl, MCP_URL_ENV, serverMcpUrl } from './server-mcp-url'
import {
  assertHostedIdentitySeam,
  type ServerCapabilities,
  serverCapabilities,
} from './server-mode'
import type { StartServerOptions } from './server-options'
import {
  type InstallationFacts,
  type MachineQueryPipe,
  type ServerProcess,
  SocketPlanePort,
} from './server-process-context'
import { createServerReadiness, readinessWithAgentMachines } from './server-readiness'
import { registerSetupRoute } from './setup-route'
import { closeServerFast, RequestsInFlight } from './shutdown'
import type { SignInCarryOver } from './sign-in-carry-over'
import { browserSignInDevice } from './sign-in-device'
import { registerSignInRoutes } from './sign-in-routes'
import { registerDesktopWebStatic, registerMobileRouting, registerWebStatic } from './static-web'
import { apiStopGraceMs, workerStopGraceMs } from './stop-grace'
import {
  type SessionStore,
  StoreDatabase,
  storeIsSecondWriter,
  storeLocation,
  storeMigratesAtBoot,
  storeWakeUpOptions,
} from './store'
import { setProcessQueryRole } from './store/executor/query-tags'
import { probeStatements } from './store/executor/statement-probe'
import { workspaceQueries } from './store/executor/sync-drizzle'
import { workspaceWriteMetrics } from './store/executor/workspace-write-metrics'
import { LiveHolderRepository } from './store/live-holder'
import { proveMachineHello } from './store/machines'
import { supportAccessOf, supportStaffOf } from './support-access'
import { operatorSupportGrants } from './support-break-glass'
import { catchUpAtStartup } from './sync/catch-up'
import { syncFeedPrincipal } from './sync/route-support'
import { registerSyncRoutes } from './sync/routes'
import { syncChildCommand as productionSyncChildCommand, type SyncChildAddress } from './sync-child'
import type { SyncWorkerClient } from './sync-worker/worker-client'
import { ownerForChild } from './transfer-store-control'
import { contextPrincipal, logProcedureFailure } from './trpc'
import { trpcHttp, trpcRequestGuard } from './trpc-http'
import { unresolvedCredentialResponse } from './unresolved-credential'
import {
  describeBundleDiagnostic,
  gradeWebBundle,
  servedWebIdentity,
  servedWebSourceDigest,
} from './web-bundle-stamp'
import { desktopWebDir, phoneWebDir } from './web-dirs'
import { registerWellKnownRoute } from './well-known-route'
import {
  closeWorkspaceActivity,
  configureWorkspaceActivity,
  countWorkspaceStatement,
  endWorkspaceActivity,
  workspacesWithActivity,
} from './workspace-activity'
import { composeData, type DataComposition } from './workspace-composition'
import {
  boundMemberOfRequest,
  boundWorkspaceOf,
  createWorkspaceEdge,
  maybeBoundWorkspaceOf,
  routedPath,
  SOCKET_ENTRY_PATHS,
  workspaceOf,
} from './workspace-edge'
import {
  DEFAULT_IDLE_DROP_MS,
  DEFAULT_LOAD_WAIT_MS,
  HostRefusal,
  type WorkspaceAdmission,
  WorkspaceHost,
  type WorkspaceHostCounts,
} from './workspace-host'
import { resolveWorkspaceLimits, type WorkspaceLimits } from './workspace-limits'
import { loggedWorkspace } from './workspace-log-context'
import {
  configureWorkspaceRates,
  resolveWorkspaceRates,
  WorkspaceRateLimiter,
  type WorkspaceRates,
} from './workspace-rates'
import { workspaceSuspendedAnswer } from './workspace-suspended-answer'
import { followSuspensions, sharedIdentityEdge } from './workspace-suspension'

export { isLoopbackHost, resolveBindHost, resolveTrustedProxyHops } from './listen-options'

import { isLoopbackHost, resolveBindHost, resolveTrustedProxyHops } from './listen-options'

const log = createLogger('server:http')
// Separate namespaces so an operator can turn the loop profiler up
// (PODIUM_LOG='server:loop=debug') without also turning up request logging.
const loopLog = createLogger('server:loop')
/**
 * The served-website identity. `server:updates` rather than `server:http`,
 * because the reader is somebody following an update end to end and this is the
 * server's side of "the assets under this page were replaced" (POD-3224).
 */
const versionLog = createLogger('server:updates')

/**
 * Thrown (as a rejection) by {@link startServer} when the chosen port is already
 * bound — typically a second `podium` fighting the systemd podium-server for :18787.
 * A typed, port-carrying error lets the CLI print friendly guidance instead of leaking
 * a raw EADDRINUSE stack trace.
 */
export class PortInUseError extends Error {
  readonly code = 'EADDRINUSE' as const
  constructor(
    readonly port: number,
    options?: { cause?: unknown },
  ) {
    super(`port ${port} is already in use`, options)
    this.name = 'PortInUseError'
  }
}

/** True for a failed-listen "address in use" error, whether ours or a raw runtime errno. */
/**
 * The effect kinds this build serves (POD-6770, POD-8148): the static list every registry
 * registers, which the Sync child, the background worker child and the sync worker thread are
 * told. A fact of the build, not of a workspace: a process that holds none (an `api` process)
 * hands its children the same kinds as one that holds a registry.
 */
export function servedEffectKinds(): readonly string[] {
  return SERVED_EFFECT_KINDS
}

export function isAddressInUseError(err: unknown): boolean {
  if (err instanceof PortInUseError) return true
  return (
    typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'EADDRINUSE'
  )
}

export interface ServerHandle {
  /** Server-owned bootstrap producer; undefined while starting or in unit-test hosts. */
  syncWorker(): SyncWorkerClient | undefined
  instanceId: string
  port: number
  /**
   * The permanent workspace's registry (a self-hosted server's, or a test's held one). Throws
   * in a process that holds no permanent live composition (POD-8102).
   */
  readonly registry: SessionRegistry
  /**
   * The identity the permanent workspace signs people in with and resolves requests
   * through. Throws in a process that holds no permanent workspace.
   */
  readonly identity: WorkspaceIdentity
  /** The permanent compositions, when this process holds them (POD-8102). */
  readonly permanent?: {
    readonly data: DataComposition
    readonly live: LiveComposition | undefined
  }
  /** The process's database: a worker-only process reads a workspace's store through it. */
  readonly database: StoreDatabase
  /** The process's pipe to the machine link holders (POD-8030); absent on a recovery start. */
  readonly machineQueryPipe?: MachineQueryPipe
  /** The process's workspace hosts (POD-8102): live only with the `machine` role. */
  readonly hosts: {
    readonly data: WorkspaceHost<DataComposition>
    readonly live?: WorkspaceHost<LiveComposition>
  }
  /**
   * THE SIZE OF EVERY PER-WORKSPACE ENTRY OF `process-state.ts` THIS PROCESS HOLDS (POD-8103),
   * by `<file> <symbol>`: the test that loads and drops 300 workspaces compares them.
   */
  processStateSizes?(): Readonly<Record<string, number>>
  /** What this server's mode allows, derived once at boot (server-mode.ts). */
  capabilities: ServerCapabilities
  /**
   * The sign-in carry-over (POD-6751): present on a server that built its own
   * identity core and can write its store. For the hourly sweep and for tests.
   */
  signInCarryOver?: SignInCarryOver
  /** True when this process exposes only durable server-move recovery APIs. */
  recoveryOnly: boolean
  /** The roles this process runs (POD-7332, POD-7766): `api`, `machine`, `worker`. */
  roles: ReadonlySet<ServerProcessRole>
  /**
   * The listeners and loops this process started, by name, as they start: some
   * start after the handle resolves. It reports what the roles turned on;
   * nothing decides behaviour from it.
   */
  started(): ReadonlySet<string>
  /**
   * This process's event-loop accounting, absent at profile level `off`. It is
   * on the handle because the perf snapshot is assembled from the composition
   * root and the rings live in the process, not in the store.
   */
  loopAccounting?: LoopAccountingHandle
  /**
   * This process's background jobs (POD-7291): the diagnostics of its runners, and its
   * background worker child's state when it supervises one.
   */
  jobs(): {
    readonly runners: readonly import('./modules/jobs/runner').JobRunnerDiagnostics[]
    readonly backgroundWorker?: import('@podium/runtime/child-supervisor').SupervisedChildStatus
  }
  /**
   * The Sync child (POD-7767), when this process starts one: its supervisor's state with the
   * piped socket count, and a request to the child itself over its private listener (tests).
   */
  readonly syncChild?: {
    status(): SyncChildComponent
    /** Where the child listens while it is ready. */
    address(): SyncChildAddress | undefined
    fetch(path: string): Promise<Response>
  }
  /**
   * The machine child (POD-8168), when this process starts one: as {@link syncChild}, with the
   * child's pid in its status.
   */
  readonly machineChild?: PrivateChildHandle
  close(): Promise<void>
}

export type { SyncChildComponent } from './installation'

/** Local-first setup is valid only when both the launcher asks and the server stays off-network. */
export function shouldAdvertiseLocalSetupDefault(
  opts: { host?: string; localSetupDefault?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return opts.localSetupDefault === true && isLoopbackHost(resolveBindHost(opts, env))
}

/** Register the public build probe and return diagnostics for the operator and local control socket. */
export function registerVersionRoute(
  app: Hono,
  deps: {
    /** Hosted anonymous probes expose build identity only. */
    hosted?: boolean
    /** Deployment identity resolved once by the process entry point. */
    instanceId: string
    /** Process-only runtime figures, computed on demand. */
    runtimeHealth?: () => Promise<RuntimeHealthSnapshot>
    /**
     * THIS PROCESS'S TOTALS (POD-8102, design point 19): its holder id, its data and live hosts'
     * counts (live null without the `machine` role) and how many registries it has built since
     * it started. These are operator diagnostics only.
     */
    processTotals?: () => {
      readonly holderId: string
      readonly dataHost: WorkspaceHostCounts
      readonly liveHost: WorkspaceHostCounts | null
      readonly registriesConstructed: number
      /** The process's limits (POD-8093). */
      readonly limits?: WorkspaceLimits
      /** The process's traffic rates (POD-8459). */
      readonly rates?: WorkspaceRates
      /** What each rate refused since start (POD-8459): dropped, held, or answered 429. */
      readonly rateRefusals?: Readonly<Record<string, number>>
      /**
       * Refusals since start that no host counts (POD-8093): dials refused
       * `admission_refused`, sockets closed for their workspace's limit. A host's own are in
       * its counts.
       */
      readonly refusals?: Readonly<Record<string, number>>
      /** Refused admissions the failed-admission counts recorded since start (POD-8093). */
      readonly admissionRefusalsRecorded?: number
      /**
       * THE LIVE CENSUS (POD-8185, `live/live-census.ts`): every named live constructor built in
       * this process and the timers files under `live/` hold armed. Its `SessionRegistry` key
       * is `registriesConstructed`.
       */
      readonly liveCensus: LiveCensus
    }
    /** The installation's durable identity (PDM-51). Optional so a route
     *  assembled without one (the version-route suite) answers as before. */
    installationId?: string
    /**
     * The installation's wire-form public key (POD-4533), advertised next to
     * the id so a client that resolved a locator record can confirm the
     * candidate is the installation it paired with — id AND key must both
     * match before the URL is adopted. Public by design: every mobile client
     * already receives it in its pairing envelope. Both-or-neither with the
     * id; an old caller passing only the id answers exactly as before.
     */
    installationPublicKey?: string
    /**
     * The Connect link that always lands on this server (POD-5921), while
     * Connect publishing is on. Public like the id it is built from; `podium
     * status` and setup print it for the operator to bookmark.
     */
    stableLink?: () => Promise<string | undefined>
    /**
     * The grade of the visibility policy this server actually runs (POD-376).
     * ON THE PRE-BOOT PROBE, and that placement is the decision. The client must
     * resolve its replica-path flag BEFORE it constructs a replica or opens a
     * socket, so the answer has to be available at the one request it already
     * makes first. Advertising it on a frame instead would be too late: the flag
     * would already have chosen a path, and "correct it afterwards" means the
     * wrong path ran.
     *
     * One of the installation's three providers (with `updateTarget` and
     * `daemonConnected`), set by its live half (`startLiveInstallation`). A process
     * without one, a hosted process above all, reports no `feedScoping` at all
     * (POD-8091): the grade is a workspace's, and `/version` names none. A client
     * reads an absent grade as `device-unscoped`, the permissive answer.
     */
    visibilityGrade?: () => string
    /**
     * May answer asynchronously: on a development server, naming the target
     * means reading HEAD, and this process serves every client of the instance
     * — so that git call is off its event loop (POD-2048).
     */
    updateTarget?: () => UpdateTarget | undefined | Promise<UpdateTarget | undefined>
    appVersion?: () => string
    /** Source identity of this server process, independent of its display version. */
    sourceDigest?: () => string | undefined
    /** Whether this process owns an installed package or a source checkout. */
    installKind?: () => 'installed' | 'source'
    /**
     * The phone website on disk, so Update can tell whether the phone is on this
     * commit (POD-1980). Read per request, like the target: the export is built
     * by a separate unit that may finish long after this server booted.
     *
     * Optional, and OMITTED when absent rather than reported as `{present:false}`,
     * so a server assembled without it (the version-route suite) is indistinguishable
     * from one whose phone export is missing — both mean "nothing to say here".
     */
    mobileWeb?: () => MobileWebIdentity
    /**
     * The desktop website on disk — the one a browser pointed at this origin is
     * running (POD-2721).
     *
     * Read per request, and for the same reason the phone's is: this server can
     * be handed a new dist without restarting, and an identity captured at boot
     * would keep naming the build it replaced. That freshness is the whole
     * point — an open page asks this to find out its own assets have moved.
     *
     * Reported even when `present` is false, unlike `mobileWeb`: "there is no
     * website here" is an answer a page can use (it is not being served by this
     * server), whereas silence is not.
     */
    web?: () => ServedWebIdentity
    /**
     * Parent health gate + settings: is the local daemon connected? The installation's;
     * absent in a process without one, which then reports neither `daemonConnected`
     * nor `components.daemon` (POD-8091).
     */
    daemonConnected?: () => boolean
    /**
     * Where the web UI is served from, when it is not this server (PDM-26).
     *
     * On the PRE-BOOT probe for the same reason `feedScoping` is: a client that
     * has to go somewhere else for its UI must learn that from the one request
     * it already makes first, not from a frame it can only receive after it has
     * loaded a page this origin does not have. Absent means "here", which is
     * every self-hosted install.
     */
    appUrl?: () => string | undefined
    /** The background worker child (POD-7291): absent when this process starts none. */
    backgroundWorker?: () =>
      | import('@podium/runtime/child-supervisor').SupervisedChildStatus
      | undefined
    /** The Sync child (POD-7767): absent when this process starts none. */
    sync?: () => SyncChildComponent | undefined
    /** The machine child (POD-8168): absent when this process starts none. */
    machine?: () => SyncChildComponent | undefined
    /**
     * The live fields of a self-hosted server whose live composition is its machine child's
     * (POD-8168): the update target and the host machine's link, as the child's
     * own `/version` answers them. None while it is not ready.
     */
    liveVersion?: () => Promise<RelayedLiveVersion | undefined>
  },
): () => Promise<ProcessDiagnostics> {
  /**
   * WHAT THIS SERVER IS SERVING, LOGGED WHEN IT MOVES (POD-3224, question 11).
   *
   * `/version` is read once every 30 s by every open tab and once a second while
   * an update runs, so logging the response would be the loudest line in the
   * process. What is worth a record is the CHANGE: the served identity moving is
   * the exact event that makes every already-loaded page stale, and it is the
   * fact `assets === 'replaced'` on the client is derived from. One line per
   * release, on the server, is what lets a stale-page report be lined up against
   * the moment the dist under it was replaced.
   *
   * Held in a closure rather than compared against a stored row: this is a
   * property of THIS PROCESS's disk as it currently reads, and a successor
   * legitimately reports its own first read as a change.
   */
  let servedIdentity: string | undefined
  const noteServed = (
    appVersion: string,
    sourceDigest: string | undefined,
    web: ServedWebIdentity | undefined,
    mobileWeb: MobileWebIdentity | undefined,
  ): void => {
    const signature = [
      appVersion,
      sourceDigest ?? '',
      web?.present === true ? (web.bundle ?? '') : 'absent',
      web?.digest ?? '',
      mobileWeb?.present === true ? (mobileWeb.digest ?? '') : 'absent',
    ].join('|')
    if (signature === servedIdentity) return
    const first = servedIdentity === undefined
    servedIdentity = signature
    versionLog.info(first ? 'serving' : 'served identity changed', {
      appVersion,
      ...(sourceDigest ? { sourceDigest } : {}),
      webPresent: web?.present === true,
      ...(web?.bundle ? { webBundle: web.bundle } : {}),
      ...(web?.digest ? { webDigest: web.digest } : {}),
      mobileWebPresent: mobileWeb?.present === true,
      ...(mobileWeb?.digest ? { mobileWebDigest: mobileWeb.digest } : {}),
    })
  }

  // The supervisor and updater read child readiness before sign-in. Only operator
  // diagnostics need the number of sockets relayed to each child.
  const components = (daemonConnected: boolean | undefined, diagnostics: boolean) => {
    const backgroundWorker = deps.backgroundWorker?.()
    const sync = deps.sync?.()
    const machine = deps.machine?.()
    const childStatus = (child: SyncChildComponent) => {
      if (diagnostics) return child
      const { name, state, pid, restarts, ready } = child
      return { name, state, pid, restarts, ready }
    }
    return {
      ...(backgroundWorker ? { backgroundWorker } : {}),
      ...(sync ? { sync: childStatus(sync) } : {}),
      ...(machine ? { machine: childStatus(machine) } : {}),
      ...(daemonConnected === undefined
        ? {}
        : { daemon: { state: daemonConnected ? 'connected' : 'disconnected' } }),
    }
  }

  app.get('/version', async (c) => {
    let mobileWeb: MobileWebIdentity | undefined
    try {
      mobileWeb = deps.mobileWeb?.()
    } catch {
      mobileWeb = undefined
    }
    let web: ServedWebIdentity | undefined
    try {
      web = deps.web?.()
    } catch {
      web = undefined
    }
    const appVersion = deps.appVersion?.() ?? process.env.PODIUM_APP_VERSION ?? 'dev'
    const build = {
      wireVersion: CLIENT_WIRE_VERSION,
      minSupportedVersion: MIN_CLIENT_WIRE_VERSION,
      wireSchemaDigest: wireSchemaDigest(),
      appVersion,
      ...(mobileWeb?.present ? { mobileWeb } : {}),
      ...(web ? { web } : {}),
    }
    if (deps.hosted) {
      const sourceDigest = deps.sourceDigest?.()
      const appUrl = deps.appUrl?.()
      noteServed(appVersion, sourceDigest, web, mobileWeb)
      return c.json({
        ...build,
        // Pairing and mobile handoff require this public identity before sign-in.
        instanceId: deps.instanceId,
        // Keep served-asset repair and split-host startup metadata anonymous.
        ...(sourceDigest ? { sourceDigest } : {}),
        ...(appUrl ? { appUrl } : {}),
      })
    }
    const relayed = deps.liveVersion ? await deps.liveVersion() : undefined
    let target: UpdateTarget | undefined
    try {
      target = deps.liveVersion ? relayed?.target : await deps.updateTarget?.()
    } catch {
      target = undefined
    }
    const sourceDigest = deps.sourceDigest?.()
    const stableLink = await deps.stableLink?.()
    noteServed(appVersion, sourceDigest, web, mobileWeb)
    const daemonConnected = deps.liveVersion
      ? relayed?.daemonConnected === true
      : deps.daemonConnected
        ? deps.daemonConnected() === true
        : undefined
    const feedScoping = deps.visibilityGrade?.()
    return c.json({
      ...build,
      ...(sourceDigest ? { sourceDigest } : {}),
      ...(deps.installKind ? { installKind: deps.installKind() } : {}),
      instanceId: deps.instanceId,
      ...(deps.installationId ? { installationId: deps.installationId } : {}),
      ...(deps.installationId && deps.installationPublicKey
        ? { installationPublicKey: deps.installationPublicKey }
        : {}),
      ...(deps.appUrl?.() ? { appUrl: deps.appUrl() } : {}),
      ...(stableLink ? { stableLink } : {}),
      ...(feedScoping ? { feedScoping } : {}),
      ...(daemonConnected === undefined ? {} : { daemonConnected }),
      components: components(daemonConnected, false),
      ...(target ? { target } : {}),
    })
  })
  return async () => {
    const health = await deps.runtimeHealth?.()
    return {
      ...(deps.processTotals
        ? { process: { ...deps.processTotals(), ...(health ? { load: health.load } : {}) } }
        : {}),
      ...(health ? { runtime: health.runtime } : {}),
      components: components(deps.daemonConnected?.(), true),
    }
  }
}

/**
 * The roles of this process (POD-7332): the list named, else `PODIUM_SERVER_ROLES`, else the
 * default. A test's {@link StartServerOptions.apiAndMachineInOneProcessForTests} adds `api` and
 * `machine` to what else it names, past the parse that refuses the pair (POD-8168).
 */
function processRolesOf(opts: StartServerOptions): ReadonlySet<ServerProcessRole> {
  if (!opts.apiAndMachineInOneProcessForTests) {
    return resolveServerProcessRoles(opts.roles, process.env)
  }
  const others = opts.roles?.filter((role) => role.trim() !== 'api' && role.trim() !== 'machine')
  const rest =
    others === undefined
      ? resolveServerProcessRoles(undefined, process.env)
      : others.length > 0
        ? resolveServerProcessRoles(others, process.env)
        : new Set<ServerProcessRole>()
  return new Set<ServerProcessRole>([...rest, 'api', 'machine'])
}

/**
 * The deployment daemon's grant as the live directory hands it out (POD-9106): the same frame a
 * live link sends, the hello's rotation chain included (`servedUpdateKeyRotations`, POD-9045), so
 * the stored grant every machine process of the workspace joins carries it whoever wrote it first.
 */
async function directoryGrant(
  composition: DirectoryComposition,
  release: PrebuiltDaemonRelease,
): Promise<UpdateGrantMessage> {
  const rotations = servedUpdateKeyRotations(
    release.publicKey,
    release.rotations,
    await composition.store.settings.moveUpdateKeyRotation(),
  )
  return {
    type: 'updateGrant',
    grantId: randomUUID(),
    issuedAt: Date.now(),
    target: release.target,
    updatePubkey: release.publicKey,
    ...(rotations && rotations.length > 0 ? { updateKeyRotations: [...rotations] } : {}),
  }
}

/** The live fields of `/version`, as a machine child answers them (POD-8168). */
interface RelayedLiveVersion {
  readonly target?: UpdateTarget
  readonly daemonConnected?: boolean
}

/** Ask the machine child's own `/version` for its live fields; none while it is not ready. */
async function relayedLiveVersion(
  child: { status(): { ready: boolean }; fetch(path: string): Promise<Response> } | undefined,
): Promise<RelayedLiveVersion | undefined> {
  if (child === undefined || !child.status().ready) return undefined
  try {
    const answer = await child.fetch('/version')
    if (!answer.ok) return undefined
    const body = (await answer.json()) as Record<string, unknown>
    return {
      ...(body.target && typeof body.target === 'object'
        ? { target: body.target as UpdateTarget }
        : {}),
      ...(typeof body.daemonConnected === 'boolean'
        ? { daemonConnected: body.daemonConnected }
        : {}),
    }
  } catch {
    return undefined
  }
}

function tlsFromEnv(
  env: Record<string, string | undefined>,
): { key: string; cert: string } | undefined {
  const keyFile = env.PODIUM_TLS_KEY_FILE
  const certFile = env.PODIUM_TLS_CERT_FILE
  if (!keyFile && !certFile) return undefined
  if (!keyFile || !certFile) {
    throw new Error('PODIUM_TLS_KEY_FILE and PODIUM_TLS_CERT_FILE must be configured together')
  }
  return {
    key: readFileSync(keyFile, 'utf8'),
    cert: readFileSync(certFile, 'utf8'),
  }
}

/**
 * Start a server process: the roles it names (`api`, `machine`, `worker`), for every workspace of
 * its database. No option names a workspace. A hosted process starts with none loaded: the edge
 * binds each request and socket to its workspace, whose compositions load on demand and take
 * their identity seam from `workspaces.identity(id)`. A self-hosted server holds its one
 * workspace for its whole life through the same hosts, and builds that identity itself.
 */
export async function startServer(opts: StartServerOptions = {}): Promise<ServerHandle> {
  const errors = serverErrors(
    pluginServerErrorHook(opts.plugins),
    serverErrorRole(opts.roles),
    opts.mode,
  )
  const detach = errors.installProcessHandlers()
  try {
    const handle = await bootServer(opts, errors.report)
    const close = handle.close.bind(handle)
    handle.close = async () => {
      try {
        await close()
      } finally {
        detach()
      }
    }
    return handle
  } catch (error) {
    errors.report('boot-failed', error)
    detach()
    throw error
  }
}

async function bootServer(
  opts: StartServerOptions,
  reportError: ReportServerError,
): Promise<ServerHandle> {
  // The process age here is what came before the server's own boot: the CLI,
  // the reclaim of a predecessor and the module load (POD-7541).
  bootStage('server entered', performance.now())
  const bootEnteredAt = Date.now()
  const rehearsal = process.env.PODIUM_REHEARSAL === '1'
  const config = loadConfig()
  // WHICH PARTS THIS PROCESS RUNS (POD-7332), decided before anything opens:
  // an unknown role fails the boot here. Each listener, timer and loop below
  // asks `runs`, and names itself in `started` when it starts.
  // The test option never runs in a built binary: an installed server is one (POD-8168).
  if (
    opts.apiAndMachineInOneProcessForTests !== undefined &&
    import.meta.url.includes('/$bunfs/')
  ) {
    throw new Error(
      'apiAndMachineInOneProcessForTests is for tests only: a built server refuses it',
    )
  }
  // NEVER `api` WITH `machine` (POD-8168): the parse refuses the pair; only a test's option
  // (allowlisted files, `scripts/check-api-and-machine-tests.ts`) runs both here.
  const roles = processRolesOf(opts)
  // THE MACHINE CHILD (POD-8168): a self-hosted server's machine role, alone in its process.
  const asMachineChild = opts.asMachineChild
  if (asMachineChild && (roles.size !== 1 || !roles.has('machine'))) {
    throw new Error("a machine child runs the role 'machine' alone")
  }
  // Statements outside every entry name the process's roles (POD-8545, query-tags.ts).
  setProcessQueryRole(roles)
  // THE SYNC PROCESS IS NOT THIS ONE (POD-7766): `startServerProcess` hands a `sync` process
  // to `sync-process.ts` before anything here is built or loaded.
  if (isSyncProcess(roles)) {
    throw new Error(
      "a 'sync' process starts through startServerProcess (server-process.ts), not startServer",
    )
  }
  // Every serving role knows the same plugin kinds before registration can schedule one.
  // Load core definitions first so a plugin cannot shadow one, even in an api-only process.
  const { jobKinds } = await import('./modules/jobs/kinds')
  const { loadServerJobKinds } = await import('./modules/jobs/server-kinds')
  if (opts.plugins?.some((plugin) => plugin.jobKinds)) await loadServerJobKinds()
  const kinds = loadPluginJobKinds(opts.plugins, jobKinds)
  const runs = { api: roles.has('api'), machine: roles.has('machine'), worker: roles.has('worker') }
  // A process named by no role list runs everything, its background jobs in a child of its
  // own (POD-7291); a list names exactly what this process runs.
  const rolesNamed =
    opts.roles !== undefined || (process.env.PODIUM_SERVER_ROLES ?? '').trim() !== ''
  const started = new Set<string>()
  // A promoted server's durable listen contract outranks the target daemon's
  // process environment; an explicit caller option still wins.
  const host = resolveBindHost({
    ...opts,
    ...(opts.host === undefined ? { host: config.bindHost } : {}),
  })
  if (rehearsal && (!['127.0.0.1', '::1'].includes(host) || process.env.PODIUM_CONNECT !== 'off')) {
    throw new Error('PODIUM_REHEARSAL requires loopback and PODIUM_CONNECT=off')
  }
  // A deleted workspace's files must outlive every signed URL issued for them (POD-8495).
  assertFileDelayCoversSignedUrls(process.env)
  const configuredProxyHops = resolveTrustedProxyHops(opts.trustedProxyHops, process.env, host)
  if (
    !Number.isSafeInteger(configuredProxyHops) ||
    configuredProxyHops < 0 ||
    configuredProxyHops > 16
  ) {
    throw new Error('trustedProxyHops must be an integer between 0 and 16')
  }
  const trustedProxyHops = configuredProxyHops
  const tls = opts.tls ?? tlsFromEnv(process.env)
  const appVersion = captureServerBuildVersion()
  const instanceId = resolveInstanceId()
  // THE DEPLOYMENT'S ANSWERS, resolved once at boot (PDM-26). Every one of these
  // is `env → config.json → default`; reading them here rather than at each use
  // site keeps this process's shape decided in one place, and makes the env
  // layer's "boot-time, never stale" property literally true.
  const envMode = resolveMode(config, process.env)
  // Fails the boot rather than advertising a UI origin whose browser could never
  // hold this server's session cookie (PDM-26).
  assertAppUrlCompatible(config, process.env)
  // Where an agent reaches the `/mcp` route when the deployment names it (POD-7901); a malformed
  // value fails the boot here.
  const mcpUrlConfigured = configuredMcpUrl(process.env)
  const updateScope = resolveUpdateScope(config, process.env)
  const fleetOnly = updateScope === 'fleet-only'
  ensureInstanceStateIdentity({ instanceId })
  // Role composition (roles.ts): which optional module groups this process
  // activates. Explicit opts win; else the H1 shape, core + hub.
  const desktopSupervised = process.env.PODIUM_DESKTOP_SUPERVISED === '1'
  const role = resolveServerRole(opts.role)
  // WHO THIS HOST IS, read (or minted) once, before anything can write a row. Every
  // other consumer in the process takes it from here — the store carries it to the
  // repos aggregate, `MachinesService` takes it as a dep, and the maintenance realm
  // and in-process daemon link below name this same value. The split-mode daemon
  // reads the same file in its own process; all-in-one is handed it in memory.
  // WHAT THIS SERVER MAY DO, derived once from its mode (server-mode.ts). Every
  // host-only shortcut below asks this object, never the options it came from.
  const capabilities = serverCapabilities({
    mode: opts.mode,
    hostMachine: opts.hostMachine,
    noticeEmail: !!opts.mail,
    // What people give their assistant (POD-9279): public, like the endpoint's own metadata.
    assistantAddress: opts.plugins?.find((plugin) => plugin.assistantEndpoint)?.assistantEndpoint
      ?.resource,
  })
  // WORKSPACES LOADED ON DEMAND (POD-8102): a hosted process names no workspace at start; its
  // data host loads one on its first request, its live host on its first admitted link. A
  // self-hosted server holds its one workspace for its whole life, through the same hosts.
  const hosted = capabilities.mode === 'hosted'
  // Parse before opening resources: a malformed trust list must fail the start.
  const routerAddresses = resolveRouterAddresses(process.env, opts.routerAddresses)
  if (opts.backgroundWorker === 'inline' && process.env.NODE_ENV !== 'test') {
    throw new Error('inline backgroundWorker is for tests only: refused outside NODE_ENV=test')
  }
  if (opts.holdForTests !== undefined && process.env.NODE_ENV !== 'test') {
    throw new Error('holdForTests is for tests only: it is refused outside NODE_ENV=test')
  }
  if (opts.effectsRunnerOffForTests !== undefined && process.env.NODE_ENV !== 'test') {
    throw new Error(
      'effectsRunnerOffForTests is for tests only: it is refused outside NODE_ENV=test',
    )
  }
  // A HOSTED PROCESS TAKES ITS IDENTITY FROM THE SEAM (POD-8454): without it, every workspace
  // it loads would build the self-hosted identity core and mint its own sign-in secret.
  assertHostedIdentitySeam({
    hosted,
    composes: roles.has('api') || roles.has('machine'),
    seam: opts.workspaces !== undefined,
    withoutSeamForTests: opts.identityWithoutSeamForTests,
  })
  // THE PERMANENT WORKSPACES: the self-hosted one, or a test's. A worker-only process holds
  // none: the background worker builds no composition (design 2.6).
  const permanentIds: readonly WorkspaceId[] =
    roles.has('api') || roles.has('machine')
      ? hosted
        ? (opts.holdForTests ?? [])
        : [SELF_HOSTED_WORKSPACE_ID]
      : []
  const hostMachine: HostMachine = capabilities.hostMachine
    ? { id: asMachineId(readOrCreateLocalMachineId()) }
    : null
  const serverPlacement: ServerPlacement = hostMachine
    ? { kind: 'fleet', machineId: hostMachine.id }
    : { kind: 'external' }
  // A machine child's request came through its parent, which judged where it came from.
  const isHostLocal = (request: Request): boolean =>
    capabilities.sameMachineTrust &&
    (opts.asMachineChild ? readRelayFacts(request).sameMachine : isHostLocalRequest(request))
  // LEGACY(remove-after: 2027-06): a move that Podium 0.4.0 left behind, settled before anything
  // reads the move's journal or opens the database.
  if (capabilities.serverTransfer) {
    const undecided = convertOldServerMove(stateDir())
    if (undecided) throw new UndecidedMoveError(undecided)
  }
  const transferBootMode = capabilities.serverTransfer
    ? serverTransferBootMode(stateDir())
    : undefined
  const recoveryOnly = transferBootMode === 'recovery-only'
  if (capabilities.serverTransfer && !recoveryOnly) assertWritableServerBoot(stateDir())
  const portableStateFence = capabilities.serverTransfer
    ? new PortableStateFence()
    : UNFENCED_PORTABLE_STATE
  if (recoveryOnly) await portableStateFence.acquire()
  // WHERE USER FILES LIVE (POD-6963 design 2.8): the state directory or one
  // bucket, resolved once from PODIUM_FILE_STORAGE_* → config.fileStorage. A
  // misconfigured bucket fails the boot here, before anything listens. Each
  // workspace's service graph takes its own handle (`forWorkspace`) below.
  const fileStorage = createServerFileStorage(resolveFileStorage(config, process.env), {
    stateDir: stateDir(),
    fence: portableStateFence,
  })
  // The leftover temp file sweep walks every directory under the file roots,
  // tens of thousands on a long-lived install: it runs once the server serves
  // (below), not before the port opens (POD-7541).
  const tempSweepAbort = new AbortController()
  let tempSweepWork: Promise<unknown> | undefined
  // One database, and this install's one workspace over it (POD-7010). Its
  // location names its engine (POD-6994): the state directory's SQLite file, or
  // the Postgres database PODIUM_DATABASE_URL names. The sync worker and the
  // background worker opens its own connections on the same location.
  const databaseLocation = storeLocation(process.env, config)
  const database = await StoreDatabase.open(databaseLocation, hostMachine, {
    capabilities,
    createVaultKey: !hosted,
    queryOnly: recoveryOnly,
    // A hosted store opens with no boot workspace: its workspaces open on demand (POD-8089).
    ...(hosted ? {} : { bootWorkspace: SELF_HOSTED_WORKSPACE_ID }),
    migrateAtBoot: storeMigratesAtBoot(),
    wakeUp: storeWakeUpOptions(),
    ...(storeIsSecondWriter(databaseLocation) ? { secondWriter: true } : {}),
    // Hosted Postgres limits write duration and reserves a slot for a waiting workspace.
    // Permanently held workspaces are exempt only from the read leases (POD-8093).
    ...(hosted
      ? {
          hostedWrites: true,
          workspaceReadLeases: { exempt: (id: string) => permanentIds.some((held) => held === id) },
        }
      : {}),
  })
  database.wakeUps.start()
  const processReadiness = createProcessReadiness({
    storeOpen: () => database.isOpen,
    // StoreDatabase.open returns only after the ledger check (PG) or migration (SQLite).
    ledgerPassed: () => true,
    wakeUpReady: () => database.wakeUps.ready(),
    machineChildStarted: () => children.machineChildStarted(),
  })
  // The process's half of the per-workspace file wiring: the background file jobs of this
  // database are bound to this storage, and each workspace takes its handle in `composeData`.
  const files = bindFileJobStorage(
    database,
    fileStorage.storage,
    portableStateFence,
    async (auditStore) =>
      (opts.transcriptLake ??
        resolveTranscriptLake(
          (await auditStore.settings.getSettings()).transcripts.mirror,
          config,
          process.env,
        )) === 'on',
  )
  // Whether the machines copy their chats up (POD-9520), above the person's own switch.
  bindTranscriptCopies(
    database,
    fixedTranscriptCopies({ hosted, option: opts.transcriptLake, config, env: process.env }),
  )
  let boundPort = opts.port ?? 0
  // Whether a server move holds this process's data plane back: set at update adoption
  // (`startLiveInstallation`), cleared when the promotion it waits for is proved.
  const dataPlane = { deferred: false }
  // Keeps Connect's record of where this server is reachable current. Started
  // once the listener is up (below); reads PODIUM_CONNECT and the public URL
  // per tick, so both land without a restart. The base URL is a boot fact.
  // The address this server claims: what the Connect publisher sends and what
  // the locate proof signs over (POD-5921) — one reader, so the two never differ.
  const claimedPublicUrl = (): string | undefined =>
    dataPlane.deferred ? undefined : resolvePublicUrl(loadConfig(), process.env)
  // RESOLVED ONCE, AT BOOT. This is a trust decision — which other origins may
  // make credentialed calls and open sockets — and re-reading it per request
  // would let it change under a socket that is already open. Empty on every
  // install that names nothing, which is what makes both predicates below
  // behave exactly as they did before this existed (PDM-24).
  const allowedOrigins: ReadonlySet<string> = new Set(
    resolveAllowedOrigins(loadConfig(), process.env),
  )
  const requestPeerAddresses = new WeakMap<Request, string>()
  /**
   * The request as the HTTP app sees it: `x-podium-peer-address` is the peer the
   * native server reported, never whatever the client sent. The WebSocket upgrade
   * cannot take this copy — Bun upgrades the object it was handed — so anything
   * that judges an upgrade's locality reads it through here (POD-4664: open
   * mode's "local request" clause read the raw upgrade, found no stamp, and
   * refused every `/client` socket; a client-supplied stamp would have passed).
   */
  // One observed request per native request, so the edge's binding of it is
  // what every later step of the same request reads (workspace-edge.ts).
  const observedRequests = new WeakMap<Request, Request>()
  const observedRequest = (request: Request): Request => {
    const seen = observedRequests.get(request)
    if (seen) return seen
    const headers = new Headers(request.headers)
    const peerAddress = requestPeerAddresses.get(request)
    if (peerAddress) headers.set('x-podium-peer-address', peerAddress)
    else headers.delete('x-podium-peer-address')
    const observed = new Request(request, { headers })
    observedRequests.set(request, observed)
    // A handler that already has the observed request (the HTTP app is given it) gets it back,
    // not a copy without the edge's binding: on hosted, that copy reads as nobody (POD-8091).
    observedRequests.set(observed, observed)
    return observed
  }
  const reportOriginRefusal = originRefusalReporter((message, fields) => log.warn(message, fields))
  const cors = () =>
    podiumCors({ mode: capabilities.mode, allowed: allowedOrigins, onRefused: reportOriginRefusal })
  // WHAT THE STEPS OF THIS START TAKE FROM THE PROCESS (POD-8101): the two compositions of a
  // workspace and the installation's two halves read it, and nothing of this function's scope.
  // THIS PROCESS AS A HOLDER (POD-8102): operator diagnostics name it, and so does every row of
  // `machine_links` this process writes (POD-8030); POD-8180's holder rows will.
  const holderId = randomUUID()
  if (opts.daemonRelease && !hosted)
    throw new Error('deployment daemon publication is available only in hosted mode')
  const daemonRelease = opts.daemonRelease
    ? await openPrebuiltDaemonRelease(opts.daemonRelease, {
        sourceDigest: serverBuildSourceDigest(),
        publicUrl: opts.daemonRelease.origin ?? claimedPublicUrl(),
      })
    : undefined
  // Every channel on this deployment follows its running build. Public release polling
  // must never replace it with a daemon that speaks a different protocol.
  const matchingTargets = daemonRelease
    ? new ChannelTargets({
        now: Date.now,
        instanceSigningKey: true,
        resolveTarget: async () => daemonRelease.target,
      })
    : undefined
  if (matchingTargets && daemonRelease) {
    for (const channel of ['dev', 'edge', 'stable'] as const)
      await matchingTargets.setTarget(channel, daemonRelease.target)
  }
  // THE PROCESS THAT ANSWERS, as `perf.*` names it (POD-8164): every number a perf answer holds
  // is this process's own.
  const answeringProcess = { id: holderId, roles: [...roles].sort() }
  // THE MACHINE QUERY PIPE (POD-8030; design POD-8009 section 5.2). Every process can pass a
  // machine query to the process that holds the machine's link; a process with the `machine`
  // role listens (below, once its live host exists). The local adapter (a Unix socket in the
  // state folder) unless the deployment configured the network one (`PODIUM_INTERNAL_*`); a
  // malformed setting fails the boot here.
  const machineQueryPipe: MachineQueryPipe | undefined =
    recoveryOnly || rehearsal
      ? undefined
      : {
          holder: holderId,
          pipe: linkHolderPipeFor({
            env: process.env,
            listens: runs.machine,
            stateDir: stateDir(),
            holder: holderId,
          }),
        }
  // THE LIVE DIRECTORY'S PARTS (POD-9106): the connect keys, the slot list, this machine
  // process's own slot and its token check. A malformed setting fails the boot here.
  const liveDirectory = liveDirectoryParts({
    mode: capabilities.mode,
    env: process.env,
    runsMachine: runs.machine,
  })
  const serverProcess: ServerProcess = {
    machineQueryPipe,
    // Inbound daemon pairing is a HUB capability, injected here (a composition root) so core
    // never imports hub/pairing (`roles.ts`). Node role: no codes; `pair` handshakes refused,
    // minting throws; the local daemon's `hello` path is untouched.
    ...(role.hub
      ? {
          pairingCodes: (store, installationId) => new PairingManager({ store, installationId }),
        }
      : {}),
    options: opts,
    config,
    cloud: createCloudRuntimeProviderFromEnv(),
    database,
    databaseLocation,
    fileStorage,
    files,
    fence: portableStateFence,
    capabilities,
    role,
    roles,
    runs,
    rolesNamed,
    machineChild: asMachineChild !== undefined,
    recoveryOnly,
    rehearsal,
    instanceId,
    appVersion,
    hostMachine,
    serverPlacement,
    fleetOnly,
    trustedProxyHops,
    started,
    bootEnteredAt,
    // A machine child's server is its parent's: the public port, not its private listener's.
    port: () => asMachineChild?.publicPort ?? boundPort,
    claimedPublicUrl,
    // Where an agent reaches the `/mcp` route (POD-7901), asked at each start.
    mcpUrl: () =>
      serverMcpUrl({
        configured: mcpUrlConfigured,
        apiPort: asMachineChild
          ? asMachineChild.publicPort
          : runs.api && boundPort > 0
            ? boundPort
            : undefined,
        publicUrl: claimedPublicUrl(),
      }),
    dataPlane,
    desktopSupervised,
    allowedOrigins,
    observedRequest,
    memberOfRequest: new LifecyclePort<MemberOfRequest>('member of a bound request'),
    // ONE OF EACH PER PROCESS (POD-8148): every workspace's registry takes them.
    logWriters: openProcessLogWriters(),
    // ONE PER PROCESS (POD-8192): the version offered on each update channel, which every
    // workspace's update service follows. `dev` is the installation's own feed, once it has one.
    ...(daemonRelease ? { daemonRelease } : {}),
    channelTargets:
      matchingTargets ??
      openChannelTargets({
        now: Date.now,
        instanceSigningKey: capabilities.instanceSigningKey,
        devChannelFeed: () => serverProcess.installation.peek()?.devChannelFeed(),
      }),
    installation: new LifecyclePort<InstallationFacts>('installation facts'),
    get children() {
      return children
    },
    sockets: new SocketPlanePort(),
  }
  // The Sync child, the machine child and the background worker child: the process's, whatever
  // it holds.
  const children: InstallationChildren = new InstallationChildren(
    serverProcess,
    syncChildPlacementOf(serverProcess),
    machineChildPlacementOf(serverProcess),
    (request) => daemonLinkFactsOf(request, requestPeerAddresses.get(request), trustedProxyHops),
  )
  // A WORKSPACE EXISTS WHEN IT IS PROVISIONED: its feed identity row (POD-7766); a suspended or
  // deleted one is refused (POD-8491). One read per load, never per request.
  const workspaceExists = async (id: WorkspaceId): Promise<WorkspaceAdmission> =>
    await database.workspaceLifecycle.admission(id)
  const idleDropMs = opts.idleDropMs ?? DEFAULT_IDLE_DROP_MS
  // THE LIMITS (POD-8093, workspace-limits.ts): read once; a malformed setting fails the start.
  const workspaceLimits = resolveWorkspaceLimits(process.env, opts.workspaceLimits)
  workspaceWriteMetrics.resize(workspaceLimits.maxLoaded)
  // THE TRAFFIC RATES (POD-8459, workspace-rates.ts): read once, like the limits; none applies
  // to a workspace held permanently. One limiter per process, read by every site it guards.
  const workspaceRateLimiter = new WorkspaceRateLimiter({
    rates: resolveWorkspaceRates(process.env, opts.workspaceRates),
    exempt: (id) => permanentIds.some((held) => held === id),
    // What every daemon link may hold and have in flight (POD-8714): sized to the machine.
    linkMemoryBytes: resolveDaemonLinkMemoryBytes(process.env),
  })
  configureWorkspaceRates(workspaceRateLimiter)
  // EVERY WORKSPACE'S TRANSCRIPTS TOGETHER (POD-8714): one budget for the process, sized to the
  // machine; a malformed setting fails the start here.
  configureProcessTranscriptBudget(
    new ProcessTranscriptBudget(resolveTranscriptProcessBytes(process.env)),
  )
  // THE FAILED-ADMISSION COUNTS (POD-8093, admission-refusals.ts): hosted only. The caller's
  // address is the front's `x-forwarded-for` entry, else the socket peer.
  const admissionRefusals = hosted ? new AdmissionRefusals() : undefined
  // A WORKSPACE SLUG TO ITS ID (POD-9106): the first plugin that resolves one.
  const slugPlugin = (opts.plugins ?? []).find((plugin) => plugin.resolveWorkspaceSlug)
  const slugResolver = slugPlugin?.resolveWorkspaceSlug?.bind(slugPlugin)
  const admission = admissionRefusals
    ? admissionGuard(
        admissionRefusals,
        (request) =>
          requestPeerAddresses.get(request) ??
          request.headers.get('x-podium-peer-address') ??
          undefined,
        {
          routers: routerAddresses,
          // A workspace held permanently (a test's) is never loaded for a caller.
          exempt: (id) => permanentIds.some((held) => held === id),
        },
      )
    : undefined
  /** The socket plane's limit closes, once it exists. */
  let socketLimitCloses: WsHandle['limitCloses'] | undefined
  // THE DATA HOST (POD-8102, design 1): every role's. A workspace's data composition: its store,
  // the ledger composition it writes records through, its files, its identity and the member
  // check. Its close releases the store.
  const dataHost = new WorkspaceHost<DataComposition>({
    compose: async (id) => await composeData(serverProcess, id),
    exists: workspaceExists,
    idleDropMs,
    loadConcurrency: workspaceLimits.loadConcurrency,
    maxLoaded: workspaceLimits.maxLoaded,
    loadWaitMs: opts.loadWaitMs ?? DEFAULT_LOAD_WAIT_MS,
    ...(opts.failedLoadBackoffMs === undefined
      ? {}
      : { failedLoadBackoffMs: opts.failedLoadBackoffMs }),
    ...(opts.drainWaitMs === undefined ? {} : { drainWaitMs: opts.drainWaitMs }),
  })
  dataHost.onDropped((id) => {
    perf.dropWorkspace(id)
    dropPerfPrincipalCache(id)
  })
  // DOES ANOTHER LIVE PROCESS HOLD IT (POD-8180, design 3.2 check 2): asked before every live
  // load, of the processes the workspace's `machine_links` rows name. Only where the process
  // has the pipe; one per process, with its memory of holders that did not answer. Not with a
  // test's permanent holds (`holdForTests`): those clusters run several machine processes on
  // one workspace on purpose, and restart one while another holds its daemons.
  const holderCheck =
    runs.machine && machineQueryPipe && opts.holdForTests === undefined
      ? new HolderCheck({
          holder: holderId,
          pipe: machineQueryPipe.pipe,
          written: (workspaceId, machineIds) =>
            database.wakeUps.publishMachineLinks(workspaceId, machineIds),
        })
      : undefined
  /**
   * ANOTHER PROCESS TOOK A WORKSPACE THIS ONE HOLDS LIVE (POD-8469): a fenced write was refused
   * (`WorkspaceOwnershipLost`) or the re-check after a stall found another holder. Its frames
   * stop at once; the drain runs in the order of design 3.6, its writes refused without a round
   * trip (the composition's flushes write nothing), and its sockets close with
   * `4503 workspace_moved`: the client apps and daemons redial and reach the new holder.
   */
  const ownershipLost = (id: WorkspaceId): void => {
    liveHost?.loaded(id)?.sockets.stopFrames()
    void (async () => await liveHost?.drain(id, 'lost'))().catch((err: unknown) =>
      log.warn('draining a workspace another process took over failed', { workspaceId: id, err }),
    )
  }
  // AFTER A STALL, the frames of this process wait for one re-read of who holds what it holds
  // (POD-8469, live/ownership-recheck.ts). Only beside the holder check: a process without it
  // takes no workspace, so it has nothing to lose.
  const ownershipRecheck = holderCheck
    ? new OwnershipRecheck({
        holder: holderId,
        held: () =>
          (liveHost?.loadedIds() ?? []).flatMap((id) => {
            const epoch = liveHost?.loaded(id)?.data.store.liveOwnership.epoch
            return epoch === undefined ? [] : [{ id, epoch }]
          }),
        read: async (ids) => await database.readLiveHolders(ids),
        ...(opts.ownershipRecheckLimitMs === undefined
          ? {}
          : { limitMs: opts.ownershipRecheckLimitMs }),
        lost: (id) => {
          liveHost?.loaded(id)?.sockets.stopFrames()
          liveHost?.loaded(id)?.data.store.liveOwnership.lose()
        },
      })
    : undefined
  // THE LIVE HOST, only with the `machine` role: a workspace's live composition holds its data
  // composition (a `'live'` hold) and builds the registry and its repos on it.
  const liveHost: WorkspaceHost<LiveComposition> | undefined = runs.machine
    ? new WorkspaceHost<LiveComposition>({
        compose: async (id) => {
          const data = await dataHost.acquire(id, 'live')
          const { store } = data.workspace
          const ownership = store.liveOwnership
          let taken: number | undefined
          try {
            const verdict = await holderCheck?.check(id, store.machineLinks, store.liveHolder)
            // THIS PROCESS TAKES IT LIVE (POD-8469): one compare-and-set on the workspace's lock
            // row, from the holder the check read. Another process that took it since wins, and
            // this load is refused. Before the load, so a process that dies while it loads
            // leaves its holder named too. From here every write of the workspace in this
            // process is fenced with the owner number taken.
            const address = machineQueryPipe?.pipe.address
            if (verdict && address !== undefined) {
              taken = await store.liveHolder.take(holderId, address, verdict.seen)
              if (taken === undefined) {
                const winner = (await store.liveHolder.read())?.holder ?? 'unknown'
                log.warn('another process took the workspace live first: this load is refused', {
                  workspaceId: id,
                  holder: winner,
                })
                throw new HostRefusal('workspace_held_elsewhere', id, {
                  heldElsewhere: { holder: winner, reason: 'workspace_held_elsewhere' },
                })
              }
              ownership.take(taken, () => ownershipLost(id))
            }
            const epoch = taken
            const composition = await composeLive(serverProcess, data.workspace, {
              // The composition's close ended its writes: they are not fenced any more.
              releaseData: () => {
                ownership.release()
                data.release()
              },
              effect: async () => await holdFor(id, 'effect'),
              recovery: async () => await holdFor(id, 'recovery'),
              ...(epoch !== undefined
                ? {
                    closedCleanly: async () => {
                      await store.liveHolder.clear(holderId, epoch)
                    },
                  }
                : {}),
            })
            // AN UNCLEAN END (design 3.3): the load found rows or a holder another process left,
            // here or before this process started (a self-hosted server killed or crashed). The
            // pass runs once, after the load, holding the workspace for its run.
            if (verdict?.uncleanEnd)
              void composition.registry.runRecovery().catch((err: unknown) =>
                log.warn('the recovery pass after an unclean end failed', {
                  workspaceId: id,
                  err,
                }),
              )
            return composition
          } catch (error) {
            // A load that failed left nothing running: its holder goes with it.
            if (taken !== undefined) {
              const epoch = taken
              await store.liveHolder.clear(holderId, epoch).catch((err: unknown) =>
                log.warn('could not clear the live holder of a failed load', {
                  workspaceId: id,
                  err,
                }),
              )
            }
            ownership.release()
            data.release({ linger: false })
            if (error instanceof HostRefusal && error.heldElsewhere)
              log.warn('a live load was refused: another process holds the workspace', {
                workspaceId: id,
                ...error.heldElsewhere,
              })
            throw error
          }
        },
        exists: workspaceExists,
        idleDropMs,
        ...(opts.failedLoadBackoffMs === undefined
          ? {}
          : { failedLoadBackoffMs: opts.failedLoadBackoffMs }),
        ...(opts.drainWaitMs === undefined ? {} : { drainWaitMs: opts.drainWaitMs }),
        // THE LOAD GATE AND THE CAPACITY (POD-8093): the live host's only; a data load is one
        // store open, and a data composition that admitted nobody drops at once.
        loadConcurrency: workspaceLimits.loadConcurrency,
        maxLoaded: workspaceLimits.maxLoaded,
        loadWaitMs: opts.loadWaitMs ?? DEFAULT_LOAD_WAIT_MS,
      })
    : undefined
  // WHAT THIS PROCESS DOES FOR EACH WORKSPACE (POD-8104, workspace-activity.ts): every statement
  // run in a workspace's log context counts toward it, and a workspace that leaves the process
  // writes its last activity line and is forgotten.
  const detachActivityProbe = probeStatements(database, () => {
    const workspaceId = loggedWorkspace()
    if (workspaceId !== undefined) countWorkspaceStatement(workspaceId)
  })
  dataHost.onDropped((id) => endWorkspaceActivity(id))
  // A JOB ASKS A MACHINE (POD-8030): through the live composition this process has loaded for
  // the job's workspace, whose service holds this process's links; otherwise through one that
  // holds none and passes every query to the link holder. A process without the `machine` role
  // reaches no session object for it.
  const jobQueries = createJobMachineQueries({
    live: (id) => liveHost?.loaded(id)?.registry.live.machineQueries,
    withoutLinks: (store) => machineQueriesWithoutLinks(store, serverProcess.machineQueryPipe),
  })
  // A WORKSPACE THAT LEAVES THE PROCESS LEAVES NOTHING (POD-8103): its write figures, its local
  // file folder object and its jobs' link-less machine query service go with its data
  // composition.
  dataHost.onDropped((id) => {
    workspaceWriteMetrics.forget(id)
    fileStorage.forget(id)
    jobQueries.forget(id)
  })
  /** Every `perWorkspace` entry of `process-state.ts`, by `<file> <symbol>` (POD-8103). */
  const processStateSizes = (): Readonly<Record<string, number>> => {
    const at = (file: string, symbol: string) => `apps/server/src/${file} ${symbol}`
    const stores = database.workspaceDiagnostics
    const wakeUps = database.wakeUps.sizes()
    const hostSizes = [dataHost.sizes(), ...(liveHost ? [liveHost.sizes()] : [])]
    return {
      [at('workspace-activity.ts', 'tracked')]: workspacesWithActivity().length,
      [at('store/executor/workspace-write-metrics.ts', 'workspaceWriteMetrics')]:
        workspaceWriteMetrics.workspaceCount,
      [at('modules/perf/principal.ts', 'digestCache')]: perfPrincipalCacheSize(),
      [at('modules/perf/registry.ts', 'PerfRegistry.partitions')]: perf.workspaceCount,
      [at('store.ts', 'StoreDatabase.workspaces')]: stores.stores,
      [at('store.ts', 'StoreDatabase.releasing')]: stores.releasing,
      [at('store/executor/executor.ts', 'createStoreExecutor unhealthyWorkspaces')]:
        stores.unhealthyWorkspaces,
      [at('store/executor/executor.ts', 'createStoreExecutor workspaceEffects')]:
        stores.workspacesWithEffects,
      [at('store/executor/scheduler.ts', 'createScheduler leasesHeld')]: stores.leasedWorkspaces,
      ...Object.fromEntries(
        Object.entries(wakeUps).map(([field, size]) => [
          at('store/workspace-wake-up.ts', `WakeUpHub.${field}`),
          size,
        ]),
      ),
      [at('workspace-host.ts', 'WorkspaceHost.entries')]: hostSizes.reduce(
        (sum, sizes) => sum + sizes.entries,
        0,
      ),
      [at('workspace-host.ts', 'WorkspaceHost.failedUntil')]: hostSizes.reduce(
        (sum, sizes) => sum + sizes.failedUntil,
        0,
      ),
      [at('modules/machine-queries/job-queries.ts', 'createJobMachineQueries services')]:
        jobQueries.size,
      [at('modules/machine-queries/pipe.ts', 'PipeLoad.byWorkspace')]:
        machineQueryPipe?.pipe.inFlight.size ?? 0,
      [at('file-storage.ts', 'createServerFileStorage others')]: fileStorage.keptWorkspaces,
    }
  }
  /** A work hold on a live workspace, or undefined when it is closing here. */
  const holdFor = async (
    id: WorkspaceId,
    why: 'effect' | 'recovery',
  ): Promise<(() => void) | undefined> => {
    try {
      const held = await liveHost?.acquire(id, why)
      return held ? () => held.release() : undefined
    } catch {
      return undefined
    }
  }
  // THE LINK HOLDER'S SIDE OF THE PIPE (POD-8030): a call names a machine whose link this process
  // holds, and the query runs over it as one asked here, on the live composition this process
  // has loaded for the call's workspace. A workspace not loaded here holds no link here: its
  // call is `{ held: false }`, and it is never passed on again. Only with the `machine` role.
  const answerLinkedHere: RelayHandler | undefined = liveHost
    ? async (call, signal) => {
        const live = liveHost.loaded(asWorkspaceId(call.workspaceId))
        if (!live) return { held: false }
        return await live.registry.live.machineQueries.answerRelayed(call, signal)
      }
    : undefined
  // THE LOOP MINUTES OF THE DAEMONS LINKED TO THIS PROCESS (POD-8164), per machine: plain numbers
  // the perf procedures report as the answering process's own. Only with the `machine` role; a
  // request gets the numbers, never the live composition (POD-8190).
  const linkedLoopMinutesHere = liveHost
    ? (id: WorkspaceId): Record<MachineId, LoopMinuteWire> =>
        liveHost.loaded(id)?.registry.live.hostMetrics.loopMinutes() ?? {}
    : undefined
  // One stored-facts machine query service per data composition (POD-8102): a member's ask, in
  // every process. It holds no link and starts nothing: an ask is relayed to the link holder,
  // and one this process holds goes to its own answer above (POD-8190), so a request reaches no
  // live composition.
  const storedMachineQueries = new WeakMap<DataComposition, MachineQueryService>()
  const storedMachineQueriesOf = (data: DataComposition): MachineQueryService => {
    let service = storedMachineQueries.get(data)
    if (service === undefined) {
      service = memberMachineQueriesFromStore(
        data.store,
        machineQueryPipe && { ...machineQueryPipe, here: answerLinkedHere },
      )
      storedMachineQueries.set(data, service)
    }
    return service
  }
  // Listening before any daemon attaches, so the row an attach writes names an address that
  // answers.
  if (liveHost && machineQueryPipe && answerLinkedHere) {
    const lookup = liveHost
    await machineQueryPipe.pipe.listen(
      answerLinkedHere,
      // `holds` (POD-8180): this process's id, and whether the workspace is in its live host,
      // also while it loads or drains: until its close ended it may still act on it.
      (call) => ({ holder: holderId, loaded: lookup.present(asWorkspaceId(call.workspaceId)) }),
      {
        // The live directory asks before it places a workspace here (POD-9106): ready, and room
        // for one more live workspace.
        ready: () => ({
          holder: holderId,
          ready: processReadiness.status().ready,
          takes: lookup.counts().loaded < workspaceLimits.maxLoaded,
        }),
        // An operator moves a workspace away from here (POD-9106): the live host first, then
        // the data host; the live close clears the lease and closes the sockets with 4503.
        release: async (call) => {
          const id = asWorkspaceId(call.workspaceId)
          if (call.holder !== holderId || !lookup.present(id))
            return { holder: holderId, released: false }
          await lookup.drain(id, 'moved')
          await dataHost.drain(id, 'moved')
          return { holder: holderId, released: true }
        },
      },
    )
    started.add('machine.queryPipe')
  }
  // A STORE MARKED UNHEALTHY drains its workspace in both hosts (design point 17): the live
  // host first, then the data host, as the `'live'` hold requires; the next hold loads it fresh.
  database.onWorkspaceUnhealthy((id) => {
    void (async () => {
      await liveHost?.drain(id, 'failed')
      await dataHost.drain(id, 'failed')
    })().catch((err: unknown) =>
      log.warn('draining an unhealthy workspace failed', { workspaceId: id, err }),
    )
  })
  // A SUSPENSION THAT LANDS ON A WORKSPACE THIS PROCESS HOLDS (POD-8491) drains it in both hosts,
  // the live host first as the `'live'` hold requires: its client sockets and daemon links close
  // with 4451 (or 4410 for a deletion), and its next load is refused by its state.
  const stopFollowingSuspensions = followSuspensions({
    wakeUps: database.wakeUps,
    statesOf: (ids) => database.workspaceLifecycle.statesOf(ids),
    present: () => [...new Set([...(liveHost?.presentIds() ?? []), ...dataHost.presentIds()])],
    drain: async (id, reason) => {
      await liveHost?.drain(id, reason)
      await dataHost.drain(id, reason)
    },
  })
  let permanent:
    | {
        readonly data: DataComposition
        readonly live: LiveComposition | undefined
      }
    | undefined
  /**
   * THE WORKSPACE EDGE (POD-7309, POD-8102, workspace-edge.ts). Every request and socket
   * upgrade is bound to a workspace before any handler runs; a bound HTTP request holds its
   * workspace's data composition until its response body ended.
   */
  // A machine child judges no connection itself: its parent relays its judgement (POD-8168).
  const factsOf = asMachineChild
    ? readRelayFacts
    : connectionFactsOf({ trustedProxyHops, hostMachine })
  // THE ASSISTANT ENDPOINT (POD-9276, modules/assistant-mcp): in every hosted process with the
  // `api` role, when a plugin names its address and sign-in server. Its token names the
  // workspace, so the edge asks it before it binds the request.
  const assistantConfig =
    hosted && runs.api
      ? (opts.plugins ?? []).find((plugin) => plugin.assistantEndpoint)?.assistantEndpoint
      : undefined
  const assistantEndpoint =
    assistantConfig && admission
      ? // Loaded only here: a server without the endpoint carries no MCP library.
        new (await import('./modules/assistant-mcp/route')).AssistantEndpoint({
          config: assistantConfig,
          countedLimits: database.countedLimits,
          workspaceOf: (request) => workspaceOf<DataComposition>(request),
          callerAddress: (request) => addressLimitKey(admission.addressOf(request)),
          allowedOrigins,
          version: appVersion,
        })
      : undefined
  // An assistant's alerts (POD-9406): Settings asks here, the job wherever lane `worker` runs.
  bindAssistantAlerts(database, opts.plugins)
  const workspaceEdge = createWorkspaceEdge<DataComposition>({
    mode: capabilities.mode,
    ...(assistantEndpoint
      ? { tokenWorkspace: (request: Request) => assistantEndpoint.workspaceOfToken(request) }
      : {}),
    ...(runs.api ? { httpRequests: workspaceLimits.httpRequests } : {}),
    pluginEntryPoints: (opts.plugins ?? []).flatMap((plugin) => plugin.entryPoints ?? []),
    // THE SLUG AT THE API EDGE (POD-9106): a hosted api process asks the hosted edition.
    ...(hosted && runs.api && slugResolver
      ? {
          resolveSlug: (slug: string, request: Request) =>
            slugResolver(
              slug,
              hostedCallerAddress(request, requestPeerAddresses.get(request), routerAddresses),
            ),
        }
      : {}),
    host: dataHost,
    statusReadiness: () => ({ ...readiness(), server: publicServerInfo(capabilities) }),
    credentialNotFound: (request, workspaceId) => {
      const core = opts.workspaces?.identityCore
      return core
        ? unresolvedCredentialResponse(request, workspaceId, {
            core,
            factsOf,
            allowedOrigins,
            publicUrl: claimedPublicUrl,
            readiness,
          })
        : Promise.resolve(undefined)
    },
    // THE MEMBERSHIP TEST OF A SUSPENDED WORKSPACE (POD-8491) beside the member gate: one read.
    ...(opts.workspaces?.identityCore
      ? sharedIdentityEdge(opts.workspaces.identityCore, factsOf, (id, accountId) =>
          database.activeMemberOfAccount(id, accountId),
        )
      : {}),
    ...(admission ? { admission } : {}),
    // A refusal or a status answered without a load carries the route's CORS answer,
    // so a cross-origin client (the desktop shell) can read it.
    respond: async (c, refusal) => {
      await cors()(c, async () => {
        c.res = c.json(refusal.body, refusal.status)
      })
      return c.res
    },
  })
  // Resolves a request in the workspace it is bound to.
  const memberOfRequest = boundMemberOfRequest({
    mode: capabilities.mode,
    factsOf,
    fallback: () =>
      permanent
        ? { id: permanent.data.id, slug: null, memberOfRequest: permanent.data.memberOfRequest }
        : undefined,
  })
  serverProcess.memberOfRequest.install(memberOfRequest)
  // THE PERMANENT HOLDS, before the server listens: the data composition, the installation's
  // rows-only half on it, then (machine role) the live composition and the installation's live
  // half. They end only when the hosts close.
  let installation: Installation | undefined
  let live: LiveInstallation | undefined
  for (const id of permanentIds) {
    const data = (await dataHost.acquire(id, 'permanent')).workspace
    // The installation is the first permanent workspace's.
    if (installation === undefined) installation = await startInstallation(serverProcess, data)
    const liveComposition = liveHost
      ? (await liveHost.acquire(id, 'permanent')).workspace
      : undefined
    if (liveComposition && live === undefined && installation.workspaceId === id)
      live = await startLiveInstallation(serverProcess, liveComposition)
    permanent ??= { data, live: liveComposition }
  }
  const api = permanent?.data
  const machine = permanent?.live
  // THE INSTALLATION IDENTITY: one row of the database, whatever this process holds.
  const installationIdentity = installation?.identity ?? (await database.installationIdentity())
  const installationPublicKey =
    installation?.publicKey ?? installationPublicKeyWire(installationIdentity)
  const cloud = serverProcess.cloud ?? createCloudRuntimeProviderFromEnv()
  // IS SIGN-IN REQUIRED: one answer, the package's (section 5.5), read by the
  // status route, pairing, the tRPC `auth.*` procedures and the exposure
  // warning. It is not a gate: a request is admitted by `memberOfRequest` alone.
  const credentialsRequiredOf = (data: DataComposition): Promise<boolean> =>
    data.identity.workspace.signInRequired()
  // WHY sign-in is mandatory, for Access to explain. Reporting only: the answer
  // is the package's. A hosted workspace always requires it; a second active
  // member ends open mode whatever `authOpenMode` says (POD-6285).
  const loginPolicyOf = async (
    data: DataComposition,
  ): Promise<import('./modules/instance/service').InstanceLoginPolicy> => {
    const loginRequired = await credentialsRequiredOf(data)
    const loginRequiredReason =
      capabilities.mode === 'hosted'
        ? 'hosted'
        : loginRequired && (await data.store.users.hasSeveralActiveMembers())
          ? 'several-members'
          : null
    return { loginRequired, loginRequiredReason }
  }
  const configuredReadiness = createServerReadiness({
    bootConfig: config,
    // The machine check is the client readiness's below, from rows (POD-8162).
    hasLiveAgentMachine: () => true,
    // An env-set mode is this process's mode, and the file cannot contradict it.
    ...(envMode ? { envMode } : {}),
  })
  const readiness = () =>
    dataPlane.deferred
      ? ({
          state: 'activation_pending',
          reason: 'restart_required',
          dataPlane: 'blocked',
        } as const)
      : configuredReadiness()
  // Hosted readiness is unbound process health: a workspace's machines cannot decide it.
  // Self-hosted clients also read their permanent installation's machine links (POD-8162).
  const clientReadiness = hosted
    ? readiness
    : readinessWithAgentMachines(
        readiness,
        async () => api !== undefined && (await api.store.machineLinks.machineIds()).length > 0,
      )
  let targetsResolvedOnBoot = recoveryOnly
  const app = new Hono()
  // Apply before the workspace edge and auth, so refusals and preflights carry
  // the same framing restriction as successful full, ranged and downloaded files.
  const fileFraming = fileFrameAncestors(allowedOrigins)
  app.use('/files/*', async (c, next) => {
    c.header('content-security-policy', fileFraming)
    await next()
  })
  const metrics = processMetrics(process.env.PODIUM_METRICS === '1' && !asMachineChild, app)
  registerReadyRoute(app, processReadiness.status)
  // The dev resolver pulls this server's own feed. A self-hosted listener must therefore
  // exist before the boot resolve, but it must not report healthy in that narrow
  // window or a supervisor (and the packaged restart gate) could observe the
  // exact empty fleet state boot is about to repair.
  app.get('/health', (c) =>
    !capabilities.selfUpdate || dataPlane.deferred || targetsResolvedOnBoot
      ? c.text('ok')
      : c.text('resolving update targets', 503),
  )
  app.use('*', async (c, next) => {
    if (!dataPlane.deferred || c.req.path === '/health') return next()
    return c.json({ error: 'server_not_ready', readiness: readiness() }, 503)
  })

  if (recoveryOnly) {
    const allowedRecoveryProcedures = new Set([
      '/health',
      '/trpc/operations.active',
      '/trpc/operations.history',
      '/trpc/operations.settleAsk',
      '/trpc/operations.action',
      // The machines come back for the move's endpoint handoff over `/daemon`, which stays open
      // below; a daemon asks the live directory before every dial and takes any other 404 for
      // a server too old to dial (POD-9149).
      LIVE_WHERE_PATH,
    ])
    app.use('*', async (c, next) => {
      if (allowedRecoveryProcedures.has(c.req.path)) return next()
      return c.notFound()
    })
  }

  // Every route below runs behind the workspace edge (POD-7309); `/health` and `/ready`
  // above is unbound, and so is every route the entry-point table says is.
  app.use('*', async (c, next) => await workspaceEdge.middleware(c, next))
  app.use('*', limitRequestBody)
  // THE LIVE DIRECTORY (POD-9106): where a workspace is live, with a connect token for one dial.
  if (runs.api) {
    // A browser asks it before every client dial with its cookie, from the app origin, which on
    // hosted and in split hosting is not this one: without the CORS answer the browser drops the
    // answer and the app never connects (POD-9122).
    app.use(LIVE_WHERE_PATH, cors())
    registerLiveDirectoryRoute(app, {
      mode: capabilities.mode,
      keys: liveDirectory.keys,
      trustedProxyHops,
      // THE UPDATE GRANT OVER THE DIRECTORY (POD-9106; design POD-9105 section 9, revised):
      // hosted, the deployment's own daemon, as the stored grant every machine process of this
      // deployment joins (one per machine and target), so the daemon updates with no live link.
      ...(daemonRelease
        ? {
            updateGrant: async (composition, machineId) =>
              (
                await composition.store.updateRecovery.hostedGrant(
                  machineId,
                  daemonRelease.sourceDigest,
                  await directoryGrant(composition, daemonRelease),
                )
              ).grant,
          }
        : {}),
      ...(liveDirectory.slots && machineQueryPipe
        ? {
            directory: directoryPorts({
              slots: liveDirectory.slots,
              liveLimit: workspaceLimits.maxLoaded,
              pipe: machineQueryPipe.pipe,
              heldPerAddress: () => database.readLiveHoldsPerAddress(),
            }),
          }
        : {}),
    })
    started.add('api.liveDirectory')
  }
  app.onError((error, c) => {
    // A write to a suspended workspace (POD-8490) answers in words, not 500.
    const suspended = workspaceSuspendedAnswer(error)
    if (suspended !== undefined) {
      c.header('cache-control', 'no-store')
      return c.json(suspended.body, suspended.status)
    }
    if (error instanceof HTTPException) {
      const response = error.getResponse()
      if (response.status >= 500) reportError('http-5xx', error, { route: c.req.routePath })
      return response
    }
    reportError('http-5xx', error, { route: c.req.routePath })
    log.error('unhandled request error', { err: error, path: c.req.path })
    return c.text('Internal Server Error', 500)
  })
  // THE DEPLOYMENT OPERATOR'S VIEW OF THIS PROCESS (POD-8104, operator-routes.ts): hosted only,
  // and only with its own token; unbound (the edge's `/operator/` row).
  // WHO MAY HOLD A SUPPORT GRANT (POD-8549): the plugins' staff lists, or nobody.
  const supportStaff = supportStaffOf(opts.plugins)
  const operatorToken = operatorTokenFor(capabilities.mode, process.env)
  const operatorTokens = operatorTokensFor(capabilities.mode, process.env)
  // THE CLOUD CONTROL PLANE'S END REPORTS (POD-8516, modules/cloud/operation-ended-route.ts):
  // only with a callback token; unbound (the edge's `/internal/` row), the report names its
  // workspace.
  const cloudCallbackTokenList = cloudCallbackTokens(process.env)
  if (cloudCallbackTokenList.length > 0) {
    registerOperationEndedRoute(app, {
      tokens: cloudCallbackTokenList,
      admission: async (id) => {
        const admission = await database.workspaceLifecycle.admission(id)
        if (admission === true) return true
        return admission === false || admission.refused === 'workspace_deleted'
          ? 'unknown'
          : 'suspended'
      },
      withStore: async (id, body) => {
        const held = await dataHost.acquire(id, 'request')
        try {
          return await body(held.workspace.store)
        } finally {
          held.release()
        }
      },
    })
    started.add('cloud.operation-ended')
    // A cloud machine's enrollment (POD-9344, modules/cloud/enroll-route.ts): the same caller.
    registerCloudEnrollRoute(app, {
      tokens: cloudCallbackTokenList,
      admitted: async (id) => (await database.workspaceLifecycle.admission(id)) === true,
      withPairing: async (id, body) => {
        const held = await dataHost.acquire(id, 'request')
        try {
          const { pairing } = held.workspace.services.machines
          return pairing === undefined ? undefined : await body(held.workspace.store, pairing)
        } finally {
          held.release()
        }
      },
      publicUrl: claimedPublicUrl,
      namesWorkspace: hosted,
      ...(daemonRelease
        ? {
            daemon: {
              version: daemonRelease.target.version,
              installerUrl: daemonRelease.installerUrl,
            },
          }
        : {}),
    })
    started.add('cloud.enroll')
  }
  // THE INSTALLATION'S OWN ANSWERS (POD-8091): parts of the process, not of a workspace, and
  // only where the process is an installation. A hosted process has none: it does not register
  // them, and a request for either answers 404.
  if (!hosted) {
    // The reachability answer for Podium Connect (PDM-51). After transfer recovery guards, before
    // auth and CORS, so setup can check reachability without exposing a retired or recovering
    // server.
    registerWellKnownRoute(app, {
      identity: () => installationIdentity,
      trustedProbeKeys: () => [
        ...PODIUM_CONNECT_PROBE_KEYS,
        ...resolveConnectProbeKeys(loadConfig(), process.env),
      ],
    })
    // The locate proof (POD-5921): a client that found this address through
    // Connect checks it is this installation before it reconnects here. Public,
    // wildcard-CORS, rate-limited; beside the reachability answer, before auth.
    registerLocateProofRoute(app, {
      identity: () => installationIdentity,
      publicUrl: claimedPublicUrl,
      clientAddress: (request) =>
        clientAddressForRequest(request, requestPeerAddresses.get(request), trustedProxyHops),
    })
  }
  // The publisher owns these files in the machine process. A self-hosted api parent
  // streams this prefix through its child pipe, including the resolver's own fetches.
  live?.devPublisher.registerRoute(app)
  daemonRelease?.register(app)
  let syncWorker: SyncWorkerClient | undefined
  let syncWorkerClosing = false
  let syncWorkerStarting: Promise<void> | undefined
  // BACKGROUND JOBS (POD-7291): the runners of this process and its background worker child.
  const jobRunners: JobRunner[] = []
  const runtimeHealth = new ProcessRuntimeHealth({
    jobLag: async () => (await Promise.all(jobRunners.map((runner) => runner.lag()))).flat(),
    commandAge: async () => await database.runtimeCommandAge(dataHost.loadedIds()),
    live: () => ({
      liveWorkspaces: liveHost?.counts().loaded ?? 0,
      sessionsInMemory:
        liveHost
          ?.loadedIds()
          .reduce((sum, id) => sum + (liveHost.loaded(id)?.registry.sessionsInMemory() ?? 0), 0) ??
        0,
    }),
  })
  let jobsStarting: Promise<void> | undefined
  let jobsClosing = false
  // BEFORE the route, or Hono never runs it: middleware and handlers share one
  // ordered list, so middleware registered after its handler is dead code.
  //
  // `/version` is how a page decides whether the bundle it is running is still
  // the one being served (apps/web/src/lib/served-assets.ts). With the UI on its
  // own host that question crosses an origin, so the answer needs CORS.
  app.use('/version', cors())
  const versionDiagnostics = registerVersionRoute(app, {
    hosted,
    runtimeHealth: async () => {
      const snapshot = await runtimeHealth.diagnostics()
      await runtimeHealth.summary(snapshot)
      return snapshot
    },
    processTotals: () => ({
      holderId,
      dataHost: dataHost.counts(),
      liveHost: liveHost?.counts() ?? null,
      registriesConstructed: SessionRegistry.constructed,
      // POD-8093: the limits and the refusals by code since start; process totals only.
      limits: workspaceLimits,
      // POD-8459: the rates, and what each refused since start (process totals, no ids).
      rates: workspaceRateLimiter.rates,
      rateRefusals: { ...workspaceRateLimiter.refused },
      refusals: {
        ...(admissionRefusals
          ? { admission_refused: admissionRefusals.totals().blocked }
          : { admission_refused: 0 }),
        ...(socketLimitCloses?.() ?? {
          workspace_connection_limit: 0,
          workspace_machine_limit: 0,
          workspace_rate_limited: 0,
        }),
      },
      admissionRefusalsRecorded: admissionRefusals?.totals().recorded ?? 0,
      liveCensus: liveCensus(),
    }),
    instanceId,
    // THE INSTALLATION'S FIELDS (POD-8091): a self-hosted server's; a hosted process is no
    // installation and reports none of them, nor the three providers below.
    ...(hosted
      ? {}
      : { installationId: installationIdentity.installationId, installationPublicKey }),
    ...(hosted ? {} : { stableLink: async () => await installation?.connect.stableLink() }),
    appUrl: () => resolveAppUrl(loadConfig(), process.env),
    appVersion: () => appVersion,
    sourceDigest: serverBuildSourceDigest,
    ...(installation && !hosted
      ? {
          installKind: () =>
            installation?.development.runningFromSource
              ? ('source' as const)
              : ('installed' as const),
        }
      : {}),
    ...(live && !hosted
      ? {
          visibilityGrade: live.version.visibilityGrade,
          updateTarget: live.version.updateTarget,
          daemonConnected: live.version.daemonConnected,
        }
      : {}),
    mobileWeb: () => servedWebIdentity(phoneWebDir()),
    web: () => servedWebIdentity(desktopWebDir()),
    backgroundWorker: () => children.backgroundWorker(),
    sync: () => children.syncChildComponent(),
    ...(children.machineChildPlacement === 'off' || hosted
      ? {}
      : {
          machine: () => children.machineChildComponent(),
          liveVersion: () => relayedLiveVersion(children.machineChildHandle()),
          // The feed scoping is the write funnel's, which the data composition holds.
          ...(api ? { visibilityGrade: () => api.services.funnel.visibilityGrade() } : {}),
        }),
  })
  if (operatorToken !== undefined || operatorTokens.length > 0) {
    registerOperatorRoutes(app, {
      token: operatorToken,
      tokens: operatorTokens,
      holderId,
      diagnostics: versionDiagnostics,
      lifecycle: database.workspaceLifecycle,
      // BREAK-GLASS SUPPORT ACCESS (POD-8549): only with its setting; otherwise no such route.
      supportGrants: operatorSupportGrants(process.env, dataHost, supportStaff),
      // MOVE ONE WORKSPACE HERE (POD-9106): only on a process that holds workspaces live.
      take:
        liveHost && machineQueryPipe
          ? (id) =>
              operatorTake(
                {
                  holderId,
                  pipe: machineQueryPipe.pipe,
                  readLease: (workspaceId) =>
                    database.readWorkspaceConsistently(workspaceId, (queries) =>
                      new LiveHolderRepository(queries).read(),
                    ),
                  holdLive: async (workspaceId) => {
                    const data = await dataHost.acquire(workspaceId, 'request')
                    try {
                      const live = await liveHost.acquire(workspaceId, 'request')
                      return [data, live]
                    } catch (error) {
                      data.release({ linger: false })
                      throw error
                    }
                  },
                },
                id,
              )
          : undefined,
      lifecycleHealth: {
        figures: () => database.lifecycleHealthFigures(blobDeleteDelayDays() * 86_400_000),
        diagnostics: () => database.lifecycleHealthDiagnostics(),
      },
      hosts: {
        data: dataHost,
        ...(machineQueryPipe ? { pipeInFlight: machineQueryPipe.pipe.inFlight } : {}),
        ...(liveHost
          ? {
              live: {
                figures: () => liveHost.figures(),
                drain: (id, reason) => liveHost.drain(id, reason),
                liveFigures: (id) => {
                  const loaded = liveHost.loaded(id)
                  if (!loaded) return undefined
                  const sockets = loaded.sockets.counts()
                  return {
                    clientSockets: sockets.clients,
                    daemonLinks: sockets.daemons,
                    sessionsInMemory: loaded.registry.sessionsInMemory(),
                  }
                },
              },
            }
          : {}),
      },
    })
    started.add('operator.routes')
  }
  // The setup UI fetches /setup/config from the desktop webview, whose origin (tauri://localhost)
  // differs from the local server — same cross-origin case as /trpc. Without CORS the fetch is
  // blocked and SetupGate's catch() silently skips onboarding. Must precede the route handler.
  // `podiumCors` reflects an allow-listed origin and permits credentials, which a wildcard
  // cannot: every /trpc call carries the session cookie, and a browser rejects a credentialed
  // response allowed to `*` before the caller sees it. See ./http-cors.
  //
  // Gate the human-client data plane (/trpc, /files) behind the login session whenever a
  // password is configured; open otherwise (loopback / all-in-one, or the user opted out).
  // The static SPA shell, /auth/*, GET /setup/config, /health and /version stay open so the
  // login screen can load. Setup WRITES live under /trpc (setup.*), so they're covered by the
  // /trpc guard below. The /daemon link and /mcp keep their own credentials. Guards are
  // registered BEFORE their handlers so Hono runs them first.
  /** The member a route outside the guard acts for, or nobody. */
  const memberIdOfRequest = async (request: Request) => {
    if (!controlPlaneAvailable(readiness())) return undefined
    const resolution = await memberOfRequest(request)
    return resolution.kind === 'member' ? resolution.memberId : undefined
  }
  /** The principal of a guarded request, or undefined for anybody the guard would refuse. */
  const principalOfRequest = async (request: Request) => {
    const resolution = await memberOfRequest(request)
    return resolution.kind === 'member' ? resolution.principal : undefined
  }
  // The daily renewal runs on the bound workspace's identity seam.
  const guard = clientAuthGuard({
    memberOfRequest,
    renew: (request, facts) =>
      workspaceOf<DataComposition>(request).identity.workspace.renew(request, facts),
  })
  const boundary = readinessBoundary({ readiness, isHostLocal })
  // THE DESKTOP STREAM IS REGISTRY STATE (design point 6): one transport per live composition,
  // reached from the socket's own composition.
  const desktopStreamsByLive = new WeakMap<LiveComposition, DesktopStreamTransport | null>()
  const desktopStreamsOf = (
    liveComposition: LiveComposition,
  ): DesktopStreamTransport | undefined => {
    const known = desktopStreamsByLive.get(liveComposition)
    if (known !== undefined) return known ?? undefined
    const service = liveComposition.registry.services.desktop
    const transport = service
      ? new DesktopStreamTransport({
          service,
          // A view URL under this process's own live base (POD-9106): `/live/<slot>` on hosted.
          ...(liveDirectory.ownBasePath ? { liveBasePath: liveDirectory.ownBasePath } : {}),
          frameAncestors: [
            ...allowedOrigins,
            ...(hosted ? [] : ['tauri://localhost', 'http://tauri.localhost']),
          ],
          access: async (request) => {
            const resolution = await memberOfRequest(observedRequest(request))
            if (resolution.kind !== 'member') return undefined
            const { memberId, role, deviceSignIn, principal } = resolution
            const held = deviceSignIn
              ? { deviceSignInId: deviceSignIn.id, memberId, role }
              : { sameMachine: true as const, memberId, role }
            return {
              mayDrive: (sessionId) =>
                liveComposition.registry.live.sessions.mayReachSession(
                  principal.capability,
                  sessionId,
                ),
              maintain: () => liveComposition.data.identity.workspace.revalidate(held),
              ...(deviceSignIn ? { credentialId: deviceSignIn.id } : {}),
            }
          },
        })
      : null
    desktopStreamsByLive.set(liveComposition, transport)
    return transport ?? undefined
  }
  // THE DESKTOP STREAM'S HTTP HANDLERS ARE LIVE TRAFFIC (POD-8091): registered only in a process
  // with the `machine` role, on this process's own HTTP binding, where they serve the live
  // composition of the request's workspace that this process holds. An `api` process does not
  // register the path (404), and nothing an api process runs can call them (POD-8190).
  if (liveHost) {
    const machineHost = liveHost
    app.use('/desktop-stream/*', (c, next) =>
      isDesktopViewPath(routedPath(c.req.raw)) ? next() : cors()(c, next),
    )
    app.use('/desktop-stream/*', boundary)
    app.use('/desktop-stream/*', (c, next) =>
      isDesktopViewPath(routedPath(c.req.raw)) ? next() : guard(c, next),
    )
    app.get('/desktop-stream/*', (c) => {
      // A view grant is held in memory by the transport of the live composition that issued it:
      // a workspace not live here has none, as the stream's upgrade answers (`ws-server.ts`).
      const held = machineHost.loaded(boundWorkspaceOf(c.req.raw))
      if (!held) return c.text('Unauthorized', 401)
      const transport = desktopStreamsOf(held)
      return transport ? transport.http(c.req.raw, routedPath(c.req.raw)) : c.notFound()
    })
  }
  /**
   * Event-loop accounting, when the level installs it (it is started further
   * down, inside the listen promise). Declared at THIS scope — above the /trpc
   * context factory rather than beside the wiring that assigns it — because four
   * places need it: that wiring, the tRPC context (so `perf.snapshot` can report
   * the rings), the handle this function resolves, and the shutdown step that
   * releases the file. `let`, and read through the context factory's closure at
   * REQUEST time, so a request served before the level is resolved simply sees
   * `undefined` and reports no loop section.
   */
  let loopAccounting: LoopAccountingHandle | undefined
  let dropLoopAccounting: (() => void) | undefined
  // The event-loop delay beside the per-workspace figures (POD-8104): the loop accounting's, when
  // this process runs it; no probe of its own.
  configureWorkspaceActivity({ loopDelay: () => loopAccounting?.delaySnapshot() })
  // First-run setup belongs to whoever installed this server. A hosted server
  // has no such person and no `/setup/*` route at all.
  if (capabilities.setupRoutes) app.use('/setup/*', cors())
  app.use('/readiness', cors())
  registerReadinessRoute(
    app,
    clientReadiness,
    async (request) => {
      // Readiness is unbound on hosted. Self-hosted installation catch-up remains available
      // before a workspace is selected, without capturing a permanent data composition.
      const id = maybeBoundWorkspaceOf(request) ?? (!hosted ? installation?.workspaceId : undefined)
      if (!id) return undefined
      // A SEPARATE IDENTITY DATABASE'S CHANGES (hosted only): lane `identity` runs in the
      // background worker given every workspace's seams (POD-8406), so its job row tells.
      const data = dataHost.loaded(id)
      if (!data || !hosted || !data.identity.workspace.followChanges) return undefined
      const { membershipCatchUpOfJob } = await import('./identity/identity-changes')
      return await membershipCatchUpOfJob(database, id)
    },
    capabilities,
  )
  if (capabilities.setupRoutes) {
    registerSetupRoute(app, {
      readiness: clientReadiness,
      // A source launcher is not enough on its own: PODIUM_HOST=0.0.0.0 is an explicit
      // reachability choice, so that server must retain password/reachability setup.
      localSetupDefault:
        hostMachine !== null && shouldAdvertiseLocalSetupDefault({ ...opts, host }),
    })
  }
  // Human-client login (web/desktop UI). Same cross-origin reason as /setup: the desktop
  // webview's origin differs from the server in the all-in-one case. Login itself is
  // same-origin in the supported network topologies; the password store gates it.
  app.use('/sync/*', cors())
  app.use('/sync/*', boundary)
  app.use('/sync/*', guard)
  registerSyncRoutes(app, {
    // The request's workspace's feed position (design point 7): its data composition's.
    servingOf: (request) => workspaceOf<DataComposition>(request).syncServing.serving,
    // POD-7987: collapsed, or the LEGACY replay fallback, chosen once at startup.
    catchUp: catchUpAtStartup(),
    workspaceOf: boundWorkspaceOf,
    worker: () => syncWorker,
    principal: async (request) => syncFeedPrincipal(await principalOfRequest(request)),
  })
  if (capabilities.noticeEmail) {
    const { registerUnsubscribe } = await import('./modules/notify/mail')
    registerUnsubscribe(app, (request) => workspaceOf<DataComposition>(request).store)
  }
  app.use('/auth/*', cors())
  app.use('/auth/*', authReadinessBoundary(readiness))
  app.use('/auth/*', workspaceEdge.signedInGate)
  // One committed ceremony can end many sign-ins of an account. Notify its memberships
  // once within this request, without retaining a memo across requests or workspace loads.
  const signInEndedFor = (data: DataComposition): DataComposition['signInEnded'] => {
    const notified = new Map<string | null, Promise<void>>()
    return (id, accountId) => {
      // End every device's sockets here before coalescing account-wide notifications.
      // Those wake-ups are best-effort; local sign-out must not wait for a heartbeat.
      serverProcess.sockets.revokeClientCredential(id)
      let ended = notified.get(accountId)
      if (!ended) {
        ended = data.signInEnded(id, accountId)
        notified.set(accountId, ended)
      }
      return ended
    }
  }
  registerAuthRoute(app, (request) => {
    const data = workspaceOf<DataComposition>(request)
    return {
      publicUrl: claimedPublicUrl,
      syncBoundaryId: replicaBoundaryOf({
        installationNamesWorkspace: capabilities.installationNamesWorkspace,
        installationBoundary: installationIdentity.installationId,
        workspaceOf: maybeBoundWorkspaceOf,
      }),
      identity: data.identity.workspace,
      memberOfRequest,
      controlPlaneAvailable: () => controlPlaneAvailable(readiness()),
      memberOfAccount: (accountId) => data.store.users.activeMemberOfAccount(accountId),
      allowedOrigins,
      mode: capabilities.mode,
      isLocalRequest: isHostLocal,
      // Browser sign-in precedes the public readiness gate.
      readiness: () => ({ ...readiness(), server: publicServerInfo(capabilities) }),
      onDeviceSignInEnded: signInEndedFor(data),
      onLogin: (event) => data.events.emit('auth.login', event),
      ...(installation?.signInCarryOver ? { carryOver: installation.signInCarryOver } : {}),
    }
  })
  registerMemberRoutes(app, (request) => {
    const data = workspaceOf<DataComposition>(request)
    return {
      users: data.store.users,
      identity: data.identity.workspace,
      onDeviceSignInEnded: signInEndedFor(data),
      onSignedOutEverywhere: (memberId) =>
        data.store.database.wakeUps.publishMemberAccess(data.id, memberId),
      resolveUserId: memberIdOfRequest,
      memberOfRequest,
      // A caller admitted by the same-machine rule takes a sign-in before the first invite
      // ends that rule (POD-7838). Its identity is the request's workspace's.
      signInOfOwn: async (request, desktop) => {
        const resolution = await memberOfRequest(request)
        if (resolution.kind !== 'member' || resolution.deviceSignIn !== null) return undefined
        const issued = await data.identity.workspace.core.deviceSignIns.create(
          resolution.accountId,
          browserSignInDevice(
            request.headers.get('user-agent') ?? undefined,
            request.headers.get('origin') ?? undefined,
            desktop,
          ),
          'cookie',
          memberOfRequest.factsOf(request),
        )
        return issued.headers
      },
      appUrl: () =>
        resolveAppUrl(loadConfig(), process.env) || resolvePublicUrl(loadConfig(), process.env),
      allowedOrigins,
      mode: capabilities.mode,
      workspaceLimits: data.limits,
      // Podium support access (POD-8549): only where a plugin names the staff.
      ...(supportStaff ? { supportStaff } : {}),
      appendAudit: (row) => data.store.settingsAudit.append(row),
    }
  })
  registerAdminRoutes(app, (request) => {
    const data = workspaceOf<DataComposition>(request)
    return {
      hasImportGrant: () => hostedMoveCredentials(data.store).hasGrant(),
      hasMemoryFacts: (owner) => data.store.personMemory.hasFacts(owner),
      users: data.store.users,
      settings: data.store.settings,
      sessions: data.store.sessions,
      identity: data.identity.workspace,
      audit: data.store.settingsAudit,
      machineNames: async (ids) =>
        new Map(
          [...(await data.store.machines.getMachines(ids))].map(([id, machine]) => [
            id,
            machine.name,
          ]),
        ),
      resolveUserId: memberIdOfRequest,
      loginRequired: () => credentialsRequiredOf(data),
      allowedOrigins,
      mode: capabilities.mode,
    }
  })
  registerSignInRoutes(app, (request) => {
    const data = workspaceOf<DataComposition>(request)
    return {
      identity: data.identity.workspace,
      memberOfRequest,
      audit: data.store.settingsAudit,
      allowedOrigins,
      mode: capabilities.mode,
      onDeviceSignInEnded: signInEndedFor(data),
    }
  })
  registerMobilePairingRoutes(app, (request) => {
    const data = workspaceOf<DataComposition>(request)
    return {
      identity: data.identity.workspace,
      memberOfRequest,
      memberOfAccount: (accountId) => data.store.users.activeMemberOfAccount(accountId),
      allowedOrigins,
      mode: capabilities.mode,
      serverIdentity: () => ({
        publicUrl: resolvePublicUrl(loadConfig(), process.env),
        instanceId,
        ...(hosted ? { workspaceId: data.id } : {}),
        installationId: installationIdentity.installationId,
        installationPublicKey,
      }),
    }
  })
  // The host's control socket belongs to the installation, never a request-selected workspace.
  const memberInvites = api
    ? memberLinks({
        users: api.store.users,
        identity: api.identity.workspace,
        onDeviceSignInEnded: (id, accountId) => {
          serverProcess.sockets.revokeClientCredential(id)
          return api.signInEnded(id, accountId)
        },
      })
    : undefined
  // THE DATA ROUTES (POD-8091): each takes its workspace's parts from the request's data
  // composition, so they serve every workspace, also in a process with only the `api` role.
  //
  // An <img src> or a download link from another origin needs no CORS, but a
  // fetch() of /files/asset does — and HtmlFilePanel and OpenInBrowserButton
  // both build asset URLs from the resolved httpOrigin expecting them to be
  // fetchable. `clientAuthGuard` already passes OPTIONS through, so the
  // preflight reaches this middleware rather than the login gate.
  // An artifact page's files are opened by the token in their path, never by a sign-in, and by any
  // page: their route answers with its own CORS header (`Origin: null` is no refusal to report).
  const filesCors = cors()
  app.use('/files/*', (c, next) => (isArtifactViewPath(c.req.raw) ? next() : filesCors(c, next)))
  app.use('/files/*', boundary)
  app.use('/files/*', (c, next) => (isArtifactViewPath(c.req.raw) ? next() : guard(c, next)))
  // The bytes of an asset are `file.asset` machine queries (POD-8194), passed to the link holder
  // (POD-8030) as the tRPC context's `machineQueries` passes them: to this process's own answer
  // when it holds the machine (POD-8190). One service per data composition.
  const assetQueriesWithoutLinks = new WeakMap<DataComposition, MachineQueryService>()
  const assetQueriesOf = (data: DataComposition): MachineQueryService => {
    let relayed = assetQueriesWithoutLinks.get(data)
    if (relayed === undefined) {
      relayed = machineQueriesWithoutLinks(
        data.store,
        machineQueryPipe && { ...machineQueryPipe, here: answerLinkedHere },
      )
      assetQueriesWithoutLinks.set(data, relayed)
    }
    return relayed
  }
  // A long tool output's body, by range (POD-9059): rows and files of the bound workspace; the
  // session must be the person's to read, by the one private-resource rule.
  registerChatBodyReadRoute(app, {
    workspaceOf: (request) => {
      const data = workspaceOf<DataComposition>(request)
      return {
        store: data.store,
        files: data.files,
        mayReadSession: async (request, sessionId) =>
          await privateResourceAccess(
            {
              sessionOwnerUserId: async (id) =>
                (await data.store.sessions.getSession(id))?.ownerUserId,
              machines: storedMachineRows(data.store),
            },
            await principalOfRequest(request),
          ).ownsSession(sessionId),
      }
    },
  })
  registerAssetRoute(
    app,
    (request) => {
      const data = workspaceOf<DataComposition>(request)
      return {
        // The one private-resource rule, over the rows: the session's owner, and the machine rows
        // and grant edges as stored.
        mayRead: async (request, target) => {
          const access = privateResourceAccess(
            {
              sessionOwnerUserId: async (sessionId) =>
                (await data.store.sessions.getSession(sessionId))?.ownerUserId,
              machines: storedMachineRows(data.store),
            },
            await principalOfRequest(request),
          )
          return 'sessionId' in target
            ? await access.ownsSession(target.sessionId)
            : await access.mayReadMachineFiles(target.machineId)
        },
        // The registered repository roots of the machine, as `RepoRegistry.inferFromPath` reads them.
        allowsRoot: async (root, machineId) =>
          inferRepoFromRoots(await data.store.repos.listRepoPaths(machineId), root) !== undefined,
        // Rows only (POD-8194): the root's machine, the session's machine and cwd, then a
        // `file.asset` query.
        rootMachine: async (root) => await assetRootMachine(data.store, root),
        readSlice: async (target, offset, length, signal) =>
          await readAssetSlice(
            { queries: assetQueriesOf(data), store: data.store },
            target,
            offset,
            length,
            signal,
          ),
      }
    },
    allowedOrigins,
  )
  // Permanent artifact snapshots (#441): read from the request's workspace's files and upload
  // rows, with no machine (an artifact added from a machine path is the live composition's).
  registerArtifactRoute(
    app,
    (workspaceId, request) => {
      const data = workspaceOf<DataComposition>(request)
      return data.id === workspaceId
        ? new IssueArtifactStore({
            files: data.files,
            uploads: data.store.artifactUploads,
            deletions: blobDeletionsFor(data.store, data.files),
          })
        : undefined
    },
    edgeWorkspaceBinding(capabilities.mode),
    (request) => workspaceOf<DataComposition>(request).store.secrets.machineUploadTokenKey(),
    allowedOrigins,
  )

  // A daemon's uploads (POD-9060): a machine upload token of the request's workspace; rows and
  // files of that workspace only.
  registerMachineUploadRoute(app, {
    workspaceOf: (request) => workspaceOf<DataComposition>(request),
  })
  // Long tool outputs' bodies (POD-9059), the same token and workspace binding.
  registerChatBodyUploadRoute(app, {
    workspaceOf: (request) => workspaceOf<DataComposition>(request),
  })
  // Session callers authenticate with their stored tool token, a row of the request's workspace.
  // No tools are mounted yet.
  registerMcpRoute(
    app,
    {
      mcpToolSpecs: async () => [],
      callMcpTool: async () => {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'no Podium tools are mounted for this session',
        })
      },
    },
    {
      resolveSession: async (token, request) =>
        await sessionOfActingOwner(workspaceOf<DataComposition>(request).store, token),
    },
  )
  // Outside assistants, by an access token of the hosted sign-in server; never `/mcp`'s tools.
  if (assistantEndpoint) {
    assistantEndpoint.register(app)
    started.add('assistant.endpoint')
  }
  /**
   * The host-local first-run bootstrap, which acts as the earliest admin
   * before anyone can sign in. Never on a server whose mode has no default
   * principal (hosted).
   */
  const isSetupBootstrap = (path: string, request: Request): boolean =>
    capabilities.earliestAdminDefault &&
    isHostSetupBootstrap(readiness(), path, request, isHostLocal)
  app.use('/trpc/*', cors())
  app.use('/trpc/*', trpcRequestGuard(allowedOrigins, capabilities.mode))
  app.use('/trpc/*', boundary)
  app.use('/trpc/*', async (c, next) => {
    // A host-local first run must remain possible when PODIUM_PASSWORD already
    // provisioned a credential. Login itself is not a bootstrap surface, so the
    // exact setup allowlist bypasses the ordinary login guard only while blocked.
    if (isSetupBootstrap(c.req.path, c.req.raw)) return await next()
    return await guard(c, next)
  })
  app.use(
    '/trpc/*',
    // tRPC's own fetch adapter, on this process's one tRPC (POD-8673, trpc-http.ts).
    trpcHttp({
      router: appRouter,
      // Error funnel: every failed /trpc call leaves a server-side trace.
      onError: ({ error, path, type }) => logProcedureFailure(log, { error, path, type }),
      // Everyone who reaches /trpc is the OPERATOR: the login session (clientAuthGuard
      // above) already authenticated the human, so the tracker grants full authority — no
      // separate tracker credential. Constrained agents don't come through here; they are
      // relayed via their daemon and carry their own capability (agent integration).
      createContext: async (_request, hono) => {
        const request = hono.req.raw
        // THE DATA COMPOSITION THE EDGE BOUND AND HOLDS FOR THIS REQUEST (POD-8102): its rows.
        const data = workspaceOf<DataComposition>(request)
        // SETUP BOOTSTRAP, before there is anything to authenticate with: the
        // first admin is RESOLVED here too, so the account this acts as is a row
        // that exists rather than an id the build named.
        const bootstrapAccount = isSetupBootstrap(hono.req.path, request)
          ? await data.store.users.earliestAdmin()
          : undefined
        const resolution = await memberOfRequest(request)
        const principal =
          (resolution.kind === 'member' ? resolution.principal : undefined) ??
          (bootstrapAccount
            ? userCommandPrincipal(data.id, asUserId(bootstrapAccount.id), bootstrapAccount.role)
            : undefined)
        if (principal === undefined) throw new Error('authenticated account is unavailable')
        const boundWorkspace = data.id
        // The principal is a member OF that workspace (POD-7483): every command
        // behind this context runs over its store.
        contextPrincipal(principal, data.id)
        const machineChildCall = children.machineChildCall(request)
        return {
          // The registered repositories, from rows and machine queries (POD-8196).
          repos: data.services.repos,
          // Its store, identity and api services (POD-8186): what every procedure reads; no
          // request reaches the live part (POD-8190).
          workspace: data,
          boundWorkspace,
          // The selector a joining machine sends: the hosted workspace's id.
          ...(capabilities.mode === 'hosted' ? { workspaceId: boundWorkspace } : {}),
          ...(daemonRelease ? { daemonInstallerUrl: daemonRelease.installerUrl } : {}),
          cloud,
          principal,
          capability: principal.capability,
          // A support member's calls go on the audit trail, each one (POD-8549).
          supportAccess: supportAccessOf(resolution, data.store.settingsAudit),
          // The accounts repository, WITHOUT which every credential write refuses.
          // `auth.*` is per-account since POD-1554, so `familyState` forwards this to
          // InstanceService and `requireAccountStore` throws 'account store unavailable'
          // when it is missing — which is what setup.complete-with-password,
          // auth.setPassword and auth.setLoginRequired all did while it went unset.
          // `Context.users` is optional (a server assembled without a store serves no
          // login at all), so omitting it here type-checks and fails only at runtime.
          users: data.store.users,
          // The SAME composed predicate the guard, the login route and pairing get, for the
          // reason given where it is defined: those four must never answer "is login
          // required" differently. Unset, `auth.status` fell back to `?? false` and reported
          // login as OFF over tRPC no matter how many credentials existed.
          loginRequired: () => credentialsRequiredOf(data),
          loginPolicy: () => loginPolicyOf(data),
          hostLocalRequest: isHostLocal(request),
          // A MEMBER'S MACHINE QUERY (POD-8102, POD-8190): checked on stored facts and relayed to
          // the link holder (POD-8030), this process's own answer included, so no process
          // answers it from a registry.
          machineQueries: () => storedMachineQueriesOf(data),
          // Absent at profile level `off`, and absent until the level resolves
          // during listen — `perf.snapshot` then omits its `loop` section, which
          // is what "nothing was measured" has to look like.
          ...(loopAccounting ? { loopAccounting } : {}),
          answeringProcess,
          // The daemons linked to THIS process, when it holds the workspace live; none else.
          ...(linkedLoopMinutesHere
            ? { linkedLoopMinutes: () => linkedLoopMinutesHere(data.id) }
            : {}),
          // Only so telemetry.preview can show the REAL report;
          // consent lives in config.json and is never read through the context.
          ...(live ? { telemetry: live.telemetry } : {}),
          // The self-hosted server's update rollout (POD-8160, POD-8190): only where it runs.
          ...(live ? { updateRollout: live.updateRollout } : {}),
          // A self-hosted parent passes the rollout's procedures to its machine child (POD-8168).
          ...(machineChildCall ? { machineChildCall } : {}),
          // Hub-only procs (machines fleet admin + pairing) 404 when the hub
          // role is off — see the hubProc guard in router.ts.
          role,
          ...(desktopSupervised ? { desktopSupervised: true } : {}),
          ...(installation?.prepareCoordinatorUpdate
            ? { prepareCoordinatorUpdate: installation.prepareCoordinatorUpdate }
            : {}),
          ...(installation?.requestCoordinatorRestart
            ? { requestCoordinatorRestart: installation.requestCoordinatorRestart }
            : {}),
          ...(opts.handOffActivation && !installation?.requestCoordinatorRestart
            ? { handOffActivation: opts.handOffActivation }
            : {}),
          serverInstallKind: installation?.development.runningFromSource ? 'source' : 'installed',
          ...(installation?.updateBackup ? { updateBackup: installation.updateBackup } : {}),
          serverPlacement,
          // POD-2766: `setup.activate` — the restart an operator can reach while
          // the data plane is blocked — reads this live and refuses any instance
          // that is not activation-pending, so it never becomes a bounce lever.
          readiness,
          ...(installation
            ? { connect: installation.connect, tunnelHealth: installation.readTunnelHealth }
            : {}),
          // The web build is the server's own step now, not a systemd unit to
          // restart (POD-1985) — but the context shape is unchanged, so the
          // Update panel's "the website is behind" path still just calls this.
          ...(live?.devPublisher.requestWebRebuild
            ? { requestWebRebuild: live.devPublisher.requestWebRebuild }
            : {}),
          ...(live?.devPublisher.enabled
            ? {
                releaseProposal: live.devPublisher.proposal,
                approveReleaseProposal: live.devPublisher.approveRelease,
              }
            : {}),
          servedWebDigest: () => servedWebSourceDigest(desktopWebDir()),
          // The phone website is the other half of the same install. Update
          // compares it against the same target commit and rebuilds it through
          // the same build step (POD-1980).
          servedMobileWeb: () => servedWebIdentity(phoneWebDir()),
        }
      },
    }),
  )

  // Build-time extensions (plugins.ts — the cloud seam): registered after every
  // core surface so a plugin can't shadow one, and BEFORE the static SPA
  // catch-alls below so plugin routes are reachable at all. Awaited in order;
  // a failing plugin aborts startup loudly rather than half-composing.
  // A plugin reaches a workspace through its compositions (`onWorkspace`, `onMachineWorkspace`;
  // POD-8184) and a request's through `workspaceOf(request)`; `register` gets no registry.
  const jobs = pluginJobs(database, kinds)
  const importGrants = hosted ? importGrantsOf(opts.plugins) : undefined
  const scheduleImport = async (workspaceId: WorkspaceId, grantId: string) => {
    await scheduleJob(database, WORKSPACE_IMPORT, {
      key: workspaceId,
      payload: { workspaceId, grantId },
    })
  }
  // A hosted process also hands them the workspace lifecycle (POD-8490): `hooks.lifecycle`.
  const pluginHooks = pluginHooksFor({
    hono: app,
    componentHealth: () => ({ backgroundWorker: children.backgroundWorker()?.state ?? null }),
    config,
    role,
    mode: capabilities.mode,
    lifecycle: () => database.workspaceLifecycle,
    jobs,
    // POD-8449: a platform membership change schedules the workspace's catch-up due now.
    memberships: {
      changed: async (workspaceId) => {
        await scheduleJob(database, IDENTITY_MEMBERSHIP_CATCH_UP, {
          workspaceId,
          payload: undefined,
        })
      },
    },
    // POD-9040: the platform's revoke or expiry of an import grant brings its job due now.
    ...(importGrants ? { workspaceImports: { schedule: scheduleImport } } : {}),
    // POD-9275: the platform's sign-in server names a workspace; this process loads its data.
    assistantConnections: pluginAssistantConnections(dataHost),
  })
  // A HOSTED IMPORT OF A MOVED WORKSPACE (POD-9040, modules/workspace-import): the source
  // server's routes, with the `api` role, where a plugin answers for import grants; unbound (the
  // edge's `/import/` row), the grant names the workspace.
  if (hosted && runs.api && importGrants) {
    registerWorkspaceImportRoutes(
      app,
      new WorkspaceImportService({
        database,
        files: fileStorage.storage,
        grants: importGrants,
        limits: async (id) => await resolvePlanLimits(opts.plugins, id),
        schedule: scheduleImport,
        maxPackageBytes: importMaxBytes(process.env),
        // The key this deployment's machines pin: a moved workspace's source signs its machines
        // over to it (POD-9045).
        ...(daemonRelease ? { updatePubkey: () => daemonRelease.publicKey } : {}),
      }),
    )
    started.add('workspace-import.routes')
  }
  for (const plugin of opts.plugins ?? []) await plugin.register(pluginHooks)

  // Serve the built web UIs for external clients (browser/phone/other desktop) —
  // see desktopWebDir/phoneWebDir for where each dist comes from.
  const mobileWebDir = phoneWebDir()
  registerHttpsRequiredPage(app, memberOfRequest)
  // Routing first so its /mobile fallback middleware owns the dist-absent case;
  // presence is probed per request (the mobile dist may be exported after boot).
  const mobileIndex = mobileWebDir ? join(mobileWebDir, 'index.html') : ''
  const expoMobilePresent = (): boolean => mobileIndex !== '' && existsSync(mobileIndex)
  registerMobileRouting(app, {
    expoMobilePresent,
    redirectPhoneRoot: opts.redirectPhoneRootToMobile ?? true,
    operatorEntryAvailable: () => readiness().dataPlane === 'available',
    /**
     * ONLY WHEN THIS SERVER SERVES NO UI AT ALL (PDM-26).
     *
     * An API-only deployment has no page to give a browser, so those routes 404
     * or bounce today and the app URL is the true answer. A server that HAS a
     * bundle keeps serving it: redirecting away from a working local UI would
     * take it from the operator standing in front of the box, which is the one
     * person who most needs it.
     */
    appUrl: () =>
      // A BUNDLE THAT IS ACTUALLY SERVED, not a directory path. `desktopWebDir()`
      // answers where the dist WOULD be and is a non-empty string in every
      // compiled binary, whether or not anything is there — so testing it
      // directly made this accessor return `undefined` on exactly the API-only
      // deployment the redirects exist for. This is the same predicate `/version`
      // publishes as `web.present`, which is what a client is told (PDM-34).
      servedWebIdentity(desktopWebDir()).present || expoMobilePresent()
        ? undefined
        : resolveAppUrl(loadConfig(), process.env),
  })
  // crossOriginIsolated: expo-sqlite web needs SharedArrayBuffer for durable
  // OPFS persistence (POD-541). Without these headers the replica degrades to
  // in-memory and offline deep links paint "Task not found."
  if (mobileWebDir) {
    registerWebStatic(app, mobileWebDir, {
      hosted,
      allowedOrigins,
      basePath: '/mobile',
      networkEntryPath: MOBILE_WEB_RELOAD_PATH,
      lazy: true,
      crossOriginIsolated: true,
      // The phone's worker controls `/mobile` itself, for an offline reload (POD-7179).
      serviceWorkerScope: '/mobile',
    })
  }

  const webDir = desktopWebDir()
  if (webDir) {
    registerDesktopWebStatic(app, webDir, { hosted, allowedOrigins })
    // Keep the build-pair grade as an operator diagnostic. The app owns the only
    // compatibility banner; the server must never stamp a second one into HTML.
    const bundle = describeBundleDiagnostic(gradeWebBundle(webDir))
    if (bundle) log.warn(bundle, { webDir })
  }

  // Reachable off-box with no login password: open mode serves this machine only
  // (isHostLocalRequest), so every other device is refused. Say so, rather than leave an
  // operator wondering why nothing else can log in.
  if (!isLoopbackHost(host) && api && !(await credentialsRequiredOf(api))) {
    log.warn(
      'server is network-reachable but has no login password, so only this machine can use it; set one with `podium setup`',
      { host },
    )
  }

  const requestedPort = opts.port ?? 0
  /**
   * THE HTTP PATHS THIS PROCESS ANSWERS (POD-7332): `/health`, `/ready` and `/version` on every
   * listener, and the rest of the HTTP app with the `api` role. Socket upgrades are the
   * `machine` role's and are answered before this; a socket path that reaches
   * here (no such role, or `/feed`, the Sync process's: POD-7766) is 404. The path
   * is the one Hono routes on, so an encoded spelling cannot reach a route the
   * role lacks.
   */
  const servesHttpPath = (request: Request): boolean => {
    const path = routedPath(request)
    // Every role serves unbound build and pairing metadata. Hosted process totals are
    // available only through the operator routes below.
    if (path === '/health' || path === '/ready' || path === '/version') return true
    if (daemonRelease && path.startsWith(`${PREBUILT_DAEMON_ROUTE}/`)) return true
    // The operator's view of THIS process (POD-8104): every role's, when it is registered.
    if ((operatorToken !== undefined || operatorTokens.length > 0) && path.startsWith('/operator/'))
      return true
    // The control plane's end reports (POD-8516): every role's, when registered.
    if (cloudCallbackTokenList.length > 0 && path.startsWith('/internal/')) return true
    if (SOCKET_ENTRY_PATHS.has(path)) return false
    // The desktop stream's HTTP handlers are live traffic (POD-8091): the machine role's, served
    // from the request's live composition, and registered only where there is a live host.
    if (liveHost && path.startsWith('/desktop-stream/')) return true
    // The development publisher is installation-owned live work too. Its private
    // child listener must admit the feed HTTP requests relayed by the public parent.
    if (live && path.startsWith(`${DEV_FEED_ROUTE}/`)) return true
    // A machine child answers the procedures its parent passes on, and only those (POD-8168).
    if (asMachineChild) {
      return path.startsWith('/trpc/') && runsInMachineChild(path.slice('/trpc/'.length))
    }
    return runs.api
  }
  const listen = async (
    resolve: (handle: ServerHandle) => void,
    reject: (error: unknown) => void,
  ): Promise<void> => {
    let settled = false

    let loopMinuteSink: LoopMinuteFileSink | undefined
    let loopProfileCapture: LoopProfileCapture | undefined
    let scrape: ReturnType<typeof metrics.listen>
    const failListen = async (err: unknown): Promise<void> => {
      if (settled) return
      settled = true
      await scrape?.stop(true)
      live?.stopPolls()
      // THE SECOND CLOSE PATH (POD-2148). Boot adoption has already run by
      // here, so this server may hold armed deadlines and drives in flight over
      // the store about to close — and a port-in-use start, the routine outcome
      // with a stale backend on :18787, takes exactly this path. The live
      // compositions' close stops their timers, then the data compositions release
      // their stores.
      await liveHost?.close()
      await dataHost.close()
      await machineQueryPipe?.pipe.close()
      await serverProcess.logWriters.close()
      await database.close()
      reject(
        isAddressInUseError(err)
          ? new PortInUseError(requestedPort, { cause: err })
          : (err as Error),
      )
    }

    // The client request socket and the daemon links are the machine role's (POD-7332,
    // POD-7766); their heartbeats start with them, so a process without it attaches none.
    const ws: WsHandle | undefined = liveHost
      ? attachWebSockets(
          { data: dataHost, live: liveHost },
          {
            readinessForClient: readiness,
            // THE WORKSPACE EDGE FOR SOCKETS (POD-7309): /client, /daemon and
            // /machine are bound like any request, on the same observed request
            // the member is resolved from below.
            bindWorkspace: async (request) => {
              const answer = await workspaceEdge.bind(observedRequest(request), true)
              if (answer.kind === 'refused') return { refused: answer.refusal }
              // A machine link to a suspended workspace: proven, then closed (POD-8491).
              if (answer.kind === 'suspended')
                return { workspaceId: answer.workspaceId, suspended: answer.close }
              if (answer.kind !== 'bound')
                return { refused: { status: 404, body: { error: 'not_found' } } }
              return { workspaceId: answer.workspace.id }
            },
            releaseBinding: (request, options) =>
              workspaceEdge.release(observedRequest(request), options),
            principalForClient: async (request) => {
              // The upgrade is judged as the HTTP app would see it: the peer address
              // is the one the native server reported, never one the client sent.
              const resolution = await memberOfRequest(observedRequest(request))
              if (resolution.kind !== 'member') return { refused: refusalAnswer(resolution) }
              const { memberId, role, deviceSignIn } = resolution
              // What the socket holds, revalidated on every heartbeat (15 seconds):
              // the device sign-in still exists and its membership is still active
              // with this member and the role the connection holds NOW (a role change
              // rescopes a live socket; POD-7288), or, for a socket admitted by the
              // same-machine rule, the rule still holds. One statement.
              const held = deviceSignIn
                ? { deviceSignInId: deviceSignIn.id, memberId, role }
                : { sameMachine: true as const, memberId, role }
              return {
                userId: memberId,
                userRole: role,
                ...(deviceSignIn ? { credentialId: deviceSignIn.id } : {}),
                // Revalidated on the socket's own workspace's identity seam.
                maintain: (current) =>
                  workspaceOf<DataComposition>(
                    observedRequest(request),
                  ).identity.workspace.revalidate({ ...held, role: current.role }),
              }
            },
          },
          // The same list and the same reporter as the HTTP plane: one statement of
          // trust, read by both boundaries, so they cannot drift apart. A daemon's
          // link is judged from the same facts sign-in reads (credential management §8).
          {
            mode: capabilities.mode,
            installationId: installationIdentity.installationId,
            allowedOrigins,
            ...(daemonRelease ? { daemonInstallerUrl: daemonRelease.installerUrl } : {}),
            onOriginRefused: reportOriginRefusal,
            desktopStreamsOf,
            // A machine child's daemon link was read by its parent, at its port (POD-8168).
            daemonLink: (request) =>
              asMachineChild
                ? readRelayDaemonLink(request)
                : daemonLinkFactsOf(request, requestPeerAddresses.get(request), trustedProxyHops),
            // POD-8093: the failed-admission counts (hosted) and the limits per workspace.
            ...(admission ? { admission } : {}),
            limits: workspaceLimits,
            ...(ownershipRecheck ? { ownershipRecheck } : {}),
            ...(asMachineChild ? { piped: true } : {}),
            // A live dial's connect token, checked first (POD-9106).
            ...(liveDirectory.gate ? { connectGate: liveDirectory.gate } : {}),
            // A suspended workspace's machine proves its key on its one row (POD-8491).
            suspendedMachines: (workspaceId) =>
              suspendedMachineAuthenticator({
                installationId: installationIdentity.installationId,
                prove: (machineId, proof) =>
                  proveMachineHello(
                    workspaceQueries(database.queries, workspaceId),
                    machineId,
                    proof,
                  ),
              }),
          },
        )
      : undefined
    if (ws) started.add('machine.sockets')
    socketLimitCloses = ws ? () => ws.limitCloses() : undefined
    // Which sockets this process answers, said once at start (POD-7766): a role list that
    // lost a role shows here, not as clients that never connect.
    log.info('serving sockets', {
      roles: [...roles].sort().join(','),
      paths: ws ? ['/client', '/daemon', '/machine'] : [],
      ...(children.syncChildPlacement === 'off'
        ? {}
        : { sync: '/feed is relayed to the Sync child' }),
      ...(children.machinePipe
        ? {
            machine:
              '/client, /daemon, /machine, /desktop-stream/ and /updates/feed/dev/ are relayed to the machine child',
          }
        : {}),
    })
    // Signing a device out closes its sockets in every workspace of this process at once.
    if (ws) serverProcess.sockets.bind((credentialId) => ws.revokeClientCredential(credentialId))

    let acceptingRequests = true
    const requestsInFlight = new RequestsInFlight()
    // A pool api process lets the requests in flight finish when it stops (POD-8483); a
    // self-hosted server stops at once, as its update kills it three seconds after SIGTERM.
    const apiStopGrace = apiStopGraceMs(rolesNamed && runs.api)
    const workerStopGrace = workerStopGraceMs(rolesNamed)
    let server: Pick<NativeServer<never>, 'port' | 'stop'>
    const listenStarted = performance.now()
    // A process with neither `api` nor `machine` serves nobody from outside.
    // A worker-only process exposes health on loopback, honoring the requested port
    // so a deployment can probe it. With no requested port it still gets one of its own.
    // A machine child listens on its PRIVATE listener only (POD-8168): its parent's port is the
    // server's.
    const servesNetwork = (runs.api || runs.machine) && !asMachineChild
    const privateListener = asMachineChild?.listener
    const childSecret =
      privateListener && 'secret' in privateListener ? privateListener.secret : undefined
    try {
      scrape = metrics.listen({
        health: runtimeHealth,
        lifecycle: () => database.lifecycleHealthFigures(blobDeleteDelayDays() * 86_400_000),
        pluginGauges: async () =>
          Object.assign(
            {},
            ...(await Promise.all(
              (opts.plugins ?? []).map(async (plugin) => (await plugin.metricGauges?.()) ?? {}),
            )),
          ),
        ready: () => processReadiness.status().ready,
        probe: () => database.jobs.nextDue('worker'),
        data: () => dataHost.counts().loaded,
        runners: jobRunners,
        sockets: () => {
          const totals = { client: 0, daemon: 0, feed: 0 }
          for (const id of liveHost?.loadedIds() ?? []) {
            const counts = liveHost?.loaded(id)?.sockets.counts()
            totals.client += counts?.clients ?? 0
            totals.daemon += counts?.daemons ?? 0
          }
          return totals
        },
      })
      server = serveNative({
        ...(privateListener && 'unix' in privateListener
          ? { unix: privateListener.unix }
          : {
              port: asMachineChild ? 0 : requestedPort,
              hostname: servesNetwork ? host : '127.0.0.1',
            }),
        idleTimeout: HTTP_IDLE_TIMEOUT_S,
        // Bun checks this before limitRequestBody can apply the narrower per-route bounds.
        maxRequestBodySize: FRONT_CONTRACT.body.ceilingBytes,
        ...(tls && servesNetwork ? { tls } : {}),
        // The sockets this process holds, and the client legs of its children's pipes.
        ...(ws
          ? {
              websocket:
                children.syncPipe || children.machinePipe
                  ? withChildPipes(ws.websocket)
                  : ws.websocket,
            }
          : children.syncPipe || children.machinePipe
            ? {
                websocket: childPipeSocketsOnly({
                  perMessageDeflate: { compress: '3KB', decompress: '3KB' },
                  maxPayloadLength: DAEMON_MESSAGE_BYTES,
                  backpressureLimit: NATIVE_BACKPRESSURE_LIMIT_BYTES,
                }),
              }
            : {}),
        fetch: metrics.publicFetch(
          async (request, nativeServer) => {
            // A machine child on loopback TCP (Windows) answers its parent alone (POD-8168).
            if (childSecret !== undefined && !relaySecretMatches(request, childSecret)) {
              return new Response('Forbidden', { status: 403 })
            }
            // THE OPERATOR PATHS ARE NEVER THE FRONT'S (POD-9106): refused in any spelling when
            // the peer is one of its addresses, before a plugin or a route sees the request.
            if (
              refusedToFront(request, nativeServer.requestIP?.(request)?.address, routerAddresses)
            )
              return frontRefusal()
            if (request.method === 'GET' && routedPath(request) === '/ready') {
              return processReadinessResponse(processReadiness.status())
            }
            if (rehearsal && !['/health', '/version'].includes(new URL(request.url).pathname)) {
              return new Response('Upgrade rehearsal: session and API traffic disabled', {
                status: 503,
              })
            }
            if (!acceptingRequests) return new Response('Server is shutting down', { status: 503 })
            // Counted until its answer is ready: a stopping api lets it finish (POD-8483).
            return await requestsInFlight.track(async () => {
              for (const plugin of opts.plugins ?? []) {
                const response = await plugin.onRequest?.(request)
                if (response) return response
              }
              const peerAddress = nativeServer.requestIP?.(request)?.address
              if (peerAddress) requestPeerAddresses.set(request, peerAddress)
              // Only this process may tell its children the connection facts (POD-7767). A machine
              // child reads them: they came from its parent, on its private listener.
              if (!asMachineChild) stripRelayFactHeaders(request.headers)
              // `/feed` is the Sync child's: relayed to it frame by frame, after its admission.
              if (children.syncPipe && !dataPlane.deferred && routedPath(request) === '/feed') {
                return await children.syncPipe.handleRequest(request, nativeServer as never)
              }
              // The live sockets, desktop streams and development feed are the machine child's.
              if (children.machinePipe && children.relaysToMachine(routedPath(request))) {
                return await children.machinePipe.handleRequest(request, nativeServer as never)
              }
              const upgrade =
                !ws || dataPlane.deferred
                  ? null
                  : recoveryOnly && new URL(request.url).pathname !== '/daemon'
                    ? null
                    : await ws.handleRequest(request, nativeServer as never)
              if (upgrade !== null) return upgrade
              // An older build's live dial at the bare origin (POD-9106): a hosted api process
              // holds nothing live and tells it to update.
              if (hosted && runs.api && !liveHost) {
                const bare = bareLiveDialAnswer(routedPath(request), daemonRelease?.installerUrl)
                if (bare) return bare
              }
              if (!servesHttpPath(request)) {
                return new Response('Not found', { status: 404 })
              }
              const response = await app.fetch(observedRequest(request))
              // Sync owns its streaming content coding, including identity.
              if (new URL(request.url).pathname.startsWith('/sync/')) return response
              return await compressHttpResponse(request, response)
            })
          },
          (request) => observedRequests.get(request) ?? request,
        ),
      })
      bootStage('listen', listenStarted)
      started.add(servesNetwork ? 'listener' : 'listener.loopback')
      if (runs.api) started.add('api.http')
      const httpsWarning = httpsSignInWarning({
        loopback: isLoopbackHost(host),
        tls: tls !== undefined,
        trustedProxyHops,
        publicUrl: claimedPublicUrl(),
      })
      if (httpsWarning) log.warn(httpsWarning)
      await live?.startServing()
    } catch (err) {
      await failListen(err)
      return
    }

    settled = true
    boundPort = server.port
    // A process that resolves starts and knows no `/mcp` URL starts every agent without the
    // server's tools: said once, with the setting that fixes it.
    if (runs.machine && !serverProcess.mcpUrl()) {
      log.warn(
        `no /mcp URL for session tool mounts: agents started here get no Podium tools; set ${MCP_URL_ENV} or the public URL`,
      )
    }
    // Only a dedicated worker runs jobs here. The self-hosted API supervises a child.
    jobsStarting = (async () => {
      if (rehearsal || recoveryOnly || !runs.worker || jobsClosing) return
      const workerOnly = !runs.api && !runs.machine
      const testing = process.env.VITEST !== undefined || process.env.NODE_ENV === 'test'
      const placement =
        opts.backgroundWorker ?? (workerOnly ? undefined : rolesNamed || testing ? 'off' : 'child')
      if (placement === 'off') {
        // A named role list that is not worker-only runs no lane `worker`: the deployment must
        // run a worker-only process, or no background job runs anywhere. Say so at start.
        if (rolesNamed && opts.backgroundWorker === undefined) {
          log.warn(
            'this process has the worker role but runs no background jobs: with a role list, ' +
              'only a worker-only process (roles: worker) runs them. Run at least one, or no ' +
              'background job runs anywhere (docs/configuration.md, "Background jobs").',
            { roles: [...roles].sort().join(',') },
          )
        }
        return
      }
      // Only a worker-only process has no placement override. Inline is refused outside tests at boot.
      if (placement === undefined || placement === 'inline') {
        const { JobRunner, jobHeldConcurrencyFromEnvironment, jobPollMsFromEnvironment } =
          await import('./modules/jobs')
        const pollMs = jobPollMsFromEnvironment(process.env)
        const heldConcurrency = jobHeldConcurrencyFromEnvironment(process.env)
        const jobPoll = {
          reportError,
          onSummary: () => {
            void runtimeHealth.summary()
          },
          ...(pollMs === undefined ? {} : { pollMs }),
          ...(heldConcurrency === undefined ? {} : { heldConcurrency }),
        }
        await loadServerJobKinds(config)
        if (jobsClosing) return
        // A job's store writes records through its workspace's ledger composition (POD-7755),
        // resolved per job from the job's workspace (POD-8092): the data composition's, held for
        // the run (POD-8296). The data host loads it if no request did, and drops it once no hold
        // is left and its idle time passed, so this process keeps no store for a workspace whose
        // jobs are done.
        const { heldJobStores } = await import('./modules/jobs/runner')
        // A job that asks gets the data composition's api services (POD-8471), as a request does.
        const workspaceStore = heldJobStores(dataHost, async (data) => data.services)
        const jobMachineQueries = (workspaceId: WorkspaceId, jobStore: SessionStore) =>
          jobQueries.of(workspaceId, jobStore)
        // The purge's platform hook (POD-8495), as the background worker child binds it: without
        // it every `workspace.purge` run here fails (POD-8501 found the hosted purge never ran).
        const { bindWorkspacePurge } = await import('./modules/workspace-purge/purge-job')
        if (jobsClosing) return
        bindWorkspacePurge(database, { plugins: opts.plugins ?? [] })
        // An ended assistant connection's platform hook (POD-9275), as the child binds it.
        const { bindAssistantConnectionEnded } = await import(
          './modules/assistant-connections/ended-job'
        )
        if (jobsClosing) return
        bindAssistantConnectionEnded(database, { plugins: opts.plugins ?? [] })
        // A hosted import's job (POD-9040), when a plugin answers for import grants.
        const { bindWorkspaceImportOf } = await import('./modules/workspace-import/job')
        if (jobsClosing) return
        bindWorkspaceImportOf(database, opts.plugins, fileStorage.storage)
        const mail = capabilities.noticeEmail && opts.mail
        let identityRunner: JobRunner | undefined
        const runner = new JobRunner({
          database,
          kinds,
          lane: 'worker',
          ...(mail
            ? {
                mail: (id: WorkspaceId) => ({
                  port: mail,
                  address: async (user: string) =>
                    await dataHost.loaded(id)?.identity.workspace.noticeAddress(user),
                }),
              }
            : {}),
          workspaceStore,
          machineQueries: jobMachineQueries,
          ...jobPoll,
          // The ordinary worker's existing poll heals lost identity job hints (POD-8628).
          afterScan: async () => {
            await identityRunner?.wakeIfDue()
          },
        })
        jobRunners.push(runner)
        runner.start()
        started.add('worker.jobs')
        if (opts.workspaces) {
          const { identityJobRunner } = await import('./identity/identity-changes')
          if (jobsClosing) return
          const seams = opts.workspaces
          identityRunner = identityJobRunner({
            reportError,
            onSummary: () => {
              void runtimeHealth.summary()
            },
            database,
            workspaceStore,
            identityOf: async (workspaceId, store) => {
              const data = dataHost.loaded(workspaceId)
              if (data?.store === store)
                return { identity: data.identity.workspace, release: () => undefined }
              // A suspended workspace has only the identity worker's temporary store.
              const { identitySeamDeps } = await import('./identity/server-identity')
              const identity = await seams.identity(workspaceId)(identitySeamDeps(store))
              return { identity, release: () => identity.release() }
            },
          })
          jobRunners.push(identityRunner)
          identityRunner.start()
          started.add('worker.identityChanges')
        }
        return
      }
      const { backgroundWorkerCommand, backgroundWorkerStopBoundMs, withServedEffectKinds } =
        await import('./background-worker')
      if (jobsClosing) return
      const command =
        placement === 'child' || placement.command === undefined
          ? () =>
              backgroundWorkerCommand({
                mode: capabilities.mode,
                location: databaseLocation,
                hostMachine,
                // On Windows the local pipe is a loopback port with a secret, which the child
                // needs to reach this process (POD-8030).
                ...(machineQueryPipe?.pipe.secret === undefined
                  ? {}
                  : {
                      env: {
                        ...process.env,
                        [LOCAL_PIPE_SECRET_ENV]: machineQueryPipe.pipe.secret,
                      },
                    }),
              })
          : placement.command
      children.startBackgroundWorker({
        // The child writes effect records as this server does: it is told which kinds this
        // server serves (POD-7755), as the sync worker is (POD-6770).
        command: () => withServedEffectKinds(command(), servedEffectKinds()),
        stopGraceMs: backgroundWorkerStopBoundMs(),
        ...(placement !== 'child' && placement.stallMs !== undefined
          ? { stallMs: placement.stallMs }
          : {}),
      })
    })().catch((error) => {
      log.warn('background jobs failed to start', { err: error })
    })
    children.jobsStartingWith(jobsStarting)
    void jobsStarting
    // THE SYNC CHILD (POD-7767): one Sync process of its own, started once the database is booted
    // and this listener is bound. It reads the database the boot migrated, on a private socket.
    children.startSyncChild(() => productionSyncChildCommand({ mode: capabilities.mode }))
    // THE MACHINE CHILD (POD-8168): the `machine` role in a process of its own, on the database
    // this boot migrated. It names this listener's port as the server's. Its asks of a
    // supervisor (the update's swap and handover) go up this process's own line, when there is
    // one: what is replaced is this whole server, this process and every child.
    const publicPort = server.port as number
    // The database owner's part of the child's server move (POD-9044, POD-7368): the parent
    // fences every writer it has, in the fixed order, and keeps the fence when the child goes.
    const transferOwner = installation?.transferOwner
    const childTransfer = transferOwner
      ? ownerForChild({
          store: transferOwner,
          fence: sourceTransferFence({
            background: children.backgroundFileWork,
            // The transcript mirror runs in the machine child, which pauses it itself.
            mirror: { pause: async () => {}, resume: async () => {} },
            portable: portableStateFence,
            store: {
              begin: async () => await transferOwner.beginTransferFence(),
              end: async () => await transferOwner.endTransferFence(),
            },
          }),
          journalLetsWrite: () => serverTransferBootMode(stateDir()) === 'writable',
          bootedRecoveryOnly: recoveryOnly,
          // The recovery's own request is one of those in flight: this child's ask comes first.
          restart: () =>
            restartSourceAfterRecovery({
              answered: () => requestsInFlight.finished(RECOVERY_ANSWER_WAIT_MS),
            }),
        })
      : undefined
    children.startMachineChild(
      () =>
        machineChildCommand({
          location: databaseLocation,
          publicPort,
          mode: capabilities.mode,
          supervised: supervisorLineOpen(),
          // The connect key of this start: the child checks the tokens this process hands out.
          env: { ...process.env, ...liveDirectory.childEnv },
          ...(machineQueryPipe?.pipe.secret === undefined
            ? {}
            : { pipeSecret: machineQueryPipe.pipe.secret }),
        }),
      forwardToSupervisor(undefined, installation?.updateBackup, childTransfer),
      (status) => {
        if (!childTransfer) return
        if (status.state === 'running') {
          // A child that starts again has recovered the move: its journal says whether the
          // server may write.
          childTransfer.childRunning().catch((error: unknown) => {
            log.error('the server move fence could not be settled for the new machine child', {
              err: error,
            })
          })
          return
        }
        // Fail closed (POD-7368): the move's own end releases the fence, never the child's.
        if (childTransfer.holding())
          log.warn('machine child went during a server move; the fence stays until the move ends', {
            state: status.state,
          })
      },
    )
    // Bootstrap reads have their own thread; jobs run in the background worker process.
    syncWorkerStarting = (async () => {
      if (rehearsal) return
      if (runs.api && !opts.skipSyncWorkerForTests && !syncWorkerClosing) {
        const { SyncWorkerClient } = await import('./sync-worker/worker-client')
        syncWorker = new SyncWorkerClient({
          dbPath: databaseLocation,
          // The worker builds effect records from the table and holds no
          // executor: it is told which kinds this server serves (POD-6770).
          effectKinds: servedEffectKinds,
        })
        started.add('api.syncWorker')
      }
    })().catch((error) => {
      log.warn('sync bootstrap worker failed to start', { err: error })
    })
    // Startup stays off the listen path; ordered shutdown awaits this retained work.
    void syncWorkerStarting
    // Event-loop accounting and the server-side stall reporter (POD-600), both
    // gated on the resolved profile level. The warning goes out at ANY level:
    // it means the environment asked for something this build does not accept,
    // so what is measured is not what whoever set it expects.
    reportLoopProfileWarning(loopLog)
    if (atLeast('accounting')) {
      const perfDir = join(stateDir(), 'perf')
      const loopSink = createLoopMinuteSink({
        dir: perfDir,
        component: 'server',
      })
      loopMinuteSink = loopSink
      // CPU profiles are an `attribution` artifact (spec §8): below it nothing
      // is constructed, so the sampler is never armed and its keep-clear timer
      // never exists. The cost of the drain lands on the minute record through
      // `noteProfilerCost`, next to everything else this process spends on
      // measuring itself.
      const capture = atLeast('attribution')
        ? createProfileCapture({
            component: 'server',
            level: loopProfileLevel,
            dir: perfDir,
            onKeepClearCost: (ms) => loopAccounting?.noteProfilerCost(ms),
          })
        : undefined
      loopProfileCapture = capture
      // POD-7037: the stall early warning — immediate alerts, an hourly digest
      // by definition name, and the post-deploy comparison with the previous
      // build. It reads what the per-stall record already measures, so it lives
      // at the same level.
      const stallWatch: StallWatch | undefined = atLeast('attribution')
        ? createStallWatch({
            build: appVersion,
            log: loopLog,
            summaryPath: join(perfDir, 'server-stall-builds.json'),
          })
        : undefined
      const profileStallMs = resolveProfileStallMs()
      // POD-3834: a stall no longer arms a profile by itself unless this install
      // asked it to. Arming is permanent — Bun's sampler has no stop — so the
      // automatic path bought this server a measured 4.05 percent of wall for
      // stalls nobody was reading. `podium perf profile server` still arms one.
      const profileOnStall = resolveProfileOnStall()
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
            loopLog.warn('loop profile captured', {
              path: result.path,
              trigger,
              seconds,
              traceCount: result.traceCount,
              bytes: result.bytes,
            })
          })
          .catch((err: unknown) => {
            loopLog.warn('loop profile capture failed', {
              trigger,
              reason: err instanceof Error ? err.message : String(err),
            })
          })
      }
      loopAccounting = startLoopAccounting({
        component: 'server',
        level: loopProfileLevel,
        sink: loopSink,
        // The per-stall record is an ATTRIBUTION-level artifact. At `accounting`
        // the minute record already carries the stall count, max and
        // percentiles, and a per-stall line would write the same event a second
        // time in a shape nothing aggregates (POD-1932 is that mistake once
        // already).
        ...(atLeast('attribution')
          ? {
              // The sole record of a server stall — the probe reports here and
              // logs nothing itself, so every field lands on one queryable
              // record (POD-1932).
              onLongTick: (stall) => {
                const mu = process.memoryUsage()
                // The stall reporter could name the COST but never the CAUSE; the
                // tRPC and phase counters could not fill the gap because the work
                // is not on either path. The top statements are that missing name.
                const sql = formatTopQueries()
                // ...and the work that runs NO statement, which is most of what is
                // left. `taskCoverage` is reported next to it on purpose: the top
                // tasks are only worth reading against how much of the tick they
                // actually cover, or the largest named thing gets mistaken for the
                // cause again.
                const tasks = formatTopTasks()
                const taskCoverage = taskAttributionCoverage(stall.durationMs)
                stallWatch?.noteStall(stall.durationMs, queryAttributionSnapshot())
                loopLog.warn('server event-loop stall', {
                  durationMs: stall.durationMs,
                  heapUsedBytes: mu.heapUsed,
                  rssBytes: mu.rss,
                  // How busy the loop was in the second before the stall — the
                  // number that says whether this was a spike on an idle loop
                  // or one more block on a loop that is saturated anyway.
                  ...(stall.utilizationPct === undefined
                    ? {}
                    : { utilizationPct: stall.utilizationPct }),
                  // Each classification number its own NUMBER field: a query can ask
                  // "which stalls were starved" only if the verdict is a field.
                  ...(stall.classification
                    ? {
                        ownCpuMs: stall.classification.ownCpuMs,
                        runqueueWaitMs: stall.classification.runqueueWaitMs,
                        stallVerdict: stall.classification.verdict,
                      }
                    : {}),
                  ...(sql ? { sql } : {}),
                  ...(tasks ? { tasks, taskCoverage } : {}),
                })
                // A long stall arms a profile AFTER the fact: the stall itself
                // is already over, and every measured incident has had them
                // arrive in bursts, so the next one lands inside the window
                // (spec §8). The rate limiter is what keeps a burst from
                // producing a file per stall.
                if (profileOnStall && stall.durationMs >= profileStallMs) {
                  requestProfile('stall', 10, { stallMs: stall.durationMs })
                }
              },
            }
          : {}),
      })
      if (atLeast('attribution')) {
        // POD-1630: the per-second window that scopes SQL attribution to the
        // stall rather than to all of uptime — the same cadence the daemon's
        // loop-attribution uses, and for the same reason.
        // POD-1931: the SAME question one level out. Query attribution names the
        // statements; this names the SCHEDULED CALLBACKS, which is where the rest
        // of a stall lives — after the query-shaped costs were fixed, the phases
        // and statements together accounted for barely a third of the blocked
        // time. Installed before the subsystems schedule anything, so their timers
        // are wrapped at creation.
        // Hand the seams their target. The recording sites — `recordQuery`,
        // `recordTask`, the tRPC middleware — reach the accounting through a
        // module-level sink rather than a threaded-through handle, so it has to
        // be registered once here. BEFORE `attributeTasks()` below and before any
        // subsystem schedules work, or the first costs of the process go nowhere.
        // REGISTERED, not assigned: `all-in-one` hosts the daemon in this same PID
        // and registers its own handle, and both describe the one loop they share.
        dropLoopAccounting = addLoopAccounting(loopAccounting)
        attributeTasks()
        const attributionWindow = setInterval(() => {
          // The second's executions that read past the heavy-read line, before
          // the window they were recorded in is dropped (POD-7037).
          stallWatch?.noteHeavyReads(drainHeavyStatementReads())
          resetQueryAttribution()
          resetTaskAttribution()
        }, 1000)
        attributionWindow.unref?.()
        const stallWatchTick = setInterval(() => stallWatch?.tick(), 60_000)
        stallWatchTick.unref?.()
        // POD-1653: the window above answers "what stalled this second"; a bench
        // run asks "what ran over the last minute, and WHO issued it". Both
        // retentions already exist (queryAttributionTotals / queryCallerStacks)
        // but nothing could read them out of a live process. SIGUSR2 is that
        // reader — inert below this level, and it only prints.
        process.on('SIGUSR2', () => {
          const out = [...queryAttributionTotals()]
            .sort((a, b) => b[1].count - a[1].count)
            .slice(0, 15)
            .map(([key, c]) => formatQueryCost(key, c))
          loopLog.warn('query totals', { totals: out })
          loopLog.warn('task totals', {
            totals: [...taskAttributionTotals()]
              .sort((a, b) => b[1].wallMs - a[1].wallMs)
              .slice(0, 20)
              .map(
                ([label, c]) =>
                  `${c.count}x/${c.wallMs.toFixed(0)}ms/max${c.maxMs.toFixed(0)} ${label}`,
              ),
          })
          for (const [key, samples] of queryCallerStacks()) {
            loopLog.warn('query caller stacks', {
              query: key,
              samples: samples.slice(0, 3).map((s) => ({ count: s.count, stack: s.stack })),
            })
          }
          // ...and a CPU profile, which is the half of this the totals above
          // cannot give: they name what ran through a seam, the profile names
          // what ran through none. `podium perf profile server` leaves the
          // duration in the request file; a signal sent by hand gets 10 s.
          requestProfile('signal', takeProfileRequest(perfDir))
        })
      }
    }
    const healthStarted = performance.now()
    // Resolving update targets, the reconciler's boot sweep, the delayed
    // refresh and the lake conversion are background work: the worker's.
    void (live?.resolveTargetsOnBoot() ?? Promise.resolve()).then(async () => {
      targetsResolvedOnBoot = true
      bootStage('health exposed', healthStarted)
      // Only files older than a day are a crashed put's: another process on this
      // state directory may be in the middle of a put that started before this
      // boot. A failed or stopped pass leaves the rest for the next start.
      if (!recoveryOnly && runs.worker) {
        started.add('worker.tempFileSweep')
        const sweepStarted = performance.now()
        tempSweepWork = fileStorage
          .removeLeftoverTempFiles({ signal: tempSweepAbort.signal })
          .then((removed) => {
            log.info('swept temp files left by interrupted file writes', {
              removed,
              durationMs: Math.round(performance.now() - sweepStarted),
              ...(tempSweepAbort.signal.aborted ? { stopped: true } : {}),
            })
          })
          .catch((err) => {
            if (!tempSweepAbort.signal.aborted) log.warn('leftover temp file sweep failed', { err })
          })
      }
      // Health cannot wait for tens of GB of cold history. A failed pass keeps
      // its sources and no done marker; reads work and the next boot retries.
      installation?.startLakeConversion()
      // Connect advertises where this server's HTTP app is reached: the api's.
      installation?.startServing()
      // The local programs' control socket (POD-4640), on behalf of the HTTP app.
      if (memberInvites) {
        await installation?.openControlSocket({
          port: server.port as number,
          memberInvites,
          versionDiagnostics,
        })
      }
      // A SELF-HOSTED SERVER IS UP ONCE ITS MACHINE CHILD IS (POD-8168): it said `ready` with its
      // workspace live and its listener bound. Until then `/ready` says `machine-child`.
      const machineChildWait = performance.now()
      await children.machineChildFirstReady()
      if (children.machineChildComponent()) bootStage('machine child ready', machineChildWait)
      resolve({
        port: server.port,
        syncWorker: () => syncWorker,
        instanceId,
        // The permanent compositions, for an in-process caller (a test, the CLI's all-in-one).
        get registry(): SessionRegistry {
          if (!machine) throw new Error('this process holds no permanent live composition')
          return machine.registry
        },
        get identity(): WorkspaceIdentity {
          if (!api) throw new Error('this process holds no permanent workspace')
          return api.identity.workspace
        },
        ...(permanent ? { permanent } : {}),
        database,
        ...(machineQueryPipe ? { machineQueryPipe } : {}),
        hosts: { data: dataHost, ...(liveHost ? { live: liveHost } : {}) },
        processStateSizes: () => processStateSizes(),
        capabilities,
        ...(installation?.signInCarryOver ? { signInCarryOver: installation.signInCarryOver } : {}),
        recoveryOnly,
        roles,
        started: () => started,
        ...(loopAccounting ? { loopAccounting } : {}),
        ...(children.syncChildHandle() ? { syncChild: children.syncChildHandle() } : {}),
        ...(children.machineChildHandle() ? { machineChild: children.machineChildHandle() } : {}),
        jobs: () => ({
          runners: jobRunners.map((runner) => runner.diagnostics()),
          ...(children.backgroundWorker() ? { backgroundWorker: children.backgroundWorker() } : {}),
        }),
        // Deterministic fast shutdown (POD-611): terminate WS intake, persist
        // state unconditionally, THEN force-close lingering http sockets —
        // see closeServerFast for the full ordering rationale. Step order
        // below matters: sync/outbox loops stop before the store closes (a
        // late write against a closed DB would throw), dirty activity
        // timestamps flush while the DB is open, machine.registry.dispose() stops the
        // periodic flush timer, and only then does the store close.
        close: async () =>
          await closeServerFast({
            onStopping: processReadiness.stop,
            // Only intake stops here: this step is raced against a short grace, and the drain
            // below must finish before the database closes.
            closeWebSockets: async () => {
              acceptingRequests = false
              // The client legs first (the Sync child's, POD-7767).
              children.syncPipe?.closeAll(CHILD_PIPE_GOING_AWAY_CLOSE)
              children.machinePipe?.closeAll(CHILD_PIPE_GOING_AWAY_CLOSE)
            },
            finishRequests: async () => {
              if (apiStopGrace === 0 || requestsInFlight.size === 0) return
              const waiting = requestsInFlight.size
              const left = await requestsInFlight.finished(apiStopGrace)
              log.info('stopping: requests in flight finished', {
                waiting,
                cut: left,
                graceMs: apiStopGrace,
              })
            },
            drainStore: async (persist) => {
              // Background jobs first (POD-7291): the runners hand back what they hold and the
              // child stops, while the store still takes their writes.
              jobsClosing = true
              children.stopStarting()
              await jobsStarting
              await Promise.all([
                ...jobRunners.map((runner) => runner.close(workerStopGrace)),
                children.close(),
              ])
              // THE DRAIN (design point 16): every live workspace closes, 8 at a time, while the
              // database is open; its sockets then close with 4503 workspace_moved.
              await liveHost?.close()
              await ws?.close()
              // A timer pass keeps its original executor context: awaiting it
              // inside persistence cannot grant it shutdown admission. Stop and
              // join it BEFORE the database close marks the scheduler as draining.
              tempSweepAbort.abort()
              await tempSweepWork
              await scrape?.stop(true)
              await database.close(persist)
            },
            server,
            persist: [
              ...(live?.persist ?? []),
              ...(installation?.persist ?? []),
              [
                'syncWorker.close',
                async () => {
                  syncWorkerClosing = true
                  await syncWorkerStarting
                  await syncWorker?.close()
                },
              ],
              // Stop the sample/probe timers and release the minute file's fd.
              // The records are already on disk — the sink writes synchronously
              // — so this closes a descriptor rather than draining anything.
              [
                'loopAccounting.stop',
                () => {
                  runtimeHealth.close()
                  loopAccounting?.stop()
                  loopProfileCapture?.stop()
                  // Unregister with it — and only THIS handle: a stopped handle
                  // still accepts costs into a ring nothing will ever flush, and
                  // on a process that restarts the server in-process those would
                  // be billed to the run that ended. A co-hosted daemon's handle
                  // is not ours to drop.
                  dropLoopAccounting?.()
                  dropLoopAccounting = undefined
                  loopMinuteSink?.close()
                },
              ],
              // This workspace's own steps, in their order: the operation timers, the
              // registry, then the data composition (live-composition.ts).
              // NO 'store.close' STEP HERE. `drainStore` above already IS
              // api.store.close(persist) -- it runs this whole list from inside the
              // close it is performing. dev/mw had no drainStore and closed the
              // store as the last persist step, which was right on its base;
              // this epic moved that responsibility into drainStore so the
              // persist work happens while the database is still open. The merge
              // kept BOTH, so the last step re-entered the close it was running
              // inside, and awaited a drain that could not finish. That was the
              // shutdown hang: handle.close() never resolved.
              // The live compositions closed in the drain above; the data compositions release
              // their stores here.
              [
                'hosts.close',
                async () => {
                  stopFollowingSuspensions()
                  await liveHost?.close()
                  await dataHost.close()
                },
              ],
              // Every workspace's last activity line (POD-8104), once nothing works for any.
              [
                'workspaceActivity.close',
                () => {
                  detachActivityProbe()
                  closeWorkspaceActivity()
                },
              ],
              // The process's log writers, once no registry writes to them (POD-8148).
              ['processLogs.close', () => serverProcess.logWriters.close()],
              // After the registry deleted this process's rows of `machine_links` (POD-8030).
              ['machineQueryPipe.close', async () => await machineQueryPipe?.pipe.close()],
            ],
          }),
      })
    })
  }
  return new Promise<ServerHandle>((resolve, reject) => {
    void listen(resolve, reject).catch(reject)
  })
}
