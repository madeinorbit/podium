/**
 * Process-driving loop for the thin parent: spawn children from the install
 * path, restart on crash, park on refusal, run self-handover, roll back when
 * allowed. [POD-2505]
 *
 * THREE INVARIANTS THIS FILE EXISTS TO HOLD, each of which was broken in the
 * first cut and is now pinned by a real-process test:
 *
 *  1. NO ORPHANS, EVER, INCLUDING DURING BOOT. Termination signals are handled
 *     from before the first child is spawned until after the last one is reaped.
 *     The default terminate action cannot run `stopChildren()`. A parent killed
 *     before installing its real handler cannot reap anything; server and daemon
 *     are re-parented to init, still holding the port and the SQLite file.
 *  2. THE OLD PARENT OWNS THE EXIT DECISION. The successor never reclaims its
 *     predecessor. This parent spawns the successor, watches it over HTTP, and
 *     exits only once the successor is serving the new version with its daemon
 *     connected. If the successor never gets there, this parent kills it and
 *     takes supervision back — restoring the `.old` bundle first when decision 4
 *     allows it, because the children would otherwise come back on the very
 *     release that just failed to boot. See `abortHandover`.
 *  3. THE SUPERVISION LOOP HOLDS THE PROCESS OPEN. The tick is NOT `unref`'d.
 *     An unref'd interval plus signal listeners does not keep Bun alive, so the
 *     parent drained and exited the moment its last child died — which is
 *     precisely the crash the backoff ladder and the rollback exist for.
 */
import type { ServerStartReport } from '@podium/protocol'
import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { createLogger } from '@podium/logger'
import {
  forgetConfig,
  LOGGING_MODE_ENV,
  loadConfig,
  resolveInstallDir,
  resolveLoggingMode,
  stateDir,
} from './config'
import { readDaemonHealth } from './daemon-health'
import {
  attachChildChannel,
  type ChildChannel,
  type ChildLifecycleReport,
  NODE_CHANNEL_FD_ENV,
  type ParentIdentity,
  RECOVERY_ONLY,
} from './lifecycle-channel'
import { PARENT_GENERATION_ENV } from './machine-supervisor'
import {
  type AppliedUpdateMigration,
  MACHINE_UPDATE_GRANT_ENV,
  readAppliedUpdateMigrations,
  readMachineUpdateJournal,
  readRecordedUpdateMigrations,
} from './machine-update'
import { type MovedNoticeServer, serveMovedNotice } from './moved-notice'
import {
  clearParentRequest,
  PARENT_HANDOVER_SIGNAL,
  ParentRequest,
  type ParentResult,
  parentOutcomePath,
  readParentRequest,
  writeParentOutcome,
  writeParentResult,
} from './parent-control'
import {
  applyChildExit,
  applyChildRunning,
  beginHandoverOutgoing,
  CHILD_START_ORDER,
  clearPostUpdate,
  componentsProjection,
  type DaemonHandoverHealthProbe,
  emptyParentSnapshot,
  type HandoverHealthProbe,
  isDaemonHandoverHealthy,
  isHandoverHealthy,
  isPostUpdateCrashLoop,
  isSuccessorObservedHealthy,
  markPostUpdate,
  markRollbackUnavailable,
  type OwnStackVerdict,
  type ParentSnapshot,
  proveOwnStack,
  rollbackDecision,
  type SpawnShapeFault,
  type SupervisedChild,
  spawnShapeFault,
  type WatchdogAdvance,
  watchdogPetDecision,
} from './parent-supervisor'
import { type ParentUpdateSwapResult, parseUpdateTarget } from './parent-update-swap'
import { liveRecord, logDir } from './run-registry'
import { sdNotify, watchdogPetIntervalMs } from './sd-notify'
import {
  confirmSetupEnrollment,
  prepareSetupEnrollment,
  signMachineHello,
} from './setup-enrollment'
import { watchSupervisor } from './supervisor'
import {
  describeGateFailure,
  type GateRefusal,
  rollbackRefusalCode,
  type UpdateFailure,
  UpdateGateError,
} from './update-failure'
import { rescueOpencodeStores } from './opencode-store-rescue'
import { oldBundlePath, oldBundlePresent, pruneOldBundle, restoreOldBundle } from './update-install'

const log = createLogger('runtime:parent')

export const PARENT_SUCCESSOR_PID_ENV = 'PODIUM_PARENT_SUCCESSOR_PID'
export const PARENT_HANDOVER_EXPECTED_VERSION_ENV = 'PODIUM_HANDOVER_EXPECTED_VERSION'
/** Absolute predecessor-owned deadline; startup and later recovery share this budget. */
export const PARENT_HANDOVER_DEADLINE_ENV = 'PODIUM_HANDOVER_DEADLINE'
/**
 * THE DEADLINE MOVES WHILE THE BOOT DOES (POD-6618).
 *
 * A first boot after migrations backs the database up, migrates it and catches
 * the issue tree up before it listens; on ludovico that took 77 s of a fixed
 * 90 s budget, the server was ready with 3 s to spare and the daemon never got
 * the chance. So the 90 s is a STALL budget, not a boot budget: every boot step
 * a child reports (`progress`, and its `ready`) restarts it, up to an absolute
 * cap. Both are carried to the successor, which stretches its own gate the same
 * way and writes how far it got into its gate verdict file; the predecessor
 * reads that file and follows. A successor started without the cap is talking
 * to an older predecessor that will not follow, so it does not stretch either.
 */
export const PARENT_HANDOVER_DEADLINE_CAP_ENV = 'PODIUM_HANDOVER_DEADLINE_CAP'
export const PARENT_HANDOVER_STALL_MS_ENV = 'PODIUM_HANDOVER_STALL_MS'
const HANDOVER_HEALTH_TIMEOUT_MS = 90_000
/** Upper bound on a handover however steadily its boot progresses. */
const HANDOVER_MAX_MS = 10 * 60_000
/**
 * How long past its deadline a successor waits to be killed before it concludes that its
 * predecessor is gone. The predecessor notices the deadline within one health probe (2 s) and
 * then needs up to 5 s to stop its successor.
 */
const PREDECESSOR_GONE_AFTER_MS = 30_000
/** How often a server may end before it served until its start counts as failed (POD-9224). */
const FAILED_SERVER_STARTS = 3
/** How long a daemon may take to come back after a rollback before the machine says it did not. */
const ROLLED_BACK_DAEMON_MS = 90_000
export const PARENT_POST_UPDATE_ENV = 'PODIUM_PARENT_POST_UPDATE'
/**
 * Set on a daemon child only when this parent also supervises its sibling
 * server. A daemon-only parent may consume its marker on its own confirmation;
 * an all-in-one parent must wait for the complete server+daemon health gate.
 */
export const PARENT_HAS_SERVER_ENV = 'PODIUM_PARENT_HAS_SERVER'
/**
 * Set on a successor parent. The successor MUST NOT reclaim the pidfile: doing
 * so SIGTERMs its own predecessor, whose shutdown then takes down the healthy
 * children the successor was about to replace. See invariant 2.
 */
export const PARENT_SUCCESSOR_ENV = 'PODIUM_PARENT_SUCCESSOR'
/** Release metadata carried for diagnostics only; never authorizes or blocks rollback. */
export const PARENT_RELEASE_MIGRATIONS_ENV = 'PODIUM_PARENT_RELEASE_MIGRATIONS'

/** Termination signals the parent handles itself, from before the first spawn. */
const TERMINATION_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

export type SpawnChildFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess

export type HealthProbeFn = (port: number) => Promise<HandoverHealthProbe>
/**
 * The daemon-only readiness proof. `own` is the daemon child THIS parent
 * spawned, as it named itself on its private line: the connectivity record is a
 * file two live daemons can both have written, so it is only evidence about our
 * stack when it is addressed by our own child's pid. Omitted by the OUTGOING
 * parent, which has no line to its successor's daemon and judges by
 * `supervisor-ready.json` instead.
 */
export type DaemonHealthProbeFn = (own?: { pid: number }) => Promise<DaemonHandoverHealthProbe>
export type ServerReadyProbeFn = (port: number) => Promise<boolean>
/**
 * Whether the new version has shown that it can reach its server. Closed, it says what the
 * link met: a refusal is a verdict, anything else is "not yet".
 */
export type DaemonStartGate = { open: true } | { open: false; refused?: string; waiting?: string }

export interface ParentProcessDeps {
  installDir?: string
  /** Boot-captured supervisor identity, required by the machine updater. */
  runningIdentity?: { version: string; digest?: string }
  /**
   * This incarnation's number (POD-3752), claimed by the composition root. Only
   * this process knows it for certain, so the successor is TOLD its own rather
   * than left to work it out from a file two live parents share.
   */
  supervisorGeneration?: number
  /**
   * Where `run/` lives. Distinct from `installDir`: a rollback RENAMES the
   * install directory, so the control files must not be inside it. Defaults to
   * this instance's state dir.
   */
  stateDir?: string
  /** Override the install binary used for children AND successor parents. */
  installBinary?: string
  port: number
  /** Which OS children to supervise. Default: server then daemon. */
  children?: readonly SupervisedChild[]
  /** A promoted target retains its remote recovery daemon until explicit acknowledgement. */
  daemonLocal?: boolean
  /** Refresh parent-owned assignment/endpoint before changed children are spawned. */
  onTopology?: (children: readonly SupervisedChild[]) => void
  onEnrollment?: (confirmed: boolean) => void
  /**
   * Who this parent is, sent to every child the moment it is spawned
   * (POD-3761). Evaluated per spawn so a topology change reaches the next
   * child. The generation is {@link supervisorGeneration}; a caller need not
   * repeat it here.
   */
  identity?: () => Partial<ParentIdentity>
  env?: NodeJS.ProcessEnv
  spawn?: SpawnChildFn
  /**
   * Test seam for the host OS; production reads `process.platform`. It decides
   * whether a supervised child is spawned detached ({@link detachSupervisedChild})
   * AND how the health gate grades that shape ({@link spawnShapeFault}). A
   * Windows-only spawn shape is otherwise unassertable from the POSIX hosts this
   * suite runs on, and an attached spawn on Windows fails silently — no
   * disconnect, no heartbeat — so a test that only watched for the signal could
   * not tell it from a correct one.
   */
  platform?: string
  /** Probe used for boot readiness and handover health (disposition 24). */
  probeHealth?: HealthProbeFn
  /** Recovery-compatible GET /health probe used during server-role promotion. */
  probeServerReady?: ServerReadyProbeFn
  /** Daemon-only readiness proof from the remote connection + boot reconciliation record. */
  probeDaemonHealth?: DaemonHealthProbeFn
  /**
   * MAY A SUCCESSOR ON A MACHINE WITHOUT A SERVER START ITS DAEMON YET (POD-9188)? Asked in a
   * handover only, until it opens; an ordinary boot never waits. See `holdDaemon`.
   */
  daemonStartGate?: () => DaemonStartGate
  /**
   * Consume a daemon's exact pending grant only after the complete parent health
   * gate has passed. Wired by the composition root; absent for daemon-only tests.
   */
  finalizePendingGrant?: (expectedVersion: string) => void
  /** Whether the release carried migrations; diagnostic metadata only. */
  releaseHadMigrations?: boolean
  /** The grant that installed the supervised bundle, not a later queued grant. */
  updateGrantId?: string
  /** Notify systemd (READY / MAINPID / WATCHDOG). */
  notify?: (state: string) => void
  /** Report successor PID to a desktop shell (macOS). */
  reportSuccessorPid?: (pid: number) => void
  /**
   * Schema-gate + verified fetch + swap + VERSION re-read, run HERE rather than
   * in the server (disposition 11). Wired by the composition root.
   */
  performUpdateSwap?: (
    target: unknown,
    opts: { pinnedPubkey?: string; publisherPubkey?: string },
  ) => Promise<ParentUpdateSwapResult>
  /**
   * Claim the `parent` role in the run registry. Called once the boot health
   * gate has passed, so a successor never overwrites (or reclaims) the record of
   * a predecessor that is still supervising a serving stack.
   */
  claimRole?: () => Promise<void> | void
  /**
   * Take the `parent` role BACK after an aborted handover (POD-2721).
   *
   * The record is how everything else discovers that a supervisor exists, and a
   * successor that claimed it and then died took it to the grave: its exit
   * cleanup removes the pidfile, and this process — alive, and supervising a
   * serving stack — is left anonymous. The server then reads no live parent,
   * refuses to register a local update participant, and the coordinator drops
   * out of its own fleet as offline until someone restarts it by hand.
   *
   * Distinct from {@link claimRole}, which is a SUCCESSOR's one-time claim after
   * its boot gate. This one belongs to the process that never stopped being the
   * supervisor, so it must not reclaim (there is nobody to terminate) — it
   * simply writes the truth back.
   */
  reclaimRole?: () => Promise<void> | void
  /** Restore local update discovery before rollback respawns the stack. */
  reclaimUpdateControl?: () => void

  /**
   * STOP SPEAKING FOR THIS MACHINE; START AGAIN (POD-3765).
   *
   * Wired by the composition root to the machine-supervisor connection —
   * `close()` and `reconfigure()`. Belt-and-braces over the incarnation fence
   * (POD-3752), which decides who WINS the supervisor slot; this decides that
   * the parent on its way out does not enter the contest at all.
   *
   * The fence acts on the hello, so two windows survive it. A server that has
   * just restarted holds an empty supervisor map and cannot tell the two
   * incarnations apart: whichever hello lands first is admitted, and if that is
   * the outgoing parent's, the version it is about to stop running sits on the
   * machine row until the successor's arrives. And nothing is re-fenced after
   * the handshake — a socket that established while it was still the newest
   * goes on writing `machineReport` and `updateStatus` for the whole gate,
   * so the outgoing parent's service report is recorded against the
   * successor's build.
   *
   * Neither window exists if the process being replaced simply goes quiet. It
   * has nothing left to say: the update journal on disk is the durable record,
   * the successor replays it on connect, and a status raised while the socket
   * is down is journaled first and replayed on the way back.
   *
   * NOT A FENCE, and must never be relied on as one — an outgoing parent that
   * crashes mid-handover never runs it. The fence is what makes the outcome
   * correct; this only keeps the two of them off the same wire.
   */
  cedeFleetSocket?: () => void
  /** @see {@link ParentProcessDeps.cedeFleetSocket} */
  resumeFleetSocket?: () => void
  /** Called on the way out so the composition root can flush its own logging. */
  onExit?: (code: number) => Promise<void> | void
  /** Test seam; production terminates the process. */
  exit?: (code: number) => void
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  onSnapshot?: (snap: ParentSnapshot) => void
  /** Parent-owned credential handoff, evaluated for every daemon spawn. */
  childEnv?: () => NodeJS.ProcessEnv
  /** How long a component may claim to be running without advancing (watchdog). */
  componentWedgedMs?: number
  /** Watchdog pet cadence. Default: half of WATCHDOG_USEC, capped at 30 s in sandboxes. */
  watchdogPetMs?: number
  /**
   * How long a successor gets to become healthy before the handover is aborted.
   * Default 90s. Injectable so a real-process test can drive the ABORT path
   * (rollback, reporting, respawn) instead of only asserting what holds while
   * the gate is still open — the gap the re-review called R8.
   */
  handoverTimeoutMs?: number
  /** Absolute ceiling on a progress-stretched handover; default ten minutes. */
  handoverMaxMs?: number
}

