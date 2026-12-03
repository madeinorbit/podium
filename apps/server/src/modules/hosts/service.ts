import type { HostMetricsWire, LoopMinuteWire, MachineId } from '@podium/model'
import { CAP_TOPICS_V1, type LiveServerMessage, type ServerMessage } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import type { EventBus } from '../bus'
import { type DaemonRequestPort, daemonRequestKind } from '../daemon-request'

/** The daemon's memoryBreakdownResult, minus wire plumbing (type/requestId). */
export type MemoryBreakdown = Omit<
  Extract<DaemonMessage, { type: 'memoryBreakdownResult' }>,
  'type' | 'requestId'
>

type ReclaimDiskEstimateReply = Omit<
  Extract<DaemonMessage, { type: 'reclaimDiskEstimateResult' }>,
  'type' | 'requestId'
>

export type ReclaimDiskEstimateState =
  | { status: 'unknown'; recoverableBytes: null; measuredAt: null; error?: string }
  | { status: 'measuring'; recoverableBytes: null; measuredAt: null }
  | { status: 'ready'; recoverableBytes: number; measuredAt: string }

interface ReclaimDiskEstimateCacheEntry {
  fingerprint: string
  state: ReclaimDiskEstimateState
  validUntilMs: number
}

const MEMORY_BREAKDOWN_TIMEOUT_MS = 10_000

/** The host memory-probe request family (POD-318) — `undefined` is the timeout
 *  answer, so the result type is deliberately nullable. */
const MEMORY_BREAKDOWN = daemonRequestKind<MemoryBreakdown | undefined>('mb')
const RECLAIM_DISK_ESTIMATE = daemonRequestKind<ReclaimDiskEstimateReply>('rd')
const RECLAIM_DISK_ESTIMATE_TIMEOUT_MS = 11 * 60_000
const RECLAIM_DISK_ESTIMATE_CACHE_MS = 5 * 60_000
const RECLAIM_DISK_ESTIMATE_ERROR_RETRY_MS = 30_000
export interface HostsDeps {
  /**
   * Connected client fan-out of the PRE-TOPICS frame (hostMetricsChanged). Only a
   * client without `topics.v1` gets it; a capable client subscribes to
   * `machine.metrics:<id>` instead (ADR 7 Amendment 2, POD-6680 removes this).
   */
  clients(): Iterable<{ send(msg: LiveServerMessage): void; readonly caps?: ReadonlySet<string> }>
  /**
   * The newest sample for one machine, to its `machine.metrics` topic. Undefined
   * is `unknown`: the machine's socket went away and its numbers with it.
   */
  publishMetrics?(machineId: MachineId, sample: HostMetricsWire | undefined): void
  /** Display name for a machineId — stamps inbound samples. */
  machineName(id: string): string | Promise<string>
  /**
   * The ONE daemon-RPC correlator (POD-318), taken as the broker's own exported
   * port instead of a locally re-declared function type. The port owns the
   * registry, the timeout and the answering-machine check (POD-1175); `machineId`
   * undefined still means the default machine, resolved by the broker at send time.
   */
  daemonRequest: DaemonRequestPort
}

/**
 * Host health: the latest per-machine metrics sample, its client fan-out, and the
 * memory-breakdown and reclaim-disk daemon requests (issue #13 Phase 2 — peeled
 * off SessionRegistry). Which idle sessions to park is the daemon's own decision
 * since POD-7681 (`apps/daemon/src/hibernation/`); its sample carries
 * `idleCapUnmet` from that decision, and this service only passes it on.
 */
export class HostsService {
  // Latest health sample per daemon host, keyed by machineId — each connected
  // machine reports its own sample, scoped to it so a detach drops only its row.
  private readonly latestHostMetrics = new Map<string, HostMetricsWire>()
  /**
   * THE NEWEST EVENT-LOOP MINUTE EACH DAEMON HAS REPORTED (loop design §7.1).
   *
   * Kept BESIDE `latestHostMetrics` rather than inside it, which is what makes
   * the strip below a deletion and not a filter someone has to remember: the
   * sample that reaches clients simply never holds a minute, because the minute
   * was moved out on the way in.
   *
   * In memory, and gone with the process. A minute record is a diagnostic about
   * a loop that is running now; nothing about it is worth a table, and a
   * restarted server is honestly reporting that it has heard nothing yet.
   */
  private readonly latestLoopMinutes = new Map<MachineId, LoopMinuteWire>()
  private readonly reclaimDiskEstimateByMachine = new Map<string, ReclaimDiskEstimateCacheEntry>()
  constructor(
    private readonly deps: HostsDeps,
    bus: EventBus,
  ) {
    // This machine's host sample is only as live as its socket — drop it so a dead
    // machine's numbers never linger as truth. Keyed by machineId, so other machines'
    // samples are untouched.
    bus.on('machine.disconnected', ({ machineId }) => {
      // Same reason, same moment: a minute from a machine that is gone describes
      // a loop nobody can still be watching, and leaving it in the snapshot
      // would report a fleet larger than the one reporting.
      this.latestLoopMinutes.delete(machineId)
      if (this.latestHostMetrics.delete(machineId)) {
        this.deps.publishMetrics?.(machineId, undefined)
        this.broadcastHostMetrics()
      }
    })
  }

