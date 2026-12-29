/**
 * THE ONE WAY A MACHINE'S REPORTS ARE SAVED (POD-7725; ADR 15 D4, D6, D7).
 *
 * One per workspace store, in every server process. Every decision is read from and written to
 * the database; what is in memory is the per-machine order of frames and the counters.
 *
 * - THE HANDSHAKE. After every connect the daemon states its history (`machineReportsState`):
 *   its database id, the epoch it holds, the highest number it ever gave out (`issued`) and the
 *   highest "saved through" it was told (`confirmed`). The server always answers
 *   `machineReportsResume` with its epoch and "saved through". It starts a NEW EPOCH (raised,
 *   never lowered, "saved through" 0) when the history is another one: a different database id,
 *   `issued` below "saved through" (the daemon's disk went back), `confirmed` above it (the
 *   server's database went back), or a daemon epoch above the server's.
 * - A BATCH (`machineReports`) of another epoch is not applied and is answered with resume.
 *   Otherwise each report is checked before anything is applied: at or below "saved through" it
 *   is a repeat and skipped; an unknown kind, a body over the kind's size or not of its shape, and
 *   a session report about a session that does not exist or is not this machine's are REFUSED.
 *   The rest are applied in number order in ONE transaction that also raises "saved through" to
 *   the batch's last number. Then each kind's `afterCommit` runs, and the daemon is told
 *   `machineReportsSaved` with the refusals.
 * - A FAILED BATCH is applied again one report at a time, each in its own transaction with the
 *   raise of "saved through". A report whose apply throws is PARKED (kept with its error in
 *   `machine_reports_parked`) in a transaction that raises "saved through" past it, so the
 *   reports after it are not held up. If parking fails too, the batch stops there: "saved
 *   through" stays at the last saved report and the daemon sends the rest again.
 *   {@link MachineReportService.reapplyParked} applies the parked reports of one kind again.
 * - MARKS AND RUNS (POD-8012). A report marked `removed` is checked against the kind's removal
 *   shape (a kind without one refuses it `invalid`) and goes to the kind's `remove`; a
 *   `restated` mark (value kinds, no body) goes to the kind's `restated`, or is ignored when it
 *   has none. A kind with `applyMany` gets each longest run of consecutive value reports of it in
 *   the batch at once; a removal or a mark ends a run. Every unit (one report, a run, a removal, a
 *   mark) is applied in number order and gets the machine's epoch in its context. When the batch
 *   transaction fails, each unit gets its own transaction, and a failing run is parked whole. A
 *   parked removal or mark keeps its mark in the parked body (`{"$mark": …}`); a parked mark is
 *   applied again only in the epoch it was made in. Every successful value or removal also
 *   stamps its key with the report epoch and number in the same transaction. A parked value or
 *   removal is dropped if that key has a newer stamp or the machine started a new epoch;
 *   event reports remain owed. Every replay rechecks its parked row under the write lock.
 * - THE SESSIONS of a batch are made resident and their write turns held around its
 *   transaction (`SessionMachineReports.hold`), so a session write queued elsewhere cannot wait
 *   for the batch while the batch waits for it.
 *
 * COUNTERS (in memory, per process, since start): per registered kind (all unknown kinds share
 * `unknown`), how many reports were applied, repeated, refused per reason and parked; per machine,
 * how many reports wait on the machine and how old the oldest is, as its last handshake said.
 * {@link MachineReportService.counters} reads them; {@link MachineReportService.logCounters}
 * writes them as one log line. Refusals are logged once per saved batch, summarized by reason.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { createLogger, describeError } from '@podium/logger'
import type { MachineId, SessionId, SessionStatus } from '@podium/model'
import {
  type ControlMessage,
  jsonByteLength,
  type MachineReportRefusal,
  type MachineReportsMessage,
  type MachineReportsStateMessage,
} from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import type { MachineReportHeads, ParkedMachineReport } from '../../store/machine-reports'
import {
  type MachineReportApplyContext,
  type ReportKindDefinition,
  type ReportKindRegistry,
  subjectSessionId,
} from './registry'

const log = createLogger('server:machine-reports')

/**
 * "Saved through" or the epoch moved under a batch (another process saved some of it, or started
 * a new epoch): the transaction is given up and the batch handled again from the database.
 */
