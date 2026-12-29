/**
 * THE ONE SENDER OF MACHINE REPORTS (POD-7725; ADR 15 D4, D6).
 *
 * Every kind of report a machine makes waits in the daemon database (`db/machine-reports.ts`) and
 * goes to the server through this sender alone:
 *
 * - HANDSHAKE: after every connect it states the history it holds (`machineReportsState`) and
 *   sends nothing else until the server answered `machineReportsResume`. That answer deletes what
 *   the server saved, or starts a new epoch: what waits is kept and every current value is
 *   reported again.
 * - ONE BATCH IN FLIGHT: the waiting reports in number order, at most
 *   {@link MACHINE_REPORT_BATCH_MAX_ITEMS} and {@link MACHINE_REPORT_BATCH_MAX_BYTES}. The next
 *   batch goes when the server answered `machineReportsSaved`. There is no resend timer: a batch
 *   lost with its link is sent again after the next handshake, and the server takes a repeat for
 *   one.
 * - A NEW REPORT while nothing is in flight goes out at once (in a microtask, so the reports of
 *   one turn travel together).
 * - A VALUE KIND WITH A SMALLEST GAP: a value whose key went out less than the gap ago waits. If
 *   a later report goes first, the waiting value gets a new number at the end, so every batch
 *   covers its numbers without a hole the server would read as saved. One timer wakes the sender
 *   when the first such value is due. A value stored marked `at-once` (POD-8054: a field the
 *   kind names in `atOnce` changed) passes the gap and goes in the next batch; it still counts
 *   as sent for the gap of what follows.
 * - A body over its kind's largest size is not sent: it is deleted and counted `too-large`.
 * - MARKS (POD-8012): a report marked `removed` goes with `removed: true` beside its body; a
 *   `restated` mark goes with `restated: true` and no body. A mark is held back while a value of
 *   its kind waits out a smallest gap below it, so it never overtakes one.
 * - After the handshake's answer, the owed re-reports of paged kinds start
 *   (`MachineReportStore.restatePaged`); their pages are stored, and so sent, as they come.
 *
 * Nothing goes out unless the server accepted `machine.reports.v1` (`linked`). There is no second
 * path: without it the reports wait.
 */
import { createLogger } from '@podium/logger'
import {
  type DaemonMessage,
  MACHINE_REPORT_BATCH_MAX_BYTES,
  MACHINE_REPORT_BATCH_MAX_ITEMS,
  type MachineReportItem,
  type MachineReportRefusal,
  type MachineReportsResumeMessage,
  type MachineReportsSavedMessage,
} from '@podium/protocol/daemon'
import type { MachineReportStore, NumberedReport } from '../db'

const log = createLogger('daemon:machine-reports')

/** What the sender counted for one kind since the daemon started. */
export interface MachineReportKindCounters {
  sent: number
  saved: number
  refused: Partial<Record<MachineReportRefusal, number>>
}

export interface MachineReportSenderDeps {
  readonly store: MachineReportStore
  /** `database_id` of the daemon's database. */
  readonly databaseId: string
  /** Send a frame to the server. */
  readonly send: (message: DaemonMessage) => void
  /** The link is up and the server accepted `machine.reports.v1`. */
  readonly linked: () => boolean
  readonly now?: () => number
}

interface InFlight {
  readonly epoch: number
  /** The kind and value key of each number in the batch. */
  readonly items: ReadonlyMap<number, { kind: string; valueKey?: string }>
}

const utf8 = new TextEncoder()

export class MachineReportSender {
  private resumed = false
  private inFlight: InFlight | undefined
  private pumpQueued = false
  private closed = false
  private gapTimer: ReturnType<typeof setTimeout> | undefined
  /** When each value key last went out, for the kinds with a smallest gap. */
  private readonly lastSent = new Map<string, number>()
  private readonly counters = new Map<string, MachineReportKindCounters>()
  private readonly unsubscribe: () => void
  private readonly now: () => number

  constructor(private readonly deps: MachineReportSenderDeps) {
    this.now = deps.now ?? Date.now
    this.unsubscribe = deps.store.reports.onStored((type) => {
      if (deps.store.declared().has(type)) this.queuePump()
    })
  }

