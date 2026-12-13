/**
 * THE HARNESS ACTIONS AS MACHINE COMMANDS ON THE DAEMON (POD-8074; ADR 15 D4, D5).
 *
 * The server stores one `harness.<action>` command per ask and hands it over when the machine is
 * connected; the runner (`../machine-commands/runner.ts`) stores it here and runs it once, the
 * actions on one agent program one at a time (the partition `harness:<machine>:<harness>`).
 * Each kind calls one action of {@link HarnessInstalls} and reports its one outcome.
 *
 * TIME LIMITS, after the hand-over (the server keeps none): an install and a check end
 * themselves after 30 minutes, every other action after 120 s, `failed` `timed-out`. An install
 * that runs out is stopped as a cancel stops it.
 *
 * CANCEL: only a running install takes one (the person's cancel raises the command's signal; the
 * download or the set-up stops, the installed release was never touched, and the command ends
 * `cancelled`). The server refuses a cancel of any other kind once it has started.
 *
 * AFTER A DAEMON RESTART (`onRestart`), one rule per kind:
 * - `harness.install`, `harness.check`: `{ check }`. The body names no version, so the command's
 *   id is what the check compares: a published release whose receipt carries it succeeded; a
 *   staging folder whose marker carries it is removed and the command ends `interrupted`;
 *   neither, `interrupted`. A check that found nothing to install keeps a marker that says so,
 *   and answers `succeeded` with `installed: false`.
 * - `harness.back`: `unknown`; it can not tell whether it moved ("It may have run. Look at the
 *   installed version.").
 * - `harness.remove-home`: `{ check }`: the home is gone, `succeeded`; else `interrupted`.
 * - `harness.pause`, `harness.resume`, `harness.take-settings`, `harness.remove-changes`,
 *   `harness.remove`: `repeat`. Each leaves the same state when run twice: a ledger flag, a fill
 *   of the Podium home from the same folder, an undo that drops each record it restored (a
 *   second run finds it gone), a removal that the ledger already holds.
 */
import type { BuiltinHarnessKind } from '@podium/model'
import {
  HARNESS_COMMAND_KINDS,
  HarnessCommandBody,
  type HarnessInstallAction,
} from '@podium/protocol'
import type {
  CommandCheckOutcome,
  CommandKindDefinition,
  CommandKinds,
  CommandRestartRule,
  CommandRunContext,
  CommandRunOutcome,
} from '../machine-commands/kinds'
import type { HarnessInstalls } from './service'

/** An install's and a check's own limit after the hand-over. */
export const HARNESS_LONG_LIMIT_MS = 30 * 60_000
/** Every other action's limit. */
export const HARNESS_SHORT_LIMIT_MS = 120_000

export interface HarnessCommandDeps {
  /** The machine's harness actions; absent on a daemon with no harness runtime. */
  installs(): HarnessInstalls | undefined
  /** For tests: shorter limits. */
  limits?: { readonly long: number; readonly short: number }
}

type Body = HarnessCommandBody
type Run = (
  installs: HarnessInstalls,
  harness: BuiltinHarnessKind,
  body: Body,
  context: CommandRunContext,
  signal: AbortSignal,
) => Promise<CommandRunOutcome>

interface ActionDefinition {
  readonly long: boolean
  readonly run: Run
  readonly onRestart:
    | 'repeat'
    | 'unknown'
    | ((
        installs: HarnessInstalls,
        harness: BuiltinHarnessKind,
        commandId: string,
      ) => CommandCheckOutcome)
}

