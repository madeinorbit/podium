/**
 * THE HAND-OVER OF MACHINE COMMANDS, AND WHAT COMES BACK (POD-7688; ADR 15 D2, D5).
 *
 * One per workspace store, in every server process. Only the process that holds a machine's
 * socket sends to that machine; every decision is read from and written to the database, so
 * after a restart, or on another process, the next `machineCommandsReceived` gives the same
 * result.
 *
 * - THE MARK. A daemon states its database id, epoch and mark after every connect and every
 *   stored command. The same history moves the `received` number and the commands at or below
 *   it; another history (a new database id, a mark lower than `received`, a mark above
 *   `offered`, an epoch the server never gave out) starts a new epoch: the handed-over commands
 *   that have not ended become `unknown` and are never sent again, the daemon is told the new
 *   epoch, and numbering goes on after `offered`. An older epoch is refused.
 * - THE HAND-OVER, by the process holding the socket, once the daemon stated its mark on that
 *   socket: after the mark (everything above it again, and every open cancel), and when a
 *   created or cancelled command nudges the machine (`modules/machine-nudges`: the wake-up
 *   signal between processes, and a poll that heals a lost signal). At most {@link MACHINE_COMMAND_SEND_WINDOW} commands go beyond
 *   the daemon's mark. A waiting command past `start_by` expires instead; a `recheck` kind whose
 *   member no longer holds its verb on the machine (`use`, or `manage`) ends `failed` with
 *   `access-ended`.
 * - REPORTS, machine reports (POD-7725) applied in the report batch's transaction. A start moves
 *   the command to `running`; a result ends it with a guarded update, so a repeated report
 *   changes nothing, and `onCommandEnded` handlers run in that transaction. The machine report
 *   mechanism confirms them.
 * - THE SWEEP is two background jobs (`sweep-jobs.ts`, POD-7291): waiting commands past
 *   `start_by` expire, and ended commands leave after their retention. A background worker runs
 *   them; this service keeps no timer for them.
 * - COMMAND FILES (POD-8060): the process holding the socket also answers the daemon's reads of
 *   a running command's files (`command-file-reads.ts`, wired with the link's frames), from the
 *   database and the workspace's file storage, frame by frame. Nothing else here changes: a
 *   command's file rows go in the transaction that ends it (`announceEnded`).
 * - A RESULT OF A COMMAND THE SERVER ALREADY ENDED (a person stopped waiting, the cancel rule
 *   `abandon`) is dropped; its stored cancel is cleared, so it is not sent again.
 *
 * In memory: which machines have stated their mark on a socket of this process (live runtime
 * state, cleared on disconnect), a promise chain per machine that keeps its frames in arrival
 * order, and a short timer while a command could not be prepared yet (`PrepareLater`; a connect
 * to another process hands the command over there). None is a copy of a table.
 */

import { createLogger, describeError } from '@podium/logger'
import type { MachineId, UserId } from '@podium/model'
import {
  CAP_MACHINE_COMMANDS_V1,
  type ControlMessage,
  jsonByteLength,
  MACHINE_COMMAND_JSON_MAX_BYTES,
  MACHINE_COMMAND_SEND_WINDOW,
  type MachineCommandsReceivedMessage,
  type MachineReportBody,
} from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import { afterCommit } from '../../store/executor/executor'
import type { MachineCommandHeads, MachineCommandRow } from '../../store/machine-commands'
import { stopping } from '../cloud/power'
import type { MachineNudges } from '../machine-nudges'
import { commandProgressed, commandStarted, effectIdOfCommand } from './command-status'
import {
  announceEnded,
  commandEndedContext,
  endCommandsOfDeletedMachine,
  MACHINE_COMMANDS_NUDGE,
  viewOf,
} from './commands'
import {
  type MachineCommandKinds,
  type MachineRecheckVerb,
  machineCommandKinds,
  PrepareLater,
  PrepareRefusal,
  recheckVerbOf,
} from './kinds'

const log = createLogger('server:machine-commands')