class Moved extends Error {
  constructor() {
    super("the machine's saved-through moved under the batch")
  }
}

/** How often one batch is handled again after {@link Moved} before it is answered with resume. */
const MOVED_RETRIES = 2

/** Parked reports one {@link MachineReportService.reapplyParked} call takes at most. */
export const MACHINE_REPORT_REAPPLY_BATCH = 200

/** The session side the mechanism needs; `SessionMachineReports` in production. */
export interface MachineReportSessions {
  owned(
    machineId: MachineId,
    sessionIds: readonly SessionId[],
  ): Promise<Map<SessionId, { readonly status: SessionStatus }>>
  hold<T>(
    load: readonly SessionId[],
    write: readonly SessionId[],
    inTurns: () => Promise<T>,
    afterTurns: (result: T) => Promise<void>,
  ): Promise<void>
  freshen(sessionIds: readonly SessionId[]): void
}

/**
 * The most report frames (handshakes and batches) one machine may have waiting in its chain
 * (POD-8714). A daemon sends its next batch only once the last is answered, so it has one batch
 * and at most a handshake waiting; a frame past this bound is refused unread and the daemon's
 * unanswered reports are sent again on its next link. The chain holds every waiting frame parsed,
 * so it must not grow with what one link sends.
 */
export const MACHINE_REPORT_FRAMES_WAITING_MAX = 4

/** How long an answer that could not be read waits before the next try. */
const ANSWER_RETRY_MS = 2_000

export interface MachineReportServiceDeps<Ports> {
  readonly store: SessionStore
  readonly kinds: ReportKindRegistry<Ports>
  /** The features the kinds apply through. */
  readonly ports: Ports
  readonly sessions: MachineReportSessions
  /** Send a frame to the machine's daemon over this process's socket. */
  readonly send: (machineId: MachineId, message: ControlMessage) => void
  readonly now?: () => number
  /** How long an answer to a machine that could not be read waits before the next try. */
  readonly answerRetryMs?: number
}

/** What the mechanism counted for one kind since this process started. */
export interface MachineReportKindCounters {
  /** Reports of this kind that arrived in a batch of the current epoch, repeats included. */
  received: number
  /** Their bodies' JSON size, in bytes. */
  bytes: number
  applied: number
  repeated: number
  parked: number
  refused: Partial<Record<MachineReportRefusal, number>>
}

/** What the last handshake of a machine said about the reports waiting on it. */
export interface MachineReportsWaiting {
  readonly waiting: number
  readonly oldestWaitingMs?: number
  readonly at: number
}

interface Checked {
  readonly seq: number
  readonly kind: string
  /** The value body, the removal body, or `undefined` for a restated mark. */
  readonly body: unknown
  readonly definition: ReportKindDefinition
  readonly sessionId?: SessionId
  /** A session subject's row status, as the ownership read found it. */
  readonly status?: SessionStatus
  readonly mark?: 'removed' | 'restated'
}

const valueKeyOf = (item: Checked): string => {
  const key = item.definition.key
  if (!key) throw new Error(`the value report kind '${item.kind}' has no key`)
  return key(item.body)
}

/** A report saved through `apply`, whose `afterCommit` runs once the transaction committed. */
interface Applied {
  readonly item: Checked
  readonly epoch: number
  readonly result: unknown
}

/** The key a parked removal or restated mark keeps its mark under, in the parked body. */
const PARKED_MARK = '$mark'

/** A checked report as a parked body: the body itself, or the mark with it. */
const parkedBody = (item: Checked): string =>
  JSON.stringify(
    item.mark === undefined
      ? item.body
      : item.mark === 'removed'
        ? { [PARKED_MARK]: 'removed', body: item.body }
        : { [PARKED_MARK]: 'restated' },
  )

