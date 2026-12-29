import type { agentLaunchCommand, HarnessLogin } from '@podium/harness'
import type { AgentKind, MachineId, SessionId, UsageBucketWire } from '@podium/model'
import type { DurableBackend, DurableProcess } from '@podium/process/durable'
import type { ServerStartReport, ServerTransferServingProof } from '@podium/protocol'
import type { ControlMessage, DaemonMessage } from '@podium/protocol/daemon'
import type { ProvisionedAccountHome } from '../account-home'
import type { AgentRelayHub } from '../agent-relay'
import type { AgentStateOwner } from '../agent-state'
import type { BindingStore } from '../binding-store'
import type { BrowserOpenManager } from '../browser-open'
import type { DaemonReportKinds } from '../db'
import type { DesktopManager } from '../desktop/manager'
import type { DaemonHarnessRuntime } from '../harness-runtime.js'
import type { HeldSessions } from '../held-sessions'
import type { HarnessUpdater } from '../installs/updater'
import type { MachineCommandRunner } from '../machine-commands/runner'
import type { MachineQueryRunner } from '../machine-queries/runner'
import type { MachineReportSender } from '../machine-reports/sender'
import type { OutputScheduler } from '../output-scheduler'
import type { PortableStateFence } from '../portable-state-fence'
import type { DaemonMachineRuntime } from '../runtime/machine-runtime'
import type { OpencodeClientTerminals } from '../runtime/opencode-attach'
import type { ScopeMonitor } from '../runtime/scope-monitor'
import type { ServerReapIo } from '../runtime/server-reap'
import type { SessionRegistry } from '../session/registry'
import type { SessionBinding } from '../session-binding'
import type { SessionObservers } from '../session-observers'
import type { DiscoveryWorkerClient } from '../worker-client'
import type { SessionCwdTracker } from '../worktree-resolve'

/** What holds the agent's PTY across daemon restarts: our own podium-host, or
 *  `none` = no durable host (every spawn refuses, POD-4617). Canonical definition lives in
 *  `@podium/process/durable`; re-exported here so existing
 *  `./control/context` importers keep working. */
export type { DurableBackend } from '@podium/process/durable'

/**
 * Everything a control-frame handler may touch, made explicit (#195). One
 * context object per daemon, built by startDaemon and handed to every handler —
 * replacing the former 2k-line closure where every handler reached into the
 * same lexical scope. Fields are grouped by which module owns the state.
 */
export interface DaemonContext {
  // -- wire ------------------------------------------------------------------
  /** Send a frame to the server. Ordinary frames drop while disconnected; queue
   *  abandonment is durably replayed until acknowledged. */
  send(msg: DaemonMessage): void
  /** Retire one durable queue-abandonment report after the server acknowledges
   *  that its terminal receipt correction committed. */
  acknowledgeQueueDrainReport(reportId: string): void
  /** Retire a retained coarse event after the server's durable commit. */
  acknowledgeRuntimeEvent(deliveryId: string): void
  /**
   * The live server link accepted terminal.picture.v1 (POD-4912): binds may say
   * `pictures`, picture items flow, and a redraw is a picture request. Absent
   * (hand-built contexts) or false: the older server's redraw branches.
   */
  picturesAccepted?(): boolean

