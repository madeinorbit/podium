/**
 * WHAT PODIUM LEFT ON THIS MACHINE, REMOVED, AND A PERSON'S BROWSER SIGN-INS CLEARED, AS MACHINE
 * COMMANDS (POD-8075; ADR 15 D4, D5).
 *
 * The server stores one command per removal, in the transaction that changed the row it serves
 * (a credential placement, a sign-in's home), and hands it over when the machine is connected,
 * however long it was away. Each kind does its whole job here and reports one result:
 *
 * - `login.remove`: remove the login file propagation copied for a harness, only while the login
 *   it holds has the command's fingerprint ({@link removePropagatedLogin}). `removed`, `absent`
 *   (nothing there) and `changed` (another login is there now, and stays) all succeed.
 * - `home.remove`: remove a Podium home by its id ({@link HomeRegistry.remove}: what runs in it is
 *   stopped first; `default` is refused). `removed` or `absent`. The vendor's sign-out is not run.
 * - `desktop.clear-sign-ins`: clear the person's browser profile in their desktop home, and
 *   answer the summary after it (a count of sites, never a name). It ends itself after 60 s,
 *   `failed` `timed-out`.
 *
 * AFTER A RESTART every kind runs again (`repeat`): a file or a folder already gone answers
 * `absent`, and clearing a cleared profile clears nothing more.
 */
import {
  DESKTOP_CLEAR_SIGN_INS_LIMIT_MS,
  DesktopClearSignInsCommandBody,
  type DesktopClearSignInsCommandResult,
  HomeRemoveCommandBody,
  type HomeRemoveCommandResult,
  LoginRemoveCommandBody,
  type LoginRemoveCommandResult,
} from '@podium/protocol/daemon'
import type { DaemonContext } from '../control/context'
import { removePropagatedLogin, republish } from '../control/homes'
import type { CommandKindDefinition, CommandKinds, CommandRunOutcome } from './kinds'

const ERROR_MAX = 2000

const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, ERROR_MAX)

/** The parts of the daemon a removal reads, looked up when a command runs. */
export type RemovalContext = Pick<
  DaemonContext,
  'accountHome' | 'homeDir' | 'homes' | 'harnessRuntime' | 'desktops'
> &
  Partial<Pick<DaemonContext, 'send'>>

export interface RemovalCommandDeps {
  /** The daemon's context; read when each command runs, so a part built later is found. */
  context(): RemovalContext
  /** For tests: a shorter limit of `desktop.clear-sign-ins`. */
  readonly clearLimitMs?: number
}

/** Publish the inventory again after a removal changed the machine's logins. */
function republished(ctx: RemovalContext): void {
  if (ctx.send) republish(ctx as DaemonContext)
}

export function loginRemoveCommand(
  deps: RemovalCommandDeps,
): CommandKindDefinition<LoginRemoveCommandBody> {
  return {
    schema: LoginRemoveCommandBody,
    onRestart: 'repeat',
    run: async (body): Promise<CommandRunOutcome> => {
      const ctx = deps.context()
      const { outcome, error } = await removePropagatedLogin(ctx, body.harness, body.fingerprint)
      if (outcome === 'failed') {
        return {
          state: 'failed',
          reason: 'remove-failed',
          result: {
            ...(error ? { error: error.slice(0, ERROR_MAX) } : {}),
          } satisfies LoginRemoveCommandResult,
        }
      }
      if (outcome === 'removed') republished(ctx)
      return { state: 'succeeded', result: { outcome } satisfies LoginRemoveCommandResult }
    },
  }
}

export function homeRemoveCommand(
  deps: RemovalCommandDeps,
): CommandKindDefinition<HomeRemoveCommandBody> {
  return {
    schema: HomeRemoveCommandBody,
    onRestart: 'repeat',
    run: async (body): Promise<CommandRunOutcome> => {
      const ctx = deps.context()
      if (!ctx.homes) {
        return {
          state: 'failed',
          reason: 'no-homes',
          result: {
            error: 'Podium on this machine keeps no harness homes.',
          } satisfies HomeRemoveCommandResult,
        }
      }
      try {
        const { removed, freedBytes } = await ctx.homes.remove(body.homeId)
        if (removed) republished(ctx)
        return {
          state: 'succeeded',
          result: {
            outcome: removed ? 'removed' : 'absent',
            ...(removed ? { freedBytes } : {}),
          } satisfies HomeRemoveCommandResult,
        }
      } catch (error) {
        return {
          state: 'failed',
          reason: 'remove-failed',
          result: { error: errorText(error) } satisfies HomeRemoveCommandResult,
        }
      }
    },
  }
}

export function desktopClearSignInsCommand(
  deps: RemovalCommandDeps,
): CommandKindDefinition<DesktopClearSignInsCommandBody> {
  const limitMs = deps.clearLimitMs ?? DESKTOP_CLEAR_SIGN_INS_LIMIT_MS
  return {
    schema: DesktopClearSignInsCommandBody,
    onRestart: 'repeat',
    run: async (body, context): Promise<CommandRunOutcome> => {
      const desktops = deps.context().desktops
      if (!desktops) {
        return {
          state: 'succeeded',
          result: { state: 'not-installed' } satisfies DesktopClearSignInsCommandResult,
        }
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const ranOut = new Promise<CommandRunOutcome>((resolve) => {
        timer = setTimeout(() => resolve({ state: 'failed', reason: 'timed-out' }), limitMs)
      })
      const cancelled = new Promise<CommandRunOutcome>((resolve) => {
        if (context.signal.aborted) resolve({ state: 'cancelled' })
        context.signal.addEventListener('abort', () => resolve({ state: 'cancelled' }), {
          once: true,
        })
      })
      const clear = desktops.browser(body.person, 'clear').then(
        (summary): CommandRunOutcome => ({
          state: 'succeeded',
          result: summary satisfies DesktopClearSignInsCommandResult,
        }),
        (error: unknown): CommandRunOutcome => ({
          state: 'failed',
          reason: 'clear-failed',
          result: {
            state: 'ready',
            error: errorText(error),
          } satisfies DesktopClearSignInsCommandResult,
        }),
      )
      try {
        return await Promise.race([clear, ranOut, cancelled])
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

/** Register the three kinds on this daemon's kinds. */
export function registerRemovalCommandKinds(kinds: CommandKinds, deps: RemovalCommandDeps): void {
  kinds.register('login.remove', loginRemoveCommand(deps))
  kinds.register('home.remove', homeRemoveCommand(deps))
  kinds.register('desktop.clear-sign-ins', desktopClearSignInsCommand(deps))
}
