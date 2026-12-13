/**
 * HOST HEALTH SAMPLES (POD-7681), the machine process's: they arrive over its daemon links and
 * go with them (POD-8187 moved them out of the api service `HostsService`).
 */
import type { HostMetricsWire, LoopMinuteWire, MachineId } from '@podium/model'
import { CAP_TOPICS_V1, type LiveServerMessage, type ServerMessage } from '@podium/protocol'
import type { EventBus } from '../modules/bus'

export interface HostMetricsDeps {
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
}

/**
 * Host health as the machine process hears it: the latest per-machine metrics sample and its
 * client fan-out (issue #13 Phase 2 — peeled off SessionRegistry). A sample arrives over this
 * process's daemon link and lives as long as it, so this is live state; the reclaim estimate a
 * request asks for is the api service's (`modules/hosts/service.ts`, POD-8187). Which idle
 * sessions to park is the daemon's own decision since POD-7681 (`apps/daemon/src/hibernation/`);
 * its sample carries `idleCapUnmet` from that decision, and this class only passes it on.
 */
export class HostMetrics {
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
  constructor(
    private readonly deps: HostMetricsDeps,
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
}
