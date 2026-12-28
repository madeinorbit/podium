/**
 * THE MACHINE COMMANDS THIS DAEMON HOLDS, AND ITS MARK (POD-7688; ADR 15 D5).
 *
 * Every write that belongs together is one transaction:
 *
 * - RECEIVING stores the command and raises the mark. A command at or below the mark is a
 *   repeat; one whose `after` is not the mark is a gap. Neither changes anything.
 * - STARTING sets `running` and queues the `machineCommandStarted` report.
 * - A STEP of a running command sets its `machineCommandProgress` value (POD-8017).
 * - FINISHING stores the end state and queues the `machineCommandResult` report. A command that
 *   reported a step has it forgotten there, with a report of it that still waits: a step goes
 *   before its command's result or not at all. A new epoch's drop does the same.
 * - The server SAVING a result report removes the command's row (`report-kinds.ts`).
 *
 * The reports are machine reports (POD-7725): event kinds whose `report` joins the transaction
 * opened here.
 */
import { createLogger } from '@podium/logger'
import type { MachineReportBody } from '@podium/protocol/daemon'
import type { SqlStatement } from '@podium/runtime/sqlite'
import { connectionOf, type DaemonDatabase } from './connection'
import { reportValueKey } from './machine-reports'
import { machineReportsOf } from './report-kinds'
import type { ReportStore } from './reports'

const log = createLogger('daemon:machine-commands')

/** The `type` of the two reports a command sends, as the report store keys them. */
export const MACHINE_COMMAND_STARTED = 'machineCommandStarted'
export const MACHINE_COMMAND_RESULT = 'machineCommandResult'

export type HeldCommandState =
  | 'received'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'skipped'
  | 'cancelled'
  | 'unknown'

/** One command as this daemon holds it. */
export interface HeldMachineCommand {
  readonly seq: number
  readonly id: string
  readonly epoch: number
  readonly kind: string
  readonly partition: string
  readonly body: unknown
  /** `undefined` when the command has no condition. */
  readonly runIf: unknown
  readonly state: HeldCommandState
  readonly reason: string | undefined
  readonly result: unknown
  readonly cancelRequested: boolean
  readonly receivedAt: number
  readonly startedAt: number | undefined
  readonly endedAt: number | undefined
}

/** How a command ended. */
export interface MachineCommandEnd {
  readonly state: 'succeeded' | 'failed' | 'skipped' | 'cancelled' | 'unknown'
  readonly reason?: string
  readonly result?: unknown
}

/** A command as it arrives. */
export interface IncomingMachineCommand {
  readonly seq: number
  readonly after: number
  readonly id: string
  readonly kind: string
  readonly partition: string
  readonly body: unknown
  readonly runIf?: unknown
}

export interface MachineCommandPosition {
  readonly epoch: number
  readonly mark: number
}

export interface MachineCommandStore {
  /** The epoch and the mark; a fresh database reads as `{ epoch: 0, mark: 0 }`. */
  position(): MachineCommandPosition
  /** Store a command and raise the mark, in one transaction. */
  receive(command: IncomingMachineCommand): 'stored' | 'repeat' | 'gap'
  /**
   * The server started a new epoch: take it, continue after `after`, and drop every command
   * that has not ended (the server has ended them as `unknown`). Returns the dropped ids.
   */
  resume(epoch: number, after: number): string[]
  /** The commands that have not ended, in number order. */
  open(): HeldMachineCommand[]
  get(id: string): HeldMachineCommand | undefined
  /** `received` → `running` with its started report. False when the command is not `received`. */
  start(id: string, nowMs?: number): boolean
  /**
   * Store the end state with its result report. False when the command has already ended.
   * `progressed`: the command may have reported a step, which is forgotten in the same
   * transaction; a command that never did costs no statement for it.
   */
  finish(
    id: string,
    end: MachineCommandEnd,
    opts?: { readonly nowMs?: number; readonly progressed?: boolean },
  ): boolean
  /** The step a running command is at (POD-8017): its progress value, for the server. */
  progress(command: Pick<HeldMachineCommand, 'id' | 'epoch'>, stage: string, percent?: number): void
  /** Note that the server asked to stop the command. The command as it is now, or `undefined`. */
  requestCancel(id: string): HeldMachineCommand | undefined
}

interface CommandRow {
  seq: number
  id: string
  epoch: number
  kind: string
  partition_key: string
  body: string
  run_if: string | null
  state: string
  reason: string | null
  result: string | null
  cancel_requested: number
  received_at: number
  started_at: number | null
  ended_at: number | null
}

const COLUMNS =
  'seq, id, epoch, kind, partition_key, body, run_if, state, reason, result, cancel_requested, ' +
  'received_at, started_at, ended_at'