export interface MachineCommandServiceDeps {
  readonly store: SessionStore
  readonly kinds?: MachineCommandKinds
  /**
   * Send a frame to the machine's daemon over this process's socket. False when it was not
   * sent: no socket here, or the socket did not accept machine.commands.v1. Never queued.
   */
  readonly send: (machineId: MachineId, message: ControlMessage) => boolean
  /** The machine's socket in this process accepted machine.commands.v1. */
  readonly linkSupports: (machineId: MachineId) => boolean
  /** May this member still use this machine? For kinds declared with `recheck: 'use'`. */
  readonly mayUseMachine: (member: UserId, machineId: MachineId) => Promise<boolean>
  /**
   * May this member still manage this machine? For kinds declared with `recheck: 'manage'`
   * (POD-8074): the same rows `manage` is decided from when a person asks.
   */
  readonly mayManageMachine: (member: UserId, machineId: MachineId) => Promise<boolean>
  /** The nudges of this process: a created or cancelled command nudges its machine. */
  readonly nudges: MachineNudges
  /**
   * Run `fn` holding the write turns of these sessions (`SessionRepository.holdSessionWrites`),
   * for a kind's {@link ServerCommandKind.writeTurns}. Without it, no turn is taken.
   */
  readonly holdWrites?: <T>(sessionIds: readonly string[], fn: () => Promise<T>) => Promise<T>
  readonly now?: () => number
  /** How long a command that could not be prepared waits ({@link PREPARE_LATER_MS}); for tests. */
  readonly prepareLaterMs?: number
}

/** What this process knows about a machine whose daemon stated its mark on a socket here. */
interface Link {
  readonly epoch: number
  /** The last mark stated on this link: the same mark again means the daemon saw a gap. */
  lastMark: number
  /** The `database_id` of the daemon database behind this link, as its last mark stated. */
  databaseId: string
  /** Armed while a command could not be prepared yet ({@link PrepareLater}). */
  retry?: ReturnType<typeof setTimeout>
}

/** How long a hand-over that could not prepare a command waits before it is tried again. */
export const PREPARE_LATER_MS = 5_000

type MarkDecision =
  | { readonly kind: 'refused'; readonly why: string; readonly epoch: number }
  | { readonly kind: 'accepted'; readonly epoch: number }
  | {
      readonly kind: 'new-epoch'
      readonly epoch: number
      readonly after: number
      readonly why: string
      readonly ended: number
    }

export class MachineCommandService {
  private readonly links = new Map<MachineId, Link>()
  private readonly chains = new Map<MachineId, Promise<void>>()
  private readonly kinds: MachineCommandKinds
  private readonly now: () => number
  private unsubscribe: (() => void) | undefined
  private closed = false

  constructor(private readonly deps: MachineCommandServiceDeps) {
    this.kinds = deps.kinds ?? machineCommandKinds
    this.now = deps.now ?? Date.now
  }

  /**
   * Whether `member` may use the machine now: the decision of a `recheck` kind's hand-over, for a
   * caller that refuses up front what the hand-over would end (a first start, POD-7758).
   */
  async mayUseMachine(member: UserId, machineId: MachineId): Promise<boolean> {
    return await this.deps.mayUseMachine(member, machineId)
  }

  private get store(): SessionStore {
    return this.deps.store
  }

  /** Listen for nudges. */
  start(): void {
    this.unsubscribe = this.deps.nudges.on(MACHINE_COMMANDS_NUDGE, (machineId) => {
      if (this.links.has(machineId)) {
        void this.serial(machineId, () => this.handOver(machineId, 'new', true))
      }
    })
  }

  async close(): Promise<void> {
    this.closed = true
    for (const link of this.links.values()) clearTimeout(link.retry)
    this.unsubscribe?.()
    await this.settled()
  }

  /** Resolves once every frame and hand-over started so far has settled. For tests. */
  async settled(): Promise<void> {
    while (this.chains.size > 0) {
      await Promise.allSettled([...this.chains.values()])
    }
  }

  /** Does the machine's daemon run machine commands? From its stored build report. */
  async machineSupportsCommands(machineId: MachineId): Promise<boolean> {
    return machineSupportsCommands(this.store, machineId)
  }

  // ---- daemon frames ---------------------------------------------------------------------------

  onCommandsReceived(machineId: MachineId, message: MachineCommandsReceivedMessage): Promise<void> {
    return this.serial(machineId, () => this.applyMark(machineId, message))
  }