/** A parked body read back: its mark, and the body to check. */
const fromParkedBody = (text: string): { mark?: 'removed' | 'restated'; body: unknown } => {
  const value = JSON.parse(text) as unknown
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as { readonly [PARKED_MARK]?: unknown; readonly body?: unknown }
    if (record[PARKED_MARK] === 'removed') return { mark: 'removed', body: record.body }
    if (record[PARKED_MARK] === 'restated') return { mark: 'restated', body: undefined }
  }
  return { body: value }
}

/**
 * The batch's reports as units applied one after another: a run of consecutive value reports of
 * a kind with `applyMany`, or one report.
 */
const unitsOf = (items: readonly Checked[]): Checked[][] => {
  const units: Checked[][] = []
  for (const item of items) {
    const unit = units.at(-1)
    const head = unit?.[0]
    if (
      unit &&
      head &&
      item.mark === undefined &&
      head.mark === undefined &&
      head.kind === item.kind &&
      item.definition.applyMany
    ) {
      unit.push(item)
    } else {
      units.push([item])
    }
  }
  return units
}

export class MachineReportService<Ports> {
  private readonly chains = new Map<MachineId, Promise<void>>()
  /** Each machine's report frames waiting in its chain or running. */
  private readonly frames = new Map<MachineId, number>()
  /** Report frames refused because their machine had too many waiting, since start. */
  refusedOverChain = 0
  private readonly kindCounters = new Map<string, MachineReportKindCounters>()
  private readonly waiting = new Map<MachineId, MachineReportsWaiting>()
  private readonly now: () => number

  constructor(private readonly deps: MachineReportServiceDeps<Ports>) {
    this.now = deps.now ?? Date.now
  }

  private get store(): SessionStore {
    return this.deps.store
  }

  /** The handshake. */
  onState(machineId: MachineId, message: MachineReportsStateMessage): Promise<void> {
    return this.daemonFrame(machineId, async () => {
      this.waiting.set(machineId, {
        waiting: message.waiting,
        ...(message.oldestWaitingMs !== undefined
          ? { oldestWaitingMs: message.oldestWaitingMs }
          : {}),
        at: this.now(),
      })
      const heads = await this.untilRead(machineId, () => this.store.transact(async () => {
        const now = this.now()
        const held = await this.store.machineReports.heads(machineId, now)
        const why =
          newEpochReason(held, message) ??
          ((await this.store.machineReports.valuePredatesReceipts(machineId, held.epoch, 0))
            ? 'value-receipts-upgrade'
            : undefined)
        if (why === undefined) {
          if (held.databaseId === message.databaseId) return held
          const next = { ...held, databaseId: message.databaseId }
          await this.store.machineReports.writeHeads(next, now)
          return next
        }
        const next: MachineReportHeads = {
          machineId,
          databaseId: message.databaseId,
          epoch: Math.max(held.epoch, message.epoch) + 1,
          savedThrough: 0,
        }
        await this.store.machineReports.writeHeads(next, now)
        await this.store.machineReports.clearValuesApplied(machineId)
        log.info('machine reports start a new epoch', {
          machineId,
          why,
          epoch: next.epoch,
          previousEpoch: held.epoch,
          savedThrough: held.savedThrough,
          issued: message.issued,
          confirmed: message.confirmed,
        })
        return next
      }))
      this.resume(machineId, heads)
      // One line per connect: the counters per kind, and what waits on each machine.
      this.logCounters()
    })
  }

  /** A batch of reports. */
  onBatch(machineId: MachineId, message: MachineReportsMessage): Promise<void> {
    return this.daemonFrame(machineId, async () => {
      try {
        await this.applyBatch(machineId, message, MOVED_RETRIES)
      } catch (err) {
        // The daemon sends nothing more until it is answered: answer with what is saved, and it
        // sends what remains again.
        log.error('a machine report batch could not be handled', {
          machineId,
          err: describeError(err),
        })
        const heads = await this.untilRead(machineId, () =>
          this.store.machineReports.heads(machineId, this.now()),
        )
        this.resume(machineId, heads)
      }
    })
  }