  /** Inbound daemon hostMetrics sample: tag it with the reporting machine so clients
   *  can attribute it. The sample's `idleCapUnmet` is the daemon's own (POD-7681). */
  async onHostMetrics(
    machineId: MachineId,
    sample: Omit<HostMetricsWire, 'machineId' | 'name'>,
  ): Promise<void> {
    // THE LOOP MINUTE COMES OFF THE SAMPLE HERE (loop design §7.1), before
    // anything else touches it. It goes to the perf snapshot and nowhere else:
    // the web app renders none of it, it is the largest field on this frame, and
    // this frame is broadcast to every connected client on every push from every
    // machine. Destructuring rather than deleting a key means the rest of this
    // method — and `hostMetricsMessage` — cannot reintroduce it by accident.
    const { loop, ...metrics } = sample
    this.recordLoopMinute(machineId, loop)
    const tagged: HostMetricsWire = {
      ...metrics,
      machineId,
      name: await this.deps.machineName(machineId),
    }
    this.install(machineId, tagged)
    this.broadcastHostMetrics()
  }

  /**
   * Keep this minute only if it is NEWER THAN THE ONE HELD, by the record's own
   * `at` — never by arrival.
   *
   * The daemon repeats its latest minute on every 15 s push, so most calls here
   * are the same record arriving again and must be no-ops. More importantly, a
   * reconnect can deliver a queued older frame after a newer one, and a machine
   * whose clock stepped can report out of order; a last-write-wins map would
   * then install an older minute over a newer one and a reader would see the
   * loop go backwards with nothing saying it had.
   *
   * The comparison is on the ISO string deliberately: these are minute
   * boundaries from `toISOString()`, which is fixed-width UTC and therefore
   * orders lexically exactly as it orders in time, and a string compare cannot
   * fail on an unparseable value the way `Date.parse` silently can (NaN, which
   * loses every comparison and would let a corrupt record pin the map forever).
   */
  private recordLoopMinute(machineId: MachineId, minute: LoopMinuteWire | undefined): void {
    if (minute === undefined) return
    const held = this.latestLoopMinutes.get(machineId)
    if (held !== undefined && minute.at <= held.at) return
    this.latestLoopMinutes.set(machineId, minute)
  }

  /**
   * The latest minute per machine, for `perf.snapshot` (loop design §7.2).
   *
   * A fresh object each call rather than the live map: the snapshot is
   * serialized asynchronously and a handed-out map would keep mutating under the
   * reader.
   */
  loopMinutes(): Record<MachineId, LoopMinuteWire> {
    return Object.fromEntries(this.latestLoopMinutes) as Record<MachineId, LoopMinuteWire>
  }

  /** The newest sample one machine reported, for a `machine.metrics` snapshot. */
  latestFor(machineId: MachineId): HostMetricsWire | undefined {
    return this.latestHostMetrics.get(machineId)
  }

  private install(machineId: MachineId, sample: HostMetricsWire): void {
    this.latestHostMetrics.set(machineId, sample)
    this.deps.publishMetrics?.(machineId, sample)
  }

  hostMetricsMessage(): LiveServerMessage {
    return { type: 'hostMetricsChanged', hosts: [...this.latestHostMetrics.values()] }
  }

  /** Bootstrap snapshot for a fresh client — sent only when samples exist. */
  snapshotFor(send: (msg: ServerMessage) => void): void {
    if (this.latestHostMetrics.size > 0) send(this.hostMetricsMessage())
  }

  private broadcastHostMetrics(): void {
    const msg = this.hostMetricsMessage()
    for (const c of this.deps.clients()) {
      if (c.caps?.has(CAP_TOPICS_V1) !== true) c.send(msg)
    }
  }