/**
 * Whether a successor gate's last refusal means "not there yet" rather than a
 * verdict: no frame yet (`silent`, the default label when the server is up but
 * its daemon is not yet connected), a child not yet spawned or bound, or no
 * verdict file at all.
 */
function isStillWaiting(reasonCode: string): boolean {
  return (
    reasonCode === 'successor-unhealthy' ||
    reasonCode.endsWith('-silent') ||
    reasonCode.endsWith('-not-spawned') ||
    reasonCode.endsWith('-no-port')
  )
}

function defaultInstallBinary(installDir: string, env: NodeJS.ProcessEnv): string {
  const named = join(installDir, 'podium')
  if (existsSync(named)) return named
  // Source / test fallback: the running binary, still invoked with install-dir env.
  return env.PODIUM_PARENT_BIN || process.execPath
}

/**
 * The child's stdio plus its lifecycle line (POD-3761). `'ipc'` is a fourth
 * descriptor the runtime turns into `process.send` on the child side and
 * `proc.send` / `'message'` on ours. Only the parent's own children get it; a
 * successor parent is spawned without one, and grandchildren inherit nothing.
 */
export function withLifecycleChannel(stdio: SpawnOptions['stdio']): SpawnOptions['stdio'] {
  if (Array.isArray(stdio)) return [...stdio, 'ipc']
  const each = stdio ?? 'pipe'
  return [each, each, each, 'ipc']
}

/**
 * Does a supervised child have to be DETACHED to outlive the supervisor?
 *
 * On Windows, yes. A child there dies within ~250 ms of the process that
 * spawned it exiting unless the spawn asked for detachment. POD-3774 measured
 * six arms on windows-latest: the channelled, the piped and the handle-LESS
 * attached children all died at once, while every detached arm — and a
 * shell-spawned orphan with no breakaway help — survived the whole window. So
 * it is neither the lifecycle channel nor the runner's job object; it is the
 * spawn flag, and the flag is ours to set. Without it a supervisor takes its
 * server and daemon down with it: they never get to report `stopping` on their
 * own line, and nothing is left to restart them, because the process that
 * restarts them is the one that just died.
 *
 * On POSIX, no — and deliberately not. Children there already survive and
 * already see `disconnect` within milliseconds. `detached` would put each in
 * its own process group and session leader, which changes which signals a
 * terminal delivers to a foreground `podium parent`'s children and what this
 * process can assume as their crash owner. Nothing about POSIX is broken here,
 * so nothing about POSIX changes.
 *
 * This answer and {@link connectLifecycleChannel}'s supervisor-death contract
 * are the same fact seen from both ends (POD-3790): the child is told its
 * supervisor died by the line closing, which it can only hear if it is still
 * alive when the line closes.
 */
export function detachSupervisedChild(platform: string = process.platform): boolean {
  return platform === 'win32'
}

/**
 * Wrap a spawn so the shape it was given is remembered with the process it
 * produced. Observation only: the options pass through untouched, and what the
 * gate does with a fault is {@link proveOwnStack}'s business.
 */
function withSpawnFaultRecording(
  inner: SpawnChildFn,
  platform: string | undefined,
  record: (proc: ChildProcess, fault: SpawnShapeFault) => void,
): SpawnChildFn {
  return (command, args, options) => {
    const proc = inner(command, args, options)
    const fault = spawnShapeFault(options, platform)
    if (fault) record(proc, fault)
    return proc
  }
}

/** Where a successor leaves the reason it failed, for the release it was to replace. */
const gateVerdictPath = (dir: string, pid: number): string =>
  join(dir, 'run', `supervisor-gate-${pid}.json`)

/**
 * What an installed Podium does before it starts anything (POD-9519). A successor in an update must
 * not get healthy without it, because that is what makes the previous release delete the old
 * program. It ends instead, and the previous release puts itself back and shows the reason left
 * here. Any other start goes on, and the old program stays (`pruneOldBundle`).
 */
export function rescueOpencodeStoresAtStart(env: NodeJS.ProcessEnv = process.env): void {
  if (!env.PODIUM_HOME) return
  try {
    rescueOpencodeStores(env.PODIUM_HOME)
  } catch (err) {
    log.error('could not move the OpenCode conversations out of the program folder', { err })
    if (env[PARENT_SUCCESSOR_ENV] !== '1') return
    const dir = env.PODIUM_STATE_DIR ?? stateDir()
    mkdirSync(join(dir, 'run'), { recursive: true })
    writeFileSync(
      gateVerdictPath(dir, process.pid),
      JSON.stringify({
        deadline: Number(env[PARENT_HANDOVER_DEADLINE_ENV]),
        // The one shape that releases up to 0.4.0 show with a text of ours in it.
        detail: {
          refusedBy: { child: 'daemon', because: 'stopping', reason: (err as Error).message },
        },
      }),
      { mode: 0o600 },
    )
    throw err
  }
}

/** The bundle directory itself, whatever it is called at the moment: a swap only renames it. */
function bundleIdentity(dir: string): string | undefined {
  try {
    const { dev, ino } = statSync(dir)
    return `${dev}:${ino}`
  } catch {
    return undefined
  }
}

function childArgs(child: SupervisedChild, localDaemon: boolean): string[] {
  if (child === 'server') return ['server', '--takeover']
  return ['daemon', ...(localDaemon ? ['--local'] : []), '--takeover']
}

/**
 * Resolve how to invoke a component from the install path.
 * Compiled install: `<installDir>/podium <role> …`
 * Source checkout tests may point PODIUM_PARENT_BIN at `bun` and pass the CLI
 * via PODIUM_PARENT_CLI.
 */
export function installInvocation(
  role: SupervisedChild | 'parent',
  opts: {
    installBinary: string
    port: number
    env: NodeJS.ProcessEnv
    /** A co-located server authenticates its daemon with the local secret. A daemon-only
     *  fleet member must instead read the pair code / machine token from its config. */
    localDaemon?: boolean
  },
): { command: string; args: string[] } {
  const extra =
    role === 'parent' ? ['parent', '--takeover'] : childArgs(role, opts.localDaemon ?? true)
  const cli = opts.env.PODIUM_PARENT_CLI
  if (cli) {
    return {
      command: opts.installBinary,
      args: ['--conditions=@podium/source', cli, ...extra],
    }
  }
  return { command: opts.installBinary, args: extra }
}

/**
 * The default probe: the server's own `GET /version`.
 *
 * `daemonConnected` comes from the server's `daemonConnected` field, which the
 * server computes for THIS HOST's machine id. The older reading of
 * `components.daemon` as a bare string is gone: the server emits an object
 * (`{state: 'connected'}`), so that branch was dead and the declared type lied.
 */
async function defaultProbeServerReady(port: number): Promise<boolean> {
  try {
    // A server busy loading its workspace can take the connection and not answer it.
    return (
      await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2_000) })
    ).ok
  } catch {
    return false
  }
}

async function defaultProbeHealth(port: number): Promise<HandoverHealthProbe> {
  const down: HandoverHealthProbe = {
    serverRunning: false,
    serverVersion: null,
    daemonConnected: false,
  }
  try {
    const res = await fetch(`http://127.0.0.1:${port}/version`, {
      signal: AbortSignal.timeout(2_000),
    })
    if (!res.ok) return down
    const body = (await res.json()) as {
      appVersion?: string
      daemonConnected?: boolean
      components?: {
        daemon?: { state?: string }
        // LEGACY(remove-after: 2027-03): a new parent can supervise an old server during handover.
        janitor?: { state?: string; progressVersion?: number }
      }
    }
    const janitorState = body.components?.janitor?.state
    return {
      serverRunning: true,
      serverVersion: body.appVersion ?? null,
      daemonConnected:
        body.daemonConnected === true || body.components?.daemon?.state === 'connected',
      ...(janitorState === 'running' || janitorState === 'degraded' || janitorState === 'stopped'
        ? {
            janitor: {
              state: janitorState,
              ...(typeof body.components?.janitor?.progressVersion === 'number'
                ? { progressVersion: body.components.janitor.progressVersion }
                : {}),
            },
          }
        : {}),
    }
  } catch {
    return down
  }
}

export async function defaultProbeDaemonHealth(own?: {
  pid: number
}): Promise<DaemonHandoverHealthProbe> {
  const connectivity = readDaemonHealth()
  // Our own child when we have one, else whichever daemon holds the role — the
  // run registry is a name two incarnations share, which is exactly why the
  // caller that CAN name its own child does (POD-3762).
  const expectedPid = own?.pid ?? liveRecord('daemon')?.pid
  const isCurrentProcess =
    connectivity?.processId !== undefined && connectivity.processId === expectedPid
  return {
    blockedReason:
      isCurrentProcess && connectivity?.state === 'blocked'
        ? connectivity.blockedReason
        : undefined,
    ...(isCurrentProcess && connectivity.state !== 'connected' && connectivity.lastError
      ? { lastError: connectivity.lastError }
      : {}),
    connected: isCurrentProcess && connectivity?.state === 'connected',
    appVersion: isCurrentProcess ? (connectivity?.appVersion ?? null) : null,
    convergedVersion: isCurrentProcess ? (connectivity?.convergedVersion ?? null) : null,
  }
}

/** The daemon is up but not linked: say what its last attempt met, when it said so. */
function silentDaemon(probe: DaemonHandoverHealthProbe): GateRefusal {
  return {
    child: 'daemon',
    because: 'silent',
    ...(probe.lastError ? { reason: probe.lastError } : {}),
  }
}

const sleep = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms))

export class ParentProcess {
  private snap: ParentSnapshot
  private readonly childProcs = new Map<SupervisedChild, ChildProcess>()
  /** The parent's end of each live child's lifecycle line (POD-3761). */
  private readonly childChannels = new Map<SupervisedChild, ChildChannel>()
  /**
   * What a child hears as its parent's generation when no incarnation was
   * claimed (a test, a bare boot with no supervisor state): this parent's boot
   * time on its own clock, which still orders incarnations on one machine.
   */
  private readonly bootGeneration: number
  private readonly topologyStops = new Set<SupervisedChild>()
  /** The server's start since a topology last asked for one (POD-9224). */
  private serverStart: { startedAtMs: number; ended: number; error?: string } | undefined
  /** Fallback moved-notice listener when a committed move's topology cannot prove its child. */
  private movedNotice: MovedNoticeServer | undefined
  /**
   * The shape each live child was spawned in, keyed by the process itself
   * (POD-3774). The gate asserts this beside the ready frame because a child
   * that cannot report — no line at all, or attached on Windows, where it dies
   * with its supervisor and the channel says nothing — is indistinguishable
   * from a healthy quiet one by signal alone. Recorded at the seam rather than
   * inside `spawnChild`, so the options themselves stay that method's business.
   */
  private readonly spawnFaults = new WeakMap<ChildProcess, SpawnShapeFault>()
  private childOrder: SupervisedChild[]
  private daemonLocal: boolean
  private readonly deps: Required<
    Pick<
      ParentProcessDeps,
      | 'port'
      | 'spawn'
      | 'probeHealth'
      | 'probeServerReady'
      | 'probeDaemonHealth'
      | 'notify'
      | 'now'
      | 'sleep'
    >
  > &
    ParentProcessDeps
  private readonly installDir: string
  private readonly installBinary: string
  private updateGrantId: string | undefined
  private readonly env: NodeJS.ProcessEnv
  /** True while children are being torn down on purpose (stop / rollback). */
  private stopping = false
  /** Latches once a termination signal has been accepted; never unlatches. */
  private terminating = false
  private tickTimer: ReturnType<typeof setInterval> | undefined
  private handoverInFlight: Promise<void> | undefined
  private successor: ChildProcess | undefined
  private stopShellWatch: (() => void) | undefined
  private signalsInstalled = false
  private readonly installedHandlers: Array<[NodeJS.Signals, () => void]> = []
  private mainPidDeclared = false
  private advance: WatchdogAdvance = {}
  private lastPetMs = 0
  private readonly petIntervalMs: number
  private bootHealthy = false
  private bootExpected: string | undefined
  private bootObservation: Promise<void> | undefined
  private onBootHealthy: ((signal: AbortSignal) => Promise<void> | void) | undefined
  private readonly bootAbort = new AbortController()
  private readonly incomingDeadline: number | undefined
  /** Absolute cap and stall window for stretching {@link incomingDeadline}; see POD-6618. */
  private readonly incomingStretch: { capMs: number; stallMs: number } | undefined
  private bootDeadlineTimer: ReturnType<typeof setTimeout> | undefined
  private coldBootCapMs: number | undefined
  /** This successor's daemon has not been started yet; see {@link holdDaemon}. */
  private daemonHeld = false
  /** When a successor that still holds its daemon ran out of time. */
  private heldPastDeadlineAtMs: number | undefined
  /** A handover began in this process, perhaps while its own boot gate was still open. */
  private handedOver = false
  /** The bundle each live child was started from; see {@link rollback}. */
  private readonly childBundles = new WeakMap<ChildProcess, string>()
  private rolledBack:
    | { version: string; because: string; deadlineMs: number; reported?: string }
    | undefined

  /** Cancels queued boot confirmation when this parent stops owning startup. */
  get bootHealthSignal(): AbortSignal {
    return this.bootAbort.signal
  }