  /**
   * A START REPORT (POD-7725: a machine report, applied in the report batch's transaction). A
   * report of another epoch than the machine's commands changes nothing.
   */
  async reportStarted(
    machineId: MachineId,
    report: MachineReportBody<'machineCommandStarted'>,
    opts: {
      /** The command's result follows in this transaction: it moves the record (POD-8015). */
      readonly endsInBatch?: boolean
    } = {},
  ): Promise<void> {
    const heads = await this.store.machineCommands.heads(machineId, this.now())
    if (report.epoch !== heads.epoch) {
      log.warn('refused a machine command start report of another epoch', {
        machineId,
        id: report.id,
        reportEpoch: report.epoch,
        epoch: heads.epoch,
      })
      return
    }
    const started = await this.store.machineCommands.startReported(report.id, machineId, this.now())
    // A kind with a status: its record runs, in this transaction (POD-8015).
    if (started && opts.endsInBatch !== true) {
      await commandStarted(this.store, this.kinds.get(started.kind), started)
    }
  }

  /**
   * A STEP REPORT (POD-8017: a machine report of form value, applied in the report batch's
   * transaction): the running command's record takes the step as its `stage`. A command no record
   * asked for costs no statement; a report of another epoch, of a command whose record does not
   * run, or with the step it is at changes nothing.
   */
  async reportProgress(
    machineId: MachineId,
    report: MachineReportBody<'machineCommandProgress'>,
  ): Promise<void> {
    if (effectIdOfCommand(report.id) === undefined) return
    const heads = await this.store.machineCommands.heads(machineId, this.now())
    if (report.epoch !== heads.epoch) return
    await commandProgressed(this.store, machineId, report.id, report.stage, report.percent)
  }

  /**
   * A RESULT REPORT (POD-7725: a machine report, applied in the report batch's transaction). The
   * guarded end and the `onCommandEnded` handlers run in that transaction; a repeat changes
   * nothing.
   */
  async reportResult(
    machineId: MachineId,
    report: MachineReportBody<'machineCommandResult'>,
  ): Promise<void> {
    const now = this.now()
    const heads = await this.store.machineCommands.heads(machineId, now)
    if (report.epoch !== heads.epoch) {
      log.warn('refused a machine command result report of another epoch', {
        machineId,
        id: report.id,
        reportEpoch: report.epoch,
        epoch: heads.epoch,
      })
      return
    }
    const tooLarge = jsonByteLength(report.result) > MACHINE_COMMAND_JSON_MAX_BYTES
    const ended = await this.store.machineCommands.endReported(report.id, machineId, {
      state: tooLarge ? 'failed' : report.state,
      reason: tooLarge ? 'result-too-large' : (report.reason ?? null),
      resultJson: tooLarge || report.result === undefined ? null : JSON.stringify(report.result),
      now,
    })
    if (ended) await announceEnded(commandEndedContext(this.store), [ended], this.kinds)
    // A command the server ended before the machine's result (a person stopped waiting for it,
    // POD-8060): the result is dropped, and its cancel need not go out again.
    else await this.store.machineCommands.cancelSettled(report.id, machineId, now)
  }

  /** The machine's socket in this process closed. */
  onDisconnected(machineId: MachineId): void {
    this.links.delete(machineId)
  }

  /**
   * The machine was deleted, in the caller's transaction: its waiting commands end `failed`
   * with `machine-deleted`, the ones handed over and not ended `unknown`. This process forgets
   * the machine's link only once that transaction commits: a revocation that rolls back leaves
   * the machine connected, and its commands must still go out.
   */
  async onMachineDeleted(machineId: MachineId): Promise<void> {
    await endCommandsOfDeletedMachine(this.store, machineId, this.now(), this.kinds)
    afterCommit(() => {
      this.links.delete(machineId)
    }, 'machine-commands.forget-link')
  }

  // ---- the mark and the epochs -----------------------------------------------------------------

