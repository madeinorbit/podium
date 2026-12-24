import type { agentLaunchCommand } from '@podium/harness'
import type { MachineId } from '@podium/model'
import type { DurableProcess } from '@podium/process/durable'
import type { ServerStartReport, ServerTransferServingProof } from '@podium/protocol'
import type { DurableBackend } from './control/context'
import type { DiscoveryWorkerClient } from './worker-client'

export interface DaemonDiscoveryOptions {
  /** Disable unsolicited cached/background conversation pushes. */
  background?: boolean
  /** Defaults to the selected instance state root/discovery.db. */
  cachePath?: string
  /** Test hook / isolated HOME for discovery. */
  homeDir?: string
  /** Background quick-scan interval. Defaults to 15s. */
  scanIntervalMs?: number
}

export interface ReconnectTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface DaemonMetricsOptions {
  /** Disable the periodic hostMetrics push entirely. */
  background?: boolean
  /** Sample/push cadence. Defaults to 5s. */
  intervalMs?: number
}

export interface DaemonHooksOptions {
  /** Ingest port. Fixed by default; 0 = ephemeral (tests). */
  port?: number
  /** Per-session hook settings directory. */
  settingsDir?: string
  /** Stable Codex hook socket. Defaults in the instance runtime dir on POSIX. */
  socketPath?: string
  /** Legacy receipt-directory migration override. No new receipts are written here. */
  receiptDir?: string
}

export interface DaemonOptions {
  serverUrl: string
  /** Immutable hosted workspace target; omitted for self-hosted servers. */
  workspaceId?: string
  /** @deprecated Terminal creation now installs required instrumentation. */
  installCodexHooks?: boolean
  /** @deprecated Terminal creation now installs required instrumentation. */
  installGrokHooks?: boolean
  /** Explicit stage-one bearer credential for existing enrollments. New enrollment uses the supervisor key. */
  machineToken?: string
  /**
   * The daemon runs in the server's own process (an all-in-one `podium`, POD-8168): it still
   * links over `/daemon` like any daemon, but its log records are already on this machine's disk.
   */
  inServerProcess?: boolean
  /** One-time `pairCode` credential for a new remote daemon. */
  pairCode?: string
  name?: string
  onBlocked?: (info: { type: string; reason: string }) => void
  /** Publish startup migrations only after the server admits this daemon. */
  onAdmitted?: () => void
  identityDir?: string
  /** Where Podium's harness homes live (credential management §10); default
   *  `<stateDir>/homes`. Tests point it at a scratch directory. */
  homesDir?: string
  /** Where Podium's managed harness releases and the install ledger live
   *  (managed installs §5.2); default `<stateDir>/harnesses`. Tests point it
   *  at a scratch directory. */
  harnessesDir?: string
  /** Background update checks for Podium-installed harnesses (managed installs
   *  §5.5). Default on wherever the daemon probes a real inventory; `false`
   *  turns the schedule off (Check now still works). */
  harnessUpdates?: boolean
  /** Parent supplied the credential; daemon must never persist or rotate it. */
  identityReadOnly?: boolean
  machineId?: MachineId
  launch?: typeof agentLaunchCommand
  backend?: DurableBackend
  /**
   * Test seam: a caller-built terminal DurableProcess, used instead of the one
   * `backend` selects. Production never sets it; suites that drive fixtures on
   * a direct pty inject `directPtyDurableForTests()` here, because a daemon
   * with no durable process refuses every spawn (POD-4617).
   */
  durable?: DurableProcess
  discovery?: DaemonDiscoveryOptions
  metrics?: DaemonMetricsOptions
  /** Test seam: how often quarantined bindings are cleaned up (POD-7673; default 15 s). */
  bindingReapIntervalMs?: number
  hooks?: DaemonHooksOptions
  agentRelay?: { port?: number }
  workerClient?: DiscoveryWorkerClient
  reconnectTimers?: ReconnectTimers
  /** Test/embedding seam; production derives its checkout from the loaded source module. */
  sourceRoot?: string
  /**
   * Does stopping this daemon also stop the coordinating server? True only for
   * the in-process all-in-one, where they are one PID — set by the composition
   * root, which is the only place that knows (`apps/cli`,
   * `daemonOptionsForPlan`). Read by {@link refuseConvergence}: such a daemon
   * refuses updates rather than exiting into a server nothing restarts
   * (POD-2210).
   */
  exitStopsServer?: boolean
  /** Test/embedding seam; production exits so the process manager restarts the
   *  daemon — unless nothing would restart it, see {@link exitStopsServer}. */
  restartAfterUpdate?: () => void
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
  /** Retires the retained daemon after a durable promoted-proof acknowledgement. */
  retireAfterTransfer?: () => void | Promise<void>
}