  /** Ask a daemon who owns the used memory. Resolves undefined when no daemon
   *  answers in time. `machineId` targets a specific machine (the one whose chip
   *  was clicked); omitted → the default online machine. */
  async memoryBreakdown(
    roots: string[],
    machineId?: MachineId,
  ): Promise<MemoryBreakdown | undefined> {
    return await this.deps.daemonRequest.request({
      kind: MEMORY_BREAKDOWN,
      timeoutMs: MEMORY_BREAKDOWN_TIMEOUT_MS,
      onTimeout: () => undefined,
      build: (requestId) => ({ type: 'memoryBreakdownRequest', requestId, roots }),
      machineId,
    })
  }

  /** The daemon's memoryBreakdownResult reply, settled through the one
   *  correlator. `machineId` is who ANSWERED — a probe answered by a machine
   *  other than the one it was sent to is dropped by the broker (POD-1175),
   *  which matters here because a breakdown IS that machine's process list. */
  onMemoryBreakdownResult(
    machineId: MachineId,
    msg: Extract<DaemonMessage, { type: 'memoryBreakdownResult' }>,
  ): void {
    const { type: _type, requestId: _requestId, ...breakdown } = msg
    this.deps.daemonRequest.settle(MEMORY_BREAKDOWN, msg.requestId, machineId, breakdown)
  }
  /**
   * Return the cached hardlink-aware estimate immediately and start a fresh
   * daemon worker measurement when the exact all/free path sets have changed.
   * A previous set's bytes are never relabelled as the current answer.
   */
  async reclaimDiskEstimate(
    roots: string[],
    reclaimRoots: string[],
    machineId?: MachineId,
  ): Promise<ReclaimDiskEstimateState> {
    // A workspace-wide inventory has paths from several machines. Measuring it
    // requires a named machine; an implicit daemon would receive foreign paths.
    if (machineId === undefined || roots.length === 0 || reclaimRoots.length === 0) {
      return { status: 'unknown', recoverableBytes: null, measuredAt: null }
    }
    const stableRoots = [...new Set(roots)].sort()
    const stableReclaimRoots = [...new Set(reclaimRoots)].sort()
    const fingerprint = JSON.stringify([stableRoots, stableReclaimRoots])
    const key = machineId
    const cached = this.reclaimDiskEstimateByMachine.get(key)
    if (cached?.fingerprint === fingerprint && cached.validUntilMs > Date.now()) {
      return cached.state
    }

    const measuring = {
      status: 'measuring',
      recoverableBytes: null,
      measuredAt: null,
    } as const
    this.reclaimDiskEstimateByMachine.set(key, {
      fingerprint,
      state: measuring,
      validUntilMs: Date.now() + RECLAIM_DISK_ESTIMATE_TIMEOUT_MS,
    })
    void this.deps.daemonRequest
      .request({
        kind: RECLAIM_DISK_ESTIMATE,
        timeoutMs: RECLAIM_DISK_ESTIMATE_TIMEOUT_MS,
        onTimeout: () => ({ error: 'disk reclaim measurement timed out' }),
        build: (requestId) => ({
          type: 'reclaimDiskEstimateRequest',
          requestId,
          roots: stableRoots,
          reclaimRoots: stableReclaimRoots,
        }),
        machineId,
      })
      .then((result) => {
        const current = this.reclaimDiskEstimateByMachine.get(key)
        if (current?.fingerprint !== fingerprint) return
        current.state =
          result.recoverableBytes === undefined || result.measuredAt === undefined
            ? {
                status: 'unknown',
                recoverableBytes: null,
                measuredAt: null,
                ...(result.error ? { error: result.error } : {}),
              }
            : {
                status: 'ready',
                recoverableBytes: result.recoverableBytes,
                measuredAt: result.measuredAt,
              }
        current.validUntilMs =
          Date.now() +
          (current.state.status === 'ready'
            ? RECLAIM_DISK_ESTIMATE_CACHE_MS
            : RECLAIM_DISK_ESTIMATE_ERROR_RETRY_MS)
      })
    return measuring
  }

  onReclaimDiskEstimateResult(
    machineId: MachineId,
    msg: Extract<DaemonMessage, { type: 'reclaimDiskEstimateResult' }>,
  ): void {
    const { type: _type, requestId: _requestId, ...result } = msg
    this.deps.daemonRequest.settle(RECLAIM_DISK_ESTIMATE, msg.requestId, machineId, result)
  }
}