  constructor(deps: ParentProcessDeps) {
    this.env = { ...(deps.env ?? process.env) }
    this.updateGrantId = this.env[MACHINE_UPDATE_GRANT_ENV] ?? deps.updateGrantId
    this.installDir = deps.installDir ?? resolveInstallDir(this.env)
    this.installBinary = deps.installBinary ?? defaultInstallBinary(this.installDir, this.env)
    this.childOrder = [...(deps.children ?? CHILD_START_ORDER)]
    this.daemonLocal = deps.daemonLocal ?? this.childOrder.includes('server')
    this.deps = {
      ...deps,
      port: deps.port,
      spawn: withSpawnFaultRecording(deps.spawn ?? spawn, deps.platform, (proc, fault) =>
        this.spawnFaults.set(proc, fault),
      ),
      probeHealth: deps.probeHealth ?? defaultProbeHealth,
      probeServerReady: deps.probeServerReady ?? defaultProbeServerReady,
      probeDaemonHealth: deps.probeDaemonHealth ?? defaultProbeDaemonHealth,
      notify: deps.notify ?? sdNotify,
      now: deps.now ?? Date.now,
      sleep: deps.sleep ?? sleep,
    }
    // Keep several chances to notify systemd inside a sandbox's five-minute window.
    const interval = watchdogPetIntervalMs(this.env.WATCHDOG_USEC)
    this.petIntervalMs =
      deps.watchdogPetMs ??
      (this.env.PODIUM_CLOUD_MACHINE === '1' ? Math.min(interval, 30_000) : interval)
    this.bootGeneration = this.deps.now()
    // Inherited from the predecessor that ran the swap. An explicit dep wins:
    // the composition root may know better, and a test must be able to say so.
    if (deps.releaseHadMigrations === undefined) {
      const carried = this.env[PARENT_RELEASE_MIGRATIONS_ENV]
      if (carried === '1' || carried === '0') this.deps.releaseHadMigrations = carried === '1'
    }
    if (this.isSuccessor()) {
      const carried = this.env[PARENT_HANDOVER_DEADLINE_ENV]
      const deadline =
        carried === undefined ? this.deps.now() + HANDOVER_HEALTH_TIMEOUT_MS : Number(carried)
      // A malformed inherited budget must not authorize unbounded recovery.
      this.incomingDeadline = Number.isFinite(deadline) && deadline > 0 ? deadline : 0
      const cap = Number(this.env[PARENT_HANDOVER_DEADLINE_CAP_ENV])
      const stall = Number(this.env[PARENT_HANDOVER_STALL_MS_ENV])
      this.incomingStretch =
        this.incomingDeadline > 0 &&
        Number.isFinite(cap) &&
        cap > 0 &&
        Number.isFinite(stall) &&
        stall > 0
          ? { capMs: cap, stallMs: stall }
          : undefined
    }
    const incoming = this.env[PARENT_HANDOVER_EXPECTED_VERSION_ENV]
    this.snap = incoming
      ? { ...emptyParentSnapshot('handover_incoming'), expectedVersion: incoming }
      : emptyParentSnapshot('booting')
    if (this.env[PARENT_POST_UPDATE_ENV] === '1') {
      this.snap = markPostUpdate(this.snap, this.deps.now())
    }
  }

  private updateReporter: ((failure: UpdateFailure, version?: string) => void) | undefined
  private daemonRefusalReporter: ((reason?: string) => void) | undefined
  private daemonRefusalObservation: Promise<DaemonHandoverHealthProbe> | undefined

  setUpdateReporter(
    report: (failure: UpdateFailure, version?: string) => void,
    daemon: (reason?: string) => void,
  ): void {
    this.updateReporter = report
    this.daemonRefusalReporter = daemon
  }

  private outgoingDeadline: number | undefined

  private gateVerdictPath(pid: number): string {
    return gateVerdictPath(this.deps.stateDir ?? stateDir(), pid)
  }
  private recordGateDetail(detail: { refusedBy?: GateRefusal }): void {
    if (!this.isSuccessor()) return
    const path = this.gateVerdictPath(process.pid)
    try {
      mkdirSync(join(this.deps.stateDir ?? stateDir(), 'run'), { recursive: true })
      const temporary = `${path}.tmp`
      const progress = this.lastBootProgress()
      writeFileSync(
        temporary,
        JSON.stringify({
          deadline: this.incomingDeadline,
          until: this.successorDeadline(),
          ...(progress ? { stage: progress.stage } : {}),
          detail,
        }),
        { mode: 0o600 },
      )
      renameSync(temporary, path)
    } catch (error) {
      log.warn('could not retain successor gate verdict', { err: error })
    }
  }
  /**
   * The successor's latest word on how long it is still entitled to boot, for
   * the predecessor to follow. `undefined` unless the file speaks for THIS
   * attempt (its `deadline` is the one this parent handed out).
   */
  private successorStretch(pid: number): { until: number; stage?: string } | undefined {
    try {
      const verdict = JSON.parse(readFileSync(this.gateVerdictPath(pid), 'utf8'))
      if (verdict.deadline !== this.outgoingDeadline) return undefined
      const until = Number(verdict.until)
      if (!Number.isFinite(until)) return undefined
      return { until, ...(typeof verdict.stage === 'string' ? { stage: verdict.stage } : {}) }
    } catch {
      return undefined
    }
  }

  /** The most recent boot step a child reached for the FIRST time. */
  private lastBootProgress(): { stage: string; atMs: number } | undefined {
    return this.bootProgress
  }
  private bootProgress: { stage: string; atMs: number } | undefined
  private readonly bootStagesSeen = new Set<string>()
  /**
   * Only a step no incarnation of that child reached before counts. A child
   * that crashes and is respawned re-reports the same early steps; counting
   * them would let a crash loop stretch the handover all the way to its cap.
   */
  private noteBootProgress(child: SupervisedChild, report: ChildLifecycleReport): void {
    const steps = [
      report.progress,
      report.ready ? { stage: `${child} ready`, atMs: report.ready.atMs } : undefined,
    ]
    for (const step of steps) if (step) this.noteBootStep(child, step)
  }
  private noteBootStep(child: SupervisedChild, step: { stage: string; atMs: number }): void {
    const key = `${child}:${step.stage}`
    if (this.bootStagesSeen.has(key)) return
    this.bootStagesSeen.add(key)
    if (!this.bootProgress || step.atMs >= this.bootProgress.atMs) this.bootProgress = step
    this.extendStartupTimeout()
  }

  /** systemd's Type=notify start timeout must follow real boot progress too. */
  private extendStartupTimeout(): void {
    if (this.bootHealthy || this.coldBootCapMs === undefined) return
    const remaining = this.coldBootCapMs - this.deps.now()
    if (remaining <= 0) return
    this.deps.notify(
      `EXTEND_TIMEOUT_USEC=${Math.min(HANDOVER_HEALTH_TIMEOUT_MS, remaining) * 1000}`,
    )
  }

  /**
   * A successor's absolute deadline: the inherited one, stretched to one stall
   * window past the last boot progress, never past the inherited cap.
   */
  private successorDeadline(): number | undefined {
    const base = this.incomingDeadline
    if (base === undefined || !this.incomingStretch) return base
    const progress = this.lastBootProgress()
    const stretched = progress ? Math.max(base, progress.atMs + this.incomingStretch.stallMs) : base
    return Math.min(this.incomingStretch.capMs, stretched)
  }

  private armBootDeadline(): void {
    const deadline = this.successorDeadline()
    if (deadline === undefined) return
    this.bootDeadlineTimer = setTimeout(
      () => {
        const current = this.successorDeadline()
        if (current !== undefined && this.deps.now() < current) this.armBootDeadline()
        else this.bootAbort.abort()
      },
      Math.max(0, deadline - this.deps.now()),
    )
    this.bootDeadlineTimer.unref?.()
  }

  private successorFailure(pid: number | undefined, because?: string): UpdateFailure {
    try {
      const verdict = JSON.parse(readFileSync(this.gateVerdictPath(pid!), 'utf8'))
      // A stale file from a recycled PID cannot speak for this handover attempt.
      if (verdict.deadline === this.outgoingDeadline) return describeGateFailure(verdict.detail)
    } catch {
      /* Older successors have no verdict file. */
    }
    return because
      ? {
          reasonCode: because.includes('exited') ? 'successor-exited' : 'successor-unhealthy',
          detail: `Successor failed its health gate: ${because}.`,
        }
      : describeGateFailure({})
  }

  setUpdateMigrationKnowledge(value: boolean | undefined, grantId?: string): void {
    this.deps.releaseHadMigrations = value
    this.updateGrantId = grantId
  }

  private readyPath(): string {
    return join(this.deps.stateDir ?? stateDir(), 'run', 'supervisor-ready.json')
  }
  private publishReady(): void {
    if (!this.deps.runningIdentity) return
    const path = this.readyPath()
    mkdirSync(join(this.deps.stateDir ?? stateDir(), 'run'), { recursive: true })
    const temporary = `${path}.${process.pid}.tmp`
    writeFileSync(temporary, JSON.stringify({ ...this.deps.runningIdentity, pid: process.pid }), {
      mode: 0o600,
    })
    renameSync(temporary, path)
  }
  private successorReady(pid: number, version: string): boolean {
    if (!this.deps.runningIdentity) return true
    try {
      const value = JSON.parse(readFileSync(this.readyPath(), 'utf8'))
      const digestPath = join(this.installDir, 'ARTIFACT.sha256')
      const digest = existsSync(digestPath) ? readFileSync(digestPath, 'utf8').trim() : undefined
      return (
        value.pid === pid &&
        value.version === version &&
        (digest === undefined || value.digest === digest)
      )
    } catch {
      return false
    }
  }

  snapshot(): ParentSnapshot {
    return this.snap
  }

  /** What `child` has reported on its lifecycle line; undefined before its first spawn. */
  lifecycle(child: SupervisedChild): ChildLifecycleReport | undefined {
    return this.snap.lifecycle?.[child]
  }

  /**
   * The identity every child is told at spawn. The generation is the
   * incarnation number POD-3752's fence claimed for this process, so a child
   * can later tell an outgoing parent's word from its successor's.
   */
  private childIdentity(): ParentIdentity {
    const { generation, ...rest } = this.deps.identity?.() ?? {}
    return {
      generation: generation ?? this.deps.supervisorGeneration ?? this.bootGeneration,
      ...rest,
    }
  }

  /** True when the boot health gate (disposition 24) passed. */
  isBootHealthy(): boolean {
    return this.bootHealthy
  }

  /** True when this process was spawned as another parent's successor. */
  isSuccessor(): boolean {
    return this.env[PARENT_SUCCESSOR_ENV] === '1'
  }

  private publish(): void {
    this.deps.onSnapshot?.(this.snap)
  }

  private finalizePendingGrant(expectedVersion: string): void {
    try {
      this.deps.finalizePendingGrant?.(expectedVersion)
    } catch (error) {
      log.error('could not finalize the daemon pending grant', { expectedVersion, err: error })
    }
  }

  /**
   * Install every signal handler this process needs. Idempotent, and safe to
   * call BEFORE `start()` — the composition root does exactly that so the
   * unhandled window does not even span the dynamic imports between claiming the
   * role and spawning the first child (invariant 1).
   */
  installSignalHandlers(): void {
    if (this.signalsInstalled) return
    this.signalsInstalled = true
    for (const sig of TERMINATION_SIGNALS) {
      const handler = (): void => {
        void this.onTerminationSignal(sig)
      }
      this.installedHandlers.push([sig, handler])
      process.on(sig, handler)
    }
    const handover = (): void => {
      void this.onHandoverSignal()
    }
    this.installedHandlers.push([PARENT_HANDOVER_SIGNAL, handover])
    process.on(PARENT_HANDOVER_SIGNAL, handover)
    // The desktop can die during enrollment or native update recovery, including
    // when there are no child roles to notice its death. Arm before any boot await.
    this.stopShellWatch = watchSupervisor(
      () => {
        void this.onTerminationSignal('SIGTERM')
      },
      { env: this.env },
    )
  }

  /** Detach the handlers again. For tests, which share one process across cases. */
  removeSignalHandlers(): void {
    this.stopShellWatch?.()
    this.stopShellWatch = undefined
    for (const [sig, handler] of this.installedHandlers.splice(0)) {
      process.removeListener(sig, handler)
    }
    this.signalsInstalled = false
  }

  /**
   * A termination signal, at ANY point in the lifecycle.
   *
   * A second signal while the first is still draining means "you are taking too
   * long": children are SIGKILLed and we exit immediately. That is still strictly
   * better than being SIGKILLed ourselves, which cannot reap anything.
   */
  private async onTerminationSignal(sig: NodeJS.Signals): Promise<void> {
    if (this.terminating) {
      log.warn('second termination signal — killing children now', { sig })
      for (const proc of this.childProcs.values()) proc.kill('SIGKILL')
      this.successor?.kill('SIGKILL')
      if (this.deps.exit) this.deps.exit(0)
      else process.exit(0)
      return
    }
    this.terminating = true
    log.info('parent shutting down', { sig, phase: this.snap.phase })
    // A handover in flight is abandoned rather than completed: whoever is
    // stopping us wants this unit DOWN, and leaving a half-adopted successor
    // behind would be a second supervisor nobody asked for.
    if (this.successor) {
      log.warn('abandoning in-flight handover — terminating successor', {
        successorPid: this.successor.pid,
      })
      this.successor.kill('SIGTERM')
    }
    await this.stop()
    await this.deps.onExit?.(0)
    if (this.deps.exit) this.deps.exit(0)
    else process.exit(0)
  }

  /**
   * THE CHANNEL-LESS INLET (POD-3763). SIGUSR1 means "there is a request file";
   * the caller is a process this supervisor never spawned, so it has no line and
   * a result file is the only way to answer it. See the two-inlet note in
   * parent-control.ts for why this is structural rather than legacy.
   */
  private async onHandoverSignal(): Promise<void> {
    const request = readParentRequest()
    if (!request) {
      log.warn('parent signalled but no request file present')
      return
    }
    if (request.kind === 'enrollment' || request.kind === 'signHello') {
      clearParentRequest()
      throw new Error('setup enrollment requires the private server channel')
    }
    await this.handleParentRequest(
      request,
      (result) => {
        writeParentResult(result)
      },
      clearParentRequest,
    )
  }