  // -- configuration ---------------------------------------------------------
  /** The machine identity this daemon registers as (inventory reports carry it). */
  machineId: MachineId
  /** Selected Podium instance that owns every runtime/session in this daemon. */
  instanceId: string
  /** Immutable UUID stamped into every process owned by this daemon. */
  instanceUuid: string
  durableLabelFor(sessionId: SessionId): string
  backend: DurableBackend
  /** The one object every durable-host call goes through (SPEC-6); absent when
   *  `backend` is `none`. Contexts built by hand may omit it and get one derived
   *  from `backend` (see `durableProcessFor`). */
  durable?: DurableProcess
  /** Legacy pure argv builder retained as a test seam. Production launches through harnessRuntime. */
  launch: typeof agentLaunchCommand
  /** Generation-bound executable inventory and launch service. */
  harnessRuntime?: DaemonHarnessRuntime
  /** Update checks, pause and go back for Podium-installed harnesses (managed installs §5.5). */
  harnessUpdater?: HarnessUpdater
  harnessInstalls?: import('../installs/service').HarnessInstalls
  /**
   * Where each inventory probe sets its result: the `machineInventory` and
   * `machineHarnessDescriptors` reports (POD-8005). Absent in hand-built contexts: a probe then
   * reports nothing.
   */
  refreshCheckouts?: () => Promise<boolean>
  inventoryValues?: import('./inventory').InventoryReports
  machineModels?: import('../machine-models').MachineModels
  /** Where per-session hook settings files are written. */
  settingsDir: string
  /** Discovery homeDir override (tests / isolated HOME); undefined = real home. */
  homeDir: string | undefined
  /** Separately provisioned native-account HOME. Ambient/default HOME is never
   * sufficient for tool-less repair execution. */
  accountHome?: ProvisionedAccountHome
  /** The same per-harness login fact published in machine inventory. */
  harnessLoginState(agentKind: AgentKind): HarnessLogin['state'] | undefined

  // -- per-session runtime state ---------------------------------------------
  /**
   * ONE object per session (POD-4434): its durable label(s), its Terminal if
   * any, its screen and its replay cursor. Replaces the
   * per-session maps this context used to carry (bridges, durableLabels,
   * pendingResizes, the screen registry). The durable door (`durable` above)
   * stays separate: it is the machine-wide way to REACH a process, while a
   * Session is what OWNS one.
   */
  sessions: SessionRegistry
  /** Coalesced, prioritized PTY frame relay. */
  outputScheduler: OutputScheduler
  /**
   * Client terminals for server-family sessions (POD-2059), when this daemon
   * hosts any.
   *
   * ON THE CONTEXT rather than reachable only through the opencode host, because
   * what drives it is not about opencode: `sessionPriority` is the viewer signal
   * its idle clock runs on, and the daemon's hibernation decider (POD-7681)
   * closes and reclaims through it. A handler that had to reach through a
   * driver's private deps to answer a machine-wide frame would be the wrong shape.
   */
  clientTerminals?: OpencodeClientTerminals
  /**
   * The machine's cgroup observer (POD-2413) — per-session memory, tasks and
   * the kernel's OOM-kill counter.
   *
   * ON THE CONTEXT for the same reason `clientTerminals` is: it is machine-wide
   * rather than any one driver's, and the terminal driver's host port reads it
   * through here exactly as the three server hosts read it directly.
   */
  scopeMonitor?: ScopeMonitor
  /** Agent-state trackers, transcript tails, per-harness observers. */
  observers: SessionObservers
  /** The one per-machine runtime. Family registries are private mechanisms
   * behind this root; handlers never walk them independently. Optional only
   * during bootstrap while the driver host ports close their wiring cycle. */
  agentRuntime?: DaemonMachineRuntime
  /** Resolves hook cwds to worktree roots; cleared on session exit. */
  sessionCwdTracker: SessionCwdTracker
  /** Bounds the reattach spawn fan-out (REATTACH_CONCURRENCY). */
  reattachGate<T>(fn: () => Promise<T>): Promise<T>
  /** Paces transcript reseeds independently of immediate bridge wiring. */
  tailSeedGate(fn: () => Promise<void>, priority?: number): Promise<void>