  /**
   * THE MACHINE WAITS FOR THIS ANSWER WITH NO TIMER OF ITS OWN, so a read the database refuses is
   * tried again until it succeeds or the machine's socket closes (its next link asks anew).
   * Without it one short database outage kept every later report on the machine until the link
   * dropped: live, 2026-12-29. The machine's later frames wait in its chain, which is bounded.
   */
  private async untilRead<T>(machineId: MachineId, read: () => Promise<T>): Promise<T> {
    for (let tries = 1; ; tries++) {
      try {
        return await read()
      } catch (err) {
        if (!this.waiting.has(machineId)) throw err
        if (tries === 1)
          log.warn('a machine waits for the answer to its reports; reading it again', {
            machineId,
            err: describeError(err),
          })
        await sleep(this.deps.answerRetryMs ?? ANSWER_RETRY_MS, undefined, { ref: false })
      }
    }
  }

  /** The machine's socket in this process closed. */
  onDisconnected(machineId: MachineId): void {
    this.waiting.delete(machineId)
  }

  /** Resolves once every machine's frames so far are handled. For tests. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.chains.values()])
  }

  /**
   * APPLY THE PARKED REPORTS OF ONE KIND AGAIN, oldest first, each in its own transaction that
   * removes it when it applies; one that fails again stays parked with its new error. For an
   * operator, once the cause is fixed. A session report about a session that is no longer the
   * machine's is removed unapplied. Value reports of an old epoch, or whose key has since
   * applied a newer report (including a removal), are dropped. Event reports remain owed.
   */
  async reapplyParked(
    kind: string,
    limit = MACHINE_REPORT_REAPPLY_BATCH,
  ): Promise<{ applied: number; failed: number; dropped: number }> {
    const definition = this.deps.kinds.get(kind)
    if (!definition) throw new Error(`no report kind '${kind}' is known`)
    const outcome = { applied: 0, failed: 0, dropped: 0 }
    for (const parked of await this.store.machineReports.parkedOfKind(kind, limit)) {
      await this.serial(parked.machineId, async () => {
        let body: unknown
        let mark: 'removed' | 'restated' | undefined
        try {
          const read = fromParkedBody(parked.body)
          mark = read.mark
          if (mark === 'removed') {
            if (!definition.kind.removal) throw new Error('the kind declares no removal')
            body = definition.kind.removal.parse(read.body)
          } else if (mark === undefined) {
            body = definition.kind.body.parse(read.body)
          }
        } catch (err) {
          log.warn('a parked report no longer parses; removed', { kind, seq: parked.seq, err })
          await this.store.transact(() =>
            this.store.machineReports.unpark(parked.machineId, parked.epoch, parked.seq),
          )
          outcome.dropped += 1
          return
        }
        let item: Checked = {
          seq: parked.seq,
          kind,
          body,
          definition,
          ...(mark !== undefined ? { mark } : {}),
          ...(definition.subject === 'session' && mark !== 'restated'
            ? { sessionId: subjectSessionId(body) }
            : {}),
        }
        if (item.sessionId !== undefined) {
          const owned = await this.deps.sessions.owned(parked.machineId, [item.sessionId])
          const row = owned.get(item.sessionId)
          if (!row) {
            await this.store.transact(() =>
              this.store.machineReports.unpark(parked.machineId, parked.epoch, parked.seq),
            )
            outcome.dropped += 1
            return
          }
          item = { ...item, status: row.status }
        }
        const ids = item.sessionId !== undefined ? [item.sessionId] : []
        await this.deps.sessions.hold(
          ids,
          ids,
          async () => {
            try {
              return await this.store.transact(async () => {
                // The list was read outside the transaction. Another process may have replayed
                // this row, accepted a newer value of its key, or started a new epoch meanwhile.
                if (
                  !(await this.store.machineReports.hasParked(
                    parked.machineId,
                    parked.epoch,
                    parked.seq,
                  ))
                )
                  return null
                if (definition.kind.form === 'value') {
                  const heads = await this.store.machineReports.read(parked.machineId)
                  const key = mark === 'restated' ? undefined : valueKeyOf(item)
                  if (
                    heads?.epoch !== parked.epoch ||
                    (await this.store.machineReports.valuePredatesReceipts(
                      parked.machineId,
                      parked.epoch,
                      parked.seq,
                    )) ||
                    (key !== undefined &&
                      (await this.store.machineReports.valueAppliedAtOrAfter(
                        parked.machineId,
                        kind,
                        key,
                        parked.epoch,
                        parked.seq,
                      )))
                  ) {
                    await this.store.machineReports.unpark(
                      parked.machineId,
                      parked.epoch,
                      parked.seq,
                    )
                    return null
                  }
                }
                const applied = await this.applyUnit(parked.machineId, parked.epoch, [item])
                await this.store.machineReports.unpark(parked.machineId, parked.epoch, parked.seq)
                return applied
              })
            } catch (err) {
              this.deps.sessions.freshen(ids)
              outcome.failed += 1
              log.warn('a parked report failed again', {
                kind,
                machineId: parked.machineId,
                seq: parked.seq,
                err: describeError(err),
              })
              return undefined
            }
          },
          async (applied) => {
            if (applied === null) {
              outcome.dropped += 1
              return
            }
            if (!applied) return
            outcome.applied += 1
            await this.runAfterCommit(parked.machineId, applied)
          },
        )
      })
    }
    log.info('reapplied parked machine reports', { kind, ...outcome })
    return outcome
  }