  private async applyMark(machineId: MachineId, message: MachineCommandsReceivedMessage) {
    if (!this.deps.linkSupports(machineId)) {
      // A daemon sends its mark only once the server accepted machine commands, so a mark that
      // finds no such daemon here means this process holds no command link for the machine:
      // its commands wait until the next connect. Never silent (POD-7994).
      log.warn('dropped a machine command mark: no daemon with machine commands is attached', {
        machineId,
        mark: message.mark,
        epoch: message.epoch,
      })
      return
    }
    const now = this.now()
    const decision = await this.store.transact(async (): Promise<MarkDecision> => {
      const heads = await this.store.machineCommands.heads(machineId, now)
      const verdict = judgeMark(heads, message)
      if (verdict.kind === 'refused') return { ...verdict, epoch: heads.epoch }
      if (verdict.kind === 'accepted') {
        await this.store.machineCommands.receivedUpTo(machineId, message.mark, now)
        await this.store.machineCommands.writeHeads(
          {
            machineId,
            epoch: heads.epoch,
            offered: heads.offered,
            received: message.mark,
            databaseId: message.databaseId,
          },
          now,
        )
        return { kind: 'accepted', epoch: heads.epoch }
      }
      const epoch = Math.max(heads.epoch, message.epoch) + 1
      const ended = await this.store.machineCommands.endSentOfMachine(
        machineId,
        'daemon-history-replaced',
        now,
      )
      await announceEnded(commandEndedContext(this.store), ended, this.kinds)
      await this.store.machineCommands.writeHeads(
        {
          machineId,
          epoch,
          offered: heads.offered,
          received: heads.offered,
          databaseId: message.databaseId,
        },
        now,
      )
      return {
        kind: 'new-epoch',
        epoch,
        after: heads.offered,
        why: verdict.why,
        ended: ended.length,
      }
    })
    if (decision.kind === 'refused') {
      log.warn('refused a machine command mark', {
        machineId,
        why: decision.why,
        markEpoch: message.epoch,
        epoch: decision.epoch,
      })
      this.links.delete(machineId)
      return
    }
    if (decision.kind === 'new-epoch') {
      log.warn('started a new machine command epoch', {
        machineId,
        why: decision.why,
        epoch: decision.epoch,
        after: decision.after,
        endedAsUnknown: decision.ended,
      })
      this.deps.send(machineId, {
        type: 'machineCommandsResume',
        epoch: decision.epoch,
        after: decision.after,
      })
    }
    // A new link, a new epoch, or the same mark again (the daemon saw a gap, or reconnected
    // before this process heard the old socket close): send everything above the mark. A mark
    // that moved is progress: only what was never handed over goes out.
    const link = this.links.get(machineId)
    if (!link || link.epoch !== decision.epoch || link.lastMark === message.mark) {
      this.links.set(machineId, {
        epoch: decision.epoch,
        lastMark: message.mark,
        databaseId: message.databaseId,
      })
      await this.handOver(machineId, 'resend', true)
      return
    }
    link.lastMark = message.mark
    link.databaseId = message.databaseId
    await this.handOver(machineId, 'new', false)
  }

  // ---- the hand-over ---------------------------------------------------------------------------

