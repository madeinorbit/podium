/**
 * Thin parent process policy: supervise server + daemon children, classify
 * exits, gate self-handover health, and decide post-update rollback.
 *
 * Spec: docs/internal/superpowers/specs/2026-08-20-updater-convergence-spec.md
 * §3, §8 dispositions 4/6/7–11/15/24, §8c decisions 4/12. [POD-2505]
 *
 * Pure decision helpers live here so unit tests exercise the state machine
 * without real processes. The process-driving loop is {@link ParentProcess}.
 */

import type {
  MachineServiceAssignment,
  MachineServiceReport,
  MachineServiceStatus,
} from '@podium/model'
import type { ChildLifecycleReport, LifecycleRole } from './lifecycle-channel'

/** Children the parent owns directly. The server supervises its background worker. */
export type SupervisedChild = 'server' | 'daemon'

/** Exit class for a supervised child (spec §8 component-failure policy). */
export type ChildExitClass = 'crash' | 'refusal'

/** systemd-compatible refusal exit (EX_CONFIG). */
export const CHILD_REFUSAL_EXIT_CODE = 78

/** Default backoff ladder for crash restarts (ms). */
export const CRASH_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const

/** How many post-update crashes within the window trigger rollback consideration. */
export const POST_UPDATE_CRASH_LOOP_THRESHOLD = 3
export const POST_UPDATE_CRASH_WINDOW_MS = 60_000

export type ChildRuntimeState =
  | { status: 'stopped' }
  | { status: 'starting' }
  /** `failedStarts`: how often in a row the child ended before it reported ready. */
  | { status: 'running'; pid: number; failedStarts?: number }
  | {
      status: 'restarting'
      attempts: number
      nextAtMs: number
      failedStarts?: number
      /** What the child said when it ended, when it said something. */
      reason?: string
    }
  | { status: 'refused'; reason: string; exitCode: number }
  | { status: 'stopping' }

export type ParentPhase =
  | 'booting'
  | 'running'
  | 'degraded'
  | 'handover_outgoing'
  | 'handover_incoming'
  | 'rolling_back'
  | 'stopping'

export interface ParentSnapshot {
  phase: ParentPhase
  children: Record<SupervisedChild, ChildRuntimeState>
  /** Expected install version the handover health gate must observe. */
  expectedVersion?: string
  /** Wall-clock ms of the most recent successful bundle swap (undefined = not post-update). */
  postUpdateSinceMs?: number
  /** Crash timestamps (ms) recorded while postUpdateSinceMs is set. */
  postUpdateCrashes: number[]
  /** Component refusals currently holding the stack degraded. */
  refusals: Partial<Record<SupervisedChild | 'janitor', string>>
  /**
   * Why this machine is stuck on a release it cannot undo (decision 4).
   *
   * NOT a per-child fact, which is why it is not a refusal: the children may be
   * perfectly healthy on the release nobody can roll back, and a child coming up
   * must not clear it. Set when a rollback was refused, cleared only when the
   * post-update window closes or the rollback actually happens.
   */
  rollbackUnavailable?: string
  /**
   * What each child has said on its private line to this parent (POD-3761):
   * ready with its version and port, degraded, stopping, and when it last
   * heartbeat. Absent for a child spawned before its channel attached. This is
   * the handover gate's evidence — see {@link proveOwnStack}.
   */
  lifecycle?: Partial<Record<SupervisedChild, ChildLifecycleReport>>
}

export function emptyParentSnapshot(phase: ParentPhase = 'booting'): ParentSnapshot {
  return {
    phase,
    children: {
      server: { status: 'stopped' },
      daemon: { status: 'stopped' },
    },
    postUpdateCrashes: [],
    refusals: {},
  }
}

/** Priority order for first boot and restore: server before daemon. */
export const CHILD_START_ORDER: readonly SupervisedChild[] = ['server', 'daemon']

/**
 * Classify a child exit. Refusal exits stay stopped + DEGRADED; everything else
 * is a crash and restarts with backoff. Signal deaths are always crashes.
 */
export function classifyChildExit(input: {
  exitCode: number | null
  signal?: string | null
}): ChildExitClass {
  if (input.signal) return 'crash'
  if (input.exitCode === CHILD_REFUSAL_EXIT_CODE) return 'refusal'
  return 'crash'
}

/** Next backoff delay for the Nth crash restart attempt (0-based). */
export function crashBackoffMs(attempts: number): number {
  const idx = Math.max(0, Math.min(attempts, CRASH_BACKOFF_MS.length - 1))
  return CRASH_BACKOFF_MS[idx] as number
}