  /** Per kind and per machine, since this process started. */
  counters(): {
    kinds: Record<string, MachineReportKindCounters>
    machines: Record<string, MachineReportsWaiting>
  } {
    return {
      kinds: Object.fromEntries(
        [...this.kindCounters].map(([kind, c]) => [kind, { ...c, refused: { ...c.refused } }]),
      ),
      machines: Object.fromEntries(this.waiting),
    }
  }

  /** The parked reports, for the diagnostics: at most `limit`, oldest first per machine. */
  async parked(limit = MACHINE_REPORT_REAPPLY_BATCH): Promise<ParkedMachineReport[]> {
    return await this.store.machineReports.parkedAll(limit)
  }

  /** The counters as one log line. */
  logCounters(): void {
    log.info('machine report counters', this.counters())
  }

  // ---- the batch ------------------------------------------------------------------------------

  private async applyBatch(
    machineId: MachineId,
    message: MachineReportsMessage,
    retries: number,
  ): Promise<void> {
    const heads = await this.store.machineReports.heads(machineId, this.now())
    if (message.epoch !== heads.epoch) {
      log.info('a machine report batch of another epoch is not applied', {
        machineId,
        batchEpoch: message.epoch,
        epoch: heads.epoch,
      })
      this.resume(machineId, heads)
      return
    }
    const refused = new Map<number, MachineReportRefusal>()
    const accepted: Checked[] = []
    const refuse = (seq: number, kind: string, reason: MachineReportRefusal): void => {
      refused.set(seq, reason)
      const counters = this.count(kind)
      counters.refused[reason] = (counters.refused[reason] ?? 0) + 1
    }
    let last = heads.savedThrough
    for (const item of [...message.items].sort((a, b) => a.seq - b.seq)) {
      const counters = this.count(item.kind)
      const bytes = jsonByteLength(item.body)
      counters.received += 1
      counters.bytes += bytes
      if (item.seq <= heads.savedThrough) {
        counters.repeated += 1
        continue
      }
      last = Math.max(last, item.seq)
      const definition = this.deps.kinds.get(item.kind)
      if (!definition) {
        refuse(item.seq, item.kind, 'unknown-kind')
        continue
      }
      if (item.restated) {
        // A mark of a value kind, with no body and nothing else.
        if (definition.kind.form !== 'value' || item.removed || item.body !== undefined) {
          refuse(item.seq, item.kind, 'invalid')
          continue
        }
        accepted.push({
          seq: item.seq,
          kind: item.kind,
          body: undefined,
          definition,
          mark: 'restated',
        })
        continue
      }
      // A removal of a kind that declares none is refused: nothing could remove the key.
      const shape = item.removed ? definition.kind.removal : definition.kind.body
      if (!shape) {
        refuse(item.seq, item.kind, 'invalid')
        continue
      }
      if (bytes > definition.kind.maxBytes) {
        refuse(item.seq, item.kind, 'too-large')
        continue
      }
      const parsed = shape.safeParse(item.body)
      if (!parsed.success) {
        refuse(item.seq, item.kind, 'invalid')
        continue
      }
      let sessionId: SessionId | undefined
      if (definition.subject === 'session') {
        sessionId = subjectSessionId(parsed.data)
        if (sessionId === undefined) {
          refuse(item.seq, item.kind, 'invalid')
          continue
        }
      }
      accepted.push({
        seq: item.seq,
        kind: item.kind,
        body: parsed.data,
        definition,
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(item.removed ? { mark: 'removed' as const } : {}),
      })
    }
    // OWNERSHIP, before any apply: one read for every session the batch names.
    const named = [...new Set(accepted.flatMap((item) => item.sessionId ?? []))]
    const owned = named.length > 0 ? await this.deps.sessions.owned(machineId, named) : new Map()
    const toApply: Checked[] = []
    for (const item of accepted) {
      if (item.sessionId === undefined) {
        toApply.push(item)
        continue
      }
      const row = owned.get(item.sessionId)
      if (!row) {
        refuse(item.seq, item.kind, 'not-yours')
        continue
      }
      toApply.push({ ...item, status: row.status })
    }
    const write = [...new Set(toApply.flatMap((item) => item.sessionId ?? []))]
    const load = write.filter((sessionId) => {
      const status = owned.get(sessionId)?.status
      const loads = toApply.some(
        (item) => item.sessionId === sessionId && item.definition.loads === 'any',
      )
      return loads || status === 'starting' || status === 'live'
    })
    let through = heads.savedThrough
    if (last === heads.savedThrough) {
      // Only repeats: nothing to save.
      this.deps.send(machineId, {
        type: 'machineReportsSaved',
        epoch: heads.epoch,
        through,
        refused: [],
      })
      return
    }
    let moved = false
    await this.deps.sessions.hold(
      load,
      write,
      async () => {
        try {
          const outcome = await this.saveAll(machineId, heads, toApply, last)
          through = outcome.through
          return outcome.applied
        } catch (err) {
          if (!(err instanceof Moved)) throw err
          moved = true
          return []
        }
      },
      async (applied) => {
        await this.runAfterCommit(machineId, applied)
      },
    )
    if (moved) {
      // Another process saved some of this batch or started a new epoch since "saved through"
      // was read: handle the batch again from the database (its saved reports are repeats now,
      // a batch of an old epoch is answered with resume).
      if (retries > 0) {
        await this.applyBatch(machineId, message, retries - 1)
        return
      }
      this.resume(machineId, await this.store.machineReports.heads(machineId, this.now()))
      return
    }
    const refusals = [...refused]
      .filter(([seq]) => seq <= through)
      .map(([seq, reason]) => ({ seq, reason }))
    if (refusals.length > 0) {
      const reasons: Partial<Record<MachineReportRefusal, number>> = {}
      for (const { reason } of refusals) reasons[reason] = (reasons[reason] ?? 0) + 1
      log.warn('machine reports are refused', {
        machineId,
        epoch: heads.epoch,
        refused: refusals.length,
        reasons,
      })
    }
    this.deps.send(machineId, {
      type: 'machineReportsSaved',
      epoch: heads.epoch,
      through,
      refused: refusals,
    })
  }