const ACTIONS: Readonly<Record<HarnessInstallAction, ActionDefinition>> = {
  install: {
    long: true,
    run: (installs, harness, _body, context, signal) =>
      installs.install(harness, { commandId: context.commandId, signal }),
    onRestart: (installs, harness, commandId) => installs.installAfterRestart(harness, commandId),
  },
  check: {
    long: true,
    run: (installs, harness, _body, context) =>
      installs.check(harness, { commandId: context.commandId }),
    onRestart: (installs, harness, commandId) => installs.checkAfterRestart(harness, commandId),
  },
  back: { long: false, run: (installs, harness) => installs.back(harness), onRestart: 'unknown' },
  pause: {
    long: false,
    run: (installs, harness) => installs.setPaused(harness, true),
    onRestart: 'repeat',
  },
  resume: {
    long: false,
    run: (installs, harness) => installs.setPaused(harness, false),
    onRestart: 'repeat',
  },
  'take-settings': {
    long: false,
    run: (installs, harness) => installs.takeSettings(harness),
    onRestart: 'repeat',
  },
  'remove-changes': {
    long: false,
    run: (installs, harness) => installs.removeChanges(harness),
    onRestart: 'repeat',
  },
  remove: {
    long: false,
    run: (installs, harness) => installs.remove(harness),
    onRestart: 'repeat',
  },
  'remove-home': {
    long: false,
    run: (installs, harness, body) => installs.removeHome(harness, body.confirmedConversations),
    onRestart: (installs, harness) => installs.removeHomeAfterRestart(harness),
  },
}

const NOT_AVAILABLE: CommandRunOutcome = { state: 'failed', reason: 'not-available' }
const TIMED_OUT: CommandRunOutcome = { state: 'failed', reason: 'timed-out' }

/**
 * Run `action` with its own time limit: when it runs out, the action's signal is raised (an
 * install stops) and the command ends `timed-out` without waiting for the action any longer.
 * A person's cancel raises the same signal and is reported as the action ends it.
 */
async function withinLimit(
  limitMs: number,
  context: CommandRunContext,
  action: (signal: AbortSignal) => Promise<CommandRunOutcome>,
): Promise<CommandRunOutcome> {
  const limit = new AbortController()
  const signal = AbortSignal.any([context.signal, limit.signal])
  let timer: ReturnType<typeof setTimeout> | undefined
  const ranOut = new Promise<CommandRunOutcome>((resolve) => {
    timer = setTimeout(() => {
      limit.abort()
      resolve(TIMED_OUT)
    }, limitMs)
  })
  try {
    const ended = await Promise.race([action(signal), ranOut])
    // An install the limit stopped answers `cancelled`: that is the limit, not a person.
    return ended.state === 'cancelled' && limit.signal.aborted && !context.signal.aborted
      ? TIMED_OUT
      : ended
  } finally {
    clearTimeout(timer)
  }
}

/** One kind's definition. */
export function harnessCommandKind(
  action: HarnessInstallAction,
  deps: HarnessCommandDeps,
): CommandKindDefinition<Body> {
  const definition = ACTIONS[action]
  const limitMs = definition.long
    ? (deps.limits?.long ?? HARNESS_LONG_LIMIT_MS)
    : (deps.limits?.short ?? HARNESS_SHORT_LIMIT_MS)
  const restart = definition.onRestart
  const onRestart: CommandRestartRule<Body> =
    typeof restart === 'function'
      ? {
          check: async (body, context) => {
            const installs = deps.installs()
            if (!installs) return NOT_AVAILABLE
            return restart(installs, body.harness, context.commandId)
          },
        }
      : restart
  return {
    schema: HarnessCommandBody,
    onRestart,
    run: async (body, context) => {
      const installs = deps.installs()
      if (!installs) return NOT_AVAILABLE
      return await withinLimit(limitMs, context, (signal) =>
        definition.run(installs, body.harness, body, context, signal),
      )
    },
  }
}

/** Register every `harness.*` kind on this daemon's kinds. */
export function registerHarnessCommandKinds(kinds: CommandKinds, deps: HarnessCommandDeps): void {
  for (const action of Object.keys(ACTIONS) as HarnessInstallAction[]) {
    kinds.register(HARNESS_COMMAND_KINDS[action], harnessCommandKind(action, deps))
  }
}
