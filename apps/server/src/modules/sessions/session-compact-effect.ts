/**
 * COMPACTING A RUNNING SESSION'S CONTEXT IS AN EFFECT RECORD (POD-7657).
 *
 * The context overlay's Compact action asks the session's DRIVER to compact
 * now, the way the harness's own compaction command would. A round trip to a
 * machine has no place inside a request, so, like a model change
 * (`session.configure`), it is a one-off action on the session: an effect
 * record of kind `session.compact`, its target the session, no input.
 *
 *  - RUN: asks the driver once. Accepted is `succeeded` (`{ ok: true }`); a
 *    refusal is `failed` with its typed reason as the code and the refusal as
 *    the result (`busy` while a turn runs, `unsupported` for a driver that
 *    cannot). The compaction itself is observed on the session's stream.
 *  - DEADLINE: short. A compaction asked for now and run minutes later would
 *    cut a conversation the person has since moved on in.
 *  - RECOVER (the server stopped mid-run): `failed`. Whether the driver took
 *    the request is unknown, and asking again is the person's call.
 *  - WHO: whoever may change the session's model (`sessions.configure`).
 */

import type { EffectTarget, SessionId } from '@podium/model'
import { z } from 'zod'
import type { CommandPrincipal } from '../../command-principal'
import type { RegistryModules } from '../../relay'
import type { EffectExecutor, EffectOutcome, EffectRunContext } from '../effects/registry'
import { NO_TARGET } from '../sync-write/registry'
import { sessionCommandCtx } from './command-ctx'

export const SESSION_COMPACT_KIND = 'session.compact'
/** A compaction that has not started by now is not the one the person asked for. */
export const SESSION_COMPACT_DEADLINE_MS = 60_000

export const SessionCompactInput = z.object({}).strict()
export type SessionCompactInput = z.infer<typeof SessionCompactInput>

export interface SessionCompactEffectDeps {
  modules(): RegistryModules
}

export function registerSessionCompactEffect(deps: SessionCompactEffectDeps): void {
  const effects = deps.modules().effects
  if (effects === undefined) throw new Error('session compact: no effects module')

  const run = async (ctx: EffectRunContext<SessionCompactInput>): Promise<EffectOutcome> => {
    const sessionId = ctx.record.target.id as SessionId
    const outcome = await deps.modules().sessions.runtimeGateway.compact(sessionId)
    if ('ok' in outcome) return { status: 'succeeded', result: outcome }
    return {
      status: 'failed',
      error: { code: outcome.reason, message: outcome.detail ?? outcome.reason },
      result: outcome,
    }
  }

  const executor: EffectExecutor<SessionCompactInput> = {
    kind: SESSION_COMPACT_KIND,
    input: SessionCompactInput,
    deadlineMs: SESSION_COMPACT_DEADLINE_MS,
    /** A session this caller may configure, by its full id. */
    target: async (target: EffectTarget, principal: CommandPrincipal) => {
      if (principal.kind === 'system' || target.kind !== 'session') return undefined
      const plane = await sessionCommandCtx(deps.modules(), principal.capability, false, 'trpc')
      try {
        const row = await plane.target(target.id as SessionId, 'sessions.configure')
        return row?.sessionId === target.id ? NO_TARGET : undefined
      } catch {
        return undefined
      }
    },
    run,
    recover: async () => ({
      status: 'failed',
      error: {
        code: 'interrupted',
        message: 'The server restarted before the compaction was confirmed; ask again if needed.',
      },
    }),
  }
  effects.executors.register(executor)
}