  /**
   * THE LINE INLET (POD-3763). A child asking on the private channel its
   * supervisor gave it. Same request shape, same dispatch, same code — the only
   * difference is where the answer goes.
   */
  private onChannelControlRequest(
    child: SupervisedChild,
    raw: Record<string, unknown>,
    respond: (result: Record<string, unknown>) => boolean,
  ): void {
    const parsed = ParentRequest.safeParse(raw)
    if (!parsed.success) {
      log.error('child sent a control request this parent cannot read', { child })
      return
    }
    if (parsed.data.kind === 'enrollment' && child !== 'server') return
    void this.handleParentRequest(
      parsed.data,
      (result) => {
        // `false` means the child's line closed while we worked. Nothing is
        // owed to a process that is gone, and the work itself already happened.
        if (!respond(result as unknown as Record<string, unknown>)) {
          log.warn('the child that asked had gone before its answer could be sent', {
            child,
            requestId: result.requestId,
          })
        }
      },
      // No file was written, so there is nothing to consume.
      () => {},
    )
  }

  /**
   * Run one control request, whichever inlet it arrived on.
   *
   * `respond` answers the caller; `consume` retires whatever the inlet left
   * behind. A `handover` is answered by being carried out — by the time it
   * succeeds the asking process has been replaced — so it never calls `respond`.
   */
  private async handleParentRequest(
    request: ParentRequest,
    respond: (result: ParentResult) => void,
    consume: () => void,
  ): Promise<void> {
    // Credential requests are synchronous and may be needed while a topology
    // transition waits for child readiness. They do not acquire the handover lock.
    if (request.kind === 'signHello') {
      try {
        if (!request.challenge) throw new Error('missing machine hello challenge')
        const signature = signMachineHello(request.challenge, this.deps.stateDir ?? stateDir())
        respond({
          requestId: request.requestId,
          kind: request.kind,
          ok: true,
          signature,
          completedAt: new Date(this.deps.now()).toISOString(),
        })
      } catch (error) {
        respond({
          requestId: request.requestId,
          kind: request.kind,
          ok: false,
          error: String(error),
          completedAt: new Date(this.deps.now()).toISOString(),
        })
      }
      consume()
      return
    }
    // How the server's start goes is asked while it goes, also of a busy parent.
    if (request.kind === 'serverStart') {
      const serverStart = await this.serverStartReport()
      respond({
        requestId: request.requestId,
        kind: request.kind,
        ok: true,
        serverStart,
        completedAt: new Date(this.deps.now()).toISOString(),
      })
      consume()
      return
    }
    if (request.kind === 'enrollment') {
      try {
        const input = request.enrollment
        if (!input) throw new Error('missing enrollment request')
        const dir = this.deps.stateDir ?? stateDir()
        const enrollment =
          input.action === 'prepare'
            ? prepareSetupEnrollment(input.agentExecution, false, dir)
            : confirmSetupEnrollment(input.setupRequestId ?? '', input.publicKey ?? '', dir)
        this.deps.onEnrollment?.(input.action === 'confirm')
        respond({
          requestId: request.requestId,
          kind: request.kind,
          ok: true,
          enrollment,
          completedAt: new Date(this.deps.now()).toISOString(),
        })
      } catch (error) {
        respond({
          requestId: request.requestId,
          kind: request.kind,
          ok: false,
          error: String(error),
          completedAt: new Date(this.deps.now()).toISOString(),
        })
      }
      consume()
      return
    }
    /**
     * BUSY IS AN ANSWER (POD-3763). This used to `return` silently, which left
     * the caller polling a result file that would never appear until its own
     * twenty-minute deadline. One supervisor runs one of these at a time; saying
     * so immediately is the difference between a refusal and a hang.
     */
    if (this.handoverInFlight) {
      log.warn('refusing a control request: this parent is already running one', {
        requestId: request.requestId,
        kind: request.kind,
      })
      respond({
        requestId: request.requestId,
        kind: request.kind,
        ok: false,
        error: 'the supervising parent is already running another control request',
        completedAt: new Date(this.deps.now()).toISOString(),
      })
      consume()
      return
    }
    /**
     * THE ASK, AS IT ARRIVED (POD-3224, question 14).
     *
     * The server logs that it asked; only this says the parent HEARD. Between
     * those two lines sit a file write and a signal, and a request that never
     * arrived and a request that arrived and hung produced exactly the same
     * evidence on both sides: nothing.
     */
    log.info('parent received an update request', {
      requestId: request.requestId,
      kind: request.kind,
      expectedVersion: request.expectedVersion,
      requestedAt: request.requestedAt,
      pinned: request.pinnedPubkey !== undefined,
      ...(request.releaseHadMigrations !== undefined
        ? { releaseHadMigrations: request.releaseHadMigrations }
        : {}),
    })
    this.handoverInFlight = (async () => {
      try {
        if (request.kind === 'swap') {
          await this.runSwapRequest(request, respond)
          consume()
          return
        }
        if (request.kind === 'topology') {
          await this.runTopologyRequest(request, respond)
          consume()
          return
        }
        // A remote packaged daemon performs its own artifact swap, so this old
        // parent did not run `runSwapRequest` and cannot learn the migration
        // fact anywhere else. Preserve UNKNOWN: only an explicit publisher-
        // proved boolean is allowed to arm automatic rollback.
        if (request.releaseHadMigrations !== undefined) {
          this.deps.releaseHadMigrations = request.releaseHadMigrations
        }
        // BEFORE the handover, not after: a handover that succeeds never returns
        // here, and a request file left behind would be re-run by the successor.
        consume()
        await this.handover(request.expectedVersion)
      } catch (error) {
        log.error('parent request failed', { kind: request.kind, err: error })
        consume()
      } finally {
        this.handoverInFlight = undefined
      }
    })()
    await this.handoverInFlight
  }

  /**
   * Resolves once no control request runs here (POD-9207). An update replaces the bundle and
   * hands over only after this: the grant of the server a move went to arrives while this parent
   * still stops the old server and starts its daemon. Taken at once, that daemon would start from
   * the new bundle under this parent, and the end of the topology change would take the phase,
   * and with it the supervision, back from the successor.
   */
  async controlSettled(): Promise<void> {
    while (this.handoverInFlight) await this.handoverInFlight
  }

  private async runTopologyRequest(
    request: ParentRequest,
    respond: (result: ParentResult) => void,
  ): Promise<void> {
    const answer = (ok: boolean, error?: string): void => {
      respond({
        requestId: request.requestId,
        kind: request.kind,
        ok,
        ...(error ? { error } : {}),
        completedAt: new Date(this.deps.now()).toISOString(),
      })
    }
    try {
      if (!request.children) throw new Error('topology request carried no child set')
      await this.reconcileTopology(
        request.children,
        request.topologyHealth ?? 'none',
        request.restartDaemon === true,
      )
      answer(true)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.error('parent topology reconciliation failed', { err: error })
      answer(false, message)
    }
  }

  /**
   * How the start of this machine's server goes; null once it serves (POD-9224). It fails by
   * proof only: the server refused, or ended {@link FAILED_SERVER_STARTS} times. A server that
   * runs is starting, however long it takes, and says itself how far it is.
   */
  private async serverStartReport(): Promise<ServerStartReport | null> {
    const child = this.snap.children.server
    if (child.status === 'running' && (await this.deps.probeServerReady(this.deps.port))) return null
    const now = this.deps.now()
    const start = this.serverStart ?? { startedAtMs: now, ended: 0 }
    const progress = this.childProcs.has('server')
      ? this.snap.lifecycle?.server?.progress
      : undefined
    const since = (atMs: number) => Math.max(0, Math.round(now - atMs))
    const failed = child.status === 'refused' || start.ended >= FAILED_SERVER_STARTS
    return {
      state: failed ? 'failed' : 'starting',
      runningMs: since(start.startedAtMs),
      ...(progress ? { step: progress.stage.slice(0, 200) } : {}),
      quietMs: since(progress?.atMs ?? start.startedAtMs),
      failedStarts: start.ended,
      ...(start.error ? { error: start.error } : {}),
    }
  }

  /** The server process ended: what its start says about it. */
  private noteServerEnded(
    code: number | null,
    signal: NodeJS.Signals | null,
    reason?: string,
  ): void {
    const how = signal ? `it was ended by ${signal}` : `it ended with exit code ${code}`
    this.serverStart = {
      startedAtMs: this.serverStart?.startedAtMs ?? this.deps.now(),
      ended: (this.serverStart?.ended ?? 0) + 1,
      error: (reason ?? how).slice(0, 1_000),
    }
  }

  async reconcileTopology(
    requested: readonly SupervisedChild[],
    health: 'daemon' | 'none',
    restartDaemon = false,
  ): Promise<void> {
    const desired = CHILD_START_ORDER.filter((child) => requested.includes(child))
    if (desired.length !== requested.length || new Set(requested).size !== requested.length) {
      throw new Error('topology request carried an invalid child set')
    }
    this.deps.onTopology?.(desired)
    const previous = [...this.childOrder]
    this.childOrder = desired
    if (desired.includes('daemon') && (restartDaemon || !previous.includes('daemon'))) {
      this.daemonLocal = desired.includes('server')
    }
    const toStop = [...previous]
      .reverse()
      .filter(
        (child) =>
          !desired.includes(child) ||
          (child === 'daemon' && restartDaemon && desired.includes(child)),
      )
    // Asked for again: earlier ends of the server do not count against this start.
    if (desired.includes('server')) {
      const { startedAtMs = this.deps.now() } = this.serverStart ?? {}
      this.serverStart = { startedAtMs, ended: 0 }
    }
    try {
      for (const child of toStop) await this.stopChildForTopology(child)
      for (const child of desired) {
        if (!this.childProcs.has(child)) await this.spawnChild(child)
      }
      const deadline = this.deps.now() + 45_000
      while (health !== 'none' && this.deps.now() < deadline) {
        if ((await this.deps.probeDaemonHealth()).connected) {
          this.snap = {
            ...this.snap,
            phase: Object.keys(this.snap.refusals).length > 0 ? 'degraded' : 'running',
          }
          this.publish()
          return
        }
        await this.deps.sleep(200)
      }
      if (health !== 'none') throw new Error('topology health gate timed out')
      this.snap = {
        ...this.snap,
        phase: Object.keys(this.snap.refusals).length > 0 ? 'degraded' : 'running',
      }
      this.publish()
    } catch (error) {
      // A committed hosted move demoted this box to daemon mode. If the new topology cannot
      // prove its child, the stopped server cannot be restarted as a workspace either: leave
      // the old address serving the moved notice instead of a dead port.
      try {
        await this.serveMovedNoticeFallback()
      } catch (fallbackError) {
        log.error('could not fall back to the moved notice after topology failure', {
          err: fallbackError,
        })
      }
      throw error
    }
  }

  /** Bind the committed move's old address when the healthy child did not. */
  private async serveMovedNoticeFallback(): Promise<void> {
    if (this.movedNotice) return
    const path = join(this.deps.stateDir ?? stateDir(), 'config.json')
    forgetConfig(path)
    const config = loadConfig(path)
    const movedTo = config.movedTo
    if (!movedTo) return
    const server = serveMovedNotice({
      movedTo: movedTo.url,
      appUrl: movedTo.appUrl,
      ...(movedTo.workspaceSlug ? { workspaceSlug: movedTo.workspaceSlug } : {}),
      ...(movedTo.statement ? { statement: movedTo.statement } : {}),
      ...(config.workspaceId ? { workspaceId: config.workspaceId } : {}),
      hostname: movedTo.bindHost,
      port: movedTo.port,
    })
    this.movedNotice = server
    if (await server.ready) return
    if (this.movedNotice === server) this.movedNotice = undefined
    server.stop()
    log.warn(
      'the parent could not serve the moved notice; another process may hold the old address',
      {
        hostname: movedTo.bindHost,
        port: movedTo.port,
      },
    )
  }

  private async stopChildForTopology(child: SupervisedChild): Promise<void> {
    const proc = this.childProcs.get(child)
    if (proc && proc.exitCode === null) {
      this.topologyStops.add(child)
      try {
        // Told on its line first, then signalled: the line is what a Windows
        // child can act on, and on POSIX both routes reach the same shutdown.
        this.childChannels.get(child)?.stop('topology: this role is no longer assigned here')
        proc.kill('SIGTERM')
        const deadline = this.deps.now() + 5_000
        while (this.deps.now() < deadline && this.childProcs.has(child)) {
          await this.deps.sleep(50)
        }
        if (this.childProcs.has(child) && proc.exitCode === null) proc.kill('SIGKILL')
      } finally {
        this.childProcs.delete(child)
        this.topologyStops.delete(child)
      }
    }
    this.snap = {
      ...this.snap,
      children: { ...this.snap.children, [child]: { status: 'stopped' } },
    }
    this.publish()
  }

