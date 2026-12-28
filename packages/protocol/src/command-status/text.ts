/**
 * WHAT A PERSON READS ABOUT A COMMAND-BACKED RECORD (POD-8015, design POD-8010 Q2, Q5, Q6).
 *
 * One pure function for the web app, the phone and the command line app: the record's state,
 * the machine's online value and the kind's declaration in, a title, one line and a tone out.
 * Waiting for an offline machine is derived here, never stored: a machine that connects and
 * disconnects ten times writes nothing.
 */

import type { AnyCommandStatus } from './define'
import { COMMAND_REASONS, isCommandReason, withMachine } from './reasons'

/** How the line is drawn: waiting, under way, done, failed (or not known), or neither. */
export type CommandStatusTone = 'waiting' | 'running' | 'success' | 'failure' | 'neutral'

export interface CommandStatusInput {
  /** The record's kind: the title when the reader knows no declaration for it. */
  readonly kind: string
  /** The effect status: `pending`, `running`, `succeeded`, `failed`, `cancelled`, `expired`, `unknown`. */
  readonly status: string
  readonly stage?: string | undefined
  readonly error?: { readonly code: string; readonly message: string } | undefined
  readonly result?: unknown
  readonly cancelRequested: boolean
  /** The latest start, an ISO time: a command not handed over by then never runs. */
  readonly deadline?: string | undefined
  /** Whether the machine is online now; `undefined` while not known. */
  readonly machineOnline?: boolean | undefined
  readonly machineName?: string | undefined
  /** How a time is written. Default: the reader's local hours and minutes. */
  readonly formatTime?: ((iso: string) => string) | undefined
}

export interface CommandStatusText {
  readonly title: string
  readonly line: string
  readonly tone: CommandStatusTone
  /** More lines to act on (the files with changes); absent when there are none. */
  readonly detail?: readonly string[]
}

const localTime = (iso: string): string => {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return iso
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}

/**
 * The text of a reason `code` ends a command of the kind with: the kind's own text, else the
 * text any command has for it, else `undefined` (a free-text reason).
 */
export function commandReasonText(
  view: AnyCommandStatus | undefined,
  code: string,
  machineName?: string,
): string | undefined {
  const own =
    view !== undefined && Object.hasOwn(view.reasons, code) ? view.reasons[code] : undefined
  const text = own ?? (isCommandReason(code) ? COMMAND_REASONS[code] : undefined)
  return text === undefined ? undefined : withMachine(text, machineName)
}

/** A declaration's function on a result from the wire, which may not have the kind's shape. */
function safely<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}

/**
 * The line of a running command (POD-8017): the text its kind declares for the step it is at;
 * a step this reader does not know, by its name after the running line; no step, the running
 * line.
 */
function runningLine(
  view: AnyCommandStatus | undefined,
  running: string,
  input: CommandStatusInput,
): string {
  const stage = input.stage
  if (!stage) return running
  const declared =
    view?.stages !== undefined && Object.hasOwn(view.stages, stage) ? view.stages[stage] : undefined
  if (declared === undefined) return `${running} (${stage})`
  const line = withMachine(declared, input.machineName)
  if (input.kind === 'repo.clone') {
    const percent = (input.result as { percent?: unknown } | undefined)?.percent
    if (
      typeof percent === 'number' &&
      Number.isInteger(percent) &&
      percent >= 0 &&
      percent <= 100
    ) {
      return `${line} ${percent}%`
    }
  }
  return line
}

export function commandStatusText(
  view: AnyCommandStatus | undefined,
  input: CommandStatusInput,
): CommandStatusText {
  const title = view?.title ?? input.kind
  const machine = input.machineName?.trim() ? input.machineName.trim() : 'the machine'
  const time = input.formatTime ?? localTime
  const failureText = (): string => {
    const error = input.error
    if (error === undefined) return 'It failed; no reason was given.'
    return commandReasonText(view, error.code, input.machineName) ?? (error.message || error.code)
  }
  const detail = (): readonly string[] | undefined => {
    if (view?.detail === undefined || input.result === undefined) return undefined
    const lines = safely(() => view.detail?.(input.result))
    return lines !== undefined && lines.length > 0 ? lines : undefined
  }
  const withDetail = (text: CommandStatusText): CommandStatusText => {
    const lines = detail()
    return lines === undefined ? text : { ...text, detail: lines }
  }
  switch (input.status) {
    case 'pending': {
      if (input.cancelRequested) {
        return {
          title,
          line: input.machineOnline === false ? `Cancelling… ${machine} is offline` : 'Cancelling…',
          tone: 'waiting',
        }
      }
      const by =
        input.deadline === undefined ? '' : `; starts by ${time(input.deadline)}, or not at all`
      if (input.machineOnline === false) {
        return { title, line: `Waiting for ${machine} (offline)${by}`, tone: 'waiting' }
      }
      if (input.machineOnline === true) {
        return { title, line: `Queued on ${machine}${by}`, tone: 'waiting' }
      }
      return { title, line: `Waiting for ${machine}${by}`, tone: 'waiting' }
    }
    case 'running': {
      const offline = input.machineOnline === false ? `; ${machine} is offline` : ''
      if (input.cancelRequested) return { title, line: `Cancelling…${offline}`, tone: 'running' }
      // A running line may name the machine (`machine.uninstall`: "Sent to {machine}…").
      const running = withMachine(view?.running ?? 'Running', input.machineName)
      return { title, line: `${runningLine(view, running, input)}${offline}`, tone: 'running' }
    }
    case 'succeeded': {
      const done =
        view?.done !== undefined && input.result !== undefined
          ? safely(() => view.done?.(input.result))
          : undefined
      return { title, line: done ?? 'Done', tone: 'success' }
    }
    case 'failed':
      // A kind's full end text is written with the machine's name by the ending transaction.
      if (view?.failed !== undefined && input.error !== undefined) {
        return withDetail({ title, line: input.error.message, tone: 'failure' })
      }
      return withDetail({ title, line: `Failed: ${failureText()}`, tone: 'failure' })
    case 'cancelled': {
      const skipped =
        input.error?.code === 'skipped'
          ? commandReasonText(view, 'skipped', input.machineName)
          : undefined
      return { title, line: skipped ? `Cancelled: ${skipped}` : 'Cancelled', tone: 'neutral' }
    }
    case 'expired': {
      const line =
        input.deadline === undefined
          ? (commandReasonText(view, 'start-by-passed', input.machineName) ?? 'Too late.')
          : `Too late: ${machine} did not connect before ${time(input.deadline)}. Nothing was done.`
      return { title, line, tone: 'failure' }
    }
    default:
      if (input.status === 'unknown' && view?.unknown !== undefined) {
        return withDetail({
          title,
          line: input.error?.message || withMachine(view.unknown, input.machineName),
          tone: 'failure',
        })
      }
      // `unknown`, and a status this reader does not know: it cannot tell, and says so.
      return withDetail({
        title,
        line:
          input.error === undefined
            ? 'Not known whether it happened.'
            : `Not known whether it happened: ${failureText()}`,
        tone: 'failure',
      })
  }
}