  // -- services --------------------------------------------------------------
  /** Stable instance-scoped Codex hook endpoint; absent on Windows. */
  hookSocketPath: string | undefined
  /** Durable per-machine SessionBinding and append-only alias history. */
  bindingStore: BindingStore
  /**
   * Each session's credential, in memory only (credential management §8), and
   * the secret-free marker that a restarted daemon must wait for it. Every
   * process start for a session applies it from here (`control/access.ts`).
   */
  access: import('./access').SessionAccessStore
  /**
   * Podium's harness homes on this machine (credential management §10): one
   * directory per credential and harness. A session whose access names one
   * runs in it. Absent in hand-built contexts: then no home exists, and a
   * session that names one is refused.
   */
  homes?: import('../homes/registry').HomeRegistry
  /**
   * The Podium home of each harness (managed installs §4.3): made, filled and
   * linked from when a managed install appears; filled again on request.
   */
  podiumHomes?: import('../homes/podium-home').PodiumHomes
  /** Codex's trust for Podium's launch-flag hooks in Podium homes (§10). */
  codexHookTrust?: import('../homes/codex-hook-trust').CodexHookTrust
  /**
   * Which installation each session's harness process runs, as rows in the
   * install ledger (managed installs §6.2): written at every process start,
   * removed when the session's processes stop, read on reattach after a
   * restart. Absent in hand-built contexts: nothing is recorded, and a
   * reattach rebuilds from the current inventory.
   */
  sessionInstalls?: import('../session-installs').SessionInstallRecords
  /** Canonical lifecycle API; handlers never reconstruct binding mutations. */
  sessionBinding: SessionBinding
  /** Hook-ingest endpoint for a session (instrumentation URLs). */
  hookEndpointFor(sessionId: SessionId): string
  /** Agent-relay loopback endpoint for a session (agent env). */
  agentRelayEndpointFor(sessionId: SessionId): string
  agentRelayHub: AgentRelayHub
  /** Expiring, redirect-bound browser-open callback capabilities. */
  browserOpen: BrowserOpenManager
  /** Concertmaster desktops (POD-7526); absent in hand-built test contexts. */
  desktops?: DesktopManager
  /** Runs /proc walks + discovery scans off the interactive loop. */
  workerClient: DiscoveryWorkerClient
  /** Each Podium home's quota, tagged with its home id (credential management §10). */
  homeQuota?: (refresh: boolean) => Promise<import('@podium/model').AgentQuotaWire[]>
  quotaReporting?: Pick<import('../quota-reporting').MachineQuotaReporting, 'sample'>
  /** Per-agent plan-quota reader (TTL-cached). */
  quotaFetcher: {
    getAgentQuota(refresh?: boolean): Promise<import('@podium/model').AgentQuotaWire[]>
  }
  /** Usage-scan memo (mutable box — handlers replace the value). `sources` is
   *  the per-file half of the same walk, which the server folds into per-task
   *  cost; `cache` is the incremental cursor set the next walk resumes from. */
  usageMemo: {
    value?: {
      atMs: number
      sinceMs: number
      buckets: UsageBucketWire[]
      sources: import('@podium/model').UsageSourceWire[]
    }
    cache?: import('@podium/harness/inventory').UsageScanCache
  }

  /** Process-wide admission/drain fence for daemon-owned portable-state mutations. */
  portableStateFence: PortableStateFence
  /** Machine commands (POD-7688): stored, run once and reported from the daemon database. */
  machineCommands?: MachineCommandRunner
  /** Machine queries (POD-8022): answered from memory only, never stored. */
  machineQueries: MachineQueryRunner
  /** The one owner of each session's agent state (POD-7682), over the daemon database. */
  agentState?: AgentStateOwner
  /** The one sender of machine reports (POD-7725): takes the server's answers. */
  machineReports?: MachineReportSender
  /** The installed harness versions, saved until confirmed (POD-8006). */
  machineHarnessVersionReport?: import('../harness-version-reporting').HarnessVersionReports
  /** Machine warnings, saved until confirmed (POD-8006). */
  machineDiagnosticReport?: Pick<DaemonReportKinds['machineDiagnostic'], 'set'>
  /** The harness's sign-in reading, saved until confirmed (POD-8003). */
  sessionAuthReport?: DaemonReportKinds['sessionAuth']
  /** The sessions this daemon holds, over the daemon database (POD-7684). */
  heldSessions?: HeldSessions
  /** The daemon's hibernation decider (POD-7681): typing, viewers and parks. */
  hibernation?: import('../hibernation').Hibernation
  /** The keeper of each session's terminal activity (POD-7679): input, output, active, busy. */
  activity?: import('../session-activity').SessionActivityKeeper
  /** A `session.run` command's server call for its secret and instructions (POD-7680). */
  sessionStartMaterial?: import('../runtime/session-start-material').SessionStartMaterialClient
  /** The relayed ChatGPT sign-in returns that wait for the server's acknowledgement (POD-8189). */
  chatgptCallbacks?: import('../machine-commands/chatgpt-listen').ChatgptCallbackRelay
  /** The history backfill's server calls (POD-9060): an upload token, a list, a result. */
  chatHistoryCalls?: import('../chat-history/calls').ChatHistoryCalls
  /** A cloud sandbox's git calls to the server (POD-9341). */
  sandboxGitCalls?: import('../sandbox-git/calls').SandboxGitCalls