  /**
   * Apply the checked reports and move "saved through" from what `heads` read to `last`: in one
   * transaction, or, when that fails, one report at a time with parking. Each transaction first
   * moves "saved through" from the value it expects; when another process moved it meanwhile,
   * {@link Moved} gives the batch up before anything is applied. Returns what was applied and the
   * new "saved through".
   */
  private async saveAll(
    machineId: MachineId,
    heads: MachineReportHeads,
    items: readonly Checked[],
    last: number,
  ): Promise<{ applied: Applied[]; through: number }> {
    const { epoch } = heads
    const move = async (expected: number, to: number): Promise<void> => {
      if (
        !(await this.store.machineReports.moveSavedThrough(
          machineId,
          epoch,
          expected,
          to,
          this.now(),
        ))
      )
        throw new Moved()
    }
    const units = unitsOf(items)
    try {
      const applied = await this.store.transact(async () => {
        await move(heads.savedThrough, last)
        const out: Applied[] = []
        for (const [index, unit] of units.entries()) {
          // The reports applied after this unit in this transaction (POD-8015).
          const later = units.slice(index + 1).flat()
          out.push(...(await this.applyUnit(machineId, epoch, unit, later)))
        }
        return out
      })
      for (const item of items) this.count(item.kind).applied += 1
      return { applied, through: last }
    } catch (err) {
      if (err instanceof Moved) throw err
      log.warn('a machine report batch failed; applying it one report at a time', {
        machineId,
        reports: items.length,
        err: describeError(err),
      })
    }
    // What the rolled-back transaction installed on live sessions goes back first.
    this.deps.sessions.freshen([...new Set(items.flatMap((item) => item.sessionId ?? []))])
    const applied: Applied[] = []
    let through = heads.savedThrough
    for (const unit of units) {
      const head = unit[0]
      const end = unit.at(-1)?.seq
      if (!head || end === undefined) continue
      try {
        const out = await this.store.transact(async () => {
          await move(through, end)
          return await this.applyUnit(machineId, epoch, unit)
        })
        applied.push(...out)
        for (const item of unit) this.count(item.kind).applied += 1
        through = end
      } catch (err) {
        if (err instanceof Moved) {
          if (through === heads.savedThrough) throw err
          return { applied, through }
        }
        const sessionIds = [...new Set(unit.flatMap((item) => item.sessionId ?? []))]
        if (sessionIds.length > 0) this.deps.sessions.freshen(sessionIds)
        const error = describeError(err)
        try {
          // The whole unit is parked: a run given to applyMany fails as one.
          await this.store.transact(async () => {
            await move(through, end)
            for (const item of unit) {
              await this.store.machineReports.park(
                {
                  machineId,
                  epoch,
                  seq: item.seq,
                  kind: item.kind,
                  body: parkedBody(item),
                  error: typeof error === 'string' ? error : JSON.stringify(error),
                },
                this.now(),
              )
            }
          })
        } catch (parkErr) {
          // Nothing past the last saved report is confirmed: the daemon sends the rest again.
          log.error('a machine report could not be parked; the batch stops', {
            machineId,
            seq: head.seq,
            kind: head.kind,
            err: describeError(parkErr),
          })
          return { applied, through }
        }
        for (const item of unit) this.count(item.kind).parked += 1
        log.error('a machine report is parked', {
          machineId,
          seq: head.seq,
          ...(unit.length > 1 ? { through: end } : {}),
          kind: head.kind,
          ...(head.mark !== undefined ? { mark: head.mark } : {}),
          err: error,
        })
        through = end
      }
    }
    // Refused reports after the last applied one are saved too.
    if (last > through) {
      try {
        await this.store.transact(() => move(through, last))
        through = last
      } catch (err) {
        log.error('could not raise saved-through past refused reports', {
          machineId,
          err: describeError(err),
        })
      }
    }
    return { applied, through }
  }