  /**
   * Run a `swap` request and ANSWER it. The asking server is still alive and its
   * `server` step is blocked on the result, so a failure here must come back as a
   * sentence rather than as silence.
   */
  private async runSwapRequest(
    request: ParentRequest,
    respond: (result: ParentResult) => void,
  ): Promise<void> {
    const answer = (result: {
      ok: boolean
      error?: string
      releaseHadMigrations?: boolean
    }): void => {
      respond({
        requestId: request.requestId,
        kind: request.kind,
        ok: result.ok,
        ...(result.error ? { error: result.error } : {}),
        ...(result.releaseHadMigrations !== undefined
          ? { releaseHadMigrations: result.releaseHadMigrations }
          : {}),
        completedAt: new Date(this.deps.now()).toISOString(),
      })
    }
    try {
      if (!this.deps.performUpdateSwap) {
        throw new Error('this parent was started without an update-swap capability')
      }
      if (!request.target) throw new Error('swap request carried no update target')
      // Parse here so a malformed target fails as a swap error, not a crash.
      const target = parseUpdateTarget(request.target)
      const result = await this.deps.performUpdateSwap(target, {
        ...(request.pinnedPubkey ? { pinnedPubkey: request.pinnedPubkey } : {}),
        ...(request.publisherPubkey ? { publisherPubkey: request.publisherPubkey } : {}),
      })
      this.deps.releaseHadMigrations = result.releaseHadMigrations
      log.info('parent completed update swap', {
        version: result.version,
        swapped: result.swapped,
        releaseHadMigrations: result.releaseHadMigrations,
      })
      answer({
        ok: true,
        ...(result.releaseHadMigrations !== undefined
          ? { releaseHadMigrations: result.releaseHadMigrations }
          : {}),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.error('parent update swap failed', { err: error })
      answer({ ok: false, error: message })
    }
  }

  /** Boot children in priority order and signal READY only when the health gate passes. */
  async start(onBootHealthy?: (signal: AbortSignal) => Promise<void> | void): Promise<void> {
    if (this.stopping || this.terminating || this.bootAbort.signal.aborted) return
    this.onBootHealthy = onBootHealthy
    if (!this.isSuccessor()) {
      this.coldBootCapMs = this.deps.now() + HANDOVER_MAX_MS
      this.extendStartupTimeout()
    }
    this.armBootDeadline()
    // BEFORE the first spawn. See invariant 1.
    this.installSignalHandlers()
    for (const child of this.childOrder) {
      if (this.stopping || this.terminating) return
      if (child === 'daemon' && this.isSuccessor()) await this.holdDaemon()
      else await this.spawnChild(child)
    }
    const expected =
      this.snap.expectedVersion ??
      this.env.PODIUM_APP_VERSION ??
      (await this.readInstalledVersion())
    this.bootExpected = expected
    // A successor shares the outgoing parent's absolute deadline. A shorter
    // nested gate used to declare failure at 60s while handover still allowed 90s.
    // It is re-read on every probe, because progress stretches it (POD-6618).
    // Cold startup must follow the same progress as its systemd extensions:
    // returning at 90s can let the parent exit while its children still migrate.
    const fixedDeadline = this.deps.now() + HANDOVER_HEALTH_TIMEOUT_MS
    const healthy = await this.waitForHealthy(
      expected,
      () =>
        this.successorDeadline() ??
        Math.min(
          this.coldBootCapMs ?? fixedDeadline,
          Math.max(
            fixedDeadline,
            (this.lastBootProgress()?.atMs ?? 0) + HANDOVER_HEALTH_TIMEOUT_MS,
          ),
        ),
    )
    if (this.stopping || this.terminating) return
    if (!healthy && this.handedOver) {
      // The gate was not lost, it was given up: this parent is handing over, and the phase is
      // the handover's until it is decided. Saying `degraded` here put the supervision loop
      // back to work on children the successor was taking over (POD-9188).
      this.startSupervisionLoop()
      return
    }
    if (!healthy) {
      log.error('parent boot health gate failed', { expected })
      // This is deliberately degraded rather than fatal. During the one-unit
      // topology migration the caller observes `isBootHealthy() === false` and
      // re-arms the legacy units; making the parent exit here would skip that
      // rollback path. Degraded is NOT ready, though: a successor must not take
      // ownership or tell systemd that the failed stack is fit to serve.
      this.snap = { ...this.snap, phase: 'degraded' }
      this.publish()
      this.startSupervisionLoop()
      return
    }
    await this.completeBoot(expected)
    if (!this.stopping && !this.terminating) this.startSupervisionLoop()
  }

  /**
   * THE NEW DAEMON STARTS ONLY ONCE THE NEW VERSION CAN WORK (POD-9188).
   *
   * Starting it is the step of a handover that cannot be taken back: `--takeover` ends the old
   * daemon, and its first act is to migrate the daemon database, which the old daemon can then
   * no longer open. It used to be started at once, two seconds into a handover that then failed
   * because the server refused the new version, and the machine was rolled back to a daemon that
   * could not start. So a successor first proves what a handover usually fails on:
   *
   * - On a machine without a server: that the server accepted this version's own link.
   * - On the server host: that its own server is ready. The link is not asked there. It leads to
   *   that same server, so a daemon waiting for it could only add a way to wait forever. Nor is
   *   there anything left to protect once this update has migrated the server's database: the
   *   rollback is refused from then on, and the daemon has to come up on the new version.
   *
   * Until then the old daemon runs on and nothing touches its database: a server that is away
   * for the whole gate ends in a rollback that finds the machine as it was.
   */
  private async holdDaemon(): Promise<void> {
    this.daemonHeld = true
    this.snap = {
      ...this.snap,
      children: { ...this.snap.children, daemon: { status: 'starting' } },
    }
    this.publish()
    await this.startHeldDaemon()
    if (this.daemonHeld) log.info('the daemon waits until this version has reached its server')
  }

  private daemonStartGate(): DaemonStartGate {
    if (!this.childOrder.includes('server')) return this.deps.daemonStartGate?.() ?? { open: true }
    const server = this.snap.lifecycle?.server
    const ready = server?.ready && server.channel === 'open' && !server.stopping
    return ready || this.serverMigrated()
      ? { open: true }
      : { open: false, waiting: 'its own server is not ready yet' }
  }

  /** From the receipt file alone: this is asked while the server may be migrating. */
  private serverMigrated(): boolean {
    if (!this.updateGrantId) return false
    try {
      const runtimeDir = join(this.deps.stateDir ?? stateDir(), 'runtime')
      return readRecordedUpdateMigrations(runtimeDir, this.updateGrantId).length > 0
    } catch {
      return false // The rollback decision reads the same file, and reports why it cannot.
    }
  }

  private async startHeldDaemon(): Promise<void> {
    if (!this.daemonHeld || this.stopping || this.terminating) return
    if (!this.childOrder.includes('daemon') || this.childProcs.has('daemon')) {
      this.daemonHeld = false // A topology change settled it.
      return
    }
    const now = this.deps.now()
    if (!this.canCompleteBoot()) {
      // Out of time: the predecessor is about to kill this process and to decide about the
      // rollback, so a daemon started now could migrate the database under it. A successor that
      // is still here long after that has no predecessor any more, and is all this machine has.
      this.heldPastDeadlineAtMs ??= now
      if (now - this.heldPastDeadlineAtMs < PREDECESSOR_GONE_AFTER_MS) return
      log.warn('the predecessor is gone; starting the daemon without proof of the server link')
    } else {
      if (!this.daemonStartGate().open) return
      this.noteBootStep('daemon', { stage: 'server reached', atMs: now })
    }
    this.daemonHeld = false
    await this.spawnChild('daemon')
  }

  private canCompleteBoot(): boolean {
    const deadline = this.successorDeadline()
    if (deadline !== undefined && this.deps.now() >= deadline) {
      this.bootAbort.abort()
    }
    return (
      !this.bootAbort.signal.aborted &&
      !this.stopping &&
      !this.terminating &&
      this.snap.phase !== 'handover_outgoing' &&
      this.snap.phase !== 'rolling_back'
    )
  }

  /** One ownership/READY/confirmation transition, including recovery after the first timeout. */
  private async completeBoot(expected: string): Promise<void> {
    if (this.bootHealthy || !this.canCompleteBoot()) return
    // A successor must never reclaim its predecessor; this hook only writes its own role.
    await this.deps.claimRole?.()
    if (!this.canCompleteBoot()) return
    this.bootHealthy = true
    this.finalizePendingGrant(expected)
    this.snap = {
      ...this.snap,
      phase: Object.keys(this.snap.refusals).length > 0 ? 'degraded' : 'running',
    }
    this.publish()
    this.publishReady()
    this.pruneStaleOldBundle(true)
    this.deps.notify('READY=1')
    this.deps.notify('WATCHDOG=1')
    this.lastPetMs = this.deps.now()
    await this.onBootHealthy?.(this.bootAbort.signal)
  }

  private async observeBootHealth(): Promise<void> {
    if (this.bootHealthy || this.bootExpected === undefined || !this.canCompleteBoot()) return
    if (this.bootObservation) return
    this.bootObservation = (async () => {
      const expected = this.bootExpected!
      const { healthy } = await this.probeBootHealth(expected)
      if (healthy && this.canCompleteBoot()) await this.completeBoot(expected)
    })()
    try {
      await this.bootObservation
    } catch (error) {
      log.error('later boot health observation failed', { err: error })
    } finally {
      this.bootObservation = undefined
    }
  }

  private startSupervisionLoop(): void {
    // NOT unref'd — the supervision loop is what keeps this process alive when no
    // child does. See invariant 3.
    this.tickTimer = setInterval(() => {
      void this.tick()
    }, 500)
  }

  /**
   * Drop a `.old` bundle left behind by something that had no parent to prune it
   * — the standalone `podium update` path, which retains the backup and has
   * nobody to declare the new bundle healthy (review finding 17). Only on a
   * HEALTHY, non-post-update boot: inside the post-update window `.old` is the
   * rollback target and the outgoing parent prunes it after its own gate.
   */
  private pruneStaleOldBundle(healthy: boolean): void {
    if (!healthy) return
    if (this.snap.postUpdateSinceMs !== undefined) return
    if (!oldBundlePresent(this.installDir)) return
    log.info('pruning a .old bundle left by an unsupervised install', {
      installDir: this.installDir,
    })
    pruneOldBundle(this.installDir)
  }

  private async readInstalledVersion(): Promise<string> {
    try {
      const { readFileSync } = await import('node:fs')
      return readFileSync(join(this.installDir, 'VERSION'), 'utf8').trim()
    } catch {
      return this.env.PODIUM_APP_VERSION ?? 'dev'
    }
  }

  private requiresDaemon(): boolean {
    return this.childOrder.includes('daemon')
  }

  /**
   * THE HEALTH GATE'S VERDICT, AND THE LAST PROBE BEHIND IT (POD-3224, q14).
   *
   * This gate decides whether a handover commits or a machine rolls back, and it
   * used to answer a bare boolean. A failure was logged as "boot health gate
   * failed" with the expected version and nothing else — so "the successor never
   * came up", "it came up on the wrong version" and "the server was fine but its
   * daemon never reconnected" were one indistinguishable outcome, on the path
   * where getting it wrong costs a rollback.
   *
   * The gate polls every 200 ms within the shared handover deadline, so only the OUTCOME is
   * logged, carrying the probe it was last refused by.
   */
  private async waitForHealthy(expectedVersion: string, deadline: () => number): Promise<boolean> {
    const startedAt = this.deps.now()
    const wantsDaemon = this.requiresDaemon()
    const wantsServer = this.childOrder.includes('server')
    let last: Record<string, unknown> = {}
    const settle = (ok: boolean, why: 'healthy' | 'timed-out' | 'terminating'): boolean => {
      const fields = {
        expectedVersion,
        phase: this.snap.phase,
        wantsServer,
        wantsDaemon,
        waitedMs: this.deps.now() - startedAt,
        ...last,
      }
      if (ok) log.info('parent health gate passed', fields)
      else if (why === 'terminating')
        log.info('parent health gate abandoned; shutting down', fields)
      else log.warn('parent health gate timed out', { ...fields, budgetMs: deadline() - startedAt })
      return ok
    }
    while (this.deps.now() < deadline()) {
      if (!this.canCompleteBoot()) return settle(false, 'terminating')
      const result = await this.probeBootHealth(expectedVersion)
      last = result.detail
      this.recordGateDetail(result.detail)
      if (!this.canCompleteBoot()) return settle(false, 'terminating')
      if (result.healthy) return settle(true, 'healthy')
      // The gate SUPERVISES while it waits (POD-3796). Nothing else can: the
      // tick is installed after `start()` returns from here. Without this a
      // child that crashed mid-boot was never restarted, so the frame the gate
      // is blocked on could not arrive and the budget was spent on a process
      // that no longer existed. The gate's own verdict is unchanged — it still
      // waits for THIS parent's child to prove itself on its private line, and
      // still ends in the degraded path if the deadline passes.
      await this.respawnDueChildren()
      await this.startHeldDaemon()
      await this.deps.sleep(200)
    }
    return settle(false, 'timed-out')
  }

  /**
   * The spawn shape of each child currently supervised, for the gate to assert.
   */
  private childSpawnFaults(): Partial<Record<SupervisedChild, SpawnShapeFault | undefined>> {
    const faults: Partial<Record<SupervisedChild, SpawnShapeFault | undefined>> = {}
    for (const child of this.childOrder) {
      const proc = this.childProcs.get(child)
      if (proc) faults[child] = this.spawnFaults.get(proc)
    }
    return faults
  }

  /**
   * What THIS parent's own children have proved on their private lines
   * (POD-3762). Every health question below is asked of that stack, and of no
   * other: a port, a pidfile and a health file are all names two live
   * incarnations share, and during a same-version handover the predecessor
   * answers to all three.
   */
  private proveOwnChildren(expectedVersion: string): OwnStackVerdict {
    return proveOwnStack({
      lifecycle: this.snap.lifecycle,
      supervises: this.childOrder,
      expectedVersion,
      spawnFaults: this.childSpawnFaults(),
    })
  }

  /** The loopback port to ask questions on: the one our own server bound. */
  private servingPort(): number {
    return this.snap.lifecycle?.server?.ready?.port ?? this.deps.port
  }

  /** Both initial and later checks use the same role-specific health proof. */
  private async probeBootHealth(expectedVersion: string): Promise<{
    healthy: boolean
    detail: Record<string, unknown> & { refusedBy?: GateRefusal }
  }> {
    const wantsDaemon = this.requiresDaemon()
    const own = this.proveOwnChildren(expectedVersion)
    if (!own.proved) {
      // A shape fault can never resolve: no frame is coming, so say why now
      // rather than let the whole budget expire looking like a slow boot.
      if (own.refusal.because === 'unspawnable') {
        log.error('a supervised child cannot report ready in the shape it was spawned', {
          ...own.refusal,
          expectedVersion,
        })
      }
      const refusedBy = own.refusal.child === 'daemon' ? this.heldDaemonRefusal() : undefined
      return { healthy: false, detail: { refusedBy: refusedBy ?? own.refusal } }
    }
    if (!this.childOrder.includes('server')) {
      if (!wantsDaemon) return { healthy: true, detail: {} }
      // The line proved WHICH daemon and WHAT VERSION. What it cannot carry is
      // whether that daemon reached its remote server and confirmed the grant it
      // booted with, so those still come from the connectivity record — now read
      // against our own child's pid rather than whichever daemon holds the role.
      const probe = await this.deps.probeDaemonHealth(own.stack.daemon)
      // The version is checked on BOTH sources on purpose: the line carries the
      // version the child was built as, the record carries the version it
      // reports running. A disagreement between the two is not health.
      const versionOk =
        expectedVersion === 'dev' || !expectedVersion || probe.appVersion === expectedVersion
      return {
        healthy: this.isSuccessor()
          ? isDaemonHandoverHealthy(probe, expectedVersion)
          : probe.connected && versionOk,
        detail: {
          refusedBy: probe.blockedReason
            ? { child: 'daemon', because: 'refused', reason: probe.blockedReason }
            : silentDaemon(probe),
          proved: own.stack,
          connected: probe.connected,
          appVersion: probe.appVersion,
          convergedVersion: probe.convergedVersion,
        },
      }
    }
    // A daemonless stack is proved by its own server alone: no process on such a
    // machine will ever set `daemonConnected` (POD-2732).
    if (!wantsDaemon) return { healthy: true, detail: { proved: own.stack } }
    // No fallback to the configured port: `proveOwnStack` only calls a server
    // proved once it has said where it bound, and asking a port we merely
    // assumed is the thing this gate exists to stop doing.
    const server = own.stack.server
    if (!server) {
      return { healthy: false, detail: { refusedBy: { child: 'server', because: 'no-port' } } }
    }
    const probe = await this.deps.probeHealth(server.port)
    const daemon = await this.deps.probeDaemonHealth(own.stack.daemon)
    return {
      // A target that restarted before its move was finished keeps its daemon on the old server,
      // which has yet to finish it (POD-9212): that daemon never connects here. Nor does the one
      // of the old server, restarted while the switch is open: waiting for it had systemd stop
      // that server every 90 seconds, and with it the only way to finish the move (POD-9224).
      healthy: isHandoverHealthy(own, probe, {
        requiresDaemon:
          this.daemonLocal && this.snap.lifecycle?.server?.degraded?.reason !== RECOVERY_ONLY,
      }),
      detail: {
        proved: own.stack,
        port: server.port,
        daemonConnected: probe.daemonConnected,
        refusedBy: daemon.blockedReason
          ? { child: 'daemon', because: 'refused', reason: daemon.blockedReason }
          : silentDaemon(daemon),
      },
    }
  }

  /** Why the daemon was not even started, for the verdict the predecessor reads. */
  private heldDaemonRefusal(): GateRefusal | undefined {
    if (!this.daemonHeld) return undefined
    const gate = this.daemonStartGate()
    if (gate.open) return undefined
    if (gate.refused) return { child: 'daemon', because: 'refused', reason: gate.refused }
    return {
      child: 'daemon',
      because: 'silent',
      reason: gate.waiting ?? 'no connection to the server yet',
    }
  }

  /**
   * Where a child's raw stdout/stderr goes.
   *
   * `inherit` under systemd (journald is the sink) and on a TTY (a foreground
   * `podium parent` should print). Otherwise per-role files, because under
   * detached persistence the parent's own stdout is `logs/parent.log`, and
   * inheriting it put server and daemon output there while `podium logs server`
   * tailed an empty `logs/server.log`.
   */
  private childStdio(child: SupervisedChild): SpawnOptions['stdio'] {
    if (this.env.NOTIFY_SOCKET || process.stdout.isTTY) return 'inherit'
    try {
      mkdirSync(logDir(), { recursive: true })
      const fd = openSync(join(logDir(), `${child}.log`), 'a')
      return ['ignore', fd, fd]
    } catch {
      return 'inherit'
    }
  }

  private async spawnChild(child: SupervisedChild): Promise<void> {
    if (this.stopping || this.terminating) return
    const { command, args } = installInvocation(child, {
      installBinary: this.installBinary,
      port: this.deps.port,
      env: this.env,
      // A parent with no server is a joined fleet member. `--local` there would
      // manufacture a host secret the remote source has never seen and turn a
      // legitimate pair code into `peerHelloRejected auth-failed`.
      localDaemon: this.daemonLocal,
    })
    const childEnv: NodeJS.ProcessEnv = {
      ...this.env,
      ...(this.deps.childEnv?.() ?? {}),
      PODIUM_PORT: String(this.deps.port),
      PODIUM_HOME: this.installDir,
      [MACHINE_UPDATE_GRANT_ENV]: this.updateGrantId,
      PODIUM_UNDER_PARENT: '1',
      [PARENT_HAS_SERVER_ENV]: this.childOrder.includes('server') ? '1' : '0',
      // A child's stdio is ours (see childStdio), so its records belong in the
      // same sink as ours. It cannot work that out for itself: the deletes below
      // remove the very evidence `resolveLoggingMode` reads, so state the answer
      // rather than leaving the child to infer it from a truncated env (POD-3177).
      [LOGGING_MODE_ENV]: resolveLoggingMode(this.env),
    }
    // Children must not inherit the parent's notify socket — the parent pets systemd.
    delete childEnv.NOTIFY_SOCKET
    delete childEnv.WATCHDOG_USEC
    delete childEnv.INVOCATION_ID
    // Nor the handover markers: a child is not a successor parent.
    delete childEnv[PARENT_SUCCESSOR_ENV]
    delete childEnv[PARENT_GENERATION_ENV]
    delete childEnv[PARENT_HANDOVER_EXPECTED_VERSION_ENV]
    delete childEnv[PARENT_POST_UPDATE_ENV]
    delete childEnv[PARENT_RELEASE_MIGRATIONS_ENV]
    delete childEnv[PARENT_HANDOVER_DEADLINE_ENV]
    delete childEnv[PARENT_HANDOVER_DEADLINE_CAP_ENV]
    delete childEnv[PARENT_HANDOVER_STALL_MS_ENV]
    // Nor a channel descriptor a Node-hosted parent was itself handed: the
    // child's line is the one spawned below, and it must be the only one it has.
    delete childEnv[NODE_CHANNEL_FD_ENV]

    log.info('spawning child', { child, command, args })
    const proc = this.deps.spawn(command, args, {
      env: childEnv,
      stdio: withLifecycleChannel(this.childStdio(child)),
      // Windows only, and the reason is in `detachSupervisedChild`. NOT unref'd:
      // detachment decides whether the child outlives us, and the exit handler
      // below is how we supervise it for as long as we are here to do so.
      detached: detachSupervisedChild(this.deps.platform),
    })
    this.childProcs.set(child, proc)
    if (child === 'server')
      this.serverStart = { ended: 0, ...this.serverStart, startedAtMs: this.deps.now() }
    const bundle = bundleIdentity(this.installDir)
    if (bundle) this.childBundles.set(proc, bundle)
    if (proc.pid) {
      this.snap = applyChildRunning(this.snap, child, proc.pid)
      this.publish()
    }
    this.childChannels.get(child)?.detach()
    const channel = attachChildChannel(proc, {
      identity: this.childIdentity(),
      now: this.deps.now,
      onReport: (report) => {
        this.noteBootProgress(child, report)
        this.snap = { ...this.snap, lifecycle: { ...this.snap.lifecycle, [child]: report } }
        this.publish()
      },
      onMessage: (message) => {
        // A boot step is already in the child's own log, with its timing.
        if (message.type === 'heartbeat' || message.type === 'progress') return
        log.info('child lifecycle report', { child, ...message })
      },
      onControlRequest: (request, reply) => this.onChannelControlRequest(child, request, reply),
    })
    this.childChannels.set(child, channel)
    this.snap = { ...this.snap, lifecycle: { ...this.snap.lifecycle, [child]: channel.report() } }
    this.publish()
    proc.once('exit', (code, signal) => {
      this.childProcs.delete(child)
      if (this.childChannels.get(child) === channel) {
        // The child is gone, so the line is gone — say so before detaching.
        // `exit` and `disconnect` are unordered, and detaching first would
        // leave the report saying `open` on every run where `exit` won.
        channel.close()
        channel.detach()
        this.childChannels.delete(child)
      }
      if (this.stopping || this.terminating || this.topologyStops.has(child)) return
      // Outgoing handover: the successor reclaims children via --takeover. Do not
      // treat those exits as crashes or schedule restarts that race the new parent.
      if (this.snap.phase === 'handover_outgoing') return
      this.snap = applyChildExit(this.snap, child, {
        exitCode: code,
        signal,
        nowMs: this.deps.now(),
        reason: channel.report().stopping?.reason,
        wasReady: channel.report().ready !== undefined,
      })
      if (child === 'server') this.noteServerEnded(code, signal, channel.report().stopping?.reason)
      this.publish()
      log.warn('supervised child exited', {
        child,
        code,
        signal,
        reason: channel.report().stopping?.reason,
        state: this.snap.children[child].status,
      })
      void this.considerRollback()
    })
  }

  private async tick(): Promise<void> {
    if (this.stopping || this.terminating) return
    await this.pollComponents()
    if (this.stopping || this.terminating) return
    await this.observeBootHealth()
    await this.startHeldDaemon()
    this.watchRolledBackDaemon()
    // One outstanding daemon probe at a time: the boot observation and this
    // idle refusal check share the probe, so a held probe is never re-entered.
    if (
      !this.childOrder.includes('server') &&
      this.requiresDaemon() &&
      this.snap.phase !== 'handover_outgoing' &&
      !this.bootObservation &&
      !this.daemonRefusalObservation
    ) {
      const pid = this.childProcs.get('daemon')?.pid
      if (pid !== undefined) {
        this.daemonRefusalObservation = this.deps.probeDaemonHealth({ pid })
        try {
          const probe = await this.daemonRefusalObservation
          this.daemonRefusalReporter?.(probe.blockedReason)
        } catch (error) {
          log.warn('idle daemon refusal probe failed', { err: error })
        } finally {
          this.daemonRefusalObservation = undefined
        }
      }
    }
    if (this.stopping || this.terminating) return
    // A failed boot stays supervised for topology rollback, but it never pets a
    // watchdog it did not arm with READY. Otherwise the first timer tick would
    // erase the distinction this boot gate establishes.
    if (this.bootHealthy) this.petWatchdog()
    if (this.snap.phase === 'handover_outgoing' || this.snap.phase === 'rolling_back') return
    await this.respawnDueChildren()
  }

  /**
   * Bring back every child whose crash backoff has come due.
   *
   * SHARED WITH THE BOOT GATE ON PURPOSE (POD-3796). This used to be inlined in
   * `tick`, which meant it did not exist yet while `start()` was blocked in
   * `waitForHealthy` — so a child that crashed DURING the boot gate stayed dead
   * for the rest of the 60s budget. Measured on ludovico 2026-09-09: 59.6s,
   * for a fault the first backoff rung would have cleared in 1s.
   *
   * The two callers are never live at the same time: `start()` awaits the gate
   * and only then installs the tick, so exactly one of them is driving restarts
   * at any moment and they cannot race each other onto the same child.
   */
  private async respawnDueChildren(): Promise<void> {
    const now = this.deps.now()
    for (const child of this.childOrder) {
      const state = this.snap.children[child]
      if (state.status !== 'restarting') continue
      if (state.nextAtMs > now) continue
      await this.spawnChild(child)
    }
  }

  /**
   * Pet the systemd watchdog — unless a component says it is RUNNING while its
   * progress token has been frozen long enough to call it wedged (§8, gap 9).
   * A stopped or degraded component always pets: degraded never bubbles.
   */
  private petWatchdog(): void {
    // ON THE WATCHDOG'S CADENCE, NOT THE SUPERVISION TICK'S. `sdNotify` shells
    // out to `systemd-notify`, so petting on every 500 ms tick forks two
    // processes a second for the life of the parent, ~90× more often than
    // WatchdogSec asks for. Half the window is systemd's own recommended margin.
    const now = this.deps.now()
    if (now - this.lastPetMs < this.petIntervalMs) return
    this.lastPetMs = now
    // A daemon-only sandbox has a separate parent event loop. Once ready, the
    // child's five-second heartbeat proves that its own loop still runs, even
    // while slow probes or a server reconnect are pending. Allow a minute of
    // silence before withholding notifications. systemd supplies the final
    // deadline, and a fresh beat resumes notifications without a restart.
    if (
      this.env.PODIUM_CLOUD_MACHINE === '1' &&
      !this.childOrder.includes('server') &&
      this.snap.children.daemon.status === 'running'
    ) {
      const daemon = this.lifecycle('daemon')
      if (daemon?.ready) {
        const silentMs = now - Math.max(daemon.ready.atMs, daemon.lastHeartbeatMs ?? 0)
        if (silentMs > 60_000) {
          log.warn('withholding sandbox watchdog notification until the daemon responds', {
            silentMs,
          })
          return
        }
      }
    }
    const decision = watchdogPetDecision({
      ...(this.lastProbeJanitor ? { janitor: this.lastProbeJanitor } : {}),
      advance: this.advance,
      nowMs: this.deps.now(),
      ...(this.deps.componentWedgedMs !== undefined
        ? { wedgedAfterMs: this.deps.componentWedgedMs }
        : {}),
    })
    this.advance = decision.advance
    if (decision.wedged) {
      log.error('withholding watchdog pet — a component is running but not advancing', {
        janitor: this.lastProbeJanitor,
      })
      return
    }
    if (decision.pet) this.deps.notify('WATCHDOG=1')
  }

  private lastProbeJanitor: HandoverHealthProbe['janitor']

  /**
   * Refresh the component-advance signal the watchdog rule reads. Runs on the
   * supervision loop at a much slower cadence than the tick — one HTTP call per
   * 500 ms tick would be a self-inflicted load.
   */
  private lastComponentPollMs = 0
  private async pollComponents(): Promise<void> {
    const now = this.deps.now()
    if (now - this.lastComponentPollMs < 15_000) return
    this.lastComponentPollMs = now
    const probe = await this.deps.probeHealth(this.servingPort())
    this.lastProbeJanitor = probe.janitor
  }

  private appliedUpdateMigrations(): AppliedUpdateMigration[] | undefined {
    try {
      // The server writes <state>/runtime/machine-update-migrations/<sha256(grantId)>.json.
      // Read fresh for this grant: a successor may have migrated since our last tick,
      // even if the machine's assignment no longer includes a server.
      const runtimeDir = join(this.deps.stateDir ?? stateDir(), 'runtime')
      const journal = readMachineUpdateJournal(runtimeDir)
      const grantId = this.updateGrantId ?? journal?.grant.grantId
      if (!grantId) return []
      return journal?.grant.grantId === grantId
        ? journal.appliedMigrations
        : readAppliedUpdateMigrations(runtimeDir, grantId)
    } catch (error) {
      log.error('could not read applied migration journal', { err: error })
      return undefined
    }
  }

  private async considerRollback(): Promise<void> {
    if (!isPostUpdateCrashLoop(this.snap, this.deps.now())) return
    const decision = rollbackDecision({
      crashLoop: true,
      oldBundlePresent: oldBundlePresent(this.installDir),
      appliedMigrations: this.appliedUpdateMigrations(),
    })
    if (decision.action === 'continue') return
    if (decision.action === 'unavailable') {
      this.reportRollbackUnavailable(
        decision.why,
        'the children kept crashing after the update was installed',
      )
      return
    }
    await this.rollback('the children kept crashing after the update was installed')
  }

  /**
   * Say WHY the machine is stuck on a release it cannot undo (decision 4).
   *
   * Logging alone is not a report: nothing reads the parent's journal, and the
   * process that would have told the user died with the update. The note goes on
   * disk for the next server to boot, which folds it into the update operation
   * it adopts — see {@link writeParentOutcome}.
   */
  private reportRollbackUnavailable(why: string, because: string): void {
    log.error('rollback unavailable', {
      why,
      because,
      releaseHadMigrations: this.deps.releaseHadMigrations,
    })
    this.updateReporter?.({ detail: why, reasonCode: rollbackRefusalCode(why) })
    this.snap = markRollbackUnavailable(this.snap, why)
    this.publish()
    try {
      writeParentOutcome(
        {
          at: new Date(this.deps.now()).toISOString(),
          outcome: 'rollback-unavailable',
          why: `${why} (${because})`,
        },
        this.deps.stateDir,
      )
      // THE NOTE IS THE ONLY THING THAT CROSSES TO THE NEXT SERVER, and the
      // next server folds it into the operation it adopts. Recording that it was
      // written is what distinguishes "the successor never mentioned a rollback"
      // from "the note was never on disk to be read".
      log.info('parent wrote its outcome note for the next server to read', {
        outcome: 'rollback-unavailable',
        path: parentOutcomePath(this.deps.stateDir),
      })
    } catch (error) {
      log.error('could not write the parent outcome report', { err: error })
    }
  }

  /**
   * Restore `.old`, restart children on it, clear post-update arming, report.
   *
   * A CHILD THAT ALREADY RUNS FROM `.old` IS LEFT RUNNING (POD-9188). A successor that never
   * started its daemon left the old one alone, and it is the thing the rollback wants back.
   */
  async rollback(because = 'a post-update crash loop'): Promise<void> {
    this.bootAbort.abort()
    this.snap = { ...this.snap, phase: 'rolling_back' }
    this.publish()
    log.warn('rolling back to .old bundle', { because })
    const restoring = bundleIdentity(oldBundlePath(this.installDir))
    const kept = this.childOrder.filter((child) => {
      const proc = this.childProcs.get(child)
      return (
        restoring !== undefined &&
        proc !== undefined &&
        proc.exitCode === null &&
        this.childBundles.get(proc) === restoring
      )
    })
    await this.stopChildren(kept)
    // A server can finish its migration while graceful shutdown is in flight.
    // Re-read the execution witness after stopping writers, immediately before
    // restoring code; the earlier crash-loop/handover check was only admission.
    const decision = rollbackDecision({
      crashLoop: true,
      oldBundlePresent: oldBundlePresent(this.installDir),
      appliedMigrations: this.appliedUpdateMigrations(),
    })
    if (decision.action === 'unavailable') {
      this.reportRollbackUnavailable(decision.why, because)
      // The bundle stays the new one, so a child of the old one has to make room after all.
      await this.stopChildren()
      for (const child of this.childOrder) await this.spawnChild(child)
      return
    }
    restoreOldBundle(this.installDir)
    const restored = await this.readInstalledVersion()
    log.warn('rolled back; the machine is on the previous bundle again', {
      because,
      version: restored,
    })
    this.updateReporter?.(
      {
        reasonCode: 'rolled-back',
        detail: `Update rolled back to ${restored} because ${because}.`,
      },
      restored,
    )
    const before = this.snap
    this.snap = clearPostUpdate(emptyParentSnapshot('booting'))
    for (const child of kept) {
      this.snap = {
        ...this.snap,
        children: { ...this.snap.children, [child]: before.children[child] },
        lifecycle: { ...this.snap.lifecycle, [child]: before.lifecycle?.[child] },
      }
    }
    this.publish()
    this.writeRolledBackOutcome(restored, because)
    for (const child of this.childOrder) {
      // One that was kept may have ended meanwhile.
      if (!this.childProcs.has(child)) await this.spawnChild(child)
    }
    this.snap = { ...this.snap, phase: 'running' }
    this.publish()
    if (this.requiresDaemon())
      this.rolledBack = {
        version: restored,
        because,
        deadlineMs: this.deps.now() + ROLLED_BACK_DAEMON_MS,
      }
  }

  private writeRolledBackOutcome(version: string, because: string, daemonFault?: string): void {
    try {
      writeParentOutcome(
        {
          at: new Date(this.deps.now()).toISOString(),
          outcome: 'rolled-back',
          why:
            `the update was rolled back because ${because}; the machine is running ${version} again` +
            (daemonFault ? `, but its daemon cannot start: ${daemonFault}` : ''),
          version,
        },
        this.deps.stateDir,
      )
      log.info('parent wrote its outcome note for the next server to read', {
        outcome: 'rolled-back',
        version,
        path: parentOutcomePath(this.deps.stateDir),
      })
    } catch (error) {
      log.error('could not write the parent outcome report', { err: error })
    }
  }

  /**
   * "ROLLED BACK" IS NOT "WORKS AGAIN" (POD-9188). The machine whose old daemon could not open
   * the migrated database reported a clean rollback and stayed offline. So the report is
   * followed up: once when the restored daemon turns out not to start, and once more if it does.
   */
  private watchRolledBackDaemon(): void {
    const watch = this.rolledBack
    if (!watch || this.snap.phase === 'handover_outgoing') return
    const state = this.snap.children.daemon
    const report = this.snap.lifecycle?.daemon
    const up = state.status === 'running' && report?.ready !== undefined && !report.stopping
    const say = (fault?: string): void => {
      this.updateReporter?.(
        {
          reasonCode: 'rolled-back',
          detail:
            `Update rolled back to ${watch.version} because ${watch.because}.` +
            (fault ? ` Its daemon cannot start: ${fault}.` : ''),
        },
        watch.version,
      )
      this.writeRolledBackOutcome(watch.version, watch.because, fault)
    }
    if (up || !this.requiresDaemon()) {
      if (watch.reported) say()
      this.rolledBack = undefined
      return
    }
    // A refusal is final; anything else gets the time a start may take.
    const fault =
      state.status === 'refused'
        ? state.reason
        : this.deps.now() >= watch.deadlineMs
          ? ((state.status === 'restarting' ? state.reason : undefined) ??
            'it did not report ready')
          : undefined
    if (!fault || watch.reported) return
    watch.reported = fault
    log.error('the machine was rolled back, but its daemon cannot start', {
      version: watch.version,
      reason: fault,
    })
    say(fault)
  }

  /**
   * Self-handover: spawn a new parent from the install path, wait until it is
   * healthy on the expected version, re-declare MAINPID, then exit. An observed
   * successor exit is an immediate failed handover; it takes the same rollback
   * decision as a health timeout rather than leaving the old parent waiting for
   * a process that cannot become healthy.
   *
   * The successor is spawned DETACHED (its own process group) so a signal aimed
   * at this parent's group cannot hit it, and it is NOT given the `parent` role
   * to claim until its own health gate passes — see invariant 2. MAINPID is
   * declared only after the gate: declaring it up front pointed systemd at a
   * process that might never become healthy, and nothing ever pointed it back.
   */
  async handover(expectedVersion: string): Promise<void> {
    if (this.stopping || this.terminating) return
    this.handedOver = true
    this.rolledBack = undefined
    this.bootAbort.abort()
    const startedAt = this.deps.now()
    const stallMs = this.deps.handoverTimeoutMs ?? HANDOVER_HEALTH_TIMEOUT_MS
    const initialDeadline = startedAt + stallMs
    const capMs = startedAt + Math.max(stallMs, this.deps.handoverMaxMs ?? HANDOVER_MAX_MS)
    // The initial deadline doubles as this attempt's identity in the verdict file.
    this.outgoingDeadline = initialDeadline
    let deadline = initialDeadline
    let deferred: UpdateFailure | undefined
    const priorPhase = this.snap.phase
    // BEFORE the phase change, so `handover_outgoing` is never announced, and
    // before the spawn below, so there is no instant at which both incarnations
    // are dialling the coordinator (POD-3765).
    this.cedeFleetSocket()
    this.snap = beginHandoverOutgoing(markPostUpdate(this.snap, this.deps.now()), expectedVersion)
    this.publish()

    const { command, args } = installInvocation('parent', {
      installBinary: this.installBinary,
      port: this.deps.port,
      env: this.env,
    })
    const childEnv: NodeJS.ProcessEnv = {
      ...this.env,
      PODIUM_PORT: String(this.deps.port),
      PODIUM_HOME: this.installDir,
      [MACHINE_UPDATE_GRANT_ENV]: this.updateGrantId,
      [PARENT_SUCCESSOR_ENV]: '1',
      // The successor is the NEXT incarnation of this machine's parent, and it
      // has to be able to say so before it says anything else: from here until
      // this parent exits both of them are dialling the same server, and the
      // one on its way out must not be able to write the row (POD-3752).
      ...(this.deps.supervisorGeneration !== undefined
        ? { [PARENT_GENERATION_ENV]: String(this.deps.supervisorGeneration + 1) }
        : {}),
      [PARENT_HANDOVER_DEADLINE_ENV]: String(initialDeadline),
      [PARENT_HANDOVER_DEADLINE_CAP_ENV]: String(capMs),
      [PARENT_HANDOVER_STALL_MS_ENV]: String(stallMs),
      [PARENT_HANDOVER_EXPECTED_VERSION_ENV]: expectedVersion,
      [PARENT_POST_UPDATE_ENV]: '1',
      // Preserve release metadata for diagnostics, independently of execution receipts.
      ...(this.deps.releaseHadMigrations !== undefined
        ? { [PARENT_RELEASE_MIGRATIONS_ENV]: this.deps.releaseHadMigrations ? '1' : '0' }
        : {}),
    }
    // Successor inherits NOTIFY_SOCKET so it can READY + MAINPID under the same unit.

    log.info('spawning successor parent', { command, args, expectedVersion })
    const successor = this.deps.spawn(command, args, {
      env: childEnv,
      stdio: this.childStdio('server') === 'inherit' ? 'inherit' : 'ignore',
      detached: true,
    })
    this.successor = successor
    successor.unref?.()
    const successorPid = successor.pid
    if (!successorPid) {
      this.successor = undefined
      this.abandonHandover(priorPhase)
      throw new Error('handover failed: successor parent spawned without a pid')
    }
    this.deps.reportSuccessorPid?.(successorPid)

    let successorExited = successor.exitCode !== null
    const onSuccessorExit = (): void => {
      successorExited = true
    }
    successor.once('exit', onSuccessorExit)
    const abortAfterSuccessorExit = async (): Promise<never> => {
      const because = `the successor exited before becoming healthy on ${expectedVersion}`
      await this.abortHandover(successor, expectedVersion, priorPhase, because)
      throw new UpdateGateError(this.successorFailure(successor.pid, because))
    }

    try {
      const wantsServer = this.childOrder.includes('server')
      const wantsDaemon = this.requiresDaemon()
      // Re-read the successor's stretch BEFORE judging the clock: a long poll
      // gap must not end a handover whose boot moved the deadline meanwhile.
      for (;;) {
        deadline = this.followSuccessorDeadline(successorPid, deadline, capMs, expectedVersion)
        if (this.deps.now() >= deadline) break
        if (this.terminating) return
        if (successorExited || successor.exitCode !== null) {
          return await abortAfterSuccessorExit()
        }
        // The successor's own children are on ITS lines, not ours, so this stays
        // an outside observation. It is corroboration, not the proof: the proof
        // is `successorReady` below, which the successor writes only once its
        // own channel gate passed (POD-3762).
        const healthy = wantsServer
          ? isSuccessorObservedHealthy(
              await this.deps.probeHealth(this.deps.port),
              expectedVersion,
              { requiresDaemon: wantsDaemon },
            )
          : wantsDaemon
            ? isDaemonHandoverHealthy(await this.deps.probeDaemonHealth(), expectedVersion)
            : liveRecord('parent')?.pid === successorPid
        if (this.stopping || this.terminating) return
        if (successorExited || successor.exitCode !== null) {
          return await abortAfterSuccessorExit()
        }
        deadline = this.followSuccessorDeadline(successorPid, deadline, capMs, expectedVersion)
        if (this.deps.now() >= deadline) break
        if (healthy && this.successorReady(successorPid, expectedVersion)) {
          // The gate has passed: NOW tell systemd where its main process moved.
          // nginx-reload pattern, but strictly after health, never before.
          this.deps.notify(`MAINPID=${successorPid}`)
          this.mainPidDeclared = true
          pruneOldBundle(this.installDir)
          clearParentRequest()
          this.stopping = true
          this.movedNotice?.stop()
          this.movedNotice = undefined
          if (this.tickTimer) clearInterval(this.tickTimer)
          // Successor owns children; do not SIGTERM them — just exit.
          this.childProcs.clear()
          for (const channel of this.childChannels.values()) channel.detach()
          this.childChannels.clear()
          this.successor = undefined
          log.info('handover complete; old parent exiting', { successorPid, expectedVersion })
          await this.deps.onExit?.(0)
          if (this.deps.exit) this.deps.exit(0)
          else process.exit(0)
          return
        }
        await this.deps.sleep(250)
      }
      if (this.stopping || this.terminating) return
      const timedOut = this.handoverTimeoutFailure(successorPid, startedAt)
      const outcome = await this.abortHandover(
        successor,
        expectedVersion,
        priorPhase,
        undefined,
        timedOut,
        {
          // Only a slow boot is worth a second attempt; a refusal would repeat.
          deferUnavailable:
            timedOut.reasonCode === 'handover-timeout' &&
            this.handoverRetriedFor !== expectedVersion,
        },
      )
      if (outcome !== 'deferred') throw new UpdateGateError(timedOut)
      deferred = timedOut
    } finally {
      successor.removeListener('exit', onSuccessorExit)
      try {
        unlinkSync(this.gateVerdictPath(successorPid))
      } catch {}
    }
    if (deferred) await this.finishHandoverAfterReclaim(expectedVersion, deferred)
  }

  /** The version whose handover was already retried once after a reclaim. */
  private handoverRetriedFor: string | undefined

  /**
   * FINISH WHAT THE SLOW BOOT STARTED (POD-6618).
   *
   * Reached only after a TIMEOUT whose release cannot be rolled back: its
   * migrations ran, so the release on disk is the only one this database can
   * serve, and `abortHandover` has just respawned the children from it. On
   * ludovico that stack was healthy 20 s later while this parent sat on the old
   * version having already declared the update stuck, and nothing could ever
   * confirm it. So the verdict waits: if the children come up healthy on the
   * target, hand over to it once more (its second boot is the fast one); only
   * if they do not, or that handover fails too, report what happened.
   */
  private async finishHandoverAfterReclaim(
    expectedVersion: string,
    timedOut: UpdateFailure,
  ): Promise<void> {
    this.handoverRetriedFor = expectedVersion
    const healthy = await this.waitForReclaimedHealth(expectedVersion)
    if (this.stopping || this.terminating) return
    if (healthy) {
      log.warn(
        'the new version is healthy under this parent after a slow handover; handing over again',
        {
          expectedVersion,
        },
      )
      await this.handover(expectedVersion)
      return
    }
    const because = `the successor parent never became healthy on ${expectedVersion}`
    this.updateReporter?.(timedOut)
    const decision = rollbackDecision({
      crashLoop: true,
      oldBundlePresent: oldBundlePresent(this.installDir),
      appliedMigrations: this.appliedUpdateMigrations(),
    })
    if (decision.action === 'unavailable') this.reportRollbackUnavailable(decision.why, because)
    throw new UpdateGateError(timedOut)
  }

  /**
   * Whether this parent's own (just respawned) children prove a healthy stack on
   * `expectedVersion`, waiting one stall window, stretched by their boot steps
   * up to the handover cap. The supervision tick restarts a child that dies.
   */
  private async waitForReclaimedHealth(expectedVersion: string): Promise<boolean> {
    const startedAt = this.deps.now()
    const stallMs = this.deps.handoverTimeoutMs ?? HANDOVER_HEALTH_TIMEOUT_MS
    const capMs = startedAt + Math.max(stallMs, this.deps.handoverMaxMs ?? HANDOVER_MAX_MS)
    // These children's steps are new to THIS boot, whatever the parent saw before.
    this.bootStagesSeen.clear()
    this.bootProgress = undefined
    for (;;) {
      if (this.stopping || this.terminating) return false
      const progress = this.lastBootProgress()
      const deadline = Math.min(
        capMs,
        Math.max(startedAt + stallMs, progress ? progress.atMs + stallMs : 0),
      )
      if (this.deps.now() >= deadline) break
      const { healthy } = await this.probeBootHealth(expectedVersion)
      if (healthy) return true
      await this.deps.sleep(500)
    }
    log.warn('the respawned stack did not become healthy on the new version', { expectedVersion })
    return false
  }

  /**
   * Stretch this parent's handover deadline to the successor's own, as its gate
   * verdict file reports it, never past `capMs`. The successor moves its
   * deadline only on boot progress, so following it is following the boot.
   */
  private followSuccessorDeadline(
    successorPid: number,
    deadline: number,
    capMs: number,
    expectedVersion: string,
  ): number {
    const stretch = this.successorStretch(successorPid)
    if (!stretch) return deadline
    const next = Math.min(capMs, Math.max(deadline, stretch.until))
    if (next > deadline && stretch.stage !== this.lastFollowedStage) {
      this.lastFollowedStage = stretch.stage
      log.info('handover deadline extended while the successor boots', {
        successorPid,
        expectedVersion,
        stage: stretch.stage,
        deadlineInMs: next - this.deps.now(),
        capInMs: capMs - this.deps.now(),
      })
    }
    return next
  }
  private lastFollowedStage: string | undefined

  /**
   * THE HONEST NAME FOR RUNNING OUT OF TIME (POD-6618). The successor's last
   * gate refusal says what it was still waiting for, and stays in the detail;
   * but the outcome is a timeout, and naming it after the child it happened to
   * be waiting on ("daemon-silent") reads as a broken daemon.
   */
  private handoverTimeoutFailure(successorPid: number, startedAt: number): UpdateFailure {
    const last = this.successorFailure(successorPid)
    // A DEFINITE refusal (refused by the server, wrong version, cannot report)
    // is not a slow boot, and keeps its own name: waiting longer would not
    // have changed it. Only "still waiting" verdicts become a timeout.
    if (!isStillWaiting(last.reasonCode)) return last
    const stage = this.successorStretch(successorPid)?.stage
    const waitedS = Math.round((this.deps.now() - startedAt) / 1000)
    return {
      reasonCode: 'handover-timeout',
      detail:
        `The new version did not become healthy within the handover deadline (${waitedS} s` +
        `${stage ? `; last boot step: ${stage}` : ''}). ${last.detail}`,
    }
  }

  /**
   * The successor never got healthy (or exited before it could). Kill it when
   * necessary, take supervision back, and put the machine on a version that
   * works.
   *
   * "THE VERSION THAT WORKS" IS NOT THE ONE ON DISK. The swap ran before the
   * handover was asked for, so the install path already holds the release the
   * successor just failed to boot; children respawned from it are respawned onto
   * the suspect bundle. The first cut did exactly that AND cleared the
   * post-update arming on the way, which meant the crash loop that followed
   * could never reach `considerRollback` — the rollback substrate was disarmed
   * on the one path it exists for (re-review R2).
   *
   * So a `.old` bundle on disk changes what an abort means. `.old` is retained
   * by the swap and pruned only once a successor has proved healthy, so its
   * presence says: an unproven release is installed and its predecessor is still
   * here. Then this is a release failure, and decision 4 decides —
   *   - no migrations: restore `.old` and come back on it, and report it;
   *   - migrations, or an unknown migration fact: the arming STAYS (so later
   *     crashes still reach `considerRollback`), the parent goes degraded, and
   *     it says why rather than sitting on a broken release silently.
   * With no `.old` there was no retained predecessor to go back to — a plain
   * handover, or one whose backup was already pruned — and the old behaviour is
   * right: drop the arming and take the children back.
   *
   * Rolling back on a failed handover is deliberately eager: a handover fails
   * because the successor could not serve before its deadline or exited before
   * becoming healthy, and the cost of being wrong is one re-download on the
   * next attempt, against a machine left on a release that has already failed
   * to boot once.
   */
  private async abortHandover(
    successor: ChildProcess,
    expectedVersion: string,
    priorPhase: ParentSnapshot['phase'],
    because = `the successor parent never became healthy on ${expectedVersion}`,
    known?: UpdateFailure,
    opts: { deferUnavailable?: boolean } = {},
  ): Promise<'reported' | 'deferred'> {
    const failure = known ?? this.successorFailure(successor.pid, because)
    // A deferrable verdict is reported below, once the rollback decision says
    // whether it is final; anything else is reported first, as it always was.
    if (!opts.deferUnavailable) this.updateReporter?.(failure)
    log.error('handover failed — reclaiming supervision on the previous version', {
      successorPid: successor.pid,
      expectedVersion,
    })
    try {
      if (successor.exitCode === null) successor.kill('SIGTERM')
      const deadline = this.deps.now() + 5_000
      while (this.deps.now() < deadline && successor.exitCode === null) {
        await this.deps.sleep(100)
      }
      if (successor.exitCode === null) successor.kill('SIGKILL')
    } catch {
      /* the successor may already be gone */
    }
    this.successor = undefined
    if (this.mainPidDeclared) {
      this.deps.notify(`MAINPID=${process.pid}`)
      this.mainPidDeclared = false
    }
    /**
     * TAKE THE NAME BACK BEFORE ANYTHING ELSE (POD-2721).
     *
     * MAINPID above points systemd back at this process; this points the rest of
     * Podium back at it. The successor claimed the `parent` pidfile on its way
     * up and its exit cleanup deleted it on the way down, so unless this parent
     * re-registers, the machine spends the rest of its uptime supervised by a
     * process nothing can find — and a coordinator nothing can find reports no
     * build and shows as offline in its own fleet.
     *
     * FIRST, because it is the fact every later step assumes: the children this
     * method is about to respawn will read it during their own boot.
     *
     * AND NEVER FATAL. A failed write is a discovery problem; refusing to resume
     * supervision over it would be an outage. The stack comes back either way,
     * and the failure is logged where an operator can see it.
     */
    try {
      await this.deps.reclaimRole?.()
    } catch (error) {
      log.error('could not take the parent role back after a failed handover', { err: error })
    }
    try {
      this.deps.reclaimUpdateControl?.()
    } catch (error) {
      log.error('could not restore supervisor control endpoint after a failed handover', {
        err: error,
      })
    }
    const decision = oldBundlePresent(this.installDir)
      ? rollbackDecision({
          crashLoop: true,
          oldBundlePresent: true,
          appliedMigrations: this.appliedUpdateMigrations(),
        })
      : ({ action: 'continue' } as const)

    const deferring = opts.deferUnavailable === true && decision.action === 'unavailable'
    const failureReason = `${because}: ${failure.detail}`
    if (opts.deferUnavailable && !deferring) this.updateReporter?.(failure)
    if (decision.action === 'rollback') {
      // Leave `handover_outgoing` first: `rollback()` respawns children, and
      // spawns are suppressed while a handover is nominally in flight.
      this.abandonHandover(priorPhase, { keepPostUpdate: true })
      await this.rollback(failureReason)
      return 'reported'
    }
    if (decision.action === 'unavailable') {
      this.abandonHandover(priorPhase, { keepPostUpdate: true })
      // Deferred: `finishHandoverAfterReclaim` reports it if the retry cannot happen.
      if (!deferring) this.reportRollbackUnavailable(decision.why, failureReason)
    } else {
      this.abandonHandover(priorPhase)
    }
    // This machine stays on the installed bundle. A child the successor never got to replace
    // still runs the previous one, and would never prove healthy on this version.
    const installed = bundleIdentity(this.installDir)
    const current = this.childOrder.filter((child) => {
      const proc = this.childProcs.get(child)
      return proc !== undefined && this.childBundles.get(proc) === installed
    })
    await this.stopChildren(current)
    // Whatever the successor reclaimed is not running under anybody now.
    for (const child of this.childOrder) {
      if (this.childProcs.has(child)) continue
      await this.spawnChild(child)
    }
    return deferring ? 'deferred' : 'reported'
  }

  /**
   * Leave `handover_outgoing` so the tick and the exit handler work again.
   *
   * `keepPostUpdate` holds the rollback window open across an abort: the release
   * on disk is still unproven, so the crashes that follow are still post-update
   * crashes and must still be counted as such.
   */
  private abandonHandover(
    priorPhase: ParentSnapshot['phase'],
    opts: { keepPostUpdate?: boolean } = {},
  ): void {
    const phase =
      Object.keys(this.snap.refusals).length > 0
        ? 'degraded'
        : priorPhase === 'handover_outgoing' || priorPhase === 'handover_incoming'
          ? 'running'
          : priorPhase
    const next = { ...this.snap, phase }
    this.snap = opts.keepPostUpdate ? next : clearPostUpdate(next)
    // The handover is off, so this parent speaks for the machine again — from
    // HERE, after the phase is restored, so the first thing the coordinator
    // hears is what this parent came back to and not the handover it abandoned.
    // Every abort path funnels through this method, including the one where the
    // successor never got a pid, which is why the resume lives here (POD-3765).
    this.resumeFleetSocket()
    this.publish()
  }

  /**
   * Hand the machine's supervisor socket over, and take it back.
   *
   * NEVER FATAL, on the same reasoning as `reclaimRole` in `abortHandover`: a
   * connection that will not close is a reporting problem, and one that will
   * not redial is a discovery problem, but a throw from either would abandon a
   * handover mid-flight or derail the rollback that is putting the machine back
   * on a version that works. The dialer retries on its own; the update journal
   * is on disk either way.
   */
  private cedeFleetSocket(): void {
    try {
      this.deps.cedeFleetSocket?.()
    } catch (error) {
      log.warn('could not cede the machine supervisor socket for the handover', { err: error })
    }
  }

  private resumeFleetSocket(): void {
    try {
      this.deps.resumeFleetSocket?.()
    } catch (error) {
      log.error('could not take the machine supervisor socket back', { err: error })
    }
  }

  private async stopChildren(except: readonly SupervisedChild[] = []): Promise<void> {
    const wasStopping = this.stopping
    this.stopping = true
    const leaving = (): SupervisedChild[] =>
      [...this.childProcs.keys()].filter((child) => !except.includes(child))
    for (const child of [...this.childOrder].reverse()) {
      if (except.includes(child)) continue
      const proc = this.childProcs.get(child)
      if (!proc || proc.exitCode !== null) continue
      try {
        this.childChannels.get(child)?.stop('parent stopping')
        proc.kill('SIGTERM')
      } catch {
        /* already gone */
      }
    }
    const deadline = this.deps.now() + 5_000
    while (this.deps.now() < deadline && leaving().length > 0) {
      await this.deps.sleep(50)
    }
    for (const child of leaving()) {
      const proc = this.childProcs.get(child)
      if (proc?.exitCode === null) {
        try {
          proc.kill('SIGKILL')
        } catch {
          /* already gone */
        }
      }
    }
    for (const child of leaving()) this.childProcs.delete(child)
    this.stopping = wasStopping
  }

  async stop(): Promise<void> {
    this.bootAbort.abort()
    this.movedNotice?.stop()
    this.movedNotice = undefined
    if (this.bootDeadlineTimer) clearTimeout(this.bootDeadlineTimer)
    if (this.tickTimer) {
      clearInterval(this.tickTimer)
      this.tickTimer = undefined
    }
    this.stopping = true
    await this.stopChildren()
    this.stopping = true
    this.snap = { ...this.snap, phase: 'stopping' }
    this.publish()
  }

  /** Components projection for `/version` and the desktop shell. */
  components(): ReturnType<typeof componentsProjection> {
    return componentsProjection(this.snap)
  }
}
