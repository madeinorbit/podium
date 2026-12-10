/**
 * A SIGN-IN'S HOME, MADE BY A MACHINE COMMAND (POD-8117; credential management §10 "Homes").
 *
 * Before a person signs in to an agent program on this machine, the server stores one
 * `home.ensure` command for the attempt: make the Podium home `homeId` exist. The daemon makes it
 * ({@link HomeRegistry.ensure} with the attempt's id), publishes the inventory again when it made
 * it, and reports `{ homeId, created }`.
 *
 * `created` IS STABLE: a home made here carries a marker naming the attempt, and `created` is
 * `true` exactly when the home's marker names THIS attempt. So a second delivery, or a run again
 * after a restart (`repeat`), answers what the first run answered, and a failed attempt removes
 * the home it made and never one that was there before.
 *
 * It ends itself after {@link HOME_ENSURE_LIMIT_MS}, `failed` `timed-out` (a person waits in a
 * dialog). Its partition is the home's, shared with `home.remove`: an ensure and a removal of one
 * home never overlap.
 */
import { parseHomeId } from '@podium/protocol'
import {
  HOME_ENSURE_LIMIT_MS,
  HomeEnsureCommandBody,
  type HomeEnsureCommandResult,
} from '@podium/protocol/daemon'
import type { DaemonContext } from '../control/context'
import { republish } from '../control/homes'
import type { CommandKindDefinition, CommandKinds, CommandRunOutcome } from './kinds'

const ERROR_MAX = 2000

const NO_HOMES = 'Podium on this machine keeps no harness homes.'

/** The parts of the daemon the command reads, looked up when a command runs. */
export type HomeEnsureContext = Pick<DaemonContext, 'homes' | 'harnessRuntime'> &
  Partial<Pick<DaemonContext, 'send'>>

export interface HomeEnsureCommandDeps {
  /** The daemon's context; read when each command runs, so a part built later is found. */
  context(): HomeEnsureContext
  /** For tests: a shorter limit. */
  readonly limitMs?: number
}

export function homeEnsureCommand(
  deps: HomeEnsureCommandDeps,
): CommandKindDefinition<HomeEnsureCommandBody> {
  const limitMs = deps.limitMs ?? HOME_ENSURE_LIMIT_MS
  return {
    schema: HomeEnsureCommandBody,
    onRestart: 'repeat',
    run: async (body, context): Promise<CommandRunOutcome> => {
      const ctx = deps.context()
      if (!ctx.homes) {
        return {
          state: 'failed',
          reason: 'no-homes',
          result: { error: NO_HOMES } satisfies HomeEnsureCommandResult,
        }
      }
      const named = parseHomeId(body.homeId)
      if (!named || named.harness !== body.harness) {
        return {
          state: 'failed',
          reason: 'ensure-failed',
          result: { error: `not a home id: ${body.homeId}` } satisfies HomeEnsureCommandResult,
        }
      }
      const homes = ctx.homes
      const work = (async (): Promise<CommandRunOutcome> => {
        try {
          const { home, created } = await homes.ensure(
            named.credentialId,
            named.harness,
            body.attemptId,
          )
          if (created && ctx.send) republish(ctx as DaemonContext)
          return {
            state: 'succeeded',
            result: { homeId: home.homeId, created } satisfies HomeEnsureCommandResult,
          }
        } catch (error) {
          return {
            state: 'failed',
            reason: 'ensure-failed',
            result: {
              error: (error instanceof Error ? error.message : String(error)).slice(0, ERROR_MAX),
            } satisfies HomeEnsureCommandResult,
          }
        }
      })()
      let timer: ReturnType<typeof setTimeout> | undefined
      const ranOut = new Promise<CommandRunOutcome>((resolve) => {
        timer = setTimeout(() => resolve({ state: 'failed', reason: 'timed-out' }), limitMs)
      })
      const cancelled = new Promise<CommandRunOutcome>((resolve) => {
        if (context.signal.aborted) resolve({ state: 'cancelled' })
        else context.signal.addEventListener('abort', () => resolve({ state: 'cancelled' }))
      })
      try {
        return await Promise.race([work, ranOut, cancelled])
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

/** Register `home.ensure` with the daemon's kinds. */
export function registerHomeEnsureCommandKind(
  kinds: CommandKinds,
  deps: HomeEnsureCommandDeps,
): void {
  kinds.register('home.ensure', homeEnsureCommand(deps))
}