  /**
   * Apply one unit in the caller's transaction: a restated mark, a removal, a run for
   * `applyMany`, or one report for `apply`. Returns what `afterCommit` gets. `later`: the
   * reports applied after it in the same transaction.
   */
  private async applyUnit(
    machineId: MachineId,
    epoch: number,
    unit: readonly Checked[],
    later: readonly Checked[] = [],
  ): Promise<Applied[]> {
    const head = unit[0]
    const end = unit.at(-1)
    if (!head || !end) return []
    const { definition } = head
    const ctx = this.context(
      machineId,
      end.seq,
      epoch,
      later,
      unit.length === 1 ? head.status : undefined,
    )
    if (head.mark === 'restated') {
      await definition.restated?.(ctx)
      return []
    }
    let applied: Applied[] = []
    if (head.mark === 'removed') {
      if (!definition.remove) throw new Error(`the report kind '${head.kind}' has no remove`)
      await definition.remove(head.body as never, ctx)
    } else if (definition.applyMany) {
      await definition.applyMany(
        unit.map((item) => item.body as never),
        ctx,
      )
    } else {
      if (!definition.apply) throw new Error(`the report kind '${head.kind}' has no apply`)
      applied = [{ item: head, epoch, result: await definition.apply(head.body as never, ctx) }]
    }
    if (definition.kind.form === 'value') {
      await this.store.machineReports.markValuesApplied(
        machineId,
        head.kind,
        epoch,
        unit.map((item) => ({ key: valueKeyOf(item), seq: item.seq })),
      )
    }
    return applied
  }