  /** The link is up: state the history. Nothing else goes out before the server answers. */
  linkUp(): void {
    this.resumed = false
    this.inFlight = undefined
    if (this.closed || !this.deps.linked()) return
    const position = this.deps.store.position()
    const waiting = this.deps.store.waiting()
    this.deps.send({
      type: 'machineReportsState',
      databaseId: this.deps.databaseId,
      epoch: position.epoch,
      issued: position.issued,
      confirmed: position.confirmed,
      waiting: waiting.count,
      ...(waiting.oldestAt !== undefined
        ? { oldestWaitingMs: Math.max(0, this.now() - waiting.oldestAt) }
        : {}),
    })
  }

  linkDown(): void {
    this.resumed = false
    this.inFlight = undefined
    this.clearGapTimer()
  }

  /** The value's final event: let its waiting report go in the next batch. */
  releaseGap(valueKey: string): void {
    this.lastSent.delete(valueKey)
    this.queuePump()
  }

  /** The server's answer to the handshake, or to a batch of another epoch. */
  onResume(message: MachineReportsResumeMessage): void {
    if (this.closed) return
    let outcome: ReturnType<MachineReportStore['resume']>
    try {
      outcome = this.deps.store.resume(message.epoch, message.through, message.kinds)
    } catch (err) {
      // Nothing changed; the next connect asks again.
      log.error('could not take the server report position', { err, epoch: message.epoch })
      return
    }
    if (outcome.newEpoch) {
      log.info('machine reports start a new epoch', {
        epoch: message.epoch,
        reReported: outcome.reReported,
      })
    }
    this.resumed = true
    this.inFlight = undefined
    // One line per connect: what was sent, saved and refused per kind, and what waits.
    log.info('machine report counters', this.stats())
    this.pump()
    // Logs its own failures; a failed run stays owed for the next handshake.
    void this.deps.store.restatePaged()
  }

  /** The server saved a batch. */
  onSaved(message: MachineReportsSavedMessage): void {
    const batch = this.inFlight
    if (this.closed || !batch || batch.epoch !== message.epoch) return
    const unknown = new Set<string>()
    const refusedSeqs = new Set<number>()
    for (const refusal of message.refused) {
      const item = batch.items.get(refusal.seq)
      if (!item) continue
      refusedSeqs.add(refusal.seq)
      this.count(item.kind).refused[refusal.reason] =
        (this.count(item.kind).refused[refusal.reason] ?? 0) + 1
      // A server older than this daemon knows the kind and not yet this form of its body: a fleet
      // update moves the server last. Its values go again after the next handshake (POD-9448).
      if (refusal.reason === 'unknown-kind' || refusal.reason === 'invalid') unknown.add(item.kind)
      log.warn('the server refused a machine report', {
        seq: refusal.seq,
        kind: item.kind,
        reason: refusal.reason,
      })
    }
    try {
      this.deps.store.saved(message.epoch, message.through, [...unknown])
    } catch (err) {
      // The rows stay; the server takes them for repeats after the next handshake.
      log.error('could not delete saved machine reports', { err, through: message.through })
    }
    for (const [seq, item] of batch.items) {
      if (seq <= message.through && !refusedSeqs.has(seq)) this.count(item.kind).saved += 1
    }
    this.inFlight = undefined
    this.pump()
  }

  /** What was sent, saved and refused, per kind, and how much waits now. */
  stats(): {
    kinds: Record<string, MachineReportKindCounters>
    waiting: number
    oldestWaitingMs: number | undefined
  } {
    const waiting = this.deps.store.waiting()
    return {
      kinds: Object.fromEntries(
        [...this.counters].map(([kind, c]) => [kind, { ...c, refused: { ...c.refused } }]),
      ),
      waiting: waiting.count,
      oldestWaitingMs:
        waiting.oldestAt === undefined ? undefined : Math.max(0, this.now() - waiting.oldestAt),
    }
  }

  close(): void {
    this.closed = true
    this.deps.store.stopRestating()
    this.unsubscribe()
    this.linkDown()
  }

  /** Resolves once nothing is queued to go out. For tests. */
  async idle(): Promise<void> {
    while (this.pumpQueued) await new Promise<void>((resolve) => setImmediate(resolve))
  }

  private count(kind: string): MachineReportKindCounters {
    let found = this.counters.get(kind)
    if (!found) {
      found = { sent: 0, saved: 0, refused: {} }
      this.counters.set(kind, found)
    }
    return found
  }

