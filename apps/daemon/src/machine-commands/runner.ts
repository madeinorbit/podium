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
 * - FINISHING: the end state and the result report are one transaction (the store's). The
 *   reports are machine reports (POD-7725): they wait in the daemon's database and the one
 *   machine report sender sends them; the command's row goes once the server saved its result.
 * - CANCEL: before the start the command ends `cancelled`; while it runs, its signal is raised
 *   and whatever `run` returns is reported.
 * - STEPS (POD-8017): `context.progress(stage)` sets the command's `machineCommandProgress`
 *   value. It never throws and never waits; an unchanged step stores nothing, a step after the
 *   end is dropped, and the sender sends at most one per command per 2 seconds, the newest.
 * - DAEMON START: every `received` command continues; a `running` one is handled by its kind's
 *   `onRestart`. Nothing is retried silently.
 *
 * Nothing about a command lives only in memory here: what is held in memory (the runs going on
 * now) is rebuilt from the database after a restart.
 */

import { open } from 'node:fs/promises'
import { createLogger } from '@podium/logger'
import {
  CAP_MACHINE_COMMANDS_V1,
  type DaemonMessage,
  jsonByteLength,
  MACHINE_COMMAND_JSON_MAX_BYTES,
  MACHINE_COMMAND_STAGE_MAX_CHARS,
  MACHINE_COMMAND_UNKNOWN_KIND,
  type MachineCommandCancelMessage,
  type MachineCommandFileDataMessage,
  type MachineCommandFileWrittenMessage,
  type MachineCommandMessage,
  type MachineCommandsResumeMessage,
} from '@podium/protocol/daemon'
import type { HeldMachineCommand, MachineCommandEnd, MachineCommandStore } from '../db'
import type { CommandFileWriter } from './command-file-writes'
import type { CommandFileClient } from './command-files'
import {
  type CommandKindDefinition,
  type CommandKinds,
  type CommandRunContext,
  NO_COMMAND_LINK,
} from './kinds'

const log = createLogger('daemon:machine-commands')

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
  /** Reads a running command's files from the server (POD-8060). */
  readonly files?: CommandFileClient
  readonly fileWriter?: CommandFileWriter
}

interface ActiveRun {
  readonly id: string
  readonly epoch: number
  readonly abort: AbortController
  /** The step last stored for it (POD-8017). */
  stage: string | undefined
  percent?: number
  /** A step may be stored for it: one was reported, or the run is one found after a restart. */
  progressed: boolean
  /** Its end is stored, or a new epoch dropped it: a step now is dropped. */
  ended: boolean
}

export class MachineCommandRunner {
  private readonly active = new Map<string, ActiveRun>()
  private readonly work = new Set<Promise<void>>()
  // The idle clock must also see a command that began and ended between samples.
  private activity = 0

  get activityRevision(): number {
    return this.activity
  }

  hasWork(): boolean {
    return this.deps.store.open().some((command) => command.kind !== 'cloud.prepareSleep')
  }

  private markQueued = false
  private pumpQueued = false
  private closed = false

  constructor(private readonly deps: MachineCommandRunnerDeps) {}

  /** Daemon start: continue what the database holds. */
  start(): void {
    this.pump()
  }

  /** The link is up: state the mark, and ask again for the file chunks the link lost. */
  linkUp(): void {
    if (this.closed || !this.deps.linked()) return
    this.sendMark()
    this.deps.files?.linkUp()
    this.deps.fileWriter?.linkUp()
  }

  /** A chunk of a running command's file, or the server's refusal (POD-8060). */
  onFileData(message: MachineCommandFileDataMessage): void {
    this.deps.files?.answer(message)
  }
  onFileWritten(message: MachineCommandFileWrittenMessage): void {
    this.deps.fileWriter?.answer(message)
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
    if (outcome === 'stored') {
      if (message.kind !== 'cloud.prepareSleep') this.activity++
      this.queuePump()
    }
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
    for (const id of dropped) {
      const run = this.active.get(id)
      if (!run) continue
      run.ended = true
      run.abort.abort()
    }
    if (dropped.length > 0) {
      log.warn('dropped machine commands of an older epoch', {
        epoch: message.epoch,
        dropped: dropped.length,
      })
    }
    this.queueMark()
  }

  /** Stop taking work. Runs going on are left to end; a `running` row is recovered at the next start. */
  close(): void {
    this.closed = true
  }