  private async runAfterCommit(machineId: MachineId, applied: readonly Applied[]): Promise<void> {
    for (const { item, epoch, result } of applied) {
      const step = item.definition.afterCommit
      if (!step) continue
      try {
        await step(
          result,
          item.body as never,
          this.context(machineId, item.seq, epoch, [], item.status),
        )
      } catch (err) {
        // The report is saved; what follows from it is not repeated.
        log.error('a machine report step after commit failed', {
          machineId,
          seq: item.seq,
          kind: item.kind,
          err: describeError(err),
        })
      }
    }
  }

  private context(
    machineId: MachineId,
    seq: number,
    epoch: number,
    later: readonly Checked[] = [],
    status?: SessionStatus,
  ): MachineReportApplyContext<Ports> {
    return {
      machineId,
      seq,
      epoch,
      now: this.now(),
      ports: this.deps.ports,
      later: later.map((item) => ({ kind: item.kind, body: item.body })),
      ...(status !== undefined ? { sessionStatus: status } : {}),
    }
  }

  private resume(machineId: MachineId, heads: MachineReportHeads): void {
    this.deps.send(machineId, {
      type: 'machineReportsResume',
      epoch: heads.epoch,
      through: heads.savedThrough,
      kinds: this.deps.kinds.names(),
    })
  }

  private count(kind: string): MachineReportKindCounters {
    // Machine-supplied names, including those on repeats, cannot add unbounded keys.
    const key = this.deps.kinds.get(kind) ? kind : 'unknown'
    let found = this.kindCounters.get(key)
    if (!found) {
      found = { received: 0, bytes: 0, applied: 0, repeated: 0, parked: 0, refused: {} }
      this.kindCounters.set(key, found)
    }
    return found
  }

  /** A frame from the machine's daemon, in its chain while the chain has room. */
  private daemonFrame(machineId: MachineId, fn: () => Promise<void>): Promise<void> {
    const waiting = this.frames.get(machineId) ?? 0
    if (waiting >= MACHINE_REPORT_FRAMES_WAITING_MAX) {
      this.refusedOverChain += 1
      if (this.refusedOverChain === 1 || this.refusedOverChain % 1000 === 0)
        log.warn('refused a machine report frame: its machine has too many waiting', {
          machineId,
          waiting,
          refused: this.refusedOverChain,
        })
      return Promise.resolve()
    }
    this.frames.set(machineId, waiting + 1)
    return this.serial(machineId, fn).finally(() => {
      const left = (this.frames.get(machineId) ?? 1) - 1
      if (left > 0) this.frames.set(machineId, left)
      else this.frames.delete(machineId)
    })
  }

  /** One machine's frames in arrival order. */
  private serial(machineId: MachineId, fn: () => Promise<void>): Promise<void> {
    const prev = this.chains.get(machineId) ?? Promise.resolve()
    const next = prev.then(fn, fn).catch((err: unknown) => {
      log.error('a machine report frame failed', { machineId, err: describeError(err) })
    })
    this.chains.set(machineId, next)
    void next.then(() => {
      if (this.chains.get(machineId) === next) this.chains.delete(machineId)
    })
    return next
  }
}

/** Why the daemon's history is not the one the server saved; `undefined` when it is. */
export function newEpochReason(
  held: MachineReportHeads,
  stated: Pick<MachineReportsStateMessage, 'databaseId' | 'epoch' | 'issued' | 'confirmed'>,
): string | undefined {
  if (held.epoch === 0) return 'first-handshake'
  if (held.databaseId !== null && held.databaseId !== stated.databaseId) return 'other-database'
  if (stated.issued < held.savedThrough) return 'daemon-went-back'
  if (stated.confirmed > held.savedThrough) return 'server-went-back'
  if (stated.epoch > held.epoch) return 'daemon-epoch-ahead'
  return undefined
}