const parse = (text: string | null): unknown => {
  if (text === null) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

const toCommand = (row: CommandRow): HeldMachineCommand => ({
  seq: row.seq,
  id: row.id,
  epoch: row.epoch,
  kind: row.kind,
  partition: row.partition_key,
  body: parse(row.body),
  runIf: parse(row.run_if),
  state: row.state as HeldCommandState,
  reason: row.reason ?? undefined,
  result: parse(row.result),
  cancelRequested: row.cancel_requested !== 0,
  receivedAt: row.received_at,
  startedAt: row.started_at ?? undefined,
  endedAt: row.ended_at ?? undefined,
})

/** The store on an open database, writing its reports through `reports`. */
export function openMachineCommandStore(
  db: DaemonDatabase,
  reports: ReportStore,
  opts: { readonly now?: () => number } = {},
): MachineCommandStore {
  const declared = machineReportsOf(reports).kinds
  const kinds = {
    started: declared.machineCommandStarted,
    progress: declared.machineCommandProgress,
    result: declared.machineCommandResult,
  }
  const { sql } = connectionOf(db)
  const now = opts.now ?? Date.now
  const statement = (text: string): SqlStatement => sql.prepare(text)
  const selectMark = statement('SELECT epoch, mark FROM machine_command_marks WHERE id = 1')
  const upsertMark = statement(
    'INSERT INTO machine_command_marks (id, epoch, mark, updated_at) VALUES (1, ?, ?, ?) ' +
      'ON CONFLICT (id) DO UPDATE SET epoch = excluded.epoch, mark = excluded.mark, ' +
      'updated_at = excluded.updated_at',
  )
  const insertCommand = statement(
    'INSERT INTO machine_commands (seq, id, epoch, kind, partition_key, body, run_if, state, ' +
      "received_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'received', ?) ON CONFLICT DO NOTHING",
  )
  const selectById = statement(`SELECT ${COLUMNS} FROM machine_commands WHERE id = ?`)
  const selectOpen = statement(
    `SELECT ${COLUMNS} FROM machine_commands WHERE state IN ('received', 'running') ORDER BY seq`,
  )
  const deleteOpen = statement(
    "DELETE FROM machine_commands WHERE state IN ('received', 'running') RETURNING id",
  )
  const setRunning = statement(
    "UPDATE machine_commands SET state = 'running', started_at = ? " +
      "WHERE id = ? AND state = 'received'",
  )
  const setEnded = statement(
    'UPDATE machine_commands SET state = ?, reason = ?, result = ?, ended_at = ? ' +
      "WHERE id = ? AND state IN ('received', 'running')",
  )
  const setCancel = statement(
    'UPDATE machine_commands SET cancel_requested = 1 ' +
      "WHERE id = ? AND state IN ('received', 'running')",
  )

  const position = (): MachineCommandPosition => {
    const row = selectMark.get() as { epoch: number; mark: number } | undefined
    return row ? { epoch: row.epoch, mark: row.mark } : { epoch: 0, mark: 0 }
  }
  /** A command's step goes: its value, and a report of it that still waits. */
  const forgetProgress = (id: string): void => {
    kinds.progress.remove(id)
    reports.removeWaitingUnder(reportValueKey(kinds.progress.kind, id))
  }
  const get = (id: string): HeldMachineCommand | undefined => {
    const row = selectById.get(id) as CommandRow | undefined
    return row ? toCommand(row) : undefined
  }

  return {
    position,
    receive(command) {
      return reports.transaction(() => {
        const { epoch, mark } = position()
        if (command.seq <= mark) return 'repeat'
        if (command.after !== mark) return 'gap'
        const stored = insertCommand.run(
          command.seq,
          command.id,
          epoch,
          command.kind,
          command.partition,
          JSON.stringify(command.body ?? null),
          command.runIf === undefined ? null : JSON.stringify(command.runIf),
          now(),
        )
        if (stored.changes === 0) {
          // The same id under another number: the server's bug, not a reason to stop the mark.
          log.warn('a machine command id arrived again under a new number; kept the first', {
            id: command.id,
            seq: command.seq,
          })
        }
        upsertMark.run(epoch, command.seq, now())
        return 'stored'
      })
    },
    resume(epoch, after) {
      return reports.transaction(() => {
        const dropped = (deleteOpen.all() as { id: string }[]).map((row) => row.id)
        for (const id of dropped) forgetProgress(id)
        upsertMark.run(epoch, after, now())
        return dropped
      })
    },
    open() {
      return (selectOpen.all() as CommandRow[]).map(toCommand)
    },
    get,
    start(id, nowMs = now()) {
      return reports.transaction(() => {
        const command = get(id)
        if (!command || setRunning.run(nowMs, id).changes === 0) return false
        kinds.started.report({ epoch: command.epoch, id })
        return true
      })
    },
    finish(id, end, opts = {}) {
      return reports.transaction(() => {
        const command = get(id)
        if (!command) return false
        const moved = setEnded.run(
          end.state,
          end.reason ?? null,
          end.result === undefined ? null : JSON.stringify(end.result),
          opts.nowMs ?? now(),
          id,
        )
        if (moved.changes === 0) return false
        if (opts.progressed === true) forgetProgress(id)
        kinds.result.report({
          epoch: command.epoch,
          id,
          state: end.state,
          ...(end.reason !== undefined ? { reason: end.reason } : {}),
          ...(end.result !== undefined ? { result: end.result } : {}),
        } as MachineReportBody<'machineCommandResult'>)
        return true
      })
    },
    progress(command, stage, percent) {
      kinds.progress.set({
        epoch: command.epoch,
        id: command.id,
        stage,
        ...(percent === undefined ? {} : { percent }),
      })
    },
    requestCancel(id) {
      return reports.transaction(() => {
        setCancel.run(id)
        return get(id)
      })
    },
  }
}