  /**
   * Imports a server move's workspace package into a candidate state folder inside the move's
   * stage (POD-9043): the server's `importServerMove`
   * (`apps/server/src/modules/server-transfer/target-import.ts`), injected at the entry points.
   * The data keys are SECRET: never logged, never written anywhere but the candidate database.
   */
  importServerMove?: (input: {
    candidateDir: string
    packageDir: string
    sourceMachineId: string
    targetMachineId: string
    transferId: string
    vaultKeyFile: string
    vaultDataKey: Buffer | null
    installVaultDataKey: Buffer | null
    progress?: () => void
  }) => Promise<{ feedId: string; feedEpoch: string; schemaVersion: string }>
  /** Start the promoted server; settles once it serves or failed, however long that takes. */
  restartAfterTransfer?: (
    expected: ServerTransferServingProof,
    report: (start: ServerStartReport) => void,
  ) => Promise<ServerTransferServingProof> | ServerTransferServingProof
  /** Retires the target daemon only after promoted proof is acknowledged. */
  retireAfterTransfer?: () => void | Promise<void>
  /** Test-only: how long a validate or a promote waits for its work before it answers. */
  serverTransferAnswerWaitMs?: number
  /** Test-only injected process-death boundary; production leaves this absent. */
  serverTransferCrashPoint?: (
    point: import('../server-transfer').ServerTransferCrashPoint,
  ) => void | Promise<void>
  /** Test-only injected server-child reaper I/O; production uses real process/scope probes. */
  serverReapIo?: ServerReapIo

  /**
   * TOPIC DEMAND (ADR 7 Amendment 2 D22): the one watch registry, kind → start
   * and stop. The `topicWatch` handler is the only caller of `apply`.
   */
  topicWatches: import('../topics/watch-registry').TopicWatchRegistry

  /**
   * SETTINGS HELD BY THE DAEMON (POD-7689). Features register their key's handler here, or read
   * a value with `currentSetting`. The daemon always provides it since POD-7687 (its database is
   * always open); optional only for contexts built by tests.
   */
  machineSettings?: import('../settings').DaemonSettings

  /** Server-move endpoint handoff is owned by the reconnecting transport. */
  probeServerTransferCandidate(input: {
    transferId: string
    manifestDigest?: string
    publicUrl: string
    reachabilityToken: string
    /** A move to a machine: the machine the candidate must be. */
    targetMachineId?: MachineId
    /** A move to Podium Cloud (POD-9041), once known: the hosted workspace. */
    workspaceId?: string
  }): Promise<void>
  quiesceServerEndpoint(transferId: string): void
  resumeServerEndpoint(transferId: string): void
  /**
   * The server URL this daemon committed to and has not yet connected to (POD-8122), or
   * undefined. A resume in that window must not undo the commit: it is answered "already
   * committed", and the old server reads that as "this machine left".
   */
  committedServerEndpoint(): string | undefined
  prepareServerEndpointCommit(
    transferId: string,
    publicUrl: string,
    workspaceId?: string,
  ): Promise<string>
  activateServerEndpoint(transferId: string): void

  /** Server-granted convergence is wired by the production composition root. */
  applyUpdateGrant: (
    grant: Extract<ControlMessage, { type: 'updateGrant' }>,
  ) => void | Promise<void>
}

/** The frame-handler registry shape: one handler per control-frame type,
 *  exhaustiveness-checked over the ControlMessage union. */
export type ControlHandlers = {
  [K in ControlMessage['type']]: (
    ctx: DaemonContext,
    msg: Extract<ControlMessage, { type: K }>,
  ) => void
}