  /** Whether a command of `kind` in `partition` has not ended here: received, or running. */
  hasOpen(kind: string, partition: string): boolean {
    return this.deps.store
      .open()
      .some((command) => command.kind === kind && command.partition === partition)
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
    const recovered = command.state === 'running'
    // A run found after a restart may have stored a step before it.
    const run: ActiveRun = {
      id: command.id,
      epoch: command.epoch,
      abort,
      stage: undefined,
      progressed: recovered,
      ended: false,
    }
    this.active.set(command.id, run)
    try {
      await this.carryOut(command, run)
      const held = this.deps.store.get(command.id)
      const kind = this.deps.kinds.get(command.kind)
      // Cleanup cannot precede the durable result. A cleanup error cannot change that result.
      if (held?.endedAt !== undefined && kind?.resultSaved) {
        const parsed = kind.schema.safeParse(command.body)
        if (parsed.success) {
          try {
            await kind.resultSaved(parsed.data, {
              commandId: command.id,
              partition: command.partition,
              signal: abort.signal,
              repeated: recovered,
              ...this.fileReads(command.id, abort.signal),
              progress: (stage, percent) => this.progress(run, stage, percent),
            })
          } catch (error) {
            log.warn('machine command cleanup failed', { id: command.id, err: error })
          }
        }
      }
    } catch (error) {
      log.error('a machine command failed outside its kind', { id: command.id, err: error })
      this.finish(command.id, { state: 'failed', reason: describe(error) })
    } finally {
      if (command.kind !== 'cloud.prepareSleep') this.activity++
      this.active.delete(command.id)
      this.queuePump()
    }
  }

  private async carryOut(command: HeldMachineCommand, run: ActiveRun): Promise<void> {
    const signal = run.abort.signal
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
      repeated: command.state === 'running',
      ...this.fileReads(command.id, signal),
      progress: (stage, percent) => this.progress(run, stage, percent),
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
    await this.run(command.id, kind, body, context)
  }

  /**
   * A step of a running command (POD-8017): never throws, never waits. An unchanged step, a
   * step after the end and a step that is not a name of 1 to 64 characters store nothing.
   */
  private progress(run: ActiveRun, stage: string, percent?: number): void {
    if (run.ended || (stage === run.stage && percent === run.percent)) return
    if (
      typeof stage !== 'string' ||
      stage.length === 0 ||
      stage.length > MACHINE_COMMAND_STAGE_MAX_CHARS
    ) {
      log.warn('dropped a machine command step that is not a step name', {
        id: run.id,
        length: typeof stage === 'string' ? stage.length : undefined,
      })
      return
    }
    try {
      this.deps.store.progress(run, stage, percent)
      run.stage = stage
      run.percent = percent
      run.progressed = true
    } catch (error) {
      log.warn('could not store a machine command step', { id: run.id, err: error })
    }
  }

  /** A command's file reads, through the daemon's one file client. */
  private fileReads(
    commandId: string,
    signal: AbortSignal,
  ): Pick<CommandRunContext, 'readFile' | 'readFileTo' | 'writeFile' | 'writtenFile'> {
    const files = this.deps.files
    const either = (other: AbortSignal | undefined): AbortSignal =>
      other === undefined ? signal : AbortSignal.any([signal, other])
    return {
      ...NO_COMMAND_LINK,
      writeFile: async (name, source, opts) => {
        if (this.deps.fileWriter === undefined)
          return await NO_COMMAND_LINK.writeFile(name, source, opts)
        return await this.deps.fileWriter.write(commandId, name, source, either(opts?.signal))
      },
      writtenFile: async (name) => await this.deps.fileWriter?.writtenFile(commandId, name),
      readFile: async (name, opts) => {
        if (files === undefined) return await NO_COMMAND_LINK.readFile(name, opts)
        return await files.read(commandId, name, either(opts?.signal))
      },
      readFileTo: async (name, path, opts) => {
        if (files === undefined) return await NO_COMMAND_LINK.readFileTo(name, path, opts)
        const handle = await open(path, 'w')
        try {
          return await files.readTo(commandId, name, handle, either(opts?.signal))
        } finally {
          await handle.close()
        }
      },
    }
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
    const run = this.active.get(id)
    this.deps.store.finish(id, bounded, { progressed: run?.progressed === true })
    if (run) run.ended = true
  }
}

function describe(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 2000 ? `${text.slice(0, 1997)}...` : text
}