  /**
   * Send this machine its commands: `resend` everything above the daemon's mark, or only the
   * `new` ones never handed over; with `cancels`, every open cancel request too (after a new
   * link, and on a nudge, which a cancel request sends).
   */
  private async handOver(
    machineId: MachineId,
    mode: 'resend' | 'new',
    cancels: boolean,
    turns: readonly string[] = [],
  ): Promise<void> {
    const link = this.links.get(machineId)
    if (!link || this.closed || !this.deps.linkSupports(machineId)) return
    const now = this.now()
    // THE SESSIONS' WRITE TURNS BEFORE THE LEASE (POD-7759). A command whose `prepare` writes a
    // session whose turn this pass does not hold is not handed over here, nor any after it: the
    // next pass takes the turns of all of them first, then its transaction.
    const hold = this.deps.holdWrites
    const held = new Set(turns)
    let wanted: string[] | undefined
    let later = false
    const pass = () =>
      this.store.transact(async () => {
        wanted = undefined
        later = false
        const heads = await this.store.machineCommands.heads(machineId, now)
        if (heads.epoch !== link.epoch) return undefined
        const expired = await this.store.machineCommands.expireDueOfMachine(machineId, now)
        await announceEnded(commandEndedContext(this.store), expired, this.kinds)
        const rows = await this.store.machineCommands.waitingAbove(
          machineId,
          heads.received,
          MACHINE_COMMAND_SEND_WINDOW,
        )
        const cloud = rows.length > 0 ? await this.store.cloudMachines.get(machineId) : undefined
        // The stop before a delete goes behind what was sent before it, and nothing behind it.
        const last =
          cloud?.operationKind === 'preparing-end' && cloud.operationRef
            ? await this.store.machineCommands.get(cloud.operationRef)
            : undefined
        const heldForWake =
          cloud &&
          !last &&
          (stopping(cloud) ||
            cloud.powerObserved === 'asleep' ||
            cloud.powerObserved === 'sleeping')
        // A FIFO orders receipt only. Hold every session partition until the last
        // resume script actually ends, including across reconnects and resends.
        const resuming =
          cloud?.purpose === 'sandbox' &&
          !heldForWake &&
          (await this.store.machineCommands.openOfKind(machineId, 'cloud.projectResume')).length > 0
        const out: MachineCommandRow[] = []
        const access = new Map<string, boolean>()
        let offered = heads.offered
        for (const row of rows) {
          // Keep the command sequence intact. A new send belongs to the next boot.
          if (heldForWake && row.id !== cloud?.operationRef) break
          if (last && row.seq > last.seq) break
          if (resuming && row.kind !== 'cloud.projectResume' && row.kind !== 'cloud.prepareSleep')
            break
          if (row.afterSeq !== null) {
            if (mode === 'resend') out.push(row)
            continue
          }
          // Once one command waits for turns, the rest wait too (their order is the numbering):
          // their turns are gathered, so the next pass takes every turn of the window at once.
          const rowTurns = hold ? this.writeTurnsOf(row) : []
          if (wanted || rowTurns.some((turn) => !held.has(turn))) {
            wanted = [...(wanted ?? held), ...rowTurns]
            continue
          }
          const sent = await this.handOverOne(row, heads, offered, access, now)
          if (sent === 'later') later = true
          if (sent === 'later' || sent === 'stop') break
          if (sent === undefined) continue
          offered = sent.seq
          out.push(sent)
        }
        if (offered !== heads.offered) {
          await this.store.machineCommands.writeHeads(
            {
              machineId,
              epoch: heads.epoch,
              offered,
              received: heads.received,
              databaseId: heads.databaseId,
            },
            now,
          )
        }
        return {
          rows: out,
          cancels: cancels ? await this.store.machineCommands.cancelsOfMachine(machineId) : [],
        }
      })
    let plan: Awaited<ReturnType<typeof pass>>
    try {
      plan = hold && held.size > 0 ? await hold([...held], pass) : await pass()
    } finally {
      // Also when the pass failed: a read that fails in its transaction can fail the rest of it.
      if (later) this.handOverLater(machineId, link)
    }
    if (!plan) return
    for (const row of plan.rows) {
      this.deps.send(machineId, {
        type: 'machineCommand',
        epoch: row.epoch ?? link.epoch,
        seq: row.seq,
        after: row.afterSeq ?? 0,
        id: row.id,
        kind: row.kind,
        partition: row.partition,
        body: JSON.parse(row.bodyJson) as unknown,
        ...(row.runIfJson !== null ? { runIf: JSON.parse(row.runIfJson) as unknown } : {}),
      })
    }
    for (const id of plan.cancels) this.deps.send(machineId, { type: 'machineCommandCancel', id })
    if (wanted) await this.handOver(machineId, 'new', false, [...new Set(wanted)])
  }

  /** Try the hand-over again in a moment, while this link stands. One timer per link. */
  private handOverLater(machineId: MachineId, link: Link): void {
    if (link.retry !== undefined || this.closed) return
    link.retry = setTimeout(() => {
      link.retry = undefined
      // A repeated mark made a new link and handed over itself; a disconnect ended this one.
      if (this.links.get(machineId) !== link) return
      void this.serial(machineId, () => this.handOver(machineId, 'new', false))
    }, this.deps.prepareLaterMs ?? PREPARE_LATER_MS)
    link.retry.unref?.()
  }

  /** The write turns a waiting command's `prepare` needs; none for a body that does not parse. */
  private writeTurnsOf(row: MachineCommandRow): readonly string[] {
    const turns = this.kinds.get(row.kind)?.writeTurns
    if (!turns) return []
    try {
      return turns(JSON.parse(row.bodyJson) as unknown)
    } catch {
      return []
    }
  }