/**
 * Apply a child exit to the snapshot. Refusal parks the child stopped and marks
 * the parent degraded; crash schedules a restart and may trip the post-update
 * crash-loop counter.
 */
export function applyChildExit(
  snap: ParentSnapshot,
  child: SupervisedChild,
  input: {
    exitCode: number | null
    signal?: string | null
    nowMs: number
    reason?: string
    /** Whether the child had reported ready; absent when the caller does not know. */
    wasReady?: boolean
  },
): ParentSnapshot {
  const kind = classifyChildExit(input)
  const children = { ...snap.children }
  const refusals = { ...snap.refusals }
  let postUpdateCrashes = snap.postUpdateCrashes
  let phase = snap.phase

  if (kind === 'refusal') {
    const reason = input.reason ?? `exit ${input.exitCode}`
    children[child] = {
      status: 'refused',
      reason,
      exitCode: input.exitCode ?? CHILD_REFUSAL_EXIT_CODE,
    }
    refusals[child] = reason
    if (phase === 'running' || phase === 'booting' || phase === 'degraded') phase = 'degraded'
    return { ...snap, phase, children, refusals, postUpdateCrashes }
  }

  delete refusals[child]
  // Fresh crash from running → attempts=0 delay; failures while already restarting climb the
  // ladder, and so does a child that ends before it was ever ready (POD-9188): it has a pid
  // for a moment each time, and counting that as "running" would retry it every second.
  const previous = snap.children[child]
  const failedStarts =
    input.wasReady === false
      ? ('failedStarts' in previous ? (previous.failedStarts ?? 0) : 0) + 1
      : 0
  const restartAttempts =
    previous.status === 'restarting' ? previous.attempts + 1 : Math.max(0, failedStarts - 1)
  children[child] = {
    status: 'restarting',
    attempts: restartAttempts,
    nextAtMs: input.nowMs + crashBackoffMs(restartAttempts),
    ...(failedStarts > 0 ? { failedStarts } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
  }

  if (snap.postUpdateSinceMs !== undefined) {
    const windowStart = input.nowMs - POST_UPDATE_CRASH_WINDOW_MS
    postUpdateCrashes = [...snap.postUpdateCrashes.filter((t) => t >= windowStart), input.nowMs]
  }

  // A crash does not clear an unrelated refusal — stay degraded if any remain,
  // and never while the machine is stuck on a release it cannot roll back.
  if (Object.keys(refusals).length > 0 || snap.rollbackUnavailable) phase = 'degraded'
  else if (phase === 'booting' || phase === 'degraded' || phase === 'running') phase = 'running'

  return { ...snap, phase, children, refusals, postUpdateCrashes }
}

/** Mark a child as running (successful spawn / still alive). */
export function applyChildRunning(
  snap: ParentSnapshot,
  child: SupervisedChild,
  pid: number,
): ParentSnapshot {
  const previous = snap.children[child]
  const failedStarts = previous.status === 'restarting' ? previous.failedStarts : undefined
  const children = {
    ...snap.children,
    [child]: { status: 'running' as const, pid, ...(failedStarts ? { failedStarts } : {}) },
  }
  const refusals = { ...snap.refusals }
  delete refusals[child]
  if (Object.keys(refusals).length > 0) {
    return { ...snap, children, refusals, phase: 'degraded' }
  }
  // Leave handover/boot phases alone until the health gate promotes them.
  if (snap.phase === 'handover_incoming' || snap.phase === 'booting') {
    return { ...snap, children, refusals }
  }
  // A child coming back does not un-stick a release that cannot be rolled back.
  if (snap.rollbackUnavailable) return { ...snap, children, refusals, phase: 'degraded' }
  return { ...snap, children, refusals, phase: 'running' }
}

/** Record that rollback was refused, and why (decision 4). Holds the stack degraded. */
export function markRollbackUnavailable(snap: ParentSnapshot, why: string): ParentSnapshot {
  return {
    ...snap,
    phase: snap.phase === 'stopping' ? snap.phase : 'degraded',
    rollbackUnavailable: why,
  }
}

// LEGACY(remove-after: 2027-03): accept refusal snapshots from the retired component during upgrades.
export function applyJanitorRefusal(snap: ParentSnapshot, reason: string): ParentSnapshot {
  return {
    ...snap,
    phase: snap.phase === 'stopping' ? snap.phase : 'degraded',
    refusals: { ...snap.refusals, janitor: reason },
  }
}

export function clearJanitorRefusal(snap: ParentSnapshot): ParentSnapshot {
  const refusals = { ...snap.refusals }
  delete refusals.janitor
  const phase =
    Object.keys(refusals).length > 0
      ? 'degraded'
      : snap.children.server.status === 'running' && snap.children.daemon.status === 'running'
        ? 'running'
        : snap.phase
  return { ...snap, refusals, phase }
}

/**
 * Health probe result the handover gate consumes (spec disposition 24).
 *
 * There is deliberately no separate `daemonRunning` bit. The OLD parent can only
 * observe the successor's stack across a process boundary, over the successor
 * server's `GET /version` — it cannot see the successor's child table. A second
 * field derived from the same HTTP body would be the same bit twice wearing two
 * names, which is what the first cut of this file did and what made the unit
 * test for the gate prove nothing (review finding 7). `daemonConnected` is the
 * one authoritative "the LOCAL daemon reached the new server" signal, and the
 * server computes it against its own host machine id, not "any machine online".
 */
export interface HandoverHealthProbe {
  serverRunning: boolean
  /** appVersion from GET /version — must equal the swapped release. */
  serverVersion: string | null
  /** True when THIS HOST's daemon is connected to the server (not bare /health). */
  daemonConnected: boolean
  // LEGACY(remove-after: 2027-03): during handover an older server can still report this field.
  janitor?: { state: 'running' | 'degraded' | 'stopped'; progressVersion?: number }
}

/**
 * Handover health, judged on evidence only THIS parent can have (POD-3762).
 *
 * WHY NOT THE PORT. The old gate asked `GET /version` on the loopback port and
 * believed the answer. During a SAME-VERSION handover the predecessor's server
 * is still there answering with the very version the successor is waiting for,
 * so the gate passed in 200 ms against the outgoing stack (ludovico,
 * 2026-09-09 07:08Z) — the successor declared itself fit to serve before its own
 * server had bound anything. Any probe addressed by port, pidfile or shared
 * health file has the same hole: it identifies a stack by a name two live
 * incarnations share.
 *
 * WHAT REPLACES IT. {@link proveOwnStack} reads the ready frames this parent's
 * OWN children sent on the private line `spawn` gave them (POD-3761). That line
 * exists only between a process and the child it started; nobody else can write
 * to it, so a frame on it is proof of identity rather than of coincidence. It
 * also carries the pid and the port the child actually bound, which is how the
 * one fact the line cannot carry — did the LOCAL daemon reach the server —
 * stops being addressed by a guess: the caller probes the port its own server
 * named. {@link isSuccessorObservedHealthy} is what an OUTGOING parent uses,
 * which has no line to the successor's children.
 *
 * `shape.requiresDaemon` is the caller's child table, because disposition 11
 * includes daemonless machines: on a server-only parent no process will ever
 * set `daemonConnected`, and demanding it made the gate unsatisfiable — every
 * coordinator install swapped, timed out, and rolled back while the fleet
 * record claimed the new version (POD-2732). The boot gate already judges by
 * the supervised shape; this keeps the handover gate on the same rule.
 */
export function isHandoverHealthy(
  own: OwnStackVerdict,
  connectivity: Pick<HandoverHealthProbe, 'daemonConnected'>,
  shape: { requiresDaemon: boolean } = { requiresDaemon: true },
): boolean {
  return own.proved && (connectivity.daemonConnected || !shape.requiresDaemon)
}

/**
 * What the OUTGOING parent can see of its successor, and no more.
 *
 * It has no line to the successor's children — the channel is strictly between a
 * process and the children it spawned — so this stays an HTTP observation, with
 * the ambiguity that implies. It is deliberately NOT the whole outgoing gate:
 * the authoritative proof is `supervisor-ready.json`, which the successor writes
 * only after its own {@link isHandoverHealthy} passed, and the caller checks
 * both before it hands the machine over and exits.
 */
export function isSuccessorObservedHealthy(
  probe: HandoverHealthProbe,
  expectedVersion: string,
  shape: { requiresDaemon: boolean } = { requiresDaemon: true },
): boolean {
  return (
    probe.serverRunning &&
    (probe.daemonConnected || !shape.requiresDaemon) &&
    probe.serverVersion === expectedVersion
  )
}

/**
 * A spawn shape that makes a child's ready frame impossible or its life a lie.
 *
 * `no-lifecycle-channel`: spawned without `'ipc'`, so there is no line for a
 * ready frame to arrive on and the gate would wait out its whole budget on a
 * child that was never going to speak.
 *
 * `attached-on-windows`: POD-3774 measured that a Windows child dies when the
 * process that spawned it exits, and that the channel reports nothing when it
 * does — no disconnect, no missed heartbeat. An attached Windows child is
 * therefore indistinguishable, from the signal alone, from a healthy quiet one,
 * which is why the SHAPE is part of what the gate asserts and not just the
 * signal. `detached: true` is what makes such a child survive; POD-3790 owns
 * setting it, this only refuses to call a stack proved without it.
 */
export type SpawnShapeFault = 'no-lifecycle-channel' | 'attached-on-windows'

export function spawnShapeFault(
  options: { stdio?: unknown; detached?: boolean },
  platform: string = process.platform,
): SpawnShapeFault | undefined {
  const stdio = options.stdio
  const hasChannel = Array.isArray(stdio) ? stdio.includes('ipc') : stdio === 'ipc'
  if (!hasChannel) return 'no-lifecycle-channel'
  if (platform === 'win32' && options.detached !== true) return 'attached-on-windows'
  return undefined
}

/** Why the parent will not call its own stack proved. */
export type OwnStackRefusal = { child: SupervisedChild } & (
  | { because: 'not-spawned' }
  | { because: 'unspawnable'; fault: SpawnShapeFault }
  | { because: 'channel-closed' }
  | { because: 'silent' }
  | { because: 'stopping'; reason: string }
  | { because: 'wrong-role'; reported: LifecycleRole }
  | { because: 'wrong-version'; reported: string; expected: string }
  | { because: 'no-port' }
)

/** Where this parent's own children are, as they themselves reported it. */
export interface OwnStack {
  /** Present whenever `supervises` included the server; it named this port itself. */
  server?: { pid: number; port: number }
  daemon?: { pid: number }
}

export type OwnStackVerdict =
  | { proved: true; stack: OwnStack }
  | { proved: false; refusal: OwnStackRefusal }

/**
 * Has every child this parent supervises proved, on its own private line, that
 * it is up and running the release the gate is waiting for?
 *
 * A version is only compared when there is one to compare: `dev` and an empty
 * expectation mean an unversioned build, exactly as the boot gate has always
 * read them. A server must also name the port it bound — an unaddressable
 * server cannot be the one the caller then probes.
 */
export function proveOwnStack(input: {
  lifecycle: Partial<Record<SupervisedChild, ChildLifecycleReport>> | undefined
  supervises: readonly SupervisedChild[]
  expectedVersion: string
  spawnFaults?: Partial<Record<SupervisedChild, SpawnShapeFault | undefined>>
}): OwnStackVerdict {
  const versioned = input.expectedVersion !== '' && input.expectedVersion !== 'dev'
  const stack: OwnStack = {}
  for (const child of input.supervises) {
    const fault = input.spawnFaults?.[child]
    if (fault) return { proved: false, refusal: { child, because: 'unspawnable', fault } }
    const report = input.lifecycle?.[child]
    if (!report) return { proved: false, refusal: { child, because: 'not-spawned' } }
    if (report.channel === 'none') {
      return {
        proved: false,
        refusal: { child, because: 'unspawnable', fault: 'no-lifecycle-channel' },
      }
    }
    if (report.stopping) {
      return {
        proved: false,
        refusal: { child, because: 'stopping', reason: report.stopping.reason },
      }
    }
    if (report.channel === 'closed') {
      return { proved: false, refusal: { child, because: 'channel-closed' } }
    }
    const ready = report.ready
    if (!ready) return { proved: false, refusal: { child, because: 'silent' } }
    if (ready.role !== child) {
      return { proved: false, refusal: { child, because: 'wrong-role', reported: ready.role } }
    }
    if (versioned && ready.version !== input.expectedVersion) {
      return {
        proved: false,
        refusal: {
          child,
          because: 'wrong-version',
          reported: ready.version,
          expected: input.expectedVersion,
        },
      }
    }
    if (child === 'server') {
      if (ready.port === undefined) return { proved: false, refusal: { child, because: 'no-port' } }
      stack.server = { pid: ready.pid, port: ready.port }
    } else {
      stack.daemon = { pid: ready.pid }
    }
  }
  return { proved: true, stack }
}

/**
 * Daemon-only handover proof. Unlike a co-located stack there is no local HTTP
 * server to probe: the successor daemon itself must be the live registered
 * process, authenticated to its remote server, running the target build, and
 * have confirmed that target from its pending grant during boot reconciliation.
 */
export interface DaemonHandoverHealthProbe {
  connected: boolean
  blockedReason?: string
  /** The daemon's last socket or directory error while it is not linked. */
  lastError?: string
  appVersion: string | null
  convergedVersion: string | null
}

export function isDaemonHandoverHealthy(
  probe: DaemonHandoverHealthProbe,
  expectedVersion: string,
): boolean {
  return (
    probe.connected &&
    probe.appVersion === expectedVersion &&
    probe.convergedVersion === expectedVersion
  )
}

/**
 * How long an older server's component may leave its progress token unchanged
 * before the parent stops petting the systemd watchdog during an upgrade.
 */
export const COMPONENT_WEDGED_MS = 600_000

export interface WatchdogAdvance {
  /** Last component progress token the parent saw. */
  progress?: number
  /** When that token was first observed at its current value. */
  observedAtMs?: number
}

/**
 * Should the parent pet the systemd watchdog this tick (§8, gap 9)?
 *
 * The watchdog's contract is "the parent is not wedged", and §8 is explicit that
 * DEGRADED must never bubble to systemd — a serving server beats a suicide over a
 * stopped component. So a component that is stopped, degraded, or simply not reported
 * always pets. What must become visible is the third state the event loop cannot
 * see on its own: a component that says it is RUNNING while its progress token
 * has not moved for {@link COMPONENT_WEDGED_MS}. That withholds the pet, and
 * systemd restarts the unit.
 *
 * Pure so the rule is testable without a notify socket or a real component.
 */
// LEGACY(remove-after: 2027-03): consume component progress from an older server during handover.
export function watchdogPetDecision(input: {
  janitor?: HandoverHealthProbe['janitor']
  advance: WatchdogAdvance
  nowMs: number
  wedgedAfterMs?: number
}): { pet: boolean; advance: WatchdogAdvance; wedged: boolean } {
  const wedgedAfterMs = input.wedgedAfterMs ?? COMPONENT_WEDGED_MS
  const progress = input.janitor?.state === 'running' ? input.janitor.progressVersion : undefined
  if (progress === undefined) {
    // No advance signal to judge — liveness of the parent's own loop is the contract.
    return { pet: true, advance: {}, wedged: false }
  }
  if (input.advance.progress !== progress || input.advance.observedAtMs === undefined) {
    return {
      pet: true,
      advance: { progress, observedAtMs: input.nowMs },
      wedged: false,
    }
  }
  const stalledMs = input.nowMs - input.advance.observedAtMs
  if (stalledMs >= wedgedAfterMs) {
    return { pet: false, advance: input.advance, wedged: true }
  }
  return { pet: true, advance: input.advance, wedged: false }
}

/** Rollback follows this machine's execution under the current grant, not release contents. */
export function rollbackDecision(input: {
  crashLoop: boolean
  oldBundlePresent: boolean
  appliedMigrations: readonly { id: string; appliedAt: number }[] | undefined
}): { action: 'rollback' } | { action: 'unavailable'; why: string } | { action: 'continue' } {
  if (!input.crashLoop) return { action: 'continue' }
  if (input.appliedMigrations === undefined) {
    return {
      action: 'unavailable',
      why: 'rollback unavailable: cannot read applied migration journal — forward-fix required',
    }
  }
  if (input.appliedMigrations.length > 0) {
    return {
      action: 'unavailable',
      why: `rollback unavailable: this update applied migrations ${input.appliedMigrations.map((m) => m.id).join(', ')} — forward-fix required`,
    }
  }
  if (!input.oldBundlePresent) {
    return {
      action: 'unavailable',
      why: 'rollback unavailable: no .old bundle retained to restore',
    }
  }
  return { action: 'rollback' }
}

export function isPostUpdateCrashLoop(snap: ParentSnapshot, nowMs: number): boolean {
  if (snap.postUpdateSinceMs === undefined) return false
  const windowStart = nowMs - POST_UPDATE_CRASH_WINDOW_MS
  const recent = snap.postUpdateCrashes.filter((t) => t >= windowStart)
  return recent.length >= POST_UPDATE_CRASH_LOOP_THRESHOLD
}

/** Begin outgoing handover: old parent has spawned the successor and waits for healthy. */
export function beginHandoverOutgoing(
  snap: ParentSnapshot,
  expectedVersion: string,
): ParentSnapshot {
  return {
    ...snap,
    phase: 'handover_outgoing',
    expectedVersion,
  }
}

/** New parent boots under handover_incoming until the health gate passes. */
export function beginHandoverIncoming(
  snap: ParentSnapshot,
  expectedVersion: string,
): ParentSnapshot {
  return {
    ...emptyParentSnapshot('handover_incoming'),
    expectedVersion,
    postUpdateSinceMs: snap.postUpdateSinceMs,
  }
}

/** Mark that a bundle swap just completed; arms the crash-loop rollback window. */
export function markPostUpdate(snap: ParentSnapshot, nowMs: number): ParentSnapshot {
  return { ...snap, postUpdateSinceMs: nowMs, postUpdateCrashes: [] }
}

/** Clear post-update arming after healthy soak or successful rollback. */
export function clearPostUpdate(snap: ParentSnapshot): ParentSnapshot {
  const next = { ...snap, postUpdateSinceMs: undefined, postUpdateCrashes: [] }
  // The release is no longer the unproven one, so "cannot roll it back" is no
  // longer a live fact about this machine.
  delete next.rollbackUnavailable
  return next
}

/**
 * Components projection for GET /version (and settings). Degraded never bubbles
 * to systemd — it is informational only.
 */
export function machineServiceReport(input: {
  snap: ParentSnapshot
  assignment: MachineServiceAssignment
  running: MachineServiceAssignment
  agentExecutionLockout?: boolean
  crashOwner?: string
  topology?: MachineServiceReport['topology']
  observedAt?: string
}): MachineServiceReport {
  const observedAt = input.observedAt ?? new Date().toISOString()
  const status = (
    service: SupervisedChild,
    policy: boolean,
    running: boolean,
  ): MachineServiceStatus => {
    const child = input.snap.children[service]
    if (child.status === 'running') {
      return { policy: policy ? 'enabled' : 'disabled', state: 'available', observedAt }
    }
    if (child.status === 'starting' || child.status === 'restarting') {
      return {
        policy: policy ? 'enabled' : 'disabled',
        state: 'starting',
        ...(child.status === 'restarting' && child.reason ? { reason: child.reason } : {}),
        observedAt,
      }
    }
    if (child.status === 'refused') {
      return {
        policy: policy ? 'enabled' : 'disabled',
        state: 'refused',
        reason: child.reason,
        observedAt,
      }
    }
    if (service === 'daemon' && input.agentExecutionLockout && policy) {
      return { policy: 'enabled', state: 'refused', reason: 'refused by local policy', observedAt }
    }
    return {
      policy: policy ? 'enabled' : 'disabled',
      state: 'stopped',
      ...(policy !== running
        ? { reason: 'changes on restart' }
        : policy
          ? { reason: 'service is not running' }
          : {}),
      observedAt,
    }
  }
  return {
    server: status('server', input.assignment.server, input.running.server),
    agentExecution: status('daemon', input.assignment.agentExecution, input.running.agentExecution),
    ...(input.agentExecutionLockout ? { agentExecutionLockout: true } : {}),
    ...(input.topology ? { topology: input.topology } : {}),
    ...(input.crashOwner ? { crashOwner: input.crashOwner } : {}),
  }
}

export function componentsProjection(snap: ParentSnapshot): {
  parent: 'running' | 'degraded' | 'handover'
  server: ChildRuntimeState['status'] | 'unknown'
  daemon: ChildRuntimeState['status'] | 'unknown'
  // LEGACY(remove-after: 2027-03): old parents may carry a refusal; new snapshots emit no active component.
  janitor?: 'running' | 'degraded' | 'unknown'
  degraded: Array<SupervisedChild | 'janitor'>
  refusals: Partial<Record<SupervisedChild | 'janitor', string>>
  /** Present when the machine is stuck on a release rollback cannot undo. */
  rollbackUnavailable?: string
} {
  const degraded = (Object.keys(snap.refusals) as Array<SupervisedChild | 'janitor'>).slice()
  const parent =
    snap.phase === 'handover_outgoing' || snap.phase === 'handover_incoming'
      ? 'handover'
      : degraded.length > 0 || snap.phase === 'degraded'
        ? 'degraded'
        : 'running'
  return {
    parent,
    server: snap.children.server.status,
    daemon: snap.children.daemon.status,
    ...(snap.refusals.janitor ? { janitor: 'degraded' as const } : {}),
    degraded,
    refusals: { ...snap.refusals },
    ...(snap.rollbackUnavailable ? { rollbackUnavailable: snap.rollbackUnavailable } : {}),
  }
}
