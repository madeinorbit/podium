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
 *   member may no longer use the machine ends `failed` with `access-ended`.
 * - REPORTS. A start moves the command to `running`; a result ends it with a guarded update, so
 *   a repeated report changes nothing, and `onCommandEnded` handlers run in that transaction.
 *   Every report is confirmed after the commit, also one that was refused for its epoch.
 * - THE SWEEP, on the effect sweep's cadence: waiting commands past `start_by` expire, and
 *   ended commands leave after {@link MACHINE_COMMAND_RETENTION_MS}.
 *
 * In memory: which machines have stated their mark on a socket of this process (live runtime
 * state, cleared on disconnect), and a promise chain per machine that keeps its frames in
 * arrival order. Neither is a copy of a table.
 */
import { createLogger, describeError } from '@podium/logger'
import type { MachineId, UserId } from '@podium/model'
import {
  CAP_MACHINE_COMMANDS_V1,
  type ControlMessage,
  jsonByteLength,
  MACHINE_COMMAND_JSON_MAX_BYTES,
  MACHINE_COMMAND_SEND_WINDOW,
  type MachineCommandResultMessage,
  type MachineCommandStartedMessage,
  type MachineCommandsReceivedMessage,
} from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import { afterCommit } from '../../store/executor/executor'
import type { MachineCommandHeads, MachineCommandRow } from '../../store/machine-commands'
import { EFFECT_SWEEP_INTERVAL_MS } from '../effects/runner'
import type { MachineNudges } from '../machine-nudges'
import {
  announceEnded,
  MACHINE_COMMAND_RETENTION_MS,
  MACHINE_COMMANDS_NUDGE,
  viewOf,
} from './commands'
import { type MachineCommandKinds, machineCommandKinds } from './kinds'

const log = createLogger('server:machine-commands')

/** Rows one sweep step expires or removes at most; the next sweep takes the rest. */
export const MACHINE_COMMAND_SWEEP_BATCH = 500
/** Removal batches one sweep runs at most. */
export const MACHINE_COMMAND_PURGE_ROUNDS = 10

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
  /** May this member still use this machine? For kinds declared with `recheck`. */
  readonly mayUseMachine: (member: UserId, machineId: MachineId) => Promise<boolean>
  /** The nudges of this process: a created or cancelled command nudges its machine. */
  readonly nudges: MachineNudges
  readonly now?: () => number
  /** The sweep's period; `0` turns it off. Default: the effect sweep's. */
  readonly sweepMs?: number
}