  /**
   * Hand one command over for the first time, or end it here. `undefined`: it ended (access,
   * prepare); `stop`: this process cannot hand it over, so nothing after it goes either;
   * `later`: the same for now, and this process tries again ({@link PrepareLater}).
   */
  private async handOverOne(
    row: MachineCommandRow,
    heads: MachineCommandHeads,
    offered: number,
    access: Map<string, boolean>,
    now: number,
  ): Promise<MachineCommandRow | 'stop' | 'later' | undefined> {
    const kind = this.kinds.get(row.kind)
    if (!kind) {
      // A kind another (newer) server process defined: it hands this over, in order.
      return 'stop'
    }
    const endHere = async (reason: string): Promise<undefined> => {
      const ended = await this.store.machineCommands.endUnsent(row.id, {
        state: 'failed',
        reason,
        now,
      })
      if (ended) await announceEnded(commandEndedContext(this.store), [ended], this.kinds)
      return undefined
    }
    const verb = recheckVerbOf(kind.recheck)
    if (verb !== undefined && row.onBehalfOf !== null) {
      // One answer per member and verb in a pass: the machine is this pass's one machine.
      const key = `${verb}:${row.onBehalfOf}`
      let allowed = access.get(key)
      if (allowed === undefined) {
        allowed = await this.mayHold(verb, row.onBehalfOf, row.machineId)
        access.set(key, allowed)
      }
      if (!allowed) return await endHere('access-ended')
    }
    let bodyJson = row.bodyJson
    if (kind.prepare) {
      try {
        const body = await kind.prepare(viewOf(row), this.store)
        if (jsonByteLength(body) > MACHINE_COMMAND_JSON_MAX_BYTES)
          return await endHere('body-too-large')
        bodyJson = JSON.stringify(body ?? null)
      } catch (error) {
        if (error instanceof PrepareRefusal) return await endHere(error.reason.slice(0, 2000))
        if (error instanceof PrepareLater) {
          log.warn('a machine command waits: it cannot be prepared now', {
            id: row.id,
            err: describeError(error.cause ?? error),
          })
          return 'later'
        }
        log.warn('a machine command could not be prepared', {
          id: row.id,
          err: describeError(error),
        })
        return await endHere('prepare-failed')
      }
    }
    return await this.store.machineCommands.handOver({
      id: row.id,
      afterSeq: offered,
      epoch: heads.epoch,
      bodyJson,
      now,
    })
  }

  private async mayHold(
    verb: MachineRecheckVerb,
    member: UserId,
    machineId: MachineId,
  ): Promise<boolean> {
    return verb === 'manage'
      ? await this.deps.mayManageMachine(member, machineId)
      : await this.deps.mayUseMachine(member, machineId)
  }

  /** Run `work` after every earlier piece of work for this machine. */
  private serial(machineId: MachineId, work: () => Promise<void>): Promise<void> {
    const previous = this.chains.get(machineId) ?? Promise.resolve()
    const next = previous.then(work).catch((error: unknown) => {
      log.warn('machine command work failed', { machineId, err: describeError(error) })
    })
    this.chains.set(machineId, next)
    void next.finally(() => {
      if (this.chains.get(machineId) === next) this.chains.delete(machineId)
    })
    return next
  }
}

/**
 * Is this the history the server knows? A fresh daemon database (epoch 0, mark 0) is a new
 * history whatever the server's epoch; any other mark of an older epoch is a stale copy.
 */
export function judgeMark(
  heads: Pick<MachineCommandHeads, 'epoch' | 'received' | 'offered' | 'databaseId'>,
  message: Pick<MachineCommandsReceivedMessage, 'databaseId' | 'epoch' | 'mark'>,
): { kind: 'accepted' } | { kind: 'refused'; why: string } | { kind: 'new-epoch'; why: string } {
  const fresh = message.epoch === 0 && message.mark === 0
  if (!fresh && message.epoch < heads.epoch) return { kind: 'refused', why: 'an older epoch' }
  if (heads.databaseId !== null && heads.databaseId !== message.databaseId) {
    return { kind: 'new-epoch', why: 'another daemon database' }
  }
  if (message.epoch > heads.epoch) {
    return { kind: 'new-epoch', why: 'an epoch the server never gave out' }
  }
  if (message.mark < heads.received) return { kind: 'new-epoch', why: 'the mark went back' }
  if (message.mark > heads.offered) return { kind: 'new-epoch', why: 'a mark above what was sent' }
  return { kind: 'accepted' }
}

/** Does the machine's daemon run machine commands? From its stored build report. */
export async function machineSupportsCommands(
  store: SessionStore,
  machineId: MachineId,
): Promise<boolean> {
  const machine = await store.machines.getMachine(machineId)
  return machine?.deliveryCaps?.includes(CAP_MACHINE_COMMANDS_V1) === true
}