  private queuePump(): void {
    if (this.pumpQueued) return
    this.pumpQueued = true
    queueMicrotask(() => {
      this.pumpQueued = false
      this.pump()
    })
  }

  private clearGapTimer(): void {
    if (this.gapTimer !== undefined) clearTimeout(this.gapTimer)
    this.gapTimer = undefined
  }

  /** Send the next batch, when the server is ready for one. */
  private pump(): void {
    if (this.closed || !this.resumed || this.inFlight || !this.deps.linked()) return
    this.clearGapTimer()
    let rows: NumberedReport[]
    try {
      rows = this.deps.store.pending(MACHINE_REPORT_BATCH_MAX_ITEMS)
    } catch (err) {
      log.error('could not read the waiting machine reports', { err })
      return
    }
    const declared = this.deps.store.declared()
    const now = this.now()
    const items: MachineReportItem[] = []
    const meta = new Map<number, { kind: string; valueKey?: string }>()
    const deferred: { seq: number; kind: string; dueAt: number }[] = []
    let bytes = 0
    for (const row of rows) {
      const kind = declared.get(row.type)
      if (!kind) continue
      if (row.mark === 'restated') {
        // Behind every value of its kind before it: one that waits out its gap holds it back.
        const held = deferred.find((wait) => wait.kind === row.type)
        if (held) {
          deferred.push({ seq: row.seq, kind: row.type, dueAt: held.dueAt })
          continue
        }
        items.push({ seq: row.seq, kind: row.type, restated: true })
        meta.set(row.seq, { kind: row.type })
        continue
      }
      const size = utf8.encode(row.body).byteLength
      if (size > kind.spec.maxBytes) {
        this.dropLocally(row, 'too-large')
        continue
      }
      let body: unknown
      try {
        body = JSON.parse(row.body)
      } catch {
        this.dropLocally(row, 'invalid')
        continue
      }
      // A value marked `at-once` (POD-8054: a field of the kind's `atOnce` changed) passes the gap.
      if (kind.minGapMs > 0 && row.valueKey !== undefined && row.mark !== 'at-once') {
        const last = this.lastSent.get(row.valueKey)
        if (last !== undefined && now - last < kind.minGapMs) {
          deferred.push({ seq: row.seq, kind: row.type, dueAt: last + kind.minGapMs })
          continue
        }
      }
      if (items.length > 0 && bytes + size > MACHINE_REPORT_BATCH_MAX_BYTES) break
      items.push({
        seq: row.seq,
        kind: row.type,
        body,
        ...(row.mark === 'removed' ? { removed: true as const } : {}),
      })
      meta.set(row.seq, {
        kind: row.type,
        ...(row.valueKey !== undefined ? { valueKey: row.valueKey } : {}),
      })
      bytes += size
    }
    if (deferred.length > 0) {
      const through = items.length > 0 ? (items[items.length - 1]?.seq ?? 0) : 0
      for (const wait of deferred) {
        // A value that waits below a report going out now moves to the end.
        if (wait.seq < through) this.deps.store.renumber(wait.seq)
      }
      const dueAt = Math.min(...deferred.map((wait) => wait.dueAt))
      this.gapTimer = setTimeout(
        () => {
          this.gapTimer = undefined
          this.pump()
        },
        Math.max(0, dueAt - now),
      )
      this.gapTimer.unref?.()
    }
    if (items.length === 0) return
    const epoch = this.deps.store.position().epoch
    this.inFlight = { epoch, items: meta }
    for (const item of meta.values()) {
      this.count(item.kind).sent += 1
      if (item.valueKey !== undefined) this.lastSent.set(item.valueKey, now)
    }
    this.deps.send({ type: 'machineReports', epoch, items })
  }

  private dropLocally(row: NumberedReport, reason: MachineReportRefusal): void {
    try {
      this.deps.store.drop(row.seq)
    } catch (err) {
      log.error('could not delete a machine report', { err, seq: row.seq })
      return
    }
    const counters = this.count(row.type)
    counters.refused[reason] = (counters.refused[reason] ?? 0) + 1
    log.warn('dropped a machine report the server would refuse', {
      seq: row.seq,
      kind: row.type,
      reason,
    })
  }
}