/** What this process knows about a machine whose daemon stated its mark on a socket here. */
interface Link {
  readonly epoch: number
  /** The last mark stated on this link: the same mark again means the daemon saw a gap. */
  lastMark: number
}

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
  private sweepTimer: ReturnType<typeof setInterval> | undefined
  private sweeping: Promise<void> | undefined
  private closed = false

  constructor(private readonly deps: MachineCommandServiceDeps) {
    this.kinds = deps.kinds ?? machineCommandKinds
    this.now = deps.now ?? Date.now
  }

  private get store(): SessionStore {
    return this.deps.store
  }

  /** Listen for nudges, and sweep once now and then on the effect sweep's cadence. */
  start(): void {
    this.unsubscribe = this.deps.nudges.on(MACHINE_COMMANDS_NUDGE, (machineId) => {
      if (this.links.has(machineId)) {
        void this.serial(machineId, () => this.handOver(machineId, 'new', true))
      }
    })
    const sweepMs = this.deps.sweepMs ?? EFFECT_SWEEP_INTERVAL_MS
    if (sweepMs > 0) {
      this.sweepTimer = setInterval(() => void this.sweep(), sweepMs)
      this.sweepTimer.unref?.()
    }
    void this.sweep()
  }

  async close(): Promise<void> {
    this.closed = true
    this.unsubscribe?.()
    if (this.sweepTimer !== undefined) clearInterval(this.sweepTimer)
    await this.settled()
  }

  /** Resolves once every frame, hand-over and sweep started so far has settled. For tests. */
  async settled(): Promise<void> {
    while (this.chains.size > 0 || this.sweeping !== undefined) {
      await Promise.allSettled([...this.chains.values(), ...(this.sweeping ? [this.sweeping] : [])])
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

  onCommandStarted(machineId: MachineId, message: MachineCommandStartedMessage): Promise<void> {
    return this.serial(machineId, async () => {
      const heads = await this.store.machineCommands.heads(machineId, this.now())
      if (message.epoch === heads.epoch) {
        await this.store.transact(async () => {
          await this.store.machineCommands.startReported(message.id, machineId, this.now())
        })
      } else {
        log.warn('refused a machine command start report of another epoch', {
          machineId,
          id: message.id,
          reportEpoch: message.epoch,
          epoch: heads.epoch,
        })
      }
      this.confirm(machineId, message.deliveryId, message.type)
    })
  }

  onCommandResult(machineId: MachineId, message: MachineCommandResultMessage): Promise<void> {
    return this.serial(machineId, async () => {
      const now = this.now()
      const heads = await this.store.machineCommands.heads(machineId, now)
      if (message.epoch === heads.epoch) {
        const tooLarge = jsonByteLength(message.result) > MACHINE_COMMAND_JSON_MAX_BYTES
        await this.store.transact(async () => {
          const ended = await this.store.machineCommands.endReported(message.id, machineId, {
            state: tooLarge ? 'failed' : message.state,
            reason: tooLarge ? 'result-too-large' : (message.reason ?? null),
            resultJson:
              tooLarge || message.result === undefined ? null : JSON.stringify(message.result),
            now,
          })
          if (ended) await announceEnded(this.store, [ended], this.kinds)
        })
      } else {
        log.warn('refused a machine command result report of another epoch', {
          machineId,
          id: message.id,
          reportEpoch: message.epoch,
          epoch: heads.epoch,
        })
      }
      this.confirm(machineId, message.deliveryId, message.type)
    })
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
    const now = this.now()
    const unsent = await this.store.machineCommands.endUnsentOfMachine(
      machineId,
      'failed',
      'machine-deleted',
      now,
    )
    const sent = await this.store.machineCommands.endSentOfMachine(
      machineId,
      'machine-deleted',
      now,
    )
    await announceEnded(this.store, [...unsent, ...sent], this.kinds)
    afterCommit(() => {
      this.links.delete(machineId)
    }, 'machine-commands.forget-link')
  }

  // ---- the mark and the epochs -----------------------------------------------------------------

  private async applyMark(machineId: MachineId, message: MachineCommandsReceivedMessage) {
    if (!this.deps.linkSupports(machineId)) return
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
      await announceEnded(this.store, ended, this.kinds)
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
      this.links.set(machineId, { epoch: decision.epoch, lastMark: message.mark })
      await this.handOver(machineId, 'resend', true)
      return
    }
    link.lastMark = message.mark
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
  ): Promise<void> {
    const link = this.links.get(machineId)
    if (!link || this.closed || !this.deps.linkSupports(machineId)) return
    const now = this.now()
    const plan = await this.store.transact(async () => {
      const heads = await this.store.machineCommands.heads(machineId, now)
      if (heads.epoch !== link.epoch) return undefined
      const expired = await this.store.machineCommands.expireDueOfMachine(machineId, now)
      await announceEnded(this.store, expired, this.kinds)
      const rows = await this.store.machineCommands.waitingAbove(
        machineId,
        heads.received,
        MACHINE_COMMAND_SEND_WINDOW,
      )
      const out: MachineCommandRow[] = []
      const access = new Map<UserId, boolean>()
      let offered = heads.offered
      for (const row of rows) {
        if (row.afterSeq !== null) {
          if (mode === 'resend') out.push(row)
          continue
        }
        const sent = await this.handOverOne(row, heads, offered, access, now)
        if (sent === 'stop') break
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
  }

  /**
   * Hand one command over for the first time, or end it here. `undefined`: it ended (access,
   * prepare); `stop`: this process cannot hand it over, so nothing after it goes either.
   */
  private async handOverOne(
    row: MachineCommandRow,
    heads: MachineCommandHeads,
    offered: number,
    access: Map<UserId, boolean>,
    now: number,
  ): Promise<MachineCommandRow | 'stop' | undefined> {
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
      if (ended) await announceEnded(this.store, [ended], this.kinds)
      return undefined
    }
    if (kind.recheck && row.onBehalfOf !== null) {
      let allowed = access.get(row.onBehalfOf)
      if (allowed === undefined) {
        allowed = await this.deps.mayUseMachine(row.onBehalfOf, row.machineId)
        access.set(row.onBehalfOf, allowed)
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

  private confirm(machineId: MachineId, deliveryId: string, reportType: string): void {
    this.deps.send(machineId, { type: 'daemonReportConfirmed', deliveryId, reportType })
  }

  // ---- the sweep -------------------------------------------------------------------------------

  /** Expire waiting commands past `start_by`, and remove ended ones past the retention time. */
  sweep(): Promise<void> {
    if (this.sweeping) return this.sweeping
    const run = this.sweepOnce()
      .catch((error: unknown) => {
        log.warn('machine command sweep failed', { err: describeError(error) })
      })
      .finally(() => {
        this.sweeping = undefined
      })
    this.sweeping = run
    return run
  }

  private async sweepOnce(): Promise<void> {
    const now = this.now()
    await this.store.transact(async () => {
      const expired = await this.store.machineCommands.expireDue(now, MACHINE_COMMAND_SWEEP_BATCH)
      await announceEnded(this.store, expired, this.kinds)
    })
    const cutoff = now - MACHINE_COMMAND_RETENTION_MS
    for (let round = 0; round < MACHINE_COMMAND_PURGE_ROUNDS; round++) {
      const removed = await this.store.transact(
        async () =>
          await this.store.machineCommands.purgeEnded(cutoff, MACHINE_COMMAND_SWEEP_BATCH),
      )
      if (removed < MACHINE_COMMAND_SWEEP_BATCH) break
    }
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
