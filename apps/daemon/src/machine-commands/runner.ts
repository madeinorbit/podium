/**
 * THE MACHINE COMMAND RUNNER (POD-7688; ADR 15 D4, D5).
 *
 * It takes commands from the server, stores them, runs them and reports one result each, with
 * the link up or down:
 *
 * - RECEIVING: store the command and raise the mark in one transaction, then tell the server the
 *   new mark. A repeat changes nothing; a gap is not stored, and the mark is stated again so the
 *   server sends from there.
 * - RUNNING: per partition, in number order, one at a time; other partitions do not wait. Just
 *   before the start, a cancel request ends the command `cancelled`, an unknown kind `failed`
 *   with `unknown-kind`, and a `run_if` the kind finds false `skipped`.
 * - FINISHING: the end state and the result report are one transaction (the store's). Reports
 *   wait in the daemon's database until the server confirms them; the command's row goes with
 *   its confirmed result.
 * - CANCEL: before the start the command ends `cancelled`; while it runs, its signal is raised
 *   and whatever `run` returns is reported.
 * - DAEMON START: every `received` command continues; a `running` one is handled by its kind's
 *   `onRestart`. Nothing is retried silently.
 *
 * Nothing about a command lives only in memory here: what is held in memory (the runs going on
 * now, which reports went out on this link) is rebuilt from the database after a restart.
 */
import { createLogger } from '@podium/logger'
import {
  CAP_MACHINE_COMMANDS_V1,
  type DaemonMessage,
  type DaemonReportConfirmedMessage,
  jsonByteLength,
  MACHINE_COMMAND_JSON_MAX_BYTES,
  MACHINE_COMMAND_UNKNOWN_KIND,
  type MachineCommandCancelMessage,
  type MachineCommandMessage,
  type MachineCommandsResumeMessage,
} from '@podium/protocol/daemon'
import type { HeldMachineCommand, MachineCommandEnd, MachineCommandStore } from '../db'
import type { CommandKindDefinition, CommandKinds, CommandRunContext } from './kinds'

const log = createLogger('daemon:machine-commands')

/** How often reports the server has not confirmed are sent again while the link is up. */
export const MACHINE_COMMAND_REPORT_RETRY_MS = 30_000

export { CAP_MACHINE_COMMANDS_V1 }

export interface MachineCommandRunnerDeps {
  readonly store: MachineCommandStore
  readonly kinds: CommandKinds
  /** `database_id` of the daemon's database. */
  readonly databaseId: string
  /** Send a frame to the server; dropped when the link is down. */
  readonly send: (message: DaemonMessage) => void
  /** The link is up and the server accepted {@link CAP_MACHINE_COMMANDS_V1}. */
  readonly linked: () => boolean
  readonly retryMs?: number
}

interface ActiveRun {
  readonly id: string
  readonly abort: AbortController
}

export class MachineCommandRunner {
  private readonly active = new Map<string, ActiveRun>()
  private readonly work = new Set<Promise<void>>()
  /** Report delivery ids sent on the current link. */
  private readonly sentOnLink = new Set<string>()
  private retryTimer: ReturnType<typeof setInterval> | undefined
  private markQueued = false
  private pumpQueued = false
  private closed = false

  constructor(private readonly deps: MachineCommandRunnerDeps) {}

  /** Daemon start: continue what the database holds. */
  start(): void {
    this.pump()
  }

  /** The link is up: state the mark, then send every waiting report. */
  linkUp(): void {
    if (this.closed || !this.deps.linked()) return
    this.sentOnLink.clear()
    this.sendMark()
    this.flushReports()
    if (this.retryTimer === undefined) {
      this.retryTimer = setInterval(() => {
        this.sentOnLink.clear()
        this.flushReports()
      }, this.deps.retryMs ?? MACHINE_COMMAND_REPORT_RETRY_MS)
      this.retryTimer.unref?.()
    }
  }

  linkDown(): void {
    this.sentOnLink.clear()
    if (this.retryTimer !== undefined) clearInterval(this.retryTimer)
    this.retryTimer = undefined
  }

  onCommand(message: MachineCommandMessage): void {
    if (this.closed) return
    if (message.epoch !== this.deps.store.position().epoch) {
      // A command of another epoch: the server has not seen this history yet.
      this.queueMark()
      return
    }
    const outcome = this.deps.store.receive({
      seq: message.seq,
      after: message.after,
      id: message.id,
      kind: message.kind,
      partition: message.partition,
      body: message.body,
      ...(message.runIf !== undefined ? { runIf: message.runIf } : {}),
    })
    if (outcome === 'repeat') return
    this.queueMark()
    if (outcome === 'stored') this.queuePump()
  }

  onCancel(message: MachineCommandCancelMessage): void {
    const command = this.deps.store.requestCancel(message.id)
    if (!command) return
    const run = this.active.get(message.id)
    if (run) run.abort.abort()
    else if (command.state === 'received') this.queuePump()
  }

  onResume(message: MachineCommandsResumeMessage): void {
    const dropped = this.deps.store.resume(message.epoch, message.after)
    for (const id of dropped) this.active.get(id)?.abort.abort()
    if (dropped.length > 0) {
      log.warn('dropped machine commands of an older epoch', {
        epoch: message.epoch,
        dropped: dropped.length,
      })
    }
    this.queueMark()
  }

  onReportConfirmed(message: DaemonReportConfirmedMessage): void {
    this.deps.store.confirm(message.deliveryId, message.reportType)
    this.sentOnLink.delete(message.deliveryId)
  }

  /** Stop taking work. Runs going on are left to end; a `running` row is recovered at the next start. */
  close(): void {
    this.closed = true
    this.linkDown()
  }

  /** Resolves once nothing runs and nothing is queued. For tests. */
  async idle(): Promise<void> {
    while (this.work.size > 0 || this.pumpQueued) {
      if (this.work.size > 0) await Promise.allSettled([...this.work])
      else await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }

  private queueMark(): void {
    if (this.markQueued) return
    this.markQueued = true
    queueMicrotask(() => {
      this.markQueued = false
      this.sendMark()
    })
  }

  private sendMark(): void {
    if (!this.deps.linked()) return
    const { epoch, mark } = this.deps.store.position()
    this.deps.send({
      type: 'machineCommandsReceived',
      databaseId: this.deps.databaseId,
      epoch,
      mark,
    })
  }

  private flushReports(): void {
    if (!this.deps.linked()) return
    for (const report of this.deps.store.pendingReports()) {
      if (this.sentOnLink.has(report.deliveryId)) continue
      this.sentOnLink.add(report.deliveryId)
      this.deps.send(JSON.parse(report.body) as DaemonMessage)
    }
  }

  private queuePump(): void {
    if (this.pumpQueued) return
    this.pumpQueued = true
    queueMicrotask(() => {
      this.pumpQueued = false
      this.pump()
    })
  }

  /** Start the first open command of every partition that has nothing going. */
  private pump(): void {
    if (this.closed) return
    const busy = new Set<string>()
    for (const run of this.active.values()) {
      const held = this.deps.store.get(run.id)
      if (held) busy.add(held.partition)
    }
    for (const command of this.deps.store.open()) {
      if (busy.has(command.partition)) continue
      busy.add(command.partition)
      this.track(this.begin(command))
    }
  }

  private track(work: Promise<void>): void {
    this.work.add(work)
    void work.finally(() => {
      this.work.delete(work)
    })
  }

  private async begin(command: HeldMachineCommand): Promise<void> {
    const abort = new AbortController()
    this.active.set(command.id, { id: command.id, abort })
    try {
      await this.carryOut(command, abort.signal)
    } catch (error) {
      log.error('a machine command failed outside its kind', { id: command.id, err: error })
      this.finish(command.id, { state: 'failed', reason: describe(error) })
    } finally {
      this.active.delete(command.id)
      this.queuePump()
    }
  }

  private async carryOut(command: HeldMachineCommand, signal: AbortSignal): Promise<void> {
    const kind = this.deps.kinds.get(command.kind)
    if (!kind) {
      this.finish(command.id, { state: 'failed', reason: MACHINE_COMMAND_UNKNOWN_KIND })
      return
    }
    const parsed = kind.schema.safeParse(command.body)
    if (!parsed.success) {
      this.finish(command.id, { state: 'failed', reason: 'invalid-body' })
      return
    }
    const body = parsed.data
    const context: CommandRunContext = {
      commandId: command.id,
      partition: command.partition,
      signal,
    }
    if (command.state === 'running') {
      await this.recover(command, kind, body, context)
      return
    }
    if (command.cancelRequested) {
      this.finish(command.id, { state: 'cancelled' })
      return
    }
    if (command.runIf !== undefined) {
      if (!kind.runIf) {
        this.finish(command.id, { state: 'failed', reason: 'run-if-unsupported' })
        return
      }
      if (!(await kind.runIf(command.runIf, body))) {
        this.finish(command.id, { state: 'skipped', reason: 'run-if-false' })
        return
      }
      // A cancel that arrived while the condition was evaluated still wins.
      if (this.deps.store.get(command.id)?.cancelRequested || signal.aborted) {
        this.finish(command.id, { state: 'cancelled' })
        return
      }
    }
    if (!this.deps.store.start(command.id)) return
    this.flushReports()
    await this.run(command.id, kind, body, context)
  }

  /** A command found `running` at the start: what its kind says to do. */
  private async recover(
    command: HeldMachineCommand,
    kind: CommandKindDefinition,
    body: unknown,
    context: CommandRunContext,
  ): Promise<void> {
    const rule = kind.onRestart
    if (rule === 'repeat' && command.cancelRequested) {
      this.finish(command.id, { state: 'cancelled', reason: 'interrupted-by-restart' })
      return
    }
    if (rule === 'repeat') {
      log.info('running a machine command again after a restart', { id: command.id })
      await this.run(command.id, kind, body, context)
      return
    }
    if (rule === 'unknown') {
      this.finish(command.id, { state: 'unknown', reason: 'interrupted-by-restart' })
      return
    }
    let found: MachineCommandEnd
    try {
      const outcome = await rule.check(body, context)
      found = outcome
    } catch (error) {
      found = { state: 'unknown', reason: `check failed: ${describe(error)}` }
    }
    this.finish(command.id, found)
  }

  private async run(
    id: string,
    kind: CommandKindDefinition,
    body: unknown,
    context: CommandRunContext,
  ): Promise<void> {
    let end: MachineCommandEnd
    try {
      end = await kind.run(body, context)
    } catch (error) {
      end = { state: 'failed', reason: describe(error) }
    }
    this.finish(id, end)
  }

  private finish(id: string, end: MachineCommandEnd): void {
    const bounded =
      jsonByteLength(end.result) > MACHINE_COMMAND_JSON_MAX_BYTES
        ? { state: 'failed' as const, reason: 'result-too-large' }
        : end
    if (this.deps.store.finish(id, bounded)) this.flushReports()
  }
}

function describe(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 2000 ? `${text.slice(0, 1997)}...` : text
}
